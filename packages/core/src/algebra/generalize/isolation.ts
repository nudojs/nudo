import { parseSource as babelParse } from "../parse-source.ts";
import { walkAstNodes } from "../ast-walk.ts";
import type { Node } from "@babel/types";
import { abs, isAbsLike, unknown, type Abs } from "../abs.ts";
import { undefAbs } from "../hof.ts";
import { absFunction, hostFnCtorFacet } from "../abs-fn.ts";
import type { AbsModuleExports } from "../abs-modules.ts";
import { hasUseStrictDirective } from "../format/code-text.ts";
import { hashSource } from "../key/hash-source.ts";
import { currentEvalRoundEpoch } from "../collector-scope.ts";
import {
  setEvalAssignCollector,
  setEvalCallCollector,
} from "../exec/calls.ts";
import {
  tryRunTranspiled,
  callTranspiledExportApply,
  isCjsMainRun,
  getEvalFallbackCollector,
  setEvalFallbackCollector,
} from "../exec/run.ts";
import { isEsmProgram } from "../exec/transpile/meta.ts";
import type { RefineResolveOpts } from "../refine.ts";
import { extractFn } from "./extract.ts";
import type { EvalRunIsolation } from "./run-memo.ts";

/** 模块级可变状态扫描（入口隔离判据）。
 *
 *  判据只用于**是否隔离**：`false` ⇒ 跨入口共享一份活实例（只读模块保持
 *  旧的「一轮一次编译」成本）；`true` ⇒ 每个入口各自一份（结果与导出顺序
 *  无关）。因此误判的代价是编译次数，不是产物精度——可保守。 */
type ModuleStateScan = {
  /** 会被入口求值改写的模块级状态：**被写**的顶层 `let`/`var` 绑定，或
   *  顶层 `const` 容器 + 写面。未写的 `let` 恒读到同一值 ⇒ 不必隔离。 */
  mutable: boolean;
  /** 顶层依赖说明符（`import` / `export … from` / `require` / `import()`） */
  imports: string[];
};

const moduleStateScanCache = new WeakMap<object, ModuleStateScan>();

/** 就地改写容器的方法（Array / Map / Set 的变异面） */
const CONTAINER_MUTATORS: ReadonlySet<string> = new Set([
  "push",
  "pop",
  "shift",
  "unshift",
  "splice",
  "sort",
  "reverse",
  "fill",
  "copyWithin",
  "set",
  "add",
  "delete",
  "clear",
]);

const CONTAINER_CTORS: ReadonlySet<string> = new Set(["Map", "Set", "WeakMap", "WeakSet", "Array"]);

function importSourceOf(node: unknown): string | undefined {
  const s = (node as { source?: { value?: unknown } } | undefined)?.source;
  return typeof s?.value === "string" ? s.value : undefined;
}

/** MemberExpression 链的根标识符名（`a.b[c].d` → `a`） */
function rootIdentifierNameOf(node: unknown): string | undefined {
  let cur = node as { type?: string; name?: unknown; object?: unknown } | null | undefined;
  while (cur !== null && cur !== undefined) {
    if (cur.type === "Identifier") return typeof cur.name === "string" ? cur.name : undefined;
    if (cur.type === "MemberExpression" || cur.type === "OptionalMemberExpression") {
      cur = cur.object as typeof cur;
      continue;
    }
    return undefined;
  }
  return undefined;
}

/** 静态成员名（`x.push` / `x["push"]`）；计算键非字面量 ⇒ undefined */
function memberPropNameOf(node: unknown): string | undefined {
  const o = node as { property?: { type?: string; name?: unknown; value?: unknown } } | undefined;
  const p = o?.property;
  if (p === undefined || p === null) return undefined;
  if (p.type === "Identifier" && typeof p.name === "string") return p.name;
  if (p.type === "StringLiteral" && typeof p.value === "string") return p.value;
  return undefined;
}

/** 顶层 `const` 的可变容器初始化器 */
function isContainerInit(node: unknown): boolean {
  const o = node as { type?: string; callee?: { type?: string; name?: unknown } } | null | undefined;
  if (o === null || o === undefined || typeof o !== "object") return false;
  if (o.type === "ArrayExpression" || o.type === "ObjectExpression") return true;
  if (o.type === "NewExpression" && o.callee?.type === "Identifier" && typeof o.callee.name === "string") {
    return CONTAINER_CTORS.has(o.callee.name);
  }
  return false;
}

function moduleStateScanOf(fileAst: object): ModuleStateScan {
  const hit = moduleStateScanCache.get(fileAst);
  if (hit !== undefined) return hit;
  const program = (fileAst as { program?: { body?: unknown } }).program;
  const body = Array.isArray(program?.body) ? (program.body as Node[]) : [];
  const containers = new Set<string>();
  /** 顶层 `let`/`var` 绑定名：只有**存在写面**才让模块可变（未写的 `let`
   *  跨入口读到的值恒定 ⇒ 无需按入口重建，保住一轮一次的编译成本）。 */
  const writableVars = new Set<string>();
  const imports: string[] = [];
  let mutable = false;
  const noteImport = (spec: string | undefined): void => {
    imports.push(spec ?? "<dynamic>");
  };
  for (const stmt of body) {
    const o = stmt as {
      type?: string;
      declaration?: Node;
      kind?: string;
      declarations?: Array<{ id?: { type?: string; name?: unknown }; init?: unknown }>;
      source?: unknown;
    };
    if (o.type === "ImportDeclaration") {
      noteImport(importSourceOf(stmt));
      continue;
    }
    if (o.type === "ExportAllDeclaration") {
      noteImport(importSourceOf(stmt));
      continue;
    }
    // Babel 对非 re-export 的 ExportNamedDeclaration 置 `source: null`——
    // 只有真源串才算依赖（否则每个 `export const/function` 都成假依赖）。
    if (o.type === "ExportNamedDeclaration" && o.source !== null && o.source !== undefined) {
      noteImport(importSourceOf(stmt));
    }
    // Babel：`export { C };` 的 `declaration` 是 **null**（不是 undefined）
    const decl =
      o.type === "ExportNamedDeclaration" || o.type === "ExportDefaultDeclaration" ? (o.declaration ?? stmt) : stmt;
    if (decl === null || decl === undefined) continue;
    const d = decl as {
      type?: string;
      kind?: string;
      declarations?: Array<{ id?: { type?: string; name?: unknown }; init?: unknown }>;
    };
    if (d.type !== "VariableDeclaration") continue;
    for (const v of d.declarations ?? []) {
      // 解构声明：绑定名不可逐一声明枚举 ⇒ 保守按可变处理（避免漏掉写面）
      if (v.id?.type !== "Identifier" || typeof v.id.name !== "string") {
        mutable = true;
        continue;
      }
      if (d.kind !== "const") {
        writableVars.add(v.id.name);
        continue;
      }
      if (isContainerInit(v.init)) containers.add(v.id.name);
    }
  }
  walkAstNodes(fileAst as Node, { skipLoc: true }, (n) => {
    const o = n as {
      type?: string;
      operator?: string;
      callee?: { type?: string; name?: unknown; object?: unknown };
      arguments?: unknown[];
      left?: unknown;
      argument?: unknown;
    };
    switch (o.type) {
      case "AssignmentExpression": {
        const root = rootIdentifierNameOf(o.left);
        if (root !== undefined && (containers.has(root) || writableVars.has(root))) mutable = true;
        break;
      }
      case "UpdateExpression": {
        const root = rootIdentifierNameOf(o.argument);
        if (root !== undefined && (containers.has(root) || writableVars.has(root))) mutable = true;
        break;
      }
      case "UnaryExpression": {
        if (o.operator !== "delete") break;
        const root = rootIdentifierNameOf(o.argument);
        if (root !== undefined && (containers.has(root) || writableVars.has(root))) mutable = true;
        break;
      }
      case "CallExpression": {
        const callee = o.callee;
        if (callee?.type === "MemberExpression") {
          const prop = memberPropNameOf(callee);
          const root = rootIdentifierNameOf(callee.object);
          if (root === "Object" && (prop === "assign" || prop === "defineProperty" || prop === "defineProperties")) {
            const first = rootIdentifierNameOf(o.arguments?.[0]);
            if (first !== undefined && containers.has(first)) mutable = true;
          }
          if (root !== undefined && containers.has(root) && prop !== undefined && CONTAINER_MUTATORS.has(prop)) {
            mutable = true;
          }
        }
        if (callee?.type === "Identifier" && callee.name === "require") {
          const arg = o.arguments?.[0] as { type?: string; value?: unknown } | undefined;
          noteImport(arg?.type === "StringLiteral" && typeof arg.value === "string" ? arg.value : undefined);
        }
        break;
      }
      case "ImportExpression":
        noteImport(undefined);
        break;
    }
  });
  const scan: ModuleStateScan = { mutable, imports };
  moduleStateScanCache.set(fileAst, scan);
  return scan;
}

/**
 * 可安全按入口重建的依赖：导出表来自**成功求值**、源码可读、模块级有可变
 * 状态，且**自身不依赖别的模块**（无 import / require / `import()`）。
 *
 * 为什么限定「自包含」：重建只需重跑该模块源码，不需要第二套依赖图装配
 * （跨模块图属于宿主 `abs-modules-graph` 的职责）。带依赖的可变模块仍共享
 * 宿主表——那部分的不隔离由模块图的「每入口一图」负责，本文件不重复实现。
 */
type MutableDepPlan = {
  epoch: number;
  loader: unknown;
  fromFile: string | undefined;
  specs: string[];
};

const mutableDepPlanCache = new WeakMap<object, MutableDepPlan>();

function isEvaluatedModuleExports(mod: unknown): mod is AbsModuleExports {
  if (mod === null || typeof mod !== "object") return false;
  const m = mod as AbsModuleExports;
  return m.evaluated === true && m.named !== null && typeof m.named === "object";
}

function mutableDepSpecsOf(
  modules: Record<string, AbsModuleExports | Record<string, unknown>>,
  refine: RefineResolveOpts | undefined,
): string[] {
  const loader = refine?.loadModule;
  const fromFile = refine?.fromFile;
  if (loader === undefined || fromFile === undefined) return [];
  const epoch = currentEvalRoundEpoch();
  const cached = mutableDepPlanCache.get(modules);
  if (
    cached !== undefined &&
    cached.epoch === epoch &&
    cached.loader === loader &&
    cached.fromFile === fromFile
  ) {
    return cached.specs;
  }
  const specs: string[] = [];
  for (const [spec, mod] of Object.entries(modules)) {
    if (!(spec.startsWith(".") || spec.startsWith("/"))) continue;
    if (!isEvaluatedModuleExports(mod)) continue;
    let src: string | undefined;
    try {
      src = loader(spec, fromFile);
    } catch {
      src = undefined;
    }
    if (src === undefined) continue;
    let ast: ReturnType<typeof babelParse>;
    try {
      ast = babelParse(src);
    } catch {
      continue; // 非 JS 源（JSON 等）不可能有模块级活状态
    }
    // 带指令的依赖不重建：宿主装配面（`@nudo:as` / `@nudo:replace` /
    // 函数级 `@nudo:mock`）是求值注入，源码重跑里没有 ⇒ 重建出的表与该依赖
    // 在共享面上的结论会分叉。宁可保留共享表（拒绝隔离），也不能给同一
    // 依赖两种结论。
    if (/@nudo:[a-z-]+/.test(src)) continue;
    const scan = moduleStateScanOf(ast);
    if (scan.mutable && scan.imports.length === 0) specs.push(spec);
  }
  mutableDepPlanCache.set(modules, { epoch, loader, fromFile, specs });
  return specs;
}

function freshMutableDepModules(
  modules: Record<string, AbsModuleExports | Record<string, unknown>>,
  specs: string[],
  refine: RefineResolveOpts | undefined,
): Record<string, AbsModuleExports | Record<string, unknown>> | undefined {
  const loader = refine?.loadModule;
  const fromFile = refine?.fromFile;
  if (loader === undefined || fromFile === undefined || specs.length === 0) return undefined;
  let out: Record<string, AbsModuleExports | Record<string, unknown>> | undefined;
  for (const spec of specs) {
    let src: string | undefined;
    try {
      src = loader(spec, fromFile);
    } catch {
      src = undefined;
    }
    if (src === undefined) continue;
    let fresh: AbsModuleExports | undefined;
    try {
      fresh = moduleExportsOfSource(src);
    } catch {
      fresh = undefined; // 依赖源异常不得腰斩根入口的 check
    }
    if (fresh === undefined) continue;
    out ??= { ...modules };
    out[spec] = fresh;
  }
  return out;
}

/**
 * 重跑**自包含**依赖源码 → 导出表（与宿主 `evalExportsToModuleExports` 同形：
 * 函数槽桥接到该 run 的导出调用、值槽按当前值转换、`default` 保持 getter
 * 活性）。仅用于隔离重建，故不带宿主装配面（mocks / env / 依赖图）。
 */
function moduleExportsOfSource(source: string): AbsModuleExports | undefined {
  // 依赖模块体在这里**就地求值**，而入口 generalize 可能正跑在 checkSource 的
  // 整文件记录窗口内（check.ts:1406/1420 装配 assign/call collector，
  // runWithCollectorScope 嵌套时幂等）。不屏蔽的话依赖顶层的赋值/调用会记进
  // 根文件的 records / bCalls ⇒ 假 structural-assign 诊断与错误调用证据。
  const prevAssign = setEvalAssignCollector(null);
  const prevCall = setEvalCallCollector(null);
  const prevFallback = getEvalFallbackCollector();
  let run: ReturnType<typeof tryRunTranspiled>;
  try {
    setEvalFallbackCollector(null);
    run = tryRunTranspiled(source, { mode: "analyze", loadFailureFatal: false });
  } finally {
    setEvalAssignCollector(prevAssign);
    setEvalCallCollector(prevCall);
    setEvalFallbackCollector(prevFallback);
  }
  if (run === undefined) return undefined;
  const file = babelParse(source);
  const strict = isEsmProgram(file.program) || hasUseStrictDirective(file.program);
  const fingerprintPrefix = `isolated:${hashSource(source)}`;
  const named: Record<string, Abs> = {};
  const fnBridgeMemo = new WeakMap<object, Abs>();
  const paramTable = new Map<string, string[]>();
  let def: Abs | undefined;
  let defGetter: (() => unknown) | undefined;
  const convert = (v: unknown, k: string): Abs => {
    if (v === undefined) return undefAbs();
    if (v === null) return abs({ k: "unknown" }, { op: "lit", value: null }, undefined, "exact");
    if (isAbsLike(v)) return v;
    if (typeof v === "function") {
      const memoKey = v as object;
      const hit = fnBridgeMemo.get(memoKey);
      if (hit !== undefined) return hit;
      let params = paramTable.get(k);
      if (params === undefined) {
        const fn = extractFn(source, k, file);
        params =
          fn === undefined
            ? []
            : fn.formals.flatMap((f) => (f.kind === "pattern" ? f.bound : [f.name]));
        paramTable.set(k, params);
      }
      const ctorFacet = hostFnCtorFacet(v);
      const bridged = absFunction(
        params,
        {
          apply: callTranspiledExportApply(run, k),
          kind: "eval-export",
          strict,
          fingerprint: `${fingerprintPrefix}#${k}`,
        },
        ctorFacet === undefined ? undefined : { ctor: ctorFacet },
      );
      fnBridgeMemo.set(memoKey, bridged);
      return bridged;
    }
    return unknown;
  };
  for (const k of Object.keys(run)) {
    const d = Object.getOwnPropertyDescriptor(run, k);
    if (d?.get !== undefined) {
      const resolve = d.get;
      if (k === "default") {
        defGetter = resolve;
        continue;
      }
      Object.defineProperty(named, k, {
        enumerable: true,
        configurable: true,
        get: () => convert(resolve.call(run), k),
      });
      continue;
    }
    const absVal = convert(run[k], k);
    if (k === "default") def = absVal;
    else named[k] = absVal;
  }
  const out: AbsModuleExports = { named, evaluated: true };
  if (defGetter !== undefined) {
    const resolve = defGetter;
    Object.defineProperty(out, "default", {
      enumerable: true,
      configurable: true,
      get: () => convert(resolve.call(run), "default"),
    });
  } else if (def !== undefined) {
    out.default = def;
  }
  if (isCjsMainRun(run)) out.cjsMain = true;
  return out;
}

/**
 * 入口隔离方案。根模块有可变状态、或共享依赖表里有可安全重建的可变依赖时
 * 启用；只读模块返回 `undefined` ⇒ 沿用「一轮共享一份活实例」（编译成本
 * 不按入口数放大，`#120` 的轮内对象身份也保持不变）。
 */
export function entryIsolationOf(
  source: string,
  fileAst: ReturnType<typeof babelParse> | undefined,
  modules: Record<string, AbsModuleExports | Record<string, unknown>> | undefined,
  refine: RefineResolveOpts | undefined,
  entryKey: string,
): EvalRunIsolation | undefined {
  const depSpecs = modules === undefined ? [] : mutableDepSpecsOf(modules, refine);
  // 无 AST 的调用方（L2 证据面无 file 时）无法证明只读 ⇒ 只按依赖表隔离；
  // 根模块的可变性由调用方是否传 fileAst 决定。
  const rootMutable = fileAst === undefined ? false : moduleStateScanOf(fileAst).mutable;
  if (!rootMutable && depSpecs.length === 0) return undefined;
  return {
    entryKey,
    ...(modules === undefined
      ? {}
      : { freshModules: () => freshMutableDepModules(modules, depSpecs, refine) }),
  };
}

// ALIGN:cli-semantics → docs/design/cli-semantics.md §2
// 入口无约束参数已是 any（非 unknown）。展示层/文档仍常写 unknown——冲突在消费者，不在本文件。
/**
 * 真·generalize：在新鲜类型变量 α 上执行用户函数，归纳多态签名，
 * 并支持调用点实例化。
 *
 * - generalize 保留 term 结构（λα. α+1）
 * - 调用点实例化把 α 换成具体 Abs 后再求值
 * - `.ts` 注解映射出的**开放对象** Abs 打 `markKeySetOpenAbs`（键集不完备）
 *   标记，嵌套对象槽递归同口径 ⇒ Object.keys/values/entries 不折成错精确；
 *   标记只落在新建 Abs 上，共享 Shape 不被污染。
 */

import { parseSource as babelParse } from "./parse-source.ts";
import { walkAstNodes } from "./ast-walk.ts";
import {
  stripStringsKeepComments,
  sourceIsStrict,
  hasUseStrictDirective,
} from "./format/code-text.ts";
import { listFnDirectiveScopes } from "./directive-scan.ts";
import { markExternalObject } from "./key/instance-id.ts";
import { VISITOR_KEYS, type Node } from "@babel/types";
import type { Term } from "./term.ts";
import { v as termVar } from "./term.ts";
import type { Phi, Pred } from "./pred.ts";
import { pTrue, predToString, and } from "./pred.ts";
import type { Abs, Shape } from "./abs.ts";
import { abs, never, unknown, bigintLit, boolLit, isAbsLike, numLit, strLit, withProvenance, provenanceOf } from "./abs.ts";
import { absFunction, hostFnCtorFacet } from "./abs-fn.ts";
import { joinAbs, markEntryDomainAbs, markKeySetOpenAbs } from "./objects.ts";
import { leqAbs, mayBeUndefinedAbs } from "./leq.ts";
import { widenForAssign } from "./check/check-assign.ts";
import type { AstEnv } from "./ast-env.ts";
import { emptyEnv } from "./ast-env.ts";
import { bindImports, type AbsModuleExports } from "./abs-modules.ts";
import { defaultLeakBudget, type LeakBudget } from "./diagnostics/leak.ts";
import { formatShapeSlot } from "./format/format.ts";
import { type RefineResolveOpts, extractFnBudget } from "./refine.ts";
import { MAX_SAFE_CALL_DEPTH, withFnBudgetOverride } from "./call-budget.ts";
import {
  withEvalBudgetOverride,
  runEvalCallBudgetTrial,
  setEvalAssignCollector,
  setEvalCallCollector,
} from "./exec/calls.ts";
import { LAZY_TEMPLATE_DEPTH, constraintToEntryAbs, instantiateConstraint } from "./constraint.ts";
import {
  effectiveContract,

  sidecarClosureFingerprint,
  sidecarPathOf,
  type EffectiveContractOpts,
} from "./contract/contract.ts";
import { generalizeSourceKeyPart, resetFnFpCache } from "./key/fn-fp.ts";
import { formalParamsFromNodes, formalParamDisplayNames, formalParamSignatureNames, locateContractParam, type FormalParam } from "./format/param-surface.ts";
import { resetHashSourceCache } from "./key/hash-source.ts";
import {
  loadModuleDepsFingerprint,
  type LoadDepsFingerprint,
} from "./key/load-deps-fp.ts";
import { DependencyMemo } from "./key/memo-store.ts";
import { loadModuleId, moduleMapId } from "./key/memo-identity.ts";
import { classNodeForName, instanceForMethodBridge } from "./bridge-instance.ts";
import { snapshotAbs, undefAbs, type RelSource, type HofSite } from "./hof.ts";
import { currentEvalRoundEpoch } from "./collector-scope.ts";
import { scanPromotions } from "./promote-scan.ts";
import {
  tryRunTranspiled,
  callTranspiledExportFull,
  callTranspiledExportApply,
  isCjsMainRun,
  runTranspiledOptionsMemoKey,
  effectiveRunInjection,
  noteEvalFallback,
  evalExprAbs,
  setEvalFallbackCollector,
  getEvalFallbackCollector,
  type RunTranspiledOptions,
} from "./exec/run.ts";
import { isEsmProgram } from "./exec/transpile/meta.ts";
import { freeIdentifiers } from "./exec/body-fn.ts";
import { $get } from "./exec/runtime/containers.ts";
import { withExecPhi, currentAssumePremises, currentInvariantSpecs } from "./state/phi.ts";
import { asAbsVal, litAbsFromJs } from "./state/runtime-state.ts";
import { $invoke, $staticInvoke } from "./exec/class.ts";
import { isNudoThrow } from "./diagnostics/nudo-throw.ts";
import { makeSymbolicRestAbs } from "./exec/runtime/containers.ts";
import { resolveExportSlotCall } from "./contract/export-slot.ts";
import { buildSemanticIndex, type EntryForm } from "./scan/semantic-index.ts";
import { literalConstValuesOf, memberKeyNameOf } from "./scan/member-keys.ts";
import { absTypeForTsAnnotation, sameFileAnnotationEnv, type AnnotationEnv, type AnnotationEnvArg } from "./contract/ts-type-shape.ts";

/**
 * generalize 的 evaluator 模块执行缓存（按 source；run 不依赖实参）。
 *
 * BUG-056：表里存的是**活的 run 表**（模块级 `let` 绑定就住在那儿）⇒ 只
 * 在**一轮分析**内可复用。跨轮复用会让上一轮（analyzer 的一次 generalize）
 * 已经 ++ 过的实例漏给下一轮（check 闸门）⇒ 同一份源码在不同路径下读出
 * 1 / 2 / 3。按键带 epoch 无法表达「整表作废」，故按轮清空：
 * {@link currentEvalRoundEpoch} 变了 ⇒ 全表作废（LRU 上限仍保留，键不会
 * 无界增长）。
 */
const evalRunMemo = new Map<string, Record<string, unknown>>();
/** evalRunMemo 建立时的轮次；与当前轮次不等 ⇒ 表内全是上一轮的活状态 */

/**
 * 取 evalRunMemo。**不清表**：轮次身份由**键前缀**表达（见 evalRunOf）。
 *
 * #120：活 run 表承载的不只是 `let` 状态，还有**对象身份**——递归泛化靠同一
 * 份 run 表让副本保住 term 指纹；轮内清表会让同一份源码换一个实例，递归指纹
 * 坍缩成 `unknown`。按轮**分键**既满足 BUG-056（跨轮不复用），又保住轮内身份。
 */
function evalRunMemoForRound(): Map<string, Record<string, unknown>> {
  return evalRunMemo;
}

/**
 * 函数作用域 mock 覆盖表的载体键（Bug 455）。
 * `@nudo:mock` 是**函数级**指令（parser 绑到最近的函数）：同名 mock 被两个
 * 函数各自声明时，平表「后者胜出」会把先声明的函数改写成错类型。
 * service 侧（`@nudojs/service` 的 mock-abs.ts）把覆盖表挂在 inject.mocks 上
 * （同一 `Symbol.for` 注册表符号）⇒ 本文件按**被求值的函数名**取本函数那
 * 一份；无覆盖 ⇒ 原表（未冲突的 mock 仍是文件级可见）。
 */
const MOCK_SCOPE_OVERRIDES: unique symbol = Symbol.for("nudo.mock.scopeOverrides");

/** `@nudo:mock <name> = …` / `@nudo:mock <name> from "…"` 的声明名。 */
const MOCK_DECL_RE = /@nudo:mock\s+([A-Za-z_$][\w$]*)\s*(?:=|from\b)/;

type MockScopeDecls = {
  /** 每个声明作用域声明的 mock 名 */
  byScope: Map<string, Set<string>>;
  /** 全文件被任何作用域声明过的 mock 名（含无作用域兜底） */
  all: Set<string>;
};

const mockScopeDeclsCache = new WeakMap<object, MockScopeDecls | undefined>();

/** 从源码 AST 读 `@nudo:mock` 的**函数级**声明作用域（BUG-020/180）。 */
function mockScopeDeclsOf(
  fileAst: ReturnType<typeof babelParse> | undefined,
): MockScopeDecls | undefined {
  if (!fileAst) return undefined;
  if (mockScopeDeclsCache.has(fileAst)) return mockScopeDeclsCache.get(fileAst);
  let out: MockScopeDecls | undefined;
  try {
    const byScope = new Map<string, Set<string>>();
    const all = new Set<string>();
    for (const scope of listFnDirectiveScopes(fileAst)) {
      for (const line of scope.commentLines) {
        const m = MOCK_DECL_RE.exec(line);
        if (!m) continue;
        const name = m[1]!;
        all.add(name);
        const set = byScope.get(scope.name) ?? new Set<string>();
        set.add(name);
        byScope.set(scope.name, set);
      }
    }
    if (all.size > 0) out = { byScope, all };
  } catch {
    out = undefined;
  }
  mockScopeDeclsCache.set(fileAst, out);
  return out;
}

/** 按被求值的函数作用域选 mock 覆盖（无覆盖 ⇒ 原 inject）。
 *
 * BUG-020 / BUG-180：`@nudo:mock` 是**函数级**指令。service 侧只为「同名
 * 冲突」构建覆盖表（Bug 455），未冲突的 mock 落在平表 ⇒ 文件内所有函数都
 * 看得见（泄漏）。这里按**源码里的函数级声明**再做一次过滤：被任何函数
 * 声明过的 mock 名，只在该函数自己的作用域里保留；其它函数（以及模块顶层）
 * 看不到它。平表中不属于任何声明作用域的注入名（手工 inject / 老路径）
 * 原样保留，兼容既有调用方。 */
function scopeSelectedInject(
  inject: RunTranspiledOptions | undefined,
  fnName: string,
  fileAst?: ReturnType<typeof babelParse>,
): RunTranspiledOptions | undefined {
  const mocks = inject?.mocks;
  if (!mocks) return inject;
  const decls = mockScopeDeclsOf(fileAst);
  let table: RunTranspiledOptions["mocks"] = mocks;
  if (decls) {
    const own = decls.byScope.get(fnName);
    // 没有任何声明作用域归属的注入名 = 兜底面，保留
    const filtered = { ...mocks } as Record<string, Abs>;
    let changed = false;
    for (const name of decls.all) {
      if (own?.has(name)) continue;
      if (Object.hasOwn(filtered, name)) {
        delete filtered[name];
        changed = true;
      }
    }
    if (changed) table = filtered;
  }
  const overrides = (
    mocks as unknown as Record<symbol, Record<string, Record<string, Abs>> | undefined>
  )[MOCK_SCOPE_OVERRIDES];
  const ownOverride = overrides?.[fnName];
  if (!ownOverride) {
    return table === mocks ? inject : { ...inject, mocks: table };
  }
  return { ...inject, mocks: { ...table, ...ownOverride } };
}

/** check-may-throw 的 L2 入口求值共用同一套作用域过滤。 */
export function injectForFunctionScope(
  inject: RunTranspiledOptions | undefined,
  fnName: string,
  fileAst?: ReturnType<typeof babelParse>,
): RunTranspiledOptions | undefined {
  return scopeSelectedInject(inject, fnName, fileAst);
}

/** 入口间活状态隔离的载体（BUG-615）。 */
export type EvalRunIsolation = {
  /**
   * 入口身份进 memo 键：每个入口从**自己的**模块初始状态求值。否则一轮里
   * 先求值的入口（含 L2 / 调用点探测）把模块级 `let` / 可变容器改掉后，
   * 后求值的兄弟入口读到的是被污染的活状态 ⇒ 结果随导出顺序漂移。
   *
   * 同一入口的多次调用仍共用一份 run 表（`#120`：递归指纹依赖对象身份）。
   */
  entryKey: string;
  /**
   * memo **miss** 时重取模块表。共享的依赖导出表里，可变依赖（顶层
   * `let`/被就地改写的 `const` 容器）的活状态同样跨入口泄漏；这里按入口
   * 重建**可安全重建**的那部分（见 {@link freshMutableDepModules}）。
   */
  freshModules?: () =>
    | Record<string, AbsModuleExports | Record<string, unknown>>
    | undefined;
};

function evalRunOf(
  source: string,
  modules?: Record<string, AbsModuleExports | Record<string, unknown>>,
  inject?: RunTranspiledOptions,
  /**
   * 作用域 mock 覆盖的 memo 区分位（Bug 455）。
   * mock fn 的 formatAbs 只展形参不展返回值 ⇒ 两个作用域的同名 mock
   * 指纹相同 ⇒ 键里必须带作用域名，否则共用同一份模块求值结果。
   */
  scopeKey?: string,
  isolation?: EvalRunIsolation,
): Record<string, unknown> | undefined {
  // 内容指纹（CLI 每次新建 inject/modules 对象时身份键会 miss）
  // BUG-056：键带**轮次前缀**（跨轮不复用活状态；整表作废会破坏轮内身份）
  const isoKey = isolation === undefined ? "" : `|entry=${isolation.entryKey}`;
  // 键反映**实际执行**的注入包：effectiveRunInjection 按源码派生缺省的逃生舱
  // 字段（宿主编排层注册派生器时）——派生内容必须进键，否则派生器注册变化
  // （或源码指令变化而 fn 指纹不变）会回放陈旧表。
  const mKey = `${currentEvalRoundEpoch()}#${source}|${scopeKey ?? ""}${isoKey}|${runTranspiledOptionsMemoKey(
    effectiveRunInjection(source, {
      ...(inject ?? {}),
      mode: "analyze" as const,
      ...(modules ? { modules } : {}),
    }),
  )}`;
  // BUG-056：按轮取表（上一轮的活 `let` 状态不得跨轮复用）
  const memo = evalRunMemoForRound();
  if (memo.size >= 256) {
    const oldest = memo.keys().next().value;
    if (oldest !== undefined) memo.delete(oldest);
  }
  let run = memo.get(mKey);
  if (run === undefined) {
    // mode 恒为 analyze；modules 优先参数、缺则 inject.modules（与 evalAnalyzeOpts 同口径）
    const merged = isolation?.freshModules?.() ?? modules ?? inject?.modules;
    // 模块体求值的 soft may-throw 效果由 `runTranspiled` 统一隔离（见 run.ts）
    // ——装载期成因不得记到正在求值的函数名下。
    const r = tryRunTranspiled(source, {
      ...(inject ?? {}),
      mode: "analyze" as const,
      ...(merged ? { modules: merged } : {}),
    });
    if (r === undefined) return undefined;
    run = r;
    memo.set(mKey, run);
  }
  return run;
}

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

/** body 是否引用指定标识符（自递归检测；非计算 property key 不计数） */
/** 类声明的构造器形参个数（类方法桥实例化用：无显式 ctor → 0）
 *
 *  导出（模块内）：check-may-throw.ts 的**实例方法桥**（Bug 379）须与此处
 *  同口径实例化（构造实参取 {@link ctorParamAbsArgs}）——两处各写一份会漂移。 */
export function ctorParamCountOf(
  fileAst: ReturnType<typeof babelParse>,
  clsName: string,
): number {
  return ctorParamNodesOf(fileAst, clsName).length;
}

/**
 * 递归给对象 Abs 的**对象槽**打「键集不完备」标记：开放对象 Abs 自己标，
 * 嵌套槽 Abs 里再出现开放对象同样标（`Object.keys(x.a.b)` 也要诚实折
 * partial——合法实参 `{a:{b:1, c:2}}` 的 `c` 不在声明槽里）。
 *
 * 标记只落在 Abs 值上；Shape 是共享/可复用的，需要改槽时复制 Shape 与槽表
 * （`{...s, slots}`），绝不原地改。无变化时返回原 Abs（不额外分配）。
 */
function markOpenObjSlots(a: Abs): Abs {
  const s = a.shape;
  if (s.k !== "obj") return a;
  let slots: Extract<Shape, { k: "obj" }>["slots"] | undefined;
  for (const [k, slot] of Object.entries(s.slots)) {
    const v = slot.value;
    if (v.shape.k !== "obj") continue;
    const marked = markOpenObjSlots(v);
    if (marked === v) continue;
    if (slots === undefined) slots = { ...s.slots };
    slots[k] = { ...slot, value: marked };
  }
  const base = slots === undefined ? a : { ...a, shape: { ...s, slots } };
  return s.open === true ? markKeySetOpenAbs(base) : base;
}

/**
 * TS 注解形状 → 入口 Abs。开放对象（`{a: number}` / `object` / `{}` 与带
 * 未建模成员的具名声明）额外打 **键集不完备** 标记（`markKeySetOpenAbs`），
 * 嵌套对象槽递归同口径（见 {@link markOpenObjSlots}）。
 *
 * `open: true` 只表示「可能有未知键」（`"b" in x` / spread 面）；键家族
 * （Object.keys/values/entries）的精确折叠判据是独立标记
 * （`keySetIncompleteAbs`）。不标 ⇒ 合法更宽值 `{a: 1, b: 2}` 会让
 * `Object.keys(x)` 折成 exact `["a"]`（错精确）。
 * 标记只落在**本次新建的 Abs** 上：共享 Shape 可能被缓存 / 复用，不得污染。
 */
function annotationAbsOf(shape: Shape | undefined, term?: Term): Abs {
  const base = abs(shape ?? { k: "any" }, term, pTrue, "path");
  return markEntryDomainAbs(
    markOpenObjSlots(shape === undefined ? base : withProvenance(base, "declared")),
  );
}

/**
 * 声明类型 → 入口 Abs（不可映射 / 无注解 ⇒ any）。
 *
 * 与 {@link annotationAbsOf} 的差别只在输入侧：这里直接吃 Abs 级映射
 * （{@link absTypeForTsAnnotation}，节点优先、文本兜底），因此 `null` /
 * `undefined` / `void` 的字面量精度（lit term）能带进入口域——
 * `x: string | null` 不再因为一个可空成员整条退 any（否则 check / `--json` /
 * LSP 报 any，而同一份产物的 dts 形参位仍印 `string | null`）。
 */
function annotationAbsForText(
  text: string | undefined,
  term?: Term,
  env?: AnnotationEnv,
  node?: unknown,
  source?: string,
): Abs {
  const mapped = absTypeForTsAnnotation({ text, node }, env, source);
  return mapped ? entryAbsOfMapped(mapped, term) : abs({ k: "any" }, term, pTrue, "path");
}

/** 已映射的声明类型 → 入口 Abs（path 置信、declared 来源、开放键集、入口域标记）。 */
function entryAbsOfMapped(mapped: Abs, term?: Term): Abs {
  const base = abs(mapped.shape, mapped.term ?? term, pTrue, "path");
  const mappedFacets = mapped.facets ? { ...base, facets: mapped.facets } : base;
  const annotated = markOpenObjSlots(withProvenance(mappedFacets, "declared"));
  return markEntryDomainAbs(annotated);
}

/**
 * **单一入口域**（check / test / L2 / dts / guard / zod / standard 共用）。
 *
 * 入口证据只有这几条：注解文本（含类型参数 / 同文件 / 导入声明 / 内建）、
 * 重载签名（有重载的位取重载声明类型的并，见 overloadParamDomainsOf）、
 * 默认值初始化式、`?` 可选位、rest 形参。此前 core 泛化面与 service entry@
 * 各写一份，四种组合（默认+解构 / 可选 / rest / 元组 rest）反复出现口径
 * 漂移。本函数把「形参 → 声明 Abs + 求值实参」收敛到一处。
 */
export type EntryParamDomain = {
  name: string;
  kind: FormalParam["kind"];
  optional: boolean;
  tsType?: string;
  /** 签名面 / 绑定面的声明域（注解 ∪ 默认值 ∪ 可选 undefined）。 */
  abs: Abs;
  /** 入口求值实参（rest 展开 / 可选单参）。 */
  evalArgs: Abs[];
};

export type EntryDomain = {
  params: EntryParamDomain[];
  /** 扁平求值实参（`$restBind` 直通协议）。 */
  args: Abs[];
  typeParams: ReadonlyMap<string, Abs>;
  unresolved: string[];
  env: AnnotationEnv;
};

export function buildEntryDomain(
  fnName: string,
  source: string,
  formals: readonly FormalParam[],
  opts: {
    file?: ReturnType<typeof babelParse>;
    paramNodes?: readonly unknown[];
    annotationEnv?: AnnotationEnv;
    termFor?: (f: FormalParam, index: number) => Term | undefined;
  } = {},
): EntryDomain {
  // 文件级注解环境：同文件声明 / `typeof` 值表由工厂一次解析，调用方的导入表作底。
  const env: AnnotationEnv = {
    ...sameFileAnnotationEnv(source, opts.annotationEnv),
    typeParams: typeParamEnvOf(source, fnName),
  };
  const file = opts.file ?? babelParse(source);
  const paramNodes = opts.paramNodes ?? fnParamNodesOf(file, fnName);
  // 重载签名声明过的位：调用面是重载签名的全集，不是实现签名（规则见该函数）
  const overloads = overloadParamDomainsOf(source, fnName, env, formals);
  const unresolved: string[] = [...(overloads?.unresolved ?? [])];
  // 形参作用域（默认值初始化式可读前序形参；JS 默认参数按序求值）：map 回调
  // 顺序执行，故每个形参计算时此处已含全部前序位的入口域。
  const priorParamScope: Record<string, Abs> = {};
  const params: EntryParamDomain[] = formals.map((f, i) => {
    const term = opts.termFor?.(f, i);
    const mappedAbs =
      f.tsType === undefined && f.tsTypeNode === undefined
        ? undefined
        : absTypeForTsAnnotation({ text: f.tsType, node: f.tsTypeNode }, env, source);
    const declared = mappedAbs
      ? entryAbsOfMapped(mappedAbs, term)
      : abs({ k: "any" }, term, pTrue, "path");
    if (f.tsType !== undefined && mappedAbs === undefined) {
      unresolved.push(`${"name" in f ? f.name : f.placeholder}: ${f.tsType}`);
    }
    let domainAbs = declared;
    /** 重载声明的 rest 位 ⇒ 元素域并包成的数组域（求值实参与声明域共用） */
    let restShape: Extract<Shape, { k: "arr" }> | undefined;
    const overloadParts = overloads?.positions[i];
    if (overloadParts !== undefined && overloadParts.length > 0) {
      const union = overloadParts.reduce((x, y) => joinAbs(x, y));
      if (f.kind === "rest") {
        // rest 位的贡献是元素域 ⇒ 包成数组域；求值实参走 `$restBind` 直通协议（同 symbolicRestArgsOf 的数组分支）
        restShape = { k: "arr", element: union };
        domainAbs = entryAbsOfMapped(abs(restShape, undefined, undefined, "exact"), term);
      } else {
        domainAbs = entryAbsOfMapped(union, term);
      }
    } else if (f.kind === "default" && f.tsType === undefined) {
      // 无注解默认形参：初始化式即 TS 推断的形参类型。先读调用方给的
      // 形参节点（service 的 CJS 函数表达式没有可重新 parse 的声明作用域），
      // 再回落 file AST。
      let init: Abs | undefined;
      for (const raw of paramNodes) {
        const p = raw as
          | { type?: string; left?: { type?: string; name?: string }; right?: unknown }
          | undefined;
        if (p?.type === "AssignmentPattern" && p.left?.type === "Identifier" && p.left.name === f.name) {
          const declaredInit = defaultEntryAbsOf(p.right);
          if (declaredInit !== undefined) init = widenForAssign(declaredInit);
          break;
        }
      }
      init ??= defaultParamInitDomainOf(file, fnName, f.name, priorParamScope);
      if (init !== undefined) domainAbs = markEntryDomainAbs(init);
    } else if (f.kind === "pattern" && f.tsType === undefined && f.tsTypeNode === undefined) {
      // 无注解的解构形参带默认值（`{ a, b } = {} as Opts` / `{ a = 1 } = {}`）：初始化式
      // 即 TS 推断的形参类型（与标识符默认形参同口径）。此前只认 `Identifier` 左值 ⇒
      // 整个模式退 any ⇒ 体内 `a` / `b` 的读记假 may-throw。keepTs AST 优先（断言类型
      // 只在那里），调用方给的形参节点兜底（CJS 函数表达式没有可重新 parse 的作用域）。
      const declaredPattern =
        patternDefaultEntryDomainOf(fnParamNodesOf(keepTsAstOf(source), fnName)[f.index], f, env, source, term) ??
        patternDefaultEntryDomainOf(paramNodes[f.index], f, env, source, term);
      if (declaredPattern !== undefined) domainAbs = declaredPattern;
    }
    const declaredProvenance = provenanceOf(domainAbs);
    const optionalAbs = withOptionalUndefined(domainAbs, f);
    domainAbs =
      declaredProvenance !== undefined && optionalAbs !== domainAbs
        ? markEntryDomainAbs(withProvenance(optionalAbs, declaredProvenance))
        : optionalAbs;
    const evalArgs =
      f.kind === "rest"
        ? restShape
          ? [{ ...makeSymbolicRestAbs(), shape: restShape }]
          : symbolicRestArgsOf(f.tsType, env, f.tsTypeNode, source)
        : [domainAbs];
    if ("name" in f && typeof f.name === "string") priorParamScope[f.name] = domainAbs;
    return {
      name: "name" in f ? f.name : f.placeholder,
      kind: f.kind,
      optional: f.optional === true,
      ...(f.tsType !== undefined ? { tsType: f.tsType } : {}),
      abs: markExternalSourceObjects(domainAbs),
      evalArgs: evalArgs.map((a) => markExternalSourceObjects(a)),
    };
  });
  return {
    params,
    args: params.flatMap((p) => p.evalArgs),
    typeParams: env.typeParams ?? new Map(),
    unresolved,
    env,
  };
}

/**
 * 入口参数域的对象值 → **外部来源**标记（递归到对象槽 / 元组元素 / 联合臂，
 * 深度封顶）：这些对象由调用方在运行期提供，调用方可以传冻结 / 密封的实例
 * ⇒ 完整性谓词（`Object.isFrozen` …）不得折 definite（见 `key/instance-id.ts`）。
 * 返回入参（原地标记），便于在构造位置内联。
 */
function markExternalSourceObjects(a: Abs, depth = 0): Abs {
  if (depth > 4) return a;
  markExternalObject(a);
  const shape = a.shape;
  if (shape.k === "obj") {
    for (const slot of Object.values(shape.slots ?? {})) {
      const v = (slot as { value?: Abs }).value;
      if (v) markExternalSourceObjects(v, depth + 1);
    }
    return a;
  }
  if (shape.k === "tuple") {
    for (const el of shape.elements) markExternalSourceObjects(el, depth + 1);
    if (shape.rest) markExternalSourceObjects(shape.rest, depth + 1);
    return a;
  }
  if (shape.k === "brand") {
    markExternalSourceObjects(shape.shape, depth + 1);
    return a;
  }
  if (shape.k === "sum") {
    for (const arm of shape.members) markExternalSourceObjects(arm, depth + 1);
    return a;
  }
  if (shape.k === "arr") {
    markExternalSourceObjects(shape.element, depth + 1);
  }
  return a;
}

/**
 * 可选形参（TS `x?: T` / JSDoc `[x]`）的入口域并上 `undefined`。
 *
 * 省略实参时该绑定值就是 `undefined`（原生 `g()` 后 `x.toFixed()` 定抛），
 * 入口域不含它 ⇒ 签名自信发布「总函数」，而同一文件里 `g()` 的调用点已被
 * 折成 `never throws TypeError`（同进程两面互相打脸）。
 *
 * 只并 `kind === "id"` 的可选位：默认形参省略时取**默认值**（不是
 * undefined），rest 形参恒是数组——两者都不含 undefined 臂。
 */
function withOptionalUndefined(a: Abs, f: FormalParam | undefined): Abs {
  if (f?.optional !== true || f.kind !== "id") return a;
  if (mayBeUndefinedAbs(a)) return a;
  // join 造新 Abs（不继承 prop-flags）⇒ 入口域标记必须重打；`x?: T` 的
  // undefined 臂正是 BUG-208 要进 throws 域的那一臂。
  return markEntryDomainAbs(joinAbs(a, undefAbs()));
}

/**
 * 类方法桥 / 类入口的**构造实参**（BUG-020）。
 *
 * 此前一律补 `any` ⇒ 构造器体 `this.size = size` 把 `any` 写进实例槽 ⇒
 * 方法体里的 `this.size` 恒为 `any`：签名退成 `any`，而「any 参与的算术 /
 * 成员运算」升级成 **error 级** `nudo:entry-may-throw` ⇒ 合法 `.ts` 类卡 CI。
 * 同一份源码的 dts 面却给出 `size: number` —— 两面结论相反。
 *
 * 构造器形参的注解本来就在形参面上（`FormalParam.tsType`，与类入口签名同源，
 * 含参数属性 `constructor(private size: number)`）⇒ **注解即域**：有注解按
 * {@link absTypeForTsAnnotation} 映射（节点优先），无注解才补 `any`（与普通入口「未约束 =
 * any」同口径，不是 unknown）。
 *
 * 参数属性在本仓的默认解析下已糖化成 `this.<name> = <name>` 赋值 ⇒ 实参带上
 * 注解后槽位自然得到域，不需要另建播种通道。
 */
/**
 * BUG-435：构造器参数属性 / 默认形参的初始化式域。
 *
 * `constructor(public z = 1)` 的 `z` 在 TS 里是 `number`（默认值拓宽），
 * 此前 `ctorParamAbsArgs` 只看注解 ⇒ 无注解默认值落 any ⇒ `this.z + 1`
 * 记假 may-throw。与普通形参 `defaultParamInitDomainOf` 同口径。
 */
function ctorParamDefaultDomainOf(
  fileAst: ReturnType<typeof babelParse>,
  clsName: string,
  paramName: string,
): Abs | undefined {
  for (const raw of ctorParamNodesOf(fileAst, clsName)) {
    let p = raw as { type?: string; parameter?: unknown };
    if (p?.type === "TSParameterProperty") p = p.parameter as { type?: string };
    const ap = p as
      | { type?: string; left?: { type?: string; name?: string }; right?: unknown }
      | undefined;
    if (ap?.type !== "AssignmentPattern" || ap.left?.type !== "Identifier" || ap.left.name !== paramName) {
      continue;
    }
    const init = defaultEntryAbsOf(ap.right);
    return init ? widenForAssign(init) : undefined;
  }
  return undefined;
}

export function ctorParamAbsArgs(
  fileAst: ReturnType<typeof babelParse>,
  clsName: string,
  /** 源码文本（TS 的 `v?: T` 标记在剥除 AST 里看不到，只能从源文本判定） */
  source?: string,
): Abs[] {
  const env: AnnotationEnv | undefined = source
    ? { ...sameFileAnnotationEnv(source), typeParams: typeParamEnvOf(source, clsName) }
    : undefined;
  return ctorFormalsOf(fileAst, clsName, source).map((f) => {
    const domainAbs =
      f.tsType !== undefined
        ? annotationAbsForText(f.tsType, undefined, env, f.tsTypeNode, source)
        : f.kind === "default"
          ? ctorParamDefaultDomainOf(fileAst, clsName, f.name) ??
            abs({ k: "any" }, undefined, pTrue, "path")
          : abs({ k: "any" }, undefined, pTrue, "path");
    return withOptionalUndefined(domainAbs, f);
  });
}

/**
 * 类声明的构造器**形参节点表**（顶层 ClassDeclaration 扫描的唯一遍历实现：
 * 类不存在 / 无显式 ctor → 空表）。
 *
 * 遍历口径只在此处维护（含 Bug 1031：`export { q };` 是**说明符语句**——
 * ExportNamedDeclaration 且 declaration === null，不可解引用 `decl.type`，
 * 否则空指针 TypeError 被调用点的空 catch 吞掉 ⇒ 类方法签名塌 unknown ⇒
 * 契约违规降级 ⇒ check 假绿）。
 *
 * ctorParamAbsArgs（构造实参，BUG-020 起按注解构造）与 ctorFormalsOf（类
 * 入口签名面形参表）共用同一遍历 ⇒ 个数与形参表永远一致（否则签名面显示 N
 * 个形参、而构造实参只补 M 个 ⇒ 两面自相矛盾）。
 */
function ctorParamNodesOf(
  fileAst: ReturnType<typeof babelParse>,
  clsName: string,
): unknown[] {
  // BUG-359：类节点解析走共享遍历（裸 ClassDeclaration + 类表达式 + 直接
  // 导出）——旧实现只认「有 declaration 字段的语句 + ClassDeclaration」⇒
  // `class C {…} export { C }` 与 `export const C = class {…}` 的构造器形参
  // 表恒空（类入口元数 0、参数属性 `this.x` 失域）。
  const c = classNodeForName(fileAst, clsName);
  if (!c) return [];
  for (const m of c.body?.body ?? []) {
    const mem = m as { kind?: string; params?: unknown[] };
    if (mem.kind === "constructor") return mem.params ?? [];
  }
  return [];
}

/**
 * 类声明的**构造器形参表**（类入口签名面用；无显式 ctor → 空表）。
 * 遍历/个数口径与 {@link ctorParamCountOf} 同源（ctorParamNodesOf）。
 */
function ctorFormalsOf(
  fileAst: ReturnType<typeof babelParse>,
  clsName: string,
  source?: string,
): FormalParam[] {
  return formalParamsFromNodes(ctorParamNodesOf(fileAst, clsName) as never, source);
}

/**
 * 类成员键名（Bug 105）：Identifier（非计算）/ 字符串字面量 / 数字字面量 /
 * **静态计算字面键**（`["mk"]`）都返回稳定名；动态计算键（`[k]`）无稳定名
 * ⇒ undefined；类方法的 well-known symbol 键 `[Symbol.X]` ⇒ 引擎槽键投影
 * `@@X`。
 *
 * 「类成员叫什么」只有一份实现（`scan/member-keys.ts` 的 `memberKeyNameOf`）：
 * 语义索引的入口表、`classMethodIsStatic`（值域类方法桥与证据域桥共用）、
 * `extractFn` 的类方法表、对象方法表都经它定名。这里只做一行委托——另写一份
 * 的话，`[Symbol.iterator]` 在入口表里有名字、在这里却查不到 ⇒ 静态/实例判定
 * 落空、值域桥取不到方法体。
 */
function classMemberKeyOf(
  mem: {
    type?: string;
    key?: { type?: string; name?: string; value?: unknown } | undefined;
    computed?: boolean;
  },
  literalConsts?: ReadonlyMap<string, string>,
): string | undefined {
  return memberKeyNameOf(mem, literalConsts);
}

const moduleLiteralConstsCache = new WeakMap<object, ReadonlyMap<string, string>>();

/** 模块顶层字面量 const 表（计算成员键的稳定实体名）；同一 AST 只算一次。 */
function moduleLiteralConstsOf(file: ReturnType<typeof babelParse>): ReadonlyMap<string, string> {
  const cached = moduleLiteralConstsCache.get(file);
  if (cached !== undefined) return cached;
  const consts = literalConstValuesOf(file.program.body);
  moduleLiteralConstsCache.set(file, consts);
  return consts;
}

/** 类体成员是否为可登记的函数入口（方法 / getter；跳过 ctor / setter / 字段） */
function isRegistrableClassMethod(mem: {
  type?: string;
  kind?: string;
}): boolean {
  if (
    mem.type !== "MethodDefinition" &&
    mem.type !== "ClassMethod" &&
    mem.type !== "TSDeclareMethod"
  ) {
    return false;
  }
  return !mem.kind || mem.kind === "method" || mem.kind === "get";
}

/**
 * 类入口是否 getter（按**源码类声明**；own 优先、沿 superClass 链）。getter 入口
 * 的返回位是**读属性**的结果：值域桥（本文件 runCore）与证据域桥
 * （check-may-throw.ts）对它发 `$get` 而不是 `$invoke`——helper 两处共用。
 * 同名静态 / 实例成员并存时按普查名口径取实例（Bug 51）；消歧名
 * `C.static.m`（`explicitStatic`）点名静态成员。
 */
export function classMemberIsGetter(
  file: ReturnType<typeof babelParse> | undefined,
  clsName: string,
  methodName: string,
  explicitStatic = false,
): boolean {
  if (!file) return false;
  type ClassNode = {
    body?: { body?: unknown[] };
    superClass?: { type?: string; name?: string };
  };
  const classes = buildSemanticIndex(file).moduleClasses as ReadonlyMap<string, ClassNode>;
  const visited = new Set<string>();
  let curName: string | undefined = clsName;
  while (curName && !visited.has(curName)) {
    visited.add(curName);
    const cur = classes.get(curName);
    if (!cur) break;
    let instGetter = false;
    let instAny = false;
    let statGetter = false;
    let statAny = false;
    for (const m of cur.body?.body ?? []) {
      const mem = m as {
        type?: string;
        kind?: string;
        static?: boolean;
        computed?: boolean;
        key?: { type?: string; name?: string; value?: unknown };
      };
      if (!isRegistrableClassMethod(mem)) continue;
      if (classMemberKeyOf(mem, file ? moduleLiteralConstsOf(file) : undefined) !== methodName) continue;
      if (mem.static === true) {
        statAny = true;
        if (mem.kind === "get") statGetter = true;
      } else {
        instAny = true;
        if (mem.kind === "get") instGetter = true;
      }
    }
    if (instAny || statAny) {
      if (explicitStatic) return statGetter;
      return instAny ? instGetter : statGetter;
    }
    const sc = cur.superClass;
    curName = sc?.type === "Identifier" && typeof sc.name === "string" ? sc.name : undefined;
  }
  return false;
}

/**
 * 类方法的静态/实例判定（按**源码类声明**；判不出 → undefined = 静态）。
 *
 * BUG-004：值域类方法桥（本文件 runCore）与证据域桥（check-may-throw.ts）
 * 必须同口径——静态方法挂在**类值**上，实例桥 `$new` + `$invoke` 会把
 * 「接收者是实例 ⇒ 查不到静态方法」折成硬抛 ⇒ 签名退 never。helper 由
 * 两处共用，避免再次漂移。
 */
export function classMethodIsStatic(
  file: ReturnType<typeof babelParse> | undefined,
  clsName: string,
  methodName: string,
): boolean | undefined {
  if (!file) return undefined;
  type ClassNode = {
    type?: string;
    id?: { name?: string };
    body?: { body?: unknown[] };
    superClass?: { type?: string; name?: string };
  };
  /**
   * 类名 → 类节点：只读语义索引的模块顶层类表（与构造器形参表 / 实例桥同一个
   * 来源）。匿名 `export default class { … }` 以槽名 "default" 在表里（BUG-017 /
   * Bug 1156：缺了它，方法键 `default.m` 的实例方法会按静态方法走，必抛被折成
   * unknown 假绿）；块内 `var C = class` 与顶层同表（Bug 61：类表达式的导出身份
   * 是变量名，不是类表达式自身的内部 id）。
   */
  const classes = buildSemanticIndex(file).moduleClasses as ReadonlyMap<string, ClassNode>;
  // Bug 64：own 方法优先；own 没有该键 ⇒ 沿 superClass 链找**内部基类**的
  // 继承方法（`new Derived().m()` 直接调到 Base.prototype.m）。Base 是否
  // export 不应改变 Derived 的公共成员集合。
  const visited = new Set<string>();
  let curName: string | undefined = clsName;
  while (curName && !visited.has(curName)) {
    visited.add(curName);
    const cur = classes.get(curName);
    if (!cur) break;
    let sawAny = false;
    let sawInstance = false;
    for (const m of cur.body?.body ?? []) {
      const mem = m as {
        type?: string;
        kind?: string;
        static?: boolean;
        computed?: boolean;
        key?: { type?: string; name?: string; value?: unknown };
      };
      if (!isRegistrableClassMethod(mem)) continue;
      const name = classMemberKeyOf(mem, moduleLiteralConstsOf(file));
      if (name !== methodName) continue;
      sawAny = true;
      if (mem.static !== true) sawInstance = true;
    }
    // Bug 51：同名 static + 实例方法 ⇒ 普查口径是「实例方法占位」⇒ 求值桥
    // 也必须用**实例桥**（否则返回位取自 static，签名随成员书写顺序跳变）。
    if (sawAny) return !sawInstance;
    const sc = cur.superClass;
    curName = sc?.type === "Identifier" && typeof sc.name === "string" ? sc.name : undefined;
  }
  return undefined;
}

/**
 * 类导出入口的签名（**Bug 1096**）。
 *
 * `export class C {}` 的**类值本身**是一个导出符号：`new C(x)` 是**真实
 * 入口** ⇒ L2 门禁必须能归因「构造器无条件抛」（此前类导出不在入口表 ⇒
 * 构造器必抛在 check 面**完全不可见** ⇒ CI 闸门假绿）。
 *
 * 签名面 = **类值**（brand `C`）+ **构造器形参**（`new C(x)` 的实参位）：
 * 类不是被调用的函数（`C(x)` 是运行时 TypeError）⇒ 形参面取构造器形参，
 * 返回值取类值本身（不是 `any`、也不是 unknown——类值是**已知**的）。
 */
function classEntryPolyFn(
  fnName: string,
  source: string,
  opts: {
    modules?: Record<string, AbsModuleExports | Record<string, unknown>>;
    inject?: RunTranspiledOptions;
    file?: ReturnType<typeof babelParse>;
    annotationEnv?: AnnotationEnv;
  },
): PolyFn | undefined {
  const fileAst = opts.file ?? babelParse(source);
  const evalRun = evalRunOf(
    source,
    opts.modules,
    scopeSelectedInject(opts.inject, fnName, fileAst),
    undefined,
    entryIsolationOf(source, fileAst, opts.modules ?? opts.inject?.modules, undefined, fnName),
  );
  if (!evalRun) return undefined;
  const slot = resolveExportSlotCall(fileAst, fnName, evalRun);
  // 槽位口径与类方法桥同源（export-slot.ts：cjs-member 与 named 同键取值）
  const raw = slot ? evalRun[slot.key] : evalRun[fnName];
  if (!raw || typeof raw !== "object" || !("shape" in (raw as object))) return undefined;
  const clsAbs = raw as Abs;
  // 类值 = brand + `ctor: true` facet（实例 brand 无此 facet）
  if (clsAbs.shape.k !== "brand" || clsAbs.shape.ctor !== true) return undefined;
  const formals = ctorFormalsOf(fileAst, fnName, source);
  const params = formals.length > 0 ? formalParamSignatureNames(formals) : [];
  const annotationEnv: AnnotationEnv = {
    ...sameFileAnnotationEnv(source, opts.annotationEnv),
    typeParams: typeParamEnvOf(source, fnName),
  };
  const typeParams: TypeParam[] = formals.map((f, i) => {
    // 构造器形参的 TS 声明类型（无注解 ⇒ 默认值域 / 无约束 any，与普通入口同口径）
    const domainAbs =
      f.tsType !== undefined
        ? annotationAbsForText(f.tsType, undefined, annotationEnv, f.tsTypeNode, source)
        : f.kind === "default"
          ? ctorParamDefaultDomainOf(fileAst, fnName, f.name) ??
            abs({ k: "any" }, undefined, pTrue, "path")
          : abs({ k: "any" }, undefined, pTrue, "path");
    return {
      id: `A${i + 1}`,
      value: withOptionalUndefined(domainAbs, f),
    };
  });
  return {
    name: fnName,
    params,
    typeParams,
    symbolic: clsAbs,
    instantiate: () => clsAbs,
    display: formatPoly(fnName, params, params, typeParams, clsAbs),
    ...(formals.length > 0 ? { formals } : {}),
  };
}

function bodyReferencesName(body: Node, name: string): boolean {
  let found = false;
  // skip 口径：跳 loc/tokens 与非计算 MemberExpression.property（`a.name`
  // 的 name 不是对变量 name 的引用）；不跳 comments 系键、无 seen 去重
  //（与 bodyReferenceCount 同口径，见 ast-walk.ts 的差异表）
  walkAstNodes(body, { skipLoc: true, skipNonComputedProperty: true }, (n) => {
    const o = n as { type?: string; name?: unknown };
    if (o.type === "Identifier" && o.name === name) {
      found = true;
      return true; // 早退整棵走查（原 found 短路）
    }
    return;
  });
  return found;
}

/** 函数体是否引用 `names` 中的任一标识符（非计算 property key 不计数）。
 *  识别面不依赖入口**名**：`export default (…) => fib(…)` / `export { run as go }`
 *  的入口名与声明名不同，按名字查图会漏掉分枝递归。 */
function bodyReferencesAnyIn(body: Node, names: ReadonlySet<string>): boolean {
  if (names.size === 0) return false;
  let found = false;
  walkAstNodes(body, { skipLoc: true, skipNonComputedProperty: true }, (n) => {
    const o = n as { type?: string; name?: unknown };
    if (o.type === "Identifier" && typeof o.name === "string" && names.has(o.name)) {
      found = true;
      return true; // 早退整棵走查
    }
    return;
  });
  return found;
}

/** 函数体内对 name 的**引用次数**（非计算 property key 不计数；与
 *  {@link bodyReferencesName} 同遍历口径）。用于识别**多自引用**递归。 */
function bodyReferenceCount(body: Node, name: string): number {
  let count = 0;
  walkAstNodes(body, { skipLoc: true, skipNonComputedProperty: true }, (n) => {
    const o = n as { type?: string; name?: unknown };
    if (o.type === "Identifier" && o.name === name) {
      count++;
    }
  });
  return count;
}

/** 文件内「函数值绑定」图：每个名字 → 它绑定的函数节点。
 *
 *  为什么需要：求值面绕开注释只是**入口名**这一条识别口径
 *  （`bodyReferencesName(body, fnName)`）。递归也可以藏在模块级 / 函数内的
 *  `const` 箭头、局部 `function` 声明、命名函数表达式里——入口自己从不出现
 *  在函数体里，但一次调用就把求值器送进无界展开（V8 堆爆、进程 exit 134，
 *  且 `@nudo:budget` 无从生效）。图把「入口 → 局部函数值 → …」的调用链与
 *  递归环一并算出来，供入口识别与 L2 的 term 剥离共用。 */
type FnValueGraph = {
  /** 名字 → 该名字的**全部**函数值绑定。同名局部助手很常见（`walk` /
   *  `visit` / `step`），只留第一个会把分支递归的那份丢掉（实测漏检后
   *  单次 check 40s 的无界抽象展开）。 */
  defs: Map<string, Node[]>;
  /** 调用后会进入**分枝**递归的名字：环内某**定义节点**对同环被调方的引用
   *  条数之和 ≥2（`fib(n-1)+fib(n-2)`、互递归各调两次、`a→b+c` 两路各回 `a`）。
   *  每层 >1 条递归调用 ⇒ 乘性展开（宿主 OOM）；线性环（`a→b→a` 各一次）
   *  由既有深度预算界住。按**定义节点**分别求和（不按名字合并）：两个互不
   *  相干、恰好同名的线性助手不得被算成分枝。 */
  branchingInvolved: Set<string>;
};

const fnValueGraphCache = new WeakMap<object, FnValueGraph>();

function isFnValueNode(n: unknown): n is Node {
  if (n === null || typeof n !== "object") return false;
  const t = (n as Node).type;
  return (
    t === "ArrowFunctionExpression" ||
    t === "FunctionExpression" ||
    t === "FunctionDeclaration"
  );
}

/** 从文件 AST 构造函数值图（按 AST 身份缓存；AST 由 parseSource 的内容键
 *  缓存复用，故同一份源码只走一遍）。 */
function fnValueGraphOf(fileAst: object): FnValueGraph {
  const hit = fnValueGraphCache.get(fileAst);
  if (hit !== undefined) return hit;
  const defs = new Map<string, Node[]>();
  const pushDef = (name: string, node: Node): void => {
    const list = defs.get(name);
    if (list === undefined) defs.set(name, [node]);
    else if (!list.includes(node)) list.push(node);
  };
  walkAstNodes(fileAst as Node, { skipLoc: true }, (n) => {
    const o = n as {
      type?: string;
      id?: { type?: string; name?: unknown };
      left?: { type?: string; name?: unknown };
      init?: unknown;
      right?: unknown;
    };
    if (o.type === "FunctionDeclaration" || o.type === "FunctionExpression") {
      if (o.id?.type === "Identifier" && typeof o.id.name === "string") {
        pushDef(o.id.name, n as Node);
      }
      return;
    }
    if (o.type === "VariableDeclarator") {
      if (o.id?.type === "Identifier" && typeof o.id.name === "string" && isFnValueNode(o.init)) {
        pushDef(o.id.name, o.init as Node);
      }
      return;
    }
    // `let f; f = (…) => …` / `f = function (…) {…}`（声明与赋值分离）
    if (o.type === "AssignmentExpression") {
      if (o.left?.type === "Identifier" && typeof o.left.name === "string" && isFnValueNode(o.right)) {
        pushDef(o.left.name, o.right as Node);
      }
    }
  });
  // 邻接：函数**体**里引用到的其它函数值名（含自身 ⇒ 直接自递归）。
  // 只走 body：函数节点自身的 `id` 也是 Identifier（`function fib(){}`），
  // 走节点会把每个具名函数都当成自引用；形参/默认值不参与调用链可达性
  //（与 {@link bodyReferencesName} 同口径）。同名绑定**分别**留出边表
  //（分枝判据按节点求和），可达性用合并表（`walk` 的任一份都可能被调到）。
  const nodeEdges = new Map<string, Array<Map<string, number>>>();
  const edges = new Map<string, Map<string, number>>();
  for (const [name, nodes] of defs) {
    const perNode: Array<Map<string, number>> = [];
    const merged = new Map<string, number>();
    for (const node of nodes) {
      const out = new Map<string, number>();
      const fnBody = (node as { body?: Node }).body;
      if (fnBody !== undefined) {
        walkAstNodes(fnBody, { skipLoc: true, skipNonComputedProperty: true }, (n) => {
          const o = n as { type?: string; name?: unknown };
          if (o.type === "Identifier" && typeof o.name === "string" && defs.has(o.name)) {
            out.set(o.name, (out.get(o.name) ?? 0) + 1);
          }
        });
      }
      perNode.push(out);
      for (const [t, c] of out) merged.set(t, (merged.get(t) ?? 0) + c);
    }
    nodeEdges.set(name, perNode);
    edges.set(name, merged);
  }
  // 可达集（显式栈，避免深链递归）；环 = 能回到自身的名字。
  const reachMemo = new Map<string, Set<string>>();
  const reachOf = (start: string): Set<string> => {
    const memo = reachMemo.get(start);
    if (memo !== undefined) return memo;
    const seen = new Set<string>();
    const stack = [...(edges.get(start) ?? new Map<string, number>()).keys()];
    while (stack.length > 0) {
      const m = stack.pop() as string;
      if (seen.has(m)) continue;
      seen.add(m);
      for (const x of (edges.get(m) ?? new Map<string, number>()).keys()) {
        if (!seen.has(x)) stack.push(x);
      }
    }
    reachMemo.set(start, seen);
    return seen;
  };
  const cyclic = new Set<string>();
  for (const name of defs.keys()) {
    if (reachOf(name).has(name)) cyclic.add(name);
  }
  // 分枝环源：环内某个**定义节点**对**同 SCC** 的被调方的引用条数之和 ≥2。
  // 同 SCC 判据 = 「本节点 → target」边存在且 target 能回到本节点（可达集
  // 含本节点）。按节点分表求和：`a→(b, c)`（`b`、`c` 各回 `a`）是两路分枝，
  // 但单独看每条边都只有 1 次，按「单 target ≥2」判会漏（实测漏检后单次
  // check 17s）；按名字合并又会把两个同名但互不相干的线性助手误判成分枝。
  const branchingSources = new Set<string>();
  for (const name of cyclic) {
    for (const out of nodeEdges.get(name) ?? []) {
      let recursiveRefs = 0;
      for (const [target, count] of out) {
        if (reachOf(target).has(name)) recursiveRefs += count;
      }
      if (recursiveRefs >= 2) {
        branchingSources.add(name);
        break;
      }
    }
  }
  const branchingInvolved = new Set<string>();
  for (const name of defs.keys()) {
    if (branchingSources.has(name)) {
      branchingInvolved.add(name);
      continue;
    }
    for (const m of reachOf(name)) {
      if (branchingSources.has(m)) {
        branchingInvolved.add(name);
        break;
      }
    }
  }
  const graph: FnValueGraph = { defs, branchingInvolved };
  fnValueGraphCache.set(fileAst, graph);
  return graph;
}

/** 入口是否必须有界试算：直接自引用（任何形状），或调用链进入**分枝**递归。
 *
 *  分枝环（每层 >1 条递归调用）在抽象域里是乘性展开，无界求值会先把 V8 堆
 *  吃爆再谈预算；线性互递归（`a→b→a` 各一次）没有这个放大面，仍走既有
 *  depth/calls 预算（@nudo:budget 照常可归因）。 */
function entryNeedsBoundedTrial(
  source: string,
  fnName: string,
  fileAst: ReturnType<typeof babelParse> | undefined,
  body: Node,
): boolean {
  if (fnName.includes(".")) return false;
  if (bodyReferencesName(body, fnName)) return true;
  const ast = fileAst ?? babelParse(source);
  // 按**体引用**而不是入口名查图：default 导出 / 别名导出（`export { run as go }`）
  // 的入口名不是声明名，`branchingInvolved.has(fnName)` 会漏（实测 default 匿名
  // 箭头继承分枝递归 ⇒ 单次 check 47s 的无界抽象展开）。
  return bodyReferencesAnyIn(body, fnValueGraphOf(ast).branchingInvolved);
}

/** BUG-248：顶层函数对**自身名**的引用次数（类方法面返回 0——方法名不在
 *  导出表，递归经 `$invoke` 而非顶层名调用）。L2 入口 may-throw 求值用：
 *  多自引用（>1）的 α 实参 term 会让求值预算键按分支指数增长、且环检测
 *  键含 term 身份 ⇒ 每层都不同 ⇒ 堆在预算生效前爆掉。剥掉 term 身份
 *  求值即恢复「同抽象实参 = 同键」的环检测语义。
 *
 *  间接递归（入口调用局部递归函数值）与多自引用**同一症状**：α 实参 term
 *  逐层变形 ⇒ 环检测失效。因此进入**分枝**递归环的入口按「多自引用」口径
 *  返回 2 ——使 L2 剥掉 term，而不是等到堆爆。线性环（每层一条递归调用）
 *  没有乘性放大面，仍走既有 depth/calls 预算（保持可归因的诊断）。 */
export function entrySelfReferenceCount(
  source: string,
  fnName: string,
  fileAst?: ReturnType<typeof babelParse>,
): number {
  if (fnName.includes(".")) return 0;
  const ex = extractFn(source, fnName, fileAst);
  if (!ex) return 0;
  const direct = bodyReferenceCount(ex.body, fnName);
  if (direct > 1) return direct;
  // 间接递归（入口自身不引用自己，但调用链进入递归环）：term 逐层加深会让
  // L2 环检测失效（与 BUG-248 的多自引用同病），剥掉 term 恢复环检测。
  // 只对**分枝**环这么做：线性环（`a→b→a` 各一次）靠既有预算界即可收敛，
  // 剥 term 反而把可归因的 depth/calls 预算截断变成 cycle（诊断退化）。
  // 判据按**体引用**而非入口名（default / 别名导出的名字不同）。
  const branching = bodyReferencesAnyIn(
    ex.body,
    fnValueGraphOf(fileAst ?? babelParse(source)).branchingInvolved,
  );
  return branching ? 2 : direct;
}

/** 进程内 L0：同 (source, fn, refine 指纹, budget, label) 的 generalize 结果 */
/** L3：会话常驻 + 上限，超出按 LRU 逐出最旧条目 */
const MAX_GENERALIZE_MEMO = 1024;
const generalizeMemo = new DependencyMemo<PolyFn | undefined>(MAX_GENERALIZE_MEMO);

/**
 * BUG-248：自递归函数在 B（求值）路径上**有界试算**的默认上限。
 *
 * 口径 = 「递归在抽象域里的**收敛半径**」：可收敛的自递归都是结构投影型
 * （`staticName(node.object)`），层数被 lazy 模板的展开预算
 * （{@link LAZY_TEMPLATE_DEPTH}）封住，再留一帧给入口。**不可**按「够深
 * 就好」取值：病态递归的单帧开销随层数**乘性**放大（实测 `bin(n-1)+bin(n-2)`
 * 试算 depth=5 即 2GB 堆爆，depth=4 几十帧内收敛并报截断），所以 depth 必须
 * 贴着收敛半径而不是贴着全局预算（64）。
 *
 * 两个维度都收紧：depth 防单帧乘性放大，calls 防分支宽爆。
 */
const SELF_RECURSION_TRIAL_DEPTH = LAZY_TEMPLATE_DEPTH + 1;
const SELF_RECURSION_TRIAL_CALLS = 512;

/**
 * 试算上限：默认值 ── 但显式 `@nudo:budget depth=/calls=` 抬得更高时照常
 * 生效（用户显式要的宽度，与探针/eval 预算同一旋钮）。
 */
function selfRecursionTrialLimits(
  fnBudget: { depth?: number; calls?: number } | undefined,
): { depth: number; calls: number } {
  return {
    // BUG-172：试算同样不得越过宿主栈安全线（@nudo:budget 的值可能远大于它）。
    depth: Math.min(
      MAX_SAFE_CALL_DEPTH,
      Math.max(SELF_RECURSION_TRIAL_DEPTH, fnBudget?.depth ?? 0),
    ),
    calls: Math.max(SELF_RECURSION_TRIAL_CALLS, fnBudget?.calls ?? 0),
  };
}

export function resetGeneralizeMemo(): void {
  generalizeMemo.reset();
  resetFnFpCache();
  resetHashSourceCache();
  // ABS-10：跨实例后置摘要同属 generalize 缓存栈（reset 是显式失效钩子；
  // 不清会让重跑拿到上一轮的共享 Abs 对象 ⇒ 跨轮状态复用）。
  resetFnSummaryCache();
  // BUG-056：evaluator 的 run 表同样要清（活模块状态，跨轮不可复用）
  evalRunMemo.clear();
  // BUG-133：`this:` 接收者解析 memo（按源确定性；跨轮清掉避免持有旧 Abs
  // 与整源 keepTs AST）
  thisReceiverMemo.clear();
  thisReceiverTypeTextMemo.clear();
  keepTsAstMemo.clear();
}

export function getGeneralizeMemoSize(): number {
  return generalizeMemo.size;
}

/**
 * LSP/宿主：`*.nudo.js` 变更后按路径定向逐出依赖它的 L0 条目。
 * 返回删除的条目数。查找与索引同走 stablePathKey——跨 Windows 盘符形态命中。
 */
export function evictGeneralizeMemoForPaths(paths: string[]): number {
  return generalizeMemo.evictForPaths(paths);
}

type DepFingerprint = { fp: string; paths: string[]; truncated: boolean };

/**
 * L3：loadModule 可达依赖内容指纹（与 check 整文件 memo 同一套 specs/传递规则）。
 * 仅 @nudo:import 不够——body 求值会经 loadModule 读普通 require/from。
 */
function refineDepsFingerprint(source: string, refine?: RefineResolveOpts): LoadDepsFingerprint {
  if (!refine?.loadModule || !refine.fromFile) {
    return { fp: "-", paths: [], contents: [], truncated: false, readError: false, gatedSidecars: [] };
  }
  return loadModuleDepsFingerprint(source, refine.loadModule, refine.fromFile);
}

function generalizeMemoKey(
  fnName: string,
  source: string,
  opts: {
    budget?: LeakBudget;
    label?: string;
    refine?: EffectiveContractOpts;
    file?: ReturnType<typeof babelParse>;
    /** checkSource 预计算：整文件一次指纹，所有 fn 的 L0 共用 */
    depsFp?: LoadDepsFingerprint;
    /** checkSource 预计算：ambient 侧车闭包指纹（独立调用时现算） */
    sidecarFp?: string;
    /** 宿主已求值的依赖导出表（specifier → AbsModuleExports） */
    modules?: Record<string, AbsModuleExports | Record<string, unknown>>;
    /** B run 注入包（modules/mocks/envGlobals/replacements/as）——透传
     *  runTranspiled；内容指纹进 memo 键（CLI 每次新建同对象也可命中） */
    inject?: RunTranspiledOptions;
  },
): { key: string; depPaths: string[]; truncated: boolean } {
  const r = opts.refine;
  const budget = opts.budget ?? defaultLeakBudget;
  const deps =
    opts.depsFp ??
    (r ? refineDepsFingerprint(source, r) : { fp: "-", paths: [], contents: [], truncated: false, readError: false, gatedSidecars: [] });
  // ambient 侧车闭包进键：侧车内容变更 → L0 失效；路径登记供定向逐出。
  // 截断（trunc:）/ 读错误（readerr:）→ 键不可信，调用方 fail-open。
  const sc =
    opts.sidecarFp ??
    (r?.loadModule && r.fromFile ? sidecarClosureFingerprint(r.fromFile, r) : undefined);
  const scPath =
    sc !== undefined && !sc.startsWith("trunc:") && r?.fromFile
      ? sidecarPathOf(r.fromFile)
      : undefined;
  // AST 可用时用 per-function 指纹：改未引用的兄弟函数不 invalidate 本函数
  const srcPart = generalizeSourceKeyPart(source, fnName, opts.file);
  const key = [
    srcPart,
    fnName,
    opts.label ?? "A",
    r ? `${loadModuleId(r.loadModule)}:${r.fromFile ?? ""}` : "-",
    deps.fp,
    sc ?? "-",
    `${budget.maxDepth}/${budget.maxNodes}`,
    moduleMapId(opts.modules),
    // 实际执行的注入包（宿主显式表优先，缺省按源码派生逃生舱）——派生内容
    // 必须进键：`generalizeSourceKeyPart` 用 per-function 指纹，管不到挂在
    // 其它语句上的 `@nudo:opaque` / `@nudo:as` 注释。
    runTranspiledOptionsMemoKey(
      effectiveRunInjection(source, { ...(opts.inject ?? {}), mode: "analyze" as const }),
    ),
  ].join("|");
  return {
    key,
    depPaths: scPath !== undefined ? [...deps.paths, scPath] : deps.paths,
    truncated:
      deps.truncated || deps.readError || (sc?.startsWith("trunc:") ?? false),
  };
}

function generalizeMemoGet(key: string): PolyFn | undefined | null {
  const hit = generalizeMemo.lookup(key);
  return hit.hit ? hit.value : null;
}

function generalizeMemoSet(
  key: string,
  value: PolyFn | undefined,
  depPaths: string[],
): void {
  generalizeMemo.set(key, value, depPaths);
}

/** L1/L2 只缓存完整可复用结果；截断/失败产生的 partial|opaque 不进缓存 */
function isCacheableAbs(a: Abs): boolean {
  return (
    a.conf === "exact" ||
    a.conf === "path" ||
    a.conf === "widened" ||
    a.conf === "mock"
  );
}

// Abs 键 / α-rename → generalize-key.ts
export {
  type VarRename,
  type InstHit,
  termKey,
  predKey,
  absKeyInner,
  collectTermVars,
  collectPredVars,
  collectAbsVars,
  collectAbsFreeVars,
  renameTerm,
  renamePred,
  renameAbs,
  renameShape,
  instantiateMemoKey,
  alphaRenameResult,
} from "./key/generalize-key.ts";
import {
  type InstHit,
  type VarRename,
  termKey,
  predKey,
  absKeyInner,
  collectTermVars,
  collectPredVars,
  collectAbsVars,
  collectAbsFreeVars,
  renameTerm,
  renamePred,
  renameAbs,
  renameShape,
  instantiateMemoKey,
  alphaRenameResult,
} from "./key/generalize-key.ts";
import {
  fnSummaryGet,
  fnSummarySet,
  resetFnSummaryCache,
  fnSummaryGetFnLevel,
  fnSummarySetFnLevel,
  noteFnLevelApplied,
} from "./key/fn-summary.ts";
import { alignSimpleBounds } from "./key/summary-bounds.ts";
import {
  fnLevelFields,
  getAbs14FastPathChannels,
  tryFnLevelFastPath,
  tryDegradedChannel,
} from "./key/summary-fastpath.ts";
import { hashSource } from "./key/hash-source.ts";

export type TypeParam = {
  id: string;
  value: Abs;
  /** ABS-14 PR2：该占位符的简单使用条件（只存不读；additive 可选字段） */
  bounds?: readonly import("./pred.ts").Pred[];
};

export type PolyFn = {
  name: string;
  params: string[];
  typeParams: TypeParam[];
  instantiate: (args: Abs[], phi?: Phi) => Abs;
  symbolic: Abs;
  display: string;
  /** 入口契约（@nudo:contract），供签名/inlay 展示 */
  entryReqs?: Array<{ param: string; pred: import("./pred.ts").Pred; display?: string }>;
  /**
   * 该入口的有效契约来源（`effectiveContract` 的真值，ADR 0001 §4 D3）。
   * 省略 = 无申报（纯推导）。发布门据此判断「用户是否申报过契约」——
   * 不读源码字符串、不按诊断码反推。
   */
  contractSource?: "handwritten" | "generated";
  /**
   * 形参表面（C4.1）：默认/rest/解构的契约可绑定名。
   * 与 params（求值展示名）并列；检查/侧车匹配走 formals。
   */
  formals?: FormalParam[];
  /** 有源码注解但解析器无法映射的形参（`name: text`；诊断用）。 */
  annotationUnresolved?: string[];
  /** 与 symbolic 同源的入口求值实参（rest 展开 / 可选 / 默认值）。 */
  entryArgs?: Abs[];
  /**
   * 函数形参的符号外延（与 typeParams 同 α 空间）。
   * symbolic 一次跑正常结束时从 env 快照拷出；instantiate 重跑不写。
   */
  fnRels?: Map<string, { abs: Abs; source: import("./hof.ts").RelSource }>;
  /**
   * 值形参（非函数）的提升快照，如 `items → arr(A1)`。
   */
  entryShapes?: Map<string, { abs: Abs; source: import("./hof.ts").RelSource }>;
  /** body 内对该形参的应用点（check/hover/dts 用） */
  hofSites?: import("./hof.ts").HofSite[];
  /**
   * Bug 389：本次求值被 **env 门禁**挡下（源码声明了 `@nudo:env`，但那个 env
   * **没解析出全局** ⇒ 无注入 ⇒ 函数体 fail-closed ⇒ 符号面 conf=opaque）。
   *
   * 门禁本身是对的（不注入就跑 ⇒ 宿主调用会假抛），但「因门禁而 opaque」**不
   * 是**「路径没覆盖」⇒ 诊断层不得把它当成「已解释」（否则唯一能提示「推断
   * 失败」的 `nudo:unknown-inference` 恰好在用户把 env 名写错时被吞掉）。
   */
  envGated?: boolean;
};

/**
 * 严格代码区（原生 strict mode code 的**词法**面）：按 AST 对象身份缓存。
 *
 * 严格性沿词法作用域**继承**——带 `"use strict"` 序言的函数体、class 体
 * （方法/字段/静态块/计算键整体是 strict code）内部的嵌套函数同样是 strict
 * code。只按条目自身 body 的指令判定会把嵌套函数的 body 判成 sloppy ⇒ 块级
 * 函数声明被 Annex B 提升（原生 ReferenceError 被折成 total）。
 *
 * 区间 = 函数体 BlockStatement / class 节点；区内子树不必再收（包含关系）。
 * 缓存键是 `parseSource` 返回的 File（LRU ⇒ 同文件复用同一对象）。
 */
const strictRegionCache = new WeakMap<
  object,
  Array<{ start: number; end: number }>
>();

function strictRegionsOf(file: object): Array<{ start: number; end: number }> {
  const cached = strictRegionCache.get(file);
  if (cached !== undefined) return cached;
  const out: Array<{ start: number; end: number }> = [];
  const add = (n: Node): void => {
    if (typeof n.start === "number" && typeof n.end === "number") {
      out.push({ start: n.start, end: n.end });
    }
  };
  const walk = (n: Node): void => {
    if (n.type === "ClassDeclaration" || n.type === "ClassExpression") {
      add(n);
      return;
    }
    // 指令序言只出现在函数体的 BlockStatement（Program 面由源级判据接管）⇒
    // 命中即「整个函数体是 strict code」区。
    if (n.type === "BlockStatement" && hasUseStrictDirective(n)) {
      add(n);
      return;
    }
    for (const key of VISITOR_KEYS[n.type] ?? []) {
      const child = (n as unknown as Record<string, unknown>)[key];
      if (Array.isArray(child)) {
        for (const c of child) {
          if (c && typeof c === "object" && typeof (c as Node).type === "string") {
            walk(c as Node);
          }
        }
      } else if (child && typeof child === "object") {
        // 类型注解/注释等非 Node 对象没有 type ⇒ 跳过（不等于漏走：@babel 的
        // VISITOR_KEYS 只列真子节点键，这里的防御只为类型安全）
        if (typeof (child as Node).type === "string") walk(child as Node);
      }
    }
  };
  walk(file as unknown as Node);
  strictRegionCache.set(file, out);
  return out;
}

/**
 * 入口表里由「类」承载的形态（类本体与类方法）。extractFn 的类扫描按类名 /
 * `类名.方法名` 组织登记，这些入口不走下面的兜底登记（兜底只认函数值节点）。
 */
const CLASS_ENTRY_FORMS: ReadonlySet<EntryForm> = new Set<EntryForm>([
  "class",
  "class-value",
  "class-method",
  "class-value-method",
]);

export function extractFn(
  source: string,
  fnName: string,
  fileAst?: ReturnType<typeof babelParse>,
): { params: string[]; body: Node; env: AstEnv; formals: FormalParam[] } | undefined {
  const file = fileAst ?? babelParse(source);
  const env = emptyEnv();
  const formalsByName = new Map<string, FormalParam[]>();
  // 源码面严格性（原生 strict mode code）：ESM 源（静态 import/export）**或**
  // Program 指令序言含 `"use strict"` ⇒ strict；Node 默认 CJS 无二者 ⇒ sloppy。
  // 与 B run 模块体的 strict 前缀同一判据（run.ts 的 sourceIsStrict）。env 条目
  // 透传给 body 编译单元。
  const fnStrict = sourceIsStrict(source, file);
  // 源级已 strict ⇒ 全部条目 strict，无需再收区间
  const strictRegions: ReadonlyArray<{ start: number; end: number }> = fnStrict
    ? []
    : strictRegionsOf(file);
  const inStrictRegion = (node: Node): boolean => {
    const start = node.start;
    const end = node.end;
    if (typeof start !== "number" || typeof end !== "number") return false;
    return strictRegions.some((r) => start >= r.start && end <= r.end);
  };
  /**
   * 条目严格性 = 源级严格 **∨** 函数体自身的指令序言 **∨** 函数体位于严格
   * 代码区（strict 函数体 / class 体内部——严格性沿词法作用域继承；body 区间
   * 落在区内即继承）。class 方法另有显式恒 strict 规则（类体本就是 strict
   * mode code，不依赖区间命中）。
   */
  const entryStrict = (body: Node): boolean =>
    fnStrict || hasUseStrictDirective(body) || inStrictRegion(body);

  // BUG-064：`export default <本地名>` 的导出槽是**标识符引用**，不是函数声明。
  // 记下本地名，循环结束后把它的条目别名成 "default"。
  let defaultLocalName: string | undefined;
  for (const stmt of file.program.body) {
    // export function / export const = fn / export default function
    let decl: Node = stmt;
    if (stmt.type === "ExportNamedDeclaration" && stmt.declaration) {
      decl = stmt.declaration;
    }
    if (stmt.type === "ExportDefaultDeclaration" && stmt.declaration) {
      decl = stmt.declaration;
      const d = decl as { type?: string; name?: string };
      if (d.type === "Identifier" && typeof d.name === "string") defaultLocalName = d.name;
    }
    if (decl.type === "FunctionDeclaration" && decl.id) {
      // source 必须传：`x?: T` 的 `?` 在剥除 AST 里已被删掉，只能从源文本判
      // （不传 ⇒ optional 恒 false ⇒ 可选形参的入口域不含 undefined）。
      const formals = formalParamsFromNodes(decl.params as never, source);
      env.fns.set(decl.id.name, {
        params: formalParamDisplayNames(formals),
        // Bug 399：逐位「可省略」标记（默认形参 / `?` / rest）——必选元数
        // 不再靠名字后缀猜（默认形参渲染成光秃秃的名字 ⇒ 被计成必选）
        optionalParams: formals.map((f) => f.optional === true),
        body: decl.body,
        async: decl.async === true,
        strict: entryStrict(decl.body),
      });
      formalsByName.set(decl.id.name, formals);
      // export default function named：同时登记 "default"（与 localNamedExports C4.4 同口径）
      if (stmt.type === "ExportDefaultDeclaration") {
        env.fns.set("default", env.fns.get(decl.id.name)!);
        formalsByName.set("default", formals);
      }
    }
    if (
      decl.type === "ClassDeclaration" &&
      ((decl as { id?: { name?: string } }).id?.name ||
        // Bug 1156：匿名 `export default class {}` 没有本地名 ⇒ 导出槽名
        // "default" 就是方法键前缀（`default.m`，与指令 scope / 类绑定同口径）。
        (stmt.type === "ExportDefaultDeclaration" &&
          !(decl as { id?: { name?: string } }).id))
    ) {
      // C4.2：导出 class 实例/静态方法 → `Class.method`
      const cname = (decl as { id?: { name?: string } }).id?.name ?? "default";
      const body = (decl as { body?: { body?: unknown[] } }).body?.body ?? [];
      // Bug 51：同名 static 与实例方法共用 `${cname}.${key}` 键 ⇒ 后写覆盖会把
      // **形参表**与返回拆到两个方法（且 extractFn 自建 env 供 @nudo:assume
      // / @nudo:invariant 锚定 ⇒ 引理被判「名字未绑定」= 假 error）。与
      // 语义索引入口表的登记口径一致：**同名时实例方法占位**。
      const instanceKeys = new Set<string>();
      for (const m of body) {
        const mm = m as {
          type?: string;
          kind?: string;
          static?: boolean;
          computed?: boolean;
          key?: { type?: string; name?: string; value?: unknown };
          body?: Node;
        };
        if (!isRegistrableClassMethod(mm) || !mm.body) continue;
        const k = classMemberKeyOf(mm, moduleLiteralConstsOf(file));
        if (k && mm.static !== true) instanceKeys.add(k);
      }
      for (const m of body) {
        const mem = m as {
          type?: string;
          kind?: string;
          static?: boolean;
          computed?: boolean;
          key?: { type?: string; name?: string; value?: unknown };
          params?: unknown[];
          body?: Node;
          async?: boolean;
        };
        if (!isRegistrableClassMethod(mem) || !mem.body) continue;
        // Bug 105：字符串 / 静态计算 / 数字键方法与 Identifier 键同口径
        const keyName = classMemberKeyOf(mem, moduleLiteralConstsOf(file));
        if (!keyName) continue;
        if (mem.static === true && instanceKeys.has(keyName)) continue;
        const fullName = `${cname}.${keyName}`;
        const formals = formalParamsFromNodes((mem.params ?? []) as never, source);
        env.fns.set(fullName, {
          params: formalParamDisplayNames(formals),
          // Bug 399：逐位「可省略」标记（默认形参 / `?` / rest）——必选元数
          // 不再靠名字后缀猜（默认形参渲染成光秃秃的名字 ⇒ 被计成必选）
          optionalParams: formals.map((f) => f.optional === true),
          body: mem.body,
          async: mem.async === true,
          // class 体恒 strict（原生：类定义整体是 strict mode code，与所在
          // 文件种类无关）⇒ 方法体内的块级函数声明不得 Annex B 提升。
          strict: true,
        });
        formalsByName.set(fullName, formals);
      }
    }
    if (decl.type === "VariableDeclaration") {
      for (const d of decl.declarations) {
        if (
          d.id.type === "Identifier" &&
          d.init &&
          (d.init.type === "ArrowFunctionExpression" ||
            d.init.type === "FunctionExpression")
        ) {
          const init = d.init as {
            params: Array<{ type: string; name?: string }>;
            body: Node;
            async?: boolean;
          };
          let formals = formalParamsFromNodes(init.params as never, source);
          // 形参自己没有注解时，按 TS 的**上下文类型**（声明器上的类型注解）
          // 补齐域——`const cb: Fn = (a) => a.toFixed()` 的 a 是 number。
          if (formals.some((f) => f.tsType === undefined)) {
            const ctx = contextualParamTypesOf(source, d.id.name);
            if (ctx) formals = applyContextualParamTypes(formals, ctx);
          }
          env.fns.set(d.id.name, {
            params: formalParamDisplayNames(formals),
            // Bug 399：逐位「可省略」标记（默认形参 / `?` / rest）——必选元数
            // 不再靠名字后缀猜（默认形参渲染成光秃秃的名字 ⇒ 被计成必选）
            optionalParams: formals.map((f) => f.optional === true),
            body: init.body,
            async: init.async === true,
            strict: entryStrict(init.body),
          });
          formalsByName.set(d.id.name, formals);
        }
      }
    }
    // export default (…) => … / function (…) / 匿名 function 声明：本地键 default
    if (
      stmt.type === "ExportDefaultDeclaration" &&
      (decl.type === "ArrowFunctionExpression" ||
        decl.type === "FunctionExpression" ||
        (decl.type === "FunctionDeclaration" && !decl.id))
    ) {
      const init = decl as unknown as {
        params: unknown[];
        body: Node;
        async?: boolean;
      };
      const formals = formalParamsFromNodes(init.params as never, source);
      env.fns.set("default", {
        params: formalParamDisplayNames(formals),
        // Bug 399：逐位「可省略」标记（默认形参 / `?` / rest）——必选元数
        // 不再靠名字后缀猜（默认形参渲染成光秃秃的名字 ⇒ 被计成必选）
        optionalParams: formals.map((f) => f.optional === true),
        body: init.body,
        async: init.async === true,
        strict: entryStrict(init.body),
      });
      formalsByName.set("default", formals);
    }
  }

  // BUG-064：把 `export default <本地名>` 的本地条目别名成 default（跨模块
  // 桥接取 `extractFn(dep, "default")` 时不再拿到空形参表 ⇒ 假红 param-mismatch）。
  if (defaultLocalName !== undefined && env.fns.has(defaultLocalName)) {
    env.fns.set("default", env.fns.get(defaultLocalName)!);
    const f = formalsByName.get(defaultLocalName);
    if (f) formalsByName.set("default", f);
  }

  // CJS：exports.f = fn / module.exports = { f(){} } / module.exports = fn
  const registerFnNode = (
    key: string,
    node: {
      type?: string;
      id?: { name?: string };
      params?: unknown[];
      body?: Node;
      async?: boolean;
    },
  ): void => {
    if (!node?.body) return;
    if (node.type !== "FunctionExpression" && node.type !== "ArrowFunctionExpression" && node.type !== "ObjectMethod" && node.type !== "ClassMethod" && node.type !== "FunctionDeclaration") {
      return;
    }
    const formals = formalParamsFromNodes((node.params ?? []) as never, source);
    env.fns.set(key, {
      params: formalParamDisplayNames(formals),
      // Bug 399：逐位「可省略」标记（默认形参 / `?` / rest）——必选元数
      // 不再靠名字后缀猜（默认形参渲染成光秃秃的名字 ⇒ 被计成必选）
      optionalParams: formals.map((f) => f.optional === true),
      body: node.body,
      async: node.async === true,
      // ClassMethod（防御面）恒 strict；其余按源级 ∨ 函数体指令 ∨ 严格区继承。
      strict: node.type === "ClassMethod" ? true : entryStrict(node.body),
    });
    formalsByName.set(key, formals);
  };
  const ident = (n: unknown): string | undefined => {
    const id = n as { type?: string; name?: string; value?: unknown } | undefined;
    if (!id) return undefined;
    if (id.type === "Identifier" && typeof id.name === "string") return id.name;
    if (id.type === "StringLiteral" || id.type === "NumericLiteral") return String(id.value);
    return undefined;
  };
  const isExportsTarget = (n: unknown): boolean => {
    const id = n as { type?: string; name?: string; object?: { name?: string }; property?: { name?: string } } | undefined;
    if (!id) return false;
    if (id.type === "Identifier") return id.name === "exports" || id.name === "module";
    if (id.type === "MemberExpression") {
      return id.object?.name === "module" && id.property?.name === "exports";
    }
    return false;
  };
  for (const stmt of file.program.body) {
    if (stmt.type !== "ExpressionStatement") continue;
    const expr = (stmt as { expression?: unknown }).expression as
      | { type?: string; operator?: string; left?: unknown; right?: unknown }
      | undefined;
    if (!expr || expr.type !== "AssignmentExpression" || expr.operator !== "=") continue;
    const left = expr.left as {
      type?: string;
      name?: string;
      object?: { type?: string; name?: string; object?: { name?: string }; property?: { name?: string } };
      property?: { type?: string; name?: string; value?: unknown };
      computed?: boolean;
    } | undefined;
    const right = expr.right as
      | { type?: string; properties?: unknown[]; id?: { name?: string }; params?: unknown[]; body?: Node; async?: boolean }
      | undefined;
    if (!left || !right) continue;
    const propName = left.property ? ident(left.property) : undefined;
    // module.exports = … / exports = …
    const isModuleExportsIdent =
      (left.type === "MemberExpression" &&
        left.object?.name === "module" &&
        left.property?.name === "exports") ||
      (left.type === "Identifier" && left.name === "exports");
    // exports.f = … / module.exports.f = …
    const isExportsMember =
      left.type === "MemberExpression" &&
      left.object &&
      (left.object.name === "exports" ||
        (left.object.object?.name === "module" && left.object.property?.name === "exports"));
    if (isModuleExportsIdent) {
      if (right.type === "ObjectExpression") {
        for (const p of right.properties ?? []) {
          const prop = p as { type?: string; key?: unknown; value?: unknown };
          const keyName = ident(prop.key);
          if (!keyName) continue;
          if (prop.type === "ObjectMethod" || prop.type === "ClassMethod") {
            registerFnNode(keyName, prop as never);
          } else {
            registerFnNode(keyName, prop.value as never);
          }
        }
      } else if (right.type === "Identifier") {
        const n = ident(right);
        // module.exports = localFn：键用本地名（localNamedExports 同口径）
        if (n) {
          // 若已是顶层声明，extract 已登记；此处仅补 CJS 赋值形态
        }
      } else {
        registerFnNode("default", right);
      }
      continue;
    }
    if (isExportsMember && propName) {
      registerFnNode(propName, right);
    }
  }

  // ── Bug 61 / 64 / 90：补充登记「模块边界可见、但无顶层声明位」的方法体 ──
  // extractFn 主循环只认 FunctionDeclaration / VariableDeclaration 的函数初值 /
  // 导出 ClassDeclaration 的 own 方法。类表达式（`export const C = class{}`）、
  // 内部基类的继承方法、ESM 对象字面量方法都不在其中 ⇒ extractFn 对这些普查
  // 名返回 undefined ⇒ check 面走 synthetic 兜底（打印 `_p0: any` 假形参），
  // 且 @nudo:assume / @nudo:invariant 的锚定面同样取不到方法体。
  type ClassLikeNode = {
    type?: string;
    id?: { name?: string };
    body?: { body?: unknown[] };
    superClass?: { type?: string; name?: string };
  };
  const allClasses = new Map<string, ClassLikeNode>();
  /**
   * 类名 → 类节点：只读语义索引的模块顶层类表（与构造器形参表 / 实例桥 /
   * 方法静态判定同一个来源）。块内 `if (c) { var C = class {…} }` 的 C 按 var
   * 作用域判 ⇒ 与顶层 `var C = class` 一样在表里（入口表也已登记它）。
   * 匿名 `export default class {…}` 只有导出槽名 default、没有绑定名：入口面
   * 的继承方法扫描（Bug 64）按绑定名组织，跳过它（与旧 program.body 遍历同口径）。
   */
  for (const [name, rawNode] of buildSemanticIndex(file).moduleClasses) {
    const node = rawNode as ClassLikeNode;
    if (node.type === "ClassDeclaration" && !node.id) continue;
    if (!allClasses.has(name)) allClasses.set(name, node);
  }
  const methodNodesOf = (
    d: ClassLikeNode,
  ): Array<{ key: string; node: unknown; isStatic: boolean }> => {
    const out: Array<{ key: string; node: unknown; isStatic: boolean }> = [];
    for (const raw of d.body?.body ?? []) {
      const mem = raw as {
        type?: string;
        kind?: string;
        static?: boolean;
        computed?: boolean;
        key?: { type?: string; name?: string; value?: unknown };
      };
      if (!isRegistrableClassMethod(mem)) continue;
      const k = classMemberKeyOf(mem, moduleLiteralConstsOf(file));
      if (!k) continue;
      out.push({ key: k, node: raw, isStatic: mem.static === true });
    }
    return out;
  };
  const superOf = (d: ClassLikeNode): string | undefined => {
    const sc = d.superClass;
    return sc?.type === "Identifier" && typeof sc.name === "string" ? sc.name : undefined;
  };
  // 类表达式 / 对象字面量方法（export 包装的 VariableDeclaration）
  for (const stmt of file.program.body) {
    if (stmt.type !== "ExportNamedDeclaration") continue;
    const vd = (stmt as { declaration?: unknown }).declaration as
      | {
          type?: string;
          declarations?: Array<{
            id?: { name?: string };
            init?: (Record<string, unknown> & { type?: string }) | undefined;
          }>;
        }
      | undefined;
    if (vd?.type !== "VariableDeclaration") continue;
    for (const dd of vd.declarations ?? []) {
      const name = dd.id?.name;
      const init = dd.init;
      if (!name || !init) continue;
      if (init.type === "ClassExpression" || init.type === "ClassDeclaration") {
        const ms = methodNodesOf(init as ClassLikeNode);
        const instanceKeys = new Set(ms.filter((m) => !m.isStatic).map((m) => m.key));
        for (const m of ms) {
          if (m.isStatic && instanceKeys.has(m.key)) continue; // Bug 51 同名裁决
          registerFnNode(`${name}.${m.key}`, m.node as never);
        }
      }
      if (init.type === "ObjectExpression") {
        for (const raw of (init.properties as unknown[] | undefined) ?? []) {
          const p = raw as {
            type?: string;
            kind?: string;
            computed?: boolean;
            key?: { type?: string; name?: string; value?: unknown };
            value?: { type?: string };
          };
          if (p.kind && p.kind !== "method") continue; // getter / setter 非入口
          const k = classMemberKeyOf(p, moduleLiteralConstsOf(file));
          if (!k) continue;
          // 成员键与模块级函数同名（`export function top` + `export const api =
          // { top() {} }`）：顶层函数优先，对象方法不以裸名覆盖它的形参表与方法
          // 体——它只登记在 `owner.key` 名下（下方 G2 循环），与语义索引入口表的
          // 同名排除同一裁决。
          if (env.fns.has(k)) continue;
          if (p.type === "ObjectMethod" || p.type === "ClassMethod") {
            registerFnNode(k, raw as never);
          } else if (p.type === "ObjectProperty" || p.type === "Property") {
            const v = p.value;
            if (v?.type === "FunctionExpression" || v?.type === "ArrowFunctionExpression") {
              registerFnNode(k, v as never);
            }
          }
        }
      }
    }
  }
  // Bug 64：导出子类的继承方法——映射到基类方法体（子类 own 方法优先）
  for (const [cname, cls] of allClasses) {
    const ownKeys = new Set(methodNodesOf(cls).map((m) => m.key));
    const seen = new Set<string>([cname]);
    let sup = superOf(cls);
    while (sup && !seen.has(sup)) {
      seen.add(sup);
      const base = allClasses.get(sup);
      if (!base) break;
      for (const m of methodNodesOf(base)) {
        if (ownKeys.has(m.key)) continue;
        ownKeys.add(m.key);
        registerFnNode(`${cname}.${m.key}`, m.node as never);
      }
      sup = superOf(base);
    }
  }

  // 本地 `export { foo as bar }` / `export { foo as default }`：导出名别名到同一 fn
  // （无 from 的 ExportNamedDeclaration 才是本地改名；有 from 的是 re-export 跳转）
  for (const stmt of file.program.body) {
    if (stmt.type !== "ExportNamedDeclaration" || stmt.declaration) continue;
    if ((stmt as { source?: unknown }).source) continue;
    const specs = ((stmt as { specifiers?: unknown[] }).specifiers ?? []) as Array<{
      type?: string;
      local?: { name?: string };
      exported?: { name?: string; value?: unknown };
    }>;
    for (const spec of specs) {
      if (spec.type !== "ExportSpecifier") continue;
      const localName = spec.local?.name;
      const exportedName = spec.exported?.name ?? spec.exported?.value;
      if (!localName || exportedName == null) continue;
      const exp = String(exportedName);
      if (exp === localName || env.fns.has(exp)) continue;
      const target = env.fns.get(localName);
      if (!target) continue;
      env.fns.set(exp, target);
      formalsByName.set(exp, formalsByName.get(localName) ?? []);
    }
  }

  // G2：nested function / class method / object method——与 listFnDirectiveScopes
  // 绑定名同口径（裸名 / C.m / owner.key）。顶层已登记的优先；anonymous 不进表；
  // class/object method 仍只收 method kind（ctor/get/set 不进 fn 表，与旧顶层口径一致）。
  for (const scope of listFnDirectiveScopes(file)) {
    if (env.fns.has(scope.name)) continue;
    if (scope.name === "<anonymous>") continue;
    const n = scope.node as {
      type?: string;
      kind?: string;
      params?: unknown[];
      body?: Node;
      async?: boolean;
    };
    const isFnLike =
      n.type === "FunctionDeclaration" ||
      n.type === "FunctionExpression" ||
      n.type === "ArrowFunctionExpression" ||
      n.type === "ClassMethod" ||
      n.type === "ClassPrivateMethod" ||
      n.type === "ObjectMethod";
    if (!isFnLike || !n.body) continue;
    if (
      (n.type === "ClassMethod" ||
        n.type === "ClassPrivateMethod" ||
        n.type === "ObjectMethod") &&
      n.kind &&
      n.kind !== "method"
    ) {
      continue;
    }
    // class 方法恒 strict（原生：类体是 strict mode code，与所在文件种类
    // 无关）⇒ 方法体内块级函数声明不得 Annex B 提升；ObjectMethod 不在此列
    // （按源级 ∨ 函数体自身指令序言）。
    const isClassMethod =
      n.type === "ClassMethod" || n.type === "ClassPrivateMethod";
    const formals = formalParamsFromNodes((n.params ?? []) as never, source);
    env.fns.set(scope.name, {
      params: formalParamDisplayNames(formals),
      // Bug 399：逐位「可省略」标记（默认形参 / `?` / rest）——必选元数
      // 不再靠名字后缀猜（默认形参渲染成光秃秃的名字 ⇒ 被计成必选）
      optionalParams: formals.map((f) => f.optional === true),
      body: n.body,
      async: n.async === true,
      strict: isClassMethod ? true : entryStrict(n.body),
    });
    formalsByName.set(scope.name, formals);
  }

  // BUG-108：对象字面量（含 `{ ...base }`）的方法体登记。
  // 语义索引入口表已登记这些成员键，但 `extractFn` 此前只在
  // 「export 包装的 VariableDeclaration 自有属性」上登记 env.fns ⇒ spread
  // 来源 / `export { api }` 形态的泛化取不到方法体，执法面只能合成假签名。
  const localObjectNodes = new Map<string, Node>();
  for (const stmt of file.program.body) {
    let d: Node = stmt;
    if (stmt.type === "ExportNamedDeclaration" || stmt.type === "ExportDefaultDeclaration") {
      d = (stmt.declaration ?? stmt) as Node;
    }
    if (d.type !== "VariableDeclaration") continue;
    for (const dd of d.declarations) {
      if (dd.id.type === "Identifier" && dd.init?.type === "ObjectExpression") {
        localObjectNodes.set(dd.id.name, dd.init);
      }
    }
  }
  const registerObjectFnBodies = (obj: Node | undefined, seen = new Set<Node>()): void => {
    if (!obj || obj.type !== "ObjectExpression" || seen.has(obj)) return;
    seen.add(obj);
    for (const raw of (obj as unknown as { properties?: Node[] }).properties ?? []) {
      const p = raw as Node & { kind?: string; argument?: Node & { name?: string } };
      if (p.type === "SpreadElement" || p.type === "SpreadProperty") {
        const arg = p.argument;
        const src =
          arg?.type === "Identifier" && arg.name
            ? localObjectNodes.get(arg.name)
            : arg?.type === "ObjectExpression"
              ? arg
              : undefined;
        if (src) registerObjectFnBodies(src, seen);
        continue;
      }
      const key = ident((p as unknown as { key?: unknown }).key);
      if (!key || env.fns.has(key)) continue; // 真顶层函数优先，不被对象成员覆盖
      if (p.type === "ObjectMethod" && (!p.kind || p.kind === "method")) {
        registerFnNode(key, p as never);
      } else if (p.type === "ObjectProperty") {
        const v = (p as unknown as { value?: Node }).value;
        if (v?.type === "FunctionExpression" || v?.type === "ArrowFunctionExpression") {
          registerFnNode(key, v as never);
        }
      }
    }
  };
  for (const obj of localObjectNodes.values()) registerObjectFnBodies(obj);
  for (const stmt of file.program.body) {
    if (stmt.type !== "ExportDefaultDeclaration") continue;
    if (stmt.declaration?.type === "ObjectExpression") registerObjectFnBodies(stmt.declaration);
  }

  // 入口表兜底登记：上面的扫描都按「声明器名 / 成员键」取名，看不到绑定名与
  // 键不同、或根本没有声明器名的入口（`const { b: bb } = { b: fn }` 的 bb、
  // `const [f] = [fn]` 的 f）。语义索引入口表按值对齐给出「入口名 → 值节点」
  // ⇒ 函数值形态的入口名尚未登记的，从索引节点登记。类与类方法形态由上面的
  // 类扫描负责；右值不是函数字面量的项（`exports.greet = boom` 的标识符右值）
  // 在 registerFnNode 的类型门处跳过。已登记的名字优先 ⇒ 这里只补定位缺口，
  // 不改既有定位结果。
  for (const entry of buildSemanticIndex(file).entryInfos) {
    if (CLASS_ENTRY_FORMS.has(entry.form) || env.fns.has(entry.name)) continue;
    const valueNode: Node = entry.node.type === "ObjectProperty" ? entry.node.value : entry.node;
    registerFnNode(entry.name, valueNode as never);
  }

  const fn = env.fns.get(fnName);
  if (!fn) return undefined;
  return { params: fn.params, body: fn.body, env, formals: formalsByName.get(fnName) ?? [] };
}

export function generalizeFromAst(
  fnName: string,
  source: string,
  opts: {
    budget?: LeakBudget;
    label?: string;
    /** 传入则把 @nudo:contract 挂到入口 param Abs */
    refine?: EffectiveContractOpts;
    /** 预解析 AST，避免 check 批量场景重复 parse */
    file?: ReturnType<typeof babelParse>;
    /** 预计算 load-deps 指纹（checkSource 整文件一次，避免 per-fn 重读） */
    depsFp?: LoadDepsFingerprint;
    /** 预计算 ambient 侧车闭包指纹（checkSource 整文件一次） */
    sidecarFp?: string;
    /** 宿主已求值的依赖导出表（specifier → AbsModuleExports） */
    modules?: Record<string, AbsModuleExports | Record<string, unknown>>;
    /** B run 注入包（modules/mocks/envGlobals/replacements/as）——透传
     *  runTranspiled；对象身份进 memo 键（调用方同文件内复用同一对象） */
    inject?: RunTranspiledOptions;
    /** 宿主提供的注解解析环境（跨文件 type 声明 / 内建表）。 */
    annotationEnv?: AnnotationEnv;
  } = {},
): PolyFn | undefined {
  // 种子动态域（@nudo:assume / @nudo:invariant）**不进 L0 键**（键只按源码/
  // 依赖/预算等静态身份；把种子塞进去会拆碎跨调用的缓存复用）⇒ 有种子时必须
  // 绕过 L0：命中缓存会跳过重新求值 ⇒ ① 引理消费账本不填（漏
  // `nudo:assume-relied`）；② 无种子条目被种子求值复用 → 漏折界（反之带折后
  // 界的 PolyFn 经 L0 泄漏给无种子调用）。种子仅在目标函数入口求值窗口内
  // 非平凡 ⇒ 该窗口内既不读也不写 L0。
  if (
    currentAssumePremises().op !== "true" ||
    currentInvariantSpecs().length > 0 ||
    // 注解环境（跨文件 type 表）不进 L0 键：同一源码在不同导入上下文里
    // 的签名不同 ⇒ 直接绕过缓存，避免第一份文件的声明泄漏给第二份。
    opts.annotationEnv !== undefined
  ) {
    // ABS-10：种子窗口不写/不读跨实例摘要（折后界不得泄漏给无种子调用）
    return generalizeFromAstUncached(fnName, source, opts);
  }
  /**
   * ABS-10：跨实例摘要作用域指纹（纯上下文才启用）。
   * refine / inject / 自定义 budget 会改变 body 语义且闭包身份不可哈希 ⇒
   * 不进摘要（不进不出）。`label` 只影响预算记账文案，不进指纹。
   */
  const summaryScope = ((): string | undefined => {
    if (opts.refine || opts.inject || opts.budget) return undefined;
    if (opts.depsFp && (opts.depsFp.truncated || opts.depsFp.readError)) return undefined;
    return [hashSource(source), fnName, opts.depsFp?.fp ?? "", opts.sidecarFp ?? ""].join("\0");
  })();
  const { key, depPaths, truncated } = generalizeMemoKey(fnName, source, opts);
  // 截断/读错误指纹不可信：不读也不写 L0
  if (!truncated) {
    const cached = generalizeMemoGet(key);
    if (cached !== null) {
      return cached;
    }
  }
  const result = generalizeFromAstUncached(
    fnName,
    source,
    opts,
    ...(summaryScope !== undefined ? [summaryScope] : []),
  );
  if (!truncated) {
    generalizeMemoSet(key, result, depPaths);
  }
  return result;
}

/**
 * BUG-082：默认参数初始化式 → Abs（**字面量面**）。
 *
 * 契约路径把形参域**整体替换**成契约 Abs（`constraintToEntryAbs`）⇒ 默认值
 * 初始化式从未参与被调方的门禁路径 ⇒ 一份自相矛盾的契约（`s = "abc"` 配
 * `s: number()`）在被调方文件上判绿（假绿；调用点面已执法）。
 *
 * 修法：契约绑定时把默认值类型并入形参定义域（契约域 ∪ 默认值类型），交由
 * 既有的 L1 返回契约对账通道执法（形参域变宽 ⇒ 返回面随之变宽 ⇒ 违约可见）。
 * 只有**字面量初始化式**在此静态求值；其余形态（调用/引用/对象构造…）保持
 * 旧口径（不猜——默认值本身仍由运行期与调用点面求值）。
 */
function defaultInitAbsOf(node: unknown): Abs | undefined {
  const n = node as
    | {
        type?: string;
        value?: unknown;
        name?: string;
        operator?: string;
        argument?: unknown;
        expressions?: unknown[];
        quasis?: Array<{ value?: { cooked?: unknown } }>;
      }
    | undefined;
  if (!n || typeof n.type !== "string") return undefined;
  switch (n.type) {
    case "StringLiteral":
      return typeof n.value === "string" ? strLit(n.value) : undefined;
    case "NumericLiteral":
      return typeof n.value === "number" ? numLit(n.value) : undefined;
    case "BooleanLiteral":
      return typeof n.value === "boolean" ? boolLit(n.value) : undefined;
    case "NullLiteral":
      return litAbsFromJs(null);
    case "BigIntLiteral": {
      try {
        return bigintLit(BigInt(String(n.value)));
      } catch {
        return undefined;
      }
    }
    case "Identifier":
      // `= undefined` 是显式的 undefined 字面量；其余标识符是引用（不猜）
      return n.name === "undefined" ? litAbsFromJs(undefined) : undefined;
    case "TemplateLiteral": {
      if ((n.expressions?.length ?? 0) > 0) return undefined;
      const cooked = n.quasis?.[0]?.value?.cooked;
      return typeof cooked === "string" ? strLit(cooked) : undefined;
    }
    case "UnaryExpression": {
      const arg = n.argument as { type?: string; value?: unknown } | undefined;
      if (
        (n.operator === "-" || n.operator === "+") &&
        arg?.type === "NumericLiteral" &&
        typeof arg.value === "number"
      ) {
        return numLit(n.operator === "-" ? -arg.value : arg.value);
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

/**
 * 默认值初始化式的**求值面**：{@link defaultInitAbsOf} 是纯字面量读数器，
 * 但引用前序形参的初始化式（`b = a` / `b = a + 1` / `b = a.toString()` /
 * `b = [a]`）在 JS 里是**可求值**的——默认参数按序求值，初始化式能读到
 * 先绑定的形参。入口域构造时前序形参的 Abs 已经算好，串成 `scope` 交给
 * 转译求值器即可，不必在 AST 形状上打补丁（那只会把合法代码判成不可判）。
 *
 * 失败 / 无证据（求值抛出、unsupported、结果 unknown / any / never）⇒
 * undefined（保持旧口径：回落 any，不猜、不造假必抛）。
 *
 * 结果的 top-level term / pred 不继承：`b = a` 的值域等于 `a` 的域，但形参
 * 自己的 α 身份由调用方（termFor / markEntryDomainAbs）裁定——共享项变量会
 * 让两个形参位在 instantiate 面坍成一个。
 */
function evalDefaultInitAbsOf(
  node: unknown,
  scope: Readonly<Record<string, Abs>> | undefined,
): Abs | undefined {
  if (!scope || !node || typeof (node as { type?: string }).type !== "string") return undefined;
  const bindings = { ...scope };
  if (Object.keys(bindings).length === 0) return undefined;
  let r: Abs;
  try {
    r = evalExprAbs(node as never, bindings);
  } catch {
    return undefined;
  }
  if (r === undefined || typeof r !== "object" || r.shape === undefined) return undefined;
  const k = r.shape.k;
  if (k === "unknown" || k === "any" || k === "never") return undefined;
  return r.term === undefined && r.pred === undefined
    ? r
    : abs(r.shape, undefined, undefined, r.conf);
}

/** 默认值初始化式 → 入口域（字面量 / 数组 / 对象；其余不猜）。 */
function defaultEntryAbsOf(node: unknown): Abs | undefined {
  const n = node as
    | {
        type?: string;
        value?: unknown;
        name?: string;
        operator?: string;
        argument?: unknown;
        expressions?: Array<{ type?: string }>;
        properties?: Array<{ type?: string; key?: { type?: string; name?: string; value?: unknown }; value?: unknown; computed?: unknown }>;
        elements?: Array<unknown | null>;
      }
    | undefined;
  if (!n || typeof n.type !== "string") return undefined;
  switch (n.type) {
    case "ArrayExpression": {
      const els = (n.elements ?? []).filter((e): e is unknown => e != null);
      if (els.length === 0) return abs({ k: "arr", element: litAbsFromJs(undefined) }, undefined, undefined, "exact");
      const mapped = els.map(defaultEntryAbsOf);
      if (mapped.some((m) => m === undefined)) return undefined;
      return abs(
        { k: "arr", element: (mapped as Abs[]).reduce((x, y) => joinAbs(x, y)) },
        undefined,
        undefined,
        "exact",
      );
    }
    case "ObjectExpression": {
      const slots: Record<string, { value: Abs }> = {};
      for (const p of n.properties ?? []) {
        if (p.type !== "ObjectProperty" || p.computed === true) continue;
        const k = p.key;
        const name =
          k?.type === "Identifier"
            ? k.name
            : typeof k?.value === "string" || typeof k?.value === "number"
              ? String(k.value)
              : undefined;
        if (name === undefined) continue;
        const v = defaultEntryAbsOf(p.value);
        if (v === undefined) continue;
        slots[name] = { value: v };
      }
      return abs({ k: "obj", slots, open: true }, undefined, undefined, "exact");
    }
    default:
      return defaultInitAbsOf(n);
  }
}

/**
 * BUG-082：函数的形参 AST 节点（`FormalParam` 只有名字/种类，不带表达式节点）。
 * 同名遮蔽：取**最浅层**（与 directive-scan 的 depth 口径一致）。
 */
function fnParamNodesOf(
  file: ReturnType<typeof babelParse>,
  fnName: string,
): readonly unknown[] {
  let best: { depth: number; node: unknown } | undefined;
  for (const s of listFnDirectiveScopes(file)) {
    if (s.name !== fnName) continue;
    const depth = s.depth ?? 0;
    if (best === undefined || depth < best.depth) best = { depth, node: s.node };
  }
  const params = (best?.node as { params?: unknown[] } | undefined)?.params;
  return params ?? [];
}

/**
 * BUG-246：**无注解**默认形参的入口域 = 初始化式（按可变绑定拓宽）。
 *
 * `function f(a = 1)` 在 TS 里的形参类型是 `number`（参数是可变绑定 ⇒
 * 字面量拓宽成基类型），这也是同一份文件 dts 已发布的 `a?: number`。此前
 * 入口域只看 `FormalParam.tsType`（无注解 ⇒ any）⇒ `a.toFixed()` 记假
 * `TypeError`（exit 1）、zod 入参 `z.unknown()`、返回位又被 any 观测污染成
 * `number | string`。有注解时注解优先（与 TS 同口径：注解即声明域）。
 *
 * 不可静态求值的初始化式（引用 / 调用）⇒ undefined（保持 any，不猜）。
 */
function defaultParamInitDomainOf(
  fileAst: ReturnType<typeof babelParse>,
  fnName: string,
  paramName: string,
  /** 形参作用域：前序形参名 → 入口域（初始化式可引用它们，见 evalDefaultInitAbsOf） */
  priorScope?: Readonly<Record<string, Abs>>,
): Abs | undefined {
  for (const p of fnParamNodesOf(fileAst, fnName)) {
    const ap = p as
      | { type?: string; left?: { type?: string; name?: string }; right?: unknown }
      | undefined;
    if (ap?.type !== "AssignmentPattern") continue;
    const left = ap.left;
    if (left?.type !== "Identifier" || left.name !== paramName) continue;
    const init = defaultInitAbsOf(ap.right) ?? evalDefaultInitAbsOf(ap.right, priorScope);
    return init ? widenForAssign(init) : undefined;
  }
  return undefined;
}

type PatternDefaultNode = {
  type?: string;
  left?: {
    type?: string;
    properties?: Array<{
      type?: string;
      computed?: boolean;
      key?: { type?: string; name?: string; value?: unknown };
      value?: { type?: string; right?: unknown };
    }>;
  };
  right?: unknown;
};

/**
 * 解构形参默认初始化式的**断言类型**：`{} as Opts` / `<Opts>{}` / `{} satisfies Opts` 取断言
 * 类型（TS 推断的初始化式类型就是它）；`x!` 取内层；不是断言 ⇒ undefined。
 */
function patternAssertedDomainOf(right: unknown, env: AnnotationEnvArg, source: string): Abs | undefined {
  const n = right as { type?: string; expression?: unknown; typeAnnotation?: unknown } | undefined;
  switch (n?.type) {
    case "TSAsExpression":
    case "TSTypeAssertion":
    case "TSSatisfiesExpression":
      return absTypeForTsAnnotation({ text: undefined, node: n.typeAnnotation }, env, source);
    case "TSNonNullExpression":
      return patternAssertedDomainOf(n.expression, env, source);
    default:
      return undefined;
  }
}

/**
 * 模式内字段默认值（`{ a = 1 }`）的域：断言取断言类型；对象 / 数组 / 字面量按默认值字面量、
 * 按可变绑定拓宽（与标识符默认形参同口径）。其余（引用 / 调用）不猜 ⇒ undefined。
 */
function patternInitDomainOf(right: unknown, env: AnnotationEnvArg, source: string): Abs | undefined {
  const asserted = patternAssertedDomainOf(right, env, source);
  if (asserted !== undefined) return asserted;
  const init = defaultEntryAbsOf(right);
  return init === undefined ? undefined : widenForAssign(init);
}

/**
 * 无注解解构形参带默认值的**入口域**（BUG-246 的 pattern 分支）。
 *
 * 整个模式的域 = 初始化式的域：断言类型走与注解同一条入口映射（path 置信、declared
 * 来源、开放键集），字面量按默认值口径打入口域标记。模式内的字段默认值（`{ a = 1 }`）
 * 补成对应成员的域：初始化式里没有该成员时，该槽 optional、域 = 默认值拓宽后的域
 * （省略时取默认值，不是 undefined）。
 * 不是 `AssignmentPattern` / 初始化式不可静态求值 ⇒ undefined（保持 any，不猜）。
 */
function patternDefaultEntryDomainOf(
  paramNode: unknown,
  formal: Extract<FormalParam, { kind: "pattern" }>,
  env: AnnotationEnvArg,
  source: string,
  term?: Term,
): Abs | undefined {
  const ap = paramNode as PatternDefaultNode | undefined;
  if (ap?.type !== "AssignmentPattern") return undefined;
  if (ap.left?.type !== "ObjectPattern" && ap.left?.type !== "ArrayPattern") return undefined;
  const asserted = patternAssertedDomainOf(ap.right, env, source);
  let base: Abs | undefined;
  if (asserted !== undefined) {
    // 断言类型与注解走同一条入口映射（path 置信、declared 来源、开放键集）
    base = entryAbsOfMapped(asserted, term);
  } else {
    const literal = defaultEntryAbsOf(ap.right);
    if (literal !== undefined) base = markEntryDomainAbs(widenForAssign(literal));
  }
  if (base === undefined) return undefined;
  if (base.shape.k !== "obj" || ap.left?.type !== "ObjectPattern") return base;
  const slots = { ...base.shape.slots };
  let merged = false;
  for (const prop of ap.left.properties ?? []) {
    if (prop.type !== "ObjectProperty" || prop.computed === true) continue;
    const k = prop.key;
    const name =
      k?.type === "Identifier"
        ? k.name
        : typeof k?.value === "string" || typeof k?.value === "number"
          ? String(k.value)
          : undefined;
    if (name === undefined || slots[name] !== undefined) continue;
    // ObjectProperty 的 value 是 AssignmentPattern ⇔ 该字段带默认值
    if (prop.value?.type !== "AssignmentPattern") continue;
    const def = patternInitDomainOf(prop.value.right, env, source);
    if (def === undefined) continue;
    slots[name] = { value: def, optional: true };
    merged = true;
  }
  if (!merged) return base;
  return markEntryDomainAbs({ ...base, shape: { ...base.shape, slots } });
}

/**
 * BUG-240：rest 形参的符号实参（引用面 `$restBind` 的直通协议）。
 *
 * - `...x: T[]` ⇒ 哨兵（term 标记保持，`$restBind` 直通）但元素域取 `T`；
 * - `...x: [A, B]` ⇒ 逐元素展开成多个实参（`$restBind` 的 `$arr` 折成精确
 *   元组，位置域不丢）；带 rest 尾的元组展开固定前缀 + 一个尾元素（长度只
 *   是符号近似）；
 * - 无注解 / 不可映射 ⇒ 旧哨兵 arr(any)（不猜）。
 */
function symbolicRestArgsOf(
  tsType: string | undefined,
  env: AnnotationEnvArg,
  node?: unknown,
  source?: string,
): Abs[] {
  const sentinel = makeSymbolicRestAbs();
  const declared = absTypeForTsAnnotation({ text: tsType, node }, env, source);
  const shape = declared?.shape;
  if (shape?.k === "arr") return [{ ...sentinel, shape }];
  if (shape?.k === "tuple") {
    return shape.rest === undefined
      ? shape.elements
      : [...shape.elements, shape.rest];
  }
  return [sentinel];
}

/**
 * L2 入口求值实参：与签名符号执行**同口径**（BUG-240）。
 *
 * `collectEntryMayThrows` 此前直接用 `typeParams[i].value`（rest 位的值是
 * `arr(声明域)` 这个**位置实参**）⇒ `$restBind` 把它收成 `[arr(...)]` 一元
 * 组 ⇒ `x[0]` 是数组而非元素 ⇒ 合法成员调用记假 `TypeError`。这里按
 * {@link symbolicRestArgsOf} 展开（数组哨兵直通 / 元组逐位），与签名面同源。
 */
export function entryEvalArgsOf(g: PolyFn, source: string): Abs[] {
  // 从**当前** typeParams 派生（契约 refine 会替换它们的 value）；不能缓存
  // 成 builder 的初始 entryArgs，否则侧车契约收窄的形参在 L2 面又退回 any。
  const restIdx = g.formals?.findIndex((f) => f.kind === "rest") ?? -1;
  if (restIdx < 0 || !g.formals) return g.typeParams.map((t) => t.value);
  const env: AnnotationEnv = { ...sameFileAnnotationEnv(source), typeParams: typeParamEnvOf(source, g.name) };
  return g.typeParams.flatMap((t, i) =>
    i === restIdx
      ? symbolicRestArgsOf(g.formals?.[i]?.tsType, env, g.formals?.[i]?.tsTypeNode, source)
      : [t.value],
  );
}

/**
 * BUG-277：函数**类型参数表** → 入口注解可用域。
 *
 * `strip-types` 会删除声明处的 `typeParameters`（求值器不读），所以这里
 * 从 keepTs AST 的同一作用域节点取 `<T extends string>`：约束可映射 ⇒
 * 用约束 Abs；无约束 ⇒ any（无约束类型参数 = 任意值，不是推断失败）。
 * 名字只在本函数作用域内生效，不污染同名模块别名。
 */
const typeParamEnvMemo = new Map<string, ReadonlyMap<string, Abs>>();
const TYPE_PARAM_ENV_MEMO_MAX = 32;

function typeParamEnvOf(source: string, fnName: string): ReadonlyMap<string, Abs> {
  const key = `${fnName}\u0000${source}`;
  const hit = typeParamEnvMemo.get(key);
  if (hit) return hit;
  const env = new Map<string, Abs>();
  const ast = keepTsAstOf(source);
  let best: { depth: number; node: unknown; owner?: string } | undefined;
  // 裸成员名回退：对象方法的作用域名是 `owner.key`（`const box = { read<T…>() {} }`
  // ⇒ `box.read`），而入口分析按裸成员名 `read` 查 ⇒ 精确名一个都没有时，回退到
  // **唯一的** `owner.<fnName>` 作用域。同后缀多个（不同对象上的同名方法）不回退：
  // 合并会把一个方法的 `<T>` 套给另一个（串台）。
  let suffix: { depth: number; node: unknown; owner?: string } | undefined;
  let suffixCount = 0;
  for (const s of listFnDirectiveScopes(ast)) {
    if (s.name === fnName) {
      const depth = s.depth ?? 0;
      if (best === undefined || depth < best.depth) best = { depth, node: s.node, owner: s.owner };
      continue;
    }
    if (s.owner !== undefined && s.name === `${s.owner}.${fnName}`) {
      suffixCount++;
      suffix = { depth: s.depth ?? 0, node: s.node, owner: s.owner };
    }
  }
  if (best === undefined && suffixCount === 1) best = suffix;
  // 类级类型参数先铺：成员 / 构造器入口（scope 带 owner = 类名）取外层类的 `<T>`；
  // 类入口本身（fnName 就是类名，类不 push 函数 scope）直接取类的 `<T>`。方法自有的
  // `<U>` 后铺 ⇒ 同名以方法自有为准（与词法遮蔽同序）。此前只读 scope 节点自己的
  // typeParameters ⇒ `class Box<T> { mT(f: (t: T) => T) }` 的 `T` 不在表里 ⇒ 整条注解
  // 回落 any + 假 nudo:annotation-unresolved / 假 TypeError。
  const classParams = typeParamEntriesOf(
    classTypeParamNodesOf(ast, best?.owner ?? (best === undefined ? fnName : undefined)),
    source,
  );
  for (const [name, value] of classParams) env.set(name, value);
  const params = (best?.node as {
    typeParameters?: {
      params?: Array<{
        // Babel 8：name 是 Identifier 节点；旧版是 string。
        name?: string | { name?: string };
        constraint?: { start?: number; end?: number };
      }>;
    };
  } | undefined)?.typeParameters?.params;
  const entries = typeParamEntriesOf(params, source);
  for (const [name, value] of entries) env.set(name, value);
  if (typeParamEnvMemo.size >= TYPE_PARAM_ENV_MEMO_MAX) {
    const oldest = typeParamEnvMemo.keys().next().value;
    if (oldest !== undefined) typeParamEnvMemo.delete(oldest);
  }
  typeParamEnvMemo.set(key, env);
  return env;
}

/**
 * service 入口见证面复用同一类型参数表（`@nudojs/core/internal`）。
 * 无显式 `<T>` ⇒ 空表（调用方按旧路径映射）。
 */
export function typeParamEnvForFunction(
  source: string,
  fnName: string,
): ReadonlyMap<string, Abs> {
  return typeParamEnvOf(source, fnName);
}

/** Babel TS 类型参数节点（Babel 8：name 是 Identifier 节点；旧版是 string）。 */
type TsTypeParamNode = {
  name?: string | { name?: string };
  constraint?: { start?: number; end?: number };
};

/** 类声明的类型参数节点（`class Box<T>`）；类入口 / 成员入口的类型参数环境用。 */
function classTypeParamNodesOf(
  ast: ReturnType<typeof babelParse>,
  className: string | undefined,
): readonly TsTypeParamNode[] | undefined {
  if (className === undefined) return undefined;
  const cls = buildSemanticIndex(ast as never).moduleClasses.get(className) as
    | { typeParameters?: { params?: readonly TsTypeParamNode[] } }
    | undefined;
  return cls?.typeParameters?.params;
}

/** keepTs 树上的函数声明 / 重载签名（有体 = 实现，无体 = 重载）。 */
type TsFnSignatureNode = {
  type?: string;
  id?: { name?: string };
  params?: unknown[];
  typeParameters?: { params?: TsTypeParamNode[] };
};

/**
 * 函数签名 `typeParameters` 的逐项映射（实现签名与重载签名共用）：约束可映射
 * ⇒ 约束 Abs；无约束 ⇒ any（无约束类型参数 = 任意值，不是推断失败）。类型参数
 * 名用 term 命名空间承载（`tp:T`）：formatShape 可还原名字，但 facets 仍遵守
 * ABS-15（不参与展示 / 等价）。
 */
function typeParamEntriesOf(
  params: readonly TsTypeParamNode[] | undefined,
  source: string,
): Array<[string, Abs]> {
  const out: Array<[string, Abs]> = [];
  for (const p of params ?? []) {
    const rawName = p.name;
    const name =
      typeof rawName === "string"
        ? rawName
        : typeof rawName?.name === "string"
          ? rawName.name
          : undefined;
    if (!name) continue;
    const c = p.constraint;
    const text =
      c && typeof c.start === "number" && typeof c.end === "number"
        ? source.slice(c.start, c.end)
        : undefined;
    const base =
      absTypeForTsAnnotation({ text, node: c }, undefined, source) ??
      abs({ k: "any" }, undefined, undefined, "exact");
    out.push([name, { ...base, term: { op: "var", id: `tp:${name}` } }]);
  }
  return out;
}

/** keepTs 树上一个形参的声明注解（`this` 接收者不是形参位 ⇒ undefined）。 */
type OverloadParamAnn = {
  text?: string;
  node?: unknown;
  /** TS `?` / 默认值：调用方可省略 ⇒ 运行期值可为 undefined。 */
  optional: boolean;
  rest: boolean;
};

function overloadParamAnnOf(p: unknown, source: string): OverloadParamAnn | undefined {
  type AnnHolder = { typeAnnotation?: { typeAnnotation?: { start?: number; end?: number } } };
  const n = p as
    | (AnnHolder & { type?: string; name?: string; optional?: boolean; left?: unknown; argument?: unknown })
    | undefined;
  if (!n?.type) return undefined;
  if (n.type === "Identifier" && n.name === "this") return undefined;
  const inner =
    n.type === "AssignmentPattern" ? n.left : n.type === "RestElement" ? n.argument : undefined;
  const annNode =
    n.typeAnnotation?.typeAnnotation ??
    (inner as AnnHolder | undefined)?.typeAnnotation?.typeAnnotation;
  const text =
    typeof annNode?.start === "number" && typeof annNode?.end === "number"
      ? source.slice(annNode.start, annNode.end)
      : undefined;
  return {
    ...(text !== undefined ? { text } : {}),
    node: annNode,
    optional: n.optional === true || n.type === "AssignmentPattern",
    rest: n.type === "RestElement",
  };
}

/** rest 注解的元素域：`T[]` ⇒ T；元组 ⇒ 各元素与 rest 尾的并；其余（不可判）⇒ any。 */
function restElementAbsOf(mapped: Abs | undefined): Abs {
  const s = mapped?.shape;
  if (s?.k === "arr") return s.element;
  if (s?.k === "tuple") {
    const parts = s.rest === undefined ? s.elements : [...s.elements, s.rest];
    return parts.reduce((x, y) => joinAbs(x, y), never);
  }
  return abs({ k: "any" }, undefined, pTrue, "path");
}

/**
 * 入口在 keepTs 树上的函数签名（实现 + 重载）：与实现声明同名的顶层函数声明；
 * 入口名是别名 / default 时按导出说明符 / `export default <名>` 回到声明名。
 * 没有这样的声明 ⇒ undefined。
 */
function overloadSignaturesOf(
  ast: ReturnType<typeof babelParse>,
  fnName: string,
): readonly TsFnSignatureNode[] | undefined {
  /** 声明名（及 default 导出名）→ 该名的全部签名。 */
  const groups = new Map<string, TsFnSignatureNode[]>();
  /** 入口名 → 声明名（`export { pick as bar }` / `export default pick`）。 */
  const localOf = new Map<string, string>();
  for (const raw of ast.program.body as unknown[]) {
    const stmt = raw as {
      type?: string;
      declaration?: unknown;
      specifiers?: Array<{ type?: string; local?: { name?: string }; exported?: { name?: string; value?: unknown } }>;
      source?: unknown;
    };
    const wrapped =
      stmt.type === "ExportNamedDeclaration" || stmt.type === "ExportDefaultDeclaration";
    if (wrapped && !stmt.declaration) {
      // 本地 `export { pick as bar }`（有 from 的是再导出，不是别名）
      if (stmt.source) continue;
      for (const spec of stmt.specifiers ?? []) {
        if (spec.type !== "ExportSpecifier" || !spec.local?.name) continue;
        const exported = spec.exported?.name ?? spec.exported?.value;
        if (typeof exported === "string") localOf.set(exported, spec.local.name);
      }
      continue;
    }
    const decl = (wrapped ? stmt.declaration : stmt) as
      | (TsFnSignatureNode & { type?: string; name?: string })
      | undefined;
    if (decl?.type === "Identifier") {
      if (stmt.type === "ExportDefaultDeclaration" && decl.name) localOf.set("default", decl.name);
      continue;
    }
    if ((decl?.type !== "FunctionDeclaration" && decl?.type !== "TSDeclareFunction") || !decl.id?.name) {
      continue;
    }
    const names = stmt.type === "ExportDefaultDeclaration" ? [decl.id.name, "default"] : [decl.id.name];
    for (const n of names) groups.set(n, [...(groups.get(n) ?? []), decl]);
  }
  return groups.get(fnName) ?? groups.get(localOf.get(fnName) ?? "");
}

/**
 * 重载签名 → 实现形参各位的声明域并。
 *
 * 重载函数的调用面是**重载签名的全集**：实现签名只约束函数体，对调用方不可见
 * （TS 只检查每条重载可赋给实现签名）。入口域此前只读实现形参自己的注解
 * ⇒ 带重载的函数与去掉重载的同一函数结果相同（实现写 `x: any` 是惯例 ⇒ 入口
 * 域恒 any ⇒ `nudo:entry-may-throw` 假红，而 dts 面早已把重载原文发布出去）。
 *
 * 规则（逐位，不分形态）：某位只要有一条重载声明了它，该位的声明域就是各条
 * 重载在该位的声明类型的并——可省略（`?` / 默认值）、该条重载没有这一位、或
 * 被更早的 rest 位吸收（调用方可不传）⇒ 并上 `undefined` 臂；实现形参是 rest
 * 位时各条贡献是重载 rest 注解的元素域（调用方可传 0..n 个，不并 undefined）。
 * 一条重载也没有声明的位不在返回表里（调用方保持实现签名的声明域）。注解
 * 映射不出 ⇒ 该位 any（不猜），与实现注解同一口径，并计入 unresolved。
 *
 * 返回 `undefined` = 该入口没有重载签名（调用方按实现签名走，零行为变化）。
 */
function overloadParamDomainsOf(
  source: string,
  fnName: string,
  env: AnnotationEnv,
  formals: readonly FormalParam[],
): { positions: Array<Array<Abs>>; unresolved: string[] } | undefined {
  let sigs: readonly TsFnSignatureNode[] | undefined;
  try {
    sigs = overloadSignaturesOf(babelParse(source, { keepTs: true, shared: true }), fnName);
  } catch {
    return undefined;
  }
  if (sigs === undefined) return undefined;
  /** 各位的声明域贡献（映射出的注解 Abs；`undefined` 臂最后并入）。 */
  const declared: Array<Array<Abs>> = formals.map(() => []);
  /** 该位在多少条重载里可被调用方省略。 */
  const omitted = formals.map(() => 0);
  /** 该位有注解映射不出（见 unresolved）⇒ 整位 any（any 吸收整个并，不印 `any | T`）。 */
  const unmappable = formals.map(() => false);
  const unresolved: string[] = [];
  let overloadCount = 0;
  for (const sig of sigs) {
    if (sig.type !== "TSDeclareFunction") continue;
    overloadCount++;
    const sigEnv: AnnotationEnv = {
      ...env,
      typeParams: new Map([
        ...(env.typeParams ?? []),
        ...typeParamEntriesOf(sig.typeParameters?.params, source),
      ]),
    };
    const anns = (sig.params ?? [])
      .map((p) => overloadParamAnnOf(p, source))
      .filter((a): a is OverloadParamAnn => a !== undefined);
    let restAt = -1;
    for (let i = 0; i < formals.length; i++) {
      const f = formals[i];
      const a = anns[i];
      if (a === undefined) {
        if (restAt < 0 && f.kind !== "rest") omitted[i]++;
        continue;
      }
      const mapped = absTypeForTsAnnotation(a, sigEnv, source);
      if (a.text !== undefined && mapped === undefined) {
        unresolved.push(`${"name" in f ? f.name : f.placeholder}: ${a.text}`);
        if (a.rest) unmappable.fill(true, i);
        else unmappable[i] = true;
      }
      if (a.rest) {
        restAt = i;
        const element = restElementAbsOf(mapped);
        for (let j = i; j < formals.length; j++) {
          declared[j].push(element);
          if (formals[j].kind !== "rest") omitted[j]++;
        }
        continue;
      }
      declared[i].push(mapped ?? abs({ k: "any" }, undefined, pTrue, "path"));
      if (a.optional) omitted[i]++;
    }
  }
  if (overloadCount === 0) return undefined;
  const anyAbs = abs({ k: "any" }, undefined, pTrue, "path");
  return {
    positions: declared.map((parts, i) =>
      unmappable[i]
        ? [anyAbs]
        : parts.length === 0 || omitted[i] === 0
          ? parts
          : [...parts, undefAbs()],
    ),
    unresolved,
  };
}

/** BUG-133：`this:` 接收者解析 memo（函数名 + 源；有界 LRU-ish）。 */
const thisReceiverMemo = new Map<string, Abs | undefined>();
const THIS_RECEIVER_MEMO_MAX = 64;

/**
 * BUG-133：**保留 TS 节点**的解析结果（按源、有界）。
 *
 * stripTypes 会把 `this: T` 从运行 AST 剥掉，只有 keepTs AST 能读注解。
 * check 的每个入口都要看同一份源 ⇒ 此前每函数一次整源 reparse；本缓存让
 * {@link entryThisReceiverTypeTextOf} 与 {@link entryThisReceiverOf} **共用**
 * 同一棵 keepTs AST（分析按文件串行，4 条足够覆盖交替分析的少量源）。
 */
const keepTsAstMemo = new Map<string, ReturnType<typeof babelParse>>();
const KEEP_TS_AST_MEMO_MAX = 4;

function keepTsAstOf(source: string): ReturnType<typeof babelParse> {
  const hit = keepTsAstMemo.get(source);
  if (hit !== undefined) {
    keepTsAstMemo.delete(source); // LRU bump
    keepTsAstMemo.set(source, hit);
    return hit;
  }
  const ast = babelParse(source, { keepTs: true, filename: undefined }) as ReturnType<typeof babelParse>;
  if (keepTsAstMemo.size >= KEEP_TS_AST_MEMO_MAX) {
    const oldest = keepTsAstMemo.keys().next().value;
    if (oldest !== undefined) keepTsAstMemo.delete(oldest);
  }
  keepTsAstMemo.set(source, ast);
  return ast;
}

/** `this: T` 注解原文 memo（源 + 函数名；有界）——dts 面每个入口查一次。 */
const thisReceiverTypeTextMemo = new Map<string, string | undefined>();
const THIS_RECEIVER_TYPE_TEXT_MEMO_MAX = 64;

/**
 * 箭头 / 函数表达式形参的**上下文类型**（TS contextual typing）。
 *
 * `export const cb: Fn = (a, b) => {…}` 的形参自己没有注解，类型来自赋值目标
 * 的类型注解（`Fn` 别名或内联函数类型）。TS 语义下 `a` 就是 number ⇒ 分析面
 * 必须同口径：否则 `a.toFixed(2)` 落「any 上的方法调用」记 may-throw
 * （`nudo:entry-may-throw` 假红），而同一文件里写了形参注解的等价函数
 * （`function cbExplicit(a: number, b: string)`) 却正确。
 *
 * 只在**剥除 AST 看不到注解**（形参自己没 tsType）时问一次；解析不出
 * （别名在别的模块 / 泛型函数类型 / 重载 / 非函数类型）⇒ undefined（不猜）。
 */
function contextualParamTypesOf(
  source: string,
  fnName: string,
): Array<{ tsType?: string; optional?: boolean }> | undefined {
  // 便宜的预筛：只有 `const/let/var <name>: <Type> = …` 才可能有上下文类型。
  // 命中才付 keepTs 解析（按源有界 memo）——绝大多数入口不命中。
  const escaped = fnName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (!new RegExp(`\\b(?:const|let|var)\\s+${escaped}\\s*:`).test(source)) return undefined;
  const ast = keepTsAstOf(source);
  /**
   * 类型注解节点 → **函数类型**节点。只认内联 `TSFunctionType` 与同文件内
   * 非泛型类型别名（可链式展开）：泛型别名 / 交叉 / 条件 / 导入别名都不展开
   * ——展开要替换类型参数，猜错会把错误的域钉进入口（宁可回落 any）。
   */
  const fnTypeOf = (node: TsTypeNode | undefined, depth = 0): TsTypeNode | undefined => {
    if (!node || depth > 4) return undefined;
    if (node.type === "TSFunctionType") return node;
    if (node.type === "TSParenthesizedType") return fnTypeOf(node.typeAnnotation, depth + 1);
    // 有类型实参（`Fn<number>`）⇒ 形参位上是类型参数，不能当具体类型文本用
    if (node.type !== "TSTypeReference" || node.typeName?.type !== "Identifier" || node.typeParameters) {
      return undefined;
    }
    const aliasName = node.typeName.name;
    if (!aliasName) return undefined;
    for (const stmt of ast.program.body as unknown[]) {
      const s = stmt as { type?: string; declaration?: unknown };
      const d = (s.declaration ?? stmt) as TsTypeNode & { id?: { name?: string } };
      if (d.type !== "TSTypeAliasDeclaration" || d.id?.name !== aliasName) continue;
      // 泛型别名的形参类型引用了类型参数 ⇒ 同上面一样不展开
      if (d.typeParameters) return undefined;
      return fnTypeOf(d.typeAnnotation, depth + 1);
    }
    return undefined;
  };
  for (const stmt of ast.program.body as unknown[]) {
    const s = stmt as { type?: string; declaration?: unknown };
    const decl = (s.declaration ?? stmt) as {
      type?: string;
      declarations?: Array<{ id?: TsTypeNode & { name?: string }; init?: { type?: string } }>;
    };
    if (decl.type !== "VariableDeclaration") continue;
    for (const d of decl.declarations ?? []) {
      if (d.id?.type !== "Identifier" || d.id.name !== fnName) continue;
      const initType = d.init?.type;
      if (initType !== "ArrowFunctionExpression" && initType !== "FunctionExpression") continue;
      const fnType = fnTypeOf(d.id.typeAnnotation?.typeAnnotation);
      if (!fnType) return undefined;
      // Babel 7 的 TSFunctionType 用 `params`（`parameters` 是 Babel 8 的名字）
      return (fnType.params ?? fnType.parameters ?? []).map((p) => {
        const t = p.typeAnnotation?.typeAnnotation;
        const tsType =
          typeof t?.start === "number" && typeof t?.end === "number" ? source.slice(t.start, t.end) : undefined;
        return { ...(tsType !== undefined ? { tsType } : {}), ...(p.optional === true ? { optional: true } : {}) };
      });
    }
  }
  return undefined;
}

/** Babel TS 类型节点的最小面（只读 start/end 与展开别名所需字段）。 */
type TsTypeNode = {
  type?: string;
  start?: number;
  end?: number;
  typeAnnotation?: TsTypeNode;
  typeName?: { type?: string; name?: string };
  typeParameters?: unknown;
  params?: TsTypeNode[];
  parameters?: TsTypeNode[];
  optional?: boolean;
};

/**
 * 用上下文类型补齐形参表里**没有自己注解**的位（逐位按下标对齐；TS 的
 * contextual typing 就是逐位的）。已有注解的位不动（自注解优先于上下文）。
 */
function applyContextualParamTypes(
  formals: readonly FormalParam[],
  ctx: ReadonlyArray<{ tsType?: string; optional?: boolean }>,
): FormalParam[] {
  return formals.map((f, i) => {
    const c = ctx[i];
    if (!c?.tsType || f.tsType !== undefined) return f;
    return { ...f, tsType: c.tsType, ...(c.optional === true ? { optional: true } : {}) };
  });
}

/**
 * BUG-133：TS `this: T` 接收者注解 → 入口求值接收者 Abs。
 *
 * `this` 不是运行时形参（formalParamsFromNodes 按 Bug 397 跳过），但它是
 * **接收者契约**：绑定模式下 `this.area()` 合法、函数在契约内 total。此前
 * 入口按裸调用求值 ⇒ this = undefined ⇒ 合法成员读被判 may-throw TypeError
 *（L2 假红）+ 返回域塌 never。
 *
 * 命名 interface / type alias 从保留 TS 节点的 AST 取成员面（方法与属性
 * 槽）；可映射的简单类型文本同样可用。仍不可判的形态（内联方法签名 /
 * 泛型实例化等）折 `any`（未知接收者面，不伪造成员域，也不产生假抛）。
 * 无 `this:` 注解 → undefined（旧行为）。
 */
/** BUG-133：`this: T` 注解的类型原文（dts 接收者子句用；无注解 ⇒ undefined） */
export function entryThisReceiverTypeTextOf(
  source: string,
  fnName: string,
  fileAst?: ReturnType<typeof babelParse>,
): string | undefined {
  // 结果只取决于（source, fnName）：注解原文由源切片得到，fileAst 只是同一源
  // 的另一棵树 ⇒ 有界 memo（dts 面每个入口都会问一次）。
  const memoKey = `${fnName}\u0000${source}`;
  if (thisReceiverTypeTextMemo.has(memoKey)) return thisReceiverTypeTextMemo.get(memoKey);
  const finish = (v: string | undefined): string | undefined => {
    if (thisReceiverTypeTextMemo.size >= THIS_RECEIVER_TYPE_TEXT_MEMO_MAX) {
      const oldest = thisReceiverTypeTextMemo.keys().next().value;
      if (oldest !== undefined) thisReceiverTypeTextMemo.delete(oldest);
    }
    thisReceiverTypeTextMemo.set(memoKey, v);
    return v;
  };
  if (!/\bthis\s*:/.test(source)) return finish(undefined);
  type ThisNode = {
    type?: string;
    name?: string;
    typeAnnotation?: { typeAnnotation?: { start?: number; end?: number } };
  };
  const read = (ast: ReturnType<typeof babelParse>): string | undefined => {
    const params = fnParamNodesOf(ast, fnName) as ThisNode[];
    const node = params.find((p) => p?.type === "Identifier" && p.name === "this");
    const ann = node?.typeAnnotation?.typeAnnotation;
    if (ann && typeof ann.start === "number" && typeof ann.end === "number") {
      return source.slice(ann.start, ann.end);
    }
    return undefined;
  };
  const stripped = fileAst ? read(fileAst) : undefined;
  if (stripped !== undefined) return finish(stripped);
  // stripTypes 会把 `this: T` 从运行 AST 移除 ⇒ keepTs AST（按源缓存，
  // 与 entryThisReceiverOf 共用）只为读注解。
  return finish(read(keepTsAstOf(source)));
}

/**
 * ESM 对象字面量成员所在的**导出槽**：`export const obj = { m() {…} }` ⇒ `obj`；
 * `export default {…}` ⇒ `default`；不是任何导出对象字面量的直接成员 ⇒ undefined。
 * 成员判据与 {@link objectMethodHostAbsOf} 同一条（方法 / 函数值属性）。
 */
function esmObjectMemberSlotOf(fileAst: ReturnType<typeof babelParse>, fnName: string): string | undefined {
  type Decl = {
    type?: string;
    id?: { type?: string; name?: string };
    init?: { type?: string } | null;
    declaration?: { type?: string; declarations?: Decl[] } | null;
  };
  const hasMember = (node: { type?: string } | null | undefined): boolean => {
    if (node?.type !== "ObjectExpression") return false;
    const props = (node as { properties?: unknown[] }).properties ?? [];
    for (const raw of props) {
      const p = raw as { type?: string; key?: { type?: string; name?: string; value?: unknown }; value?: { type?: string } };
      const k = p.key;
      const name =
        k?.type === "Identifier"
          ? k.name
          : typeof k?.value === "string" || typeof k?.value === "number"
            ? String(k.value)
            : undefined;
      if (name !== fnName) continue;
      if (
        p.type === "ObjectMethod" ||
        ((p.type === "ObjectProperty" || p.type === "Property") &&
          (p.value?.type === "FunctionExpression" || p.value?.type === "ArrowFunctionExpression"))
      ) {
        return true;
      }
    }
    return false;
  };
  for (const raw of fileAst.program.body as unknown[]) {
    const stmt = raw as Decl;
    const decl = stmt.declaration;
    if (!decl) continue;
    if (stmt.type === "ExportDefaultDeclaration") {
      if (decl.type === "ObjectExpression" && hasMember(decl as unknown as { type?: string })) return "default";
      continue;
    }
    if (stmt.type !== "ExportNamedDeclaration" || decl.type !== "VariableDeclaration") continue;
    for (const d of decl.declarations ?? []) {
      if (d.id?.type === "Identifier" && typeof d.id.name === "string" && hasMember(d.init)) return d.id.name;
    }
  }
  return undefined;
}

/**
 * 对象字面量方法的入口接收者：方法是某个对象字面量的直接成员（`export const obj =
 * { start(d) {…} }` / `module.exports = {…}` / `exports.x = {…}`）时，返回宿主对象
 * 字面量的 Abs；不是 ⇒ undefined（旧行为）。
 *
 * - 字面量属性按可变绑定拓宽（`name: "svc"` ⇒ string，与 tsc 对对象属性的类型一致）；
 * - 方法 / 函数值属性给函数形态（形参个数照声明，返回位未知）；
 * - 其余属性（引用 / 调用 / 计算键 / spread）不猜：对象保持键集开放 ⇒ 读到 unknown，
 *   不伪造成员域，也不产生假抛。
 * 同名方法多处出现时取文档序**最后一个**（与函数体登记 `env.fns.set` 的覆盖序一致）。
 */
function objectMethodHostAbsOf(fileAst: ReturnType<typeof babelParse>, fnName: string): Abs | undefined {
  type ObjMember = {
    type?: string;
    computed?: boolean;
    key?: { type?: string; name?: string; value?: unknown };
    value?: { type?: string; params?: unknown[] };
  };
  const isMethodMember = (p: ObjMember): p is ObjMember & { params?: unknown[] } =>
    p.type === "ObjectMethod" ||
    ((p.type === "ObjectProperty" || p.type === "Property") &&
      (p.value?.type === "FunctionExpression" || p.value?.type === "ArrowFunctionExpression"));
  const keyName = (k: ObjMember["key"]): string | undefined =>
    k?.type === "Identifier"
      ? k.name
      : typeof k?.value === "string" || typeof k?.value === "number"
        ? String(k.value)
        : undefined;
  let host: { properties?: unknown[] } | undefined;
  const visit = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    const n = node as { type?: string; properties?: unknown[] };
    if (n.type === "ObjectExpression") {
      for (const raw of n.properties ?? []) {
        const p = raw as ObjMember;
        if (isMethodMember(p) && keyName(p.key) === fnName) host = n;
      }
    }
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (
        key === "loc" ||
        key === "extra" ||
        key === "leadingComments" ||
        key === "trailingComments" ||
        key === "innerComments" ||
        key === "comments" ||
        key === "tokens"
      ) {
        continue;
      }
      if (value !== null && typeof value === "object") visit(value);
    }
  };
  visit(fileAst.program);
  if (!host) return undefined;
  const slots: Record<string, { value: Abs }> = {};
  for (const raw of host.properties ?? []) {
    const p = raw as ObjMember;
    const name = keyName(p.key);
    if (name === undefined || p.computed === true) continue;
    if (isMethodMember(p)) {
      const paramCount = (p.params ?? p.value?.params ?? []).length;
      slots[name] = {
        value: absFunction(
          Array.from({ length: paramCount }, (_, i) => `_a${i}`),
          { apply: () => unknown },
          { ctor: false, returnType: unknown },
        ),
      };
      continue;
    }
    if (p.type === "ObjectProperty" || p.type === "Property") {
      const literal = defaultEntryAbsOf(p.value);
      if (literal !== undefined) slots[name] = { value: widenForAssign(literal) };
    }
  }
  return annotationAbsOf({ k: "obj", slots, open: true });
}

export function entryThisReceiverOf(
  source: string,
  fnName: string,
  fileAst?: ReturnType<typeof babelParse>,
): Abs | undefined {
  // keepTs 解析（仅用于取 `this:` 注解）按（函数名, 源）memo——check 的每个
  // 入口 + generalize 的每次实例化都会调本函数，重复全源解析代价不必要。
  const memoKey = `${fnName}\u0000${source}`;
  if (thisReceiverMemo.has(memoKey)) return thisReceiverMemo.get(memoKey);
  const finish = (v: Abs | undefined): Abs | undefined => {
    if (thisReceiverMemo.size >= THIS_RECEIVER_MEMO_MAX) {
      const oldest = thisReceiverMemo.keys().next().value;
      if (oldest !== undefined) thisReceiverMemo.delete(oldest);
    }
    thisReceiverMemo.set(memoKey, v);
    return v;
  };
  type ThisNode = {
    type?: string;
    name?: string;
    nudoTypeText?: string;
    nudoTypeNode?: unknown;
    typeAnnotation?: { typeAnnotation?: { start?: number; end?: number } };
  };
  const ast = fileAst ?? babelParse(source);
  const params = fnParamNodesOf(ast, fnName) as ThisNode[];
  let node = params.find((p) => p?.type === "Identifier" && p.name === "this");
  let typeText = node?.nudoTypeText;
  let annNode: unknown = node?.nudoTypeNode;
  let keepAst: ReturnType<typeof babelParse> | undefined;
  if (!node && /\bthis\s*:/.test(source)) {
    // stripTypes 会把 `this: T` 形参整体从 AST 剥掉（它不占运行时形参位）——
    // 保留 TS 节点的 AST 里才能看到注解。只在源里确实出现 `this:` 时付这趟
    // 解析（绝大多数函数零开销）；AST 按源缓存并与
    // entryThisReceiverTypeTextOf 共用（同一入口两面不重复 reparse）。
    keepAst = keepTsAstOf(source);
    const keepParams = fnParamNodesOf(keepAst, fnName) as ThisNode[];
    node = keepParams.find((p) => p?.type === "Identifier" && p.name === "this");
    const ann = node?.typeAnnotation?.typeAnnotation;
    if (ann && typeof ann.start === "number" && typeof ann.end === "number") {
      typeText = source.slice(ann.start, ann.end);
      annNode = ann;
    }
  }
  if (!node) {
    // 无 `this:` 注解：对象字面量方法的接收者是宿主对象字面量。入口按裸调用求值时
    // 没有 `$invoke` 注入 receiver ⇒ `this.name` 不可判 ⇒ 返回位退 unknown（三个面
    // 三个结论）；类方法由类发射绑实例，不在此列。
    return finish(objectMethodHostAbsOf(ast, fnName));
  }
  // 注解映射节点优先（同文件具名声明经注解环境工厂解析）；映射不到才走
  // 具名 interface / type alias 的**成员面**（方法与属性槽；整条声明映射不到
  // ——带类型参数、含条件类型等——时逐成员兜底，映射不到的成员落 any）
  // ——`this.area()` 才能按契约 total 而不是「any 上的方法调用」。
  const named = typeText?.trim();
  const declShape = named && keepAst ? tsTypeDeclShape(keepAst, named, source) : undefined;
  const nodeShape = absTypeForTsAnnotation(
    { text: typeText, node: annNode },
    sameFileAnnotationEnv(source),
    source,
  )?.shape;
  const shape = nodeShape ?? declShape;
  // BUG-239：`open: true` 是**键集开放**（结构可接受额外键），不是「成员不可
  // 判」——内联对象注解 `this: { x: number }` 与具名 interface 是同一个 TS
  // 类型，成员槽完整可映射 ⇒ 必须可用（否则 `this.x` 落在 any 上记假
  // TypeError，而具名 interface 写法零 throws）。只有**没有任何成员信息**的
  // open 对象（`object` / `{}`：无槽、无索引签名、无具名声明）才回落 any
  // ——那里成员面确实不可判，不伪造成员域也不产生假抛。
  const memberlessOpen =
    shape?.k === "obj" &&
    shape.open === true &&
    declShape === undefined &&
    Object.keys(shape.slots).length === 0 &&
    shape.index === undefined;
  const usable =
    shape !== undefined && !memberlessOpen ? shape : ({ k: "any" } as const);
  return finish(annotationAbsOf(usable));
}

/**
 * BUG-133：`this: T` 的具名类型声明 → obj Abs 形状（interface / type
 * 字面量）。方法与属性成员转成槽：方法 = 零参 relation fn（返回注解域，
 * 缺失 → any），属性 = 注解域；索引签名 / 未知成员置 `open`（不谎报精确）。
 * 解析不到声明 → undefined（调用方回落 any）。
 */
function tsTypeDeclShape(
  ast: ReturnType<typeof babelParse>,
  typeName: string,
  source: string,
): Shape | undefined {
  const name = typeName.trim();
  // 成员注解同样是节点优先（同文件具名声明经工厂解析；`created: Date` 这类
  // 成员此前走裸文本面 ⇒ 落 any）。节点不可用时回落源码切片的文本面。
  const env = sameFileAnnotationEnv(source);
  const nodeOf = (n: unknown): Shape | undefined => {
    if (!n || typeof (n as { start?: unknown }).start !== "number" || typeof (n as { end?: unknown }).end !== "number") {
      return undefined;
    }
    return absTypeForTsAnnotation(
      { text: source.slice((n as { start: number }).start, (n as { end: number }).end), node: n },
      env,
      source,
    )?.shape;
  };
  const typeAbs = (n: unknown): Abs => {
    const sh = nodeOf(n);
    return abs(sh ?? { k: "any" }, undefined, pTrue, "path");
  };
  const shapeOfMembers = (members: unknown[]): Shape => {
    const slots: Extract<Shape, { k: "obj" }>["slots"] = {};
    let open = false;
    for (const m of members as Array<{
      type?: string;
      key?: { type?: string; name?: string; value?: unknown };
      optional?: boolean;
      typeAnnotation?: { typeAnnotation?: unknown };
      returnType?: { typeAnnotation?: unknown };
      parameters?: unknown[];
      params?: unknown[];
    }>) {
      const key =
        m.key?.type === "Identifier"
          ? m.key.name
          : m.key?.type === "StringLiteral" || m.key?.type === "NumericLiteral"
            ? String(m.key.value)
            : undefined;
      if (key === undefined) {
        open = true;
        continue;
      }
      if (m.type === "TSMethodSignature" || m.type === "TSDeclareMethod") {
        const ret = typeAbs(m.returnType?.typeAnnotation ?? m.typeAnnotation?.typeAnnotation);
        const paramCount = (m.parameters ?? m.params ?? []).length;
        const fn = absFunction(
          Array.from({ length: paramCount }, (_, i) => `_a${i}`),
          { apply: () => ret },
          { ctor: false, returnType: ret },
        );
        slots[key] = { value: fn, ...(m.optional ? { optional: true } : {}) };
      } else if (m.type === "TSPropertySignature" || m.type === "ClassProperty" || m.type === "PropertyDefinition") {
        slots[key] = {
          value: typeAbs(m.typeAnnotation?.typeAnnotation),
          ...(m.optional ? { optional: true } : {}),
        };
      } else {
        open = true;
      }
    }
    return { k: "obj", slots, ...(open ? { open: true } : {}) };
  };
  for (const stmt of (ast.program.body as unknown[])) {
    let n = stmt as {
      type?: string;
      id?: { name?: string };
      declaration?: unknown;
    };
    if (n.type === "ExportNamedDeclaration" && n.declaration) {
      n = n.declaration as typeof n;
    }
    if (n.id?.name !== name) continue;
    if (n.type === "TSInterfaceDeclaration") {
      return shapeOfMembers((n as unknown as { body: { body: unknown[] } }).body.body);
    }
    if (n.type === "TSTypeAliasDeclaration") {
      const ann = (n as unknown as { typeAnnotation?: { type?: string; members?: unknown[] } }).typeAnnotation;
      if (ann?.type === "TSTypeLiteral") return shapeOfMembers(ann.members ?? []);
    }
  }
  return undefined;
}

function generalizeFromAstUncached(
  fnName: string,
  source: string,
  opts: {
    budget?: LeakBudget;
    label?: string;
    refine?: EffectiveContractOpts;
    file?: ReturnType<typeof babelParse>;
    /** checkSource 预计算：ambient 侧车闭包指纹（独立调用时现算） */
    sidecarFp?: string;
    /** 宿主已求值的依赖导出表（specifier → AbsModuleExports） */
    modules?: Record<string, AbsModuleExports | Record<string, unknown>>;
    /** B run 注入包（modules/mocks/envGlobals/replacements/as）——透传
     *  runTranspiled；对象身份进 memo 键（调用方同文件内复用同一对象） */
    inject?: RunTranspiledOptions;
    /** 宿主提供的注解解析环境（跨文件 type 声明 / 内建表）。 */
    annotationEnv?: AnnotationEnv;
  } = {},
  /** ABS-10：跨实例摘要作用域指纹（私有通道；由 `generalizeFromAst` 判定） */
  summaryScope?: string,
): PolyFn | undefined {
  const extracted = extractFn(source, fnName, opts.file);
  if (!extracted) {
    // Bug 1096：类导出入口（`new C()`）—— 类值本身是导出符号 ⇒ 签名面
    // 必须有它（否则 check 面的 L2 门禁无从归因「构造器必抛」⇒ 假绿；
    // 且 `nudo:no-signature` 会把类误报成「推断失败」）。
    return classEntryPolyFn(fnName, source, opts);
  }
  const { params, body, env, formals } = extracted;
  const budget = opts.budget ?? defaultLeakBudget;
  const label = opts.label ?? "A";

  /**
   * BUG-082：契约形参的**默认值初始化式**类型（惰性——只有契约命中带默认值
   * 的形参时才回 AST 取；契约不含默认形参的常见路径零开销）。
   */
  let defaultInitByParam: Map<string, Abs | undefined> | undefined;
  const defaultInitAbsOfParam = (paramName: string): Abs | undefined => {
    if (defaultInitByParam === undefined) {
      defaultInitByParam = new Map();
      const fileAst = opts.file ?? babelParse(source);
      for (const p of fnParamNodesOf(fileAst, fnName)) {
        const ap = p as
          | { type?: string; left?: { type?: string; name?: string }; right?: unknown }
          | undefined;
        if (ap?.type !== "AssignmentPattern") continue;
        const left = ap.left;
        if (left?.type !== "Identifier" || typeof left.name !== "string") continue;
        defaultInitByParam.set(left.name, defaultInitAbsOf(ap.right));
      }
    }
    return defaultInitByParam.get(paramName);
  };

  /**
   * 契约形参的定义域 = **契约域 ∪ 默认值类型**（默认值落在契约域内时保持
   * 契约域原样，合法形态零行为变化）。
   */
  const contractDomainOf = (
    entryAbs: Abs,
    paramName: string,
    formalIdx: number,
  ): Abs => {
    if (formals[formalIdx]?.kind !== "default") return entryAbs;
    const initAbs = defaultInitAbsOfParam(paramName);
    if (initAbs === undefined) return entryAbs;
    if (leqAbs(initAbs, entryAbs).ok) return entryAbs;
    return joinAbs(entryAbs, initAbs);
  };

  const entryDomain = buildEntryDomain(fnName, source, formals, {
    ...(opts.file ? { file: opts.file } : {}),
    ...(opts.annotationEnv ? { annotationEnv: opts.annotationEnv } : {}),
    termFor: (_f, i) => termVar(`${label}${i + 1}`),
  });
  const entryAnnotationEnv = entryDomain.env;
  const annotationUnresolved = entryDomain.unresolved;
  const typeParams: TypeParam[] = params.map((_p, i) => ({
    id: `${label}${i + 1}`,
    value: entryDomain.params[i]?.abs ?? abs({ k: "any" }, termVar(`${label}${i + 1}`), pTrue, "path"),
  }));

  let entryReqs: Array<{ param: string; pred: import("./pred.ts").Pred; display?: string }> | undefined;
  /**
   * 有效契约来源（ADR 0001 §4 D3）：`effectiveContract` 返回非 undefined 即
   * 「该入口申报过契约」。这是唯一真值点——generalize 本来就要解析它，这里
   * 只是把结果带出去，供 check 签名面 / 发布门消费（零二次解析）。
   */
  let contractSource: "handwritten" | "generated" | undefined;
  /** refine 契约带来的 entryShapes（source=refine，不重复提升） */
  const refineEntryShapes = new Map<
    string,
    { abs: Abs; source: RelSource }
  >();
  if (opts.refine) {
    try {
      // 有效契约单点读取（handwritten 与 generated 都可用——这是推导/展示
      // 入口面，非执法）。无源码指令且无 ambient 侧车时保持旧快路径行为。
      const r = opts.refine;
      // 指令住注释：字符串里的 `@nudo:contract` 不是契约来源
      const hasDirective = stripStringsKeepComments(source).includes("@nudo:contract");
      const sc =
        opts.sidecarFp ??
        (r.loadModule && r.fromFile
          ? sidecarClosureFingerprint(r.fromFile, r)
          : undefined);
      const eff =
        hasDirective || sc !== undefined
          ? effectiveContract(source, fnName, r)
          : undefined;
      // BUG-018：`EffectiveContract.binders` 是跨槽 binder 表（Record），
      // 投影侧用的是 ReadonlyMap；在这里转换一次，三处 `constraintToEntryAbs`
      // 共用同一张表，避免每个投影分支各判一次。
      const contractBinders =
        eff?.binders !== undefined ? new Map(Object.entries(eff.binders)) : undefined;
      // `source === "implicit"` 只是占位档（无申报），不构成申报证据。
      if (eff !== undefined && eff.source !== "implicit") contractSource = eff.source;
      const reqs = eff?.params ?? [];
      if (reqs.length > 0) {
        entryReqs = reqs.map((e) => ({
          param: e.param,
          pred: instantiateConstraint(e.constraint, e.param),
          ...(e.display !== undefined ? { display: e.display } : {}),
        }));
        /**
         * 解构形参（C4.1）：字段契约聚合成 obj Abs，挂到 placeholder 槽。
         * #137：嵌套点路径（'card.grade'）建子树——叶子 {abs, optional?} /
         * 中间节点 {slots}；同键既有平铺叶子又有嵌套路径时平铺胜
         * （整对象 shape 契约已覆盖内层，嵌套插入跳过）。
         */
        type PatternFieldNode =
          | { abs: Abs; optional?: boolean }
          | { slots: Record<string, PatternFieldNode> };
        const patternFields = new Map<number, Record<string, PatternFieldNode>>();
        for (const e of reqs) {
          const idx = params.indexOf(e.param);
          if (idx >= 0) {
            // 契约挂入口：term 用真实参数名，pred 一并带上
            // BUG-082：默认值初始化式的类型并入定义域（契约域 ∪ 默认值类型）
            // ——否则 `s = "abc"` 配 `s: number()` 在被调方 L1 面判绿（假绿）。
            const entryAbs = contractDomainOf(
              // BUG-018：跨槽 `ref()` 的 binder 表必须整体带上——与 check 的
              // `@nudo:skip` 分支、dts 的 `contractParamFace` 同口径。漏传会
              // 让 `resolveRef` 找不到别的槽位的 `bind`，异常被外层 catch 吞掉
              // ⇒ 该位静默退回 any ⇒ 合法调用被判 may-throw（假红）。
              constraintToEntryAbs(e.constraint, e.param, undefined, contractBinders),
              e.param,
              idx,
            );
            typeParams[idx] = {
              id: typeParams[idx]!.id,
              value: entryAbs,
            };
            refineEntryShapes.set(e.param, {
              abs: snapshotAbs(entryAbs),
              source: "refine",
            });
            continue;
          }
          // C4.1：契约名是解构绑定名/属性键 → 投影到 pattern 形参
          const hit = formals.length > 0 ? locateContractParam(formals, e.param) : undefined;
          if (hit && hit.field !== undefined) {
            let bag = patternFields.get(hit.index);
            if (!bag) {
              // 字段袋无原型：__proto__ 键不落原型 setter
              bag = Object.create(null) as Record<string, PatternFieldNode>;
              patternFields.set(hit.index, bag);
            }
            const fieldAbs = constraintToEntryAbs(e.constraint, e.param, undefined, contractBinders);
            const leaf: PatternFieldNode = {
              abs: fieldAbs,
              ...(e.constraint.isOptional ? { optional: true } : {}),
            };
            // #137：单段平铺（含 rename propKey）——平铺叶子直接覆盖同键子树
            const segs = hit.fieldPath ?? [hit.field];
            if (segs.length <= 1) {
              bag[hit.field] = leaf;
              continue;
            }
            // 嵌套路径逐段下钻；途中遇到平铺叶子 → 整体跳过（平铺胜）
            let level = bag;
            let skip = false;
            for (let i = 0; i < segs.length - 1; i++) {
              const node = level[segs[i]!];
              if (node === undefined) {
                const sub: PatternFieldNode = { slots: {} };
                level[segs[i]!] = sub;
                level = sub.slots;
              } else if ("slots" in node) {
                level = node.slots;
              } else {
                skip = true;
                break;
              }
            }
            if (!skip) {
              level[segs[segs.length - 1]!] = leaf;
            }
          } else if (hit) {
            // placeholder / `_` / rest 裸名：整参契约
            // BUG-018：同上，跨槽 binder 表整体带上（裸名 / `_` / rest 槽）。
            const entryAbs = constraintToEntryAbs(e.constraint, e.param, undefined, contractBinders);
            typeParams[hit.index] = {
              id: typeParams[hit.index]!.id,
              value: entryAbs,
            };
            refineEntryShapes.set(e.param, {
              abs: snapshotAbs(entryAbs),
              source: "refine",
            });
          }
        }
        // Bug 401：`patternFields` 只收**契约命中的字段** ⇒ 未契约的兄弟绑定
        // 从头到尾不进这个袋子 ⇒ `buildPatternObjAbs` 合成出的形参形状是
        // **闭对象** ⇒ 读兄弟绑定得 **exact `undefined`**（自信的错值；native
        // 是实值）。按「闭对象 → unknown」的语义补：把该 pattern 的**全部
        // 顶层绑定**都放进袋子（未契约的用 `unknown`），形状才是「开对象」。
        // 槽键 = **源属性键**（rename `{a: alpha}` ⇒ 键是 a；`propKey` 缺项的
        // 绑定——对象 rest 兄弟——按绑定名落键）。
        for (const [pIdx, bag] of patternFields) {
          const fp = formals[pIdx];
          if (!fp || fp.kind !== "pattern") continue;
          for (const name of fp.bound) {
            const key = fp.propKey[name] ?? name;
            if (bag[key] !== undefined) continue;
            bag[key] = { abs: abs({ k: "unknown" }, undefined, undefined, "partial") };
          }
        }
        // 解构字段合成 obj Abs（签名上屏 `{ grade: string, … }`，不再是 any）
        // #137：嵌套子树递归合成；中间节点 term 用 `sigName.已走段点连接`，
        // 顶层 term 用签名展示名（#138 hover 命名一致：echo 名 = `{ card }` 面）
        const sigNames = formalParamSignatureNames(formals);
        const buildPatternObjAbs = (
          slotsBag: Record<string, PatternFieldNode>,
          sigName: string,
          walked: string[],
        ): Abs => {
          // 槽表无原型：__proto__ 键不落原型 setter
          const slots: Record<string, { value: Abs; optional?: boolean }> = Object.create(null);
          for (const [key, node] of Object.entries(slotsBag)) {
            if ("abs" in node) {
              slots[key] = {
                value: node.abs,
                ...(node.optional ? { optional: true } : {}),
              };
            } else {
              slots[key] = {
                value: buildPatternObjAbs(node.slots, sigName, [...walked, key]),
              };
            }
          }
          return abs(
            { k: "obj", slots },
            termVar(walked.length === 0 ? sigName : `${sigName}.${walked.join(".")}`),
            undefined,
            "path",
          );
        };
        for (const [pIdx, bag] of patternFields) {
          const objAbs = buildPatternObjAbs(
            bag,
            sigNames[pIdx] ?? params[pIdx] ?? `_p${pIdx}`,
            [],
          );
          // Bug 8（签名面残留）：数组解构形参的入口域必须是**数组**。
          // `locateContractParam` 对 ArrayPattern 给的是 `fieldIndex`（元素
          // 下标，**不给** fieldPath）——执法侧已按下标投影实参（L1 已修），
          // 但签名/入口求值这里仍把契约叶子合成**对象槽**
          // ⇒ `f([ x ]: { x: number })`，且引擎对「对象」做数组解构判必抛
          // ⇒ 签名塌成 `never throws TypeError` + error 级 may-throw（假红）。
          // 元素域 = 契约命中槽的 Abs 并集（补齐的 unknown 槽不参与，否则
          // 整个元素域被拉成 unknown）；一个都没命中 ⇒ any（不猜）。
          const fp = formals[pIdx];
          let sigAbs = objAbs;
          if (fp?.kind === "pattern" && fp.patternKind === "array") {
            const leaves = Object.values(bag).flatMap((node) =>
              "abs" in node && node.abs.shape.k !== "unknown" ? [node.abs] : [],
            );
            const element =
              leaves.reduce<Abs | undefined>(
                (acc, e) => (acc === undefined ? e : joinAbs(acc, e)),
                undefined,
              ) ?? abs({ k: "any" }, undefined, pTrue, "path");
            sigAbs = { ...objAbs, shape: { k: "arr", element } };
          }
          typeParams[pIdx] = {
            id: typeParams[pIdx]!.id,
            value: sigAbs,
          };
          // refine 入口形状仍用对象槽投影（L1 契约执法侧读这张表，保持原口径）
          refineEntryShapes.set(params[pIdx] ?? `_p${pIdx}`, {
            abs: snapshotAbs(objAbs),
            source: "refine",
          });
        }
      }
    } catch {
      // refine 解析失败时退回 any
    }
  }

  // L1+L2：同一 PolyFn 上按 (α-规范化 args, Φ) 缓存实例化。
  // 随 L0 的 PolyFn 共享；resetGeneralizeMemo 一并丢弃。
  const instMemo = new Map<string, InstHit>();

  const alphaIds = typeParams.map((t) => t.id);

  // 提升前置化：静态扫描替代求值期挂载点（§promote-scan）。
  // symbolic/instantiate 共用同一决策；refine 形状（非 any typeParam）
  // 到达优先拒绝提升（与运行时提升同口径）。
  const promoteScan = scanPromotions(
    body,
    params,
    typeParams.map((t) => t.id),
    new Map(params.map((p, i) => [p, typeParams[i]!.value])),
  );

  // evaluator 门（Φ-native 后约束入口可走 B——Φ 经 callTranspiledExportFull
  // 种子注入）：
  //   ① 非类方法（.名，B 导出表只有顶层名）
  //   ② body 不引用导入名（B run 无模块注入；仅侧车/refine 用的 import 不阻断）
  //   ③ 无 require、无 @nudo:mock/env/replace 指令（B run 无 mock 注入）
  //   ④ 非自递归（body 引用自身名——B 有界展开给 partial，opaque→
  //      不写关系契约保留）
  // 其余一律解释路径。B 失败回落。
  const fileAst = opts.file ?? babelParse(source);
  // BUG-133：`this: T` 接收者（顶层函数；类方法走实例桥，不在此列）。
  const entryThisArg = fnName.includes(".") ? undefined : entryThisReceiverOf(source, fnName, fileAst);
  // import 按 spec 可解析性判定：body 引用的导入名其 spec 在注入表内 → B 可
  // （绑定缺失名在 eval 内 crash-and-swallow，解释路径的未绑定名处理更干净）；
  // 未注入（调用方未传 modules）→ 与旧行为一致走解释路径。
  const importSpecByLocal = new Map<string, string>();
  for (const stmt of fileAst.program.body) {
    if (stmt.type === "ImportDeclaration") {
      for (const s of stmt.specifiers) {
        importSpecByLocal.set(s.local.name, (stmt.source as { value?: string }).value ?? "");
      }
    }
  }
  const unresolvableImports = [...importSpecByLocal.keys()].some((n) => {
    if (!bodyReferencesName(body, n)) return false;
    const spec = importSpecByLocal.get(n);
    return spec === undefined || !(opts.modules && Object.prototype.hasOwnProperty.call(opts.modules, spec));
  });
  // mock/env/replace 指令：注入包缺失时 B run 会执行真实宿主调用（裸 fetch
  // 崩溃 / 未绑定名 ReferenceError 假 throws）——无注入则拦；注入齐备则放行。
  // env 门按函数体自由标识符粒度：不引用外部名的纯函数（pureAdd）不受
  // @nudo:env 牵连；引用 process/JSON 等外部名的函数在注入缺失时 fail-closed。
  const inject = opts.inject;
  const hasMocks = inject && Object.keys(inject.mocks ?? {}).length > 0;
  const hasEnv = inject && Object.keys(inject.envGlobals ?? {}).length > 0;
  const hasReps = inject && Object.keys(inject.replacements ?? {}).length > 0;
  // 函数 mock 与模块 mock 分门：mock-module 的注入面是 modules（导出表覆盖），
  // 不是 inject.mocks——混用会把仅有 mock-module 的文件误门成 fail-closed。
  // 指令探测同 hasNudoDirectives：注释算命中，字符串/模板里的同形文本不算。
  const directiveSrc = stripStringsKeepComments(source);
  const hasFnMockDirective = /@nudo:mock\s+\w+\s*(?:=|from\b)/.test(directiveSrc);
  const hasModMockDirective = /@nudo:mock-module\b/.test(directiveSrc);
  const hasModInject =
    inject && inject.modules && Object.keys(inject.modules).length > 0;
  const mockGated =
    (hasFnMockDirective && !hasMocks) || (hasModMockDirective && !hasModInject);
  const envGatedSource = /@nudo:env\b/.test(directiveSrc) && !hasEnv;
  // 自由标识符分析用词法绑定名（formals），非展示名（rest 的 "...args" 不匹配
  // AST 标识符 args）；pattern 取 bound 顶层名。
  const boundNames = formals.flatMap((f) =>
    f.kind === "pattern" ? f.bound : [f.name],
  );
  // 自由标识符分析的严格性取该函数 env 条目的**已解析**值（源级 ∨ 函数体
  // 指令序言 ∨ class 方法恒 strict）——Annex B 提升只存在于 sloppy 体：按
  // ESM 面一刀切会把严格体里的块级函数名误当函数作用域绑定 ⇒ 漏报自由
  // 标识符 ⇒ env 门禁假放行（B run 无注入执行宿主调用 ⇒ 假 throws）。
  const fnBodyStrict = env.fns.get(fnName)?.strict === true;
  const envGated = envGatedSource && freeIdentifiers(body, boundNames, fnBodyStrict).size > 0;
  const replaceGated = /@nudo:replace\b/.test(directiveSrc) && !hasReps;
  // BUG-248：自递归在 B（求值）路径上的风险是**抽象实参的 term 逐层变形**
  // ⇒ 环检测键永不重复 ⇒ 展开只受 depth/calls 封顶，而每层分支的 term 成员
  // 数随层数**指数**增长（`bin(n-1)+bin(n-2)`）⇒ 预算生效前堆先爆。但
  // 「自递归」本身不是判据的反面：结构投影递归（`staticName(node.object)`）
  // 在 lazy 模板深度处被环检测收住，几层即收敛，产物远精确于解释面（#120）。
  // 故自递归**不**在静态门上排除，改由 runCore 里的**有界试算**动态判定
  // （runEvalCallBudgetTrial：撞 depth/calls ⇒ 回落 fail-closed）。
  // 递归识别不止「入口名出现在自身函数体」：模块级 / 局部 `const` 箭头、
  // 局部 `function` 声明、命名函数表达式都能让一次入口调用进入无界展开。
  // 有界试算的判据 = 入口的调用链是否进入**分枝**递归环（见 fnValueGraphOf；
  // 线性互递归由既有 depth/calls 预算界住，保持可归因诊断）。
  const selfRecursive = entryNeedsBoundedTrial(source, fnName, fileAst, body);
  const evalEligible =
    !unresolvableImports &&
    !mockGated &&
    !envGated &&
    !replaceGated;

  // #64 P4：@nudo:budget —— 该函数求值期间抬高 depth/calls/forks 上限
  const fnBudget = extractFnBudget(source, fnName);

  const runCore = (args: Abs[], phi: Phi): Abs | undefined => {
    if (!evalEligible) return undefined;
    try {
      // 同名 mock 按作用域各生效（Bug 455）：覆盖存在时按作用域名分键求值
      const scopedInject = scopeSelectedInject(opts.inject, fnName, fileAst);
      const evalRun = evalRunOf(
        source,
        opts.modules,
        scopedInject,
        scopedInject === opts.inject ? undefined : fnName,
        entryIsolationOf(source, fileAst, opts.modules ?? opts.inject?.modules, opts.refine, fnName),
      );
      // BUG-248：自递归函数的 B 路径**有界试算**（见 runEvalCallBudgetTrial）。
      // 收敛（环检测收住）⇒ 采用；撞 depth/calls ⇒ 回落 fail-closed。
      const invoke = (): Abs | undefined => {
        if (!evalRun) {
          /* B 失败 fail-closed */
          return undefined;
        } else if (fnName.includes(".")) {
          // 类方法桥：模块导出表取类 Abs → $new（构造参数按形参注解）→ $invoke。
          // 构造器抛 ⇒ 裸实例兜底（Bug 1093）：共享实现在 bridge-instance.ts；
          // 值域不传 isolate（证据域 check-may-throw 传 runWithMayThrowSession）。
          // `C.static.m` 是静态方法与实例方法同名时的消歧名（指令侧同口径）⇒ 类名
          // 取第一段、方法名去掉中段的 `static.`；`C.m` 照旧。此前 `split(".", 2)`
          // 把方法名切成 `static` ⇒ 查不到 ⇒ 返回位退 unknown。
          const dotAt = fnName.indexOf(".");
          const clsName = dotAt > 0 ? fnName.slice(0, dotAt) : fnName;
          const memberPath = dotAt > 0 ? fnName.slice(dotAt + 1) : "";
          const methodName = memberPath.startsWith("static.") ? memberPath.slice("static.".length) : memberPath;
          // Bug 489 同源：`export default class C {…}` 的类只挂在 default 槽 ⇒
          // 按类名查表落空 ⇒ 方法签名退成 unknown。同一套导出槽兜底。
          const clsSlot = resolveExportSlotCall(fileAst, clsName ?? "", evalRun);
          const clsAbs = clsSlot
            ? evalRun[clsSlot.kind === "cjs-member" ? clsSlot.key : clsSlot.key]
            : undefined;
          if (clsAbs && typeof clsAbs === "object" && "shape" in (clsAbs as object)) {
            // BUG-004：静态 / 实例按**源码类声明**分流——静态方法挂在类值上，
            // 实例桥（$new + $invoke）查不到 ⇒ 方法体被当必抛 ⇒ 签名折 never
            // （底类型，并吞掉 may-throw 证据）。判不出 → 静态（与证据域
            // check-may-throw.ts 同口径；helper 两处共用）。
            // 消歧名 `C.static.m` 点名的是静态方法：不走 Bug 51 的「同名时实例方法
            // 占位」口径（那条只管普查名 `C.m`），否则返回位取自实例方法。
            const explicitStatic = memberPath.startsWith("static.");
            const isStatic =
              explicitStatic ||
              classMethodIsStatic(fileAst, clsName ?? "", methodName ?? "") !== false;
            // getter 入口的返回位是读属性的结果：`$get`（实例桥按构造器形参域造
            // 接收者，与类方法桥同口径），不是 `$invoke`。
            const isGetter = classMemberIsGetter(fileAst, clsName ?? "", methodName ?? "", explicitStatic);
            if (isStatic) {
              try {
                return withExecPhi(phi, () => (isGetter
                  ? $get(clsAbs as Abs, methodName ?? "")
                  : $staticInvoke(clsAbs as Abs, methodName ?? "", args)));
              } catch (e) {
                if (isNudoThrow(e)) return never;
                throw e;
              }
            }
            const inst = instanceForMethodBridge(
              clsAbs as Abs,
              clsName ?? "",
              // BUG-020：构造实参按构造器形参注解构造（注解即域）——一律 any
              // 会让构造器写入的实例槽失去域，方法体读 `this.x` 退 any。
              ctorParamAbsArgs(fileAst, clsName ?? ""),
              undefined,
              // BUG-259：抽象方法桩（模板方法里的 `this.abstractHook()`）
              { file: fileAst, source },
            );
            try {
              return withExecPhi(phi, () => (isGetter
                ? $get(inst, methodName ?? "")
                : $invoke(inst, methodName ?? "", args)));
            } catch (e) {
              // Bug 379：方法体**必抛** ⇒ 返回位 never（与顶层导出同口径：
              // callTranspiledExportFull 对 NudoThrow 折 result=never）。
              // 此前落进外层 catch ⇒ 签名退 unknown + 误导的 nudo:opaque-result
              // （把「方法必抛」谎报成「推断失败」）。
              if (isNudoThrow(e)) return never;
              throw e;
            }
          }
          return undefined;
        } else if (fnName in evalRun) {
          // 提升形状预绑定到实参（B 无 env 预绑面；具体实参优先）
          const evalArgs = args.map((a, i) => {
            const shape = promoteScan.promotedShapes.get(params[i]!);
            if (shape && (a.shape.k === "any" || a.shape.k === "unknown")) {
              return { shape, term: a.term, pred: a.pred, conf: "path" } as Abs;
            }
            return a;
          });
          return callTranspiledExportFull(evalRun, fnName, evalArgs, { phi, preferLocal: true, thisArg: entryThisArg }).result;
        } else {
          // Bug 489 / 995：本地名不在导出表 ⇒ 兜底解析导出槽
          // （具名 default 导出 → default 槽；CJS 对象字面量 → 成员桥）。
          // 查表落空会让签名退成 unknown + 一条指向错误的 nudo:opaque-result。
          const slot = resolveExportSlotCall(fileAst, fnName, evalRun);
          // ESM 对象字面量成员（`export const obj = { m() {…} }` / `export default {…}`）：
          // 成员不是独立导出 ⇒ 挂在导出对象上，`$invoke` 以该对象为接收者（`this`
          // 绑到宿主）。此前没有这一臂 ⇒ 查表落空 ⇒ `this.name` 不可判 ⇒ 签名退
          // unknown + nudo:opaque-result。
          const memberHost = slot ? undefined : esmObjectMemberSlotOf(fileAst, fnName);
          if (!slot && (memberHost === undefined || !Object.hasOwn(evalRun, memberHost))) return undefined;
          // 提升形状预绑定到实参（同具名槽口径）
          const evalArgs = args.map((a, i) => {
            const shape = promoteScan.promotedShapes.get(params[i]!);
            if (shape && (a.shape.k === "any" || a.shape.k === "unknown")) {
              return { shape, term: a.term, pred: a.pred, conf: "path" } as Abs;
            }
            return a;
          });
          if (memberHost !== undefined) {
            const hostAbs = evalRun[memberHost];
            if (!isAbsLike(hostAbs)) return undefined;
            try {
              return withExecPhi(phi, () => $invoke(hostAbs as Abs, fnName, evalArgs));
            } catch (e) {
              // 成员体必抛 ⇒ 返回位 never（与类方法桥同口径；不落进外层 catch
              // 被谎报成推断失败）。
              if (isNudoThrow(e)) return never;
              throw e;
            }
          }
          if (!slot) return undefined;
          if (slot.kind === "cjs-member") {
            // CJS：module.exports = { f: fn } —— 成员挂在 default 槽这个对象上
            const d = evalRun[slot.key];
            if (!d || typeof d !== "object" || !("shape" in (d as object))) return undefined;
            const dAbs = d as Abs;
            if (dAbs.shape.k !== "obj") return undefined;
            return withExecPhi(phi, () => $invoke(dAbs, slot.member, evalArgs));
          }
          // 本地名分析：default/具名槽按源码本地绑定解析（CJS 成员桥保持
          // 导出对象语义，preferLocal 不适用）。
          return callTranspiledExportFull(evalRun, slot.key, evalArgs, {
            phi,
            preferLocal: true,
            thisArg: entryThisArg,
          }).result;
        }
      };
      if (!selfRecursive) return invoke();
      const trial = runEvalCallBudgetTrial(selfRecursionTrialLimits(fnBudget), invoke);
      return trial.budgetTruncated ? undefined : trial.result;
    } catch (e) {
      // Bug 1031：这里**不是**「B run 本身失败」（那条路径是 evalRun 为
      // undefined ⇒ 上一分支已 return undefined），而是**桥内部异常**（引擎
      // 缺陷）。两者混为一谈 ⇒ 内部空指针被静默降级成 unknown + 误导的
      // nudo:opaque-result ⇒ 契约违规从 error 降级成 warning ⇒ check 假绿。
      // 现在区分二者：仍 fail-closed（签名退 unknown，不当干净成功），但把
      // 内部异常记进 eval-fallback 统计（nudo health 的 internal_fallbacks
      // 暴露它），不再静默。
      noteEvalFallback(e);
      return undefined;
    }
  };



  const run = (args: Abs[], phi: Phi = pTrue, opts?: { symbolic?: boolean }): Abs => {
    const { key, varOrder } = instantiateMemoKey(args, phi);
    const hit = instMemo.get(key);
    if (hit !== undefined) {
      return alphaRenameResult(hit.result, hit.varOrder, varOrder);
    }
    // ABS-10：新实例上先问跨实例摘要（第一层 instMemo 已 miss）
    const summaryKey = summaryScope === undefined ? undefined : `${summaryScope}\0${key}`;
    if (summaryKey !== undefined) {
      const sHit = fnSummaryGet(summaryKey);
      if (sHit !== undefined) {
        const out = alphaRenameResult(sHit.post, sHit.varOrder, varOrder);
        instMemo.set(key, { result: out, varOrder });
        return out;
      }
    }
    // ABS-14 PR3：第三层 —— 函数级带界摘要（跨模块复用通道）。
    // symbolic 一次跑不参与：它的 formals 是展示层 α，不能当具体实参的摘要。
    if (
      !opts?.symbolic &&
      getAbs14FastPathChannels().crossModule &&
      summaryScope !== undefined
    ) {
      const fHit = fnSummaryGetFnLevel(summaryScope);
      if (fHit !== undefined) {
        const fast = tryFnLevelFastPath(fHit, args, phi);
        if ("post" in fast) {
          noteFnLevelApplied();
          instMemo.set(key, { result: fast.post, varOrder });
          return fast.post;
        }
      }
    }
    let result: Abs | undefined;
    if (fnBudget) {
      withFnBudgetOverride(fnBudget, () => {
        withEvalBudgetOverride(fnBudget, () => {
          result = runCore(args, phi);
        });
      });
    } else {
      result = runCore(args, phi);
    }
    if (result === undefined) {
      // fail-closed：B 失败（eval-incapable 构造）/ 非导出类方法等 →
      // 显式无信息（unknown）
      result = abs({ k: "unknown" }, undefined, undefined, "opaque");
    } else if (!isAbsLike(result)) {
      // B3：符号执行结果**必须是 Abs**（引擎值域契约）。函数体返回**宿主值**
      //（未注入的宿主全局：`return process` / `return JSON` …）时，转译产物
      // 原样返回宿主对象 ⇒ `symbolic` 不是 Abs ⇒ 下游 `formatPoly` →
      // `formatShapeSlot` 读 `.shape` 空指针（@babel/types 的 `checkSource`
      // 崩溃现场）。在**符号执行边界**归一（asAbsVal：宿主函数 → 稳定门面、
      // 其余宿主值 → 包装 Abs），与 $call / 成员读的宿主桥同口径。
      result = asAbsVal(result);
    }
    // ABS-14：降级通道（body 不可用 / 预算截断）。只在 body 路径 fail-closed
    // 出 unknown #opaque 且两个开关至少一个启用时查摘要；替换与否由
    // tryDegradedChannel 的全部 sound 检查决定（独立验证见
    // degraded-channels.test.ts），绝不在别处静默放宽结论。
    //
    // symbolic 一次跑同样不参与：写侧（fnSummarySetFnLevel）与 crossModule
    // 通道都排除 symbolic，读侧必须同口径 —— 否则同进程里先有一次真实
    // instantiate，就会把 symbolic 的诚实 unknown 换成摘要结论，静默改变
    // 签名 / dts 投影的输入（展示面越权）。
    const degraded = getAbs14FastPathChannels();
    let derived = false;
    if (
      !opts?.symbolic &&
      summaryScope !== undefined &&
      result.shape.k === "unknown" &&
      result.conf === "opaque" &&
      (degraded.bodyUnavailable || degraded.budgetTruncated)
    ) {
      const filled = tryDegradedChannel(
        result,
        fnSummaryGetFnLevel(summaryScope),
        args,
        phi,
      );
      if ("post" in filled) {
        noteFnLevelApplied();
        result = filled.post;
        derived = true;
      }
    }
    // 截断/失败结果不缓存，避免固化过宽或不稳定结论
    if (isCacheableAbs(result)) {
      instMemo.set(key, { result, varOrder });
      // 降级通道填出来的结果是**代换产物**（不是这次 body 求值），只留在
      // 实例 memo 里：跨实例层维持「摘要来自真实 body 求值」的出处纪律，
      // 不让派生结论在进程内扩散成新的摘要源（2026-11-13）。
      if (!derived) {
        // ABS-10：同一条后置摘要进跨实例层（键已含函数身份 + 实例键）
        if (summaryKey !== undefined) fnSummarySet(summaryKey, result, varOrder);
        // ABS-14 PR3：函数级摘要（每函数一份、覆盖式）；symbolic 跑不写。
        if (!opts?.symbolic && summaryScope !== undefined) {
          fnSummarySetFnLevel(
            summaryScope,
            result,
            varOrder,
            fnLevelFields(args, phi, varOrder),
          );
        }
      }
    }
    return result;
  };

  // Bug 44：rest 形参注入开放数组哨兵（arr(any) partial、长度无上界）——
  // 签名符号执行对每形参恰注 1 个合成实参，rest 直注会把绑定塌缩成固定
  // 1 元组（`sigLen(...r) => 1` 错误具体值）；$restBind 识别哨兵直通。
  // 具名形参保持 any+var 合成实参（α 关系面不变）。
  //
  // BUG-240：哨兵的元素域取**声明类型**（`...x: string[]` ⇒ arr(string)、
  // `...x: [string, boolean]` ⇒ 逐位元组实参），不再恒 arr(any)——此前
  // `x[0]` 落 any，合法成员调用记假 TypeError（exit 1）；同文件普通数组 /
  // 元组形参却精确。声明类型不可映射 / 无注解 ⇒ 保持旧哨兵（不猜）。
  const restIdxForArgs = formals.findIndex((f) => f.kind === "rest");
  const symbolicArgs =
    restIdxForArgs < 0
      ? typeParams.map((t) => t.value)
      : typeParams.flatMap((t, i) =>
          i === restIdxForArgs
            ? symbolicRestArgsOf(
                formals[i]?.tsType,
                entryDomain.env,
                formals[i]?.tsTypeNode,
                source,
              )
            : [t.value],
        );
  const symbolic = run(
    symbolicArgs,
    // 入口契约进 Φ，让 body 内的单调性可传播。
    // 用 and() 合成（族 06）：每条形参谓词本身可能是合取
    // （`and(typeof x, ge(x,0))`），裸 `{op:"and",args:[…]}` 会把它们
    // **嵌套**一层 ⇒ 合取读侧（buildCtx 等）看不到内层原子 ⇒ Φ 里的
    // 事实（如 `ge(max,1)`）被静默丢弃 ⇒ 死臂剪不掉（签名退化成
    // `1 | number`）。and() 展平一层 ⇒ Φ 顶层即原子。
    entryReqs && entryReqs.length > 0
      ? entryReqs.length === 1
        ? entryReqs[0]!.pred
        : and(...entryReqs.map((r) => r.pred))
      : pTrue,
    { symbolic: true },
  );

  // opaque = call-budget 截断/泄漏 → 不写关系；
  // partial 是 for-of/join 等诚实降级，提升过程完整，仍可沉淀快照。
  // （不得用 isCacheableAbs 当「run 成功」代理——它拒 partial，会误丢 applyEach 型关系。）
  let fnRels: Map<string, { abs: Abs; source: RelSource }> | undefined;
  let entryShapes: Map<string, { abs: Abs; source: RelSource }> | undefined;
  let hofSites: HofSite[] | undefined;

  if (symbolic.conf !== "opaque") {
    // refine 契约 entryShapes 优先；fn 形状同时进 fnRels（source=refine，供 P4 error）
    if (refineEntryShapes.size > 0) {
      entryShapes = new Map(refineEntryShapes);
      for (const [param, rec] of refineEntryShapes) {
        if (rec.abs.shape.k !== "fn") continue;
        if (!fnRels) fnRels = new Map();
        fnRels.set(param, { abs: snapshotAbs(rec.abs), source: rec.source });
      }
    }
    for (const [param, rec] of promoteScan.fnRels) {
      if (refineEntryShapes.has(param)) continue;
      if (!fnRels) fnRels = new Map();
      fnRels.set(param, { abs: snapshotAbs(rec.abs), source: rec.source });
    }
    for (const [param, rec] of promoteScan.entryShapes) {
      if (refineEntryShapes.has(param)) continue;
      if (!entryShapes) entryShapes = new Map();
      entryShapes.set(param, { abs: snapshotAbs(rec.abs), source: rec.source });
    }
    if (promoteScan.sites.length > 0) {
      hofSites = promoteScan.sites.map((s) => ({
        ...s,
        argTerms: [...s.argTerms],
        result: snapshotAbs(s.result),
      }));
    }
  }

  // #138：参数名槽用签名展示名（解构形参渲染 `{ a, b }`，不落回求值占位
  // `_p0`）；entryReqs 谓词与提升快照查找仍按 params——见 formatPoly 注释。
  const renderNames = formals.length > 0 ? formalParamSignatureNames(formals) : params;
  // ABS-14 PR2：入口契约里的简单条件登记到 typeParams（一等元数据，α 空间）。
  // 2026-11-11 续修：entryReqs[].pred 用实参名（`x`），formals 却是 α 名
  // （`A1`）——直接校验会把每个 var 判 unbound，bounds 恒空。统一由
  // alignSimpleBounds 先重锚再校验；反向依赖 / 未声明变元 / 复杂 term
  // 仍由 collectSimpleBounds fail-closed 丢弃。entryReqs 与 Φ 不改原貌，
  // 因此展示面与 body 单调性传播逐字节不变。
  if (entryReqs) {
    const ids = typeParams.map((t) => t.id);
    for (const req of entryReqs) {
      const idx = params.indexOf(req.param);
      const tp = typeParams[idx];
      if (idx < 0 || tp === undefined) continue;
      const picked = alignSimpleBounds(req.pred, params, ids, idx);
      if (picked.length > 0) typeParams[idx] = { ...tp, bounds: picked };
    }
  }

  return {
    name: fnName,
    params,
    typeParams,
    symbolic,
    instantiate: (args, phi) => run(args, phi ?? pTrue),
    display: formatPoly(
      fnName,
      renderNames,
      params,
      typeParams,
      symbolic,
      entryReqs,
      entryShapes,
      fnRels,
    ),
    ...(formals.length > 0 ? { formals } : {}),
    ...(annotationUnresolved.length > 0 ? { annotationUnresolved } : {}),
    entryArgs: symbolicArgs,
    ...(entryReqs ? { entryReqs } : {}),
    ...(contractSource !== undefined ? { contractSource } : {}),
    ...(fnRels ? { fnRels } : {}),
    ...(entryShapes ? { entryShapes } : {}),
    ...(hofSites ? { hofSites } : {}),
    // Bug 389：env 门禁的事实要让诊断层看得见（否则「推断失败」信号被吞）
    ...(envGated ? { envGated: true } : {}),
  };
}

function formatPoly(
  name: string,
  /** 展示名槽（formalParamSignatureNames）：解构形参渲染 `{ a, b }`（#138） */
  renderNames: string[],
  /** 查找键（formalParamDisplayNames 的 `_p0`）：entryReqs 谓词与提升快照
   *  （entryShapes / fnRels）按它键控——placeholder/`_` 整参契约的 pred 不丢 */
  params: string[],
  typeParams: TypeParam[],
  symbolic: Abs,
  entryReqs?: Array<{ param: string; pred: import("./pred.ts").Pred; display?: string }>,
  entryShapes?: Map<string, { abs: Abs; source: RelSource }>,
  fnRels?: Map<string, { abs: Abs; source: RelSource }>,
): string {
  const reqByParam = new Map((entryReqs ?? []).map((r) => [r.param, r.pred]));
  const ps = renderNames
    .map((p, i) => {
      const key = params[i] ?? p;
      const id = typeParams[i]?.id ?? "unknown";
      const pred = reqByParam.get(key);
      // 提升快照优先（entryShapes / fnRels）
      const promoted =
        entryShapes?.get(key)?.abs ?? fnRels?.get(key)?.abs;
      if (promoted) {
        const slot = formatShapeSlot(promoted);
        if (pred && pred.op !== "true") {
          return `${p}: ${slot} where ${predToString(pred)}`;
        }
        return `${p}: ${slot}`;
      }
      if (pred && pred.op !== "true") {
        return `${p}: ${id} where ${predToString(pred)}`;
      }
      return `${p}: ${id}`;
    })
    .join(", ");
  // formatShapeSlot 已内联 term（fn/arr 槽位刻意不重复展示外层 α 身份），
  // 这里不得再追加 termPart——否则会重复输出 `= (A1 + A2) = (A1 + A2)`。
  const ret = formatShapeSlot(symbolic);
  const predPart =
    symbolic.pred && symbolic.pred.op !== "true"
      ? `  where ${predToString(symbolic.pred)}`
      : "";
  return `${name}: (${ps}) => ${ret}${predPart}`;
}

/**
 * 列出源码中的入口名（`check --abs` / `test --abs` 观察面的候选表）。
 *
 * 语义索引入口表的名字投影（`scan/semantic-index.ts` 的 `SemanticIndex.entries`，
 * 登记序 = 签名序）：这里没有登记规则——顶层函数 / 函数值 / 类（构造器面 `Box` +
 * 方法 `Box.m`）/ 匿名默认导出函数 / CJS 出口槽与对象成员 / 解构绑定都由索引
 * 一处裁定，观察面与 `check` 的签名表因此同源同序。访问器、构造器与不能静态
 * 定名的计算键不在入口表里，这里也就没有它们的 `C.x`。
 */
export function listFunctionNames(source: string): string[] {
  return [...buildSemanticIndex(babelParse(source)).entries];
}

/**
 * 按 assume 集合构造实参：被 assume 的参数给带约束的符号，其余 any
 * （design-cli-semantics §2：入口无约束 = any，不是 unknown）。
 *
 * Bug 976（core 半）：被 assume 的形参的 pred 此前被**写死**成 `x > 0`——
 * 用户写 `--assume 'x>-5'` 时，写死的界**更强**（`x>-5 ∧ x>0 ⇒ x>0`）⇒
 * 引擎按 `x>0` 剪枝 ⇒ 观察面给出比用户声明**更窄**的结果（说谎）。
 * 现在：**用户声明的界**（`bounds`：形参名 → Pred）直接落进形参的 pred；
 * 没有声明界时**不写界**（不替用户发明一个更强的默认界）——Φ（CLI 侧）
 * 是界的唯一来源。
 */
export function buildArgsFromAssume(
  source: string,
  fnName: string,
  assumeIds: Set<string>,
  /** 用户声明的界（形参名 → Pred）；缺省 = 不写界 */
  bounds?: ReadonlyMap<string, Pred>,
): Abs[] {
  const extracted = extractFn(source, fnName);
  if (!extracted) return [];
  const annotationEnv: AnnotationEnv = {
    ...sameFileAnnotationEnv(source),
    typeParams: typeParamEnvOf(source, fnName),
  };
  let defaultAst: ReturnType<typeof babelParse> | undefined;
  // 默认值初始化式可读前序形参（--abs 观察面与签名面同源同口径）
  const priorParamScope: Record<string, Abs> = {};
  const one = (p: string, i: number): Abs => {
    if (assumeIds.has(p)) {
      // 界只来自用户声明（bounds）；没有声明就不写——不发明默认界。
      return abs({ k: "prim", type: "number" }, termVar(p), bounds?.get(p), "path");
    }
    // BUG-158：`--abs` 的观察面必须与签名表 / `--json` / LSP hover 同源——
    // 非 assume 形参的 TS 注解（`x: number`）本来就是入口域，不得一律
    // 播种成 `any`（那会让同一函数在 `check` 与 `check --abs` 两个面
    // 给出互斥的类型）。无注解 / 不可映射才回 any（不猜）。
    // 与入口签名同一条域构造（nullish 精度 + 可选形参的 undefined 臂）。
    // BUG-246：无注解默认形参取初始化式域（与签名面同源）。
    const formal = extracted.formals[i];
    if (formal?.tsType === undefined && formal?.kind === "default") {
      defaultAst ??= babelParse(source);
      const init = defaultParamInitDomainOf(defaultAst, fnName, formal.name, priorParamScope);
      if (init !== undefined) return markEntryDomainAbs(init);
    }
    // 同源：无注解的解构形参带默认值（`{ a, b } = {} as Opts`）在 `--abs` 观察面
    // 也取初始化式的域，不得退 any。
    if (formal?.tsType === undefined && formal.tsTypeNode === undefined && formal?.kind === "pattern") {
      const init = patternDefaultEntryDomainOf(
        fnParamNodesOf(keepTsAstOf(source), fnName)[formal.index],
        formal,
        annotationEnv,
        source,
        termVar(p),
      );
      if (init !== undefined) return init;
    }
    return withOptionalUndefined(
      annotationAbsForText(formal?.tsType, termVar(p), annotationEnv, formal?.tsTypeNode, source),
      formal,
    );
  };
  const out: Abs[] = [];
  extracted.params.forEach((p, i) => {
    const a = one(p, i);
    const formal = extracted.formals[i];
    // 解构模式没有绑定名（`pattern.placeholder` 只是占位）⇒ 不进前置作用域
    const name = formal === undefined || formal.kind === "pattern" ? undefined : formal.name;
    if (name !== undefined) priorParamScope[name] = a;
    out.push(a);
  });
  return out;
}

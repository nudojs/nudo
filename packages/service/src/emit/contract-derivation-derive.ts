/**
 * Root 驱动推导（extract 侧车约束源 → deriveFromRoot / deriveOneRoot）。
 * 自 contract-derivation.ts 机械拆出。
 *
 * 不变量：**同一 (目标文件, 目标导出) 只产出一条派生行**——多个 root（同一
 * root 文件的多份手写契约）命中同一下游导出时按并集（最宽者）合并；否则
 * 同一导出名会被写进同一侧车两段（侧车成非法 ESM：Duplicate export）。
 * 跨 root 文件的合并在写盘侧做（见 contract-derivation-emit.ts）。
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { parse } from "@nudojs/parser";
import {
  constraintToEntryAbs,
  formatConstraint,
  contractDiagCount,
  isNodeModulesPath,
  leqAbs,
  runTranspiled,
  callTranspiledExportFull,
  setEvalCallCollector,
  $new,
  $invoke,
  sidecarPathOf,
  takeContractDiagsSince,
  unknown as unknownAbs,
  type Abs,
  type AbsCallRecord,
  type EvalCallRecord,
  type NudoConstraint,
} from "@nudojs/core";
import {
  beginDerivationSession,
  buildSemanticIndex,
  endDerivationSession,
  tagDerivationRoot,
} from "@nudojs/core/internal";
import {
  projectParamSlot,
  projectReturnSlot,
  type ConstraintSourceExpr,
  type DerivedExport,
  type DerivedParam,
  type RootDeriveOpts,
  type RootDeriveResult,
} from "./contract-derivation-project.ts";
import { evalAbsModuleGraph } from "../abs-modules-graph.ts";
import { isClassNameEntry } from "../analyzer-ast.ts";
import { defaultLoadModule } from "../load-module.ts";
import { collectSkipReturns } from "../skip-directives.ts";
import { findProjectConfig, contractConfig } from "../evaluator/config.ts";
import {
  registerServiceContractFingerprints,
  resolveServiceContract,
  withServiceContractSession,
} from "../contract-session.ts";
import { prepareDeriveCache, storeDeriveCache } from "./contract-derive-cache.ts";

export function extractFnConstraintSources(
  sidecarSrc: string,
  fnName: string,
): { params: Record<string, ConstraintSourceExpr>; returns?: ConstraintSourceExpr } {
  const out: {
    params: Record<string, ConstraintSourceExpr>;
    returns?: ConstraintSourceExpr;
  } = { params: {} };
  let ast: ReturnType<typeof parse>;
  try {
    ast = parse(sidecarSrc);
  } catch {
    return out;
  }

  const imports = new Map<string, { from: string; imported: string }>();
  const locals = new Map<string, string>();

  const srcOf = (node: unknown): ConstraintSourceExpr | undefined => {
    const n = node as {
      type?: string;
      name?: string;
      start?: number | null;
      end?: number | null;
    };
    if (!n?.type) return undefined;
    if (n.type === "Identifier" && n.name) {
      const imp = imports.get(n.name);
      if (imp) {
        return { expr: imp.imported, importFrom: imp.from, importName: imp.imported };
      }
      const local = locals.get(n.name);
      if (local !== undefined) return { expr: local };
      return { expr: n.name };
    }
    if (n.start != null && n.end != null) {
      return { expr: sidecarSrc.slice(n.start, n.end) };
    }
    return undefined;
  };

  for (const stmt of ast.program.body) {
    if (stmt.type === "ImportDeclaration") {
      const from = stmt.source.value;
      for (const s of stmt.specifiers) {
        if (s.type === "ImportSpecifier") {
          const imported =
            s.imported.type === "Identifier" ? s.imported.name : String(s.imported);
          imports.set(s.local.name, { from, imported });
        }
      }
      continue;
    }
    if (stmt.type !== "ExportNamedDeclaration" || stmt.source) continue;
    const d = stmt.declaration;
    if (!d || d.type !== "VariableDeclaration") continue;
    for (const decl of d.declarations) {
      if (decl.id.type !== "Identifier") continue;
      const name = decl.id.name;
      const init = decl.init;
      if (!init) continue;
      const text =
        init.start != null && init.end != null
          ? sidecarSrc.slice(init.start, init.end)
          : name;
      if (init.type !== "CallExpression") {
        locals.set(name, text);
        continue;
      }
      const calleeName =
        init.callee.type === "Identifier" ? init.callee.name : undefined;
      locals.set(name, text);
      if (calleeName !== "fn" || name !== fnName) continue;
      const paramsNode = init.arguments[0];
      if (paramsNode?.type === "ObjectExpression") {
        for (const prop of paramsNode.properties) {
          if (prop.type !== "ObjectProperty") continue;
          const key =
            prop.key.type === "Identifier"
              ? prop.key.name
              : prop.key.type === "StringLiteral"
                ? prop.key.value
                : undefined;
          if (!key) continue;
          const expr = srcOf(prop.value);
          if (expr) out.params[key] = expr;
        }
      }
      const retNode = init.arguments[1];
      if (retNode) {
        const expr = srcOf(retNode);
        if (expr) out.returns = expr;
      }
    }
  }
  return out;
}

/** 形参名（函数声明 / const 箭头 / Class.method；export 包裹） */
export function functionParamNames(source: string, fnName: string): string[] {
  try {
    const ast = parse(source);
    // C4.2：`Class.method` → class 成员形参（跳过 ctor/get/set）
    if (fnName.includes(".")) {
      const [clsName, methodName] = fnName.split(".", 2);
      for (const stmt of ast.program.body) {
        let decl: unknown =
          stmt.type === "ExportNamedDeclaration"
            ? (stmt as { declaration?: unknown }).declaration
            : stmt;
        if (!decl) continue;
        if ((decl as { type?: string }).type === "ExportDefaultDeclaration") {
          decl = (decl as { declaration?: unknown }).declaration;
        }
        const c = decl as {
          type?: string;
          id?: { name?: string };
          body?: { body?: unknown[] };
        };
        if (c.type !== "ClassDeclaration" || c.id?.name !== clsName) continue;
        for (const m of c.body?.body ?? []) {
          const mem = m as {
            type?: string;
            kind?: string;
            static?: boolean;
            key?: { type?: string; name?: string };
            params?: unknown[];
          };
          const isMethod =
            mem.type === "MethodDefinition" ||
            mem.type === "ClassMethod" ||
            mem.type === "ClassPrivateMethod";
          if (!isMethod) continue;
          if (mem.kind && mem.kind !== "method") continue;
          const keyName = mem.key?.type === "Identifier" ? mem.key.name : undefined;
          if (keyName === methodName) {
            return ((mem.params as Array<{ type: string; name?: string; left?: { type: string; name?: string } }>) ?? []).map(
              paramNameOf,
            );
          }
        }
      }
      return [];
    }
    for (const stmt of ast.program.body) {
      const d =
        stmt.type === "ExportNamedDeclaration" ? (stmt.declaration ?? undefined) : stmt;
      if (!d) continue;
      if (d.type === "FunctionDeclaration" && d.id?.name === fnName) {
        return d.params.map(paramNameOf);
      }
      if (d.type === "VariableDeclaration") {
        for (const decl of d.declarations) {
          if (
            decl.id.type === "Identifier" &&
            decl.id.name === fnName &&
            decl.init &&
            (decl.init.type === "ArrowFunctionExpression" ||
              decl.init.type === "FunctionExpression")
          ) {
            return decl.init.params.map(paramNameOf);
          }
        }
      }
    }
  } catch {
    /* ignore */
  }
  return [];
}

function paramNameOf(p: { type: string; name?: string; left?: { type: string; name?: string } }): string {
  if (p.type === "Identifier" && p.name) return p.name;
  if (p.type === "AssignmentPattern" && p.left?.type === "Identifier" && p.left.name) {
    return p.left.name;
  }
  return "_";
}

function topLevelFnNames(source: string): string[] {
  // 入口表里的函数入口名（与 check 签名面同源；含 `Class.method` 成员入口）。
  // 类名入口是 `new C()` 面，不是函数。
  try {
    return buildSemanticIndex(parse(source)).entryInfos
      .filter((e) => !isClassNameEntry(e.form))
      .map((e) => e.name);
  } catch {
    return [];
  }
}

function importLocalMap(
  source: string,
  fromFile: string,
): Map<string, { modulePath: string; exportName: string }> {
  const out = new Map<string, { modulePath: string; exportName: string }>();
  try {
    const ast = parse(source);
    const base = dirname(resolve(fromFile));
    for (const stmt of ast.program.body) {
      if (stmt.type !== "ImportDeclaration") continue;
      const spec = stmt.source.value;
      if (!spec.startsWith(".") && !spec.startsWith("/")) continue;
      const raw = resolve(base, spec);
      let modulePath: string | null = null;
      for (const cand of [raw, `${raw}.js`, `${raw}.ts`, `${raw}.mjs`]) {
        if (existsSync(cand)) {
          modulePath = cand;
          break;
        }
      }
      if (!modulePath) continue;
      for (const s of stmt.specifiers) {
        if (s.type === "ImportSpecifier") {
          const imported =
            s.imported.type === "Identifier" ? s.imported.name : String(s.imported);
          out.set(s.local.name, { modulePath, exportName: imported });
        }
      }
    }
  } catch {
    /* ignore */
  }
  return out;
}

type CallAgg = {
  targetFile: string;
  targetExport: string;
  argAbs: Abs[][];
  resultAbs: Abs[];
};

/**
 * 包根（从文件所在目录向上找 `package.json`）；无（临时目录 / 单文件）⇒ undefined。
 * 用于让写进产物的**溯源身份**与 cwd 无关（BUG-041）。
 */
function packageRootOfFile(abs: string): string | undefined {
  let cur = dirname(abs);
  for (;;) {
    if (existsSync(join(cur, "package.json"))) return cur;
    const parent = dirname(cur);
    if (parent === cur) return undefined;
    cur = parent;
  }
}

/**
 * 入口：对 filePath 做 root 驱动下行推导。
 */
export function deriveFromRoot(
  filePath: string,
  opts: RootDeriveOpts = {},
): RootDeriveResult {
  const cache = prepareDeriveCache(filePath, {
    ...(opts.loadModule !== undefined ? { loadModule: opts.loadModule } : {}),
    ...(opts.autoBind !== undefined ? { autoBind: opts.autoBind } : {}),
    ...(opts.fnNames !== undefined && opts.fnNames.length > 0
      ? { fnNames: opts.fnNames }
      : {}),
  });
  if (cache.cached !== undefined) return cache.cached;
  const result = withServiceContractSession(() => deriveFromRootInSession(filePath, opts));
  storeDeriveCache(cache, result);
  return result;
}

function deriveFromRootInSession(
  filePath: string,
  opts: RootDeriveOpts,
): RootDeriveResult {
  const abs = resolve(filePath);
  const source = readFileSync(abs, "utf-8");
  const since = contractDiagCount();
  const proj = findProjectConfig(dirname(abs));
  const autoBind = opts.autoBind ?? contractConfig(proj?.config).autoBind;
  const loadModule = opts.loadModule ?? defaultLoadModule;
  const contractOpts = {
    loadModule,
    fromFile: abs,
    autoBind,
    ...(proj?.projectDir ? { projectDir: proj.projectDir } : {}),
  };
  const sidecarPath = sidecarPathOf(abs);
  const sidecarSrc =
    existsSync(sidecarPath) && !isNodeModulesPath(sidecarPath)
      ? readFileSync(sidecarPath, "utf-8")
      : "";

  const fnNames = topLevelFnNames(source);
  const roots: string[] = [];
  const plans: Array<{
    fnName: string;
    params: Array<{ name: string; constraint: NudoConstraint; src?: ConstraintSourceExpr }>;
  }> = [];

  if (fnNames.length > 0) {
    registerServiceContractFingerprints(source, contractOpts);
  }
  for (const fn of fnNames) {
    const eff = resolveServiceContract(source, fn, contractOpts);
    if (!eff || eff.source !== "handwritten") continue;
    roots.push(fn);
    const sources = sidecarSrc
      ? extractFnConstraintSources(sidecarSrc, fn)
      : { params: {} };
    const srcParams = functionParamNames(source, fn);
    const planParams = srcParams.map((pname) => {
      const hit = eff.params.find((p) => p.param === pname);
      if (hit) {
        const src = sources.params[pname];
        return {
          name: pname,
          constraint: hit.constraint,
          ...(src ? { src } : {}),
        };
      }
      return {
        name: pname,
        constraint: { __nudoConstraint: true, preds: [] } as NudoConstraint,
      };
    });
    plans.push({ fnName: fn, params: planParams });
  }

  if (plans.length === 0) {
    takeContractDiagsSince(since);
    return { roots: [], derived: [], hasRoot: false };
  }

  let modules: Record<string, import("@nudojs/core").AbsModuleExports>;
  try {
    const graph = evalAbsModuleGraph(source, abs, { loadModule });
    // 依赖解析失败（缺文件）≠ 软降级：不得带着空/缺 import 表继续推导
    // （与 mock 管道 BUG-017 fail-closed 同口径）。
    const missing = graph.issues.filter((i) => i.kind === "missing");
    if (missing.length > 0) {
      takeContractDiagsSince(since);
      return {
        roots,
        derived: [],
        hasRoot: true,
        graphError: `failed to resolve dependencies: ${missing.map((i) => i.reason).join("; ")}`,
      };
    }
    modules = graph.modules;
  } catch (e) {
    takeContractDiagsSince(since);
    return {
      roots,
      derived: [],
      hasRoot: true,
      graphError: `failed to resolve dependencies: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  const importLocals = importLocalMap(source, abs);
  const wanted =
    opts.fnNames && opts.fnNames.length > 0 ? new Set(opts.fnNames) : undefined;

  const derived: DerivedExport[] = [];

  // 推导会话覆盖**整个 root 文件**（不是一个 root 一个会话）：跨 root 合并
  // 需要在同一次会话里回溯各 root 的推导链（root 节点 id 全局唯一）。
  beginDerivationSession();
  try {
    const aggs: RootCalleeAgg[] = [];
    for (const plan of plans) {
      // BUG-041：溯源标签是**合并身份**（`sameLabelSet` / `mergeLabels` 用它判
      // 「是不是同一个 root」）⇒ 必须与 **cwd 无关**。旧实现用 cwd 相对路径
      // ⇒ 同一个 root 在不同 cwd 下得到两种拼写 ⇒ 并集分支 ⇒ 重复条目永久留存。
      // 新口径：**包根相对**（无 package.json 的临时目录 ⇒ basename），
      // 两者都与执行位置无关。
      const pkgRoot = packageRootOfFile(abs);
      const relRoot =
        pkgRoot !== undefined ? relative(pkgRoot, abs).split(sep).join("/") : basename(abs);
      const label = `${relRoot}:${plan.fnName}`;
      aggs.push(...deriveOneRoot(plan, source, abs, modules, importLocals, label));
    }
    // 跨 root 合并（Bug 524）：同一 (file, fn) 的多份证据合成**一条**派生行
    for (const row of projectCalleeAggs(aggs)) {
      if (wanted && !wanted.has(row.fn)) continue;
      derived.push(row);
    }
  } finally {
    endDerivationSession();
  }

  takeContractDiagsSince(since);
  return { roots, derived, hasRoot: true };
}

/**
 * 单个 root 对某个下游导出的原始调用证据（跨 root 合并的原料）。
 * 投影（组合式 / 展开式）在**合并之后**统一做——否则同一 (file, fn) 会被
 * 写成多段同名 export（侧车成非法 ESM：Duplicate export）。
 */
type RootCalleeAgg = {
  targetFile: string;
  targetExport: string;
  paramNames: string[];
  /** 每个调用点的实参（按位） */
  argAbs: Abs[][];
  /** 每个调用点的返回值 */
  resultAbs: Abs[];
  /** 贡献该证据的 root 标签（`<root>:<fn>`） */
  rootLabel: string;
};

/** projectParamSlot 的返回形态 */
type ParamSlot = NonNullable<ReturnType<typeof projectParamSlot>>;

/** 约束 → entry Abs（可比较用：leqAbs 需要锚在参数项上的 Abs） */
export type ConstraintEntry = { abs: Abs; constraint: NudoConstraint };

/**
 * 约束并集：可比较时取**最宽**者（x>5 ⊆ x>1 → 并集 = x>1）。
 * 不可比较（x>1 与 x<5 这类真析取）→ undefined——调用方按 not-projectable
 * 处理，**禁止**拿任一侧窄化另一侧（那会让契约在另一个 root 的调用点假红）。
 */
export function widestConstraint(entries: ConstraintEntry[]): ConstraintEntry | undefined {
  for (let i = 0; i < entries.length; i++) {
    let widest = true;
    for (let j = 0; j < entries.length; j++) {
      if (i === j) continue;
      if (!leqAbs(entries[j]!.abs, entries[i]!.abs).ok) {
        widest = false;
        break;
      }
    }
    if (widest) return entries[i];
  }
  return undefined;
}

/** projectParamSlot 的结果 → 派生参数位 */
function paramOf(name: string, slot: ParamSlot): DerivedParam {
  return {
    name,
    constraint: slot.constraint,
    dsl: slot.dsl,
    prelude: slot.prelude,
    imports: slot.imports,
    ...(slot.rootNodeId !== undefined ? { rootNodeId: slot.rootNodeId } : {}),
    ...(slot.shiftCount !== undefined ? { shiftCount: slot.shiftCount } : {}),
  };
}

/**
 * 跨 root 合并：同一 (file, fn) 的多份证据合成**一条**派生行。
 * 参数位取各 root 约束的**并集**（Abs join），返回位同理；并集恰好等于某个
 * root 的域时沿用该 root 的组合式投影（保持 `positive.shift(1)` 形态），
 * 否则退回展开式（formatConstraint）。
 */
function projectCalleeAggs(aggs: RootCalleeAgg[]): DerivedExport[] {
  const groups = new Map<string, RootCalleeAgg[]>();
  for (const a of aggs) {
    const key = `${a.targetFile}::${a.targetExport}`;
    const list = groups.get(key);
    if (list) list.push(a);
    else groups.set(key, [a]);
  }
  const out: DerivedExport[] = [];
  for (const group of groups.values()) {
    const row = projectCalleeGroup(group);
    if (row) out.push(row);
  }
  return out;
}

/** 贡献该合并行的 root 标签（排序 → 顺序无关） */
function labelsOf(group: RootCalleeAgg[]): string {
  return [...new Set(group.map((g) => g.rootLabel))].sort().join(", ");
}

/** 不可投影行（并集不可比较 / 无证据）：既有段原样保留 */
function underivableRow(
  first: RootCalleeAgg,
  paramNames: string[],
  derivedFrom: string,
): DerivedExport {
  return {
    file: first.targetFile,
    fn: first.targetExport,
    paramNames,
    params: [],
    derivedFrom,
    compositional: false,
    underivable: true,
  };
}

function projectCalleeGroup(group: RootCalleeAgg[]): DerivedExport | undefined {
  const first = group[0]!;
  const paramNames = first.paramNames;
  const width = Math.max(
    paramNames.length,
    ...group.flatMap((g) => g.argAbs.map((a) => a.length)),
    0,
  );

  // 逐 root 的逐位证据（[root][位][Abs]）与逐位投影
  const rootAbs: Abs[][][] = group.map((g) => {
    const per: Abs[][] = [];
    for (let i = 0; i < width; i++) {
      const list: Abs[] = [];
      for (const args of g.argAbs) {
        const a = args[i];
        if (a) list.push(a);
      }
      per.push(list);
    }
    return per;
  });
  const rootSlots: (ParamSlot | undefined)[][] = group.map((g, gi) =>
    rootAbs[gi]!.map((list, i) => projectParamSlot(list, paramNames[i] ?? `_${i}`)),
  );
  // 逐 root 的参数位：返回位的相对锚定需要**本 root** 的 rootNodeId
  const rootParams: DerivedParam[][] = group.map((g, gi) => {
    const ps: DerivedParam[] = [];
    for (let i = 0; i < width; i++) {
      const slot = rootSlots[gi]![i];
      if (!slot) continue;
      ps.push(paramOf(paramNames[i] ?? `_${i}`, slot));
    }
    return ps;
  });

  // ---- 参数位：跨 root 并集 ----
  const params: DerivedParam[] = [];
  let allCompositional = true;
  let sawEvidence = false;
  for (let i = 0; i < width; i++) {
    const name = paramNames[i] ?? `_${i}`;
    const present = rootSlots
      .map((s) => s[i])
      .filter((s): s is ParamSlot => s !== undefined);
    if (present.length === 0) {
      allCompositional = false;
      continue;
    }
    // 并集 = 各 root **约束**的最宽者（约束层的并：x>1 ∪ x>5 = x>1）。
    // 不能直接 join 实参 Abs：两个 root 的实参项不同（x+1 / x+5），
    // Abs join 会因项不可统一而 not-projectable（sum 只吃字面量成员）。
    const entries = present.map((s) => ({
      abs: constraintToEntryAbs(s.constraint, name),
      constraint: s.constraint,
    }));
    // 单 root：沿用本 root 的投影（与合并前形态一致）
    const union = group.length === 1 ? entries[0]! : widestConstraint(entries);
    if (!union) {
      // 真析取（不可比较）→ 整行不可投影：保留既有段，禁止窄化
      return underivableRow(first, paramNames, labelsOf(group));
    }
    const picked = present[entries.indexOf(union)]!;
    params.push(paramOf(name, picked));
    if (!picked.compositional) allCompositional = false;
    sawEvidence = true;
  }

  // ---- 返回位：跨 root 并集 ----
  const rootRetAbs: Abs[][] = group.map((g) =>
    g.resultAbs.filter((a) => a.conf === "exact" || a.conf === "path"),
  );
  const retSlots = group
    .map((g, gi) => projectReturnSlot(rootRetAbs[gi]!, rootParams[gi]!, paramNames))
    .filter((s): s is NonNullable<typeof s> => s !== undefined);
  let returns: DerivedExport["returns"];
  if (retSlots.length > 0) {
    const retEntries = retSlots.map((s) => ({
      abs: constraintToEntryAbs(s.constraint, "__nudo_self__"),
      constraint: s.constraint,
    }));
    const unionRet = group.length === 1 ? retEntries[0]! : widestConstraint(retEntries);
    if (!unionRet) {
      return underivableRow(first, paramNames, labelsOf(group));
    }
    const pickedRet = retSlots[retEntries.indexOf(unionRet)]!;
    const dsls = new Set(retSlots.map((s) => s.dsl));
    if (dsls.size === 1) {
      // 各 root 的返回关系一致 → 沿用（相对合并后的参数位仍成立）
      returns = {
        constraint: unionRet.constraint,
        dsl: pickedRet.dsl,
        prelude: pickedRet.prelude,
        imports: pickedRet.imports,
      };
      if (!pickedRet.compositional) allCompositional = false;
    } else {
      // 返回关系不一致 → 展开式（无相对锚）
      returns = {
        constraint: unionRet.constraint,
        dsl: formatConstraint(unionRet.constraint),
        prelude: [],
        imports: [],
      };
      allCompositional = false;
    }
    sawEvidence = true;
  }

  const derivedFrom = labelsOf(group);

  if (!sawEvidence) {
    return underivableRow(first, paramNames, derivedFrom);
  }

  return {
    file: first.targetFile,
    fn: first.targetExport,
    paramNames,
    params,
    ...(returns ? { returns } : {}),
    derivedFrom,
    compositional: allCompositional && params.length > 0,
  };
}

function deriveOneRoot(
  plan: {
    fnName: string;
    params: Array<{ name: string; constraint: NudoConstraint; src?: ConstraintSourceExpr }>;
  },
  source: string,
  file: string,
  modules: Record<string, import("@nudojs/core").AbsModuleExports>,
  importLocals: Map<string, { modulePath: string; exportName: string }>,
  label: string,
): RootCalleeAgg[] {
  const entryArgs: Abs[] = [];
  for (const p of plan.params) {
    const entry = constraintToEntryAbs(p.constraint, p.name);
    if (p.src) {
      tagDerivationRoot(entry, {
        expr: p.src.expr,
        ...(p.src.importFrom !== undefined ? { importFrom: p.src.importFrom } : {}),
        ...(p.src.importName !== undefined ? { importName: p.src.importName } : {}),
      });
    } else if (p.constraint.preds.length === 0 && !p.constraint.prim) {
      // 无约束占位：用 unknown，不打 root
    }
    entryArgs.push(entry);
  }

  const calls: AbsCallRecord[] = [];
  const bCalls: EvalCallRecord[] = [];
  const prevCall = setEvalCallCollector((r) => bCalls.push(r));
  try {
    // evaluator 优先（迁移件 3）：derivation 打点在共享代数层（arithmetic.add
    // noteDerivationAdd / joinAbs noteDerivationJoin），$add/$join 执行
    // 时自动打点——无需 transpile 插桩。类方法（.名）走类方法桥
    // （与 generalize 同轨：$new + $invoke），不再 fail-closed 跳过。
    {
      const run = runTranspiled(source, {
        mode: "analyze",
        modules,
        // 源级 `@nudo:skip`：被跳过函数/类的体不参与 root 推导（与 check 面
        // 同口径；声明值由 stub 提供，推导面不应再执行 skip 要绕开的体）。
        ...(source.includes("@nudo:skip") ? { skips: collectSkipReturns(source) } : {}),
      });
      if (plan.fnName.includes(".")) {
        const [clsName, methodName] = plan.fnName.split(".", 2);
        const clsAbs = run[clsName ?? ""];
        if (clsAbs && typeof clsAbs === "object" && "shape" in (clsAbs as object)) {
          // ctor 形参个数对推导不敏感：统一 any 占位（generalize 同口径精神）
          const inst = $new(clsAbs as Abs, []);
          $invoke(inst, methodName ?? "", entryArgs);
        }
      } else if (plan.fnName in run) {
        // plan.fnName 来自 topLevelFnNames（含私有声明）⇒ 分析面语义：
        // 同名 re-export / CJS 合并不得顶替本地私有函数。
        callTranspiledExportFull(run, plan.fnName, entryArgs, { preferLocal: true });
      }
      calls.push(
        ...bCalls.map((r) => ({
          fnName: r.fnName,
          args: r.args,
          result: r.result,
          callLoc: r.callLoc,
          threw: r.threw,
        })),
      );
    }
  } catch {
    return [];
  } finally {
    setEvalCallCollector(prevCall);
  }

  const byCallee = new Map<string, CallAgg>();
  for (const call of calls) {
    const imp = importLocals.get(call.fnName);
    let targetFile: string;
    let targetExport = call.fnName;
    if (imp) {
      targetFile = imp.modulePath;
      targetExport = imp.exportName;
    } else {
      targetFile = file;
    }
    if (isNodeModulesPath(targetFile)) continue;
    if (!existsSync(targetFile)) continue;
    const key = `${targetFile}::${targetExport}`;
    let agg = byCallee.get(key);
    if (!agg) {
      agg = { targetFile, targetExport, argAbs: [], resultAbs: [] };
      byCallee.set(key, agg);
    }
    agg.argAbs.push(call.args);
    agg.resultAbs.push(call.threw ? unknownAbs : call.result);
  }

  const out: RootCalleeAgg[] = [];
  for (const agg of byCallee.values()) {
    let targetSource: string;
    try {
      targetSource = readFileSync(agg.targetFile, "utf-8");
    } catch {
      continue;
    }
    const paramNames = functionParamNames(targetSource, agg.targetExport);
    if (paramNames.length === 0 && agg.argAbs.every((a) => a.length === 0)) continue;
    out.push({
      targetFile: agg.targetFile,
      targetExport: agg.targetExport,
      paramNames,
      argAbs: agg.argAbs,
      resultAbs: agg.resultAbs,
      rootLabel: label,
    });
  }
  return out;
}


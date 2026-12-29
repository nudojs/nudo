/**
 * `nudo contract` 的打印数据源（design-refine-derivation §11 第 0 步）：
 * 逐顶层函数展示有效契约分层——effectiveContract 命中（手写契约 / 侧车
 * 生成段）时 params/returns 用 formatConstraint 组合式显示；未命中走
 * implicit：优先 CaseResult.argAbs / FunctionAnalysis.combinedAbs（无损
 * Abs 源），展示用 formatShape（外延口径，不强求约束式、不带 conf）。
 *
 * autoBind 沿 package.json#nudo.contract（findProjectConfig → contractConfig）
 * 下传，可用 opts 覆盖（测试 / CLI 显式开关）；读盘用 defaultLoadModule
 * （与 check 的 refine 解析同一扩展名表）。
 *
 * B3 Phase B：`nudo.cache` / NUDO_CACHE_DIR 打开时，整文件 effectiveContract
 * 表（含 implicit 负缓存 null）落盘；二次冷启动跳过侧车 exec / 契约合并。
 * 缓存只服务打印/表面，不加速 evaluator 分析（design-persistent-cache §0）。
 *
 * 不变量（Invariants）：
 * - **形参表只有一个来源 = 声明形参表**（analyzer 的 formals）。effective 档
 *   的槽位与顺序取 formals（展示名与 `nudo check` 签名面同源）；契约里绑不
 *   上的参数另列一栏并显式标注（not a formal parameter），**不顶替形参名**
 *   ——否则同一函数在 `nudo contract` / `nudo check` 两面给出两套形参。
 * - **磁盘缓存是约束的无损投影**：约束不是纯 JSON 数据（`lazy` 槽是函数、
 *   字面量可能是 bigint / ±Infinity / NaN / -0），故落盘走自带编解码
 *   （字面量带类型标签；`lazy` 槽存节点表下标，读回**重建 thunk**）。
 *   ⇒ 冷跑与缓存命中跑**逐字相同**；编码/解码异常一律 fail-open
 *   （不入表 / 重算），绝不因序列化缺陷让整条命令崩溃。
 */

import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  contractParamNameSet,
  derefConstraint,
  formatConstraint,
  formatShape,
  formalParamSignatureNames,
  contractDiagCount,
  isIntFlag,
  localNamedExports,
  refineDiagCount,
  sidecarPathOf,
  takeContractDiagsSince,
  takeRefineDiagsSince,
  TYPEOF_NAMES,
  type Abs,
  type EffectiveContract,
  type EffectiveContractOpts,
  type FormalParam,
  type LiteralValue,
  type NudoConstraint,
  type NudoField,
  type NudoFnConstraint,
  type NudoKlassConstraint,
  type Pred,
  type PrimName,
  type Term,
  type TypeofName,
} from "@nudojs/core";
import { DIAG, exportedNameOfLocal } from "@nudojs/core/internal";
import { analyzeFileAsync } from "../analyzer.ts";
import { type CallRecord } from "../evaluator/call-record.ts";
import { defaultLoadModule, type LoadModule } from "../load-module.ts";
import { findProjectConfig, contractConfig } from "../evaluator/config.ts";
import { withBundlerConfigEnv } from "../bundler-config-context.ts";
import { DiskCache, contractCacheKey, openDiskCache } from "../disk-cache.ts";
import {
  currentServiceContractFingerprintSeq,
  ensureServiceContractFingerprints,
  resolveServiceContract,
  withServiceContractSession,
} from "../contract-session.ts";
import { collectLoadDepContents } from "../dep-contents.ts";
import { packagePublicSurfaceOf } from "../package-public.ts";
import {
  formatImplicitCallClauses,
  implicitCallClausesOf,
  type ImplicitClauseDisplay,
} from "./implicit-call-clauses.ts";
import { joinAbs } from "@nudojs/core";

/** loadModule 闭包依赖内容：contract 缓存键维度（含 ambient 侧车 / ESM import）。
 *  truncated → 禁用磁盘复用（未入键 dep 变更不会 miss）。 */
function collectDepContents(
  filePath: string,
  source: string,
  loadModule?: LoadModule,
): { depContents: Array<{ path: string; content: string | null }>; truncated: boolean } {
  return collectLoadDepContents(filePath, source, loadModule ?? defaultLoadModule);
}

export type ContractSurfaceEntry = {
  fn: string;
  /**
   * **导出名**（与 `fn` 不同时才在）——BUG-048：`export { shout as yell }` 的
   * 本地名是 `shout`、导出名是 `yell`，而 `--fn` 的名单口径是**导出名**
   * （DESIGN-003：契约身份恒为导出名；`--draft` / `--emit` 两面早已如此）。
   *
   * 打印面此前只比 `fn` ⇒ 真导出名 `yell` 被判「没命中」、`--fn shout` 反而
   * 命中（另两面结论相反）。候选表同样只取本地名 ⇒ 把非导出名标成
   * `available exports`，按提示改名继续失败。
   */
  identity?: string;
  /**
   * Export boundary:
   * - `local`: module-private helper;
   * - `export`: module named export not exposed by a package public entry;
   * - `public`: reachable from a package public entry declared by
   *   `package.json#nudo.contracts` / `exports.nudo`.
   */
  kind: "public" | "export" | "local";
  source: "handwritten" | "generated" | "implicit";
  params: Array<{ name: string; display: string }>;
  returns?: string;
  /**
   * Package public export without an explicit contract (sidecar /
   * `@nudo:contract`). Its implicit face intentionally does not aggregate
   * internal call-site evidence.
   */
  uncontracted?: true;
  /**
   * Correlated call-site clauses for implicit entries (`fn(p: v, …) => r`).
   * `params` / `returns` above remain the marginal union projection for JSON
   * compatibility; human surfaces render `clauses` to preserve per-call
   * argument/result correlation (including defaulted omitted args).
   */
  clauses?: ImplicitClauseDisplay[];
  /**
   * 侧车逃生标记（`{ skip: true }` / `{ opaque: true }` / `fn(..., { skip | opaque })`）：
   * 该函数体不参与转译求值（skip = 只跳过体；opaque = 整条声明替换）。
   * 打印面必须留痕——否则契约面把一个「已退出推断」的函数印成普通契约，
   * 与 check 面的 skip 签名分裂。仅标记条目带此字段（普通条目的行逐字不变）。
   */
  escape?: "skip" | "opaque";
  /**
   * 契约里**不在声明形参表**中的参数（Bug 559）：单列一栏并显式标注，
   * 不再顶替形参名（形参表只有一个来源 = 声明形参表，与 `nudo check`
   * 的签名面同口径）。
   */
  extraParams?: Array<{ name: string; display: string }>;
  /**
   * 合取**不可满足**的位（BUG-081）：`params` = 矛盾参数名，`returns` = 返回位
   * 也矛盾。`nudo check` 报 `nudo:contract-conflict` error，`nudo export` 拒绝
   * 出货 —— 契约面此前把它印成**有效契约**且 exit 0（三个一级动词结论相反）。
   * 契约面必须透出同一事实（行尾标记 + `--json` 同名字段 + 非零退出）。
   */
  conflict?: { params: string[]; returns?: boolean };
  /**
   * 合取**不可判定**的位（Bug 1141）：结构型组合算不出交集 —— 不是「不可满足」，
   * 但**另一侧**的义务没被执法 ⇒ 契约面不得静默（check 面是 warning）。
   */
  undecidable?: { params: string[]; returns?: boolean };
  /** P2.4 export-root deprecation flag (`.deprecated(reason?)`). */
  deprecation?: { readonly reason?: string };
};

/**
 * Bug 80：契约只读面必须看到的「契约装载 / 绑定失败」诊断。
 *
 * 过去 `contractSurface` / `draftContract` 把本次分析产生的 contract 诊断
 * 取走后**丢弃** ⇒ 坏侧车被印成 `[implicit]` / 按「无契约」起草，stderr 0
 * 字节、exit 0，而同树的 check / test / health / export 一律
 * `nudo:contract-load` + exit 1 ⇒ 契约面在说谎。现在把它透出给命令层，
 * 由契约面按同一裁决渲染（stderr / `--json` 字段 / 非零退出）。
 *
 * ⚠ 只携带「装载失败族」：`nudo:contract-conflict` 是契约的**数据内容**
 * （Bug 34 / §1.3：只读面只报 stderr、不改退出码），归 `reportContractMarks`
 * 单独处理，不进这里。
 */
export type ContractFaceDiagnostic = {
  code: string;
  severity: "error" | "warning" | "info";
  message: string;
};

/** 契约装载 / 绑定失败族（与 export 的 EXPORT_BLOCKING_CODES 同口径，排除 conflict）。 */
const CONTRACT_FACE_LOAD_CODES = new Set<string>([
  DIAG.contractLoad,
  DIAG.contractCycle,
  DIAG.contractParamMismatch,
]);

/**
 * 合并两个诊断来源（analyzer 结果 + contract side-channel 增量），去重后
 * 透出到 `out`。`contractSurface` / `draftContract` 共用同一口径。
 */
export function collectContractFaceDiagnostics(
  out: ContractFaceDiagnostic[],
  analysisDiagnostics: readonly { code?: string; severity: string; message: string }[],
  contractDiags: readonly { code: string; message: string }[],
): void {
  const seen = new Set<string>();
  const push = (
    code: string,
    severity: ContractFaceDiagnostic["severity"],
    message: string,
  ): void => {
    if (!CONTRACT_FACE_LOAD_CODES.has(code)) return;
    const key = `${code}|${message}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ code, severity, message });
  };
  for (const d of analysisDiagnostics) {
    if (d.code === undefined) continue;
    push(d.code, d.severity === "error" ? "error" : "warning", d.message);
  }
  for (const d of contractDiags) push(d.code, "error", d.message);
}

export type ContractSurfaceOpts = {
  /** 覆盖项目配置的 autoBind（默认 findProjectConfig → contractConfig） */
  autoBind?: boolean;
  /** 模块源码装载器（测试注入）；默认 defaultLoadModule 真实读盘 */
  loadModule?: LoadModule;
  /** 跨文件调用记录（--from 采集）：implicit 展示的实参域原料 */
  records?: CallRecord[];
  /** Default package static callsite fingerprint (cache key dimension). */
  packageCallsiteFingerprint?: string;
  /** 打开 buffer 覆盖磁盘源码（E5：agent/LSP 与 hover 同口径） */
  source?: string;
  /**
   * Bug 80：透出本次分析产生的契约装载诊断（命令层据此与 check/export 同裁决）。
   * 不传 ⇒ 保持旧的「取走清理」行为（LSP 长驻进程防跨命令/在途验证互窃）。
   */
  diagnostics?: ContractFaceDiagnostic[];
};

/** 契约参数不属于声明形参表时的显式标注（不顶替形参名） */
const NOT_FORMAL_MARK = "(not a formal parameter)";

/** 单条 contract 打印行（CLI runContract 与 LSP agent 面共用） */
export function formatContractSurfaceLine(e: ContractSurfaceEntry): string {
  const implicitClauses =
    e.source === "implicit" && e.clauses !== undefined && e.clauses.length > 0
      ? e.clauses
      : undefined;
  const params = `(${e.params.map((p) => `${p.name}: ${p.display}`).join(", ")})`;
  let line = implicitClauses
    ? `  ${e.fn}  [${e.source}]  ${formatImplicitCallClauses(e.fn, implicitClauses)}`
    : `  ${e.fn}  [${e.source}]  ${params}`;
  // 逃生标记紧跟形参表（与 core 的 `() => skip → R` 同读法）：
  // `f  [handwritten]  (x: any)  [skip] → number()`
  if (e.escape !== undefined) line += `  [${e.escape}]`;
  if (e.deprecation !== undefined) {
    line +=
      e.deprecation.reason !== undefined
        ? `  [deprecated: ${e.deprecation.reason}]`
        : "  [deprecated]";
  }
  if (implicitClauses === undefined && e.returns !== undefined) line += ` → ${e.returns}`;
  if (e.extraParams && e.extraParams.length > 0) {
    const extra = e.extraParams
      .map((p) => `${p.name}: ${p.display} ${NOT_FORMAL_MARK}`)
      .join(", ");
    line += `  | contract: ${extra}`;
  }
  if (e.kind === "local") line += "  (local)";
  else if (e.kind === "public") {
    line += e.uncontracted === true ? "  (public, uncontracted)" : "  (public)";
  }
  // BUG-081：无解 / 不可判定的合取必须在**人读面**上有痕迹（此前只在 check
  // 面报，契约面印成有效契约 ⇒ 同一事实两个结论）。
  if (e.conflict !== undefined) {
    line += `  [unsatisfiable: ${markedSlotNames(e.conflict)}]`;
  }
  if (e.undecidable !== undefined) {
    line += `  [conjunction not computable: ${markedSlotNames(e.undecidable)}]`;
  }
  return line;
}

/** 冲突 / 不可判定标记涉及的位名（返回位写作 `return`） */
function markedSlotNames(mark: { params: string[]; returns?: boolean }): string {
  return mark.returns === true ? [...mark.params, "return"].join(", ") : mark.params.join(", ");
}

/** Abs → implicit 展示串（外延口径，不带 conf） */
function absToImplicitDisplay(a: Abs): string {
  try {
    return formatShape(a);
  } catch {
    return "unknown";
  }
}

// ---------------------------------------------------------------------------
// 契约面打印：以**声明形参表**为骨架（Bug 559）
//
// 旧实现直接渲染**契约里的参数**（effectiveContract.params）⇒ 契约参数名
// 冒充函数形参名（`fn({ zzz: … })` 印成 `(zzz: …)`），而 `nudo check` 的签名面
// 印的是函数真实形参（`(x: any)`）⇒ 同一函数两套形参（跨 verb 自相矛盾）。
//
// ⇒ 骨架取**声明形参表**（analyzer 的 formals；展示名与 `nudo check` 签名面
// 同源：formalParamSignatureNames）；契约里绑不上的参数单列一栏并显式标注
// 「not a formal parameter」——不再顶替形参名。
// ---------------------------------------------------------------------------

/** 形参槽位：展示名 + 该槽位可绑定的契约参数名 */
type FormalSlot = {
  /** 槽位展示名（解构形参渲染 `{ a, b }`，与 check 签名面同口径） */
  name: string;
  /** 该槽位可绑定的契约参数名（id/default=名字；rest=名字+显示名；解构=绑定名/嵌套路径） */
  bindable: string[];
};

/** 单个形参可绑定的契约参数名（与 core 的 contractParamNameSet 同口径） */
function formalBindableNames(f: FormalParam): string[] {
  switch (f.kind) {
    case "id":
    case "default":
      return [f.name];
    case "rest":
      return [f.name, f.display];
    case "pattern":
      return [f.placeholder, "_", ...f.bound, ...f.nestedPaths];
  }
}

/** 声明形参表 → 槽位（无 formals 信息时退回 paramNames） */
function formalSlotsOf(fn: {
  paramNames: string[];
  formals?: FormalParam[];
}): FormalSlot[] {
  if (fn.formals && fn.formals.length > 0) {
    const names = formalParamSignatureNames(fn.formals);
    return fn.formals.map((f, i) => ({
      name: names[i] ?? `_p${f.index}`,
      bindable: formalBindableNames(f),
    }));
  }
  return fn.paramNames.map((name) => ({ name, bindable: [name] }));
}

/**
 * effective 档的打印条目：形参表为骨架 + 契约参数另列。
 * 契约参数名对不上形参表时**不顶替**形参名（显式标注、另列一栏）。
 */
function effectiveEntry(
  fn: { name: string; paramNames: string[]; formals?: FormalParam[] },
  eff: EffectiveContract,
  kind: "public" | "export" | "local",
  identity?: string,
): ContractSurfaceEntry {
  const slots = formalSlotsOf(fn);
  const bindable = contractParamNameSet(fn.formals ?? []);
  const conflictNames = new Set(eff.conflict?.params ?? []);
  const displays: string[][] = slots.map(() => []);
  const extraParams: Array<{ name: string; display: string }> = [];
  for (const p of eff.params) {
    const idx = slots.findIndex((s) => s.bindable.includes(p.param));
    if (idx >= 0) {
      displays[idx]!.push(formatConstraint(p.constraint));
    } else if (bindable.has(p.param) || conflictNames.has(p.param)) {
      // 绑得上但无槽位 / 冲突参数（check 面另报 conflict）⇒ 不另列
      continue;
    } else {
      extraParams.push({ name: p.param, display: formatConstraint(p.constraint) });
    }
  }
  return {
    fn: fn.name,
    ...(identity !== undefined ? { identity } : {}),
    kind,
    source: eff.source,
    params: slots.map((s, i) => ({
      name: s.name,
      // 形参未被契约约束 ⇒ 无契约义务（与 check 签名面「未约束 = any」同口径）
      display: displays[i]!.length > 0 ? [...new Set(displays[i]!)].join(" | ") : "any",
    })),
    returns: eff.returns ? formatConstraint(eff.returns.constraint) : undefined,
    ...(eff.escape !== undefined ? { escape: eff.escape.kind } : {}),
    ...(extraParams.length > 0 ? { extraParams } : {}),
    // BUG-081：无解 / 不可判定的合取随条目透出（信息本就在 eff 上，只是此前
    // 在打印边界被丢掉）。
    ...(eff.conflict !== undefined ? { conflict: eff.conflict } : {}),
    ...(eff.undecidable !== undefined ? { undecidable: eff.undecidable } : {}),
    ...(eff.deprecation !== undefined ? { deprecation: eff.deprecation } : {}),
  };
}

// ---------------------------------------------------------------------------
// 约束 ↔ 缓存 JSON 的**无损**编解码（Bug 529 / 534）
//
// 约束不是纯 JSON 数据，两处 JSON 直转都会丢信息：
// - `lazy` 槽是**函数**（thunk）——`JSON.stringify` 遇函数值属性**静默省略**
//   ⇒ 递归约束退化成「无字段的 optional 槽」（读回 any().optional()）：
//   冷跑与热跑输出不同，且热跑比门禁面更宽松（跨产物面自相矛盾）。
// - `preds` 里的字面量含 bigint——`JSON.stringify` 直接抛
//   ⇒ 整条 `nudo contract` 崩溃（裸 Do not know how to serialize a BigInt）。
//
// ⇒ 自带结构化编码：字面量带类型标签（bigint / ±Infinity / NaN / -0 /
// undefined 皆可还原）；`lazy` 槽按 **thunk 身份** 记进节点表，读回时
// **重建 thunk**（闭包指向重建后的节点）⇒ 递归语义与冷跑逐字一致。
// ---------------------------------------------------------------------------

/** 字面量编码：JSON 无 bigint / ±Infinity / NaN / -0 / undefined ⇒ 带类型标签 */
type EncodedLiteral =
  | { t: "str"; v: string }
  | { t: "num"; v: number }
  | { t: "numNegZero" }
  | { t: "numNaN" }
  | { t: "numInf"; v: 1 | -1 }
  | { t: "bool"; v: boolean }
  | { t: "bigint"; v: string }
  | { t: "null" }
  | { t: "undefined" };

type EncodedTerm =
  | { op: "lit"; value: EncodedLiteral }
  | { op: "var"; id: string }
  | { op: "app"; fn: string; args: EncodedTerm[] };

type EncodedPred =
  | { op: "true" }
  | { op: "false" }
  | { op: "eq" | "ne" | "lt" | "le" | "gt" | "ge"; a: EncodedTerm; b: EncodedTerm }
  | { op: "and" | "or"; args: EncodedPred[] }
  | { op: "not"; arg: EncodedPred }
  | { op: "typeof"; t: EncodedTerm; type: string }
  | { op: "startsWith"; t: EncodedTerm; prefix: string }
  | { op: "endsWith"; t: EncodedTerm; suffix: string }
  | { op: "assumeFinite"; t: EncodedTerm };

/** 约束节点编码：lazy 槽 = 节点表下标（自引用靠下标回指成环） */
type EncodedFnConstraint = {
  params: Record<string, EncodedConstraint>;
  returns?: EncodedConstraint;
  throws?: EncodedConstraint;
  overloads?: EncodedFnConstraint[];
};

type EncodedKlassConstraint = {
  name: string;
  instance: EncodedConstraint;
  ctor: EncodedFnConstraint;
  statics?: Record<string, EncodedConstraint>;
  extends?: EncodedKlassConstraint;
  ctorInherited?: boolean;
};

type EncodedConstraint = {
  __nudoConstraint: true;
  prim?: string;
  preds?: EncodedPred[];
  fields?: Record<string, { constraint: EncodedConstraint; optional?: boolean; readonly?: boolean }>;
  index?: { key: EncodedConstraint; value: EncodedConstraint };
  readonly?: boolean;
  element?: EncodedConstraint;
  int?: boolean;
  isOptional?: boolean;
  members?: EncodedConstraint[];
  fn?: EncodedFnConstraint;
  tuple?: {
    elements: EncodedConstraint[];
    rest?: EncodedConstraint;
    holes?: number[];
  };
  brand?: { name: string; shape: EncodedConstraint };
  eff?: { kind: "promise" | "generator"; inner: EncodedConstraint };
  klass?: EncodedKlassConstraint;
  /** `bind(name, ...)` wrapper (stripBinder removes it on resolution). */
  binder?: string;
  /** `ref(name).at(path)?` reference into the same constraint tree. */
  ref?: { name: string; path?: string[] };
  /** Export-root deprecation metadata (`deprecated(reason?)`). */
  deprecation?: { reason?: string };
  /** Dependent comparison relation anchored on the current slot term. */
  relational?: { rel: "gt" | "ge" | "lt" | "le"; term: EncodedTerm };
  /** lazy 槽 → 节点表下标（thunk 身份去重后的展开节点） */
  lazy?: number;
};

/** 编码期共享状态：thunk 身份 → 节点表下标（同一 thunk 恒同一展开） */
type ConstraintCodec = {
  nodes: EncodedConstraint[];
  thunkIndex: Map<object, number>;
};

function encodeLiteral(v: LiteralValue): EncodedLiteral {
  if (v === null) return { t: "null" };
  if (v === undefined) return { t: "undefined" };
  switch (typeof v) {
    case "string":
      return { t: "str", v };
    case "boolean":
      return { t: "bool", v };
    case "bigint":
      return { t: "bigint", v: v.toString() };
    case "number":
      if (Number.isNaN(v)) return { t: "numNaN" };
      if (v === Infinity) return { t: "numInf", v: 1 };
      if (v === -Infinity) return { t: "numInf", v: -1 };
      if (Object.is(v, -0)) return { t: "numNegZero" };
      return { t: "num", v };
    default:
      throw new Error(`nudo: unsupported literal value type (${typeof v})`);
  }
}

function decodeLiteral(l: EncodedLiteral): LiteralValue {
  switch (l.t) {
    case "str":
      return l.v;
    case "num":
      return l.v;
    case "numNegZero":
      return -0;
    case "numNaN":
      return Number.NaN;
    case "numInf":
      return l.v === 1 ? Infinity : -Infinity;
    case "bool":
      return l.v;
    case "bigint":
      return BigInt(l.v);
    case "null":
      return null;
    case "undefined":
      return undefined;
  }
}

function encodeTerm(t: Term): EncodedTerm {
  switch (t.op) {
    case "lit":
      return { op: "lit", value: encodeLiteral(t.value) };
    case "var":
      return { op: "var", id: t.id };
    case "app":
      return { op: "app", fn: t.fn, args: t.args.map(encodeTerm) };
  }
}

function decodeTerm(t: EncodedTerm): Term {
  switch (t.op) {
    case "lit":
      return { op: "lit", value: decodeLiteral(t.value) };
    case "var":
      return { op: "var", id: t.id };
    case "app":
      return { op: "app", fn: t.fn, args: t.args.map(decodeTerm) };
  }
}

function encodePred(p: Pred): EncodedPred {
  switch (p.op) {
    case "true":
    case "false":
      return { op: p.op };
    case "eq":
    case "ne":
    case "lt":
    case "le":
    case "gt":
    case "ge":
      return { op: p.op, a: encodeTerm(p.a), b: encodeTerm(p.b) };
    case "and":
    case "or":
      return { op: p.op, args: p.args.map(encodePred) };
    case "not":
      return { op: "not", arg: encodePred(p.arg) };
    case "typeof":
      return { op: "typeof", t: encodeTerm(p.t), type: p.type };
    case "startsWith":
      return { op: "startsWith", t: encodeTerm(p.t), prefix: p.prefix };
    case "endsWith":
      return { op: "endsWith", t: encodeTerm(p.t), suffix: p.suffix };
    case "assumeFinite":
      return { op: "assumeFinite", t: encodeTerm(p.t) };
  }
}

function decodePred(p: EncodedPred): Pred {
  switch (p.op) {
    case "true":
    case "false":
      return { op: p.op };
    case "eq":
    case "ne":
    case "lt":
    case "le":
    case "gt":
    case "ge":
      return { op: p.op, a: decodeTerm(p.a), b: decodeTerm(p.b) };
    case "and":
    case "or":
      return { op: p.op, args: p.args.map(decodePred) };
    case "not":
      return { op: "not", arg: decodePred(p.arg) };
    case "typeof": {
      const name = p.type as TypeofName;
      if (!TYPEOF_NAMES.includes(name)) {
        throw new Error(`nudo: corrupted contract cache (unknown typeof name '${p.type}')`);
      }
      return { op: "typeof", t: decodeTerm(p.t), type: name };
    }
    case "startsWith":
      if (typeof p.prefix !== "string") {
        throw new Error("nudo: corrupted contract cache (startsWith prefix must be a string)");
      }
      return { op: "startsWith", t: decodeTerm(p.t), prefix: p.prefix };
    case "endsWith":
      if (typeof p.suffix !== "string") {
        throw new Error("nudo: corrupted contract cache (endsWith suffix must be a string)");
      }
      return { op: "endsWith", t: decodeTerm(p.t), suffix: p.suffix };
    case "assumeFinite":
      return { op: "assumeFinite", t: decodeTerm(p.t) };
  }
}

/** lazy 槽 → 节点表下标：按 thunk 身份去重（自引用 ⇒ 同一下标，天然成环） */
function encodeLazySlot(c: NudoConstraint, codec: ConstraintCodec): number {
  const thunk = c.lazy as object;
  const seen = codec.thunkIndex.get(thunk);
  if (seen !== undefined) return seen;
  const idx = codec.nodes.length;
  codec.nodes.push({ __nudoConstraint: true }); // 占位：先占下标再展开（自引用安全）
  codec.thunkIndex.set(thunk, idx);
  codec.nodes[idx] = encodeConstraint(derefConstraint(c), codec);
  return idx;
}

function encodeFnConstraint(
  fn: NudoFnConstraint,
  codec: ConstraintCodec,
): EncodedFnConstraint {
  // 形参表无原型：__proto__ 键不落原型 setter
  const params: Record<string, EncodedConstraint> = Object.create(null);
  for (const [k, v] of Object.entries(fn.params)) params[k] = encodeConstraint(v, codec);
  return {
    params,
    ...(fn.returns !== undefined ? { returns: encodeConstraint(fn.returns, codec) } : {}),
    ...(fn.throws !== undefined ? { throws: encodeConstraint(fn.throws, codec) } : {}),
    ...(fn.overloads !== undefined && fn.overloads.length > 0
      ? { overloads: fn.overloads.map((arm) => encodeFnConstraint(arm, codec)) }
      : {}),
  };
}

function fillFnConstraint(
  src: EncodedFnConstraint,
  built: NudoConstraint[],
  nodeBase: number,
): NudoFnConstraint {
  // 形参表无原型：__proto__ 键不落原型 setter
  const params: Record<string, NudoConstraint> = Object.create(null);
  for (const [k, v] of Object.entries(src.params)) {
    const nested: MutableConstraint = { __nudoConstraint: true, preds: [] };
    fillConstraint(nested, v, built, nodeBase);
    params[k] = nested;
  }
  const fnSlot: NudoFnConstraint = { params };
  if (src.returns !== undefined) {
    const nested: MutableConstraint = { __nudoConstraint: true, preds: [] };
    fillConstraint(nested, src.returns, built, nodeBase);
    fnSlot.returns = nested;
  }
  if (src.throws !== undefined) {
    const nested: MutableConstraint = { __nudoConstraint: true, preds: [] };
    fillConstraint(nested, src.throws, built, nodeBase);
    fnSlot.throws = nested;
  }
  if (src.overloads !== undefined && src.overloads.length > 0) {
    fnSlot.overloads = src.overloads.map((arm) => fillFnConstraint(arm, built, nodeBase));
  }
  return fnSlot;
}

export function encodeConstraint(c: NudoConstraint, codec: ConstraintCodec): EncodedConstraint {
  const out: EncodedConstraint = { __nudoConstraint: true };
  if (c.prim !== undefined) out.prim = c.prim;
  if (c.preds.length > 0) out.preds = c.preds.map(encodePred);
  if (c.fields) {
    // 字段表无原型：__proto__ 键不落原型 setter
    const fields: Record<
      string,
      { constraint: EncodedConstraint; optional?: boolean; readonly?: boolean }
    > = Object.create(null);
    for (const [k, f] of Object.entries(c.fields)) {
      fields[k] = {
        constraint: encodeConstraint(f.constraint, codec),
        ...(f.optional ? { optional: true } : {}),
        ...(f.readonly ? { readonly: true } : {}),
      };
    }
    out.fields = fields;
  }
  if (c.index) {
    out.index = {
      key: encodeConstraint(c.index.key, codec),
      value: encodeConstraint(c.index.value, codec),
    };
  }
  if (c.readonly === true) out.readonly = true;
  if (c.element !== undefined) out.element = encodeConstraint(c.element, codec);
  if (isIntFlag(c)) out.int = true;
  if (c.isOptional) out.isOptional = true;
  if (c.members) out.members = c.members.map((m) => encodeConstraint(m, codec));
  if (c.fn) {
    out.fn = encodeFnConstraint(c.fn, codec);
  }
  if (c.tuple) {
    out.tuple = {
      elements: c.tuple.elements.map((el) => encodeConstraint(el, codec)),
      ...(c.tuple.rest !== undefined ? { rest: encodeConstraint(c.tuple.rest, codec) } : {}),
      ...(c.tuple.holes !== undefined ? { holes: [...c.tuple.holes] } : {}),
    };
  }
  if (c.brand) {
    out.brand = {
      name: c.brand.name,
      shape: encodeConstraint(c.brand.shape, codec),
    };
  }
  if (c.eff) {
    out.eff = {
      kind: c.eff.kind,
      inner: encodeConstraint(c.eff.inner, codec),
    };
  }
  if (c.klass) {
    out.klass = {
      name: c.klass.name,
      instance: encodeConstraint(c.klass.instance, codec),
      ctor: encodeFnConstraint(c.klass.ctor, codec),
      ...(c.klass.statics !== undefined
        ? {
            statics: Object.fromEntries(
              Object.entries(c.klass.statics).map(([name, constraint]) => [
                name,
                encodeConstraint(constraint, codec),
              ]),
            ),
          }
        : {}),
      ...(c.klass.extends !== undefined
        ? { extends: encodeKlassCache(c.klass.extends, codec) }
        : {}),
      ...(c.klass.ctorInherited === true ? { ctorInherited: true } : {}),
    };
  }
  if (c.binder !== undefined) out.binder = c.binder;
  if (c.ref) {
    out.ref = {
      name: c.ref.name,
      ...(c.ref.path !== undefined ? { path: [...c.ref.path] } : {}),
    };
  }
  if (c.deprecation) {
    out.deprecation = {
      ...(c.deprecation.reason !== undefined ? { reason: c.deprecation.reason } : {}),
    };
  }
  if (c.relational) {
    out.relational = {
      rel: c.relational.rel,
      term: encodeTerm(c.relational.term),
    };
  }
  if (c.lazy) out.lazy = encodeLazySlot(c, codec);
  return out;
}

/** 可写目标（编解码就地填充；NudoConstraint 的 readonly 在此局部放开） */
type MutableConstraint = { -readonly [K in keyof NudoConstraint]: NudoConstraint[K] };

/** 解码 `klass` 槽（P2.14：`extends` 递归还原基类 klass）。 */
function fillKlassConstraint(
  src: EncodedKlassConstraint,
  built: NudoConstraint[],
  nodeBase: number,
): NudoKlassConstraint {
  const instance: MutableConstraint = { __nudoConstraint: true, preds: [] };
  fillConstraint(instance, src.instance, built, nodeBase);
  const ctor = fillFnConstraint(src.ctor, built, nodeBase);
  const statics: Record<string, NudoConstraint> = Object.create(null);
  for (const [name, stat] of Object.entries(src.statics ?? {})) {
    const nested: MutableConstraint = { __nudoConstraint: true, preds: [] };
    fillConstraint(nested, stat, built, nodeBase);
    statics[name] = nested;
  }
  return {
    name: src.name,
    instance,
    ctor,
    ...(Object.keys(statics).length > 0 ? { statics } : {}),
    ...(src.extends !== undefined
      ? { extends: fillKlassConstraint(src.extends, built, nodeBase) }
      : {}),
    ...(src.ctorInherited === true ? { ctorInherited: true } : {}),
  };
}

/**
 * 就地填充一个约束节点：`lazy` 槽按节点表下标**重建 thunk**
 * （闭包指向重建后的节点对象）⇒ 读回后 derefConstraint 的展开结果
 * 与冷跑同构（递归层数由消费端的 depth 预算控制）。
 */
function fillConstraint(
  dst: MutableConstraint,
  src: EncodedConstraint,
  built: NudoConstraint[],
  nodeBase: number,
): void {
  if (src.prim !== undefined) dst.prim = src.prim as PrimName;
  dst.preds = (src.preds ?? []).map(decodePred);
  if (src.fields) {
    // 字段表无原型：__proto__ 键不落原型 setter
    const fields: Record<string, NudoField> = Object.create(null);
    for (const [k, f] of Object.entries(src.fields)) {
      const nested: MutableConstraint = { __nudoConstraint: true, preds: [] };
      fillConstraint(nested, f.constraint, built, nodeBase);
      fields[k] = {
        constraint: nested,
        ...(f.optional ? { optional: true } : {}),
        ...(f.readonly ? { readonly: true } : {}),
      };
    }
    dst.fields = fields;
  }
  if (src.index !== undefined) {
    const key: MutableConstraint = { __nudoConstraint: true, preds: [] };
    fillConstraint(key, src.index.key, built, nodeBase);
    const value: MutableConstraint = { __nudoConstraint: true, preds: [] };
    fillConstraint(value, src.index.value, built, nodeBase);
    dst.index = { key, value };
  }
  if (src.readonly === true) dst.readonly = true;
  if (src.element !== undefined) {
    const nested: MutableConstraint = { __nudoConstraint: true, preds: [] };
    fillConstraint(nested, src.element, built, nodeBase);
    dst.element = nested;
  }
  if (src.int) dst.int = true;
  if (src.isOptional) dst.isOptional = true;
  if (src.members) {
    dst.members = src.members.map((m) => {
      const nested: MutableConstraint = { __nudoConstraint: true, preds: [] };
      fillConstraint(nested, m, built, nodeBase);
      return nested;
    });
  }
  if (src.fn) {
    dst.fn = fillFnConstraint(src.fn, built, nodeBase);
  }
  if (src.tuple !== undefined) {
    const elements = src.tuple.elements.map((el) => {
      const nested: MutableConstraint = { __nudoConstraint: true, preds: [] };
      fillConstraint(nested, el, built, nodeBase);
      return nested as NudoConstraint;
    });
    let rest: NudoConstraint | undefined;
    if (src.tuple.rest !== undefined) {
      const nested: MutableConstraint = { __nudoConstraint: true, preds: [] };
      fillConstraint(nested, src.tuple.rest, built, nodeBase);
      rest = nested;
    }
    dst.tuple = {
      elements,
      ...(rest !== undefined ? { rest } : {}),
      ...(src.tuple.holes !== undefined ? { holes: [...src.tuple.holes] } : {}),
    };
  }
  if (src.brand !== undefined) {
    const shape: MutableConstraint = { __nudoConstraint: true, preds: [] };
    fillConstraint(shape, src.brand.shape, built, nodeBase);
    dst.brand = { name: src.brand.name, shape };
  }
  if (src.eff !== undefined) {
    const inner: MutableConstraint = { __nudoConstraint: true, preds: [] };
    fillConstraint(inner, src.eff.inner, built, nodeBase);
    dst.eff = { kind: src.eff.kind, inner };
  }
  if (src.klass !== undefined) {
    dst.klass = fillKlassConstraint(src.klass, built, nodeBase);
  }
  if (src.binder !== undefined) dst.binder = src.binder;
  if (src.ref !== undefined) {
    dst.ref = {
      name: src.ref.name,
      ...(src.ref.path !== undefined ? { path: [...src.ref.path] } : {}),
    };
  }
  if (src.deprecation !== undefined) {
    dst.deprecation = {
      ...(src.deprecation.reason !== undefined ? { reason: src.deprecation.reason } : {}),
    };
  }
  if (src.relational !== undefined) {
    dst.relational = {
      rel: src.relational.rel,
      term: decodeTerm(src.relational.term),
    };
  }
  if (src.lazy !== undefined) {
    const target = built[src.lazy + nodeBase];
    if (!target) {
      throw new Error(`nudo: corrupted contract cache (lazy node ${src.lazy} out of range)`);
    }
    dst.lazy = () => target;
  }
}

/**
 * 编码结果 → 约束：root 为槽 0，节点表第 j 项落在槽 j+1
 * （lazy 槽的下标按同一偏移换算）。
 */
export function decodeConstraint(root: EncodedConstraint, nodes: EncodedConstraint[]): NudoConstraint {
  const built: NudoConstraint[] = [];
  for (let i = 0; i <= nodes.length; i++) {
    built.push({ __nudoConstraint: true, preds: [] });
  }
  for (let j = 0; j < nodes.length; j++) {
    fillConstraint(built[j + 1] as MutableConstraint, nodes[j]!, built, 1);
  }
  fillConstraint(built[0] as MutableConstraint, root, built, 1);
  return built[0]!;
}

type CachedEffectiveContract = {
  fnName: string;
  params: Array<{ param: string; constraint: EncodedConstraint }>;
  returns?: { constraint: EncodedConstraint };
  source: "handwritten" | "generated" | "implicit";
  conflict?: { params: string[]; returns?: boolean };
  /**
   * 合取**不可判定**（能力边界，非语义不可满足）——Bug 1141：结构型合取
   * 不得静默丢掉另一侧的字段义务；合不了的形态组合按 Bug 340 口径不判
   * conflict，但必须显式留痕（core 的 check 面据此发 warning 诊断）。
   * 形状与 conflict 同款，便于缓存面无损透传。
   */
  undecidable?: { params: string[]; returns?: boolean };
  /**
   * 侧车逃生标记（`EffectiveContract.escape`）：`kind` 直存，`returns` 位按
   * 约束编码无损还原。缺了它热缓存会把标记条目读回成普通契约 ⇒ 冷 / 热跑
   * 的打印面分裂（冷跑印 `[skip]`、热跑不印）。
   */
  escape?: { kind: "skip" | "opaque"; returns?: { constraint: EncodedConstraint } };
  /** Sidecar overload arms (declaration order); canonical params/returns remain union face. */
  overloads?: EncodedFnConstraint[];
  /** Cross-slot binders (`bind(...)` table), including implicit class-instance `This`. */
  binders?: Record<string, EncodedConstraint>;
  /** Export-root deprecation metadata (`EffectiveContract.deprecation`). */
  deprecation?: { reason?: string };
  /** P2.13 class value contract (`EffectiveContract.klass`). */
  klass?: EncodedKlassConstraint;
};

/**
 * 缓存表格式版本：编码规则变更 ⇒ 旧表整层 miss（不得当命中读）
 *
 * v3（族 48 · 2026-10-23）：bigint 字面量契约的 `litC(bigint)` 补上了
 * `prim: "bigint"` ⇒ 约束编码（类型义务 + 字面量项）变了 ⇒ 旧表必须整层 miss。
 *
 * v4（2026-12-10）：字段名 `__proto__` 此前落原型 setter 而丢失 ⇒ 编码输出
 * 可能缺键；旧表不得当命中读（否则修复对已缓存文件不可见）。
 *
 * v5（2026-12-13）：行里新增 `escape`（侧车逃生标记）；旧表没有该字段，
 * 命中会把标记条目读回成普通契约 ⇒ 整层 miss。
 *
 * v6（2026-12-21 · P1）：约束编码新增 `tuple` / `brand` / `eff` 三shape槽
 * （P1 契约首片）；旧表缺这些字段 ⇒ 命中会读回成缺义务的普通约束 ⇒ 整层 miss。
 *
 * v7（2026-12-21 · P1.2.1）：约束编码新增 `index`（record）与 `readonly`
 * 字段修饰/节点标志 ⇒ 旧表必须整层 miss。
 *
 * v8（2026-12-21 · P1.2.2）：约束/有效契约编码新增 fn `overloads` 重载臂
 * 与可选/剩余形参派生布局 ⇒ 旧表必须整层 miss。
 *
 * v9（2026-12-21 · P1.2.4）：约束编码补齐 `binder` / `ref` / `relational`
 * 槽且有效契约编码新增 `binders`（含实例方法隐式 `This`）⇒ 旧表命中会
 * 静默丢 bind/ref 变 any ⇒ 整层 miss。
 *
 * v10（2026-12-21 · P2.4）：约束/有效契约编码新增导出级 `deprecation`
 * （`.deprecated(reason?)`）⇒ 旧表命中会静默丢 `@deprecated` 元数据 ⇒ 整层 miss。
 *
 * v11（2026-12-22 · P2.7）：escape marker `{ skip/opaque, deprecated }` 也
 * 进入 `EffectiveContract.deprecation` ⇒ v10 旧表会丢标记条目的弃用元数据 ⇒ 整层 miss。
 *
 * v12（2026-12-22 · P2.13）：约束/有效契约编码新增 `klass`（类值/构造器契约）
 * ⇒ 旧表命中会静默丢类契约（退化成 implicit/any）⇒ 整层 miss。
 *
 * v13（2026-12-22 · P1.2.7）：readonly 数组/tuple 语义生效（`arr`/`tuple` 形状的
 * `readonly` 标记进入 Abs 语义）⇒ 旧表整层 miss。
 *
 * v14（2026-12-22 · P1.2.8）：Pred 新增 `startsWith`/`endsWith` ⇒ 旧表整层 miss。
 *
 * v15（2026-12-22 · P2.14）：`klass` 新增 `extends` / `ctorInherited`（单继承）
 * ⇒ 旧表整层 miss。
 */
const IFACE_TABLE_VERSION = 15;

/** null = implicit 负缓存 */
type ContractTableJson = {
  v?: number;
  fns: Record<string, CachedEffectiveContract | null>;
  /** lazy thunk 展开表：下标 → 约束节点（lazy 槽按下标回指） */
  nodes?: EncodedConstraint[];
};

function encodeKlassCache(
  k: NudoKlassConstraint,
  codec: ConstraintCodec,
): EncodedKlassConstraint {
  return {
    name: k.name,
    instance: encodeConstraint(k.instance, codec),
    ctor: encodeFnConstraint(k.ctor, codec),
    ...(k.statics !== undefined
      ? {
          statics: Object.fromEntries(
            Object.entries(k.statics).map(([name, c]) => [name, encodeConstraint(c, codec)]),
          ),
        }
      : {}),
    ...(k.extends !== undefined ? { extends: encodeKlassCache(k.extends, codec) } : {}),
    ...(k.ctorInherited === true ? { ctorInherited: true } : {}),
  };
}

function decodeKlassCache(
  src: EncodedKlassConstraint,
  nodes: EncodedConstraint[],
): NudoKlassConstraint {
  const instance = decodeConstraint(src.instance, nodes);
  const ctorConstraint = decodeConstraint(
    { __nudoConstraint: true, preds: [], fn: src.ctor },
    nodes,
  );
  const ctor = ctorConstraint.fn;
  if (ctor === undefined) {
    throw new Error("nudo: corrupted contract cache (klass ctor missing)");
  }
  const statics =
    src.statics !== undefined
      ? Object.fromEntries(
          Object.entries(src.statics).map(([name, c]) => [name, decodeConstraint(c, nodes)]),
        )
      : undefined;
  return {
    name: src.name,
    instance,
    ctor,
    ...(statics !== undefined ? { statics } : {}),
    ...(src.extends !== undefined ? { extends: decodeKlassCache(src.extends, nodes) } : {}),
    ...(src.ctorInherited === true ? { ctorInherited: true } : {}),
  };
}

/** 约束 → 缓存 JSON（无损：lazy 槽 / bigint 等字面量皆可还原） */
function constraintToJson(
  c: NudoConstraint,
  codec: ConstraintCodec,
): EncodedConstraint {
  return encodeConstraint(c, codec);
}

/** 缓存 JSON → 约束（重建 lazy thunk；表损坏 ⇒ throw，由调用方 fail-open 重算） */
function cachedToEffective(
  e: CachedEffectiveContract,
  nodes: EncodedConstraint[],
): EffectiveContract {
  return {
    fnName: e.fnName,
    params: e.params.map((p) => ({
      param: p.param,
      constraint: decodeConstraint(p.constraint, nodes),
    })),
    ...(e.returns
      ? { returns: { constraint: decodeConstraint(e.returns.constraint, nodes) } }
      : {}),
    source: e.source,
    ...(e.binders
      ? {
          binders: Object.fromEntries(
            Object.entries(e.binders).map(([name, c]) => [
              name,
              decodeConstraint(c, nodes),
            ]),
          ),
        }
      : {}),
    ...(e.overloads
      ? {
          overloads: e.overloads.map(
            (arm) => decodeConstraint({ __nudoConstraint: true, fn: arm }, nodes).fn!,
          ),
        }
      : {}),
    ...(e.deprecation
      ? {
          deprecation: {
            ...(e.deprecation.reason !== undefined ? { reason: e.deprecation.reason } : {}),
          },
        }
      : {}),
    ...(e.klass ? { klass: decodeKlassCache(e.klass, nodes) } : {}),
    ...(e.conflict ? { conflict: e.conflict } : {}),
    ...(e.undecidable ? { undecidable: e.undecidable } : {}),
    ...(e.escape
      ? {
          escape: {
            kind: e.escape.kind,
            ...(e.escape.returns
              ? { returns: decodeConstraint(e.escape.returns.constraint, nodes) }
              : {}),
          },
        }
      : {}),
  };
}

/**
 * 单文件 contract 表面：analyzer 推断结果给出函数清单与 implicit 展示，
 * effectiveContract 给出契约命中（手写 > 生成段）。
 *
 * Bug 80：诊断 side-channel 在收尾时**取走并透出**给 `opts.diagnostics`
 * （打印面据此与 check/export 同裁决），仍清理本次增量以防 LSP 长驻进程
 * 跨命令 / 在途验证互窃；`opts.diagnostics` 未传时保持旧的「取走清理」行为。
 */
export async function contractSurface(
  filePath: string,
  opts: ContractSurfaceOpts = {},
): Promise<ContractSurfaceEntry[]> {
  return withServiceContractSession(() => contractSurfaceInSession(filePath, opts));
}

async function contractSurfaceInSession(
  filePath: string,
  opts: ContractSurfaceOpts,
): Promise<ContractSurfaceEntry[]> {
  const abs = resolve(filePath);
  const source = opts.source ?? readFileSync(abs, "utf-8");
  const fromBuffer = opts.source !== undefined;
  // since 锚：收尾只排干本次打印自身产生的诊断——全量 take 会在 LSP 长驻
  // 进程的 await 窗口窃取在途 validateText 待消费诊断（接口/精化两通道同防）
  const contractSince = contractDiagCount();
  const contractFpSeq = currentServiceContractFingerprintSeq();
  const refineSince = refineDiagCount();
  const proj = findProjectConfig(dirname(abs));
  const autoBind = opts.autoBind ?? contractConfig(proj?.config).autoBind;
  const loadModule = opts.loadModule ?? defaultLoadModule;
  const exported = localNamedExports(source);
  const publicSurface = packagePublicSurfaceOf(abs, source);
  const publicNames = publicSurface?.publicNames ?? new Set<string>();
  const kindOf = (fnName: string): "public" | "export" | "local" =>
    publicNames.has(fnName) ? "public" : exported.has(fnName) ? "export" : "local";
  // BUG-048：本地名 → 导出名（`export { shout as yell }` ⇒ 条目要能按 `yell` 被
  // `--fn` 选中；候选表也只列导出名）。同名直出 / default 导出 ⇒ undefined。
  const identityCache = new Map<string, string | undefined>();
  const identityOf = (fnName: string): string | undefined => {
    if (!identityCache.has(fnName)) identityCache.set(fnName, exportedNameOfLocal(source, fnName));
    return identityCache.get(fnName);
  };

  // BUG-044：`caseMode` 与**门禁面**（check / health）同口径 =
  // `"none"`。`@nudo:case` 是**调试见证**（docs/concepts/directives.md:44），
  // 不是契约；默认值 `"all"` 会让 instruction case 的域形状实参渗进 implicit
  // 展示（`@nudo:case "dom" (number())` ⇒ 打印面变成 `(x: number) => number`，
  // 而门禁面是 `(x: any) => number | string`）⇒ 打印的 contract 与门禁结论
  // 分裂（BUG-044）。发布面（export dts）同样走 `"none"`。
  const analysis = await analyzeFileAsync(abs, source, undefined, opts.records, loadModule, "none");

  // B3：整文件 effectiveContract 表磁盘缓存（打印路径；不加速 analyze）
  // buffer 源 / 注入 loadModule / 显式 --from（无指纹）时禁用磁盘缓存；
  // 默认包级静态调用点证据按 usage-site 指纹入键，可安全复用。
  // openDiskCache：根目录 + 签名状态单源（nudo.cache.sign 误配置 ⇒ throw
  // DiskCacheSignError——CLI 面 contract/health 的 action 层预检先给分面
  // 错误形态，这里是库面兜底，不静默降级）
  let disk: DiskCache | undefined;
  let contractKey: string | undefined;
  let cachedTable: ContractTableJson | undefined;
  if (
    !opts.loadModule &&
    !fromBuffer &&
    (!opts.records || opts.packageCallsiteFingerprint !== undefined)
  ) {
    disk = openDiskCache({ config: proj?.config, projectDir: proj?.projectDir, namespace: "contract" });
    if (disk.enabled) {
      let sidecarSource: string | undefined;
      try {
        const sc = sidecarPathOf(abs);
        if (autoBind !== false) {
          // buffer-aware 侧车优先
          const openSc = loadModule(`./${sc.slice(sc.lastIndexOf("/") + 1)}`, abs);
          if (openSc !== undefined) sidecarSource = openSc;
          else if (existsSync(sc)) sidecarSource = readFileSync(sc, "utf-8");
        }
      } catch {
        sidecarSource = undefined;
      }
      const dep = collectDepContents(abs, source, loadModule);
      // 闭包截断 / bare-spec miss → 键不全，禁用磁盘复用
      const hasBareMiss = (dep.depContents ?? []).some((d) => d.content == null);
      if (dep.truncated || hasBareMiss) {
        contractKey = undefined;
        cachedTable = undefined;
      } else {
        contractKey = contractCacheKey(abs, source, {
          autoBind: autoBind !== false,
          projectDir: proj?.projectDir,
          sidecarSource,
          depContents: dep.depContents,
          projectEnvNames: withBundlerConfigEnv(abs, proj?.config.env ?? []),
          ...(opts.packageCallsiteFingerprint !== undefined
            ? { packageCallsiteFingerprint: opts.packageCallsiteFingerprint }
            : {}),
        });
        cachedTable = disk.get<ContractTableJson>(contractKey);
        // 编码规则版本不符 → 整层 miss（旧表按新规则读会失真，不得当命中）
        if (cachedTable && cachedTable.v !== IFACE_TABLE_VERSION) cachedTable = undefined;
      }
    }
  }

  const entries: ContractSurfaceEntry[] = [];
  const freshTable: ContractTableJson = { v: IFACE_TABLE_VERSION, fns: {} };
  const codec: ConstraintCodec = { nodes: [], thunkIndex: new Map() };
  const useCache = cachedTable !== undefined;

  const contractOpts: EffectiveContractOpts = {
    loadModule,
    fromFile: abs,
    autoBind,
    ...(proj?.projectDir ? { projectDir: proj.projectDir } : {}),
  };
  let contractFingerprintsEnsured = false;
  const effectiveOf = (fnName: string): EffectiveContract | undefined => {
    if (!contractFingerprintsEnsured) {
      contractFingerprintsEnsured = true;
      ensureServiceContractFingerprints(source, contractOpts, contractFpSeq);
    }
    return resolveServiceContract(source, fnName, contractOpts);
  };

  for (const fn of analysis.functions) {
    let eff: EffectiveContract | undefined;
    if (useCache) {
      const hit = cachedTable!.fns[fn.name];
      if (hit === null) {
        eff = undefined; // implicit 负缓存
      } else if (hit) {
        try {
          eff = cachedToEffective(hit, cachedTable!.nodes ?? []);
        } catch {
          // 缓存损坏 ⇒ fail-open 重算（与冷跑一致，不退化成 implicit 档）
          eff = effectiveOf(fn.name);
        }
      }
    } else {
      eff = effectiveOf(fn.name);
      // 编码失败（不该发生：编码器对 bigint / lazy 皆无损）⇒ 该函数不入表，
      // 绝不因序列化缺陷让整条命令崩溃（Bug 534）。
      if (eff) {
        try {
          freshTable.fns[fn.name] = {
            fnName: eff.fnName,
            params: eff.params.map((p) => ({
              param: p.param,
              constraint: constraintToJson(p.constraint, codec),
            })),
            ...(eff.returns
              ? { returns: { constraint: constraintToJson(eff.returns.constraint, codec) } }
              : {}),
            // 磁盘表保留真实分档；implicit 也可序列化（展示层用）
            source: eff.source,
            ...(eff.binders && Object.keys(eff.binders).length > 0
              ? {
                  binders: Object.fromEntries(
                    Object.entries(eff.binders).map(([name, c]) => [
                      name,
                      constraintToJson(c, codec),
                    ]),
                  ),
                }
              : {}),
            ...(eff.overloads
              ? {
                  overloads: eff.overloads.map((arm) => encodeFnConstraint(arm, codec)),
                }
              : {}),
            ...(eff.deprecation
              ? {
                  deprecation: {
                    ...(eff.deprecation.reason !== undefined
                      ? { reason: eff.deprecation.reason }
                      : {}),
                  },
                }
              : {}),
            ...(eff.klass ? { klass: encodeKlassCache(eff.klass, codec) } : {}),
            ...(eff.conflict ? { conflict: eff.conflict } : {}),
            ...(eff.undecidable ? { undecidable: eff.undecidable } : {}),
            ...(eff.escape
              ? {
                  escape: {
                    kind: eff.escape.kind,
                    ...(eff.escape.returns !== undefined
                      ? { returns: { constraint: constraintToJson(eff.escape.returns, codec) } }
                      : {}),
                  },
                }
              : {}),
          };
        } catch {
          delete freshTable.fns[fn.name];
        }
      } else {
        freshTable.fns[fn.name] = null;
      }
    }
    const kind = kindOf(fn.name);
    if (eff) {
      entries.push(effectiveEntry(fn, eff, kind, identityOf(fn.name)));
      continue;
    }
    const isPublicUncontracted = kind === "public";
    // Package public entries must be defined by an explicit contract. When one
    // is missing, do not project internal call-site observations into its
    // implicit face; keep only the entry observation (if any).
    const implicitCases = isPublicUncontracted
      ? fn.cases.filter((c) => c.name.startsWith("entry@"))
      : fn.cases;
    // implicit：argAbs / combinedAbs（无损 Abs 源）；展示仍外延串。
    const clausesAbs = isPublicUncontracted
      ? []
      : implicitCallClausesOf(
          {
            name: fn.name,
            paramNames: fn.paramNames,
            ...(fn.formals !== undefined ? { formals: fn.formals } : {}),
            cases: fn.cases,
          },
          { source },
        );
    const clauses: ImplicitClauseDisplay[] = clausesAbs.map((c) => ({
      params: c.params.map((p) => ({
        name: p.name,
        display: absToImplicitDisplay(p.abs),
      })),
      returns: absToImplicitDisplay(c.returns),
    }));
    let params: Array<{ name: string; display: string }>;
    let ret: string | undefined;
    if (clausesAbs.length > 0) {
      params = fn.paramNames.map((name, i) => {
        const values = clausesAbs
          .map((c) => c.params[i]?.abs)
          .filter((a): a is Abs => a !== undefined);
        const joined = values.length > 1 ? values.slice(1).reduce((a, b) => joinAbs(a, b), values[0]!) : values[0];
        return { name, display: joined ? absToImplicitDisplay(joined) : "unknown" };
      });
      const returnsAbs = clausesAbs
        .map((c) => c.returns)
        .reduce((a, b) => joinAbs(a, b));
      ret = absToImplicitDisplay(returnsAbs);
    } else {
      params = fn.paramNames.map((name, i) => {
        const seen: string[] = [];
        for (const c of implicitCases) {
          const absArg = c.argAbs[i];
          if (absArg) {
            const s = absToImplicitDisplay(absArg);
            if (!seen.includes(s)) seen.push(s);
          }
        }
        return { name, display: seen.length > 0 ? seen.join(" | ") : "unknown" };
      });
      if (isPublicUncontracted) {
        const entryCase = implicitCases[0];
        if (entryCase) ret = absToImplicitDisplay(entryCase.abs);
        else if (fn.combinedAbs) ret = absToImplicitDisplay(fn.combinedAbs);
      } else if (fn.combinedAbs) {
        ret = absToImplicitDisplay(fn.combinedAbs);
      } else if (implicitCases.length > 0) {
        const last = implicitCases[implicitCases.length - 1]!;
        ret = absToImplicitDisplay(last.abs);
      }
    }
    const identity = identityOf(fn.name);
    entries.push({
      fn: fn.name,
      ...(identity !== undefined ? { identity } : {}),
      kind,
      source: "implicit",
      params,
      returns: ret,
      ...(isPublicUncontracted ? { uncontracted: true as const } : {}),
      ...(clauses.length > 0 ? { clauses } : {}),
    });
  }

  if (disk?.enabled && contractKey && !useCache && analysis.functions.length > 0) {
    try {
      // lazy 展开节点表随表落盘（读回时据此重建 thunk）
      if (codec.nodes.length > 0) freshTable.nodes = codec.nodes;
      disk.set(contractKey, freshTable);
    } catch {
      /* fail-open */
    }
  }

  // Bug 80：不再丢弃 —— 本次增量透出给调用方（仍 take 清理，防跨命令/在途验证互窃）。
  const contractDiags = takeContractDiagsSince(contractSince);
  takeRefineDiagsSince(refineSince);
  if (opts.diagnostics) {
    collectContractFaceDiagnostics(opts.diagnostics, analysis.diagnostics, contractDiags);
  }
  return entries;
}

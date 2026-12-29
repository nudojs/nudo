/**
 * uncached 路径的 case 合成与 entry 分析：@nudo:case 指令求值
 * （evaluateCaseDirectives）、调用点 case 合成 call@/call@symbolic
 * （synthesizeCallSiteCases）与 entry@ 兜底评估（evaluateEntryCase）。
 * 自 analyzer-orchestrate-uncached.ts 机械拆出。
 *
 * 不变量 / Invariants:
 * - **见证值 = 观测值**：`call@` 见证的返回值取调用现场语境下观测到的
 *   `rec.resultAbs`；「目标语境重求值」只在闸门（absIsBetter）判定更有
 *   信息量时替换，且**不得**绕过闸门覆盖观测值（否则报告出的调用点真值
 *   与实际调用结果矛盾）。
 * - **见证名 = 调用点身份**：调用点在本文件内 → `call@L<行号>`（行号在
 *   被分析文件里可核对，与既有已固化名字兼容）；调用点在别的文件
 *   （`--from` 现场）→ `call@<现场文件相对路径>:L<行号>`（名字自带来源
 *   限定 ⇒ 跨现场不撞名；行号落在具名文件里可核对）。
 * - **期望值判定 = 值级 + 结构级**：`@nudo:case` 的 `=> expected` 是约束
 *   （带 pred）；`leqAbs` 只做结构判定 ⇒ 值级语义在此补（core 的字面量域
 *   隶属判定），否则 `number().gt(0)` 这类期望恒假红。
 * - **类方法见证走类链**：点号名（`C.m`）只作展示名；见证调用按
 *   「类 Abs → $new → 原型方法槽 $invoke」派发（源码里没有 `C.m` 这个
 *   可调用表达式）。
 * - **侧车加载失败 ≠ 没有契约根**：加载失败（nudo:contract-load）走 error
 *   诊断，并抑制「no contract root」的误导 info。
 * - **函数体内的调用点也是调用点域**：入口求值采集函数体内的调用并入共享
 *   callRecords；被调方若已先回落 entry@，在证据出现后改合成 call@ 见证。
 */
import { dirname, relative, resolve, sep } from "node:path";
import { realpathSync } from "node:fs";
import type { Node } from "@babel/types";
import {
  anyAbs,
  abs as makeAbsVal,
  formatShape,
  leqAbs,
  localNamedExports,
  parseSource,
  extractDeclaredThrows,
  unknown as absUnknown,
  $invoke,
  $get,
  $new,
  isAbsVal,
  isNudoThrow,
  joinAbs,
  lookupObjAccessor,
  getEvalClass,
  contractDiagCount,
  type ContractDiag,
  type EvalClassSpec,
  literalMeetsConstraint,
  litValue,
  collectAbsFreeVars,
  SELF,
  substPred,
  takeContractDiagsSince,
  type EffectiveContract,
  type EffectiveContractOpts,
  type NudoConstraint,
  type Pred,
  type Shape,
  type Term,
  type TypeofName,
} from "@nudojs/core";
import {
  DIAG,
  setMayThrowCollector,
  mayThrowEffectsToAbs,
  formatThrowsAbs,
  throwAbsToKinds,
  throwsKindCovered,
  resolveExportSlotCall,
  type MayThrowEffect,
  type EvalMemberDiag,
  classWitnessStates,
} from "@nudojs/core/internal";
import { isCaseExpectedParseFailure, type CaseDirective } from "@nudojs/parser";
import {
  collapseAbsLits,
  isLeakedCallRecord,
  neverAbs,
  undefAbs,
  widenJoinAbs,
  type CallRecord,
} from "./evaluator/call-record.ts";
import { mockSeedsToAbsMocks, mockScopeSelected, type AbsMockSeeds } from "./mock-abs.ts";
import type { CallSiteRecord } from "./analyzer-orchestrate-calls.ts";
import { findProjectConfig, contractConfig, analysisConfig } from "./evaluator/config.ts";
import {
  registerServiceContractFingerprints,
  resolveServiceContractWithDiags,
} from "./contract-session.ts";
import { defaultLoadModule } from "./load-module.ts";
import {
  buildEntryDomain,
  createFnReturnTrials,
  defaultExportLocalName,
  entryThisReceiverOf,
  type FnReturnTrials,
} from "@nudojs/core/internal";
import { tryEvalCall, tryEvalCallFull, tryRunEval } from "./eval-run.ts";
import {
  buildAbsImportLocalMap,
  callRecordFromAbsCall,
  tryEvalAbsFull,
  tryEvalAbsRaw,
  tryEvalEntryAbs,
  tryAttachIntension,
  attachAbsToIntension,
  attachHofSnapshot,
  absIsBetter,
} from "./analyzer-abs-eval.ts";
import { COLLAPSE_LITERAL_THRESHOLD, dedupeCallRecords } from "./analyzer-diagnose.ts";
import {
  collectTopLevelFunctions,
  extractFormals,
  extractParamNames,
  resolveFunctionNode,
  classNodeOfName,
  classConstructorNodeOf,
  objectAccessorGetterEntryOf,
} from "./analyzer-ast.ts";
import type {
  AnalyzeLoadModule,
  CaseHint,
  CaseResult,
  Diagnostic,
  FunctionAnalysis,
  SourceLocation,
} from "./analyzer-types.ts";
import type { Abs } from "@nudojs/core";

/**
 * case 合成 / entry 分析共享的求值环境（uncached 主流程一次组装；
 * diagnostics / caseHints / callRecords 按引用共享，函数内原地追加）。
 */
export type UncachedCaseEnv = {
  source: string;
  filePath: string;
  envNames: string[];
  /** 本次分析上下文 env 全局（envNames → Abs；无 env 为空对象） */
  envGlobals: Record<string, Abs>;
  seeds: AbsMockSeeds;
  loadModule?: AnalyzeLoadModule;
  /** dep 内容指纹段（evaluator 缓存键；模块图组装产物） */
  fnDepSeg: string | null;
  /** B 成功跑通本文件（weak-unknown 放宽判定） */
  evalHosted: boolean;
  selfContained: boolean;
  pushMemberDiag: (d: EvalMemberDiag, fallbackLine: number) => void;
  diagnostics: Diagnostic[];
  caseHints: CaseHint[];
  callRecords: CallRecord[];
  /**
   * 本文件的侧车（`*.nudo.js`）**加载失败**（nudo:contract-load 已报）。
   * 粘滞标记：加载失败与「根本没有侧车」必须可区分——否则会把
   * 「用户写了契约但写坏了」误报成「没有契约根」（误导性 info）。
   */
  sidecarLoadFailed?: boolean;
  /**
   * 已回落 entry@ 的候选（调用点证据出现得晚：调用点在**别的函数体内**，
   * 被调方先于调用方被处理）。证据出现后据此把 entry@ 换成 call@（503）。
   */
  entryOnlyCandidates?: Map<string, EntryOnlyCandidate>;
  /**
   * 外部注入的调用点记录（`--from` 使用现场采集）。主流程注入；缺省时
   * 「已固化函数的二次 freeze」看不到现场调用点（跨分片接线点，见报告）。
   */
  externalCallRecords?: CallRecord[];
  /**
   * Package public exports without an explicit contract. Internal call-site
   * evidence must not synthesize `call@` witnesses for these names.
   */
  publicUncontracted?: ReadonlySet<string>;
  /**
   * 本文件有效契约解析的会话状态（Bug 921 / M4 S5）。
   *
   * case 级 `nudo:may-throw` 的免除口径要与 check 面同口径 ⇒ 需要本函数的
   * **已申报抛**（源码申报 ∪ 侧车 `fn.throws`）⇒ 要读侧车 ⇒ 要调有效契约。
   * entry 面也调同一个函数 ⇒ 两侧共用 core `ContractSession` 的 full-key
   * 缓存（source/fn/fromFile/loadModule/autoBind/projectDir/fingerprints），
   * 侧车只执行一次、诊断只按会话记录一次。opts 与 fingerprints 在此按 env
   * 只组装/登记一次。
   */
  contractSession?: {
    opts: EffectiveContractOpts;
    fingerprintsRegistered: boolean;
  };
  /**
   * 值通道函数值的返回位补全会话（见 `flushFnReturnTrials`）：各漏斗登记待补全
   * 的见证值，orchestrate 在全部求值结束后统一补全。
   */
  fnReturnTrials?: FnReturnTrialQueue;
};

/**
 * 有效契约解析结果（Bug 921）：有效契约 + 它带出的 `nudo:contract-load`
 * 诊断（侧车加载失败 / 孤儿导出）。
 *
 * ⚠ 诊断**不**在解析处上报：仍旧由 entry 面按既有形态转 error 诊断
 * （同一 range / 同一文案）⇒ 行为不变。
 */
export type EffectiveContractMemo = {
  eff: EffectiveContract | undefined;
  loadDiags: ContractDiag[];
};

/** 已回落 entry@ 的候选（待 settle：entry@ 见证 + 候选本身）。 */
export type EntryOnlyCandidate = {
  candidate: SynthCandidate;
  /** entry@ 见证（settle 时撤掉，改合成 call@） */
  entryCase: CaseResult;
  /**
   * 上次结算时 `env.callRecords` 的长度（BUG-022 增量判据）。
   *
   * 候选**不再在首次结算时逐出注册表**：调用点证据随分析推进持续累积
   * （调用点在别的候选函数体内 ⇒ 后处理才出现），首次结算看到的记录只是
   * 前缀 ⇒ 域随声明顺序被截断。改为每次结算都用**当前全部**记录重合成；
   * 该字段用来跳过「自上次结算以来没有新记录」的候选（避免每轮重扫全部
   * 记录 ⇒ 分析退化成 O(n²)）。
   */
  settledAtRecordCount?: number;
  /**
   * 上轮结算合成出来的见证（按对象身份记账）。
   *
   * 重结算时先撤掉这批见证再按当前全集重新合成——否则域只扩不缩地并进
   * `combinedAbs`，新增调用点在台账里没有见证行，且 `call@symbolic` 聚合会
   * 停留在旧前缀算出的宽度上。
   */
  synthesized?: CaseResult[];
};

/** entry@ 兜底候选（无 @nudo:case 指令函数 + 顶层无指令函数） */
export type SynthCandidate = {
  name: string;
  /** AST 节点（合成 symbolic 聚合见证时需要；缺省则不产聚合见证） */
  node?: Node;
  analysis: FunctionAnalysis;
  assignedName?: string;
  /**
   * **隔离调用点证据**（Bug 511）。
   *
   * 函数已带 case 见证（且只是**点观测**）⇒ 入口兜底求值只为产出**推断域**
   * （点观测不得独占返回面，见 analyzer-orchestrate-uncached.ts 的接线）。
   * 此时入口求值带出的调用点证据**不并入**共享台账：否则一次为取域而做的
   * 求值会给别的函数凭空多出一条 call@ 见证（被调方的证据面被污染）。
   */
  domainOnly?: boolean;
  /**
   * **--both-paths 合成**（`nudo test` 教学对比面）：本候选带 @nudo:case
   * 见证（域已由声明面给出），entry@ 兜底只是合成路径的回退观测——
   * 不发 `nudo:contract-entry-only` info（该 info 说「无契约根且无调用点
   * 域」，对带 case 见证的函数是误导）。
   */
  hasDirectiveCases?: boolean;
};

/** @nudo:case 指令求值目标（主流程逐函数组装） */
export type CaseDirectiveTarget = {
  name: string;
  fnLoc: SourceLocation;
  analysis: FunctionAnalysis;
  caseDirectives: CaseDirective[];
  caseIdxsToRun: number[];
  activeCaseIdx: number;
};

// ---------------------------------------------------------------------------
// 期望值（`@nudo:case "t" (…) => expected`）的判定
//
// `expected` 是**约束**（`number()` / `number().gt(0)` / `shape()` / `union()`…），
// 落成 Abs 后带 pred。`leqAbs` 只做**结构/蕴含**判定（源无 pred ⇒ 目标有 pred
// ⇒ 不蕴含），不做**值级**判定 ⇒ `number().gt(0)` 这类期望恒判失败（假红）。
// 这里按 core 的字面量域隶属判定（literalMeetsConstraint）补上值级语义：
// 实际值是字面量且落在期望的域内 ⇒ 满足。
// ---------------------------------------------------------------------------

/** case-arg 侧把约束锚在 `__arg` 变量上（parser：constraintToEntryAbs(c, "__arg")）。 */
const CASE_ARG_SELF = "__arg";

/** 期望里的「自身」变量集合：约束锚点（__arg / 契约侧 SELF）+ 期望自身的 term。 */
function expectedSelfIds(expected: Abs): Set<string> {
  const ids = new Set<string>([SELF, CASE_ARG_SELF]);
  const t = expected.term;
  if (t && t.op === "var") ids.add(t.id);
  return ids;
}

function isSelfTerm(t: Term, selfIds: Set<string>): boolean {
  return t.op === "var" && selfIds.has(t.id);
}

/** 把 pred 里的「自身」变量重锚到 SELF（core 的域判定锚在 SELF 上）。 */
function anchorPredOnSelf(pred: Pred, selfIds: Set<string>): Pred | undefined {
  let anchored = false;
  const selfTerm: Term = { op: "var", id: SELF };
  const reanchor = (t: Term): Term => {
    if (t.op === "var" && selfIds.has(t.id)) {
      anchored = true;
      return selfTerm;
    }
    if (t.op === "app") {
      let touched = false;
      const args = t.args.map((a): Term => {
        if (a.op === "var" && selfIds.has(a.id)) {
          anchored = true;
          touched = true;
          return selfTerm;
        }
        return a;
      });
      return touched ? { ...t, args } : t;
    }
    return t;
  };
  const p = substPred(pred, reanchor);
  return anchored ? p : undefined;
}

/** 期望的 prim 门（number/string/…）；非 prim 期望（对象/数组/函数）→ undefined。 */
function expectedPrim(expected: Abs): TypeofName | undefined {
  const s = expected.shape;
  return s.k === "prim" ? s.type : undefined;
}

/** 实际值的对象槽表（obj 直取 / brand 内层 obj 解包；非对象 → undefined）
 *——期望槽执法的两个递归器（字面量面 / 谓词面）同款前导，单源。 */
function actualSlotTable(actual: Abs) {
  const a = actual.shape;
  return a.k === "obj"
    ? a.slots
    : a.k === "brand" && a.shape.shape.k === "obj"
      ? a.shape.shape.slots
      : undefined;
}

/**
 * Bug 396：期望判定用**严格变体**——`leqAbs` 的「同 prim 字面量视为可赋」捷径
 * （core `packages/core/src/algebra/leq.ts` 的 `leqWithPred` **对象分支**：同 prim
 * 的两个字面量槽直接 `continue`，连值相等性都不比）在**对象槽**里 ⇒
 * `shape({ a: lit(2) })` 这类**期望**永不被执法
 * （`@nudo:case` 期望恒 `[ok]`、`nudo:case-expected` 零诊断 ⇒ 假绿），
 * 而同一份契约在手写侧车面走**逐字段约束树**能抓到 ⇒ 两面自相矛盾。
 *
 * core 那一行**不许改**（gold `assign-compatible` / `wider` 依赖该口径：
 * 可赋值关系本就该宽松）⇒ 修法落在**消费侧**：这里补一道「期望槽里的字面量
 * 按值比较」，**只**作用于期望判定，`leqAbs` 的既有语义一字不动。
 *
 * 只加严**对象槽**这一种形态（顶层字面量走 `leq.ts` 的 lit 项比较、数组 / 元组
 * 元素走 element 比较，两处本来就比值）⇒ 不影响既有判定口径。
 */
function expectedSlotLiteralsHold(actual: Abs, expected: Abs, depth: number): boolean {
  if (depth > 16) return true;
  const e = expected.shape;
  if (e.k !== "obj") return true;
  const aSlots = actualSlotTable(actual);
  // 实际值不是对象 ⇒ 形态不合（由 `leqAbs` 判定），此处不重复加严
  if (!aSlots) return true;
  for (const [key, slot] of Object.entries(e.slots)) {
    const srcSlot = aSlots[key];
    // 缺槽 ⇒ 缺槽判定归 `leqAbs`（optional 槽不算缺失）
    if (!srcSlot) continue;
    // 期望槽是**字面量** ⇒ 实际槽必须逐值相等（core 的对象槽捷径会放过）
    const ev = litValue(slot.value);
    if (ev.ok) {
      const av = litValue(srcSlot.value);
      // 实际槽不是字面量 ⇒ core 的捷径本就没走（`leqAbs` 已另行判定），不重复加严
      if (!av.ok) continue;
      if (!sameLiteralValue(av.value, ev.value)) return false;
      continue;
    }
    // 期望槽是**对象** ⇒ 递归（嵌套对象同样漏网）
    if (!expectedSlotLiteralsHold(srcSlot.value, slot.value, depth + 1)) return false;
  }
  return true;
}

/** 字面量同一性（SameValue 口径：`NaN` 与 `NaN` 同一，`-0` 与 `0` 不同）。 */
function sameLiteralValue(a: unknown, b: unknown): boolean {
  return Object.is(a, b);
}

/**
 * Bug 950 第三态：**引擎未能推断实测值**（⇒ 无法判定，不是「不匹配」）。
 *
 * 判据：
 * - `shape.k === "unknown"` **且 term 不是精确字面量**：core 的 unknown 语义 =
 *   「分析拿不到信息（求值失败 / 泄漏）」⇒ 实测值**没推出来**。
 *   ⚠ 必须同时看 `term`（Bug 205）：`null` / `undefined` 字面量的 Abs 是
 *   `shape.k === "unknown"` + `term = {op:"lit", …}` + `conf === "exact"` ——
 *   值是**精确的**（`format.ts` 正是按 `term` 把它们渲染成 `null` /
 *   `undefined`，与真 unknown 分开）。只看 `shape.k` 会把精确字面量误判成
 *   推导失败，与 `--json` 面的 `conf=exact` 和 check 签名面 `=> null` 三面互斥。
 * - `conf === "opaque"`：路径没覆盖 / 原生调用 ⇒ 引擎**放弃**推导
 *   （与 check 面 `nudo:opaque-result` 的 INFO 同一事实）。
 *
 * ⚠ **不拿 `never` 当判据**：`never` 是底元素，「实测 never」是**抛错**
 * （Bug 649 的判定层已把它拦成「不满足」）⇒ 与「推导失败」是两回事。
 * ⚠ **不拿 `any` 当判据**：`any` 是「开发者没写约束」，不是推导失败
 * （core 自己的注释：`unknown` = 推导失败，`any` = 未写契约）。
 *
 * 报告面（`test-report.ts`）与诊断面（`nudo:opaque-result`）共用这份判定
 * ⇒ 两侧口径不再分叉（Bug 205 之前报告面判「推不出来」、诊断面判「推不出来」
 * 但 `--json` 面 conf=exact）。
 */
export function inferenceFailed(actual: Abs): boolean {
  if (actual.conf === "opaque") return true;
  if (actual.shape.k !== "unknown") return false;
  // shape unknown 但 term 是**精确字面量** ⇒ 值推出来了（null / undefined）
  return actual.term?.op !== "lit";
}

/** 期望里是否显式含 `eff`（例如直接用 API 传入 `promise<T>` 期望）。 */
function expectedContainsEff(expected: Abs): boolean {
  if (expected.shape.k === "eff") return true;
  if (expected.shape.k === "sum") {
    return expected.shape.members.some((m) => m.shape.k === "eff");
  }
  return false;
}

/** 剥除单条 `eff promise` 外壳（JS Promise 扁平化语义，有界防环）。 */
function unwrapPromiseAbs(a: Abs): Abs | undefined {
  if (a.shape.k !== "eff" || a.shape.eff !== "promise") return undefined;
  let cur: Abs = a.shape.inner;
  for (let depth = 0; depth < 8 && cur.shape.k === "eff" && cur.shape.eff === "promise"; depth++) {
    cur = cur.shape.inner;
  }
  return cur;
}

/**
 * async 导出的 case 断言剥壳：期望文法没有 `promise(...)` 构建器，
 * 与契约 / dts 面「返回值 = await 后的值」口径对齐——实际值为 `eff promise<inner>`
 * （或全成员均为 `eff promise` 的 sum）且期望不是 `eff` 时，按 await 后的值判定；
 * 展示面仍保留原始 `promise<…>`。
 */
function unwrapActualPromiseForExpected(actual: Abs, expected: Abs): Abs {
  if (expectedContainsEff(expected)) return actual;
  const direct = unwrapPromiseAbs(actual);
  if (direct) return direct;
  if (actual.shape.k === "sum" && actual.shape.members.length > 0) {
    const unwrapped: Abs[] = [];
    for (const m of actual.shape.members) {
      const inner = unwrapPromiseAbs(m);
      if (!inner) return actual;
      unwrapped.push(inner);
    }
    return { ...actual, shape: { k: "sum", members: unwrapped } };
  }
  return actual;
}

/**
 * 实际值是否满足期望（结构面 leqAbs + 对象槽字面量严格面 + 值面谓词）。
 * 实际值不是字面量（unknown / 结构值）时**不**做值级判定（判不了 ⇒ 不满足）。
 *
 * - **解析失败哨兵永远判 FAIL**：`absParseFailure()` 产出的哨兵虽然 shape 为
 *   `never`，但代表「读不懂用户的期望」，必须在 `never ⊑ never` 之前直接拒绝，
 *   避免抛错函数（实测 `never`）配无法解析的 `=> TypeError` 假绿；显式 `=> never`
 *   不带哨兵标记，仍保留 `never ⊑ never` 语义。
 * - **async Promise 剥壳**：实测为 `eff promise<inner>` 且期望不含 `eff` 时，
 *   按 await 后的 `inner` 比较（与契约 / dts 面同口径）。
 * - **底元素实测拦截**：实测是 `never`（抛错 / 不发散不出值）且期望不是 `never`
 *   ⇒ 不得判 ok；期望也是合法 `never` ⇒ `never ⊑ never` 成立。
 *
 * ⚠ 只拦「判 ok / 不 ok」这一层——**展示形态不变**：`comparableExpected`
 * 在不满足时原样返回 expected ⇒ 期望文本（`number (> 0)` 这类谓词期望）
 * 不跟着变形（见同文件 `comparableExpected`）。
 */
export function caseExpectedSatisfied(actual: Abs, expected: Abs): boolean {
  if (isCaseExpectedParseFailure(expected)) return false;
  const effectiveActual = unwrapActualPromiseForExpected(actual, expected);
  // 底元素实测（抛错 / 不发散不出值）⇒ 期望**不可能**被满足 ⇒ 不得判 ok；
  // 期望也是 never ⇒ never ⊑ never 成立，照常判定。
  if (effectiveActual.shape.k === "never" && expected.shape.k !== "never") return false;
  return (
    valueLevelExpectedSatisfied(effectiveActual, expected) &&
    expectedSlotPredicatesHold(effectiveActual, expected, 0)
  );
}

/** 顶层值级判定（谓词面）；结构面回退在 `expectedStructurallySatisfied`。 */
function valueLevelExpectedSatisfied(actual: Abs, expected: Abs): boolean {
  const pred = expected.pred;
  if (!pred || pred.op === "true") return expectedStructurallySatisfied(actual, expected);
  const anchored = anchorPredOnSelf(pred, expectedSelfIds(expected));
  if (!anchored) return expectedStructurallySatisfied(actual, expected);
  const lv = litValue(actual);
  if (!lv.ok) return expectedStructurallySatisfied(actual, expected);
  // bigint 字面量不在 core 域判定的标量子集内（判不了 ⇒ 不满足）
  if (typeof lv.value === "bigint") return expectedStructurallySatisfied(actual, expected);
  const constraint: NudoConstraint = {
    prim: expectedPrim(expected),
    preds: [anchored],
  } as NudoConstraint;
  return literalMeetsConstraint(lv.value, constraint);
}

/**
 * 期望**对象槽上的值级谓词**递归执法（Bug 207）：`shape({ n: number().gt(0) })`
 * 这类嵌套谓词此前既不比较也不显示（顶层谓词才走值级判定）⇒ 同一谓词放顶层
 * 判 `[ok]`、放槽里判 `[FAIL]`，同语义两写法结论不同。
 */
function expectedSlotPredicatesHold(actual: Abs, expected: Abs, depth: number): boolean {
  if (depth > 16) return true;
  const e = expected.shape;
  if (e.k !== "obj") return true;
  const aSlots = actualSlotTable(actual);
  // 实际值不是对象 ⇒ 形态不合（由 `leqAbs` 判定），此处不重复加严
  if (!aSlots) return true;
  for (const [key, slot] of Object.entries(e.slots)) {
    const srcSlot = aSlots[key];
    if (!srcSlot) continue; // 缺槽判定归 `leqAbs`
    const ev = slot.value;
    if (ev.pred && ev.pred.op !== "true") {
      if (!valueLevelExpectedSatisfied(srcSlot.value, ev)) return false;
    }
    if (!expectedSlotPredicatesHold(srcSlot.value, ev, depth + 1)) return false;
  }
  return true;
}

/** 期望的结构面判定：`leqAbs` + 对象槽字面量严格面（Bug 396）。
 *
 * 槽上的**值级谓词**不参与结构面（Bug 207）：core 的 `leqAbs` 会拿谓词里的
 * `__arg` 去比实测槽的字面量，必然失败（`3 ⊑ number where __arg > 0` 判 false）
 * ——那部分由 `expectedSlotPredicatesHold` 单独执法。顶层谓词不受影响
 * （由 `valueLevelExpectedSatisfied` 判定）。 */
function expectedStructurallySatisfied(actual: Abs, expected: Abs): boolean {
  if (!leqAbs(actual, stripNestedSlotPreds(expected)).ok) return false;
  return expectedSlotLiteralsHold(actual, expected, 0);
}

/**
 * 剔除**槽上**（及更深层）的谓词，保留顶层谓词与结构。
 * 仅用于结构面 `leqAbs`；值级执法见 `expectedSlotPredicatesHold`。
 */
export function stripNestedSlotPreds(abs: Abs, depth = 0): Abs {
  if (depth > 16) return abs;
  const s = abs.shape;
  if (s.k !== "obj") return abs;
  // 槽表无原型：__proto__ 键不落原型 setter
  const slots: typeof s.slots = Object.create(null);
  let changed = false;
  for (const [k, slot] of Object.entries(s.slots)) {
    const v = slot.value;
    const inner = stripNestedSlotPreds(v, depth + 1);
    const nv = inner.pred && inner.pred.op !== "true" ? { ...inner, pred: undefined } : inner;
    if (nv !== v) changed = true;
    slots[k] = { ...slot, value: nv };
  }
  return changed ? { ...abs, shape: { ...s, slots } } : abs;
}

/**
 * `=> expected` 解析失败时的期望文本。哨兵的 shape 是 `never`（fail-closed：
 * 任何实测值都不满足），但它不是用户写下的类型——按 `never` 渲染会让断言行
 * 印出「expected never / actual never」却判 FAIL。原文由 `nudo:directive-syntax`
 * 警告点名（「Unrecognized type expression … => expected: TypeError」）。
 */
export const UNPARSEABLE_EXPECTED_TEXT = "<unparseable expectation — see nudo:directive-syntax>";

/** 期望值的可读文本（带谓词）：`number (> 0)` / `{ n: number (> 0) }`。 */
export function formatExpected(expected: Abs): string {
  if (isCaseExpectedParseFailure(expected)) return UNPARSEABLE_EXPECTED_TEXT;
  const base = formatShape(expected);
  const pred = expected.pred;
  if (!pred || pred.op === "true") {
    // Bug 207：槽上的谓词同样必须可读（否则报告印出的 expected 与 actual
    // 看上去一致，用户无从判断判定依据）。
    return formatExpectedSlots(expected) ?? base;
  }
  const rendered = renderExpectedPred(pred, expectedSelfIds(expected));
  return rendered ? `${base} (${rendered})` : base;
}

/**
 * 对象槽上的谓词递归渲染（`{ n: number (> 0) }`）。
 * 无槽谓词 ⇒ undefined（调用方回落 `formatShape`，输出逐字不变）。
 */
function formatExpectedSlots(expected: Abs): string | undefined {
  const s = expected.shape;
  if (s.k !== "obj") return undefined;
  const entries = Object.entries(s.slots);
  if (entries.length === 0) return undefined;
  let any = false;
  const parts = entries.map(([k, slot]) => {
    const v = slot.value;
    if (v.pred && v.pred.op !== "true") any = true;
    return `${k}: ${formatExpected(v)}`;
  });
  return any ? `{ ${parts.join(", ")} }` : undefined;
}

function renderExpectedPred(p: Pred, selfIds: Set<string>): string | undefined {
  switch (p.op) {
    case "eq":
    case "ne":
    case "lt":
    case "le":
    case "gt":
    case "ge": {
      const op =
        p.op === "eq" ? "=" : p.op === "ne" ? "≠" : p.op === "lt" ? "<" : p.op === "le" ? "≤" : p.op === "gt" ? ">" : "≥";
      const aIsSelf = isSelfTerm(p.a, selfIds);
      const bIsSelf = isSelfTerm(p.b, selfIds);
      const other = aIsSelf ? p.b : bIsSelf ? p.a : undefined;
      if (!other || other.op !== "lit") return undefined;
      const litText =
        other.value === undefined ? "undefined" : JSON.stringify(other.value);
      return `${op} ${litText}`;
    }
    case "typeof":
      return `typeof = "${p.type}"`;
    case "startsWith":
      return `startsWith ${JSON.stringify(p.prefix)}`;
    case "endsWith":
      return `endsWith ${JSON.stringify(p.suffix)}`;
    case "and": {
      const parts = p.args.map((a) => renderExpectedPred(a, selfIds)).filter(Boolean);
      return parts.length > 0 ? parts.join(" ∧ ") : undefined;
    }
    case "or": {
      const parts = p.args.map((a) => renderExpectedPred(a, selfIds)).filter(Boolean);
      return parts.length > 0 ? parts.join(" ∨ ") : undefined;
    }
    case "not": {
      const inner = renderExpectedPred(p.arg, selfIds);
      return inner ? `¬(${inner})` : undefined;
    }
    default:
      return undefined;
  }
}

/**
 * 期望值的「可比较」形态：实际值**已满足**谓词时，把谓词从期望里摘掉
 * （`leqAbs` 不做值级判定；不摘则 test 面的断言恒假红）。不满足时原样保留
 * （`leqAbs` 失败 ⇒ 断言红 + 诊断报出）。
 */
function comparableExpected(actual: Abs, expected: Abs): Abs {
  if (!expected.pred || expected.pred.op === "true") return expected;
  if (!caseExpectedSatisfied(actual, expected)) return expected;
  return { ...expected, pred: undefined };
}

/** 点号名（类方法 `C.m`）——源码里不存在同名可调用表达式。 */
function isDottedName(name: string): boolean {
  return name.includes(".");
}

/**
 * throws 证据并集（展示层同口径：`formatThrowsAbs` 取并集名）。
 *
 * 两份证据各自可能是 `never`（无证据）/ brand（TypeError…）/ sum（多臂并集）。
 * 并集按**展示名**去重（同名不重复），多于一臂时落回 sum ⇒ 展示层 join " | "。
 * 两份都是 never ⇒ undefined（**不写 `throws never`**）。
 */
function unionThrowsAbs(a: Abs | undefined, b: Abs | undefined): Abs | undefined {
  const arms = (t: Abs | undefined): Abs[] => {
    if (!t || t.shape.k === "never") return [];
    if (t.shape.k === "sum") return t.shape.members.flatMap((m) => arms(m));
    return [t];
  };
  const byName = new Map<string, Abs>();
  for (const t of [...arms(a), ...arms(b)]) {
    const name = formatThrowsAbs(t) ?? "Error";
    if (!byName.has(name)) byName.set(name, t);
  }
  const uniq = [...byName.values()];
  if (uniq.length === 0) return undefined;
  if (uniq.length === 1) return uniq[0];
  return makeAbsVal({ k: "sum", members: uniq }, undefined, undefined, "exact");
}

/**
 * 入口求值采集到的调用点证据落到**已回落 entry@** 的候选上（503）。
 *
 * 调用点位于**导出函数体内**时，被调方的候选先于调用方被处理 ⇒ 那一刻它
 * 还没有调用点证据，只能回落 entry@；等调用方的入口求值跑完，证据才出现。
 * 这里把这类候选的 entry@ 撤掉、改合成 call@ 见证（调用点域恢复 ⇒ 不再
 * 误报 entry-only，`--freeze` 也能固化，`health --from` 的 drift 才有意义）。
 */
function settleEntryOnlyCandidates(env: UncachedCaseEnv): void {
  const registry = env.entryOnlyCandidates;
  if (!registry || registry.size === 0) return;
  const currentModulePath = normalizeModulePath(env.filePath);
  // 导出名单**按需**构建一次（settle 每轮都跑，别 per-candidate 重建）
  let exportNames: Set<string> | undefined;
  for (const [name, entry] of [...registry.entries()]) {
    if (env.publicUncontracted?.has(name)) continue;
    // BUG-022 增量判据：自上次结算以来没有新记录 ⇒ 域不变，跳过。
    // 候选**不再在首次命中时逐出注册表**（那会把域钉在「首次结算时已知的
    // 记录」= 当前记录前缀上 ⇒ 结论随声明顺序变化）。没有这条判据，保留候选
    // 会让每轮结算重扫全部记录（候选数 × 记录数 ⇒ O(n²)）。
    if (entry.settledAtRecordCount === env.callRecords.length) continue;
    entry.settledAtRecordCount = env.callRecords.length;
    // 只处理**导出**函数：调用点域丢失的缺陷面是「导出函数没有调用点域
    // ⇒ 误报 entry-only / 无法固化」；本地非导出函数的入口面保持原样。
    exportNames ??= localNamedExports(env.source, env.filePath);
    if (!exportNames.has(name)) continue;
    const routes = {
      defaultExportName:
        defaultExportLocalName(env.source, undefined, env.filePath) ?? undefined,
    };
    const records = dedupeCallRecords(
      env.callRecords.filter(
        (r) => !isLeakedCallRecord(r) && recordMatchesCandidate(r, name, currentModulePath, routes),
      ),
    );
    if (records.length === 0) continue;
    // 撤掉 entry@ 见证（改由 call@ 见证承担调用点域）
    const cases = entry.candidate.analysis.cases;
    const idx = cases.indexOf(entry.entryCase);
    if (idx >= 0) cases.splice(idx, 1);
    // 族 54（item 2）：entry@ 见证是**函数级 throws 域**（check 签名行口径：
    // 入口求值的 hard throw ∪ soft may-throw）的唯一载体 ⇒ 撤掉它时若不把
    // 证据带走，函数级 throws 证据随 entry@ 一起消失 ⇒ IDE 面（hover 的
    // throws 段）的 throws 段缺失 ⇒ hover 与 `nudo check` 的签名尾缀分叉。
    //
    // 证据落在**函数级**承载位 `analysis.entryThrowsAbs`，**不并进**调用点见证的
    // `throwsAbs`：后者语义是「**这条见证自己**观测到的抛」（调用点 = 这次调用
    // 抛了什么）。并进去 ⇒ 不抛的调用被标成「可能抛」⇒ 草稿面（按「这次调用抛了
    // 吗」筛返回义务）丢返回义务 ⇒ **契约产物变弱**（假绿方向）。
    const entryThrowsAbs = entry.entryCase.throwsAbs;
    entry.candidate.analysis.entryOnly = false;
    // 「没有契约根且无调用点域」在有调用点域后不再成立 ⇒ 撤掉该 info
    const di = env.diagnostics.findIndex(
      (d) =>
        d.code === DIAG.contractEntryOnly &&
        d.message.includes(`export '${name}'`),
    );
    if (di >= 0) env.diagnostics.splice(di, 1);
    // 重结算：先按身份撤掉上一轮合成的见证，再按**当前全部**记录重合成
    // （BUG-022）。撤掉旧的而不是增量追加：`call@symbolic` 聚合的宽度取决于
    // 记录全集（`callSiteBudget` 之外的余量），只追加会留下按旧前缀算出的
    // 聚合；而且见证名/顺序也随之稳定（同一份证据 ⇒ 同一批见证）。
    const prior = entry.synthesized;
    if (prior && prior.length > 0) {
      for (let i = cases.length - 1; i >= 0; i--) {
        if (prior.includes(cases[i]!)) cases.splice(i, 1);
      }
    }
    const synthesizedBefore = cases.length;
    synthesizeCallSiteCases(
      env,
      entry.candidate,
      records,
      analysisConfig(findProjectConfig(dirname(env.filePath))?.config).callSiteBudget,
    );
    entry.synthesized = cases.slice(synthesizedBefore);
    // 函数级 throws 域落在**函数级**承载位（不并进调用点见证的 throwsAbs ——
    // 那是「这条见证自己观测到的抛」；见上面注释里的口径说明）。
    // 两份证据都是 never ⇒ 无证据 ⇒ **不写**（保持「无证据 ⇒ 不写 throws never」）。
    const merged = unionThrowsAbs(entry.candidate.analysis.entryThrowsAbs, entryThrowsAbs);
    if (merged) entry.candidate.analysis.entryThrowsAbs = merged;
  }
}

/**
 * 调用记录是否指向候选 `name`：名字路（调用处可见名 / 定义处导出名）、默认
 * 导出路（记录的导出名是 `"default"`，候选用的是本地函数名）、别名路（re-export
 * 链上的后续导出名），可选的模块路（`module.exports = function` 单导出文件被
 * 任意转发名调用）。模块归属（targetModule / fnModule）由调用方先判，两者正交。
 *
 * 见证合成（主流程 / entry-only 结算 / 已固化见证重合成）、契约执法、
 * `--both-paths` 提示共用这一份判据——此前各持一份三支副本，默认导出分支只在
 * 契约执法那份里 ⇒ 同一条记录执法面能归因、见证面丢弃。
 */
export function callRecordRoutesTo(
  r: CallRecord,
  name: string,
  opts: { defaultExportName?: string; singleExportHit?: boolean } = {},
): boolean {
  return (
    r.fnName === name ||
    r.targetExport === name ||
    (opts.defaultExportName !== undefined &&
      opts.defaultExportName === name &&
      r.targetExport === "default") ||
    (r.targetAliases?.includes(name) ?? false) ||
    (opts.singleExportHit === true && (r.fnModule !== undefined || r.targetModule !== undefined))
  );
}

/** 记录是否指向本文件里的候选（模块归属 + 名字路；与主流程同口径）。 */
function recordMatchesCandidate(
  r: CallRecord,
  name: string,
  currentModulePath: string,
  routes: { defaultExportName?: string; singleExportHit?: boolean } = {},
): boolean {
  const targetsThisFile =
    r.targetModule === undefined ||
    normalizeModulePath(r.targetModule) === currentModulePath;
  if (!targetsThisFile) return false;
  return callRecordRoutesTo(r, name, routes);
}

/** 模块路径归一（realpath 对齐符号链接；读不到时回落原路径）。 */
function normalizeModulePath(p: string): string {
  try {
    return realpathSync(resolve(p));
  } catch {
    return resolve(p);
  }
}

/**
 * 调用点见证名（命名规则；service 侧与 LSP 侧共用同一口径）：
 *
 * - 调用点在本文件内 → `call@L<行号>`。行号在被分析文件里**可核对**，
 *   且与既有已固化名字**兼容**（不引起 freeze 抖动）。
 * - 调用点在别的文件（`--from` 使用现场）→ `call@<现场文件相对路径>:L<行号>`。
 *   名字自带**来源限定** ⇒ 两个现场文件在同一行调用同一函数不再撞名；
 *   行号落在**具名文件**里可核对，不再指向被分析文件里的无关行。
 */
export function callsiteCaseName(
  rec: CallRecord,
  analyzedFilePath: string,
  fallbackLine: number,
): string {
  const line = rec.callLoc?.line ?? fallbackLine;
  const site = (rec as CallSiteRecord).callSiteFile;
  if (site === undefined) return `call@L${line}`;
  return `call@${siteLabel(analyzedFilePath, site)}:L${line}`;
}

/**
 * 同一行多个调用点 ⇒ 见证名加**列维度**（`call@L6C10`）使「见证名 = 调用点
 * 身份」在同文件同行上依然成立（Bug 070）。只对撞名的记录加列，唯一名保持
 * 原格式（既有固化见证名不漂移）。列缺失（合成记录 / 历史记录）时退回序号。
 */
export function disambiguateCallsiteNames(
  records: CallRecord[],
  analyzedFilePath: string,
  fallbackLine: number,
): string[] {
  const base = records.map((r) => callsiteCaseName(r, analyzedFilePath, fallbackLine));
  const counts = new Map<string, number>();
  for (const n of base) counts.set(n, (counts.get(n) ?? 0) + 1);
  const used = new Set<string>();
  return base.map((n, i) => {
    if ((counts.get(n) ?? 0) <= 1) return n;
    const col = records[i]?.callLoc?.column;
    let cand = col !== undefined ? `${n}C${col}` : n;
    let k = 2;
    while (used.has(cand)) cand = `${n}#${k++}`;
    used.add(cand);
    return cand;
  });
}

/** 现场文件相对被分析文件的路径（POSIX 分隔；树外退到 basename）。 */
function siteLabel(analyzedFilePath: string, site: string): string {
  try {
    const rel = relative(dirname(analyzedFilePath), site);
    if (rel && !rel.startsWith("..") && !isAbsolutePath(rel)) return rel.split(sep).join("/");
    if (rel) return rel.split(sep).join("/");
  } catch {
    /* 路径不可比 → 退 basename */
  }
  const base = site.split(/[\\/]/).pop();
  return base && base.length > 0 ? base : site;
}

function isAbsolutePath(p: string): boolean {
  return p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p);
}

/**
 * 引擎的 `undefined` 值：`unknown` 形状 + `lit` term（引擎没有独立的 undef
 * 形状）。它是一个**确定的返回值**，与「求值没给出值域」的 bare unknown
 * 只差一个 term。
 */
function isUndefinedLiteralAbs(a: Abs): boolean {
  return a.shape.k === "unknown" && a.term?.op === "lit" && a.term.value === undefined;
}

/** bare unknown：`unknown` 形状且没有 term ⇒ 求值没有给出值域（推断失败 / 不透明）。 */
function isBareUnknownAbs(a: Abs): boolean {
  return a.shape.k === "unknown" && !a.term;
}

/**
 * 弱未知：bare unknown **或** `undefined` 值。只给「这次求值有没有给出可用的
 * 值域」取保守口径的位置用（指令见证 / 重求值闸门 / 聚合见证）；入口兜底
 * 与类方法派发认 `undefined` 值为有效结果。
 */
function isWeakUnknownAbs(a: Abs): boolean {
  return a.shape.k === "unknown" && (!a.term || isUndefinedLiteralAbs(a));
}

/**
 * 本地名 → 导出槽的入口求值：`export default f` / `export { f as default }` /
 * `export { f as g }` 的入口名是**本地名**，而求值导出表的键是**导出槽名**
 * ⇒ 按入口名（及其 assignedName 回退名）求值都落空。这里按 core 的导出槽
 * 解析器（`resolveExportSlotCall`，与 check 面同一实现）把本地名换成槽名再
 * 派发一次；解析不到 / 槽不在导出表 ⇒ undefined（调用方继续既有回落）。
 *
 * mock 仍按**本地名**的作用域选（同名 `@nudo:mock` 各归各函数）：先选出本
 * 函数那一份再交 tryEvalCallFull（作用域选择幂等）。
 */
function entryCallViaExportSlot(
  source: string,
  filePath: string,
  localName: string,
  args: Abs[],
  opts: {
    envNames?: string[];
    mocks?: Record<string, Abs>;
    loadModule?: AnalyzeLoadModule;
    depKey?: string | null;
    thisArg?: Abs;
  },
): ReturnType<typeof tryEvalCallFull> {
  let exports: Record<string, unknown> | undefined;
  try {
    exports = tryRunEval(source, filePath, {
      envNames: opts.envNames,
      ...(opts.mocks ? { mocks: opts.mocks } : {}),
      ...(opts.loadModule ? { loadModule: opts.loadModule } : {}),
      ...(opts.depKey !== undefined ? { depKey: opts.depKey } : {}),
    })?.exports;
  } catch {
    return undefined;
  }
  if (!exports) return undefined;
  const slot = resolveExportSlotCall(parseSource(source), localName, exports);
  // cjs-member 形态（`module.exports = { m }` 的成员）由 tryEvalCallFull 自己派发。
  if (slot === undefined || slot.kind === "cjs-member") return undefined;
  return tryEvalCallFull(source, filePath, slot.key, args, {
    envNames: opts.envNames,
    mocks: opts.mocks,
    collectMemberDiags: true,
    collectCalls: true,
    ...(opts.thisArg ? { thisArg: opts.thisArg } : {}),
    ...(opts.loadModule ? { loadModule: opts.loadModule } : {}),
    depKey: opts.depKey,
  });
}

/**
 * 类构造器的入口实参 = 构造器形参的**声明域**（`.ts` 的形参注解 / 无注解
 * 默认值的初始化式 / `?` 位的 `undefined` 臂 / rest），与函数入口的 entry@
 * 实参、core 桥的构造实参同走 `buildEntryDomain` 这一个入口域实现。
 *
 * 恒 `any` 播种会让参数属性失域（`this.x = x` 写进 any）⇒ 读构造器参数的
 * 方法退成 `number | string` / `unknown`，而同一份源码的 check 面与 tsc
 * 都是 `number`。类在本文件入口表里查不到（依赖模块的类 / 非顶层类）⇒
 * undefined，调用方回落 any 播种。
 */
function ctorArgAbsListOf(
  source: string,
  filePath: string | undefined,
  clsName: string,
): Abs[] | undefined {
  const ast = parseSource(source);
  const clsNode = classNodeOfName(ast, clsName);
  if (!clsNode) return undefined;
  const ctorNode = classConstructorNodeOf(ast, clsNode);
  if (!ctorNode) return [];
  return buildEntryDomain(clsName, source, extractFormals(ctorNode, source), {
    paramNodes: (ctorNode as { params?: unknown[] }).params,
  }).args;
}

// ---------------------------------------------------------------------------
// 值通道 fn Abs 的签名补全
//
// 返回位置 / 对象成员里的函数表达式（`return (x) => x + n`）与具名函数引用
// （`return inner`）是**值通道**里的函数值：转译出的闭包（`$fnVal`）只带
// 源码注解给出的形参面，模块函数声明在值位置是宿主函数门面（只有元数）⇒
// 都没有返回位 ⇒ dts 的 fn 分支只能发布 `(x: number) => unknown` /
// `(arg0: unknown) => unknown`。
//
// 补全的实现与 `nudo check` 同源：core 的 `createFnReturnTrials`（按声明的
// 形参域对这个函数值做一次合成调用，返回值域打 `observed` 来源就地写进 fn
// shape 的 `returnType`——与调用出口 `refineFnReturnType` 同一口径）。本文件
// 只负责两件事：声明域从哪来、什么时候做。
//
// **什么时候做：本文件全部求值结束之后**（orchestrate 末尾 flush）。合成调用
// 执行的是真函数体，闭包捕获的模块级状态会被它改动；落在求值之间的话，后面
// 入口 / 指令见证读到的就是被改过的状态（同一份源码的见证随补全漂移，带期望
// 的 `@nudo:case` 甚至会假红）。
//
// **代价：落账面上凡是由见证 Abs 派生的东西都要在补全之后重算。** 各漏斗在
// 落账处登记刷新闭包（无损 Abs 文本 / 聚合结构 / 期望判定）；刷新里新落的
// 诊断按登记时的位置插回（输出顺序 = 源码顺序）。
// ---------------------------------------------------------------------------

/** 一次文件分析的返回位补全会话（orchestrate 末尾 flush，见文件头）。 */
export type FnReturnTrialQueue = {
  trials: FnReturnTrials;
  /** 待补全的见证值（按 Abs 身份去重；flush 按登记顺序补全） */
  values: Abs[];
  /** `values` 的身份索引（`hasPendingFnReturnTrials` 按身份查） */
  valueIds: WeakSet<object>;
  /**
   * 补全之后要重算的落账面。`refresh` 就地改它登记的对象（Abs 文本 / 聚合
   * 结构 / 提示标签），新落的诊断推进 `env.diagnostics` 后由 flush 截下来、
   * 插回登记时的位置（补全发生在所有落账之后，不插回去就排到文件末尾）。
   * `owner` 是这段落账面所属的函数：新落的诊断要进它的逐函数快照（否则命中
   * 回放的那一轮少这几条）。
   */
  deferred: {
    refresh: () => void;
    owner: FunctionAnalysis | undefined;
    diagAnchor: { at: number; after: Diagnostic | undefined } | undefined;
  }[];
};

/** 诊断数组的插入锚：当时的长度 + 最后一条（flush 时按对象身份重定位）。 */
function diagAnchorOf(diagnostics: readonly Diagnostic[]): {
  at: number;
  after: Diagnostic | undefined;
} {
  return { at: diagnostics.length, after: diagnostics[diagnostics.length - 1] };
}

function fnReturnTrialQueueOf(env: UncachedCaseEnv): FnReturnTrialQueue {
  let q = env.fnReturnTrials;
  if (q === undefined) {
    q = {
      trials: createFnReturnTrials({
        // 宿主函数门面（`return inner`：只有名字 + 元数）的声明域 = 同名顶层
        // 函数的入口域（与 entry@ / 构造实参同走 buildEntryDomain）
        declaredArgsOf: (name, arity) => {
          if (name === undefined) return undefined;
          const node = fnSigTopLevelFnNode(env.source, name);
          if (!node) return undefined;
          const declared = entryArgAbsListOf(node, env.source, name, env.filePath);
          return declared.length < arity
            ? undefined
            : { args: declared.slice(0, arity), names: extractParamNames(node) };
        },
      }),
      values: [],
      valueIds: new WeakSet<object>(),
      deferred: [],
    };
    env.fnReturnTrials = q;
  }
  return q;
}

/**
 * 登记一条见证值：它里面的值通道函数值在本文件全部求值结束后补全返回位。
 * 返回它是否确有待补的函数值——落账处据此把由这个值派生的文本 / 判定推迟到
 * 补全之后（`deferUntilFnReturnTrials`）。
 */
export function registerFnReturnTrials(a: Abs | undefined, env: UncachedCaseEnv): boolean {
  if (!a) return false;
  const q = fnReturnTrialQueueOf(env);
  if (!q.trials.hasPending(a)) return false;
  if (!q.valueIds.has(a)) {
    q.valueIds.add(a);
    q.values.push(a);
  }
  return true;
}

/** 这些值里是否有登记过的待补全值（同一条 Abs 身份）。 */
export function hasPendingFnReturnTrials(
  env: UncachedCaseEnv,
  values: readonly (Abs | undefined)[],
): boolean {
  const q = env.fnReturnTrials;
  return q !== undefined && values.some((v) => v !== undefined && q.valueIds.has(v));
}

/**
 * 把一段落账面推迟到补全之后重算（就地改登记时的对象）。`refresh` 若落诊断，
 * 用 `diagAnchorOf(diagnostics)` 给出插入锚。
 */
export function deferUntilFnReturnTrials(
  env: UncachedCaseEnv,
  owner: FunctionAnalysis | undefined,
  diagAnchor: { at: number; after: Diagnostic | undefined } | undefined,
  refresh: () => void,
): void {
  fnReturnTrialQueueOf(env).deferred.push({ refresh, owner, diagAnchor });
}

/** 补全后新落的诊断及其所属函数（orchestrate 并进该函数的逐函数快照）。 */
export type FnReturnTrialDiags = { owner: FunctionAnalysis | undefined; diags: Diagnostic[] };

/**
 * 补全本文件登记的全部见证值，再重算推迟的落账面；返回刷新新落的诊断。
 * 调用点唯一：orchestrate 末尾、全部求值结束之后、逐函数快照落盘之前
 * （快照按对象身份带诊断 / 提示——刷新后的对象必须就是快照里的对象）。
 */
export function flushFnReturnTrials(env: UncachedCaseEnv): FnReturnTrialDiags[] {
  const q = env.fnReturnTrials;
  if (q === undefined) return [];
  const diagnostics = env.diagnostics;
  const produced: FnReturnTrialDiags[] = [];
  /** 每个锚点后已插回的条数（同一锚的多段刷新按登记顺序依次排在其后） */
  const insertedAfter = new Map<Diagnostic, number>();
  for (const v of q.values) q.trials.complete(v);
  for (const d of q.deferred) {
    const before = diagnostics.length;
    d.refresh();
    const list = diagnostics.splice(before);
    if (list.length === 0) continue;
    produced.push({ owner: d.owner, diags: list });
    // 插回登记时的位置：按前一条诊断的对象身份重定位（期间可能有诊断被撤掉，
    // 下标会漂）；锚点不在了才退回登记时的下标
    const after = d.diagAnchor?.after;
    let at = d.diagAnchor?.at ?? diagnostics.length;
    if (after !== undefined) {
      const i = diagnostics.indexOf(after);
      if (i >= 0) {
        at = i + 1 + (insertedAfter.get(after) ?? 0);
        insertedAfter.set(after, at - i - 1 + list.length);
      }
    }
    diagnostics.splice(Math.min(at, diagnostics.length), 0, ...list);
  }
  return produced;
}

let topLevelFnNodeCache: { source: string; fns: Map<string, Node> } | undefined;

/** 本文件顶层函数声明 / 函数值常量的函数节点（按名；别名槽与成员不算）。 */
function fnSigTopLevelFnNode(source: string, name: string): Node | undefined {
  if (topLevelFnNodeCache?.source !== source) {
    const fns = new Map<string, Node>();
    for (const entry of collectTopLevelFunctions(parseSource(source))) {
      if (entry.noDeclaration || entry.name.includes(".")) continue;
      const node = resolveFunctionNode(entry.node);
      if (
        node.type === "FunctionDeclaration" ||
        node.type === "FunctionExpression" ||
        node.type === "ArrowFunctionExpression"
      ) {
        if (!fns.has(entry.name)) fns.set(entry.name, node);
      }
    }
    topLevelFnNodeCache = { source, fns };
  }
  return topLevelFnNodeCache.fns.get(name);
}

/**
 * 类方法（`C.m`）的见证派发。
 *
 * 源码里没有名为 `C.m` 的可调用表达式 ⇒ 以点号名调用必然失败 ⇒ 见证结果
 * 恒 unknown ⇒ 任何期望都必假红。这里按「类 Abs → $new（构造实参 = 构造器
 * 形参的声明域，见 ctorArgAbsListOf）→ 原型方法槽 $invoke」链直接派发见证
 * 调用；静态方法走「类 Abs → $invoke（静态槽）」。判不出（类不可见 / 派发
 * 失败）时返回 undefined，由调用方回落既有 unknown 路径（诚实：判不了就说
 * 判不了）。
 */
function evalClassMethodWitness(
  source: string,
  filePath: string,
  dottedName: string,
  args: Abs[],
  opts: {
    envNames?: string[];
    mocks?: Record<string, Abs>;
    loadModule?: AnalyzeLoadModule;
    depKey?: string | null;
  },
): Abs | undefined {
  const dot = dottedName.indexOf(".");
  if (dot <= 0) return undefined;
  const clsName = dottedName.slice(0, dot);
  const memberPath = dottedName.slice(dot + 1);
  const explicitStatic = memberPath.startsWith("static.");
  const methodName = explicitStatic ? memberPath.slice("static.".length) : memberPath;
  if (!methodName) return undefined;
  let clsAbs: Abs | undefined;
  try {
    const run = tryRunEval(source, filePath, {
      envNames: opts.envNames,
      // 类方法见证**不经过** tryEvalCallFull / tryEvalAbsFull（它自己拿类 Abs
      // 再派发方法槽）⇒ mock 作用域选择必须在这里自己做：作用域名是点号名
      // （`C.m`，与指令作用域同名，directive-scan 的 binding name 口径）。
      ...(opts.mocks ? { mocks: mockScopeSelected(opts.mocks, dottedName) } : {}),
      ...(opts.loadModule ? { loadModule: opts.loadModule } : {}),
      ...(opts.depKey !== undefined ? { depKey: opts.depKey } : {}),
    });
    // BUG-153：`export default class C` 的导出槽是 `default`，本地名 `C`
    // 不在导出表里（ESM 语义）。旧实现按本地名直查 ⇒ default 类的实例方法
    // 见证全部拿不到类 Abs ⇒ 返回域塌 unknown，而同一文件 check 签名面
    // 是精确的。本地名 → 导出槽（含 default / `export { C as default }`）
    // 走与 generalize / check 同一解析器。
    const exports = run?.exports;
    let exported = exports?.[clsName] as unknown;
    if (!(exported && typeof exported === "object" && "shape" in (exported as object)) && exports) {
      const slot = resolveExportSlotCall(parseSource(source), clsName, exports);
      if (slot?.kind === "default" || slot?.kind === "named") {
        exported = exports[slot.key];
      }
    }
    if (exported && typeof exported === "object" && "shape" in (exported as object)) {
      clsAbs = exported as Abs;
    }
  } catch {
    return undefined;
  }
  if (!clsAbs) return undefined;
  const spec = getEvalClass(clsName);
  // 沿 superClass 链取成员（注册表按 own 记；`extends null` / 宿主父类到链尾止）。
  const chain: EvalClassSpec[] = [];
  for (let s: EvalClassSpec | undefined = spec; s && !chain.includes(s); ) {
    chain.push(s);
    s = s.superSpec ?? (s.superName ? getEvalClass(s.superName) : undefined);
  }
  // getter 入口（访问器普查名 `C.prop`）：返回位是**读属性**的结果 ⇒ `$get`
  // 而不是 `$invoke`（setter 不是入口）。继承读由 `$get` 自己走原型链。
  const has = (pick: (s: EvalClassSpec) => boolean): boolean => chain.some(pick);
  const getter = has((s) => Boolean(s.accessors?.[methodName]?.get) || Boolean(s.staticAccessors?.[methodName]?.get));
  const dispatch = (recv: Abs): Abs | undefined => {
    try {
      const r = getter ? $get(recv, methodName) : $invoke(recv, methodName, args);
      // 失败 = bare unknown（求值没给出值域）或 never（抛；本派发没有 throws
      // 通道）。`undefined` 值（unknown 形状 + lit term）是**确定的返回值**：
      // 无返回 / `return undefined` 的方法与模块级函数同发布 `undefined`——
      // 此前按 `shape.k === "unknown"` 一并丢弃 ⇒ 回落 bare unknown ⇒ dts 发
      // `unknown`（消费方 `const v: void = z.noRet()` 假红）。
      if (!r || isBareUnknownAbs(r) || r.shape.k === "never") return undefined;
      return r;
    } catch {
      return undefined;
    }
  };
  const fileAst = parseSource(source);
  const dispatchStates = (witness: { states: Abs[]; collapsed: boolean }): Abs | undefined => {
    if (witness.collapsed) return undefined;
    let out: Abs | undefined;
    let unknownArm = false;
    for (const state of witness.states) {
      const r = dispatch(state);
      if (r === undefined) {
        unknownArm = true;
        continue;
      }
      out = out === undefined ? r : joinAbs(out, r);
    }
    if (unknownArm) return undefined;
    return out;
  };
  const staticStates = () =>
    classWitnessStates(clsAbs!, clsAbs!, clsName, {
      targetMember: methodName,
      static: true,
      cloneBase: true,
      omitCollapsedState: true,
      file: fileAst,
      source,
    });
  // 静态成员：类 Abs 上的静态槽（链上有静态方法 / 静态 getter 且没有同名实例
  // 成员时优先——与 check 面 `classMethodIsStatic` 的链上口径一致，否则继承的
  // 静态成员在实例接收者上读成 `undefined`，两面不同源）。
  const staticOwn = has((s) => Boolean(s.staticMethods?.[methodName]) || Boolean(s.staticAccessors?.[methodName]?.get));
  const instanceOwn = has((s) => Boolean(s.methods?.[methodName]) || Boolean(s.accessors?.[methodName]?.get));
  if (explicitStatic) return dispatchStates(staticStates());
  if (staticOwn && !instanceOwn) return dispatchStates(staticStates());
  // 实例方法：类 Abs → $new → 原型方法槽。构造实参 = 构造器形参的声明域；
  // 类节点查不到时按元数回落 any 播种。
  const ctorArity = Math.max(0, (spec?.ctor?.length ?? 1) - 1);
  const ctorArgs = ctorArgAbsListOf(source, filePath, clsName);
  try {
    const inst = $new(clsAbs, ctorArgs ?? Array.from({ length: ctorArity }, () => anyAbs));
    const witness = classWitnessStates(inst, clsAbs, clsName, {
      targetMember: methodName,
      omitCollapsedState: true,
      file: fileAst,
      source,
    });
    const r = dispatchStates(witness);
    if (r) return r;
  } catch {
    /* 构造失败 → 退到静态槽派发 */
  }
  // 静态方法兜底（注册表未登记 / 同名歧义）。
  return dispatchStates(staticStates());
}

/**
 * 对象字面量 getter 入口的见证派发：源码里没有名为 member 的可调用表达式
 * （`api.double` 是属性读，不是函数调用）⇒ `tryEvalCallFull` 按名求值落空。
 * 按求值导出表找持有该访问器的对象 Abs，以 `$get` 读属性（getter 体的接收者
 * 即宿主对象，与对象方法 this 同口径）。
 */
function evalObjectAccessorWitness(
  source: string,
  filePath: string,
  fnName: string,
  opts: {
    envNames?: string[];
    mocks?: Record<string, Abs>;
    loadModule?: AnalyzeLoadModule;
    depKey?: string | null;
  },
): Abs | undefined {
  try {
    const run = tryRunEval(source, filePath, {
      envNames: opts.envNames,
      ...(opts.mocks ? { mocks: mockScopeSelected(opts.mocks, fnName) } : {}),
      ...(opts.loadModule ? { loadModule: opts.loadModule } : {}),
      ...(opts.depKey !== undefined ? { depKey: opts.depKey } : {}),
    });
    const exports = run?.exports;
    if (!exports) return undefined;
    const receivers: Abs[] = [];
    const seen = new Set<Abs>();
    for (const v of Object.values(exports)) {
      if (!isAbsVal(v)) continue;
      const recv = v as Abs;
      if (recv.shape.k !== "obj" || seen.has(recv)) continue;
      if (lookupObjAccessor(recv, fnName)?.get === undefined) continue;
      seen.add(recv);
      receivers.push(recv);
    }
    if (receivers.length === 0) return undefined;
    const results: Abs[] = [];
    for (const recv of receivers) {
      try {
        const r = $get(recv, fnName);
        if (r.shape.k === "never") return neverAbs;
        if (r.shape.k === "unknown" && !r.term) continue;
        results.push(r);
      } catch (e) {
        if (isNudoThrow(e)) return neverAbs;
      }
    }
    if (results.length === 0) return undefined;
    return results.length === 1 ? results[0]! : results.reduce((acc, r) => joinAbs(acc, r));
  } catch {
    return undefined;
  }
}

/** 入口 / case 见证求值：对象 getter 入口优先走 `$get`（不是 `$invoke`）。 */
function objectGetterWitnessOf(
  source: string,
  filePath: string | undefined,
  fnName: string,
  opts: {
    envNames?: string[];
    mocks?: Record<string, Abs>;
    loadModule?: AnalyzeLoadModule;
    depKey?: string | null;
  },
): Abs | undefined {
  if (!filePath) return undefined;
  if (!objectAccessorGetterEntryOf(parseSource(source), fnName)) return undefined;
  return evalObjectAccessorWitness(source, filePath, fnName, opts);
}

/**
 * Resolve one function's effective contract through the per-analysis core
 * contract session (Bug 921). Options and fingerprints are per-env constants:
 * every case/entry call shares one full-key session entry, so the sidecar
 * module executes once and cached diagnostics are replayed rather than stolen.
 *
 * ⚠ `nudo:contract-load` diagnostics are not reported here: entry still turns
 * them into error diagnostics with the existing range/text.
 */
function effectiveContractMemoOf(env: UncachedCaseEnv, fnName: string): EffectiveContractMemo {
  let state = env.contractSession;
  if (state === undefined) {
    const proj = findProjectConfig(dirname(env.filePath));
    const autoBind = contractConfig(proj?.config).autoBind;
    state = {
      opts: {
        loadModule: env.loadModule ?? defaultLoadModule,
        fromFile: env.filePath,
        ...(autoBind === false ? { autoBind: false } : {}),
        ...(proj?.projectDir ? { projectDir: proj.projectDir } : {}),
      },
      fingerprintsRegistered: false,
    };
    env.contractSession = state;
  }
  if (!state.fingerprintsRegistered) {
    state.fingerprintsRegistered = true;
    registerServiceContractFingerprints(env.source, state.opts, {
      depsFp: env.fnDepSeg,
    });
  }
  const contractSince = contractDiagCount();
  const resolution = resolveServiceContractWithDiags(env.source, fnName, state.opts);
  // Preserve the historical ownership: drain this resolution's increment from
  // the scoped channel (cached hits replay consumed diagnostics into it), then
  // let the entry path report contract-load errors exactly once.
  takeContractDiagsSince(contractSince);
  return {
    eff: resolution.eff,
    loadDiags: resolution.diags.filter((d) => d.code === DIAG.contractLoad),
  };
}

/**
 * 本函数**已申报的有意抛**（Bug 921）：与 check 面**同口径**
 * ——`packages/core/src/algebra/check.ts` 的 entry 面 / L2 面：
 * `extractDeclaredThrows(source, name) ?? effectiveContract(name)?.throws?.kinds`
 * → `filterGateThrows(effects, declared, ignore)`。
 *
 * 源码申报（`@nudo:throws` / case `!! throws`）优先；源码没申报才回落侧车
 * `fn.throws`（同 check 面的 `??` 口径：源码申报在场时，check 面**不**再看侧车）。
 */
function declaredThrowsKinds(env: UncachedCaseEnv, fnName: string): string[] | "*" | undefined {
  const src = extractDeclaredThrows(env.source, fnName);
  if (src !== undefined) return src;
  return effectiveContractMemoOf(env, fnName).eff?.throws?.kinds;
}

/**
 * 观测到的抛是否**全部**被「已申报的有意抛」覆盖（Bug 921）。
 *
 * 口径与 check 面 `filterDeclaredThrows` 一致：`declared === "*"` ⇒ 全覆盖；
 * 数组 ⇒ 按 kind 覆盖（`Error` 申报盖住整个 Error 族）；未申报 / 未覆盖 ⇒ 不豁免。
 */
function declaredThrowsCover(throwsAbs: Abs, env: UncachedCaseEnv, fnName: string): boolean {
  let declared: string[] | "*" | undefined;
  try {
    declared = declaredThrowsKinds(env, fnName);
  } catch {
    // 读侧车失败（诊断不得打断分析）⇒ 不豁免（保守：照报 may-throw）
    return false;
  }
  if (declared === undefined) return false;
  if (declared === "*") return true;
  const kinds = throwAbsToKinds(throwsAbs);
  if (kinds.length === 0) return false;
  return kinds.every((kind) => throwsKindCovered(kind, declared));
}

export function evaluateCaseDirectives(
  env: UncachedCaseEnv,
  fn: CaseDirectiveTarget,
): void {
  const {
    source,
    filePath,
    envNames,
    envGlobals,
    seeds,
    loadModule,
    fnDepSeg,
    evalHosted,
    selfContained,
    pushMemberDiag: pushBMemberDiag,
    diagnostics,
    caseHints,
    callRecords,
  } = env;
  const { fnLoc, analysis, caseDirectives, caseIdxsToRun, activeCaseIdx } = fn;
    for (const ci of caseIdxsToRun) {
      const directive = caseDirectives[ci]!;

      let caseAbs: Abs | undefined;
      let caseThrowsAbs: Abs | undefined;
      let caseThrowLoc: SourceLocation | undefined;

      if (filePath) {
        const caseArgsAbs = directive.argsAbs;
        const getterAbs = objectGetterWitnessOf(source, filePath, fn.name, {
          envNames,
          mocks: mockSeedsToAbsMocks(seeds),
          ...(loadModule ? { loadModule } : {}),
          depKey: fnDepSeg,
        });
        if (getterAbs) {
          caseAbs = getterAbs;
          caseThrowsAbs = neverAbs;
        }
      }
      if (filePath && !caseAbs) {
        const caseArgsAbs = directive.argsAbs;
        const evalFull = tryEvalCallFull(
          source,
          filePath,
          fn.name,
          caseArgsAbs,
          {
            collectCalls: true,
            envNames,
            mocks: mockSeedsToAbsMocks(seeds),
            ...(loadModule ? { loadModule } : {}),
            depKey: fnDepSeg,
          },
        );
        const res = evalFull?.result;
        const weakUnknown = !!res && isWeakUnknownAbs(res);
        const evalOk = !!res && (evalHosted || (!weakUnknown && res.conf !== "opaque"));
        if (evalOk && evalFull) {
          caseAbs = evalFull.result;
          caseThrowsAbs = evalFull.throws;
          for (const d of evalFull.memberDiags ?? []) {
            pushBMemberDiag(d, fnLoc.start.line);
          }
          if (evalFull.calls?.length) {
            const impMap = buildAbsImportLocalMap(source, filePath);
            for (const c of evalFull.calls) {
              callRecords.push(callRecordFromAbsCall(c, impMap));
            }
          }
        } else if (!evalFull && isDottedName(fn.name)) {
          // 类方法（`C.m`）：源码里没有名为 "C.m" 的可调用表达式 ⇒
          // tryEvalCallFull 必然失败 ⇒ 见证恒 unknown（假红）。改走
          // 「类 Abs → $new → 原型方法槽 $invoke」链直接派发见证调用
          // （点号名只作展示名，不作被调表达式）。
          const methodAbs = evalClassMethodWitness(source, filePath, fn.name, caseArgsAbs, {
            envNames,
            mocks: mockSeedsToAbsMocks(seeds),
            ...(loadModule ? { loadModule } : {}),
            depKey: fnDepSeg,
          });
          if (methodAbs) {
            caseAbs = methodAbs;
            caseThrowsAbs = neverAbs;
          }
        }
      }

      if (!caseAbs) {
        if (evalHosted) {
          caseAbs = absUnknown;
          caseThrowsAbs = neverAbs;
        } else {
          const caseArgsAbs = directive.argsAbs;
          // 评审发现 8：absModulesOk 恒真已删——此兜底不再被
          // selfContained 门控（B 模块图对所有源可用）。
          const absFull = tryEvalAbsFull(
            source,
            fn.name,
            caseArgsAbs,
            filePath,
            mockSeedsToAbsMocks(seeds),
            undefined,
            loadModule,
            envNames,
          );
          const weak = !!absFull && isWeakUnknownAbs(absFull.result);
          const absOk =
            !!absFull &&
            !weak &&
            absFull.result.conf !== "opaque" &&
            absFull.throws.shape.k === "never";
          const absThrew =
            !!absFull &&
            !weak &&
            absFull.result.shape.k === "never" &&
            absFull.throws.shape.k !== "never";
          if (absOk) {
            caseAbs = absFull.result;
            caseThrowsAbs = neverAbs;
          } else if (absThrew) {
            caseAbs = absFull!.result; // never
            caseThrowsAbs = absFull!.throws;
            const tl = absFull!.throwLoc;
            if (tl) caseThrowLoc = { start: { ...tl }, end: { ...tl } };
          } else {
            caseAbs = absUnknown;
            caseThrowsAbs = neverAbs;
          }
        }
      }
      if (!caseThrowsAbs) caseThrowsAbs = neverAbs;

      const caseEntry: CaseResult = {
        name: directive.name,
        argAbs: directive.argsAbs,
        abs: caseAbs,
        throwsAbs: caseThrowsAbs,
        throwLoc: caseThrowLoc,
        // 期望值落成可比较形态（实际值已满足谓词时摘掉 pred）——
        // 下游（nudo test 报告面）用 leqAbs 判定，值级语义在此归一。
        expected: directive.expected
          ? comparableExpected(caseAbs, directive.expected)
          : directive.expected,
        source: "directive",
      };
      // 值通道函数值（返回位置的闭包 / 具名函数引用）的返回位在本文件全部
      // 求值结束后才补全 ⇒ 由这个值派生的落账面（无损 Abs 文本 / 见证标签 /
      // 期望判定）先按现值落账，补全后重算
      const pendingTrial = registerFnReturnTrials(caseAbs, env);
      tryAttachIntension(caseEntry, source, fn.name, envGlobals);
      attachAbsToIntension(caseEntry, caseAbs, fn.name);
      if (pendingTrial) {
        deferUntilFnReturnTrials(env, analysis, undefined, () =>
          attachAbsToIntension(caseEntry, caseAbs, fn.name),
        );
      }
      analysis.cases.push(caseEntry);

      if (directive.commentLine) {
        const commentLine = directive.commentLine;
        const labelOf = (): string => {
          const resultStr = caseAbs.shape.k !== "never" ? formatShape(caseAbs) : "";
          const throwStr =
            caseThrowsAbs.shape.k !== "never" ? `throws ${formatShape(caseThrowsAbs)}` : "";
          return [resultStr, throwStr].filter(Boolean).join(" ");
        };

        const judge = (): boolean => {
          let ok = true;
          if (directive.expected) {
            // 值级判定（谓词面）+ 结构判定：number().gt(0) 这类期望不再恒假红
            ok = caseExpectedSatisfied(caseAbs, directive.expected);
            // Bug 950 第三态：引擎**未能推断**实测值（实测 Abs 是 `unknown` /
            // `conf === "opaque"`）⇒ **无法判定**，不是「类型不匹配」
            // ⇒ 记 INFO（与 check 面同事实的 `nudo:opaque-result` 同严重度），
            // **不发** `nudo:case-expected` error。
            // 报告面（`run-test.ts` / `service/test-report.ts`）同步把这类记为
            // `unchecked`（不置红）⇒ 两侧口径一致。
            //
            // ⚠ 判据必须在 `ok` **之外**：期望写成 `any()` 时 `caseExpectedSatisfied`
            // 会借 core `leqAbs` 的「目标放宽 ⇒ 通过」捷径返回 true ⇒ 若只看 `!ok`，
            // 这一支就不会触发 ⇒ 分析面会**静默**，与报告面的 `unchecked` 分叉。
            if (inferenceFailed(caseAbs)) {
              diagnostics.push({
                range: { start: { line: commentLine, column: 0 }, end: { line: commentLine, column: 999 } },
                severity: "info",
                message: `debug "${directive.name}": the engine could not infer the actual value (got ${formatShape(caseAbs)}) — cannot judge the declared expectation ${formatExpected(directive.expected)}`,
                code: DIAG.opaqueResult,
              });
            } else if (!ok) {
              // 期望解析失败 ⇒ 不是「类型不匹配」：用户写下的期望读不懂，
              // 断言按 fail-closed 判红（见 caseExpectedSatisfied）。
              const unparseable = isCaseExpectedParseFailure(directive.expected);
              diagnostics.push({
                range: { start: { line: commentLine, column: 0 }, end: { line: commentLine, column: 999 } },
                severity: "error",
                message: unparseable
                  ? `debug "${directive.name}": the declared expectation could not be parsed, so the case is failed regardless of the actual value (got ${formatShape(caseAbs)})`
                  : `debug "${directive.name}": expected ${formatExpected(directive.expected)}, got ${formatShape(caseAbs)}. The inferred return type does not match the expected type declared in the @nudo:case witness`,
                code: DIAG.caseExpected,
              });
            }
          }
          return ok;
        };

        // 见证标签与期望判定都由 caseAbs 派生 ⇒ 待补全时按现值先落账，补全后
        // 就地重算（对象就是提示台账与逐函数快照里的那一个）
        const hint: CaseHint = { line: commentLine, label: `=> ${labelOf()}`, ok: true };
        if (pendingTrial) {
          deferUntilFnReturnTrials(env, analysis, diagAnchorOf(diagnostics), () => {
            hint.label = `=> ${labelOf()}`;
            hint.ok = judge();
          });
        } else {
          hint.ok = judge();
        }
        caseHints.push(hint);
      }

      const isActive = ci === Math.min(activeCaseIdx, caseDirectives.length - 1);

      if (isActive) {
        if (caseThrowsAbs.shape.k !== "never") {
          // Bug 921：**已申报的有意抛** ⇒ 不发 warning（与 check 面同口径：
          // check.ts 的 entry 面 / L2 面 → `extractDeclaredThrows` →
          // `filterGateThrows`）。此前 case 面只认「抛了就是问题」⇒ 同一份
          // 声明在 `nudo check` 面被承认（0 error）、在 `nudo test` 面照报 ⇒
          // 两个 verb 对同一文件给出**相反裁决**。
          if (!declaredThrowsCover(caseThrowsAbs, env, fn.name)) {
            const throwRange = caseThrowLoc ?? fnLoc;
            const kinds = throwAbsToKinds(caseThrowsAbs);
            const kindsText = kinds.length > 0 ? kinds.join(", ") : formatShape(caseThrowsAbs);
            diagnostics.push({
              range: throwRange,
              severity: "warning",
              message: `Function "${fn.name}" case "${directive.name}" may throw: ${formatShape(caseThrowsAbs)}. If the throw is intentional, declare it with @nudo:throws ${kindsText} or @nudo:case "${directive.name}" (...) !! throws ${kindsText}; otherwise add a try-catch block`,
              code: DIAG.mayThrow,
            });
          }
        }
        // unreachable 诊断已由文件级 collectEvalDiagnostics 统一上报（无 case 级重复扫描）
      }
    }
  // 已固化（`call@` 指令）的函数：把**新**调用点也合成成 callsite 见证，
  // 否则二次 freeze 看不到新增调用点（函数级「已有 case 指令」会吞掉它们）。
  // 只针对「指令名全是 call@」的函数——手写 case 的函数不受影响。
  synthesizeFrozenCallSiteCases(env, fn);
}

/**
 * 已固化函数的**新增**调用点 → callsite 见证（465 症状 3）。
 *
 * 已固化的见证名（`call@<现场>:L<行>`）已在指令里 ⇒ 不重复合成；名字不同的
 * （新增调用点）才合成 ⇒ 二次 freeze 能把新见证追加进源码。
 *
 * 只取**外部**记录（`--from` 现场）：本地调用点的见证名带**本文件行号**，
 * 固化会往文件里插 JSDoc 块 ⇒ 行号漂移 ⇒ 名字对不上已固化的见证 ⇒ 会写出
 * 同一调用点的重复见证。外部现场文件不改 ⇒ 名字稳定 ✔。
 */
function synthesizeFrozenCallSiteCases(env: UncachedCaseEnv, fn: CaseDirectiveTarget): void {
  if (env.publicUncontracted?.has(fn.name)) return;
  const { analysis, caseDirectives } = fn;
  const filePath = env.filePath;
  if (caseDirectives.length === 0) return;
  // 只处理「已固化」：指令名全部是 call@ 形态（手写 case 不动）
  if (!caseDirectives.every((d) => d.name.startsWith("call@"))) return;
  const external = env.externalCallRecords;
  if (!external || external.length === 0) return;
  const budget = analysisConfig(findProjectConfig(dirname(filePath))?.config).callSiteBudget;
  const currentModulePath = normalizeModulePath(filePath);
  const records = dedupeCallRecords(
    external.filter(
      (r) =>
        !isLeakedCallRecord(r) &&
        (normalizeModulePath(r.fnModule ?? r.targetModule ?? "") === currentModulePath) &&
        recordMatchesCandidate(r, fn.name, currentModulePath, {
          defaultExportName:
            defaultExportLocalName(env.source, undefined, filePath) ?? undefined,
        }),
    ),
  );
  if (records.length === 0) return;
  // 已固化的见证名：不再重复合成
  const frozenNames = new Set(caseDirectives.map((d) => d.name));
  const fresh = records.filter(
    (r) => !frozenNames.has(callsiteCaseName(r, filePath, analysis.loc.start.line)),
  );
  if (fresh.length === 0) return;
  // **预算席位**：已固化的**逐点**见证已经占掉的席位。聚合伪见证
  // `call@symbolic` 不是调用点，不占席位（旧版本可能把它写进过源码，这里
  // 也不能把它算成「已覆盖的调用点」）。
  //
  // 旧判据只问「本轮 fresh 自己是否超预算」（`fresh.length > budget`），漏掉
  // 「预算已被既有逐点见证占满」这一半：被折叠掉的逐点见证永远算 fresh ⇒
  // 每轮都被追加进文件（BUG-170）；写进去的集合也从此与 `=update` 的全量
  // 重建（按预算截断）不同 ⇒ 默认档 / `=update` / `health` 红绿乒乓。
  const frozenPrecise = caseDirectives.filter((d) => d.name !== "call@symbolic").length;
  const capacity = budget - frozenPrecise;
  // 没有席位（预算已满）或新调用点本身就要折叠 ⇒ 保守不合成：这两种情况下
  // 分析面会把余量折成 `call@symbolic` 聚合见证，而聚合见证**不可固化成
  // 指令**——`=update` 的全量重建同样只写预算内那批 ⇒ 三面收敛到同一集合。
  if (capacity <= 0 || fresh.length > capacity) return;
  synthesizeCallSiteCases(
    env,
    { name: fn.name, analysis },
    fresh,
    budget,
  );
}

export function synthesizeCallSiteCases(
  env: UncachedCaseEnv,
  candidate: SynthCandidate,
  records: CallRecord[],
  callSiteBudget: number,
): void {
  const { source, filePath, envNames, envGlobals, seeds, loadModule, fnDepSeg, evalHosted } = env;
      // 案例选择偏好：结果有信息量的记录优先（精确/字面量/结构化），
      // unknown 结果的排后——收集顺序里错误路径或 undefined 形态的测试
      // 常排在前面，slice 截断会把 concrete-precise 记录挤掉（hoek clone
      // 的 682 条记录曾由 3 条 undefined 形态占满前 3 席）。
      const informativeness = (r: CallRecord): number => {
        if (r.resultAbs.shape.k === "unknown") return 2;
        if (r.resultAbs.shape.k === "never") return 1;
        return 0;
      };
      // ABS-04：**最外层见证优先**。递归 / 高阶调用会产生「内部」记录：
      // 实参里带自由 term 变元（α 名 / 派生表达式）⇒ 那是求值器在函数体
      // 里看到的一次内部调用，不是用户写的调用点。预算截断只应截掉这些
      // 内部记录，不得把最外层（具体实参）的精确见证挤出。
      const hasFreeVars = (r: CallRecord): boolean =>
        r.argAbs.some((a) => {
          try {
            return collectAbsFreeVars(a).size > 0;
          } catch {
            return true;
          }
        });
      // 预计算排序键（每条记录只走一次 Abs 遍历；排序比较里反复全图遍历
      // 在大调用集上会放大到 O(n log n · |Abs|)）
      const ordered = records
        .map((r, i) => ({
          r,
          i,
          info: informativeness(r),
          free: hasFreeVars(r) ? 1 : 0,
        }))
        .sort((a, b) => a.info - b.info || a.free - b.free || a.i - b.i)
        .map(({ r }) => r);
      const precise = ordered.slice(0, callSiteBudget);
      // 见证名 = 调用点身份（Bug 070）：同一行的两个调用点此前都叫 `call@L6`
      // ⇒ 一个现场的见证凭空消失 / 固化后两条同名指令。只对**撞名**的那些
      // 记录追加列维度（唯一名保持原格式 ⇒ 既有固化名字不漂移）。
      const caseNames = disambiguateCallsiteNames(
        precise,
        filePath,
        candidate.analysis.loc.start.line,
      );
      for (const [idx, rec] of precise.entries()) {
        // Abs 重求值仅在更有信息量时覆盖（不破坏 mock/callsite 精确结构）
        let absRaw: Abs | undefined;
        let absResult: Abs | undefined;
        if (rec.resultAbs.shape.k !== "never" && rec.argAbs.length > 0) {
          absRaw = tryEvalAbsRaw(source, candidate.name, rec.argAbs, filePath, mockSeedsToAbsMocks(seeds), undefined, loadModule, envNames);
          if (absRaw) {
            if (absIsBetter(absRaw, rec.resultAbs)) {
              absResult = absRaw;
            }
          }
        }
        // 记录自带的无损结果 Abs：重求值失败/跳过时作兜底（evaluator 产物）
        if (!absRaw && rec.resultAbs.shape.k !== "never") {
          absRaw = rec.resultAbs;
        }
        // 见证值 = 闸门后的值（重求值只在「更有信息量」时替换观测值）。
        // 观测值是**调用现场语境**下的真值；重求值跑在**被分析文件语境**里
        // （模块状态不同 ⇒ 值可能不同），不得越过闸门覆盖观测值。
        const caseAbs = absResult ?? rec.resultAbs;
        // 值通道函数值（返回位置的闭包 / 具名函数引用）的返回位在本文件全部
        // 求值结束后才补全 ⇒ 无损 Abs 文本先按现值落账，补全后重算
        const pendingTrial = registerFnReturnTrials(caseAbs, env);
        const caseResult: CaseResult = {
          name: caseNames[idx]!,
          argAbs: [...rec.argAbs],
          abs: caseAbs,
          throwsAbs: rec.throwsAbs,
          source: "callsite",
        };
        tryAttachIntension(caseResult, source, candidate.name, envGlobals);
        // 挂**闸门后**的值（caseAbs），不挂重求值原值：后者会在闸门判定
        // 「观测值已足够精确」时用**目标语境**的值覆盖**现场语境**的观测值
        // （模块状态不同时值不同 ⇒ 报告出的调用点真值与实际调用结果矛盾）。
        if (absRaw) attachAbsToIntension(caseResult, caseAbs, candidate.name);
        if (pendingTrial && absRaw) {
          deferUntilFnReturnTrials(env, candidate.analysis, undefined, () =>
            attachAbsToIntension(caseResult, caseAbs, candidate.name),
          );
        }
        // 单一见证名只出现一次（Bug 170）：外部调用点可能被两条合成路径各自
        // 变成 case（已固化的 directive 见证 + 主候选循环的 callsite 见证）
        // ⇒ 台账里同名两条、人类面打印两遍、`summary.cases` 重复计数。
        // 追加端统一查重（含 directive 来源）⇒ 谁先合成谁保留。
        if (candidate.analysis.cases.some((c) => c.name === caseResult.name)) continue;
        candidate.analysis.cases.push(caseResult);
      }
      // symbolic 聚合只用全已知实参的记录：含 unknown 分量的记录不可重求值
      // （unknown 吸收整个 union，一条循环引用 fixture 的记录就能毒化全部
      // 剩余聚合——clone 704 条中的 53 条 unknown 实参曾拖垮其余 651 条）。
      // 排除不声明覆盖，sound；全部不可求值时不产 symbolic case（诚实）。
      const remaining = ordered
        .slice(callSiteBudget)
        .filter((rec) => !rec.argAbs.some((a) => isBareUnknownAbs(a)));
      if (remaining.length > 0 && candidate.node) {
        const fnNode = resolveFunctionNode(candidate.node);
        const paramCount = extractParamNames(fnNode).length;
        const widenedArgsAbs = Array.from({ length: paramCount }, (_, i) =>
          // 缺参按真实 JS 语义 widen 成 undefined 而非 unknown——可选参守卫
          // （target || [] 等）对 unknown 全塌，对 undefined 正常走默认分支
          widenJoinAbs(remaining.map((rec) => rec.argAbs[i] ?? undefAbs)),
        );
        // 求值引擎优先；否则 Abs 优先
        let symAbs: Abs | undefined;
        if (filePath) {
          const evalSym = tryEvalCall(
            source,
            filePath,
            candidate.name,
            widenedArgsAbs,
            {
              envNames,
              mocks: mockSeedsToAbsMocks(seeds),
              ...(loadModule ? { loadModule } : {}),
              depKey: fnDepSeg,
            },
          );
          if (evalSym && (evalHosted || !isBareUnknownAbs(evalSym))) {
            symAbs = evalSym;
          }
        }
        if (!symAbs && !evalHosted) {
          const absTry = tryEvalAbsRaw(
            source,
            candidate.name,
            widenedArgsAbs,
            filePath,
            mockSeedsToAbsMocks(seeds),
            undefined,
            loadModule,
            envNames,
          );
          const weak = !!absTry && isWeakUnknownAbs(absTry);
          if (absTry && !weak && absTry.shape.k !== "never" && absTry.conf !== "opaque") {
            symAbs = absTry;
          }
        }
        const pendingTrial = registerFnReturnTrials(symAbs, env);
        const symCase: CaseResult = {
          name: "call@symbolic",
          argAbs: widenedArgsAbs,
          // B4：超预算聚合必须 #widened（可解释降级）
          abs: symAbs
            ? { ...symAbs, conf: symAbs.conf === "exact" ? "widened" : symAbs.conf }
            : absUnknown,
          throwsAbs: neverAbs,
          source: "callsite",
          aggregatedFrom: remaining.length,
        };
        tryAttachIntension(symCase, source, candidate.name, envGlobals);
        if (symAbs) attachAbsToIntension(symCase, symAbs, candidate.name);
        if (pendingTrial && symAbs) {
          deferUntilFnReturnTrials(env, candidate.analysis, undefined, () =>
            attachAbsToIntension(symCase, symAbs, candidate.name),
          );
        }
        if (!candidate.analysis.cases.some((c) => c.name === symCase.name)) {
          candidate.analysis.cases.push(symCase);
        }
      }
      // Combined covers every observed call site (not just the retained
      // cases), so a large set of same-base literal results collapses to
      // the widened base type instead of a 20-literal union.
      // dts 读的是 combinedAbs ⇒ 全部记录的函数值返回位都要带上补全结果：值先
      // 登记，聚合在补全之后重算
      for (const rec of records) registerFnReturnTrials(rec.resultAbs, env);
      const collapseRecords = (): Abs =>
        collapseAbsLits(records.map((r) => r.resultAbs), COLLAPSE_LITERAL_THRESHOLD);
      candidate.analysis.combinedAbs = collapseRecords();
      if (hasPendingFnReturnTrials(env, records.map((r) => r.resultAbs))) {
        deferUntilFnReturnTrials(env, candidate.analysis, undefined, () => {
          candidate.analysis.combinedAbs = collapseRecords();
        });
      }
}

/**
 * entry@ 实参播种（**三面同源**）：rest 展开 / 无注解默认值 / 可选形参的
 * `undefined` 臂。
 *
 * - BUG-240：rest 按声明类型（`T[]` 元素域 / 元组逐位），不是恒 arr(any)；
 * - BUG-246：无注解默认形参取初始化式域（= TS 推断的形参类型，与 dts 同源）；
 * - BUG-251：`x?: T` 并上 `undefined`（与 core `withOptionalUndefined` 同口径）
 *   ——否则 dts / guard / zod / standard 把返回位发布得比声明窄。
 */
function entryArgAbsListOf(
  fnNode: Node | undefined,
  source: string,
  fnName: string,
  filePath?: string,
): Abs[] {
  const formals = fnNode ? extractFormals(fnNode, source) : [];
  const paramNodes = (fnNode as unknown as { params?: unknown[] } | undefined)?.params;
  return buildEntryDomain(fnName, source, formals, {
    paramNodes,
  }).args;
}

export function evaluateEntryCase(env: UncachedCaseEnv, candidate: SynthCandidate): void {
  const {
    source,
    filePath,
    envNames,
    envGlobals,
    seeds,
    loadModule,
    fnDepSeg,
    evalHosted,
    pushMemberDiag: pushBMemberDiag,
    diagnostics,
  } = env;
    const fnNode = candidate.node ? resolveFunctionNode(candidate.node) : undefined;
    // 入口无约束参数 = any（design-cli-semantics §2）；不是 unknown（推导失败）
    //
    // Route A（纯 JS 语义）：`.ts` 形参的类型注解已被剥除且不进入入口域；
    // 入口实参只由 JS 语义证据（默认值 / 可选 JSDoc / 契约）构造，未约束即 any。
    // 合法 TypeScript 在 `nudo check` 中与剥除注解后的等价 JS 同结论。
    //
    // Bug 1008：rest 形参按**变长**造实参（元素未知的数组 Abs），不能按一个
    // 占位实参造——否则 `withRest(...xs){ return xs.length; }` 的兜底观测会把
    // `xs.length` 记成字面量 1 ⇒ 三方言（zod / standard / guard）把这次兜底
    // 观测当出口域（literal(1)），导出校验器拒绝被导出函数自己的返回值；dts
    // 面写 number ⇒ 四方言矛盾。
    const argAbsEntry = entryArgAbsListOf(fnNode, env.source, candidate.analysis.name, env.filePath);
    // BUG-133：`this: T` 接收者注解是入口求值的绑定上下文（不是形参位）
    const entryThisArg = entryThisReceiverOf(env.source, candidate.analysis.name);
    // Bug 511：domainOnly 模式（函数已带点观测见证）——入口求值只为产出推断域。
    const domainOnly = candidate.domainOnly === true;
    const callRecordsBefore = env.callRecords.length;
    // evaluator 唯一求值；失败 fail-closed（entryAbs 保持 undefined）
    let entryAbs: Abs | undefined;
    let entryThrowsAbs: Abs = makeAbsVal({ k: "never" }, undefined, undefined, "exact");
    const entryEffects: MayThrowEffect[] = [];
    setMayThrowCollector((e) => entryEffects.push(e));
    try {
      if (filePath) {
        const getterAbs = objectGetterWitnessOf(source, filePath, candidate.analysis.name, {
          envNames,
          mocks: mockSeedsToAbsMocks(seeds),
          ...(loadModule ? { loadModule } : {}),
          depKey: fnDepSeg,
        });
        if (getterAbs) {
          entryAbs = getterAbs;
          entryThrowsAbs = makeAbsVal({ k: "never" }, undefined, undefined, "exact");
        }
      }
      if (filePath && !entryAbs) {
        const evalEntryFull =
          tryEvalCallFull(
            source,
            filePath,
            candidate.analysis.name,
            argAbsEntry,
            {
              envNames,
              mocks: mockSeedsToAbsMocks(seeds),
              collectMemberDiags: true,
              // 函数体内的调用点证据（被调函数在本文件其它函数体内被调用）
              // —— 入口求值时一并采集，落进共享 callRecords ⇒ 被调方能
              // 合成 call@ 见证（否则永远只有 entry@ ⇒ 调用点域丢失）。
              collectCalls: true,
              ...(entryThisArg ? { thisArg: entryThisArg } : {}),
              ...(loadModule ? { loadModule } : {}),
              depKey: fnDepSeg,
            },
          ) ??
          (candidate.assignedName
            ? tryEvalCallFull(source, filePath, candidate.assignedName, argAbsEntry, {
                envNames,
                mocks: mockSeedsToAbsMocks(seeds),
                ...(entryThisArg ? { thisArg: entryThisArg } : {}),
                ...(loadModule ? { loadModule } : {}),
                depKey: fnDepSeg,
              })
            : undefined) ??
          // 入口名是本地名、导出槽名是另一个名字（`export default f` /
          // `export { f as g }`）：按导出槽解析器换槽名再派发一次。
          (filePath
            ? entryCallViaExportSlot(source, filePath, candidate.analysis.name, argAbsEntry, {
                envNames,
                mocks: mockScopeSelected(mockSeedsToAbsMocks(seeds), candidate.analysis.name),
                ...(entryThisArg ? { thisArg: entryThisArg } : {}),
                ...(loadModule ? { loadModule } : {}),
                depKey: fnDepSeg,
              })
            : undefined);
        if (evalEntryFull?.memberDiags?.length) {
          for (const d of evalEntryFull.memberDiags) {
            pushBMemberDiag(d, candidate.analysis.loc.start.line);
          }
        }
        if (evalEntryFull?.calls?.length) {
          // 入口求值期间在**函数体内**发生的调用 ⇒ 调用点证据（503）。
          // 并入共享 callRecords：被调方（若尚未处理）随后能合成 call@ 见证。
          const impMap = buildAbsImportLocalMap(source, filePath);
          for (const c of evalEntryFull.calls) {
            env.callRecords.push(callRecordFromAbsCall(c, impMap));
          }
        }
        const evalEntry = evalEntryFull?.result;
        if (evalEntry && (evalHosted || !isBareUnknownAbs(evalEntry))) {
          entryAbs = evalEntry;
          if (evalEntryFull?.throws) entryThrowsAbs = evalEntryFull.throws;
        }
      }
      // Bug 39：无调用点的类实例方法普查名是**点号名**（`C.total`），
      // `tryEvalCallFull` 按**模块导出名**取可调用值必然落空 ⇒ entryAbs 原样
      // 回落 `absUnknown` ⇒ dts / guard / zod / standard 四面全线 unknown。
      // 与 `@nudo:case` 路径（:936）同口径：改走类链派发
      // （`evalClassMethodWitness`：类 Abs → $new → 原型方法槽 $invoke），
      // 点号名只作展示名、不作被调表达式；派发失败则继续回落既有 unknown 路径。
      if (!entryAbs && filePath && isDottedName(candidate.analysis.name)) {
        const methodAbs = evalClassMethodWitness(source, filePath, candidate.analysis.name, argAbsEntry, {
          envNames,
          mocks: mockSeedsToAbsMocks(seeds),
          ...(loadModule ? { loadModule } : {}),
          depKey: fnDepSeg,
        });
        if (methodAbs) {
          entryAbs = methodAbs;
          entryThrowsAbs = makeAbsVal({ k: "never" }, undefined, undefined, "exact");
        }
      }
      if (!entryAbs) {
        if (evalHosted) {
          entryAbs = absUnknown;
          entryThrowsAbs = makeAbsVal({ k: "never" }, undefined, undefined, "exact");
        } else {
          const absEntry = tryEvalEntryAbs(source, candidate.analysis.name, argAbsEntry, filePath, seeds.seedVars, candidate.assignedName, loadModule, envNames);
          if (absEntry) {
            // 任何成功求值（含 any 入参透传）都不回落 unknown（design §2）
            entryAbs = absEntry;
            entryThrowsAbs = makeAbsVal({ k: "never" }, undefined, undefined, "exact");
          } else {
            // 求值失败才是真 unknown（推导失败），不是入口无约束 any
            entryAbs = absUnknown;
            entryThrowsAbs = makeAbsVal({ k: "never" }, undefined, undefined, "exact");
          }
        }
      }
    } finally {
      setMayThrowCollector(null);
    }
    // Bug 511（domainOnly 模式）：这次入口求值只为产出**推断域**——它带出的
    // 调用点证据**不并入**共享台账（否则一次为取域而做的求值会污染别的函数
    // 的证据面：被调方凭空多出一条 call@ 见证）。
    if (domainOnly && env.callRecords.length > callRecordsBefore) {
      env.callRecords.length = callRecordsBefore;
    }
    // throws 域 = hard throw ∪ soft may-throw（any/nullish 成员访问等）
    const softThrows = mayThrowEffectsToAbs(entryEffects);
    if (entryThrowsAbs.shape.k === "never" && softThrows.shape.k !== "never") {
      entryThrowsAbs = softThrows;
    } else if (entryThrowsAbs.shape.k !== "never" && softThrows.shape.k !== "never") {
      // 已有 hard throws 时并入 soft（展示层取并集名）
      const hard = formatThrowsAbs(entryThrowsAbs);
      const soft = formatThrowsAbs(softThrows);
      if (hard && soft && hard !== soft) {
        entryThrowsAbs = makeAbsVal(
          { k: "sum", members: [entryThrowsAbs, softThrows] },
          undefined,
          undefined,
          "exact",
        );
      }
    }
    // Bug 103 / Bug 1008：rest 形参的 entry@ 兜底观测不确信（conf `partial`）
    // ⇒ 投影面可放宽成基类型，不把这次合成调用的观测当出口域。入口实参改走
    // 符号 rest 哨兵后 `xs` 已是开放数组（`xs.length` 不再折字面量 1），此处
    // 保留保守放宽作为防御（观测仍来自一次合成入口调用，非真实调用点）。
    const hasRestFormal = (fnNode ? extractFormals(fnNode, env.source) : []).some((f) => f.kind === "rest");
    const entryWitnessAbs =
      hasRestFormal && entryAbs && entryAbs.conf === "exact"
      ? { ...entryAbs, conf: "partial" as const }
      : entryAbs;
    // 值通道函数值（返回位置的闭包 / 具名函数引用）的返回位在本文件全部求值
    // 结束后才补全 ⇒ 无损 Abs 文本先按现值落账，补全后重算（combinedAbs 就是
    // entryWitnessAbs 本身，就地补全即可见）
    const pendingTrial = registerFnReturnTrials(entryWitnessAbs, env);
    const caseResult: CaseResult = {
      name: `entry@L${candidate.analysis.loc.start.line}`,
      argAbs: argAbsEntry,
      abs: entryWitnessAbs,
      throwsAbs: entryThrowsAbs,
    };
    // display 来自 generalize；attachAbs 补无损 abs 字段（后写覆盖 abs/conf）
    tryAttachIntension(caseResult, source, candidate.analysis.name, envGlobals);
    attachAbsToIntension(caseResult, entryWitnessAbs, candidate.analysis.name);
    if (pendingTrial) {
      deferUntilFnReturnTrials(env, candidate.analysis, undefined, () =>
        attachAbsToIntension(caseResult, entryWitnessAbs, candidate.analysis.name),
      );
    }
    candidate.analysis.cases.push(caseResult);
    candidate.analysis.entryOnly = true;
    candidate.analysis.combinedAbs = entryWitnessAbs;
    attachHofSnapshot(candidate.analysis, source, envGlobals);
    // 登记为「已回落 entry@」：调用点证据可能**稍后**才出现（调用点在
    // 别的函数体内 ⇒ 被调方先于调用方被处理）——见 settleEntryOnlyCandidates。
    env.entryOnlyCandidates ??= new Map();
    env.entryOnlyCandidates.set(candidate.analysis.name, { candidate, entryCase: caseResult });
    // nudo:contract-entry-only：导出无根且无域（无手写/生成契约 + 无调用点证据）
    try {
      const exportNames = localNamedExports(source, filePath);
      const isEntry =
        exportNames.has(candidate.analysis.name) ||
        (candidate.assignedName !== undefined && exportNames.has(candidate.assignedName));
      if (isEntry) {
        // 侧车**加载失败**与「根本没有侧车」必须可区分：加载失败已由 core
        // 侧 nudo:contract-load 通道上报，这里取走新诊断并转成 error 诊断
        // （test 面此前**不收集**该通道 ⇒ 坏侧车在 test 面彻底隐形），
        // 且**不再**发「没有契约根」——那条 info 的事实陈述在侧车存在时
        // 是错的（用户明明写了契约，只是写坏了），修复建议也会误导。
        //
        // Bug 921：走**共享 memo**（case 面可能已经算过同一个函数的有效契约
        // ⇒ 侧车模块只被执行一次、core 的加载失败去重表只被消费一次；
        // 否则 case 面先算会把加载失败诊断吞掉 ⇒ 假绿）。
        const { eff, loadDiags } = effectiveContractMemoOf(env, candidate.analysis.name);
        if (loadDiags.length > 0) {
          env.sidecarLoadFailed = true;
          for (const d of loadDiags) {
            diagnostics.push({
              range: {
                start: candidate.analysis.loc.start,
                end: candidate.analysis.loc.start,
              },
              severity: "error",
              message: d.message,
              code: d.code,
            });
          }
        }
        // domainOnly（Bug 511）：函数已带 case 见证 ⇒ 它**有**证据（只是不是域
        // 声明）⇒ 不发「没有调用点域」的 entry-only info（该 info 说的是
        // 「没有契约根且没有调用点域」，与带见证的事实不符）。
        // --both-paths（hasDirectiveCases）同口径：带 @nudo:case 的函数走合成
        // 路径时，entry@ 只是回退观测，不是「entry-only」。
        if (
          !eff &&
          !env.sidecarLoadFailed &&
          !domainOnly &&
          !candidate.hasDirectiveCases &&
          !env.publicUncontracted?.has(candidate.analysis.name)
        ) {
          diagnostics.push({
            range: {
              start: candidate.analysis.loc.start,
              end: candidate.analysis.loc.start,
            },
            severity: "info",
            message: `export '${candidate.analysis.name}' has no contract root and no call-site domain (entry-only)`,
            code: DIAG.contractEntryOnly,
          });
        }
      }
    } catch {
      /* 诊断不得打断分析 */
    }
    // 入口求值可能带出了**别的**候选的调用点证据（调用点在函数体内）——
    // 此刻才出现的证据要落到那些「先回落 entry@」的候选上（503）。
    settleEntryOnlyCandidates(env);
}

/**
 * **只取 throws 域**的入口求值（族 54 / item 2：选中 case 态）。
 *
 * 背景：LSP 的 selectCase 让被选函数**不生成 entry@ 见证**（域由选中的那条
 * case 声明）⇒ 函数级 throws 域（check 签名行口径：入口求值的 hard throw ∪
 * soft may-throw）在 case 台账里无处安放 ⇒ IDE hover（只读 case 台账的
 * throws 证据）的 throws 段缺失 ⇒ hover 与 `nudo check` 的签名尾缀分叉。
 *
 * 这里补一次**只取证据**的入口求值：
 * - **不产见证**（不新增 case ⇒ 产物面 / 固化面 / 报告台账都不受影响）；
 * - **不改推断域**（`combinedAbs` 不动 ⇒ 域仍由选中的 case 声明）；
 * - **不报诊断**（不收成员诊断、不发 entry-only info）；
 * - **不并入调用点台账**（不采集调用点证据 ⇒ 不污染别的函数的证据面）。
 *
 * 只把**函数级 throws 域**并进该函数已有的 case 见证（并集）⇒ hover 的
 * throws 段与 check 面同源。
 */
export function evaluateThrowsOnly(env: UncachedCaseEnv, candidate: SynthCandidate): void {
  const { source, filePath, envNames, seeds, loadModule, fnDepSeg } = env;
  const fnNode = candidate.node ? resolveFunctionNode(candidate.node) : undefined;
  const argAbsEntry = entryArgAbsListOf(fnNode, env.source, candidate.analysis.name, env.filePath);
  const entryThisArg = entryThisReceiverOf(env.source, candidate.analysis.name);
  let hardThrowsAbs: Abs = neverAbs;
  const effects: MayThrowEffect[] = [];
  setMayThrowCollector((e) => effects.push(e));
  try {
    if (filePath) {
      const evalFull = tryEvalCallFull(
        source,
        filePath,
        candidate.analysis.name,
        argAbsEntry,
        {
          envNames,
          mocks: mockSeedsToAbsMocks(seeds),
          // 只取证据：成员诊断不收、调用点证据不采
          collectMemberDiags: false,
          ...(entryThisArg ? { thisArg: entryThisArg } : {}),
          ...(loadModule ? { loadModule } : {}),
          depKey: fnDepSeg,
        },
      );
      if (evalFull?.throws) hardThrowsAbs = evalFull.throws;
    }
  } catch {
    /* 取证据失败不得打断分析（无证据 ⇒ 不并） */
  } finally {
    setMayThrowCollector(null);
  }
  // throws 域 = hard throw ∪ soft may-throw（any/nullish 成员访问等）
  const union = unionThrowsAbs(hardThrowsAbs, mayThrowEffectsToAbs(effects));
  if (!union) return;
  // 落在**函数级**承载位（族 54 · item 2）：函数级 throws 域是**函数属性**，
  // 不是「这条见证观测到的抛」⇒ 不并进 `cases[].throwsAbs`
  // （并进去 ⇒ 不抛的调用被标成「可能抛」⇒ 草稿面丢返回义务 ⇒ 契约产物变弱）。
  const merged = unionThrowsAbs(candidate.analysis.entryThrowsAbs, union);
  if (merged) candidate.analysis.entryThrowsAbs = merged;
}

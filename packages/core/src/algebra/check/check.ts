// IMPLEMENTED:cli-semantics — L2 入口 may-throw（nudo:entry-may-throw）+
//   --ignore-throws / entryThrows；C0 body-slot 义务禁令仍正交成立。
/**
 * nudo check 门禁：对源码跑代数分析，产出 error/warning。
 *
 * 报告是 **Nudo 原生格式**（Abs 优先），不是 TS 诊断的换皮：
 * - 签名表给出无损 Abs（shape/term/pred/conf）+ throws 域
 * - L1：显式契约 / 调用点证据违例
 * - L2：export/default/CJS 入口未消化 may-throw → nudo:entry-may-throw
 * - 违例写清 actual ⊭ expected；成功也打印 signatures
 */

import type { parseSource as parse } from "../parse-source.ts";
import { stripStringsKeepComments } from "../format/code-text.ts";
import { extractFileEnvNames } from "../directive-scan.ts";
import {
  getAbsCallBudgetStats,
  FORK_TRUNCATION_LABEL,
  HOST_EFFECT_LABEL_PREFIX,
  MAX_SAFE_CALL_DEPTH,
  MATH_FOLD_ERROR_LABEL,
  PROMISE_MICRO_OVERFLOW_LABEL,
  PROMISE_MICRO_ERROR_LABEL,
  UNION_TRUNCATION_LABEL,
  type AbsTruncationReason,
} from "../call-budget.ts";
import { LOOP_TRUNCATION_LABEL } from "../exec/runtime/loop-budget.ts";
import {
  TYPE_EXPANSION_BUDGET_LABEL,
  TYPE_RECURSION_LABEL_PREFIX,
} from "../contract/ts-type-leaves.ts";
import type { AbsAssignRecord, AbsCallRecord } from "../ast-records.ts";
import { contractSegmentLocs } from "../refine.ts";
import { runWithCollectorScopeSync } from "../collector-scope.ts";
import {
  auditSidecarContractBindings,
  formatConstraint,
  isContractDiagConsumed,
  localNamedExports,
  replayContractDiag,
  type ContractDiag,
  type EffectiveContract,
} from "../contract/contract.ts";
import {
  resolveEffectiveContractWithDiags,
  runWithContractSessionSync,
} from "../contract/session.ts";
import {
  enforcedReturnConstraint,
  isEnforcedContract,
  resolveReturnContractDisplay,
  unmatchedContractParams,
} from "../contract/decision.ts";
import { type NudoConstraint } from "../contract/constraint-core.ts";
import { constraintToEntryAbs } from "../contract/constraint-instantiate.ts";
import {
  checkReturnConstraint,
  type ReturnContractSource,
} from "./check-return.ts";
import { resolveRelationalConstraintAtCall } from "./check-rel-callsite.ts";
// Bug 367：引理消费记账（清账 / 取快照 ⇒ 审计归因只认真正消费过的引理）
import {
  assumeConsumed,
  invariantConsumed,
  resetAssumeConsumed,
} from "../assume-ledger.ts";
import { extractFn, generalizeFromAst } from "../generalize.ts";
import { formalParamSignatureNames } from "../format/param-surface.ts";
import { canSkipLiteralCallScan } from "../key/fn-fp.ts";
import {
  beginDepFingerprintEpoch,
  endDepFingerprintEpoch,
  extractAllLoadSpecs,
  type LoadDepsFingerprint,
} from "../key/load-deps-fp.ts";
import { anyAbs, abs, type Abs } from "../abs.ts";
import { pTrue, type Phi } from "../pred.ts";
import { formatAbs, formatShape } from "../format/format.ts";
import type { CheckIssue, CheckReport, NudoSig } from "./check-report.ts";
// 截断/宿主拦截 suggestion 的具体修值与可粘贴骨架（单源在 check-report，
// actionsForIssue 与本文件共用——不得各自手写漂移）
import {
  hostEffectMockSkeleton,
  suggestedCallsCeiling,
  suggestedDepthCeiling,
  suggestedForkCeiling,
  unionTruncationTexts,
  unnamedEntryTexts,
} from "./check-report.ts";
import type { PolyFn } from "../generalize.ts";
import { defaultExportLocalName, scanLiteralCalls } from "../scan/scan.ts";
// Bug 1096：**类导出入口**（`new C()`）是真实的 L2 入口——构造器必抛必须能
// 归因到它（否则构造器证据被丢弃 ⇒ 闸门假绿）。入口表本身读语义索引
// （唯一来源；类入口名 = 入口表的 `class` 形态）；这里只取「名字在源码里
// 有类声明面」的判据（synthetic 分支决定是否给签名行）。
import { buildEntryExportIndex } from "../scan/semantic-index.ts";
import {
  contractDriftIssues,
  type DriftCandidate,
} from "./check-contract-drift.ts";
import {
  estimateEntryParamCount,
  isDefaultExportName,
  formatEntrySigLine,
  formatEntryParamType,
  findFnLoc,
  formatSigCached,
} from "./check-signatures.ts";
import {
  collectEntryMayThrows,
  declaredThrowsForEntry,
  definiteModuleThrowOf,
  evalAnalyzeOpts,
  type DefiniteModuleThrow,
} from "./check-may-throw.ts";
import { structuralAssignIssues } from "./check-assign.ts";
import { scanCaseInconsistency } from "./check-case-scan.ts";
import {
  tryRunTranspiled,
  tryRunTranspiledDetailed,
  callTranspiledExportFull,
  bindingsOf,
  unsupportedRecordsOf,
} from "../exec/run.ts";
import { withAssumePremises, withInvariantSpecs } from "../state/phi.ts";
import { setEvalAssignCollector, setEvalCallCollector, type EvalCallRecord } from "../exec/calls.ts";
import { createFnReturnTrials, type FnDeclaredArgs } from "../exec/fn-return-trial.ts";
import {
  setMemberDiagCollector,
  type EvalMemberDiag,
} from "../exec/member-diag.ts";
import {
  filterGateThrows,
  isThrowsIgnored,
  mayThrowEffectsToAbs,
  formatThrowsAbs,
  type MayThrowEffect,
} from "../diagnostics/may-throw.ts";
import {
  SAME_FILE_FACE_ERROR_PREFIX,
  topLevelDeclRangeOf,
  defaultExportDeclTypeOf,
  paramMismatchIssue,
} from "./check-face-attach.ts";
import {
  termVarNamesOf,
  anchorSurfaceOf,
  assumePremisesPhiOf,
  isTrueUnknownAbs,
  withAssumeLedger,
  invariantSpecsOf,
} from "./check-assume-ledger.ts";
import {
  throwsDeclarationFor,
  referenceErrorSuggestion,
  OPAQUE_EVIDENCE_HINT,
  OPAQUE_ENV_HINT,
  isBuiltinModuleSpec,
} from "./check-messages.ts";
import { dedupeAssignRecords } from "./check-assign-records.ts";
import { makeCheckSourceScope } from "./check-source-scope.ts";

// --- 整文件 CheckReport memo → check-memo.ts（对外形状经 re-export 保持不变） ---

export {
  resetCheckSourceMemo,
  evictCheckSourceMemoForPaths,
} from "./check-memo.ts";
export { entrySeedsOfFn } from "./check-seeds.ts";

// ---------------------------------------------------------------------------
// 公共入口（CheckOptions / checkSource）
// ---------------------------------------------------------------------------

export type { CheckOptions } from "./check-types.ts";
import type { CheckOptions } from "./check-types.ts";
import { DIAG } from "../diagnostics/diag-codes.ts";
import { inferredInvariants } from "../diagnostics/inferred-invariants.ts";

/**
 * 检查一个文件：
 * - 每个顶层函数 generalize；无法得到任何签名 → warning
 * - 若 source 中有字面量调用 `f(负数)` 且 f 有 `>0` 约束 → error
 * - entry 结果 partial/opaque → info
 *
 * 默认 Φ（pTrue）走整文件 memo：同 source + deps + loadModule 身份 → O(1)。
 * memo 命中不求值，但会把条目上记的求值回落重放给当前 eval 回落 collector
 * （fail-closed 闸门在命中路径同样成立；见 `MEMO_EVAL_FALLBACKS`）。
 */
export function checkSource(
  filePath: string,
  source: string,
  phi: Phi = pTrue,
  opts: CheckOptions = {},
): CheckReport {
  // collector 作用域（幂等）：一次完整 check 的 collector 生命周期在此收口；
  // 嵌套调用（analyzeFile 内 / 宿主外层已开作用域）零开销复用外层 store。
  // 契约解析会话总是按 checkSource 新开：即使宿主在更外层开了 collector
  // 作用域，两次 check 也不得共享契约缓存 / 诊断 / 跨模块面注册表。
  return runWithCollectorScopeSync(() => {
    // One synchronous check is a read-only window: package-contract resolution,
    // module resolution and external generalize summaries may be memoized for
    // the duration of this call without ever crossing a file write.
    beginDepFingerprintEpoch();
    try {
      return runWithContractSessionSync(() => checkSourceInScope(filePath, source, phi, opts));
    } finally {
      endDepFingerprintEpoch();
    }
  });
}

const checkSourceInScope = makeCheckSourceScope(checkSourceInner);

function checkSourceInner(
  filePath: string,
  source: string,
  file: ReturnType<typeof parse>,
  phi: Phi,
  opts: CheckOptions,
  issues: CheckIssue[],
  signatures: NudoSig[],
  names: string[],
  truncated: Map<string, Set<AbsTruncationReason>>,
  identityOpts: CheckOptions = opts,
  depsFp?: LoadDepsFingerprint,
  sidecarFp?: string,
): CheckReport {
  // 整文件一次判定，避免 per-function includes 全文扫
  // 指令住注释：字符串里的 `@nudo:contract` 不是契约来源
  const hasRefineDirective =
    source.includes("@nudo:contract") &&
    stripStringsKeepComments(source).includes("@nudo:contract");
  // L2：模块边界入口表（export / default / CJS exports）— 只执法这些函数；
  // ambient 侧车同名绑定与入口表同源（localNamedExports），复用同一次 parse。
  // 入口表的导出事实（ADR 0001 D1）并入门禁候选：这些名字在签名面可见，
  // 不并入就不执法（假绿）。**不并整个 names**——它含顶层非导出函数声明，
  // 全量并入会把内部函数的 any 操作当导出入口判红。
  // 合并而非替换：localNamedExports 还含常量等非函数导出，既有口径不变。
  const entryIndex = buildEntryExportIndex(file);
  const entryInfos = entryIndex.entryInfos;
  const entryNames = new Set<string>([
    ...localNamedExports(source, opts.fromFile ?? filePath),
    ...entryInfos.filter((e) => e.exported).map((e) => e.name),
  ]);
  // 导出可达对象 / 类上键不能静态定名的可调用成员：没有入口名 ⇒ 不在入口表
  // （没有签名、不做 L2）。索引显式列出（unnamedExportMembers），这里上屏
  // nudo:unnamed-entry——不静默丢。一条成员一条；fn = 所属导出槽名，位置 = 键节点。
  for (const m of entryIndex.unnamedExportMembers) {
    const texts = unnamedEntryTexts(m.owner);
    const start = (m.keyNode as { loc?: { start?: { line?: number; column?: number } } }).loc
      ?.start;
    issues.push({
      severity: "info",
      code: DIAG.unnamedEntry,
      message: texts.message,
      suggestion: texts.suggestion,
      fn: m.owner,
      ...(start?.line !== undefined ? { line: start.line } : {}),
      ...(start?.column !== undefined ? { column: start.column } : {}),
    });
  }
  const exportedNames = sidecarFp !== undefined ? entryNames : undefined;
  const entryThrowsMode = opts.entryThrows ?? "error";
  const ignoreThrows = opts.ignoreThrows;
  // opaque-result hint 分流（DX）：文件 import/require 了内置模块，且无任何
  // env 生效（文件 /// @nudo:env 指令与 inject envGlobals 均空——项目级
  // package.json#nudo.env 由 host 折进 envGlobals）→ hint 指向 env 声明。
  // 整文件判一次，逐函数消费；其余场景维持原始 hint。
  const opaqueEnvHint =
    Object.keys(opts.inject?.envGlobals ?? {}).length === 0 &&
    extractFileEnvNames(source, opts.fromFile ?? filePath).length === 0 &&
    extractAllLoadSpecs(source, opts.fromFile ?? filePath).some(isBuiltinModuleSpec);
  // T10a：generated 事实快照的 drift 候选（每函数级，统一在拿到 varAbs 后判定）
  const driftCandidates: DriftCandidate[] = [];
  // 返回后置：符号返回（body  widen）之外，eval 执行态调用点 result 也要对账
  // （循环累加等 body 面常被 widen 成 number，调用点 $arr 具体元组却能精确）
  const returnContracts = new Map<
    string,
    {
      display: string;
      constraint: NudoConstraint;
      source: ReturnContractSource;
      /** ABS-01：契约内 binder 表（跨槽 ref 解析） */
      binders?: Map<string, NudoConstraint>;
      /** 被调方源码形参名（rel 调用点常量化的位置映射） */
      params?: string[];
    }
  >();
  /** 已对 return 后置报过违例的函数——调用点对账跳过，避免同文双计 */
  const returnViolated = new Set<string>();
  // 值通道函数值（`return (x) => …`）的返回位：源码里可能没有调用点 ⇒ 签名
  // 行只能发布 `?`。按声明形参域对它做一次合成调用补全返回位
  // （exec/fn-return-trial.ts）。合成调用执行的是真函数体、会改动闭包捕获的
  // 模块级状态，而模块实例被本文件各次求值共享 ⇒ 试算统一推迟到**全部求值
  // 结束之后**（flushFnReturnTrials）；在此之前，凡是「判的是值 / 文本与值
  // 绑定」的消费点都先占位，补全后重算并原位写回：
  // - 签名行 / detail（formatSigCached 按 Abs 身份缓存，先格式化会留下带
  //   `?` 的陈旧条目，被后续命中 generalize memo 的 checkSource 复用）；
  // - entry-may-throw 的 actual 签名行；
  // - handwritten 返回后置判定（leq 的 fn 分支：返回位未知的函数值 ⊭ 带
  //   返回位的目标 ⇒ 判早了必红）。
  // 宿主函数门面（`return inner`）只有名字 + 元数：声明域取同名人选入口的
  // 形参域（generalize 自己的域，与签名行同源）。
  const entryFns = new Map<string, PolyFn>();
  const fnTrials = createFnReturnTrials({
    declaredArgsOf: (name, arity): FnDeclaredArgs | undefined => {
      const g = name === undefined ? undefined : entryFns.get(name);
      if (g === undefined || g.typeParams.length < arity) return undefined;
      return {
        args: g.typeParams.map((t) => t.value),
        names:
          g.formals && g.formals.length > 0 ? formalParamSignatureNames(g.formals) : g.params,
      };
    },
  });
  /** 返回位待补的值（各入口的返回 Abs）：flush 时补全 */
  const fnTrialValues: Abs[] = [];
  /** flush 后重算的文本（签名行 / detail / entry-may-throw 的 actual 行） */
  const fnTrialTextRefreshers: (() => void)[] = [];
  /**
   * 推迟的返回后置判定。`after` = 占位锚（判定本该插在它后面的那条 issue）：
   * flush 时按锚原位写回——同一个锚上多次写回时接在上一次的尾条之后。
   */
  const fnTrialReturnChecks: {
    name: string;
    after: CheckIssue | undefined;
    run: () => CheckIssue[];
  }[] = [];
  /** 返回后置判定被推迟的函数：调用点对账让位给它（入口级判定在补全后跑） */
  const fnTrialPendingReturnChecks = new Set<string>();
  const flushFnReturnTrials = (): void => {
    for (const value of fnTrialValues) fnTrials.complete(value);
    for (const refresh of fnTrialTextRefreshers) refresh();
    const tail = new Map<CheckIssue | undefined, CheckIssue | undefined>();
    for (const check of fnTrialReturnChecks) {
      const produced = check.run();
      if (produced.some((i) => i.severity === "error")) returnViolated.add(check.name);
      const after = tail.has(check.after) ? tail.get(check.after) : check.after;
      issues.splice(after === undefined ? 0 : issues.indexOf(after) + 1, 0, ...produced);
      tail.set(check.after, produced.length > 0 ? produced[produced.length - 1] : after);
    }
  };
  // generalize L0 用调用方原始 loadModule 身份；opts 可能是 per-call I/O wrapper
  const refineLoad = identityOpts.loadModule ?? opts.loadModule;
  const refineFrom = identityOpts.fromFile ?? opts.fromFile ?? filePath;
  // autoBind（package.json#nudo.contract）统一透传：effectiveContract /
  // generalize L0 / scan 执法 / case 对账同一开关口径
  const autoBind = opts.autoBind;
  const projectDir = opts.projectDir;
  // 文件级侧车契约审计：即使本文件没有可调用入口（例如只导出带访问器的
  // 对象），也要把侧车里写下但绑不到任何入口的 fn() 契约报出来（不得静默）。
  auditSidecarContractBindings(source, {
    loadModule: refineLoad,
    fromFile: refineFrom,
    ...(autoBind !== undefined ? { autoBind } : {}),
    ...(projectDir !== undefined ? { projectDir } : {}),
  });
  // 契约解析统一走分析会话（source/fromFile/loadModule/autoBind/projectDir/
  // 指纹全进键；重复调用命中同一会话条目，不再每调用面各自缓存）。
  // checkSource 内同一函数会反复询问有效契约；session 键构造也有成本，这里
  // 再做一层 per-file 值缓存，并保持会话的诊断语义（被内层探测消费过的
  // 诊断在后续读取时重放）。
  const effectiveContractCache = new Map<
    string,
    { eff: EffectiveContract | undefined; diags: ContractDiag[] }
  >();
  const effectiveContractCached = (
    fnName: string,
  ): EffectiveContract | undefined => {
    const hit = effectiveContractCache.get(fnName);
    if (hit !== undefined) {
      for (const d of hit.diags) {
        if (isContractDiagConsumed(d)) replayContractDiag(d);
      }
      return hit.eff;
    }
    const resolved = resolveEffectiveContractWithDiags(source, fnName, {
      loadModule: refineLoad,
      fromFile: refineFrom,
      ...(autoBind !== undefined ? { autoBind } : {}),
      ...(projectDir !== undefined ? { projectDir } : {}),
    });
    effectiveContractCache.set(fnName, resolved);
    return resolved.eff;
  };
  /**
   * handwritten 返回契约记账（skip 分支 / 正常分支两处消费点共用）：
   * 显示名优先取源码声明名（既有输出契约零改动）；侧车合取无名单 → 组合式
   * 显示；#378 来源判定（源码指令 vs 侧车 fn() 返回槽）→ 写 returnContracts。
   * 返回 display / contractSource 供 checkReturnConstraint 的文案与归因复用。
   */
  const recordReturnContract = (
    fnName: string,
    returns: NudoConstraint,
  ): { display: string; contractSource: ReturnContractSource } => {
    // 规范返回显示/来源（源码指令名优先；侧车无名单 → formatConstraint）
    const { display, contractSource } = resolveReturnContractDisplay(
      source,
      fnName,
      () => formatConstraint(returns),
      {
        loadModule: refineLoad,
        fromFile: refineFrom,
      },
    );
    // ABS-01：依赖式返回契约（return > x）引用的名字必须是形参 / 顶层局部
    // ——跨面 fail-closed（与 @nudo:assume 同口径），不得静默退化成「证不出」
    const relMeta = returns.relational ? extractFn(source, fnName, file) : undefined;
    const relNames = returns.relational ? termVarNamesOf(returns.relational.term) : [];
    if (relNames.length > 0) {
      const meta = relMeta;
      const { bindable, surface } = anchorSurfaceOf(meta);
      const missing = relNames.filter((n) => !bindable.has(n));
      if (missing.length > 0) {
        issues.push({
          severity: "error",
          code: DIAG.contractParamMismatch,
          message: `${fnName}: @nudo:contract return references name(s) not bound as parameters or top-level locals (${missing.join(", ")})`,
          actual: missing.join(", "),
          expected: surface || "(no params/locals)",
          suggestion: `reference one of: ${surface || "(no params or top-level locals)"}`,
          fn: fnName,
        });
      }
    }
    const binderTable = effectiveContractCached(fnName)?.binders;
    returnContracts.set(fnName, {
      display,
      constraint: returns,
      source: contractSource,
      ...(binderTable ? { binders: new Map(Object.entries(binderTable)) } : {}),
      ...(returns.relational ? { params: relMeta?.params ?? [] } : {}),
    });
    return { display, contractSource };
  };
  // 侧车逃生标记 → 转译期 stub 表。源码 `@nudo:skip` 优先（显式指令 ≠ 侧车
  // 意图冲突时保源码）；skip 按函数/方法名，opaque 按顶层声明区间（与
  // `@nudo:opaque` 同一匹配器，避免嵌套同名声明误伤）。`@nudo:case` 求值
  // 不走这里（显式见证必须跑真实函数体）。
  // 类级侧车 `skip` 与源码类 skip 同口径：展开「类入口 + 成员入口」。
  // 只跳过类名时类绑定退化为 unknown，成员读取落到「unknown 成员」面
  // （签名 unknown + unknown-inference 噪音），与源码 `@nudo:skip` 的成
  // 员面不一致。成员名取语义索引（class-method / class-value-method，
  // 与入口表 / 签名面同源；计算键 / 私有名不在入口表，天然不展开）。
  const classMemberEntryNames = (clsName: string): string[] => {
    const isClass = entryInfos.some(
      (e) => e.name === clsName && (e.form === "class" || e.form === "class-value"),
    );
    if (!isClass) return [];
    const prefix = `${clsName}.`;
    return entryInfos
      .filter(
        (e) =>
          (e.form === "class-method" || e.form === "class-value-method") &&
          e.name.startsWith(prefix),
      )
      .map((e) => e.name);
  };
  const sidecarSkips = new Map<string, Abs | null>();
  const sidecarOpaques: Array<{ stmtStart: number; stmtEnd: number; value: Abs | null }> = [];
  for (const name of names) {
    const eff = effectiveContractCached(name);
    const escape = eff?.escape;
    if (!escape) continue;
    let declared: Abs | null = null;
    if (escape.returns !== undefined) {
      const binders = eff?.binders ? new Map(Object.entries(eff.binders)) : undefined;
      declared = constraintToEntryAbs(escape.returns, name, undefined, binders);
    }
    if (name === "default" && escape.kind === "skip") {
      // 匿名/具名默认函数：转译期 ExportDefaultDeclaration 按 "default" 键
      // 注入 stub（合成名也覆盖）。default 箭头/表达式没有可跳过的函数体 ⇒
      // 退化为整条声明替换（opaque 语义），否则标记看似生效、unsupported 照旧。
      const declType = defaultExportDeclTypeOf(file);
      if (declType === "FunctionDeclaration") {
        sidecarSkips.set(name, declared);
      } else {
        if (opts.skips?.has(name)) continue;
        const range = topLevelDeclRangeOf(file, name);
        if (range) sidecarOpaques.push({ ...range, value: declared });
        else sidecarSkips.set(name, declared);
      }
      continue;
    }
    if (name.includes(".")) {
      // Class.method：按**限定名**入表（类 emit 同时认裸名@source 与
      // 限定名@sidecar），避免 `A.m` 的标记连坐其它类的同名方法。
      if (!sidecarSkips.has(name)) sidecarSkips.set(name, declared);
      continue;
    }
    if (escape.kind === "skip") {
      sidecarSkips.set(name, declared);
      // 类级 skip：成员入口一并跳过（成员没有独立声明面 ⇒ 声明值 null）。
      for (const member of classMemberEntryNames(name)) {
        if (!sidecarSkips.has(member)) sidecarSkips.set(member, null);
      }
      continue;
    }
    // 源码显式 @nudo:skip 优先：侧车 opaque 不得把留有源码意图的声明整条替换
    if (opts.skips?.has(name)) continue;
    const range = topLevelDeclRangeOf(file, name);
    if (range) sidecarOpaques.push({ ...range, value: declared });
    else sidecarSkips.set(name, declared);
  }
  const mergedSkips: ReadonlyMap<string, Abs | null> | undefined = (() => {
    if (sidecarSkips.size === 0) return opts.skips;
    const merged = new Map<string, Abs | null>(opts.skips ?? []);
    for (const [k, v] of sidecarSkips) {
      if (!merged.has(k) || merged.get(k) === null) merged.set(k, v);
    }
    return merged;
  })();
  const mergedOpaques = [
    ...(opts.inject?.opaqueOverrides ?? []),
    ...sidecarOpaques,
  ];
  const checkOpts: CheckOptions =
    mergedOpaques.length > 0
      ? {
          ...opts,
          ...(mergedSkips !== undefined ? { skips: mergedSkips } : {}),
          inject: { ...(opts.inject ?? {}), opaqueOverrides: mergedOpaques },
        }
      : mergedSkips !== opts.skips
        ? { ...opts, ...(mergedSkips !== undefined ? { skips: mergedSkips } : {}) }
        : opts;
  const preRoot = opts.precomputedRootEval;
  const canUsePreRoot =
    preRoot !== undefined &&
    (opts.skips === undefined || opts.skips.size === 0) &&
    sidecarSkips.size === 0 &&
    sidecarOpaques.length === 0 &&
    Object.keys(checkOpts.inject?.mocks ?? {}).length === 0 &&
    Object.keys(checkOpts.inject?.envGlobals ?? {}).length === 0 &&
    Object.keys(checkOpts.inject?.replacements ?? {}).length === 0 &&
    (checkOpts.inject?.replacementTargets?.length ?? 0) === 0 &&
    Object.keys(checkOpts.inject?.asOverrides ?? {}).length === 0 &&
    (checkOpts.inject?.asOverrideTargets?.length ?? 0) === 0 &&
    (checkOpts.inject?.opaqueOverrides?.length ?? 0) === 0;
  /** Entry may-throw may reuse the captured root run only when checkSource
   * itself can safely reuse it; otherwise force the original fresh evaluation. */
  const mayThrowOpts =
    preRoot !== undefined && !canUsePreRoot
      ? { ...checkOpts, precomputedRootEval: undefined }
      : checkOpts;
  /**
   * L2 **申报集合** = 源码 `@nudo:throws` ∪ 有效接口的 throws（并集口径）。
   *
   * BUG-210：旧口径 `declaredThrowsForEntry(...) ?? effectiveContractCached(...).throws.kinds`
   * 的 `??` 短路 ⇒ 源码一有声明，侧车 `fn(..., { throws })` **整份被丢弃**
   * ⇒ 已申报的 `RangeError` 仍报「未申报」（假红）+ 加一条声明反而让门禁更红
   * （非单调）。而 contract.ts 的 `mergedThrows` 算的就是**并集** ⇒ 两个
   * 模型对同一份声明给出相反答案。这里与接口模型同源（并集，`*` 优先）。
   * `declaredThrowsForEntry` 仍参与并集：它额外覆盖**类构造器**作用域
   * （`C.constructor`）的申报，接口模型看不到。
   */
  const declaredThrowsMerged = (fnName: string): string[] | "*" | undefined => {
    const fromSource = declaredThrowsForEntry(source, fnName);
    const fromContract = effectiveContractCached(fnName)?.throws?.kinds;
    if (fromSource === "*" || fromContract === "*") return "*";
    const set = new Set<string>([...(fromSource ?? []), ...(fromContract ?? [])]);
    return set.size > 0 ? [...set] : undefined;
  };
  /**
   * L2 入口 may-throw 的**建议**文本（两个 issue 构造点共用，同一口径）：
   * - kind 集合 = 门禁要求的**全部**剩余 kind（BUG-128，见 throwsDeclarationFor）；
   * - ReferenceError 走**真实归因**（BUG-138，见 referenceErrorSuggestion）。
   */
  const entryThrowsSuggestion = (
    remaining: readonly MayThrowEffect[],
    cause: string | undefined,
  ): string => {
    const decl = throwsDeclarationFor(remaining);
    const referenceError = remaining[0]?.kind === "ReferenceError";
    const tail = referenceError
      ? referenceErrorSuggestion(source)
      : `@nudo:throws ${decl}  |  sidecar: fn({ … }): shape({ <body-read fields> })  |  refine / guard / try-catch`;
    return cause ? `${cause} → ${tail}` : tail;
  };
  /**
   * L2 entry-may-throw 诊断 push（无签名兜底 / 签名成功两路共点，唯一
   * 差异 = actual 行：兜底是固定 `name(…) throws …`，成功路是
   * formatEntrySigLine 的真实签名行）。
   */
  /**
   * P4 near-strict：入口是否带显式契约（侧车 fn / generated 侧车 /
   * `@nudo:contract` / `@nudo:throws`）。有契约 ⇒ L2 保持 error；
   * 未约束入口 ⇒ 降 warning。
   */
  const entryHasExplicitContract = (name: string): boolean =>
    effectiveContractCached(name) !== undefined ||
    declaredThrowsForEntry(source, name) !== undefined;
  const entryMayThrowSeverity = (
    name: string,
  ): "error" | "warning" => {
    if (entryThrowsMode === "warning") return "warning";
    if (entryThrowsMode === "near-strict" && !entryHasExplicitContract(name)) {
      return "warning";
    }
    return "error";
  };
  const pushEntryMayThrowIssue = (
    name: string,
    gateDisplay: string,
    remaining: readonly MayThrowEffect[],
    actual: string,
  ): CheckIssue => {
    const loc = findFnLoc(file, name);
    const issue: CheckIssue = {
      severity: entryMayThrowSeverity(name),
      code: DIAG.entryMayThrow,
      message: `${name} (export): may throw ${gateDisplay}`,
      actual,
      expected: "entry total, or @nudo:throws / try-catch",
      // BUG-128 / BUG-138：建议与门禁同源（全部剩余 kind），
      // ReferenceError 走真实归因
      suggestion: entryThrowsSuggestion(remaining, remaining[0]?.cause),
      fn: name,
      ...(loc.line !== undefined ? { line: loc.line } : {}),
      ...(loc.column !== undefined ? { column: loc.column } : {}),
    };
    issues.push(issue);
    return issue;
  };
  // Bug 363：赋值记录收集器的**作用域窗口**必须包住**函数体求值**。
  // 旧窗口只包模块顶层求值，而函数体在 generalize（下面的函数循环里）就求过
  // 一遍 ⇒ 函数体内的 $assignRecord 全部落空 ⇒ nudo:assign-mismatch 只覆盖
  // 顶层（真实代码里赋值的主要发生地恰恰是函数体 ⇒ 假绿）。
  // 窗口 = 函数循环（generalize 的函数体求值）+ 其后的顶层求值段。
  // 窗口扩大的副作用（同一赋值点被多次求值）由 dedupeAssignRecords 折叠。
  //
  // BUG-023（同一窗口口径）：**执行态调用记录**（AbsCallRecord）的窗口同理
  // ——旧窗口只包模块顶层求值 ⇒ 函数体内的调用点（绝大多数真实调用点）
  // 从不进 drift 的「今日域」证据表 ⇒ 陈旧 `@generated` 段在函数体调用时
  // **零告警**（假绿），而同一段挪到模块顶层就报 drift。窗口 = 函数循环
  // （generalize 的函数体求值：`caller()` 体内 `add(1, 2)` 会被执行）+ 其后的
  // 顶层求值段，与 emit 的 callsite case（真正执行过的调用）同源。
  const records: AbsAssignRecord[] = [];
  const prevAssign = setEvalAssignCollector((r) => records.push(r));
  const callRecords: AbsCallRecord[] = [];
  /**
   * BUG-023：**函数体求值期**（generalize 各函数体）的执行态调用记录，单独
   * 留存——只在「顶层执行态对某函数没有任何调用点证据」时作为**回退**证据
   * 交给漂移闸门（见 contractDriftIssues 的 fallback 参数）。
   *
   * 默认口径（顶层执行态证据）必须保持不变：兄弟函数体内**从未被调用**的
   * 调用点不得进今日域，否则 fresh emit 后立即误报 drift 且重跑 emit 无法
   * 消除（`check-contract-drift.test`「执行态证据」回归）。
   */
  const bodyCallRecords: AbsCallRecord[] = [];
  // fail-closed：记录通道唯一源 = B（EvalCallRecord/$assignRecord）
  const bCalls: EvalCallRecord[] = [];
  const prevCall = setEvalCallCollector((r) => bCalls.push(r));
  // 签名行的「有声明面」判据（见 synthetic 分支）：类入口名一次算好
  //（入口表的 `class` 形态 = 以类声明名导出的类）。
  const localClassEntries = new Set(entryInfos.filter((e) => e.form === "class").map((e) => e.name));
  /** Candidates for nudo:contract-entry-only (emitted after call records are known). */
  const entryOnlyCandidates: Array<{ name: string }> = [];
  /**
   * 非可调用 CJS 别名槽（`exports.version = version` 的普通值绑定）：入口表
   * 保留这些槽名用于导出面/执法对齐，但它们没有函数体可泛化；`entryInfos`
   * 的 cjs-slot + Identifier 正是「解析不到可调用声明」的兜底形态（可调用
   * 别名在索引里已改判为 function / class 形态）。check 对它们静默跳过，
   * 不得发误导性的 nudo:no-signature。
   */
  const nonCallableAliasEntries = new Set(
    entryInfos
      .filter((e) => e.form === "cjs-slot" && e.node.type === "Identifier")
      .map((e) => e.name),
  );
  for (const name of names) {
    // #152：@nudo:assume 校验 + 入口前提种子（无 assume → undefined，零行为变化）
    const assumePhi = assumePremisesPhiOf(name, source, file, issues);
    // #176：@nudo:invariant 校验 + 循环界种子（同上零行为变化）
    const inv = invariantSpecsOf(name, source, file, issues);
    // #367：引理消费记账——本函数的求值前清账（上一函数的消费不得串台）
    resetAssumeConsumed();
    // 目标函数入口求值（generalize 内部 invoke / L2）动态域内喂独立槽
    // （assume → 引理 phi；invariant → 循环 join/宽化位消费的 specs）
    const runSeeded = <T>(body: () => T): T => {
      if (assumePhi === undefined && inv === undefined) return body();
      return withAssumePremises(assumePhi?.phi ?? pTrue, () =>
        withInvariantSpecs(inv?.specs ?? [], body));
    };
    // @nudo:skip [returnsExpr]：不评估 body（host 传解析结果）。
    // 声明了返回类型 → 按声明上屏；未声明 → any（开发者主动退出推断，不是引擎债）。
    // L1 调用点义务由文件级 scan 照常执行；L2 入口 may-throw 不评估。
    if (checkOpts.skips?.has(name)) {
      const declared = checkOpts.skips.get(name) ?? null;
      const meta = extractFn(source, name, file);
      const params = meta?.params ?? [];
      const retAbs = declared ?? anyAbs;
      const isEntryFn =
        entryNames.has(name) ||
        name === "default" ||
        (entryNames.has("default") && isDefaultExportName(source, name));
      // 参数位仍按手写契约展示（skip 只停止 body 求值，不解除参数义务）
      const eff = effectiveContractCached(name);
      const contractParam = new Map<string, Abs>();
      if (eff) {
        // ABS-01：跨槽 binder 表（ref 可引用别的形参树 / 返回树里的 bind）
        const binders = eff.binders
          ? new Map<string, NudoConstraint>(Object.entries(eff.binders))
          : undefined;
        for (const p of eff.params) {
          contractParam.set(
            p.param,
            constraintToEntryAbs(p.constraint, p.param, undefined, binders),
          );
        }
      }
      // 机器面口径（Bug 1140）：与其它路径同款 `formatSigCached` ——
      // display = **人类面**渲染（formatShape，与终端签名行逐字同源），
      // detail = 稳定 term id 版。旧口径在这里用 `formatAbs`/`formatAbsMultiline`
      // ⇒ JSON 里带 `#exact` 与引擎内部 term 文本 ⇒ 机器消费方拿到的文本与
      // 用户看到的**不一致**（同一函数两个面）。
      const skipFmt = formatSigCached(retAbs, name);
      signatures.push({
        name,
        params,
        paramTypes: params.map((p) => {
          const a = contractParam.get(p);
          return a ? formatShape(a) : "any";
        }),
        abs: retAbs,
        display: skipFmt.display,
        detail: skipFmt.detail,
        conf: retAbs.conf,
        // ADR 0001 §4 D3：契约申报的真值随签名面走（发布门据此判断，不读源码）。
        ...(eff?.source !== undefined && eff.source !== "implicit"
          ? { contract: eff.source }
          : {}),
        ...(isEntryFn ? { entry: true } : {}),
      });
      // 返回后置照常执法：声明了返回类型就对着契约查（未声明 = any → 不猜）
      const skipReturnConstraint = enforcedReturnConstraint(eff);
      if (declared && eff && skipReturnConstraint) {
        const { display, contractSource } = recordReturnContract(
          name,
          skipReturnConstraint,
        );
        const retIssues = checkReturnConstraint(
          name,
          display,
          skipReturnConstraint,
          declared,
          {
            // #369 / #372：issue 构造处带函数声明位置
            loc: findFnLoc(file, name),
            source: contractSource,
            // Bug 1094：返回点的路径前提 Φ（用户引理前提）——skip 分支同样
            // 透传（函数级公理在 skip 面也成立；证明通道按「同项 ∧ 蕴含」
            // 口径消费 ⇒ 不会凭空制造确定违约）。assumeDisplay 一并带上 ⇒
            // Φ 被消费时归因（nudo:assume-relied）仍然可见（不得静默消费）。
            phi: assumePhi?.phi,
            phiPremises: assumePhi?.premises,
            assumeDisplay: assumePhi?.display,
            ...(eff.binders ? { binders: new Map(Object.entries(eff.binders)) } : {}),
          },
        );
        if (retIssues.some((i) => i.severity === "error")) returnViolated.add(name);
        issues.push(...retIssues);
      }
      continue;
    }
    // assume 前提喂独立槽：generalize 内部 callTranspiledExportFull 的入口
    // invoke 动态域内 div 等关系折叠消费（currentAssumePremises）
    // P1.2.7：body 求值期收集契约 readonly 目标（对象字段 / 只读写容器）上的
    // 写、删与 mutator 调用；仅映射 nudo:readonly-write，其余成员诊断照旧走
    // module/callsite 通道。
    const bodyWriteDiags: EvalMemberDiag[] = [];
    const prevMemberDiag = setMemberDiagCollector((d) => bodyWriteDiags.push(d));
    let g: PolyFn | undefined;
    try {
      g = runSeeded(() =>
        generalizeFromAst(name, source, {
          file,
          refine: {
            loadModule: refineLoad,
            fromFile: refineFrom,
            ...(autoBind !== undefined ? { autoBind } : {}),
            ...(projectDir !== undefined ? { projectDir } : {}),
          },
          depsFp,
          sidecarFp,
          modules: opts.modules,
          ...(checkOpts.inject ? { inject: checkOpts.inject } : {}),
          ...(canUsePreRoot && preRoot !== undefined
            ? { precomputedEvalRun: preRoot.run }
            : {}),
        }),
      );
    } finally {
      setMemberDiagCollector(prevMemberDiag);
    }
    if (g) {
      const seenWrites = new Set<string>();
      for (const d of bodyWriteDiags) {
        if (d.code !== DIAG.readonlyWrite) continue;
        const line = d.line ?? d.origin?.line;
        const column = d.column ?? d.origin?.column;
        const key = `${d.kind}:${d.name}:${line ?? 0}:${column ?? 0}`;
        if (seenWrites.has(key)) continue;
        seenWrites.add(key);
        issues.push({
          severity: "error",
          code: DIAG.readonlyWrite,
          fn: name,
          message:
            d.kind === "method"
              ? `Cannot call mutating method '${d.name}' on a readonly array or tuple`
              : `Cannot write or delete readonly '${d.name}'`,
          ...(line !== undefined ? { line } : {}),
          ...(column !== undefined ? { column } : {}),
        });
      }
    }
    if (!g) {
      if (nonCallableAliasEntries.has(name)) continue;
      const isEntryCandidate =
        entryNames.has(name) ||
        name === "default" ||
        (entryNames.has("default") && isDefaultExportName(source, name));
      if (
        opts.emitContractEntryOnly &&
        isEntryCandidate &&
        (name === "default" ||
          name.includes(".") ||
          localClassEntries.has(name) ||
          extractFn(source, name, file) !== undefined) &&
        effectiveContractCached(name) === undefined
      ) {
        entryOnlyCandidates.push({ name });
      }
      if (isEntryCandidate && entryThrowsMode !== "off") {
        const paramCount = estimateEntryParamCount(source, name, file);
        const anyParams = Array.from({ length: paramCount }, () =>
          abs({ k: "any" }, undefined, undefined, "path"),
        );
        const synthetic = {
          params: Array.from({ length: paramCount }, (_, i) => `_p${i}`),
          typeParams: anyParams.map((value) => ({ value })),
          symbolic: abs({ k: "any" }, undefined, undefined, "path"),
          formals: [],
        } as unknown as PolyFn;
        const effects = collectEntryMayThrows(source, name, synthetic, file, phi, mayThrowOpts);
        const throwsDisplayFallback = formatThrowsAbs(mayThrowEffectsToAbs(effects));
        const declared = declaredThrowsMerged(name);
        const remaining = filterGateThrows(effects, declared, ignoreThrows);
        const gateDisplay = formatThrowsAbs(mayThrowEffectsToAbs(remaining));
        if (gateDisplay && remaining.length > 0) {
          pushEntryMayThrowIssue(name, gateDisplay, remaining,
            `${name}(…)    throws ${gateDisplay}`);
        }
        // 名字在本文件里**有声明面**才给签名行：类入口（`C` / `C.m`）、默认
        // 导出、以及 `extractFn` 能定位的函数（声明式 / const 箭头 / 类方法）。
        // 索引新增的 CJS 出口槽名（`exports.greet = boom` 的 `greet`）在源码里
        // 没有声明 ⇒ 这里的 `_p0` 是**求值占位**（不是公共名，见 BUG-030 的
        // 同一论点），且被别名指向的本地函数本来已有一行 ⇒ 同一函数两条记录。
        // 入口执法（上面的 may-throw 归因）不受影响：只省掉伪造的签名行。
        const hasDeclaration =
          name === "default" ||
          name.includes(".") ||
          localClassEntries.has(name) ||
          extractFn(source, name, file) !== undefined;
        if (hasDeclaration) {
          signatures.push({
            name,
            params: synthetic.params,
            paramTypes: synthetic.params.map(() => "any"),
            abs: synthetic.symbolic,
            display: throwsDisplayFallback
              ? `any throws ${throwsDisplayFallback}`
              : "any",
            detail: `${name}: any`,
            conf: "path",
            ...(throwsDisplayFallback ? { throws: throwsDisplayFallback } : {}),
            entry: true,
          });
        }
        continue;
      }
      issues.push({
        severity: "warning",
        code: DIAG.noSignature,
        message: `${name}: could not generalize a symbolic Abs`,
        suggestion: "add @nudo:case or make the body algebraically evaluable",
        fn: name,
      });
      continue;
    }
    const isEntry =
      entryNames.has(name) ||
      name === "default" ||
      (entryNames.has("default") && isDefaultExportName(source, name)) ||
      (name.includes(".") && entryNames.has(name));
    if (
      opts.emitContractEntryOnly &&
      isEntry &&
      (name === "default" ||
        name.includes(".") ||
        extractFn(source, name, file) !== undefined) &&
      effectiveContractCached(name) === undefined
    ) {
      entryOnlyCandidates.push({ name });
    }
    // L2 入口 throws：any/nullish 危险操作的效果（design-cli-semantics §3）
    let throwsDisplay: string | undefined;
    if (isEntry && entryThrowsMode !== "off") {
      const effects = runSeeded(() => collectEntryMayThrows(source, name, g, file, phi, mayThrowOpts));
      // 展示层始终上屏未过滤 throws（门禁过滤 ≠ 藏事实）
      throwsDisplay = formatThrowsAbs(mayThrowEffectsToAbs(effects));
      const declared = declaredThrowsMerged(name);
      const remaining = filterGateThrows(effects, declared, ignoreThrows);
      const gateDisplay = formatThrowsAbs(mayThrowEffectsToAbs(remaining));
      if (gateDisplay && remaining.length > 0) {
        const sigLine = (): string => formatEntrySigLine(name, g, gateDisplay);
        const issue = pushEntryMayThrowIssue(name, gateDisplay, remaining, sigLine());
        if (fnTrials.hasPending(g.symbolic)) fnTrialTextRefreshers.push(() => { issue.actual = sigLine(); });
      }
    } else if (isEntry) {
      // 展示层仍上屏 throws（off 只关执法，不藏事实）
      const effects = runSeeded(() => collectEntryMayThrows(source, name, g, file, phi, mayThrowOpts));
      throwsDisplay = formatThrowsAbs(mayThrowEffectsToAbs(effects));
    }

    entryFns.set(name, g);
    // 返回位待补 ⇒ 现在不格式化（formatSigCached 按 Abs 身份缓存）：签名行
    // 先按占位入表，flush 后重算（见 flushFnReturnTrials）。L0 命中时 symbolic
    // 是稳定对象：格式化结果可 WeakMap 复用
    const pendingTrial = fnTrials.hasPending(g.symbolic);
    // design §2：无约束 = any（缺 value 或真 any）；真 unknown = 引擎债，不得伪装成 any。
    // 截断的声明域印注解原文——与签名行 / actual 行同源（formatEntryParamType）。
    const paramTypes = g.typeParams.map((_, i) => formatEntryParamType(g, i));
    const signatureFace = (f: { display: string; detail: string }): { display: string; detail: string } => ({
      display: throwsDisplay ? `${f.display} throws ${throwsDisplay}` : f.display,
      detail: f.detail,
    });
    const face = pendingTrial
      ? { display: "", detail: "" }
      : signatureFace(formatSigCached(g.symbolic, name));
    signatures.push({
      name,
      // 解构形参展示 `{ grade, findings }`，不落 `_p0`（#64：契约要上屏）
      params:
        g.formals && g.formals.length > 0
          ? formalParamSignatureNames(g.formals)
          : g.params,
      paramTypes,
      abs: g.symbolic,
      display: face.display,
      detail: face.detail,
      conf: g.symbolic.conf,
      ...(throwsDisplay ? { throws: throwsDisplay } : {}),
      ...(g.contractSource !== undefined ? { contract: g.contractSource } : {}),
      ...(isEntry ? { entry: true } : {}),
    });
    if (pendingTrial) {
      const sig = signatures[signatures.length - 1]!;
      fnTrialValues.push(g.symbolic);
      fnTrialTextRefreshers.push(() => {
        const f = signatureFace(formatSigCached(g.symbolic, name));
        sig.display = f.display;
        sig.detail = f.detail;
      });
    }

    // 真 unknown = 推导失败（design §2 / §5）：返回位或参数位都要报引擎债。
    // **预算截断不是推导失败**：已有 nudo:recursion-truncated / fork-truncated，
    // 不得再叠 nudo:unknown-inference（否则 agent 会去修不存在的引擎债）。
    // **精确 undefined 值不是引擎债**（Bug 22）：undefAbs 是 unknown 形状 +
    // lit(undefined) term——`return undefined` / `void 0` / 缺省 return 都落此，
    // 带 lit term 即有值证据，须排除（与 check-assign/diagnostics/promise/class
    // 四处 `!term` 同口径）。
    const unknownParamIdx = g.typeParams.findIndex(
      // Bug 22/24 同口径：unknown 形状 + lit term（undefAbs / 契约 lit(null)·
      // lit(undefined) 成员）是有值证据，不是引擎债——与 symbolicTrueUnknown
      // 的排除一致。BUG-137：判据走 isTrueUnknownAbs（含「sum 里有 unknown」）。
      (t) => isTrueUnknownAbs(t.value),
    );
    const budgetExplained =
      truncated.has(name) ||
      // Bug 389：`conf=opaque` 通常意味着「路径没覆盖」⇒ 已解释；但**因 env
      // 门禁而 opaque**（源码声明了 `@nudo:env` 而那个 env 没解析出全局 ⇒
      // 函数体 fail-closed）不是「已解释」——那正是「推断没成功」，唯一能提示
      // 它的 `nudo:unknown-inference` 不能被吞（否则用户把 env 名写错的那一刻，
      // 唯一的失败信号恰好消失）。
      (g.symbolic?.conf === "opaque" && !g.envGated) ||
      (g.symbolic?.shape?.k === "sum" &&
        g.symbolic.shape.members.every((m) => m.shape.k === "unknown" || m.shape.k === "any"));
    const symbolicTrueUnknown = isTrueUnknownAbs(g.symbolic);
    if ((symbolicTrueUnknown || unknownParamIdx >= 0) && !budgetExplained) {
      const where =
        symbolicTrueUnknown
          ? `${name} => unknown`
          : `${name} param ${g.params[unknownParamIdx] ?? `#${unknownParamIdx}`}: unknown`;
      issues.push({
        severity: "warning",
        code: DIAG.unknownInference,
        message: `${name}: signature has true unknown (inference failed)`,
        actual: where,
        expected: "computable Abs (any = unconstrained, unknown = engine debt)",
        // Bug 1062（族 46）：本诊断此前把「`@nudo:replace` 的目标文本没命中」
        // 说成「推断精度不够」⇒ 归因错误 ⇒ 用户只看到 unknown-inference。
        // service 侧已加「点名目标文本」的显式诊断（`nudo:directive-syntax`），
        // 这里补一句归因提示，把「指令没生效」这条可能性点出来。
        suggestion:
          "add @nudo:case / env mock / refine, or confirm the body is algebraically evaluable; " +
          "if you used @nudo:replace, check the target text matches the source",
        fn: name,
      });
    }

    // 有效契约（源码 @nudo:contract/@nudo:contract ∪ 侧车同名手写绑定）：
    // - conflict（常数界交叉矛盾）→ nudo:contract-conflict，fn 级一次
    // - 参数名对不上形参表 → nudo:contract-param-mismatch（C4.5；不再静默跳过）
    // - 返回后置仅 handwritten 执法（generated = 事实快照，drift 另行）
    if (hasRefineDirective || (exportedNames?.has(name) ?? false)) {
      const eff = effectiveContractCached(name);
      if (isEnforcedContract(eff)) {
        // C4.1：契约面 = formals（默认参名 / rest 裸名 / 解构顶层绑定名）
        // 形参名对不上形参表 → nudo:contract-param-mismatch（C4.5；不再静默跳过）
        // ——与跨模块桥接路径共用 unmatchedContractParams（Bug 1023 同口径）
        const unknownParams = unmatchedContractParams(eff, g.params, g.formals ?? []);
        if (unknownParams.length > 0) {
          issues.push(
            paramMismatchIssue(name, unknownParams, g.params, g.formals ?? []),
          );
        }
      }
      // Bug 374：位置 = 出错的 @nudo:contract 指令行（参数位取该参数的那条段；
      // 返回位取 `return` 那条段）；找不到指令则省略位置。
      const contractLocs = contractSegmentLocs(source, name);
      const locOf = (param: string): { line?: number; column?: number } => {
        const hit = contractLocs.find((c) => {
          const head = c.segment.trim().split(/\s+/)[0];
          return head === param;
        });
        return hit?.loc
          ? { line: hit.loc.line, ...(hit.loc.column !== undefined ? { column: hit.loc.column } : {}) }
          : {};
      };
      if (eff?.conflict) {
        if (eff.conflict.params.length > 0) {
          issues.push({
            severity: "error",
            code: DIAG.contractConflict,
            message: `${name}: handwritten contract conjunction unsatisfiable (${eff.conflict.params.join(", ")})`,
            suggestion: "check whether the source @nudo:contract and the same-name sidecar binding have contradictory constant bounds",
            fn: name,
            ...locOf(eff.conflict.params[0]!),
          });
        }
        if (eff.conflict.returns) {
          issues.push({
            severity: "error",
            code: DIAG.contractConflict,
            message: `${name}: handwritten contract conjunction unsatisfiable on the return slot`,
            suggestion:
              "check whether the source @nudo:contract return and the sidecar fn() return constraint are contradictory (the return slot is not enforced when they are)",
            fn: name,
            ...locOf("return"),
          });
        }
      }
      // Bug 1141：合取**不可判定**（结构型组合：union / fn / 结构型∧标量…）
      // ——不是「不可满足」（既有义务继续执法），但**另一侧**的义务确实没被
      // 执法 ⇒ 显式报出（warning 级：能力边界不是用户代码矛盾 ⇒ 不该把门禁
      // 判红；但绝不静默丢掉那一侧）。
      const undecidable = eff?.undecidable;
      if (undecidable !== undefined && undecidable.params.length > 0) {
        issues.push({
          severity: "warning",
          code: DIAG.contractConflict,
          message: `${name}: contract conjunction not computable (${undecidable.params.join(", ")}) — only one side is enforced`,
          suggestion:
            "structural contracts (shape / array / union / fn) cannot be combined in this slot; the other side's obligations are NOT enforced — merge them by hand",
          fn: name,
          ...locOf(undecidable.params[0]!),
        });
      }
      if (undecidable?.returns) {
        issues.push({
          severity: "warning",
          code: DIAG.contractConflict,
          message: `${name}: contract conjunction not computable on the return slot — only one side is enforced`,
          suggestion:
            "structural return constraints cannot be combined in this slot; the other side's obligations are NOT enforced — merge them by hand",
          fn: name,
          ...locOf("return"),
        });
      }
      // 返回后置仅 handwritten 执法（generated = 事实快照，drift 另行）；
      // 返回位 conflict（合取不可满足）时跳过——矛盾契约不该误诊为函数体违例
      const fnReturnConstraint = enforcedReturnConstraint(eff);
      if (eff && fnReturnConstraint) {
        const { display, contractSource } = recordReturnContract(
          name,
          fnReturnConstraint,
        );
        // #367：本次证明**实际消费过**的引理（记账集 ∩ 本函数声明的合法前提）
        const consumedAssume = assumePhi
          ? new Set(
              assumePhi.display.filter((_, i) =>
                assumeConsumed().includes(assumePhi.premises[i]!),
              ),
            )
          : undefined;
        // BUG-084：本次求值**实际实施过**的循环不变式（账本 ∩ 本函数声明的
        // 合法 spec，display 与 specs 同序）。声明了但零贡献（无循环 / 结构
        // 不匹配）的 spec 不在账本里 ⇒ 不再被说成「证明依赖了它」。
        const consumedInvariant = inv
          ? new Set(
              inv.display.filter((_, i) => {
                const spec = inv.specs[i];
                return spec !== undefined && invariantConsumed().includes(spec);
              }),
            )
          : undefined;
        const checkReturn = (): CheckIssue[] =>
          checkReturnConstraint(name, display, fnReturnConstraint, g.symbolic, {
            // #369 / #372：issue 构造处带函数声明位置
            loc: findFnLoc(file, name),
            source: contractSource,
            assumeDisplay: assumePhi?.display,
            invariantDisplay: inv?.display,
            consumedAssume,
            consumedInvariant,
            // Bug 1094：返回点的**路径前提 Φ** = 用户引理前提
            //（`@nudo:assume` 的前提 Φ）——证明通道的 Φ 侧。
            // 项身份：前提项用**真实形参名**（`termVar(name)`），泛化后的返回
            // 项在形参**有契约**时同样锚在真实名上（`constraintToEntryAbs`）
            // ⇒ 同项判定能对上；无契约时返回项锚在 α 名（A1…）⇒ 对不上 ⇒
            // Φ 侧不生效（保守少证，不假红）。
            phi: assumePhi?.phi,
            phiPremises: assumePhi?.premises,
            ...(eff.binders ? { binders: new Map(Object.entries(eff.binders)) } : {}),
          });
        if (pendingTrial) {
          // 判的是返回值本身 ⇒ 推迟到返回位补全之后。引理账本是函数级动态
          // 状态（下一函数入口清账；Φ 侧判定会就地读写）⇒ 这里先存下本函数的
          // 账本，重判时装回
          const ledger = {
            assume: [...assumeConsumed()],
            invariant: [...invariantConsumed()],
          };
          fnTrialReturnChecks.push({
            name,
            after: issues[issues.length - 1],
            run: () => withAssumeLedger(ledger, checkReturn),
          });
          fnTrialPendingReturnChecks.add(name);
        } else {
          const retIssues = checkReturn();
          if (retIssues.some((i) => i.severity === "error")) returnViolated.add(name);
          issues.push(...retIssues);
        }
      }
      // T10a drift 候选：**落盘的 `@generated` 段**（不是「有效契约的来源」）。
      //
      // 生成段是 emit 时刻的固化快照，它的陈旧性与「谁在有效契约里赢」无关。
      // BUG-251：旧门槛 `eff.source === "generated"` ⇒ 源码 `@nudo:contract`
      // 一出现，该函数的落盘生成段就**永不**进漂移候选 ⇒ 陈旧生成段零告警
      // （假绿），而**同一文件** `contract --emit --exit-on-diff` 判「会变 /
      // exit 1」⇒ 两面结论相反；加一行注释就让告警整条消失（非单调）。
      const generatedSegment = eff?.generated;
      if (generatedSegment !== undefined) {
        driftCandidates.push({
          fnName: name,
          paramNames: g.params,
          eff: {
            fnName: name,
            params: generatedSegment.params,
            ...(generatedSegment.returns !== undefined
              ? { returns: generatedSegment.returns }
              : {}),
            source: "generated",
          },
        });
      }
    }

    // generalize 的 symbolic 已同源求过 body——opaque 判定直接用其 conf
    // （fail-closed：不再重复 analyzeFn；求值失败面由 B 回落观测承担）
    //
    // Bug 389：**因 env 门禁而 opaque** 不报这条 info——门禁的含义是「那个 env
    // 没解析出来，函数体没跑」⇒ 正确信号是 `nudo:unknown-inference`（warning，
    // 「推断失败了」），不是「conf=opaque，加个 @nudo:case 或调用点」（把用户
    // 引向错误方向）。
    if (g.symbolic.conf === "opaque" && !truncated.has(name) && !g.envGated) {
      const loc = findFnLoc(file, name);
      issues.push({
        severity: "info",
        code: DIAG.opaqueResult,
        message: `${name}(...): conf=opaque (path not covered, or native)`,
        suggestion: opaqueEnvHint ? OPAQUE_ENV_HINT : OPAQUE_EVIDENCE_HINT,
        fn: name,
        ...(loc.line !== undefined ? { line: loc.line } : {}),
        ...(loc.column !== undefined ? { column: loc.column } : {}),
      });
    }
  }

  for (const [label, reasons] of truncated) {
    // fork/递归截断 = **预算观测**（A2），不是质量失败——降为 info，避免 agent 绿后空转
    if (label === FORK_TRUNCATION_LABEL) {
      // DX：suggestion 给具体修值——观测 fork 次数 ×1.5 向上取整到千（≥20000），
      // 观测不可得回 20000 默认推荐（suggestedForkCeiling 单源）
      const observedForks = getAbsCallBudgetStats().forks;
      const forksFix = suggestedForkCeiling(observedForks);
      issues.push({
        severity: "info",
        code: DIAG.forkTruncated,
        message: `Branch expansion was truncated (fork budget); affected results widened to unknown#opaque (budget)`,
        suggestion: `fix: package.json#nudo.analysis.maxForks=${forksFix} (observed ${observedForks} forks this run), or @nudo:budget forks=${forksFix} on the function — non-blocking`,
      });
      continue;
    }
    // 联合宽度截断：不是某个函数的递归，也不是 fork / 调用预算——专用文案
    if (label === UNION_TRUNCATION_LABEL) {
      const stats = getAbsCallBudgetStats();
      const texts = unionTruncationTexts(stats.unions, stats.maxUnions);
      issues.push({
        severity: "info",
        code: DIAG.unionTruncated,
        message: texts.message,
        suggestion: texts.suggestion,
      });
      continue;
    }
    // promise 微队列溢出 / drain 抛错：不是递归——专用文案
    if (label === PROMISE_MICRO_OVERFLOW_LABEL) {
      issues.push({
        severity: "info",
        code: DIAG.promiseMicroTruncated,
        message: `Promise microtask queue hit its hard cap; further then/catch callbacks were dropped (results stay fail-closed)`,
        suggestion: "optional: reduce top-level Promise.then fan-out — non-blocking",
      });
      continue;
    }
    if (label === PROMISE_MICRO_ERROR_LABEL) {
      issues.push({
        severity: "info",
        code: DIAG.promiseMicroError,
        message: `A promise microtask threw while draining; the error was recorded and did not rewrite the synchronous return value`,
        suggestion: "optional: inspect the then/catch callback for a throw path — non-blocking",
      });
      continue;
    }
    // Math 原生折叠抛错（宿主篡改/分叉的 Math.*）：拓宽不是递归——专用文案
    if (label === MATH_FOLD_ERROR_LABEL) {
      issues.push({
        severity: "info",
        code: DIAG.mathFoldError,
        message: `A Math native fold threw during analysis (host-tampered or divergent Math.*); the result was widened to number`,
        suggestion:
          "optional: keep Math.* builtins unmodified in analyzed code, or mock them with @nudo:mock — non-blocking",
      });
      continue;
    }
    // 宿主副作用未执行（网络/定时器）：不是递归、不是预算——专用文案，
    // 避免「Recursive evaluation of 'fetch'」误导
    if (label.startsWith(HOST_EFFECT_LABEL_PREFIX)) {
      const hostName = label.slice(HOST_EFFECT_LABEL_PREFIX.length);
      // DX：suggestion 带可直接粘贴的单行 @nudo:mock 骨架（按 fetch/定时器/
      // 构造器分族，单源 hostEffectMockSkeleton）；骨架实跑验证过——粘贴进
      // 被分析函数的 JSDoc 后本诊断消失、结果恢复精确
      const skeleton = hostEffectMockSkeleton(hostName);
      issues.push({
        severity: "info",
        code: DIAG.hostEffectBlocked,
        message: `Host function '${hostName}' is not executed during analysis (network/timer side effect); result widened to unknown#opaque`,
        suggestion: skeleton
          ? `mock it: ${skeleton} (single line, in the calling function's JSDoc), or pass the value in from a call site — non-blocking`
          : "optional: mock it with @nudo:mock / @nudo:env, or pass the value in from a call site — non-blocking",
        fn: hostName,
      });
      continue;
    }
    // 循环迭代预算（两段 maxIters/MAX_CONCRETE_LOOP_ITERS 仍未终止）：不是
    // 递归、不是调用预算——@nudo:budget calls=/depth= 抬不动（#158 后续）
    if (label === LOOP_TRUNCATION_LABEL) {
      issues.push({
        severity: "info",
        code: DIAG.loopTruncated,
        message: `A loop did not terminate within its iteration budget (abstract unroll cap reached and the exit condition stayed concrete-true); affected loop state was widened (bounded, not exact)`,
        suggestion:
          "optional: restructure so the exit condition becomes abstract (data-dependent) within a few iterations, or pin the result with @nudo:case / @nudo:contract — non-blocking",
      });
      continue;
    }
    // 同文件契约面解析抛异常（引擎内部异常——用户面失败全走 diag 通道
    // 不抛，见 makeSameFileFaceResolver）：折 undefined 是今日授权（面留
    // 空 = 调用边界契约不适用），但不得静默 ⇒ nudo:internal 可观测。
    if (label.startsWith(SAME_FILE_FACE_ERROR_PREFIX)) {
      const fn = label.slice(SAME_FILE_FACE_ERROR_PREFIX.length);
      issues.push({
        severity: "info",
        code: DIAG.internal,
        message: `Resolving the same-file contract face for '${fn}' threw inside the analyzer; the face was left empty (call-boundary contract not applied) — engine defect, not a source problem`,
        suggestion:
          "please report this as an engine bug with the analyzed file attached",
        fn,
      });
      continue;
    }
    // 类型注解的具名类型展开到界（contract/ts-type-shape.ts 的环守卫与展开
    // 预算）：不是调用截断——`@nudo:budget` 抬不动，必须专用码与专用文案
    // （与 service 分析器面同码同级同措辞，见 analyzer-orchestrate-uncached.ts
    // 的同名分支）。
    if (label === TYPE_EXPANSION_BUDGET_LABEL) {
      issues.push({
        severity: "info",
        code: DIAG.typeExpansionTruncated,
        message:
          "A type annotation exceeded the type-expansion budget (depth or size); affected positions in the declared domain were widened to any (bounded, not exact)",
        suggestion:
          "optional: simplify the annotation (fewer nested generics / smaller recursive types) or pin the domain with @nudo:contract — non-blocking",
      });
      continue;
    }
    if (label.startsWith(TYPE_RECURSION_LABEL_PREFIX)) {
      const declName = label.slice(TYPE_RECURSION_LABEL_PREFIX.length);
      issues.push({
        severity: "info",
        code: DIAG.typeExpansionTruncated,
        message: `Recursive type '${declName}' was unfolded up to its depth bound; the frontier was widened to any (bounded, not exact)`,
        suggestion:
          "optional: pin the domain with @nudo:contract, or accept the bounded unfolding — raising @nudo:budget will not change this",
      });
      continue;
    }
    // 调用截断归因（#158）：全是 cycle → 「调用环」文案（抬预算无效）；
    // 否则按 depth/calls 指明可抬的预算维。到达此处的都是调用截断标签
    // （fork/promise/math/host-effect/loop/face-resolve/type-expansion 已分流），
    // reasons 非空。
    const allCycle = reasons.size > 0 && [...reasons].every((r) => r === "cycle");
    const depth = reasons.has("depth");
    const calls = reasons.has("calls");
    // DX：depth/calls 臂的 @nudo:budget quickfix 带具体建议值——从预算统计读
    // 观测深度/调用数（A/B 两路径取大，×2 向上取整），统计不可得回默认 ×2
    // （depth 64→128、calls 20000→40000；单源 suggested{Depth,Calls}Ceiling）。
    // cycle 臂不抬预算（文案已明说），不消费这两个值。
    const recursionStats = getAbsCallBudgetStats();
    const observedDepth = Math.max(recursionStats.depth, recursionStats.evalDepth);
    const depthFix = suggestedDepthCeiling(observedDepth);
    const callsFix = suggestedCallsCeiling(
      Math.max(recursionStats.calls, recursionStats.evalCalls),
    );
    // BUG-172：depth 已到宿主栈安全线 ⇒ 再抬预算必然 RangeError。此时不给
    // depth 建议（也不发 depth quickfix），改指向结构 / 契约。
    const depthAtCeiling = observedDepth >= MAX_SAFE_CALL_DEPTH;
    const suggestion = allCycle
      ? "a call cycle is not a budget: make the recursion arguments vary per level, narrow the base case, or declare @nudo:contract — raising @nudo:budget will not change this"
      : calls && !depth
        ? `raise the function budget with @nudo:budget calls=${callsFix} (or narrow the recursion base case / declare @nudo:contract return)`
        : depth && !calls && depthAtCeiling
          ? `the call-depth budget is already at the host-stack safe ceiling (${MAX_SAFE_CALL_DEPTH}); raising it further can overflow the host stack — narrow the recursion base case or declare @nudo:contract return`
          : depthAtCeiling
            ? `the call-depth budget is already at the host-stack safe ceiling (${MAX_SAFE_CALL_DEPTH}); raising it further can overflow the host stack — narrow the recursion base case / declare @nudo:contract return (the total-calls dimension may still be raisable)`
            : depth && !calls
              ? `raise the function budget with @nudo:budget depth=${depthFix} (or narrow the recursion base case / declare @nudo:contract return)`
              : `raise the function budget with @nudo:budget calls=${callsFix} depth=${depthFix} (or narrow the recursion base case / declare @nudo:contract return)`;
    issues.push({
      severity: "info",
      code: DIAG.recursionTruncated,
      message: allCycle
        ? `Recursive evaluation of '${label}' hit a call cycle (same abstract arguments already on the stack); result widened to unknown#opaque (cycle — budget cannot lift this)`
        : `Recursive evaluation of '${label}' was truncated (${depth && calls ? "depth/size budget" : depth ? "call-depth budget" : calls ? "total-calls budget" : "depth/size budget"}); result widened to unknown#opaque (budget — not inference debt)`,
      suggestion,
      reason: allCycle ? "cycle" : depth && calls ? "budget" : depth ? "depth" : calls ? "calls" : "budget",
      fn: label,
    });
  }

  // 一次执行态求值：结构赋值记录 + 顶层绑定表（scanLiteralCalls 实参
  // 解析用）+ 执行态调用记录（T10a drift 的今日域证据，与 emit 同源）。
  // evaluator 优先（迁移件 2：$recordBinding/$assignRecord 插桩 + $callNamed
  // EvalCallRecord）；失败 fail-closed。
  // Bug 363 / BUG-023：赋值记录与**调用记录**收集器都已在函数循环**之前**
  // 安装（窗口含函数体求值）——这里不再二次安装，只消费累积的记录。
  const varAbs = new Map<string, Abs>();
  // 函数循环（含 generalize 的函数体求值）结束 ⇒ 此后的记录才是**顶层执行态**
  const bodyCallCount = bCalls.length;
  let evalBindings: Map<string, unknown> | undefined;
  let unsupportedRecords: ReturnType<typeof unsupportedRecordsOf> = [];
  const evalAnalyze = evalAnalyzeOpts(checkOpts);
  /** 模块**装载期必然抛**的句法证据（A#1）；只在 `module-throw` 回落时勘测 */
  let moduleThrow: DefiniteModuleThrow | undefined;
  const toCallRecord = (r: EvalCallRecord): AbsCallRecord => ({
    fnName: r.fnName,
    args: r.args,
    result: r.result,
    callLoc: r.callLoc,
  });
  let topLevelEvalCalls: EvalCallRecord[] = [];
  try {
    if (canUsePreRoot && preRoot !== undefined) {
      const run = preRoot.run;
      unsupportedRecords = unsupportedRecordsOf(run);
      evalBindings = bindingsOf(run);
      topLevelEvalCalls = [...preRoot.calls];
      for (const rec of preRoot.assignRecords) records.push(rec);
      if (evalBindings) {
        for (const [k, v] of evalBindings) {
          if (v && typeof v === "object" && "shape" in (v as object) && "conf" in (v as object)) {
            varAbs.set(k, v as Abs);
          }
        }
        callRecords.push(...preRoot.calls.map(toCallRecord));
        bodyCallRecords.push(...bCalls.slice(0, bodyCallCount).map(toCallRecord));
      }
    } else {
      const evalAttempt = tryRunTranspiledDetailed(source, evalAnalyze);
      const evalRun = evalAttempt.run;
      // 回落原因可观测（Bug 380 的 detailed 面）：`module-throw` 是**程序自己
      // 的抛**（NudoThrow），导出全丢 ⇒ 下面按**句法证据**判「装载必抛」并
      // fail-closed（见 `definiteModuleThrowOf`）。
      if (evalRun === undefined && evalAttempt.fallback?.reason === "module-throw") {
        moduleThrow = definiteModuleThrowOf(file);
      }
      if (evalRun !== undefined) unsupportedRecords = unsupportedRecordsOf(evalRun);
      evalBindings = evalRun ? bindingsOf(evalRun) : undefined;
      topLevelEvalCalls = bCalls.slice(bodyCallCount);
      if (evalBindings) {
        for (const [k, v] of evalBindings) {
          if (v && typeof v === "object" && "shape" in (v as object) && "conf" in (v as object)) {
            varAbs.set(k, v as Abs);
          }
        }
        callRecords.push(...topLevelEvalCalls.map(toCallRecord));
        bodyCallRecords.push(...bCalls.slice(0, bodyCallCount).map(toCallRecord));
      }
    }
  } catch {
    /* B 失败 fail-closed（无 Abs 兜底） */
  } finally {
    setEvalAssignCollector(prevAssign);
    setEvalCallCollector(prevCall);
  }
  // 局部降级上屏（nudo:unsupported-syntax，Warning）：能力边界只让步部分
  // 声明时，引擎**仍然**分析了其余代码 —— 这不是门禁失败，但绝不能静默。
  // 每个声明一条（同一 reason/位置只报一次）；summary.degraded 计条数。
  {
    const seen = new Set<string>();
    for (const rec of unsupportedRecords) {
      // TS-only 声明语句（`import x = require()`）在 TS 源码里是类型层
      // 构造，运行时无对应语义 ⇒ 保持零诊断（与 L2 归因豁免同口径）。
      if (rec.reason.startsWith("statement:TS")) continue;
      const key = `${rec.scope ?? ""}\0${rec.reason}\0${rec.loc?.line ?? ""}:${rec.loc?.column ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      issues.push({
        severity: "warning",
        code: DIAG.unsupportedSyntax,
        message: `unsupported syntax (${rec.reason}) — declaration degraded to unknown; sibling declarations were still analyzed`,
        ...(rec.scope ? { fn: rec.scope } : {}),
        ...(rec.loc?.line !== undefined ? { line: rec.loc.line } : {}),
        ...(rec.loc?.column !== undefined ? { column: rec.loc.column } : {}),
        suggestion:
          "rewrite the declaration in a modeled form, or mark it explicitly with `@nudo:skip => T` (functions) / `// @nudo:opaque => T` (statements)",
      });
    }
  }

  // fail-closed：B 绑定表缺失（eval-incapable 文件）→ 无绑定表；
  // 「部分覆盖」改为「显式无信息」，与 unknown=引擎债 原则一致
  void evalBindings;

  // A#1（module-throw fail-closed）：模块装载期**必然**抛 ⇒ 引擎拿不到任何
  // 导出（L2 无证据、签名退化成 unknown）⇒ 旧口径零诊断 + exit 0 = **假绿**
  // （一个引擎完全没能分析的模块被判绿）。
  //
  // 只认**句法证据**（顶层无条件 `throw`，见 `definiteModuleThrowOf`）：引擎
  // 抽象域上的「必抛」混着宿主 API 近似的产物——真实包实测（typescript /
  // react-dom / vitest 的 6 个文件）顶层没有 `throw` 语句却回落 `module-throw`
  // （react-dom 的两个 cjs bundle 原生 `require()` 实测成功）⇒ 拿引擎结论做
  // 门禁 = **假红**。条件抛 / try 内抛 / 引擎近似抛一律不进闸门（现状不变）；
  // `unsupported:*` / `internal` 两条回落通道也不受影响（各自的 fail-closed
  // 归因已存在）。
  //
  // 抑制口径与其它 L2 诊断同源：`--entry-throws off` 关闸、`--entry-throws
  // warning` 降档、`--ignore-throws <Kind>` 按抛出类型名放行（只对句法上判得
  // 出类型的 `throw new X(…)` 生效；判不出类型时不猜）。
  if (moduleThrow !== undefined && entryThrowsMode !== "off") {
    const kind = moduleThrow.kind;
    if (kind === undefined || !isThrowsIgnored(kind, ignoreThrows)) {
      const thrown = kind !== undefined ? ` ${kind}` : "";
      issues.push({
        severity: entryThrowsMode === "warning" ? "warning" : "error",
        code: DIAG.moduleThrow,
        message: `module initializer always throws${thrown} — the module cannot be imported, so every export is unavailable (module not analyzed)`,
        actual: `throw at line ${moduleThrow.line}`,
        expected: "module initializer that can complete, or a conditional throw",
        suggestion:
          kind !== undefined
            ? `guard the throw if the module should be importable; if throwing at load is intended, ignore it with --ignore-throws ${kind} (or --entry-throws off)`
            : "guard the throw if the module should be importable; --entry-throws off disables this gate",
        line: moduleThrow.line,
        column: moduleThrow.column,
      });
    }
  }

  const callIssues = canSkipLiteralCallScan(source, file)
    ? []
    : scanLiteralCalls(source, names, phi, {
        loadModule: opts.loadModule,
        // 与 generalize / 返回后置同一 fromFile 口径：ambient 侧车按真实
        // 路径解析（opts.fromFile），filePath 仅是报告标签
        fromFile: refineFrom,
        file,
        varAbs,
        // 只用**顶层执行态**记录：函数体求值期（generalize）的记录只作
        // drift 的无顶层证据回退（BUG-023），不得改写调用点实参解析
        bCalls: topLevelEvalCalls,
        ...(autoBind !== undefined ? { autoBind } : {}),
        ...(projectDir !== undefined ? { projectDir } : {}),
        ...(opts.inject ? { inject: opts.inject } : {}),
      });
  issues.push(...callIssues);

  // 调用点 result 对 return 后置再对账（eval 执行态精确值 ⊭ 声明）。
  // 符号返回常被循环/抽象参数 widen——这里补上「有具体调用点」时的确定违例。
  // 入口符号面已报过的函数不再按调用点重复报（同码同文双计）。
  //
  // `rel(...)` 返回义务额外处理：
  // - 顶层调用记录：实参可常量化 ⇒ 交既有证明通道裁决（确定违约 error /
  //   确定满足不公告）；不可判定 ⇒ 保留原关系约束走既有 `unproven-return`；
  // - 函数体内调用记录（bodyCallRecords）：只处理**可常量化**的关系义务
  //   （只补确定结论，不为符号调用新增 warning 噪音）。
  if (
    returnContracts.size > 0 &&
    (callRecords.length > 0 || bodyCallRecords.length > 0)
  ) {
    const seenRet = new Set<string>();
    const recheckCall = (rec: AbsCallRecord, onlyResolvedRel: boolean): void => {
      const rc = returnContracts.get(rec.fnName);
      if (!rc) return;
      if (returnViolated.has(rec.fnName) || fnTrialPendingReturnChecks.has(rec.fnName)) return;
      const isRel = rc.constraint.relational !== undefined;
      const resolvedConstraint = isRel
        ? resolveRelationalConstraintAtCall(rc.constraint, rec.args, rc.params ?? [])
        : undefined;
      if (onlyResolvedRel && resolvedConstraint === undefined) return;
      const effectiveConstraint = resolvedConstraint ?? rc.constraint;
      // 关系义务的裁决依赖调用实参（同一 result 在不同实参下结论可不同：
      // clampAbove(1,5) 与 clampAbove(5,1) 都返回 5）⇒ 去重键必须带上实参。
      const k = `${rec.fnName}\0${formatAbs(rec.result)}${isRel ? `\0${rec.args.map((a) => formatAbs(a)).join(",")}` : ""}`;
      if (seenRet.has(k)) return;
      seenRet.add(k);
      const retIssues = checkReturnConstraint(
        rec.fnName,
        rc.display,
        effectiveConstraint,
        rec.result,
        {
          // #369 / #372：issue 构造处带函数声明位置（被违约函数的声明处）
          loc: findFnLoc(file, rec.fnName),
          // #378：约束来源随 returnContracts 走（源码指令 vs 侧车 fn() 返回槽）
          source: rc.source,
          ...(rc.binders ? { binders: rc.binders } : {}),
        },
      );
      if (retIssues.some((i) => i.severity === "error")) returnViolated.add(rec.fnName);
      issues.push(...retIssues);
    };
    for (const rec of callRecords) recheckCall(rec, false);
    for (const rec of bodyCallRecords) recheckCall(rec, true);
  }

  // T10a：固化生成段 drift——generated 快照 ≠ 今日重算 → warning
  // （在执行态调用记录就绪后跑：今日域证据与 emit 的 callsite case 同源）
  if (driftCandidates.length > 0) {
    // Bug 366：`--from` 提供的**跨文件**调用点证据进入同一条 drift 判定通道。
    // 此前「今日域」证据只来自 checkSource 评估**被检查文件自身**时产生的
    // AbsCallRecord ⇒ 调用点在别的文件里时，生成段永远判不出陈旧（假绿）。
    //
    // 位置口径：跨文件调用点在本文件内**没有位置** ⇒ 去掉其 callLoc（不把
    // 别的文件的行号挂到本文件上）；本文件内的证据在前 ⇒ 有本地调用点时
    // 位置仍指向本文件。
    const driftRecords: AbsCallRecord[] =
      opts.from && opts.from.length > 0
        ? [...callRecords, ...opts.from.map((r) => ({ fnName: r.fnName, args: r.args, result: r.result }))]
        : callRecords;
    issues.push(
      // 返回位今日重算经 B（fail-closed：B 失败/类方法 → undefined = 无证据，
      // 宁缺勿滥不判 drift）——闭包缓存一次 run 避免逐调用点重编译
      ...contractDriftIssues(driftCandidates, driftRecords, (() => {
        let driftRun: Record<string, unknown> | undefined;
        let driftInit = false;
        return (fnName, args) => {
          try {
            if (!driftInit) {
              driftRun = tryRunTranspiled(source, evalAnalyze);
              driftInit = true;
            }
            if (!driftRun || !(fnName in driftRun)) return undefined;
            return callTranspiledExportFull(driftRun, fnName, args, {
              preferLocal: true,
            }).result;
          } catch {
            return undefined;
          }
        };
      })(),
      // BUG-023：函数体求值期的调用点只在**没有顶层证据**时回退使用
      bodyCallRecords,
      ),
    );
  }

  // case 是见证：@nudo:case 实参 ⊄ refine → inconsistency
  issues.push(
    ...scanCaseInconsistency(source, names, {
      loadModule: opts.loadModule,
      fromFile: refineFrom,
      file,
      sidecarPresent: sidecarFp !== undefined,
      ...(autoBind !== undefined ? { autoBind } : {}),
      ...(projectDir !== undefined ? { projectDir } : {}),
      modules: opts.modules,
      // 显式 case 是真实函数体的见证：不注入侧车 opaque 覆盖（否则见证
      // 看的是被替换后的声明）。
      ...(opts.inject ? { inject: opts.inject } : {}),
    }),
  );

  // 结构可赋值：赋值语句 prev ⊇ next（Abs leq）
  // S1：判定层异常降级为一条诊断（nudo:internal）而非腰斩整轮门禁
  try {
    issues.push(...structuralAssignIssues(dedupeAssignRecords(records)));
  } catch (err) {
    issues.push({
      severity: "warning",
      code: DIAG.internal,
      message: `assign channel check failed: ${(err as Error).message}`,
      suggestion:
        "this is an internal error; please report it together with the checked source file",
    });
  }

  // ABS-08：自动循环不变量**候选**（info；不参与证明 ⇒ 不可能造成假绿）。
  // 宽化确实发生的循环携带标量给出观测区间，用户可显式写成 @nudo:invariant
  // 才会进入门禁（届时由 nudo:invariant-relied 归因）。
  for (const inv of inferredInvariants()) {
    const observed = `${inv.name} ${inv.rel === "ge" ? ">=" : "<="} ${inv.value}`;
    issues.push({
      severity: "info",
      code: DIAG.invariantInferred,
      message: `loop-carried '${inv.name}' was widened after ${inv.samples} observed iteration(s) (observed bound: ${observed}; widening dropped it) — an observed extreme is NOT a proved invariant`,
      actual: observed,
      expected: `loop invariant over '${inv.name}', if one truly holds`,
      suggestion:
        `review the loop: if '${inv.name}' is a real loop-carried bound, declare @nudo:invariant explicitly — observed extremes are one-sided evidence and never participate in proofs`,
    });
  }

  // 值通道函数值的返回位补全放在**全部求值与判定之后**（入口 / 顶层执行态 /
  // 字面量调用点 / drift 今日域重算 / case 对账 / 赋值对账都已结束）：合成调用
  // 执行的是真函数体，会改动闭包捕获的模块级状态与它触及的值——此后既没有
  // 求值能观察到这次改动，也没有判定会读到改动之前的占位（见
  // flushFnReturnTrials 处的说明）。
  flushFnReturnTrials();

  if (opts.emitContractEntryOnly && entryOnlyCandidates.length > 0) {
    const calledNames = new Set<string>();
    for (const r of callRecords) calledNames.add(r.fnName);
    for (const r of bodyCallRecords) calledNames.add(r.fnName);
    for (const r of opts.from ?? []) calledNames.add(r.fnName);
    const defaultLocal = defaultExportLocalName(source, file);
    for (const c of entryOnlyCandidates) {
      if (calledNames.has(c.name)) continue;
      if (c.name === "default" && defaultLocal !== undefined && calledNames.has(defaultLocal)) continue;
      const loc = findFnLoc(file, c.name);
      issues.push({
        severity: "info",
        code: DIAG.contractEntryOnly,
        message: `export '${c.name}' has no contract root and no call-site domain (entry-only)`,
        ...(loc.line !== undefined ? { line: loc.line } : {}),
        ...(loc.column !== undefined ? { column: loc.column } : {}),
      });
    }
  }

  const errors = issues.filter((i) => i.severity === "error").length;
  const warnings = issues.filter((i) => i.severity === "warning").length;
  const infos = issues.filter((i) => i.severity === "info").length;
  const degraded = issues.filter((i) => i.code === DIAG.unsupportedSyntax).length;

  // 预算块 = 全量 stats（A 计数 + B 计数/截断旗标 + cycle/reasons 归因；
  // #158：B 截断不进块会与 nudo:recursion-truncated 自相矛盾）
  const budget = getAbsCallBudgetStats();
  return {
    file: filePath,
    issues,
    ok: errors === 0,
    signatures,
    summary: {
      errors,
      warnings,
      infos,
      functions: signatures.length,
      ...(degraded > 0 ? { degraded } : {}),
    },
    budget: { ...budget },
  };
}

// ---------------------------------------------------------------------------
// L2 入口 may-throw → check-may-throw.ts；签名格式化 → check-signatures.ts
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// L1 返回约束对账（声明 returns vs 推断返回 Abs）
// 统一证明通道：assertImplies（Pred 蕴含 + 域隶属 + nullish 显式化）
// 实现见 check-return.ts（族 07 片 S4 抽出：位置面 #369/#372 · 文案面 #378 ·
// 审计归因面 #367）——本文件只负责喂上下文（函数声明位置 / 约束来源 / 引理
// 消费集），判定与文案在抽出的模块里。
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// T10a：nudo:contract-drift（固化生成段 ≠ 今日重算，warning）
// 实现见 check-contract-drift.ts；checkSourceInner 收集 DriftCandidate 后
// 统一调用 contractDriftIssues。
// ---------------------------------------------------------------------------


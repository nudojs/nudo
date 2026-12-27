// Explicit re-exports only — do not add export *. New symbols → @nudojs/core/internal
// or an explicit list reviewed with PUBLIC_API.md + public-api.snapshot.json.
/**
 * @nudojs/core/internal — engine machinery for monorepo hosts (service / lsp).
 *
 * NOT a product face. Names here may change in minor. Prefer `@nudojs/core`
 * (`.`) for anything a user or published tool should depend on.
 * See ../PUBLIC_API.md.
 */

// 诊断码注册表（`nudo:*` 码单一真理源；core 内部走 ./algebra/diag-codes.ts 相对 import）
export { CHECK_FACE_DIAG_CODES, DIAG, type DiagCode } from "./algebra/diagnostics/diag-codes.ts";

// BUG-021/199：调用点观测拓宽（emit 写盘面与 contract-drift 对账面共用）
export { isPointConstraint, widenObservationAbs } from "./algebra/widen-observation.ts";

// BUG-034：类成员表（实例 / 静态分面）——LSP 成员补全与 check 的成员面同源
export { localClassMemberTable } from "./algebra/scan/scan-call-graph.ts";
// BUG-013：默认导出的本地名（跨文件调用记录 targetExport ↔ 入口名对账；nudojs / service 用）
export { defaultExportLocalName } from "./algebra/scan/scan.ts";

// 身份键 × 就地写（brand-key-by-identity）：收割产物离开收割器前登记身份子树
// （内存收割 / 磁盘读回共用）；别名实例化副本不带身份；共享写代数供会话缓存失效判定。
export { tagIdentitySubtrees, getSharedWriteEpoch, markSharedIdentityBrands } from "./algebra/abs.ts";
export { substAbsDroppingIdentity } from "./algebra/hof.ts";

// leak / budgets / memo keys
export {
  stripCommentsAndStrings, stripStringsKeepComments,
  maskCommentsAndStrings, scanStringLiterals,
  type StringLiteralSpan,
  sourceHasRequireCall,
  sourceHasModuleDependency, sourceHasCjsExports
} from "./algebra/format/code-text.ts";
export {
  type LeakBudget, defaultLeakBudget, exceedsBudget,
  termDepth, termNodes
} from "./algebra/diagnostics/leak.ts";
export {
  type ProjectionStopReason, PROJECTION_MAX_DEPTH, ProjectionBudget,
} from "./algebra/contract/projection-budget.ts";
export {
  type AbsBudgetStats, FORK_TRUNCATION_LABEL, HOST_EFFECT_LABEL_PREFIX, MAX_EVAL_TOTAL_FORKS,
  MAX_CALL_DEPTH, MAX_TOTAL_CALLS, MAX_UNION_WIDTH, PROMISE_MICRO_ERROR_LABEL, PROMISE_MICRO_OVERFLOW_LABEL,
  UNION_TRUNCATION_LABEL,
  bumpEvalForkBudget, callBudgetKey,
  enterCall, exitCall, getAbsCallBudgetStats, getEvalForkBudgetLimit,
  getEvalForkCount, noteAbsTruncation, noteEvalForkTruncation, noteHostEffectBlocked,
  resetAbsCallBudget, resetEvalForkBudget, setAbsTruncationCollector,
  setEvalForkBudgetLimit, stableCallId, truncatedAbs, withFnBudgetOverride,
  // 试算观测隔离（可能被丢弃的探测调用不得在共享观测面留账；service 的
  // 值通道签名补全用它包合成调用）
  withSpeculativeEvalObservability
} from "./algebra/call-budget.ts";
export {
  // budget 归因段构建器（check / health 两面共用，#health-budget 单一实现）
  budgetAttributionSegs,
  // CheckJson issue 可选字段单一真源（序列化 ↔ nudojs 缓存反序列化共用）
  CHECK_ISSUE_OPTIONAL_KEYS,
  // 分析器诊断 → CheckIssue 映射（nudojs check-json-map 与 lsp agent-tools
  // 共用；Bug 632 / 1038 手抄漂移的闭合点）
  checkIssuesFromDiagnostics,
  type AnalyzerDiagnosticLike,
  // BUG-026 精确化：capability-denied 只在它确实造成推断失败时上屏
  // （CLI check 与 lsp agent-tools 共用同一判据，不各写一份）
  dropUnexplainedCapabilityDenied,
  // 截断 suggestion 具体修值单源（core check 面 + service analyzer 截断臂
  // 共用——analyz器面不得手写第二份公式）
  suggestedForkCeiling, suggestedDepthCeiling, suggestedCallsCeiling,
  // 联合宽度截断的 issue 文案单源（core check 面 + service analyzer 截断臂共用）
  unionTruncationTexts,
  // 无名导出成员（nudo:unnamed-entry）的 issue 文案单源（core check 面 + service 分析面共用）
  unnamedEntryTexts,
} from "./algebra/check/check-report.ts";
export {
  MAX_PROMISE_MICROS, getPromiseMicrosLength
} from "./algebra/builtins/promise.ts";
export {
  clearPureCallMemo,
  enterEvalCallBudgetSession, exitEvalCallBudgetSession, getEvalCallBudgetState,
  withEvalBudgetOverride
} from "./algebra/exec/calls.ts";
export {
  clearPureMemo
} from "./algebra/exec/call.ts";
export {
  // Bug ②：ESM live import 刷新注册表生命周期（evalAbsModuleGraph 入口清空）
  clearLiveImportRefreshers
} from "./algebra/exec/live-imports.ts";
export {
  type CollectorScopeParticipant, type ScopedSlot,
  createScopedSlot, registerCollectorScopeParticipant, runWithCollectorScope,
  runWithCollectorScopeSync, runInActiveCollectorScopeSync, isSyncCollectorScopeActive,
} from "./algebra/collector-scope.ts";
export {
  type DiagChannel, type ScopedDiagChannel,
  createDiagChannel, createScopedDiagChannel,
} from "./algebra/diagnostics/diag-channel.ts";
export {
  hashSource, resetHashSourceCache
} from "./algebra/key/hash-source.ts";
export {
  VISITOR_KEYS, isExpressionNode, isStatementNode, cloneAstNode,
} from "./algebra/scan/ast-keys.ts";
export {
  stableAnalyzeKeySource
} from "./algebra/key/stable-source-key.ts";
export {
  type FnFp, canSkipLiteralCallScan, fnFingerprints,
  generalizeSourceKeyPart, getFnNameAndBodies, resetFnFpCache
} from "./algebra/key/fn-fp.ts";
export {
  type CapabilityClass,
  type CapabilityMode,
  ALLOWED_HOST_GLOBALS,
  ALLOWED_NODE_BUILTINS,
  DENIED_HOST_GLOBALS,
  DENIED_NODE_BUILTINS,
  HOST_GLOBAL_SNAPSHOT,
  NODE_BUILTIN_SNAPSHOT,
  getCapabilityMode,
  hostGlobalCapability,
  isCapabilityDeniedHostGlobal,
  isCapabilityDeniedNodeModule,
  nodeModuleCapability,
  setCapabilityMode,
} from "./algebra/state/capabilities.ts";
export {
  type LoadDepsFingerprint, extractAllLoadSpecs, loadModuleDepsFingerprint,
  beginDepFingerprintEpoch, endDepFingerprintEpoch, memoizeDepFingerprintEpoch,
  peekDepFingerprintEpoch, hasDepFingerprintEpoch,
  registerDiskLoadModule, registerDiskLoadModuleAlias,
  clearDepGraphCache, evictDepGraphFiles, getDepGraphStats,
  normPath, resolveDepPath, sidecarSpecsOf, stablePathKey, stablePathKeyGraph
} from "./algebra/key/load-deps-fp.ts";
// TS NodeNext「声明相对说明符」改写表（service 运行时模块加载 / 类型注解解析与
// core 侧车基址共用同一份：同一 specifier 在三个面必须命中同一个文件）
export { nodeNextSpecRewrites } from "./algebra/contract/module-specifier.ts";
// 「输入是不是 JavaScript」的唯一判据（service 的分析编排据此只在 JS 输入上置
// dts 渲染所需的 AST 事实）。
export { parseModeFor } from "./algebra/parse-source.ts";
// 函数返回位试算（438：check 面与 service 的签名补全漏斗共用同一份判定）
export {
  createFnReturnTrials, type FnDeclaredArgs, type FnReturnTrialOptions, type FnReturnTrials,
} from "./algebra/exec/fn-return-trial.ts";
export {
  // DESIGN-003：sidecar 契约身份=导出名；emit 层据此把 `export { _c as class }`
  // 的本地名归一到导出名（engine machinery——产品面走 localNamedExports）
  exportedNameOfLocal
} from "./algebra/contract/contract.ts";
// 类方法/静态方法见证的候选状态（fresh 构造态 + 其他成员变异后状态）
export {
  classWitnessStates,
} from "./algebra/generalize/class-instance-projection.ts";

// Analysis-scoped contract resolution session: core check/scan/generalize share
// one cache per analysis; hosts doing multi-file analysis can reuse the same
// API instead of re-resolving effectiveContract per file/function.
export {
  type ContractFileFingerprints, type ContractResolution,
  ContractSession, currentContractSession, registerContractFingerprints,
  resolveEffectiveContract, resolveEffectiveContractWithDiags,
  runWithContractSession, runWithContractSessionSync,
  withContractSession, withContractSessionSync,
} from "./algebra/contract/session.ts";

export {
  beginCheckFaceEpoch,
  endCheckFaceEpoch,
} from "./algebra/check/check-face-attach.ts";

// derivation sessions + rendering experiments
export {
  type ArgDerivation, type DerivationNode, abortDerivationSession,
  beginDerivationSession, derivationChain, endDerivationSession,
  getDerivation, hasDerivationSession, noteDerivationAdd,
  noteDerivationJoin, projectDerivationDsl, setDerivation,
  setDerivationCollector, tagDerivationRoot, termKey
} from "./algebra/derivation.ts";
export {
  type AbsInlay, type CollectAbsInlaysOpts, collectAbsInlays
} from "./algebra/format/inlay.ts";
export {
  type TemplateMeta, type TemplatePartDesc, type TemplatePartView,
  type TemplatePredicateDecision, absTemplateViews, allFixedTextOfViews,
  concatString, createTemplateAbs, decideEndsWith, decideIncludes,
  decideStartsWith, fixedLengthOfViews, formatTemplateNameViews,
  isTemplateLike, knownPrefixOfViews, knownSuffixOfViews,
  mergeAdjacentFixedViews, templateMatchesValue, templatePartsOf,
  viewTemplateParts
} from "./algebra/template.ts";
export {
  denoteGuard, hasPropertyByOwner, hasPropertyClause
} from "./algebra/denote.ts";
export {
  escapeTemplateTypeFixed, formatObjectKey, isJsBindingIdent, isJsIdent,
  safeMemberAccess, sanitizeCommentText, toJsBindingIdent
} from "./algebra/format/codegen-escape.ts";
export {
  type ClassDef, type MethodDef, getClassChain, wrapPromise
} from "./algebra/language.ts";

// scan extras used by service (rest of scan stays check-internal)
export {
  type InjectedDomainEvidenceOpts, type InjectedDomainRecord,
  checkInjectedDomainEvidence
} from "./algebra/scan/scan.ts";

// evaluator collectors (not the $op runtime)
export {
  $tryDigestSoft, $tryMarkSoft, $tryReleaseSoft, ERROR_FAMILY,
  type MayThrowEffect, errorTypeAbs, filterDeclaredThrows,
  filterGateThrows, filterIgnoredThrows, flushMayThrowEffects,
  formatThrowsAbs, getMayThrowCollector, isThrowsIgnored,
  mayThrowEffectsToAbs, orphanMayThrowEffects, popMayThrowFrame,
  pushMayThrowFrame, recordMayThrow, runWithMayThrowSession,
  setMayThrowCollector, throwAbsToKinds, throwsKindCovered
} from "./algebra/exec/may-throw.ts";
export {
  type EvalFallbackStats, getEvalFallbackStats, resetEvalFallbackStats,
  type UnsupportedSyntaxRecord, unsupportedRecordsOf,
  setSourceEscapeDeriver, type SourceEscapeDerivation, type SourceEscapeDeriver
} from "./algebra/exec/run.ts";
export {
  type CompiledSourceUnit,
  type SourceCompileContext,
  type SourceCompiler,
  setSourceCompiler,
  getSourceCompiler,
  compileWithExternalSourceCompiler,
} from "./algebra/exec/source-compiler.ts";
export { transpileFileWithMeta } from "./algebra/exec/transpile.ts";
export type { TranspileMeta } from "./algebra/exec/transpile/types.ts";
export {
  type UnsupportedReasonChannel,
  type UnsupportedReasonCount,
  type UnsupportedReasonStats,
  getUnsupportedReasonStats,
  noteUnsupportedReason,
  resetUnsupportedReasonStats,
} from "./algebra/diagnostics/unsupported-reason-stats.ts";
export {
  type ModuleInitCallThrow,
  setModuleInitThrowCollector,
} from "./algebra/diagnostics/module-init.ts";
export {
  type EvalMemberDiag, OBJECT_PROTO_NAMES, anyMemberResult,
  definitelyUncallableMember, getAbsOrigin, isEvalMissingSlotEnabled,
  isNullishAbs, noteAnyMemberMayThrow, noteMemberDispatchMiss,
  noteNullishMemberThrows, noteObjSlotMissing, notePrimMemberMissing,
  noteUnknownMemberMissing, popCallLoc, pushCallLoc, recordMemberDiag,
  runWithEvalMissingSlot, runWithEvalMissingSlotSync, setEvalMissingSlotEnabled,
  setMemberDiagCollector, tagAbsOrigin
} from "./algebra/exec/member-diag.ts";
export {
  // 字面量助手：env 声明（es/node/web 内建折叠）+ harvester .d.ts 物化共享
  absLit, absNumLit, absStrLit, allAbsStr,
  // 统一非-Abs 守卫（exec 域 ~30 处内联 "shape" in 判定的单源化；
  // DEC-006 退路表见 algebra/abs.ts）
  isAbsLike
} from "./algebra/abs.ts";
export { type AssumeSeg, extractAssumeSegs } from "./algebra/refine.ts";
export { LOOP_TRUNCATION_LABEL } from "./algebra/exec/runtime/loop-budget.ts";
// Bug 103：service 入口兜底为 rest 形参构造符号 rest 哨兵（`$restBind` 直通
// 开放数组），避免把「一个位置数组值」当 rest 数组造成返回值多一层元组。
export { makeSymbolicRestAbs } from "./algebra/exec/runtime/containers/arr-make.ts";

// ── 跨包共享原语（service / harvester / parser 复用；此前各包留拷贝靠手工同步） ──
export { BoundedLruMap } from "./algebra/key/lru-map.ts";
export {
  collectNestedBodyRanges,
  // `@nudo:case` 标签扫描骨架（CASE_TAG_REGEX 循环 + inCaseArgs 跳过 +
  // separator/rest 提取）——core 诊断面与 parser fn-directives 的
  // scanMalformedCaseNames 共用；Bug 978 / 合法形态分支留消费侧
  iterCaseTags,
} from "./algebra/directive-scan.ts";
export {
  collectDependencySpecs,
  collectDependencySpecsWithMode,
  type DependencySpecEntry, type DependencySpecMode,
} from "./algebra/scan/scan-deps.ts";
export {
  collectIdentNames,
  isGeneratedMarkerLine,
  sectionChainIndices,
  sectionChainList,
  type ProgramStmts,
} from "./algebra/scan/scan-named-exports.ts";
// 字符串感知扫描（check 面与 parser 指令面共用；Bug 1009 拷贝漂移的闭合点）
export {
  findTopLevelChar, findTopLevelColon, splitTopLevelArgs, stripJsdocContinuation,
  walkTopLevelChars,
} from "./algebra/format/text-scan.ts";
// 源 AST 的 ESM 语法判定（service abs-modules-graph 的 strict 判定复用；
// 此前 service 内嵌逐字拷贝）
export { isEsmProgram } from "./algebra/exec/transpile/meta.ts";
// TS 声明类型文本 → Abs 形状（service 的 dts 产物面复用；此前复刻同表靠
// drift-gate 测试互钉，见 ts-annotation-core-drift.test.ts 的历史头注释）。
// `absTypeForTsTypeText` 是同一映射链的 Abs 面（带 nullish 字面量精度）——
// service 的入口实参播种（ts-annotation.ts）必须与 core 泛化面同源，否则
// `x: string | null` 在入口观测 / dts / zod / guard 面整条退 any。
export {
  absShapeForTsTypeText,
  absTypeForTsAnnotation,
  absTypeForTsTypeNode,
  absTypeForTsTypeText,
  typeParamEnvForFunction,
  // 类型注解展开到界的截断标签：check 面（core）与分析器面（service）各自把
  // 标签映射成 nudo:type-expansion-truncated，文案单源在两个同名分支
  TYPE_EXPANSION_BUDGET_LABEL,
  TYPE_RECURSION_LABEL_PREFIX,
  importedTypesForSource,
  namedTypeNodesForSource,
  namedTypeTextsForSource,
  sameFileAnnotationEnv,
  valueTypeTextsForSource,
  type AnnotationEnv,
  type ImportedTypeTables,
} from "./algebra/contract/ts-type-shape.ts";
// 类型注解的引用分析（结构面单点）：service dts 面「注解在产物里立不立得住」
// 的判定（不可解析名 ⇒ dropped 台账；裸泛型引用 ⇒ 回落）与类型形参事实消费。
// 此前 service 侧靠正则抓标识符 + 手工遮蔽，限定名 / 注解自带类型形参即漂移。
export {
  tsTypeParamsOfNode,
  tsTypeParamsOfText,
  tsTypeRefsOfNode,
  tsTypeRefsOfText,
  tsTypeRefSpansOfText,
  type TsTypeParamInfo,
  type TsTypeRefs,
  type TsTypeRefSpan,
} from "./algebra/contract/ts-type-refs.ts";
// check 签名面的形参类型文本（`nudo check` 与 lsp hover 的形参行同口径；
// 此前 LSP 侧留同公式拷贝 formatEntryParamShapeLike 靠手工同步）
export { formatEntryParamShape } from "./algebra/check/check-signatures.ts";
// 开放对象键集标记（service 入口注解 / dts 侧表共用；A7 纪律：造新 Abs
// 必须重打，否则键家族会把声明槽折成 exact 键表）。
export { keySetIncompleteAbs, markKeySetOpenAbs } from "./algebra/objects.ts";
// JS Error 家族构造器名（service 补全近似表 builtin-prototype 的错误类
// 判定复用；此前 8 名复刻 BUILTIN_ERROR_CLASSES 靠"保持同步"注释互钉）
export { ERROR_CTOR_NAMES } from "./algebra/diagnostics/error-names.ts";
// TS 有成员语法的 well-known symbol 名单（引擎槽键投影 `@@X` ↔ `Symbol.X`）：入口表
// 定名（memberKeyNameOf）与 service dts 面的成员键还原共用这一份——两边各维护
// 一份的话，同一个方法在 check 面有名字、在 dts 面却还原不回 `[Symbol.iterator]`。
export { WELL_KNOWN_SYMBOLS } from "./algebra/scan/member-keys.ts";
// ADR 0001 绑定索引层：经 internal 供 service / lsp 消费；`.` 产品面不泄漏
// （见 kernel-merge.md「绑定索引层」）。入口表（entries / entryInfos，含
// `exported` 导出事实）是 check / service 分析面的唯一入口来源。
export {
  buildSemanticIndex,
  buildEntryExportIndex,
  NO_LOCAL,
  type BindingForm,
  type EntryExportIndex,
  type EntryForm,
  type EntryInfo,
  type ExportSlotInfo,
  type ExportSpecifierInfo,
  type LocalBinding,
  type NameOccurrence,
  type ScopeInfo,
  type SemanticIndex,
  type SymbolId,
  type UnnamedExportMember,
} from "./algebra/scan/semantic-index.ts";
// ADR 0001 阶段 1：Evidence 只读面。
// 仍经 internal 通道；`.` 产品面不泄漏（§10 决议 3）。
export {
  declaredOf,
  degradedOf,
  observedOf,
  resolvePublicType,
  type Evidence,
  type ModuleForm,
  type PublicName,
} from "./algebra/diagnostics/evidence.ts";
// Canonical degradation taxonomy (contract evidence / surface degradation /
// explain families) shared with export diagnostics and hosts.
export {
  CONTRACT_EVIDENCE_CODES,
  SURFACE_DEGRADED_CODES,
  isContractEvidenceCode,
  isDegradedCode,
} from "./algebra/diagnostics/degradation.ts";
// 入口证据优先级（declared > observed join > degraded）：service semantic 层
// 曾本地定义；现为 core 共享原语，供 check / contract / service dts 面消费。
export {
  resolveEntryAbs,
  resolveEntryEvidence,
  safeObservedJoin,
  type AbsEvidence,
  type AbsProvenance,
  type EntryAbsInput,
  type EntryAbsResolution,
} from "./algebra/contract/entry-evidence.ts";
export {
  buildEntryDomain,
  entryIsolationOf,
  entryThisReceiverOf,
  resetGeneralizeMemoForTarget,
  type EntryDomain,
  type EntryParamDomain,
  type EvalRunIsolation,
} from "./algebra/generalize.ts";
// 本地名 → 导出槽（default / 别名 / CJS 成员）：service 的类方法见证解析复用
// （BUG-153：`export default class C` 的本地名不是导出槽名）。
export { resolveExportSlotCall } from "./algebra/contract/export-slot.ts";

// Runtime budget / cooperative cancellation machinery (public API lives on `.`)
export {
  installEvalRuntimeBudget,
  isEvalRuntimeAborted,
  latchEvalRuntimeAbort,
  resetEvalRuntimeBudgetForTest,
  runWithEvalRuntimeEvaluation,
  setEvalRuntimeAbortCollector,
  withEvalRuntimeAbortSuppressed,
} from "./algebra/state/eval-runtime-guard.ts";

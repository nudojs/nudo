/**
 * `@nudojs/service` — analysis core (stable public surface).
 *
 * Production analysis is Abs-native (shape × term × pred × conf) via the
 * evaluator evaluator (`evalAbsModuleGraph` + `runTranspiled`). Prefer the
 * focused subpaths for new consumers:
 *
 * - `@nudojs/service/analysis`  — file analysis + Abs-native module-graph eval
 * - `@nudojs/service/evaluator` — host API surface (env/config/CallRecord)
 *
 * Emit products (contract/dts/case) live in `@nudojs/service/emit`; IDE surface in
 * `@nudojs/lsp`; `@types` harvest in `@nudojs/harvester`. This `.` entry
 * re-exports the analysis face below.
 */

// 隐式工具链转译（Babel）注册：无 Babel 配置时内部钩子直接回退原有路径。
import "./babel/register.ts";

// ─── Analyzer（文件分析 / 诊断 / 调用点） ────────────────────────────
export {
  type AnalysisResult,
  type PreparedCheckAnalysis,
  type RootEvalCapture,
  type FunctionAnalysis,
  type CaseResult,
  type CaseHint,
  type Diagnostic,
  type DiagnosticSeverity,
  type DiagnosticTag,
  type SourceLocation,
  type BindingInfo,
  type CompletionItem,
  type SymbolInfo,
  type ReferenceInfo,
  type SymbolTable,
  analyzeFile,
  analyzeFileAsync,
  analyzeFileCheckDiagnosticsAsync,
  collectCallRecords,
  type CallRecord,
  buildModuleGraph,
  type ModuleGraphCache,
  type DirectiveCaseMode,
  type AlsoSynthesizeCases,
  computeDirtySet,
  topoSortDirty,
  stablePathKey,
  stablePathKeyGraph,
  analysisFileCacheKey,
  resolveModule,
  locFromNode,
  collectEnvNames,
  analyzeFileWithEvalFailures,
  analyzeFileAsyncWithEvalFailures,
  type FileEvalFailure,
} from "./analyzer.ts";

export {
  shouldAnalyzeFile,
  hasNudoDirectives as sourceHasNudoDirectives,
  filterDiagnosticsByLevel,
  diagnosticsLevelForFile,
} from "./analysis-scope.ts";

export {
  collectCallsiteRecords,
  type CallsiteRecords,
} from "./callsite-records.ts";

export {
  collectPackageStaticCallRecords,
  collectPackageStaticCallState,
  packageRootOf,
  type PackageStaticCallState,
} from "./static-callsites.ts";

export {
  packagePublicSurfaceOf,
  type PackagePublicSurface,
} from "./package-public.ts";

export {
  packageUsageFingerprint,
  packageUsageSnapshot,
  type PackageUsageFingerprintOpts,
  type PackageUsageScopeConfig,
  type PackageUsageSnapshot,
} from "./package-usage-fingerprint.ts";

export {
  collectStaticImports,
  analyzeExportsFromSource,
  collectDependencySpecs,
  type ModuleExports,
} from "./static-imports.ts";

export {
  detectEntryVariantsFromPackageJson,
  entryVariantForFile,
  entryVariantIssueForFile,
  findOwningPackage,
  type EntryVariantFaceGroup,
  type EntryVariantFaces,
  type EntryVariantInfo,
  type EntryVariantIssue,
} from "./entry-variants.ts";

export { collectSkipReturns } from "./skip-directives.ts";

// ─── Glob（极简 glob 编译器：vite-plugin / analysis-scope 共享实现） ──
export {
  compilePattern,
  compileAnyMatcher,
  type Matcher,
} from "./glob.ts";

// AI3：what-if（CLI / LSP 同构；emit 的 contract 面再导出注入面）
export {
  injectBindings,
  formatWhatIfResult,
  typeExprToDirective,
  type TypeBinding,
} from "./what-if.ts";
export {
  defaultLoadModule,
  peekDefaultLoadModuleContent,
  safeLoadModule,
  moduleResolveCandidates,
  ModuleReadError,
  type LoadModule,
} from "./load-module.ts";
export { setWarnSink, type WarnSink } from "./warn-sink.ts";
export {
  resolvePackageContractForFile,
  resolvePackageContractForSpec,
  loadPackageContractFile,
  loadPackageContractFileForProjection,
  type PackageContractFileLookup,
  type PackageContractSpecResult,
  type PackageContractProjectionLoad,
} from "./package-contract.ts";
export {
  PACKAGE_CONTRACT_API_ALGORITHM,
  PackageContractApiError,
  parsePackageContractEscapeMarker,
  parsePackageContractDeprecation,
  PACKAGE_CONTRACT_SIGNATURE_ALGORITHM,
  parsePackageContractSignature,
  describePackageContractApi,
  packageContractApiHash,
  diffPackageContractApis,
  type PackageContractEscapeMarker,
  type PackageContractDeprecation,
  type PackageContractSignature,
  type PackageContractApiExportKind,
  type PackageContractApiEntry,
  type PackageContractApiDescription,
  type PackageContractApiChangeKind,
  type PackageContractApiCompatibility,
  type PackageContractApiChange,
  type PackageContractApiDiff,
} from "./package-contract-api.ts";
export {
  PACKAGE_CONTRACT_SIGNATURE_PAYLOAD_VERSION,
  PACKAGE_CONTRACT_SIGNATURE_KIND,
  createPackageContractSigningPayload,
  packageContractSigningPayloadText,
  generatePackageContractKeyPair,
  parsePackageContractTrustKeys,
  signPackageContract,
  verifyPackageContractSignature,
  type PackageContractSigningFile,
  type PackageContractSigningPayload,
  type PackageContractPayloadArgs,
  type PackageContractSignArgs,
  type PackageContractSignResult,
  type PackageContractKeySet,
  type PackageContractVerifyArgs,
  type PackageContractVerifyResult,
} from "./package-contract-signature.ts";
export {
  PACKAGE_CONTRACT_REGISTRY_SCHEMA,
  buildPackageContractRegistry,
  type PackageContractRegistrySource,
  type PackageContractRegistryExport,
  type PackageContractRegistryEntry,
  type PackageContractRegistryDiagnostic,
  type PackageContractRegistryReport,
} from "./package-contract-registry.ts";
export {
  checkPackageContractHealth,
  type PackageContractHealthSeverity,
  type PackageContractHealthDiagnostic,
  type PackageContractHealthDeprecation,
  type PackageContractHealthEntry,
  type PackageContractHealthReport,
} from "./package-contract-governance.ts";
export { collectLoadDepContents, type DepContent } from "./dep-contents.ts";

// ─── Evaluator（Abs-native evaluator：evalAbsModuleGraph / runTranspiled） ─
export {
  evalAbsModuleGraph,
  collectAbsBindingsFromGraph,
  collectMissingExportIssues,
  defaultAbsLoadModule,
  clearAbsModuleCache,
  evictAbsModuleCacheFiles,
  getAbsModuleCacheSize,
  type AbsModuleGraphResult,
  type AbsGraphOptions,
  type AbsModuleLoadIssue,
  type AbsModuleCacheEntry,
  type AbsModuleDepFingerprint,
} from "./abs-modules-graph.ts";

export {
  tryRunEval,
  tryEvalCall,
  tryEvalCallFull,
  composeEvalModules,
  clearEvalCache,
  evictEvalCacheForFiles,
  trimEvalCache,
  getEvalCacheSize,
  collectEvalReplacements,
  collectEnvGlobals,
  collectEnvModules,
  mergeHarvestUnderEnv,
  setEnvHarvestConflictCollector,
  getEnvHarvestConflictCollector,
  type EnvHarvestConflict,
  type MergeHarvestOptions,
  type ComposedEvalModules,
  type EvalRunResult,
} from "./eval-run.ts";

export {
  collectEvalDiagnostics,
  type EvalDiagnostics,
  type EvalUnreachable,
  type EvalBuiltinUnknown,
} from "./eval-diagnostics.ts";

/**
 * case 期望值的**值级谓词判定**（与 service 分析面同口径）——
 * 报告面（`nudo test`）必须复用它，否则「期望 `number().gt(0)`」这类
 * 谓词期望在报告面恒假红（分析面判满足、报告面判不满足）。
 */
export {
  caseExpectedSatisfied,
  formatExpected,
  inferenceFailed,
} from "./analyzer-orchestrate-uncached-cases.ts";

export {
  mockDirectivesToAbsSeeds,
  mockSeedsToAbsMocks,
  mockSeedsForSource,
  type AbsMockSeeds,
} from "./mock-abs.ts";

export {
  applyMockModuleDirectives,
  applyMockModuleDirectivesFromSource,
  type MockModuleApplyResult,
} from "./mock-module.ts";

// ─── Config / session / cache ───────────────────────────────────────
// check/LSP 执法路径的 autoBind / L2 entry-throws 接线
export {
  findProjectConfig,
  evictProjectConfigMemo,
  projectConfigMemoStats,
  contractConfig,
  analysisConfig,
  checkConfig,
  diskCacheRoot,
  diskCacheSignState,
  matchesEmitAllowlist,
  applyBForkBudgetFromConfig,
  currentBForkBudgetLimit,
  DEFAULT_ANALYSIS_MODE,
  DEFAULT_ANALYSIS_EXCLUDE,
  type NudoConfig,
  type NudoCacheConfig,
  type DiskCacheSignState,
  type ContractConfig,
  type AnalysisConfig,
  type CheckConfig,
  type EntryThrowsPolicy,
  type AnalysisMode,
  type DiagnosticsLevel,
} from "./evaluator/config.ts";

export { clearPathEnvCaches, getPathEnvCacheSizes, getPathEnvLoadErrors, getPathEnvDepContents, pathEnvPreloadFingerprint } from "./evaluator/env-loader.ts";

export {
  getAnalysisSession,
  setAnalysisSession,
  type AnalysisSession,
} from "./analysis-session.ts";

export {
  clearAnalysisFileCache,
  getAnalysisFileCacheSize,
  evictAnalysisFileCacheForFiles,
  trimAnalysisFileCache,
} from "./analysis-file-cache.ts";

export {
  clearFnAnalysisCache,
  evictFnAnalysisCacheForFiles,
  trimFnAnalysisCache,
  getFnAnalysisCacheSize,
} from "./fn-analysis-cache.ts";

export {
  evictAnalysisCachesForFiles,
  clearAnalysisSessionCaches,
  onAnalysisSessionCachesCleared,
  resetAllAnalysisCaches,
  applySessionCacheConfig,
} from "./session-cache.ts";

export { enforceSharedWriteBoundary } from "./shared-write-boundary.ts";

export {
  setAnalysisMemoryBudget,
  getAnalysisMemoryBudget,
  isAnalysisMemoryBudgetArmed,
  defaultAnalysisMemoryBudgetBytes,
  releaseAnalysisCachesUnderMemoryPressure,
  getAnalysisMemoryReleaseCount,
  onAnalysisMemoryRelease,
  type AnalysisMemoryRelease,
} from "./analysis-memory-budget.ts";

export {
  getSessionCacheLimits,
  setSessionCacheLimits,
  setSessionCacheFromProject,
  resetSessionCacheLimitState,
  DEFAULT_SESSION_CACHE_LIMITS,
  type SessionCacheLimits,
} from "./session-cache-limits.ts";

export {
  DiskCache,
  DiskCacheSignError,
  checkCacheKey,
  contractCacheKey,
  testCacheKey,
  healthCacheKey,
  contractEmitCacheKey,
  deriveCacheKey,
  exportCacheKey,
  openDiskCache,
  sha256Hex,
  relativizePath,
  extractNudoImportSpecs,
  ANALYSIS_ABI,
  type DiskCacheOptions,
} from "./disk-cache.ts";

// ─── Paths / targets / watch / env-deps ─────────────────────────────
export {
  isNudoTargetPath,
  isNudoTargetPathWithBabel,
  isNudoTargetPathWithToolchain,
} from "./target-path.ts";
export {
  getProjectToolchainStateForDir,
  type BabelProjectToolchainState,
  type NonBabelProjectToolchainState,
  type ProjectToolchainState,
} from "./toolchain/config.ts";
export {
  collectNudoFiles,
  resolveTargetsCollect,
  collectTargets,
} from "./targets.ts";
export {
  isSidecarPath,
  isProjectConfigPath,
  isWatchRelevantPath,
  ambientSourcesOfSidecar,
} from "./watch-paths.ts";
export {
  noteEnvPathDeps,
  envPathDependents,
  clearEnvPathDeps,
  isEnvTemplatePath,
  getEnvPathDepsSize,
} from "./env-path-deps.ts";

// ─── check 补充诊断通道 / test 断言汇总 / 路径错误 ─────────────────────
// 宿主面（CLI / LSP 编辑器面 / LSP agent 工具面）共用的三块「报告拼装」
// 逻辑——从 CLI 包下沉到 service，agent 工具面才能 import（Bug 752 /
// 754 / 956 / 991）。
export {
  mergeCheckIssues,
  directiveDiagIssues,
  mockFromErrorIssues,
  envUnresolvedIssues,
  collectCheckSupplementIssues,
  ENV_UNRESOLVED_CODE,
  // 求值期失败的 fail-closed 折叠（checkSource 的宿主入口；诊断文本单一实现）
  ANALYSIS_FAILED_PREFIX,
  isGateFatalEvalFallback,
  collectEvalGateFailures,
  foldEvalGateFailures,
  checkSourceWithEvalGate,
  type Summarized,
  type MockFromError,
  type CheckSupplementOptions,
  type CheckGateResult,
} from "./check-issues.ts";
export {
  buildTestReport,
  formatTestReport,
  formatAssertionsBlock,
  analyzeFileForTest,
  analysisErrorCountOf,
  ENTRY_CONTRACT_NOTE,
  SYMBOLIC_BUDGET_NOTE,
  type CaseTestOutcome,
  type TestReport,
  type TestReportOptions,
} from "./test-report.ts";
export {
  pathNotFoundError,
  targetPathError,
  formatPathErrorText,
  type PathError,
  type PathErrorCode,
} from "./path-errors.ts";
// ─── eval 注入包装配 / 门禁配置解析 / realpath 归一（跨产品面单一实现） ──
// CLI（check/migrate/health）、LSP（agent 工具）、vite-plugin 共用——
// 此前各面平行手写装配/解析/归一，漂移事故见各模块头注释。
export {
  buildEvalInjection,
} from "./inject-assembly.ts";
export { bundlerConfigEnvNames } from "./bundler-config-context.ts";
export { parseIgnoreThrows, configIgnoreThrows } from "./gate-config.ts";
export { normalizeRealPath } from "./normalize-path.ts";
export { writeFileAtomic, writeFileAtomicAsync } from "./write-atomic.ts";
export { typeAnnotationSourceOf } from "./type-annotation-resolve.ts";
// 文件级注解环境工厂（跨文件导入表 + 同文件声明 / 值表）：nudojs check 与
// service 分析面共用同一拼装点，被导入类型文件变更按签名失效。
export { annotationEnvForFile } from "./ts-annotation.ts";
export { SYNTAX_ERROR_CODE, USAGE_ERROR_CODE } from "./protocol-codes.ts";

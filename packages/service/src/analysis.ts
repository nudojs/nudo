/**
 * `@nudojs/service/analysis` — analyzer face.
 *
 * File analysis (`analyzeFile`), call-site discovery, and the Abs-native
 * module-graph evaluation that production analysis actually runs
 * (`evalAbsModuleGraph` + evaluator `runTranspiled`; the old TypeValue
 * `evaluateProgram` / `evalProgramAbs` paths are gone).
 */
import "./babel/register.ts";

export {
  type AnalysisResult,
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
  collectCallRecords,
  type CallRecord,
  buildModuleGraph,
  type ModuleGraphCache,
  type DirectiveCaseMode,
  computeDirtySet,
  topoSortDirty,
  resolveModule,
  locFromNode,
  collectEnvNames,
} from "./analyzer.ts";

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
  type ComposedEvalModules,
  type EvalRunResult,
} from "./eval-run.ts";

export {
  shouldAnalyzeFile,
  hasNudoDirectives as sourceHasNudoDirectives,
  filterDiagnosticsByLevel,
  diagnosticsLevelForFile,
} from "./analysis-scope.ts";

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

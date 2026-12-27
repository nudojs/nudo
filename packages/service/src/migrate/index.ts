/**
 * `@nudojs/service/migrate` — optional, conservative TypeScript-to-JavaScript
 * migration planner/applier.
 *
 * This is an optional authoring/retirement tool, not an adoption requirement
 * (Nudo analyzes `.ts` sources directly). It uses only public parser/core/
 * service APIs, never imports core internals, performs no type
 * inference/checking, never deletes `.ts`/`.d.ts`, and never edits
 * `package.json`.
 */
export {
  MIGRATE_APPLY_VERSION,
  MIGRATE_DIAG,
  MIGRATE_PLAN_VERSION,
  MIGRATE_TOOL_NAME,
  MIGRATE_VERIFY_VERSION,
  type ApplyOptions,
  type MigrateAction,
  type MigrateContractDraftResult,
  type MigrateContractDraftStatus,
  type MigrateContractFromDtsStep,
  type MigrateContractPublishPlan,
  type MigrateContractStep,
  type MigrateContractWorkflow,
  type MigrateApplyMode,
  type MigrateApplyOptionsRecord,
  type MigrateApplyResult,
  type MigrateApplySummary,
  type MigrateDiagnostic,
  type MigrateDiagnosticCode,
  type MigrateDiagnosticSeverity,
  type MigrateFileApplyResult,
  type MigrateFilePlan,
  type MigrateFileWriteStatus,
  type MigratePathError,
  type MigratePlan,
  type MigratePlanOptionsRecord,
  type MigratePlanSummary,
  type MigrateReexportOutcome,
  type MigrateTargetState,
  type MigrateVerificationResult,
  type MigrateVerifyBaselineDelta,
  type MigrateVerifyBaselineResult,
  type MigrateVerifyCheckIssue,
  type MigrateVerifyCheckResult,
  type MigrateVerifyDtsResult,
  type MigrateVerifyDtsTargetResult,
  type MigrateVerifyL2Result,
  type MigrateVerifyMessage,
  type MigrateVerifyOptionsRecord,
  type MigrateVerifyPathError,
  type MigrateVerifyResult,
  type MigrateVerifyStatus,
  type MigrateVerifyTestFileResult,
  type MigrateVerifyTestsResult,
  type PlanOptions,
  type VerifyOptions,
} from "./types.ts";
export {
  applyErrorResult,
  applyMigration,
  computePlan,
  loadPlanFile,
  planMigration,
  type LoadPlanResult,
} from "./plan.ts";
export {
  buildContractWorkflow,
  draftMigrationContracts,
  shellArg,
} from "./contracts.ts";
export { rewriteSource, type RewriteInput, type RewriteResult } from "./rewrite.ts";
export { runProductGate, type ProductGateInput, type ProductGateResult } from "./product-gate.ts";
export { scanMigrationTargets, type ScanResult } from "./scan.ts";
export { classifyFeatures, type FeatureReport } from "./features.ts";
export {
  formatApplyReport,
  formatPlanReport,
  formatVerifyReport,
  renderJsonEnvelope,
} from "./report.ts";
export {
  resolveNudoExecutable,
  runVerificationTargets,
  skippedVerification,
  verifyMigration,
  type NudoExecutable,
  type ResolveNudoOptions,
  type ResolveNudoResult,
} from "./verify.ts";
export { MIGRATE_TOOL_VERSION } from "./version.ts";
export { runMigrateCli } from "./cli.ts";

/**
 * Guard v1 projection (`@nudojs/service/emit/projection`).
 *
 * Input is the semantic layer's resolved `EntrySemantics` (see
 * `resolveEntrySemantics` / `resolveEntrySemanticsForContract` in
 * `@nudojs/service/emit`). The renderer emits zero-dependency ESM runtime
 * validators; unsupported shapes produce diagnostics and fail-closed stubs.
 *
 * The supported-subset analysis and traversal exported below are shared with
 * other projections (schema/zod) so every face consumes the same matrix.
 */
export { projectGuard } from "./generate.ts";
export {
  GUARD_MAX_DEPTH,
  PROJECTION_BRAND_HELPER,
  PROJECTION_BRAND_REGISTRY_IMPORT,
  PROJECTION_REGISTRY_BRAND_HELPER,
  SUPPORTED_PROJECTION_BRANDS,
  allocateProjectionIdent,
  analyzeProjectionEntry,
  analyzeProjectionPredicate,
  isSupportedProjectionBrand,
  projectionBrandRegistryImport,
  projectionPredicateJs,
  sanitizeProjectionIdent,
  walkProjectionAbs,
} from "./support.ts";
export type {
  ProjectionCompareOp,
  ProjectionObjIndex,
  ProjectionObjMeta,
  ProjectionObjSlot,
  ProjectionPredicate,
  ProjectionPredicateAnalysis,
  ProjectionSupportCode,
  ProjectionSupportContext,
  ProjectionSupportIssue,
  ProjectionSupportOptions,
  ProjectionVisitors,
} from "./support.ts";
export type {
  EntryParamSemantics,
  EntrySemantics,
  GuardDiagnostic,
  GuardDiagnosticCode,
  GuardEntryReport,
  GuardOptions,
  GuardProjection,
  GuardResult,
} from "./types.ts";
export type { GuardEntryReport as GuardProjectedEntry } from "./types.ts";

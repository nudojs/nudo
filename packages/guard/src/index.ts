/**
 * @nudojs/guard — independent guard v1 projection.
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
  SUPPORTED_PROJECTION_BRANDS,
  allocateProjectionIdent,
  analyzeProjectionEntry,
  isSupportedProjectionBrand,
  sanitizeProjectionIdent,
  walkProjectionAbs,
} from "./support.ts";
export type {
  ProjectionObjIndex,
  ProjectionObjMeta,
  ProjectionObjSlot,
  ProjectionSupportCode,
  ProjectionSupportContext,
  ProjectionSupportIssue,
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

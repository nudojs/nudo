/**
 * Public projection face: guard / schema (zod) / standard schema renderers.
 *
 * Kept as a separate `@nudojs/service/emit/projection` subpath so commands
 * that only use the core emit faces don't load projection renderers.
 */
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
  projectGuard,
  projectionBrandRegistryImport,
  projectionPredicateJs,
  sanitizeProjectionIdent,
  walkProjectionAbs,
} from "./guard/index.ts";
export type {
  EntryParamSemantics,
  EntrySemantics,
  GuardDiagnostic,
  GuardDiagnosticCode,
  GuardEntryReport,
  GuardOptions,
  GuardProjection,
  GuardResult,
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
} from "./guard/index.ts";
export { projectSchema } from "./schema/index.ts";
export type {
  SchemaDiagnostic,
  SchemaDiagnosticCode,
  SchemaEntryReport,
  SchemaOptions,
  SchemaProjection,
} from "./schema/index.ts";
export { projectStandard } from "./standard/index.ts";
export type {
  StandardDiagnostic,
  StandardDiagnosticCode,
  StandardEntryReport,
  StandardIssue,
  StandardOptions,
  StandardPathSegment,
  StandardProjection,
  StandardResult,
  StandardSchemaV1,
} from "./standard/index.ts";

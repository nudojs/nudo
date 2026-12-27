/**
 * Standard Schema v1 projection (`@nudojs/service/emit/projection`).
 *
 * Input is the semantic layer's resolved `EntrySemantics` (shared with guard,
 * schema and dts). The supported subset, diagnostics and traversal come from
 * guard renderer; this renderer only emits zero-dependency ESM Standard
 * Schema v1 validators. Unsupported entries produce diagnostics and fail-closed
 * always-issue validators.
 */
export { projectStandard } from "./generate.ts";
export type {
  EntryParamSemantics,
  EntrySemantics,
  StandardDiagnostic,
  StandardDiagnosticCode,
  StandardEntryReport,
  StandardIssue,
  StandardOptions,
  StandardPathSegment,
  StandardProjection,
  StandardResult,
  StandardSchemaV1,
} from "./types.ts";

/**
 * Schema (zod dialect) projection (`@nudojs/service/emit/projection`).
 *
 * Input is the semantic layer's resolved `EntrySemantics` (shared with guard
 * and dts). The supported subset, diagnostics and traversal come from
 * guard renderer; this renderer only emits zod schema source. Unsupported
 * entries produce diagnostics and fail-closed `z.never()` stubs.
 */
export { projectSchema } from "./generate.ts";
export type {
  EntryParamSemantics,
  EntrySemantics,
  SchemaDiagnostic,
  SchemaDiagnosticCode,
  SchemaEntryReport,
  SchemaOptions,
  SchemaProjection,
} from "./types.ts";

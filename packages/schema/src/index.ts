/**
 * @nudojs/schema — independent schema (zod dialect) projection.
 *
 * Input is the semantic layer's resolved `EntrySemantics` (shared with guard
 * and dts). The supported subset, diagnostics and traversal come from
 * `@nudojs/guard`; this package only renders zod schema source. Unsupported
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

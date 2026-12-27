/**
 * Schema (zod) projection public types. Input is the semantic layer's resolved
 * `EntrySemantics` (shared with guard/dts); the renderer consumes the canonical
 * guard support analysis/traversal and never re-decides evidence precedence,
 * widen, tuple collapse, optionality or nullish policy.
 */
import type { EntryParamSemantics, EntrySemantics } from "../../semantic/entry-semantics.ts";

export type { EntryParamSemantics, EntrySemantics };

export type SchemaDiagnosticCode = "schema-unsupported" | "schema-invalid-entry";

export type SchemaDiagnostic = {
  code: SchemaDiagnosticCode;
  severity: "error";
  entry: string;
  path: string;
  message: string;
};

export type SchemaEntryReport = {
  name: string;
  ok: boolean;
  ident: string;
  /** Exported zod tuple schema for the call arguments. */
  args: string;
  /** Exported zod schema for the return value (when includeReturn is enabled). */
  return?: string;
};

export type SchemaProjection = {
  code: string;
  /** TypeScript declaration text matching the generated module (`.d.ts`). */
  declaration: string;
  diagnostics: readonly SchemaDiagnostic[];
  entries: readonly SchemaEntryReport[];
};

export type SchemaOptions = {
  /** Emit and validate the return schema; default true. */
  includeReturn?: boolean;
  /**
   * Module specifier exporting predicate functions (`(v: unknown) => boolean`)
   * keyed by contract brand name. When set, non-standard `brand(name, ...)`
   * names resolve by name at runtime; when absent they stay unsupported.
   */
  brandRegistry?: string;
};

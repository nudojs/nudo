/**
 * Standard Schema v1 projection public types. Input is the semantic layer's
 * resolved `EntrySemantics` (shared with guard/schema/dts); the renderer
 * consumes the canonical guard support analysis/traversal and never re-decides
 * evidence precedence, widen, tuple collapse, optionality or nullish policy.
 */
import type { EntryParamSemantics, EntrySemantics } from "../../semantic/entry-semantics.ts";

export type { EntryParamSemantics, EntrySemantics };

export type StandardDiagnosticCode = "standard-unsupported" | "standard-invalid-entry";

export type StandardDiagnostic = {
  code: StandardDiagnosticCode;
  severity: "error";
  entry: string;
  path: string;
  message: string;
};

/** Standard Schema v1 path segment wrapper (structural, no runtime dep). */
export type StandardPathSegment = { readonly key: PropertyKey };

export type StandardIssue = {
  readonly message: string;
  readonly path?: ReadonlyArray<PropertyKey | StandardPathSegment> | undefined;
};

export type StandardResult<Output = unknown> =
  | { readonly value: Output }
  | { readonly issues: ReadonlyArray<StandardIssue> };

/**
 * Structural Standard Schema v1 interface. Generated validators implement the
 * synchronous branch: `~standard.validate` returns a result directly.
 */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (
      value: unknown,
    ) => StandardResult<Output> | Promise<StandardResult<Output>>;
    readonly types?: { readonly input: Input; readonly output: Output } | undefined;
  };
}

export type StandardEntryReport = {
  name: string;
  ok: boolean;
  ident: string;
  /** Exported Standard Schema v1 object for the call-argument tuple. */
  args: string;
  /** Exported Standard Schema v1 object for the return value (when includeReturn is enabled). */
  return?: string;
};

export type StandardProjection = {
  code: string;
  /** TypeScript declaration text matching the generated module (`.d.ts`). */
  declaration: string;
  diagnostics: readonly StandardDiagnostic[];
  entries: readonly StandardEntryReport[];
};

export type StandardOptions = {
  /** Emit and validate the return schema; default true. */
  includeReturn?: boolean;
  /**
   * Module specifier exporting predicate functions (`(v: unknown) => boolean`)
   * keyed by contract brand name. When set, non-standard `brand(name, ...)`
   * names resolve by name at runtime; when absent they stay unsupported.
   */
  brandRegistry?: string;
};

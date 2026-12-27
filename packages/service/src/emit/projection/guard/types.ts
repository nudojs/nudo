/**
 * Guard v1 public types. Entry inputs are the semantic layer's resolved
 * `EntrySemantics` (normalized runtime domains); the guard renderer never
 * decides observed-vs-contract, widen, tuple, optional or nullish policy.
 */
import type { EntryParamSemantics, EntrySemantics } from "../../semantic/entry-semantics.ts";

export type { EntryParamSemantics, EntrySemantics };

export type GuardDiagnosticCode = "guard-unsupported" | "guard-invalid-entry";

export type GuardDiagnostic = {
  code: GuardDiagnosticCode;
  severity: "error";
  entry: string;
  path: string;
  message: string;
};

export type GuardResult =
  | { ok: true }
  | { ok: false; path: string; expected: string; actual: string };

export type GuardEntryReport = {
  name: string;
  ok: boolean;
  ident: string;
  validate: string;
  is: string;
  assert: string;
  validateReturn?: string;
  isReturn?: string;
  assertReturn?: string;
};

export type GuardProjection = {
  code: string;
  /** TypeScript declaration text matching the generated module (`.d.ts`). */
  declaration: string;
  diagnostics: readonly GuardDiagnostic[];
  entries: readonly GuardEntryReport[];
};

export type GuardOptions = {
  /** Emit and validate return guards; default true. */
  includeReturn?: boolean;
  /**
   * Module specifier exporting predicate functions (`(v: unknown) => boolean`)
   * keyed by contract brand name. When set, non-standard `brand(name, ...)`
   * names resolve by name at runtime; when absent they stay unsupported.
   */
  brandRegistry?: string;
};

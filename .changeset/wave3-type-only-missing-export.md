---
"@nudojs/service": patch
---

Eliminate `nudo:missing-export` false positives on TypeScript type-only imports and re-exports:

- Track pure type-space exports per evaluated module via a `WeakMap` side table (without altering the `AbsModuleExports` runtime shape), covering `export type` / `export interface` / `export declare` / `export type { ... }` / `export { type ... }` / `export default interface` and transitive `export *` / `export type *`.
- Skip explicit `importKind`/`exportKind` `"type"` and `"typeof"` specifiers in missing-export checks, local import binding synthesis, and star-export ambiguity checks.
- Honor TypeScript import elision for value-syntax imports (`import { SomeType } from "..."`) when the local binding has zero value-position references and is a pure type export, while continuing to report `nudo:missing-export` whenever a missing symbol or pure type is referenced as a runtime value.

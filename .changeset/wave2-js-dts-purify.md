---
"@nudojs/core": patch
"@nudojs/service": patch
"nudojs": patch
---

Purify the nudo `.d.ts` inference channel for JavaScript and enforce fail-closed TypeScript declaration authority:

- **Fail-closed TypeScript `.d.ts` authority**: for `.ts` / `.mts` / `.cts` inputs under `auto` or `tsc` authority, `nudo export --format dts` relies exclusively on the TypeScript compiler and exits non-zero without writing a `.d.ts` when `typescript` cannot be resolved or declaration emit fails (instead of substituting a partial TS surface mirror). Explicit `--dts-authority nudo` and CommonJS-style TypeScript inputs remain on the pure Abs observation channel, name any TypeScript-only exports omitted from the `.d.ts` (`unpublishedExports` in `--json`), and do not fabricate an anonymous default value for `export default interface` / `export default type`.
- **Lean JS `.d.ts` channel**: removed TS-only surface mirroring glue (`dts-surface-enum.ts`, `dts-annotation-text.ts`, namespace/type-declaration/overload mirroring, and the `nudo:dropped-type-annotation` ledger) from `@nudojs/service/emit`.
- **JavaScript `.d.ts` inference fixes**: pure JS barrel re-exports (`import { x } from "./a"; export { x };`) are preserved instead of exiting as empty modules; plain objects with a `next` property are no longer misclassified as `IterableIterator<unknown>`; non-class object-literal method calls (`o.run()`) no longer collide with same-named top-level exports; and observed `Map` / `Set` values emit their observed generic type arguments instead of `unknown`.

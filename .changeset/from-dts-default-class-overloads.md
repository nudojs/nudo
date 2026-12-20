---
"@nudojs/harvester": patch
"nudojs": patch
---

- `nudo contract --from-dts` now resolves local `export default <identifier>` / `export = <identifier>` assignments into `default` drafts (including `declare const ...; export default ...` forms such as `yargs/browser.d.ts`) instead of skipping them; unresolved identifiers remain explicitly skipped with a note.
- Named `export default class Named` drafts use the local class binding for class/method sidecar keys (`Named`, `Named_m`) so accepted contracts actually bind; anonymous default classes keep `default` / `default_m`.
- Class method and constructor overloads are merged with the same same-arity per-position / different-arity first-with-note policy as top-level function overloads, and merged declarations are counted in `skipped` instead of silently dropped.

Route A analysis is unchanged: drafts remain `@nudo:draft` and only accepted runtime sidecars clear `nudo:arg-count`.

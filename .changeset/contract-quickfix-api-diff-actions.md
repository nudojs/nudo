---
"@nudojs/service": minor
"@nudojs/lsp": patch
"nudojs": minor
---

Contract-family quickfix materialization and `nudo contract --api-diff` machine actions.

- `materializeAction` (shared by `nudo check --fix` and LSP code actions) now materializes safe contract-family fixes: `contract-param-mismatch` `relax` renames a sidecar parameter key to the single unused formal candidate (re-checked with a synthesized sidecar and downgraded to `[review]` when not cleared; ambiguous/multi-name cases are skipped), and `contract-lint` `format` canonicalizes generated-section metadata via the same pure transform as `nudo contract --format`.
- `MaterializeInput` gained `actual`; check `--fix` and LSP code actions pass the diagnostic `actual` through.
- `nudo contract --api-diff --json` now includes `actions[]` on every change and a top-level `actions[]`: breaking changes (removed/changed) add a `callsite` action (`hint` = export name), and every change adds an `emit` action running `nudo contract --api-hash <target>`. Human output is unchanged.

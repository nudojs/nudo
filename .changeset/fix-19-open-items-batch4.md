---
"@nudojs/core": patch
"nudojs": patch
---

Plan residuals: entry diagnostic locations for every entry form, namespace member facts in the index, multi-target budget determinism, and a frozen allowlist for the LSP's remaining Babel traversals.

- `@nudojs/core`: `findEntryDecl` no longer filters by entry form. Methods (`C.m`), object members (`api.m`), destructured bindings and CJS slots locate their declaration value node through the entry table like named bindings, so their L2 diagnostics carry `line` / `column` (the human report prints `L<n>`); `nudo:opaque-result` carries the entry location too. `fnNode` (the declared-return sidecar) stays restricted to function nodes.
- `@nudojs/core`: the semantic index records `namespaceMembers` (slot → runtime member keys: `NS.x`, nested `NS.Inner.y`; exported values only, interfaces and type aliases take no runtime key). `localNamedExports` reads it and the hand-written namespace scanner is gone — the export-name table is now fully a projection of index facts (25 fixtures compared against the old scanner, identical).
- `nudojs`: multi-target `nudo check` resets the analysis session between targets (`clearAbsModuleCache` + `resetGeneralizeMemo`) in the JSON / GitLab / human loops and in `--fix`, so per-target budget telemetry (`budget.forks`, truncation reasons) equals the same target run alone; watch keeps cross-iteration reuse. Measured cost on the real pair `exec/rt.ts` + `exec/body-fn.ts`: about 1.10× (41.4 s → 45.7 s for the pair).
- Repo: `check-hygiene.mjs` freezes Babel traversal sites under `packages/lsp/src` as an explicit file → function → count allowlist (16 current sites in 8 files; the plan's "4" counted the functions consuming Babel path / loc, of which only two invoke `traverse`). A new site, an extra call in an allowed function, or a stale entry fails the gate with a message pointing to `SemanticIndex`.

---
"@nudojs/core": minor
"@nudojs/service": minor
"nudojs": minor
---

- Core: add export-root `.deprecated(reason?)` chain method (`NudoConstraint.deprecation`, `CONSTRAINT_CHAIN_METHOD_NAMES`). Reason is trimmed, string-only, max 512 chars; nested field/param/return/macro/andC usage fails closed. Metadata does not change Abs lowering or check obligations.
- Core: propagate `deprecation` into `EffectiveContract`; register `nudo:contract-deprecated` info diagnostic.
- Service: preserve deprecation in contract cache codec v10 (`contract-surface.ts`) and contract surface lines/JSON (`[deprecated]` / `[deprecated: reason]`).
- Service: emit `@deprecated` JSDoc for deprecated contract functions (overloads/default included) and value declarations in `.d.ts` projection; validate malformed deprecation metadata fail-closed (`nudo:contract-load`).
- Service: add `parsePackageContractDeprecation`; include deprecation in package API hash/display (`PackageContractApiEntry.deprecation`); report `deprecations` and `nudo:contract-deprecated` info diagnostics in `checkPackageContractHealth`.
- CLI: `nudo contract --health` lists deprecated exports; `--api-hash` / `--api-diff` JSON and surfaces expose deprecation metadata.

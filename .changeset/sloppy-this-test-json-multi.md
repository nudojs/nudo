---
"@nudojs/core": patch
"@nudojs/service": patch
"nudojs": patch
---

- Core: model sloppy-mode function `this` (CJS sources without `"use strict"`): `$rawThis` keeps global/nullish receivers as an open host value instead of folding them to `undefined`, and strict functions (including functions with their own `"use strict"` directive inside sloppy files and class methods) keep strict `this` semantics.
- Service/CLI: support multi-file `nudo test --json` with a `CaseJsonMulti` envelope (`kind:"multi"`, aggregate summary, per-file `reports[]`, top-level `pathErrors[]` / `targetErrors[]`); single-file output remains bare `CaseJson`.

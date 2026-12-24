---
"@nudojs/service": minor
---

Persistent disk cache for root-driven contract derivation (`deriveFromRoot`, namespace `derive`).

- With `nudo.cache` enabled, successful `deriveFromRoot` results (`roots` / `DerivedExport` rows, no Abs/AST/`AnalysisResult`) persist under `derive`. Keys bind source, autoBind, root sidecar content, dependency closure, project env names and sorted unique `--fn` names. Constraint chain methods (enumerable builder helpers) are stripped before storing; results containing function closures (e.g. `lazy`) or `graphError` are not stored.
- `emitDerivedFromRoot` and `nudo contract --emit`'s root-driven pass consume the cache; corrupted or structurally invalid entries fail open and recompute; custom loaders and truncated/bare-missing dependency closures skip read/write. Inherits `nudo.cache.sign`.
- Exports `deriveCacheKey` from `@nudojs/service` for key tests/tools.

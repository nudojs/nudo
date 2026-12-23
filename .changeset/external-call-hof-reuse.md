---
"@nudojs/core": patch
---

- Check performance: guarded/cached module-loader wrappers now alias the root loader's memo identity, so `generalizeFromAst` and contract session keys stay stable when a check call reuses a wrapped default loader.
- Check performance: external call-site scanning reuses the single generalized callee for HOF fn-relation argument checks when the effective contract cannot contribute fn relations (filtering contract-pinned params), avoiding a second full generalize per external call while keeping refine-aware fallback for fn-typed contracts.

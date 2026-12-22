---
"@nudojs/service": minor
"nudojs": minor
---

Persistent contract-emit direct-branch cache (P4.2 third slice).

- `@nudojs/service`: with `nudo.cache` enabled, `emitContract` caches its JSON-serializable result (written/skipped/issues/finalContent/diff) under the `contract-emit` namespace. The key binds source, sidecar content, dependency closure, env files, analysis config, capability mode, `mode`, `all`, ordered `fnNames`, and cwd (diff headers); `--from`, buffer sources, and custom loaders bypass the cache. A non-dry-run cache hit still performs the atomic sidecar write. Corrupt or structurally invalid entries fail open.
- `@nudojs/service`: exported `contractEmitCacheKey`.
- `nudojs`: `nudo contract --emit` direct-branch cold runs reuse the cache; the root-driven derivation pass is unchanged and still analyzed live.
- Only JSON emission facts are cached — never Abs bodies, ASTs, `PolyFn`, or `AnalysisResult`.

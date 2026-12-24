---
"@nudojs/service": minor
"nudojs": minor
---

Persistent test and health report caches (P4.2 second slice).

- `nudojs`: with `nudo.cache` enabled, `nudo test` caches its JSON-serializable report facts (`CaseJson` + assertion report + env-load failures) under the `test` namespace and `nudo health` caches `HealthReport` facts under `health`. Cache hits skip the analyzer while producing byte-identical human/JSON output; `--from` / `--freeze` / `--abs` (test) and `--from` (health) bypass the cache; `health` recomputes `configShape` live on hit; corrupt/structurally invalid entries fail open; `nudo.cache.sign` preflight is fail-closed for cache-using test invocations.
- `@nudojs/service`: exported `testCacheKey` / `healthCacheKey` (content-addressed with source/sidecar/deps/env/analysis config/capability mode; test also binds `--both-paths`/`--only` selection and diagnostics tier).
- Only JSON report facts are cached — never Abs bodies, ASTs, `PolyFn`, or `AnalysisResult`; truncation/bare dependency misses keep the entry out of disk.

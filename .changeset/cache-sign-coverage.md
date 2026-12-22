---
"@nudojs/service": patch
"nudojs": minor
---

Cache signing preflight and fail-closed coverage (P4.4 second slice).

- `nudo contract` cache-using modes now preflight `nudo.cache.sign` before analysis/loading: `--api-docs` and governance/registry modes (`--api-hash`, `--api-diff`, `--health`, `--registry`) refuse to run when `sign: true` is missing `NUDO_CACHE_KEY` or `sign` is non-boolean, using each mode's usage-error envelope and writing no `--out` file. Preflight resolves the cache-owning project for files, directories and package contracts inside `node_modules` (consumer project, not the dependency manifest).
- `@nudojs/service`: package-contract graph cache resolution no longer catches and drops `DiskCacheSignError`; service/library callers fail closed instead of silently running without the cache.
- Isolated check children (`NUDO_ISOLATED_CHILD=1`) disable caches and deliberately drop `NUDO_CACHE_KEY`; they skip the signing preflight and `openDiskCache` returns a disabled cache so a signed project can still run `nudo check --isolated` without the key.

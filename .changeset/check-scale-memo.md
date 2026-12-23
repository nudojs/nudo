---
"nudojs": patch
"@nudojs/core": patch
"@nudojs/service": patch
---

- Check cold-path performance: share read-only config/toolchain/package-resolution and module-resolution facts across one check batch through the dependency-fingerprint epoch memo, cache package-contract resolution/runtime results and external module contents during the epoch, and dedupe target discovery / cache-sign preflight config lookups by directory.
- Check cold-path performance: per-target CLI isolation now clears live generalize/eval state without re-scanning immutable source-record facts, caches extracted module-specifier facts and skips directive/AST parsing for plain modules without `@nudo:` forms, drops the redundant exists check before disk-cache reads, and reuses the verified precomputed root evaluation for read-only entry may-throw checks instead of re-transpiling the module per entry.

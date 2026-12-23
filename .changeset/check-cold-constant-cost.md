---
"@nudojs/core": patch
"@nudojs/service": patch
"nudojs": patch
---

- Check cold-path performance: reuse the diagnostics-only analyzer root evaluation in `generalizeFromAst` so target function analysis no longer transpiles/evaluates the module a second time, cache simple external generalized callees across a read-only check batch with exact fork-budget replay, and memoize manifest package-contract Abs conversions per batch.
- Check cold-path performance: snapshots with no directives skip whole-source directive masking, sidecar closure scans skip sources without relative `.nudo.` imports, contract segment lookups skip files without `@nudo:contract`, and read-only source-fact scans parse cleanly once before falling back to lenient recovery.
- Check cold-path performance: batch `check` cache bundle writes are scheduled asynchronously under a bounded concurrency cap (signed payload/ABI and atomic rename semantics unchanged), and per-directory loader path/content resolution is shared across the batch epoch.
- Check cold-path performance: simple contract-only sidecars (named `@nudojs/core` imports and call-shaped `export const` bindings) are evaluated directly against the injected builders without Babel rewriting or `new Function`; unsupported syntax keeps the full sidecar path. The check hot paths share one lightweight semantic index with export-slot/import/object-member facts instead of building the full binding/occurrence index, and module export tables are built by a shared runtime finalizer instead of emitting ~1KB of wrapper code per module.
- Check cold-path performance: compiled runtime units declare only the runtime operators actually referenced by their generated code (still accepting the full runtime argument vector), runtime argument name/value arrays are memoized, project/gate/analysis/disk-cache setup is shared per read-only batch, dependency-loaded sidecar content is reused for cache keys, package-contract hashes and directory listings are batched, and cold check batches skip cache reads when the cache namespace did not exist at open (warm reads and cache semantics unchanged).

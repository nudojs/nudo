---
"@nudojs/core": patch
"@nudojs/service": patch
"nudojs": patch
---

- Check cold-path performance: reuse the diagnostics-only analyzer root evaluation in `generalizeFromAst` so target function analysis no longer transpiles/evaluates the module a second time, cache simple external generalized callees across a read-only check batch with exact fork-budget replay, and memoize manifest package-contract Abs conversions per batch.
- Check cold-path performance: snapshots with no directives skip whole-source directive masking, sidecar closure scans skip sources without relative `.nudo.` imports, contract segment lookups skip files without `@nudo:contract`, and read-only source-fact scans parse cleanly once before falling back to lenient recovery.
- Check cold-path performance: batch `check` cache bundle writes are scheduled asynchronously under a bounded concurrency cap (signed payload/ABI and atomic rename semantics unchanged), and per-directory loader path/content resolution is shared across the batch epoch.

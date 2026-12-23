---
"nudojs": minor
"@nudojs/service": patch
"@nudojs/core": patch
---

- CLI: split the entry into dynamic-import chunks (`--version` loads only the version helper; each verb loads its own command module), and add a lightweight locator-validated warm path for `nudo check --json` cache hits on simple projects; root manifest-declared `.nudo.js`/`.nudo.mjs` package contracts are fast-path eligible when their manifest and contract files are recorded in the locator, while anything outside that subset falls back to the full check pipeline.
- Warm cache: remove the unconditional strict parse before `check` disk-cache lookup, bump the check analysis cache ABI, share dependency-fingerprint epochs across check batches (and across test/health batch loops), and include manifest-declared package contracts' manifest + contract closure as resolved dependency contents for untrusted consumers so package-contract imports can reuse the disk cache instead of disabling it as a bare miss; trusted execution modes stay on the fail-closed no-cache path.
- Cold check: reuse one parsed AST inside injection assembly and the injected module graph inside the analyzer, avoiding duplicate eval-graph assembly across the cold check stages; dependency fingerprints are shared through the per-batch epoch memo.
- Benchmarks/docs: extend `benchmark/dx-compare` with a prebuilt `dx-shared` dependency fixture (JS + `.nudo.js` manifest contract on the Nudo side; same JS + `.d.ts` on the TypeScript side), `--modules`, and a multi-scale `--scales` report (7/100/500/2000 modules) to separate fixed startup cost from per-module analysis cost; document the scale suite, dependency boundary and warm check fast path.

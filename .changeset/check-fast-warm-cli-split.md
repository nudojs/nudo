---
"nudojs": minor
"@nudojs/service": patch
"@nudojs/core": patch
---

- CLI: split the entry into dynamic-import chunks (`--version` loads only the version helper; each verb loads its own command module), and add a lightweight locator-validated warm path for `nudo check --json` cache hits on simple projects; anything outside the safe subset falls back to the full check pipeline.
- Warm cache: remove the unconditional strict parse before `check` disk-cache lookup, bump the check analysis cache ABI, and share dependency-fingerprint epochs across check batches (and across test/health batch loops) so unchanged dependency closures are fingerprinted once per read-only batch.
- Cold check: reuse one parsed AST inside injection assembly and the injected module graph inside the analyzer, avoiding duplicate eval-graph assembly across the cold check stages; dependency fingerprints are shared through the per-batch epoch memo.
- Benchmarks/docs: extend `benchmark/dx-compare` with `--modules` and a multi-scale `--scales` report (7/100/500/2000 modules) to separate fixed startup cost from per-module analysis cost; document the scale suite and warm check fast path.

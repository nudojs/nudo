---
"@nudojs/service": minor
"nudojs": minor
---

- Service: add `contractCoverage(filePath, opts?)` in `@nudojs/service/emit` (reusing `contractSurface`) to report exported callable contract coverage: `handwritten`/`generated` entries count as covered, `implicit` entries are uncovered, local entries are excluded, and sidecar load diagnostics are propagated. A file with no exported callable entries reports `total: 0` / `100%`.
- CLI: add `nudo contract --coverage <paths...> [--min-coverage <percent>] [--json]`: per-file and aggregate coverage report, optional aggregate threshold gate (exit `1` below threshold), one-object JSON machine face with `files[]`/`entries[]`/`uncovered[]`/`pathErrors[]`/`diagnostics[]`, and exclusive-mode/argument validation.

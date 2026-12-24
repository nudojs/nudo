---
"nudojs": minor
---

- `nudo check --summary`: add a compact success/summary output mode for CI logs and agents. Clean batches print one aggregate line (`nudo check  N files  OK  E error · W warning · I info · F fn`); single-file clean runs keep the `--quiet` line style; batches with warnings/infos/errors print compact issues + summary (no signature table) only for affected files, then the aggregate line. Path, syntax, injection-setup, docs-link, and failure diagnostics remain visible and fail closed; exit codes are unchanged.
- `nudo check --json --summary`: emit a compact `kind:"summary"` envelope (`summary` counts + `affectedFiles`, optional `pathErrors`/`targetErrors`, optional truncated `budget`) with compact `CheckJson` reports (signature table omitted; issues, actions, and diagnostics retained) only for affected files. Full `--json` without `--summary`, default output, `--quiet`, `--gitlab`, and `--gha` contracts are unchanged. Warm-cache fast paths support clean `--summary` and `--json --summary` hits without loading the analysis engine and keep partial cached-report reuse.

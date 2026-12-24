---
"nudojs": patch
"@nudojs/core": patch
---

- `nudo check` default human report now uses the tightened lossless layout directly (no `--compact` flag): single-line header with `OK`/`FAILED` and counts, no decorative blank lines, 4-space issue detail indentation, compact budget section, and a tighter onboarding block. All signatures (including `--verbose` detail), budget attribution/guidance, issue actual/expected/suggestion/fix fields, onboarding facts, and full clickable docs links remain. Exit codes and gate semantics are unchanged; `--json`, `--gitlab`, and `--summary` machine shapes are unaffected.
- Agent-DX docs refreshed for the new default diagnostic payload size (`avgDiagTokensWhenDetected`: single-file `132 → 128.3`, multi-file `389 → 382`); the `--compact` benchmark column was removed.

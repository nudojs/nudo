---
"nudojs": minor
---

Contract API documentation generator: `nudo contract --api-docs <paths...> [--out <file>] [--json]`.

- Renders deterministic Markdown from the exported contract surface (same entries as `nudo contract`), including source tier labels (`[handwritten]`/`[generated]`/`[implicit]`), deprecation/escape/extra-param badges, and export aliases; local helpers are omitted.
- Read-only and fail-closed: path errors, sidecar load/binding errors, analysis failures, and unsatisfiable exported contracts exit 1 and never write `--out`.
- `--out <file>` writes atomically, creating parent directories; without it Markdown goes to stdout. `--json` emits one `{ ok, files[], out?, written?, pathErrors?, targetErrors?, diagnostics? }` object; `--api-docs` is exclusive with other contract modes, `--from`, `--fn`, `--all`, `--write`, `--force`, `--dry-run`, `--exit-on-diff`, and governance flags.

---
"@nudojs/lsp": minor
---

Incremental workspace pull diagnostics and stale cache fix.

- `workspace/diagnostic` reports now carry deterministic `resultId`s and honor client `previousResultIds`; unchanged documents return `kind: "unchanged"` without items.
- The server keeps a per-instance bounded report cache keyed by file content, open-document version and project config; watched files, dependency buffer edits, config changes and workspace-folder changes invalidate it.
- `getCachedOrAnalyze` now requires `sourceHash` to match, so unopened workspace files (fixed `version`) no longer reuse a stale `AnalysisResult` after disk edits.

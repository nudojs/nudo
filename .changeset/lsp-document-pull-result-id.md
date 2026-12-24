---
"@nudojs/lsp": minor
---

Incremental `textDocument/diagnostic` pull reports.

- The document pull handler now computes a deterministic `resultId` from `{ uri, version, items }` (shared helper with workspace pull) and returns `{ kind: "unchanged", resultId }` when it matches the client's `previousResultId`.
- Full document reports preserve the existing success `version` and stale/error fallback semantics (`version: undefined` on stale replay or analysis failure); unknown/non-target documents return stable empty full reports.

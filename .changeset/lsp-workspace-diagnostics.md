---
"@nudojs/lsp": minor
---

LSP workspace contract diagnostics (`workspace/diagnostic`).

- `initialize` declares `diagnosticProvider.workspaceDiagnostics: true` and the server answers `workspace/diagnostic` with a bounded, deterministic scan (`discoverWorkspaceContractTargets` / `collectWorkspaceDiagnostics`): source files with auto-bound same-stem sidecars use the same shared pull collector as `textDocument/diagnostic` (`collectPullDiagnostics`), while `*.nudo.js` / `*.nudo.mjs` / `*.nudo.ts` contract modules report syntax errors only.
- `node_modules`, `.git` and dot-directories are skipped; `dist`/`build` are not skipped. Scan limits: 200 targets / 4000 directories.
- `textDocument/diagnostic` now delegates to the extracted `collectPullDiagnostics` (no behavior change) so document and workspace pull faces share one implementation.

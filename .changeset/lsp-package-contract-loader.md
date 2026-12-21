---
"@nudojs/lsp": minor
---

- Fix LSP buffer-aware loader capability loss: `makeBufferAwareLoadModule` now copies `defaultLoadModule`'s `resolvePath`, `loadExternalModule`, and `packageContract` capabilities (non-enumerable) onto the open-buffer wrapper, matching the CLI/guarded-loader capability contract.
- LSP check diagnostics, module graph/agent channels, and dependency fingerprints now consume dependency package contracts (`package.json#nudo.contracts` / `exports.nudo`) through the same resolver/trust/fingerprint path as the CLI instead of losing call-site contract enforcement.

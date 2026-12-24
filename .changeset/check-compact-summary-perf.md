---
"nudojs": patch
"@nudojs/core": patch
"@nudojs/service": patch
---

- Check batch performance: memoize per-directory project/gate/contract/analysis/cache setup within one batch, compute dependency sidecar hashes once and share them between the disk-cache key and locator, memoize package-external module reads and call-graph resolver lookups, reset per-target check-source memo between targets, and serialize disk-cache payloads without wrapper-object stringification.
- AST/scanner hot paths: remove per-node closure and `Object.keys` array allocations from builtin-unknown, module-init, declared-binding/var-hoist scope collection, parameter-face traversal, and source-record byte estimation while preserving walker order and diagnostic behavior.
- `nudo check --json --summary`: retained affected-file reports omit the signature table (kept by full `--json`) while keeping issues, repair actions, diagnostics, summary, and budget; CLI reference and Chinese mirror updated.

---
"@nudojs/core": patch
"@nudojs/service": patch
"nudojs": patch
---

- Service / core: `nudo:dual-entry` suggestion and code-action guidance keep the file-scoped records boundary and now tell users browser entry files can add `/// @nudo:env web` and node entry files `/// @nudo:env node` (or configure project `package.json#nudo.env`).
- CLI: `nudo init` detects a `package.json` `browser` field (string or object) or an `exports` condition tree containing `browser` and, when no project `nudo.env` is configured, prints a print-only env recipe (`/// @nudo:env web` / `node`, project `nudo.env`, and the `nudo:dual-entry` info behavior). It still writes only `package.json#nudo`, never auto-selects env, and keeps the idempotent existing-config path silent.
- Docs: record the `debug` adoption probe with `/// @nudo:env web` on `src/browser.js` (browser file warnings 5→4, whole clone 16→15, 0 errors; residual warnings are entry/capability/env boundaries) and confirm full Phase 4 / `cellPrototype` remains unnecessary and off by default.

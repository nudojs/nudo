---
"@nudojs/core": patch
"@nudojs/service": patch
"@nudojs/lsp": patch
"@nudojs/harvester": patch
---

Follow-up on the root-cause eradication plan's residuals: analysis stays consistent when a previous analysis writes into a harvested value, the loop and union budgets hold where they were bypassed, and the declaration face of chunked packages resolves.

- A write to a value that came from a package's declarations (`box.meta.note = "A"`) no longer leaks into the next analysis in the same process: the session caches are dropped at the next entry (`nudo check`, the module graph behind LSP hover / diagnostics / code actions, agent tools), and the LSP's per-document cache follows the same boundary. Before, a later `readIt() => box.meta.note` observed `"A"` while the same file analyzed alone gave `string | undefined`.
- `while (true)` / `for (;;)` loops whose only exits run through abstract conditions (`if (x) break; …`) stop at the abstract iteration budget instead of the concrete one. Single-file analysis of `@changesets/cli`'s `getCommitFunctions.mjs` went from 131 s (24M shadow-table appends) to under 1 s; concrete-exit forever loops and counted loops still unroll to their concrete bound.
- A binary operation over two wide unions now stops at the union width bound and reports `nudo:union-truncated` instead of constructing a wider union (256 × 256 members measured 64 010 results). `semver`'s `trim-comparator-whitespace.js` went from 9.4 s to 1.3 s; results at or under the bound are unchanged.
- The declaration harvester follows `.js`-suffixed relative specifiers to their `.d.ts` files (`./chunks/config.d.HASH.js` → `./chunks/config.d.HASH.d.ts`), so packages that ship declarations in chunks (vitest 5) expose their hooks (`afterAll`, `beforeEach`, `describe`, …) on the d.ts face; the closure used to hold the entry file alone.

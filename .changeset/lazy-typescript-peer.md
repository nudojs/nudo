---
"@nudojs/harvester": patch
"@nudojs/service": patch
"nudojs": patch
---

Load the optional `typescript` peer lazily instead of at module import: `nudo` CLI startup no longer evaluates TypeScript, and plain-JS commands (`--version`, `check`, …) work when `typescript` is not installed. `@nudojs/harvester` moves `typescript` to an optional peer dependency and resolves it on first `.d.ts` harvest; install `typescript` in projects that harvest declarations.

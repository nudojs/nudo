---
"@nudojs/core": patch
"@nudojs/service": minor
"nudojs": minor
---

Add implicit Babel toolchain integration for `nudo`: the service discovers project Babel configuration, invokes `@babel/core` with an internal nudo plugin, and emits evaluation units directly from Babel's transformed AST (no second parser/transpiler pass). When a Babel config applies, `.jsx` / `.tsx` files become analysis targets and module resolution additionally probes `.tsx` / `.jsx`; without a Babel config the previous target set and parser/transpiler path are unchanged. `check`, `run`, `test`, and dependency evaluation share the same compiled units. Analysis shares one `keepTs` source AST with Babel (`transformFromAstSync`) and derives the stripped analysis AST without reparsing. Forced ESM→CJS, Babel-injected module dependencies without an explicit source import, and rewritten inline directive targets fail closed; local plugin/preset file changes invalidate caches; LSP and `nudo-migrate verify` use the same Babel-aware `.jsx`/`.tsx` target admission (migrate rewrite still rejects JSX). TS declarations are not retained; `export --format dts` remains a contract projection only.

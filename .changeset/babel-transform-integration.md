---
"@nudojs/core": patch
"@nudojs/service": minor
"nudojs": minor
---

Add implicit Babel toolchain integration for `nudo`: the service discovers project Babel configuration, invokes `@babel/core` with an internal nudo plugin, and emits evaluation units directly from Babel's transformed AST (no second parser/transpiler pass). When a Babel config applies, `.jsx` / `.tsx` files become analysis targets and module resolution additionally probes `.tsx` / `.jsx`; without a Babel config the previous target set and parser/transpiler path are unchanged. `check`, `run`, `test`, and dependency evaluation share the same compiled units. TS declarations are not retained; `export --format dts` remains a contract projection only.

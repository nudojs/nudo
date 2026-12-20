---
"@nudojs/guard": patch
"@nudojs/schema": patch
"@nudojs/standard": patch
"@nudojs/service": patch
---

- Guard/schema/standard: share support for standard runtime brands (`Date`, `RegExp`, `Map`/`Set`/`WeakMap`/`WeakSet`, `ArrayBuffer`/`SharedArrayBuffer`/`DataView`, typed arrays, `Error` family, `Promise`, `URL`/`URLSearchParams`, `TextEncoder`/`TextDecoder`) using a safe `globalThis` `instanceof` check; user/local classes, generic brand names, constructor-form brands, and unknown brands remain explicit unsupported diagnostics with fail-closed stubs.
- Service: dts top-level function declarations now emit one overload declaration per arm in declaration order when the authoritative Abs carries `overloads`; named/default/alias/`export =`/class-member forms emit a single export statement, JSDoc is emitted once, and no-overload output stays byte-identical.

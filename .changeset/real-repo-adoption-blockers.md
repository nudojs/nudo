---
"@nudojs/core": patch
"@nudojs/service": patch
---

Fix engine blockers found during end-to-end adoption of real repositories:

- Core: normalize raw host RHS values on member/index/`this`/`super` writes (`debug` top-level browser storage assignment no longer crashes on undefined raw values).
- Core: route class constructors, instance/static methods, and object/class accessors through the abstract call budget (`yargs` mutually recursive `YargsInstance` methods and getters degrade to bounded fallback instead of overflowing the JS stack / reporting `nudo:internal`).
- Core: filter declarations lifted into the early-exit alternate thunk out of the fork snapshot/dynamic-write coverage set, and keep valueless early exits with rest lexical declarations linear when no value-returning rest exists (`p-limit` no longer snapshots `activeCount` before declaration or degrades its methods via `fork-dynamic-callee`).
- Core: evaluate narrowed guard arms lazily at statement/early-return/short-circuit call sites so `typeof window !== "undefined" && window.process` no longer eagerly reads unbound globals before `$fork` (`debug` `useColors` false `ReferenceError` removed); teach pure evaluation-summary analysis to recognize the lazy guard IIFE wrapper so pure recursive functions keep their summaries.
- Service: prefer executable JS rewrites over sibling `.d.ts` files when resolving relative specifiers (`p-limit` `index.test-d.ts` no longer reports false `nudo:missing-export`); tolerate bare `return;` (`argument: null`) in class methods/getters during d.ts surface projection (`yargs` `export --format dts` no longer crashes).

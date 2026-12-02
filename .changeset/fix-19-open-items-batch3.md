---
"@nudojs/core": patch
"@nudojs/service": patch
"nudojs": patch
---

CJS object exports: one member-key rule for the slot table and the entry table; identifier-valued members resolve to their declaration.

- `@nudojs/core`: the export slot table names `module.exports = {…}` members with the same rule as the entry table (`entryKeyOf`: static keys ∪ computed keys bound to a top-level literal `const`, spread last-wins). `const k = "a"; module.exports = { [k]: fn }` was an entry (`nudo check` saw it) but had no export slot, so `nudo export --format dts` reported no exported declarations; it now publishes `a`.
- `@nudojs/core`: an object-literal member or CJS slot whose value is an identifier now resolves to the module-level declaration it references when that declaration is callable (function / function value / class): the entry takes the declaration's form and node. `exports.lit = fn` reported a false `nudo:entry-may-throw` on `lit` and published `(arg0: unknown) => unknown`; it now gives `lit(x: number) => number`. A non-callable binding (`const n = 5; exports.num = n`) remains a non-entry alias; imported and global names do not resolve.
- `@nudojs/service`: a CJS object member whose value is a module-local identifier publishes `typeof <name>` instead of `unknown` (`{ lit: fn }` was `lit: unknown`); the reference closure emits the referenced `declare function` / `declare const`.
- Pins updated where the old behaviour was asserted: the index entry list for `exports.greet = boom` now includes the public slot name `greet`; the cjs-slot form fixture uses a non-callable binding, because the callable-alias case is now a declaration form; the audit pin for the alias signature now expects `greet` to reuse `boom`'s signature (no synthetic `_pN` parameters) while the may-throw attribution stays on `greet`; the 142-form export matrix rows are unchanged (only entry forms / nodes moved, not names).

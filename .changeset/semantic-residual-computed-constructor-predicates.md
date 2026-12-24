---
"@nudojs/core": patch
---

Resolve three remaining semantic precision gaps:

- Computed-key class methods named `"constructor"` (`["constructor"]()` / `[k]()` with a const string key) are normal prototype methods, not the class constructor. They now override `prototype.constructor` for reads and calls instead of being classified as `ctor` or returning `unknown`.
- Computed-key object literal methods/properties resolved through a module-level literal const key (`const k = "m"; export const api = { [k]() {} }`) now resolve their ESM member host during check, so they get a real signature instead of `unknown` + `nudo:opaque-result`; runtime-dynamic keys still report `nudo:unnamed-entry`.
- User-defined type predicates are collected across all scopes and resolved by lexical binding identity at each call site (nested `function`/`const` predicate declarations narrow correctly; shadowed or out-of-scope callees do not narrow).

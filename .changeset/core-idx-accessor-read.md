---
"@nudojs/core": patch
---

`$idx` reads accessor properties on array-like objects through `accessorReadDomain` (the same mechanism `$len`, `Array.from` and `expandApplyArgs` already use): `o[true]` / `o[null]` on an object with a getter key now fold to the getter value instead of `undefined #exact`, and an abstract key on an object that has getters falls back to `unknown` instead of an unsound slot union. The four `it.todo` rows in `algebra-eval-objects.test.ts` are real rows now. Internal: the 5247-line `algebra/constraint.ts` is split into seven acyclic modules under `algebra/contract/` (`constraint-core` → `constraint-builders` → `constraint-macros` / `constraint-klass` → `constraint-binders` → `constraint-instantiate` → `constraint-surface`); the public barrel exports are unchanged.

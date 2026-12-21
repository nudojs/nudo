---
"@nudojs/core": minor
---

- Core: add `klass()` as an explicit fail-closed placeholder for class-value / constructor-signature contracts; it throws `nudo klass(): ... unsupported` until the proposed `ctorSig` Abs facet is approved, and sidecar loading reports `nudo:contract-load`. Class-value Abs projection remains non-projectable.
- Core: support the bounded class/`this` contract subset: instance methods use `brand(name, shape({ fields, methods }))` + `fn` + `bind`/`ref`, and an unbound `ref("This")` in an instance class-method sidecar contract auto-binds to the class instance brand (static methods and ordinary functions remain unbound/fail-closed). `ref(...).at(path)` now projects fields through a brand wrapper and matching index keys, preserving optionality and failing closed on missing fields.
- Core: generic/symbolic conditionals stay explicitly unsupported: `when()` reports `conditional not statically decidable` for unresolved `ref`, free `bind`, `any`/`unknown`, and partial overlap.
- Service: contract cache v9 round-trips `binder` / `ref` / `relational` constraint slots and effective-contract `binders` (including implicit `This`), avoiding warm-cache degradation to `any()`.

---
"@nudojs/core": patch
---

Close two check-time semantic residuals.

- Primitive + predicate contracts now check the primitive domain at call sites even when the predicate channel previously bypassed the `typeof` guard (for example `string().min(1)` receiving a number, union primitive members, and `sum` arguments). Structural constraints remain handled by existing structural channels; undecidable domains stay unproven rather than guessed.
- `rel(...)` / relational return contracts now re-check concrete call sites: finite numeric literal arguments (including `x ± constant` terms) resolve the relation RHS to a constant bound and are proved/rejected through the existing return-contract channel. Symbolic or otherwise concrete-unresolvable calls remain fail-closed (`unproven-return` semantics unchanged), and projection-time `rel` fail-closed behavior is unchanged.

---
"@nudojs/core": minor
"@nudojs/service": minor
"nudojs": patch
---

String prefix/suffix predicates on contracts: `string().startsWith("on")` / `.endsWith(".md")`.

- New additive `Pred` ops `startsWith` / `endsWith` (term + string literal), constructors exported from `@nudojs/core`, and chain methods on string constraints (`number().startsWith(...)` / structural chains throw; non-string arguments throw).
- check: literal membership (`literalMeetsConstraint` / `judgeLiteralPred`), a call-site pattern channel in `checkReqs`, and `implies` rules for tighter patterns (`onClick` ⇒ `on`), literal terms and `eq` literals. Symbolic strings stay unproven (fail-closed).
- dts: string slots with pattern predicates project to template literal types (`` `on${string}` ``, `` `${string}.md` ``; an intersection when both are present — never merged into one template because overlapping matches would be excluded). Contract parameter widening preserves pattern predicates; subsumed shorter patterns are pruned.
- guard / schema / standard keep ignoring predicates (they validate the `string` domain only, like numeric bounds).
- Pred keys, renaming, summary bounds, HOF folding/walking, `denote`, `check-report` stabilization, `literal-shapes` and `assume` rewriting all handle the new ops; contract cache codec bumped to 14.

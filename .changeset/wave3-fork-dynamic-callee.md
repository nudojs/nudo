---
"@nudojs/core": patch
---

Degrade forked branches locally when an untraceable callee could mutate an outer captured binding, instead of silently leaking arm mutations across branches:

- Track enclosing mutable bindings written by escaping closures (`forkCapturedMutables`) and invalidate `scopeFns` entries for reassigned or mutated function/object bindings (also indexing shorthand `{ fn }` object methods and optional member calls `o?.m()`).
- At fork-arm emit boundaries (`if`/`else`, early-return `if`, `switch`, ternary/logical short-circuit), throw `NudoUnsupportedError` (`fork-dynamic-callee`, `fork-dynamic-callee:eval`, or `fork-callee-budget` beyond the 64-callee expansion cap) whenever an untraceable invocation appears alongside an unsnapshotted escaping-captured mutable binding; Phase 1's local degradation belt degrades only the enclosing declaration to `unknown` with a `nudo:unsupported-syntax` warning while sibling declarations stay exact.
- Fix degraded top-level non-exported `var` re-emission so it assigns to the hoisted module binding instead of redeclaring `var` against the module hoist `let`.

---
"@nudojs/core": patch
---

Fork arms isolate writes made by the functions they call: a named callee's free writes join the arm's snapshot set, so `let n = 0; function set() { n = 5 } if (x) set(); return n` is `5 | 0` instead of `5 #exact`, and a container written through a callee no longer leaks into the sibling arm.

- The transpiler carries a per-scope function table (`TranspileOptions.scopeFns`) built at each function body and at the module top level: inherited entries minus the scope's shadowing names, plus the scope's own `function` declarations and `const|let|var name = function/arrow` bindings (nested blocks included, function bodies excluded — they resolve at their own boundary).
- `collectForkBindingNamesScoped` augments the arm's own free writes with the writes of named callees found in the arm (transitive through the callees' own scope, cycles cut by declaration identity, expansion capped at 64 functions; an immediately-invoked function expression callee is expanded too). Every fork / pack emission site uses it — `if`, the early-return `if` in a function body, `switch` arms and discriminant, short-circuit / ternary arms, object and class setter alias sets — together with the analyze-mode strip predicate, so the emitted block and the snapshot set stay in agreement.
- Top-level `if` arms and nested-block helper declarations follow the same rule; a fork whose arms only call non-writing helpers emits byte-identical output.
- Known residuals (recorded in the plan): a callee reached through an alias (`const g = set; g()`), a method callee (`o.set()`), and a callee writing a name the calling scope shadows stay unisolated — the snapshot can only name the binding visible at the fork point.
- Tests: `fork-join-bindings.test.ts` gains 8 cases (function declaration, container member write through a callee, module state, module-level fork, `const` arrow + block-level declaration, IIFE callee, direct-write / no-write controls, transitive chain); the native-vs-engine differential corpus (182 tests) stays green.

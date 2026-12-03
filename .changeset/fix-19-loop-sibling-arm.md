---
"@nudojs/core": patch
---

Abstract-arm `break` / `continue` now continue the sibling path instead of dropping it.

- `$fork`'s abstract arm used to rethrow the loop signal (`NudoLoopSignal` with `abstract = true`) past the fork: the sibling arm (including the implicit else) never ran, and the loop capture point closed the loop as if the `break` / `continue` were definite. Effects on the sibling path — a type-changing write like `last = x`, or the following iterations — were invisible, so `for (const x of xs) { if (!x) continue; last = x; }` published `(): null`.
- The new loop-leaf side channel carries kind, target label and the arm's exit state (the loop's `pack()` snapshot). A fork arm that exits that way no longer aborts the fork: the sibling arm still runs and the statement keeps the sibling's value. Each loop driver consumes the matching leaves after the iteration — the `break` arm's state joins the loop exit join, the `continue` arm's state joins both the next iteration head and the exit join.
- `break` stays an abrupt completion: `$forOf` still performs `IteratorClose` (`return()` side effects are observable) and replays a generator's finalizer at the consumed index. Definite `break` / `continue` (decidable test) keep propagating immediately; labeled signals targeting an outer loop are forwarded at frame exit.
- Precision consequences: `let last = null; for (const x of xs) { if (!x) continue; last = x; }` (`xs: string[]`) is `null | string` (was `null`), the `break` form `for (const x of xs) { if (x === "z") break; out.push({ v: x }); }` keeps `{ v: string }[]` (was `unknown[]`), and the `#91` shadowing repro's `selectedByFiles` is `true | false` with `exact` confidence (was a blind `boolean` widening). The engine may be wider than one concrete native run where the abstraction admits both paths, never narrower.

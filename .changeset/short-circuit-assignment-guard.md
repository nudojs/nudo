---
"@nudojs/core": patch
---

Keep left-side always-evaluated writes out of short-circuit fork snapshot/join binding sets. A test expression such as `(m = content.match(re)) && parseInt(m[1], 10) >= 31` no longer treats `m` as a fork-mutated binding, so the assignment-as-guard narrowing reaches the RHS arm and no longer reports false `TypeError` / `unknown-inference` diagnostics for guarded matches.

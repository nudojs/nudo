---
"@nudojs/core": patch
---

Guard narrowing now also holds on the other arm and at module level, and a speculative file probe no longer turns into a failed check.

- The arm that does not match a discriminant equality is narrowed as well: after `if (x.kind === "a") return a;` the remaining code sees `x` without the `"a"` variants, so `return x.b` is `string` instead of `string | unknown`. The same holds for `else`, both arms of a ternary, a `const` alias of the guard, the true arm of `!==`, and the other arm of `&&` / `||` when the left operand is exactly such a comparison. A compound test (`x.kind === "a" && x.a > 0`) gets no such narrowing: when it is false you cannot tell which half failed.
- The true arm of a ternary whose test is a conjunction receives every type guard in it: `"a" in x && x.a > 0 ? x.a : 0` is `number` instead of `number | unknown | 0`.
- A `const` that holds a guard condition is resolved in `if` statements at the top level of a module, as it already was inside functions.
- A dependency whose TypeScript source candidate cannot be read is not reported as `nudo:module-unreadable` when the dependency itself was read, and a file without imports no longer probes its own sidecar candidates when `autoBind` is `false` (a permission error on those probes used to fail the check).
- A nested function declaration keeps its annotated return type when the enclosing body completes its early-return chains: the statement copy made there now carries the stripped type sidecars through the one carry helper that the private-name scoping pass already uses.
- An arm that is entered only when a value is truthy now drops every member that is certainly falsy, not only `null` and `undefined`. With `s: string | false`, `let v = s; v ||= "x"; return v;` is `string` instead of `string | false | "x"`; `o.s ||= "d"`, `o.s || "d"` and `o.s ? o.s : "d"` with `s?: string | false` are `string`; `x ? x.toUpperCase() : ""` with `x: string | 0 | undefined` no longer reports a `TypeError` on a number receiver; `if (x) return x + 1;` with `x: 0 | 1 | undefined` returns `2` instead of `1 | 2`. A loose `x != null` still removes only `null` and `undefined`, and a value that is mixed (such as `number` or `boolean`) keeps its whole domain because its falsy part has no exact representation.

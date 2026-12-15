---
"@nudojs/core": patch
---

Recursion behind a helper no longer aborts the analysis process, and an entry is evaluated from its own module state.

- A recursive call chain that does not go through the entry's own name runs as a bounded trial. `const fib = (k: number) => (k < 2 ? k : fib(k - 1) + fib(k - 2)); export function run(n: number) { return fib(n); }` reports `fib(k: number) => unknown` and `run(n: number) => unknown` with `nudo:recursion-truncated` (info) and exit code `0`. The same holds for an arrow or a `function` declared inside the function body, for a named function expression, for mutual recursion between module-level helpers, and for a default export that calls a helper. `nudo check`, `nudo test` and `nudo export` used to exhaust the heap and abort with exit code `134` (about 4 GB, after 36–54 seconds).
- `@nudo:budget` applies to these entries: with `@nudo:budget depth=8 calls=64` the budget section reports `calls 64/64 · eval depth 8/8`; the directive used to be ignored.
- A linear recursion (one recursive call per level, including mutual `a → b → a`) keeps the call-depth budget and its diagnostic `nudo:recursion-truncated (call-depth budget)`.
- Each analyzed entry starts from the module's initial state. `export let m = 0; export function next2(): number { return ++m; } export function one(): number { return next2(); }` reports `next2() => 1` and `one() => 1` in either declaration order. The entry analyzed second used to see the writes of the first one (`one() => 2`, or `next2() => 2` once the two declarations are swapped). The same holds across modules: `import { bump, peek } from "./dep2"` with `export let live = 1` in `dep2.ts` reports `useBump() => 2` and `useLive() => 1`, the values of a fresh `import` before each call.

A module without mutable top-level state still shares one evaluated instance per analysis round.

Not covered: a mutable dependency that imports other modules, or that carries `@nudo:` directives, is not rebuilt per entry.

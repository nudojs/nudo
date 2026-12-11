---
"@nudojs/core": patch
"@nudojs/service": patch
"nudojs": patch
---

Function values that the engine builds from the source (a closure returned by a function, a method in a returned object literal, a named function expression, a curried arrow held by a `const`) now carry the signature of their body on every face that reads them: `nudo check` signature rows, editor hovers and `whatIf`, and the declarations of `nudo export --format dts --dts-authority nudo` for JavaScript input.

- The return slot of an unannotated function value is derived from its body: `export function makeAdder(n: number) { return (x: number) => x + n; }` publishes `(x: number) => number` instead of `(x: unknown) => unknown`, so a consumer's `const n: number = makeAdder(1)(1)` compiles and `makeAdder(1)("wrong")` is reported. `nudo check` prints `makeAdder(n: number) => (number) => number` instead of `… => (number) => ?`, including nested values (`() => () => …`).
- The body is evaluated once per closure shape with the declared parameter domains, in its own call budget, after every other evaluation of the analysis. Budgets (`report.budget` in `nudo check --json` and `nudo health`) and the witnesses already collected are unchanged, and a body that cannot give a return type (budget hit, always throws, an unconstrained callback parameter) leaves the slot open as before.
- A class method that reads a constructor parameter or an inherited method keeps the declared types: `class I { constructor(public x: number) {} m(): number { return this.x; } n() { return this.m() + 1; } }` publishes `n(): number` instead of `number | string`, and `m()` is no longer republished as `unknown` in the subclass.
- A class method with no `return`, or `return undefined`, publishes `undefined` instead of `unknown`, the same as a module-level function with the same body.
- A `for…of` loop over an `any` parameter no longer adds a type parameter that the source does not have: `function f(src: any): any { let last: any = 0; for (const v of src) { last = v; } return last; }` publishes `f(src: any): any` instead of `f<A1>(src: any): unknown | A1`.
- The results of `Promise.allSettled` keep their `status` literals, so `if (r.status === "fulfilled") r.value` still narrows in a consumer (`"fulfilled" | "rejected"` instead of `string`).
- Return values whose type comes from a source annotation keep the annotation's literal members: `function pass(p: { s: "x" | "y" }) { return p; }` publishes `{ s: "x" | "y" }` instead of `{ s: string }`. Literals observed from a call are still widened to their base types as before.
- `export default helper`, where `helper` is a local function or arrow, publishes the helper's own signature (for example `(x: number) => number`) instead of `unknown`.

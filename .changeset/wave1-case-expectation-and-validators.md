---
"@nudojs/parser": patch
"@nudojs/service": patch
"nudojs": patch
---

An `@nudo:case` expectation that nudo cannot read fails the case instead of passing it, an `async` case is judged on the awaited value, and two validator products accept the values they declare.

- An expectation that cannot be parsed fails its case on every actual value. `/** @nudo:case "typo-throws" (1) => TypeError */` on a function that throws reported `✓ 1 passed` and exit code `0`. It now reports `[FAIL] boom case "typo-throws"` with `expected: <unparseable expectation — see nudo:directive-syntax>` and exit code `1`, next to the existing `nudo:directive-syntax` warning. An explicit `=> never` on a throwing function still passes. `@nudojs/parser` exports `isCaseExpectedParseFailure(abs)` for consumers that compare expectations themselves.
- An `async` function's case is judged on the awaited value: `/** @nudo:case "twice" (2) => 4 */` on `export async function adouble(n) { return n * 2; }` passes. It failed with `expected 4, actual promise<4>`. The witness line still shows `promise<4>`.
- The `--format standard` validator checks numeric index keys with the intended rule. For `x: { [k: number]: string }` the keys `"1"` and `"20"` are accepted (they were rejected with `expected number, got string`) and `"5d"`, `"01"`, `"-1"` and `"1.5"` are rejected (`"5d"` was accepted). For `{ [k: string]: number }` every string key is accepted, `"1"` and `"1d"` included.
- A destructuring parameter without a contract is published by its fields. `export function opt4({ a = 1, b }: { a?: number; b: string }): number` gives `opt4Input` with the keys `a` (optional) and `b` (required): `{ b: "s" }` and `{ a: 2, b: "s" }` are accepted, `{ _p0: { b: "s" } }` and `{ b: 1 }` are rejected. The zod and standard validators used to require a `_p0` key — a name that does not occur in a call — and to reject `{ b: "s" }`.

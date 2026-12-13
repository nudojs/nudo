---
"@nudojs/core": patch
---

`nudo check` no longer reports three false results: a crash on an `undefined` literal, a throw for `JSON.stringify` of symbols, and a throw for a collection constructor over an iterable value.

- `formatShape` always returns a string. `export function ret(): string { return (undefined as any) as string; }` prints `ret() => undefined` and `check --json` prints `"display": "undefined"`. The human report used to fail with `Cannot read properties of undefined (reading 'replace')` (exit code `1`), and `--json` omitted the `display` field.
- `JSON.stringify` over `symbol` values is not a throw: `JSON.stringify(xs)` with `xs: symbol[]` gives `string` with no issue. It was `string throws TypeError` with `nudo:entry-may-throw`. Only `bigint` throws: `xs: bigint[]` still reports `nudo:entry-may-throw`.
- Collection constructors accept iterable arguments. `new Set(a).size` with `a: string` gives `number`; it was `never` with a definite `TypeError`. `new Set(a)` and `new Set(a.values())` with `a: Set<number>`, and `new Map(a)` with `a: Map<string, number>`, no longer report `nudo:entry-may-throw TypeError`. Non-iterable arguments are still rejected: `new Set(123)` and `new Set({ a: 1 })` report `nudo:entry-may-throw`.

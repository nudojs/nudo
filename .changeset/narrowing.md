---
"@nudojs/core": patch
---

Guard narrowing now covers the common TypeScript spellings that previously degraded to no narrowing or to a false `nudo:entry-may-throw`.

- A `const` holding a guard condition can be used as the guard: `const ok = typeof x === "string"; if (ok) return x.toUpperCase()` narrows `x` to `string` (also `!`, `&&` / `||`, equality, `in`, `instanceof` and relational inits, and alias chains). A `let` alias, or an alias whose test subject is reassigned, stays unnarrowed.
- `typeof o === "object"` / `typeof o === "function"` on an `any` / `unknown` value narrows to the object universe (open object, plus `null`) / a function, so `"key" in o`, member reads and `Object.keys(o)` inside the truthy arm are no longer reported as may-throw. The `null` member is only removed by a separate `o !== null` fact: `if (typeof o === "object") return "key" in o` without it still reports.
- A discriminated union whose discriminant slots are literal types is narrowed by `x.kind === "a"`: the matching arm prunes the other variants, so reading the variant-specific field is exact (`number`, was `number | unknown`).
- `v ||= y` narrows the keep arm of `v` to its non-nullish part: `let v = s; v ||= "x"; return v.length` with `s: string | undefined` is no longer reported as may-throw and `return v` is `string`.
- A local `const s: T = init` enters the declared domain for `s` as `let` already did, so `const s: string = u` with `u: any` keeps `string` instead of collapsing to `any` / `unknown`.
- `x as any` widens the value instead of replacing a known domain: `(o as any).a` with `o: { a: number }` stays readable and is not a may-throw; a declared `any`, or an assertion from an unknown value, still reports member reads.
- The ternary and `&&` arm of an `in` or member `typeof` guard now uses the same narrowing as the `if` form, so `"a" in x ? x.a : 0` and `typeof x.m === "string" ? x.m.toUpperCase() : "n"` no longer report false errors or pollute the return type with `unknown`.

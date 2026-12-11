---
"@nudojs/core": patch
---

`Object.values` / `Object.entries` now project an object's index signature value domain instead of folding an empty or fixed-slot-only result, and a computed key write (`{ [k]: v }` and `o[k] = v`) records the written value domain in that index slot.

- `Object.values({ [k]: v })` is `v[]` and `Object.entries({ [k]: v })` is `[string, v][]` (partial) instead of `unknown[]` / `[string, unknown][]`; with a fixed enumerable slot (`{ fixed: "x", [k]: "b" }`) the element domain is the union (`"x" | "b"`), not the fixed slot alone.
- An object declared with an index signature (`let x: Record<string, number>`) reports `number[]` / `[string, number][]` partial instead of the exact empty tuple; any receiver carrying an index signature is never reported exact, since the key set is unbounded.
- Fixed enumerable slots still read through `[[Get]]` (getters evaluate exactly once) and already-exact objects (`Object.entries({ a: 1 })`) are unchanged.
- A read through an abstract computed key of a write-accumulated object now includes `undefined` (only the keys actually written are known to exist); declared index signatures (`Record<string, number>`) keep their value type. The accumulated domain is capped: beyond 8 distinct written value types it widens to `unknown` (sound, bounded object identity keys).
- Out of scope (unchanged): `Object.assign` does not copy the source index slot, algebraic object spread keeps only the `over` side's index when both sides have one, and a computed key write still records the key domain as `unknown`.

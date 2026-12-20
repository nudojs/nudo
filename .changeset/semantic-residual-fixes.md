---
"@nudojs/core": patch
---

Tighten two semantic residuals in array-index and iterator-annotation analysis:

- Array-index in-bounds proofs now require a provably integer index (`number().int()` / integer literal). Reading `xs[i]` with only a plain `number()` contract keeps the `undefined` arm for fractional values instead of claiming a precise element. Constant indexes (`xs[0]`, `xs[1]`) now use the same length lower-bound proof, so guards such as `if (xs.length > 0) return xs[0]` no longer add a spurious `undefined` (mutations after the guard still invalidate the proof).
- Annotation mapping for `Iterator<T>` / `AsyncIterator<T>` marks `@@iterator` optional (and `AsyncIterableIterator<T>` maps `@@asyncIterator` as required with sync `@@iterator` optional). Spreading or iterating those values keeps the element domain `T[]` but records the possible `TypeError` instead of silently claiming a guaranteed iterable.

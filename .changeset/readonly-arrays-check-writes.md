---
"@nudojs/core": minor
"@nudojs/service": minor
"nudojs": patch
---

Readonly arrays/tuples as contract metadata, dts `readonly` projection, and check write rejection (`nudo:readonly-write`).

- `array(...).readonly()` and `tuple(...).readonly()` are accepted at non-field positions (params, returns, nests inside array/tuple/union/fn) and lower to `readonly: true` on the Abs `arr` / `tuple` shape; `andC` requires both sides to agree; other constraints without a shape field still fail closed. A `shape({ xs: array(number()).readonly() })` field remains field-readonly (`NudoField.readonly`).
- dts emits `readonly T[]` / `readonly [...]` (the flag is preserved through contract param widening, projection-domain normalization and OOB stripping); guard/schema/standard keep ignoring `readonly`.
- check body evaluation collects writes, `delete`, index writes, `length` writes and mutating array methods (`push`/`pop`/`shift`/`unshift`/`splice`/`sort`/`reverse`/`fill`/`copyWithin`) on readonly targets (object fields and readonly arrays/tuples) and reports error `nudo:readonly-write` (added to `DIAG`, `CHECK_FACE_DIAG_CODES`, and the diagnostics glossary). Runtime semantics are unchanged — the write still executes, like TypeScript `readonly`.
- `$copy`, `writeInPlace`, `widenTupleToArr` and the semantic widen/normalize paths preserve the `readonly` flag; `IFACE_TABLE_VERSION` bumped to 13.

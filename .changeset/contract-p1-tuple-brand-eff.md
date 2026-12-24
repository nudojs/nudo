---
"@nudojs/core": minor
"@nudojs/service": patch
"@nudojs/guard": patch
"@nudojs/schema": patch
"@nudojs/standard": patch
---

- Core: add `tuple()`, `brand()`, and `eff()` contract builders plus additive `NudoConstraint` slots; lower them to the existing Abs tuple/brand/eff shapes, enforce them through sidecar/entry-Abs and literal call-site checks, support reverse projection, and keep predicate-channel handling sound for fixed tuples while failing closed for rest/holes/brand/eff.
- Service/guard/schema/standard: share tuple-hole normalization, fix dts tuple-hole and tuple-rest rendering, round-trip the new contract slots in the contract-surface codec (`IFACE_TABLE_VERSION` 6), and add cross-face conformance fixtures.

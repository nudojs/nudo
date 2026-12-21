---
"@nudojs/core": minor
"@nudojs/parser": patch
"@nudojs/service": patch
"@nudojs/guard": patch
"@nudojs/schema": patch
"@nudojs/standard": patch
---

- Core: add `record(key, value)` contract builder and the shape-field-only `.readonly()` modifier. `record` lowers primitive `string()`/`number()` keys to `obj.index` and finite string/number literal unions to ordinary shapes; invalid keys, key collisions, optional index values, readonly outside shape fields, and conflicting conjunctions fail closed. `shape()` preserves field `readonly`, `andC` merges shape + record (same key prim / conjoined values), and literal call-site, case-witness, and postcondition checks enforce index values while keeping `readonly` check-only metadata.
- Service/parser: expose `record` and `.readonly()` through sidecar/DSL injection, parser case-arg grammar and previews; round-trip `index`/`readonly` through the contract-surface codec (`IFACE_TABLE_VERSION` 7); emit `readonly` fields and index signatures in dts, splitting optional-slot + index objects into a valid intersection to avoid TS2411.
- Guard/schema/standard: add shared conformance fixtures covering `record`/index + `readonly` through contract lowering without changing runtime key-domain support (primitive string/number only).

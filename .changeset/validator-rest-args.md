---
"@nudojs/guard": patch
"@nudojs/schema": patch
"@nudojs/standard": patch
"@nudojs/service": patch
---

- Guard/schema/standard: support `restArgs` entry signatures. Rest argument containers are validated as arrays with per-element validation when the rest element domain is supported; unknown/non-declared `any` rest elements and malformed rest bindings (non-array binding, non-final rest, optional rest) remain explicit fail-closed diagnostics across all three faces, while `hof` signatures stay unsupported. Conformance and runtime fixtures cover `restArgs`, declared-`any` rest elements, and optional-plus-rest parameter tuples.
- Service: the shared semantic resolution continues to represent rest-argument entries as a collected-array rest container (`EntrySemantics` rest param Abs) consumed by the shared projection support analysis without forking per-renderer decisions.

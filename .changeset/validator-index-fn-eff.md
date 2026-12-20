---
"@nudojs/guard": patch
"@nudojs/schema": patch
"@nudojs/standard": patch
"@nudojs/service": patch
---

- Guard/schema/standard: support object index signatures when the index key is a primitive `string`/`number` shape, validating every own enumerable string key value (declared slots included; `fromWrite` does not weaken validation); support `fn` shapes as callable containers and `eff` shapes as Promise/generator containers (shared `__isGenerator` helper added to `PROJECTION_BRAND_HELPER`; inner element types are not validated). Unsupported index key shapes and effect kinds remain explicit fail-closed diagnostics across all three faces.
- Service: `normalizeProjectionAbs` now normalizes slots and index key/value on index-bearing objects while array-view objects remain unsupported.

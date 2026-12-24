---
"@nudojs/guard": minor
"@nudojs/schema": minor
"@nudojs/standard": minor
"nudojs": minor
---

Custom contract brands can resolve through a consumer-supplied predicate registry on validator projections.

- `GuardOptions` / `SchemaOptions` / `StandardOptions` gained `brandRegistry?: string` (a non-empty module specifier; an empty/whitespace specifier throws `TypeError`). The shared projection analysis accepts non-standard `brand(name, ...)` names when a registry is configured; otherwise they stay unsupported as before.
- Generated guard/schema/standard modules render `__isRegistryBrand(v, name)` and emit `import * as __nudoBrands from "<specifier>";` once, only when a non-standard brand is rendered (`guard` and `standard` stay zero-import otherwise). The runtime helper calls `__nudoBrands[name](v) === true` and fails closed on a missing export, a non-function, or a throwing predicate. Contract files still carry brand names only (no serialized JS); package contracts cannot self-register; API hashes are unchanged.
- CLI `nudo export --brand-registry <specifier>` forwards the registry for `guard` / `schema` / `standard`, echoes `brandRegistry` in `--json`, and rejects `dts` or empty specifiers as usage errors.
- Shared support exports: `PROJECTION_BRAND_REGISTRY_IMPORT`, `PROJECTION_REGISTRY_BRAND_HELPER`, `projectionBrandRegistryImport`, `ProjectionSupportOptions`.

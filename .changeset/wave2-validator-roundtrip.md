---
"@nudojs/service": patch
"nudojs": patch
---

Converge runtime validator projection policy (`guard`, `zod`, `standard`) and add an end-to-end roundtrip gate:

- **Single `validator-policy` seam**: extracted `validatorAbs` in `@nudojs/service/emit` (`validator-policy.ts`, re-exported via `projection-policy.ts`) to unify input and output widening rules across guard, zod, and Standard Schema generators.
- **Alignment and soundness fixes**: observation-derived homogeneous tuples now collapse recursively to arrays across nested objects/arrays/unions; `pred: pTrue` no longer blocks literal widening; declared return annotations carry `provenance: "declared"` so nested declared literals, declared empty tuples `[]`, and declared `bigint` literals are preserved; user-class brands project structurally instead of collapsing to `unknown`; `Map` / `Set` annotations validate collection identity and entries; and `object` vs `{}` validation distinguishes non-primitives from non-nullish values in both zod and both Standard Schema checker paths.
- **Experimental marker and roundtrip gate**: documented `guard` / `schema` / `standard` validator outputs as experimental and added `pnpm run validator:roundtrip` (`scripts/validator-roundtrip.ts`) with a ratchet baseline verifying that generated validators accept valid runtime values and reject invalid mutations. Known limits: nested `Map`/`Set` inside compound shapes currently check identity only, and declared parameter annotations yield to observed call-site evidence when call sites are present.

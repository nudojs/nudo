---
"@nudojs/core": minor
"@nudojs/service": minor
"nudojs": minor
---

- Core: add the additive Abs facet `ctorSig` (registered in `FACET_SPECS` as an `abs-ref`) and the export-root `klass(name, instance, ctor?, statics?)` class-value/constructor contract builder. Lowering produces a class-value `brand(name, statics, ctor: true)` with `facets.callable: false` and `facets.ctorSig` pointing to the constructor `fn` Abs (whose return is the instance `brand(name, instance)`); `$new` returns that instance brand and check enforces constructor/instance/static members (including rejecting calls without `new`). Nested `klass`, constructor return declarations/overloads, static `ref("This")`, inheritance, and class values in guard/schema/standard projections fail closed; plain `brand(ctor: true)` values are not treated as class contracts.
- Core/Service: `EffectiveContract.klass` carries class metadata; sidecar/package contract bindings resolve class roots and `Class.member` accessors, format/display class contracts, and include `klass` in the contract-surface cache codec (version `v12`).
- Service/CLI: `projectPackageContractDts` / `nudo export --format dts` emit `declare class` for `klass` exports (constructor params, instance fields/methods with implicit `This` return resolution, static members, `@deprecated` JSDoc) while plain object bags project recursively as object types without class guessing; package contract API model/hash/diff/health treat `klass` as a `class` export.

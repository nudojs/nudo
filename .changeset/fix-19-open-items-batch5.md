---
"@nudojs/service": patch
"nudojs": patch
---

The dts module surface follows re-export chains and takes an injectable loader.

- `@nudojs/service`: `dtsModuleSurface(source, filePath?, { loadModule })` accepts a module-text loader (default: read from disk), so a host such as the LSP can serve unsaved buffers. The imported module's resolved path (`resolveModuleFile`) becomes the next hop's `fromFile`, and the chain carries a visited set (`stablePathKey`) plus a 16-hop cap: a cycle or an over-deep chain yields "fact unknown" (`undefined`) instead of throwing or guessing.
- `@nudojs/service`: the surface exposes `declaredTypeParamsOf(name)` — local declaration (including namespace member paths) → export alias → named import → named re-export → `export *` (source order, never `default`; a same-named local declaration blocks a star re-export even when non-generic). A bare reference to an imported generic now reaches its declaring module through any number of re-export hops: `mod` imports `Box` from `mid`, which re-exports it from `deep` where `class Box<T>` lives — the annotation was published verbatim before (no arity fact at one hop) and now correctly falls back to the observed type with the `nudo:dropped-type-annotation` ledger.
- `@nudojs/service` / `nudojs`: `DtsModuleSurfaceOptions` is exported from `@nudojs/service/emit`; the `nudo export` comment reflects the chain instead of "one hop".
- LSP: no production path builds a module dts face today (only a test calls `generateDts`), so nothing was wired; the buffer-aware loader already exists in `agent-tools.ts` and can be passed as `loadModule` when a caller appears.

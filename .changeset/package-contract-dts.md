---
"@nudojs/service": minor
"nudojs": minor
---

- Service: add `loadPackageContractFileForProjection(path, { trusted? })` to load an explicit `*.nudo.js` / `*.nudo.mjs` contract file for one-way `.d.ts` projection (restricted runtime by default; `trusted: true` enables the existing trusted sidecar-JS fallback after restricted failure).
- Service: add `projectPackageContractDts(exports)` in `@nudojs/service/emit`: lower contract exports through shared `constraintToEntryAbs`/dts contract face and projector (`fn` params/return optional/rest/overloads/bind·ref/readonly/index/tuple/eff/brand fallback, value constraints, escape markers, default export). Object/class bags and non-constraint values fail closed as `nudo:contract-not-projectable`; invalid load/syntax/markers as `nudo:contract-load`; no declarations emitted on diagnostics.
- Service: zero-param contract `fn({}, T)` now projects as a real `()` signature instead of rest-args fallback.
- CLI: `nudo export --format dts <file.nudo.js|file.nudo.mjs>` projects package contract modules directly (local explicit file: restricted-first then trusted JS fallback), honors `--out` (`api.nudo.js` → `api.d.ts`), `--json`, and `--dts-gate`.

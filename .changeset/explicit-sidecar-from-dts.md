---
"@nudojs/core": patch
"@nudojs/harvester": patch
"nudojs": patch
---

- `nudo contract --from-dts` now supports `--json`: the top level is always a JSON array, with source files/inputs, draft path/source and diff, accept targets/sidecars, projectable/skipped counts, exports, and write/dry-run/force status (`requested`, `dryRun`, `changed`, `draftable`, `written`, `wouldWrite?`, `refused?`). Usage and path errors use the existing `pathErrors[]` envelope and stdout stays valid JSON on every error path.
- `--from-dts` now preserves `.optional()` for untyped optional and defaulted parameters, accepts `.d.mts`/`.d.cts` declarations and `.mts`/`.cts` sources (including directory scans), and resolves `.d.mts`/`.d.cts` declaration siblings for `.mjs`/`.cjs` runtime inputs. `.d.cts` declaration draft/sidecar paths strip the `.d` segment instead of producing `.d.cts.nudo.*` names.
- Route A default analysis is unchanged: TypeScript optional `?` still does not enter default analysis (`x?: T` is ignored; `nudo:arg-count` remains until an explicit sidecar contract is accepted). Drafts are reviewable `@nudo:draft` files and never enforce until accepted into the runtime sidecar.

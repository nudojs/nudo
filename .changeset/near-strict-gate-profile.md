---
"nudojs": minor
"@nudojs/service": minor
"@nudojs/core": minor
"@nudojs/migrate": patch
---

`near-strict` gate profile and near-strict `nudo init` baseline (P4.1).

- New `--profile near-strict` / `package.json#nudo.check.profile: "near-strict"`: L1 contract violations stay `error`; L2 `nudo:entry-may-throw` stays `error` for entries with an explicit contract (sidecar `fn(...)`, generated sidecar, `@nudo:contract`, or `@nudo:throws`) and is demoted to `warning` for unconstrained entries; `nudo:module-throw` stays `error`. `adoption` remains the explicit all-entries warning profile and `strict` remains the CLI default.
- `nudo init` now writes `"nudo": { "check": { "profile": "near-strict" } }` instead of the adoption baseline; existing valid configs (including `adoption`) are still preserved untouched.
- Profile typo warnings list `adoption | near-strict | strict`.
- Docs (`cli-reference`, `check`, `cli`, `config`, `quick-start`, `troubleshooting`, `migrating-js`, `export-ecosystem`, `cli-semantics`) updated in EN and zh-Hans.

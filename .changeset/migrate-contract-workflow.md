---
"@nudojs/migrate": minor
---

`nudo-migrate --contracts`: advisory contract draft/publish workflow integration.

- `plan` and `apply` accept `--contracts` and attach a `contracts` workflow (JSON envelope + human report): per-target `sidecar` / `draft` / `subpath` plus `draft` / `lint` / `emit` / `coverage` / `apiHash` commands, `.d.ts` preflight steps (`nudo contract --from-dts <file.d.ts> --write`) for sibling/output declarations, suggested `package.json#nudo.contracts` entries, and publish commands/notes.
- `apply --write --contracts` generates reviewable `*.nudo.draft.js` sidecars via the shared service draft API (never promoted to ambient `*.nudo.js` contracts, hand-edited drafts untouched).
- `migrate` never edits `package.json`; workflows remain valid for `apply <plan.json>` via `plan.options.contracts`.
- New exported helpers/types: `buildContractWorkflow`, `draftMigrationContracts`, `shellArg`, `MigrateContract*` types.

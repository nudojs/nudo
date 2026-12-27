# Release strategy — rebuilt ecosystem faces & compatibility

> Status: **living policy** (2026-12-16). Version numbers live in each `packages/*/package.json`; SemVer rules live in [`../versioning.md`](../versioning.md).

This note records how the post-rebuild ecosystem surfaces are versioned and what compatibility promises apply. It covers breaking API/CLI changes since the removal/rebuild of the old projection and migration implementations, the `nudo export` format matrix, and the standalone `migrate` status.

## Export format stability

`nudo export` is one CLI verb with four formats. `dts` stays on the stable `nudojs` 1.x line; the runtime validator projections are embedded in `@nudojs/service/emit/projection` (no separate packages) built on the shared semantic layer ([`projection-guard.md`](./projection-guard.md), [`projection-validators.md`](./projection-validators.md)).

| Surface | Package line | Status / compatibility |
|---|---|---|
| `--format dts` (default) | `nudojs` 1.x (with `@nudojs/service` 1.x) | **Stable.** TypeScript and JavaScript inputs use the same one-way Abs/contract dts projection (TS type annotations are not read; no tsc declaration authority or validity gate; no runtime `typescript` dependency). Output is a one-way projection of Abs; TS-only exports are not projected and are named in `unpublishedExports`. `.d.ts` shape and CLI flag changes follow [`../versioning.md`](../versioning.md). |
| `--format guard` | `@nudojs/service/emit/projection` (`nudojs` CLI) | **Experimental sub-surface.** `projectGuard` emits zero-import ESM runtime validators. |
| `--format schema` | `@nudojs/service/emit/projection` (`nudojs` CLI) | **Experimental sub-surface.** `projectSchema` emits a zod ESM module; the dialect is fixed to `zod` (`--dialect zod`), and the consumer supplies the `zod` runtime. |
| `--format standard` | `@nudojs/service/emit/projection` (`nudojs` CLI) | **Experimental sub-surface.** `projectStandard` emits zero-import Standard Schema v1 objects. |

Shared export contract:

- **Canonical cross-face index**: support subsets, fail-closed behavior, diagnostic codes, and the experimental-surface inventory live in [`projection-support-matrix.md`](./projection-support-matrix.md).
- **Experimental exception (`@nudojs/core/exec`)**: the cell-backed lexical-binding helpers `$cellNew`, `$cellGet`, `$cellSet`, `$cellPostUpdateAdd`, `$cellPostUpdateSub` (and `TranspileOptions.cellPrototype` / `RunTranspiledOptions.cellPrototype`, default on; opt-out via `cellPrototype:false` or `NUDO_CELL_PROTOTYPE=0`) are experimental. They are pinned in `public-api.snapshot.json` only to catch accidental drift and are **not** covered by the `./exec` freeze promise; emitted only when a source has cellizable bindings. Formal generator-fallback full CPS remains deferred.
- Formats are `dts | guard | schema | standard`; **`--format all` is not offered** (callers run one format per invocation).
- `--include-return on|off` applies only to `guard` / `schema` / `standard`; `--dialect zod` applies only to `schema`. Invalid combinations are usage errors (exit 1).
- `--out <dir>` writes `<stem>.d.ts` for `dts`, and a paired `<stem>.nudo.<format>.js` + sibling `<stem>.nudo.<format>.d.ts` for `guard` / `schema` / `standard` (`written` lists both, JS first); stdout prints only the generated runtime module without the module marker.
- Projection diagnostics fail closed: exit `1`, no artifact printed or written. There is no `--allow-unsupported` escape hatch.
- All formats resolve contracts and call-site evidence through the semantic layer; `@nudo:case` debug witnesses do not reach published artifacts, and no projection is read back into Abs.

## Breaking changes since removal / rebuild

- The old `schema-generator` / `standard-schema` / `projection-policy` paths and the old monolithic migrate implementation were removed; `--format all` was not restored.
- The rebuilt validator formats (`guard` / `schema` / `standard`) and their flags are additive CLI surface on `nudojs`; `dts` behavior remains the stable default.
- On 1.x packages, removing or renaming CLI formats/flags or changing defaults is **major** under [`../versioning.md`](../versioning.md); additive formats/flags/exports are minor. The validator projections remain an experimental sub-surface within `@nudojs/service` / `nudojs`.
- Changes to shipped public surfaces require a changeset; docs-only changes do not.

## Migrate status

`@nudojs/service/migrate` (library) and the `nudo-migrate` binary (shipped by `nudojs`) form the **optional migration tool** built on public parser/core/service APIs and Babel, with zero `@nudojs/core/internal` imports. It is **not** an adoption requirement and **not** a core CLI verb: `nudo` still exposes only `check` / `test` / `contract` / `export` / `health` / `init`; do not claim `nudo migrate` behavior or compatibility.

The v1 surface covers:

- `nudo-migrate plan <paths...>` — read-only scan/plan with a stable JSON envelope, `--out <plan.json>`, `--diff`, and conservative rejection of unsupported constructs.
- `nudo-migrate apply <paths...|plan.json>` — dry-run by default; transactional `--write` with marker + hashes, `.bak`/`.1.bak` backups, TOCTOU checks, `--out` mirroring, and a strict-JS product gate. After `--write`, verification is **on by default** and failure rolls back the whole batch (`--no-verify` is the explicit opt-out).
- `nudo-migrate verify <paths...>` — spawns the public `nudo` CLI: `nudo check <targets> --json`, optional per-target `nudo test <file> --json` (`--tests`), optional per-target `nudo export <file> --format dts --out <dir>` (`--dts <dir>`), and optional issue-code delta comparison against a pre-migration `nudo check --json` file (`--baseline <file>`). Project config is honored; a strict-config L2 annotation delta is reported with pointers to `nudo check --profile adoption` / `nudo init` rather than silently overriding config.

Migrate does no type inference/checking, never auto-accepts contracts, never deletes `.ts`/`.d.ts`, and never edits `package.json`. User guide: [`guides/migrating-from-typescript.md`](../../packages/website/docs/guides/migrating-from-typescript.md). See [`ecosystem-rebuild-roadmap.md`](./ecosystem-rebuild-roadmap.md) §4 for staged scope and intentional deferrals (no `nudo migrate` alias, retire/status).

## Version & compatibility policy

- Packages version independently; rules live in [`../versioning.md`](../versioning.md). Stable lines are SemVer 1.x; pre-1.0 packages (including `@nudojs/env` and `@nudojs/harvester`) may break in minor releases.
- **1.0 freeze gate (decided 2026-12-27)**: the embedded validator projections (`@nudojs/service/emit/projection`) and migration tool (`@nudojs/service/migrate` / `nudo-migrate`) remain experimental surfaces until there is at least one real external adoption plus `validator:roundtrip` / real-package CI gate evidence. Only then evaluate freezing their public API surface.
- Major releases are gated fail-closed (`scripts/gate-major.mjs` via `workflow_dispatch` `confirm_major`); do not bypass the human gate.
- Generated artifacts are views, not source of truth: compatibility guarantees apply to documented CLI/API output shapes and pinned fixtures, not to internal module layout.

## Changeset requirements

- Public API/CLI/output/behavior changes require a changeset under `.changeset/` naming affected packages and stating who breaks and how to migrate. Breaking entries are prefixed `**BREAKING**:`.
- Additive formats/flags/exports follow the package line policy (minor on 1.x; patch/minor on 0.x); fixes and soundness changes ship as patch with an explicit note when inferred results change.
- Do not hand-edit package versions; `changeset version` owns version and changelog updates.
- Docs updates for changed behavior land in the same PR as the changeset; docs-only changes need no changeset.

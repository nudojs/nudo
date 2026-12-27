---
slug: /guides/migrating-from-typescript
description: Using Nudo with TypeScript sources — annotations are stripped and analyzed as JavaScript; draft contracts with contract --from-dts, gate with check, export .d.ts for consumers.
---

# Migrating from TypeScript

**You'll leave with:** how Nudo treats `.ts` input, when to keep or drop `tsc`, and how to publish `.d.ts` declarations for consumers.

**Nudo analyzes JavaScript semantics.** `.ts` input is accepted directly: annotations are stripped at parse time and **do not enter analysis** (no entry/return domains, local/class-field widening, assertions, type predicates, optional `?`, or overload domains) — analysis behaves the same as the equivalent stripped `.js`. Type annotations are only read as type evidence on explicit paths: `nudo contract --from-dts` drafts (not enforced); `nudo export --format dts` does not read them. LSP navigation/refactoring is based on Babel AST and Abs/SemanticIndex without invoking the TypeScript compiler or using annotations as type semantics. Optional TS parameters (`x?: T`) are ignored by `check` (`nudo:arg-count` until covered); there is no analysis switch to enable TS annotation semantics. Express them only through an explicit reviewed sidecar generated with `contract --from-dts` (the draft keeps `.optional()`) and accepted into the runtime sidecar (`*.nudo.ts` beside TS, `*.nudo.js` beside JS). Adoption needs no migration step — it is ordinary `nudo check` / `nudo contract` usage. There is no `nudo migrate` command; an optional standalone `nudo-migrate` tool can mechanically retire `.ts` sources [below](#optional-nudo-migrate).

Nudo is a **JS + explicit-contracts ecosystem designed to progressively replace TypeScript on JS/contract-owned paths** — not a drop-in replacement for the TypeScript type ecosystem. Existing annotations are stripped and not semantically typechecked by Nudo, and TS type-level programming (conditional/mapped/`infer` APIs, declaration merging, project references, full assignability) is not reconstructed. Move a package's gate to `nudo check` once its JS/contract-owned surface is contract-covered; TS type-language-heavy packages remain `tsc`-owned until explicit contracts cover them. Dual gates are transitional coexistence, not an end-state claim.

Related: [Mental model](../getting-started/mental-model.md) · [Why Nudo](../why-nudo.md) · [Nudo vs TypeScript](./vs-typescript.md) · [Error faces](./error-faces.md) · [Migrating existing JS](./migrating-js.md)

## Decide first

| Situation | Recommendation |
|-----------|----------------|
| New or existing **`.js`** packages | **Adopt Nudo** and skip `tsc` entirely for JS/contract-owned paths |
| `.ts` / mixed package whose runtime is JS | Run **`nudo check`** on the sources (annotations stripped, not typechecked); keep `tsc` as the gate if you still need TypeScript type checking |
| Mixed monorepo, package-by-package | Adopt **per package**; scope `nudo.analysis` include/exclude so tsserver owns `.ts` while you keep both gates as **transitional coexistence** |
| Annotation-first `.ts` monorepo where the **type language is the product** | Stay `tsc`-owned (Nudo is not a `tsc` clone); revisit only where explicit contracts cover the API |
| npm consumers need `.d.ts` | `nudo export --format dts` — a one-way Abs/contract projection for both TS and JS inputs (TS annotations are not read; TS-only exports are named in `unpublishedExports`); never a second source of truth |

## What changes (and what does not)

| TypeScript habit | Nudo counterpart |
|------------------|------------------|
| Annotate params/returns in source | Observation: `nudo check` prints signatures (`any` until evidence/contracts) |
| `tsc --noEmit` in CI | `nudo check` in CI for JS/contract-owned paths (still prints signatures on success); keep `tsc` if the package still needs TypeScript type checking |
| `interface` / mapped types as obligations | Sidecar `*.nudo.js` builders (`fn`, `shape`, `number().gt(0)`) + optional `@nudo:contract` |
| Hover shows declared type | Hover / inlay show Abs facts (term / pred / conf) |
| `.d.ts` is the model | `.d.ts` is ecosystem output — a one-way Abs/contract projection for both TS and JS input; Abs is the model |
| Refactors change annotations | Refactors change **evidence** (call sites) and/or **contracts** |

**Work modes** (same checker):

1. **Logic first** — keep/implement JS → `contract --draft` → review → `*.nudo.js`
2. **Contracts first** — write the sidecar / `@nudo:contract` first → implement under that face

`nudo check` only validates. Declarations come from `nudo export --format dts`.

## Optional source-retirement tool (`nudo-migrate`) {#optional-nudo-migrate}

Retiring `.ts` files is optional. The `nudo-migrate` binary (shipped with `nudojs`, library at `@nudojs/service/migrate`) rewrites `.ts`/`.mts`/`.cts` into sibling `.js`/`.mjs`/`.cjs` targets (or mirrors them under `--out`) using the same public strip pass as `nudo check`. With a supported project toolchain (Babel config, or Vite/esbuild / tsup / SWC project signals), `.tsx` sources rewrite to sibling `.jsx` targets with JSX preserved and TypeScript syntax stripped; relative specifiers rewrite `.tsx` → `.jsx` and extensionless imports resolving to `.tsx` append `.jsx`. Existing `.jsx` inputs are already JavaScript/JSX and are skipped unchanged so mixed `.tsx` + `.jsx` projects migrate together. Without a supported toolchain, `.tsx`/`.jsx` are rejected with `migrate:unsupported-jsx` and zero writes. It is not a `nudo migrate` verb, not required for adoption, and performs no type inference or type checking. It never lowers JSX, never deletes `.ts`/`.d.ts` files, never edits `package.json`, and never accepts contracts automatically. Unsupported constructs (decorators, class `accessor`, runtime namespaces, `import = require`, `export =`, and `const enum` by default) are rejected rather than guessed at.

1. **Preflight declarations** (packages publishing types): export the Abs/contract `.d.ts` projection while the package surface is still covered; the projector treats `.ts` and `.js` input the same way (TS annotations are not read, so tsc's declaration emit is not an authority).

   ```bash
   npx nudojs export packages/tool/src/index.ts --format dts --out packages/tool/dist/types
   ```

2. **Optional contract drafts**: `npx nudojs contract --from-dts packages/tool/src/index.ts [--write] [--json]` emits a reviewable `@nudo:draft` (`*.nudo.draft.ts` beside the source); after review, promote it with `npx nudojs contract --accept <draft> --write` to the runtime sidecar (`*.nudo.ts` for TS modules, `*.nudo.js` for JS). `--json` reports draft path/source, accept targets/sidecars, projectable/skipped counts, and write/dry-run/force status with `pathErrors[]` on usage/path errors.

3. **Plan**: `nudo-migrate plan packages/tool/src --out plan.json` is read-only and emits a stable JSON envelope.

4. **Apply**: `nudo-migrate apply packages/tool/src` is a dry-run; add `--write` to write transactionally (use `--backup` / `--force` for target conflicts, `--out <dir>` to mirror). Post-write verification runs by default and rolls back the whole batch on failure; `--no-verify` skips it intentionally. Add `--tests`, `--dts <dir>`, and `--baseline <check.json>` for extra gates or pre/post issue-code deltas:

   ```bash
   nudo check packages/tool/src --json > pre-check.json
   nudo-migrate plan packages/tool/src --out plan.json
   nudo-migrate apply plan.json --write --baseline pre-check.json
   nudo-migrate verify packages/tool/src --json
   ```

5. **Verify standalone**: `nudo-migrate verify <paths...>` spawns public `nudo check`, optional per-target `nudo test` (`--tests`), and optional per-target `nudo export --format dts` (`--dts <dir>`). It admits `.tsx`/`.jsx` targets when the project has a supported toolchain (Babel / Vite / esbuild / tsup / SWC). Project config is honored; a strict-config L2 annotation delta is reported with pointers to `nudo check --profile adoption` / `nudo init`, never silently overriding config. Set `NUDO_BIN` if `nudo` is not on `PATH` or in project `node_modules/.bin`. In migration CI/agent runs, `nudo check <paths> --summary` (or `--json --summary`) keeps only affected-file issues/actions without the signature table; use full `--json` when signatures are needed.

6. **Retire by hand**: once verification is green, remove the `.ts` sources and update scripts/dependencies yourself.

### Contract draft & publish lap (`--contracts`)

Add `--contracts` to `plan` / `apply` to attach an advisory contract workflow to the JSON/human report: per-target sidecar/draft paths and `draft` / `lint` / `emit` / `coverage` / `api-hash` commands, `.d.ts` preflight commands (`nudo contract --from-dts <file.d.ts> --write`) for sibling/output declarations, and suggested `nudo.contracts` entries. `migrate` never edits `package.json` (copy the suggested manifest entries and `nudo.contractApiHashes` by hand after reviewing), and `apply --write --contracts` writes reviewable `*.nudo.draft.js` sidecars — never promoted to ambient `*.nudo.js` contracts.

```bash
nudo-migrate plan src --contracts --json
nudo-migrate apply src --write --contracts --json
```

The full loop is pinned by a package fixture: migrate a typed package with a class, optional option shape, default export, and `@nudo:case` witnesses; review the draft into a handwritten `*.nudo.js`; retire `.ts`/`.d.ts`; then `nudo check`, `nudo test`, `nudo contract --lint` / `--coverage --min-coverage 100` / `--health`, and `nudo export --format dts` must all pass with no TS annotations left in the JS.

## Adopting on a TypeScript package

1. **Observe** — run `npx nudojs check ./my-pkg/src`. Read signatures; unconstrained entries are **`any`**.
2. **Draft contracts from annotations** — `npx nudojs contract --from-dts ./my-pkg/src/index.ts` produces a reviewable `@nudo:draft` (`*.nudo.draft.ts`, not enforced until you promote it with `npx nudojs contract --accept <draft> --write` into the runtime sidecar — `*.nudo.ts` for TS modules, `*.nudo.js` for JS). Handwritten sidecars always win over drafts.
3. **Implement or refine** — add sidecars where obligations matter, or accept call-site evidence from tests via `--from test/`.
4. **Gate** — run `nudo check` for that package path in your workflow once its JS/contract-owned surface is covered. If the package's API is still TS type-level work, keep `tsc` as the gate alongside it during the transition.
5. **Publish declarations** — if other packages consume types:

   ```bash
   npx nudojs export packages/tool/src/index.ts --format dts --out packages/tool/dist/types
   ```

6. **IDE** — VS Code / Zed extension for hover, inlays, CodeLens.

If you still need `tsc` for type-level work, keep it as a separate gate; scope `nudo.analysis` so the two tools do not fight over the same files. See [Coexistence](./coexistence.md).

## Path B — “TS-shaped” logic you refuse to annotate forever

1. Turn off `// @ts-check` pressure once `nudo check` is in CI.
2. Replace JSDoc type theater with **sidecar contracts** only where you need obligations.
3. Mine call sites from tests (`--from test/`); **widen** drafts before accepting.
4. Export dts **for consumers**, not as the model you maintain.

## Keeping handwritten .d.ts (the escape hatch) {#keeping-handwritten-dts}

When a package's public surface is **type-level work** — React `props` gymnastics, conditional or mapped types as the API — Nudo does not require translating it during migration (see [capability bounds](./vs-typescript.md#capability-bounds-engine-non-goals)). The target is JS-native contract expressiveness and package-level `*.nudo.js`; TypeScript type-level programming is not reconstructed, so keep handwritten `.d.ts` for TS consumers and keep `tsc` as the gate until explicit contracts cover the needed surface. The supported migration-period dual-gate layout is narrow and verified:

**Handwritten `.d.ts` serves TS-ecosystem consumers; `nudo check` gates only the JS.**

| Question | Verified answer | Command |
|----------|-----------------|---------|
| Does `check` touch my declarations? | No — directory walks analyze `.js/.mjs/.ts` only; `types/*.d.ts` yields no diagnostics (fixture run listed `src/fixture.js` only, `OK`) | `npx nudojs check ./pkg` |
| What if I pass one directly? | Rejected, exit 1: `Not an analysis target (need .js/.mjs/.cjs/.ts/.mts/.cts, or .tsx/.jsx with a supported project toolchain; not sidecar/decl)` | `npx nudojs check types/foo.d.ts` |
| Will `export --out` clobber them? | No — a same-name file without the `// nudo-export-module:` marker is refused (exit 1 + `fix:` hint); nudo-generated files do regenerate in place | `npx nudojs export src/index.js --format dts --out types/` |
| Can declarations draft contracts? | Yes, drafts only: output is `@nudo:draft` (`*.nudo.draft.ts`), **never loaded for check**; obligations go live when you promote them with `npx nudojs contract --accept <draft> --write` into the runtime sidecar (`*.nudo.ts` for TS, `*.nudo.js` for JS) | `npx nudojs contract --from-dts types/foo.d.ts` (`--write` saves `foo.nudo.draft.ts` beside it; `--json` gives the machine payload) |

Placement rule: keep handwritten declarations in their own directory (`types/`) with `package.json` `"types"` / `exports.types` pointing at it, and aim `nudo export --out` at a **different**, generated-only directory (`dist/types`) — the overwrite guard then never has to fire.

The model Nudo checks against is still **Abs + contracts**; a handwritten `.d.ts` is ecosystem output, same tier as a generated one — never the source of truth.

## Review checklist (contracts)

1. **Params** — call-site shapes are evidence; widen when the public obligation is broader.
2. **Returns** — enforce the contract you want, not every historical result.
3. **Preds** — `number().gt(0)` participates in algebra; it is not a branded type.
4. **any vs unknown** — entry without constraints is **`any`**; **`unknown` means inference failed** (engine debt).
5. **Handwritten wins** — draft/emit never overwrite accepted `*.nudo.js`.

## Migration-period dual gates (transitional; possibly longer for `tsc`-owned packages)

| Rule | Why |
|------|-----|
| One CI job per tool when both run | Clear red/green per package |
| Never maintain the same API in both `interface` and sidecar | Drift |
| dts export is generated output | Abs + contracts are the model |
| Scope `nudo.analysis` include/exclude during migration | Avoid double diagnostics on `.ts` |
| Keep `tsc` as the gate for TS type-language-heavy packages | Nudo does not reconstruct TS type-level programming; contracts cover only the surface you write |
| Treat dual gates as transitional | Move JS/contract-owned paths to `nudo check` as coverage grows; not an end-state claim |

Details: [Coexistence](./coexistence.md).

## Next

- [Mental model](../getting-started/mental-model.md)
- [Error faces](./error-faces.md) — what you read after the gate
- [Nudo vs TypeScript](./vs-typescript.md) — gradual-replacement map
- [Quick Start](../getting-started/quick-start.md)
- [nudo check](./check.md) · [Contracts](./contract.md)

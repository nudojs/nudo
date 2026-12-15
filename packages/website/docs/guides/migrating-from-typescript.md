---
slug: /guides/migrating-from-typescript
description: Using Nudo with TypeScript sources — annotations are stripped and analyzed as JavaScript; draft contracts with contract --from-dts, gate with check, export .d.ts for consumers.
---

# Migrating from TypeScript

**You'll leave with:** how Nudo treats `.ts` input, when to keep or drop `tsc`, and how to publish `.d.ts` declarations for consumers.

**Nudo analyzes JavaScript semantics.** `.ts` input is accepted directly: annotations are stripped at parse time, the remaining code is analyzed as JavaScript, and annotations feed the `.d.ts` export face. There is no separate migration command — adoption is ordinary `nudo check` / `nudo contract` usage.

Related: [Mental model](../getting-started/mental-model.md) · [Why Nudo](../why-nudo.md) · [Nudo vs TypeScript](./vs-typescript.md) · [Error faces](./error-faces.md) · [Migrating existing JS](./migrating-js.md)

## Decide first

| Situation | Recommendation |
|-----------|----------------|
| New or existing **`.js`** packages | **Adopt Nudo** and skip `tsc` entirely |
| `.ts` / mixed package whose runtime is JS | Run **`nudo check`** on the sources; keep `tsc` only if you still need its type checking |
| Mixed monorepo, package-by-package | Adopt **per package**; scope `nudo.analysis` include/exclude so tsserver owns `.ts` while you keep both gates |
| Annotation-first `.ts` monorepo where the **type language is the product** | Stay on TypeScript (Nudo is not a `tsc` clone) |
| npm consumers need `.d.ts` | `nudo export --format dts` — the TypeScript compiler's own emit for `.ts` input, an observed projection for JS input; never a second source of truth |

## What changes (and what does not)

| TypeScript habit | Nudo counterpart |
|------------------|------------------|
| Annotate params/returns in source | Observation: `nudo check` prints signatures (`any` until evidence/contracts) |
| `tsc --noEmit` in CI | `nudo check` in CI (still prints signatures on success) |
| `interface` / mapped types as obligations | Sidecar `*.nudo.js` builders (`fn`, `shape`, `number().gt(0)`) + optional `@nudo:contract` |
| Hover shows declared type | Hover / inlay show Abs facts (term / pred / conf) |
| `.d.ts` is the model | `.d.ts` is ecosystem output — tsc's own emit for `.ts` input, an observed export otherwise; Abs is the model |
| Refactors change annotations | Refactors change **evidence** (call sites) and/or **contracts** |

**Work modes** (same checker):

1. **Logic first** — keep/implement JS → `contract --draft` → review → `*.nudo.js`
2. **Contracts first** — write the sidecar / `@nudo:contract` first → implement under that face

`nudo check` only validates. Declarations come from `nudo export --format dts`.

## Adopting on a TypeScript package

1. **Observe** — run `npx nudojs check ./my-pkg/src`. Read signatures; unconstrained entries are **`any`**.
2. **Draft contracts from annotations** — `npx nudojs contract --from-dts ./my-pkg/src/index.ts` produces a reviewable `@nudo:draft` (not enforced until you copy accepted exports into `*.nudo.js`). Handwritten `*.nudo.js` always wins over drafts.
3. **Implement or refine** — add sidecars where obligations matter, or accept call-site evidence from tests via `--from test/`.
4. **Gate** — run `nudo check` for that package path in your workflow.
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

When a package's public surface is **type-level work** — React `props` gymnastics, conditional or mapped types as the API — Nudo does not ask you to translate it (see [capability bounds](./vs-typescript.md#capability-bounds-engine-non-goals)). The supported coexistence is narrow and verified:

**Handwritten `.d.ts` serves TS-ecosystem consumers; `nudo check` gates only the JS.**

| Question | Verified answer | Command |
|----------|-----------------|---------|
| Does `check` touch my declarations? | No — directory walks analyze `.js/.mjs/.ts` only; `types/*.d.ts` yields no diagnostics (fixture run listed `src/fixture.js` only, `OK`) | `npx nudojs check ./pkg` |
| What if I pass one directly? | Rejected, exit 1: `Not an analysis target (need .js/.mjs/.ts, not sidecar/decl/JSX)` | `npx nudojs check types/foo.d.ts` |
| Will `export --out` clobber them? | No — a same-name file without the `// nudo-export-module:` marker is refused (exit 1 + `fix:` hint); nudo-generated files do regenerate in place | `npx nudojs export src/index.js --format dts --out types/` |
| Can declarations draft contracts? | Yes, drafts only: output is `@nudo:draft`, **never loaded for check**; obligations go live when you copy accepted exports into `*.nudo.js` | `npx nudojs contract --from-dts types/foo.d.ts` (`--write` saves `foo.nudo.draft.ts` beside it) |

Placement rule: keep handwritten declarations in their own directory (`types/`) with `package.json` `"types"` / `exports.types` pointing at it, and aim `nudo export --out` at a **different**, generated-only directory (`dist/types`) — the overwrite guard then never has to fire.

The model Nudo checks against is still **Abs + contracts**; a handwritten `.d.ts` is ecosystem output, same tier as a generated one — never the source of truth.

## Review checklist (contracts)

1. **Params** — call-site shapes are evidence; widen when the public obligation is broader.
2. **Returns** — enforce the contract you want, not every historical result.
3. **Preds** — `number().gt(0)` participates in algebra; it is not a branded type.
4. **any vs unknown** — entry without constraints is **`any`**; **`unknown` means inference failed** (engine debt).
5. **Handwritten wins** — draft/emit never overwrite accepted `*.nudo.js`.

## Coexistence (short-lived or permanent)

| Rule | Why |
|------|-----|
| One CI job per tool when both run | Clear red/green per package |
| Never maintain the same API in both `interface` and sidecar | Drift |
| dts export is generated output | Abs + contracts are the model |
| Scope `nudo.analysis` include/exclude when coexisting | Avoid double diagnostics on `.ts` |

Details: [Coexistence](./coexistence.md).

## Next

- [Mental model](../getting-started/mental-model.md)
- [Error faces](./error-faces.md) — what you read after the gate
- [Nudo vs TypeScript](./vs-typescript.md) — replace / not-replace map
- [Quick Start](../getting-started/quick-start.md)
- [nudo check](./check.md) · [Contracts](./contract.md)

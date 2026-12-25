---
description: "Index of the repository design notes — architecture truth sources (Abs, CLI semantics, evaluation, contract derivation, caches, limitations) behind the product pages."
---

# Design notes (repo)

Architecture truth lives in the repository, not on this site: [`docs/design/`](https://github.com/nudojs/nudo/tree/main/docs/design). The [Design Document](./design-doc.md) is the public narrative; when it and a truth source disagree, the truth source wins. This page is the index — every design doc is listed here so new ones cannot go missing.

**Product-facing summaries** live on the site: [Abs](../concepts/abs.md), [Language semantics](../concepts/semantics.md), [HOF relations](../concepts/hof-relations.md), [Limits](../concepts/limits.md), [CLI reference](../api/cli-reference.md).

## Truth sources

| Design note | Covers | Status |
|---|---|---|
| [`kernel-merge.md`](https://github.com/nudojs/nudo/blob/main/docs/design/kernel-merge.md) | The type system: `Abs = shape × term × pred × conf` as the single track (`@nudojs/core/src/algebra`) | Truth source |
| [`cli-semantics.md`](https://github.com/nudojs/nudo/blob/main/docs/design/cli-semantics.md) | CLI product face, L1/L2 gates, `any` vs `unknown`, `test` case reports, check JSON | Truth source |
| [`directive-scope.md`](https://github.com/nudojs/nudo/blob/main/docs/design/directive-scope.md) | Directive scoping: function-level directives bind the nearest AST Function; single-source extraction contract (parser) | Contract |
| [`evaluation.md`](https://github.com/nudojs/nudo/blob/main/docs/design/evaluation.md) | Single evaluation engine (transpile → exec), set semantics, fail-closed behavior | Landed |
| [`babel-transform-integration.md`](https://github.com/nudojs/nudo/blob/main/docs/design/babel-transform-integration.md) | Toolchain transform integration: nudo invokes the project Babel SDK with an implicit internal plugin, shares the raw AST for single-parse Babel transforms, guards config boundaries, and admits JSX/TSX targets only when configured | Current (Babel Phase 1) |
| [`refine-derivation.md`](https://github.com/nudojs/nudo/blob/main/docs/design/refine-derivation.md) | Three-tier effective contract: handwritten → generated → implicit; sidecar binding; drift codes | Landed |
| [`package-contract-protocol.md`](https://github.com/nudojs/nudo/blob/main/docs/design/package-contract-protocol.md) | Package-level contract protocol: `*.nudo.js` publication layout, `nudo.contracts` / `exports.nudo` resolution, restricted runtime, `.d.ts` interop | Spec (P0 decision; P2 implementation) |
| [`hof-relations.md`](https://github.com/nudojs/nudo/blob/main/docs/design/hof-relations.md) | HOF relations (`fnRels` / `entryShapes`) instead of a generic language | Implemented (P3 deferred) |
| [`persistent-cache.md`](https://github.com/nudojs/nudo/blob/main/docs/design/persistent-cache.md) | `.nudo/cache` disk layer + `~/.cache/nudo/deps` harvest; fail-open rules | Landed |
| [`cache-invalidation.md`](https://github.com/nudojs/nudo/blob/main/docs/design/cache-invalidation.md) | In-process session-cache invalidation contract | Contract + regression pins |
| [`lsp-client-gaps.md`](https://github.com/nudojs/nudo/blob/main/docs/design/lsp-client-gaps.md) | LSP client UI gaps — the tracked list behind [LSP clients](../guides/lsp-clients.md) | Current |
| [`limitations.md`](https://github.com/nudojs/nudo/blob/main/docs/design/limitations.md) | Limitations that still constrain decisions; unresolved items | Living |
| [`nan-finite-contracts.md`](https://github.com/nudojs/nudo/blob/main/docs/design/nan-finite-contracts.md) | NaN-aware contract vocabulary (`number().finite()`) and sound relation-complement accumulation for sequential guard clauses (issue #185) | Landed (2026-11-14) |
| [`generator-laziness.md`](https://github.com/nudojs/nudo/blob/main/docs/design/generator-laziness.md) | Generator bodies still run eagerly (Bug 212): why lazy generators are not implementable inside the current eager-snapshot model, the affected consumers, and the minimal transpile-side path to a sound over-approximation | Architecture debt (documented) |
| [`architecture-debt.md`](https://github.com/nudojs/nudo/blob/main/docs/design/architecture-debt.md) | The 10 items blocked at the evaluation-model / `Abs`-representation layer (eager generator bodies, missing throws channel on relation/apply results, union dispatch by member name, no overload slot on fn shapes) — why they need dedicated scheduling | Architecture debt (ledger) |
| [`store-passing-evaluation.md`](https://github.com/nudojs/nudo/blob/main/docs/design/store-passing-evaluation.md) | Fork-arm isolation via a store-passing / transactional-heap evaluation model: evaluation, model B Phase 0–3, and the 2026-12-25 store-passing kernel rewrite (per-scope EvalStore + default cell-backed lexical bindings) | Evaluation + 2026-12-25 rewrite (experimental branch) |
| [`heap-write-inventory.md`](https://github.com/nudojs/nudo/blob/main/docs/design/heap-write-inventory.md) | Phase 0/1 heap write-point inventory: barriers, registered side-table codecs, `noteHeapBorn` call sites, and residual audit gaps (report-only scanner `scripts/check-heap-write-points.mjs`) | Audit (2026-12-17) |
| [`semantic-decision-layer.md`](https://github.com/nudojs/nudo/blob/main/docs/design/semantic-decision-layer.md) | Projection semantic decision layer: Evidence precedence, single widen-site policy, shared tuple/optional/entry semantics decisions | Landed (dts + guard v1 entry semantics) |
| [`projection-guard.md`](https://github.com/nudojs/nudo/blob/main/docs/design/projection-guard.md) | Guard v1 projection: semantic `EntrySemantics` inputs, supported/unsupported matrix, fail-closed diagnostics, conformance fixtures, CLI follow-up | Landed (v1 library + CLI) |
| [`projection-validators.md`](https://github.com/nudojs/nudo/blob/main/docs/design/projection-validators.md) | Schema (zod) and standard reuse plan: shared traversal, diagnostics policy, and conformance fixtures after guard v1 | Landed (schema/zod + standard v1; CLI wired) |
| [`projection-support-matrix.md`](https://github.com/nudojs/nudo/blob/main/docs/design/projection-support-matrix.md) | Canonical cross-face index: supported subsets, fail-closed behavior, diagnostic codes, legacy `dts` authority channel, migrate boundaries, and experimental-surface policy (`$cell*`) | Current (2026-12-20) |
| [`ecosystem-rebuild-roadmap.md`](https://github.com/nudojs/nudo/blob/main/docs/design/ecosystem-rebuild-roadmap.md) | Rebuild roadmap for required ecosystem faces (guard / schema / standard / migrate) on top of the semantic layer | Landed (guard / schema / standard / migrate v1; migrate is optional standalone) |
| [`release-strategy.md`](https://github.com/nudojs/nudo/blob/main/docs/design/release-strategy.md) | Release strategy for rebuilt ecosystem faces: `dts` stable, `guard` / `schema` / `standard` experimental (0.x), optional standalone `migrate`; version compatibility and changeset rules | Current |

## Decision records

| ADR | Covers | Status |
|---|---|---|
| [`adr-0001-semantic-index-and-evidence.md`](https://github.com/nudojs/nudo/blob/main/docs/design/adr-0001-semantic-index-and-evidence.md) | Analysis-face consistency: one binding index (`SemanticIndex`) + typed evidence with fail-closed degradation (`Evidence<T>`); root-cause plan for the 34-bug audit (2026-11-14) | Accepted (stage 1 slice 4.2) |
| [`adr-0002-contract-first-package-ecosystem.md`](https://github.com/nudojs/nudo/blob/main/docs/design/adr-0002-contract-first-package-ecosystem.md) | Contract-first package ecosystem: `*.nudo.js` publication/resolution/restricted runtime, `.d.ts` one-way interop, contract expressiveness on the single Abs semantic layer | Accepted (2026-12-21; P0–P3 landed, P4 partial) |

## Process notes

| Note | Covers |
|---|---|
| [`plans/`](https://github.com/nudojs/nudo/tree/main/docs/design/plans) | [Consolidated open-tasks review](https://github.com/nudojs/nudo/blob/main/docs/design/plans/2026-12-24-open-tasks-reapproval.md) — pending re-approval; completed plan bodies are deleted (git history only) |
| [`docs/reports/`](https://github.com/nudojs/nudo/tree/main/docs/reports) | Committed migration ratchets (face matrix, validator roundtrip); OSS performance, env coverage, S1 baselines and other reports are generated locally and gitignored (`benchmark:oss` / `benchmark:s1` / `coverage:env`) |
| [`docs/examples/`](https://github.com/nudojs/nudo/blob/main/docs/examples/README.md) | The CI-pinned example matrix (`pnpm run verify:examples`) |

## How these notes are kept honest

- The docs site consumes them one-way: rendering rules and gates are described in [Contributing — Docs maintenance](../contributing.md#docs-maintenance).
- Each note carries a `Status` line; `landed` notes describe shipped behavior, `contract` notes describe invariants with tests.
- This index is gated: adding a file under `docs/design/` without listing it here fails `packages/website/tests/docs-coverage.test.ts`.

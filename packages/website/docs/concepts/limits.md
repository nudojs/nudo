---
slug: /concepts/limits
description: Limits, non-goals, and "not the right tool when…" — engine boundaries, call-site ceilings, evaluator gaps, and the TypeScript ecosystem boundary.
---

# Limits & non-goals

**Read this page first if you are deciding whether Nudo is the right tool.** It collects what Nudo does not claim, where inference intentionally degrades to `unknown` or `any`, and the cases where a different gate belongs on your package.

Boundaries are product discipline, not bugs. This page is the user-facing extract of design limits — full engineering notes live in the monorepo (`docs/design/limitations.md`). Comparison of gradual-replacement dimensions: [Nudo vs TypeScript](../guides/vs-typescript.md).

## Non-goals

1. **Not a TypeScript compiler or a drop-in replacement for the TS type ecosystem.** Nudo does not reimplement `tsc` project references, declaration merging, or full assignability, and does not reconstruct generic conditional/mapped/`infer`-style type-level programming. Route A strips and ignores TS annotations (see [TypeScript ecosystem boundary](#typescript-ecosystem-boundary)); packages whose product is the TS type language stay `tsc`-owned until explicit contracts cover them.
2. **No body-AST slot invention.** Obligations come from explicit contracts (`*.nudo.js` / `@nudo:contract`) or call-site facts — never from scanning the function body for “required fields” as check errors.
   - **`nudo:missing-slot` is observation, not obligation.** With `analysis.evalMissingSlot: "warning"` (default `"off"`), evaluation that actually hits a missing field on a known shape emits a **warning** — it never invents check errors; contracts still gate through `nudo:constraint-violated`.
3. **`@nudo:case` is debug only.** It feeds `nudo test` / LSP scenarios, not the contract product.
4. **`check` only validates.** TypeScript declarations (`.d.ts`) come from `nudo export`: the `.d.ts` is a one-way Abs/contract projection for both TypeScript and JavaScript input (TS annotations are not read; no `tsc` authority or validity gate).
5. **HOF promote ≠ check error.** Body-usage promotion of HOF relations is a **warning** (suggestion). Only explicit refine / relation contracts are L1 errors.
6. **No observation verb.** Signatures and cases print from `check` / IDE; there is no `nudo infer` product verb.
7. **No complete TypeScript coverage claim.** Explicit contracts and call-site evidence cover the surface you write or exercise; they are not equivalent to the TypeScript type system or full `@types` coverage. Unsupported or unprovable cases stay explicit/fail-closed (`unknown`, warnings, or unproven obligations).

## `any` vs `unknown`

Unconstrained entry params display as **`any`**; true **`unknown`** means inference failed (engine debt). Full contract (sources, operations, narrowing): [Abs — any vs unknown](./abs.md#any-vs-unknown).

## Call-site discovery ceiling

`--from` mines usage evidence. Honest boundaries:

| Category | Behavior |
|----------|----------|
| Runtime / native callbacks | No call records → `entry@` fallback |
| Functions never touched by tests | `entry@` (`any` params) — coverage gap, not inference failure |
| Nested functions | Not attributed from outer call records (correctness first) |
| Dual package entrypoints | browser/node records do not cross files. **Now signaled** — analyzing/checking one entry variant emits `nudo:dual-entry` (info; zero false-positives on single-entry packages). Its suggestion and `nudo init` (for a `browser` field or `exports` `browser` condition) point at per-entry `/// @nudo:env web` / `/// @nudo:env node` or project `nudo.env`. Still a ceiling, just no longer silent |
| Dynamic `require` / native | Literal / constant-folded specs resolve; computed specs stay honest `unknown`. Env may type the name; side effects need mocks |

## Evaluator gaps (summary)

Some constructs still degrade (with honest shapes, not false precision): JSX without a supported toolchain → `unknown` (with Babel / Vite-esbuild / SWC it is transformed to ordinary calls first); `import.meta` → `{ url: string }`; `import()` → `Promise` of an open module namespace; mixed `+` that cannot decide number vs concat → `number | string`. Prefer the modeled alternatives in [Language semantics](../concepts/semantics.md).

**Unsupported syntax degrades one declaration, not the module.** A construct the transpile/eval path does not model (`using` / `await using`, class `accessor`, decorators, merged `namespace` / `enum`) makes the containing declaration `unknown` and reports `nudo:unsupported-syntax` ([warning](../reference/diagnostics.md#nudo-unsupported-syntax)) — sibling declarations keep their full analysis and L2 throw checks. An exported degraded entry still fails L2 (`nudo:entry-may-throw`); opt a declaration out explicitly with `@nudo:skip => T`, `// @nudo:opaque => T`, or the sidecar markers `{ skip: true }` / `{ opaque: true }` ([Directives](../concepts/directives.md#escape-markers)).

**Dynamic calls inside forked branches degrade locally rather than leaking writes across arms.** When a forked branch invokes an untraceable callee (including direct `eval(...)`) and at least one enclosing outer mutable binding captured-and-written by an escaping writer is not safely snapshotted by the fork — or when callee write-set expansion exceeds its budget (64) — the enclosing declaration degrades locally to `unknown` with `nudo:unsupported-syntax` (`fork-dynamic-callee`, `fork-dynamic-callee:eval`, or `fork-callee-budget`) instead of silently producing wrong exact values. Explicit non-lexical boundary: in-place mutation of object or array containers passed through a parameter or `this`, and private closure state inside a non-enclosing factory function, are not covered by lexical capture analysis.

Env harvest coverage rates are **not** completeness promises.

**`/// @nudo:env <name>` loads named envs into both `check` and `test`.** Named envs (`es` / `web` / `node`) are injected into the symbolic path so `nudo check` prints the same signatures as `nudo test`. Functions that never touch env APIs are not collateral-degraded. When an env cannot be resolved (e.g. a path-based `@nudo:env ./missing.ts`), only the functions that actually reference free identifiers (env-provided globals) fail-closed to `unknown` — pure functions stay precise.

## Predicate implication (bounded)

`nudo check`’s L1 gate is Pred implication on Abs (`actual ⊭ expected`). The built-in prover is deliberately bounded — it covers the linear fragment and equality-class goals, not all of arithmetic:

| Fragment | Built-in |
|----------|----------|
| Linear forms (`+` / `-` / `*const`), cross-term interval synthesis | yes |
| Equality-class (`x = y`), `ne` tightened to strict bounds | yes |
| Conjunction targets; and/or commutative equality | yes |
| Nonlinear (`x * y`, powers) / quantifiers | **incomplete by design** — fail-closed |

When the built-in side cannot discharge a goal, the goal is simply not promoted. An optional escape hatch exists for embedders:

```js
import { setImplicationOracle, getImplicationOracle } from "@nudojs/core";

// ImplicationOracle = (phi, pred) => boolean | undefined
// true → lift the goal; false / undefined → stay fail-closed
setImplicationOracle((phi, pred) => mySolverImplies(phi, pred));
```

- **Off by default.** Nudo ships with no solver dependency; the built-in fragment is the product gate. The oracle is consulted only when the built-in side cannot prove a goal, and only a `true` answer lifts it.
- **Power feature, not the product face.** Outwardly Nudo is a JS engineering gate — not a theorem prover / SMT product. No proof certificates, no “verified” claims.
- **Fail-closed either way.** Without an oracle (or when it returns `false` / `undefined`), an unprovable goal stays unproven.

The algebra this gate sits on: [Abs](./abs.md). Why this is not a prover: [Competitive landscape](../guides/competitive-landscape.md).

## TypeScript ecosystem boundary

Nudo targets JavaScript directly and builds a **JS + explicit-contracts ecosystem designed to progressively replace TypeScript on JS/contract-owned paths** — not a drop-in replacement for the TypeScript type ecosystem, and not a reimplementation of `tsc` as a compiler. `*.nudo.js` contracts are the source of truth; `.d.ts` is a one-way, lossy interop projection for TS consumers.

**Route A adoption reality.** `.ts` input is accepted, but annotations are stripped at parse time and **ignored** by analysis: existing TS code is not semantically typechecked by Nudo (a `.ts` file behaves like the equivalent stripped `.js`). Optional parameters (`x?: T`), assertions, and annotation-derived entry/return domains do not enter the check — e.g. `x?: T` can report `nudo:arg-count` until an explicit sidecar expresses `.optional()`. Type annotations are only read as type evidence on explicit paths: `contract --from-dts` drafts (never enforced until accepted); `export --format dts` does not read them (TS/JS inputs share the Abs/contract projection). LSP navigation/refactoring is based on Babel AST and Abs/SemanticIndex without invoking the TypeScript compiler or using annotations as type semantics.

**Implemented contract-builder coverage** (do not treat these as wholly unsupported): optional/rest params and same-layout `overloads`; static-decidable structural macros/binders (`keySet`, `indexed`, `mapped`, finite `template`, static `when`); classes/`this` and single inheritance (`klass` + `extends`); tuple/readonly contract metadata with readonly write diagnostics; string prefix/suffix predicates.

**Residual boundaries** (tracked in `docs/design/limitations.md` §1.4 / §1.4.1 and `docs/design/plans/2026-12-24-open-tasks-reapproval.md`):

- **TS type-level programming is not equivalently modeled.** Generic conditional/mapped/`infer` composition, recursive type-level computation, declaration merging, project references, and bit-for-bit `tsc` assignability are not reconstructed. Contract macros are a bounded static subset (`template` finite expansion capped at 256; non-static `when` and unsupported key/index forms fail closed), and full regex is not modeled. Type-level-heavy packages stay `tsc`-owned until contracts cover the needed surface and can keep handwritten `.d.ts` for TS consumers: [Keeping handwritten `.d.ts`](../guides/migrating-from-typescript.md#keeping-handwritten-dts).
- **Class support is single inheritance.** Mixins and multiple inheritance are not modeled. Unsupported syntax (`using`, `accessor`, decorators, merged `namespace`/`enum`, etc.) degrades one declaration locally to `unknown` + `nudo:unsupported-syntax` warning; siblings keep analysis, and an exported degraded entry still fails L2 unless opted out.
- **The gate is Pred implication on Abs** (and some `leqAbs`), not bit-for-bit `tsc` assignability. There are no soundness or completeness claims.
- **`.d.ts` projection is lossy and one-way**; nothing reads a projection back into analysis. TypeScript and JavaScript inputs share the same Abs/contract projection (TS type annotations are not read; TS-only exports are named in `unpublishedExports`).
- **Dependency package contracts require explicit trust for full JS execution.** They default to a restricted declarative runtime subset; full trusted-JS sidecar execution requires consumer `nudo.packageContractTrust` (optionally pinned signatures), and packages cannot self-grant trust. Load/trust/signature mismatches fail closed as diagnostics rather than silently falling back to `.d.ts`/implementation observation.

### When Nudo is the gate vs when `tsc` remains the gate

| Path | Gate | Notes |
|---|---|---|
| JS / contract-owned paths with enumerated call sites and explicit contracts/evidence | `nudo check` | Can become the single gate once the package's public obligations are contract-covered. |
| TS type-language-heavy packages (conditional/mapped/`infer` APIs, declaration merging, project references) | `tsc --noEmit` | Stay `tsc`-owned until explicit contracts cover the needed surface; Nudo can run alongside on stripped-JS analysis. |
| Mixed repo during migration | Both, split by path ownership | **Transitional coexistence** (scope `nudo.analysis` include/exclude), not an end-state claim. |
| Outside Nudo's trusted pure-JS/light-TS scope | `tsc` (plus your existing tests) | Keep `tsc` there; Nudo is not a drop-in replacement. |

Comparison: [Nudo vs TypeScript](../guides/vs-typescript.md). Migration coexistence: [guide](../guides/coexistence.md).

## What is disciplined product behavior (do not “fix” as bugs)

- Success still prints `signatures` from `check` (not silent)
- L2 only gates **entry/export** may-throw, not every internal helper
- Drafts never auto-bind as contracts
- Projections never round-trip into analysis

## Next

- [Abs](./abs.md)
- [nudo check](../guides/check.md)
- [Diagnostics](../reference/diagnostics.md)
- [vs TypeScript](../guides/vs-typescript.md)

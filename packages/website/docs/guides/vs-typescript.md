---
slug: /guides/vs-typescript
description: Nudo vs TypeScript — where Nudo progressively replaces TS on JS/contract-owned paths, how declaration and inference differ, and the scope bounds of “replace.”
---

# Nudo vs TypeScript

Code understanding, robustness, and language continuity — how those needs divide between Nudo and TypeScript is what this page answers.

Related: [Migrate from TypeScript](./migrating-from-typescript.md) · [Why Nudo](../why-nudo.md) · [Error faces](./error-faces.md).

Nudo targets JavaScript directly and builds a **JS + explicit-contracts ecosystem designed to progressively replace TypeScript on JS/contract-owned paths** — not a drop-in replacement for the TypeScript type ecosystem, and not a reimplementation of the TypeScript compiler. The replacement scope is the JS/contract-owned side: plain `.js` (and TS sources stripped of annotations), explicit contracts as the source of truth, and `.d.ts` as a one-way interop projection. Nudo does **not** semantically typecheck existing TypeScript annotations and does not reconstruct TS type-level programming, declaration merging, project references, or full assignability.

Today the gate split is explicit: `nudo check` can be the single gate for JS/contract-owned paths, while packages whose product is the TS type language remain `tsc`-owned until explicit contracts cover their API. Dual gates are a supported **transitional coexistence** layout while you migrate — not a claim that every TS package can drop `tsc`. Nudo still accepts `.ts` input directly: annotations are stripped and ignored (plain JS semantics; annotations are only read as type evidence on explicit paths such as `contract --from-dts`; `export --format dts` does not read them; LSP navigation/refactoring is based on Babel AST and Abs/SemanticIndex without invoking the TypeScript compiler or using annotations as type semantics), so annotation-derived domains, assertions, and optional `?` parameters do not enter the check. The sections below compare dimensions and state current scope.

## Positioning

| | TypeScript | Nudo |
|---|---|---|
| **Primary surface** | `.ts` + type annotations | Plain `.js` (`.ts` is accepted — annotations are stripped and ignored; plain JS semantics) |
| **Type model** | Declared structural types | **Abs** (`shape × term × pred × conf`) — computable types |
| **Contracts** | `interface` / `type` language | `*.nudo.js` builders (`fn`, `shape`, `number().gt(0)`) + optional `@nudo:contract` |
| **Inference** | Annotations + local inference | **Executing** code on symbolic Abs (evaluator) |
| **Check / diagnostics** | `tsc --noEmit` | `nudo check` (`actual ⊭ expected` on Abs; signatures even on success) |
| **Gate ownership** | Remains the gate for TS type-language-heavy packages until contracts cover the API | Gate for JS/contract-owned paths; dual gates are transitional coexistence |
| **Ecosystem exit** | `.d.ts` is the model | `*.nudo.js` contract is the source of truth; `.d.ts` is a one-way interop projection (TS type-language-heavy packages keep `tsc` until their contracts cover the surface) |
| **TypeScript input** | — | `nudo check` accepts `.ts` as stripped JavaScript (annotations ignored, not semantically typechecked) |

The goal is not “TypeScript syntax on JavaScript.” The goal is: **JavaScript remains JavaScript**; obligations come from explicit contracts (L1) and the JS runtime export boundary (L2 entry throws); the engine reasons by evaluation, not by a second type language. That evaluation model does not reconstruct TypeScript’s type-level language — generic conditional/mapped/`infer` type programming, declaration merging, project references, and full assignability stay outside the model and keep their package on `tsc` until explicit contracts cover what the package actually needs.

### Relation to TypeScript design goals

Microsoft’s [TypeScript Design Goals](https://github.com/microsoft/TypeScript/wiki/TypeScript-Design-Goals) list two non-goals that sit on Nudo’s main axes:

> Apply a sound or "provably correct" type system. Instead, strike a balance between correctness and productivity.

> Add or rely on run-time type information in programs, or emit different code based on the results of the type system. Instead, encourage programming patterns that do not require run-time metadata.

The **throws** axis (L2 entry may-throw) and the **Pred** axis (constraint implication on Abs) are therefore outside TypeScript’s roadmap by design. Nudo targets that scope. Full map against Flow, Hegel, schema libraries, and refinement types: [Competitive landscape](./competitive-landscape.md).

| Goal | TypeScript | Nudo |
|---|---|---|
| Code understanding | Source annotations / IDE hover shows declared types | `check` signatures and per-variable derivations; call-site evidence |
| Check / diagnostics | `tsc --noEmit` | `nudo check` (signatures even on success) |
| Entry safety | `any.prop` does not error | Dangerous operations on entry `any` enter the throws domain; L2 can error |
| Violation shape | “Not assignable to type …” | [`actual` / `expected` / `fix:`](./error-faces.md) |

## Where the replacement happens

The replacement claim is scoped to **JS/contract-owned paths and developer experience**, not file extensions or the TypeScript type language:

| Dimension | TypeScript | Nudo |
|---|---|---|
| Annotation burden | Write logic and a type language in parallel | Logic stays JS; contracts optional and draftable via `contract --draft` |
| Observation grain | Declared type names | Per-variable runtime-adjacent values / shapes / constraints |
| Constraint expression | Structural types (`number`) | Computable Pred (`ms > 0`, returns `> 0`) |
| Semantic source | Annotations + local inference | Execution on Abs; call sites are evidence |
| Error shape | “Not assignable to type …” | `actual` / `expected` / `fix:` |
| Source of truth | Source annotations | `*.nudo.js` contracts; `.d.ts` is a one-way interop projection (TS type-language-heavy packages keep `tsc` until contracts cover the surface) |
| Edit-path cost | Whole-program structural residency (`tsserver`) | Per-file / dirty-set Abs evaluation; bounded memory |
| Agent loop cost | Prose diagnostics; full-project rounds | Structured `actions[]`; gate payloads measured below (harness-specific) |
| Adoption cost | — | `nudo check` on existing JS/TS; contracts via `contract --draft` / `--from-dts` |

Contracts can be **declared first** (sidecar / `@nudo:contract`) or **drafted from code** and then tightened by hand; the declaration surface adds numeric and shape constraints that `interface` cannot express. “Types first vs logic first” is not the divide between TypeScript and Nudo.

**What does not move to Nudo.** Existing TypeScript annotations are not semantically typechecked under Route A (optional parameters, assertions, and annotation-derived domains behave like the stripped `.js` equivalent, so e.g. `x?: T` can report `nudo:arg-count` until an explicit sidecar expresses `.optional()`). Type-level ecosystem features — generic conditional/mapped/`infer`-style programming, declaration merging, project references, full assignability — are not reconstructed. Some unsupported JS/TS syntax degrades locally to `unknown` with a `nudo:unsupported-syntax` warning, and `.d.ts` projection is lossy and one-way. Dependency package contracts default to a restricted declarative subset; full trusted-JS sidecar execution requires explicit consumer trust (`nudo.packageContractTrust`, optionally pinned signatures), and packages cannot self-grant trust.

## Performance, tokens, and memory

Full comparative suites are still incomplete. Direction is established by **architecture** and by the measurements already in-repo; treat numbers as scoped baselines to be widened, not as a closed benchmark or a universal speed/superiority claim.

### Where the cost structure differs

| Factor | TypeScript | Nudo |
|---|---|---|
| What is resident | Whole-`Program` structural typing — any cross-file shape can change any decision | Per-file Abs results + small bookkeeping; close a file, drop its analysis |
| Edit path | Language-service / program refresh | Dirty-set re-analysis; single-file `analyzeFile` / `checkSource` |
| What agents must read | Type-name prose (“Not assignable to type …”) | `actual` / `expected` / `actions[]` — fewer repair rounds |
| What authors must write | Annotations + type-level work | Optional contracts; no second language in source |

### Measurements already available

| Probe | Nudo | TypeScript | Notes |
|---|---|---|---|
| Single-file live edit | `analyzeFile` **0.19 ms**, `checkSource` **0.39 ms** median | `tsc.LS` on the order of **10 ms+** per probe in `benchmark/micro/bench-vs-tsc` (≈ **150×** in the micro harness) | Synthetic monorepo / micro workload; see [Performance](./performance.md) (S1 baseline is generated by `pnpm run benchmark:s1`) |
| Agent repair (node-semver historical bugs, ~2.4k LOC) | tokenTotal **569k** · rounds **45** · repair loops **16** · gate peak RSS **226 MB** | **993k** (**+75%**) · **63** · **21** · **289 MB** | Both finished 6/6; the gap is cost, not detect ceiling — [OSS-SEMVER report](https://github.com/nudojs/nudo/blob/main/benchmark/lsp-rounds/out/OSS-SEMVER.md) |
| Constraint-shaped gate payload | detects; pays tokens to **report** | often **silent green** (no tokens, bug ships) | `pnpm run agent-dx` — TS “cheap” tokens are silence |

### Boundaries of the claim

- Micro and S1 corpora are **synthetic**; OSS-SEMVER is one real package family. Absolute SLOs need broader suites.
- Peak RSS is **gate process** RSS during agent loops, not steady-state IDE residency.
- Memory advantage is **structural** (no whole-program forced residency) and shows up in LSP design ([bounded session model](../api/lsp.md)); long-running multi-GB `tsserver` heaps vs Nudo LSP under the same editor load are not yet a published matrix.
- These comparisons measure the cited tasks and harnesses only. They do not claim Nudo is faster or better for type-level-heavy work that stays in `tsc`’s domain, and the cost differences are not a completeness claim.

The Nudo-side performance story — budgets, truncation diagnostics, and the analysis cache — is covered in [Performance](./performance.md).

## Capability bounds (current gaps) {#capability-bounds-engine-non-goals}

These are current boundaries, not a claim of complete TypeScript type coverage. The direction is JS + explicit contracts, with contracts as the source of truth and `.d.ts` as a one-way interop projection — not reconstructing the TypeScript type language. Source-of-truth detail: `docs/design/limitations.md` §1.4 / §1.4.1 (open items: `docs/design/plans/2026-12-24-open-tasks-reapproval.md`).

**Implemented in the contract builder** (do not treat these as wholly unsupported):

- Optional/rest parameters and same-layout `overloads` (unique-hit dispatch; ambiguous cases fall back to the canonical union).
- Static-decidable structural macros/binders: `keySet`, `indexed`, `mapped`, finite `template` expansion, and static `when`.
- Classes and `this` via brands/fn/bind/ref, `klass` export roots, and single inheritance (`{ extends: Base }`).
- Tuple/readonly contract metadata (`tuple`, `array(...).readonly()`, field `.readonly()`), with check-time readonly write diagnostics.
- String prefix/suffix predicates (`string().startsWith(s)` / `.endsWith(s)`) within the static-decidable fragment.

**Residual boundaries:**

1. **Type-level programming is not reconstructed.** Generic conditional/mapped/`infer`-style type programming, recursive type-level computation, declaration merging, project references, and bit-for-bit `tsc` assignability are not modeled as a second type language. Nudo’s gate is Pred implication on Abs (and some `leqAbs` shapes). Type-level-heavy packages stay `tsc`-owned until explicit contracts cover the needed surface: [Keeping handwritten `.d.ts`](./migrating-from-typescript.md#keeping-handwritten-dts).
2. **Contract macros are a bounded static subset.** `template` expands only finite literal Cartesian products capped at 256; `when` rejects partial overlap/`any`/`unknown` as not statically decidable; non-primitive `indexed`/`record` keys and unsupported macro uses fail closed. Full regex and unbounded template-literal patterns are not modeled.
3. **Class support is single inheritance.** Mixins and multiple inheritance are not modeled; unsupported class syntax (decorators, `accessor`, etc.) degrades locally to `unknown` with `nudo:unsupported-syntax` rather than guessing.
4. **Local degradation is explicit.** Unsupported syntax degrades the containing declaration to `unknown` + warning; sibling declarations keep analysis, and an exported degraded entry still fails L2 unless opted out.
5. **`.d.ts` projection is lossy and one-way.** Nothing reads a projection back into analysis; TypeScript and JavaScript inputs share the same Abs/contract projection (TS annotations are not read; TS-only exports are named in `unpublishedExports`).
6. **Package contract trust is explicit.** Dependency package contracts run a restricted declarative subset by default; full trusted-JS sidecar execution requires consumer `nudo.packageContractTrust` (optionally pinned signatures), and a package cannot self-grant trust. Load/trust/signature failures fail closed.
7. **No soundness or completeness claim.** Nudo is not a formal verifier, does not promise complete `@types`/Node coverage, and there is no head-to-head “stricter type system” contest.

The direction is to replace TypeScript on the **JS/contracts side**; `.d.ts` is a one-way interop projection, not the source of truth. For JS/contract-owned paths, the gate is **`nudo check`**. For packages whose product is the TS type language, `tsc` remains the gate until explicit contracts cover them; dual gates are a transitional coexistence layout, not an end-state claim. Outside Nudo’s trusted pure-JS/light-TS scope, use `tsc`.

## What “gradual replacement” means here

Gradual replacement means moving a package’s **gate** to `nudo check` as its JS/contract-owned surface is covered by explicit contracts and evidence — not dropping the TypeScript type language everywhere on day one.

For a **package**, the checklist is:

| Capability | Nudo path |
|---|---|
| Open a normal `.js` file, get hover / inlay | LSP + `package.json#nudo.analysis.mode` (default `exports`; `all` / `directives` available) |
| Observation | `nudo check` signatures (no `infer` verb) |
| Check gate (JS/contract-owned paths) | `nudo check` — exit 1 on error-level diagnostics (L1 + non-ignored L2); attachable to any local or automated workflow |
| Explicit contracts | `*.nudo.js` + `@nudo:contract`; handwritten = L1 obligation |
| Generated facts | `nudo contract --emit` → `@generated` segments (drift records, not silent rewrites of obligations) |
| npm / editor types | `nudo export --format dts` — one-way projection only |
| **TypeScript input** | `nudo check` on `.ts` (annotations stripped, not semantically typechecked); `nudo contract --from-dts` drafts reviewable `*.nudo.draft.ts` files that accept into `*.nudo.ts` / `*.nudo.js` sidecars |
| Still `tsc`-owned | Packages whose API is TS type-level work stay on `tsc` until explicit contracts cover the needed surface; dual gates are transitional coexistence |
| Performance baseline | Repo `benchmark` + `benchmark:gate` — same case-set size; fail on exact regressions beyond 1-case jitter, rising unknown/error counts, per-case order worse than baseline, or average > 3.0× baseline |

What is **not** claimed: a drop-in replacement for the TypeScript type ecosystem or complete coverage of TypeScript types; one-click migration of a TS monorepo of any size; full structural typing as the primary model; a second IR; bit-for-bit `tsc` semantics.

## Side-by-side example

**TypeScript (declared):**

```ts
export function needsPositive(x: number): number {
  return x > 0 ? x : 0;
}
needsPositive(-1); // allowed by tsc
```

**Nudo (contract + diagnostics):**

```javascript
/// @nudo:import { positive } from "./shapes.nudo.js"

/**
 * @nudo:contract x positive
 */
export function needsPositive(x) {
  return x > 0 ? x : 0;
}

needsPositive(-1);
// nudo check → nudo:constraint-violated
//   actual:   -1  #exact
//   expected: x > 0
```

TypeScript encodes intent in the signature. Nudo encodes the same obligation as a **computable** constraint and reports the violating call site. Both are valid; only the latter avoids a type language. More shapes: [Error faces](./error-faces.md); ten runnable scenarios with pinned outputs: [Error catalog](./errors-vs-typescript.md).

## Adopting package by package

In a monorepo, adopt **package by package**:

```bash
npx nudojs check packages/tool/src
npx nudojs contract --from-dts packages/tool/src/index.ts
npx nudojs export packages/tool/src/index.ts --format dts --out packages/tool/dist/types
```

Scope Nudo to the JS/contract-owned paths it can cover and keep `tsc` on the rest — see [Coexistence](./coexistence.md). The gate for Nudo-owned files is **one gate: `nudo check`**; TS type-language-heavy packages remain `tsc`-owned until explicit contracts cover them, and running both during migration is transitional coexistence rather than a permanent end state.

## Related

- **[Why Nudo](../why-nudo.md)** — needs and answers
- **[Mental model](../getting-started/mental-model.md)** — Observation
- **[Error faces](./error-faces.md)** — `actual` / `expected` / `fix:`
- **[Concept layers](../concepts/layers.md)** — Observation / Contracts / Abs
- **[nudo check](./check.md)** — diagnostic codes and contract tiers
- **[Language semantics](../concepts/semantics.md)** — what is precise, what degrades to `unknown`
- **[Limits & non-goals](../concepts/limits.md)** — when `tsc` remains the gate
- **[Quick start](../getting-started/quick-start.md)**

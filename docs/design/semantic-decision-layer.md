# Semantic Decision Layer

> **Status**: implemented for dts projection; reusable by future projection faces.
> **Owner module**: `packages/service/src/emit/semantic/` (public re-export from `@nudojs/service/emit`).
> **Non-goal discipline**: Abs remains the sole type representation. No universal IR, no reading projections back into Abs.

## Problem

Projection faces must answer the same semantic questions before rendering:

- Which evidence wins for a public param / return slot (declared contract vs observed join vs degraded)?
- Which widen policy applies at this site (call-site observation, parameter, return, module value, contract param)?
- When does a tuple collapse to an array? When is a slot optional? When does declared `any` publish as `any`?

These decisions were duplicated across `dts-signature.ts`, `dts-widen.ts`, `abs-widen.ts`, `dts-type.ts`, and the export CLI's `dts-face.ts`. They live now in one layer.

## Inputs and invariants

- **Input type**: `Abs` (the only type representation) plus, for entry precedence, core `Evidence<Abs>` from `@nudojs/core/internal`.
- `Evidence<Abs>` is an **ephemeral decision wrapper** (`declared` / `observed` / `degraded`) — it is never stored on `Abs`, cached, or serialized into a product.
- All projections are **one-way**: decisions read Abs / evidence and produce Abs or TS text; nothing reads a projection back.
- Rules are extracted without behavior change. Existing dts output is the oracle.
- Import layering (acyclic):
  - `semantic/decisions.ts` — leaf, imports only `@nudojs/core`. Consumable by `dts-type.ts` without closing the `dts-type ← dts-context ← dts-widen` cycle.
  - `semantic/evidence.ts` — imports `@nudojs/core` + `@nudojs/core/internal` (`Evidence`). Defines `DtsContractFace` / `ContractParam` (re-exported by `dts-signature.ts` for compatibility).
  - `semantic/widen.ts` — imports `abs-widen.ts`, `dts-widen.ts`, and core `widenObservationAbs`. Dispatches only; no widen rules live here.
  - `semantic/index.ts` — public surface.

## Entry evidence precedence

`resolveEntryAbs(input)` / `resolveEntryEvidence(sources)` call core `resolvePublicType` with `declaredOf` / `observedOf` / `degradedOf`:

```
declared contract  >  declared annotation  >  joined observed (calls/cases)  >  degraded (unknownInference)
```

- Observed Abs values are joined in order. If `joinAbs` throws, the **first observed value** wins — the exact legacy fallback of `paramTypeFromAbs` / `returnAbsOf`.
- `resolveEntryAbs` returns `{ evidence, provenance, abs }`, so callers keep provenance explicit.
- `<T>` `combinedAbs` remains an exclusive observation source when present (it is not joined with cases), matching the previous `returnAbsOf` behavior.

### Renderer-facing route decision

`chooseEntryRoute({ hasContract, hasAnnotation, hasObserved, observedNoInfo, hasRelation })` returns `contract | annotation | observed | hof | degraded` and encodes the legacy route order:

```
contract > annotation/default > observed (if informative) > hof relation > observed/degraded fallback
```

`observedNoInfo` corresponds to the existing text check `isNoInfoType(...)` (`unknown` / `any`), which lets a HOF relation win when observation is uninformative.

Two existing route variations are intentionally preserved and not flattened into `chooseEntryRoute`:

- `contractOnlySignature` (skipped / no-case) chooses `contract > hof > default annotation > unknown` (no observed arity).
- `dtsFaceEntry` chooses reviewed contract return (`effectiveContractReturnFace`) or contract-seed evaluation before building a `DtsContractFace`; that review lives in `nudojs/export/contract-face.ts` (out of this layer's scope).

`contractFaceOf(params, returnAbs, returnDisplay)` builds the declared contract face; `contractParamsSupersedeHof` encodes the gate "non-empty contract param face suppresses the top-level HOF generic signature".

## Widen policy

Single entry: `widenForSite(abs, site, opts?)`. No rule changes; each site dispatches to the existing canonical implementation:

| Site | Canonical implementation | Used at |
|---|---|---|
| `observation` | core `widenObservationAbs` | future faces / call-point observation strip |
| `param` | `widenParamAbs` | `paramTypeFromAbs`, class fields, HOF-uncovered module slots |
| `contractParam` | `widenParamAbs` | contract parameter slots and optional union text |
| `return` | `widenReturnAbs(abs, deep)` | observed/declared dts return slots (`deep = returnWiden === "observed"`) |
| `contractReturn` | `widenTopLevelAbs` | handwritten contract return text |
| `element` | `widenTopLevelAbs` | future joined-element uses (leaf modules still call `abs-widen` directly; see cycle note) |
| `module` | `widenModuleValueAbs` | module value declarations / fn-value namespace members |
| `hofParam` / `hofReturn` | identity (no widen) | HOF relation params/returns publish raw, preserving current behavior |
| `raw` | identity | explicit legacy raw fallback (`contractOnlySignature` combined return) |

Cycle note: `semantic/widen.ts → dts-widen.ts → dts-context.ts → dts-type.ts`. Therefore `dts-type.ts` consumes leaf `semantic/decisions.ts` and `abs-widen.ts`, and does not import `semantic/widen.ts`.

## Tuple / optional / provenance helpers

Pure helpers in `semantic/decisions.ts`:

- `isWidenableLiteralAbs` — scalar literal → primitive base widen predicate (`abs-widen.ts`).
- `isCollapsibleTuple(t, sameType)` — homogeneous tuple → `T[]` predicate (`dts-widen.ts`; comparator supplied by caller because dts compares rendered TS text).
- `isEmptyTupleShape` — empty tuple → `any[]` collapse (`widenReturnAbs` / `widenModuleValueAbs`).
- `isOptionalParamSlot` — optionality precedence: rest never optional; pattern follows default; contract-covered = contract optional ∪ default; uncovered = default ∪ observed min arity.
- `dropUndefinedArmAbs` / `optionalContractParamRenderAbs` — optional contract slot drops the literal `undefined` arm.
- `isDeclaredAnyAbs` / `publishesDeclaredAnyAbs` — declared `any` publishes as `any`; type-variable `any` and nudo-unconstrained `any` project as `unknown` (ABS-03). `dts-type.ts` re-exports `isDeclaredAnyAbs` for compatibility.
- `optionalSlotPrototypeCollision` — optional slot colliding with `Object.prototype` gains `Function` union (`dts-type.ts`).

## What is wired now

- `packages/service/src/emit/semantic/{index,evidence,widen,decisions}.ts` — new layer.
- `packages/service/src/emit/dts-signature.ts`:
  - `paramTypeFromAbs`, `returnAbsOf` → `resolveEntryAbs`;
  - `computeMainSignature` param route → `chooseEntryRoute`; return selection/widen → `resolveEntryAbs` + `chooseEntryRoute` + `widenForSite("return")`;
  - `contractReturnTSType`, `contractParamType`, optional union text, contract-only signature → `widenForSite` sites;
  - optionality → `isOptionalParamSlot`; optional contract slot → `optionalContractParamRenderAbs`;
  - `computeHofSignature` param/return renders → `widenForSite("hofParam"/"hofReturn")`;
  - `DtsContractFace` / `ContractParam` moved to `semantic/evidence.ts` (re-exported; API compatible).
- `packages/service/src/emit/dts-function-emit.ts`: contract-params-vs-HOF gate → `contractParamsSupersedeHof`.
- `packages/service/src/emit/dts-module-assembly.ts`: module value / fn-value / class-field widens → `widenForSite("module"/"param")`.
- `packages/service/src/emit/dts-type.ts`: declared-any publication and optional prototype collision → `semantic/decisions.ts`; re-exports `isDeclaredAnyAbs`.
- `packages/service/src/emit/dts-widen.ts`: tuple collapse / empty tuple predicates → `semantic/decisions.ts`.
- `packages/service/src/emit/abs-widen.ts`: literal widen predicate → `semantic/decisions.ts`.
- `packages/nudojs/src/commands/export/dts-face.ts`: contract face assembly → `contractFaceOf` (CLI semantics unchanged).
- `packages/service/src/emit/index.ts`: deliberate re-export of the semantic API (types included).

## Residual duplicated decisions (next steps)

- `dts-widen.ts` still owns widen mechanics and its local provenance helpers (`isDeclaredProvenance`, `inheritProvenance`, `isSyntheticOobAbs`); only external policy entry is unified.
- `dts-type.ts` continues to call `abs-widen.ts` directly for generator facet / joined element top-level widen due to the existing `dts-context → dts-type` cycle; unifying it needs either a leaf widen renderer key or inverting that cycle.
- `dts-signature.ts` still has contract-only param route ordering (`contract > hof > default > unknown`) expressed inline rather than by `chooseEntryRoute`.
- `nudojs/export/contract-face.ts` still decides contract-return review / seed fallback; only `DtsContractFace` construction moved behind `contractFaceOf`.
- Core side remains canonical for `effectiveContract`, check assign widening (checkAssign), `widenObservationAbs`, and `widen-observation.ts` point-constraint policy; check/guard/schema/standard/migrate faces have not been migrated yet.

## Future faces (check / guard / schema / standard / migrate)

Those faces should call this layer instead of re-deciding:
- observed vs contract precedence → `resolveEntryAbs` / `chooseEntryRoute`;
- site-specific widening → `widenForSite` (including `observation` for call-point strips);
- tuple/optional semantics → `isCollapsibleTuple`, `isEmptyTupleShape`, `isOptionalParamSlot`, `optionalContractParamRenderAbs`, `optionalSlotPrototypeCollision`.

No guard/schema/standard/migrate implementation is restored or added here; the layer is the shared decision substrate only.

## Explicit non-goals

- No universal IR: Abs remains the single type representation; no new Abs shape/slot.
- No reading `.d.ts` / guard / schema / product output back into Abs.
- No change to CLI / dts output; no change to `packages/core/**`.
- No new renderer: rendering stays in `dts-ir.ts` / `dts-type.ts`; this layer only decides Abs / site / precedence.

# Semantic Decision Layer

> **Status**: implemented for core contract decisions + dts projection + guard / schema / standard v1 entry semantics (check/scan callers migrated; all three projection faces consume the same entry layer and shared Main-entry decision plan). Migrate v1 lives in `@nudojs/service/migrate` (`nudo-migrate` binary via `nudojs`) outside the projection faces.
> **Owner modules**:
> - core leaves: `packages/core/src/algebra/contract/entry-evidence.ts`, `packages/core/src/algebra/contract/decision.ts`
> - projection decision layer: `packages/service/src/emit/semantic/` (public re-export from `@nudojs/service/emit`)
>   - `entry-plan.ts` — shared Main-entry plan (arity, observed evidence, contract × HOF conjunction, param route/optional/widen, return resolution); consumed by both `dts-signature.ts::computeMainSignature` and `entry-semantics.ts::mainEntrySemantics`
>   - `decisions.ts` — pure projection predicates, contract publication decision (`contractPublicationKind`, `contract*PublishedAbs`), widen provenance/OOB, projection-domain helpers
>   - `param-slots.ts`, `entry-semantics.ts`, `projection-domain.ts` — shared declaration slot / entry / runtime-domain decisions consumed by guard / schema / standard (dts re-exports the moved slot helpers)
> - renderers: `packages/service/src/emit/projection/guard/`, `packages/service/src/emit/projection/schema/`, `packages/service/src/emit/projection/standard/` (see [projection-guard.md](./projection-guard.md), [projection-validators.md](./projection-validators.md))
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
  - core `contract/entry-evidence.ts` — leaf Evidence precedence (`resolveEntryAbs` / `resolveEntryEvidence`) used by service and available to core consumers; imports only `abs.ts`, `objects.ts`, `diagnostics/{evidence,diag-codes}.ts`.
  - core `contract/decision.ts` — leaf contract enforcement / binding / returnDisplay / drift decisions used by check / scan / contract-face.
  - `semantic/decisions.ts` — leaf, imports only `@nudojs/core`; owns pure projection decisions plus widen provenance/OOB helpers.
  - `semantic/widen-leaf.ts` — leaf top-level literal widen (`widenTopLevelAbs` / `widenLiteralToPrimAbs`) importable by `dts-type.ts` without closing the `dts-context → dts-type` cycle.
  - `semantic/widen-rules.ts` — canonical dts widen mechanics (`widenParamAbs` / `widenReturnAbs` / `widenModuleValueAbs`), depending on `dts-context` and leaf decisions.
  - `semantic/widen.ts` — site dispatch (`widenForSite`) over `semantic/widen-rules.ts`, `semantic/widen-leaf.ts`, and core `widenObservationAbs`.
  - `semantic/evidence.ts` — re-exports core entry-evidence + service route helpers / `DtsContractFace` / `ContractParam`.
  - `semantic/contract-entry.ts` — contract return review, seed fallback, and dts contract-face assembly; consumed by CLI export wiring.
  - `semantic/index.ts` — public service surface. `abs-widen.ts` / `dts-widen.ts` remain pure compatibility re-export shims.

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

Two route variations are intentionally preserved; they now have explicit semantic helpers instead of inline ternaries:

- `chooseContractOnlyParamRoute` — `contract > hof > default > unknown` (no observed arity).
- `chooseContractOnlyReturnRoute` — `contract > observed > unknown`.

`resolveDtsContractFace` in `semantic/contract-entry.ts` owns contract-return review, seed fallback and `DtsContractFace` assembly; `nudojs/export/dts-face.ts` is thin wiring around it.

`contractFaceOf(params, returnAbs, returnDisplay)` builds the declared contract face; `contractParamsSupersedeHof` encodes the gate "non-empty contract param face suppresses the top-level HOF generic signature".

## Widen policy

Single entry: `widenForSite(abs, site, opts?)`. No rule changes; each site dispatches to the existing canonical implementation:

| Site | Canonical implementation | Used at |
|---|---|---|
| `observation` | core `widenObservationAbs` | call-point observation strip / future faces |
| `param` | `semantic/widen-rules.ts::widenParamAbs` | `paramTypeFromAbs`, class fields, HOF-uncovered module slots |
| `contractParam` | `semantic/widen-rules.ts::widenParamAbs` | contract parameter slots and optional union text |
| `return` | `semantic/widen-rules.ts::widenReturnAbs(abs, deep)` | observed/declared dts return slots (`deep = returnWiden === "observed"`) |
| `contractReturn` | `semantic/widen-leaf.ts::widenTopLevelAbs` | handwritten contract return text |
| `element` | `semantic/widen-leaf.ts::widenTopLevelAbs` | dts generator facets / joined element domains (`dts-type.ts`) |
| `module` | `semantic/widen-rules.ts::widenModuleValueAbs` | module value declarations / fn-value namespace members |
| `hofParam` / `hofReturn` | identity (no widen) | HOF relation params/returns publish raw, preserving current behavior |
| `raw` | identity | explicit legacy raw fallback (`contractOnlySignature` combined return) |

Import note: `semantic/widen.ts → semantic/widen-rules.ts → dts-context.ts → dts-type.ts → semantic/{decisions,widen-leaf}.ts` is acyclic. `dts-type.ts` imports only leaf `semantic/widen-leaf.ts` / `semantic/decisions.ts`; `abs-widen.ts` and `dts-widen.ts` are compatibility re-export shims with no implementation.

## Tuple / optional / provenance helpers

Pure helpers in `semantic/decisions.ts`:

- `isWidenableLiteralAbs` — scalar literal → primitive base widen predicate (`abs-widen.ts`).
- `isCollapsibleTuple(t, sameType)` — homogeneous tuple → `T[]` predicate (`dts-widen.ts`; comparator supplied by caller because dts compares rendered TS text).
- `isEmptyTupleShape` — empty tuple → `any[]` collapse (`widenReturnAbs` / `widenModuleValueAbs`).
- `isOptionalParamSlot` — optionality precedence: rest never optional; pattern follows default; contract-covered = contract optional ∪ default; uncovered = default ∪ observed min arity.
- `dropUndefinedArmAbs` / `optionalContractParamRenderAbs` — optional contract slot drops the literal `undefined` arm.
- `isDeclaredAnyAbs` / `publishesDeclaredAnyAbs` — declared `any` publishes as `any`; type-variable `any` and nudo-unconstrained `any` project as `unknown` (ABS-03). `dts-type.ts` re-exports `isDeclaredAnyAbs` for compatibility.
- `optionalSlotPrototypeCollision` — optional slot colliding with `Object.prototype` gains `Function` union (`dts-type.ts`).
- widen provenance helpers — `isDeclaredProvenance`, `inheritProvenance`, `isDeclaredLiteral`, `isSyntheticOobAbs`, `stripSyntheticOobArms` live in `semantic/decisions.ts` and are consumed by `semantic/widen-rules.ts`.
- literal / contract publication helpers — `predicateLiteralValues` (shared with dts `predLiteralSet`), `isContractAnyAbs` / `contractAnyPublishedAbs`, `contractLiteralPublishedAbs` (contract literal predicate / nullish publication as Abs domain).
- HOF conjunction — `unifyHofWithContract` moved from `dts-signature.ts` to `semantic/decisions.ts` (dts re-exports for compatibility; guard entry semantics uses the same binding).
- runtime-domain normalization — `isNoInfoAbs`, `absAllowsUndefined`, `optionalSlotValueAbs`, `restParamBindingAbs` in `semantic/decisions.ts`; `normalizeProjectionAbs` in `semantic/projection-domain.ts` (contract literal context, non-declared any → unknown, optional object slot explicit `undefined`).
- entry semantics — `semantic/entry-semantics.ts`: `resolveEntrySemantics` / `resolveEntrySemanticsForContract` produce `EntrySemantics` (params/return runtime Abs, optional/rest, route, `returnDisplay`, `signatureKind`) from the same route/widen/contract decisions dts uses; `semantic/param-slots.ts` owns the declaration-param table + contract slot locator (`declaredParams`, `lookupContractSlot`, `contractParamMap`, default evidence), re-exported by `dts-signature.ts` without behavior change.

Core `contract/decision.ts` also centralizes non-renderer decisions: `isEnforcedContract` / `enforcedContractParams` / `enforcedReturnConstraint`, `contractParamBindings` / `locateContractParamSlot` / `enforcedContractOptionalIndexes`, `resolveReturnContractDisplay`, and drift helpers (`driftEntryAbs` / `sameContractDomain` / `contractDomainMatchesPersisted`).

## What is wired now

- Core `contract/entry-evidence.ts` — generic `Evidence<Abs>` precedence; exported via `@nudojs/core/internal`, re-exported by service `semantic/evidence.ts`.
- Core `contract/decision.ts` — wired into `check/check.ts`, `check/check-case-scan.ts`, `check/check-contract-drift.ts`, `scan/scan-injected-domain.ts`, `scan/scan-literal-calls.ts`, `contract/contract-face.ts`.
- `packages/service/src/emit/semantic/`:
  - `entry-plan.ts` — `planMainEntry` / `buildHofConjunction`: shared Main-entry decisions (declared vs observed arity, domain-evidence cases, contract × HOF conjunction, param route/optional/widen, return resolution/widen); dts renders TS text from the plan, entry semantics renders runtime Abs domains from the same plan;
  - `decisions.ts` — projection predicates + widen provenance/OOB + literal/contract publication (`contractPublicationKind` branch shared by dts text and runtime Abs) + projection-domain helpers;
  - `param-slots.ts` — declaration param table / contract slot binding / default-value lookup (dts re-exports);
  - `projection-domain.ts` — `normalizeProjectionAbs` runtime validator domain (guard / schema / standard);
  - `entry-semantics.ts` — `EntrySemantics` entry resolution for guard / schema / standard (main path consumes `planMainEntry`; contract-only path shares `buildHofConjunction`);
  - `widen-leaf.ts` / `widen-rules.ts` / `widen.ts` — canonical dts widen implementation + single site dispatch;
  - `evidence.ts` — core evidence re-export + service route/contract-face decisions;
  - `contract-entry.ts` — contract-return review, seed fallback, `resolveDtsContractFace` / `shouldSeedDtsContractReturn`.
- `packages/service/src/emit/projection/guard/` — guard v1 independent projection consumes `resolveEntrySemantics` / `resolveEntrySemanticsForContract` and `normalizeProjectionAbs`; renderer only maps normalized shapes to JS checks and emits fail-closed diagnostics for the unsupported subset.
- `packages/service/src/emit/projection/schema/` and `packages/service/src/emit/projection/standard/` — schema (zod) and standard v1 consume the same `EntrySemantics` / `normalizeProjectionAbs` and shared guard support analysis/traversal; renderers only emit zod syntax / Standard Schema v1 checkers.
- `dts-signature.ts`: `computeMainSignature` consumes `planMainEntry` (`buildHofConjunction`, arity/route/optional/widen/return decisions) and renders only TS text; `contractOnlySignature` shares `buildHofConjunction` and `contractPublicationKind`; contract-only param/return routes use `chooseContractOnly*Route`; widen sites use `widenForSite`; slot helpers and `predLiteralSet` / `unifyHofWithContract` are re-exported from semantic modules (no behavior change).
- `dts-type.ts`: imports leaf `semantic/widen-leaf.ts` / `semantic/decisions.ts`; no direct `abs-widen` import.
- `dts-function-emit.ts` / `dts-module-assembly.ts`: `contractParamsSupersedeHof`; module/param widen through `widenForSite`.
- `abs-widen.ts` / `dts-widen.ts`: pure compatibility re-export shims.
- `packages/nudojs/src/commands/export/dts-face.ts` / `contract-face.ts`: thin wiring around `semantic/contract-entry.ts` and compatibility re-exports; no inline contract-return/seed precedence.
- `packages/service/src/emit/index.ts`: deliberate re-export of the semantic API.

## Residual decisions (intentionally separate, not duplication)

- `check/check-assign.ts::widenForAssign` is assignment-domain normalization (all tuples → array with joined element, same-prim sum → prim) and is intentionally distinct from dts projection widen.
- `widenObservationAbs` / `isPointConstraint` in core remain the canonical call-point observation policy; contract write (`contract-emitter`) and draft (`widenDraftConstraint`) intentionally preserve literal fidelity / lower-bound policies.
- `generalize.ts` deliberately uses both handwritten and generated contracts for derivation; check/scan enforcement gates use `isEnforcedContract` (handwritten only).
- `check.ts` skip-branch display-only contract-param map remains display construction (not enforcement position mapping).
- `scan-injected-domain.ts` has only exact `paramNames` available and keeps its warning-level `contractLoad` severity; `contract-face.ts` stays exact-name-only (no formals).
- Core check does not consume `resolveEntryAbs` for public-entry routing because it has no contract+observed public-entry resolver today; wiring it would be a new behavior decision, not a refactor.
- Guard / schema / standard faces are implemented in `@nudojs/service/emit/projection`; each renders only the shared semantic `EntrySemantics` domain. Migrate v1 lives in `@nudojs/service/migrate` (`nudo-migrate` binary via `nudojs`) outside the projection faces. `check` assign widen remains its own canonical policy.

## Projection faces (guard / schema / standard) and standalone migrate

Those projection faces call these layers instead of re-deciding:
- observed vs contract precedence → core `contract/entry-evidence.ts` (`resolveEntryAbs`) and service `chooseEntryRoute` / `chooseContractOnly*Route` where rendering route matters;
- contract enforcement / conflict / param-position decisions → core `contract/decision.ts` + service `resolveDtsContractFace`;
- entry runtime semantics (params/return/optional/rest/returnDisplay) → `resolveEntrySemantics` / `resolveEntrySemanticsForContract` + `normalizeProjectionAbs`;
- dts site-specific widening → `widenForSite`; call-point observation → core `widenObservationAbs`;
- tuple/optional/nullish semantics → `isCollapsibleTuple`, `isEmptyTupleShape`, `isOptionalParamSlot`, `optionalContractParamRenderAbs`, `optionalSlotValueAbs`, `dropUndefinedArmAbs`.

Guard v1 (`projection-guard.md`), schema (zod), and standard (`projection-validators.md`) are implemented consumers of the same entry layer in `@nudojs/service/emit/projection`; the restored `validator:roundtrip` gate verifies generated guard / zod / standard artifacts against real runtime values. Migrate v1 (`@nudojs/service/migrate`, `nudo-migrate`) is standalone and does not consume projection entry semantics. The layer remains the shared decision substrate only.

## Explicit non-goals

- No universal IR: Abs remains the single type representation; no new Abs shape/slot.
- No reading `.d.ts` / guard / schema / product output back into Abs.
- No output / CLI behavior change in this convergence; core changes are internal decision helpers only.
- No new renderer: rendering stays in `dts-ir.ts` / `dts-type.ts`; this layer only decides Abs / site / precedence.

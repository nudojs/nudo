# @nudojs/core — Public API Freeze Inventory

> **Status:** freeze inventory for the next major cut — what the package
> exposes, and what counts as **public** vs **internal**. The package version
> lives in [`package.json`](./package.json) and bumps are changeset-driven at
> release; this file tracks the surface, not the version number.
>
> **This major cut (breaking reduction):** the dead public engine symbols that
> earlier releases kept for compatibility (`phi` stack, `$while` / `$forIter` /
> `$asyncReturn` / `$staticInit` / `$thisGet` / `$thisSet`, HOF promotion
> helpers `createHofCollectCtx` / `promoteParamShape` / `tryPromote*` /
> `HofCollectCtx` / `AstEnv.hofCollect`, dead relation helpers `alphaOf` /
> `betaOf`, `generalizeAll`) are removed.
> `$staticInvoke` also leaves the public surface — it was exported from `.` and
> `./exec` before this cut and is now engine-internal, still implemented for
> the `check-may-throw` class bridge.
>
> **Earlier breaking reduction:** engine machinery (leak / call-budget / hash /
> derivation / inlay / template / language / scan extras / may-throw ·
> member-diag collectors) no longer ships on `.` or `./exec`. Hosts that need
> it import **`@nudojs/core/internal`**. Product faces (`check` / `test` /
> `contract` / `export` / `health` and §2 rows) are unchanged.
>
> Machine-readable twin: [`public-api.snapshot.json`](./public-api.snapshot.json) ·
> regression pin: [`src/__tests__/public-api-freeze.test.ts`](./src/__tests__/public-api-freeze.test.ts)
>
> Style reference: [`packages/lsp/PUBLIC_API.md`](../lsp/PUBLIC_API.md).

## 1. npm package surface

| Surface | Value | Stability |
|---------|-------|-----------|
| Package name | `@nudojs/core` | **public** |
| `exports["."]` | types `./dist/index.d.ts`, default `./dist/index.js` | **public** |
| `exports["./exec"]` | types `./dist/exec.d.ts`, default `./dist/exec.js` — evaluator transpile + `$op` runtime | **public** |
| `exports["./internal"]` | types `./dist/internal.d.ts`, default `./dist/internal.js` — engine machinery for monorepo hosts | **internal** (minor may break) |
| `files` | `["dist"]` — no `src/*` published | **public** |
| Engines | Node `>=22` | **public** |
| Internal `src/*` deep paths | monorepo / test surface only; not an npm contract | **not public** |

Published subpaths are only `.`, `./exec`, and `./internal`.

> **Monorepo path-mapping footnote:** when a `tsconfig` maps `@nudojs/core` to
> `src`, it must also map `@nudojs/core/internal` → `packages/core/src/internal.ts`.
> Mapping only `.` while letting `./internal` resolve to `dist` loads **two**
> copies of engine machinery (e.g. may-throw collectors) and silently drops
> soft may-throw effects.

## 2. Entry points (stable product face)

Consumers (service / cli / lsp / vite-plugin) depend on these. Removing or
changing the signature of any row below is **major**.

### 2.1 Type system core (`.`)

| Symbol | Kind | Role | Stability |
|--------|------|------|-----------|
| `Abs`, `Shape`, `Term`, `Pred`, `Phi`, `Confidence`, `ObjShape`, `Slot`, `LiteralValue`, `LitValueResult` | type | Abs = shape × term × pred × conf; `LiteralValue` 含 bigint | **public** |
| `abs`, `unknown`, `never`, `num`, `str`, `bool`, `any`, `anyAbs`, `anyVar` | value | Abs constructors / faces | **public** |
| `lit`, `v`, `app`, `fn`, `fnOf`, `obj`, `array`, `union`, `makeSum`, `shape` | value | term / shape builders | **public** |
| `numLit`, `strLit`, `boolLit`, `bigintLit`, `litValue`, `isExactLit` | value | literal Abs; `litValue` → `LitValueResult` tagged (`{ok:true,value}\|{ok:false}`) | **public** |
| `leqAbs`, `joinAbs`, `joinValues`, `confJoin` | value | assignability / join | **public** |
| `formatAbs`, `formatShape`, `formatConstraint`, `formatCheckReport` | value | extensional rendering (one-way) | **public** |
| `absToString`, `absToConstraint` | value | one-way projections | **public** |
| `checkSource`, `CheckJson`, `CheckReport`, `serializeCheckJson`, `serializeCheckJsonMulti` | value/type | `nudo check` gate | **public** |
| `CheckOptions` (`checkSource` 4th parameter) | type | check options; `from?: readonly AbsCallRecord[]` = **cross-file** call-site evidence (CLI `--from`) fed into the `nudo:contract-drift` judgment (optional field — no new export) | **public** |
| `generalizeFromAst` | value | symbolic α generalization; `TypeParam.bounds` = optional simple bounds per formal (ABS-14 PR2 additive, write-only) | **public** |
| `parseSource`, `resetParseSourceCache`, `getParseSourceCacheSize` | value | Babel parse + memo | **public** |
| `Environment`, `createEnvironment` | value/type | env host surface | **public** |
| `MockHelper`, `stub`, `spy`, `mock` | value/type | test mock helpers | **public** |
| `stripTypes` | value | AST TS-stripping helper | **public** |
| `StripOptions` | type | `stripTypes` options: diagnostic report flags, relative-specifier / type-only re-export hooks, `exportAssignment`, merged-enum flags | **public** |
| `ConstraintBuilder`, `number`, `string`, `boolean`, `litC()` (sidecar key `lit()`), `andC()` (sidecar key `and()`), `shape()`, `union()`, `overloads()`, `tuple()`, `brand()`, `eff()`, `record()`, `keySet()`, `indexed()`, `mapped()`, `template()`, `when()`, `klass()`, `bind()`/`ref()`/`rel()` (contract-internal binders — ABS-01), … | value/type | `@nudo:contract` builder grammar (structural conjunction: shape∧shape / array∧array / union∧union / fn∧fn — ABS-11; P1 shapes: tuple / brand / eff / record index / readonly field; function optional/rest and overload sets; structural macros expanding to ordinary IR; `TEMPLATE_EXPANSION_CAP = 256`; `klass(name, instance, ctor?, statics?, { extends: Base })` is an export-root class contract: lowers to a class-value brand plus the approved `ctorSig` Abs facet (constructor params; constructed instance = `brand(name, instance)`); instance methods may use implicit `ref("This")`, static `ref("This")` is rejected; single inheritance via `{ extends: Base }` (P2.14) merges base instance/static members at load with `leqAbs` override validation, inherits the base constructor when `ctor` is omitted, and makes dts emit `declare class D extends B`; mixins/multiple inheritance are rejected; class instances/methods also remain expressible via `brand` + `shape` + `fn` + `bind`/`ref`) | **public** |
| `NudoConstraint`, `NudoKlassConstraint`, `klassEffectiveInstanceConstraint`, `klassEffectiveInstanceFields`, `klassEffectiveStatics`, `klassInstanceBrandConstraint`, `klassMemberConstraintOf`, `klassThisBinders`, `instantiateConstraint`, `checkArg`, `checkCall`, `BinderTable`, `collectBinders`, `collectUnboundRefs`, `resolveRefChain` | value/type | contract checking + class-contract helpers (binder scope = one constraint tree; unbound refs fail closed) | **public** |
| `buildUnknownExplanations`, `formatUnknownExplanations`, `AnalysisExplanation`, `UnknownReason` | value/type | unknown / any origin explanation (observation-only side channel — ABS-02) | **public** |
| `contractTierOf`, `effectiveContract`, `EffectiveContract`, `EffectiveContractOpts`, `ContractTierInfo`, `PackageContractLookup`, `PackageContractResolver` | value/type | contract tiers + host package-contract resolver capability (`loadModule.packageContract`; P2 dependency `*.nudo.js` bindings, positional params); `RefineResolveOpts.allowNodeModulesImports` is the explicit trusted-package option (default false) | **public** |
| `refineAbsForRelTrue`, `extractRefinesFromSource` | value | refinement gate | **public** |
| `listFnDirectiveScopes`, `findFnDirectiveScope`, `fnDirectiveCommentLines`, `FnDirectiveScope` | value/type | G2 directive scope binding (nearest AST Function, incl. nested / class method) | **public** |
| `extractFileEnvNames`, `extractMockModuleRecords`, `extractNudoImportRecords`, `scanCaseTags`, `scanContractSegments`, `scanThrowsDecl`, `scanBudgetDecl`, `parseEnvPayload`, `parseMockModulePayload`, `parseNudoImportPayload`, `CaseTag`, `MockModuleRecord`, `NudoImportRecord` | value/type | single-source `@nudo:` directive grammar (see `docs/design/directive-scope.md`) | **public** |
| `runTranspiled`, `callTranspiledExport`, `callTranspiledExportFull`, `callTranspiledExportApply`, `TranspiledCallResult`, `AbsApplyResult`, `makeAbsApplyResult`, `isAbsApplyResult` | value/type | evaluator execution (analyze mode); `callTranspiledExportApply` is the only apply-wrap of `callTranspiledExportFull` (throws channel, H1); construct AbsApplyResult only via `makeAbsApplyResult` (brand) | **public** |
| `withEvalRuntimeBudget`, `withEvalCancelSignal`, `isEvalRuntimeAbort`, `getEvalRuntimeBudgetStats`, `EvalRuntimeBudget`, `EvalCancelSignalLike`, `EvalRuntimeAbortError`, `EvalRuntimeBudgetStats`, `EvalRuntimeAbortKind`, `EvalRuntimeAbortRecord`, `EvalRuntimeAbortDetails` | value/type | per-scope runtime budget / cooperative cancellation (`maxSteps`/`maxWrites`/`maxAllocations`/`maxHeapBytes`/`maxWallMs` + AbortSignal-like signal); also `RunTranspiledOptions.runtimeBudget` / `cancelSignal` and env `NUDO_EVAL_MAX_*` (`NUDO_EVAL_MAX_HEAP_BYTES` for approximate heap bytes); exceeded/cancelled yields conservative unknown + `nudo:eval-aborted`. Heap bytes are estimated at allocation/expansion/copy boundaries, not live RSS | **public** |
| `AbsApplyNoThrow`, `AbsApplyNoThrowFn`, `absOnly` | value/type | no-throw apply face: narrow signature for impls that return bare `Abs`; `absOnly` peels the abs facet off `AbsApplyReturn` (test/host convenience, drops throws) | **public** |
| `evalExprAbs` | value | Abs-native expression eval | **public** |

### 2.2 Exec runtime (`./exec` = `src/algebra/exec/index.ts`, also re-exported from `.`)

| Symbol family | Role | Stability |
|---------------|------|-----------|
| `transpileSource`, `transpileFile`, `transpileExpression`, `transpileBodyNode`, `runtimeImportOf`, `TranspileOptions` | JS AST → `$op` program | **public** |
| `foldStaticStringExpr`, `foldRequireSpecArg` | static folding helpers | **public** |
| `$add`…`$pow`, `$eq`…`$ge`, `$neg`/`$not`/`$typeof`, `$join` | operator runtime | **public** |
| `$fork`, `$for`, `$whileSeq`, `$switch`, `$nullishTest` | control-flow lowering | **public** |
| `$cellNew`, `$cellGet`, `$cellSet`, `$cellPostUpdateAdd`, `$cellPostUpdateSub` | cell-backed lexical-binding runtime (`cellPrototype` default on; opt-out `cellPrototype:false` / `NUDO_CELL_PROTOTYPE=0`; emitted only when cellizable bindings exist) | **public (experimental)** |
| `$arr`, `$idx`, `$idxSet`, `$len`, `$arrMutContainer`, `$copy`, `fillTuple`, `$arrWithHoles`, `$arguments`, `isArrMutator` | array runtime | **public** |
| `$obj`, `$get`, `$set`, `$del`, `$spread`, `$objRest`, `$arrRest`, `$concat`, `$elems`, `$tpl` | object / member runtime | **public** |
| `$fnVal`, `$rawThis`, `$lit`, `asAbsVal`, `$classExpr`, `$instanceof`, `$in` | value / class runtime | **public** |
| `$async`, `$await`, `$gen`, `$yield`, `$yieldStar` | async / generator | **public** |
| `$throw`, `$catchVal`, `$loopReturn`, `$loopBreak`, `$loopContinue`, `NudoReturn`, `NudoLoopSignal`, `NudoThrow` | control-signal / throw | **public** |
| `$callNamed`, `$assignRecord`, `$recordBinding`, `EvalCallRecord`, `setEvalCallCollector` | call-site recording for analyze | **public** (additive) |
| `$refineRel`, `$refineRelComplement`, `$refineNotNaN`, `$narrowTypeOf`, `$narrowMemberEq`, `$nullishTest`, `$removeNullish`, `$removeNull`, `$removeUndefined`, `$removeMemberNullish` | guard-arm narrowing (relation facts / non-NaN-gated complements / typeof / discriminant / nullish) | **public** |
| `runTranspiled`, `runtimeImportOf` | execution entry | **public** |

`./exec` is a **published, frozen surface**: its export names are pinned in
`public-api.snapshot.json` (§5) and generated code imports the `$op` runtime
from it by name. **Single experimental exception:** the five cell-backed
lexical-binding helpers in the `$cell*` row above (`cellPrototype` default on;
opt-out `cellPrototype:false` / `NUDO_CELL_PROTOTYPE=0`) are pinned only so
accidental additions or removals are visible; they carry **no stability
promise**, are emitted only when a source has cellizable bindings, and may be
renamed or removed with a changeset/snapshot update. Cross-face support
and diagnostic conventions live in
[`docs/design/projection-support-matrix.md`](../../docs/design/projection-support-matrix.md).
It does **not** re-export may-throw / member-diag collectors;
those live on `./internal`.

## 3. Internal — `@nudojs/core/internal`

Engine machinery for monorepo hosts (`service` / `lsp`). **Not** a product
face. Renames / signature changes / removals are **minor**, not major.

| Area | Modules | Notes |
|------|---------|-------|
| Leak accounting | `leak.ts` | internal budget |
| Call / fork budgets | `call-budget.ts` | `MAX_*` / collectors / truncation |
| Projection budget | `projection-budget.ts` | `ProjectionBudget` / `PROJECTION_MAX_DEPTH` — shared cycle+depth guard for format / emit exits (DESIGN-001) |
| Hash / fingerprint | `hash-source.ts`, `stable-source-key.ts`, `fn-fp.ts`, `load-deps-fp.ts` | memo keys |
| Derivation sessions | `derivation.ts` | intension / dsl projection |
| Inlay helpers | `inlay.ts` | IDE experimental wording |
| Template / denote / language | `template.ts`, `denote.ts`, `language.ts` | experimental rendering |
| Scan extras | `checkInjectedDomainEvidence` | service analyzer |
| Semantic index | `scan/semantic-index.ts` | `buildSemanticIndex` — the entry table (`entryInfos`) is the single source of the entry face for `check` and service |
| evaluator collectors | `exec/may-throw.ts` (re-export face of kernel leaf `algebra/may-throw.ts`), `exec/member-diag.ts` | host plumbing, not `$op` |
| Collector scope (ALS) | `collector-scope.ts`, `diag-channel.ts` | `runWithCollectorScope` (idempotent analysis-lifetime scope), `createScopedSlot` / `createScopedDiagChannel` + `registerCollectorScopeParticipant` — await-window isolation for module-global collectors / diag channels |
| Diagnostic code registry | `diag-codes.ts` | `DIAG` / `DiagCode` — single source of every `nudo:*` diagnostic code string (P3-7); hosts match/emit codes via `DIAG.<camelCase>`, never raw literals |

Import rule: hosts use `@nudojs/core/internal`. Do not deep-import `src/*`
from published packages.

## 4. Stability tiers (summary)

| Tier | Meaning | Examples |
|------|---------|----------|
| **public** | Semver-protected. Removal / breaking signature change = **major**. | `checkSource`, `Abs`, `transpileSource`, `runTranspiled`, `serializeCheckJson`, contract builders |
| **public (additive)** | May gain members; existing names stay. | `CheckJson` fields, `TranspileOptions` fields, snapshot additions |
| **internal** | Engine machinery on `./internal`; may change in **minor**. | `call-budget`, `leak`, `derivation`, collectors, memo keys |
| **experimental** | No promise at all. | human-readable diagnostic wording, inlay text, template views |
| **not public** | Not an npm surface. | `src/*` deep paths, `packages/*/src` test imports |

Unconstrained entry params display as **`any`** (unconstrained), never as
`unknown` (engine debt). That display rule is **public**.

## 5. Freeze regression

`src/__tests__/public-api-freeze.test.ts`:

1. Collects export names from `src/algebra/index.ts`, `src/index.ts`,
   `src/algebra/exec/index.ts`, and `src/internal.ts` via the TypeScript
   compiler API.
2. Compares the sorted `value:` / `type:` name lists to the matching
   `public-api.snapshot.json` sections (`algebra` / `core` / `exec` /
   `internal`) — every published subpath (`.`, `./exec`, `./internal`) has a
   frozen section.
3. Fails on any unplanned add / remove / rename (including on `./exec`), and
   on product-face leakage of `./internal` names into `.`.

Updating the snapshot is intentional only: edit `public-api.snapshot.json` in
the same PR as the export change and say why in the PR body. Unplanned drift
fails CI.

> **Barrel rule:** `export *` is banned on public barrels (`src/index.ts`,
> `src/algebra/index.ts`, `src/algebra/exec/index.ts`, `src/internal.ts`).
> New engine symbols go to `@nudojs/core/internal` or an explicit list
> reviewed with PUBLIC_API.md + the snapshot.

## 6. Versioning pointer

- Policy: [`docs/versioning.md`](../../docs/versioning.md)
- LSP twin: [`packages/lsp/PUBLIC_API.md`](../lsp/PUBLIC_API.md)
- Product CLI face: [`docs/design/cli-semantics.md`](../../docs/design/cli-semantics.md)

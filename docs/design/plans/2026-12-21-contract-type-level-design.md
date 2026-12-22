# P1.2 · JS-native type-level contract combinators

> **Status**: design proposal (2026-12-21), implementation partially landed. P1.2.0 (`tuple` / `brand` / `eff`), P1.2.1 (`record`/index + `readonly` field modifier), P1.2.2 (`fn` optional/rest arity + `overloads`), P1.2.3 (`bind`/`ref`/`rel` hardening + `keySet`/`indexed`/`mapped`/`template`/`when` macros), P1.2.4 (class/`this` supported subset + generic-conditional diagnostics), and P2.13 (approved `klass` + additive `ctorSig` facet) are implemented; later slices in §3 are proposed here. No behavior described below is implemented unless it already exists in `packages/core/src/algebra/constraint.ts` or the P1.2.0–P1.2.4/P2.13 changesets.
> **Owners / sources**: [ADR 0002](../adr-0002-contract-first-package-ecosystem.md), [roadmap](./2026-12-21-js-contract-ecosystem.md), [`constraint.ts`](../../../packages/core/src/algebra/constraint.ts), [`abs.ts`](../../../packages/core/src/algebra/abs.ts), [`pred.ts`](../../../packages/core/src/algebra/pred.ts), [`hof-relations.md`](../hof-relations.md), [`projection-support-matrix.md`](../projection-support-matrix.md).

## 0. Hard constraints and layering

- **Route A unchanged**: TS annotations stay ignored; no TS type syntax is introduced into JS contracts. Contracts remain JS modules evaluated by the sidecar loader (or `@nudo:contract` text parsed by the existing DSL).
- **Single type IR**: `Abs` / `Shape` / `Pred` / `Term` remain the only type representation. Every contract construct lowers to existing Abs/Pred or an additive slot/facet on Abs; there is no second type AST, evaluator, or checker.
- **No soundness relaxation**: unknown/undecidable → failure (unproven/conflict) or explicit unsupported diagnostic, never silent `any()`, never a widened exact result.
- **No default `build` exclusion, no Phase 4 `cellPrototype` enablement**; nothing in P1.2 depends on either.

Three layers stay distinct:

| Layer | Role | Owns |
|---|---|---|
| Contract layer | `NudoConstraint` (fixed JSON-able vocabulary) + builders in `CONSTRAINT_BUILDERS`. Sidecar JS may compute freely with normal JS, but every returned contract must be a normalized `NudoConstraint` tree. | Declaration/validation, binder/ref/rel aliases, macros that expand to ordinary constraints |
| Abs layer | Unique semantic domain and enforcement vocabulary. `constraintToEntryAbs`, `instantiateConstraint`, `instantiateOnTerm`, `leqAbs`, `Shape` slots. | Shape/domain semantics, proof obligations, all projections |
| HOF relations | Usage-driven `PolyFn` relation inference and `fn` relation application (`hof-relations.md`). | Inferred callback relations, not user-writable type-level syntax |

A contract `fn(...)` lowers to an Abs `fn` shape; it is **not** a `PolyFn` relation. `generalize` promotion / `relationFn` remain the only producers of `fnRels` / `entryShapes`; P1.2 must not write relation slots, and HOF inference must not be used as a fallback evaluator for conditional/mapped contracts.

Common contract pipeline:

```text
*.nudo.js / *.nudo.ts (JS or DSL)
  -> NudoConstraint (normalized: toPlainConstraint + every new slot in innerData)
  -> shared lowering: constraintToEntryAbs / instantiateConstraint / instantiateOnTerm
  -> Abs (single IR) + Pred
  -> check enforcement | guard/schema/standard | dts
```

Every new field or builder must be wired through the whole chain, not a per-face path: `NudoConstraint`, `makeBuilder`, `innerData`, `toPlainConstraint`, `andTwo`/shape merge, `collectBinders`, `collectUnboundRefs`, `constraintAdmitsNullish`, `instantiateConstraintScoped`, `instantiateOnTermScoped`, `constraintToEntryAbsOn`, `constraintOnTermAbs`, `fnConstraintToEntryReqs`, `throwConstraintToKinds`, `CONSTRAINT_BUILDERS`, `CONSTRAINT_CHAIN_METHOD_NAMES` (if chained), the sidecar parser/emitter metadata, and the contract-surface encode/decode cache (with `IFACE_TABLE_VERSION` bump when encoding changes).

`ConstraintInput` below denotes the existing input union accepted by `array` / `shape` (`NudoConstraint | ConstraintBuilder | number | string | boolean | null | undefined`), normalized via `asNestedConstraint` (literals become `litC`; invalid values throw). New builders accept only that union; no builder accepts an `Abs` or arbitrary JS object.

## 1. Construct catalogue and JS-native encoding

### 1.1 P1 first slice (agreed IR; additive fields on `NudoConstraint`)

```ts
// NudoConstraint additive fields (plain, normalized, immutable-by-value)
readonly tuple?: { readonly elements: NudoConstraint[]; readonly rest?: NudoConstraint; readonly holes?: number[] };
readonly brand?: { readonly name: string; readonly shape: NudoConstraint };
readonly eff?: { readonly kind: "promise" | "generator"; readonly inner: NudoConstraint };

// Builders (export names = injection names unless aliased)
tuple(elements: ConstraintInput[], options?: { rest?: ConstraintInput; holes?: number[] }): ConstraintBuilder
brand(name: string, shape: ConstraintInput): ConstraintBuilder
eff(kind: "promise" | "generator", inner: ConstraintInput): ConstraintBuilder
```

```js
export const first = fn({
  pair: tuple([number(), string()]),
  tail: tuple([string()], { rest: number() }),
  meta: brand("Date", any()),
  result: eff("promise", array(number())),
});
```

Rules:

- `tuple`: `elements` must be an array (empty tuple allowed). Each element/rest normalized with `asNestedConstraint`. `holes` must be the option object's own array of distinct integers in `[0, elements.length)`; sort a copy, reject duplicates/out-of-range/non-numbers/unknown option keys. Holes are only fixed-prefix positions (never in `rest`). `tuple` requires the array argument; `tuple()` throws.
- `brand`: `name` must be a non-empty JS identifier or an exact entry in the shared standard-brand registry (guard/schema/standard/dts use the same registry). Reject whitespace, `<…>`, `#`, prototype-name strings and invalid dts names. `shape` is required and normalized. Contract brands never synthesize Abs `qid` / `args` (those are harvest-declaration identity only).
- `eff`: `kind` must be exactly `"promise" | "generator"`. `inner` is required; pass `lit(undefined)` explicitly to describe an undefined inner. This is a container declaration only; Abs `rejected` / `unsettled` channels are analysis facets and are not declarable by contracts in P1.2.
- Lowering: `tuple → { k: "tuple", elements, rest?, holes? }`; `eff → { k: "eff", eff: kind, inner }` (no rejected/unsettled); `brand → { k: "brand", name, shape }`. Entry Abs anchors element/rest/inner terms consistently with other lowering (no self/placeholder leakage).
- `andC` merge (fail-closed): tuple × tuple requires identical fixed length, holes and presence of rest; element-wise `andTwo` and rest-wise `andTwo`; any mismatch throws. brand × brand requires same `name` then `andTwo(shape)`; different names conflict. eff × eff requires same `kind` then `andTwo(inner)`; different kinds conflict. Any of these × a different structural/scalar form throws (`nudo and(): ...`), except the existing union distribution rules where applicable only when the non-union side is scalar (do not distribute a union through brand/eff/tuple unless implemented by this shared rule).

### 1.2 Generics, dependent relations, `infer`, `this` (existing `bind` / `ref` / `rel`)

No new generic syntax or type-variable node is needed:

- `bind(name, c)` declares a contract-in-tree binder slot and keeps `c`'s obligation on that slot; `ref(name)` reuses the bound domain; `ref(name).at("id", …)` is a literal-key projection of the bound domain (`get(bindTerm(name), "id")`). Binders are anchored at `binderTerm(name)` (`bind:name`) so the same binder in different slots shares a stable term for check and dts projection.
- `infer` is expressed by putting `bind("T", any())` at the **extraction position** and using `ref("T")` elsewhere. Examples:

```js
// element extraction: xs: T[], f: T => U, return: U[]
const map = fn({
  xs: array(bind("T", any())),
  f: fn({ x: ref("T") }, bind("U", any())),
}, array(ref("U")));

// promise unwrapping: p: Promise<U>, return: U
const unwrap = fn({ p: eff("promise", bind("U", any())) }, ref("U"));

// field projection / indexed access with a literal key
const idOf = fn({ x: bind("T", any()) }, ref("T").at("id"));
```

- Binder scope is one constraint tree (one sidecar export or directive template). Unbound refs remain fail-closed: load-time diagnosis via `collectUnboundRefs` plus instantiation throw.
- **P1.2 consistency rule (needs owner sign-off, §5)**: duplicate `bind` declarations of the same name in one tree with different normalized constraints must be rejected rather than “first wins”. Same-name declarations with structurally equal constraints are allowed. `infer` inside alternatives (union members / conditional branches) is allowed only if every branch binds the same name to compatible domains; otherwise the contract fails at load with an explicit ambiguity diagnostic.
- `rel(op, name)` stays the only dependent-value relation: it anchors a comparison (`gt|ge|lt|le`, accepting `>`/`>=`/`<`/`<=`) between the current slot term and the named outer binding (function param or top-level local). Name validation and check enforcement remain as today. `rel` is a **check-time proof obligation**; it does not express type-level dependence and does not add equality/subtyping relations. Equality-like behavior should use shared binders (`ref`) or explicit literals/unions, not a new relation operator.
- `this` is a binder, not a keyword: bind the enclosing receiver shape and reference it; do not add a fake runtime parameter.

```js
const Counter = bind("This", shape({
  value: number().gt(0),
  inc: fn({ by: number().optional() }, ref("This")),
}));
```

A class method contract can use the same pattern once class value projection is approved (§1.6). Return types using `ref("This")` are check and projection unsupported when the binder cannot be resolved to a concrete Abs/declared name.

### 1.3 Object index signatures / records / readonly fields (additive proposal)

Additive `NudoConstraint` field and builder:

```ts
readonly index?: { readonly key: NudoConstraint; readonly value: NudoConstraint };
record(key: ConstraintInput, value: ConstraintInput): ConstraintBuilder; // injected name: record
```

Semantics of `record(key, value)`:

- `key` must be one of:
  - `string()` or `number()` (primitive index signature) → object constraint `{ index: { key, value } }`; lowering to Abs `obj.index = { key: Abs, value: Abs }`. Other primitive/union keys (`symbol`, `union(string(), number())`) are unsupported in P1.2 (throw at construction), matching the shared validator matrix.
  - a finite union of string literals (and numeric literals converted by canonical `String(value)` with collision check) → ordinary `shape` with one field per key; this covers `Record<"a" | "b", V>` without a new Abs shape.
- `value` is required and normalized. For a primitive index, a top-level optional value is rejected (absence vs undefined of index entries is not representable in Abs index). For finite literal keys, normal field optionality applies.
- Shape + index composition uses `andC(shape({...}), record(string(), number()))`: `andTwo` must merge `fields` and `index` on object constraints. One `index` per object; conjoining two indexes requires equal key prim and conjoins values; otherwise conflict.
- Abs lowering: `{ k: "obj", slots, index: { key: abs, value: abs } }`. Shared validator faces support only primitive `string`/`number` key domains and check declared slots and index values independently (per `projection-support-matrix.md`). `fromWrite` is an analysis facet, never contract-writable. `symbol` keys and non-primitive key shapes are explicit unsupported.
- `keySet` / `indexed` macros (§1.5) read this same normalized field.

`readonly` is an object-field modifier:

```ts
readonly?: boolean;                    // on NudoConstraint (field context only)
readonly(): ConstraintBuilder;         // chain method for shape fields
```

- Valid on shape field constraints (`shape` copies `readonly` to `NudoField`; lowering sets `obj.slots[k].readonly = true`) and — since P1.2.7 — on `array()`/`tuple()` constraint roots (lowering sets `arr`/`tuple` shape `readonly: true`; dts `readonly T[]` / `readonly [...]`; check reports `nudo:readonly-write` on writes). `.readonly()` on any other constraint without an object field fails closed (no silent drop). A `shape({ xs: array(number()).readonly() })` field is field-readonly (the field modifier wins); the value cannot separately be a readonly array in the same slot.
- Runtime projections ignore readonly (writability is not a value property); dts emits `readonly`. P1.2.1 treated readonly as projection metadata only; since P1.2.7 check reports `nudo:readonly-write` (error) for writes/deletes/`length` writes/mutating array methods on readonly fields and readonly `array()/tuple()` containers (runtime semantics unchanged — no freeze, writes still execute). `andC` requires both sides to agree on readonly, otherwise conflict.

### 1.4 Functions: optional/rest parameters and overload sets (additive proposal)

`fn` keeps its existing options `{ throws?, skip?, opaque? }`. P1.2 adds:

```ts
// NudoFnConstraint additive slot; outer params/returns remain the authoritative face
overloads?: NudoFnConstraint[];

overloads(...fns: ConstraintInput[]): ConstraintBuilder; // injected name: overloads
```

- Parameter optionality is already expressible with `.optional()` on the param constraint; lowering derives Abs `optionalParams` per position. Rest is a single last param named with a leading `...` (e.g. `{ ...rest: array(number()) }`); lower to an Abs param typed `array` with the rest marker. Reject required params after optional params, non-last rest, and non-array rest constraints (throw; dts/check cannot represent them soundly).
- `overloads(...arms)` accepts one or more `fn()` constraints (no bare constraints, no nested overloads, no `escape`). P1.2 requires all arms to share the same parameter names/order/optional-rest layout and arity; mismatch throws an explicit unsupported error (differing arity remains out of scope). Each arm may vary param constraints, returns, throws.
- Canonical face (Abs authority): `fn.params` = shared parameter names; each position = union of arm constraints; `fn.returns` = union of arm returns; `fn.throws` = union of arm throw declarations; `fn.overloads` = arm constraints in declaration order. Lowering to Abs produces both `paramTypes`/`returnType` union face and `overloads: FnOverload[]` (existing Abs representation; `leq`/check/display authority remains the union face, `overloads` is dispatch refinement and the source for dts per-arm overload declarations).
- Check may use overloads only for unique-arm dispatch refinement where existing analysis supports it; any ambiguous or undecidable arm falls back to the canonical union face (sound, never narrower than declared). Projections that cannot render arms must emit their unsupported diagnostic rather than dropping overloads silently.

### 1.5 Type-level-like structural macros (contract-layer JS, no new IR)

These are ordinary functions exported from the contract layer and injected via `CONSTRAINT_BUILDERS`. They run when the sidecar module executes, inspect only normalized plain constraint data, and return ordinary `NudoConstraint`s (`shape`, `union`, `lit`, `record`, …). They add **no Abs shape, no contract IR node, and no check-time evaluator**.

| Macro / builder | Input (static/decidable subset) | Result | Fail-closed boundary |
|---|---|---|---|
| `keySet(c)` (keyof-style; avoids TS keyword `keyof` in `.nudo.ts`) | normalized closed `shape`; `record(string()/number(), …)`; a shaped constraint with optional fields | `union(lit(k)…)` for finite fields; index key primitive(s) when an index exists | `any`/unbound `ref`/`lazy`/union of unrelated shapes/primitive domains with prototype keys: throw with diagnostic. Optional fields are still keys. Symbol keys unsupported. |
| `indexed(c, key)` | normalized closed shape (or record) and either a finite union of literal string keys, one literal key, or exactly the index key primitive | selected field constraint(s), unioned across keys; optional field contributes `union(field, lit(undefined))`; index key returns index value | generic `ref("T")`: use `ref("T").at(literalKey)` instead; non-literal/unbounded key over a closed shape, missing closed key, or non-literal key without matching index: throw. |
| `mapped(c, mapper)` | normalized closed shape or record; `mapper(key, field)` returns `{ constraint, optional?, readonly?, key? }` (key rename/drop `null`) | ordinary `shape` (or record/index) after mapping, with modifier/rename applied; duplicate renamed keys throw | non-shape/`lazy`/unresolved `ref`/union: throw. Index signatures map their value constraint; symbol keys unsupported. No implicit distribution over unknown generics. |
| `template(parts, opts?)` | non-empty array of string literals and/or finite unions of string/number/boolean/bigint literals (values coerced with `String` for expansion) | `union(lit(s)…)` of Cartesian expansion; deduplicated; exact string set | Any part not a finite literal set (e.g. `string()`), non-literal values (`null`/`undefined`), or expansion exceeding `TEMPLATE_EXPANSION_CAP` (256) throws. Open-ended patterns like `startsWith` are not representable by Abs prim; require explicit union or a future predicate feature (§5). |
| `when(target, test, yes, no)` | `target` and `test` lowerable to Abs; `target` may be a union (distribute per member) | branch constraints; if target ≤ test pick `yes`; if disjoint pick `no`; if target is a union, union per-member results; check both branch values normalized | partial overlap, undecidable domains, unresolved `ref`/`lazy`, or an empty branch set: throw explicit “conditional not statically decidable”. Generic conditional over an open `T` is not supported in P1.2 (§5). |

Sketches:

```js
const eventName = template(["on", union("Click", "Hover")]); // union(lit("onClick"), lit("onHover"))
const keys = keySet(shape({ id: string(), tag: number().optional() })); // union(lit("id"), lit("tag"))
const indexedTag = indexed(shape({ id: string(), tag: number().optional() }), "tag"); // union(number(), lit(undefined)): optional field
const mappedShape = mapped(shape({ a: number(), b: string() }), (k, field) => ({
  key: k.toUpperCase(),
  constraint: field.constraint,
  optional: field.optional,
}));
const chosen = when(union(string(), number()), string(), string(), number()); // distributive union
```

Rules for all macros:

- Operate on normalized constraint data only (`toPlainConstraint`-equivalent view), never on Abs or user values. A `ref` whose binder is outside the argument cannot be resolved by the macro; callers pass the bound constraint or use `.at()` in the contract tree.
- No macro may return `any()` or drop a member on failure. Every unsupported/undecidable case throws a deterministic `nudo <name>(): …` error (surfaces as `nudo:contract-load` for sidecars, `nudo:contract-syntax` in directive/parser contexts).
- Because macros expand before lowering, all resulting constraints automatically reuse existing check enforcement and projection rules; no projection face may special-case a macro.

### 1.6 Class / constructor / `this` (P2.13 `ctorSig` approved)

JS-native representation split:

- **Instance type**: `brand(name, shape({ fields, methods }))` is the nominal instance shape. Methods are `fn(...)` fields; `this` is the enclosing binder (§1.2). Statics can be represented as a `shape` on the class-value side. This covers class **instances, methods, fluent `this` returns, and static member types** using existing builders.
- **Class value / constructor**: Abs represents a class value as `{ k: "brand", name, shape: obj(statics), ctor: true }` (and functions may carry `fn.ctor`). P2.13 (owner approval 2026-12-22, Option A) adds the following contract slot and additive Abs facet:

```ts
// export-root contract slot (name avoids reserved `class`)
readonly klass?: {
  readonly name: string;
  readonly instance: NudoConstraint;   // normalized shape (fields; index signatures rejected)
  readonly ctor: NudoFnConstraint;     // constructor params; no return declaration
  readonly statics?: Record<string, NudoConstraint>;
};
```

Public builder: `klass(name, instance, ctor?, statics?, { extends: Base })`. P2.14 adds single inheritance: `extends` must be another pure `klass(...)` builder/constraint (options object only accepts `extends`; duplicate class name in the chain and chains deeper than 16 fail closed); base instance/static members are merged at load with override compatibility checked by `leqAbs` (fn return covariant / params contravariant via existing `leqAbs`; optional/readonly modifiers and field↔method kind must match, statics follow the same rule); omitting `ctor` inherits the base constructor (`ctorInherited: true`); mixins/multiple inheritance are rejected.

- **Lowering**: instance = `brand(name, instanceShape)`; class value = `brand(name, staticObject, ctor: true)` plus the additive Abs facet `ctorSig` (registered in `FACET_SPECS` as `abs-ref`, pointing at the constructor `fn` Abs whose `returnType` is the instance brand). The class-value Abs also carries `facets.callable = false`. `$new` reads `ctorSig.shape.returnType` to produce the instance brand; check treats `klass` as a constructor contract (calls without `new` fail; constructor params use existing call-site enforcement; method contracts are extracted from `klass.instance` / `klass.statics` with implicit `This` binding to the instance brand); dts emits `declare class` with constructor/instance/static members; package contract API hashing includes the `klass` slot.
- **Boundaries**: `klass` is export-root only (nested class values fail closed); constructor must be `fn(...)` with no return declaration and no overloads; instance methods cannot be optional/readonly and static members cannot use `ref("This")`; single inheritance (`{ extends: Base }`) is supported (P2.14): base members merge at load, overrides are validated with `leqAbs`, the base constructor is inherited when omitted, and nominal class-chain `leq` uses the existing `getClassChain`; mixins/multiple inheritance stay fail-closed. Class values are not validators-projected by guard/schema/standard (they remain unsupported shapes there).

## 2. Semantics and enforcement map

### 2.1 Check (contract enforcement)

- **tuple / brand / eff**: lowered into Abs shapes and into `instantiate*` / `constraintToEntryAbs` exactly once. Check compares actual Abs to the target using the existing leq/implication machinery; it must not approximate tuple as `array(any)`, brand as its inner shape alone, or eff as its inner value alone. If the actual value's Abs cannot be decided (unknown/opaque/budget), the existing failure mode applies (`unproven`/`conflict`), never implicit pass.
- **bind/ref/rel**: binders resolve to the shared `binderTerm`; `.at()` projects field terms; unresolved or cyclic refs throw/fail closed. `rel` produces the comparison Pred anchored on the target slot term; names must refer to declared parameters/top-level locals. A relation that cannot be proven on a path fails as unproven (no approximation as plain number).
- **record/index**: declared fields and index values both constrain values; property reads/writes are checked where the analysis tracks them, and index values must satisfy `value`. Key constraints restrict the index key domain; unsupported keys never fall back to `any`. An open index signature does not make missing declared fields optional.
- **fn / overloads / optional / rest**: entry Abs carries `paramTypes`, `returnType`, `optionalParams`, `ctor` (if/when supported), and overload arms. Calls check against the canonical face; overload arms refine dispatch only, never weaken the canonical face. Rest/optional lowering must match Abs arity rules; malformed signatures throw at construction.
- **readonly**: not enforced at runtime; static contract metadata. dts emits `readonly`; check reports `nudo:readonly-write` (error) for writes/deletes/`length` writes/mutating array methods on readonly object fields and `array()/tuple()` readonly containers (P1.2.7; runtime semantics unchanged).
- **macros**: no check-time semantics of their own; they must have already expanded to ordinary constraints at load. If expansion is undecidable, load fails (no contract exists to enforce).
- **class**: instance/brand/method/`this` as above; export-root `klass` + `ctorSig` models class values/constructors (P2.13); single inheritance via `extends` merges base members and validates overrides (P2.14), mixins/multiple inheritance remain fail-closed, and runtime validator projections reject class values.

### 2.2 Runtime projections (`guard` / `schema` / `standard`)

All three consume the shared `EntrySemantics` / normalized projection Abs; no renderer may re-decide shape support. Reuse the existing matrix:

| Construct | guard / schema / standard | Notes |
|---|---|---|
| `tuple` (fixed/rest/holes) | supported | exact length, holes `!(i in v)`, rest elements; per `projection-support-matrix.md` |
| `brand` | standard runtime brand names in the shared allowlist; other names only with a configured `brandRegistry` | standard names check `instanceof` of the global constructor; registry names call the consumer predicate by name (`__nudoBrands[name](v) === true`; missing/throwing fails closed); inner `shape` is **not** runtime-validated; custom/unknown names without a registry → unsupported fail-closed |
| `eff` | `promise` / `generator` container check only | inner/rejected are not synchronously validated; unsupported kinds explicit |
| `record`/index | only primitive `string`/`number` key | validates declared slots and index values; other key domains → unsupported |
| `fn` / overloads | callable container only | parameters/returns/overloads are not runtime-validated by these projections (existing matrix) |
| `readonly` | ignored | no runtime effect; do not diagnose unsupported (P1.2.7: readonly fields + `array()/tuple()` readonly containers are projection metadata; check reports `nudo:readonly-write`) |
| `string().startsWith()` / `.endsWith()` (P1.2.8) | ignored (domain-only `string`) | same as other predicates (numeric bounds are also not enforced by guard/schema/standard); check decides literals and tighter patterns, symbolic strings stay unproven; dts emits template literal types |
| `rel` | check-only obligation | must not claim runtime validation; if the contract's meaning depends on `rel`, emit unsupported/fail-closed rather than checking only `number` |
| macros | follow expanded constraint | if expanded constraint is supported, all projections work; otherwise the existing construct rule applies |
| `klass`/class value (P2.13) | unsupported (fail-closed) | `klass`/`ctorSig` are check + dts + API-hash constructs; guard/schema/standard do not generate class-value validators |

### 2.3 dts projection

- `klass` (P2.13) → `declare class` (constructor params, instance fields/methods, static members, `@deprecated`, method `ref("This")` resolving to the class name); plain object bags project as object types without class semantics. `brand` with `ctor: true` alone is not a class contract.
- `tuple` → TS tuple (rest/holes as supported by existing `dts-type.ts`); `eff` → `Promise<inner>` for promise, existing generator projection for generator (note: current `dts-type.ts` emits the generator inner type rather than `Generator<inner>`; changing that is separate and must be an explicit decision); `brand` → named type only when resolvable in the brand/class scope or standard alias table, otherwise unsupported (never silently `unknown` for a new contract brand).
- `record`/index → `[key: string]: V` / `[key: number]: V`; key unsupported domains diagnosed.
- `fn.overloads` → overload signatures using existing `FnOverload` projection; if any arm is not dts-representable, fail the entry with unsupported rather than emitting only the union signature silently. Optional/rest signatures render via `optionalParams`/rest convention; malformed ordering is rejected at contract construction.
- `bind`/`ref`: concrete resolved constraints project normally; a remaining free binder/generic symbolic term that dts cannot name must produce an explicit unsupported diagnostic (or be resolved by an approved generic-name mechanism) rather than an unresolved identifier or `unknown`.
- `readonly` → `readonly` field modifier. `rel`, generic conditional, unresolved custom brands, and class constructor values are unsupported unless explicitly decided in §5.
- `string().startsWith()` / `.endsWith()` (P1.2.8) → template literal types (`` `on${string}` `` / `` `${string}.md` ``; intersection when both; inside intersections only patterns compatible with TS template literal syntax are emitted — the prefix+suffix pair is never merged into one template because overlapping matches would be excluded).
- Contract-surface serialization (`encodeConstraint`/`decodeConstraint` in service) must round-trip every new field losslessly and bump `IFACE_TABLE_VERSION`; otherwise cached effective contracts could silently drop obligations.

### 2.4 Fail-closed and diagnostics

- Builder/macro misuse throws a deterministic error naming the builder: missing/extra arguments, non-constraint values, invalid names/indices/options, unsupported option keys, too-large expansion, undecidable conditional target, unresolved macro input.
- Existing diagnostic codes are reused: sidecar load → `nudo:contract-load`; directive/DSL syntax → `nudo:contract-syntax`; contract conflict → `nudo:contract-conflict`; projections → existing per-face `*-unsupported` / `nudo:contract-not-projectable`. Do not add a new code without registering it in `diagnostics/diag-codes.ts` and updating docs/term anchors (`docs-coverage` test).
- No lenient fallback: do not catch a builder error and emit `any()`, do not drop malformed fields/overloads, do not truncate tuple holes or template expansions silently, do not treat unresolved refs/classes/custom brands as `unknown`. Budget exhaustion follows existing explicit diagnostics.

## 3. Implementation order (P1.2)

| Slice | Scope | IR / Abs change | Required wiring / tests |
|---|---|---|---|
| **P1.2.0 (agreed first slice)** | `tuple`, `brand`, `eff` builders and fields | additive `NudoConstraint` fields only; maps to existing `Shape` tuple/brand/eff | `innerData`/`toPlainConstraint`, `andTwo` conflict/merge, all `instantiate*` + `constraintToEntryAbs` + `constraintOnTermAbs`, `collectBinders`/nullish, `CONSTRAINT_BUILDERS` + chain parity if needed, contract-surface codec + version bump; focused core/service tests; projection conformance fixtures |
| **P1.2.1 (implemented 2026-12-21)** | `record`/index, `readonly` field modifier | additive `index` field + `readonly`; maps to `obj.index` and `slot.readonly` | object lowering/encode/decode, `andC` shape+record merge, validator key-domain support checks, dts index/readonly tests, unsupported key diagnostics |
| **P1.2.2 (implemented 2026-12-21)** | `fn` optional/rest arity, `overloads` | `fn.overloads`; maps to `fn.optionalParams`/`fn.overloads` | builders validate optional/rest layout and shared arm layout; canonical union face + Abs `FnOverload[]` lowering; optional/rest-aware unique-arm dispatch with union-face fallback; dts overload declarations for sidecar arms; parser/sidecar injection, codec v8 and cache round-trip |
| **P1.2.3 (implemented 2026-12-21)** | `bind`/`ref`/`rel` hardening + macros `keySet`, `indexed`, `mapped`, `template`, `when` | none (pure macros over normalized constraints; result ordinary IR) | builder injection/parser coverage/`.nudo.ts` execution, `TEMPLATE_EXPANSION_CAP = 256`, `when` static subset/disjointness decisions with fail-closed overlap diagnostics, duplicate/ambiguous binder analysis + union branch coverage, cycle/missing-field ref errors, sidecar/directive `contract-load` mapping; no second evaluator |
| **P1.2.4 (implemented 2026-12-21)** | class/`this` decisions; generic conditional decision | instance methods use `brand`/`shape`/`fn`/`bind`/`ref`, with instance class-method `ref("This")` auto-bound to the instance brand; `ref.at` resolves brand/index fields; codec caches binder/ref/relational slots + binders (v9) | positive/negative fluent `this` checks, static/ordinary-function unbound `This` fail-closed, generic `when(ref/bind)` non-decidable diagnostics, cache round-trip |
| **P2.13 (implemented 2026-12-22, approved Option A)** | `klass(name, instance, ctor?, statics?)`, additive Abs facet `ctorSig` | export-root `klass` slot; lowers to class-value `brand(..., ctor:true)` + `facets.ctorSig` (constructor fn Abs); instance brand return; `$new` + check + dts `declare class` + package API hash; no inheritance; static `This`/ctor returns fail closed | core/service builder+lowering+check fixtures, local and package class contract enforcement, dts class/object-bag projection, API hash/diff/health, cache codec v12 round-trip |
| **P1.2.5 (implemented 2026-12-22)** | `rel` projection policy: fail closed on validator faces | none (semantic layer only) | `DtsContractFace.relational` / `EntrySemantics.relational` (`slot: display`, params/return/overload arms); shared `analyzeProjectionEntry` rejects with path `entry`; guard/schema/standard fail-closed stubs; dts unchanged (domain + `Contract:` comment) |
| **P1.2.6 (implemented 2026-12-22)** | custom brands on validator faces via a consumer predicate registry | none (no new Abs shape) | `GuardOptions`/`SchemaOptions`/`StandardOptions` gained `brandRegistry?: string` (non-empty module specifier; empty throws TypeError); `analyzeProjectionEntry(..., { brandRegistry: true })` / `walkProjectionAbs` context `brandRegistry` allow non-standard `brand(name, ...)` names; renderers emit `__isRegistryBrand(v, name)` and the module imports `import * as __nudoBrands from "<specifier>"` once (only when a non-standard brand is rendered — zero-import otherwise); runtime `__isRegistryBrand` calls `__nudoBrands[name](v) === true` and fails closed on missing export / non-function / throw; CLI `nudo export --brand-registry <specifier>` (guard/schema/standard only; `dts` or empty is a usage error; `--json` echoes `brandRegistry`); package contracts cannot self-register; API hash unchanged (names only); conformance/alignment fixtures per face |
| **P1.2.7 (implemented 2026-12-22)** | readonly arrays/tuples + check write rejection | additive `readonly?: true` on `arr`/`tuple` Abs shapes | `array(x).readonly()` / `tuple(...).readonly()` accepted at non-field positions (nested in array/tuple/union/fn/params/returns; `assertNoReadonly` still rejects other constraints; field position stays `NudoField.readonly`); `andTwo` requires readonly agreement; Abs key includes `!` suffix for readonly; dts emits `readonly T[]` / `readonly [...]`; validators ignore; check body evaluation (`generalizeFromAst` with contract param Abs) collects writes/`delete`/index writes/`length` writes/mutating array methods on readonly targets (object fields, readonly arrays/tuples) and reports error `nudo:readonly-write` (no runtime semantics change; `nudo:readonly-write` added to `CHECK_FACE_DIAG_CODES` + glossary); copy/widen/normalize paths (`$copy`, `writeInPlace`, `widenTupleToArr`, semantic widen, projection-domain, OOB strip) preserve the flag; `IFACE_TABLE_VERSION` 13 |
| **P1.2.8 (implemented 2026-12-22)** | string prefix/suffix predicates | additive Pred ops `startsWith`/`endsWith` (term + string literal) | `string().startsWith("on")` / `.endsWith(".md")` chain builders (string chains only; non-string arg/structure throws); check: literal membership (`literalMeetsConstraint` / `judgeLiteralPred`), call-site pattern channel in `checkReqs`, implication rules (tighter prefix/suffix, literal terms, `eq` literals; nothing else guessed — symbolic strings stay unproven); dts emits template literal types (`` `on${string}` `` / `` `${string}.md` ``, intersection when both; contract-param widen preserves pattern preds; multiple patterns prune subsumed ones); validators ignore preds (domain-only `string`, same as other preds); handled in `abs-key` / `generalize-key` / `summary-bounds` / `hof` fold+walk / `denote` / `check-report` / `literal-shapes` / `assume` / analyzer expected display; codec v14; full regex remains unsupported |
| **P2.14 (implemented 2026-12-22, approved single inheritance)** | `klass` single inheritance | `klass(..., { extends })` slot; `extends`/`ctorInherited` on `NudoKlassConstraint`; effective merged members | `klass(name, instance, ctor?, statics?, { extends: Base })` where Base is a pure `klass(...)` (dts requires Base to be another exported klass in the same module); load-time merge of base fields/methods/statics with override compatibility (`leqAbs`; method params contravariant, returns covariant; optional/readonly/field↔method modifiers must match; statics same rule); omitting `ctor` inherits the base constructor (`ctorInherited`); nominal class-chain `leq` via existing `getClassChain`; dts `declare class D extends B` (own members only, inherited ctor omitted); package API hash/diff include `extends`/`ctorInherited`; cache codec v15; class values remain unsupported on validator faces; multi-level chains allowed (depth ≤ 16), mixins/multiple inheritance and duplicate names rejected |

## 4. Acceptance fixtures / tests (focused; no full-suite requirement in the design)

Use existing focused test homes plus new fixture files; each fixture must cover **check** (positive + negative), **projection** (supported output or explicit unsupported diagnostic), and **cache round-trip** for IR fields.

1. **Builder/validation unit tests (core)**: first-slice `tuple` (empty, rest, duplicate/out-of-range holes, missing arg, invalid rest), `brand` (invalid names, missing shape, custom vs standard), `eff` (bad kind, missing inner, explicit `lit(undefined)`); `record` key domains (string/number/finite literals/symbol/union rejected), `readonly` context rejection; `overloads` mismatch/mixed arity/nested/escape; macro caps and decidability failures (`template` > cap, `when` partial overlap, `keySet`/`indexed` on unresolved/unknown, `mapped` duplicate rename).
2. **Normalization/IR tests**: `toPlainConstraint`, `innerData`, `andTwo` for every new pair (matching → conjoined; mismatch → throw); collectBinders traverses nested tuple/brand/eff/overloads/index; nullish admission for optional tuple/brand/eff; codec encode/decode + version bump.
3. **Check fixtures**:
   - tuple: exact length mismatch, element type mismatch, rest, hole presence/absence; negative `array(number())` vs tuple target.
   - brand: nominal mismatch vs shape-compatible plain object; inner shape obligation.
   - eff: promise/generator return/param container mismatch; inner resolved/unresolved (unproven, not pass).
   - bind/ref/rel: map/unwrap generic mismatch, unbound ref load error, `.at()` projection mismatch, dependent `return > x` pass/fail, unresolved name.
   - record/index: declared field + index value both enforced; unsupported key fails load; open index does not waive required fields.
   - overloads: each arm accepted, union-face fallback when ambiguous, wrong argument rejected, mixed arity fails load.
   - macros: expanded results enforce exactly like hand-written unions/shapes; conditional distributions; no `ref` / free binder accepted by macros.
   - class/this: instance method `this` fluent return checked; class value emits `declare class`/constructor through the approved `klass` + `ctorSig` facet; legacy class bag projects only as an object value (no class guessing).
4. **Cross-face conformance fixtures**: one shared fixture group per construct consumed by check + guard + schema + standard + dts (per `projection-support-matrix.md` discipline): expected accepts/rejects and expected diagnostic code for unsupported cases (custom brand, rel-only contract, generator inner not runtime-checked, symbol index, class value on validator faces).
5. **Service/emit tests**: sidecar injection includes new names; `.nudo.js` and `.nudo.ts` paths both work; directive/DSL parser accepts builder names and chain methods; contract-draft/emitter ordering/allowlist tests; dts emits tuple/brand/eff/index/overloads/readonly where supported and fails closed otherwise; cached effective contract round-trips.
6. **Regression guard**: existing `hof.test.ts` / `hof-relation*.test.ts` / refine/dts tests remain unchanged; no relation slots written by contract lowering; `build` exclusion and `cellPrototype` defaults untouched.

## 5. Open decisions (require ADR / owner approval)

1. **Generic conditionals and symbolic type-level evaluation**: P1.2 supports only statically decidable `when` / finite-union expansion. Supporting `T extends U ? X : Y` for open type parameters requires a symbolic Abs/contract representation (e.g. conditional facets with evaluation rules) and projection semantics for dts; **P1.2.4 disposition (2026-12-21): not approved; keep explicit unsupported** — `when` rejects unresolved `ref`/free `bind`/any/unknown/partial overlap with a `conditional not statically decidable` error.
2. **Class values / constructor signature**: **approved 2026-12-22 (Option A)** — added the `klass(name, instance, ctor?, statics?)` contract slot plus additive Abs `ctorSig` facet, `$new` construction, check (constructor parameters, class methods, bare-call failure), `declare class` dts emission, package API model/hash, and cache codec v12. Static `ref("This")` and constructor return declarations are rejected; class value Abs→contract reverse projection remains conservative (`undefined`). Instances/methods/`this` continue to work through `brand` + `shape` + `fn` + `bind`/`ref` (instance method `ref("This")` auto-binds to the class instance brand; static methods are not auto-bound). **Inheritance decision (2026-12-22)**: implemented single inheritance (P2.14) — `klass(name, instance, ctor?, statics?, { extends: Base })` with load-time member merge and `leqAbs` override validation, base constructor inheritance when omitted (`ctorInherited`), nominal class-chain `leq` via `getClassChain`, `declare class D extends B`, API hash `extends`/`ctorInherited`, and cache codec v15; mixins/multiple inheritance remain rejected.
3. **Custom brands / custom predicates**: P1.2 only allows standard runtime brand names for validator projections and user brand names for check/dts if resolvable. **Decision (2026-12-22), implemented 2026-12-22 (P1.2.6)**: a consumer predicate registry — generated validators reference custom brand names only and resolve them through a consumer-configured registry module (`brandRegistry` option / `--brand-registry`); contracts never serialize JS, package contracts cannot self-register, and an unconfigured registry keeps the unsupported fail-closed behavior.
4. **Overload arity/name policy**: settled for P1.2.2 — arms must share parameter names/order/optional-rest layout and arity (mismatch fails contract load); differing-arity overloads remain out of scope. Per-arm throws are retained in `fn.overloads` and unioned on the canonical face.
5. **`rel` projection policy**: **decided and implemented 2026-12-22 (P1.2.5)** — relation-only obligations fail closed on guard/schema/standard (entry-level `unsupported`, carried via `EntrySemantics.relational`), never approximated as the `number` domain; dts keeps the domain plus the `Contract:` comment; check is unchanged.
6. **Readonly/variance coverage**: **decision 2026-12-22, implemented 2026-12-22 (P1.2.7)** — readonly arrays/tuples get an additive Abs slot (`readonly?: true` on `arr`/`tuple`) and check reports `nudo:readonly-write` for writes/deletes/mutators on readonly arrays/tuples and readonly object fields; validators keep ignoring readonly; explicit `in`/`out` variance annotations are closed as N/A (no user-writable generic declarations; `leq` already checks function param contravariance/return covariance when `paramTypes` exist).
7. **Binder duplicate / `infer` ambiguity rule**: settled for P1.2.3 — duplicate `bind` of the same name with different normalized constraints fails closed (structurally equal duplicates are allowed); union branches must all bind the same name to structurally equal constraints. Ambiguities surface as load errors.
8. **Template literals without finite expansion**: **decision 2026-12-22, implemented 2026-12-22 (P1.2.8)** — prefix/suffix string predicates `string().startsWith("on")` / `.endsWith(".md")` as additive Pred ops with template-literal dts projection; open-ended regex remains unsupported; runtime validators keep ignoring predicates (they check the `string` domain only, same as numeric bounds).
9. **New diagnostic code policy** (optional): owner may prefer dedicated codes for `contract-not-projectable` subcases; default design reuses existing codes and only extends the website i18n anchors if needed.

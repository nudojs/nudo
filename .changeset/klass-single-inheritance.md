---
"@nudojs/core": minor
"@nudojs/service": minor
"nudojs": patch
---

Single inheritance for `klass(...)` contracts: `klass(name, instance, ctor?, statics?, { extends: Base })`.

- New optional 5th argument `{ extends: Base }` on the `klass` contract builder (now 2–5 arguments); `extends` must be another pure `klass(...)` builder/constraint and is the only allowed option key. Duplicate class names in the chain, chains deeper than 16, and non-klass `extends` values fail closed.
- Base instance/static members are merged at load (`klassEffectiveInstanceConstraint` / `klassEffectiveStatics`): overrides are validated with `leqAbs` against the base member (fn return covariant / params contravariant via existing `leqAbs`, optional/readonly modifiers and field↔method kind must match; statics follow the same rule). Omitting `ctor` inherits the base constructor (`ctorInherited: true`).
- Lowering/check: class-value statics, `ctorSig` constructor params and the returned instance brand use the merged members; instance/static member lookup (`klassMemberConstraintOf`) walks the `extends` chain; nominal class-chain `leq` uses the existing `getClassChain` env.
- Package `.d.ts` projection: emits `export declare class Derived extends Base` with only derived-owned members; inherited constructors omit `constructor(...)`; `Base` must be another exported `klass` in the same contract module (otherwise `nudo:contract-load`).
- Package contract API model/hash/diff (`describePackageContractApi` / `packageContractApiHash` / `diffPackageContractApis`) canonicalizes `extends` recursively and `ctorInherited`, so adding/removing/changing a base is reported as a breaking diff; contract-surface codec round-trips `extends`/`ctorInherited` and `IFACE_TABLE_VERSION` bumps to 15.
- Out of scope and still fail-closed: multiple inheritance/mixins, nested `klass` outside the `extends` slot, class values on guard/schema/standard projections.

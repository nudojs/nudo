---
"@nudojs/core": patch
"@nudojs/service": patch
"@nudojs/harvester": patch
"nudojs": patch
---

Root-cause fixes from the second audit pass over the 96-item bug report (gate false reds, silent wrong values, illegal JavaScript `.d.ts` products):

- **Validity gate covers JavaScript input**: `nudo export --format dts` now self-compiles the nudo-inferred `.d.ts` of JavaScript sources too (default `--dts-gate on`). An illegal declaration is no longer written and the exit code is `1` (`nudo:dts-invalid …`); the gate is skipped with a note when `typescript` cannot be resolved.
- **tsc declarations are kept when nudo does not observe an export**: a TypeScript input whose declaration contains value exports nudo did not observe (for example `export import X = N.x`) no longer falls back to the inference channel and publishes nothing. The `.d.ts` keeps the compiler's declaration, and `--format all` names the exports the validator faces do not project (`unobservedExports` under `--json`).
- **Legal `.d.ts` for JavaScript classes**: a defaulted parameter followed by a required parameter renders as `T | undefined` in constructors and static methods (was `a?: T, b: …`, TS1016). Methods and fields keyed by a module-level `unique symbol` const (`[s]() {}`) and numeric keys (`1() {}`, `1 = 1`) are emitted, and a referenced unexported symbol const gets its `declare const x: unique symbol;`.
- **Sparse tuple holes** render as `undefined` slots on the signature and `.d.ts` faces (was `[1, , 3]`, which is not a valid type, and an internal `hole:` label in `.d.ts`).
- **`nudo check` false reds fixed**:
  - `URLSearchParams` built from an abstract `string` / `Record<string, string>` no longer reports a may-throw, and `URLSearchParams#toString` serializes like the host (`+`, percent-encoding).
  - `Symbol.keyFor` on an abstract `symbol` is `string | undefined`.
  - Bare `clearTimeout` / `clearInterval` with any handle no longer report a Symbol-coercion `TypeError`.
  - TypedArray non-callback methods keep their element type; `Promise.all` over an array of pending promises unwraps the element types.
  - `Object.isFrozen` / `isSealed` / `isExtensible` are three-state on receivers without creation evidence.
  - Default-value initializers referencing prior parameters resolve; optional-chain `delete` keeps the `| undefined` arm; inferred type predicates narrow.
  - Literal-tuple `includes` folds with SameValueZero.
  - Default-export call-site witnesses are attributed to the local function.
  - An object-literal method whose key collides with a top-level function no longer takes over that entry.
  - Object-literal generic methods (`{ read<T extends { a: number }>(x: T) }`) resolve their own type parameters.
  - Case arguments containing escaped quotes split correctly (`nudo test` no longer fails, and the contract gate sees the witness).
- **Declaration merging**: a namespace merged with a class / function / enum no longer marks the merged entry as unanalyzed. Namespace members read and call as `unknown` instead of exact `undefined` / `never throws TypeError`; the `nudo:unsupported-syntax` warning stays. `migrate strip` emits merged enums as one runtime object (later blocks extend it, with no duplicate `export`).
- **Type text and validators**: class instance type text derives from field initializers and method bodies; same-name `interface` declaration merging unions its members; computed and well-known-symbol class member keys are resolved; `Record<"a" | "b", V>` maps to a closed object type; the generated validators reject missing keys and accept real instances.
- **Type-only imports**: `import { I } from "./dep"; export { I };` is no longer reported as `nudo:missing-export` and leaves no runtime binding.
- **`nudo contract --from-dts`**: members of an ambient namespace are implicitly exported (the draft matches the explicit-`export` form); namespace members that cannot be projected are named and counted as skipped.

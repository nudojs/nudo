---
description: 各包当前版本发布说明 —— 由 changesets CHANGELOG 自动生成；破坏性变更含迁移说明。
slug: /releases
---

# 发布记录

> 由 `pnpm run docs:gen` 从 `packages/*/CHANGELOG.md` 生成 —— 请勿手改。破坏性条目带 `**BREAKING**` 与一行迁移说明。

本页只保留各包**当前版本**说明。完整历史见 [完整发布历史](./releases-history.md)。

| 包 | 当前版本 |
|----|----------|
| `@nudojs/core` | 1.22.1 |
| `@nudojs/service` | 1.14.1 |
| `nudojs (CLI)` | 1.9.9 |
| `@nudojs/parser` | 1.5.17 |
| `@nudojs/lsp` | 1.11.1 |
| `@nudojs/env` | 0.5.17 |
| `@nudojs/harvester` | 0.6.9 |
| `vite-plugin-nudo` | 0.7.10 |
| `nudo-vscode` | 0.3.65 |

**按包跳转:** [`@nudojs/core`](#pkg-core) · [`@nudojs/service`](#pkg-service) · [`nudojs (CLI)`](#pkg-nudojs) · [`@nudojs/parser`](#pkg-parser) · [`@nudojs/lsp`](#pkg-lsp) · [`@nudojs/env`](#pkg-env) · [`@nudojs/harvester`](#pkg-harvester) · [`vite-plugin-nudo`](#pkg-vite-plugin) · [`nudo-vscode`](#pkg-vscode)

## @nudojs/core 1.22.1 {#pkg-core}

## 1.22.1

### Patch Changes

- 16a8a14: Root-cause fixes from the second audit pass over the 96-item bug report (gate false reds, silent wrong values, illegal JavaScript `.d.ts` products):
  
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
- 8c7e08f: `nudo check` no longer reports three false results: a crash on an `undefined` literal, a throw for `JSON.stringify` of symbols, and a throw for a collection constructor over an iterable value.
  
  - `formatShape` always returns a string. `export function ret(): string { return (undefined as any) as string; }` prints `ret() => undefined` and `check --json` prints `"display": "undefined"`. The human report used to fail with `Cannot read properties of undefined (reading 'replace')` (exit code `1`), and `--json` omitted the `display` field.
  - `JSON.stringify` over `symbol` values is not a throw: `JSON.stringify(xs)` with `xs: symbol[]` gives `string` with no issue. It was `string throws TypeError` with `nudo:entry-may-throw`. Only `bigint` throws: `xs: bigint[]` still reports `nudo:entry-may-throw`.
  - Collection constructors accept iterable arguments. `new Set(a).size` with `a: string` gives `number`; it was `never` with a definite `TypeError`. `new Set(a)` and `new Set(a.values())` with `a: Set<number>`, and `new Map(a)` with `a: Map<string, number>`, no longer report `nudo:entry-may-throw TypeError`. Non-iterable arguments are still rejected: `new Set(123)` and `new Set({ a: 1 })` report `nudo:entry-may-throw`.
- c42402f: - Analysed code no longer writes through to host globals. A member write on a free identifier inside a loop body, a `while` body or a fork arm (`process.env.X = …` inside `for` / `while`), and a direct assignment to it, replaced the host's own `process` with an abstract value; analysing such a file then crashed the CLI with `TypeError: Cannot read properties of undefined (reading 'NUDO_DEBUG')`. These names are now bound to their host value inside the analysed module, so the write stays local, and the analysis is exact under `/// @nudo:env node`.
  - Class specs are owned by their class value. The class registry keeps real class specs weakly, so a multi-file analysis no longer pins the module context of every class it has seen; placeholder and function-parent specs stay strong.
- 5886ba7: Recursion behind a helper no longer aborts the analysis process, and an entry is evaluated from its own module state.
  
  - A recursive call chain that does not go through the entry's own name runs as a bounded trial. `const fib = (k: number) => (k < 2 ? k : fib(k - 1) + fib(k - 2)); export function run(n: number) { return fib(n); }` reports `fib(k: number) => unknown` and `run(n: number) => unknown` with `nudo:recursion-truncated` (info) and exit code `0`. The same holds for an arrow or a `function` declared inside the function body, for a named function expression, for mutual recursion between module-level helpers, and for a default export that calls a helper. `nudo check`, `nudo test` and `nudo export` used to exhaust the heap and abort with exit code `134` (about 4 GB, after 36–54 seconds).
  - `@nudo:budget` applies to these entries: with `@nudo:budget depth=8 calls=64` the budget section reports `calls 64/64 · eval depth 8/8`; the directive used to be ignored.
  - A linear recursion (one recursive call per level, including mutual `a → b → a`) keeps the call-depth budget and its diagnostic `nudo:recursion-truncated (call-depth budget)`.
  - Each analyzed entry starts from the module's initial state. `export let m = 0; export function next2(): number { return ++m; } export function one(): number { return next2(); }` reports `next2() => 1` and `one() => 1` in either declaration order. The entry analyzed second used to see the writes of the first one (`one() => 2`, or `next2() => 2` once the two declarations are swapped). The same holds across modules: `import { bump, peek } from "./dep2"` with `export let live = 1` in `dep2.ts` reports `useBump() => 2` and `useLive() => 1`, the values of a fresh `import` before each call.
  
  A module without mutable top-level state still shares one evaluated instance per analysis round.
  
  Not covered: a mutable dependency that imports other modules, or that carries `@nudo:` directives, is not rebuilt per entry.
- 5fcaaa6: Isolate unsupported syntax locally instead of aborting whole-module analysis, and lower escape hatches to transpile time:
  
  - **Local degradation and `nudo:unsupported-syntax`**: unsupported expressions, statements, methods, fields, and declarations now degrade only their enclosing function, class member, or top-level binding to `unknown` while sibling functions and exports continue full analysis and L2 throw checking. Previously silent skips (`using` / `await using`, class `accessor` fields, decorators on classes/members/empty class expressions, merged `namespace`, and merged `enum`) now emit explicit `nudo:unsupported-syntax` warnings instead of silently dropping behavior.
  - **Transpile-time `@nudo:skip`, `// @nudo:opaque [=> T]`, and sidecar escape markers**: `@nudo:skip` and sidecar `{ skip: true }` / `{ opaque: true }` (with optional `returns`) now stub targets before body transpilation, bypassing unsupported constructs and recursion without triggering `nudo:unsupported-syntax`. Statement-level `// @nudo:opaque [=> T]` replaces an entire statement without lowering or evaluating it. `nudo contract` renders `[skip]` / `[opaque]` badges and includes `escape` in `--json`.
  - **Core annotation precision**: optional tuple elements (`[number, string?]`) include `undefined` in each tuple arm, and `AbsFacets.objKind` distinguishes `object` from `{}` for downstream consumers.
- 4201389: Purify the nudo `.d.ts` inference channel for JavaScript and enforce fail-closed TypeScript declaration authority:
  
  - **Fail-closed TypeScript `.d.ts` authority**: for `.ts` / `.mts` / `.cts` inputs under `auto` or `tsc` authority, `nudo export --format dts` relies exclusively on the TypeScript compiler and exits non-zero without writing a `.d.ts` when `typescript` cannot be resolved or declaration emit fails (instead of substituting a partial TS surface mirror). Explicit `--dts-authority nudo` and CommonJS-style TypeScript inputs remain on the pure Abs observation channel, name any TypeScript-only exports omitted from the `.d.ts` (`unpublishedExports` in `--json`), and do not fabricate an anonymous default value for `export default interface` / `export default type`.
  - **Lean JS `.d.ts` channel**: removed TS-only surface mirroring glue (`dts-surface-enum.ts`, `dts-annotation-text.ts`, namespace/type-declaration/overload mirroring, and the `nudo:dropped-type-annotation` ledger) from `@nudojs/service/emit`.
  - **JavaScript `.d.ts` inference fixes**: pure JS barrel re-exports (`import { x } from "./a"; export { x };`) are preserved instead of exiting as empty modules; plain objects with a `next` property are no longer misclassified as `IterableIterator<unknown>`; non-class object-literal method calls (`o.run()`) no longer collide with same-named top-level exports; and observed `Map` / `Set` values emit their observed generic type arguments instead of `unknown`.
- adec041: Degrade forked branches locally when an untraceable callee could mutate an outer captured binding, instead of silently leaking arm mutations across branches:
  
  - Track enclosing mutable bindings written by escaping closures (`forkCapturedMutables`) and invalidate `scopeFns` entries for reassigned or mutated function/object bindings (also indexing shorthand `{ fn }` object methods and optional member calls `o?.m()`).
  - At fork-arm emit boundaries (`if`/`else`, early-return `if`, `switch`, ternary/logical short-circuit), throw `NudoUnsupportedError` (`fork-dynamic-callee`, `fork-dynamic-callee:eval`, or `fork-callee-budget` beyond the 64-callee expansion cap) whenever an untraceable invocation appears alongside an unsnapshotted escaping-captured mutable binding; Phase 1's local degradation belt degrades only the enclosing declaration to `unknown` with a `nudo:unsupported-syntax` warning while sibling declarations stay exact.
  - Fix degraded top-level non-exported `var` re-emission so it assigns to the hoisted module binding instead of redeclaring `var` against the module hoist `let`.
- 65027ed: Close modeled host objects by their real host name set (plan decision C) instead of treating every unmodeled member as definitively missing:
  
  - New `AbsFacets.hostSurface` facet (`props` / `methods`, registered as the `props-methods` facet kind with prefix `hs`) carrying the host member names a model does not cover. The facet enters the structural key; Abs values without it keep byte-identical keys.
  - Reads of an unmodeled-but-real host member now yield `unknown`, and unmodeled-but-real host methods yield a callable unknown-signature function that records no deterministic `TypeError`; `in` reports `true` for those names. Names the host does not have still read as exact `undefined` / deterministically throw, so typos remain errors, and `Object.keys` / `Object.hasOwn` are unchanged (host members live on the prototype).
  - `scripts/gen-lib-global-types.mjs` now also emits `packages/env/src/dom-surfaces.generated.ts` (26 DOM interfaces, member names split into properties and methods from the installed `lib.dom.d.ts`; `--check` guards drift in `lint:hygiene`). `packages/env` attaches the surfaces to `document`, the web `navigator` (including `clipboard`), `history`, `location`, `performance`, `screen`, storage, `crypto` (including `subtle`), and `Event` instances; the Node `navigator` derives its surface from the running host's prototype chain, and `scripts/check-env-surface.mjs` asserts the modeled wrappers and the previously false-red members.

更早版本（68）→ [完整发布历史](./releases-history.md#pkg-core)

## @nudojs/service 1.14.1 {#pkg-service}

## 1.14.1

### Patch Changes

- 16a8a14: Root-cause fixes from the second audit pass over the 96-item bug report (gate false reds, silent wrong values, illegal JavaScript `.d.ts` products):
  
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
- 91ab474: Bound the memory of multi-file scans. Two causes made `nudo health` / `check` over a large tree grow until the V8 heap limit aborted the process (`exit 134`, no report):
  
  - A batch loop chained with `await` alone never drains the microtask queue, and V8 keeps the targets of `WeakRef`s alive until it does. The module contexts and type graphs the engine holds through weak references (live import tables, pure memo instances, class values) therefore stayed alive for the whole scan, beyond the reach of any cache release — measured: 1.3 GB still resident after a full cache reset over 200 files. The `nudo` CLI now yields to the event loop once per file; with the yield the same point holds 0.3 GB.
  - Session caches were capped by entry count only, and one package's dependency graph keeps hundreds of MB per layer. The CLI now wires a memory budget (a quarter of the V8 heap limit): before each file it checks the heap, forces a garbage collection when that looks over the budget, and at the budget releases only what the last file did not use — the parse and harvest caches, the whole-file memo of previously analysed files, and dependency modules the last analysis did not touch. Files in the same directory still share their dependency graph. Results and diagnostics are identical; each release prints one line on stderr.
  
  `NUDO_MEMORY_BUDGET_MB` overrides the budget (`0` disables it). Library hosts can wire the same budget through `setAnalysisMemoryBudget` / `onAnalysisMemoryRelease` from `@nudojs/service`.
- 2f63f5c: An `@nudo:case` expectation that nudo cannot read fails the case instead of passing it, an `async` case is judged on the awaited value, and two validator products accept the values they declare.
  
  - An expectation that cannot be parsed fails its case on every actual value. `/** @nudo:case "typo-throws" (1) => TypeError */` on a function that throws reported `✓ 1 passed` and exit code `0`. It now reports `[FAIL] boom case "typo-throws"` with `expected: <unparseable expectation — see nudo:directive-syntax>` and exit code `1`, next to the existing `nudo:directive-syntax` warning. An explicit `=> never` on a throwing function still passes. `@nudojs/parser` exports `isCaseExpectedParseFailure(abs)` for consumers that compare expectations themselves.
  - An `async` function's case is judged on the awaited value: `/** @nudo:case "twice" (2) => 4 */` on `export async function adouble(n) { return n * 2; }` passes. It failed with `expected 4, actual promise<4>`. The witness line still shows `promise<4>`.
  - The `--format standard` validator checks numeric index keys with the intended rule. For `x: { [k: number]: string }` the keys `"1"` and `"20"` are accepted (they were rejected with `expected number, got string`) and `"5d"`, `"01"`, `"-1"` and `"1.5"` are rejected (`"5d"` was accepted). For `{ [k: string]: number }` every string key is accepted, `"1"` and `"1d"` included.
  - A destructuring parameter without a contract is published by its fields. `export function opt4({ a = 1, b }: { a?: number; b: string }): number` gives `opt4Input` with the keys `a` (optional) and `b` (required): `{ b: "s" }` and `{ a: 2, b: "s" }` are accepted, `{ _p0: { b: "s" } }` and `{ b: 1 }` are rejected. The zod and standard validators used to require a `_p0` key — a name that does not occur in a call — and to reject `{ b: "s" }`.
- 5fcaaa6: Isolate unsupported syntax locally instead of aborting whole-module analysis, and lower escape hatches to transpile time:
  
  - **Local degradation and `nudo:unsupported-syntax`**: unsupported expressions, statements, methods, fields, and declarations now degrade only their enclosing function, class member, or top-level binding to `unknown` while sibling functions and exports continue full analysis and L2 throw checking. Previously silent skips (`using` / `await using`, class `accessor` fields, decorators on classes/members/empty class expressions, merged `namespace`, and merged `enum`) now emit explicit `nudo:unsupported-syntax` warnings instead of silently dropping behavior.
  - **Transpile-time `@nudo:skip`, `// @nudo:opaque [=> T]`, and sidecar escape markers**: `@nudo:skip` and sidecar `{ skip: true }` / `{ opaque: true }` (with optional `returns`) now stub targets before body transpilation, bypassing unsupported constructs and recursion without triggering `nudo:unsupported-syntax`. Statement-level `// @nudo:opaque [=> T]` replaces an entire statement without lowering or evaluating it. `nudo contract` renders `[skip]` / `[opaque]` badges and includes `escape` in `--json`.
  - **Core annotation precision**: optional tuple elements (`[number, string?]`) include `undefined` in each tuple arm, and `AbsFacets.objKind` distinguishes `object` from `{}` for downstream consumers.
- 4201389: Purify the nudo `.d.ts` inference channel for JavaScript and enforce fail-closed TypeScript declaration authority:
  
  - **Fail-closed TypeScript `.d.ts` authority**: for `.ts` / `.mts` / `.cts` inputs under `auto` or `tsc` authority, `nudo export --format dts` relies exclusively on the TypeScript compiler and exits non-zero without writing a `.d.ts` when `typescript` cannot be resolved or declaration emit fails (instead of substituting a partial TS surface mirror). Explicit `--dts-authority nudo` and CommonJS-style TypeScript inputs remain on the pure Abs observation channel, name any TypeScript-only exports omitted from the `.d.ts` (`unpublishedExports` in `--json`), and do not fabricate an anonymous default value for `export default interface` / `export default type`.
  - **Lean JS `.d.ts` channel**: removed TS-only surface mirroring glue (`dts-surface-enum.ts`, `dts-annotation-text.ts`, namespace/type-declaration/overload mirroring, and the `nudo:dropped-type-annotation` ledger) from `@nudojs/service/emit`.
  - **JavaScript `.d.ts` inference fixes**: pure JS barrel re-exports (`import { x } from "./a"; export { x };`) are preserved instead of exiting as empty modules; plain objects with a `next` property are no longer misclassified as `IterableIterator<unknown>`; non-class object-literal method calls (`o.run()`) no longer collide with same-named top-level exports; and observed `Map` / `Set` values emit their observed generic type arguments instead of `unknown`.
- dd953d6: Converge runtime validator projection policy (`guard`, `zod`, `standard`) and add an end-to-end roundtrip gate:
  
  - **Single `validator-policy` seam**: extracted `validatorAbs` in `@nudojs/service/emit` (`validator-policy.ts`, re-exported via `projection-policy.ts`) to unify input and output widening rules across guard, zod, and Standard Schema generators.
  - **Alignment and soundness fixes**: observation-derived homogeneous tuples now collapse recursively to arrays across nested objects/arrays/unions; `pred: pTrue` no longer blocks literal widening; declared return annotations carry `provenance: "declared"` so nested declared literals, declared empty tuples `[]`, and declared `bigint` literals are preserved; user-class brands project structurally instead of collapsing to `unknown`; `Map` / `Set` annotations validate collection identity and entries; and `object` vs `{}` validation distinguishes non-primitives from non-nullish values in both zod and both Standard Schema checker paths.
  - **Experimental marker and roundtrip gate**: documented `guard` / `schema` / `standard` validator outputs as experimental and added `pnpm run validator:roundtrip` (`scripts/validator-roundtrip.ts`) with a ratchet baseline verifying that generated validators accept valid runtime values and reject invalid mutations. Known limits: nested `Map`/`Set` inside compound shapes currently check identity only, and declared parameter annotations yield to observed call-site evidence when call sites are present.
- ad26852: Eliminate `nudo:missing-export` false positives on TypeScript type-only imports and re-exports:
  
  - Track pure type-space exports per evaluated module via a `WeakMap` side table (without altering the `AbsModuleExports` runtime shape), covering `export type` / `export interface` / `export declare` / `export type { ... }` / `export { type ... }` / `export default interface` and transitive `export *` / `export type *`.
  - Skip explicit `importKind`/`exportKind` `"type"` and `"typeof"` specifiers in missing-export checks, local import binding synthesis, and star-export ambiguity checks.
  - Honor TypeScript import elision for value-syntax imports (`import { SomeType } from "..."`) when the local binding has zero value-position references and is a pure type export, while continuing to report `nudo:missing-export` whenever a missing symbol or pure type is referenced as a runtime value.
- Updated dependencies [16a8a14]
- Updated dependencies [2f63f5c]
- Updated dependencies [8c7e08f]
- Updated dependencies [c42402f]
- Updated dependencies [5886ba7]
- Updated dependencies [4610f85]
- Updated dependencies [5fcaaa6]
- Updated dependencies [4201389]
- Updated dependencies [adec041]
- Updated dependencies [65027ed]
  - @nudojs/core@1.22.1
  - @nudojs/harvester@0.6.9
  - @nudojs/parser@1.5.17
  - @nudojs/env@0.5.17

更早版本（70）→ [完整发布历史](./releases-history.md#pkg-service)

## nudojs (CLI) 1.9.9 {#pkg-nudojs}

## 1.9.9

### Patch Changes

- 16a8a14: Root-cause fixes from the second audit pass over the 96-item bug report (gate false reds, silent wrong values, illegal JavaScript `.d.ts` products):
  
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
- 91ab474: Bound the memory of multi-file scans. Two causes made `nudo health` / `check` over a large tree grow until the V8 heap limit aborted the process (`exit 134`, no report):
  
  - A batch loop chained with `await` alone never drains the microtask queue, and V8 keeps the targets of `WeakRef`s alive until it does. The module contexts and type graphs the engine holds through weak references (live import tables, pure memo instances, class values) therefore stayed alive for the whole scan, beyond the reach of any cache release — measured: 1.3 GB still resident after a full cache reset over 200 files. The `nudo` CLI now yields to the event loop once per file; with the yield the same point holds 0.3 GB.
  - Session caches were capped by entry count only, and one package's dependency graph keeps hundreds of MB per layer. The CLI now wires a memory budget (a quarter of the V8 heap limit): before each file it checks the heap, forces a garbage collection when that looks over the budget, and at the budget releases only what the last file did not use — the parse and harvest caches, the whole-file memo of previously analysed files, and dependency modules the last analysis did not touch. Files in the same directory still share their dependency graph. Results and diagnostics are identical; each release prints one line on stderr.
  
  `NUDO_MEMORY_BUDGET_MB` overrides the budget (`0` disables it). Library hosts can wire the same budget through `setAnalysisMemoryBudget` / `onAnalysisMemoryRelease` from `@nudojs/service`.
- 2f63f5c: An `@nudo:case` expectation that nudo cannot read fails the case instead of passing it, an `async` case is judged on the awaited value, and two validator products accept the values they declare.
  
  - An expectation that cannot be parsed fails its case on every actual value. `/** @nudo:case "typo-throws" (1) => TypeError */` on a function that throws reported `✓ 1 passed` and exit code `0`. It now reports `[FAIL] boom case "typo-throws"` with `expected: <unparseable expectation — see nudo:directive-syntax>` and exit code `1`, next to the existing `nudo:directive-syntax` warning. An explicit `=> never` on a throwing function still passes. `@nudojs/parser` exports `isCaseExpectedParseFailure(abs)` for consumers that compare expectations themselves.
  - An `async` function's case is judged on the awaited value: `/** @nudo:case "twice" (2) => 4 */` on `export async function adouble(n) { return n * 2; }` passes. It failed with `expected 4, actual promise<4>`. The witness line still shows `promise<4>`.
  - The `--format standard` validator checks numeric index keys with the intended rule. For `x: { [k: number]: string }` the keys `"1"` and `"20"` are accepted (they were rejected with `expected number, got string`) and `"5d"`, `"01"`, `"-1"` and `"1.5"` are rejected (`"5d"` was accepted). For `{ [k: string]: number }` every string key is accepted, `"1"` and `"1d"` included.
  - A destructuring parameter without a contract is published by its fields. `export function opt4({ a = 1, b }: { a?: number; b: string }): number` gives `opt4Input` with the keys `a` (optional) and `b` (required): `{ b: "s" }` and `{ a: 2, b: "s" }` are accepted, `{ _p0: { b: "s" } }` and `{ b: 1 }` are rejected. The zod and standard validators used to require a `_p0` key — a name that does not occur in a call — and to reject `{ b: "s" }`.
- 70cb23a: `nudo init` now reports an invalid `nudo.check.profile` / `nudo.check.entryThrows` value in the baseline it writes and drops the invalid key. Previously the invalid value was kept, and the following `nudo check` failed with a config-shape error. A misspelled key name keeps the existing behaviour.
- 5fcaaa6: Isolate unsupported syntax locally instead of aborting whole-module analysis, and lower escape hatches to transpile time:
  
  - **Local degradation and `nudo:unsupported-syntax`**: unsupported expressions, statements, methods, fields, and declarations now degrade only their enclosing function, class member, or top-level binding to `unknown` while sibling functions and exports continue full analysis and L2 throw checking. Previously silent skips (`using` / `await using`, class `accessor` fields, decorators on classes/members/empty class expressions, merged `namespace`, and merged `enum`) now emit explicit `nudo:unsupported-syntax` warnings instead of silently dropping behavior.
  - **Transpile-time `@nudo:skip`, `// @nudo:opaque [=> T]`, and sidecar escape markers**: `@nudo:skip` and sidecar `{ skip: true }` / `{ opaque: true }` (with optional `returns`) now stub targets before body transpilation, bypassing unsupported constructs and recursion without triggering `nudo:unsupported-syntax`. Statement-level `// @nudo:opaque [=> T]` replaces an entire statement without lowering or evaluating it. `nudo contract` renders `[skip]` / `[opaque]` badges and includes `escape` in `--json`.
  - **Core annotation precision**: optional tuple elements (`[number, string?]`) include `undefined` in each tuple arm, and `AbsFacets.objKind` distinguishes `object` from `{}` for downstream consumers.
- 4201389: Purify the nudo `.d.ts` inference channel for JavaScript and enforce fail-closed TypeScript declaration authority:
  
  - **Fail-closed TypeScript `.d.ts` authority**: for `.ts` / `.mts` / `.cts` inputs under `auto` or `tsc` authority, `nudo export --format dts` relies exclusively on the TypeScript compiler and exits non-zero without writing a `.d.ts` when `typescript` cannot be resolved or declaration emit fails (instead of substituting a partial TS surface mirror). Explicit `--dts-authority nudo` and CommonJS-style TypeScript inputs remain on the pure Abs observation channel, name any TypeScript-only exports omitted from the `.d.ts` (`unpublishedExports` in `--json`), and do not fabricate an anonymous default value for `export default interface` / `export default type`.
  - **Lean JS `.d.ts` channel**: removed TS-only surface mirroring glue (`dts-surface-enum.ts`, `dts-annotation-text.ts`, namespace/type-declaration/overload mirroring, and the `nudo:dropped-type-annotation` ledger) from `@nudojs/service/emit`.
  - **JavaScript `.d.ts` inference fixes**: pure JS barrel re-exports (`import { x } from "./a"; export { x };`) are preserved instead of exiting as empty modules; plain objects with a `next` property are no longer misclassified as `IterableIterator<unknown>`; non-class object-literal method calls (`o.run()`) no longer collide with same-named top-level exports; and observed `Map` / `Set` values emit their observed generic type arguments instead of `unknown`.
- dd953d6: Converge runtime validator projection policy (`guard`, `zod`, `standard`) and add an end-to-end roundtrip gate:
  
  - **Single `validator-policy` seam**: extracted `validatorAbs` in `@nudojs/service/emit` (`validator-policy.ts`, re-exported via `projection-policy.ts`) to unify input and output widening rules across guard, zod, and Standard Schema generators.
  - **Alignment and soundness fixes**: observation-derived homogeneous tuples now collapse recursively to arrays across nested objects/arrays/unions; `pred: pTrue` no longer blocks literal widening; declared return annotations carry `provenance: "declared"` so nested declared literals, declared empty tuples `[]`, and declared `bigint` literals are preserved; user-class brands project structurally instead of collapsing to `unknown`; `Map` / `Set` annotations validate collection identity and entries; and `object` vs `{}` validation distinguishes non-primitives from non-nullish values in both zod and both Standard Schema checker paths.
  - **Experimental marker and roundtrip gate**: documented `guard` / `schema` / `standard` validator outputs as experimental and added `pnpm run validator:roundtrip` (`scripts/validator-roundtrip.ts`) with a ratchet baseline verifying that generated validators accept valid runtime values and reject invalid mutations. Known limits: nested `Map`/`Set` inside compound shapes currently check identity only, and declared parameter annotations yield to observed call-site evidence when call sites are present.
- Updated dependencies [16a8a14]
- Updated dependencies [91ab474]
- Updated dependencies [2f63f5c]
- Updated dependencies [8c7e08f]
- Updated dependencies [c42402f]
- Updated dependencies [5886ba7]
- Updated dependencies [4610f85]
- Updated dependencies [5fcaaa6]
- Updated dependencies [4201389]
- Updated dependencies [dd953d6]
- Updated dependencies [adec041]
- Updated dependencies [65027ed]
- Updated dependencies [ad26852]
  - @nudojs/core@1.22.1
  - @nudojs/service@1.14.1
  - @nudojs/harvester@0.6.9
  - @nudojs/parser@1.5.17
  - @nudojs/env@0.5.17

更早版本（67）→ [完整发布历史](./releases-history.md#pkg-nudojs)

## @nudojs/parser 1.5.17 {#pkg-parser}

## 1.5.17

### Patch Changes

- 2f63f5c: An `@nudo:case` expectation that nudo cannot read fails the case instead of passing it, an `async` case is judged on the awaited value, and two validator products accept the values they declare.
  
  - An expectation that cannot be parsed fails its case on every actual value. `/** @nudo:case "typo-throws" (1) => TypeError */` on a function that throws reported `✓ 1 passed` and exit code `0`. It now reports `[FAIL] boom case "typo-throws"` with `expected: <unparseable expectation — see nudo:directive-syntax>` and exit code `1`, next to the existing `nudo:directive-syntax` warning. An explicit `=> never` on a throwing function still passes. `@nudojs/parser` exports `isCaseExpectedParseFailure(abs)` for consumers that compare expectations themselves.
  - An `async` function's case is judged on the awaited value: `/** @nudo:case "twice" (2) => 4 */` on `export async function adouble(n) { return n * 2; }` passes. It failed with `expected 4, actual promise<4>`. The witness line still shows `promise<4>`.
  - The `--format standard` validator checks numeric index keys with the intended rule. For `x: { [k: number]: string }` the keys `"1"` and `"20"` are accepted (they were rejected with `expected number, got string`) and `"5d"`, `"01"`, `"-1"` and `"1.5"` are rejected (`"5d"` was accepted). For `{ [k: string]: number }` every string key is accepted, `"1"` and `"1d"` included.
  - A destructuring parameter without a contract is published by its fields. `export function opt4({ a = 1, b }: { a?: number; b: string }): number` gives `opt4Input` with the keys `a` (optional) and `b` (required): `{ b: "s" }` and `{ a: 2, b: "s" }` are accepted, `{ _p0: { b: "s" } }` and `{ b: 1 }` are rejected. The zod and standard validators used to require a `_p0` key — a name that does not occur in a call — and to reject `{ b: "s" }`.
- 5fcaaa6: Isolate unsupported syntax locally instead of aborting whole-module analysis, and lower escape hatches to transpile time:
  
  - **Local degradation and `nudo:unsupported-syntax`**: unsupported expressions, statements, methods, fields, and declarations now degrade only their enclosing function, class member, or top-level binding to `unknown` while sibling functions and exports continue full analysis and L2 throw checking. Previously silent skips (`using` / `await using`, class `accessor` fields, decorators on classes/members/empty class expressions, merged `namespace`, and merged `enum`) now emit explicit `nudo:unsupported-syntax` warnings instead of silently dropping behavior.
  - **Transpile-time `@nudo:skip`, `// @nudo:opaque [=> T]`, and sidecar escape markers**: `@nudo:skip` and sidecar `{ skip: true }` / `{ opaque: true }` (with optional `returns`) now stub targets before body transpilation, bypassing unsupported constructs and recursion without triggering `nudo:unsupported-syntax`. Statement-level `// @nudo:opaque [=> T]` replaces an entire statement without lowering or evaluating it. `nudo contract` renders `[skip]` / `[opaque]` badges and includes `escape` in `--json`.
  - **Core annotation precision**: optional tuple elements (`[number, string?]`) include `undefined` in each tuple arm, and `AbsFacets.objKind` distinguishes `object` from `{}` for downstream consumers.
- Updated dependencies [16a8a14]
- Updated dependencies [8c7e08f]
- Updated dependencies [c42402f]
- Updated dependencies [5886ba7]
- Updated dependencies [5fcaaa6]
- Updated dependencies [4201389]
- Updated dependencies [adec041]
- Updated dependencies [65027ed]
  - @nudojs/core@1.22.1

更早版本（67）→ [完整发布历史](./releases-history.md#pkg-parser)

## @nudojs/lsp 1.11.1 {#pkg-lsp}

## 1.11.1

### Patch Changes

- 5fcaaa6: Isolate unsupported syntax locally instead of aborting whole-module analysis, and lower escape hatches to transpile time:
  
  - **Local degradation and `nudo:unsupported-syntax`**: unsupported expressions, statements, methods, fields, and declarations now degrade only their enclosing function, class member, or top-level binding to `unknown` while sibling functions and exports continue full analysis and L2 throw checking. Previously silent skips (`using` / `await using`, class `accessor` fields, decorators on classes/members/empty class expressions, merged `namespace`, and merged `enum`) now emit explicit `nudo:unsupported-syntax` warnings instead of silently dropping behavior.
  - **Transpile-time `@nudo:skip`, `// @nudo:opaque [=> T]`, and sidecar escape markers**: `@nudo:skip` and sidecar `{ skip: true }` / `{ opaque: true }` (with optional `returns`) now stub targets before body transpilation, bypassing unsupported constructs and recursion without triggering `nudo:unsupported-syntax`. Statement-level `// @nudo:opaque [=> T]` replaces an entire statement without lowering or evaluating it. `nudo contract` renders `[skip]` / `[opaque]` badges and includes `escape` in `--json`.
  - **Core annotation precision**: optional tuple elements (`[number, string?]`) include `undefined` in each tuple arm, and `AbsFacets.objKind` distinguishes `object` from `{}` for downstream consumers.
- Updated dependencies [16a8a14]
- Updated dependencies [91ab474]
- Updated dependencies [2f63f5c]
- Updated dependencies [8c7e08f]
- Updated dependencies [c42402f]
- Updated dependencies [5886ba7]
- Updated dependencies [5fcaaa6]
- Updated dependencies [4201389]
- Updated dependencies [dd953d6]
- Updated dependencies [adec041]
- Updated dependencies [65027ed]
- Updated dependencies [ad26852]
  - @nudojs/core@1.22.1
  - @nudojs/service@1.14.1
  - @nudojs/parser@1.5.17

更早版本（71）→ [完整发布历史](./releases-history.md#pkg-lsp)

## @nudojs/env 0.5.17 {#pkg-env}

## 0.5.17

### Patch Changes

- 4610f85: The Node and Web environments model host members that `nudo check` used to report as a definite throw.
  
  - `process` has the full `EventEmitter` method set: `process.listenerCount("x")` gives `number`; it was `never` with a definite `TypeError`. `new EventEmitter()` also has `setMaxListeners`, `getMaxListeners`, `prependListener`, `prependOnceListener` and `rawListeners`.
  - `process` has `report`, `config`, `allowedNodeEnvironmentFlags`, `debugPort`, `sourceMapsEnabled`, `threadCpuUsage`, the uncaught-exception capture callbacks, the uid/gid group and `finalization`; `process.release` has `sourceUrl` and `headersUrl`. `process.report.getReport()`, `process.config.variables`, `process.getuid()` and `process.allowedNodeEnvironmentFlags.has(…)` are calls again instead of `never throws TypeError`.
  - The Web environment has the `MutationObserver`, `ResizeObserver`, `ReportingObserver` and `Notification` constructors: `new MutationObserver(() => {})` gives `MutationObserver`; it was `never` with a definite `ReferenceError`.
  - `process`, `process.release`, the `EventEmitter` instance and the observer instances are open objects. A member the environment does not model reads as `unknown` with `nudo:unknown-inference` (warning) instead of `undefined`: `process.traceDeprecation("a", "b")` gives `unknown` (it was `never throws TypeError`), `typeof process.report` is `"object"`, and `process.browser ? "browser" : "node"` keeps both arms.
  - `scripts/check-env-surface.mjs` runs in `lint:hygiene`. It fails when `eventEmitterShape` or `process` lacks a public method of the running Node's `EventEmitter.prototype`, when one of these objects is declared closed, when `process` lacks a core member or `process.release` lacks a key of the running Node, or when `webGlobals` lacks an `*Observer` global or `Notification` declared by `lib.dom.d.ts`.
  
  Not changed: the other host objects (`document`, `navigator`, `performance`, `crypto.subtle`, the Node module namespaces) stay closed. A member they do not model still reads as `undefined`, and a call on it is still a definite `TypeError`.
- 65027ed: Close modeled host objects by their real host name set (plan decision C) instead of treating every unmodeled member as definitively missing:
  
  - New `AbsFacets.hostSurface` facet (`props` / `methods`, registered as the `props-methods` facet kind with prefix `hs`) carrying the host member names a model does not cover. The facet enters the structural key; Abs values without it keep byte-identical keys.
  - Reads of an unmodeled-but-real host member now yield `unknown`, and unmodeled-but-real host methods yield a callable unknown-signature function that records no deterministic `TypeError`; `in` reports `true` for those names. Names the host does not have still read as exact `undefined` / deterministically throw, so typos remain errors, and `Object.keys` / `Object.hasOwn` are unchanged (host members live on the prototype).
  - `scripts/gen-lib-global-types.mjs` now also emits `packages/env/src/dom-surfaces.generated.ts` (26 DOM interfaces, member names split into properties and methods from the installed `lib.dom.d.ts`; `--check` guards drift in `lint:hygiene`). `packages/env` attaches the surfaces to `document`, the web `navigator` (including `clipboard`), `history`, `location`, `performance`, `screen`, storage, `crypto` (including `subtle`), and `Event` instances; the Node `navigator` derives its surface from the running host's prototype chain, and `scripts/check-env-surface.mjs` asserts the modeled wrappers and the previously false-red members.
- Updated dependencies [16a8a14]
- Updated dependencies [8c7e08f]
- Updated dependencies [c42402f]
- Updated dependencies [5886ba7]
- Updated dependencies [5fcaaa6]
- Updated dependencies [4201389]
- Updated dependencies [adec041]
- Updated dependencies [65027ed]
  - @nudojs/core@1.22.1

更早版本（67）→ [完整发布历史](./releases-history.md#pkg-env)

## @nudojs/harvester 0.6.9 {#pkg-harvester}

## 0.6.9

### Patch Changes

- 16a8a14: Root-cause fixes from the second audit pass over the 96-item bug report (gate false reds, silent wrong values, illegal JavaScript `.d.ts` products):
  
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
- Updated dependencies [16a8a14]
- Updated dependencies [2f63f5c]
- Updated dependencies [8c7e08f]
- Updated dependencies [c42402f]
- Updated dependencies [5886ba7]
- Updated dependencies [4610f85]
- Updated dependencies [5fcaaa6]
- Updated dependencies [4201389]
- Updated dependencies [adec041]
- Updated dependencies [65027ed]
  - @nudojs/core@1.22.1
  - @nudojs/parser@1.5.17
  - @nudojs/env@0.5.17

更早版本（67）→ [完整发布历史](./releases-history.md#pkg-harvester)

## vite-plugin-nudo 0.7.10 {#pkg-vite-plugin}

## 0.7.10

### Patch Changes

- Updated dependencies [16a8a14]
- Updated dependencies [91ab474]
- Updated dependencies [2f63f5c]
- Updated dependencies [8c7e08f]
- Updated dependencies [c42402f]
- Updated dependencies [5886ba7]
- Updated dependencies [5fcaaa6]
- Updated dependencies [4201389]
- Updated dependencies [dd953d6]
- Updated dependencies [adec041]
- Updated dependencies [65027ed]
- Updated dependencies [ad26852]
  - @nudojs/core@1.22.1
  - @nudojs/service@1.14.1

更早版本（70）→ [完整发布历史](./releases-history.md#pkg-vite-plugin)

## nudo-vscode 0.3.7 {#pkg-vscode}

## Unreleased

- Settings wiring is real now: `nudo.analysis.mode` is forwarded to the language server as `initializationOptions` and re-pushed on `workspace/didChangeConfiguration` (only for `nudo.*` changes). Priority: an explicit project `package.json#nudo.analysis.mode` always wins; the VS Code setting only provides the default when the project does not set it (also stated in the setting description). `nudo.coexistence.suggestMuteTsValidation` is consumed extension-side: when false, `Nudo: Apply coexistence settings` no longer offers the tsserver mute suggestion — only the guide link.
- Case highlight decorations now parse via `@nudojs/parser` (`parse` + `extractDirectivesQuiet`, the same `@nudo:case` grammar as the server) instead of a parallel regex implementation in the extension; pure span computation lives in `src/case-decorations.ts` (unit-tested), the extension only maps spans to `vscode.Range`.
- Bundle fix: `tsup` auto-externalized `dependencies`, so `out/extension.js` shipped unresolvable `require("vscode-languageclient/node")` (and would have for the new `@nudojs/parser`) while the vsix excludes `node_modules/`. `tsup.config.ts` now bundles both into the self-contained `out/extension.js`.

更早版本（3）→ [完整发布历史](./releases-history.md#pkg-vscode)

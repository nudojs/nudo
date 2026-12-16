# @nudojs/core

## 1.23.0

### Minor Changes

- 30ea366: 在共享语义决策层上重建生态投影面，并把独立迁移工具从核心 CLI 拆出。
  
  - **共享语义层**：contract / entry-evidence / widen / tuple / optional 决策收口到 core/service 的共享语义模块；`@nudojs/service/emit` 导出 `resolveEntrySemantics`、`resolveEntrySemanticsForContract`、`resolveEntryAbs`、`resolveEntryEvidence`、`widenForSite` 及相关语义类型，`nudo check`、`nudo export --format dts` 与三个运行时校验器投影消费同一套决策。`@nudojs/core` 与 `@nudojs/parser` 新增 `StripOptions` 类型导出。`@nudojs/service/emit` 旧的校验器生成器（`absToSchemaSource`、`absToStandardSchemaFunction`、`generateGuardFunctionFromAbs` 及 `projection-policy` 导出）移除。
  - **校验器投影包**：新增独立 0.x 包 `@nudojs/guard`（`projectGuard`）、`@nudojs/schema`（`projectSchema`，zod 方言）与 `@nudojs/standard`（`projectStandard`），由 `nudo export --format guard|schema|standard` 消费。投影格式支持 `--include-return on|off`（`schema` 支持 `--dialect zod`），CLI 对投影诊断 fail-closed；`--out` 写出 `<stem>.nudo.guard.js` / `<stem>.nudo.schema.js` / `<stem>.nudo.standard.js`。`nudo export --format all` 不再提供（每次调用只跑一个格式）。
  - **独立迁移工具**：新增 `@nudojs/migrate`，提供 `nudo-migrate plan|apply|verify` CLI；`nudojs` 移除旧的 `nudo migrate` 动词（原 status/strip/verify/retire 实现退役）。默认 `nudo export --format dts` 与既有声明权威/有效性闸门口径不变。
  
  兼容性：运行时校验器改由独立 `@nudojs/guard` / `@nudojs/schema` / `@nudojs/standard` 包提供，`@nudojs/service/emit` 不再导出旧生成器；生成文件后缀从 `.nudo.guard.ts` / `.nudo.schema.zod.ts` / 每函数 `.nudo.standard.ts` 改为 `.nudo.guard.js` / `.nudo.schema.js` / 每源文件 `.nudo.standard.js`，请更新 import 与产物 glob；不再支持 `--format all`，每个格式单独调用 `nudo export`。TypeScript 迁出流程从 `nudo migrate status|strip|verify|retire` 改为独立 `nudo-migrate plan|apply|verify`（adoption 本身不要求迁移）。投影诊断按 fail-closed 处理：不支持的条目退出码 `1` 且不打印/不写产物（不需要返回值校验时可用 `--include-return off`）。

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

## 1.22.0

### Minor Changes

- 4a98fb7: Second pass of the root-cause eradication plan (type annotations, declared returns, entry census, symbol face), plus the engine failures it exposed when nudo checks its own source.
  
  - `@nudojs/core`: every type-annotation input maps through one bounded node fold. Type text is parsed to a type node and folded by the same mapper; the regex text parser and its helpers (`mapTsType` text path, `resolveNamedTypeText`, `splitTypeArgs`) are gone. Recursive named types no longer blow the stack or the heap: unfolding is bounded (depth 32, 8 unfold levels, 128 nodes per declaration, 32768 per mapping — a declared domain is an evaluation input, and the engine's cost on a domain grows faster than linearly with its size) and a cut surfaces as the new `nudo:type-expansion-truncated` diagnostic (info, names the declaration; `@nudo:budget` does not apply). Text the parser rejects maps to `undefined` instead of a guess; generic aliases bind their type arguments.
  - `@nudojs/core`: an entry parameter whose declared domain was cut prints its annotation (`thisVal: Abs`) in the signature line, the may-throw `actual` line and JSON `paramTypes`, instead of the truncated unfolding.
  - `@nudojs/core`: `TsTypeRefs` — a structural walker over the `TSType` tree answering which names an annotation references (type position, value position, computed-key roots, annotation-own type params), plus `tsTypeParamsOfText`. Exposed on `@nudojs/core/internal`.
  - `@nudojs/core`: the semantic index is the only source of callable entries and of the binding face. `entryInfos` carries nodes and 13 entry forms with a structural `exported` field; assignment chains, inherited methods of exported base classes and CJS object-literal export members are registered. The index also records declaration order, scope frames, name occurrences and local export specifiers. `listTopFunctions`, `listClassEntryNames`, `SUPPLEMENTARY_ENTRY_FORMS`, `literalConstValuesOf` and `memberKeyNameOf` are removed from `@nudojs/core/internal`.
  - `@nudojs/core`: runtime-name hygiene covers every compile-exec unit (module, function body, expression). A user identifier that collides with an injected runtime name (`$add`, `NudoThrow`, `isDefinitelyTrue`, …) resolves to the user's binding; text and keys that merely mention the name are untouched; emitted module text is byte-identical when nothing collides. Host exceptions at the export-call boundary settle as `result=unknown` plus a throws payload instead of escaping the analysis. `snapshotAbs` is cycle-safe: self-referential iterator types no longer raise `RangeError`.
  - `@nudojs/core`: a value's union of possible values is bounded at 256 distinct members. A wider union is widened to `unknown#opaque` and reported as the new `nudo:union-truncated` diagnostic (info, names the observed width; the bound is not adjustable and `@nudo:budget` does not apply). Nothing bounded union width before: code whose set of possible results doubles per recursion level — a visitor recursing into every key of an object, string folding over a tree — grew its unions until the host's spread-argument limit threw `RangeError` inside `makeSum`, which the evaluation boundary caught by accident. `getAbsCallBudgetStats()` and the check JSON `budget` block gain `unionTruncated`, `unions` and `maxUnions`, folded into `truncated`.
  - `@nudojs/core`: `parseSource` keys its AST cache by filename class instead of re-deriving module/script from the whole source on every call, and budgets the cache by total source characters (16M, at most 256 entries) instead of 16 entries, so a dependency graph of 70–80 modules no longer thrashes it.
  - `@nudojs/core`: import bindings register a slot; a live-import refresh probes slots by identity and re-reads only the bindings whose export changed. Before, every call boundary re-read every import of every live module (`exec/class/super.ts`: 359M binding reads in 150 s; `refreshLiveImports` was 62% of the run, now 21%). Generated module text carries a setter per binding and the runtime import marker protocol gains the 12th host-injected name, `__nudoLiveExport`. Import bindings no longer go stale when the refresh state has been garbage-collected.
  - `@nudojs/service`: publishability of a declared-return annotation is one decision (`annotationVerdict`) on core's structural walker. A bare reference to a generic with a required type parameter (`make(): Box`) is no longer published verbatim: it falls back to the observed type with a `nudo:dropped-type-annotation` ledger that names the generic. Namespace roots, annotation-own type params, mapped types and index signatures publish verbatim; class-member ledgers use the census name; `dtsModuleSurface(source, filePath)` reads the imported module's export surface. The service entry census and the CJS object-export member dispatch read the semantic index.
  - `@nudojs/service`: annotations on object-literal member functions are published verbatim. Symbol-keyed methods follow the same rule as string-keyed ones (the return annotation wins over the rendering of its mapped Abs — `[Symbol.iterator](): Iterator<number>` used to come out as `IterableIterator<unknown>` or worse). Member parameters filled from an annotation print the annotation instead of a structural rendering: `m(x: Iterator<number>)` was published as `(x: unknown)`, `readonly number[]` lost `readonly`, `Date` / `Map` / `Set` were expanded to structural types.
  - `@nudojs/service`: the dependency module graph is composed once per analysis (`runWithEvalGraphScope`) instead of once per entry case; inside a walk each dependency is parsed once and each dependency's content hash is computed at most once (`collectMissingExportIssues` accepts the parsed AST). The session module cache keeps its contract: cycle members and their dependents are reused within one analysis only, not across analyses.
  - `@nudojs/service`: `evalAbsModuleGraph` no longer bounds load-chain depth by default (it was 16). A chain is followed to its end and only an import cycle stops loading; `AbsGraphOptions.maxDepth` still truncates and reports `nudo:module-depth` when a host passes it. A chain's depth is the longest path from one entry to a module, not a property of the module, so with a bound a module was typed precisely or as `unknown` depending on which file had been checked first in the same process. On nudo's own source the longest chain is 17: `descriptor.ts` alone reported 36 `nudo:module-depth` warnings and now reports none, and reports 24 `nudo:module-cycle` instead of 12 (the depth cut used to break those cycles before they closed). Checking `descriptor.ts` and `enum-entries.ts` in either order now yields identical diagnostics. Cost: `descriptor.ts` 56 s → 62 s, `enum-entries.ts` 8 s → 23 s, `super.ts` 20 s → 35 s.
  - `@nudojs/lsp`: the module symbol table is a projection of the semantic index. `...rest` and `accessor #x` have definitions; `import.meta` / `new.target` sub-identifiers and non-computed member keys are no longer references.
  - `@nudojs/core`: reads past the fixed prefix of a trailing-rest tuple follow the rest element domain. `t[1]` on `[number, ...string[]]` was exact `undefined`, which made `t[1].length` report a false L2 `nudo:entry-may-throw` even under `if (t.length > 1)`; it is now `string | undefined` (present-then-tail), and the guarded form narrows to `string`. One shared helper (`exec/runtime/containers/tuple-view.ts`: `tupleView`, `tupleElementAt`) now serves index reads, spread, `for-of`, the array methods, destructuring and the `Object` / `JSON` / `Reflect` builtins — about 30 sites that each bounded by `elements.length` before. A fixed-length tuple behaves exactly as before. Also fixes `splice` with inserted items dropping those items from the element domain (it affected fixed tuples too).
  - `@nudojs/core`: `localNamedExports` is a projection of the semantic index export facts. The hand-written scanner is gone (820 → 413 lines; one carve-out for `export namespace`). Behaviour where the old scan was wrong is corrected: a computed key no longer exports the key *variable* name (`const k = "a"; module.exports = { [k]: fn }` exported `k`); `{ default: fn }` exports `default` not `fn`; a bare `exports = {…}` (which in Node does not rebind `module.exports`) no longer exports anything; `exports[\`a\`] = fn` and class-value methods (`exports.X = X` ⇒ `X.m`) are now on the export face, matching what `check` already enforced. New index fact `exportedObjectMembers` (last-wins member keys of each export-reachable object literal).
  - `@nudojs/core`: a dynamic computed key on an exported callable is an explicit `nudo:unnamed-entry` (info) instead of silence. `module.exports = { [k]: fn }` with a non-literal `k` used to report `0 fn` with nothing pointing at the missing entry. `var` declarations bind in the nearest function/module scope regardless of block nesting in the index (`Frame.varScope`), so the symbol face and the LSP see them where the language puts them.
  - `@nudojs/core`: overload signatures reach the entry parameter domain. `function pick(x: string): string; function pick(x: number): number; function pick(x: any)` gave `x: any` — identical to the same function without overloads; the parameter domain is now `string | number` per position (optional positions join `undefined`, rest positions join the element domain). Return types are not merged.
  - `@nudojs/core`: block-nested module-level `var` bindings reach the entry face. `if (c) { var f = function (a) { return a.x; }; } export { f }` reported `0 fn · OK` — a genuine false green; the entry face now reads it from `entryInfos[].node`, and the class census in the dts face reads the same index table instead of walking `program.body`.
  - `@nudojs/core`: anonymous default exports carry no placeholder local in the semantic index. `function _default() { return 1; } export default { a: 1 }` made the index mark the private helper as an exported entry, `nudo check` print `_default() => 1` as the only function and `nudo export --format dts` publish `declare const _default: () => unknown; export { _default as default }` for a module that exports `{ a: 1 }`.
  - `@nudojs/lsp`: four rename / reference faces are index queries instead of Babel scope walks — private-member references, export-name conflicts, the three `bindingNameConflict` arms (same-scope redeclaration, inner shadow capture, outer capture) and binding references (which also gained the occurrence parent context the shorthand-key metadata needs). An A/B run over 465 fixtures / 5163 cursor positions: rename targets identical, and 438 reference/conflict records differ only where the old implementation was wrong — an unaliased `import { x }` returned no binding at all (405 records), assignment destructuring targets were dropped so renames left them stale (13), a duplicate `var` declarator was missed (6), shorthand-key metadata was missing for default-value and nested patterns (10), and a function declaration's own name aliasing into the function scope produced a false same-scope conflict (4).
  - `@nudojs/service`: class field annotations that cannot be honoured reach the dropped-annotation ledger like return annotations do; a qualified return type that names a bare generic (`(): N.Box` with `Box<T>`) is unpublishable with the same rule as the unqualified spelling.
  - `@nudojs/core`: an anonymous default export carries no declared local in the semantic index — the slot's `local` is the new `NO_LOCAL` (`""`, typed `LocalBinding | typeof NO_LOCAL`), as for re-exports and anonymous default functions / classes. A module binding named `_default` was marked exported and enforced as an entry (false `nudo:entry-may-throw`), and published as the default's type; `localNamedExports` also no longer needs its exact-name workaround, which had dropped a literal `export default _default` (that file published no declarations at all).
  - `@nudojs/service` / `nudojs`: the dts face and the `nudo export` stdout flattener synthesise the anonymous default's local name from the names the emitted module actually declares (`_default`, `_default_1`, …; `anonDefaultLocalName` on `@nudojs/service/emit`), so it never aliases a real binding, a private `_default` does not force a rename, and a coexisting exported `_default` gets `_default_1`. Output is byte-identical when `_default` is free.
  - `@nudojs/lsp`: the method face is an index projection too. Three additive index facts carry what the Babel scope walk provided — `declarationInits` (the `VariableDeclarator` of each declarator binding, so "is this binding initialised with a function / class / object literal" is answerable), `memberAccesses` (non-computed property identifiers that are not calls) and `ownerFacts` (classes and identifier-bound object literals with their method / data members, source order). `isMethodLikeValue`, `ownerFromBinding`, `resolveReceiverOwner`, `collectMethodOwners`, `scanMethodReferences`, `namespaceMemberReferences`, `isMemberAccessAt` and the member-conflict queries read them; `collectMethodOwners` is gone; `symbols.ts` has no `scope.getBinding` left. An A/B run over 465 fixtures / 5164 positions (identifier lookup, rename target, references, conflicts, member access, method references, ambiguity, namespace) shows zero differences. Four Babel sites remain by design: the cursor scan that must also hit property keys / labels / import-export sides, `ownerOfMethodKey`'s grandparent chain, `buildRenameEdits`' edit-range surgery, and `findIdentifierAtPosition`.
  - `@nudojs/core`: sum joins stop recomputing a structural key per member per join. `joinValuesFold` memoises `sumDedupeKey` for the duration of one fold (cleared at `evalGetterDomain`, the only join path that runs user code), and `makeSum(a, a)` returns `a` for non-sum operands. The abstract `Map`'s unknown-key channel is an immutable chunk chain instead of an array copied wholesale on every fork arm, and it is bounded at 131072 entries — past that it widens to `unknown` (a fresh value is never dropped; same discipline as `MAX_UNION_WIDTH`). Measured: `algebra/leq.ts` in default mode ran out of memory after 222 s with no report and now finishes in 2.9 s with a real one; with module loading 5.8 s → 3.3 s. Byte-identical `check --json` on 332 of 333 corpus files (the 333rd is `leq.ts` itself, which had no baseline).
  - `@nudojs/core`: fork arms stop paying for bookkeeping they do not need. Measurement first: analysing `contract/ts-type-refs.ts` copies 32.4 M Abs nodes across 27 fork arms, but only **0.078 %** of them are ever written — so copy-on-write would pay, except the write paths cannot be fenced in one place (`setSlot`, `collections.ts`, `regexp-runtime.ts`, `refineFnReturnType`, `invoke-arr.ts`, and slot objects mutated in place). Every shape therefore stays eagerly copied and only provably immutable payloads are shared (`params` / `optionalParams` arrays, `facets`, fn-impl descriptors, invariant records); the fn impl and invariant record moved from "one `WeakMap.set` per copy" to "one per shape" (`attachFnImpl` alone was 25–30 % of the profile, 21.8 M sets), and `argsSnapshot` is taken only when a truncation collector is installed. The fn impl lives on the **Abs object** as a non-enumerable symbol with a shape mirror — on the shape alone it was lost by the 39 `a.shape = {…}` replacements in the repo (`envFn` is one; it turned 47 env tests red before the fix). Measured: `ts-type-refs.ts` with module loading 82 s → 18.6 s (three runs 18.49 / 18.69 / 18.93), default mode 4.8 s → 2.7 s, same analysis result (`errors=3 issues=31`); corpus parity 333/333 byte-identical; no guard-rail file slower by more than 20 %.
  - Measured with `nudo check --profile strict` on nudo's own source, default Node heap: `builtins/object/descriptor.ts` ran out of memory after 408 s without a report (12 GB heap: 900 s, still no report) and now finishes in 57 s; the `builtins/object` directory timed out at 600 s and now takes 84 s; `exec/class/super.ts` 264 s → 20 s; `exec/rt.ts` 34 s → 7 s; `algebra/pred.ts` 20 s → 1.7 s; `algebra/term.ts` 8 s → 7.6 s; `algebra/contract/contract-face.ts` (with module loading) heap overflow → 1.9 s; `algebra/leq.ts` (default mode) heap out of memory after 222 s → 2.9 s. `algebra/key/load-deps-fp.ts` regressed to 90 s / 99 s (default / with module loading) because its recursive declared domain became injectable; the union bound brings it to 6.3 s / 7.1 s (main: 0.46 s / 2.3 s). Per file over the 273 non-test files of `packages/core/src`, in both modes, no file is slower than on main by more than noise except that one.
  - Known limitation: budget telemetry (fork counts, an individual call-cycle info) still shifts with which files were checked earlier in the same process, because dependency module instances are reused across analyses. Report *content* no longer depends on check order (load-chain depth is unbounded, see above), but this telemetry does.
  - Known limitation: the slot table and the entry table are still two tables. `const k = "a"; module.exports = { [k]: fn }` is an entry (`nudo check` sees it) but has no export slot (`nudo export --format dts` reports no exported declarations). `exportedObjectMembers` exposes only the initial literal's keys. `localNamedExports` keeps one hand-written scanner for the `export namespace NS { export const x }` form (TS only; no occurrences in the JS corpora).
  - Known limitation: `findEntryDecl` recovers line numbers for named bindings only (function / function-value / class / class-value, including block-nested `var`); diagnostics for class methods, object members, destructured bindings and CJS slots still render without a line number.

### Patch Changes

- 2188497: A class getter is a function entry on every face that lists functions; a setter is not.
  
  - `nudo check` lists a getter as `Owner.key` with no parameters, and its row is the result of reading the property: `class Acct { get balance() { return "not-a-number"; } }` gives `Acct.balance() => "not-a-number"`. The getter was missing from the signature face, so a contract written for it was never enforced and the check stayed green.
  - A sidecar contract binds to a getter in both spellings — class bag `Acct = { balance: fn({}, number()) }` and flat key `Acct_balance = fn({}, number())` — and is enforced: the getter above is reported as `nudo:constraint-violated` and the exit code is `1`, the same as for a method.
  - An inherited getter and a static getter are entries too: `class Sav extends Acct {}` gets `Sav.balance`, and `static get tag()` is `Acct.tag`. The receiver is an instance built from the constructor's parameter annotations, as for class methods.
  - `nudo test`, `nudo contract --draft` and the declarations that nudo infers (`nudo export --format dts` for a JavaScript input, and for a TypeScript input under `--dts-authority nudo`) include the getter. In the declarations the `Case:` line is attached to the `get` line, and a getter inherited from a base class is not declared a second time in the subclass.
  - A setter shares its property name with the getter, so it is not an entry and its parameter is not constrained by a contract. A sidecar key that names an accessor which has a setter and no getter is reported instead of being ignored: a new warning `nudo:contract-setter-only`, `[WARNING] sidecar './acct.nudo.js' constrains 'Acct.limit', a setter-only accessor — setters are not entries (a getter is), so this contract is not enforced`. It does not change the exit code.
  - An accessor of an object literal (`export const api = { get x() { … } }`) is still not an entry.
  
  Unchanged: for a TypeScript input under the default `--dts-authority auto` the declaration text comes from the TypeScript compiler and is byte-for-byte the same.
- 6bdd498: `nudo check` no longer reports false errors on TypeScript annotations that are valid for `tsc`: host types from the TypeScript standard library, construct signatures, iteration protocol members and `typeof` on host globals.
  
  - Type annotations naming standard library types that have a runtime brand (`Uint8Array` and the other typed arrays, `ArrayBuffer`, `SharedArrayBuffer`, `DataView`, `URL`, `URLSearchParams`, `TextDecoder`, `TextEncoder`, `RegExp`, `TypeError` and the other `Error` subclasses) are brand instances now. Their standard data slots read as abstract domains (`u.length` on a `Uint8Array` parameter is `number`, was `any`; `[...u]` is `number[]`; `e.encoding` on a `TextEncoder` parameter is `string` and `e.encode(s)` is a `Uint8Array`), and the parameter is published under its own name (`r: RegExp`) instead of an expanded object type. `s.match(r)` / `s.replace(r, …)` / `s.replaceAll(r, …)` / `s.split(r)` / `s.search(r)` with a `RegExp` parameter no longer report `nudo:entry-may-throw`. `s.matchAll(r)` still may throw, as it does at runtime when the pattern has no `g` flag.
  - Standard library interfaces without a runtime model (`HTMLElement`, …) map to an open object: the annotation resolves and the parameter does not report `nudo:entry-may-throw`; member reads are `unknown`. A name that the standard library does not declare (`Uint9Array`) is still reported as `nudo:annotation-unresolved`. The list of names is generated from `typescript/lib/lib.*.d.ts` by `scripts/gen-lib-global-types.mjs` and checked by `lint:hygiene`.
  - An interface member `new (x: number): T` is a construct signature, not a method called `new`: `new c(1)` has the declared instance type instead of a definite `TypeError`. A value with only a construct signature (the function type `new (x: number) => T` as well) throws a definite `TypeError` when it is called without `new`.
  - `[Symbol.iterator](): Iterator<T>` and `[Symbol.asyncIterator](): AsyncIterator<T>` members of an object type are part of the mapped value. `for…of` over a parameter of such a type no longer reports a `TypeError`, and `for await` over it yields the declared element type instead of `T | string`.
  - The iterable and async-iterable standard library generics carry their element domain: `for…of` over a `Generator<number>` parameter yields `number`, `[...xs]` is `number[]`, and `for await` over an `AsyncGenerator<number>` yields `number`. This includes types whose element type is fixed by the library (`DOMTokenList` yields `string`).
  - `typeof console` and `typeof parseInt` in a parameter position resolve: an object-valued global is an open object and a function-valued global is `any`. They are no longer reported as `nudo:annotation-unresolved`. A global that neither the module nor the standard library declares is still unresolved.
  - A module-level `const` wrapped in `as const`, `as T`, `satisfies T` or `!` can be used in `typeof X`.
  
  Unchanged: a template literal type is still widened to `string` on the inference side, so a parameter annotated `` `u${number}` `` accepts every `string`; see `docs/design/limitations.md`.
- 735d8a2: `nudo check` and `export --format dts` on a file that imports `typescript` complete in about 19 s / 2.7 GB instead of being killed for running out of memory.
  
  - A harvested interface instance now carries its identity on the brand shape: `qid` (package, namespace chain and declaration name) and `args` (the type arguments). Only the `instanceFor` exit that produces a materialized instance attaches them; the recursion-guard (open) form and brands derived later do not. `harvestDts`, `harvestPackage` and the harvest-to-abs entry accept `pkgName`, which is part of `qid`.
  - Keys no longer expand the members of such a brand. `absShapeKey`, `confDigest` and the union dedupe suffix render it as `b:"<qid>"<argument keys>`. The key used to walk the members once per reference path, so an instance referenced from several members of another instance (`server.Project ⇄ ProjectService ⇄ ScriptInfo`) produced a key that grew exponentially. This is the same expansion as the generic-instance cache key fixed in the previous patch, at its remaining call sites.
  - `substAbs` and `renameAbs` carry `args` through, so `f<T>(…): Box<T>` still substitutes inside the members. A type argument whose skeleton holds none of the substituted variables is carried by reference instead of being deep-copied; the copy walked the whole harvested graph once per instantiation (18 s and 2.4 GB allocated on the reproduction).
  - An identity key is only sound while two objects with the same key also have the same members. That holds for the instances the harvester caches (one object per identity) and for copies at the moment they are made (`$copy` for fork and loop snapshots, `substAbs` / `renameAbs`, generalize snapshots). A later in-place write to a copy or to its source would fork them while the key stayed equal, and the fork join collapsed the two arm states into one (`if (c) { box.meta.note = "A" } else { box.meta.note = "B" }; return box.meta.note` was reported as `"A"`). Every copy site now registers the identity subtree of both source and copy, and every in-place write drops the identity of the enclosing brands along that registration. A brand without identity is keyed structurally again, as before this change.
  - Key twins also arise without any copy site: the disk cache is by value, so an instance referenced from several places is read back as several same-key objects, and the in-process harvest cache is keyed by `fromDir::pkg`, so one package harvested from two directories yields two sets. Every identity brand is therefore registered when the harvested environment leaves the harvester (`harvestDts`) and after a disk read (`materializeHarvestJson`), after which the same in-place write keeps the duplicates distinct. Cost on the reproduction: 20.0–20.5 s / 2.67 GB (about 0.4 s more than without it); reading a 38 MB cache entry costs 0.18 s more.
  - Generic alias instantiations (`type Wrap<T> = Box<T>` used as `Wrap<number>`) are structural copies without identity. With identity they would be key-twins of the materialized `Box<number>` instance, and the harvester cannot register every alias copy. Their key expands only the alias's own members, with materialized instances as leaves.
  - Disk cache: serialized brands carry `qid` / `args`, and `HARVEST_DISK_ABI` is 16, so entries written by earlier versions are harvested again once. An environment whose serialized form would exceed 4,194,304 nodes is not written. The serialized form is still by value: for `typescript` the write took 65 s and then ran out of memory, so that package is now harvested fresh on every run (about 3 s). A bounded serialized form is tracked in the root-cause plan (`docs/design/plans/2026-11-24-root-cause-eradication.md` §2.2).
  - Package JS is evaluated best-effort. A bare package's JS entry (and its relative dependencies) now records a load failure as non-fatal, and the importer falls back to the package's declared types (`bareSpecToAbsModules`) when evaluation throws; package JS above 256 KB of source (`NUDO_JS_EVAL_MAX_CHARS`) is not evaluated at all and falls back the same way. Only when neither the JS evaluation nor the declarations yield anything does the analysis stay fail-closed. A file importing `vitest` (whose dist chunk reads `self` at top level) is now analyzed instead of failing outright, and `packages/service/src/emit/__tests__/dts-tsc.ts` drops from 20.0-20.5 s / 2.67 GB to 11.0-11.2 s / 1.48 GB because the 315 KB chunk is no longer transpiled and evaluated.
  - A harvested environment is shared mutable state across analyses. Writing a member of a cached instance mutates the cached object (`if (c) box.meta.note = "A"`), so a later analysis in the same process used to see the earlier file's writes (`readIt()` returned `"A"` instead of `string | undefined`). Cached environments now mark their identity brands as shared; the first in-place write bumps a shared-write epoch; and every analysis entry drops the session caches (evaluation, module graph, harvest, node, subpath, path env, memos) when the epoch changed, before reading them. No writes, no cost. The LSP's per-document diagnostic cache is not covered.
- 13098e4: Sets and spreads built from values whose size or element equality is not known no longer report exact counts, `Object.assign` / property writes / `delete` reach function values, static presence sees a parent function's properties, `yield*` keeps the delegated return type, property descriptors carry `get` / `set`, `bind` results keep the target's signature, the annotations of a function declaration travel with the function value, and a function value with own properties is published with them (as an intersection for a `const`, as a merged namespace for a declaration).
  
  - **Cardinality invariant.** A `Set` built from an abstract argument has an unknown size, so spreading it yields an abstract array: `[...new Set(xs)].length` is `number` and `[...new Set(xs)]` is `number[]` for `xs: number[]` (were `1` and the one-element tuple `[number]`). A tuple argument does not make the count exact either, because two elements may be equal: `new Set(t).size` is `number` and `[...new Set(t)]` is `string[]` for `t: [string, string]` (were `2` and `[string, string]`). The count stays exact only when the elements are known and pairwise distinct: `new Set([1, 2]).size` is `2` and `new Set([1, 1]).size` is `1`.
  - **`Map` entries with an abstract key are kept as representative entries.** `[...new Map([[k, v]])]` is `[string, number][]` and `[...m]` after `m.set(k, 1)` is `[string, 1][]` (were the one-element tuples `[unknown, number]` and `[unknown, 1]`). `m.get(k)` is unchanged (`1 | undefined`).
  - **Functions take part in `Object.assign`, property writes and `delete`.** `Object.assign(g, { tag: "x" }).tag` is `"x"` and `g.a = 1; g.a` is `1` (both were `unknown`); `g.nope` stays `unknown`; `g.name` / `g.length` / `typeof g` are unaffected by a write (`["g", 0, "function"]`). `delete g.a` removes the slot — `g.a` is `unknown` afterwards (a function expression used to read the stale `1`) — and the `delete` expression is `true` (was `unknown` for a function declaration). Writes follow the module-level-state semantics that objects already use: a write inside a conditional arm reads back as `1 | unknown`, and a write made by a callee is visible to later entries of the same analysis. Writing to, or deleting a property of, a frozen / sealed function throws the same `TypeError` as for a function expression and for objects under strict source.
  - **Static presence through a function parent.** `"k" in Sub` sees a property on the parent function along the static inheritance chain: `function Foo() {} Foo.k = 5; class B extends Foo {}` gives `"k" in B` as `true` and `B.k` as `5` (were an undecidable boolean and `undefined`; a function-expression parent even folded to a wrong `false`). An absent key is `false` (`"nope" in B`) and `Function.prototype` members are `true` (`"call" in B`, `"toString" in B`).
  - **`yield*` keeps the delegated return type.** `function* gen() { const inner = (function* () { yield 1; return "s"; })(); return yield* inner; }` reports `Generator<1, "s", unknown>` (was `Generator<1, unknown, unknown>`), so the generated `gen()` return type is the same as for a generator that returns `"s"` directly.
  - **Property descriptors are `PropertyDescriptor`-shaped.** With a key that is not known, `Object.getOwnPropertyDescriptor(o, k)` is `{ value?: any, writable?: boolean, enumerable?: boolean, configurable?: boolean, get?: () => any, set?: (any) => undefined } | undefined` (was an object with four required slots and no `get` / `set`), so `if (d?.get)` picks a branch and `d.value` reads as `any` instead of both folding to `unknown`; `d?.get` no longer raises `nudo:unknown-inference`. `Reflect.getOwnPropertyDescriptor` reports the same shape. Descriptors of known properties still fold exactly (`Object.getOwnPropertyDescriptor({ a: 1 }, "a").writable` is `true`).
  - **`bind` results keep the target signature.** For `const g = (x: number, y: string): string => y`: `g.bind(null)` is `(number, string) => string`, `g.bind(null, 1)` is `(string) => string`, `g.bind(null, 1, "b")` is `() => string`, and their `length` is `2` / `1` / `0` (were `(_a0: unknown) => unknown` and a `string`). Chaining and calling keep the result: `add.bind(10).bind(null, 1)(2)` is `13`, `g.bind(null, 1)("b")` is `"b"`.
  - **A function declaration keeps its annotations wherever its value goes.** For `export const bound = f.bind(null); export function f(x: number): number { return x; }` (also with the declaration nested in a function body, or a generator / async function) `bound` is `(number) => number` and an alias `const alias = f` has the parameter name and domains (both were `(arg0: unknown) => unknown`). This holds before the declaration is reached, because the signature is attached to the function value ahead of the first statement of the list. The attachment follows the value, not the name: after `f = other` a read of `f` reports `other`'s shape.
  - **A function value with own properties is published with them.** `export function base(): number { return 1; } export const fn = Object.assign(base, { tag: "x" });` publishes `export declare const fn: (() => number) & { tag: string };` (was `() => number`), so a consumer can read and write `fn.tag`; member literals widen like object slots. A function without own properties is unchanged (`() => number`). A function *declaration* with own properties is published the way `tsc --declaration` publishes it — the function declaration merged with a namespace: `export function base(): number { return 1; } base.tag = "x";` gives `export declare function base(): number;` and `export declare namespace base { var tag: string; }` (was the function declaration alone, so `base.tag` was an error for consumers). An alias or default export of such a function carries the members along (`export default function base() { … }` becomes `declare function base(…)` + `declare namespace base { … }` + `export default base;`). When the source declares a namespace with the same name, that declaration is kept and members it does not declare are listed in a `// nudo:dropped-type-member` comment instead of being declared a second time.
  - **`__proto__` writes follow the `Object.prototype` accessor.** On a class instance — also on an instance of a subclass or of a builtin-brand parent, and on an `X.prototype` object — a write to `__proto__` when the class chain declares no member of that name goes to the inherited setter: a primitive value is silently ignored (`typeof g.__proto__` is `"object"`, no own `__proto__` property, prototype unchanged), while an object or `null` replaces the prototype. Later reads and presence follow the new chain (`g.__proto__ === p`, `g.y` is `7`, `g.m()` is `2`, `Object.getPrototypeOf(g) === p`; `"gm" in g` is `false`) and `g instanceof G` is `false`; after `= null` the reads are `undefined`, `"toString" in g` is `false` and calling a missing method raises `TypeError`. Writing an object or `null` to a frozen / sealed / non-extensible receiver raises `TypeError` even in sloppy mode (the setter itself throws), writing the prototype the receiver already has is a no-op, and a write that would close a prototype cycle raises `TypeError`; once the prototype chain no longer contains `Object.prototype` (after `= null`, `extends null`, or a null-prototype parent) a later write is an ordinary own data slot, matching the reads; an own `__proto__` data property installed with `Object.defineProperty` shadows the accessor, so the write lands in that slot, and a setter defined on a frozen object (literal form or via `Object.defineProperty`) is still called on assignment, as is a class setter on a frozen instance (writes made by the setter body are then subject to the frozen gates). A class that declares a member named `__proto__` (field, method, accessor) keeps ordinary member semantics — the write creates or updates an own slot, or dispatches the declared setter. `Object.setPrototypeOf` records the same fact (reads follow it, `Object.getPrototypeOf` reports it, and `for…in` after `= null` keeps only own keys). Previously the write created an own `__proto__` slot, so the engine reported the written value as the prototype and kept resolving inherited members through the old class chain.
  - Still out of scope (unchanged): `Object.defineProperty(fn, …)` / `Reflect.set(fn, …)` do not write function slots; `new Set(xs)[0]`; descriptor `value` prints as `unknown` in generated dts (the `any` → `unknown` projection rule).
  - Tests: collection cases land in `eval-collection-ctor-iterables.test.ts` / `eval-mapset-ctor.test.ts` / `eval-set-methods.test.ts` / `eval-generator-semantics.test.ts`; function expando in `assign-frozen-sealed-gate.test.ts`; static presence in `eval-static-inherit-read.test.ts`; descriptor shape in `algebra-object-runtime.test.ts`; `bind` and declaration signatures in `eval-call-apply-this.test.ts`; function members in `dts-generator.test.ts` / `dts-projection.test.ts`; `__proto__` write semantics in `eval-static-inherit-read.test.ts`.
- eec666e: `nudo check` and the declarations that nudo infers (`nudo export --format dts` for a JavaScript input, and for a TypeScript input under `--dts-authority nudo`) now cover five class-face gaps: a subclass field that redeclares a base field, a well-known-symbol method, a class declared inside a function body, a function that returns a class value, and a subclass of `Error`.
  
  - A well-known-symbol method is an entry: `[Symbol.iterator]() { … }` in an exported class `Bag` is named `Bag.@@iterator` and gets a signature row from its body (`Bag.@@iterator() => …`) instead of the `nudo:unnamed-entry` info. In the declarations it is published as `[Symbol.iterator](): <observed return type>` — `IterableIterator<unknown>` for a method that returns an array iterator; it was `unknown` — so `for (const x of new Bag())` compiles. A TypeScript method with a return annotation is published verbatim. The named symbols are the 13 well-known symbols of the ES2015–ES2020 libraries (`iterator`, `asyncIterator`, `toStringTag`, `toPrimitive`, `hasInstance`, `isConcatSpreadable`, `match`, `matchAll`, `replace`, `search`, `species`, `split`, `unscopables`).
  - A subclass field that redeclares a base field stays in the subclass body with its own type: `class Narrow extends Base { value = 1 }` publishes `value: number;` in `Narrow`. The field was deleted from the subclass, so a consumer's `const n: number = new Narrow(true).value` was reported TS2322.
  - A class declared inside a function body is part of the module: `export function Mixin() { return class Extra extends Base { extra() { return 1; } } }` publishes `Mixin(): typeof Extra` and a `declare class Extra …`; it was `Mixin(): unknown` with a `nudo:unresolved-class Extra` note. `export const M = Mixin()` publishes `M: typeof Extra`. A name that is also a module-level binding, or that is declared in two function bodies, stays `unknown` with the note.
  - A function that returns a class value publishes `typeof <Class>`: `function makeV() { return Extra; }` publishes `makeV(): typeof Extra` (it was the instance type `Extra`), so `new (makeV())()` compiles.
  - A subclass of `Error` declares only its own slots: `class Fail extends Error { constructor(message, code) { super(message); this.code = code; } }` publishes `constructor(message: unknown, code: unknown); code: unknown;` and no longer redeclares `stack`, `name` and `message`. It published `stack: string`, so a consumer's `const s: string = fail().stack` compiled although `Error.stack` is `string | undefined`; it is now reported TS2322, as it is for `const e: Error = fail()`.
  
  Unchanged: for a TypeScript input under the default `--dts-authority auto` the declaration text comes from the TypeScript compiler and is byte-for-byte the same. The element type of an iterator returned by a well-known-symbol method is still `unknown`, and a method under `[Symbol.dispose]` / `[Symbol.asyncDispose]` / `[Symbol.metadata]` is still not named.
- c61806d: The entry domain of an analyzed function now keeps evidence it used to drop, so `nudo check` reports fewer false `nudo:entry-may-throw` errors and degrades to `unknown` less often.
  
  - A class's own type parameter is in scope in the annotations of its members and constructor: in `class Box<T> { mT(f: (t: T) => T): T }` the entry signature of `Box.mT` keeps `T` (the whole annotation used to fall back to `any` and the call to `f` was reported as a false `TypeError`). A method's own `<U>` and the class `<T>` coexist. `T` is still unresolved outside the class that declares it.
  - A destructuring parameter with a default takes its domain from the default's asserted type: `defPat({ a, b } = {} as Opts)` has the same entry signature as `defPatTyped({ a, b }: Opts = {})`, and field defaults (`{ a = 1, b = "x" } = {}`) give `number` / `string` members. An initializer that cannot be evaluated statically (a reference to another binding) still yields `any`.
  - An object-literal method is analyzed with its host object as the `this` receiver: `` start(delay) { return `${this.name}:${delay}`; } `` on `{ name: "svc" }` returns `string` and `stop() { return this.name; }` returns `"svc"` — both used to be `unknown` with `nudo:opaque-result`, and the same for a default export. A bare `this` in a function that is not an object-literal member still has no receiver and is still reported. A method with a computed key (`[k](x) {}`) is still opaque.
  - A static method that shares its name with an instance method is addressed as `C.static.m`; its value domain is now read from the static method (the class bridge used to look up a method named `static` and return `unknown`), so hover and signature help show its declared return type.
- 58f5fbb: Abstract-arm `break` / `continue` now continue the sibling path instead of dropping it.
  
  - `$fork`'s abstract arm used to rethrow the loop signal (`NudoLoopSignal` with `abstract = true`) past the fork: the sibling arm (including the implicit else) never ran, and the loop capture point closed the loop as if the `break` / `continue` were definite. Effects on the sibling path — a type-changing write like `last = x`, or the following iterations — were invisible, so `for (const x of xs) { if (!x) continue; last = x; }` published `(): null`.
  - The new loop-leaf side channel carries kind, target label and the arm's exit state (the loop's `pack()` snapshot). A fork arm that exits that way no longer aborts the fork: the sibling arm still runs and the statement keeps the sibling's value. Each loop driver consumes the matching leaves after the iteration — the `break` arm's state joins the loop exit join, the `continue` arm's state joins both the next iteration head and the exit join.
  - `break` stays an abrupt completion: `$forOf` still performs `IteratorClose` (`return()` side effects are observable) and replays a generator's finalizer at the consumed index. Definite `break` / `continue` (decidable test) keep propagating immediately; labeled signals targeting an outer loop are forwarded at frame exit.
  - Precision consequences: `let last = null; for (const x of xs) { if (!x) continue; last = x; }` (`xs: string[]`) is `null | string` (was `null`), the `break` form `for (const x of xs) { if (x === "z") break; out.push({ v: x }); }` keeps `{ v: string }[]` (was `unknown[]`), and the `#91` shadowing repro's `selectedByFiles` is `true | false` with `exact` confidence (was a blind `boolean` widening). The engine may be wider than one concrete native run where the abstraction admits both paths, never narrower.
- 5dd1553: `Object.values` / `Object.entries` now project an object's index signature value domain instead of folding an empty or fixed-slot-only result, and a computed key write (`{ [k]: v }` and `o[k] = v`) records the written value domain in that index slot.
  
  - `Object.values({ [k]: v })` is `v[]` and `Object.entries({ [k]: v })` is `[string, v][]` (partial) instead of `unknown[]` / `[string, unknown][]`; with a fixed enumerable slot (`{ fixed: "x", [k]: "b" }`) the element domain is the union (`"x" | "b"`), not the fixed slot alone.
  - An object declared with an index signature (`let x: Record<string, number>`) reports `number[]` / `[string, number][]` partial instead of the exact empty tuple; any receiver carrying an index signature is never reported exact, since the key set is unbounded.
  - Fixed enumerable slots still read through `[[Get]]` (getters evaluate exactly once) and already-exact objects (`Object.entries({ a: 1 })`) are unchanged.
  - A read through an abstract computed key of a write-accumulated object now includes `undefined` (only the keys actually written are known to exist); declared index signatures (`Record<string, number>`) keep their value type. The accumulated domain is capped: beyond 8 distinct written value types it widens to `unknown` (sound, bounded object identity keys).
  - Out of scope (unchanged): `Object.assign` does not copy the source index slot, algebraic object spread keeps only the `over` side's index when both sides have one, and a computed key write still records the key domain as `unknown`.
- f1df15e: Closes two false reds from the root-cause eradication plan's open list (§2.1 recursion budget, §2.4 guarded index read).
  
  - `@nudojs/core`: the per-declaration node bound of recursive type unfolding (`MAX_TYPE_RECURSION_NODES`, 128) counts only the nodes the declaration itself produces; a nested declaration's expansion counts as one node. Before, a wide non-recursive wrapper spent the budget on its own fields, so the recursive type it referenced came out shallower: with `interface B { l: B; r: B; v: number }` and `interface A { b: B; c: B; d: B; /* 100 number fields */ }`, `f(a: A) => a.b.l.l.l.l.v` was reported as `any throws TypeError` (`nudo:entry-may-throw`, exit 1) while the same access on `b: B` was `number`. Both are `number` now. Linear recursion still stops at 8 levels and a branching declaration still stops where its own unfolding exceeds 128 nodes. Known residual: a *recursive* wrapper whose own unfolding hits the bound still passes its shallow level to the nested declaration (closing it needs SCC-based canonical levels).
  - `@nudojs/core`: a symbolic index read on an array yields the element domain when `i >= 0` and `i < xs.length` are both known on the current path (the length fact shares the `.length` read's `len#N` term). `if (i >= 0 && i < xs.length) return xs[i].length` reported a false `nudo:entry-may-throw` (`property 'length' on undefined`); it is `number` now. The single guard `i < xs.length` still reports, because a negative index reads `undefined`. The fact rides existing channels: the relational guard matcher (`matchRelIdentLength`) adds a shadow binding `$refineRel(i, "lt", $len(xs))`, and `$refineRel` accepts an `Abs` bound (term relation only, no numeric folding). In-place mutations that can change an array's length (index write, `.length` write, `delete`, the tuple-to-array widen paths) now invalidate the receiver's length term, so a guard cannot survive a mutation. Not modelled, same as a constant index: a non-integer index and sparse holes (see `docs/design/limitations.md` §1.4).
  - On nudo's own source both changes leave `nudo check --profile strict` byte-identical on the eight perf-gate files (`algebra/pred.ts`, `algebra/term.ts`, `algebra/leq.ts`, `algebra/contract/contract-face.ts`, `algebra/exec/class/super.ts`, `algebra/exec/rt.ts`, `algebra/key/load-deps-fp.ts`, `algebra/builtins/object/descriptor.ts`), with no measurable timing change.
- 6b8dc6c: Every remaining sum-receiver dispatch in the abstract evaluator now follows one rule: a member's modeled throw is a throw exit (an enclosing `try` absorbs it, the function's `throws` face carries the payload), the value joins only non-throwing members, and all members throwing is a definite throw.
  
  - `@nudojs/core`: property and computed-index writes on a union receiver write each member (in place, so aliases see it) instead of being dropped, and a nullish / primitive member's strict-write TypeError becomes a throw exit. `let o; if (x) o = { a: 1 }; o.a = 2; return o` gives `{ a: 2 }` with `throws TypeError` (was `{ a: 1 } | undefined` with `throws never`); `return o.a` gives `2` (was `1`); `o[0] = 2` lands the key instead of vanishing.
  - `@nudojs/core`: a method call on a union produced by an arm merge (`if` / `switch` / `try` join) models the nullish member's method read as a definite TypeError on that path — `let o; if (x) o = { m() { return 1 } }; o.m()` gives `1` with `throws TypeError` (was `1`, no throw). Undefined arms that come from optional properties or regex capture groups keep the existing guard-fact policy and stay unreported.
  - `@nudojs/core`: `delete`, `in`, `.length` and object rest destructuring on a union no longer lose the sibling path's result. A hard throw on one member (`delete undefined.a`, `"a" in 5`) is a throw exit, `delete` / computed write to a nullish member is a definite TypeError instead of a silent no-op. The same holds for a plain (non-union) nullish receiver in sloppy (CommonJS) source: a property write, computed write or `delete` on `null` / `undefined` throws natively regardless of strict mode, so it is now a definite TypeError there too (it used to be silently dropped); only writes to immutable targets (frozen / sealed / getter-only / non-writable) stay silent in sloppy source, and the non-throwing members' values are joined into the result.
  - Tests: `eval-fallback.test.ts`「sum 成员路径上的抛出：出口而非中止」gains nine cases (member write, member call, a nested fork keeps the arm-merge mark on snapshotted copies, all-nullish definite throw, `try`/`catch` absorption, `delete`, index write, `in`, `.length` + object rest); each was mutation-checked (dropping the `$set` sum dispatch, reverting the member loop to abort on the first throw, not marking `$join` arm merges, and not migrating the mark across `$copy` each fail the intended cases). `algebra-host-modules.test.ts`「sloppy 源的 nullish 目标写与删」adds two cases: a plain nullish receiver's property write, computed write and `delete` are definite TypeErrors in sloppy (CommonJS) source too, and a union receiver writes its object member while the nullish member's throw is recorded. `eval-objrest-nullish.test.ts` repins its union case to the new faces (`throws TypeError` plus the surviving rest value, instead of a soft may-throw with an aborted call).
- 6e69c74: Fork arms now isolate writes made through a callee reached as an alias, as a member method, or across a shadowing lexical boundary.
  
  - Scope function tables resolve two more callee shapes. `const g = set` (including the transitive `const h = g`) records the same function node; a target declared in an outer scope is stored as an `@alias:` marker and resolved after the outer table is merged, so cross-scope aliases work too. `const o = { set() {…} }` / `{ set: function () {} }` / `{ set: () => {} }` records the member key `o.set`, and a non-computed member call `o.set()` now looks that key up. Re-declaring `o` in an inner scope drops the inherited `o.set` entries along with `o` itself.
  - When a callee writes a binding that the fork site's own lexical chain shadows, the snapshot used to name the *inner* binding, so the write escaped arm isolation. Each shadowing boundary now emits an accessor outside itself — `const __nudoAccN_n = [() => n, (v) => { n = v; }]` — and the fork protocol gains one slot per visible accessor: baseline `$copy(acc[0](), memo)`, arm entry `acc[1]($copy(baseline, memo))`, arm exit `__fk1_x = acc[0]()`, write-back `acc[1](<join>)`. Accessors are emitted only on demand (the boundary declares the name, some fork arm inside expands a callee that writes it, and an enclosing scope really binds it), so output without them stays byte-identical. Covered boundaries: independent blocks, loop bodies (`for` / `for-in` / `for-of` / `while` / `do-while`), `switch` case bodies, and nested function bodies (the accessor goes at the top of the statement list holding the function, because `function` declarations hoist).
  - Boundary types without an accessor (catch parameters, setter parameters, module-level nested function bodies) stay fail-closed through `unsupported:fork-callee-shadowed:<name>` rather than silently returning a wrong value.
  - Still out of scope (unchanged): dynamic callees (`let g = c ? set : other`), `.bind`, callbacks passed as arguments, object aliases (`const p = o; p.set()`), `this.set()`, multi-level member chains, and class instance methods.
  - Tests: `fork-join-bindings.test.ts` gains alias / member / shadow-boundary cases plus the catch-parameter fail-closed case, and the native-vs-engine differential corpus gains `batch23-fork-callee-shapes` (8 bodies).
- d83167d: dts face: type-parameter substitution follows reference positions, and declarations referenced by the emitted product are emitted.
  
  - `@nudojs/core`: the structural reference walker gains positions (`tsTypeRefSpansOfText`): every type / value / computed-key reference with its `[start, end)` span relative to the input text. A qualified name records the root identifier only and is marked `qualified`; the walker's own-type-parameter shadowing applies to spans too.
  - `@nudojs/service`: inherited generic member signatures substitute type parameters by reference span instead of a word regex. A string literal type (`"T"`), a property key (`{ T: number }`) and a qualified tail (`N.T`) are no longer rewritten (they were: `Base<T>.tag(): "T"` published as `"number"`); template literal types still are. Substitution is simultaneous: `{T→U, U→number}` turns an original `T` into `U`, not `number`.
  - `@nudojs/service`: the emitted declaration set is the export face plus the declarations the product text references, matching `tsc --declaration`. `declare const tag: unique symbol` used as a computed key, `declare class` / `declare enum` / `declare const` referenced from a mirrored interface body, and a non-exported `class Base` used as interface heritage are now emitted module-locally (no `export`); a non-exported function referenced through `typeof` reuses its function projection as `declare function`. The closure is a fixed point over the references of the assembled text, namespace members, class member signatures and exported value annotations (`TsTypeRefs` is the only parser); unreferenced private declarations stay out, as in tsc.
  - `@nudojs/service`: the `typeof <imported value>` / imported-base TS1361 item is not reproducible and was closed without a change: in a `.d.ts` both heritage and `typeof` queries are type positions and `import type` is legal (tsc 6.0.3, including self-compile without `--skipLibCheck`); TS1361 is only reachable in implementation files.
  - `@nudojs/service` / `nudojs`: the `nudo export` path passes the analysed non-exported module functions as `DtsModuleExtras.localFunctions`; the API page for the service emit face is regenerated.
- ef75829: CJS object exports: one member-key rule for the slot table and the entry table; identifier-valued members resolve to their declaration.
  
  - `@nudojs/core`: the export slot table names `module.exports = {…}` members with the same rule as the entry table (`entryKeyOf`: static keys ∪ computed keys bound to a top-level literal `const`, spread last-wins). `const k = "a"; module.exports = { [k]: fn }` was an entry (`nudo check` saw it) but had no export slot, so `nudo export --format dts` reported no exported declarations; it now publishes `a`.
  - `@nudojs/core`: an object-literal member or CJS slot whose value is an identifier now resolves to the module-level declaration it references when that declaration is callable (function / function value / class): the entry takes the declaration's form and node. `exports.lit = fn` reported a false `nudo:entry-may-throw` on `lit` and published `(arg0: unknown) => unknown`; it now gives `lit(x: number) => number`. A non-callable binding (`const n = 5; exports.num = n`) remains a non-entry alias; imported and global names do not resolve.
  - `@nudojs/service`: a CJS object member whose value is a module-local identifier publishes `typeof <name>` instead of `unknown` (`{ lit: fn }` was `lit: unknown`); the reference closure emits the referenced `declare function` / `declare const`.
  - Pins updated where the old behaviour was asserted: the index entry list for `exports.greet = boom` now includes the public slot name `greet`; the cjs-slot form fixture uses a non-callable binding, because the callable-alias case is now a declaration form; the audit pin for the alias signature now expects `greet` to reuse `boom`'s signature (no synthetic `_pN` parameters) while the may-throw attribution stays on `greet`; the 142-form export matrix rows are unchanged (only entry forms / nodes moved, not names).
- 696ad05: Plan residuals: entry diagnostic locations for every entry form, namespace member facts in the index, multi-target budget determinism, and a frozen allowlist for the LSP's remaining Babel traversals.
  
  - `@nudojs/core`: `findEntryDecl` no longer filters by entry form. Methods (`C.m`), object members (`api.m`), destructured bindings and CJS slots locate their declaration value node through the entry table like named bindings, so their L2 diagnostics carry `line` / `column` (the human report prints `L<n>`); `nudo:opaque-result` carries the entry location too. `fnNode` (the declared-return sidecar) stays restricted to function nodes.
  - `@nudojs/core`: the semantic index records `namespaceMembers` (slot → runtime member keys: `NS.x`, nested `NS.Inner.y`; exported values only, interfaces and type aliases take no runtime key). `localNamedExports` reads it and the hand-written namespace scanner is gone — the export-name table is now fully a projection of index facts (25 fixtures compared against the old scanner, identical).
  - `nudojs`: multi-target `nudo check` resets the analysis session between targets (`clearAbsModuleCache` + `resetGeneralizeMemo`) in the JSON / GitLab / human loops and in `--fix`, so per-target budget telemetry (`budget.forks`, truncation reasons) equals the same target run alone; watch keeps cross-iteration reuse. Measured cost on the real pair `exec/rt.ts` + `exec/body-fn.ts`: about 1.10× (41.4 s → 45.7 s for the pair).
  - Repo: `check-hygiene.mjs` freezes Babel traversal sites under `packages/lsp/src` as an explicit file → function → count allowlist (16 current sites in 8 files; the plan's "4" counted the functions consuming Babel path / loc, of which only two invoke `traverse`). A new site, an extra call in an allowed function, or a stale entry fails the gate with a message pointing to `SemanticIndex`.
- 8445ff1: `exportedObjectMembers` covers every top-level shape of a `let` / `var` object binding.
  
  - The semantic index unions the member keys of a module-top-level `id = {…}` reassignment with the initial literal (each literal last-wins, union in first-appearance order). `let o = { a }; o = { b }; export { o }` now gives the export-name table both `a` and `b`: the sidecar binding key set describes what the binding may be, not only its first shape. `const` reassignments (a runtime throw), property writes, non-literal right-hand sides and assignments inside blocks / functions are not collected.
  - The entry table and the observed dts value face are unchanged: callable members still come from the initial literal, and the dts output still reflects the observed value.
- a6045b1: Residuals, second pass: the vacuous-loop exit rule is narrowed to break arms (the shipped rule dropped concrete exits past iteration 8 and missed throws), a sum member's throw becomes an exit instead of aborting the whole read/call, the deps disk cache is path-independent and bounded, and a module whose top-level evaluation is aborted now says why.
  
  - `@nudojs/core`: `while (true)` / `for (;;)` loops only stop at the abstract iteration budget when the body has an abstract **break** arm. Return / continue / throw arms extend to the concrete bound again, so a concrete exit past the window stays exact: `for (;;) { i++; if (x) return "early"; if (i > 50) break; }` gives `51 | "early"` where the shipped rule pinned `8 | "early"` and dropped every throw after iteration 8. Any budget cut of a vacuous loop now calls `markInterrupted` on both wideners, so a slot that starts growing after the window is not pinned to its early value (`let j = 0; for (;;) { if (x) break; i++; if (i > 20) j++; }` no longer reports `j = 0`).
  - `@nudojs/core`: the extension phase stops at the first iteration that writes a Map under an unknown key — the abstract state grows without bound, and every fork end replays the shadow channel (`import-meta-resolve`'s `getPackageScopeConfig` shape: 1024 appends per row, quadratic replays). Measured: the `@changesets/cli` file stays under a second, and a fixture that used to run 102 forks now cuts at 18.
  - `@nudojs/core`: a throw on one member path of a sum receiver / callee is a throw exit (try/catch absorbs it; the function's `throws` face carries the payload) instead of aborting the whole read or call. `n.a` with `n: undefined | { a: 1 }` returns `1` with `throws TypeError` (`never throws TypeError` before); a call through a function union whose other member always throws still returns the non-throwing member's value and reports both payloads. A top-level `n.a` no longer aborts the module load, so the file keeps its exports and signatures.
  - `@nudojs/service`: module evaluation (dependency graph + root module body) runs its soft may-throw effects in their own session (`runTranspiled` is the single choke point), so a top-level effect (`const v = n.a`) stays with the module instead of being recorded as an entry may-throw of whichever function triggered the module (re)load — `nudo:entry-may-throw` on an unrelated export said `property 'a' on undefined`.
  - `@nudojs/service`: new `nudo:module-eval-aborted` (warning) — the analyzer reports when the engine's top-level evaluation was aborted by a modeled throw, with the payload type as the cause. Before, a module aborted this way just showed `unknown` signatures with no diagnostic (`nudo:module-throw` only fires on a syntactically unconditional top-level `throw`; native exceptions already had the load-failure channel). When the syntactic gate already reports `nudo:module-throw` for the same file, `nudo check` does not repeat the fact as a warning.
  - `@nudojs/harvester`: deps cache keys are relative to the package root — `HARVEST_DISK_ABI` + package + version + `maxFiles` + a hash over the `.d.ts` closure labelled by package-relative path. The same package at the same version is a hit from any checkout, worktree or project; entries written with absolute labels become unreachable and age out.
  - `@nudojs/harvester`: the deps cache is capped (`NUDO_DEPS_CACHE_MAX_MB`, default 256 MiB; non-positive / non-numeric values fall back to the default). After each write the oldest entries (mtime) are evicted until the directory fits; the entry just written is never evicted. The directory scan is memoized per root, so warm runs do not stat the whole tree on every write. A local 4,718-entry / 529 MB cache shrinks to the cap on the next write.
  - Tests: the vacuous-loop block pins native semantics (`number` for a widened exit, `51 | "early"` for the return arm, `51` + `RangeError` for the throw arm, the growth cut at a fork count ≤ 3× the abstract budget) with fork-count probes; each rule was mutation-checked (disabling the break rule, the widening, the growth cut, or restoring the previous "stop on any abstract exit" rule each fails the intended test). The harvester tests cover the cross-directory hit and the FIFO eviction, and the suite points `NUDO_DEPS_CACHE_DIR` at a repo-local cache instead of leaking into the user's `~/.cache`.
- 6839828: Fork arms isolate writes made by the functions they call: a named callee's free writes join the arm's snapshot set, so `let n = 0; function set() { n = 5 } if (x) set(); return n` is `5 | 0` instead of `5 #exact`, and a container written through a callee no longer leaks into the sibling arm.
  
  - The transpiler carries a per-scope function table (`TranspileOptions.scopeFns`) built at each function body and at the module top level: inherited entries minus the scope's shadowing names, plus the scope's own `function` declarations and `const|let|var name = function/arrow` bindings (nested blocks included, function bodies excluded — they resolve at their own boundary).
  - `collectForkBindingNamesScoped` augments the arm's own free writes with the writes of named callees found in the arm (transitive through the callees' own scope, cycles cut by declaration identity, expansion capped at 64 functions; an immediately-invoked function expression callee is expanded too). Every fork / pack emission site uses it — `if`, the early-return `if` in a function body, `switch` arms and discriminant, short-circuit / ternary arms, object and class setter alias sets — together with the analyze-mode strip predicate, so the emitted block and the snapshot set stay in agreement.
  - Top-level `if` arms and nested-block helper declarations follow the same rule; a fork whose arms only call non-writing helpers emits byte-identical output.
  - Known residuals (recorded in the plan): a callee reached through an alias (`const g = set; g()`), a method callee (`o.set()`), and a callee writing a name the calling scope shadows stay unisolated — the snapshot can only name the binding visible at the fork point.
  - Tests: `fork-join-bindings.test.ts` gains 8 cases (function declaration, container member write through a callee, module state, module-level fork, `const` arrow + block-level declaration, IIFE callee, direct-write / no-write controls, transitive chain); the native-vs-engine differential corpus (182 tests) stays green.
- e4ea7fd: A function imported from a dependency that throws while the module is initialising is treated as environment-dependent: evaluation continues with an `unknown` result and a `nudo:top-level-call-throws` warning names the call site, instead of declaring the whole module unloadable.
  
  - `@nudojs/core`: `$callNamed` absorbs a modeled throw (NudoThrow) only when the callee is a value from an injected module table, the module body is executing (`diagnostics/module-init.ts`: `enterModuleInit` around the module IIFE; callee identity is tagged by `markInjectedModuleValue` at the import-binding read funnels), and no user try frame is open. The payload joins the throw-exit face and the call site is recorded through a scoped collector (`setModuleInitThrowCollector`, exported via `@nudojs/core/internal`). A definite throw in the analysed file's own top-level code, a syntactically unconditional `throw`, and native exceptions stay fatal.
  - `@nudojs/service`: the analyzer maps those records to `nudo:top-level-call-throws` (warning; call-site line/column and the thrown kind) and no longer reports `nudo:module-eval-aborted` for this class — the file keeps its exports and signatures. Real cause of the class: test runners assign the state their API reads (`runner` in vitest) *after* the module graph is evaluated, so `describe()` looked like a definite throw.
  - On a vitest test file `nudo check` now shows `add(a: any, b: any) => number | string throws TypeError` (was `unknown`) plus one warning naming `describe()` at its line. The warning itself does not gate: a file whose exported function is clean exits 0 with that warning alone; this file exits 1 only because the recovered signature carries the real `nudo:entry-may-throw` error (`a + b` on `any`). Files whose top-level code really throws are still reported by `nudo:module-throw` / `nudo:module-eval-aborted`.
  - Precision note (documented in the glossary): a `try` in the module body around the call does not see the absorbed throw (module scope has no try frame), so the call evaluates to `unknown` instead of entering `catch`; `try` frames inside called functions are respected.
  - Tests: `eval-fallback.test.ts`「模块初始化期跨模块调用抛出（环境相关）」(absorb + record with the call-site line, user-code throw still aborts, a non-init-time throw still lands in `throws`) and `diagnostics.test.ts` with a `node_modules` fixture whose dependency reads its own lifecycle state.
- 5dd1553: Type names declared inside a package's namespace export surface are visible to annotation resolution. A package whose `.d.ts` is `declare namespace pkg { … }` + `export = pkg` (the shape of `typescript` and many `@types/*` packages) no longer makes `import { type CompilerOptions } from "typescript"` / `import ts from "typescript"; o: ts.CompilerOptions` report `nudo:annotation-unresolved` and fall back to `any`.
  
  - `@nudojs/core`: named-type collection descends `declare namespace` declarations (`X.Y` / `A.B.C` qualified keys, nested namespaces included) and registers the direct members of the file-level `export = <ns>` target under their short names (the module's export surface, which is what a named type import resolves against). Namespaces nested inside that target are only visible under their qualified names, so same-named declarations in different namespaces (e.g. `ts.CompilerOptions` vs `ts.server.protocol.CompilerOptions`) do not collide. Members that reference sibling declarations in the same namespace now resolve too.
  - Default and namespace imports (`import ts from "pkg"` / `import * as p from "pkg"`) are recorded as module-namespace aliases and resolve qualified type names against the imported module's export surface (`tslib.Options`, `p.Options`, `tslib.inner.Deep`), independent of the local alias name. The package's declarations are only read when the alias actually appears as the leftmost segment of a qualified type name, so runtime-only default imports do not pull a large `.d.ts` into annotation resolution. A name that does not exist in the namespace still reports `nudo:annotation-unresolved`.
  - Not covered: ambient module declarations with string names (`declare module "x" { … }`).
  
  Tests: `annotation-entry-domain.test.ts` and `check-inline-import-type.test.ts` ("包的命名空间导出面") with a fixture package shaped like `typescript` (named / default / namespace import, nested namespace member, member-to-sibling reference, missing member negative case).
- 69dd128: Follow-up on the root-cause eradication plan's residuals: analysis stays consistent when a previous analysis writes into a harvested value, the loop and union budgets hold where they were bypassed, and the declaration face of chunked packages resolves.
  
  - A write to a value that came from a package's declarations (`box.meta.note = "A"`) no longer leaks into the next analysis in the same process: the session caches are dropped at the next entry (`nudo check`, the module graph behind LSP hover / diagnostics / code actions, agent tools), and the LSP's per-document cache follows the same boundary. Before, a later `readIt() => box.meta.note` observed `"A"` while the same file analyzed alone gave `string | undefined`.
  - `while (true)` / `for (;;)` loops whose only exits run through abstract conditions (`if (x) break; …`) stop at the abstract iteration budget instead of the concrete one. Single-file analysis of `@changesets/cli`'s `getCommitFunctions.mjs` went from 131 s (24M shadow-table appends) to under 1 s; concrete-exit forever loops and counted loops still unroll to their concrete bound.
  - A binary operation over two wide unions now stops at the union width bound and reports `nudo:union-truncated` instead of constructing a wider union (256 × 256 members measured 64 010 results). `semver`'s `trim-comparator-whitespace.js` went from 9.4 s to 1.3 s; results at or under the bound are unchanged.
  - The declaration harvester follows `.js`-suffixed relative specifiers to their `.d.ts` files (`./chunks/config.d.HASH.js` → `./chunks/config.d.HASH.d.ts`), so packages that ship declarations in chunks (vitest 5) expose their hooks (`afterAll`, `beforeEach`, `describe`, …) on the d.ts face; the closure used to hold the entry file alone.
- e13ccbd: Guard narrowing now also holds on the other arm and at module level, and a speculative file probe no longer turns into a failed check.
  
  - The arm that does not match a discriminant equality is narrowed as well: after `if (x.kind === "a") return a;` the remaining code sees `x` without the `"a"` variants, so `return x.b` is `string` instead of `string | unknown`. The same holds for `else`, both arms of a ternary, a `const` alias of the guard, the true arm of `!==`, and the other arm of `&&` / `||` when the left operand is exactly such a comparison. A compound test (`x.kind === "a" && x.a > 0`) gets no such narrowing: when it is false you cannot tell which half failed.
  - The true arm of a ternary whose test is a conjunction receives every type guard in it: `"a" in x && x.a > 0 ? x.a : 0` is `number` instead of `number | unknown | 0`.
  - A `const` that holds a guard condition is resolved in `if` statements at the top level of a module, as it already was inside functions.
  - A dependency whose TypeScript source candidate cannot be read is not reported as `nudo:module-unreadable` when the dependency itself was read, and a file without imports no longer probes its own sidecar candidates when `autoBind` is `false` (a permission error on those probes used to fail the check).
  - A nested function declaration keeps its annotated return type when the enclosing body completes its early-return chains: the statement copy made there now carries the stripped type sidecars through the one carry helper that the private-name scoping pass already uses.
  - An arm that is entered only when a value is truthy now drops every member that is certainly falsy, not only `null` and `undefined`. With `s: string | false`, `let v = s; v ||= "x"; return v;` is `string` instead of `string | false | "x"`; `o.s ||= "d"`, `o.s || "d"` and `o.s ? o.s : "d"` with `s?: string | false` are `string`; `x ? x.toUpperCase() : ""` with `x: string | 0 | undefined` no longer reports a `TypeError` on a number receiver; `if (x) return x + 1;` with `x: 0 | 1 | undefined` returns `2` instead of `1 | 2`. A loose `x != null` still removes only `null` and `undefined`, and a value that is mixed (such as `number` or `boolean`) keeps its whole domain because its falsy part has no exact representation.
- a9bea82: A file whose module code throws while it loads (a TDZ read, an undefined global) now fails closed in every host with the same `nudo:module-throw` error, and the agent tools report test results and `whatIf` types the way the CLI does.
  
  - The eval-failure gate is one shared entry in `@nudojs/service` (`checkSourceWithEvalGate`). Editor diagnostics, the agent `nudo/check` tool and the Vite plugin used to call `checkSource` without reading the eval fallback channel, so the same file was red in `nudo check` and clean in the IDE and in a Vite build. They now fold the failure into the same error diagnostic the CLI prints.
  - A whole-file `checkSource` memo hit replays the eval fallbacks recorded with the memo entry to the current collector, so the gate holds on a repeated validation of an unchanged buffer, on a comment-only edit and when another consumer primed the memo first. Consumers that install no collector see no change.
  - The agent `nudo/test` tool writes `ok` and `summary.errors` into its CaseJson and sets `isError` when a witness fails or an error diagnostic is present. It shares the envelope constructor with `nudo test --json`, and its text summary carries the same `assertions` block as the CLI.
  - The agent `nudo/whatIf` tool prints the same text as `nudo check --what-if` for module-level functions (`(a, b) => number  #exact` instead of `(a, b) => ?`).
  - `textDocument/signatureHelp` on a member callee (`this.bump(`, `counter.bump(`, `obj.bump(`) shows the declared signature with its parameter types, the one `nudo check` and the code lenses report. It used to return nothing or an empty parameter list. Inside a `static` member, `this.m(` resolves to the static method even when an instance method has the same name. A receiver whose type comes from an annotation resolves through the annotated class too (`function use(c: Counter) { c.bump(…) }`, `let held: Counter`): `c.bump(` used to fall back to `c.bump(…)` with no parameters.
  - The editor reads an unsaved buffer through the same candidate table the disk loader uses (`moduleResolveCandidates`): a TypeScript importer's `./lib.js` finds an unsaved `lib.ts`, and unsaved `.cjs` / directory-index files are found too. The editor used to look only at the bare path plus `.js` / `.mjs` / `.ts`, so a dependency that only existed in an unsaved buffer was read from disk — or not at all.
  - The Vite plugin merges the same supplementary diagnostics as the CLI, the editor and the agent tools (`collectCheckSupplementIssues`): a `@nudo:mock … from "./missing.js"` whose file does not exist is reported in a Vite build as `nudo:module-missing` instead of not at all. Unresolved `env` entries stay with the plugin's own env diagnostics.
- 01ddab6: Function values that the engine builds from the source (a closure returned by a function, a method in a returned object literal, a named function expression, a curried arrow held by a `const`) now carry the signature of their body on every face that reads them: `nudo check` signature rows, editor hovers and `whatIf`, and the declarations of `nudo export --format dts --dts-authority nudo` for JavaScript input.
  
  - The return slot of an unannotated function value is derived from its body: `export function makeAdder(n: number) { return (x: number) => x + n; }` publishes `(x: number) => number` instead of `(x: unknown) => unknown`, so a consumer's `const n: number = makeAdder(1)(1)` compiles and `makeAdder(1)("wrong")` is reported. `nudo check` prints `makeAdder(n: number) => (number) => number` instead of `… => (number) => ?`, including nested values (`() => () => …`).
  - The body is evaluated once per closure shape with the declared parameter domains, in its own call budget, after every other evaluation of the analysis. Budgets (`report.budget` in `nudo check --json` and `nudo health`) and the witnesses already collected are unchanged, and a body that cannot give a return type (budget hit, always throws, an unconstrained callback parameter) leaves the slot open as before.
  - A class method that reads a constructor parameter or an inherited method keeps the declared types: `class I { constructor(public x: number) {} m(): number { return this.x; } n() { return this.m() + 1; } }` publishes `n(): number` instead of `number | string`, and `m()` is no longer republished as `unknown` in the subclass.
  - A class method with no `return`, or `return undefined`, publishes `undefined` instead of `unknown`, the same as a module-level function with the same body.
  - A `for…of` loop over an `any` parameter no longer adds a type parameter that the source does not have: `function f(src: any): any { let last: any = 0; for (const v of src) { last = v; } return last; }` publishes `f(src: any): any` instead of `f<A1>(src: any): unknown | A1`.
  - The results of `Promise.allSettled` keep their `status` literals, so `if (r.status === "fulfilled") r.value` still narrows in a consumer (`"fulfilled" | "rejected"` instead of `string`).
  - Return values whose type comes from a source annotation keep the annotation's literal members: `function pass(p: { s: "x" | "y" }) { return p; }` publishes `{ s: "x" | "y" }` instead of `{ s: string }`. Literals observed from a call are still widened to their base types as before.
  - `export default helper`, where `helper` is a local function or arrow, publishes the helper's own signature (for example `(x: number) => number`) instead of `unknown`.
- 65744cf: Generated guards and schemas no longer report a missing key when the key is owned by a nearer prototype than `Object.prototype`, and zod schemas validate a `__proto__` slot on the raw input.
  
  - A required key is now "present" by property ownership in the `nudo export` guard, standard-schema and zod products: an own property counts, and so does a key owned by a prototype that is nearer than `Object.prototype`. The clause used to exclude `Object.prototype` members by name, so a `{ valueOf(): number }` slot reported `required valueOf` for `new Date(0)` and for `Object.create({ valueOf() { return 1 } })`. `{}` still reports `required`.
  - An optional key whose name is an `Object.prototype` member name (`toString`, `valueOf`, `__proto__`, …) no longer makes the zod product reject an object that does not own it: the emitted `z.preprocess` wraps the raw input in a `Proxy` whose `has` trap applies the same ownership clause to those member names (other keys keep native `in`), so an absent optional key is absent for `z.object` too. Value reads go through `get` with the original object as receiver, so an own or nearer-prototype value (data property or accessor) is still read and validated as in the guard and standard-schema faces. It used to read the inherited `Object.prototype` value and validate it, so `{}` against an optional `toString` slot was rejected while the other faces accepted it. Inputs whose shapes have no such slot are emitted unchanged.
  - The same optional slot in a `.d.ts` that nudo renders (nudo-inferred declarations: inferred shapes, contract-level optionality) no longer produces a type-level false red: it is published as `<value domain> | Function` (e.g. `{ toString?: (number | Function); size: number }`) instead of `toString?: number`. TypeScript gives `{}`, type-literal and non-generic interface types the apparent `Object.prototype` member (`toString: () => string`) and counts it as present, so a `{ size: number }`-typed value, an interface with only `size`, or `{}` could not be passed (TS2345) even though the guard, standard-schema and zod faces accept them. `Function` accepts every member name's apparent type; a zero-argument function type does not accept `hasOwnProperty`, `isPrototypeOf`, `propertyIsEnumerable` or `constructor`. A value outside the domain (e.g. `toString: "x"`) still fails to compile, required slots and non-member keys are published unchanged, and the runtime faces keep their conclusions: the published type only grows by an own function-valued key, which the runtime faces reject. Declarations emitted from source annotations (tsc declaration emit) publish the author's text as-is: the compile-time false red remains on that path until the annotation widens, while the runtime faces are nudo-generated and fixed there too.
  - A guard no longer rejects an object that lacks an optional key whose name is an `Object.prototype` member name (`valueOf`, `toString`, `__proto__`): it used to read the inherited prototype member instead of `undefined` and check that value.
  - The zod product of a shape with a `__proto__` slot validates the slot in the same `z.preprocess` callback as the other required keys, before parsing: a required slot that is absent reports `required`, and a slot that is present has its value checked. A required `__proto__` slot used to report `required` for every input, and an optional one was never checked. The remaining issues of the same input are reported together, and `z.output` is unchanged.
  - `z.input` of the schema node that wraps an object shape is `unknown` when the shape needs the presence preprocess: a `__proto__` slot, or an optional key whose name is an `Object.prototype` member name (such a shape used to be a bare `z.object`, so its `z.input` was the object type). For a function-parameter shape the enclosing object field is `unknown`, e.g. `{ p: unknown }`. `z.output` is unchanged.
  - A TypeScript annotation member named `__proto__` (`{ own: number; __proto__: { z: number } }`, in type aliases, interfaces, `Pick` / `Omit` and mapped shapes) is no longer dropped by the type mapping: inferred parameter types, `nudo check` signatures, `.d.ts` parameters and the guard / standard-schema / zod products all carry the member.
  - Entry and value slot tables keep a `__proto__` key as an own data property: `shape({ ["__proto__"]: … })` and `fn({ ["__proto__"]: … })` retain the field for the guard / standard-schema / zod products, the `.d.ts` parameter and the `nudo check` signature.
  - A destructured parameter whose source key is `__proto__` renders it in the `.d.ts` parameter (`{ own, __proto__: pv }`), resolves its nested contract entries (including copies of the nested slot table), and no longer gains a `"[object Object]"` phantom slot in the check signature.
  - Contract draft / emit / encode / decode slot tables and the analyzer's expected-value comparison keep a user `__proto__` key as an own data property (null-prototype tables), so contract lookup no longer misses it.
  - `IFACE_TABLE_VERSION` is 3 → 4: interface tables cached by an older build encode without a `__proto__` key, so they are treated as stale as a whole layer instead of being reused (a cache hit can no longer hide the fix).
  
  Unchanged: a key that only exists on a user prototype rooted at `null` (`class C extends null`) is still reported `required`.
- 5e6a661: Module specifiers are resolved by one table on every face, and the LSP symbol and navigation faces read the AST that keeps TypeScript nodes.
  
  - `@nudojs/core`: the NodeNext specifier rewrites (`.js` → `.ts` / `.tsx` / `.d.ts`, `.mjs` → `.mts`, `.cjs` → `.cts`, `.jsx` → `.tsx` / `.ts`) live in one leaf module (`algebra/contract/module-specifier.ts`, exported as `nodeNextSpecRewrites` on `@nudojs/core/internal`). The service's runtime module loader and annotation resolution used to keep a private copy of it; the dependency sidecar path had none.
  - `@nudojs/core`: a cross-file sidecar is looked up next to the source file the host loader actually hit, not next to the specifier string. In a TS project `import { add } from "./lib.js"` (and `"./lib"`) loads `lib.ts`, but the dependency path derived from the specifier was `lib.js` — a file that does not exist — so the sidecar was derived as `lib.nudo.js` and `lib.nudo.ts` beside the callee was never loaded. A call that violated the handwritten precondition passed `nudo check` (exit 0) while the same directory with the literal specifier `"./lib.ts"` reported it. The base is now the TS candidate whose source is identical to the loaded dependency source (`resolveSidecarBase`). When no candidate matches, the path is the real file: a `.js` source with a `.nudo.js` sidecar behaves exactly as before, and where `lib.js` and `lib.ts` coexist the loader's hit decides which sidecar applies.
  - `@nudojs/core`: the semantic index covers the binding face on an AST that keeps TypeScript nodes. `interface`, `type`, `enum` and type parameters are bindings (`SymbolKind` gains `interface`, `typeAlias`, `enum`, `typeParam`; `declare function` and overload signatures are `function`), a type-position occurrence resolves to a declaration that can be used as a type and a value position skips type-only declarations, signature parameters and type parameters open their own scopes, and enum member names, non-computed interface member keys and the qualifier of `import("…").X` are declaration names rather than name occurrences. On a stripped AST these nodes do not exist and the index is unchanged.
  - `@nudojs/parser`: `parse(source, { keepTs: true })` returns the tree with TypeScript nodes kept (annotations, interfaces, type aliases, enums, overload signatures) for read-only consumers; it is shared through the session AST cache alongside the stripped tree of the same source.
  - `@nudojs/service`: `load-module.ts` and `type-annotation-resolve.ts` take the rewrite table from core; the private `module-specifier-rewrites.ts` is removed.
  - `@nudojs/lsp`: definition, references, prepareRename and rename work for an imported name that only occurs in type positions — a `c: Cls` annotation, `import type { Cls }`, an interface, a type alias, an enum — and return the same result as a value use. Positions that are not names (an interface member key, an enum member name, the member of `Color.Red`) no longer answer at all, instead of falling through to an unrelated binding of the same name.
  - `@nudojs/lsp`: a rename is checked for conflicts against every file it edits, including the files where the name occurs only in type positions. A new name that collides with a type-only declaration in another file is rejected, where it used to produce an edit set that fails with `Duplicate identifier`.
  - `@nudojs/lsp`: `resolveRelativeModule` tries the NodeNext rewrites before the literal candidates. `import { shared } from "./dep.js"` in a `.ts` file resolves to `dep.ts` for definition / references / rename, as the extensionless `./dep` already did. A `.js` importer keeps Node's semantics: its `./dep.js` is not rewritten to a `.ts` source.
  - `@nudojs/lsp`: `textDocument/documentSymbol` and `workspace/symbol` list TypeScript declarations. An `export enum` was a zero-width `Variable` at `0:0` and `interface` / `type` were absent. They are now `Enum` (10, members as children), `Interface` (11, member signatures as children; a type alias is `Interface` too), each with the declaration's range and its name as the selection range. A `declare function` without an implementation is listed with the signature's own range; with one, only the implementation is listed.
  
  Tests: `packages/core/src/algebra/__tests__/sidecar-load.test.ts` ("跨文件侧车", including the dependency fingerprint that follows the same file, so an edit to `lib.nudo.ts` or to a second-hop `util.ts` reached through `lib.ts` invalidates cached reports), `packages/lsp/src/__tests__/lsp-symbols.test.ts` ("TS 声明进大纲与工作区符号"), `lsp-navigation-references.test.ts` ("类型位置的导入符号可导航", "LSP 模块解析认得 NodeNext 说明符"), `lsp-navigation-rename-edges.test.ts` ("改名冲突校验看得到只在类型位置出现的名字") and `packages/nudojs/src/__tests__/check-sidecar-read-error.e2e.test.ts` ("check 跨文件侧车").
- db4d876: Guard narrowing now covers the common TypeScript spellings that previously degraded to no narrowing or to a false `nudo:entry-may-throw`.
  
  - A `const` holding a guard condition can be used as the guard: `const ok = typeof x === "string"; if (ok) return x.toUpperCase()` narrows `x` to `string` (also `!`, `&&` / `||`, equality, `in`, `instanceof` and relational inits, and alias chains). A `let` alias, or an alias whose test subject is reassigned, stays unnarrowed.
  - `typeof o === "object"` / `typeof o === "function"` on an `any` / `unknown` value narrows to the object universe (open object, plus `null`) / a function, so `"key" in o`, member reads and `Object.keys(o)` inside the truthy arm are no longer reported as may-throw. The `null` member is only removed by a separate `o !== null` fact: `if (typeof o === "object") return "key" in o` without it still reports.
  - A discriminated union whose discriminant slots are literal types is narrowed by `x.kind === "a"`: the matching arm prunes the other variants, so reading the variant-specific field is exact (`number`, was `number | unknown`).
  - `v ||= y` narrows the keep arm of `v` to its non-nullish part: `let v = s; v ||= "x"; return v.length` with `s: string | undefined` is no longer reported as may-throw and `return v` is `string`.
  - A local `const s: T = init` enters the declared domain for `s` as `let` already did, so `const s: string = u` with `u: any` keeps `string` instead of collapsing to `any` / `unknown`.
  - `x as any` widens the value instead of replacing a known domain: `(o as any).a` with `o: { a: number }` stays readable and is not a may-throw; a declared `any`, or an assertion from an unknown value, still reports member reads.
  - The ternary and `&&` arm of an `in` or member `typeof` guard now uses the same narrowing as the `if` form, so `"a" in x ? x.a : 0` and `typeof x.m === "string" ? x.m.toUpperCase() : "n"` no longer report false errors or pollute the return type with `unknown`.
- eec666e: A declaration-face contract written as text (a generated sidecar from `nudo contract --emit`, a reviewed draft, the DSL echoed in diagnostics) is loaded back by evaluating it, and a member or an export named `__proto__` used to lose its obligation there: written as a plain key it is the prototype setter, not an own field. The fixes keep the obligation and the contract text valid JavaScript.
  
  - A generated `shape({ … })` / `fn({ … })` writes the `__proto__` key as a computed key: `shape({ own: lit(1), ["__proto__"]: shape({ z: lit(2) }) })`. Reloading the sidecar keeps the field (`effectiveContract(...)` fields `["own", "__proto__"]`); it was `__proto__: shape(…)`, which set the prototype and the reloaded contract had only `own`. Identifier keys (including Unicode and reserved words) are written verbatim as before, and other keys now go through the JSON-quoted form instead of invalid bare text.
  - `nudo contract --draft` for a class whose method is a well-known symbol emits one class-named bag per class — `export const Bag = { "@@iterator": fn({}) };` — never two exports with the same name, plus a hint that the key may also be written `Bag[Symbol.iterator]` or as a bag with the symbol key. Accepting the draft verbatim binds every listed entry (`0 info`; it was `1 info nudo:contract-entry-only`), and the loader accepts a bag key written as `"@@X"` or `[Symbol.X]` for the 13 well-known symbols. A string-key method of the same class is still drafted as `<Class>_<method>` and byte-for-byte unchanged.
  - A loop-carried binding, or a namespace export, named `__proto__` keeps its value: `for (const x of xs) { … __proto__ += x }` typed `xs: any` now infers `number | string` for the binding like a control binding (it was `Object.prototype`), and `import * as N` from a module that exports `const __proto__ = { a: 1 }` reads `N.__proto__.a` as `1` (it was `unknown`). The export is modelled as an own key on the namespace per the declaration face, so `Object.keys(N)` counts it — deliberately different from TypeScript's emitted `N.__proto__ = v`, which sets the prototype.
  - A class member named `__proto__` published in the inferred declarations keeps its signature: `class C { ["__proto__"](x: string) { return x.length; } }` publishes `["__proto__"](x: string): number;` (it was `undefined`), and a member held under a plain-object slot table survives loop widening.
  - A sidecar export aliased to a name that is not a plain identifier is kept when the sidecar is loaded: `const c = fn({ x: number() }); export { c as "__proto__" };` binds the contract for the export `__proto__`. The sidecar's exit table wrote it as a bare `"__proto__": c`, which set the prototype of that table, so the contract was lost and nothing was reported.

## 1.21.0

### Minor Changes

- 0d32f39: Reorganize the dts pipeline and tighten analysis/diagnostic behavior across the stack.
  
  - `@nudojs/service`: dts emission now goes through a single typed `DtsType` IR. Legacy `absToTSType` / `absToTSTypeB` helpers are no longer exported from the emit surface; class, module, value, signature, JSDoc and assembly stages live in focused modules.
  - dts: annotation gates, class inheritance/generic members, validator return widening, `export =` / `import = require`, namespace objects, `unique symbol`, user symbols and unresolved-member ledgers are covered by the new pipeline. Added a `tsc --strict` compile matrix and an independent hand-written `DtsType` oracle.
  - `@nudojs/core`: iteration and predicate internals are split into capability, guard, element, spread/rest, for-of/for-in, template-object, user-iterator, nullish, typeguard, discriminant and switch modules behind stable facades.
  - tsconfig/module resolution: inherited `paths`/`baseUrl`, `extends` arrays, paths wildcard longest-prefix selection and NodeNext `.js`/`.mjs`/`.cjs` specifier rewrites are covered by regression tests; runtime load and annotation resolution share one rewrite table.
  - diagnostics: CLI and LSP share protocol codes, severity and source-range parity tests; scope-dependent diagnostic set differences remain intentional.
  - `@nudojs/env` / `@nudojs/lsp`: host Node built-in resolution and path argument verdict order fixes are included.

### Patch Changes

- bd5a0a7: Annotation mapping, entry census and declared returns each have one decision point; dts and validator faces agree.
  
  - `@nudojs/core`: source-AST type annotations are mapped by the `TSType` node fold. The fold is exhaustive over Babel's `TSType` kinds (a new kind is a compile error; unsupported kinds return `undefined` instead of falling back to the text grammar). Mapped types (enumerable and wide key domains), `keyof` / indexed access / labeled-optional-rest tuples / type predicates / dotted `typeof` paths / inline `import("spec").T` / interface `extends` / utility types (`Partial` `Required` `Readonly` `Pick` `Omit`) map structurally. Imported declarations carry their nodes across files, so a construct maps identically within and across modules, and parameterised builtins (`Array<T>` `ReadonlyArray<T>` `Map<K,V>` `Set<T>` `WeakMap` `WeakSet` `Promise<T>` `Record<K,V>` …) keep their arguments.
  - `@nudojs/core`: one annotation-environment assembly point (`sameFileAnnotationEnv`) and one imported-type scanner (`importedTypesForSource`: text and node tables). A text-vs-node parity ratchet pins every construct (a new divergence fails; the baseline only holds "node more precise" entries).
  - `@nudojs/core`: fixes `nudo check` crashing with `Converting circular structure to JSON` on annotations such as `Map<string, Set<string>>` or recursive types with `Map` values.
  - `@nudojs/service`: `annotationEnvForFile` is the only file-level annotation environment (same-file declarations, relative imports, inline imports); edits to imported files invalidate it by stat signature instead of serving a stale table.
  - `@nudojs/service` / `nudojs`: a declared return annotation is the published contract. The dts signature publishes it whenever its type names resolve in the product module (the `tsc --declaration` answer), and the guard / standard / zod return faces validate the same domain. Unresolvable names fall back to the observed type with a `nudo:dropped-type-annotation` ledger line; declaration-vs-observation conflicts keep a `nudo:return-annotation-mismatch` note without changing the published type. The former shape whitelist and the covariant observed/declared choice are gone.
  - `@nudojs/core` / `@nudojs/service` / `nudojs` / `@nudojs/lsp`: the entry census is a single fact on `SemanticIndex` (names plus node-bearing entry infos). `nudo check` no longer scans a second legacy census, the service analyzer reads the same index, and LSP import binding / export definition read it too.
  - other carried fixes: `FormalParam.tsTypeNode` / `FunctionAnalysis.declaredReturnAbs` carry declaration evidence; class field declarations seed `$declDomain`; function expressions carry `paramTypes` / `returnType`; `$copy` transports `Abs.facets` for every shape; class surfaces keep `#private;` and `abstract` accessors; module dts projection appends `export {};` when it has no other module marker; overload export glue keeps alias/default extras; ambient `declare function` + `export =` emits the glue line; same-name namespace blocks merge members (including ambient implicit exports); non-exported enums referenced by public signatures are emitted module-locally; bigint literal terms render as `10n`.

## 1.20.4

### Patch Changes

- 322ad41: Resolve the remaining audit batch: type-text mapping, entry domains, narrowing, dts/validator projection, builtins, and contract-draft evidence.
  
  - TS annotations: same-file interface/type-alias references, generic type parameters and constraints, function/method signatures, index signatures, literal terms (including hex/bin/oct/BigInt/separators), readonly tuples, tuple labels, intersection merging, `keyof`, indexed access and template literal types now map into the entry domain. Explicit `unknown` annotations are declarations, not inference failures.
  - Check/entry: default initializers, destructured defaults, rest annotations and optional-parameter undefined arms seed the same entry domain used by dts/guard/zod/standard; local `let`/`var` annotations feed assignment reconciliation.
  - Narrowing: `typeof` narrows `unknown` and member targets, user-defined type predicates participate in call-site narrowing, `in` produces union pruning facts, member logical assignments write back, and switch/fallback arms apply negated guard facts.
  - dts/validators: annotation gates recognize rest tuples, global lib type names and `typeof` value references; literal and readonly declarations survive observed returns; class fields/accessors and object methods keep their signatures; module value aliases, default interfaces, `export type`, class expressions, user symbols and `unique symbol` render correctly.
  - Builtins: `Object.fromEntries` expands typed entry arrays; `String.match` and array iterators retain per-index/element domains; `flat` no longer joins the original element domain; abstract index reads do not invent an undefined arm.
  - Architecture: one annotation resolver now owns type-parameter / same-file / imported / built-in / `typeof` name resolution, and one `buildEntryDomain` feeds check, L2, service entry witnesses, dts and validators. Unresolvable annotations surface as `nudo:annotation-unresolved` instead of silently falling back to `any`.
  - Annotation names: relative / package `types` / tsconfig `paths` modules are resolved for type imports; explicit `unknown` and generic parameters now use provenance/term namespaces instead of silent `any`.
  - Provenance: `Abs` gains a `provenance` facet (`declared` / `observed` / `asserted` / `inferred` / `synthetic`); dts and validator projection use it to preserve declared literals and drop synthetic OOB arms at the boundary.
  - `contract --draft`: coercion calls and operator uses are not type evidence; drafts import the constraint `lit` alias, strip single-line JSDoc tails, keep throws in suggested bodies, and preserve generalized return obligations.

## 1.20.3

### Patch Changes

- b888b76: Close the BUG-174..238 audit batch: one judgment per fact across the evaluator, projection faces, migration tools, and reporting surfaces.
  
  **Evaluation and domains** — rest tuples keep their fixed prefix instead of collapsing to a single array element type; TS `null` / `undefined` / `void` annotations map to terms instead of degrading the whole annotation to `any`; optional parameters (`x?: T`) enter the entry domain with `undefined`; arrow parameters inherit contextual function types; `Object.prototype.toString` covers union / any / unknown receivers; computed array keys consult `Array.prototype`; `Object.assign` propagates the open-key-set marker; Proxy `ownKeys` honours trap-only and non-enumerable keys; `Map` / `Set` `forEach` forwards `thisArg`; `URLSearchParams.forEach` runs its callback; reflector symbol keys stay symbols; sparse-array descriptors skip holes and honour `enumerable`; typed arrays expose `@@iterator`.
  
  **Classes and effects** — `X.prototype` identity is keyed by class binding, so same-named classes in different scopes/modules no longer share prototype writes; `class X extends Array` keeps the subclass instance face; generator `.throw()` into a `try/catch` records may-throw only when the transpile-time catch facts allow a rethrow (`YIELD_CATCH_THROWS`); `JSON.parse(<abstract text>)` records `SyntaxError`; union receivers record the nullish arm only for declared entry domains, keeping guard-derived slot reads quiet.
  
  **Dts / export** — overload sets are emitted without implementation signatures (free functions) and with full overload sets (methods); inline-object method names, same-module enum type refs, and string/template literal types survive resolvability checks; default parameter values are type evidence; contract `any()` slots no longer mint generic parameters; namespace constants and annotated `const f: T = …` keep their declared types; inherited members substitute base type arguments and preserve `private` / `protected`; constructor overloads and parameter-property optionality, symbol members, and type-only export aliases are emitted; observed return values / guard-zod domains are widened to base types (including a single call-site sample), while asserted `@nudo:case` literals stay exact.
  
  **Migrate / strip** — folded YAML scalars preserve more-indented command lines; `migrate verify --with-tsc` rejects files outside the tsconfig project instead of reporting `ok`; strip keeps imports referenced from destructuring defaults, elides proven type-only re-exports, and surfaces package-specifier retain notes.
  
  **Reporting / tooling** — the per-function analysis cache no longer replays pre-synthesis snapshots or stale diagnostics across case modes; `health` prints the drift line alongside file errors and no longer labels a rewrite as `+1 new`; directive witnesses render as `debug "call@…"` instead of masquerading as call sites; `contract --from-dts --write` writes alias-shaped drafts; `contract --emit --json --dry-run` carries `dryRun: true` with an empty `written` list; `.d.mts` / `.d.cts` resolve `.mjs` / `.cjs` runtime siblings; vite `include` literals use the same path-shaped matcher as the service watcher.
  
  Compatibility notes: `@nudojs/core/internal` gains `absTypeForTsTypeText`; `@nudojs/service/emit` gains the observation-widening helpers used by guard/zod/standard. Observed return types in generated `.d.ts` and runtime validators are now wider by design (a call-site sample is not a function domain); asserted cases keep exact literals. These are additive or stricter-correctness changes, not API removals.

## 1.20.2

### Patch Changes

- cf4a389: Close the BUG-142..173 review batch: one judgment per fact across the evaluator, contract faces, migration commands, and IDE surface.
  
  **Evaluation** — user `@@toPrimitive` / `toString` / `valueOf` hooks are now executed once and their results feed `+ - * /`, relational compares, unary operators, templates, `String()` and `String.prototype.concat` instead of being discarded (BUG-142); conditional mutations inside `for..of` / array HOF callbacks are written back to the live receiver across `$copy` fork arms (BUG-161); `new Date()` carries a valid-time facet so `toISOString()` / `toJSON()` no longer report a false `RangeError` (BUG-154); constructor and host-global `new` paths distinguish non-constructors and expose host prototype members (BUG-151 / BUG-168); `JSON.stringify` handles unions of serializable values (BUG-148).
  
  **Contracts and check** — nested `number()` / `string()` gates reject definite non-primitives, nested `array(...)` requires an array (BUG-150 / BUG-152); `@generated` parameter names that no longer match formals are reported as drift (BUG-147); directive `any()` parses as `any`, and `unknown` serializes as `unknown` (BUG-162); JSDoc optional parameters survive nested type braces (BUG-163); unknown `nudo` / `nudo.check` keys warn, and `nudo init` writes the adoption baseline for typo'd configs (BUG-165); recursion-truncated suggestions emit actionable `adjust` actions (BUG-171), and `@nudo:budget depth` is capped at the host-stack safety ceiling (192) with unsafe quickfixes suppressed (BUG-172).
  
  **Dts / export** — default-export class methods resolve their export slot (BUG-153); class-method parameter annotations are carried through abstract methods and rest parameters (BUG-166 / BUG-173); object-literal member annotations and class return annotations are honored (BUG-156 / BUG-157); `declare global` blocks are mirrored (BUG-167); `contract --from-dts` preserves rest element types (BUG-146); contract emit/draft fall back to symbolic signatures when runtime witnesses are widened or partial (BUG-159); contract sidecar refresh is idempotent (BUG-169) and test freeze converges in one run (BUG-170).
  
  **TS syntax / migration** — namespace declaration merging, `export =`, constructor parameter properties, and `$`-prefixed operator hygiene are preserved through strip/transpile (BUG-149 / BUG-155 / BUG-160 / BUG-164); `migrate retire` judges each `tsc` invocation separately, and `migrate status` resolves subdirectory targets to their owning package (BUG-143 / BUG-145).
  
  **LSP** — `textDocument/signatureHelp` also handles `new K(...)` (BUG-144).
  
  Compatibility: the `@nudojs/core/exec` surface gains `$syncLive`; `CheckAction.kind` gains `adjust`; `check --abs` now seeds TS parameter annotations; `contract --emit` may add contracts for arithmetic return values that were previously skipped as not-projectable. These are additive or stricter-correctness changes, not breaking API removals.

## 1.20.1

### Patch Changes

- 795e322: Close the 34 bugs from the ABS-15 audit, grouped by root cause rather than patched one at a time.
  
  **`check`** — one judgment per decision, so the faces cannot disagree:
  
  - a `.ts` constructor annotation (including parameter properties) is now the instance field's domain, so `constructor(private size: number)` + `area() { return this.size * this.size }` reports `number` instead of an `any`-arithmetic `nudo:entry-may-throw` error while the dts face already said `number`;
  - definite throws during module initialization are detected: BigInt/Number mixing, division by a BigInt zero, `in` on a primitive right-hand side, and calling a member an object literal does not have;
  - the call-site local binding table records every declaration shape (parameters, `catch`, `for-of`/`in`, `let`/`var`, destructuring) as an explicit "no information" entry, so shadowing no longer reads the module-level `const` (false red) and destructured declarations reach the obligation check (false green);
  - a classic `for (const i = 0; …; i++)` head is a `const` again, so the always-throwing step is reported instead of staying green;
  - `nudo:capability-denied` joins the check-face diagnostic whitelist, so `nudo check` can report the cause of `unknown` like `nudo test` — gated on the report actually showing an inference failure (`nudo:unknown-inference`), so a plain `module.exports = …` file does not grow a warning about the `module` global while the same exports written as `exports.x` report nothing.
  - cross-file evidence from `--from` now resolves the default export name on both sides, so a renamed default import, `import { default as g }` and `ns.default(...)` are no longer silently dropped.
  
  **`nudo export`** — the publish gate is a semantic judgment (`degraded evidence on the published surface AND a declared contract`) instead of a three-code whitelist, with declaration truth taken from `effectiveContract`'s own resolution. Contract-face diagnostics always block; general degradation (`nudo:internal` / `nudo:unknown-inference`) blocks only when it is attributed to an entry that declared a contract (or carries no function, i.e. is module-level). Compatibility: a module whose contract fails to parse (`nudo:contract-syntax`) now blocks the export (exit 1, no artifacts, diagnostics surfaced) instead of publishing an "accepts everything" validator with exit 0; unannotated modules — and unannotated sibling entries — keep publishing and only see the degradation surfaced.
  
  **dts projection** — one resolvability predicate for type names (TS tokens, runtime globals, local classes, mirrored `interface`/`type`, imported names) plus the missing branches it exposed: `export =` for single-value CJS modules, member-wise types for `export default {…}` and arrays, real re-export statements for imported bindings, `extends`/type-parameter clauses on namespace members, and destructured parameters that render as a pattern the source can actually write. Compatibility: `<fn>Input` keys a destructured parameter by its field names rather than the internal `_p0` placeholder, which is not a public name and made the published validator reject the only legal call shape. Two boundaries are pinned: a module that exports a type (`export interface` / `export type`) alongside `module.exports = value` keeps the named-export projection (TS forbids `export =` next to any other exported element, which would make the artifact uncompilable), and an unannotated class getter whose body has more than one `return` projects `unknown` instead of the first return's type (a single-return pick would be narrower than the runtime value).
  
  **LSP** — completion decides the lexical context with a per-character scanner (line and block comments, quotes, templates with `${}` nesting, regex bodies and character classes), so a continuation line inside a multi-line template or comment no longer offers rewrites of the literal; member completion merges the instance/static class member table from core's single class-body scan.
  
  The `check` entry census behind these runs on the semantic binding index (ADR 0001 stage 1), and stage 1 slice 4.3 replaces the publish gate's shadow comparison with the semantic verdict it was measuring. The public `.` export surface is unchanged.
- 161d156: Switch the `check` entry census to the semantic binding index by default (ADR 0001 stage 1, slice 3). This closes the audit's false-green export shapes: destructured exports, default object literals, anonymous default classes, CJS / ESM class expressions are now real entries. Two index-precision fixes land with it: getters / setters are no longer treated as callable entries, and nested function declarations are no longer mistaken for module-level entries (previously produced false `nudo:opaque-result`). The legacy census remains reachable via an internal fallback switch, and the index-face state is part of the check memo and service file/function cache keys so flipping it cannot replay stale results. The public `.` export surface is unchanged. Stage 1 slice 4.1 adds an internal, off-by-default publish-gate shadow comparison between the existing diagnostic-code whitelist and the typed `Evidence` verdict; it only records divergences and does not change any export decision. Stage 1 slice 4.2 switches only the **diagnostic surface**: `nudo export` now prints degraded evidence codes (`nudo:internal`, `nudo:unknown-inference`, …) instead of silently dropping them; blocking and exit codes still follow `EXPORT_BLOCKING_CODES`, so no export decision changes.

## 1.20.0

### Minor Changes

- aff6b7c: Add `number().finite()` and sound relation-complement narrowing.
  
  `number()` includes `NaN` and `±Infinity`, so a sequential guard such as
  `if (x < 1) return 0; return x + y;` cannot assume `x >= 1` on the fall-through
  path (`NaN < 1` is false). `number().finite()` adds the missing non-NaN evidence;
  when it (or any numeric bound) is present, the evaluator refines the
  fall-through / else arm with the complement of the relation guard at runtime
  (`$refineRelComplement`, fail-closed without evidence; the arm's Phi and
  `$refineNotNaN` also count as evidence). NaN guards (`Number.isNaN(x)`,
  `x !== x`, `x === x`, `!Number.isNaN(x)`) establish `ne(x, NaN)` on the arm
  where that holds; `Number.isFinite(x)` is one-sided (true arm only). A `const` / `let` /
  `var` alias such as `const ok = Number.isNaN(x); if (!ok) { … }` is resolved in
  the same function body or at module top level (a written alias name or guarded
  variable, loop-header shadowing/assignment, catch parameters and function
  boundaries drop the alias). A user-shadowed `Number` disables the builtin
  guard fact (fail-closed). De Morgan spellings
  (`x < 1 || y < 2`) are complemented per disjunct. The previous unproven results
  for bare `number()` are unchanged.
  
  Literal `NaN` / `±Infinity` arguments (including `0/0`, `Number.NaN`,
  `Number.POSITIVE_INFINITY`) now violate a `finite` precondition instead of
  passing silently; `NaN` and `±Infinity` globals are modeled as literals.
  
  兼容性：新增 builder 方法与非 NaN 证据下的精度收紧；未使用 `.finite()` 的
  既有契约输出逐字节不变。

### Patch Changes

- c93a32d: Cache directive-scope scanning per AST and version facet keys.
  
  `listFnDirectiveScopes` was re-walking the whole AST for every function query
  (`findFnDirectiveScope` is called per function by `checkSource`), i.e.
  O(functions × nodes). A WeakMap keyed by the parsed AST makes it one walk per
  file: `@babel/parser/lib/index.js` (0.49 MB) check
  13,179ms → 4,675ms (-64%). The AST is immutable during analysis and
  `parseSource` returns the same object for the same source, so caching cannot
  change results; a regression test pins the identity.
  
  `facetKey` now carries a `v1:` prefix (`FACET_KEY_VERSION = 1`) so future
  kind/prefix/order semantics changes get a fresh key space; empty facets still
  encode as `""`. Facets are also pinned as observation-only (not part of
  `leqAbs` / `formatShape`) — promoting a slot to value semantics requires the
  Shape migration gate (gold + real-package zero-FP + differential corpus).
  
  兼容性：内部缓存键与性能变化；未使用 facets 的 Abs 键逐字节不变。
- 190761e: Propagate the source filename into parse-mode selection for pure-JS paths.
  
  `parseSource` already skips the strip-types pass for `.js/.mjs/.cjs/.jsx`
  (structurally a no-op there), but service / transpile / module-graph / fingerprint
  / directive-scan call sites omitted the filename, so JS sources were parsed in
  ts mode and paid two extra full-AST walks. Threading `filename` from
  `analyzeFile`, `transpileModule`/`runTranspiled`, the abs module graph, load-deps
  fingerprints, directive extractors and `localNamedExports` drops a 9.14 MB
  self-contained JS file from 20,755ms to 14,594ms (-29.7%); the remaining
  strip-types share in the profile is ~2% (`checkSource` path 1.7%).
  
  兼容性：解析模式由文件扩展名决定（缺省仍为 ts 模式，未知扩展名行为不变）；
  `.js` 里的 TS-only 语法仍是 syntax-error（Bug 114 / Bug 451 口径不变）。

## 1.19.1

### Patch Changes

- 86bc56e: Fix: conjunctive guard facts now accumulate across parameters (issue #185), without weakening the NaN complement red line.
  
  - `matchRelIdentLitComposite` keeps **every** guarded name in a relational conjunction (`x >= 1 && y >= 2`), exposing the non-first names as `RelGuard.others`; `narrowRelArmThunk` applies them all as `$refineRel` shadow rebindings in the fact arm. Same-name bounds stay in `extra` (tightest per operator, unchanged).
  - `&&` short-circuit cons arm (right operand) now receives the left operand's relational guard (`relGuardOf(expr.left)`) — `x >= 1 && (y >= 2 ? x + y : 3)` keeps `x`'s bound inside the right side.
  - New `relGuardOfNegation` / `narrowRelNegationArmThunk`: when the test is `!(A ∧ …)`, the **false** arm (early-return rest path, `if` else arm, ternary alternate, `||` right operand) soundly asserts every relational conjunct of `A` — `!` is exact boolean negation, so NaN cannot slip through (`!(x < k)` false ⟺ `x < k` true). Bare relational complements (`if (x < k) return …;` rest path) remain un-narrowed per Bug 1115.
  - Result: `x >= 1 && y >= 2 ? x + y : 3`, `if (x >= 1 && y >= 2) { return x + y } return 3`, and `if (!(x >= 1 && y >= 2)) return 3; return x + y` now discharge `return number().ge(3)`; the sequential guard-clause and De Morgan spellings stay `nudo:unproven-return` because `number()` admits NaN (`add6(NaN, 5) = NaN`), which is the correct verdict.

## 1.19.0

### Minor Changes

- 09d49af: Feat: architecture debt A6 — fn shapes carry an optional overload set, and calls dispatch by argument shape (closes the Bug 827 / A5 false red).
  
  - `Shape` fn branch gains optional `overloads?: FnOverload[]` (`{ paramTypes, returnType }[]`, declaration order = TS resolution order). Absent ⇒ every existing shape, key, and projection is byte-identical.
  - `instantiateReturn` dispatches on overloads: first arm in declaration order whose arity matches and whose params accept the arguments (per-param `leqAbs`, α bound/substituted per arm) supplies the return face; zero hits fall back to the union return face (no invented may-throw). Union face (`paramTypes`/`returnType`) stays the authoritative extensional face — `leqAbs`, `formatShape`, dts/schema/guard read only it; overloads are a dispatch refinement, not assignability.
  - Harvester: top-level function overloads and interface/class method overloads both snapshot arms **before** the union-face merge (shared `collectOverloadArms`; Bug 807 two-path parity preserved). `HarvestSig` gains `overloads` so disk-cache round-trips keep the dispatch face; `HARVEST_DISK_ABI` v13 → v14 (old entries miss cleanly instead of silently losing overloads).
  - `absKey` includes overloads (distinct overload sets no longer share memo/fingerprint); `substShape` substitutes arm Abs data; `snapshotAbs` deep-copies overloads and now carries the fn impl side table (A7 mirror — snapshots no longer degrade to shape-only).
  - Evidence: types-only package with `convert(x: string): string; convert(x: number): number;` — `nudo check` goes from 2 L2 `entry-may-throw` false reds (`method 'toFixed' missing on string receiver` / symmetric) to OK, matching `tsc --strict` exit 0; `useNum() => string` / `useStr() => string` exact. Gold/recall/real-package gates 223 green; harvest + emit + differential 1434 green.
- e1e6892: ABS-01: constraint / lemma grammar — arithmetic relations, dependent return contracts, and contract-internal binders.
  
  - `@nudo:assume` and `@nudo:invariant` accept simple arithmetic expressions (`name`, `number`, `name ± number`): `@nudo:assume i + 1 <= n`, `@nudo:invariant i < n`. Multiplication / division / parentheses stay malformed with the existing fail-closed diagnostics.
  - `@nudo:contract return <rel> <expr>` builds a dependent return obligation on the return term (`return > x`). IEEE-sound proof rule added for non-strict offset comparisons (`round(b + c) >= b`, `c >= 0`); strict `>` / `<` on unbounded operands report an honest unprovable warning (2^53 + 1 = 2^53 is a real counterexample), never a false red.
  - Contract-internal binders: `bind(name, constraint)`, `ref(name)`, `ref(name).at(path)` with scope = one constraint tree. `EffectiveContract` carries a cross-slot binder table so `fn({...}, array(ref("b")))` can reference a binder declared in a callback slot. Unbound refs fail closed (`nudo:contract-load`) and never degrade to `any()`.
  - Refs are resolved before proofs / instantiation / entry-Abs projection, so a ref slot cannot pass as an obligation-free `any()`.
  - Public surface additive: `bind` / `ref` / `rel` builders plus `BinderTable` and resolver helpers (public API snapshot updated).
- ca8005b: ABS-02: explain where `unknown` / `any` came from (observation-only side channel).
  
  - New `buildUnknownExplanations` / `formatUnknownExplanations` (core) derive a stable, deduped reason list from existing observation faces (signatures, issues, budget, eval fallbacks) — no Abs field, no cache-key or `leqAbs` change; cold/warm results are untouched by construction.
  - Reasons: `budget` / `missing-env` / `unsupported` / `eval-failure` / `no-contract` / `explicit-any` / `inference-failure`, each with an actionable suggestion. Cycle truncation says explicitly that `@nudo:budget` cannot help.
  - `nudo check --explain-unknown` prints the list after the human report; default output is byte-identical and `--json` / `--gitlab` machine contracts are unaffected.
- 869f22d: ABS-07: sound implication upgrades — order closure, square lower bounds, DNF, oracle caching.
  
  - Order closure (the provable difference fragment): pure order facts between single atoms (`x <= y` / `x < y`, no arithmetic shift, no rounding) are stored as a graph and closed with a BFS that tracks strictness. Transitive goals (`x<=y ∧ y<=z ⇒ x<=z`), strict chains, and dual directions now prove; unsound directions stay unproven.
  - Simple non-linearity: `A*A >= c` proves when `A` has non-NaN evidence (`c <= 0`), or a non-strict lower bound `L >= 0` with `fl(L*L) >= c` (monotone rounding). Strict targets stay unproven — `x > 0 ⇒ x*x > 0` is false at `x = 5e-324` (underflow).
  - DNF rewrite for conjunctions with nested disjunctions (`A ∧ (B ∨ C)`) is an equivalence-preserving expansion (cap 32) — only fewer misses, no new proofs of invalid goals.
  - IEEE counterexamples are pinned as must-stay-unproven: `x <= y ⊬ x-y <= 0` (`Inf - Inf = NaN`) and `x >= y+1 ⊬ x-y >= 1` (`2^53 + 1 = 2^53`).
  - Optional implication oracle: answers are cached per oracle identity and `(phi, pred)` (512 entries, deterministic-oracle contract). Default remains fail-closed with no oracle.
  - Gold suites (recall = precision, real-package zero-FP) stay green.
- 09f5ff8: ABS-08: automatic loop-invariant candidates (phase 1 — observation only).
  
  - The loop widener records numeric bounds of scalar loop-carried bindings across observed iteration snapshots. When widening actually happens, these become **candidates** surfaced as `nudo:invariant-inferred` info diagnostics with the observed bound and sample count.
  - Candidates never participate in proofs: an observed extreme over a bounded number of iterations is one-sided evidence, not a proved invariant. Only an explicit `@nudo:invariant` declaration enters the proof (audited via `nudo:invariant-relied`) — so inference cannot introduce false greens.
  - User declarations override candidates for the same binding (no duplicate hints).
  - Bounded loops that never widen produce no candidates (no noise).
  - Diagnostics docs updated (EN + zh).
- df56e83: ABS-09: coinductive `leqAbs` for recursive types.
  
  - `leqAbs` now keeps a path-scoped `(src, tgt)` assumption set: a pair already being checked is assumed to hold, which is the maximal-fixpoint semantics of equirecursive subtyping. Recursive lists/trees, mutually recursive shapes, and recursive brands no longer fail with `leq depth exceeded`.
  - Assumptions are removed on exit (including failed branches), so a failure in one branch can never be rewritten as success on retry (no false greens).
  - Genuine mismatches still report the shortest field path (`field value: ...`), not a depth failure.
  - The depth guard stays as a bounded safety net for non-recursive deep structures (raised 32 → 64, since real recursion now terminates coinductively).
  - New fixtures: isomorphic-but-distinct recursive lists, value-domain mismatch, mutual A/B recursion, recursive brand inner, and the deep-nesting safety net.
- af8173b: ABS-10: cross-instance post-summaries for function instantiation (conservative phase).
  
  - New summary layer (`key/fn-summary.ts`): the post `Abs` of a body evaluation plus its α variable order, keyed by function identity (source hash + name + deps fingerprint + sidecar fingerprint) × instance key (α-normalized args + Φ, including the conf digest).
  - A new `PolyFn` instance (same function/context, e.g. re-generalized with a different display label) can hit the summary instead of re-running the body; results are α-renamed back to the caller's names and are byte-identical to the body path. The instance-level memo stays the first layer.
  - Only pure contexts participate: `refine` / `inject` / custom budgets (unhashable closures that change body semantics) bypass the store entirely; seeded analysis windows neither read nor write it.
  - `resetGeneralizeMemo()` clears the summary layer too (explicit invalidation hook; no cross-round object reuse).
  - Bounded at 4096 entries (oldest evicted); stats exposed on the internal module for observability.
- 61c22d5: ABS-11: contract conjunction and projection precision.
  
  - `and()` (`andC`) now conjoins structural forms: shape ∧ shape (field-level, missing fields preserved, same-field constraints recursively conjoined), array ∧ array (element-level; node preds such as length bounds kept), union ∧ union (member cross-product, capped at 16), and fn ∧ fn (per-parameter and return conjunction; throws merged as a union). Contradictory forms stay fail-closed: prim mismatch, structural × incompatible prim, different structural kinds, and binder/ref/rel conjunction conflicts throw the same conflict path as before.
  - `formatConstraint` renders structural nodes' own predicates and optional flags (`array(number()).min(2)`, `shape(...).optional()`), so length obligations are no longer invisible in diagnostics/derivation output.
  - dts projection treats contract and derived HOF relations as a **conjunction**: when a hand-written contract covers some parameters, HOF α variables are structurally unified with the contract Abs (elements / tuple slots / object slots / fn params+returns) and uncovered parameters plus the return position keep their β links instead of degrading to `unknown` (e.g. `processItems<B_transform>(items: number[], transform: (x0: number) => B_transform): B_transform[]`).
  - Discriminant exhaustiveness warnings are intentionally deferred: the plan requires zero false positives, and no low-noise heuristic is available in this batch (documented in the test header).
- c8aac63: ABS-14: bounded function-level summaries (5 commits on branch `abs-14`, soundness gate revised 2026-11-13).
  
  - Single summary cache: `key/fn-summary.ts` now carries optional `formals` / `argKeys` / `bounds` / `pre` / `eff` and a per-function entry (`fn\0<scope>`) on the SAME Map; `fnSummaryStats()` keeps its instance-level meaning, function-level hits/rejections are exposed by `fnSummaryFnLevelStats()` (`hits` = entry found, `applied` = actually substituted).
  - Simple bounds with one-way alpha dependency (`key/summary-bounds.ts`): reverse deps, unbound vars and complex app terms fail closed; `TypeParam.bounds` is additive and write-only in this phase (no product consumer yet).
  - Fast path (`key/summary-fastpath.ts`): a hit requires all of
    - **positional formals** (`formals[j]` = the top-level var of the j-th argument; non-var or aliased arguments fail closed) — storing the sorted `varOrder` used to transpose arguments (`f(z,y)` → `f(p,q)` returned `q - p`);
    - **arg isomorphism**: per-position α-normalized `absKeyWithConf` keys (shape × term × pred × conf) — a kind-only signature used to reuse `{x:1}` summaries for `{y:"s"}`, length-2 summaries for length-3 tuples, and `Date` summaries for `RegExp`;
    - **full precondition**: the formation-time Φ (`pre`, renamed formals → current argument vars) must be implied by the current Φ — checking only the simple `bounds` projection dropped `app`-term conjuncts, so `x % 2 === 0`-formed summaries leaked to unconstrained calls.
    Then `substAbs(post, map)` is applied instead of re-running the body. `bounds` stays as observable metadata only.
  - All three conservative channels are on by default (`crossModule`, `bodyUnavailable`, `budgetTruncated`); the degraded channels are verified independently (`abs14-degraded-channels.test.ts`), gated off `symbolic` runs on the read side as well, and their substituted results stay in the instance memo only (cross-instance summaries keep "came from a real body evaluation" provenance).
  - Equivalence gate: `abs14-equivalence-baseline.test.ts` (7 pinned body-path samples) plus `abs14-fastpath.test.ts` calling `diffAgainstBodyBaseline`. The fast side now clears the cache stack, uses a fresh PolyFn and a witness Φ (`ABS14_GATE_PHI`), so layers 1/2 must miss and the test asserts `applied` grew — the earlier version re-read the same memo entry and never exercised the function-level path.
  - dts projection: HOF signatures no longer emit type parameters that are not referenced by any parameter or return position (`abs14-dts-reachable.test.ts`).
- 897b19f: > **版本定性（2026-11-05 产品裁决）**：本批**不判定为 breaking 变更** ⇒
  > changeset 不写 BREAKING / Migration 标注；下方「兼容性」段落只是升级时的
  > 注意点，不是迁移要求。发布级别仍按此前决定走 **minor**（additive 能力 +
  > 暂无外部用户），不占 major、不触发 `scripts/gate-major.mjs`。
  
  `Abs` 现在携带可选 `facets` 槽位容器（`callable` / `protoOwnKeys` / `brand`），三个槽位均已在引擎内启用。缺省不出现 ⇒ 旧 `Abs` 的键、投影与 `leqAbs` 接受集逐字节不变；但**带上槽位的值**在以下面给出比以前更精确的判定：
  
  - `callable`：类值裸调用判据不再只靠 `class-mark.ts` 的 WeakMap 与 `_rest` 形参启发式 ⇒ 快照 / `substAbs` / 重铸后的类值仍定抛 `TypeError`。该槽位表达「无 `new` 的 [[Call]] 定抛」，**不是**规范 `IsCallable`。
  - `protoOwnKeys`：原型对象的自有键集随值携带（`Object.getOwnPropertyNames` / `Object.hasOwn` / `getOwnPropertySymbols`），不再只能按 brand 名查固定表。
  - `brand`：生成器对象身份随值携带，dts 的 `iteratorTSType` 不再只靠 `next` / `@@iterator` 槽启发式 ⇒ 丢了内部协议槽的重建产物仍投影 `Generator<T>`（泛型实参照旧推导，不输出裸名以免 TS2314）。
  
  兼容性：直接构造 `Abs` 字面量 / 只读取既有字段的代码无需改动 —— `facets` 缺省即旧行为。用 `Object.keys(abs)`、结构化克隆或自有实现的序列化器枚举 `Abs` 全部字段的内部代码，需容忍新增的可选 `facets`（不读它即与旧行为一致）。`absKey` 只对**非空**容器进键 ⇒ 带槽位的值会自然得到不同的 memo / 指纹，无需手工清缓存。core `formatShape` 的展示面**不发布**生成器身份（既有契约，逐字不变）。
  
  **残余批次（同批发布）**：
  - **A2 声明/收割面**：`declare class` 类值挂 `callable:false`；`JSON.stringify(obj, 类构造器)` 由 `may-throw` 升为确定抛 TypeError。`HarvestSig.fn` 新增 `callable` 字段、**`HARVEST_DISK_ABI` v14 → v15**（`~/.cache/nudo/deps/` 旧收割缓存会干净 miss，无需手工清理）；`harvestedValueToAbs` 的 `absFunction` mock 重建也整包搬运槽位。
  - **A10 内建原型**：`Array` / `Object` / `Map` / `Set` / `Promise` / `String` / `Number` / `Date` / `RegExp` 等的 `Object.getOwnPropertyNames` / `Object.hasOwn` / `getOwnPropertySymbols` 由保守 `string[]` / `boolean` / `symbol[]` 升为与宿主**动态对拍**的精确面（键集随 Node 版本给出各自真实值，不写死清单）。
  - **A10 用户类原型交错定义序**：`EvalClassSpec` 新增可选 `protoMemberOrder`（`transpile/class-emit.ts` 按类体源码序登记、`declare.ts::rekey` 同步换名）。`Object.getOwnPropertyNames(用户类.prototype)` 对「方法与访问器交错定义」的类由保守 `string[]` 升为与宿主对拍的**精确有序表**；静态 / 私有成员不列入。手写 spec / mock 桥 / 旧产物无该字段 ⇒ 回落旧保守域（零回归兜底）。
  - **A11 TReturn / TNext**：`AbsFacets` 新增可选 `genReturn` / `genNext`，dts 输出 `Generator<T, TReturn>` / `AsyncGenerator<T, TReturn>`（恒带类型实参，无 TS2314）。本轮进一步接通 **TNext 保守域**：`makeGenObject` 填 `unknown`（引擎不建模 `.next(v)` 入参 ⇒ 与 TS 该类型形参默认值等价，**不是精度承诺**），`iteratorTSType` **仅当** `facets.genNext` 存在才输出第 3 实参 ⇒ `Generator<T, TReturn, unknown>`；三实参仍恒带 `<…>`，无 TS2314。手工构造 / 无 `genReturn` 的旧 Abs 输出逐字不变；填真实 v 域依赖 A1 步骤 4 真挂起（明确停点）。
  - **A1 步骤 2 骨架（零语义）**：`exec/match-iter.ts` 把 7 个元素面读出函数收口到模块私有的幂等触发器表，生产侧不登记 ⇒ eager 时序与全部值面逐字不变；不进任何 barrel，公共 API 冻结不变。为后续「首消费点触发」预置接线，不改变任何对外行为。
  - **schema / standard / guard 生成器身份投影：已实施，另立 patch changeset**（`.changeset/generator-identity-validator-fix.md`）。产品裁决「收紧是 bug、不判定为 breaking 变更」⇒ 三面按 `facets.brand` 统一收紧；`emit-bug-130` 的无 brand 夹具仍逐字不变（负控制）。`z.instanceof` 路径经运行时实证仍不可行。实施记录见 `docs/design/architecture-debt.md`，生产接线回归见 `emit-generator-identity-poc.test.ts`。
  
  兼容性（补充）：① 自行解析磁盘收割 JSON 或依赖 `HARVEST_DISK_ABI` 的下游需接受 `HarvestSig.fn.callable` 新字段（旧缓存按 v15 自动失效）；② 枚举 `Abs.facets` 全部字段的代码需容忍新增的 `genReturn` / `genNext`（不读即旧行为）；③ 曾断言内建原型 `gOPN` 为 `string[]` / `hasOwn` 为 `boolean` 的内部测试需改为与宿主对拍的精确断言；④ 解析生成器 dts 类型实参的下游需容忍**三实参** `Generator<T, TReturn, unknown>`（无 `genNext` 的旧手工 Abs 仍两实参 / 一实参，逐字不变）；⑤ 自行构造 `EvalClassSpec` 的下游可忽略新增的可选 `protoMemberOrder`（缺省即旧两表拼接口径），但曾断言交错类 `gOPN` 为 `string[]` 的内部测试需改为精确有序断言。
  
  Evidence: 三槽各独立全仓回归 0 新增失败；最终 2159 文件 / 17191 用例 0 新增失败；金标 1.0/1.0、真包 0 FP、差分语料 0 回退、公共 API 冻结未变。发布级别按 2026-11-05 产品裁决：整批不判定为 breaking 变更 ⇒ 不写 BREAKING / Migration 标注，仍以 **minor** 发布（`scripts/gate-major.mjs` 不触发）；一旦有外部用户依赖这些包面，即刻回到 `docs/versioning.md` 的「1.x + API/schema break ⇒ major」。
- 4fc7e19: Rename the remaining Nudo `interface` terminology to `contract` end to end.
  
  - Core: `effectiveInterface` → `effectiveContract`, `InterfaceSource` → `ContractSource`, `InterfaceTierInfo` → `ContractTierInfo`, `interfaceTierOf` → `contractTierOf`, `takeInterfaceDiags*` → `takeContractDiags*`, and the `algebra/interface/` directory → `algebra/contract/`.
  - Service: `emitInterface` / `draftInterface` / `interfaceSurface` → `emitContract` / `draftContract` / `contractSurface`; `interface-*.ts` files → `contract-*.ts`; `ifaceCacheKey` → `contractCacheKey` and the disk-cache namespace `iface` → `contract`.
  - Diagnostics: `nudo:interface-*` → `nudo:contract-*` (no alias layer).
  - CLI/LSP: CodeLens titles `⚡ persist contract` / `↻ update contract` / `⚡ draft contract`; agent messages `no contract found` / `no contract changes`; `CheckIssue` actions and hover/inlay fields use `contractSource` / `contractDisplay` / `contractActive`.
  - Docs, examples (`contract-derivation/`, `contract-draft/`), API snapshots, and website references updated.
  
  TypeScript's `interface` keyword, Babel AST `TSInterface*`, and historical release notes are intentionally unchanged.
- 533c8c6: **A1 步骤 3 落地：生成器体从构造期挪到首个消费点**（`docs/design/generator-laziness.md` §5.3）。此前 `$gen` 在构造期一次性跑完整个体收集 yield 序列；现在构造期只产一个空壳并登记一次「待跑体」触发器，`next()` / `.return()` / `.throw()` 与 7 个元素面读出任一先触达才跑体，把完整结果 in-place 合并回壳。
  
  - **值面收益**：body thunk 捕获活绑定（实验 D）⇒ 跨函数消费读到**消费时刻**的外层绑定，与原生一致（`yield n` 在 `n = 9` 后消费得 `9`，此前给 `0`）。构造点 c1/c2 从步骤 1 的 `0 | 1` / `"" | "ab"` 过近似收敛为精确的 `0` / `""`；容器 mutator 的长度域过近似也收敛为精确 `0`。
  - **副作用只跑一次**：触发按 Abs 身份幂等 + 同一延迟体族的 `ensureFresh` 缓存 ⇒ 绕开实验 E 的「重跑重复副作用」；`n++` 在构造 + 多次消费后仍只加一次。
  - **两条不变量保障**：① core 求值入口 `callTranspiledExportFull` 在收口时排空未触发的壳 ⇒ 「构造后从不消费」的既有 eager 值面契约（Bug 212 / 族 01 数字下标）与 service 侧 `.d.ts` 纯投影的元素域**都不退化**（端到端 `Generator<number | string>` 等与改前逐字一致）；② 触发器按族广播到 `snapshotAbs` / `$copy` 的所有别名，副本先消费时原对象与副本的元素面 / `genElements` 都完整。
  - **改动面**：`runtime/async.ts`（`collectGenBody` 抽出 + 空壳 `$gen` + `mergeDeferredBody` + 协议三方法首调转发）、`exec/match-iter.ts`（触发器带目标身份、别名广播、pending 排空）、`exec/run.ts`（求值收口排空）。公共导出形状未变，`registerGenTrigger` / `fireGenTrigger` / `drainPendingGens` 均不进任何 barrel。
  - **已知边界**：步骤 4「真挂起」未做 ⇒ 首 yield 之后的写仍在首次消费时一次跑到底（§5.5 的 c3/c4 不逐点精确）；`eval-generator-cross-function-consume.test.ts` 保留 1 条 `it.todo` 作验收清单。
  
  回归：新增 `exec/__tests__/gen-deferred-body.test.ts`（5 例，直接钉构造期零体求值 / 只跑一次 / 幂等 / 别名广播 / async 同编）；`eval-generator-cross-function-consume.test.ts` 由「现状钉 + 3 todo」升级为 4 例 R3-b 验收；Bug 212 的 5 条精确断言与步骤 2 骨架的 2 条负控制按新语义重订（全部为精度提升或契约前提变更，**无精度回退**）。全仓结果见当日工作日志。按整批裁决发 **minor**，不写 BREAKING / Migration 标注。
- 951b256: **静态元素域通道（「第三种」）**：把生成器的元素域从「隐式编码在 `shape`
  数字下标槽、dts 靠 `CANONICAL_INDEX` 正则反推」升级为随 `Abs` 值携带的
  显式承载位，并把源码返回类型注解从「可覆盖观测」降级为**一致性校验**。
  
  **core**
  - `AbsFacets.genElements?: Abs[]`：`makeGenObject` 填 `$gen` 的**完整 yield
    序列**（`full`，不是 `$arr` 之后可能 widen 的 `els`；Bug 53 点名前者才是
    权威数据）。`shape` 数字槽**并存不替换**，消费点 / 族 01 口径不变。
  - `cloneAbsFacets` 拷贝数组（Abs 元素按引用共享）⇒ `snapshotAbs` /
    `substAbs` / `renameAbs` / `join` 四处经统一 clone 自动搬运，副本不串台。
  - `facetKey` 新增 `ge:` 段（逐项 `absKey`）⇒ 元素域不同的生成器不共享
    memo / 指纹；无 `genElements` 的旧键逐字节不变。
  
  **service**
  - `iteratorTSType` 优先读 `genElements`，**严格 fallback**：字段为
    `undefined`（手工构造 / 静态收割 / 旧 Abs）时仍扫数字槽 ⇒ 旧产物逐字不变。
    端到端实测 fork 分支 `if (f) yield 1; else yield "s"` 从
    `Generator<unknown>` 恢复为 **`Generator<number | string>`**；只有
    `genElements`、无数字槽的手工 Abs 也能投影出精确元素类型。
  - `FunctionAnalysis.declaredReturnType` 透传 `nudoReturnTypeText`（此前全仓
    只有写入、无读取点）；新增 `nudo:return-annotation-mismatch` 台账：
    声明与观测同为单一基类型且互斥时留痕，**产物恒用观测口径**（不覆盖、
    不用声明兜底）⇒ 不重演 BUG-168 在形参位修掉的「两面相反裁决」。
    联合 / 泛型 / 字面量 / `unknown` 一律不判，避免 widen 口径差异被误报。
  
  兼容性：`genElements` 是可缺省槽位；静态声明收割（harvest）不构造生成器
  运行时值 ⇒ 不进 `HARVEST_DISK_ABI`，冷 / 热产物一致。公共导出符号名不变
  ⇒ 公共 API 冻结不受影响。
  
  **已知边界**：**不解锁 A1 步骤 3** —— `genElements` 仍由构造期跑体填充，
  体延后到首消费点 ⇒ 字段也空，而 dts 是纯投影、导出期无消费点。本变更
  只预置了承载位与「未填充」语义；步骤 3 仍需静态 yield 域推断通道或产品
  接受 `Generator<unknown>` 降级。详见 `docs/design/generator-laziness.md`
  「dts 元素域通道 · 第三种已落地」。
  
  版本定性：新增诊断码 + additive API ⇒ **minor**；按整批裁决不判定
  breaking，无 BREAKING / Migration 标注。
  
  回归：`gen-elements-facet.test.ts`（7 例）/ `emit-gen-elements-facet.test.ts`
  （9 例）；全仓 `1658 入口`，`20 失败 = 基线 20`，**0 新增 / 0 消失**。
- 0331e00: **A1 步骤 4 落地：生成器挂起点绑定回放（Bug 212 c3/c4 逐点精确）**（`docs/design/generator-laziness.md` 文末「步骤 4 实施记录」）。步骤 3 把体延到首个消费点后，体仍一次跑到底 ⇒ 首个 `yield` 之后的写会在首次 `next()` 时提前落地（native `1` / `"a"`，引擎 `0 | 5` / `"" | "ab"`）。本步把 native 的挂起点语义在**外层自由写绑定的值面**精确复现。
  
  - **机制**：四个 `$gen` 发射点在自由写名集非空时追加**可选第三实参** `{ capture, restore }`；`capture` 用 `$copy` + 共享 memo 读快照（容器深拷贝、const 别名组身份不分裂），`restore` 用 `$rebindable` 守卫写回。`$yield` / `$yieldStar` 在每个挂起点把快照推进帧的 `timeline`；`next()` 交付第 k 个 yield 后回放到 `timeline[k-1]`；`next()` 耗尽与迭代 drain 推进到**终态格**（体跑完、步骤 1 的 join 已折回）⇒ 最后一个 yield 之后的写不被抹成 wrong-exact。回放**单调**（`lastApplied`）⇒ 耗尽后的 `next()` 不回卷。`collectGenBody` 每次调用都压帧（无钩子时压 `undefined` 哨兵）⇒ 嵌在外层体里的内层生成器不会污染外层时间轴。名集为空时零发射 ⇒ 绝大多数生成器的转译产物逐字不变。
  - **值面收益**：c3 `1  #exact`、c4 `"a"  #exact`；连续两次 `next()` 得 `5` / `"ab"`；分段读取 `"1:1:2:5"`；与步骤 3 的消费期活绑定叠加得 `"9:9:5"`；迭代整体 drain 得 `"5:2"`。§1.6 四行 native 值全部精确。
  - **sound 守卫**：路径敏感（fork 臂序列是 join 而非线性时间轴）、体内延迟异常、`yield*` 委托三类形态整帧禁用回退，严格保留步骤 1 的 `join(事前, 事后)` 过近似；未启动生成器上的 `.return()` / `.throw()` **不推进**时间轴（原生体根本不跑，推进会产 wrong-exact）。三类实测均 `0 | 5  #exact`，无「自信的错值」。
  - **不变量**：体仍只跑一次、只捕获一次序列（步骤 3 的幂等 + 缓存不动）；元素面 / `genElements` / `.d.ts` 投影与改前一致；`$gen` 只新增可选形参，公共导出形状未变，无新增导出符号。
  
  **已知边界（诚实台账）**：这是**绑定值面**的挂起点精确化，不是把体降成真 JS generator。转译产物的分支/循环臂是宿主箭头（真 `yield` 进去即 SyntaxError），抽象 fork 一次跑完双臂又无法只挂一臂 ⇒ 字面方案要求 `$fork` / `$whileSeq` / `$for` / `$switch` / `$try*` 全改 generator 变体并跨 `next()` 续接 ALS 帧，属求值模型 CPS 级改造。故宿主调用、may-throw 收集、容器外部引用等**非自由写绑定类副作用**的时序仍整体落在首次消费点。求值隔离按约定搁置。
  
  回归：新增 `exec/__tests__/gen-suspend-replay.test.ts`（8 例机制钉，含嵌套帧隔离与终态格）；`eval-bug-212-generator-body-eager.test.ts` c3/c4 断言重订 + 2 例推进用例（14 例全绿）；`eval-generator-cross-function-consume.test.ts` 的步骤 4 `it.todo` 升级为 5 例验收（9 例全绿）。按整批裁决发 **minor**，不写 BREAKING / Migration 标注。

### Patch Changes

- 9a087f9: Fix: architecture debt A1 (Bug 212, step 1) — generator bodies no longer write outer bindings to values that hold at no native observation point.
  
  - Transpile-side free-write isolation around the `$gen` body (all four emission sites: declaration, function expression, object method, class method): snapshot the outer free-written bindings (`$copy` with a shared identity memo) before the eagerly-collected body, fold back `n = $join(before, after)` in a `finally` (body throws fold too). Reuses `collectFreeAssignedNames` (same analysis as the fork protocol, minus param pattern names and body `var` hoist names — those are generator-local) plus `expandAliasNames` (const alias partners snapshot together). `$copy`/`$join` are existing runtime exports — no public-surface change.
  - Symptom rows go from wrong-exact to sound over-approximation: construction-point `n` `1` → `0 | 1`, `log` `"ab"` → `"" | "ab"` (native construction values `0`/`""` are in the join); same for the `it.next()` observations (`5` → `0 | 5`, `"ab"` → `"" | "ab"`). Residual (needs true suspension, doc §5.4): the first-yield suspension-point intermediates (native `1`/`"a"`) are still not in the join — the Abs domain has no timeline axis.
  - Load-bearing eager collection untouched: element face and `conf` still baked at construction (generator object pins `{ "0": 1, "1": 5 } #exact` unchanged) — `Generator<any | number>` signature face does not degrade. Generators that write no outer bindings transpile byte-identical; body-local `var`/`let`/params never enter the snapshot set (no TDZ).
  - One pinned expectation updated: `exec-generator-consumption.test.ts` nested-generator Bug 52 case — the `leak` carrier is now the sound join `undefined | 77` (native: `undefined` at construction, `77` after drain) instead of exact `77`; the semantic point (inner bare `.return(77)` not polluted by the outer try context, no `"f"` leak) is preserved and re-pinned.
  - New regression nails in `eval-bug-212-generator-body-eager.test.ts`: the four symptom rows as exact `formatAbs` pins, all four emission sites, element-face preservation, and negative controls (protocol/yield sequence, destructuring lowering, no-outer-write, body-local var/param).
- c6cf8fa: Fix: `substAbs` no longer drops the fn impl side-table when rebuilding a fn shape (architecture debt A7, engine half of Bug 810).
  
  - α instantiation (interface type-argument substitution in the harvester, and `instantiateReturn`'s return-type instantiation in the engine) rebuilt fn shapes without carrying the `attachFnImpl` side-table, silently degrading every substituted fn to a shape-only relation: the D path lost impl-exclusive data (`relation.inferFrom` / `condFallback` / `throws` / `fingerprint`), so generic method calls folded to `any`/`unknown` where the un-substituted signature was precise.
  - Carrying discipline (`substFnImpl` in `hof.ts`): behavior facets (`apply` / `body` / closure env) and scalar facets (`params` / `kind` / `fnKind` / `length` / `optionalParams` / `bindThis` / `strict` / `effectFree` / `closed` / `pureName` / `fingerprint`) are α-independent and carried verbatim (`fingerprint` sharing matches the documented same-signature budget-key semantics); the `relation` slot is Abs data and is substituted by the map, sharing references with the substituted shape slots (the `relationFn` double-write discipline).
  - The whole-α replacement path (map value is itself an impl-carrying fn) also keeps the impl instead of degrading to shape-only.
  - The fn shape rebuild no longer drops `optionalParams` (Bug 399 per-position optionality) and `slots` (dual-facet callable-with-members), matching the `snapshotAbs` fn-branch discipline; slot values are substituted by the map.
- fb54d1a: ABS-05: `conf` and cache-key audit — instantiate memo no longer shares results across confidence levels.
  
  - Added `absKeyWithConf` (internal): the default `absKey` plus a recursive `conf` digest over the same traversal order. The default `absKey` stays conf-free (structural equality / join dedupe / env dedupe depend on that and are byte-identical).
  - Audited key faces and documented them in `abs05-conf-key-audit.test.ts`: `absKey`, `relationFingerprint`, `checkMemoKey`, `pureValueKey`, `analysisFileCacheKey` do not depend on `conf`; `instantiateMemoKey` does.
  - Fixed the consumer instead of widening the default key: `instantiateMemoKey` now includes the conf digest, so an identity function instantiated with a `#widened` argument returns `#widened` instead of inheriting a cached `#exact` result. Same-conf calls still share (memo hit by object identity).
  - Cold/warm equivalence pinned: a repeated `checkSource` run produces byte-identical `CheckJson`.
- 9886482: Fix ABS-14's `TypeParam.bounds` always being empty.
  
  `entryReqs[].pred` comes from `instantiateConstraint(c, paramName)` and therefore uses **argument names** (`typeof x = number`, `x > 0`), while the bound registration validated it against `TypeParam.id` / formals in **alpha space** (`A1`, `A2`). Every variable was rejected as unbound, so `bounds` was never written.
  
  - `key/summary-bounds.ts` gains `alignSimpleBounds`: rename `params[i] -> ids[i]` via `renamePred`, then apply the existing `collectSimpleBounds` simple-condition / one-way-dependency checks. Unmapped names (binders, undeclared vars) and `app` terms stay fail-closed and are dropped.
  - `generalize.ts` now registers bounds through that helper. `entryReqs` and Phi keep their original argument-name space (display and body monotonicity propagation depend on it), so `display`, `symbolic`, `check` and `export` output are byte-identical.
  - With `fn({ x: number().gt(0) })`, `typeParams[0].bounds` goes from `undefined` to `[typeof A1 = number, A1 > 0]`; with two parameters the bounds land on `A1` and `A2` respectively.
  - Covered by `abs14-bounds-integration.test.ts` (11 cases: end-to-end generalize, pure-function negative cases, and proof that the bounds are well-formed α-space `Pred`s that `implies` can decide directly and that behave correctly when used as a summary entry's `pre`). Reverting the rename makes 8 cases fail.
  
  `TypeParam.bounds` is **write-only** in this phase — no product consumer reads it. The fast path is gated on the full formation-time Φ recorded in the summary entry, not on these bounds; the fixture above only proves the metadata is well-formed and directly consumable by a future consumer. Design boundary, intentionally not changed: `opts.refine` still disables `summaryScope` (ABS-10), so contract-bearing functions do not write function-level summaries. `attachHofSnapshot` not passing `refine` is correct design, not a defect.
- 3ddcb81: ABS-14 follow-ups (rest-param soundness, degraded channels, dts bounds).
  
  - **Soundness fix (core)**: rest parameters were emitted as `const name = $restBind(...)`, but fork-arm restoration and member-write lowering rebind that slot (`name = ...`). Real CJS code such as `debug/src/common.js`'s `function debug(...args) { args[0] = ... }` therefore threw V8's native `TypeError: Assignment to constant variable` during module evaluation, making `nudo check` fail closed with `nudo:module-throw`. Both emit sites now use `let` (native rest bindings are mutable). Regressed by `eval-rest-param-rebind.test.ts`; reverting to `const` makes all 9 cases fail.
  - **ABS-14 degraded channels enabled**: `bodyUnavailable` and `budgetTruncated` now default on alongside `crossModule`. The replacement logic is extracted to `key/summary-fastpath.ts#tryDegradedChannel` and verified independently by `abs14-degraded-channels.test.ts` (10 cases): the filled result is byte-identical to the same function's real body result, and no summary / non-isomorphic args / unproven full precondition / formal mismatch / unmapped variable stays `unknown #opaque`. The read side is gated off `symbolic` runs (same as the write side and the cross-module channel, so a prior `instantiate` can never rewrite a signature/dts input), and substituted results stay in the instance memo — cross-instance summaries only ever hold results of a real body evaluation. The equivalence gate is refined accordingly: `crossModule` ≡ current body path, degraded channels ≡ the same function with an available body.
  - **dts bounds (`extends`)** (service): `emit/dts-generator.ts` now translates expressible contract `Pred` leaves into type-parameter constraints — primitive `typeof` tags, `eq(var, lit)` literals, and fully-expressible `or` unions. Numeric bounds, lengths, negations and `typeof object|function` are honestly omitted; unbound declarations stay byte-identical. Projection reads `contract.params[].abs.pred` directly, so `AnalysisResult` and its cache cloning are untouched. Covered by `abs14-dts-extends.test.ts` including a `tsc --noEmit` round-trip.
  - **Host-drift test baselines**: Node 22 vs v26 globals (`Float16Array`, `Intl.DurationFormat`, `URLPattern`, `CloseEvent`, …) and toolchain-injected `__*_SHIM_LOADED__` names are now handled through the existing `VERSION_SKEW` / declared-reason discipline rather than hard assertions; supported hosts keep full coverage. `fs.promises.stat(throwIfNoEntry:false)` oracle tolerates the Node 22 ENOENT behaviour while engine-side assertions stay strict.
  - **Example docs**: `docs/examples/retire-debug` now states that the return face depends on whether the real `debug` package resolves; `verify:examples` pins only `OK` / `0 error` / export names, not `nudo:opaque-result`.
  
  The `TypeParam.bounds` empty-field debt noted in this changeset was fixed in a follow-up commit (Pred variable-space alignment via `alignSimpleBounds` + `abs14-bounds-integration.test.ts`); `attachHofSnapshot` not passing `refine` was re-checked and confirmed to be correct design, not a defect.
- 53d8248: Fix async-generator replay rejection. When a replayed `finally` throws during `.return()`/`.throw()` on an async generator, the runtime now returns the rejected promise directly instead of wrapping it again in `deliver`, so awaiting the call rejects like native. Fixture: `async function* g() { try { yield 1 } finally { null.x } }` + `await it.return(0)` now yields `promise<"rejected">` instead of `promise<"resolved">`. Side-effect finalizers keep resolving (`promise<true>`), pinned by `abs13-abrupt-completion.test.ts` (13 cases).
- 792eb79: Fix: engine module loads in browsers without `SharedArrayBuffer` (Playground crash).
  
  - Two module-level tables referenced the bare global identifier `SharedArrayBuffer` at evaluation: `NAMESPACE_ONLY_HOST_CTORS` (`exec/runtime/members.ts`) and `NAMESPACE_GLOBALS` (`exec/runtime/containers/member.ts`). In non-crossOriginIsolated contexts Chrome does not expose it ⇒ `ReferenceError: SharedArrayBuffer is not defined` at import time ⇒ the whole engine bundle failed to load and the Playground error boundary rendered “This page crashed”.
  - Fix: both tables now use the existing `Float16Array` guard pattern (`typeof SharedArrayBuffer !== "undefined"` ⇒ entry included, otherwise omitted; lookups stay fail-closed for that name). Verified in headless Chromium against a production build served **without** COOP/COEP headers: `/playground/` loads, presets run with precise cases, share links and the tsc panel work (worker chunks emitted via relative-path entries); with isolation headers behavior is unchanged.
- 949ddce: Restore call-site scan cost: one dependency fingerprint per scan instead of one per call site. `scanLiteralCalls` asked `generalizeFromAst` for the same function once per literal call site, and each call recomputed `refineDepsFingerprint` (a disk BFS over `loadModule` deps + full-AST spec walk + per-dep hash) to build the L0 memo key. On real packages that is ~100 full BFS passes for a single 87 KB file — `commander` `checkSource` regressed 601ms → 2475ms since the call-site enforcement batch, which is what kept the OSS baseline gate red (`commander: check all` 3.0–3.8x the envelope). The same-file `(source, loadModule, fromFile)` triple is constant within one scan, so the fingerprint is now computed lazily once and passed as `depsFp` to the own-call and inline same-file `generalizeFromAst` sites; cross-file callees keep computing their own (their refine basis is the definition file). Memo keys are unchanged — same function, same arguments, only the redundant recomputation is gone. `commander` `checkSource` returns to 678–881ms (baseline 601ms) and the OSS `check all` total ratio drops from 1.73x to 1.00x of the envelope.
  
  Also classify Node 24's legacy `_stream_*` internals (`_stream_duplex` / `passthrough` / `readable` / `transform` / `wrap` / `writable`) as denied node builtins: they are in `module.builtinModules` on the CI runtime but were absent from the manifest snapshot, so the drift gate failed on Node 24 while passing on Node 26.
- 56d8227: Add the `nudo:capability-denied` diagnostic (ABS-12 R12-D, strict by default). Host globals and `node:` modules classified as denied now report this code — values stay `unknown` and are never executed natively — instead of `nudo:builtin-unknown`; denied modules are reported at the import/require site. Module classification only covers builtins (`node:` prefix or `module.builtinModules`), so relative paths and npm packages keep their existing missing-module channel. `NUDO_CAPABILITIES=trusted` (or `setCapabilityMode("trusted")`) restores the previous `builtin-unknown` surface and limits runtime identity blocking to the hand-written high-risk list; unclassified names (typos) remain `builtin-unknown` in both modes. Docs updated (EN + zh-Hans). Pinned by `capability-diagnostics.test.ts` (strict/trusted, globals/modules/typos).
- 14cf89a: Add an explicit host **capability manifest** (ABS-12 R12-D, first slice) and use it for runtime identity blocking. `exec/capabilities.ts` classifies 188 host globals and all `node:` builtins as allowed/denied with default-deny, plus snapshots for drift gates; `neverExecHostName` now blocks every denied host function by identity (aliases such as `const f = BroadcastChannel` included), not just the hand-written fetch/timer list. Denied values still degrade to `unknown` (no native execution), and allowed values (e.g. `Array`, `Buffer`, `structuredClone`) are untouched. A new drift test fails when a Node upgrade or runner injects an unclassified global/builtin, forcing explicit review. Remaining for the capability work: the `nudo:capability-denied` diagnostic code, module-resolution denial, and the `--capabilities trusted` opt-out.
- 49cdb00: Fix whole-file `checkSource` memo thrashing on medium monorepos: raise `MAX_CHECK_MEMO` from 256 to 1024 (aligned with `MAX_GENERALIZE_MEMO`). A sequential full scan over more files than the LRU capacity evicts the very next entry to be read, dropping the hit rate to zero — warm `check all` degenerated into a full recompute (real corpus: 43.9s; a 200-file control run inside the old capacity was 433.7ms). The per-round `evalRunMemo` keeps its own 256 bound. The cache stays bounded: the LSP resident-session memory discipline is unchanged.
- 4e986cd: Speed up snapshot copies on object-heavy graphs. `copyWithMemo` now checks the leaf shapes (`prim` / `never` / `any` / `unknown`) before the memo lookup: leaves are immutable and are never stored in the memo, so the result is identical but one `WeakMap` query is saved on every leaf (71.4% of calls in the ABS-17 reproducer). The `obj` / `fn` slot loops also switch from `Object.entries` to `Object.keys` + indexed reads (own-enumerable only, so inherited properties are never picked up) and reuse leaf slot values directly, removing one `[k, v]` array and one recursive call per leaf slot. In the ABS-17 object-export reproducer (single file, N object exports) N=800 drops from 5077ms to 3297ms and N=200 from 464ms to 339ms; combined with the earlier `setSlot` fast path the same file goes from 8524ms to 3297ms (-61%). Copy semantics (leaf sharing, fresh non-leaf copies, alias preservation, slot flags) are pinned by `copy-abs-leaf-sharing.test.ts`; gold recall/precision, real-package zero-FP and the ABS-14 equivalence gate are unchanged.
- 47463ae: DX: truncation / host-effect diagnostics now carry concrete fix values and pasteable mock skeletons (suggestion/action text only — severity and exit semantics unchanged).
  
  - `nudo:fork-truncated`: suggestion now carries a computed ceiling from the observed fork count — `fix: package.json#nudo.analysis.maxForks=<N> (observed <K> forks this run), or @nudo:budget forks=<N> on the function — non-blocking`, with `N = max(20000, observed × 1.5 rounded up to the next thousand)` (20000 default when stats are unavailable). Still Info / non-blocking. The ceiling helpers (`suggestedForkCeiling` / `suggestedDepthCeiling` / `suggestedCallsCeiling`) are exported on `@nudojs/core/internal` so the analyzer-side truncation diagnostics consume the same formula instead of a hand-copied one.
  - `nudo:host-effect-blocked`: suggestion now embeds a pasteable single-line `@nudo:mock` skeleton per host family — `fetch` gets `@nudo:mock fetch = (url) => ({ ok: true, json: () => ({ id: 1 }) })`, the timer/scheduling family gets `@nudo:mock <name> = stub().returns(0)`, and the constructor family (`WebSocket` / `EventSource` / `XMLHttpRequest`) gets `stub().returns({ … })` (an arrow mock is not constructible — `new` on it would trade the Info for a `throws TypeError` may-throw). All skeletons verified end-to-end: pasted verbatim into the calling function's JSDoc, the diagnostic disappears and the result regains precision. The structured `mock` action in `check --json` carries the same skeleton.
  - `nudo:recursion-truncated`: the depth/calls arms of the suggestion (and the `@nudo:budget` quickfix in `nudo check --fix` / LSP code actions) now carry concrete values derived from the observed depth/call counts — `@nudo:budget depth=128` / `calls=40000` floors (defaults ×2), e.g. `raise the function budget with @nudo:budget depth=128 (or narrow the recursion base case / declare @nudo:contract return)`. The cycle arm keeps the code-level guidance (arguments must vary per level / narrow the base case / `@nudo:contract`; raising the budget cannot lift it) and never points at `@nudo:budget`. Legacy cache entries without a `reason` keep the old `forks=64` quickfix shape.
- 018bc20: Refactor: engine review clean-up batch — consolidate duplicated logic and add drift guards, zero behavior change.
  
  - runtime: route `$for` exit-join through the shared `applyLoopExitJoin` entry (container-widen hook parameterized); extract `arrayFamilyElementDomain` as the single source for the #156 element-domain convention (4 call sites); drop a dead rethrow arm in `$for`'s catch chain; delete the hooks setter re-export relays (`containers/member.ts`, `runtime/state.ts`, `runtime/containers.ts`) so the "registrants must import hooks.ts directly" invariant is structural.
  - transpile: unify the five guard arm-shadow-binding emitters in `stmt/predicates.ts` onto one parameterized skeleton; split `stmt/statement.ts` (2619 lines) into module-stmt / loop-stmt / switch-stmt / try-stmt domain files; converge the `emitMemberTargetAssign` fallback arm onto a `member-path.ts` planning function.
  - class: extract `resolveChainSpec` cursor primitive (replaces 6 hand-copied BUG-172 chain walks); table-drive the Number/BigInt prototype radix/precision domains; split `class/invoke.ts` (2283 lines) into `prim-methods.ts` + `proto-borrow.ts`; drop the dead no-`hasExtends` legacy arm of `$class`.
  - guards: new `nudo-injection-names` drift gate pinning the 12 `__nudo*` host injection names against emitted code; new `invoke-arr-method-parity` test pinning the Array.prototype generic-borrow path against `invokeArrMethod`.
  - docs: kernel-merge.md collector-scope table — move yieldStack / genPathSensitive / genJoinOverride to the scoped row (matches `createScopedSlot` reality).
- b4435ae: Refactor: engine review follow-up — file reorganization and naming hygiene, zero behavior change.
  
  - transpile: rename `emitArrMutatorRebinds` (historical name; array-mutator / defineProperty / delete rebinds have all moved off the statement pass — `$invoke` in-place mutation under Bug 49/51, expression-position self-contained IIFEs) to `emitStmtWritebackRebinds`; its sole remaining duty is the Bug 96 statement-position RegExp state write-back (`$reStateCall`). Split `transpile/helpers.ts` (2016 lines) into domain leaf files under `transpile/helper/` behind the unchanged `helpers.ts` facade barrel (all existing import paths keep working).
  - class: split `class/declare.ts` into definition-time (`$class` spec + registration) and construction/lookup-time (`$new` / `constructClass` / `findMethod` family) modules; lift the ten duplicated `validateCallableArg(args[0], …)` preflight checks in `invoke-arr.ts` callback-family methods into one shared wrapper with byte-identical diagnostics; fix the stale `registerClassDecl` reference in the class-registry header comment (current names: `$class` / `registerEvalClass`).
  - runtime: extract the brand static tables (`BUILTIN_BRAND_METHODS`, typed-array / iterable / accessor tables, proto brand key faces) from `runtime/members.ts` into `runtime/brand-tables.ts` with re-exports preserving the import face.
  - deprecations: `registerEvalClass` on the public face is marked `@deprecated` — the registry is internal machinery (core consumers import `exec/class-registry.ts` directly); the public export is retained for compatibility only.
  - docs: kernel-merge.md collector-scope table — classify the synchronous save/restore-paired flags `awaitUnsettledHit` and `loopSignalFromAbstractArm` under the retained row (finally-restored before any await window, no cross-analysis leak).
- e4dc7df: Surface finalizer throws on generator abrupt completion. When a safely extractable `finally` thunk throws during `.return()`/`.throw()` replay and the generator body has no outer free writes (no snapshot hooks), the exception now propagates like native instead of being skipped — e.g. `try { yield 1 } finally { null.x }` no longer reports a normal completion (pinned by `abs13-abrupt-completion.test.ts`). Async generators wrap replay errors into a rejected promise where the runtime path reaches it. Remaining follow-ups: finalizers with `yield`/`return`/`throw` statements, `for-of break` replay by iteration index (the eager collector drains the generator before the loop), and the async-generator replay path.
- 7ddd831: Let `checkSource`'s ambient-gated dependency fingerprint reuse the ungated fingerprint computed earlier in the same watch round. `LoadDepsFingerprint` now exposes the existing root sidecars the `ambientAllowed` gate could prune (`gatedSidecars`), and `LoadDepsFingerprintOpts` accepts `loaderIdentity` / `ambientLoaderIdentity` so per-call guard/cache wrappers participate in the round memo through their underlying loader. When no sidecar is filtered out, the gated and ungated fingerprints are byte-identical and the extra disk BFS is skipped; custom loaders with different content keep their own identity and never share, and fingerprints are only memoized for `opts === undefined` calls (a gated result can never leak into an ungated key). `check --watch` hub rounds drop from 718ms to 456ms `analyze` (total 667ms) on the 48-file semver corpus, leaf 345ms -> 210ms. Default (no epoch) behavior is unchanged; pinned by `load-deps-fp-epoch.test.ts`.
- 06bd8ee: Stop reporting native-impossible fixed values for generator **abrupt completion**. When `.return()`, `.throw()`, `for-of break` or `yield*` forwarding terminates a generator inside `try/finally`, the enclosing `finally` runs natively; the eager model left outer bindings at the suspension snapshot, so reading a binding written by the finalizer could return a precise value native never produces (e.g. `false` where native is `true`). Abrupt completion now joins the suspension snapshot with the terminal frame per captured binding (`joinGenSuspendTerminal`), which is sound: case results widen from `false` to `false | true`. Precision (replaying the finalizer itself) remains a follow-up; no-finally generators and normal exhaustion are unchanged, pinned by `abs13-abrupt-completion.test.ts`.
- f7d105a: Replay safely extractable `finally` blocks on generator **abrupt completion** (ABS-13 plan A-narrow). The transpiler now emits a finalizer thunk when the try/catch body contains a yield and the finalizer has no control flow of its own (no yield/return/throw/break/continue/await/var); the thunk runs on the normal path as before, and active thunks travel to `$yield`/`$yieldStar` so `.return()` / non-catch `.throw()` can restore the suspension snapshot and execute them innermost→outermost. Results tighten from the sound `false | true` guard to native-exact values for `.return()` and `.throw()` through side-effect `finally`, including nested finalizers (`[true, true]`), `yield*` outer finalizers, and repeated `.return()` (finalizer runs once). Unsupported finalizers (control flow / `var`) and catch-absorbed throws keep the plan-C `join` fallback. `for-of` iterator close and async-generator finalizer throws remain follow-ups. Pinned by `abs13-abrupt-completion.test.ts` (11 cases).
- fdc0a5a: Replay `finally` for `for…of` exits over generator objects. `$forOf` eagerly drains a generator's elements before the loop, so a `break` (or `throw`/`return` in the body) previously closed an already-done generator and the finalizer never ran at the suspension point. A leaf registry (`runtime/gen-return-at.ts`) now attaches `returnAt(k)` to each generator object: it rewinds the consumption cursor to the k-th yield, restores the suspension snapshot, replays the finalizer (and forwards through `yield*`), and falls back to the sound join when the timeline frame is unavailable. The registry is carried over when the lazy trigger upgrades the shell to the freshly evaluated body. Result: `for (const v of g()) break` across `try/finally` now yields the native-exact cleanup value; `yield*`-delegated breaks and finalizers with their own control flow keep the plan-C over-approximation. Pinned by `abs13-abrupt-completion.test.ts`.
- c9c39e8: Fix: analysis never mutates host globals (B1/B2) — fork/switch/generator fold-back and member-write root rebinds are gated on the runtime `$rebindable` predicate.
  
  - Free identifiers (host globals that were not env-injected: `process`, `Math`, `Error`, host functions…) hold **host values** in transpiled units, while local bindings always hold Abs (including `let x = $lit(void 0)`). The fork/switch/generator **binding join** (`$join($copy(host), …)`) and the member-write **root rebind** used to write an `asAbsVal` wrapper back into `globalThis`: `debug/src/node.js` (top-level `Object.keys(process.env)` + `save()`'s `process.env.DEBUG = …` inside if/else) replaced the host `process` object (`process.exit` / `prependListener` gone → tsx preflight crash), and `@changesets/cli`'s lazy error-code classes (`Error.stackTraceLimit`-style host-function member writes) replaced `globalThis.Error` with a facade Abs (every later `err instanceof Error` crashed).
  - Fix: emit `name = $rebindable("name", name) ? <join / rebind> : name` at every binding join (fork, switch pack, generator free-write fold-back) and at member-write root rebinds (single-layer, propagation, read-modify-write, delete). `$rebindable` is exact at runtime: Abs bindings (locals, env-injected globals) and **local host functions** (function declarations/expressions hold real JS functions until bridged — `F.prototype = {}` must still rebind, Bug 205) are rebindable; values identical to `globalThis[name]` (host globals) are not — self-assignment no-op. No static scope analysis needed.
  - New runtime op `$rebindable` (`exec/runtime/ops.ts`, facade + `RUNTIME_IMPORT_NAMES` + `exec/index.ts` + public-api snapshot); runtime-import-surface corpus/must-cover extended; Bug 59 transpile pins updated to the guarded emission (rebind channel preserved). Regression pins: `host-global-purity.test.ts` (4 — host `process`/`Error` identity & shape unchanged across top-level if/else member writes, host-function member writes, generator bodies; local fork join still applies).
  - Evidence: `analyzeFile` over all of `debug` (4 files) and `@changesets/cli` (22 files) leaves `process`/`Error` intact (previously corrupted after the first file).
- b6cdf66: Stop invalidating the whole dependency chain for inert edits. Dependency contents now enter every cache key through the same `stableAnalyzeKeySource` projection the entry file already used: trailing comments/whitespace that carry no `@nudo` directive no longer flip the dependency fingerprint (check disk keys, evaluator memo, generalize L0, per-fn memo), while real code, line shifts and `@nudo` directives still do. `check --watch` now evicts only the files that actually changed; dependents rely on the content fingerprints to miss (semantic edit) or hit (inert edit).
  
  Measured on the 48-file semver corpus (dist, clean `NODE_OPTIONS`): hub edit `analyze` 3313ms → 2597ms, leaf 1009ms → 875ms. A single dependent's `analyzeFileAsync` drops from ~663–734ms to 9.9ms after an inert dependency edit, while a semantic edit still misses (172ms). The residual watch cost is the `check` verb's own `checkSource` (~500ms/file, memo keyed by module-map identity), tracked as the next ABS-18 item. Pinned by `load-deps-fp-stable.test.ts` and `abs18-watch-inert-eviction.test.ts`.
- 1316e42: Fix: frozen/sealed array-like receivers now enforce the mutator integrity gate; add async-plan drift gate.
  
  - `$arrMutContainer` (arr-methods.ts): hoist the extState integrity gate (frozen → TypeError on any mutator; sealed/non-extensible → TypeError on structural extension) ahead of the tuple/arr vs array-like dispatch — the generic-borrow path (`Array.prototype.push.call(frozenArrayLike, …)`) previously bypassed it and silently succeeded where native semantics throw. Extend the Bug 223 sealed pop/shift analysis with an array-like obj arm (own-slot analysis mirroring the tuple formula; unmodelable shapes record a conservative may-throw). Parity test pins updated from "documents the gap" to "asserts the gate".
  - New `async-plan-drift` test (92 cases): pins every row of the async-plan gen/thunk classification table and uses the V8 compiler itself as the emitter-alignment oracle — bodies classified all-safe must produce host-form output that compiles under `new Function` (a mis-classified await yields inside a nested arrow ⇒ SyntaxError, the Bug 1139 failure mode); thunk bodies pin the sync fallback path stays compilable. All four `asyncBodyPlan` consumers covered (function / object method / class method / top-level await).
- 4ea0cbc: Speed up slot writes on the object-copy hot path. `setSlot` no longer calls `Object.defineProperty` for every key: plain assignment has the same semantics for an engine-owned slot record (own, enumerable, writable, configurable data property), and `__proto__` keeps the `defineProperty` path so it still creates an own slot instead of rewriting the prototype. In the ABS-17 object-export reproducer a single module drops from 8427ms to 5077ms at N=800 (-40%) and from 620ms to 464ms at N=200 (-25%); the 120-file synthetic corpus cold analyze drops from 13635ms to 9776ms (-28%). `setSlot` self-time in that stack falls from 33% to noise. Semantics are pinned by `set-slot-semantics.test.ts` (own/enumerable/writable/configurable, `__proto__`, prototype-shadowing keys, null-proto tables).
- ead77d6: **Bug 修复（非 breaking）**：`snapshotAbs` 重建 Abs 时只搬了 fn impl 侧表，漏掉
  `exec/match-iter.ts` 的身份侧表 ⇒ 生成器 / 模板标签 / matchAll 迭代器 / 用户
  迭代器 / Proxy 的**迭代元素、drain 视图、延迟异常**在快照副本上整体丢失：
  副本消费点查不到条目，元素面折空、definite 体异常被静默丢弃（L2 假阴）。
  `$copy`（fork / switch 臂重绑）早有 `copyMatchIterTables`，本次把同一迁移补到
  `snapshotAbs`（A7「重建不得静默抹掉侧表面」纪律的同口径延伸）。
  
  - `algebra/hof.ts` 末尾调 `copyMatchIterTables(a, out)`；`match-iter.ts` 只依赖
    algebra 顶层叶子（abs / objects / may-throw）、不依赖 `hof.ts` ⇒ 无环。
  - 与 `$copy` 同口径**共享视图引用**，不是深拷贝 ⇒ 副本消费会推进原对象状态
    （生成器是「一次消费」的有状态值，副本代表同一次创建事件；负控钉已固定该行为）。
  - 公共 API 形状不变、不新增导出；无 BREAKING / Migration 标注。
  
  回归：`snapshot-match-iter-tables.test.ts`（6 例：元素面 / drain / 延迟异常 /
  手工登记 / 共享视图负控 / 非生成器零开销）；全仓 `1656 入口`，`20 失败 =
  基线 20`，**0 新增 / 0 消失**。
  
  > 备注：本次修的是 **WeakMap 侧表迁移**，不等于 A1 步骤 3 的「首消费点补写
  > `shape.slots` 对快照副本失效」——`snapshotAbs` 对 obj 槽仍是深拷贝，后者
  > 仍是架构债（见 `docs/design/generator-laziness.md` 的 2026-11-06 前置复核）。
- cd7c6e2: Fix: symbolic execution normalizes non-Abs results at the boundary (B3) — `checkSource` no longer crashes on bundles that return host globals.
  
  - `generalize`'s symbolic `run` declared `Abs` but could return a leaked host value (a function body `return process` / `return JSON` / a host object flowing out of the transpiled unit) ⇒ `formatPoly` → `formatShapeSlot` read `.shape` of a non-Abs and crashed (`Cannot read properties of undefined (reading 'k')`, reproduced by `checkSource` on `@babel/types/lib/index.js`).
  - Fix: after `runCore`, non-Abs results go through `asAbsVal` (host functions → stable facade Abs, other host values → wrapper Abs) — the same host-bridge normalization already used by `$call` / member reads. `undefined` keeps the existing fail-closed `unknown`+opaque path.
  - Regression: `checkSource` over the full `@babel/types` bundle completes; covered by the OSS-corpus candidate re-check.
- f66e104: Speed up Abs key serialization on cold full-tree analysis: `termKey` now accumulates `app` arguments in a loop instead of allocating an intermediate array with `map().join(",")`. Output is byte-for-byte identical, pinned by `term-key-serialization.test.ts`. On the synthetic 120-file corpus with a clean host env, one cold `analyzeFile` pass drops from ~13.3s to ~10.0s (about 25% faster) with unchanged RSS. A WeakMap memo of term keys was evaluated and rejected: despite a 75% repeat-call rate, lookup cost plus resident strings made it slower (21.6s) and raised RSS to 881 MiB.
- 5267658: Fix: architecture debt A3+A4 — the declared throws face now survives the relation face (no apply) and the construct paths (`new X()` / bind products).
  
  - A3 (relation throws channel): `relationFn` gains an optional `throws` carrier (`impl.relation.throws` — same representation as `AbsApplyResult.throws`, `never`/absent = no throw; not written into the fn shape, which has no throws consumer). The `$call` relation arm routes it through the single `routeApplyThrows` entry (may-throw → `pushThrowExit` into the caller frame; `returnType = never` + throws → `NudoThrow`). env declarations whose host throws but which declare no apply no longer read as "never throws" (false green) — `envFn`'s no-apply branch passes `opts.throws` through (opt-in; no existing declaration changes behavior).
  - A4 (construct paths dropped the apply throws slot): the two bare-unpack sites — `$new`'s `impl.apply` branch (`exec/class/construct.ts`) and the bind-product `[[Construct]]` facet (`exec/class/invoke.ts`) — now route through `routeApplyThrows` instead of peeling `.abs`, so constructor-declared throws take effect on `new X()` too (previously call-face only). Under `@nudo:env node`, `new URL(<invalid or abstract>)` now records may-throw `TypeError` instead of silently succeeding; definite always-throw constructor applies surface as `NudoThrow` at the construct point. A source gate forbids reintroducing `isAbsApplyResult(x) ? x.abs : x` peeling in the class dispatch layer.
  - Regression pins: `abs-apply-throws-channel.test.ts` (A3/A4 sections + cross-module gold + source gate), `env-bug-s0-mechanism.test.ts` (A3 env-face section incl. ctor-shape relation), and the former false-green pin `env-bug-64` 2.4 rewritten as a positive assertion.
- 21ffc28: Tighten generator abrupt completion around delegations and finalizer throws.
  
  - The A1 timeline guard no longer disables the suspension timeline for every generator containing `yield*`; aligned delegations (same Abs per delegated element, no overlapping ranges, indices in bounds) keep the timeline, while fork-drifted ones still fall back. `returnAt(k)` also works for generators without snapshot hooks (no outer free writes). `for (const v of outer()) break` across `yield*`/`finally` now yields the native-exact cleanup value.
  - Finalizers containing `throw` are replay-safe: conditional throws observed at the suspension point propagate exactly (sync throw / rejected promise for async generators). When replay is unavailable the runtime records `may-throw` (`YIELD_FINALLY_THROWS`) instead of folding a possibly-throwing finalizer into a definite normal completion.
  Remaining: finalizers with their own `yield`/`return` statements still need true suspension. Pinned by `abs13-abrupt-completion.test.ts`.

## 1.18.0

### Minor Changes

- 5cd4106: Dedup batch 2 (jscpd + hand-sync-comment audit): single-source the remaining
  cross-file / cross-package copies that were pinned together by comments or
  mirror tests instead of code.
  
  - **String-aware scanners** (`splitTopLevelArgs` / `findTopLevelColon` /
    `stripJsdocContinuation` → new `core/algebra/text-scan.ts`, exported via
    `@nudojs/core/internal`): the check face (case-arg split) and the parser
    directive face each kept verbatim copies — Bug 1009 was exactly this pair
    drifting (check face treated `\` as an escape ⇒ one arg fewer ⇒ L2 witness
    silently skipped). `scanWithStrings` was dead after the move and is gone.
  - **bigint operand predicates** (`isNullishLitOperand` /
    `isKnownNonBigintNumeric` / `isMaybeBigintOperand`): `surface.ts` carried a
    forked copy of `arithmetic/coerce.ts` — its `isMaybeBigintOperand` lacked
    the Bug 946 `arr`/`tuple` arms and only stayed sound by accident of the
    catch-all throw. Single source in coerce; `foldNumericBinOp` now mirrors
    foldBigintBinOp's explicit arr/tuple hard-throw so `1n & []` still throws
    deterministically.
  - **Bug 946 member-level fix** (behavior): `isMaybeCoercionThrowOperand` now
    recurses into `sum` members and skips `arr`/`tuple` members — `x & 1` /
    `1 - x` with `x: number | []` no longer records a false TypeError
    may-throw (native never throws; the old member scan dragged arr members
    into the may-throw channel ⇒ potential L2 false red). Regression-pinned in
    the Bug 946 suite, including the sound positive control (`1n + x` on the
    same union still records may-throw: the number member genuinely throws).
  - **`collectNestedBodyRanges` wiring completed**: core exported it via
    `@nudojs/core/internal` and its comment claimed parser reuse, but parser
    still ran a full local copy. `file-directives.ts` now consumes the single
    source.
  - **`parseIgnoreThrows`/`configIgnoreThrows`**: service is the declared
    single implementation (CLI / LSP / vite-plugin); the CLI kept its own
    verbatim copy and the LSP test suite used that copy as a mirror oracle.
    nudojs now re-exports from `@nudojs/service`; the tautological mirror
    assertion is replaced by direct-value assertions.
  - **`absShapeForTsTypeText` via `@nudojs/core/internal`**: service's
    `tsAnnotationShape` was a hand-synced table replica ("勿单边扩表") with a
    drift-gate test holding the two copies together; both the replica body and
    the drift-gate file are gone.
  - **emit section extraction**: `interface-derivation-emit.ts` and
    `interface-emitter.ts` duplicated the export-statement →
    `{names, bindings}` extraction (31 lines) and `stripSections` (14 lines);
    both now share `service/emit/export-section-scan.ts`.
  - **`ScanLiteralCallsOptions`**: the thin shell's inline opts literal type
    was a documented structural mirror of the named interface; the shell now
    consumes the interface directly.
- 01463d8: Dedup batch 3 (jscpd + dead-export + doc-drift audit): single-source the
  remaining cross-package and in-package copies, remove dead exports, and fix
  doc drift.
  
  Single-sourcing (comment-pinned manual-sync pairs now share one
  implementation):
  
  - env WHATWG globals: new `env/src/whatwg.ts` shared factory consumed by both
    `node.ts` and `web.ts` (Headers/FormData/URLPattern/Blob/stream
    readers/writers/DisposableStack family). Byte-identical parity verified via
    before/after brand-slot dumps; intentionally divergent declarations
    (Request/Response/fetch/…, see whatwg.ts header) stay per-env with pointer
    comments.
  - atomic writes: new `@nudojs/service` `writeFileAtomic` (randomBytes tmp
    suffix) replaces 6 hand-copied variants across lsp/nudojs (contract-emit,
    migrate) / service (emit ×2, disk-cache).
  - analyzer-diagnostics → CheckIssue mapping: core
    `checkIssuesFromDiagnostics` (+`AnalyzerDiagnosticLike`) via
    `@nudojs/core/internal`; nudojs keeps a `domainIssuesFromDiagnostics`
    alias, lsp `agent-tools` drops its copy (Bug 632/1038 drift class closed).
  - ESM AST detection: core `isEsmProgram` exported via internal; service
    `abs-modules-graph` deletes its verbatim copy.
  - dependency collection: core `collectDependencySpecsWithMode` (import/require
    mode labels, Bug 238) replaces service's `importSpecs`/`collectRequireSpecs`
    copy; `collectDependencySpecs` stays a thin shell.
  - string-aware scan skeleton: core `text-scan` grows `findTopLevelChar` /
    `walkTopLevelChars` primitives; parser `findReplaceSeparator` /
    `literalNestingDepth` / `outerParensWrapAll` / `findTrailingCommentStart`
    consume them (Bug 1009 copy-drift class).
  - core arithmetic: bigint mixed-operand tail shared via coerce.ts helpers
    (Bug 946 matrix re-verified); sub/mul/div/mod numeric tail shared via
    `arithmetic/shared.ts` `numericOpTail`; AST walk skeleton unified in
    `algebra/ast-walk.ts` (skip-key differences parameterized);
    `errorTypeAbs` leaf module (`algebra/error-type-abs.ts`) breaks the fake
    cycle that forced `super-access.ts` to keep a copy; brand slot reads shared
    via `builtins/brand-slot.ts`.
  - harvester: `dts-contract-draft` memberKey delegates to exported
    `computedMemberName`.
  - LSP stdio framing: shared `scripts/lib/lsp-framing.mjs` frame reader for
    both smoke scripts.
  
  Dead exports removed (zero product consumers): `bodyReadFieldsFor`
  (service-emit), `paramName` (parser ast-guards), `loadHarvestEnvFromDisk` /
  `harvestToAbsModules` / `summarizeNodeEnv` (harvester), plus `streamOptions`
  dead block in env node.ts; service-emit
  barrel narrowed to externally-consumed symbols (16 removals, api docs
  regenerated en+zh). `generateDts` stays exported (cross-package test use).
  
  Docs: `api/harvester.md` (en+zh) no longer claims `autoHarvestModules` /
  `harvestNodeTypes` are exported from `@nudojs/service` (they live in
  `@nudojs/harvester`).
- 7d7abe4: Dedup batch 4 (jscpd `--min-tokens 70` audit of code-level clones; website
  EN↔zh mirrors and CHANGELOGs excluded as mechanism products): close the three
  remaining comment-pinned manual-sync pairs and the largest in-file twins.
  Pure refactor — outputs byte-identical (vitest --changed 15548 passed,
  verify:examples 251 checks, public-api freeze 9/9).
  
  Comment-confessed sync pairs now single-sourced:
  
  - lsp hover `formatEntryParamShapeLike` → core `formatEntryParamShape` via
    `@nudojs/core/internal` (the old comment claimed "core adds no export";
    the internal face is the sanctioned route).
  - lsp `server-code-actions` `norm`/`resolveRel` copy of the synthesized-sidecar
    base (already drifted: lsp had an extra direct-equality check + loader
    fallback) → `@nudojs/service/emit` exports `normPosixPath` /
    `resolveRelativeSpec`; the lsp-only extensions stay at the call site.
  - standard-schema brand ctor list: `GLOBAL_BRAND_CTOR_NAMES` local array +
    Set → schema-generator `RUNTIME_GLOBAL_CTOR_NAME_LIST` (single array
    source; Set + `isRuntimeGlobalCtorName` predicate derive from it; the
    embedded validator serializes the same array, byte-identical).
  
  In-file twins single-sourced:
  
  - core `hof.ts`: `predUsesMappedVars` / `mapHasShapeOnlyVar` → parameterized
    `predAnyVar` walker.
  - core `scan/literal-shapes.ts`: 21 structurally identical
    `constraintViolated` issue pushes → `pushPrecondIssue` (message/suggestion
    templates byte-identical).
  - core `builtins/promise.ts`: then/catch rejected-arm microtask twins →
    `definiteRecoveryPromise` / `unsettledRecoveryPromise`; then-microtask dual
    reject arms → `joinRejectedArm`; `Promise.all` dual reject faces →
    `allRejectFace`.
  - core `check.ts`: handwritten return-contract recording block (skip branch +
    main branch) → `recordReturnContract`.
  - core `leq.ts`/`postcondition.ts`: duplicate `primOf` single-sourced in leq.
  - core `builtins/object/methods.ts`: TA own-keys tuple (keys/gOPN faces) →
    `taOwnKeysTuple`; gOPD class/Error/`.prototype` slot→descriptor arms →
    `ownSlotDescriptor`; 8 identical nullish-receiver guards →
    `throwIfNullishRecv`.
  - core `builtins/array.ts` + `template.ts`: tuple join folding loops →
    `tupleJoinParts(recv, onSymbol)` (symbol element: throw vs abstract —
    the real semantic fork, parameterized).
  - core exec runtime: `$whileSeq`/`$forOf` `applyExitJoin` closures → new pure
    `loop-exit-join.ts` `applyLoopExitJoin` (the discovered `exhausted && widen`
    gate difference is an explicit parameter; `$forOf` passes `exhausted: true`,
    provably equivalent).
  - core `directive-scan.ts` ↔ parser `fn-directives.ts`: `CASE_TAG_REGEX` scan
    loop → core `iterCaseTags(text, caseArgSpans)` via `@nudojs/core/internal`
    (Bug 978 diagnostic actions and downstream regexes stay consumer-side).
  - service `dts-generator.ts`: `DtsClassMemberSurface` base interface —
    `scanClassSurface` return type no longer re-declares the member fields
    (BUG-168/151 docs live once).
  - lsp: `replay.ts` async env-preload twins share `preloadEnvsThen`, function
    scope walkers share `walkFnScope`; `server-navigation.ts` references/rename
    share the gate+parse prologue; `hover.ts` generalize blocks share
    `tryGeneralizeEnclosing`.
  
  Skipped as intentional parallel data or non-identical semantics: env
  node/web table clones (MessagePort ports, dual Storage, exec options),
  dts obj-slot widen pair (Bug 240 selective flags vs whole-slot spread),
  object methods string char-tuple pair (values vs entries elements).
- 5769211: Dedup batch 5 (jscpd `--min-tokens 70` audit of code-level clones; website
  EN↔zh mirrors and CHANGELOGs excluded as mechanism products): close the four
  remaining comment-pinned manual-sync obligations and the seven whole-function
  twins. Pure refactor — outputs byte-identical (vitest --changed 16815 passed,
  verify:examples 251 checks, lint + lint:tests clean).
  
  Comment-confessed sync pairs now single-sourced:
  
  - transpile `stmt/statement.ts` yield try-context bits (raw `1|4|8` / `& 2` /
    `~(16|32|64)` literals pinned by a "钉死同步" comment to runtime
    `control.ts` YIELD_* constants) → new zero-dependency leaf
    `exec/yield-bits.ts`; runtime (`control.ts` re-export removed, `async.ts`)
    and transpile (`statement.ts`) both import the named constants.
  - parser `case-arg.ts` `TYPE_EXPR_CHAIN_METHODS` hand-maintained chain-method
    whitelist ("须与 core makeBuilder 同步") → core exports
    `CONSTRAINT_CHAIN_METHOD_NAMES` (public barrel, next to
    `CONSTRAINT_BUILDER_NAMES`); parity pinned by
    `constraint-chain-methods.test.ts` (method-face drift ⇒ CI red).
  - service `builtin-prototype.ts` `BUILTIN_ERROR_CLASSES` verbatim 8-name copy
    of core `ERROR_CTOR_NAMES` → imported via `@nudojs/core/internal` (the dead
    module-level re-export is removed; no public face change).
  - core `promise.ts` `aggregateErrorAbs` local error-brand construction (cycle:
    error-family.ts imports promise.ts, so no direct import) stays local but is
    now drift-gated in `eval-bug-293-promise-combinator-settle.test.ts`
    (slot-key set / non-enumerable flags / inherited name vs `errorBrandAbs`).
  
  Whole-function twins single-sourced:
  
  - core `builtins/error/binary.ts` `makeArrayBufferAbs` /
    `makeSharedArrayBufferAbs` → parameterized `makeBufferAbs` (brand name,
    resizable/growable slot key, diagnostic labels; slot insertion order
    preserved).
  - core `transpile/member-path.ts` `memberWriteIfe` / `memberWriteRootIfe` →
    shared `memberWriteIfeImpl` (only real difference: return written value vs
    new root).
  - nudojs `version.ts` three walk-up-to-package.json loops →
    `findPkgDirUpwards` + `readVersionAt`.
  - nudojs `migrate.ts` `planWorkflowRewrites` → delegates to
    `planWorkflowRewritesIn(findWorkflowDir(from))`; `readPackageJsonDetailed` /
    `readMarkerFile` → shared `readJsonObjectDetailed(path, label)` (missing /
    invalid / unreadable / ok grading unchanged).
  - service `emit/quickfix-edits.ts` `sidecarClearsEntryThrow` /
    `sidecarClearsConstraintViolation` → shared `sidecarClearsDiags(input,
    codes)` (Bug 556 dual-code gate preserved).
  - core `generalize.ts` `ctorParamCountOf` / `ctorFormalsOf` twin class-ctor
    walkers → single `ctorParamNodesOf` walker (Bug 1031 null-declaration skip
    lives once; count still raw param length, formals still
    `formalParamsFromNodes` — the `this`-param skip semantics unchanged).
  - lsp `server-commands.ts` `handleSelectCase` / `handleSelectContract`
    ~20-line resolve→read→caseTargets→knownFunctionNames preamble →
    `resolveCaseTarget` (error strings byte-identical).
- 6eaf219: Engine review batch: harden the transpile↔runtime ABI, converge class-graph
  identity, and add compile/emit guard rails. No public API changes.
  
  ABI single-sourcing (#1): `$`-prefix semantics (rt.ts module param face +
  analyze-strip strip-keep predicate) now consume one explicit table
  (`isRuntimeOpName` / `MODULE_FACE_ONLY_OPS` in transpile/runtime-import.ts);
  a drift guard pins the binding-table `$`-key set ≡ truth table (the 4
  internal helpers that accidentally rode the prefix filter are now explicit).
  
  Runtime state (#2/#8/#9/#12): state.ts split into phi.ts / host-bridge.ts /
  exit-stacks.ts with state.ts kept as a byte-identical re-export facade
  (75 value exports + type face verified unchanged); load-time setter
  injections for the member/class dispatch cycle converge into exec/hooks.ts
  (removes the `var`-hoisting TDZ defense); may-throw's AsyncLocalStorage +
  module-level syncCtx dual-write and the bare newTargetStack now run on
  collector-scope slots; isHostGeneratorFn checks the Bug 325 fnKind stamp
  before the source-shape regex (regex kept as hoisting-window fallback,
  documented); narrow.ts sum-filter boilerplate ×5 collapsed into
  filterSumMembers; guardedPrologueEntry factory covers $in/$del/$delRes;
  toIOIArg no longer routes through toIOI's absent-folding (private
  ioiNumberOf core, both helpers derived).
  
  Class graph (#3/#4): inheritance-chain walks (statics/method lookup, super
  family, error-family and JSON-face walks) prefer the per-value `superSpec`
  reference resolved at definition time — multi-module same-name parent
  classes no longer cross-contaminate via the last-wins bare-name registry
  (name table kept for display/builtin fallback, collision observation
  unchanged); all brand-rebranding sites ($super, $new exit) route through a
  single `rebrandClassAbs` primitive that transfers the full side-table set
  (inventory + per-table rationale in rebrand.ts header).
  
  Transpile (#5/#6/#7): TranspileOptions' 44 fields regrouped into
  BaseEmitOpts/FlowCtx/NamingCtx/InjectCtx (type-level only, zero call-site
  churn); new transpile-output-hygiene test parses generated output for the
  full differential corpus and asserts every `__`-prefixed binding comes from
  the allocator whitelist (9.5k bodies / 7.8k declaration sites); new
  async-gen compile guard transpiles+compiles all 39 await-position shapes
  without the disableAsyncGen retry (pins the Bug 1139 false-green class).
  
  Service (#10/#11): eval-cache 6-dim key comparison unified into a single
  evalCacheEntryMatches predicate (read-hit + write-back shared); CJS member
  dispatch exception handling pinned by a drift-gate test (shares no skeleton
  with core's export-slot path — rationale documented); stale TypeValue /
  ast-eval "fallback path" comments rewritten to describe the actual
  single-engine behavior, write-only dead sets removed.
- c48fd48: Engine review batch (evaluation-engine design audit; 3 concurrent domains,
  behavior-preserving except where noted). Full suite green (2113 files /
  16579 tests), `verify:examples` 251 checks green, build + lint + lint:tests
  clean, `public-api-freeze` green (internal face +1: `isAbsLike`).
  
  core transpile:
  - Per-unit emit state: the five module-level mutable counters/stacks in
    `stmt/statement.ts` (`switchBodySeq` / `switchBreakSeq` /
    `curSwitchBreakLabel` / `forInRecvSeq` / `forLoopVarSeq`) moved into
    `TranspileOptions.stmtEmit` (`StmtEmitState`), created fresh per
    transpile unit. Fixes cross-unit counter bleed: transpiling the same
    source twice in one process now yields byte-identical output (was 5/6
    samples drifting on second pass). Single-module first-transpile output
    byte-identical vs HEAD (6-sample corpus, `cmp` clean; `__nudoLv*` /
    `__nudoSw*` / `__fir*` / `__swBody*` base names unchanged).
  - PrivateName key extraction unified: new `privateNameKeyOf` (bare `#name`
    or null) is the single extraction point; `privateNameKeySrc` builds on
    it. The three inlined copies (`expr/call.ts`, `expr/optional-chain.ts`,
    `class-emit.ts` `keyOf`) now call it. The dead `|| undefined` branch in
    optional-chain (`#${… ?? ""}` is always truthy) deleted.
  - `transpile/stmt-predicates.ts` → `transpile/stmt/predicates.ts`
    (statement-domain file now lives under `stmt/`).
  - `userIdentCache`: whole-table clear at 64 → `BoundedLruMap(64)`.
  
  core runtime:
  - `isAbsLike` (shape+conf) added to `abs.ts`, exported via
    `@nudojs/core/internal`; DEC-006 fail-closed fallback table documented
    at the definition. ~40 inline `"shape" in …` guards across exec/**
    replaced (branch bodies and fallbacks verbatim); `check-may-throw.ts`'s
    local `isAbsVal` re-definition now aliases it. Behavior delta (bugfix):
    host objects that merely carry a `shape` data property are no longer
    misdetected as Abs values — they now take the host branch as DEC-006
    intends. The one inline check inside `run.ts:712` generated-code string
    is intentionally kept (not a TS-surface check; changing it would alter
    the runtime injection face).
  - Collector dual-track residue closed: `yieldStack` / `genPathSensitive`
    / `genJoinOverride` (`runtime/control.ts`) and `callLocStack` /
    `absOrigins` (`member-diag.ts`) migrated to `createScopedSlot` +
    `registerCollectorScopeParticipant`; module-global fallback behavior
    unchanged (generator evaluation is synchronous, push/pop paired).
  - `$assumeAnchor` (≈80 lines) moved out of `runtime/ops.ts` into
    `runtime/assume.ts`; ops.ts back to pure arithmetic delegation.
    Export surface unchanged.
  - `runtime/containers.ts` is a pure re-export barrel again: the five
    isomorphic guard wrappers (`$idx`/`$idxSet`/`$get`/`$set`/
    `$iterCheck`) collapsed into `guarded-entry.ts`'s `guardedEntry`
    factory (BUG-173 this-access gate / BUG-217 accessor split / BUG-215
    iterator-slot guard moved verbatim).
  
  service:
  - Three hand-rolled LRU caches (`analysis-file-cache.ts`,
    `fn-analysis-cache.ts`, eval-run's `evalRunByFile`) replaced with
    `BoundedLruMap`; the three "matches BoundedLruMap.set" sync comments
    deleted. Key semantics (stablePathKey / fn-cache prefix / file×mode
    slot keys) unchanged.
  - Dead dual-engine capability flag removed: `absModulesOk` (constant
    true since the single-engine merge) deleted from
    `analyzer-abs-eval.ts` and the `@nudojs/service` export face; its four
    call sites constant-folded. **This is the only public-API removal in
    this batch.**
  - Parallel assembly sequences unified: `buildEvalInjection`'s
    graph-assembly segment (the historical 5→2 leftover) now parameterizes
    and calls `composeEvalModules`; the real differences (mock seeds enter
    the graph on the analyzer face vs runtime injection on the inject
    face, fileDirectives vs from-source, structured `mockModuleErrors`)
    are explicit parameters. Deep-structure probe diff vs HEAD: zero.
  - `eval-run.ts` (922 lines) split: env/harvest merging → `env-modules.ts`
    (pure data face), eval LRU + fingerprints → `eval-cache.ts`; eval-run
    keeps `tryRunEval`/`tryEvalCall*`/cjs dispatch + re-exports. Public
    face unchanged (no package imports eval-run directly outside service).
  - Mock fingerprint write-side single source: `mockFingerprint(kind,
    payload)` factory in `mock-abs.ts`; all five stamping sites go through
    it, seed-fn entries now stamped too; the reader (`absSeedPart`)
    consumes `impl.fingerprint` only (single `"nofp"` marker when absent,
    no format-string reconstruction). Cache keys change once (harmless
    miss).
- 00ba198: Dedup / fail-closed / dead-code batch (repo-wide review): single-source the
  cross-face copies and stop folding read errors into silent misses.
  
  - **Cross-face single sources** (previously hand-synced copies that had already
    drifted): eval injection assembly (`buildEvalInjection` in `@nudojs/service`;
    CLI check/migrate/health, LSP agent tools, and vite-plugin all consume it —
    the `health` copy still used the object-spread env merge that Bug 1037 fixed
    everywhere else, hand-rolled env absolutization, and dropped
    `mockFromErrors`); `parseIgnoreThrows`/`configIgnoreThrows` (service; CLI /
    LSP / vite-plugin); `CHECK_FACE_DIAG_CODES` and `CHECK_ISSUE_OPTIONAL_KEYS`
    (`@nudojs/core/internal`); `normalizeRealPath` (service; replaces 6
    realpath-fallback micro-copies with two divergent identity-key 口径);
    `Object.prototype` name list now derived instead of hand-synced;
    `normalizeModulePath`/`externalAbsCallRecords`/`stripIssuesByCode` shared
    within the CLI package.
  - **Fail-closed fixes** (read errors no longer fold into "miss"): harvester
    disk cache fingerprint carries a `readerr:` sentinel and skips the disk
    layer when a dts closure read fails; transient harvest failures are no
    longer pinned as `null` in the process cache; unreadable dts entries count
    into `stats.skipped`; `nudo migrate` enumeration surfaces non-ENOENT
    failures instead of silently skipping (a chmod-000 package could silently
    vanish from `retire --all`); `nudo export --out` refuses to overwrite an
    existing target it cannot read (EISDIR still routes to the write-failure
    channel, which cannot clobber); LSP sidecar read failures surface as
    structured `nudo:path-io` path errors instead of "no sidecar"; core's
    same-file contract-face resolver notes engine exceptions
    (`nudo:internal`) instead of silently memoizing "no contract face".
  - **Removed zero-consumer aliases** (no production consumers in-repo or in
    the published docs matrix): `transpile` (use `transpileSource`) from
    `@nudojs/core`, `generateGuardFunction` (use
    `generateGuardFunctionFromAbs`) from `@nudojs/service/emit`,
    `maybeLeak`/`leakIfNeeded`/`resetLeakCounter` from `@nudojs/core/internal`.
  - **Behavior notes**: `nudo health` now merges env modules via
    `mergeHarvestUnderEnv` (same-name env+harvest packages keep harvest's
    non-conflicting exports) and can fail red on error-level mock-load
    problems; the check face may surface `nudo:internal` info issues for
    engine exceptions that were previously swallowed.
  - **Internal refactors, byte-identical output**: class-emit / computed-key
    assignment / destructure emitters deduplicated via shared helpers (verified
    by a 56-corpus byte-diff plus the pinned emission suites);
    `analyzeFileUncachedInner` module-issue mapping is table-driven; `runHealth`
    split into print/json helpers.

### Patch Changes

- 01a550b: Dedup batch 6 (same-file fragment twins from the jscpd `--min-tokens 70`
  audit; batch 5 closed the cross-file sync obligations and whole-function
  twins). Pure refactor — outputs byte-identical (vitest --changed green,
  verify:examples 251 checks, lint + lint:tests clean, defineEnv deep
  structural dump parity vs HEAD for the env change).
  
  - transpile `expr/optional-chain.ts`: `invoke` / `invokeKey` hop arms share
    the emission tail (contOf IIFE wrap, fnOptional double fork with
    Bug 187 whole-chain short-circuit + BUG-216 single-Get preRead,
    recvOptional short-circuit, bare tail) — extracted `emitInvokeTail`;
    the two arms now only define `callOf` (`$invoke` vs `$invokeKey`) and the
    method-value read (`$get` vs `$idx`). Emitted code text unchanged.
  - `algebra/term.ts`: `surviveMulOne` / `surviveSubZero` verbatim-twin
    closures → shared `toNumberDomainTerm` (Bug 010 number-domain guard for
    x*1 / x-0 identities, bigint mixed-type preservation).
  - `algebra/check.ts`: assume / invariant segment processing shares
    `anchorSurfaceOf` (#165 anchorable surface: contract formals ∪ AST params
    ∪ top-level locals); the two L2 entry-may-throw issue constructions
    (no-signature fallback vs generalized success) share
    `pushEntryMayThrowIssue` — only the `actual` line differs.
  - transpile `stmt/statement.ts`: for-loop fallback path and init-declaration
    path share the body-prep block (`forBodyPrep`: body local decls → body
    opts with alias filtering → body statements → loop-carried assignment
    names); paths inject constScope shadowing and the initName exclusion.
    Emitted code text unchanged.
  - `builtins/json.ts`: tuple and arrayView branches of the stringify walker
    share `mapElements` (index-keyed element mapping, abstract child folds to
    null with partial/unseen accounting, tuple holes).
  - `builtins/object/methods.ts`: `Object.keys` / `Object.entries` string-
    literal receiver arms share `stringIndexTupleAbs` (code-unit indexing,
    exact conf; element construction injected).
  - `algebra/promote-scan.ts`: ForOf's binding-window child walk and the
    generic tail walk share `walkChildren`.
  - `arithmetic/muldiv.ts`: `div` / `mod` share the numeric leading
    (`divModLead`: builtin-brand ToPrimitive re-entry, Symbol TypeError,
    bigint fold + abstract-bigint domain with 0n RangeError per Bug 106);
    0-divisor semantics after the leading remain per-op.
  - `env/src/node.ts`: the three verbatim MessagePort slot tables
    (MessageChannel.port1 / port2 / standalone MessagePort brand) single-
    sourced as `messagePortSlots` (same cross-brand sharing pattern as the
    existing `streamSlots`); defineEnv deep structural dump verified
    byte-identical vs HEAD.
  - `lsp/src/symbols.ts`: `FunctionDeclaration` / `FunctionExpression`
    visitor bodies merged into a single `"FunctionDeclaration|FunctionExpression"`
    visitor key (babel traverse alias syntax), bodies were verbatim twins.
- fd0fb09: Dedup batch 7 (jscpd `--min-tokens 70` re-audit after batch 6: residual
  same-file fragment twins + one drifted manual-sync pair). Pure refactor —
  defineEnv deep structural dump (sorted + insertion-order preserving)
  byte-identical vs HEAD, verify:examples 251 checks green, lint +
  lint:tests clean.
  
  - env `node.ts`: Storage slot table ×3 (ctor brand + localStorage +
    sessionStorage) → single `storageObj` const (messagePortSlots pattern);
    exec-family options obj (execSync / execFileSync / spawnSync) → shared
    `execSyncOptions`; Request / Response body-mixin slots
    (clone/arrayBuffer/blob/formData/json/text, clone returns the respective
    brand) → `bodyMixinSlots(self)` factory; EventEmitter core
    on/once/off/emit → `emitterCoreSlots` shared by the EventEmitter brand
    and the `process` global object.
  - env `node.ts` path family — the drifted manual-sync pair: the top-level
    `pathModule` inlined the whole member table next to the
    `platformPathMethods(posix/win32)` factory and had already drifted
    (`join.required` only on the top-level copy). `pathModule` now consumes
    the factory; member order canonicalized to the top-level key order;
    `join`'s required-arity enforcement is now identical across
    path/posix/win32 (Bug 877 case 6's claimed parity now real).
  - env `web.ts`: URL `.searchParams` slot table and the global
    URLSearchParams constructor share `searchParamsCoreSlots` (toString /
    iterator face / size stay per-site; insertion order preserved).
  - core `builtins/error/binary.ts`: DataView ctor and
    `makeTypedArrayFromBuffer` share `bufferByteLengthLiteral` (brand→inner
    obj→byteLength slot fold); `TypedArray.of`'s inlined copy of the
    number-domain item enforcement now calls `enforceTaItem` (the `.of`
    cause variant is unified into the shared text — no pins).
  - core `builtins/object/methods.ts`: `getOwnPropertySymbols` obj arm and
    brand-inner arm share the `ownSymbolsTuple` tail (open/index →
    undefined, closed → counted tuple).
  - core `exec/transpile/helpers.ts`: the MemberExpression root-identifier
    walk (assignment / update / stateful-call faces, ×3) →
    `markFreeMemberRoot`.
  - core `scan-call-graph.ts`: dynamic-import and require ObjectPattern
    destructure binding loops → `bindPatternImports`; top-level class scans
    (`findClassDecl` + module-frame class bindings) share
    `unwrapExportDecl`.
  - harvester `harvest-dts.ts`: `resolveIfaceDecls` inner-first relative
    namespace resolution loop (qualified arm + short-name arm) →
    `addRelativeNsHit`; `absExtends`' two `es.k === "sum"` member folds →
    `foldSumFlags` (the `cs.k === "sum"` fold is intentionally different and
    untouched).
  - service `analyzer-orchestrate-uncached-cases.ts`: the two expected-slot
    enforcers (literal face / predicate face) share `actualSlotTable`
    (obj direct / brand inner-obj unwrap).
  - lsp `server-navigation.ts`: `onDefinition` now uses the shared
    `navigationIdentAt` preamble (documents.get → isNudoFile → parse →
    ident-at-position) like onReferences / onPrepareRename; Bug 751 gate
    comment kept.
  - lsp `agent-tools.ts`: `suggestCase` / `trace` share the
    `analyzeToolFile` preamble (resolveToolFile → readSource →
    analyzeFileAsync "all", Bug 993 async preload).

## 1.17.2

### Patch Changes

- 51e69f8: Fix bug-report category 01 (predicate algebra / arithmetic / constraint・leq / postcondition).
  
  - BUG-001: a same-prim literal union used as a **return** contract is no longer reported
    violated when the value's predicate already proves membership — the union branch now
    tries the aggregate (arm ⇒ merged-disjunction) implication before falling back to
    per-member checks.
  - BUG-002: `number().int()`'s return obligation is enforced for non-literal returns;
    failure is reported as `nudo:unproven-return` instead of silently staying green.
  - BUG-027: `export --format dts` no longer widens a non-same-prim literal union to its
    base type, so the published `.d.ts` matches the enforced contract.
  - BUG-088: `.optional()`'s omittable / may-be-undefined semantics survive the
    contract ⇒ entry-Abs projection; call-site and return positions agree, and the check
    signature and `.d.ts` now express the same optionality.
  - BUG-208: sidecar `fn()`'s `throws` slot splits separators like `@nudo:throws`, so
    `throws: "TypeError, RangeError"` no longer silently becomes one unknown kind.
  - BUG-209: `pick()` / `omit()` / `partial()` preserve the `optional` flag, so legal
    calls are no longer judged violating and `dts` keeps the `?`.
  
  Regression tests: `core-bug-001-*`, `core-bug-002-*`, `core-bug-088-*`,
  `core-bug-208-*`, `core-bug-209-*`, `service-bug-027-*`.
  
  ### 追加：BUG-077 / 083 / 106 / 200 已修（IEEE 舍入不再是实数环）+ 4 处授权重钉
  
  根因族：线性区间层把 `+ - *` 当**实数环**运算、比较归一精确抵消常量 ⇒ 舍入（吸收 / ties-to-even）
  被抹掉 ⇒ 假证。修法是统一机制，不是逐例特判：
  
  - `pred.ts` 的 `Lin` 新增 `rounds`（舍入运算次数）与 `addConstMag`（参与舍入的加性常量最大量级）；
    `applyCmp` 把界按**舍入前像区间**外扩 `slack = rounds × ½ulp(max(|k|, addConstMag))`，方向保持
    （`gt → lo−`、`lt → hi+`、`eq → 两侧`）；`rounds === 0`（纯 var/lit、2 的幂缩放、`x+x` 精确加倍）
    仍是精确点反解（BUG-077，取 section 方案 B：保真且不丢信息）。
  - `proveInCtx` 在 `linInterval` 后按同一 slack 把端点外移（`nextDown` / `nextUp` 各再退一格），
    strict 语义保留 ⇒ `x>0 ⊬ x+1>1`，而 `x>0 ⊨ x+1>=1`（直接比较路径）与 `x>1 ⊨ x+1>1` 仍可证
    （BUG-083）。
  - `linInterval` 按 atom key **稳定排序**后累加 ⇒ `x+y` 与 `y+x` 同结论（BUG-200 的独立根因，
    `Map` 插入序曾让同一加法换序得出相反结论）；`linFormsEqual` 要求**两形都精确**
    （`rounds === 0`）⇒ `x*6` 与 `x+x+x+x+x+x` 不再判「同值」（BUG-106，此前把 IEEE 加法当结合律 /
    分配律，抛臂被消 ⇒ L2 假绿）。
  - 「有限证据 ⇒ 环语义」闸门：`atomsFinite(ctx, lin)`（所有原子有 `assumeFinite`，或
    `typeof=number ∧ 双侧有限界自动导出`）成立时 slack 归零、`linFormsEqual` 的 `ringOk` 放行 ——
    与 `linOf` 既有的 `ieeeOk` 口径一致（`@nudo:assume-finite` 的环消去 / 分配律契约不变）。
  
  **重钉 4 处（依据 section 声明，不是放宽断言）**：
  
  | 文件 | 原断言 | 新断言 | 依据 |
  |---|---|---|---|
  | `pred-linof-ieee.test.ts` `y>1 ⊢ y+1>2` | `true` | `false` | BUG-200:136 触发形态；`(1+2**-52)+1 === 2`（ties-to-even） |
  | `pred-assume-finite.test.ts` 同款 | `true` | `false` | 同上 |
  | `arithmetic.test.ts` `x>0 ⊢ x+1>1` | `true` | `false` | BUG-200:14-16,27,30；反例 `Number.MIN_VALUE` |
  | `example0.test.ts` `cmp("gt", x+1, 1)` | `{ok:true,value:true}` | `{ok:false}`（另新增 `ge` ⇒ `{ok:true,value:true}`、`lt` ⇒ `{ok:true,value:false}` 对照） | 同上；`{ok:false}` 是**真·不可判定**（Φ 内既有 `x=MIN_VALUE` 的 false 也有 `x=1` 的 true），「确定 false 可判定」的口径由新增 `lt` 断言单独钉住 |
  
  回归：`core-bug-077-rounding-preimage` / `core-bug-083-goal-const-cancel` /
  `core-bug-106-linforms-eq-ieee` / `core-bug-200-strict-endpoint-const-cancel`（45 例）。
  全量 `packages/core/src/algebra/__tests__`：967 文件 / 10 368 测试 / 0 失败。
  
  未改动：`arithmetic/cmp.ts:88` 的造值点本身无错 —— 假事实消除后它自然不再折 `true`。
  遗留提示（docs 面，本轮未改）：`docs/design/cli-semantics.md:347`、`docs/examples/README.md:29`、
  `docs/examples/constraints/README.md:4` 仍把 `x>0 ⇒ x+1>1` 当示例口径。
  
  ### 追加：BUG-005 / 006 / 224 / 225 / 010 已修（返回通道漏评 + 端点见证步进 + 项化简域守卫）
  
  - **BUG-005（`array(...)` 的长度界在返回位不执法 ⇒ 假绿）**：`assertImpliesSingle` 的 `element`
    分支只对账元素域就 `proved()`；`array(...)` / `shape(...)` 无 `prim` ⇒ 约束自身的 `preds`
    （`ge(length(self), n)`）永远走不到 `assertScalar`。修：新增 `assertStructuralPreds` —— 结构对账
    通过后**只**实例化约束自身的 `preds`（摘掉 `fields/element/members/prim/fn`，否则
    `instantiateOnTerm` 的 fields 分支会把 preds 丢掉），把 `length(<返回项>)` 用**已知结构长度**
    （tuple 元素数 / obj 自有非 internal/symbol/inherited 键数）接地后三值判定：真 ⇒ proved、
    假 ⇒ disproved、接地不了 ⇒ unprovable（不再伪装 proved）。
  - **BUG-006（`lit(null)` / `lit(undefined)` 成员的 union 无法证违结构化返回值 ⇒ 只 warning）**：
    `prim` 缺失让值相等义务落到「无证据」兜底，而 union 的「任一成员 unprovable ⇒ 整体 unprovable」
    把已证伪的 `number()` 成员掩盖。修：`isBoundedEvidenceMissing` **只对带界原子**
    （`gt/ge/lt/le`）保留「证据缺失」语义；新增 `valueEqualityDecidable` —— `eq` 义务的字面量域与
    返回项形状域**不相交**（结构形状 vs 任何字面量；prim vs 域外字面量 / nullish）即可判定 ⇒
    不蕴含即 `disproved`。只认 `eq`（`ne` 在域不相交时是**成立**，纳入会造假红）；同域 `eq` 仍是
    unprovable（护栏有测试钉住）。
  - **BUG-224（端点合成丢「最紧可达值」⇒ `(x+x)/2` 假红）**：`Endpoint` 增加 `attain?`，
    `synthEndpoint` 用 `a.attain ?? nextUp(...)`；新增 `attainEndpoint` 只对**可精确反解**的缩放形态
    给可达下界（`t + t` ⇒ `2·nextUp(E/2)`；`t × 2^k` ⇒ `k·nextUp(E/k)`，上侧对偶），在 mul/div
    两端点调用点接入（`addsub.ts` 未改：`x+x` 的 attain 由调用点从分子结构与分子自身 strict 界反解）。
  - **BUG-225（`roundingAbs` 丢 strict 见证步进 ⇒ `Math.ceil` 假红）**：strict 端点做见证步进
    `impl(nextUp(lo))` / `impl(nextDown(hi))`，结果记「可达」（不透传 strict，否则会宣称
    `ceil(x) > 1` 造成新的假红）。
  - **BUG-010（`simplifyTerm` 的 `x - 0 = x` 缺 number 域守卫）**：加与 `surviveMulOne` 同口径的
    守卫 —— 非 number 字面量走 ToNumber（`"abc" → NaN`、`true → 1`、`null → 0`、`"5" → 5`、
    `undefined → NaN`），bigint 混型保留原 app；非字面量项仍走 `x - 0 → x`。
  
  回归：`core-bug-005-*` / `core-bug-006-*` / `core-bug-224-*` / `core-bug-225-*` /
  `core-bug-010-*`（38 例）；gold 面 `check-gold` / `check-recall-gold` / `check-shape-gold` /
  `engine-depth-gold` 全绿（248 通过 + 1 expected fail）。既有测试零改动、零重钉。
  未改：`interface.ts` 的 `formatConstraint` 仍不渲染 array/shape 长度链（违例文案在 postcondition
  侧本地补 `length(return) ≥ n`）。
  
  ### 追加：BUG-245 / BUG-246 已修（union 源不得重跑聚合谓词；可选槽吸收 undefined）
  
  - **BUG-245**：`leqWithPred` 在 `leqShape` 的 sum 源分支**逐成员**跑过
    `leqWithPred(m, tgt, …)`（各自含 `leqPred`）后，又在尾部跑一次**聚合** `leqPred(src = sum, tgt)`；
    而 sum 不带顶层 pred（`makeSum` 与 `constraintToCaseArgAbs` 都不产）⇒ 聚合检查走「源无谓词」
    分支 ⇒ 目标带谓词时即 false ⇒ `union(number().gt(0), number().gt(5)) ⊭ number().gt(0)`
    —— 假红，且两侧渲染成同一文本。修：sum 源且**自身无顶层 pred**
    （`!src.pred || src.pred.op === "true"`）时跳过聚合 `leqPred`。该 pred 守卫是必要的：
    `narrow.ts` 的 `{...a, shape: sum}` 会保留 `a.pred`，真正带顶层 pred 的 sum 仍需聚合检查。
  - **BUG-246（两面根因）**：① `leq.ts` 的 obj 槽分支只对**缺失**槽认 `slot.optional`，
    present-but-`undefined` 直接进 `leqWithPred` ⇒ `undefined ⊭ string`。改为一条**对称**规则：
    目标可选 ⇔ 源侧「缺失**或** undefined」可赋；源槽可选对 required 目标仍失败，纯 `undefined`
    对 required 目标仍失败。② `scan/literal-shapes.ts` 的 `checkShapeAgainstAbs` 才是 `nudo check`
    侧 `nudo:constraint-violated` 的**生产者**（实测：对该夹具 `leqAbs` 调用 **0** 次，而同族的
    BUG-245 夹具 3 次），它同样只对缺失槽认 `field.optional`，随后 prim 门禁报
    `typeof o.a = "string"` —— 与签名面 `a?: string` 自相矛盾。修：同一共享判定。
    共享 helper（`leq.ts` 导出，**不经** `algebra/index.ts` 再导出 ⇒ 无公共 API / 快照变化）：
    `isUndefinedAbs`（本仓 `PrimName` 不含 `undefined`；`undefined` 是
    `shape unknown + term lit(undefined)`）、`mayBeUndefinedAbs`（含 sum 成员递归；`null` 排除，
    对齐 `strictNullChecks`）、`nonUndefinedAbsValues`（剥掉 undefined 臂，`[]` 表示全 undefined）。
    两处都**先剥后执法**，因此 `{a: number | undefined}` 对 optional `string` 仍失败（未放宽）。
  
  回归：`core-bug-245-union-source-leq.test.ts`（7 例）、
  `core-bug-246-optional-slot-undefined.test.ts`（13 例：9 代数 + 4 L1 门禁）；gold 面 331 通过 +
  1 expected fail；`public-api-freeze` 9/9。e2e：optional 夹具 `nudo check` exit 0 且无
  `nudo:constraint-violated`（tsc 亦通过），required 夹具 exit 1 且有该码（tsc TS2322）—— 引擎与 tsc
  结论一致。三面同源：`check-case-scan.ts` 的 `witnessViolations` 字段循环（`@nudo:case` 见证面）
  也改用同一判定；并补真 CLI e2e `cli-bug-246-optional-slot-undefined.test.ts`（optional 夹具 exit 0
  且零 `nudo:constraint-violated`、required 夹具 exit 1 且恰好一条、required + 合法值 exit 0）。
  
  ### 追加：BUG-082 / BUG-058 已修（契约 ∪ 默认值域；`String()` 走 string hint）
  
  - **BUG-082**：契约路径把形参 Abs **整体替换**成 `constraintToEntryAbs(...)`，默认值初始化式从未参与
    ⇒ 形参域被收窄、返回面随之收窄 ⇒ `pick(s = "abc")` 配 `fn({s: number()}, number())` 在被调方
    判绿（`OK`, exit 0），而同一契约在零调用点面正确报红。修（section 方案 1）：契约绑定时把**默认值
    类型并入形参定义域**（契约域 ∪ 默认值类型；默认值落在域内时保持契约域原样 ⇒ 合法形态零变化）。
    实现为 `generalize.ts` 内三个纯函数：`defaultInitAbsOf`（AST 字面量 → Abs）、`fnParamNodesOf`
    （按名取最浅层函数节点的形参 AST）、惰性闭包 `defaultInitAbsOfParam` + `contractDomainOf`
    （`leqAbs(initAbs, entryAbs)` 通过则原样返回，否则 `joinAbs`）。冲突经**既有** L1 返回契约对账
    通道执法，未新增诊断码。局限（如实记录）：只并入**字面量**初始化式，`s = compute()` 这类不猜
    （避免假红）。`.d.ts` 可省性在 HEAD 上已正确（`pick(s?: number)`），本次用测试钉住其上游事实
    （契约路径下 `formals[0]` 仍是 `{kind:"default", optional:true}`）。
  - **BUG-058**：`isNullProtoWithoutCoercer` 是 ToPrimitive 前置闸门的统一调用面，却把 hint 写死
    `"default"`；`String()` 复用它而没传 `"string"` ⇒ 原生**不调** `valueOf` 的路径被调（用户副作用
    凭空多出）。修：`isNullProtoWithoutCoercer(a, hint: CoercionHint = "default")`（默认值保持
    `"default"` ⇒ `+` 面调用点无需改动、语义不变），`builtins/global.ts` 的 `String()` 改传
    `"string"`；`"string"` hint 下**无自有 `toString` 钩子时绝不回退** `valueOf`；用户 `toString`
    返回**非原语**时仍回退 `valueOf` —— 这是 ES `OrdinaryToPrimitive` 的规定（node 实测
    `String({toString:()=>({}), valueOf(){c++;return 1}})` ⇒ `"1"`, c=1），删掉回退反而偏离原生。
  
  回归：`core-bug-082-contract-default-param.test.ts`（7 例）、`core-bug-058-string-hint.test.ts`
  （8 例）。CLI 取证：`viaString() => 10` 变为 `=> 0`（native 0），`only-viaPlus.js` 仍 `=> 10`
  （native 10）。同族仍未改：`methods.ts` 的 `String.prototype.concat` 与**模板插值**的降级点
  （`${o}` 现被降级成 `$add($add($lit(""), o), $lit(""))`，与用户写的 `"" + o` 逐字同形 ⇒ 信息在
  降级处丢失，需专用 `$toStr` op）。
  
  ### 追加：BUG-058 模板插值 / `String.prototype.concat` 面已修（专用 `$toStr` op）
  
  `${o}` 原先被降级成 `$add($add($lit(""), o), $lit(""))`，与用户写的 `"" + o` **逐字同形**；而 `+`
  必须用 default hint（原生 `"" + o` 会调 `valueOf`）、模板插值必须用 **string hint** ⇒ 信息在降级处
  丢失，无法靠调用点区分。修：`exec/runtime/ops.ts` 新增 `$toStr(a)` —— 走
  `isNullProtoWithoutCoercer(a, "string")` + `invokeToPrimitiveHook(a, "string")`；`Symbol` ⇒ 抛
  `TypeError`；字面量 ⇒ 字符串字面量；否则 `string()` 并记 may-throw。
  `exec/transpile/expr/atom.ts` 的 `TemplateLiteral` 插值位包一层 `$toStr`；`exec/index.ts` 导出并
  在 `runtime-import.ts` 的 `RUNTIME_IMPORT_NAMES` 登记。另：`methods.ts` 的
  `String.prototype.concat` 是 ToString 面，也改传 `"string"`。
  
  回归：`core-bug-058-string-hint.test.ts` 扩到含模板插值与 `concat` 的副作用计数；coercion 家族
  （`concat-spreadable`、`eval-arith-coercion-throws`、`core-bug-381`、`core-bug-1121`、
  `core-bug-261/262/402` 等）221 例全绿。
  
  ### 追加：`public-api.snapshot.json` 记录 `./exec` 新增的 `$toStr`
  
  模板插值的 `$toStr` op 是 `./exec` 的导出（`exec/index.ts`），快照面必须同步记录——
  `public-api-freeze` 的 `./exec` 分母因此从 208 变 209。该条目属于**快照正常演进**
  （导出面确实多了一个算子），不是放宽门禁。
- 51b510a: Fix bug-report category 02 (core check gate / L1 + L2) — 11 of 13 defects.
  
  - BUG-023: call records are split into a top-level phase and a function-body phase, so a
    call inside a sibling function body is no longer invisible to `nudo:interface-drift`
    (the "unexecuted sibling body is not today's domain" rule is preserved). `inner.js` now
    reports the same three drifts as `top.js`.
  - BUG-029: drift comparison normalises union spellings recursively before `leqAbs`, so a
    nested-literal union and its flat spelling stop producing a false drift (and `health`
    stops exiting 1).
  - BUG-030: a contract conflict between two disjoint finite literal sets is an **error**
    that short-circuits the undecidable path, so `@nudo:assume` bounds no longer produce a
    contradictory "not computable" warning alongside a green gate.
  - BUG-084: `@nudo:invariant` attribution is driven by a consumption ledger, so
    `nudo:invariant-relied` is emitted only for invariants actually consumed.
  - BUG-128: the `nudo:entry-may-throw` suggestion lists the gate's full remaining kind set
    (folding the Error family to `Error`, else a comma list) instead of an arbitrary first
    kind, so acting on the suggestion clears the diagnostic.
  - BUG-137: a `sum` containing a true `unknown` member is reported as inference failure,
    so `nudo:unknown-inference` is no longer missed inside a union.
  - BUG-138: a `ReferenceError` suggestion names the real unbound local / re-exported
    identifier in the file, or says the identifier is not bound at all.
  - BUG-210: declared throws are the union of `declaredThrowsForEntry` and
    `effectiveInterface().throws.kinds` (`*` wins), so a sidecar's `throws` is no longer lost
    when the source carries `@nudo:throws`.
  - BUG-223: `interfaceTierOf` classifies only real top-level function bindings (same
    criterion as the LSP's `topLevelFunctionSlots`), so an export alias is no longer given
    its own tier.
  - BUG-251: the generated segment is reported layer-agnostically, so drift candidates are
    found even when a source-level `@nudo:contract` exists (a persisted `@generated`
    section is no longer a dead artifact).
  - BUG-261: the return-position contract parse uses the same "is a valid constraint name"
    test as the parameter side, so an invalid return segment yields
    `nudo:contract-syntax` instead of silently evaporating.
  
  Regression tests: `core-bug-{023,029,030,084,128,137,138,210,223,251,261}-*`
  (11 files / 35 tests).
  
  Known follow-ups NOT covered here: BUG-099 (needs
  `service/src/analyzer-orchestrate-uncached-cases.ts` or `nudojs/src/commands/test.ts` —
  `nudo test` never calls `checkSource`, so `nudo:recursion-truncated` cannot reach it);
  BUG-247 (needs axiom seeding in `core/algebra/generalize.ts` or the LSP `hover.ts` /
  `inlay.ts` callers).
  
  ## 追加：drift 与写盘面的域口径对齐（BUG-199 的 core 侧根因）
  
  `nudo:interface-drift` 的「今日重算」与 `contract --emit` 的写盘面此前不是同一
  域口径 ⇒ `--emit` 把单点观测写成 `number()` 之后，`nudo health` 立刻报 2 条永久
  漂移（永不收敛、每次 refresh 后复发）。现两侧共用
  `core/src/algebra/widen-observation.ts`：
  
  - `widenObservationAbs` —— 点观测 Abs 剥到基类型（从 service emit 移入 core，
    经 `@nudojs/core/internal` 单点导出，杜绝两份实现分叉）；
  - `isPointConstraint` —— 「观测集只覆盖一个点」判据（无析取成员）。多值观测域
    （`union(lit(1), lit(-2))`）**不**拓宽：它是真实观测域，被 `number()` 吸收是
    真漂移（既有回归钉住的正是这一点）；
  - 每个槽位的新鲜判据 = 「固化段 == 今日原始域」**或**「固化段 == 今日点拓宽域」，
    即「`--emit` 会不会改写这一位」。既有 drift 套件（25 例，含 BUG-023/029/251/366）
    语义不变、零改动通过。
  
  ### 追加：BUG-211 / BUG-197 已修（长度链构造期门禁 + 契约可省性进入元数面）
  
  - **BUG-211（`min` / `max` / `length` 用在数值 prim 上无法执法 / 两通道互斥）**：① 构造期门禁
    `lengthChain(method)`（与 `gt/ge/lt/le`、`.int()` 同口径）：`fields` / `members` / `fn` / `lazy`
    直接抛；`prim !== undefined && prim !== "string"` 抛；允许 `string()`、`array(...)`（`element`
    在场、无 prim）与 `any()`。`lengthBound` 的顺序是 `finiteBoundArg` → `lengthChain` → 负界校验
    （保住既有「有限数值界」提示的优先级，`check-assume-directive-152` 的断言不变）。②
    `decideLitCmp` 按**左项**分派：`length(t)` 走长度语义（字符串字面量取 `.length`；数字等 ⇒
    不可判定），非 `var` 左项 ⇒ 不可判定，纯 `var` ⇒ 原数值比较。③ `scan/literal-shapes.ts` 的
    `checkReqs` 数值界分支跳过 `app(length, …)` —— 长度谓词只由 length 通道裁决，`argLen` 不可判时
    不再当数值比较（修掉 `0 >= 1` 假红与 `3 >= 1` 假绿）。残留（诚实边界）：数字 prim + **手写裸
    pred** 在返回位仍判 violated —— 该形态已无法经构建器构造。
  - **BUG-197（`nudo:arg-count` 不认契约 `.optional()`）**：`checkOneCall`（本地）与
    `checkExternalCall`（跨文件）都在取 `effectiveInterface` **之前**调 `checkCallSite()` ⇒
    `arityFace` 只看实现签名，契约级 `constraint.isOptional` 从未进入元数面，而产物面把契约级当
    可选性权威 ⇒「产物说可省、check 说必填」。修：`arityFace(g, contractOptional?)` 让契约可选位
    **优先**；`checkCallSite` 透传；`scan-literal-calls.ts` 新增
    `contractOptionalIndexes(ei, paramNames, formals)`（位次映射与 `interfaceToIndexed` 同一套，
    §3.3 只对 `handwritten` 生效），本地与跨文件路径都先算 `ei` 再走同一 helper ⇒ 两面同口径。
    公共 API `checkCall` 语义不变。
  
  回归：`core-bug-211-min-max-prim-gate.test.ts`（14 例，含手写纯数据约束与返回位同结论）、
  `core-bug-197-arity-contract-optional.test.ts`（5 例，本地 / 跨文件 + 真缺必填对照）；mutation
  反向验证（删掉那一行 / 退回旧调用 ⇒ 恰好对应断言失败）。相关面 363 通过 + 1 expected fail。
- aed8e00: Fix bug-report category 03 (evaluation engine) — verified subset.
  
  - BUG-194: `$copy` / `$set` on a host global no longer crash the engine with a bare
    TypeError (`nudo:internal` false red); the fork/copy path handles host objects.
  - BUG-218: Proxy `has` trap gains the ES invariant check, so a trap that violates
    [[HasProperty]] is a definite TypeError instead of a false green, and the engine no
    longer prints a `false` the host can never produce.
  - BUG-219: `delete <host global>.x` / `"x" in <host global>` route through `$del` /
    `$in` correctly instead of raising a bare TypeError.
  - BUG-243: `Array.prototype.indexOf` no longer clamps `fromIndex` to `len - 1`;
    `fromIndex >= length` returns `-1` like the host (the sibling `lastIndexOf` clamp was
    already correct).
  - BUG-244: array-like receivers are no longer mis-reported as may-throw for
    `sort` / `reverse` / `copyWithin` / `fill`, and a comparator returning bigint is
    recorded as `TypeError` (host kind) rather than a generic `Error`.
  - BUG-249: `strictEqAbs`'s "same Abs ⇒ same value" fold now honours the domain-sharing
    gate, so `xs[0] === xs[1]` over a contract-typed array no longer folds to `true`.
  - BUG-254: env-global injection no longer splices names verbatim into `let` bindings, so
    a strict-mode reserved word can no longer produce a `new Function` SyntaxError that
    fails the whole module closed.
  
  Regression tests: `core-bug-194-*`, `core-bug-218-*`, `core-bug-219-*`,
  `core-bug-243-*`, `core-bug-249-*`, `core-bug-254-*`.
  
  Known follow-ups NOT covered here (still reproducing): BUG-072, BUG-073, BUG-078,
  BUG-159, BUG-162, BUG-166, BUG-173, BUG-175, BUG-177.
  
  ### 追加：本轮求值引擎修复
  
  已修复（`tmp/verify-bug.sh` exit 1 的标注为脚本实证；其余为观察型 fixture，证据是 CLI
  签名与回归测试）：
  
  - **BUG-004**：类静态方法走 `$staticInvoke`（`D.s1 => 42`、`D.instance => 7`、`D => D`）。
  - **BUG-020 / BUG-180**：`@nudo:mock` 作用域收回到**声明它的函数**（`scopeSelectedInject`
    按函数自身的 mock 表过滤），依赖包内的函数同理 ⇒ `fa() => { from: "A" }`、
    `fb()` 不再误用 A 的 mock、`callMock() => "mocked"`。既有负控制
    `service-bug-455-mock-scope.test.ts` 原先钉住「非冲突 mock 是文件级」——**与 BUG-020
    声明的正确行为相反**，已改写为按函数作用域可见。
  - **BUG-072**：`definiteModuleThrowOf` 认确定性的装载期抛错（IIFE 抛、顶层调用恒抛的
    本地函数、nullish 成员读取、非法 `JSON.parse` 字面量、类静态块抛）⇒ error 级
    `nudo:module-throw`；`typeof missing` / 条件分支 / 可选访问的负控制保持干净。
    既有 `core-bug-1158-module-throw-failclosed.test.ts` 的负控制原先断言
    `JSON.parse("{")` / null 成员读取**不得**上报——同样与正确行为相反，已改写。
  - **BUG-073**：`evalFallbackOf` 把用户代码的原生异常归类为 `module-throw`（不再是
    `internal`），fallback reason 直接断言。
    连带的口径收口（不是放宽断言）：模块级原生异常此前会让分析器产出一条 error 级
    `nudo:internal`（"analysis failed for … engine internal fallback"），现在它是**可裁决
    的** `nudo:module-throw` error —— `nudo check` 依旧红、`--json` 依旧
    `ok:false` + error issue、IDE 面依旧可见（`lsp-bug-140` 与
    `nudojs-bug-1145` 两个回归用例已改到新码，契约文案随之更新）。`nudo health` 的
    判据是 drift / case drift / path error / **internal 回落**，「代码本身必抛」属于
    check 的职责 ⇒ health 对该 fixture 报 OK（`internal` → FAIL 的反向仍由
    `unsupported:*` 负控制与 CLI 内部路径守住）。
  - **BUG-078 / 159 / 166 / 175 / 177**：`renameAbs` 保留 `optionalParams` / `holes`
    （稀疏元组仍不可赋给稠密元组）；`new Storage()` 不再自信地判成 `Storage` 品牌；
    用户 `URL`/`Error`/`Map`/`Date`/`Promise` 类遮蔽宿主全局；`instanceof` 的
    Proxy/箭头/方法 RHS 产原生 `TypeError`（生成器 RHS 仍是布尔）；派生构造器返回对象
    时 `derivedReturnObj => { q: 1 }` 且无 may-throw。
  - **BUG-160 / 162**：`TextEncoder` 的 `encoding`/`encode`/`encodeInto` 齐备、
    `TextDecoder.encoding => "utf-8"`；web env 保留 `Event`/`CustomEvent`/`Request`，
    node env 诚实报 `never throws TypeError`。
  - **BUG-165**：零 `TypeError` / `entry-may-throw` 噪音；迭代器 symbol 调用产出迭代器面。
  - **BUG-173**：派生构造器 `super()` 前访问 `this` ⇒ 原生 `ReferenceError`
    （`exec/super-access.ts` 的访问门，构造器体执行期登记）。
  - **BUG-215 / 216 / 217**：不可调用的 `@@iterator` 槽确定抛 `TypeError`；可选调用只读
    一次 getter（`1`，不是 `"two"`）；计算键成员读走访问器（`o[k]` → `42`）。
  - **BUG-242 / 248 / 259**：`indexOf(3,5) => -1` / `lastIndexOf(3,5) => 2`；二元自递归
    走解释路径 + L2 α 项剥离（`bin => unknown` + `nudo:recursion-truncated`，快且不 OOM，
    线性对照不受影响）；symbol 键读写（读 `1`、计算写读 `7`、
    `getOwnPropertySymbols().length => 1`）。
  
  ### 追加：BUG-172 / BUG-220 已修
  
  - **BUG-172（同名类跨模块互相覆盖）**：注册表本体仍按裸名键（进程级 `Map`，清理语义不变），
    但**类规格改为随值携带**：`exec/class-registry.ts` 新增
    `classSpecByValue: WeakMap` + `attachClassSpec` / `classSpecOfAbs` / `carryClassSpec`，
    `EvalClassSpec.superSpec` 记录父规格。`exec/class/declare.ts` 去掉私有 `classImpl` 表，
    `$class` 把规格挂到**类值**、`superSpec` 取自**父值身份**（不再按名），`$new` 把规格串进
    构造与实例，`findMethod` 首链**规格优先**；`class/super.ts` 仅在携带规格的 `name` 等于
    当前子类名时使用它（否则派生链会误取最派生规格）；`runtime/members.ts` 新增
    `classChainLinks`（首链规格优先、其后名字链，保留既有 last-wins 语义）；
    `containers/member.ts` 的静态/实例成员与 `ownSpec` 规格优先；`containers/obj.ts` 的 fork
    快照分支携带规格。回归 `core-bug-172-class-registry-scope.test.ts`：3 模块图，两边同名
    `Config` 各读各的（`readA()===1` / `readB()===2`，互不可见，`kindA/kindB` 正确）。
    残留（已在 changeset 声明）：只拿名字、拿不到接收者值的面（`Object.prototype.*`、`Reflect`、
    `JSON`、`denote.ts`）保持既有 last-wins 口径。
  - **BUG-220（无界迭代代表元素 + IteratorClose）**：无界分支的代表元素由
    「第一个具体元素」改为**已收集元素的 join**（`abstractIterItem` +
    `UNBOUNDED_ITEM_JOIN_CAP = 8`；空集/超限 ⇒ `unknown`），且在无界步之前只提升一次 ⇒
    guard 不再被折叠成确定 false，`break` 臂得以探索。`IteratorClose` 经复核**无需改动**
    （`catch` → `isNudoBreak` → `iteratorClose(userIter)` 已可达，`return()` 的写入能到达
    循环出口）。回归 `core-bug-220-unbounded-iterator.test.ts`（5 例：复现改 `"CLOSED"`、
    有界 break/自然耗尽、精度不受损、元素域为 `unknown` 而非字面 `0`、两分支都探索）。
    残留（代码内已注明）：元素域**永不满足** break 条件的无界迭代器仍分析成 `"CLOSED" #exact`；
    要让 `closed` 进循环 pack 需要把写改到循环体内，与验收口径冲突，故不做特例。
  
  ### 追加：回落分类改为「标签 × 来源 × 可见性」三维（BUG-073 收口）
  
  `EvalFallback` 现带 `origin`（`"engine" | "host" | "module"`）与 `gateFatal`（可见性）：
  
  - **标签**（`reason`）：`module` 来源（transpiled 用户代码）⇒ `module-throw`（BUG-073：
    用户代码的原生 ReferenceError / TypeError 是**程序自身抛**，不是「引擎缺陷」）；
    `host`（宿主 `apply` 钩子 / 宿主函数边界）与 `engine`（引擎自身违约：编译体生成失败、
    引擎产出非 Abs 值）⇒ `internal`（DEC-006 canary 保留）。
  - **可见性**（`gateFatal`）：装载期逃逸 ⇒ 闸门无法裁决该文件 ⇒ `true`
    （`tryRunTranspiled` / `tryRunTranspiledDetailed` / 模块求值 catch 标
    `{ loadFailure: true }`）；能力边界 `unsupported:*` 与**建模内**的 `NudoThrow` ⇒ `false`
    （不得假红）；调用期异常 ⇒ `false`（该次调用的 `throws` 面承载）。
  - `runExportCallGuarded` 的 Abs-fn 分支按 `getFnImpl(fn)?.apply ? "host" : "module"` 传来源，
    与 `$callDispatch` 的派发顺序（apply 先于编译体）一致；`body-fn.ts` 的编译失败改记
    `engine`（否则 transpiler 失败会被误贴成用户代码的抛）。
  
  `run-export-guarded` 中一条既有断言钉的是 `internal ×1`，与 BUG-073 直接冲突（编译体自由名
  的原生 ReferenceError 是**用户代码**的抛）⇒ 重钉为 `module-throw ×1`，并改成**两个维度各
  断言一条**（internal 增量 0 / module-throw 增量 1）；可观测面（result unknown +
  throws ReferenceError）不变。
  
  ### 回归修复：`nudo health` 与 `nudo check` 的预算归因必须同源
  
  同一文件在 `nudo check --json` 与 `nudo health` 两面必须给出同一预算归因（既有
  `health-budget-truth` 断言）。
  
  **根因**：自递归「有界试算」`runEvalCallBudgetTrial` 用一次性预算实例跑探针，探针撞
  depth/calls 时结果被丢弃（调用方回落 fail-closed），而「撞了预算」这件事只随探针实例一起
  被丢弃（`withSpeculativeEvalObservability` 还把截断观测静默了）⇒ 宿主预算面上只剩旁证的
  cycle 归因：health 报「call cycle — not a budget limit」，而 check 面（证据域真跑到 64 层）报
  「eval depth 64/64」——两面口径分裂，且把「抬 `@nudo:budget` 有效」的深递归误报成「抬预算也
  解不开的环」。
  
  **修法**：探针截断后把「撞了哪条预算」**重新记账**到宿主预算实例上
  （`CallBudget.noteTruncation`，仅类型成员、**无新增导出名** ⇒ public API 冻结不变）。
  计数/上限取**宿主实例的生效上限**（`@nudo:budget` 覆盖期间取覆盖值）——试算内部阈值
  （depth=5 / calls=512）是实现细节，不上屏。状态机补 calls 截断现场（`callsTruncCalls/Limit`），
  上屏计数必到顶，不出现「3/20000 却标 truncated」。重新记账**只进预算面**（实例 reasons +
  共享原因集），**不**触发诊断 collector —— 诊断归因（cycle vs 预算，#158）仍由真正跑那条求值的
  路径上报，否则会把 `service-bug-099` 钉住的 cycle 归因改写成「抬预算可解」。
  
  **是否有重钉**：无（未改任何测试断言）。
  
  **残留**：① 诊断面措辞仍按各自求值路径分脸（分析器面 cycle / check 面 depth）——HEAD 既有
  差异，本次刻意不动；② 重新记账的 depth 取宿主生效上限而非探针阈值；③ 探针阈值
  （`generalize.ts`，depth=5 / calls=512）未动 ⇒ 收敛半径 6..64 的自递归仍 fail-closed。
- e4190b5: Fix bug-report category 04 (core builtins / collections) — 17 of 26 defects.
  
  - BUG-007: a primitive's prototype method dispatches correctly instead of being
    reported as absent.
  - BUG-008: `Object.getOwnPropertyDescriptor(fn, ...)` models a function's own
    `name` / `length` / `prototype` slots.
  - BUG-009: a regexp literal's flags are canonicalised, so `/a/gi` and `/a/ig` agree.
  - BUG-132: a boxed primitive's internal slot is modelled.
  - BUG-157: `URLSearchParams` `entries()`/`keys()`/`values()` are no longer reported as
    carrying an internal slot.
  - BUG-164: the `Object.prototype` legacy accessor allowlist and the descriptor table are
    now the same source of truth.
  - BUG-176: `Reflect.construct` on a user class is no longer reported as may-throw.
  - BUG-181: `Reflect.set` with a primitive receiver is a definite `TypeError`, not a false
    red.
  - BUG-182: a host function's constructibility facet is decided by IsConstructor, not by
    the presence of a `prototype` property.
  - BUG-230 / BUG-260: `Set` / `Map` cardinality from an abstract iterable is no longer a
    definite value, and `MapTable` carries insertion order so key iteration matches the
    host and `new Set(xs).size` agrees with `Array.from(new Set(xs)).length`.
  - BUG-276: class-instance enumerable flags are correct, so `getOwnPropertyDescriptor` /
    `Object.keys` agree with the host.
  - BUG-277: a builtin brand's user-defined keys are enumerated (`entries` /
    `getOwnPropertyNames` / `getOwnPropertyDescriptors` / `JSON.stringify`).
  - BUG-278: an `Error` subclass's inherited `name` ordering matches the host.
  - BUG-281: `getOwnPropertyDescriptors` on a brand instance matches `keys`/`values`.
  - BUG-282: a nested same-name `@nudo:case` scope resolves to the nearest binding, and
    shape contracts fall back to a prototype-chain `HasProperty` check.
  
  Regression tests: `core-bug-{007,008,009,132,157,164,176,181,182,230,260,276,277,278,281,
  282}-*` (16 files / 106 tests).
  
  Known follow-ups NOT covered here (root cause outside this category's file set):
  BUG-058, BUG-130, BUG-131, BUG-160, BUG-165, BUG-167, BUG-174, BUG-258, BUG-275; and
  BUG-163's `toJSON` half (needs `exec/runtime/members.ts` `BUILTIN_BRAND_METHODS.URL` —
  its `host` half is fixed and tested).
  
  ### 追加：本轮内建面修复
  
  已修复（带新回归测试）：
  
  - **BUG-163（`toJSON` 半边，至此完整）**：`BUILTIN_BRAND_METHODS.URL` 增加
    `toString` / `toJSON`，`BUILTIN_BRAND_ACCESSORS.URL` 补组件访问器 ⇒
    `urlToJsonIsUndef() => false`、`urlToJsonIn() => true`（修复前 `true` / `false`）。
    测试：`core-bug-163-url-tojson-brand-face.test.ts`。
  - **BUG-174**：`TextDecoder` 构造参数按宿主顺序校验（label 的 ToString → options 字典
    → label 查找），抽象 prim / 全 prim 联合的 options 确定抛 `TypeError`，`any` 只记
    may-throw。测试：`core-bug-174-textdecoder-options.test.ts`。
  - **BUG-183**：`btoa` / `atob` 缺参确定抛 `TypeError`（其余 6 个全局函数保持把缺参当
    `undefined`）。测试：`core-bug-183-btoa-atob-missing-arg.test.ts`；
    `tmp/verify-bug.sh BUG-183` → exit 1。
  - **BUG-275**：`Object.create(proto)` 的基对象镜像 proto 自有槽为 `Slot.inherited`
    （只表示存在性，值为 `unknown`），自有键视图（`Object.keys/values/entries`、for-in、
    spread、JSON）排除 `inherited` ⇒ 与原生一致。测试：
    `core-bug-275-object-create-inherited-slot.test.ts`；`verify-bug.sh BUG-275` → exit 1。
  
  ### 追加：BUG-167 已修（构造点对齐 facet + 投影面读域判定）
  
  - **BUG-167**：两个 `$fnVal` 构造点（`ObjectMethod` 简写与方法型 `FunctionExpression`）改为发
    `effectFree` / `closed` facet（`getFnFacets` 静态保守判定，与 `expr/function.ts:366-373` 同口径）
    ⇒ 同一函数体写成方法 vs 写成函数字面量，在 sort 比较器闸门、promise 回调、访问器纯度判定上
    不再得出相反结论。叠加的第二处根因：`Object.defineProperty(o,k,{get})` 装的访问器占位槽是
    `unknown`，而三个投影面（`format.ts`、`denote.ts`、`service/emit/dts-generator.ts#slotAbsOf`）
    会**无条件执行用户 getter**，把分析期末次读值冻结进签名与 guard ⇒ 签名自信错值、
    `data.b === <literal>` 恒假。修法：投影面加**读域不可判**判定（占位槽**无 term** ⇒ 不执行
    getter，presence-only）。判据必须用 `term === undefined` 而**不是** `shape.k === "unknown"`
    —— `$lit(void 0)` 的 `shape.k` 也是 `"unknown"`，按 shape 判会把所有访问器判死（首版即此错）。
    回归 `core-bug-167-side-effect-getter-not-frozen.test.ts`（10 例，含 Bug 191 / 152 的负控制）；
    验收组 11 文件 / 148 例全绿（含 `eval-call-position`、`eval-match-json-view`、
    `exec-join-accessors`、`exec-define-property-accessor`）。
    残留（如实记录）：**对象字面量** `get` 访问器的占位槽必须是 `$lit(void 0)`（Bug 191 的读域投影
    与 Bug 152 的调用点求值序钉住它，换 `$unknown()` 会同时打红两处），彻底修法需在 slot 上引入
    显式「读域不可判」标记（`abs.ts` slot 类型 + `exec/runtime/state.ts` 的 `$set` 选项 +
    `descriptor.ts` 写入）；`projection.ts`（zod / standard-schema 经 `absToConstraint` 取读域）
    同样仍是执行 getter 的老路。BUG-167 section 的验收 repro 是 `Object.defineProperty` 形态，
    本修复已覆盖。
  - **BUG-258（facet 已落地，投影面见 cat-05）**：数组视图信息原先由 `builtins/regexp.ts` 的
    `WeakSet` 侧表（按 Abs 身份）承载，只有 `Array.isArray` / JSON 序列化 / 数组方法派发消费，类型面
    看不见。修：`abs.ts` 的 `{k:"obj"}` 形状增加 `view?: "array"` facet +
    `markArrayView` / `isArrayView`（不导出到公开面 ⇒ 快照零变化；`markArrayView` 是**替换** shape 而
    非就地改共享 shape），`regexp.ts` 删除侧表、`markMatchArrayView` / `isMatchArrayView` 降为薄包装，
    消费面（`array.ts` / `json.ts` / `member.ts` 派发）只读 facet；运行形状仍是 `k:"obj"`（未改 tuple）
    ⇒ `eval-call-position.test.ts:344-350` 的渲染钉不变。回归
    `core-bug-258-array-view-facet.test.ts`。未完成：dts / zod / standard / guard 四个**产物面**尚未按
    `shape.view === "array"` 分支；多 case join 时 `joinObjects` 重建 shape 不带 `view`（需一侧传递）。
- 6daa52e: Fix bug-report category 05 (rendering / projection / emit generators) — 11 of 17 defects.
  
  - BUG-025: the standard-schema `promise` node tests `instanceof Promise` in both the
    library and the inlined copy, so a non-promise value is rejected instead of accepted.
  - BUG-031: `litPredValue` became `litPredValues` and recognises
    `or(eq(...arm), ...)`, so a literal-union contract renders as `1 | 2 | 3` in the
    signature face, matching the dts face byte for byte.
  - BUG-087: `showLits` renders the **type** (`3`, `"a"`) instead of leaking the contract
    DSL spelling (`lit(3)`) into signatures and slot displays.
  - BUG-092: `predAsJs` / `termIsValue` emit `Number.isInteger(v)` for a `%1 === 0`
    predicate and compare field items by value, so nested numeric bounds agree across all
    four faces.
  - BUG-095: the `arr` branch uses `Array.from(v).every(...)` (holes filled with
    `undefined`), matching the standard face — `[1, , 3]` is no longer accepted by the
    guard.
  - BUG-097: a slot named like an `Object.prototype` own member is read with bracket
    access, so the guard compiles under `tsc --strict` (TS2367 gone).
  - BUG-098: the `brand` branch drops observed literals deeply, so a brand built from an
    observed `/abc/i` or `new TypeError("boom")` accepts the real value.
  - BUG-145: a same-name slot produces no inlay hint (it previously rendered another
    binding's derivation).
  - BUG-147: inlay hints cover anonymous default exports (arrow, function expression, and
    a `FunctionDeclaration` without an id).
  - BUG-158: an `Arguments` brand no longer emits an `Array.isArray` premise while keeping
    its length/index semantics, so the guard accepts `arguments` at runtime.
  - BUG-250: the guard declares `const data: any` when the contract carries an identity
    clause, so `instanceof` narrowing no longer blocks index reads
    (`tsc --strict` TS7053 gone).
  
  Also updates `core-bug-348-lit-literal-signature.test.ts`, which pinned the
  `f(x: lit(1))` spelling that BUG-087 declares wrong, to the corrected `f(x: 1)`.
  
  Regression tests: `core-bug-{031,087,092,095,097,098,145,147,158}-*`,
  `service-bug-{025,250}-*`.
  
  Known follow-ups NOT covered here (root cause outside this category's file set):
  BUG-091 (needs `lsp/src/lsp-surface/completions.ts`), BUG-096 (needs
  `schema-generator.ts`), BUG-108 / BUG-169 (need `dts-generator.ts` + `schema-generator.ts`),
  BUG-156 (needs `schema-generator.ts`), BUG-191 (needs `dts-generator.ts:1986-1995`).
  
  ### 追加：BUG-096 / BUG-169 / BUG-191 已修 + BUG-258 的 facet 与投影面
  
  - **BUG-096（键存在性三面不一致）**：zod 面原生用 `key in data`（含 `Object.prototype` 成员），
    guard / standard 面减污染键 ⇒ `Object.create({toString:"s"})` 在 zod 面被放行。反向改
    guard/standard 会改 `hasPropertyClause` 的子句文本，而该文本被 `eval-bug-191-accessor-projection`
    与 `eval-bug-240-guard-internal-slots` **逐字钉住** ⇒ 只能把 zod 面补齐：`schema-generator.ts`
    对「**必填**且键名是 `Object.prototype` 自有成员」的槽追加 `.superRefine`（沿用同文件 `__proto__`
    槽的既有模式），子句与 guard **逐字同口径**；非污染键不加码（`z.object` 原生判据已与另两面等价）。
    同时修正三处自述注释（`denote.ts` / `standard-schema.ts` / 产物 `__nudoHasProperty`）为「三面唯一
    规则」。guard / standard 的**代码未变**。回归 `service-bug-096-key-presence-parity.test.ts`。
  - **BUG-169（TS 可选形参 `b?: T` 丢失）**：`?` 在 strip-types 阶段被删（param 节点 `optional`
    为 `undefined`），`formalParamsFromNodes` 的 `kind:"id"` 硬写 `optional:false`；dts 的
    `declaredParams` case `"id"` 硬写 `hasDefault:false`；standard 只认 `kind==="default"`。
    修：`param-surface.ts` 的 `formalParamsFromNodes(params, source?)` 末尾接
    `withOptionalParams(out, tsOptionalParams(params, source))`（**无 source 时集合为空 ⇒ 零行为变化**，
    `generalize.ts` / `exec/transpile` 等未传 source 的调用点不受影响）；`dts-generator.ts` 的
    `case "id"` 改 `hasDefault: f.optional === true`；`standard-schema.ts` 的 `declarationOptional`
    认 `kind === "default"` ∪ (`kind === "id"` && `optional`)。服务面 `extractFormals(node, source?)`
    与 3 处调用点只做 **source 透传**（无语义改动）。回归 `emit-bug-169-ts-optional-params.test.ts`
    （差分口径：三面可省性 ≡ 源码 JS 默认值 ∪ TS `?`）。
  - **BUG-191（`export namespace` 缺失）**：`scan-named-exports.ts` 的 `ExportNamedDeclaration`
    声明分支只认 Function/Class/Variable ⇒ `TSModuleDeclaration` 落 `continue` 被静默丢弃；
    `dts-generator.ts` 同款缺口且从不发射 ⇒ 消费端 TS2305，而求值器确实物化了 `NS`。修：
    `scan-named-exports.ts` 新增 `TSModuleDeclaration` 分支（登记 `NS` + 运行时成员键
    `NS.x` / `NS.f` / 嵌套 `NS.Inner.y`；interface / type 是纯类型**不**登记，`addNamespaceMemberKeys`
    只认 `export` 过的成员）；`dts-generator.ts` 增加 `namespaces` 面并发射
    `export declare namespace NS { … }` + 别名导出（class 发空体；enum/interface/type 镜像原文；
    嵌套递归；`namespace A.B` 认尾段）。回归 `emit-bug-191-export-namespace.test.ts`。
  - **BUG-258（数组视图 facet）**：数组视图信息原由 `builtins/regexp.ts` 的 `WeakSet` 侧表（按 Abs
    身份）承载，只有 `Array.isArray` / JSON 序列化 / 数组方法派发消费，类型面完全看不见 ⇒ 同一个值在
    引擎内两个结论。修：`abs.ts` 的 `{k:"obj"}` 形状增加 `view?: "array"` facet +
    `markArrayView` / `isArrayView`（**不**导出到公开面 ⇒ 快照零变化；`markArrayView` 是**替换** shape，
    不是就地改共享 shape）；`regexp.ts` 删除 WeakSet 侧表，`markMatchArrayView` / `isMatchArrayView`
    保留同名同签名降为 facet 薄包装；消费面（`array.ts` / `json.ts` / `member.ts` 派发）只读 facet。
    运行形状仍是 `k:"obj"`（**未**改 tuple）⇒ `eval-call-position.test.ts:344-350` 的
    `"0":"b"` / `index:1` / `input:"abc"` 仍成立。回归 `core-bug-258-array-view-facet.test.ts`。
    未完成（已定位）：四个产物面（dts / zod / standard / guard 的 obj 分支）尚未按
    `shape.view === "array"` 分支；多 case join 时 `joinObjects` 重建 shape 不带 `view`，需一侧传递。
  
  ### 追加：BUG-258 四产物面 + BUG-169 zod 面
  
  - **BUG-258 产物面**（facet 本体见 cat-04）：**guard 面**（`denote.ts`）obj 分支改判
    `shape.view === "array"` ⇒ `Array.isArray(v)`（取代 `typeof/object` + `!Array.isArray`；槽判据一字
    未动 —— exec 结果的 `0/1/length/index/input/groups` 全是自有属性）；**dts 面**
    （`dts-generator.ts`）数组视图投影成**元组** + 其余自有槽的交集（`length` 由元组隐含），
    `widenParamAbs` 透传 `view` facet（否则形参位会退回对象字面量）；**zod 面**
    （`schema-generator.ts`）`SchemaNode.obj` 增 `arrayView?: boolean`，渲染 `z.tuple(...)`
    （`z.object` 会拒真实数组），非下标槽记台账 `non-index slots not validated by z.tuple`；
    **standard 面**（`standard-schema.ts`）库函数版与产物版都要求 `Array.isArray(value)`，
    `arrayView` 随节点序列化，产物类型别名 `NudoSchemaNode` 补 `arrayView?: boolean`
    —— 这是**修产物类型**，不是放宽 `emit-bug-519-989` 的 strict 编译门禁。
  - **BUG-169 zod 面**：`nudojs/src/commands/export/contract-face.ts` 的 `unifiedParamFace` 常规形参
    分支改为 `formal.optional === true || formal.kind === "default" || formal.index >= minArity`
    —— `FormalParam.optional`（已接通 TS `?`）成为唯一事实源；无 `?` 的声明仍按观测最少实参元数放宽。
    回归用「一键实参」观测把 `minArity` 钉在 1，使下标 1 的可省性只可能来自 TS `?`。
  
  回归：`core-bug-258-array-view-facet.test.ts`（6 例）、
  `service-bug-258-array-view-products.test.ts`（5 例）、`emit-bug-169-ts-optional-params.test.ts`
  （5 例）；`service/src/emit/__tests__` 114 文件 / 798 例、core algebra 973 文件 / 10 431 例、
  service 242 文件 / 1 318 例全绿。残留：多 case join 的 `joinObjects` facet 传递（`objects.ts`）。
- 0650ef0: fix(service): 分析器 / 模块图 / 缓存面（BUG-011/012/070/089/101/127/129/139/152/170/171/205/206/207/238/239/240/241/267/268/269/270/273）
  
  模块解析与缓存：
  
  - BUG-238/240 — 裸包 `import` 的 spec 现在携带 `mode` 并解析到真实文件（而非包名占位），模块图边与调用点记录据此建立。
  - BUG-239 — `exports` 条件键按 package.json **声明顺序**求值；`browser` 仅作兜底，不再无条件优先。
  - BUG-267 — pattern 键按 Node `PATTERN_KEY_COMPARE` 取最具体匹配（`./x/*` vs `./x/*.js`）。
  - BUG-268 — 裸包解析在**最近的已存在** `node_modules` 停止；未命中的 `exports` 不再被上层包无声清空为 `exportsUnresolved=false`。
  - BUG-269 — 歧义 `export *` 名称不再导出；导入方得到 `nudo:missing-export`，与 Node 的「模糊即不存在」一致。
  - BUG-270 — `exports` 数组回退只发生在 target **非法**时；合法但文件缺失是终止态（`ERR_MODULE_NOT_FOUND`）。
  - BUG-273 — `esm` 目录导入不再猜测 `index.*`；`legacy main` 保留该行为。
  - BUG-241 — 磁盘缓存键的入口维度带项目根指纹，依赖维度仍可移植（跨项目不再互相污染）。
  - BUG-012 — 函数缓存 `envKeyFn` 补上 `@nudo:env` 内容指纹，与另外两层缓存口径一致。
  
  调用点与报告：
  
  - BUG-070/170/171 — 同名调用点仅在冲突时加列号（`call@L6C9`）；`--from` 目录与重复调用点在合成前去重（先解析再按站点点位去重）。
  - BUG-089 — 仅当本文件在该行列确实存在调用表达式时才附加 `callSiteFile`。
  - BUG-127 — `dedupeCallRecords` 的键纳入调用点身份，不同站点的同名调用不再互相吞并。
  - BUG-205 — 期望值判定统一走共享 `inferenceFailed`，并检查 `term`：`lit(null)` / `lit(undefined)` 是 exact，不是第三种「推断失败」态。
  - BUG-206 — `never` 期望不再走「满足」短路。
  - BUG-207 — 嵌套槽位谓词（`shape({ n: number().gt(0) })`）参与判定并按递归 `formatExpected` 渲染；CLI 报告面改用 service 的 `formatExpected`。
  - BUG-011 — 空调用记录不再解引用 `deduped[0]`。
  - BUG-101 — `isNudoTargetPath` 接受 `.cjs/.mts/.cts`（排除 `.d.mts/.d.cts`），`migrate retire` 的 `nudo check .` 与 `VERIFY_TARGET_EXTS` 对齐。
  - BUG-129 — 空 `--from` 目录报 `nudo:path-empty-dir`。
  - BUG-139 — 静态成员扫描白名单化节点类型，`ClassProperty` 不再被当作方法。
  - BUG-152 — 匿名 `export default class` 注册到 `default` 槽位。
  
  已更新的既有测试（原断言钉住声明的错误行为）：
  
  - `service/src/__tests__/resolve-npm-exports.test.ts` — 数组回退改为「首个合法 target 即终止（即使文件缺失）」。
  - `service/src/__tests__/disk-cache.test.ts` — 入口缓存键带项目身份，依赖键保持可移植。
  - `service/src/__tests__/target-path.test.ts` — `.cjs` 由拒绝改为接受，新增 `.mts/.cts`。
  
  已知未修（根因在本类文件之外，另行跟踪）：BUG-019（行号重映射在 `emit/case-emitter.ts`）、BUG-022（entry 结算重入语义未定）、BUG-045（CJS `module.exports` 成员导出面）、BUG-069（生成比较在 `emit/case-emitter.ts`）、BUG-085（`withAssumePremises` 未从 core 导出）。
  
  ### 追加：本轮分析器面修复
  
  - **BUG-022**：`settleEntryOnlyCandidates` 不再删除注册表条目；记录增长时先摘掉上次合成的 case
    再按**全量**记录重合成 ⇒ 调用点先出现 `f(3)` 与后出现 `f(3)` 得到同一组见证
    （`3 witnesses，call@L5/8/11`）与**逐字节相同**的 `--emit --dry-run` 契约。
    测试：`service-bug-022-callsite-domain-order.test.ts`。
  - **BUG-045**：`tryEvalCallFull` 走 core 的 cjs-member 语义（对 `exports["default"]` 做
    `$invoke`），并在合成调用记录里过滤无位置记录 ⇒ `obj.js`（`module.exports = {…}`）与
    `dot.js`（逐成员导出）在 dts/schema/guard 三面**逐字节一致**（dts 由 `unknown` →
    `number | string`）。测试：`service-bug-045-cjs-object-export-member`、
    `cli-bug-045-cjs-object-export-face`。
  - **BUG-099（递归 / fork 两臂）**：分析器为**整轮**装截断收集器（串到 `eval-run` 的嵌套
    collector，否则单槽会被静默覆盖），标签映射到 `nudo:recursion-truncated` /
    `nudo:fork-truncated`，文案与 `check` 同口径 ⇒ `nudo test` 与 `--json`
    （`summary.diagnostics`）都可见。测试：`service-bug-099-*`、`cli-bug-099-*`。
    循环臂（`nudo:loop-truncated`）此前缺 core 导出，现已补
    `LOOP_TRUNCATION_LABEL`（`@nudojs/core/internal`），接线待做。
  - **BUG-069** 的发射侧（见证等价按「文件 + 实参载荷」）已由 emit 类修复并回归；
    本条**未修的是 CLI `--freeze` 新增模式的坐标**（见 BUG-019）。
  - **BUG-085** 已修：`runAbsView` 现把 `extractAssumeSegs` 的 `ok` 段折进**前提槽**
    （`withAssumePremises`，不是 `phi`），详见 cat-09 changeset。
  - **BUG-099 循环臂已修**：`truncationDiagnostics` 增加 `label === LOOP_TRUNCATION_LABEL`
    分支，且必须排在 `label.startsWith("#")` 兜底**之前**（兜底会把 `#loop-iterations`
    静默吞掉）。`nudo test` / `--json` 现报 `nudo:loop-truncated`，文案与 `check` 面逐字一致
    （「A loop did not terminate within its iteration budget …」），anchor 为文件起点 1:0
    （事件不带函数归属，check 面同样无位置）。回归：
    `service/src/__tests__/service-bug-099-loop-truncated.test.ts`。
    注：loop 迭代预算不在 `@nudo:budget` 覆盖范围内，故建议文案不提该指令。
  
  ### 追加：可见性判据（`gateFatal`）与 `./internal` 快照
  
  - `analyzer-orchestrate.ts` 的 per-file 失败信号判据改为
    `f.reason === "internal" || f.gateFatal === true`（**标签 ≠ 可见性**）：BUG-073 把装载期
    逃逸改标 `module-throw` 后，原判据（只收 `internal`）会让 `evalFailures` 变空 ⇒ 闸门丢掉
    「模块装载失败 ⇒ 不得判绿」（BUG-072）。三条假红防线（`unsupported:*` / 建模内
    `NudoThrow` / 干净文件）不变。
  - `service/eval-run.ts` 的「引擎产出非 Abs 值」回落改传 `origin: "engine"`（引擎自身违约
    ⇒ `internal`，与该 guard 的既有语义一致）。
  - `packages/core/public-api.snapshot.json` 追加 4 个 `./internal` 导出（引擎机件面，语义上
    允许 minor 变动）：`LOOP_TRUNCATION_LABEL`、`extractAssumeSegs`、`isPointConstraint`、
    `widenObservationAbs`，以及类型 `AssumeSeg`；`public-api-freeze` 测试随之复绿。
- 250f0ba: Fix bug-report category 09 (`nudo check` gate) — 10 of 15 defects.
  
  - BUG-046: a variadic flag no longer silently consumes the following path; a value the
    flag cannot accept that exists on disk is reported as a usage error, so `check
    clean.js --only <code> broken.js` no longer exits 0 with `broken.js` unchecked.
  - BUG-047: `check --fix` advances its plan text outside the `--write` branch, so a second
    hunk is `@@ -1,2 +1,3 @@` instead of a conflicting `@@ -0,0 +1,2 @@`, and dry-run output
    matches `--write`.
  - BUG-048: `--only` values are validated against the diagnostic registry (unknown codes
    are a usage error; valid-but-unmatched codes are reported) instead of silently
    producing `0 edits`.
  - BUG-049: a sidecar write failure is reported (`check --fix cannot write <path>`) instead
    of aborting the whole run with a bare `EACCES`.
  - BUG-066: `--quiet` is evaluated before `--abs`, so `--abs --quiet` prints one line
    instead of the full signature block.
  - BUG-067: `--fix` refuses to write a sidecar that would conflict with a sibling file
    (`.js` / `.mjs`, `.ts` / `.mts`) and names the sibling.
  - BUG-115: the `--json` envelope gains an unambiguous `summary.pathErrors`, so path
    failures are readable from the summary (the green shape is unchanged).
  - BUG-264: `sidecarPathOf` strips `.d` **after** `.nudo`, so a `.d.ts` source yields
    `api.nudo.ts` (and a `.nudo.draft.ts`-style draft) instead of a `.d.` name that
    TypeScript treats as a declaration file.
  - BUG-284: hard errors (input read failures / syntax errors) feed both CI channels, so
    `--gitlab` always emits exactly one parseable array and `--gha` emits `::error`.
  - BUG-285: GHA annotations move to stderr when GitLab owns stdout, so `--gha --gitlab`
    emits its `::error` lines instead of dropping them.
  
  Regression tests: `cli-bug-046-*`, `cli-bug-047-*`, `cli-bug-048-*`, `cli-bug-049-*`,
  `cli-bug-066-*`, `cli-bug-067-*`, `cli-bug-115-*`, `cli-bug-284-*`, `cli-bug-285-*`,
  `core-bug-264-sidecar-dts-name`.
  
  Known follow-ups NOT covered here: BUG-014 (needs `commands/test.ts`), BUG-015 / BUG-114
  (need `migrate.ts`, handed to the migrate category), BUG-262 (needs
  `packages/lsp/src/validation.ts`), BUG-056 (needs per-round module isolation; `check`
  still prints `bump() => 2`).
  
  ### BUG-056 诊断追加（未修复，定位已收窄）
  
  同文件在同一进程被求值两轮时，闸门读到被上一轮写脏的结果（`bump() => 2`，原生 `1`；
  连带 `main() => 11`、`once() => 1`、`nudo:interface-drift` 把干净侧车判成陈旧）。
  
  已排除（逐一实测，均无效）：
  
  - service `evictAbsModuleCacheFiles` / `evictEvalCacheForFiles`：驱逐前后
    `getAbsModuleCacheSize()` 都是 `0`、`getEvalCacheSize()` 由 `1` 归 `0`，闸门仍是 `2`；
  - core `evictGeneralizeMemoForPaths`：仍是 `2`；
  - core `resetNudoModuleExecCache`（侧车模块执行表）：仍是 `2`。
  
  已定位的方向：**`checkSource` 的整文件 memo**（`packages/core/src/algebra/check-memo.ts`）。
  探针（同一进程内先跑分析器再跑闸门）在每次 `checkSource` 前 `resetCheckSourceMemo()`
  后结果稳定为 `1`（不重置则 `2`，且第二次调用仍 `2`）⇒ 陈旧 `CheckReport` 被跨轮复用，
  不是模块实例泄漏。收口方向 = 在 CLI 轮边界按路径驱逐
  `evictCheckSourceMemoForPaths([filePath])`（该 API 已从 `@nudojs/core` 导出，无需动
  public-api 快照）；未落地的原因是上述探针全部跑在**修复前的 `dist/`** 上（`@nudojs/*`
  经 package `exports` 解析到 `dist`），需要在源码构建上复核后再改 —— 否则无法区分
  「memo 陈旧」与「模块实例脏」两种成因。
  
  ### 追加：BUG-056 已修（根因与落法）
  
  根因（实测确认，不是推测）：`packages/core/src/algebra/generalize.ts` 与
  `check-may-throw.ts` 各有一张 `evalRunMemo`，缓存的是**活的 run 表**——模块级 `let` 状态
  **和对象身份**都住在里面；键**只有 source（+ mock scope + inject 指纹）**，没有路径、
  没有轮次。后果：
  
  - 分析器一轮 generalize 与闸门一轮共用同一实例 ⇒ `bump() => 2` / `main() => 11` /
    `once() => 1`（同一文件在同一进程里被读作 1 / 2 / 3，字节相同的两个不同文件也共用）；
  - `contract --emit` 写分析器的干净值、`check` 打印被污染的值 ⇒ `nudo:interface-drift`
    永不收敛（health 永久假红，重跑 `--emit` 无法自愈）。
  
  落法：引入单调**求值轮次**（`collector-scope.ts`），最外层 `runWithCollectorScope` 创建
  作用域时涨轮；两张 run 表的键都带轮次前缀 ⇒ 跨轮不复用活状态；**不做整表作废**（整表
  作废会让轮内的对象身份变化，递归泛化的 term 指纹随之坍缩成 `unknown`）；`resetGeneralizeMemo`
  同时清 run 表。已排除的无效方案（逐条实测）：service `evictAbsModuleCacheFiles` /
  `evictEvalCacheForFiles`、core `evictGeneralizeMemoForPaths`、`resetNudoModuleExecCache`、
  按路径驱逐 `checkSource` 报告 memo —— 全部无法触及这两张表。
  
  回归：`core-bug-056-eval-round-identity.test.ts`（3 例：分析器轮之后闸门仍读 1、字节相同的
  第二个文件各自读 1、同一文件重复分析每次读 1）；CLI 侧 `cli-bug-056-check-single-eval.test.ts`
  钉住 `bump() => 1`、`once() => never throws Error`、无 `nudo:interface-drift`。
  
  ### 追加：BUG-085 已修（`--abs` 观测面吃 `@nudo:assume` 前提）
  
  根因不在 core 的假定折叠，而在 **CLI 观测面没喂前提**：`nudojs/src/commands/shared.ts::
  runAbsView` 直接 `tryEvalCall(...)`，`@nudo:assume d <= max` 从未进入求值。
  
  落法（关键点：喂**前提槽**，不是 `phi`）：每个待观测函数先从
  `extractAssumeSegs(source, fnName)` 取 `ok` 段，折成 `ale(v(lhs), v(rhs))` 后
  `withAssumePremises(phi, () => tryEvalCall(...))`。`div` 的关系折叠只读
  `assumePremiseList(assume)`（`core/algebra/arithmetic/muldiv.ts:141`），而前提槽在调用边界
  会被清空；折进 `phi` 会既拿不到谓词、又把前提泄漏给被调方（不健全）。
  
  回归：`nudojs/src/__tests__/cli-bug-085-abs-assume-premises.test.ts`（3 例）——
  `check --abs` 打印 `pred: /(d, max) ≤ 1`（此前缺失而 `--json` 已给出 `where`，两面不一致）、
  无 assume 行的对照两面都无谓词、`nudo test --abs` 同源同结论。
  
  ### 追加：CLI fail-closed 判据改为「可见性」，诊断按标签分两条通道
  
  `packages/nudojs/src/commands/check.ts`：per-file collector 由「只收 `internal`」改为
  「`internal` **或** `gateFatal === true`」（plain check 与 `--fix` 两处采集点同口径），
  并把诊断拆成两条：
  
  - `internal`（引擎 / 宿主边界违约）⇒ `nudo:internal` + 「报引擎 bug」文案（既有）；
  - 装载期逃逸的**用户代码**异常（标签 `module-throw` 且 `gateFatal === true`）⇒
    `nudo:module-throw` + 指向**用户代码**的文案（BUG-073：不得让用户去报引擎 bug）。
  
  这补上 BUG-072 在 CLI 侧的最后一个缺口：**无句法证据**的装载失败（模块顶层
  `JSON.parse(userInput)`、顶层调用会抛的导入函数）此前零诊断 + exit 0（**假绿**），现在按
  `gateFatal` 判红。`unsupported:*`（能力边界）与建模内 `NudoThrow` 的
  `gateFatal === false` ⇒ 仍不入闸门（假红防线不变，1145 的 unsupported 用例守反向）。
  
  ### 重钉：BUG-264 带来的落点改名（`.d.ts` 源的草稿名不再含 `.d.`）
  
  BUG-264 修了「`.d.ts` 源的侧车 / 草稿名含 `.d.` ⇒ TypeScript 判成声明文件 ⇒ TS1254」，
  把落点从 `api.d.nugo.draft.ts` / `api.d.nugo.ts` 改成 `api.nugo.draft.ts` / `api.nugo.ts`。
  该修复落地时**只更新了 core 侧自己的钉**，漏了 3 个 nudojs 侧的旧断言 ⇒ 它们的期望仍写着旧拼写。
  
  按 BUG-264 的权威规格重钉（**保留旧拼写等于把 BUG-264 重新引回来**）：
  - `cli-bug-659-from-dts-usage-order.test.ts`：`types.d.nudo.draft.ts` → `types.nugo.draft.ts`
    （「CWD 里的同名草稿不存在」那条断言未动）。
  - `cli-bug-944-from-dts-write-path.test.ts`（3 处）：落点、`next` 提示里的侧车名、拒绝覆盖提示里的路径
    全部改成 `types/index.nugo.draft.ts` / `types/index.nugo.ts`（CWD 无同名草稿、既有草稿逐字不变
    等行为断言未动）。
  - `nudojs-bug-1147-contract-cli-text.test.ts`（3 处）：共享的 `draftPathOf` 辅助函数改成新落点
    （拒绝提示双口子 / 人工改过永不被覆盖 / `--force` 覆盖成功三条的语义断言未动）。
  
  新增 `cli-bug-944-from-dts-draft-invariants.test.ts`（7 例）：钉**规则**而不是拼写 —— 落点贴着源
  `.d.ts` 且 basename 不含 `.d.`、「next」侧车名不含 `.d.`（旧名不得出现）、目标已存在 ⇒ 拒绝覆盖
  （exit 1 + `--force` 与 `NUDO_DRAFT_FORCE` 双口子 + 提示含 `hand-edited` + 既有草稿逐字不变 +
  不谎报 `wrote `）、内容未变 ⇒ 不拒绝、`--force` 与 `NUDO_DRAFT_FORCE` 各自可覆盖机器原稿、
  人工改过的草稿 `--force` 也不放行。
  
  **零源码改动**：实现的落点、拒绝、双口子与「人工改过不覆盖」规则本就符合 944/1147 的规格
  （逐条手测复核过），只有断言的**拼写**过时。
  
  **残留**：① `--from-dts --write` 在没有 `package.json` 祖先目录时**无项目根守卫**，
  而 `--draft --write` 在同场景要求 `NUDO_DRAFT_FORCE=1` —— 944/1147 夹具（无 `package.json`）钉住
  前者成功 ⇒ 对齐会与被钉住的行为冲突，故未动；
  ② `--from-dts --write --dry-run` 在既有草稿不同时**拒绝**（exit 1）而非给 diff 预览，
  与 `--draft --write --dry-run` 不一致（未动）。
- d4ab7fb: Fix bug-report category 13 (`nudo migrate` status / strip / verify / retire) — 20 of 21
  bugs, plus two defects that were filed under other categories but live in `migrate.ts`.
  
  - BUG-234: `migrate strip` rewrites an enum's **computed member** references to
    `E["KEY"]` (reference-position aware) instead of leaving the initializer verbatim, so
    the stripped product no longer throws ReferenceError; string-valued computed members
    skip the reverse mapping like tsc. A `enumComputedMemberRewritten` report flag records
    the rewrite.
  - BUG-050: `strip` refuses to write when a TS-only construct survives the stripper
    (`namespace`, `import x = require(...)`) instead of writing a `.js` that fails
    `node --check`/`nudo check` with exit 0.
  - BUG-226: `migrate verify`'s env merge uses `mergeHarvestUnderEnv` (the `check` path), so
    harvest-only exports are no longer dropped ⇒ `verify` no longer reports `unknown` where
    `check` reports a precise type.
  - BUG-064: `migrate verify` resolves project-level env against the project root and
    file-level env against the file's directory, and surfaces env load errors as
    `nudo:env-unresolved`.
  - BUG-061: `migrate verify` installs the eval-fallback collector, so an internal analysis
    failure is an error-level `nudo:internal` (same code/severity as `check`).
  - BUG-114: `migrate verify` runs the strict, extension-aware parse first, so TS-only
    syntax inside a `.js` file is a per-file `syntax-error` instead of `verify` saying
    `nudoOk: true`.
  - BUG-015: `migrate`'s `ignoreThrows` uses the same lenient parser as `check`.
  - BUG-051 / BUG-052 / BUG-103 / BUG-117 / BUG-118: retire batch semantics — a mixed batch
    retries the work-bearing targets and reports the skipped ones; `retire --all` shares
    `retireScope` with the single-target path; a leftover `migrate-retiring.json` is
    recovered; a repeat run reports `already retired` with a zero delta (the ledger no
    longer leaks into this run's result); a multi-root failure reports every bad root.
  - BUG-053 / BUG-112 / BUG-179: JSON/human faces — dry-run results carry `dryRun`; an
    unknown action emits a JSON error envelope instead of empty stdout; the human face
    prints only this run's deltas.
  - BUG-062 / BUG-063 / BUG-065 / BUG-102 / BUG-116: retire/status plumbing — the gate
    script test is command-text based and reports the real `from`; the workflow dedup key
    includes the line so the rewrite count is exact; a corrupt marker fails closed and is
    left byte-identical; `status` and `retire` share the same workflow scope; the product
    specifier is tried verbatim before candidate rewriting.
  - BUG-178: `migrate status` uses retire's gate/compiler split for blockers and reports a
    `preserved` field; `next:` branches on state instead of being unconditional.
  
  Regression tests: `migrate-bug-{015,050,051,052,053,061,062,063,064,065,102,103,112,114,
  116,117,118,178,179,226,234}-*` and `core-bug-234-*`.
  
  Known follow-up NOT covered here: BUG-017 (`--json` top-level shape) is blocked because
  existing tests pin **both** an object envelope for failures and an array for success; a
  single shape breaks at least two of `cli-bug-696-migrate-strip-json-envelope`,
  `migrate-bug-cli-wiring`, `cli-bug-56-cli-face`, `cli-bug-675-migrate-retire-json-shape`,
  `migrate-bug-1028-marker-json-same-shape`. Every failure path now uses the same object
  envelope (including the previously empty-stdout unknown-action path).
  
  ## 追加：BUG-017 `migrate --json` 顶层形状恒为数组
  
  成功路径早已是数组，动作级失败路径却输出对象信封（`{ ok:false, action, targets,
  error }`）⇒ 消费方 `JSON.parse(stdout).map(...)` 在失败路径抛异常。现统一为
  **数组**：失败/正常终止信封一律包成单元素数组（`[ { ok:false, … } ]`），
  `status` / `verify` / `strip` / `retire` 四个 action 与未知 action 分支同口径。
  
  已有测试更新（原先钉住对象信封）：
  
  - `cli-bug-696-migrate-strip-json-envelope.test.ts`（失败面读 `[0]`，并断言
    `Array.isArray`）
  - `migrate-bug-cli-wiring.test.ts`（Bug 1006 失败面同上）
  - `cli-bug-56-cli-face.test.ts`（正常终止信封 `failedTargets` 同上）
  
  成功路径的数组形状（`cli-bug-675` / `migrate-bug-1028`）不变。

## 1.17.1

### Patch Changes

- d726525: Fix the OSS real-package benchmark regressions (perf) and the `nudo:assign-mismatch` false positive.
  
  **Perf** — the analysis pipeline repeated whole-file work per candidate:
  
  - `localNamedExports` (source → local export-name table) is now memoized per source text and computed **once** per candidate loop instead of once per candidate. It parses with `errorRecovery`, which deliberately bypasses the AST LRU ⇒ a single-file analysis re-parsed the whole file **5 151 times** (451 MB of repeated parsing; the TS strip pass alone 36.6 s). A single `commander/lib/command.js` analysis went from **59.2 s → 4.1 s**.
  - Function-directive scopes (`listFnDirectiveScopes`) are memoized per AST object (the scope walk was repeated per function × per refine site).
  - The source-level lexer scan (`scanSource`) and the file-level directive gate ranges (`bodyGateRanges`) are memoized per source text — the three file-level directive extractors each re-walked the whole AST.
  - The TS strip pass is skipped for JS-mode sources: the `jsx`-only plugin set cannot produce TS-only nodes, so the pass was a structural no-op that still paid two full AST walks per parse.
  - The `@nudo:` directive count inside the strip pass now runs only when the caller asks for a report (it was dead work on every parse).
  
  **Fix** — `nudo:assign-mismatch` no longer fires on **function parameter** reassignment. A JS parameter has no declared type: the analysed "previous value" is the shape of the actual argument at that call site, so normalising a parameter (`global(globals) { globals = [].concat(globals); … }` in yargs) was reported as `arr ⊭ prim string` — a false positive on the OSS corpus. The check keeps its obligation for bindings with a declared value (`let n = 1; n = "str"` still reports).

## 1.17.0

### Minor Changes

- 6ebf5a4: Evaluator engine correctness, host transpile cutover, and dedupe.
  
  - Fix `Object.assign` second-class calls (`const g = Object.assign; g(target, src)`, `.call`/`.apply`) so obj/tuple targets are mutated in place with native alias visibility; direct and builtin paths now share one `performObjectAssign` core. Frozen targets only reject a real `[[Set]]` (empty/null/undefined sources no longer report a false TypeError; unknown key sets become may-throw), and sealed targets dispatch own accessors through `$set` (setters still run; getter-only still rejects).
  - Fix function-value join/dedupe: branch-dependent expando slots, nested function values, anonymous/named same-shape functions, `optionalParams`/`ctor`/`paramTypes`/`returnType` differences no longer fold to a wrong exact value. `$copy` snapshots fn shapes independently and migrates impl/slot ownership, null-proto, and fresh-instance identity. Alias groups are scoped lexically, so fork snapshots (`$copy`) no longer break `const b = a` alias identity across nested functions or shadowed blocks.
  - Make `renameShape`/`snapshotAbs` structure-preserving: tuple `holes`/`rest`, fn `slots`/`optionalParams`/`ctor`, obj slot `symbolKey`/`internal`/`inherited`, brand/eff metadata.
  - Fix compiled-body lexical scope and strictness: block-scoped `let`/`const`/`for`/`catch`/class/static-block bindings no longer hide enclosing closures; `strict` is threaded from ESM/CJS source through core/service/parser Abs-fn constructors, and class bodies are always strict. An explicit `"use strict"` directive prologue now marks a CJS script source strict, and CJS class-method bodies compile as strict too.
  - Replace the transpile→ESM-text→regex-rewrite round-trip with `transpileModule()` metadata + host-target emission (`__nudoBindImport`/`__nudoExport*`, no runtime import line, no generated-code re-parse). Analyze-mode top-level stripping now happens during emission. Namespace-only `import * as ns` now emits valid ESM.
  - Fix `$set` fail-closed on nullish/non-Abs receivers: the host-write handler now reports hits explicitly instead of using `undefined` as a sentinel, so a write to a non-Abs receiver returns that receiver instead of crashing on `.shape`.
  - Fix `$switch` implicit no-match arm: it no longer contributes an empty yield collector, so single-arm switches keep precise generator element types instead of degrading to `unknown`. The switch-level snapshot/join set is pinned to outer bindings only: arm-local `let`/`const`/`function`/`class` (including nested blocks, `for` heads and `catch` params) never enter it, so an arm-local name can no longer copy/rebind a same-named outer binding and break its alias identity.
  - Fix free-write collection for nested functions: hoisted `var` / function-declaration names of a nested function body now shadow writes inside that body instead of being recorded as free writes of the enclosing unit (previously emitted `$copy(<name>)` for a binding that does not exist there, yielding a false `ReferenceError`/`never` and an error-level `nudo:entry-may-throw`). Block-scoped declaration shadowing is now per statement list rather than a recursive union, so a nested-block `let` no longer drops a legitimate sibling write from the fork set.
  - Module top level is now an alias-group scope boundary: `const b = a` at module scope keeps its alias identity across a top-level fork instead of leaving one name on the pre-fork object.
  - `Object.assign` onto a sealed / non-extensible brand (prototype) target now rejects a new own key with TypeError (native parity) while existing writable keys, own setters and owner-class members still assign.
  - Dedupe shared machinery: fork-arm wrapper, structural Abs keys, dependency-aware memo store + module identities, class-instance bridge, numeric bounds, internal-slot visibility, env-skip derivation from `NAMESPACE_GLOBALS`, proto walk, path projection, sum-arg dispatch, `undefAbs`, RegExp brand predicate, export-call exception skeleton.
  - **BREAKING**: Remove the dead public engine symbols instead of deprecating them: the module-level `phi` stack (`currentPhi`/`pushPhi`/`popPhi`/`resetPhi`/`withPhiConstraint`/`describePhi`), `$while`/`$forIter`/`$asyncReturn`/`$staticInit`/`$thisGet`/`$thisSet`, the HOF promotion helpers (`createHofCollectCtx`/`promoteParamShape`/`tryPromote*`/`HofCollectCtx`/`AstEnv.hofCollect`), the dead relation helpers `alphaOf`/`betaOf`, and `generalizeAll`. `$staticInvoke` also leaves the public surface (previously exported from `.` and `./exec`): it is now engine-internal, still implemented for the `check-may-throw` class bridge. Retire dead internal `language.ts` exports (keep `getClassChain`/`wrapPromise`).
  
    Migration: every removed name was a dead engine internal with no product-surface consumer — drop the imports from `@nudojs/core` / `@nudojs/core/exec`; `$staticInvoke` is no longer reachable from a host.
  - Rename `exec/class-regex.ts` to `exec/regexp-runtime.ts` to match its RegExp-brand role.

### Patch Changes

- 0438f10: Fix evaluator correctness and remove duplicated machinery:
  
  - Respect user bindings named `undefined` / `NaN` / `Infinity` (module bindings, parameters) instead of unconditionally folding them; keep exact literal folding for unshadowed reads, suppress undefined-literal narrowing facts when the name is bound, and honor the same bindings in callee position (`NaN(1)`) and at the expression entry (declarations inside the expression itself).
  - Separate private top-level functions from the module export surface: `export *` precedence is restored, private named imports now report `nudo:missing-export`, `transpileSource` no longer emits `export` for private functions, and analysis keeps a non-enumerable local-function table (so same-name re-exports/CJS exports do not shadow analyzed locals).
  - Make the generated runtime import list a single source of truth (it is now self-consistent with `@nudojs/core/exec`), dedupe `RUNTIME_IMPORT_RE`, and share the `new Function` compile scaffold.
  - Dedupe the A/B call budgets and the two `@nudo:pure` memo caches behind shared factories; either public clear API now invalidates both.
  - Single-pass, memoized function facet analysis; dedupe Error/mutator/class-chain/nullish tables; remove dead service evaluator modules.
  - Split the evaluator's largest dispatch functions (`$invokeInner`, `$get`/`$set`, `invokeArrMethod`, `transpileStatement`) and move narrowing ops out of `runtime/async.ts`.

## 1.16.0

### Minor Changes

- f896290: **BREAKING**: 类成员的调用点参数契约补齐**三条保守边界**（与普通函数 / 具名导入
  同一口径）。
  
  `nudo check` 此前对以下类成员调用点**零义务**（违约代码判绿）：
  
  - **未导出的本地类**：`class L { @nudo:contract m }` 的 `const c = new L(); c.m(-1)` /
    `new L().m(-1)` / `L.s(-1)`。普通**未导出本地函数**本来就在调用点执法 ⇒ 类成员与
    本地函数规则不一致（同一义务两套口径）。
  - **匿名 `export default class { m(a){} }`**：`import K from "./lib.js"` 后
    `new K().m(-1)` 解析不到类（具名 `export default class K` 已可用）。匿名类没有
    本地名 ⇒ 契约键用导出槽名（`default.m`，侧车键 `default_m`；`@nudo:contract` 的
    指令 scope 同口径）⇒ `nudo check` 现在报 `fn: default.m`。
  - **命名空间导入**：`import * as ns from "./lib.js"` 的 `new ns.K().m(-1)` /
    `ns.K.s(-1)`（`const m = require(...)` 的 `m.K` 同路径）。类解析与具名导入共用
    同一套类 AST 事实（`classBindingOf`），不另写模块解析器。
  
  修法：模块级本地类的 own 方法名并入**调用点扫描**的 knownFns（签名普查面 / L2 入口表
  不动 ⇒ `nudo check` 的签名列表不因本地类扩面）；匿名默认类绑定名 = `default`；
  命名空间模块按**词法作用域**解析（内层同名声明遮蔽 ⇒ 不解析）。
  
  **谁不会坏（守卫，全部保持零新诊断）**：继承而来（非 own）的方法；构造器
  `this.m = …` / 同名类字段覆盖；getter / setter / computed 成员名；静态 / 实例交叉
  调用（`K.m` 调实例方法、`new K().s` 调静态方法）；接收者被形参 / 局部声明遮蔽；
  重新赋值（失效范围从「当前作用域帧」改为**沿作用域链**——函数体内
  `L = …` 之后不再套旧类契约）；未声明契约的类与方法（未导出本地类的侧车不绑，
  与未导出本地函数同口径）。
  
  **有意保持不执法（与普通函数 parity，不发明更宽义务）**：
  `export { K as J } from "./lib.js"` 的别名再导出、`import { K } …; export { K }`、
  以及命名空间经再导出 index（普通函数的 `ns.f` 同样不执法）。再导出环（a ↔ b）有
  深度上限，终止且零诊断。
- a069994: fix(core,cli): 类成员的参数契约在**导入类实例** / **内联 `new`** / **静态调用**形态下
  不执法（假绿）
  
  `nudo check` 此前只对「本地类实例 + 同类文件里的 `const c = new C(); c.m(…)`」做
  调用点契约执法。以下形态解析不出被调方 ⇒ 整条调用被跳过 ⇒ 违约代码判绿：
  
  - 导入类：`const c = new K(); c.m(-1)`（`import { K } from "./lib.js"`）
  - 内联构造：`new K().m(-1)`（导入 / 本地都）
  - 静态方法：`K.s(-1)`（导入 / 本地都）
  
  修法：类成员的调用点解析改由**类声明 AST 的 own 成员事实**驱动 —— 实例 / 静态分开
  判定，`K.static.s` 沿用静态 / 实例同名时的既有 scope 名（`@nudo:contract` 侧）。
  本地类仍以 `nudo check` 的签名普查面为闸门（未导出的类保持零诊断、不扩面）；导入类
  按定义模块 + 定义文件侧车绑定契约（`K_m` / `K.s` 等同既有侧车键）。
  
  **BREAKING**: `nudo check` 现在会对上述形态**新报** `nudo:constraint-violated`
  （及调用点前置条件违例）⇒ 此前依赖这些调用点静默的 CI 流水线会开始**非零退出**。
  这些调用点本来就是 L1 义务的覆盖空洞：同一份契约在 `c.m(…)` 上执法、在
  `new K().m(…)` 上放行，属于同一义务的两套口径。
  
  **谁不会坏（守卫，全部保持零新诊断）**：继承而来（非 own）的方法；构造器
  `this.m = …` 或同名类字段覆盖的方法；getter / setter / computed 成员名；
  静态 / 实例交叉调用（`K.m` 调实例方法、`new K().s` 调静态方法）；接收者被形参 /
  局部声明遮蔽或被重新赋值；未声明契约的方法。
- b37321b: 新增诊断码 `nudo:module-unreadable`（模块**存在但不可读**）⇒ **新诊断码**属
  增量（additive）⇒ minor。
  
  The engine keeps the module semantics and the declared types of a TypeScript
  source.
  
  - An import cycle made the first call inside the cycle return a wrong value
    and made the same export answer differently depending on the order of the
    calls. Live import bindings are refreshed when a call enters, not only after
    it returns, and the refresh registry no longer drops the bindings of a
    module that is still alive.
  - A dependency that exists but cannot be read escaped the check as an
    uncaught error that killed the whole run. The read failure is classified
    (absent / unreadable) and reported as `nudo:module-unreadable`.
  - The TypeScript type annotations of a source were removed before the
    analysis saw them, so every parameter of a `.ts` file was unconstrained
    and the file was reported as possibly throwing. The declared types are
    kept now, and a parameter declared `a: string` is analyzed as a string.
  - An `export default function f() {}` was looked up under its local name and
    not found, because an ESM default export lives under `default`. The lookup
    falls back to the default slot now.
  - A `module.exports = { f: fn }` export was not reachable by name, so the
    function's return type degraded to `unknown`.
  - The type annotation of a rest parameter (`...rest: string[]`) was read from
    the wrong node and was always lost.
- a069994: **BREAKING**: `nudo check` 的 L2 入口 may-throw（`nudo:entry-may-throw`）fail-closed
  归因改为**按可达性**：转译器拒绝的构造（`unsupported:*`）现在也归因到**经顶层辅助函数 /
  类可达该构造**的入口。
  
  此前只认「构造落在入口**自己的**源码跨度内」⇒ 同一段代码内联在入口里是红的，拆到顶层
  helper 就绿：`export function f(g) { return g().x++; }` 报 error，而
  `export function f(g) { return h(g); } function h(g) { return g().x++; }` 零诊断
  （exit 0）。归因面同时补齐：
  
  - **类**：入口 `C` 用整个类声明跨度；入口 `C.m` 并入构造器与同类字段初始化器
    （实例方法：构造器 + 实例字段；静态方法：静态字段 + 静态块）。
  - **CJS 入口形态**：`exports.f = function …` / `module.exports.f = …` /
    `module.exports = { f: … }`（与入口枚举同一批形态，不新造入口）。
  
  不可达的入口仍**不**背账（同模块的陪葬入口不会凭空多出 may-throw）。
  
  谁会坏：把不支持构造拆进 helper / 类 / CJS 赋值来「绕过」L2 的代码。这些文件本来就因为
  引擎无法分析整个模块而**没有任何入口结论**，此前的绿是假绿。
  怎么迁移：把构造改成可分析形态，或用 `@nudo:throws Error` / `--ignore-throws Error`
  显式放行该入口。
- ed4d259: **BREAKING**: 模块顶层**必然抛**（装载期无条件 `throw`）现在 fail-closed：新增
  error 级 `nudo:module-throw`（check 默认 error、可放行），不再「导出全丢 ⇒
  零诊断 + exit 0」。
  
  此前 `throw new TypeError("boom"); export function f(){ return 1; }` 的求值回落
  `module-throw` ⇒ 导出全丢（签名退化 `f() => unknown`）、L2 无证据、CLI 打 `OK` /
  exit 0 —— 引擎**完全没能分析**的模块被判绿（附录 A#1）。现在报一条**模块级**
  `nudo:module-throw`（定位 = 顶层 `throw`，文案带抛出类型名），`nudo check` 非零
  退出；`--json` / LSP / vite-plugin 走同一条 issue 通道（无 CLI 特判）。
  
  判据**只认句法证据**：顶层语句序列（只穿过裸块）里**无条件**执行的 `throw`。
  为什么不用引擎的「抽象上必抛」：真实包实测（node_modules 的 6 个文件：
  `typescript/lib/_tsserver.js`、`react-dom/cjs/*`、`vitest/dist/chunks/*`）顶层
  **没有** `throw` 语句却回落 `module-throw`（缺失依赖 → 闭合对象 → 方法不可调用
  = 宿主 API 近似；react-dom 的两个 cjs bundle 原生 `require()` 实测成功）⇒ 拿
  引擎结论做门禁 = 假红。条件抛（`if (typeof window === "undefined") throw`）、
  `try/catch` 吸收的抛、引擎近似抛**不报**（现状不变；零 FP 语料库
  `check-real-packages` 的 10 个包 / ~1060 个文件触发 0）。
  
  抑制口径与 L2 同源：`--entry-throws off`（或 `package.json#nudo.check.entryThrows`）
  关闸、`--entry-throws warning` 降档、`--ignore-throws <Kind>` 按抛出类型名放行
  （`Error` 盖整族）。每个模块**一条**诊断，不按入口重复。
  
  谁会坏：模块顶层无条件 `throw`（含 React Server entry stub、`vitest/index.cjs`
  这类「import 即拒绝」的守卫文件）此前判绿，现在 error。这些模块原生**根本无法
  导入**（导出本来就不可用）⇒ 此前是假绿；若装载即抛是有意行为，用
  `--ignore-throws <Kind>` 或 `--entry-throws off` 显式放行。
- f896290: **BREAKING**: `nudo check` 的调用点契约执法补上**非标量字面量实参**：函数 / 箭头 /
  类表达式、`new Date(0)` / `new Map()` / `new Set()`、正则字面量、`Symbol(...)`、
  `NaN` / `Infinity` / `-Infinity`、模板字面量、`void 0` 不再对形参契约零义务。
  
  此前这些实参在**函数体内**的调用点被整条跳过（`parseCallArgs` 落兜底
  `absUnknown()` ⇒ `hasInfo=false`），同一个实参在顶层调用却报违例 ⇒ 同一义务两套
  裁决。例：
  
  - `/** @nudo:contract x positive */ function u(x){…}` + `u(() => 1)` ⇒ 0 条（假绿）
  - `u(new Date(0))` / `u(/re/)` / `u(new Map())` 对 `number()` / `string()` ⇒ 0 条
  - `u(NaN)` 对 `number().gt(0)` / `u(Infinity)` 对 `number().lt(10)` ⇒ 0 条
  
  另外 `brand` 包装（`new Date(0)` / 正则 / boxed prim）在 `typeof` 通道不拆壳 ⇒
  即便实参 Abs 到了分类器（顶层执行态回退），裸 prim 契约仍零义务；而同一 `typeof`
  判据在 union 面会拆 brand。现在两条通道同口径，`shape` 通道也拆 brand（`new
  Date(0)` 对空 shape = 任意对象不再误报「object shape」，对带必填字段的 shape 报
  missing field）。
  
  **只报确定事实**（宁漏勿错）：函数/箭头/类恒为 function，正则 / 内建 `new` 恒为
  对象，模板恒为 string，`Symbol()` 恒为 symbol，未遮蔽的 `NaN` / `Infinity` 恒为
  number 字面量；`NaN` 仍是 `number`（裸 `number()` 放行），`Infinity > 0` 放行。
  未知形态（任意用户构造器的 `new`——`new` 可能返回原语、动态模板、被遮蔽的内建名、
  无法求值的表达式）仍落 unknown ⇒ 不猜。
  
  谁可能坏：此前依赖「函数体里的非标量字面量实参静默」的 CI 流水线会开始非零退出。
  这些调用点本来就是 L1 义务的覆盖空洞（同一份契约在顶层调用上已执法）。
- ebe909e: `@nudojs/core` 新增公开可选项 `TranspileOptions.disableAsyncGen`（async 生成器路径的**安全网**开关）、
  `@nudojs/service` 新增公开导出 `analyzeFileWithEvalFailures` / `analyzeFileAsyncWithEvalFailures` /
  `FileEvalFailure` ⇒ 均为纯**增量** ⇒ minor。
  
  `nudojs` 的**闸门口径翻转**（模块级求值失败 ⇒ 不再静默放绿）按 **minor** 发布：
  `nudo check` 以 **error 级 `nudo:internal`** 报出并以**非零码**退出，`nudo health` 的
  `Result` 不再报 `OK`。**这是闸门口径的翻转**（详见下方「BREAKING」）。
  
  > **bump 级别说明**：本项目**尚无外部用户**，本批 1.x 包的破坏性变更统一以 **minor**
  > 发布并保留 `**BREAKING**:` 标注（谁会坏 + 怎么迁移照旧写全）⇒ 不占用 major 跳版，
  > 也不触发发布侧 `gate-major` 的人工确认闸门。一旦有外部用户依赖这些包面，
  > 即刻回到 `docs/versioning.md` 的「1.x + API/schema break ⇒ major」政策。
  
  fix: review 报告 34 条缺陷收口（闸门假红/假绿 · 契约面宽松 · 机器面谎报 · 文档与 changeset 漂移）
  
  本轮把一份 34 条缺陷的 review 报告逐条落地：每条都先在当前代码上**复现**（或判定为
  非缺陷），再修，并**逐条用回滚法自证「修前红 / 修后绿」**。新增 **39 个回归测试文件**。
  
  ---
  
  **BREAKING**: `nudo check` / `nudo health` 现在对**引擎内部回落**（模块求值失败 ⇒ 该文件
  的导出全部丢失）**fail-closed**。此前这类文件**零诊断 + exit 0** ⇒ CI 闸门**假绿**
  （合法代码与违约代码都判绿）。现在：命中内部回落 ⇒ 报 **error 级 `nudo:internal`**
  （消息含文件路径与原因）⇒ `nudo check` **非零退出**；`nudo health` 报
  `Result: FAIL (engine internal fallback found)` 并非零退出。
  
  谁会坏：依赖「坏文件也能过闸」的 CI 流水线（此前引擎自己挂了就当无事发生）。这些文件
  本来就是引擎缺陷的暴露面 —— 现在会**显式**报出来。
  
  怎么迁移：修掉被报出的文件（消息里给了路径与原因）。注意**口径边界**：`unsupported:*`
  （能力边界）与 `nudo:opaque-result`（推断精度）**不**触发该失败路径；只有**引擎内部回落**
  （`internal`）才 fail-closed。
  
  ---
  
  ### 高危（闸门级 · 5 条）
  
  - **`await` 的位置表与转译侧脱节 ⇒ `yield` 落进嵌套箭头 ⇒ 整模块编译失败 ⇒ L2 闸门假绿**
    （`core/algebra/exec/transpile/async-plan.ts` · `core/algebra/exec/run.ts`）：async 体的
    真挂起靠**宿主生成器**（`function*(){…}` + `await` 发射 `yield`）实现 ⇒ `yield` 必须落在
    生成器**体内联**位置；而转译侧把若干操作数包进**宿主 thunk** —— `yield` 落在里面是
    **SyntaxError** ⇒ `new Function` 编译失败 ⇒ **整个模块**的导出全部丢失 ⇒ 闸门看不到任何
    入口 ⇒ **零诊断 + exit 0** ⇒ **CI 闸门假绿**。位置表此前只把「分支臂 / 循环体 / 短路右臂 /
    三元两臂」判为 thunk，漏了：**成员调用的实参**（`o.m(await 1)`）、**成员赋值的接收者/计算键/
    右值**（`o.x = await 1`）、**成员自增的计算键**（`o[await k]++`）、**逻辑赋值的右值**
    （`x ||= await 1`）、**循环判别式与步进式**、**switch 的 case 测试**、**早退守卫之后的后续
    语句**（`if (!c) return null; … await …`）。实测：`export async function load(id){ if(!id)
    return null; const res = await fetch("/x/"+id); return res.json(); }` 修前 ⇒ `nudo check`
    **OK / exit 0 / 签名全 unknown**；修后 ⇒ **error 级 `nudo:entry-may-throw`**（与 main 同结论）。
    修法（两处，缺一不可）：① 位置表补齐（上列位置判 thunk ⇒ 该 async 体回落 `$async` 同步
    路径，产物是**合法 JS**）；② **安全网**：生成器模式编译失败时**关闭 `asyncGen` 重试一次**
    ⇒ 纵有未来新增的脱节位置，模块也**编译得出来** ⇒ 导出可见 ⇒ 闸门照常判定
    （**宁可少精确，不可整模块消失**）。
  
  - **模块级求值失败 ⇒ 闸门假绿**（`service/src/analyzer-orchestrate.ts` ·
    `nudojs/src/commands/{check,check-report,health}.ts`）：见上方 **BREAKING** 段。
    修法：按**文件**收集 `internal` 回落（进程级计数无法定位到文件）⇒ 命中即产出
    **error 级 `nudo:internal`**（复用已注册码 `DIAG.internal`，未新增第二套码表）⇒
    `ok:false` ⇒ 非零退出；分析失败的降级产物**不回写磁盘缓存**（回写 ⇒ 下次命中缓存跳过求值
    ⇒ 静默转绿）。
  
  - **早返回的关系补集默认「x 不是 NaN」⇒ 契约被证成 ⇒ 假绿**
    （`core/algebra/exec/transpile/stmt/{fn-body,statement}.ts`）：`¬(x <= k)` 还含 `x` 为
    **NaN** 的情形（NaN 与任何比较皆假）⇒ 后续路径只该断定 `x > k ∨ x is NaN`；此前直接断言
    `x > k`（排除了 NaN）⇒ `if (x < 0) return 0; return x;` + `return nonNeg` 判**成立**
    （零诊断），而原生 `x=NaN` 时返回 NaN ⇒ **真违规被放过**。且与**三元**写法
    （`x < 0 ? 0 : x`）结论**不一致**（三元判 `unproven-return`）。修法：撤销后续路径的否定界
    窄化 ⇒ 两条路径同口径。
  
  - **Bug 370 把「确定违规」降为 warning**（`core/algebra/postcondition.ts`）：证据面判据
    从「`ret.pred` 有事实」改成「含**界原子**」⇒ `typeof` 级证据（`@nudo:contract x num` 的
    **声明域参数**）被判成「无证据」⇒ 返回义务降级成 `nudo:unproven-return`（**warning**，且
    warning **不改变 exit code** ⇒ 门禁空转）。`if (x === -1 || x === -2) return x;` + `return
    positive` 是**确定违规**（x=0 即违约），此前只出 warning。修法：判据回到「`ret.pred` 有
    事实」⇒ 声明域参数 ⇒ **error 级 `nudo:constraint-violated`**。
  
  - **契约合取的结构型义务被静默丢掉 ⇒ 假绿**（`core/algebra/interface.ts`）：合取遇任一侧
    结构型就直接返回前侧 ⇒ 源码 shape`{id}` ∧ 侧车 shape`{id,name}` 的 **`name` 义务整条蒸发**
    ⇒ 契约面比声明面**宽松** ⇒ 违约代码被放过。修法：改为**字段级合并**（两侧都有的字段递归
    合取、单侧字段保留、`optional` 取交集）；合不了的形态组合按既有口径**不**判 conflict
    （能力边界 ≠ 语义不可满足）但**显式留痕**（新增 `EffectiveInterface.undecidable` ⇒ check 面
    发 **warning** 级 `nudo:interface-conflict`，**不静默宽松**）。
  
  ### 闸门可信度（假红 / 假绿 · 14 条）
  
  - **展开实参被计为 1 个 ⇒ `nudo:arg-count` 假红**（`core/algebra/scan/literal-args.ts`）：
    `impl(...args)` 被计成 1 个实参 ⇒ 报「expects 2 argument(s), got 1」；数组字面量展开的**空洞**
    （`three(...[1,,3])`，原生是 3 个实参）被跳过；幻影槽位破坏 rest 聚合（`few(1, ...more)`
    对 `array(number()).max(1)` 报长度违规）。修法：个数不可判时**让位**元数检查；空洞按
    `undefined` 计入；rest / length 边界在展开处**停止**。
  - **裸名 callee 解析不看作用域 ⇒ 无契约也触发 arity 假红**（`core/algebra/scan-call-graph.ts`）：
    外层函数的**形参 / 局部 const / 嵌套函数 / for-of 绑定 / 解构绑定**同名时，把顶层声明当被调
    方 ⇒ 报「log expects 2 argument(s), got 1」+ 假 may-throw。修法：callee 解析引入**作用域链**。
  - **`memberToFn` 按变量名做键 ⇒ 同名局部/参数互相串味**（`core/algebra/scan-call-graph.ts`）：
    别名与成员绑定改为**按作用域分桶**，重新赋值时失效。
  - **TS `x?: T` 与 JSDoc `[x]` 被当成必需参数 ⇒ arity 假红**（`core/algebra/param-surface.ts`）：
    `h()` 对 `/** @param {number} [x] */ function h(x)` 报「expects 1 argument(s), got 0」。
  - **`or` 契约的「不可判定」成员被当成失败**（`core/algebra/scan/literal-shapes.ts`）：
    `union(number().gt(0), lit("a"))` 对**非字面量 number** 实参误报。修法：三值聚合 ——
    **全部**成员确定假才报；不可判定且域容纳该形态 ⇒ 整条 union 保持未决。
  - **显式 `undefined` 被当成值**（`core/algebra/scan/literal-args.ts`）：`d1(undefined)` 对带默认值
    的形参报约束错误。修法：显式 `undefined` ⇒ 走**默认值**。
  - **默认值填充只在零参时发生 ⇒ 假绿**（`core/algebra/scan-literal-calls.ts`）：
    `e4(1)` 缺失的尾部位不补（运行时 x = -5）⇒ 静默。修法：补齐**所有缺失的尾部位置**。
  - **switch 分组 case 标签的 `hit` 收窄不安全**（`core/algebra/exec/transpile/stmt-predicates.ts`）：
    `const x = null; switch (x) { case null: case "ab": return x.length; }` 原生抛 TypeError，
    引擎按源码推导读 `"ab".length` ⇒ **L2 may-throw 消失**。`case 0:` 还会把 `-0` 重绑成 `+0`
    （原生 `1 / -0` = `-Infinity`，引擎算成 `Infinity` = **自信的错值**）。修法：只有**同体全部
    标签都是原始字面量**才产命中事实；`0` 按**交集细化** `{0, -0}`。
  - **`lit(NaN)` 契约被判自相矛盾 ⇒ 假红**（`core/algebra/interface.ts`）：字面量值比较用
    `!==` ⇒ `NaN !== NaN` ⇒ 同一个 `lit(NaN)` 自比被判成「两个不同字面量」⇒
    `nudo:interface-conflict`。修法：改用既有 helper `termEquals`（`===` + NaN 特例）。
  - **import 别名撞 ambient builder 声明 ⇒ 整个 sidecar 装载失败**
    （`core/algebra/refine.ts`）：`import { number as string } from "@nudojs/core"` 与包装器的
    `const { number, string, … } = __nudoInjects` 同处一个外层作用域 ⇒ SyntaxError ⇒ 侧车整体
    装载失败 ⇒ **契约全丢**。修法：显式 import 的本地名从 ambient builder 名单里排除。
  - **`autoBind:false` 下不可读的 ambient sidecar 仍被报成 error ⇒ 假红**
    （`core/algebra/load-deps-fp.ts` · `core/algebra/check.ts`）：**指纹计算**的推测性读取
    走的是**分析读**通道 ⇒ EACCES 被收口成 error；而那份侧车在 `autoBind:false` 下**根本不会被
    绑定**。修法：推测性读走**未经降级闸**的通道（读失败只让指纹标 `readError`）+ 按 ambient
    绑定资格 gate。
  - **缓存的 sidecar 诊断丢失依赖归属**（`core/algebra/refine.ts`）：root→dep 递归求值共享同一
    diags 数组 ⇒ 依赖侧车的诊断一律记到 **root** 名下。修法：诊断带**来源文件**并纳入去重键。
  - **`lit(1n)` 的大字面量被提前过滤 ⇒ 假绿**（`core/algebra/contract-face.ts`）：bigint 过滤
    发生在 `literalMeetsConstraint` **之前** ⇒ `lit(1n)` 契约下返回 `2n` 的被调函数被判**满足**
    ⇒ 违约被放过。修法：bigint 参与比较（`1n !== 1`，与 number 不混同）。
  
  ### 机器面 / 契约面 / 工具链（8 条）
  
  - **`@nudo:skip` 签名分支输出旧机器面**（`core/algebra/check.ts`）：JSON `display` 带
    `#exact` 而终端显示 `number` ⇒ 机器消费方拿到的是**人类面之外的文本**。修法：与其它路径
    同款（`formatSigCached`）。
  - **内部临时名遮蔽用户标识符**（`core/algebra/exec/transpile/{member-path,expr/assignment,
    expr/call,expr/optional-chain,expr/short-circuit}.ts` · `helpers.ts`）：引擎写死的
    `__nudoMp*` / `__nudoDefR` / `__nudoReArgs` / `__v` 会**遮蔽**用户源码里的同名绑定 ⇒ 自信错值
    或 TDZ **ReferenceError**（⇒ 闸门**假红**）；模块级同名还会撞出重复声明 SyntaxError ⇒
    **整模块 fail-closed** ⇒ 闸门**假绿**。修法：改用既有 `internalTmpName` /
    `internalTmpNameSet`（**无碰撞时基名原样返回 ⇒ 产物逐字不变**）。
  - **CJS 对象字面量导出的普查键必须是成员键**（`core/algebra/export-slot.ts`）：
    `module.exports = { greet: function inner(x){…} }` 的侧车契约**整个不绑定**（只剩
    `unproven-return` 警告、签名退成 `unknown` ⇒ **假绿**），且内层 id 与成员键碰撞时映射串。
    修法：导出槽映射**只用成员键**。
  - **`leq` 的 fn arity 只比较必需参数个数**（`core/algebra/leq.ts`）：`(a = 1, b) => b.toFixed()`
    被接受为单参目标（原生 `g(1)` 抛 TypeError）⇒ 判定比原生松 ⇒ 假绿。修法：按**最后一个必需
    参数的位置**比较。
  - **生成的守卫对 `new Proxy(...)` 抛错**（`core/algebra/denote.ts`）：`x instanceof Proxy` 在
    原生**抛 TypeError**（Proxy 没有 prototype）⇒ 守卫产物一跑就炸。修法：对**无可用 prototype**
    的构造器跳过身份子句。
  - **超参 warning 忽略可选/默认槽位**（`core/algebra/diagnostics.ts`）：`f(a, b = 1)` 被 `f(1, 2)`
    调用时误报「takes 1 argument(s) but 2 were passed」。修法：上界按**非 rest 形参总数**。
  - **多行 `@nudo:case … !! throws` 声明丢失**（`core/algebra/directive-scan.ts`）：case 参数跨行
    时后缀正则匹配不到 ⇒ 申报的 throws 丢失 ⇒ `nudo:entry-may-throw` **假红**。修法：先在完整
    注释里找平衡的 case 参数终点再识别后缀。
  - **`export default C` 的类入口被漏**（`core/algebra/scan-top-functions.ts`）：Babel 的
    `Identifier` 字段是 **`name`**（代码读的是 `d.id?.name` ⇒ `undefined`）⇒ 类入口不在入口表里
    ⇒ 构造器入口闸门看不到它 ⇒ **假绿**。
  
  ### async 运行时（2 条）
  
  - **callee 有 2 个及以上 await 时 caller 提前恢复**（`core/algebra/exec/runtime/async.ts`）：
    队列为 `[callee-resume, caller-resume]` ⇒ callee 的**第二次**续体排在 caller 之后 ⇒ caller
    读到**占位符**。实测 `async function g(){ log.push(1); await null; log.push(2); await null;
    log.push(3) }` 原生 `"1,2,3"` / 修前 `"1,2"` / 修后 `"1,2,3"`；`return await h()` 原生 `7` /
    修前 `unknown` / 修后 `7`。修法：live promise 维护 **pending 态 + waiter 列表**，await 的
    恢复排在 settle **之后**。
  - **`Promise.all` 取调用期快照**（`core/algebra/builtins/promise.ts`）：元素尚未 settle 时取到
    占位符 ⇒ 兑现值被永久冻住；元素**拒绝**通道丢失 ⇒ 拒绝臂成死代码（**假绿**）。修法：组合子
    自身 pending，元素 settle 后重算聚合；任一元素确定拒绝 ⇒ 组合子短路拒绝。
  
  ### 约束构造器（1 条）
  
  - **`.int()` 暴露给非 number builder ⇒ 同一约束两个裁决**（`core/algebra/constraint.ts`）：
    `literalMeetsConstraint("abc", string().int())`（域面）接受 `"abc"`，而 Abs/投影面却带整数
    谓词。修法：非 number builder 上 `.int()` **抛错**（与 `shift()` 同口径）。同批收口：
    `fn()` 缺字段表守卫、`boolean().gt(1)` / `string().length(-3)` 等**恒假**契约（假红）、
    `array(1,2)` 静默丢元素约束（假绿）。
  
  ### 文档 · changeset · 诊断注册表（4 条）
  
  - **自称破坏性的 vite-plugin changeset 声明为 patch**（`.changeset/fix-vite-plugin-s{1,3,4}.md`
    等 32 个）：按 `docs/versioning.md` 逐个复核并**校正 bump 级别**（pre-1.0 的破坏性 ⇒ minor；
    1.x+ 的 JSON 形状变更 / 默认严重级变更本应 ⇒ major，但**本项目尚无外部用户** ⇒ 本批
    统一以 **minor** 发布，见上方「bump 级别说明」），并补 `**BREAKING**:` 与迁移说明。
  - **设计文档引用了被 gitignore 的产物**（`docs/design/generator-laziness.md` ·
    `docs/design/architecture-debt.md`）：`tmp/…` 路径（读者不可达）、`bun` 命令、过时行号、
    `$gen` 发射点数目（3 ⇒ 实为 4）。修法：删交接笔记、引用**符号名**、指向仓内回归钉。
  - **中文 API 文档漂移**（`packages/website/i18n/.../api/{agent,cli-reference,lsp,harvester,
    service}.md`）：手写页与 EN 现状不一致（`--json` 的形态、`force?: boolean`、旧契约…）⇒
    逐页同步；同时**收紧**文档覆盖闸门（`docs-coverage.test.ts`）让手写 api 页也进闸门。
  - **诊断码绕过注册表**（`packages/core/src/algebra/diag-codes.ts` ·
    `packages/nudojs/src/commands/migrate.ts`）：`nudo:migrate-strip-failed` 此前直写字面量 ⇒
    进 `DIAG` 注册表并由 CLI 引用常量。
  
  ### 附带（不改变对外行为）
  
  - `nudo init` 的祖先配置继承口径与加载器对齐（本包已有 `nudo` 键 ⇒ 祖先**不可继承** ⇒ 不再用
    祖先配置当拒绝理由，消除「拒绝 + 不可修复」的死锁）。
  - `contract --help` 的 `--json` 描述、`contract --from-dts` 的拒绝提示（同时给出 `--force` 与
    `NUDO_DRAFT_FORCE=1`；**人工改过的草稿永不被覆盖**这条口径不变）。
  - `nudo:migrate-strip-failed` 进注册表；`interface` 缓存面新增 `undecidable` 透传。
  - 6 条**被放松/空转**的既有测试恢复为**强断言**（`check-regex-capture-narrow-136` ·
    `eval-loop-return-join` · `eval-bug-499` · `core-bug-1064` · `loop-pack-shadow-soundness` ·
    `core-bug-1079`）—— 此前它们在 main 上也通过，钉不住任何回归。
- f896290: **BREAKING**: `nudo check` 的 L2 入口 may-throw（`nudo:entry-may-throw`）fail-closed
  归因补上**模块装载期**（module-init）：转译器拒绝的构造（`unsupported:*`）落在
  顶层语句体 / 顶层初始化表达式 / 类定义期执行面时，现在归因到**每个**入口。
  
  此前归因只认「入口自身跨度 ∪ 入口可达的顶层绑定」⇒ 装载期构造不属于任何入口的
  执行路径 ⇒ 无人背账 ⇒ L2 静默转绿：
  `const g = () => ({x:1}); g().x++; export function safe() { return 1; }`
  零诊断（exit 0，尽管模块整体未被分析）。装载期代码先于**任何**入口调用执行，
  转译失败 ⇒ 每个入口的 total 性都不可判定。
  
  计入装载期（归因到每个入口）：顶层语句体、顶层 `const x = <表达式>` 初始化器、
  任何顶层类的 `static {}` 块 / 静态字段初始化器 / **计算键** / `extends` 表达式
  （类定义期就执行，与类是否被引用无关）。不计入（仍按 Bug 1153 的可达性归因）：
  函数体与参数默认值（调用时跑）、实例字段初始化器 / 构造器 / 方法体（`new` / 调用
  时跑）⇒ 不可达的 helper / 类成员里的构造仍不归因（不做过度的「陪葬入口」断言）。
  构造没有 `loc` 时仍按「无证据」处理。
  
  **TS-only 声明语句例外（Bug 895）**：`namespace` / `import x = require()` 等类型层 /
  声明层语法的转译拒绝（`unsupported:statement:TS*`）**不**做装载期归因——`.ts`
  源码必须保持零诊断；`namespace` 体里「程序自己的抛」与 module-throw 同族（门禁面
  已静默）。enum / interface / type alias / `declare` 形态 / `as const` / `satisfies` /
  抽象类本来就转译通过（实测）。
  
  谁会坏：把不支持构造放在模块顶层（含未被引用的类的静态面）来「绕过」L2 的代码。
  这些文件本来就因为引擎无法分析整个模块而**没有任何入口结论**，此前的绿是假绿。
  怎么迁移：把构造改成可分析形态，或用 `@nudo:throws Error` / `--ignore-throws Error`
  显式放行该入口。

### Patch Changes

- 02aa122: fix(core,service): `-0` 保真渲染的**同根因漏点**一并补齐（族 20 · Bug 1065 收口）
  
  Bug 1065 的根因是「用 `String(v)` 渲染数值」⇒ `String(-0) === "0"` ⇒ 负号被抹掉。
  主修只覆盖了 `litToString` / `lengthBound` 两处；收口时按**同一根因**把其余
  漏点一并补齐（**诊断陈述的契约 ≠ 用户写的契约**是同一个错）：
  
  - **core（`packages/core/src/algebra/interface.ts` · `predToChain`）**：其余三处
    常数界渲染 —— `.min(n)` / `.max(n)`（`length` 上的 `ge` / `le` 界）与
    `.<op>(n)`（变量上的常数界）—— 改走保真口径 `litToString` ⇒ `.min(-0)` /
    `.max(-0)` 不再被抹成 `.min(0)` / `.max(0)`；`.length(n)` 的常数界渲染同款。
  - **service（`packages/service/src/emit/standard-schema.ts` · `describeValue`）**：
    `typeof value === "number"` 的渲染改用 `Object.is(value, -0) ? "-0" : String(value)`
    ⇒ 该文件**此前存在两套 `-0` 口径**（另一处已保真、这一处没有）⇒ 同款收敛。
  
  诊断文本、侧车 DSL 回写与 schema 产物现在**全部**走同一套保真口径
  ⇒ `-0` 在所有面上渲染一致，不再出现「一处保真、一处抹零」。
- 6ec8afc: Accessors now see `arguments`, and a string method whose pattern is a free
  identifier no longer breaks the module.
  
  - A getter or setter is an ordinary function, so `arguments` exists in it
    (length 0 for a getter, 1 for a setter). The accessor body was emitted
    without the `arguments` slot, so reading `arguments` inside an accessor
    threw a `ReferenceError` instead of returning `0`. Accessors now carry the
    slot like every other function body.
  - `String.prototype.match` / `replace` / `replaceAll` emitted a state
    write-back that assigned to the pattern argument, whatever it was. With
    `eval` or `arguments` as the pattern the generated module was not valid
    strict-mode JavaScript, so the whole module failed to load; with
    `undefined` it threw a `TypeError` out of nowhere. The regular expression
    state is now updated in place, so no assignment is generated at all, and
    a pattern that is not a regular expression is converted with the
    `RegExpCreate` / `ToString` rules instead of being reported as throwing.
- 7fea13a: Accessors are now projected by what they actually return, repeated keys in
  an object literal follow the last definition, and an early return narrows
  the path that follows it.
  
  - An accessor does not live in a shape slot: the transpiler writes a
    placeholder `undefined` slot to keep the key present and keeps the real
    getter in a side table. The read path consults the side table, so `o.ab`
    reads correctly, but the projection paths read the placeholder slot, so
    every object literal with a getter was projected as
    `{ ab: undefined }` — a confident wrong value, narrower than the truth
    and self-contradictory. The projection paths (shape formatting, guard
    derivation, constraint projection, contract proof) and the `.d.ts`
    generator now take the read domain of the getter: the getter is
    evaluated with the object as receiver, a getter that throws projects to
    `unknown`, and a data property keeps its slot value.
  - A key that appears twice in an object literal kept the *first* accessor
    even when a data property came later, so `{ get x() {}, x: 2 }` was read
    through the getter and writing `o.x = 9` was reported as a definite
    `TypeError`. The last definition now wins, including its kind: a data
    property after an accessor replaces it, and an accessor after a data
    property replaces it too.
  - The facts of an early return did not reach the path that follows it, so
    `if (x <= 0) { return 1; } return x;` violated a contract of
    `number().gt(0)` while the equivalent `if (x > 0) { return x; } else {
    return 1; }` passed. The path after an early return now knows the
    negation of the guard. The fact reaches the code after the early return
    whatever block the early return is written in — a bare block, a `try`
    block, a `catch` block or a `finally` block.
- bb8e201: fix(core): 族 60 · core 代数层 5 条精度债——rest 形参元数信息 + 复合关系守卫（片 W10）
  
  族 60 的 5 条 core 代数层精度债，本片（core · `algebra/**`）落**两条新修法**，
  另两条**已在 HEAD 修好**（本片补钉锁住，**不改源码**），第 5 条**只报告**
  （正解必然新增公共导出 ⇒ 触及公共 API 冻结面 ⇒ 本片不擅自新增）。
  
  **1) S6-1008 · rest 形参的元数信息在 core 层可读**（新修）
  
  `packages/core/src/algebra/param-surface.ts`：`FormalParam` 的 rest 变体此前
  只有 `kind: "rest"` + `optional: true` ⇒ **元数信息缺失** ⇒ 「真正变长」只能由
  每个消费方各自按名字后缀（`...x` / `x?`）重猜一遍。现在 rest 形参带
  `arity: { min, variadic: true }`：`min` = **必选元数**（rest 之前**必选**形参的
  个数；默认形参 / 带默认值的解构形参可省略 ⇒ 不计；TS 的 `this` 接收者标注不是
  形参 ⇒ 不计）、`variadic` = **变长**（rest 吸收 0..n 个实参 ⇒ 元数无上界）。
  
  **2) 复合测试接关系守卫**（新修）
  
  `packages/core/src/algebra/arithmetic/cmp.ts`（新增 `matchRelIdentLitComposite`）
  + `exec/transpile/stmt-predicates.ts` + `exec/transpile/stmt/fn-body.ts`：
  关系守卫此前只认**单一**关系式（`x > 0`）⇒ 复合测试（`x > 0 && x < 10`）**不接**
  任何守卫 ⇒ 事实臂里的裸 `return x` 丢守卫界 ⇒ `@nudo:contract return
  number().gt(0)` 判「证不出」（**与语义等价的单关系写法结论相反** ⇒ L1 门禁口径
  分裂）。
  
  现在合取（`&&`）的**每一个**同变量合取项界都接进事实臂（`x > 0 && x < 10` ⇒ 事实臂
  同时持有 `x > 0` 与 `x < 10`）：合取为真 ⇒ 每一合取项为真 ⇒ 事实臂可靠。
  
  **sound 护栏（关键）**：`¬(A ∧ B)` = `¬A ∨ ¬B` —— **不是**单一关系 ⇒ 复合守卫
  **只**用于事实臂；**补集方向**（后续路径 / else 臂）在 `narrowRelComplementArmThunk`
  处**整体跳过**（守卫带 `composite: true` 标记）⇒ 不会在「测试为假」的路径上断言
  `¬A`（**假绿**）。析取（`||`）**不**接（合取才蕴含）。只接**一个**界会在契约朝
  **另一**方向时把「证不出」变成「证反了」（假红）⇒ 同名多界**一并**接上。
  
  **已在 HEAD 修好、本片只补钉锁住（不改源码）**：
  
  - **族 21 遗留 · `buildArgsFromAssume` 写死 `x > 0`**：族 08（Bug 976）已改成
    「用户声明的界落进形参自己的 pred」——无界时**不写界**（不替用户发明更强的默认
    界）。本片补钉锁住两条口径（用户界落位 + 无界不写）。
  - **S11-534 · core 字面量渲染 bigint 不可分**：族 06（Bug 361）/ 族 20（Bug 1065）
    已让 `lit(10n)` 与 `lit(10)` **可分**（bigint 保 `n` 后缀），且 `-0` 保符号。
    本片补钉锁住「数字字面量渲染**逐字不变**」的负控。
  
  **只报告不擅自改（第 5 条）**：`absShapeForTsTypeText`（TS 声明类型文本 → Abs
  形状）在 core 内部可用，但**未**进公共面 ⇒ service 的 dts 产物面拿不到它。正解
  必然**新增公共导出** ⇒ 触及公共 API 冻结面 ⇒ 本片**不**擅自新增，**留给主 agent
  拍板**（可行替代：service 侧复用 core 的既有公共导出；或把工具挪到 service 侧并
  删 core 重复实现——后者超出本片范围）。
  
  **口径**：公共 API 冻结面**零变更**（core 四张表无新增导出；`FormalParam` 只加
  **可选字段** `arity?`，既有导出签名不动）；本片**未**动 service / env / lsp /
  nudojs / harvester。
- 5c750f2: Arrays, iterators and the prototype methods now behave like the
  language.
  
  - `Array.from` reads an array-like whose `length` or whose indices are
    accessors. The getters are now called; before, the result was an
    empty array and a borrowed call saw zeroes.
  - `Array.from` and `TypedArray.from` pass their third argument
    (`thisArg`) to the callback, so the callback sees the right `this`.
  - `Object.prototype.toLocaleString` delegates to `this.toString()`.
    A user-defined `toString` is now honoured, and a `null`-prototype
    receiver throws the `TypeError` the language throws.
  - `Array.prototype.join` / `toString` / `toLocaleString` report the
    `TypeError` they throw when the receiver is `null` or `undefined`.
  - The `@@iterator` method of an iterator object returns the iterator
    itself. `it[Symbol.iterator]() === it` is now `true` for the
    iterators of an array, a string, a `Set` and a `Map`; the `Set` and
    `Map` ones used to throw.
- e3b8791: Promises and generators now report what the original reports.
  
  - Awaiting a promise with two arms dropped the rejected arm, so the
    `catch` branch was unreachable and the domain of the enclosing function
    was wrong. The rejected arm is recorded now: a `try`/`catch` inside the
    function can absorb it, and what is not absorbed becomes the rejected
    arm of the promise instead of escaping to the caller.
  - Awaiting a thenable did not adopt it: the thenable object itself was
    returned. A thenable with a callable `then` is adopted now and the
    settled value is used. A value whose adoption cannot be decided is
    returned unchanged.
  - `yield*` did not forward the `return` of the delegating generator to the
    iterator it delegates to, so the cleanup of the delegated iterator was
    lost. The `return` is forwarded now, and the outcome of the delegation
    decides the outcome of the outer generator.
  - A generator object was modelled as a plain object with its own
    enumerable properties, so `Object.keys(g)` listed six keys, `g[0]`
    returned the first yielded value and `"0" in g` was `true`. The
    properties of a generator are internal now: they are not enumerable and
    not own properties, while the protocol methods are still reachable.
  - The same applies to the shape of a generator: the protocol methods are
    no longer published in the type of a generator, in its constraint, or
    in the guard that is generated for it.
- 8a5bf7e: `await` now suspends the async body instead of running it to completion at
  the call site.
  
  - An `async` function used to be evaluated as a straight-line block: the
    whole body — including everything *after* an `await` — ran before the
    call returned, so its side effects were already visible to the caller.
    `async function f() { await 0; n = 5; } f();` left `n` at `5`; natively
    it is still `0`, because the continuation after an `await` runs in a
    microtask, after the current synchronous run has finished. The same
    applied to counters, log ordering across `async` calls, and a pending
    promise, which the engine walked straight through.
  - An async body that contains an `await` is now compiled to a real
    generator, and `await x` suspends it at that point. The continuation is
    queued on the same microtask queue the promise reactions already use, so
    the order of work across a promise chain is preserved. `await` in an
    expression position — `const x = await f()`, `return await g()`,
    `h(await x)`, `x + await y`, `const { a } = await f()` — suspends the
    same way.
  - The value of the returned promise is still the value the body reaches:
    the continuation fills the promise's inner value in place, so
    `promise<7>` is reported for `async function f() { return await g(); }`
    where `g` returns `7`.
  - A `for await` loop is treated as one suspension point for the whole
    loop, rather than one per iteration. That keeps it consistent with how
    the engine already models `for await`; natively each iteration awaits
    separately.
  - An async body whose `await` sits inside a branch arm, a loop body, a
    `switch` arm, or the right-hand side of `&&` / `||` / `??` keeps its
    previous behaviour: those positions are compiled to plain callbacks,
    where a suspension point cannot be expressed. The body as a whole is
    left unchanged rather than half-suspended.
- 8542f44: fix(core): bigint 字面量契约带 `prim: "bigint"`（族 48 · Bug 1046 core 面）
  
  **病灶**：`litC(v)` 只给 number / string / boolean 标 `prim`，**bigint 字面量不带
  prim** ⇒ `constraintOnTermAbs` 落到「有界但无 prim ⇒ 按 number 处理」的兜底 ⇒
  契约 Abs 的 **shape 说 number、pred 说 bigint**（`x = 1n`）⇒ 各面互相矛盾：
  
  - **guard 面**：渲染成 `(typeof data === "number") && (data === 1n)` ⇒ 契约申报的
    **唯一合法值 `1n` 被守卫拒收**（**假红**：`guard(1n) === false`）；
  - **dts 面**：bigint 契约的返回类型被写成 `number`；
  - **union 成员面**更糟：`samePrimLiteralUnionAbs` 按 `typeof v` 归类，bigint 落到
    兜底分支 ⇒ `union(lit(1n))` 的 shape 说 **boolean** ⇒ 守卫恒假。
  
  **修法**（`packages/core/src/algebra/constraint.ts` 的 `litC`）：补 bigint 分支 ⇒
  `prim: "bigint"`，与 number / string / boolean 字面量契约**同款口径**
  （`constraint-builders.test.ts` 钉的 `typeof x = "number" ∧ x = 42` 就是这条口径）。
  
  **跨面效果**：
  
  - guard 面 ⇒ `(typeof data === "bigint") && (data === 1n)` ⇒ `guard(1n) === true`
    （假红消除）；union 成员同样落到 prim bigint（不再说 boolean）。
  - dts 面 ⇒ bigint 契约的返回类型写成 `bigint`（此前是错的 `number`）。
  - zod / standard 面**不变**：bigint prim 无解码器 ⇒ 仍走「eq 主导」投影 ⇒ 节点仍是
    `{k:"lit", value:1n}`（与 service 侧 Bug 1046 的 zod 面修复同口径）。
  - **门禁的接受集不变**：`lit(1n)` 仍只接受 `1n`。但契约谓词现在与其它 prim 同款
    带 typeof 义务（`typeof x = "bigint" ∧ x = 1n`）⇒ 实参**类型**不符时，除 literal
    义务（`x = 1n`）外还会多报一条**类型**义务（`typeof x = "bigint"`）——与
    `lit(1)` / `lit("a")` / `lit(true)` 契约的既有行为同款（此前只有 bigint 字面量
    契约缺这条类型义务）。
- f11510a: Reassigning a `const` binding declared inside a block scope now throws
  `TypeError` again, in every block scope.
  
  - The `constNames` set that decides whether an assignment target is immutable
    was only computed for function bodies and plain blocks. `try` / `catch` /
    `finally` bodies and `for` / `for-of` / `for-in` / `while` / `do-while`
    bodies are block scopes too, but their statements were transpiled without
    recomputing the set, so a `const` declared there was not treated as
    immutable. Assigning to it silently wrote the new value, and the throws
    domain was folded to `never`.
  - Every block-scope emission point now recomputes the immutable-name set for
    its own scope, the same way the plain-block path already did. A `const`
    reassignment in those scopes throws `TypeError` (and the entry point is
    reported as `throws TypeError`), while `let` / `var` bindings and inner
    `let` shadowing stay mutable.
- 5c750f2: Boxed primitives and prototype objects now look the way the language
  looks.
  
  - `Object(1n)` keeps its internal value. `typeof Object(1n).valueOf()` is
    `"bigint"` again, and `Object(1n) + 1` throws the `TypeError` the
    language throws for mixing a bigint with a number.
  - `Object(Symbol("x")).description` is `"x"` instead of `undefined`.
  - `Object.getPrototypeOf(Function.prototype)` is `Object.prototype`.
  - `Error.prototype` has its own `name` and `message` properties, so
    `Object.prototype.hasOwnProperty.call(Error.prototype, "name")` is
    `true`.
  - The prototype chain of the built-in prototypes is no longer flattened:
    `Object.getPrototypeOf(Uint8Array.prototype)` is not
    `Object.prototype` any more.
  - `String(x)` no longer reports a possible `TypeError` for every
    object. `String(new Date(0))`, `String(new Map())` and
    `` `${new Date(0)}` `` are all accepted, and they now agree with each
    other.
  - `Intl.NumberFormat.name` is `"NumberFormat"` and
    `Intl.DateTimeFormat.name` is `"DateTimeFormat"`, instead of the
    internal dispatch key `Intl.NumberFormat`. The same applies to
    `Intl.Collator.name` and `Intl.Locale.name`.
- 29d766d: fix(core): brand 接收者的「确定缺失」判定补齐（族 46 · Bug 1044 收口）
  
  `definitelyUncallableMember`（evaluator `$invoke` 的成员调用终判）此前首行
  `if (s.k !== "obj") return false;` ⇒ **只判平 obj 接收者** ⇒ **brand 接收者**
  的缺槽成员被调用时**不记抛** ⇒ env 声明的 brand（`Response` / `Headers` /
  `Blob` / `FormData` / `Request` …）上调用宿主不存在的成员，原生恒抛
  `TypeError`，引擎却折 `unknown`、零诊断 ⇒ **L2 门禁假绿**。
  
  典型形态：`Response.json(x).then(cb)` —— `Response.json` 同步返回一个
  **Response 实例**（brand），其内层槽表没有 `then` ⇒ 原生
  `TypeError: Response.json(...).then is not a function` ⇒ 门禁应报错，实际不报。
  
  ⇒ **同一个缺陷 env 侧表现不一致**：web env 把 `Response` 建成**平 obj** ⇒
  平 obj 规则早已判「确定抛」（web 假红）；node env 建成 **brand** ⇒ 一律不判
  （node 假绿）。本修法让两者口径一致。
  
  **修法**：brand 接收者 ⇒ 取内层 shape；**内层是闭合 obj**（closed + exact
  conf、无 open / index 键域）⇒ 走既有「表外 ⇒ 确定缺失」逻辑；**内层不是
  闭合 obj**（`unknown` / prim / arr / open / 带 index）⇒ **维持现状**（不记抛，
  域不封闭 ⇒ 只能说「可能缺失」）。
  
  **保守边界（缺席不可证 ⇒ 一律不判）**：
  
  - Object.prototype 名（`toString` / `valueOf` / …）——原型上恒有；
  - 引擎已为该 brand 建模原型面者：内建 brand（`Date` / `Map` / `Set` /
    `Promise` / Error 家族 / `ArrayBuffer` 族 / `URL` / `URLSearchParams` /
    `TextDecoder` / `WeakRef` / `FinalizationRegistry` / typed array 族）、
    装箱 brand（`String` / `Number` / `Boolean` / `Symbol` / `BigInt`）、
    `Proxy`（陷阱可给任意成员）、`Intl.*` 子构造器、原型对象 brand
    （`X.prototype` / `X.generatorProto`）⇒ 它们的内层槽表**不是**可调用面全集；
  - 注册用户类（类注册表持有原型方法面，域不同）。
  
  **钉**：新增回归钉（`eval-bug-1044-brand-missing-member.test.ts`），覆盖
  表外成员记抛 / 表内成员不记抛 / 内层 `unknown` 与 open obj **不**记抛
  （soundness 护栏）/ 平 obj 既有行为逐字不变 / 内建 brand 不误判 /
  L2 门禁面（`nudo:entry-may-throw`）；并带**同步守卫**——引擎两张内建 brand
  原型表的键集必须 ⊆ 排除名单（新增内建 brand 时漏同步 ⇒ 守卫变红 ⇒ 防止
  「漏排除 ⇒ 合法调用被误判成确定抛」的假红）。
  
  **已知偏差（诚实记录）**：本判定把 env 声明的 brand 实例面当作该 brand 的
  **完整可调用面** ⇒ 若 env 声明漏了宿主真实存在的成员（如 node 22+ 的
  `Response.prototype.bytes` / `textStream` / `Blob.prototype.textStream`），
  该成员会被判成「确定不存在」⇒ **假红**。此偏差与 web env（平 obj 建模）
  **今天已有**的行为完全一致（web env 的 `resp.bytes()` 已判「确定抛」）
  ⇒ 本修法只是让 node env 与 web env 口径一致；补齐 env 侧成员表即可同时
  消掉两 env 的该条假红（env 包侧，不在本包范围）。
- e3b8791: Reading a member of a built-in prototype, a branded value or a namespace now
  returns what JavaScript returns instead of a confident `undefined`.
  
  - A built-in prototype object had no table for its own members, so
    `Map.prototype[Symbol.toStringTag]` returned `undefined` instead of `"Map"`,
    `RegExp.prototype.flags` returned `undefined` instead of `""` and
    `Error.prototype.name` returned `undefined` instead of `"Error"`. The
    prototype objects of the built-ins now carry their own symbol members,
    their own data properties and their own methods.
  - A value of a built-in brand whose class was derived from a built-in — an
    instance of `class M extends Set` — lost the whole built-in prototype
    face: `s.add` returned `undefined` even though `"add" in s` said `true`.
    The two answers contradicted each other. The prototype chain is now
    resolved to the first built-in owner, and a member defined by the
    derived class still wins.
  - `Object.prototype.toString.call(Math)` reported `[object Math]` but
    `Math[Symbol.toStringTag]` returned `undefined`. A namespace object now
    exposes its `Symbol.toStringTag`.
  - `Symbol.prototype.description` returned the string `"undefined"` and did
    not record a throw; it now throws a `TypeError`, like the specification
    says.
  - `Map.prototype.size` and `Set.prototype.size` returned `"undefined"` and
    did not record a throw; they now throw a `TypeError`.
  - `Intl.NumberFormat.prototype.format` returned `undefined` and did not
    record a throw; reading a brand-check accessor of an `Intl` prototype now
    throws a `TypeError`.
  - A member that does not exist on a `number`, `boolean` or `bigint` primitive
    folded to `unknown`, which made every later read of that value look
    harmless. It now folds to `undefined`, so the later read is still
    recognised as a possible `TypeError`.
  - `Symbol()` instances resolved `toString` and `toLocaleString` to the
    matching members of `Object.prototype`, losing the brand check. The brand
    check is now performed.
  - The `constructor` of a class value resolved to a built-in constructor
    named after the class, so `Widget.constructor === Function` was `false`.
    It is now `true`.
  - A getter-only static accessor accepted a write; it now throws a `TypeError`
    in strict mode, like the instance-level accessors already did.
  - The `prototype` property of a class value was missing its
    "not writable" flag, so `A.prototype = {}` silently wrote through. It is
    now rejected with a `TypeError`.
  - `process.env` and `process.versions` were shown as
    `Record<string, string | undefined>` but reading `process.env.HOME`
    returned `unknown`, and the difference was reported as a failed
    inference. The read now uses the declared index domain.
  - A host or namespace object such as `Math` only projected its enumerable
    own properties, so `Object.getOwnPropertyNames(Math)` returned `0` and
    `Math.PI` could not be read at all, even though the object was marked as
    exactly known. All own properties are projected now, and the descriptor
    flags are recorded, so the enumerable face still matches the original.
- e3b8791: Methods of a class are dispatched by the method itself, and the prototype
  of an instance is modelled.
  
  - Calling a method that was taken off an object — `const m = o.m; m()` —
    was reported as a definite `TypeError`, and the same happened when the
    method was borrowed with `call`, `apply` or `bind`. The method body is
    executed now, with the receiver the call site provides.
  - `delete X.prototype.m` did not remove the method from the registry, so
    the method was still readable, still reported as present and still
    callable. It is removed now, and calling it raises a `TypeError`.
  - `instanceof` compared the **name** of the constructor of the instance
    with the name on the right-hand side, ignoring the real prototype chain.
    After `F.prototype = {}` or `Object.setPrototypeOf(f, null)`, the
    instance still was reported as an instance, and the answer was an
    exact `true` — a confident answer that sends a type guard down the
    wrong branch. The instance records its prototype now, the check follows
    that chain, and a prototype that cannot be decided folds to `boolean`
    instead of `true`. Assigning a non-object to `F.prototype` raises a
    `TypeError`, as the specification says.
  - `new.target` inside an instance field initialiser was the class value
    instead of `undefined`. The field initialiser is evaluated outside the
    constructor frame now, so `new.target` is `undefined` there, as in
    JavaScript.
  - A constructor of an unmodelled built-in, such as `Intl.Collator`, was
    branded with an internal placeholder name. The placeholder leaked into
    the type of the value, into the generated declaration file and into the
    generated schema, where it made the product unusable. The brand carries
    the real name now, and the generated products no longer contain the
    placeholder.
- 6e5344a: An anonymous class expression now takes its name from the binding it is
  assigned to, as in JavaScript.
  
  - `const K = class { … }` produced a class whose `name` was the synthetic
    `"AnonymousClass"`, because the transpiler fixed the class name at
    emission time and never applied the language's NamedEvaluation rule. The
    same happened for `K = class { … }` and for `{ K: class { … } }`.
  - The binding name is now passed back into the class expression, so `K.name`
    is `"K"`. A name written on the class itself (`class Named { … }`) still
    wins, and the name applies only to that class expression — a nested class
    expression inside the class body stays unnamed.
  - The visible `name` of a class is now separate from the internal class name
    the engine uses for its own bookkeeping: an unbound class expression has
    the empty name (`""`), like in JavaScript, while the internal name is still
    available for the emitted code.
- 7fea13a: Classes now behave like JavaScript classes with respect to computed field
  keys, static blocks, private names and async members.
  
  - The computed key of an instance field (`class A { [k()] = 1 }`) was
    evaluated per instance instead of once when the class is defined, so the
    field name could drift between two constructions and the side effects of
    the key expression were missing. The key is now evaluated once, at class
    definition time, and every instance installs the field under that key.
    Computed keys of static fields and methods keep their own evaluation
    point.
  - A `static` block always ran after *all* static field initializers, so the
    source order of the class body was lost. `class A { static { A.q = 1 }
    static r = A.q + 1 }` folded `r` to `NaN`; it is now `2`.
  - `super` inside a `static` block resolved against the instance prototype
    chain, so it read the wrong binding. It now resolves against the class
    prototype, like in JavaScript.
  - Private names were not scoped to their class: a private field of one class
    could be read and written from another class, a derived class shadowed the
    private field of its base class, and reading a foreign private field
    returned a value instead of throwing `TypeError`. Private names are now
    scoped to the class that declares them.
  - A `static async` method was not wrapped in the async protocol, so it
    returned the raw value instead of a promise and a `throw` inside the body
    was thrown synchronously at the call site. It now returns a promise and
    rejects, like an instance async method.
  - An `async function*` was compiled as a synchronous generator: `next()`
    returned a bare result object instead of a promise, the object had no
    `@@asyncIterator` method, `Object.prototype.toString` reported
    `[object Object]` instead of `[object AsyncGenerator]`, and the object
    wrongly offered the synchronous iteration protocol. Async generators are
    now compiled with the async protocol, in the declaration form, the
    function-expression form and the class-method form. The element domain of
    a `for await` loop over an async generator is taken from the generator
    instead of folding to `unknown`.
- 8bf3fd0: fix(core): 类与转译面四条精度债（族 59 · core 类与转译面）+ 族 57 第 8 条承接
  
  四条精度债逐条修复（期望值均以 node v26.10.0 原生实测为锚）：
  
  - **const 绑定的函数上的成员写**（台账族 43 遗留 5）：`const F = function(){};`
    后写 `F.prototype = {}` 时，转译侧仍走**根绑定重绑**通道（引擎只对「用户层
    直接赋值」建模 const 不可重绑，成员写走的是内部重绑）⇒ 写污染了根绑定。
    原生：成员写是对函数对象的 `[[Set]]`，**不动绑定** ⇒ 不报错、`F.prototype`
    被替换。引擎现在对「初始化器是函数表达式 / 箭头函数的 const 绑定」不重绑
    根（该类绑定的值是引擎的 fn Abs，`$set` 就地写 ⇒ 写不丢）。收窄口径：其余
    const 绑定（值可能是需重绑的形态，如内建 brand）与 `let` / 函数声明维持
    既有根重绑通道不动。
  - **body 编译路径的临时名避让**（族 45 遗留 3）：`exec/body-fn.ts` 的 body
    转译单元不传 `source` ⇒ 引擎内部临时名（`__nudoTm_{n}` / `__nudoE_{n}` …）
    的避让集恒空 ⇒ 用户标识符与引擎临时名相撞 ⇒ 产物是重复词法声明的非法 JS
    ⇒ 整模块 fail-closed。该路径现在从 **AST** 收标识符词形（body 内全部
    Identifier + 形参）作为避让来源。
  - **`super.m()` 在删方法后**（Bug 194 遗留）：父类方法被 `delete` 后，
    `super.m()` 折 unknown（看不出原生会抛）。原生：`super.m is not a
    function` ⇒ **TypeError**（可被用户 try/catch 吸收）。引擎现在在父链
    **闭合**（链上每个类都在注册表里）、**无动态原型写**、且该名不是
    Object.prototype 成员时定抛 TypeError；任一条件不成立仍保守折 unknown
    （**绝不假抛**）。
  - **含内建父的类链**（Bug 194 / 208）：`class MyMap extends Map {}` 的实例
    读不回内建父的条目面（`.get` / `.size` / `.has` 折 unknown = 假阴性）。
    根因有二：内建集合的条目表按 **Abs 身份** 驻留，而派生实例在构造时被
    **重铸**成新 Abs（表丢失）；内建方法派发按 brand 名**直查**（派生类的
    brand 名是派生类名 ⇒ 落空）。现在构造链**保持 Abs 身份**（就地改 brand
    名），调用面**沿类链解析首个内建 owner** 后派发（用户面同名方法仍优先）。
  - **复合赋值到「根不可重绑」成员**（族 57 第 8 条 · 归属 W9）：`mk().x += 2`
    的 transpile 走「根不可重绑」分支（`foo().x` 的接收者不可重绑）——该分支
    **丢 compoundFn** ⇒ 只发右值 ⇒ 表达式值折 `2`（原生 `3`）。现在改为
    读-改-写：对象**只求值一次**（原生 `mk()` 只调一次）、旧值读 → RHS → 写
    （原生 GetValue → RHS → PutValue 序）；旧值不可判时算子折抽象（**不把
    「判不准」升级成确定值**）。计算键形态（`mk()[k] += 2`）同款。
- 5749924: 族 21 收口接线：把各分片「越界发现」里明确交给**主 agent** 的接线项补齐 ——
  以及一条**真源缺口**（672 的剥除面在 core，不在 CLI）。
  
  **Bug 672 的真源（core `strip-types.ts`）** —— `nudo migrate strip --write` 写出的
  `.js` **Node 解析不了**：`private` / `public` / `protected` / `readonly` /
  `abstract` / `override` / `declare` 这些**类成员修饰符**原样保留，构造器**参数属性**
  （`constructor(private opening: number)`）也原样保留 ⇒ 产物仍是 TS。
  现在：
  - 类成员修饰符被**剥掉**（只在类成员节点上删 —— 这些字段名在别的节点上没有 TS 语义）；
  - 构造器参数属性**降级**成「普通形参 + 构造器体开头补 `this.x = x`」
    （TS 语义 =「字段 x + 构造器里 `this.x = x`」；字段声明不必显式写 ——
    JS 的 `this.x = …` 就是动态字段，语义等价）。Babel 7 的 `TSParameterProperty`
    包装节点与 Babel 8 的「修饰符直接挂在参数上」两种 AST 形态都认。
  
  **Bug 670 的越界（`nudo contract --json`）** —— `runContractPrint` 完全不看
  `opts.json` ⇒ `nudo contract --json` 把人类文本（`<file>` + 每行签名）写进
  stdout ⇒ `JSON.parse(stdout)` 抛错。`--json` 是**机器面** ⇒ 现在 stdout 是
  合法 JSON（`{ file, entries: [{ fn, signature }] }`），人类面不变。
  
  **Bug 1026 的残留（`migrate` 的发现清单）** —— `migrate verify` 的扫描集合此前只
  抄了产品默认安全排除 3 条里的 1 条（`node_modules`）⇒ `dist/` 与 `coverage/` 的
  陈旧构建产物被当源码门禁 ⇒ `migrate verify`（绿）与 `migrate retire` 装上的
  `nudo check .`（红）扫描的文件集合不同。现在补齐 3 条（另排除 `.git` / `.nudo`）。
  
  **Bug 928 的 test 面同机制** —— `nudo test --watch --from` 的调用点证据此前是
  **启动快照**、每轮从不刷新 ⇒ 同一轮里两个文件对同一次调用给出相反裁决，且与同一
  磁盘状态下的全新非 watch 运行结论相反。改为**每轮开跑前重采**（与
  `nudo check --watch --from` 同口径）；本轮证据缺失 ⇒ 本轮红。
  
  **Bug 693 的钉真落在 watch 形态** —— 该钉原先用 `node tsx/dist/cli.mjs <cli> …
  --watch` 起子进程：tsx 的 CLI 会把 `--watch` 当成**自己/node 的旗标**吞掉 ⇒
  子进程的 `process.argv` 里没有 `--watch` ⇒ CLI **根本没进 watch 形态** ⇒ 钉在测
  非 watch 路径（假通过）。改用共享的 watch runner（`node --import <绝对路径的
  tsx loader>` + 显式追加 `--watch`）⇒ 钉真的落在 watch 形态上；runner 另支持
  「等 stdout 里出现一份可解析的 JSON」（谓词**分开**收 stdout / stderr ——
  合并判断会被 stderr 的横幅干扰）。
  
  **Bug 948 的文本面对称** —— 空目标集现在 `ok:false` + 非零 exit ⇒ 文本面**必须**
  有裁决行，否则出现「exit 1 但无 Result / 无 Summary」⇒ 与 JSON 面不对称。
  
  **既有钉的契约适配（2 条）** —— 695（信封 `summary.errors` 不再含路径错误）与
  672（真源修好后命令层闸门不再拦）两处契约变更使既有钉失配 ⇒ 按**新契约**改钉
  （不是回退修复）。
  
  **`nudo init` 的文档漂移** —— 新行为（非法值被替换 / 拒绝遮蔽祖先可继承配置 /
  拒绝越界写容器根）此前未写进文档 ⇒ 同步 `docs/design/cli-semantics.md`、
  `packages/website/docs/guides/cli.md`、`packages/website/docs/api/cli-reference.md`
  （及 zh-Hans 版）。
- 0f67015: fix: 并发 review 收口的 25 条缺陷 + 4 条跨文件尾巴（CI 闸门假红/假绿 · 自相信值 · 机器面口径漂移）
  
  本片是一次**并发 review**（8 个分片）收口的结果：25 条缺陷全部修复，另补
  4 条 worker 报告的跨文件尾巴。核心是**闸门可信度**——`nudo check` 是 CI
  闸门，假红会卡死用户仓库、假绿会让门禁空转。
  
  ### 高危（5 条 · 闸门级）
  
  - **L2 实例方法桥把**构造器**的 throws 归因给方法**（`core/algebra/check-may-throw.ts`）：
    实例桥用 `ctorAnyArgs`（全 `any`）跑构造器 ⇒ 构造器里的强制转换 TypeError
    被算进**方法**的 throws 域 ⇒ 普通类即触发 error 级 `nudo:entry-may-throw`。
    修法：构造器改在**独立 may-throw 会话**里跑（证据隔离、副作用保留）⇒
    构造器的 throws 归因给 `new C()` 入口而非方法；构造器抛时退**裸实例**
    继续求值方法体 ⇒ 方法自身的证据照常收集（闸门不整体关掉）。
  - **`async function*` **声明**体的 `await` 发射成裸 `yield`**
    （`core/algebra/exec/transpile/stmt/statement.ts`）：缺 `stmt.generator !== true`
    守卫 ⇒ 产物是非法 JS ⇒ **整模块 fail-closed** ⇒ 全部导出退 unknown/opaque ⇒
    error 级 `nudo:entry-may-throw` 降成 INFO `nudo:opaque-result`（门禁假绿）。
    修法：与函数表达式 / 对象方法 / 类方法三条兄弟路径对齐。
  - **Proxy `getOwnPropertyDescriptor` 陷阱违反 [[GetOwnProperty]] 不变量**
    （`core/algebra/builtins/object/descriptor.ts`）：引擎照抄陷阱的值 ⇒ 自信的
    错值。修法：以 **node v26.10.0 实测矩阵**（82 例零偏差）反推完整谓词 ⇒
    补齐「靶无该自有键」「可配置性不一致」「不可配置属性的 writable /
    enumerable / value 冻结」「数据 / 访问器描述符不得混报」四档。
  - **`Object.getOwnPropertyDescriptors` 丢 symbol 键自有属性**
    （`core/algebra/builtins/object/methods.ts`）：原生走 `[[OwnPropertyKeys]]`
    **含** symbol 键 ⇒ 结果对象少一个自有属性。附带修正 `builtins/invariants.ts`
    把 gOPDs 列进「只枚举字符串键」的**事实错误**注释。
  - **`Uint8ClampedArray` 元素先截断再钳位**（`core/algebra/builtins/error/binary.ts`）：
    `ToUint8Clamp` 是就近偶数取整、**不**向零截断 ⇒ 改传未截断值。
  
  ### 中危（9 条）
  
  - **`strip-types` 把构造器参数属性赋值插到 `super()` 之前**
    （`core/src/strip-types.ts`）：派生类产物在 `new C()` 时抛 ReferenceError ⇒
    `migrate` 是一程闸门（无回退）且 `node --check` 只验语法 ⇒ 静默写出坏代码。
    修法：按 tsc emit 口径插到 `super(...)` **之后**；找不到顶层 `super(...)` 时
    保持源自身的失败形态并产出一条 note（`nudojs/src/migrate.ts` 侧透出）。
  - **`Object.setPrototypeOf(Object.prototype, null)` 过拒绝**
    （`core/algebra/builtins/object/methods.ts` · `objects.ts`）：按 ES2024
    10.4.1.2（`[[SetPrototypeOf]]` 只在 V **非 null** 时抛）+ node v26 实测
    **放行 null**、仍拒非 null ⇒ 不再与原生/规范冲突（无需登记架构债）。
  - **`Reflect.ownKeys` 的 symbol 键排在字符串键之前**（`core/algebra/builtins/reflect.ts`）：
    按 ES2024 `OrdinaryOwnPropertyKeys` 改两段排列。
  - **`arr` 形参 × `tuple` 实参的 α 绑定只取首元素**（`core/algebra/hof.ts`）：
    异构数组字面量 `[1,"a"]` ⇒ `T := number` ⇒ 返回 `number[]`（**窄于**真实类型）
    ⇒ 把「不知道」升级成「知道」。修法：元素域取全部元素的同型 join，异构退 `any`。
  - **项目级 path env 按「被分析文件目录」解析**（`service/src/check-issues.ts` ·
    `service/src/analyzer-orchestrate.ts` · `lsp/src/validation.ts`）：假阳（报
    不存在的路径）+ 假阴（项目级 env 真实失败被静默丢弃）⇒ 改两层基准
    （项目级按项目根 / 文件级按文件目录），与 CLI 同口径。
  - **`check --json --watch` / `test --json --watch` 的路径错误早退分支打 pretty
    JSON**（`nudojs/src/commands/check-command.ts` · `test.ts`）：破坏 watch 面
    「stdout = JSON Lines」契约（机器消费者第一行即炸）⇒ 三动词统一一行一份 JSON。
  - **`migrate strip --json` 的 `pathErrors[].path` 混用目录 / 文件量纲，且同目标内
    成功文件的逐文件结果被整条丢弃**（`nudojs/src/commands/migrate.ts`）⇒
    逐文件隔离在 CLI 面等于没生效 ⇒ 失败条目改用文件路径、成功行进 `results`。
  - **vite-plugin：工程根含软链时全部源文件被判为「依赖」**
    （`vite-plugin/src/scope.ts` · `index.ts`）：`resolve()`（不解析软链）对比
    `realpathSync()`（解析软链）⇒ 整工程被 skip 且**零日志**（静默空转）⇒
    两侧都取 realpath 再比；root 改为按插件实例持有（同进程第二个 Vite config
    不再覆盖第一个的 root）。
  - **zh-Hans 镜像未跟随 en 更新**（5 个页面）：输出块按真机重抄 + 缺段补齐，并
    **新增机械闸门**（`website/tests/docs-coverage.test.ts` 规则 21：blocks /
    machine / tokens / rows / paras 五档 en↔zh 比对）⇒ 漂移不再静默过 CI。
  
  ### 低危（11 条）
  
  `__nudoLv{N}` 循环槽名改走 `internalTmpName`（`core/algebra/exec/transpile/stmt/statement.ts`）；
  后置条件证据面的 Φ 侧改**同项**判定（`core/algebra/postcondition.ts` · `check-return.ts`）
  ——无关 Φ 不再把「证不出」误判为 `disproved`；
  standard-schema 内联 `__nudoDescribe` 与库函数副本的 `-0` 口径统一
  （`service/src/emit/standard-schema.ts`）；整文件缓存键的「项目级 path env 内容」
  维度按项目根解析（`service/src/analyzer-cache.ts`）；两条新诊断码改用 core 的
  `DIAG` 注册表（`service/src/analyzer-orchestrate-uncached.ts`）；用法错误码三动词
  统一为 `nudo:usage-error`（`nudojs/src/commands/test.ts`）；vite-plugin 无 `line`
  的 issue 不再伪造成 `:1:0`（`vite-plugin/src/check-assembly.ts`）；parser 的文件级
  指令位置闸门补 class / 对象字面量体（`parser/src/directives/file-directives.ts`）；
  LSP 语义 token 降级路径复用 core 的真 lexer 遮罩（`lsp/src/semantic-tokens.ts`）；
  架构债台账条目数 9→10（3 处索引）；`walkAbs` 的 brand 解包补空值守卫
  （`scripts/env-coverage-baseline.ts`）。
  
  ### 跨文件尾巴（4 条 · worker 报告的同源缺口，本片一并收口）
  
  - **core 文本路径的同类位置闸门洞**（`core/algebra/directive-scan.ts`）：
    parser 侧修了 class / 对象体，core 的文本路径是孪生路径、同样漏了 ⇒ 按同口径
    补上（`nestedBodyRanges`）。
  - **`generalize.ts` 的类方法桥**（值域通道）：构造器抛 ⇒ 异常逃出 ⇒ 方法签名退
    unknown + 误导的 INFO `nudo:opaque-result`。`check-may-throw.ts` 反向 import
    `generalize.ts` ⇒ 跨模块复用会成包环 ⇒ 按仓库既有「就地复刻」惯例本地实现
    裸实例兜底。
  - **`nudojs/src/migrate.ts` 透出 `ctorParamPropsSuperMissing` note**：core 已置位
    但用户看不到 ⇒ 补提示。
  - **LSP / service 的项目级 env 预载基准**（见上「中危」条）。
  
  ### 验证
  
  全仓 `tsc --noEmit`（**含测试文件**）0 错误；`pnpm run test` **1756 文件 /
  14515 用例全绿**（exit 0）；`pnpm run build` exit 0；`verify-doc-examples.sh`
  278 checks passed / 0 failed；`coverage:env -- --check` exit 0。25 条缺陷各配
  一条「**修前红 / 修后绿**」的回归测试（新增 24 个测试文件），高危项另在
  **产品 CLI 面**逐条复现核对（与原生 node v26.10.0 逐值一致）。
- 2d96c29: `@nudojs/service` **新增**公开导出 `absolutizeEnvSpec`（env 规格的绝对化入口）
  ⇒ 纯**增量**（additive）⇒ minor。
  
  fix: 并发 review 收口的 10 条缺陷（闸门假红/假绿 · IDE/CLI 口径分裂 · 机器面谎报）
  
  上一片（并发 review 收口 25 条 + 族 65/1094 两轮）之后又做了一轮**并发
  review**（5 个分片 × 只读审查 + 逐条代码层复核）⇒ 查出 **10 条**该轮改动
  引入或遗留的缺陷，本片一次性收口。核心仍是**闸门可信度**：`nudo check` 是
  CI 闸门，**假红**卡死用户仓库、**假绿**让门禁空转。
  
  本片新增 **7 个回归测试文件**（全部含「修前红 / 修后绿」实测），另补 1 个
  残留洞（指令作用域闸门）。
  
  ---
  
  ### 高危（4 条 · 闸门级）
  
  - **构造器 may-throw 证据被整体丢弃且「归因落点」根本不存在 ⇒ L2 闸门假绿**
    （`core/algebra/check-may-throw.ts` · `core/algebra/scan-top-functions.ts` ·
    `core/algebra/check.ts`）：实例方法桥把构造器跑在独立 may-throw 会话里
    （软效果不进方法域 ⇒ 假红已消除），但**硬抛**（无条件 `throw`）也被
    `catch {}` 吞掉；而注释声称"归因给 `new C()` 入口"——**该入口并不存在**
    （`scan-top-functions.ts` 只登记 `Class.method`，跳过 ctor）⇒
    `export class A { constructor(x){ throw new TypeError("boom"); } }`
    在 check 闸门与 test 见证面**双面零诊断**（0 error / 0 warning / exit 0）。
    修法：新增**类导出入口**普查面 `listClassEntryNames`（`new C()` 是真实入口）
    ⇒ 类入口并入 L2 入口表（`check.ts`），构造器的**硬抛**进 throws 域、报在
    **类声明位置**；构造器的**软效果**（any 补位的强制转换）仍不进 ⇒ 普通类
    不触发 error 级 `nudo:entry-may-throw`（假红不回归）。另：类入口的
    `@nudo:throws` 申报落点 = 构造器 scope（`C.constructor`）⇒ 用户已申报不再被卡
    （`declaredThrowsForEntry`）。
  
  - **同一「裸实例兜底」在值域通道产出自信的错值 ⇒ 方法签名折 `never` + 假红**
    （`core/algebra/generalize.ts`）：兜底实例的内层是**空 obj** ⇒ 构造器写过的
    字段被建模成「确定不存在」⇒ `this.v` 读成**确定的 `undefined`**、
    `this.v + 1` 读成**确定的 `NaN`**；`this.v.toFixed(2)` 在**虚构实例**上抛
    ⇒ 签名 **`never`**（谎称"该方法必抛、恒返回 never"）⇒ 连带 **error 级
    `nudo:entry-may-throw`**。修法：兜底实例内层改 **unknown**（构造器写过的
    字段 = **不可知**，不是"缺槽"）⇒ 不折确定错值、不在虚构实例上抛 ⇒ 签名落
    `unknown`，且方法体照常求值（不退化成整体 opaque）。与上一条同源，两处
    **就地复刻**的孪生实现已互相点名，防止再漂移。
  
  - **Proxy `getOwnPropertyDescriptor` 不变量新增规则的 3 处阈值错误 ⇒ 假红**
    （`core/algebra/builtins/object/descriptor.ts`）：上一片新增的
    `enforceProxyGetOwnPropDescInvariant` 在 Object 面与 Reflect 面同时接线，
    三处口径与 node v26.10.0 不符 ⇒ **native 不抛、引擎抛 TypeError** ⇒
    error 级 `nudo:entry-may-throw` ⇒ 直接卡 CI：
    1. **形态一致性检查未以「靶属性不可配置」为前提** ⇒ ES2024
       `IsCompatiblePropertyDescriptor` 只在 `current.[[Configurable]]` 为 false
       时比对数据/访问器形态，引擎无条件抛 ⇒ **可配置**靶 + 异形态陷阱整类误判；
    2. **`frozen` 被当成 `enumerable:false`** ⇒ `Object.freeze` 只改
       writable/configurable、**不改 enumerable** ⇒ 冻结靶 + 诚实报告描述符的
       Proxy 被判违约（同处注释"frozen ⇒ enumerable 全 false"本身是事实错误）；
    3. **靶侧标志/extState 只查「内层 obj」不查「接收者」** ⇒ `defineProperty` 把
       标志记在接收者上（brand 靶记在 brand）⇒ 取不到 ⇒ 回落 `configurable:true`
       ⇒ **陷阱报告与靶完全一致也被判违约**。
    修法：形态比对收进「靶不可配置」分支；`frozen` 不再改 enumerable；靶侧三标志
    统一复用同文件 `currentPropDesc`（接收者优先、内层兜底）。**不可配置**靶 +
    异形态陷阱仍抛（能力未关）。
  
  - **项目级 env 的「两层基准」只做了一半 ⇒ 分析器通道丢 env 全局 / IDE 与 CLI
    结论相反**（`service/src/analyzer-orchestrate*.ts` · `service/evaluator/env-loader.ts`
    · `lsp/src/validation.ts` · `lsp/src/agent-tools.ts`）：上一片把项目级 env
    改为**按项目根**解析，但只改了**预载**侧；**收集期**仍用原始相对名查表，
    而相对说明符只有唯一候选（按文件目录解析）⇒ 与预载登记的 key 不匹配 ⇒
    **只要被分析文件声明了任何 `@nudo:env`（哪怕是内建名 `node`），项目级 path
    env 就对它完全不可见** ⇒ 返回面退 `never` + 假阳 `nudo:builtin-unknown`；
    同时 LSP 的 `env-unresolved` 诊断按「记录时的 preload 目录」归档 ⇒ 项目级 env
    的失败被**静默吞掉**（IDE 假绿，CLI 同刻仍报）。
    修法：绝对化规则收进 `env-loader.ts` 的**单一 helper**（`absolutizeEnvSpec`），
    预载侧 / 收集期 / 缓存键 / LSP 注入 / LSP 诊断**五处共用**；LSP 诊断按
    `fileEnvBaseDir + projectEnvBaseDir` 双取合并去重。改后 IDE 与 CLI 对同一
    文件结论一致。
  
  ### 中危（4 条）
  
  - **`migrate strip --write` 把「未写盘」的成功行报成 `wrote`**（`nudojs/src/migrate.ts`
    · `nudojs/src/commands/migrate.ts`）：库面在有失败时整批零写盘（原子性）并给
    成功行附注记，命令层却把注记行当普通成功行推入 `results`，人类面用
    `opts.write ? "wrote" : "dry"` **无条件**打 `wrote` ⇒ 同一行既说 "wrote"
    又说 "not written"，而磁盘上根本没有 `.js`；`--json` 侧只有一条自由文本
    `notes` 能区分 ⇒ 机器消费方极易误判已产出。修法：新增机器可判定的
    **`writeStatus`**（`"written"` / `"not-written"` / `"planned"`），人类面按逐行
    状态措辞（`wrote` / `not written` / `dry`）。
  
  - **HOF 元组元素域把**已知**的 null/undefined 压成 `any`**（`core/algebra/hof.ts`）：
    引擎把 `null`/`undefined` 建模成 **`unknown` 形状 + lit 项**，而元素域按
    **shape kind** 判"域是否可知" ⇒ 把**已知**类型误判成"域不可知" ⇒
    `[null]` 的元素域从 `null` 退成 `any`、`[1,null]` 退成 `any`（应为
    `number | null`）；`any` 是"自信的任意值"，参与算术即强制转换 ⇒ 记
    may-throw ⇒ L2 假红面。修法：三分类——已知 nullish（不参与异型判定、只贡献
    可空性，用仓内既有 `makeSum` 表达联合）、真·推断失败（退 **`unknown`**，
    不是 `any`）、其它（同型判定不变，异型仍退 `any`）。
  
  - **文件级指令的作用域闸门未覆盖 `ArrayExpression` / `ObjectPattern` / `ArrayPattern`**
    （`parser/src/directives/file-directives.ts` · `core/algebra/directive-scan.ts`）：
    写在数组字面量 / 解构模式里的 `@nudo:env` 被**静默提升**成整文件生效（零诊断，
    越权）。修法：两侧孪生闸门同步扩到三类嵌套体（两通道 23 组样例逐例一致）。
  
  - **引理账本写入是「死写」**（`core/algebra/check-return.ts`）：Φ 侧的消费在
    证明段里记进账本，而调用方传入的 `consumedAssume` 快照取自**调用之前** ⇒
    Φ 侧的写入永远读不到 ⇒ 账本与归因两套口径（changeset 宣称的"经
    `noteAssumeConsumed` 记进账本 ⇒ 归因可见"实际断在取数时序上）。
    修法：归因集**就地取账本**（读在写之后）⇒ 账本是"消费过"的唯一事实源，
    调用方快照退化为兜底。
  
  ---
  
  ### 验证
  
  - 全仓 `tsc --noEmit`（`pnpm run lint`）**0 错误**；`pnpm run build` exit 0；
  - `pnpm run test` 全量绿（**1757+ 文件 / 14500+ 用例**，exit 0）；
  - 新增 8 个回归测试文件，全部**修前红 / 修后绿**实测（红数由**回滚修复**逐条复核）：
    `core-bug-1095`（Proxy 阈值，22 例 · 修前 12 红）、`core-bug-1096`（构造器
    归因，11 例 · 修前 6 红）、`core-bug-1097`（HOF 元素域，15 例 · 修前 10 红）、
    `core-bug-1102` + `parser-bug-1101`（指令闸门，79 例 · 修前 12 红）、
    `core-bug-1103`（引理账本，5 例 · 修前 1 红）、`service-bug-1098` +
    `lsp-bug-1099` + `lsp-bug-1104`（env 两层基准，11 例 · 修前 6 红）、
    `nudojs-bug-1100`（migrate strip 写盘状态，6 例 · 修前 5 红）—— 合计 **149 例**；
  - 产品 CLI 面逐条复现核对：`nudo check` 对"构造器必抛"报 **error 级
    `nudo:entry-may-throw`（归在类入口）**、对"构造器软 throw"**零 error**；
    Proxy 三场景（可配置靶异形态 / 冻结靶 / brand 靶）**零 error**；
    `migrate strip --write` 失败批输出 **`not written`** 且磁盘**零写盘**、
    `--json` 带 **`writeStatus: "not-written"`**；项目级 env + 文件级 env 并存时
    `nudo check` 得 `f() => 42`（修前为 `never` + 假阳）。
  
  ### 已知边界 / 未闭合
  
  - **Proxy `gOPD` 仍有 3 处漏抛**（靶不可扩展且键不存在时报 `configurable:true`；
    靶不可写+不可配置而陷阱省略 `value`；靶为不可配置访问器且 get/set 身份不同）——
    **基线同样不抛**（非本次回归），新增抛点有制造新假红的风险 ⇒ 已把 node v26.10.0
    实测矩阵写进 `core-bug-1095` 测试文件注释，留待单独立项。
  - **不可配置访问器靶现在也会比对 `enumerable`**（原生确实抛）——属**收紧**，
    若有用例依赖旧的"访问器靶跳过该比对"需按原生重判。
  - **HOF 异型元素仍退 `any`**（`[1,"a"]`）——既有保守口径，本片未窄化成联合。
  - **真·未知 ⇒ `unknown`** 会让该 α 恰为返回类型时多一条 **warning 级**
    `nudo:unknown-inference`（级别 warning，不影响 L2 闸门）。
  - **进程级 `lastEnvBaseDir` 单槽**（同步 `analyzeFile` 路径下的**文件级**相对名）
    与 **Windows 下 `isPathEnvName` 只认 `/`** 均为既有基线，本片未动。
  - **MCP `nudo check` 工具面**（同步、无 path env 预载）与 **`migrate strip --json`
    顶层形态不统一**（成功=裸数组 / 失败=对象信封）仍待单独立项。
- e3b8791: Destructuring, array holes and the length of a union are now modelled the
  way JavaScript models them.
  
  - `Array.prototype.sort` and `toSorted` turned the holes of a sparse array
    into elements, so the array gained a key, `in` reported the key as
    present and the higher-order methods stopped skipping it. The holes stay
    holes.
  - The rest of an object destructuring did not call the getters, so the
    side effects of the getters were lost. The getters are called now.
  - A property written to an array under a key that is not an index was
    dropped, and reading it back reported a confident `undefined` — a value
    that is narrower than the truth and contradicts the engine's own rule
    that it must not be falsely precise. Reading it back is not precise any
    more, and the write is no longer dropped.
  - The `length` of a union was read as `number`, whatever the members were,
    so a contract of `number()` was always accepted and nothing was ever
    reported. The length of each member is kept now.
- f6538a2: fix(core): 宿主函数面的 `constructor` 与普通对象的**符号键槽寻址**（族 57）
  
  族 57 的 8 条容器 / Proxy / 符号键精度债，本片（core · `exec/runtime/containers/**`）
  落了**两条修法**（其余六条已是原生或修法落在别的分片，见下）：
  
  - **Bug 234 · 宿主函数面 / 命名空间面的 `constructor`**
    （`packages/core/src/algebra/exec/runtime/containers/member.ts`）：
    此前 `f.constructor` / `g.constructor` 落 `unknown`（宿主函数面**没有**
    `constructor` 臂），`Number.constructor` / `Math.constructor` 落通用成员读
    （抽象 fn 面 ⇒ `.name` 是抽象串）。现在按**宿主真值**取构造器名
    （`hostCtorNameOf`）：普通函数 → `Function`、生成器 → `GeneratorFunction`、
    async → `AsyncFunction`（转译后声明是宿主普通函数 ⇒ 种类读 Bug 325 的
    `fnKind` 戳，不猜）、`Number` → `Function`、`Math` / `JSON` → `Object`
    ⇒ `f.constructor === Function` 折 `true`、`.name` 折精确串。
  - **外-02 ① · 普通对象面的符号键槽寻址**
    （`packages/core/src/algebra/exec/runtime/containers/arr-index.ts` +
    新增 `containers/symbol-slot.ts`）：`propertyKeyOf` 对 symbol 返 undefined
    ⇒ 符号键**写被丢弃**（对象标 open）、**读落抽象下标投影**（`unknown`）。
    现在符号键有内部槽键通道：well-known 符号 → `"@@X"`（与转译侧静态投影
    同源），用户符号 → `"@@sym#<身份 id>"`（`Symbol("x")` 每次是新符号 ⇒ 每次
    新 id；`Symbol.for("x")` 是驻留符号 ⇒ 同一 id，同键）⇒
    `const s = Symbol("x"); const o = {}; o[s] = 1; o[s]` 折 `1`（原生同款），
    且符号槽带 `symbolKey` 标记 ⇒ 字符串枚举面不可见（Bug 73 口径）。
  
  **口径与边界**：
  
  - sound 优先：所有新读面在「键不可判」时仍折 `unknown` / `undefined`，
    不把「判不准」升级成确定值；Proxy 面按规范把**真 symbol** 传给陷阱
    （Bug 149），不走槽寻址。
  - 本片**未**动的两处（修法落在别的分片的文件范围，已在报告里给出精确改点）：
    `in` / `delete` 的符号键通道（`exec/runtime/members.ts`）与
    `mk().x += 2` 的复合赋值（`exec/transpile/expr/assignment.ts`）。
  - 公共 API 冻结面零变更（无新增导出）。
- e3b8791: Control flow and the loop invariants now carry the facts JavaScript
  guarantees at those points.
  
  - A `break` inside a `try` block was swallowed by the `catch` block: the
    body of the `catch` ran and the loop did not leave. A control flow
    signal is not an exception, so it is not delivered to a `catch` block
    now, and the loop leaves as it should.
  - The write to the loop variable of a `for (let i …)` loop before a
    `continue` was dropped, so the loop ran a different number of times and
    produced a different result. The latest value of the loop variable is
    written back when the body is left, and the `continue` branch uses it.
  - The invariant of a `@nudo:invariant` directive was silently dropped in
    a `while`, a `do..while` and a `for..of` loop, so a function could not
    prove what its own invariant promised. The invariant is applied when
    the loop is left now, in all loop forms.
  - An invariant whose predicate contradicts the other facts was baked into
    the value, and a contradiction proved anything: a real violation of a
    contract was reported as proven. Contradictory facts are no longer
    merged, so a contradiction can no longer prove a violation away.
  - The `switch` statement did not narrow the value in an arm, and the
    branch that was not taken did not narrow it either, so the code after
    the switch was analysed against a value that could never occur there.
    The arms now know the value they matched and the value they excluded.
  - The facts of an early return did not reach the path that follows it, so
    `if (x <= 0) { return 1; } return x;` was reported as violating a
    contract that the equivalent `if`/`else` form satisfied. The path after
    an early return now knows the negation of the guard, in every block the
    early return is written in.
- 2af2bae: `nudo check` no longer dies on an assignment whose recorded value is not an
  abstract value, so one bad file can no longer cut a whole check run short.
  
  - The assignment channel records the **runtime** value of a binding and of
    the right-hand side. Those values are abstract values for ordinary
    expressions, but they are plain host values in two cases: an environment
    global that is a function or a constructor (`parseInt`, `String`,
    `Promise`, `setTimeout`, …) is injected as a host function, and a
    function declaration is an ordinary host function object after
    transpilation. The structural-assignment gate assumed every recorded
    value was abstract and read `.shape` on it, so `let g = parseInt; g = 1;`
    or `f = h` (with `h` a function declaration) threw a `TypeError` that
    killed the whole `nudo check` run — no signatures, no diagnostics, and
    every file queued after the failing one was never analysed.
  - The gate now checks that a recorded value is abstract before reading its
    shape. A recorded host value carries no comparable shape, so the record
    is skipped (fail-closed): the run continues, the remaining files are
    checked, and assignments between abstract values are still reported as
    before.
- 2af2bae: `nudo check` now compares `@nudo:case` witnesses against **field-level and
  shape** contracts, and splits multi-line or escaped case arguments the same
  way the shared single source does. Violating witnesses used to be dropped
  silently, so a check run could pass with zero diagnostics while the witness
  contradicted the contract.
  
  - **Field-level / shape contracts were skipped as a whole.** A contract with
    a `fields` shape was skipped by the witness scan, so the case face carried
    no obligation at all for it. A witness that contradicted the shape — a
    field of the wrong type, or a missing field — was never reported.
  - **Non-literal arguments were normalised to `unknown` and then skipped.**
    Object and array literals are now parsed into real abstract values, so a
    witness such as `{ a: "x" }` is compared with the contract instead of
    being dropped. A missing field is reported as `missing field <path>` and a
    field whose type does not match as `typeof <path> = "<prim>"`, matching the
    wording of the call-site face.
  - **Multi-line case arguments were never checked.** The argument text handed
    over by the shared directive scanner still carries the JSDoc continuation
    prefix (` * `), so the arguments could not be parsed and the whole witness
    was skipped — the same witness written on a single line was reported
    correctly. The prefix is now stripped before the arguments are split.
  - **The check face split arguments differently from the shared single
    source.** Its private splitter treated `\` as an escape character, so
    `"a\", -1` produced one argument instead of two and the violating witness
    on the second argument did not exist — the L2 witness gate passed on a
    contract violation, while `nudo test` saw a different argument list. The
    check face now uses the same splitting rules as the parser.
  - **An argument that cannot be parsed is no longer skipped silently.** When
    an argument on a contract slot cannot be parsed, or when the case supplies
    no argument for that slot at all, the scan now reports a visible
    `nudo:directive-syntax` warning instead of dropping the obligation.
- 2af2bae: Five `nudo check` diagnostics that never fired now fire, and three false
  positives / wrong paths are gone.
  
  - **Call-site verification is no longer dead code** (Bug 364). `checkArg` /
    `checkCall` had no producer, so the documented call-site verification
    surface was silent: `nudo:arg-count` and friends never appeared in
    `nudo check`. The call-site scan now runs the generalized parameter face
    check as well (`nudo:arg-count` for a missing required argument, the
    argument obligation codes, `nudo:partial-result` as info). Argument
    counting uses the *required* arity (default and rest parameters do not
    consume an argument slot), extra arguments are a warning rather than an
    error (JavaScript allows them), and `checkArg` now aligns the expected
    predicate with the argument's own term so a non-literal argument is no
    longer reported as `nudo:constraint-unproven` for a constraint it may well
    satisfy. `nudo:fn-not-found` stays on the public API only — whether a
    callee resolves is decided by the call-site scan.
  - **`Error` covers user-defined Error subclasses** (Bug 365).
    `@nudo:throws Error` and `package.json#nudo.check.ignoreThrows: ["Error"]`
    promised `instanceof` semantics ("covers every subclass"), but coverage was
    decided with a static set of built-in names, so `class MyError extends
    Error {}` was not covered and the L2 gate reported a false positive. The
    decision now walks the runtime inheritance chain.
  - **A bounded return obligation is only "disproved" when there is bound
    evidence** (Bug 370). The check asked "is there a predicate at all", so a
    `typeof` predicate counted as falsifiable evidence: the same obligation
    was an error for `return x` and a warning for `return x + 1`. With an
    unbounded `x` the obligation can neither be proven nor disproved, so the
    evidence test now looks for an actual bound (`gt` / `ge` / `lt` / `le`) in
    the combined evidence (`Φ ∧ ret.pred`).
  - **CI annotations no longer point at a file that does not exist** (Bug 373).
    The GitHub Actions / GitLab Code Quality path trimmed the workspace root
    with a bare `startsWith`, so a sibling directory (`app` vs `app2`) was
    trimmed to `2/src/x.js`. The prefix now has to end on a path boundary.
  - **Signature details no longer report the wrong function name** (Bug 377).
    The signature format cache was keyed by the `Abs` object identity, but the
    cached detail embeds the function name, so the second and third function
    sharing one `never` value showed the first function's name. The cache key
    now covers the function name as well.
- 2af2bae: Return-contract diagnostics now carry the position of the function they
  belong to, name the constraint source they really came from, and only claim
  that a proof relied on a user lemma when the proof actually consumed it.
  
  - **Position.** `checkSource` built its return-contract issues without a
    `line` / `column`, so every consumer fell back to the top of the file:
    the LSP drew the diagnostic at line 1 column 0, `nudo check --gha`
    annotated `line=1,col=1`, GitLab Code Quality reported `lines.begin: 1`,
    and `--json` emitted no position at all — even when the offending
    function was declared on line 10. The issues are now built with the
    declaration position of the function, so the LSP, the CI annotations and
    the JSON machine contract all point at the real line.
  - **Constraint source.** The message of a violated return contract always
    said `@nudo:contract return <name>`, even when the constraint came from
    the return slot of a sidecar `fn({...}, <ret>)` binding — a directive
    that does not exist in the source file. The message now names the real
    source: `@nudo:contract return <name>` for a source directive,
    `sidecar fn() return slot (...)` for a sidecar return slot.
  - **Lemma attribution.** The `nudo:assume-relied` audit note claimed that
    a proof relied on a user lemma whenever the function declared one and
    the return contract happened to be provable — even when the lemma took
    no part in the proof (`return 0` is provable regardless of
    `@nudo:assume d <= max`). The engine now records which lemmas a proof
    actually consumed and attributes the note to those, so an unused lemma no
    longer produces a false "proved via @nudo:assume" claim. The proof
    result itself is unchanged: the note is an audit annotation, not a gate.
- 2af2bae: `nudo check` now sees assignments inside function bodies, judges generated
  segments against cross-file call sites, and points diagnostics at the
  offending directive.
  
  - `nudo:assign-mismatch` only covered module top-level assignments: the
    assignment recorder was installed around the top-level evaluation, but
    function bodies had already been evaluated (by the generalizer) before
    that, so every `$assignRecord` from a function body was dropped. Real
    code assigns mostly inside functions, so the check reported "OK" on
    functions that assign a string to a number. The recorder is now installed
    before the function loop, and repeated evaluations of the same assignment
    site are folded into one diagnostic.
  - `nudo:interface-drift` never fired when the call site lived in another
    file: the "today" evidence came only from evaluating the checked file
    itself, so a generated segment written with `--from` could not be judged
    stale. `CheckOptions.from` now carries cross-file call-site records into
    the same judgment; records are attributed to the checked file, so a
    same-named function in another module cannot pollute the verdict.
  - `nudo:assume-invalid`, `nudo:invariant-invalid`, `nudo:contract-syntax`
    and `nudo:interface-conflict` carried no position: the LSP drew the red
    squiggle at line 1 column 1 and `nudo check --json` reported
    `issues[].line: null`, even when the offending directive was on line 7.
    All four codes now report the line and column of the directive that
    caused them.
- 2af2bae: `nudo check` no longer treats "this entry was never analysed" as "this entry
  cannot throw".
  
  - **Class instance methods were invisible to the L2 entry gate.** The
    evidence collector only had a *static* method bridge (`$staticInvoke`).
    That bridge answers "unknown" — without throwing — for a method that is
    not a static method, so an instance method produced no throws evidence at
    all. A public method with an explicit `throw new TypeError()` therefore
    passed `nudo check` with exit code 0, while the same throw in a top-level
    function of the same file was reported. The class branch now also has an
    *instance* method bridge (class value → `new` with `any` constructor
    arguments → invoke), and decides static vs. instance from the class
    declaration in the source — at runtime the two cannot be told apart,
    because the static bridge reports "unknown" for a method it does not own.
    The same file's static methods and top-level functions are unaffected.
  - **A method that always throws now has an honest signature.** The
    generalisation path swallowed the throw and reported the method as
    `unknown` ("inference failed"). It now reports `never`, matching how a
    top-level function that always throws is reported.
  - **A construct the transpiler rejects no longer turns the gate green.** If
    the transpiler refuses a construct, the whole module is left unanalysed;
    the entry gate used to read that as "no may-throw evidence" and stayed
    green, so two expressions differing only by a `++` got opposite verdicts.
    The transpiler's reason for refusing is now observable, and an entry that
    could not be analysed is reported as "may throw Error" — a sound
    over-approximation, since an unanalysed entry cannot be shown to be
    total. `@nudo:throws Error` or `--ignore-throws Error` accepts it
    explicitly.
- 2af2bae: `nudo check` no longer reports an assignment that only fails a refinement
  it never carried, and no longer attaches the callee's own precision to
  every call site.
  
  - **Assignments are compared by shape.** `nudo:assign-mismatch` used to
    demand that the new value also imply every refinement the *previous*
    value carried. That refinement is usually a fact about the **caller's**
    variable, not a constraint on the binding being assigned: in `ms@2.1.3`
    the statement `str = String(str)` compares a new `string` against an old
    `string` whose refinement said `typeof text = "string"` (derived at the
    call site `parseAge("2d")`). The two have the same shape — the
    assignment is sound at runtime — yet the gate reported
    `str: assignment ⊭ existing shape` and turned
    `nudo check docs/examples/retire-real/after/src/age.js` red. The gate
    now compares the **shape** of the binding, which is what its own
    message promises: shape changes (`let n = 1; n = "str"`), missing
    members (`let a = {x: 1}; a = {y: 2}`) and element retypes are still
    reported, and conditional reassignments are still exempt.
  - **Call sites no longer report the callee's precision.** Wiring the
    call-site verification into `nudo check` also started emitting
    `nudo:partial-result` for every call whose callee had a partial or
    opaque result. That is the callee's own precision problem, not the
    call site's, and it filled the info channel with one line per call —
    it moved the documented `nudo check` summary of the troubleshooting and
    errors-versus-TypeScript guides from `0 info` / `1 info` to `1 info` /
    `2 info`. The product path no longer emits it. The code and the
    `checkCall` public API that has always reported it are unchanged.
- e424592: File-level `@nudo:` directives no longer evaporate in silence: the mock-module
  payload grammar accepts single quotes, the env payload grammar accepts
  space-separated lists, block-comment `@nudo:import` is ignored instead of
  taking effect, and an empty `@nudo:import` payload is diagnosed.
  
  - `@nudo:mock-module 'axios' from './mocks/v-axios.js'` was silently dropped.
    The two payload regexes hard-coded double quotes, so a single-quoted payload
    matched neither and the directive returned `undefined`. The mock was never
    installed, no diagnostic was raised, and the gate stayed green. Single
    quotes are now accepted (the source and the path may even use different
    quote kinds), and an unparsable payload now raises `nudo:directive-syntax`
    instead of vanishing.
  - `@nudo:env node web` was silently dropped. The payload was split on commas
    only, so a space-separated list became a single token and was filtered out;
    a bare `/// @nudo:env` tag did not even match the tag regex. Both forms
    were discarded with no diagnostic, so no environment was loaded and
    everything stayed `unknown`. Commas and whitespace are now both accepted
    (trailing comments are stripped), and a bare tag raises
    `nudo:directive-syntax`.
  - `@nudo:import` inside a block comment took effect. The text scanner
    flattened line comments and block comments into one list and dropped the
    comment kind, so a block-comment import really loaded its sidecar — the
    opposite of `@nudo:env` / `@nudo:mock-module`, which the AST channel ignores
    in block comments. Comment kinds are now kept apart: line comments take
    effect, block comments are ignored and warned about.
  - `/// @nudo:import` with an empty payload was silently discarded. The payload
    was dropped before the malformed-import scanner could see it, so the
    malformed form had no diagnostic while other unrecognised forms of the same
    directive did. The empty payload is now reported as a malformed import and
    raises `nudo:contract-syntax`.
- e424592: Function-level `@nudo:` directives now bind to the right function again: a
  statement-level JSDoc on a multi-declarator `const` binds to the first
  declarator only, an inline JSDoc on an arrow initializer binds to the binding
  name, a shadowing function no longer steals the exported function's
  `@nudo:throws`, a `static` method and an instance method of the same name get
  distinct directive scope names, and the CommonJS assignment form
  (`exports.f = function`) keeps its directives.
  
  - One JSDoc was bound to *every* declarator of a multi-declarator `const`. The
    statement-level comment was copied to each declarator's scope, so
    `const a = () => 1, b = () => 2` under `@nudo:case "shared"` produced the
    same witness twice — `nudo test` printed the case under `a` *and* under `b`.
    The statement-level JSDoc now binds to the first declarator only (the
    TypeScript ground truth); a later declarator keeps only its own inline
    comment.
  - An inline JSDoc on an arrow initializer was registered under `<anonymous>`.
    The variable-declaration branch built a scope named after the variable but
    read the *statement's* leading comments, while the inline comment sits on the
    arrow node itself — so the witness landed on the `<anonymous>` scope and
    `nudo test` printed `=== <anonymous> ===`. A declared function now has exactly
    one scope, named after its binding, and both the statement-level and the
    inline comment are visible on it.
  - A shadowing function stole the exported function's `@nudo:throws`. Directive
    scopes are looked up by name, and the first match in document order won, so an
    inner `f` inside another function took the comment block of the exported
    `f` — the exported `f` then inherited `@nudo:throws *` and the L2
    entry-may-throw gate stayed green while the function really threw. Scopes now
    carry their lexical nesting depth and a name lookup takes the shallowest
    match, which is the same function the analysis side registers.
  - A `static` method and an instance method of the same name shared the
    directive scope name `C.m`. Only one `@nudo:contract` survived and it was
    applied to both methods, so the static method's contract was reported against
    the instance method (`nudo:interface-param-mismatch`). When a class has an
    instance method of the same name, the static method's scope is now named
    `C.static.m`; the instance method keeps `C.m`, matching the name-census
    surface, which registers only the instance method on a name collision.
  - The CommonJS assignment form lost every function-level directive.
    `exports.f = function (x) { … }` has no binding name to take, so the scope
    was named `<anonymous>` and the lookup by the exported name `f` found
    nothing: the L1 contract silently did not apply (green gate), a
    `@nudo:throws` declaration did not suppress the L2 gate (red gate), and the
    `@nudo:case` witness evaporated entirely — with no diagnostic in any of the
    three cases. The CommonJS export slot (`exports.f`, `module.exports.f`,
    `module.exports`) is now used as the binding name, and the statement-level
    comment is attached to that scope.
- e424592: `@nudo:case` witnesses no longer evaporate in silence: an escaped quote in an
  argument no longer swallows the whole case, the `=> expected` part is read on
  CRLF sources, on the next line and behind a `!! throws` suffix, redundant
  brackets around the expectation are stripped, and a glued
  `@nudo:case"name"` tag is diagnosed instead of vanishing.
  
  - `@nudo:case "k" ("a\"b") => 3` was dropped entirely. The bracket scanner was
    string-aware but not escape-aware, so the `\"` inside the string ended the
    string, the bracket closed early and the whole case was discarded. What
    remained on screen was a misattributed "unclosed argument list" warning.
    Balancing now follows JavaScript escape semantics first; a string that never
    closes (not valid JavaScript) still falls back to the previous lenient
    reading, so the argument count seen by the check face and by `nudo test`
    stays the same.
  - `=> expected` was lost in a CRLF source file. The line was split on `\n` and
    the trailing `\r` stayed in the expectation text, so the expectation failed
    to parse and was dropped: the case became `[unchecked]`, the assertion never
    ran, `nudo test` exited `0` and nothing was reported. Lines are now split on
    `\r?\n`.
  - A `!! throws [Kind]` suffix on the case line was read as the expectation
    text. With the suffix before `=>` the expectation disappeared entirely; with
    the suffix after `=>` the text `1 !! throws` was parsed and rejected. The
    suffix is now stripped from the expectation expression only — the case line
    itself is never rewritten, so the function-level `!! throws` declaration
    still sees it.
  - `=> (999)` / `=> ("a")` / `=> ({ b: 1 })` never parsed, because the
    expectation kept its outer brackets while the argument side had always
    stripped them. The expectation now drops its redundant outer brackets, the
    same way the arguments do. An arrow function (`(x) => y`) is left alone.
  - An expectation on the line after `=>` was silently discarded, and an
    expectation that was written but empty was discarded just as silently. The
    value is now read from the next line, and an empty `=>` is reported as
    `nudo:directive-syntax` instead of passing unnoticed.
  - `@nudo:case"c1" (1, 2)` — no space between the tag and the name — was
    neither extracted (the extractor requires a space) nor reported (the
    diagnostic side accepted it). The case vanished with no diagnostic and
    `nudo test` ran no case at all. Both sides now share one grammar, and the
    glued form is reported as `nudo:directive-syntax`, the same way a glued
    `@nudo:mock` name is.
- e424592: Malformed `@nudo:` directives are diagnosed instead of evaporating in silence:
  an empty or glued `@nudo:assume` / `@nudo:invariant` / `@nudo:contract` /
  `@nudo:throws` now raises a syntax diagnostic, and a `!! throws` suffix is only
  read where it is actually a directive.
  
  - `@nudo:assume` with an empty payload, or `@nudo:assumed d <= max` (a space
    missing between the tag and the payload), matched no branch at all: the
    scanner returned nothing and nothing was reported. The lemma was dropped
    without a word, so the return contract fell back from "proved" to "unproved"
    and the only sign was a `nudo:unproven-return` whose text blamed inference
    precision instead of the rejected lemma. An empty or glued
    `@nudo:assume` / `@nudo:invariant` now produces a bad segment and raises
    `nudo:assume-invalid` / `nudo:invariant-invalid`; a glued or empty
    `@nudo:contract` / `@nudo:throws` raises `nudo:contract-syntax` /
    `nudo:directive-syntax`. The strict grammar is unchanged — a tag still needs
    a separating space — the loose forms are only reported.
  - `!! throws` was matched anywhere in a function's comment block, so a prose
    line ("this helper uses `!! throws`") or a case **name** that happens to
    contain that text was read as a function-level throw declaration. The
    declaration then covered every throw, `filterGateThrows` let them all
    through, and the `nudo:entry-may-throw` gate was silently switched off while
    the signature still printed `throws TypeError`. The suffix is now only read
    where it is a directive: after the argument list of a `@nudo:case` line, or
    on the continuation line of such a case. The documented case-suffix form
    (`@nudo:case "neg" (0) !! throws`) keeps working exactly as before.
  - The same glue was invisible to the inline directives of the parser package:
    `@nudo:replaceFoo x number()` matched neither the strict nor the loose
    pattern, so the whole inline directive disappeared. It now raises
    `nudo:directive-syntax`. The `@nudo:as` side keeps the behaviour already
    merged for Bug 842: a tag whose name is extended (`@nudo:asXYZ`) is not an
    `@nudo:as` directive and stays silent.
- ec0a9e4: fix(core exec/class): 派生构造器 super 通道、实例字段自有数据属性、构造器对象返回值、bind 产物可构造、Proxy construct 靶判定、super.constructor 取父类
  
  - **Bug 245**：派生类构造器未调 `super()` / 重复调 `super()` 定抛 `ReferenceError`（原生 "Must call super constructor…" / "Super constructor may only be called once"）——引擎此前无「本帧已调 super」状态通道，两者皆静默通过。状态走 `class/declare.ts` 的**模块级 WeakMap 侧表**（不改公共类型；`class/super.ts` 的 `$super` 标记 + `constructClass` 终判）。
  - **Bug 247**：实例字段落地改走 **CreateDataPropertyOrThrow** 语义（自有数据属性，**不**沿原型链派发 setter）——父类同名 getter/setter 不再拦截字段落地（此前 getter-only 假抛 `TypeError`、setter-only 把字段写穿到父类 setter）。
  - **Bug 250**：宿主构造器 / 可构造 fn Abs 的返回值判定放宽为「是 Object 就用它」（`obj|arr|tuple|fn|brand|eff`）——构造器返回数组 / 函数不再被静默换回 `this`。
  - **Bug 253**：`Function.prototype.bind` 产物**可构造**——原生 `new (f.bind(thisArg, ...bound))()` 走目标的 `[[Construct]]`（新实例 + 绑定实参前置 + `this` = 新实例）；构造 facet 走 `class/declare.ts` 的**模块级 WeakMap 侧表**（不改公共类型 `AbsFnImpl`）。
  - **Bug 257**：`$new` 的 Proxy 分支先判 **IsConstructor(target)**——靶不可构造时定抛 `TypeError` 且**不派发** construct 陷阱（此前陷阱照常派发、副作用发生、构造"成功"）。
  - **Bug 266**：`super.constructor` 取**父类构造器**（父类值注册表）——此前回落内置 `Object`（`Sub.who() => "Object"`、`super.constructor === Base` 假 false）。
- ec0a9e4: fix(core): 族 03 exec/class 分片 E2——244 / 258 / 263 / 264 / 1035 / 1041
  
  - **244** 原型 / 实例上的方法**写**（`A.prototype.m = fn` / `a.m = fn` /
    `this.m = fn`）此前在**派发面**被完全忽略 ⇒ monkey-patch 静默失效（跑的还是
    注册表里的旧方法体；写成非函数也不抛）。派发面改为按原生查找序
    own → prototype 查「实例自有槽 / 原型链数据槽」，命中即按用户写的值调用，
    非函数则定抛 TypeError。
  - **258** `Function.prototype.apply` 的 **array-like** 实参此前只折 1 个未知
    实参 ⇒ 实参面塌陷（`f.apply(null,{length:2,0:1,1:2})` 原生传 2 个）。改为按
    `length`（字面量）逐下标取实参，缺席下标折 undefined；length 抽象仍保守
    折 unknown。
  - **263** union 方法分派的成员判据此前**只认 `string`**（`method` 形参根本没被
    使用）⇒ number / boolean / bigint / symbol 成员上的方法（toFixed /
    toPrecision / toExponential …）在 union 上一律被判「missing」⇒ 成员被提前
    排除、值域塌成 unknown + 诊断点名错成员；反过来 string 成员被无条件放行 ⇒
    string 上不存在的方法也被判「有」。判据改为按各 prim 类型的**真实原型方法
    表**判定，被判「确定没有」的成员按原生记 TypeError may-throw（该分支定抛）
    并跳过该成员。
  - **264** 内建命名空间对象上调用**不存在**的静态方法（`Math.clamp` /
    `JSON.foo` / `Object.foo` …）此前回落 unknown 且**不记 throws** ⇒ L2 门禁
    假绿（引擎声称不可能抛，原生恒抛 TypeError）。改为定抛 TypeError；成员
    存在但不是函数（`Math.PI()`）同抛；成员存在且引擎未建模仍保守折 unknown。
  - **1035** 类值接收者（`A.m()`）的派发此前**先查实例方法表** ⇒ 同名 static +
    实例方法并存时跑错方法体、抛错方向双向反转。改为类值接收者先查静态面
    （静态方法表 → 类值自有槽 → 内建父构造器 → 静态访问器），静态面确无该
    成员时定抛 TypeError（原生 `A.m is not a function`）。
  - **1041** 摘下的一等方法值（`const f = A.m`）在同名 static + 实例方法并存时
    **定抛 TypeError**（原生正常返回）⇒ L2 门禁假红。方法值的**来源侧**
    （static / inst）随值传到派发面（`protoMethodDispatch` 的 origin 参数），
    摘下调用按来源侧定方法体，不再「不可判」。
- ec0a9e4: Borrowed `String.prototype` and `Error.prototype` methods no longer throw
  where the language does not, and borrowed `Array.prototype` methods now
  follow the spec on non-array receivers.
  
  - The brand-check table treated the whole `String.prototype` as
    brand-checked, so every one of its 30 generic methods threw a `TypeError`
    when borrowed onto another value (`String.prototype.toUpperCase.call(1)`
    is `"1"` natively). Only `toString` and `valueOf` really require a
    `String` receiver; the rest are generic (`RequireObjectCoercible` plus
    `ToString`) and are now dispatched on the coerced receiver.
  - `Error.prototype.toString` is an ordinary method: it reads `this.name`
    and `this.message` and has no brand check. Borrowing it onto a plain
    object threw a `TypeError` instead of returning `"X: y"`. The error
    family no longer takes part in the brand check, and the generic
    implementation is used for object receivers.
  - The `Array.prototype` mutators (`push`, `pop`, `shift`, `unshift`,
    `splice`, `sort`, `reverse`, `fill`, `copyWithin`) threw a `TypeError`
    on every primitive receiver. Only a string receiver throws, because
    `ToObject("ab")` has a non-writable `length`; every other primitive
    becomes an ordinary extensible object, so `push.call(5, 1)` is `1` and
    `pop.call(5)` is `undefined`.
  - `Array.prototype.concat` spread the receiver even when it was not an
    array, so `concat.call("ab")` produced two elements instead of one. The
    spec only copies the receiver's elements when `IsArray(O)` holds;
    otherwise the receiver is appended as a single element.
  - `sort`, `reverse`, `fill` and `copyWithin` operate in place and return
    the receiver, but a non-array receiver was materialized into an empty
    array. They now return the receiver itself.
  - `Array.prototype.with` always throws a `RangeError` on a primitive
    receiver, because the receiver's length is `0` and the index is out of
    range. The engine reported no throw at all, so the L2 gate reported a
    false green.
- ec0a9e4: fix(core): 数组方法族六处原生语义偏差（Bug 248 / 254 / 255 / 270 / 1040 / 1051）
  
  - Bug 248：HOF 回调族（forEach/map/filter/reduce/reduceRight/some/every/
    find/findIndex/findLast/findLastIndex/flatMap）逐位读**当前容器**（原生
    `Get(O,k)` / `HasProperty(O,k)` 逐步现读），不再用进体前快照的元素表；
    `for..of` 走数组迭代器的 **live 视图**（`next()` 每步重读长度）⇒ 体内变异
    对后续迭代可见。
  - Bug 254：mutator 家族（push/pop/shift/unshift/splice）的**泛型接收者**
    （数组样对象 `{length, 0: …}`）写面按 spec 落地（`Set(O,"length",n)` /
    `CreateDataPropertyOrThrow` / `DeletePropertyOrThrow`），不再静默丢弃写入；
    不可判定形态（open obj / 抽象 length / 访问器侧表）记 may-throw 后不写。
  - Bug 255：`Array.prototype.fill()` **零实参**不再整条跳过（原生把整条数组
    填成 undefined、length 不变）；缺省 value 取「确定 undefined」。
  - Bug 270：`toSpliced` / `splice` 的删除窗口走同一实现（spliceWindow）——
    `toSpliced()` 零实参 ⇒ start 缺省 ⇒ 不删；`toSpliced(0, undefined)` ⇒
    skipCount 在场（undefined ⇒ 0）⇒ 不删（此前把整条数组删空）。
  - Bug 1040：`includes(searchElement, fromIndex)` 补 fromIndex 校验（bigint /
    symbol 确定 TypeError）⇒ L2 `nudo:entry-may-throw` 门禁不再假绿。
  - Bug 1051：`lastIndexOf(x, undefined)` 的起始下标按原生取 0（fromIndex
    缺省 ⇒ len-1；显式 undefined ⇒ 0）——fromIndex 引入「缺省 / 显式
    undefined / 数值」第三态（`toIOIArg`）。
- ec0a9e4: fix(core): 字符串 / 正则方法族的 4 处语义偏差（族 03 Bug 249 / 251 / 252 / 1042）
  
  - **249** `String.prototype.matchAll` 的结果补上**迭代器协议面**（原生 RegExp String
    Iterator）：`next`（按游标推进，耗尽 → `{value: undefined, done: true}`）、
    `@@iterator`（返回自身）、`@@toStringTag`（`"[object RegExp String Iterator]"`）。
    此前只挂 brand 名 + 元素侧表 ⇒ `typeof it.next` 折 exact `"undefined"`
    （wrong-exact）、`it.next()` 折 unknown。协议槽按原型语义建模（internal 槽：
    `Object.keys` 空 / `hasOwnProperty` 假 / `in` 真）。
  - **251** `toLocaleString` / `toLocale*` 家族的**值**与**locales 实参校验**：
    number 臂此前把 `toLocaleString` 重定向成宿主 `toString` ⇒ 丢千分位 / `-0` /
    指数形态（`(1234567.5).toLocaleString()` → `"1234567.5"`，原生
    `"1,234,567.5"`）；三臂（number / bigint / 字符串 `toLocaleUpperCase|
    toLocaleLowerCase`）均不校验 locales 实参 ⇒ `null`（原生 TypeError）、非法
    language tag（原生 RangeError）全不抛 ⇒ throws 域折 never（假 no-throw）。
    现改走宿主 ICU 路径 + `CanonicalizeLocaleList` 同款校验。
  - **252** `String.prototype.search` / `match` / `matchAll` 的**无效字符串模式**：
    模式编译失败此前被 `catch { return undefined }` 吞成「本臂不接管」哨兵 ⇒ 回落
    抽象臂 ⇒ **throws 域折 never**（假 no-throw，L2 门禁假绿）。现按 RegExpCreate
    步 2 定抛 **SyntaxError**（字面量模式 ⇒ 编译结果运行时同款），抽象接收者路径
    同步补判定。
  - **1042** `charAt` / `charCodeAt` / `codePointAt` / `at` **没有第二实参**（元数 1）：
    此前与 `slice` / `substring` / `substr` 同 case 分支且无条件校验 `args[1]` ⇒
    `"abc".charAt(0, 1n)` 凭空判「必抛 TypeError」（原生正常返回 `"a"`）⇒ L2 门禁
    假红。现按各方法**真实元数**分流校验。
- ec0a9e4: Static fields now shadow inherited static methods, and calling a method that
  does not exist on an array or a built-in object throws instead of silently
  succeeding.
  
  - A derived class that declares `static m = 2` now owns that member: `B.m`
    reads `2` and `B.m()` throws `TypeError`, like it does natively. The
    static-method lookup only consulted the method registry and walked the
    `super` chain, so the inherited `A.m()` was called instead and the
    own static field was ignored. The lookup now checks the class value's own
    static slots first, matching the native own-then-prototype order.
  - Calling a method that does not exist on an array or on a built-in object
    (`[].missing()`, `new Map().missing()`) threw nothing and was not even
    recorded as a possible throw, so the L2 gate reported a false green. The
    missing-method check now covers arrays and built-in objects: both
    prototype surfaces are closed, so a name outside them is provably absent
    and the call throws `TypeError`, consistently with the class-instance
    branch.
- 0366b6d: Calling a class without `new`, calling a proxy whose target is not callable,
  calling a proxy at all, and calling an unknown value now behave like the
  runtime does.
  
  - A class value (a `class` declaration or a class expression) only has a
    `[[Construct]]` slot. Calling it as a plain function threw a `TypeError`
    natively ("Class constructor A cannot be invoked without 'new'"); the
    engine folded the call into `unknown` and did not record a `may-throw`, so
    `nudo check` reported the entry as never throwing.
  - A proxy only gets a `[[Call]]` slot when its target is callable. A proxy
    over `{}`, `[]` or a class therefore throws a `TypeError` natively; the
    engine treated every proxy as callable and reported "never throws".
  - A proxy call never reached the target and never dispatched the `apply`
    trap: the trap name was missing from the proxy trap table, so trap
    side effects were dropped and the result was always `unknown`. The `apply`
    trap is now dispatched with the native argument order
    `(target, thisArg, args)`, and a proxy without an `apply` trap falls back
    to the target's own call.
- 0366b6d: Proxy traps now reach the enumeration and extensibility faces.
  
  - `Object.isExtensible(proxy)` dispatched no trap at all: the `isExtensible`
    trap was missing from the handler lookup table, so the call always folded to
    a definite `true`. A proxy whose trap reports `false` while its target is
    still extensible makes the native engine throw a `TypeError` (the
    extensibility invariant is violated), and the trap's own side effects were
    dropped as well. The trap is now dispatched, its result is coerced with
    `ToBoolean`, and a mismatch against the target's real extensibility raises
    the `TypeError` the native engine raises. The target's real extensibility
    follows `Object.preventExtensions` / `Object.freeze` on the proxy, which
    freeze the *target* in the native engine.
  - `for (const key in proxy)` enumerated the **target's** own enumerable keys
    and ignored the `ownKeys` trap, so it produced an exact but wrong key
    sequence. The enumeration now goes through `[[OwnPropertyKeys]]` (the
    `ownKeys` trap, including the spec's invariant checks — duplicate entries or
    a missing non-configurable target key raise a `TypeError`) and then filters
    the result by enumerability through `[[GetOwnProperty]]`. The key order is
    the trap's order, as in the native engine.
- 0366b6d: Family 04 (core execution / entry), shard C — fixes for bugs 273, 274, 275,
  276, 277, 280, 287 and 289.
  
  - **Bug 273**: an `@nudo:mock <name>` whose name collided with a **module-level
    binding** made the whole file fail to evaluate. The env/mock injection
    unconditionally prepended `let <name> = …`, while the import rewrite emits
    `let <name> = …` for the same name, so `new Function` raised a
    `SyntaxError` (duplicate declaration). The file then degraded to
    fail-closed `unknown` and `nudo check` exited `0` — a green gate over a file
    that was never analysed. Injection now skips names that are already bound at
    module level (module-level binding wins), and a mock that targets an
    **imported** binding is applied by rewriting that import binding to read the
    mock value (the mock overrides the import), so `@nudo:mock` keeps working
    instead of being silently dropped.
  - **Bug 274**: `@nudo:mock Math` / `JSON` / `Date` / `Promise` … were silently
    ignored. Mocks and env globals shared one injection table, and the merged
    key set was filtered with the **env-only** "do not shadow host intrinsics"
    skip list (`ENV_SHADOW_SKIP_GLOBALS`), so every mock whose name was on that
    list was dropped before injection — the user believed the mock was in effect
    while the host intrinsic answered. The skip list now applies to **env
    globals only**; mock keys are not filtered (a mock value is an `Abs` with no
    host object identity to preserve — shadowing the host global is the point of
    a mock).
  - **Bug 275**: the optional `require` form (`try { d = require(a) } catch (e)
    { d = require(b) }`) missed the `cjsMain` branch, so a module shaped
    `module.exports = X` was returned as a **namespace** instead of `X` itself —
    the plain `require` and the optional `require` disagreed on the shape of the
    same module. Both paths now share one value resolution.
  - **Bug 276**: `require()` of a module that cannot be resolved returned a plain
    `unknown` value instead of throwing, so the user's `catch` arm was dead code
    and the engine claimed "does not throw" — the `nudo:entry-may-throw` gate
    under-reported (a missing module was diagnosed as `nudo:module-missing` while
    the runtime said "no throw"). A missing module now throws a `NudoThrow`
    carrying an `Error` brand (same class as the native `MODULE_NOT_FOUND`), so
    the `catch` arm is live and an uncaught one is reported honestly. The
    **load-time** case (a `require` executed while the module body is still being
    evaluated) keeps the previous degradation: natively it means "the module
    cannot be loaded", and throwing there would fail the whole file closed
    (every export collapses to `unknown` ⇒ green gate over an unanalysed file);
    the missing module is still reported by the `nudo:module-missing` diagnostic.
  - **Bug 277**: in a CommonJS module the top-level `this` was `undefined`
    instead of `module.exports`, so `this.x = v` always threw a `TypeError` and
    the whole module failed to evaluate (green gate over a file that was never
    analysed). The top-level `this` is now bound to the module's `exports` object
    (`=== module.exports`), so `this.x = v` is visible through `module.exports`
    exactly as in Node. ESM sources keep `undefined` (the native ESM semantics).
  - **Bug 280**: `export const a = …, b = …` only exported `a` — the second
    declarator was missing from the export table, so `b` was not an export, its
    signature collapsed to `unknown` and cross-module imports of `b` were
    `unknown` as well. The transpiled output of a multi-declarator export is
    byte-identical to that of an independent declaration plus an independent
    export (the transpiler only prefixes the first declarator with `export `),
    so the remaining declarators are now recovered from the **source AST** and
    merged into the export-name set.
  - **Bug 287**: the export-name recovery regexes used the ASCII-only `\w`, so
    any exported name containing `$` or a non-ASCII character was dropped
    entirely: the function was never analysed, its signature collapsed to
    `unknown` and a bogus `nudo:unknown-inference` was appended — the
    `nudo:entry-may-throw` gate went green on a file that did throw. The capture
    groups now accept JavaScript identifiers (`$`, `_`, Unicode), and the same
    pattern source is shared with the `export * as` rewrite.
  - **Bug 289**: `export * as "<name>" from "…"` (the ES2022 arbitrary module
    namespace name) was not rewritten, so the statement leaked into the
    transpiled output, `new Function` raised a `SyntaxError` and the whole
    module failed to evaluate — every export was silently emptied and the L1 gate
    went green. The namespace re-export rewrite now accepts a string literal
    name in addition to an identifier.
- 0366b6d: `structuredClone` now models its own argument contract instead of inheriting
  the generic "abstract argument may throw" fallback.
  
  - The host-global literal guard recorded a `may throw TypeError` (with a
    "Symbol coercion" cause) for **every** abstract argument. That reasoning
    only holds for host functions that coerce their argument (`parseInt`,
    `Number`, `decodeURIComponent`, `btoa`, …): `structuredClone` runs the
    structured clone algorithm and never coerces its argument. Every cloneable
    shape — plain object, array, `Date`, `Map`, `Set`, `RegExp`, `ArrayBuffer`,
    typed arrays, class instances — was therefore reported as possibly throwing
    although the native engine clones it silently, and the CI gate (`L2`
    `nudo:entry-may-throw`) turned legal code red. Cloneable shapes no longer
    record a throw.
  - The shapes the native engine really rejects — functions, `Symbol`,
    `WeakMap` / `WeakSet` / `WeakRef`, `Promise`, generators, and objects
    carrying a function-valued property — were reported as `TypeError`, while
    the host throws a `DOMException` whose name is `DataCloneError`. The throws
    face now carries `DataCloneError`, so `@nudo:throws DataCloneError` is
    accepted and the diagnostic text matches the host.
  - The argument contract is classified by the **shape** of the argument (never
    by feeding an abstract value into the host): primitives and cloneable
    containers are cloneable, `fn` / `symbol` / `eff` / the `Weak` family are
    not, and an unconstrained (`any`) argument still honestly records a
    `DataCloneError` may-throw.
- 0366b6d: Family 04 (core execution / entry), shard E — fixes for bugs 990, 1031 and 286.
  
  - **Bug 1031 (core)**: an `export { … };` specifier statement placed **before** a
    class declaration made every method of that class collapse to `unknown`.
    `ctorParamCountOf` treated the specifier statement as a declaration and
    dereferenced `declaration.type` on a `null` declaration, raising a
    `TypeError` inside the class-method bridge. The bridge swallowed the error
    in an empty `catch {}`, so the method signature silently degraded to
    `unknown` and picked up a misleading `nudo:opaque-result` diagnostic. Worst
    of all, a violated return-type contract on such a method was downgraded from
    an **error** to a **warning**, so `nudo check` exited `0` and let the
    violation through. The null declaration is now skipped explicitly, and the
    bridge distinguishes an internal failure from a failed evaluation run
    instead of swallowing it silently. The behaviour no longer depends on the
    order of the `export { … };` statement.
  - **Bug 990 (core)**: `collectAbsExports` decided between the re-export branch
    and the local-export branch by testing whether a module table was supplied at
    all. With no module table, `export { a } from "./m.js"` was handled as a
    local export and invented a named export, and `export { default } from
    "./m.js"` invented a `default` export — the very existence of a `default`
    slot is protocol-level information, so consumers were told the module has a
    default export it does not have. The branch now only looks at whether the
    statement has a source: an unreachable source yields no export slots at all,
    matching the "module table present but module missing" case. `bindImports`
    also resolves `import { default as d } from "./m.js"` through `mod.default`,
    so it now matches `import d from "./m.js"` instead of binding `unknown`.
  - **Bug 286 (service)**: call records for namespace member calls
    (`ns.helper(…)`, both ESM `import * as ns` and CJS `require`) only carried the
    member name, never the receiver. The attribution side splits the callee name
    on a dot, so the split never happened: `targetModule` / `targetExport` stayed
    empty, the record was dropped by the matching side, and the **error-level**
    `nudo:interface-domain-exceeds` gate never fired for out-of-domain calls
    across a namespace import. Such records now carry the receiver's local
    binding name (`ns.helper`), the same shape class member calls already use
    (`Brand.method`), and a CJS `require` binding is registered as a namespace
    import. Ordinary calls (local functions, named imports, host globals) keep
    their existing record names.
- 0366b6d: `@nudo:pure` now memoizes by **value** instead of by **variable identity**.
  
  - The memo key was built from the argument's *term* — the identity of the
    variable the argument was read from — not from the argument's value. Every
    call that read the same variable collapsed onto one cache entry, so
    rebinding that variable to a different value still hit the previous entry
    and returned a **stale result**. On the product path (`_memoize` marker on
    a host function) `use()` returned `"2,2"` where the runtime returns
    `"2,4"`.
  - The memo key is now derived from the value: literal values use the literal
    itself, and objects/tuples are compared by their slot and element content.
    Rebinding a variable to a different value invalidates the cache entry and
    the call is recomputed; two different variables holding the same value share
    one cache entry, which is what memoizing by value promises.
  - Arguments whose value cannot be decided (functions, class instances, open
    objects, promises, primitives without a literal value) are **not** cached at
    all: the engine rather misses a cache hit than computes a wrong one, since
    a wrong hit is exactly the stale value this fix removes.
  - The call-budget and cycle-detection keys keep their previous
    *call-identity* meaning; only the pure-memo channel uses the new
    value-based key.
- 0366b6d: Importing an environment module by its default name now infers the same type
  as importing it as a namespace.
  
  - `import fs from "node:fs"` bound to nothing, because the environment module
    table only carried the named exports and had no `default` slot. The import
    folded to `unknown`, every exported function of that file degraded to
    `unknown`, and the check reported a misleading `nudo:unknown-inference`
    warning (the binding was never connected; nothing failed to infer) while
    still exiting 0. Importing the very same module as `import * as fs from
    "node:fs"` was judged normally, so one import semantics produced two gate
    verdicts.
  - Environment modules are CommonJS interoperability modules: Node's default
    export for `node:fs` is the module object itself, with the named exports on
    it. The environment module table now carries that `default` slot (the
    namespace of the module) and marks the module as an interoperability
    module, and the default-import binding has a single source of truth: the
    `default` slot when present, the namespace for an interoperability module
    that has no `default` slot, `unknown` otherwise.
  - Ordinary user modules are untouched: a module table without a `default`
    slot still binds a default import to `unknown` rather than falling back to
    the namespace.
- ec0a9e4: fix(core): 族 03 接线 —— mutator 在端到端路径上就地改接收者（Bug 254）
  
  `Array.prototype.push.call({ length: 0 }, 5)` 原生会就地写接收者
  （`o.length` 变 1、`o[0]` 变 5），但引擎此前把数组样接收者**物化成副本**再派发
  mutator ⇒ 写入落在副本上（返回值对、写面丢）。
  
  修法：mutator 家族在闭对象数组样接收者上改走**原接收者**
  （`invokeArrMethod` 的泛型接收者臂 → `$arrMutContainer` → `mutateArrayLike` 就地写），
  其余读方法保持物化通道。
  
  同批把 `shift` 臂的空元组分支对齐 `pop` 臂（0-tuple 移出 `undefined`，
  此前落到泛型接收者臂折 `unknown`）。
  
  新回归钉 `core-bug-254-mutator-arraylike-wiring.test.ts`（端到端 6 例）。
- c325a10: fix(core): `String.prototype.matchAll(<非 RegExp 实参>)` 不再折**确定**
  TypeError（Bug 449）
  
  - ES2023 规定：只有「实参**确定是 RegExp** 且其 flags **确定不含 `g`**」
    才抛 TypeError；实参确定不是 RegExp 时走
    `RegExpCreate(ToString(pattern), "g")`（`g` 由算法自补）⇒ 返回**迭代器**。
    此前这条「无 `g` ⇒ TypeError」的判定被错误推广到**所有非 RegExp 实参**
    ⇒ `"abc".matchAll("b")` / `matchAll(1)` / `matchAll()` / `matchAll(null)`
    全部被折成 `never` + `throws: TypeError`（假抛 ⇒ L2 `entry-may-throw` 假红）。
  - 现在：字面量接收者 + 字面量 pattern 走 `new RegExp(ToString(pattern), "g")`
    **真迭代**（迭代项是 `RegExpExecArray` 匹配数组，不是字符串）；抽象接收者 /
    抽象 pattern 走抽象臂 ⇒ 迭代器（元素域保守 unknown，迭代器协议面齐），
    **不抛** TypeError。
  - 非法模式仍是**确定 `SyntaxError`**（`"abc".matchAll("(")`），不得回落成
    「本臂不接管」哨兵（否则 throws 域折 `never` ⇒ 假 no-throw）。
  - 未变：实参确定是 RegExp 且确定无 `g` ⇒ **仍**确定 TypeError
    （`"abc".matchAll(/b/)`）；`Symbol` 实参仍确定 TypeError。
- c325a10: fix(core): 解析入口 / 依赖指纹 / 泛型 α 绑定三条根因收口（Bug 451 / 452 / 453）
  
  - **Bug 451 —— `.ts` 尖括号类型断言不再整文件解析失败**：
    `packages/core/src/algebra/parse-source.ts` 的 `parseUncached` 对**所有**源一律
    `["typescript", "jsx"]`（`parseSource` 拿不到文件名）⇒ Babel 在 TS+JSX 双插件下
    把 `<` 起始的表达式**优先**按 JSX 解析 ⇒ `.ts`（非 `.tsx`）里**合法**的
    `<T>x` 尖括号类型断言让**整个文件**解析失败（`check` / `test` / `export` /
    `migrate strip` 全废，tsc 对同一份源 `exit 0`）。
    修法（路线 A，单文件 / 零调用面改动 / `parseSource` 签名不变 ⇒ 公共 API 冻结面
    零变更）：解析**硬失败**时去掉 `jsx` **重试一次**；重试也失败则报**首次**错误。
    插件集不随调用方变化 ⇒ AST LRU 缓存键（mode + source）**不动**、无串味。
  - **Bug 452 —— 依赖指纹不再漏「仅副作用 import」**：
    `packages/core/src/algebra/load-deps-fp.ts` 的 `extractAllLoadSpecs` 用**正则**抽
    说明符、模块图用 **AST** 抽 ⇒ 两者对「仅副作用 import」（`import "./setup.js";`）
    与「模板字符串 `require(\`./tpl.js\`)`」的判断**不一致** ⇒ 指纹**低估**真实依赖集
    ⇒ 磁盘缓存键不含该依赖的内容 ⇒ 依赖改了而键不变 ⇒ `nudo check` 继续吐**上一次的
    陈旧签名**（文件头「more misses, **never a stale hit**」承诺被证伪）。
    修法：指纹的说明符抽取**并入 AST 侧**（与模块图同口径：import / export-from /
    `require` / `require.resolve` 的可折叠静态字符串）⇒ **正则集 ∪ AST 集** ⇒
    只多 miss（保守），绝不陈旧命中；AST 解析失败时正则集仍在 ⇒ 不引入新的低估。
  - **Bug 453 —— 收割的泛型函数在调用点绑定类型实参**：
    `packages/core/src/algebra/hof.ts` 的 `bindTypeVars` 只做**同 kind** 配对 ⇒
    harvester 把 `T[]` 建成 **`arr`**（元素 = α var）、引擎把**数组字面量**建成
    **`tuple`** ⇒ α **永不绑定** ⇒ 返回值落 `any` ⇒ 参与算术即「抽象操作数强制转换」
    ⇒ 记 may-throw ⇒ **L2 假红**（tsc `exit 0` 的合法代码被门禁判红）。
    修法：加**跨 kind 臂**（`arr` 形参 × `tuple` 实参 ⇒ 取首元素；
    `tuple` 形参 × `arr` 实参 ⇒ 取 arr 的元素类型）。
    ⚠ **同 kind 臂排在前** —— `hof-relation.test.ts` 的既有用例
    「deep α: `T[]` param binds T from `number[]` arg (lodash-style)」**保持绿**。
  - 未变：core 公共 API 冻结面**零新增导出**（`parseSource` 签名不变、
    `extractAllLoadSpecs` / `loadModuleDepsFingerprint` 只改内部实现）。
- e2880fd: 族 06 收口接线（2）：合取读侧看不穿嵌套 `and` ⇒ 入口契约里的事实被静默丢弃。
  
  - **入口 Φ 的嵌套合取**：入口契约谓词逐条进 Φ，而每条谓词本身可能是合取
    （`and(typeof x, ge(x,0))`）。旧口径用裸 `{op:"and",args:[…]}` 合成 Φ ⇒
    Φ = `and(and(…), and(…))` ⇒ 内层原子对合取读侧（`buildCtx` /
    `collectBoundsFromPhi` / `impliesNotTypeof` …）**不可见** ⇒ Φ 里的事实被
    静默丢弃。合成改用 `and()`（展平一层），合取读侧改为**递归展平** ——
    合取可结合，`and(and(A,B),C)` ≡ `and(A,B,C)`。
  - **可观测后果**：`max === 0 ? 1 : 1 - d/max` 这类形态，在契约声明
    `max >= 1` 时本可证明 `max === 0` 不可达 ⇒ 死臂剪掉 ⇒ 签名是
    `sim(d: number, max: number) => number`。Φ 嵌套后证不出 ⇒ 死臂留下 ⇒
    签名退化成 `=> 1 | number`（多出一个恒被契约排除的臂）。
  - 展平是**读侧**修正：不动任何已构造谓词的形状 ⇒ 展示串 / 谓词相等判定 /
    缓存键零漂移。
- e59c991: Type renderings no longer read as the wrong type, and `nudo check --what-if
  --target` prints a real return domain instead of `?`.
  
  - A function type inside an array or a union is now grouped with
    parentheses. `formatShape` rendered an array of functions as
    `(number) => number[]`, which TypeScript reads as "a function returning
    `number[]`" rather than "an array of functions", and rendered a union of a
    function and a number as `(number) => number | number`, where the `|` binds
    to the function's return type. The `.d.ts` renderer already grouped both,
    so the two renderers disagreed about the same abstract value. Function
    members and function elements are now parenthesized; other member kinds are
    unchanged.
  - `nudo check --what-if --target <function>` printed `() => ?` for the
    targeted function: the top-level binding's abstract value carries no
    return type, while the signature table reads a different abstract value.
    The target now takes the function's real return domain, so the two faces
    agree; the `?` placeholder itself is unchanged.
- e59c991: Type guards now keep the structural obligations the type actually carries.
  
  - A branded value (`Date`, `Map`, …) was projected as "is an object", so
    `{}`, `[]` and `new Map()` passed a guard that was supposed to accept a
    `Date`. The guard now checks the brand identity
    (`instanceof Reflect.get(globalThis, "<Brand>")`); a brand whose constructor
    is not a global is let through, matching the standard-schema face.
  - A required object slot was only checked through its value guard, so a slot
    whose value is unconstrained (`any()` / `unknown`) lost its "the key must
    exist" rule entirely, and a slot whose value domain contains `undefined`
    could not tell a missing key from an explicit `undefined`. The existence
    rule is now an independent clause, and the object check no longer accepts
    arrays.
  - A length bound (`string().length(3)` / `max(3)` / `min(2)`) was dropped
    from the guard, so every string passed. Length bounds are now projected as
    `value.length` comparisons.
- e59c991: Inlay hints now show readable return types instead of engine-internal text.
  
  - The return hint of an arrow function with an expression body was anchored at
    the **start** of the returned expression, so the annotation was pushed
    between `=>` and the expression and split the source line
    (`const arrow = (v) => : v * 2  v * 2;`). Block-bodied functions are
    unchanged (the hint still sits right before `{`); for an expression body the
    hint is now anchored at the **end** of the expression, the same place
    TypeScript puts its own return-type hint.
  - The return hint could show the engine's internal abstract variable id
    (`len#0`, minted by a process-wide counter), which is neither a type the
    user wrote nor reproducible across recomputations. Internal length ids are
    now shown as the stable, readable `len`.
  - A literal `-0` was rendered as `0`, and because the union members were
    de-duplicated with a key that did not distinguish `-0` from `0`, one of the
    two union members was dropped entirely (`0 | -0` displayed as `0`). Literal
    text and the de-duplication key now follow the repository's canonical
    literal rendering, so `-0` survives and both union members are kept.
- e59c991: String unions are now concatenated member by member, and generated line
  comments no longer carry a block-comment escape.
  
  - A value that is one of several string literals was concatenated as if the
    literals were one piece of text. `("a" | "b") + "!"` was reported as the
    single string `"ab!"` — a value no call can produce, because the real
    answers are `"a!"` and `"b!"`. The same happened to `` `v=${x}` ``, which
    was reported as `"v=ab"`. A union now keeps its members apart while it is
    converted to text, and the two sides are combined member by member, so the
    result is the union `"a!" | "b!"`.
  - The comment cleaner escaped the end of a block comment everywhere it was
    used, including inside `//` line comments, where it has no meaning. The
    contract draft printed by `nudo contract --draft` — the text a user is
    asked to copy into the sidecar — showed `/* no evidence — tighten *\/`
    instead of `/* no evidence — tighten */`. Line comments now keep the text as
    it is; a line break inside a comment is still flattened, so a comment can
    never spill out of its line. Block comments (the JSDoc in the emitted
    `.d.ts`) still escape it, because there the escape is what keeps the
    comment from ending early.
  
  - **Member results are combined with the engine's existing "same primitive"
    rule** (`joinValues`), not as a raw union. Two *literal* members still form an
    enumeration (`"a!" | "b!"`), but a literal combined with a same-primitive arm
    that carries no narrowing evidence collapses to that primitive — the same
    rule the rest of the algebra uses. Without it, a union member whose rendering
    is already `string` would sit next to a literal and print as
    `"NaN days" | "NaN day" | string | …`: harder to read than the type it
    describes, and inconsistent with the signature the same function has
    everywhere else (`formatAge(durationMs: number) => string`).
- e59c991: `nudo check --json` no longer ships the engine's internal variable ids, and its
  signatures now match the ones printed on the terminal.
  
  - The machine-readable signature fields rendered the abstract value's `term` /
    `pred` unconditionally. Those terms mix in the engine's internal variable
    ids (`len#0`, `len#2`, …), which are minted by a **process-wide counter**, so
    the id a file got depended on the file's position in the command line.
    Checking three identical files gave `len#0` / `len#2` / `len#4`, and swapping
    the order swapped the ids — the JSON payload of a single file was a function
    of its argument position rather than of its contents. The internal ids are now
    replaced by a **stable name** (`len#2` → `len`), so the abstract term and
    predicate evidence survives while the drifting number is gone.
  - `signatures[].display` is now rendered with the same `formatShape` projection
    the terminal uses, so the machine face and the human face of one command
    agree: `nudo check` prints `f() => number` while `--json` used to report
    `number = len#0 where len#0 ≥ 0 #path` for the very same function. The
    confidence marker and the branch-join note are still available — through the
    `conf` field and the `detail` / `abs` fields.
- e59c991: Regression pin for a `__proto__` object-slot projection defect that was
  **already fixed** in an earlier release (family 17 / Bug 606) — this changeset
  only adds the guard test, there is no behaviour change.
  
  An object slot named `__proto__` used to be swallowed by the contract
  projection layer: the field table was a plain object, so assigning the key hit
  the `Object.prototype.__proto__` **prototype setter** instead of creating an own
  property, and the key silently vanished from the projected shape (the zod
  artefact lost the field). The rendering layer had the same hole.
  
  Both are closed: the projected field table is now a **null-prototype** object,
  and `formatObjectKey` writes `__proto__` as a **computed key**
  (`["__proto__"]`), which is an ordinary own property.
  
  The new pin locks that behaviour in place:
  
  - `formatObjectKey("__proto__")` returns `["__proto__"]`, never a bare
    `__proto__` key.
  - The projected field table has a `null` prototype and `__proto__` shows up as
    an **own** key (`Object.hasOwn`), so the prototype setter cannot swallow it.
  
  One related residue is **not** fixed here and is filed separately: zod v4
  assigns `["__proto__"]` back onto the parsed result through `[[Set]]`, which
  triggers the prototype setter, so the **parsed** value still loses the key.
  That is zod's own runtime behaviour, outside Nudo's projection and generation
  responsibilities.
- 3d79864: fix(core): 族 65 · core 剩余 6 条精度债收口（BC #28 / #44 / #45 + 族 62 的 3 条）
  
  本片收掉 core 侧最后 6 条精度债（台账 `#28` / `#44` / `#45` + 族 62 的
  `Intl.Collator` / `cause` 继承槽 / 类型化数组元素值），全部**对拍 node
  v26.10.0 原生**后落码：
  
  - **BC #44 · `Object.getOwnPropertySymbols` 的自有 symbol 键面**
    （`builtins/object/methods.ts`）：引擎把 symbol 键投影成 `"@@X"` 槽
    （`Slot.symbolKey` 标记）⇒ **闭**对象的自有 symbol 键集可精确列举 ⇒ 折
    精确元组；原生 `[]` 的目标（普通对象 / 数组 / 字符串 / 数字 / 函数 /
    Error 实例 / TA 实例 / **生成器对象**）不再折保守 `symbol[]`；宿主命名
    空间对象（Math / JSON / Intl / Reflect）折 1 个 symbol 键
    （原生 `[Symbol.toStringTag]`）。键集**不可判**（开放 obj / 抽象 brand /
    arr / 原型 brand / Proxy / any / unknown / sum）⇒ **仍**保守 `symbol[]`
    （不折空——空是自信的确切错值）。
  - **BC #45 · 生成器身份面**（`exec/runtime/async.ts`）：同步生成器补
    `@@toStringTag = "Generator"` ⇒ `Object.prototype.toString.call(g())`
    原生同款 `"[object Generator]"`（此前折 `"[object Object]"`——自信的错
    值）。槽仍 internal + symbolKey ⇒ 自有面 / 枚举面 / gOPS 面不可见
    （原生生成器对象无任何自有可枚举属性）。**不扩 Abs 形状**：生成器对象
    仍是闭 obj ⇒ 「类型投影面与空对象同形」这一条**未**收口（根治需
    `makeGenObject` 改 `brand("Generator")` ⇒ A 类架构债，已登记为
    `docs/design/architecture-debt.md` 的 **A11**）。
  - **BC #28 · try/catch 与控制流信号**（`exec/transpile/stmt/fn-body.ts` ·
    `stmt/statement.ts` · `transpile/types.ts`）：台账记的 `try { break; } catch {}`
    在 HEAD **已不复现**（族 02 的 Bug 211 已让 `$catchVal` 透传
    `NudoLoopSignal`）；本片收掉的是**同族仍在的既有缺口**——try / catch /
    finally **块体**里的早退提升（`if (c) return X;` + 后续语句）此前把
    「块内**后续路径**的值」当成函数返回值抛出 ⇒
    `try { if (0) return 42; n++; } catch (e) {} return n;` 原生 `1`、引擎折
    `undefined`（自信的错值）。修法：早退臂置标志 + 后续路径内的 `return` 走
    `$loopReturn` 信号 ⇒ **只有早退真的发生**才早退；块完成 ≠ 函数尾由新增的
    `inCtrlBlock` 位表达（catch / finally 体此前落「返回值」协议）。
  - **族 62 ① · `Intl.Collator` 实例面**（`exec/runtime/members.ts`）：
    `BUILTIN_BRAND_METHODS` 补 `"Intl.Collator"`（`compare` /
    `resolvedOptions`）⇒ `typeof new Intl.Collator().compare` 折精确
    `"function"`（此前是 unknown 域）。
  - **族 62 ③ · Error 的 `cause` 继承槽**（`builtins/error/error-family.ts`）：
    原生 InstallErrorCause 走 `HasProperty(options, "cause")`——**含原型链**
    ⇒ `new Error("m", Object.create({cause: 1})).cause` 原生是 `1`，此前引擎
    读出**精确 undefined**（「确定不存在」——自信的错值）。修法：键集不可判
    （开放 obj / 原型链开放 / 抽象 options）时装**值为 unknown 的 cause 槽**
    （读出「有槽但不知道值」）；原型链上**确有** cause 键时（存在性确定）装
    同款 unknown 值槽 ⇒ `in` / `hasOwn` / gOPN 面与原生同（确定含
    `"cause"`）。闭 obj 无 cause 键 ⇒ 仍**不装**槽（原生同）。
  - **族 62 ④ · 类型化数组的元素**值**面**（`builtins/error/binary.ts` ·
    `exec/runtime/containers/arr-index.ts` · `containers/member.ts`）：闭 tuple
    源逐元素过 ToNumber / ToBigInt + 家族取值转换（整数 TA 的模 2^n 回绕、
    向零截断、Float32 的 `fround` 舍入、Uint8Clamp）⇒ 值入索引槽 ⇒
    `new Int8Array(["3"])[0]` 折 `3`（原生同；此前是 `number | undefined`）。
    值不可判的源（对象源的 `valueOf` 回调 / 抽象域 / 长度形态）**不入槽**
    ⇒ 读面仍回落「元素域 ∪ undefined」（不假精确）。
  
  新钉 `packages/core/src/algebra/__tests__/eval-bug-65-core-remaining.test.ts`
  （23 例：6 条各 ≥1 例 + 负控，逐条对拍原生）。既有金标**只加强不弱化**：
  `eval-object-json-w9.test.ts` 的 gOPS 断言（保守 `symbol[]` → 精确元组
  + 抽象接收者仍保守）、`eval-bug-332-intl-collator-shape.test.ts` 与
  `packages/env/src/__tests__/env-bug-62-es-web-surface.test.ts` 的
  `it.fails` 旗标（族 62 的 3 条）均已摘旗转正。
- e2880fd: The constraint builders now reject arguments they cannot honor, instead of
  turning them into a weaker or empty contract.
  
  - `length(...)` accepts a finite numeric bound only, like its sibling
    builders. `string().length(NaN)` used to build a contract that no string
    could satisfy, and `string().length("3")` used to build a contract that was
    never checked at all; both are refused while the contract is built.
  - `shape(...)` takes an object of field constraints. A number, an array or a
    string used to collapse the whole shape into an empty one — the contract
    then held for every object — and a missing argument reported the raw
    `TypeError` of the host. Both now report which builder got the wrong
    argument.
  - `array(...)` requires an element constraint. Without one the element became
    `undefined`, so every ordinary array argument was reported as a violation.
    Write `array(lit(undefined))` when undefined elements are meant.
  - The field tables of `shape`, `partial`, `omit` and `pick` are built without a
    prototype. A field named `__proto__` was written as the prototype of the
    table instead of a key of its own, so the field vanished from the contract
    and the check accepted every argument. The field survives now, and the
    builders report a field table that lost a key instead of quietly accepting a
    weaker contract.
- e2880fd: fix(core): 「prim + 界」契约补回类型义务 + 约束 DSL 形态校验（族 06 / Bug 333 335 337 347 357 358）
  
  - **333 / 335**：`instantiateConstraint` 只要约束带 `prim` 就把 `typeof` 谓词与界**合取**
    （此前只在 `preds.length === 0` 时补 ⇒ `number().gt(0)` / `string().max(3)` 这类
    「prim + 界」契约实例化后**没有类型义务** ⇒ 类型错配的实参被静默放行）。
    ⚠ `instantiateOnTerm` 保持原口径：union 成员经它实例化，补 `typeof` 会让
    执法侧 `or` 分支判不出（成员谓词变 `and`）⇒ `union(lit(1), lit(2))` 的违例丢失。
  - **337**：`length()` 的内部占位符 `__nudo_self__` 替换**递归进应用项实参**
    （`app("length", […])`）与 `and` / `or` / `not` 分支 ⇒ 占位符不再泄漏进
    实例化谓词与产品 `expected` 文本。
  - **347**：`pick()` 取字段改**自有属性**判定（`Object.hasOwn`）⇒
    `"constructor"` / `"toString"` 等原型链成员不再被当成字段塞进字段表
    （此前让 `nudo contract` / `nudo export` 面裸崩、`nudo check` 面静默作废整条契约）。
  - **357**：`fn()` 第三实参做形态校验：`opts` 必须是对象；`opts.throws` 归一后必须能
    抽出至少一个错误名 ⇒ 无效申报不再被静默吞掉（零诊断假红），改为可读的 DSL 错误。
  - **358**：`pick()` / `omit()` 的 `keys` 必须是**字符串数组** ⇒ 传字符串不再被逐字符
    迭代（`pick` 把契约放松成空 = 假绿、`omit` 让约束变更严 = 假红），改为可读的 DSL 错误。
- e2880fd: 族 06 修复 S3：Bug 342 / 348 / 355 / 922 / 965 —— 约束 → Abs 投影不再蒸发
  用户写下的那部分约束，产物面与门禁面给出同一个裁决。
  
  - **922**：`array(number()).min(3)` 这类**数组自身**的长度界在 Abs 投影里整条
    丢弃（数组分支提前返回、pred 槽写死 undefined）⇒ 契约面 / zod 面 /
    standard 面 / 门禁面全都看不见它 ⇒ 完全静默的假绿。数组分支现在承载顶层
    长度界，执法面也按**数组元素个数**求值（此前只处理字符串）。
  - **355**：`array(string().max(1))` 的**元素**长度界在 Abs 投影里无处承载 ⇒
    同一份代码，CI 门禁判绿而 zod 产物面判红（跨产物面自相矛盾）。元素的长度
    界现在进 Abs 投影，执法面按元素位（`length(a[0]) ≤ 1`）求值。
  - **965**：`lit(null)` / `lit(undefined)` 的整条约束在 Abs 里消失（pred 被丢弃
    + shape 退成 unknown）⇒ 形参退化成 unknown、调用点前置条件不再执法 ⇒
    门禁 OK / exit 0（假绿），而同一份契约在 dts 面印 `x: null`、在契约面印
    `x: lit(null)` ⇒ 三个面三种答案。nullish 域现在保留在 pred 槽里，null 与
    undefined 分成**两个域**（`lit(null)` 契约不收 undefined，反之亦然）。
    实参抽取此前只处理数字与字符串字面量 ⇒ `f(null)` 根本没有实参可判 ⇒
    null / undefined 现在也进实参位。
  - **342**：`.int()` 是**数据标志**不产生 pred ⇒ 约束 → Abs 投影把整性整条
    蒸发 ⇒ zod / standard 产物面静默放行 `3.5`，而门禁（读约束）仍判红 ⇒ 两道
    门对同一事实给出相反裁决。整性现在投影成 pred。
  - **348**：`lit()` 的字面量只活在 pred 里（shape 无字面量位）⇒ 只看
    term / shape 的 widen 路径永远看不见它 ⇒ 同一份契约四个面四种答案。check
    签名面与 dts 面的**参数位**现在按 pred 里的字面量域保形
    （`x: lit(1)` / `x: 1`），与契约面、zod 面对齐。
  
  渲染面顺带修了一个会崩的字面量拼法：bigint 走 `JSON.stringify` 直接抛
  `Do not know how to serialize a BigInt`（NaN / ±Infinity 会被印成 `null`、
  `-0` 被抹成 `0`）——现在按 JS 字面量拼法展示。
- e2880fd: 族 06 修复 S4：Bug 338 / 344 / 345 / 350 / 351 / 356 / 360 / 362 ——
  源码指令的文法、侧车的装载与诊断归属，从此按引擎真实口径说话。
  
  - **350**：三条源码指令（`@nudo:assume` / `@nudo:invariant` / `@nudo:contract`）
    的标识符文法只接受 ASCII ⇒ 中文标识符 / `$` 前缀等**合法 JS 绑定名**被判
    malformed（L1 假红），而侧车面又把同一个中文名当一等公民 ⇒ 跨面自相矛盾。
    三条指令现在共用 JS 绑定名文法（Unicode 合法）。
  - **356**：侧车求值把 15 个构建器名当**形参**注入，而侧车自身的
    `const <name> = …` 在同一函数作用域 ⇒ `SyntaxError: Cannot declare a const
    variable twice` ⇒ 侧车根本加载不了 ⇒ 该文件全部契约丢失、三个运行时产物面
    静默退化为「接受一切」，而 `nudo export` exit 0 零告警。注入名不再占用侧车
    自身的顶层作用域；侧车顶层声明与相对 import 绑定的同名也会被点名。
  - **338**：同上（侧车注入名与侧车自身绑定的撞名）——侧车**加载失败**现在给出
    指向侧车路径的原生诊断，而不是让宿主 `SyntaxError` 原文冒泡。
  - **345**：依赖侧车的求值异常**原样冒泡** ⇒ 报错指向导入方且点名它根本没有的
    名字，导入方的合法契约被连坐作废 ⇒ 契约门禁假绿。现在包装成 Nudo 原生
    诊断并点名**依赖侧车路径**。
  - **344**：两条 `@nudo:import` 绑**同一个本地名** ⇒ 后写覆盖先写，零冲突检测
    零诊断 ⇒ 裁决随行序翻转。现在拒绝绑定（不猜哪条赢）。
  - **351 / 360**：源码 `@nudo:contract return <fn 形态模板>` 的返回义务整条不
    被执法；且多条 return 段**只执法第一条** ⇒ 违反第 2 条时 0 error / exit 0
    （加一条契约反而让门禁变绿）。返回义务现在真的被执法，多条 return 段
    **合成单条合取**（与形参位「同形参多段取合取」的既有语义一致）。
  - **362**：`sidecarPathOf` 不剥已有的 `.nudo` 段 ⇒ `lib.nudo.js` 被拼成
    `lib.nudo.nudo.js` ⇒ 该文件不是任何源码的侧车 ⇒ 契约永久静默失效。
- e2880fd: 族 06 修复 S5：Bug 334 339 340 359 361 964 —— 侧车装载与契约合流的口径修正：
  
  - **334**：同一个物理侧车环被 ambient 加载通道与 `@nudo:import` 通道各报一次
    ⇒ 一个环 = 两条同码 error（门禁摘要虚增一倍）。现在按环链文本去重，
    一个物理环只报一条 `nudo:interface-cycle`。
  - **339**：侧车导出名与源码函数名对不上（打错一字）⇒ 契约被**静默丢弃**
    （签名退化成 any、dts 类型错、门禁冒假红且修复提示指错方向）。现在做一趟
    孤儿导出扫描：侧车里没人认领、且**像是打错一个字**的 `fn()` 契约会被点名
    报出（契约库侧车的正常条目不报，零假阳）。
  - **340**：非标量约束（shape/array/union/fn）的合取是 `and()` 的**能力边界**，
    不是「语义不可满足」——原来一律记成 conflict ⇒ 门禁假红
    `nudo:interface-conflict` **且**该形参的义务被整条跳过（假绿）。现在只有
    真正的语义矛盾（prim 不一致）才记 conflict。
  - **359**：别名 / `default` 桥接下侧车诊断点名的是源码本地名（侧车里根本没有
    那个导出）。现在点名侧车里真实存在的导出名，并同时给出源码函数名。
  - **361**：bigint 字面量丢 `n` 后缀 ⇒ 诊断里的 `lit(10n)` 读起来是 number 字面量
    `lit(10)`（陈述的是另一条契约）。展示面（`termToString` / `litToString`）现在
    保 `n` 后缀，与 `format.ts` 的 prim bigint 渲染同口径。
  - **964**：单份契约**内部**自相矛盾（`number().gt(10).lt(5)`）零诊断（静默假绿）。
    现在与跨来源矛盾同口径报 `nudo:interface-conflict`。
- e2880fd: 族 06 修复 S6：Bug 343 346 349 1023 —— 契约面的采用与呈现口径（callee 违约、
  assume 前提作用域、fn 槽位占位 term、跨模块形参名）
  
  - **343**（callee 违约时的假绿）：调用点不再用 callee 的**声明面**替换**确定违反**
    声明约束的真实返回值。callee 返回 `5` 而契约声明 `number().ge(0).le(1)` 时，
    引擎本已判定违约，但调用点仍把声明面当事实交给 caller ⇒ caller 的返回契约被
    「证得」（跨模块时 `nudo check` 零错误）。现在保留真实返回值 ⇒ caller 侧同样
    报 `nudo:constraint-violated`。
  - **346**（`@nudo:assume` 前提的作用域）：前提槽不再**整体**关掉 callee 契约面的
    采用。只有当引理前提的自由变量里**确实含**该位被重锚成的 callee 形参名时才跳过
    这一位；与本次调用无关的惰性引理（如 `p <= q`，p/q 是调用方的局部量）不再把
    调用方的返回类型退化成 `any`、也不再造出假红的 `nudo:unproven-return`。
    与引理名字撞名的情形仍跳过（#152 的 soundness 护栏保留）。
  - **349**（签名面泄漏内部占位 term）：契约 fn 的槽位 term 是内部占位名
    （constraint.ts 生成的 `x${i}` / `ret`），此前回显进签名面长成 TS 默认参数
    `f(cb: (number = x0) => number = ret) => number`。现在 fn 形状的内层槽位不再
    回显占位名；关系 fn 槽位的 α 名（A1/B1）照旧回显。
  - **1023**（跨模块形参名对不上被静默吞掉）：跨模块桥接路径与同文件路径**同口径**
    ——契约形参名对不上形参表时报 `nudo:interface-param-mismatch`（此前该形参的义务
    在调用方**蒸发**，负参调用假绿）。两条路径复用同一段计算与同一条文案。
- da4fbfc: Call-site contract enforcement no longer depends on where the call sits, and
  default parameter values are checked against the contract they belong to.
  
  - `f(true)` was checked only when the call was a top-level statement. The
    literal fast path had no case for boolean literals, so `f(true)` fell
    through to the unknown fallback and the call site carried no enforceable
    information. Only the evaluator's value-flow fallback could still see it,
    and that fallback has a record only for statements the module actually
    executed — a call inside a function body was therefore never checked.
    Boolean literals now have their own case in the fast path, so the same
    violation is reported identically in both places.
  - A parameter with a default value (`f(x = -5)`) was never checked when the
    call passed no argument at all: the zero-argument early return skipped the
    whole call site. The default value was computed by the engine and then
    never reconciled with the contract, so a default that violates its own
    precondition passed silently. Zero-argument calls now fill the argument
    positions from the callee's default values before the contract is
    enforced. Defaults that cannot be read statically (destructuring
    patterns) are left alone rather than guessed at.
- da4fbfc: Union and nullable contracts now enforce their members, and a bigint literal
  contract is no longer a contract that can never fail.
  
  - A contract written as a union or as a nullable is instantiated into a
    disjunction of atoms, and the enforcement side decides each atom on its
    own. The atoms that carry a nullish literal could not be decided — the
    literal value of `undefined` cannot be told apart from "no value" — so
    the disjunction was reported as "cannot tell" and the whole contract was
    skipped. Every argument outside the contract passed silently. The nullish
    atoms are now decided on their own terms, with `null` and `undefined` kept
    as two separate domains, so `f(0)` against `union(number().gt(0),
    lit(null))` is reported while `f(3)` still passes.
  - A union over primitive types is instantiated into `typeof` atoms, and those
    atoms could not be decided either, which left contracts such as
    `union(number(), string())` without any enforceable content. The decision
    side now reads the primitive shape of the argument and compares it with the
    type the atom asks for, so `f(true)` against `union(number(), string())` is
    reported.
  - `lit(1n)` was instantiated into an equality atom whose literal side could
    not be read, because only number, string and boolean were recognised as
    literal values. The atom was therefore never decidable and the contract
    accepted every argument: `f(2)` against `lit(1n)` passed. Bigint literals
    are read as literals now, and the expected value keeps its `n` suffix in
    the diagnostic.
- da4fbfc: fix(core): 调用点扫描 / 契约执法五处缺陷（族 11 片 S2）
  
  - **433** `union(...)` 含 shape / array 成员时**成员结构义务整体丢失**（假绿）：
    契约侧把成员摊成顶层 `or(...)`（结构义务实例化即丢），执法侧也没有 union
    成员分支 ⇒ 两侧都缺。消费侧补 union 成员分支：与实参形态匹配的成员**全部**
    不满足才报违例（union 是析取）；谓词通道能自己裁决时让位（不双报）。
  - **436** 同一条「缺字段」违例被 `checkShapeReqs` + `checkReqs` 两条并行通道
    **各报一次**（错误计数翻倍）⇒ 报告收敛到 `checkReqs` 一处，诊断文本不变。
  - **439** `lazy(() => shape(...))` / `lazy(() => array(...))` 的结构义务被闸门
    `continue` 掉（假绿）⇒ 判闸门前先 deref lazy 包装（按 `LAZY_TEMPLATE_DEPTH`
    预算递归解包）。
  - **914** 字段位 / 数组元素位的 `null` / `undefined` 实参完全不被执法 ⇒ prim 门
    与数值界门显式判 nullish 违例（与顶层标量面同口径）。
  - **1021** 顶层「结构约束」位对 `null` / `undefined` 实参零诊断（假绿）⇒ 排除
    条件改成「**无 term 的** unknown / any / never 才跳过」。
- da4fbfc: Call-site contract enforcement now covers class instances, default exports,
  and re-export chains, and it applies one literal identity on every argument
  position.
  
  - A method call on a class instance (`const c = new C(); c.m(-1)`) was never
    checked. The call graph only recognized members of object literals, so the
    callee name could not be resolved and the whole call was skipped, while the
    contract face and the signature face both claimed the contract was in
    force. Instance members now resolve to the class method they belong to, so
    the call site and the contract face agree.
  - A contract on a default export was not enforced across files
    (`import calc from "./a"`). The imported name was recorded as the literal
    export name `default`, but contracts bind by the name the callee declares
    locally, so a hand-written sidecar could never attach and the violation
    passed the gate silently. The callee's local declaration name is now used.
  - A re-export chain was cut short by an unrelated local function with the
    same name in the middle module. The chain was only followed when the name
    appeared anywhere in the module's source, so a local function that was
    never exported shadowed the re-export and the contract of the re-exported
    function went unused. The chain now follows the module's exported names,
    which is what the module system itself uses.
  - The same literal contract could be satisfied or rejected depending on where
    the argument sat: a scalar argument compared `-0` and `0` as equal, while
    an object field or an array element compared them as different. One
    identity is now used everywhere: `===` plus the NaN exception, so `-0`
    satisfies `lit(0)` and `NaN` satisfies `lit(NaN)`.
- da4fbfc: Sidecar sections are now recognised by nudo's own marker and nudo's own
  boundaries, and a class's static and instance methods no longer share one name.
  
  - A sidecar comment that merely **mentions** `@generated` (for example
    `// handwritten contract: this mentions @generated`) was treated as nudo's
    own section header. The whole handwritten contract then lost its
    obligations — a call site that violated the contract was not reported at
    all and `nudo check` exited 0 — and `nudo contract --emit --all` replaced
    the handwritten contract with the observed values. A header now counts only
    when the comment starts with `@generated` and names nudo, and a section
    boundary stops at a `const` that the export does not reference. The
    legitimate generated shapes (the alias section, the composite downstream
    section with its prelude `const`, a multi-step prelude, a header directly
    above the export) are still recognised.
  - A static method and an instance method with the same name were both listed
    as `C.m`, so the two records replaced each other in the tables indexed by
    name and the signature mixed parts of both methods. The instance method
    now takes the name on its own, and the generated TypeScript declaration no
    longer repeats the member.
  - `get` and `set` members of a CommonJS object literal were collected as
    exported functions, which invented an entry point and a spurious "may
    throw" error. They are not callable entries and are no longer collected.
  - A CommonJS member assignment whose value is a named function expression was
    named after the function's own inner id instead of the export slot, so the
    sidecar contract never bound and the exported symbol was missing from the
    signature table. The export slot name wins now.
- da4fbfc: Regression pins for three call-site contract enforcement reports whose
  symptoms are already gone. No behaviour changes: these bugs were fixed
  earlier (by the `lit(null)` / `lit(undefined)` literal fix, by the
  `export default` dts export-name fix, and by resolving a callee's
  `@nudo:import` sidecar against the callee's own directory). The pins
  exist so the fixed behaviour cannot silently regress.
  
  - A parameter whose contract is exactly `lit(null)` or `lit(undefined)`
    now has a pin that spells out both directions: the one allowed value
    passes with no diagnostic, and every other value is reported as a
    violation. `null` and `undefined` are two distinct domains, so
    `lit(null)` rejects `undefined` and `lit(undefined)` rejects `null`.
    The pin also records that a bare literal contract (one `eq` atom) and
    a `union` / `nullable` contract (nullish as a *member*) are different
    shapes handled by different channels; only the bare literal shape is
    pinned here.
  - The dts projection now has a pin for all four `export default` shapes
    — named function, class, anonymous function and arrow — and asserts
    that the emitted export name is `default` in each case, so a default
    export can no longer be projected as a named export that does not exist
    at runtime.
  - A cross-file call now has a pin that the callee's sidecar is resolved
    against the callee's directory, not the caller's: the sidecar next to
    the callee loads without an `nudo:interface-load` or
    `nudo:contract-syntax` diagnostic, and the call site still reports the
    real precondition violation.
- da4fbfc: Union, nullable and literal contracts no longer skip legal arguments, and
  arguments that cannot possibly satisfy a literal contract are no longer
  let through.
  
  - A union or nullable contract was reported as violated for *every* nullish
    argument, before the disjunction was looked at branch by branch. An
    argument that satisfies one of the branches — `null` against
    `union(number().gt(0), lit(null))`, `undefined` against
    `nullable(number().gt(0))` — was still reported. The disjunction is now
    decided branch by branch and one satisfied branch is enough to pass.
    `null` and `undefined` remain two separate domains, so `null` against
    `union(number().gt(0), lit(undefined))` is still reported.
  - An argument that is not a scalar literal — an object, an array, a bigint —
    was skipped by the literal branch altogether, so a contract such as
    `lit(1n)` accepted every such argument. The literal branch now reaches
    those arguments: a definite mismatch in the argument's shape is reported
    as a violation, while an argument whose shape cannot be determined is
    still left alone. A disjunction is decided the same way, and a branch
    that is known to fail is now enough to report the violation even when
    another branch cannot be decided.
  - A bigint literal argument (`f(1n)`) could not be read at the call site,
    so the call site had nothing to enforce and was skipped in function
    bodies. Bigint literals are read now, so `f(2n)` against `lit(1n)` is
    reported and `f(1n)` against `lit(1n)` passes.
  - The two places that judge literal identity answer different questions and
    keep their own answers: the assignment side asks whether two values are
    the same value (`Object.is`, so `-0` and `0` differ), while the contract
    side asks whether a value falls inside a contract's domain (`===` plus a
    `NaN` special case, so `-0` *is* `0`). A pin now records this division so
    the two are not made to look alike later.
- da4fbfc: A literal contract now reaches bigint arguments in every argument position,
  not only in the scalar one.
  
  - A scalar argument was already checked against a bigint literal contract:
    `f(2n)` against `lit(1n)` was reported and `f(1n)` against `lit(1n)`
    passed. The same contract in an object field or an array element was not
    checked at all, because the literal branch only admitted number, string,
    boolean, null and undefined arguments: `f({ v: 2n })` against
    `shape({ v: lit(1n) })` and `f([2n])` against `array(lit(1n))` passed
    silently. One contract now gets one verdict in all three positions, so the
    two out-of-domain arguments are reported and the in-domain ones still
    pass.
  - The union of bigint literals is decided the same way in a field as it is
    in the scalar position: `union(lit(1n), lit(2n))` reports `3n` and passes
    `1n` and `2n`.
  - The `typeof` label of a bigint literal is matched against bigint values,
    so a bigint is no longer treated as a value of some other type.
- 5dd89ca: fix(core): TS 剥除 pass 的六处缺陷（445 / 446 / 447 / 448 / 913 / 968）
  
  `stripTypes` 是全链（CLI / service / LSP / evaluator）共用的 TS→JS 剥除 pass。
  本轮修了六处会让 `nudo migrate strip` 产出**不可加载**的 `.js`、或让分析面
  **假红 / 假绿**的缺陷：
  
  - **445** 值位置的「类型专用导入」被消除（与 tsc 的 import elision 同口径）：
    `import { Foo } from "./t.js"` 且 `Foo` 只在类型位置被用到 ⇒ tsc 会消掉这条
    import；不消掉的话，被 import 的模块被剥成空模块 ⇒ 产物 ESM 链接期
    `SyntaxError: does not provide an export named 'Foo'`。判据是语法级的
    「值位置引用收集」，**保守**：判不准的绑定一律保留。
  - **446** TS-only 的模块出口语句 `export = X` / `export as namespace X` 被剥除
    （原样留在 `.js` 里 ⇒ 产物不是合法 JS）。
  - **447** 类成员的 `x!`（确定赋值断言）、`y?`（可选属性）、`m?()`（可选方法）
    被剥除（原样留在 `.js` 里 ⇒ `node --check` 报 `Unexpected token '!'` / `'?'`）。
  - **448** TS 的 `this` 形参从形参数组里删除（原样留在 `.js` 里 ⇒ 产物不是合法
    JS，Node 加载即 `SyntaxError: Unexpected token 'this'`）。
  - **913** TS 的 `enum` 不再被整段删除，而是**合成**成等价的运行时对象
    （逐形态对齐 tsc 的 emit：反向映射 / 自动递增 / 字符串枚举 / `const enum`）。
    此前 enum 声明被删 ⇒ 成员引用退化成未绑定全局读取 ⇒ 门禁报 error 级
    `nudo:entry-may-throw`（假红）+ dts / zod / standard / guard 四个产物面把
    返回类型落成 `never`。
  - **968** 挂在「将被删除的语句」上的文件级指令（`/// @nudo:import` /
    `@nudo:env` / `@nudo:mock-module` …）被**转挂**到下一个幸存节点，不再随语句
    一起消失（此前源红、产物绿的假绿）。
  
  `StripOptions.report` 增加了可选的事实回报字段（`enumSynthesized` /
  `exportAssignmentRemoved` / `thisParamRemoved` / `typeOnlyImportRemoved` /
  `typeOnlyImportKept` / `directivesBefore` / `directivesAfter` /
  `directivesDropped`）——`@nudojs/core` 的公开导出面**零新增**。
- 97f28ed: fix(core): 等式蕴含序关系、字面量同一性按 SameValue、默认形参可省略、strict 端点放松只做一次
  
  - Bug 387：`implies` 补「**等式 ⇒ 序关系 / 对称**」规则——`x === y` ⇒
    `x <= y` ∧ `x >= y`（`===` 排除 NaN ⇒ 等值必然不小于也不大于）、`x === x` ⇒
    `x <= x`；等式事实同时给出对称式 `x === y` ⇒ `y === x`（**不含** `lt` / `gt`：
    等值不蕴含严格序）。此前 `a === b` 前提消解不掉 `a <= b` 的分支可达性 ⇒
    恒假分支被算成可达（`nudo check` 签名 `f(a, any, b: any) => 1 | 2 | 3`，应为
    `1 | 3`）。
  - Bug 398：`leqAbs` 的字面量同一性按注释宣称的 **SameValue**（`Object.is`）判定，
    不再按 `===`——`0 === -0` 为 true ⇒ `lit(-0)` 与 `lit(0)` 互相「满足」⇒ 精确
    期望被静默放宽（native `Object.is(0, -0) === false`）。NaN ≡ NaN 的口径不变；
    失败原因串里的 `-0` 与 `0` 现在可区分。
  - Bug 399（读侧）：fn shape 新增**可选**字段 `optionalParams?: boolean[]`（与
    `params` 同下标，true = 该位可省），`leq` 据此算必选元数——默认形参
    （`f(a, b = 1)`）在形参表面只是光秃秃的名字，此前被计成必选元数 ⇒
    `nudo:assign-mismatch` 假红。`requiredFnArity` 的公开签名与既有行为一字不改
    （无标记时回退名字后缀判据）。
  - Bug 1004：strict 端点的 1 ULP 离散性放松**只做一次**——同项比较时按 IEEE 格点
    读事实端点（`t > L` ⟺ `t >= nextUp(L)`；`t >= L` 不步进）⇒ `x > 0 ⇒ x + 1`
    的后置 `number().ge(1)` 不再假红（`nudo:constraint-violated`）。区间层的
    `nextDown` 放松**保留**（它是保真所需：`x>0 ∧ y>=1 ⊬ x+y>1` 依赖它才不假证）。
- 97f28ed: fix(core): `+` 的 bigint 臂不再短路数组臂；`0 / x` 折叠保留分母符号
  
  - Bug 946：`add()` 的数组臂（ToPrimitive → `join(",")` ⇒ string）**前移**到 bigint
    臂之前 —— `+` 的第一步是 ToPrimitive，原生 `1n + []` 得字符串 `"1"`、**从不抛**，
    此前 bigint 臂先命中 ⇒ 硬抛 `TypeError` ⇒ 返回值折 `never` ⇒ L2
    `nudo:entry-may-throw` **假红**（exit 1）。现在 `1n + []` / `[] + 1n` / `[1] + 1n`
    / `1n + [1,2]` 分别折 `"1"` / `"1"` / `"11"` / `"11,2"`，`catch` 语义同步纠正
    （原生不抛 ⇒ `try` 块正常走完，不再误进 `catch`）。
  - Bug 946（算术面）：`isMaybeBigintOperand` 的 kind 清单补 `arr` / `tuple`，
    `foldBigintBinOp` 给数组/元组一条**显式硬抛**分支 —— 数组的 ToPrimitive 恒为
    字符串 ⇒ `ToNumber` ⇒ number ⇒ 与 bigint 混型 `TypeError` **确定**（原生
    `1n - []` 恒抛）⇒ 硬抛且可被 `catch` 吸收（不得走软 may-throw 通道：软通道让
    求值继续 ⇒ `catch` 分支变死代码）。`isMaybeCoercionThrowOperand` 把数组/元组
    **排除**（其 ToPrimitive 恒 string ⇒ 既不会成 bigint 也不会成 Symbol ⇒
    `1 + []` / `[] < 1` 原生从不抛，不得记假 may-throw）。
  - Bug 959：`div()` 的 `0 / x` 字面量折叠（issue #170）此前在判「分母可证非零」后
    直接折 `+0`，把 IEEE「`0 / x` 取 x 的符号」丢在门外 ⇒ 负分母的 `-0` 被折成
    `+0`（下游 `1 / (0 / x)` 再折成 `+Infinity`）。现在**分母符号参与折叠**：
    分母恒正 ⇒ `+0`，分母恒负 ⇒ `-0`（`lit` 保真负零），下游相应为 `-Infinity`。
    符号不可证（可能正 / 可能为 0）时仍不折（保守）。
- 97f28ed: fix(core): 形参表面模型记录解构模式种类、跳过 TS `this` 接收者标注、标注默认形参可选
  
  - Bug 388：`FormalParam` 的 pattern 变体新增 `patternKind`（`"object"` / `"array"`）——
    数组解构形参在签名面渲染为 `[ x, y ]`（此前对象/数组解构一律渲染 `{ … }`）。
  - Bug 392 / 393（模型层）：数组解构新增 `boundIndex`（绑定名 → 元素下标），
    `locateContractParam` 对数组解构按下标返回 `fieldIndex`（对象解构的属性键口径不变）。
  - Bug 397：TS 的 `this: T` 是接收者标注而非运行时形参 ⇒ 不进形参表、不占实参位
    （形参表位置随之前移）。
  - Bug 399（模型层）：形参表新增 `optional` 标记（默认形参 / rest / 带默认值的解构
    形参恒为 true）——消费侧算必选元数不再靠名字后缀猜。
- 97f28ed: fix(core): rest 形参实参聚合、未契约兄弟绑定补 unknown、env 门禁不再吞推断失败警告、`--assume` 的界不再被写死成 `x > 0`
  
  - Bug 400：`locateContractParam` 算出的 `rest: true` 此前在
    `scan-literal-calls.ts` 的 `entries.push` 里被**丢掉** ⇒ 执法侧的实参映射
    （恒等 `(i) => i`）把**首个实参**当成 rest 形参的值 ⇒ `sum(...nums)` +
    契约 `array(number().gt(0))` 时，合法调用 `sum(1, 2)` 被判「实参 `1` ⊭ array
    约束」（假红），报出的实参值也是错的（`1` 而不是 `[1, 2]`）。现在 rest 标志
    **透传**到执法侧，该位之后的**全部实参聚成一个精确元组 Abs** 再与契约比
    ⇒ `sum(1, 2)` 通过；`sum(1, -2)` 报违例且 `actual` 是整个聚合值 `[1, -2]`。
  - Bug 401：解构形参的合成形状只含**契约命中的字段** ⇒ 未契约的兄弟绑定
    从头到尾不进袋子 ⇒ 形参形状是**闭对象** ⇒ 读兄弟绑定得 **exact
    `undefined`**（自信的错值，native 是实值）。现在合成前把该 pattern 的
    **全部顶层绑定**都放进袋子（未契约的用 `unknown`）⇒ 形参类型写成
    `{ a: number, b: unknown }`，读 `b` 折 `unknown`。
  - Bug 389：**没生效**的 `@nudo:env` 指令此前让函数体 fail-closed ⇒ 符号面
    `conf = opaque` ⇒ `check.ts` 的 `budgetExplained` 把它当「已解释」⇒ 唯一能
    提示「推断失败」的 `nudo:unknown-inference` **警告被吞**，取而代之的是一条
    把它引向 `@nudo:case` 的 `nudo:opaque-result` 信息（指错方向）。现在 env 门禁
    的事实（`PolyFn.envGated`）对诊断层可见 ⇒ 该场景发 `nudo:unknown-inference`
    警告，不再发指错方向的信息。
  - Bug 976（core 半）：`buildArgsFromAssume` 把被假设形参的**前提写死**成
    `x > 0` ⇒ `--assume 'x>-5'` / `'x>-100'` 的负界被静默顶成 `x>0` ⇒ 引擎过度
    收窄、合法分支被剪掉（`"neg"` 分支不可达 ⇒ 错值 / 假绿）。现在 core 接收
    **形参 → 界**的映射，把用户声明的界直接落进形参的 `pred`（`>` 严格、`>=`
    非严格）；**没有声明界时不写界**（不替用户发明更强的默认界）⇒ Φ 只承担
    跨变量 / 额外前提。
- 97f28ed: fix(core): 用户转换钩子真调用（ToPrimitive / ToPropertyKey / toJSON）+ 原型写入的环与不可变原型判定
  
  - Bug 381：隐式强转路径对 user obj 的钩子槽**只做存在性判定** ⇒ 钩子体从不执行 ⇒
    钩子的副作用（计数器 / 捕获变量写）与 throw 域一并丢失，且钩子体**确定抛错**的代码
    被折成**确定不抛**。修后新增 `$invoke` 调用面（`objects.ts` 的 `coercionHookOf` /
    `invokeToPrimitiveHook` / `invokeCoercionHook`）：钩子体真调用（hint 决定
    valueOf / toString 先后，@@toPrimitive 优先），副作用发生、钩子体抛错按原生传播
    （用户 try/catch 可吸收）。覆盖 `+` / 模板串 / `String()` / `JSON.stringify` 的
    `toJSON` 步 / `new Error(对象实参)`。
  - Bug 383：计算成员访问的**对象键**不做 ToPropertyKey ⇒ 写被静默丢弃、键强制转换
    副作用全丢。修后 `propertyKeyOf` 对对象接收者走 ToPrimitive(string) → ToString
    （钩子真调用）；键**不可判**时写打「自有键集不完备」标记（键家族据此折 partial，
    不得折 exact 空元组）。
  - Bug 385：`Object.setPrototypeOf` 不做原型环检测 ⇒ 引擎建出 native 不存在的活原型环。
    修后原型环与不可变原型在**同一事实源** `protoChangeAllowed` 判定：
    `Object.setPrototypeOf` 抛 TypeError（native 同款），`Reflect.setPrototypeOf` 返 false。
  - Bug 386：`Object.setPrototypeOf(Object.prototype, …)` 不查不可变原型 ⇒ 静默改写并
    假绿。修后同 385 的单一事实源拒绝（仅 `Object.prototype` 是不可变原型——其余内建
    原型可改，native 实测）。
- 97f28ed: The function shape now carries which parameters may be omitted, and a
  TypeScript `this: T` annotation is no longer emitted as a runtime parameter.
  
  - A parameter with a default value may be omitted by the caller, but the
    parameter list only ever carried its bare name, so it was counted as a
    required argument: assigning `(x = 1) => x` to a function that accepts no
    arguments was reported as a mismatch even though the arrow function can be
    called with no arguments at all. The function shape now carries a per-position
    "may be omitted" flag (defaults, `?` parameters and rest parameters), and the
    required-argument count is derived from it. The public `requiredFnArity`
    signature and behaviour are unchanged; the flag is consulted first and the
    name-suffix rule remains the fallback.
  
    The flag is populated on every path that produces a function value: function
    expressions and arrow functions, object methods, function declarations and
    exported functions.
  
  - A TypeScript `this: T` annotation is a receiver annotation, not a runtime
    parameter, but the transpiler emitted it as one. The emitted function was
    therefore syntactically invalid — `this` is not a legal parameter name — so
    loading the module threw and every evaluation of that module degraded to
    `unknown`. The annotation is now skipped in the emitted signature, in the
    argument-slot binding (it does not occupy an argument position, so the
    arguments after it were bound to the wrong parameters), and in the host
    signature of class methods.
  
  - The index of a default parameter inside the emitted host signature is now
    taken from the emitted signature itself rather than from the source
    parameter list. The two coincide as long as every source parameter produces
    exactly one signature entry, which is no longer the case now that the `this`
    annotation is skipped.
- e2880fd: 族 06 收口接线：补上分片被终止前未落地的两段，并把它们钉住。
  
  - **965 的最后一段**：实参抽取只处理数字与字符串字面量 ⇒ `f(null)` 根本没有
    实参可判 ⇒ 调用点前置条件整条不查 ⇒ `lit(null)` / `lit(undefined)` 契约
    对 null 实参永远不报违例（假绿）。null 与 undefined 现在都进实参位，
    且分属两个域（`undefined` 是全局绑定，不是局部变量）。
  - **348 的最后一段**：check 签名面的参数类型走的是自己的 widen 路径 ⇒
    `lit(1)` 被印成 `number`，而契约面印 `lit(1)`、dts 面印 `1` ⇒ 同一份契约
    三个面三种答案。签名面现在与契约面、dts 面对齐。
  - 渲染面修了一个**会崩**的字面量拼法：bigint 走 `JSON.stringify` 直接抛
    `Do not know how to serialize a BigInt`（NaN / ±Infinity 印成 `null`、
    `-0` 抹成 `0`）——字面量展示现在按 JS 字面量拼法。
- 5c750f2: Dates and regular expressions now keep their state, and a URL keeps its
  query parameters.
  
  - `Date.prototype.set*` update the time value. The setters used to do
    nothing, so the rendered date was stale.
  - `Date.prototype.toJSON` returns `null` for an invalid date (a time
    value of `NaN`), as in the language, instead of a string.
  - The result of `RegExp.prototype.exec` and of a non-global `match` is
    array-like again, so array methods, spreading and `for…of` work on
    it.
  - A `URL` carries its `searchParams`, and a `URLSearchParams` carries
    its entries. `new URL("https://x/?a=1").searchParams.get("a")` is
    `"1"`, `searchParams.get("z")` is `null`, `searchParams.size` is the
    number of entries, and `searchParams.toString()` is the query
    string. `set`, `append` and `delete` update the same object.
- 4d1a249: `Object.prototype.toString` now reports the right label for functions that
  are declared with `async` or `*`.
  
  - `export async function f() {}` used to report `[object Function]`, and so
    did `export function* f() {}` and `export async function* f() {}`. A
    function declared with `async` or `*` is compiled to a plain host
    function, so the kind could not be recovered from the host value the way
    it is for a function expression, an arrow function, or a method.
  - The declaration site now records the kind explicitly, and
    `Object.prototype.toString.call(f)` reports `[object AsyncFunction]`,
    `[object GeneratorFunction]`, and `[object AsyncGeneratorFunction]`
    respectively — the same labels the other declaration forms already
    produced.
  - The kind is recorded before the declaration, so a function that is called
    before its declaration — function declarations are hoisted — still gets
    the right label.
- af09752: `Object.defineProperty` evaluates its arguments once, and `delete` /
  `Object.defineProperty` now take effect at the point where they are
  evaluated.
  
  - `Object.defineProperty(o, key, desc)` was emitted twice in statement
    position: once as the call itself and once as the write-back, and the
    write-back re-evaluated the argument expressions. A side effect in the
    key or in the descriptor therefore ran twice. The write-back now happens
    inside the call's own evaluation, so every argument is evaluated once.
  - `delete o[k]` and `Object.defineProperty(o, …)` used to be emitted as a
    read-only value plus a separate statement-level write-back. When they
    appeared inside a larger expression, the write-back could only run
    after the whole statement, so a read that followed the `delete` in the
    same expression still saw the old value (`delete a[0]` followed by
    `0 in a` reported `true`). Both now delete / define at the point of
    evaluation, so later reads in the same expression observe the change.
- fcaa9e9: fix(core): 描述符 / 生成器协议面 / 任意 brand 的 `.length` 槽（族 58 · core runtime）
  
  5 条精度债（族 58 台账 · W8 分片）——全部**对拍原生**（node v26.10.0 宿主实测），
  新增回归钉 `packages/core/src/algebra/__tests__/eval-bug-58-descriptor-generator-proto.test.ts`（34 例）。
  
  - **Bug 197 · 描述符 exists 分支的 `writable:true` 重定义**：台账记「`writable:true`
    的重定义不覆盖旧的 `[[Writable]]`」——**该缺陷在 HEAD 已被修掉**（Bug 292 的
    双向标志表工作：描述符的显式字段**覆盖**当前值），普通对象路径已逐字对齐原生
    （重定义后 `Object.getOwnPropertyDescriptor(o,"x").writable === true`）。本片
    **补上残留面**：**原型对象**（`X.prototype`）上 `defineProperty` 装的自有数据槽
    在 **gOPD 读面**此前落「descriptor | undefined」并 ⇒ 读 `.writable` 即**定抛
    TypeError**（wrong-**throw**：原生恒有描述符）⇒ 现在读面折**精确描述符**
    （值 + writable/enumerable/configurable 三标志），「重定义后读出新的 writable」
    在对象面与原型面**都成立**。
  - **Bug 321 · 原型 brand 描述符面**：`Object.getOwnPropertyNames(Error.prototype)`
    此前折保守 `string[]`、`Object.hasOwn(Error.prototype, "name")` 此前折保守
    boolean ⇒ 现在对**引擎已建模成员**的原型（Error 家族）折**精确**：
    gOPN(Error.prototype) = `["constructor","name","message","toString"]`、
    gOPN(TypeError.prototype) = `["constructor","name","message"]`（`toString` 是
    **继承**的，不入自有键）、`Object.hasOwn(..., "name"/"message"/"toString")` 折
    **true**、表外键折 **false**、`Object.keys(Error.prototype)` 折**精确空元组**。
  - **类原型的 gOPN / keys 面**：类原型的 `Object.getOwnPropertyNames` 此前折保守
    `string[]` ⇒ 现在对**引擎已建模成员**的类原型折**精确清单**
    （`["constructor", ...自有方法/访问器]`），`Object.keys(类原型)` 折**精确空元组**
    （原生：类成员全不可枚举），`Object.hasOwn(类原型, ...)` 折确定 boolean。
    **口径边界（诚实写明）**：只覆盖引擎已建模成员者——其余原型（Array/Object/Map…）
    仍走既有保守域 `string[]`（**不扩 Abs 形状**：扩形状是 A 类架构债）；类原型
    的**方法与访问器交错定义序**在引擎的类注册表里不可复原（methods / accessors 分
    两张表）⇒ 两者同时存在时仍给保守域。
  - **生成器 `prototype.next` 协议面**：`g.prototype.next` 此前折 **exact undefined**
    （wrong-exact；原生是函数）⇒ 现在 `%GeneratorPrototype%` 的三个协议方法
    （next / return / throw）都可读（`typeof === "function"`），且**借用调用**按接收者
    派发（`g.prototype.next.call(it)` 真的推进该生成器 ⇒ 与 `it.next()` 同款语义）；
    无接收者调用原生定抛 TypeError ⇒ 引擎同抛（此前折 unknown 且**不记 may-throw**
    ⇒ L2 门禁假绿）。协议槽标 **internal**——原生该方法在**原型链**上而非原型对象
    的自有键 ⇒ 自有面（hasOwnProperty / gOPN / 枚举）不可见（`gOPN(g.prototype)`
    精确空元组，与原生 `[]` 一致）。
  - **`.length` slot 在任意 brand 上不可读**：core 的 `$len` 此前只认 String /
    TypedArray 家族 / Arguments / Proxy 几个品牌 ⇒ 其余 brand（含 env 声明面建模的
    Buffer 实例）一律折 **unknown**，`buf.length` 拿不到 ⇒ 现在 `$len` 读**任意 brand
    内层 obj 的非可选 `"length"` 槽**（与 `$get` 品牌内层槽读**同口径** ⇒
    `buf.length` 与 `buf["length"]` 一致）；无该槽的 brand 仍折 unknown。
  
  **附带（族 57 第 6 条 ② 的闭合点 · 主 agent 追加）**：普通对象面的符号键
  **`in` / `delete`** 槽寻址此前只认 well-known 符号 ⇒ 用户符号的 `s in o` 折
  boolean 域（原生 true）、well-known 符号的 `delete o[Symbol.iterator]` 不删槽
  （原生 false）⇒ 现在 `$in` / `$del` 的槽键统一走 `symbolSlotKeyOf`
  （well-known → `"@@X"`；用户符号 → `"@@sym#<身份 id>"`，`Symbol("x")` 每次新 id、
  `Symbol.for("x")` 驻留同 id，**不按 description**——description 可撞会串键）。
  裸字符串键 / 数字键 / 未定义键三类输入**不崩**且行为与改前**逐字一致**
  （`isSymbolAbs` / `symbolSlotKeyOf` 先判「是不是 Abs」再取 shape）。
  
  **已知偏差（诚实写明）**：
  - 未建模成员的原型的 gOPN / hasOwn 仍走既有保守域（`string[]` / boolean 域）——
    扩到全体原型需要**扩 Abs 形状**承载原型自有键集 ⇒ 归 A 类架构债，本片不做。
  - 类原型的方法/访问器**交错**定义序不可复原 ⇒ 该形态仍走保守域。
  - 生成器协议面的**函数身份**面（`g.prototype.next === it.next` 原生 true）仍
    折 false（引擎的协议方法值与实例内部槽是**两个**函数对象）——本次只修「可读 +
    可调 + 借用调用按接收者派发」。
- 7fea13a: Destructuring follows the iteration protocol of the value it destructures, and
  the temporary names the transpiler generates no longer collide with the names
  in the source.
  
  - Array destructuring always read the receiver by index (`$idx(receiver, i)`).
    A user iterable — an object with its own `@@iterator` method — has no index
    slots, so every element folded to a confident `undefined` instead of the
    value the iterator yields. The receiver is now checked with the real
    iteration protocol (`GetIterator` + `IteratorNext`) and the elements are
    taken in iteration order, so the folded value matches JavaScript element by
    element. Values that the engine models itself (arrays, strings, `Set`,
    `Map`, generators, collection iterators) keep their exact element
    domains, and a receiver that is not iterable still throws `TypeError`.
  - A destructuring target that is a member expression with a default value
    (`({ a: o.x = 1 } = src)`) dropped the write-back: the member was treated
    as a nested pattern, so the target kept its old value. The member is now
    read, defaulted, and written back.
  - The temporary names the transpiler generates for destructuring (`_d0`,
    `_n1`, `_p0`, `_rest0`, …) did not avoid the identifiers used in the
    source. A user declaration with the same name produced a duplicate
    lexical declaration, which is a `SyntaxError`: the whole module failed to
    evaluate and every export folded to `unknown`. Inside a function body the
    temporary also shadowed a module-level binding of the same name and the
    user read a wrong value. The names now avoid the identifiers of the
    source, and the shared counter is pre-seeded so that even the first
    allocation avoids them.
  
    As part of this, the placeholder function body (`noBody`) is now a single
    shared object. Two separate copies made an identity check for "is this a
    placeholder function" fail across modules, which made the engine's own
    iterators look like user iterables and made
    `[...Array.from('ab').keys()]` throw a `TypeError` that JavaScript does not
    throw.
- 9ccffb3: Destructuring with a computed key now reads the property the key points at.
  
  - In `const { [k]: v } = o`, a bare identifier used as a computed key was
    taken as the *name* of the key instead of being evaluated, so the engine
    read `o["k"]` and returned `undefined` for every such destructuring — and
    `k` was never evaluated at all.
  - A computed key is now evaluated and the property it selects is read. The
    key expression is evaluated once, as in JavaScript, and the same value is
    used for the read and for the rest element's exclusion set — so
    `const { [k]: v, ...r } = o` no longer leaves `k`'s property behind in
    `r`.
  - Literal computed keys (`{ [1]: v }`, `{ ["x"]: v }`) and plain keys
    (`{ x: v }`) are unaffected.
- e9fdaa7: Destructured bindings follow the mutability of the binding they come from,
  and a destructuring export exports the real names.
  
  - A binding that came from a destructuring pattern was always emitted as
    `const`, even when the binding itself is mutable: a parameter, a `let` or
    `var` loop head. Assigning to such a binding inside the body threw a
    `TypeError` although the original code does not throw, which turned into
    a false `entry may throw` report and an `unknown` return value. A
    parameter or a `let` / `var` head now keeps its binding mutable, while a
    `const` head still throws.
  - `export const { a } = …` and `export const [a] = …` exported the
    internal temporary name instead of the destructured names, so the real
    export was missing and importing it from another module produced
    `unknown`. The export now lists the names that were actually bound.
- 7fea13a: The `@nudo:as` and `@nudo:replace` directives now affect exactly the node
  they annotate, and `this` inside a default parameter binds to the function
  that owns the parameter.
  
  - `@nudo:as` is a type override: the annotated expression must still be
    evaluated. The transpiler replaced the whole expression with the injected
    constant, so the side effects of the expression never happened, the
    expression's throws domain disappeared (`JSON.parse` failures were
    swallowed and the entry point was reported as not throwing), and the
    runtime value was wrong. The expression is now evaluated once and the
    injected value is used as the result.
  - `@nudo:replace` had the same problem: the replaced sub-expression was
    never evaluated, so its side effects were lost and its throws domain
    disappeared. It is now evaluated once, and the injected value is used as
    the result.
  - The scope of both directives was decided by a window of line numbers, so
    an unrelated expression on the same line, the next statement on the same
    line, a nested block or a nested function body was overridden or
    replaced as well. The scope is now decided by the identity of the
    annotated node, so only that node is affected.
  - `this` inside a default parameter expression bound to the `this` of the
    enclosing scope. In JavaScript the default value is evaluated in the
    scope of the function that owns the parameter, so `this` is that
    function's own `this`. The transpiler only looked for `this` in the
    function body, so the default expression used the outer `this`: a
    default of `this.v` returned the outer object's value instead of
    throwing, and a default of `this` returned `undefined` instead of the
    receiver.
  - The body of an arrow function or a function expression is an expression,
    and the value of `o.n++` had to be captured before the write-back ran.
    The expression is now captured first, the write-back second, and the
    captured value is returned.
  - The optional call `o.b?.()` short-circuited only the call itself: when
    `o.b` was nullish, the rest of the chain was still evaluated and
    `undefined.c` was reported as a definite `TypeError`. The whole chain is
    now short-circuited, like the optional member access `o.b?.c` already
    was.
- 69e67d3: 族 29 修复 S6：Bug 882 · Bug 890 —— node:util 品牌形参函数的普通调用面 L2
  假红 + env promise 缺 rejected 通道（catch 臂被当成死代码）。
  
  **Bug 882（core 侧根因）** — `promisify` / `callbackify` / `inherits` /
  `isDeepStrictEqual` 这类**品牌形参**函数在**具名导入**调用面
  （`import { promisify } from "node:util"` ⇒ `promisify(readFile)`）报
  `nudo:entry-may-throw`，而**成员调用**面（`util.promisify(readFile)`）正常
  ⇒ 同一函数两种口径。根因：普通调用面把**裸宿主值**（宿主函数 / 宿主构造器
  / 函数声明绑定）原样灌进 `bindTypeVars`，`arg.shape` 解引用 `undefined` ⇒
  TypeError 冒泡 ⇒ 上层记 may TypeError ⇒ L2 假红（原生必不抛）。
  
  - `packages/core/src/algebra/hof.ts` 的 `bindTypeVars`：**无形状的实参不参与
    类型变量绑定**（此前直接解引用 `arg.shape` 崩）。
  - **普通调用面也做实参归一化**（与成员调用面同款）：`hof.ts` 新增
    `setRawArgNormalizer` 注册钩子，`packages/core/src/algebra/exec/class/invoke.ts`
    在加载期注册 `asAbsVal` 门面 ⇒ 两个调用面共用同一归一化 ⇒ 同一宿主函数恒
    同一 Abs 身份 ⇒ **两种口径一致**。
  
  **Bug 890** — env 造的 promise **没有 rejected 通道** ⇒ core 读成「**确定
  fulfilled**」⇒ `catch` 臂被当成**死代码** ⇒ 引擎给出**确定的错值**（原生
  `fs/promises.readFile` / `fetch` / `crypto.subtle.digest` 都可能拒绝）。
  
  - **core 侧零改动**：`settledFulfilledOf` / `then` / `catch` / `$await` 对
    **带 `rejected` 通道**的 promise 处理已经正确（`rejected !== undefined` ⇒
    不判「确定 fulfilled」；`catch` 走「两臂 join」分支；`$await` 把拒绝臂送进
    throw 通道 ⇒ `try/catch` 可吸收 ⇒ catch 臂可达）。本分片只补回归钉。
  - **env 侧改法（`packages/env/src/abs-helpers.ts` 的 `promiseOf()`）**：给
    promise 形状补上 `rejected` 通道 ⇒ 两臂均可能 ⇒ catch 臂保持活：
  
    ```ts
    export function promiseOf(inner: Abs): Abs {
      return makeAbs(
        { k: "eff", eff: "promise", inner, rejected: unknown },
        undefined,
        undefined,
        "exact",
      );
    }
    ```
  
    （`unknown` = env 侧已有的 unknown Abs——拒绝 reason 不可知 ⇒ 两臂均可能；
    `rejected` 是**态信息**，不进 leq / 指纹 / check 等价。）
- 69e67d3: 族 29 主 agent 收口：跨分片组合出来的 4 个缺口。
  
  - **Bug 884（web 侧）**：`web.ts` 的 `structuredClone` 声明已删（node 侧同款
    修法在 `node.ts`）⇒ 回落宿主内建 ⇒ 不可克隆值的 throws 面（宿主
    `DOMException` / `DataCloneError`）不再被 env 声明整段吃掉 ⇒ L2 门禁恢复。
  - **`enforceArgs` 的并集实参过严**（S3 越界发现，主 agent 修正）：实参是**并集**
    （如 `string | undefined`）时，`leqAbs(sum, pt)` 整体判 false ⇒ 旧实现把它
    当「确定不符 ⇒ 必抛 TypeError」，而原生只在 `undefined` 分支抛 ⇒ 可能假红。
    现在**逐成员**判定：只有**全部分支**都不兼容才判必抛，部分分支不兼容判
    may-throw ⇒ 与原生同口径。
  - **Bug 886 / 889 的组合缺口**（S1 删声明 + S5 覆盖推导撞出来的）：web env 的
    `TextDecoder` 声明已删（宿主才有精确的 `RangeError` 与「类不可裸调」语义），
    但 core 的**构造面** `evalBuiltinNew` 不认 `TextDecoder` ⇒
    ① `nudo test` 报「Built-in API "TextDecoder" is not covered by Nudo's type
    inference」（假阳）；② Abs 面与 `$new` 宿主面口径分裂。现在
    `evalBuiltinNew` 补 `case "TextDecoder"` ⇒ 两侧同 builder
    （`makeTextDecoderAbs`），假阳消失。
  - **「已被覆盖」判定里的手写例外已删**（族 29 Bug 865 的根因收口）：core 其实
    已精确建模 `WeakRef`（`evalBuiltinNew` 的 `case "WeakRef"`），但三条既有
    service 契约把 `WeakRef` 当作「未被覆盖的全局」样例钉住，于是判定里留了
    一张手写例外表——那正是 Bug 865 要消灭的「手写白名单」换了个地方继续写。
    现在例外表删除，三条契约的**样例全局**换成真正未被建模的宿主全局
    `Atomics`（core 无 `Atomics` 建模面；它是 `globalThis` 里的数据属性 ⇒
    不触发访问器副作用），契约的**意图**（未建模全局要报 `builtin-unknown`、
    且不与 `unknown-global` 双报）完全保留。
- b0878e3: 契约投影里的 `__proto__` 形参不再被吞掉（族 17 · Bug 606 的 core 侧两处）。
  
  - **投影字段表改无原型**（`algebra/projection.ts` 的 `projectObj`）：槽位被抄进
    一个**普通对象** `fields` ⇒ 键 `__proto__` 的赋值命中
    `Object.prototype.__proto__` 的**原型 setter** ⇒ 该键永不成自有属性 ⇒
    `Object.entries()` 看不到它 ⇒ 契约投影**静默丢掉** `__proto__` 形参
    （zod 产物丢键，而 dts 面走另一条路径是对的 ⇒ 跨产物面自相矛盾）。
    改用 `Object.create(null)`（与 `constraint.ts` 的 `partial()` 同一惯例；
    core 侧消费全走 `Object.entries` / `Object.hasOwn` / `!== undefined` ⇒ 无原型安全）。
  - **键渲染改计算键**（`algebra/codegen-escape.ts` 的 `formatObjectKey`）：
    `__proto__` 虽然长得像普通标识符，但在 **JS 对象字面量**里 `__proto__: v` 是
    **原型 setter**（不是自有属性）⇒ 运行时该键根本不存在（zod 形状丢键）。
    一律写成计算键 `["__proto__"]` —— 计算键是普通自有属性。
- 493b8c2: fix(core): sum 里的**构造器成员**（fn 形状）不再被误判「确定没有此方法」
  
  **病灶**（`packages/core/src/algebra/exec/class/invoke.ts` · `memberLikelyHasMethod`）：
  union 派发面按「成员大概有这个方法吗」过滤 sum 成员，旧判据只有
  prim / brand / obj / arr / tuple / eff 分支 —— **fn 落尾部 `return false`**
  ⇒ sum 里的 fn 成员一律被判「确定没有此方法」⇒ 被跳过 ⇒ 合并 fn 全局的
  **静态成员调用**（`Response.json(x)`）折 `unknown`。
  
  触发面：多个 `@nudo:env` 名合并成**并集**后，同名全局（如 `Response`）是两个
  构造器声明的 **sum** ⇒ `mk(x) { return Response.json(x); }` 的签名从
  `Response | {…}`（单 env 时的精度）退成 `unknown`，并附一条
  `nudo:unknown-inference` warning。
  
  **修法**：给 `memberLikelyHasMethod` 补 **fn 分支** —— 判据改为「fn 的
  **静态槽**（dual-facet：构造器静态成员挂在 fn 的 `shape.slots` 上）里有没有这个名」：
  
  - 静态槽里有 ⇒ 可派发；
  - 静态槽**明确不含** ⇒ 确定没有（原生读 undefined ⇒ 调用 TypeError）⇒ 记
    may-throw + 跳过该成员（该分支不贡献值）；
  - fn **没有静态面模型**（`shape.slots` 缺席）⇒ 判据不足 ⇒ **保守放行**
    （不可判不可抛：宁可多派发一次，不可凭空造 may-throw ⇒ 假红）。
  
  「没有 slots」与「slots 为空对象」的区别已写进代码注释：`slots === undefined`
  = 没有静态面模型（判据不足）；`slots` 存在但为空 = 静态面模型为**空**（表外名
  确定缺席）。另：`Function.prototype` / `Object.prototype` 名（`toString` /
  `call` / `bind` …）沿函数对象恒可得 ⇒ 不得判缺席。
  
  **影响面**：prim / brand / obj / arr / tuple / eff 的既有 union 派发行为**逐字不变**
  （判据分支只新增 fn 一支）；新增的 may-throw 只在「sum 成员是 fn 且其静态面
  模型明确不含该名」时出现（原生该分支确实抛 TypeError）。
- d7ae28a: `for` loop stepping now follows the UpdateExpression (`ToNumeric` ± 1)
  semantics and no longer takes the step expression's value as the loop
  state.
  
  - A `for (let i = …; …; i++)` counter lowered `i++` to `$add(i, 1)`,
    which is the binary `+`: a bigint counter raised `TypeError`
    (`bigint + number` takes the mixed-bigint arm) and a string counter
    concatenated (`"5"++` is `6` natively, the engine produced `"51"`,
    `"511"`, … and ran to the iteration bound). The main `for` path now
    uses `$updateAdd` / `$updateSub`, matching the three other step
    lowerings in the tree.
  - The step closure's return value was used as the `$for` state thread.
    For a sequence step (`i++, n++`) that value is the last element's
    value — the postfix increment's old value — so the loop variable
    stalled or over-ran (`for (let i = 0; i < 3; i++, n++) { n += 10 }`
    folded `11` instead of `33`). The step now only contributes side
    effects and the state thread is always the loop variable itself, the
    same contract the non-declaration `for` fallback path already used.
- edc7590: Statement-level `if` / `switch` no longer roll back the side effects of
  their own test / discriminant.
  
  The fork snapshot (`__fk0_*` for `if`, `__sw0_*` for `switch`) is the
  baseline each branch is restored to when it starts. The baseline has to be
  taken *after* the test / discriminant was evaluated: the snapshot used to
  be emitted before `$fork(...)`, while the test is the first argument of
  that call and is therefore evaluated later — so every side effect of the
  test (a call, a getter, an assignment, an increment) was undone when the
  branch started.
  
  `if (f()) { … }` folded `0` instead of `1`, `if ((n = 5) > 0) { … }`
  folded `0` instead of `5`, and `switch (f()) { … }` folded `0` instead of
  `1`. The test / discriminant is now evaluated into a temporary first, the
  snapshot is taken afterwards, and `$fork` / `$switch` use that temporary.
- 5c750f2: `Object.prototype.toString` now tells an async function from a
  generator.
  
  `Object.prototype.toString.call(async function () {})` was
  `"[object Function]"` for every function shape. The label now follows
  the language:
  
  - `function () {}` → `"[object Function]"`
  - `async function () {}` → `"[object AsyncFunction]"`
  - `function* () {}` → `"[object GeneratorFunction]"`
  - `async function* () {}` → `"[object AsyncGeneratorFunction]"`
  
  The same holds for a method shorthand (`{ async m() {} }.m`), for a
  class method (`class A { async m() {} }` → `A.prototype.m`) and for a
  static class method.
  
  A plain `function f() {}` declaration reports `"[object Function]"` —
  the label the language gives it.
- ed4d259: fix(core): 引擎内部临时名避让补齐 switch / 自增 IIFE / 类 setter 别名 / 循环协议
  （附录 A#4 · Bug 1159）
  
  Bug 1058/1059 约定「引擎内部临时名必须避开用户标识符」，此前落到 `__nudoMp*` /
  调用族 / 可选链 / 短路 / 对象 / 类形参。附录 A#4 登记为「实测无害」的残留经
  逐点探针**全部可触发**（体内确有用户表达式在引擎临时名的块作用域里求值），
  现统一改经 `internalTmpName` / `internalTmpNameSet` 分配：
  
  - **switch 的 case 测试辅助族 / 共享体名**（`__swT` / `__swTV` / `__swTD` /
    `__swAllDone` / `__swTestRead` / `__swEval` / `__swEvalAll` / `__swI` /
    `__swJ` / `__swBody{n}`）：测试 thunk 与臂 thunk 都在该块作用域里求值用户
    表达式 ⇒ 用户同名外层绑定被**遮蔽**（`const __swAllDone = 42` 被读成引擎的
    `false`）或撞 **TDZ**（臂入口注入的 `if (!__swTestRead)` 在用户
    `let __swTestRead` 声明之前读 ⇒ ReferenceError）。
  - **switch 臂 break 标签**（`__nudoSw{n}`）：标签是**信号字符串**
    （`$loopBreak` / `$isBreakTo` 按字符串比对）⇒ 与用户同名标签块相撞时，臂内
    **无标签** `break` 的信号被用户的标签块 catch 吸收 ⇒ switch 不退出、块后续
    语句照跑（错值）。
  - **自增 IIFE**（`expr/operators.ts` 的 `__v` / `__old`、非路径 delete IIFE 的
    `__nudoDelP` / `__nudoDelK` / `__nudoDelD`）：IIFE 体内求值 / 重复发射用户
    表达式（接收者、写目标标识符、父对象、计算键）⇒ 遮蔽或 TDZ。除附录登记项外，
    同文件另发现两处同族残留（标识符后缀 `x++` 的 `__old`、delete IIFE），一并修复。
  - **类 setter 别名载体**（`class-emit.ts` 的 `__nab{i}` / `__nabs`）：thunk 体内
    求值用户 setter 体 ⇒ 遮蔽用户同名外层绑定。
  - **循环协议公共名**（`stmt/statement.ts`）：`for` fallback 的 `$for` 状态线程
    形参 `__n`（测试 / 体 thunk 内联用户源码 ⇒ `let __n = 100; for (i = 0; __n < 3; i++)`
    的条件被读成合成计数器）与 do-while 首轮标记 `__nudoDwFirst`（块级绑定 +
    体 thunk 内联用户体）。
  - **表达式侧两处同族残留**（`expr/function.ts` 的宿主 rest 形参名 `__rest_raw`
    与 `expr/assignment.ts` 的解构赋值 IIFE 形参 `__d`，按同族 grep 指令扩展）：
    前者与用户同名 rest 形参**重复声明**（SyntaxError），后者让默认值表达式读到
    IIFE 实参对象。
  - **for-in 接收者临时名**（`stmt/statement.ts` 的 `__fir{n}`，按同族 grep 指令
    发现的第 4 处）：`const __fir{n} = (用户接收者表达式)` 的初始化器与循环体都在
    该块里求值用户代码 ⇒ 首轮重复声明 SyntaxError；Bug 1139 的重试仅**碰巧**
    推高计数器躲开单名碰撞，两次尝试的序号都被用户占用时宿主 SyntaxError 直接
    冒出 `runTranspiled`。
  
  无碰撞时基名原样返回 ⇒ **产物逐字不变**（9507 条差分语料 + 手写 switch / label /
  类 / 私有名 / delete 语料，`git archive HEAD` 的旧发射器与新版对拍 0 diff）；
  撞名时改名只发生在该源文本内（基名仍由既有计数器决定，计数器行为未变）
  ⇒ **无缓存键 / ABI 变更**。诊断语码与门禁口径不变。
- e20c128: `import { "a-b" as x } from "…"` binds the arbitrary module export name.
  
  ES2022 allows importing an arbitrary module export name. The transpiler
  rendered such a specifier with `String(s.imported)`, but `s.imported` is a
  `StringLiteral` **node** in that form, so `String(node)` produced
  `"[object Object]"`. The generated import statement was therefore invalid
  JavaScript, the whole module failed to evaluate, and the imported value
  silently degraded to `unknown` — `nudo check` then reported a single
  warning and no error, i.e. a false green.
  
  The import side now renders a string export name with its quotes, like the
  export side already did, and the binding lookup strips the quotes to get
  the actual export name.
- abff33b: `instanceof` 按**真实原型链**判定：补上闭 obj 接收者与函数值接收者两面（Bug 205 · 族 43 · 片 S7）
  
  族 02 已把 brand 实例侧（`F.prototype = {}` / `Object.setPrototypeOf(f, null)`）
  从「按构造器**名**匹配」改成「沿记录的原型链做身份比较」。本片补上此前仍
  降抽象的两面，并把宿主口径钉进回归钉。
  
  - **闭 obj 接收者（对象字面量）**：它的 `[[Prototype]]` 恰是
    `Object.prototype` ⇒ 原型链恰是 `[Object.prototype]`（下一环 null）⇒ 与
    右操作数的 `prototype` 做**身份**比较即可定论。此前只有**内建**构造器名
    （`Array` / `Date` / …）折精确 `false`，**用户类 / 用户函数**一律折抽象
    `boolean`：`({}) instanceof F` 的原生值是 `false`，引擎却答「不知道」。
    现在：用户类 / 用户函数 → 精确 `false`；`F.prototype = Object.prototype`
    之后 → 精确 `true`（原型身份命中）。
  - **左操作数是宿主函数**（`function F(){}` / `function () {}`）：转译后进
    `$instanceof` 的左值不是 Abs，此前直读 `left.shape` 崩 ⇒ 引擎 fail-closed
    折 `unknown`。原生 `F instanceof Function` / `F instanceof Object` 都是
    `true`（函数的 `[[Prototype]]` 是 `Function.prototype`）。现在折精确 `true`。
  - **口径更正（宿主实测）**：`new F() instanceof Function` 的原生值是
    **`false`**，不是 `true`——普通函数 `F` 的实例原型链是
    `f → F.prototype → Object.prototype → null`，`Function.prototype` 不在其中。
    只有**以 Function 为基类**的类实例（`class X extends Function`）才是 `true`。
    引擎此前已给精确 `false`（与原生一致），本片保持该口径并写入回归钉——此前
    修复台账里「原生 true」的记述与宿主实测不符，以本钉为准。
  - **不误判护栏**：右操作数的 `prototype` **不可判**时（箭头函数 / async 函数 /
    生成器函数——原生可能**无** `.prototype` ⇒ 定抛 `TypeError`；`bind` 产物——
    可构造但无 `.prototype`）⇒ 保持抽象 `boolean`，不折精确 `false`。引擎替身
    对象（生成器对象等**内部槽** obj）同样不按「闭 obj ⇒ 原型链 =
    `[Object.prototype]`」定论（其真实原型不是 `Object.prototype`）。
  - **已知债（不在本片范围）**：替换 / `setPrototypeOf` 进来的新原型，其**自身**
    的 `[[Prototype]]` 链未建模 ⇒ 引擎诚实降 `boolean`（原生 true/false vs 引擎
    boolean —— sound 不误判）。本片不改既有钉
    `eval-bug-205-instanceof-prototype-chain.test.ts` 的该条断言。
- e3b8791: Iteration follows the protocol of the value being iterated, and the
  iteration protocol is now honoured when it is left early.
  
  - A `Map` or a `Set` was iterated over a snapshot taken when the iterator
    was created, so an entry added during the iteration was never visited
    and a deleted entry was still visited. The iterator is now a live view
    of the receiver.
  - An iterator that is left early — through `break`, `return` or `throw` —
    never told the iterated value about it. The `return` method of a user
    iterator is now called when the iteration is left early, as the
    specification requires, including the cases where the method is missing,
    is not callable, or does not return an object.
  - `for..in` over an instance of a class only visited the own slots of the
    instance and skipped everything on the prototype chain. The prototype
    chain is walked now.
  - A tagged template object was modelled as a plain object: its
    properties were enumerable, it was not frozen, and the array methods
    were missing. It is now a frozen array exotic object, and
    `Array.isArray` reports `true` for it, as in JavaScript.
  - A `String` wrapper object was not iterable, so spreading one was
    reported as a possible `TypeError` even though JavaScript spreads it
    into its characters. A `Number` wrapper is still not iterable, and is
    still reported as a possible error.
  - A user-defined `@@iterator` method was never called by `for..of` or by
    `Array.from`: the loop ran once and the element domain was unknown.
    The iteration protocol is now used, and the number of elements is taken
    from the iterator when it reports that it is done.
  - The members of a user-defined iterable are now read in iteration order
    and with the value the iterator yields, instead of being read as index
    properties.
- 5c750f2: `JSON.stringify` and `JSON.parse` handle the values the language
  handles.
  
  - `JSON.parse` calls the reviver. The callback used to be dropped
    entirely, so its side effects never happened; `JSON.stringify` has
    always called its replacer, and the two now agree.
  - A nested built-in no longer makes `JSON.stringify` report a possible
    `TypeError`. `JSON.stringify({p: Promise.resolve(1)})` is
    `'{"p":{}}'`, and the same holds for a `Map`, a `Set` or a
    generator object nested in the value.
  - A replacer that is not callable is ignored, as in the language.
    `JSON.stringify({a: 1}, new Map())` is `'{"a":1}'` and does not
    report a throw; a constructor such as `Map` is callable and is still
    reported as a possible `TypeError`.
- c80456a: Logical assignment (`||=` / `&&=` / `??=`) only writes in the branch that
  actually assigns.
  
  Only the branch that performs the assignment does a PutValue — `o.a ||= 2`
  does not write when the left-hand side is truthy (no setter call, no
  `TypeError` on a read-only accessor). The write-back used to wrap the whole
  short-circuit result, so the "keep the original value" branch wrote as well:
  a getter-only property raised a spurious `TypeError` (the `nudo check` gate
  reported `may throw TypeError` for code that never throws) and a property
  with a setter had its setter called one time too many.
  
  The write-back now lives inside the assigning branch, while the "keep the
  original value" branch just returns the value it read. The write-back root
  joins the fork binding set, so a write performed inside a branch is joined
  across branches instead of letting the later branch overwrite the earlier
  one.
- e6c4586: LSP 符号 / 观察面与导出面对齐：默认导出、导出类实例方法、CJS 成员导出不再
  整段消失，跨模块调用点补上 `call@` 观察透镜（Bug 753 / 769 / 998 / 1034）。
  
  - `export default function` 此前只存在于 hover / 大纲面，CodeLens 与
    inlayHint 的 interface 档（`● contract / imp` / `⚡ persist interface` /
    `⚡ draft interface`）整段缺失。默认导出现在与具名导出同形。
  - 导出类的实例方法（`Counter.inc`）此前只在 hover 面可见：CodeLens 没有
    interface 档，inlayHint 也没有返回 inlay。类方法现在以 `Class.method`
    为契约键进入两面，与顶层导出函数同形。
  - CJS 成员导出（`exports.f = fn` / `module.exports.f = fn`）此前在
    documentSymbol / workspace symbol / inlayHint / semanticTokens 四个面
    全部不可见，CodeLens 也没有 interface 档——而诊断面却点名该导出。
    四面现在与 ESM 具名导出同形（导出键带 function 档 + interface 档 modifier）。
  - 跨模块调用点（`import { add } from "./lib.js"` 后调用 `add(x, 2)`）此前
    不在调用方文件的 CodeLens 上投影——CLI `nudo test` 已经打印该事实。
    调用方文件现在出现与 CLI 同形的 `call@L4` lens；被导入函数的 entry@
    仍属被导入模块，不在调用方落镜。
  
  core 侧只改了内部未导出函数 `listFunctions` 的函数体（导出类实例方法与
  CJS 成员导出的枚举），未新增任何导出名。
- f87c9f9: fix(lsp/core): IDE 面与 CLI 同源装配注入 + info 级 check 诊断不再被提前砍掉（Bug 785 / 786 / 780 / 779 vite 半）
  
  - **Bug 785**（注入装配）：LSP 侧**从不采集**行内指令（`@nudo:as` /
    `@nudo:replace`）⇒ CLI 与 IDE 对同一份文件给出**相反**的门禁结论与签名
    （IDE 假红：用户声明过 `raw` 是 number，IDE 仍按 string 判
    `raw.toFixed` 不存在并报 `nudo:entry-may-throw`）。新增 **LSP 侧注入装配器**
    `buildLspInjection`（`packages/lsp/src/agent-tools.ts`）—— 与 CLI
    `buildCheckInjection` **同口径**（`@nudo:as` / `@nudo:replace` /
    `@nudo:mock` / env 全局 / 模块图），**不从 lsp 反向 import nudojs**，
    零新增 core / service 导出；agent check 工具面把它交给
    `checkSource({ inject })` ⇒ `nudo/check` 由 `ok=false · 1 error ·
    unknown #partial` 变为 `ok=true · 0 error · string`（与 CLI 同款结论）。
  - **Bug 786**（注入传递协议 + inlay 半）：`CollectAbsInlaysOpts` 新增
    `inject` 字段并透传给 `generalizeFromAst`（core 侧**只改内部函数体**、
    零新增 core 导出 ⇒ 不破 core 冻结面）⇒ inlay 面不再把「行内指令缺席」
    显示成 `unknown`（Nudo 词汇里 = 「推断失败」）。对外交付注入传递协议：
    `buildLspInjection(filePath, source, { loadModule?, modules? }) →
    RunTranspiledOptions`，消费方统一走
    `checkSource({ inject })` / `generalizeFromAst({ inject })` /
    `collectAbsInlays({ inject })`。
  - **Bug 780**（agent 侧）：`nudo.trace` 此前**只读 `params.file`** ⇒ LSP 自产的
    `file://…` uri 形态与 `executeCommand` 位置参数形态都让 `params.file` 变
    `undefined` ⇒ 观察透镜 100% 抛 TypeError。现在 `FunctionToolParams` 收
    `uri` 键（与 `file` 二选一，缺省时报共用入口闸的 `file is required …`
    而不是裸 TypeError），并导出位置参数桥 `tracePositionalArgs([uri, fn])`
    （形态不合法 ⇒ `undefined`，由命令桥报协议层参数形态错误）。
  - **Bug 779**（vite 半）：`checkIssuesToDiagnostics` 在转成 vite Diagnostic
    **之前**就把 info 级砍掉 ⇒ 下游档位过滤器永远看不到 info ⇒
    `nudo.analysis.diagnostics: "verbose"` 对 check 诊断是**空操作**
    （`nudo:assume-relied` / `nudo:invariant-relied` / `nudo:opaque-result`
    永不上屏）。转换点改为保留三档，档位取舍只由
    `filterDiagnosticsByLevel` 决定；info 级走 vite 的 **info 通道**
    （不混进 warn 流），warning 计数不含 info。
- 5c750f2: `Math.min` and `Math.max` now keep a satisfiable range.
  
  The bounds of `min` and `max` were merged the wrong way round, so
  `Math.min(x, 0)` claimed both `> 0` and `≤ 0` at the same time. A
  function that always returns `0` satisfied a `@nudo:contract return
  number().gt(0)` contract, and the value was reported as exactly
  `"pos"`. The bounds are now merged the right way round, so the
  contract is rejected and the value is reported as `"nonpos"`.
- a3c95a4: `o.p++` and `++o.p` read the member exactly once.
  
  A native `o.p++` is one Get plus one Put. The engine split the update into
  an expression part (which evaluated the new value) and a statement-level
  rebinding (which wrote the value back), and both parts emitted their own
  `readPathSrc(path)` — so the member was read twice. A getter therefore ran
  twice (doubling its side effects), and a stateful getter returned a
  different value on the second read, which made even the result of the
  update wrong (`"1:2"` instead of `"1:1"`).
  
  The member target is now self-contained like the identifier target: the
  value is read once, the write-back happens inside the expression, and the
  statement-level rebinding no longer adds a second read or a second
  increment.
- e3b8791: Writing a member now goes through the same checks JavaScript does.
  
  - A write only looked at the receiver's own slots, own accessors and own
    attribute flags: the `writable: false` flag was never consulted for
    functions, class values or indexed properties, and the prototype chain
    was not walked at all. Writing to a read-only property inherited from a
    prototype succeeded silently, and a setter on the prototype was never
    called. The write now follows the ordinary internal method: the
    prototype chain is walked, an accessor without a setter raises a
    `TypeError`, a non-writable or frozen property raises a `TypeError`, and a
    setter is invoked. An instance of a user class is covered too.
  - A write through a proxy rejected only the literal `false` returned by
    the trap, so a trap returning `0`, `""`, `null` or `undefined` was
    accepted. Every falsy result is now a rejection.
  - A write to a built-in prototype was shadowed by the built-in method
    table: after `Array.prototype.push = 5`, reading `Array.prototype.push`
    still returned the built-in function and the write was ignored. The
    receiver's own slot now wins, as the specification's lookup order
    requires.
  - An array's `length` accepted values that are not numbers: `a.length =
    undefined` and `a.length = {}` did not raise a `RangeError`. The value
    is converted to a number first, then checked to be an integer in range.
  - A sealed array accepted a truncating `length` write, `pop()` and
    `shift()` without raising a `TypeError`. The empty array still behaves
    like the original, and an array that was only made non-extensible still
    accepts the truncation, exactly as in JavaScript.
  - `delete a.length` was reported as successful. The `length` property of
    an array is not configurable, so the delete now raises a `TypeError`.
- 7fea13a: Assignments, calls and object literals now evaluate their parts in the order
  JavaScript specifies.
  
  - An assignment to a member expression evaluated the right-hand side before
    the object and the computed key. The member write was emitted as an
    immediately-invoked function whose *argument* was the right-hand side, so
    the value was computed first and the reference second; a computed key was
    inlined into both the read and the write and therefore ran twice. The
    reference (the object, every key, every intermediate value) is now
    evaluated into temporaries first, the right-hand side comes after, and a
    computed key is evaluated once and shared by the read and the write.
  - `o.m(args)` evaluated the arguments before reading `o.m`, so a getter on
    `o.m` ran after the arguments instead of before them. The receiver and the
    member are now read before the arguments are evaluated, and the getter runs
    exactly once.
  - `__proto__: <expr>` in an object literal had its value expression moved to
    the end of the literal, so the side effects of the properties ran in the
    wrong order. The value is now evaluated in place, in source order.
  - `o.a.b = v` wrote back through every level of the path, so a getter on
    `o.a` was also assigned to. Only the last level is written back now; the
    intermediate levels are read, never written.
  - The write-back of a member update (`o.n++`) is pinned by a regression
    test: it must happen at the moment the expression is evaluated, so that
    `if` tests, `switch` discriminants and loop steps see the value before the
    write.
- d56cbd7: Member write-backs now target an assignable binding, so modules with a
  member write-back no longer fail to evaluate when position recording is
  enabled.
  
  With position recording on, the member path root used to be wrapped in
  `$nodoPos(name, line, column)` — a *read* wrapper used to record where a
  value was read. The write-back sites then reused that same expression as
  the *assignment target*:
  
  ```js
  $nodoPos(o, 2, 24) = $del($nodoPos(o, 2, 24), $lit("a"));
  ```
  
  That is not a valid assignment target, so the generated module threw a
  `SyntaxError` when it was compiled, the whole module failed to evaluate,
  and every export of that module degraded to `unknown`. The LSP replay
  surface keeps position recording on, so hovering over any value in a
  module that writes to a member (`o.a = 2`, `delete o.a`,
  `Object.defineProperty(o, …)`, `o.a++`) fell back to the declared shape
  instead of the evaluated one.
  
  The member path now carries the plain binding name separately from the
  instrumented read, and every write-back assigns to the plain name.
- e5b3f38: 族 16 修复 M4：Bug 574 / 575 / 583 / 585 / 587 / 591 / 592 / 596 / 917 / 923 / 969 —— `nudo migrate strip` 的**写盘面**修好：两阶段（先算完再写）+ 事务写盘 ⇒ 语法错文件不再留下半写状态，错误信息点名文件；写目标前检测既有同名 `.js` ⇒ 不再静默覆盖手写 JS（`--backup` 时先备份）；`--backup` 撞名改用 `*.1.bak` 并在输出里交代，不再静默跳过；侧车草稿落在**草稿路径** `*.nudo.draft.js`（不再冒充正式侧车 `*.nudo.js`）；产物的相对模块说明符按真实文件补成显式扩展名（`./helper` → `./helper.js`）；notes 改为**基于 AST 事实**（注释 / 字符串里的 "enum" / "namespace" 不再误报）；`.cts` 产物不再谎称 CommonJS；`.tsx` 明确拒绝（strip 不做 JSX 变换，不再产出 Node 加载不了的 `.jsx`）；单文件路径与目录路径走同一条侧车迁移逻辑（既有 `*.nudo.ts` 一并迁到 `*.nudo.js`，产物契约不丢）；目录级分析按**模块**计数（源 `.ts` 与产物 `.js` 是同一模块，不再翻倍）。
- 089d4ec: `import d, * as ns from "…"` binds the namespace, and an empty class
  expression keeps its `extends` clause.
  
  - The default + namespace import form was flattened into
    `import { default as d, * as ns } from "…"`, which is neither valid ESM
    nor matched by the namespace rewrite (the `*` has to follow the `{`
    directly), so the named branch treated `*` as an imported name and the
    namespace binding folded to `unknown`. The mixed form is now emitted in
    its standard ESM shape and rewritten accordingly.
  
  - A class expression with an empty body took a fast path that emitted
    `$classExpr()` before `classSpecOf` read the `extends` clause, so the
    prototype chain and the class registration were both lost:
    `new B() instanceof A` folded `false` and `extends null` did not raise
    its `TypeError`. An empty body now only takes the fast path when the
    class has no superclass.
- 169ed52: `nudo check` and `nudo check --fix` now analyse the same program, and the gate
  no longer accepts TypeScript-only syntax in a `.js` file.
  
  - `nudo check --fix` fed the analyzer a different input set than `nudo check`:
    the auto-bind setting, the project directory and the injected modules were
    missing, and the mock environment was not assembled. A project could pass
    the gate and still be reported as broken by `--fix`, or the other way
    around. Both commands now build their analyzer input through one shared
    constructor.
  - `--fix` also materialised plans for findings that had been downgraded to a
    warning, so a diagnostic that no longer blocks the gate still wrote a
    sidecar into the user's repository. Only error-level findings are
    materialised now.
  - A `.js` file containing TypeScript-only syntax (`private x = 0`, `x as T`)
    was parsed happily, so the gate reported success on a file that Node cannot
    even load. The parser now picks its plugins from the file extension, and the
    check face reports the syntax error instead.
  - A project-level path environment (`package.json#nudo.env`) was resolved
    relative to the analysed file rather than to the project root, so a
    subdirectory file could not find the environment it declared.
  - Environments are merged with the harvested ones under the same precedence
    the test and service faces use, so a harvested export that does not collide
    with a handwritten environment is no longer dropped.
- 169ed52: `nudo check` no longer loses a failing input, misreports the gate tier, prints
  an unappliable diff, or stays green on a broken sidecar.
  
  - An input file that exists but cannot be read (permissions, I/O) escaped the
    command as a raw `EACCES` message. With `--json` the command printed
    nothing at all, so a CI job got an empty stdout and a non-zero exit code
    without a machine-readable reason. The failure is now reported as a path
    error (`nudo:path-io`) inside the usual JSON envelope, and the human face
    prints the reason plus a `fix:` hint.
  - The warning about an unknown `package.json#nudo.check.profile` always said
    `using default strict`, even when an explicit `check.entryThrows` (or a CLI
    flag) had put the gate into a different tier. The message now names the tier
    that is actually in effect, so it can no longer contradict the report.
  - `nudo check --fix` printed its own `---`/`+++` header in addition to the
    header of the unified diff, polluted the `+++` path field with the
    `[fix] …` explanation, and used absolute paths (which produced `a//…`).
    The diff now has a single header with a relative path, exactly like the
    sibling `nudo test --freeze --dry-run` output, and can be consumed by
    `git apply`.
  - A sidecar that imports something that is not a constraint builder (for
    example `import { totallyBogus } from "@nudojs/core"`) was diagnosed while
    the sidecar was executed, but the diagnosis was dropped as soon as the
    execution result was cached. Because the analyzer runs before the gate, the
    gate itself never saw it: `nudo check` reported success and exited 0 on a
    sidecar that could not be loaded. The diagnosis is now cached together with
    the execution result and reported again on every cache hit, so the gate
    reports `nudo:interface-load` and turns red.
- 169ed52: The disk cache, the LSP and the Vite plugin now agree with the CLI about
  environments, budgets and injected modules.
  
  - The cache key did not contain the effective fork budget, so changing
    `NUDO_MAX_FORKS` still served the previous run's result. The effective
    value (environment variable, then `package.json`, then the default) is now
    part of the key.
  - An invalid `nudo.check.entryThrows` value was reported once per checked
    file. The warning is now printed once per distinct invalid value.
  - `@nudo:as` did not apply to an exported binding, so the tool still reported
    "bindings applied" while the type stayed unchanged. The override now
    matches the exported declaration as well.
  - `--what-if` attached an assumption to the wrong variable when a line ended
    with a comment, and it reported a made-up reason when two declarations
    shared a line. Assumptions are now anchored by statement identity.
  - The LSP and the Vite plugin never applied `@nudo:mock`, so a project that
    checked cleanly in the CLI reported a spurious "may throw" in the editor and
    in the build. Both now assemble the same injection channel the CLI uses.
- 02aa122: fix(core,service): 侧车契约与 zod 产物不再把 `-0` 渲染成 `0`（族 20 · 片 D · Bug 1065）
  
  `-0` 与 `0` 身份不同（`Object.is` / `1/x` 可观察），而 `String(-0) === "0"`
  ⇒ 负号被抹掉 ⇒ 同一个值在三处被渲染成**另一条契约**。
  
  - **core（`packages/core/src/algebra/interface.ts`）**：`litToString` 的 number
    分支改用仓库既有的保真口径 `litKeyString`（`./term.ts`：`Object.is(v, -0) ⇒ "-0"`，
    与 `format.ts` 的 `formatLitValue` 同款判据）；`lengthBound` 的常数界渲染
    （`.length(n)`）同款口径一并改。⇒ 侧车写的 `lit(-0)` 现在**如实**渲染成
    `lit(-0)`：`nudo contract` 回显、`nudo check` 诊断的 `expected:` / `suggestion:`、
    以及侧车 DSL 回写（`nudo contract --emit`）都不再抹掉负号。
    ⇒ **零新增公开导出**（`litKeyString` 是同包相对 import，core 冻结面未动）。
  - **service（`packages/service/src/emit/schema-generator.ts`）**：`case "lit"` 的
    数字分支**保真**写 `z.literal(-0)`（改前是 `z.literal(0)`）⇒ 产物不再
    **比门禁宽**（门禁按 `lit(-0)` 判红、产物却放行 `0` ⇒ 假绿）。
    ⚠ zod 的 literal 走 `===` 口径 ⇒ `-0` 与 `0` 在运行时**不可区分** ⇒ 该处
    **已知有损** ⇒ 产物就地加注释标明（消费方看得见），**不许静默放宽**。
    （zod 的运行时行为本次**未独立复现**——环境无 zod 依赖。）
  
  诊断文本与 zod 产物是**同一个渲染上游**（`formatConstraint` ⇒ `litToString`）
  ⇒ 一处修，两面同时保真。
- f47fd50: Numeric literals that overflow to infinity are no longer folded to `null`.
  
  Babel parses `1e400` as a `NumericLiteral` whose value is `Infinity`
  (the raw text stays "1e400"). The transpiler rendered the literal back to
  source with `JSON.stringify(expr.value)`, and `JSON.stringify(Infinity)`
  returns the four-character string `"null"` — JSON has no representation
  for infinity. That text was pasted into the generated code, so `1e400`
  became `$lit(null)`, the JS `null` literal rather than the string "null".
  
  `return 1e400` folded `null` instead of `Infinity`, `-1e400` folded `-0`
  instead of `-Infinity`, `Number(1e400)` folded `0` and `String(1e400)`
  folded `"null"`. Non-finite numbers are now emitted the same way the
  intrinsics are (`1/0` / `-1/0`, which do not depend on any identifier),
  and `-0` keeps its sign.
- 5c750f2: `Object.defineProperty` now validates the descriptor, and the reflection
  helpers behave like the spec instead of guessing.
  
  - `Object.defineProperty` runs `ValidateAndApplyPropertyDescriptor`.
    Redefining a non-configurable or non-writable property used to succeed
    silently and rewrite the value; it now throws a `TypeError`, and a new
    key on a non-extensible target is rejected instead of accepted.
  - `Object.defineProperties(o, 42)` no longer throws. The second argument
    goes through `ToObject`, so a primitive becomes a wrapper with no own
    properties and nothing is defined.
  - `Object.create(o, undefined)` no longer throws. Passing `undefined`
    explicitly skips the whole step, exactly like omitting it.
  - `Reflect.defineProperty(proxy, …)` returns `false` when the trap
    refuses, instead of throwing a `TypeError`.
  - `Reflect.get` now runs getters, so an object literal with a getter
    returns the getter's value rather than `undefined`.
  - `Reflect.set` honors its fourth argument (the receiver) and uses
    `[[Set]]` semantics on a proxy, so a trap that returns `false` yields
    `false` rather than a thrown `TypeError`.
  - `Reflect.set(array, "length", 3)` now actually changes the length.
  - `Object.keys` / `values` / `entries` no longer claim an exact empty
    tuple for an object with an open key set (the shape produced by
    `Object.groupBy`); they report a `string[]` domain instead of a
    confidently wrong `[]`.
- d2cf3cf: An optional catch binding (`catch { … }`) no longer introduces a binding.
  
  The optional catch binding of ES2019 binds nothing, but the transpiler
  fell back to the hard-coded name `"e"` for the carrier. That binding then
  
  - shadowed an outer binding of the same name, so `catch { return e }`
    returned the caught exception instead of the outer value (`"outer"`
    became an `Error`);
  - swallowed the `ReferenceError` of an undeclared name, so the signature
    claimed the function never throws;
  - collided with the user's own `let e`, which is a duplicate declaration in
    the same block: the module then failed to transpile and degraded to
    `unknown`, while the diagnostic blamed the user's code.
  
  An optional catch binding no longer emits a user-visible binding, so the
  catch body resolves outer names as it normally would.
- 27cc16a: Directive parsing no longer loses or over-applies directives: malformed mock
  tags are reported instead of evaporating, file-level directives only apply
  where they are written, and a case expectation is no longer voided by a
  trailing comment.
  
  - A file-level `/// @nudo:mock-module "fs" from "./mock-fs.js"` was caught by
    the function-level `@nudo:mock` tag pattern, so a correct file produced a
    fabricated `nudo:directive-syntax` warning ("Malformed @nudo:mock …").
    The mock tag now requires a name boundary that excludes the `-` suffix of
    the file-level family.
  - `@nudo:mock` with an empty payload (`@nudo:mock fetch =`, `@nudo:mock g
    from`) matched neither strict grammar, so the directive evaporated silently
    — no mock, no diagnostic, and the analysis ran against the real API. The
    three mock grammars are now closed: a tag that matches the lenient pattern
    but neither strict one is reported through `nudo:directive-syntax`.
  - `@nudo:skip=> number()` (no space between the tag and the payload) dropped
    the whole payload, so the declared return type never took effect and the
    signature degraded from `f() => number` to `f() => any` — an `any` leak into
    the product surface. The separating whitespace is no longer part of the
    required structure.
  - `@nudo:mockfetch = …` (no space between the tag and the name) did not even
    match the lenient tag pattern, so the whole mock was invisible to the
    scanner: zero diagnostics and the analysis ran against the real
    implementation. The lenient pattern now sees the glued spelling and reports
    that a space is required.
  - A `@nudo:case` expectation with a trailing comment (`=> string() // the
    result is a number`) failed to parse and fell back to an explicit `unknown`,
    which satisfies every expectation — the assertion was silently voided and
    the command reported "1 passed" with exit code `0`. The trailing comment is
    now stripped before the expectation is parsed.
  - A malformed `@nudo:case` did not register an argument-region mask, so
    `@nudo:mock` / `@nudo:skip` written inside its arguments leaked out as real
    directives (false positives, methods dropped from the emitted declaration).
    Malformed cases now mask their argument region as well; the malformed-name
    diagnostic is unchanged.
  - A file-level `@nudo:env` / `@nudo:mock-module` written inside a function
    body was promoted to whole-file scope: the environment or the module
    replacement applied to the entire file, with zero diagnostics. File-level
    directives are now position-gated — a line comment inside a function body is
    ignored and reported through `nudo:directive-syntax`, while top-level
    positions (file header, `export` line, between statements) keep working. The
    same gate is applied to the text-level extraction used by `@nudo:import`, so
    the three file-level families now behave alike.
- 27cc16a: The directive grammar now has a single enforcement face: the case-argument
  grammar of the check product, the case emitter, the function census and the
  diagnostic positions are aligned with the parser.
  
  - The check product parses a case witness with its own literal grammar (a
    decimal regular expression, and a string sliced off its first and last
    character). A witness written as `1e3` or `"a\tb"` therefore did not denote
    the value the user wrote, and the contract gate reported
    `witness ⊭ contract` for a witness that was in fact correct — while the
    same file, read by the parser, held a different value. The check product
    now uses the same literal grammar as the parser: JavaScript number
    semantics (exponent, hex, binary, octal, separators) and JavaScript string
    semantics (escapes), and a text that is not a single literal is no longer
    folded into a confident wrong value.
  - The case emitter wrote a string value into the directive text verbatim, so a
    value containing a backslash or the quote character produced a directive
    that no longer re-parsed to the same value — `nudo test --freeze` wrote out
    a case that failed on the next run. The emitter now escapes what the
    grammar requires. Non-finite numbers (`NaN`, `Infinity`) and bigint
    literals were dropped from the emitted case entirely (the whole case was
    abandoned); they are now expressible.
  - A static class method was visible in the signature surface of `nudo check`
    but invisible in the function census of `nudo test` / `nudo health` /
    `nudo contract`, because the census only collected instance methods. The
    census now collects static methods as well, matching the check product.
  - A directive diagnostic carried no position, so every occurrence of the same
    problem was reported at the same place and the product surfaces could not
    point at the offending directive. Diagnostics now carry the position of the
    offending directive.
  - The union splitter of the what-if surface did not treat a backslash as an
    escape inside a string, so a type expression containing `\"` was split in
    the wrong place.
- fbca6fb: fix: 后置条件证明通道的 Φ 侧接线（返回点路径前提）+ 消除 Φ 的假红
  
  上一片（族 65 收口）把「证据面 = Φ ∧ ret.pred」的 Φ 侧**同项**判定补上后，
  留下两件待决：Φ 侧**从未接入**生产（`phi` 参数恒为 `pTrue`），且按其文档
  语义接线**不健全**——Φ 中的界原子可能约束的是**另一个项**
  （`if (x > 0) return y`），蕴含失败会被判 `disproved`（error），而真实结论
  应是「证不出」。
  
  本片把两件都收口：
  
  - **消除假红（前置）**：Φ 侧计入证据面的条件收紧为「**同项** ∧ **蕴含**该约束
    的 pred」（`postcondition.ts` 的 `phiSuppliesConstraint`）。实测口径：
  
    | Φ | 契约 | 改前 | 改后 |
    |---|---|---|---|
    | `y > 0`（同项但不足以蕴含 `y > 10`） | `number().gt(10)` | `disproved`（error，**假红**） | `unprovable`（warning，正确） |
    | `y > 20`（同项且足够） | `number().gt(10)` | `unprovable` | `proved` |
    | `x > 100`（**无关项**） | `number().gt(10)` | `unprovable` | `unprovable` |
  
    ⇒ **Φ 只能把「证不出」升级成「已证明」，绝不制造「确定违约」**；引擎自身
    收窄（`ret.pred`）侧的 fail-closed 口径（守卫弱于契约 ⇒ error）**原样保留**。
  
  - **接进生产**：Φ = 用户引理前提（`@nudo:assume` 的 `assumePhi.phi`）⇒
    `check.ts`（主路径 + skip 分支）→ `ReturnContractAudit.phi` / `.phiPremises`
    → `check-return.ts` → `assertImplies(ret, constraint, { phi })`。
    项身份实测：形参**有契约**时入口 Abs 由 `constraintToEntryAbs` 生成、term =
    **真实形参名** ⇒ 与前提项同项 ✓；形参**无契约**时返回项锚在 α 名 ⇒ 对不上 ⇒
    Φ 侧不生效（保守少证，不假红）。
  
  - **归因不得静默**：证明真的**依赖**路径前提时（去掉 Φ 就证不出），命中的前提
    经 `noteAssumeConsumed` 记进引理账本 ⇒ `nudo:assume-relied`（info）可见——
    用户公理不会被静默消费。skip 分支补齐 `assumeDisplay`，堵住「Φ 被消费却无
    归因」的洞。
  
  - **`@nudo:invariant` 未接**：它是循环携带界（join / 宽化位强制），循环退出后
    的绑定值不必满足它 ⇒ 作为返回点 Φ 不健全。
  
  验证：全仓 `tsc --noEmit`（含测试文件）0 错误；`pnpm run test` **1757 文件 /
  14531 用例全绿**（exit 0）；`check-gold`（recall=precision=1.0）绿；新增
  `core-bug-1094-postcondition-phi-wiring.test.ts`（15 条，含「Φ 永不新增
  `disproved`」的性质不变式）；既有 `core-bug-1080` 的一条断言随假红消除同步
  更新（fail-closed 语义改由 `ret.pred` 侧承载，Φ 侧单列「证不出」）。
  
  **已知边界**：当前 `@nudo:assume` 文法只允许「`名 <= 名`」，而蕴含判定的区间
  上下文只提取**数值**界 ⇒ 前提推不出字面界契约 ⇒ Φ 接线虽已生效（生产路径
  确实把 Φ 交到证明通道），但**暂不翻转任何判据**。要让 Φ 真正生效，需要其一：
  ① `@nudo:assume` 文法支持字面界（如 `d <= 10`）；② 把形参契约事实并入返回点
  Φ（属可靠性政策决策，与 Bug 346「契约面不得当成事实」的既有口径相关）。
  两者都是独立于「接线」的特性，本片未擅自扩展。
- 535adcd: fix(core): `then` / `catch` / `finally` **回调返回值**的 thenable 采纳 —— 结果 promise 的值域不再是 thenable 对象本身（族 50 · Bug 1052 邻面）
  
  原生（ES2023 `PerformPromiseThen` + `PromiseResolve` + `PromiseResolveThenableJob`）：
  回调的**返回值**也要走 `PromiseResolve` ⇒ 返回值是对象且 `Get(then)` **可调用**
  ⇒ 调 `then(resolveFn, rejectFn)` ⇒ 结果 promise 的兑现值 = 该 settle 值
  （**不是** thenable 对象本身）。
  `await Promise.resolve(1).then(() => ({ then: (r) => r(5) }))` ⇒ 原生 **`5`**。
  
  引擎此前只认 `eff(promise)`（`unwrapThenable` 只做「promise ⇒ inner」的单层解包）
  ⇒ 回调返回带 `then` 成员的普通对象时**原样穿过** ⇒ 结果 promise 的值域 =
  **thenable 对象本身**（`promise<{ then: (r) => ? }>`）⇒ 与宿主的 `5` **互斥**
  （wrong-exact）⇒ 该值域一路进 dts / zod / guard / standard 产物面。
  
  **根因**：族 38（Bug 1052 本体）已建立**唯一**的 thenable 采纳机制
  （`thenableAdoption` / `adoptThenableChain`），但只接在 `Promise.resolve` /
  `new Promise` / `await` 三条通道上 ⇒ **回调返回值**这条通道漏接。
  
  **修法**（`packages/core/src/algebra/builtins/promise.ts`）：**复用**族 38 的
  `adoptThenableChain`（**不另造一套**——采纳机制唯一），在 then / catch /
  finally 的**回调返回值记账点**按 `Promise.resolve` 面同款映射：
  `settled`+resolved ⇒ 兑现值；`settled`+rejected ⇒ 拒绝通道（reason）；
  `pending`（`then` 调过没 settle）⇒ 永挂（unsettled，不猜）；`undecidable`
  （采纳面不可判）⇒ 原值 + 永挂；`noThen` / `thenNotCallable` ⇒ 普通值
  （原生 `Get(then)` 不可调用 ⇒ 以该值兑现，不抛 TypeError）。
  
  修后：
  
  - `Promise.resolve(1).then(() => ({ then: (r) => r(5) }))` ⇒ `promise<5>`（原生同）；
  - `Promise.reject("x").catch(() => ({ then: (r) => r(5) }))` ⇒ `promise<5>`；
  - `Promise.resolve(1).finally(() => ({ then: (r) => r(5) }))` ⇒ `promise<1>`
    ——原生 `finally` **不改 settled value**（thenable 只作「等待」用，兑现值丢弃）；
  - 回调返回的 thenable 调 `reject` ⇒ 结果被拒、reason 落 **rejected 通道**
    （`finally` 臂的 reason **替换**原 reason——原生同款）；
  - 回调返回的 thenable 没 settle ⇒ 结果 promise **永挂**（标 unsettled，不猜）；
  - 兑现值仍是 thenable ⇒ **递归**采纳一层（原生同款，深度上限 8 与族 38 一致）；
  - **非 thenable 对照逐字不变**：`then(() => 7)` ⇒ `promise<7>`；
    `then(() => ({ a: 1 }))` ⇒ `promise<{ a: 1 }>`；`then` 不是函数 ⇒
    `promise<{ then: 1 }>`（确定 fulfilled）。
  
  **口径边界（已登记）**：宿主在**微任务**里调 `then`，引擎在求值点**抽象地**调
  （`await` 面 / `Promise.resolve` 面同款近似）⇒ **兑现值**同款，但 `then` 体副作用的
  **时序**与原生不同。采纳面**不可判**（any/unknown/fn/开对象/可选 `then` 槽）⇒ 仍标
  unsettled（settle 不可判，不猜）——与 `Promise.resolve` 面同款。
  
  **未改的记账点（诚实登记）**：纯 **relation** 回调（`fnImpl.relation` 且无
  body/apply）的返回值是**类型层**的值（非运行时对象）⇒ 无 thenable 采纳面 ⇒
  该路径保持原样，未接采纳。
- 5c750f2: Promises keep their rejection channel, and the static methods respect
  their `this` binding.
  
  - A throwing executor now rejects the promise. The rejection used to be
    swallowed, which turned `catch` into dead code and reported a
    confident wrong value.
  - `Promise.all` / `race` / `any` keep the rejection channel instead of
    dropping it, and `race` / `any` no longer settle with the element
    promise itself.
  - `Promise.allSettled` projects each entry correctly: `value` holds the
    resolved value, `reason` holds the rejection reason, and `status`
    distinguishes fulfilled from rejected.
  - A non-callable `then` / `catch` handler passes the value through
    unchanged, as in the language, instead of rejecting the promise.
  - `Promise.resolve` / `reject` / `all` / `race` / `any` / `allSettled`
    are ordinary functions that receive `this`. `Promise.resolve.call(null, 1)`
    now throws a `TypeError` (it used to return a value and report no
    throw), while `Promise.resolve(1)` and `Promise.resolve.call(Promise, 1)`
    keep working.
- 535adcd: fix(core): `Promise.resolve(thenable)` / `new Promise(resolve => resolve(thenable))` 走 **thenable 采纳** —— promise 的值域不再是 thenable 对象本身（族 38 · Bug 1052）
  
  原生（ES2023 `PromiseResolve` / `NewPromiseCapability` + `PromiseResolveThenableJob`）：
  对**非 promise 值**，`resolve(x)` 要取 `then = Get(resolution, "then")`，
  **可调用**则调 `then(resolveFn, rejectFn)`，由它决定兑现值 ⇒
  `Promise.resolve({ then: (r) => r(1) })` 兑现 **`1`**（number）。
  
  引擎此前**只认 `eff(promise)`**（`unwrapThenable` 只做「promise ⇒ inner」的单层
  解包），带 `then` 成员的普通对象**原样穿过** ⇒ promise 的值域 = **thenable 对象
  本身**（`promise<{ then: (r) => ? }>`）⇒ 与宿主的 `1` **互斥**（wrong-exact）
  ⇒ 该值域一路进 dts / zod / guard / standard 产物面（消费方看到「一个带 then 的
  对象」，而运行时兑现的是 `1`）。
  
  **根因**：`thenableRiskOf` 能识别「这个值**可能**自带 then 采纳面」，但它的
  **唯一**用途是给 promise 打 `unsettled` 标记 ⇒ **风险被识别了，采纳却没做**。
  
  **修法**（`packages/core/src/algebra/builtins/promise.ts`）：
  
  - 新增 thenable 采纳机制 `thenableAdoption` / `adoptThenableChain`——把「风险面」
    **一分为二**：`noThen`（确定无 `then`）/ `thenNotCallable`（有 `then` 但不可
    调用 ⇒ 原生按**普通值**兑现）/ `undecidable`（any/unknown/fn/开对象 ⇒ 采纳面
    不可判 ⇒ 仍标 unsettled）/ `settled`（兑现值 / 拒绝 reason）/ `pending`（`then`
    调过但没 settle ⇒ 原生 promise 永挂）；
  - 采纳入口统一走它：`Promise.resolve` 静态臂、`new Promise` 执行器 `resolve`
    采集臂、**以及 `await` 面**（`exec/runtime/async.ts` 的 `adoptThenable`
    **复用同一套**判定与调用，不另造——await 面的既有语义逐字保留）。
  
  修后：
  
  - `Promise.resolve({ then: (r) => r(1) })` ⇒ `promise<1>`（原生同）；
  - `new Promise((resolve) => resolve({ then: (r) => r(1) }))` ⇒ `promise<1>`；
  - 兑现值仍是 thenable ⇒ **递归**采纳一层（原生同款）；
  - 采纳的 settle 语义 = 原生 **first-wins**（`then` 同时调 res 与 rej ⇒ 只认第一
    次；`then` 在 settle **之后**抛错 ⇒ 忽略）；
  - thenable 的 `then` 调 `reject` ⇒ 拒绝 reason 落 promise 的 **rejected 通道**
    （`await` 该 promise ⇒ 抛该 reason，catch 臂可达）；`then` 体抛错 ⇒ promise
    被拒绝；
  - **负控**：`Promise.resolve(1)` ⇒ `promise<1>`；`Promise.resolve({a: 1})` ⇒
    `promise<{ a: 1 }>`；**`then` 不是函数** ⇒ 不当作 thenable（原生
    `Get(then)` 不可调用 ⇒ 以该值兑现）⇒ `promise<{ then: 1 }>`（确定 fulfilled，
    不再是 unsettled）。
  
  **口径边界（已登记）**：宿主在**微任务**里调 `then`，引擎在求值点**抽象地**调
  （`await` 面同款近似）⇒ **兑现值**同款，但 `then` 体副作用的**时序**与原生不同。
  
  采纳面**不可判**（any/unknown/fn/开对象/可选 `then` 槽）⇒ 仍标 unsettled（settle
  不可判，不猜）。
  
  `await` 面此前在 `then` **同时**调 res 与 rej 时**优先取拒绝** ⇒ 现按原生
  **first-wins**（先 res ⇒ 兑现）；该边界**无既有断言覆盖**（`await` 面其余语义
  逐字保留，含「`then` 不可调用 ⇒ 抛 TypeError」的既有口径）。
- e3b8791: Proxy traps are now dispatched and the invariants of the proxy
  specification are checked.
  
  - A proxy with a `get` trap was not checked for the invariant that a
    non-configurable and non-writable property of the target must be
    reported with the same value, so the trap could report a different
    value where JavaScript would raise a `TypeError`.
  - A proxy with an `ownKeys` trap was not checked at all: a duplicate key,
    a key that is not a string or a symbol, a missing non-configurable key
    of the target, or an extra key on a non-extensible target were all
    accepted. The invariant checks are now performed, and the trap is
    dispatched from `Reflect.ownKeys`, `Object.keys` and
    `Object.getOwnPropertyNames`.
  - `Reflect.set` raised a `TypeError` where the original returns `false`,
    and `Reflect.deleteProperty` reported success where the original raises
    a `TypeError` for a non-configurable property of the target.
  - `Reflect.get` and `Reflect.getOwnPropertyDescriptor` did not dispatch the
    traps of the proxy at all.
  - A proxy was only marked as a fresh instance when one of its traps was
    used, so two proxies over the same target could not be told apart. The
    mark is now applied where the proxy is created.
  - A proxy without a `get` trap fell back to reading the target, and the
    getter was called with the target as its receiver. The receiver is the
    proxy now, as the specification requires.
- b6abab4: Proxy traps now receive the real `Symbol` key, not the engine's internal
  `"@@X"` string projection.
  
  - The engine stores symbol-keyed properties under an internal `"@@X"` slot
    name. `obj[Symbol.x]` was transpiled into `$get(obj, "@@x")`, and the
    Proxy `get` / `set` / `has` trap dispatch passed that internal name on as
    the trap's key argument. Handlers that dispatch on the key therefore all
    failed: `typeof k` was `"string"` instead of `"symbol"`, `String(k)` was
    `"@@iterator"` instead of `"Symbol(Symbol.iterator)"`, and
    `k === Symbol.iterator` was always `false`.
  - `Symbol.iterator in proxy` was worse: the `has` trap was never dispatched
    at all, because the `in` operator bailed out early on symbol keys.
  - Symbol-projected keys are now restored to the real symbol at the trap
    boundary. The `in` operator looks the key up by its host identity, so the
    `has` trap fires and a symbol-keyed own property is reported correctly.
  - A user-written string literal `"@@iterator"` stays a string key: it is a
    different property key from `Symbol.iterator` and is still handed to the
    trap as a string.
- 356172a: RegExp state calls evaluate their arguments once, and `delete` dispatches
  the Proxy `deleteProperty` trap exactly once.
  
  - `re.test(x)` / `re.exec(x)` / `re.compile(x)` inlined the very same
    argument source text into two runtime calls (`$invoke`, which performs
    the call, and `$reStateCall`, which reads back `lastIndex`). Every
    argument expression therefore ran twice — a counter incremented by the
    argument ended up at `2` instead of `1`. The arguments are now
    materialized into an array that both channels share. The same fix
    applies to the optional-chain receiver (`re?.test(x)`, `re.exec(x)?.[0]`).
  - `delete o[k]` was emitted twice: once as the expression value
    (`$delRes`) and once as the statement-level write-back (`o = $del(o, k)`).
    On a plain object the second call is idempotent, but on a `Proxy` each
    call dispatched the `deleteProperty` trap, so the trap ran twice while
    the specification allows exactly one call. The trap is now dispatched
    only by the expression channel; the write-back channel merely probes
    whether a trap is present and leaves the target untouched.
- e3b8791: The generated products and the named imports of a module now agree with
  each other.
  
  - The schema product rendered the brand of a generator as
    `z.instanceof(GeneratorFunction)`, which made the generated module fail
    to load with a `ReferenceError`. The brands that are not globals are
    downgraded to `z.unknown()` and the loss is recorded, so the product can
    always be loaded.
  - A named import of a function from an environment module wrapped the
    declared function in a JavaScript arrow function, which dropped the
    declared parameter and return types: the signature showed an invalid
    placeholder and the generated declaration file disagreed with it. The
    named import now yields the declared function itself, so both import
    forms report the same type. The function is still callable: a call and a
    `new` both dispatch to it.
- a069994: fix(core): `@nudo:assume` / `@nudo:invariant` 求值不再复用 generalize 的进程内缓存
  （种子求值绕过 L0）
  
  `generalize` 的 L0（进程内函数签名 memo）键只装**静态身份**（源码指纹 / 依赖 /
  预算等），不含 `@nudo:assume` 引理与 `@nudo:invariant` 循环界这两份**动态种子**
  ⇒ 带种子的求值可能命中无种子缓存（或反之），造成两类用户可见错误：
  
  - **审计面蒸发（误导性假绿）**：同一文件第二次 `nudo check`、只改了无关兄弟函数、
    或 IDE/LSP 先跑过一次无种子签名推导后，带引理的函数会命中缓存而跳过重新求值
    ⇒ 引理消费账本没被填 ⇒ `nudo:assume-relied` / `nudo:invariant-relied`
    不再上屏，用户以为引理没被用上（实际证明仍依赖它）。现在这些场景与冷跑一致：
    relied info 每次都在。
  - **精度泄漏**：种子求值折出的界（如 `1 - d/max ≥ 0 ∧ ≤ 1`）会被写进 L0 ⇒
    之后的**无种子**签名推导（`nudo check` 签名面 / LSP hover）读到它，
    在没有公理的上下文里显示只有引理才能证出的类型。现在无种子推导与冷跑逐字一致。
  
  修复方式：种子非平凡（引理前提非 `true` 或有循环界规格）时，目标函数入口的
  generalize **既不读也不写** L0；其余路径的缓存行为不变（无 `@nudo:assume` /
  `@nudo:invariant` 的项目零变化）。
- 369a42d: Short-circuit operators evaluate their left operand exactly once.
  
  `$fork` only guarantees that the *test* is evaluated once and that the
  arms run lazily — the test value is not handed back to the arms, so
  emitting the left operand's source into an arm evaluated it a second
  time. A getter, a call or a computed key therefore ran twice (four
  times for nested `??`), and an incrementing getter returned a different
  value on the second read, so the result and the surrounding state were
  wrong (`o.x ?? 5` folded `2` instead of `1` for a getter counting its
  own reads; `a[i++] ?? "d"` folded `"undefined|2"` instead of `"x|1"`).
  
  An impure left operand (getter / call / computed key / increment) that
  is reused by an arm is now bound to a temporary first, and the test and
  the arms all refer to that binding. Pure left operands (identifier /
  literal / `this`) keep their previous shape, since re-reading them is
  not observable.
- 29d766d: fix(core): `String.prototype` 的 ES2017 别名 `trimLeft` / `trimRight` 方法值读不再折成 `undefined`（族 41 · Bug 1055）
  
  宿主 `String.prototype` 上真实存在两个 ES2017 别名 `trimLeft` / `trimRight`
  （≡ `trimStart` / `trimEnd`，原生同一内置）。引擎有**两套**字符串方法名集合：
  
  - **方法派发面**（`packages/core/src/algebra/methods.ts`）—— `case "trimLeft":`
    / `case "trimRight":` ⇒ **调用**路径认识这两个别名；
  - **方法值读投影面**（`packages/core/src/algebra/exec/member-diag.ts` 的
    `STRING_METHODS` 白名单）—— 只列了 `trimStart` / `trimEnd`，**漏列**这两个
    别名 ⇒ **读**路径把它们当成「原型上不存在的成员」。
  
  ⇒ 同一引擎两套集合自相矛盾：`s.trimLeft()` 正常返回 `string`，但 `s.trimLeft`
  读出 **exact `undefined`**（原生是 `function`）⇒ `String.prototype.trimLeft`
  走同一张表 ⇒ 同样落 `undefined` ⇒ `String.prototype.trimLeft.call(s)` ⇒
  「property 'call' on undefined」⇒ 硬 `TypeError` ⇒ **L2 门禁假红**
  （`nudo:entry-may-throw`）。
  
  **修法**：`STRING_METHODS` 补 `"trimLeft"` / `"trimRight"` 两个表项（只加表项，
  不动任何导出面）。修后：
  
  - `typeof s.trimLeft` / `typeof s.trimRight` ⇒ `function`（原生同）；
  - `String.prototype.trimLeft.call(s)` / `String.prototype.trimRight.call(s)`
    ⇒ `string`，不再记 `TypeError`（L2 假红消失）；
  - 调用面 `s.trimLeft()` / `s.trimRight()` 不变（≡ `trimStart` / `trimEnd`）；
  - **负控**：表外名字（如 `notARealMethod`）仍折 exact `undefined`，仍记
    `TypeError` ⇒ 没有把整张表改成全放行。
  
  顺带把「表与宿主同名集同源」这条不变量钉住：新回归钉逐名对拍
  `Object.getOwnPropertyNames(String.prototype)`（node v26.10.0 实测：自有方法
  50 个 = 本表 50 个，无漏列 / 无多列），防止「派发面认识、读面不认识」的分裂
  再次发生。
- 7fea13a: `switch` statements and loop bodies now carry the facts that JavaScript
  guarantees at those points.
  
  - A `break` inside a `switch` arm — including inside an `if` inside the arm
    — was emitted as a `return`, which only ended the innermost thunk. The
    statements after it still ran. A `break` in an arm now ends the arm and
    the `switch`, and a `break` that belongs to an enclosing loop still ends
    only that loop.
  - The test of a `case` was emitted like an ordinary argument, so every case
    test of the `switch` ran before the `switch` was entered, even after a
    case had already matched. The case tests are now evaluated in source
    order and stop at the matching one, and each test is evaluated exactly
    once. When the discriminant is abstract and no case can be selected, all
    case tests are still evaluated, so their side effects are not lost.
  - A side effect in a case test was rolled back by the snapshot the arm
    restores, so `switch (1) { case t(1): n = n + 10; break; }` ended with
    `n = 10` instead of `n = 11`. The baseline is now refreshed after the
    case test, so the writes of the test survive while the arms stay
    isolated from each other.
  - The head of a `for (var … of …)` or `for (var … in …)` was lowered to a
    callback parameter. That shadowed the function-level `var` binding, so
    reading it after the loop gave `undefined`, and every iteration created a
    new binding, so a closure captured the wrong value. The `var` head is now
    a function-level binding, shared by all iterations and still visible
    after the loop; `let` and `const` heads keep their per-iteration binding.
  - `for (o.x of …)` and `for (o.x in …)` did not write the iteration value
    back to the member at all, so `o.x` kept its old value. The head target is
    now assigned on every iteration, like in JavaScript.
  - The body of a `for`, `while` or `do-while` loop did not receive the facts
    of its own test. A `for (; x > 0; ) { return x; }` was judged to violate
    a contract of `number().gt(0)`, and `for (; v !== null; ) { return
    v.length; }` was reported as possibly throwing on `null`, even though
    JavaScript never throws there. The loop body now receives the nullish and
    the relational facts of the test, in all three loop forms. The first
    iteration of a `do-while` body is not narrowed, because it runs before the
    test is evaluated.
  - A `break` or `continue` in the body of a `do-while` escaped the whole
    function, because the body was executed once outside the loop. The body
    now always runs inside the loop, so `break` ends the loop and `continue`
    goes to the test.
  - A `case` label did not produce any narrowing fact, so the arm did not
    know which value it matched and the other arms did not know which values
    were excluded. `switch (x) { case 1: return x; default: return 2; }`
    violated a contract of `number().gt(0)`, and `switch (v) { case null:
    return 0; default: return v.length; }` was reported as possibly throwing
    on `null`. The arms now know the matched value and the excluded values.
- 56f308e: Two `switch` defects are fixed: a `default` that follows an empty `case`
  no longer runs its body twice, and a `break` inside a loop nested in a
  `switch` arm breaks the loop again.
  
  - In `case 1: default: body` the default's statements are shared between
    the case arm (which falls through into them) and the default arm (which
    runs them when nothing matches). The fall-through merge appended them a
    second time, so the body ran twice in one arm — `switchDefaultAfterEmptyCase()`
    folded `"dd"` instead of `"d"` and side effects were doubled.
  
  - The "inside a switch arm" marker was carried into nested loops, so an
    unlabelled `break` inside such a loop was lowered as "end of arm" instead
    of "end of loop": the loop ran to completion (`f() => 3` instead of `1`).
    Loop bodies no longer inherit the marker.
- 5c750f2: Symbol-keyed properties stay symbol-keyed, and prototypes no longer leak
  their `constructor` into enumeration.
  
  - A property defined with a symbol key is no longer reported as the
    string `"@@X"`. `for…in`, `Object.keys`, `Object.getOwnPropertyNames`
    and `Object.getOwnPropertyDescriptors` only list string keys, and
    `Reflect.ownKeys` returns the symbol itself (so `typeof` is
    `"symbol"`, as in the language).
  - `Object.assign` copies a symbol key as a symbol key instead of
    downgrading it to a string property.
  - `"@@toStringTag" in obj` is now `false`: the string `"@@toStringTag"`
    is not the same key as `Symbol.toStringTag`.
  - `Object.getOwnPropertyDescriptor(proxy, key)` dispatches the proxy's
    `getOwnPropertyDescriptor` trap. It used to never run and always
    reported a broken descriptor.
  - `Object.freeze` / `Object.seal` / `Object.preventExtensions` record
    key-level flags, so `Object.isFrozen` / `Object.isSealed` report the
    right answer, and a frozen property stays frozen.
  - A function's `constructor` property is not enumerable any more:
    `for (const k in A.prototype)` is empty, as it is in the language.
  - A regular expression exposes its own `lastIndex` property, and
    `Object.getOwnPropertyNames(/x/)` lists it.
- 7fd7468: 族 45 修复 S11：Bug 1058 / Bug 1059 —— 引擎**内部临时名**与用户标识符**避让**。
  
  同根因（Bug 181 的修复只装在了解构临时名族 `_d{n}` / `_n{n}` 上 ⇒ 这里只装了一半）：
  引擎为转译生成的内部绑定一律用**固定名**发射（`arguments` 槽 `__nudoArgs` /
  try 标记 `__nudoTm_{n}` / catch 载体 `__nudoE_{n}` / try 内 return 载体
  `__nudoRet` / 写回载体 `__mutRet` / 函数体 catch 载体 `__nudoFnRet` /
  宿主 rest 形参 `__margs` / `__allArgs` / 匿名默认导出合成名 `__nudoDefaultFn`
  `__nudoDefaultClass`）⇒ 用户源码里写了同名标识符时两种失效形态都成立：
  
  - **同作用域重复词法声明**（Bug 1058）⇒ 转译产物**不是合法 JS** ⇒ `new
    Function` 编译期 `SyntaxError` ⇒ 求值器 fail-closed ⇒ **整模块**导出退化为
    `unknown` + **假** `nudo:opaque-result`（「path not covered, or native」——
    误导诊断）⇒ 门禁 exit 0 **假绿**；连**无关**的导出也一并失去签名。
  - **内层遮蔽**用户同名外层绑定（Bug 1059）⇒ 引擎的 `const __nudoRet = <用户
    表达式>` 在**自己的初始化器**里读 `__nudoRet` ⇒ TDZ `ReferenceError` ⇒ 被
    用户自己的 `catch` 吞掉 ⇒ 原生 `15` 被算成 `0`（wrong-exact）⇒ 签名面写成
    `=> 0` ⇒ 门禁假绿。
  
  修法（`transpile/helpers.ts` 新增 `internalTmpName`）：生成内部名时用
  `userIdentInfo(source).names`（源文本里出现过的**全部标识符词形**，保守超集）
  做避让——撞名则加 `_k` 后缀并跳过已占用名。避让在**整个转译单元**生效（不做
  作用域分析：用户在内层作用域声明的名字同样会遮蔽外层生成的临时名）⇒ 生成名与
  用户标识符词形永不相撞；**无碰撞时原名返回** ⇒ 产物逐字不变；同一源文本 ⇒ 同一
  名 ⇒ 产物**确定性**（缓存键 / 差分语料依赖它）。生成与使用**成对改名**
  （声明 / 引用 / 词法槽绑定三处一致）。
  
  回归钉：`packages/core/src/algebra/__tests__/eval-bug-1058-1059-temp-name-collision.test.ts`
  （1059 结果 `15` 而非 `0`、签名面写 `15`；1058 三族不退化 `unknown`、无假
  `nudo:opaque-result`、无关导出仍拿到签名；负控：内部名逐字不变；确定性：两次
  转译逐字相同）。
- ed4d259: fix(core): this 载体名 `__this` 避让用户标识符（附录 A#4 · Bug 1160）
  
  Bug 1058/1059 约定「引擎内部临时名必须避开用户标识符」。附录 A#4 把 `__this`
  载体登记为「实测无害」并显式留到独立一波（1149 / 1151 的钉子断言了该字面
  形态）——经逐点探针**全部可达**：`__this` 是跨发射器协议（真函数 prologue
  `let __this = $rawThis(this)` / 宿主生成器 hoist 声明，与类/对象方法、构造器、
  访问器 thunk、字段 / 静态块 / `@@hasInstance` 安装 thunk 的首参声明），而这些
  作用域里求值的是用户源码：
  
  - **真函数**（声明 / 表达式 / 生成器）：用户形参同名 ⇒ `let __this` 与形参
    **重复声明** SyntaxError ⇒ 整模块 fail-closed；外层 / 块级同名 ⇒ 体内 `this`
    读到用户绑定、用户读 `__this` 读到载体（自信错值）。
  - **类 / 对象方法 + 构造器**（含函数表达式属性）：宿主签名是
    `(__this, <用户形参>)` ⇒ 用户形参同名 ⇒ 重复形参 SyntaxError；默认参数、
    体内块级同名、`super()` 接收者重绑（块级 `let __this` 劫持重绑）同款失效。
  - **访问器 / 字段 / 静态块 thunk**：thunk 首参 `__this` 遮蔽外层用户绑定
    （getter / setter / 实例字段 / 静态字段 / 静态块 / 具名类 `let C = __this`
    绑定）；静态块顶层 `let __this` 与 thunk 形参重复声明。
  - **`@@hasInstance` 安装 thunk**（静态字段与字符串键静态方法两种形态）：
    值 / 方法体在 thunk 内求值 ⇒ 同款遮蔽。
  - **类名恰为 `__this`**：静态块 `thisParam` = 类名与 thunk 首参同名 ⇒
    重复声明 / 自遮蔽。
  
  修法：**单一来源** `helpers.ts` 的 `thisCarrierOf(opts)`——根转译单元
  （`transpileFile` / `transpileBodyNode`）经 `internalTmpName("__this", opts)`
  在入口分配一次并写入 `opts.thisSlot`，全部声明方与 `thisParam` 读方经同一
  函数取同名（避让口径 = `userIdentInfoOf(opts)` = 源文本词形 ∪
  `opts.userIdents`；撞名加 `_k` 后缀）——**不造第二套命名机制**。
  
  无碰撞时基名原样返回 ⇒ **产物逐字不变**（9485 条差分语料 + 19 条手写
  方法 / 访问器 / 箭头 / 类字段 / 静态块 / 对象方法 / `new.target` / `super`
  语料，`git archive HEAD` 旧发射器与新版对拍 0 diff）；撞名改名是源文本局部
  分配（确定性：同源 ⇒ 同名）⇒ **无缓存键 / ANALYSIS_ABI 变更**。诊断语码与
  门禁口径不变。
- ae69b28: Two `return` statements in the same lexical block inside a `try` no
  longer break the whole module.
  
  A `return` inside a `try` region is emitted with a fixed temporary name
  (`const __nudoRet = …`). Two such returns in the same block were a
  duplicate `const` declaration, which fails at compile time with
  `SyntaxError: Identifier '__nudoRet' has already been declared` — the
  whole module then fails closed, so every function in the file degraded to
  `unknown` / `never` and `nudo check` lost the signatures of unrelated
  functions. Merely having the two returns in the source was enough; the
  dead code never had to run.
  
  Each return now takes its temporary in a block of its own, so the
  bindings no longer collide. The `return` stays inside that block, which
  does not change the function-exit semantics.
- 5c750f2: Typed array construction and `set` now reject what the language rejects.
  
  - `new Uint8Array(buffer)` checks that the remaining bytes are a whole
    number of elements. A buffer whose length is not a multiple of the
    element size now throws a `RangeError` instead of being silently
    truncated to a shorter array.
  - `%TypedArray%.prototype.set` checks that source and target hold the
    same kind of element. Copying an `Int8Array` into a `Uint8Array` is
    rejected with a `TypeError`; copying between two arrays of the same
    element type keeps working.
  - `%TypedArray%.prototype.set` converts every element with `ToNumber`
    (or `ToBigInt` for bigint arrays) and reports the failure. A source
    holding a value that cannot be converted now throws a `TypeError` (or
    a `SyntaxError` for a non-numeric string) instead of being accepted
    silently.

## 1.15.2

### Patch Changes

- 4513a45: Fix a 5.5x yargs regression from the Bug 116 strict seam: guard shadow
  rebinding emitted the **guarded identifier** as an arrow parameter
  (`((arguments) => THUNK)(…)` for `if (arguments.length === 0)` style
  discriminant/nullish/typeof/rel guards), and `arguments`/`eval` are
  illegal binding names in strict code — the whole module body then died
  at `new Function` compile time with "Unexpected eval or arguments in
  strict mode", fail-closed to empty exports, and since failed evals are
  never memoized every analysis re-transpiled the file (yargs check
  5952ms → 1161ms after the fix). Guard names that cannot be bound in
  strict mode now skip the narrowing wrapper entirely (same all-or-nothing
  skip as fork-binding collisions — narrowing is a precision gain, not a
  semantic obligation). The `"use strict"` prefix itself is now scoped to
  sources with ESM syntax (`sourceHasEsmSyntax`: static `import` / any
  `export` statement ⇒ definitely ESM); sources without it follow Node's
  `.js`-without-`type:"module"` default and stay CommonJS/sloppy, so
  sloppy-legal constructs (implicit global writes, `arguments` bindings)
  no longer miscompile in CJS files. Docs: the levenshtein
  `@nudo:invariant` example splits its L2 expectation
  (`--ignore-throws RangeError`, mirroring the engine test suite) for the
  legitimate `Array.from` array-like-length may-throw.

## 1.15.1

### Patch Changes

- 76dee40: Category-decision & Proxy-model cluster (root-cause class C7) from the
  differential bug report: `Object.prototype.toString` tags abstract
  bigint prims as `"[object BigInt]"` via an explicit prim-tag map, and
  bigint `.toString` routes through `BigInt.prototype.toString` with
  literal-radix domain checks (Bug 105); abstract bigint prims are
  recognized by arithmetic/bitwise coercion — mixed `bigint ⊗ number`
  folds the native TypeError (or records may-throw for abstract sides)
  instead of the impossible `number | string`, and `b / 0n` / `b % 0n` /
  `b ** -1n` throw RangeError (Bug 106); borrowed builtin-prototype
  methods brand-check the receiver (`Number.prototype.valueOf.call("5")`
  throws instead of folding `"5"`), with `Object.prototype` /
  `Array.prototype` staying generic and Array mutators on primitives now
  throwing (Bug 108); `new <proxy>` routes to the proxy's target
  [[Construct]] (or `construct` trap with result validation) instead of
  re-entering the `Proxy` constructor (Bug 122); `typeof`/`instanceof` on
  a proxy see through to the target (`typeof new Proxy(fn, {})` folds
  `"function"`, `p instanceof Function` folds true) (Bug 123); the
  object-level proxy traps `deleteProperty` / `defineProperty` /
  `setPrototypeOf` / `preventExtensions` / `getPrototypeOf` are dispatched
  with strict/Reflect throw-vs-boolean semantics (falsy trap results
  throw in Object paths) (Bug 124).
- 3f3b080: Follow-up to the member-surface and throws-domain clusters: the fn face
  of `Function.prototype` (host `fn.prototype` member read, Bug 92) and the
  proto projection used by `Object.getPrototypeOf` (`protoBrandAbs`) were
  two distinct Abs values for the same native object, so
  `Object.getPrototypeOf(g) === Function.prototype` folded wrong-exact
  `false`. `functionProtoAbs()` is now the single resident value used by
  both the fn-shape and base-class-value arms of `protoOfRecv` and the
  host-function `.prototype` read (Bug 58/85 suite restored; native
  `extends null` class values still resolve to `Function.prototype`).
  `@nudo:invariant` levenshtein main-target case now splits its L2
  expectation (`ignoreThrows: ["RangeError"]`) for the legitimate
  `Array.from` array-like-length may-throw added with Bug 129, and the
  #136 regex-capture signatures are re-pinned to their sound domains —
  the zero-iteration arm of `while ((m = re.exec(s))) … return null` now
  joins (Bug 99), so `parts`/`named`/`orAlt` keep their native `null`
  arm instead of the previously pinned unsound exact.
- a3a5dee: Host-record prototype-chain pollution cluster (root-cause class C6) from the
  differential bug report: class-spec records (`methods`/`staticMethods`/
  `statics`/…) are registered as null-prototype objects and every dispatch
  site reads them with own-property semantics, so `Object.prototype` names
  (`toString`, `hasOwnProperty`, `constructor`, `__proto__`, …) are no longer
  misread as class members — `c.toString()` stops folding `"[object
  Undefined]"`, `c.hasOwnProperty(k)`/`c.valueOf()` stop throwing phantom
  host TypeErrors, and `c.constructor === C` folds true (Bug 90).
  `DataView.prototype` dispatch consults `DATAVIEW_ACCESS_BITS` with
  `Object.hasOwn`, so unmodeled methods (`toString`, `valueOf`,
  `hasOwnProperty`, …) no longer fold the `number` domain or phantom
  RangeErrors (Bug 91). `D.hasOwnProperty("m")` recognizes own static
  methods/accessors as non-enumerable own class-value properties
  (own-only — ancestor statics answer false).
- 3338ae5: Computed-key member calls keep their receiver: `obj[key]()` where the key
  is a non-literal expression (a variable, `Symbol.iterator`, any runtime
  value) used to fall through transpile to `$call($idx(obj, key), …)`,
  which has no receiver channel — the method body's `this` read failed and
  builtin brand checks assumed a throw, folding exact `never` (native: the
  real result). New `$invokeKey` / `$optionalInvokeKey` runtime helpers
  fold the key (ToPropertyKey literal + well-known symbol → `@@name` slot)
  and re-enter the full `$invoke` dispatch with the receiver bound;
  optional chains (`obj?.[key]()`, `obj[key]?.()`, mid-chain hops) route
  through a new `invokeKey` chain hop instead of the receiver-less `call`
  hop. Bonus precision: static `"ab"[Symbol.iterator]().next().value`
  folds `"a"` (iterator face reuses the `values` single source of truth),
  and generator `it[Symbol.iterator]() === it` folds `true`.
- 471ddb3: Loop-return join soundness (root-cause class C9) from the differential bug
  report: a `return` inside a `while`/`for` body with an abstract test no
  longer drops the zero-iteration path — the body's return value is
  collected as one arm and the post-loop statements as the sibling arm
  (`whileGuard(x)` with `any` folds `any | 0` instead of the unsound exact
  `0`); `NudoThrow` still propagates and definite-true loops keep bubbling
  (Bug 99). Generator/async thunk bodies are the target boundary of
  `$loopReturn` — absorbed arms merge into the generator terminal value
  domain / the promise inner domain (`async f(x){ while(x<0) return 5;
  return 9; }` folds `promise<5 | 9>` with no phantom number arm), which
  also fixes the pre-existing fork/switch-in-generator phantom-arm family.
  Bug 1 (guarded plain-variable return contracts) was already fixed by a
  prior commit (verified against the report's repro matrix).
- 2ab2f46: `JSON.stringify` renders regex match results as arrays: a
  `String.prototype.match` / `RegExp.prototype.exec` result is a native
  Array (only index elements enumerate into JSON), but the engine modeled
  it as a plain object shape whose `length`/`index`/`input` slots all
  serialized — `JSON.stringify("abc".match(/b/))` folded
  `{"0":"b","length":1,"index":1,"input":"abc"}` instead of `["b"]`.
  Match/exec/matchAll-element results now register an array view
  (`matchArrayViews`) that the three JSON consumers honor by serializing
  the 0..n-1 slots as an array, with the `length` slot explicitly
  non-enumerable (the only non-enumerable own prop on the native result);
  `Object.keys({...m})` enumeration matches native. MatchAll elements are
  remodeled as `matchResultAbs` itself, so `[...ms][0].index` /
  `.input` fold exactly. The `#136` member-read surface (`m[0]`,
  `m.length`, `m.index`, `m.input`, named groups) is unchanged.
- babee2b: Member-surface wrong-exactness cluster (root-cause class C2) from the
  differential bug report: non-constructible namespaces (`Math`/`JSON`/
  `Reflect`/`Intl`) no longer fabricate a `.prototype` brand — the read folds
  exact `undefined` and `Function.prototype` types as `"function"` (Bug 92);
  generator functions keep a distinguishable `.prototype` object (declaration
  + expression forms) while async/arrow controls stay `undefined` (Bug 93);
  string-form TypedArray indexes (`v["1"]`) fold the element domain instead
  of exact `undefined` (Bug 102); writes to getter-only builtin accessors
  (`v.length = 5`) throw the strict `TypeError` (Bug 103); `new
  <function declaration>()` instances resolve `f.prototype` members and
  `"k" in new f()` walks the registered chain (Bug 113); every well-known
  symbol class member (`Symbol.iterator`/`Symbol.species`/…) survives
  definition via the `"@@X"` projection and builtin constructors expose
  `@@species` (Bug 114). Residual: `Object.prototype` legacy accessors
  (`__defineGetter__` family) now answer `in` exact true (Bug 15 family).
  Bug 6/10/14/15/16/17 were already fixed at HEAD (verified, no change).
- 4c6666b: Mutation/state/write-back cluster (root-cause class C3) from the differential
  bug report: statement-position write-back now covers member targets
  (`Object.defineProperty(o.p, …)`, `C.prototype`) and optional-chain
  `delete o?.a` (Bug 87/111); `String.prototype.match/matchAll` honor the
  pattern brand's tracked `lastIndex` with the spec `matchAll` flag rewrite
  (Bug 94); argument-position global `match/replace/replaceAll` reset the
  regex binding's `lastIndex` (Bug 96); `RegExp.prototype.compile` recompiles
  the receiver — source/flags/flag getters/lastIndex fold fresh values and
  invalid patterns throw `SyntaxError` (Bug 126); `String.prototype.replace/
  replaceAll` dispatch through a `@@replace` slot installed on the pattern
  (Bug 81); accessor→data descriptor redefinition drops the stale getter and
  merges flags (Bug 84); `Object.defineProperty/defineProperties` on
  tuple/array receivers install/truncate/extend indexes and length instead of
  silently dropping (Bug 86); descriptor keys coerce via `ToPropertyKey` —
  symbol/boolean/null/undefined keys install (well-known symbols behind the
  `@@X` projection) (Bug 117); non-primitive descriptor `value`s (fn/obj/
  tuple/bigint/symbol) keep their Abs instead of folding `undefined`
  (Bug 118); `Object.assign` uses `[[Set]]` semantics — the `__proto__`
  accessor fires and inherited non-writable data properties throw (the
  `proto-slot-key` assign pin is re-anchored to native) (Bug 128);
  Set/Map deduplicate non-literal keys by reference identity with exact
  size/get/has/delete folding and soundness guards (Bug 88);
  `new RegExp(undefined)` folds the empty pattern `(?:)` (Bug 95).
- 1fed4a4: Placeholder-callable cluster (root-cause class C5) from the differential
  bug report: the generator `@@iterator` slot is now a self-returning
  method (`it[Symbol.iterator]() === it` folds true; re-entering through
  the slot — `.next()` / spread — no longer proves a phantom TypeError)
  (Bug 83); user-class instance/static method first-class values carry an
  `apply` hook that re-enters ordinary dispatch with the caller-supplied
  receiver, so borrowed `m.call(c)` / `m.apply(c, [])` / `m.bind(c)()` and
  HOF-passed method values fold the real result instead of exact
  `undefined` (Bug 89). Bug 12 (WeakMap/WeakSet method calls) was already
  fixed by a prior wave (verified, no change).
- 70631ed: Protocol single-source cluster (root-cause class C8) from the differential
  bug report: array destructuring of `Set`/`Map` consumes the same element
  side tables as spread/`for..of`/`Array.from` (`[a, b] = new Set([1,2])`
  binds real elements; `Map` destructuring yields `[k, v]` tuples) instead
  of folding `undefined` and false TypeErrors (Bug 82); `for..in`
  re-checks key presence per iteration over the live binding, so keys
  deleted before being visited are skipped (Bug 98); TypedArray HOF
  callbacks run once per element for known lengths (≤1024 unroll cap),
  making side-effect counts exact (Bug 100); `Array.from` consults the
  object's `@@iterator` before the array-like half — a non-callable
  iterator throws, a callable/abstract one yields the iterator path instead
  of an exact empty array (Bug 110).
- 367ef5a: Throws-domain cluster (root-cause class C1) from the differential bug
  report: `Object.setPrototypeOf` on frozen/sealed/non-extensible targets
  throws `TypeError` (shared `protoChangeAllowed` with `Reflect`) (Bug 120);
  `Object.keys/values/entries/getOwnPropertyNames`, `for..in`, `Object.assign`
  and object spread project TypedArray index keys `"0".."n-1"` from the
  length slot instead of folding an exact empty view (Bug 125 + residual);
  `Object.freeze/seal` on a non-empty TypedArray throws / records may-throw
  (Bug 129); `String.raw` misuse throws / records `TypeError` (Bug 97);
  `new <TA>(buffer, byteOffset, byteLength)` validates bounds and alignment
  (Bug 101); `Array.from({length: 2**32})` hits the `RangeError` ceiling
  (Bug 104); literal digits/radix domain checks hoist above the receiver
  guard (`Math.random().toFixed(500)` throws) and `toLocaleString` no longer
  passes args to the redirected host `toString` (Bug 107); spread/rest copy
  enumerable own properties only (Bug 109); private-name access on a closed
  plain object throws (Bug 115); module bodies run strict — `new Function`
  seam prefixed with `"use strict"` and `arguments.callee` read/write/delete
  throw (Bug 116); TypedArray construction and `.from` convert items
  (bigint/symbol mismatches throw) (Bug 131). Bugs 5/7/11 were already fixed
  at HEAD (verified, no change).
- 8dd2b50: Transpiler special-case cluster (root-cause class C4) from the differential
  bug report: `this.#x++` / `#x--` / `#x ||= v` on private fields transpile
  instead of raising `nudo:unsupported` and fail-closing the whole module
  (Bug 80); function-declaration bindings passed to `Object.*`/`Reflect.*`/
  `in`/`JSON.stringify`/coercing globals are normalized to Abs at the
  `$invoke` argument choke point, so `Object.keys(declaredFn)` no longer
  crashes the builtin dispatch with an internal TypeError (Bug 85); computed
  accessor keys in object literals are evaluated exactly once (Bug 112);
  `super.x` in a static field initializer resolves through the parent
  constructor's statics instead of the instance prototype chain (Bug 119).
- 725c8e4: `Reflect.construct` argument-slot fix (root-cause class C10): the shared
  `enforceArgsList` call indexed `args[2]` for both `apply` and `construct`,
  so the valid two-argument `Reflect.construct(A, [])` was analyzed as an
  unconditional TypeError while genuinely invalid forms (non-object
  argsList, non-constructor newTarget) passed silently. argsList is now
  validated at `args[1]` for `construct`, and a present `newTarget` is
  checked for constructability (Bug 121).

## 1.15.0

### Minor Changes

- 8faa2b0: **BREAKING** (runtime floor): `engines.node` raised from `>=20` to `>=22` on all published packages. Node 20 reached end-of-life on 2026-04-30, and the nightly engine-smoke matrix only covers Node 22 (the `packageManager`-pinned pnpm already requires `node:sqlite`, i.e. Node >= 22.5, to orchestrate at all). No code or API changes — installs on Node 20 will now warn per npm `engines` semantics.

### Patch Changes

- aae0f96: Fix stale-cache windows in cache keys and session eviction. `nodeHarvestCacheKey`
  floored `mtimeMs` to whole seconds (same-second, same-size rewrites of
  `@types/node` reused a stale harvest — now uses the raw float mtime, matching
  the repo-wide `mtimeMs+size` strict-equality contract). The path-env cache
  key/validation only compared `mtimeMs` (coarse-mtime filesystems could keep
  serving a stale `defineEnv` factory and re-register it, self-perpetuating — now
  `mtimeMs+size`, and the direct-import URL query carries `size` so the ESM
  module cache can't replay old content). The path-env fallback copy filename
  hashed only `path:mtime` — rewritten content now hashes into the filename so a
  changed file gets a new URL and the ESM cache invalidates naturally. Harvest
  caches (`harvestCache`, node not-found cache) had no production eviction —
  `clearAnalysisSessionCaches()` now clears both, so `pnpm install` / watcher
  rounds see upgraded or newly installed `@types` without a process restart.
  `checkMemoKey` now normalizes `filePath` via `stablePathKey` (same file no
  longer occupies two entries under different path shapes).
- 1ccff57: Fix unsound strict numeric endpoints under IEEE rounding. Strict bounds
  (`gt`/`lt`) synthesized by endpoint arithmetic (add/sub/mul/div, linear
  interval propagation) could round *inward* past the true infimum/supremum and
  produce false proofs — e.g. `x >= 1 && y > 1e-16` proved `x + y > 1` while
  `f(1, 1.05e-16)` returns exactly `1` in IEEE arithmetic. Strict endpoints are
  now calibrated with a float-discreteness witness (`x > a ⟺ x ≥ nextUp(a)`):
  when the witness result collides with the endpoint, the bound steps one ulp
  outward (`gt(nextDown(E)) ⟺ ge(E)`), so `x > 0 ⟹ x + 1 > 1` now correctly
  reports `> 0.9999999999999999`. Non-strict bounds are unaffected (fl
  monotonicity). Also: `gt(x, NaN)` (a vacuously-false predicate from `0/0`
  literals) is no longer collected as a numeric bound endpoint, matching the
  existing NaN exclusion semantics. Contracts that relied on the old false
  strict bounds (e.g. the `interface-derivation` example's `x>0 ⟹ x+4>4`) now
  correctly fail — the example and docs were updated to sound forms
  (`ge(0) ⟹ ge(4)`).

## 1.14.1

### Patch Changes

- c19bd48: Host-global function collection no longer leaks Node lazy-getter warnings, and check hints point at the env directive (fix-12 batch).
  
  - `hostGlobalFnIds` skips accessor properties by descriptor shape (deny-by-default) instead of a name denylist — bare-node embedding consumers no longer emit `ExperimentalWarning`/`DeprecationWarning` for localStorage, punycode (DEP0040), sys (DEP0025), wasi/ffi; only the empirically warning-free, function-valued accessors (`Buffer`, `assert`, `events`, `stream`, `node:test`) are read. Future warning-emitting lazy getters are skipped automatically (fail-closed); parity probe on node 26 confirms an identical 122-function collection set.
  - Opaque-result diagnostics now suggest `/// @nudo:env` when the file imports builtin modules with no env active.

## 1.14.0

### Minor Changes

- 0d9e7de: Pure-expression equality folding and the `@nudo:invariant` loop lemma close #175/#176 — `const d = a === b ? 0 : Math.max(a.length, b.length); const max = Math.max(a.length, b.length); return max - d` now proves `ge(0)` with no directive, and levenshtein-style DP loops gain a user-declared invariant channel.
  
  - `sub` folds `x − x` to exact `0` (NaN arm preserved) when both operands carry structurally equal terms that pass `isDeterministicTerm` — `len#N` identity-minted leaves plus a deterministic host whitelist (`Math.max/min/…`, arithmetic). Adoption re-anchors, `get` member reads and `arg${i}` placeholders are rejected, so structurally-equal-but-distinct values never fold
  - `sub` now consumes `@nudo:assume` premises (symmetric to `divAssumeBounds`): `@nudo:assume d <= max` proves `max - d ≥ 0` — the subtraction formulation of the similarity lemma previously had no working channel
  - Domain-shared values (arr element handed to two index reads, for-of single representative, callback element args) are marked at hand-out (`len-sharing.ts`): `abstractLen` mints a fresh `len#N` per read and the reflexivity fold rejects marked operands — `xs[0].length - xs[1].length` no longer falsely folds to `0`
  - `@nudo:invariant <name><path> <rel> <number>` (`dp[*][*] >= 0`, scalar `last >= 1`): loop analogue of `@nudo:assume` — parsed in core, seeded per target entry, enforced at loop join/widen on the named binding (element domains / object slots drilled by `[*]`/`.ident`), cleared at call boundaries, audited via `nudo:invariant-relied` info (+ `nudo:invariant-invalid` for bad syntax). Unguarded `dp[m][n]` keeps its honest `number | undefined` OOB read face
  - `Array.from({length}, mapFn)` hands the callback a bounded index (`ge(0)`, plus `lt(length)` when the length term is available); the same bounds now apply to abstract-receiver `.map/.forEach/.reduce/...` callback indices and `entries()`; the array-like missing-slot seed no longer pins a false literal `0`

## 1.13.0

### Minor Changes

- f5c0c6e: Guard-equality path facts and sum anchoring close the normalised-similarity derivation chain (#170) — `@nudo:assume d <= max` now proves `1 - d/max ∈ [0,1]` when `max` comes from `Math.max(a.length, b.length)` and the body guards `max === 0`, with no per-callee sidecar bounds.
  
  - `===` / `!==` on undecided operands now carry symbolic `eq`/`ne` predicates (previously folded to an unconstrained boolean), so `$fork` pushes the equality fact into branch Φ — the else arm of `max === 0 ? … : …` knows `ne(max, 0)`
  - `numericBounds` tightens an endpoint when a `ne(x, n)` fact matches its value: `x ≠ 0 ∧ x ≥ 0 ⇒ x > 0` (cross-source order-independent: the bound and the exclusion may live on the pred and Φ respectively); supplies the strict positive denominator that relational division folding requires
  - `cmp` no longer applies brand `ToPrimitive` unboxing for `eq`/`ne` — strict equality has no coercion (`new Number(5) === 5` stays false)
  - `@nudo:assume` local anchoring descends into fork-join sums: each member's term α-renames to the local's name (on that arm the member's value **is** the local), so a `d = cond ? 0 : Math.max(...)` callee result still matches the lemma; literal members keep their exact identity
  - `0 / x` with a provably non-zero, non-NaN denominator folds to literal `0` — the literal arm of such a sum no longer poisons the joined quotient bounds

## 1.12.0

### Minor Changes

- e4e491f: `@nudo:assume` name resolution extends from parameters only to parameters ∪ top-level `const`/`let`/`var` locals of the anchored function's body (#165).
  
  - names resolve against plain `Identifier` declarators among the body's direct statements — destructuring, nested blocks, and `for`-init declarations stay out; unknown names fail with `nudo:assume-invalid` (`name(s) not bound as parameters or top-level locals`)
  - locals follow SSA semantics — the lemma anchors the bound value at its definition point and applies to the end of the scope; after a reassignment the relevance conservatively lapses (no fold)
  - anchoring activates only in the target function's own frame — callee frames see an empty premise slot, so same-name locals there cannot mismatch
  - constant bounds still belong to sidecars; since a sidecar cannot reach a function's own locals, a local's constant contract goes on the producing callee's return (e.g. a levenshtein sidecar `return number().ge(0)`)

### Patch Changes

- 1881f97: Fix 38 differential bugs (wrong-definite values / false throws / missed throws) found by native-oracle differential testing, plus remove the differential harness's `concrete()` blind spot.
  
  Call-site semantics (Bug 46/55/70/47, F1/F4/F5):
  
  - receiver injection is call-site-correct via the `$call` thisVal channel — dynamically-assigned/re-assigned/computed-key methods bind `this` (no more false always-throw `TypeError`)
  - `super.x = v` (instance methods/ctors, incl. compound + computed) emits `$setSuper`/`$setSuperObj` with native setter-lookup semantics (was: invalid transpiled JS, hard `SyntaxError`)
  - object-literal `async m()` wraps in `$async` (returns a Promise, not the raw body value)
  - computed Symbol-key destructuring (`{[Symbol.iterator]: it} = arr`) binds; nested rest patterns (`...[b, c]`) and catch-param patterns (`catch ([a,b])` / `catch ({v})`) no longer drop bindings; un-lowerable rest LVals fail closed
  
  Object identity & prototype chains (Bug 56/57/58/63/64/65/67/68/71):
  
  - Proxy retains target + dispatches `get`/`has`/`set` traps (`set` returning `false` throws strict `TypeError`); `Array.isArray(proxy-of-array)` → true
  - `arguments` is branded (`Array.isArray(arguments)` → false); error subclasses joined `NAMESPACE_GLOBALS` (`X.prototype.constructor === X`, family `toString` dispatch); `$get(Ctor, "prototype")` returns a memoized proto brand instead of an anonymous obj
  - `instanceof` learns `Object.prototype` terminator (false for everything), class `static [Symbol.hasInstance]`, and `.prototype`-suffixed brand chains (`RangeError.prototype instanceof Error` → true); `Object.getPrototypeOf` handles class values (`B → A`), `extends null` (`A.prototype → null`), and `B.__proto__`
  - array `entries/keys/values` return real iterator objects (isArray false, `.next` callable, spread/for-of exact)
  
  Effects & control flow (Bug 49/51/52/53/54, F2/F3, fork-try join):
  
  - array mutators mutate in place at `$invoke` time — expression-order correct (`s.pop()+s.pop()`), call-receiver receivers persist (`m.get("a").push(1)`); deferred expression-position rebind machinery removed
  - generators: >8-yield sequences no longer truncate; spread/for-of continue from the current position; `.return()`/`.throw()` honor try-context (finally return-override → graded union, catch absorbs, no wrong-definite)
  - async bodies convert throws to definite-rejected promises (`.catch` absorbs; `await` chains reject; thenable adoption); setter bare early-`return;` keeps the receiver
  - `return`/`throw` inside try regions nested in if-arms join correctly (was: folded to fall-through value; also fixes latent callee-frame `loopExits` drops and `NudoReturn` leaks on raw-host call paths)
  
  Builtin throw domains (Bug 59/60/61/62/73, M1–M5):
  
  - `JSON.stringify`: callable replacers invoked per-entry (throwing replacer → definite throw; never silent no-throw); decidable cycles hard-throw `TypeError`; symbol-keyed slots never serialize (literal `"@@x"` string keys still do)
  - `Symbol.for` interns container keys via ToString (`Symbol.for([1]) === Symbol.for("1")`); non-concretizable keys degrade to unknown identity
  - `String.prototype.replace` passes the named-groups object to function replacers (`groups.d` works, no false `TypeError`)
  - `Function.length` stops at the first default/rest param (declarations, expressions, arrows, methods)
  - missed throws fixed: `'' + Object.create(null)`, free `arguments` (ReferenceError), `(5n).toFixed`, `sort` with throwing/impure comparators (effectFree facet; effect-free comparators execute with ES2019 stable-order exact fold), `Object.assign('ab', {0:'x'})`
  - error instances: `name` inherited, `message`/`stack` own non-enumerable (`hasOwnProperty`/`propertyIsEnumerable` native-correct); accessor-form `Symbol.toStringTag` getters invoked by `Object.prototype.toString`
  
  Test harness: differential `concrete()` no longer masks never-results and abstract placeholders — engine-proven throws compare against the native throw domain (FALSE-THROW), native-throw vs engine-value is a new MISSED-THROW category with a `knownMissedThrows` pin ledger (rationale-carrying, loud warnings); 638 stale masking pins removed from `skip-baseline.json`.
  
  Precision residuals (native-exact where native is definite):
  
  - generators: `.throw()` into a returning catch folds `done:true` (catch-facts bits: contains-yield/return/rethrow, yield\*-delegation poisoning — unclassifiable arms stay sound boolean); fresh-generator spread/`Array.from`/destructuring-rest/`yield*` consume the authoritative yield list (exact >8-element tuples, no >8 widening loss)
  - promise chains: definite-fulfilled `.catch` handler is dead code (exact passthrough); effect-free closed `.then`/`.catch`/`.finally` handlers execute synchronously with exact value adoption (`await Promise.resolve(21).then(x => x*2)` → 42); then second-arg joins the rejection arm on two-channel receivers (was dropped — unsound); unsettled state modeled as a first-class `unsettled` facet
  - identity: fresh instance ids (WeakMap side table) — distinct promise/generator/iterator/class-instance/literal objects fold `=== false`; aliases and adopted references stay `true`
  - `super.x += 5` on a closed parent chain folds exact `NaN` (missing proto slot reads `undefined`); static super writes land on the receiver class (native), not the parent
  - static methods model `this` as the class value (`B.m() === B`, arrows capture lexically, `this.y = 5` writes the class, static field initializers see the class); `@@hasInstance` adapter forwards the receiver
  - inherited static member reads walk the constructor's `[[Prototype]]` chain: `class B extends A { }` reads `B.x` / `B.m` / `B.g` (fields incl. computed keys, static blocks, and dynamic `A.y = …` writes; same Abs reference so `B.o === A.o`), multi-level chains, own-shadow first; builtin parents dispatch through the host static channel when `extends` targets a real host builtin (`class B extends Object {}` → `B.keys({a:1})` exact, `class E extends Error {}` → `typeof E.captureStackTrace` is `"function"` — was wrong-exact `"undefined"`); presence (`"m2" in A` / `"x" in B`) uses the static face (instance methods no longer fold `true` on class values, statics no longer fold `false`); instance receivers no longer dispatch statics (`a.staticM()` was folding the static result instead of the native `TypeError`); mock/holed parents degrade to sound unknown/boolean
  - promise executors collect settle calls path-sensitively via a fork-arm token tree: `new Promise((res, rej) => { if (c) res(1); else rej(2); })` folds the two-channel `{inner: 1, rejected: 2}` (the reject arm was silently dropped); same-path sequential settles keep native first-wins; resolving a promise inside a fork arm merges its rejected/unsettled channels into the join face; early executor exits no longer leak the executor scope; chained-then recovery results stay unsettled until the microtask join (was folding the first arm's value)
  - method default parameters bind like function defaults, with the receiver in scope: `m(a = this.v)`, object-method/setter/static/destructured forms, arrow-in-default lexical `this`, `arguments`-reading and rest defaults all fold exact (`$arrRest` now delegates the `Arguments` brand)
  - static field initializers resolve the class's own name: `class C { static n = 3; static x = this === C; }` folds `true` (thunks emit `let <Name> = __this;` mirroring the native class-body lexical binding — inner-class references, named class expressions, shadowing params, and `static name = "custom"` overrides all native-exact)
  - error introspection: `Object.getOwnPropertyDescriptor` on error brands builds exact data descriptors (flags-aware); `Object.hasOwn` folds own-vs-inherited exactly; gOPN returns the native install order (`stack, message[, cause][, errors]`); catch-param payloads gain the `stack` slot (was missing)
  - dev infra: every package gets a package-local vitest config delegating to a shared factory — `cd packages/<p> && ../../node_modules/.bin/vitest` resolves `@nudojs/*` to workspace src (no more stale-dist split-brain)
  
  Final precision wave:
  
  - executor settle-liveness is path-sensitive: a fork arm that ends without a settle call contributes the `unsettled` facet (`new Promise(res => { if (c) res(1); })` no longer folds bare `promise<1>`); exit arms (early return / uncaught throw / swallowed catch) are clocked so join-after-exit settles don't cover them; `await` of an unsettled promise degrades through `$async` (definite awaits stay exact)
  - static and instance method reads are identity-memoized per defining class entry — `B.m === A.m` folds `true` across inheritance, distinct/overridden fold `false`; class values expose `.length` (ctor arity before first default/rest — implicit derived ctors are `0`, matching the native rest-forwarding constructor)
  - extensible host parents beyond Object/Error (ArrayBuffer/URL/DataView/WeakRef/…) dispatch inherited statics through the host channel (`typeof AB.isView` → `"function"`, absent → `undefined`, whitelisted pure calls fold) and construct through `evalBuiltinNew` (`new AB(8).byteLength` → 8); function-expression parents get a stable synthesized identity — `B.prototype.constructor === B`, memoized fn `.prototype` (mutable, expando statics land), chain data-slot reads with own-over-inherited precedence, `new B() instanceof Base` → true
  - static-only members invoked on an instance receiver fold a definite `TypeError` (never result); rebinding the class's own name inside class bodies (methods, statics, accessors, static blocks, field initializers, arrow captures) folds a definite `TypeError` — while the outer class binding stays mutable exactly as native (verified: ESM class bindings are let-like); const names shadowed by params/catch params no longer false-throw
- 1881f97: Fix fork-arm × try-region early-return join: `return`/`throw` inside try/catch/finally nested in an if-arm folded to the fall-through value instead of the arm's early exit.
  
  - `stmtReturns` learned `TryStatement` (finalizer jump-outs cancel, handler/block both-terminal) so try-region returns trigger arm promotion / both-return rewriting
  - arm-thunk returns now signal via `$loopReturn` (`conditionalFlow`), delivered exactly once by `settleForkArms` (double-ret throws joined `NudoReturn`; single-ret enters the exits channel — no longer pre-pushed and double-counted)
  - transpiled function bodies are self-contained: `$catchReturn` absorber keeps raw host calls (`nudo export` .mjs imports, e2e) from leaking `NudoReturn` — also fixes the latent leak for loop-returns
  - `callAtFunctionBoundary` and the compiled-body `$call` path join frame `loopExits` (ret-arm values were silently dropped → wrong-definite, e.g. arrow functions with loop early-returns)
  - a lone ret-arm whose sibling arm throws no longer fabricates a fall-through `undefined` completion (`if (g) return "s"; throw E` was `undefined | "s"`, now `"s"` — the statement has no fall-through path, so the join yields `never`)
- 8466793: Class-surface diagnostics: static-on-instance calls and class-body self-name writes fold exact (P4).
  
  Static-only member on an instance receiver (`class C { static m() {} } new C().m()`):
  
  - native throws `TypeError` (`c.m` is `undefined` — statics live on the constructor, not `X.prototype`); the engine previously degraded to `unknown` (N2 sound stop-gap)
  - now exact: when the class registry proves the member static-only (registered `staticMethods`/`staticAccessors`/`statics`/class-value slots anywhere on the chain) and the instance face provably lacks it (no method/accessor/builtin-brand member on the chain, no same-name instance field, no own receiver slot, no chain hole, not an `Object.prototype` name), `$invoke` throws a definite `TypeError`
  - guards keep everything else unchanged: `c instanceof C` → true, instance-method calls, member reads (`typeof c.m` → `"undefined"`), optional calls (`c.m?.()` short-circuits to `undefined`), ctor-assigned own fn slots, same-name instance fields/getters, prototype-chain instance methods shadowing statics, class-value static dispatch
  
  Class-body self-name binding is immutable (native `CreateImmutableBinding`):
  
  - `C = v` / `C++` inside methods, accessors, static blocks, and field initializers now folds definite `TypeError` (was: silent rebind — N4's documented sound over-approximation); routed through the existing const-assignment channel (`constNames` on class-body member opts)
  - the outer binding stays mutable on purpose: native `class C {}; C = 5` is legal (ClassDeclaration `IsConstantDeclaration` is false — verified on Node 26: no-throw, `C` becomes a number); the engine's outer-`let` emission already matched native and is unchanged, as are `let D = class {}; D = 5` and function-scope classes
  - member writes on the class name (`C.q = v`, compound/update/logical-assign) still rebind through the internal root-rebind path — unaffected
  
  Binding-shadow fixes required by the above (wrong-definite throws, pre-existing for module `const` too):
  
  - function-boundary params are subtracted from inherited const bindings: `const K = 1; function f(K) { K = 5; }` no longer folds `TypeError` (writes the param binding — native no-throw); covers declarations, expressions, arrows (incl. expression bodies), and class methods
  - catch params likewise: `try { … } catch (K) { K = 5; }` with an outer `const K`/class-body name no longer falsely throws

## 1.11.3

### Patch Changes

- 08d7a55: Fix five exec-surface wrong-concrete bugs (80–84) found by differential testing:
  
  - **`#x in obj`** (private-field `in` operator): the left `PrivateName` operand fell through `isExpression` and compiled to `$lit(void 0)`, so the presence test always returned `false`. The `in` arm now emits the mangled `"#x"` key via the shared `privateNameKeySrc` helper (also deduped into member read/assign).
  - **`this.#x += 1`** (private-field compound assignment): the root-non-rebindable branch emitted a simple assignment using the RHS directly, dropping the operation (`+=1` assigned `1`). It now applies `compoundFn` to the current `$get` value, mirroring the member-path branch.
  - **`o + "x"` with a `Symbol.toPrimitive` hook**: `coerceToStringParts` folded hook-only objects to the default `"[object Object]"` tag (wrong concrete string). The fold guard now also checks for an own `"@@toPrimitive"` slot — hook presence blocks the fold and yields a sound abstract string domain.
  - **`Array.prototype.concat` ignores `Symbol.isConcatSpreadable`**: spreadable objects are now spread as array-likes (`ToLength(o.length)` elements), `lit false` suppresses spreading, abstract flags degrade to `arr` (sound).
  - **Private fields leak as enumerable own properties**: private slots are now flagged `internal` at instance-field registration (not by `#` name prefix — public string keys like `{"#x":1}` share the key space and stay visible). `for-in`, `Object.keys/values/entries`, `hasOwnProperty`, `getOwnPropertyNames/Descriptors`, spread, `Object.assign`, and `JSON.stringify` exclude internal slots; direct `this.#x` access and `#x in obj` slot-presence semantics are unchanged. Class-instance spread/assign now also includes public fields (previously dropped), and Error-family own slots (`name`/`message`/`stack`) are non-enumerable per native semantics.
  - **Class-instance precision follow-ups**: `Object.getOwnPropertyDescriptor(new A(), key)` now folds exact data/accessor descriptors for public fields (runtime `defineProperty` flags and dynamic getters included) instead of the conservative `descriptor|undefined` domain; `JSON.stringify` folds class instances with prototype getters exactly (`{"pub":2}` — prototype accessors are not own properties, native never invokes them during stringify; only `toJSON` methods keep the conservative fold).

## 1.11.2

### Patch Changes

- 82eaae8: Fix `nudo:recursion-truncated` misattributing call-cycle truncation to "depth/size budget", and make `nudo check --json` budget stats see the B-path (`$callNamed`) truncation (issue #158):
  
  - `enterCall` / `evalEnterCall` now attribute a truncation reason — `cycle` (same name+arg fingerprint already on the evaluation stack; data-dependent self/mutual recursion such as directory walkers or `grow`-style recursion) vs `depth` / `calls` (real budget exhaustion). The check diagnostic message, suggestion, structured action, and a new `reason` field on the issue (`cycle` | `depth` | `calls` | `budget`) split accordingly: cycle says *"budget cannot lift this"* and never points at `@nudo:budget`; depth/calls name the exact raisable dimension (`@nudo:budget depth=…` / `calls=…`).
  - The `check --json` / health budget block no longer reports `truncated:false` alongside a `nudo:recursion-truncated` info: B-path counters are latched across execution sessions within one host entry and surfaced as `evalCalls` / `maxEvalCalls` / `evalCallTruncated`, plus `cycleTruncated` and a sorted `reasons[]` set (single-file and multi-file envelopes, and the disk-cache round trip). Fork counters/truncation flags are latched per host entry too (the last-session snapshot could previously erase an already-reported `nudo:fork-truncated`).
  - The `@nudo:budget` quickfix (`nudo check --fix` / LSP code action) is no longer offered when the truncation reason is `cycle`; the `reason` is plumbed through `check --json`, the disk cache, LSP diagnostic data, and `materializeAction`.
  - Raising `@nudo:budget` on a same-args recursion could never lift the truncation — the old message misled real budget investigations into "directive ignored" hypotheses.
  - Loop-iteration truncation (`#loop-iterations`) no longer masquerades as recursion: it now emits its own `nudo:loop-truncated` info with an honest message and suggestion (the call-budget knobs cannot lift a loop budget — `@nudo:budget calls=/depth=` does not apply), gets a `loopTruncated` flag in the `check --json` / health budget block (single-file and multi-file envelopes), and no longer offers the misleading `@nudo:budget` quickfix it used to inherit from the recursion branch.

## 1.11.1

### Patch Changes

- 612d64f: Fix loop-mutated array bindings widening with fabricated `(unknown | undefined)[]` arms — `for…of` + `push` return values now prove against element contracts (issue #156):
  
  - `loop-widen.ts`: tuple length growth (push accumulation) is now detected as element-domain growth (`{el}`) instead of whole-value growth; widening goes through `arrify` — element domain = join of all observed element domains. No fabricated `unknown` element arm from the empty initial tuple, no baked out-of-bounds `undefined` (OOB is a read-site fact: `$idx` on an abstract index already joins the marker; concrete-index optimism matches the engine-wide `arr` invariant shared with `splice`/`sort` degradation).
  - Packed-container slot joins produce sums of objects (`joinValues` does not structurally merge object slots); `normalizeForWiden` structurally merges same-key-set object sums before the growth tree descends, so sequential states of `{ list: [...] }`-style accumulators union their element domains instead of widening the zero-element member alone into `arr(unknown)`.
  - `control.ts` `widenLoopJoin`: stops baking the OOB marker into collapsed element domains (hole reads still contribute, they are real element values).
  - `postcondition.ts`: `conf="widened"` structural arms (`arr`/`tuple`/`obj`) against `array(...)`/`shape(...)` contracts (union members traversed) now discharge through per-element/per-field reconciliation — widening loses length/key-openness/bound/path evidence, not the structural domain. Guards unchanged: bounded element contracts (`number().gt(0)`), mismatched prim domains, and unknown element domains stay `unprovable`; interrupted loops (abstract `break`) keep the honest `unknown[]` top.
  - No-growth loop exits now collapse array-family sums in packed binding slots (`collapseArrSums`): a parameter-position `arr` binding whose element domain is `unknown` absorbs `push` values (growth detection sees nothing), and the widener's accumulated `joinAbs` used to smear the sequential states into a two-arm sum (`unknown[] | (unknown | {v})[]`). Sequential states of one binding now union into a single `arr` (conf preserved — representation collapse, not widening; equal-length tuple-only joins and non-array sums untouched).

## 1.11.0

### Minor Changes

- 16cda31: Add `@nudo:assume <param> <= <param>` user lemmas: cross-variable bound premises participate in relational division folding, so return contracts like `1 - d/max ∈ [0,1]` become provable (#152).
  
  - `@nudo:assume a >= b` is normalized to `le(b, a)`; malformed lemmas or names outside the formal parameter list report `nudo:assume-invalid` (error).
  - Premises are seeded per target-function entry evaluation and never inherited across call boundaries (callee frames are cleared — same-name re-anchoring cannot produce false precision). Recursive calls are conservatively cleared.
  - Division folding derives the correlated bound `le(a,b) ∧ b > 0 ⇒ a/b ≤ 1` (plus mirrors), which plain interval propagation cannot express; downstream `+`/`-`/`*` folding consumes it as usual.
  - Proofs that rely on lemmas surface `nudo:assume-relied` (info) — user axioms stay audit-visible.
  - Constraint builders now throw on non-numeric bounds (`number().le("max")` previously built a silent string-literal predicate); use `@nudo:assume` for cross-variable references.

### Patch Changes

- cce5e58: Fix false `nudo:unproven-return` warnings when a return value was widened to a prim domain top by the loop-carried-binding widener (issue #151):
  
  - `postcondition.ts` now treats `conf="widened"` loop-widen products under the same policy as issue #115 partial arms: widening loses bound/path evidence but not the prim value domain, so domain membership against an unbounded bare prim contract is provable.
  - The whole-value `isValueSetUnknown` gate in `assertImplies` no longer swallows `conf="widened"` returns before arm distribution; the per-arm gates in `assertImpliesSingle` (new proved exit) and `assertSumArms` keep everything else conservative.
  - `isWidenedSumArm` also accepts arm-level `conf="widened"` (loop-widen sums carry widened on both parent and arm), enabling the existing `provesBarePrimDomain` discharge for union members such as `union(string(), lit(null))`.
  - Guards unchanged: widened arms with mismatched prim or bounded contracts (`number().gt(0)`), and any-derivation FP protection, stay `unprovable` (never `proved`, never `disproved`); non-widened exact-arm semantics are untouched.
- cce5e58: Fix array mutator spread arguments (`f.push(...xs)`) folding to `$unknown()` and polluting the container element domain (issue #153):
  
  - The array-mutator fast path in `transpile/stmt.ts` (statement position, identifier/member-path receivers) and the rebind lines of `emitArrMutatorRebinds` in `transpile/emit.ts` (expression position / nested mutators — the rebind line performs the *real* mutation, so the unknown argument landed in the container) now emit `...$elems(<expr>)`, the same flattening the ordinary call paths have used since DEC-006 K5. Generated code is a JS spread inside the args array literal, so `$elems`' returned `Abs[]` flattens element-wise into `$arrMutContainer`.
  - Element precision restored: `const findings = []; findings.push(...check(x)); return findings` keeps the precise per-element tuple from `check` instead of `[unknown]`; mixed arguments keep order (`f.push(a, ...xs, b)`); spreading an abstract array joins its known element domain via the single representative; spreading a string pushes per code point, matching native `push(..."ab")` semantics.

## 1.10.2

### Patch Changes

- 8806e93: Fix env-brand iteration false warnings and env-global slot writes poisoning whole-function evaluation (issues #147/#148):
  
  - `iterabilityKind`/`asyncIterabilityKind` now treat a `brand` shape as a nominal label delegating to its inner structural face: a brand wrapping an array/tuple/string/`@@iterator` object is **total** (no more `may throw TypeError — iteration over possibly non-iterable` on `for…of`/spread over env `Array<T>` brands such as `fs.readdirSync`). Non-total inner faces stay **may** and never degrade to **definite** (TypedArray/Buffer brands wrap an empty object whose prototype `@@iterator` is not modeled). Element domains delegate the same way (`elemsOf`/`$concat`): the `for…of` loop variable and spread elements now fold to the inner array element (`string | Dirent`) instead of `unknown`, and a brand wrapping a tuple keeps the precise tuple shape when spread (`[...t, ...brandT]` stays a tuple, not `T[]`).
  - Env-global injection in `runTranspiled` binds globals with `let` instead of `const`: a member write like `process.exitCode = 1` compiles to a root-rebinding write-back chain (`process = $set(process, …)`), which against a `const` binding threw a native TypeError and poisoned the whole eval (return folded to `unknown` + `nudo:unknown-inference` + `nudo:entry-may-throw`). Env globals are writable `globalThis` properties natively; writes now fold and a later read in the same program run observes the written value.

## 1.10.1

### Patch Changes

- 96090cd: Fix unsound getter loss on object joins: `joinAbs`/`joinObjects` built the merged object as a fresh Abs identity without migrating the accessor side table, so a getter arm joined with a data arm read as its `undefined` placeholder (`{ get q() { return 42; } }` joined with `{ q: 0 }` read `undefined | 0` instead of `42 | 0`). Mixed arms now fold the getter's read domain (evaluated with its original receiver, same as `$spread`) into the data slot; arms sharing the identical accessor definition (aliases, migrated immutable updates such as loop-widening frames) migrate the registration whole so reads keep dispatching through the side table. The accessor table moved to a leaf module `algebra/accessors.ts` so `objects.ts` can consume it without an import cycle; `annotateJoinPath`'s re-wrap now migrates registrations to the final identity.

## 1.10.0

### Minor Changes

- b8db17b: 参数契约折叠展示（inlay + hover + 签名）：
  
  - **inlay**：侧车 `fn()` 形参表达式原文（如 `where nullable(astNode)`）或 `@nudo:contract` 指令约束名替代谓词无损展开（lazy 判别联合展开可达数万字符），完整谓词经 LSP inlay tooltip 展示。侧车 ∧ 指令并存时展示 `expr ∧ name`（任一文本缺席则整体回落谓词全展）；整表达式别名（`import { astNode as N }` 的裸 `N`）规范化为导入名；派生形参（spread / computed）无静态文本，回落谓词全展。
  - **hover**：参数声明位 hover 折叠为声明形态（`node: nullable(astNode)`），函数名 hover 签名的契约参数同口径折叠；函数名 hover 的契约面 display 同步折叠。**体内引用位经求值器重放直读引擎求值态 Abs**（核心变更）：transpile `recordPositions` 插桩（`$nodoPos`——标识符值读 / 静态成员属性位 / 可选链成员跳属性位，计算成员记表达式起始位；记录并原样返回，语义恒等）+ `runTranspiled` 符号执行导出函数（入口 Φ 种子 + 契约参数 Abs），位置直读求值态 Abs——流敏感窄化为**引擎求值语义**（早退守卫 nullish 剥离 / 判别等值窄化 / `!==` 对偶 / typeof 守卫 / `&&` / `||` 链，Φ-native `$fork` 臂内 `withExecPhi` + `$narrowMemberEq` 剪影），非 LSP 层近似。显示阶梯：求值态与入口 Abs 等价（leqAbs 双向）或仅剥 nullish 的位置（声明位 / 检查点 / 成员访问对象 / 落回位）→ 折叠声明形态 + 类型值变量链接；窄化位（守卫 then 分支 / 成员读槽位 / 局部量）→ 求值态展示（`node: { type: lit("StringLiteral"), value: string } | { type: string }`——`showLits` 渲染 lit 判别值与侧车文法同形；开放尾臂按 may 态保守保留——其 `type: string()` 值域与 lit 判别重叠，成员读槽位在尾臂缺席 → `string | undefined` sound）。重放 fail-closed（求值失败 / 预算超限 / 无契约 / 非导出 / 解构形参）→ 回落声明形态面：`||` 组 then 分支（引擎 phi 合取不能表达析取事实）LSP 层按匹配臂联合源文本窄化（sound）；else 分支否定形态有界跳过。折叠面中的**类型值变量包为链接**（`[astNode](file://<依赖侧车>#L<定义行>)`——经侧车 import 表 / 本地顶层声明 / re-export 一级解析；渲染为 plain markdown——代码块内链接不渲染），替代原独立"契约原文"行；无引用变量的契约回落契约原文行。
  - **core API**：`formatShape(a, { maxDepth, showLits })`——`showLits` 把 `eq(self, lit(v))` pred（槽位为 `get(p, k)` 字段项、顶层为参数项）渲染为 `lit(v)`（默认 false——既有全部展示面口径不变）。
  - **修复**：exec 缓存命中（同内容侧车在不同路径——复制的契约）时不重跑 `execSidecar`，参数折叠文本注册表按路径键在命中路径补登记；此前第二个同内容侧车路径查不到折叠文本、回落谓词全展。

### Patch Changes

- 334b914: Discriminant narrowing visible in slot display; mid-token hover resolution
  
  - `$narrowMemberEq` keep-arm refinement: surviving union members with a compatible discriminant slot now carry the `eq(slotTerm, lit)` fact on that slot (conjoined with any existing pred). `formatShape(showLits)` renders it via `litPredValue`, so the open-tail arm displays `{ type: lit("TemplateLiteral") }` after `node.type === 'TemplateLiteral'` instead of the unrefined `{ type: string }`; `memberEqClass` upgrades those members to `only`, improving chained discriminant narrowing and complement-arm pruning. `any`/`unknown` slots stay untouched (fail-closed markers).
  - `litPredValue` now reads `eq(self, lit)` facts through `and`-conjunctions, not only top-level eq preds.
  - LSP A0 hover replay resolves mid-token cursor positions: record keys are Babel start positions (`$nodoPos` uses `loc.start`), so a cursor anywhere inside an identifier span now resolves to that identifier's record instead of falling back to the declared-form fold (previously only the first column hit).
- 94197eb: hover 弹窗可读性与 return 表达式推导：
  
  - **pretty 缩进展示**：`formatShape(a, { pretty: true })`（opts 挂 `ProjectionBudget.pretty`，与 `showLits` 同先例）——object 每槽一行 + 尾逗号 + 2 空格缩进递增；union 仅当至少一臂是复合 shape（object/array/map/set/fn 或渲染含 `{`）时按臂断行（` | ` 前缀换行），纯 prim/lit 联合保持单行（`string | null | undefined` 不断）；截断标记 `…`/`…cycle` 原样内联。默认（不传 pretty）输出字节不变——check 签名 / dts / inlay / 语义 token 面不受影响。应用点仅 hover 面：标识符 hover（identHover / A0 求值态）与 return 表达式 hover；`gSig` 签名、`paramDisplayOf` 声明形态折叠面保持单行。
  - **删除「契约原文」链接行**：hover 弹窗不再推送 `[契约原文](file://…#L<n>)` 链接（`linkedText` 变量链接面保留）；`HoverInfo.sidecarPath`/`sidecarLine` 字段随唯一消费方一并删除。
  - **return 表达式推导 hover**：transpile `ReturnStatement` 在 `recordPositions` 时把返回值包 `$nodoPos(src, line, column)` 记录到 **`return` 关键字起始位**（argument 起始位与内部根标识符读记录同键 first-wins 丢失；`emitRet` 单一 choke point 覆盖 asVar/try/loop/mutator 全路径；裸 `return;` 不记录）。LSP `absNodeAtPosition` 词中回落从 Identifier 泛化为任意带 loc 节点（候选仅当起始键已有记录，取最小 span——词中标识符行为不变）；新增无 ident 分支——hover `return` 关键字或表达式内非标识符位（`?.[`、`[0]`、`.`）直接显示推导类型（无 ident 前缀，pretty 渲染）。
- 5e275df: fix: review hardening — Map.groupBy empty-reduce crash, Bug 1 early-exit relational narrowing, fs-error graph-edge degradation, agent tool module graph, brand presence for URLSearchParams/TextDecoder/Intl, generator side-table $copy migration
  
  - `Map.groupBy` / `Object.groupBy`: shadow-domain join no longer bare-`reduce`s an empty unkeyed list (raw host `TypeError: Reduce of empty array with no initial value` escaped module evaluation → fail-closed unknown exports when the callback folds a literal key over arr/abstract-string-prim items); empty fold degrades to `unknown`.
  - Early-exit lift path (if-return followed by non-tail statements) now applies the same relational-arm narrowing as the regular IfStatement path (`narrowRelArmThunk`), fixing false positives like `if (x >= 0) return x; console.log(x); return 1;` under `@nudo:contract return nonNeg`.
  - `extractImportEdges` skips import edges whose target resolution throws `ModuleReadError` (EACCES/ESTALE, #135) instead of crashing module-graph construction (CLI watch start, incremental rebuild false-green rounds, LSP validation).
  - `new Function(...)` / `new Function("a", "b", ...)` validate every argument for the L2 may-throw gate, not just the first.
  - Brand presence tables: URLSearchParams (methods + `size`), TextDecoder (`decode` + accessors), Intl.NumberFormat/DateTimeFormat (`format`/`formatRange`/parts/`resolvedOptions`); URLSearchParams joins ITERABLE_BRANDS (@@iterator → function).
  - `$copy` snapshots migrate generator/match side tables (genDeferred throws, genIter/matchAll elements), so fork/switch-arm rebinding no longer silently drops deferred generator throws.
  - LSP agent tools (check/hover) build the module graph like the CLI and LSP validation do, fixing cross-module unknown collapse (E5 parity).

## 1.9.4

### Patch Changes

- 2af4016: fix(core): generalize display (hover intension) renders destructured params as `{ a, b }` via `formalParamSignatureNames` instead of the `_p0` evaluation placeholder, while entryReqs preds and promoted entryShapes/fnRels lookups keep using the placeholder keys (#138)
- 2af4016: fix(core): sidecar dot-path keys (`fn({ 'card.grade': string() })`) now bind nested destructured params — nestedPaths surface collection, fieldPath-aware projection in check/case scans, and nested obj-Abs synthesis in the refine block; flat binding names keep precedence (#137)

## 1.9.3

### Patch Changes

- b6495c6: fix(core): regex 捕获组接收者窄化 + exec 抽象匹配 per-index 槽（#136）与方法调用接收者守卫事实
  
  - 抽象 subject 的 `re.exec()` 结果从均质元素 arr（`m[0]`/`m[1]` 同值 `string|undefined`、无从窄化）改为与具体路径 `matchResultAbs` 同构的 per-index 槽 obj：`m[0]`=string、捕获组槽=string|undefined、`length`/`index`/`input`/具名 `groups` 全可读（修前 length/index/input 为 unknown）。
  - `if (m[1].trim().length > 0) out.push(m[1])`：方法调用求值到达 ⇒ 接收者非 nullish——该事实经既有臂 thunk 影子参数窄化应用到 if 两臂（短路方向 sound：`A && B` 的 B 位仅真值臂、`A || B` 的 B 位仅假值臂；`?.` 可选链不识别）。修复 1.3.15 数组元素诚实化引入的 `array(string())` 误报 constraint-violated（守卫后 push 的元素必为 string）。
  - `memberGuardTarget` 计算键认数值字面量：`if (m[1])` 显式真值守卫与 `if (o.p)` 同走 $removeMemberNullish 槽剪影（此前计算键一律不识别）。
  - 诚实化不回退：无守卫直推仍如实报 `string | undefined` 契约违例；`.trim()` 的 nullish 臂 throws 事实不丢（无契约时仍报 entry-may-throw）。
- 04a6d1d: fix(lsp): IDE 面（hover/inlay/check 诊断）接入模块图——跨模块 import 塌缩 unknown 的假空与假红
  
  - 根因：CLI `nudo check` 经 `buildCheckInjection` 把 `evalAbsModuleGraph` 模块图传给 `checkSource`/`generalizeFromAst`，而 LSP 侧同族调用（hover intension、`collectAbsInlays`、`checkToLspDiagnostics`）不带图——跨模块 import 不可解析，函数体求值 fail-closed。表现：函数名 hover 显示 `(_p0: A1) => unknown / conf: opaque`（参数无侧车种子 + 返回 unknown），Abs inlay 为空/unknown，且 `nudo:unproven-return` 假红（CLI 同文件全绿）。求值引擎本身精确（entry@/combinedAbs 无误），仅 host 装配缺口。
  - `validation.ts` 新增 `evalAnalysisModules(filePath, source)`：`evalAbsModuleGraph` 组装（abs-modules-graph 内容缓存，重复调用廉价；cycle 不注入，与 CLI hasCycle 分支同语义 fail-closed）。
  - `lsp-surface.ts` 函数名 hover 的 `generalizeFromAst` 补 `refine`（fromFile/loadModule/autoBind——此前连 refine 都没传，参数丢契约种子成 A1）与 `modules`（经 `SurfaceReuse.modules`）。
  - `core/algebra/inlay.ts` `CollectAbsInlaysOpts` 增加 `modules` 透传给 generalize；`server-ide.ts` hover/inlay 处理器组装并传入图。
  - 验证（npm-safe scanner decide.js，手写侧车 + 跨模块调用链）：修复后 hover = 契约 + `{confidence: 1|0.9|0.7|0.95, grade: "F"|string, …}`，inlay 三函数全精确，假红诊断 0；全套 vitest 1841 通过。
  
  feat(lsp): 观察选择器——contract 成为与各 case 并排的 ●/○ 选项 + 档线改名 `● contract / hw|gen|imp`
  
  - 档线改名：CodeLens / hover 首行 / inlay 档投影的 `● interface / handwritten|generated|implicit` 统一改为 `● contract / hw|gen|imp`（`formatInterfaceTierLine` 单源，新增 `INTERFACE_SOURCE_ABBR` 导出）。
  - **contract 是观察选择器的一项，与各 case 互斥**（IDE 内点 ●/○ 切换，非配置开关）：
    - 默认 `● contract / hw|gen|imp`、全部 case `○`——与分析器默认（无激活 case 不跑 case 种子）一致（此前 case 0 默认显示 ● 与实际观察态不符）；
    - 点击 case（`nudo.selectCase`，已有）→ 该 case `●`、契约转 `○`；点击契约选项（新增 `nudo.selectContract`，executeCommand + `nudo/selectContract` 请求别名，位置参数 `[uri, fn]`）→ 取消激活 case（幂等）；
    - inlay 档投影镜像激活态（`●/○ contract / …`）；persist/draft 动作与 `call@`/`entry@` 观察层不受选择影响。
  - hover 与 Abs inlay（参数约束/返回 term/pred）不参与选择器（推导面）。

## 1.9.2

### Patch Changes

- c8e0417: Propagate member truthy-guard facts into union containers (issue #129). `$removeMemberNullish` now classifies sum members per the guarded key: members whose read is definitely nullish — a closed shape without the key whose absent read yields `undefined` (no `open`/index signature, no `Object.prototype`/`constructor` key, no getter), or a getter-free all-nullish slot value — cannot survive the truthy arm and are pruned; members with `T | nullish` slot values or `optional` flags are rebuilt with the nullish members stripped and the flag dropped (same refinement the single-object branch has applied since #118, now also migrating the accessor/invariant/nullProto side tables to the rebuilt identity). `if (!node.property) return` followed by a chained re-read `node.property.type` on a discriminated union with a lenient catch-all arm no longer records a false `property 'type' on undefined` may-throw. Keys whose absent read is unjudgeable — `open`/index shapes, `Object.prototype` method names and `constructor` (proto-chain reads a function), and getter-backed keys (the read returns the getter result, not the placeholder slot) — stay conservatively, as do `any`/`unknown` slot values and non-object members; all-pruned sums pass through unchanged and single-member remainders collapse, matching `$narrowMemberEq` conventions.

## 1.9.1

### Patch Changes

- bf601e0: Fix class-C abstract-eval under-approximation bugs (4/6/19/21/47/48/53) — loop-carried accumulator widening and iteration element domains. `for`/`while`/`do-while` under abstract conditions and `for-of` over unbounded iterables no longer fold loop-carried counters into exact bounded sums (`0 | 1`, `0..8`): exit snapshots are growth-tracked per binding and widened to unbounded sound domains (`number`/`string`) when the budget is exhausted, while join-idempotent bindings and all-concrete loops (including definite `break`/`continue`) keep their exact behavior. Array-literal spread stops polluting element domains (`[...xs]` → `number[]` not `number | unknown[]`; empty-tuple join identity is `never`, abstract strings spread to `string[]`), `for (const c of s)` / `yield* s` over abstract strings yield `string` instead of `unknown`, no-initial-value `reduce`/`reduceRight` seed the accumulator from the element domain (killing the phantom string arm of `+`), array HOFs pass their `thisArg` to callbacks (native `GetThisBinding` — `[1,2].map(function(){return this.k},{k:7})` now evaluates to `[7,7]` instead of `never` + false may-throw), and `new Array(n)` for abstract number `n` gives a decidable `undefined[]` element domain (sparse holes) instead of `unknown[]`. The widened bare-prim arms this produces no longer trip return-contract discharge: a loop-widened `number` arm proves against nullable/union contracts with an unbounded same-prim member (issue #102 regression — `lev`-style DP tables under `nullable(number())` return contracts no longer emit a spurious `nudo:unproven-return` warning when the real arms and the OOB marker arm are all covered).
- bf601e0: Fix class-B brand-slot modeling bugs (10/15/22/23/28/29/39/45/46/58/59): Error family `toString`/`toLocaleString` now render `` `${name}: ${message}` `` and `Object.prototype.toString` tags the whole family `[object Error]` (`[[ErrorData]]`); Error brands carry a `stack: string` slot. `new ArrayBuffer`/`new SharedArrayBuffer`/`new DataView` store construction args as brand slots (`byteLength`/`byteOffset`/`maxByteLength`/`resizable`/`growable`; literal-folded, abstract → number). Boxed brands (`new String`/`new Number`/`new Boolean`, `Object(prim)`) store the wrapped primitive in an internal non-enumerable slot via a single `makeBoxedAbs` builder and dispatch instance methods through the unboxed primitive face (`valueOf` unwraps; `charAt`/`toFixed`/… fold). Map/Set `keys`/`values`/`entries` return iterator objects (stateful `next()` → `{value, done}` plus element side table) so spread/for-of/`Array.from`/`.next()` chains evaluate. RegExp brand construction converges on one declarative slot builder covering `source`/`flags`/`lastIndex` for abstract patterns too, plus the 7 flag getters (`global`/`ignoreCase`/`multiline`/`unicode`/`dotAll`/`sticky`/`hasIndices`) folded from the flags string. URL brands expose `hostname`/`pathname`/`search`/`hash`/`port`/`username`/`password` slots. `Date.prototype.getYear`/`setYear` dispatch as number getters/setters. `new BigInt()` and `new Math()`/`new JSON()`/`new Reflect()` now deterministically throw `TypeError` (previously a silent bogus brand, or an internal `specOf` crash swallowed into `unknown` + false may-throw).
- bf601e0: Fix class-A call-position dispatch bugs (1/2/5/7/8/11/12/24/26/38/50/51/55): namespace-static and method dispatch tables no longer shadow env declarations with `unknown`. `Number.isSafeInteger`, `Date.parse`/`Date.UTC` (literal args fold to exact timestamps), `String.raw` tagged templates (exact splice on all-literal quasis/subs), `Object.defineProperties` (returns target, reuses the defineProperty machinery via shared helpers) and `Object.getOwnPropertyDescriptors` (exact per-slot descriptors for closed objects/tuples) now evaluate. Host URI/escape globals (`encodeURIComponent`/`decodeURIComponent`/`encodeURI`/`decodeURI`/`btoa`/`atob`/`escape`/`unescape`) are registered in `GLOBAL_FNS` with exact literal folding, `string` result domain for abstract string args, and per-function may-throw faces (`URIError` for decode*, `InvalidCharacterError` for btoa/atob). ES2024 statics: `Array.fromAsync` (promise of `from`'s element projection with thenable unwrapping), `Promise.withResolvers` (three-slot object), `URL.canParse` (exact boolean on literals; `URL` added to the namespace routing/env-shadow tables in parity). String method table gains `trimLeft`/`trimRight` aliases, Annex B HTML methods (`bold`/`anchor`/`link`/… exact tag folding), and `search`/`match`/`matchAll` arms for abstract/template receivers (`number`, `null | match array`, iterator brand; non-global `matchAll` is a definite TypeError); string-literal patterns now fold through `RegExpCreate` semantics (`"abc123".search("c")` → `2`), and `s.at(n)` on abstract receivers includes the `undefined` arm. `Array.from(<obj>)` array-likes read index slots (`Array.from({0:"a",1:"b",length:2})` → `["a","b"]` exact tuple) and fold `length` via `ToLength` ("2"→2, missing→0, abstract → element domain). Host global function values are first-class: returning `parseInt` yields a function type, `[1,2,3].map(parseInt)` → `[1, NaN, NaN]`, and `.call`/`.apply`/object-slot/`then` positions dispatch through the called-position bridge (shared `callHostGlobalFn`) instead of feeding Abs objects to host functions.
- bf601e0: Fix class-D semantic-special-case bugs (13/14/17/18/20/25/30/33/34/36/37/40/42/44/60).
  
  False may-throws eliminated: `s.split(/re/)` no longer treats a RegExp separator as a ToString operand (`@@split` delegation never stringifies it); `JSON.stringify` on closed builtin brands (Date/RegExp/Map/Set/Error family/URL/ArrayBuffer family — folded exactly: `"{}"` / href / ISO string), closed objects with primitive slots, and abstract arrays with non-bigint elements no longer record the BigInt/circular/toJSON may-throw; `Reflect.apply(f, thisArg, argsList)` replays the call through the `$invoke` apply path (`Math.max` → `2` exact) and no longer flags fn targets as maybe-uncallable.
  
  Arithmetic on builtin brands (Bug 25): `-` `*` `/` `%` `**` unary `-` `<` `>` `Number()` now fold known-brand operands through ToPrimitive — Date → time value (`new Date(0) - 1` → `-1` exact, `+` → string per the Date default-hint rule), boxed `new Number(5)` → the wrapped primitive, RegExp/Map/Set/Error/URL → toString → numeric coercion (abstract-string operands coerce to `number`, was `unknown`).
  
  Promise rejection channel (Bugs 36+37): the promise eff shape carries a `rejected` reason — `Promise.reject(v)` and executor `reject(v)` produce `promise<never>` (definite rejection), `.catch`/two-arg `.then` receive the actual reason (`Promise.reject(1).catch(e => e)` → `promise<1>`, no phantom unknown arm), and nullish handlers are Identity (`p.then(null)` passes the settle value through, `p.catch(null)` passes rejection through).
  
  L1 return-contract element enforcement (Bug 30): array contracts now check elements — `return [-1]` against `array(number().gt(0))` reports `array element [0] ⊭ …` (precise index) instead of silently proving; abstract elements degrade to `unproven-return`, empty tuples stay vacuously proved.
  
  Expression-position `splice`/`copyWithin` fold exactly (`[1,2,3].splice(1,1,9)` → `[2]`); arr-of-union signatures render with parens (`(3 | 1 | 2)[]`, was the ambiguous `3 | 1 | 2[]`); `BigInt(x)` on abstract number/string operands records the native `RangeError`/`SyntaxError` may-throw; `new URL(...).toJSON()` folds href (was `unknown`); rest parameters in signature symbolic execution bind an open array (`sigLen(...r) => number`, was the fixed-1-tuple error `1`); `delete o?.a` short-circuits nullish receivers to `true` (was an engine throw — the differential knownFalseThrows canary is removed).
- bf601e0: Fix class-A value-read/reflection bugs (3/9/31/32/41/43/49/54/56/57).
  
  Value reads: abstract-string indexing `s[n]` now yields `string | undefined` (was `unknown`); function value properties `f.name`/`f.length`/`f.prototype` are decidable (declaration names and native arity plumbed through host-fn `asAbsVal` and closure `absFunction`; arrows fold `prototype → undefined`); `Symbol.<well-known>` constants fold to exact symbol literals with precise `.description`/`String(sym)`/`===`.
  
  Method value-read channel (Bugs 49+56, single mechanism): reading a prototype method as a value (`"ab".trim`, `(1).toFixed`, `Array.prototype.slice`, `Map.prototype.has`, …) yields a first-class callable fn whose apply hook forwards borrowed invocations (`v.call(recv, …)`/`v.apply`/`v.bind`) back into the existing method dispatch — `typeof X.prototype.m` folds `"function"` (was silent `undefined`/`unknown` + false may-throw), `Array.prototype.slice.call("abc")` folds `["a","b","c"]`, `Number.prototype.toString.call(255)` folds `"255"`.
  
  Reflection mutators: the five `Reflect.set`/`deleteProperty`/`defineProperty`/`setPrototypeOf`/`preventExtensions` now apply their state effect to the receiver (in-place slot write/delete, proto marking, ext-state) while keeping native boolean returns; `Object.create(proto, descriptors)` installs descriptors as own properties (open obj for object protos, null-proto preserved).
  
  Enumeration: `Object.create(<obj>)` no longer poisons the keys family with a false may-throw (keys/values/entries fold `[]`); `Object.keys/values/entries` classify non-string primitives (`[]`) and builtin brands (boxed String → `["0","1"]`, gOPN includes `length`); accessor properties are visible to `Object.entries`/`Object.values`/`Object.getOwnPropertyDescriptor` (accessor descriptors `{get,set,enumerable,configurable}`) and `JSON.stringify` through a single `readProperty` [[Get]] entry point — getter thunks are invoked, the defineProperty+enumerable stringify variant loses its false may-throw, and `for (k in new String(…))` no longer enumerates `length`.

## 1.9.0

### Minor Changes

- aeb6f7e: Add discriminated-union narrowing for `x.key === 'lit'` guards (issue #126). In the arm where the equality fact holds (`===` true arm / `!==` false arm), a union parameter is shadow-rebound via the new `$narrowMemberEq` runtime helper to the subset of members whose `key` domain may equal the literal: arms pinned to a different literal, closed shapes without the key, and nullish-literal members are pruned (three-state classification: `only` / `never` / `may` via shape assignability plus `implies` over the slot pred, with a local literal-disequality rule for strings/booleans the prover does not cover). Kind-specific field reads stop recording false `computed member on nullish (union arm)` may-throws. Recognizes strict equality only (`===`/`!==`, literal on either side, string/number/boolean literals, non-computed single-level member), composes across `&&`/`||` tests with the existing nullish/typeof guard channels, and applies to ternaries, `if` statements, the early-return promotion path, and optional-chain guards (`node?.type === 'lit'` also drops the null members). Dual polarity: `!==` early-returns prune the exactly-literal arm in the fall-through. Boundary (honest residual): a lenient catch-all arm like `shape({ type: string() })` admits the discriminant literal, so it is conservatively kept in the fact arm and undeclared index-read fields on it still report one L2 — the parameter domain genuinely admits such values (TypeScript keeps the overlapping arm too and flags the property as missing).

## 1.8.0

### Minor Changes

- 05c2c8c: Add `lazy(() => tpl)` self-referential constraint-template builder for recursive shapes (issue #120). A sidecar can now declare recursive structures in one line — `export const astNode = shape({ type: string(), object: lazy(() => astNode).optional() })` — instead of hand-nesting finite levels. Consumers expand lazy templates under a fixed depth budget (`LAZY_TEMPLATE_DEPTH = 3`): entry param Abs renders budget-exhausted lazy fields as absent slots (matching manual finite templates, so guarded recursion cuts cleanly at the boundary), `instantiateConstraint`/`instantiateOnTerm` degrade to trivially-true predicates, `constraintAdmitsNullish` / `throwConstraintToKinds` / `literalMeetsConstraint` terminate cycles via thunk-identity seen-sets, `assertImplies` uses a thunk-identity seen-set with per-path copy-on-branch copies (sibling sum/union arms each fully expand shared lazy members; genuine cycles truncate to `unprovable`, i.e. the conservative `nudo:unproven-return` warning rather than a false error), `formatConstraint` renders two expanded levels plus `…`, and `derefConstraint` memoizes one-level derefs by thunk identity. `partial`/`pick`/`omit`/`andC` now deref lazy wrappers before their structure checks. `lazy` is sidecar-injected via `CONSTRAINT_BUILDERS`; the directive grammar still rejects arrow functions, so `@nudo:case`-style use falls back to `unknown` (no security-surface change).
- 33239da: Adopt declared contract faces at the call boundary (issue #123 fix B): when a callee declares param/return contracts (`*.nudo.js` sidecar `fn(…)` binding or `@nudo:contract`), contracts stop being enforce-only and become a **type face** for callers — same-file and cross-module alike. At `$call`/`$callNamed`, params with no information (unconstrained `any` / non-lit `unknown` args) are bound to the declared faces (`constraintToEntryAbs`), so the callee body re-executes inside the contract domain instead of worst-case `any` — the issue's levenshtein callers (`levenshtein(a,b) <= 1` and const/literal/var variants) no longer inherit the DP body's `ToPrimitive of abstract relational operand (Symbol)` may-throw; call sites passing already-informative args keep their own face (L1 `nudo:constraint-violated` at the scan remains the enforcement domain, arity is never extended). The call result is presented through the declared return face — the #102 DP-OOB marker arm (`undefined`) and widened members no longer leak to callers (`probe(a, b) => number`, not the inferred union), while scalar literals that satisfy the return constraint keep literal precision and `never`/opaque (budget) results are never whitewashed. Return-constraint predicates flow to callers: a callee declared `number().ge(0)` makes caller-side bounds like `d + 1 ≥ 1` / `100 - d ≤ 100` (the issue's `1 - d/max ≤ 1` chain shape) provable. The callee's own check semantics are unchanged — its honest `nudo:unproven-return` warning and inferred signature (marker arm included) stay exactly as before. Faces are attached per `checkSource` run (bridge Abs fns for injected module tables via the dep's ambient sidecar; a scoped name resolver for same-file callees), so nothing is cached into long-lived session state.

### Patch Changes

- 3588ddd: Extend guard narrowing to four previously-unhandled forms (issue #118 v3 / #120): (1) assignment-in-test guards — `while ((m = re.exec(content)))` / `if ((m = f()))` now recognize the truthy test as proof that the assigned variable is non-nullish, so reads like `m[2].trim()` inside the loop body / cons arm no longer report false `entry-may-throw` (`computed member on nullish (union arm)`); the while body is narrowed per iteration via an IIFE inside the body factory, and do-while narrows only the inner `$whileSeq` copy (first run precedes any test evaluation). (2) member loose-equality guards — `o.p == null` / `o.p != null` falsy/truthy arms imply the slot is present and its value non-nullish (loose eq treats a missing slot's `undefined` as null), same facts as truthy-member guards; strict `o.p !== null` stays un-narrowed as a documented boundary (`undefined` remains possible). (3) multi-name composite guards — `obj == null || node.property == null` fall-through now applies both independent facts in one arm (`nullishGuardsOf` + multi-param shadow `((a, b) => …)(rm a, rm b)`); same-name facts merge grains, conflicting member keys keep the first (sound subset). Loop narrowing is skipped whenever the guard name is written inside the loop body (shadow params would swallow writes) or redeclared at body top level; test-side assignment is the canonical idiom and does not skip.
- c647af8: Preserve `term`/`pred` when `$copy` snapshots obj-shaped Abs values. `objOf` builds values without a term slot, so the obj branch of `$copy` (unlike tuple/arr/sum/eff/brand) silently dropped them; args crossing the export bridge lost their terms, every level of a recursive call collapsed to the same `callBudgetKey` fingerprint, and the cycle guard cut parent/child frames as a false cycle — the truncated `unknown#opaque` result then poisoned signatures and return-contract proofs (surfaced by issue #120's recursive `lazy` templates).

## 1.7.10

### Patch Changes

- 427da20: Fix false `entry-may-throw` reports under three guard forms over optional slots / nullable params (issue #118): (1) member truthy guards — `if (o.p)` truthy arm / `if (!o.p)` fall-through now rebind the base to `$removeMemberNullish($removeNullish(o), key)`, stripping nullish members of the slot value **and** the `optional` flag (the `$get` join with `undefined` was the FP source for `property 'grade' on undefined`); (2) composite mixed disjunction/conjunction — `!doc || typeof doc !== 'object'` fall-through now narrows `doc` (a single side that is itself a nullish guard suffices; both-sides-different-names stays conservatively un-narrowed); (3) optional-chain truthy guards — `if (!files?.length)` fall-through narrows `files` before `for (const f of files)` (no more `iteration over possibly non-iterable value`). Single-level member paths only (computed keys and nested `o.p.q` guards are not recognized); unguarded reads/iterations still report.
- 427da20: Fix false `entry-may-throw` ("ToString coercion of abstract operand (Symbol)") on template interpolation of `optional()`/`nullable()` slots (issue #119): `isMaybeBigintOperand` no longer treats `lit(null)`/`lit(undefined)` sum members (shape `unknown` + literal term) as maybe-bigint/Symbol — ToString/ToNumber of nullish literals is total. Value domains unchanged; unconstrained `any` operands and obj/fn/brand union arms still record may-throw.

## 1.7.9

### Patch Changes

- b14ac2d: fix(core): 无界 prim 契约的域隶属可证——裸 prim partial sum 臂不再误降 unproven-return（issue #115）：
  
  - 关系比较块（`x < y` on narrowed string 字段）保持返回 sum 不合并时，`Number(x) - Number(y)` 派生臂是 term-less partial prim number（parent sum conf=partial，`isWidenedSumArm` 按 any 派生污染臂口径整臂跳过）→ 诚实的 `return number()` 契约被误降 `nudo:unproven-return` warning（1.3.9 回归；1.3.6 该臂被 nullish 成员访问整臂丢弃故不可见）。
  - 修法：`provesBarePrimDomain`——契约是无界 prim（裸 `number()`/`string()`：prim + 无显式 pred + 无 int 义务 + 无结构面）时只问域隶属；裸 prim 臂的 partial conf 丢的是界/路径证据，不丢 prim 值域 → 臂 discharged，不降整体 unprovable。
  - 口径不动：带界义务（gt/le/int…）对 term-less 臂仍 unprovable；错配 prim 的 disproved FP 保护（gold `nonEmpty` 面）与 OOB marker / nullish 显式化分支不变。

## 1.7.8

### Patch Changes

- 58b7938: fix(core): class extends Error 的 super(message) 不再静默 no-op——基类构造槽落地（#110）
  
  `constructClass` 对无注册 spec 的基类（env/宿主内建构造器）此前原样返回 thisVal，`super(message)` 的 args 被丢弃：派生实例 `e.message` 折假精确 `undefined #exact`（原生为 message 字符串）、`e.name` 同为 `undefined #exact`（原生经原型链为 `"Error"`）。#106 恢复 `class extends Error` 定义期干净后暴露面增大。
  
  修复：`!spec` 分支对 Error 家族（isErrorCtorName）按 errorBrandAbs 落 name/message 槽——与 `new Error(...)` 完全同口径：
  
  - lit message 保精确、ToString 折叠（number → "5"、缺省 → ""）、AggregateError errors/message/cause 实参序、options.cause 透传；
  - any message 构造记录 message-ToString may-throw（`new Error(Symbol())` 原生抛 TypeError，L2 同 `new Error(anyMsg)`）；
  - brand 名保持被构造实例（B extends A extends Error 中间用户类链不换名、方法派发不断链）；name 槽是基类名（原生 Error.prototype.name 经原型链可见），子类自有 name 字段/赋值源序在 super 后照常覆盖；
  - 用户同名类优先（getEvalClass 命中即不走内建分支）；其余内建基类（Promise/Date/…）维持原样。

## 1.7.7

### Patch Changes

- d6fa067: fix(core): throws 域判定与值域计算粒度一致（Bug 2/3/23/25）—— L2 门（nudo:entry-may-throw）假阳性消除，守卫已证不抛的代码不再记 may-throw TypeError：
  
  - **Bug 2**：早退提升路径（transpileFnBodyStmts）补守卫剪影——`if (p === null) return -1;` 后接非终结尾句（中间绑定/副作用语句）时，尾句在 fork 假值臂内执行，`p` 以剪除 null 后的版本影子重绑，`p.major` 不再撞未剪 null 臂记假 may-throw（与 IfStatement 路径同源；issue #97 五变体不回归）。
  - **Bug 3**：nullish 守卫白名单扩展 + 剪除粒度——识别复合 `p === null || p === undefined`（否定臂剪 nullish）与 `typeof u === "undefined"`（假值臂只剪 undefined，`typeof null === "object"` 不误剪 null）；严格 `p === null`/`p === undefined` 按字面量粒度剪（`null === undefined` 为 false，严格等价只排除该字面量——同时修掉「假值臂连 undefined/null 一起剪」的既有假阴性）；`&&`/`||`/三元表达式面同享。
  - **Bug 23**：新增 typeof 类型守卫剪枝（typeGuardOf + $narrowTypeOf）——`typeof v === "string"` 真臂把 v 影子重绑为 union 中 typeof 匹配成员、假臂绑补集（不可判成员保守保留）；守卫臂内 `+`/关系/for-of/spread/解构/模板串拿到成员类型，七面（addStr/relStr/forOfStr/spreadStr/destrStr/tmplStr/addNum）零假 L2，`typeof v === "number"` 臂不再产不可能的 string 值臂。
  - **Bug 25**：isMaybeBigintOperand（arithmetic/surface 两处）对 sum 成员感知——纯 prim union（number|string）绝不可能是 Symbol/bigint，`v > "a"` 类关系运算不再记假 may-throw；obj/fn/brand/any 成员保持原子（对象经 @@toPrimitive 确可返 Symbol），unknown 豁免口径不变。
  
  回归红线：真实可抛路径不剪（严格守卫假值臂的 undefined/null 成员保留并照常报 L2；any 入口守卫后仍诚实 may-throw；unknown 令牌口径不变）；check-gold / check-recall-gold / check-real-packages 全绿。
- 92e6a5f: fix(core,env): L2 entry-may-throw 假阳性两处（issue #105 / #106）——1.3.5 的 builtin throws 语义对齐（2e5aeb35）引入的回归面：
  
  - **#105 typeof 守卫后的 any 不再记假 may-throw**：`$narrowTypeOf` 此前只剪 sum 成员，裸 `any`（无约束入口参数）在守卫事实臂原样保留 → `RegExp.exec/test(v)` 的 subject ToString 档位按 any 记 may-throw。修复：事实臂（keep=true）any 健全窄化为对应 prim（string/number/boolean/bigint/symbol，term/pred/conf 保留；补集臂与 object/function/undefined 不可表示、unknown fail-closed 令牌均保守保留）。npm-safe `parseVersion`（`typeof v !== 'string'` + `if (!m) return null` 双守卫 + 捕获组读）恢复干净。无守卫的 `exec(any)` 仍如实报（原生 `exec(Symbol())` 抛 TypeError，与 check-gold 的 scale(x) 口径一致）。
  - **#106 env 声明构造器不再报 constructibility 假抛**：env 的 Error 族声明为无名 envFn——`$new` 的按名派发（evalBuiltinNew → errorBrandAbs）拿不到名字，落到通用 fn 分支的 unknown-constructibility 门；`$class` 的 extends 门同样只见 ctor:undefined，`class ApiError extends Error` 定义期误报。修复：`envFn` 支持 `ctor` facet 并给 relationFn 路径补 `name` 盖章；Error 族 / Date / Promise / URL / AbortController / EventEmitter / stream 族声明 ctor:true（Symbol 声明 ctor:false——原生非构造器，`new Symbol()` / `extends Symbol` 仍定抛）；`$new` 的 ctor:true-无-impl 路径回落声明 returnType（保实例面精度，AbortController/EventEmitter 不丢方法槽）。`new Error('lit')` / `new TypeError('lit')` / `new ApiError(...)` / `class extends Error` 在 env 下恢复干净；`new Error(anyMsg)` 仍如实报 message ToString may-throw（node 实测 `new Error(Symbol())` 抛 TypeError，与无 env 宿主路径同口径）。

## 1.7.6

### Patch Changes

- 856d8bf: fix(core): SequenceExpression 发射统一括号包裹 —— 逗号序列裸发射 `a, b` 在任何嵌套位都会撕裂宿主结构：对象字面量属性值/类计算键里后续项被解析成新属性的键 → `new Function` SyntaxError → 整文件 eval-incapable；数组元素位一项静默变多项（长度翻倍）。TS 降级 `#private` 产物 `[(_A = new WeakMap(), …, "k")]` 计算键正是该形态：yargs 全量命中 → 模块图逐依赖求值失败重试（失败不缓存）→ OSS bench yargs hub-edit 4.4x / check-all 2x 回归，CI OSS baseline gate 5 连红。括号在语句位/实参位均合法，统一包裹后语义不变（序列值 = 末项）。

## 1.7.5

### Patch Changes

- 4c3fafd: fix(core): OOB marker 臂不再把返回契约判成 error（issue #102）—— 抽象下标读（循环建表后的 `d[m][n]`）并入的 `oobUndef` marker（conf=partial 合成 undefined）是引擎精度产物而非用户域 undefined；postcondition 对该臂降级 unprovable（`nudo:unproven-return` warning，gate 不再变红），与 widened 污染臂同口径；契约显式承认 nullish（`nullable(...)` / `union(..., lit(null))`）时 marker 臂 discharged（多臂与单臂 proved 口径对称）。真实 nullish 返回臂仍照常 `nudo:constraint-violated` error；其余真实臂证据充分时仍 disproved。DP / 编辑距离 / 备忘录类「循环建表 + 按构造在界内读取 + number() 返回契约」函数恢复绿门（1.3.4 语义）。已知召回权衡：真实无约束下标越界返回（`return a[i]`）从 error 降为 warning——与 #98 oobUndef 按类压制同族，理想收窄需循环上界×下标关系推理。

## 1.7.4

### Patch Changes

- 0fd8e1a: fix(core): entry-may-throw 双误报修复（issue #97 / #98）——null 守卫后的对象 union 成员读不再报 may-throw（`p === null` 早退 / 内联三元 / `!p` / `!== null` 正分支 / `?. ??` 五形态；转译层守卫臂影子重绑 `$removeNullish`，`?.` 续体同构剪枝）；循环构建二维数组的嵌套索引读（`d[i-1][j]`）不再折 may-throw / never（非字面量下标键修复、oobUndef 越界标记、widenLoopJoin 循环 widen、`.length` 非负 pred 使 `new Array(n)` 豁免 RangeError note、`fill()` 默认窗口元素整体替换、Math min/max sum 实参逐臂判定）。契约版 levenshtein/DP 全绿；无契约 any 实参保持诚实 may-throw 政策不变。

## 1.7.3

### Patch Changes

- 50e50f1: fix(core): analyze 模式顶层剥离（stripEffectfulTopLevel）改结构化——Babel 解析 transpile 产物、按顶层语句整条剥除，替代行级正则 + `endsWith(";")`/括号计数启发式。修复三类实证误剥：① 多行语句回调体内行以 `;`/`}` 结尾提前终止跳过 → 语句尾悬空 `new Function` SyntaxError（如顶层 `setTimeout(fn, 100)`，整模块 fail-closed）；② 字符串/模板字面量里的未配对 `(`（如 `"fetch("`）被计入 `$for`/`$fork` 括号平衡 → 连带误删后续顶层 `export function`（导出静默 unknown）；③ 列 0 的 `catch (` 头匹配「未知全局调用」正则 → 顶层 try/catch 一律被剥成悬空块。剥除口径零变更（`$callNamed` 未知全局、`$for`/`$fork`/`$while*` 与源形态 if/for/while 剥；本地调用、for-of、赋值、`$switch`/`$throw`、try/catch、`__nudo*` 簿记保留），35 例新旧差分语料 30 例字节级一致、5 例均为旧实现损坏样本；新增 run-strip-effectful.test.ts 差分护栏，eval-*（64 文件 657 用例）与 core algebra 全量（272 文件 3078 用例）绿。
- 50e50f1: fix(core): Math 原生折叠抛错不再静默拓宽为 number——min/max、round/floor/ceil/trunc、通用 impl 三处 catch 补 `noteAbsTruncation`（`#math-fold-error`，check 映射 info 级 `nudo:math-fold-error`，不再误报 recursion-truncated），宿主篡改/环境分叉的 `Math.*` 精度损失可观测。`leqAbs` pred 失败文案改用 `predToString` 渲染（`pred ⊭ x > 5` 替代裸 op 名），`nudo:assign-mismatch` suggestion 直接可读。内部：leq 比较辅助函数改精确 `CmpPred`/`Term` 类型（删除三处 `as never` 与弱结构签名，行为零变更）；checkSource 消除 sidecar 场景对同一 source 的二次完整 parse（`localNamedExports` 复用一次结果）。
- 50e50f1: fix(env+check+eval): env 表不再遮蔽宿主命名空间（Math/Number/JSON/Object/Array/String/Date/Promise/BigInt——issue #87，区间透传恢复）；check 与 test/LSP 同口径 preload path 型 env（issue #89）；rewriteBareImports 支持子路径 specifier + nudojs 依赖 `@nudojs/env` + path env 导入失败发 `nudo:env-unresolved` warning（issue #88）；`??` 左值 nullish 臂过滤（`$removeNullish`，issue #90）；循环 pack/unpack 名单剔除循环体内局部词法声明（issue #91，消除 ReferenceError 误报）
- 50e50f1: fix(core): filter 元组投影保真 + assign 拓宽补全数组 sum（OSS semver L1 FP）
  
  - `filter` 空元组结果从 `unknown[]`（无界长度）改为 `[]`；不确定谓词对 ≤3 元组
    枚举精确子序列和（长度有界——filter 不增元素），更大元组保持无界 arr（sound 旧口径）
  - `widenForAssign` 补全数组 sum 分支：全 tuple/arr 成员的 sum 按 tuple 分支同口径
    拓宽为单 arr（可变绑定持数组后赋任意数组是合法 JS）；混入 obj/prim 的 sum 仍精确对账
  - 复合效果：循环 push-join 绑定（`[] | [unknown]`）重赋 `map(...).filter(...)` 不再
    假报 `nudo:assign-mismatch`（benchmark/oss 语料 semver/bin/semver.js L109，#91
    循环 pack 健全化暴露的既有失真）；元素改型等真违例仍报
  - lsp：补全面放行 path-conf 元组（filter 子集和臂成员的 length 是诚实字面量），
    sum 臂 detail 渲染去重

## 1.7.2

### Patch Changes

- 446914f: fix(core): analyze 模式顶层剥离（stripEffectfulTopLevel）改结构化——Babel 解析 transpile 产物、按顶层语句整条剥除，替代行级正则 + `endsWith(";")`/括号计数启发式。修复三类实证误剥：① 多行语句回调体内行以 `;`/`}` 结尾提前终止跳过 → 语句尾悬空 `new Function` SyntaxError（如顶层 `setTimeout(fn, 100)`，整模块 fail-closed）；② 字符串/模板字面量里的未配对 `(`（如 `"fetch("`）被计入 `$for`/`$fork` 括号平衡 → 连带误删后续顶层 `export function`（导出静默 unknown）；③ 列 0 的 `catch (` 头匹配「未知全局调用」正则 → 顶层 try/catch 一律被剥成悬空块。剥除口径零变更（`$callNamed` 未知全局、`$for`/`$fork`/`$while*` 与源形态 if/for/while 剥；本地调用、for-of、赋值、`$switch`/`$throw`、try/catch、`__nudo*` 簿记保留），35 例新旧差分语料 30 例字节级一致、5 例均为旧实现损坏样本；新增 run-strip-effectful.test.ts 差分护栏，eval-*（64 文件 657 用例）与 core algebra 全量（272 文件 3078 用例）绿。
- 446914f: fix(core): Math 原生折叠抛错不再静默拓宽为 number——min/max、round/floor/ceil/trunc、通用 impl 三处 catch 补 `noteAbsTruncation`（`#math-fold-error`，check 映射 info 级 `nudo:math-fold-error`，不再误报 recursion-truncated），宿主篡改/环境分叉的 `Math.*` 精度损失可观测。`leqAbs` pred 失败文案改用 `predToString` 渲染（`pred ⊭ x > 5` 替代裸 op 名），`nudo:assign-mismatch` suggestion 直接可读。内部：leq 比较辅助函数改精确 `CmpPred`/`Term` 类型（删除三处 `as never` 与弱结构签名，行为零变更）；checkSource 消除 sidecar 场景对同一 source 的二次完整 parse（`localNamedExports` 复用一次结果）。
- a00bccc: fix(env+check+eval): env 表不再遮蔽宿主命名空间（Math/Number/JSON/Object/Array/String/Date/Promise/BigInt——issue #87，区间透传恢复）；check 与 test/LSP 同口径 preload path 型 env（issue #89）；rewriteBareImports 支持子路径 specifier + nudojs 依赖 `@nudojs/env` + path env 导入失败发 `nudo:env-unresolved` warning（issue #88）；`??` 左值 nullish 臂过滤（`$removeNullish`，issue #90）；循环 pack/unpack 名单剔除循环体内局部词法声明（issue #91，消除 ReferenceError 误报）
- 39332ca: fix(core): filter 元组投影保真 + assign 拓宽补全数组 sum（OSS semver L1 FP）
  
  - `filter` 空元组结果从 `unknown[]`（无界长度）改为 `[]`；不确定谓词对 ≤3 元组
    枚举精确子序列和（长度有界——filter 不增元素），更大元组保持无界 arr（sound 旧口径）
  - `widenForAssign` 补全数组 sum 分支：全 tuple/arr 成员的 sum 按 tuple 分支同口径
    拓宽为单 arr（可变绑定持数组后赋任意数组是合法 JS）；混入 obj/prim 的 sum 仍精确对账
  - 复合效果：循环 push-join 绑定（`[] | [unknown]`）重赋 `map(...).filter(...)` 不再
    假报 `nudo:assign-mismatch`（benchmark/oss 语料 semver/bin/semver.js L109，#91
    循环 pack 健全化暴露的既有失真）；元素改型等真违例仍报
  - lsp：补全面放行 path-conf 元组（filter 子集和臂成员的 length 是诚实字面量），
    sum 臂 detail 渲染去重
- 446914f: fix(core): simplifyTerm 的 x*1 恒等式不再把 bigint 字面量折成 lit(NaN)（5n*1 原生是混型 TypeError，保留原项交算术核 foldBigintBinOp 处理）

## 1.7.1

### Patch Changes

- ef514a8: fix(core): handle fork-joined sum args in arithmetic, bounds, and non-NaN

## 1.7.0

### Minor Changes

- f6ec0e8: fix #76 (quickfix self-defeating `any()` + false-positive call-site errors):
  
  - service/body-read-types: collect full member-read **paths** (`node.loc.start.line`), not just first-level keys. Dereferenced intermediate fields materialize as **nested shapes** (`loc: shape({ start: shape({ line: any() }) })`) instead of `any()` — an `any()` slot value keeps its member reads counted as may-throw, so the generated contract could not clear the L2 it targeted (issue: 1/7 warnings cleared; now the nested-read cases clear too). Method accesses (`.toLowerCase()`) still type the field directly and stop the chain. `BodyReadField` gains optional `fields?: BodyReadField[]`; `shapeDslFromFields` recurses.
  - core/scan: `any` actuals against a shape precondition are no longer `nudo:constraint-violated` errors — no info, don't guess, matching the scalar-pred channel ("any ≤ 任意目标") and the same function's `unknown` handling. Determined non-object and missing-field actuals still violate (controls pinned).

## 1.6.0

### Minor Changes

- 2f9717b: repo-wide correctness batch (fix-10: 19 fixes + 3 design-defect fixes)

  Security & correctness:
  - type-expression AST whitelist blocks @nudo:case/@nudo:as RCE (P0)
  - unified export/binding-name sanitization (reserved words / collisions)
  - slot & export tables read via own-property, blocking Object.prototype members

  Type system:
  - tuple rest slot effective across leq / widen / runtime / schema / dts
  - x++/x-- propagate term/pred/Φ constraints from the same source as +=/-=
  - key-channel literals distinguish -0/0 (litKeyString)
  - projection/format exits unified under ProjectionBudget: cycle & depth truncation observable

  CLI gates & contracts:
  - health --from path errors fold into pathErrors; ok↔exit single source
  - migrate verify/health pass skips, judged same as nudo check
  - malformed JSDoc directives no longer silently dropped / line-swallowed / host-throwing
  - case-arg recursion depth cap 32 (DoS protection)

  Service layer:
  - cache-limit precedence explicit > env > project; env params take effect per call
  - session LRUs aligned with BoundedLruMap (overwrite refreshes position; max=0 read miss)
  - module-cache entries carry subtree content fingerprints; transitive invalidation cohesive (DESIGN-002)
  - sidecar contract identity = export name, binding name aliasable; reserved-word / string exports emitted safely (DESIGN-003)
  - @nudo:import alias lookup uses the original export name; miss reports a diagnostic

  Parsing & diagnostics:
  - eval diagnostics cover rest / default-value / named-expression declarations and computed-key references
  - ambient sidecar lookup includes .nudo.mjs; suffix set single source of truth

  S2/S5/S6 tracking batch (BUG-017–028):
  - type inference: collectPredVars collects assumeFinite constraints; eqLit channel tagged (eq(x, lit(undefined)) projectable); non-finite bounds (NaN/±Infinity) not projected; fn rest non-array types promoted to (T)[]; optional param names keep `?`
  - gates & CLI: check --fix preserves gate semantics (residual errors exit 1; flag combos are usage errors); variadic flags swallowing positional args → targeted usage error + `--` terminator; export on the PathError face (nudo:path-* + nudo:path-io); findProjectConfig parse-failure diagnostic + stop
  - eval engine: injection-table collection exceptions fail-closed (never a half table); same-name class collision epoch detection + fallback observation; EvalCallRecord.threw required + bridge fail-closed (omitted threw → throwsAbs unknown); tryEvalCall explicit isAbsVal guard
  - LSP / error face: validateText document version gate (stale analysis never published); diagnostic / agent error message absolute-path redaction (home→~, root→.); injection setup failure surfaces and blocks exit
  - observation face: standard-schema missing-key vs explicit-undefined distinction; dts projection optional param names, fn rest TS validity

  PR #80 review batches (merge 7e6051ae):
  - own-property reads across sidecar import/export tables and the modules table; emit-identity dedup; quote-aware sidecar binding scan; check injection-failure gate (no fake-green --json exit, no degraded cache write); class-collision epoch scoped to the entry-call phase; LSP error redaction with real workspace roots; health --from requires explicit paths

## 1.5.0

### Minor Changes

- 64ca356: feat: clamp bounds + scalar-over-sum + action-map quickfixes (#68 #69)
  
  ## #68 inference
  
  - `Math.min` / `Math.max` / `Math.round` (and floor/ceil/trunc) propagate
    operand numeric bounds: `max(0, min(100, n))` derives `[0, 100]`.
  - NaN is explicit (option 1): a possibly-NaN operand yields `NaN | number@bounds`,
    so clamp contracts stay honest; `if (Number.isNaN(n)) return …` narrows the
    false arm (`ne(n, NaN)`) and the guarded clamp is provable.
  - Scalar return contracts now distribute over sum arms like shape/array
    (`nullable(c)` + multi-return `null | number` is provable). Gold-FP
    protection kept: any-widened bare-prim arms downgrade siblings to
    `unproven-return` warnings instead of errors.
  
  ## #69 DX
  
  - `actionsForIssue` kinds are materialized as LSP quickfixes with
    `[fix]` / `[silence]` / `[review]` / `[adjust]` / `[scaffold]` titles.
  - `nudo check --fix [--only <code>] [--write]` reuses the same edit layer
    (default dry-run prints unified diffs).
  - Body-read fields auto-fill types from usage (`node.type === "x"` →
    `string()`, arith → `number()`, no evidence → `any()`); never emit empty
    `shape({})`.
  - L2 `entry-may-throw` suggestions include a copyable sidecar clause.

## 1.4.0

### Minor Changes

- f10066d: fix: repository-scale bug hunt — algebra, CLI, IDE, cache, release hardening
  
  Correctness (core algebra / check):
  - `Symbol() < 1` now TypeError (cmp relational ops); `eq`/`ne` unchanged
  - bare prim contracts reject obj/arr/tuple/fn/brand/eff returns
  - `lit(undefined)` is a real literal (`LitValueResult {ok,value}` tagged path)
  - empty-sum reduce guards (DEC-006); explicit re-exports win over `export *`
  - projection fidelity: tuple holes, tuple-rest parens, schema eq-app anchoring
  
  Design refactors (additive public API):
  - `LitValueResult` + bigint in `LiteralValue`
  - `AbsApplyResult {abs,throws}` + `callTranspiledExportApply` (sole wrap point) + `$call` throws routing
  - `directive-scan` single-source extractors; directives bind AST nearest Function (nested/class/object methods)
  - `stablePathKey` / `stablePathKeyGraph` for L0/LSP/CLI/disk path identity
  
  Product / CLI / migrate:
  - `check --json` path errors enter the CheckJson envelope (`pathErrors`, `ok:false`); ok↔exit single source
  - migrate: missing paths error (no parent `package.json` fallthrough); retire is atomic with rollback; rewritten paths are single-quoted
  - malformed directives warn instead of silent drop; `@nudo:skip` requires explicit types
  
  Service / cache:
  - disk-cache atomic write + portable path keys (incl. maxForks in cache key)
  - pure memo replays may-throw; bounded memo maps; sidecar EACCES ≠ missing
  
  IDE / extension:
  - LSP path-key unify (Windows drive forms); directive diag watermark; hover follows G2 scope
  - VS Code client catches start/sendRequest; selectCase rollback
  
  Release / CI supply chain:
  - `gen-llms` confines slug writes under build root (path-escape fix)
  - gate-major: 2.x / major jumps / first 1.0.0 need `confirm_major`; 1.x train auto-publishes
  - release: quoted secrets, tag whitelist + semver precedence incl. prerelease, pinned website actions

## 1.3.1

### Patch Changes

- 8df9215: fix(contract): array return contracts distribute over sum arms
  
  `assertImplies` distributed **shape** contracts (`constraint.fields`) over the
  members of a `sum` return value, but the **array** branch was reached with the
  sum still intact and rejected it outright:
  
  ```
  return shape sum ⊭ array(...)
  ```
  
  Any function built from the idiomatic "start empty, push conditionally" shape
  therefore reported a false `nudo:constraint-violated`:
  
  ```js
  export function pick(n) {
    const out = [];
    if (n > 0) out.push(n);
    return out;          // [] | [n]  ⊭  array(number().gt(0))
  }
  ```
  
  Each arm is an array on its own (`[]` and `[n]` both satisfy the contract), so
  the sum is too. Array contracts are structural like shape contracts, so they
  now distribute over sum members the same way (`any`-derived members are still
  skipped, keeping the existing gold-FP protection). Non-array arms still report.
  
  Measured on a consumer project (npm-safe): `vetoFindings` / `decide` return
  contracts went from `nudo:constraint-violated` errors to clean, with no other
  diagnostic movement.

## 1.3.0

### Minor Changes

- c717017: fix(dx): sidecar load failure reported once (#64) + contract/DX improvements
  
  1. **Sidecar load failure dedup** (defect): a broken `*.nudo.js` no longer
     reports the same `nudo:interface-load` once per source export. Unrelated
     exports are filtered by the sidecar's export names before exec; module-level
     failures dedup by (path, reason) with one message and `(affects N bindings)`
     — wording no longer says `for 'X'` (reads like X itself is broken).
  
  2. **L2 entry-may-throw actions**: the most honest fix (sidecar `fn({ … })`
     param contract) is now the first suggested action, ahead of `@nudo:throws`.
  
  3. **Destructured param contracts render**: `decide({ grade, findings })` with
     a sidecar field contract shows `{ grade, findings }: { grade: string, … }`
     instead of `decide(_p0: any)`.
  
  4. **`@nudo:budget` function-level budget knob**:
     `@nudo:budget forks=20000` / `calls=… depth=…` raises the call/fork budget
     for that function's evaluation only (restored after). Truncation
     suggestions point at this knob instead of only global `maxForks`.

### Patch Changes

- 6bc08c7: fix(env): env globals no longer shadow the host `undefined` / `NaN` / `Infinity`
  
  `runTranspiled` injects every `@nudo:env` global as a module-scope
  `const <name> = __nudoEnv["<name>"]`, which shadows the host global for the
  whole transpiled body. `@nudojs/env/es` declares `undefined: undef()`, and
  `web` / `node` imply `es` — so any `nudo.env` declaration shadowed `undefined`:
  
  - the transpiler's own bare `undefined` text (`stmt` missing `else` arm,
    implicit return) and `$lit(undefined)` received an **Abs object**;
  - effect: a conditional `return` inside a loop joined to `unknown`, so
    `for (const s of list) { if (s === "high") return "l1"; } return "l0";`
    folded to `unknown` instead of `"l0" | "l1"`;
  - `NaN` bound as `prim.num()` degraded `0 === NaN` from the definite `false`
    of native semantics to `boolean`.
  
  Injection now skips `undefined` / `NaN` / `Infinity`: the transpiler already
  hardcodes those identifiers as `$lit(...)`, so the consts had no upside and
  only shadowed the host.
  
  Measured on a consumer project (npm-safe) with `nudo.env = ["es","node","web"]`:
  `nudo test` went 39/39 → 23 passed / 10 failed; with this fix it is 33 + 6
  planned cases green again, plus `opaque-result` 34 → 28, `unknown-inference`
  9 → 6, `host-effect-blocked` 1 → 0 (env-declared builtins now fold instead of
  failing closed).
- d925692: fix(core): transpile emissions no longer depend on host `undefined` / `NaN` / `Infinity` identifier identity
  
  Follow-up hardening after the env-injection skip fix:
  
  - emit `$lit(void 0)` / `$lit(0/0)` / `$lit(1/0)` instead of `$lit(undefined)` /
    `$lit(NaN)` / `$lit(Infinity)` so generated code never reads those identifiers;
  - omit `$fork`'s third argument when there is no `else` arm (previously emitted a
    bare `undefined` sentinel that broke if the name was shadowed);
  - share one `HOST_INTRINSIC_NAMES` table between transpile folding and the env
    inject skip set, so the two lists cannot drift;
  - free-assignment / fork-binding filters exclude all three intrinsics, not just
    `undefined`.

## 1.2.2

### Patch Changes

- 662aeb5: fix(env): env-declared `Number`/`Array`/`Promise`/`Date` no longer shadow away call/construct
  
  Declaring `nudo.env` (e.g. `"es"`) bound these globals as namespace-only
  `objAbs` objects. Once shadowed, `Number(x)` and `new Array(n)` found nothing
  callable/constructible and degraded to `unknown` — the opposite of the host
  identity path (no env), which folds via `GLOBAL_FNS` / `$new`'s `cls === Array`.
  
  Dual-facet globals now model both faces (issue #58 option 1):
  
  - Abs `fn` may carry static `slots` (`Number.isFinite`, `Array.isArray`, …).
    `$get` / `$in` read them; `typeof` stays `"function"`.
  - `$new` dispatches Abs constructors by name through `evalBuiltinNew`
    (Array/Date/Promise/Number/String/Boolean/Map/Set/Error), instead of only
    the Error/Promise special cases.
  - ES env declares `Number`/`Array`/`Promise`/`Date` as callable `envFn` with
    static slots and a ctor `name`, so call, construct, and statics all keep
    builtin semantics under env shadowing.
  
  `Number(s)` folds to `number`, `new Array(n)` to a holey tuple, and
  `Number.isInteger` / `Array.isArray` stay precise with `nudo.env` declared.

## 1.2.1

### Patch Changes

- 7b8df37: fix(core): JS semantics — UpdateExpression, optional chain, enumerable, ToPropertyKey, copyWithin, split limit, isPrototypeOf
  
  Seven evaluator/transpile correctness fixes (one commit per class):
  
  - `x++`/`x--` use ToNumeric ± 1 (bigint gets `1n`); postfix caches the old value (IEEE 2^53 safe). `"5"++` is `6`, not `"51"`.
  - Optional chains short-circuit the **remaining** chain (`a?.b.c` ≡ `a == null ? undefined : a.b.c`), including `o?.length` / `o?.[k]` / `g?.()` / `o.m?.()`. RegExp `test`/`exec` inside a chain still rebind `lastIndex`.
  - `for-in` / `Object.assign` honor `enumerable` (shared `enumOwnKeys` / `isEnumerableView` with `Object.keys`).
  - ToPropertyKey stringifies `null`/`undefined`/`boolean` computed keys (`o[null]` ≡ `o["null"]`) for get/set/in/delete.
  - `copyWithin` overlap direction uses the **resolved** window (negative indices no longer flip).
  - `split(undefined, limit)` uses ToUint32 (`0.5`/`±Infinity` → `[]`; `-1` → `2^32-1`).
  - `Object.prototype.isPrototypeOf(Object.prototype)` is `false`.
- af8cb68: fix(core): JS semantics soundness — JSON space, bigint throws, `__proto__` keys
  
  - `JSON.stringify` space goes through to the host (`min(10, ToIntegerOrInfinity)`); `Infinity` / `(0,1)` fractions no longer collapse to compact.
  - Mixed / invalid bigint ops hard-throw `TypeError`/`RangeError` when the other operand is **definitely** non-bigint (number/bool/null/undefined). Abstract operands (`any`/`obj`/string-prim for `+`) no longer fold to `never` — `1n + s` is string concat, `1n + x` (any) is `bigint | string` with soft may-throw.
  - `__proto__` own keys survive (`JSON.parse`, computed literal, method named `__proto__`, spread/assign copy) via `defineProperty`; non-computed `{__proto__: v}` is the ES prototype special form; `Object.setPrototypeOf` missing/`undefined` proto throws.
- ff37d91: fix(core): string-face typing — concat/template with an `any` operand, abstract `.length`
  
  Two gaps that made provably-string expressions come out as `unknown` (and
  raised `nudo:unknown-inference` on real projects):
  
  - `concatString` fell back to `unknown` whenever one side had no
    string-parts view — including `any`/`unknown`. But a string operand
    determines the result type: `"s" + x`, `x + "s"` and `` `${x}` `` are all
    `string` (the ToString-throws-on-Symbol path is not modelled here). This
    contradicted `docs/design/limitations.md`'s mixed-`+` narrowing discipline
    (`number ⊗ obj/unknown → number | string`) — `1 + x` narrowed, `"s" + x` did
    not. Now a definitely-string side yields `string` (`path` conf); all-other
    cases keep the previous `unknown`.
  
  - `$len` had no branch for an abstract string prim (template / concat result /
    abstract `string`), so `` `${x}`.length `` and `String(x).length` fell to the
    trailing `unknown`. String length is always `number`; literal strings still
    fold exactly.
  
  Verified on a real project: `tarballUrl`-shaped templates and
  `printScore` / `printPublishResult`-shaped helpers stop reporting
  `nudo:unknown-inference`.

## 1.2.0

### Minor Changes

- 5ff4202: refactor!: rename B-path / BPath engine identifiers to eval / evaluator
  
  The AST-walk interpreter is long gone, so the dual-engine campaign name
  "B-path" no longer means anything and forced a glossary entry just to
  explain itself. The single production evaluation engine is now simply
  the **evaluator** (mechanism: transpile → `new Function` on Abs).
  
  Breaking renames (no major bump — package has no external users yet):
  
  | Old | New |
  |---|---|
  | `tryBPathCall` / `tryBPathCallFull` | `tryEvalCall` / `tryEvalCallFull` |
  | `tryRunBPath` | `tryRunEval` |
  | `isBPathCapable` | `isEvalCapable` |
  | `clearBPathCache` / `trimBPathCache` / `getBPathCacheSize` | `clearEvalCache` / `trimEvalCache` / `getEvalCacheSize` |
  | `evictBPathCacheForFiles` | `evictEvalCacheForFiles` |
  | `collectBPathDiagnostics` / `collectBPathReplacements` | `collectEvalDiagnostics` / `collectEvalReplacements` |
  | `BPathRunResult` / `BPathDiagnostics` / `BPathFallback` / … | `EvalRunResult` / `EvalDiagnostics` / `EvalFallback` / … |
  | `BCallRecord` / `setBCallCollector` / `getBCallCollector` | `EvalCallRecord` / `setEvalCallCollector` / `getEvalCallCollector` |
  | `noteBPathFallback` / `setBPathFallbackCollector` | `noteEvalFallback` / `setEvalFallbackCollector` |
  | `MAX_B_CALL_DEPTH` / `MAX_B_TOTAL_CALLS` / `MAX_B_TOTAL_FORKS` | `MAX_EVAL_CALL_DEPTH` / `MAX_EVAL_TOTAL_CALLS` / `MAX_EVAL_TOTAL_FORKS` |
  | `maxBRuns` (sessionCache) | `maxEvalRuns` |
  | `NUDO_CACHE_MAX_BRUNS` | `NUDO_CACHE_MAX_EVALRUNS` |
  
  Source files `bpath-run.ts` / `bpath-diagnostics.ts` / `bpath-*.test.ts`
  are now `eval-run.ts` / `eval-diagnostics.ts` / `eval-*.test.ts`.
  Docs no longer introduce a "B-path" term or explain why the engine is
  called B. Historical CHANGELOG / releases-history keep the old name.

### Patch Changes

- 5ff4202: fix(core): more JS semantics soundness — Array.of / .at() / postfix ++-- / ToPrimitive
  
  - `Array.of` packs arguments into a tuple, not an array of the first element
  - `.at()` honors ToIntegerOrInfinity (string.at + array.at index)
  - postfix `++`/`--` writes back inside the expression
  - `+` honors ToPrimitive/ToString for arrays, objects, undefined
  - drop dead duplicate `case "promise"` in checkNode

## 1.1.4

### Patch Changes

- 634932f: fix(core): Array.prototype method reads no longer hijack `$invoke`
  
  `$get` returned `absFunction([], { body: noBody })` for Array.prototype
  methods (`concat`/`sort`/…). `$invoke` treated that hollow impl as an object
  method and `$call`ed it, folding `a.concat(b)` to exact `undefined` and
  `arr.sort()` to `never`/TypeError — false precision vs the previous
  conservative `unknown` (benchmark gate: `array-03` / `complex-01` regressed
  `unknown → mismatch`).
  
  First-class reads still expose a function-shaped Abs (`typeof a.push ===
  "function"`), but without a callable impl so method calls fall through to
  `invokeArrMethod` / conservative `unknown`.

## 1.1.3

### Patch Changes

- 3bf9997: fix(core): JS semantics soundness — ToString args, compare undefined, NaN identity, JSON.stringify
  
  B-path Abs folding corrections so concrete results match native JS:
  
  - string/parse methods (`startsWith`/`endsWith`/`includes`/`split`/`replace`/
    `indexOf`/`parseInt`/`parseFloat`) honor ToString and missing-arg defaults;
    `split` keeps the ES special case that an **undefined** separator returns
    `[ToString(O)]` without splitting
  - relational compare of `lit(undefined)` folds via ToNumber (all relations false)
  - same-var `===` is not exact `true` when the value may be NaN
  - `JSON.stringify` of top-level function/symbol returns the JS `undefined` value
  - NaN literal identity uses SameValue (assignment/`leq`), not `===`
  - drop unsound `x*0=0` / `x+0=x` algebra identities (NaN/`-0`/string domain)
  - `n % 0` folds to NaN; `x % k` bounds only for finite dividends
  - `0n` is falsy; `Number.is*` fold non-number lits to false; global `isNaN` coerces
  - string index methods (`charAt`/`slice`/…) honor ToNumber and default args
  - unary minus and `parseInt`/`parseFloat` honor ToNumber/ToInt32
  - Math.* folds ToNumber lits (own numeric methods only — no `constructor`/`toString`)
  - tuple index reads use canonical array index (`a["0"] === a[0]`)
  - call-spread placeholder is `unknown`, not `undefined` lit
  
  `fix(parser)`: directive scanners (`splitTopLevelArgs` / colon / arrow / balanced
  parens) respect string literals.
  
  Review follow-ups folded in: `split(undefined)` special case, `indexOf` returns
  number shape on abstract receivers, Math method allowlist.

## 1.1.2

### Patch Changes

- c1f3e93: fix(core): never-execute host side-effect guard also covers `new`
  
  `$new` was not identity-guarded against the host side-effect list
  (`WebSocket` / `XMLHttpRequest` / `EventSource`), so `new WebSocket(url)`
  only avoided real network I/O by falling through to an empty brand —
  a coincidence, not an explicit block. Both `$callNamed` and `$new` now
  share `blockHostSideEffect`: identity match fails closed to
  `unknown#opaque` and reports `nudo:host-effect-blocked`.

## 1.1.1

### Patch Changes

- 86d1f87: fix(core): never execute host side-effect globals in the B path
  
  `$callNamed` executed any host function it could not fold, so a module calling
  `fetch(url)` made the analyzer issue a **real** network request with Abs
  arguments (`[object Object]`): `nudo check` / `nudo test` died with
  `TypeError: Failed to parse URL from [object Object]` (ERR_INVALID_URL) via an
  unhandled rejection. `setTimeout` / `setInterval` scheduled real timers the
  same way.
  
  `fetch` / `XMLHttpRequest` / `WebSocket` / `EventSource` / timers /
  `queueMicrotask` / `requestAnimationFrame` / `requestIdleCallback` are now
  identity-guarded (aliases included) and fail closed to `unknown#opaque`,
  reported through a dedicated `nudo:host-effect-blocked` (info) diagnostic —
  not `nudo:recursion-truncated`. Other host functions still evaluate for real.
- 892899d: fix(core): RegExp.exec precision with non-literal subject + nullish return prefilter
  
  Two return-path defects that both show up in the classic "parse and return null
  on no-match" shape:
  
  1. `execRegexBrand` documented "exec → null|tuple 的保守并" for a subject that
     is not a string literal but returned `undefined` instead. The caller then fell
     through to the "method not found" path and the result became the Abs
     `undefined`: `typeof m` folded to the literal `"undefined"`, `m === null` folded
     to `false`, capture groups stayed unknown, and `Number(m[1])`-style returns
     collapsed. `exec` now returns the conservative `null | array(string|undefined)`.
  
  2. `checkReturnConstraint` reported a `null` return as violating a `shape({...})`
     contract. lit `null`/`undefined` cannot satisfy any constraint, so reporting
     it is a false positive (`return null` means "no value", not "wrong value").
     Nullish evidence is now prefiltered there too, matching the parameter-side
     prefilter (`scan-injected-domain`, T4 caveat).
  
  Real-world case: a `parseVersion(v)` that returns `null` for unparsable input
  and `{ major: Number(m[1]), … }` otherwise — with #40's sum distribution the
  remaining report was the nullish member alone.
- faccd76: fix(check): return-shape contract distributes over branch sums
  
  `checkReturnConstraint` only accepted `ret.shape.k === "obj"`, so a return value
  that is a **sum** (e.g. `if (flag) obj.extra = x; return obj;` — the two branch
  shapes join into a sum when their key sets differ) was reported as
  `nudo:constraint-violated` even when every member satisfied the declared
  `shape({...})` contract. Real-world hit: sidecar `fn({...}, shape({...}))`
  returns with a conditional field.
  
  Shape contracts now recurse into sum members (each member must satisfy the
  contract, issues deduped). Scalar contracts (prim / numeric bounds / domain)
  still do not distribute: sum members can be operator-derived unions from
  unconstrained operands (`any + any` → `number | string`) and reporting those
  is a false positive per the check-gold precision discipline.

## 3.0.0-beta.0

### Major Changes

- 22baf33: feat!: product CLI face only — remove deprecated verbs/aliases; L2 entry may-throw
  
  - **BREAKING — deleted with no compatibility layer:** verbs `infer` / `types` / `interface` / `refine` / `generate` / `emit` / `guard` / `doctor` / top-level `watch` / `harvest`; flags `--callsites`, `--output`, `--format zod`, `--dts`, `--emit-cases`; API `absToZodSchema`; `InferJson`/`serializeInferJson` → `CaseJson`/`serializeCaseJson`; LSP agent tools `nudo.infer` / `nudo.interface*` and aliases → `nudo.test` / `nudo.contract*`; config key `package.json#nudo.interface.*` → `package.json#nudo.contract.*`. Root scripts `infer`/`types`/`interface` removed.
  - Primary verbs: `check` / `test` / `contract` / `export` / `health` / `env harvest`. Observation is check signatures + test case reports + IDE hover. Thin shell `@nudojs/nudojs` follows `@nudojs/cli` majors.
  - L2: undigested may-throw on entry/export functions is `nudo:entry-may-throw` (default **error**). Configure with `--ignore-throws` / `--entry-throws` or `package.json#nudo.check.{ignoreThrows,entryThrows}`.
  - Nested try: soft may-throw from an inner try re-homes to the enclosing try frame. Catch rethrow does not digest soft effects.
  - `check` always prints signatures on success; unconstrained entry params display as **`any`** (true `unknown` = inference failure + `nudo:unknown-inference`).
  - `test` prints every case including synthetic `call@`/`entry@`; only declared `@nudo:case` expectations affect exit. `--freeze[=update]` solidifies witnesses.
  - Flags: `--from`, `export --format dts|guard|schema|standard|all` (`--dialect zod` for schema), `export --out`. `--json` cannot combine with `--abs`.
  - Design docs consolidated: truth sources `design-kernel-merge.md` + `design-cli-semantics.md`; domain designs compressed to status summaries.
  - Breaking for CI scripts that still call old verbs or read old config keys.
- 0e1432a: feat!: source contract directive is `@nudo:contract` only
  
  `@nudo:refine` and `@nudo:interface` are deleted with no alias layer. The product word is **contract** end to end (sidecar `*.nudo.js`, `@nudo:contract`, `nudo contract`, `package.json#nudo.contract.*`).
  
  - **BREAKING:** replace every `@nudo:refine` / `@nudo:interface` with `@nudo:contract` (including `@nudo:contract return <constraint>`). Grammar is unchanged: `@nudo:contract <param> <constraint>`.
  - Constraints still enter Abs as Preds and participate in algebra (`x>0` ⇒ `x+1>1`) — this is not a call-site validation gate.
  - Diagnostic codes `nudo:interface-*` are unchanged in this release.
  - Chinese product copy uses 契约, not 精化.
- 3c3f9d2: Reduce `@nudojs/core` public export surface (breaking).
  
  Engine machinery is no longer re-exported from `.` or `./exec`. Hosts that
  need leak/call-budget/hash/derivation/inlay/template/language/scan extras or
  may-throw · member-diag collectors import `@nudojs/core/internal` instead.
  
  - `@nudojs/core` (`.`) keeps the product face only (Abs, check, format,
    projections, contract builders, B-path `$op` runtime + transpile).
  - New subpath `@nudojs/core/internal` (minor-escape hatch; no SemVer promise).
  - `packages/core/PUBLIC_API.md` + `public-api.snapshot.json` updated; freeze
    test also asserts product face does not leak internal names.
  
  Product CLI faces (`check` / `test` / `contract` / `export` / `health`) are
  unchanged. `@nudojs/service` / `@nudojs/lsp` already retargeted.

### Minor Changes

- 279d73a: fix review gaps on the B-path migration (PR #34 follow-up):
  
  - **inject pipeline**: `CheckOptions.inject` is now threaded into generalize, L2 throws, the record channel, and drift recompute (previously CLI computed mocks/env/replacements but only `modules` reached core; `@nudo:mock`/`env`/`replace` sources were fail-closed `unknown#opaque` under `checkSource`). Memo keys use inject **content** fingerprint (stable across CLI's per-call object allocation). `mode: "analyze"` always wins; `modules` prefers `opts.modules` then `inject.modules`.
  - **L2 class / CJS methods**: explicit `throw` on class static methods and CJS object methods is no longer hard-coded as `throws: never` — NudoThrow/ReferenceError map to throws Abs (same as `callTranspiledExportFull`). `$call` records throw exits before returning `never`. L2 evaluation now seeds `phi` from `checkSource`.
  - **`freeIdentifiers`**: lexical scopes (nested params no longer pollute outer free set); non-computed `ObjectMethod`/`ClassMethod` keys are not free refs.
  - **`callBudgetKey`**: single defensive implementation for non-Abs args (B-run JS function args). `$call` compiled-body path now uses `enterCall`/`exitCall` (same budget as apply). Budget keys use fn object identity (`stableCallId`) instead of `anon#N` (false cycles across same-arity functions). `MAX_TOTAL_CALLS` unified at 20k.
  - **method early-return (correctness)**: `ObjectMethod` / `ClassMethod` / property `FunctionExpression` bodies now go through `transpileFnBodyStmts` (early-return lift) + implicit return — previously `if (c) return X; return Y` silently always returned `Y` (false precision vs native).
  - **collectors**: `setBCallCollector` / `setBAssignCollector` / `setMemberDiagCollector` / `setAbsTruncationCollector` return the previous collector; nested call sites save/restore instead of nulling.
  
  User-visible notes:
  
  - Sources with `@nudo:mock` / `@nudo:env` / `@nudo:replace` get real B evaluation under `nudo check` (CLI already built the inject pack).
  - Class static / CJS object methods with explicit throws now report `entry-may-throw` (L2 no longer misses them).
  - Object/class methods with early-return branches now fold the same values as native JS (differential batch19).
  - `interface-derivation` class-method roots stay fail-closed (no call-chain derivation) — intentional after ast-eval removal.

### Patch Changes

- P1–P3 engineering hardening (review follow-ups) — no product-face breaks
  
  - **@nudojs/parser**: export typed Babel AST narrowers (`ast-guards.ts`); service `analyzer-ast` / lsp `symbols` no longer use `as any` on nodes.
  - **@nudojs/cli**: extract pure decision modules (`check-gate-config`, `check-json-map`, `check-ci-flags`, `export-format`) and cover them with in-process unit tests; per-package coverage floors raised.
  - **@nudojs/service**: host cache-invalidation contract documented (`docs/design/cache-invalidation.md`) + C1–C8 regression tests; LSP targeted eviction now clears path-env and abs-module cache for changed deps.
  - **@nudojs/lsp**: `server.ts` split into watch/commands/navigation/code-actions/ide modules (public API unchanged); path-env clear on dependent eviction.
  - **@nudojs/service**: `interface-derivation` / `analyzer-orchestrate` split into cohesion modules with stable facades.
  - Docs: trust-boundary note in Quick Start, version narrative consistency, env mock-boundary checklist, CheckJson `actions[]` field table.
  - vite-plugin: named `logAnalysisSummary` helper (logging surface unchanged).

## 2.1.0

### Minor Changes

- 69ebbf6: Align product surface with interface-first design: `@nudo:case` is debug / `nudo test` only, and the `T.*` directive grammar is removed.

  - Directive type expressions accept constraint builders (`number()`, `lit()`, `shape()`, `union()`, `array()`, `any()`, …) and concrete literals only. Bare `T.*` parses as unknown; `parseTypeValueExpr` is no longer exported — use `parseCaseArgExpr`.
  - `serializeCaseArg` / `--emit-cases` emit builders (`number()`, `union(…)`) instead of `T.*`.
  - LSP `typeExprToDirective` emits builders (`number()`, `union(…)`, `any()`).
  - CLI `infer` reports call-site facts (`call@L…`) and `debug "name"` witnesses with `Observed:` joins — not `Case "…"` / `Combined:` as the type product. Contracts stay on `*.nudo.js` / `@nudo:refine`.
  - Constraint builders accept concrete nested literals so directive grammar round-trips.

## 2.0.1

### Patch Changes

- 9731238: **BREAKING (behavior)** `@nudojs/service`: handwritten `@nudojs/env` now **wins** over harvest / module-graph modules on overlapping module keys and export names (`mergeHarvestUnderEnv`). This is the documented B8 priority — harvest only fills missing slots — but analysis results on projects that relied on harvest overwriting a handwritten env export will change.

  Migration: remove or update the conflicting handwritten `@nudojs/env` slot if you needed harvest's version; otherwise no code change. Conflicts emit a `nudo:env-harvest-conflict` warning listing overwritten module/export names.

  Also in this service major (additive public surface, riding the required major for the priority change):

  - Public harvest helpers: `mergeHarvestUnderEnv` (optional per-call `onConflict`), `setEnvHarvestConflictCollector` (returns previous; save/restore for nested analysis), `getEnvHarvestConflictCollector`, `clearNodeHarvestCache`, `getNodeHarvestCacheSize`, `isHarvestNodeDisabled`, `HARVEST_NODE_DEFAULT_*`. Negative harvest outcomes (`not-found` / `no-dts` / `failed`) are cached in-process; `NUDO_HARVEST_NODE=off` stays explicit and uncached. `clearNodeHarvestCache()` also drops `not-found` misses so a later `@types/node` install is visible in-process. `nudo:env-harvest-conflict` warnings point at the conflicting import specifier when found (file-level `line 0` otherwise).
  - `@nudojs/env` (minor): `events` / `stream` / `querystring`; high-frequency `util` slots; **Promise APIs only under `fs.promises` / `node:fs/promises`** (callback-style `fs.readFile` etc. no longer pretend to return Promise). Optional Node params (`path.basename` ext, `url.URL` base) keep typed labels (`ext?: string`) but are **not** required slots — `requiredFnArity` skips `?` / `...`.
  - `@nudojs/core` (patch): `formatShape` renders fn rest labels (`...paths`) and optional labels (`options?`) as `...name: T` / `name?: T`. `leqAbs` fn arity uses **required** slots only (`requiredFnArity` skips `...rest` / `name?`): src is assignable to tgt iff `src.required ≤ tgt.required` (TS-like — rest src ⊑ required tgt; required src ⊭ rest tgt when src requires args). Pairwise `paramTypes` contravariance is unchanged.
  - `@nudojs/lsp` (patch): freeze inventory in `public-api.ts` (also exported as `@nudojs/lsp/public-api`); agent slash requests register from `NUDO_AGENT_TOOL_NAMES`; `selectCase` / `getActiveCases` are editor executeCommand + slash-only (not dot-form custom requests).

  Migration for env consumers who need bit-stable hover/format strings: pin `@nudojs/env` `~0.3.0` after the next release, and prefer **leaf-clean** coverage counts (empty `{  }` shapes are not leaf-clean) over raw resolved ratios.

## 2.0.0

### Major Changes

- aea83f6: **BREAKING** (fix-2: close TypeScript DX gaps):

  - **C0.1 contract model:** body-AST required-slot inference removed. `nudo:arg-structure` now means HOF argument not callable / arity mismatch only. Obligations come from explicit `*.nudo.js` / `@nudo:refine` contracts or call-site facts; no evidence → any. Migration: add a sidecar shape contract where you need structure checks.
  - **A1 analysis default:** `package.json#nudo.analysis.mode` shipped default is now `exports` (was `directives`). Files with `export` / sidecar / `@nudo:` directives are analyzed by IDE/build. Escape hatch: `"mode": "directives"` (previous silence) or `"all"` (every target path). Named-path CLI commands still analyze the named file regardless of mode.

  Release notes / policy: `docs/versioning.md`. Scope defaults: `docs/design/cli-semantics.md`.

  Feature highlights (after accepting the defaults above):

  - Core algebra: Map/Set literal tracking + fork join, loop early-return fold, catch param binding, `==`/`!=` fold, logical assignment, HOF relations, class-method sidecar keys (`Class.method` / `Class_method`, local declaration name for `export { Local as Public }`)
  - Interface product: `nudo interface --draft` (code-first contracts), enforcement tiers, CJS/default/class export forms
  - IDE: LSP buffer-aware sidecars, quickfix/code actions, validate cancel + debounce, diagnostics tiers, agent/LSP parity
  - Scale: disk CheckJson cache, analysis session memo, call-site budget, watch invalidation (sidecar/config/env)
  - dts projection quality (tsc-clean HOF/unions), vite-plugin aligned to `analysis.mode`

## 1.0.1

### Patch Changes

- 61b8a6c: Fix soundness issues in Abs evaluation:

  - `parseInt` honors hex/octal/binary prefixes and explicit radix (no forced radix 10)
  - `Array.isArray` returns unknown boolean for any/unknown/sum, and sees through brand
  - `Date.now()` is an unknown number, not a folded wall-clock timestamp
  - strict numeric bounds win over non-strict at equal value (order-independent)
  - `boundsSatisfiable` no longer downgrades strict bounds via redundant ge/le
  - structural `absShapeKey` stops join/dedup collapsing distinct arrays, overloads, brands
  - `denoteGuard` renders NaN/±Infinity correctly
  - `String.split` with non-literal separator returns `arr<string>`, not a 1-tuple

## 1.0.0

### Major Changes

- 0fd253f: **BREAKING**: `@nudojs/cli/evaluator` 子路径已移除。求值器 API 迁至 `@nudojs/service/evaluator`（消除 cli↔service 工作区环）。迁移：`import { … } from "@nudojs/cli/evaluator"` → `import { … } from "@nudojs/service/evaluator"`。

  架构与正确性批次：

  **正确性修复（core）**

  - `slots[key]` 原型链泄漏：`__proto__`/`toString`/`valueOf` 等键命中 Object.prototype 导致引擎崩溃或误报——新增 `getSlot` 守卫并接入 projectBrand / 静态与计算成员访问 / leq / check 五处读取点（eventemitter3 真实包上曾崩溃）
  - `Array.from` 语义修正：与 `Array.of` 混用导致 `Array.from(new Set(arr))` 误报 `Set[]`；现按元素分布（tuple→ 元素 join、string→string[]），未建模可迭代物诚实返回 unknown
  - 模板 `endsWith` 不健全判定修正：误报 false 的分支改为共享的健全 `decideEndsWith`
  - `nudo:assign-mismatch` 精度：分支/循环体内的可变绑定重赋值（特性检测模式）不再误报；无条件标量改型仍报（金标行为保持）
  - `nudo:arg-structure` 精度：`x && x.__esModule && x.default` 守卫后的成员访问不再计为必填 slot

  **结构拆分（无行为变化）**

  - check.ts 2024→748 行：源码级调用图侦察拆至 algebra/scan.ts；AstEnv 类型下沉 ast-env.ts（消 5 处巨石 type-import 环）
  - evaluator.ts 5164→4058 行：内置方法语义迁至 builtins/builtin-methods.ts；analyzer.ts LSP 表面拆至 service/lsp-surface.ts
  - 模板字符串语义归一：refinements/template.ts 七处重复实现改为委托 algebra/template.ts（单一真理源）
  - 容器策略单源：ast-eval 与 B 路径 runtime 共享 containers.ts（>8 元素字面量降级策略一致，B 路径 $concat 修正嵌套近似）
  - 求值器域从 @nudojs/cli 迁至 @nudojs/service/evaluator（消除 cli↔service 工作区环；`@nudojs/cli/evaluator` 子路径移除，改用 `@nudojs/service/evaluator`）
  - 真实包门禁加固：扫描失败/0 文件即红，不再静默 skip；fixture 包显式声明为 core devDependencies

### Minor Changes

- 0f0b7d5: **Feature**: Interface 分层推导 Phase 1（design-refine-derivation.md）

  - 侧车同名自动绑定：`foo.nudo.js` 导出绑定 `foo.js` 本地 named export；手写 > `@generated` > 隐式合并序
  - 约束代数：`lit` / `union` / `fn` / `shift` / `and` / `partial` / `pick` / `omit`
  - Abs→ 契约投影与字面量域隶属（domain-membership）
  - 新诊断：`nudo:interface-drift` / `interface-domain-exceeds` / `interface-conflict` / `interface-cycle` / `interface-load` / `interface-name-clash`
  - CLI：`nudo interface`（别名 `refine`）分层打印；`--emit` / `--fn` / `--all` / `--dry-run` / `--exit-on-diff` / `--callsites`；`nudo check --callsites`
  - 配置：`package.json#nudo.interface.autoBind`（默认 true；node_modules 永不 ambient 加载）
  - LSP：CodeLens interface 默认层 + persist/update；agent 工具 `nudo.interface` / `nudo.interface.emit`（emit 路径限制在项目根内）
  - 新薄壳包 `nudo`（`bin` 委托 `@nudojs/cli`）

### Patch Changes

- a2aac9e: Final review pass on feat/interface Phase 1:

  - **LSP emit bound live**: `handleInterfaceEmit` now passes `agentToolDeps` so `workspaceRoots` reach `assertEmitTargetAllowed` (was dead in production).
  - **Emit fail-closed**: empty `workspaceRoots` rejects; no ancestor-`package.json` authorization fallback; `realpath` blocks symlink escape; refuse writes under `node_modules`.
  - **autoBind kill-switch complete**: threaded through scan `generalizeFromAst` / same-file `eiOpts`; empty `fromFile` no longer ambient-binds `.nudo.js`.
  - **Conflict skip**: conflicted params no longer also emit call-site `constraint-violated`; detect eq/eq and eq/bound unsat.
  - **Return contracts**: string length bounds (`string().min/max`) enforced via domain membership.
  - **Perf/stability**: file-local `effectiveInterface` memo in check; `take*Since` on memo hit/miss (no LSP diag theft); `shift` rejects non-finite offsets; `@generated` marker requires adjacent comment block; add-mode empty targets no longer rewrite trailing whitespace; emit tmp name randomized.

- de47d84: Review fixes on feat/interface Phase 1:

  - **autoBind kill-switch**: analyzer's cross-file `nudo:interface-domain-exceeds` path now reads `package.json#nudo.interface.autoBind` (was silently ambient-loading sidecars when `autoBind: false`).
  - **`nudo check --callsites`**: inject usage-site call records so CI gate can surface `nudo:interface-domain-exceeds` (previously only reachable via analyze/interface paths).
  - **Sidecar auto-bind coverage**: `localNamedExports` accepts local `export { x }` / `export { local as exported }` list form (was declaration-only; silent miss for common style).
  - **Directory targets**: `isNudoTargetPath` excludes `*.nudo.js` / `*.nudo.ts` so check/infer/doctor no longer treat contract modules as source.
  - **VS Code client**: documentSelector includes TypeScript; file watcher covers `**/*.{js,mjs,ts}` (includes `.nudo.ts` sidecars).
  - **LSP emit**: failed `interfaceEmit` no longer claims "sidecar written" and skips the invalidation path.
  - **UX**: first `--emit` with empty default targets prints a `--fn`/`--all` tip; `--fn`/`--all` without `--emit` warn; CodeLens titles use "interface" not "refine"; domain-exceeds message is English (matches other diagnostics).

- 78f6752: Fix hover, case switching, and NaN folding in Zed-style clients.

  - `const n = double(21)` reports the init Abs (`42`) instead of the statement's `unknown` (record the declarator id in `evalVarDecl`).
  - `const s = double("a")` is `NaN` (JS `"a" * 2`), not `unknown` — concrete string/boolean lits coerce under ToNumber; `formatAbs` prints `NaN`/`Infinity` instead of `null`.
  - Relational compare folds mixed concrete lits (`"a" > 3` → false), so `if (x > 3)` does not join both branches for NaN inputs.
  - `joinValues` uses `Object.is` so `join(NaN, NaN)` stays `NaN` (`NaN === NaN` is false).
  - `workspace/executeCommand` accepts positional `nudo.selectCase` args from CodeLens (`[uri, fn, index, name]`).
  - Hover inside `@nudo:case` functions goes through TypeValue + `activeCases` instead of call-site B-path nodes.
  - Param inlay no longer invents `where x > 3` from `if (x > 3) return x` — only explicit `@nudo:refine` contracts show as preconditions.
  - Return inlay is a path summary with source param names: `x + 1`, `x | x * 2` (not the refined `number where x>3 | string | …` dump).
  - Number range narrowing uses exclusive bounds (`> 3`, not integer-style `>= 4`).
  - Concrete `if` tests no longer narrow the tested value into a range (`44 > 3` keeps `x` as `44`).
  - True branch of `x > k` on unknown refines to `number>… | string` (JS ToNumber space).
  - `flattenSum` keys prim members by term/pred so `number=A1>3` and `number=A1*2` stay distinct paths.

## 0.4.0

### Minor Changes

- 1d6bb01: 修复抽象执行器的多处精度与门禁缺陷（dogfooding 回归全绿）：

  - 结构门禁：`@nudo:refine` 在 `export function`/`export const`/`export default`/`async` 声明上被静默丢弃（refine.ts 的声明正则只匹配裸 `function`）——现在导出函数上的参数 refine 真实生效，`string()` 原语约束能拦截 `first(42)` 这类调用（退出码 1）
  - 转译执行（exec/transpile.ts 等）：解构形参绑定、`+=` 等复合赋值、`Math.*`/`Number.isNaN` 命名空间调用、正则字面量 `.exec` 捕获组、可选链真值判断、`i++`、成员/索引写回、三元表达式、`new Array().fill`、字符串下标/长度——此前均丢失精确值（case 求值为 unknown），现在 `@nudo:case ... => expected` 在这些体上可精确断言（含 OSA 编辑距离 DP 矩阵、semver 比较链）
  - 早返回折叠：`if (c) return X;` 语句级 `$fork` 的返回值被静默丢弃导致整函数回退到最后一条 return——改为位置感知提升（后续语句整体进 else 分支），`join` 语义与 JS 控制流一致
  - bridge：`null` 字面量可投影为 `T.literal(null)`，`=> null` 期望成立

### Patch Changes

- 1d233a7: Fix hover and CodeLens case switching in Zed-style clients, and fold JS ToNumber for `- * / %`.

  - `const n = double(21)` now reports the init Abs (`42`) instead of the statement's `unknown` (record the declarator id in `evalVarDecl`).
  - `const s = double("a")` is `NaN` (JS `"a" * 2`), not `unknown` — concrete string/boolean lits coerce under ToNumber; `formatAbs` prints `NaN`/`Infinity` instead of `null`.
  - `workspace/executeCommand` accepts positional `nudo.selectCase` args from CodeLens (`[uri, fn, index, name]`), not only the agent object form.
  - Hover inside `@nudo:case` functions goes through TypeValue + `activeCases` instead of call-site B-path nodes, so selecting a case actually changes the shown types.

## 0.3.1

### Patch Changes

- 21427eb: Fix directive-case args lost in early-return branches: fold `if (c) return X; …tail` into `return $fork` in B-path transpile, and join partial-return fall-through in AST `evalBlock`. `@nudo:case "A" (92)` on a graded if now yields `"A"`; `nudo test` expected cases pass; doctor-emitted `call@` solidifies correctly.
- df1726c: Make `@nudo:env` actually affect inference: declaration-only fnSigs (readFileSync) now become relationFns instead of unknown-on-call, B-path `$invoke` implements string methods and filters union members, and `collectAbsCallRecords` merges env modules so call@ cases no longer overwrite correct B-path results.
- bee69d4: Publish built dist instead of TypeScript source: packages now ship compiled ESM + .d.ts, CLI bin gets a shebang, `nudo --version` reads the real package version, and `nudo check` accepts multiple paths.
- 8d85d99: Fix refine template gate for array()/string() and stop body method calls from inventing object shapes: typeof preds are checked at call sites, refine contracts take priority over structural inference, method names (`p.some`/`p.replace`) are no longer required data fields, array() constraints produce arr entry Abs, and `{...base}` call-site args resolve file-level bindings.

## 0.3.0

### Minor Changes

- 5786fa5: Promote the B-path (transpile + in-process Abs runtime) to the primary evaluation path for capable sources.

  - Module graph now supports relative imports, bare-package harvest, default/namespace imports, re-exports, `export *`, require, cycle/depth/missing guards, and env modules (`path` / `node:path` etc.).
  - Diagnostics, `@nudo:env` / mock injection, `call@` / `entry@` provenance, method-missing, unknown-recv, generators, classes, async/await, optional chaining, and destructuring run through B.
  - When B hosts a file, `evaluateProgram` is skipped so TypeValue no longer double-reports.
  - CLI `check` / `types` / `test` accept directories; check uses an Abs-only gate.
  - LSP hover / `getTypeAtPosition` on capable files read the Abs node table; `*.nudo.js` edits evict L0 and recheck open parents.
  - Public core surface now re-exports the algebra API (`Abs`, check, generalize, exec, bridge, `parseSource`, `stripTypes`).

- 5786fa5: Speed up repeated analysis with layered memos and tighter cache contracts.

  - Shared parse/AST LRU, `generalizeFromAst` L0–L3 (instantiate, α-equivalence, dep fingerprint + LRU), Abs module cache, and session-wide memos with an incremental after-edit path.
  - Host cache-eviction contract, AST/function-fingerprint memory caps, conservative call-scan depth cap, and fail-open truncated dependency fingerprints.
  - Fix session-memo staleness and identity holes so after-edit results stay correct.

## 0.2.0

### Minor Changes

- 6c38283: docs and ci
- 9f7f819: fix pkg info
- c175f71: version

## 0.1.0

### Minor Changes

- Conceptual design and basic implementation.

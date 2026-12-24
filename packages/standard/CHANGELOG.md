# @nudojs/standard

## 0.3.0

### Minor Changes

- cb54398: Custom contract brands can resolve through a consumer-supplied predicate registry on validator projections.
  
  - `GuardOptions` / `SchemaOptions` / `StandardOptions` gained `brandRegistry?: string` (a non-empty module specifier; an empty/whitespace specifier throws `TypeError`). The shared projection analysis accepts non-standard `brand(name, ...)` names when a registry is configured; otherwise they stay unsupported as before.
  - Generated guard/schema/standard modules render `__isRegistryBrand(v, name)` and emit `import * as __nudoBrands from "<specifier>";` once, only when a non-standard brand is rendered (`guard` and `standard` stay zero-import otherwise). The runtime helper calls `__nudoBrands[name](v) === true` and fails closed on a missing export, a non-function, or a throwing predicate. Contract files still carry brand names only (no serialized JS); package contracts cannot self-register; API hashes are unchanged.
  - CLI `nudo export --brand-registry <specifier>` forwards the registry for `guard` / `schema` / `standard`, echoes `brandRegistry` in `--json`, and rejects `dts` or empty specifiers as usage errors.
  - Shared support exports: `PROJECTION_BRAND_REGISTRY_IMPORT`, `PROJECTION_REGISTRY_BRAND_HELPER`, `projectionBrandRegistryImport`, `ProjectionSupportOptions`.
- cb54398: Check-only relational obligations (`rel(op, name)`) now fail closed on validator projections instead of validating only the number domain.
  
  - `DtsContractFace` and `EntrySemantics` gained an optional `relational: readonly string[]` listing the contract's `rel` slots as `slot: display` (params, return, overload arms in declaration order); `resolveDtsContractFace` fills it from the effective contract and `resolveEntrySemantics` propagates it.
  - The shared projection analysis (`analyzeProjectionEntry`) rejects entries carrying `relational` with an `unsupported` issue at path `entry`, so guard/schema/standard emit their fail-closed stubs and report `guard-unsupported` / `schema-unsupported` / `standard-unsupported` (`relational contract obligation(s) <slot: rel(...)> are check-only and cannot be validated at runtime`).
  - `nudo export --format guard|schema|standard` exits `1` without writing an artifact for such entries; `--format dts` is unchanged (`number` domain plus the `Contract:` JSDoc comment).
  - `nudo check` enforcement is unchanged.

### Patch Changes

- 4cce787: - Core: add `record(key, value)` contract builder and the shape-field-only `.readonly()` modifier. `record` lowers primitive `string()`/`number()` keys to `obj.index` and finite string/number literal unions to ordinary shapes; invalid keys, key collisions, optional index values, readonly outside shape fields, and conflicting conjunctions fail closed. `shape()` preserves field `readonly`, `andC` merges shape + record (same key prim / conjoined values), and literal call-site, case-witness, and postcondition checks enforce index values while keeping `readonly` check-only metadata.
  - Service/parser: expose `record` and `.readonly()` through sidecar/DSL injection, parser case-arg grammar and previews; round-trip `index`/`readonly` through the contract-surface codec (`IFACE_TABLE_VERSION` 7); emit `readonly` fields and index signatures in dts, splitting optional-slot + index objects into a valid intersection to avoid TS2411.
  - Guard/schema/standard: add shared conformance fixtures covering `record`/index + `readonly` through contract lowering without changing runtime key-domain support (primitive string/number only).
- af9af8e: - Core: add `tuple()`, `brand()`, and `eff()` contract builders plus additive `NudoConstraint` slots; lower them to the existing Abs tuple/brand/eff shapes, enforce them through sidecar/entry-Abs and literal call-site checks, support reverse projection, and keep predicate-channel handling sound for fixed tuples while failing closed for rest/holes/brand/eff.
  - Service/guard/schema/standard: share tuple-hole normalization, fix dts tuple-hole and tuple-rest rendering, round-trip the new contract slots in the contract-surface codec (`IFACE_TABLE_VERSION` 6), and add cross-face conformance fixtures.
- 83d5b57: - Guard/schema/standard: share support for standard runtime brands (`Date`, `RegExp`, `Map`/`Set`/`WeakMap`/`WeakSet`, `ArrayBuffer`/`SharedArrayBuffer`/`DataView`, typed arrays, `Error` family, `Promise`, `URL`/`URLSearchParams`, `TextEncoder`/`TextDecoder`) using a safe `globalThis` `instanceof` check; user/local classes, generic brand names, constructor-form brands, and unknown brands remain explicit unsupported diagnostics with fail-closed stubs.
  - Service: dts top-level function declarations now emit one overload declaration per arm in declaration order when the authoritative Abs carries `overloads`; named/default/alias/`export =`/class-member forms emit a single export statement, JSDoc is emitted once, and no-overload output stays byte-identical.
- f7a7cb3: - Guard/schema/standard: support object index signatures when the index key is a primitive `string`/`number` shape, validating every own enumerable string key value (declared slots included; `fromWrite` does not weaken validation); support `fn` shapes as callable containers and `eff` shapes as Promise/generator containers (shared `__isGenerator` helper added to `PROJECTION_BRAND_HELPER`; inner element types are not validated). Unsupported index key shapes and effect kinds remain explicit fail-closed diagnostics across all three faces.
  - Service: `normalizeProjectionAbs` now normalizes slots and index key/value on index-bearing objects while array-view objects remain unsupported.
- c2fe92a: - Guard/schema/standard: support `restArgs` entry signatures. Rest argument containers are validated as arrays with per-element validation when the rest element domain is supported; unknown/non-declared `any` rest elements and malformed rest bindings (non-array binding, non-final rest, optional rest) remain explicit fail-closed diagnostics across all three faces, while `hof` signatures stay unsupported. Conformance and runtime fixtures cover `restArgs`, declared-`any` rest elements, and optional-plus-rest parameter tuples.
  - Service: the shared semantic resolution continues to represent rest-argument entries as a collected-array rest container (`EntrySemantics` rest param Abs) consumed by the shared projection support analysis without forking per-renderer decisions.
- 3673965: Support tuple holes in the guard, zod schema, and Standard Schema projections instead of treating them as unsupported. A hole at fixed tuple index `i` requires an absent own index (`!(i in v)`); a present value or explicit `undefined` at that index fails. Hole indices are normalized to the fixed tuple prefix, and non-hole elements plus rest elements keep their existing validation.
- Updated dependencies [097105e]
- Updated dependencies [4b10f08]
- Updated dependencies [9423059]
- Updated dependencies [134bdc3]
- Updated dependencies [2c38ea6]
- Updated dependencies [6273db8]
- Updated dependencies [1226cfb]
- Updated dependencies [ebba810]
- Updated dependencies [13ddf48]
- Updated dependencies [9f49dd3]
- Updated dependencies [dd9681b]
- Updated dependencies [8de1a9d]
- Updated dependencies [5cf5b80]
- Updated dependencies [93261e0]
- Updated dependencies [6a9acc8]
- Updated dependencies [50d7471]
- Updated dependencies [5ae0c62]
- Updated dependencies [9d737d9]
- Updated dependencies [6ec1c94]
- Updated dependencies [caf0868]
- Updated dependencies [4cce787]
- Updated dependencies [af9af8e]
- Updated dependencies [77c22c5]
- Updated dependencies [58cbdde]
- Updated dependencies [f6aeb62]
- Updated dependencies [1b7fb76]
- Updated dependencies [c2fe92a]
- Updated dependencies [a8e5c45]
- Updated dependencies [f7a7cb3]
- Updated dependencies [0801793]
- Updated dependencies [aaaa570]
- Updated dependencies [cb54398]
- Updated dependencies [c2fe92a]
- Updated dependencies [b329a21]
- Updated dependencies [e26e9ca]
- Updated dependencies [420d3f5]
- Updated dependencies [d724726]
- Updated dependencies [724f03e]
- Updated dependencies [ed11c1f]
- Updated dependencies [7c0340d]
- Updated dependencies [1a113c3]
- Updated dependencies [2d1651f]
- Updated dependencies [b4ce9d2]
- Updated dependencies [0bb7673]
- Updated dependencies [9baa7a1]
- Updated dependencies [24e089e]
- Updated dependencies [cb54398]
- Updated dependencies [097105e]
- Updated dependencies [cb54398]
- Updated dependencies [6f27146]
- Updated dependencies [cb54398]
- Updated dependencies [452b288]
- Updated dependencies [2a09446]
- Updated dependencies [51d2777]
- Updated dependencies [9376b28]
- Updated dependencies [2d17108]
- Updated dependencies [cb54398]
- Updated dependencies [237b573]
- Updated dependencies [83d5b57]
- Updated dependencies [dd9681b]
- Updated dependencies [83d5b57]
- Updated dependencies [f7a7cb3]
- Updated dependencies [c2fe92a]
- Updated dependencies [3673965]
  - @nudojs/core@1.24.0
  - @nudojs/service@1.16.0
  - @nudojs/guard@0.3.0

## 0.2.1

### Patch Changes

- Updated dependencies [31f3f03]
  - @nudojs/service@1.15.1
  - @nudojs/guard@0.2.1

## 0.2.0

### Minor Changes

- 30ea366: 在共享语义决策层上重建生态投影面，并把独立迁移工具从核心 CLI 拆出。
  
  - **共享语义层**：contract / entry-evidence / widen / tuple / optional 决策收口到 core/service 的共享语义模块；`@nudojs/service/emit` 导出 `resolveEntrySemantics`、`resolveEntrySemanticsForContract`、`resolveEntryAbs`、`resolveEntryEvidence`、`widenForSite` 及相关语义类型，`nudo check`、`nudo export --format dts` 与三个运行时校验器投影消费同一套决策。`@nudojs/core` 与 `@nudojs/parser` 新增 `StripOptions` 类型导出。`@nudojs/service/emit` 旧的校验器生成器（`absToSchemaSource`、`absToStandardSchemaFunction`、`generateGuardFunctionFromAbs` 及 `projection-policy` 导出）移除。
  - **校验器投影包**：新增独立 0.x 包 `@nudojs/guard`（`projectGuard`）、`@nudojs/schema`（`projectSchema`，zod 方言）与 `@nudojs/standard`（`projectStandard`），由 `nudo export --format guard|schema|standard` 消费。投影格式支持 `--include-return on|off`（`schema` 支持 `--dialect zod`），CLI 对投影诊断 fail-closed；`--out` 写出 `<stem>.nudo.guard.js` / `<stem>.nudo.schema.js` / `<stem>.nudo.standard.js`。`nudo export --format all` 不再提供（每次调用只跑一个格式）。
  - **独立迁移工具**：新增 `@nudojs/migrate`，提供 `nudo-migrate plan|apply|verify` CLI；`nudojs` 移除旧的 `nudo migrate` 动词（原 status/strip/verify/retire 实现退役）。默认 `nudo export --format dts` 与既有声明权威/有效性闸门口径不变。
  
  兼容性：运行时校验器改由独立 `@nudojs/guard` / `@nudojs/schema` / `@nudojs/standard` 包提供，`@nudojs/service/emit` 不再导出旧生成器；生成文件后缀从 `.nudo.guard.ts` / `.nudo.schema.zod.ts` / 每函数 `.nudo.standard.ts` 改为 `.nudo.guard.js` / `.nudo.schema.js` / 每源文件 `.nudo.standard.js`，请更新 import 与产物 glob；不再支持 `--format all`，每个格式单独调用 `nudo export`。TypeScript 迁出流程从 `nudo migrate status|strip|verify|retire` 改为独立 `nudo-migrate plan|apply|verify`（adoption 本身不要求迁移）。投影诊断按 fail-closed 处理：不支持的条目退出码 `1` 且不打印/不写产物（不需要返回值校验时可用 `--include-return off`）。

### Patch Changes

- Updated dependencies [30ea366]
  - @nudojs/core@1.23.0
  - @nudojs/service@1.15.0
  - @nudojs/guard@0.2.0

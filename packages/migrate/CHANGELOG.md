# @nudojs/migrate

## 0.3.0

### Minor Changes

- 77c22c5: `nudo-migrate --contracts`: advisory contract draft/publish workflow integration.
  
  - `plan` and `apply` accept `--contracts` and attach a `contracts` workflow (JSON envelope + human report): per-target `sidecar` / `draft` / `subpath` plus `draft` / `lint` / `emit` / `coverage` / `apiHash` commands, `.d.ts` preflight steps (`nudo contract --from-dts <file.d.ts> --write`) for sibling/output declarations, suggested `package.json#nudo.contracts` entries, and publish commands/notes.
  - `apply --write --contracts` generates reviewable `*.nudo.draft.js` sidecars via the shared service draft API (never promoted to ambient `*.nudo.js` contracts, hand-edited drafts untouched).
  - `migrate` never edits `package.json`; workflows remain valid for `apply <plan.json>` via `plan.options.contracts`.
  - New exported helpers/types: `buildContractWorkflow`, `draftMigrationContracts`, `shellArg`, `MigrateContract*` types.

### Patch Changes

- f7a7cb3: - `nudo-migrate plan/apply` now rewrites `.tsx` sources to `.jsx` targets when the project has a supported toolchain (Babel, Vite/esbuild, tsup, or SWC), preserving JSX while stripping TypeScript syntax. Relative specifiers rewrite `.tsx` → `.jsx` (and extensionless imports resolving to `.tsx` append `.jsx`); existing `.jsx` inputs are skipped unchanged so mixed `.tsx`+`.jsx` projects migrate together. Without a supported toolchain, `.tsx`/`.jsx` are still rejected with `migrate:unsupported-jsx` and zero writes.
  - The product gate parses `.jsx` output targets with Babel's `jsx` plugin while still rejecting residual TypeScript/decorator/accessor syntax and preserving `@nudo:` directive counts and module-format checks. `migrate verify` diagnostics now describe toolchain-aware `.tsx`/`.jsx` admission instead of Babel-only.
- b329a21: `near-strict` gate profile and near-strict `nudo init` baseline (P4.1).
  
  - New `--profile near-strict` / `package.json#nudo.check.profile: "near-strict"`: L1 contract violations stay `error`; L2 `nudo:entry-may-throw` stays `error` for entries with an explicit contract (sidecar `fn(...)`, generated sidecar, `@nudo:contract`, or `@nudo:throws`) and is demoted to `warning` for unconstrained entries; `nudo:module-throw` stays `error`. `adoption` remains the explicit all-entries warning profile and `strict` remains the CLI default.
  - `nudo init` now writes `"nudo": { "check": { "profile": "near-strict" } }` instead of the adoption baseline; existing valid configs (including `adoption`) are still preserved untouched.
  - Profile typo warnings list `adoption | near-strict | strict`.
  - Docs (`cli-reference`, `check`, `cli`, `config`, `quick-start`, `troubleshooting`, `migrating-js`, `export-ecosystem`, `cli-semantics`) updated in EN and zh-Hans.
- 83d5b57: - Service: add project toolchain discovery and synchronous transforms for Vite/esbuild, tsup/esbuild and SWC when no Babel config exists; share the prepared AST/dependency/cache pipeline, admit `.tsx`/`.jsx` targets and extensionless `.tsx` resolution, and fail closed on missing SDKs or transform errors. `tsup.config.*` / `tsup` package dependency signals map to the esbuild toolchain, with the project-local esbuild SDK resolved through a direct `esbuild` package, the `vite` package location, or the `tsup` package location (never global/NODE_PATH). Babel remains highest priority.
  - CLI: `nudo init` detects React/JSX signals and the detected project toolchain, prints a print-only React/TSX host-model recipe, and supports `--react` to force the recipe. It still only writes `package.json#nudo` and never auto-generates Babel configs or host-model files.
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
  - @nudojs/core@1.24.0
  - @nudojs/service@1.16.0
  - @nudojs/parser@1.6.1

## 0.2.1

### Patch Changes

- Updated dependencies [31f3f03]
  - @nudojs/service@1.15.1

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
  - @nudojs/parser@1.6.0

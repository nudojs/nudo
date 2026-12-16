---
description: 各包当前版本发布说明 —— 由 changesets CHANGELOG 自动生成；破坏性变更含迁移说明。
slug: /releases
---

# 发布记录

> 由 `pnpm run docs:gen` 从 `packages/*/CHANGELOG.md` 生成 —— 请勿手改。破坏性条目带 `**BREAKING**` 与一行迁移说明。

本页只保留各包**当前版本**说明。完整历史见 [完整发布历史](./releases-history.md)。

| 包 | 当前版本 |
|----|----------|
| `@nudojs/core` | 1.23.0 |
| `@nudojs/service` | 1.15.0 |
| `nudojs (CLI)` | 1.10.0 |
| `@nudojs/parser` | 1.6.0 |
| `@nudojs/lsp` | 1.11.2 |
| `@nudojs/guard` | 0.2.0 |
| `@nudojs/schema` | 0.2.0 |
| `@nudojs/standard` | 0.2.0 |
| `@nudojs/migrate` | 0.2.0 |
| `@nudojs/env` | 0.5.18 |
| `@nudojs/harvester` | 0.6.10 |
| `vite-plugin-nudo` | 0.7.11 |
| `nudo-vscode` | 0.3.66 |

**按包跳转:** [`@nudojs/core`](#pkg-core) · [`@nudojs/service`](#pkg-service) · [`nudojs (CLI)`](#pkg-nudojs) · [`@nudojs/parser`](#pkg-parser) · [`@nudojs/lsp`](#pkg-lsp) · [`@nudojs/guard`](#pkg-guard) · [`@nudojs/schema`](#pkg-schema) · [`@nudojs/standard`](#pkg-standard) · [`@nudojs/migrate`](#pkg-migrate) · [`@nudojs/env`](#pkg-env) · [`@nudojs/harvester`](#pkg-harvester) · [`vite-plugin-nudo`](#pkg-vite-plugin) · [`nudo-vscode`](#pkg-vscode)

## @nudojs/core 1.23.0 {#pkg-core}

## 1.23.0

### Minor Changes

- 30ea366: 在共享语义决策层上重建生态投影面，并把独立迁移工具从核心 CLI 拆出。
  
  - **共享语义层**：contract / entry-evidence / widen / tuple / optional 决策收口到 core/service 的共享语义模块；`@nudojs/service/emit` 导出 `resolveEntrySemantics`、`resolveEntrySemanticsForContract`、`resolveEntryAbs`、`resolveEntryEvidence`、`widenForSite` 及相关语义类型，`nudo check`、`nudo export --format dts` 与三个运行时校验器投影消费同一套决策。`@nudojs/core` 与 `@nudojs/parser` 新增 `StripOptions` 类型导出。`@nudojs/service/emit` 旧的校验器生成器（`absToSchemaSource`、`absToStandardSchemaFunction`、`generateGuardFunctionFromAbs` 及 `projection-policy` 导出）移除。
  - **校验器投影包**：新增独立 0.x 包 `@nudojs/guard`（`projectGuard`）、`@nudojs/schema`（`projectSchema`，zod 方言）与 `@nudojs/standard`（`projectStandard`），由 `nudo export --format guard|schema|standard` 消费。投影格式支持 `--include-return on|off`（`schema` 支持 `--dialect zod`），CLI 对投影诊断 fail-closed；`--out` 写出 `<stem>.nudo.guard.js` / `<stem>.nudo.schema.js` / `<stem>.nudo.standard.js`。`nudo export --format all` 不再提供（每次调用只跑一个格式）。
  - **独立迁移工具**：新增 `@nudojs/migrate`，提供 `nudo-migrate plan|apply|verify` CLI；`nudojs` 移除旧的 `nudo migrate` 动词（原 status/strip/verify/retire 实现退役）。默认 `nudo export --format dts` 与既有声明权威/有效性闸门口径不变。
  
  兼容性：运行时校验器改由独立 `@nudojs/guard` / `@nudojs/schema` / `@nudojs/standard` 包提供，`@nudojs/service/emit` 不再导出旧生成器；生成文件后缀从 `.nudo.guard.ts` / `.nudo.schema.zod.ts` / 每函数 `.nudo.standard.ts` 改为 `.nudo.guard.js` / `.nudo.schema.js` / 每源文件 `.nudo.standard.js`，请更新 import 与产物 glob；不再支持 `--format all`，每个格式单独调用 `nudo export`。TypeScript 迁出流程从 `nudo migrate status|strip|verify|retire` 改为独立 `nudo-migrate plan|apply|verify`（adoption 本身不要求迁移）。投影诊断按 fail-closed 处理：不支持的条目退出码 `1` 且不打印/不写产物（不需要返回值校验时可用 `--include-return off`）。

更早版本（69）→ [完整发布历史](./releases-history.md#pkg-core)

## @nudojs/service 1.15.0 {#pkg-service}

## 1.15.0

### Minor Changes

- 30ea366: 在共享语义决策层上重建生态投影面，并把独立迁移工具从核心 CLI 拆出。
  
  - **共享语义层**：contract / entry-evidence / widen / tuple / optional 决策收口到 core/service 的共享语义模块；`@nudojs/service/emit` 导出 `resolveEntrySemantics`、`resolveEntrySemanticsForContract`、`resolveEntryAbs`、`resolveEntryEvidence`、`widenForSite` 及相关语义类型，`nudo check`、`nudo export --format dts` 与三个运行时校验器投影消费同一套决策。`@nudojs/core` 与 `@nudojs/parser` 新增 `StripOptions` 类型导出。`@nudojs/service/emit` 旧的校验器生成器（`absToSchemaSource`、`absToStandardSchemaFunction`、`generateGuardFunctionFromAbs` 及 `projection-policy` 导出）移除。
  - **校验器投影包**：新增独立 0.x 包 `@nudojs/guard`（`projectGuard`）、`@nudojs/schema`（`projectSchema`，zod 方言）与 `@nudojs/standard`（`projectStandard`），由 `nudo export --format guard|schema|standard` 消费。投影格式支持 `--include-return on|off`（`schema` 支持 `--dialect zod`），CLI 对投影诊断 fail-closed；`--out` 写出 `<stem>.nudo.guard.js` / `<stem>.nudo.schema.js` / `<stem>.nudo.standard.js`。`nudo export --format all` 不再提供（每次调用只跑一个格式）。
  - **独立迁移工具**：新增 `@nudojs/migrate`，提供 `nudo-migrate plan|apply|verify` CLI；`nudojs` 移除旧的 `nudo migrate` 动词（原 status/strip/verify/retire 实现退役）。默认 `nudo export --format dts` 与既有声明权威/有效性闸门口径不变。
  
  兼容性：运行时校验器改由独立 `@nudojs/guard` / `@nudojs/schema` / `@nudojs/standard` 包提供，`@nudojs/service/emit` 不再导出旧生成器；生成文件后缀从 `.nudo.guard.ts` / `.nudo.schema.zod.ts` / 每函数 `.nudo.standard.ts` 改为 `.nudo.guard.js` / `.nudo.schema.js` / 每源文件 `.nudo.standard.js`，请更新 import 与产物 glob；不再支持 `--format all`，每个格式单独调用 `nudo export`。TypeScript 迁出流程从 `nudo migrate status|strip|verify|retire` 改为独立 `nudo-migrate plan|apply|verify`（adoption 本身不要求迁移）。投影诊断按 fail-closed 处理：不支持的条目退出码 `1` 且不打印/不写产物（不需要返回值校验时可用 `--include-return off`）。

### Patch Changes

- Updated dependencies [30ea366]
  - @nudojs/core@1.23.0
  - @nudojs/parser@1.6.0
  - @nudojs/env@0.5.18
  - @nudojs/harvester@0.6.10

更早版本（71）→ [完整发布历史](./releases-history.md#pkg-service)

## nudojs (CLI) 1.10.0 {#pkg-nudojs}

## 1.10.0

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
  - @nudojs/guard@0.2.0
  - @nudojs/schema@0.2.0
  - @nudojs/standard@0.2.0
  - @nudojs/env@0.5.18
  - @nudojs/harvester@0.6.10

更早版本（68）→ [完整发布历史](./releases-history.md#pkg-nudojs)

## @nudojs/parser 1.6.0 {#pkg-parser}

## 1.6.0

### Minor Changes

- 30ea366: 在共享语义决策层上重建生态投影面，并把独立迁移工具从核心 CLI 拆出。
  
  - **共享语义层**：contract / entry-evidence / widen / tuple / optional 决策收口到 core/service 的共享语义模块；`@nudojs/service/emit` 导出 `resolveEntrySemantics`、`resolveEntrySemanticsForContract`、`resolveEntryAbs`、`resolveEntryEvidence`、`widenForSite` 及相关语义类型，`nudo check`、`nudo export --format dts` 与三个运行时校验器投影消费同一套决策。`@nudojs/core` 与 `@nudojs/parser` 新增 `StripOptions` 类型导出。`@nudojs/service/emit` 旧的校验器生成器（`absToSchemaSource`、`absToStandardSchemaFunction`、`generateGuardFunctionFromAbs` 及 `projection-policy` 导出）移除。
  - **校验器投影包**：新增独立 0.x 包 `@nudojs/guard`（`projectGuard`）、`@nudojs/schema`（`projectSchema`，zod 方言）与 `@nudojs/standard`（`projectStandard`），由 `nudo export --format guard|schema|standard` 消费。投影格式支持 `--include-return on|off`（`schema` 支持 `--dialect zod`），CLI 对投影诊断 fail-closed；`--out` 写出 `<stem>.nudo.guard.js` / `<stem>.nudo.schema.js` / `<stem>.nudo.standard.js`。`nudo export --format all` 不再提供（每次调用只跑一个格式）。
  - **独立迁移工具**：新增 `@nudojs/migrate`，提供 `nudo-migrate plan|apply|verify` CLI；`nudojs` 移除旧的 `nudo migrate` 动词（原 status/strip/verify/retire 实现退役）。默认 `nudo export --format dts` 与既有声明权威/有效性闸门口径不变。
  
  兼容性：运行时校验器改由独立 `@nudojs/guard` / `@nudojs/schema` / `@nudojs/standard` 包提供，`@nudojs/service/emit` 不再导出旧生成器；生成文件后缀从 `.nudo.guard.ts` / `.nudo.schema.zod.ts` / 每函数 `.nudo.standard.ts` 改为 `.nudo.guard.js` / `.nudo.schema.js` / 每源文件 `.nudo.standard.js`，请更新 import 与产物 glob；不再支持 `--format all`，每个格式单独调用 `nudo export`。TypeScript 迁出流程从 `nudo migrate status|strip|verify|retire` 改为独立 `nudo-migrate plan|apply|verify`（adoption 本身不要求迁移）。投影诊断按 fail-closed 处理：不支持的条目退出码 `1` 且不打印/不写产物（不需要返回值校验时可用 `--include-return off`）。

### Patch Changes

- Updated dependencies [30ea366]
  - @nudojs/core@1.23.0

更早版本（68）→ [完整发布历史](./releases-history.md#pkg-parser)

## @nudojs/lsp 1.11.2 {#pkg-lsp}

## 1.11.2

### Patch Changes

- Updated dependencies [30ea366]
  - @nudojs/core@1.23.0
  - @nudojs/service@1.15.0
  - @nudojs/parser@1.6.0

更早版本（72）→ [完整发布历史](./releases-history.md#pkg-lsp)

## @nudojs/guard 0.2.0 {#pkg-guard}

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

## @nudojs/schema 0.2.0 {#pkg-schema}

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

## @nudojs/standard 0.2.0 {#pkg-standard}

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

## @nudojs/migrate 0.2.0 {#pkg-migrate}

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

## @nudojs/env 0.5.18 {#pkg-env}

## 0.5.18

### Patch Changes

- Updated dependencies [30ea366]
  - @nudojs/core@1.23.0

更早版本（68）→ [完整发布历史](./releases-history.md#pkg-env)

## @nudojs/harvester 0.6.10 {#pkg-harvester}

## 0.6.10

### Patch Changes

- Updated dependencies [30ea366]
  - @nudojs/core@1.23.0
  - @nudojs/parser@1.6.0
  - @nudojs/env@0.5.18

更早版本（68）→ [完整发布历史](./releases-history.md#pkg-harvester)

## vite-plugin-nudo 0.7.11 {#pkg-vite-plugin}

## 0.7.11

### Patch Changes

- Updated dependencies [30ea366]
  - @nudojs/core@1.23.0
  - @nudojs/service@1.15.0

更早版本（71）→ [完整发布历史](./releases-history.md#pkg-vite-plugin)

## nudo-vscode 0.3.7 {#pkg-vscode}

## Unreleased

- Settings wiring is real now: `nudo.analysis.mode` is forwarded to the language server as `initializationOptions` and re-pushed on `workspace/didChangeConfiguration` (only for `nudo.*` changes). Priority: an explicit project `package.json#nudo.analysis.mode` always wins; the VS Code setting only provides the default when the project does not set it (also stated in the setting description). `nudo.coexistence.suggestMuteTsValidation` is consumed extension-side: when false, `Nudo: Apply coexistence settings` no longer offers the tsserver mute suggestion — only the guide link.
- Case highlight decorations now parse via `@nudojs/parser` (`parse` + `extractDirectivesQuiet`, the same `@nudo:case` grammar as the server) instead of a parallel regex implementation in the extension; pure span computation lives in `src/case-decorations.ts` (unit-tested), the extension only maps spans to `vscode.Range`.
- Bundle fix: `tsup` auto-externalized `dependencies`, so `out/extension.js` shipped unresolvable `require("vscode-languageclient/node")` (and would have for the new `@nudojs/parser`) while the vsix excludes `node_modules/`. `tsup.config.ts` now bundles both into the self-contained `out/extension.js`.

更早版本（3）→ [完整发布历史](./releases-history.md#pkg-vscode)

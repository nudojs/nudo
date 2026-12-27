# 生态能力重建路线（guard / schema / standard / migrate）

> 状态（2026-12-16，2026-12-27 迁入 service）：**guard v1 已按新语义边界重建并迁入 `@nudojs/service/emit/projection`**（参数/返回运行时校验器，支持矩阵与诊断见 [projection-guard.md](./projection-guard.md)）；**schema（zod）v1 与 standard v1 同在该子路径**（`projectSchema` / `projectStandard`，共享 guard 支持检查/遍历，见 [projection-validators.md](./projection-validators.md)）。三者 CLI flag 已接线（`nudo export --format guard|schema|standard`，schema 仅支持 `--dialect zod`；不提供 `--format all`）。**migrate v1 已落地在 `@nudojs/service/migrate`**（`nudo-migrate` 随 `nudojs` 发布）。
>
> 前提：kernel 分层收口与 [semantic-decision-layer.md](./semantic-decision-layer.md) 的统一语义决策层已落地；guard v1 直接消费该层，未在渲染器内复制语义判定。

## 为什么不当场恢复

旧实现的问题不是「功能没用」，而是它们直接消费原始 `Abs` / 契约，各自重新决定：

- observed vs declared contract；
- widen 的深度与保留声明字面量的规则；
- tuple 是否折叠为 array、optional / nullish 归并；
- 降级 / 发布阻断口径。

结果同一份源码在 dts / guard / zod / standard 四个面给出相反结论。恢复旧文件只会恢复这些分叉，并把已经删掉的测试与文档债务重新带回来。

## 目标结构

```
源码 / 执行观察 / 显式 contract / Evidence
                  │
                  ▼
       统一语义决策层（service）
       ├── 入口证据优先级（declared > observed > degraded）
       ├── 单一 widen / tuple / optional / nullish 策略
       └── 降级与发布阻断单一判据
                  │
        ┌─────────┼──────────┬──────────┐
        ▼         ▼          ▼          ▼
      dts       guard      schema     standard
   (现有)    (service/emit/projection 内的薄渲染器)
```

约束：

- `Abs` 仍是唯一类型表示；语义层输出的是**决策/视图**，不是第二套 IR。
- 各产物都是单向投影，任何产物读取不会回灌 `Abs`。
- TS 与 JS 输入的 `export --format dts` 走同一条 Abs/contract 单向投影（不读 TS 类型注解、无 `tsc` 权威/有效性闸门；TS 专有导出列入 `unpublishedExports`）；不支持的要显式诊断（不假装支持）。
- 每个新面都只允许**渲染**语义决策，不得在渲染器内重新决定 observed/contract、widen、tuple、optional。

## 各能力重建方式

### 1. guard

> 状态：**v1 已落地（2026-12-16）** — `@nudojs/service/emit/projection`（`projectGuard`）；入口语义由 `service/src/emit/semantic/entry-semantics.ts` 统一产出，支持/不支持矩阵与 CLI 接入见 [projection-guard.md](./projection-guard.md)。CLI `--format guard` 已接线（与 schema/standard 共享 `commands/export/projection-face.ts`）。

- 位置：独立投影模块/包，不进入 core `algebra` 语义。
- 输入：语义层给出的 `EntrySemantics`（参数/返回 Abs、契约来源、optional/rest、诊断）。
- 重建要求：
  - 复用统一 widen 与 tuple/optional 决策；
  - 校验器只做运行时值检查，不再自己推导类型域；
  - 与 dts 共享同一组 conformance fixtures，断言两面接受/拒绝集合一致；
  - 仅保留明确支持的 JS 子集，未支持形状给出降级诊断。

### 2. schema（含 zod dialect）

> 状态：**v1 已落地（2026-12-16）** — `@nudojs/service/emit/projection`（schema）（`projectSchema`），消费与 guard 相同的语义输入、共享 `@nudojs/service/emit/projection` 的 `analyzeProjectionEntry` / `walkProjectionAbs` 支持检查与遍历，渲染 zod ESM 模块（`<Ident>Args` / `<Ident>Return`；unsupported entry → 诊断 + `z.never()` fail-closed stub）。支持矩阵、诊断与残余边界见 [projection-validators.md](./projection-validators.md)。CLI `--format schema` 已接线；`--dialect` 固定为 `zod`（默认且唯一取值，仅 schema 有效）。

- 位置：服务内投影模块（`packages/service/src/emit/projection/schema`），不进入 core `algebra`。
- 重建要求：
  - dialect 作为渲染配置，不再分叉核心语义；
  - literal / number range / object key / index / tuple / Map·Set / Date·RegExp / generator brand 等节点统一由语义层决策；
  - 与 guard / standard / dts 共用同一份输入模型与一致性测试；
  - 延迟到 guard 的语义投影稳定后再接入，避免同时恢复多个面。

### 3. standard

> 状态：**v1 已落地（2026-12-16）** — `@nudojs/service/emit/projection`（standard）（`projectStandard`），消费与 guard / schema 相同的语义输入、共享 `@nudojs/service/emit/projection` 的 `analyzeProjectionEntry` / `walkProjectionAbs` 支持检查与遍历，生成零依赖 / 零 import 的 Standard Schema v1 ESM 模块（`<Ident>Args` / `<Ident>Return` 对象带 `~standard`；unsupported entry → 诊断 + 恒返回 `issues` 的 fail-closed 校验器）。支持矩阵、诊断与残余边界见 [projection-validators.md](./projection-validators.md)。CLI `--format standard` 已接线。

- 位置：服务内投影模块（`packages/service/src/emit/projection/standard`）。
- 重建要求：
  - 同 schema，作为标准接口渲染器；
  - 不为 `standard` 单独复制参数槽/可选性/字面量规则；
  - external `~standard` 兼容层与内部语义层分离。

### 4. migrate

> 状态：**v1 已落地（2026-12-16）** — `@nudojs/service/migrate`（bin `nudo-migrate`），仅消费公开 parser/core/service API，零 `core/internal` 依赖。已实现：
> - `plan`：只读、稳定 JSON 信封、`--out plan.json`、`--diff`；
> - `apply`：默认 dry-run、`--write` 两阶段全有或全无原子写、marker + 源哈希、`.bak`/`.1.bak`、TOCTOU 校验、`--out` 镜像、严格 JS 产物门禁；`--write` 后默认通过公开 `nudo` CLI 执行 `nudo check`，可加 `--tests` / `--dts <dir>` / `--baseline <check.json>`，验证失败回滚整批写入（`--no-verify` 显式跳过）；严格配置下的 L2 注解迁移差异只报告并指向 `nudo check --profile adoption` / `nudo init`，不静默覆盖项目配置；
> - `verify` 子命令：通过 `nudo check <targets> --json`、逐目标 `nudo test <file> --json`、逐目标 `nudo export <file> --format dts --out <dir>` 验证；支持 `--baseline` 对比迁移前后问题码/计数；缺少 `nudo` 时给出可操作错误（`NUDO_BIN` / 安装 `nudojs`）；可通过 `NUDO_BIN` 覆盖可执行文件。
>
> 保守拒绝 `.tsx/.jsx`、装饰器、class `accessor`、运行时 namespace、`import = require`、`export =`/`export as namespace`、默认 `const enum` 等；不做类型推断/检查、不自动接受契约、不删除 `.ts`/`.d.ts`、不改写 `package.json`。用户指南见 `packages/website/docs/guides/migrating-from-typescript.md`（en + zh-Hans）。未新增 `nudo migrate` 动词；`retire`/`status` 与 `nudo migrate` 别名仍留作后续有意推迟项。

- 位置：服务内独立子模块（`packages/service/src/migrate`，公开入口 `@nudojs/service/migrate`）；`nudo-migrate` 二进制随 `nudojs` 包发布，不进入内核。
- 只依赖：parser / AST 改写工具 / 公开分析 API（必要时 LSP 的符号信息）。
- 重建要求：
  - 拆成「扫描 → 计划 → 改写 → 验证」可测试阶段，不再写 4k 行单体；
  - 改写只做机械 TS→JS/契约迁移，不承担类型推断；
  - 验证调用公开的 `check` / `test` 门禁，不复用内核私有求值路径；
  - 明确不做全量 TypeScript 兼容承诺；
  - 排在最后：validator 三面稳定后再做迁移工具，避免迁移目标自身尚未稳定。

## 重启顺序与准入门槛

1. **内核收口**：`algebra/state` 边界、无循环依赖门禁通过（已落地；service emit 零循环门禁见 `scripts/check-service-emit-deps.mjs`）。
2. **语义决策层落地**：dts 与 check/contract 消费同一套 evidence / widen / optional / tuple 决策；降级门禁单一实现（已落地）。
3. **guard**：独立包/子路径 + 与 dts 一致性测试通过（**v1 已落地**；支持子集与 fail-closed 策略见 [projection-guard.md](./projection-guard.md)）。
4. **schema（zod dialect）**：复用 guard 期的语义 fixtures 与策略（**v1 已落地**：`@nudojs/service/emit/projection`（schema）；详见 [projection-validators.md](./projection-validators.md)）。
5. **standard**：复用 schema 渲染骨架，只换输出接口（**v1 已落地**：`@nudojs/service/emit/projection`（standard）；详见 [projection-validators.md](./projection-validators.md)）。
6. **migrate**：作为外部工具基于稳定公开 API 重建（**v1 已落地**：`@nudojs/service/migrate` / `nudo-migrate`；`plan` / `apply` / `verify`、写后验证与回滚、指南 en + zh-Hans 均已落地；不新增 `nudo migrate` 动词）。
7. CLI 接线（2026-12-16）：`export --format dts|guard|schema|standard` 已接入（`--format all` 未恢复；schema `--dialect` 固定 `zod`；`--include-return on|off`、`--json`、`--out` 统一契约）；后续若恢复 `all` 或新 dialect，重新评估 breaking-change/发布版本与文档，不静默恢复旧语义。

## 验收时的硬约束（防止再次走偏）

- 一个语义决策只能在一个模块里出现；新增输出面不得新增 widen/tuple/optional/evidence 判定分支。
- 任何两面口径冲突都属于架构缺陷，不靠逐面补丁修复。
- 产物测试以共享 conformance 矩阵为主，不再为每个面复制大量历史 bug 叙事测试。
- 每新增一面先写支持矩阵与降级表；不支持的构造必须产生明确诊断。
- 架构门禁持续禁止 `algebra/state` / 内核叶子反向依赖 `exec`，并跟踪剩余边界豁免只减不增。

# Nudo 文档地图

`docs/` 是引擎与产品文档的单一入口。
**设计文档全部集中在 [`docs/design/`](./design/)**；已交付的历史计划不落盘，只留 git（[`docs/design/plans/`](./design/plans/) 只保留仍有未闭环项的现行计划）。

| 状态 | 含义 |
|------|------|
| **真源** | 修改前必须先改这里；其它文档不得与之冲突 |
| **现行** | 与当前引擎行为一致 |
| **摘要** | 领域设计压缩版：现状 + 不变量 + 未决 |
| **报告** | 由脚本生成/刷新，勿手工改结论 |

## 设计（`docs/design/`）

### 真源

| 文档 | 内容 | 状态 |
|------|------|------|
| [design/kernel-merge.md](./design/kernel-merge.md) | **Abs 架构真源**：单轨 IR、运算路径、约束传播、置信度、模块边界 | 真源 |
| [design/cli-semantics.md](./design/cli-semantics.md) | **产品命令面真源**：verbs / any≠unknown / L1+L2 / check 执法与 JSON / analysis 配置 | 真源 |

### 限制与领域摘要

| 文档 | 内容 | 状态 |
|------|------|------|
| [design/limitations.md](./design/limitations.md) | **仍有效**的限制、诚实边界、未决（已解决行为以测试为准） | 现行 |
| [design/lsp-client-gaps.md](./design/lsp-client-gaps.md) | LSP 客户端 UI 缺口跟踪（LSP-G1…）+ 关闭条件 | 现行 |
| [design/refine-derivation.md](./design/refine-derivation.md) | 契约分层推导 / 侧车 / `contract --draft`·`--emit` / 契约语言与 JS-native 组合器（P1.2 · P2.13/P2.14） | 摘要 |
| [design/package-contract-protocol.md](./design/package-contract-protocol.md) | **包级契约协议**：`*.nudo.js` 发布布局、`nudo.contracts` / `exports.nudo` 解析、受限运行时、消费者 trust allowlist/key pin、可信 JS worker 隔离 + Node 权限模型 + Linux bwrap OS 沙箱、LSP buffer-aware 能力透传、`.d.ts` 单向投影、API hash/兼容性/健康检查、deprecation 标记、调用点告警、Ed25519 签名与 CommonJS 静态导出 | 规范（P0 决策；P2.0–P2.14 + P3 已实现） |
| [design/hof-relations.md](./design/hof-relations.md) | HOF 关系 Abs（非 TS 泛型语言） | 摘要 |
| [design/persistent-cache.md](./design/persistent-cache.md) | 持久化分析缓存（`.nudo/cache` / `~/.cache/nudo/deps`） | 摘要（L2 harvest 已落地） |
| [design/cache-invalidation.md](./design/cache-invalidation.md) | 宿主缓存失效契约（进程内 session cache：内容指纹 / 子树指纹；非产品 API） | 摘要（设计契约 + 回归钉扎） |
| [design/evaluation.md](./design/evaluation.md) | 求值引擎与集合语义（单引擎；ast-eval 已删除） | 摘要 |
| [design/babel-transform-integration.md](./design/babel-transform-integration.md) | 工具链转译集成：Babel 优先，Vite/esbuild/SWC 非 Babel 适配器；隐式调用项目配置并共享 prepared AST/依赖表（TS 声明不保留） | 现行（Babel + Vite/esbuild/SWC） |
| [design/store-passing-evaluation.md](./design/store-passing-evaluation.md) | fork 臂隔离 / store-passing 求值模型评估、模型 B Phase 0–3 与 2026-12-25 store-passing kernel 重写（EvalStore + 默认 cell-backed 词法绑定） | 评估 + 2026-12-25 重写（实验分支） |
| [design/heap-write-inventory.md](./design/heap-write-inventory.md) | Phase 0/1 堆写点、侧表 codec、`noteHeapBorn` 调用点与待审计残余清单（配套 `scripts/check-heap-write-points.mjs` 报告型扫描器） | 审计（2026-12-17） |
| [design/generator-laziness.md](./design/generator-laziness.md) | 生成器体惰性语义（Bug 212：步骤 1–3 已落地，全量真挂起未闭合） | 摘要（部分落地） |
| [design/directive-scope.md](./design/directive-scope.md) | 指令作用域与抽取单源契约（函数级指令绑定最近 Function） | 现行 |
| [design/nan-finite-contracts.md](./design/nan-finite-contracts.md) | NaN 感知的契约词汇（`number().finite()`）与关系补集累积（issue #185） | 已实施（2026-11-14；残余见文末） |
| [design/architecture-debt.md](./design/architecture-debt.md) | A 类架构债台账（求值模型 / Abs 表示层欠账，A1–A11） | 现行台账 |
| [design/projection-guard.md](./design/projection-guard.md) | Guard v1 投影（`@nudojs/service/emit/projection`；支持矩阵、诊断、CLI 接线） | 现行（v1 已落地） |
| [design/projection-validators.md](./design/projection-validators.md) | Schema (zod) v1 与 standard v1 投影（`@nudojs/service/emit/projection`；共享 guard 支持分析/遍历；migrate v1 在 `@nudojs/service/migrate`；往返门禁） | 现行（v1 已落地） |
| [design/projection-support-matrix.md](./design/projection-support-matrix.md) | **跨面支持矩阵与诊断口径单一索引**：dts / guard / schema / standard / migrate 的支持子集、失败关闭、诊断码、legacy-only 通道与实验面清单 | 现行 |
| [design/semantic-decision-layer.md](./design/semantic-decision-layer.md) | 语义决策层（evidence 优先级 / widen 策略 / 共享 Main-entry plan / runtime 域归一化） | 现行 |
| [design/ecosystem-rebuild-roadmap.md](./design/ecosystem-rebuild-roadmap.md) | 生态能力重建路线（guard / schema / standard / migrate） | 现行（四者 v1 已落地） |
| [design/release-strategy.md](./design/release-strategy.md) | 重建生态面的版本与兼容策略（living policy；`nudo-migrate` 状态） | 现行 |

### 决策记录（ADR）

| 文档 | 内容 | 状态 |
|------|------|------|
| [design/adr-0001-semantic-index-and-evidence.md](./design/adr-0001-semantic-index-and-evidence.md) | 分析面事实一致性：单一绑定索引（`SemanticIndex`）+ 显式降级证据（`Evidence<T>`），审计批次 34 条 bug 的根因方案 | 已接受 · 阶段 1 切片 4.2 已落地 |
| [design/adr-0002-contract-first-package-ecosystem.md](./design/adr-0002-contract-first-package-ecosystem.md) | Contract 一等公民与包级契约生态：`*.nudo.js` 发布/解析/受限运行时、`.d.ts` 单向互操作、契约表达力与单 Abs 语义层 | 已接受（2026-12-21；P0–P3 已落地，P4 部分落地） |

### 计划

| 文档 | 状态 |
|------|------|
| [design/plans/2026-12-24-open-tasks-reapproval.md](./design/plans/2026-12-24-open-tasks-reapproval.md) | **待审批**：2026-09 至 2026-12 全部计划清算后的未闭环事项汇总（保留 / 暂缓 / 关闭 / 待裁决）；已完成计划的设计决策已迁入对应设计文档，原计划正文已删除 |

## CI 用法与报告（非设计）

| 文档 | 内容 | 状态 |
|------|------|------|
| [ci-nudo-check.md](./ci-nudo-check.md) | CI 用法：GHA、金标、退出码（产品语义见 design/cli-semantics §5） | 现行 |
| [check-real-packages.md](./check-real-packages.md) | 真实包扫描报告 | 报告 |
| [feasibility-npm-package.md](./feasibility-npm-package.md) | 替换 TypeScript 可行性报告 | 报告 |
| [versioning.md](./versioning.md) | 发布与 breaking 策略 | 现行 |
| [reports/face-matrix-baseline.json](./reports/face-matrix-baseline.json) | 构造 × 面矩阵迁移棘轮（`pnpm run face:matrix`） | 报告 |
| [reports/validator-roundtrip-baseline.json](./reports/validator-roundtrip-baseline.json) | 校验器往返门禁棘轮（`pnpm run validator:roundtrip`；12 语料族 / 726 checks / 0 分歧） | 报告 |

本地生成、不入库的报告（`docs/reports/*` 其余条目与 `tmp/` 均被 gitignore）：
`docs/reports/oss-perf-baseline.{json,md}`（`pnpm run benchmark:oss`）、
`docs/reports/s1-perf-baseline*.{json,md}`（`pnpm run benchmark:s1` / `:real` / `:real:clean`，口径见 `benchmark/s1/README.md`）、
`tmp/test-baseline-failures.json`（`pnpm run test:baseline`）、
`tmp/reports/env-coverage-baseline.{json,md}`（`pnpm run coverage:env`）。

## 示例

| 文档 | 内容 | 状态 |
|------|------|------|
| [examples/README.md](./examples/README.md) | **示例命令 × 退出码矩阵（唯一真值）** | 现行 |
| [examples/](./examples/) | 分场景示例（输出钉住） | 现行 |

## 网站文档

面向用户的文档在 [`packages/website/docs/`](../packages/website/docs/)（en）与
[`packages/website/i18n/zh-Hans/`](../packages/website/i18n/zh-Hans/)（zh）。
本目录面向维护者；示例输出的 CI 真值仍是 `examples/`。

## 已删除 / 不再分散

- 设计只在 `docs/design/`；`docs/superpowers/`、`.sisyphus/`、`docs/design/history/` 已删除
- 并入真源后删除：`nudo-check.md`、`design-analysis-scope.md`、`design-eval-missing-slot.md`、TypeValue 时代设计档案
- 已交付的计划/历史档案不再保留正文（git 有记录）

## 修改约定

- **所有设计文档只放 `docs/design/`**；禁止 `docs/superpowers/`、`.sisyphus/`、`docs/design/history/`。
- 引擎代数/架构 → 先改 `docs/design/kernel-merge.md`。
- 命令面 / any·unknown / check / analysis 配置 → 先改 `docs/design/cli-semantics.md`。
- 领域设计 → 更新对应摘要的「现状 / 不变量 / 未决」。
- 新规划 → `docs/design/plans/`；**交付后删除正文**（不建 history 目录）。
- 改示例 / 矩阵 → 同步 `scripts/verify-examples.sh` pins，跑 `pnpm run verify:examples`。
- 引擎行为变化 → 先改 `examples/`（CI 红着改），再更新真源。

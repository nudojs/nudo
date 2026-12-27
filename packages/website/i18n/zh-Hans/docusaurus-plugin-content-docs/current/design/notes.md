---
description: "仓库设计笔记索引——产品页背后的架构真源（Abs、CLI 语义、求值、契约推导、缓存、限制）。"
---

# 设计笔记（仓库）

架构真源在仓库里，不在本站：[`docs/design/`](https://github.com/nudojs/nudo/tree/main/docs/design)。[设计文档](./design-doc.md) 是面向公众的叙述；当它与真源冲突时，以真源为准。本页是索引——每篇设计笔记都列在这里，新增的不会再「隐形」。

**面向产品的摘要**在站内：[Abs](../concepts/abs.md)、[语言语义](../concepts/semantics.md)、[HOF 关系](../concepts/hof-relations.md)、[边界](../concepts/limits.md)、[CLI 参考](../api/cli-reference.md)。

## 真源

| 设计笔记 | 覆盖内容 | 状态 |
|---|---|---|
| [`kernel-merge.md`](https://github.com/nudojs/nudo/blob/main/docs/design/kernel-merge.md) | 类型系统：`Abs = shape × term × pred × conf` 单轨制（`@nudojs/core/src/algebra`） | 真源 |
| [`cli-semantics.md`](https://github.com/nudojs/nudo/blob/main/docs/design/cli-semantics.md) | CLI 产品面、L1/L2 门禁、`any` 与 `unknown`、`test` 用例报告、check JSON | 真源 |
| [`directive-scope.md`](https://github.com/nudojs/nudo/blob/main/docs/design/directive-scope.md) | 指令作用域：函数级指令绑定 AST 最近 Function；抽取单源契约（parser） | 契约 |
| [`evaluation.md`](https://github.com/nudojs/nudo/blob/main/docs/design/evaluation.md) | 单求值引擎（transpile → exec）、集合语义、fail-closed 行为 | 已落地 |
| [`babel-transform-integration.md`](https://github.com/nudojs/nudo/blob/main/docs/design/babel-transform-integration.md) | 工具链转译集成：nudo 调用项目 Babel SDK 并隐式注入内部插件，共享 raw AST 做单次 parse 转换，校验配置边界；仅在有配置时准入 JSX/TSX 目标 | 现行（Babel Phase 1） |
| [`refine-derivation.md`](https://github.com/nudojs/nudo/blob/main/docs/design/refine-derivation.md) | 三层有效契约：手写 → 生成 → 隐式；侧车绑定；drift 诊断码 | 已落地 |
| [`package-contract-protocol.md`](https://github.com/nudojs/nudo/blob/main/docs/design/package-contract-protocol.md) | 包级契约协议：`*.nudo.js` 发布布局、`nudo.contracts` / `exports.nudo` 解析、受限运行时与 `.d.ts` 互操作 | 规范（P0 决策；P2 实施） |
| [`hof-relations.md`](https://github.com/nudojs/nudo/blob/main/docs/design/hof-relations.md) | HOF 关系（`fnRels` / `entryShapes`），不造泛型语言 | 已实施（P3 暂缓） |
| [`persistent-cache.md`](https://github.com/nudojs/nudo/blob/main/docs/design/persistent-cache.md) | `.nudo/cache` 磁盘层 + `~/.cache/nudo/deps` harvest；fail-open 规则 | 已落地 |
| [`cache-invalidation.md`](https://github.com/nudojs/nudo/blob/main/docs/design/cache-invalidation.md) | 进程内会话缓存的失效契约 | 契约 + 回归钉扎 |
| [`lsp-client-gaps.md`](https://github.com/nudojs/nudo/blob/main/docs/design/lsp-client-gaps.md) | LSP 客户端 UI 缺口——[LSP 客户端](../guides/lsp-clients.md) 背后的跟踪表 | 现行 |
| [`limitations.md`](https://github.com/nudojs/nudo/blob/main/docs/design/limitations.md) | 仍约束决策的限制与未决项 | 持续维护 |
| [`nan-finite-contracts.md`](https://github.com/nudojs/nudo/blob/main/docs/design/nan-finite-contracts.md) | NaN 感知的契约词汇（`number().finite()`）与顺序守卫子句的关系补集累积（issue #185） | 已实施（2026-11-14） |
| [`generator-laziness.md`](https://github.com/nudojs/nudo/blob/main/docs/design/generator-laziness.md) | 生成器体仍在构造期跑完（Bug 212）：为什么在现有 eager 快照模型下无法实现惰性生成器、受影响的消费面清单，以及把它变成 sound 过近似的最小转译侧路径 | 架构债（已登记） |
| [`architecture-debt.md`](https://github.com/nudojs/nudo/blob/main/docs/design/architecture-debt.md) | 卡在求值模型 / `Abs` 表示层的 10 条欠账（生成器体 eager、relation/apply 结果缺 throws 通道、union 按成员名分派、fn 形状无 overload 承载位）——为什么它们必须单独排期 | 架构债（台账） |
| [`store-passing-evaluation.md`](https://github.com/nudojs/nudo/blob/main/docs/design/store-passing-evaluation.md) | fork 臂隔离的 store-passing / 事务堆求值模型评估、模型 B Phase 0–3 与 2026-12-25 store-passing kernel 重写（per-scope EvalStore + 默认 cell-backed 词法绑定） | 评估 + 2026-12-25 重写（实验分支） |
| [`heap-write-inventory.md`](https://github.com/nudojs/nudo/blob/main/docs/design/heap-write-inventory.md) | Phase 0/1 堆写点清单：写屏障、已注册侧表 codec、`noteHeapBorn` 调用点与残余审计缺口（配套报告型扫描器 `scripts/check-heap-write-points.mjs`） | 审计（2026-12-17） |
| [`semantic-decision-layer.md`](https://github.com/nudojs/nudo/blob/main/docs/design/semantic-decision-layer.md) | 投影语义决策层：Evidence 优先级、单一 widen site 策略、共享 tuple/optional/入口语义判定 | 已落地（dts + guard v1 入口语义） |
| [`projection-guard.md`](https://github.com/nudojs/nudo/blob/main/docs/design/projection-guard.md) | Guard v1 投影：语义 `EntrySemantics` 输入、支持/不支持矩阵、fail-closed 诊断、一致性 fixtures、CLI 后续 | 已落地（v1 库 + CLI） |
| [`projection-validators.md`](https://github.com/nudojs/nudo/blob/main/docs/design/projection-validators.md) | schema（zod）与 standard 在 guard v1 之后复用遍历、诊断策略与一致性 fixtures 的规划 | 已落地（schema/zod 与 standard v1；CLI 已接入） |
| [`projection-support-matrix.md`](https://github.com/nudojs/nudo/blob/main/docs/design/projection-support-matrix.md) | 跨面单一索引：支持子集、失败关闭口径、诊断码、`dts` legacy 权威通道、migrate 边界与实验面策略（`$cell*`） | 现行（2026-12-20） |
| [`ecosystem-rebuild-roadmap.md`](https://github.com/nudojs/nudo/blob/main/docs/design/ecosystem-rebuild-roadmap.md) | 必需生态面（guard / schema / standard / migrate）在语义层之上的重建路线 | 已落地（guard / schema / standard / migrate v1；migrate 为可选独立工具） |
| [`release-strategy.md`](https://github.com/nudojs/nudo/blob/main/docs/design/release-strategy.md) | 重建后的生态能力发布策略：`dts` 稳定，`guard` / `schema` / `standard` 实验性（0.x），可选独立 `migrate`；版本兼容与 changeset 规则 | 现行 |

## 决策记录（ADR）

| ADR | 覆盖内容 | 状态 |
|---|---|---|
| [`adr-0001-semantic-index-and-evidence.md`](https://github.com/nudojs/nudo/blob/main/docs/design/adr-0001-semantic-index-and-evidence.md) | 分析面事实一致性：单一绑定索引（`SemanticIndex`）+ 显式降级证据（`Evidence<T>`），2026-11-14 审计 34 条 bug 的根因方案 | 已接受（阶段 1 切片 4.2） |
| [`adr-0002-contract-first-package-ecosystem.md`](https://github.com/nudojs/nudo/blob/main/docs/design/adr-0002-contract-first-package-ecosystem.md) | Contract 一等公民与包级契约生态：`*.nudo.js` 发布/解析/受限运行时、`.d.ts` 单向互操作、单 Abs 语义层上的契约表达力 | 已接受（2026-12-21；P0–P3 已落地，P4 部分落地） |

## 过程记录

| 笔记 | 覆盖内容 |
|---|---|
| [`plans/`](https://github.com/nudojs/nudo/tree/main/docs/design/plans) | [未完成事项汇总（待审批）](https://github.com/nudojs/nudo/blob/main/docs/design/plans/2026-12-24-open-tasks-reapproval.md)——已完成计划正文已删除（仅留 git 历史） |
| [`docs/reports/`](https://github.com/nudojs/nudo/tree/main/docs/reports) | 已入库的迁移棘轮（face matrix、validator 往返）；OSS 性能、env 覆盖、S1 基线与其余报告在本地生成并被 gitignore（`benchmark:oss` / `benchmark:s1` / `coverage:env`） |
| [`docs/examples/`](https://github.com/nudojs/nudo/blob/main/docs/examples/README.md) | CI 钉住的示例矩阵（`pnpm run verify:examples`） |

## 这些笔记如何保鲜

- 文档站单向消费它们：渲染规则与门禁见[贡献指南 — 文档维护](../contributing.md#docs-maintenance)。
- 每篇笔记都带 `Status` 行；`landed` 描述已上线行为，`contract` 描述有测试的不变量。
- 本索引有门禁：往 `docs/design/` 加文件而不在这里登记，`packages/website/tests/docs-coverage.test.ts` 会红。

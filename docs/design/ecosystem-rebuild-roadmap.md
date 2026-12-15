# 生态能力重建路线（guard / schema / standard / migrate）

> 状态：**这些能力仍然需要**，本轮只做了主线减法，旧实现已删除，后续必须在新内核边界上重新设计，不能从 git 复活旧 generator / migrate 单体。
>
> 前提：先完成 [kernel-merge.md](./kernel-merge.md) 的分层收口与 `semantic-decision-layer.md` 的统一语义决策层。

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
   (现有)    (独立包/子路径，薄渲染器)
```

约束：

- `Abs` 仍是唯一类型表示；语义层输出的是**决策/视图**，不是第二套 IR。
- 各产物都是单向投影，任何产物读取不会回灌 `Abs`。
- TS 输入的声明继续以 `tsc` 为权威；JS 输入只承诺文档列出的子集，不支持要显式诊断（不假装支持）。
- 每个新面都只允许**渲染**语义决策，不得在渲染器内重新决定 observed/contract、widen、tuple、optional。

## 各能力重建方式

### 1. guard

- 位置：独立投影模块/包，不进入 core `algebra` 语义。
- 输入：语义层给出的 `EntrySemantics`（参数/返回 Abs、契约来源、optional/rest、诊断）。
- 重建要求：
  - 复用统一 widen 与 tuple/optional 决策；
  - 校验器只做运行时值检查，不再自己推导类型域；
  - 与 dts 共享同一组 conformance fixtures，断言两面接受/拒绝集合一致；
  - 仅保留明确支持的 JS 子集，未支持形状给出降级诊断。

### 2. schema（含 zod dialect）

- 位置：独立投影模块/包。
- 重建要求：
  - dialect 作为渲染配置，不再分叉核心语义；
  - literal / number range / object key / index / tuple / Map·Set / Date·RegExp / generator brand 等节点统一由语义层决策；
  - 与 guard / standard / dts 共用同一份输入模型与一致性测试；
  - 延迟到 guard 的语义投影稳定后再接入，避免同时恢复多个面。

### 3. standard

- 位置：独立投影模块/包。
- 重建要求：
  - 同 schema，作为标准接口渲染器；
  - 不为 `standard` 单独复制参数槽/可选性/字面量规则；
  - external `~standard` 兼容层与内部语义层分离。

### 4. migrate

- 位置：**独立 CLI 插件或独立包**，不进入内核。
- 只依赖：parser / AST 改写工具 / 公开分析 API（必要时 LSP 的符号信息）。
- 重建要求：
  - 拆成「扫描 → 计划 → 改写 → 验证」可测试阶段，不再写 4k 行单体；
  - 改写只做机械 TS→JS/契约迁移，不承担类型推断；
  - 验证调用公开的 `check` / `test` 门禁，不复用内核私有求值路径；
  - 明确不做全量 TypeScript 兼容承诺；
  - 排在最后：validator 三面稳定后再做迁移工具，避免迁移目标自身尚未稳定。

## 重启顺序与准入门槛

1. **内核收口**：`algebra/state` 边界、无循环依赖门禁通过（本轮及后续）。
2. **语义决策层落地**：dts 与 check/contract 消费同一套 evidence / widen / optional / tuple 决策；降级门禁单一实现。
3. **guard**：独立包/子路径 + 与 dts 一致性测试通过。
4. **schema（zod dialect）**：复用 guard 期的语义 fixtures 与策略。
5. **standard**：复用 schema 渲染骨架，只换输出接口。
6. **migrate**：作为外部工具基于稳定公开 API 重建。
7. 恢复 `export --format dts|guard|schema|standard|all` 与 `--dialect` 时，重新评估 breaking-change/发布版本与文档，不静默恢复旧语义。

## 验收时的硬约束（防止再次走偏）

- 一个语义决策只能在一个模块里出现；新增输出面不得新增 widen/tuple/optional/evidence 判定分支。
- 任何两面口径冲突都属于架构缺陷，不靠逐面补丁修复。
- 产物测试以共享 conformance 矩阵为主，不再为每个面复制大量历史 bug 叙事测试。
- 每新增一面先写支持矩阵与降级表；不支持的构造必须产生明确诊断。
- 架构门禁持续禁止 `algebra/state` / 内核叶子反向依赖 `exec`，并跟踪剩余边界豁免只减不增。

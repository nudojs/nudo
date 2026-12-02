# 根因根除计划（2026-11-24）

> **状态**：现行（未闭环项见 §2）。**来源**：`tmp/bug-report.md` 94 条（2026-11-24 复核）。
> **纪律**：不按 bug 编号施工；bug ID 只作为覆盖断言与验收清单。每个阶段只收敛
> 一个语义决策，禁止用「补分支 + 回归钉」代替结构修复。
> **生命周期**：已交付阶段不在此保留 evidence（证据在测试 / changeset / git），
> 只留未闭环项与门禁口径。

## 0. 目标与非目标

**目标**：把「语法 → Abs → 产品面」的三条边界从 N×M 手工同步收敛为单点实现，
使新增 TS 构造只在一个地方落地；未支持的构造以 `degraded` 显式上屏，不再静默
变成 `any` / `unknown`。

**非目标**：

- 不改 Abs 形状 / `leqAbs` / `formatShape` / 单轨 IR（ADR 0001 §3）。
- 不重写求值器 / transpile。
- 不为单条 bug 加特判、白名单或第二套渲染器。
- 不在本计划内修复 H/I/K/M/Q 类求值模型与命令面残余；它们按各自台账排期。

## 1. 阶段与状态

| 阶段 | 收口口径 | 状态 |
|---|---|---|
| Phase 0 · 构造 × 面矩阵 | `scripts/face-matrix.ts`（42 个构造 × 4 面：`check` 签名 / dts 文本 / 产物自编译 / 消费方编译；`expectDts` 取自 tsc `--declaration` oracle）+ `docs/reports/face-matrix-baseline.json` 迁移棘轮 + `pnpm run face:matrix` 进 CI（`ts_changed` 时）。新增失败即红；基线缩小需显式 `--update`。 | 已交付 |
| Phase 1 · 注解 AST（语法 → Abs 单点） | 节点折叠是所有类型注解输入的**唯一映射**：源码 AST 注解直接折叠；文本型输入（外部契约文本 / dts 注解原文 / 导入类型表 / 值类型表）先解析成类型节点再走同一个折叠器（正则文本解析器已删；文本 / 节点 parity 钉「文本入口 ≡ 节点入口」）。展开有界（深度 32 / 递归 8 层 / 单声明 128 节点 / 单次映射 32768 节点），截断处是显式 `any` 并以 `nudo:type-expansion-truncated`（info）上屏。`TSType` 种类穷尽（`never` 编译门，未支持种类返回 `undefined`）；一个同文件注解环境工厂 + 一个导入类型扫描器。 | 已交付；**残余 §2.1** |
| Phase 2 · 公共类型决议 | 返回位：有声明注解即发布声明（与 tsc `--declaration` 同答案）；不可解析的类型名落 `nudo:dropped-type-annotation` 台账并回落观测；声明与观测冲突只落信息性 `nudo:return-annotation-mismatch`，不改发布类型；dts 与 guard / standard / zod 共用同一判据；删除 `declarationMorePrecise` 白名单与 `declaredWins`。 | 已交付；**残余 §2.2** |
| Phase 3 · 单一模块/成员面 | `SemanticIndex` 是入口面与符号面的单一事实源：`entries`（名字）与 `entryInfos`（节点 / 语句 / 13 种入口形态 + 结构化 `exported`），另有声明序 / 作用域链 / 出现位 / 导出说明符。check 入口表、service 分析面的函数普查、CJS 对象导出成员派发、dts 导出槽 / 类成员 / namespace 成员、LSP 模块符号表（定义 / 引用 / 文档符号）均只读索引事实。旧普查 `listTopFunctions` / `listClassEntryNames`、形态标签表 `SUPPLEMENTARY_ENTRY_FORMS` 与 LSP 自带的作用域遍历已删。 | 已交付；**残余 §2.3** |
| Phase 4 · 门禁（防复发） | `face:matrix` + `lint:hygiene` 孪生规则（第二份类型解析 / 说明符扫描 / 键在场谓词 / 类型渲染 / 注解环境拼装 / 导入类型扫描即红）+ fs-input 清单；迁移期开关、影子双读与缓存键的 `face=` 维度全部删除。 | 已交付 |

## 2. 未闭环

### 2.1 类型注解映射

- **递归展开的截断位置仍随引用路径变（残余）**：单声明节点上限已改为只计声明自身产出
  的节点（2026-12-03，`LevelResult.ownSize`），非递归的宽引用方不再占用嵌套递归类型
  的层数预算（此前 `f(a: A) => a.b.l.l.l.l.v` 假红）。仍未闭合的是**引用方自身递归且
  触顶**的形态：它把浅层传给嵌套声明。闭合需要按强连通分量给规范层数（引用图用
  `TsTypeRefs` + Tarjan），未做。
- 宽的非递归声明域、`makeSum` 去重成本：**已接受**（见 §2.5）。

### 2.2 声明返回

- **`dts-tsc.ts` 的分析输入在大类型上 OOM**：仓库无夹具、台账无条目，需补复现。

### 2.3 入口 / 索引

（无未闭环项；已关闭项见 §2.5。）


### 2.4 检查引擎在自身源码上的成本（本批顺带定位；不属于本计划的三条边界）

本批已落地的部分（类型展开有界、联合宽度上限、依赖图一次分析只组一次、live import
只重读变化的绑定、AST 缓存按字符封顶、装载链深度不再截断、host loader 穿进求值注入、
返回位签名按注解原文压缩）见 changeset，不在此重复。

未闭环：

- **定长元组 `for-of` 带 `break` 丢最后一轮**（`r` 得到 `number`，原生 `string`）：
  RTR 切片报告、未动；原夹具不在盘上，三种重构写法（赋值后 break / 赋值在 break 前 /
  break 在赋值前）均与原生一致，待补复现。

### 2.5 已关闭 / 已接受（2026-12-03 批次）

| 项 | 处置 | 依据（commit / 测试 / 口径） |
|---|---|---|
| 类型展开预算按声明自身计（非递归宽引用方不再压嵌套递归类型的层数） | 已修 | `f1df15e0`；`check-truncation-reason.test.ts` |
| arr 范围守卫后的符号下标读（`i ≥ 0 ∧ i < xs.length` ⇒ 元素域） | 已修 | `f1df15e0`；`check-guard-conjunction-185.test.ts`；非整数下标 / 稀疏洞不建模（`limitations.md` §1.4） |
| 宽的非递归声明域 | 已接受 | 无病态样本；硬界 `MAX_TYPE_EXPANSION_NODES`；oss-perf 门禁 |
| `makeSum` 去重 O(K²) | 已接受 | K ≤ 256 + 折叠期键缓存（`29c3515c`）；+940 行哈希预筛方案否决 |
| `typeof` 引用未导出值（TS2304；含普通函数的 `declare function`） | 已修 | `d83167d6`；`emit-module-boundary.test.ts` |
| 唯一符号计算键被落 dropped 台账 | 已修 | `d83167d6`（引用闭包） |
| `substituteTypeParams` 正则 | 已修 | `d83167d6`（walker 引用位置偏移替换；`"T"` 不再被换成 `"number"`） |
| TS1361（`typeof <导入值>` / 导入基类） | 已关闭（不可复现） | `.d.ts` 里 heritage 与 `typeof` 都是类型位（tsc 6.0.3，含不带 `--skipLibCheck` 的自编译） |
| 导入只看一跳 / 只走磁盘 | 已修 | 批次 5（`.changeset/fix-19-open-items-batch5.md`）；`dtsModuleSurface(source, filePath, { loadModule })` + `declaredTypeParamsOf` 沿再导出链（`export {X as Y}` / `export *` / `export * as ns`）下探，环与 16 层深度截断；LSP 生产路径目前不构建模块 dts 面（loader 就绪，调用方出现时直接传） |
| 槽表与入口表不同源（const 计算键 / spread） | 已修 | `ef75829b`；`contract-effective.test.ts` |
| 成员值是标识符（`exports.lit = fn` 假红；`{[k]: fn}` 入口） | 已修 | `ef75829b`（引用 → 声明；非可调用绑定不入口） |
| `exportedObjectMembers` 只暴露初始字面量的键 | 已修 | 批次 6（`.changeset/fix-19-open-items-batch6.md`）；`let` / `var` 顶层语句位 `id = {…}` 的键并集（每个字面量各自 last-wins），入口表与 dts 观测面不变 |
| G2 namespace 成员事实 | 已修 | `696ad058`（`namespaceMembers`；25 夹具与旧扫描对拍一致） |
| `findEntryDecl` 部分修复（方法 / 对象成员 / 解构 / CJS 槽行号） | 已修 | `696ad058`（含 `nudo:opaque-result`） |
| LSP Babel 站点 | 已收口（allowlist） | `696ad058`；机械盘点 **16 站点 / 8 文件**（原「4 个」是消费 path/loc 的函数数） |
| 预算遥测随历史漂移（forks / 截断原因） | 已修 | `696ad058`（多目标间复位；双文件约 1.10×） |
| live import 探测读 ∝ 存活槽 | 已接受 | 两个定向方案因漏非导出回调的状态变化否决；约 1/6 CPU（super.ts 20 s） |
| `keepTs` 的 `sourceTypeTablesOf` memo | 已接受 | WeakMap 以缓存树为键，与 AST 同生命周期、无独立淘汰 |
| fork 臂深拷贝 | 已修 | `0f14d57c`（证据在 changeset） |
| `algebra/leq.ts` 不带 loader 的 OOM | 已修 | `29c3515c` |
| `globalThis.FLAG` 的 callee-sum 显示 | 已接受 | 与顶层孪生一致（既有 B 路径行为） |


## 3. 验证配方

```bash
pnpm run build                      # 本地跑 watch / dist 面 e2e 前必须
pnpm run lint && pnpm run lint:tests
pnpm run lint:hygiene
pnpm run face:matrix               # 构造 × 面棘轮
pnpm run verify:examples           # 文档示例输出钉
pnpm exec vitest run --changed     # 按用户约束，必须带 --changed
```

全量验证（确需时显式限制并发）：

```bash
pnpm exec vitest run --maxWorkers=4
```

## 4. 风险与回滚

- **注解节点是 Babel AST 引用**：只随当前文件 AST 使用，不进入缓存键、不序列化；
  深拷贝（如私有名作用域化）必须显式搬运旁路键（单源常量 `NUDO_SIDECAR_KEYS`）。
- **注解环境 memo 的失效覆盖磁盘文件**（stat 签名：`mtimeMs:size`）；LSP 未保存
  缓冲区里的依赖改动不在范围（既有限制）。
- **「声明优先」只改发布类型**：与观测冲突落信息性台账，不改诊断集合；dts 与
  校验器（guard / standard / zod）同一判据。
- **回滚**：本批改动集中在 core `ts-type-shape` / `semantic-index` / check 与
  service emit 决议；同一 changeset 内可整体 revert。

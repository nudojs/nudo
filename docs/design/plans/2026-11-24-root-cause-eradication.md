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

- **递归展开的截断位置与遍历顺序有关**：同一递归类型在不同引用顺序下，落在层数上限
  的位置不同（标签 `#type-recursion:<名>` 逐次上报，上屏只保证「点名声明」）。要闭合
  需要给展开一个与引用顺序无关的规范序，未做。
- **宽的非递归声明域**（几百个成员的接口）作为入口形参域时同样贵，且不受单声明节点
  上限约束——那条上限只作用于递归展开。未实测到真实的病态样本，记录待观察。
- **`makeSum` 去重是 O(K²)**（对累计联合的每个成员各算一次结构键）。K 已被
  `MAX_UNION_WIDTH` 封顶，成本因此有界；哈希预筛 + 结构比较的实现（+940 行）评估后
  未合并——封顶之后收益不足以支撑这个体量。

### 2.2 声明返回

- 限定名与裸名必须走同一条「缺类型实参 ⇒ 不可发布」规则（A3 已修）；保留此行作为
  回归口径：不得为限定拼写加第二条判据。
- **导入只看一跳**；`importedSurfaceOf` 只走磁盘——LSP 未保存缓冲区里的**依赖模块
  类型面**仍不可见（D2 只解决了求值注入的模块图，类型面未接）。
- **既有缺口（本批未动，来自 bug 台账）**：`typeof` 引用未导出值（TS2304）；
  `typeof <导入值>` 补 `import type`（TS1361）；唯一符号计算键被落 dropped 台账；
  BUG-194 `substituteTypeParams` 仍是正则替换（`service/src/emit/dts-surface-class.ts`）；
  `dts-tsc.ts` 的分析输入在大类型上 OOM。

### 2.3 入口 / 索引

- **槽表与入口表仍不同源**（C1 收敛了 `localNamedExports`，但没有合并这两张表）：
  `const k = "a"; module.exports = { [k]: fn }` 在入口表里（`check` 看得到），
  导出槽表里没有（`nudo export --format dts` 报「没有导出声明」）。要闭合得让
  pass-2 的槽登记认识 const 计算键。
- **`exportedObjectMembers` 只暴露初始字面量的键**：`let o = { a }; o = { b }` 之后
  仍是 `a`。与索引既有的 `object-member-indirect` 同语义，不是新引入的偏差。
- **G2 namespace 成员事实未加**：`localNamedExports` 的 namespace 分支是唯一保留的
  旧扫描路径（索引只有 `namespaceBodyNodes`，没有「槽 → 成员键」映射）。TS-only
  形态，JS 语料 0 次出现。
- **`findEntryDecl` 是部分修复**：程序体遍历拿不到块内声明导致诊断行号 `undefined`，
  现在具名绑定形态（函数 / 函数值 / 类 / 类值）从索引拿到行号，**方法 / 对象成员 /
  解构 / cjs 槽仍无行号**——这两条路径还没有索引入口节点的行号来源。
- **LSP 仍保留的 Babel 遍历**（分类表已出，见 `symbols.ts` 行号）：方法面
  （`renameTargetFromAst` 方法分支、`ownerOfMethodKey`、`receiverOwnerAt`、
  `collectMethodOwners`、`scanMethodReferences`）、成员面（`namespaceMemberReferences`）、
  两个语法级工具（`findIdentifierAtPosition` 要能返回属性键 / 标签这类**非名字出现位**、
  `isMemberAccessAt`）以及 `refactor-b2.ts` 全部。转换需要 F4 成员访问 + F5 对象
  字面量键表两个新事实族（约 150 行），价值判断留待单独决策。

### 2.4 检查引擎在自身源码上的成本（本批顺带定位；不属于本计划的三条边界）

已落地（细节见 changeset）：类型注解展开有界并显式上屏（单声明 128 节点）；值域联合
有宽度上限（256 个成员，`nudo:union-truncated`）；依赖图一次分析只组一次（单轮去重、
指纹每路径至多哈希一次、每个依赖只解析一次）；live import 刷新只重读变化的绑定；AST
缓存按源码字符总量封顶。

未闭环：

- **结论不再随同进程的检查历史变化（深度面）。** 此前叶子模块的会话实例跨分析复用，
  且会话命中排在深度截断之前 ⇒ 同一文件作为第二个目标时少报 `nudo:module-depth`、
  深链模块反而拿到精确类型。装载链的深度是「入口到该模块的最长路径」而不是模块
  自身的属性，nudo 自己的源码最长 17 层、恰好压在旧默认上限 16 之外一层。决策
  （2026-11-30，B）：`evalAbsModuleGraph` 缺省不再按深度截断，只靠 `loading` 上的
  环检测终止（每个模块一轮只求值一次，深度本身不产生重复工作）；显式
  `AbsGraphOptions.maxDepth` 仍截断并报 `nudo:module-depth`。实测 `descriptor.ts`
  单跑：36 条 depth 警告 → 0，`module-cycle` 12 → 24（此前深度截断先把环切断了），
  `walk` 的调用环 INFO 消失、`performObjectAssign` 的返回位从 unknown 变成结构化
  联合；`descriptor.ts` ↔ `enum-entries.ts` 两种先后顺序的诊断逐条相同（只差末尾的
  onboarding 脚注）。代价：`descriptor.ts` 56 秒 → 62 秒，`enum-entries.ts` 8 秒 → 23 秒，
  `super.ts` 20 秒 → 35 秒。
- **求值层的预算遥测仍随历史漂移**（forks 计数、个别调用环 INFO）：叶子模块的会话
  实例跨分析复用，第二轮少走一遍装载。未处理。
- **live import 刷新的探测读仍与存活绑定数成正比**（`exec/class/super.ts` 上约 5.6
  亿次）。定向失效（导出槽写屏障 / 按被进入模块建索引）会漏掉经非导出回调的状态
  变化，未做。
- `inject-assembly.ts` 的 `composeEvalModules(source, filePath, { envNames })` 不传
  `loadModule`，`tryEvalAbsRaw` / `tryEvalAbsFull` 也没有 loader 形参 ⇒ LSP 未保存
  缓冲区在这两条路径上不可见。
- `keepTs` 解析的 memo（`sourceTypeTablesOf`，16 项）与 `parseSource` 的 AST 缓存
  不共享，仍是独立的一份。
- `contract/ts-type-refs.ts`（本批新增）cli 模式约 110 秒（default 模式 6.5 秒）：分析它
  自己的递归访问器时，带 6 个 `Set` 的状态对象在每次分叉被复制（采样：`attachFnImpl`
  31%、GC 22%、`migrateInvariants` 16%）。
- `algebra/leq.ts` 不带 loader 的单文件分析仍超时（3 GB 堆；main 同样）；带 loader
  在联合宽度上限之后 8 秒。
- 返回位签名行仍可长达 8.6 KB（`descriptor.ts`）：只压缩了形参位。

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

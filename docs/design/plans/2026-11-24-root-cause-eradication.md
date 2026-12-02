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
- **宽的非递归声明域**（几百个成员的接口）作为入口形参域时同样贵，且不受单声明节点
  上限约束——那条上限只作用于递归展开。未实测到真实的病态样本，记录待观察。
- **`makeSum` 去重是 O(K²)**（对累计联合的每个成员各算一次结构键）。K 已被
  `MAX_UNION_WIDTH` 封顶，成本因此有界；哈希预筛 + 结构比较的实现（+940 行）评估后
  未合并——封顶之后收益不足以支撑这个体量。

### 2.2 声明返回

- **导入只看一跳**；`importedSurfaceOf` 只走磁盘——LSP 未保存缓冲区里的**依赖模块
  类型面**仍不可见（D2 只解决了求值注入的模块图，类型面未接）。
- **`dts-tsc.ts` 的分析输入在大类型上 OOM**：仓库无夹具、台账无条目，需补复现。
- 已关闭（2026-12-03）：`typeof` 引用未导出值（TS2304，发射集合改为引用闭包；普通
  函数经函数签名投影补 `declare function`）；唯一符号计算键（`declare const tag:
  unique symbol` 随闭包发射）；`substituteTypeParams` 正则（改按 core 结构 walker
  的引用位置做偏移替换，字符串字面量类型不再被误替换）。TS1361（`typeof <导入值>`
  / 导入基类）复核为**不可复现**：`.d.ts` 里 heritage 与 `typeof` 查询都是类型位，
  `import type` 合法（tsc 6.0.3 实测，含不带 `--skipLibCheck` 的产物自编译）；
  TS1361 只在实现文件里可达。

### 2.3 入口 / 索引

- 已关闭（2026-12-03）：槽表与入口表同一成员口径（静态键 ∪ 顶层字面量 const
  计算键、spread last-wins）——`const k = "a"; module.exports = { [k]: fn }` 现在
  两表都有 `a`。同一批把「成员值是标识符」按索引自身的绑定事实解析到模块级可调用
  声明（`exports.lit = fn` 的假 may-throw 消失，`{[k]: fn}` / `{lit: fn}` 入口按
  声明形态登记）；非可调用绑定（`const n = 5; exports.num = n`）不入口；值面发
  `typeof <名字>`。
- **`exportedObjectMembers` 只暴露初始字面量的键**：`let o = { a }; o = { b }` 之后
  仍是 `a`。与索引既有的 `object-member-indirect` 同语义，不是新引入的偏差。
- 已关闭（2026-12-03）：`namespaceMembers` 进索引（槽 → `NS.x` / `NS.Inner.y`，只收
  导出的运行时值），`localNamedExports` 改读索引，最后一个手扫 AST 路径删除（25 个
  夹具与旧扫描对拍一致）。
- 已关闭（2026-12-03）：`findEntryDecl` 不再按形态过滤——方法 / 对象成员 / 解构 /
  CJS 槽与具名绑定同一条规则（入口表的值节点带 `loc`），L2 诊断与
  `nudo:opaque-result` 都带行号；`fnNode`（返回注解旁路）仍只取函数节点。
- **LSP 的 Babel 遍历站点改为显式 allowlist（2026-12-03）**：机械盘点为 **16 个站点
  / 8 个文件**（原写的「4 个」是 `symbols.ts` 里消费 Babel path/loc 的 4 个函数，其中
  只有 `renameTargetFromAst` / `findIdentifierAtPosition` 真调用 traverse；
  `ownerOfMethodKey` 的父链与 `buildRenameEdits` 的编辑范围手术消费 path/loc 但不
  遍历）。新增站点 / 既有函数计数增加 / allowlist 过期都由 `check-hygiene.mjs` 判红。
  方法面本身（`isMethodLikeValue` / `ownerFromBinding` / `resolveReceiverOwner` /
  `collectMethodOwners` / `scanMethodReferences` / `namespaceMemberReferences` /
  `isMemberAccessAt` / `memberMethodInfo` / `hasMethodNamed` / `memberMethodNameConflict`）
  已全部改为索引查询，`symbols.ts` 里 `scope.getBinding` 归零；对拍 465 夹具 / 5164 个
  位置全部 0 差异。

### 2.4 检查引擎在自身源码上的成本（本批顺带定位；不属于本计划的三条边界）

本批已落地的部分（类型展开有界、联合宽度上限、依赖图一次分析只组一次、live import
只重读变化的绑定、AST 缓存按字符封顶、装载链深度不再截断、host loader 穿进求值注入、
返回位签名按注解原文压缩）见 changeset，不在此重复。

未闭环：

- 已关闭（2026-12-03）：多目标 `nudo check`（`--json` / `--gitlab` / 人类面 / `--fix`）
  在目标之间复位分析会话（`clearAbsModuleCache` + `resetGeneralizeMemo`），每个目标的
  `budget.forks` / 截断原因与单跑逐位一致（rt.ts + body-fn.ts 实测 48776 对 48776）；
  watch 保持跨轮复用。代价：多目标一次跑约 1.10×（41.4 s → 45.7 s / 双文件）。
- **live import 刷新的探测读仍与存活绑定数成正比**（`exec/class/super.ts` 上约 5.6
  亿次）。定向失效（导出槽写屏障 / 按被进入模块建索引）会漏掉经非导出回调的状态
  变化，未做。
- **`keepTs` 解析的 memo（`sourceTypeTablesOf`）仍在**：类型表已派生自 `parseSource`
  的缓存树，但这层 memo 仍独立存在（用于 keepTs 面）。
- **fork 臂的深拷贝成本已修**（`0f14d57c`）。测出来的数字先否掉了一个看起来最优的
  方案：每次分析 `ts-type-refs.ts` 复制 **3237 万个 Abs 节点**（27 个 fork 臂，每臂约
  80 万），而**实际被写的只有 0.078%**——写时复制理论上能拿到 99.9%，但写入路径无法
  集中加栅栏（`setSlot`、`collections.ts`、`regexp-runtime.ts`、`refineFnReturnType`、
  `invoke-arr.ts`，以及槽对象本身被原地改）。所以每个形状仍然 eager，只共享可证明不可
  变的部分（`params` / `optionalParams` 数组、`facets`、fn impl 描述符、不变量记录），
  并把两项簿记从「每副本一次 `WeakMap.set`」改成每个形状一次（`attachFnImpl` 原本占
  25–30%，2180 万次）。`FN_IMPL` 主存位挂在 **Abs 对象**上（不可枚举 symbol）——挂在
  shape 上会被 39 处 `a.shape = {…}` 替换丢掉（`envFn` 即其一，合并后 47 个 env 用例
  曾因此变红）；shape 上保留镜像供 `{...shape}` 派生点零成本继承。实测：带 loader
  **82 秒 → 18.6 秒**（三次 18.49 / 18.69 / 18.93），default 4.8 秒 → 2.7 秒，输出
  `errors=3 issues=31 forkCount=27` 与基线相同；语料 333/333 逐字节相同，守卫线无一超
  20%。
- **`algebra/leq.ts` 不带 loader 的 OOM 已修**（`29c3515c`）：求和 join 不再对累计联合的
  每个成员、每次 join 各算一次完整结构键（折叠期内缓存，生命周期严格在一次 fold 内，
  在唯一会跑用户代码的 `evalGetterDomain` 前清空）；抽象 `Map` 的未知键通道从「每次
  fork 整份复制数组」改成不可变 chunk 链，并在 131072 条处**放宽为 `unknown`**（不丢
  全新值，与 `MAX_UNION_WIDTH` 同一纪律）。实测：default 模式 OOM 222 秒 →
  **2.9 秒**出完整报告；带 loader 5.8 秒 → 3.3 秒；语料 332/333 逐字节相同（第 333 个
  是 `leq.ts` 自己，原树没有基线）。
- **定长元组 `for-of` 带 `break` 丢最后一轮**（`r` 得到 `number`，原生 `string`）：
  RTR 切片报告、未动；原夹具不在盘上，三种重构写法（赋值后 break / 赋值在 break 前 /
  break 在赋值前）均与原生一致，待补复现。同一行原有的 arr 条目已修（2026-12-03）：
  `i >= 0 ∧ i < xs.length` 同时可证时 `xs[i]` 取元素域；单守卫 `i < xs.length` 因负
  下标仍报是对的；非整数下标 / 稀疏洞不建模，口径见 `limitations.md` §1.4。
- **`if (globalThis.FLAG) { var f = fn }`** 渲染成 `=> undefined | ((a,b) => ?)`，
  与顶层孪生 `var f = fn; if (c) f = undefined` 相同——既有 B 路径 callee-sum 行为。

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

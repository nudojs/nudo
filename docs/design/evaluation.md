# 求值引擎与集合语义（单引擎）

> **状态**：单引擎终态（2026-09-23 ast-eval 删除后，历史双引擎对照已随计划清理）。
> **真源**：架构 → kernel-merge.md；命令面 → cli-semantics.md；契约推导 → refine-derivation.md。

## 集合语义：Abs 就是值域集合

`Abs = shape × term × pred × conf` 的四个字段是集合的四种记账：

| 字段 | 集合语义 |
|---|---|
| shape | 集合的形状（number/string/tuple/obj/…） |
| term | 集合的身份（lit/var/app——`x`、`x+1`） |
| pred | 集合的边界条件（`x>0`） |
| conf | 是否知道集合的完整内容（exact/path/widened/partial/opaque） |

运算都是集合原算。用户侧 DSL 与 Abs 层一一对应：

```js
x = number().gt(0)      // 集合构造：{v | v > 0}
x.add(1)                // 集合映射：{v+1 | v ∈ x}
gt(x.add(1), 1)         // 集合间关系检查
```

## 单引擎：transpile → `new Function`

生产分析 **只有** evaluator：转译为 `$add` / `$gt` / `$fork` 等代数调用后编译执行。
控制流与作用域交给 V8；代数层仍是同一门 Abs 运算。

| 项 | 行为 |
|---|---|
| 形态 | transpile → `new Function` 编译执行（`runTranspiled` / `callTranspiledExportFull`） |
| 语法覆盖 | 全语法可 exec；`import.meta` → `$importMeta()`（`{url:string}`）；动态 `import()` → `$dynamicImport()`（`Promise<open obj>`）；无工具链转译时 JSX → `$unknown()`（不整文件 fail-closed）；有 Babel 或 Vite/esbuild/SWC 工具链时由隐式集成转成普通调用后再求值（共享 raw AST 单次 parse；ESM→CJS 与不可匹配行内指令 fail-closed；转换新增的 import/require 依赖由模块图解析器自动装载并参与依赖指纹，无解析器或解析失败时 fail-closed） |
| 顶层 `this` | **ESM 语义托管**：读 → `$lit(undefined)`；写（`this.x = 1`）经 strict 写路径硬抛 TypeError（模块装载失败，与原生一致）。见 `eval-topthis.test.ts` |
| JSX | 无工具链：表达式级 `$unknown()`（诚实无信息），文件其余构造保持 eval-hosted；有 Babel / Vite-esbuild / SWC 工具链：由隐式集成转译后求值（见 [babel-transform-integration.md](./babel-transform-integration.md)） |
| Φ 路径条件 | `$fork` 压 `Φ∧test` 进臂作用域（Φ-native）；boundedPhi 上限 24 |
| 差分 oracle | eval-vs-native 独立 bug 发现器（`core/src/algebra/__tests__/differential/`），不依赖第二求值器 |

预算：`MAX_CALL_DEPTH` / `MAX_TOTAL_CALLS`（20k）/ `MAX_EVAL_TOTAL_FORKS`（默认 5000，可经 `NUDO_MAX_FORKS` / `nudo.analysis.maxForks` 调节）——截断观测见 `call-budget.ts`（调用截断 → `nudo:recursion-truncated`；fork 截断 → `nudo:fork-truncated`）。

## 分析期真实执行面

分析不是全符号沙箱：宿主全局按三层显式名单处置（定义均在
`packages/core/src/algebra/exec/calls.ts`，Math/JSON 折算在 `algebra/builtins/`）。

| 层 | 覆盖面 | 语义 |
|---|---|---|
| **真执行** | `GLOBAL_FNS` 名单（parseInt/Number/URI 族/escape 族…）+ `isHostGlobalFn` 兜底（Bug 20：按 `hostGlobalFnIds` **值身份**识别，覆盖 `const d = decodeURIComponent` 别名）+ Math 原生折叠 + JSON 解码 | host 纯函数真调用：全部实参为字面量 → 转真值执行，宿主异常折进 throws 域（`decodeURIComponent("%")` → URIError 不丢），返回值诚实转 Abs；任一抽象实参 → 不喂宿主（禁反模式：Abs 直接进真 JS 函数），保守 unknown + may TypeError |
| **fail-closed 拦截** | `NEVER_EXEC_HOST_FN_NAMES`（fetch / XMLHttpRequest / WebSocket / EventSource / setTimeout / setInterval / setImmediate / queueMicrotask / requestAnimationFrame / requestIdleCallback） | 不执行——`fetch(unknownAbs)` 会以 `[object Object]` 发真请求、未处理 rejection 崩掉分析进程；命中 → unknown#opaque + `nudo:host-effect-blocked` 上报，`$callNamed` 与 `$new` 共用 |
| **抽象化建模** | `process` / `fs` / `require` 等宿主面 | 经 `@nudojs/env` 的 Abs 声明消费，不触真实 IO；成员写（`process.exitCode = 1`）经 memberPath 写回链（`exec/transpile/member-path.ts`）重绑到 Abs 值——根绑定必须可重绑（`run.ts` env/mock 注入用 let），否则单点成员写毒化整场求值 |

**前向兼容规则**：`isHostGlobalFn` 收集 `globalThis` 全部函数值属性——Node 未来
新增的副作用全局（调度/网络/IO 族）默认会落进真执行兜底。兜底面出现**新名字
必须审计**：进 `NEVER_EXEC_HOST_FN_NAMES` 拦截，或确认纯函数后并入探针基线。
CI 信号 = 漂移探针
[`packages/core/src/algebra/__tests__/host-global-drift.test.ts`](../../packages/core/src/algebra/__tests__/host-global-drift.test.ts)：
裸 node 子进程枚举函数值名字 ↔ 基线 fixture（并集语义，跨 Node 版本只增不减）∪
`NEVER_EXEC_HOST_FN_NAMES` 比对——基线外新名字失败（附处置指引），老 Node
缺名字仅告警（CI Node 22 矩阵必然少于基线生成面 Node 26）。

## 传播机制：调用点实参集合重求值 callee body

跨文件类型传播**不是**靠类型 scheme 传递，是逐调用点重求值：

```js
// main.js
import { id } from "./util.js";
const n = id(5);      // 用实参集合 {5} 重跑 id body → {5}
const s = id("hi");   // 用 {"hi"} 重跑 → {"hi"}
```

实现链：`generalizeFromAst` 语法归纳出 symbolic scheme（`(x: A1) => A1`）
→ `PolyFn.instantiate(args, phi)` 用调用点实参 α-替换后重求值 body（evaluator + 入口 Φ 种子）。

`A1` 是**展示层**的类型参数（签名显示、泛化输出），不是传播必需品。
`any` 是「无约束集合」；两者语义不同：`any` 实例化后仍是 any（毒化下游），
`A1` 实例化后是实参集合（精确）。

### 有界参数化摘要（ABS-14 决策锚）

1. **只准简单条件 + 单向依赖**：`bounds` 只用现有 `Pred` 词汇（`typeof` / 数值界 / 长度），
   秩 1；α–α 只允许按声明序单向依赖；禁止条件类型 / 映射类型 / `infer` / 高阶多态。
2. **先走三条保守通道**：`bodyUnavailable` / `budgetTruncated` / `crossModule`；主路径仍以 body 为准。
3. **等价性门禁是开工前置**：快路径 ≡ body 路径的返回值 Abs 逐字节一致
   （`equivalence-baseline.ts` / `fastpath.test.ts`，用见证 Φ 绕开 memo 层）；
   降级通道另见 `degraded-channels.test.ts`。
4. **摘要缓存只留一套**：`key/fn-summary.ts` 是唯一跨实例摘要存储（实例级与函数级同 Map）。
   `TypeParam.bounds` 是 `PolyFn` 元数据且当前 **write-only**（全仓无读者）；
   `opts.refine` 下 `summaryScope` 返回 `undefined` ⇒ 带契约的函数不写函数级摘要；
   强行接通会把契约语义塞进跨实例缓存、打开陈旧命中口子——不打通。

## 入口集合的来源

- 侧车（`*.nudo.js`）契约 → `constraintToEntryAbs` → 入口 Abs（shape × pred）。
- 无契约：入口参数 = `any`（无约束集合，**不编造**单点值）。
- 侧车给的是**约束**（集合定义），不是值——所以下游全程在集合语义下执行；
  「调真实的函数」在分析期不可能，因为分析的是运行之前（入口参数还没被传、
  IO 还没发生、分支还没被走）。

## 模块图

`evalAbsModuleGraph` 依赖求值步走 `runTranspiled`（eval 优先）；JS 导出经
`absFunction(apply)` 桥接成 Abs fn。B 失败 → **fail-closed**（空导出），
不再解释回落。mock-module / harvest / 环 partial 命名空间仍在 `AbsModuleExports`
协议层。

单次分析内的根模块 run 复用：`assembleModuleGraph` 返回已求得的 `evalRun`；
绑定投影走 `fillAbsBindingsFromRun` / `collectAbsBindingsFromEvalRun`，不再二次
`evalAbsModuleGraph` + `runTranspiled`（独立调用 `collectAbsBindingsFromGraph` 保持原语义）。
依赖图事实缓存（`depGraphFiles` / `depGraphSpecs`，默认启用）只存文件事实与依赖边，
不缓存指纹/诊断/推理结论；命中复核 path/mtime/size，未注册 custom loader 直读
fail-closed；契约与失效见 [`cache-invalidation.md`](./cache-invalidation.md)。

## 求值不变量与裁定

- **分支/循环出口（loop-leaf 侧信道）**：抽象条件的 `break`/`continue` 以
  `NudoLoopSignal(abstract)` 在 `runForkArm` 被捕获为 loop 叶（臂退出瞬间的循环携带态），
  兄弟臂继续执行；循环驱动按标签把 `break` 态并入出口 join、`continue` 态并入下一轮迭代头
  与出口 join；无循环帧时原样冒泡（标签块）。`break` 的 `IteratorClose` / 生成器 finalizer
  副作用照常。恒真循环（`while(true)` / `for(;;)` / `do…while` 首轮恒真）见过体内抽象
  `break` 后停止抽象延展预算（8），出口态照常 join；return / continue / throw 臂仍延展。
  预算截断对窗后增长槽位 `markInterrupted`（sound、偏宽）；有具体出口的延展不变；
  `$switch` 同侧信道。
- **sum 成员分派的抛错语义（单一判据）**：`evalSumMembers`（`exec/runtime/sum-parts.ts`）
  同时服务 `$get` 的 sum 分派、`$call` 的 union 分派与 `$arrRest` sum 分派：成员被建模的抛进
  throw 出口、值只 join 未抛成员、全成员都抛才重抛 join；`$set` / `$idxSet` / `$invoke`
  （含 nullish 臂）/ `$del` / `$in` / `$len` / `$objRest` / `$idx` / `$arrRest` 等分派点
  全部套用（`$idx` 的 nullish / OOB marker 软处理口径不变）。
- **模块装载的 may-throw 会话隔离**：`runTranspiled` 为模块体（含依赖图内各模块）开独立
  may-throw 会话（`runWithMayThrowSession`），装载期 soft 效果不记到触发重装载的函数入口；
  模块体求值在隔离的 `runWithLoopExits` 作用域内执行，顶层 `try/catch` 的 `$tryMark` / soft 帧 /
  throw exits 生效，模块边界丢弃 loop/throw exits（不泄漏调用方作用域或入口 throws）。模块
  初始化期直调注入模块表值且无用户 try 帧时吸收 `NudoThrow`（结果 `unknown`、调用点
  `nudo:top-level-call-throws` warning）；用户 try 帧内的抛进入 catch，不吸收。自身顶层确定抛 /
  句法必抛（`nudo:module-throw`）/ 原生异常仍 fatal；顶层求值被抛错中止落
  `nudo:module-eval-aborted`（warning）且成因经作用域化 sink 取。
- **完整性谓词三态**：`Object.isFrozen` / `isSealed` / `isExtensible` 的「无证据」三态只适用于
  外部来源值（入口参数域、env/mock 全局；WeakSet 身份侧表 + 快照副本迁移）；引擎自建对象
  （字面量 / 内建产物 / `new` 实例）在创建时可扩展且未被动过 ⇒ definite；`Object.create`
  产物不需身份打标。
- **对象 index 签名键面**：`Object.keys` / `values` / `entries` 与 `in` 消费 `obj.index`：
  存在 index 时键集无界（不折 exact / 字面量元组），`values` / `entries` 元素域 = 已知固定槽
  值域 ∪ `index.value`；抽象键写经 `$idxSet` / `$setKey` 写 `index.value`。`Object.assign`
  对 `src.index` 做保守 key/value 合并（frozen/sealed/nonext/只读目标记 may-throw，不能用
  index 的 tuple/brand/fn 目标走 open/partial 降级）；`for-in` / `getOwnPropertyNames` 对
  含 index 的 obj 折 partial 字符串键面。`fromWrite` 是分析 facet，不可由契约声明。
- **集合基数不变量**：元素可能相等或数量未知的集合 / 展开结果（`makeSetAbs`、`$concat` /
  `$arrRest` 等）不得给出 `#exact` 基数；唯一判据 `collectionExactLen`（Map/Set 条目表
  区分精确条目与「代表表」`cardinalityUnknown`；成员性可确切而基数不确切）。
- **strip-types / harvester 细则**：`strip-types --enum-merge-extend` 让后续内存 enum 块与
  首发块合并同一运行期对象；harvester 的 `.d.ts` ambient namespace 成员按隐式导出进入草稿 /
  收割面，投影不出的运行时成员点名 note 并计入 `skipped`。
- **顶层直调注入函数的抛吸收范围**：只认「被调者是注入模块表的值 + 模块体执行期 + 无用户
  try 帧」；别名 / 成员被调不在该口径，依赖自身模块体顶层抛由模块图诊断承载。

## check 门禁本体

`checkSource`（core/check.ts）执行面走 evaluator（`runTranspiled` +
`callTranspiledExportFull`）；记录通道经 `$recordBinding` / `$assignRecord`
运行时插桩。门禁判定 = Pred 蕴含；不可求值 / 求值失败 → fail-closed
（unknown / 空表），触发引擎债诊断而非静默通过。

## 实测锚点（探针）

```
// 直线体 + 入口 x>0
analyzeFn: number  = (x + 1)  where (x + 1) > 0.9999999999999999  #path

// 分支体转译产物（无 JS if：条件是 Abs 布尔，$fork 双臂 + Φ）
return $fork($gt(x, $lit(0)), () => $add(x, $lit(1)), () => $lit(0));

// 泛化 vs 执行喂 unknown
generalize: passthrough → (x: A1) => A1 ；opaque → (x: A1) => unknown
执行喂 unknown：两者都 → unknown（「输出=输入」相关性在执行结果中不可见）
```

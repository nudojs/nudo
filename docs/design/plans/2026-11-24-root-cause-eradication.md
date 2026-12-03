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
- **结构键在共享 DAG 上按路径指数展开**（残余，2026-12-03，§2.2 顺带定位）：`absShapeKey`
  不识别共享子图，`makeSum` 的去重键、harvester 的签名指纹与泛型实例缓存键都走它。已接受
  的「`makeSum` 去重 O(K²)」只覆盖**成员数** K，不覆盖**单个成员的键成本**——后者在共享
  DAG 上等于路径数。harvester 三处已各有护栏（有界摘要 / 路径数预算 + 对象身份），引擎侧的
  `sumDedupeKey` 没有，目前靠「进入引擎的类型按值有界」间接保证。DAG 感知的按键身份 memo
  需单独评估：`abs-key.ts` 记有缓存路线的冷启动回归（13.3 s → 21.6 s），不得回退到那条路。

### 2.2 声明返回

**换个说法（2026-12-03 补；回答「本质是什么、要我决策什么」）**

- **现象**：只对一个仓库内文件（`packages/service/src/emit/__tests__/dts-tsc.ts`）跑
  `nudo check` / `export --format dts`，内存涨到 6.7 GB 被系统杀掉（rc 134）；把那一行
  `import ts from "typescript"` 换成 `import type` 就 1.4 s 正常。
- **本质（一句话）**：引擎把「用到的库的类型」**整棵按值**搬进内存，而 `typescript` 的
  类型图在递归簇里**路径数逐层相乘** ⇒ 同一批对象被复制成 180 万份；下游任何「按值走
  一遍」的步骤（缓存键 / 写盘序列化 / sum 去重）都会在这张图上爆掉。**不是**声明返回的
  决议逻辑写错。
- **第二层（叠加项，与上一条互相独立）**：该文件还 import 了仓库内的测试脚手架，脚手架
  `import { afterAll } from "vitest"` ⇒ 引擎顺着 import 链把 vitest 的发行包 JS 也拿来
  求值（8501 行 / 转译体 1.35 MB），再加约 15 s / 2 GB，并因一个未解析绑定报**假**
  「模块抛异常（`self is not defined`）」。
- **为什么之前像「声明返回的 bug」**：这个文件本身就是声明返回（dts 面）的夹具，OOM 让它
  连分析都跑不完，表现为「这个文件没有结论」；修掉 OOM 之后才看得到真正的声明返回差异。

**待决策（第 1 层止血 = 给「按值展开」加预算，超限把该实例折成不透明）**

| # | 决策 | 选项 | 后果 |
|---|---|---|---|
| 1 | 预算值 | 8192 / 32768 / 其他 | 8192 ⇒ 277 个接口实例变不透明（含 `Identifier` / `Expression` 等 AST 节点接口）；32768 ⇒ 205 个。越大越精确、越慢 |
| 2 | 预算进不进 `harvestCacheKey` | 进 / 不进 | 不进 ⇒ 旧的无预算缓存条目被复用，预算在二次运行里静默失效 |
| 3 | 超大 env 是否落盘 | 落 / 不落 | 8192 下约 44 MB 的缓存条目 |
| 4 | 降级是否要独立诊断码 | 要 / 不要 | 用户能否看到「这些类型被降级成不透明」 |

> 2026-12-03 定向：**直接走方案 C（见下）**。上表四项在 C 落地后作废（不再需要预算），
> 仅保留作 C 迁移期的临时止血选项。

第 2 层另有两条待定点（与预算无关）：仓库模块里的**裸包 import 要不要跟进到
`node_modules` 发行包 JS**；**推测臂内的原生 ReferenceError 该不该算「程序自身抛」**。

**方案 C（已定向）：按名引用 + 惰性成员**

*现状 1：收割时把成员面按值焊进 shape*

```ts
// packages/harvester/src/harvest-dts.ts:205
function absBrand(name: string, properties: Record<string, Abs>): Abs {
  return absExact({ k: "brand", name, shape: absObj(properties) });
}
```

`instanceFor` 出口（`:2248`）把接口的全部成员 `materialize` 进 `properties`，每个成员
再经 `mapType` 递归展开；递归只被「当前展开栈」切断（`absBrandOpen`）。

*用户可见的例子（实测，2026-12-03）*：一份 6 行的 `.d.ts`：

```ts
// demo.d.ts
export interface Db { user: User; repo: Repo; issue: Issue; }
export interface User { login: string; repos: Repo[]; authored: Issue[]; }
export interface Repo { name: string; owner: User; issues: Issue[]; }
export interface Issue { title: string; author: User; repo: Repo; comments: Comment[]; }
export interface Comment { body: string; author: User; issue: Issue; }
export declare const db: Db;
```

收割出的 `db`（`brand` 的内层是成员表，成员又是 `brand`）：

```
brand "Db"
└─ inner = obj
   ├─ user  → brand "User"（inner 已 materialize）
   │          ├─ login: string
   │          ├─ repos:    arr → brand "Repo" …
   │          └─ authored: arr → brand "Issue" …
   ├─ repo  → brand "Repo" …      ← 同一批接口被多条路径引用
   └─ issue → brand "Issue" …
```

**`Abs` 对象本身是共享的**（`instanceCache` 命中）；爆炸的是「按值走一遍」：结构键
的 `seen` 只断环、不 de-dup ⇒ 每个接口沿**每条引用路径**各展开一次。实测
（`harvestDts` + `absShapeKey`）：

| 例子 | 接口数 | 内存里不同 Abs | 按值访问次数 | 根 key 长度 |
|---|---|---|---|---|
| 上面的 ORM 簇（含环） | 4 | 28 | 79 | 993 |
| 菱形链 `L0..L8`（每层两槽共享） | 9 | 19 | 1,278 | 14,563 |
| 菱形链 `L0..L12` | 13 | 27 | 20,478 | 240,611 |
| 菱形链 `L0..L16` | 17 | 35 | 327,678 | 3,865,571 |

最后一行：17 个接口、35 个对象，键长 3.8 MB（每加一层翻倍；27 层即
`RangeError: Invalid string length`）。`typescript` 的图把这个数放大到 3794 个成员 ×
递归簇 ⇒ 96 个成员的按值路径数 > 100 万。

C 之后同一个 `db`：

```
brand "Db"（shape = unknown，ref = true）        ← 内存里 1 个节点
名字表（按需解析，全进程共享）：
  "Db"      → { user: ref "User", repo: ref "Repo", issue: ref "Issue" }
  "User"    → { login: string, repos: arr(ref "Repo"), authored: arr(ref "Issue") }
  "Repo"    → { name: string, owner: ref "User", issues: arr(ref "Issue") }
  "Issue"   → { title: string, author: ref "User", repo: ref "Repo", comments: arr(ref "Comment") }
  "Comment" → { body: string, author: ref "User", issue: ref "Issue" }
结构键：`b:"Db"`（6 字节）——成员面不进键
```

读 `db.user.login` 时才解析 `"User"` 一次；再读 `db.issue.author.login` 走同一份。

*现状 2：结构键对 brand 递归展开，且 `seen` 是路径栈*

```ts
// packages/core/src/algebra/key/abs-key.ts:136
case "brand":
  return `b:${JSON.stringify(s.name)}(${absKey(s.shape, seen, rename)})${ctor}${tv}`;
```

```ts
// abs-key.ts:380 —— finally 里 delete ⇒ 断环但不 de-dup：共享 DAG 按路径重复展开
if (seen.has(a)) return "cycle";
seen.add(a);
try { /* … */ } finally { seen.delete(a); }
```

⇒ 180 万 Abs / `ts` 命名空间 96 个成员按值路径数 > 100 万。三个按值消费点（写盘
`absToHarvestSig`、`makeSum` 去重、实例缓存键）任一处都会在这张图上爆。

*C 之后：形状只记名，成员在首次读取时解析*

```ts
// core：brand 形状加 ref 标记——成员面不在 shape 里，按名登记（目标形态）
| { k: "brand"; name: string; shape: Abs; ref?: true; ctor?: true; tv?: number }
```

```ts
// core：brand-ref.ts（新）——名字 = 包 + 命名空间链 + 类型实参键
const builders = new Map<string, () => Record<string, Abs>>();
export function brandRef(name: string, build: () => Record<string, Abs>): Abs {
  return absExact({ k: "brand", name, shape: absUnknown(), ref: true });
}
```

```ts
// 读：member.ts::getRegisteredBrandMember —— 首次需要成员时解析一次，全进程共享
const inner = o.shape.ref ? resolveBrandRef(o.shape.name) : o.shape.shape;
```

```ts
// 键：名字 + 类型实参已是完整身份，成员面不进键
case "brand":
  if (s.ref) return `b:${JSON.stringify(s.name)}${tvKey(s)}`;
  return `b:${JSON.stringify(s.name)}(${absKey(s.shape, seen, rename)})${ctor}${tv}`;
```

```ts
// 收割侧只换出口一行：不再 mapType 全部成员，登记按需构建器
return brandRef(qualifiedName(key, refNs, effective), () =>
  buildInterfaceMembers(ctx, decls, effective, refNs));
```

*语义必须保持*

- 缺键读：解析后槽缺失 ⇒ 与 `absBrandOpen` 同口径 **unknown**（不得折 exact
  undefined，否则 L2 假红）。
- 泛型实参进名字 / 表键：`Box<number>` 与 `Box<string>` 是两条构建器键。
- 键集面（`Object.keys` / `in` / spread）需要键集 ⇒ 解析**这一层**，不递归。
- 无名字的结构类型（匿名对象字面量、联合、映射类型实例）仍按值——体量小；或分配合成
  限定名。
- 磁盘层（`absToHarvestSig`）改「名字表 + 引用」，ABI bump，旧缓存条目作废。

*与预算方案（B）的关系*：B 在根因上加闸（超限折完全不透明），C 去根因（按名持有、
用到才解析）⇒ C 严格更精确；代价是 C 要动 core 三处（形状 / 读 / 键）+ 磁盘 ABI，
B 只动 harvester 出口。

细节（含原型实测数字）见下。

- **`dts-tsc.ts` 的分析输入在大类型上 OOM**（已复现，2026-12-03；原条目「仓库无夹具、
  需补复现」）。`nudo check` / `export --format dts` 对
  `packages/service/src/emit/__tests__/dts-tsc.ts` 在 6.7 GB / 300 s 处 OOM（rc 134）。
  与声明返回的决议逻辑无关：是两层互相独立的根因，任一层都足以让整个文件分析失败。

  1. **harvester 的输出按值大小无界**（主体）。该文件 `import ts from "typescript"`，裸包
     自动 harvest 走 `typescript.d.ts`（588 KB；换成 `import type` 即 1.4 s 正常）。接口实例把
     被引用的实例**整体按值嵌入**，递归簇（`server.Project ⇄ ProjectService ⇄ ScriptInfo`、
     AST `Node` 家族）的路径数逐层相乘：`harvestPackage("typescript")` 产出 180 万个 Abs
     对象（按身份计），`ts` 命名空间 3794 个成员里 96 个的按值路径数超过 100 万。下游三处
     都按值 / 按路径展开：① `instanceFor` 的泛型实例缓存键（**已修**，见 §2.5）；
     ② `absToHarvestSig` 的磁盘缓存序列化（按值、不保共享，65 s 处 OOM）；③ 引擎侧
     `makeSum` → `sumDedupeKey` → `absShapeKey`（关掉磁盘层后采样 94% 在此，500 s / 5.7 GB
     未完成）。
     **原型验证（未落地）**：`instanceFor` 出口加按值路径数预算，超限折 `absBrandOpen` 并计入
     `degraded`——只留 `typescript` import 的同一文件从 OOM 降到 **1.9 s / 0.33 GB**。代价：
     预算 8192 时 277 个接口实例变不透明（含 `Identifier` / `Expression` 等 AST 节点接口），
     32768 时 205 个。落地前要定四件事：预算值；预算进磁盘缓存键（`harvestCacheKey` 现在只
     含 ABI / 包版本 / maxFiles / dtsHash，原型写出的缓存条目会被无预算的进程复用）；超大 env
     是否落盘（预算 8192 下约 44 MB）；降级原因是否需要独立诊断码。结构性方案（未做）：嵌套
     位置的大实例改为按名引用（brand + 名字表）、引擎侧惰性解析成员——直接使用的接口保持
     完整，只切断簇内的按值相乘。
  2. **模块图跟着测试脚手架进 `vitest` 的发行包**（叠加项）。该文件 import
     `src/__tests__/tmp-project.ts`，后者 `import { afterAll } from "vitest"` ⇒ 引擎跟进
     `vitest/dist/chunks/index.*.js`（8501 行，转译体 1.35 MB）并在顶层求值：在第 1 层的
     原型之上另加约 15 s / 2 GB，并报**假** `nudo:module-throw`（`self is not defined`）。
     该 chunk 的 `import { a as commonjsGlobal } from "./index.*.js"` 绑定未解析，
     `typeof commonjsGlobal !== "undefined"` 判成 maybe ⇒ fork 进 `globalObject = self` 臂 ⇒
     推测臂里自由标识符的原生 ReferenceError 被归成程序自身抛。两个待定点：仓库模块里的
     裸包 import 要不要跟进到 `node_modules` 发行包 JS；推测臂内的原生 ReferenceError 是否
     应折成「该臂条件下的建模抛」。

  OOM 让开之后，这个文件还暴露出两条独立的引擎缺口（不在本计划三条边界内，备查）：

  - `Object.keys / values / entries` 不看索引签名槽：`Object.entries({ [k]: v })`
    （`k: string`）的值域丢成 `unknown`（下游 `content.endsWith(…)` 假
    `nudo:entry-may-throw`，即 `tscNoEmitSingle` 那条）；与固定槽混写
    （`{ fixed: "x", [k]: v }`）时值域被固定槽的值顶替（`[string, "x"][]`，错值）。
    10 行即可复现，不涉及 harvester。
  - harvested 包的类型不能作入口域：`import { type CompilerOptions } from "typescript"`
    ⇒ `nudo:annotation-unresolved` 回落 `any`（默认导入 `ts.CompilerOptions` 同）。

### 2.3 入口 / 索引

（无未闭环项；已关闭项见 §2.5。）


### 2.4 检查引擎在自身源码上的成本（本批顺带定位；不属于本计划的三条边界）

本批已落地的部分（类型展开有界、联合宽度上限、依赖图一次分析只组一次、live import
只重读变化的绑定、AST 缓存按字符封顶、装载链深度不再截断、host loader 穿进求值注入、
返回位签名按注解原文压缩）见 changeset，不在此重复。

未闭环：

- **抽象臂里的 `break` / `continue` 丢兄弟臂路径**（已复现，2026-12-03；原条目「定长元组
  `for-of` 带 `break` 丢最后一轮」）。触发条件不是「定长」而是**元素域抽象**（`t:
  [number, string]` / `string[]`）：`x === "a"` 不可判 ⇒ 进抽象臂。复现（引擎 → 原生）：

  - `for (const x of t) { r = x; if (x === "a") break; }`（`t: [number, string]`）：
    `number` → 恒 `string`；
  - `if (x === "a") continue; r = x;`：`-1 #exact` → `number | string`；
  - `let last = null; for (const x of xs) { if (!x) continue; last = x; }`（`xs: string[]`）：
    `null #exact` → `string | null`；`export --format dts` 随之发布 `last<A1>(xs: A1[]): null`；
  - `while` / 普通 `for` 同构同错。字面量元组（`[1, "a"]`）条件逐元素可判、不进抽象臂 ⇒
    与原生一致——这就是先前三种重构「均一致」的原因。

  根因（`exec/runtime/control.ts`）：`$fork` 抽象臂内抛的 `NudoLoopSignal`（`abstract =
  true`）不被 `runForkArm` 接住，原样冒泡出 `$fork` ⇒ **兄弟臂（含隐式 else）没有跑**；
  循环捕获点按确定的 break / continue 收口，只对增长槽位做 prim 域顶宽化（Bug 47/48 的
  `markInterrupted`），兄弟臂路径上换类型的效应与其后的迭代都不可见。`return` 的同构缺口
  已由 loopExits 侧信道收口，循环信号缺同一机制。

  现状：`eval-loop-return-join.test.ts`「抽象臂 break / continue 的兄弟臂路径」的 1 条鉴别力
  对照 + 7 条旗标**已翻绿并摘旗标**（方案 B 落地，2026-12-03）。

  **已落地 · 方案 B（兄弟臂延续）**：

  - 形态：新增 `exec/runtime/loop-leaf.ts` 侧信道（`push/popLoopLeafFrame` /
    `recordAbstractLoopLeaf` / `takeLoopLeaves` / `joinLeafStates`）。`runForkArm` 接住
    `abstract = true` 的 `NudoLoopSignal`：记下 kind / 标签 / **臂退出瞬间的循环携带态**
    （循环驱动的 `pack()` 快照），返回新的 `ForkArm` 变体 `{ kind: "loop" }`，**兄弟臂照跑**；
    `settleForkArms` / `$switch` 把该臂当「无语句位值」。循环驱动在每轮体完成后按标签消费：
    `break` 臂态进**出口 join**、`continue` 臂态进**下一轮迭代头 + 出口 join**。出帧时标签
    不匹配的叶子转发父帧（`outer:` 内层 break 由外层消费）；无循环帧 ⇒ 原样冒泡（标签块）。
  - 结构收益：**转译器零改动**——臂端态本来就写在臂 `finally` 的槽里、`pack` 已能取到信号
    瞬间的活绑定，缺的只是「不冒泡 + 捕获点收口」。原估「隐式 else 恢复为 thunk」不需要：
    兄弟臂路径上的后续语句本来就跑在 fork 之后。
  - `break` 仍是 abrupt completion：`$forOf` 在 break 叶子上照做 `IteratorClose`
    （`return()` 副作用可观测；生成器按已消费下标重放 finalizer），出口态取 close 之后的包。
  - 旧钉调整（编码了「丢兄弟臂 + 盲宽化」）：`check-loop-widen-array-156.test.ts` 的
    `unknown[]` → `{ v: string }[]`；`loop-pack-shadow-soundness.test.ts` 的
    `boolean / widened` → `true | false / exact`。`switch-mutator-arm-isolation` 与 Bug 47/48
    的宽化钉**未变**（definite break 路径行为不变）。
  - 精度口径：抽象条件两侧都活时取 join（可比单次原生运行更宽，**不得更窄**）；`while` /
    `for` / `for-of` 三形态同构，`$switch` 同侧信道。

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
| harvester 泛型实例缓存键在共享 DAG 上指数展开（`typescript.d.ts` 收割 2 GB OOM） | 已修 | `.changeset/harvest-instance-key-bounded.md`；`harvest-dts.test.ts`「泛型实例化缓存键编码实参身份」（main 上 `RangeError: Invalid string length`）；`harvestPackage("typescript")` → 2.6 s / 117 MB。§2.2 第 1 层的序列化与引擎侧两处**未修** |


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

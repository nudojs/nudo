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
| Phase 1 · 注解 AST（语法 → Abs 单点） | 节点折叠是所有类型注解输入的**唯一映射**：源码 AST 注解直接折叠；文本型输入（外部契约文本 / dts 注解原文 / 导入类型表 / 值类型表）先解析成类型节点再走同一个折叠器（正则文本解析器已删；文本 / 节点 parity 钉「文本入口 ≡ 节点入口」）。展开有界（深度 32 / 递归 8 层 / 单声明 128 节点 / 单次映射 32768 节点），截断处是显式 `any` 并以 `nudo:type-expansion-truncated`（info）上屏。`TSType` 种类穷尽（`never` 编译门，未支持种类返回 `undefined`）；一个同文件注解环境工厂 + 一个导入类型扫描器。 | 已交付；**残余 §2.1**（Route A 后源码注解折叠仅服务显式映射工具，见下） |
| Phase 2 · 公共类型决议 | 返回位：有声明注解即发布声明（与 tsc `--declaration` 同答案）；不可解析的类型名落 `nudo:dropped-type-annotation` 台账并回落观测；声明与观测冲突只落信息性 `nudo:return-annotation-mismatch`，不改发布类型；dts 与 guard / standard / zod 共用同一判据；删除 `declarationMorePrecise` 白名单与 `declaredWins`。 | 已交付 |
| Phase 3 · 单一模块/成员面 | `SemanticIndex` 是入口面与符号面的单一事实源：`entries`（名字）与 `entryInfos`（节点 / 语句 / 13 种入口形态 + 结构化 `exported`），另有声明序 / 作用域链 / 出现位 / 导出说明符。check 入口表、service 分析面的函数普查、CJS 对象导出成员派发、dts 导出槽 / 类成员 / namespace 成员、LSP 模块符号表（定义 / 引用 / 文档符号）均只读索引事实。旧普查 `listTopFunctions` / `listClassEntryNames`、形态标签表 `SUPPLEMENTARY_ENTRY_FORMS` 与 LSP 自带的作用域遍历已删。 | 已交付（原 §2.3 残余已全部关闭，见 §2.5） |
| Phase 4 · 门禁（防复发） | `face:matrix` + `lint:hygiene` 孪生规则（第二份类型解析 / 说明符扫描 / 键在场谓词 / 类型渲染 / 注解环境拼装 / 导入类型扫描即红）+ fs-input 清单；迁移期开关、影子双读与缓存键的 `face=` 维度全部删除。 | 已交付 |

> **Route A 口径（2026-12-16）**：默认分析（`check` / `test` / 纯 Abs `export`）剥除并忽略 TS 类型注解；
> 上表 Phase 1/2 的源码注解折叠、返回声明优先与 `nudo:type-expansion-truncated` 只服务显式类型映射工具
> （`ts-type-shape` / `contract --from-dts` / dts 基类建模），不再进入默认分析输入。见
> [`limitations.md`](../limitations.md) §1.4.1。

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
  那条告诫针对的是 `termKey` 的 WeakMap 缓存，不是 shape 键。收割 brand 这一类（唯一有实测
  样本的）已由 §2.2 的 C1 收口（键按身份，不加缓存）；引擎自产值的结构键仍只有间接保证。

### 2.2 harvester 按值展开（外部契约 → Abs；不属于本计划的三条边界）

> 原挂在 Phase 2「声明返回」名下。本节与声明返回的决议逻辑无关：它挡住的是声明返回的
> 夹具 `packages/service/src/emit/__tests__/dts-tsc.ts`——OOM 让这个文件连分析都跑不完，
> 表现为「没有结论」，修掉之后才看得到真正的声明返回差异。Phase 2 已无残余；本节比照
> §2.4 的先例挂在这里，§0 的非目标（不改 Abs 形状）对它不适用。

**现象**（2026-12-03 复现）：只对 `dts-tsc.ts` 跑 `nudo check` / `export --format dts`，内存涨到
6.7 GB 被系统杀掉（rc 134）；把 `import ts from "typescript"` 换成 `import type` 即 1.4 s。
两层互相独立的根因，任一层都足以让整个文件分析失败。

**现状**（2026-12-04，两层都收口后）：`nudo check` **11.0–11.2 s / 1.48–1.50 GB**（磁盘缓存开或关
同值；默认堆上限），`export --format dts` 11.2 s / 1.56 GB，诊断 3 error · 3 warning · 5 info ·
6 fn（此前 4 error：多出的那条是 `vitest` chunk 顶层 `self` 造成的假 `nudo:module-throw`）。
原型 B 的预估是 17 s / 2.3 GB。

**待决策**（均已按建议实施，2026-12-04）：

1. 磁盘层有界序列化（brand-ref + 名字表）——**暂不做**（维持 2026-12-03 建议）。收益仅
   「import typescript 的冷 CLI 进程」约 2 s（实测读 38 MB 级条目 1.32 s 物化），现在只占
   11 s 的 18%；代价是格式重做。触发条件不变：第二个超预算包 / 收割 > 5 s / 用户报冷启动慢。
2. 第 2 层——**已实施「最小回落」**：①包 JS（裸包入口及其相对依赖）的装载失败不再 gate-fatal
   （`RunTranspiledOptions.loadFailureFatal`，`evalPackageJsEntry` 接住抛出并复原装载栈），
   调用方回落 `bareSpecToAbsModules`；两者都没有信息时才恢复 fail-closed（BUG-072）。②包 JS
   源码超过体积预算（默认 256 KB，`NUDO_JS_EVAL_MAX_CHARS` 覆盖）不执行、直接回落声明面。
   实测：import `vitest` 的 3 行文件从 3.15 s / 463 MB / **FAILED** 变可用分析；`dts-tsc.ts`
   从 20.0–20.5 s / 2.67 GB 降到 11.0–11.2 s / 1.48 GB（`vitest` chunk 315 KB 不再转译求值）。
   测试：`abs-modules-graph.test.ts`「package JS entry: throw / size budget fall back…」三条
   （抛出回落 + 非 gate-fatal、超预算回落、小包 JS 仍胜出）。
3. 共享收割单例的跨文件污染——**已实施边界失效**：`core` 记「共享写代数」
   （`markSharedIdentityBrands` / `getSharedWriteEpoch`，缓存 env 的身份 brand 首次被就地写 ⇒
   递增）；会话缓存（eval / 模块图 / harvest / node / subpath / path-env / memo）在每个分析
   入口**读缓存之前**按代数丢弃（`enforceSharedWriteBoundary`，代数没变零成本）。实测回归
   `harvest-to-abs.test.ts`「a write to a harvested value does not leak into the next file's
   analysis」：写文件后读文件仍得 `string | undefined`。**LSP 残余已收口**（2026-12-04）：LSP 的
   按文档缓存（`analysisCache`，条目里是活 Abs）挂 `onAnalysisSessionCachesCleared` 监听整体
   失效，`getCachedOrAnalyze` / `getCachedCheckDiags` / `validateText` 三个读缓存入点在**读之前**
   过边界（`evalAbsModuleGraph` 是第四个）；回归 `nudo-dep-evict.test.ts`「a reader document's
   cached bindings are recomputed from the pristine harvested value」（写走 service
   `analyzeFile`——`validateText` 在写之后还会读一次缓存诊断、自己就把缓存清了，测不出边界）。
   **粒度**：扫的是整个会话缓存集合（eval / 模块图 / harvest / node / subpath / path-env /
   memo），不分档——OSS 语料上 `NUDO_DEBUG_SWEEP=1` 实测**零次**清扫（没有共享写），一次编辑
   风暴最多一次；按缓存细分只增加「失效面漏项」的风险。
4. （**已收口**，2026-12-04）`pnpm run benchmark:oss` + `benchmark:oss:gate` 曾在本机红：
   `@changesets/cli` 的 `dist/getCommitFunctions.mjs` 冷分析 130.6–148 s（基线包络 11 s 级），
   `semver` 的 `internal/trim-comparator-whitespace.js` 12.3 s（基线 2.2 s）。两条独立的引擎
   缺陷，都由 §2.4 的兄弟臂延续（`58f5fbbc`）**暴露**（缺陷本体更早）：
   - **恒真测试循环的出口在体内**：`while (true) { if (抽象) break; 读() }` 的测试在边界门上
     恒 definitely-true ⇒ 延展到具体硬上限 `MAX_CONCRETE_LOOP_ITERS`（1024）。兄弟臂延续之前，
     抽象臂的 `break` 直接把循环收口，体只跑一两轮；之后每次调用跑满 1024 轮，每轮
     `cache.set` 往影子表追加（`SHADOW_BUDGET` 131072 饱和）⇒ fork 收尾逐臂重放影子值：
     `getCommitFunctions.mjs` 单文件 2417 万次追加 / 131 s，92% 在 `shadowJoin` →
     `mapGetEntry`。修法：转译器给恒真测试打 `vacuousTest`（`while (true)` / `for (;;)` /
     `do…while` 的恒真首轮），驱动程序见过**体内抽象出口**后不再延展——与 `while (抽象条件)`
     同口径停在抽象迭代预算（8），出口态照常 join（值域不因此收窄）。出口全具体的恒真循环、
     具体测试循环不受影响（测试钉 1024 / 40 两档）。实测 131 s → **0.6–0.7 s**。
     **2026-12-04 更正（第一版实现有错误精确）**：「体内抽象出口」当时把 return / continue /
     throw 臂也算进去 ⇒ 兄弟臂路径上预算之后的具体出口被丢掉、唯一出口快照被当成精确终态
     （`for (;;) { i++; if (x) return "early"; if (i > 50) break; }` → `8 | "early" #exact`，
     原生 `51 | "early"`；第 9 轮的 throw 整个漏掉）。现在的规则：**只有抽象 break 臂**停抽象
     预算（它的出口态本来就逐轮并进出口 join，延展只是重演）；return / continue / throw 臂
     恢复延展；出口预算截断时对两个 widener 都 `markInterrupted`（窗口之后才开始增长的槽位
     不得钉精确）；延展相另加**增长探针**——某轮写了未知键 Map（抽象态无界增长、fork 收尾
     逐臂重放影子通道）即停延展。
   - **分发路径绕过联合宽度上限**：`distributeSumBinOp` 直接 `abs({k:"sum",members})`，越限
     不截断。`semver` 的宽联合（256 成员，循环出口 join 到上限）参与 `-` 的笛卡尔分发时实测
     产出 **64 010** 个成员（256×256 次成员求值，每个成员一条平均 ~550 字符的结构键 ⇒
     324 MB 字符串；`dedupAbsMembers`/`absKey` 占自耗 41%、GC 17%）。修法：边分发边去重，
     去重后成员数越过 `MAX_UNION_WIDTH` 即停（数值面整体放宽 `unknown#opaque` +
     `nudo:union-truncated`，与 `makeSum` 同一纪律；字符串面先按到顶前缀走 `joinValues` 合成，
     收成 bare `string` 即用它）。上限以内的结果逐字节不变（首现序）。实测 9.4 s → **1.25 s**。
   - **更正此前测量**：「三点实测同值 ⇒ 不是本批引入」是错误测量——`tsx` 走 **dist**（当时
     未重建），worktree 里配 `--config <主仓配置>` 又把 `@nudojs/*` 别名指回主仓 src。正确判据
     是 vitest（解析 src）+ 各提交自带配置的 worktree：`d0ddf310` 的前一个提交 315–483 ms，
     `58f5fbbc` 起 144.6 s / 9.4 s。
5. `vitest` 的 d.ts 面解析不出 hook（`afterAll` / `beforeEach`）——**已修**（2026-12-04）：入口
   BFS 只试 `${spec}.d.ts`，而 tsc 的 `rewriteRelativeImportExtensions` 形态里说明符是
   `./chunks/config.d.HASH.js`（真实文件 `config.d.HASH.d.ts`）⇒ 闭包只有入口一个文件，
   `export { b7 as afterAll } from './chunks/…js'` 的声明目标整个缺席（`env.modules` 为空）。
   现在 `.js/.mjs/.cjs` 映射到同名 `.d.ts`：`harvestPackage("vitest")` 1 → 8 个文件，
   `afterAll` / `beforeEach` / `describe` 等 10 个常见入口名进 globals。具名再导出
   （`export { a as b } from "…"`）仍按 v1 skip 计数——声明名本身已在扁平符号表里，桥接面
   可解析；跨包再导出（`export … from "@vitest/runner"`）不在收割面内（未变）。

**第 1 层 · 收割产物在键 / 序列化消费点上按路径展开（主体）**

*本质*：`instanceFor` 把接口的全部成员按值物化进 brand 内层（`harvest-dts.ts:205` `absBrand`、
终值出口 `:2247`），递归只被「当前展开栈」切断（`absBrandOpen`，`:1868`）。收割面用
`instanceCache` 让同一接口在多处共享同一个 Abs 对象 ⇒ **内存里是 DAG，爆的不是内存**；爆的是
下游「按值走一遍」的键与序列化：

```ts
// packages/core/src/algebra/key/abs-key.ts:136 —— brand 递归展开内层
case "brand":
  return `b:${JSON.stringify(s.name)}(${absKey(s.shape, seen, rename)})${ctor}${tv}`;
// :380 —— finally 里 delete ⇒ 断环但不 de-dup：共享 DAG 按路径重复展开
if (seen.has(a)) return "cycle";
seen.add(a);
try { /* … */ } finally { seen.delete(a); }
```

已测的爆点四处（修前）：① `instanceFor` 的泛型实例缓存键（§2.5）；② `absToHarvestSig` 磁盘
缓存序列化（按值、不保共享，65 s 处 OOM）；③ 引擎侧 `makeSum` → `sumDedupeKey` →
`absShapeKey`（关掉磁盘层后采样 94% 在此，500 s / 5.7 GB 未完成）；④ `makeSum` 去重键的附加面
`identitySuffix`（`objects.ts`；C1 落地过程中由 profile 定位——③ 修掉后它占非空闲 CPU 的
61% / 194 s）。①③④ 已由 C1 收口；② 的序列化本身仍未有界，改为超预算不落盘（见 C1 第 6 项）。
`emitEnvModule` 的 `emitAbs`（`harvest-dts.ts:3541`）同为按值发射，未测。

*最小例子*（实测 2026-12-03：`harvestDts` + `absShapeKey`；访问次数 = 路径栈 DFS，断环、不
de-dup）：

```ts
// demo.d.ts —— ORM 簇（含环）
export interface Db { user: User; repo: Repo; issue: Issue; }
export interface User { login: string; repos: Repo[]; authored: Issue[]; }
export interface Repo { name: string; owner: User; issues: Issue[]; }
export interface Issue { title: string; author: User; repo: Repo; comments: Comment[]; }
export interface Comment { body: string; author: User; issue: Issue; }
export declare const db: Db;

// dia<N>.d.ts —— 菱形链（N=8 为例）：L0..L(N-1) 每层两槽指向下一层，叶子一槽
export interface L0 { a: L1; b: L1; }
// …
export interface L8 { v: string; }
export declare const root: L0;
```

收割出的 `db`——同一批接口被多条路径引用：

```
brand "Db"
└─ inner = obj
   ├─ user  → brand "User"（inner 已 materialize）
   │          ├─ login: string
   │          ├─ repos:    arr → brand "Repo" …
   │          └─ authored: arr → brand "Issue" …
   ├─ repo  → brand "Repo" …
   └─ issue → brand "Issue" …
```

| 例子 | 接口数 | 不同 Abs（按身份） | 按值访问次数 | 根键长 |
|---|---|---|---|---|
| ORM 簇 | 5 | 28 | 79 | 993 |
| 菱形链 N=8 | 9 | 19 | 1,278 | 12,010 |
| 菱形链 N=12 | 13 | 27 | 20,478 | 199,658 |
| 菱形链 N=16 | 17 | 35 | 327,678 | 3,210,218 |

菱形链每加 4 层键长约 ×16（Bug 213 记的「27 层两槽共享 ⇒ `RangeError: Invalid string
length`」未按本夹具复核）。ORM 簇里 `User` 一个名就有 4 个 brand 对象：物化态与递归切断
新造的 open 态并存，同名不同形。

*真实输入*（`harvestPackage("typescript")`，同日）：

| 量 | 值 | 说明 |
|---|---|---|
| 收割 | 2.5 s；按身份 1,808,109 个 Abs | 是分配数，不是路径数：其中 prim 对象 366,842 个；递归切断每次新造一个 open brand |
| `ts` 命名空间 | 直接成员 557；含嵌套命名空间 1,897 | `globals.ts` 与 `globals.default` 是同一张表，不相加 |
| 按值路径数 > 100 万 | 41 / 557（直接成员） | |
| 同名两态并存的接口名 | 41 个，全部非泛型 | `SourceFile` 28,889 个对象、`Node` 4,270 个 |
| brand 当叶子后的按值访问 | 单成员最大 394；557 个成员合计 4,700 | 不下钻 brand ⇒ 键不再随路径增长 |

*定向（2026-12-03）：按名去根因——brand 的键只记身份，成员面不进键。* 落地顺序：
**C1（键）→ 判别实验 → C2（惰性成员，条件立项）**。

出口预算（原方案 B：`instanceFor` 出口按路径数加预算、超限折 `absBrandOpen`）不再是独立方案。
原型能把同一文件从 OOM 降到 1.9 s / 0.33 GB，但预算 8192 / 32768 下分别有 277 / 205 个接口
实例变不透明（含 `Identifier` / `Expression` 等 AST 节点接口），根因仍在。仅当 C1 之后仍有
残余爆点、且对应消费点的修复排期靠后时，再决定是否用它临时止血。

**C1 · brand 键按身份**（内存表示不变：成员面照常物化，值图仍有限）——**已落地（2026-12-03）**。
证据在 `.changeset/brand-key-by-identity.md` 与 `abs-key-unified.test.ts`「brand 身份键：带 qid 的
brand 只按身份取键、不展开成员面」（含就地写屏障四条）、`harvest-dts.test.ts`「声明面 brand 带
身份：结构键不随成员面的引用路径数增长」、`harvest-disk.test.ts`「brand 身份随磁盘往返 + 落盘
预算」、`harvest-to-abs.test.ts`「a nested write in one fork arm keeps both arm states」。下面 1–6
是落地前的设计，与落地不一致的四处：

- 第 4 项之外还有第四个按键消费点：`makeSum` 去重键的附加面 `identitySuffix`（`objects.ts`）。
  它在键后面拼成员面，brand 当叶子后仍按路径展开 ⇒ 对带 `qid` 的 brand 改为叶子（`|q|a:…`）。
- 第 4 项的 `args` 搬运。`substAbsInner` 逐个深替实参，会把实参可达的整张收割图按值拷一遍
  （92,845 次实例化 ⇒ 17.7 s / 2.4 GB 分配；首次判别实验 5:06 / 6.7 GB 的主因）。改为：成员面
  已替过的实参取缓存里的副本；其余实参只在**骨架**（term、非 brand 结构、嵌套 brand 的实参链）
  含被替换的 α 时才深替，否则按引用携带（`absSkeletonHasVar`）。`renameAbs` 同口径。
- 第 5 项的前提（写路径都显式重建 brand）不成立，落地时改成**就地写屏障**。实测：`$set`
  对 brand 是原地改内层对象；fork / pack 快照 `$copy`、`substAbs` / `renameAbs`、generalize
  快照都把 `qid` / `args` 原样带进副本。副本与源生成时逐点相等，之后任一侧的嵌套写让它们
  分叉而键不变——`if (c) { box.meta.note = "A" } else { box.meta.note = "B" }; return
  box.meta.note` 报 `"A"`（原生 `"A" | "B"`）。规则：副本生成点登记源与副本的「身份子树」
  （`tagIdentitySubtreePair`：结构节点以本 brand 为 owner；按引用的内层 brand 记本 brand 为
  外围、不下钻）；就地写屏障（`noteInPlaceWrite`，挂在 `clearStaleTermPred` / `writeInPlace`
  这两个容器就地写的统一收口，另加 brand 成员写与 RegExp 内层槽）沿 owner / 外围链摘身份，
  被摘的 brand 退回结构键。从未被复制的单例没有分叉对象，不登记。显式重建 brand 的写路径
  本来就不带 `qid`。残余不变：被摘身份的大实例仍走结构键。
- 身份在 α 实例化**之后**挂（`instanceFor`）：先挂再替换会让每次实例化都把随手丢弃的
  替换前 brand 与副本各登记一遍身份子树（收割 3.0 s → 8.3 s）。收割侧泛型别名的实例化
  副本**不带身份**（`substAbsDroppingIdentity`）：它与同名同实参的物化态单例互为同键
  孪生，而别名实例化数以万计、无法逐个登记；副本退回结构键——只展开别名自己的成员面，
  物化态是叶子。
- **残余已闭合（同一轮）**：孪生不只来自副本点——磁盘按值读回会把原本共享的实例拆成多个
  同键对象，同一个包从不同目录各收割一次（进程内缓存键 `fromDir::pkg`）也会。规则补成
  **「身份 ⇒ 已登记」对整张图成立**：env 离开收割器时全量登记（`tagIdentitySubtrees`，
  内存收割传 `instanceCache.values()`、磁盘读回传物化出的 brand 列表），随后任何就地写
  都沿登记摘身份。实测代价：`dts-tsc.ts` 20.0–20.5 s / 2.67 GB（+0.4 s，+2%）；38 MB /
  2.4M 节点的 `@types/node` 条目读回 +0.18 s（物化 1.32 s 中）。测试：`harvest-disk.test.ts`
  「按值读回的同键对象已登记」、`harvest-dts.test.ts`「同一份声明收割两次…」、
  `harvest-to-abs.test.ts`「stays distinct from another instantiation」（冷 + 热两条路径）、
  `abs-key-unified.test.ts`「环境级登记」；关掉两处登记 ⇒ 前三条红。
- **同一批取证里发现的独立缺陷（C1 之前就有，按代码核对 `49ea27dd`：原地写路径与缓存键都早
  于 C1；未在父提交上重跑）**：注入的收割单例在引擎里按引用共享，`$set` 原地写直接落在缓存
  对象上 ⇒ **同一进程里后分析的文件看到先前文件的写**。实测：`w.ts` 写 `box.meta.note =
  "A"`，随后同进程 `r2.ts` 的 `readIt() => "A"`（单独分析是 `string | undefined`）。LSP 会话
  因此有跨文件污染。与身份键无关，另立条目。

1. *形状*（`core/src/algebra/abs.ts:109`）加两个可选字段，只有收割产物带：
   ```ts
   | { k: "brand"; name: string; shape: Abs; ctor?: true; tv?: number; qid?: string; args?: Abs[] }
   ```
   - `name` 不动：它是展示名（`shapeToStringB`）、名义 `leq` 的比较键（`leq.ts:442`）、内建 /
     类值的匹配键（`member.ts` 的 `classNameOfValue(o) === o.shape.name`、`builtinOwnerOf`），
     限定名不得塞进去。`tv` 是 Date 的时间值，与类型实参无关。
   - `qid` = 包 + 命名空间链 + 声明名（收割侧 `qualifiedName`，**待新增**）。同一收割上下文里
     `qid` + `args` 相同即同一实例（`instanceCache` 保证）。
   - `args` = 类型实参，**必须结构化**。泛型返回 `f<T>(…): Box<T>` 的 α 替换靠 `substAbs` 走进
     成员面：实测 `wrap<T>(x: T): Box<T>` 的 `value` 槽是 `var T`，`substAbs(T→number)` 后是
     `prim number`。实参只编码进名字串 ⇒ 替换断在 brand 边界 ⇒ 读回未绑定 α（Bug 813 的 L2
     假红）。
2. *收割出口*（`harvest-dts.ts` `instanceFor`）：只有终值出口（`:2247`）挂 `qid` + `args`
   （= `effective`）。递归守卫出口（`:2155`）保持 open 态、不挂——open 态与物化态必须不同键，
   否则 `makeSum` 去重会把 open 态并进物化态（或反之）。调用点 `:2634`
   （`slotsOfAbs(instanceFor(…))`）、`:1418`（实例面进导出表）、`:1353`（`declare class` 的
   实例面）直接消费成员，行为不变。
3. *键*（`abs-key.ts:136`；`confDigest` 同口径）：
   ```ts
   case "brand": {
     const ctor = s.ctor ? ";ctor" : "";
     const tv = s.tv === undefined ? "" : `;tv:${s.tv}`;
     if (s.qid !== undefined) {
       const args = (s.args ?? []).map((a) => absKey(a, seen, rename)).join(",");
       return `b:${JSON.stringify(s.qid)}<${args}>${ctor}${tv}`;
     }
     return `b:${JSON.stringify(s.name)}(${absKey(s.shape, seen, rename)})${ctor}${tv}`; // 用户类 / 内建 brand 不变
   }
   ```
4. *搬运*：`args` 是 Abs 字段，逐 kind 显式重建 brand 的位置要显式带上它——`substAbsInner`
   （`hof.ts`）、`snapshotAbs`（`hof.ts:36`）、`dts-widen.ts:157`、`harvestSigToAbs`
   （`harvest-json.ts:421`）。深拷贝 `copyWithMemo`（`exec/runtime/containers/obj.ts:408`）用
   `{ ...s }` 展开 shape，自动携带，`args` 元素按引用共享。漏一处 ⇒ 那条路径上的副本退回
   结构键，爆炸在副本上重现。
5. *派生 brand 不带 `qid`*（健全性前提）：内层被改写的 brand 不得与原型同键，否则 `makeSum`
   去重会把「写了 `foo` 的 `SourceFile`」并回 `SourceFile`。现有写路径都是显式构造
   `{ k: "brand", name, shape: inner }`（`$set` `member.ts:2345`、`$del` `members.ts:1653`、
   访问器安装 `descriptor.ts:1026`、类嫁接 `super.ts:89`），自动满足；新增的 brand 重建点必须
   沿用。已知残余：对大收割类型值的写产生的派生 brand 仍走结构键（与现状相同，未修）。
6. *磁盘层*：`absToHarvestSig` 的 brand 分支对带 `qid` 的 brand 改写引用
   （`{ k: "brand-ref", qid, args }`）+ 名字表（每个 `qid` + `args` 键落一层成员），ABI bump；
   `emitAbs` 同理。规模线性但不小：`typescript` 实测 92,845 个 brand 实例 / 1,734,416 个成员槽，
   几乎等于整张图 ⇒ 待决策 1。
   **落地时未做** brand-ref + 名字表：磁盘格式只透传 `qid` / `args`（否则缓存命中丢身份），
   ABI v16；落盘前按路径节点数设预算（`MAX_HARVEST_DISK_SIG_NODES = 2^22`，高于缓存里出现过的
   最大条目 `@types/node` 2.41M；按对象身份 memo 的饱和计数，病态包几十个节点内即判超限），
   超限整包不落盘。`typescript` 超限 ⇒ 不落盘，冷 == 热。

*C1 的依据与边界*

- 四个已测爆点都是键 / 序列化消费点；brand 当叶子后 `ts` 直接成员的最大按值访问是 394。
- **判别实验**（对 `dts-tsc.ts` 跑 `nudo check`，`NUDO_DEPS_CACHE_DIR=off` +
  `NODE_OPTIONS=--max-old-space-size=6144`，2026-12-03）：

  | 轮次 | 结果 | profile 定位到的下一个消费点 |
  |---|---|---|
  | 修前 | rc 134（6.7 GB 被杀） | — |
  | C1 第 1–3、5 项 + `args` 逐个深替 | 跑完，5:06 / 6.7 GB | `identitySuffix` 194 s（非空闲 CPU 的 61%）；`substAbsInner` 11.6 s |
  | + `identitySuffix` 叶子 | 38 s / 5.0 GB | `instanceFor → substAbs` 17.7 s / 2.4 GB 分配（`args` 深替） |
  | + `args` 骨架判定 | 19 s / 2.7 GB | 无单点，见下 |
  | + 就地写屏障（健全性，见 C1 落地记录） | 19 s / 2.7 GB | 中途 24–26 s：身份先挂再替换、别名副本逐个登记；两处改掉后回到 19 s |
  | + env 级登记（「身份 ⇒ 已登记」对整张图成立） | 20.0–20.5 s / 2.67 GB | 无单点；env 级登记 0.35 s |
  | + 包 JS 回落 / 体积门（推荐 2）+ 会话缓存边界（推荐 3） | **11.0–11.2 s / 1.48 GB** | 无；剩余 = typescript 收割约 3.5 s + 分析主体 |

  上表最后两轮之前的 profile（采样 20.3 s）：`runTranspiled` 8.3 s（第 2 层，vitest 发行块）；
  `harvestPackage` 3.7 s（含 env 级登记）；`maskCommentsAndStrings` 2.3 s；GC 2.0 s；
  `substAbsInner` + `substShape` 1.3 s；身份子树登记合计约 1.3 s（副本点 0.85 s + env 级
  0.35 s + 登记本体）。最后两轮之后那一项 8.3 s / 约 2 GB 整个消失（chunk 不再转译求值）。
  分配侧（屏障之前的采样，558 MB）：收割期 `instanceFor → substAbs` 407 MB——小接口的 α
  实例化每实例约 4.4 KB，与修前同量级，不是键。
  **结论：C1 落地、C2 不立项**——这个夹具上已无键类爆点；剩余成本是收割期实例化分配与
  分析主体，都不是惰性成员要解的问题。
- 磁盘层（默认缓存目录）冷 11.0 s / 热 11.1 s：`typescript` 超预算不落盘，两轮都是冷收割。
  38 MB / 2.4M 路径节点的 `@types/node` 条目读回：`JSON.parse` 0.38 s + 物化 1.32 s（其中
  env 级登记 0.18 s）。`export --format dts` 11.2 s / 1.56 GB，产物含 `ts.CompilerOptions` 实参类型。
- §2.1 引的「缓存路线冷启动 13.3 s → 21.6 s」不适用于此：`abs-key.ts:50-52` 那条针对的是
  `termKey` 的 WeakMap 缓存，C1 不加缓存。

**C2 · 惰性成员**（条件立项：仅当判别实验显示 C1 之后仍有非键类爆点。**判别实验的结论是不
立项**——以下五项是立项前提，保留备查；日后若出现新的按值遍历器爆点，从这里起算）

成员面不进内存，brand 只记身份，首次读取时解析一层。`qid` / `args` 与键沿用 C1（ref 与否同
键）。收割出口改为登记构建器（`buildInterfaceMembers` **待抽取**——成员构建循环现在内联在
`instanceFor` 里）：

```ts
// core：brand-ref.ts（新）
export function brandRef(qid: string, args: Abs[], build: (args: Abs[]) => Record<string, Abs>): Abs;
// 读：首次需要成员时解析一层，结果按 (qid, args) 共享
const inner = o.shape.ref ? resolveBrandRef(o.shape) : o.shape.shape;
```

同一个 `db`：

```
brand "Db"（ref，内层待解析）                      ← 内存里 1 个节点
名字表（按需解析）：
  "Db"      → { user: ref "User", repo: ref "Repo", issue: ref "Issue" }
  "User"    → { login: string, repos: arr(ref "Repo"), authored: arr(ref "Issue") }
  "Repo"    → { name: string, owner: ref "User", issues: arr(ref "Issue") }
  "Issue"   → { title: string, author: ref "User", repo: ref "Repo", comments: arr(ref "Comment") }
  "Comment" → { body: string, author: ref "User", issue: ref "Issue" }
```

读 `db.user.login` 时解析 `User` 一次；再读 `db.issue.author.login` 走同一份。

立项前必须补齐的五项——缺任何一项都会引入静默降级或精度回退：

1. *读点收口*。core 非测试源码有 116 处直接读 `.shape.shape`（45 个文件）；原草图指定的读点
   `exec/runtime/containers/member.ts:1259` `getRegisteredBrandMember`（模块私有）所在的 brand
   读链上就有 6 处（`:1203 / 1266 / 1299 / 1347 / 1417 / 1897`）。`ref` 的内层是 `unknown`，这些点
   会静默降级，违反 §0 的「不再静默变 `unknown`」。涉及：写（`member.ts:2345`、
   `members.ts:1653`、`arr-index.ts:422`）、成员性（`members.ts:396`）、枚举与展开
   （`spread-rest.ts:70`、`object/methods.ts:1403`）、解包循环（`builtins/shared.ts:25`
   `peelBrand`、`collections.ts:721/887`、`scan/path-projection.ts:21`）、赋值（`leq.ts:300`：
   目标 obj ⊑ 源 brand 要求内层是 obj，否则直接 `fail`）、env 合并（`env-loader.ts:710`：两个
   ref 合出无 ref 的 brand，成员全丢）。要么逐点改走单一解析入口，要么首次触达即物化且此后
   不再变回。
2. *值图从有限变无限*。今天的递归切断保证收割值是有限图（`absBrandOpen` 注释，
   `harvest-dts.ts:1868`）；C2 之后只带路径栈断环的枚举类消费者（JSON 视图、dts 面、
   guard / zod 生成、LSP 补全）不再有终止保证 ⇒ 需要护栏清单 + 验收用例。构建器键含实参，而
   递归守卫按名切断（`instanceFor` `:2150-2155`，`cacheKey` 不含实参）⇒
   `interface A<T> { next: A<A<T>> }` 每次解析都产生新键，需要名字级终止条件。
3. *精度面整体移动*。`typescript.d.ts` 的 41 个同名两态接口在 C2 之后全部可解析 ⇒ 依赖收割
   类型的产品面精度整体上移。要安排一次全量基线复核（examples / oss 语料 / LSP），不能当
   局部修复验收。
4. *注册表生命周期与磁盘路径*。「全进程共享」不成立：构建器闭包捕获 `ctx`（整份 d.ts 的 TS
   AST），进程级 Map 在 LSP 里按包 × 版本常驻，同包不同 `knobs` / `maxFiles` 的两次收割会
   串台，`clearHarvestCache` 也不清它 ⇒ 注册表挂 `HarvestedEnv` 的生命周期。磁盘路径没有
   `ctx`，惰性只能做到「每个名字一层」，规模同 C1 第 6 项；实参指纹若沿用 `absFingerprint`
   给大实参的对象身份号（`#obj<n>`，进程内）则不可序列化 ⇒ 需要跨进程稳定的实参键。
5. *语义*。缺键读与 `absBrandOpen` 同口径 unknown（不得折 exact undefined，否则 L2 假红）；
   键集面（`Object.keys` / `in` / spread）解析这一层、不递归；无名的结构类型（匿名对象字面量、
   联合、映射类型实例）仍按值——`typescript` 上实测体量小（见上表）；名字解析不到（名字表
   缺项、注册表已清）必须落 `degraded`，不得静默成空对象。

C2 的收益是根除「未来新增的按值遍历器」这一类漏网点（Bug 213 之后已是第三次），并让收割端
不再预建 180 万个对象；代价是上面五项。C1 不动读路径、不改值图。

**第 2 层 · 模块图跟着测试脚手架进 `vitest` 的发行包**（叠加项）——**已收口（2026-12-04）**

`dts-tsc.ts` import `src/__tests__/tmp-project.ts`，后者 `import { afterAll } from "vitest"`
⇒ 引擎跟进 `vitest/dist/chunks/index.*.js`（8501 行，转译体 1.35 MB）并在顶层求值，顶层引用
`self`。实测两种形态：被分析文件**自己** import `vitest` ⇒ 整个分析 `analysis failed`（3 行
文件 3.15 s / 463 MB / FAILED，「module evaluation failed ×1 — self is not defined」）；经嵌套
文件导入（本夹具）⇒ 失败被收成诊断，但这一层曾是 `runTranspiled` 8.3 s（采样 20.3 s 的 41%，
其中解析 + 转译约 6.7 s）、约 2 GB。

闭环方式（`service/src/abs-modules-graph.ts`，见「待决策 2」）：**包 JS**（裸包入口及其相对
依赖，`pkgJsDepth > 0`）①装载失败非 gate-fatal（`run.ts` 的 `loadFailureFatal`）——由
`evalPackageJsEntry` 接住抛出、复原装载栈，调用方回落 `bareSpecToAbsModules`，两者皆无信息时
才恢复 fail-closed；②源码超过体积预算（默认 256 KB，`NUDO_JS_EVAL_MAX_CHARS`）不执行、直接
回落声明面。实测：`vitest` 的 315 KB chunk 不再转译求值，`dts-tsc.ts` 11.0–11.2 s / 1.48 GB
（此前 20.0–20.5 s / 2.67 GB），假 `nudo:module-throw` 消失。

- *跟进裸包不是待定点*。Bug 240 / A3 已决定裸包成边、有可执行入口就走求值而不是 harvest stub
  （`analyzer-module-load.ts:124`、`resolve-npm.ts:489`）——本批只加**回落与体积门**，小包
  JS 优先的默认不变（`abs-modules-graph.test.ts`「under the budget the JS entry still wins」）。
- *假 `module-throw` 的建模缺口仍在*（与本层修复正交）。该 chunk 的 `import { a as
  commonjsGlobal }` 绑定未解析 ⇒ `typeof commonjsGlobal !== "undefined"` 判成 maybe ⇒ fork 进
  `globalObject = self` 臂（`index.CZzC1gGg.js:6 / 2511 / 2519`）⇒ 推测臂里自由标识符的原生
  ReferenceError 被记成程序自身抛。处置方向：推测臂内的未绑定自由标识符 ⇒ 该臂结果
  unknown，不记抛。`commonjsGlobal` 在兄弟 chunk 有导出（`index.D0heQG4v.js:1318`），
  「未解析」的原因未证实 ⇒ 先补 6 行夹具，把「别名导入解析失败」与「整块加载失败」分开。

**OOM 让开之后暴露的两条引擎缺口**（不在本计划三条边界内）

- `Object.keys / values / entries` 不看索引签名槽——**已修（2026-12-04 批 3；台账 BUG-468）**：
  obj 臂改为「`shape.index !== undefined` ⇒ 键集无界、永不折 exact / 字面量元组」，
  `values` / `entries` 的元素域 = 已知固定槽值域 ∪ `index.value`（此前 `{ [k]: v }`
  丢成 `unknown`、`{ fixed: "x", [k]: v }` 被固定槽顶替 = 错值）。固定槽仍经
  `readProperty`（getter 恰求值一次）。写侧补齐：`$idxSet` 的抽象键臂与 `$setKey`
  同口径写 `index.value`（`const o = {}; o[k] = v` ⇒ `Object.values(o)` 是 `v[]`）。
  判据**不能**依赖 `keySetIncomplete`：声明域播种（`let x: Record<string, number>`）带
  `index` 但不带该标记，只看标记会折 exact 空元组。测试：
  `object-computed-key-keyset.test.ts`「索引签名槽…」（6 条：抽象键 / 固定槽混合 /
  声明域播种 / getter 一次 / 无 index 对照）+「写累积的索引域：任意键读并
  undefined；声明索引签名保持存在语义」（1 条）。**残余**：`Object.assign` 不复制
  `src.index`；代数 spread 两侧都有 index 时只取 `over`；计算键写的 `index.key` 恒
  `unknown`；for-in / `getOwnPropertyNames` 键面未改（保守）。
  **性能**：写累积索引域进入对象身份键（`absKey` / `identitySuffix` / 纯值键）后，
  `@changesets/cli` 冷分析 12.0 → 20.9–22.0 s（值域封顶 8 成员、读投影按值域身份
  缓存之后；封顶前 35.7 s）⇒ 信封重播种 #4（24.2 s，见 `benchmark/oss/baseline.json`
  的 note）。残余候选：索引域旁表化（不参与身份键）可再降约 8 s，代价是 copy / join
  需要新的迁移语义。
- harvested 包的类型不能作入口域——**已修（2026-12-04 批 3；解析面）**：名字表采集下钻
  `declare namespace`（限定名 `X.Y` / `A.B.C`），文件级 `export = <ns>` 把目标命名空间的
  直接成员摊平为短名；默认 / 命名空间导入按「`export =` 目标命名空间 + 成员」解析限定
  类型名（`import tslib from "pkg"; tslib.inner.Deep` 同），局部别名与命名空间异名也成立。
  `import { type CompilerOptions } from "typescript"` 与 `import ts from "typescript";
  o: ts.CompilerOptions` 不再报 `nudo:annotation-unresolved`。测试：合成包夹具
  （`declare namespace pkg {…} export = pkg`，core 4 条 + CLI 5 条）。实测真
  `typescript.d.ts`（588,452 字符）：冷解析 + 三表采集 234 ms / heap +14.0 MB（暖 0.07 ms）；
  `CompilerOptions` 的入口域因索引签名展开整个 TS AST 图超 32,768 节点预算 ⇒
  `any #exact type-truncated(budget)`（既有有界展开口径，不是 unresolved）。
  **残余**：LSP 的 `checkSource` 仍不传 `annotationEnv`（IDE 面 CLI 绿 / IDE 红）；
  `export = A.B`（成员访问形态）不摊平；字符串名环境模块不下钻；无 `type` 修饰的
  具名值导入（`import { Options } from "pkg"` 直接用 `o: Options`）未采集。

### 2.3 入口 / 索引

（无未闭环项；已关闭项见 §2.5。）


### 2.4 检查引擎在自身源码上的成本（本批顺带定位；不属于本计划的三条边界）

本批已落地的部分（类型展开有界、联合宽度上限、依赖图一次分析只组一次、live import
只重读变化的绑定、AST 缓存按字符封顶、装载链深度不再截断、host loader 穿进求值注入、
返回位签名按注解原文压缩）见 changeset，不在此重复。

**已关闭**（2026-12-04 复核：三形态 CLI 输出 `number | string`、`undefined | number | string`、
`null | string`——原生路径全部在内，宽于原生但不再丢臂）：

- **抽象臂里的 `break` / `continue` 丢兄弟臂路径**（2026-12-03 复现；原条目「定长元组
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
  - 2026-12-04 复核（批 1 循环出口规则落地后）：`t: [number, string]` 的
    `r = x; if (x === "a") break` → `number | string`、`if (x === "a") continue;
    r = x` → `undefined | number | string`、`xs: string[]` 的
    `if (!x) continue; last = x` → `null | string`（原 `null #exact`）；
    均为 sound（含全部原生路径），残余只是比单次运行宽——不再是丢臂缺口。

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
| harvester 泛型实例缓存键在共享 DAG 上指数展开（`typescript.d.ts` 收割 2 GB OOM） | 已修 | `.changeset/harvest-instance-key-bounded.md`；`harvest-dts.test.ts`「泛型实例化缓存键编码实参身份」（main 上 `RangeError: Invalid string length`）；`harvestPackage("typescript")` → 2.6 s / 117 MB。第 1 层的其余键类消费点见下一行 |
| 收割 brand 的键按路径展开成员面（引擎侧联合键 / 去重附加面；`dts-tsc.ts` 的 `nudo check` 6.7 GB 被杀） | 已修 | `.changeset/brand-key-by-identity.md`；`abs-key-unified.test.ts`「brand 身份键」、`harvest-dts.test.ts`「声明面 brand 带身份」、`harvest-disk.test.ts`「brand 身份随磁盘往返 + 落盘预算」；`nudo check packages/service/src/emit/__tests__/dts-tsc.ts` → 19 s / 2.7 GB。磁盘序列化仍未有界：超预算不落盘（§2.2 待决策 1） |
| 恒真循环出口规则（第一版）把 return / continue / throw 臂也算作「抽象出口」⇒ 错误精确 | 已订正 | `.changeset/fix-19-open-items-batch7.md`；只有抽象 **break** 臂停抽象预算，其余臂恢复延展（`51 \| "early"` 精确）；预算截断对双 widener `markInterrupted`；延展相加「未知键 Map 写入」增长探针。`eval-loop-return-join.test.ts` 重写（fork 计数 + 4 个变异体各自杀对应测试）；`@changesets/cli` `getCommitFunctions.mjs` 仍 <1 s |
| sum 成员路径上的抛出中止整个读取 / 调用（`n.a`（`undefined \| {a:1}`）报「恒抛、永不返回」；顶层同形态中止模块装载） | 已修 | `.changeset/fix-19-open-items-batch7.md`；`evalSumMembers`（`exec/runtime/sum-parts.ts`）同时供 `$get` 的 sum 分派与 `$call` 的 union 分派：抛出载荷进 throw 出口、值只 join 未抛成员、全抛才再抛 join。`eval-fallback.test.ts`「sum 成员路径上的抛出：出口而非中止」（5 条） |
| 模块装载期的 soft may-throw 被记到触发（重）装载的那次函数入口收集域（假 `nudo:entry-may-throw`，文案是别处的成因） | 已修 | `.changeset/fix-19-open-items-batch7.md`；单一收口点 `runTranspiled`：模块体（含依赖图内各模块）求值开独立 may-throw 会话（`runWithMayThrowSession`，与实例桥同口径）——`check-may-throw` 的 L2 收集域 / generalize / service entry 求值里首跑的根模块装载都不外泄装载期 soft 效果；`diagnostics.test.ts`「模块顶层的可能抛不中止装载，也不记到函数入口名下」、47 个含 `setMayThrowCollector` 的测试文件全绿 |
| 顶层求值被抛出中止时全文件降 unknown、零诊断 | 已修（warning 面） | `.changeset/fix-19-open-items-batch7.md`；`nudo:module-eval-aborted`（warning；成因 `throws <payload>` 经 `runWithRootLoadFailureSink` 作用域化 sink 取，`tryRunEval` 公开签名不动）+ `CHECK_FACE_DIAG_CODES` 白名单 + 术语表锚点（en/zh）。`diagnostics.test.ts`「顶层求值被抛出中止 ⇒ nudo:module-eval-aborted」 |
| 模块初始化期直调**依赖函数**的确定抛（vitest 类测试文件整文件 unknown、零诊断；真因是依赖生命周期状态未建模而非 globalThis 读） | 已修（吸收 + 调用点 warning） | `.changeset/fix-19-open-items-batch9.md`；`$callNamed` 仅在「被调者是注入模块表的值 + 模块体执行期（`algebra/diagnostics/module-init.ts`）+ 无用户 try 帧」时吸收 NudoThrow：结果 `unknown`、载荷进 throw 出口、`nudo:top-level-call-throws`（warning，调用点行列）。CLI：`add.test.js` 从「导出全丢」恢复到 `add(a: any, b: any) => number \| string` + 一条 `describe() at L7 threw TypeError` warning；用户代码自身确定抛 / 句法必抛 / 原生异常照旧。测试：`eval-fallback.test.ts`（3 条）+ `diagnostics.test.ts`（node_modules 夹具） |
| deps 磁盘缓存无上限、键含绝对路径（本机 4718 条 / 529 MB；`@types/node` 同版本 ×15；夹具孤儿 `util` ×2154） | 已修 | `.changeset/fix-19-open-items-batch7.md`；`dtsClosureHash(Detailed)` 的标签相对包根并排序 ⇒ 跨检出 / worktree / 项目命中；`NUDO_DEPS_CACHE_MAX_MB`（默认 256 MiB）写后 FIFO 淘汰（刚写不淘汰，扫描按根 memo）+ `harvest-disk.test.ts`（跨目录命中 / 淘汰两条）；测试套件 `NUDO_DEPS_CACHE_DIR` 指向 `node_modules/.cache/nudo-deps-test` |


### 2.6 残余（2026-12-04 第二批；批 2 / 批 3 已落地）

- **fork 臂内被调函数对外层状态的写**——**已修（2026-12-04 批 2；别名 / 成员 / 遮蔽边界同日补齐）**：
  转译层新增作用域函数表 `scopeFns`（`TranspileOptions`；函数体 / 模块顶层边界
  经 `mergeScopeFns` 计算：继承外层、扣除本层遮蔽名、并入本层含嵌套块的
  `function` 声明与 `const|let|var 名 = 函数表达式`）。`collectForkBindingNamesScoped`
  在臂内自由写之外沿臂内被调函数展开其自由写（传递、环截断、展开预算 64；
  IIFE 被调者的函数体一并展开），7 个 fork/pack 发射点（if / 函数体早退 if /
  switch / 短路与三元 / 对象 setter / 类 setter）与分析剥离谓词同源切换。
  `let n = 0; function set() { n = 5 } if (x) set(); return n` → `5 | 0`（原 `5 #exact`）。
  **①别名被调**：`collectFunctionDecls` 两遍登记（先提升全部 `function` 声明，
  再按源码序处理声明符），`const g = set`（含传递 `const h = g`）登记为**同一函数
  节点**；目标不在本层表内时先记 `@alias:<名> → 目标名` 标记，`mergeScopeFns`
  在合并外层表后按标记解析（传递别名迭代解开、悬空目标保留标记键永不命中）。
  **②成员被调**：`const o = { set() {…} }` / `{ set: function () {} }` / `{ set: () => {} }`
  登记表项 `o.set`（静态键；计算键 / spread / getter / setter 不收），
  `collectCalleeTargets` 对非计算成员被调收 `${object}.${property}`；本层重声明
  `o` 时 `mergeScopeFns` 把 `o.*` 一并扣除（否则会解析到外层对象的同名方法）。
  **③遮蔽边界（边界访问器）**：被调方写的是它**声明作用域**的绑定；fork 语句位于
  重声明同名绑定的词法边界之内时，按源名快照取到的是内层绑定 ⇒ 真正的绑定既没
  快照也没在臂入口回滚。修法：`边界自己声明 ∩「边界子树里 fork 臂经被调展开写到
  的名字」∩「外层确有同名绑定」≠ ∅` 时，在边界**外侧**生成访问器
  `const __nudoAccN_n = [() => n, (v) => { n = v; }]`（块边界 = 紧贴花括号外侧；
  循环体 = 循环语句外侧，因为体语句被摊平进 `$for` 回调；嵌套函数边界 = **包含该
  函数的语句表顶部**——`function` 提升，紧贴函数声明之前会被同表更早的调用撞
  TDZ）。`TranspileOptions.forkAccessors`（名字 → 此处可见的访问器列表）逐层累积；
  fork 站点为每个「仅经被调展开写到的名字」的**每个可见访问器**各加一个槽
  （基线 `const __fk0_x = $copy(acc[0](), memo)`、臂入口 `acc[1]($copy(__fk0_x, memo))`、
  臂尾 `__fk1_x = acc[0]()`、回写 `acc[1](<join>)`，沿用 `$rebindable`/`$syncLive`
  口径）；不知道被调到底写哪一层就全收（过近似 sound）。无访问器槽时三个共享
  helper 的产物与改前**逐字相同**。已覆盖边界：独立块、循环体（for / for-in /
  for-of / while / do-while）、switch case 体、嵌套函数体。
  **fail-closed 兜底**：仍有「被调方写的名字被外层边界遮蔽且无访问器」的形态
  （catch 形参、setter 形参、模块顶层嵌套函数等未覆盖边界）⇒
  `collectForkBindingNamesForEmit` 抛 `NudoUnsupportedError("fork-callee-shadowed:<名>")`
  ⇒ 模块降 unknown + `unsupported:*` 回落观测（**不输出错值**）。
  测试：`fork-join-bindings.test.ts`「fork 臂内被调命名函数的写」（16 条：别名 /
  成员三形态 / 四类遮蔽边界 / 臂内遮蔽对照 / 被调声明在遮蔽块内对照 / 被调声明在
  外层而臂内块另声明同名的对照（协议在语句外快照）/ catch 形参
  fail-closed）+ 差分语料 `batch23-fork-callee-shapes`（8 条）+ 产物内部名卫生
  白名单新增 `__nudoAcc<序号>_<名字>`。
  **2026-12-17 Phase 3 更新**：fork/switch/if/早退/短路/三元/可选链的静态写集
  已收窄为**词法闭包绑定重绑**（`collectFreeAssignedNamesLexical`）：成员链根、
  有状态方法接收者与被调仅写堆不再进快照槽/alias 槽/访问器候选/`scopeFns` 展开，
  纯堆变异由模型 B heap transaction + COW 隔离；逃逸写者捕获分析改 lexical 口径，
  动态不可追踪被调写捕获词法绑定仍 fail-closed。host function `prototype`/expando
  落稳定 facade Abs 并返回供根重绑（facade 经 `markHeapShared` 纳入 heap
  transaction 基线/回滚/合并），brand inner 写就地，`invokePropertyValue` 支持
  可调用 union 属性值；模块 import 根成员写经 `forkMemberRootNames` 保留绑定
  快照隔离共享注入值；可选 delete 与隐式 else 守卫移除不必要的根重绑槽。循环
  pack/unpack、generator capture/restore、setter 别名回收仍保留 full 写集 +
  alias 展开。残余：单层成员逻辑赋值 `||=`/`??=` 仍需类型窄化根槽；共享 import
  根成员写仍保留快照；见 `store-passing-evaluation.md` §1.3。
  **Phase 4 评估（2026-12-17）**：词法绑定 cell 化暂缓（见
  `store-passing-evaluation.md` §1.4.1）。**残余收口（2026-12-18）**：
  OPAQUE 迭代器/生成器经 `iter-transaction.ts` fork 臂捕获/恢复/合并；
  import 别名/形参共享模块值经顶层注入图写 observer 快照/恢复；宿主全局
  prototype 写与懒身份缓存已差分修复；单层逻辑赋值改原地槽窄化、死表/死
  选项清理与 analyze/emit 矩阵测试已落地。**2026-12-18 续作**：新增
  `unsupported-reason-stats.ts` + `scripts/scan-unsupported-reasons.ts`
  （默认语料 10 包/61 文件：3 warnings / 9 local events / 0 fallback / 2 文件
  受影响，shadow-scope 精度修复消除 p-limit 的 fork-callee-shadowed；扩展抽样
  77 warnings / 1041 local events，全部 fork-dynamic-callee，仍支持 Phase 4 暂缓）；`pendingPromiseWaiters`/`genSuspendTables`/
  迭代器元数据迁入 heap codec，`match-iter` 闭包/用户 iterable 分流 fail-closed
  并深拷贝合并 `genDeferred`，`yield*`/用户迭代器 fork 回归补齐。剩余仅
  直接 user `.next()`/宿主闭包、进程全局 Promise 微任务队列与未注册缓存型
  次级表；Phase 4 相关统计见 `store-passing-evaluation.md` §1.4.1。
  **新残余（仍 unsound / 不在本口径内）**：写外层**词法绑定**的动态被调
  （`let g = c ? set : other`）、`.bind`、经参数传递的回调、对象别名
  （`const p = o; p.set()` 且被调写闭包变量）、`this.set()`、多级成员链、
  类实例方法、成员表项在 `let o = {…}` 之后被重赋值，以及上列未覆盖的遮蔽
  边界（这些走 fail-closed 而非错值；纯堆变异已由 heap transaction 覆盖；
  模块顶层嵌套函数体的遮蔽同样未覆盖访问器）。
- **运行时副作用兜底**：同一批里 `runTranspiled` 的模块装载效果隔离已覆盖
  「装载期被调函数写」的收集域面（见 §2.5）。
- **顶层直调导入函数的环境相关抛**（`import { suite } from "vitest"; suite("x")` 在
  engine 的依赖生命周期近似下**确定**抛）——**已修（2026-12-04 批 3）**：`$callNamed`
  在「被调者是注入模块表的值 + 模块体执行期 + 无用户 try 帧」时吸收 NudoThrow，
  结果 `unknown` + `nudo:top-level-call-throws`（warning，调用点行列）。用户代码自身
  顶层确定抛、句法必抛（`nudo:module-throw`）与原生异常保持 fatal。**残余**：
  ①模块体作用域里的 `try` 看不到被吸收的抛（无原生 catch 帧可观测）⇒ 该调用折
  unknown、catch 分支不执行（文档已写明；被调函数体内的 try 帧照常生效）；
  ②只认「直调注入模块表的值」（别名 / 成员被调同批 2 残余口径）；
  ③依赖**自身**模块体的顶层抛不在本口径（那是依赖的装载失败，由 module 图诊断面承载）。
- **throw / return 臂的恒真循环无具体出口时仍延展 1024 轮**（如
  `for (;;) { i++; if (x) throw E; }`）：sound（值域整体宽化），成本由 fork 预算
  （`MAX_EVAL_TOTAL_FORKS` 5000）兜底、与 58f5fbbc 之前的成本档位相同；不以「停预算」
  换成本——那会漏掉第 9 轮之后的抛出并凭空给出返回值（`eval-loop-return-join.test.ts`
  的 L6 形态）。
- **预算截断只宽化已观测到增长的槽位**：窗口之后才开始变化的槽位靠
  `markInterrupted` 整体宽化到域顶（sound、偏宽）；更精确需要「宽化后再跑一轮观测」，
  暂不做。
- **`$set` / `$invoke` 等其余 sum 分派点**——**已修（2026-12-04 批 4）**：全部套
  `evalSumMembers` 同一判据（成员抛 = throw 出口、值只 join 未抛成员、全抛才再抛
  join）；`exec/runtime/sum-parts.ts` 补 `collectSumMembers` / `settleSumMembers`
  （`$len` 要按成员附带「有没有 length」的事实，其余直接 `evalSumMembers`）。
  改动站点：`$set`（`$setInner` 新增 `case "sum"` → 逐成员写；nullish 成员走新增的
  `throwNullishWrite`——原生**不分严格模式**一律 TypeError，此前走 `throwStrictWrite`
  ⇒ sloppy（CJS）源下确定抛被 `NudoSilentWrite` 吞成静默；prim 成员仍走
  `throwStrictWrite`；写不再整段丢弃）、`$idxSet`（此前**无** sum 分支、写静默丢弃；
  nullish 同改 `throwNullishWrite`，越界合成的 undefined 仍先行放行）、`$invoke`
  的 union 分派（`$join` 臂合并产物打 `ARM_UNION_MARK`：其 nullish
  成员是**实际执行路径**上的值 ⇒ 硬抛进出口；标记只写在**含 nullish 成员**的联合上
  （`setPropFlags` 每次克隆整张 flags Map，`$join` 是 fork / 循环出口 join 的热点），
  `copyWithMemo` 经 `migrateInvariants` 把标记带进副本（嵌套 fork 不退化）；
  类型层可选性派生的 undefined 臂
  （optional 槽 / 正则捕获组）保持 issue #136 的「不建模」，`optional-param-entry-domain`
  与 `check-entry-may-throw-fp` 全绿）、`$del`（序言对 nullish 目标硬抛——与 `$delRes`
  序言同口径；此前静默 no-op，
  其余成员的硬抛冒泡中断写回通道）、`$in` / `$delRes` 的 `mapSumReceiver`（prim 成员的
  硬抛不再中止兄弟成员）、`$len`、`$objRest`（聚合软守卫改为逐成员派发）。
  **未改**（非「成员抛 vs 值」分派）：`narrow.ts` / `loop-widen.ts` / `iterability.ts`
  （谓词 / 宽化）、`copyWithMemo`（纯结构拷贝）、`$forInKeys`（原生 for-in 对 nullish
  是 no-op，成员不会抛）、`$idx` 的 sum 分支（nullish 臂按 Bug 219 / #98 约定只记软
  may-throw + 值透传，无硬抛可冒泡）、`$arrRest`（成员求值不抛；`[...nullish]` 的
  TypeError 来自迭代守卫）。复现三条（入口 case + `if (x)`）现为：`o.a = 2; return o`
  → `{ a: 2 } throws TypeError`；`… return o.a` → `2 throws TypeError`；`return o.m()`
  → `1 throws TypeError`。测试：`eval-fallback.test.ts`「sum 成员路径上的抛出：出口而非
  中止」新增 9 条（成员写 / 成员调用 / 嵌套 fork 下臂合并标随副本迁移 / 全成员写 nullish /
  try-catch 吸收 / delete /
  下标写 / in / length+对象 rest），3 个变异体（去掉 `case "sum"`、`collectSumMembers`
  改回遇抛即中止、`$join` 不打臂合并标）各自杀对应用例；`eval-objrest-nullish.test.ts`
  的「sum 含 nullish 臂」改钉新口径（throws 面 TypeError + 另一臂 rest 值保留，原钉
  软 may-throw + 入口中止）；`algebra-host-modules.test.ts`「sloppy 源的 nullish 目标写与删」
  2 条（非 sum 的写 / 下标写 / 删除在 sloppy 源下确定抛；sum 接收者对象臂写成功 +
  抛进 throws 面）。**残余**：①`$arrRest` / `$idx` 的 sum 分支值域仍带
  throwing 臂（`unknown` / 透传的 nullish 成员）——precision 而非 soundness；
  ~~②try 体只有 fall-through（体内不 return）时，catch 分支里的 `return` 会吞掉正常臂
  的后续路径~~（2026-12-20 已修：post-try 抽象 throw 回放块的 catch 体经
  `returnAsExit` 发 `$loopReturn`，由局部 `$pushLoopExit($catchReturn(e))` 收进
  loopExits，正常路径继续；回归 `eval-fork-try-return-join.test.ts`「try fall-through ×
  catch return keeps normal arm」）；~~③sloppy 源对 frozen / sealed 目标的 `delete`
  把 `NudoSilentWrite` 漏成宿主 `Error` 进 throws~~（2026-12-20 已修：`$del`/`$delRes`
  在写操作边界吞 `NudoSilentWrite` ⇒ 写回原接收者 / 返回 `false`，strict 源仍抛
  `TypeError`；回归 `algebra-host-modules.test.ts`「sloppy 源 frozen / sealed 的 delete
  静默返回 false」）；④**性能**（2026-12-04，信封重播种后记录）：成员抛改「出口 +
  继续」后 catch / promise 拒绝两条续行都要建模——`@changesets/cli` 冷分析
  5.9 → 18.6 s（其余 11 个 OSS 包不变；总冷分析 24.7 → 35 s），`benchmark/oss/baseline.json`
  已按静默 run（4 次）逐指标 max×1.10 重播种、且不收紧旧信封（`maxFpCount` 保持 0，
  note 记原因）。
  候选优化（未做）：throws / promise 拒绝理由的**结构增长界**（嵌套 `SuppressedError`
  一类链在深递归里逐层包裹，实测 28 KB 结构键）、DAG 感知去重键（§2.1 同源残余）。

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

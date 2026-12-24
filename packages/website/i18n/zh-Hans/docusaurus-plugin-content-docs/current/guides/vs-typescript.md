---
slug: /guides/vs-typescript
description: Nudo 与 TypeScript 对照 — Nudo 在 JS/契约拥有路径上如何渐进替代 TS、两者如何声明与推导，以及「替代」的范围边界。
---

# Nudo vs TypeScript

代码理解、健壮性、语言延续——这三类需求如何在 Nudo 与 TypeScript 之间取舍，是本页要回答的问题。

相关：[从 TypeScript 迁移](./migrating-from-typescript.md) · [为什么选 Nudo](../why-nudo.md) · [错误对照](./error-faces.md)。

Nudo 以 JavaScript 为目标语言，构建**在 JS/契约拥有路径上渐进替代 TypeScript 的 JS + 显式契约生态**——不是 TypeScript 类型生态的即插即用替代，也不是复刻 TypeScript 编译器。替代范围是 JS/契约拥有的一侧：普通 `.js`（以及剥离注解的 TS 源码）、以显式契约为真源、`.d.ts` 作为单向互操作投影。Nudo 不**对现有 TypeScript 注解做语义类型检查**，也不复刻 TS 类型级编程、declaration merging、project references 或完整可赋值性。

今天门禁切分是明确的：`nudo check` 可以作为 JS/契约拥有路径的唯一门禁，而以 TS 类型语言为产品的包在显式契约覆盖其 API 前仍由 `tsc` 负责。双门禁是迁移期受支持的**过渡性共存**布局——不是宣称每个 TS 包都能丢掉 `tsc`。Nudo 仍直接接受 `.ts` 输入：注解在解析期剥离并忽略（按 JS 语义；注解只在 `contract --from-dts` 等显式路径作为类型证据读取；`export --format dts` 不读 TS 类型注解；LSP 导航/重构基于 Babel AST 与 Abs/SemanticIndex，不调用 TypeScript 编译器、不把注解作为类型语义），因此注解派生的域、断言与可选 `?` 参数都不进入检查。下文比较各维度并说明当前范围。

## 定位

| | TypeScript | Nudo |
|---|---|---|
| **主表面** | `.ts` + 类型标注 | 普通 `.js`（接受 `.ts`：注解在解析期剥离并忽略，按 JS 语义分析） |
| **类型模型** | 声明式结构类型 | **Abs**（`shape × term × pred × conf`），可计算类型 |
| **契约** | `interface` / `type` 语言 | `*.nudo.js` 构建器（`fn` / `shape` / `number().gt(0)`）+ 可选 `@nudo:contract` |
| **推断** | 标注 + 局部推断 | 在符号 Abs 上**执行**代码（evaluator） |
| **检查诊断** | `tsc --noEmit` | `nudo check`（Abs 上 `actual ⊭ expected`；成功亦打印 signatures） |
| **门禁归属** | 在契约覆盖 API 前仍是 TS 类型语言密集包的门禁 | JS/契约拥有路径的门禁；双门禁是过渡性共存 |
| **生态出口** | `.d.ts` 即模型 | `*.nudo.js` 契约是真源；`.d.ts` 是单向互操作投影（TS 类型语言密集的包在契约覆盖表面前保留 `tsc`） |
| **TypeScript 输入** | — | `nudo check` 把 `.ts` 当剥离后的 JavaScript 接受（注解忽略，不做语义类型检查） |

目标不是「在 JS 上书写 TS 语法」，而是：**JavaScript 保持为 JavaScript**；义务来自显式契约（L1）与 JS 运行时导出边界（L2 入口 throws）；引擎以求值推理，不引入第二套类型语言。该求值模型不复刻 TypeScript 的类型语言——泛型条件/映射/`infer` 式类型编程、declaration merging、project references 与完整可赋值性都在模型之外，其所属包在显式契约覆盖实际所需表面前继续由 `tsc` 负责。

### 与 TypeScript 设计目标的关系

Microsoft 的 [TypeScript Design Goals](https://github.com/microsoft/TypeScript/wiki/TypeScript-Design-Goals) 明确列出两条非目标，恰好落在 Nudo 的主轴上：

> Apply a sound or "provably correct" type system. Instead, strike a balance between correctness and productivity.

> Add or rely on run-time type information in programs, or emit different code based on the results of the type system. Instead, encourage programming patterns that do not require run-time metadata.

因此 **throws** 轴（L2 入口 may-throw）与 **Pred** 轴（Abs 上的约束蕴含）按设计不在 TypeScript 路线图内。Nudo 面向的正是这一范围。相对 Flow、Hegel、schema 库与 refinement types 的完整地图：[竞争格局](./competitive-landscape.md)。

| 目标 | TypeScript | Nudo |
|---|---|---|
| 理解代码 | 源码标注 / IDE hover 显示声明类型 | `check` 签名与逐变量推导；调用点证据 |
| 检查诊断 | `tsc --noEmit` | `nudo check`（成功亦打印 signatures） |
| 入口安全 | `any.prop` 不报错 | 入口对 `any` 的危险操作进入 throws 域；L2 可报 error |
| 违例形态 | “Not assignable to type …” | [`actual` / `expected` / `fix:`](./error-faces.md) |

## 替代发生在哪些维度

替代宣称只限定在 **JS/契约拥有路径与开发体验**，不是文件后缀，也不是 TypeScript 类型语言：

| 维度 | TypeScript | Nudo |
|---|---|---|
| 注解负担 | 逻辑与类型语言并行书写 | 逻辑保持 JS；契约按需，且可用 `contract --draft` 起草 |
| 观察粒度 | 声明类型名 | 逐变量接近运行时的值 / 形状 / 约束 |
| 约束表达 | 结构类型为主（`number`） | 可计算 Pred（`ms > 0`、返回 `> 0`） |
| 语义来源 | 标注 + 局部推断 | 在 Abs 上执行；调用点是证据 |
| 错误形态 | “Not assignable to type …” | `actual` / `expected` / `fix:` |
| 真源 | 源码标注 | `*.nudo.js` 契约；`.d.ts` 是单向互操作投影（TS 类型语言密集的包在契约覆盖表面前保留 `tsc`） |
| 编辑路径成本 | 全程序结构类型常驻（`tsserver`） | 单文件 / 脏集 Abs 求值；内存有界 |
| Agent 循环成本 | 叙述式诊断；全工程多轮 | 结构化 `actions[]`；门禁载荷见下方实测（特定夹具） |
| 采用成本 | — | 对现有 JS/TS 跑 `nudo check`；契约经 `contract --draft` / `--from-dts` |

契约可以**先声明**（侧车 / `@nudo:contract`），也可从代码**生成草稿**再人工收紧；声明面补上 `interface` 无法表达的数值与形状约束。「先写类型还是先写逻辑」不是 TS 与 Nudo 的分野。

**不会迁移到 Nudo 的部分。** 现有 TypeScript 注解在 Route A 下不做语义类型检查（可选参数、断言与注解派生域的行为等同剥离后的 `.js`，因此 `x?: T` 在显式侧车表达 `.optional()` 前可能报 `nudo:arg-count`）。类型级生态能力——泛型条件/映射/`infer` 式编程、declaration merging、project references、完整可赋值性——都不复刻。一些不支持的 JS/TS 语法会局部降级为 `unknown` 并报 `nudo:unsupported-syntax` 警告，`.d.ts` 投影有损且单向。依赖包契约默认使用受限声明式子集；完整可信 JS 侧车执行要求消费方显式信任（`nudo.packageContractTrust`，可固定签名），且包不能自授信。

## 性能、token 与内存

完整的对照测试尚未齐备。方向已由**架构**与仓库内既有实测确立；下表数字是待扩大的**有界基线**，不是封闭基准或普适速度/优越性宣称。

### 成本结构差异

| 因素 | TypeScript | Nudo |
|---|---|---|
| 常驻什么 | 全 `Program` 结构类型——任一跨文件形状都可能改写结论 | 单文件 Abs 结果 + 轻量记账；关文件即丢分析 |
| 编辑路径 | 语言服务 / 工程刷新 | 脏集重分析；单文件 `analyzeFile` / `checkSource` |
| Agent 要读什么 | 类型名叙述（“Not assignable to type …”） | `actual` / `expected` / `actions[]`——门禁载荷见下方实测（特定夹具） |
| 作者要写什么 | 标注 + 类型层编程 | 契约按需；源码中无第二套语言 |

### 已有实测

| 探针 | Nudo | TypeScript | 说明 |
|---|---|---|---|
| 单文件实时编辑 | `analyzeFile` **0.19 ms**，`checkSource` **0.39 ms** 中位 | `benchmark/micro/bench-vs-tsc` 中 `tsc.LS` 量级 **10 ms+**（微基准约 **150×**） | 合成 monorepo / 微负载；见[性能](./performance.md)（S1 基线由 `pnpm run benchmark:s1` 生成） |
| Agent 修复（node-semver 历史 bug，约 2.4k LOC） | tokenTotal **569k** · 轮次 **45** · 修复环 **16** · 门禁峰值 RSS **226 MB** | **993k**（**+75%**）· **63** · **21** · **289 MB** | 两侧均 6/6 完成；差距在成本而非检出上限——[OSS-SEMVER 报告](https://github.com/nudojs/nudo/blob/main/benchmark/lsp-rounds/out/OSS-SEMVER.md) |
| 约束类门禁载荷 | 能检出；token 花在**报告**上 | 常**假绿**（不花 token，缺陷放行） | `pnpm run agent-dx`——TS 的「便宜 token」往往是沉默 |

### 宣称边界

- 微基准与 S1 语料为**合成**；OSS-SEMVER 仅是单一真实包族。绝对 SLO 需要更广套件。
- 峰值 RSS 是 agent 循环中的**门禁进程** RSS，不是 IDE 稳态常驻。
- 内存优势是**结构性**的（不要求全程序常驻），并体现在 [LSP 有界会话模型](../api/lsp.md)；同一编辑器负载下 `tsserver` 长跑堆与 Nudo LSP 的对照矩阵尚未发布。
- 这些对照只度量所引用任务与夹具。它们不宣称 Nudo 在仍属 `tsc` 领域的类型语言密集工作上更快或更好，成本差异也不是完备性宣称。

Nudo 一侧的性能实务——预算、截断诊断与分析缓存——见[性能](./performance.md)。

## 能力边界（当前缺口） {#capability-bounds-engine-non-goals}

这些是当前边界，不是完整覆盖 TypeScript 类型的宣称。方向是 JS + 显式契约，以契约为真源、`.d.ts` 为单向互操作投影——不是复刻 TypeScript 类型语言。真源细节：`docs/design/limitations.md` §1.4 / §1.4.1（未闭环项：`docs/design/plans/2026-12-24-open-tasks-reapproval.md`）。

**契约构建器已实现**（不要把以下能力当成完全不支持）：

- 可选/rest 参数与同布局 `overloads`（唯一命中派发；歧义情况回落 canonical union）。
- 静态可判定的结构宏/binder：`keySet`、`indexed`、`mapped`、有限 `template` 展开与静态 `when`。
- 类与 `this` 通过 brand/fn/bind/ref、`klass` 导出根与单继承（`{ extends: Base }`）。
- Tuple/readonly 契约元数据（`tuple`、`array(...).readonly()`、字段 `.readonly()`），带 check 期 readonly 写诊断。
- 静态可判定片段内的字符串前缀/后缀谓词（`string().startsWith(s)` / `.endsWith(s)`）。

**残余边界：**

1. **类型级编程不复刻。** 泛型条件/映射/`infer` 式类型编程、递归类型级计算、declaration merging、project references 以及与 `tsc` 逐位一致的可赋值性都不作为第二套类型语言建模。Nudo 的门禁是 Abs 上的 Pred 蕴含（及部分 `leqAbs`）。类型级密集的包在显式契约覆盖所需表面前仍由 `tsc` 负责：[保留手写 `.d.ts`](./migrating-from-typescript.md#keeping-handwritten-dts)。
2. **契约宏是有界静态子集。** `template` 只展开有限字面量笛卡尔积，上限 256；`when` 把部分重叠/`any`/`unknown` 视为不可静态判定并拒绝；非 primitive 的 `indexed`/`record` key 与不支持的宏用法 fail-closed。不建模完整正则与无界模板字面量模式。
3. **类支持为单继承。** 不建模 mixins 与多重继承；不支持的类语法（装饰器、`accessor` 等）局部降级为 `unknown` 并报 `nudo:unsupported-syntax`，不猜测。
4. **局部降级显式。** 不支持的语法把所在声明降级为 `unknown` + warning；同级声明继续分析，被降级的导出入口在显式逃生前仍 fail-closed L2。
5. **`.d.ts` 投影有损且单向。** 没有任何东西把投影回读进分析；TS 与 JS 输入共享同一 Abs/contract 投影（不读 TS 类型注解；TS 专有导出在 `unpublishedExports` 点名）。
6. **包契约信任是显式的。** 依赖包契约默认运行受限声明式子集；完整可信 JS 侧车执行要求消费方 `nudo.packageContractTrust`（可固定签名），且包不能自授信。加载/信任/签名失败 fail-closed。
7. **不承诺 soundness 或完备性。** Nudo 不是形式化验证器，不承诺完整 `@types`/Node 覆盖，也不做「更严类型系统」的正面比较。

方向是在 **JS/契约一侧**替代 TypeScript；`.d.ts` 是单向互操作投影，不是真源。对 JS/契约拥有路径，门禁是 **`nudo check`**。以 TS 类型语言为产品的包在显式契约覆盖前仍由 `tsc` 负责；双门禁是过渡性共存布局，不是终态宣称。超出 Nudo 可信纯 JS/轻 TS 范围时，使用 `tsc`。

## 「渐进替代」的具体含义

渐进替代指随着包的 JS/契约拥有表面被显式契约与证据覆盖，把包的**门禁**迁移到 `nudo check`——不是第一天就在所有地方丢掉 TypeScript 类型语言。

对**单个包**，清单如下：

| 能力 | Nudo 路径 |
|---|---|
| 打开普通 `.js` 获得 hover / inlay | LSP + `package.json#nudo.analysis.mode`（默认 `exports`；可选 `all` / `directives`） |
| 观察层观察 | `nudo check` 签名（无 `infer` 动词） |
| 检查门禁（JS/契约拥有路径） | `nudo check` — error 级诊断退出码 1（L1 + 未 ignore 的 L2）；可接入本地或自动化流程 |
| 显式契约 | `*.nudo.js` + `@nudo:contract`；手写即 L1 义务 |
| 生成事实 | `nudo contract --emit` → `@generated` 段（drift 记录，不静默改写义务） |
| npm / 编辑器类型 | `nudo export --format dts` — 单向投影 |
| **TypeScript 输入** | 对 `.ts` 跑 `nudo check`（注解剥离，不做语义类型检查）；`nudo contract --from-dts` 起草可审阅的 `*.nudo.draft.ts`，接受进 `*.nudo.ts` / `*.nudo.js` 侧车 |
| 仍由 `tsc` 负责 | API 属于 TS 类型级工作的包在显式契约覆盖所需表面前保留 `tsc`；双门禁是过渡性共存 |
| 性能基准 | 仓库 `benchmark` + `benchmark:gate` — 同一 case 集合规模；精确回归超过 1-case 抖动、unknown / error 计数上升、逐 case 顺序劣于基线、或均值 > 3.0× 基线时失败 |

**不宣称**：TypeScript 类型生态的即插即用替代或完整覆盖 TypeScript 类型；一键迁移任意规模的 TS monorepo；以完整结构类型为主模型；第二套 IR；与 `tsc` 逐位同语义。

## 对照示例

**TypeScript（声明式）：**

```ts
export function needsPositive(x: number): number {
  return x > 0 ? x : 0;
}
needsPositive(-1); // tsc 允许
```

**Nudo（契约 + 诊断）：**

```javascript
/// @nudo:import { positive } from "./shapes.nudo.js"

/**
 * @nudo:contract x positive
 */
export function needsPositive(x) {
  return x > 0 ? x : 0;
}

needsPositive(-1);
// nudo check → nudo:constraint-violated
//   actual:   -1  #exact
//   expected: x > 0
```

TypeScript 将意图写入签名；Nudo 将同一义务编码为**可计算**约束，并在调用点给出违例。两者皆合法；仅后者不依赖类型语言。更多形态：[错误对照](./error-faces.md)；十个可运行场景（输出已钉住）：[错误信息对照](./errors-vs-typescript.md)。

## 逐包采用

Monorepo 中按**包**采用：

```bash
npx nudojs check packages/tool/src
npx nudojs contract --from-dts packages/tool/src/index.ts
npx nudojs export packages/tool/src/index.ts --format dts --out packages/tool/dist/types
```

把 Nudo 收窄到它能覆盖的 JS/契约拥有路径，其余交给 `tsc`——见[共存](./coexistence.md)。Nudo 所拥有文件的唯一门禁是 **`nudo check`**；TS 类型语言密集的包在显式契约覆盖前仍由 `tsc` 负责，迁移期双跑是过渡性共存而非永久终态。

## 相关

- **[为什么选 Nudo](../why-nudo.md)** — 需求与解法
- **[心智模型](../getting-started/mental-model.md)** — 观察层
- **[错误对照](./error-faces.md)** — `actual` / `expected` / `fix:`
- **[概念分层](../concepts/layers.md)** — 观察层 / 契约层 / Abs
- **[nudo check](./check.md)** — 诊断码与契约分层
- **[语言语义](../concepts/semantics.md)** — 何处精确、何处降级为 `unknown`
- **[边界与非目标](../concepts/limits.md)** — 何时仍由 `tsc` 负责门禁
- **[快速开始](../getting-started/quick-start.md)**

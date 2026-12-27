---
slug: /concepts/limits
description: 边界与非目标 — Nudo 不宣称什么、调用点上限、求值缺口，以及与 TypeScript 生态的边界。
---

# 边界与非目标

**正在判断 Nudo 是否是你的正确工具时，先读本页。** 本页汇总 Nudo 不宣称什么、推导在何处有意退化为 `unknown` 或 `any`，以及哪些场景该用另一道门禁。

边界是产品纪律，不是 bug。本页是面向用户的边界摘编——完整工程笔记在 monorepo（`docs/design/limitations.md`）。替代维度对照：[Nudo vs TypeScript](../guides/vs-typescript.md)。

## 非目标

1. **不是 TypeScript 编译器，也不是 TS 类型生态的即插即用替代。** Nudo 不重实现 `tsc` 的工程引用、声明合并或完整可赋值性，也不复刻泛型条件/映射/`infer` 式类型级编程。Route A 剥离并忽略 TS 注解（见[TypeScript 生态边界](#typescript-ecosystem-boundary)）；以 TS 类型语言为产品的包在显式契约覆盖前仍由 `tsc` 负责。
2. **不从 body-AST 发明槽位。** 义务来自显式契约（`*.nudo.js` / `@nudo:contract`）或调用点事实 —— 绝不通过扫描函数体「必填字段」产生 check 错误。
   - **`nudo:missing-slot` 是观察，不是义务。** 打开 `analysis.evalMissingSlot: "warning"`（默认 `"off"`）时，求值实际命中已知 shape 缺字段只发 **warning** —— 绝不凭空产生 check 错误；契约仍经 `nudo:constraint-violated` 门禁。
3. **`@nudo:case` 仅调试。** 它喂 `nudo test` / LSP 场景，不是契约产品。
4. **`check` 只校验。** TypeScript 声明（`.d.ts`）来自 `nudo export`：TypeScript 与 JavaScript 输入都走同一 Abs/contract 单向投影（不读 TS 类型注解，无 `tsc` 权威/有效性闸门）。
5. **HOF promote ≠ check 错误。** HOF 关系的 body 用法提升是 **warning**（建议）。只有显式 refine / relation 契约才是 L1 错误。
6. **没有观察动词。** 签名与用例从 `check` / IDE 打印；产品没有 `nudo infer` 动词。
7. **不宣称完整覆盖 TypeScript 类型。** 显式契约与调用点证据只覆盖你写出或触达的表面；不等价于 TypeScript 类型系统或完整 `@types` 覆盖。不支持或证不出的情况保持显式/fail-closed（`unknown`、warning 或未证义务）。

## `any` 与 `unknown`

无约束入口参数显示为 **`any`**；真 `unknown` 表示推导失败（引擎债）。完整契约（来源、运算、窄化）：[Abs — any vs unknown](./abs.md#any-vs-unknown)。


## 调用点发现上限

`--from` 挖掘使用证据。诚实边界：

| 类别 | 行为 |
|----------|----------|
| 运行时 / 原生回调 | 无调用记录 → `entry@` 回退 |
| 测试从未触及的函数 | `entry@`（`any` 参数）—— 覆盖缺口，不是推导失败 |
| 嵌套函数 | 不从外层调用记录归因（正确性优先） |
| 双入口包 | browser/node 记录不跨文件。**现已上信号** —— 分析/check 其一入口变体时发 `nudo:dual-entry`（info；单入口包零误报）。其建议文本和 `nudo init`（检测到 `browser` 字段或 `exports` 含 `browser` 条件时）会指向按入口的 `/// @nudo:env web` / `/// @nudo:env node` 或项目级 `nudo.env`。仍是天花板，只是不再静默 |
| 动态 `require` / 原生 | 字面量 / 常量折叠子集已解析；计算说明符诚实 `unknown`。Env 可为名称提供类型；副作用需要 mock |

## 求值器缺口（摘要）

部分构造仍会退化（形态诚实，不伪造精度）：JSX → `unknown`；`import.meta` → `{ url: string }`；`import()` → 开放模块命名空间的 `Promise`；无法判定是加法还是拼接的混合 `+` → `number | string`。优先使用[语言语义](../concepts/semantics.md)中已建模的替代。

**不支持的语法只降级一个声明，不降级整个模块。** 转译/求值路径未建模的构造（`using` / `await using`、类 `accessor`、装饰器、合并的 `namespace` / `enum`）会让所在声明变成 `unknown` 并报 `nudo:unsupported-syntax`（[warning](../reference/diagnostics.md#nudo-unsupported-syntax)）——同级声明仍做完整分析与 L2 抛错检查。被降级的导出入口在 L2 上仍 fail-closed（`nudo:entry-may-throw`）；可用 `@nudo:skip => T`、`// @nudo:opaque => T` 或侧车标记 `{ skip: true }` / `{ opaque: true }` 显式逃生（[指令](../concepts/directives.md#escape-markers)）。

**分支内的动态调用按局部降级处理，而不是静默跨臂泄漏写操作。** 当分叉（fork）分支内调用了不可静态追踪的被调（含直接 `eval(...)`），且至少一个被逃逸写者捕获并写入的外层可变绑定未被该分叉安全快照，或被调写集展开超出预算（64）时，所在声明会局部降级为 `unknown` 并报 `nudo:unsupported-syntax`（`fork-dynamic-callee`、`fork-dynamic-callee:eval` 或 `fork-callee-budget`），而不是静默产出错误的精确值。显式的非词法边界：通过形参或 `this` 传入的对象或数组容器的就地变异，以及非外层工厂函数内部的私有闭包状态，不在词法捕获分析覆盖范围内。

Env harvest 覆盖率**不是**完备性承诺。

**`/// @nudo:env <name>` 命名 env 会同时注入 `check` 与 `test` 路径。** 命名 env（`es` / `web` / `node`）注入符号面，`nudo check` 与 `nudo test` 打印一致的签名。不碰 env API 的函数不受牵连。当 env 无法解析（例如 path 型 `@nudo:env ./missing.ts`）时，只有实际引用自由标识符（env 提供的全局名）的函数 fail-closed 为 `unknown`——纯函数保持精确。

## Pred 蕴含（有界）

`nudo check` 的 L1 门禁是 Abs 上的 Pred 蕴含（`actual ⊭ expected`）。内建判定**故意有界** —— 覆盖线性片段与等式类目标，不是全部算术：

| 片段 | 内建 |
|----------|----------|
| 线性形（`+` / `-` / `*const`）、跨项区间合成 | 是 |
| 等式类（`x = y`）、`ne` 收紧为严格界 | 是 |
| 合取目标；and/or 交换律相等 | 是 |
| 非线性（`x * y`、幂）/ 量词 | **故意不完整** —— fail-closed |

内建证不出时，目标直接不抬升。嵌入方可选外接：

```js
import { setImplicationOracle, getImplicationOracle } from "@nudojs/core";

// ImplicationOracle = (phi, pred) => boolean | undefined
// true → 抬升目标；false / undefined → 保持 fail-closed
setImplicationOracle((phi, pred) => mySolverImplies(phi, pred));
```

- **默认关闭。** Nudo 不带 solver 依赖；内建片段才是产品门禁。仅当内建证不出时才调 oracle，且只有返回 `true` 才抬升。
- **Power feature，不是对外产品面。** 对外 Nudo 是一道 JS 工程门禁 —— 不是定理证明器 / SMT 产品。没有证明证书，没有「已验证」宣称。
- **两边都 fail-closed。** 没有 oracle（或返回 `false` / `undefined`）时，证不出的目标就保持未证。

这道门禁所在的代数：[Abs](./abs.md)。为什么这不是 prover：[竞争格局](../guides/competitive-landscape.md)。

## 与 TypeScript 生态的边界 {#typescript-ecosystem-boundary}

Nudo 以 JavaScript 为目标语言，构建**在 JS/契约拥有路径上渐进替代 TypeScript 的 JS + 显式契约生态**——不是 TypeScript 类型生态的即插即用替代，也不是把 `tsc` 当编译器重实现。`*.nudo.js` 契约是真源；`.d.ts` 是面向 TS 消费者、单向且有损的互操作投影。

**Route A 采用现实。** `.ts` 输入会被接受，但注解在解析期剥离并被分析**忽略**：现有 TS 代码不由 Nudo 做语义类型检查（`.ts` 文件行为等同剥除注解后的 `.js`）。可选参数（`x?: T`）、断言与注解派生的入口/返回域都不进入检查——例如 `x?: T` 在显式侧车表达 `.optional()` 前会报 `nudo:arg-count`。类型注解只在显式路径作为类型证据读取：`contract --from-dts` 草稿（接受前不执法）；`export --format dts` 不读类型注解（TS/JS 输入同一 Abs/contract 投影）。LSP 导航/重构基于 Babel AST 与 Abs/SemanticIndex，不调用 TypeScript 编译器、不把注解作为类型语义。

**已实现的契约构建器覆盖**（不要把以下能力当成完全不支持）：可选/rest 参数与同布局 `overloads`；静态可判定的结构宏/binder（`keySet`、`indexed`、`mapped`、有限 `template`、静态 `when`）；类/`this` 与单继承（`klass` + `extends`）；tuple/readonly 契约元数据与 readonly 写诊断；字符串前缀/后缀谓词。

**残余边界**（跟踪于 `docs/design/limitations.md` §1.4 / §1.4.1 与 `docs/design/plans/2026-12-24-open-tasks-reapproval.md`）：

- **TS 类型级编程没有等价建模。** 泛型条件/映射/`infer` 组合、递归类型级计算、declaration merging、project references 以及与 `tsc` 逐位一致的可赋值性都不复刻。契约宏是有界静态子集（`template` 有限展开上限 256；非静态 `when` 及不支持的 key/index 形态 fail-closed），也不建模完整正则。类型级密集的包在契约覆盖所需表面之前仍由 `tsc` 负责，并可为 TS 消费者保留手写 `.d.ts`：[保留手写 `.d.ts`](../guides/migrating-from-typescript.md#keeping-handwritten-dts)。
- **类支持为单继承。** 不建模 mixins 与多重继承。不支持的语法（`using`、`accessor`、装饰器、合并 `namespace`/`enum` 等）只把所在声明局部降级为 `unknown` + `nudo:unsupported-syntax` warning；同级声明继续分析，被降级的导出入口在 L2 上仍 fail-closed，除非显式逃生。
- **门禁是 Abs 上的 Pred 蕴含**（及部分 `leqAbs`），不是与 `tsc` 逐位一致的可赋值性。不承诺 soundness 或完备性。
- **`.d.ts` 投影有损且单向**；没有任何东西会把投影回读进分析。TS 与 JS 输入走同一 Abs/contract 投影（不读 TS 类型注解；TS 专有导出在 `unpublishedExports` 点名）。
- **依赖包契约的完整 JS 执行需要显式信任。** 默认运行受限的声明式运行时子集；完整可信 JS 侧车执行要求消费方配置 `nudo.packageContractTrust`（可固定签名），且包不能自授信。加载/信任/签名不匹配作为诊断 fail-closed，不会静默回退到 `.d.ts`/实现观测。

### 何时 Nudo 是门禁，何时仍由 `tsc` 负责

| 路径 | 门禁 | 说明 |
|---|---|---|
| JS / 契约拥有的路径，调用点可枚举且有显式契约/证据 | `nudo check` | 公开义务被契约覆盖后可作为唯一门禁。 |
| TS 类型语言密集的包（条件/映射/`infer` API、声明合并、工程引用） | `tsc --noEmit` | 在显式契约覆盖所需表面前仍由 `tsc` 负责；Nudo 可按剥离 JS 语义并行分析。 |
| 迁移期混合仓库 | 两者，按路径归属拆分 | **过渡性共存**（用 `nudo.analysis` include/exclude 划定范围），不是终态宣称。 |
| Nudo 可信纯 JS/轻 TS 范围之外 | `tsc`（加上既有测试） | 此处继续用 `tsc`；Nudo 不是即插即用替代。 |

对照：[Nudo vs TypeScript](../guides/vs-typescript.md)。迁移期共存：[指南](../guides/coexistence.md)。

## 什么是有纪律的产品行为（不要当 bug「修掉」）

- 成功时 `check` 仍打印 `signatures`（不静默）
- L2 只门禁**入口/导出** may-throw，不管每个内部 helper
- 草稿绝不自动绑定为契约
- 投影绝不回读进分析

## 下一步

- [Abs](./abs.md)
- [nudo check](../guides/check.md)
- [诊断](../reference/diagnostics.md)
- [vs TypeScript](../guides/vs-typescript.md)

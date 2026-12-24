# ADR 0002 · Contract 一等公民与包级契约生态

> **状态**：已接受（2026-12-21）
> **实施阶段**：P0（规范与决策）已落地；P1–P4 见 [JS Contract 生态替代 TypeScript 路线图](./plans/2026-12-21-js-contract-ecosystem.md)。
> **相关**：[package-contract-protocol.md](./package-contract-protocol.md)、[refine-derivation.md](./refine-derivation.md)、[cli-semantics.md](./cli-semantics.md)、[limitations.md](./limitations.md)、[projection-support-matrix.md](./projection-support-matrix.md)。

## 背景

Nudo 的目标语言是 JavaScript，目标不是替换 `tsc` 在 TS 项目里的位置，而是以 **JS + 一等 contract** 替代整个 TypeScript 生态。当前实现已经具备以下基础：

- 侧车是真实 JS 模块，可 import `@nudojs/core` 构建器/其他侧车，可执行任意 JS 计算；已有 `shape`/`array`/`union`/`fn`/`lazy`/`bind`/`ref`/`rel` 等表达方式。
- 但侧车最终必须落成固定的 `NudoConstraint`/`Pred` 词汇表，不能通过 JS 增加新的语义节点；执行层 `Abs`/`Shape` 已支持的 `tuple`、对象 `index`、`eff`、`brand`、`fn.overloads`、`readonly` 等，已由 P1.2.0–P1.2.3 接入契约层（binder/ref 投影与结构宏展开仍归约到同一 IR；P1.2.4 补上实例/方法/`this` 契约；P2.13 经批准 Option A 接入 `klass` 类值/构造器与 additive `ctorSig` Abs facet；`view`/`internal`/`symbolKey` 等仍待补齐）。
- `node_modules` 下的 `.nudo.js` 不通过本地 auto-bind 加载；P2.0 起仅显式 `package.json#nudo.contracts` / `exports.nudo` 声明的包契约经受限 AST 运行时加载（见 [package-contract-protocol.md](./package-contract-protocol.md) §8.1）。`package.json#nudo.contract.*` 仍只有 `autoBind`/`emit` 配置。
- `.d.ts` 当前仍承担 TS 输入声明权威；`.d.ts` 作为 Nudo 生态一等公民的定位不再成立；但 contract → `.d.ts` 的单向互操作尚未成为主路径。
- 文档中仍存在 re-export/default/CJS 绑定规则不一致，以及“类型级编程为 non-goal”的旧口径。

本 ADR 固定后续 P1–P4 的方向，避免在实现中重新滑回“把 `.d.ts` 当核心”或“把 TS 语法搬回 JS”。

## 决策

### 1. Contract 是 Nudo 生态的真源

- `*.nudo.js`（TS 源码项目中源侧车可为 `*.nudo.ts`）和 `@nudo:contract` 是契约真源。
- `.d.ts` 是**给仍使用 TS 的消费者的单向互操作投影**；Nudo 分析、check、IDE、包消费不依赖 `.d.ts` 作为真源。
- `--from-dts` 只生成迁移草稿，不执法、不成为运行时输入。
- Route A 不变：`check` / `test` / 纯 Abs `export` 仍剥除并忽略 TS 类型注解；`x?: T` 不保留可选位；没有启用 TS 注解语义的开关。TS 输入只能通过显式 contract 侧车进入执法。

### 2. 包级契约产物与 manifest

- npm 包发布 `*.nudo.js` 作为公共契约产物；包不要求发布 `.d.ts` 才能被 Nudo 消费。
- 规范入口为 `package.json#nudo.contracts`：键为公共子路径（`"."`、`"./sub"`），值为包根内的契约文件相对路径；映射语义对齐 Node `exports` 的公共子路径。
- `exports` 的 `"nudo"` 条件作为等价回退入口；同一子路径同时存在时以 `nudo.contracts` 为准。
- 契约模块为 ESM 风格的 `*.nudo.js`，导出与公共入口同名/同形的 `fn()` 绑定：
  - 具名导出：`export const foo = fn(...)`；
  - 默认导出：`export default fn(...)`；
  - 类方法使用既有 `Class.method` / `Class` bag 约定；
  - CJS 静态导出、别名、re-export 由**公共入口导出名**绑定，不再要求契约跟随定义文件。
- 契约模块只允许导入 `@nudojs/core` 构建器与相对 `.nudo.js` 契约模块；不得依赖宿主能力或任意第三方运行时。

### 3. 解析优先级与绑定边界

- **源码本地**：保持现有同名侧车自动绑定语义（`foo.js` ↔ `foo.nudo.js` / `foo.nudo.ts`）；`autoBind=false` 可关闭；re-export/barrel 不绑定（契约跟定义文件）；`export default` 本地名 + `default` 双登记；CJS 静态 `module.exports`/`exports.x` 参与绑定。当前文档不一致处以现有测试与实现为准，并在 P0 同步修正。
- **依赖包**：从 `node_modules` 解析依赖契约时按以下顺序：
  1. `package.json#nudo.contracts` 对应子路径；
  2. `exports` 的 `"nudo"` 条件；
  3. 当前 `.d.ts` harvest / JS 观测的 legacy 回退（带显式诊断，不静默假装有包契约）。
- 依赖包不通过“相邻 `node_modules/**/*.nudo.js` 猜测”自动加载；只有 manifest / `exports` 显式声明的契约产物才进入包契约解析。
- 声明的契约路径缺失、越界、无效或版本不匹配时 fail-closed，并给出诊断；不得静默回退成 `.d.ts` 精确结论。
- 契约优先于 harvested `.d.ts` / 观测 Abs 作为依赖公共入口声明；实现细节仍可按需执行/观测。

### 4. 依赖包契约的信任模型

- 源码本地侧车仍是可信本地 JS（保持现有加载路径）。
- 依赖包契约默认在**受限契约运行时**执行：
  - 只注入 `@nudojs/core` 构建器与相对契约模块；
  - 不提供 `process` / `require` / `fs` / 网络 / 定时器 / 任意宿主全局；
  - 限制模块数、源码体积、执行时间/内存；
  - 失败或越权 fail-closed，带诊断。
- 不允许默认静默执行未知 `node_modules` JS。需要更丰富 JS 的包必须显式 opt-in trust/allowlist（实现细节在 P2 规范），不能改变默认安全边界。
- 缓存键包含包版本、契约内容哈希、构建器版本与相对契约依赖闭包哈希；包升级或契约变化必须失效。

### 5. 契约表达力与单一语义层

- 契约表达力扩展采用**增量扩展 `NudoConstraint`/`Pred`/builder + 单一 Abs 语义映射**：
  - 不引入第二套类型 IR；`Abs` 仍是唯一类型本体；
  - 新形状/关系（`tuple`、对象 `index`、`eff`、`brand`、`overloads`、class/this、readonly/协变逆变、JS-native 类型级组合等）先进入契约层，再通过共享语义决策层服务 `check`/`dts`/`guard`/`schema`/`standard`；
  - 不允许通过 JS 侧车直接注入任意不可证明的语义节点绕过引擎。
- 自定义谓词/品牌等运行时约束可在 check/contract 层表达；投影到 guard/schema/standard/dts 时要么可翻译，要么显式 unsupported 诊断，不能静默退化为 `any`。
- 不支持或预算截断必须显式诊断；不放宽 fail-closed 换取绿灯。

### 6. `.d.ts` 互操作与过渡

- 目标态：`.d.ts` 从同一份 contract 通过共享语义层单向生成，供 TS 消费者使用；包可以不发布 `.d.ts` 供 Nudo 消费。
- `export --format dts` 的 TS 输入 `tsc` 权威是**过渡实现**；在 P2/P3 包契约与投影稳定后收敛，不把 `tsc` 声明权威写进目标态。
- `contract --from-dts` 保留为迁移引导：只生成可审阅草稿，审阅后接受进运行时 `*.nudo.js`/`*.nudo.ts`。

## 非目标 / 不变约束

- 不恢复 Route A 的 TS 注解语义，不把 TS 类型语法搬进分析面。
- 不把 `.d.ts` 做成一等公民，不复刻 `tsc` 编译器/emit/声明发布链。
- 不默认排除 `build`。
- 不引入第二套 Abs/类型 IR；不放宽 soundness；不把 `unknown` 伪装成精确契约。
- 不默认启用 Phase 4 `cellPrototype`，不把生成器全量 CPS 作为本决策前置。
- 不在无信任策略下自动执行第三方 `.nudo.js`。

## 后果

### 正面

- 包作者发布 `*.nudo.js` 即可让 Nudo 消费者获得契约；`.d.ts` 变为可选互操作产物。
- 包级契约解析、信任、缓存和 API 兼容性有统一协议，避免 `node_modules` 任意执行和规则漂移。
- P1 的契约表达力扩展有明确落点：扩展现有契约层并映射到 Abs，而不是重做类型系统。

### 代价与待实现

- 需要 P1 补齐 `NudoConstraint`/builder 与 `Shape`/Abs 的覆盖差；需要 P2 实现 manifest 解析、受限运行时、缓存/版本和 `.d.ts` 生成；需要 P3 完善编写/迁移/IDE。
- 现有“node_modules 下 `.nudo.js` 永不加载”的测试与文档需要在 P2 改为“仅显式 manifest / `exports` 声明的受限包契约可加载”，并保留未声明侧车不自动加载的断言。
- 当前 TS 输入 `tsc` 声明权威与新目标态存在过渡期差异；在 P2/P3 完成前不得宣称已完全脱离 `tsc`。
- 旧网站文档中“类型级编程 non-goal”的表述需要按本 ADR 修正为“当前缺口/路线图目标”，不能继续作为产品定位。

## 实施顺序

1. P0：本 ADR + [package-contract-protocol.md](./package-contract-protocol.md) + 文档口径修正。
2. P1：扩展契约层表达力并建立跨面 conformance。
3. P2：包 manifest/解析/受限执行/缓存与 `.d.ts` 互操作。
4. P3：编写、迁移、IDE。
5. P4：默认门禁、性能/规模与生态收口。

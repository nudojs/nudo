# JS Contract 生态替代 TypeScript 路线图（2026-12-21）

> 状态：现行路线图；P0 规范与决策已落地（2026-12-21：ADR 0002 + package-contract-protocol.md）；P1.2.0–P1.2.4 契约表达力已落地；P2.0 包级 `.nudo.js` 首批实现（manifest 解析/校验、受限 AST 运行时、模块图/check 消费、缓存指纹）、P2.1 消费者 trust allowlist（`nudo.packageContractTrust` 显式 opt-in 可信 JS 回退）、P2.2 包契约→`.d.ts` 单向投影、P2.3 包治理（API hash/diff/健康检查）、P2.4 导出级 `.deprecated(reason?)` 标记传播、P2.5 `nudo check` 调用点弃用告警、P2.6 Ed25519 包契约签名/key pin、P2.7 escape marker `deprecated` 字段、P2.8 CommonJS 静态导出/可信具名 re-export 改写、P2.9 可信 JS worker 执行隔离、P2.10 Node 权限模型沙箱、P2.11 LSP buffer-aware loader 能力透传与 P2.12 Linux bubblewrap OS 沙箱与 P2.13 `klass`/`ctorSig` 类值契约 + 对象/类袋 `.d.ts` 投影、P3.1 契约覆盖率报告/门禁（`nudo contract --coverage`）、P3.2 contract lint/format（`nudo contract --lint` / `--format`）、P3.3 契约修复 actions（check/test/contract/health JSON 信封统一 `actions[]`）、P3.4 官方契约模板与侧车复用（`--template`）、P3.5 `nudo-migrate --contracts` 契约草稿/发布集成、P3.6 LSP workspace 契约诊断（`workspace/diagnostic`）、P3.7 契约族 quickfix 物化 + `--api-diff` 机器动作、P3.8 迁移闭环验收 fixture 与 P3.9 LSP 契约补全/IDE 边界收口、P4.1 `near-strict` 引导门禁档（`nudo init` 默认写入；有显式契约入口 L2 error / 未约束入口 warning）与 P4.2 缓存/基准（包契约图、`test`/`health`、`contract --emit` 直写、`derive` root 派生、`export` 整条投影链磁盘缓存 + 公开四相基准）、P4.4 `check --isolated` 权限模型隔离子进程、P4.3 `contract --api-docs` API 文档生成、`contract --registry` 契约注册表/发布就绪目录、`check --lint` 类型 lint、`contract --accept` 草稿提升、LSP 增量 workspace/文档 pull 诊断与 `benchmark/dx-compare` 对比基线已落地；P1.2.5 `rel` 投影 fail-closed、P1.2.6 自定义 brand 消费者谓词注册表（`--brand-registry`）、P1.2.7 readonly 数组/tuple + check 写拒绝（`nudo:readonly-write`）与 P1.2.8 字符串前缀/后缀谓词（dts 模板字面量类型）已落地（2026-12-22）；P2.14 `klass` 单继承（`{ extends: Base }` 成员合并/override 兼容校验、省略构造器继承基类、dts `extends`、API hash、缓存 v15）已落地（2026-12-22）；P1 其余与 P2 其余（非 Linux/无 bwrap 原生沙箱与自定义 seccomp）、P4 其余待实施。
> 定位修正：Nudo 的目标语言是 **JavaScript**，目标不是替换 `tsc` 在 TS 项目里的位置，而是以 **JS + 一等 contract** 替代整个 TypeScript 生态（契约/类型表达、包声明与消费、IDE、CI、迁移与周边工具）。
> 相关真源与基线：[kernel-merge.md](../kernel-merge.md)、[cli-semantics.md](../cli-semantics.md)、[refine-derivation.md](../refine-derivation.md)、[limitations.md](../limitations.md)、[projection-support-matrix.md](../projection-support-matrix.md)、[ecosystem-rebuild-roadmap.md](../ecosystem-rebuild-roadmap.md)、[hof-relations.md](../hof-relations.md)、[ADR 0002](../adr-0002-contract-first-package-ecosystem.md)、[package-contract-protocol.md](../package-contract-protocol.md)、[2026-12-20 真实仓库采用闭环](./2026-12-20-real-repo-adoption-closure.md)。

## 1. 目标与硬约束

### 1.1 目标

1. 开发者写可直接运行的 JS，不写 TS 注解；Nudo 通过执行式分析、显式 contract、环境/宿主模型提供不低于并最终超过 TS 的开发体验与工程效率。
2. **contract 是 Nudo 生态的一等公民**：`*.nudo.js` / `@nudo:contract` 表达公共 API 的契约；npm 包发布 `*.nudo.js` 作为公共契约，应能覆盖并超过等价 `.d.ts` 的 API 面，同时携带运行时谓词、throws 和依赖关系。
3. **`.d.ts` 只是给仍使用 TS 的消费者的单向互操作投影**，不是 Nudo 的真源；`--from-dts` 只作为迁移草稿入口。
4. 替代范围包括：契约/类型表达力、包级契约发布与消费、默认门禁、契约编写与迁移、IDE/LSP、性能与规模、信任边界和周边生态工具。
5. 不需要 Nudo 自建 JS 编译器、emit、source map、打包器；JS 直接运行是优势。Nudo 应深度集成现有 JS 工具链（Babel/Vite/esbuild/SWC/tsup 等），而不是复刻 `tsc`。

### 1.2 硬约束 / 非目标

- **Route A 不变**：分析面永远剥除并忽略 TS 类型注解；`x?: T` 不保留可选位；`check` / `test` / 纯 Abs `export` 没有启用 TS 注解语义的开关。TS 输入只能通过显式 contract 侧车进入执法。
- **不把 TS 类型语法搬进 JS**：契约用 JS-native API/DSL/组合器表达；Route A 不因“支持 TS 写法”而放宽。
- **不把 `.d.ts` 做成一等公民**；不把 `tsc` 声明权威作为目标态（当前 TS 输入的 `tsc` 权威是过渡实现，见 [2026-12-05 dts 权威计划](./2026-12-05-dts-authority-and-host-parity.md)）。
- **不默认排除 `build`**；构建产物/工具链配置的范围由项目模型或显式配置控制，不靠静默默认排除换绿灯。
- **不引入第二套类型/语义 IR**：`Abs` 仍是唯一类型本体；`check` / `dts` / `guard` / `schema` / `standard` 共享语义决策层；不支持的形状必须显式诊断并 fail-closed。
- **不放宽 soundness**；不把 `any` / `unknown` / 预算截断包装成可信精确结论。
- **Phase 4 `cellPrototype` 保持默认关闭**，生成器全量 CPS、fork 动态词法写等既有 soundness 延迟不阻塞本路线图；只有真实采用证据触发时再立项。
- **第三方 `.nudo.js` 是 JS**：不能在无信任策略下自动执行依赖包契约；包级契约必须同时具备安全/信任模型。

## 2. 当前基线（证据）

| 维度 | 当前状态 | 证据 |
|---|---|---|
| 侧车编写自由度 | 侧车是真正 JS 模块，可 import `@nudojs/core` builder/其他侧车，可用任意 JS 计算、`lazy` thunk；加载失败/循环导入显式报 `nudo:contract-load` / `nudo:contract-cycle` | [directives.md](../../../packages/website/docs/concepts/directives.md)、`packages/core/src/algebra/constraint.ts` |
| 侧车已有能力 | `number/string/boolean/lit/shape/array/union/fn/lazy`、数值/长度界、`optional/partial/pick/omit/andC`、`bind/ref/rel`、`fn.throws`；`bind/ref` 已能表达跨槽泛型/依赖关系 | `packages/core/src/algebra/constraint.ts`、[directives.md](../../../packages/website/docs/concepts/directives.md)（`bind/ref/rel` 示例） |
| 契约内核词汇表 | 侧车导出必须满足 `isNudoConstraint` 且为 `fn()` 形态；`NudoConstraint` / `Pred` 是固定字段/固定谓词代数，不能由侧车增加新语义节点 | `packages/core/src/algebra/contract/contract.ts`、`constraint.ts`、`pred.ts` |
| Abs/执行层与契约层差 | `Shape` 已承载 `tuple`、对象 `index`、`eff`、`brand`、`fn.overloads`、`readonly`/`internal`/`symbolKey` 等；P1.2.0–P1.2.4 已把 `tuple`、`brand`、`eff`、`record`/index、`readonly` 字段、`fn` optional/rest 与 `overloads`、binder/ref `.at` 投影、结构宏（`keySet`/`indexed`/`mapped`/`template`/`when`）以及实例/方法/`this` 契约接入契约层，P2.13 已接入 `klass` 类值/构造器（additive `ctorSig` facet），P2.14 起单继承 `{ extends }` 合并基类成员并校验 override；`view`/`internal`/`symbolKey` 等仍未完整进入 | `packages/core/src/algebra/abs.ts`、`constraint.ts` |
| 包级契约 | P2.0–P2.14 已落地：`package.json#nudo.contracts` 优先、`exports.nudo` 回退；默认受限 AST 运行时（含 CommonJS 静态导出）；可信 JS 回退改写 CJS 静态导出与具名 re-export（显式拒绝 `export *`）并在独立 worker 中以 Node 权限模型沙箱执行（只读运行包/契约包、禁写/子进程/网络（支持版本）/addons，env/stdio 隔离）；Linux+bwrap 可用时叠加 OS namespace/只读挂载/网络隔离子进程（非跨平台/无自定义 seccomp）；模块图优先写契约导出，check 消费包契约并做位置形参映射；消费者 `nudo.packageContractTrust` 可显式 opt-in 可信 JS 回退（依赖不能自授信）；信任状态与 `nudo-package-api-v1` API hash 进指纹；`nudo export --format dts <file.nudo.js>` 单向生成 `.d.ts`；`package.json#nudo.contractApiHashes` 版本不匹配 fail-closed；`nudo contract --api-hash` / `--api-diff <base> [--fail-on-breaking]` / `--health [pkgDir]` 提供保守 API diff 与包契约健康门禁；导出级 `.deprecated(reason?)` 传播到 dts `@deprecated`、契约面、API hash/display 与健康检查 info；P2.5 check 调用点弃用 warning；P2.6 消费者 `packageContractTrust.keys` 固定 Ed25519 公钥并对受信任包契约验签（`nudo.contractSignatures`，缺失/未知 key/篡改执行前 `nudo:contract-signature` fail-closed），`nudo contract --sign` 输出签名声明；P2.7 escape marker `deprecated`、P2.8 CommonJS 静态导出与可信 re-export、P2.9 worker 隔离与 P2.10 Node 权限模型沙箱、P2.11 LSP 能力透传、P2.12 Linux+bwrap OS 沙箱、P2.13 `klass`/`ctorSig` 类值契约与 `declare class`/对象袋投影已落地。仍缺全平台 OS 级沙箱、多继承/mixin 与类值 validator 投影（P2.14 已支持单继承） | [package-contract-protocol.md](../package-contract-protocol.md)、`packages/service/src/package-contract.ts`、`packages/service/src/package-contract-api.ts`、`packages/service/src/package-contract-signature.ts`、`packages/service/src/emit/contract-dts.ts` |
| 草稿与迁移 | `--draft` 只把 `callsite` / `directive` 证据投影为义务，`body` / `symbolic` 仅作注释；`--from-dts` 只生成不执法草稿，需审阅后接受进运行时侧车 | [contract.md](../../../packages/website/docs/guides/contract.md)、[cli-semantics.md](../cli-semantics.md) |
| HOF 关系推断 | 不提供用户可写 `<T,U>`、条件类型、`infer`、完整 HM 或跨文件自动归纳；`bind/ref` 的显式 binder 不等于完整类型级计算 | [hof-relations.md](../hof-relations.md) |
| TS 互操作过渡态 | TS 输入的 `export --format dts` 仍以 `tsc` 为唯一权威；JS 输入由 Abs 观测投影；包契约输入（`*.nudo.js`）已可由 `export --format dts` 单向派生 `.d.ts`（P2.2；P2.13 起 `klass` → `declare class`，普通对象袋投影为对象类型），但 `.d.ts` 仍非一等真源 | [limitations.md](../limitations.md)、[2026-12-05 dts 权威计划](./2026-12-05-dts-authority-and-host-parity.md) |

**结论**：侧车作为 JS 的编写自由度不是短板；真正的短板是 **contract 语义词汇表、包级 `.nudo.js` 发布/解析/信任协议，以及契约编写、迁移和 IDE 闭环**。

## 3. 路线图总览

| 阶段 | 主题 | 核心交付 | 依赖 | 退出条件 |
|---|---|---|---|---|
| **P0** | 规范与决策 | contract 一等公民 ADR；包契约发布/解析/信任规范；契约 IR 与投影边界；修正旧文档中的类型级 non-goal 口径 | 无 | ADR/规范落地；包布局与信任模型无歧义；硬约束保持 |
| **P1** | 契约表达力 | `NudoConstraint`/builder 覆盖 `Shape`/Abs 已有形状；JS-native 类型级组合；自定义谓词/品牌投影策略；单语义层一致性 | P0（IR 方向） | 公共 API 构造语料可表达、可执法、可投影或显式诊断 |
| **P2** | 包级 `.nudo.js` 生态 | 包发布 `*.nudo.js` 协议；`node_modules` 契约解析；信任/沙箱；`.d.ts` 单向互操作生成；版本/API diff | P0；与 P1 并行推进发布格式 | 依赖包契约可被消费；无 `.d.ts` 也能完成 API 契约；信任测试通过 |
| **P3** | 编写、迁移与 IDE | 官方模板/草稿/覆盖率；TS→JS+contract 迁移；包契约 IDE 解析、workspace diagnostics、契约补全/重构 | P1 + P2 | 真实 TS 仓库迁移闭环；IDE 可解析依赖契约并提供工作区反馈 |
| **P4** | 规模、默认门禁与生态 | 默认严格门禁与覆盖度量；持久化项目图/缓存；大图内存；guard/schema/standard/migrate 1.0；信任/CI 与生态集成 | P1–P3 | 默认体验可替代 TS 的日常安全网；性能/信任/生态指标可复现 |

## 4. 阶段详情

### P0：契约一等公民规范与决策

**交付**

1. 新增 ADR（建议 `adr-0002-contract-first-package-ecosystem.md`）明确：
   - contract 是 Nudo 生态真源；`.d.ts` 是单向互操作投影；
   - `*.nudo.js` 是包公共契约产物；源码侧车与发布产物的关系、入口/子路径/re-export/default/CJS 绑定规则；
   - `package.json` 契约入口约定（例如 `nudo.contracts` 或 `exports` 条件；需 ADR 二选一，不能长期隐式约定）。
2. 包契约规范草案：
   - 产物命名/布局、可发布文件清单、确定性/哈希/版本/ABI；
   - API 兼容性/弃用/API diff 语义；
   - 包契约缺失、损坏、版本不匹配、循环依赖时的诊断与 fail-closed 行为。
3. 信任模型草案：
   - 依赖包 `.nudo.js` 是 JS；定义受限声明子集、沙箱/worker 隔离、签名/allowlist/trust 配置；
   - 禁止在默认情况下静默执行未知 `node_modules` 契约；
   - 明确缓存可信边界（缓存失效、依赖指纹、缓存投毒）。
4. 契约 IR 方向：
   - 扩展 `NudoConstraint`/`Pred` 还是引入可投影的契约 AST；无论选哪种，必须与 `Abs` 语义一致、不造第二套类型 IR；
   - 自定义谓词/品牌/不可投影节点的投影规则（guard/schema/standard/dts 要么翻译，要么显式 unsupported）；
   - `contract --from-dts` / `--draft` 只作为迁移/编写辅助，不是运行时真源。
5. 同步修正文档口径：更新 [refine-derivation.md](../refine-derivation.md)、[cli-semantics.md](../cli-semantics.md)、[limitations.md](../limitations.md)、[projection-support-matrix.md](../projection-support-matrix.md)、[hof-relations.md](../hof-relations.md) 与网站 limits/vs-typescript 中“类型级编程 non-goal”的旧表述；解决 re-export/default/CJS 绑定规则文档冲突。

**验收**

- ADR 与包契约规范评审通过；`*.nudo.js` 包布局、入口解析、信任模型无未决歧义；
- 硬约束（Route A、不排除 `build`、单 Abs、fail-closed、Phase 4 默认关闭）逐条写入规范；
- 现有测试与采用矩阵不回归。

### P1：契约表达力与语义内核

**交付**

1. **形状/公共 API 覆盖**：补齐侧车 builder/`NudoConstraint` 对 `Shape`/Abs 已有及公共 API 常见构造的表达：
   - `tuple`（固定前缀/rest/洞位）与对象 `index` 签名（string/number key）；
   - `eff`（Promise/Generator 容器）、`brand`（内建/用户品牌）、`class`/构造器/`this`/继承；
   - `fn.overloads`、`readonly`/协变逆变、`optional`/rest/默认参数、`any`/`unknown`/`never` 语义；
   - 对象 `view`/`internal`/`symbolKey` 等公共 API 可能出现但当前侧车缺少的形状。
2. **JS-native 符号类型级组合**：
   - 在 `bind/ref/rel` 显式 binder 之上补齐公共 API 所需的泛型参数、条件/映射/`keyof`/indexed access/`infer`/模板字面量/关系返回的 JS-native 等价表达；
   - 不引入 TS 类型语法；不要求逐位复刻 TS 编译器 IR；
   - 对任意/复杂类型级计算设定明确支持边界与显式诊断，不用静默 `any` 代替。
3. **自定义谓词/品牌策略**：
   - 允许侧车表达运行时品牌/谓词/数值界/长度界等 TS 类型做不到的约束；
   - 明确哪些节点可投影到 guard/schema/standard/dts，哪些只在 check/contract 执法；不可投影时显式 fail-closed 诊断。
4. **单语义层一致性**：
   - 扩展 Abs/契约映射，check/dts/guard/schema/standard 共享同一语义决策；
   - 建立契约语料与跨面 conformance：每个新增构造都要有 check 执法、投影结果或显式 unsupported 诊断。

**验收**

- 公共 API 语料（泛型/HOF 关系、条件/映射/keyof/indexed/infer、模板字面量、tuple/rest、index signature、overloads、class/this、brand、eff）全部有可执行契约与回归；
- 新增构造在 check 与各投影面之间无静默分歧；不支持项有诊断码和文档；
- `Abs` 仍是唯一类型本体，没有新增平行类型系统。

**当前进度（2026-12-22）**

- P1.2.0–P1.2.4（tuple/brand/eff、record/readonly 字段、optional/rest + overloads、bind/ref/rel + macros）与 P2.13 `klass`/`ctorSig` 已落地。
- P1.2.5 已落地：`rel` 投影 fail-closed——带 `rel` 的契约在 guard/schema/standard 整条 entry unsupported（`EntrySemantics.relational`，path `entry`），不再静默降级为数值域；dts 维持域类型 + `Contract:` 注释。
- P1.2.6 已落地：自定义 brand 消费者谓词注册表——`GuardOptions`/`SchemaOptions`/`StandardOptions.brandRegistry` 与 CLI `nudo export --brand-registry <specifier>`；生成模块按名调用注册表谓词（`import * as __nudoBrands from "<specifier>"`），缺导出/非函数/抛错 fail-closed；未配置时自定义 brand 仍 unsupported；契约不序列化 JS，包契约不能自注册，API hash 不变。
- P1.2.7 已落地：readonly 数组/tuple——`array(...)/tuple(...).readonly()` 降级为 Abs `arr`/`tuple` 的 `readonly: true`（字段位置仍是 `NudoField.readonly`）；dts 发射 `readonly T[]`/`readonly [...]`，校验器忽略；check 在 body 求值期对对象字段与只读容器上的写、`delete`、下标写、`length` 写与数组 mutator 报 error `nudo:readonly-write`（不改变运行时语义）；契约缓存 v13。
- P1.2.8 已落地：字符串 `startsWith`/`endsWith` 谓词——`string().startsWith("on")` / `.endsWith(".md")`；check 判字面量与更紧模式（符号字符串 unproven）；dts 发射 `` `on${string}` `` / `` `${string}.md` ``（并存取交集）；guard/schema/standard 仍只校验 `string` 域；契约缓存 v14。
- P2.14 已落地（2026-12-22）：`klass` 单继承——`klass(name, instance, ctor?, statics?, { extends: Base })`，基类实例/静态成员加载期合并（override 经 `leqAbs` 兼容校验，optional/readonly/字段↔方法修饰须一致），省略构造器继承基类构造器（`ctorInherited`），dts 发射 `declare class D extends Base`（仅自有成员、继承构造器省略 `constructor`、基类须同模块导出 `klass`），包 API hash/diff 纳入 `extends`/`ctorInherited`，契约缓存 v15；多继承/mixin 与嵌套 klass（`extends` 槽除外）仍 fail-closed。
- P1.2.9 已落地（2026-12-23，语义残余收口）：primitive + Pred 契约（`string().min(1)` / `number().gt(0)` / union / `sum` 实参）在调用点补做原语域检查，不改变结构通道；`rel(...)` 返回契约在调用点对有限数值字面量实参（含 `x ± constant`）常量化后用既有返回证明通道裁决，符号/不可解析实参仍 fail-closed 为 `unproven-return`，投影面 `relational` fail-closed 不变。
- 关闭/不做：开放泛型条件与 `infer`（保持显式 unsupported）；显式 `in`/`out` 变异注记（无用户可写泛型声明，N/A）；开放式正则模板（P1.2.8 只做前缀/后缀）；`view`/`internal`/`symbolKey` 仍缺采用证据。

### P2：包级 `.nudo.js` 发布、解析与信任

**交付**

1. **发布协议**：包发布 `*.nudo.js`（或经规范允许的 contract bundle）；`package.json` 声明契约入口/子路径映射；确定性、版本/API hash、可复现发布；npm 包不再必须发布 `.d.ts` 才能被 Nudo 消费。
2. **解析与绑定**：从 `node_modules` 解析依赖契约，覆盖 package entry、subpath exports、re-export、`export default`、CJS 静态导出；契约优先于 `.d.ts` harvest；缺失/损坏/版本不匹配按规范 fail-closed 或显式诊断；CLI/LSP/agent 使用同一 resolver。
3. **信任/隔离**：实现依赖契约的信任策略（受限契约模块、worker/sandbox、签名/allowlist/trust 配置、capability 限制）；默认不静默执行未知依赖契约；缓存与依赖指纹/失效规则同源。
4. **`.d.ts` 互操作**：从同一份 contract 单向生成 `.d.ts` 供 TS 消费者；保留 `--from-dts` 作为迁移草稿入口；提供包级契约测试/导出工作流（`contract --emit` / `export --format dts`）。
5. **包治理**：包版本/API 兼容性 diff、deprecation、包契约健康检查；契约变更进入 CI/健康门禁。

**验收**

- 构造依赖包 fixture：B 发布 `*.nudo.js`（含子路径/re-export/default/CJS），A 无需本地侧车、无需 `.d.ts` 即可在 `check`/LSP 中消费 B 的契约；
- 契约缺失/损坏/版本不匹配/循环/不受信包均有确定诊断；
- 信任/沙箱测试通过；`.d.ts` 可由契约生成且无 drift；
- `build` 仍不在默认排除列表。

**当前进度（2026-12-21）**

- P2.0 已落地：manifest 声明/校验 + 受限 AST 运行时 + 模块图/check 消费 + 契约闭包指纹缓存。
- P2.1 已落地：消费者 `nudo.packageContractTrust` 显式 opt-in；先受限后可信 JS 回退；trust 状态进缓存/指纹；非沙箱。
- P2.2 已落地：`nudo export --format dts <file.nudo.js|file.nudo.mjs>` 经共享 `constraintToEntryAbs`/dts face 单向生成 `.d.ts`（`fn` 参数/返回/可选/rest/overloads/bind·ref/readonly/index/tuple/eff/brand 既有降级、值约束、escape marker、default/re-export 扁平化；`--out`/gate/json/本地先受限后可信加载）；任意非约束值/非法对象袋 `nudo:contract-not-projectable`，加载/marker 错误 `nudo:contract-load`，诊断非空不输出不落盘；P2.13 起 `klass` 生成 `declare class`，普通对象袋递归投影为对象类型（不猜测 class）。
- P2.3 已落地：确定性包契约 API hash（`nudo-package-api-v1`，导出/shape 字段规范排序、lazy 展开、非法值 fail-closed）；保守 API 兼容性 diff（新增 compatible；删除/变化 breaking）；manifest `nudo.contractApiHashes` 期望 hash 校验（非法 manifest `nudo:contract-load`，不匹配 `nudo:contract-version-mismatch` fail-closed，纳入指纹）；包健康检查服务 API 与 `nudo contract --api-hash` / `--api-diff <base> [--fail-on-breaking]` / `--health [pkgDir]` CI 门禁（默认受限运行时，`--trusted` 显式 opt-in；无契约仅 info 提示）。
- P2.4 已落地：导出级 `.deprecated(reason?)`（`fn(...)`/值约束根；嵌套/宏/非法 reason fail-closed；不改变 Abs/check 义务）；经 `EffectiveContract.deprecation`、契约缓存 v10 传播到 `nudo contract` 行/JSON、dts `@deprecated` JSDoc（函数/重载/默认/值声明）、API hash/display 与健康检查 `nudo:contract-deprecated` info。
- P2.5 已落地：`nudo check` 解析到被调方 `EffectiveContract.deprecation` 时在每个调用点发不挡门禁的 `nudo:contract-deprecated` warning（含 reason、行列号、替换建议）；覆盖同文件/侧车本地调用、`.call`/`.apply` 间接调用、跨文件导入及包契约调用；声明处/非弃用导出不告警，不改变 Abs/执法。
- P2.6 已落地：Ed25519 包契约签名（`nudo.contractSignatures` + 消费者 `packageContractTrust.keys`）；确定性载荷绑定包名/版本/子路径/声明 API hash 与静态相对 `.nudo.js` 闭包 SHA-256；受信任且配置 key pin 的依赖加载在任意运行时执行前验签，缺失/未知 key/篡改 fail-closed 为 `nudo:contract-signature`；`keys` 非法按空 trust 策略；keySet 指纹进缓存过期；`nudo contract --sign <file> --key-id <id> --key <private.pem>` 输出签名声明。
- P2.7 已落地：escape marker `deprecated: true | reason` 与 `fn(..., { deprecated })`；`EffectiveContract.deprecation` 单源传播、契约面缓存 v11、dts `@deprecated` JSDoc、包 API hash/display、健康检查 `deprecations` 与 `nudo check` 调用点 warning；非法形态 fail-closed。
- P2.8 已落地：依赖包契约 CommonJS 静态导出（`exports.foo` / `module.exports.foo` / `module.exports = {…}` / `module.exports = <expr>` → `default`）进入受限解释器与可信 JS 重写（含相对 `.nudo.js` 依赖）；静态导出按声明顺序合并、重复/保留名与动态/嵌套/非顶层赋值 fail-closed；可信回退把具名 `export { … } from` 改写为 `import` + 别名导出、显式拒绝 `export *`（`nudo:contract-load`）；CJS/re-export 发布边界写入协议 §3/§8.8。
- P2.9 已落地：可信 JS 回退在独立 `worker_threads` worker 中执行（受限运行时仍优先；仅失败后启动）；worker 执行同一 `execNudoModule` + CJS/re-export 改写 + 校验，plain graph（`nudo-package-contract-graph-v1`）经 `SharedArrayBuffer`+`MessagePort` 同步回传，保留约束身份/循环 `lazy()` thunk/`int`/`readonly`/deprecation；非法导出值 fail-closed；有界等待（`NUDO_PACKAGE_CONTRACT_WORKER_TIMEOUT_MS`）与内存上限（`NUDO_PACKAGE_CONTRACT_WORKER_MAX_OLD_MB`），超时/启动失败/非法响应均 `nudo:contract-load` 且强制终止 worker（不回退主线程执行）；**仍非安全沙箱**。
- P2.10 已落地：可信 worker `execArgv` 强制 Node `--permission`（Node 22 回退 `--experimental-permission`），不授予 fs 写/子进程/addons/WASI/FFI/inspector、支持版本的网络与 dist 模式 worker；dist 只读 service dist + 运行依赖包根（含 pnpm symlink/祖先 node_modules）+ 契约包根/契约文件；source 模式因 tsx/esbuild 放宽工作区读与 worker；`env` 仅传 `PATH`/预算变量/tsx 配置，stdout/stderr 隔离；无权限模型支持 fail-closed。
- P2.11 已落地：LSP `makeBufferAwareLoadModule` 将 `defaultLoadModule` 的 `resolvePath` / `loadExternalModule` / `packageContract` 非枚举能力透传到 buffer-aware loader；LSP check/agent/诊断与依赖指纹消费依赖包契约（与 CLI 同一 resolver/trust）；新增 LSP package-contract loader 回归。
- P2.12 已落地：Linux 且 bwrap preflight 成功时可信 JS 在 `bwrap --unshare-pid --unshare-net --unshare-ipc --unshare-uts --die-with-parent --new-session --clearenv` 子进程中执行；只读挂载运行库/依赖根/契约根，`/out` 临时结果绑定并仅允许写结果文件；worker 入口支持 child argv JSON 模式复用图 codec；无 bwrap/非 Linux 回退 P2.9/P2.10 worker+权限模型；`NUDO_PACKAGE_CONTRACT_OS_SANDBOX=0` 禁用、`NUDO_PACKAGE_CONTRACT_BWRAP` 覆盖路径。
- P2.13 已落地（Option A，owner 批准）：additive Abs facet `ctorSig`（`FACET_SPECS` `abs-ref`）与导出根 `klass(name, instance, ctor?, statics?)` 契约；类值 Abs 为 `brand(name, statics, ctor:true)` + `facets.ctorSig`（构造器 `fn` Abs，返回实例 `brand(name, instance)`）；`$new`/check 执法构造器与类方法、无 `new` 调用失败、`.d.ts` 发射 `declare class`、包 API hash/diff/health 纳入类模型、契约缓存 v12；嵌套 `klass`/构造器返回/overload/静态 `This`/继承与类值 validator 面 fail-closed（单继承后由 P2.14 支持）。
- P2.14 已落地（2026-12-22）：`klass` 单继承——`{ extends: Base }` 加载期合并基类成员与 `leqAbs` override 校验、省略构造器继承基类（`ctorInherited`）、名义类链 `leq` 走既有 `getClassChain`、dts `declare class D extends Base`、API hash 纳入 `extends`/`ctorInherited`、缓存 v15。
- 仍待实施：非 Linux/无 bwrap 原生沙箱与自定义 seccomp；多继承/mixin 与类值 validator 面投影（随 P1.2.6 消费者注册表决策一起处理，类值本身仍 unsupported）；LSP workspace 全量契约补全/重构仍归 P3。

### P3：契约编写、迁移与 IDE

**交付**

1. **契约编写体验**：官方契约模板/风格；`--draft` 在现有 callsite/directive 证据之外提供 body-read/symbolic 建议（仍保持“建议不发明义务”）；接受/推广工作流；契约覆盖率报告/门禁；contract lint/format；侧车 import/复用。
2. **迁移路径**：`nudo-migrate` 从“机械 TS→JS”扩展为“TS→JS + contract 草稿/发布”；复用 `.d.ts` 迁移 preflight；迁移后不依赖 TS 注解；不静默改 `package.json`，但给出契约发布/依赖替换步骤。
3. **IDE/LSP**：
   - 解析依赖包 `.nudo.js` 契约；workspace diagnostics 与项目图；
   - 契约 hover/completion/inlay/CodeLens/rename/code actions（创建/更新/修复契约）；
   - open-buffer 侧车真值；普通 JS 文件默认分析（`analysis.mode=all` 的可用体验）；
   - 与 VS Code/Zed/Neovim/Helix 客户端缺口对齐。
4. **Agent/CI 闭环**：`check`/`contract`/`test` JSON 信封中的契约修复 actions；包契约缺失/漂移可机器处理。

**验收**

- 选取真实 TS 仓库（如 `ms` / `yargs` 或等价 fixture）完成“JS + contract”迁移：`check` / `test` / `contract` / `export` 通过，TS 注解不再参与分析；
- IDE 能解析依赖包契约、提供工作区诊断和契约补全/修复；
- 迁移/编写文档与官网指南同步。

**当前进度（2026-12-22）**

- P3.1（首片）已落地：`nudo contract --coverage <paths...> [--min-coverage <percent>] [--json]` 报告导出可调用契约覆盖率（`handwritten`/`generated` 计为已覆盖，`implicit` 未覆盖；本地条目排除），支持聚合阈值门禁、单对象 JSON 报告、路径/用法错误 `pathErrors[]` 与侧车装载诊断 fail-closed；服务 API `contractCoverage` 复用 `contractSurface`。覆盖率只是编写信号，不是质量证明；无导出可调用条目显式报告 `total: 0` / `100%`。
- P3.2 已落地：`nudo contract --lint <paths...> [--json]` 复用 `contractSurface` 报告契约装载/绑定错误、额外形参、矛盾/不可判定合取与 `*.nudo.js`/`*.nudo.ts` 侧车生成段元数据漂移；`nudo:contract-lint` 为可格式化/需 refresh 的样式诊断。`nudo contract --format <paths...> [--write] [--json]` 默认预览 diff，`--write` 原子写盘，仅规范化 `@generated` 段头、`// source:`、`// evidence:`、`// derived-from:` 行，保留手写内容/BOM/行尾；缺失元数据不发明（`--emit` 刷新），不可解析侧车 fail-closed。服务 API `lintContractFile` / `formatContractFile`；单对象 JSON 报告与路径/用法错误 `pathErrors[]`。
- P3.3 已落地（契约修复 actions）：契约族诊断在 `check --json`（`issues[].actions`）、`test --json`（带 `code` 的 `diagnostics[].actions`）、`contract --lint/--coverage --json` 与 `contract --health --json`（`diagnostics[].actions`）使用同一 `CheckAction` 枚举（新增 `format`），由 core `actionsForIssue` 单一来源派生：`contract-load` → 只读 `nudo contract --lint <file>`；`contract-param-mismatch` → `relax`（hint = 合法形参名）+ `draft`；`contract-conflict` → `relax` + `draft`；`contract-deprecated` → `callsite`（hint = 弃用原因/替代）；`contract-lint` → 可格式化时 `format` + `emit`，否则 `emit`；`contract-missing` → `draft`；`contract-version-mismatch` → `nudo contract --api-hash <contract>`；`contract-signature`/`name-clash`/`cycle`/`analysis-failed` → 仅 `info`。带目标的命令把信封文件附在末位（shell 引用）；没有任何一条改写契约文本；`nudo:contract-analysis-failed` / `nudo:contract-json-payload-invalid` 收编进 `DIAG` 注册表。
- P3.4 已落地（2026-12-22）：官方契约模板与复用工作流——`nudo contract --template <kind>`（`fn`/`shapes`/`klass`/`package`/`directive`，stdout 可直接落文件，`--json` 回显，未知 kind/位置参数/模式混用用法错误）；文档补齐模板目录与侧车 import/复用工作流（`/// @nudo:import`、侧车相对 `.nudo.js` 导入、`--lint`/`--format`/`--draft`/`--emit` 审阅链）。
- P3.5 已落地（2026-12-22）：`nudo-migrate --contracts`——plan/apply 信封与报告附带建议性契约工作流（逐目标侧车/草稿路径与 draft/lint/emit/coverage/apiHash 命令、`.d.ts` 的 `nudo contract --from-dts` 预检、建议 `nudo.contracts` 条目与发布命令/说明）；`apply --write --contracts` 写出可审阅 `*.nudo.draft.js`，永不改 `package.json`、不提升为 ambient 侧车。
- P3.6 已落地（2026-12-22）：LSP `workspaceDiagnostics: true` 与 `workspace/diagnostic`——有界确定性扫描带侧车源文件（复用共享 `collectPullDiagnostics`）与契约模块（仅语法检查），跳过 `node_modules`/`.git`/点目录、不跳过 `dist`/`build`；能力钉与协议回归。
- P3.7 已落地（2026-12-22）：契约族 quickfix 物化与 `--api-diff` 机器动作——`materializeAction` 新增 `contract-param-mismatch` 侧车形参改名（唯一候选 + 复检门）与 `contract-lint` 元数据规范化（`check --fix` / LSP 共用）；`--api-diff --json` 每项 change 与顶层带 `actions[]`（breaking → `callsite`；每项 → `emit` api-hash）。
- P3.8 已落地（2026-12-22，迁移闭环验收 fixture）：`packages/nudojs/src/__tests__/migration-contract-acceptance.e2e.test.ts` 用等价真实包 fixture（`mini-format`：带类/可选选项 shape/默认导出/`@nudo:case` 的 TS 源 + `.d.ts`）跑通公开 CLI 全链：`nudo-migrate apply --write --contracts` 写出 JS 与不可 ambient 绑定的草稿 → 审阅为手写 `*.nudo.js` → 退役 `.ts`/`.d.ts` → 手写 manifest `nudo.contracts`/`nudo.contractApiHashes` → `nudo check`（0 error/0 warning）、`nudo test`（case 通过）、`nudo contract --lint` / `--coverage --min-coverage 100` / `--health` 全绿、`nudo export --format dts --out types` 生成函数/默认/类声明；迁移后 JS 无 TS 注解，执法只来自契约（证据与步骤见 `2026-12-20-real-repo-adoption-closure.md`）。
- P3.9 已落地（2026-12-22，IDE 契约补全与边界收口）：`lsp-contract-completion.test.ts` 钉住侧车契约形参 shape 驱动函数体内成员补全（契约字段不出现在实现体也可见）；§6.7 第 7 条决定落定——IDE 项目图不在 P3 另建持久图，workspace diagnostics 为 P3.6 有界扫描，跨文件导航/包契约解析复用共享 service resolver/loader 与 buffer-aware 能力，持久增量项目图归 P4；`analysis.mode` 默认保持 `"exports"`，宿主/客户端可经 `initializationOptions`/`didChangeConfiguration` 设 `analysis.mode=all`（已有测试钉住）。
- P3.10 已落地（2026-12-23，契约草稿显式提升）：`nudo contract --accept <draft...> [--write] [--dry-run] [--force] [--json]` 把审阅后的 `*.nudo.draft.js` / `*.nudo.draft.ts` 提升为同源正式侧车（剥离 draft 头部、默认预览、写入前校验、已有目标需 `--force`、绝不改源码/草稿/`package.json`，与其它 contract 模式互斥）。
- 仍待实施：LSP 契约 hover/completion/项目图的采用驱动深化（当前面已覆盖，按真实编辑器采用证据再扩）；契约草稿自动提升为正式侧车（保持人工审阅，不做自动覆盖；显式提升已由 `nudo contract --accept` 提供）；`--api-diff` 自动改写消费者（保守只给 actions）；真实仓库（如 `ms`/`yargs`）复测按 `2026-12-20-real-repo-adoption-closure.md` 记录，不作为 P3 阻塞。

### P4：规模、默认门禁与生态收口

**交付**

1. **默认门禁**：从 `profile adoption` 过渡到可用的“近 strict”默认门禁档与覆盖度量；内部/未使用代码、未约束入口、预算截断有明确信号；官方契约模板与覆盖门禁（原 backlog S2 落地）。
2. **性能与增量**：持久化项目图/增量分析；`check`/`test`/`export`/`contract` 缓存；包契约图解析缓存；大依赖图内存与 worker 并行；公开冷/热/CI/内存基准。
3. **生态工具**：`@nudojs/guard` / `schema` / `standard` / `migrate` 稳定版；Vite 插件、VS Code/编辑器集成；typed lint/API 文档/契约注册表/发布工具；公开成功案例。
4. **信任与 CI**：不可信 PR 的隔离执行/worker、缓存签名、CI 配方；明确可信仓库与不可信仓库的采用边界。
5. **证据驱动残余**：生成器 CPS、fork 动态写、Phase 4 等只在真实采用触发且通过设计评审后推进，不作为路线图前置。

**验收指标**

- 默认 `nudo check` 的覆盖/误报/漏报有可复现基线，足以替代团队日常 TS strict 检查的主要安全网；
- 真实仓库冷/热/CI/内存基准和 TS/替代方案对比可重复；
- 包契约解析、信任隔离、IDE 工作区体验和迁移闭环均有端到端 fixture；
- 公开文档明确“可信仓库/不可信仓库”的边界，不用 soundness 或默认排除换绿灯。

**当前进度（2026-12-22）**

- P4.1（首片）已落地：`near-strict` 门禁 profile——`nudo init` 默认写入 `nudo.check.profile: "near-strict"`；L1 契约违例保持 error，L2 `nudo:entry-may-throw` 对有显式契约（侧车 `fn(...)` / generated 侧车 / `@nudo:contract` / `@nudo:throws`）的入口保持 error、未约束入口降为 warning；`nudo:module-throw` 保持 error；`adoption` 仍是显式全入口迁移档，`strict` 仍是 CLI 默认真值源；显式 `--entry-throws` 覆盖 profile。官方契约模板（P3.4）与 `nudo contract --coverage --min-coverage`（P3.1）已覆盖“模板 + 覆盖门禁”两项；预算截断/未约束入口/内部降级已有 `budget` 摘要与 `nudo:entry-may-throw` / `nudo:unnamed-entry` / `nudo:internal` 等显式信号。
- P4.2（首片，2026-12-22）：包契约图解析磁盘缓存——`nudo.cache` 开启时，成功加载的包契约导出图（`PackageContractGraph` 数据编解码）落到 `package-contract` 命名空间；键绑定入口/包根身份、`trusted|restricted`、执行预算与入口内容哈希，命中前对闭包文件逐一重哈希，损坏/陈旧 fail-open 回受限解释器或可信 worker/bwrap；服务 `export --format dts <file.nudo.js>`、`contract --health` 与依赖包契约解析，继承 `nudo.cache.sign`。
- P4.2（第二片，2026-12-22）：`test` / `health` 报告磁盘缓存——`nudo test` 缓存 `CaseJson` + 断言报告 + env 失败记录（`test` 命名空间；键含 `--both-paths`/`--only` 选择、analysis 配置与 diagnostics tier；`--from`/`--freeze`/`--abs` 不读写；`nudo.cache.sign` 预检 fail-closed）；`nudo health` 缓存 `HealthReport`（`health` 命名空间；不含 `file`，命中时实时重算 `configShape`；`--from` 不读写）；两者只存可 JSON 化报告事实（不存 Abs/AnalysisResult），损坏/版本不符/结构非法 fail-open 重算。
- P4.2（第三片，2026-12-22）：`contract --emit` 直写分支缓存——`emitContract` 结果落 `contract-emit` 命名空间；键绑定源码/侧车/依赖/env/analysis 配置/能力档 + `mode`/`all`/有序 `fnNames`/cwd；`--from`/缓冲源/自定义 loader 不读写；命中非 dryRun 时补执行原子写盘（写盘副作用不丢）；root 驱动派生分支仍现场分析；损坏/结构非法 fail-open 重算。
- P4.2（第四片，2026-12-22）：公开缓存基准——`benchmark/cache/run.mts`（`pnpm run benchmark:cache`）用真实 CLI 进程跑 `check`/`test`/`contract --coverage`/`contract --emit --all --dry-run`/`export --format dts`（包契约图）四相（无缓存基线 / 冷缓存 / 热缓存=CI restore / CI 单文件编辑），经 `--import` exit hook 记录子进程 max RSS 与 `.nudo-cache` 体积/命名空间，输出 `docs/reports/cache-perf-baseline.{md,json}`（gitignored）；`benchmark/cache/README.md` 钉住可加速边界（`coverage` 仍逐文件分析、近持平诚实体现在报告中）。
- P4.2（第五片，2026-12-22）：root 驱动派生分支缓存——`deriveFromRoot` 结果落 `derive` 命名空间（`roots`/`DerivedExport` 行；不存 Abs/AST/AnalysisResult）；键绑定源码/autoBind/侧车内容/依赖闭包/项目 env 名/有序去重 `fnNames`；约束对象上的链式方法落盘前剥离，含 `lazy` 函数闭包或 `graphError` 不入盘；损坏/结构非法 fail-open 现场重算；自定义 loader 不读写；`emitDerivedFromRoot` / `contract --emit` root 驱动分支消费该缓存；继承 `nudo.cache.sign`。
- P4.2（第六片，2026-12-22）：`export` 整条投影链磁盘缓存——`nudo export` 的 guard/schema/standard 投影结果与 nudo 权威 `.d.ts`（chunks/有效性裁决/闸门状态/证据参数/未发布导出）落 `export` 命名空间；键绑定源码/侧车/依赖/env/analysis 配置/能力档 + `diagnostics` 档 + 格式/投影选项；`.d.ts` 另绑定权威请求、闸门开关与 TypeScript 版本/最近 tsconfig/ambient 声明指纹；`*.nudo.js` 包契约输入的 dts 投影亦入 `export`（绑定包契约加载指纹与同一闸门环境，缓存项目按 `node_modules` 外沿消费者项目解析）；tsc 权威通道不缓存；命中跳过分析器/投影包/闸门并按当前调用形态重放（`--out` 补写盘、展示路径/诊断文案按当前 cwd 单源重算）；损坏/结构非法 fail-open；阻断级导出诊断不入盘；CLI `nudo.cache.sign` 预检 fail-closed（覆盖 `node_modules` 内包契约所属消费者项目）；公开基准新增 `export --format guard src/mod00.js` 与 `export --format dts src/mod00.js` workload。
- P4.3（首片，2026-12-22）：`nudo contract --api-docs` API 文档生成——`nudo contract --api-docs <paths...> [--out <file>] [--json]` 从导出契约表面生成确定性 Markdown（与 `nudo contract` 同条目；省略本地辅助函数、包含并标注 `implicit`；含来源徽标/弃用/escape/extraParams/别名说明）；只读且 fail-closed（路径/侧车/分析错误与不可满足导出契约 exit 1 且不写 `--out`）；`--out` 原子写盘并创建父目录；`--json` 输出 `{ ok, files[], out?, written?, pathErrors?, targetErrors?, diagnostics? }`；与其它契约模式、`--from`/`--fn`/`--all`/`--write`/`--force`/`--dry-run`/`--exit-on-diff`/治理旗标互斥。
- P4.3（第二片，2026-12-22）：`nudo contract --registry` 契约注册表与发布就绪目录——`--registry <paths...> [--out <file>] [--json] [--trusted]` 从包目录（或其 `package.json`，走 `--health` 同源 manifest 扫描：`nudo.contracts`/`exports.nudo`/`files`/`contractApiHashes` 校验）与显式 `*.nudo.js`/`*.nudo.mjs` 文件构建确定性 `nudo-contract-registry-v1` JSON；条目按 file/subpath 排序，含 package/version/subpath/source/apiHash/declaredApiHash/apiHashMatches/fingerprint 与逐导出 `{ exportName, kind, hash, display, deprecation? }`；manifest/加载/hash 不匹配 fail-closed（`diagnostics[]` 带 `actions[]`），路径错误 `pathErrors[]`；`--out` 仅在 ok 时原子写 `{ schema, entries }`；只读绝不改 `package.json` 或契约文件；与其它契约模式及治理旗标互斥。
- P4.3（第三片，2026-12-22）：Vite 插件依赖监视与 HMR——分析侧读取的侧车、path-env 模板、项目 `package.json` 与 `@nudo:` 加载模块经 `addWatchFile` 进入 Rollup/Vite watch；dev 模式 `hotUpdate`（Vite 6+）与 `handleHotUpdate`（Vite 5）把这些非运行时文件变更映射回受影响源模块重新 transform；普通运行时模块 HMR 保持由 Vite 处理；依赖反向表在 `buildStart`/config 解析清空、跨 `watchChange` 保留；`addWatchFile` 缺失的宿主上下文安全跳过。
- P4.4（首片，2026-12-22）：`nudo check --isolated`——在 Node 权限模型子进程中执行整条 check（只读文件系统、禁写/网络/子进程/addons/WASI/inspector/FFI，构建后的 CLI 禁 worker；仅传白名单环境、缓存关闭；继承 stdio 与退出码）；拒绝 `--watch`/`--fix`/`--write`/`--only`/`--dry-run`/`--gitlab`；缺少 `--permission`/`--allow-net` 时 fail-closed；隔离测试覆盖输出对等、env/写盘/子进程阻断与缓存关闭；文档明确宿主文件只读仍可读、不替代无密钥一次性 runner 与容器。
- P4.4（第二片，2026-12-22）：缓存签名预检与 fail-closed 收口——`nudo contract` 的 `--api-docs` 与治理/注册表模式（`--api-hash` / `--api-diff` / `--health` / `--registry`）加入 `nudo.cache.sign` 预检（目录/包契约路径按缓存所属项目解析，`node_modules` 内契约归消费者项目；缺 key 或 sign 形状非法时走各自 usage-error 信封且不写 `--out`）；`package-contract` 图缓存解析不再 catch 吞掉 `DiskCacheSignError`，服务/library 调用面 fail-closed；隔离 check 子进程因缓存被禁用而跳过签名预检（signed 项目无 `NUDO_CACHE_KEY` 仍可隔离运行）。
- P4.3（第四片，2026-12-23）：LSP 增量 workspace 诊断与 stale 缓存修复——`workspace/diagnostic` 报告带确定性 `resultId`，按客户端 `previousResultIds` 返回 `kind: "unchanged"`（省略 items）；每个 LSP server 实例持有按目标路径有界的报告缓存，键含内容指纹、打开文档版本与项目配置，watched 文件/依赖 buffer/配置/工作区根变更时清空；修复未打开文件在固定版本下源码变化仍命中旧 `AnalysisResult` 的 stale 结果（`sourceHash` 纳入 `getCachedOrAnalyze` 命中条件）。
- P4.3（第五片，2026-12-23）：typed lint——`nudo check --lint` 从 Abs 签名派生 warning 级 `nudo:lint-unconstrained-param`（导出形参仍为无约束 `any`）与 `nudo:lint-unknown-inference`（形参/返回位含推导失败 `unknown`）；两码进入 `DIAG` / `CHECK_FACE_DIAG_CODES` 与 `actions[]`，人类/JSON/GHA/GitLab 一致输出；不改变退出码，未传旗标零变化，lint issue 不写入 check 缓存。
- P4.3（第六片，2026-12-23）：LSP 文档 pull 增量——`textDocument/diagnostic` 报告带确定性 `resultId`（与 workspace 共享 `{ uri, version, items }` 哈希）；客户端 `previousResultId` 命中返回 `{ kind: "unchanged", resultId }`，成功保留 `version`、陈旧/错误回落保持 `version: undefined`；未知/非目标文档返回稳定空报告。
- P4.3（第七片，2026-12-23）：`benchmark/dx-compare` 对比 DX 基线——生成同一 7 模块包的 JS + `*.nudo.js` 契约面与 strict TS 面，以全新 CLI 子进程冷/热运行 `nudo check --json` 与 `tsc --noEmit --incremental`，记录墙钟、子进程峰值 RSS 与诊断计数到 gitignored `out/dx-compare.{json,md}`；`pnpm run benchmark:dx`（`--quick` / `--self-check` / `--runs` / `--out`），README 明确合成夹具与不可外推边界。
- 仍待实施：P4.3 生态稳定版与工具（`contract --api-docs`、`contract --registry`、Vite 依赖监视/HMR、LSP 增量 workspace/文档 pull 诊断、`check --lint` 类型 lint、`contract --accept` 草稿提升与 `benchmark/dx-compare` 对比基线已落地；其余 guard/schema/standard/migrate 稳定版、Vite 插件/编辑器客户端集成其余深化、发布流程其余工具、公开成功案例）、P4.4 其余（更强 OS 级隔离/容器配方、不可信 PR 默认流水线集成）、P4.5 证据驱动残余（生成器 CPS、fork 动态写、Phase 4）保持暂缓。

## 5. 跨阶段验收与门禁

- 每个阶段先写规范/支持矩阵/诊断，再改实现；新构造必须有 check、投影、CLI/LSP 至少一条端到端回归；
- 聚焦/`--changed` 测试、`pnpm run lint`、`lint:tests`、`lint:hygiene`、`verify:links`、`git diff --check` 为合并门禁；
- 所有投影面共享语义层，不允许逐面复制 widen/optional/tuple/evidence 判定；
- 每个行为变化配 changeset；文档与测试同步，不保留过期 non-goal/矛盾绑定规则；
- 采用复测固定记录真实仓库矩阵，但不把真实仓库的预期 Route A `arg-count` 当作引擎 bug。

## 6. 待决策清单

1. 包契约入口格式：`package.json#nudo.contracts`、`exports` 的 `nudo` 条件，还是两者兼容？
2. 发布产物是逐文件 `*.nudo.js`、包级 bundle，还是两者都支持？源码侧车与发布契约如何映射？
3. 依赖契约信任模型：受限声明子集、worker/sandbox、签名/allowlist，默认策略是什么？
4. 契约 IR 扩展方式：扩展 `NudoConstraint`/`Pred`，还是引入可投影契约 AST？自定义谓词如何跨面表达？
5. `.d.ts` 从 contract 生成的覆盖目标与 tsc 权威退出时间表；`--from-dts` 的迁移边界。
6. 包契约版本/API 兼容性/deprecation 语义；缓存失效与依赖指纹。
7. ~~IDE 项目图/workspace diagnostics 与包契约解析的实现边界；是否默认 `mode=all` 及迁移节奏。~~ **已决（P3.6/P3.9，2026-12-22）**：P3 的 IDE 工作区面 = `workspace/diagnostic` 有界确定性扫描（带侧车源文件复用 `textDocument/diagnostic` 共享收集器 + 契约模块语法检查），不另建第二套 IDE 项目图/持久图（持久增量项目图归 P4 性能）；包契约解析复用与 CLI 相同的 service resolver/loader（P2.11 buffer-aware 能力透传）；`analysis.mode` 默认继续 `"exports"`，宿主/客户端设置可升 `"all"`（`initializationOptions` / `didChangeConfiguration` / 项目配置，已有回归）。

## 7. 明确不做 / 暂缓

- 不恢复 Route A 的 TS 注解语义，不把 TS 语法/类型体操语法搬进分析面；
- 不把 `.d.ts` 作为一等真源，不为 TS 生态复刻 `tsc` 编译器/emit/声明发布链；
- 不默认排除 `build`，不靠静默跳过构建产物换绿；
- 不默认启用 Phase 4 `cellPrototype`，不把生成器全量 CPS 作为前置；
- 不为追求绿灯放宽 fail-closed、把 `unknown` 伪装成精确契约，或在无信任策略下自动执行第三方 `.nudo.js`。

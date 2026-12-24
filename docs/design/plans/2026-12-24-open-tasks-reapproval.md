# 未完成事项汇总（待审批 / 2026-12-24）

> **状态**：**待审批**。本文件是 2026-09 至 2026-12 的 12 份计划按
> [`docs/README.md`](../../README.md) 生命周期清算后的**唯一现行计划**：
> 已完成计划的设计决策已并入对应设计文档并删除原计划正文；此处只保留
> **尚未闭环的候选任务**，按「建议保留 / 建议暂缓 / 建议关闭 / 待裁决」分组，
> 请审批后决定是否仍需要做。
>
> 各事项的现行行为与边界真源：[`limitations.md`](../limitations.md)、
> [`evaluation.md`](../evaluation.md)、[`kernel-merge.md`](../kernel-merge.md)、
> [`refine-derivation.md`](../refine-derivation.md)、
> [`projection-support-matrix.md`](../projection-support-matrix.md)、
> [`package-contract-protocol.md`](../package-contract-protocol.md)、
> [`cli-semantics.md`](../cli-semantics.md)、
> [`cache-invalidation.md`](../cache-invalidation.md)、
> [`babel-transform-integration.md`](../babel-transform-integration.md)。
>
> 审批方式：逐项回复「保留 / 暂缓 / 关闭」即可；标 `待裁决` 的项需要给出方向。

---

## 0. 已清算计划与决策去向（仅供核对，不再保留正文）

| 原计划 | 结论 | 设计决策去向 |
|---|---|---|
| `2026-09-19-close-remaining-dx-gaps` | P0-A A1–A8 / P0-B B1–B8 / A3 / B2 / A6 / S1 / S2 / S5 已交付 | 现行边界见 `limitations.md`、`cli-semantics.md`；残余 S3/S4 见 §2 B12 |
| `2026-09-22-remove-ast-eval` | 已完成（ast-eval 删除、Φ-native B、差分 oracle、fail-closed） | `evaluation.md`、`kernel-merge.md` |
| `2026-11-09-abs-improvement-plan` | ABS-01…12 / 14 / 15 / 16① / 18 已交付；ABS-13 残余结案不做 | `evaluation.md`（ABS-14 决策锚）、`generator-laziness.md`、`architecture-debt.md`、`persistent-cache.md`；未决见 §3/§4 |
| `2026-11-15-bug-audit-fix-plan` | 34/34 已修（D1–D8） | `adr-0001-semantic-index-and-evidence.md`、`semantic-decision-layer.md`、`refine-derivation.md`、`projection-support-matrix.md` |
| `2026-11-24-root-cause-eradication` | Phase 0–4 已交付；残余精度/性能项见下 | `evaluation.md`、`kernel-merge.md`、`limitations.md`、`adr-0001-semantic-index-and-evidence.md` |
| `2026-12-05-dts-authority-and-host-parity` | D1–D5 与 Phase 5–10 交付 | `limitations.md`、`cli-semantics.md`、`projection-support-matrix.md`、`kernel-merge.md`、`cache-invalidation.md`；残余见 §2/§3 |
| `2026-12-12-production-readiness-and-escape-hatch` | Phase 0–4、§5 决策 C、§6 第二轮复核全部落地 | `limitations.md`、`evaluation.md`、`projection-support-matrix.md`、`persistent-cache.md`、`cli-semantics.md`、`kernel-merge.md` |
| `2026-12-19-analysis-graph-spike` | Phase 0 spike + Phase 1 依赖图事实缓存已默认启用；Phase 2 已决定不进入 | `cache-invalidation.md`；Phase 2–4 暂缓项见 §3 |
| `2026-12-19-react-adoption-slice` | 工具链/TSX 准入/React `export = namespace` 导入/`nudo init` 配方已落地 | `babel-transform-integration.md`、`limitations.md`、`cli-semantics.md`；边界见 §3 C1 / §4 D1 |
| `2026-12-20-real-repo-adoption-closure` | 真实仓库采用闭环与 6 类引擎阻塞修复完成 | `limitations.md`、`babel-transform-integration.md`、`cli-semantics.md`、`projection-support-matrix.md`；残余见 §3/§4 |
| `2026-12-21-contract-type-level-design` | P1.2.0–P1.2.9、P2.13、P2.14 全部实现 | `refine-derivation.md`（契约语言与组合器）、`limitations.md`、`projection-support-matrix.md`；可选决策见 §2/§4 |
| `2026-12-21-js-contract-ecosystem` | P0–P3 已落地；P4 部分落地（P4.1–P4.4 已实施项在对应设计文档） | `adr-0002-contract-first-package-ecosystem.md`、`package-contract-protocol.md`、`refine-derivation.md`、`limitations.md`、`persistent-cache.md`、`cli-semantics.md`；未闭环见 §3/§4 |

---

## 1. 建议保留（真实缺口，建议确认后安排）

| ID | 事项 | 现状 / 证据 | 建议 |
|---|---|---|---|
| **A1** | 类型注解折叠：递归展开截断位置按引用路径漂移 | 非递归宽引用方的预算已按声明自身计（`ownSize`）；**引用方自身递归且触顶**时仍把浅层传给嵌套声明，缺 SCC/Tarjan 规范层数。仅影响显式类型映射工具（`--from-dts`/dts 基类建模），Route A 分析面不读注解 | 保留（低优先） |
| **A2** | 显式类型映射：`export = A.B` 成员访问形态不摊平短名；`declare module "x"` 字符串名环境模块不下钻 | `ts-type-shape.ts` 的 `exportEqualsTargetOf` 只认标识符/限定名；`namespaceNameOf` 显式跳过字符串名模块。影响 `nudo contract --from-dts` 草稿精度 | 保留 |
| **A3** | 对象索引签名残余：`Object.assign` 不复制 `src.index`；代数 spread 两侧都有 index 只取 `over`；计算键写 `index.key` 恒 `unknown`；`for-in` / `getOwnPropertyNames` 键面保守 | 读/写基础面已收口（`index` 进入 `Object.keys/values/entries` 与 `$idxSet`/`$setKey`），以上为剩余保守面；sound，非错值 | 保留（按采用证据推进） |
| **A4** | TS 输入 `.d.ts` 的 nudo 证据叠加（`Contract:` / `Case:` / `@throws` JSDoc） | D1 口径为「tsc 声明文本 + nudo 叠加 tsc 不知道的 evidence 作 JSDoc」；目前 TS 输入 dts 未见该叠加（TS-only legacy 条目的残余，未深究） | 核对：补齐叠加，或收窄 D1 文档承诺（见 D2） |
| **A5** | dts 可选成员名槽 `T \| Function` 在 `z.output` 一侧未同步放宽 | `optionalSlotPrototypeCollision` 只在 dts 输出补 `Function` 联合；schema/zod 的 `z.output` 侧仍按原域（原 BUG-490 第二波残余），需要新的机制类型断言 | 保留（低优先） |
| **A6** | 枚举成员定义的 LSP 分派未单独覆盖 | `findExportDefinition` 已支持顶层 `export enum`（`lsp-symbols.test.ts`）；枚举**成员**的跳转/引用需补验证 | 先验证；缺则补 LSP 回归 |
| **A7** | 精度残余：`$arrRest` / `$idx` 的 sum 分支值域仍并入 throwing 臂；模块顶层调用被吸收的 throw 在模块体 `try` 中不可见（折 `unknown`，catch 不执行） | 均为 precision（非 soundness）；后者的口径已在 `cli-semantics` / CHANGELOG 写明 | 保留在精度 backlog，不阻塞 |
| **A8** | 校验器残余：复合结构内嵌 Map/Set 仅验身份；「声明形参注解让位观测」需复核 | 运行时校验器对标准 brand 只做 `instanceof`、不验内层成员（`projection-support-matrix.md` 已记边界）；Route A 已忽略 TS 注解，后一条可能已过时 | 复核后：保留 Map/Set 边界文档、关闭过时项 |
| **A9** | 性能/基线维护：OSS 分包上限基线待静机刷新；`nudo health` 冷释放重建墙钟；`emit/__tests__` 单文件瞬时峰值 | 2026-12-04 已按静默 run 重播种 `benchmark/oss/baseline.json`；冷释放重建与单文件峰值是已知残余（`limitations.md` 大树内存行）；不影响门禁正确性 | 保留（维护项，低优先） |
| **A10** | 注解面/渲染面已知精度缺口（记档） | TypedArray 品牌成员面、RegExp `exec` 元素 `unknown`、`globalThis` 未在 capabilities、`format.ts` 无构造签名渲染、`typeof parseInt` 值 `any`、`new Set(xs)[0]` 数字下标、`forEach` 回落快照 | 保留为有损边界；除非有采用证据，否则不排期 |

> 注：原根因计划中「无 `type` 修饰的具名值导入未采集」已被 `importedTypeRefsForSource`（值语法导入在类型位置被引用时采集）关闭；「枚举合并 / 扫描器 / `Record<字面量联合>` / `keyof` symbol 键」等已完成项已迁入设计文档，不在本表重复。

---

## 2. 建议暂缓（有明确触发条件 / 证据门槛）

| ID | 事项 | 现状 / 证据 | 触发条件 / 建议 |
|---|---|---|---|
| **B1** | 项目级按需分析图后续阶段：Phase 2 `ModuleExportSummary`、Phase 3 类/实例摘要、Phase 4 磁盘/跨进程摘要 | Phase 1（只存文件事实的 `depGraphFiles`/`depGraphSpecs`、默认启用、未注册 custom loader fail-closed）已落地；CPU profile 显示冷/hub 主导在入口 case/trial 求值、转译（class/scope-collect）与 core 运行时，图事实共享省的是 1–2% 叶子上限；`absModuleCache` 已覆盖跨入口依赖导出 | 暂缓。触发：跨入口 `absModuleCache` 命中/复核成为明确瓶颈，或定义了用户仓库 >3s 语义编辑轮 |
| **B2** | ABS-16③ worker 并行分析 | spike 结论：语义编辑脏集串行 1.9–2.0s，CPU/wall 1.10–1.28，LPT 上限 W=4≈487ms（warm）；2026-11-14 复测 hub total 2.2s | 暂缓。触发：真实用户仓库语义编辑轮 >3s，或出现第二个并行分析消费者 |
| **B3** | ABS-17 大对象图写时复制 + `$callNamed` 采集器逐调用深拷贝实参（`argsSnapshot`）+ 真正 COW 写屏障 | 已交付 obj 叶子槽共享/免分配遍历/`setSlot` 去 `defineProperty` 等（N=800 夹具 −8.7% 时间 / −17% RSS）；单文件 `typescript.js` analyze 20.8s 热点是 strip-types 24% + GC 11%，`$copy` <0.5%；`absKey` 身份缓存因就地可变会漏失效已否决 | 暂缓。触发：单文件 analyze >5s **且** profile 中 `$copy` 占比 >30%（或新报告复现）；需独立堆/事务层设计 |
| **B4** | 根因计划性能候选：索引域旁表化（不进对象身份键，可再省约 8s @changesets/cli cold）；`sumDedupeKey` DAG 感知结构键 memo（注意 `termKey` WeakMap 缓存已实测更慢而否决）；throws/promise 拒绝理由的结构增长界；harvest 磁盘层有界序列化（brand-ref + 名字表） | 当前均 sound/有界；harvest 超节点预算（`MAX_HARVEST_DISK_SIG_NODES = 2^22`）整包不落盘，`typescript` 每次冷收割约 3s；索引域写入对象身份键造成 @changesets/cli 冷分析 12→21s（信封已重播种） | 暂缓。触发：磁盘层＝第二个超预算包 / 收割 >5s / 用户冷启动慢；索引域旁表＝benchmark:oss 超信封或用户报告；结构增长界＝复发 OOM |
| **B5** | Phase 4 词法绑定全量 cell 化 + fork 臂动态词法写残余（动态被调写外层词法绑定、`.bind`、经参数回调、对象别名、`this.set()`、多级成员链、类实例方法、部分遮蔽边界） | `cellPrototype` flag 默认关；扩展原型在 140 文件语料 flag 开 0 warning / 0 event，但正式全量 Phase 4 暂缓；flag 开热转译成本 1.2–1.7×；动态词法写形态目前全部 fail-closed + `nudo:unsupported-syntax`（非错值）；纯堆变异已由 heap transaction 覆盖 | 暂缓。触发：真实用户触发新的 soundness/假红案例，或 `cellPrototype` 成本问题解决；当前证据不支持开工 |
| **B6** | 顶层包 JS 自引用放大（`debug@3.2.7` 顶层依赖在默认预算/256–768 MB 堆下仍 OOM） | 触发点为 `createDebug.enable()` 首循环对自引用函数 expando 的 `push(new RegExp(...))` + `instances` 嵌套循环；模块/字符预算无法区分（~18 KB / 4 模块），循环/fork/union 预算拦不住；嵌套 `node_modules` 包入口已按不透明处理（修掉真实工具图的那条路径）；降低 `maxLoopIters` 会移动阈值且损普通包精度，未采用 | 暂缓。触发：真实顶层依赖中出现同类放大，或 core 求值器获得堆/工作预算事务层；不在本轮 |
| **B7** | 大型工具依赖图的求值器侧残余：堆事务路径复制 / CPS 改造 | 单文件包 JS 体积门、顶层包图模块/字符门、嵌套包入口不透明已收窄；求值器侧事务复制与生成器全量 CPS 未做（`store-passing-evaluation.md`） | 暂缓。与 B3/B5/B6 同一求值模型线，按采用证据统一评估 |
| **B8** | LSP 契约面深化与持久项目图：契约 hover/completion 深化、workspace 全量契约补全/重构、持久增量项目图 | P3.6 workspace diagnostics（有界扫描）、P3.9 契约形参驱动成员补全、P4.3 workspace/document pull 增量（`resultId`/`previousResultId`、stale cache 修复）已落地；更深的编辑器面按真实采用证据扩展 | 暂缓。触发：真实编辑器采用反馈需要具体交互能力；持久项目图归 P4 性能项 |
| **B9** | 生态与外延：guard/schema/standard/migrate 稳定版 1.0；Vite 插件/编辑器客户端进一步集成；公开成功案例（S3）；Vite/React 之外的适配包 | guard/schema/standard/migrate 当前 0.x / experimental（`release-strategy.md`）；Vite 依赖 watch/HMR 已落地；公开成功样板需外部包愿意公开（原 S3 条件）；真实仓库 ms/yargs 复测仅为记录、不阻塞 | 暂缓（需 owner/外部证据）。稳定版见 D4 |
| **B10** | 沙箱与不可信 PR：非 Linux / 无 bwrap 原生沙箱与自定义 seccomp；不可信 PR 默认流水线集成；更强 OS 级隔离/容器配方 | 可信 JS 已有 worker + Node 权限模型 + Linux bwrap OS 沙箱（P2.9/P2.10/P2.12）；文档明确非跨平台、非默认不可信执行；`--isolated` 已提供无密钥一次性 runner 防线 | 暂缓。触发：安全评审或 runner 平台支持要求；不宣称 default sandbox |
| **B11** | 契约 `klass` 多继承/mixin；类值在 guard/schema/standard 的运行时校验投影；`view`/`internal`/`symbolKey` 契约形状 | 单继承 `{ extends }` 已支持；多继承/mixin、类值 validator 面、`view/internal/symbolKey` 当前 fail-closed / 未支持；无采用证据 | 暂缓（按采用证据）。当前 fail-closed 行为已写入 `refine-derivation.md` / `projection-support-matrix.md` |
| **B12** | DX backlog：S4 `analysis.mode=all` 大仓 IDE 体验；S3 公开成功样板 | 默认 `mode=exports`；`mode=all` 仍可用但大仓体验未专门优化；S3 依赖外部公开包 | 暂缓。S4 触发：明确用户需要脚本级全量分析；S3 触发：覆盖报告达标且有外部包愿意公开 |

---

## 3. 建议关闭（不做 / 产品边界 / 已被其他机制取代）

| ID | 事项 | 处置依据 |
|---|---|---|
| **C1** | React 组件返回面 `unknown`（hooks/JSX 框架语义内置到 core） | **产品边界**：core 不内置 React/JSX 元素或 hooks 模型；需要精确组件值时由项目侧宿主模型（`react.nudo.js` + `@nudo:mock-module "react"`）或独立适配包提供。见 `babel-transform-integration.md` / `projection-support-matrix.md` |
| **C2** | monaco-react playground `../../dist` 缺失 | 项目构建产物前置（先构建 monaco-react `dist`）；不是引擎任务 |
| **C3** | 为 `contract-not-projectable` 子类新增专用诊断码（P1.2 设计 §5 第 9 项） | 保持复用现有码（`nudo:contract-load` / `contract-syntax` / 各面 `*-unsupported` / `nudo:contract-not-projectable`），不新增码；已写入 `refine-derivation.md` |
| **C4** | 泛型条件/符号类型级计算（`T extends U ? X : Y`）、不同元数 overload、开放正则/无限模板展开 | 明确不支持 / fail-closed：`when` 只接受静态可判定子集，模板展开上限 256，overload 臂须同布局同元数，正则只做字符串前缀/后缀 Pred。已写入 `refine-derivation.md` / `limitations.md` |
| **C5** | 契约草稿自动提升为正式侧车；`--api-diff` 自动改写消费者 | 保持人工审阅语义：`nudo contract --accept` 是显式提升；`--api-diff` 只下发只读 `actions[]`（`callsite` / `emit`），不自动改源码/契约 |
| **C6** | 恒真循环仅含 throw/return 出口时仍延展 1024 轮；预算截断只宽化已观测增长的槽位 | sound 过近似且有界（fork/循环预算兜底）；精确化需要「宽化后再观测一轮」或 CPS，收益低、无采用证据；保持现状并已在 `evaluation.md` 记边界 |
| **C7** | DX S5：闭包方法槽首次调用前 `returnType` 诚实 `?` / `(n) => ?` | 已建模闭包顺序调用合流；首次调用后渐进 join 填入。残余仅为未调用前展示面，已在 `limitations.md` 记录，关闭 |
| **C8** | DX A6 IDE 日用冒烟 / S1 延迟基线 | 已闭环：`packages/lsp/src/__tests__/ide-daily-smoke.test.ts`（7/7 服务级冒烟）+ `benchmark/s1` 存在；无需保留计划项 |
| **C9** | 生产就绪残余：仅类型导出 `nudo:missing-export` 误报；`nudo:health` 判据收 `module-throw` | 前者已在 Phase 4 修复（纯类型导出侧表 + TS import elision）；后者为按设计裁决（`cli-semantics.md`：health 只收分析错误 + 固化漂移，装载期必抛归 `check`），均关闭 |
| **C10** | 原根因「无 `type` 修饰的具名值导入未采集」；`export =` TS1361 等已复核不可复现项 | 前者当前 `importedTypeRefsForSource` 已按类型位置引用收集；后者经 tsc 6.0.3 复核不可复现；关闭 |

---

## 4. 需 owner 裁决

| ID | 事项 | 选项 / 说明 |
|---|---|---|
| **D1** | Vite 配置（`playground/vite.config.ts`）在 ESM 分析上下文缺 `__dirname` → `nudo:module-throw` | A. 为打包器配置文件区分 CJS/打包器上下文（降低假红）；B. 保持诊断但明确不把配置当源码契约错误；C. 接受为 Node/ESM 环境探针边界（用 `@nudo:env node` / 配置排除）。原 React 采用切片只记录、未定案 |
| **D2** | TS 输入 `.d.ts` 是否叠加 nudo evidence JSDoc（`Contract:` / `Case:` / `@throws`） | A. 按 D1 原承诺补齐叠加（对应 A4）；B. 收窄 D1 承诺：TS 输入的声明文本完全由 tsc 权威、不叠 nudo 证据。需定一个 |
| **D3** | `eff("generator", inner)` 的 dts 投影 | 当前 `dts-type.ts` 只发 inner 类型；A. 改成 `Generator<inner>`（需明确异步/双向与消费方兼容）；B. 维持现状并在 `limitations.md` / `refine-derivation.md` 记为有损投影 |
| **D4** | guard / schema / standard / migrate 升 1.0 的稳定性标准与发布门槛 | 当前 `release-strategy.md` 标 0.x experimental（minor 可破坏）。需 owner 定：验收门禁（validator:roundtrip、真实包采用证据）、breaking 政策与时间表；未定前保持 experimental |
| **D5** | 可选成员名槽 `T \| Function` 在 `z.output` 侧的精度同步 | A. 设计新的机制类型断言同步两侧（对应 A5）；B. 接受 dts/zod 输出侧不对称，登记为文档化边界 |
| **D6** | OSS 性能分包基线刷新策略（静机测量与 envelope 重播种） | A. 维护安静机器定期重播（A9）；B. 仅在超信封或用户报告时重测；需定测量口径归属 |

---

## 5. 更新约定

- 审批后：保留项另立执行计划或直接实施；暂缓项写明触发条件后归档到对应设计文档的边界/残余；关闭项同步到 `limitations.md` 或对应设计文档并删除本表行。
- 完成：从本文件删除；证据写进测试 / design 文档 / changeset，不回写历史。
- 与真源冲突：以 `kernel-merge.md` / `cli-semantics.md` / `limitations.md` / `projection-support-matrix.md` 为准。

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
| `2026-12-05-dts-authority-and-host-parity` | D1–D5 与 Phase 5–10 交付；其中 D1 tsc 声明权威（及 Phase 8 dts 权威部分）已由 2026-12-25 统一 Abs/contract `.d.ts` 投影取代，`--dts-authority` / `--dts-gate` 删除 | `limitations.md`、`cli-semantics.md`、`projection-support-matrix.md`、`kernel-merge.md`、`cache-invalidation.md`；残余见 §2/§3 |
| `2026-12-12-production-readiness-and-escape-hatch` | Phase 0–4、§5 决策 C、§6 第二轮复核全部落地 | `limitations.md`、`evaluation.md`、`projection-support-matrix.md`、`persistent-cache.md`、`cli-semantics.md`、`kernel-merge.md` |
| `2026-12-19-analysis-graph-spike` | Phase 0 spike + Phase 1 依赖图事实缓存已默认启用；Phase 2 已决定不进入 | `cache-invalidation.md`；Phase 2–4 暂缓项见 §3 |
| `2026-12-19-react-adoption-slice` | 工具链/TSX 准入/React `export = namespace` 导入/`nudo init` 配方已落地 | `babel-transform-integration.md`、`limitations.md`、`cli-semantics.md`；边界见 §3 C1 / `limitations.md`（D1=A 已落地） |
| `2026-12-20-real-repo-adoption-closure` | 真实仓库采用闭环与 6 类引擎阻塞修复完成 | `limitations.md`、`babel-transform-integration.md`、`cli-semantics.md`、`projection-support-matrix.md`；残余见 §3/§4 |
| `2026-12-21-contract-type-level-design` | P1.2.0–P1.2.9、P2.13、P2.14 全部实现 | `refine-derivation.md`（契约语言与组合器）、`limitations.md`、`projection-support-matrix.md`；可选决策见 §2/§4 |
| `2026-12-21-js-contract-ecosystem` | P0–P3 已落地；P4 部分落地（P4.1–P4.4 已实施项在对应设计文档） | `adr-0002-contract-first-package-ecosystem.md`、`package-contract-protocol.md`、`refine-derivation.md`、`limitations.md`、`persistent-cache.md`、`cli-semantics.md`；未闭环见 §3/§4 |

---

## 1. 建议保留（真实缺口，建议确认后安排）

| ID | 事项 | 现状 / 证据 | 建议 |
|---|---|---|---|
| **A9** | 性能/基线维护：`nudo health` 冷释放重建墙钟；`emit/__tests__` 单文件瞬时峰值 | OSS 分包上限基线刷新策略已定（D6=B）：仅在 `benchmark:oss:gate` 超信封或用户报告时重测，口径归属 `benchmark/oss/README.md`，不再作为定期待办；冷释放重建与单文件峰值是已知残余（`limitations.md` 大树内存行）；不影响门禁正确性 | 保留（维护项，低优先） |
| **A10** | 注解面/渲染面已知精度缺口（记档） | 2026-12-26 已收口：`format.ts` 构造签名渲染（`new (...) => …`）、标准 ES 全局函数值 `typeof`（`parseInt`/`parseFloat`/URI/`atob`/`btoa` 等）、抽象 RegExp `exec` 元素域（`null \| match-array`，`m[0]` string）、TypedArray `.BYTES_PER_ELEMENT` 品牌成员；`globalThis` capabilities 与 `new Set(xs)[0]` 经复核已闭合。仍保留：`forEach` shadow/maybeAbsent 回落快照、未建模 DOM/Node 宿主函数值注解仍落 `any`、未知模式 `exec`/`match` 捕获读保守 `string \| undefined` | 保留为有损边界；除非有采用证据，否则不排期 |

> 注：原根因计划中「无 `type` 修饰的具名值导入未采集」已被 `importedTypeRefsForSource`（值语法导入在类型位置被引用时采集）关闭；「枚举合并 / 扫描器 / `Record<字面量联合>` / `keyof` symbol 键」等已完成项已迁入设计文档，不在本表重复。

---

## 2. 建议暂缓（有明确触发条件 / 证据门槛）

| ID | 事项 | 现状 / 证据 | 触发条件 / 建议 |
|---|---|---|---|
| **B1** | 项目级按需分析图后续阶段：Phase 2 `ModuleExportSummary`、Phase 3 类/实例摘要、Phase 4 磁盘/跨进程摘要 | Phase 1（只存文件事实的 `depGraphFiles`/`depGraphSpecs`、默认启用、未注册 custom loader fail-closed）已落地；CPU profile 显示冷/hub 主导在入口 case/trial 求值、转译（class/scope-collect）与 core 运行时，图事实共享省的是 1–2% 叶子上限；`absModuleCache` 已覆盖跨入口依赖导出 | 暂缓。触发：跨入口 `absModuleCache` 命中/复核成为明确瓶颈，或定义了用户仓库 >3s 语义编辑轮 |
| **B3** | ABS-17 大对象图写时复制 + `$callNamed` 采集器逐调用深拷贝实参（`argsSnapshot`）+ 真正 COW 写屏障 | 已交付 obj 叶子槽共享/免分配遍历/`setSlot` 去 `defineProperty` 等（N=800 夹具 −8.7% 时间 / −17% RSS）；单文件 `typescript.js` analyze 20.8s 热点是 strip-types 24% + GC 11%，`$copy` <0.5%；`absKey` 身份缓存因就地可变会漏失效已否决 | 暂缓。触发：单文件 analyze >5s **且** profile 中 `$copy` 占比 >30%（或新报告复现）；需独立堆/事务层设计 |
| **B4** | 根因计划性能候选：索引域旁表化（不进对象身份键，可再省约 8s @changesets/cli cold）；`sumDedupeKey` DAG 感知结构键 memo（注意 `termKey` WeakMap 缓存已实测更慢而否决）；throws/promise 拒绝理由的结构增长界；~~harvest 磁盘层有界序列化~~ | **2026-12-26 harvest 边界已落地**：磁盘格式 v17 按 Abs 身份 DAG intern（每节点一次、引用 id，支持环/别名/身份/overload/readonly），节点 2^22 / 64 MiB 双预算、流式原子写；`harvestDts` 增 2^16 mapType 工作与 3M 不同 Abs 预算，超限回退 unknown + `stats.budgetHit/degraded`；`@types/lodash` 7 文件 768MB 5.6s / 344MB（改前 OOM），`typescript` 可落盘 48.5MB DAG（命中 3.5s）。索引域旁表仍无当前证据 | harvest 已收口（移除该子项）；其余暂缓：索引域旁表＝benchmark:oss 超信封或用户报告；结构增长界＝复发 OOM |
| **B5** | Phase 4 词法绑定全量 cell 化 + fork 臂动态词法写残余（动态被调写外层词法绑定、`.bind`、经参数回调、对象别名、`this.set()`、多级成员链、类实例方法、部分遮蔽边界） | **2026-12-25/26 `exp/store-passing-rewrite` / `exp/current-arch-hardening`**：cell-backed 词法绑定默认开启，覆盖捕获可变 let/var/param/解构、classic `for`/`for-of/in`、`for(var …)` 函数级 cell、`for-of/in` 赋值模式左值、catch、host 导出；2026-12-26 补齐 multi-declarator/解构 classic `for (let …)`（per-iteration store cell + 局部别名）、解构 classic `for (var …)`（共享 cell）及混合 `let` for-of/in 解构按绑定 cell；2026-12-27 补齐混合 cell/non-cell `for-of/in` 赋值/`var` 解构按目标 cell；cell 值由 per-scope EvalStore/heap transaction 隔离；默认语料 unsupported baseline 2 files / 3 warnings / 9 events → 0；`fn-type-predicate` codec + 机器可审侧表分类清单；冷/热转译与直存 cell 降低开销（热 on/off ~1.12×，冷 on 25.0→19.2ms）。 | 已大幅收口；残余：直接 `eval`/`with`、class/function 绑定、模块顶层 `for (var …)`（legacy 模块提升）、自引用 header、ESM target 导出、动态被调 unknown 边界仍 fail-closed；按真实采用/失败证据继续，不整包开工 |
| **B6** | 顶层包 JS 自引用放大（`debug@3.2.7` 顶层依赖在默认预算/256–768 MB 堆下仍 OOM） | 触发点为 `createDebug.enable()` 首循环对自引用函数 expando 的 `push(new RegExp(...))` + `instances` 嵌套循环；模块/字符预算无法区分（~18 KB / 4 模块），循环/fork/union 预算拦不住；嵌套 `node_modules` 包入口已按不透明处理（修掉真实工具图的那条路径）；降低 `maxLoopIters` 会移动阈值且损普通包精度，未采用。**2026-12-25 实验分支 `exp/b7-store-passing-cps`：大图快照增量路径复制后该复现 128/256/512MB 均通过（~1.2s；改前 512MB OOM）** | 已知 `debug@3.2.7` 复现已修复；如出现其他自引用放大形态再评估通用工作/堆预算 |
| **B7** | 大型工具依赖图的求值器侧残余：堆事务路径复制 / CPS 改造 | **2026-12-25/26 `exp/store-passing-rewrite` / `exp/current-arch-hardening`**：per-scope EvalStore/预算取消（`EvalRuntimeBudget` + `maxHeapBytes`/tick 扩展/`nudo:eval-aborted`）、残余快照 COW/剪枝与注入结果路径复制、剩余侧表审计及大图实参惰性快照、生成器局部时序（scope 出口排空、async 拒绝/委托、未启动 abrupt、安全 catch replay、delegate `.throw` 内层 catch、外层 catch 链/inner pre-catch finalizer、纯常量非 terminal delegate 续体、cell/别名快照；2026-12-27 预算取消跨 scope 传播/诊断、pending overflow 列表与调用实参 batch 合并）；`debug@3.2.7` 128/256/512MB 均通过（~1.2s） | 当前架构内可局部收口的预算/快照/侧表/生成器残余已收口；生成器 fallback 全量 CPS、任意宿主副作用时序、经典不可变 store-passing 仍未做（`store-passing-evaluation.md` §8/§9）；`maxHeapBytes` 是累计估算非 live RSS |
| **B8** | LSP 契约面深化与持久项目图：契约 hover/completion 深化、workspace 全量契约补全/重构、持久增量项目图 | P3.6 workspace diagnostics（有界扫描）、P3.9 契约形参驱动成员补全、P4.3 workspace/document pull 增量（`resultId`/`previousResultId`、stale cache 修复）已落地；更深的编辑器面按真实采用证据扩展 | 暂缓。触发：真实编辑器采用反馈需要具体交互能力；持久项目图归 P4 性能项 |
| **B9** | 生态与外延：guard/schema/standard/migrate 稳定版 1.0；Vite 插件/编辑器客户端进一步集成；公开成功案例（S3）；Vite/React 之外的适配包 | guard/schema/standard/migrate 当前 0.x / experimental（`release-strategy.md`）；Vite 依赖 watch/HMR 已落地；公开成功样板需外部包愿意公开（原 S3 条件）；真实仓库 ms/yargs 复测仅为记录、不阻塞 | 暂缓（需 owner/外部证据）。稳定版见 D4 |
| **B10** | 沙箱与不可信 PR：非 Linux / 无 bwrap 原生沙箱与自定义 seccomp；不可信 PR 默认流水线集成；更强 OS 级隔离/容器配方 | 可信 JS 已有 worker + Node 权限模型 + Linux bwrap OS 沙箱（P2.9/P2.10/P2.12）；文档明确非跨平台、非默认不可信执行；`--isolated` 已提供无密钥一次性 runner 防线 | 暂缓。触发：安全评审或 runner 平台支持要求；不宣称 default sandbox |
| **B11** | 契约 `klass` 多继承/mixin；类值在 guard/schema/standard 的运行时校验投影；`view`/`internal`/`symbolKey` 契约形状 | 单继承 `{ extends }` 已支持；多继承/mixin、类值 validator 面、`view/internal/symbolKey` 当前 fail-closed / 未支持；无采用证据 | 暂缓（按采用证据）。当前 fail-closed 行为已写入 `refine-derivation.md` / `projection-support-matrix.md` |
| **B12** | DX backlog：S4 `analysis.mode=all` 大仓 IDE 体验；S3 公开成功样板 | 默认 `mode=exports`；`mode=all` 仍可用但大仓体验未专门优化；S3 依赖外部公开包 | 暂缓。S4 触发：明确用户需要脚本级全量分析；S3 触发：覆盖报告达标且有外部包愿意公开 |

### 2.1 各项可能收益与实现代价

> 下表用于审批对比：收益是“做这项可能带来什么”，代价是“实现这项本身会引入什么风险/复杂度”。B2 已按审批删除。

| ID | 可能收益 | 实现负面影响 |
|---|---|---|
| **B1** | 跨入口复用模块导出、类/实例摘要及磁盘跨进程摘要，降低重复求值与转译，缩短冷启动和语义编辑轮；对多入口大仓有效。当前共享只涉及约 1–2% 叶子上限，收益取决于规模。 | 新增摘要与磁盘层需跨源码、依赖、Babel/TS 配置、env、sidecar、custom loader 做失效和 ABI 管理；漏失效会复用陈旧 Abs 导致误报/漏报；序列化/存储和双缓存层增加复杂度和开销，主要热点仍在求值/转译。 |
| **B3** | 降低大对象图复制、分配、GC/RSS 和 OOM 风险；共享 `argsSnapshot` 可避免调用密集路径逐次深拷贝，改善大图/调用密集负载。当前 `$copy` <0.5%，仅当再次成为热点时收益明显。 | 每次对象写都加 COW/写屏障检查可能拖慢常规求值；别名、原型、accessor、frozen/sealed 与共享槽位处理遗漏会造成漏写或跨作用域污染；`argsSnapshot` COW 不完整会让后续修改回写调用观测，带来 unsound 风险；改动面大且当前直接收益低。 |
| **B4** | ① 有界序列化/结构边界可修复 `@types/lodash` harvest OOM，并让 `typescript` 这类超预算 `.d.ts` 包避免每次冷启动重复约 5s+ harvest；② 索引域旁表化可能降低大对象身份键开销（历史称约 8s @changesets/cli cold，当前未复现）；③ sum DAG memo 可减少重复结构键计算；④ throws/promise 结构增长界可防御极端 OOM。 | 索引旁表改变字段身份键、哈希、序列化和缓存 ABI，双结构不同步会造成陈旧命中或缓存损坏；memo 增加内存、生命周期和循环处理复杂度；throw/promise 触界截断会损失精度或造成行为突变；harvest 缓存格式变更需要版本淘汰，序列化不完整可能污染后续类型。应按候选拆分，优先 harvest 内存边界。 |
| **B5** | 精确建模闭包可变词法绑定以及 `.bind`、回调、对象别名、`this.set()`、多级成员链、类实例方法等动态写，减少 `nudo:unsupported-syntax` 拒析和假红，提高真实 JS 覆盖。 | 全量 cell 化使热转译成本约 1.2–1.7×，转译产物和 cell 结构增加内存与缓存成本；动态写需别名/闭包分析，建模不完整会漏掉写入或错误传播；flag 开关形成双路径维护，转译后代码调试更困难。无真实采用案例时收益不足。 |
| **B6** | 修复 `debug@3.2.7` 一类顶层依赖 `debug` 自引用放大在默认堆/256–768 MB 下 OOM，让此类仓库完成分析；沉淀可复用的堆/工作预算机制，防止同类崩溃。 | 预算计数/事务层进入求值热路径可能拖慢常规代码，阈值过严会中止合法分析、将结果泛化或制造误报；只对单包特判会漏掉同类模式，降级为不透明会损失精度/掩盖问题；还会牵动现有 loop/fork/union 预算并扩大回归矩阵。 |
| **B7** | 统一 store-passing/CPS 的工作/堆预算，使大图分析可中止、资源可预测，并为 B3/B5/B6 等求值器改造提供共用基座，减少逐个特判和维护成本；长期看是解决求值器资源边界与一致性的架构投资。 | core 求值语义全面重写，影响 try/catch、throw、循环、递归、生成器、异步和控制流顺序；continuation 分配可能增加开销和内存，常见负载不排除变慢；迁移期需双求值器或锁步测试，难以回滚；当前缺少直接基准证明该改造收益。 |
| **B8** | 持久增量项目图减少重启后的重复分析；workspace 契约 hover/completion/重构与更深的契约形参补全提升多包 IDE 生产率，降低手工查找和修改契约的成本。 | 持久图需跨编辑、配置、包、loader、env 做失效，陈旧状态会给出错误补全/诊断；磁盘和内存增长、源码保留与淘汰机制需设计；workspace 全量操作易长耗时、竞态和批量错误重构；契约与 LSP/投影矩阵耦合及测试面扩大。 |
| **B9** | 1.0 为 guard/schema/standard/migrate 提供 semver 稳定承诺，提升外部采用信心；更多 Vite/编辑器集成、适配包和公开案例扩展生态、反馈和可验证的成功路径。 | 1.0 冻结 API/协议，后续演进需要兼容层或大版本；适配和深度集成扩大版本矩阵、CI 和支持成本；公开案例依赖外部仓库并承担持续维护、版本漂移和公开承诺；1.0 本身需 D4 owner 决策。 |
| **B10** | 让不可信代码在 macOS、Windows、无 `bwrap` Linux 或自定义 seccomp 环境也可安全分析；保护文件、网络和凭据；支持不可信 PR 默认流水线，扩大安全场景。 | OS 专属沙箱实现复杂，逃逸或配置错误会产生错误的安全感；严格隔离可能破坏合法文件系统/网络/子进程代码并增加开销；seccomp 配置与 Node/平台版本耦合；默认流水线接入增加误拒、运维和安全评审负担。 |
| **B11** | 支持 `klass` 多继承/mixin、类值在 guard/schema/standard 的运行时校验和 `view`/`internal`/`symbolKey` 契约形状，减少 fail-closed 拒析，提高契约表达力和迁移覆盖。 | 多继承/mixin 需定义线性化、冲突、override、构造器和静态成员规则，语法和校验复杂度上升；类值跨 realm/prototype/转译验证易误判；internal/view/symbolKey 与 dts/运行时语义不完全对称，可能不可投影或泄漏内部信息；扩展 API hash、缓存、生成代码和投影支持矩阵维护面。 |
| **B12** | S4 优化大仓 `mode=all` 下脚本/无 export 文件的 IDE/Vite 延迟、内存和 OOM 风险，减少通过 `include/exclude` 绕过和模式切换；S3 提供真实外部案例、采用信心、反馈和可复现样板。 | S4 采用延迟、节流、后台扫描、取消或淘汰时可能造成诊断延迟/不完整、编辑器竞态、后台 CPU/RSS 增长及重算；用过滤限制文件会改变 `mode=all` 完整语义；需同步维护 LSP/Vite/CLI 行为。S3 依赖外部包，版本漂移、维护、支持与公开承诺成本高。 |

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
| **D4** | guard / schema / standard / migrate 升 1.0 的稳定性标准与发布门槛 | 当前 `release-strategy.md` 标 0.x experimental（minor 可破坏）。需 owner 定：验收门禁（validator:roundtrip、真实包采用证据）、breaking 政策与时间表；未定前保持 experimental |

---

## 5. 更新约定

- 审批后：保留项另立执行计划或直接实施；暂缓项写明触发条件后归档到对应设计文档的边界/残余；关闭项同步到 `limitations.md` 或对应设计文档并删除本表行。
- 完成：从本文件删除；证据写进测试 / design 文档 / changeset，不回写历史。
- 与真源冲突：以 `kernel-merge.md` / `cli-semantics.md` / `limitations.md` / `projection-support-matrix.md` 为准。

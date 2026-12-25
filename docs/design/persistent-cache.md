# 持久化分析缓存（`.nudo/cache`）

> **状态**：**已落地**——L1 磁盘基建 + L2 harvest 有界 DAG 磁盘层（`harvest-json.ts` / `harvest-disk.ts`，`~/.cache/nudo/deps` / `NUDO_DEPS_CACHE_DIR`）。CheckJson 默认关（投毒面）。
> **真源**：架构 → kernel-merge.md；命令面/any/unknown/check → cli-semantics.md
>
> 产品动词：`check` / `test` / `contract` / `export` / `health`。
> 相关配置：`package.json#nudo.cache.*`、`package.json#nudo.contract.*`、`package.json#nudo.check.*`；env `NUDO_CACHE*`。
> 使用现场观察用 **`--from`**；`test --freeze` 与契约固化无关。

---

## 现状（已落地）

### L1 磁盘层（`packages/service/src/disk-cache.ts`）

| 能力 | 行为 |
|---|---|
| `DiskCache` | sha256 内容键 + 分析 ABI 前缀；读失败 / 版本不符 / 校验失败 → **fail-open 当 miss** |
| CheckJson 缓存 | `nudo check` 在**无 `--from`** 时可读写整文件报告；**默认关闭**（投毒面） |
| effectiveContract 整文件表 | `contract` 命名空间：导出名 → 契约 JSON 或 implicit 负缓存 `null` |
| 启用 | `package.json#nudo.cache: true`（→ `.nudo/cache`）/ 自定义目录字符串 / `NUDO_CACHE_DIR`；`false`/`off` 关闭；对象形态 `{ dir?, sign? }`（dir 自定义根 + sign 签名开关） |
| **条目签名（opt-in）** | `package.json#nudo.cache.sign: true` + 密钥 env `NUDO_CACHE_KEY`：逐条 HMAC-SHA256（域分离派生密钥材料）。验签失败 / 缺 sig → **fail-open 当 miss**（回算覆盖，不 throw）；signed/unsigned **键空间分离**（storage key 再哈希）⇒ 轮换 = 同路径全 miss，无孤儿清理。**sign 开而 key 缺席、或 sign 形状非法 ⇒ 配置错误拒绝运行**（`DiskCacheSignError`；CLI 面 check/test/contract/health/export 进各自 usage-error 通道，`--json` 信封非空）——安全旋钮不静默降级 |
| callSiteBudget | `package.json#nudo.analysis.callSiteBudget`（默认 3）；超限 symbolic `#widened` |

加速边界（诚实声明）：

- 服务的是：`contract` **打印/契约读取**冷启动、`contract --emit` 直写分支 `emitContract` 结果冷启动（含 dry-run / 写盘副作用复用）、`contract --emit` root 驱动派生分支 `deriveFromRoot` 结果冷启动、`export` 整条投影链（`guard`/`schema`/`standard` 与 TS/JS/包契约输入的 `.d.ts` 投影、`--out` 写盘副作用重放）、opt-in 的 `check` 冷路径、opt-in 的 `test` 报告冷路径（`CaseJson` + 断言报告 + env 失败记录）、opt-in 的 `health` 报告冷路径（`HealthReport`）、包契约导出图冷路径，以及 harvest 依赖层（L2 已落地）。
- **不**加速：`test --freeze` / `test --abs` / `test --from` / `health --from`；`emitContract` 的 `--from` / 缓冲源 / 自定义 loader 调用（现场证据/内存源/自定义 loader 不入盘）；`deriveFromRoot` 的自定义 loader 调用；阻断级导出诊断（契约装载/冲突/降级阻断）不入盘。
- Abs 本体、AST、PolyFn、AnalysisResult、截断/opaque/mock 改道的**分析**结果——**不进磁盘**（`test`/`health`/`export` 只存可 JSON 化的报告/投影结果，不存 Abs）。

### 与 check / 契约配置的关系

| 配置 | 键 | 与缓存的关系 |
|---|---|---|
| 契约自动绑定 | `package.json#nudo.contract.autoBind` | 进 **L1 contract/check 键**；白名单变更不导致 contract 无谓 miss |
| emit 白名单 | `package.json#nudo.contract.emit` | **不得**被磁盘命中绕过；白名单决策每次现场判定 |
| check 行为 | `package.json#nudo.check.*`（如 `ignoreThrows`） | 与 L2 entry-may-throw 执法相关；**不是**缓存键的替代品 |
| 现场调用点 | `--from` | 注入跨文件调用证据（domain 检查）；**跳过 L1 CheckJson 读写**——整报告不可复用 |

约定：现场路径用 **`--from`**，不存在另一条 deprecated 注入 flag。

---

## 目标与非目标

### 目标

1. **依赖包层收益最大（L2，已落地）**：`node_modules` / `@types` 的 harvest 投影跨项目复用。
2. **check 冷路径可复用（L1，opt-in）**：未变更文件走磁盘 `CheckJson`。
3. **契约读取可复用（L1）**：整文件 contract 表服务打印 / surface。
4. **绝不陈旧命中**：键漏维度 = 错诊断；宁可 miss 重算。
5. **可丢可重建**：损坏 / ABI 变 / 用户删目录均 fail-open。
6. **与内存 memo 同源语义**，磁盘键用 sha256 + 相对路径化。

### 非目标

- 不缓存 Abs 本体 / AST / evaluator / AnalysisResult。
- 不缓存证据不稳的分析结果。
- 不做远程/共享缓存。
- 不替代进程内 L0 / check memo——磁盘是冷路径。
- 不为 `--from` 注入路径做整报告复用。
- 不序列化求值 IR、不做 emit 模块回放。

---

## 三层架构要点

```text
L0 内存（现有）  generalize / check memo / fn analysis   ← 热路径
L1 项目磁盘      .nudo/cache/   本仓库投影结果            ← 冷启动（部分落地）
L2 依赖磁盘      ~/.cache/nudo/deps/   node_modules 投影  ← 跨项目（已落地）
```

| 层 | 缓存什么（值形态） | 默认 |
|---|---|---|
| L1 contract | 整文件 `fns` 表 + implicit 负缓存（plain JSON） | 随 `nudo.cache` 开启 |
| L1 package-contract | 成功加载的包契约导出图（`PackageContractGraph`）+ 闭包内容哈希 | 随 `nudo.cache` 开启；`export --format dts`、`contract --health` 与依赖包契约解析冷启动 |
| L1 derive | `deriveFromRoot` 派生行（roots / dsl / prelude / imports / 约束投影；无 Abs） | 随 `nudo.cache` 开启；默认 loader + 依赖闭包完整；`--fn` 名单进键；剥掉约束对象上的链式方法后落盘 |
| L1 check | `CheckJson`（`serializeCheckJson`） | **`false`**，需显式开 |
| L1 test | `CaseJson` + 断言报告数据 + env 加载失败记录（无 Abs/AnalysisResult） | 随 `nudo.cache` 开启；仅普通分析形态（`--from` / `--freeze` / `--abs` 不读不写） |
| L1 health | `HealthReport`（不含 `file`；`configShape` 命中时实时重算） | 随 `nudo.cache` 开启；`--from` 不读不写 |
| L1 export | 投影结果（guard/schema/standard 的 `code`/`declaration`/`diagnostics`/`entries`；dts 的 `chunks`/`unevidencedParams`/`unpublishedExports`；包契约输入 dts 投影 `code`；无 Abs/AST/AnalysisResult） | 随 `nudo.cache` 开启；投影面全格式（dts 含 TS/JS 输入与 `*.nudo.js` 投影）；`--out`/`--json` 只是渲染形态，命中时按当前调用形态重放（`--out` 重放写盘）；包契约条目的缓存项目按 `node_modules` 外沿消费者项目解析 |
| L1 contract-emit | `emitContract` 结果（`written`/`skipped`/`issues`/`finalContent`/`diff` 等，无 Abs/AnalysisResult） | 随 `nudo.cache` 开启；仅默认磁盘 loader + 无 `--from`/缓冲源/自定义 loader；非 dryRun 命中补执行原子写盘 |
| L2 harvest | **HarvestDag**（有界 DAG 节点表；每不同 Abs 只存一次、引用按 id；读回 materialize 为 mock Abs 导出表） | **已落地**（harvest 路径默认走盘） |

L2 harvest 落地形态（与实现对齐）：

| 面 | 现实 |
|---|---|
| 落地范围 | `@types/node`（`harvest-node.ts` B2）+ 通用包 harvest（`harvestPackageWithDisk`）；`harvest-json.ts` / `harvest-disk.ts` |
| 默认 | **开**——harvest 路径自动读写盘（区别于 L1 CheckJson 默认关） |
| 位置 | `~/.cache/nudo/deps`；`NUDO_DEPS_CACHE_DIR` 覆盖；`off`/`0` 关闭 |
| 体积上限 | `NUDO_DEPS_CACHE_MAX_MB`（默认 256 MiB）；写盘后按 FIFO（mtime 最旧优先）淘汰到上限内，刚写的条目不淘汰 |
| 单条落盘预算 | DAG 不同节点数 ≤ `MAX_HARVEST_DISK_DAG_NODES`（2^22，按对象身份）且输出字节 ≤ `MAX_HARVEST_DISK_DAG_BYTES`（64 MiB）；流式写临时文件成功才原子 rename，超限 / 半途失败删临时文件、整包不落盘（不写半截缓存）；oversized 包不写负缓存标记，下次冷路径仍 fresh harvest |
| 键 | `HARVEST_DISK_ABI` + pkg + pkgVersion + knobs(`maxFiles`) + `dtsClosureHash`（每个实际读到的 `.d.ts`：相对包根的路径标签 + 内容 sha256，按标签排序）→ `sha256Hex`；与检出目录无关，同版本包跨项目 / worktree 命中 |
| 值 | `HarvestDag`（v17，`format:"dag"`）：`nodes[]` 紧凑节点表 + modules/globals 根 id + promoted + stats；读回 `materializeHarvestDag` → mock Abs 导出表（保留共享/别名/环/身份 brand qid·args/重载/可选/readonly/callable；丢 pred/conf，字面量 conf 仍 exact） |
| 降级链（B2） | 磁盘 miss / harvest 失败 / `@types/node` 缺失 → 手写 `@nudojs/env` node 面，结果标 **`degraded: true`**；重叠处手写 wins（`mergeHarvestUnderEnv`） |
| 进程内缓存 | 成功 + 终态失败（`not-found`/`no-dts`/`failed`）都进 L0 Map，防重试风暴；`disabled`（`NUDO_HARVEST_NODE=off`）**从不缓存** |
| 仍不进盘 | 降级/失败结果只在进程内（不写 harvest 缓存）；Abs 本体 / AST / evaluator / AnalysisResult；旧按值 `HarvestJson` 读写 API 仅保留兼容/测试面，不用于 env 落盘 |

前提（L2 不变式，仍有效）：harvest 出口稳定为可 JSON 化签名表；磁盘层只缓存签名投影，不缓存 Abs 本体。

---

## 键组成（要点）

```text
globalPrefix = "nudo-" + kind + "-v" + schema + "@" + analysisAbi
# analysisAbi 含 typescript 版本（手写语义版本 + ts 版），不是 package.json#version

L2 harvest : prefix + pkg + version + harvestKnobs + dtsClosureHash
L1 contract   : prefix + relFile + srcSha256 + sidecarFp + diskDepsFp + autoBind
L1 check   : prefix + relFile + stableSrcSha256 + diskDepsFp + sidecarFp + autoBind
L1 test    : sha256(ANALYSIS_ABI + "test" + L1 check base + bothPathsSelection + diagnosticsTier)
L1 health  : sha256(ANALYSIS_ABI + "health" + L1 check base + diagnosticsTier)
L1 export  : sha256(ANALYSIS_ABI + "export" + L1 check base + diagnosticsTier + format + projectionFlags(includeReturn|dialect|brandRegistry))
L1 export-package-dts : sha256(ANALYSIS_ABI + "export-package-dts" + relativize(contractPath, projectDir) + loadedFingerprint + trusted)
L1 contract-emit : sha256(ANALYSIS_ABI + "contract-emit" + L1 check base + diagnosticsTier + mode + all + orderedFnNames + cwdHash)
L1 package-contract : package-contract-v1 + entryRelPath + pkgRootRelPath + trusted|restricted + entrySrcSha256 + budgets
L1 derive : sha256(ANALYSIS_ABI + "derive" + L1 contract base + sidecarContentSha + sortedFnNames)
```

红线：

- **content-addressable**（sha256）；mtime+size 仅可作算 hash 前的廉价预检，不能单独当命中依据。
- **磁盘键相对路径化**；相对化失败 → 键作废。
- **原料禁用进程内 FNV**；`hashSource` 只留在内存 LRU。
- 任一段 `truncated` / `trunc:` → 整键作废（不读不写）。
- contract 键**不含** emit allowlist（白名单不影响 effectiveContract 结果本身）。
- `dtsClosureHash` 必须覆盖实际读到的每个 `.d.ts` 内容，不只 hash 入口。

---

## 失效红线

| 事件 | 行为 |
|---|---|
| 源码 / 侧车 / dep 内容变 | 键变 → 自然 miss（dep 内容按 `stableAnalyzeKeySource` 投影：尾部无 `@nudo` 的注释/空白不翻转，ABS-18） |
| `autoBind` 变 | 进 L1 键 → miss |
| emit 白名单变 | 不进 contract 键；**磁盘命中不得绕过白名单** |
| `analysisAbi` / schema / typescript 升 | 全局前缀变 → 全 miss |
| 损坏 JSON / 未知节点 | miss，不 throw（package-contract 图解码/导出校验失败、test/health 条目结构非法同样 miss） |
| package-contract 闭包任一文件内容变 | 条目录入全部闭包文件 sha256，命中前逐文件重哈希；任一不符 → miss 重执行 |
| `test --both-paths` / `--only` 选择变 | 进 test 键（排序去重后的函数名集）→ miss 重算 |
| `health` 的 package.json 配置形状变 | 不进键；命中时实时重算 `configShape`（有则覆盖、无则清除），不带出陈旧形状 |
| `test` / `health` / `emitContract` 的 `--from` 注入 | 跳过缓存读写（外部调用证据不可作为整报告/发射结果复用） |
| `contract --emit` 的 `mode` / `--all` / `--fn` 名单 / cwd 变 | 进 contract-emit 键（fn 名单保序）→ miss 重算；命中且非 dryRun 时补执行 `writeFileAtomic` |
| `deriveFromRoot` 的源/侧车/依赖/`--fn` 名单变 | 进 derive 键 → miss 重算；结果含函数闭包（如 `lazy`）或 `graphError` 时不入盘，损坏/结构非法 fail-open 重算 |
| `export` 的格式/选项变 | 格式、`--include-return`、`--dialect`、`--brand-registry` 进 export 键 → miss 重算；`--out` 目录与 `--json` 渲染形态不进键；命中轮按当前调用形态重放（`--out` 补执行写盘、display 路径按当前 cwd 重算）；不读取 `typescript` / tsconfig |
| `export` 缓存条目损坏/结构非法/版本不符 | fail-open 重算（不抛错），不污染产物 |
| 派生分支首次写下游侧车 | 下游 `.nudo.js` 进入依赖闭包 ⇒ 首轮写盘后的下一次调用会 regenerate 一次，之后键稳定命中 |
| 截断 / opaque 证据 | 不读不写 |
| 用户删缓存目录 | 全 miss，行为不变 |

**不做**主动逐出图：磁盘层靠键完备性；内存层的 dep-parent 逐出与磁盘职责不重叠。

`nudo check --isolated` 子进程设 `NUDO_ISOLATED_CHILD=1`（+ `NUDO_DEPS_CACHE_DIR=off`）：`diskCacheRoot` 恒返回 undefined，所有共享磁盘缓存不读不写。

**投毒红线（check 门禁）**：结构合法的假 `CheckJson` 可制造假阴性。因此 L1 check **默认关**；开启后仅用于可信本地/CI；`.nudo/cache` 必须 `gitignore`；不可信 runner 上用 `NUDO_CACHE=0` 或保持 `check: false`。**签名面（2026-11 起）**：不可信 runner 但仍想复用缓存时开 `nudo.cache.sign: true` + CI secret 的 `NUDO_CACHE_KEY`——篡改条目验签失败当 miss 回算，伪造的「绿」永远进不了门禁；密钥永不进仓库/缓存目录，轮换 = 全量 miss（无脏命中）。

---

## 未决 / 未实施

- ~~L2 harvest 磁盘层~~ **已落地**（v17 有界 DAG）：`writeHarvestDag` / `materializeHarvestDag` + 流式原子写盘；键 = pkg+version+knobs+dtsClosureHash；`harvestPackageCached` 自动走 L2。`typescript` 冷收割实测 1,808,864 env 节点 / 48.5 MB 可落盘并二次命中（1024 MB 堆：8.9s → 3.5s）；`@types/lodash` 由 harvestDts 双预算（`MAX_HARVEST_TYPE_WORK = 2^16` + `MAX_HARVEST_ABS_NODES = 3M`，`stats.budgetHit`）避免 OOM，7 文件子集 768 MB ~5.6s 通过、13 文件落盘 24.4 MB 并二次命中 ~1.37s，剩余未建模类型为 `unknown`。
- L1 package-contract 图缓存已落地（P4.2 首片）：仅存成功加载的导出图（`PackageContractGraph` 数据编解码，不存 Abs/源码），键绑定入口/包根身份、`trusted` 模式、执行预算与入口内容哈希；命中前对闭包文件逐一重哈希校验，未命中/校验失败 fail-open 回原运行时（受限解释器或可信 worker/bwrap）；由 `nudo.cache` 显式开启并继承 `nudo.cache.sign`。
- L1 test / health 报告缓存已落地（P4.2 第二片）：`nudo test` 缓存 `CaseJson` + 断言报告 + env 加载失败记录（`test` 命名空间；`--both-paths` 选择进键；`--from` / `--freeze` / `--abs` 不读写）；`nudo health` 缓存 `HealthReport`（`health` 命名空间；不含 `file`，`configShape` 命中时实时重算；`--from` 不读写）；两者继承 `nudo.cache.sign`，配置错误时 CLI 预检 fail-closed。
- L1 contract-emit 缓存已落地（P4.2 第三片）：`emitContract` 缓存直写分支结果（`contract-emit` 命名空间；键绑定源码/侧车/依赖/env/analysis 配置/能力档 + `mode`/`all`/有序 `fnNames`/cwd；`--from`/缓冲源/自定义 loader 不读写）；命中非 dryRun 时补执行原子写盘；继承 `nudo.cache.sign`。
- L1 derive 缓存已落地（P4.2 第五片）：`deriveFromRoot` 缓存 `roots`/`DerivedExport` 行（`derive` 命名空间；键绑定源码/autoBind/侧车内容/依赖闭包/项目 env 名/有序去重 `fnNames`；约束对象上的链式方法在落盘前剥离，含 `lazy` 等函数闭包或 `graphError` 不入盘；损坏/结构非法 fail-open 现场重算；默认 loader 以外不读写）；`emitDerivedFromRoot` 与 `contract --emit` root 驱动分支消费该缓存。
- L1 export 缓存已落地（P4.2 第六片）：`nudo export` 投影结果写入 `export` 命名空间（源码分析入口的键复用源码/侧车/依赖/env/analysis 配置/能力档 + `diagnostics` 档，并绑定格式/投影选项；dts 覆盖 TS/JS 输入，包契约输入 `*.nudo.js` 绑定包契约加载指纹与 `trusted`、缓存项目按 `node_modules` 外沿消费者项目解析）；命中跳过分析器/投影包，按当前调用形态重放（stdout/`--out`/`--json`，`--out` 补写盘、诊断与 stderr 文案单源）；dts 不读取 `typescript`/tsconfig、不写不读编译器环境指纹；损坏/结构非法 fail-open；CLI 预检 `nudo.cache.sign` fail-closed（覆盖 `node_modules` 包契约输入）。
- `nudo.cache.sign` 预检收口（P4.4 第二片）：`nudo contract` 的 `--api-docs` 与其治理/注册表模式（`--api-hash` / `--api-diff` / `--health` / `--registry`）在分析/加载前按缓存所属项目做签名预检（目录、`package.json`、显式 `*.nudo.js` 与 `node_modules` 内消费者项目均覆盖），缺 key 或非布尔 `sign` 走各自 usage-error 信封且不写 `--out`；`package-contract` 图缓存解析不再吞掉 `DiskCacheSignError`（服务/library 面 fail-closed）；隔离 check 子进程（`NUDO_ISOLATED_CHILD=1`）缓存被禁用且刻意剥离 `NUDO_CACHE_KEY`，跳过签名预检（signed 项目仍可隔离运行，不读写缓存）。
- L2 与 env 包生成路径（`@nudojs/harvester`）的 round-trip 验收、`typescript` 版本进 ABI 的完整 CI 策略。
- `.nudo/cache` 与契约侧「隐式 refine 跨会话缓存」的用户文档边界：契约文件进 git，缓存不进——已定原则。
- 精确依赖反向逐出、远程缓存、跨 ABI 迁移器：**明确不做**。

---

## 常驻会话（daemon / LSP 复用）评估

> **状态：评估（非实施）**。问题：重复 `check` 的墙钟里，进程冷启动占比多大、值不值得为摊薄它引入新的常驻形态。

### 输入数据（2026-11-03 本机 `dx-metrics` 实测；原始报告已随 docs 清理移出，数据内联如下）

| 量 | 值 |
|---|---|
| 单次 `check`（本地 tsx CLI） | ≈1.3s，**tsx 冷启动主导** |
| time-to-green（红 → 修 → 绿 ≈ 两次 check） | avg ≈2.8s，目标 **<2s** |
| 对照机（2026-09-23 基线） | 单次 ≈0.9s → avg ≈1.8s（机器因子，非引擎回归） |
| fix-rate | 100%（唯一跨机器硬钉；秒数不硬钉） |

关键观察：avg 几乎逐字贴着「2 × 单次 check」走（2.8 ≈ 2×1.3；对照机 1.8 ≈ 2×0.9）—— time-to-green 的缺口是**冷启动**问题，不是分析内核问题。

### 三选项对比

| 选项 | 冷启动成本 | 复用什么 | 适合谁 | 代价 / 边界 |
|---|---|---|---|---|
| ① 每次 CLI 进程（现状默认） | 每次全额（≈1.3s/次） | 只有跨进程的磁盘层：L2 deps（默认开）+ L1 check（opt-in） | CI、脚本、agent 一次性调用 | 无状态、hermetic、好并行；但 time-to-green 被 2×冷启动钉死 |
| ② `check --watch`（已存在） | 一次；此后增量轮 | 同进程 AnalysisSession（`getAnalysisSession`：CLI watch 与 LSP / agent tools 共用）+ watch 失效面（源码 / 侧车 / 配置 / env 模板，`isWatchRelevantPath`） | 终端常驻的人类编辑循环 | 常驻进程占资源；`--from` 证据**每轮重采**（同口径于非 watch 运行）；CI 形态不适用 |
| ③ LSP 会话内复用（已存在） | IDE 启动一次 | 同 ② 的 AnalysisSession，外加 `moduleGraphCache` 的 stat-only 命中（mtime+size 未变 ⇒ 不读盘不解析）与依赖变更 targeted eviction（path-env / abs-module 缓存） | IDE 中的开发者 | 仅 IDE 面；诊断按 `analysis.diagnostics` 分层，不替代 `check` 门禁 |

### 结论与建议

1. **不做 daemon**：② ③ 已把「常驻」给到两类真实用户（终端 / IDE），且 L0 会话缓存与 L1/L2 磁盘层职责正交（内存热路径 / 磁盘冷路径，互不替代）——没有第三类用户需要一个新常驻面。
2. **time-to-green 的正确杠杆是常驻面，不是 CLI 调快**：缺口来自冷启动；watch / LSP 天然摊薄它，磁盘层（L2 默认开、可信 runner 上 opt-in L1）接住跨进程重复。
3. **CI 保持每进程冷启动**：hermetic、可并行；重复运行延迟交给 L2 + 可信 runner 的 L1（CI 配方见 `docs/ci-nudo-check.md` 与 website 性能指南）。
4. 复评触发器：若参考机型上 time-to-green avg 持续 >2s 且单次 check 仍冷启动主导，先量化冷启动构成（tsx loader vs 分析本体），再谈 daemon 化；dx-metrics 秒数不硬钉（机器因子先例），fix-rate=1 才是钉面。

---

### 公开缓存基准

`pnpm build && pnpm run benchmark:cache`（`benchmark/cache/run.mts`）在生成式 fixture 上跑真实 CLI 进程：无缓存 / 冷缓存 / 热缓存（CI restore）/ CI 单文件编辑，同时记录子进程 max RSS 与 `.nudo-cache` 体积/命名空间；报告写 `docs/reports/cache-perf-baseline.{md,json}`（gitignored）。`benchmark/cache/README.md` 说明各 workload 的可加速边界与噪声口径。

## 源码锚点

- packages/service/src/disk-cache.ts
- packages/service/src/__tests__/disk-cache.test.ts
- packages/nudojs/src/commands/cache-inputs.ts
- packages/nudojs/src/commands/test-cache.ts
- packages/nudojs/src/commands/health-cache.ts
- packages/service/src/emit/contract-emit-cache.ts
- packages/service/src/emit/contract-derive-cache.ts
- packages/nudojs/src/__tests__/test-cache-roundtrip.e2e.test.ts
- packages/nudojs/src/__tests__/health-cache-roundtrip.e2e.test.ts
- packages/nudojs/src/__tests__/contract-emit-cache.e2e.test.ts
- packages/nudojs/src/__tests__/contract-derive-cache.e2e.test.ts
- packages/service/src/__tests__/package-contract-cache-sign.test.ts
- packages/nudojs/src/__tests__/contract-cache-sign-coverage.e2e.test.ts
- packages/nudojs/src/__tests__/export-cache.e2e.test.ts
- packages/nudojs/src/commands/export-cache.ts
- packages/service/src/__tests__/contract-emit-cache.test.ts
- packages/service/src/emit/__tests__/contract-derive-cache.test.ts
- benchmark/cache/run.mts
- benchmark/cache/generate-fixture.mts
- benchmark/cache/README.md
- packages/service/src/harvest-json.ts
- packages/service/src/harvest-disk.ts
- packages/service/src/harvest-node.ts
- packages/service/src/__tests__/harvest-disk.test.ts
- packages/service/src/__tests__/harvest-node-b2.test.ts
- packages/service/src/emit/contract-surface.ts
- packages/service/src/evaluator/config.ts
- packages/service/src/case-json.ts
- packages/core/src/algebra/check.ts
- packages/core/src/algebra/check-report.ts
- packages/core/src/algebra/generalize.ts
- packages/nudojs/src/index.ts

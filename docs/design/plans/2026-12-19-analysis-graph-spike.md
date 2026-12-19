# 项目级按需分析图 / 模块摘要设计 spike（2026-12-19）

> **状态**：Phase 0 spike 完成（2026-12-19）；**Phase 1 依赖图节点缓存已实现并默认启用**
> （2026-12-19 移除 `NUDO_DEP_GRAPH` 开关与关闭路径，未注册 custom loader 仍走直读 fail-closed；
> 见 §4 Phase 1 与 §7）。正式 Phase 2 模块导出摘要尚未开始。
> **范围**：先量化现有 `analyzeFile` / `checkSource` 的冷/暖阶段、缓存边界与重复工作点，再判断项目级按需分析图 / 模块摘要是否值得做，给出节点/摘要合同、分阶段顺序与最小可控 A/B 首切片。
> **复现脚本**：`benchmark/s1/profile-analysis-graph.mts`（只读；`--json` / `--out` 输出原始数据）。

## 1. 现有分析阶段与缓存边界（读码梳理）

### 1.1 `analyzeFile`（service 面）

入口 `packages/service/src/analyzer.ts` 是薄 facade；主编排在 `analyzer-orchestrate.ts`：

1. **整文件缓存查找前**：`analysisFileCacheKey`（`analyzer-cache.ts`）先算 key：
   - `stablePathKey(filePath)` + `stableAnalyzeKeySource(source)`；
   - cases / external call records / analysis config / loader 身份 / 项目级 env 内容与预载状态 / autoBind / `caseMode` / `alsoSynthesizeCases`；
   - **dep 内容指纹**：`loadModuleDepsFingerprint(source, loader, filePath)`（`core/src/algebra/key/load-deps-fp.ts`）做一次传递依赖 BFS 并逐文件读内容/哈希；`truncated` 或 `readError` 时 `noCache=true`（fail-closed）。
2. **命中**：`analysisCacheGet`（`analysis-file-cache.ts`，按文件 LRU，`source ===` + `auxKey ===`）→ `cloneAnalysisResult`，不进入求值。
3. **未命中**：`analyzeFileUncached`（`analyzer-orchestrate-uncached.ts`）：
   - `enforceSharedWriteBoundary()` + `advanceAnalysisGeneration()`；
   - `withServiceContractSession` → `runWithEvalMissingSlot` → `runWithEvalGraphScope`（`eval-run.ts` 的 ALS：一次同步分析内同输入模块图复用）；
   - `parse` + 指令抽取 + env/项目配置读取；
   - `computeFnDepSegment`（`analyzer-orchestrate-uncached-modules.ts`）**再次**调用 `loadModuleDepsFingerprint`（与整文件 key 同一次 BFS 口径，但发生在 key 计算之后，未跨阶段复用）；
   - `assembleModuleGraph` → `composeEvalModules`（`eval-run.ts`）→ `evalAbsModuleGraph`（`abs-modules-graph.ts`）：
     - 会话级 `absModuleCache`（`ABS_MODULE_CACHE_MAX = 512`，按 `stablePathKey`）：条目存 `contentHash`、`depFingerprints`（自身 stat mtime+size + 传递依赖内容 hash）、`exports`、`issues`、`touchedGeneration`；
     - 命中时复核 loader 内容（自定义 loader 询问对 `via.spec/fromFile`）或磁盘 stat（默认 loader 快路径）+ 传递依赖 hash；`askMemo` / `diskMemo` / `hashMemo` 仅在一轮同步 DFS 内去重；
     - 循环/深度/缺失/不可读/missing-export 诊断随图返回；需要原子回填循环图。
   - `tryRunEval`（`eval-run.ts`，evaluator 缓存 + `run-memo.ts`）：
     - `evalCacheGet` 按 `(filePath, mode)` 槽 + 七维键（stableSource / envKey / mockKey / depKey / lenientKey / itersKey / skipKey）匹配；`fresh` 路径只复用 `composed` 图、不复用活实例 value；
     - `composeEvalModules` 也可复用 `opts.composed` / 本次 ALS scope / eval memo 中的 `composed`；否则重新组图；
     - 通过 `runTranspiled` + `evalAbsModuleGraph` 的模块表求值根模块；`@nudo:mock-module` / `@nudo:env` 的模块表并入。
   - 逐函数分析 + case/entry 合成；`fnAnalysisCache`（`fn-analysis-cache.ts`）**仅在有 `@nudo:case` 指令的函数**上读写（key 含 own/deps 指纹、case 指令、env/mock/config/`fnDepSeg`/`caseMode` 等）；纯 JS 无指令函数不写该缓存；
   - core 侧 `generalize`：`generalizeMemo`（L0，`DependencyMemo`，上限 1024，key 含 per-function 源码指纹、依赖指纹、sidecar、budget、modules 身份、`runTranspiledOptionsMemoKey`）；`generalize/run-memo.ts` 的 `evalRunMemo` 按 source 缓存求值结果；`fn-summary.ts` 的实例级 / 函数级后置摘要共享一个 Map（上限 4096）；
   - `parseSource` AST LRU 挂在统一 `SourceRecord` 上（池上限 512 条 + 字节预算）。
4. **写回**：analysisFile 缓存写入（`noCache` 时不写），返回克隆。

### 1.2 `checkSource`（core 门禁面）

入口 `core/src/algebra/check/check.ts` → `check-source-scope.ts`：

1. `runWithCollectorScope` + 每次独立 `runWithContractSession`；
2. **memo 查找前**就计算：
   - per-call 缓存/guard 的 loader 包装（保留调用方原始 `opts.loadModule` 身份进 memo 键）；
   - `loadModuleDepsFingerprint(stable, loader, fromFile, …)`（一次传递闭包 BFS，含 ambient 侧车探测和 gated 规则）；
   - `sidecarClosureFingerprint`；
3. `checkMemoKey(filePath, stable, opts, depsFp, sidecarFp)` → `checkMemoGet`（`check-memo.ts`，`MAX_CHECK_MEMO = 1024`）；命中只重放 memo 里记录的 eval fallback 并 `cloneCheckReport`，**不要求值**，但前面的依赖/侧车指纹已经付出；
4. 未命中：`parse` + `buildEntryExportIndex` + 逐入口 `generalizeFromAst`（复用 `generalizeMemo` 与传入的 `depsFp`）+ 扫描/L2/契约诊断；侧车/读失败诊断收口；写 `checkMemoSet`（带 `depPaths` 供定向逐出）。
5. `checkSource` 不填充 service 的 `analysisFileCache` / `evalCache` / `absModuleCache`；它主要依赖 core 的 `checkMemo`、`parseSource`、`generalizeMemo` 等，与 `analyzeFile` 的会话缓存是**两套边界**。

### 1.3 会话缓存失效与宿主契约

- `session-cache.ts`：`evictAnalysisCachesForFiles` 定向逐出 eval/analysis-file/fn-analysis/abs-module + 清 path-env；`clearAnalysisSessionCaches` 清全套（可选保留 `absModuleCache`）；`clearAnalysisSessionCachesKeepingModules` 供内存预算渐进释放；`resetAllAnalysisCaches` 再清 AST LRU。
- `analysis-file-cache` / `eval-cache` / `fn-analysis-cache` 都是 `BoundedLruMap`，按 `stablePathKey` 键控；`absModuleCache` 固定 512 上限 + `touchedGeneration` 冷条目释放。
- 现有所有跨入口复用都以「**入口文件**」为槽，依赖模块内容只通过每次重算/复核内容指纹来验证；没有项目级「模块节点 → 摘要」对象，也没有统一的依赖边图供指纹复用。

## 2. 观测脚本与实测数据

### 2.1 脚本能力

`benchmark/s1/profile-analysis-graph.mts`（只读，不写仓库）：

- 语料选择：`--package <name>`（默认 `semver`；从 `node_modules/<name>` 按扩展名收集 `.js/.mjs/.cjs`，跳过 `node_modules/dist/...`）或 `--files a,b`；`--limit`（默认 20，0 = 全部）；`--max-bytes`（默认 256 KiB，防大文件/OOM，跳过计数如实报告）；`--rounds`（默认 2）；`--isolated-limit`（默认 6，逐入口清缓存单独冷分析抽样）；`--entry-throws`（默认 `off`，与 OSS 基线 L2 off 对齐）。
- 指标：
  - 冷/暖 `analyzeFile`、冷/暖 `checkSource` 分阶段耗时与逐文件 p50/p90/p99（基于各文件跨轮中位数）；
  - 公开结果字段汇总：`AnalysisResult.functions.length`、`externalFunctions.length`、`diagnostics.length`、cases/bindings 计数；`CheckReport.signatures.length`、`entry === true` 数、`summary.functions`、issues/errors/warnings/infos；
  - 稳定身份包装 `loadModule` 的调用次数/耗时/返回字符数、unique `(from,spec)` 询问对、重复询问对/重复调用数；
  - 各阶段后缓存尺寸/求值回落计数（service/core 公开 getter + 与 `bench-monorepo.mts` 相同的 `fn-summary` 直接计数 + `getEvalFallbackStats`）；
  - 静态模块图 `buildModuleGraph` 冷/暖耗时、边数、hub/leaf、dirty 集；
  - `--json` 输出 stdout、`--out <path>` 写 JSON；无 `--json` 时输出文本摘要。
- 内存说明已写入脚本头部/`--help`：默认小包+文件上限；大包显式 `NODE_OPTIONS=--max-old-space-size=4096`（或更高）并配合 `--limit`；跳过超大文件且报告 `skippedLarge`。

### 2.2 本次实际运行

**命令（2026-12-18T16:25:34Z / 本地 2026-12-19 00:25 +08，单次运行）**：

```bash
pnpm exec tsx benchmark/s1/profile-analysis-graph.mts \
  --package semver --limit 20 --rounds 2 --isolated-limit 6 \
  --out /tmp/nudo-analysis-graph-spike.json
```

**环境**：Node `v26.10.0`；pnpm `11.28.0`；tsx `4.23.15`；Linux `x64`；CPU `AMD Ryzen 7 8745HS w/ Radeon 780M Graphics`（16 cores）；27.1 GiB RAM；`NODE_OPTIONS=unset`；fs-broker shim 注入：否；进程 RSS：start 189.3 MiB / peak 378.6 MiB / end 379.5 MiB。

**语料**：`node_modules/semver`，发现 50 个 JS 文件，按路径排序取前 20 个（40,854 bytes；`skippedLarge=0`；`maxBytes=262144`）；`entryThrows=off`。静态图：47 条边（选中文件间 25 条）；hub `classes/semver.js`（dependents=9，dirty=17）；leaf `bin/semver.js`（dependents=0）；`buildModuleGraph` 冷 47.9 ms / mtime 边缓存暖 0.16 ms。

### 2.3 分阶段结果

| 阶段 | 轮次总耗时 (ms) | 逐文件 p50 / p90 / p99 / max (ms) | loadModule 调用 / 耗时 (ms) | unique (from,spec) pairs | 重复 pairs / 重复调用数 |
|---|---|---:|---|---:|---:|
| cold `analyzeFile` | 3481.71 / 2868.78 | 16.27 / 939.77 / 1207.38 / 1207.38（min 10.16，mean 158.71） | r1 2939 / 89.65；r2 2939 / 84.68 | 356 | 326 / 2583 |
| warm `analyzeFile` | 61.26 / 63.06 | 2.43 / 6.63 / 7.51 / 7.51（min 1.30，mean 3.07） | r1 1306 / 37.10；r2 1306 / 38.39 | 315 | 150 / 991 |
| cold `checkSource` | 1385.72 / 1302.03 | 5.30 / 261.48 / 745.82 / 745.82（min 3.46，mean 67.14） | r1 1201 / 35.84；r2 1201 / 35.70 | 296 | 181 / 905 |
| warm `checkSource` | 52.24 / 53.35 | 1.92 / 6.01 / 6.75 / 6.75（min 1.39，mean 2.61） | r1 1115 / 30.78；r2 1115 / 32.32 | 273 | 128 / 842 |
| isolated cold `analyzeFile`（6 抽样） | 总计 1437.82 | 224.73 / 745.07 / 745.07 / 745.07 | 682 / 20.11 | — | 每个抽样前重置全部会话缓存 |

> 口径：冷 analyze 每轮 `resetAllAnalysisCaches()` + `resetFnSummaryCache()`；warm analyze 不重置直接重复同批；冷 check 每轮清 service/core 会话缓存 + check/parse/generalize/exec memo + fn-summary；warm check 不重置（命中 `checkSource` 整文件 memo）。p50/p90/p99 对「每个文件的跨轮中位数」取分位；n=20 时 p99 = max。完整逐文件行在 `/tmp/nudo-analysis-graph-spike.json`（未入库）。

**公开结果字段汇总（冷 analyze；warm 计数相同）**：

- `analyzeFile`：functions=54，externalFunctions=23，diagnostics=89，cases=57，bindings=108。
- `checkSource`：signatures/entries=57（其中 `entry === true` 36），`summary.functions=57`，issues=44（errors=0，warnings=21，infos=23）。

**最慢文件（冷 analyze 逐文件中位数；并列冷 check 同文件）**：

| 文件 | 冷 analyze 中位 ms | load 调用/ms | functions/cases | 冷 check 中位 ms | check load 调用/ms | entries (entry=true) |
|---|---:|---:|---|---:|---:|---|
| `classes/range.js` | 1207.38 | 294 / 8.91 | 22 / 22 | 745.82 | 133 / 4.03 | 23 (7) |
| `bin/semver.js` | 939.77 | 172 / 2.74 | 4 / 7 | 118.62 | 62 / 0.72 | 4 (0) |
| `classes/semver.js` | 261.59 | 93 / 2.90 | 8 / 8 | 261.48 | 42 / 1.39 | 9 (8) |
| `classes/comparator.js` | 253.70 | 292 / 9.30 | 5 / 5 | 113.47 | 114 / 3.74 | 6 (6) |
| `functions/diff.js` | 179.47 | 113 / 3.33 | 1 / 1 | 12.04 | 46 / 1.41 | 1 (1) |
| `functions/inc.js` | 13.13 | 102 / 2.96 | 1 / 1 | 5.78 | 42 / 1.26 | 1 (1) |
| `functions/minor.js` | 10.66 | 102 / 2.96 | 1 / 1 | 4.28 | 42 / 1.27 | 1 (1) |

前两名（`classes/range.js` + `bin/semver.js`）按逐文件中位和 2147.15 ms 占 20 文件合计 3174.11 ms 的 **67.6%**；前 5 名占 **89.5%**。它们的 `loadModule` 耗时只有 8.91 / 2.74 ms（占各自耗时 <1%）。

**逐入口孤立冷分析抽样（每个文件前完全清缓存）**：

| 文件 | isolated ms | 同文件批量冷 analyze 中位 ms | isolated load 调用/ms |
|---|---:|---:|---:|
| `bin/semver.js` | 745.07 | 939.77 | 172 / 2.23 |
| `classes/semver.js` | 306.07 | 261.59 | 91 / 3.58 |
| `functions/diff.js` | 224.73 | 179.47 | 113 / 3.61 |
| `functions/inc.js` | 61.94 | 13.13 | 102 / 4.12 |
| `functions/compare-build.js` | 52.08 | 14.16 | 102 / 3.33 |
| `functions/minor.js` | 47.94 | 10.66 | 102 / 3.24 |

> 说明：isolated 阶段在所有阶段之后运行，JIT 更热，因此 `bin/semver.js` 等大文件绝对值反而更低、不能逐行直接对比；但小函数入口（`inc` / `minor` / `compare-build`）仍为批量的 **3.7–4.7×**，且每个 1 函数小文件都触发约 102 次 loader 询问，方向与「按入口重复构建依赖图/重复读盘」一致。

**缓存与摘要遥测（阶段末）**：

| 阶段末 | analysisFile | fnAnalysis | eval | absModule | parse | generalize | fallback (internal/total) | fn-summary 实例 (hits/misses/stores/size) | fn-summary 函数级 |
|---|---:|---:|---:|---:|---:|---:|---|---|---|
| cold analyze | 20 | 0 | 20 | 33 | 99 | 54 | 10 / 10 | 每轮 0 / 54 / 4 / 4 | 全 0 |
| warm analyze | 20 | 0 | 20 | 33 | 99 | 54 | 10 / 10 | 增量全 0 | 全 0 |
| cold check | 0 | 0 | 0 | 0 | 51 | 96 | 10 / 10 | 每轮 0 / 1 / 1 / 1 | 全 0 |
| warm check | 0 | 0 | 0 | 0 | 51 | 96 | 10 / 10 | 增量全 0 | 全 0 |

> `fnAnalysis=0` 表明纯 JS/无 `@nudo:case` 语料上逐函数缓存不参与；`fn-summary` 在本样本的冷分析只有 54 次 miss、4 次 store、0 次 hit；warm/check 在文件/报告 memo 命中前就返回，未触达 generalize 摘要层。fallback internal=10 是本机现状（非本轮改动引入；`checkSource` errors=0）。

### 2.4 数据解读（含负结论）

**支持「做项目级图/共享指纹」的证据**：

1. **重复依赖加载/指纹 BFS 显著**：冷 analyze 2939 次 loader 调用只对应 356 个 unique `(from,spec)` 询问对（重复调用 2583 次，占 87.9%）；warm analyze / warm check 在整文件/报告 memo 命中的情况下仍分别发生 1306 / 1115 次 loader 调用（对应 315 / 273 个 unique 对），且 `loadModule` 耗时分别占阶段总耗时的 **60.6%**（37.10/61.26）与 **58.9%**（30.78/52.24）。原因是 `analysisFileCacheKey` / `checkSource` 在缓存查找**之前**都重算传递依赖/侧车指纹，分析未命中路径又计算一次 `fnDepSeg`，且依赖模块图命中还要复核内容指纹。这是项目级图节点 / 依赖指纹复用最直接的靶点。
2. **跨入口缓存已存在但只覆盖 evaluator/依赖导出层**：20 个入口的冷分析后 `absModuleCache=33`、`eval=20`、analysisFile=20，说明依赖模块导出确实跨入口复用了；但每次入口分析仍重复做闭包扫描/读盘，且 check 与 analyze 各用一套缓存（check 末 analysisFile/eval/absModule 全 0，parse/generalize 有值），没有统一的节点摘要。
3. **按入口孤立冷启动对小文件成本明显**：`functions/inc.js` / `minor.js` 等单函数入口孤立冷 ~48–62 ms（每文件 ~102 次 loader 询问），批量冷 10–14 ms；项目级按需图/摘要对「单文件 LSP 检查 / 只分析受影响入口」的场景有潜在收益（注意大文件对比受 JIT 顺序影响，见上）。

**对「单靠图/摘要就能大幅降低冷启动」的负证据/限制**：

1. **冷耗时主因在文件内求值/泛化，不在装载**：`classes/range.js`（1207 ms）和 `bin/semver.js`（940 ms）的 `loadModule` 时间合计只有 ~11.7 ms；前 5 文件占冷 analyze 逐文件中位和的 89.5%。纯「模块装载图」无法解释/消除这部分成本；要改善重文件冷启动，需要类/实例摘要或对 generalize/class 求值做 CPU profile，而非只加磁盘/图缓存。
2. **warm 绝对量已经很小**：20 个 semver 文件 warm analyze 61 ms、warm check 52 ms；即使把 60% 的 loader 时间全部消除，收益约 31–37 ms/20 文件。其价值主要在更大依赖闭包/更高频单文件检查/LSP 长会话，而不一定体现在小包 warm 总耗时。
3. **现有函数摘要收益未验证**：本样本 `fn-summary` 实例层 0 hit、函数级层完全未触达；`fnAnalysis` 为 0。不能假设「再接一层函数摘要」会自动改善大文件；需要先在 `classes/range.js` 等重文件上做 CPU profile 归因。
4. **check/analyze 的缓存边界不同**：check 在 memo 命中前仍做依赖/侧车指纹（warm check 1115 次 loader），但 check 不写 analysisFile/eval/absModule；统一项目图能同时服务两者，但必须保持各自的 fail-closed、fallback replay 和报告 obligation，不能简单共享一份结果对象。

**结论**：值得做，但应先做**低风险的项目级图节点 + 依赖指纹/边缓存**（证据强、可量化、无推理语义变化），把「重复装载/指纹」消除并让 analyze/check 共享图节点；**模块导出/类/实例摘要（会改变推理复用路径）应作为后续阶段**，用独立 A/B 与 CPU profile 证据决定是否默认启用，不预期第一阶段就能解决 `classes/range.js` 这类文件内求值主导的冷耗时。

## 3. 建议的节点 / 摘要合同

### 3.1 项目图节点（第一步；只存事实与指纹，不存推理结论）

```ts
type ProjectGraphKey = {
  schemaVersion: number;           // 键格式/算法版本，升级即整体失效
  projectRoot: string;             // 规范化工作区根
  loaderId: string;                // default loader 或宿主 loader 身份（含内容覆盖规则）
  configDigest: string;            // analysis/contract/check 相关配置（含 autoBind、entryThrows 等）
  envKey: string;                  // env 名 + path-env 内容指纹 + 预载状态
  // mock/skip/case 等是入口 obligation 维度，不放进图节点内容键
};

type ModuleNodeKey = {
  project: ProjectGraphKey;
  path: string;                    // stablePathKey(absPath)
  contentHash: string;             // hashSource(stableAnalyzeKeySource(source))
};

type ModuleNode = {
  key: ModuleNodeKey;
  loaderVia?: { spec: string; fromFile: string }; // custom loader 询问对（内容可覆写磁盘）
  deps: Array<{
    spec: string;
    resolvedPath: string | null;   // 相对/裸包解析结果；找不到保持 null + issue
    kind: "import" | "require" | "re-export" | "dynamic" | "env" | "sidecar";
    contentHash: string | null;    // 当前装载内容 hash；读失败 null
    via?: { spec: string; fromFile: string };
  }>;
  status: "ok" | "truncated" | "readError" | "loaderError";
  issues: AbsModuleLoadIssue[];    // 装载/缺失/不可读/循环等，供重放诊断
  typeOnlyExports?: readonly string[];
  generation: number;              // 内存预算/冷条目淘汰用
};
```

- **边与失效**：节点 `deps` 记录直接边 + 解析内容 hash；总指纹 = `hash(sorted(dep resolvedPath + contentHash + kind))`（与现有 `loadModuleDepsFingerprint` 同源口径，修改路径/哈希算法必须 bump `schemaVersion`）。变更文件通过现有 `buildModuleGraph` 的 reverse dependents 做脏传播；解析失败/截断/读错误/loader 抛错必须标 `status` 并且调用方 **禁止读写复用缓存**（fail-closed，不得把错误轮与干净轮合并）。
- **复用边界**：图节点是**会话级**、按 `ProjectGraphKey` 分区、受总 LRU/内存预算约束；`loaderId` 不同不共享；不落盘。可先在现有 `absModuleCache` / `load-deps-fp` 之上提供「同一次分析窗口（ALS）内 + 跨入口会话级」查询，禁止把 path-env/mocks/skips/caseMode 这类入口配置混入模块节点。
- **快速失效的诚实口径**：默认 loader 可用 stat mtime+size 做提示，但「同 size+同 mtime」编辑是已知残余缺口（`session-cache.ts` 注释）；若要让摘要/图缓存复用同一风险口径，必须保留宿主显式逐出（`evictAnalysisCachesForFiles`）或升级为内容 hash 验证。任何截断/读错误/自定义 loader 无法用 stat 证明时都走 fail-closed。

### 3.2 模块导出摘要（后续；仍不共享活实例）

```ts
type ModuleExportSummary = {
  nodeKey: ModuleNodeKey;          // 依赖树/loader/env 已包含在 nodeKey 或 deps digest
  exports: Record<string, Abs>;    // 不可变快照；返回给消费者时按需 clone/只读
  defaultSlot?: Abs;
  cjsShape?: { kind: "function" | "object" | "other"; members?: string[] };
  typeOnlyExports: readonly string[];
  issues: AbsModuleLoadIssue[];    // 与普通结果同样重放，不得只缓存成功项
  moduleInitThrows?: ...;          // 现有 top-level 诊断 provenance
  contentHash: string;
};
```

- **键**：`nodeKey`（入口 source hash + 依赖闭包内容 hash + env/loader/config/mock? 注意 mock 是根/函数作用域维度，不能跨不同 mock 表复用；若摘要受 `@nudo:mock-module`/`@nudo:mock` 影响，必须把 mock 内容指纹加入其维度，或只缓存无 mock 部分）。模块级顶层求值受 `mode`/`lenientGlobals`/`maxLoopIters` 等求值选项影响，进入 key 或禁止复用。
- **不可共享活状态**：只共享 Export summary 的不可变导出表和诊断；不共享模块实例里的可变绑定（顶层 `let`、class static、闭包捕获、刷新闭包/registry）。`tryRunEval` 的 `fresh`、入口隔离（`entryIsolationOf`）和 live-import refresh 语义必须继续由调用时的新实例承担。
- **复用边界**：按 `(nodeKey, eval options digest)` 做会话 LRU；缓存命中仍要重放 issues/fallback 统计，且不替代 `analysisFileCache`/`checkMemo` 的整文件 obligation 缓存。

### 3.3 类 / 实例摘要（后续；先 profile 再落地）

```ts
type ClassSummaryKey = {
  moduleNodeKey: ModuleNodeKey;
  className: string;
  declHash: string;                // class 声明（含静态块/字段/访问器/方法 hash）
  memberHashes?: Record<string, string>; // 支持单方法 body 编辑时按成员失效
  envKey: string;                  // 类构造器/方法可能读取 env
  mockKey: string;                 // 函数/模块级 mock 覆盖维度
  // 不把入口实参放进类摘要；实参放实例键
};

type ClassSummary = {
  key: ClassSummaryKey;
  ctor: { formals: FormalParam[]; paramAbs: Abs[]; throws: ThrowsAbs; initShape?: Shape };
  instanceShape: Shape;            // 实例自有槽/方法/访问器
  staticMembers: Record<string, Abs>;
  methods: Record<string, FnSummaryEntry & { formals; bounds; pre; eff; throws }>;
  mutability: "immutable" | "entry-local-mutable" | "unknown"; // 控制实例复用
};

type InstanceSummaryKey = {
  classKey: ClassSummaryKey;
  argsKey: string;                 // 构造实参 α-规范化结构键 + 入口 Φ
  entryIsolation: "fresh" | "shared-safe"; // 若类有可变模块状态/静态槽，只能 fresh
};
```

- 类摘要必须包含**方法/构造器的前置条件（Phi/Pred）、实参结构键、throws、conf**，不能只存返回 shape；与 `fn-summary` 现有 `formals/argKeys/bounds/pre/eff` 保持同源字段，避免第二个格式。
- **实例复用门槛**：只有在没有可写模块状态/静态槽污染、且不依赖 `this` 别名逃逸/宿主对象身份时允许复用实例摘要；否则像 `tryRunEval(fresh)` / `entryIsolationOf` 一样**只重建实例**、依赖导出表可共享。任何 `unknown/opaque/widened` 截断结果不得写入摘要（沿用 `isCacheableAbs` 口径），否则会把不确定固化成错误自信结论。
- **成员级失效**：为后续「只改一个方法」增量分析，类摘要键应能包含每个成员的 own hash；但先不要新增第二套 fingerprint 算法，优先复用 `generalizeSourceKeyPart` / `fnFingerprints` / `hashSource` 现有口径。

### 3.4 入口义务（consumer obligations）

整文件结果不能无条件跨消费者复用；缓存/摘要 key 必须带「谁在问」：

| consumer | 需要的最小面 | 额外 key 维度 | 不能省略的副作用/边界 |
|---|---|---|---|
| `analyzeFile`（LSP / nudo test） | functions/cases/bindings/nodeAbsMap/diagnostics/externalFunctions | `caseMode`、activeCases、diagnostics level、externalCallRecords 内容指纹、`alsoSynthesizeCases`、loader/env/autoBind | 必须克隆结果；保留 fallback/internal 诊断与 `@nudo:case` 见证合成顺序 |
| `checkSource`（CI check） | signatures/entries（`entry`）/issues/L2 throws/fallback replay | `Phi`、entryThrows/ignoreThrows、autoBind/projectDir、sidecar 内容、from 外部记录 | 读失败轮不碰 memo；check 不写 analysisFile 缓存；memo 命中需重放 eval fallback 统计 |
| `dts` / `export` | 导出表、类/静态/实例面、声明返回类型、type-only exports、unobserved 标记 | 导出目标集合/allowlist、dts authority、`@nudo` 注解/契约/侧车 | 未观测导出/声明面/类静态必须显式保留，不能用摘要替换掉类型解析失败路径 |
| `LSP` hover/completion | bindings、nodeAbsMap、函数签名、外部函数 | 文档版本/source buffer、caseMode、活动 case、loader buffer override | 编辑后按文件定向逐出；活 Abs 对象与 AST 节点身份一致；解析缓存淘汰后需重建位置映射 |

- 实现上建议：图节点 + 模块/类摘要只存**可共享的语义切面**；每个 consumer 仍保留自己的整文件结果缓存（`analysis-file` / `checkMemo` / LSP 文档缓存），只是其底层获得图节点摘要与依赖指纹，降低重复工作。不要用一个「万能的 `AnalysisResult` 缓存」同时服务 check 和 analyze。

## 4. 分阶段落地顺序与最小 A/B 首切片

### Phase 0 — 本 spike（已完成）

- 只新增只读 profiler 与本文档；不改生产源码/配置，不改变默认语义。

### Phase 1 — 最小可控 A/B 首切片（已实现，2026-12-19）

> **实现**：`packages/core/src/algebra/key/load-deps-fp.ts`（默认启用；未注册 custom loader
> 仍走直读 fallback）+ `packages/service/src/load-module.ts`（注册 `defaultLoadModule` 的磁盘验证钩子）+
> `packages/service/src/session-cache.ts`（逐出/清空接线）。只缓存磁盘验证的文件事实
> （解析路径、mtime/size、源码、稳定哈希、依赖说明符边），不缓存最终指纹/推理结论。
> 详细结果与剩余边界见 §7。历史 A/B 使用过 opt-in `NUDO_DEP_GRAPH=1`，该 flag 已删除。

**切片名：项目级 `ModuleNode` 图节点 + 依赖指纹共享（只存图事实，不缓存推理结论）**

- 能力：在会话内按 `ProjectGraphKey` 建模块节点（内容 hash + 解析后的依赖边 + 边内容 hash + issues/status），供下列路径复用同一份图/指纹：
  - `analysisFileCacheKey` 的 `depSeg`；
  - `analyzeFileUncached` 的 `computeFnDepSegment`；
  - `checkSource` 的 `depsFp`（及 sidecar 指纹的独立维度，不允许混）；
  - `evalAbsModuleGraph` 的持久化边/内容 hash 校验（同一轮 askMemo 仍保留）。
- 开关与默认：A/B 阶段曾为默认关闭的 opt-in；**2026-12-19 移除 `NUDO_DEP_GRAPH` 开关和关闭分支，
  注册为磁盘等价的 loader 一律走图缓存**。未注册/custom loader 仍回退现状直读 fail-closed；
  不得降低 `noCache`、`readerr`、`truncated` 约束。
- **A/B 验证矩阵**（默认 off vs opt-in on，同机同 node）：
  1. `pnpm exec tsx benchmark/s1/profile-analysis-graph.mts --package semver --limit 20 --rounds 2 --out /tmp/...`（本机基线见 §2；扩展脚本/bench 对比）；
  2. `commander` / `yargs` 小样本（避免仅 semver 过拟合）；
  3. `pnpm run benchmark:oss`（12 包，含 L1 FP、cold、check、hub edit）；
  4. `check-real-packages` / 语义等价对照（同输入 diagnostics/signatures 逐项一致；新增/丢失 fallback 计数核对）；
  5. 针对 fail-closed 的单测（截断、readError、custom loader 覆写、`@nudo:mock`/env 变更、同 size+mtime 编辑需宿主逐出）在后续实现 PR 中补齐。
- **目标/门禁（先定为假设，由 A/B 数据校准）**：
  - **0 新增错误 / 0 FP**；输出与签名/诊断集合完全等价；不放松 fail-closed；
  - **warm 不回归**：warm analyze/check 中位数不超过基线噪声带（建议 ≤ +5%，目标直接下降）；期望 loader 重复调用向 unique pairs 收敛（本样本 cold 2583 dup → 目标 ≥80% 消除；warm 991/842 dup → 目标显著下降）；warm loadModule 耗时目标下降 ≥40%（本样本占 warm 总耗时约 60%，是主要可兑现收益）；
  - **cold**：本样本 cold `loadModule` 仅占 89.65/3481.71 ≈ 2.6%，因此首切片 cold 总耗时目标保守设为 **不回归且 semver/commander/yargs 至少 −2%**（若图缓存还消除依赖图重建则更好，但不虚报大文件收益）；`classes/range.js` 类重文件冷耗时不应要求此切片解决；
  - **hub**：用既有 `bench-oss` hub dirty edit 口径（历史基线 semver 43 dirty / 1668.17 ms，2026-12-04 记录；同机重测为准）目标至少 **−5%** 且其余包不回归；若 hub/冷无收益或 warm 回归，则不启用、先调算法或直接进入定向 CPU profile。
- 最小实现边界建议：先只改**叶子/图构建层**（`load-deps-fp` 周边的新图表 + service 侧会话缓存接线），不在这一阶段改 `generalize`/`fn-summary`/`checkSourceInner` 的推理路径；把 `analysisFileCacheKey` / `computeFnDepSegment` / `checkSource scope` 的重复 BFS 合并成同一 graph 查询即可获得主要去重收益。

### Phase 2 — `ModuleExportSummary` 节点复用（A/B 第二片）

- 把不可变 `AbsModuleExports` + issues/typeOnlyExports 挂到 `ModuleNode`，在 `evalAbsModuleGraph` 跨入口复用（替代/增强现有 `absModuleCache` 的逐入口复核读盘）；仍不共享活实例。
- 重点验证 check 与 analyze 共享依赖摘要后，`checkSource` 不再重复构建/指纹；L1 FP 0，诊断/fallback 完整重放；测量冷 analyze/check、hub 与 warm。
- 若图/缓存无法改善重文件，先用 `NODE_OPTIONS=--cpu-prof` 在 `classes/range.js` / `bin/semver.js` 上做一次针对性归因，再决定 Phase 3。

### Phase 3 — 类/实例/成员摘要 + consumer obligation 切分

- 接入 `ClassSummary` / `InstanceSummary`（先仅对 check/dts/analyze 中可共享的纯类；mutable class 走 fresh 隔离）；复用现有 `fnSummaryFields` 的 formals/argKeys/pre/eff 与 `isCacheableAbs` 约束。
- 引入 per-consumer obligation facet key：`analyze` / `check` / `dts` / `LSP` 明确只消费所需切面；LSP 增量编辑按成员/文件边定向失效；内存预算与 `clearAnalysisSessionCaches` 生命周期对齐。

### Phase 4 — 后续可选

- 磁盘持久化/跨进程摘要（需 schema 版本、内容指纹、迁移与安全签名）；大仓内存/冷条目 release；多项目隔离与宿主自定义 loader 性能回归覆盖。**不在本次 spike 范围。**

## 5. Phase 0 本轮未做 / 风险与残余问题

**未做（Phase 0 当时）**：

- 未改任何生产源码、测试、package.json 或其他 docs；未实现图节点/模块摘要/类摘要；未切默认行为。（Phase 1 实现与 A/B 见 §7。）
- 未跑全量 12 包 profiler（只跑了 semver 20 文件；另做了 `--files` 2 文件 `--json` 输出冒烟验证）；未测 `@changesets/cli` / `yargs` / `commander` 的本脚本数字；未测 LSP 实际编辑链路、`dts`/`export` 消费方与跨进程磁盘缓存。
- 未做未缓存的 `classes/range.js` / `bin/semver.js` CPU 栈归因（仅通过 `loadModule` 耗时排除了「装载主导」假设）。
- 未做失败/边界矩阵单测（截断、readError、自定义 loader 覆写内容、mock/env 变化、同 size+mtime 编辑、循环图局部回填）；这些需要实现切片时补齐。
- 未对 L1 FP 做独立重扫测量（本 profiler 的 `checkSource` 在本样本 errors=0；OSS 基线 0 FP 来自 `benchmark/oss`，不等于本脚本门禁）。

**风险与约束**：

- **缓存正确性/fail-closed**：项目级图/摘要会跨入口复用，必须保留 `truncated` / `readError` / loader 抛错 / 截断指纹的禁缓存语义；自定义 loader（LSP 未保存 buffer）内容与磁盘不同，必须用 loader 询问对+内容 hash 复核，不能只 stat。默认 loader 的 `same size + same mtime` 编辑已有已知缺口，需依赖宿主显式逐出或升级内容验证。
- **活状态污染**：模块顶层 `let`/class static/闭包可变状态不可跨入口共享；`tryRunEval(fresh)`、`entryIsolationOf`、`@nudo:case` 合成顺序、live-import refresh registry 必须保持。缓存只存不可变摘要/导出表，实例在入口边界重建。
- **诊断/回落 provenance**：缓存命中不能丢装载 issues、`nudo:internal`/fallback 统计、entry-only 撤销、contract/sidecar 诊断；需要像 `checkMemo` 的 `stashMemoEvalFallbacks/replayMemoEvalFallbacks` 一样显式设计重放。
- **键维度膨胀/漂移**：`analysisFileCacheKey`、`evalCache` 已有七维键，新增节点键若漏 env/mock/skip/caseMode/loader/autoBind 或分析配置会陈旧命中；建议单一 `ProjectGraphKey`/`ModuleNodeKey` 构造函数与版本号，禁止多处手拼 === 链。
- **内存**：项目级图节点 + 摘要需受会话 LRU/内存预算约束（现有 `absModuleCache` 512、analysisFile/eval/fn 上限）；大仓下不能无界增长；内存压力释放路径（`clearAnalysisSessionCachesKeepingModules`）需覆盖新层。
- **测量噪声/外推**：单机单次运行；冷第二轮仍受 JIT/OS cache 影响；p99 对小样本=max；isolated 抽样只有 6/20 且顺序在最后（JIT 更热）；instrumented loader 是稳定身份的包装器（进入 custom loader 代码路径），`profile-cold` 对比 uninstrumented/instrumented semver 20 文件冷分析为 3535.03 vs 3572.86/3688.45 ms（运行间波动约 5%），loadModule 计数/耗时用于定位重复工作，不是最终性能门禁；正式 A/B 应以 `benchmark/oss` + 多次中位数为准。
- **收益边界**：首切片主要消除重复装载/指纹，冷总耗时受重文件文件内求值主导，不能承诺冷总耗时大幅下降；暖态绝对时间小，收益需在更大闭包/更高频单文件查询中验证。

## 6. 验证记录

本轮已执行：

- 主测量：`pnpm exec tsx benchmark/s1/profile-analysis-graph.mts --package semver --limit 20 --rounds 2 --isolated-limit 6 --out /tmp/nudo-analysis-graph-spike.json` → 成功，退出 0；上述所有阶段数字来自该次 stdout/JSON（JSON 写入 `/tmp/nudo-analysis-graph-spike.json`）。
- `--files` + `--json` 冒烟：`pnpm exec tsx benchmark/s1/profile-analysis-graph.mts --files node_modules/semver/index.js,node_modules/semver/classes/semver.js --rounds 1 --isolated-limit 0 --json > /tmp/nudo-analysis-graph-files.json` → 成功，stdout 为合法 JSON。
- 对照测试（仅用于 instrumented loader 影响评估）：`pnpm exec tsx benchmark/s1/profile-cold.mts --corpus node_modules/semver --limit 20 --rounds 1 --top 1 --instrument-loader` 与不带 `--instrument-loader` 的运行结果见 §5 风险段。
- 本轮任务收尾验证：`pnpm run lint`、`git diff --check`（配合脚本运行无错误）；结果由主控汇总时复核。脚本不在 `tsconfig.lint.json` 的 include 范围（benchmark 目录未纳入），运行用 `pnpm exec tsx` 验证。

---

## 7. Phase 1 实现与 A/B 结果（2026-12-19）

### 7.1 已实现切片

- **开关**：无环境变量开关；所有注册为磁盘等价的 loader 默认走图缓存。未注册/custom loader 仍走原直读 fallback。
- **core `load-deps-fp.ts`**：
  - `registerDiskLoadModule(loader, hooks)` 注册磁盘验证钩子（只 `resolve(spec, fromFile)`，返回 `{path, mtimeMs, size}` 或 undefined，不读内容）；`registerDiskLoadModuleAlias` 供内容等价的观测包装器共享同一分区。
  - `depGraphFiles`：有界 LRU（512）键 = `loaderId + stablePathKey(resolvedPath)`，值 = raw source / stableAnalyzeKeySource / hashSource / mtime+size 统计 / path。每次命中前重新 `hooks.resolve` 并比对 path/mtime/size；不匹配/缺失走 miss；`resolve` 抛错回退实际 loader 原路径（readError 语义不变）。**只缓存文件事实，不缓存指纹/诊断/推理结果**。
  - `depGraphSpecs`：有界 LRU（512），按 `hashSource(source)+filename` 缓存 `extractAllLoadSpecs` 依赖边，并以 `source` 引用相等校验防哈希碰撞。
  - 未注册 loader（LSP 未保存 buffer 等自定义 loader）不参与缓存：逐次调用实际 loader，保持既有 fail-closed；截断/读错误仍由调用方 fail-open 禁 memo 逻辑处理。
- **service `load-module.ts`**：新增 `resolveModuleFileWithStat`（候选表/异常与 `resolveModuleFile` 逐字同口径，`resolveModuleFile` 委托它）；注册 `defaultLoadModule` 的磁盘验证钩子。
- **service `session-cache.ts`**：`evictAnalysisCachesForFiles` 调用 `evictDepGraphFiles`；`clearAnalysisSessionCaches` 调用 `clearDepGraphCache`（含 `KeepingModules` 路径）。
- **profiler**：`benchmark/s1/profile-analysis-graph.mts` 注册观测包装器 alias、在缓存快照/JSON 中报告 `depGraph` 命中/存储/逐出计数。
- **测试**：
  - `packages/core/src/algebra/__tests__/load-deps-fp-graph.test.ts`（10 tests）：默认复用与输出等价、未注册 loader 不缓存、loaderIdentity 包装共享、stat 失效、显式逐出覆盖同 size+mtime、缺失→出现、resolve 抛错回退 readError、ambientAllowed gating、清空。
  - `packages/service/src/__tests__/dep-graph-cache.test.ts`（1 test）：defaultLoadModule 默认复用、编辑 miss、同 size+mtime + `evictAnalysisCachesForFiles`、会话全清。

### 7.2 A/B 实测（同机，历史 off vs 历史 opt-in on；现默认路径 = 原 on）

**semver 20 文件（`--rounds 2`，串行运行）**：

| 阶段 | off 轮次 (ms) | on 轮次 (ms) | loadModule 调用 off → on | loadModule ms off → on |
|---|---:|---:|---:|---:|
| cold analyzeFile | 7368.48 / 6956.19 | 7343.12 / 6967.78 | 2939 → 348 | 92.03/86.81 → 9.38/8.37 |
| warm analyzeFile | 57.86 / 57.27 | 41.62 / 42.28 | 1306 → 0 | 37.64/37.59 → 0 |
| cold checkSource | 2633.94 / 2349.78 | 2558.12 / 2301.82 | 1201 → 328 | 38.01/38.85 → 9.51/9.23 |
| warm checkSource | 50.36 / 51.13 | 36.12 / 34.22 | 1115 → 0 | 30.73/30.69 → 0 |
| isolated cold analyze（3 抽样） | 2245.35 | 2189.81 | 376 → 83 | — |

- 最终一轮 `depGraph`：`contentHits=1641`、`contentStores=99`、`resolveMisses=10864`（缺失的 TS 候选/侧车探测，不读内容）、`specHits=1916`、`resolveErrors=0`。
- warm analyze / check 总耗时分别约 **−26~−28% / −28~−33%**；warm `loadModule` 调用 **100% 消除**（命中图事实缓存）；cold check **−2.0~−2.9%**，cold analyze 基本持平（−0.3% / +0.2%），loadModule 调用 cold analyze/check −88% / −73%。
- 冷总耗时仍由重文件求值主导：首切片兑现暖态/装载重复，不承诺重文件冷分析显著下降。

**12 包 OSS 基准（`pnpm run benchmark:oss`，off/on 各一次串行，报告文件跑后恢复）**：

| 指标 | off | on | 变化 |
|---|---:|---:|---:|
| L1 FP（121 文件） | 0 | 0 | 0 |
| cold analyze 总计 | 44303.03 ms | 43517.72 ms | **−1.77%** |
| check all 总计 | 14943.37 ms | 14584.04 ms | **−2.40%** |
| semver warm analyze | 178.98 ms | 121.36 ms | −32% |
| commander / yargs / @changesets warm analyze | 14.63 / 35.40 / 21.48 | 3.54 / 11.53 / 6.82 | −76% / −67% / −68% |
| hub-edit 中位（commander / yargs / semver / @changesets） | 7148.01 / 13427.81 / 9706.70 / 6721.35 | 7178.92 / 13672.84 / 9734.32 / 6707.84 | +0.4% / +1.8% / +0.3% / −0.2% |

- OSS 暖分析普遍下降、L1 FP 为 0；**hub-edit 未达到 ≥−5% 的目标**（大包差异在 ±2% 噪声内），说明 hub 重算仍主要耗在文件内求值而非装载/指纹；因此**不据此宣称冷/hub 大幅收益**，但 2026-12-19 已在无回归目标下移除 flag、收敛为默认单路径；正式 Phase 2 仍需先补全等价与瓶颈证据。

**小样本（`--limit 8 --rounds 1`，串行）**：

| 包 | cold analyze off → on | warm analyze off → on | cold check off → on | warm check off → on |
|---|---:|---:|---:|---:|
| commander | 8670.08 → 8650.46 ms（−0.2%） | 16.49 → 5.70 ms（−65%） | 974.36 → 864.73 ms（−11%） | 15.31 → 3.39 ms（−78%） |
| yargs | 2547.01 → 2493.56 ms（−2.1%） | 29.21 → 12.23 ms（−58%） | 746.74 → 711.42 ms（−4.7%） | 23.45 → 10.58 ms（−55%） |

### 7.3 未完成 / 仍待验证

- 2026-12-19 已移除 `NUDO_DEP_GRAPH` 开关与关闭路径：注册为磁盘等价的 loader 一律走图缓存，未注册 loader 保持直读 fail-closed；定向单测和完整 `--changed` 套件通过。
- 2026-12-19 依赖指纹 epoch 改为可嵌套；`analyzeFile` / `analyzeFileWithEvalFailures` 在单次分析内层开启，复用 `analysisFileCacheKey` 与 `computeFnDepSegment`/调用点扫描的同一指纹。`abs-modules-graph` 的相对路径解析改走 stat-only `resolveModuleFileWithStat`，消除解析阶段丢弃内容读、随后 evalDep 再读一遍的重复 I/O。
- `abs-modules-graph` 自身的 `askMemo/diskMemo` 持久化边/内容校验尚未接入图节点（目前该层仍走既有 `absModuleCache` 子树复核；Phase 2 模块导出摘要时再收口）。
- 同 size + 同 mtime 依赖编辑仍依赖宿主显式逐出（`evictAnalysisCachesForFiles`/`evictForDependents` 传变更文件；CLI watch ABS-18 已传 `changedFiles`）；未注册 custom loader 不缓存。此残余与 `absModuleCache` 同口径并在 §5 / cache-invalidation.md 记录。
- `depGraphFiles` / `depGraphSpecs` 固定 512 上限，未接入 service `session-cache-limits` 动态配置或内存压力按字节淘汰；大仓下为固定有界缓存，后续可在 Phase 2 统一会话预算。
- hub-edit 大包收益不达预期（见 §7.2）；若继续 Phase 2，应先用 CPU profile 验证 hub/重文件的文件内求值主导点，而不是期待依赖图缓存解决。

---

## 8. Phase 2 准入评估：图事实共享 vs 冷启动/hub 热点（2026-12-19）

**方法**：使用 `node:inspector` 的 500µs CPU profiler 在单进程内圈定阶段（预热不进入采样）：
- `semver` cold（50 文件，清空全部分析缓存后 cold analyze）与 hub-edit（`classes/semver.js` dirty set 43 文件）；
- `yargs` cold（23 文件）与 hub-edit（`build/lib/utils/is-promise.js` dirty set 8 文件）。
- 采样绝对耗时含 profiler overhead，不用于和历史 wall-clock 报告比较；下表只使用相对占比、阶段内部 child 占比与共同调用路径。
- 本轮只做 profile 与代码路径审计，未修改生产代码。

### 8.1 热点占比

| 场景 | profile 总耗时 | `evalAbsModuleGraph` | `evalDep` 内的 `tryRunTranspiled` | `loadModuleDepsFingerprint` | `readFileSync` / `hashSource` / `extractAllLoadSpecs` |
|---|---:|---:|---:|---:|---:|
| semver cold | 12.33s | 1.458s（11.8%） | 1.206s（占 evalDep 83.6%） | 0.200s（1.6%） | 0.013s / 0.009s / 0.060s |
| semver hub（43 dirty） | 9.12s | 1.033s（11.3%） | 见 `evalAbsModuleGraph` | 未进前列 | 0.010s / 0.004s / 0.005s |
| yargs cold | 14.88s | 2.133s（14.3%） | 见 `evalAbsModuleGraph` | 0.151s（1.0%） | 0.019s / 0.019s / 0.131s |
| yargs hub（8 dirty） | 12.07s | 0.962s（8.0%） | 见 `evalAbsModuleGraph` | 0.015s（0.1%） | 0.002s / 0.012s / 0.001s |

`analyzeFileUncachedInner` 的直接子调用占比（相对该函数自身样本）：

| 场景 | `analyzeFileUncachedInner` 占全阶段 | 主要子项 |
|---|---:|---|
| semver cold | 81.2% | `flushFnReturnTrials` 41.4%、`evaluateEntryCase` 38.1%、`assembleModuleGraph` 11.2%、`collectAbsBindingsFromGraph` 6.7% |
| semver hub | 75.0% | `flushFnReturnTrials` 43.4%、`evaluateEntryCase` 38.0%、`assembleModuleGraph` 9.5%、`collectAbsBindingsFromGraph` 8.4% |
| yargs cold | 82.7% | `evaluateEntryCase` 77.5%、`assembleModuleGraph` 15.0%、`collectAbsBindingsFromGraph` 5.5% |
| yargs hub | 75.9% | `evaluateEntryCase` 86.2%、`assembleModuleGraph` 6.4%、`collectAbsBindingsFromGraph` 6.3% |

核心热点还包含（全阶段占比）：
- yargs cold：`transpileModule` 59.1%、`transpileClass` / `classSpecOf` 51.8%、`scope-collect.ts` 17.5%、`generalizeFromAst` 11.2%；
- yargs hub：`transpileModule` 52.8%、`transpileClass` 49.3%、`scope-collect.ts` 25.4%（其中 self 2.67s）、`live-imports.ts` 13.8%、`evaluateEntryCase` 65.4%；
- semver cold/hub：入口 case/trial 与 core `$fork`/`$call`/`tryRunEval` 链主导（`$call` 53.5%、`$fork` 63.0% 等为包含式 union，仅说明主链）。

### 8.2 图事实共享的收益上限与风险

1. **磁盘事实复用上限低**：`depGraphFiles`/`depGraphSpecs` 能省的是 resolve/stat/内容读取/hash/`extractAllLoadSpecs` 这些叶子成本；四场景中 `loadModuleDepsFingerprint` 仅 0.1–1.6%，`readFileSync` + `hashSource` + `extractAllLoadSpecs` 合计更小（约 0.1–0.8%）。`evalAbsModuleGraph` 本身 8–14%，但 semver cold 的 `evalDep` 内 83.6% 花在首次依赖模块的 `tryRunTranspiled`，不是装载事实。
2. **语义约束限制直接共享**：`absModuleCache` 的子树内容指纹复核用内容 hash 捕获「同 size + 同 mtime」编辑与 loader 覆写；`depGraphFiles` 只按 stat 复核且仅对磁盘等价 loader 有效。把图事实直接喂给 `depHash`/`depFingerprintCurrent` 会削弱 DESIGN-002 的 fail-closed 语义；安全做法只能是在 graph 节点额外存内容 hash 并在命中时重验，届时收益进一步缩小。
3. **跨入口摘要与现有层重叠**：`absModuleCache` 已缓存依赖模块的导出表/issues，Phase 2 的 `ModuleExportSummary` 主要能替代/增强这一层，而 yargs/semver cold 的主要成本是每个依赖首次 transpile/eval 和入口 case 求值，不是跨入口重复解析。未证明存在可观的二次命中收益。
4. **更小的就近机会**：`analyzeFileUncachedInner` 每次在 `assembleModuleGraph` 之后仍调用 `collectAbsBindingsFromGraph`，后者直接走原始 `evalAbsModuleGraph` + `tryRunTranspiled` 再跑一次根模块；四场景占全阶段约 4.6–8.4%。这是本次证据中比 Phase 2 跨入口摘要更明确、范围更小的去重候选。

### 8.3 决定

**不进入正式 Phase 2。** Phase 2 保持设计备选，当前不实现 `ModuleExportSummary` / 图节点替换/扩展；理由：
- 现有 CPU profile 证明冷启动与 hub-edit 主导项在**入口 case/trial 求值、转译（尤其 class/scope-collect）与 core 运行时**，不是模块图/磁盘事实；
- 图事实共享的可节省叶子上限约 1–2%，且直接复用有 DESIGN-002 / loader 语义风险；
- `absModuleCache` 已覆盖跨入口依赖导出复用，新增摘要层在未证明二次命中前只会增加缓存/逐出/诊断重放复杂度。

下一步优先级：
1. 先做 `collectAbsBindingsFromGraph` 与 `assembleModuleGraph` 的**单次分析内根结果/绑定复用**（或至少让 `collectAbsBindingsFromGraph` 走 `evalGraphScope` 已有 composed/run），以小切片验证 4–8% 的潜在去重收益；
2. 再按热点投入 core evaluator/transpiler：`flushFnReturnTrials`、`evaluateEntryCase`、`transpileClass`/`classSpecOf`、`scope-collect`、`live-imports`（按 A/B 与 0 FP 验证）；
3. 只有出现明确证据表明跨入口 `absModuleCache` 命中/重验成为瓶颈时，才重新开启 Phase 2 的摘要层设计。

### 8.4 已实施：单次分析内根 run 绑定复用（2026-12-19）

动机来自 §8.2 第 4 点：`assembleModuleGraph` 的 `tryRunEval` 已完成根模块求值，随后
`analyzeFileUncachedInner` 又调用 `collectAbsBindingsFromGraph` 重新走
`evalAbsModuleGraph` + `tryRunTranspiled`，同一次分析内重复 transpile/求值根模块。

实现（不改变 `collectAbsBindingsFromGraph` 公共签名与独立调用语义）：

- `packages/service/src/abs-modules-graph.ts`：抽出 `fillAbsBindingsFromRun` 与内部
  `collectAbsBindingsFromEvalRun`（后者不在 `@nudojs/service` 公共面转出），把一次已完成的
  根 `run` 直接投影为顶层绑定（`bindingsOf`、导出桥、TS 纯类型剪枝、import 本地名），
  fail-closed 口径与旧函数一致。
- `packages/service/src/analyzer-orchestrate-uncached-modules.ts`：`assembleModuleGraph`
  返回已经求得的 `evalRun`（`tryRunEval` 的原始 run/exports 与 modules）。
- `packages/service/src/analyzer-orchestrate-uncached.ts`：`evalHosted` 路径优先用共享
  `evalRun` 投影绑定；无 `evalRun` 时回落到原 `collectAbsBindingsFromGraph`。同时让绑定投影
  使用实际分析的 composed 模块（含 env / mock-module 组装）而非第二套 raw graph。

验证与测量（2026-12-19）：

- 针对测试：`abs-modules-graph` / `service-mock-directive` / `eval-module-diags` /
  `module-bridge-strict` / `service-core-misc` 5 files / 115 tests passed；
  `analyzer` / `eval-hosted-skip` / `service-entry-fallback-class-method-and-rest` /
  LSP `abs-bindings` 4 files / 29 tests passed。
- 约算去重收益（同一进程，先跑 analyzeFile 使依赖缓存预热，再单独测旧候选
  `collectAbsBindingsFromGraph` 的额外成本）：
  - semver 20 文件：analyze 7.22s，旧候选重复投影 ~189ms（若保留旧路径约 2.6% 额外成本）；
  - yargs 23 文件：analyze 12.19s，旧候选重复投影 ~619ms（约 4.8% 额外成本）。
  这验证了 §8.2 预期的单次分析内重复求值成本量级；实际收益随文件/依赖图命中情况变化。
- CPU profile（`semver` 20 / `yargs` 23，500µs）：分析路径中不再出现
  `collectAbsBindingsFromGraph` 的二次 `evalAbsModuleGraph`/`tryRunTranspiled`；共享投影
  落在 `fillAbsBindingsFromRun`，自测成本远小于旧重复根求值。
- `NODE_OPTIONS=--max-old-space-size=8192 pnpm exec vitest run --changed --maxWorkers=4`：
  **247 related files / 2670 tests passed**（0 failed；本次改动命中 3 个源文件相关的 247 个测试文件）。
- `pnpm run lint`、`lint:tests`、`lint:hygiene`、`stats:unsupported:check`、`verify:links`、
  `git diff --check` 全通过（默认基线仍 3 warnings / 9 events / 0 fallback）。

剩余工作回到 §8.3 第 2 步：按 CPU profile 优化 core evaluator/transpiler 热点；
Phase 2 跨入口摘要继续保持暂缓。

### 8.5 已实施：§8.3 第 2 步 core 热点优化（2026-12-19）

基于 `node:inspector` 500µs 采样 + esbuild source-map 行级映射（semver 20 文件 /
yargs 23 文件冷分析），按收益/风险从高到低落地：

| 改动 | 位置 | 解决的问题（改前 profile 自占比） |
|---|---|---:|
| 四路退出栈共享单一 AsyncLocalStorage frame，`ExitAls.run` 保留逐域覆盖语义 | `state/exit-stacks.ts` | `runWithLoopExits` 每函数 4 次 `.run` 建 4 层 `AsyncContextFrame`（semver 8.9%） |
| `NudoReturn` / `NudoLoopSignal` 改为普通类 + 原型链接 `Error.prototype`（`instanceof Error`/`name`/`message` 保持；接口合并保留 TS 类型面） | `state/exit-stacks.ts`、`state/runtime-state.ts` | `new Error` 子类捕获栈（semver `NudoReturn` 3.6–5.3%、`NudoLoopSignal` ~1%） |
| heap birth 由 `WeakMap` 改为不可枚举 symbol 属性 + 测试 reset epoch；spread 副本不带 birth（与 WeakMap 同口径） | `state/heap-birth.ts` | `WeakMap.set`（semver 8.9–11.4%） |
| `makeSum` 改专用 `flattenSumPair`：双成员免 Set/deduped 数组；`absKey`/`absKeyWithConf`/`identitySuffix` 叶子 shape 快路径免 `seen` Set | `objects.ts`、`key/abs-key.ts` | sum 去重/键计算链（semver `flattenSum` 3.2%、`absKey` 2.9%、`identitySuffix` 2.2%） |
| 类体私有名预检（源切片无 `#` 或子树无本类 `PrivateName` 时免深拷贝）；`carryTsSidecars` 用写方登记的 WeakSet 快判（JS 节点零循环） | `exec/transpile/class-emit.ts`、`contract/ts-sidecar-keys.ts`、`strip-types.ts` | yargs class 转译 `scopePrivateNames` + `carryTsSidecars`（11.9% → 消失出前列） |
| `$callNamed` 实参 origin 批量打标（一次取作用域 WeakMap）；`callBudgetKey` 去 `args.map`；`shapeBrief` sum 去 map/join | `exec/member-diag.ts`、`exec/calls.ts`、`call-budget.ts`、`objects.ts` | 逐参 ALS/WeakMap 热点与临时数组 GC（semver ~4.5%） |

保险与测试：
- 新增/补充回归：heap birth 不可枚举/spread 不复制/reset epoch；`NudoReturn`/`NudoLoopSignal`
  `instanceof Error` 与 name/message 保持；既有 private-name、class expr、strip-types、
  sidecar、call-budget、abs-key、transpile 套件全部通过。
- 初次尝试把 scope-collect/param-face/eval-injection 的 `Object.keys`/`Object.entries`
  换成 `for...in` 在 yargs/semver 无稳定收益（且 AST 原型非 Object.prototype），已回退，
  不保留该改写。

本轮 profile 前后对比（同一 source-mapped bundle 采样；单次运行含采样噪声，作方向参考）：

| 语料 | 优化前采样 | 优化后采样 | 变化 |
|---|---:|---:|---:|
| semver 20（冷 analyze） | 6.94s / 13,431 samples | 5.08s / 9,660 samples | 约 −27% |
| yargs 23（冷 analyze） | 10.83s / 20,812 samples（已含前期数项） | 8.82s / 16,608 samples | 约 −19% |

（对应未做优化的原始 HEAD 可能略高于首列；本轮之后可再以同一 bundle profile 基线复测。）

验证：`NODE_OPTIONS=--max-old-space-size=8192 pnpm exec vitest run --changed --maxWorkers=4`
→ 973 files / 13,455 tests passed（1 expected fail / 4 todo）；lint、lint:tests、hygiene、
unsupported 基线、verify:links、face:matrix、host:parity、git diff --check 全通过。

### 8.6 已实施：按 profile 深化 core/转译热点（第二轮，2026-12-19）

同一 500µs inspector + source-map 采样下，对 semver 20 / yargs 23 冷分析做第二轮热点收敛；
所有改动保持默认产物与 fail-closed 语义不变（无新公开 API，flag 仍默认关）。

| 改动 | 位置 | 解决的问题（profile 自占比） |
|---|---|---:|
| 退出栈由 AsyncLocalStorage 改同步作用域帧（四域共享，`ExitAls.run` 仅覆盖本域）；求值全同步、微任务同步排干、生成器每步显式 `loopExitsAls.run`，与 ALS 等价 | `state/exit-stacks.ts` | `runWithLoopExits` 边界 `AsyncContextFrame`（semver 约 4.2% `AsyncContextFrame`+`getStore`） |
| promise executor 活跃计数全局门闩（0 时跳过 `promiseExecStateSlot.get`）；yield 收集器计数 + `push/popYieldCollector`，`$fork` 无收集器时跳过 `withIsolatedYields` 闭包/结果对象；交错作用域仍各用各的 scoped slot | `builtins/promise.ts`、`exec/runtime/control.ts`、`exec/runtime/async.ts` | `$fork`/`runForkArm`/`withIsolatedYields` 的 slot.get 与闭包分配（yargs `$fork` 约 4.4%） |
| fork 预算四槽（limit/count/obs/noted）合并成单 scoped state 对象，`bumpEvalForkBudget` 一次 `getStore` 原地更新 | `call-budget.ts` | 每次 `$fork` 的 4 次 slot.get/多次 slot.set |
| heap arm / iter arm 的 `touched` Map 惰性化；untouched arm 不分配 Map，仍保留 arm 槽位参与多臂 join | `exec/runtime/heap-transaction.ts`、`state/iter-transaction.ts` | 每 fork 每臂 2 个空 Map 分配与 end 拷贝（`$fork`/GC） |
| heap birth：叶子 shape 预检移到 shared/symbol 读之前；`markHeapShared` 改不可枚举 symbol + 不可扩展对象 WeakSet fallback（常态零 WeakSet 查询） | `state/heap-birth.ts` | `noteHeapBorn` 5.1%（semver） |
| sum 去重：叶子 Abs 结构化快判（免键字符串构造）；`sumDedupeKey` 复用单个环检测 Set；`absShapeKey` 不再默认新建 Set；`flattenSumPair` 双普通成员免 out 数组 | `objects.ts` | `flattenSumPair`/`absKey`/`sumDedupeKey` 链（semver 约 5%） |
| `tagAbsOrigins` 改存 `[line,column]` 元组（诊断读取时再转对象）、零参调用不取 slot；`callLocStack` 也存元组，`$callNamed` 直接传 tuple；`throwMark` 只在 pure memo/summary 路径计算；`evalEnterCallBudget` 直接返回预算实例省结果对象与退出时再次 `getStore` | `exec/member-diag.ts`、`exec/calls.ts`、`exec/class/construct.ts` | `tagAbsOrigins` 2.1%、`$callNamed` 对象/ALS 开销（semver） |
| `computeTranspileMeta` 按解析 File 身份缓存与 runtimeImport 无关的基表（每次克隆数组防污染）；`shadowedIntrinsicsOf` 按节点缓存目标内建名；`completeElseChains`/`flattenEarlyReturnBlocks` 无变更时返回原数组身份（让 var-hoist/function-decls/mutated-bindings 缓存跨调用命中）；类私有名预检缓存按类体 | `exec/transpile/meta.ts`、`helper/scope-collect.ts`、`stmt/predicates-control.ts`、`stmt/fn-body.ts`、`class-emit.ts` | yargs 转译重复 AST walk（`transpileFnBodyStmtsInner`、`collectMutatedBindingsAndProps`、`meta visit2`） |
| `eval-injection` 无 `@nudo:` 源码跳过整棵 AST 扫描（`collectInto`/`resolveEvalInjection`）；`objectMethodHostAbsOf` 按 fileAst 建方法名→宿主对象索引（一次遍历替代每个方法名重扫整 AST）；`collectDynamicCallSites` 将 declared/armFns/armClasses 三次子树扫描合并为一次 | `service/eval-injection.ts`、`generalize/receiver.ts`、`helper/scope-collect.ts` | yargs `visitNode` 2.9%、`receiver.ts` 2.2%、`collectDynamicCallSites` 链 1.9%+ |

同条件 bundle A/B（当前仓库改动前 bundle vs 本轮后 bundle，各跑两次；冷 analyze，500µs 采样）：

| 语料 | 改动前 | 本轮后 | 变化 |
|---|---:|---:|---:|
| semver 20 文件 | 5090 / 5046 ms（9700 / 9618 samples） | 4353 / 4293 ms（8338 / 8241 samples） | **约 −15%** |
| yargs 23 文件 | 8830 / 9045 ms（16700 / 17041 samples） | 6846 / 6875 ms（13794 / 13766 samples） | **约 −23%** |

验证（2026-12-19）：`NODE_OPTIONS=--max-old-space-size=8192 pnpm exec vitest run --changed --maxWorkers=4`
→ **968 files / 13,315 tests passed**（1 expected fail / 4 todo）；`pnpm run lint`、`lint:tests`、
`lint:hygiene`、`stats:unsupported:check`、`verify:links`、`face:matrix`、`host:parity`、
`git diff --check` 全通过；`fuzz:diff --seed 20261219 --cases 100` 0 mismatch / 0 false-throw /
0 missed-throw / 0 fallback。

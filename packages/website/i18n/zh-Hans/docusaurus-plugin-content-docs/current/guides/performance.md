---
slug: /guides/performance
description: Nudo 分析性能 —— 预算（fork / 调用 / 调用点）、截断诊断与修复、.nudo/cache 磁盘缓存，以及 CI 该（不该）restore 什么。
---

# 性能：预算与分析缓存

两个常被混淆的独立杠杆：

- **预算**管**精度**。Nudo 分析的是（可能无限的）执行的有限近似。预算用尽时，受影响的结果拓宽（`#widened`），并有诊断码说明 —— 绝不静默。
- **磁盘缓存**（`.nudo/cache`）管一部分冷路径的**重复运行延迟**：契约读取、`contract --emit` 直写分支与 root 驱动派生分支结果、包契约导出图、`export` 投影（校验器格式与 nudo 权威 `.d.ts`），以及整文件 `check` / `test` / `health` 报告。**默认关闭**，且绝不加速 `export` 的 tsc 权威声明发射通道。

## 分析预算

求值器（transpile → `new Function`）在你的代码上执行真实的 Abs 代数。预算为这份工作量设界：

| 预算 | 默认 | 旋钮 | 触发时 |
|---|---|---|---|
| 调用总数（函数进入次数） | 20,000 | — | `nudo:recursion-truncated` |
| 调用深度 | 64 | — | `nudo:recursion-truncated` |
| 分支展开（`$fork` 总数） | 5,000 | `NUDO_MAX_FORKS` / `package.json#nudo.analysis.maxForks` | `nudo:fork-truncated` |
| 联合宽度（单个值的不同可能值个数） | 256 | — | `nudo:union-truncated` |
| 每函数合并的调用点数 | 3 | `package.json#nudo.analysis.callSiteBudget`（1–64） | 超限调用点符号折叠 → `#widened` |

只有 fork 预算可调（env `NUDO_MAX_FORKS` 优先于 `nudo.analysis.maxForks`；非法值回落默认）。调用总数、调用深度与联合宽度是硬上限 —— 请重构代码，而不是找旋钮。

### 何时触发截断 —— 该做什么

**`nudo:recursion-truncated`** —— 递归求值被截断；受影响结果拓宽。`reason` 字段（`check --json`）与文案区分**归因**：`cycle` 表示同**抽象实参**的调用已在求值栈上——调用环，**任何预算都解不开**（让实参逐层变化、收窄基例，或声明 `@nudo:contract`）；`depth` / `calls` 表示调用预算（深度 64 / 总进入 20,000）真的用尽——函数上的 `@nudo:budget depth=… / calls=…` 可抬。**`nudo:loop-truncated`** —— 循环退出条件越过迭代预算（抽象展开 8 / 具体 1024）仍具体真；循环状态拓宽。这是**循环**预算——`@nudo:budget calls/depth` 不适用；让上界依赖数据或用 `@nudo:case` / `@nudo:contract` 钉住。**`nudo:fork-truncated`** —— 分支展开预算用尽；受影响结果拓宽（**info**）。这些都出现在 `nudo check` / `nudo test` 输出里 —— 截断绝不静默降级结果。

三个杠杆，按值得尝试的顺序：

1. **加约束。** 契约（`*.nudo.js` / `@nudo:contract`）与调用点证据让集合早收窄 —— 更小的 Abs、更少的重求值、更少的 fork。这也是唯一能同时**提升**精度的修法。
2. **拆函数 / 拍平分支。** 深调用链烧调用深度；长 `if`/`else` 链与分支内循环让 `$fork` 计数组合式膨胀。抽取 helper、提前 return、拆分关注点。
3. **调旋钮与 env。** 调高 fork 预算（`NUDO_MAX_FORKS=20000` 或 `package.json#nudo.analysis.maxForks`）；用 `@nudo:env` / mock 建模你触碰的 API，让分析留在已建模的精确路径上，而不是对 opaque 值反复 fork。

预算的存在是为了让分析在对抗性代码上可终止。如果你经常调 `maxForks`，真正的故事通常在代码（或缺的契约）上。

## `.nudo/cache` 项目磁盘缓存

默认关闭。通过 `package.json` 打开：

```json
{
  "nudo": {
    "cache": true
  }
}
```

`nudo.cache` 接受：

| 取值 | 含义 |
|---|---|
| `true` | 缓存在 `<projectRoot>/.nudo/cache` |
| `"some/dir"` | 自定义目录，相对项目根解析 |
| `{ "dir": …, "sign": true }` | 对象形态 —— 自定义根与条目签名（见下）组合 |
| `false` / 省略 | 关闭（默认） |

env 覆盖（配置未设时）：`NUDO_CACHE_DIR` —— 绝对路径，或 `off` / `0` 关闭。

落到磁盘的内容（缓存根下按命名空间分子目录）：

| 命名空间 | 内容 | 服务的面 |
|---|---|---|
| `contract` | 整文件 effectiveContract 表（导出 → 契约 JSON，或 implicit 负缓存） | `nudo contract` 打印 / 契约读取冷启动 |
| `package-contract` | 成功加载的包契约导出图（`PackageContractGraph`）+ 闭包内容哈希 | `export --format dts <file.nudo.js>`、`contract --health` 与依赖包契约解析冷启动（命中前逐文件重哈希闭包；只存成功加载；`trusted` 模式与预算进入键） |
| `check` | 整文件 `CheckJson` 报告 | 未变更文件在 `nudo check` 冷路径 —— 带 `--from` 时绝不读写（现场注入的证据不可作为整报告复用） |
| `test` | `CaseJson` + 断言报告数据 + env 加载失败记录（无 Abs / `AnalysisResult`） | `nudo test` 冷路径 —— 带 `--from` / `--freeze` / `--abs` 时不读写；`--both-paths` / `--only` 选择进入键 |
| `health` | `HealthReport` 事实（不含 `file`；命中时实时重算 `configShape`） | `nudo health` 冷路径 —— 带 `--from` 时不读写 |
| `export` | 投影结果：`guard` / `schema` / `standard` 的代码 + 声明 + 诊断 + 条目、nudo 权威 `.d.ts` 的 chunks + 有效性裁决 + 闸门状态，以及 `*.nudo.js` dts 投影（无 Abs / AST / `AnalysisResult`） | `nudo export` 冷路径（所有投影格式、nudo 权威 `.d.ts` 与包契约 dts 输入）；tsc 权威声明通道永不缓存；`--out` / `--json` 只是重放形态（命中轮补执行 `--out` 写盘并按当前 cwd 重算展示路径） |
| `contract-emit` | `emitContract` 直写分支结果（`written` / `skipped` / `issues` / `finalContent` / `diff`；无 Abs / `AnalysisResult`） | `contract --emit` / `emitContract` 冷路径 —— 带 `--from`、缓冲源或自定义 loader 时不读写；非 dryRun 命中仍补执行原子写盘 |
| `derive` | `deriveFromRoot` 派生行（`roots` / `dsl` / `prelude` / `imports` / 约束投影；无 Abs / AST / `AnalysisResult`；落盘前剥离约束链式方法） | `contract --emit` root 驱动派生分支 / `emitDerivedFromRoot` 冷路径 —— 仅默认 loader；含函数闭包（如 `lazy`）或 `graphError` 不入盘；损坏 / 结构非法 fail-open |

**键是内容寻址的**：对源码 + 侧车 + 依赖内容 + 配置维度（如 `contract.autoBind`）取 sha256，并带分析 ABI 前缀（`nudo-check-cache-v…+<version>`，其中含 TypeScript 版本 —— 不是 `package.json#version`）。升级 `@nudojs/*` → 前缀变 → 整层干净 miss。改源码、侧车或任一依赖 → 键变 → 自然 miss。

**fail-open 语义。** 损坏的 JSON、ABI 不符、读不了的条目、被删的目录 —— 每种失败都是一次缓存 miss。分析重算；不抛任何东西；可观察行为完全一致。你随时可以 `rm -rf .nudo/cache`。被截断或 opaque 证据触及的条目绝不写入。

### 为什么默认关闭

一份结构合法的**伪造** `CheckJson` 能制造假阴性 —— 被投毒的缓存可能藏掉真实违例。因此：只在可信机器 / CI 上开启；`.nudo/cache` **必须 gitignore**；不可信 runner 上保持 `nudo.cache` 未设/`false`，或设 `NUDO_CACHE_DIR=off`。

### 条目签名（`nudo.cache.sign: true` + `NUDO_CACHE_KEY`）

给**仍想用缓存的不可信 runner**：打开逐条 HMAC-SHA256 签名。

```jsonc
// package.json —— 打开；秘密经 env 提供（CI secret，绝不入库）
{ "nudo": { "cache": { "sign": true } } }
```

```yaml
# CI：打码 secret → env；check / test / contract / health / export 都读它
- run: pnpm exec nudo check src/
  env:
    NUDO_CACHE_KEY: ${{ secrets.NUDO_CACHE_KEY }}
```

- 每条条目带内容签名；验签失败（值被篡改、签名被剥、密钥不对）= **miss** —— 重算，绝不采信。伪造的「绿」过不了签名，进不了门禁。
- 签名与未签名条目**键空间分离**：轮换密钥（或开关签名）= 同路径干净的全量 miss —— 不脏命中、无孤儿要清理。
- 配置 fail-closed：`sign: true` 却没有 `NUDO_CACHE_KEY`、或 `sign` 值不是布尔，`check` / `test` / `contract` / `health` / `export` 的缓存使用形态 **拒绝运行**（exit 1；`--json` 面走既有信封）。安全旋钮绝不静默退回无签名。`contract` 的其余缓存使用模式（`--api-docs` / `--api-hash` / `--api-diff` / `--health` / `--registry`）按同一预检处理，失败时不写 `--out`；包契约图加载遇签名配置错误同样 fail-closed（不再静默丢弃缓存）；`check --isolated` 子进程禁用全部缓存，因此不要求签名密钥。
- 密钥卫生：只放 env 或打码 CI secret —— 永不进仓库、绝不放进缓存目录本身。

### 依赖层（默认开启）

另一个跨项目缓存在 `~/.cache/nudo/deps`（覆盖：`NUDO_DEPS_CACHE_DIR`；`off` / `0` 关闭），存 `@types` harvest 的**签名投影** —— 纯 JSON，绝不是 Abs 本体。默认开启、fail-open、跨项目共享 —— 重复分析的最大收益在这里。键内容寻址（ABI + 包名/版本 + `maxFiles` + `.d.ts` 闭包哈希，文件按相对包根的路径标注），同一版本的同一个包在任何检出、worktree 或项目里都命中。目录体积由 `NUDO_DEPS_CACHE_MAX_MB` 封顶（默认 256 MiB）：每次写盘后从最旧的条目开始淘汰，直到回到上限内。

## 缓存不加速什么

诚实边界：

- **服务的面**：`contract` 打印 / 契约读取冷启动；`contract --emit` 直写分支与 root 驱动派生分支结果；包契约导出图加载；`export` 投影（所有校验器格式与 nudo 权威 `.d.ts`，含以 TypeScript/tsconfig/ambient 环境为键的有效性闸门裁决；命中轮重放 `--out` 写盘）；opt-in 的 `check` / `test` / `health` 冷路径（未变更文件）；harvest 依赖层。
- **不服务的面**：`export` 的 tsc 权威 `.d.ts` 通道；`test --freeze` / `test --abs`；任何 `--from` 现场证据形态；缓冲源或自定义 loader 的 emit/派生调用。
- **绝不落盘**：Abs 本体、AST、`PolyFn`、`AnalysisResult`，以及被截断 / opaque / mock 改道的分析结果；`test` / `health` / `export` 只存可 JSON 化的报告 / 投影事实。
- `--from`（现场调用点证据）完全跳过整报告缓存读写（`check`、`test`、`health`）。
- `nudo check --isolated` 在隔离子进程中关闭全部项目/依赖磁盘缓存（`NUDO_ISOLATED_CHILD=1`）；绝不读写共享缓存条目。

缓存让未变更文件的重复 check 在代数面上更便宜。它不是「让 Nudo 变快」的通用开关 —— 先看预算和契约。

## CI：缓存目录要不要 restore？

- **默认配置：什么都不用 restore。** 项目缓存关闭；`nudo check` 每次诚实重算。
- **可信 CI runner 上的推荐配置：打开项目缓存并在多次运行之间 restore `.nudo/cache`。** 键内容寻址（源码 + 侧车 + 依赖内容 + 配置维度的 sha256，带 ABI 前缀），restore 出来的层**不可能**给出陈旧或错误的结果 —— 最坏情况是干净 miss、诚实重算。始终 gitignore 该目录；绝不入库。契约文件（`*.nudo.js`）进 git；缓存不进。完整配方见下。
- **不可信 runner：** 要么保持关闭 —— `nudo.cache: false`（或不设）且 `NUDO_CACHE_DIR=off` —— 要么打开条目签名（见上「条目签名」一节：`cache.sign: true` + 打码 CI secret 的 `NUDO_CACHE_KEY`），被篡改的缓存会诚实地 miss，而不是毒害门禁。
- **依赖层**（`~/.cache/nudo/deps`）才是 CI 值得弄的那层：默认开启、跨项目、纯签名投影。把 `NUDO_DEPS_CACHE_DIR` 指到 restore 出来的目录即可跨 job 复用 harvest 成果；陈旧或损坏的副本只会 miss。

### 可信 runner 配方（GitHub Actions）

在 `package.json` 里打开项目缓存（配置入库 —— 缓存目录绝不入库），并把目录加进 gitignore：

```jsonc
// package.json
{ "nudo": { "cache": true } }   // → <projectRoot>/.nudo/cache
```

```bash
# .gitignore
.nudo/cache/
```

然后在门禁前 restore、门禁后 save：

```yaml
# .github/workflows/nudo.yml —— 可信 runner
jobs:
  nudo-check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
      - run: pnpm install
      # 先 restore。miss（首次运行、冷层）只是诚实重算。
      - uses: actions/cache/restore@v4
        with:
          path: .nudo/cache
          # 桶键 = lockfile + 受跟踪源码。它不必精确：nudo 的逐文件键
          # （源码 + 侧车 + 依赖 + 配置的 sha256，带 ABI 前缀）负责真正
          # 的失效判定；经 restore-keys 恢复的旧桶只会逐文件 miss。
          key: nudo-check-${{ runner.os }}-${{ hashFiles('pnpm-lock.yaml') }}-${{ hashFiles('src/**') }}
          restore-keys: |
            nudo-check-${{ runner.os }}-${{ hashFiles('pnpm-lock.yaml') }}-
            nudo-check-${{ runner.os }}-
      - run: pnpm exec nudo check src/
      # 保存本次运行产出的层。check exit 1 时自动跳过；想让红的运行也
      # 回填就加 `if: always()` —— 条目是内容键寻址的整文件报告，不是裁决。
      - uses: actions/cache/save@v4
        with:
          path: .nudo/cache
          key: nudo-check-${{ runner.os }}-${{ hashFiles('pnpm-lock.yaml') }}-${{ hashFiles('src/**') }}
```

把 `src/**`（与 lockfile 文件名）换成你实际 check 的布局。用单个 `actions/cache@v4` 步骤也可以 —— `restore`/`save` 拆开只是把保存变成显式、可加条件的步骤。同一份 restore 出来的层也服务 opt-in 的 `nudo test` / `nudo health` 报告缓存、`contract --emit` 直写分支与 root 驱动派生分支结果，以及 `export` 投影结果（`test` / `health` / `contract-emit` / `derive` / `export` 命名空间）。不可信 runner 上**不要**照抄这份配方：结构合法的伪造缓存条目能制造假阴性或改写发射内容 —— 在那里保持缓存关闭（`nudo.cache: false` / `NUDO_CACHE_DIR=off`），或加条目签名（见上「条目签名」一节）。

## 会话缓存上限（进程内 LRU）

与上面的磁盘缓存是两个不同的杠杆：每个 Nudo 进程内部都维护内存 LRU 缓存，服务热路径重分析 —— 整文件分析结果、逐函数分析、求值器 run。它们的**条目数**通过 `package.json#nudo.sessionCache` 封顶。这只是内存与 warm 命中之间的取舍，绝不是精度旋钮 —— 逐出只是诚实重算，结果与诊断完全不变。

| 键（`nudo.sessionCache.*`） | 环境变量 | 封什么 | 默认 |
|---|---|---|---|
| `maxFiles` | `NUDO_CACHE_MAX_FILES` | 整文件分析结果 LRU 条目 | `64` |
| `maxFns` | `NUDO_CACHE_MAX_FNS` | 逐函数分析 LRU 条目 | `1024` |
| `maxEvalRuns` | `NUDO_CACHE_MAX_EVALRUNS` | 求值器 run LRU 条目 | `32` |

- 优先级：环境变量 > `package.json#nudo.sessionCache` > 默认。`0` / `off` 关闭该层；数值钳制到 `65,536`。
- 多项目共用一个 IDE/LSP 进程时调低；大单仓可调高换 warm 命中。
- 与持久化磁盘缓存（上面的 `nudo.cache` / `NUDO_CACHE_DIR`）正交：会话上限随进程消失，绝不落盘。

### 多文件扫描的内存预算

上面的上限封的是**条目数**，不是字节，而条目大小相差三个量级：一个包的依赖图，光解析层（AST）与收割层（`.d.ts` → 类型）就各驻留几百 MB。因此扫描大仓库时，见过的每个包都会留下这样一张图，一路涨到 V8 堆上限把进程 abort（`exit 134`，一份报告都出不来）。

`nudo` CLI 接了一条**内存预算**（V8 堆上限的四分之一，随 `--max-old-space-size` 等比缩放）。每个文件分析之前检查堆占用；看起来超了预算时先强制一次垃圾回收，按**活跃堆**判定 —— 仅仅是因为垃圾没回收不会触发释放。活跃堆达到预算时只释放上一个文件没用到的东西：解析层 + 收割层、此前分析过的文件的整文件 memo、以及上一轮分析没碰到的依赖模块条目。同目录的文件共享依赖图，下一个文件照常走缓存；只有还没求值过的模块需要重新解析。如果下一次检查时活跃堆仍超预算，就清空整个会话缓存，让下一个文件从最小的底座开始。CLI 还会在每个文件处让出一次事件循环：V8 要等微任务队列清空才释放 `WeakRef` 的保活目标，而只靠 `await` 衔接的批处理循环永远不清空它 —— 引擎用弱引用持有的模块上下文与类型图于是整个扫描期间都活着，任何缓存释放都碰不到（实测：全清缓存后仍驻留 1.3 GB，让出后是 0.3 GB）。结论与诊断完全一致 —— 这只是内存与速度的取舍。预算不管单个文件自身分析中途的瞬时峰值。

`NUDO_MEMORY_BUDGET_MB` 覆盖预算（`512` = 512 MiB；`0` / `off` 关闭预算；其它取值回落默认）。每次释放向 stderr 打一行（`nudo: memory budget reached …`）；stdout（含 `--json`）不受影响。

## 缓存基准（冷 / 热 / CI / 内存）

`benchmark/cache` 提供一条可复现的 CLI 基准：

```bash
pnpm build                      # 基准默认跑 packages/nudojs/dist/index.js
pnpm run benchmark:cache        # 32 个生成模块，3 次 warm 采样
pnpm run benchmark:cache -- --quick
pnpm run benchmark:cache -- --source   # 开发模式：tsx loader（含约 0.7s 启动开销）
```

它用全新 CLI 进程依次跑 `check`、`test`、`contract --coverage`、`contract --emit --all --dry-run`、`export --format dts`（包契约图与 JS 源）与 `export --format guard`，分四相采样：**无缓存**基线、**冷缓存**（空 `.nudo-cache`）、**热缓存**（保留缓存 = CI restore）、**CI 单文件编辑**（改一个源码/契约文件）。每相记录墙钟毫秒与子进程 **max RSS**（经 Node `--import` exit hook），报告附缓存条目数、体积与命名空间，输出到 `docs/reports/cache-perf-baseline.{md,json}`（本地生成、gitignored）。哪些被加速、哪些不被加速（例如 `contract --coverage` 仍会逐文件分析，warm 近乎持平是预期）见 `benchmark/cache/README.md`。

## Nudo 与 TypeScript 对比（DX 基线）

一条可复现的门禁对比基准位于 `benchmark/dx-compare`：

```bash
pnpm build
pnpm run benchmark:dx           # 3 samples per phase
pnpm run benchmark:dx -- --quick --json
```

它把同一个 7 模块应用生成两份，并各自带一个预构建的 `node_modules/dx-shared` 依赖：Nudo 侧提供 `dist/index.js` 与 manifest 声明的 `.nudo.js` 契约（`exports.nudo`），TypeScript 侧提供同一份 JS 与 `.d.ts`，由 `tsc` 解析 `types`/`exports.types`。应用模块一侧是 JS + `*.nudo.js` 契约，另一侧是 strict TS。然后用全新 CLI 进程冷/热运行 Nudo `check --json` 与 `tsc --noEmit --incremental`，记录墙钟、子进程峰值 RSS 与诊断计数到 `benchmark/dx-compare/out/dx-compare.{json,md}`（gitignored）。用 `--modules <n>` 可生成单个更大夹具，或用 `--scales 7,100,500,2000` 写出合并的规模套件报告（`dx-compare-scales.{json,md}`），用来区分固定启动成本与每模块分析成本。这是合成生成夹具与可复现基线，不是通用性能或准确率结论；见 `benchmark/dx-compare/README.md`。

在配置简单的项目上，当 `nudo check --json`（或全部干净命中的 `--quiet`）命中热缓存时，CLI 会从 locator 与报告合并缓存条目中校验记录的依赖摘要并跳过加载完整分析引擎；支持显式默认值配置项与 `{ dir?, sign: false }` 缓存对象，`check --help` 从轻量命令规格渲染而不加载分析代码；当根 `manifest` 声明的 `.nudo.js` / `.nudo.mjs` 包契约的 `manifest` 与 `contract` 文件都记录在 `locator` 中时也支持该快路径。非简单配置、该子集之外的旗标、子路径导入以及依赖摘要变化的场景都会回落到完整 `check` 路径。依赖指纹会为未受信任的包契约消费方包含包契约文件（受信任执行模式仍走 fail-closed 的无缓存路径），因此未受信任的包契约项目也能复用 `disk cache`。`locator` 快路径与 `check` 缓存 `ABI` 一起版本化，且不用于签名缓存项目。

## 配置速查

| 想要 | 设置 |
|---|---|
| 调高分支预算 | `NUDO_MAX_FORKS=20000` 或 `package.json#nudo.analysis.maxForks` |
| 每函数合并更多调用点 | `package.json#nudo.analysis.callSiteBudget`（1–64，默认 3） |
| 打开项目磁盘缓存 | `package.json#nudo.cache: true`（→ `.nudo/cache`） |
| 自定义缓存目录 | `nudo.cache: ".nudo-cache"` 或 `NUDO_CACHE_DIR=/abs/path` |
| 关闭依赖缓存 | `NUDO_DEPS_CACHE_DIR=off` |
| 给依赖缓存体积封顶 | `NUDO_DEPS_CACHE_MAX_MB=256` |
| 封顶进程内会话缓存 | `package.json#nudo.sessionCache.*` / `NUDO_CACHE_MAX_FILES` · `NUDO_CACHE_MAX_FNS` · `NUDO_CACHE_MAX_EVALRUNS` |
| 给多文件扫描的内存封顶 | `NUDO_MEMORY_BUDGET_MB=2048`（缺省：V8 堆上限的四分之一；`0` = 关） |

完整配置表 —— 全部 `package.json#nudo` 键与 `NUDO_*` 变量 —— 见[配置参考](../reference/config.md)。

## 下一步

- [诊断](../reference/diagnostics.md) —— `nudo:recursion-truncated` / `nudo:fork-truncated`
- [边界与非目标](../concepts/limits.md)
- [nudo check](./check.md)
- [CLI 参考](../api/cli-reference.md)

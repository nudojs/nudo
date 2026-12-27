# nudo check 在 CI 中的用法

> 产品语义 / 诊断码 / 报告格式 / 金标含义：[`design/cli-semantics.md`](./design/cli-semantics.md) §5。
> 本文只写 **CI 接线**。

## 接线

```yaml
# GitHub Actions 片段（示意）
- run: pnpm install
- run: pnpm run lint
- run: pnpm run build
- run: pnpm run check src/          # 门禁：有 error → exit 1
# GITHUB_ACTIONS=true 时自动打 PR 行内注解（::error / ::warning）
```

| 命令 | 用途 | exit 1 |
|------|------|--------|
| `pnpm run check <path>` | Day 0/CI 门禁 + 打印 signatures | 任一 error 级诊断（L1 或未 ignore 的 L2） |
| `pnpm run test:cli <path>` | case 报告 + 声明断言 | 仅**声明** `@nudo:case` 断言失败 |
| `pnpm run nudo -- health` | drift / 分析错误 | drift 或 analysis error |
| `pnpm run verify:examples` | 示例命令 × 退出码矩阵 | 矩阵不匹配 |

CI 门禁**只认** `check`（及 `test` 的声明断言、`health` 的 drift）。

## PR 行内注解（好过裸 tsc 日志）

诊断会贴到 **Files changed** 对应行，而不是埋在 job log 里。

### GitHub Actions（推荐默认）

```yaml
jobs:
  nudo:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: pnpm install
      # 自动注解：GITHUB_ACTIONS=true 即开；也可显式 --gha
      - run: pnpm exec nudo check packages/*/src
      # 要 JSON 留档时：stdout=CheckJson，注解仍进日志（stderr）
      - run: pnpm exec nudo check packages/*/src --json > nudo-check.json
```

单文件/多文件都支持；`--json` 多文件是 `kind:"multi"` 信封。

### GitLab Code Quality

```yaml
script:
  - pnpm exec nudo check src --gitlab > gl-code-quality-report.json
artifacts:
  reports:
    codequality: gl-code-quality-report.json
```

### pre-commit / 本地

```bash
pnpm exec nudo check src          # 人类可读 + exit 1
# 不需要 GHA 注解时不要设 GITHUB_ACTIONS
```

| 旗标 | 作用 |
|------|------|
| `--gha` | 强制 GHA 注解（默认在 `GITHUB_ACTIONS=true` 自动开） |
| `--gitlab` | GitLab Code Quality 数组 |
| `--json` | CheckJson（机器契约）；与 `--gha` 同用时注解在 **stderr** |

## 消费方 monorepo 配方（不入库测试语料）

在**你自己的**仓库接门禁。本仓**不**提交完整测试 monorepo——集成夹具只保留
`docs/examples/mini-repo/`（小、钉退出码）。

```yaml
# 消费方仓库 .github/workflows/nudo.yml（示意）
jobs:
  nudo:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
      - run: pnpm install
      # L1：显式契约门禁（默认 L2 error，见下）
      # 目录/多文件 → CheckJsonMulti 信封（kind:"multi" + reports[]）
      - run: pnpm exec nudo check packages/*/src --json > nudo-check.json
      # 可选：把 signatures 贴进 PR comment / artifact
      - uses: actions/upload-artifact@v4
        with:
          name: nudo-check
          path: nudo-check.json
```

要点：

1. **只扫源码根**（`src/` / `lib/`），不要扫 `node_modules`、构建产物、benchmark 语料。
2. **L2 策略显式选**：默认入口 may-throw = error。渐进迁移可先
   `--ignore-throws TypeError` 或 `package.json#nudo.check.entryThrows: "off"`，
   等价于 Day0 只锁 L1 契约违例。
3. **成功也打印 signatures**——CI 日志里的 `any` 是无约束入口，不是 unknown。
4. **金标/zero-FP 叙述以 L2 off 为准**；你的 CI 若开 L2，期望要单独钉。
5. 大 monorepo：会话缓存可配 `NUDO_CACHE_MAX_FILES=32`（多项目）或 `512`（单大仓）。

本仓自检（开发 Nudo 时）：

```bash
pnpm run check docs/examples/mini-repo/user-service.js   # 集成夹具
pnpm run verify:examples                                  # 示例 × 退出码矩阵
npx tsx scripts/scan-real-packages.ts commander           # 真实包扫描报告
```

## 可信 runner 的磁盘缓存配方（可选提速）

零配置时无需 restore：项目缓存默认关，`nudo check` 每次诚实重算。**可信 CI runner 上的推荐配置**是打开项目缓存并在运行间 restore `.nudo/cache` —— 键内容寻址（源码 + 侧车 + 依赖 + 配置的 sha256，带分析 ABI 前缀），restore 出来的层不可能给出陈旧/错误命中，最坏是干净 miss 重算。事实面见 [`design/persistent-cache.md`](./design/persistent-cache.md)；用户向叙述见 website 性能指南（performance.md）。

```jsonc
// package.json —— 配置入库；缓存目录绝不入库（gitignore `.nudo/cache/`）
{ "nudo": { "cache": true } }
```

```yaml
# .github/workflows/nudo.yml —— 在 check 步骤前后各加一步（可信 runner）
jobs:
  nudo-check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
      - run: pnpm install
      # 先 restore：miss（首次运行、冷层）只是诚实重算
      - uses: actions/cache/restore@v4
        with:
          path: .nudo/cache
          # 桶键 = lockfile + 受跟踪源码 hash。不必精确：nudo 逐文件键
          # （源码+侧车+依赖+配置 sha256，ABI 前缀）负责真正失效；
          # restore-keys 恢复的旧桶只会逐文件 miss。
          key: nudo-check-${{ runner.os }}-${{ hashFiles('pnpm-lock.yaml') }}-${{ hashFiles('packages/*/src/**') }}
          restore-keys: |
            nudo-check-${{ runner.os }}-${{ hashFiles('pnpm-lock.yaml') }}-
            nudo-check-${{ runner.os }}-
      - run: pnpm exec nudo check packages/*/src
      # check exit 1 时自动跳过；要红的运行也回填加 `if: always()`
      # （条目是内容键寻址的整文件报告，不是裁决）
      - uses: actions/cache/save@v4
        with:
          path: .nudo/cache
          key: nudo-check-${{ runner.os }}-${{ hashFiles('pnpm-lock.yaml') }}-${{ hashFiles('packages/*/src/**') }}
```

key 建议：lockfile hash 钉依赖面、源码 `hashFiles` glob 钉源面 —— 两者只负责**选桶**，真正的失效由 nudo 自己的逐文件内容键完成，所以桶键不必精确。用单个 `actions/cache@v4` 步骤亦可；`restore`/`save` 拆分只是把保存显式化、可加条件。

边界：

- **不可信 runner 上照抄本配方不安全**：结构合法的伪造 `CheckJson` 可制造假阴性。保持 `nudo.cache` 关闭（或 `NUDO_CACHE_DIR=off`）；仍想要缓存就开条目签名（`nudo.cache.sign: true` + CI secret 的 `NUDO_CACHE_KEY`，篡改条目验签失败当 miss）。签名配置预检覆盖 `check` / `test` / `contract` / `health` / `export`，其中 `contract` 的面板/治理模式（`--api-docs`、`--api-hash`、`--api-diff`、`--health`、`--registry`）在缺 key 或非布尔 `sign` 时拒绝运行且不写 `--out`；`nudo check --isolated` 子进程禁用缓存并刻意不传 `NUDO_CACHE_KEY`，因此不要求签名 key。
- 开启 `nudo.cache` 后，重复运行的包契约加载（`export --format dts <file.nudo.js>`、依赖包契约解析、`contract --health`）复用 `package-contract` 命名空间中的导出图缓存：键绑定入口/包根身份、`trusted|restricted`、执行预算与入口内容哈希，命中前对闭包文件逐一重哈希；只缓存成功加载，失败/任何校验不符 fail-open 回原运行时，并继承 `nudo.cache.sign`。
- 同一个被 restore 的 `.nudo/cache` 在开启 `nudo.cache` 后也服务 opt-in 的 `nudo test`（`test` 命名空间：`CaseJson` + 断言报告 + env 失败记录；`--from` / `--freeze` / `--abs` 不读写，`--both-paths` / `--only` 选择进入键）、`nudo health`（`health` 命名空间：`HealthReport` 事实；`--from` 不读写，`configShape` 命中时实时重算）与 `contract --emit` 直写分支（`contract-emit` 命名空间：`emitContract` 结果；`--from`/缓冲源/自定义 loader 不读写，非 dryRun 命中仍补写盘）与 root 驱动派生分支（`derive` 命名空间：`deriveFromRoot` 结果；自定义 loader 不读写；含 `lazy` 等函数闭包或 `graphError` 不入盘；损坏/结构非法 fail-open）与 `nudo export` 投影链（`export` 命名空间：guard/schema/standard 投影结果 + dts 投影 chunks/unevidenced params/unpublished exports + `*.nudo.js` dts 投影；源码入口键并绑定格式/投影选项，包契约入口绑定加载指纹与 `trusted` 且按 `node_modules` 外沿消费者项目解析（dts 不加载 typescript / tsconfig、无闸门环境指纹）；命中按当前调用形态重放，`--out` 补写盘；损坏/结构非法 fail-open）；安全旋钮 `nudo.cache.sign` 对它们的缓存使用形态同样 fail-closed。
- 契约文件（`*.nudo.js`）进 git；`.nudo/cache` 绝不进。
- 依赖层（`~/.cache/nudo/deps`，`NUDO_DEPS_CACHE_DIR` 指向 restore 出的目录）默认开、跨项目，同样值得在 CI 里 restore。

## L2（入口 may-throw）

默认 **error**。CI 里可选放宽：

```bash
pnpm run check src/ --ignore-throws TypeError,RangeError
# 新包基线（init 写入）：未约束入口 warning、有显式契约入口 error
"nudo": { "check": { "profile": "near-strict" } }
# 迁移期：全部入口 L2 warning
"nudo": { "check": { "profile": "adoption" } }
# 或 package.json
"nudo": { "check": { "ignoreThrows": ["TypeError"], "entryThrows": "error" } }
```

- `ignoreThrows` / `entryThrows` **只作用于 L2**，不吞 L1 契约违例。
- `near-strict` 只把**未约束入口**降为 warning；有侧车 `fn(...)` / `@nudo:contract` / `@nudo:throws` 的入口仍为 error，`nudo:module-throw` 始终 error。
- 金标与 zero-FP 叙述默认以 **L2 off** 基线为准；开 L2 的 CI 应显式配置或拆期望。

## 可信仓库 vs 不可信 PR 边界

`nudo check` / `test` / `contract` / `export` 的分析都会**在分析进程内执行目标代码与侧车 JS**（Abs 求值不是沙箱）；包契约的 worker + Node 权限模型 / bwrap 隔离也只用于**明确受信任**的依赖契约，trust ≠ sandbox。

- **可信仓库 / 受审查 PR**：可在无 secrets 的常规 CI job 上运行门禁与缓存配方（上文）；缓存开启时按 `nudo.cache.sign` + `NUDO_CACHE_KEY` 签名。
- **不可信 PR / 外部提交**：不要在带 secrets 的 `pull_request_target` 或共享 runner 上执行 nudo；需要反馈时在**无密钥、一次性隔离 worker** 上运行，或仅用不执行代码的审查流程。在一次性无密钥 runner 上可加 `nudo check --isolated`（Node 权限模型子进程：只读文件系统、禁写/网络/子进程/addons，构建 CLI 禁 worker；仅白名单环境、缓存关闭；拒绝 `--fix`/`--write`/`--only`/`--dry-run`/`--gitlab`/`--watch`；需要 Node 25+ `--allow-net`，否则 fail-closed）。`--isolated` 仍执行目标与侧车 JS，宿主文件只读仍可读，**不是** secrets 隔离或容器替代品。
- 完整边界与威胁模型以 [`design/kernel-merge.md`](./design/kernel-merge.md) 与 [`design/limitations.md`](./design/limitations.md) 为准。

## 缓存基准（冷 / 热 / CI / 内存）

```bash
pnpm build && pnpm run benchmark:cache -- --quick
# 报告：docs/reports/cache-perf-baseline.{md,json}（gitignored）
```

`benchmark/cache/README.md` 记录生成式 fixture、各 workload 的四相（无缓存 / 冷 / 热=CI restore / 单文件编辑）与 max RSS 采样口径；它是测量而非门禁，不改变可信/不可信 runner 的缓存策略（上文）。

## 精度门禁（本仓库）

| 门禁 | 位置 |
|------|------|
| 人工 recall = precision = 1.0 | `packages/core/src/algebra/__tests__/check-recall-gold.test.ts`（144 条，knownFn=0） |
| shape 精化 | `check-shape-gold.test.ts` |
| case ⊆ refine | `check-case-consistency.test.ts` |
| 真实包零误报 | `check-real-packages.oracle.test.ts` / `check-real-commander.oracle.test.ts` |
| 示例矩阵 | `docs/examples/README.md` + `scripts/verify-examples.sh` |

```bash
# 真实包扫描（报告态产物）
npx tsx scripts/scan-real-packages.ts commander
# → docs/check-real-packages.md
```

## 报告要点（CI 消费）

- **成功也打印 signatures**；入口无约束参数为 **`any`**。
- issues 为 `actual ⊭ expected`（蕴含失败），不是 tsc 诊断换皮。
- 机器可读：`nudo check <file> --json`（单文件 CheckJson v1）；gate/签名与 `test --json` cases **分命令**。
- 契约测试：`check-json.test.ts`；实现 `packages/core/src/algebra/check-report.ts`。

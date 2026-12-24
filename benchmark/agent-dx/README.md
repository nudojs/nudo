# Agent DX 对比评测（Nudo vs TypeScript）

**客观指标**，不比「感觉」：**diagTokens · rounds · bugsOpen · silentGreen**。

```bash
node benchmark/agent-dx/run.mjs          # 表格（5 道单文件题 + 2 道多文件题）
node benchmark/agent-dx/run.mjs --json   # JSON（原有 nudo/ts/results 键保持，另加 multiFile）
```

## 指标定义

| 指标 | 定义 |
|------|------|
| **detectRate** | bug 在门禁上是红的比例（被看见） |
| **silentGreen** | 门禁 exit 0 但**逻辑 bug 仍在**（假绿，bug 出货） |
| **wrongFixGreen** | 「常见错误修法」后门禁变绿（可作弊） |
| **diagTokens** | **仅当门禁报红时**，首个红载荷近似 token（`chars/4`） |
| **rounds** | **文档修法**上的门禁次数 |

单文件每题同一逻辑 bug 的一对夹具：

- `nudo/` — JS + sidecar/refine，`npx nudojs check`
- `ts/` — TS 注解，`pnpm exec tsc -p <isolated tmp project>/tsconfig.json`

TS 6 在 CLI 传文件且存在 `tsconfig.json` 时会报 `TS5112`；因此每个 TS 变体在独立临时项目中
连同原 `tsconfig.json` 用 `-p` 编译，既保留项目选项，也避免同题变体互相污染（重复函数/接口）。
`run.mjs` 对 `TS5112`/`TS18003` 直接抛错，不会把配置错误当成产品诊断。

## 题表（5 题）

| # | Bug | 典型错误修法（测 wrongFixGreen） |
|---|-----|----------------------------------|
| 01 | `setDelay(0)` 但约定 `ms > 0` | 只放宽契约为 `number()` |
| 02 | 对象缺 `name` 字段 | 只把 shape 放成 `{}` / 可选 |
| 03 | 赋值丢掉 `port` | 用类型断言压掉形状检查（`@nudo:as any()` / TS `let config: any`） |
| 04 | 入口读 `user.name` 可能炸 | 只加 `!` / 塞个假调用（Nudo 顶层 abort 为 warning，exit 0） |
| 05 | 返回约定 `> 0` 却 `return 0` | 只把返回改成 `number()` |

## 多文件评测（跨文件模块图）

`benchmark/agent-dx/multi-file/` 提供两组离线 ESM 多文件夹具（无网络、无 API key）：

- `01-config-handoff` — `src/override.js` 丢掉 `port`；`src/entry.js` 把跨文件构造的 config 传给
  `src/server.js` 的 `startServer`，Nudo sidecar 要求 `{ host, port }`，TS 侧用跨文件导入的
  `ServerConfig` 接口。两侧都能检出；错误修法是放宽契约/把 `port` 变可选。
- `02-retry-policy` — `src/defaults.js` 返回 `timeoutMs: 0`；`src/policy.js` 把它交给本地包依赖
  `retry-kit`（`multi-file/packages/retry-kit`）。Nudo 通过包契约 `nudo.contracts` 要求
  `timeoutMs ≥ 100`，TS 声明只有 `number`，因此 TS 假绿。错误修法是用 `@nudo:as` / TS `as`
  类型断言掩盖，而不是修值。

夹具布局：`base/` 是 bug 状态；`fixed/` 与 `wrong-fix/` 只放覆盖文件。harness 将
`base/` + 变体覆盖复制到临时项目，把本地包夹具安装进临时 `node_modules/`，Nudo 跑
`nudo check src/`，TS 跑 `tsc -p tsconfig.json`（同一隔离方式）。多文件 `diagTokens` 按
**整段红门禁输出** `chars/4` 计（绿时记 0；临时项目路径归一为 `<project>`），与单文件「首个 issues 段」口径不同。

## 最近一次（2026-12-24，本机；`node benchmark/agent-dx/run.mjs`）

单文件：

```
task                | detect n/ts | diagTok n/ts (when fired) | wrongFixGreen n/ts | rounds n/ts
01-constraint       | RED/SG      | 101/0                     | true/true          | 1/0
02-shape            | RED/RED     | 96/57                     | true/true          | 1/1
03-assign           | RED/RED     | 98/43                     | true/true          | 1/1
04-entry-throws     | RED/SG      | 320/0                     | true/true          | 1/0
05-return           | RED/SG      | 101/0                     | true/true          | 1/0

detectRate    nudo=5/5   ts=2/5
silentGreen   nudo=0/5   ts=3/5   ← TS 三题假绿
wrongFixGreen nudo=5/5   ts=5/5
avgDiagTokens (detected) nudo=143.2  ts=50
avgRounds     (detected) nudo=1      ts=1
```

多文件：

```
task                | detect n/ts | diagTok n/ts (red gate) | wrongFixGreen n/ts | rounds n/ts
01-config-handoff   | RED/RED     | 489/38                  | true/true          | 1/1
02-retry-policy     | RED/SG      | 374/0                   | true/true          | 1/0

multi-file detectRate    nudo=2/2   ts=1/2
multi-file silentGreen   nudo=0/2   ts=1/2
multi-file wrongFixGreen nudo=2/2   ts=2/2
```

**读法：** TS 的 0 token 往往是 **SG 沉默**——agent 根本看不见 bug；Nudo 多付的是**看见**的 token。
多文件 `02-retry-policy` 的 TS 0 token 同理：TS 只知道 `number`，包契约的 `≥ 100` 落在类型之外。

## 定位

本套件只回答一个问题：**同一 bug 在 Nudo vs tsc 下是否被检出**（`pnpm run agent-dx`）。
多文件夹具补充跨文件 import 与包依赖边界；更重的真实历史 bug 修复环评测在 `benchmark/lsp-rounds/`。

## 诚实边界

- 本跑台量的是**检出/假绿/错误修法/诊断载荷/文档路径闭环**，不是完整 LLM agent 轨迹；接真 agent 时在此基础上加轮次 / token 账单即可。
- `tsc` 不报约束 bug 时 `silentGreen=true` —— 这是产品论点，不是作弊：夹具逻辑 bug 在两侧相同。
- `wrongFixGreen` 对 Nudo 同样可绿（单文件 `5/5`、多文件 `2/2`）——放宽契约或用 `@nudo:as` / TS 类型断言可以压掉检查；契约是产品决定，门禁不能猜意图。
- 单文件 `04-entry-throws` 的 Nudo 错误修法在顶层调用 `getName(null)`：引擎报 `module-eval-aborted` **warning** 并 exit 0，因此计为 wrong-fix green。
- 多文件 `02-retry-policy` 的 TS 侧本身即 `silentGreen`（`number` 无法表达 `≥ 100`）；其 wrong-fix 只演示类型断言不改变这一事实。

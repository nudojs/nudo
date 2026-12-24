# Agent DX 对比评测（Nudo vs TypeScript）

**客观指标**，不比「感觉」：**detectRate · silentGreen · wrongBehaviorRedRate · fixedGreenRate · cleanGreenRate · escapeHatchGreenRate · avgDiagTokensWhenDetected**。

```bash
node benchmark/agent-dx/run.mjs          # 表格（10 道单文件题 + 4 道多文件题；schema v2）
node benchmark/agent-dx/run.mjs --json   # JSON（schema v2：nudo/ts/results + multiFile）
```

## 指标定义（schema v2）

| 指标 | 定义 |
|------|------|
| **detectRate** | `bug` 变体在门禁上是红的比例（`detected = bugExit !== 0`） |
| **silentGreen** | `bug` 门禁 exit 0 但逻辑 bug 仍在（假绿，bug 出货）的题数 |
| **wrongBehaviorRedRate** | `wrong-behavior` 变体（未放宽契约/类型的合理错误实现）门禁保持红、被检出的比例；越高越好 |
| **wrongBehaviorGreen** | `wrong-behavior` 门禁转绿的未解决题数（在门禁能表达该义务的侧应为 0） |
| **fixedGreenRate / fixedFailures** | `fixed` 正确修复变体门禁通过的比例 / 失败题数（控制组必须全绿） |
| **cleanGreenRate / falsePositive** | `clean` 另一份独立正确实现门禁通过的比例 / 误报红题数（控制组必须全绿、0 误报） |
| **escapeHatchGreenRate** | `escape-hatch` 变体门禁转绿的比例；这是显式放宽契约或加类型断言后的**策略指标**，不是检出失败 |
| **avgDiagTokensWhenDetected** | **仅对 bug 被检出的题**，首个红载荷近似 token（`ceil(chars/4)`）的平均；未检出不参与平均 |
| **diagTokens** | 单文件取红输出 `issues` 段；多文件取完整归一化红门禁输出；临时项目路径归一为 `<project>`；绿时记 0 |

`rounds` 已从离线脚本移除：脚本化夹具变体不是 agent 轮次；真实 agent 修复环的轮次 / token 成本见 `benchmark/lsp-rounds/`。

## 变体分类（同名 `*.nudo.js` / TS 文件成对）

| 变体 | 语义 | 期望 |
|------|------|------|
| `bug` | 原始逻辑/行为 bug | 门禁能表达义务时 RED；表达不了时 silentGreen |
| `wrong-behavior` | 合理但错误的实现：**不放宽契约/类型**，仍违反运行时/逻辑义务（注释写明义务；已用 node/tsx 行为测试逐题核对） | 门禁能表达义务时 RED（检出有效） |
| `fixed` | 正确修复 | GREEN（控制组必须通过） |
| `clean` | 与 `fixed` 不同的另一份正确实现（避免只复用 fixed） | GREEN（红 = 误报） |
| `escape-hatch` | 显式放宽契约 / 改可选 / 类型断言 / `@nudo:throws` / `!` 等逃生口 | 可能 GREEN；单独计策略指标，不算检出失败 |

**已退役：** 旧聚合 `wrongFixGreen` 把「类型/契约放宽的逃生口」与「错误行为实现」混在一条指标里，已拆为 `wrongBehaviorRedRate`（检出）与 `escapeHatchGreenRate`（策略）；旧 `rounds`（脚本化夹具的文档修法门禁次数）也已移除，因为脚本夹具顺序不是 agent 轮次。

## 题表（单文件 10 题）

| # | Bug | wrong-behavior（不放宽契约/类型） | escape-hatch 例 |
|---|-----|-----------------------------------|-----------------|
| 01 | `setDelay(0)` 但约定 `ms > 0` | 下界 clamp 到 `0`：仍允许 0，违反 `ms > 0` | 契约放宽为 `number()` / `as any` |
| 02 | 对象缺必填 `name` | fallback `"stranger"` 掩盖缺失字段，仍违反 shape | shape `{}` / `name?` |
| 03 | 赋值丢掉 `port` | 把 `port` 存成字符串 `"8080"`，违反数值 shape | `@nudo:as any()` / `let config: any` |
| 04 | 入口读 `user.name` 可抛（未约束） | 只守卫 `typeof user === "object"`，`null` 仍抛 `TypeError` | 顶层 `getName(null)` warning / `user!` |
| 05 | 返回约定 `> 0` 却 `return 0` | clamp 到 `0`，仍违反 `return > 0` | 返回放宽为 `number()` / `0 as any` |
| 06 | `setPercent(150)` 违反 `0..100` | 只 clamp 下界，`150` 仍越过上界 | 范围放宽为 `number()` / `as any` |
| 07 | `dispatch("click")` 违反 `startsWith("evt_")` | 拼出 `"evtclick"`（缺下划线），仍无 `"evt_"` 前缀 | 放宽为 `string()` / `as any` |
| 08 | optional `subtitle` 与 rest 参数类型错 | 返回 `entries.length`（number）而非格式化 string | optional/rest 放宽为 `any()` / 实参 `as any` |
| 09 | 写 readonly `user.id` | 别名 `const copy = user` 后仍写 readonly，仍修改入参 | 去掉 `.readonly()` / `(user as any).id = ...` |
| 10 | class 方法返回数值而非 `this` | 返回 detached `{ value }`，破坏 fluent `ref("This")` / 链式调用 | 返回放宽为 `number()` / `: any` |

单文件夹具布局（每题同 bug 的 Nudo vs TS 成对）：

```text
tasks/<NN-name>/
  nudo/
    bug.js            bug.nudo.js
    wrong-behavior.js wrong-behavior.nudo.js
    fixed.js          fixed.nudo.js
    clean.js          clean.nudo.js
    escape-hatch.js   escape-hatch.nudo.js
  ts/
    tsconfig.json
    bug.ts  wrong-behavior.ts  fixed.ts  clean.ts  escape-hatch.ts
```

- Nudo 跑 `pnpm exec tsx packages/nudojs/src/index.ts check <tmp>/<variant>.js`，侧车自动按同名 `.nudo.js` 注入。
- TS 变体在独立临时项目里连同 `tsconfig.json` 走 `tsc -p` 编译（TS6 在 CLI 传文件且存在 tsconfig 时报 `TS5112`；`TS18003` 等配置隔离错误会直接抛错，不会伪装成产品诊断）。
- `wrong-behavior` 两侧是同一逻辑错误行为；JS 与 TS 文件逐题用 node/tsx 做行为核对（抛错、返回值、readonly 变异、链式失败等），不只靠标签。

## 多文件评测（跨文件模块图，4 题）

`benchmark/agent-dx/multi-file/`：`base/` 是 bug 状态；其他变体是覆盖目录
`wrong-behavior/`、`fixed/`、`clean/`、`escape-hatch/`（`bug` 直接用 `base/`）。
harness 把 `base/` + 变体覆盖复制进隔离临时项目，安装本地 `packages/<dep>` 到临时
`node_modules/`，Nudo 跑 `nudo check src/`，TS 跑 `tsc -p tsconfig.json`。多文件
`diagTokens` 按**完整归一化红门禁输出** `chars/4` 计（临时路径归一化为 `<project>`；
绿时记 0）。

- `01-config-handoff` — `override` 丢掉 `port`；wrong-behavior 把 `port` 字符串化；clean 用 `{ ...config }` 拷贝后再赋 `host`（与 fixed 的 spread 写法不同）。
- `02-retry-policy` — `defaults` 返回 `timeoutMs: 0`，本地包 `retry-kit` 契约要求 `timeoutMs >= 100`；wrong-behavior 给正数 `50`（仍违反 ≥100）；clean 在 `policy` 里显式传 `timeoutMs: 250`；TS 包声明只有 `number`，该题 silentGreen。
- `03-readonly-handoff` — `update` 写 readonly `profile.id`；wrong-behavior 加 `role` 守卫后仍原地写；clean 返回显式 `{ id, role }` 新对象；escape-hatch 去掉契约/类型里的 `readonly`。
- `04-throws-boundary` — `lookup` 缺 key 时 `undefined.trim()` 跨模块抛 `TypeError`（TS 侧启用 `noUncheckedIndexedAccess` 才静态看见）；wrong-behavior 只守卫 key 真值不守卫存在性；clean 用 try/catch 或 `undefined` 分支；escape-hatch 用 `@nudo:throws TypeError` / TS `!` 压掉。

## 最近一次（2026-12-24，本机；`node benchmark/agent-dx/run.mjs`；约 24s、并发 8）

单文件：

```text
task             | bug n/ts | wrong-behavior n/ts | fixed n/ts  | clean n/ts  | escape-hatch n/ts | diagTok n/ts
01-constraint    | RED/SG   | RED/GREEN           | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 101/0
02-shape         | RED/RED  | RED/RED             | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 96/54
03-assign        | RED/RED  | RED/RED             | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 98/40
04-entry-throws  | RED/SG   | RED/GREEN           | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 320/0
05-return        | RED/SG   | RED/GREEN           | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 101/0
06-range         | RED/SG   | RED/GREEN           | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 107/0
07-prefix        | RED/SG   | RED/GREEN           | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 118/0
08-optional-rest | RED/RED  | RED/RED             | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 205/31
09-readonly      | RED/RED  | RED/RED             | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 48/27
10-class-this    | RED/RED  | RED/RED             | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 126/48

single-file (10 tasks)
  detectRate (bug red)             nudo=10/10  ts=5/10
  silentGreen (bug ships)          nudo=0  ts=5
  wrongBehaviorRedRate (caught)    nudo=10/10  ts=5/10
  wrongBehaviorGreen (unresolved)  nudo=0  ts=5
  fixedGreenRate (must pass)       nudo=10/10  ts=10/10
  fixedFailures                    nudo=0  ts=0
  cleanGreenRate (must pass)       nudo=10/10  ts=10/10
  falsePositive (clean red)        nudo=0  ts=0
  escapeHatchGreenRate (policy)    nudo=10/10  ts=10/10
  avgDiagTokensWhenDetected        nudo=132  ts=40
```

多文件：

```text
task                | bug n/ts | wrong-behavior n/ts | fixed n/ts  | clean n/ts  | escape-hatch n/ts | diagTok n/ts
01-config-handoff   | RED/RED  | RED/RED             | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 456/38
02-retry-policy     | RED/SG   | RED/GREEN           | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 345/0
03-readonly-handoff | RED/RED  | RED/RED             | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 227/29
04-throws-boundary  | RED/RED  | RED/RED             | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 528/22

multi-file (4 tasks)
  detectRate (bug red)             nudo=4/4  ts=3/4
  silentGreen (bug ships)          nudo=0  ts=1
  wrongBehaviorRedRate (caught)    nudo=4/4  ts=3/4
  wrongBehaviorGreen (unresolved)  nudo=0  ts=1
  fixedGreenRate (must pass)       nudo=4/4  ts=4/4
  fixedFailures                    nudo=0  ts=0
  cleanGreenRate (must pass)       nudo=4/4  ts=4/4
  falsePositive (clean red)        nudo=0  ts=0
  escapeHatchGreenRate (policy)    nudo=4/4  ts=4/4
  avgDiagTokensWhenDetected        nudo=389  ts=29.7
```

**读法：** Nudo 的 `wrongBehaviorRedRate` 单文件 `10/10`、多文件 `4/4`，说明不放宽契约的
合理错误实现也会被检出；TS 单文件 `5/10`、多文件 `3/4` 与它的 `detectRate` 一致——
`01/04/05/06/07` 与 `02-retry-policy` 这些 `silentGreen` 题上，类型系统表达不了范围 / 前缀 /
未约束入口 throws / 包契约阈值，wrong-behavior 自然也绿。`fixed` / `clean` 两侧全部通过、
`falsePositive=0`。`escapeHatchGreenRate` 两侧全绿是预期策略结果：放宽契约或加断言可以压掉门禁，
它单独计量、不算检出失败。TS 的低 `avgDiagTokensWhenDetected`（40）主要是沉默题的 0 token；
Nudo 多付的是**看见**的 token。

## JSON schema v2（`--json`）

输出无时间戳、无机器路径；任务按名称排序；临时项目路径归一为 `<project>`。速率字段是
`"命中/总数"` 字符串，其余为计数或数值。

```text
{
  script: "agent-dx",
  schemaVersion: 2,
  note: string,
  variants: { bug, "wrong-behavior", fixed, clean, "escape-hatch": string },
  nudo: SideSummary,              // 单文件 Nudo 汇总
  ts: SideSummary,                // 单文件 TS 汇总
  results: TaskResult[],          // 单文件逐题
  multiFile: {
    note: string,
    nudo: SideSummary,
    ts: SideSummary,
    results: TaskResult[]         // 多文件逐题
  }
}

SideSummary = {
  tasks,                        // 题数
  detectRate,                   // "n/total"
  silentGreen,                  // 题数
  wrongBehaviorRedRate,         // "n/total"
  wrongBehaviorGreen,           // 题数（未解决）
  fixedGreenRate,               // "n/total"
  fixedFailures,                // 题数
  cleanGreenRate,               // "n/total"
  falsePositive,                // 题数
  escapeHatchGreenRate,         // "n/total"
  escapeHatchGreen,             // 题数
  avgDiagTokensWhenDetected     // number（仅 bug 被检出题平均；无检出题时为 0）
}

TaskResult = {
  name: string,
  nudo: VariantResult,
  ts: VariantResult
}

VariantResult = {
  diagTokens,                   // number（仅 bug；绿时 0）
  bugExit, wrongBehaviorExit, fixedExit, cleanExit, escapeHatchExit,
  detected, silentGreen, wrongBehaviorRed, fixedGreen, cleanGreen, escapeHatchGreen
}
```

可调并发：`AGENT_DX_CONCURRENCY`（默认 8，只影响速度，不影响排序/结果）。

## 定位与诚实边界

本套件只回答一个问题：**同一 bug / 同一合理错误实现在 Nudo vs tsc 下是否被检出、
控制组是否误报、显式逃生口能否绕过门禁**。没有网络 / LLM 调用；代理由离线静态夹具代替。

- `diagTokens` 是 `ceil(chars/4)` 近似，不是精确 tokenizer / 账单；成功（绿）运行的摘要输出
  token 不计入。Nudo 侧单文件只取 `issues` 段；多文件取完整红门禁输出。
- TS 的 `silentGreen` 是产品论点而不是夹具作弊：两侧运行同一逻辑 bug（例如范围 / 前缀 /
  包契约阈值）。
- `escape-hatch` 全绿说明放宽契约 / 类型断言 / `@nudo:throws` / `!` 可以绕过门禁；契约是产品
  决定，门禁不能猜意图，因此它作为策略指标单独报告，不混入 `wrongBehaviorRedRate`。
- `wrong-behavior` 的 TS 低红率来自类型表达力边界（与 `silentGreen` 同一集合），不是脚本漏跑；
  所有 14 题 wrong-behavior 两侧均通过 node/tsx 行为核对。
- 多文件 `04-throws-boundary` 的 TS 侧启用 `noUncheckedIndexedAccess` 才能看见缺 key 的
  `undefined.trim()` 风险；默认 strict 下 TS 会 silentGreen。
- 更重的真实历史 bug 修复环（含轮次 / token / RSS）在 `benchmark/lsp-rounds/`；本套件不测
  agent 轮次。

---
slug: /guides/ai-native-dx
description: AI-native DX —— 为什么 agent 在 Nudo 上更少噪音地红→绿。结构化 actions、诚实 unknown、可度量评测。
---

# AI-native DX

**读完你会知道：** Nudo 如何为 **agent 修环** 设计（不只服务人类 IDE），以及如何**客观度量**（检出 · 控制组 · 假绿 · 诊断载荷 token）。

给 agent 的一句话：**不要相信声明。跑 `nudo check --json`。`actual` 是值，`actions[]` 是下一步。**

## Agent 在 TypeScript 上的痛

| TS 上的 agent 痛点 | 后果 |
|--------------------|------|
| **假绿** | `ms: number` + `setDelay(0)` 能过检，bug 出货 |
| **散文报错** | “Not assignable to type …” —— 无值、无命令 |
| **双 IR** | 注解与运行时漂移；agent「修错边」 |
| **闭环贵** | 全量 `tsc` / LS 多轮，费时费 token |

## Nudo 给 agent 的面

| 需要 | 表面 |
|------|------|
| 真值 | 分析**执行** JS（Abs）；调用点是证据 |
| 机读门禁 | `npx nudojs check <file> --json` → **CheckJson v1**（稳定 code） |
| 下一步 | `issues[].actions[]` —— `draft` / `relax` / `callsite` / … + 可执行 `command` |
| 诚实 | `any` ≠ `unknown`；结果宽化时 **`budget.truncated`** |
| 快环 | 编辑路径远快于 `tsc.LS` |
| 终态 | `nudo check` —— 一门禁，成功也打印签名 |

```json
{
  "code": "nudo:constraint-violated",
  "actual": "0  #exact",
  "expected": "ms > 0",
  "actions": [
    { "kind": "callsite", "label": "use a value satisfying the constraint", "hint": "ms > 0" },
    { "kind": "relax", "label": "relax the precondition (edit *.nudo.js / @nudo:contract)" },
    { "kind": "draft", "command": "nudo contract --draft", "label": "emit a sidecar draft you can edit" }
  ]
}
```

少样本「错→对」在 [Agents](../reference/agents.md)（及 `packages/lsp/agent-skill/SKILL.md`）。粘贴块：

```text
Read https://nudojs.github.io/nudo/agents.md and set up Nudo in this project.
Primary gate: npx nudojs check <path>.
Prefer issues[].actions[] over parsing suggestion prose.
Do not invent body-AST obligations. @nudo:case is debug-only.
Entry params print as any; unknown = inference failed.
```

## 量什么（别争「感觉更 agent-friendly」）

| 指标 | 定义 | 为何重要 |
|------|------|----------|
| **detectRate** | bug 在门禁上是红的比例 | agent 看得见吗？ |
| **silentGreen** | 门禁绿但 bug 仍在 | TypeScript 失效模式 |
| **wrongBehaviorRedRate** | 不放宽契约/类型的合理错误实现仍报红 | 门禁抓的是错误行为，不只标签？ |
| **fixedGreenRate / cleanGreenRate** | 正确修复与另一份独立正确实现都通过；clean 红 = falsePositive | 控制组必须保持绿 |
| **escapeHatchGreenRate** | 显式放宽契约/类型（断言、可选、`@nudo:throws`）后门禁变绿 | 可作弊门禁——策略指标，不是检出 |
| **avgDiagTokensWhenDetected** | 首个红载荷近似 token（**仅报红时**） | 看见之后的读成本 |

夹具成对：同一逻辑 bug 与同一错误行为（JS+Nudo vs TS+tsc），含 `bug`、`wrong-behavior`、`fixed`、`clean`、`escape-hatch` 变体——`pnpm run agent-dx`：

```text
task             | bug n/ts | wrong-behavior n/ts | fixed n/ts  | clean n/ts  | escape-hatch n/ts | diagTok n/ts
01-constraint    | RED/SG   | RED/GREEN           | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 99/0
02-shape         | RED/RED  | RED/RED             | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 94/54
03-assign        | RED/RED  | RED/RED             | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 96/40
04-entry-throws  | RED/SG   | RED/GREEN           | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 304/0
05-return        | RED/SG   | RED/GREEN           | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 99/0
06-range         | RED/SG   | RED/GREEN           | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 104/0
07-prefix        | RED/SG   | RED/GREEN           | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 115/0
08-optional-rest | RED/RED  | RED/RED             | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 200/31
09-readonly      | RED/RED  | RED/RED             | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 48/27
10-class-this    | RED/RED  | RED/RED             | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 124/48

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
  avgDiagTokensWhenDetected        nudo=128.3  ts=40
```

每个 TS 变体都在全新的临时项目里单独通过 `tsc -p <tmp>/tsconfig.json`
编译（TypeScript 6 在存在 tsconfig 时拒绝 CLI 文件参数，报 `TS5112`），在保留
项目 compiler options 的同时避免同级变体互相碰撞。临时项目路径归一化为 `<project>`，
因此 `diagTokens` 保持确定性。

**TS 的「便宜 token」往往是沉默（SG）**——agent 根本看不见 bug。Nudo 付的是**检出**的 token。

### 多文件评测（跨文件图 + 包契约）

`benchmark/agent-dx/multi-file/` 成对评估一个接近真实的 ESM 模块图：`src/` 文件相互
import，`02-retry-policy` 还 import 本地包 fixture `retry-kit`（Nudo 包契约
`timeoutMs ≥ 100` vs TS `number`）。`base/` 是 bug 状态；`wrong-behavior/`、`fixed/`、
`clean/` 与 `escape-hatch/` 是覆盖目录。harness 把 base + 覆盖复制进隔离项目，分别运行
`nudo check src/` 与 `tsc -p tsconfig.json`（离线、确定性）。

```text
task                | bug n/ts | wrong-behavior n/ts | fixed n/ts  | clean n/ts  | escape-hatch n/ts | diagTok n/ts
01-config-handoff   | RED/RED  | RED/RED             | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 451/38
02-retry-policy     | RED/SG   | RED/GREEN           | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 341/0
03-readonly-handoff | RED/RED  | RED/RED             | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 225/29
04-throws-boundary  | RED/RED  | RED/RED             | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 511/22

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
  avgDiagTokensWhenDetected        nudo=382  ts=29.7
```

`01-config-handoff` 在一个模块里漏掉 `port`，两侧都能跨 import 图检出。
`02-retry-policy` 把来自 `defaults` 的 `timeoutMs` 穿过包契约；TS 只看到 `number`，
因此 bug 以绿色放行。`03-readonly-handoff` 跨模块写 readonly `id`；
`04-throws-boundary` 缺 key 时 `.trim()` 跨模块边界抛错。多文件 `diagTokens` 统计**完整红门禁输出**
（`chars/4`；绿色时为 0；临时项目路径归一化为 `<project>`），不同于单文件 issues 块。

**诚实边界：** `wrong-behavior` 不放宽契约/类型，在门禁能表达该义务时应为红；TS 在 `silentGreen`
轴上仍为绿（计入 `wrongBehaviorRedRate`，不当作逃生口）。`escape-hatch` 使用显式放宽/断言
（`@nudo:as any()`、可选字段、TS `as` / `!`、`@nudo:throws`），按设计可能为绿；它单独报告，
不算检出失败。旧聚合 `wrongFixGreen` 与脚本化 `rounds` 已退役：放宽是显式策略逃生口，
脚本夹具不是 agent 轮次。`fixed` 与 `clean` 控制组必须通过（`falsePositive` = 0）；每题的
`fixedGreenRate` 与 `cleanGreenRate` 都会报告。

```bash
pnpm run agent-dx                      # single-file + multi-file tables (schema v2)
node benchmark/agent-dx/run.mjs --json # ingest schema v2 (nudo/ts/results + multiFile)
```

源码：[`benchmark/agent-dx/`](https://github.com/nudojs/nudo/tree/main/benchmark/agent-dx)。

### 更重的成对评测（仓库内）

`agent-dx` 是**静态**门禁载荷探针。要在**多文件模块图 + 真实历史 bug** 上量 LLM 修复环（detect · silentGreen · token/轮次），用 `benchmark/lsp-rounds/`（夹具由本地 `node-semver` checkout 生成，脚本为 `oss-semver/build.mjs`）；结论档：`benchmark/lsp-rounds/out/OSS-SEMVER.md`。

**OSS 历史 bug 切片**（node-semver，6 个最近 fix，约 2.4k LOC 多文件）——两侧都 **6/6**：

| | Nudo | TypeScript |
|--|--|--|
| detectRate | **6/6** | **6/6** |
| silentGreen | false | false（跑完时） |
| tokenTotal | **569k** | 993k（**+75%**） |
| rounds / repairLoops | **45 / 16** | 63 / 21 |
| gate 峰值 RSS | **226MB** | 289MB |

结论：在**大模块真缺陷**上，两侧都能摸到满分检出——差距在**成本与稳定性**，不是天花板。预算偏紧时 TS 侧 2/3 次出现 **silentGreen**（门禁绿、坑还在）；Nudo 跑完那轮没有。约束类小题（`agent-dx`）上 **detect / silentGreen** 的类型面分裂仍然更尖锐。

```bash
node benchmark/lsp-rounds/oss-semver/build.mjs /path/to/node-semver
node benchmark/lsp-rounds/harness/run.mjs --seed 1 --task oss
```

## 推荐 agent 闭环

```text
写/改 JS
  → nudo check --json
  → 选 actions[]（或 few-shot 对）
  → 改实参 / 放宽契约 / draft→accept
  → 再 check
  → 绿，或诚实 unknown（禁止假 @returns）
```

可脚本探针：

```bash
npx nudojs check src/app.js --what-if raw=string --target size
npx nudojs contract --draft src/app.js --json    # draftSource + unified diff
```

## 非目标（让 agent 保持诚实）

- **不要**把 JS 改写成 TS「为了类型」。
- **不要**发明 body-AST 义务。
- **不要**用编造的 `@returns` 消 `unknown`。
- **不要**把双跑写成终态 —— `nudo check` 是 Nudo 所拥有文件的唯一门禁。

## 下一步

- [Agents](../reference/agents.md) — 规则 + 少样本修复对
- [错误对照](./error-faces.md) — 人读的 `actual ⊭ expected`
- [心智模型](../getting-started/mental-model.md)
- [从 TypeScript 迁移](./migrating-from-typescript.md) — TypeScript 输入与采用

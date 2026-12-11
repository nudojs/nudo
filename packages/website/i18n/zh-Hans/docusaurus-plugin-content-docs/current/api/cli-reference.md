---
description: "nudo CLI 参考 —— check、test、contract、export、health、migrate 的参数、选项、输出格式与退出码。"
---

# CLI 参考

`nudo` CLI 对 `.js` / `.mjs` / `.ts` 运行类型推断。安装方式见[安装](../getting-started/installation.md)。

```bash
npx nudojs check ./src/utils.js
# 全局安装后也可直接：
nudo check ./src/utils.js
```

本页是**旗标 / 选项 / 退出码的规范定义**。教程式走读见 [CLI 使用指南](../guides/cli.md)。

---

## 命令

| 命令 | 用途 |
|------|------|
| [`nudo check`](#nudo-check) | 门禁契约 + 入口 throws；成功与失败都打印 signatures（CI 门禁） |
| [`nudo test`](#nudo-test) | 报告全部推断用例；断言已声明的 `@nudo:case` 期望 |
| [`nudo contract`](#nudo-contract) | 打印 / draft / emit 有效契约 —— `[handwritten]` / `[generated]` / `[implicit]` 分层 |
| [`nudo export`](#nudo-export) | 把 Abs 投影为 `dts` / `guard` / `schema` / `standard` |
| [`nudo health`](#nudo-health) | 健康检查：分析错误、调用点固化漂移 |
| [`nudo migrate`](#nudo-migrate) | 单向 retire-tsc 之门：`status` / `strip` / `verify` / `retire` |
| [`nudo init`](#nudo-init) | setup：向 `package.json` 写入 adoption 基线 nudo 配置（幂等） |

观察 = `check` 签名 + `test` 用例报告 + IDE hover。

**观察层：** `check` / `test`。**契约层：** `contract` + `check`。**生态：** `export`。**离 tsc：** `migrate`。

---

### nudo check

门禁契约（L1）与入口 throws（L2）。成功时也打印 signatures。

```bash
nudo check <paths...> [options]
```

**参数：**

| 参数 | 说明 |
|------|------|
| `<paths...>` | 一个或多个 `.js` / `.mjs` / `.ts` 文件或目录（递归扫描；排除 `.d.ts`）。TS 注解在解析层剥离，按 JS 语义分析。 |

**选项：**

| 选项 | 说明 |
|------|------|
| `--watch` / `-w` | 变更时重跑（旗标，不是动词） |
| `--json` | 结构化诊断 + 签名 —— `CheckJson`（1 文件）或 `CheckJsonMulti` 信封（N 文件）；不能与 `--abs` 组合 |
| `--quiet` | 压制 signatures 表 —— issues + summary + 门禁退出码不变；干净文件只打一行摘要。仅人类文本面（`--json` / `--gitlab` 机器契约不受影响） |
| `--gha` | GitHub Actions 行内注解（`::error` / `::warning`）；`GITHUB_ACTIONS=true` 时自动启用 |
| `--gitlab` | GitLab Code Quality JSON 数组，用于 `gl-code-quality-report.json`（打到 stdout —— CI 中重定向落盘） |
| `--verbose` | 展开 Abs 签名（term/pred/conf 细节） |
| `--explain-unknown` | 人类报告之后列出 `unknown` / `any` 的来源（预算截断 / 缺 env / 未建模构造 / 求值失败 / 无契约）。纯观察面：默认输出逐字节不变，`--json` / `--gitlab` 机器契约不受影响 |
| `--abs` | 每函数代数面（shape + conf）；`--generalize` 附加符号 term/pred α |
| `--fn <name>` | 搭配 `--abs`：限定单个函数 |
| `--assume <pred…>` | 搭配 `--abs`：假设约束，如 `x>0 y>=1` |
| `--generalize` | 搭配 `--abs`：经符号执行得到多态签名 |
| `--from <paths…>` | 使用处文件（tests/apps）；其调用记录并入分析 |
| `--ignore-throws <names>` | 逗号分隔、可忽略的 L2 throws 类型（如 `TypeError,RangeError`）。不吞 L1 契约违例。 |
| `--entry-throws error\|warning\|off` | L2 入口 may-throw 严重级别（默认 `error`） |
| `--profile adoption\|strict` | 门禁 profile（默认 `strict`）。`adoption` = L2 入口 may-throw 降为 warning；L1 仍为 error。显式 `--entry-throws` 值覆盖 profile |
| `--capabilities strict\|trusted` | 不可信源码的能力策略（默认 `strict`）：有副作用的宿主全局与 `node:` 模块被隐藏（`nudo:capability-denied`，值降为 `unknown`）；`trusted` 恢复旧表面。不是沙箱 |
| `--what-if <binding...>` | AI3：假设 `name:type` 绑定并报告 `--target`（与 LSP `nudo.whatIf` 同语义） |
| `--target <name>` | 搭配 `--what-if`：要打印其推导类型的绑定名 |
| `--fix` | 每个 issue 物化一条 fix/adjust 编辑（默认 dry-run：打印 unified diff）。silence/review 不会自动落地 |
| `--only <codes…>` | 搭配 `--fix`：仅处理这些诊断码（如 `nudo:entry-may-throw`） |
| `--write` | 搭配 `--fix`：把编辑写回磁盘（默认 dry-run） |
| `--dry-run` | 搭配 `--fix`：只打印 diff（默认；保留以便显式声明） |

**配置（`package.json`）：**

```json
{
  "nudo": {
    "check": {
      "profile": "strict",
      "ignoreThrows": ["TypeError"],
      "entryThrows": "error"
    }
  }
}
```

全部 `package.json#nudo` 键与 `NUDO_*` 变量见[配置参考](../reference/config.md)。

**输出格式：**

```text
nudo check  user.js
FAILED
  2 error · 0 warning · 0 info · 3 fn

signatures
  getName(user: any) => any  throws TypeError
  subtract(a: any, b: any) => number  throws TypeError
  clamp(n: any, lo: any, hi: any) => any

issues
  [ERROR L1 getName] getName (export): may throw TypeError  (nudo:entry-may-throw)
      …
  [ERROR L5 subtract] subtract (export): may throw TypeError  (nudo:entry-may-throw)
      …
```

摘录 —— 完整 transcript、`user.js` 源码与修复路径见 [nudo check 指南](../guides/check.md)。

> 报头里的 `L1` 是**行号**（此处函数声明在第 1 行）—— 该诊断的层是 L2。

- 无约束入口参数打印为 **`any`**，绝不是 `unknown`。
- 真 `unknown` 表示推导失败（引擎债），并带 conf 标注。
- 存在 throws 时签名行必须上屏。
- 成功也打印 `signatures` —— `check` 不是静默。

**义务分层：**

| 层 | 来源 | 行为 |
|----|------|------|
| L1 显式 | `*.nudo.js` / `@nudo:contract` | 违例 → error |
| L2 默认 JS 契约 | **入口/导出**函数的运行时边界 | 未消化 may-throw → error（`nudo:entry-may-throw`）；`--ignore-throws` 过滤 |

L2 **不**门禁内部 helper。`try`/`catch` 与 refine 可清除 L2。

**示例：**

```bash
nudo check user.js
```

```bash
nudo check src/lib.js --ignore-throws TypeError --from tests/
```

```bash
# --json：单文件 → CheckJson；多文件/目录 → CheckJsonMulti 信封
nudo check src/lib.js --json
nudo check src/ --json
```

**退出码：**

| 码 | 含义 |
|----|------|
| `0` | 无 error 级诊断 |
| `1` | 任一 error 级诊断（L1 或未 ignore 的 L2）；`--abs` 仍门禁 |

---

### nudo test

报告全部推断用例（含合成 `call@` / `entry@`），并运行已声明断言。

```bash
nudo test <paths...> [options]
```

**选项：**

| 选项 | 说明 |
|------|------|
| `--watch` / `-w` | 变更时重跑 |
| `--from <paths…>` | 使用处文件，其调用合成为 `call@L` 用例 |
| `--freeze[=mode]` | 把合成用例写回为 `@nudo:case` 指令。模式：`update` 重新同步已生成指令；不给值 = add 模式，保留既有指令 |
| `--both-paths` | 同一轮并排打印同一函数的指令见证**与**合成 `call@`/`entry@` 见证（教学对照面；退出语义不变；不能与 `--freeze` 组合）。默认互斥：函数同时有 `@nudo:case` 与调用点记录时，`nudo test` 会打印 `both-paths` 提示并点名这些函数 |
| `--only <names>` | 搭配 `--both-paths`：把合成收敛到指定函数（逗号分隔）；不带 `--both-paths` 时为用法错误 |
| `--json` | 结构化用例报告（单文件；不能与 `--abs` 或 `--freeze` 组合） |
| `--abs` | 打印用例的 Abs 代数 |
| `--dry-run` | 搭配 `--freeze`：打印 unified diff 而不写盘 |
| `--exit-on-diff` | 搭配 `--freeze --dry-run`：diff 非空时退出 `1` |

**输出格式：**

```text
=== getName ===
  call@L42  ({ name: "Ada" }) => "Ada"
  debug "empty"  ({}) => undefined

assertions
  — 0 passed · 0 failed · 0 unchecked (no declared @nudo:case expectations; 1 synthetic case(s) printed above)
```

找不到使用处调用的入口导出时：

```text
=== getName ===
  entry@L6  (any) => any   throws TypeError
```

- 合成 `call@` / `entry@` **默认打印** —— 这就是调用点观察。
- 已有使用处 `call@` 时，分析器**不会**再为该函数合成 `entry@`。
- 仅 `@nudo:case` 且带 `=> expected` 的进入 pass/fail。
- 声明断言失败 → exit `1`；合成用例不影响。
- `test --json` 含 `assertions` 摘要（`passed`/`failed`/`unchecked`），声明断言失败仍 exit 1。

声明断言失败（`nudo:case-expected`）呈现为：

```text
=== double ===
  debug "bad"  (2) => 4

assertions
  ✗ 0 passed · 1 failed · 0 unchecked
  [FAIL] double  case "bad"
         expected: 5
         actual:   4
```

**示例：**

```bash
nudo test math.js
```

```text
=== subtract ===
  call@L5  (5, 3) => 2
  call@L6  (1, 10) => -9

assertions
  — 0 passed · 0 failed · 0 unchecked (no declared @nudo:case expectations; 2 synthetic case(s) printed above)
```

```bash
nudo test lib.js --from test.js --freeze=update
```

**退出码：**

| 码 | 含义 |
|----|------|
| `0` | 全部声明断言通过（或无声明断言） |
| `1` | 任一声明断言失败 |

---

### nudo contract

打印、草稿或固化每个函数的有效契约及其来源分层。

```bash
nudo contract <paths...> [--from <paths...>]
nudo contract --emit <paths...> [--fn <name>] [--all] [--dry-run] [--exit-on-diff] [--from <paths...>]
nudo contract --draft <paths...> [--write] [--json] [--fn <name>] [--dry-run] [--from <paths...>]
nudo contract --from-dts <paths...> [--write] [--dry-run] [--force]
```

**分层：**

- `[handwritten]` —— 源码 `@nudo:contract` / 侧车绑定（产品术语：**contract**）
- `[generated]` —— 固化的 `@generated` 侧车段
- `[implicit]` —— 调用点推断

**选项：**

| 选项 | 说明 |
|------|------|
| `--emit` | 把推断域固化为侧车 `@generated` 段 |
| `--draft` | 从已有逻辑生成可审阅契约草稿（代码优先 / 迁移） |
| `--from-dts` | 把 TypeScript `.d.ts` / 带注解的 `.ts` 源或 npm 包类型（位置参数 `<paths...>`）逆向为可审阅的 `@nudo:draft`（`*.nudo.draft.js`）。**不执法** —— 审阅并把接受的导出复制进 `*.nudo.js` 侧车后才生效；这是 TS 退役路径上的契约步骤（[从 TypeScript 迁移](../guides/migrating-from-typescript.md)） |
| `--write` | 搭配 `--draft` / `--from-dts`：写入 `*.nudo.draft.js`。搭配 `--from-dts` 时，草稿写在**源 `.d.ts` 旁边**（不是当前目录），且**内容不同的既有草稿绝不被静默覆盖** —— 命令报错并退出 `1`。 |
| `--force` | 搭配 `--from-dts --write`：覆盖内容不同的既有**机器原稿**（与 `NUDO_DRAFT_FORCE=1` 同一逃生口）。**人工改过的草稿永不覆盖** —— 请手工合并或删掉后重新生成（exit `1`）。 |
| `--fn <name>` | 限定单个函数（**可重复**；有手写根时可命名下游派生目标） |
| `--all` | emit 所有合格函数 |
| `--dry-run` | 打印 unified diff 而不写盘 |
| `--exit-on-diff` | 搭配 `--emit --dry-run`：diff 非空时退出 `1` |
| `--from <paths…>` | 使用处证据，供域投影 |
| `--json` | **打印 / `--draft` / `--emit`** 的机器面：顶层恒为 JSON **数组**（每个输入一个元素）。`--draft` 元素是 `{ file, draftPath, draftSource, diff, entries[] }`，`--emit` 元素是 `{ file, sidecar, changed, written, skipped[], issues[], diff? }`，打印元素是 `{ file, entries[] }`（AI4） |

**示例：**

```bash
nudo contract calc.js
nudo contract --draft double.js --write
nudo contract --from-dts ./my-pkg/src/index.ts
nudo contract --emit lib.js --fn add2
```

生成段注释形式：

```js
// @generated by nudo — do not edit; regenerate with `nudo contract --emit`
```

手写绑定始终优先；emit 拒绝覆盖（`nudo:contract-name-clash`）。证据未变时重跑 emit 是 no-op。

**退出码：**

| 码 | 含义 |
|----|------|
| `0` | 成功 |
| `1` | 用法 / IO 错误；或 `--exit-on-diff` 且将写盘有 diff |

---

### nudo export

把 Abs 投影为生态产物。CLI 上 `.d.ts` / guard / schema 投影的**唯一**路径。

```bash
nudo export <path> [--format dts|guard|schema|standard|all] [--dialect zod] [--out dir]
```

**选项：**

| 选项 | 说明 |
|------|------|
| `--format` | `dts`（默认）\| `guard` \| `schema` \| `standard` \| `all` |
| `--dialect` | schema dialect；当前为 `zod`。仅对 `schema` / `all` 有意义 |
| `--out <dir>` | 把产物写入该目录，而非 stdout |
| `--dts-authority <auto\|tsc\|nudo>` | `dts` / `all` 的声明文本来源（默认 `auto`）。`auto`：TypeScript 输入（`.ts` / `.mts` / `.cts`）⇒ TypeScript 编译器的声明发射（沿用最近的 `tsconfig.json`：编译选项与它包含的声明文件），按导出面裁剪（没有任何导出声明引用的声明、以及裁剪后不再被引用的 import 被剔除），nudo 证据（`@throws`）以 JSDoc 叠加；JavaScript 输入 ⇒ nudo 推断，不变。`tsc` / `nudo` 强制走单一通道。TS 家族输入仍由 nudo 推断即**回落**：stderr 打 `dts authority: nudo — <原因>`，`--out` 产物多一行台账（见下） |
| `--dts-gate <on\|off>` | TS 家族输入由 nudo 推断出的 `.d.ts` 的有效性闸门（默认 `on`）：进程内按 TypeScript strict 模式、沿用最近 `tsconfig.json` 的类型口径（`lib` / `types` / `paths` 与它包含的声明文件）自编译；工程配置自身的错误不拦。有 error 时 `--out` 不落这份 `.d.ts`（其余产物面照写），每条 error 以 `nudo:dts-invalid <file>(l,c): TSxxxx: …` 上屏，退出码 `1`；stdout 模式照常打印文本。`off` 关闭闸门。源文件本身有类型错误时，tsc 发射的声明文本也过同一道门（编译器会把没解析的名字写进声明），`fix:` 行如实点名它是 tsc 发射的产物而非 nudo 推断的。从输入文件所在目录解析不到 `typescript` 时闸门跳过并给提示。JavaScript 输入完全不加载 `typescript` |
| `--json` | 机器面，替代文本产物：`{ file, format, dtsAuthority, dtsAuthorityReason?, dtsValidity?, written? }`。`dtsAuthority` 为 `tsc` 或 `nudo`；`dtsAuthorityReason` 只在回落时出现；`dtsValidity` 为 `{ ok, diagnostics }` 或 `{ skipped, diagnostics: [] }`；`written` 列出 `--out` 下写出的文件。不带 `--out` 时只对 `--format dts` 有效（其余格式的文本不进文档）；带 `--out` 时对每种格式都适用 |

**格式：**

| 格式 | 产物 |
|------|------|
| `dts` | TypeScript 声明 —— 每函数一条拓宽签名；case 精度保留在 JSDoc |
| `guard` | 运行时类型守卫（有无损 Abs 路径时优先） |
| `schema` | `--dialect` 对应的 zod JS 模块 → `*.nudo.schema.<dialect>.ts` |
| `standard` | Standard Schema v1 模块（`~standard`，vendor `nudo`）→ `<fn>.nudo.standard.ts` |
| `all` | dts + guard + schema + standard |

可表达的 Abs pred（`gt/ge/lt/le`、`int`、字符串长度）会进入 schema；符号 pred 落在基类型上并在 `dropped preds` 注释列出。`standard` 在运行时 `validate` 中执法同一 refinement 集合——仍是单向投影，**CI 门禁仍是 `nudo check`**。

`.d.ts` / schema 是 Abs 的单向有损投影。export 不接受 `--watch`。

**dts 权威台账。** `--format dts` / `all` 对 TS 家族输入回落到 nudo 推断时，`--out` 写出的文件在 `// nudo-export-module:` marker 行之后带 `// nudo:dts-authority nudo — <原因>`；stdout 模式只在 stderr 报同一原因（`dts authority: nudo — <原因>`），文本照原样打印，所以 `--dts-authority nudo` 打出的就是切换权威之前 nudo 推断的结果。原因：`requested by --dts-authority nudo` · `typescript not resolvable` · `commonjs-style typescript input`（TypeScript 文件里的 `module.exports = …` / `exports.name = …`）· `export surface not recognized by nudo: <names>` · `emit failed: …`（没有可信的声明发射，例如源码有语法错误）· `javascript input`（对 JavaScript 文件请求 `tsc`）。`auto` 下的 JavaScript 输入不加载 `typescript`、不留台账——输出逐字节不变。`typescript` 是可选的 peer 依赖：先从被分析文件所在目录解析（项目自带的编译器），解析不到再从 nudojs 自身的安装位置解析；包在但加载失败按 `typescript not resolvable` 处理，不会换用别处的那份。

**示例：**

```bash
nudo export src/user.js --format schema --dialect zod
nudo export src/user.js --format standard --out dist
nudo export src/user.js --format dts --out dist/types
nudo export src/api.js --format all --out dist
```

**退出码：**

| 码 | 含义 |
|----|------|
| `0` | 成功 |
| `1` | 用法 / IO 错误；也包括 dts 有效性闸门拒绝了 nudo 推断的 `.d.ts`（仅 TS 家族输入） |

---

### nudo health

健康检查：分析错误与调用点固化漂移。

```bash
nudo health [paths...] [--watch] [--from <paths...>] [--capabilities strict|trusted] [--json]
```

**选项：**

| 选项 | 说明 |
|------|------|
| `--watch` | 变更时重跑 |
| `--from <paths…>` | 使用处文件；health 重跑与 `test --freeze=update` 相同的重新固化链路，生成 `call@` 指令会变化时报告漂移 |
| `--capabilities strict\|trusted` | 不可信源码的能力策略（默认 `strict`）：有副作用的宿主全局与 `node:` 模块被隐藏（`nudo:capability-denied`）；`trusted` 恢复旧表面。不是沙箱 |
| `--json` | 结构化健康报告 |

**示例：**

```bash
nudo health src/ --from tests/
```

```text
src/lib.js
  · 1 function(s)
  ✗ drift: 3 witness directive(s) changed (+2 new, -1 removed) — refresh: nudo test src/lib.js --from tests/ --freeze=update

Summary: 1 file(s) · 3 case drift · 0 contract drift · 0 error(s) · 0 uncovered function(s) · 0 unknown signature(s) · 0 #widened witness(es)
Result: FAIL (drift or errors found)
```

> `case drift` 计**发生变化的见证指令条数**（`added + removed`）对所有文件求和 ——
> 与每文件那行 `drift: N witness directive(s) changed` 同量纲。
> 精度计数（`unknown signature(s)` / `#widened witness(es)`）仅为信息性指标 ——
> 不影响退出码。

**退出码：**

| 码 | 含义 |
|----|------|
| `0` | 无漂移、无分析错误 |
| `1` | 漂移或分析错误（uncovered 函数仅为信息级） |

---

### nudo migrate

单向 TS 退役之门：审计 → 剥离注解 → 用 `nudo check` 门禁 → 退役 `tsc`。共存只是迁移战术，出口是 `retire`。

```bash
nudo migrate <status|strip|verify|retire> [paths...] [options]
```

| 动作 | 用途 |
|------|------|
| `status <pkg-or-dir>` | 审计 `.ts`/`.tsx` 数量、`tsconfig`、`typescript` 依赖、`tsc` 脚本、**workflow tsc 行**与 **blocker** |
| `strip <paths...>` | `.ts` → `.js`（剥离类型注解；运行时不变）。默认 dry-run |
| `verify <paths...>` | 在 JS 面上运行 `nudo check` —— retire 前必须通过 |
| `retire <pkg-or-dir>` | 移除 `typescript` 依赖，`tsc` 脚本改写为 `nudo check`，改写 `.github/workflows` 的 tsc 行，写入 `.nudo/migrate-retired.json` |
| `retire --all` | 仍带 `tsc` / `typescript` 的所有 workspace 包（monorepo 批量） |

**选项：**

| 选项 | 说明 |
|------|------|
| `strip --write` | 把剥离后的 `.js` 写到源文件旁（默认 dry-run 打印） |
| `strip --no-draft` | 跳过尽力而为的侧车草稿（`--write` 时草稿默认开启） |
| `strip --backup` | 写盘后把原 `.ts` 重命名为 `.ts.bak` |
| `verify --with-tsc` | 同时对 `.ts` 输入跑 `tsc --noEmit` 基线（仅迁移双跑期） |
| `retire --dry-run` | 只打印改写计划，不动 `package.json` / workflows |
| `retire --all` | 批量处理仍带 tsc/typescript 的所有 workspace 包 |
| `retire --no-workflows` | 保持 `.github/workflows` 不动 |
| `--json` | 机器可读输出 |

用 [`contract --from-dts`](#nudo-contract) 把注解转换为可审阅契约（`@nudo:draft` 被接受进 `*.nudo.js` 前**不**执法）。

样本：[`docs/examples/migrate/`](https://github.com/nudojs/nudo/tree/main/docs/examples/migrate) · [`docs/examples/retire-real/`](https://github.com/nudojs/nudo/tree/main/docs/examples/retire-real)。走读：[从 TypeScript 迁移](../guides/migrating-from-typescript.md)。

**退出码：**

| 码 | 含义 |
|----|------|
| `0` | 动作完成（含 dry-run） |
| `1` | 用法 / IO 错误；`verify` 随 `nudo check` 失败而失败 |

### nudo init

```text
nudo init [path]
```

setup 动词（对齐 `tsc` 的 `init` 命令心智）：向最近的 `package.json` 写入 adoption 基线 —— `"nudo": { "check": { "profile": "adoption" } }`（L2 入口 may-throw 降为 warning；L1 契约违例仍是 `error`）。

幂等：`package.json` 已有 `nudo` 键时只打印当前配置、不写盘；**形状非法**的 `nudo` 值（null / 标量 / 数组）被替换成基线并告警；祖先**可继承**的 `nudo` 配置不被遮蔽（拒绝写盘）；workspace / 容器根不被越界写入（拒绝写盘）。

**显式**指向容器根的 `nudo init <容器根>` 会写入基线并给作用域告警（该 `nudo` 键对下层所有包生效）；只有「从子目录越界写」才拒绝。

**退出码：** 成功与幂等重跑 `0`；用法 / IO 错误（找不到 `package.json`、JSON 非法、遮蔽祖先可继承配置、越界写 workspace / 容器根）`1`。

---

## JSON 输出

`check --json` 与 `test --json` 是机器可读面。

- **check --json** —— 签名（含 `any` 入口参数与 throws）、诊断码（如 `nudo:entry-may-throw`）、汇总计数、**`budget`**（call/fork 用量 + `truncated`）、逐 issue 的 **`actions[]`**（结构化下一步：`draft` / `relax` / `callsite` / `assume` / `mock` / …，可附可执行 `command`）。
- **test --json** —— 逐函数用例（`entry@` / `call@` / 指令）、`assertions` 摘要（`passed`/`failed`/`unchecked`）、诊断、可选 Abs intension 块；声明断言失败仍 exit 1。
- **check --json 文件数** —— 单文件输出裸 `CheckJson`；多文件（或展开为多个文件的目录）输出 **`CheckJsonMulti`** 信封：`kind:"multi"`、聚合 `summary`（追加 `files`、可选 `budgetTruncated`），以及逐文件 `CheckJson` 的 `reports[]`。`test --json` 仍仅支持单文件（`--json requires a single file`）。

---

## 退出码汇总

| 命令 | exit `1` |
|------|----------|
| `check` | 任一 error 级诊断（L1 或未 ignore 的 L2） |
| `test` | 任一**声明**断言失败 |
| `contract` / `export`（只读） | 用法 / IO 错误 |
| `contract --emit --exit-on-diff` | 将写盘且有 diff |
| `health` | 漂移或分析错误 |
| `migrate verify` | 目标上 `nudo check` 失败 |
| `migrate`（其余） | 用法 / IO 错误 |

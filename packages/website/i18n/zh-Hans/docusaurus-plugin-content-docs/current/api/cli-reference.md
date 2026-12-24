---
description: "nudo CLI 参考 —— check、test、contract、export、health、init 的参数、选项、输出格式与退出码。"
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
| [`nudo contract`](#nudo-contract) | 打印 / draft / emit 有效契约 —— `[handwritten]` / `[generated]` / `[implicit]` 分层；报告覆盖率（`--coverage`） |
| [`nudo export`](#nudo-export) | 把 Abs 投影为 `dts` 声明与运行时校验器（`guard` / `schema` / `standard`） |
| [`nudo health`](#nudo-health) | 健康检查：分析错误、调用点固化漂移 |
| [`nudo init`](#nudo-init) | setup：向 `package.json` 写入 near-strict 基线 nudo 配置（幂等）；显式 opt-in 维护 `nudo.env` / 项目侧 React 宿主模型 |

观察 = `check` 签名 + `test` 用例报告 + IDE hover。

**观察层：** `check` / `test`。**契约层：** `contract` + `check`。**生态：** `export`。**Setup：** `init`。

---

### nudo check

门禁契约（L1）与入口 throws（L2）。成功时也打印 signatures。

```bash
nudo check <paths...> [options]
```

**参数：**

| 参数 | 说明 |
|------|------|
| `<paths...>` | 一个或多个 `.js` / `.mjs` / `.ts` 文件或目录（递归扫描；排除 `.d.ts`）。TS 注解在解析层剥离并被分析忽略（按 JS 语义分析）；注解只在显式路径读取（`contract --from-dts`、tsc dts 权威、编辑器展示）。 |

**选项：**

| 选项 | 说明 |
|------|------|
| `--watch` / `-w` | 变更时重跑（旗标，不是动词） |
| `--isolated` | 在 Node 权限模型的隔离子进程中执行本次检查：只读文件系统（禁止写盘）、禁止网络/子进程/addons/WASI/inspector/FFI（构建后的 CLI 同时禁止 worker 线程）、仅传白名单环境（不回传缓存/签名密钥）、磁盘缓存关闭。拒绝 `--watch` / `--fix` / `--write` / `--only` / `--dry-run` / `--gitlab`。要求 Node 权限模型支持网络拒绝（`--allow-net`，Node 25+）；不支持的运行时 fail-closed。宿主文件仍可读（只读、不是隐藏秘密的监牢）——只在无密钥的一次性 runner 上运行 |
| `--json` | 结构化诊断 + 签名 —— `CheckJson`（1 文件）或 `CheckJsonMulti` 信封（N 文件）；不能与 `--abs` 组合。每条 issue 可带 `actions[]`（结构化下一步；命令以该文件为目标 —— 见 [Agent API](./agent.md#nudo-check)）。 |
| `--quiet` | 压制 signatures 表 —— issues + summary + 门禁退出码不变；干净文件只打一行摘要。仅人类文本面（`--json` / `--gitlab` 机器契约不受影响） |
| `--summary` | 紧凑成功/摘要输出：干净批次只打一行聚合摘要（`nudo check  N files  OK  E error · W warning · I info · F fn`）；单文件干净运行与 `--quiet` 同形；带 warning/info/error 的批次只对受影响文件打紧凑 issues + summary（无 signatures 表），最后打聚合摘要（路径/语法/装配错误仍可见并把批次标为 `FAILED`）。搭配 `--json`：输出紧凑的 `kind:"summary"` 信封而非完整 `CheckJson`/`CheckJsonMulti` 载荷。退出码与门禁语义不变。与 `--abs`、`--watch`、`--explain-unknown`、`--fix`、`--what-if` 互斥（usage error）；允许 `--verbose`（仅展开 issue 细节）；`--gitlab` 输出不变；`--gha` 注解仍发出；与 `--quiet` 同时给出时 `--summary` 生效。紧凑机器形状见 [JSON 输出](#json-output) |
| `--lint` | 从 Abs 签名派生类型 lint 告警：`nudo:lint-unconstrained-param` 标出每个仍为 `any` 的导出形参，`nudo:lint-unknown-inference` 标出形参/返回位含推导失败 `unknown` 的签名。告警不改变门禁退出码，未传旗标时零产出；仅本轮报告可见，不写入检查缓存 |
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
| `--profile adoption\|near-strict\|strict` | 门禁 profile（默认 `strict`）。`near-strict` = 有显式契约（侧车 `fn(...)` / `@nudo:contract` / `@nudo:throws`）的入口 L2 entry may-throw 保持 error、未约束入口降为 warning（`nudo:module-throw` 仍为 error）；`adoption` = 所有入口 L2 entry may-throw 降为 warning；L1 仍为 error。显式 `--entry-throws` 值覆盖 profile |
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

# 紧凑摘要输出：干净批次一行聚合摘要，否则只打受影响报告
nudo check src/ --summary
# --json --summary：紧凑 kind:"summary" 文档（仅保留受影响报告）
nudo check src/ --json --summary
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
| `--json` | 结构化用例报告（单文件：`CaseJson`；多文件：`CaseJsonMulti`；不能与 `--abs` 或 `--freeze` 组合）。带 `code` 的 `diagnostics[]` 条目可带 `actions[]`（与 `check --json` 同一枚举、同一来源）。 |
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
nudo contract --from-dts <paths...> [--write] [--dry-run] [--force] [--json]
nudo contract --accept <draft...> [--write] [--dry-run] [--force] [--json]
nudo contract --coverage <paths...> [--min-coverage <percent>] [--json]
nudo contract --lint <paths...> [--json]
nudo contract --format <paths...> [--write] [--json]
nudo contract --template <kind> [--json]
nudo contract --api-docs <paths...> [--out <file>] [--json]
nudo contract --registry <paths...> [--out <file>] [--trusted] [--json]
nudo contract --api-hash <*.nudo.js...> [--trusted] [--json]
nudo contract <next.nudo.js> --api-diff <base.nudo.js> [--fail-on-breaking] [--trusted] [--json]
nudo contract --health [pkgDir] [--trusted] [--json]
nudo contract --sign <file> --key-id <id> --key <private.pem> [--json]
```

**分层：**

- `[handwritten]` —— 源码 `@nudo:contract` / 侧车绑定（产品术语：**contract**）
- `[generated]` —— 固化的 `@generated` 侧车段
- `[implicit]` —— 调用点推断

**逃生标记。** 手写侧车绑定可以让一个函数退出函数体分析：`export const f = { skip: true }` 保留声明与义务但跳过 `f` 的函数体分析；`export const g = { opaque: true }` 在转译期用声明值整体替换声明。两者都接受可选的 `returns: <constraint>`（默认：`skip` → `any`，`opaque` → `unknown`）；类方法通过类绑定标记（`export const C = { m: { skip: true } }`），同一绑定上同时写 `skip` + `opaque` 是错误（`nudo:contract-load`）。被标记的函数在参数列表后打印 `[skip]` / `[opaque]` 徽标，其 `--json` 条目带 `"escape": "skip"` / `"escape": "opaque"`。逃生标记也接受 `deprecated: true | "<reason>"`（`fn(..., { deprecated })` 等价于 `.deprecated(reason?)`），会打印 `[deprecated]` / `[deprecated: reason]`、传播到 `.d.ts` `@deprecated` JSDoc、包 API hash 与 `nudo check` 调用点告警。源码形态 `@nudo:skip` / `// @nudo:opaque` 不产生徽标——见 [指令](../concepts/directives.md#escape-markers)。

**选项：**

| 选项 | 说明 |
|------|------|
| `--emit` | 把推断域固化为侧车 `@generated` 段 |
| `--draft` | 从已有逻辑生成可审阅契约草稿（代码优先 / 迁移） |
| `--from-dts` | 把 TypeScript `.d.ts` / `.d.mts` / `.d.cts` 声明、带注解的 `.ts` / `.mts` / `.cts` 源、目录或 npm 包类型（位置参数 `<paths...>`）逆向为可审阅的 `@nudo:draft`（`*.nudo.draft.ts`，写在声明/TS 源旁边；JS 运行时输入解析其 `.d.ts` / `.d.mts` / `.d.cts` 兄弟）。**不执法** —— 审阅后用 `--accept --write` 提升到运行时模块的侧车（TS 模块旁 `*.nudo.ts`、JS 模块旁 `*.nudo.js`）后才生效 —— 见[从 TypeScript 迁移](../guides/migrating-from-typescript.md) |
| `--accept` | 把已审阅的 `*.nudo.draft.js` / `*.nudo.draft.ts` 草稿（由 `--from-dts` 写出）提升为正式侧车（`x.nudo.draft.js` → `x.nudo.js`）。默认预览；`--write` 校验后原子写入；既有目标除非 `--force` 否则拒绝（force 不绕过校验）。绝不修改源码、草稿或 `package.json`；与其它契约模式及旗标互斥。`--json` 输出单个 `{ ok, dryRun, force, items[], pathErrors?, targetErrors? }` 对象。 |
| `--coverage` | 报告导出可调用契约覆盖率（`nudo contract` 暴露的函数及类/对象方法）：`handwritten`/`generated` 计为已覆盖，`implicit` 为未覆盖；本地辅助函数不计入。没有导出可调用条目的文件报告 `total: 0` 与 `100%`。侧车装载诊断仍以 exit `1` 失败；与其它 contract 模式及 `--from`/`--trusted` 互斥。 `diagnostics[]` 条目带 `actions[]`。 |
| `--min-coverage <percent>` | 搭配 `--coverage`：聚合覆盖率低于 `<percent>`（0–100）时 exit `1`。 |
| `--lint` | 报告契约装载/绑定/表面错误（额外形参、矛盾/不可判定合取）以及目标 `*.nudo.js` / `*.nudo.ts` 侧车的生成段元数据漂移。样式发现使用 `nudo:contract-lint`（退出 `1`）；规范元数据用 `--format` 修复，缺失/陈旧元数据用 `--emit`。只读；与其它 contract 模式及 `--from`/`--trusted` 互斥。`--json` 输出单个 `{ ok, summary, files[], pathErrors?, targetErrors? }` 对象。 每条诊断带 `actions[]`（与 `check --json` 同一枚举；命令以信封文件为目标）与 `fix`（主要动作的文本形式）。 |
| `--format` | 规范化侧车里的生成段段头与 `// source:` / `// evidence:` / `// derived-from:` 元数据行。默认仅预览（unified diff，仅格式将变化时退出 `0`）；`--write` 原子写入。手写代码、约束表达式、注释、BOM 与行尾保持不变；缺失元数据绝不发明；不可解析侧车以 `nudo:contract-load` fail-closed。与其它 contract 模式互斥；可与 `--write`、`--json` 同用。 |
| `--template <kind>` | 向 stdout 输出官方起步模板（`fn` / `shapes` / `klass` / `package` / `directive`）；`--json` 输出单个 `{ ok, kind, summary, filename, source }` 对象。不能与其它契约模式或位置参数组合。 |
| `--api-docs` | 从导出契约表面条目生成确定性 Markdown API 文档（省略本地辅助函数；仍包含 `implicit` 条目并标注）。只读；与其它契约模式、`--from`、`--fn`、`--all`、`--write`、`--force`、`--dry-run`、`--exit-on-diff` 及治理旗标互斥。路径错误、侧车装载/绑定/分析错误及不可满足（`nudo:contract-conflict`）的导出契约均 fail-closed（退出 `1`，不写 `--out`）。`--json` 输出单个 `{ ok, files[], out?, written?, pathErrors?, targetErrors?, diagnostics? }` 对象。 |
| `--out <file>` | 搭配 `--api-docs` 或 `--registry`：把产物原子写入 `<file>`（自动创建父目录）而不是 stdout。`--api-docs` 为 Markdown；`--registry` 为规范 JSON。错误/警告仍走 stderr（或 JSON `diagnostics[]`）；命令失败时不写入任何内容。 |
| `--registry` | 包治理模式：从包目录（或其 `package.json`）与显式 `*.nudo.js` / `*.nudo.mjs` 文件构建确定性 JSON 契约注册表（`nudo-contract-registry-v1`）。包输入走共享 manifest 扫描（`nudo.contracts` / `exports.nudo`、`files`、`nudo.contractApiHashes`），因此缺失/非法 manifest、加载错误与期望 hash 不匹配均 fail-closed；显式文件在可读时附带最近包的 name/version。条目按 file/subpath 排序，字段含 `package`、`version`、`subpath`、`source`、`apiHash`、`declaredApiHash` / `apiHashMatches`（manifest 输入）、`fingerprint` 以及逐导出 `{ exportName, kind, hash, display, deprecation? }`。默认仅受限运行时；`--trusted` 允许可信侧车 JS 回退。`--json` 输出 `{ ok, schema, entries[], out?, written?, pathErrors?, diagnostics? }`（诊断带结构化 `actions[]`）；`--out <file>` 仅在 `ok` 时原子写入 `{ schema, entries }`。只读：绝不修改 `package.json` 或契约文件。 |
| `--write` | 搭配 `--draft` / `--from-dts`：写入草稿（`--draft` 的 JS 源写 `*.nudo.draft.js`，TS 源与 `--from-dts` 写 `*.nudo.draft.ts`）。搭配 `--from-dts` 时，草稿写在**源声明/TS 文件旁边**（不是当前目录），且**内容不同的既有草稿绝不被静默覆盖** —— 命令报错并退出 `1`。搭配 `--format`：把规范化的生成元数据原子写入侧车（默认仅预览）。搭配 `--accept`：校验并写入提升后的侧车（默认仅预览）。 |
| `--force` | 搭配 `--from-dts --write`：覆盖内容不同的既有**机器原稿**（与 `NUDO_DRAFT_FORCE=1` 同一逃生口）。**人工改过的草稿永不覆盖** —— 请手工合并或删掉后重新生成（exit `1`）。搭配 `--accept` + `--write`：在草稿校验通过后覆盖既有目标。 |
| `--fn <name>` | 限定单个函数（**可重复**；有手写根时可命名下游派生目标） |
| `--all` | emit 所有合格函数 |
| `--dry-run` | 打印 unified diff 而不写盘 |
| `--exit-on-diff` | 搭配 `--emit --dry-run`：diff 非空时退出 `1` |
| `--from <paths…>` | 使用处证据，供域投影 |
| `--api-hash` | 包治理模式：为显式 `*.nudo.js` / `*.nudo.mjs` 计算确定性 `sha256:<hex>` API hash（`nudo-package-api-v1`）。默认仅受限运行时；`--trusted` 允许可信侧车 JS 回退。`--json` 输出 `{ file, algorithm, hash, entries[] }` / `{ file, errors[] }` 数组；条目在导出标记 `.deprecated(reason?)` 时包含 `deprecation: { reason? }` 与 display 后缀 `[deprecated: …]`。 |
| `--api-diff <base>` | 包治理模式：把唯一目标契约路径与基线 `<base>` 比对。新增导出为 `compatible`；删除与任何变化导出保守标为 `breaking`。`--fail-on-breaking` 在破坏性变更时 exit `1`。`--json` 输出 diff 报告（或 `{ errors[] }`），每个 change 与顶层都带 `actions[]`：破坏性变更（删除/变化）加 `callsite` 动作（`hint` = 导出名），每项变化都带 `emit` 动作运行 `nudo contract --api-hash <target>`。 |
| `--health` | 包治理模式：检查包目录（默认 `.`，也接受 `package.json` 路径）的包契约健康度：manifest 入口、契约加载、`nudo.contractApiHashes` 校验、派生 API hash、弃用导出（`deprecations[]` + 不挡门禁的 `nudo:contract-deprecated` info 诊断）。无契约声明仅发不挡门禁的 `nudo:contract-missing` info；加载/版本错误 exit `1`。默认仅受限运行时；`--trusted` 显式允许可信 JS 回退。 `diagnostics[]` 条目带 `actions[]`（缺失 → `draft`，hash 漂移 → `nudo contract --api-hash <contract>`）。 |
| `--sign <file>` | 包治理模式：用 Ed25519 签一个 manifest 声明的 `*.nudo.js` / `*.nudo.mjs` 契约文件（必须同时给 `--key-id` 与 `--key`）。签名载荷绑定 manifest 当前的 `nudo.contractApiHashes[subpath]`（无则 null）——签名前先用 `--api-hash` 更新该 hash。打印 `nudo.contractSignatures[subpath]` 声明，不修改 `package.json`；`--json` 输出 `{ file, package, version, subpath, keyId, signature, payloadHash }`。拒绝与 `--trusted`、额外位置路径或其它模式旗标组合。用 `openssl genpkey -algorithm ED25519 -out release.pem` + `openssl pkey -in release.pem -pubout` 生成密钥；私钥留在仓库外。 |
| `--key-id <id>` | 搭配 `--sign`：写进 manifest 签名声明的信任 key id（消费者在 `nudo.packageContractTrust.keys` 固定其公钥）。 |
| `--key <path>` | 搭配 `--sign`：Ed25519 PKCS8 私钥 PEM 路径。不会打印；公钥放进消费者 trust 配置。 |
| `--trusted` | 搭配 `--api-hash` / `--api-diff` / `--health` / `--registry`：受限运行时失败后允许可信侧车 JS 回退（本地显式/已审阅包检查；非沙箱）。 |
| `--fail-on-breaking` | 搭配 `--api-diff`：报告破坏性变更时 exit `1`。 |
| `--json` | **打印 / `--draft` / `--emit` / `--from-dts` / `--accept` / `--coverage` / `--lint` / `--format` / 治理模式** 的机器面：打印/draft/emit/from-dts/`--api-hash` 顶层恒为 JSON **数组**（每个输入一个元素）；`--coverage` 输出单个覆盖率报告对象；`--lint` 输出单个 `{ ok, summary, files[], pathErrors?, targetErrors? }` 对象；`--accept` 输出单个 `{ ok, dryRun, force, items[], pathErrors?, targetErrors? }` 对象；`--format` 输出单个 `{ ok, changed, written, files[], pathErrors?, targetErrors? }` 对象；`--api-docs` 输出单个 `{ ok, files[], out?, written?, pathErrors?, targetErrors?, diagnostics? }` 对象；`--registry` 输出单个 `{ ok, schema, entries[], out?, written?, pathErrors?, diagnostics? }` 对象；`--sign` 输出单个 `{ file, package, version, subpath, keyId, signature, payloadHash }` 对象（或 `{ errors[] }`）。`--draft` 元素是 `{ file, draftPath, draftSource, diff, entries[] }`，`--emit` 元素是 `{ file, sidecar, changed, written, skipped[], issues[], diff? }`，打印元素是 `{ file, entries[] }`（AI4），`--from-dts` 元素是 `{ file, files[], inputs[], label, draftPath, draftSource, diff, stats, exports[], acceptTargets[], requested, dryRun, changed, draftable, written, wouldWrite?, refused?, errors? }`；路径/用法错误进 `pathErrors[]`。`--api-hash` 输出 `{ file, algorithm, hash, entries[] }` 数组；`--api-diff` 输出 `{ baseFile, nextFile, algorithm, baseHash, nextHash, compatible, added, removed, changed, changes[] }`；`--health` 输出健康报告对象。 |

**示例：**

```bash
nudo contract calc.js
nudo contract --draft double.js --write
nudo contract --from-dts ./my-pkg/src/index.ts
nudo contract --accept src/lib.nudo.draft.js --write
nudo contract --coverage src/ --min-coverage 80 --json
nudo contract --lint src/ --json
nudo contract --format src/ --write --json
nudo contract --template fn > api.nudo.js
nudo contract --api-docs src/lib.js --out docs/API.md
nudo contract --registry . --out contracts.json
nudo contract --emit lib.js --fn add2
nudo contract --api-hash dist/index.nudo.js
nudo contract dist/index.nudo.js --api-diff old/index.nudo.js --fail-on-breaking
nudo contract --health .
nudo contract --sign dist/index.nudo.js --key-id acme-2026 --key release.pem --json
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
| `1` | 用法 / IO 错误；或 `--exit-on-diff` 且将写盘有 diff；或 `--coverage` 侧车装载错误 / 低于 `--min-coverage`；或 `--lint` 契约/表面/样式错误；或 `--format` 侧车不可解析 / 写盘错误；或 `--api-docs` 路径/侧车/分析错误、不可满足导出契约或 `--out` 写盘错误；或 `--registry` 路径错误、manifest/加载/API hash 错误或 `--out` 写盘错误 |

---

### nudo export

把 Abs 投影为 TypeScript 声明文件（`.d.ts`）或运行时校验器模块（`guard` / `schema` / `standard`）。export 是发布投影产物的**唯一** CLI 路径；`dts` 是默认格式。

```bash
nudo export <path> [--format dts|guard|schema|standard] [--out dir] [--include-return on|off] [--dialect zod] [--brand-registry specifier] [--json]
```

**选项：**

| 选项 | 说明 |
|------|------|
| `--format` | `dts`（默认）、`guard`、`schema` 或 `standard` |
| `--include-return <on\|off>` | 对 `guard` / `schema` / `standard`：是否包含返回校验器/schema 与返回诊断（默认 `on`，`off` 跳过）；对 `dts` 为用法错误 |
| `--dialect <zod>` | `--format schema` 的 schema dialect：`zod`（默认且唯一支持）；未知值或非 schema 格式为用法错误 |
| `--brand-registry <specifier>` | 对 `guard` / `schema` / `standard`：导出谓词函数（`(v) => boolean`，按契约 brand 名索引）的模块 specifier。非标准 `brand(name, ...)` 名字随之在运行时按名解析（生成模块 import 该注册表为 `__nudoBrands`，只含 brand 名字、不含 JS）；未配置注册表、缺导出或谓词抛错都 fail-closed。对 `dts` 或空 specifier 为用法错误 |
| `--out <dir>` | 把产物写入该目录，而非 stdout：`dts` → `<stem>.d.ts`；校验器格式 → 成对的 `<stem>.nudo.guard.js` + 兄弟 `<stem>.nudo.guard.d.ts`（`schema` / `standard` 同构） |
| `--dts-authority <auto\|tsc\|nudo>` | `dts` 的声明文本来源（默认 `auto`）。`auto`：TS 家族输入（`.ts` / `.mts` / `.cts`）⇒ TypeScript 编译器的声明发射（沿用最近的 `tsconfig.json`：编译选项与它包含的声明文件），按导出面裁剪（没有任何导出声明引用的声明、以及裁剪后不再被引用的 import 被剔除），nudo 证据（`@throws`）以 JSDoc 叠加；JavaScript 输入 ⇒ nudo 推断，不变。`tsc` / `nudo` 强制走单一通道。对 TS 家族输入，nudo 通道是**回落**：仅当你显式要求（`--dts-authority nudo`）、输入是 CJS 风格的 TypeScript（`module.exports = …` / `exports.name = …`）时启用；它只发布 Abs 观测到的声明（不镜像 `interface` / `type` / `enum` / `namespace` / 重载），并点名它未发布的 TypeScript 专有导出。`auto` / `tsc` 下该通道是 fail-closed：`typescript` 解析不到或声明发射失败时不写任何文件，命令 exit `1` |
| `--dts-gate <on\|off>` | nudo 通道 `.d.ts` 的有效性闸门（默认 `on`）——包括所有 JavaScript 输入，以及落入 nudo 通道的 TS 家族输入（显式请求 / CJS 风格）：进程内按 TypeScript strict 模式、沿用最近 `tsconfig.json` 的类型口径（`lib` / `types` / `paths` 与它包含的声明文件）自编译；工程配置自身的错误不拦。有 error 时 `--out` 不落这份 `.d.ts`（不写任何产物），每条 error 以 `nudo:dts-invalid <file>(l,c): TSxxxx: …` 上屏，退出码 `1`；stdout 模式照常打印文本。`off` 关闭闸门。源文件本身有类型错误时，tsc 发射的声明文本也过同一道门（编译器会把没解析的名字写进声明），`fix:` 行如实点名它是 tsc 发射的产物而非 nudo 推断的。从输入文件所在目录（或 nudojs 自身安装位置）解析不到 `typescript` 时闸门跳过并给 `note: dts validity gate skipped — typescript not resolvable`，`.d.ts` 照常发布。JavaScript 输入只在这道闸门上加载 `typescript`（闸门开着且有 `.d.ts` 可检时） |
| `--json` | 机器面，替代文本产物：`{ file, format, dtsAuthority, dtsAuthorityReason?, dtsValidity?, unpublishedExports?, written? }`。`dtsAuthority` 为 `tsc`、`nudo` 或 `failed`；`dtsAuthorityReason` 在回落与失败时都出现；`unpublishedExports` 列出 nudo 通道未发布的 TypeScript 专有导出；`dtsValidity` 为 `{ ok, diagnostics }` 或 `{ skipped, diagnostics: [] }`；`written` 列出 `--out` 下写出的文件。对校验器格式 `written` 列出运行时 `.js` 与兄弟 `.d.ts`，JS 在前。权威失败时打印 `{ file, format, dtsAuthority: "failed", dtsAuthorityReason, message, action }` 并 exit `1`。对 `guard` / `schema` / `standard`，文档为 `{ file, format, dialect?, diagnostics[], entries[], written? }`（`schema` 带 `dialect: "zod"`；诊断失败时 exit `1`、无 `written`、无产物）。`--json` 不带 `--out` 时对所有格式有效；带 `--out` 时追加写出的文件 |

**格式：**

| 格式 | 产物 |
|------|------|
| `dts` | TypeScript 声明 —— TS 家族输入用 TypeScript 编译器自己的发射（按导出面裁剪），nudo 通道则每函数一条观测签名（case 精度保留在 JSDoc） |
| `guard` | 零 import ESM 运行时校验器 —— `validate<Ident>` / `is<Ident>` / `assert<Ident>` 及返回版（除非 `--include-return off`）；不支持的 entry fail-closed 并产生诊断 |
| `schema` | zod ESM 模块 —— `import { z } from "zod";`、`<Ident>Args` / `<Ident>Return`；`zod` v4 运行时由消费方提供（`zod@^4`，测试使用 `^4.6.7`）；不支持的 entry 变 `z.never()` 并产生诊断 |
| `standard` | 零 import ESM Standard Schema v1 对象 —— `<Ident>Args` / `<Ident>Return` 带 `~standard`；不支持的 entry fail-closed 并产生诊断 |

nudo 通道的 `.d.ts` 是 Abs 的单向有损投影（不会比它替代的注解更精确）。tsc 通道的 `.d.ts` 是编译器自己的声明文本，不是 Abs 投影。export 不接受 `--watch`。

包契约输入（`*.nudo.js` / `*.nudo.mjs`）经包契约加载器（先受限 AST 运行时；本地 CLI 显式文件失败后回退可信侧车 JS）并复用同一 dts 契约面/发射器：`fn()` 参数/返回（可选、rest、overload 逐臂、bind/ref、readonly 字段、record/index、tuple、eff、brand 既有降级）、值约束（`export declare const`）、escape marker（`...args: unknown[]`）与 default 导出；re-export 按公共导出名扁平化。`--out` 的 stem 去掉 `.nudo`（`api.nudo.js` → `api.d.ts`）。`klass(...)` 发射 `declare class`；普通对象袋递归投影为对象类型（不猜测类）。非约束值/非法对象袋以 `nudo:contract-not-projectable` fail-closed；加载/语法/非法 marker/非法 `klass` 形态为 `nudo:contract-load`；诊断非空时不输出声明且不落盘。

**校验器投影。** `guard`、`schema` 与 `standard` 消费与 `dts` 相同的语义入口层，输出 ESM 源码模块：`guard` 导出 `validate<Ident>` / `is<Ident>` / `assert<Ident>`（零 import），`schema` 导出 zod schema（`<Ident>Args` / `<Ident>Return`；`import { z } from "zod";`），`standard` 导出 Standard Schema v1 对象（`~standard`，零 import）。`--include-return off` 会省略返回校验器/schema；`--dialect zod` 仅对 `schema` 有效。`--brand-registry <specifier>` 让非标准契约 brand 名字经消费者提供的模块解析（生成代码 import 它并按名调用谓词；不带该参数时仍 unsupported）。`--out` 成对落盘：`<stem>.nudo.guard.js` + 兄弟 `<stem>.nudo.guard.d.ts`（`schema` / `standard` 同构），两文件都带模块 marker + 生成横幅；stdout 只打印同一生成运行时模块（不含 module marker）。任何投影诊断（`guard-unsupported` / `schema-unsupported` / `standard-unsupported`，或 `*-invalid-entry`）都是 error：诊断上屏到 stderr（或进入 `--json` 文档），命令退出 `1`，不打印也不落盘任何产物。

**dts 权威。** TS 家族输入在 `auto` 下走 **TypeScript 编译器**：stderr 打 `dts authority: tsc`。**nudo 通道**是 TypeScript 的回落——仅当你显式要求（`--dts-authority nudo`）、输入是 CJS 风格的 TypeScript（TypeScript 文件里的 `module.exports = …` / `exports.name = …`）时启用——stderr 打 `dts authority: nudo — <原因>`。它只发布 Abs 观测到的声明：TypeScript 专有导出（`interface` / `type` / `enum` / `namespace` / `export =` / `export type { … }`）不进入 `.d.ts`，只在 stderr 点名；重载收敛为观测到的签名。tsc 声明里有 nudo 没观测到的值导出（如 `export import X = N.x` 这类 TypeScript 专有写法）时仍走编译器通道：`.d.ts` 保留这些声明。对于只有 interface 一种 TypeScript 专有导出的文件，提示为

```text
note: the nudo channel publishes only what it observed; TypeScript-only exports are not in the .d.ts: Opts
```

`auto` 下的 JavaScript 输入走同一通道但不给原因（对 JavaScript 文件请求 `tsc` 时原因报 `javascript input`）。

**dts 权威台账。** 对 TS 家族输入回落到 nudo 通道时，`--out` 写出的文件在 `// nudo-export-module:` marker 行之后带 `// nudo:dts-authority nudo — <原因>`；stdout 模式只在 stderr 报同一原因，文本照原样打印，所以 `--dts-authority nudo` 打出的就是切换权威之前 nudo 推断的结果。原因：`requested by --dts-authority nudo` · `commonjs-style typescript input` · `javascript input`（对 JavaScript 文件请求 `tsc`）。`auto` 下的 JavaScript 输入不留台账；声明文本不变，与其它 nudo 通道 `.d.ts` 一样过有效性闸门。`typescript` 是可选的 peer 依赖：先从被分析文件所在目录解析（项目自带的编译器），解析不到再从 nudojs 自身的安装位置解析；包在但加载失败按 `typescript not resolvable` 处理，不会换用别处的那份。

**dts 权威失败（fail-closed）。** `auto` / `tsc` 下，TS 家族输入的声明发射无法执行时 fail-closed——不写任何文件，退出码 `1`：

```text
dts authority: tsc unavailable — emit failed: TS1109: Expression expected.
action: install the `typescript` peer dependency (or run from a project that resolves it) and re-run; pass --dts-authority nudo to publish the Abs observation instead
```

`emit failed: …` 是编译器消息；peer 依赖解析不到时同一面写作 `tsc unavailable — typescript not resolvable`。`--json` 下文档为 `{ file, format, dtsAuthority: "failed", dtsAuthorityReason, message, action }`。源文件有类型错误但仍能发射不算失败：stderr 带一行 `note:`，报告类型错误条数并说明声明已照常发射；文件照写。

**示例：**

```bash
nudo export src/user.js --format dts
nudo export src/user.js --format dts --out dist/types
nudo export src/api.js --out dist/types
nudo export src/user.js --format guard --out dist/guards
nudo export src/user.js --format schema --out dist/schemas
nudo export src/user.js --format standard --json
```

**退出码：**

| 码 | 含义 |
|----|------|
| `0` | 成功 |
| `1` | 用法 / IO 错误；任何投影诊断（`guard` / `schema` / `standard` 的 unsupported 或 invalid entry —— 不打印也不落盘产物）；dts 权威失败（`dtsAuthority: "failed"`，不落盘）；或 dts 有效性闸门拒绝了 nudo 通道的 `.d.ts` |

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

### nudo init

```text
nudo init [path] [--react] [--project-env <names>] [--write-react-model <file>]
```

setup 动词（对齐 `tsc` 的 `init` 命令心智）：向最近的 `package.json` 写入 near-strict 基线 —— `"nudo": { "check": { "profile": "near-strict" } }`（有显式契约的入口 L2 entry may-throw 保持 `error`，未约束入口降为 warning；L1 契约违例仍是 `error`；`adoption` 仍是显式的全入口迁移档）。

幂等：`package.json` 已有 `nudo` 键时只打印当前配置、不写盘；**形状非法**的 `nudo` 值（null / 标量 / 数组）被替换成基线并告警；祖先**可继承**的 `nudo` 配置不被遮蔽（拒绝写盘）；workspace / 容器根不被越界写入（拒绝写盘）。

**显式**指向容器根的 `nudo init <容器根>` 会写入基线并给作用域告警（该 `nudo` 键对下层所有包生效）；只有「从子目录越界写」才拒绝。

**React/TSX 配方：** 包在任一依赖表声明 `react` 或包含 `.tsx`/`.jsx` 文件（有界扫描；跳过 `node_modules` / `dist` / `coverage`，扫描 `build`）时，init 追加只打印不写盘的配方，并点名检测到的工具链（Babel / Vite / esbuild / SWC / none）。检测到工具链时说明 `.tsx`/`.jsx` 已作为分析目标准入，并建议项目侧宿主模型（`examples/react-frontend/src/react.nudo.js`）+ `@nudo:mock-module "react"` 获得精确组件签名；未检测到时警告 `.tsx`/`.jsx` 尚不是分析目标，并指向 Babel / Vite / esbuild / SWC 配置。不会自动写 Babel 配置或宿主模型文件，除非显式 opt-in：`--project-env <names>`（逗号分隔内置预设 `es`、`web`、`node`）写入/校验 `package.json#nudo.env`，拒绝替换已有不同非空 env；`--write-react-model <file>` 在包内相对路径写入最小项目侧宿主模型模板，拒绝绝对/越界路径或已有不同内容文件。不会编辑源码。`--react` 可在无自动信号时强制打印配方（幂等路径仅显式 `--react` 时打印）。

**退出码：** 成功与幂等重跑 `0`；用法 / IO 错误（找不到 `package.json`、JSON 非法、遮蔽祖先可继承配置、越界写 workspace / 容器根、非法 `--project-env`、已有不同非空 `nudo.env` 冲突、`--write-react-model` 路径越界/已有不同内容）`1`。

---

## JSON 输出 {#json-output}

`check --json` 与 `test --json` 是机器可读面。

- **check --json** —— 签名（含 `any` 入口参数与 throws）、诊断码（如 `nudo:entry-may-throw`）、汇总计数、**`budget`**（call/fork 用量 + `truncated`）、逐 issue 的 **`actions[]`**（结构化下一步：`draft` / `relax` / `callsite` / `assume` / `mock` / …，可附可执行 `command`）。
- **test --json** —— 逐函数用例（`entry@` / `call@` / 指令）、`assertions` 摘要（`passed`/`failed`/`unchecked`）、诊断、可选 Abs intension 块；声明断言失败仍 exit 1。
- **check --json 文件数** —— 单文件输出裸 `CheckJson`；多文件（或展开为多个文件的目录）输出 **`CheckJsonMulti`** 信封：`kind:"multi"`、聚合 `summary`（追加 `files`、可选 `budgetTruncated`），以及逐文件 `CheckJson` 的 `reports[]`。
- **check --json --summary** —— 始终输出紧凑的 **`CheckJsonSummary`** 信封（单文件也是）：`version:1`、`kind:"summary"`、`ok`、`summary`（`errors`、`warnings`、`infos`、`functions`、`files`、`affectedFiles`，可选 `pathErrors` 计数、`budgetTruncated`、`degraded`）、可选 `pathErrors[]` / `targetErrors[]`（条目与完整信封相同）、可选聚合 `budget`（仅截断时），以及 `reports[]`——**只包含受影响文件**的紧凑 `CheckJson` 报告（省略 signatures 表）（`ok:false`、`issues` 非空、注入装配失败、预算截断或降级分析）——干净文件被省略，保留的报告仍带 `issues[].actions[]`、诊断、summary 与逐文件 budget（需要签名时用完整 `--json`）。`summary.files` 统计已分析的报告条目数（与 `CheckJsonMulti` 相同）；路径错误另计入 `pathErrors` / `summary.pathErrors`。仅当全部报告 ok 且无路径/target 错误或装配失败时 `ok` 才为 true；退出码与完整 `--json` 一致。`--json --summary` 的用法错误也使用 `kind:"summary"` 形状并带 `pathErrors[]`。
- **test --json 文件数** —— 单文件输出裸 `CaseJson`；多文件（或展开为多个文件的目录）输出 **`CaseJsonMulti`** 信封：`kind:"multi"`、聚合 `summary`（追加 `files`、`passed`/`failed`/`unchecked`，存在路径错误时追加 `pathErrors` 计数）、逐文件 `CaseJson` 的 `reports[]`，以及存在时的顶层 `pathErrors[]` / `targetErrors[]`。仅当全部报告 `ok` 且无路径错误时 `ok` 才为 true。

---

## 退出码汇总

| 命令 | exit `1` |
|------|----------|
| `check` | 任一 error 级诊断（L1 或未 ignore 的 L2） |
| `test` | 任一**声明**断言失败 |
| `contract` / `export`（只读） | 用法 / IO 错误；`export` 另加：dts 权威失败（fail-closed）或 nudo 通道 `.d.ts` 未过有效性闸门 |
| `contract --emit --exit-on-diff` | 将写盘且有 diff |
| `health` | 漂移或分析错误 |
| `init` | 用法 / IO 错误（找不到 `package.json`、JSON 非法、遮蔽祖先可继承配置、越界写 workspace / 容器根、非法 `--project-env`、已有不同非空 `nudo.env` 冲突、`--write-react-model` 路径越界/已有不同内容） |

---
description: "从终端驱动 Nudo —— 产品动词的任务型工作流（check / test / contract / export / health / init）。"
---

# CLI 使用指南

`nudo` CLI 在 `.js` / `.mjs` / `.ts` 上的任务型导览。通过 `npx` 使用——见[安装](../getting-started/installation.md)。**完整 flag / 退出码表：** [CLI 参考](../api/cli-reference.md)。

## 一级动词

```text
nudo — JavaScript types, computed

  nudo check <path> [--watch|-w]   # 门禁契约 + 入口 throws；打印 signatures
  nudo test <path> [--watch|-w]    # 报告全部推断用例；断言已声明期望
  nudo contract <path>             # 契约：打印 / draft / emit 侧车契约
  nudo export <path>               # 投影：.d.ts 声明与运行时校验器
  nudo health [paths]              # 体检：分析错误 + 固化漂移
  nudo init [path] [--react]       # setup：向 package.json 写入 near-strict 基线
```

观察落在 `check` / `test` 的输出与 IDE hover，不设独立观察动词。

**初始化：** `nudo init [path]` —— 向最近的 `package.json` 写入 near-strict 基线（`nudo.check.profile: "near-strict"`）。幂等：已存在 `nudo` 键时只打印、绝不覆写；**形状非法**的 `nudo` 值（null / 标量 / 数组）被替换成基线并告警；祖先 `package.json` 已有**可继承**的 `nudo` 配置时拒绝写遮蔽键（exit 1）；最近的 `package.json` 是 workspace / 容器根时拒绝越界写盘（exit 1）。**显式**指向容器根的 `nudo init <容器根>` 会写入基线并给作用域告警；只有「从子目录越界写」才拒绝。包声明 `react` 或包含 `.tsx`/`.jsx` 文件时，init 还会追加只打印不写盘的 React/TSX 配方并点名检测到的工具链（Babel / Vite / esbuild / SWC / none）：有工具链时说明 `.tsx`/`.jsx` 已准入并推荐项目侧宿主模型（`examples/react-frontend/src/react.nudo.js`）+ `@nudo:mock-module "react"`，无工具链时警告 `.tsx`/`.jsx` 尚不是分析目标。`--react` 可在无自动信号时强制打印配方。`package.json` 声明 `browser` 字段或 `exports` 含 `browser` 条件且项目未配置 `nudo.env` 时，init 还会追加只打印不写盘的 browser 环境配方：browser 入口 `/// @nudo:env web`、node 入口 `/// @nudo:env node`、适合整包时用项目级 `nudo.env`，以及 `nudo:dual-entry` 的文件作用域记录说明（绝不写配置或自动选择 env）。零配置、零指令项目里 `nudo check` 失败时会打印 `onboarding` 块指向这里。
**观察层：** `nudo check`（签名 + 门禁）。可选调试：`nudo test`（用例见证）。
**契约层：** `nudo contract` + `nudo check`。
**生态：** `nudo export`（`.d.ts` 声明与 `guard` / `schema` / `standard` 校验器）。
**Setup：** `nudo init`。

| 想知道什么 | 跑什么 |
|------------|--------|
| 入口签名 / any / unknown / throws | `nudo check <path>`（成功也打印 `signatures`） |
| 逐调用点真值 / 窄化结果 | `nudo test <path>`（打印全部 case，含合成 `call@` / `entry@`） |
| 使用处实参形态 | `nudo check` / `test` / `contract` `--from <paths…>` |
| 代数面（shape + conf；`--generalize` 附加 term/pred α） | `nudo check --abs`（或 `test --abs`） |
| 机器可读 | `nudo check --json` / `nudo test --json` |
| 交互 | IDE hover / inlay |

---

## `nudo check`

门禁契约与入口 throws。成功与失败都会打印 signatures —— **不是静默**。

```bash
nudo check <path> [--watch|-w] [--isolated] [--json] [--quiet] [--lint] [--verbose] [--abs]
           [--from paths…] [--ignore-throws names] [--entry-throws error|warning|off]
           [--profile adoption|near-strict|strict] [--capabilities strict|trusted] [--gha] [--gitlab] [--what-if name:type… [--target name]]
```

其余旗标各一句（完整表见 [CLI 参考](../api/cli-reference.md#nudo-check)）：

- `--profile adoption|near-strict|strict` —— 门禁 profile（默认 `strict`）：`near-strict` 对有契约入口保持 L2 入口 may-throw error、未约束入口降为 warning；`adoption` 把所有 L2 入口 may-throw 降为 warning；L1 仍为 error；显式 `--entry-throws` 值可覆盖。
- `--isolated` —— 在 Node 权限模型的隔离子进程中执行本次检查（只读文件系统、禁止写盘/网络/子进程/addons、环境仅白名单、缓存关闭）；拒绝 `--watch`/`--fix`/`--write`/`--only`/`--dry-run`/`--gitlab`；要求 Node 支持 `--allow-net`（Node 25+），否则 fail-closed。
- `--quiet` —— 压制 signatures 表（issues + summary + 门禁退出码不变；干净文件只打一行摘要），大仓 CI 日志降噪。
- `--lint` —— 从 Abs 签名派生类型 lint 告警：`nudo:lint-unconstrained-param` 标出仍无约束 `any` 的导出形参，`nudo:lint-unknown-inference` 标出形参/返回位含推导失败 `unknown` 的签名；告警不改变门禁退出码，也不写入缓存。
- `--gha` —— GitHub Actions 行内注解（`::error` / `::warning`）；`GITHUB_ACTIONS=true` 时自动启用。
- `--gitlab` —— GitLab Code Quality JSON 数组打到 stdout；CI 中重定向为 `gl-code-quality-report.json`。
- `--what-if <name:type…>` —— 假设 `name:type` 绑定（如 `raw:string`）；配合 `--target <name>` 打印该绑定的推导类型（AI3）。

```bash
nudo check user.js
```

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

摘录 —— 完整 transcript、`user.js` 源码与修复路径见 [nudo check](./check.md)。

无约束入口参数显示为 **`any`**。`unknown` 表示推导失败（引擎债）—— 绝不是无约束入口参数的默认值。`[ERROR L# name]` 中 `L#` 是违规调用/声明的**行号**，不是契约层（L1/L2 才是层）。上方示例打印 `L1` 是因为该文件中 `getName` 声明在第 1 行 —— 其层是 L2。

- **语义**（L1 显式契约 / L2 入口 throws、退出码、过滤）：[nudo check](./check.md)
- **选项与配置**（`--watch` / `--json` / `--quiet` / `--lint` / `--abs` / `--from` / `--ignore-throws` / `--entry-throws` / `--profile` / `--gha` / `--gitlab` / `--what-if`、`package.json#nudo.check`）：[CLI 参考](../api/cli-reference.md#nudo-check)

`nudo check` 是 CI 门禁。

---

## `nudo test`

报告全部推断用例，并运行已声明的 `@nudo:case` 断言。

```bash
nudo test <path> [--watch|-w] [--from paths…] [--freeze[=mode]] [--dry-run] [--exit-on-diff] [--json] [--abs]
```

给定 `math.js`：

```js verify
export function subtract(a, b) {
  return a - b;
}

subtract(5, 3);
subtract(1, 10);
```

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

- 合成 `call@` / `entry@` **默认打印** —— 这就是调用点观察面。
- 已有使用处 `call@` 时，分析器**不会**再合成 `entry@`。
- 仅 `@nudo:case` 且带 `=> expected` 的进入 pass/fail；失败影响退出码。
- `--from <paths…>` 挖掘使用处调用形状。
- `--freeze[=mode]` 把合成用例固化为指令：`--freeze`（不给值，add 模式）新增见证；`--freeze=update` 重同步此前生成的指令。
- `--dry-run`（配合 `--freeze`）打印 unified diff 而非写盘；`--exit-on-diff`（配合 `--freeze --dry-run`）在 diff 非空时 exit 1。
- `--json` / `--abs` 与 `check` 对齐；`test --json` 含 `assertions` 摘要（`passed`/`failed`/`unchecked`），声明断言失败仍 exit 1。

完整走读 —— 合成用例生命周期、`--freeze` 工作流、断言编写：[nudo test](./test.md)。

### 带声明断言的示例

```js verify
/**
 * @nudo:case "double" (2) => 4
 */
export function double(x) {
  return x * 2;
}
```

```bash
nudo test file.js
```

```text
=== double ===
  debug "double"  (2) => 4

assertions
  ✓ 1 passed · 0 failed · 0 unchecked
  [ok]   double  case "double" → 4
```

---

## `nudo contract`

打印、草稿或固化有效契约（handwritten / generated / implicit 分层）。

```bash
nudo contract <path> [--emit] [--draft] [--write] [--fn name] [--all]
              [--dry-run] [--exit-on-diff] [--from paths…] [--from-dts] [--accept]
              [--coverage] [--min-coverage percent] [--lint] [--format]
```

```bash
nudo contract src/lib.js                     # 打印有效契约
nudo contract --draft src/lib.js             # 可审阅的 *.nudo.draft.js
nudo contract --draft --write src/lib.js     # 写盘草稿
nudo contract --from-dts ./my-pkg/src/index.ts  # 把 .d.ts / TS 注解逆向为可审阅草稿
nudo contract --accept src/lib.nudo.draft.ts --write  # 把审阅后的草稿提升为运行时侧车
nudo contract --emit src/lib.js --fn add2    # 持久化 @generated 侧车段
nudo contract --emit src/lib.js --all --dry-run --exit-on-diff  # CI 漂移门禁
```

- 手写侧车绑定始终优先于生成段。
- `--emit --exit-on-diff`：将写盘且有 diff 时退出 `1`。
- 使用处证据：`--from <paths…>`。
- `--from-dts <paths…>`：把 TypeScript `.d.ts` / 带注解 TS 源 / 包类型逆向为可审阅的 `@nudo:draft`（源文件旁 `*.nudo.draft.ts`；`[--write] [--dry-run] [--force] [--json]`）—— 审阅并用 `nudo contract --accept <draft> --write` 提升进运行时侧车（TS 模块旁 `*.nudo.ts`、JS 模块旁 `*.nudo.js`）前**不**执法（见[从 TypeScript 迁移](./migrating-from-typescript.md)）。
- `--coverage <paths…> [--min-coverage <percent>] [--json]` 报告导出可调用契约覆盖率（`handwritten`/`generated` vs `implicit`），并可选对聚合覆盖率设门禁；见[契约覆盖率](./contract.md)。
- `--lint <paths…> [--json]` 报告契约装载/表面错误与生成段元数据漂移；`--format <paths…> [--write] [--json]` 只预览并写入规范化的生成段元数据；见[契约 lint/format](./contract.md)。

---

## `nudo export`

把 Abs 投影为 TypeScript 声明文件（`.d.ts`）或运行时校验器模块（`guard` / `schema` / `standard`）。这是 CLI 上发布投影产物的**唯一**路径；`dts` 是默认格式。

```bash
nudo export <path> [--format dts|guard|schema|standard] [--out dir] [--include-return on|off] [--dialect zod] [--brand-registry specifier] [--json]
```

```bash
nudo export src/user.js --format dts
nudo export src/user.js --format dts --out dist/types
nudo export src/user.js --format guard --out dist/guards
nudo export src/user.js --format schema --out dist/schemas
nudo export src/user.js --format standard --json
```

| 格式 | 产物 |
|------|------|
| `dts` | TypeScript 声明（JS 输入每函数一条拓宽签名；TS 输入走编译器发射；case 精度保留在 JSDoc） |
| `guard` | 零 import ESM 运行时校验器（`validate<Ident>` / `is<Ident>` / `assert<Ident>` 及返回版，除非 `--include-return off`） |
| `schema` | zod ESM 模块（`import { z } from "zod";`、`<Ident>Args` / `<Ident>Return`）；`zod` 运行时由消费方提供 |
| `standard` | 零 import ESM Standard Schema v1 对象（`<Ident>Args` / `<Ident>Return` 带 `~standard`） |

`.d.ts` 是**单向、有损投影** —— Abs 才是真理源。export 是一次性出货命令，不接受 `--watch`。

包契约模块（`*.nudo.js` / `*.nudo.mjs`）可直接传给 `nudo export --format dts`：经包契约运行时装载（先受限运行时；本地显式文件失败后回退可信侧车 JS），再经同一 dts 契约面投影。`--out` 的 stem 去掉 `.nudo`（`api.nudo.js` → `api.d.ts`）；`klass(...)` 发射 `declare class`，普通对象袋递归投影为对象类型；非约束值/非法对象袋以 `nudo:contract-not-projectable` fail-closed，加载/语法/marker/klass 错误为 `nudo:contract-load`。

包治理位于 `nudo contract`：`--api-hash <files...>` 计算确定性 `sha256:<hex>` API hash（`nudo-package-api-v1`），`nudo contract <next> --api-diff <base> [--fail-on-breaking]` 报告保守兼容性（新增兼容；删除/变化即破坏性），`--health [pkgDir]` 校验 manifest 声明、契约加载与 `package.json#nudo.contractApiHashes`（manifest 错误 `nudo:contract-load`，hash 不匹配 `nudo:contract-version-mismatch`）。治理模式默认仅受限运行时；对已审阅的本地契约显式加 `--trusted` 才允许可信侧车 JS 回退。导出级 `.deprecated(reason?)` 标记会传播到 `.d.ts` `@deprecated` JSDoc、契约面行/JSON、包 API hash/display、`nudo:contract-deprecated` 健康检查 info 诊断，以及 `nudo check` 每次解析到已弃用契约的调用点上的不挡门禁 `nudo:contract-deprecated` warning。

受信任包还可通过 `nudo.packageContractTrust: { allow: [...], keys: { "<keyId>": "<public key PEM>" } }` 固定 Ed25519 发布公钥；配置了 `keys` 后，每次加载受信任包契约都要求有匹配的 `nudo.contractSignatures[subpath]`，签名覆盖确定性载荷（包名/版本/子路径/apiHash + 静态相对 `.nudo.js` 闭包的 SHA-256）。缺失签名、未知 key 或篡改都在执行前以 `nudo:contract-signature` fail-closed；非法 keys 配置按空 trust 策略处理。用 `nudo contract --sign <file> --key-id <id> --key <private.pem>` 签署 manifest 声明的文件——只打印 manifest 声明，不修改 `package.json`。签名前先设置/更新 `nudo.contractApiHashes[subpath]`，因为当前声明的 hash 会进入签名载荷。可信 JS 回退（包 trust 与本地 `--trusted` 流程）在独立 worker 线程中执行，带等待/内存上限、净化 env/stdio 与 Node 权限模型（`--permission`：只读运行包与契约根，支持版本的 Node 上禁止 fs 写/子进程/网络），返回结果后终止；这**不是完整 OS 沙箱**（无 seccomp/namespace/容器；source 开发态 TS 加载仍允许工作区较宽读取）。用 `openssl genpkey -algorithm ED25519 -out release.pem` 与 `openssl pkey -in release.pem -pubout` 生成密钥对；私钥留在仓库外。

`guard`、`schema` 与 `standard` 消费与 `dts` 相同的语义入口层；不支持的 entry 产生诊断并 fail-closed（不发布产物，exit `1`）。`--out` 成对落盘每个校验器格式：`<stem>.nudo.guard.js` + 兄弟 `<stem>.nudo.guard.d.ts`（`schema` / `standard` 同构），两文件都带 marker + 生成横幅；stdout 只打印运行时模块。`schema` 引入 `zod`，`guard` 与 `standard` 为零 import ESM，除非用 `--brand-registry <specifier>` 解析自定义 brand（此时 import 该消费者模块且生成代码只引用 brand 名字）。`--include-return off` 省略返回校验器/schema；`--dialect zod` 仅对 `schema` 有效。

语义与退出码：[CLI 参考](../api/cli-reference.md#nudo-export)。

---

## `nudo health`

项目体检：分析错误与固化漂移。

```bash
nudo health [paths…] [--watch] [--from paths…] [--json]
```

漂移、分析错误或 `--from` 缺文件时退出 `1`；`--json` 下路径错误进顶层 `pathErrors[]` 并强制 `ok: false`。uncovered 函数仅为信息级。

```bash
nudo health src/ --from tests/
```

生成的 `call@` 指令会变化时，health 报告漂移并建议：

```text
nudo test lib.js --from test.js --freeze=update
```

---

## 典型工作流

### 观察层 —— 从现有 JS 读类型

```bash
nudo check src/app.js          # 签名 + L2 入口 throws（门禁）
nudo test src/app.js           # 可选调试：全部调用点用例
```

### 契约层 —— 显式契约

```bash
nudo contract --draft src/lib.js --write   # 可审阅草稿
nudo check src/lib.js                      # L1 + L2 门禁
```

### CI

```bash
nudo check src/ --json
# 迁移期可忽略噪声 L2 类型
nudo check src/ --ignore-throws TypeError
```

### 生态类型

```bash
nudo export src/api.js --format dts --out dist/types
```

### 持续开发

```bash
nudo check src/ --watch
# 或
nudo test src/ --watch
```

---

## `any` 与 `unknown` {#any-vs-unknown}

无约束入口参数显示为 **`any`**；**`unknown`** 表示推导失败（引擎债），绝不能被叙述为无约束参数的默认值。完整契约（来源、运算、窄化、产品话术）见 [Abs — any vs unknown](../concepts/abs.md#any-vs-unknown)。

---

## 退出码

逐命令退出契约：[CLI 参考](../api/cli-reference.md)。CI 门禁只认 `check`（及 `test` 的声明断言、`health` 的 drift）。

## 下一步

- [心智模型](../getting-started/mental-model.md) —— 产品面
- [nudo check](./check.md) —— CI 门禁详解
- [CLI 参考](../api/cli-reference.md) —— 每个 flag 与退出码
- [示例](./examples.md) —— 真实 check/test 输出

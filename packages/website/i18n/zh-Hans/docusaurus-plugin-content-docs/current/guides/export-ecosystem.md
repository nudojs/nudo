---
slug: /guides/export-ecosystem
description: "用 nudo export 桥接到生态 —— TypeScript 声明（.d.ts）输出：TypeScript 输入走编译器发射，JavaScript 输入走观测签名。"
---

# Export：通向生态的桥

**读完你能带走：** `nudo export` 的命令面、JavaScript 与 TypeScript 输入的 `.d.ts` 输出走读、运行时校验器投影（`guard` / `schema` / `standard`），以及 Nudo 在哪里结束、schema 库从哪里开始。

> **schema 管边界；Nudo 管内部。**

`nudo check` 只做校验。产物来自 **`nudo export`**：它输出 TypeScript 声明文件（`.d.ts`）——TypeScript 输入走 TypeScript 编译器自己的发射，JavaScript 输入走 Abs 的单向、有损投影——还可选输出从同一语义入口层投影出的运行时校验器模块（`guard` / `schema` / `standard`）。门禁的真理源仍是 Abs；没有任何东西把投影读回来。

```text
JS or TS code (+ optional sidecar contract) → Abs → nudo export → .d.ts / runtime validators
```

Export 是一次性出货命令——没有 `--watch`。

## 命令面

```bash
nudo export <path> [--format dts|guard|schema|standard] [--out dir] [--include-return on|off] [--dialect zod] [--brand-registry specifier] [--json]
```

`--format dts` 是默认格式；`guard`、`schema` 与 `standard` 从同一语义层输出运行时校验器。`--out dir` 写出文件；不带它时 export 打印到 stdout。Flag / 退出码契约：[CLI 参考](../api/cli-reference.md#nudo-export)。

| 格式 | 产物 | 投影输入 | 何时用 |
|---|---|---|---|
| `dts` | TypeScript 声明（默认） | 契约与调用点证据：参数放宽，返回保持精度；TypeScript 输入走编译器自己的发射 | JS 包给 TS 编辑器 / npm 的类型 |
| `guard` | 零 import ESM 运行时校验器（`validate<Ident>` / `is<Ident>` / `assert<Ident>` 及返回版） | 经共享语义入口层的契约与调用点证据；仅文档化支持子集，不支持的 entry fail-closed 并产生诊断 | 不依赖校验器运行时的运行时守卫 |
| `schema` | zod ESM 模块（`import { z } from "zod";`、`<Ident>Args` / `<Ident>Return`） | 同一语义入口层；不支持的 entry 变 `z.never()` 并产生诊断；`zod` v4 运行时由消费方提供（`zod@^4`，测试使用 `^4.6.7`） | API 边界的 zod schema |
| `standard` | 零 import ESM Standard Schema v1 对象（`<Ident>Args` / `<Ident>Return` 带 `~standard`） | 同一语义入口层；不支持的 entry fail-closed 并产生诊断 | Standard Schema v1 消费方 |

## 运行时校验器（`--format guard|schema|standard`）

`guard`、`schema` 与 `standard` 与 `dts` 共享同一语义入口准备路径：契约与调用点证据只解析一次，各投影包只渲染自己的语法。`--out` 成对落盘每个校验器格式：`<stem>.nudo.guard.js` + 兄弟 `<stem>.nudo.guard.d.ts`（`schema` / `standard` 同构），两文件都带模块 marker + 横幅；stdout 只打印同一生成运行时模块（不含 module marker）。

任何不支持的 entry 都会产生投影诊断（`guard-unsupported` / `schema-unsupported` / `standard-unsupported`，或 `*-invalid-entry`）。命令把诊断上屏到 stderr（或放进 `--json` 文档），退出 `1`，且不发布任何产物 —— stdout 保持为空、`--out` 不写文件。`--include-return off` 省略返回校验器/schema；`--dialect zod` 仅对 `schema` 有效（dialect 固定为 `zod`）。`--brand-registry <specifier>` 让非标准契约 brand 名字经消费者提供的模块解析：生成模块把它 import 为 `__nudoBrands` 并按 brand 名调用谓词（缺导出或谓词抛错 fail-closed；不带该参数时这类 brand 仍 unsupported）。`--json` 输出 `{ file, format, dialect?, brandRegistry?, diagnostics[], entries[], written? }`；校验器格式的 `written` 列出运行时 `.js` 与兄弟 `.d.ts`，JS 在前。

## 契约先行：从侧车生成声明

在侧车里声明一次域，再为 TypeScript 消费方导出声明：

```js verify
// src/api/users.js
export function createUser(input) {
  return { id: 123, name: input.name, age: input.age };
}
```

```js verify-sidecar
// src/api/users.nudo.js — contract (also plain JS)
import { number, string, shape, fn } from "@nudojs/core";

export const createUser = fn(
  { input: shape({ name: string(), age: number().ge(0) }) },
  shape({ id: number(), name: string(), age: number() })
);
```

```bash
nudo export src/api/users.js --format dts --out dist/types
```

发射出的声明反映契约域：`age: number().ge(0)` 约束输入形状，返回形状被保留。

```ts
// dist/types/users.d.ts (excerpt)
export declare function createUser(input: { name: string; age: number }): { id: number; name: string; age: number };
```

## 证据驱动：从调用点生成声明

没有侧车时，export 投影**观测到的调用点 Abs 的 join**——你的代码实际传入的东西，而不是手写类型：

```js
// src/api/inline.js
export function createUser(input) {
  return { id: 123, name: input.name, age: input.age };
}

createUser({ name: "Ada", age: 36 });
```

调用点观测到的字面量在 `.d.ts` 产物中会放宽到基类型（`"Ada"` → `string`、`36` → `number`），因为一次调用采样不是封闭的值域。想要把确切字面量或契约界（`gt/ge/lt/le`、`int`、字符串长度）钉进导出声明时，加上侧车。

诚实边界：显式契约优先投影——侧车或 `@nudo:contract` 钉住的参数/返回与调用点无关、直接进投影。只有**完全无证据**（无契约、无调用点）的导出才回退 `entry@L…`——这些参数在 Nudo 域是 `any`（无约束），但 TS 投影面输出 **`unknown`**（TS 的 top，不是关闭检查的 `any`；2026-11-06 裁定，见 [Abs / any 与 unknown](../concepts/abs.md#any-vs-unknown)）；`nudo check` 的展示面仍打印 `any`，两个概念在那里继续区分：不做猜测（导出面与 check 面共用同一份签名数据源——契约 / 调用点证据 / `entry@` 入口兜底；`@nudo:case` 调试见证**不进**发布面）。这是 `--from` 天花板（[Limits](../concepts/limits.md)）。

## TypeScript 声明（`--format dts`）

TS 家族输入的声明文本是 **TypeScript 编译器自己的发射**（`dts authority: tsc`），按导出面裁剪。下面描述的观测投影是回落通道：JavaScript 输入、`--dts-authority nudo`、CJS 风格的 TypeScript 输入，或 nudo 无法识别的导出面。走该通道时，每个函数一个放宽后的签名。纯调用点观测到的字面量会放宽到基类型，避免把消费方钉死在某一次采样值上；逐 case 精确结果保留在 JSDoc 里：

```bash
nudo export src/api/inline.js --format dts
```

```ts
/**
 * Case: call@L5 ({ name: "Ada"; age: 36 }) => { id: 123; name: "Ada"; age: 36 }
 * @param input - { name: string; age: number }
 * @returns { id: number; name: string; age: number }
 */
export declare function createUser(input: { name: string; age: number }): { id: number; name: string; age: number };
```

多个 case 时签名仍保持单个——参数跨 case 取并集并放宽；每个 case 的精确结果保留在 `Case:` JSDoc 行里（调试用外延笔记，不是契约产品）。写 `.d.ts` 文件到目录：`nudo export <file> --format dts --out <dir>`。

`dts` 投影的是**模块导出面**——只有 `export` / `export default` / CJS `exports` 绑定会出现，非导出的顶层函数保持内部。nudo 通道上，契约与调用点喂同一份签名（与 `nudo check` 同数据源）；`@nudo:case` 调试见证**不进**发布面——`nudo export` 与门禁一样以 `caseMode: "none"` 分析：**没有**契约/调用点证据的参数保持 `any`——正是 `nudo check` 对无约束入口参数打印的值。

### 声明权威

| 输入 | 通道 | `.d.ts` 内容 |
|---|---|---|
| `.ts` / `.mts` / `.cts`，默认 `auto` | TypeScript 编译器（`dts authority: tsc`） | 导出面的编译器声明文本，逐字保留——重载仍是重载，`interface` / `enum` / `namespace` 都在 |
| JavaScript，默认 `auto` | nudo | 每函数一条观测签名；没有证据的参数为 `any` |
| TypeScript，`--dts-authority nudo` · CJS 风格 TS | nudo | 只发布观测到的声明——TypeScript 专有导出不进入并在 stderr 点名（`--json` 下是 `unpublishedExports`）；重载收敛为观测到的签名 |

nudo 通道的产物是**观测视图**：可能比它替代的注解更不精确，Abs 没观测到的声明不会被发布。`typescript` 解析不到或声明发射失败时，`auto` / `tsc` 是 **fail-closed**——不写任何文件、退出 `1`，`action:` 行给出安装 peer 依赖或改走 `--dts-authority nudo` 两条路。完整选项面：[CLI 参考](../api/cli-reference.md#nudo-export)。

## 校验 vs 投影

| | `nudo check` | `nudo export` |
|---|---|---|
| 角色 | Abs 上的静态蕴含门禁 | 出货 `.d.ts` 声明（TypeScript 输入走 tsc 自己的发射，JS 输入走观测投影）与 `guard` / `schema` / `standard` 运行时校验器 |
| 方向 | 读源码 + 契约 | 写产物；没人把它们读回来 |
| 失败形态 | L1/L2 错误退出 `1` | usage / IO 错误、dts 权威失败（fail-closed）、nudo 通道 `.d.ts` 被判无效、或任何投影诊断时退出 `1` |
| watch | 支持 `--watch` | 一次性出货命令 |

Abs 只算一次；`check` 门禁它，`export` 出货投影产物（其中视图来自 Abs，但 tsc 通道的 `.d.ts` 是编译器自己的文本）。绝不把投影当作第二套类型语言 —— 改源码契约或代码，再重新 export。

## 分工

| | Zod / ArkType / TypeBox / Valibot | Nudo |
|---|---|---|
| 何时 | 在 API / 表单 / IO **边界** `parse` / `safeParse` | 在 **CI** 里对逻辑 + 契约跑 `nudo check` |
| 什么 | *进入*数据的形状 | 对*计算*结果的 Pred 义务 + 入口 throws |
| 真理 | schema 对象 | Abs（`shape × term × pred × conf`） |

把 schema 库留在不可信数据进入的边缘——`nudo export` 可以从同一语义层投影 `.d.ts` 声明与运行时校验器（`guard` / `schema` / `standard`），但它们只覆盖文档化的支持子集，不支持的 entry 会 fail-closed 并产生诊断。Nudo 门禁内部计算（`x>0` ⇒ `x+1>1`）、L1 契约与 L2 入口 may-throw；schema 与 Nudo 作为两道独立门禁组合，任何一方都不是第二套类型语言。

Nudo 的诚实边界（以及什么时候*不要*用它）：[竞争格局](./competitive-landscape.md)。

## CI 集成

先门禁、再出货声明 —— export 在绿树上是确定性的：

```yaml
# .github/workflows/nudo.yml
jobs:
  nudo:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm i -g nudojs
      - run: npx nudojs check src/
      - run: npx nudojs export src/api.js --format dts --out dist/types
      # publish dist/ with your package
```

或者把生成接进 package scripts，产出不进 review：

```json
{
  "scripts": {
    "generate": "nudo export src/api/users.js --format dts --out src/generated",
    "gate": "nudo check src/"
  }
}
```

`export` 成功退出 `0`；usage / IO 错误、dts 权威失败（不落盘）、nudo 通道 `.d.ts` 未过有效性闸门、或任何投影诊断（不打印也不落盘）时退出 `1` —— 它不会重跑契约门禁。与 `check` 配对（固化了 `call@` 用例时可再加 `health`）。流水线用的机器可读事实来自 `nudo check --json` / `nudo test --json`——见 [CLI 参考](../api/cli-reference.md#nudo-check)。配方：[Recipes](./recipes.md)。

## 采用备注

把遗留 JS 包带上 Nudo 的过程中，L2 入口 may-throw 可能很吵。命名门禁档位可以保持 L1 严格、只软化 L2：

```bash
nudo check src/ --profile near-strict   # 未约束 L2 warning；有契约入口 + L1 error
nudo check src/ --profile adoption      # 全部 L2 → warning；L1 契约违例仍是 error
nudo check src/ --profile strict        # 默认：L1 + L2 error
```

显式 `--entry-throws error|warning|off` 覆盖档位。见 [nudo check](./check.md)。

## 下一步

- [竞争格局](./competitive-landscape.md) —— Nudo 相对 schema 库 / TS 的位置
- [nudo check](./check.md) —— 保持真理源的那道门
- [契约](./contract.md) —— 起草 / 接受 / 固化侧车契约
- [CLI 参考](../api/cli-reference.md#nudo-export)

---
slug: /guides/contract
toc_max_heading_level: 2
description: nudo contract —— 打印 / 草稿 / 固化 / 逆向 TypeScript 为侧车契约。契约层产品面，位于 nudo check 旁。
---

# nudo contract

`nudo contract` 管理**契约表面**（`*.nudo.js` 侧车 + 源码内 `@nudo:contract`）。它不替代 `nudo check` —— check 是 CI 门禁；contract 负责打印、起草与固化义务。

```bash
npx nudojs contract <paths…> [--from paths…]
npx nudojs contract --draft <paths…> [--write] [--fn name] [--json]
npx nudojs contract --emit <paths…> [--fn name] [--all] [--dry-run] [--exit-on-diff]
npx nudojs contract --from-dts <paths…> [--write] [--dry-run] [--force] [--json]
npx nudojs contract --coverage <paths…> [--min-coverage <percent>] [--json]
npx nudojs contract --lint <paths…> [--json]
npx nudojs contract --format <paths…> [--write] [--json]
npx nudojs contract --api-docs <paths…> [--out <file>] [--json]
npx nudojs contract --registry <paths…> [--out <file>] [--json]
```

**产品规则：** 手写契约即义务。草稿与 `@generated` 段是可审阅的快照 —— 它们绝不会静默变成 check 错误。

## 分层 {#layers}

| 层 | 来源 | 迁移动作 |
|------|--------|------------------|
| `handwritten` | `*.nudo.js` / `@nudo:contract` | 保留；用 `nudo check` 执法 |
| `generated` | 调用点域固化进 `@generated` | 使用变化时用 `--emit` 刷新 |
| `implicit` | 仅推断 —— 展示用 | 草稿候选 |

打印示例 —— 尚无任何契约时，`contract` 以 implicit 层展示它观察到的相关调用点子句（`lineTotal  [implicit]  (lineTotal(qty: 3, price: 4.5) => 13.5) | (lineTotal(qty: 2, price: 10) => 20)`）。侧车被接受后，同一命令打印 `[handwritten]` 与已接受的绑定。

```bash
npx nudojs contract src/lib.js
```

## 观察层 → 草稿（逻辑优先）

```bash
npx nudojs contract --draft src/lib.js
npx nudojs contract --draft --write src/lib.js --fn lineTotal
```

输出落在 `src/lib.nudo.draft.js` —— **不会** ambient 加载。将审阅过的行拷入 `src/lib.nudo.js`。

草稿里每个槽位都带**证据标签**，标明约束的来源：

| 证据 | 来源 | 落进草稿的内容 |
|----------|---------------------|------------------------|
| `callsite` | 真实调用点观测到的实参 —— 文件内，或经 `--from <paths…>` 从使用处文件注入 | `fn({ … })` 行里一条**加宽后**的约束；原始观测保留为 `/* observed … */` 注释 |
| `directive` | 函数上声明的 `@nudo:case` 见证 | 与 `callsite` 同一条投影路径 —— 二者合称最佳起点 |
| `body` | 实现读取的字段（`user.name`） | 仅一条注释建议（`shape({ name: /* TODO */ })`）—— 绝不进 DSL 义务 |
| `symbolic` | 泛化返回 shape（`generalizeFromAst`） | 返回槽注释；返回类型手工补 |
| *（省略）* | 完全无证据 | 槽位不写入 `fn({})`，留 TODO 注释 |

**不变式 —— 草稿永不发明 check 义务。** 只有 `callsite` / `directive` 证据会投影进 DSL，且投影前先加宽（`lit(3)` + `lit(2)` → `number()`），单次演示调用绝无可能固化成硬契约。`body` 读取与 `symbolic` 返回停留在注释层（C0：禁止从 body AST 扫描发明义务）。从未被调用的导出，其返回槽可能打印 `/* observed: string() — confirm before accepting */` —— 那是供你确认的求值事实，不是义务。手写契约永不被覆盖：已在 `*.nudo.js` 绑定的函数会列为 `[handwritten] skipped`。

人工审阅把 `number()` 收紧为 `number().gt(0)` 等。只有被接受的侧车才是 L1。

[在 Playground 查看契约表面](/playground) · 示例：[`docs/examples/contract-draft/`](https://github.com/nudojs/nudo/tree/main/docs/examples/contract-draft)

## 完整一圈：草稿 → 收紧 → 接受 → 门禁

在一个小模块上走完整个 Day 1 闭环。从纯 JS 起步 —— 零注解。（尚无契约时，`nudo check` 展示的是 Day 0 面 —— `greet(user: any) => string  throws TypeError`，L2 入口 may-throw，因为 `.name` 读自无约束参数；完整故事见 [nudo check](./check.md#l2--entry-throws)。）

```javascript verify
export function lineTotal(qty, price) {
  return qty * price;
}

export function greet(user) {
  return `Hello, ${user.name}`;
}

export function tag(label) {
  return `[${label}]`;
}

lineTotal(3, 4.5);
lineTotal(2, 10);
```

**1. 从证据起草。** `--draft --write` 把可审阅草稿落盘（`Draft written → src/lib.nudo.draft.js`）；草稿模块内联展示每个证据标签 —— 头部从略，其内容重申该文件不是侧车、并重申证据策略：

```text
import { fn, number, shape } from "@nudojs/core";

// lineTotal — param: callsite, return: callsite
//   qty: number()  /* observed: union(lit(2), lit(3)) */
//   price: number()  /* observed: union(lit(4.5), lit(10)) */
export const lineTotal = fn({ qty: number(), price: number() }, number());

// greet — param: body, return: symbolic
//   user: /* body-read shape({ name: string() }) */
// suggested (uncomment to accept — body-read, not a contract):
// export const greet = fn({ user: shape({ name: string() }) });
//   returns: /* symbolic: string — greet: (user: A1) => string */
export const greet = fn({});

// tag — param: none, return: body
//   label: /* no evidence — tighten */
//   returns: /* observed: string() — confirm before accepting */
export const tag = fn({});
```

拿[证据表](#观察层--草稿逻辑优先)对照这三个函数：`lineTotal` 有真实调用点，参数与返回都被投影（加宽）。`greet` 从未被调用 —— 只有 body-read 建议与符号返回，DSL 因此保持 `fn({})`。`tag` 完全无证据；连它的观测返回都是*确认后再接受*的注释。

**2. 人工收紧并接受。** 逐行审阅，把你**有意**要求的部分加强，然后把结果拷进 `src/lib.nudo.js` —— 这个拷贝动作就是接受：

```javascript verify-sidecar
// src/lib.nudo.js — accepted after review
export const lineTotal = fn({ qty: number().int().gt(0), price: number().ge(0) }, number());
export const greet = fn({ user: shape({ name: string() }) }, string());
export const tag = fn({ label: string() }, string());
```

审阅在此处做的改变：`qty` 从加宽的 `number()` 收紧为 `number().int().gt(0)`（数量是正整数 —— 草稿无从知晓这一点）；`greet` 的 body-read 建议 `{ name }` 提升为真正的 `shape` 义务，同时消除 L2 throw；`tag` 的无证据槽位由人工填为 `string()`。

**3. 门禁。** 被接受的侧车自动绑定，`check` 转绿 —— 签名展示的是受约束后的面：

```text
nudo check  src/lib.js  OK  0 error · 0 warning · 0 info · 3 fn
signatures
  lineTotal(qty: number, price: number) => number
  greet(user: { name: string }) => string
  tag(label: string) => string
```

**4. 故意打破。** 违反收紧后 pred 的调用以 `1 error` 让门禁失败（L1）—— 这是你接受的义务，不是草稿发明的：

```javascript verify
lineTotal(-1, 5); // ⊭ qty > 0 → nudo:constraint-violated
```

```text
issues
  [ERROR L16 lineTotal] lineTotal[qty]: argument ⊭ precondition  (nudo:constraint-violated)
    actual:   -1  #exact
    expected: qty > 0
    → use a value satisfying qty > 0, or relax the precondition on qty
```

## 契约优先（契约层风格）

先手写侧车，再在同一契约面下实现：

```javascript verify-sidecar
// contract.nudo.js
import { number, fn } from "@nudojs/core";

export const positive = number().gt(0);
export const add2 = fn({ x: number().gt(0) }, number());
```

侧车中的函数绑定**必须**是一等 `fn({ params }, returns?)`。裸的 `number().gt(0)` 是值级模板（供 `@nudo:contract` / 共享槽使用），不是函数导出契约——上面 `positive` 是模板，`add2` 是绑定。

### 有限数（`number().finite()`）

`number()` 包含 `NaN` 与 `±Infinity`。因此顺序守卫
`if (x < 1) return 0; return x + 1;` 不能假设 `x >= 1`：`NaN < 1` 为假，
后续路径可能算出 `NaN`。当函数体的算术依赖守卫的补集时，把这条证据显式写出来：

```javascript verify-sidecar
export const amount = number().finite().ge(0);
```

有 `number().finite()`（或任意数值界——它本身就排除 `NaN`）时，求值器会在
运行时收紧后续路径（`x >= 1`）；没有证据时同样的代码保持 `unproven`。
`.finite()` 只对数值链合法。

NaN 守卫提供同一类证据：`Number.isNaN(x)`、`x !== x`、`x === x`、
`Number.isFinite(x)`（仅真臂）与 `!Number.isNaN(x)` 在成立的那一臂上确立
`x` 不是 `NaN`（含 `if (!Number.isNaN(x)) { … }`）。`const` / `let` / `var` 别名同样可用（别名与被守卫变量都不得被改写）：
`const ok = Number.isNaN(x); if (!ok) { … }`。模块顶层的别名同样解析。

源码内形态：

```javascript verify
/// @nudo:import { positive } from "./contract.nudo.js"
/**
 * @nudo:contract x positive
 */
export function needsPositive(x) {
  return x;
}

needsPositive(-1); // ⊭ x > 0 → nudo:constraint-violated
```

`@nudo:contract` 引用的模板必须用 `@nudo:import` 引入 —— 侧车只自动绑定同名 `fn` 导出。

`@nudo:contract` 是唯一的源内契约指令（历史拼写 `@nudo:refine` / `@nudo:interface` 已移除，没有别名层）。产品名：**contract**。

### 递归模板（`lazy`）

自引用结构 —— AST 节点、链式结构 —— 不再需要手写有限层嵌套。`lazy(() => tpl)` 把引用延迟：侧车以真实 JS 执行，thunk 只在契约被消费时求值，此时 `const` 已完成初始化（[issue #120](https://github.com/nudojs/nudo/issues/120)）：

```javascript verify-sidecar
// ast.nudo.js — recursive AST template (issue #120)
// (builders are injected into sidecar execution; import kept in real files)
export const astNode = shape({
  type: string(),
  name: string().optional(),
  computed: boolean().optional(),
  object: lazy(() => astNode).optional(),
  property: lazy(() => astNode).optional(),
  callee: lazy(() => astNode).optional(),
  arguments: array(lazy(() => astNode)).optional(),
});
export const staticName = fn({ node: nullable(astNode) }, nullable(string()));
```

`lazy` 模板按固定层数预算展开（顶层之下三层）。预算耗尽的字段成为**缺席槽** —— 与手写有限层模板的产物完全一致 —— 因此守卫递归在边界处照常干净剪枝，而不是退化成 `any`：

```js
export function deepType(node) {
  if (node == null) return null;
  const inner = node.object;
  if (inner == null) return null;
  const deep = inner.object;
  if (deep == null) return null;
  return deep.type; // 预算内 → null | string
}
```

`lazy` 与其他构建器一样是侧车构建器：接收一个 thunk（`() => constraint`），随侧车执行注入。源内指令文法不接受箭头函数，因此 `@nudo:case` / `@nudo:mock` 表达式用不了它（这类实参回落 `unknown`）—— 递归模板住在 `*.nudo.js` 里。

## 固化生成段

`--emit` 把**观测到的**调用点域固化进侧车 `@generated` 段 —— 关于用法的事实，不是义务。可信用法（演示调用、测试）用它；要执法的 API 面保持手写绑定。一个尚无契约的叶子模块：

```js
export function wrap(text) {
  return `(${text})`;
}

wrap(42);
```

固化观测域（默认模式只刷新已有段；`--fn` / `--all` 创建新段）：

```bash
npx nudojs contract --emit src/tags.js --fn wrap
```

```text
Updated src/tags.js → src/tags.nudo.js
  written: wrap
  re-run `nudo check src/tags.js` to see the persisted contracts in action
```

侧车此刻携带快照 —— 注意它固化的是观测到的*精确*字面量，与草稿的加宽不同：

```javascript verify-sidecar
// @generated by nudo — do not edit; regenerate with `nudo contract --emit`
// source: tags.js:wrap
// evidence: local
export const wrap = fn({ text: lit(42) }, lit("(42)"));
```

### 漂移

数周后演示调用变了 —— 如今跑的是 `wrap("hot")` 而不是 `wrap(42)`：

```javascript verify
export function wrap(text) {
  return `(${text})`;
}

wrap("hot");
```

`check` 把已固化段与今日重算的域对比并**警告** —— 调用本身不是错误，因为 `generated` 永不执法：

```text
nudo check  src/tags.js  OK  0 error · 2 warning · 0 info · 1 fn
signatures
  wrap(text: number) => string
issues
  [WARNING L5 wrap] wrap[text]: persisted @generated segment ≠ today's call-site domain  (nudo:contract-drift)
    → re-run nudo contract --emit to refresh the generated segment, or check the call sites of text
  [WARNING L5 wrap] wrap[return]: persisted @generated segment ≠ today's inferred return  (nudo:contract-drift)
    → re-run nudo contract --emit to refresh the generated segment, or check the return value
```

`nudo:contract-drift` 是 **warning —— 不挡 exit**（上面这次运行退出码为 0）。新用法是有意的就刷新（`nudo contract --emit src/tags.js` 打印同样的 `Updated … written: wrap` 摘要，段变为 `fn({ text: lit("hot") }, lit("(hot)"))`）；证据未变时重跑为 no-op（`src/tags.js: no contract changes`）。

### CI 漂移门禁

要让「本应刷新」在 CI 里可见，把 emit 当作 diff 即失败的 dry-run 跑：

```bash
npx nudojs contract --emit src/tags.js --dry-run --exit-on-diff
```

```text
[dry-run] would update src/tags.js:
--- a/src/tags.nudo.js
+++ b/src/tags.nudo.js
@@ -1,4 +1,4 @@
 // @generated by nudo — do not edit; regenerate with `nudo contract --emit`
 // source: tags.js:wrap
 // evidence: local
-export const wrap = fn({ text: lit("hot") }, lit("(hot)"));
+export const wrap = fn({ text: lit(7) }, lit("(7)"));

```

命令退出码为 `1` —— 维护者在本地刷新并提交。`--exit-on-diff` 必须搭配 `--emit --dry-run`（裸传 `--exit-on-diff` 是用法错误）；手写绑定始终优先 —— emit 若会覆盖某条绑定，会报 `nudo:contract-name-clash` 并跳过写入。使用处文件可以供证据：`contract --emit src/lib.js --from test/`（见[调用点发现](./callsite-discovery.md)）。

## 逆向 TypeScript 声明（--from-dts）

已在使用 TypeScript 源码？`--from-dts` 把 `.d.ts` / `.d.mts` / `.d.cts` 声明、带注解的 `.ts` / `.mts` / `.cts` 源、目录、或 npm 包的类型逆向成可审阅的 `@nudo:draft` —— 见[从 TypeScript 迁移](./migrating-from-typescript.md)。一个小型遗留模块：

```ts
export interface User {
  id: number;
  name: string;
}

export function lineTotal(qty: number, price: number): number {
  return qty * price;
}

export function badge(user: { name: string; admin?: boolean }): string {
  return user.admin ? `[${user.name}]` : user.name;
}

export function findUser(id: number): User {
  return { id, name: "n" };
}
```

```bash
npx nudojs contract --from-dts legacy/pricing.ts
```

```text
// @nudo:draft
// Generated by `nudo contract --from-dts` from pricing.ts
// Sources: pricing.ts
//
// Reverse-engineered from TypeScript declarations — NOT a sidecar contract.
// This file is never loaded for check. Review each export, then copy it
// into pricing.nudo.ts to accept (that is when obligations go live).
//
// After accept: strengthen with Pred builders (number().gt(0) …) —
// dts cannot express algebraic implications (x>0 ⇒ x+1>1).

import { fn, number, string, boolean, any, shape } from "@nudojs/core";

// lineTotal — from TypeScript
export const lineTotal = fn({ qty: number(), price: number() }, number());

// badge — from TypeScript
export const badge = fn({ user: shape({ name: string(), admin: boolean().optional() }) }, string());

// findUser — from TypeScript
export const findUser = fn({ id: number() }, any());

// 3 projectable exports · 0 skipped · 1 d.ts
// pass --write to save as pricing.nudo.draft.ts; copy into pricing.nudo.ts to enforce
```

诚实地读这份投影：基元、字面量联合、数组与对象字面量映射为构建器；可选字段（`admin?: boolean`）变成 `boolean().optional()`；但 `findUser` 的 `User` 返回退化为 **`any()`** —— 未建模的类型引用，如实标注而非猜测。interface 与 type alias 整体跳过（类型不是运行时契约）。

**`--from-dts` 不执法。** 草稿只打印（或经 `--write` 落为源文件旁的 `pricing.nudo.draft.ts` —— `next   review, then copy accepted exports into pricing.nudo.ts to accept (not enforced until then)`；遗留 JS 模块对应 `*.nudo.js`），永不 ambient 加载。`--json` 以单个 JSON 数组元素给出同一草稿及路径、接受目标/侧车、projectable/skipped 计数与写盘/dry-run/force 状态（用法/路径错误进 `pathErrors[]`）；`--write --dry-run` 只预览 diff 不写盘，`--force` 覆盖内容不同的机器原稿但绝不覆盖人工改过的草稿。审阅后把接受的导出拷进运行时侧车（TS 模块旁 `*.nudo.ts`、JS 模块旁 `*.nudo.js`），它们才成为 L1 —— 那也是加强 `.d.ts` 永远表达不了的东西的时刻：`qty: number` 对正负只字未提，`number().int().gt(0)` 才有（Pred 进入 Abs 参与代数 —— `x>0 ⇒ x+1>1`）。

审阅草稿后显式提升：`nudo contract --accept <draft.nudo.draft.ts> --write`（不带 `--write` 时仅预览；`--force` 允许替换既有目标）。草稿本身保持不变，提升后的侧车会剥除仅供草稿使用的头部；见[从 TypeScript 迁移](./migrating-from-typescript.md)。

## 契约覆盖率（--coverage）

`nudo contract --coverage <paths…> [--min-coverage <percent>] [--json]` 报告 `nudo contract` 暴露的导出可调用面（函数及类/对象方法）中，有多少具备显式契约层（`handwritten` 或 `generated`），多少仍是 `implicit`。本地辅助函数不计入。包公共入口（从 `package.json#nudo.contracts` / `exports.nudo` 可达）分类为 `public`；它们必须有显式契约，缺失时报 `nudo:contract-public-uncontracted`（error），不会归集内部调用点。它复用同一契约面与侧车加载：坏侧车仍报 `nudo:contract-load` 并退出 `1`。

覆盖率是编写信号，不是质量证明：弱手写契约仍算已覆盖，`implicit` 条目只是观察而非义务。没有导出可调用条目的文件报告 `total: 0` 与 `100%`，让空表面显式可见。

`--min-coverage <percent>`（0–100）对聚合覆盖率设门禁：低于阈值退出 `1`。`--json` 输出单个对象 `{ ok, minCoverage?, total, covered, handwritten, generated, implicit, coverage, files[], pathErrors?, targetErrors?, diagnostics? }`；每个文件条目含 `entries[]` 与 `uncovered[]`。`--coverage` 与 `--emit`、`--draft`、`--from-dts`、治理模式、`--from` 及其它模式旗标互斥；`--min-coverage` 需要搭配 `--coverage`。 其 `diagnostics[]` 条目同样带 `actions[]`。

## 契约 lint/format（--lint / --format）

`nudo contract --lint <paths…> [--json]` 是只读契约检查：复用与 `nudo contract` 相同的契约面/侧车加载，报告契约装载/绑定失败（`nudo:contract-load`）、额外契约形参、矛盾/不可判定合取，以及 `*.nudo.js` / `*.nudo.ts` 侧车的生成段元数据漂移。元数据检查要求规范段头 `` // @generated by nudo — do not edit; regenerate with `nudo contract --emit` ``、一条 `// source: <file>:<export>` 行，以及 `// evidence: local|external` 或 `// derived-from: <label>`。样式问题使用 `nudo:contract-lint`（`--lint` 下退出 `1`），并给出修复方向：规范元数据用 `--format`，缺失/陈旧元数据用 `--emit`。

`nudo contract --format <paths…> [--write] [--json]` 默认预览 unified diff；`--write` 原子写盘。它只规范化生成段段头与 `// source:`、`// evidence:`、`// derived-from:` 元数据行（空白与小写 evidence）。手写代码、约束表达式、其他注释、BOM 与行尾保持逐字节不变；缺失元数据绝不发明，不可解析的侧车 fail-closed（`nudo:contract-load`）且不写盘。

`--json` 对 `--lint` 输出单个对象 `{ ok, summary, files[], pathErrors?, targetErrors? }`，对 `--format` 输出 `{ ok, changed, written, files[], pathErrors?, targetErrors? }`；每个文件条目包含 `sidecar`、`diagnostics[]`、`changed`、`written` 与 `diff?`。两种模式均与其它 contract 模式及 `--from`/`--trusted` 互斥；`--format` 可接受 `--write`（包括与 `--json` 同用）。 `--lint` 的诊断带 `actions[]` —— 与 `check --json` 同一套结构化词汇（逐码表见 [Agent API](../api/agent.md#nudo-check)），命令以信封文件为目标（`nudo contract --format --write lib.js`、`nudo contract --emit lib.js`）；另带 `fix`，即主要动作的文本形式，供人类面阅读。`--format` 的失败诊断保留自己的只读 `fix`（其 `actions[]` 为空 —— `--format` 不派生后续命令）。

## 官方模板与侧车复用（--template）

`nudo contract --template <kind>` 向 stdout 输出只读起步模板（可直接重定向为文件）；`--json` 返回 `{ ok, kind, summary, filename, source }`。未知 kind、位置参数或与其他契约模式混用都按用法错误拒绝。模板是语法合法的片段，不会为现有项目发明义务。

| Kind | 建议文件 | 展示内容 |
|------|----------|----------|
| `fn` | `api.nudo.js` | 函数侧车绑定：形参 shape、返回约束、`.optional()`、引号 `"...rest": array(...)`、`{ throws }` |
| `shapes` | `shapes.nudo.js` | 可复用值模板（供 `@nudo:import` 与侧车导入） |
| `klass` | `models.nudo.js` | 单继承 `{ extends }` 的类契约（继承构造器、静态成员） |
| `package` | `index.nudo.js` | 发布用包契约入口：`fn`、值约束、`.deprecated(reason)` |
| `directive` | `api.js` | 源码内 `@nudo:contract` 指令 + `/// @nudo:import` |

```bash
nudo contract --template fn > api.nudo.js
nudo contract --template shapes > shapes.nudo.js
nudo contract --template klass --json
```

**侧车导入/复用工作流：**

1. 共享域模板集中在一个侧车模块（如用 `--template shapes` 生成 `shapes.nudo.js`），导出为值约束（`export const positive = number().gt(0);`）。
2. 函数侧车用相对 `.nudo.js` 导入复用：`import { positive } from "./shapes.nudo.js";`，再写 `export const f = fn({ x: positive }, positive);`。
3. 源码内用 `/// @nudo:import { positive } from "./shapes.nudo.js"` + `@nudo:contract x positive` 复用（`@nudo:contract` 引用的模板必须显式导入；侧车只自动绑定同名 `fn` 导出）。
4. 用 `nudo contract --lint <file>` / `nudo contract --format --write <file>` 检查与规范化；草稿（`--draft`）与生成段（`--emit`）保持可审阅，永不覆盖手写导出。
5. 包契约（`nudo.contracts` / `exports.nudo`）只允许导入包根内的相对 `.nudo.js` / `.nudo.mjs`；依赖契约永不会从 `node_modules` ambient 加载。

## API 文档生成（--api-docs）

`nudo contract --api-docs <paths…> [--out <file>] [--json]` 从导出契约表面渲染确定性 Markdown（与 `nudo contract` 打印同一批条目，含 `[handwritten]`、`[generated]`、`[implicit]` 标注）。本地辅助函数非公共 API，予以省略；别名导出使用导出名标题并附本地函数说明。

该模式只读且 fail-closed：路径错误、侧车装载/绑定错误、分析失败及不可满足的导出契约退出 `1`，绝不写入 `--out`。`--out <file>` 原子写盘（自动创建父目录）；省略时 Markdown 输出到 stdout。`--json` 输出单个对象 `{ ok, files[], out?, written?, pathErrors?, targetErrors?, diagnostics? }` 而非 Markdown。

```bash
nudo contract --api-docs src/lib.js
nudo contract --api-docs src/ --out docs/API.md
nudo contract --api-docs src/lib.js --json
```

## 契约注册表与发布就绪检查（--registry）

`nudo contract --registry <paths…> [--out <file>] [--json] [--trusted]` 构建确定性 JSON 包契约目录（`nudo-contract-registry-v1`）。输入为包目录（或其 `package.json`）与显式 `*.nudo.js` / `*.nudo.mjs` 文件。

- 包输入走与 `--health` 相同的 manifest 扫描：校验 `nudo.contracts` / `exports.nudo`、`package.json#files` 与 `nudo.contractApiHashes`；缺失/非法声明、加载错误与期望 hash 不匹配均 fail-closed（退出 `1`，不写 `--out`）。
- 显式契约文件直接加载，可读时附带最近包的 `package` / `version`；不含 `subpath`、`source` 或 manifest hash 校验。
- 条目按 `file` 再 `subpath` 排序，含 `package`、`version`、`subpath`、`source`、`algorithm`、`apiHash`、`declaredApiHash` / `apiHashMatches`（有声明时）、`fingerprint` 以及逐导出 `{ exportName, kind, hash, display, deprecation? }`。
- `--out <file>` 仅在 `ok` 时原子写入规范 `{ schema, entries }` JSON（自动创建父目录）；`--json` 输出 `{ ok, schema, entries[], out?, written?, pathErrors?, diagnostics? }`，诊断带结构化 `actions[]`。命令绝不修改 `package.json` 或契约文件。

```bash
nudo contract --registry . --out contracts.json
nudo contract --registry dist/index.nudo.js --json
nudo contract --registry . --trusted --json
```

## 旗标

| 旗标 | 配合 | 效果 |
|------|------|--------|
| `--draft` | — | 从现有代码打印可审阅草稿（代码优先） |
| `--write` | `--draft` / `--from-dts` / `--format` | 把草稿写入磁盘（`--draft` 的 JS 源写 `*.nudo.draft.js`，TS 源 / `--from-dts` 写 `*.nudo.draft.ts`，贴着源文件），或搭配 `--format` 把规范化元数据写入侧车 |
| `--emit` | — | 写入/更新 `@generated` 段（默认：只刷新已有段） |
| `--fn <name>` / `--all` | `--draft` / `--emit` | 限定导出名 / 目标为全部导出 |
| `--from <paths…>` | 打印 / `--draft` / `--emit` | 供域证据的使用处文件 |
| `--from-dts` | — | 逆向 `.d.ts` / 带注解 TS / 包类型为 `.nudo.draft.ts` 可审阅草稿（**不执法**） |
| `--coverage` | — | 报告导出可调用契约覆盖率（`handwritten`/`generated` vs `implicit`） |
| `--min-coverage <percent>` | `--coverage` | 聚合覆盖率低于 `<percent>`（0–100）时退出 `1` |
| `--lint` | — | 报告契约装载/绑定/表面问题与生成段元数据漂移（只读；出错退出 `1`） |
| `--format` | — | 规范化生成段元数据（默认预览 diff；`--write` 原子写盘） |
| `--template <kind>` | — | 向 stdout 输出官方起步模板（`fn` / `shapes` / `klass` / `package` / `directive`）；`--json` 回显 `{ ok, kind, summary, filename, source }` |
| `--api-docs` | — | 从导出契约生成确定性 Markdown API 文档（只读；fail-closed；可配 `--out <file>`） |
| `--registry` | — | 从包目录 / package.json 与显式 `*.nudo.js` / `*.nudo.mjs` 文件构建确定性 JSON 契约注册表（只读；manifest/加载/hash 错误 fail-closed；可配 `--out <file>`） |
| `--out <file>` | `--api-docs` / `--registry` | 原子写入产物（自动创建父目录），而不是 stdout |
| `--force` | `--from-dts --write` | 覆盖内容不同的既有机器原稿（人工改过的草稿永不覆盖） |
| `--dry-run` | `--emit` / `--draft --write` / `--from-dts --write` | 打印 unified diff 而不写盘 |
| `--exit-on-diff` | `--emit --dry-run` | 侧车将变化时退出码 `1` |
| `--json` | 打印 / `--draft` / `--emit` / `--from-dts` / `--coverage` / `--lint` / `--format` / `--api-docs` / `--registry` | 打印 / `--draft` / `--emit` / `--from-dts` 为供 agent 审阅的 **JSON 数组**（顶层**恒为数组**，每个输入一个元素）；`--draft` 下每个元素是 `{ file, draftPath, draftSource, diff, entries[] }`，`--emit` 下是 `{ file, sidecar, changed, written, skipped[], issues[], diff? }`，`--from-dts` 下是 `{ file, files[], inputs[], label, draftPath, draftSource, diff, stats, exports[], acceptTargets[], requested, dryRun, changed, draftable, written, wouldWrite?, refused?, errors? }`，打印形态是 `{ file, entries[] }`。`--coverage` 输出单个 `{ ok, minCoverage?, total, covered, handwritten, generated, implicit, coverage, files[], pathErrors?, targetErrors?, diagnostics? }` 对象；`--lint` 输出单个 `{ ok, summary, files[], pathErrors?, targetErrors? }` 对象；`--format` 输出单个 `{ ok, changed, written, files[], pathErrors?, targetErrors? }` 对象。`--api-docs` 输出单个 `{ ok, files[], out?, written?, pathErrors?, targetErrors?, diagnostics? }` 对象。`--registry` 输出单个 `{ ok, schema, entries[], out?, written?, pathErrors?, diagnostics? }` 对象。路径 / 用法错误使用 `{ pathErrors: [{ path, code, message, suggestion? }] }`。 |

打印 / `--draft` / `--from-dts` 仅在用法 / IO 错误时失败（含 `--from-dts --write` 守卫拒绝：既有不同草稿未带 `--force`、人工改过草稿或无可写导出）；`--emit` 另在 `--exit-on-diff` 且有 diff 时失败 —— emit 期间看到的分析诊断只打印，绝不挡 exit。`--coverage` 另在侧车装载错误或（配合 `--min-coverage` 时）聚合覆盖率低于阈值时失败。`--lint` 在契约装载/表面错误与 `nudo:contract-lint` 样式发现时失败；`--format` 在用法 / IO 错误或侧车不可解析时失败（预览有变化本身退出 `0`）。`--api-docs` 在路径/侧车/分析错误、不可满足导出契约与 `--out` 写盘错误时失败。`--registry` 在路径错误、manifest/加载/API hash 错误与 `--out` 写盘错误时失败。完整表：[CLI Reference](../api/cli-reference.md#nudo-contract)。

## 用 check 门禁

![侧车自动绑定](/img/sidecar-bind.svg)

*同名侧车 `*.nudo.js` 自动绑定到 `calc.js` 导出，作为 L1 进入 `nudo check`。*

```bash
npx nudojs check src/
```

见 [nudo check](./check.md) 与[诊断术语表](../reference/diagnostics.md)。

## 下一步

- [迁移现有 JS](./migrating-js.md) —— 完整 draft → accept → CI 路径
- [从 TypeScript 迁移](./migrating-from-typescript.md) —— TypeScript 源码的 `--from-dts`
- [Recipes](./recipes.md) —— 渐进契约、monorepo
- [指令](../concepts/directives.md) —— `@nudo:contract` 文法
- [边界](../concepts/limits.md) —— promote ≠ 义务；诚实边界

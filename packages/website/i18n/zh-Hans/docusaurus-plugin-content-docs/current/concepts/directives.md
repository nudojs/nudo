---
toc_max_heading_level: 2
description: "全部 @nudo: 指令（case、mock、pure、skip、opaque、sample、contract、assume、invariant、throws、import、env、mock-module、as、replace）的语法、约束与示例完整参考。"
---

# 指令系统

指令是控制 Nudo 如何分析代码的结构化注释。它们使用 `@nudo:` 命名空间以避免与 JSDoc 和其他工具冲突。将指令放在函数上方的块注释中。

**契约产品**主路径在侧车文件——`*.nudo.js` 模块自动绑定源码同名导出，`@nudo:contract` 是其源码内形态。见 [@nudo:contract](#nudocontract--source-contract) 与 [`nudo contract`](../guides/contract.md) 命令。

## 指令语法

所有指令都在 `@nudo:` 命名空间下，以结构化注释的形式编写：

```javascript
/**
 * @nudo:case "name" (arg1, arg2)
 * @nudo:mock fetch = ...
 */
function myFunction(a, b) {
  // ...
}
```

多个指令可以出现在同一个注释块中。解析器会在引擎运行前提取它们。

函数级指令（`@nudo:case`、`@nudo:mock`、`@nudo:pure`、`@nudo:skip`、`@nudo:sample`）也接受紧贴函数上方的单行 `// @nudo:…` 注释：

```javascript
// @nudo:mock fetch = (url) => ({ ok: true, json: () => ({ id: 1 }) })
// @nudo:case "user" (1)
async function fetchUser(id) {
  const res = await fetch(`/api/users/${id}`);
  return res.json();
}
```

两种形态解析完全一致——尤其是 mock 表达式的单行规则对两者都适用（见 [@nudo:mock](./mocking.md)）。当 `//` 前缀的指令可能被误读为被注释掉的代码时，优先使用块注释形态。

---

## @nudo:case — 调试见证 {#nudocase--debug-witnesses}

case 是 **debug 见证**：Nudo 为场景执行而使用的具体输入。它不是契约产品——契约住在 `*.nudo.js` 侧车 / `@nudo:contract`（见 [@nudo:contract](#nudocontract--source-contract)）。`@nudo:case` 仍支持 `nudo test` 断言与 LSP 场景切换。case 实参使用具体值或约束构建器。

提供具名执行用例。每个用例定义**具体**输入，供 Nudo 调试场景执行函数时使用。

### 语法

```text
@nudo:case "name" (arg1, arg2, ...)
@nudo:case "name" (arg1, arg2) => expectedType
```

- **name** — 用例的字符串标识符（如 `"double digits"`）。
- **args** — 逗号分隔的**具体**参数（`5`、`"hello"`、`{…}`）。
- **expected**（可选）— `=>` 之后的类型表达式（具体字面量或约束构建器，与 args 同一文法），由 `nudo test` 对推断结果断言。

### 示例

```javascript verify
/**
 * @nudo:case "positive numbers" (5, 3)
 * @nudo:case "negative result" (1, 10)
 */
function subtract(a, b) {
  return a - b;
}
```

```javascript verify
/**
 * @nudo:case "strings" ("hello")
 * @nudo:case "numbers" (42)
 * @nudo:case "array" ([1, 2, 3])
 */
function process(x) {
  if (typeof x === "string") return x.length;
  if (typeof x === "number") return x * 2;
  return x.length;
}
```

带有预期结果：

```javascript verify
/**
 * @nudo:case "basic" ("abc") => number()
 * @nudo:case "empty" ("") => lit(0)
 */
function len(s) {
  return s.length;
}
```

---

## @nudo:mock — Mock 外部依赖 {#nudomock--mock-external-dependencies}

在求值期间将外部依赖替换为 mock 实现——`fetch`、文件系统 API 或其他 Nudo 无法直接执行的代码。完整语法（五种形式）、单行规则、evaluator 注意事项与可运行示例：[模拟外部依赖](./mocking.md)。

---

## @nudo:pure — 标记纯函数 {#nudopure--mark-pure-functions}

将函数标记为纯函数。Abs `fn` 值携带纯标记，求值器**按实参 Abs 记忆化调用结果**（同实参命中缓存）。仅用于无副作用函数；加不加指令分析结果都正确。

### 语法

```text
@nudo:pure
```

### 示例

```javascript verify
/**
 * @nudo:pure
 * @nudo:case "add" (number(), number())
 */
function add(a, b) {
  return a + b;
}
```

---

## @nudo:skip — 跳过求值 {#nudoskip--skip-evaluation}

跳过函数体的抽象解释：被跳过的函数不做分析，所以它不会产生引擎债（`nudo:unknown-inference`）噪声，也不会因其函数体含不支持的语法而产出 `nudo:unsupported-syntax` 降级。没有返回类型表达式时，函数报告为 `skipped (no return type declared)`，且 `nudo check` 把它的返回值打印为 `any`（无约束——不是保留给推导失败的 `unknown`）；在指令后添加约束构造器表达式即可声明返回类型。

### 语法

```text
@nudo:skip
@nudo:skip => returnsExpr
@nudo:skip (returnsExpr)
```

- **returnsExpr**（可选）— 用作返回类型的类型值表达式。须写成 `=> expr` 或整段 `(…)` 包裹；`@nudo:skip` 后的裸散文会被忽略（不是类型）。

### 范围

- **不做函数体分析。** 声明的类型（或 `any`）成为签名返回值；被跳过的函数体不参与入口 may-throw（L2）求值，其内部的不支持语法也不针对该声明报告。
- **声明仍留在模块里。** 被跳过的函数保留形参与调用面，调用点不会被替换成桩——同级代码照常解析该函数。若替换必须改变调用方看到的东西，用 [`@nudo:opaque`](#nudoopaque--replace-a-statement)（或侧车 `{ opaque: true }`）。
- **形参义务保留。** `@nudo:contract` 前置条件仍会门禁调用点，形参展示仍来自手写契约——对带 `@nudo:contract x positive` 的被跳过函数 `needsPositive`，`nudo check` 报告 `needsPositive(x: number) => any`。
- **返回契约仍被检查。** `@nudo:contract return positive` 之下的 `@nudo:skip => lit(0)` 会报告 `nudo:constraint-violated`。

### 示例

```javascript verify
/**
 * @nudo:skip
 */
function heavyComputation(data) {
  // Complex algorithm Nudo should not evaluate
  return processData(data);
}
```

**推断输出（`nudo test`）：**

```text
=== heavyComputation ===
  skipped (no return type declared)
```

```javascript verify
/**
 * @nudo:skip => number()
 */
function unannotatedHeavy(x) {
  // Explicit return type via the directive
  return expensiveOp(x);
}
```

**推断输出（`nudo test`）：**

```text
=== unannotatedHeavy ===
  skipped (declared): number
```

模型无法转译的函数体在被跳过时没问题——指令就是显式逃生口，因此不会为它报告任何降级：

```javascript
/** @nudo:skip => number() */
export function legacyLoad(path) {
  using handle = open(path);
  return 1;
}
```

**推断输出（`nudo check`）：**

```text
  legacyLoad(path: any) => number
```

---

## @nudo:opaque — 替换语句 {#nudoopaque--replace-a-statement}

语句级逃生口。带指令的语句**不转译也不求值**：它被替换为持有声明值的表达式，因此模型未覆盖的构造（`using` / `await using`、类 `accessor`、装饰器、合并的 `namespace` / `enum`）可以在一个本来可分析的函数里被围起来，而函数体其余部分照常求值。这正是它与 `@nudo:skip` 的区别——后者跳过整个函数声明的分析（调用点不会被替换成桩）。

### 语法

```text
// @nudo:opaque
// @nudo:opaque => typeExpr
// @nudo:opaque (typeExpr)
```

- **位置** —— 作为**前置**注释写在被替换语句上方：语句上一行，或形如 `/** @nudo:opaque => number() */` 的块注释。与代码写在同一行的注释是尾随注释，不生效。
- **typeExpr**（可选）—— 语句值的类型值表达式。裸 `@nudo:opaque` 声明 `unknown`。
- **绑定保持可见。** 声明保留绑定名与导出槽位（`export function f`、`export class C`、`export const c`、`export default function`、普通 `const`），只有值换成声明的那个。
- **调用方看到声明值。** opaque 函数的发布返回值就是声明（裸写法 `(x: any) => unknown`，`=> number()` 则为 `(x: any) => number`），其原始函数体永不运行。

### 载荷格式错误

不是类型表达式的载荷会报语法警告（`nudo:directive-syntax`），语句仍按裸 opaque 生效：

```text
@nudo:opaque => requires a type expression (e.g. // @nudo:opaque => number())
```

### 示例

```javascript
export function legacyFlag(flag) {
  // @nudo:opaque => number()
  using handle = open("legacy");
  return flag ? 1 : 2;
}
```

**推断输出（`nudo check`）：**

```text
  legacyFlag(flag: any) => 1 | 2
```

---

## 侧车逃生标记 {#escape-markers}

同样两种逃生口也以手写**侧车标记**的形式存在——源码文件里不需要注释。`*.nudo.js` 的绑定可以是对象而不是 `fn(...)` 约束：

```js
import { number } from "@nudojs/core";
export const f = { skip: true };
export const g = { opaque: true };
export const h = { skip: true, returns: number() };
export const old = { skip: true, deprecated: "use /v2" };
```

| 标记 | 作用 | 默认发布返回值 |
|------|------|----------------|
| `{ skip: true }` | 声明保留其义务（形参、调用面）；其函数体不针对该声明分析 | `any` |
| `{ opaque: true }` | 整个声明在转译期被声明值替换；原始函数体永不运行 | `unknown` |
| `returns: <constraint>` | 为任一标记声明发布返回值 | （该标记的默认值） |
| `deprecated: true \| "<reason>"` | 标记导出已弃用（reason 会 trim，上限 512 字符；空串等价无 reason） | — |

- 同一绑定上 `skip` 与 `opaque` 互斥：`{ skip: true, opaque: true }` 会让契约加载失败并给出 `skip and opaque are mutually exclusive — use { skip: true } / { opaque: true }, optionally with returns: <constraint>`（`nudo:contract-load`）。
- `deprecated` 只接受 `true` 或字符串 reason；`false`、数字、对象与超过 512 字符的 reason 一律 fail-closed 为 `nudo:contract-load`。根 `fn(..., { deprecated })` 选项等价于链式 `.deprecated(reason?)`。被标记导出会打印 `[deprecated]` / `[deprecated: reason]` 后缀、在 `.d.ts` 中发射 `@deprecated` JSDoc、进入包 API hash，并在 `nudo check` 调用点触发不挡门禁的 `nudo:contract-deprecated` warning。
- 类方法通过类绑定标记：`export const C = { m: { skip: true } }`。

`nudo contract` 会把逃生标记印在绑定层旁边，`--json` 条目带 `"escape": "skip"` / `"escape": "opaque"`：

```text
m.js
  f  [handwritten]  (x: any)  [skip]
  g  [handwritten]  (x: any)  [opaque]
  h  [handwritten]  (x: any)  [skip] → number()
```

源码形态 `@nudo:skip` / `// @nudo:opaque` 不会在 `nudo contract` 行上留下徽标——它们本来就写在源码里。

---

## @nudo:sample — 循环采样（保留，无效果） {#nudosample--loop-sampling-reserved-no-op}

`@nudo:sample` 已被解析但没有消费者——analyzer 会丢弃它（`service/src/analyzer-orchestrate-uncached.ts` 中的 `void sampleDirective`）。它不会改变循环求值：抽象循环已使用有界精确前缀加 head-widening 后不动点摘要（`LoopSummary`，以 `DEFAULT_MAX_LOOP_ITERS = 8` 为抽象预算），采样没有接线到独立阶段。该指令为源码兼容而被接受，但对输出无任何影响；不要依赖它在精度与性能之间权衡。

### 语法

```text
@nudo:sample N
```

- **N** — 正整数。分析时被忽略。

---

## @nudo:contract — 源内契约 {#nudocontract--source-contract}

把契约挂到参数或返回值。约束以 Pred 进入 Abs，**参与代数**（`x>0` ⇒ `x+1>1`），不只是调用点挡板。

产品名：**contract**（侧车 `*.nudo.js` / `@nudo:contract`）。

### 主路径：侧车自动绑定

推荐形态把契约写在源码旁的侧车文件里：`<file>.nudo.js`（对应 `.js`/`.mjs`）或 `<file>.nudo.ts`（对应 `.ts`/`.mts`）。每个 `export const <name> = fn({ ... }, ...)` **自动绑定**源码中同名本地 named export——源码零注解：

```javascript
// calc.js
export function addTax(x) {
  return x + 1;
}

export function greet(name) {
  return name;
}
```

```javascript
// std.nudo.js — 共享约束模板
import { number } from "@nudojs/core";

export const positive = number().gt(0);
```

```javascript
// calc.nudo.js — 侧车契约
import { fn, lit, number, string, union } from "@nudojs/core";
import { positive } from "./std.nudo.js";

export const addTax = fn({ x: positive.shift(1) }, number());
export const greet = fn({ name: union(lit("ada"), lit("bob")) }, string());
```

```bash
$ nudo contract calc.js
calc.js
  addTax  [handwritten]  (x: number().gt(1)) → number()
  greet  [handwritten]  (name: union(lit("ada"), lit("bob"))) → string()
```

侧车是真实 JS 模块：可从 `@nudojs/core` 引入构建器、经相对 import 从**其它侧车**引入约束。加载失败、import 成环、不识别导出形态都是 **error**（`nudo:contract-load`、`nudo:contract-cycle`），不再静默回落。

**构建器**（`@nudojs/core`，裸包名同样注入）：

| 构建器 | 含义 | 示例 |
|---------|------|------|
| `number()` / `string()` / `boolean()` | 原始类型域 | `number()` |
| `shape({ id: number() })` | 对象形状（字段递归） | `shape({ id: number().gt(0) })` |
| `array(c)` | 数组元素约束 | `array(string())` |
| `lit(v)` | 字面量域 | `lit(42)` / `lit("ada")` / `lit(true)` |
| `union(...cs)` | 域之并 | `union(lit(42), lit("a"))` |
| `fn(params, returns?, { throws? })` | 一等函数契约 | `fn({ x: number() }, number())` |
| `.gt(n)` `.ge(n)` `.lt(n)` `.le(n)` `.int()` | 数值界（链式） | `number().gt(0).int()` |
| `.min(n)` `.max(n)` | 长度界——`length(s)` pred（字符串/数组） | `string().min(1)` |
| `.length(n)` | 长度等值界（`length(s) = n`） | `string().length(3)` |
| `.startsWith(s)` `.endsWith(s)` | 字符串前缀/后缀谓词（check 对字面量与更紧谓词可判定；dts 发射 `` `on${string}` `` 等模板字面量类型；guard/schema/standard 经共享运行时 Pred 子集校验该谓词，不支持形式 fail-closed） | `string().startsWith("on")` |
| `.shift(n)` | 每个常数界整体 `+n` 平移 | `positive.shift(1)` |
| `and(...cs)` | 标量合取（顶层函数，不是链式方法） | `and(positive, number().lt(10))` |
| `partial(c)` / `pick(c, keys)` / `omit(c, keys)` | 形状工具 | `partial(user)` |
| `lazy(() => c)` | 自引用模板（仅侧车 —— 指令文法不支持箭头函数） | `shape({ object: lazy(() => node).optional() })` |

`shift` 只对数值标量链合法（每个界的右端是字面量），否则 throw。`partial`/`pick`/`omit` 接受 `shape(...)` 约束。

**自动绑定规则：**

- 绑定源码文件的**本地导出**：同名 named export（`export function` / `export const`）、本地 export 列表/别名、具名 `export default`（本地名与 `default` 双登记）以及静态 CJS `module.exports` / `exports.x`。re-export/barrel 不在此绑定（契约跟定义文件）；依赖包的公共契约改由显式 manifest 解析。
- `fn({ ... })` 的键按参数名绑定：普通标识符、解构绑定名，或嵌套解构的**点路径键**。嵌套 pattern 的外层键仍可整体绑定 `shape(...)`；数组元素没有路径形态。平铺名与同拼写的点键冲突时平铺名优先。

```javascript
// v.js
export function nested({ card: { grade } }) {
  return grade + "#";
}
```

```javascript
// v.nudo.js —— 'card.grade' 绑内层字段；'card' 绑整个对象
import { fn, string } from "@nudojs/core";

export const nested = fn({ "card.grade": string() }, string());
```

- `node_modules/` 下的侧车不会被本地 auto-binding 自动加载。依赖包契约只能通过显式包契约 manifest（`nudo.contracts` / `exports.nudo`）和默认受限运行时解析；消费者可用 `package.json#nudo.packageContractTrust` 显式允许指定包走可信宿主 JS（协议见 `docs/design/package-contract-protocol.md`）。
- 源码注解与侧车对同参的约束**合取**；矛盾合取（如 `x > 0` ∧ `x < 0`）报 `nudo:contract-conflict`。
- 合并序：手写（源码注解 ∪ 侧车绑定）> 生成段 > 隐式推导。`nudo contract` 按层标注（`[handwritten]` / `[generated]` / `[implicit]`）。

### 源码内形态

```text
@nudo:contract <param> <constraint>
@nudo:contract return <constraint>
@nudo:contract return <rel> <expr>
```

- **param** — 参数名，或字面量 `return` 表示后置
- **constraint** — 来自 `*.nudo.js` 的导出名，经 `/// @nudo:import` 引入
- **`return <rel> <expr>`** — **依赖式返回**义务，比较对象是返回项（`return >= x`、`return > x + 1`）。`x ± c` 上的 `>=` / `<=` 可由 IEEE 舍入单调性证明（`c >= 0` 时 `round(b + c) >= b`）；无界操作数上的严格 `>` / `<` 诚实证不出（`2^53 + 1 = 2^53`），报 `nudo:unproven-return`，绝不判违例。
- **契约内 binder（侧车）** — `bind("a", constraint)` 在单条约束树里给槽位域命名；`ref("a")` 复用，`ref("a").at("field")` 投影字段。作用域 = 单个侧车导出；找不到 binder 的 `ref` fail-closed（`nudo:contract-load`），绝不退化成 `any()`。跨位形态：`fn({ items: array(bind("a", any())), transform: fn({ x: ref("a") }, bind("b", any())) }, array(ref("b")))` 投影为 `<A, B>(items: A[], transform: (x: A) => B) => B[]`。依赖式返回的侧车形态是 `rel(">", "x")`。`rel` 是 check 专用义务（在定义处按 `nudo:unproven-return` 执法）；运行时投影 fail-closed：契约带 `rel` 的 entry 在 guard/schema/standard 一律 unsupported，不会只校验 `number` 域；`.d.ts` 发射域类型并保留 `Contract:` 注释。
- **类实例、方法与 `this`（侧车）** — 用 `brand(ClassName, shape({ fields, methods }))` 描述实例；方法是 `fn(...)` 字段，fluent `this` 返回可用 `ref("This")`。实例类方法侧车绑定中未绑定 `ref("This")` 自动绑定到类实例 brand；静态方法与普通函数不自动绑定，仍报 `nudo:contract-load`。`ref(...).at(path)` 可投影 brand 字段与 index 键。类值 / 构造器签名已通过导出根 `klass(name, instance, ctor?, statics?)` 契约支持（获批准的 `ctorSig` Abs facet）：降级为类值 brand + 构造器签名，执法构造器/实例/静态成员契约（含无 `new` 调用失败），并投影为 `declare class`。`klass` 支持单继承：`klass(name, instance, ctor?, statics?, { extends: Base })` 在加载期合并基类实例/静态成员（override 须保持兼容；optional/readonly 与字段↔方法修饰须一致），省略构造器时继承基类构造器，包 `.d.ts` 投影发射 `class D extends B` 且不重复基类成员（Base 须为同模块另一个导出 `klass`）。`klass` 仅导出根可用（`extends` 是唯一的嵌套 `klass` 槽）；多继承/mixin、构造器返回声明/overloads、静态 `ref("This")` 与 guard/schema/standard 面类值投影均 fail-closed。普通对象袋仅投影为对象值，不会被猜测为类；泛型条件类型仍不支持：`when(...)` 对未解析 `ref`、自由 `bind`、`any`/`unknown` 或部分重叠以 `conditional not statically decidable` fail-closed。

### 示例

```javascript
/// @nudo:import { positive, delay } from "./shapes.nudo.js"

/**
 * @nudo:contract x positive
 * @nudo:contract return positive
 */
function inc(x) {
  return x + 1;
}

/**
 * @nudo:contract ms delay
 */
function setDelay(ms) {
  if (ms > 0) return ms;
  return 0;
}

setDelay(0);   // error: 0 ⊭ delay
setDelay(100); // ok
```

无需 `interface` 的 object 形状：

```javascript
// shapes.nudo.js
export const user = shape({
  id: number().gt(0),
  name: string(),
});

/**
 * @nudo:contract u user
 */
function register(u) {
  return `${u.id}:${u.name}`;
}
```

---

## @nudo:assume — 用户引理 {#nudoassume--user-lemmas}

声明一条引擎推导不出的**跨变量引理**——关于两个形参或顶层局部量的算法事实（编辑距离 ≤ 较长串的长度），普通区间传播表达不了它：那需要两个抽象值之间的相关性。前提参与除法关系折叠——`d <= max ∧ max > 0 ⇒ d/max <= 1`（镜像与负分母翻转不等号）——下游 `+` / `-` / `*` 折叠消费推出的界，于是 `1 - d/max ∈ [0,1]` 这类返回契约变得可证。

### 语法

```text
@nudo:assume <expr> <= <expr>
@nudo:assume <expr> >= <expr>
```

`<expr>` 是 JS 绑定名、数值字面量，或简单算术表达式（`name + number` / `name - number`，左结合；括号、`*`、`/` 不接受）。例：`d <= max`、`i + 1 <= n`、`d <= 10`。

- **函数级**——写在紧邻函数上方的注释块里，与 `@nudo:contract` 同一条扫描路径；锚定到最近的函数。
- 表达式里引用的每个名字都必须是**锚定函数的形参或函数体顶层的 `const`/`let`/`var` 局部绑定**（`d`、`max`）——只收函数体直接子语句中 `VariableDeclaration` 的普通 `Identifier` 声明名；解构、嵌套块、`for` 头声明不接受。否则 error `nudo:assume-invalid`。
- 局部量按 **SSA 语义**锚定——引理作用于绑定值，从定义点生效到作用域尾；重新赋值后相关性保守失效（不折）。
- 锚定只在目标函数自己的帧激活——callee 帧前提已清空，同名局部不会误匹配。
- 只接受 `<=` / `>=`（`>=` 归一为 `le`）。`<`、`>`、`==` 非法；常数与简单算术合法（`d <= 10`、`i + 1 <= n`）。侧车够不到函数自己的局部量：局部量的常数界放在**生产它的 callee 的返回**上（如 levenshtein 侧车 `return number().ge(0)`）。
- 多行可叠加——前提合取。

### 语义——公理，不是被检验的事实

- **引擎从不验证引理。** 证明依赖它时，`nudo check` 发 info `nudo:assume-relied`（`sim: return contract proved via @nudo:assume d <= max`），并建议用具体 `@nudo:case`（`nudo test`）证伪。错误引理会让受影响的证明 unsound——引理要少、要可评审。
- **前提不跨调用边界继承。** callee 帧看到的前提槽为空（函数入口清空、退出恢复）；递归调用保守清空。关于 `sim` 的 `d`/`max` 的引理不会泄漏进别的函数的同名形参。前提激活期间，契约面采用（contract-face adoption）同样跳过：无信息实参不会被重锚到 callee 的形参名上，Fabricate 出的同名 term 无法流回 caller 帧冒充引理变量（否则 `sim` 内调用 `helper(d)` 会让 `helper` 自己的 `d` 与引理的 `d` 碰撞）。

### 示例——相似度得分

```javascript
// sim.js
/**
 * @nudo:assume d <= max
 */
export function sim(d, max) {
  return max === 0 ? 1 : 1 - d / max;
}
```

```javascript
// sim.nudo.js
import { fn, number } from "@nudojs/core";

export const sim = fn(
  { d: number().ge(0), max: number().ge(1) },
  number().ge(0).le(1),
);
```

```text
$ nudo check sim.js
nudo check  sim.js  OK  0 error · 0 warning · 1 info · 1 fn
signatures
  sim(d: number, max: number) => number
issues
  [INFO sim] sim: return contract proved via @nudo:assume d <= max  (nudo:assume-relied)
    → @nudo:assume is a user-supplied axiom — falsify it with concrete @nudo:case runs (nudo test)
```

去掉 `@nudo:assume` 行，同一文件 + 侧车**诚实保留为证不出**——warning `nudo:unproven-return`：

```text
[WARNING sim] sim: return value ⊭ @nudo:contract return number().ge(0).le(1)  (nudo:unproven-return)
```

区间传播分别知道 `d >= 0` 与 `max >= 1`，但没有东西把两个值关联起来——这条相关性正是引理所提供的。

### 示例——局部量作引理名

引理名也可以是锚定函数函数体的顶层局部量：

```javascript
// sim.js
/**
 * @nudo:assume d <= max
 */
export function sim(a, b) {
  const d = rawDist(a, b);   // 编辑距离
  const max = maxLen(a, b);  // 较长串的长度
  return 1 - d / max;
}
```

`d`、`max` 是函数体顶层 `const` 局部量——各自锚定在定义点（SSA 语义），引理相关性保持到作用域尾。它们的**常数**界来自各自生产 callee 的侧车——外层函数的侧车够不到自己的局部量：

```javascript
// rawDist.nudo.js / maxLen.nudo.js
import { fn, number, string } from "@nudojs/core";

export const rawDist = fn({ a: string(), b: string() }, number().ge(0));
export const maxLen = fn({ a: string(), b: string() }, number().ge(1));
```

由 `d >= 0`（rawDist 侧车）、`max >= 1`（maxLen 侧车）与引理 `d <= max`，`1 - d/max ∈ [0,1]` 返回契约可折——与形参版同一证明形状（sim 自己的侧车照常携带 `number().ge(0).le(1)`）。

### 与侧车契约的分工

| 事实 | 归属 |
|------|------|
| 常数界——`d <= 10`、`max >= 1` | 侧车 / `@nudo:contract` 构建器（`number().le(10)`） |
| 跨变量引理——`d <= max` | `@nudo:assume`（引擎推导不出） |
| 循环携带界——`dp[*][*] >= 0` | `@nudo:invariant`（循环 join/宽化丢区间证据） |

`.le("max")` 此前被静默接受，产出一个**字符串字面量** pred（`le(self, lit("max"))`），从不参与任何证明。数值界构建器（`gt` / `ge` / `lt` / `le` / `min` / `max` / `shift`）现在在加载期拒绝非数值、非有限实参——侧车以 `nudo:contract-load` 失败：

```text
sidecar './sim.nudo.js' failed to load: nudo le(): finite numeric bound expected, got "max" — variable references are not supported; express cross-variable lemmas with @nudo:assume (issue #152)
```

这类侧车请迁移到 `@nudo:assume`。

---

## @nudo:invariant — 循环不变式 {#nudoinvariant--loop-invariants}

声明一条引擎推导不出的**循环携带界**——[`@nudo:assume`](#nudoassume--user-lemmas) 的循环类比物。循环 join 与宽化保留值域（`number`）但丢区间证据：连 `let last = 0; for (let j = 1; j <= n; j++) last = j; return last` 都证不出 `last >= 1`（自动推导循环不变式是 research-grade——Nudo 不尝试）。指令让用户供不变式；引擎在循环 join / 宽化位实施强化。

### 语法

```text
@nudo:invariant <name><path> <rel> <expr>
@nudo:invariant dp[*][*] >= 0
@nudo:invariant last >= 1
@nudo:invariant i < n
```

`<expr>` 是数值字面量、绑定名（形参 / 顶层局部），或 `name ± number`——支持关系式右端（`i < n`）。

- **函数级**——写在紧邻函数上方的注释块里，与 `@nudo:contract` / `@nudo:assume` 同一条扫描路径；多行可叠加。
- `<name>` 必须是**锚定函数的形参或函数体顶层 `const`/`let`/`var` 局部绑定**；否则 warning `nudo:invariant-invalid`。
- `<path>` 沿绑定下钻：`[*]` 进数组元素 / tuple 成员 / union 数值臂；`.ident` 进对象槽。空路径即标量本身。非数值叶子（字符串、对象）与结构不匹配静默跳过——写错方向的不变式由证明失败暴露，不上报。
- `<rel>` 是 `>=` / `<=` / `>` / `<`（`==`、`!=`、非数值形态如 `dp >= string` 非法 → `nudo:invariant-invalid`）；右端可以是常数、绑定名或 `name ± number`。
- 强化叶子携带 fresh 符号 term 与声明的 pred（conf `path`）；字面量叶子不动——具体值自带真值。

### 语义——公理，不是被检验的事实

- **自动推断永不作为证明前提。** 循环携带标量被宽化时，`nudo check` 发 info 候选（`nudo:invariant-inferred`），给出观测界与样本数——观测极值是单侧证据，不是已证不变式；只有显式 `@nudo:invariant` 行才进入证明。
- **引擎从不验证不变式。** 证明依赖它时，`nudo check` 发 info `nudo:invariant-relied`（`levenshtein: return contract proved via @nudo:invariant dp[*][*] >= 0`），并建议用具体 `@nudo:case`（`nudo test`）证伪。错误不变式会让受影响的证明 unsound——不变式要少、要可评审。
- **不变式不跨调用边界继承。** callee 帧看到的不变式槽为空（函数入口清空、退出恢复）——caller 的 `dp` 引理不会泄漏进 callee 的同名局部。
- 不变式**不**顺手修的：OOB 读位事实保持诚实。抽象下标读 `dp[m][n]` 仍合成 `undefined`；`if (out === undefined) return 0` 守卫在返回契约看到它之前先窄化。

### 示例——编辑距离

```javascript
// levenshtein.js
/**
 * @nudo:invariant dp[*][*] >= 0
 */
export function levenshtein(a, b) {
  const m = a.length, n = b.length;
  const dp = Array.from({ length: m + 1 }, (_, i) => [i]);
  for (let j = 1; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1,
                          dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  const out = dp[m][n];
  if (out === undefined) return 0;
  return out;
}
```

```javascript
// levenshtein.nudo.js
import { fn, number, string } from "@nudojs/core";

export const levenshtein = fn(
  { a: string(), b: string() },
  number().ge(0),
);
```

```text
$ nudo check levenshtein.js --ignore-throws RangeError
nudo check  levenshtein.js  OK  0 error · 0 warning · 1 info · 1 fn
signatures
  levenshtein(a: string, b: string) => 0 | number  throws RangeError
issues
  [INFO levenshtein] levenshtein: return contract proved via @nudo:invariant dp[*][*] >= 0  (nudo:invariant-relied)
    → @nudo:invariant is a user-supplied axiom — falsify it with concrete @nudo:case runs (nudo test)
```

`--ignore-throws RangeError` 为合法的 `Array.from({ length: m + 1 })` array-like 长度 may-throw 拆分 L2 预期（抽象长度上界不可判，native `{ length: 2 ** 32 }` 确实抛）——签名面仍诚实保留 `throws RangeError`。

去掉 `@nudo:invariant` 行，同一文件 + 侧车**诚实保留为证不出**——warning `nudo:unproven-return`（抽象 `dp[m][n]` 读合成 OOB `undefined`；守卫窄化它，但宽化后没有任何界存活来证 `ge(0)`）。

---

## @nudo:throws — 申报有意抛错 {#nudothrows--declare-intentional-throws}

申报函数**有意抛错**。L2（`nudo:entry-may-throw`）要求入口/导出函数不携带未申报的 throw —— 与其藏起 fail-fast，不如把它申报出来。申报只解除已申报种类的 L2；throw 仍保留在签名上（是申报，不是抹除）。

### 语法

```text
@nudo:throws Error
@nudo:throws Error, TypeError
@nudo:throws *
```

- **kinds** —— 逗号分隔的构造器名（空格或 `|` 亦可分隔）。申报 `Error` 覆盖整个 Error 家族（`TypeError`、`RangeError`、`ReferenceError`、`SyntaxError`、`URIError`、`EvalError`、`AggregateError`），语义同 `instanceof Error`；申报具体种类只覆盖自身。
- **`*`** —— 申报任意 throw，L2 全部解除。
- 未申报的种类照常报告 —— 申报是精确的，不是一刀切忽略。

指令为函数级：写在函数正上方的注释块里，与 `@nudo:contract` 同一条扫描路径。另有两个等价申报形态：

- `@nudo:case "name" (args) !! throws` —— 用例后缀申报；裸 `!! throws` 申报任意 throw，`!! throws Error` 按种类申报（`@nudo:case` 仍是 debug 专用）。
- 侧车选项 —— 同名 `*.nudo.js` 绑定上的 `fn(params, returns, { throws: "Error" })`。

申报 ≠ `--ignore-throws`：申报表达「这个 fail-fast 是有意的」，按种类生效；`--ignore-throws` 是迁移期的一揽子放行。两者同时存在时先应用申报。

### 示例

```javascript
/**
 * @nudo:throws RangeError
 */
export function clampPercent(n) {
  if (n < 0 || n > 100) throw new RangeError("n must be within 0..100");
  return n;
}
```

**输出（`nudo check`）：**

```text
nudo check  clamp.js  OK  0 error · 0 warning · 0 info · 1 fn
signatures
  clampPercent(n: any) => any  throws RangeError
(no issues)
```

去掉申报后，同一函数 L2 失败 —— `throw RangeError` 未消化：

```text
nudo check  clamp.js  FAILED  1 error · 0 warning · 0 info · 1 fn
signatures
  clampPercent(n: any) => any  throws RangeError
issues
  [ERROR L1 clampPercent] clampPercent (export): may throw RangeError  (nudo:entry-may-throw)
    actual:   clampPercent(n: any) => any    throws RangeError
    expected: entry total, or @nudo:throws / try-catch
    → throw RangeError → @nudo:throws RangeError / refine / guard / try-catch
    fix:  nudo contract --draft  (emit a sidecar draft you can edit)
docs
  nudo:entry-may-throw → https://nudojs.github.io/nudo/docs/reference/diagnostics#nudo-entry-may-throw
```

报头里的 `L1` 是**行号**，不是契约层 —— 该诊断的层是 L2。L2 语义与其他解除路径（refine 收窄、`try`/`catch` 消化、`--ignore-throws`）见 [L2 —— 入口 throws](../guides/check.md#l2--entry-throws)。

---

## @nudo:import — 约束模板引入 {#nudoimport--constraint-templates}

为 `@nudo:contract` 从 `*.nudo.js` 模块引入约束模板。**文件级**指令，三斜线注释。

### 语法

```text
/// @nudo:import { name1, name2 } from "./shapes.nudo.js"
/// @nudo:import * as ns from "./shapes.nudo.js"
```

- **具名** — 绑定 `@nudo:contract` 使用的导出模板名
- **命名空间** — `@nudo:import * as ns from "…"` 展开为 `@nudo:contract` 中的 `ns.exportName` 引用

### 示例

```javascript
/// @nudo:import { positive } from "./shapes.nudo.js"

/**
 * @nudo:contract x positive
 */
function inc(x) {
  return x + 1;
}
```

---

## @nudo:env — 运行时环境 {#nudoenv--runtime-environment}

声明文件中可用的运行时环境 API。这是一个**文件级**指令，使用三斜线注释放在文件顶部。Nudo 内置了常见环境的类型定义，无需手动为标准 API 编写 mock。

### 语法

```text
/// @nudo:env name1, name2, ...
```

- **names** — 逗号分隔的环境名称。内置环境：`es`、`web`、`node`。
- `web` 和 `node` 自动包含 `es`。
- 除内置名称外，还可以指向一个 TypeScript 文件：`/// @nudo:env ./nudo-env.ts`。该文件必须导出 `defineEnv()` 函数，返回 `{ globals, modules? }` 类型定义（与 Nudo 内置环境相同的形状）。

### 支持的环境

| 名称 | 提供的 API |
|------|----------|
| `es` | `JSON`、`Math`、`Number`、`Array`、`console`、`Promise`、`Date`、错误构造函数等 |
| `web` | `fetch`、`Request`、`Response`、`URL`、`localStorage`、`document`、`navigator`、`crypto`、`performance`、定时器等 |
| `node` | `process`、`Buffer`、`__dirname`、`__filename`、定时器，以及模块：`fs`、`path`、`os`、`crypto`、`url`、`child_process`、`util` |

### 示例

```javascript
/// @nudo:env web

/**
 * @nudo:case "test" (number())
 */
async function fetchUser(id) {
  const res = await fetch(`/api/users/${id}`);
  return res.json();
}
```

```javascript
/// @nudo:env node

import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * @nudo:case "test" (string())
 */
function loadConfig(dir) {
  const content = readFileSync(join(dir, "config.json"), "utf-8");
  return JSON.parse(content);
}
```

### 项目级配置

也可以在 `package.json` 中设置环境，使项目中的所有文件都使用：

```json
{
  "nudo": {
    "env": ["node"]
  }
}
```

文件级 `@nudo:env` 指令会与项目级设置合并（取所有环境名称的并集）。

---

## @nudo:mock-module — 模块级 Mock {#nudomock-module--module-level-mock}

替换或部分替换导入的模块为自定义 mock 文件。这是一个**文件级**指令，使用三斜线注释。

### 语法

**完全替换：**

```text
/// @nudo:mock-module "original-module" from "./mock-file.js"
```

**部分替换（仅指定的导出）：**

```text
/// @nudo:mock-module "original-module" { export1, export2 } from "./mock-file.js"
```

- **original-module** — 要拦截的模块标识符（如 `"lodash"`、`"node:fs"`）。
- **exports**（可选）— 要替换的特定命名导出。未指定的导出回退到原始模块。
- **mock-file** — 提供 mock 实现的文件路径。

### 示例

```javascript
/// @nudo:mock-module "axios" from "./mocks/axios.js"

import axios from "axios";

/**
 * @nudo:case "test" ()
 */
async function getUsers() {
  const res = await axios.get("/api/users");
  return res.data;
}
```

```javascript
/// @nudo:mock-module "lodash" { debounce } from "./mocks/lodash-debounce.js"

import { debounce, throttle } from "lodash";
// debounce 来自 mock；throttle 正常解析
```

模块 mock 逐文件用 `@nudo:mock-module` 声明——不存在项目级 mock 配置。

---

## @nudo:as — 类型断言 {#nudoas--type-assertion}

覆盖下一条语句的值类型。类似 TypeScript 的 `as` 关键字，但以行注释的形式放在语句上方。在 求值引擎上作用于被覆盖语句的 `VariableDeclaration` 初始化值与 `ReturnStatement` 返回值。

解构声明同样受支持：覆盖施加在初始化表达式上，且**每个解构出的名字各自绑定自己推断出的类型**。若标注在其它语句形态上（循环头、`if`/`while` 体、表达式语句、函数声明），那里没有可覆盖的值 ⇒ 指令会显式报 warning `nudo:directive-syntax`，不再被静默忽略。

### 语法

```text
// @nudo:as typeValueExpr
```

### 示例

```javascript
// @nudo:as shape({ port: number(), host: string() })
const config = JSON.parse(content);
// config 现在是 { port: number, host: string } 而不是 unknown
```

```javascript
// @nudo:as array(shape({ id: number(), name: string() }))
return JSON.parse(response);
```

---

## @nudo:replace — 子表达式类型替换 {#nudoreplace--sub-expression-type-replacement}

替换下一条语句中特定子表达式的类型。目标表达式通过源码文本与 AST 节点匹配，不会匹配部分标识符或字符串内容。

### 语法

```text
// @nudo:replace targetExpr typeValueExpr
```

- **targetExpr** — 要替换的表达式源码文本（如 `a`、`res.data`、`JSON.parse(input)`）。
- **typeValueExpr** — 用于替换的类型值。

### 示例

```javascript
// @nudo:replace a number()
const x = a + b;
// 只有 `a` 被替换；`b` 正常求值
```

```javascript
// @nudo:replace res.data array(shape({ id: number() }))
const items = res.data;
```

```javascript
// @nudo:replace JSON.parse(input) shape({ name: string() })
const data = JSON.parse(input);
```

可以叠加多个替换：

```javascript
// @nudo:replace a number()
// @nudo:replace b string()
const result = a + b;
```

**注意：** 每个 `@nudo:replace` 只影响紧跟的下一条语句。

---

## 汇总表

| 指令 | 语法 | 用途 |
|-----------|--------|---------|
| `@nudo:case` | `"name" (args...)` 或 `"name" (args) => type` | 调试 / `nudo test` 见证（不是契约产品） |
| `@nudo:mock` | `name = expr` 或 `name from "path"` | Mock 外部依赖 |
| `@nudo:pure` | （无参数） | 标记纯函数 —— 求值器按实参记忆化调用结果 |
| `@nudo:skip` | `[=> returnsExpr]` / `[(returnsExpr)]` | 跳过该声明的函数体分析；声明的类型（或 `any`）成为返回，义务保留 |
| `@nudo:opaque` | `[=> typeExpr]` / `[(typeExpr)]`（语句上方的行注释） | 用声明值替换语句（裸写 = `unknown`）；原始语句不转译也不求值 |
| `@nudo:sample` | `N` | 保留的无效果指令（已解析，未消费） |
| `@nudo:contract` | `param constraint` / `return constraint` | 源码内契约（主路径是 `*.nudo.js` 侧车自动绑定） |
| `@nudo:assume` | `<name> <= <name>`（或 `>=`） | 声明跨变量用户引理（形参或函数体顶层局部量；公理，不被验证）——依赖它的证明带 `nudo:assume-relied` 审计标注 |
| `@nudo:invariant` | `<name><path> <rel> <number>`（如 `dp[*][*] >= 0`） | 声明循环携带界（形参或函数体顶层局部量沿路径下钻；公理，不被验证）——依赖它的证明带 `nudo:invariant-relied` 审计标注 |
| `@nudo:throws` | `Error, TypeError` 或 `*` | 申报有意抛错 —— 按申报种类解除 L2 `nudo:entry-may-throw` |
| `@nudo:import` | `{ name } from "spec"`（文件级 `///`） | 为 `@nudo:contract` 引入 `*.nudo.js` 约束模板 |
| `@nudo:env` | `name1, name2`（文件级 `///`） | 声明运行时环境 API |
| `@nudo:mock-module` | `"module" from "path"`（文件级 `///`） | 替换导入的模块为 mock |
| `@nudo:as` | `typeValueExpr`（行注释 `//`） | 覆盖下一条语句的值类型 |
| `@nudo:replace` | `targetExpr typeValueExpr`（行注释 `//`） | 替换下一条语句中子表达式的类型 |

## 下一步

- [Abs](./abs.md) —— 指令中的类型表达式
- [Mocking](./mocking.md) —— `@nudo:mock` 与 `@nudo:mock-module`
- [契约](../guides/contract.md) —— `*.nudo.js` 侧车与 `@nudo:contract`
- [CLI 使用指南](../guides/cli.md) —— `check` / `test` / `contract` / `export` / `health`

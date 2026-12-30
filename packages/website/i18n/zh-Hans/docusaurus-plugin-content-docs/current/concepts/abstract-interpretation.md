---
description: Nudo 如何在源码中算出接近运行时的变量——抽象解释：在 Abs 上执行代码，使中间量携带值、形状与约束。
---

# 抽象解释

Nudo 的目标是**在源码中看到变量接近运行时的样子**。抽象解释是实现该目标的方法：既不像单元测试那样用具体值运行，也不像 TypeScript 那样只分析不执行，而是**在 Abs 上执行代码**（符号化的 `shape × term × pred × conf` 值）。执行本身产出每个中间量将是什么——字面量、形状或约束——IDE 与 `nudo check` 呈现的正是这些。

## 三种方法对比

| 方法 | 输入 | 变量呈现什么 | 完备性 |
|----------|-------|--------|--------------|
| 单元测试 | 具体值（`1`、`"hello"`） | 单一具体结果 | 仅覆盖测试用例 |
| Nudo | Abs（`number()`、`string()`、字面量） | 接近运行时的值 / 形状 / 约束 | 抽象集合中的所有值 |
| TypeScript | AST（不执行） | 声明类型名 | 所有语法路径 |

当 Nudo 执行 `transform(string())` 时，引擎会将 `string()` 在函数体中传播。在 `typeof x === "string"` 处，引擎知道该分支会被执行。在 `x.toUpperCase()` 处，引擎知道结果是 `string()`。变量得到的不只是类型名，而是**可计算的 Abs**——inlay 与签名显示的正是它。

---

## 求值引擎架构

```text
┌─────────────────────────────────────────────────────┐
│                   Nudo Engine                        │
│                                                     │
│  ┌───────────┐   ┌────────────┐   ┌──────────────┐ │
│  │  Parser   │──▶│ Directive  │──▶│  Evaluator   │ │
│  │ (Babel)   │   │ Extractor  │   │ (evaluator/Abs) │ │
│  └───────────┘   └────────────┘   └──────┬───────┘ │
│                                          │         │
│                  ┌───────────────────────┐│         │
│                  │  algebra surface /   ││         │
│                  │  arithmetic / route  │◀         │
│                  └───────────────────────┘          │
│                                                     │
│  ┌──────────────┐  ┌─────────────┐  ┌───────────┐  │
│  │ Environment  │  │   Branch    │  │   Type    │  │
│  │   (Scope)    │  │  Executor   │  │  Emitter  │  │
│  └──────────────┘  └─────────────┘  └───────────┘  │
└─────────────────────────────────────────────────────┘
```

| 组件 | 职责 |
|-----------|----------------|
| **Parser** | 将 JS/TS 源码解析为 AST（委托给 Babel） |
| **Directive Extractor** | 从注释中提取 `@nudo:*` 指令 |
| **Evaluator** | evaluator 转译+执行（单引擎）：用 Abs 求值每个节点 |
| **surface / arithmetic / objects** | 在 Abs 上定义算术、比较、一元、spread 与分支合并 join 的运算符语义 |
| **Environment** | 管理变量作用域和绑定（name → Abs） |
| **Branch Executor** | 处理条件分支：分叉、窄化、求值、合并 |
| **Type Emitter** | 序列化最终 Abs 结果（可选导出为 TypeScript 类型） |

---

## 求值规则

求值器用 **Abs** 值执行函数体。源码经 evaluator 转译后直接用 Abs 操作数运行（单引擎）。每种 AST 节点类型都有对应的 lowering/求值规则。

### 字面量

```text
eval(NumericLiteral { value: 42 })   →  numLit(42)
eval(StringLiteral { value: "hi" })  →  strLit("hi")
eval(BooleanLiteral { value: true }) →  boolLit(true)
eval(NullLiteral)                    →  null Abs
```

### 变量

```text
eval(Identifier { name: "x" })  →  env.vars.get("x")
```

### 二元表达式

```text
eval(BinaryExpression { left, op, right })  →  tryAbsBinary(op, eval(left), eval(right))
```

### 赋值

```text
eval(AssignmentExpression { left: "x", right: expr })
  →  env = withVar(env, "x", eval(expr))
```

### 条件语句（if-else）

这是引擎与普通解释器根本不同的地方。测试不可判定时它分叉执行——但注意：它**不窄化抽象值**。两个分支以**相同**绑定运行：

```text
eval(IfStatement { test, consequent, alternate }) →
  condition = eval(test)

  // Case 1: condition 确定真/假
  if isDefinitelyTrue(condition)   → eval(consequent)
  if isDefinitelyFalse(condition)  → eval(alternate)

  // Case 2: condition 抽象 → 同一 env 运行两个分支
  resultTrue  = eval(consequent, env)
  resultFalse = eval(alternate, env)
  return joinAbs(resultTrue, resultFalse)
```

`isDefinitelyTrue/False` 正是逐调用点窄化的机制：具体实参常使测试折叠为字面量，于是该调用只跑一个分支。抽象实参无法折叠测试——两个分支都跑，结果 join。

### 函数声明

```text
eval(FunctionDeclaration { id: "foo", params, body })
  →  env.fns.set("foo", absFunction(params, { body, closure: env }))
```

### 函数调用

```text
eval(CallExpression { callee: "foo", args })
  →  fn = env.fns.get("foo")
     argValues = args.map(eval)
     fnEnv = fn.closure.extend(zip(fn.params, argValues))
     eval(fn.body, fnEnv)
```

---

## 窄化规则

窄化是**逐调用点**发生的：条件对**该调用的具体实参***确定*为真/假时，对应分支才运行。每条 `call@L…` case 用该调用的精确实参求值，匹配的分支运行，另一个被消除。**抽象**实参（`number()`、`union(...)`）无法判定条件——两个分支以相同值运行，结果 join。不存在抽象类型的交集/减法。

| 模式 | 具体调用（逐调用点） | 抽象 / 符号实参 |
|---------|-------------------------------|------------------------------|
| `typeof x === "string"` | string 调用走该分支；`x.length` 折叠 | 分支 join |
| `x === null` / `x === <literal>` | 匹配的调用分叉；另一个落空 | 分支 join |
| `Array.isArray(x)` | array 调用分叉；`x.length` / `x[0]` 可解 | 分支 join |
| 真值（`x`） | 字面量实参分叉 | 分支 join |
| 判别对象（`x.kind === "a"`） | 匹配 shape 的分支为该调用运行 | 成员**不**被过滤；分支 join |
| `switch(x) { case v: … }` | 具体判别值选中对应子句 | 分支 join |
| `in` / `?.` / `??` | 部分支持：见下表 | 部分 |

其他守卫（`instanceof`、自定义谓词）只有在测试对调用实参折叠为确定布尔时才分叉——它们不在上述已验证集合内。带真实 `nudo test` 输出的已验证逐模式走查：[控制流收窄](./control-flow-narrowing.md)。

---

## 高级行为

### 循环（精确前缀 + 不动点宽化）

当循环边界是具体值时，引擎精确展开循环。当边界抽象时，分析器先运行有界精确前缀（最多 `DEFAULT_MAX_LOOP_ITERS = 8` 轮），再对循环携带绑定计算 head-widening 后不动点摘要（`LoopSummary`），合并出口状态并宽化增长槽位（数值累加器宽化为 `number`，增长容器宽化为数组）。迭代上限仍是摘要无法收敛时的终止守卫；退出确定具体的循环走具体快速路径。有界精确前缀不冒充完整枚举：若预算耗尽时循环条件仍抽象，摘要会转入宽化，而不是继续报告过时的 `#exact` 结果。

### 闭包与高阶函数

函数是一等 Abs 值（`fn` shape）。当函数作为参数传入时，引擎经其 Abs 表示（参数、函数体、闭包环境）求值调用：

```javascript
map(number[], (x) => x + 1)
// 引擎求值：fn(number) → number + lit(1) → number
// 结果：number[]
```

### 递归（调用预算）

递归由调用预算（`MAX_CALL_DEPTH = 64`）约束，而非精化到不动点：

1. 递归调用以当前实参求值。
2. 当签名重新进入超过预算时，该调用被截断。
3. 截断的结果拓宽为 `unknown`，报 `nudo:recursion-truncated`（`nudo check` 中的 warning）。

预算内的具体基例仍求值为字面量；符号自递归拓宽为 `unknown` 而非发散。

### Async / Promise

Promise 建模为效果形状（`eff`）：
- `await expr` 将 `promise<V>` 解包为 `V`
- `async function` 将返回值包装在 `promise<...>` 中

### 异常与 throws 追踪

Nudo 将异常视为函数类型的一等属性。每个函数的推断类型都同时包含 `returns` 和 `throws`：

```javascript verify
function divide(a, b) {
  if (b === 0) throw new Error("Division by zero");
  return a / b;
}
// divide(number, number):
//   returns: number
//   throws: instance(Error)
```

`try-catch` 吸收抛出的类型。catch 参数接收 try 块中所有抛出类型的联合。若函数从不抛出，则 `throws` 为 `never`。

### 可变性（引用语义、写时复制）

对象 Abs 值使用**引用语义**——赋值复制引用而非值。多个变量可以指向同一对象 Abs 值。

进入条件分支时，引擎会对被修改对象进行深拷贝，使每个分支拥有自己的副本。合并时，重叠属性变为联合类型。若无分支，则就地应用变更，无额外开销。

## 下一步

- [Abs](./abs.md) —— 本引擎所计算的类型系统
- [控制流收窄](./control-flow-narrowing.md) —— 逐调用点的分支消除
- [语言语义](./semantics.md) —— 何处精确、何处尚未建模
- [心智模型](../getting-started/mental-model.md) —— 产品面

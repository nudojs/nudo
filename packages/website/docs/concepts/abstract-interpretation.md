---
description: "How Nudo computes runtime-adjacent variables in the source — abstract interpretation: executing code on Abs so intermediates carry values, shapes, and constraints."
---

# Abstract Interpretation

Nudo’s goal is to let developers **see variables close to runtime inside the source**. Abstract interpretation is how that is computed: instead of running code with concrete values (like a test) or analyzing code without running it (like TypeScript), Nudo **executes code on Abs** (symbolic `shape × term × pred × conf` values). Execution itself produces what each intermediate will be — a literal, a shape, a constraint — which is what the IDE and `nudo check` display.

## Three Approaches Compared

| Approach | Input | What a variable shows | Completeness |
|----------|-------|----------------------|--------------|
| Unit tests | Concrete values (`1`, `"hello"`) | One concrete result | Only test cases |
| Nudo | Abs (`number()`, `string()`, literals) | Runtime-adjacent value / shape / constraint | All values in the abstract set |
| TypeScript | AST (no execution) | Declared type name | All syntactic paths |

When Nudo executes `transform(string())`, the engine propagates `string()` through the function body. At `typeof x === "string"`, the engine knows that branch is taken. At `x.toUpperCase()`, the engine knows the result is `string()`. The variable does not merely get a type name — it carries a **computable Abs**, which is what surfaces as an inlay or signature.

---

## Evaluation Engine Architecture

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

| Component | Responsibility |
|-----------|----------------|
| **Parser** | Parse JS/TS source into AST (delegates to Babel) |
| **Directive Extractor** | Extract `@nudo:*` directives from comments |
| **Evaluator** | evaluator transpile+exec (single engine): evaluate each node with Abs |
| **surface / arithmetic / objects** | Operator semantics on Abs for arithmetic, comparison, unary, spread, and branch-merge join |
| **Environment** | Manage variable scopes and bindings (name → Abs) |
| **Branch Executor** | Handle conditional branches: fork, narrow, evaluate, merge |
| **Type Emitter** | Serialize final Abs results (optionally to TypeScript types) |

---

## Evaluation Rules

The evaluator executes the function body with **Abs** values. Source is transpiled and run with Abs operands (single evaluator engine). For each AST node type there is a corresponding lowering/evaluation rule.

### Literals

```text
eval(NumericLiteral { value: 42 })   →  numLit(42)
eval(StringLiteral { value: "hi" })  →  strLit("hi")
eval(BooleanLiteral { value: true }) →  boolLit(true)
eval(NullLiteral)                    →  null Abs
```

### Variables

```text
eval(Identifier { name: "x" })  →  env.vars.get("x")
```

### Binary Expressions

```text
eval(BinaryExpression { left, op, right })  →  tryAbsBinary(op, eval(left), eval(right))
```

### Assignment

```text
eval(AssignmentExpression { left: "x", right: expr })
  →  env = withVar(env, "x", eval(expr))
```

### Conditional (if-else)

This is where the engine differs fundamentally from a normal interpreter. Instead of always choosing one branch, it forks when the test is not decidable — but note: it does **not** narrow abstract values. Both arms run with the **same** bindings:

```text
eval(IfStatement { test, consequent, alternate }) →
  condition = eval(test)

  // Case 1: condition is definitely true/false
  if isDefinitelyTrue(condition)   → eval(consequent)
  if isDefinitelyFalse(condition)  → eval(alternate)

  // Case 2: condition is abstract → run both branches with the same env
  resultTrue  = eval(consequent, env)
  resultFalse = eval(alternate, env)
  return joinAbs(resultTrue, resultFalse)
```

`isDefinitelyTrue/False` is what makes per-call-site narrowing possible: a concrete argument often makes the test fold to a literal, so only one branch runs for that call. An abstract argument cannot fold the test — both branches run and their results join.

### Function Declaration

```text
eval(FunctionDeclaration { id: "foo", params, body })
  →  env.fns.set("foo", absFunction(params, { body, closure: env }))
```

### Function Call

```text
eval(CallExpression { callee: "foo", args })
  →  fn = env.fns.get("foo")
     argValues = args.map(eval)
     fnEnv = fn.closure.extend(zip(fn.params, argValues))
     eval(fn.body, fnEnv)
```

---

## Narrowing Rules

Narrowing happens **per call site**: a branch runs when the condition is *definitely* true or false for the **concrete argument of that call**. Each `call@L…` case is evaluated with that call's exact argument, so the matching branch runs and the other is eliminated. With **abstract** arguments (`number()`, `union(...)`) the condition cannot be decided — both branches run with the same value and their results join. There is no intersection/subtraction of abstract types.

| Pattern | Concrete call (per call site) | Abstract / symbolic argument |
|---------|-------------------------------|------------------------------|
| `typeof x === "string"` | string call takes the branch; `x.length` folds | branches join |
| `x === null` / `x === <literal>` | matching call forks; the other falls through | branches join |
| `Array.isArray(x)` | array call forks; `x.length` / `x[0]` resolve | branches join |
| truthiness (`x`) | literal arguments fork | branches join |
| discriminated object (`x.kind === "a"`) | the matching shape's branch runs for that call | members are **not** filtered; branches join |
| `switch(x) { case v: … }` | a concrete discriminant picks its clause | branches join |
| `in` / `?.` / `??` | partial: see the table below | partial |

Other guards (`instanceof`, custom predicates) fork only when the test folds to a definite boolean for the call's argument — they are not in the verified set above. The verified per-pattern walkthrough with real `nudo test` output: [Control Flow Narrowing](./control-flow-narrowing.md).

---

## Advanced Behaviors

### Loops (Exact Prefix + Fixpoint Widening)

When the loop bound is concrete, the engine unrolls the loop exactly. When the bound is abstract, the analyzer runs a bounded exact prefix (up to `DEFAULT_MAX_LOOP_ITERS = 8`) and then computes a head-widened post-fixpoint over the loop-carried bindings (`LoopSummary`), joining exit states and widening growing slots (a numeric accumulator widens to `number`, growing containers to arrays). The iteration cap remains a termination guard when the summary cannot converge; loops whose exits are definitely concrete use the concrete fast path. A bounded exact prefix is not treated as exhaustive: if the loop condition is still abstract at the budget, the summary promotes to widening instead of emitting a stale `#exact` result.

### Closures and Higher-Order Functions

Functions are first-class Abs values (`fn` shape). When a function is passed as an argument, the engine evaluates calls through its Abs representation (parameters, body, closure environment):

```javascript
map(number[], (x) => x + 1)
// Engine evaluates: fn(number) → number + lit(1) → number
// Result: number[]
```

### Recursion (Call Budget)

Recursion is bounded by a call budget (`MAX_CALL_DEPTH = 64`), not refined to a fixed point:

1. A recursive call is evaluated with the current arguments.
2. When a signature is re-entered past the budget, the call is truncated.
3. The truncated result is widened to `unknown`, reported as `nudo:recursion-truncated` (a warning in `nudo check`).

Concrete base cases inside the budget still evaluate to literals; symbolic self-recursion widens to `unknown` rather than diverging.

### Async / Promise

Promises are modeled as an effect shape (`eff`):
- `await expr` unwraps `promise<V>` to `V`
- `async function` wraps the return value in `promise<...>`

### Exception and throws Tracking

Nudo treats exceptions as a first-class property of function types. Every function's inferred type includes both `returns` and `throws`:

```javascript verify
function divide(a, b) {
  if (b === 0) throw new Error("Division by zero");
  return a / b;
}
// divide(number, number):
//   returns: number
//   throws: instance(Error)
```

`try-catch` absorbs thrown types. The catch parameter receives the union of all thrown types from the try block. If the function never throws, `throws` is `never`.

### Mutability (Reference Semantics, Copy-on-Write)

Object Abs values use **reference semantics** — assignment copies references, not values. Multiple variables can point to the same object Abs value.

When entering conditional branches, the engine deep-copies modified objects so each branch has its own copy. On merge, overlapping properties become unions. Without branching, mutations are applied in-place with no overhead.

## Next

- [Abs](./abs.md) — the type system this engine computes over
- [Control Flow Narrowing](./control-flow-narrowing.md) — per-call-site branch elimination
- [Language semantics](./semantics.md) — what is modeled precisely vs not yet
- [Mental model](../getting-started/mental-model.md)

---
slug: /reference/diagnostics
toc_max_heading_level: 2
description: 稳定的 Nudo 诊断码 —— 含义、最小复现、Abs 视图与修复。
---

# 诊断术语表

`nudo check` / 分析打印的稳定诊断码。产品原生消息使用 **`actual ⊭ expected`**（Nudo Abs 蕴含），不是 TypeScript 诊断的伪装。

机器可读面：`nudo check --json`。Agent：见 [Agents](./agents.md) 与已发布的 [agents.md](https://nudojs.github.io/nudo/agents.md)。

## 契约门禁（L1）

### `nudo:constraint-violated` {#nudo-constraint-violated}

| | |
|--|--|
| **含义** | 调用/返回不满足显式契约 Pred |
| **层** | L1 error |
| **来源** | `*.nudo.js` / `@nudo:contract` |

```javascript
// needsPositive with @nudo:contract x positive
needsPositive(-1);
// actual:   -1  #exact
// expected: x > 0
```

**修复：** 收紧调用点，或在义务本身写错时修正契约。**故意越界输入**不是产品默认 —— 改契约，不要静默「忽略」L1。

Context: [L1 —— 显式契约](../guides/check.md#l1--显式契约) · [用 check 门禁](../guides/contract.md#用-check-门禁)

### `nudo:assign-mismatch` {#nudo-assign-mismatch}

赋值 / 绑定 shape 不满足先前契约 shape（`leqAbs` 结构失败）。修值或修声明槽。

Context: [L1 —— 显式契约](../guides/check.md#l1--显式契约) · [契约](../guides/contract.md)

### `nudo:arg-structure` {#nudo-arg-structure}

HOF 实参不是可调用 `fn`，或元数与**显式** relation 契约不匹配。（body 提升建议是 warning，不是此错误。）

Context: [nudo check](../guides/check.md#what-it-checks) · [契约](../guides/contract.md)

### 调用点验证精度

以下码来自调用点 / 契约验证（`checkCall` / `checkArg`）：调用被对照泛化参数面检查时，检查器不只报违例，也会报**验证降级**——诚实的「无法证明」，而不是静默放行。

### `nudo:constraint-unproven` {#nudo-constraint-unproven}

```text
cannot prove the argument satisfies x > 0
```

实参 pred 无法可证蕴含契约 pred，且不是引擎可判定的字面量。**Warning** —— 验证悬而未决，不是失败。修复：补调用点 / `@nudo:case`，或用 `--assume` 声明前置条件。

Context: [nudo check](../guides/check.md#what-it-checks) · [Pred 蕴含（有界）](../concepts/limits.md#pred-蕴含有界)

### `nudo:arg-opaque` {#nudo-arg-opaque}

```text
argument type is unknown; cannot verify constraint x > 0
```

实参 Abs 是 `unknown`（无 term）——约束根本无法检查。**Warning** —— 补调用点或 `@nudo:case`，或用 `--assume` 提供前置条件。若 `unknown` 是引擎债，先建模该值的来源（env / mock）。

Context: [`any` 与 `unknown`](../concepts/limits.md#any-与-unknown) · [nudo check](../guides/check.md#what-it-checks)

### `nudo:arg-count` {#nudo-arg-count}

```text
scale expects 2 argument(s), got 1
```

调用元数与泛化参数面不匹配。**Error。**

Context: [nudo check](../guides/check.md#what-it-checks) · [使用处（`--from`）](../guides/test.md#使用处--from)

### `nudo:fn-not-found` {#nudo-fn-not-found}

```text
function nope not found
```

调用引用了分析器在作用域内无法解析的函数。**Error** —— 检查函数名 / 导出，或用 env / `@nudo:mock-module` 补上缺失模块。

Context: [@nudo:mock-module](../concepts/directives.md#nudomock-module--module-level-mock) · [依赖类型](../guides/env-harvest.md)

### `nudo:partial-result` {#nudo-partial-result}

```text
f(...) result confidence partial
```

结果 Abs 携带 `#partial` 置信。**Info** —— 仅观察。建议：补调用点或约束以提升精度。

Context: [nudo check](../guides/check.md#what-it-checks) · [使用处（`--from`）](../guides/test.md#使用处--from)

### `nudo:case-inconsistency` {#nudo-case-inconsistency}

已声明的 `@nudo:case` 见证与显式 refine 冲突。调试见证与契约不一致 —— 修见证或修契约。

Context: [@nudo:case](../concepts/directives.md#nudocase--debug-witnesses) · [声明断言](../guides/test.md#声明断言)

### `nudo:contract-param-mismatch` {#nudo-contract-param-mismatch}

手写契约参数名不在形式参数面上。合法名：普通参数名、解构绑定名（rename 时用源属性键）、嵌套解构的点路径键（`({ card: { grade } })` 用 `'card.grade'`）——见[侧车自动绑定](../concepts/directives.md#主路径侧车自动绑定)。

Context: [契约优先](../guides/contract.md#契约优先契约层风格) · [契约诊断](../guides/check.md#契约诊断)

### `nudo:contract-conflict` {#nudo-contract-conflict}

手写契约合取不可满足。简化侧车 / refine。

Context: [契约优先](../guides/contract.md#契约优先契约层风格) · [契约诊断](../guides/check.md#契约诊断)

### `nudo:contract-missing` {#nudo-contract-missing}

包契约健康检查未在 `package.json` 找到 `nudo.contracts` 或 `exports.nudo` 声明。**Info**（不挡门禁）——回退 legacy `.d.ts` harvest / 观测；发布 `*.nudo.js` 声明即可显式化契约。

Context: [契约优先](../guides/contract.md#契约优先契约层风格) · [契约诊断](../guides/check.md#契约诊断)

### `nudo:contract-deprecated` {#nudo-contract-deprecated}

契约导出声明了 `.deprecated(reason?)`，或 escape marker 声明了 `deprecated`。

- `nudo check` 调用点 **Warning**（不挡门禁）：每次解析到已弃用契约的调用——本地侧车、跨文件侧车/调用或包契约，含 `.call` / `.apply`——都发 `nudo:contract-deprecated`，带导出名、可选原因、行列号与替换建议；声明处与非弃用导出不告警。
- `nudo contract --health` 对已加载包契约报 **Info**（`deprecations[]`）。

该标记还会在 `.d.ts` 投影发 `@deprecated` JSDoc，并参与包 API hash/diff。

Context: [契约优先](../guides/contract.md#契约优先契约层风格) · [契约诊断](../guides/check.md#契约诊断)

### `nudo:contract-version-mismatch` {#nudo-contract-version-mismatch}

`package.json#nudo.contractApiHashes[subpath]` 声明的 API hash 与加载到的包契约不一致（`sha256:<hex>`）。**Error**（fail-closed，不回退观测）。修复：用 `nudo contract --api-hash` 重算并更新契约或 manifest hash，再跑 `nudo contract --health`。

Context: [契约优先](../guides/contract.md#契约优先契约层风格) · [契约诊断](../guides/check.md#契约诊断)

### `nudo:contract-signature` {#nudo-contract-signature}

包契约 Ed25519 签名校验失败：消费者 `packageContractTrust.keys` 要求签名时缺少 `nudo.contractSignatures[subpath]` 声明、key id 未被信任、签名载荷/静态闭包被篡改，或 `nudo contract --sign` 无法签署声明的文件。**Error**（fail-closed，发生在任何可信 JS 执行之前）。修复：用 `nudo contract --sign <file> --key-id <id> --key <private.pem>` 签名契约，发布声明与匹配的 `nudo.contractApiHashes`，并在消费者 trust 配置中固定公钥；或对已审阅的未签名包移除 key pin。

Context: [契约优先](../guides/contract.md#契约优先契约层风格) · [契约诊断](../guides/check.md#契约诊断)

### `nudo:contract-analysis-failed` {#nudo-contract-analysis-failed}

契约命令无法分析某个目标时，其 JSON `files[]` 条目以该码报告错误，而不是静默成功。**Error** —— 修复目标或侧车后重跑 `nudo contract`。

Context: [契约覆盖率](../guides/contract.md) · [契约 lint/format](../guides/contract.md)

### `nudo:contract-json-payload-invalid` {#nudo-contract-json-payload-invalid}

`nudo contract --json` 下某个目标的分支层输出不是 JSON 文档，机器面拿不到它的合法载荷。**Error** —— 聚合信封在 `pathErrors[]` 里报告（stdout 绝不为空）并退出 `1`。修复：去掉 `--json` 重跑以查看该目标的分支层报错，修好后再带 `--json` 重跑。

Context: [契约优先](../guides/contract.md#契约优先契约层风格) · [CLI 参考](../api/cli-reference.md#nudo-contract)

### `nudo:contract-load` {#nudo-contract-load}

侧车文件加载失败（解析 / import / 解析路径错误）。**Error。** 修侧车；若契约已废弃则删除绑定。

Context: [侧车自动绑定](../concepts/directives.md#主路径侧车自动绑定) · [契约诊断](../guides/check.md#契约诊断)

### `nudo:contract-lint` {#nudo-contract-lint}

`nudo contract --lint` 报告的生成段元数据漂移：旧版/非规范 `// @generated by nudo` 段头、非规范 `// source:` / `// evidence:` / `// derived-from:` 行，或缺失/重复元数据。`--lint` 下 **Error**（退出 `1`）；其它命令不挡门禁。规范元数据用 `nudo contract --format` 修复；缺失/陈旧元数据用 `nudo contract --emit`。

Context: [契约 lint/format](../guides/contract.md) · [固化生成段](../guides/contract.md)

### `nudo:contract-name-clash` {#nudo-contract-name-clash}

侧车导出名与源码导出冲突，或 emit 会覆盖手写绑定。手写始终优先。

Context: [固化生成段](../guides/contract.md#固化生成段) · [契约诊断](../guides/check.md#契约诊断)

### `nudo:contract-cycle` {#nudo-contract-cycle}

侧车 `@nudo:import` 链成环。**Error。** 修复：打破侧车 import 环。

Context: [@nudo:import](../concepts/directives.md#nudoimport--constraint-templates) · [契约诊断](../guides/check.md#契约诊断)

### `nudo:contract-domain-exceeds` {#nudo-contract-domain-exceeds}

经 `nudo check --from` 注入的跨文件调用点证据不在手写契约域内（`⊄`）。**Error。** 修复：放宽契约，或修正使用处。

Context: [契约诊断](../guides/check.md#契约诊断) · [使用处（`--from`）](../guides/test.md#使用处--from)

### `nudo:contract-drift` {#nudo-contract-drift}

固化的 `@generated` 侧车段 ≠ 今日重算的调用点域或返回。**Warning** —— 不挡 exit。

Context: [固化生成段](../guides/contract.md#固化生成段) · [契约诊断](../guides/check.md#契约诊断)

### `nudo:contract-public-uncontracted` {#nudo-contract-public-uncontracted}

包公共导出（从 `package.json#nudo.contracts` / `exports.nudo` 声明的子路径可达）没有显式契约（侧车 `*.nudo.js` 或 `@nudo:contract`）。**Error** —— 包公共边界禁止用内部调用点归集定义它的类型面；该导出不会合成或展示 `call@` 见证与调用点子句。修复：为导出补充侧车绑定或 `@nudo:contract`，不要把包内调用点当作公共契约。

Context: [契约诊断](../guides/check.md#契约诊断) · [包契约协议](https://github.com/nudojs/nudo/blob/main/docs/design/package-contract-protocol.md)

### `nudo:contract-entry-only` {#nudo-contract-entry-only}

导出函数**无契约根**（无手写/生成侧车或 `@nudo:contract`）且**无调用点域**（仅合成 `entry@`、参数为 `any`）。**Info** —— 覆盖/契约缺口，不是门禁失败。修复：补契约（`*.nudo.js` / `@nudo:contract`），或从使用现场触达该导出（`nudo check --from`）。

Context: [观察层 → 草稿](../guides/contract.md#观察层--草稿逻辑优先) · [契约诊断](../guides/check.md#契约诊断)

### `nudo:contract-setter-only` {#nudo-contract-setter-only}

```text
[WARNING] sidecar './acct.nudo.js' constrains 'Acct.limit', a setter-only accessor — setters are not entries (a getter is), so this contract is not enforced  (nudo:contract-setter-only)
```

侧车（`*.nudo.js`）给一个**只有 setter** 的类访问器写了契约——扁平键 `Class_member` 或类名袋 `Class = { member: fn(…) }`。类访问器通过 **getter** 进入函数普查（`Class.member`：零形参，返回位 = getter 体），所以签名面、`Case:` 行和契约都绑在 getter 上；setter 与 getter 共用属性名、不是入口 ⇒ 这条契约绑不到任何入口，永远不会被检查。**Warning** —— 不挡 exit。修复：改为约束 getter 的返回值（补一个 `get member()`、键留在它上面），或删掉这个键。

Context: [契约诊断](../guides/check.md#契约诊断)

### `nudo:dual-entry` {#nudo-dual-entry}

```text
dual-entry package "lib": browser (./browser.js) and node (./node.js) call-site
records do not cross files — analysis observes only the browser entry variant
```

该包发布 **browser/node 双入口**（package.json `exports` 条件或 `browser` 字段指向与 `main`/`node` 不同的文件），且本次分析跑在其中一个变体上。调用点记录按文件归因：另一入口上的证据**不会**注入到这里。**Info** —— 观察信号，不是门禁失败。单入口包、以及不是入口目标的共享 helper 上**绝不**触发。

**修复：** 分析你实际发布的入口，另一变体 mock 或跳过；不要期望 `--from` 记录跨两个面合并。browser 入口文件可加 `/// @nudo:env web`；node 入口文件可加 `/// @nudo:env node`（或在适合整包时设置项目级 `package.json#nudo.env`）。`package.json` 声明 `browser` 字段或 `exports` 含 `browser` 条件且项目未配置 env 时，`nudo init` 会打印该只读配方。这仍是天花板 —— 见[边界与非目标](../concepts/limits.md)。

Context: [调用点发现上限](../concepts/limits.md#调用点发现上限)

### `nudo:contract-emit-denied` {#nudo-contract-emit-denied}

```text
emit target 'path/lib.js' is outside package.json#nudo.contract.emit allowlist (patterns match the source file path, not the sidecar path 'path/lib.nudo.js')
```

`contract --emit` 拒绝写配置允许列表之外的侧车。**Warning** —— 该次写入被跳过。允许列表的匹配口径是**源文件路径**，不是侧车路径（消息里两条路径都会给出）。修复：移动目标路径，或扩展 `package.json#nudo.contract.emit`。

Context: [固化生成段](../guides/contract.md#固化生成段)

### `nudo:contract-multi-declarator` {#nudo-contract-multi-declarator}

```text
generated section 'a, b' is a hand-merged multi-declarator form; kept verbatim
```

`@generated` 段被手工合并成一个多声明导出。**Warning** —— 原样保留（手写优先）；拆成每节一个导出即可重新 emit。

Context: [固化生成段](../guides/contract.md#固化生成段)

### `nudo:contract-not-projectable` {#nudo-contract-not-projectable}

```text
assembled sidecar failed round-trip (path); refusing to write
```

组装的侧车源码无法重新解析回推导出的契约。**Error** —— 不写任何文件。作为引擎债上报（round-trip 必须成功），调整源码直到 `contract --emit --dry-run` 干净。

Context: [固化生成段](../guides/contract.md#固化生成段)

## 运行时边界（L2）

### `nudo:entry-may-throw` {#nudo-entry-may-throw}

| | |
|--|--|
| **含义** | 入口/导出函数有未消化 may-throw |
| **层** | L2 error（默认） |
| **展示** | 签名行上的 `throws TypeError` |

```javascript verify
export function getName(user) {
  return user.name; // any receiver → may throw
}
```

**修复选项：** 把参数 refine 成 shape；对路径 `try/catch`；或（迁移期）`--ignore-throws TypeError` / `package.json#nudo.check.ignoreThrows` / `--entry-throws warning`。**L2 不门禁内部 helper。**

Context: [L2 —— 入口 throws](../guides/check.md#l2--entry-throws) · [@nudo:throws](../concepts/directives.md#nudothrows--declare-intentional-throws)

### `nudo:unnamed-entry` {#nudo-unnamed-entry}

| | |
|--|--|
| **含义** | 以 nudo 无法静态命名的键导出的函数**不是入口**：拿不到签名，也没有 L2 may-throw 检查 |
| **层** | info —— 说明有一个可调用成员对 `nudo check` 不可见，不是说它错了 |
| **展示** | `default: function member under a dynamic key ([k]) is not an entry — no signature and no L2 may-throw check` |

```text
const k = cond ? "a" : "b"; // 是一个值，不是字面量
module.exports = { [k]: function (n) { return n + 1; } };
// ^ 1 条 info：nudo:unnamed-entry —— `nudo check` 对这个文件报 0 fn
```

可命名的键：字符串 / 数字字面量、无表达式的模板字面量、绑定到这类字面量的标识符（`const k = "a"`）。其余计算键——三元、函数调用、运行时才算出的值——都是动态的。在这条诊断之前，这种文件报 `OK · 0 fn`，没有任何信号指向缺失的入口。每个成员一条 info；`fn` 是所属者（导出槽、导出对象或 `exports`）。

**修复选项：** 用字面量键，或绑定到字符串字面量的 `const`，或者以静态名直接导出该函数。

Context: [nudo check](../guides/check.md#what-it-checks)

### `nudo:module-throw` {#nudo-module-throw}

| | |
|--|--|
| **含义** | 模块顶层代码**必然抛** ⇒ 模块永远无法被导入 |
| **层** | L2 error（默认） |
| **展示** | `module initializer always throws TypeError — the module cannot be imported …` |

```text
throw new TypeError("boom");
export function f() { return 1; }   // 模块永远不可导入：装载即抛
```

求值面把该模块判为**未分析**：导出全丢 ⇒ 签名退化成 `unknown`、L2 入口证据
不存在。此码出现之前，这个状态与「分析过了、什么都没发现」完全不可区分
（`OK`、exit 0）——引擎**根本没分析**的模块拿到绿灯。

判据只认**句法证据**：顶层语句序列**无条件**执行的 `throw`（只穿过裸块）。
条件抛（`if (typeof window === "undefined") throw …`）、被 `try/catch` 吸收的
抛、以及**引擎**从自身宿主 API 近似推出的抛（例如缺失依赖被建模成闭合对象）
都**不**报——真实包（`typescript`、`react-dom`、`vitest`）原生加载正常而引擎
失败，引擎的「必抛」不是关于程序的证据。

**修复 / 抑制：** 若模块本应可导入，就把 throw 改成有条件的；若装载即抛是
有意行为，用 `--ignore-throws <Kind>`（文案里的类型名）或 `--entry-throws off`
/ `package.json#nudo.check.entryThrows`。每个模块**一条**诊断，不按入口重复。

Context: [L2 —— 入口 throws](../guides/check.md#l2--entry-throws)

### `nudo:module-eval-aborted` {#nudo-module-eval-aborted}

| | |
|--|--|
| **含义** | 引擎求值模块顶层代码时**被抛出中止** ⇒ 全部导出退化成 `unknown` |
| **层** | warning —— 解释 `unknown` 的成因；不挡门禁 |
| **展示** | `top-level evaluation aborted — <file> throws TypeError while the engine ran its top-level code; exports could not be evaluated, so signatures fall back to unknown` |

```text
import { suite } from "runner";
suite("math");                    // ← 顶层调用：求值在这里中止
export function add(a, b) { … }   // 签名报成 unknown —— 没被分析
```

`nudo:module-throw` 只报它能用**句法**证明的抛（顶层无条件 `throw` 语句）。
本码点名同一状态的其余形态：引擎跑模块顶层代码时撞上抛出——顶层语句里的
确定抛（`const v = undefined.a`），或顶层代码调用的函数内部抛出（依赖的生命
周期状态引擎没建模：测试运行器在**自己的模块体之后**才赋值 runner）。两种
情况导出都丢；此码出现之前，这个文件只显示 `unknown` 签名，不给任何原因。

**为什么是 warning：** 引擎分不清「程序真的在加载期抛」与「引擎对运行时的
近似造成的抛」，所以只陈述事实、不打红门禁。句法证明的抛仍是
`nudo:module-throw`（error）；用户代码逃逸的原生异常仍按装载失败上报（error）。

**修复：** 若顶层代码在加载期真的会抛，修掉成因，或把工作挪到导出函数后面。
若它只在引擎下抛（运行时引擎建模不了），给分析 mock 掉那个依赖 ——
`@nudo:mock` / `@nudo:mock-module` —— 让顶层代码跑得下去。

Context: [L2 —— 入口 throws](../guides/check.md#l2--entry-throws) · [`nudo:module-throw`](#nudo-module-throw)

### `nudo:eval-aborted` {#nudo-eval-aborted}

| | |
|--|--|
| **含义** | 求值停在运行时预算或协作取消边界；受影响结果保守回落 `unknown` |
| **层** | 分析器面 warning；check 门禁 fail-closed（文件/入口未能判定时 error） |
| **展示** | `evaluation aborted — <file> evaluation runtime budget exceeded (...); affected results fall back to unknown` |

```text
evaluation runtime budget exceeded (steps: 4 > maxSteps=3)
```

运行时预算（`EvalRuntimeBudget` / `runTranspiled` 选项 / `NUDO_EVAL_MAX_STEPS`、`NUDO_EVAL_MAX_WRITES`、`NUDO_EVAL_MAX_ALLOCATIONS`、`NUDO_EVAL_MAX_HEAP_BYTES`、`NUDO_EVAL_MAX_WALL_MS`）与协作取消（`AbortSignal` / `withEvalCancelSignal`）在生成/运行时边界中止求值，而不是无界运行。`maxHeapBytes` 是累计分配/扩展估算，不是 live RSS。分析器报本条 warning 解释 unknown 的成因；check 门禁把未完成的求值按 fail-closed 处理，而不是静默通过。

**修复：** 抬高运行时预算、简化被分析代码/循环，或去掉取消信号后重跑。预算/取消状态按求值作用域独立（一个 store 的预算不会泄漏到另一个）。

### `nudo:top-level-call-throws` {#nudo-top-level-call-throws}

| | |
|--|--|
| **含义** | 模块初始化期**直调导入模块的函数**抛出；引擎按环境相关处理：继续装载，该调用结果折 `unknown` |
| **层** | warning —— 点名调用点；不挡门禁 |
| **展示** | `top-level call may throw — <file> describe() at L5 threw TypeError while the module was initialising (the engine cannot model that runtime); evaluation continued with an unknown result instead of failing the load` |

```text
import { describe, it } from "vitest";
describe("math", () => { … });   // ← runner 生命周期没建模：describe 内部 TypeError
export function add(a, b) { return a + b; }   // 仍然可分析
```

测试运行器 / 打包器 / 框架先把模块装载起来，**之后**再由自己的生命周期代码
赋值它们 API 读取的状态（vitest 的 `runner`）。引擎按「先装载依赖、紧接求值本
文件」跑，于是 `describe()` 看起来是**确定**抛——此码之前整个模块被判成不可
装载、全部导出降 `unknown`，且没有任何诊断解释（见
[`nudo:module-eval-aborted`](#nudo-module-eval-aborted)）。

判据按**被调者身份**：只有「模块初始化期直调注入模块表里的值」才吸收。你自己
顶层代码的确定抛、句法上无条件的 `throw` 不受影响（`nudo:module-throw`、
`nudo:module-eval-aborted` 照旧）。模块体里包住该调用的 `try` 会被尊重：建模内
抛进入 `catch`，该调用不被吸收，也不产生 `nudo:top-level-call-throws` warning。
模块体求值使用隔离的退出作用域，模块级 `try/catch` 与 throw 出口不会泄漏给
调用方；被调**函数体内**的 `try` 帧也照常生效。

**修复：** 若调用在装载期真的会抛，修掉成因；若只在引擎下抛，给分析 mock 掉
那个依赖（`@nudo:mock` / `@nudo:mock-module`），调用点就会正常求值。

Context: [L2 —— 入口 throws](../guides/check.md#l2--entry-throws) · [`nudo:module-eval-aborted`](#nudo-module-eval-aborted)

## 类型 lint（`nudo check --lint`）

### `nudo:lint-unconstrained-param` {#nudo-lint-unconstrained-param}

`nudo check --lint` 报出导出函数形参签名为 `any`（没有显式契约约束）。**Warning** —— additive lint，不改变门禁退出码。修复：在侧车 `fn({ x: number() })` 契约里声明该形参域，或用 `@nudo:contract x: number()`，或用 `nudo contract --draft` 生成草稿。

Context: [nudo check](../guides/check.md#what-it-checks) · [契约](../guides/contract.md)

### `nudo:lint-unknown-inference` {#nudo-lint-unknown-inference}

`nudo check --lint` 报出导出函数签名的形参或返回位含真 `unknown`（推导失败，不是无约束 `any`）。**Warning** —— additive lint，不改变门禁退出码。修复：补 `@nudo:case`、`@nudo:mock` 或 refine/guard，或为该槽位声明显式 `@nudo:contract` / 侧车 `fn()`。

Context: [nudo check](../guides/check.md#what-it-checks) · [`any` 与 `unknown`](../concepts/abs.md#any-vs-unknown)

## 引擎债 / 观察

### `nudo:unknown-inference` {#nudo-unknown-inference}

签名上的真 `unknown` —— 推导失败。**不是**无约束入口 `any`。修复：建模 env、补 mock，或 refine。

Context: [`any` 与 `unknown`](../concepts/limits.md#any-与-unknown) · [依赖类型](../guides/env-harvest.md)

### `nudo:annotation-unresolved` {#nudo-annotation-unresolved}

> **Route A 分析面不发出。** `nudo check` / `nudo test` / 纯 Abs 投影会剥除并忽略 TS 类型注解；`.ts` 与等价 `.js` 行为一致。该诊断码仅保留给显式 TypeScript 注解映射 API 与 `contract --from-dts` 类工具；未解析的源码注解不再产生此 warning。

旧语义：TypeScript 类型注解无法映射为 Abs 域，分析回落到 `any` / 观测推断并发出 warning。详见维护者限制文档中的 §1.4.1 TypeScript 类型注解的处理（Route A）。

### `nudo:unsupported-syntax` {#nudo-unsupported-syntax}

```text
unsupported syntax (using) — declaration degraded to unknown; sibling declarations were still analyzed
```

声明使用了转译 / 求值路径未建模的构造（`using` / `await using`、类 `accessor`、装饰器、合并 `namespace` / `enum` 等显式不支持形态），或分叉（fork）分支触发了动态被调写隔离降级（`fork-dynamic-callee` / `fork-callee-budget`）。整个模块不再连坐失败：只有该声明降级为 `$unknown()`，兄弟函数与导出照常完成分析、照常做 L2 throws 检查。**Warning** —— 精度边界，本身永不作为门禁失败；受影响入口在 L2 抛错分析中仍按 fail-closed 处理（`nudo:entry-may-throw`），兄弟入口照常完整分析。存在降级时，check 摘要会给出 `degraded` 计数。

括号内报告的分叉臂动态被调原因：

- **`fork-dynamic-callee`**（直接 `eval(...)` 对应 **`fork-dynamic-callee:eval`**）—— 分叉分支（`if` / `switch` / 短路 / 三元）内调用了不可静态追踪的被调，且至少一个被逃逸写者捕获并写入的外层可变绑定未被该分叉安全快照（对直接 `eval(...)`，作用域内存在任意可变局部或捕获绑定即触发 `fork-dynamic-callee:eval`）。仅降级所在声明或成员，而不静默跨臂泄漏写操作。词法捕获分析不覆盖通过形参或 `this` 传入的对象 / 数组容器的就地变异，也不覆盖非外层工厂函数内部的私有闭包状态。
- **`fork-callee-budget`** —— 分叉分支内的被调写集展开超出预算上限（64）。仅降级所在声明或成员，使分支隔离保持 fail-closed。

**修复：** 改写成已建模的形态（或避免在分叉分支内通过不可追踪调用修改外层绑定），或用 `@nudo:skip => T` / 语句级 `// @nudo:opaque => T` 显式跳过该声明。侧车绑定的声明可用 `export const f = { skip: true }`（可带 `returns: T`）或 `{ opaque: true }` 达到同一效果。

Context: [nudo check](../guides/check.md#what-it-checks) · [@nudo:skip](../concepts/directives.md#nudoskip--skip-evaluation) · [求值器缺口](../concepts/limits.md#求值器缺口摘要)

### `nudo:unproven-return` {#nudo-unproven-return}

Return postcondition could not be proved (any / unknown / opaque face, or a widened/bound-less arm facing a bounded obligation, or an out-of-bounds marker arm — an abstract index read like `d[m][n]` on a loop-built table joins a synthetic `undefined`; the loop-bound/length relation is lost, so neither proof nor disproof is possible). A bare widened `prim` arm still proves a bound-less prim contract (`number()` / `string()`) — the value domain is known even without term/pred evidence; only bounds (`gt(0)`, `int`, …) remain unprovable. **Warning** — inference failed to discharge the obligation; do not treat as success. Distinct from `nudo:constraint-violated` (definite violation).

Context: [nudo check](../guides/check.md#what-it-checks)

### `nudo:assume-relied` {#nudo-assume-relied}

```text
sim: return contract proved via @nudo:assume d <= max
→ @nudo:assume is a user-supplied axiom — falsify it with concrete @nudo:case runs (nudo test)
```

返回契约的证明**依赖了用户引理**（`@nudo:assume`）。**Info** —— 审计标注而非门禁：引擎验证的是义务（返回契约），从不验证引理本身。报告会建议用具体 `@nudo:case`（`nudo test`）证伪引理——错误引理会让受影响的证明 unsound，依赖面必须上屏可见。与 [`nudo:unproven-return`](#nudo-unproven-return)（证不出、诚实保留为 warning）互为对偶。

Context: [@nudo:assume](../concepts/directives.md#nudoassume--user-lemmas) · [nudo check](../guides/check.md#what-it-checks)

### `nudo:invariant-relied` {#nudo-invariant-relied}

```text
levenshtein: return contract proved via @nudo:invariant dp[*][*] >= 0
→ @nudo:invariant is a user-supplied axiom — falsify it with concrete @nudo:case runs (nudo test)
```

返回契约的证明**依赖了用户声明的循环不变式**（`@nudo:invariant`）。**Info** —— 审计标注而非门禁：引擎验证的是义务（返回契约），从不验证不变式本身。报告会建议用具体 `@nudo:case`（`nudo test`）证伪不变式——错误不变式会让受影响的证明 unsound，依赖面必须上屏可见。与 [`nudo:unproven-return`](#nudo-unproven-return) 互为对偶。

Context: [@nudo:invariant](../concepts/directives.md#nudoinvariant--loop-invariants) · [nudo check](../guides/check.md#what-it-checks)

### `nudo:invariant-inferred` {#nudo-invariant-inferred}

```text
loop-carried 's' was widened after 9 observed iteration(s) (observed bound: s >= 0; widening dropped it)
→ an observed extreme is NOT a proved invariant — declare @nudo:invariant only if the bound truly holds
```

循环携带标量在宽化后给出**观测界**。**Info**——观测提示，永不作为证明前提：报告的极值来自由有限次迭代的**单侧**证据，**不是**不变量，也不参与任何证明。只有显式声明 `@nudo:invariant` 才会让引擎依赖该界（由 `nudo:invariant-relied` 归因）。

Context: [@nudo:invariant](../concepts/directives.md#nudoinvariant--loop-invariants) · [nudo check](../guides/check.md#what-it-checks)

### `nudo:unknown-recv` {#nudo-unknown-recv}

`unknown` 接收者上的成员访问。不能替代 L2 throws 建模。

Context: [`any` 与 `unknown`](../concepts/limits.md#any-与-unknown) · [L2 —— 入口 throws](../guides/check.md#l2--entry-throws)

### `nudo:builtin-unknown` {#nudo-builtin-unknown}

API 未被 env/推理覆盖（如未建模全局）。优先 `@nudo:env` / mock。

Context: [@nudo:env](../concepts/directives.md#nudoenv--runtime-environment) · [依赖类型](../guides/env-harvest.md)

### `nudo:capability-denied` {#nudo-capability-denied}

被分类为有副作用的宿主全局或 `node:` 模块在不可信分析下被禁用（strict 能力档，默认）。值退化为 `unknown`，绝不执行宿主实现；需要其形状时用 `@nudo:mock` / `@nudo:mock-module`，分析可信代码可设 `NUDO_CAPABILITIES=trusted`。这是防御纵深，不宣称 sandbox。

Context: [执行模型与信任边界](../concepts/semantics.md)

### `nudo:opaque-result` {#nudo-opaque-result}

求值返回 opaque / 无信息 Abs。

Context: [求值器缺口](../concepts/limits.md#求值器缺口摘要)

### `nudo:recursion-truncated` {#nudo-recursion-truncated}

递归求值被截断；结果拓宽为 `unknown#opaque`。文案——以及 `check --json` 的 `reason` 字段——指明**归因**：

- **`cycle`** ——同**抽象实参**的调用已在求值栈上（数据依赖的自/互递归，如 `walk(dir, out)` 以 `(dir, out)` 递归自身）。这**不是预算**：抬 `@nudo:budget` 解不开。让递归实参逐层变化、收窄基例，或声明 `@nudo:contract`。
- **`depth` / `calls`** ——调用预算（深度 64 / 总进入 20,000）用尽。suggestion 与 `@nudo:budget` quickfix（`nudo check --fix` / LSP code action）带**具体建议值**——从观测深度/调用数推导（默认上限 ×2 兜底，即 `@nudo:budget depth=128` / `calls=40000`——如 `raise the function budget with @nudo:budget depth=128 (or narrow the recursion base case / declare @nudo:contract return)`）；否则重构递归。

预算旋钮与修复：[性能：预算与分析缓存](../guides/performance.md)。

Context: [分析预算](../guides/performance.md#分析预算)

### `nudo:fork-truncated` {#nudo-fork-truncated}

分支展开预算（`$fork` 总次数）用尽；受影响结果拓宽。**info**。suggestion 带**计算出的具体修值**——从观测 fork 次数推导 `max(20000, 观测 × 1.5 向上取整到千)`——如 `fix: package.json#nudo.analysis.maxForks=20000 (observed 6 forks this run), or @nudo:budget forks=20000 on the function — non-blocking`。可用 `NUDO_MAX_FORKS`、`package.json#nudo.analysis.maxForks` 或函数级 `@nudo:budget forks=N` 调高（默认 5000）。预算与修复：[性能：预算与分析缓存](../guides/performance.md)。

Context: [分析预算](../guides/performance.md#分析预算)

### `nudo:loop-truncated` {#nudo-loop-truncated}

循环的退出条件越过迭代预算仍保持具体真（抽象展开上限 8、具体延展上限 1024——如 `while (i < n)` 的 `i`/`n` 都是具体值且不终止）；循环状态被拓宽（有界、非 exact）。**info**。这是**循环迭代预算**，不是调用预算——`@nudo:budget calls=…/depth=…` 抬不动。让上界依赖数据（抽象化）或用 `@nudo:case` / `@nudo:contract` 钉住结果——非阻塞。

Context: [分析预算](../guides/performance.md#分析预算)

### `nudo:union-truncated` {#nudo-union-truncated}

单个值的可能值联合超过宽度上限（不同成员超过 256 个）；整个联合被放宽为 `unknown#opaque`（预算）。典型来源：每深一层就把可能结果的集合翻一倍的代码——对对象的每个键都递归进去的访问器、在一棵拼接树上做字符串折叠——此时 fork 预算与调用预算都远未到顶。**info**。宽度上限是硬上限——`@nudo:budget` 抬不动。更早地收窄该值（提前返回、约束或 `@nudo:case`）——非阻塞。

Context: [分析预算](../guides/performance.md#分析预算)

### `nudo:type-expansion-truncated` {#nudo-type-expansion-truncated}

> **Route A 分析面不发出。** `nudo check` / `nudo test` / 纯 Abs 投影会剥除并忽略 TS 类型注解；该诊断码仅保留给显式 TypeScript 注解映射 API 与 `contract --from-dts` 类工具。

类型注解引用的类型被引擎按结构展开时触及上限：递归类型到达层数上限（message 点名该声明——`Recursive type 'Abs' was unfolded up to its depth bound`），或注解超出展开预算（嵌套深度 32、单个声明 128 个节点、单条注解 32768 个节点）。声明域中越过上限的位置被放宽为 `any`（有界、非 exact）。**info**。这是**类型展开上限**，不是调用预算——`@nudo:budget calls=…/depth=…` 抬不动。用 `@nudo:contract` 钉住该域，或接受有界展开——非阻塞。

Context: [分析预算](../guides/performance.md#分析预算)

### `nudo:promise-micro-truncated` {#nudo-promise-micro-truncated}

Promise 微任务队列触及硬上限（`MAX_PROMISE_MICROS = 1024`），剩余排队回调被丢弃。**info**。受影响的 promise 结果保持拓宽，而不是静默出错。

Context: [分析预算](../guides/performance.md#分析预算)

### `nudo:promise-micro-error` {#nudo-promise-micro-error}

求值出口排空微任务时，某个 then/catch 回调抛错。**info**。该回调效果不完整；请检查报告的错误以及排队该回调的表达式。

Context: [分析预算](../guides/performance.md#分析预算)

### `nudo:math-fold-error` {#nudo-math-fold-error}

分析期某个 Math 原生折叠抛错（宿主篡改或分叉的 `Math.*`）；结果拓宽为 `number`。**info**。保持分析代码中的 `Math.*` 内建不被改写，或用 `@nudo:mock` 打桩——非阻断。

Context: [模拟外部依赖](../concepts/mocking.md)

### `nudo:host-effect-blocked` {#nudo-host-effect-blocked}

宿主副作用函数（`fetch` / `XMLHttpRequest` / `WebSocket` / `EventSource` / `setTimeout` / `setInterval` / `setImmediate` / `queueMicrotask` / `requestAnimationFrame` / `requestIdleCallback`）在分析期不真实执行——真实执行会以 Abs 实参发起网络 I/O 或排真实定时器。结果拓宽为 `unknown#opaque`。**info**。suggestion 带按宿主名分族的**可粘贴单行 `@nudo:mock` 骨架**（原样粘进调用方函数的 JSDoc 即可），或从调用点喂入值：

- `fetch` → `mock it: @nudo:mock fetch = (url) => ({ ok: true, json: () => ({ id: 1 }) }) (single line, in the calling function's JSDoc), or pass the value in from a call site — non-blocking`
- 定时器族（`setTimeout` / `setInterval` / `setImmediate` / `queueMicrotask` / `requestAnimationFrame` / `requestIdleCallback`）→ `@nudo:mock setTimeout = stub().returns(0)`
- 构造器族（`new WebSocket(url)` / `XMLHttpRequest` / `EventSource`）→ `@nudo:mock WebSocket = stub().returns({ send: () => 1, close: () => 1 })` ——必须用 `stub()` 形态：箭头函数 mock 不可构造，`new` 它会把本条 info 换成 `throws TypeError` 假红。

全部骨架均经端到端验证：原样粘贴进被分析函数的 JSDoc 后诊断消失、结果恢复精度（`promise<{ id: 1 }>` / timer id / 精确对象形状）。语法规则：[模拟外部依赖](../concepts/mocking.md)。

Context: [模拟外部依赖](../concepts/mocking.md) · [@nudo:env](../concepts/directives.md#nudoenv--runtime-environment)

### `nudo:no-signature` {#nudo-no-signature}

函数无法泛化（CJS/匿名形态仍经入口 fallback 得到 L2）。

Context: [求值器缺口](../concepts/limits.md#求值器缺口摘要) · [nudo check](../guides/check.md#what-it-checks)

### `nudo:no-method` {#nudo-no-method}

无法解析的成员访问：``Method 'x' does not exist on type 'T'`` / ``Property 'x' does not exist on type 'T'``。原始类型接收者（`number` / `boolean` / `bigint` / `symbol`）为 **error**，其余为 warning。与 `nudo:unknown-recv`（`unknown` 接收者）不同。

Context: [求值器缺口](../concepts/limits.md#求值器缺口摘要)

### `nudo:mock-invalid` {#nudo-mock-invalid}

`@nudo:mock` 表达式无法解析为已知形态（stub/spy/mock 形式、箭头函数或类型表达式）。**Warning** —— 检查受支持形态。

Context: [Mock 语法](../concepts/mocking.md#语法) · [@nudo:mock](../concepts/directives.md#nudomock--mock-external-dependencies)

### `nudo:directive-syntax` {#nudo-directive-syntax}

`@nudo:case` / `@nudo:mock` / `@nudo:as` / `@nudo:skip` 指令文法非法（名称非法、尾注释残留、类型表达式不可识别）。**Warning** —— 该指令被忽略；修正写法。

Context: [指令文法](../concepts/directives.md) · [Skip 文法](../concepts/directives.md#nudoskip--skip-evaluation)

### `nudo:contract-syntax` {#nudo-contract-syntax}

`@nudo:contract` 段或 `@nudo:import` 形态非法（如 `x > 0` 而非 `x positive`、default import）。**Warning** —— 该段被忽略；使用 `<param> <约束名>` 或 `return <约束名>`。

Context: [约束模板](../concepts/directives.md#nudoimport--constraint-templates) · [契约门禁（L1）](../guides/check.md#l1--显式契约)

### `nudo:assume-invalid` {#nudo-assume-invalid}

```text
sim: malformed @nudo:assume 'd <= 10' (expected <param> <= <param> or <param> >= <param>; constant bounds belong to sidecar contracts)
sim: @nudo:assume name(s) not bound as parameters or top-level locals (x, y)
```

`@nudo:assume` 段不在 `var <= var` 文法之内，或引用了锚定函数**形参或函数体顶层 `const`/`let`/`var` 局部绑定**之外的名字（解构、嵌套块、`for` 头声明不算）。**Error** —— 该段被忽略，不折入任何引理。文法只接受 `<name> <= <name>`（`>=` 归一为 `le`）；`<` / `>` / `==` 与常数界（`d <= 10`）均非法——**常数界归侧车契约**（`number().le(10)`），该指令只声明引擎推导不出的跨变量引理。

**Fix:** 引用锚定函数形参或函数体顶层局部绑定内的名字；常数界写进侧车 / `@nudo:contract`（局部量的常数界放在生产它的 callee 的返回契约上）。

Context: [@nudo:assume](../concepts/directives.md#nudoassume--user-lemmas) · [契约门禁（L1）](../guides/check.md#l1--显式契约)

### `nudo:invariant-invalid` {#nudo-invariant-invalid}

```text
levenshtein: malformed @nudo:invariant 'dp[*][*] == 0' (expected <name><path> <rel> <number>; path = [*] or .member steps)
f: @nudo:invariant name not bound as a parameter or top-level local (table)
```

`@nudo:invariant` 段不在 `<name><path> <rel> <number>` 文法之内（`==` / `!=` / 非数值界均非法），或引用了锚定函数形参或函数体顶层 `const`/`let`/`var` 局部绑定之外的名字。**Warning** —— 该段被忽略，循环 join 不做任何强化，依赖它的证明保持诚实 unproven。

**Fix:** 用 `>=` / `<=` / `>` / `<` 配数值常数（`dp[*][*] >= 0`，对象槽用 `.ident`），并引用锚定函数形参或函数体顶层局部绑定内的名字。

Context: [@nudo:invariant](../concepts/directives.md#nudoinvariant--loop-invariants) · [契约门禁（L1）](../guides/check.md#l1--显式契约)

### `nudo:env-unresolved` {#nudo-env-unresolved}

```text
path env failed to load: ./nudo-env.mjs — Cannot find package '@nudojs/env'
path env failed to load: ./nope.mjs — path env not found: <resolved-path>
unknown env name "bogus" (built-in envs: es, web, node; a path env needs a ./ or ../ prefix)
env file must export a defineEnv() function (got undefined)
```

**路径型** env 项（`package.json#nudo.env` 的路径项或 `/// @nudo:env <path>`）加载失败——直连 `import()` 与重写回退均失败，或指向的文件不存在。**Warning**——该 env 项退化为「env 关」语义，分析会静默丢失这些绑定（env 正常加载的运行能推断得更多）；不要把该告警当 benign 处理。

同一码还覆盖两类 env **契约**失败：env 名既不是内置（`es`、`web`、`node`）也不是路径（路径型 env 需要 `./` 或 `../` 前缀）；以及路径型 env 文件未导出 `defineEnv()` 函数、导出了非函数、求值时抛错，或返回了 `{ globals }` 以外的值。此前两者都是静默的：env 干脆没生效，受影响的代码随后被判成「必定抛 `ReferenceError`」。`package.json#nudo.env` 里的非字符串项也按同样方式报告，而不是崩掉。

**发射面：** `nudo check`（issues 段）、`nudo test`（env warnings 段，告警行格式完全一致；`--json` 面告警走 stderr，stdout 保持单一 JSON 文档）与 LSP（warning 诊断，code 同名，消息格式同源）。它从不影响退出码。

**修复：** 检查 `package.json#nudo.env` 路径（或 `/// @nudo:env <path>`）是否指向存在且预期的文件、其 import 是否可解析——修复 env 文件内的 import specifier，确保 `@nudojs/env`（与 `@nudojs/core`）可从项目解析，或移除该项。

Context: [Env & harvest](../guides/env-harvest.md)

### `nudo:env-harvest-conflict` {#nudo-env-harvest-conflict}

```text
handwritten @nudo:env wins over harvest on module "fs"; harvest only fills missing slots
```

手写 `@nudo:env` 模块与 `@types` harvest 同时提供了同一模块键或导出。**Warning** —— 手写 env 优先（`mergeHarvestUnderEnv`）；harvest 只补缺失槽。消除方式：从手写 env 删除重叠导出，或接受该优先级。

Context: [常见陷阱](../guides/env-harvest.md#常见陷阱)

### `nudo:contract-underivable` {#nudo-contract-underivable}

**派生**契约行（root 驱动推导 / `nudo contract --draft`）无法从源码证据推导（opaque / 截断 / 无证据）。**Info** —— 该行被跳过；手写契约从不触发此码。

Context: [观察层 → 草稿](../guides/contract.md#观察层--草稿逻辑优先)

### `nudo-unreachable` {#nudo-unreachable}

`return`/`throw` 之后的代码 —— info 级。注意连字符：这是唯一不带冒号的诊断 id。

Context: [nudo check](../guides/check.md#what-it-checks)

### `nudo:may-throw` {#nudo-may-throw}

Case 路径可能抛（test / 线索）。L2 升格的是**入口** throws。

Context: [L2 —— 入口 throws](../guides/check.md#l2--entry-throws) · [@nudo:throws](../concepts/directives.md#nudothrows--declare-intentional-throws)

### `nudo:internal` {#nudo-internal}

```text
Check error: <message>
```

内部分析/校验失败以诊断形式浮出（check 门禁未能完整跑完）。**Error** —— check 通道不得静默消失；请修复底层失败或上报 bug。

Context: [nudo check](../guides/check.md#what-it-checks)

## 模块图

Abs 模块求值（`evalAbsModuleGraph`）遇到装载问题时上报。`cycle` / `depth` 为 warning；`missing` / `missing-export` 为 error。

### `nudo:module-cycle` {#nudo-module-cycle}

```text
Circular module load: a.js -> b.js -> a.js
(bindings inside the cycle resolve to their partially evaluated types)
```

**修复：** 打破环（抽取共享逻辑），或接受部分类型。

Context: [nudo check](../guides/check.md#what-it-checks)

### `nudo:module-depth` {#nudo-module-depth}

```text
Module load chain too deep (depth N > M max): a.js -> b.js -> …
(loading truncated, deeper modules typed as unknown)
```

**仅当宿主自己设了深度上限时出现。** CLI 与语言服务器不限制装载链深度：链会走到头，只有 import 环才会终止装载（报为 `nudo:module-cycle`）。本诊断在宿主向 `evalAbsModuleGraph` 传入 `AbsGraphOptions.maxDepth` 时出现；上限是宿主设的，没有可以调高的项目级配置。缺省不截断的原因：链的深度是**某个入口到该模块的最长路径**，不是模块自身的属性——有上限时，一个模块是被精确求值还是退化成 `unknown`，取决于同一进程里先检查了哪个文件。**warning**。

Context: [nudo check](../guides/check.md#what-it-checks)

### `nudo:module-unreadable` {#nudo-module-unreadable}

```text
cannot read module '/abs/path/dep.js' (EACCES): EACCES: permission denied, open '/abs/path/dep.js'
```

**Error。** 依赖**存在但读不了**（EACCES / EIO / EMFILE / ESTALE…）。与 `nudo:module-missing`（没有这个文件）不同：文件就在那儿，只是读不了 ⇒ 它的类型保持 unknown，门禁 fail-closed。**修复：** 修文件权限（或模块路径）——依赖在，只是读不到，类型因此是 unknown。

Context: [@nudo:mock-module](../concepts/directives.md#nudomock-module--module-level-mock) · [nudo check](../guides/check.md#what-it-checks)

### `nudo:json-invalid` {#nudo-json-invalid}

```text
JSON module './data.json' (from main.js) is not valid JSON: <parser message>
```

**Error。** `.json` 依赖的 JSON 语法非法。与 `nudo:module-missing`（文件不存在）、`nudo:module-unreadable`（读不了）都不同：文件在、也读得到，只是内容不是合法 JSON ⇒ 取不到任何值。**修复：** 修正 JSON 语法——尾逗号、注释与单引号都不是合法 JSON。

Context: [nudo check](../guides/check.md#what-it-checks)

### `nudo:module-missing` {#nudo-module-missing}

```text
Module file not found for 'spec' (from file); tried: path
```

**Error。** 被分析文件 import 了装载器无法解析的模块。**修复：** 修正 spec，或 mock 该模块（`@nudo:mock-module` / `@nudo:mock`）。

Context: [@nudo:mock-module](../concepts/directives.md#nudomock-module--module-level-mock) · [nudo check](../guides/check.md#what-it-checks)

### `nudo:exports-unresolved` {#nudo-exports-unresolved}

package.json 声明了 `exports` 目标，但子路径/条件未解析到文件。**warning** —— 分析回落 harvest stub / 文件直猜，可能与真实入口不符。与 `nudo:module-missing`（完全没有模块）不同。

Context: [求值器缺口](../concepts/limits.md#求值器缺口摘要)

### `nudo:missing-export` {#nudo-missing-export}

```text
Module './m.js' has no export 'b' (from index.js)
```

**Error。** 具名 `import`（或 `export { x } from`）引用了源模块并未导出的名字——通常是拼写错误。仅当源模块导出表来自成功求值时才报（fail-closed 空表与未解析模块保持静默，不与 `nudo:module-missing` 叠报）。**修复：** 修正导入名、在源模块补上导出，或 mock 该模块（`@nudo:mock-module`）。

Context: [@nudo:mock-module](../concepts/directives.md#nudomock-module--module-level-mock) · [nudo check](../guides/check.md#what-it-checks)

### `nudo:missing-slot` {#nudo-missing-slot}

```text
Field 'name' is missing on the evaluated object shape
```

**Warning，默认 off。** C0.5：求值实际命中了闭对象 shape 的缺字段（用 `package.json#nudo.analysis.evalMissingSlot: "warning"` 打开）。它是**观察，不是义务**——不会凭空产生 check 错误；手写契约仍经 `nudo:constraint-violated` 门禁。

Context: [非目标](../concepts/limits.md#非目标)

### `nudo:readonly-write` {#nudo-readonly-write}

```text
Cannot call mutating method 'push' on a readonly array or tuple
Cannot write or delete readonly 'id'
```

**Error。** 写、`delete` 或数组 mutator（`push`/`pop`/`shift`/`unshift`/`splice`/`sort`/`reverse`/`fill`/`copyWithin`）落在契约声明为 `readonly` 的目标上：`shape({ id: number().readonly() })` 字段，或 `array(...).readonly()` / `tuple(...).readonly()` 容器。`readonly` 是静态契约元数据（运行时语义与 TypeScript `readonly` 相同——写仍会执行）；dts 发射 `readonly` 字段 / `readonly T[]` / `readonly [...]`，校验器投影忽略该修饰位。修复：去掉这次写，或若确实要改就移除该槽的 `.readonly()`。

Context: [契约优先](../guides/contract.md#契约优先契约层风格)

## 测试断言（`nudo test`）

### `nudo:case-expected` {#nudo-case-expected}

```text
debug "bad": expected 5, got 4. The inferred return type does not match the
expected type declared in the @nudo:case witness
```

声明的 `@nudo:case "name" (…) => expected` 见证的期望类型与推断结果不符。**在 test 运行中为 error** —— 声明断言失败会让 `nudo test` 以 `1` 退出；合成 `call@` / `entry@` case 永不导致运行失败。

报告中的失败面：

```text
=== double ===
  debug "bad"  (2) => 4

assertions
  ✗ 0 passed · 1 failed · 0 unchecked
  [FAIL] double  case "bad"
         expected: 5
         actual:   4
```

**修复：** 改正见证期望或函数体。

Context: [声明断言](../guides/test.md#声明断言) · [@nudo:case](../concepts/directives.md#nudocase--debug-witnesses)

## CLI 路径解析

CLI 目标 / `--from` 路径解析错误 —— 收集在 `--json` 信封的 `pathErrors[]`（`{ path, code, message, suggestion? }`）中；人类可读面打印一行原因 + `fix:` 提示。`pathErrors` 非空 ⇒ `ok: false` ⇒ exit `1`。分析开始前的用法错误 —— 不是 Abs 诊断。

### `nudo:path-not-found` {#nudo-path-not-found}

```text
Not found: /abs/path
```

请求的路径不存在。**Error**（usage）—— 检查路径；它必须是已存在的 `.js`/`.mjs`/`.ts` 文件，或包含这类文件的目录。

Context: [nudo check](../api/cli-reference.md#nudo-check) · [检查内容](../guides/check.md#what-it-checks)

### `nudo:path-empty-dir` {#nudo-path-empty-dir}

```text
No nudo files found in directory: /abs/dir
```

目录存在但没有分析目标。**Error**（usage）—— 补上 `.js`/`.mjs`/`.ts` 源码（或指向有这类文件的目录）；sidecar/decl/JSX 会被跳过。

Context: [nudo check](../api/cli-reference.md#nudo-check) · [检查内容](../guides/check.md#what-it-checks)

### `nudo:path-not-target` {#nudo-path-not-target}

```text
Not an analysis target (need .js/.mjs/.ts, not sidecar/decl/JSX): /abs/file.nudo.js
```

文件存在但不是分析目标（`.nudo.js` 侧车、`.d.ts` 声明、`.jsx`/`.tsx` 被排除）。**Error**（usage）—— 传入 `.js`/`.mjs`/`.ts` 分析文件。

Context: [nudo check](../api/cli-reference.md#nudo-check) · [检查内容](../guides/check.md#what-it-checks)

### `nudo:path-missing-callsite` {#nudo-path-missing-callsite}

```text
Callsite file not found: /abs/tests
```

`--from` 使用处路径不存在。**Error**（usage）—— 传入已存在的 `--from <file-or-dir>`；它为生成提供 `call@` 记录。

Context: [使用处（`--from`）](../guides/test.md#使用处--from) · [nudo check](../api/cli-reference.md#nudo-check)

### `nudo:path-io` {#nudo-path-io}

```text
export --out mkdir failed: out/dir
```

`--out` 输出目录 IO 操作失败（`mkdir` / `write`）。**Error**（usage）——原始 `errno` 不进产品面；检查 `--out <dir>` 可写且为目录路径后重跑。（BUG-023：使 `nudo export` 与 `check` / `test` 同具 PathError 面。）

Context: [nudo export](../api/cli-reference.md#nudo-export)

## 读懂 `actual ⊭ expected`

```text
actual:   0  #exact     // 调用点观测到的 Abs
expected: price > 0     // 来自契约的 Pred
```

Abs 上的 conf 标记：`#exact` / `#path` / `#widened` / `#mock` / `#partial` / `#opaque` —— 见 [Abs](../concepts/abs.md)。

## 影响诊断的配置

```json
{
  "nudo": {
    "analysis": { "mode": "exports", "evalMissingSlot": "off" },
    "check": {
      "ignoreThrows": ["TypeError"],
      "entryThrows": "error"
    },
    "contract": { "autoBind": true }
  }
}
```

`ignoreThrows` / `entryThrows` 只影响 **L2** —— 它们绝不吞掉 L1 契约违例。

## 下一步

- [nudo check](../guides/check.md)
- [契约](../guides/contract.md)
- [边界](../concepts/limits.md)
- [CLI 参考](../api/cli-reference.md)

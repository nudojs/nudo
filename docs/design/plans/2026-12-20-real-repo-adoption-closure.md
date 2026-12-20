# 真实仓库端到端采用闭环（2026-12-20）

> 状态：现行（首轮闭环）；残余项按产品边界 / 环境 / 既有 soundness 延迟分类记录。
> 前置切片：[React 采用纵向切片](./2026-12-19-react-adoption-slice.md)。

## 范围

在真实 npm 仓库上走完整采用链路：`check --profile adoption`、默认 `check`、`nudo test`、`nudo contract`、`nudo export --format dts`。发现引擎 bug 即修并补回归；产品边界 / 环境条件 / 采用成本如实记录，不通过放宽 soundness 换绿灯。

本地克隆与安装状态（均不在本仓库内）：

- `/tmp/nudo-adoption/p-limit`（7.3.3，运行时依赖已装）
- `/tmp/nudo-adoption/debug`（4.4.3，运行时依赖已装）
- `/tmp/nudo-adoption/ms`（4.0.0，运行时依赖已装）
- `/tmp/nudo-adoption/yocto-queue`（1.2.2）
- `/tmp/nudo-adoption/yargs`（18.2.1，完整 devDependencies 已装，`npm run compile` 已生成 `build/`）
- `/tmp/nudo-react-adoption/monaco-react`（源码浅克隆；无 `dist/`、无 Babel 配置）
- 本仓库内 `examples/react-frontend`（React 19 + TSX + Babel classic JSX runtime）

## 本轮关闭的引擎阻塞

| # | 真实仓库症状 | 根因与修复 | 回归 |
|---|---|---|---|
| 1 | `debug/src/browser.js` 顶层写宿主值崩溃：`Cannot read properties of undefined (reading 'conf')` | 成员 / 索引 / `this` / `super` 写入口未归一化裸宿主 RHS；`$set`、`$setKey`、`$idxSet`、`$setSuper*` 统一经 `asAbsVal` 收敛。文件：`packages/core/src/algebra/exec/runtime/containers/member.ts`、`arr-index.ts`、`packages/core/src/algebra/exec/class/this-member.ts`、`super.ts` | `eval-undef-binding-guard.test.ts`（raw `undefined` 写成员 / 索引 / 键） |
| 2 | `yargs/lib/yargs-factory.ts` `YargsInstance.options ↔ option`、构造器 / 访问器自递归触发 `Maximum call stack size exceeded` / `nudo:internal` | 类方法、构造器、实例 / 静态访问器、对象访问器未进入 A 调用预算；新增 `callWithMethodBudget` / `withCallBudgetFunction`，并在声明包装层与 `$objAccessor` 统一包裹。文件：`packages/core/src/algebra/call-budget.ts`、`exec/class/declare.ts`、`accessors.ts` | `eval-call-budget.test.ts`（class instance/static 互递归、ctor、getter 均退化为有界 fallback，无 `internal`） |
| 3 | `p-limit/index.js` `nudo test` 抛 `ReferenceError: activeCount is not defined` | early-exit lifting 把 `if (typeof rejectOnClear !== 'boolean') throw ...` 后的 rest 移进 alternate thunk；rest 顶层 `let activeCount` 成为 thunk 局部绑定，但闭包写经被调展开进入 `restEmit` 后，fork 快照在 `$fork` 外、声明前读取它。修复：从早期提升快照/动态写覆盖判定中剔除被移入 thunk 的 rest 顶层词法名（`var` 仍保留）；无返回值早退（throw / 裸 return）且 rest 有词法声明、本身无带值 return 时保持普通 if + 线性 rest，避免把不可追踪动态被调（如 `queue.dequeue().reject`）收进 fork 臂触发整体降级。文件：`packages/core/src/algebra/exec/transpile/stmt/fn-body.ts`、`helper/scope-collect.ts` | `method-early-return.test.ts`（early-exit if 后含 `let/const` 闭包写；`false` 路径返回 `1`，`true` 路径仍早退；裸 return + 动态被调不报 `nudo:unsupported-syntax`） |
| 4 | `debug/src/browser.js` `useColors` 在 `if (typeof window !== 'undefined' && window.process)` 的窄化臂报假 `ReferenceError: window is not defined` | 无 fork 绑定槽时，窄化 guard 臂被 eager 求值成 IIFE 实参，在 `$fork` 前读了未声明全局。修复：if 语句、函数体 early-return 臂、短路表达式的已窄化臂改为惰性 `() => (${narrowed})()`；同时扩展纯函数摘要判定认识该惰性剪影 IIFE 包装（`pureFunctionValueExpr`），避免纯递归函数被误判为非纯而丢失摘要。文件：`exec/transpile/stmt/statement.ts`、`stmt/fn-body.ts`、`expr/short-circuit.ts`、`packages/core/src/algebra/call-budget.ts` | `eval-operator-guards.test.ts`（无绑定 if / block / return 三形态不再抛 `ReferenceError`）；`eval-summary.test.ts`（纯递归摘要命中仍成立） |
| 5 | `p-limit/index.test-d.ts` 导入相对 `./index.js` 时命中了兄弟 `index.d.ts`，误报 `nudo:missing-export` | `moduleResolveCandidates` 把 `.d.ts` rewrites 排在可执行 `.js` 前；可执行候选（原 spec + 可执行 rewrites）置前，`.d.ts` 仅作回落。文件：`packages/service/src/load-module.ts` | `loadmodule-ext-drift.test.ts`（JS + `.d.ts` 并存命中 JS 且图求值无 missing；only-`.d.ts` 回落保留） |
| 6 | `yargs/lib/yargs-factory.ts` `nudo export --format dts` 报 `Cannot read properties of null (reading 'type')` | Babel 对裸 `return;` 的 `argument` 为 `null`，dts class surface 只判 `undefined`；改为 `ret == null` 返回 undefined。文件：`packages/service/src/emit/dts-surface-class.ts` | `dts-projection.test.ts`（class getter / method 裸 `return;` 的 dts surface） |

## 采用矩阵（本轮实测）

| 仓库 / 输入 | `check --profile adoption` | `nudo test` | `nudo contract` | `nudo export --format dts` | 结论 |
|---|---|---|---|---|---|
| `p-limit` 整仓 | exit 0；0 error / 6 warning / 11 info；10 fn / 6 files；`budgetTruncated: true`，degraded 1（benchmark `using`） | `index.js` exit 0（4 synthetic cases；不再有 `activeCount` 崩溃） | `index.js` exit 0 | `index.js` exit 0（JS → nudo 通道，有效性闸门开启） | 闭包通过；默认 check 剩 2 条真实 `entry-may-throw`（访问可能为 `null` 的 `concurrency`，TypeError） |
| `debug` 整仓 | exit 0；0 error / 16 warning / 14 info；14 fn / 7 files；degraded 2 | `src/browser.js` exit 0（0 error） | `src/browser.js` exit 0（browser 变体） | `src/browser.js` exit 0（`formatArgs.args` / `save.namespaces` 诚实 unknown note） | 闭包通过；默认 check 仍有 6 条 L2 `entry-may-throw`；`useColors` `m[1]` 仍报 `unknown-recv`，属精度缺口而非引擎崩溃 |
| `ms` 整仓 / `src/index.ts` | 整仓 exit 1：123 error 全为 `nudo:arg-count`；单文件 `src/index.ts` exit 0（4 warning / 2 info / 7 fn） | `src/index.ts` exit 0（10 cases） | `src/index.ts` exit 0（7 entries） | `src/index.ts` exit 0（`dtsAuthority: tsc`） | 引擎路径通过；整仓红是 Route A 忽略 TS `x?: T` 的预期诊断（非引擎缺陷） |
| `yargs` `lib/` / `lib/yargs-factory.ts` | `lib/` exit 1：28 error = 27 `nudo:arg-count` + 1 `nudo:module-throw`（Deno 平台 shim）；`yargs-factory.ts` 20 error 全为 `arg-count`（56 warning / 134 info / 87 fn） | `lib/yargs-factory.ts` exit 0（86 cases；动态键 `[k]` 为 `nudo:unnamed-entry` info） | `lib/yargs-factory.ts` exit 0（86 entries） | `lib/yargs-factory.ts` exit 0（`dtsAuthority: tsc`；裸 `return;` 不再崩） | 递归 / 投影阻塞已修；剩余红为 Route A 对 TS 可选参的预期 `arg-count` + 无 Deno 运行时；整仓含 `build/` 输出与测试语料，check 需按源码范围或配置排除构建目录 |
| `yocto-queue` 整仓 | exit 0；0 error / 0 warning / 7 info；8 fn / 3 files | `index.js` exit 0 | `index.js` exit 0 | `index.js` exit 0 | 创建 / 消费 / 迭代路径平稳；无引擎阻塞 |
| `examples/react-frontend` | exit 0；0 error / 0 warning / 2 info；2 fn / 3 files | `App.tsx` / `Counter.tsx` exit 0 | exit 0 | exit 0（`dtsAuthority: tsc`） | Babel 配置 + 项目侧 `react.nudo.js` 宿主模型可闭环 |
| `monaco-react` 源码（已 `npm install`，`tsup.config.ts` + `tsup` 依赖） | `src/` exit 0：23 文件 / 0 error / 14 warning / 10 info / 13 fn（warning 为 React/framework 与未约束入口 `entry-may-throw` / `unknown-inference` / dep `module-cycle`）；`demo/src` / `playground/src` exit 1：`document is not defined`（浏览器 DOM 宿主越界）、`__dirname is not defined`（CJS config 在 ESM 分析上下文）、`playground/src/App.tsx` 引缺失 `../../dist` | `src/utils/index.ts` exit 0（6 synthetic）；`src/Editor/Editor.tsx` exit 0（18 synthetic） | `src/utils/index.ts` / `src/Editor/Editor.tsx` exit 0 | `src/index.ts` / `src/utils/index.ts` / `src/MonacoContainer/styles.ts` exit 0（`dtsAuthority: tsc`） | 源码树采用闭环通过；工具链通过 `tsup.config.ts` / `tsup` 依赖识别为 esbuild 工具链（项目根有 npm 提升的直装 esbuild 时 provider 记为 esbuild，否则经 tsup 包位置解析并记为 tsup）。整仓 `check` 在 `tsup.config.ts` 处 OOM：加载 `tsup` 包依赖图单独即可超过 4GB 堆（实测导入 `typescript` / `rollup` 单独正常，`import "tsup"` 即 OOM），归为大型工具依赖图的引擎内存边界，不是 Route A 或 TSX 转换回归 |

### 采用影响与预期诊断（不是本轮引擎阻塞）

1. **Route A 对 TS 可选形参的预期 `arg-count`**：`x?: T` 的可选性被明确忽略，`ms` 123 条 / `yargs/lib` 27 条 `nudo:arg-count` 是同一政策结果。Nudo 定位为取代 TS，Route A 不退化为支持 TS 语法；分析路径没有启用 TS 注解语义的开关。需要表达 TS 可选形参时，走显式 `nudo contract --from-dts` 生成侧车 contract（草稿评审后再接受为 `*.nudo.js` / `*.nudo.ts`），不改变 Route A 分析语义；见 `limitations.md` §1.4.1。
2. **构建产物与环境**：`yargs` 新克隆未 `npm run compile` 前，入口引用 `build/` 会报 `module-missing`；编译后 `build/` 不在默认排除目录（仅 `node_modules` / `dist` / `coverage`），整仓 check 应限定 `lib/` 或用 `analysis.exclude`。`deno.ts` / Deno shim 在 Node 下报 `module-throw`，属运行时环境边界。`debug` browser 的 `window` / `localStorage` 与 `yargs` 的 Node/Deno 双入口同理；`p-limit` 的 `queueMicrotask` capability-denied、`AbortSignal` builtin-unknown、benchmark `using` unsupported 也属诚实边界。
3. **React / JSX**：`.tsx` 目标准入与 JSX lowering 现支持项目 Babel 或 Vite/esbuild/tsup/SWC 工具链；hooks / JSX 返回值仍由项目侧宿主模型或独立适配层提供，core 不内置 React 模型。
4. **大型工具依赖图内存边界**：`monaco-react` 整仓 check 触发 OOM 定位到 `tsup.config.ts` 加载 `tsup` 包图（`import "tsup"` 单独即可超过 4GB 堆；单个 `typescript` / `rollup` 导入正常）；源码树 `src/` 及代表性 `test` / `contract` / `export --format dts` 均通过。整仓扫描应排除工具链配置文件或使用更大堆，不在本轮做 CPS/内存架构改造。
5. **既有 soundness 延迟**：fork 臂动态被调写词法绑定 fail-closed、生成器非绑定副作用时间轴（CPS）未做、Phase 4 `cellPrototype` flag 默认关闭；详见 `limitations.md` 与 `store-passing-evaluation.md`。

## 后续：2026-12-20 产品面收口

- **sloppy CJS 函数 `this`**：`run.ts` 把源级 strictness 传入 transpile；函数声明 / 表达式 / 对象方法按「外层 strict ∨ 自身 `"use strict"`」计算 strictness，类方法恒 strict；`$rawThis(this, strict)` 对 sloppy 的 globalThis / nullish 绑定返回开放宿主 `unknown`（不折 undefined），sloppy 函数自身声明 `"use strict"` 时宿主包装补 strict 前缀。CJS 入口 `this.x` 不再假报 `entry-may-throw`。
- **`nudo test --json` 多文件信封**：单文件仍裸 `CaseJson`；多文件 / 目录输出 `CaseJsonMulti`（`kind:"multi"`、聚合 `summary`、逐文件 `reports[]`、顶层 `pathErrors[]` / `targetErrors[]`），`ok` 与 exit 同源；新增 `serializeCaseJsonMulti` 与 CLI e2e 覆盖。
- **显式 TS 侧车契约工作流**：`nudo contract --from-dts` 支持 `--json` 机器面（`files`/`inputs`、`draftPath`/`draftSource`/`diff`、`acceptTargets`/sidecars、projectable/skipped 计数、`write`/dry-run/force 状态；用法/路径错误走 `pathErrors[]`，错误面 stdout 仍是合法 JSON）。草稿保留无类型标注可选/默认形参的 `.optional()`，支持 `.d.mts`/`.d.cts` 声明与目录扫描、`.mjs`/`.cjs` 的声明兄弟解析，接受目标指向会绑定的运行时侧车（`.d.cts` 草稿路径不再带 `.d.`）。Route A 分析路径仍忽略 TS `?` 可选位：只有审阅后手工接受进运行时侧车（如 `.nudo.ts`）才清除 `nudo:arg-count`。
- **Vite/esbuild/SWC 工具链与 React/TSX 配方**：service 工具链发现/转换层支持无 Babel 配置的 Vite/esbuild/SWC 项目；`.tsx/.jsx` 目标准入与模块解析统一到 `isNudoTargetPathWithToolchain`；`nudo init` 检测 React/JSX 信号并打印工具链感知的宿主模型配方（只打印不写盘，`--react` 可强制）。
- **校验器 brand 与 dts 重载**：guard/schema/standard 共享支持标准运行时 brand（Date/RegExp/Map/Set/WeakMap/WeakSet/ArrayBuffer/DataView/TypedArray/Error 家族/Promise/URL/TextEncoder 等；用户类实例仍 fail-closed）；dts 顶层函数在权威 Abs 带 `overloads` 时逐 arm 发射重载声明（无 overloads 输出不变）。
- **browser/dual-entry 环境配方**：`nudo:dual-entry` 建议文本加入按入口文件的 `/// @nudo:env web` / `/// @nudo:env node`（或项目 `package.json#nudo.env`）指引，保留 records 文件作用域说明；`nudo init` 在 package.json 有 `browser` 字段（字符串或对象）或 `exports` 条件树含 `browser` 且项目未配置 `nudo.env` 时打印只读环境配方（不写额外配置、不自动选择 env）；指令建议、CLI 文案与 docs 同步 env 指引。
- **debug 残余分诊（环境探针）**：在 `/tmp/nudo-adoption/debug` 的临时副本上，`nudo check --json --profile adoption` 整仓基线 0 error / 16 warning / 14 info / 14 fn / 7 files；给 `src/browser.js` 顶部加 `/// @nudo:env web` 后，该文件 0 error / 5→4 warning / 5 info，整仓 0 error / 16→15 warning（`useColors` `nudo:entry-may-throw` TypeError 与 `localStorage` `nudo:capability-denied` 消失）。剩余 4 条 browser warnings：`formatArgs` 未约束 args 的 entry-may-throw、`load` unknown（CJS `module` capability / Electron `process` 探测）、`useColors` unknown（`window`/`document` 未建模成员）、`module` capability-denied；均属未约束入口 / capability / env 边界，不是词法绑定 cell 化缺口。正式全量 Phase 4 继续暂缓，`cellPrototype` 保持默认关闭（详见 `store-passing-evaluation.md` §1.4.1 的 2026-12-20 分诊）。

## 验证

本轮修复的回归与门禁（均在最后一次代码编辑后执行）：

- `pnpm exec vitest run --changed --maxWorkers=4 method-early-return heap-residual-side-tables loop-pack-shadow-soundness fork-join-bindings` → 4 files / 53 passed
- `NODE_OPTIONS=--max-old-space-size=8192 pnpm exec vitest run --changed --maxWorkers=4` → 972 files / 13351 passed（1 expected fail / 4 todo）
- `pnpm run lint`、`pnpm run lint:tests`、`pnpm run lint:hygiene`、`pnpm run verify:links`、`git diff --check` → 全绿
- 真实仓库命令见上表；临时调试日志已从 `packages/core/src/algebra/exec/run.ts` 清理。

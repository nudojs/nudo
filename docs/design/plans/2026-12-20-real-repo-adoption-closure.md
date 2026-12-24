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
4. **大型工具依赖图内存边界（2026-12-21 收窄）**：裸包发行 JS 体积预算（单文件 256 KiB，`NUDO_JS_EVAL_MAX_CHARS`）、顶层裸包图预算（默认 64 模块 / 1 MiB，`NUDO_PACKAGE_GRAPH_MAX_MODULES` / `NUDO_PACKAGE_GRAPH_MAX_CHARS`）与嵌套 `node_modules` 包入口不透明处理（不执行其发行 JS，回落声明面 harvest，仍计入父包预算）已落地；`tsup.config.ts`、`vitest.config.ts` 与 `monaco-react` 整仓在 2 GB 堆下完成 `check --json --profile adoption`（0 OOM；`src/` exit 0 / 0 error；整仓 exit 1 仅 demo/playground 6 条预期 error：DOM/CJS/缺失 `../../dist`）。不再需要“整仓排除工具链配置/更大堆”才能跑；预算只作用于 `node_modules` 包 JS 图，不默认排除 `build`。**残余**：顶层直接依赖的小包若自身触发放大形态（自引用函数 expando + 抽象 `.split()` 循环），模块/字符预算可能不足以拦截；嵌套真实仓库路径已覆盖，求值器侧堆事务路径复制/CPS 改造不在本轮。
5. **既有 soundness 延迟**：fork 臂动态被调写词法绑定 fail-closed、生成器非绑定副作用时间轴（CPS）未做、Phase 4 `cellPrototype` flag 默认关闭；详见 `limitations.md` 与 `store-passing-evaluation.md`。

## 后续：2026-12-20 产品面收口

- **sloppy CJS 函数 `this`**：`run.ts` 把源级 strictness 传入 transpile；函数声明 / 表达式 / 对象方法按「外层 strict ∨ 自身 `"use strict"`」计算 strictness，类方法恒 strict；`$rawThis(this, strict)` 对 sloppy 的 globalThis / nullish 绑定返回开放宿主 `unknown`（不折 undefined），sloppy 函数自身声明 `"use strict"` 时宿主包装补 strict 前缀。CJS 入口 `this.x` 不再假报 `entry-may-throw`。
- **`nudo test --json` 多文件信封**：单文件仍裸 `CaseJson`；多文件 / 目录输出 `CaseJsonMulti`（`kind:"multi"`、聚合 `summary`、逐文件 `reports[]`、顶层 `pathErrors[]` / `targetErrors[]`），`ok` 与 exit 同源；新增 `serializeCaseJsonMulti` 与 CLI e2e 覆盖。
- **显式 TS 侧车契约工作流**：`nudo contract --from-dts` 支持 `--json` 机器面（`files`/`inputs`、`draftPath`/`draftSource`/`diff`、`acceptTargets`/sidecars、projectable/skipped 计数、`write`/dry-run/force 状态；用法/路径错误走 `pathErrors[]`，错误面 stdout 仍是合法 JSON）。草稿保留无类型标注可选/默认形参的 `.optional()`，支持 `.d.mts`/`.d.cts` 声明与目录扫描、`.mjs`/`.cjs` 的声明兄弟解析，接受目标指向会绑定的运行时侧车（`.d.cts` 草稿路径不再带 `.d.`）。Route A 分析路径仍忽略 TS `?` 可选位：只有审阅后手工接受进运行时侧车（如 `.nudo.ts`）才清除 `nudo:arg-count`。 `--from-dts` 进一步覆盖真实声明形态：`export default <本地声明>` / `export = <本地声明>`（如 `yargs/browser.d.ts`）解析本地声明投影为 `default`；具名 `export default class` 使用本地类名作为类/方法侧车键（`default` 槽不是可调用入口）；类方法与构造器重载按顶层函数同口径合并并标注/计入 `skipped`（不再静默丢弃）。
- **Vite/esbuild/SWC 工具链与 React/TSX 配方**：service 工具链发现/转换层支持无 Babel 配置的 Vite/esbuild/SWC 项目；`.tsx/.jsx` 目标准入与模块解析统一到 `isNudoTargetPathWithToolchain`；`nudo init` 检测 React/JSX 信号并默认打印工具链感知的宿主模型配方（默认只打印不写盘，显式 `--write-react-model <file>` 可写项目侧模板，`--project-env <names>` 可维护 `nudo.env`，`--react` 可强制）。
- **校验器 brand 与 dts 重载**：guard/schema/standard 共享支持标准运行时 brand（Date/RegExp/Map/Set/WeakMap/WeakSet/ArrayBuffer/DataView/TypedArray/Error 家族/Promise/URL/TextEncoder 等；用户类实例仍 fail-closed）；dts 顶层函数在权威 Abs 带 `overloads` 时逐 arm 发射重载声明（无 overloads 输出不变）。
- **browser/dual-entry 环境配方**：`nudo:dual-entry` 建议文本加入按入口文件的 `/// @nudo:env web` / `/// @nudo:env node`（或项目 `package.json#nudo.env`）指引，保留 records 文件作用域说明；`nudo init` 在 package.json 有 `browser` 字段（字符串或对象）或 `exports` 条件树含 `browser` 且项目未配置 `nudo.env` 时默认打印只读环境配方（不写额外配置、不自动选择 env；显式 `--project-env <names>` 可写 `nudo.env`）；指令建议、CLI 文案与 docs 同步 env 指引。
- **debug 残余分诊（环境探针）**：在 `/tmp/nudo-adoption/debug` 的临时副本上，`nudo check --json --profile adoption` 整仓基线 0 error / 16 warning / 14 info / 14 fn / 7 files；给 `src/browser.js` 顶部加 `/// @nudo:env web` 后，该文件 0 error / 5→4 warning / 5 info，整仓 0 error / 16→15 warning（`useColors` `nudo:entry-may-throw` TypeError 与 `localStorage` `nudo:capability-denied` 消失）。剩余 4 条 browser warnings：`formatArgs` 未约束 args 的 entry-may-throw、`load` unknown（CJS `module` capability / Electron `process` 探测）、`useColors` unknown（`document.documentElement.style.WebkitAppearance` 等未建模厂商成员）、`module` capability-denied；均属未约束入口 / capability / env 边界，不是词法绑定 cell 化缺口。正式全量 Phase 4 继续暂缓，`cellPrototype` 保持默认关闭（详见 `store-passing-evaluation.md` §1.4.1 的 2026-12-20 分诊）。
- **Web env 全局对象面与 React 浏览器采用验证（2026-12-21）**：`@nudojs/env` 的 web env 现在把 `window` / `self` 建模为同一 `Window` 宿主对象（复用已建模 `document` / `navigator` / `location` / `history` / `localStorage` / `sessionStorage` / `console` / 定时器 / `crypto` / `performance` / `screen` 等 Abs；`window === self`、`window.document === document` 可折 true），并补齐 `document.documentElement` / `body` / `head`（`HTMLElement`）与 `style`（`CSSStyleDeclaration`）宿主面；DOM 生成表新增 `Window` / `HTMLElement` / `CSSStyleDeclaration`，并为 Blink/WebKit 的 `Webkit*` 大写厂商别名补宿主名字（未建模成员保持 unknown，不折 exact undefined）。实测：`debug` 临时副本 `/// @nudo:env web` 整仓 0 error / 15 warning / 14 info / 14 fn / 7 files（`browser.js` 0 error / 4 warning：`formatArgs` 未约束入参、`load` 的 Electron/process 探测、`useColors` 的 `style.WebkitAppearance` 未建模厂商成员、`module` capability）；`monaco-react` `src/` 0 error / 14 warning / 10 info（源码库默认无 env）；`demo/src` 与 `playground/src` 在显式 web env 下 `document` 不再因浏览器全局缺失报错，但仍暴露引擎/项目边界：(a) 项目级 `package.json#nudo.env` 与文件级 `/// @nudo:env` 的全局未传入**依赖模块**求值（`demo/src/main.tsx` 导入 `root.tsx` 仍报 `document is not defined`；`root.tsx` 自身加指令后单独分析通过），(b) `playground/src/App.tsx` 引缺失 `../../dist`、`playground/vite.config.ts` 的 CJS `__dirname` 属项目前置 / 配置边界（不自动构建、不自动选 env、不默认排除 `build`）。


## 验证

### env 传播到模块顶层与依赖模块（2026-12-21）

- **修复**：项目级 `package.json#nudo.env` 与文件级 `/// @nudo:env` 此前只覆盖函数体分析；模块顶层求值（`generalize` / 调用点扫描）与导入依赖模块求值缺 env 全局/env 模块，导致 `monaco-react` demo `main.tsx` / `root.tsx` 顶层 `document is not defined`、依赖 `root.tsx` 在 `main.tsx` 中求值失败。现分析上下文的 env 传播到入口顶层、函数体/调用点扫描（含 literal call scan）与整张依赖图；依赖自身文件级指令只作用于该依赖及其传递依赖（不回漏父/兄弟），无 env 行为不变；依赖 env 身份进入 abs 模块缓存键/子树指纹。
- **回归**：`packages/service/src/__tests__/env-module-propagation.test.ts`（6 tests）覆盖项目 env / 文件指令顶层 `document`/`window`、入口 env 覆盖依赖顶层、依赖自身指令不回漏、无 env 基线、依赖缓存区分 env 上下文。
- **采用验证（临时副本 + 显式 `nudo.env:["web"]`）**：
  - `monaco-react/demo/src/main.tsx` → OK（0 error / 0 warning / 0 info / 0 fn；原 `document is not defined` 消失）。
  - `monaco-react/demo/src/root.tsx` → 顶层模块求值失败消失；剩余 1 error `nudo:entry-may-throw` `render(App) => never throws ReferenceError`（JSX 未 lowering + React/ReactDOM 入口/依赖未建模，属项目 React 宿主模型/契约前置，不是 env 传播缺口）。
  - `monaco-react/playground/src/main.tsx` → 剩余 1 error `nudo:module-missing`：`App.tsx` 引用 `../../dist`，需先构建 `monaco-react` 的 `dist`（项目构建产物前置）；`playground/src/App.tsx` 同样报该缺失。
  - `debug/src/browser.js`（临时副本 `package.json#nudo.env:["web"]`）→ 0 module-throw；1 error `formatArgs` 未约束入口 `nudo:entry-may-throw`，3 warning（`load` unknown / `useColors` unknown / `module` capability-denied），5 info（含 `nudo:dual-entry`）；均为未约束入口 / capability / 未建模厂商成员边界。

## 验证

本轮修复的回归与门禁（均在最后一次代码编辑后执行）：

- `pnpm exec vitest run --changed --maxWorkers=4 method-early-return heap-residual-side-tables loop-pack-shadow-soundness fork-join-bindings` → 4 files / 53 passed
- `NODE_OPTIONS=--max-old-space-size=8192 pnpm exec vitest run --changed --maxWorkers=4` → 972 files / 13351 passed（1 expected fail / 4 todo）
- `pnpm run lint`、`pnpm run lint:tests`、`pnpm run lint:hygiene`、`pnpm run verify:links`、`git diff --check` → 全绿
- 真实仓库命令见上表；临时调试日志已从 `packages/core/src/algebra/exec/run.ts` 清理。

## 后续：2026-12-21 采用闭环（opt-in init + tuple holes + 大图残余探针）

- **`nudo init` 显式 opt-in**：新增 `--project-env <names>`（逗号分隔内置 `es`/`web`/`node`，校验失败/与已有非空不同 `nudo.env` 冲突均 exit 1 且不写盘；同集幂等）与 `--write-react-model <file>`（包目录内相对路径，拒绝绝对/越界路径和不同内容已有文件；生成最小项目侧 React 宿主模型模板并打印 `@nudo:mock-module` 指引，不编辑源码）。默认无 flag 行为、`--react` 打印配方、workspace/祖先保护与 `build/` 扫描均不变。
- **`monaco-react` demo/playground 探针**（临时修改 package.json 后已还原）：`init demo --project-env web` → check exit 0（0 error / 10 warning / 16 info / 23 files）；`init playground --project-env web,node` → `document is not defined` 与 `__dirname is not defined` 消失，仅剩 `../../dist` 缺失的 2 条 `module-missing`（项目构建前置）。证明显式环境配置能闭合此前浏览器 demo 的 DOM/CJS 边界，不需要放宽默认 env 选择。
- **校验器 tuple holes**：guard / schema / standard 共享支持固定前缀 tuple holes：洞位要求 `!(i in v)`，`[1,,3]` 通过，`[1,undefined,3]` / `[1,2,3]` 拒绝；非洞位元素与 rest 段原校验不变；schema 用 input-level `.and(z.custom(...))` 避免 zod tuple 稠密化后丢洞。超出固定前缀或畸形 hole 索引按支持层归一化忽略。
- **顶层包 JS 自引用放大残余**：有界子进程探针确认顶层 `debug@3.2.7` 在默认预算、256/768 MB 堆下仍可 OOM，触发点位于 `createDebug.enable()` 首循环对自引用属性 `push(new RegExp(...))` 与随后 `instances` 循环的组合（与抽象 `split` 无关）；模块/字符预算与现有调用/循环/fork/union 预算拦不住。二分显示降低包 JS `maxLoopIters` 仅移动阈值且损普通包精度，未采用；本轮保持残余，不新增启发式。`monaco-react/src` 复测仍 exit 0（23 files / 0 error / 10 warning / 10 info）。

### 大型工具依赖图内存（2026-12-21）

- **修复**：`debug@3.2.7` 位于嵌套 `node_modules`（`eslint-plugin-import` / `eslint-module-utils` 包内版本依赖）；其 `src/common.js` 的自引用函数对象（`createDebug.debug/default = createDebug`）+ 抽象 `String.split` 循环 + 嵌套循环会把抽象求值的堆事务快照/联合放大到 OOM，即使单包仅 1–2 模块、模块/字符预算通过。嵌套 `node_modules` 包入口现按不透明包处理（不执行其发行 JS，回落声明面 harvest/空表，仍计入父包图预算）；顶层包 JS 与仓库源码不受影响。同批已完成单文件包 JS 体积预算、顶层包图模块/字符预算、`sumDedupeKey` 路径预算与 harvest 磁盘序列化累计预算；`build` 仍不在默认排除目录。
- **回归**：`packages/service/src/__tests__/abs-modules-graph.test.ts` 新增嵌套 `node_modules` 包入口不透明用例（顶层包 JS 仍求值、嵌套包回落声明面 `inner-dts` 而非 `inner-js`）；该文件 18 tests 通过。
- **采用验证**：
  - `NODE_OPTIONS=--max-old-space-size=2048 node node_modules/tsx/dist/cli.mjs packages/nudojs/src/index.ts check --json --profile adoption /tmp/nudo-react-adoption/monaco-react` → 完成无 OOM（50.3 s / RSS 约 2.2 GB）；53 files / 24 fn / 6 error / 28 warning / 28 info；6 error 全在 demo/playground（`document is not defined`、`__dirname is not defined`、缺失 `../../dist`），`src/` 0 error、`eslint.config.mjs` 0 error；`tsup.config.ts` 6 warning 均为依赖 `module-cycle`，非 error。
  - `monaco-react/src`：`NODE_OPTIONS=--max-old-space-size=1024 ... check --json --profile adoption /tmp/nudo-react-adoption/monaco-react/src` → exit 0，23 files / 13 fn / 0 error / 10 warning / 10 info（12.7 s）。
  - 代表性面：`nudo test --json src/utils/index.ts`（exit 0，6 cases）、`src/Editor/Editor.tsx`（exit 0，18 cases）；`nudo contract --json src/utils/index.ts`（exit 0）；`nudo export --format dts --json src/index.ts`（exit 0，`dtsAuthority: tsc`）。

## 后续：2026-12-22 P3 迁移闭环验收 fixture

真实仓库（`ms`/`yargs`）复测继续按上表记录；P3 的「TS→JS + contract」闭环验收用仓库内等价真实包 fixture 钉成回归：`packages/nudojs/src/__tests__/migration-contract-acceptance.e2e.test.ts`（`mini-format`：带 `Formatter` 类、可选 `FormatOptions` shape、默认导出与 `@nudo:case` 见证的 TS 包 + `.d.ts`）。

- `nudo-migrate apply src/format.ts --write --contracts --no-verify --json`：写出 `src/format.js`（无 TS 参数/返回注解，保留 `@nudo:case`）与不可 ambient 绑定的 `src/format.nudo.draft.js`；
- 审阅草稿为手写 `src/format.nudo.js`（`klass` + `fn` + `shape`），退役 `src/format.ts`/`src/format.d.ts`，按 `--contracts` 建议手写 `package.json#nudo.contracts` / `nudo.contractApiHashes`；
- `nudo check src/format.js --json` → exit 0，0 error / 0 warning；`nudo test src/format.js --json` → exit 0，case 全过；
- `nudo contract --lint src/format.js --json` → exit 0；`nudo contract --coverage --min-coverage 100 src/format.js --json` → 100%（`implicit: 0`）；`nudo contract --health --json` → `ok: true`、无诊断；
- `nudo export --format dts src/format.nudo.js --out types` → 生成 `types/format.d.ts`（`export declare function format`、默认导出、`export declare class Formatter` 与 `format(value: number): string`）。
- IDE 侧对应回归：`packages/lsp/src/__tests__/lsp-contract-completion.test.ts`（侧车契约形参 shape 驱动函数体内 `user.` 成员补全，含实现体未读取的契约字段）；`workspace/diagnostic`、契约 quickfix 见 P3.6/P3.7。

# 真实仓库 adoption 纵向切片：React（2026-12-19）

> 状态：已推进（2026-12-20：Vite/esbuild/SWC 工具链与 `nudo init` React/TSX 配方已落地；2026-12-21：显式 `--write-react-model` / `--project-env` opt-in 与 monaco demo/playground 采用探针已落地；组件返回面 unknown 等残余见下）。
> 后续全仓端到端结果与剩余边界见 [真实仓库端到端采用闭环（2026-12-20）](./2026-12-20-real-repo-adoption-closure.md)。
> 选定项目：[`suren-atoyan/monaco-react`](https://github.com/suren-atoyan/monaco-react)（`@monaco-editor/react`，React 19 组件库；本地发布包 4.7.0，源码树浅克隆 commit `93e129c`）。

## 范围与命令

目标不是只跑一个合成 fixture，而是沿真实 React 包走完整采用链路：

1. 对真实仓库源码树执行 `nudo check <repo>`；
2. 对消费者实际安装的发布产物 `dist/index.mjs` 执行 `check` / `test` / `contract` / `export --format dts`；
3. 将发现按「引擎 bug / 产品能力边界 / 采用成本」分类，能局部修复的先修并加回归。

## 结果（当前 HEAD + 本轮修复）

| 场景 | 结果 |
|---|---|
| 仓库根 `nudo check /tmp/.../monaco-react` | 36 个目标文件（`.js` / `.ts`）被分析；17 个 `.tsx` 源码与 `.jsx` 面不在目标集合 |
| `.tsx` 文件直接 check | exit 1，`nudo:path-not-target`（JSX 不是分析目标，既有产品边界；Babel 目标准入另行推进） |
| `.ts` barrel 导入同目录 `.tsx`（如 `src/Editor/index.ts` → `./Editor`） | `nudo:module-missing`：候选表只有 `.js/.mjs/.ts`，未探测 `.tsx` |
| 发布产物 `dist/index.mjs` check（修复前） | exit 1，5 errors：`react` 无 `memo/useState/useRef/useCallback/useEffect` 具名导出 |
| 发布产物 check（本轮修复后） | **exit 0，0 errors**；3 个 `nudo:unknown-inference` warning（React 组件返回面 `unknown`），3 个 info |
| 发布产物 `nudo test --json` | exit 0，13 functions / 32 cases / 0 errors |
| 发布产物 `nudo contract --json` | exit 0，13 个本地入口签名（组件返回面为 `unknown`） |
| 发布产物 `nudo export --format dts --json` | exit 0，`dtsValidity.ok=true` |
| 仓库根 `nudo check` 其他错误 | `playground/vite.config.ts` 模块装载期 `__dirname is not defined`（`nudo:module-throw`），config 里还有 `nudo:entry-may-throw` 假红候选 |

## 本轮已修复的真实 bug

`@types/react` 采用顶层 `export = React` + `declare namespace React { … }`。Harvester 之前只把 `export =` 当成包的 `default` 导出，丢掉了命名空间成员；包入口 JS 执行也因 CJS `module.exports = require(...)` 只得到 default，最终让所有 React 具名导入误报 `nudo:missing-export`。

修复：

- `harvest-package.ts`：`DtsFileScan` 记录 `hasExportEquals`（与 `export default` 区分）。
- `harvest-to-abs.ts`：包根与子路径的 `export = <对象/命名空间>` 在 `default` 之外，把对象公开值槽位补为具名导出（跳过 `default` / internal / symbol 槽）；`export default <对象>` 不提升成员。
- `abs-modules-graph.ts`：裸包 JS 入口执行得到 `cjsMain` 且无 named 时，合并声明面的具名成员；执行面优先。
- 回归：`harvest-package.test.ts`（`export = namespace` 与 `export default` 对照）、`abs-modules-graph.test.ts`（React-like CJS 包装包，named import + 运行结果 `"dts"`）。

## 简易 React 前端切片（2026-12-20）

新增独立示例 `examples/react-frontend/`（React 19 + TSX + Babel classic JSX runtime），用于区分“能直接跑”和“有精确组件签”：

| 配置 | `nudo check examples/react-frontend/src` |
|---|---|
| 直接使用真实 `react` + `@types/react`（不加 mock） | exit 0 / 0 errors / 2 warnings；`App`、`Counter` 均为 `unknown-inference`（hooks/JSX 无模型） |
| 加 `src/react.nudo.js` + `@nudo:mock-module "react"` | exit 0 / 0 errors / 0 warnings；`Counter` 推断 `{ type: "button", props: { type: "button", onClick: () => 1 }, children: [0] }`，`App` 推断嵌套元素树 |

结论：React 运行时/具名导入在 Babel 隐式接入后可运行（不再 missing-export）；但 hooks/JSX 直接分析只能是 unknown warning。按产品边界不把 React 模型内置 core，用一份普通 JS 的 `react.nudo.js` 宿主模型即可获得精确值；后续如需框架语义应走独立适配包/项目侧车。

## 仍需处理（按阻塞程度）

1. **`.tsx` / `.jsx` 目标准入**：已随 Babel 及 Vite/esbuild/SWC 工具链接入：有任一受支持工具链时允许 `.jsx/.tsx` 目标并扩展模块解析候选；无工具链时仍按旧边界排除。CLI / service / watch / LSP 使用共享 `isNudoTargetPathWithToolchain`（旧 `isNudoTargetPathWithBabel` 保留兼容）；`nudo-migrate verify` 同步接纳，migrate rewrite（plan/apply）仍有意拒绝 JSX。
2. **`.ts` 导入 `.tsx` 的模块解析**：受支持工具链项目已在模块解析候选表加入 `.tsx/.jsx`（含无扩展名 import）；无工具链时保持旧候选。dirty graph / watcher 走同一解析表，避免 `.tsx` 编辑后陈旧。
3. **React 组件返回面 unknown**：修复导入后 `React.createElement` / hooks 在 `@types/react` 的泛型返回上映射为 `unknown`；组件签名目前只能诚实报 warning，不能提供可用契约。运行时元素/框架语义应由独立适配包或宿主契约提供，不内置进 core。
4. **Vite 配置 `__dirname`**：`playground/vite.config.ts` 在引擎里按 ESM 装载时缺 `__dirname` 而报 `module-throw`；需要区分 config 的打包器上下文与普通 ESM 模块，或保持诊断但不把它当源码契约错误。

## 2026-12-20 后续（工具链与初始化配方）

- **Vite/esbuild/SWC 非 Babel 工具链**：`packages/service/src/toolchain/` 在无 Babel 配置时按 `vite.config.*` / `.swcrc` / 项目依赖探测工具链，调用项目内 SDK 转换 TS/JSX/TSX 并保留 ESM；`packages/service/src/source-toolchain.ts` 统一 Babel 优先的分派；`.tsx/.jsx` 目标准入与模块解析已统一到 `isNudoTargetPathWithToolchain`。
- **`nudo init` React/TSX 配方**：检测 `react` 依赖与 `.tsx/.jsx` 文件（有界扫描，跳过 `node_modules`/`dist`/`coverage`/`.git`，不排除 `build`），命名检测到的工具链并打印宿主模型 + `@nudo:mock-module "react"` 指引；无工具链时给出配置下一步。`--react` 可强制打印；默认只打印不写盘，显式 `--write-react-model <file>` 可写项目侧宿主模型模板，`--project-env <names>` 可维护 `nudo.env`。
- 仍保留：React 组件返回面 `unknown`（hooks/JSX 语义由项目侧宿主模型提供，core 不内置）；Vite 配置在 Node 引擎中的 `__dirname` 上下文边界；无工具链项目仍不接纳 `.tsx/.jsx`。

## 转译链修正

- JSX 在 Babel 项目中由项目 Babel 配置（如 `@babel/preset-react`）转换为普通调用；nudo core 不内置 JSX lowering 或 React 元素模型。
- nudo 在 service 层调用 Babel SDK 并隐式注入内部插件，同一棵 Babel AST 直接产出求值代码；不新增公开插件包。
- TS 类型声明在 nudo Route A 中被剥除、不保留；`export --format dts` 只投影 contract，不是原始 TS 声明回放。

## 结论

React 仓库的真实 adoption 不是单个解析 bug；本轮消除了 React 具名导入的确定假红（发布产物 check 从 5 errors → 0 errors），并保留诚实 unknown warning；后续 2026-12-20 已补齐 Vite/esbuild/SWC 非 Babel 工具链与 `nudo init` React/TSX 配方，`.tsx/.jsx` 在受支持工具链项目成为分析目标；hooks/JSX 返回面仍由项目侧宿主模型或独立适配层提供，不通过静默跳过 `.tsx` 或把 `unknown` 伪装成可执行契约来换取绿灯。

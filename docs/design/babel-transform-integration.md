# 工具链转译集成（Babel 优先 + Vite/esbuild/SWC）

> 状态：**现行**（2026-12-20：Babel SDK 隐式集成；Vite/esbuild/SWC 非 Babel 工具链适配器；单次 parse AST 共享、模块图依赖扫描前转换、静态资源/缓存边界；独立适配包后续）。
> 关联：[evaluation.md](./evaluation.md)、[limitations.md](./limitations.md)、[projection-support-matrix.md](./projection-support-matrix.md)。

## 1. 决策

nudo 不再要求在分析前自行完成所有语法转译；由 nudo **作为调用方**使用项目已有的转译工具配置（Babel 优先；无 Babel 配置时支持 Vite/esbuild/SWC）。在调用工具 SDK 时**隐式注入 nudo 内部集成**：先完成一次用户语法转换并产出最终依赖表/AST，再由 nudo 发射求值代码。nudo 只负责执行/求值，不二次解析原始源码，也不二次执行用户语法转换。

要点：

- 用户的原有构建链不变：nudo 不要求用户在生产构建里加入插件。
- 用户不需要感知 nudo 内部集成：只在 nudo 调用 Babel SDK 时自动追加内部插件/阶段；第一阶段只支持隐式注入，不导出插件 API，不发新包。
- API 稳定后再拆出独立包（例如未来 Babel / esbuild / SWC 适配包）；当前实现住在 `@nudojs/service` 内部。
- 目标是**配置一致**与**减少二次转译**，不是把求值代码产物交给外部构建后再丢回 nudo。
- `check` / `test` / `run` / `contract` 等产品面共用同一条转译链，而不是只有执行路径使用。

## 2. 转译链与边界

```text
源码（.js/.mjs/.cjs/.ts/.mts/.cts/.jsx/.tsx）
  → [有可发现 Babel 配置] service 分析入口先一次 parse 原源码（keepTs raw AST）
      ├─ 分析面：raw 树 clone + stripTypes 派生剥除 TS 的分析 AST（不再 parse）
      └─ 求值面：raw 树经 context / RunTranspiledOptions.rawAst 交给外部源编译器
  → 模块图在每个模块依赖扫描前：
      nudo 发现项目 Babel 配置（babel.config.* / .babelrc* / package.json#babel）
      → nudo 调用 Babel SDK，并隐式追加原源码事实插件
          - 有 rawAst：transformFromAstSync（Babel 不再二次 parse 原源码）
          - 无 rawAst（直接 runTranspiled / 非分析路径）：transformSync
      → Babel 按用户配置执行用户语法/JSX/TS 转换
      → 产出转换后 AST、原源码事实、转换后 AST 的最终静态依赖表（删除/改写/注入均反映）
  → 模块图按最终依赖表装载（静态资源说明符按外部/宿主资源跳过；新增 JS 依赖走同一 loader）
  → nudo 发射器在转换后 AST 上产出求值代码 + TranspileMeta（同作用域复用 prepared AST）
  → nudo 运行时执行求值代码（run / tryRunEval / 模块图依赖）
```

| 层 | 负责 |
|------|------|
| Babel / esbuild / SWC / 用户工具配置 | 语法解析、JSX/TS/decorator 等语法转换、用户项目已有配置 |
| nudo 内部集成 | 采集原源码事实、校验转换边界、在模块图扫描前取得转换后 AST 与最终依赖表；在转换后 AST 上调用 nudo AST 发射器，产出 `{ code, meta }` |
| nudo core | 接收已编译单元或自行 parse/emit（无 Babel 配置时的原有路径）；`parseSource` 可从共享 keepTs raw 树派分析 AST；运行时执行与 Abs 求值 |
| nudo service | 发现并加载工具配置、调用 SDK、隐式注入内部插件/阶段、共享 raw/prepared AST 提供器、编译/依赖缓存与回退 |
| 独立适配包（后续） | 等内部集成协议/ABI 稳定后再拆包；目前不发布、不对外导出 |

### 不变量

1. **分析 + 求值编译单次 parse / 单次 transform**：有 Babel 配置时，service 分析入口先 parse 一次原源码 `keepTs` raw AST（保留 TS/JSX/注释/start/end）；分析面在 core `parseSource` 中从该 raw 树 clone + stripTypes 派生剥除 TS 的 AST（不二次 parse）。模块图在依赖扫描前把 rawAST 交给 Babel `transformFromAstSync` 得到转换后 AST 与最终依赖表，并在同一分析作用域/求值调用链上复用该 AST 做后续 nudo 发射（不二次 Babel transform）；直接 `runTranspiled` 且无共享 rawAst 的路径仍由 Babel `transformSync` 自行 parse，保持既有回退行为。
2. **默认兼容**：没有可发现的 Babel 配置时，nudo 完全走原有 `parseSource → transpileModule → run` 路径，不额外 parse raw、不做 clone，行为与产物不变。
3. **隐式注入**：内部插件/阶段只由 nudo 调用 Babel SDK 时追加；第一阶段不提供用户手动注册的公共 API。
4. **只在 service 宿主启用**：配置发现、文件系统访问和 `@babel/core` 调用住在 `@nudojs/service`；`@nudojs/core` 只保留工具无关的内部源编译器钩子与可选 `rawAst`，不依赖 `@babel/core` 或文件系统。
5. **失败保持 fail-closed**：配置存在但 Babel 解析/转换/插件发射/边界检查失败时按模块求值失败处理（现有 fallback 观测与 gate 语义不变）；不得静默回退成“旧路径假装成功”。
6. **不保留 TS 声明**：nudo 的 Route A 在分析面剥除 TS 类型注解；不存在“保留原始 TS 声明供 dts 回放”的语义。`export --format dts` 只能输出由 nudo contract 推导出的声明投影，不能当作原始 TS 声明的保留或回放。
7. **模块语义优先**：调用 Babel 时传 `caller` 声明 `supportsStaticESM` 等能力，尽量阻止 preset 把 ESM 转成 CJS。若原源码含运行期 ESM 导出声明而转换后丢失（用户显式强制 ESM→CJS 等），或 import 声明丢失且转换结果新增了原源码没有的 `require` / `require.resolve` 调用（按 spec 与原源码计数比较），内部边界检查抛出清晰错误并保持 fail-closed；纯 CJS/script 源码配同一配置仍正常工作。
8. **配置缓存与失效**：编译缓存键至少包含源码、文件名、影响发射的转译选项、Babel 配置指纹与环境名；指纹包含已发现配置文件与 `partial.options.plugins/presets` 解析到的本地模块文件（`file.resolved`）的 `mtimeMs:size`。任一变更时清对应 require 缓存、重建 Babel ConfigItem，并失效编译/prepared 缓存及模块图依赖缓存（`AbsModuleCacheEntry` 与 `AbsModuleDepFingerprint` 都携带该指纹）。

## 3. 实现范围（Babel 优先 + Vite/esbuild/SWC）

- **配置发现**：按被分析文件名解析 Babel 配置；支持 `babel.config.*`、`.babelrc*`、`package.json` 的 `babel` 字段等 Babel 自身配置发现规则；未找到配置时进入非 Babel 工具链探测，仍无工具链则沿用原有路径。Babel 配置文件名（含 `.babelrc.*` 全列表）已纳入 watch/LSP 的项目配置失效面。
- **打包器配置文件上下文（D1=A）**：`vite.config.*` / `tsup.config.*` / `esbuild.config.*` 由打包器在 Node/CJS 包装上下文中加载；分析时自动并入内置 `node` env（`__dirname` / `__filename` 等可用），避免以纯 ESM 语境误报 `nudo:builtin-unknown` / `nudo:module-throw`。其他源文件不自动获得该 env。
- **非 Babel 工具链（Vite/esbuild/tsup/SWC）**：无 Babel 配置时按 `vite.config.*` / `tsup.config.*` / `.swcrc` / 项目 `package.json` 依赖（`vite` / `esbuild` / `tsup` / `@swc/core`）探测；`tsup` 项目按 esbuild 工具链处理。esbuild SDK 只从项目目录树内解析，依次尝试直接 `esbuild`、`vite` 包位置、`tsup` 包位置（不回退全局/NODE_PATH）。esbuild/Vite/tsup 用 `transformSync` 并强制 `format: "esm"`；SWC 合并 `.swcrc`、按扩展名推断 parser、强制 `module.type: "es6"`。`prepareNonBabelModule` 在模块图依赖扫描前转换并产出 prepared AST/最终依赖表，`compileWithNonBabel` 复用同一转换结果并做既有边界检查；配置/包版本/环境变化使缓存失效；SDK 缺失或转换失败 fail-closed。
- **JSX / TSX 目标准入**：没有受支持工具链时 `.jsx/.tsx` 仍按旧边界排除；发现适用 Babel 配置或 Vite/esbuild/tsup/SWC 工具链后，`isNudoTargetPathWithToolchain` 允许它们作为分析目标，模块解析候选表在这些项目里额外探测 `.tsx/.jsx`（包括 `.ts` 中的无扩展名 import）。CLI、service 目标收集、watch、LSP（诊断/hover/导航/agent/emit 门禁）与 `nudo-migrate verify` 已同步使用 toolchain-aware 目标准入（旧 `isNudoTargetPathWithBabel` 保留为兼容包装）；`nudo-migrate` 的 rewrite（plan/apply）仍有意拒绝 `.tsx/.jsx`（`migrate:unsupported-jsx`），不负责 JSX 转换。
- **共享 raw AST（单次 parse）**：service 新增内部共享作用域（`analysis-source-ast.ts`）；分析入口（`analyzeFileUncachedInner`、依赖模块图 `evalAbsModuleGraph`）在发现 Babel 配置时解析一次 `keepTs` raw AST，core `parseSource` 从同源 raw 树 clone + stripTypes 派生分析 AST；`tryRunEval` / 模块图求值通过 `RunTranspiledOptions.rawAst` 把 raw AST 传到 `SourceCompileContext.rawAst`。无 Babel 配置时零额外 parse/clone。
- **SDK 调用与两阶段分工**：使用 `@babel/core` 的 `loadPartialConfigSync` 读取项目配置。`prepareBabelModule` 在模块图依赖扫描前运行 Babel（`ast: true`, `code: false`，有 `rawAst` 时用 `transformFromAstSync(rawAst, source, …)`，无 `rawAst` 时用 `transformSync(source, …)`），产出转换后 AST、原源码事实和最终静态依赖表；`compileWithBabel` 再对该 AST 做边界检查并调 core `transpileFileWithMeta` 产出 `{ code, meta }`。Babel 默认 `cloneInputAst` 不改写共享 raw 树；prepared AST 在分析作用域内复用，不二次 transform。`compileWithBabel` 的编译缓存仍按源码/选项/配置指纹复用。
- **内部插件**：nudo 只隐式追加原源码事实插件（在 `Program` 进入时采集运行期 ESM import/export 数、静态依赖、`import.meta`）。边界检查和依赖收集不再依赖 Babel `post` 阶段的 `metadata.nudo` ABI；它们直接读取转换后 AST，并保留转换后 AST 的静态依赖表（与 core `collectDependencySpecsWithMode` 同源）。
- **转换后最终依赖表进入模块图**：删除/改写/注入的依赖都以 Babel 转换后 AST 的最终依赖表为准。JSX runtime、`@babel/runtime/helpers/*`、`core-js`、用户插件注入的任意 import/require 与原始 import/re-export 走同一 `evalDep` / loader / 深度 / 缓存与 issues，并参与 `localDeps`/子树内容指纹；模块图后处理（missing-export、星号歧义、导出桥、mock 作用域、绑定投影）优先使用转换后 AST。无 Babel 配置路径仍按原源码依赖扫描。`modules` 表的依赖解析器（Symbol 键）保留给直接 `runTranspiled` 或编译期才出现的晚到依赖；没有解析器或新增依赖无法解析时仍显式 fail-closed。
- **静态资源策略**：相对/裸说明符按扩展名识别的 CSS/预处理器、图片、字体、音视频、wasm 等以外部/宿主资源跳过——不解析为 JS、不报 missing/unreadable、不进入 `localDeps`/依赖指纹。Babel 已删除的资源 import 不会出现在最终依赖表；转换后仍保留的资源 import 由该策略兜底（不把“跳过所有副作用 import”泛化，JS side-effect import 仍正常装载）。
- **插件/预设失效**：`partial.options.plugins/presets` 中解析到的本地插件/预设文件（`file.resolved`）与配置文件一起纳入 `mtimeMs:size` 指纹；变更时清 require 缓存、必要时重建 `ConfigItem` 使 JSON/package.json 配置下也加载新模块，并使编译/prepared 缓存及模块图依赖缓存失效。
- **core 接口**：`runTranspiledInner` 在调用 `transpileModule` 前询问内部注册的源编译器钩子；钩子返回 `{ code, meta }` 时跳过 parse/emit，直接进入现有 host 运行装配。`rawAst` 不进入 `runTranspiledOptionsMemoKey`（同 source 等价）。
- **跳过范围**：`node_modules` 路径、无文件名的内存源不走 Babel 配置发现（保持原有 core 路径）；JSON / `.d.ts` 等非分析源不进入该路径；静态资源扩展名的模块依赖按外部资源跳过（不当作 JS 源解析）。
- **缓存与边界检查**：service 内部有界 LRU 缓存编译结果、prepared AST（WeakRef 值，强引用限当前分析作用域/调用链）和最终依赖表；含 `skips` / `@nudo:replace` / `@nudo:as` / `@nudo:opaque` 目标表的复杂注入选项时保守不缓存编译结果，避免把不同 Abs/语句区间的产物串用。模块图 `absModuleCache` 条目及其传递依赖指纹包含 Babel 配置指纹，配置/插件变化即使模块源码/stat 未变也会失效重算。边界检查规则见 §2 不变量 7。

- **Vite 插件依赖监视与 HMR（P4.3）**：分析侧读取的侧车、path-env 模板、项目 `package.json` 与 `@nudo:` 加载模块经 `addWatchFile` 进入 Rollup/Vite watch；dev 模式 `hotUpdate`（Vite 6+）与 `handleHotUpdate`（Vite 5）把这些非运行时文件变更映射回受影响源模块重新 transform（普通运行时模块 HMR 仍由 Vite 处理）；依赖反向表在 `buildStart` / config 解析清空、跨 `watchChange` 保留；宿主上下文没有 `addWatchFile` 时安全跳过。
- **React / TSX 采用要点（2026-12-20/21）**：`@types/react` 的 `export = React` + `declare namespace React` 由 harvester 记录 `hasExportEquals`，`harvest-to-abs` 在 `default` 外把命名空间公开值槽补为具名导出（`export default <对象>` 不提升成员）；`abs-modules-graph` 对 CJS 裸包执行入口无 named 时合并声明面具名成员（执行面优先）⇒ React 具名导入不再误报 `nudo:missing-export`。组件返回面在 hooks/JSX 无模型时诚实报 `nudo:unknown-inference`（**产品边界**：core 不内置 React/元素模型；项目侧宿主模型 `react.nudo.js` + `@nudo:mock-module "react"` 可给精确值）。`nudo init` 检测 React/JSX 信号并打印工具链感知配方（`--react`、`--write-react-model <file>`、`--project-env <names>`）。Vite 配置在 ESM 分析上下文缺 `__dirname` 的边界见 [未闭环事项](./plans/2026-12-24-open-tasks-reapproval.md) D1。

暂不在当前范围：

- 独立 npm 包与对外插件 API（Babel 与 Vite/esbuild/SWC 适配器当前均在 `@nudojs/service` 内部）；
- React/Preact 等框架元素语义模型（运行时/框架语义由独立适配包或宿主契约提供，core 只执行已转换的普通调用）；
- 插件/预设内部再动态 require 的嵌套本地模块跟踪，以及宿主仅调用清缓存、不经过指纹检查时的 Babel 描述项重建；
- 被 Babel 改写/生成并丢失原始区间的指令的完整位置映射（当前显式 fail-closed）；
- 由 bundler 转换、但不在 Babel 阶段改变的资源语义（如 CSS modules 的导出对象或图片 URL）：当前按外部资源跳过，不建模其值。

## 4. 关键取舍

### 4.1 为什么不再次调用 nudo parser

nudo 内部集成拿到的是 Babel 已经解析并按用户配置转换完成的 `File` AST。若再调用 `parseSource` 或重新解析 Babel 生成的字符串，会重新引入二次 parse/转换，并让两套语法转换结果不一致。因此转换完成后直接对最终 AST 调用 core 的 AST 发射入口（`transpileFileWithMeta`）；模块图预扫描得到的最终依赖表和 prepared AST 在同一次分析中复用。

### 4.2 为什么不是外部先编译后交给 nudo `run`

外部预编译需要用户额外配置构建步骤，且无法保证 nudo 调用时的选项、注入表、模块图和源位置一致。由 nudo 调用 Babel SDK：

- 能复用用户项目配置但不需要用户感知插件；
- 能按 nudo 当前模式（`exec` / `analyze`）、mock/env 注入和预算选项编译；
- `check` / `test` / `run` 共用同一套编译缓存与模块图求值路径。

### 4.3 为什么 TS 声明不是保留层

nudo 分析面不保留 TS 声明；TypeScript 只作为 Babel 转换输入，转换后的普通 JS AST 才进入 nudo 发射器。任何 dts 输出都是 nudo contract 的投影，不是原始 TS 声明回放。因此 Babel 链路不需要为 dts 额外保留 TS AST；原始源码仅用于指令注释、源位置和诊断映射。

### 4.4 源位置与指令

Babel 转换后的保留节点通常保留原始 `start/end`/`loc`（TS 注解剥除、JSX 属性/子表达式等场景下指令仍可命中）；新生成的节点可能没有位置。nudo 指令注释仍从原始源码/注释抽取；nudo 在发射前用与 core 转译面同口径的规则校验所有 `@nudo:replace` / `@nudo:as` / `@nudo:opaque` 目标：仍可匹配的继续生效；被 Babel 改写/移除导致无法匹配的（例如 TS `enum` 转成新语句）显式抛错 fail-closed，不再静默失效。完整支持需要转换阶段维护显式位置映射，本轮未做。

## 5. 验证锚点

- 无 Babel 配置：直接 `runTranspiled` / `analyzeFile` 输出与之前一致，且不产生 raw AST parse/clone。
- 有 Babel 配置（TS / JSX / 自定义插件）：`runTranspiled` / `analyzeFile` 使用 Babel 编译结果；service 分析入口一次 raw parse，分析面派生剥除 AST，Babel 经 `transformFromAstSync` 消费共享 raw AST（不二次 parse，raw 输入树不被改写）。
- Babel 配置转换失败、强制 ESM→CJS、不可匹配的行内指令、没有模块图解析器时的新增依赖或解析失败的新增依赖：按原有 module 失败/回落路径 fail-closed，不能静默成功或伪装 exact。
- **前置转换（模块图扫描前）**：Babel 删除的 `import "./style.css"` / CSS module default import 不进入模块图依赖表、不产生 CSS 解析/缺失诊断；转换后仍保留的 CSS/图片/字体等资源 import 被跳过；Babel 改写的 import 名称不会按原源码误报 `missing-export`，绑定投影读取转换后 AST；一次 `tryEvalCall`/分析内每个源文件只触发一次 Babel transform（模块图预转换 AST 供 nudo 发射复用）。
- Babel 配置/插件文件变化（源码与 stat 未变）同时使 prepared/编译缓存与 `absModuleCache` 条目/子树指纹失效，返回到新插件结果。
- Babel 注入依赖（自动 JSX runtime、`@babel/runtime` helpers、`core-js`、自定义插件注入的其他 import/require）：在模块图求值路径自动装载入当前 modules 表并参与依赖指纹/缓存重放；依赖模块内注入的依赖同样递归装载。
- 插件为隐式注入：用户 Babel 配置未注册 nudo 插件时仍能工作；插件不增加公共包出口。
- `.tsx/.jsx` 目标准入：无受支持工具链时 CLI/LSP/migrate verify 均拒绝；有 Babel 或 Vite/esbuild/tsup/SWC 工具链时接受；migrate rewrite 仍拒绝 JSX。
- 非 Babel 工具链（Vite/esbuild/tsup/SWC）：`toolchain-transform.test.ts` 覆盖 `.tsx` 目标准入、无扩展名 `.tsx` 解析、配置/版本缓存失效、注入 runtime 依赖解析与无解析器 fail-closed、SDK 缺失/转换失败 fail-closed、`tsup.config.*` / `tsup` 依赖探测与经 tsup 包位置解析 esbuild；Babel 配置存在时仍优先走 Babel。

## 6. 后续拆分条件

等以下条件满足后再拆独立包：

1. 内部集成协议、prepared 转换缓存键/作用域契约和错误边界在一段时间使用中稳定；
2. esbuild / SWC 适配器能共用同一套“已编译单元/prepared 依赖”接口，而不是把 Babel 细节泄漏进 core；
3. 独立包发布不会把 `@babel/core` 变成 core 或普通 JavaScript 用户的强制依赖（适配器作为可选依赖）。

在那之前，Babel 集成保持 service 内部实现，不进入 `@nudojs/core` / `@nudojs/service` 的公共 API 快照。

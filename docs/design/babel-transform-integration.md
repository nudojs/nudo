# 工具链转译集成（Babel 先行）

> 状态：**现行**（Phase 1：Babel SDK 隐式插件接入；2026-12-20 补齐单次 parse AST 共享与配置边界硬化；esbuild / SWC 后续）。
> 关联：[React adoption 切片](./plans/2026-12-19-react-adoption-slice.md)、[evaluation.md](./evaluation.md)、[limitations.md](./limitations.md)。

## 1. 决策

nudo 不再要求在分析前自行完成所有语法转译；由 nudo **作为调用方**使用项目已有的转译工具配置（先支持 Babel），在调用工具 SDK 时**隐式注入 nudo 内部插件**。插件在同一次 parse / transform 中直接产出 nudo 求值代码，nudo 只负责执行/求值，不二次解析源码，也不二次执行用户语法转换。

要点：

- 用户的原有构建链不变：nudo 不要求用户在生产构建里加入插件。
- 用户不需要感知 nudo 插件：插件由 nudo 在调用 Babel SDK 时自动追加；第一阶段只支持隐式注入，不导出插件 API，不发新包。
- API 稳定后再拆出独立包（例如未来 Babel / esbuild / SWC 适配包）；当前实现住在 `@nudojs/service` 内部。
- 目标是**配置一致**与**减少二次转译**，不是把求值代码产物交给外部构建后再丢回 nudo。
- `check` / `test` / `run` / `contract` 等产品面共用同一条转译链，而不是只有执行路径使用。

## 2. 转译链与边界

```text
源码（.js/.mjs/.cjs/.ts/.mts/.cts/.jsx/.tsx）
  → [有可发现 Babel 配置] service 分析入口先一次 parse 原源码（keepTs raw AST）
      ├─ 分析面：raw 树 clone + stripTypes 派生剥除 TS 的分析 AST（不再 parse）
      └─ 求值面：raw 树经 context / RunTranspiledOptions.rawAst 交给外部源编译器
  → nudo 发现项目 Babel 配置（babel.config.* / .babelrc* / package.json#babel）
  → nudo 调用 Babel SDK，并隐式追加内部 nudo 插件
      - 有 rawAst：transformFromAstSync（Babel 不再二次 parse 原源码）
      - 无 rawAst（直接 runTranspiled / 非分析路径）：transformSync
  → Babel 按用户配置执行用户语法/JSX/TS 转换
  → nudo 插件在最终 AST 上调用 core 发射器，直接把 AST 发射为 nudo 求值代码 + TranspileMeta
  → nudo 运行时执行求值代码（run / tryRunEval / 模块图依赖）
```

| 层 | 负责 |
|------|------|
| Babel / esbuild / SWC / 用户工具配置 | 语法解析、JSX/TS/decorator 等语法转换、用户项目已有配置 |
| nudo 内部插件 | 采集原源码事实、校验转换边界；在工具已处理的最终 AST 上调用 nudo AST 发射器，产出 `{ code, meta }` |
| nudo core | 接收已编译单元或自行 parse/emit（无 Babel 配置时的原有路径）；`parseSource` 可从共享 keepTs raw 树派分析 AST；运行时执行与 Abs 求值 |
| nudo service | 发现并加载工具配置、调用 SDK、隐式注入插件、共享 raw AST 提供器、编译缓存与回退 |
| 独立适配包（后续） | 等内部插件协议/ABI 稳定后再拆包；目前不发布、不对外导出 |

### 不变量

1. **分析 + 求值编译单次 parse**：有 Babel 配置时，service 分析入口先 parse 一次原源码 `keepTs` raw AST（保留 TS/JSX/注释/start/end）；分析面在 core `parseSource` 中从该 raw 树 clone + stripTypes 派生剥除 TS 的 AST（不二次 parse），求值面把 raw 树经 `SourceCompileContext.rawAst` 交给 Babel `transformFromAstSync`。插件直接消费最终 `File` AST，不把生成后的 JS 字符串再交给 nudo parser。直接 `runTranspiled` 且无共享 rawAst 的路径仍由 Babel `transformSync` 自行 parse，保持既有回退行为。
2. **默认兼容**：没有可发现的 Babel 配置时，nudo 完全走原有 `parseSource → transpileModule → run` 路径，不额外 parse raw、不做 clone，行为与产物不变。
3. **插件隐式注入**：插件只由 nudo 调用 Babel SDK 时追加；第一阶段不提供用户手动注册插件的公共 API。
4. **只在 service 宿主启用**：配置发现、文件系统访问和 `@babel/core` 调用住在 `@nudojs/service`；`@nudojs/core` 只保留工具无关的内部源编译器钩子与可选 `rawAst`，不依赖 `@babel/core` 或文件系统。
5. **失败保持 fail-closed**：配置存在但 Babel 解析/转换/插件发射/边界检查失败时按模块求值失败处理（现有 fallback 观测与 gate 语义不变）；不得静默回退成“旧路径假装成功”。
6. **不保留 TS 声明**：nudo 的 Route A 在分析面剥除 TS 类型注解；不存在“保留原始 TS 声明供 dts 回放”的语义。`export --format dts` 只能输出由 nudo contract 推导出的声明投影，不能当作原始 TS 声明的保留或回放。
7. **模块语义优先**：调用 Babel 时传 `caller` 声明 `supportsStaticESM` 等能力，尽量阻止 preset 把 ESM 转成 CJS。若原源码含运行期 ESM 声明而转换后 ESM 声明减少/丢失（用户显式强制 ESM→CJS、删除 `import.meta` 等），内部插件在 `post` 阶段抛出清晰错误并保持 fail-closed；纯 CJS/script 源码配同一配置仍正常工作。
8. **配置缓存与失效**：编译缓存键至少包含源码、文件名、影响发射的转译选项、Babel 配置指纹与环境名；指纹包含已发现配置文件与 `partial.options.plugins/presets` 解析到的本地模块文件（`file.resolved`）的 `mtimeMs:size`。任一变更时清对应 require 缓存、重建 Babel ConfigItem 并失效编译缓存。

## 3. 第一阶段实现范围（Babel）

- **配置发现**：按被分析文件名解析 Babel 配置；支持 `babel.config.*`、`.babelrc*`、`package.json` 的 `babel` 字段等 Babel 自身配置发现规则；未找到配置时返回“无 Babel 编译”，沿用原有路径。Babel 配置文件名（含 `.babelrc.*` 全列表）已纳入 watch/LSP 的项目配置失效面。
- **JSX / TSX 目标准入**：没有 Babel 配置时 `.jsx/.tsx` 仍按旧边界排除；发现适用 Babel 配置后，`isNudoTargetPathWithBabel` 允许它们作为分析目标，模块解析候选表在这些项目里额外探测 `.tsx/.jsx`（包括 `.ts` 中的无扩展名 import）。CLI、service 目标收集、watch、LSP（诊断/hover/导航/agent/emit 门禁）与 `nudo-migrate verify` 已同步使用 Babel-aware 目标准入；`nudo-migrate` 的 rewrite（plan/apply）仍有意拒绝 `.tsx/.jsx`（`migrate:unsupported-jsx`），不负责 JSX 转换。
- **共享 raw AST（单次 parse）**：service 新增内部共享作用域（`analysis-source-ast.ts`）；分析入口（`analyzeFileUncachedInner`、依赖模块图 `evalAbsModuleGraph`）在发现 Babel 配置时解析一次 `keepTs` raw AST，core `parseSource` 从同源 raw 树 clone + stripTypes 派生分析 AST；`tryRunEval` / 模块图求值通过 `RunTranspiledOptions.rawAst` 把 raw AST 传到 `SourceCompileContext.rawAst`。无 Babel 配置时零额外 parse/clone。
- **SDK 调用**：使用 `@babel/core` 的 `loadPartialConfigSync` 读取项目配置；有 `rawAst` 时用 `transformFromAstSync(rawAst, source, …)`，无 `rawAst` 时用 `transformSync(source, …)`（`ast: true`, `code: false`，追加内部 nudo 插件）。`code: false` 表示不让 Babel 生成普通 JS 输出，只产出 nudo 插件写入 `metadata` 的求值单元。Babel 默认 `cloneInputAst` 不改写共享 raw 树。
- **内部插件**：第一个插件在 `Program` 进入时采集原源码事实（运行期 ESM 声明、静态依赖、`import.meta`）；发射插件在 `post(file)` 阶段对用户转换后的 AST 做边界检查、收集转换后 AST 的静态依赖（ESM import/re-export 与静态 `require` / `require.resolve`），再调用 core 内部 `transpileFileWithMeta`，把 `{ code, meta, injectedDependencies }` 写入 `file.metadata.nudo`（带内部 ABI 版本）。
- **转换后新增依赖的模块图接入**：相对原源码依赖新增的条目（例如 `@babel/preset-react` `runtime: "automatic"` 注入的 `<importSource>/jsx-runtime`、`@babel/plugin-transform-runtime` 注入的 `@babel/runtime/helpers/*`、`core-js` polyfill import、用户插件注入的任意 import / 静态 require）不再要求源码显式导入。service 模块图把依赖解析器挂在 `modules` 表的 Symbol 键上（`module-dependency-resolver.ts`；字符串枚举/查表不可见，可枚举以便浅拷贝保留，手工合并函数显式继承）；`runTranspiledInner` 把它传给源编译钩子；Babel 编译（含编译缓存命中）时按当前入口/宿主的 `modules` 表解析这些新增依赖：相对依赖走同一 `evalDep` / loader / 深度 / 缓存与 issues，裸包走同一包入口执行 + harvest 回落，并推入当前模块的 `localDeps` 参与子树内容指纹。新依赖进入模块表后与原始依赖同口径处理，模块图中同时记录 issues / byPath。没有模块图解析器（如直接 `runTranspiled` 且无 modules）或新增依赖无法解析时仍显式 fail-closed。
- **保守边界检查（`guards.ts`）**：
  - 原源码含运行期 ESM 而转换后 ESM 丢失/减少（强制 ESM→CJS）⇒ fail-closed；
  - 转换后 AST 的静态依赖会被收集并交给模块图解析器装载；无解析器或无法解析时 fail-closed，不静默求值成 unknown；
  - `@nudo:replace` / `@nudo:as` / `@nudo:opaque` 的目标节点在转换后仍按原区间可匹配则继续生效；被重写/生成且无法匹配的已标注指令 ⇒ 抛出点名指令与区间的错误 fail-closed，不静默失效。
- **插件/预设失效**：`partial.options.plugins/presets` 中解析到的本地插件/预设文件（`file.resolved`）与配置文件一起纳入 `mtimeMs:size` 指纹；变更时清 require 缓存、必要时重建 `ConfigItem` 使 JSON/package.json 配置下也加载新模块，并使编译缓存失效。
- **core 接口**：`runTranspiledInner` 在调用 `transpileModule` 前询问内部注册的源编译器钩子；钩子返回 `{ code, meta }` 时跳过 parse/emit，直接进入现有 host 运行装配。`rawAst` 不进入 `runTranspiledOptionsMemoKey`（同 source 等价）。
- **跳过范围**：`node_modules` 路径、无文件名的内存源不走 Babel 配置发现（保持原有 core 路径）；JSON / `.d.ts` 等非分析源不进入该路径。
- **缓存**：service 内部有界 LRU 缓存编译结果；含 `skips` / `@nudo:replace` / `@nudo:as` / `@nudo:opaque` 目标表的复杂注入选项时保守不缓存，避免把不同 Abs/语句区间的产物串用。

暂不在第一阶段：

- esbuild / SWC 插件；
- 独立 npm 包与对外插件 API；
- React/Preact 等框架元素语义模型（运行时/框架语义由独立适配包或宿主契约提供，core 只执行 Babel 已转换的普通调用）；
- 转换过程中**删除/改写**原源码已有导入时，初始模块图仍按原源码依赖尝试装载（可能多加载旧依赖或保留旧依赖 diagnostic）；新增注入依赖已由模块图解析器接入，完整以转换后依赖表替换初始图需把转换前置到模块图依赖扫描前；
- 插件/预设内部再动态 require 的嵌套本地模块跟踪，以及宿主仅调用清缓存、不经过指纹检查时的 Babel 描述项重建；
- 被 Babel 改写/生成并丢失原始区间的指令的完整位置映射（当前显式 fail-closed）。

## 4. 关键取舍

### 4.1 为什么插件不调用 nudo parser 再解析

nudo 插件拿到的是 Babel 已经解析并按用户配置转换完成的 `File` AST。若再调用 `parseSource` 或重新解析 Babel 生成的字符串，会重新引入二次 parse/转换，并让两套语法转换结果不一致。因此插件直接调用 core 的 AST 发射入口（`transpileFileWithMeta`）。

### 4.2 为什么不是外部先编译后交给 nudo `run`

外部预编译需要用户额外配置构建步骤，且无法保证 nudo 调用时的选项、注入表、模块图和源位置一致。由 nudo 调用 Babel SDK：

- 能复用用户项目配置但不需要用户感知插件；
- 能按 nudo 当前模式（`exec` / `analyze`）、mock/env 注入和预算选项编译；
- `check` / `test` / `run` 共用同一套编译缓存与模块图求值路径。

### 4.3 为什么 TS 声明不是保留层

nudo 分析面不保留 TS 声明；TypeScript 只作为 Babel 转换输入，转换后的普通 JS AST 才进入 nudo 发射器。任何 dts 输出都是 nudo contract 的投影，不是原始 TS 声明回放。因此 Babel 链路不需要为 dts 额外保留 TS AST；原始源码仅用于指令注释、源位置和诊断映射。

### 4.4 源位置与指令

Babel 转换后的保留节点通常保留原始 `start/end`/`loc`（TS 注解剥除、JSX 属性/子表达式等场景下指令仍可命中）；新生成的节点可能没有位置。nudo 指令注释仍从原始源码/注释抽取；内部插件在 `post` 阶段用与 core 转译面同口径的规则校验所有 `@nudo:replace` / `@nudo:as` / `@nudo:opaque` 目标：仍可匹配的继续生效；被 Babel 改写/移除导致无法匹配的（例如 TS `enum` 转成新语句）显式抛错 fail-closed，不再静默失效。完整支持需要插件在转换阶段维护显式位置映射，本轮未做。

## 5. 验证锚点

- 无 Babel 配置：直接 `runTranspiled` / `analyzeFile` 输出与之前一致，且不产生 raw AST parse/clone。
- 有 Babel 配置（TS / JSX / 自定义插件）：`runTranspiled` / `analyzeFile` 使用 Babel 编译结果；service 分析入口一次 raw parse，分析面派生剥除 AST，Babel 经 `transformFromAstSync` 消费共享 raw AST（不二次 parse 源码，raw 输入树不被改写）。
- Babel 配置转换失败、强制 ESM→CJS、不可匹配的行内指令、没有模块图解析器时的新增依赖或解析失败的新增依赖：按原有 module 失败/回落路径 fail-closed，不能静默成功或伪装 exact。
- Babel 注入依赖（自动 JSX runtime、`@babel/runtime` helpers、`core-js`、自定义插件注入的其他 import/require）：在模块图求值路径自动装载入当前 modules 表并参与依赖指纹/缓存重放；依赖模块内注入的依赖同样递归装载。
- 插件为隐式注入：用户 Babel 配置未注册 nudo 插件时仍能工作；插件不增加公共包出口。
- 配置指纹变化：修改已发现 Babel 配置文件或本地 plugin/preset 文件后重新编译，不命中旧缓存。
- `.tsx/.jsx` 目标准入：无配置时 CLI/LSP/migrate verify 均拒绝；有 Babel 配置时 CLI/LSP/migrate verify 接受；migrate rewrite 仍拒绝 JSX。

## 6. 后续拆分条件

等以下条件满足后再拆独立包：

1. 插件上下文、`metadata.nudo` ABI、编译缓存键和错误边界在一段时间使用中稳定；
2. esbuild / SWC 适配器能共用同一套“已编译单元”接口，而不是把 Babel 细节泄漏进 core；
3. 独立包发布不会把 `@babel/core` 变成 core 或普通 JavaScript 用户的强制依赖（适配器作为可选依赖）。

在那之前，Babel 插件保持 service 内部实现，不进入 `@nudojs/core` / `@nudojs/service` 的公共 API 快照。

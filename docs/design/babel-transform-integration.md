# 工具链转译集成（Babel 先行）

> 状态：**现行**（Phase 1：Babel SDK 隐式插件接入；esbuild / SWC 后续）。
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
源码（.js/.mjs/.cjs/.ts/.mts/.cts，后续可扩展到 JSX 目标）
  → nudo 发现项目 Babel 配置（babel.config.* / .babelrc* / package.json#babel）
  → nudo 调用 Babel SDK，并隐式追加内部 nudo 插件
  → Babel 按用户配置 parse + 执行用户语法/JSX/TS 转换
  → nudo 插件在最终 AST 上调用 core 发射器，直接把 AST 发射为 nudo 求值代码 + TranspileMeta
  → nudo 运行时执行求值代码（run / tryRunEval / 模块图依赖）
```

### 归属

| 层 | 负责 |
|------|------|
| Babel / esbuild / SWC / 用户工具配置 | 语法解析、JSX/TS/decorator 等语法转换、用户项目已有配置 |
| nudo 内部插件 | 在工具已处理的最终 AST 上调用 nudo AST 发射器，产出 `{ code, meta }` |
| nudo core | 接收已编译单元或自行 parse/emit（无 Babel 配置时的原有路径）；运行时执行与 Abs 求值 |
| nudo service | 发现并加载工具配置、调用 SDK、隐式注入插件、编译缓存与回退 |
| 独立适配包（后续） | 等内部插件协议/ABI 稳定后再拆包；目前不发布、不对外导出 |

### 不变量

1. **求值编译单次 parse**：Babel 是求值代码语法解析与用户转换的唯一入口；nudo 插件直接消费最终 `File` AST，不把生成后的 JS 字符串再交给 nudo parser。service 分析面为指令抽取 / 函数入口扫描仍会读取原源码 AST（分析面需要；后续可扩展为共享 Babel AST/元数据，不在本轮求值链重复 parse 范围内）。
2. **默认兼容**：没有可发现的 Babel 配置时，nudo 完全走原有 `parseSource → transpileModule → run` 路径，行为与产物不变。
3. **插件隐式注入**：插件只由 nudo 调用 Babel SDK 时追加；第一阶段不提供用户手动注册插件的公共 API。
4. **只在 service 宿主启用**：配置发现、文件系统访问和 `@babel/core` 调用住在 `@nudojs/service`；`@nudojs/core` 只保留工具无关的内部源编译器钩子，不依赖 `@babel/core` 或文件系统。
5. **失败保持 fail-closed**：配置存在但 Babel 解析/转换/插件发射失败时按模块求值失败处理（现有 fallback 观测与 gate 语义不变）；不得静默回退成“旧路径假装成功”。
6. **不保留 TS 声明**：nudo 的 Route A 在分析面剥除 TS 类型注解；不存在“保留原始 TS 声明供 dts 回放”的语义。`export --format dts` 只能输出由 nudo contract 推导出的声明投影，不能当作原始 TS 声明的保留或回放。
7. **模块语义优先**：调用 Babel 时传 `caller` 声明 `supportsStaticESM` 等能力，尽量阻止 preset 把 ESM 转成 CJS（转成 CJS 会丢失 nudo 的静态 import/live-binding 语义）；用户显式强制模块转换的配置属于未支持边界。
8. **配置缓存与失效**：编译缓存键至少包含源码、文件名、影响发射的转译选项、Babel 配置指纹与环境名；已发现的配置文件变更必须使缓存失效。

## 3. 第一阶段实现范围（Babel）

- **配置发现**：按被分析文件名解析 Babel 配置；支持 `babel.config.*`、`.babelrc*`、`package.json` 的 `babel` 字段等 Babel 自身配置发现规则；未找到配置时返回“无 Babel 编译”，沿用原有路径。
- **JSX / TSX 目标准入**：没有 Babel 配置时 `.jsx/.tsx` 仍按旧边界排除；发现适用 Babel 配置后，`isNudoTargetPathWithBabel` 允许它们作为分析目标，模块解析候选表在这些项目里额外探测 `.tsx/.jsx`（包括 `.ts` 中的无扩展名 import）。
- **SDK 调用**：使用 `@babel/core` 的 `loadPartialConfigSync` 读取项目配置，再用 `transformSync`（`ast: true`, `code: false`，追加内部 nudo 插件）执行。`code: false` 表示不让 Babel 生成普通 JS 输出，只产出 nudo 插件写入 `metadata` 的求值单元。
- **内部插件**：Babel 插件生命周期 `post(file)` 中，对用户转换后的 `file.ast` 调用 core 内部 `transpileFileWithMeta`，得到 `{ code, meta }` 写入 `file.metadata.nudo`（带内部 ABI 版本）。
- **core 接口**：`runTranspiledInner` 在调用 `transpileModule` 前询问内部注册的源编译器钩子；钩子返回 `{ code, meta }` 时跳过 parse/emit，直接进入现有 host 运行装配。
- **跳过范围**：`node_modules` 路径、无文件名的内存源不走 Babel 配置发现（保持原有 core 路径）；JSON / `.d.ts` 等非分析源不进入该路径。
- **缓存**：service 内部有界 LRU 缓存编译结果；含 `skips` / `@nudo:replace` / `@nudo:as` / `@nudo:opaque` 目标表的复杂注入选项时保守不缓存，避免把不同 Abs/语句区间的产物串用。

暂不在第一阶段：

- esbuild / SWC 插件；
- 独立 npm 包与对外插件 API；
- React/Preact 等框架元素语义模型（运行时/框架语义由独立适配包或宿主契约提供，core 只执行 Babel 已转换的普通调用）；
- Babel 配置热重载：已发现 `babel.config.*` / `.babelrc*` 配置的变更按 stat 指纹失效并清理 CJS require 缓存；配置文件名本身已纳入 watch/LSP 的项目配置失效面（清会话缓存与 Babel 编译缓存）。插件/预设模块文件本身的变更仍依赖重启或宿主清缓存，新增/删除配置文件在具备 watch 失效的宿主中触发全量重建；
- LSP / migrate 等入口对 Babel 配置下 `.tsx/.jsx` 目标的完整同步（CLI / service 目标收集与模块解析已支持；LSP 等入口按后续切片收口）。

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

Babel 转换后的保留节点通常保留原始 `start/end`/`loc`；新生成的节点可能没有位置。nudo 指令注释仍从原始源码/注释抽取；依赖原始字符区间的高级注入（`@nudo:replace` / `@nudo:as` / `@nudo:opaque`）在 Babel 改写过的节点上可能无法匹配，属于当前保守边界，不得把不匹配伪装成已生效。后续若要完整支持，应由插件在转换阶段维护显式位置映射，而不是让 core 读取 Babel 生成产物反推。

## 5. 验证锚点

- 无 Babel 配置：直接 `runTranspiled` / `analyzeFile` 输出与之前一致。
- 有 Babel 配置（TS / JSX / 自定义插件）：`runTranspiled` / `analyzeFile` 使用 Babel 编译结果，且不把源码二次交给 nudo parser 做实际求值。
- Babel 配置转换失败：按原有 module 失败/回落路径处理，不能静默成功。
- 插件为隐式注入：用户 Babel 配置未注册 nudo 插件时仍能工作；插件不增加公共包出口。
- 配置指纹变化：修改已发现 Babel 配置后重新编译，不命中旧缓存。

## 6. 后续拆分条件

等以下条件满足后再拆独立包：

1. 插件上下文、`metadata.nudo` ABI、编译缓存键和错误边界在一段时间使用中稳定；
2. esbuild / SWC 适配器能共用同一套“已编译单元”接口，而不是把 Babel 细节泄漏进 core；
3. 独立包发布不会把 `@babel/core` 变成 core 或普通 JavaScript 用户的强制依赖（适配器作为可选依赖）。

在那之前，Babel 插件保持 service 内部实现，不进入 `@nudojs/core` / `@nudojs/service` 的公共 API 快照。

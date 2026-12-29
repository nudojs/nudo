# 投影面、支持矩阵与诊断口径（跨面单一索引）

> 状态：现行（2026-12-20）。本文件是 **dts / guard / schema / standard / migrate** 的支持范围、失败关闭口径、诊断码与实验面稳定性的跨面索引；各面的实现细节仍以 [`projection-guard.md`](./projection-guard.md)、[`projection-validators.md`](./projection-validators.md)、[`cli-semantics.md`](./cli-semantics.md) 与 [`release-strategy.md`](./release-strategy.md) 为准。新增投影面或改变支持/降级口径时，必须同时更新这里与对应面文档。

## 1. 面与稳定性

| 面 | 入口 / 包 | 版本线 | 稳定性 |
|---|---|---|---|
| dts | `nudo export --format dts`（默认）；`nudojs` / `@nudojs/service` | 1.x | **稳定** |
| guard | `nudo export --format guard`；`@nudojs/service/emit/projection`（`projectGuard`） | 实验子面 | 实验（支持矩阵见 §2） |
| schema | `nudo export --format schema --dialect zod`；`@nudojs/service/emit/projection`（`projectSchema`） | 实验子面 | 实验（支持矩阵见 §2） |
| standard | `nudo export --format standard`；`@nudojs/service/emit/projection`（`projectStandard`） | 实验子面 | 实验（支持矩阵见 §2） |
| migrate | 二进制 `nudo-migrate`（由 `nudojs` 提供）；库 `@nudojs/service/migrate` | 实验子面 | 可选工具；不是 `nudo` 动词，也不属于 `--format` |

三种校验器投影（guard / schema / standard）输入同一份 `EntrySemantics[]`（`resolveEntrySemantics` / `resolveEntrySemanticsForContract` + `normalizeProjectionAbs` 的共享语义决策层），支持检查、Pred 识别与递归遍历只来自 `@nudojs/service/emit/projection`（guard 共享支持层）的 `analyzeProjectionEntry` / `walkProjectionAbs` / `analyzeProjectionPredicate`；各投影只实现自身输出语法，不重新决定 observed vs contract 优先级、widen、tuple 折叠、optional/nullish 或诊断策略。

## 2. 校验器投影支持矩阵（guard / schema / standard 同一子集）

### 支持

| 形状 / 特性 | 运行时语义 |
|---|---|
| `prim` | `number`（含 `NaN` / `±Infinity`；schema 用 zod union 显式含这些值）、`string`、`boolean`、`bigint`、`symbol` |
| 字面量 | 有限 `number` / `string` / `boolean` / `bigint` 精确相等；`null` / `undefined` |
| 声明 `any` | 无条件接受（仅语义层标记为声明 any 时；裸 any 仍诊断） |
| `never` | 无条件拒绝 |
| Abs `Pred`（节点级约束） | 共享 `packages/service/src/emit/projection/guard/support.ts` 识别并渲染受支持子集：`true`/`false`；`eq`/`ne`（节点自身项与字面量；`===` + NaN 同字面量、`-0 === 0`，不做 `Object.is`）；数值 `lt/le/gt/ge`（节点自身项与数字字面量，保持 JS 严格比较、NaN 不满足关系界）；`length(own) op literal`（`op` 含 `eq/ne/lt/le/gt/ge`；string/array 长度，`.min/.max/.length` 的编码）；`typeof`（own 项）；`assumeFinite`（own 项）；`startsWith`/`endsWith`；以及 `and`/`or`/`not`。参数/返回/嵌套槽均可携带（契约参数在 `contractParam` widen 后保留谓词注记）；guard/standard 内联同一 JS 表达式，schema 用同一表达式包 `.superRefine`。不支持的 Pred/项/畸形形式按共享 `unsupported` 诊断整条 entry fail-closed，绝不静默忽略。 |
| `sum`（联合） | 任一臂通过；任一臂不支持则整个 entry fail-closed |
| `arr` | `Array.isArray` + 逐元素校验；长度任意（节点 Pred 长度界另由 Pred 行约束） |
| 定长 `tuple` | 长度精确匹配 + 逐位校验；`holes` 固定前缀洞位要求 `!(i in v)`（显式 `undefined` / 有值拒绝），非洞位逐位校验 |
| 带 rest 的 `tuple` | 长度下界 + 固定位逐位 + rest 段逐元素 |
| 普通对象 `obj` | 非 null、非数组对象；按结构校验声明的自有槽位（必填键存在、可选键缺失允许/存在时校验）；允许额外自有键（`open` 仅用于分析层键集完整性）；`__proto__` 按自有属性处理（zod 走 `z.preprocess` 剥离继承属性） |
| 对象 `index` 签名 | 仅当 `index.key` 是 primitive `string`/`number` 形状且 `index.value` 受支持时支持：对每个自有可枚举字符串键的值（含声明槽）按 `index.value` 校验；声明槽仍按原规则校验；`fromWrite` 不削弱校验。key 为 `unknown`/`any`/`symbol`/对象/字面量等显式诊断并 fail-closed |
| `fn` 形状 | 仅做可调用容器检查（`typeof v === "function"`）；不校验形参/返回值；`ctor`/`slots` 不改变判定且不会导致崩溃 |
| `eff`（`promise`） | 对 `globalThis.Promise` 做安全 `instanceof`（共享 `__isBrand`，全局缺失时失败关闭而非 `ReferenceError`）；只校验 Promise 容器，不校验 `inner`/`rejected`（异步内容不做同步校验） |
| `eff`（`generator`） | 结构/运行时检查（共享 `__isGenerator`）：非 null 对象 + `[object Generator]`/`[object AsyncGenerator]` tag + `next`/`return`/`throw` 与对应 `iterator`/`asyncIterator` 方法（`Symbol` 缺失时失败关闭）；只校验生成器容器，不校验 `inner`；未列入支持集合的 `eff` 种类显式诊断 |
| 标准运行时 `brand` | 对 `globalThis[name]` 构造器做安全 `instanceof` 检查（全局构造器缺失时拒绝而非抛 `ReferenceError`）：`Date`、`RegExp`、`Map`/`Set`/`WeakMap`/`WeakSet`、`ArrayBuffer`/`SharedArrayBuffer`/`DataView`、TypedArray 家族（`Int8Array`、`Uint8Array`、`Uint8ClampedArray`、`Int16Array`、`Uint16Array`、`Int32Array`、`Uint32Array`、`Float16Array`、`Float32Array`、`Float64Array`、`BigInt64Array`、`BigUint64Array`）、`Error` 及标准 Error 子类（`EvalError`/`RangeError`/`ReferenceError`/`SyntaxError`/`TypeError`/`URIError`/`AggregateError`）、`Promise`、`URL`/`URLSearchParams`、`TextEncoder`/`TextDecoder`；只校验品牌实例，不校验内层成员结构；同形普通对象与错误值拒绝 |
| 可选参数 / rest 参数 | 可选位允许省略且显式 `undefined` 通过；rest 收集后逐元素校验 |
| `restArgs` 签名（legacy skip / 无 case rest-args） | 参数按 rest 容器规则校验：rest 位必须位于末位、非可选且绑定 `array` Abs；对收集后的实参数组逐元素校验（空参数列表通过）。`arr` 元素域为受支持域时生成可执行校验器；元素域为 `unknown` / 非声明 `any` 等不支持形状、或 rest 绑定畸形（非 `array` / 非末位 / 可选）时显式诊断并 fail-closed |
| 返回校验 | 由 `includeReturn` 控制（默认开启；CLI `--include-return on\|off`） |

**契约层 P1.2.1 接入（2026-12-21）**：`record(string()\|number(), V)` 降为 `obj.index`（key 仅接受裸 primitive `string`/`number`；有限字面量键合集展开为普通 `shape`）；`shape({ k: C.readonly() })` 把 `readonly` 放入 `slot.readonly`，运行时三面校验器忽略该显示元数据（仍然校验值域）。`record` 非 primitive/非法 key 在构建期显式报错 fail-closed；`shape + record` 通过 `andC`/`and(...)` 合并，同键冲突或 readonly 不一致由构造/合取期拒绝。dts 对可选字段 + index signature 采用“声明槽对象 ∩ index 对象”发射，避免 TS2411 让合法声明不可编译。

**契约层 P1.2.2 接入（2026-12-21）**：`fn` 参数支持尾随 `.optional()` 与末位 `...name: array(...)` rest；非法顺序（必选在可选后）、非末位/非数组 rest、可选 rest 在构建期显式拒绝。Lowering 在 fn shape 上写 `optionalParams` 并把 rest 保持为数组 Abs；`overloads(fn(...), ...)` 要求同形参名/顺序/可选-rest 布局与元数（不再支持嵌套 overloads/escape/非 fn 臂，布局错配 fail-closed），canonical face 位置/返回/throws 取各臂并集，`fn.overloads` 按声明序保留各臂。三面运行时校验器对 `fn` 仍只做可调用容器检查（不校验参数/返回/overloads）；dts 顶层声明按 `overloads` 声明序逐臂发射重载签名，单臂/无重载保持原签名面，`optionalParams`/rest 按既有渲染约定输出。

**契约层 P1.2.3 接入（2026-12-21）**：`keySet` / `indexed` / `mapped` / `template` / `when` 是纯契约层结构宏，执行期展开为普通 `shape`/`record`/`union`/`lit` 约束（不新增 Abs 形状、无检查期求值器）；三面校验器与 dts 仅消费展开后的普通约束，无宏特判。`when` 只接受静态子类型/可证 disjoint 判定，部分重叠或 any/unknown 显式抛“conditional not statically decidable”；`template` 受 `TEMPLATE_EXPANSION_CAP = 256` 硬上限保护；宏输入拒绝 `ref`/`bind`/`lazy`。binder 重复同名不同构、union 分支缺 binder、ref 环/缺字段在加载期 fail-closed 为 `contract-load`；`ref(...).at(path)` 在 check 与 Abs 投影中按字段域投影并保留字段可选位。

**契约层 P1.2.4 接入（2026-12-21）**：实例 / 方法 / fluent `this` 契约走既有 `brand(name, shape({ fields, methods }))` + `fn` + `bind`/`ref`；实例类方法侧车的未绑定 `ref("This")` 自动绑定到类实例 brand（静态方法/普通函数不自动绑定）。`ref(...).at(path)` 支持沿 brand 内层 shape 与 string/finite-key index 投影字段。类值/构造器契约自 P2.13 起经 `klass` + additive Abs `ctorSig` facet 支持（`declare class` 投影、`$new`/check/API hash/缓存 v12）；单继承自 P2.14 起经 `{ extends: Base }` 支持（加载期成员合并/override `leqAbs` 兼容校验/省略构造器时继承基类、dts `class D extends B` 不重复基类成员、API hash 含 `extends`/`ctorInherited`、缓存 v15；多继承/mixin、静态 `ref("This")`/构造器返回声明/嵌套 class（`extends` 槽除外）仍 fail-closed，class-value Abs→契约反向投影保持不可投影）；泛型条件类型继续用静态 `when` 子集，其余显式 unsupported。三面运行时校验器对实例 brand/method 契约沿用标准 brand 支持表（自定义类名 fail-closed），dts 对可解析本地类名发射实例类型。

**契约层 P1.2.5 接入（2026-12-22）**：`rel(op, name)` 是 check 专用证明义务，不是运行时谓词。`resolveDtsContractFace` 把有效契约里带 `relational` 的槽（参数 / 返回 / overload 臂，按声明序）记为 `relational: ["<slot>: rel(...)"]` 并随 `EntrySemantics` 传入三面；共享 `analyzeProjectionEntry` 在 path `entry` 报 `unsupported`，整条 entry 生成 fail-closed 产物（不再静默降级为只查 `number` 域），CLI `nudo export --format guard|schema|standard` 因此 exit 1 且不落盘。dts 不变：域类型 `number` + `Contract:` JSDoc 注释（TS 无法表达数值关系）。

**契约层 P1.2.8 接入（2026-12-22）**：`string().startsWith(s)` / `.endsWith(s)` 是 Pred 级字符串模式谓词（非字符串链抛错）；check 对字面量实参与字面量返回值判定前缀/后缀，蕴含规则只覆盖「更紧同类模式 / 字面量 / `eq` 字面量」，符号字符串保持 unproven；dts 发射模板字面量类型（`` `on${string}` `` / `` `${string}.md` ``，两者并存为交集）。guard/schema/standard 自 2026-12-27 起经共享 Pred 子集校验该谓词（非字符串拒绝；不支持的 Pred 形式整条 entry fail-closed）。

**契约层 P1.2.7 接入（2026-12-22）**：`array(...).readonly()` / `tuple(...).readonly()` 在非字段位置降级为 Abs `arr`/`tuple` 的 `readonly: true`；dts 发射 `readonly T[]` / `readonly [...]`（参数/返回/嵌套位保留标记）；三面运行时校验器忽略 readonly（仍校验值域）。check 在 body 求值期对 readonly 目标（对象字段、`array()/tuple()` 只读容器）上的对象写、`delete`、下标写、`length` 写与数组 mutator 调用报 error `nudo:readonly-write`，不改变运行时结果（与 TS `readonly` 同口径）。

**契约层 P1.2.6 接入（2026-12-22）**：非标准 `brand(name, ...)` 名字在配置了消费者谓词注册表时按名解析：`projectGuard` / `projectSchema` / `projectStandard` 的 `brandRegistry`（非空模块 specifier；空串抛 `TypeError`；CLI `nudo export --brand-registry <specifier>`，对 `dts` 或空值为用法错误）让共享 `analyzeProjectionEntry` 放行非标准 brand，三面渲染 `__isRegistryBrand(v, name)` 并在模块头部输出一次 `import * as __nudoBrands from "<specifier>";`（仅当渲染到非标准 brand 时；否则保持零 import）。运行时 `__isRegistryBrand` 调用 `__nudoBrands[name](v) === true`，缺导出 / 非函数 / 谓词抛错一律 fail-closed（返回 false）。契约本身仍只含 brand 名字（不序列化 JS），包契约不能自授信注册；API hash 不变；`ctor` 类值 brand 仍 unsupported。未配置注册表时行为与之前一致（自定义 brand fail-closed）。

### 不支持（显式 error 诊断 + 该 entry fail-closed）

不支持的 Abs `Pred`（非节点自身项、未知 app 项/函数如 `.int()` 的 `eq(x % 1, 0)`、畸形 `and/or/not`/`typeof`/前缀后缀形式、非法字面量类型等）、`unknown` / 非声明 `any`、未列入支持集合的 `brand`（用户/局部类实例如 `Counter`、带泛型实参的名字如 `Map<string, number>`、`ctor` 构造器形 brand、未知品牌名；未配置 `brandRegistry` 时自定义 brand 名同样 fail-closed）、对象 `view` / `internal` / `symbolKey` 槽、对象 `index` 的非 primitive `string`/`number` key 形状（如 `unknown`/`any`/`symbol`/对象/字面量 key）、未列入支持集合的 `eff` 种类、环或深度 > 64、`hof` 签名、携带 check-only 关系义务（`rel` / `@nudo:contract return > x`）的 entry、畸形 rest 绑定（非 `array` / 非末位 / 可选 rest）、畸形字面量、空 entry 名。

各面 fail-closed 产物形态（不会生成放行任何值或部分校验器）：

| 面 | 参数 / 返回资源 | unsupported 行为 |
|---|---|---|
| guard | `validate<Ident>` / `is<Ident>` / `assert<Ident>`（及 `*Return`） | `is*` 恒 `false`；`validate*` 返回 `ok:false` + 诊断；`assert*` 抛 `TypeError` |
| schema | `<Ident>Args` / `<Ident>Return` zod schema | 值为 `z.never()`，`safeParse` 恒失败；文件头注释记录诊断 |
| standard | `<Ident>Args` / `<Ident>Return` Standard Schema v1 对象 | `~standard.validate` 恒返回非空 `issues`；文件头注释记录诊断 |

### 诊断码与 CLI 行为

共享支持层输出 `ProjectionSupportCode = "unsupported" \| "invalid-entry"`，各面按前缀投影：

| 共享分类 | guard | schema | standard |
|---|---|---|---|
| 不支持的形状 / 特性 | `guard-unsupported` | `schema-unsupported` | `standard-unsupported` |
| 畸形 / 空 entry 名 | `guard-invalid-entry` | `schema-invalid-entry` | `standard-invalid-entry` |

- 库 API：诊断随 projection 结果一起返回（`diagnostics[]`），每个 entry 的 `entries[]` 标明 `ok`；诊断消息/路径同源。
- CLI：`nudo export --format guard|schema|standard` 任一投影诊断即整体 fail-closed：stderr `error: [code] <entry> <path>: <message>` + `fix:`，exit `1`，stdout 不打印产物，`--out` 不建目录/不落盘（无 `--allow-unsupported`）。
- 一致性语料：`packages/service/src/emit/projection/guard/__tests__/guard-conformance.test.ts` / `packages/service/src/emit/projection/schema/__tests__/schema-conformance.test.ts` / `packages/service/src/emit/projection/standard/__tests__/standard-conformance.test.ts` 使用同一组 fixture（源码 + 契约 + dts 期望 + 正负值分类），同时断言 dts 文本、guard 运行结果及各面接受/拒绝分类一致；诊断对齐见各包的 `*-diagnostics.test.ts`。

## 3. dts 面（稳定）

| 输入 / 路径 | 权威与行为 | 失败关闭 |
|---|---|---|
| TS 族输入 `.ts` / `.tsx` / `.mts` / `.cts` | 同 JS 输入：Abs + `SemanticIndex` + contract → 最小合法 `.d.ts`（不读 TS 类型注解、不加载 `typescript`、无 tsc 权威 / 有效性闸门） | TS 专有导出（`interface` / `type` / `enum` / `namespace` / 类型再导出 / `export default interface\|type`）不发布，stderr 与 `--json` 的 `unpublishedExports` 点名；投影诊断 fail-closed |
| JS 族输入 `.js` / `.mjs` / `.cjs` | Abs + `SemanticIndex` → 最小合法 `.d.ts`（与 TS 输入同一投影路径；不加载 `typescript`） | 未支持的 TS 专有导出逐一点名（`unpublishedExports`）；不提供运行时自编译闸门 |
| 包契约输入 `*.nudo.js` / `*.nudo.mjs`（P2.2/P2.7/P2.13） | 契约导出经共享 `constraintToEntryAbs` → dts face：`fn`（optional/rest/overloads/bind·ref/readonly/index/tuple/eff/brand 既有降级）、`klass` → `declare class`（constructor/实例/静态/`@deprecated`，方法 `This` 解析为类名）、普通对象袋递归为对象类型、值约束 `const`、escape marker（含 `deprecated` → `@deprecated`）、default/re-export 扁平化 → `.d.ts`；`--out` stem 去 `.nudo` | 任意非约束值/非法对象袋/非法导出名 `nudo:contract-not-projectable`；加载/语法/非法 marker/非法 `klass` 形态 `nudo:contract-load`；诊断非空不输出/不落盘；类值不走 `klass` 不猜测为 class |

- **TS-only 导出**：TS 族输入与 JS 输入走同一条 Abs/contract 投影；`interface` / `type` / `enum` / `namespace` / 类型再导出不发布，逐一点名在 stderr 与 `--json` 的 `unpublishedExports`（同名已有运行时值导出时不报告）。历史 legacy-only 条目（`BUG-437 / 454 / 461 / 472 / 482 / 493 / 502`）按 legacy-only 记档，不再承诺补齐。
- **JS 通道投影细则（2026-12-15 第二轮）**：TS1016 可选参数后跟必填参数在 JS 类发布 `T | undefined`；稀疏元组洞发布 `undefined`；类计算键（字面量 const / well-known symbol / 数字键）与未导出 unique symbol const 的 `declare const` 同步补齐；无注解 getter 的观测类型只在唯一 `return` 时采用；`Record<字面量联合, V>` 发布有限槽；`keyof` 与产物面不发布运行期不存在的字符串 symbol 键（展示面按 `@@iterator` 投影契约渲染）。
- **契约 `eff` dts 投影**：`eff("promise", inner)` → `Promise<inner>`；`eff("generator", inner)` → `Generator<inner>`（同步单参形式；异步/双向 `TReturn`/`TNext` 无契约槽，实际生成器对象按观测 facets 投影 `Generator<yield, return, next>` / `AsyncGenerator<...>`）。
- **旗标组合**：`--include-return on|off`、`--dialect zod` 只作用于校验器格式；不提供 `--format all` 或 dts 权威/有效性闸门旗标。
- 细节见 [`cli-semantics.md`](./cli-semantics.md) §`export` 与 [`limitations.md`](./limitations.md)「`.d.ts` Abs/contract 单向投影」。

## 4. migrate 面（可选工具：`@nudojs/service/migrate` + `nudo-migrate`）

`nudo-migrate` 是可选二进制（由 `nudojs` 包提供），不是 `nudo` 动词，不参与 `nudo export --format`。`plan` 只读扫描；`apply` 默认 dry-run，`--write` 事务写 + 备份 + `verify`（默认开启，失败整体回滚）；`verify` 委托公共 `nudo check` / `nudo test` / `nudo export --format dts`。

- **默认拒绝且零写入**：装饰器、类 `accessor`、（默认配置下的）`const enum`、运行时 `namespace`、`import = require`、`export =`、无受支持项目工具链时的 `.tsx` / `.jsx`、无法解析的 type-only 再导出、解析/格式错误、产物 gate 失败。
- **工具链感知的 JSX**：存在受支持项目工具链（Babel 配置，或 Vite/esbuild / tsup / SWC 项目信号）时，`.tsx` 会剥离 TS 语法并保留 JSX 改写为 `.jsx` 目标（`.tsx` 相对说明符改写为 `.jsx`）；既有 `.jsx` 输入视为已是 JS/JSX 而跳过，便于 `.tsx` + `.jsx` 混合项目迁移。无工具链时 `.tsx`/`.jsx` 以 `migrate:unsupported-jsx` 失败关闭且零写入。
- **明确不做**：类型推断/检查（交给 `nudo check`）、JSX lowering、重写既有 `.jsx`、自动接受契约、删除 `.ts`/`.d.ts`、修改 `package.json`；`verify` 通过 `isNudoTargetPathWithToolchain` 在 Babel / Vite / esbuild / tsup / SWC 工具链存在时接纳 `.tsx`/`.jsx` 目标。
- 诊断码由 `@nudojs/service/migrate` 独立的 `migrate-*`/`product-*` 集合承载，失败同样 fail-closed（exit 1、不落盘），见 [`packages/service/README.md`](../../packages/service/README.md) 与 [`../guides/migrating-from-typescript.md`](../../packages/website/docs/guides/migrating-from-typescript.md)。

## 5. 实验面清单

| 面 | 状态 / 开关 | 冻结与发布口径 |
|---|---|---|
| `$cellNew`, `$cellGet`, `$cellSet`, `$cellPostUpdateAdd`, `$cellPostUpdateSub`（`@nudojs/core/exec`）+ `TranspileOptions.cellPrototype` / `RunTranspiledOptions.cellPrototype` / `NUDO_CELL_PROTOTYPE=0` | **默认开启（2026-12-25 store-passing 重写）；`cellPrototype:false` / `NUDO_CELL_PROTOTYPE=0` opt-out** | cell helper 仅在源含可 cell 化绑定时按需导入；仍不受 `./exec` 冻结承诺保护，可在后续 changeset 调整。 |
| guard / schema / standard 投影子面 | 实验子面，支持矩阵见 §2 | 不承诺额外兼容；public API 位于 `@nudojs/service/emit/projection` |
| inlay / template / denote / language 等渲染面 | 实验性展示辅助（`packages/core/PUBLIC_API.md`） | 无兼容承诺；不进入分析/校验决策 |

## 6. 已接受的语义边界（不是静默跳过）

- **生成器体时间轴**：线性安全体已编译为真挂起（`function*` + `$gen(..., live=true)`）；fallback 体（分支/循环/try/`yield*`/async generator）仍在首次消费点收集，外层绑定写按 yield 段号回放，显式 throw/may-throw 按段或保守首段记录。**未闭合**：fallback 体内任意宿主调用的非绑定副作用仍在首次消费点执行（全量 CPS 未做）。见 [`generator-laziness.md`](./generator-laziness.md)。
- **fork 臂内动态被调写词法绑定**：默认 cell 化覆盖捕获可变绑定、classic `for`/catch/host 导出后，动态被调写这些位置由 EvalStore 事务隔离；显式 `cellPrototype:false` / 未覆盖绑定形态仍以 `nudo:unsupported-syntax` 局部降级（`fork-dynamic-callee` / `fork-dynamic-callee:eval` / `fork-callee-shadowed` / `fork-callee-budget`），不输出自信错值。
- **未支持语法 / 显式逃生**：`using`、类 `accessor`、装饰器、合并 `namespace` 等局部降级并报 `nudo:unsupported-syntax`；`@nudo:skip` / 侧车 escape / `// @nudo:opaque` 是显式逃生，均不静默跳过。见 [`limitations.md`](./limitations.md)。
- **可选原型名槽的 dts / zod 输出不对称（D5=B）**：`Object.prototype` 成员名（如 `toString` / `valueOf` / `constructor`）作可选槽时，dts 按 TS 表观规则发布 `<T> | Function`；schema/zod 的 `z.output` 保持声明域 `T | undefined`（不合成 `Function` 断言）。guard/standard/运行时校验器对缺席可选键统一按自有属性判定。该 dts/zod 输出侧不对称按文档化边界接受，不做机制类型断言同步。
- **React / JSX 边界**：分析语法转换由项目工具链完成（Babel 配置及隐式注入的内部插件，或无 Babel 配置时的 Vite/esbuild / tsup / SWC），`@nudojs/core` 不内置 JSX lowering 或 React hooks/元素模型；缺失的运行时框架语义由项目侧宿主模型或独立适配包提供，无法建模时诚实报 `unknown` warning。

## 7. 变更纪律

1. 新的语义/投影能力先落共享语义层（`packages/service/src/emit/semantic/`）与共享支持检查（`@nudojs/service/emit/projection` 的 `analyzeProjectionEntry` / `walkProjectionAbs`），渲染器只实现输出；不得在某个渲染器里另写优先级/支持判定。
2. 不支持形状必须产生该面的显式诊断并按本文件 fail-closed；不得静默跳过或退化成放行任何值的校验器。
3. 改变公共 API / CLI 行为时同步更新本索引、对应面文档、`public-api.snapshot.json`（若导出变化）及 changeset。
4. 发现跨面不一致时，先补共享 fixture / 语义层测试，再让各面消费同一事实。

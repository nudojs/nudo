# Guard v1 projection

> **状态（2026-12-16，2026-12-27 迁入 service）**：v1 库实现与 CLI 接线已落地（`@nudojs/service/emit/projection`；`nudo export --format guard`）；schema（zod）与 standard 投影 v1 也已落地并共享同一支持分析/遍历，CLI 通过同一 `--format schema|standard` 接入（见文末「CLI 接入」）。
> **跨面支持矩阵、诊断码与实验面索引**见 [`projection-support-matrix.md`](./projection-support-matrix.md)。
> **Owner modules**：
> - 语义输入：`packages/service/src/emit/semantic/entry-semantics.ts`、`param-slots.ts`、`projection-domain.ts`、`decisions.ts`、`evidence.ts`、`contract-entry.ts`、`widen.ts`
- 渲染器：`packages/service/src/emit/projection/guard/`（`projectGuard`）
- 共享支持分析/遍历：`packages/service/src/emit/projection/guard/support.ts`（经 `@nudojs/service/emit/projection` 导出 `analyzeProjectionEntry` / `walkProjectionAbs`，schema/zod 与 standard 投影同样消费）
- 运行时/一致性测试：`packages/service/src/emit/projection/guard/__tests__/`

## 契约

`projectGuard(entries, options?)` 是**单向投影**：输入是语义层解析后的 `EntrySemantics[]`（参数/返回的运行时校验域 Abs、optional/rest 标记、证据 route、契约 returnDisplay、signatureKind），输出：

1. `code`：零依赖 ESM JavaScript 模块（可直接执行）；每个 entry 导出
   - `validate<Ident>(...args)` → `{ ok: true } | { ok: false, path, expected, actual }`
   - `is<Ident>(...args)` → `boolean`
   - `assert<Ident>(...args)` → 失败抛 `TypeError`
   - 返回校验（`includeReturn !== false`）：`validate<Ident>Return(value)` / `is<Ident>Return(value)` / `assert<Ident>Return(value)`
2. `diagnostics`：`guard-unsupported` / `guard-invalid-entry` 错误条目（带 `entry` / `path` / `message`）。
3. `entries`：每个 entry 的导出名、是否支持、函数名映射。

入口语义由 `resolveEntrySemantics(fn, contractFace, surface?)` 或 `resolveEntrySemanticsForContract(fn, eff, ctx?, surface?)` 产生；后者先经 `resolveDtsContractFace` 完成契约复核/种子回落/returnDisplay 装配。Guard 不读 `.d.ts` 文本，不回写 `Abs`。

### 语义输入（渲染器不重新决策）

| 决策 | 语义层来源 | Guard 渲染器消费方式 |
|---|---|---|
| observed vs contract 优先级 | `resolveEntryAbs` + `chooseEntryRoute` / `chooseContractOnly*Route` | 只消费选出的 `route` 与最终 Abs |
| widen site | `widenForSite`（`param` / `contractParam` / `contractReturn` / `return` / `hofParam` / `hofReturn` / `raw`） | 只渲染 widen 后的 Abs |
| 契约字面量 / 声明 `any` 发布 | `predicateLiteralValues`、`contractLiteralPublishedAbs`、`contractAnyPublishedAbs` | 只渲染归一化后的字面量 / 声明 any 域 |
| 契约复核 / 种子返回 / return display | `resolveDtsContractFace` | `returnAbs` 已归一化；`returnDisplay` 作为元数据携带 |
| tuple 折叠 vs 定长 | `widenForSite` 内的 `isCollapsibleTuple` / `isEmptyTupleShape` | `array` 校验变长；`tuple` 校验定长（+ rest） |
| optional / undefined 臂 | `isOptionalParamSlot`、`optionalContractParamRenderAbs`、`dropUndefinedArmAbs` | `optional` 决定可省略；Abs 已包含显式 `undefined` 域 |
| 契约参数绑定 / 声明形参表 | `declaredParams`、`lookupContractSlot`、`optionalContractParamRenderAbs` | 只消费解析后的槽位 Abs |
| 非声明 `any` → `unknown`（ABS-03）/ 可选对象键显式 `undefined` | `normalizeProjectionAbs`、`optionalSlotValueAbs`、`isDeclaredAnyAbs` | 归一化 Abs 已在语义层完成；渲染器按形状映射 |

若新投影需要新的语义判定，必须加到 `service/src/emit/semantic/`（并配单测），不得写进 guard 渲染器。

## 支持矩阵（v1）

### 支持

| 形状 / 特性 | 运行时语义 |
|---|---|
| `prim` | `typeof` 检查：`number` / `string` / `boolean` / `bigint` / `symbol` |
| 字面量 | 有限 number / string / boolean / bigint 精确相等；`null` / `undefined` 字面量精判 |
| 声明 `any` | 无条件接受（仅在语义层标记为声明 any 时；裸 any 会诊断） |
| `never` | 无条件拒绝 |
| Abs `Pred`（节点级约束） | 经共享 `analyzeProjectionPredicate` / `projectionPredicateJs` 识别并执行受支持子集：`true`/`false`、`eq`/`ne`（own 项与字面量，`===`+NaN 同字面量、`-0 === 0`）、数值 `lt/le/gt/ge`（own 项与数字字面量，NaN 不满足关系界）、`length(own) op literal`（string/array）、`typeof`/`assumeFinite`（own 项）、`startsWith`/`endsWith`、`and`/`or`/`not`；参数/返回/嵌套槽生效 |
| `sum`（联合） | 任一臂通过；任一臂不支持则整个 entry fail-closed |
| `arr` | `Array.isArray` + 逐元素校验；长度任意 |
| 定长 `tuple` | `Array.isArray` + `length === elements.length` + 逐位校验；`holes` 固定前缀洞位要求 `!(i in v)`（显式 `undefined` / 有值拒绝），非洞位逐位校验 |
| 带 rest 的 `tuple` | 长度 `>= elements.length`，固定位逐位 + 尾段按 `rest` 域校验；固定前缀 `holes` 同上 |
| 普通对象 `obj` | 非 null、非数组对象；按结构校验声明的自有槽位（必填键存在；可选键缺失允许、存在时校验；显式 `undefined` 由语义层纳入域）；任意普通对象形状（空/非空、`open` 开/闭）均允许额外自有键；`open` 仅用于分析层键集完整性，不构成运行时排他约束 |
| 对象 `index` 签名 | 仅支持 primitive `string`/`number` 形状的 `index.key`（`index.value` 仍按共享矩阵校验）；对每个自有可枚举字符串键的值（含声明槽）校验；`fromWrite` 不削弱校验；不支持的 key 形状显式诊断 fail-closed |
| `fn` 形状 | 仅 `typeof v === "function"` 可调用容器检查；不校验形参/返回值；`ctor`/`slots` 不改变判定 |
| `eff`（`promise`/`generator`） | `promise` 走共享 `__isBrand("Promise")` 安全 `instanceof`；`generator` 走共享 `__isGenerator`（生成器协议 + `[object Generator]`/`[object AsyncGenerator]` tag）；只校验容器，不校验 inner；其他 `eff` 种类显式诊断 fail-closed |
| 标准运行时 `brand` | 对 `globalThis[name]` 构造器做安全 `instanceof`（缺失全局安全拒绝）：Date/RegExp/Map/Set/WeakMap/WeakSet/ArrayBuffer/SharedArrayBuffer/DataView/TypedArray 家族/Error 家族/Promise/URL/URLSearchParams/TextEncoder/TextDecoder；普通对象与错误值拒绝 |
| 可选参数 | 尾部可省略；显式 `undefined` 通过（语义层已并入域）；必需位缺失/多余实参拒绝（rest 位开放上界） |
| rest 参数 / `signatureKind: "restArgs"` | 校验收集后的实参数组（语义层决定元素/数组域）；rest 位必须为末位、非可选且绑定 `array` Abs，逐元素按元素域校验；元素域 `unknown`/非声明 `any` 或畸形 rest 绑定显式诊断 fail-closed |
| 返回校验 | 由 `includeReturn` 控制（默认开启）；与参数同域规则 |

### 不支持（产生 error 诊断 + 该 entry 生成 fail-closed stub）

| 构造 | 诊断原因（示例） |
|---|---|
| `unknown` / 非声明 `any`（含无证据入口） | 无推断证据，不静默接受任何值 |
| 未列入支持集合的 `brand`（用户/局部类实例如 `Counter`、泛型名如 `Map<string, number>`、`ctor` 构造器形、未知品牌名） | branded shape unsupported |
| 未列入支持集合的 `eff` 种类 | effect shape unsupported |
| 对象 `view`（数组视图 / 正则结果等） | array-view object unsupported |
| 对象 `index` 的非 primitive `string`/`number` key 形状 | index signature key unsupported |
| 对象 `symbolKey` / `internal` 槽 | symbol/internal slots unsupported |
| 环 / 嵌套超过 64 层 | cyclic / depth limit |
| `signatureKind: "hof"`（泛型/HOF 主签名） | generic/HOF signature unsupported |
| 畸形 rest 绑定（非 `array` / 非末位 / 可选 rest） | malformed rest parameter unsupported |
| 字面量与 prim shape 不匹配 | malformed literal shape |
| 不支持的 Abs `Pred`（非 own 项、未知 app 函数/项、畸形形式等） | unsupported predicate（与 schema/standard 同源诊断，整条 entry fail-closed） |
| 空 entry 名 | `guard-invalid-entry` |

**Fail-closed 规则**：unsupported entry 仍按导出名生成 `validate/is/assert`（及返回版），但 `is*` 恒 `false`、`validate*` 返回 `ok: false` 并携带诊断原因、`assert*` 直接抛 `TypeError`；不会生成部分校验器，也不会静默“通过”。`includeReturn: false` 只跳过返回域的检查与返回校验函数，不改变参数域。

## 运行时与一致性测试

- `packages/service/src/emit/projection/guard/__tests__/guard-runtime.test.ts`：真正 `import()` 生成代码（data URL）执行正/负值：primitive、字面量、union、tuple vs array、tuple holes、optional/nullish、rest、`restArgs` 签名、对象 required/optional/extra、对象 index（含嵌套 value 与 `fromWrite`）、`fn`、`eff`（Promise/Generator）、`assert` 抛错。
- `packages/service/src/emit/projection/guard/__tests__/guard-conformance.test.ts`：fixture 表同时断言 `projectFunctionDts` 的声明文本与 guard 对同一组输入的接受/拒绝集合一致（observed→contract 优先级、observed widen、契约字面量、声明 any、tuple/array、optional/nullish、optional+rest、`restArgs`、对象可选字段、index/fn/Promise/Generator 容器）。
- `packages/service/src/emit/projection/guard/__tests__/guard-diagnostics.test.ts`：unknown、HOF、不支持的 index key/eff 种类、view/未支持 brand、裸 any、rest 未知/非声明 any 元素、畸形 rest、空 entry 的诊断与 fail-closed 行为。
- `packages/service/src/emit/__tests__/semantic-entry.test.ts`：语义层入口解析（evidence route、widen、tuple 折叠、optional/nullish、unknown、HOF kind、`restArgs` rest 容器形态、`resolveEntrySemanticsForContract` 复核路径）。

## CLI 接入（已落地，2026-12-16）

`nudo export --format guard|schema|standard` 已接线；共享适配在 `packages/nudojs/src/commands/export/projection-face.ts`，格式/旗标归一化在 `packages/nudojs/src/export-format.ts`，调度在 `packages/nudojs/src/commands/export.ts`：

- **入口准备**：导出面裁剪复用 `selectPublicFunctions` / `exportFacePredicate`；逐函数走 `effectiveContract` → `resolveEntrySemanticsForContract`（内部 `resolveDtsContractFace` + 语义层 `resolveEntrySemantics`）→ `projectGuard` / `projectSchema` / `projectStandard`。CLI 不复制证据优先级 / widen / tuple / optional-nullish / 支持矩阵判定；`--format dts` 不加载投影包，既有 dts 行为与产物字节不变。
- **格式与旗标**：`--format dts`（默认）| `guard` | `schema` | `standard`；不提供 `--format all`（逐面输出更安全，需组合时调用方分别执行）。`--include-return on|off`（默认 on）映射投影包 `options.includeReturn`，仅对三个校验器格式有效。`--dialect zod` 仅对 `--format schema` 有效且只接受 `zod`（dialect 固定 zod；其他值用法错误）。
- **产物**：stdout 打印投影包生成的完整 ESM 源码（不加模块 marker、不改写；guard/standard 零 import，schema 首行带 `import { z } from "zod";`，运行时 zod 由消费方提供）；`--out <dir>` 成对落盘运行时模块与同 stem 的 `.d.ts` 兄弟声明（`<stem>.nudo.guard.js` + `<stem>.nudo.guard.d.ts`；schema / standard 同构），两文件首行都是模块 marker + 投影包生成横幅（复用 `export/io.ts` 的成对命名去重 / 覆盖策略与 `stdout.ts`；`written` 按 JS → `.d.ts` 顺序列出两份）。
- **诊断与失败关闭**：投影包返回的 `*-unsupported` / `*-invalid-entry` 诊断按 error 处理——stderr 上屏 `error: [code] <entry> <path>: <message>` + `fix:`，exit 1，**不发布产物**（stdout 不打印代码，`--out` 不落盘、不建目录）。`--json` 输出 `{ file, format, dialect?, diagnostics[], entries[], written? }`（schema 带 `dialect: "zod"`）；命中诊断时同样 exit 1、省略 `written`、不落盘。
- **测试**：`packages/nudojs/src/__tests__/export-projection-formats.e2e.test.ts` 覆盖三面 stdout/`--out`/`--json`、生成模块执行（guard/standard data URL；schema 以 zod 运行时导入）、契约语义入口、unsupported 诊断/exit/不落盘、`--include-return` 与 `--dialect`。

## 残余风险

- 普通对象子集按**自有属性**检查（`Object.hasOwn`）且拒绝数组/函数；比 TS 结构类型更严格（继承属性/数组伪装对象不通过），原型/访问器语义不在 v1 承诺内。
- `fn` 与 `eff` 只做**容器**校验（function / Promise / generator 协议），不校验形参/返回值或 Promise/Generator 的 inner 元素；对象 `index` 校验每个自有可枚举字符串键（含声明槽）的值，因此声明槽类型也必须满足索引值域。
- 不支持泛型/HOF 入口：含 `fn.hof` 的入口保守 fail-closed，即使 dts 可能回落到具体 case 签名。
- `unknown` / 非声明 any 一律 fail-closed；需要显式契约（`any()` / 具体形状）才能产出可执行校验器。
- `includeReturn` 默认开启：返回域无证据（`unknown`）会导致整个 entry fail-closed；调用方可显式 `includeReturn: false` 只校验参数。
- 生成的是 JS ESM + 同 stem 的 `.d.ts` 兄弟声明（`--out` 成对落盘 `<stem>.nudo.<format>.js` + `<stem>.nudo.<format>.d.ts`，两文件首行同 marker / 横幅；stdout 模式仍只打印运行时模块），无 source map。
- CLI 任一面出现 projection 诊断即整体 fail-closed（不发布产物、exit 1）；当前没有 `--allow-unsupported` 逃生口。`--format all` 未提供。

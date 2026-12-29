<!-- CLI semantics: docs/design/cli-semantics.md — L1 explicit contracts + L2 entry may-throw.
     C0 body-slot prohibition remains; entry unconstrained params = any; observation via check/test. -->
# Nudo 设计限制与待解决问题

> 只列**仍约束决策**的限制、诚实边界与未决项。已解决行为以测试 / `docs/examples/` /
> website `guides/semantics.md` 为准，不在本文重复示例；已闭环条目不保留历史归档
> （git 历史可查）。
>
> 产品命令面与 L1/L2：[`cli-semantics.md`](./cli-semantics.md)。
> 跨面支持矩阵、诊断码与实验面索引（dts / guard / schema / standard / migrate）：[`projection-support-matrix.md`](./projection-support-matrix.md)。
> 执行模型与信任边界：[`kernel-merge.md`](./kernel-merge.md)「执行模型与信任边界」。
> 未闭环任务（待审批的汇总清单）：[`plans/2026-12-24-open-tasks-reapproval.md`](./plans/2026-12-24-open-tasks-reapproval.md)。

> **Executive summary (EN).** This document is the honesty ledger for still-binding design limits and open issues — not a tutorial and not a changelog. It governs what Nudo must **not** claim: L1 obligations come only from explicit contracts (`*.nudo.js` / `@nudo:contract`) or call-site facts; body-AST slot invention is forbidden (C0); HOF `promote` is warning-only, never a check error; entry unconstrained params display as **`any`** (`unknown` = inference failure); env/harvest never replaces mocks. The directive-vs-call@ precision asymmetry recorded in old sessions did **not** reproduce (2026-10 retest, §3: identical exact results for literal args); still-binding: same-run exclusivity (a function whose `@nudo:case` runs gets no `call@` cases that run), recursion deeper than `callSiteBudget` (3) widens the call@ witness to inner records + symbolic while the directive case stays exact, and `check` signatures are case-source-independent. Resolved items are recorded by their tests (git history). Product CLI face and L1/L2: `cli-semantics.md`. Trust boundary: `kernel-merge.md`.

---

## 1. 仍有效的纪律与限制

> 宿主缓存失效契约（依赖变更后会话缓存逐出，非产品 API）：[`cache-invalidation.md`](./cache-invalidation.md)。

### 1.1 C0 / L2 契约模型（不得回退）

- **义务只来自**显式契约（`*.nudo.js` / `@nudo:contract`）或调用点事实。
- **不**从 body AST 预扫描发明必填 slot。
- **L2** 入口 may-throw 是运行时效果门禁（`nudo:entry-may-throw`，默认 error），不是 shape 必填。
- 入口无约束参数显示 **`any`**；**`unknown` = 推导失败**（见 cli-semantics §2）。

### 1.2 HOF promote ≠ check 义务（必须保持）

| `fnRels` 来源 | check 行为 |
|---|---|
| `promote`（body 用量提升） | `nudo:arg-structure` **warning** — suggestion only，不升 exit |
| `refine` / `relationFn`（显式） | error（真正的 L1 义务） |

文档/对比表**不得**把 promote warning 写成「零注解 body 推出的 check 错误」。
纪律与数据结构见 [`hof-relations.md`](./hof-relations.md)。

### 1.3 C0.5 求值缺槽（默认 off）

| 项 | 内容 |
|----|------|
| 配置 | `package.json#nudo.analysis.evalMissingSlot`: `"off"`（默认）\| `"warning"` |
| 码 | `nudo:missing-slot`（warning；不发明门禁 error） |
| 触发 | 求值**实际命中**已知对象 shape 缺 key |
| 禁止 | body AST 预扫描当义务；草稿路径仍是 `nudo contract --draft` |

配置全表见 cli-semantics §7。

### 1.4 未解决 / 部分

只列**仍约束决策**的条目；已闭环无残余的条目以测试为准（git 历史可查）。标注「注解面」的条目仅适用于显式类型映射工具，不再作用于 Route A 分析面（见 §1.4.1）。

| 项 | 状态 | 说明 |
|----|------|------|
| Pred 蕴含（D2） | **已扩展** | 线性形（`+`/`-`/`*const`）· 跨项区间合成 · 等式类（`x=y`）· `ne` 收紧为严格界 · 合取目标分解 · and/or 交换律相等。非线性 / 量词仍故意不完整；可选 `setImplicationOracle` 外接 SMT（默认无依赖，仅内建证不出时调用、返回 `true` 才抬升，fail-closed） |
| NaN 感知契约词汇（issue #185） | **已提供** | 顺序早退 / De Morgan 拼写的 fall-through 补集断言需**非 NaN 证据**（`NaN` 使 `x < k` 为假）；契约侧用 `number().finite()`（数值界也自带证据）。无 `.finite()` 时保持 unproven/可证伪。实现与残余见 [`nan-finite-contracts.md`](./nan-finite-contracts.md) |
| 闭包跨调用状态合流 | **已建模** | evaluator 顺序调用共享闭包 `let`（`closure-state.test.ts`）。残余：**未调用前**方法槽 `returnType` 诚实 `?`（形参名已展示，如 `(n) => ?`）；首次调用后渐进 join 填入（`engine-precision-residuals.test.ts` T7） |
| HOF `constraint` 表达 fn 形状 | **已开** | `fn()` → entry Abs 落 `shape.fn`；refine→**error** 可测（`hof-refine-error.test.ts`）；promote 仍只 warning |
| 契约层 `record` / `readonly`（P1.2.1） | **已落地（2026-12-21）；readonly 仅投影元数据** | `record(string()/number(), V)` 降为 `obj.index`；有限字面量 key 合集展开为 `shape`；非 primitive key（symbol/union/unknown 等）显式拒绝。`shape` 字段 `.readonly()` 写入 `slot.readonly` 并由 dts 发射；**check 不执行运行时只读/写拒绝**（readonly 是投影元数据）。`obj.index` 反向 Abs→契约投影仍保守为 `undefined`；校验器对 index 的 key 支持限定 primitive `string`/`number`，其余 key fail-closed |
| 契约层 `fn` optional/rest + `overloads`（P1.2.2） | **已落地（2026-12-21）；同布局同元数 overload 集** | `fn` 参数支持尾随 `.optional()` 与末位 `array(...)` rest，非法布局构建期拒绝；`overloads(fn(...), ...)` 只接受共享同形参名/顺序/可选-rest 布局和元数的一等 `fn` 臂（嵌套 overloads、escape、非 fn 臂、不同元数/布局均 fail-closed）。canonical union 面为权威；派发仅在可判定唯一命中时使用 arm，歧义/无法判定回落 union 面；dts 顶层在 `overloads` 存在时逐臂发射声明（`optionalParams`/rest 按既有渲染），三面运行时校验器仍只检查 callable 容器；dts 类型位置的函数值仍按既有 overload 对象签名投影 |
| 契约层结构宏 + binder/ref hardening（P1.2.3） | **已落地（2026-12-21）；静态可判定子集** | `keySet` 仅闭包 shape/record（可选字段仍为键，原型键/符号键/any/ref/lazy/union 拒绝）；`indexed` 选择闭合键或匹配 index 键 primitive（缺键/非字面量未匹配 key 拒绝）；`mapped` 支持字段重命名/丢弃/optional/readonly 改动，重复改名拒绝，index 只映射 value；`template` 仅有限字面量笛卡尔展开，超过 `TEMPLATE_EXPANSION_CAP = 256` 拒绝；`when` 仅静态子类型或可证 disjoint，部分重叠/any/unknown 显式“conditional not statically decidable”。重复同名不同构 binder、union 分支缺 binder、ref 环/缺字段加载期 fail-closed；`ref(...).at()` 投影字段域并保留可选性 |
| 契约层字符串前缀/后缀谓词（P1.2.8） | **已落地（2026-12-22）；静态可判定子集；校验器 Pred 子集接入（2026-12-27）** | `string().startsWith(s)` / `.endsWith(s)` 在**字符串标量链**上接入 Pred（非字符串链 / 非字符串实参 / 结构链抛错）；非有限展开的模板字面量仍不支持（完整正则不做）。check：字面量隶属（`literalMeetsConstraint` / `judgeLiteralPred`）与调用点 `checkReqs` 通道判字面量实参；`implies` 只证更紧前缀/后缀（`onClick` ⇒ `on`）、字面量项与 `eq` 字面量，其余（符号字符串）保持 unproven（fail-closed）。dts 发射模板字面量类型（`` `on${string}` `` / `` `${string}.md` ``，两者并存取交集；契约参数 widen 保留该谓词，被更紧模式包含的较短模式剪掉）。guard/schema/standard 自 2026-12-27 起经共享 `support.ts` 的 Pred 子集校验参数/返回/嵌套槽（`true`/`false`、`eq`/`ne` 字面量、数值与长度界、`typeof`、`assumeFinite`、`startsWith`/`endsWith`、`and`/`or`/`not`；语义对齐 `judgeLiteralPred`，NaN 不满足关系界、`-0 === 0`）；不支持的非 own 项/未知 app 项（如 `.int()` 的 `eq(x % 1, 0)`）/畸形形式显式诊断并整条 entry fail-closed，不再静默忽略。契约缓存 `IFACE_TABLE_VERSION` 14。 |
| 契约层 readonly 数组/tuple 与 check 写拒绝（P1.2.7） | **已落地（2026-12-22）；静态元数据 + check 诊断，不改运行时** | `array(...).readonly()` / `tuple(...).readonly()` 在非字段位置（参数/返回/嵌套/合取）合法并降级为 Abs `arr`/`tuple` 的 `readonly: true`（`andTwo` 要求两侧一致；非字段非容器的 `.readonly()` 仍 fail-closed）；字段位置仍是 `NudoField.readonly`。dts 发射 `readonly T[]` / `readonly [...]`；guard/schema/standard 忽略该修饰位。check 的 body 求值期（`generalizeFromAst` 的契约形参 Abs）记录对 readonly 目标的对象写/`delete`/下标写/数组 mutator/`length` 写并报 error `nudo:readonly-write`（`wrapInPlace`/`widenTupleToArr`/`$copy` 与语义层 widen/normalize 保留 readonly 标记）；运行时写仍执行（与 TS `readonly` 同口径，不冻结）。`shape({ xs: array(number()).readonly() })` 是字段 readonly，不能同时表达「只读字段且值为只读数组」。契约缓存 `IFACE_TABLE_VERSION` 13。 |
| 契约层自定义 brand 的运行时投影（P1.2.6） | **已落地（2026-12-22）；消费者谓词注册表，非沙箱** | 标准 brand 仍按 `SUPPORTED_PROJECTION_BRANDS` 做 `instanceof`；其他 `brand(name, ...)` 名字在配置 `brandRegistry`/`--brand-registry <specifier>` 时按名解析：生成模块 import 注册表为 `__nudoBrands`，调用 `__nudoBrands[name](v) === true`，缺导出 / 非函数 / 抛错 fail-closed；内层 shape 仍不做运行时校验。契约只含名字、不序列化 JS；包契约不能自注册；API hash 不变；`ctor` 类值 brand 与未配置注册表的自定义 brand 仍 unsupported；guard/standard 仅在渲染到注册表 brand 时才产生 import。注册表谓词是消费者自己的代码（可信输入），不是安全边界。 |
| 契约层 `rel` 关系义务的投影（P1.2.5） | **已落地（2026-12-22）；check 专用，validator 面 fail-closed** | `rel(op, name)`（`@nudo:contract return > x`）是 check 证明义务（定义处 `nudo:unproven-return`），不是运行时谓词。`resolveDtsContractFace` 把契约里的 `rel` 槽（参数 / 返回 / overload 臂）记为 `relational: ["slot: rel(...)"]` 并经 `EntrySemantics` 传入三面；guard/schema/standard 通过共享 `analyzeProjectionEntry` 在 path `entry` 报 unsupported 并生成 fail-closed 产物（不再静默降级为只查 `number`），`nudo export --format guard\|schema\|standard` 因此 exit 1 且不落盘。dts 维持域类型 `number` + `Contract:` JSDoc 注释（TS 无法表达数值关系）；2026-12-23 起调用点对有限数值字面量实参（含 `x ± constant`）常量化后交既有返回证明通道（`checkReturnConstraint`）确定违约/通过，符号/不可解析实参保持 `unproven-return`，投影面 `relational` fail-closed 不变。 |
| 契约层 primitive + Pred 调用点域（2026-12-23） | **已补齐（静态可判定）** | 标量 `prim`（如 `string().min(1)` / `number().gt(0)`）与 union / `sum` 实参在调用点补做原语域检查；结构约束仍走结构通道；不可判定不猜（不制造假红、不与既有通道双报）。 |
| 契约层 class / `this` 与 `klass` 边界（P1.2.4 + P2.13 + P2.14） | **已落地（2026-12-22）；类值/构造器经 `klass` + `ctorSig`、单继承经 `{ extends: Base }` 支持** | 实例 / 方法 / fluent `this` 通过既有 `brand(name, shape({ fields, methods }))` + `fn` + `bind`/`ref` 支持；实例类方法侧车契约里未绑定 `ref("This")` 自动按 `bind("This", brand(ClassName, any()))` 解析（静态方法与普通函数不自动绑定，仍 `nudo:contract-load`）；`ref("This").at("field")` 未显式绑定具体 receiver shape 时仍缺字段 fail-closed；`ref(...).at(path)` 可沿显式 brand 内层形状与 index 键投影字段，缺字段/非匹配 index 仍 fail-closed。`klass(name, instance, ctor?, statics?, { extends: Base })` 是获批准的导出根类值/构造器契约（P2.14 支持单继承）：Abs 增加 `ctorSig` facet（注册于 `FACET_SPECS`，指向构造器 `fn` Abs）；类值 Abs 为 `brand(name, statics, ctor:true)` + `facets.ctorSig`，`$new` 返回 `brand(name, instance)` 实例、check 执行构造器与实例/静态方法契约（无 `new` 调用显式失败）、`.d.ts` 发射 `declare class`、包 API hash/diff/health 纳入类模型（含 `extends`/`ctorInherited`）、契约缓存缓存 `klass`/`extends`（v15）；单继承按 `extends` 在加载期合并基类实例/静态成员（override 须 `leqAbs` 兼容、optional/readonly/字段↔方法须一致，静态同规则；名称重复/环/链深 >16 抛错），省略构造器时继承基类构造器（`ctorInherited`），dts 发射 `declare class D extends B`（不重复基类成员、继承构造器省略 `constructor`，基类须同模块导出 `klass`），名义类链 `leq` 经既有 `getClassChain` 生效；嵌套 `klass`（`extends` 槽除外）、多继承/mixin、构造器返回声明/overload、静态 `ref("This")` 继续 fail-closed，类值 Abs→契约反向投影仍保持 `undefined`，guard/schema/standard 不投影类值。泛型/符号条件类型继续显式 unsupported：`when` 对未解析 `ref`、自由 `bind`、`any`/`unknown`、部分重叠统一报“conditional not statically decidable”；不新增第二 IR 或符号求值器。合同缓存 v9 补齐 `binder`/`ref`/`relational` 与 `binders` 往返（P2.13 升至 v12；P2.14 升至 v15）。 |
| 依赖包契约 `*.nudo.js`（P2.0） | **首批已落地（2026-12-21）；受限运行时子集** | manifest 入口 `package.json#nudo.contracts` 优先、`exports.nudo` 回退；校验子路径/包内路径/`*.nudo.js`/存在/`files` 包含；损坏或缺失 fail-closed 为 `nudo:contract-load`，不静默回退 `.d.ts`/实现观测。默认只执行受限 AST 声明子集（`@nudojs/core` 构建器、包内相对 `.nudo.js`、常量/对象/数组/纯运算符/箭头函数 helper/`lazy`/简单 `if`/re-export；预算 64 模块、256 KiB、200k 步、64 深度），不暴露 `process`/`require`/`globalThis`/`eval`/`Function`/原型成员。模块图优先用包契约导出，check 通过 `loadModule.packageContract` 能力消费并做位置形参映射；依赖/通用 memo 键含契约闭包指纹。未声明 `node_modules/**/*.nudo.js` 仍不加载；worker 执行隔离见 P2.9 行（trust 见 P2.1、契约→`.d.ts` 见 P2.2、API 治理见 P2.3、deprecation 标记见 P2.4、调用点告警见 P2.5、Ed25519 签名见 P2.6 行）。 |
| 依赖包契约显式信任（P2.1） | **已落地（2026-12-21）；完整可信 JS，P2.9/P2.10 worker + Node 权限模型沙箱，P2.12 Linux+bwrap OS 沙箱（限定平台）** | 消费者 `package.json#nudo.packageContractTrust`（数组或 `{ allow: [...] }`，精确包名/简单 `*` 通配）从最近含 `nudo` 配置的祖先包解析，依赖包不能自授信；默认仍只受限 AST 子集。显式信任的包先试受限运行时，失败才回退到完整 sidecar JS（`execNudoModule`，可访问宿主 JS 能力），保留包根相对 `.nudo.js`/`.nudo.mjs` 与模块/字符预算；信任状态进契约指纹/缓存键。消费者 `packageContractTrust.keys` 可固定 Ed25519 公钥并要求匹配 `nudo.contractSignatures`（P2.6）；P2.9/P2.10 起可信 JS 回退在独立 worker + Node 权限模型沙箱中执行并可超时终止（只读运行包/契约包，禁止 fs 写/子进程/支持版本的网络等），但非 OS 级 seccomp/namespace/容器沙箱，仅用于已审查包。 |
| 包契约 → `.d.ts` 单向投影（P2.2 + P2.13 + P2.14） | **已落地（2026-12-22）；`klass` 发射 `declare class`（含 `extends`），普通对象袋投影为对象类型** | `nudo export --format dts <file.nudo.js\|file.nudo.mjs>` 将显式本地契约文件经 `constraintToEntryAbs` → 共享 dts face/发射器投影：`fn()` 形参/返回（optional/rest/overload 逐 arm/bind·ref 泛型/readonly/record/index/tuple/eff/brand 既有降级台账）、零形参 `fn({}, T)` 的 `()`、值约束 `export declare const`、`klass` 输出 `declare class`（constructor/实例字段与方法/静态成员/`@deprecated`，实例方法 `ref("This")` 解析为类名；P2.14 `extends` 输出 `class D extends B`、不重复基类成员、继承构造器省略 `constructor`，基类须为同模块导出 `klass` 否则 `nudo:contract-load`）、escape marker（`...args: unknown[]`）、default/re-export 扁平化导出；普通对象袋递归投影为对象类型（不猜测 class 语义），对象袋内非法成员 fail-closed；`--out` stem 去 `.nudo`（`api.nudo.js` → `api.d.ts`）并沿用 marker/覆盖策略；无 tsc 权威/有效性闸门。CLI 显式本地文件先试受限运行时、失败回退可信 JS（等价本地侧车宿主 JS 权限，非沙箱）；编程 API 默认仅受限运行时，需显式 `{trusted:true}`。任意非约束值/非法对象袋 `nudo:contract-not-projectable`，加载/语法/非法 marker/类契约非法形态 `nudo:contract-load`；诊断非空不输出/不落盘。不保留 re-export 原始语句；worker 执行隔离见 P2.9 行（API diff/健康检查见 P2.3 行，deprecation/调用点告警/签名见 P2.4–P2.6 行）。 |
| 包契约治理：API hash / 兼容性 diff / 健康检查（P2.3） | **已落地（2026-12-21）；diff 保守** | `describePackageContractApi` / `packageContractApiHash`（`nudo-package-api-v1`，导出与字段排序、lazy 展开深度 64、环/函数/符号/非纯对象 fail-closed）输出 `sha256:<hex>`；`diffPackageContractApis` 新增=`compatible`、删除/任何变化=`breaking`（保守，不宣称未审阅语义兼容）。`package.json#nudo.contractApiHashes` 声明期望 hash：manifest 形状非法 `nudo:contract-load`，实际不匹配在依赖解析与健康检查 fail-closed 为 `nudo:contract-version-mismatch`（不回退观测/`.d.ts`）；实际 API hash 与 manifest/信任状态进入缓存指纹。`checkPackageContractHealth` 与 `nudo contract --api-hash` / `--api-diff <base> [--fail-on-breaking]` / `--health [pkgDir]` 提供包治理/CI 门禁；健康检查默认受限运行时，`--trusted` 显式允许可信 JS 回退；无契约声明仅发 `nudo:contract-missing`（info）。worker 执行隔离见 P2.9 行（签名校验见 P2.6 行）。 |
| 包契约 deprecation 标记（P2.4/P2.7） | **已落地（2026-12-21；P2.7 补齐 escape marker，2026-12-22）** | `fn(...).deprecated(reason?)` / 值约束 `.deprecated(reason?)` 作为导出根元数据（reason trim/≤512/非字符串构造期 throw；嵌套字段/形参/返回/宏输入 fail-closed；不改变 Abs 域与 check 义务）。传播：`EffectiveContract.deprecation`、契约缓存 v11（P2.13 起 v12）、`nudo contract` 行 `[deprecated]` 与 JSON `deprecation`、dts `@deprecated` JSDoc（函数/重载/默认/值声明/escape marker）、包 API hash/display、健康检查 `deprecations` + `nudo:contract-deprecated` info。P2.7：escape marker `{ skip/opaque, deprecated: true \| reason }` 与 `fn(..., { deprecated })` 支持；`deprecated` 非 true/字符串、超 512 字符、未知键 fail-closed；P2.5 已补调用点告警。 |
| 包契约验签/调用点告警（P2.5/P2.6） | **P2.5 已落地（2026-12-22）；P2.6 签名已落地（2026-12-22）；P2.9/P2.10 worker + 权限模型沙箱与 P2.12 Linux+bwrap OS 沙箱** | P2.5：`scan-literal-calls.ts` 在调用点解析到被调方 `EffectiveContract.deprecation` 时发 `nudo:contract-deprecated` warning（带 reason、行列号、替换建议）；覆盖同文件/侧车本地调用、`.call`/`.apply` 间接调用、跨文件导入与包契约调用；声明处与非弃用导出不告警；不改变 Abs/执法义务、签名或 exit 门禁。P2.6：`nudo.contractSignatures[subpath]`（Ed25519 canonical base64url）绑定包名/版本/子路径/声明 API hash 与静态相对 `.nudo.js` 闭包 SHA-256；消费者 `packageContractTrust.keys` 固定公钥后，受信任包契约在执行前验签，缺失/未知 key/篡改 fail-closed `nudo:contract-signature`；非法 keys 配置按空 trust；keySet 指纹进缓存；`nudo contract --sign <file> --key-id <id> --key <private.pem>` 打印 manifest 声明（不改 package.json）。限制：不覆盖受信任 JS 动态读取的非契约文件；显式 `loadPackageContractFile`/`export`/`--health` 不读消费者 key pin；worker 执行隔离与权限模型沙箱见 P2.9/P2.10 行；仍无 OS 级安全沙箱。 |
| 包契约可信 JS worker 隔离与 Node 权限沙箱（P2.9/P2.10） | **已落地（2026-12-23）；非 OS 级安全沙箱** | 受限运行时失败后，可信 JS 回退在独立 `worker_threads` worker 中执行：`package-contract-worker.ts` 跑同一 `execNudoModule` + CJS/re-export 改写 + `validateContractExports`；导出约束经 `package-contract-transfer.ts`（`nudo-package-contract-graph-v1`）编码为 plain graph 经 `SharedArrayBuffer`+`MessagePort` 同步回传；保留共享身份、循环 `lazy()` thunk 与 `int`/`readonly`/deprecation 归一化；函数/符号/非 plain 对象/访问器/超大图在 worker 编码期 fail-closed。主线程有界等待（`NUDO_PACKAGE_CONTRACT_WORKER_TIMEOUT_MS` 默认 10000ms；旧生代 `NUDO_PACKAGE_CONTRACT_WORKER_MAX_OLD_MB` 默认 512，0 关闭）后强制 terminate，防止定时器/异步任务残留；启动失败/超时/非法响应均 `nudo:contract-load` 不回退主线程执行。P2.10：worker `execArgv` 强制 `--permission`（Node 22 回退 `--experimental-permission`），不授予 fs 写/子进程/addons/WASI/FFI/inspector、支持版本的网络与 dist 模式 worker；dist 只读 service dist + 运行依赖包根（含 pnpm symlink/祖先 node_modules）+ 契约包根/契约文件；source 模式因 tsx/esbuild 放宽工作区读与 `--allow-worker`；`env` 仅传 `PATH`/预算变量/tsx 配置，stdout/stderr 隔离；无 permission 模型支持 fail-closed。**边界**：Node 权限模型不是 OS 级 seccomp/namespace/容器沙箱，较早无 net 权限面的 Node 网络约束不保证；source 模式读面较宽。 |
| 包契约 CommonJS 静态导出与可信 re-export（P2.8） | **已落地（2026-12-22）；仅静态顶层形式** | `exports.foo = <expr>`、`module.exports.foo = <expr>`、`module.exports = { foo: <expr>, bar }`（展开命名导出）与 `module.exports = <expr>`（绑定 `default`）进入受限解释器与可信 JS 预改写；按声明顺序并入同一导出命名空间，重复/保留名 fail-closed；动态键/复合赋值/非顶层/重赋值 `exports`/object method·getter·computed·spread 与顶层 `module`/`exports` 绑定显式报错。可信回退将具名 `export { … } from` 改写为 `import` + 别名导出（不泄漏内部临时名），并显式拒绝 `export *`/`export * as`（`nudo:contract-load`；受限运行时仍支持）。CJS/re-export 发布边界见协议 §3/§8.8；worker 执行隔离与权限模型沙箱见 P2.9/P2.10 行；仍无 OS 级安全沙箱。 |
| LSP 包契约消费（P2.11） | **已落地（2026-12-23）** | `packages/lsp/src/validation.ts` 的 `makeBufferAwareLoadModule` 保持 open-buffer 优先级的同时，将 `defaultLoadModule` 的 `resolvePath` / `loadExternalModule` / `packageContract` 能力透传到包装函数（非枚举，与 service guarded loader 一致）；LSP `checkToLspDiagnostics`、module graph/agent 通道与 `loadModuleDepsFingerprint` 因此与 CLI 共用包契约 resolver/trust/签名/指纹路径；未改变 open buffer 解析候选与磁盘回退。 |
| 包契约 Linux bubblewrap OS 沙箱（P2.12） | **已落地（2026-12-23）；依赖 bwrap 与 Linux namespace** | `package-contract.ts` 的 `executeTrustedContractRuntimeOsSandbox` 在 Linux 且 bwrap preflight 成功时，以 `bwrap --unshare-pid --unshare-net --unshare-ipc --unshare-uts --die-with-parent --new-session --clearenv` 子进程执行可信 JS；只读挂载 `/usr`、动态库、Node 目录、递归运行时/依赖 roots 与契约 `pkgRoot`，结果目录绑定 `/out` 并仅允许写 `/out/result.json`，新 `/proc`/`/dev`；`package-contract-worker.ts` 双模式（worker MessagePort / child argv + JSON graph）复用图 codec。bwrap preflight 失败或非 Linux 自动回退 P2.9/P2.10 worker+权限模型；`NUDO_PACKAGE_CONTRACT_OS_SANDBOX=0` 禁用、`NUDO_PACKAGE_CONTRACT_BWRAP` 覆盖路径；超时/失败/坏结果 fail-closed。仍非自定义 seccomp，非 Linux/无 bwrap 环境无 OS namespace 沙箱。 |
| 契约覆盖率报告/门禁（P3.1） | **已落地（2026-12-22）；仅导出可调用面、非质量证明** | `nudo contract --coverage <paths...> [--min-coverage <percent>] [--json]` 复用 `contractSurface`：仅统计 `kind: "export"` 的可调用条目（函数及类/对象方法；本地辅助排除），`handwritten`/`generated` 计为已覆盖，`implicit` 未覆盖；文件无导出可调用条目显式报告 `total: 0` / `100%`。`--min-coverage` 按聚合 `covered/total` 设门禁（低于阈值 exit `1`），侧车装载诊断仍 fail-closed；JSON 为单对象 `{ ok, minCoverage?, total, covered, handwritten, generated, implicit, coverage, files[], pathErrors?, targetErrors?, diagnostics? }`。覆盖率只是编写信号，弱契约仍算已覆盖，不等于质量证明；构造器/非函数导出不在该表面内。 |
| 契约 lint/format（P3.2） | **已落地（2026-12-22）；仅生成段元数据可格式化，非契约质量证明** | `nudo contract --lint <paths...> [--json]` 复用 `contractSurface`（始终加载侧车）报告装载/绑定/额外形参/矛盾/不可判定合取，并扫描 `*.nudo.js`/`*.nudo.ts` 的 `@generated` 段头、`// source:`、`// evidence: local\|external`、`// derived-from:`；样式问题用 `nudo:contract-lint`（error，退出 `1`），可修复者提示 `--format`，缺失/非法元数据提示 `--emit`。`nudo contract --format <paths...> [--write] [--json]` 默认只预览 diff；`--write` 原子写盘；只规范化生成段头与已知元数据行的空白/大小写，绝不改手写代码、约束表达式、注释、BOM 或行尾；缺失元数据不发明；不可解析侧车 fail-closed。`--lint`/`--format` 与其它 contract 模式互斥，JSON 为单对象 `{ ok, ... files[] }`；`--format --write` 允许与 `--json` 同用。 |
| 契约修复 actions（P3.3） | **已落地（2026-12-22）；单一来源、命令只读/元数据级** | 契约族诊断在各机器面使用同一 `CheckAction` 枚举（新增 `format`），全部由 core `actionsForIssue` 单一来源派生：`check --json`（`issues[].actions`）、`test --json`（带 `code` 的 `diagnostics[].actions`）、`contract --lint/--coverage --json`（`diagnostics[].actions`；`fix` 只是首个动作的文本形式）与 `contract --health --json`（`diagnostics[].actions`）。逐码：`contract-load` → 只读 `nudo contract --lint <file>`；`contract-param-mismatch` → `relax`（hint = 合法形参名，label 点名对不上的）+ `draft`；`contract-conflict` → `relax` + `draft`；`contract-deprecated` → `callsite`（hint = 弃用原因/替代 API）；`contract-entry-only` → `draft`；`contract-lint` → 可格式化时 `format` + `emit`，否则 `emit`；`contract-missing` → `draft`；`contract-version-mismatch` → `nudo contract --api-hash <contract>`；`contract-signature`/`name-clash`/`cycle`/`analysis-failed` → 仅 `info`。带目标的命令把信封文件附在末位（路径需要时 POSIX 单引号引用；`check`/`test`/`--health` 为绝对路径，`--lint`/`--coverage` 为 cwd 相对路径）；没有任何一条会改写契约文本；P3.7 起 `--fix`/LSP 仅物化安全子集（`contract-param-mismatch` 的 `relax` 与 `contract-lint` 的 `format`），其余仍不自动改写。 |
| 契约模板与侧车复用（P3.4） | **已落地（2026-12-22）；只读模板输出** | `nudo contract --template <kind>` 输出官方模板（`fn`/`shapes`/`klass`/`package`/`directive`；stdout 可直接重定向为文件，`--json` 回显 `{ ok, kind, summary, filename, source }`），拒绝未知 kind、位置参数与模式混用；侧车复用仍走 `/// @nudo:import` 与相对 `.nudo.js` 导入（含包契约仅允许包根内相对 `.nudo.js`/`.nudo.mjs`），模板不发明项目义务。 |
| 迁移契约草稿/发布集成（P3.5） | **已落地（2026-12-22）；建议性，不改 package.json** | `nudo-migrate plan/apply --contracts` 在信封与报告附带 `contracts` 工作流：逐目标 `sidecar`/`draft`/`subpath` 与 `draft`/`lint`/`emit`/`coverage`/`apiHash` 命令、同级或产物 `.d.ts` 的 `nudo contract --from-dts` 预检步骤、建议 `nudo.contracts` 条目与发布命令/说明；`apply --write --contracts` 生成可审阅 `*.nudo.draft.js`（不提升为 ambient 侧车），`package.json` 永不改写；`fromDts` 仅探测已存在声明文件。 |
| 契约草稿显式提升（P3.10） | **已落地（2026-12-23）；默认预览、不改源码/`package.json`** | `nudo contract --accept <draft...> [--write] [--dry-run] [--force] [--json]` 把审阅后的 `*.nudo.draft.js` / `*.nudo.draft.ts` 提升为同源正式侧车（剥离 draft 头部）；写入前经 `execNudoModule` + `isNudoConstraint` 校验，既有目标需 `--force`，无效草稿/非 draft/越界/`node_modules` fail-closed；与其它 contract 模式及旗标互斥。 |
| LSP workspace 契约诊断（P3.6） | **已落地（2026-12-22）；有界扫描 + 契约模块仅语法检查** | LSP `diagnosticProvider.workspaceDiagnostics: true` 并注册 `workspace/diagnostic`：有界确定性扫描工作区根（跳过 `node_modules`/`.git`/点目录，不跳过 `dist`/`build`），带同名侧车的源文件复用与 `textDocument/diagnostic` 同一共享 pull 收集器（`collectPullDiagnostics`），`*.nudo.js`/`*.nudo.mjs`/`*.nudo.ts` 只报语法错误；上限 200 目标/4000 目录，结果按路径排序；`workspace/diagnostic` 仅返回报告，不替代 push/pull 文档诊断。 |
| LSP 增量 pull 诊断（P4.3） | **已落地（2026-12-23）** | `workspace/diagnostic` 报告带确定性 `resultId`，按客户端 `previousResultIds` 返回 `kind: "unchanged"`（省略 items）；每个 LSP server 实例持有按目标路径有界的报告缓存，键含内容指纹、打开文档版本与项目配置，watched 文件 / 依赖 buffer / 配置 / 工作区根变更时清空；修复未打开文件在固定版本下源码变化仍命中旧 `AnalysisResult` 的 stale 结果（`sourceHash` 纳入 `getCachedOrAnalyze` 命中条件）。`textDocument/diagnostic` 报告同口径 `resultId`（未知 / 非目标文档返回稳定空报告；陈旧 / 错误回落保持 `version: undefined`）。 |
| 枚举成员的 LSP 导航边界 | **按设计不导航（非名字位）** | 顶层 `export enum` 的定义 / 改名由既有 LSP 测试覆盖（`lsp-symbols.test.ts` 的 `findExportDefinition` 与 `lsp-navigation-references.test.ts` 的类型位导航）；枚举成员名与 `Color.Red` 成员访问是刻意的**非名字位**，不提供 definition / references / prepareRename，也不回落同名绑定（钉在 `packages/lsp/src/__tests__/lsp-navigation-references.test.ts`）。不支持枚举成员导航。 |
| 契约族 quickfix 物化 + `--api-diff` 机器动作（P3.7） | **已落地（2026-12-22）；只做安全改写** | `materializeAction` 新增 `contract-param-mismatch` 的 `relax`（侧车形参键改名到唯一未用 formal，经合成侧车复检才标 `[fix]`，多候选/多未知形参不下发）与 `contract-lint` 的 `format`（`formatGeneratedMetadataText` 元数据规范化）；`check --fix` 与 LSP code actions 共用（LSP 透传 `actual`）。`nudo contract --api-diff --json` 每项 change 与顶层带 `actions[]`（breaking 加 `callsite` + hint 导出名；每项加 `emit` `nudo contract --api-hash <target>`）；`contract-deprecated`/`contract-load`/conflict 仍不自动改写契约语义。 |
| 调用点经验泛化（P3） | **明确不做** | 不入主路径（hof-relations） |
| 手写 Node env leaf-clean | **已收窄** | 高频面 options/Date/null/Record 具体化；残余 `any` 仅真无约束参（`assert.*` value、`util.format` 混参、`util.types.*` 谓词入参）— 见 `tmp/reports/env-coverage-baseline.md`（`pnpm run coverage:env` 生成） |
| 混合 `+` 粗化 | **已收窄** | number⊗obj/unknown 等 → `number\|string`（不再纯 unknown）；粗化本身仍是纪律 |
| LSP 客户端 UI 缺口 | 跟踪表已建 | [`lsp-client-gaps.md`](./lsp-client-gaps.md)（LSP-G1…；文档同步 LSP-G5 已关） |
| 模块顶层必抛（`module-throw`） | **已收口**（句法证据） | 顶层语句序列**无条件**执行的 `throw` ⇒ 模块永远不可导入 ⇒ error 级 `nudo:module-throw`（每模块一条；`--entry-throws off` / `--ignore-throws <Kind>` 放行）。**召回边界**：条件抛（宿主守卫）、try 内抛、以及**没有顶层 `throw` 语句**的引擎判定抛（真实包 `typescript` / `react-dom` / `vitest` 中 6 个文件如此回落，其中 react-dom 的 cjs bundle 原生可装载）**不报** —— 引擎的「必抛」混着宿主 API 近似的产物，不是关于程序的证据（判据见 `check-may-throw.ts` 的 `definiteModuleThrowOf`） |
| 生成器体惰性（Bug 212） | **值面 + 线性安全体真挂起已闭合；fallback 效果时间轴与局部时序收口（2026-12-27）** | **2026-12-27 更新**：安全 replay 扩到外层 catch 链与 inner pre-catch finalizer（finalizer 安全 guard `YIELD_FINALLY_UNSAFE`，内→外顺序与抛出替换保持 native 语义）；delegate `.throw` 扩到 inner catch 吸收后的纯/常量非 terminal 外层续体与 terminal finalizer 顺序；async generator 同口径。**2026-12-26 更新（第二轮）**：在安全子集内补 catch 体重放与 `yield*` 委托 `.throw` 精度——转译器为直接 terminal generator `try/catch` 发射 replay thunk（catch 无 `yield`/`return`/`break`/`continue`/`await`/`var` 且无外层活动 catch），`.throw()` 恢复挂起点后执行 catch，写入/软 may-throw 在 `.throw()` 步落盘并区分确定抛出；finalizer 按 pre-/post-catch 顺序拆分且完成后的 `.throw()` 不再重复重放。新增 delegate `throwAt` rewind registry：`yield*` 委托 `.throw(e)` 在消费步内重放真实内层 `.throw` 路径，内层 catch 写入/抛出可精确传播，terminal 匹配折 `done:true`，非 terminal/不安全 continuation 宽化捕获绑定。**剩余边界（仍未闭合）**：catch 含 `yield`/`return`/`await` 或不安全活动 catch 仍保守宽化；delegate `.throw` 非 terminal 外层续体仅在无写绑定/无捕获名重叠/安全 finalizer 时精确，写绑定或 unsafe finalizer 仍保守；fallback 任意宿主调用非绑定副作用时序（全量 CPS）；`finally` 含 `yield`/`return` 维持 ABS-13 保守口径。**2026-12-26 更新（第一轮）**：在既有架构内补齐局部时序——`runWithCollectorScope(Sync)` 收口按 store 排空 `drainPendingGens`（直接 `runTranspiled`/`$call` 顶层生成器一致）；async 生成器拒绝 promise 去掉二次包裹（`promise<never>`）并支持 async 生成器 `yield*` 委托与 rejected `.return` 转发；fallback 未启动 `.return()`/`.throw()` 恢复 `frame.pre` 事前快照（exact）；`.throw()` 进 catch 宽化 catch 写入绑定为 `unknown` 且对无 yield catch 安全重放 finalizer（catch+finally 用例 `true`）；`yield*` 委托按 `consumed` 映射效果/显式 throw 段号并允许外层 catch 恢复；生成器快照扩展前导 let/const 与 `__nudoCell_` 别名伙伴（`b.v`/`a===b` 不再错值）。测试 `gen-local-timing.test.ts`（20 例）。**剩余边界（仍未闭合）**：catch 体本身不重放（写入宽化 `unknown`）；委托 `.throw` 进内层 catch 仅保守未知结果；fallback 任意宿主调用非绑定副作用时序（全量 CPS）；`finally` 含 `yield`/`return` 维持 ABS-13 保守口径。**2026-12-17 更新**：同步生成器分两路——① 所有 `yield` 位于生成器级内联安全位置（无分支/循环/try/`yield*`/类/async）时，转译成宿主生成器 `function*` + `$gen(..., live=true)`，按 `next()` 逐段推进，宿主调用 / may-throw / 显式 throw / return 在正确的消费步表面；② fallback 体（分支/循环/try/`yield*`/async generator）仍首消费点收集，但 may-throw 软效果与显式 throw 按 yield 段号记录并在对应消费步表面（try 内或抽象多臂合并时保守归首段）。**剩余边界**：fallback 体的任意宿主调用非绑定副作用仍整体在首次消费点执行（未全量 CPS）；`finally` 含 `yield`/`return` 维持 ABS-13 保守口径。见 [`generator-laziness.md`](./generator-laziness.md)「2026-12-17 实施记录」与 `gen-true-suspension.test.ts`。**2026-11-07 更新（历史）**：步骤 3（延迟体到首消费点）与步骤 4（挂起点绑定回放）均已落地 ⇒ §1.6 四行 native 值 `0` / `""` / `1` / `"a"` **全部逐点精确**；连续 `next()`、跨函数消费叠加、迭代 drain 亦精确；路径敏感 / `yield*` 委托 / 未启动生成器的 `.return()` 由 sound 守卫回退到 join。以下为 2026-11-04 步骤 1 时点的历史存档：生成器体在**构造期**就跑完 ⇒ 外层绑定被提前改写，且改成一个**在任何原生观测点都不成立**的值（引擎 `1` / 原生 `0`）。两条硬约束：① **eager 收集是值域/签名面的承重结构**（元素域与 `conf` 构造期烘进 shape ⇒ 惰性化会把 `Generator<any \| number>` 退成 `Generator<unknown>`，并降 `conf` ⇒ 冲击 L1/L2 门禁精度）；② **外层绑定的写穿在 runtime 侧无句柄可拦**（转译产物是闭包变量的裸 JS 赋值，`$assignRecord` 只观测、返回值被丢弃）⇒ 任何修法都要先有转译侧钩子。**最小修法（纯转译侧、不动公开面）**：在 `$gen` 的体外套「自由写快照 + `$join` 折回」，复用仓里已有的 `collectFreeAssignedNames` ⇒ 把「确定的错值」变成 **sound 的过近似**（`0\|1` 而非 `1`）；逐点精确需「真挂起」（另立族）。完整数据流 / 消费面清单 / 分步路径 → [`generator-laziness.md`](./generator-laziness.md)。**步骤 1 已落地（2026-11-04）**：四个 `$gen` 发射点统一「自由写快照 + `$join` 折回」（`exec/transpile/emit.ts` 的 `genOuterFreeWriteNames` / `genFreeWriteWrap`）⇒ wrong-exact 消灭（`1`→`0\|1`、`"ab"`→`""\|"ab"`、`5`→`0\|5`；元素面/`conf` 承重与「不写外层绑定」的产物**不变**）；残余 = 首个 yield 挂起点的中间值（native `1` / `"a"`）不在 join 内——需 A1 步骤 3/4（本批次明确停点；步骤 2 的触发点骨架已零回归落地，见 `generator-laziness.md`）。回归钉：`eval--generator-body-eager.part.ts`、`gen-trigger-skeleton.test.ts`、`eval-generator-cross-function-consume.test.ts`。**同类的 A 类欠账共 10 个编号**（A3 / A4 / A5 / A6 / A7 已修，A1 步骤 1 已落地）统一登记在 [`architecture-debt.md`](./architecture-debt.md)。**2026-11-05：`Abs.facets` 的 `callable` / `protoOwnKeys` / `brand` 三槽承载位已逐条启用**，无需再动 `Shape` 判别联合，`leqAbs` 既有接受集未变；三槽各自独立基线 + 全仓回归零新增失败 ⇒ 分步方案、接线明细与残余边界见台账「受控 minor 执行方案」节。**仍约束决策**的只剩一类：① **A1 步骤 3/4 真挂起**（引擎内核改造；步骤 2 的触发点骨架与协议面旁路已零回归落地，但 `conf` 可提升 / 首消费点 / 真挂起属独立成族 + 独立全仓基线；**2026-11-06 独立成族轮把停点从文档推断升级为 5 组实测**：构造期空体 ⇒ 100 失败、无元素槽 ⇒ dts 退 `Generator<unknown>`、`snapshotAbs` 副本丢补写、body thunk 是活绑定但重跑重复副作用 ⇒ 详见 `generator-laziness.md`「2026-11-06 独立成族轮」）。**已收口**：nudo any / TS unknown 的翻译口径（2026-11-06 产品裁定 ⇒ TS 投影面全局归一，dts 与 zod / standard / guard 四面同口径；nudo 展示面仍区分 any 与 unknown；BUG-076 文档矛盾关闭，Bug 544 的 TS2571 改判为正确提示）、「静态 yield 域推断 vs 接受 `Generator<unknown>` 降级」的产品拍板（2026-11-06 符号 yield 域 PoC 用 14 形态 / 0 unsound / 回填零精度损失实证关闭 ⇒ 走推断通道，降级只作失败回退；接产绑定步骤 3；退化档 `any` → `unknown` 已于 2026-11-06 第五轮归一落地，见 `generator-laziness.md`「TS 投影面归一」节；**末轮复核实测：归一后体延后仍 100 条生成器族回归 ⇒ 归一不解锁步骤 3 的值面**，步骤 3 可立项但需独立成族）、第三种静态元素域通道（`AbsFacets.genElements` 显式承载 + dts 同源投影 + 返回注解降级为一致性诊断；**⚠️ 不解锁步骤 3**，理由见 `generator-laziness.md` 「第三种已落地」节）、schema / standard / guard 生成器身份投影（2026-11-05 产品裁决「收紧是 bug、不判定为 breaking 变更」⇒ 三面按 `facets.brand` 统一收紧，按 soundness patch 发布；2026-11-06 补齐嵌套字段递归投影并实测跨 realm 判据后保留 `toStringTag` 口径；`z.instanceof` 路径仍不可行，见台账实施记录与 `emit-generator-identity-poc.test.ts`）、A2 声明/收割面确定抛（含 `HARVEST_DISK_ABI` v15）、A10 内建原型自有键集（宿主采集对拍）与用户类原型交错定义序（`EvalClassSpec.protoMemberOrder`）、A11 TReturn（`Generator<T, TReturn>`）与 TNext **保守域**（第三实参 `unknown`，与 TS 默认值等价；真实 `.next(v)` 入参域仍依赖 A1 步骤 4）  **2026-11-07 步骤 3 已落地**（触发式填充 + 求值收口排空 + 别名广播；构造点收敛为精确值、跨函数消费读到消费期绑定；**剩余仅步骤 4 真挂起**，见 `generator-laziness.md`「步骤 3 实施记录」） |
| ADR 0001 入口事实单源 | **已收口（入口 / 绑定 / 导出 / 类构造器事实单源）** | `check` 与 service 共用 `SemanticIndex.entryInfos`（带节点 / 语句 / 13 种入口形态 / 结构化 `exported`）。service `collectTopLevelFunctions`（`packages/service/src/entry-face.ts`）是入口表的只读投影，不再自带登记规则；类名入口 / 无节点别名槽不投影。BUG-016/017/023/024 涉及的函数入口名（`m`、`default.m`、`C.m`、`K.m` / `L.lm` 等）由 `packages/service/src/__tests__/entry-census-parity.test.ts` 常驻对拍（与 `check` 同源）。`packages/service/src/emit/callable-projection.ts`（body-read-types / contract-draft）亦经 `collectTopLevelFunctions` / `entryInfosOf` 读同一入口表，旧 `walk-top-callables.ts` 已删除。**已迁入索引的绑定 / 导出槽事实**：service `collectBindings`（`analyzer-ast.ts`）投影 `SemanticIndex.topLevelBindingDecls`（经 `entry-face.ts` 的 `topLevelBindingDeclsOf`，不再遍历 `Program.body`）；core `algebra/contract/export-slot.ts` 的 `resolveExportSlotCall` 只查索引的 `exportSpecifiers` / `exportSlotInfos` / `cjsObjectExportMembers` / `cjsSlotAliases`，不再枚举 AST 导出形态。类构造器与单 CJS 函数导出事实也已迁入索引：`SemanticIndex.classConstructorNodes`（类节点 start → 显式构造器方法节点）与 `SemanticIndex.singleCjsFunctionExport`（唯一顶层 `module.exports = <function>` 赋值链的最深函数节点；多条 / 非函数为 null），service `classConstructorNodeOf` / `findSingleModuleExportsFunction` 只读索引（不扫类体 / `Program.body`）。ADR 0001 入口 / 绑定 / 导出 / 类构造器事实全部单源在 `SemanticIndex`，无残余非索引 AST 扫描；按 §10 决议 4 **不设豁免白名单**；新入口形态只在索引一处登记 |
| `this` 类型节点（注解面） | **设计限制，不闭环** | `this` 类型节点映射为 `any`：Abs 没有多态 `this` 维度，加进去等于改 Abs 模型（ADR 0001 §3 的非目标）。`export --format dts` 同样剥除并忽略 TS 注解，不保留 `this` 类型节点 |
| 模板字面量类型注解（注解面，`` `u${number}` ``） | **设计限制，不闭环** | Abs 没有字符串模式维度：显式类型映射工具（`ts-type-shape`）按 `string` 映射，不校验字符串模式；**Route A 分析面剥除并忽略 TS 注解**（入口无约束参显示 `any`，不读取注解模式，见 §1.4.1）；TS 输入的 dts 同样只走 Abs/contract 单向投影（不读注解，不保留模板字面量类型语法；TS 专有导出列入 `unpublishedExports`）。闭环需要给 Abs 加模式槽并让各消费面共同读取，未做 |
| 元组的前导变长 / 固定后缀（注解面） | **设计限制，不闭环** | Abs 元组形状是「固定前缀 + 尾部 rest」：`[...string[], number]` 无法表达，映射为 `(number \| string)[]`——这是该形状能给出的**最紧的可靠拓宽**（TS checker 对 `t[0]` / `t[t.length-1]` / `length` 的读取结果与引擎一致，只丢调用点的可赋值性检查）。精确建模需要给 Abs 加槽（非目标），不是索引或映射的缺口。`[...(string[] \| number[]), boolean]` 因「位置猜不出 ⇒ 不映射」规则落到 `any` + `nudo:annotation-unresolved`，同属该限制的边角 |
| 分类口径：`leqAbs` 的近似 | **设计限制，不闭环** | `leqAbs`（`packages/core/src/algebra/leq.ts`）的 fn 参数逆变/返回协变只在双侧都带 `paramTypes` 时检查，否则只看最小元数与返回；不检查索引签名的键域；brand 名义按同名或 `getClassChain` 类链判；`formatAbs` 不显示 symbol 键槽。因此函数类型域的 parity 只能逐条看，不能只看 `leqAbs`；文本 / 节点等价性按逐位值域判 |
| arr 符号下标读的界内证明 | **口径**（2026-12-20） | `arr` 形长度无上界 / 可为空，下标读（具体 `xs[0]` 与抽象 `xs[i]` 同口径）默认并入 `oobUndef` marker（`element \| undefined`）；抽象下标仅当可证整数（整数 literal 或 `.int()` 谓词的 `eq(t % 1, 0)`）且 `i ≥ 0` 与 `i < xs.length` 同时可证（Φ / 下标 pred 的事实，长度项与 `.length` 读同源 `lenTermOf`）时 `xs[i]` 取元素域；常量下标走同类长度下界证明（`provableLengthMin`：Φ 证得 `len > idx`，如 `xs.length > 0` ⇒ `xs[0]`）时取元素域，无守卫或守卫后变异仍含 undefined。tuple 接收者长度已知，越界位仍显式读 undefined。**不建模**：非整数下标（`0.5` / NaN 原生读出 undefined；仅 `number()` 证据时保留 undefined 臂，不再假精确）与稀疏洞；**仍保留**：负下标（单守卫 `i < xs.length` 不收窄，值域并入 undefined；OOB marker 下游成员 / `.length` 读按 issue #98 压制 may-throw）。实现 `exec/runtime/containers/arr-index.ts` 的 `$idx` / `indexProvablyInBounds`、`tuple-view.ts` 的 `provableLengthMin`；钉在 `check-guard-conjunction-185.test.ts`、`arr-index-open-oob.test.ts` |
| 未绑定的 `Iterable<T>`（注解面） | **已建模**（2026-12-07；`Iterator` 协议边界 2026-12-20） | 形参 / 变量注解 `Iterable<T>` 解析为**带迭代协议面的入口域**（不再映射成 `{}`、不再报 `nudo:annotation-unresolved`）：`for…of` / spread / 解构的元素域取类型实参 `T`，长度不可知 ⇒ 结果是 `T[]` 而不是定长元组；`AsyncIterable<T>` 的 `for await` 同源；对象类型里手写的 `[Symbol.iterator](): Iterator<T>` 成员同口径（`annotation-entry-domain.test.ts`「迭代协议注解的入口域」）。**边界**：不带类型实参的 `Iterable` 是 `any[]`；纯 `Iterator<T>` / `AsyncIterator<T>` 不保证 `Symbol.iterator`（`IterableIterator` / `AsyncIterableIterator` 才保证）：映射的 `@@iterator` 槽为可选 ⇒ spread / for-of 保留 `T[]` 元素域但记 may TypeError（不再假绿）；`AsyncIterableIterator` 的 `@@asyncIterator` 为必需、同步 `@@iterator` 仍为可选。钉在 `eval-collection-ctor-iterables.test.ts`、`ts-type-mapping-parity.test.ts` |
| 类 / 对象字面量访问器（getter / setter）的普查口径 | **getter 已收口（类 + 对象字面量）；setter 是边界**（2026-12-17 复核） | 类与对象字面量的 **getter 是函数入口**（类名 `Owner.key`、对象裸成员名；零形参；返回位 = **读属性**的结果，类接收者按构造器形参域构造、对象字面量按宿主对象；继承与静态 getter 同理）：签名面、建议面、`entry@` case 与侧车契约（类名袋 `Owner = { key: fn(…) }` / 对象袋 `api = { key: fn(…) }` 与扁平键）都执法；类 getter 的 dts `Case:` 叠加沿用既有实现，对象字面量 getter 的 dts 投影以实际产物为准。**setter 不是入口**（与 getter 共用属性名，拆不出第二个侧车键）⇒ setter 的形参不受契约约束；侧车键指向**只有 setter** 的类 / 对象访问器时 check 面报 warning `nudo:contract-setter-only`（不执法、不挡门禁）。对象字面量非 getter 方法仍按既有裸名入口 / 扁平键契约；对象袋成员绑定只对 getter 放开 |
| 不支持语法与局部逃生舱 | **局部降级已闭环；L2 保持 fail-closed** | `using` / `await using`、类 `accessor`、装饰器、合并 `namespace` / `enum` 等未建模构造全部显式进入不支持清单（零静默跳过），在函数 / 方法 / 类成员 / 顶层声明边界局部降级为 `$unknown()` 并报 warning `nudo:unsupported-syntax`——兄弟声明保持完整分析与 L2 检查；被降级的导出入口在 L2 仍 fail-closed（`nudo:entry-may-throw`）；声明合并的 `namespace` 例外——降级的是 namespace 的成员投影（读 / 调用 ⇒ `unknown`，不折 exact `undefined` / `never throws`），同名的 class / function / enum 自身照常分析与 L2 检查。显式逃生均下沉到转译期（跳过原体转译与求值）：`@nudo:skip [=> T]`、语句/块级 `// @nudo:opaque [=> T]`、侧车 `{ skip / opaque }` |
| 工具链转译（Babel 优先 + Vite/esbuild/tsup/SWC） | **已落地（2026-12-20）；独立适配包后续** | service 按被分析文件发现项目工具链：Babel 配置优先（`@babel/core` SDK + 隐式原源码事实插件；`keepTs` raw AST 共享、`transformFromAstSync`、模块图依赖扫描前转换）；无 Babel 配置时探测 Vite/esbuild/tsup（`vite.config.*` / `tsup.config.*` / `esbuild` / `tsup` 依赖）或 SWC（`.swcrc` / `@swc/core` 依赖），动态解析项目内 SDK（esbuild 依次尝试直接包 / vite 包位置 / tsup 包位置，不回退全局/NODE_PATH）并保留 ESM 转换；转换结果在分析作用域内复用 prepared AST/最终依赖表。有任一受支持工具链时 `.jsx/.tsx` 可成为分析目标且模块解析追加 `.tsx/.jsx`，CLI/LSP/watch/`nudo-migrate verify` 使用共享 `isNudoTargetPathWithToolchain`（旧 `isNudoTargetPathWithBabel` 保留为兼容包装；migrate rewrite 仍拒绝 JSX）。**边界**：无工具链时走旧 parser/transpiler 且 `.jsx/.tsx` 仍排除；强制 ESM→CJS、转换后新增依赖无解析器、转换/边界检查失败均 fail-closed；配置/包版本/环境变化使缓存失效；`build/` 仍不在默认排除目录。TS 声明不保留，dts 只是 contract 投影。 |
| 打包器配置文件上下文（D1=A） | **已落地（2026-12-25）** | `vite.config.*` / `tsup.config.*` / `esbuild.config.*` 按 Node/打包器配置上下文分析：自动并入内置 `node` env（CJS wrapper 全局 `__dirname` / `__filename` 可用），避免 ESM 分析把配置文件误报为 `nudo:builtin-unknown` / `nudo:module-throw`；普通源文件不自动获得该 env。 |
| Fork 臂动态被调写 | **2026-12-25 store-passing 重写：捕获可变词法绑定默认 cell 化并由 EvalStore/heap transaction 隔离；保留 opt-out 与未覆盖形态的 fail-closed** | 默认 `cellPrototype` 开启后，捕获可变 `let`/`var`/形参/解构、classic `for` 头（含函数与模块级 `for (var …)` 共享 cell）、`for-of/in` 头（含简单与解构 `var` 头，共享 cell）、`for-of/in` 既有绑定赋值左值（含全 cell 解构模式）、`catch` 形参、函数/类声明绑定（函数提升 cell、类 TDZ 与内部不可变类名语义保留，模块顶层函数/类 host 导出与 analysis/hidden 槽读 cell）和 host target 导出绑定改走 `$cellNew/$cellGet/$cellSet`（cell 是 EvalStore 事务内的堆位置）；动态被调写这些绑定不再需要静态快照槽。显式 `cellPrototype:false` / `NUDO_CELL_PROTOTYPE=0` 仍保留旧 `fork-dynamic-callee` / `fork-callee-shadowed` 协议；直接 `eval`/`with`、ESM target 导出绑定（live binding 保持原样/fail-closed）、自引用 classic `for (let …)` header（`for (let i = i; …)` / 解构默认回指与初始化期闭包）、非函数体嵌套块函数声明（sloppy Annex B var 提升歧义）、`delete`/未知 LVal 等未覆盖形态继续走既有保守/fail-closed 路径，不输出自信错值；混合 cell/non-cell `for-of/in` 赋值/`var` 解构已按目标逐项 cell，函数/类声明与模块顶层 `for (var …)` 已补齐（2026-12-27）。 |
| Fork 臂内消费共享迭代器 / 生成器（OPAQUE 闭包状态） | **已修（2026-12-18）** | 此前 `function* g(){yield 1;yield 2;} const it=g(); if(c){it.next();} return it.next().value;` 给 `2 #exact`（native `1 \| 2`），`[10,20].values()` 同形态给 `20 #exact`（native `10 \| 20`）。2026-12-18 起 `state/iter-transaction.ts` 在 `$fork`/`$switch` 臂生命周期捕获/恢复/合并生成器、Array/Map/Set 迭代器、惰性 map/filter/take/drop 状态，分歧后走 unknown-length opaque 视图；native 差分（含 `.return()`/`.throw()`、嵌套 fork、deferred effects）通过。**残余**：宿主生成器 `liveState` 不可回滚时 fail-closed；`yield*`/用户 iterable 分歧走 unknown-length/fail-closed 保守面；`pendingPromiseWaiters`、`genSuspendTables`、迭代器元数据表已于 2026-12-18 迁入 heap codec，仅剩直接 user `.next()`/任意宿主闭包与少数缓存型次级表。详见 [`store-passing-evaluation.md`](./store-passing-evaluation.md) §1.4.2 |
| Fork 臂内 import 值经别名 / 形参间接写 | **已修（2026-12-18）；2026-12-27 扩展至模块顶层装载并收口残余捕获形态** | 此前 `const p = box; if(c) p.meta.note = "A"` 或 `function w(t){ if(c) t.meta.note="A" }` 的成员写会把合并结果原地 join 回共享注入模块单例（`box.meta.note` 变成 `"A" \| "init"`）。修复：`markInjectedModuleValue` 递归标记导出图；顶层 `callTranspiledExportFull` 用 heap write observer 记录首次被写注入节点基线并在调用结束（含抛错）恢复，返回图若仍引用已写注入节点则在该次调用实际写入目标集合上做路径复制隔离（只读调用跳过遍历/拷贝）；直接 import 根仍走 `$forkBaseline` 深拷贝。direct/alias/param/callback 回归通过。**模块顶层求值**：`runTranspiled` 模块体在 collector 作用域内包进同一 `runWithInjectedModuleIsolation`（正常返回 / 抛出 / SyntaxError 重试均恢复共享基线）；恢复前按本次实际写入目标集对 import 绑定、顶层绑定、嵌套块/循环头绑定访问器与导出数据值做多根路径复制隔离（共享 memo 保别名/环/侧表，只读装载零拷贝），克隆的注入节点浅标记保留注入身份供后续调用边界继续隔离；导出函数/值观察模块自身顶层写后状态（如顶层 `box.meta.note = "A"` 后 `get()` 返回 `"A"`、`snap` 为 `"A"`），共享注入基线仍回 `"init"`。**2026-12-27 残余捕获形态收口**：class 静态字段与 class 声明绑定（含嵌套块与导出类）、classic `for` 头绑定（test/update/body thunk 形参；cell 化头读写 cell 值槽，多声明符/解构/`var` 头沿用顶层声明写回）、`for-of/in` 解构头子名（含 cell 化与 `var` 解构；`hostModuleBindingSetters` 下 const 解构以可写局部绑定承载，const 语义仍由转译期守卫）与 `catch` 形参（简单/解构/cell 化）均经同一 `$recordBindingAccessor`/`bindingWriters` 机制在共享基线恢复前按已写注入目标做路径复制并重绑，未触及注入节点保持共享身份。**残余边界**：直接 `eval`/`with` 仍按既有 fail-closed 处理（不进入转译绑定路径）；非注入的普通对象参数继续由 heap transaction 就地隔离。详见 [`store-passing-evaluation.md`](./store-passing-evaluation.md) §1.4.2 |
| 宿主全局 `prototype` 写与懒身份缓存 | **已修（2026-12-18）** | `Array/Function/...` 等宿主构造器 `prototype` 不可写描述符按 strict TypeError / sloppy 静默处置，不再建 facade；`fnProtos`/`protoBrandByIdentity`/`protoBrandForSpec`/`genProtoByFn`/`classMethodValues` 首访物化标 `markHeapShared` 参与事务；`hostFnFacades` 死表已删。非构造器宿主函数 prototype 写仍为跨分析 no-op，属宿主纯函数边界。 |
| Phase 4 词法绑定 cell 化 | **2026-12-25 起默认开启（store-passing 重写）；显式 opt-out 保留** | `cellPrototypeEnabled` 默认开，通过 `TranspileOptions.cellPrototype:false` 或 `NUDO_CELL_PROTOTYPE=0` 可关闭；缓存键与 per-run memo key 编码有效模式。默认覆盖捕获可变 `let`/`var`/形参/解构、classic `for` 头（含函数与模块级 `for (var …)` 共享 cell 与保留初始化顺序的混合声明符；multi-declarator/解构 `for (let …)` 现走 per-iteration store cell + 局部别名，解构 `for (var …)` 走函数/模块级共享 cell 并在声明位按序写入）、`for-of/in` 头（含简单/解构 `var` 头；混合 cell/non-cell `let` 解构按绑定逐项 cell）、`for-of/in` 既有绑定赋值左值（含全 cell 解构模式）、`catch` 形参、函数/类声明绑定（函数声明提升到所属语句列表顶部 cell 初始化自宿主提升函数值；类声明在声明语句后建 cell 以保留 TDZ 与类体内不可变内部类名绑定；模块顶层函数/类 host 导出与 run.ts analysis/hidden 槽读 cell）、模块顶层 `for (var …)`（cell 提升到模块体顶部并按源名登记绑定表，host 导出 getter 读 cell）和 host target 导出绑定；cell 值走 EvalStore/heap transaction，生成器快照对 cell 读写做 capture/restore。**残余**：直接 `eval`/`with`、ESM target 导出绑定（live binding 保持原样/fail-closed）、自引用 classic `for (let …)` header（`for (let i = i; …)` / 解构默认值引用自身及初始化期闭包；现有 store-cell 别名无法保留初始循环环境 CreatePerIterationEnvironment 语义）、非函数体嵌套块函数声明（sloppy Annex B var 提升歧义）、`export default` 函数/类声明、`delete`/未知 LVal 保持 fail-closed；混合 cell/non-cell `for-of/in` 赋值/`var` 解构已按目标逐项 cell（2026-12-27）；热转译 on/off ~1.12×（2026-12-26 冷路径优化后）。 |
| Phase 4 cell 化性能（2026-12-26 收口） | **冷/热/运行时成本均已收窄；残余为首次建索引/预扫与 LRU** | `cell-prototype` 预扫/父映射/候选按 File 缓存、去冗余 `allIdentNames`、selected 绑定索引先按名过滤；`transpile.ts` 以 File+target+userIdents 为键的小容量 LRU（≤8）复用 lowering 结果并命中发射器 scope-collect 缓存；`userIdentInfoOf` 缓存源词形 ∪ userIdents 并集；cell 槽直接存值 Abs + `cell: true` 标记（去单元素 tuple 包装）。2026-12-26 追加：dirty-subtree 选择性 clone/transform（未变子树只读共享，仅复制需改容器数组）、父映射按 selected occurrence 路径裁剪、无 pattern 头跳过 for-left pattern 扫描、延迟 var header pattern map、减少预扫分配；cell runtime 字面量槽 shape/直接内部槽/惰性 normalize。`benchmark/micro/bench-cell.mts`：cold transpile off 17.4→14.6ms、on 25.0→19.2ms（on/off 1.44→1.31）、warm on 10.1→8.2ms、cold analyze 221.9→175.6ms、`$cellSet/$cellGet` 55→40ns、cell join 1025→851ns（同 run 对照，绝对数受宿主负载影响）；fresh distinct-file paired cold lowering 3.64→3.15ms（1.155×）。**残余**：首次仍建 selected 绑定索引/预扫；LRU 只保留 8 份克隆 AST；cell 每次新建/写入仍有 Abs+槽分配；generic 槽重建路径须保留 `cell` 标记；`target`/`userIdents` 之外的发射选项共用同一克隆 AST（有 parity 回归）。 |
| 残余快照 / COW 与导出边界（2026-12-26 收口） | **热路径已收窄；活绑定/逃逸深拷贝保留** | `$snap` 侧表捕获空集快路径 + 新鲜视图只恢复非空 codec；pending group prune 摊还（500×41 节点快照创建约 24.6ms→2.8–3.0ms）与写检查点 1024 组上限（2000 组首次写约 36ms 冻结溢出、后续约 0.18ms/次）；物化阈值 32→8 可变节点（>8 走增量路径复制、fork 边界不整图 flush）；`copyAbsGraphTracked` 复用 `$copy` identity memo 物化；`cloneImmediateShape` 保留 arr/tuple `readonly`、brand `qid` 身份配对，`$copy` 补 fresh-instance-id 与 obj `view` facet；导出结果只隔离本次实际写过的注入目标（空集合跳过拷贝与遍历）。`benchmark/micro/bench-snapshot.mts` 可复现；`$copy` 默认路径交替微基准 0.99–1.02×。2026-12-26 追加：pending group prune 无分配快路径、直接 record 迭代、单父/数组父链接紧凑路径复制、snapshot view 叶槽记录共享（排除 `open` / `lastIndex`）、注入可达性 BFS；微基：17/33/65 节点 `$snap` 约 5.7/8.4/10.3→3.0/4.3/7.1–11.9µs，500 快照 3.53→2.53–3.06ms，2000 快照 19.7→10.2–16.9ms，注入结果路径复制 261→134–156µs。2026-12-27 追加：pending 溢出组迁入有界 overflow list（硬上限 9216，创建期摊还批量淘汰而非首写整图物化）；新增单调 pending change log + per-target negative write cache、同源视图 children reach 共享、调用实参惰性 COW 合并 per-store batch 与 per-group reach cache（微基：500×41 快照创建 3.7→2.89ms、首写 3.84→1.25ms、后续写 54.4→0.52µs；50 调用 4.13→1.43ms）。**残余**：循环 unpack、生成器 restore、逃逸臂值、注入模块基线/臂深拷贝、D1 宿主实参、`structuredClone` snapshotAbs 仍用 `$copy`（活绑定/逃逸/宿主隔离必需）；硬上限 9216 外仍 amortized 全量物化、fresh write 多独立大图仍各遍历一次（然后缓存）。 |
| dts 投影细则（2026-12-15 第二轮） | **已收口** | `dts` 覆盖所有 TS/JS 输入（同一 Abs/contract 单向投影，不读 TS 类型注解）；TS1016 可选参数后跟必填参数在 JS 类同样发布 `T \| undefined`；稀疏元组洞按 `undefined` 发布（类型文本没有空位写法）；类计算键（字面量 const / well-known symbol / 数字键）与未导出 unique symbol const 的 `declare const` 同步补齐；TS 专有导出（`interface` / `type` / `enum` / `namespace` / 类型再导出）不发布、列入 `unpublishedExports`；CJS `module.exports = C` + 镜像 `export interface` 混用保持 ESM 具名投影（避免 TS2309）；无注解 getter 观测类型只在唯一 `return` 时采用，多返回 `unknown`；`__proto__` 可选槽的 zod 校验并入 `z.preprocess`（对自有数据属性不再恒报 required） |
| 声明面收割与依赖包互操作（真实仓库采用） | **已收口** | `@types/react` 的 `export = React` + `declare namespace React` 在 harvester 记 `hasExportEquals`，`harvest-to-abs` 在 `default` 外把对象/命名空间公开值槽补为具名导出（`export default <对象>` 不提升成员）；`abs-modules-graph` 对 CJS 裸包执行入口无 named 时合并声明面具名成员（执行面优先）；模块解析候选把可执行 `.js`（及可执行重写）排在 `.d.ts` 回落前，仅 `.d.ts` 场景保留回落；`nudo-migrate verify` 接纳工具链项目的 `.tsx/.jsx`，rewrite（plan/apply）仍拒绝 JSX |
| 文本/键规则与工具链细则（2026-12-15 第二轮） | **已收口** | 注解扫描器（`text-scan.ts`）转义感知且非法文本回落；`Record<字面量联合, V>` 发布有限槽；`keyof` 与产物面不发布运行期不存在的字符串 symbol 键（展示面按 `@@iterator` 投影契约渲染，符号槽不进入注解映射层）；`strip-types --enum-merge-extend` 让后续内存 enum 块与首发块合并同一运行期对象；harvester 的 `.d.ts` ambient namespace 成员按隐式导出进入草稿，投影不出的运行时成员点名 note 并计入 `skipped` |
| `.d.ts` Abs/contract 单向投影 | **已落地：TS/JS/包契约输入同一投影；不读 TS 类型注解；无 tsc 权威/有效性闸门** | `nudo export --format dts` 对 TS 族输入与 JS 输入走同一条 Abs/contract 投影（不加载 `typescript`、不读 TS 类型注解、无 tsc 权威/有效性闸门）；不再从 TS 语法还原 `namespace` / `enum` / 重载 / 泛型约束 / 源码注解原文（仅当权威 Abs fn 形状自带 `overloads` 时，顶层函数声明投影逐 arm 发射重载）；TS 专有导出（`interface` / `type` / `enum` / `namespace` / 类型再导出 / `export default interface\|type`）不发布，逐一具名在 stderr 与 `--json` 的 `unpublishedExports` 点名；同名已有运行时值导出时不报告 |
| 契约 `eff("generator", inner)` dts 投影（D3=A） | **已落地（2026-12-25）** | 契约 `eff("generator", inner)` 单向投影为 `Generator<inner>`（与 `eff("promise", inner)` → `Promise<inner>` 同构）；`eff` 仅编码容器种类 + inner，不同步异步/双向 `TReturn`/`TNext`；实际生成器对象带 facets 时仍按 `Generator<yield, return, next>` / `AsyncGenerator<...>` 投影。 |
| 可选原型名槽 dts/zod 输出不对称（D5=B） | **接受并记档（2026-12-25）** | `Object.prototype` 成员名作可选槽时，dts 按 TS 表观规则发布 `<T> \| Function`；schema/zod 的 `z.output` 保持声明域 `T \| undefined`（不合成 `Function` 断言）；guard/standard/运行时校验器对缺席可选键按自有属性判定。两侧不一致按文档化边界保留，不再计划机制类型断言同步。 |
| 大树分析内存预算（`nudo health`） | **默认堆有界；残余已收窄（2026-12-17）** | CLI 分析预算默认取 V8 堆上限的 1/4（`NUDO_MEMORY_BUDGET_MB` 可调，`0`/`off` 关闭）；超预算在文件边界冷释放解析/收割缓存并逐出上一轮未用的依赖模块，stdout 与无预算基线逐字一致（`cli-config-env-and-envelope.e2e.test.ts` 的 `NUDO_MEMORY_BUDGET_MB` 套件）。2026-12-17：升级为渐进式释放（先清非模块缓存 + 冷依赖并复判，落回预算则保留热依赖模块，减少冷重建墙钟）并去掉 fn-cache 写入时的重复深克隆（重文件分析活跃堆约 −20%）；合成 28 文件 health 墙钟约 −7.6%。**残余**：极小预算下仍有强制 GC 验证/全清抖动，V8 GC 与单文件分析瞬峰仍是固有上界。
| 大型工具依赖图包 JS 求值内存边界 | **已收窄（2026-12-21）；`debug@3.2.7` 顶层自引用放大已由 B7 快照路径复制修复（2026-12-25，实验分支）** | 裸包发行 JS 与包图有三级上限，防重型工具链（`tsup`/`typescript`/`rollup` 等）把堆推爆：① 单文件包 JS 体积预算 `NUDO_JS_EVAL_MAX_CHARS`（默认 256 KiB）超限不转译/求值，回落声明面 harvest；② 顶层裸包图预算 `NUDO_PACKAGE_GRAPH_MAX_MODULES`（默认 64 模块）/ `NUDO_PACKAGE_GRAPH_MAX_CHARS`（默认 1 MiB），超限整包图按不透明处理（不解析/递归/harvest 传递依赖；调用方回落该包声明面）；预算只作用于 `node_modules` 包 JS 图，仓库源码与 `build/` 不被默认排除或丢弃；③ **嵌套 `node_modules` 包入口**（`.../node_modules/<pkg>/node_modules/<dep>/…`，含 scoped 包）按不透明包处理（不执行其发行 JS，回落声明面/空表；仍计入父包图预算），避免包内版本依赖的独立求值放大——`debug@3.2.7/src/common.js` 的自引用函数对象 + 抽象 `String.split` 循环会反复物化堆事务快照，tiny 模块数预算拦不住。另：`sumDedupeKey` 路径预算 256（超限改对象身份键，宁保守不假精确）、harvest 磁盘序列化预算跨 roots 累计。实测 `monaco-react` 整仓 `check --json --profile adoption` 在 2 GB 堆下完成（0 OOM；`src/` 0 error；整仓仅 demo/playground 环境/缺失 `dist` 的 6 error）。**残余**：若顶层直接依赖的小包自身命中同一放大形态（自引用函数 expando + 抽象 `.split()` 循环 + 嵌套循环），模块/字符预算可能放行，求值器仍可能在有限堆下放大；嵌套真实仓库路径已关闭。**2026-12-25 B7 实验分支**（`exp/b7-store-passing-cps`）把大图 `$snap` 写时整图物化改为增量祖先路径复制、移除 fork 边界全量 flush：`debug@3.2.7` 顶层依赖在 128/256/512 MB 堆下均通过（约 1.2s；改前 512 MB OOM 约 16s）；实现与残余见 `store-passing-evaluation.md` §7，生成器 fallback 全量 CPS 与精确/live 堆边界仍未做（协作预算与累计 `maxHeapBytes` 见下）。 |
| 声明包 harvest 内存/落盘边界（2026-12-26） | **已收窄（B4）** | `harvestDts` 增加双确定性预算：`MAX_HARVEST_TYPE_WORK = 2^16` 次 `mapType` 调用 + `MAX_HARVEST_ABS_NODES = 3,000,000` 个不同 Abs（按对象身份 WeakSet 计数，覆盖 mapType 产出 / instanceCache / env）。超限后剩余类型映射保守回退 `unknown`（`stats.budgetHit: true`，计入 `degraded`），冷 / 热收割同口径。实测 `@types/lodash` 13 文件：改前 1024 MB 堆 OOM（~17.9s；7 文件 768 MB ~15.8s），改后 7 文件子集 768 MB ~5.6s / 344 MB 通过，13 文件冷收割 5.7s / 768 MB（落盘 24.4 MB）、二次冷启动命中 ~1.37s；`typescript.d.ts` 收割保持完整（stats 不变），1,808,864 个 env 节点 / 48.5 MB DAG 落盘，首次冷路径 8.9s（1024 MB）/ 9.4s（768 MB），二次命中 3.5s（1024 MB）/ 5.2s（768 MB）。L2 落盘从按值 `HarvestSig`（JSON 体积 ∝ 路径数、共享 DAG 指数级）改为有界 `HarvestDag`（每不同 Abs 只存一次、引用按 id；不同节点 ≤ `MAX_HARVEST_DISK_DAG_NODES = 2^22`、输出字节 ≤ `MAX_HARVEST_DISK_DAG_BYTES = 64 MiB`；流式写临时文件成功才原子 rename）。ABI v17（旧 v16 缓存干净 miss）；超限整包不落盘且不写负缓存标记（冷路径 fresh harvest），绝不写半截缓存。**残余**：触发预算的包（如 `@types/lodash` 全量）精度降级为 `unknown`，`stats.budgetHit` 可观测；超大条目读回物化仍占较高堆（`typescript` 768 MB 通过但接近上限）。 |
| 宿主对象面（按宿主名字集闭合） | **DOM 宿主对象已按名字集闭合；残余：名字集为生成时快照** | DOM 宿主对象（web `window` / `self`（同一 Window 宿主对象）/ `document` / `document.documentElement` / `body` / `head`（HTMLElement）/ `style`（CSSStyleDeclaration）/ `document` / web `navigator`（含 `clipboard`）/ `history` / `location` / `performance` / `screen` / 存储 / `crypto`（含 `subtle`）/ `Event` 实例；Node 的 `navigator` 取运行中宿主原型链）及其它已建模宿主对象挂 `AbsFacets.hostSurface`（只存**未建模**名字，名字集由 `scripts/gen-lib-global-types.mjs` 从安装的 `lib.dom.d.ts` 生成（CSSStyleDeclaration 另补 Blink/WebKit 的 `Webkit*` 大写厂商别名，避免真实浏览器成员被折成 exact undefined）、`--check` 挂 `lint:hygiene`）：读命中名字集 ⇒ `unknown`（方法位给 unknown 签名 fn，调用不判必抛、不记 may-throw），`in` ⇒ `true`；名字不在集里 ⇒ 精确 `undefined` / 确定抛，拼写错误仍是 error。随宿主演化的易变对象（`process` / `process.release` / `EventEmitter` 实例 / Web 观察器实例）维持开放兜底，运行期 Node 原型对账由 `scripts/check-env-surface.mjs` 覆盖。**诚实残余**：DOM 名字集是生成时安装的 TypeScript `lib.dom.d.ts` 快照——升级 TypeScript 后新出现的宿主成员在重新生成前仍按精确 `undefined` 处理（`lib.dom` 未收录的浏览器实有成员进生成脚本的显式补充表）。 |

> **2026-12-21 顶层包 JS 自引用放大有界探针**：把 `debug@3.2.7` 作为顶层依赖（`main.js` → `debug`）时，在默认预算与 256 MB / 768 MB 堆下仍会 heap OOM（~7.5 s / ~19.6 s）；同形态顶层 `debug@4.4.3` 128 MB 下 211 ms 通过。二分定位到 `common.js` `createDebug.enable()` 首循环对自引用 `createDebug` 属性的 `push(new RegExp(...))` 与随后 `instances` 循环（`enabled` 内含嵌套循环）的组合，即使传具体字符串 `"x"` 也触发。现有模块/字符预算无法区分（~18 KB / 4 模块），调用/深度/循环/fork/联合宽度预算也拦不住；降低包 JS `maxLoopIters`（7 通过、8 OOM）只是移动阈值且削弱普通包精度，不采用。需 core 求值器工作/堆快照预算或堆事务路径复制/CPS 改造；**2026-12-25 已由大图快照增量路径复制修复**（`exp/b7-store-passing-cps`，128/256/512MB 均通过约 1.2s）；保留此条作为其他自引用形态复现时的历史记录，不新增启发式，不默认排除 `build`。

> **2026-12-26 运行时预算 / 协作取消**：per-scope `EvalStore.runtimeBudget` 已提供可选限额
> `maxSteps`（循环/调用边界）、`maxWrites`（堆/集合写边界）、`maxAllocations`（`abs`/`obj` 等
> Abs 分配点）、`maxHeapBytes`（按 Abs 分配/容器扩展/复制估算的累计字节，`EvalRuntimeBudgetStats.heapBytes`，
> 超限 `tripped: "heap"`）、`maxWallMs`（墙钟）与 `AbortSignal` 风格取消令牌；默认无配置时边界只有一次
> 全局计数检查（零分配）。协作 tick 已覆盖 `$new`/`$super`/super method/computed invoke、数组 HOF/
> `Array.from` 回调、iterator helper 终止循环及容器扩展循环；超限/取消抛专用 `EvalRuntimeAbortError` 哨兵，
> 在模块装载与导出调用边界收敛为保守 `unknown`，分析器/门禁给出 `nudo:eval-aborted`；状态按收集器作用域
> 新建，作用域关闭 detach，fallback store 由 `resetEvalStore` 清理。环境变量
> `NUDO_EVAL_MAX_STEPS` / `_WRITES` / `_ALLOCATIONS` / `_HEAP_BYTES` / `_WALL_MS` 在新建作用域时生效。
> **诚实边界**：协作式而非抢占式——只在已插桩的循环/调用/堆写/分配/容器/复制边界中止；
> 单条超长原生内建计算、未插桩宿主调用或纯内存分配峰值不会被打断；`maxHeapBytes` 是确定性的累计估算而非 live RSS，
> 不探测 GC/RSS/进程内存，也不计宿主内建内部及旁表元数据对象本身的精确开销。超限后同作用域进入 latched：后续求值在入口检查点
> 立即回落 `unknown`（不做新的工作），静态分析收尾仍可完成且不缓存被中止的结果。
> **2026-12-27 更新**：新 collector scope 继承父已 trip/latched 的 abort（fresh Error，同
> kind/limit/observed/reason）、已 abort signal 或过期 wall deadline；子 scope trip 不回传父/兄弟
> （共享同一 EvalStore 的嵌套 scope 仍共享状态）。`EvalRuntimeBudgetStats` 新增
> `trippedLimit`/`trippedObserved`/`trippedReason`/`latched`；清理覆盖 sync throw、async
> rejection 与 export/module options restore；async scope 继承优先取 outer frame store。tick 补齐
> `copyWithin`、array-like push/unshift/splice/delete/sealed 扫描、`validateJoinElements`、
> `Array.from` array-like slot、iterator ensure/drop 与 collection ctor/validation expansion。
> `maxHeapBytes` 计数补齐：`$copy`/图复制在 Abs 出生后填充的 obj 槽表、tuple/sum 元素表与 index 域；
> post-birth 容器增长（obj/brand/fn 槽新增、array-like 索引/length、Object.assign/defineProperty 目标、
> tuple 下标/length 扩展）按净增结构计费；Map/Set 新条目与 fork overlay 表克隆计费；cell 分配经 `abs` 出生计费；
> 快照还原/合并的 shape 克隆与 `cloneImmediateShape` 物化值计费。默认无 budget 时仍走零计数快路径（新增计费均有
> `activeEvalRuntimeBudgetCount` 守卫，copy 热路径不引入额外循环/分配）。**残余边界**：精确堆字节/live heap profiling 与
> 通用 heap 边界仍开放；估算常量是确定性近似，不追求逐分配器字节精确。

### 1.4.1 TypeScript 类型注解的处理（Route A）

**Route A 分析面不读取 TS 类型注解。** `parseSource` / `stripTypes` 只剥除类型语法，不把注解文本、节点、断言算子或抽象方法表留在分析 AST 上；`check` / `test` / 纯 Abs `export` 没有启用 TS 注解语义的开关。类型注解不进入：

- 入口形参域、返回声明域、重载入口域、`this: T` 接收者域、上下文类型；
- 局部变量 / 类字段声明域、`as` / `!` 断言域、TS 类型谓词推断；
- TS 可选形参 `?` 的可选位与 `nudo:annotation-unresolved` 诊断。

真实 TS 仓库采用影响：`x?: T` 仍按必填 `any` 入口检查，调用点省略参数会报 `nudo:arg-count`（实测 `ms` 整仓 123 条、`yargs/lib` 27 条）。这是 Route A 的**预期诊断**，不是引擎缺陷或待修残余；若要表达可选形参，使用显式侧车契约（`nudo contract --from-dts` 草稿审阅后接受进 `*.nudo.js` / `*.nudo.ts` 侧车），不修改分析语义。

`.ts` 与剥除注解后的等价 `.js` 必须给出相同的 `check` / `test` / 纯 Abs `export` 结论。类型注解只在显式场景作为类型证据读取：`nudo contract --from-dts`（仅生成不执法的草稿）；`nudo export --format dts` 不读 TS 类型注解（TS/JS 输入同一 Abs/contract 单向投影）。LSP 导航 / 局部重构基于 Babel AST 与 Abs/SemanticIndex，不调用 TypeScript 编译器、不把注解作为类型语义。

内部仍保留 `packages/core/src/algebra/contract/ts-type-shape.ts` 作为显式类型映射工具（供显式调用方与内部 dts 基类建模复用），其支持边界与已知近似不再属于 Route A 分析面的输入契约；`nudo:annotation-unresolved` 保留诊断码但 Route A 分析面不发出它。

---

## 2. 调用点发现的诚实边界（P7）

`nudo test/check --from` 的天花板（不是 bug，是边界）：

| 类别 | 说明 |
|------|------|
| 运行时机制回调 | Node Transform 等 native 内部回调无调用记录 → `entry@` |
| 无使用现场的函数 | 测试未触达 → `entry@` 兜底（覆盖问题，非推断问题） |
| 嵌套函数不归因 | 函数内定义的函数无模块栈定义位点；外部记录被归因门拒收（正确性优先） |
| 双入口包变体 | browser/node 记录不跨文件注入。**已上信号**：分析/`check` 命中双入口变体之一时发 `nudo:dual-entry`（info，单入口零误报），建议文本给出按入口文件的 `/// @nudo:env web` / `/// @nudo:env node` 与项目级 `package.json#nudo.env` 路径；`nudo init` 在检测到 package.json `browser` 字段或 `exports` 的 `browser` 条件且未配置项目 env 时默认打印配方（不自动写盘）；显式 `--project-env` 可写 `nudo.env`（不自动选择），`--write-react-model` 可写项目侧宿主模型模板。仍是天花板，只是不再静默 |
| env 传播范围 | 已覆盖入口模块顶层、函数体/调用点扫描与为该入口求值的依赖模块顶层（含依赖自身文件级指令，不回漏父/兄弟模块）；**残余**：依赖自身的 path 型 env 未做异步预载（同步分析只命中已预载的 path env）；LSP agent/IDE 的独立 `evalAnalysisModules` 辅助图仍按无 env 构造（编辑器 check 走 `buildLspInjection` 注入面，已覆盖） |
| Native / 动态 `require` | env 可有签名、无副作用模拟；**字面量 / 常量折叠子集已解析**（StringLiteral / 无插值模板 / 插值与拼接全为字面量 / `require.resolve("lit")` / try-catch 双侧可折叠 → 优先成功侧）；其余诚实 `unknown` + 既有诊断（`nudo:builtin-unknown`），不假精确 |
| stream / spawn 副作用 | **签名面已一等**（ChildProcess pid/stdio/kill、Transform `transform`/`flush` 等钩子可 refine）；**仍 mock-required**：流机器何时发 `data`、真起进程的副作用（覆盖基线由 `pnpm run coverage:env` 生成到 `tmp/reports/env-coverage-baseline.md`） |

**env / harvest 不能替代 mock。** 详见 website `guides/semantics.md`「Mock boundary」与
`api/harvester.md`。覆盖报告（`pnpm run coverage:env` 生成到 `tmp/reports/env-coverage-baseline.md`）的解析率
**不是**完备性承诺。

### 1.5 覆盖率地板 ≠ 质量证明

`vitest.config.ts` 的 per-package coverage floors（core / service / lsp / nudojs
+ env / harvester / vite-plugin / parser，共 8 个）是**防静默倒退**的地板，不是
完备性承诺。四大包的 floor 是**保守起步值**（首次全量 baseline 后按
`pnpm run coverage:floors` 的实测建议上调，只升不降）；薄包不得躲在 core
体量下被全局阈值掩盖。env 分支基线仍薄；降 floor 必须在 PR 里写清原因。

---

## 3. `@nudo:case` 指令路径 vs `call@` 调用点路径（2026-10 复测）

历史会话曾记录「指令路径大量构造退化为 `unknown`、调用点路径精确」的严重不对称
（字符串方法 / sumTo / switch·typeof 曾是两路都精确的例外）。2026-10-16 用双夹具
复测（同一组函数，指令版挂 `@nudo:case` 具体实参；call@ 版去指令、文件顶层以
同样实参真实调用），**旧不对称未复现**：具体字面量实参下两路结果逐条一致且精确，
昔日的「例外」成了全量基线。仍有效的差异只剩结构性的（§3.2），方向与旧断言相反或正交。

### 3.1 复测夹具与结果

夹具（throwaway，放 `/tmp`，不入 `docs/examples/`）覆盖字符串方法链 / 数组
reduce / map HOF / `typeof` 守卫 / `switch` 守卫 / 可选链 + 空值合并 / `.length` /
`join` / HOF 箭头实参 / `String()`·`replace(//g)` 字面量折叠：

```js
function norm(s) { return s.trim().split(",").map((p) => p.trim()).join("-"); }
function sum(xs) { return xs.reduce((a, b) => a + b, 0); }
function double(x) { if (typeof x === "number") return x * 2; return null; }
function classify(x) {
  switch (typeof x) { case "string": return x.length; case "number": return x; default: return -1; }
}
function portOf(cfg) { return cfg?.server?.port ?? 8080; }
// 指令版：每函数 JSDoc 挂 `@nudo:case "x-lit" (<同一实参>)`
// call@ 版：去指令，顶层 `norm("  a, b ,c ")` 等同名实参真实调用
// 各自跑 `pnpm run test:cli <file>`
```

`pnpm run test:cli` 逐条对照（实参相同，两路输出一致）：

| 构造 | 指令路径（`debug "…"`） | call@ 路径（`call@L…`） |
|---|---|---|
| `norm("  a, b ,c ")` 链式 trim/split/map/join | `"a-b-c"` | `"a-b-c"` |
| `sum([1,2,3])` reduce | `6` | `6` |
| `doubleAll([1,2,3])` map ×2 | `[2, 4, 6]` | `[2, 4, 6]` |
| `double(21)` typeof 守卫 | `42` | `42` |
| `classify("abc")` switch·typeof | `3` | `3` |
| `portOf({server:{port:3000}})` `?.`+`??` | `3000` | `3000` |
| `lenOf("hello")` / `joinAll(["x","y"])` | `5` / `"x-y"` | `5` / `"x-y"` |
| `apply((x)=>x*3, 5)` HOF 箭头实参 | `15` | `15` |
| `String("hi").toUpperCase()+"!"` / `replace(/-/g,"_")` | `"HI!"` / `"a_b_c"` | 同左 |
| `new Date("2026-01-02").getFullYear()` | `number` | `number`（同精度：两路同不精确） |

符号实参（约束构建器）是指令路径独有的观察面，且精确：`string()` → `string`、
`array(number())` → `number[]`、`shape({server:{port:number()}})` → `number`。

### 3.2 现存边界（仍有效）

1. **test 同轮互斥（默认；`--both-paths` 可开对照面）**：`test` 命令本轮求值了
   某函数的 `@nudo:case`，该函数默认就不再合成 `call@`/`entry@` case
   （`analyzer-orchestrate-uncached.ts`：`caseIdxsToRun.length === 0` 才进
   `synthCandidates`）。自 `1.11.0` 起可用 `nudo test <path> --both-paths`
   （可选 `--only <fn-names>` 收敛名单）让指令见证与合成调用点见证**同轮同报**，
   `--json` 面 `source: "directive" | "callsite"` 可分辨；退出语义不变
   （合成见证不判失败），且与 `--freeze` 互斥。默认互斥是教学口径不变。
2. **递归 × callSiteBudget**：递归深度超过 `callSiteBudget`（默认 `3`）时，call@ 只报
   内部递归记录 + 宽化 `call@symbolic`（`sumTo(3)` → 三条内层 `(0)(1)(2)` +
   `(number) => 0 | number | string`），顶层精确见证 `6` 被预算挤出、不出现；
   指令路径照常精确（`sumTo(3)` → `6`）。深度 ≤ 预算时外层调用可见
   （`sumTo(2)` → `call@ (2) => 3`）。要递归函数的精确见证，用 `@nudo:case`
   固化，不要依赖 call@。
3. **check 面与 case 来源无关**：两变体 `pnpm run check` 签名逐字节一致
   （combined face 不区分 case 来源）。路径差异只体现在 `test` 报告，不影响门禁。
4. **call@ 只能观察真实调用**：构建器 / 符号实参无法经 call@ 表达（记录只来自
   真实代码调用）；符号见证面只有指令路径。

### 3.3 文档纪律

写精度断言时两条路径都要当场实跑，不得沿用旧会话记忆；「指令路径退化 unknown」
的旧结论作废（2026-10 复测未复现），引用本节复测结果为准。

---

## 4. 已解决

已闭环条目不在此保留（git 历史可查）；行为以测试 / `docs/examples/` 为准。

金标与 CI 门禁见 [`../ci-nudo-check.md`](../ci-nudo-check.md) 与 cli-semantics §5.6。

---

## 5. 对外宣称边界（写 README / 官网 / 发布说明前先读）

`nudo check` 是**可信代码库上的执行式契约门禁**，不是 `tsc --noEmit` 的无条件
替代品。以下边界与 §1 / §2 同源，对外文案不得越过：

| 可以宣称 | 不可以宣称 |
|---|---|
| 纯 JS / TS（注解剥离后按 JS 语义）上，基于真实调用点给出签名与 L1/L2 门禁 | 「不需要任何注解就能推出完整类型」——义务只来自显式契约或调用点事实（§1.1） |
| 在**可信**仓库里作为 CI 门禁（与跑项目测试同信任级） | 「默认可用于不可信 PR / 用户提交」——分析会执行目标代码、sidecar 与 mock（信任边界见 `kernel-merge.md`） |
| `nudo check --isolated` 在 Node 权限模型隔离子进程中执行（只读文件系统、禁写/网络/子进程/addons，构建 CLI 禁 worker；白名单环境、缓存关闭；须 Node 25+ `--allow-net` 否则 fail-closed）作为无密钥一次性 runner 上的额外防线 | 「`--isolated` 是隐藏宿主秘密的只读监牢 / 替代容器」——宿主文件只读仍可读，且仍会执行目标代码与侧车 JS；不要与 secrets 同 runner，不要组合 `--fix`/`--watch`（文中拒绝） |
| 已覆盖的内建 API 面可给出精确结果 | 「等价于完整 `@types` / Node 运行时」——env/harvest 覆盖有限，mock 不可替代（§2） |
| 对可枚举调用点的函数给出 `call@` 见证 | 「全程序精确」——native 回调、动态 `require`、递归预算、闭包首次调用前返回面等均有天花板（§2、§3） |

**适用范围（对外一句话）**：可信的纯 JS / 轻 TS 代码库、调用点可枚举、依赖面可用
env 或 mock 覆盖。超出范围时把 Nudo 定位为 `tsc` 的**补充门禁**而非替代。
精度数字只引用 [`../../benchmark/README.md`](../../benchmark/README.md) 列出的三个口径。

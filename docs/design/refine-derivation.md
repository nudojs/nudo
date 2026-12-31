# Contract 分层推导与生成

> **状态**：主体已实施——三层有效契约、侧车自动绑定、`contract` 打印/`--draft`/`--emit`、drift/domain 冲突码、隐式依赖边、组合式生成、LSP open-buffer 侧车真值、**项目根 ambient 绑定边界**、P1.2/P2.13/P2.14 契约语言与 JS-native 组合器（见「契约语言与 JS-native 组合器」）。`.nudo/cache` 跨会话缓存部分（L2 harvest 已落盘）。
> **真源**：架构 → kernel-merge.md；命令面/any/unknown/check → cli-semantics.md
>
> 产品动词：`check` / `test` / `contract` / `export` / `health`。
> 配置键：`package.json#nudo.contract.*`（`autoBind` / `emit`）。
> 术语：全仓统一用 **contract**；仅 TypeScript `interface` 关键字、Babel AST `TSInterface*` 与历史发布记录保留旧词。
> 相关 flags：`--from`；`test --freeze` 仅 debug 见证固化；`export --format dts` / `--out`。
> 序列化 API：`CaseJson`（test 报告面）。

---

## 现状（已落地）

### 三层有效契约

| 层 | 来源 | check 执法 | 产品观察 |
|---|---|---|---|
| **handwritten** | `*.nudo.js` 同名导出 / `@nudo:contract` | **义务**：调用或返回 ⊭ → error | `nudo contract` 默认可打印 |
| **generated** | root 契约下行 / `--emit` 写入的 `@generated` 段 | **事实快照**：不执法，只 drift | 打印 + IDE hover |
| **implicit** | 分析会话内推导（未落盘） | 参与判定，不要求已落盘 | `nudo contract` / hover |

单点读取口 `effectiveContract(fn)` 合并手写 ∪ 生成 ∪ 隐式，并带来源标注；`check` / `scan` / `generalize` / LSP 统一走它。

### 侧车绑定（主路径）

- `foo.nudo.js` **同名导出**自动绑定 `foo.js` 的**本地 named export**；源码可零注释。
- 绑定集合 = 该文件本地导出；**私有函数不绑定、不落盘**。
- `export default`：本地名 + `"default"` 双登记；re-export/barrel 不参与绑定（契约跟定义文件）。
- CJS 静态 `module.exports` / `exports.x` 参与绑定；动态导出名不猜。
- 源码 `@nudo:contract` 仍支持（全量，不限 exported）；与侧车并存时**合取**，不可满足报冲突码。
- 加载路径：`loadModule` → 受控 `execNudoModule`（真 parser 改写 import/export，注入构建器）；**不**走用户 `node_modules` 的 Node require。
- 执行边界：本地 auto-bind 不加载 `node_modules` 下侧车；依赖包契约按 [package-contract-protocol.md](./package-contract-protocol.md) 仅通过显式 `nudo.contracts` / `exports.nudo` 的受限运行时加载（P2.0 已启用受限声明子集运行时；未声明 `node_modules/**/*.nudo.js` 仍不加载）。`package.json#nudo.contract.autoBind`（默认 `true`）可整体关闭，并透传到 `check` 与 LSP 执法路径。

### 包公共入口边界（package public boundary）

当包在 `package.json#nudo.contracts` 或 `exports` 的 `"nudo"` 条件中声明了包契约子路径时，分析层启用包公共入口边界（未声明包契约的 legacy 包维持既有模块导出语义）：

- 通过包 `exports` / `main` / `module` 解析这些子路径对应的实现入口文件；re-export / barrel 链会追踪到真正定义导出的模块。
- 契约面 `kind` 区分三层：`local`（模块私有）、`export`（模块导出，但不在包公共入口可达面）、`public`（包公共入口可达导出）。
- **包公共导出必须由显式契约定义**（`*.nudo.js` 侧车或 `@nudo:contract`；`generated` 侧车段也算已落盘的显式契约）。缺失时分析器报 `nudo:contract-public-uncontracted`（error），且禁止把包内调用点归集进其隐式面：不合成 `call@` 见证、不在 `contractSurface` / hover 展示调用点子句；仅保留入口 `entry@` 观测。
- 有显式契约的包公共导出仍保留调用点证据，用于 `nudo:contract-domain-exceeds` 等契约执法；该证据不会替代显式契约。
- 包公共入口分类随 `package.json` 边界指纹进入分析缓存键；manifest 变化会使分析缓存失效。

### 产品命令面（契约）

| 动作 | 行为 |
|---|---|
| `nudo contract <paths…>` | 只打印有效契约与来源；无路径 → usage error |
| `nudo contract --draft` | 代码优先草稿 → `*.nudo.draft.js` / `*.nudo.draft.ts`（不 ambient 绑定） |
| `nudo contract --emit` | 按 filter 写盘 `@generated` 段；默认只刷新已有生成段；尊重 `nudo.contract.emit` 白名单 |
| `--fn` / `--from` / `--dry-run` / `--exit-on-diff` | 导出过滤 / 域证据注入 / diff·CI |
| `nudo check` | 聚合契约诊断；签名默认打印 |
| `nudo health` | 已落盘契约的 drift 门禁 |
| `nudo test` | case 报告 + 断言；`--freeze` 是 debug 固化，**不是**契约主路径 |

### 已落地机制要点

- 构建器：`fn` / `overloads` / `lit` / `union` / `shift` / `tuple` / `brand` / `eff` / `record` + `shape(...).readonly()` / utility（`partial` / `pick` / `omit` 等）与 P1.2.3 结构宏（`keySet` / `indexed` / `mapped` / `template` / `when`，展开为普通约束、无第二 IR/求值器），与 Abs 代数共用，不另写一套。P1 的 `tuple` / `brand` / `eff` / 对象 `index` / `readonly` / `fn` optional·rest / `overloads` / binder/ref 投影与宏展开映射到既有 Abs 形状/槽位（`NudoConstraint` 增量槽位）；P1.2.4 的实例/方法/`this` 契约复用 `brand`/`shape`/`fn`/`bind`/`ref`；P2.13 起 `klass(name, instance, ctor?, statics?)` 作为导出根类值/构造器契约，降级为类值 brand + additive Abs `ctorSig` facet（构造器 `fn` Abs，返回实例 brand；无继承）。
- `bind`/`ref`/`rel`：跨槽 binder 作用域单树；`ref(...).at(path)` 投影字段域；重复同名 binder 不同构、union 分支缺 binder、未绑定/环/缺字段 ref 在加载期 fail-closed（`contract-load` / `contract-syntax` 通道）。
- `fn` 是一等 `NudoConstraint`（`fn.params` / `fn.returns`，P1.2.2 起支持尾随 optional、末位 array rest 与 `fn.overloads` 声明序重载臂；重载臂必须共享形参名/顺序/可选性/元数，非法布局在构建期 fail-closed），可 import、可嵌 shape。
- 下行推导：root 入口 Abs 上求值 body，实参/返回投影回约束；求值期维护**推导图**（side-channel collector），emit 打印其组合式，**禁止**从 Abs 反编译 shift 链。
- **check 与工件分轨**：check 沿每条 root 链独立推导、**不经 join**；join 只发生在落盘工件聚合，不回灌任何链。
- emit **永远 root 驱动**；纯下游文件靠生成段 `derived-from` 标注反查根。
- 隐式依赖边：`foo.js` ↔ `foo.nudo.js` 及递归闭包并入 dep 指纹与 `nudoDepParents`，避免陈旧缓存。
- 生成物：组合式 + import，依赖与源码同构；手写导出永不覆盖。
- case：机制保留（`test` / 诊断），产品面是 debug 副层，不是契约产物。

### 契约语言与 JS-native 组合器（P1.2 · P2.13/P2.14）

**分层与管线**（硬约束：Route A 不改；Abs 是唯一类型本体；不放宽 soundness；无第二 IR/求值器）：

| 层 | 职责 | 所有者 |
|---|---|---|
| 契约层 | 固定可 JSON 化的 `NudoConstraint` + `CONSTRAINT_BUILDERS`；侧车 JS 可自由计算，但返回值必须是规范化的 `NudoConstraint` 树 | 声明/校验、binder/ref/rel 别名、展开为普通约束的宏 |
| Abs 层 | 唯一语义域与执法词汇 | `constraintToEntryAbs` / `instantiate*` / `leqAbs` / `Shape` 槽位 |
| HOF 关系 | 使用驱动的 `PolyFn` 关系推断与 `fn` 关系应用 | `fnRels` / `entryShapes` 仍只由 generalize promotion / `relationFn` 产生 |

契约 `fn(...)` 落为 Abs `fn` 形状，不是 `PolyFn` 关系；HOF 推断不得当条件/映射契约的回落求值器。
新构造必须沿整条链接线：`NudoConstraint`、`makeBuilder`、`innerData`、`toPlainConstraint`、
`andTwo` / shape 合并、`collectBinders`、`collectUnboundRefs`、`constraintAdmitsNullish`、
`instantiateConstraintScoped`、`instantiateOnTermScoped`、`constraintToEntryAbsOn`、
`constraintOnTermAbs`、`fnConstraintToEntryReqs`、`throwConstraintToKinds`、`CONSTRAINT_BUILDERS`、
链方法名表、侧车 parser/emitter 元数据、契约面 encode/decode 缓存（改编码必须 bump
`IFACE_TABLE_VERSION`）。

**构造词汇（已实现；逐项限制与跨面投影见 [`limitations.md`](./limitations.md) 与
[`projection-support-matrix.md`](./projection-support-matrix.md)）**

| 构造 | IR / Abs 映射 | 语义与 fail-closed 边界 |
|---|---|---|
| `tuple(elements, { rest?, holes? })` | `NudoConstraint.tuple` → `Shape` tuple | 空 tuple 允许；`holes` 必须是固定前缀位置上的互异整数、不落 rest；非法参数 / 越界 / 重复 / 未知选项构造期 throw |
| `brand(name, shape)` | `NudoConstraint.brand` → brand shape | `name` 须非空 JS 标识符或共享标准 brand 注册表项（拒空白 / `<…>` / `#` / 原型名 / 非法 dts 名）；内层 shape 必填；契约 brand 不合成 Abs `qid`/`args`；自定义 brand 运行时投影仅经消费者 `brandRegistry` 谓词（P1.2.6），未配置 fail-closed；`ctor` 类值 brand 与类值 validator 投影仍 unsupported |
| `eff(kind, inner)` | `NudoConstraint.eff` → 容器 shape | `kind` 仅 `"promise" \| "generator"`；`inner` 必填（`lit(undefined)` 显式写）；仅容器声明，不声明 rejected/unsettled；运行时校验器只查容器；dts 投影：`promise` → `Promise<inner>`、`generator` → `Generator<inner>`（仅同步单参容器；异步/双向 `TReturn`/`TNext` 不在 `eff` 契约槽）。
| `record(key, value)` / 对象 `index` | `NudoConstraint.index` → `obj.index` | key 仅裸 `string()`/`number()`（或有限字面量联合 → 普通 `shape`）；其余构建期 throw；值必填，顶层可选值拒绝；`andC` 合并 shape+index，两 index 须同 key prim；open index 不豁免必填字段；Abs→contract 反向投影仍保守 `undefined` |
| `.readonly()`（字段 / 容器） | 字段 → `NudoField.readonly`；`array()/tuple()` 根 → Abs `arr`/`tuple` `readonly: true` | `andC` 要求两侧一致；非字段非容器 `.readonly()` fail-closed；运行时投影忽略；dts 发 `readonly`；check 对 readonly 对象字段与容器上的写 / `delete` / 下标写 / `length` 写 / 数组 mutator 报 error `nudo:readonly-write`（运行时语义不变） |
| `fn` optional/rest + `overloads(fn(...), ...)` | `NudoFnConstraint.overloads` → Abs `optionalParams` + `FnOverload[]` | 可选须尾随；rest 末位且为 `array(...)`；必选在可选后 / 非末位 rest / 非数组 rest 拒；overloads 只收共享形参名 / 顺序 / 可选-rest 布局与元数的一等 `fn` 臂（嵌套 / escape / 非 fn 臂 / 元数错配 fail-closed）；canonical union 面为权威，arm 仅唯一命中时用于派发，歧义回落 union；dts 逐臂发射；每臂 throws 保留并 union 到 canonical face |
| `bind(name, c)` / `ref(name)` / `ref(name).at(path)` / `rel(op, name)` | binder/ref/rel 槽 → `binderTerm` / 字段投影 / 比较 Pred | binder 作用域为单个约束树；重复同名不同构、union 分支缺 binder、未绑定 / 环 / 缺字段 / 缺 index 匹配在加载期 fail-closed；`.at` 只按字面量 key 投影；`rel` 仅 `gt`/`ge`/`lt`/`le`（接受 `>` 等），是 check 证明义务（不可证 unproven）、不是运行时谓词；校验器面整条 entry fail-closed（`EntrySemantics.relational`），dts 保持域类型 + `Contract:` 注释 |
| 结构宏 `keySet` / `indexed` / `mapped` / `template` / `when` | **无 IR 节点**：加载期展开为普通 `shape`/`record`/`union`/`lit` 约束 | 只读规范化约束数据，不读 Abs / 用户值；不返 `any()`、不静默丢成员；错误统一 `nudo <name>(): …`（侧车 → `nudo:contract-load`，指令 → `nudo:contract-syntax`）。`keySet` 仅闭包 shape/record；`indexed` 仅闭合键 / 匹配 index key；`mapped` 重命名冲突拒；`template` 仅有限字面量笛卡尔展开（`TEMPLATE_EXPANSION_CAP = 256`），非有限部分拒；`when` 仅静态子类型 / 可证 disjoint，部分重叠 / any / unknown / 未解 ref → `conditional not statically decidable`；宏输入拒 `ref`/`bind`/`lazy` |
| `string().startsWith()` / `.endsWith()` | additive Pred ops（term + string literal） | 仅字符串标量链；check 判字面量隶属与更紧模式蕴含（符号字符串保持 unproven）；dts 发模板字面量类型（共存取交集）；guard/schema/standard 经共享 Pred 子集校验（非字符串拒绝；不支持形式 fail-closed） |
| `klass(name, instance, ctor?, statics?, { extends? })` | 导出根 `NudoKlassConstraint` → 类值 `brand(..., ctor:true)` + additive Abs facet `ctorSig` | 导出根 only；constructor 必须 `fn(...)` 无 return/overloads；实例方法不可 optional/readonly；静态成员不可用 `ref("This")`；单继承 `{ extends }` 要求纯 `klass`、同名链 / 深度 >16 拒；加载期合并基类成员并用 `leqAbs` 校验 override（返回协变 / 参数逆变、optional/readonly/字段↔方法一致），省略 ctor 继承（`ctorInherited`）；多继承 / mixin 与 validator 投影 fail-closed |
| 实例 / 方法 / `this` | `brand(name, shape({ fields, methods }))` + `fn` + `bind`/`ref` | 实例类方法侧车契约中未绑定 `ref("This")` 自动绑定到类实例 brand；静态方法与普通函数不自动绑定（`nudo:contract-load`）；`ref("This").at(field)` 需显式 receiver shape，否则缺字段 fail-closed |

**诊断复用纪律**：不新增诊断码；builder / macro 误用走 `nudo:contract-load`（侧车）或
`nudo:contract-syntax`（指令 / DSL）；合取冲突 `nudo:contract-conflict`；不可投影走各面既有
`*-unsupported` / `nudo:contract-not-projectable`；不把 builder 错误 catch 成 `any()`、不丢字段 /
overloads、不截断 tuple holes / 模板展开、不把未解 ref / 类 / 自定义 brand 当 `unknown`。
新增码必须登记 `diagnostics/diag-codes.ts` 并更新网站术语锚点。

**明确不支持（fail-closed）**：泛型条件 / 符号类型级 `T extends U ? X : Y`（`when` 只支持静态
可判定）；不同元数 overload；开放正则 / 无限模板展开；`view` / `internal` / `symbolKey`（无采用
证据）；类值 validator 投影；多继承 / mixin；`eff` 的 rejected / unsettled 契约声明；用户可写
类型参数 / 显式实例化（`<T>`、`f<number>(…)`）；`arraySameItem(base, i => project(i))` 类闭包式
约束（约束树必须可推导 / 可投影 / 可合取 / 可快照，`lazy` 是唯一闭包槽例外）与「项间同质」
（homogeneity）契约（跨位共享用 binder）。

**形参键命名（BUG-030 口径）**：`<fn>Input` 对解构形参按**字段名**建顶层键（不是 `_p0`
占位名）；占位名不是公共名。侧车 / 签名匹配仍以 `PublicName` 边界处理。

### 诊断码（执法面）

完整码表见 [`cli-semantics.md`](./cli-semantics.md) §5.2。与契约层直接相关的：

| code | severity | 触发 |
|---|---|---|
| `nudo:constraint-violated` | error | 推断 ⊭ **手写**契约 |
| `nudo:contract-domain-exceeds` | error | 跨文件注入域 ⊄ 手写契约（conf ∈ {exact,path} 且无截断） |
| `nudo:contract-drift` | warning | 已落盘生成段 ≠ 今日重算 |
| `nudo:contract-name-clash` | error | 生成段与手写同名（手写优先，跳过写入） |
| `nudo:contract-conflict` | error | 源码注解与侧车合取不可满足 |
| `nudo:contract-load` / `nudo:contract-cycle` | error | 侧车加载失败 / 导出形式不识别 / import 环 |
| `nudo:contract-underivable` | info | 约束传不下来（opaque / 循环） |

分析文件内调用点违例仍走 `constraint-violated`，与 domain-exceeds **按证据来源分流**。

---

## 关键不变量 / 设计决策（仍在约束代码的）

1. **类型本体仍是 Abs**；契约层是 NudoConstraint 投影 + 编排，不改内核。
2. **侧车导出 = 源码本地导出**；私有推导只在内存，服务 check，不进 `*.nudo.js`。
3. **手写 > 生成 > 隐式**；手写永不被 emit 覆盖。
4. **执法分档**：仅 handwritten 是义务；generated / 域证据是事实或 drift。
5. **参数位 `fn`（HOF）不参与违例判定**，只进展示（完整隶属判定另见 HOF 设计）。
6. **check 不 join、工件才 join**——join 回灌会把仍成立的上游契约误判失败。
7. **推导图数据，不是反编译**；无图时只 emit 域本身，不编造链。
8. **drift 比语义**：instantiate 后 entry Abs 上双向 `leqAbs`，不比源码字符串。
9. **自动绑定必须登记隐式依赖边**，否则逐出图缺边 → 静默陈旧结果。
10. **本地 auto-bind 不加载 `node_modules` 侧车**；依赖包契约只走显式 manifest/`exports.nudo` 的受限运行时（P2.0 已实现受限子集）；`autoBind=false` 退回显式指令模式。
11. **配置键是 `package.json#nudo.contract.*`**，不另设配置文件。
12. **`test --freeze` 不是契约固化路径**；契约固化是 `contract --emit`。
13. gold 门禁：`constraint-violated` 码名与语义不动；`contract-*` 只增夹具。
14. dts 是 Abs 的**单向有损投影**（与 CaseJson 同属序列化面），分析从不读回投影。

---

## 未决 / 未实施

- **项目根内 ambient 绑定**边界：**已落地**（`CheckOptions`/`EffectiveContractOpts.projectDir`：树外侧车不 ambient 加载；CLI/LSP 从 findProjectConfig 下传）。
- LSP **open-buffer** 侧车真值：**已落地**（`makeBufferAwareLoadModule` buffer 优先于磁盘，validate/hover/agent 同源；见 `sidecar-lsp.test.ts`）。
- `.nudo/cache` 跨会话隐式契约缓存：L1 部分 + L2 harvest 磁盘（`harvest-disk.ts`）；用户契约文件与引擎缓存严格分离。
- `nudo:contract-entry-only`（导出无根且无域）：**已落地**（analyzeFile entry@ 合成时 info；无手写/生成契约且无调用点域）。
- `nudo:contract-setter-only`（侧车键指向只有 setter 的类访问器）：**已落地**（2026-12-11；类 getter 是入口、setter 不是 ⇒ 这类契约绑不到入口，check 面报 warning 点名，不挡 exit）。
- 工件 join 后组合式：**已恢复**（多调用点同 root 纯 shift → `union(shift…)`；仍展开式 = 含 join/opaque 链）。
- 形参名对齐 / class 方法侧车键：param-mismatch 已执法；`Class.method` 近失配（裸 `method`）报 load 提示。嵌套 pattern 名仍走 mismatch。

---

## 源码锚点

- packages/core/src/algebra/contract/contract.ts
- packages/core/src/algebra/contract/constraint-core.ts
- packages/core/src/algebra/contract/constraint-builders.ts
- packages/core/src/algebra/refine.ts
- packages/core/src/algebra/check.ts
- packages/core/src/algebra/scan.ts
- packages/core/src/algebra/generalize.ts
- packages/core/src/algebra/derivation.ts
- packages/service/src/emit/contract-emitter.ts
- packages/service/src/emit/contract-derivation.ts
- packages/service/src/emit/contract-surface.ts
- packages/service/src/evaluator/config.ts
- packages/service/src/case-json.ts
- packages/service/src/dts-generator.ts
- packages/nudojs/src/index.ts
- packages/lsp/src/agent-tools.ts
- packages/lsp/src/validation.ts
- docs/examples/contract-derivation/

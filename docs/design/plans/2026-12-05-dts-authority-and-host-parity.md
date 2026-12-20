# dts 权威切换与宿主同源计划（2026-12-05）

> **状态**：现行（实施中；未闭环项见 §6）。
> **来源**：`tmp/bug-report.md` 58 条开放条目（2026-12-05 复核，HEAD `5dd1553a`；高 38 / 中高 15 / 中 5）。
> **上游**：[根因根除计划](./2026-11-24-root-cause-eradication.md)（Phase 0–4）与
> [审计修复计划](./2026-11-15-bug-audit-fix-plan.md)（D1–D8）。本计划只承接它们未覆盖的残余；
> 纪律不变：**不按 bug 编号施工、同一根因只修一次、未支持的构造以 degraded 显式上屏**。
> bug 编号是审计报告自己的序列，只作覆盖断言与验收清单，不到源码注释里找对应修复。
> **生命周期**：已交付阶段不在此保留 evidence（证据在测试 / changeset / git），只留未闭环项与门禁口径。

## 0. 为什么不是逐条修

审计 34 条那轮的判据：「如果修完这条，同组的下一条还会以别的形态复发，就是设计类」。
58 条按修复点归并：31 条是单点缺陷，11 条靠重构消副本，16 条集中在 dts 发射器。
其中已有五类在复发：

| 根因 | 复发史 | 本批条目 |
|---|---|---|
| `.js` 说明符映射到 `.ts` | BUG-035（service 模块加载）→ BUG-400（注解解析）→ 契约侧车、LSP 各自那份实现 | BUG-412 / 504 |
| LSP 与 CLI 同源装配 | D7（改的就是 `resolveCalleePolyFn`）→ 同一函数对成员被调者早退 | BUG-487 / 505 / 507 / 508 |
| 内建类型名单 | core `builtinTypeAbs` 与 service `TS_TYPE_TOKENS` / `isRuntimeGlobalCtorName` 各一份 | BUG-452 / 470 / 495 / 497 |
| 守卫降级 | `if` 路径走 `typeNarrowCallOf`；短路路径自己拼 `$narrowTypeOf`（`short-circuit.ts`） | BUG-499 |
| Abs → 类型文本渲染 | check 的 `format.ts` 与 dts 的 `dts-type.ts` 各一份 | BUG-428 / 432 |

现有闸门抓不到它们：`scripts/check-hygiene.mjs` 的孪生规则只按函数名正则抓第二份
（`resolveRelativeModule` / `resolveDepPath` / `nodeNextSpecRewrites` 三个名字不同，抓不到）；
`face:matrix` 只有 42 例，而审计每批用 50–105 例单构造差分仍以约 4% 的命中率发现新条目。

## 1. 决策

**D1 · dts 权威（B 方案）。** `nudo export --format dts|all` 对 **TS 输入**（`.ts/.tsx/.mts/.cts`）以
TypeScript 编译器的声明发射（`emitDeclarationOnly`）为声明文本的唯一来源；nudo 只叠加 tsc 不知道的证据
（throws / 契约）作 JSDoc。**JS 输入**保留 nudo 推断通道（现状，输出逐字节不变）。

- 依据：58 条里 31 条涉及 dts 产物面（27 条以它为首要出错面），其中 TS-only 构造（注解采用闸门 / 类面 /
  声明集合 / 类型变量渲染）对 TS 输入按构造消失；逐族对账成本没有上限。
- 回落：TS 输入在 `typescript` 不可解析、声明发射失败、`.d.ts` 自身作输入、或显式
  `--dts-authority nudo` 时走 nudo 推断，并在模块 marker 行之后落台账
  `// nudo:dts-authority nudo — <原因>`。`--dts-authority <auto|tsc|nudo>` 默认 `auto`。
- 代价：运行时需要 `typescript`——`nudojs` 以**可选 peerDependency** 声明，惰性解析：先按被分析文件
  所在目录（项目自带的编译器），解析不到再按 nudojs 自身的安装位置（文件在任何 node 项目之外时
  仍有 tsc 权威；项目那份包在但加载失败则按不可解析处理，不换用别处的那份——集成期由 face-matrix
  的 `/tmp` 语料暴露并补上），
  JS-only 用户不安装。与「逐步退休 tsc」的终局有张力；迁移期本来就要求双跑（`limitations.md` §5），
  退休 tsc 之后输入已是 JS，走推断通道。
- 有效性闸门：nudo 推断的 dts 文本在落盘前做**进程内自编译**（TS API，`--strict --noEmit`）。不过 ⇒
  `--out` 不落盘该文件、exit 1、stderr 逐条 `nudo:dts-invalid`、`--json` 报 `dtsValidity`；stdout 模式仍打印
  文本但同样 exit 1。`--dts-gate off` 关闭。消费方编译没有消费方文件可编，留在测试 harness。

**D2 · 宿主同源。** 模块说明符解析、求值失败 ⇒ 诊断的折叠、agent 机器面的信封与渲染、LSP 符号 / 导航面的
AST 口径，各留**一份实现**（core 或 service）；CLI / LSP / vite / agent 只调用。

**D3 · 内建类型名单数据驱动。** lib 全局类型名由 `typescript/lib/lib.*.d.ts` 生成（生成器产物进 CI 对账），
core 折叠器的 default 臂先查生成表；手写模型只保留结构可表达且常用的类型。service 的两份名字表改读同一来源
（第二波）。

**D4 · 守卫降级单一路径。** 短路路径（三元 / `&&` / `||`）与 `if` / `switch` 路径同走 `typeNarrowCallOf`。

**D5 · check 签名文本是 Abs 记法，不是 TypeScript 语法（实施中订正）。** 报告 BUG-428 / 432 期望
`nudo check` / `--json` / hover 的类型文本是合法 TS 类型名。核对后这是**文档化的记法**，不是泄漏的内部标签：
网站 `api/core.md` 明写 `eff`「rendered `promise<inner>`」，`formatShape` 对 `NaN` / `Infinity` / `-0` 保留
JS 写法是 `format-lit-null-negzero.test.ts` 钉住的字面量保真要求；core 测试有 182 处 `promise<`、网站 35 处、
`docs/examples` 4 处逐字节钉。改记法是一次产品重定义（还要处理指令 / 契约文本的记法往返），不是修复。
处置：代码不动；在 check 指南（en + zh）的显示规则里标明「签名文本是 Abs 记法，TS 声明看 `nudo export --format dts`」。

**非目标**

- 不重写求值器 / transpile；不把 core 的节点折叠器换成 TS checker（Abs 要的是值域，checker 给的是类型）。
- 不整体重写 dts 发射器：JS 推断通道复用现有代码。
- 不实现装饰器 / `accessor` 的转译（`migrate strip` 只闸门化，不猜）。

## 2. 条目处置总表（58 条）

| 切片 | 条目 | 处置 | 阶段 |
|---|---|---|---|
| DtsAuthority | TS-only 的 BUG-437 / 454 / 461 / 472 / 482 / 493 / 502 转为 **legacy-only** | dts 权威切换 + 有效性闸门 | Phase 5 |
| ModuleResLspSymbols | BUG-412 / 504 / 505 / 486 | 说明符改写表收敛到 core；LSP 符号 / 导航面改读保留 TS 节点的 AST | Phase 6 |
| HostParity | BUG-487 / 506 / 507 / 508 | fail-closed、test 信封、whatIf 渲染、签名帮助下沉为共享实现 | Phase 6 |
| AnnotationFold | BUG-423 / 436 / 441 / 452 / 469 / 470 / 480 / 495 / 497 | 折叠器单一入口补全 + 内建名单生成 | Phase 7 |
| EntryDomain | BUG-421 / 424 / 430 / 431 | 入口域 / 入口普查单点 | Phase 7 |
| Narrowing | BUG-413 / 419 / 425 / 433 / 466 / 481 / 499 | 单一降级路径 + 单点 | Phase 8 |
| CollectionsBuiltins | BUG-406 / 407 / 411 / 483 / 485 / 494 / 496 | 基数不变量 + 内建建模 | Phase 8 |
| InferenceChannel | BUG-438 / 439 / 440 / 458 / 492 / 501 | JS 推断通道（dts 权威切换后仍生效的一半） | Phase 8 |
| CommandRender（主控实施） | BUG-488 / 503 | budget quickfix 的幂等判据按函数；migrate 产物闸门下沉到库面并给 verify 共用 | Phase 8 |
| 按设计不改 | BUG-428 / 432 | check 签名是文档化的 Abs 记法（D5），只补文档说明 | — |
| 第二波 | BUG-460 / 467 / 476 / 477 / 490 / 491 | 类面 / 键在场三处同改 / Error 家族 | Phase 10 |

**legacy-only**：只出现在 TS 输入的 nudo dts 路径上的条目。`--dts-authority auto` 下 TS 输入不再经过；
显式 `nudo` 或回落路径可见，产物带台账行。不逐条修。

## 3. 阶段与收口口径

| 阶段 | 收口口径 | 状态 |
|---|---|---|
| Phase 5 · dts 权威切换 | TS 输入的声明文本 = tsc 发射 + nudo 证据 JSDoc；JS 输出逐字节不变；回落带台账；模块 marker / `export {}` / `--out` 重基 / 导出面裁剪对 tsc 文本生效；`--json` 增 `dtsAuthority` / `dtsValidity`；有效性闸门不过不落盘 | **已交付**（2026-12-07）。集成补：`typescript` 加第二解析根（文件所在目录解析不到时按 nudojs 自身安装位置——face-matrix 的 `/tmp` 语料暴露了「夹具在任何 node 项目之外就没有 tsc 权威」；项目那份包在但加载失败则终态，不换用别处）；可选 peer `>=5.0.0`（`ModuleResolutionKind.Bundler` 的下限）+ lockfile；face-matrix 三条旧钉（namespace 字面量 / bigint / 嵌套对象方法）从 nudo 渲染改钉 tsc 文本 |
| Phase 6 · 宿主同源 | `nodeNextSpecRewrites` 只在 core 一份（经 `@nudojs/core/internal`）；TS 引用方的 `./x.js` / 无扩展名 import 能找到 `.nudo.ts` 侧车并执法；LSP `resolveRelativeModule` 改读同一张表；LSP 符号 / 导航面读 `keepTs` AST，类型位置的导入可跳转 / 引用 / 重命名，enum / interface / type 进大纲；求值失败诊断、test 信封、whatIf 渲染、签名帮助在 CLI / LSP / vite / agent 同结论 | **已交付**（2026-12-07）：412 / 504 / 505 / 486（含依赖指纹的根 / 第二跳按宿主命中的真实文件归一）、487 / 506 / 507 / 508。集成补：LSP 未保存 buffer 的候选表并入 service `moduleResolveCandidates`（此前是第三张手写表）；`C.static.m` 的类方法桥拆名与静态分流；`migrate --verify` 的求值失败折叠改走 `foldEvalGateFailures`。残余见 §6 |
| Phase 7 · 注解折叠与入口域 | 构造签名 / 计算 symbol 成员 / `as const` 包裹的 `typeof` / `Iterable` 族 / 宿主全局 `typeof` / 内建全局类型 / RegExp brand / 模板字面量类型在折叠器单一入口落地；生成器 `--check` 进 `lint:hygiene` 链；类级类型参数、解构默认值、对象方法 `this` 接收者、访问器进入口面 | **已交付**（2026-12-07；访问器一条 2026-12-11 随第二波补齐）：注解折叠 423 / 436 / 441 / 452 / 469 / 470 / 480 / 495 / 497，入口域 421 / 424 / 430；访问器进普查（BUG-431）在 ClassFaceDts 交还类面文件后落地（见 §8 AccessorCensus） |
| Phase 8 · 单点修复 | 基数不变量（抽象基数不得 `#exact`）；Map 抽象键、`Object.assign` 函数目标、`yield*` 委托返回、描述符模型、`bind` 签名；守卫单一路径 + 六条收窄单点；JS 推断通道六条；`migrate strip` 产物闸门下沉到库面（已知 TS-only 残留给标签 + 产物按 JavaScript 解析兜底，装饰器 / 自动访问器 fail-closed），verify 共用同一判据；budget quickfix 函数级判据、不下发空动作 | 实施中（CommandRender 部分已交付） |
| Phase 9 · 门禁 | 宿主间对账矩阵（同一夹具在 CLI / LSP / vite / agent 上结论一致，不一致即红）替换按函数名抓的孪生规则；`face:matrix` 按各切片的一变量对照扩充 | `scripts/host-parity.ts`（六条 case：侧车 / 求值失败 / test 信封 / what-if / 签名帮助 / 补充诊断通道）+ `host:parity` 脚本项 + `ci.yml` 步骤（Face matrix 之后）已接；face-matrix 扩 26 条一变量对照（42 → 68 case，新增 `checkIssuesNot` 阴性判据、`dtsRejected` 闸门判据、`ext: "js"` 与 `dtsArgs` 通道钉） |
| Phase 10 · 第二波 | 类面（字段重声明 / well-known symbol 方法 / 函数体内类表达式 / 类构造器值 brand）；键在场判据三处同改；Error 子类 brand 观测 | **已交付**（2026-12-11）：类面五条（ClassFaceDts：460 / 467 / 476 / 477 / 491，验收面 = JS 输入的 dts + check 面，TS 输入的 dts 已由 tsc 权威覆盖）；键在场判据单源 + 同族根因（KeyPresence：490、类型映射槽表吞 `__proto__` 键、zod 产物的 `__proto__` 校验并入 `z.preprocess`）；访问器进普查（BUG-431，主控）；守卫收窄残差（主控）。残余见 §6 |

## 4. 并发切片与文件归属

同一时刻多个切片在同一工作树施工；**文件归属互斥**，集成由主控做（全仓 lint、跨切片测试、face-matrix 扩充、提交）。

| 切片 | 归属 |
|---|---|
| DtsAuthority | `packages/nudojs/src/commands/export.ts`、`export/**`、nudojs 的 export 既有测试、`packages/nudojs/package.json`、export 命令参考页（en + zh） |
| ModuleResLspSymbols | core `algebra/contract/{sidecar-path,contract}.ts` + 新 `module-specifier.ts`、`internal.ts`、`algebra/scan/semantic-index.ts`；service `module-specifier-rewrites.ts` / `load-module.ts` / `type-annotation-resolve.ts`；`parser/src/parse.ts`；`lsp/src/symbols.ts`、`lsp/src/server-navigation.ts`（仅导航 / 符号 / rename 冲突检查的解析入口那一处） |
| HostParity | `lsp/src/{agent-tools,validation,server-ide,signature-help}.ts`；nudojs `commands/{check,check-command,test}.ts`；`vite-plugin/src/check-assembly.ts`（装配点；`index.ts` 只是入口）；共享实现落 service（`analyzeFile` 结果 → 诊断 / 信封 / 类型文本） |
| AnnotationFold | core `algebra/contract/ts-type-shape.ts`、新 `lib-global-types.generated.ts`、`scripts/gen-lib-global-types.mjs`、根 `package.json` 的 `lint:hygiene` 链 |
| EntryDomain | core `algebra/{generalize,directive-scan}.ts`、`algebra/scan/scan-top-functions.ts`、`algebra/exec/transpile/expr/object.ts` |
| Narrowing | core `exec/runtime/narrow.ts`、`exec/transpile/expr/{short-circuit,assignment,transpile}.ts`、`exec/transpile/stmt/{statement,fn-body}.ts`、`stmt/predicates.ts`、`algebra/check/member-diag.ts` |
| CollectionsBuiltins | core `algebra/{collections,descriptor}.ts`、`exec/runtime/containers/iterate.ts`（`$concat` / `$arrRest` 实际在 `containers/spread-rest.ts`）、`exec/runtime/async.ts`、`exec/class/invoke.ts`、`builtins/object/{descriptor,methods}.ts`；集成期扩权（2026-12-07，基数门必须单点）：`containers/{elems,iterable-capability,iter-check}.ts`、`builtins/error/iterator.ts` |
| InferenceChannel | core `exec/transpile/expr/function.ts`、`abs-fn.ts`、`algebra/promote-scan.ts`、`builtins/promise.ts`；service `analyzer-orchestrate-uncached{-cases}.ts`、`analyzer-ast.ts`、`emit/{dts-type,dts-signature,dts-widen}.ts` |
| CommandRender（主控） | nudojs `migrate.ts` / `commands/migrate.ts`；service `emit/quickfix-edits.ts`；website check 指南（en + zh） |

施工纪律（每个切片相同）：不提交、不 `git stash`、不跑全量 build / 全仓 lint / 全量 vitest；
vitest 只跑改动相关的既有测试文件且经全局锁串行（`flock /tmp/nudo-vitest.lock pnpm exec vitest run
--changed HEAD --maxWorkers=2 <files>`）；新增测试并入既有文件（`check:diff-face` 的新增测试文件预算为 0），
标题与文件名不带缺陷编号；测试夹具内联，不读 `tmp/`（不进 git）。

## 5. 门禁口径

| 门禁 | 判据 | 落点 |
|---|---|---|
| G1 dts 有效性 | nudo 推断的 dts 自编译 0 error，否则不落盘 + exit 1 | Phase 5（`export/dts-validity.ts`） |
| G2 基数不变量 | 元素可能相等或数量未知的集合 / 展开结果不得给出精确基数 | Phase 8（`$concat` / `makeSetAbs` / `collectionExactLen`） |
| G3 内建名单生成物 | `node scripts/gen-lib-global-types.mjs --check` 与已提交产物一致 | Phase 7（`lint:hygiene` 链） |
| G4 宿主间对账矩阵 | 同一夹具在 CLI / LSP / vite / agent 上结论一致 | Phase 9 |
| G5 face-matrix 扩充 | 每个已修条目的一变量对照进矩阵 | 集成时由主控补入 |

## 6. 未闭环 / 残余

**转第二波（有明确修法）**

- （已全部交付，2026-12-11：BUG-431 访问器进普查、守卫收窄残差四条、键在场判据单源。下面保留当初的记录供追溯。）
- ~~BUG-431 类访问器（getter / setter）进函数普查面~~：已交付——**类 getter 是函数入口**（普查名 `Owner.key`、零形参、
  返回位 = 读属性的结果），setter 不是入口；侧车键指向只有 setter 的访问器时 check 面报 warning
  `nudo:contract-setter-only`。实现落点见 §8 AccessorCensus；边界见 `limitations.md` §1.4。
- 守卫收窄残差：`typeGuardsOf` 同名只保留首条（`"a" in x && typeof x.a === "number"` 的第二条被丢）；
  `!(x.kind === "a")` 这类取反测试式没有补集事实；假值守卫臂（`&&=` 的保留臂、`x && y` 的假值臂）没有
  「只留 falsy」算子，保留整个左值域（sound 上界）；联合 join 不做子吸收（`true` 与 `boolean` 域同在时
  打成 `true | boolean | undefined`），所以真值臂不把布尔域收成 `true`。
  已在集成期闭合的四条（见 `.changeset/guard-residuals.md`）：判别等值的补集臂、合取测试式的类型事实
  进三元真臂、模块顶层 const 守卫别名、真值守卫臂剥确定 falsy 的成员（`$removeFalsy` /
  `$removeMemberFalsy`）。
- service 的名字表（`TS_TYPE_TOKENS` / `isRuntimeGlobalCtorName`）改读 D3 的生成表；`@types/node` 与
  限定名（`Intl.Collator`）同理。
- 键在场判据改单源（BUG-490：按名字排除 `Object.prototype` 成员 ⇒ 覆写了 `valueOf` / `toString` 的实例被
  校验器拒）。已交付：core `denote.ts` 的 `hasPropertyByOwner`（库函数）与 `hasPropertyClause`（产物内联的
  同一份子句文本）是唯一实现，guard / standard / zod 三面经 `@nudojs/core/internal` 引用；`check-hygiene` 的
  双胞胎规则指向新名字。
  同族根因（第二波实测）：`contract/ts-type-shape.ts` 的槽表是普通对象，`slots["__proto__"] = …` 命中
  原型 setter ⇒ TS 注解里名为 `__proto__` 的成员在类型映射阶段就被吞掉；zod 产物的 `__proto__` 校验此前挂在
  `.superRefine` 上（收到的是解析后的输出）⇒ 对自有数据属性恒报 required，现已并入校验原始输入的
  `z.preprocess`。
- enum member 的 `findExportDefinition` 分派未做（ModuleResLspSymbols 计划内跳过）。

**第二波遗留与复核（2026-12-11 实测，2026-12-17 复核）**

- ~~`["constructor"]` 计算键方法的求值退化（`C.constructor() => unknown`）~~（2026-12-20 已修：`class-emit` 仅按 `kind === "constructor"` 判构造器，计算键同名方法进 `spec.methods`；实例 / 原型 `constructor` 读与调用经 spec 方法派发，原型默认构造器占位不再被判作用户写）。
- 490：dts 可选成员名槽的类型是 `T | Function`，`z.output` 一侧未同步放宽（需要新的机制类型断言）。
- CollectionsBuiltins 的 report-only 四条：原型链数据 `__proto__` 遮蔽、`G.__proto__ = H` 类值写未建模、
  `g instanceof G` 仍 `boolean`、frozen getter-only 的严格模式路径未钉。
- TS 输入的 dts 未见 `Contract:` / `Case:` 叠加（D1 领域；未深究）。

**2026-12-17 复核已收口（证据在测试 / git）**

- **对象字面量访问器**：getter 与类 getter 同口径进入口表并执法侧车契约（`api = { double: fn({}, number()) }`）；
  setter 不是入口。见 §8「落地结果」与 `limitations.md` §1.4。
- **侧车未绑定键**：近似打错的 fn 导出、源码访问器 / 对象方法袋、非法逃生标记报 `nudo:contract-load`
  （`sidecar-load.test.ts`）；与源码完全无关的契约库 fn 导出仍按设计静默（供库型侧车复用）。
- **开放数组下标读**：具体与抽象下标同口径并入 `oobUndef` marker（`element | undefined`）；`arr-index-open-oob.test.ts`。
- **证据域桥**：`C.static.m` 的方法名拆分与值域桥同源（`classMethodNameOf`）。
- **467 / well-known symbol**：集合迭代器元素域随 `next` 结果发布；`Symbol.dispose` / `asyncDispose` / `metadata`
  纳入 `WELL_KNOWN_SYMBOLS`；`dts-root` 接受 `Class.@@symbol` 入口名（`dts-projection.test.ts` / `semantic-index-entries.test.ts`）。
- **计算键键家族**：`Object.keys/values/entries` 取索引签名值域（固定槽 ∪ 签名），见 `object-computed-key-keyset.test.ts`。
- **URLSearchParams**：`get/has/getAll` 字面量 init 精确、不可知条目表给结果类型域，见 `algebra-eval-builtins.test.ts`。
- **单行 JSDoc `@nudo:throws`**：`extractDeclaredThrows` 与 dts `@throws` 证据识别 `/** @nudo:throws TypeError */`
  （`declared-throws.test.ts` / `export-format.test.ts`）。
- **`nudo health` 内存**：默认堆预算（V8 堆上限 1/4，可调）+ 冷逐出使大仓 `nudo health` 在默认堆内完成；
  残余（重建墙钟 / 单文件瞬峰）见 `limitations.md` §1.4。

**已知精度缺口（记档，不阻塞；跨面支持矩阵与实验面索引见 [`projection-support-matrix.md`](../projection-support-matrix.md)）**

- 注解折叠（显式映射工具）：TypedArray 品牌成员面（`fill` / `subarray` / `slice` / `at` / `join`、`u.buffer.byteLength`、
  `ArrayBuffer.slice`）；RegExp 品牌的 `exec` 元素 `unknown`；`globalThis` 未在 `exec/capabilities.ts` 建模；
  `format.ts` 没有构造签名渲染（`new (…) => T` 与调用签名同显示，行为已区分）；`typeof parseInt` 类函数值仍是 `any`。
  Route A 下默认分析在解析期剥除 TS 形参注解（无约束入口显示 `any`），不属此列。
- 已收口（2026-12-20）：纯 `Iterator<T>` / `AsyncIterator<T>` 不保证 `[Symbol.iterator]`，映射的
  `@@iterator` 槽为可选 ⇒ spread / for-of 保留 `T[]` 元素域但记 may TypeError（不再假绿）。
- ~~入口域：计算键对象方法（`[k](x) {}`）仍 `nudo:opaque-result`~~（2026-12-20 已修：`esmObjectMemberSlotOf` 改用共享 `classMemberKeyOf` 解析顶层字面量 const 计算键，与入口表/求值桥同口径；动态键仍走 `unnamedExportMembers`）。
- ~~守卫：用户类型谓词只收模块顶层声明（`predicates-typeguard.ts` 按源码重解析后只走 `program.body`），
  函数体内嵌套的 `function isNum(v): v is number` 不参与收窄 ⇒ 调用它之后的成员访问仍记 L2~~（2026-12-20 已修：全作用域收集候选，调用点经 `SemanticIndex` 的词法绑定身份解析；嵌套声明按可见作用域生效，被参数 / 局部遮蔽的调用不再错误窄化；偏移不可用的外部重排 AST 只保留模块顶层回退）。
- 容器：`new Set(xs)[0]` 数字下标读（`arr-index.ts` 的历史口径）、`Object.groupBy` / `Map.groupBy`、
  forEach 回落快照。
- 求值器的 fork 臂隔离仍有未覆盖形态（见根因根除计划 §2.6：动态被调、`.bind`、回调、对象别名、
  `this.set()`、类实例方法），会给出错误的精确值。不在本计划范围；先用 fail-closed 止血，是否改成
  store-passing 的求值模型另立决策。

## 7. 验证配方

```bash
pnpm run build                      # 跑 CLI / dist 面 e2e 与 host:parity 前必须
pnpm run lint && pnpm run lint:tests
pnpm run lint:hygiene               # 含 G3
pnpm run face:matrix                # 构造 × 面棘轮（68 case，源码态 CLI）
pnpm run host:parity                # G4：CLI / LSP / agent / vite 四个 dist 宿主对账（六条 case，无基线）
pnpm run verify:examples
pnpm exec vitest run --changed HEAD --maxWorkers=4   # 按用户约束必须带 --changed；全量须显式限并发
```

## 8. 第二波切片（Phase 10）

验收面重定：TS 输入的 dts 已由 tsc 权威覆盖，类面五条（460 / 467 / 476 / 477 / 491）的验收面是
**JS 输入的 dts（nudo 推断通道）+ check 面**。

| 切片 | 条目 | 归属 | 状态 |
|---|---|---|---|
| ClassFaceDts | 460 / 467 / 476 / 477 / 491 | service `emit/dts-{module-assembly,class-emit,surface-module,surface-class,module-emit,function-emit}.ts`、`dts-type.ts` 的 brand 臂（仅此一臂）；core `scan/member-keys.ts`、`generalize.ts` 的 `classMemberKeyOf`（仅委托）；nudojs `commands/export/{export,dts-face,dts-authority}.ts` 的 `Class.member` 判定（收成一份） | 已交付（2026-12-11） |
| KeyPresence | 490（+ 同族根因：类型映射的槽表吞 `__proto__` 键） | core `algebra/denote.ts`、`contract/ts-type-shape.ts`（按成员名写入的槽表改无原型）、service `emit/{standard-schema,schema-generator}.ts`（单一实现经 `@nudojs/core/internal`）；zod 产物的 `__proto__` 校验并入 `z.preprocess`（挂在 `.superRefine` 上时对自有数据属性恒报 required） | 已交付（2026-12-11） |
| `__proto__` 槽表同族清剿 | 普通对象槽表按用户成员名写入时吞 `__proto__` 键（实测丢键 4 组 + 读码同形态 8 处） | core `algebra/constraint.ts` ×2、service `emit/dts-signature.ts` ×3、`contract-{draft,emitter,surface}.ts` 与 `analyzer-orchestrate-uncached-cases.ts` 共 8 处（KeyPresence）；`emit/dts-module-assembly.ts` 的槽表拷贝与 `contract/contract.ts::fmtConstraint` 的键文本（ClassFaceDts）；`emit/dts-widen.ts` obj / fn 臂（主控，已落） | 已交付（2026-12-11）：引擎根因（槽表键文本 + rekey 无原型）在 `exec/runtime/loop-widen.ts` 六处、`state.ts`、`run.ts` 的 `bindNamespace` 落地；accessor-setter 按原生语义（CollectionsBuiltins 的 `setProtoAccessorWrite`） |
| 宿主补充通道 | vite 面并入 `collectCheckSupplementIssues` | `vite-plugin/src/check-assembly.ts` + host-parity 第六条 case | 已交付（主控） |
| 守卫收窄残差 | 补集臂 / 合取三元事实 / 模块级别名 | core `exec/transpile/stmt/{predicates-discriminant,statement,fn-body}.ts`、`expr/{short-circuit,operators}.ts`、`exec/transpile.ts`；指纹探测口 `key/load-deps-fp.ts` | 已交付（主控）；`$removeFalsy` 见下 |
| AccessorCensus | 431 | core `scan/semantic-index.ts`（`memberTableOf` 的 getter 进 `accessors` + `keys`、`collectClassDef.memberOf`、`recordUnnamedClassMembers`、`classMethodsOf`、`instanceMemberOf`）、`generalize.ts`（`isRegistrableClassMethod`、新 `classMemberIsGetter`、类方法桥 `$get`）、`directive-scan.ts`、证据域桥 `check-may-throw.ts`、`contract/contract.ts`（`reportSetterOnlyAccessorContracts`）、新诊断码 `nudo:contract-setter-only`（`diag-codes.ts` / `check.ts` / `check-report.ts`）；service `analyzer-orchestrate-uncached-cases.ts`（`evalClassMethodWitness` 沿 `EvalClassSpec` 链检测 getter）、`emit/dts-class-emit.ts` + `dts-surface-class.ts`（访问器入口单声明、`Case:` 挂 `get` 行） | 已交付（主控，2026-12-11） |
| FalsyOperator | `$removeFalsy` / `$removeMemberFalsy` | core `exec/runtime/narrow.ts`（实现；`$removeMemberNullish` 与它共用一份容器分发）、`exec/{index,runtime,runtime/async,transpile/runtime-import}.ts` 的登记、`public-api.snapshot.json`；接线点 `transpile/stmt/predicates-nullish.ts`（裸真值守卫的 `grain: "truthy"`）、`expr/{assignment,operators}.ts` | 已交付（主控） |

**访问器进普查的表示（431 的设计决定）**：**只有 getter 是函数入口**，名字 `Owner.key`、零形参、返回位取
getter 体的观测——侧车 `Owner.key = fn({}, number())` / `Owner_key` 从此能执法（审计夹具：getter 实际返回
`"not-a-number"`、契约要 `number()` ⇒ 此前静默放过）。setter 不进普查：它与 getter 共用属性名，拆不出第二个
侧车导出键；setter 的形参约束与「只有 setter 的访问器」记为明确的能力边界（写进 `limitations.md`），侧车键
指向 setter-only 访问器时不得静默——至少报一条 info 点名「该键是 setter，普查面没有它」。接收者：类访问器 =
按构造器形参域构造的实例（与类方法桥同口径），对象字面量访问器 = 宿主对象（与对象方法 `this` 接收者同口径）。

**落地结果（2026-12-11）与上面三处不同**：①「不得静默」落成 check 面专用码 `nudo:contract-setter-only`，
级别 **warning**（不是 info——它和 `nudo:contract-violated` 一样表示「一条用户写下的契约没有生效」；仍不挡
exit），扁平键与类名袋两种写法都点名，每个侧车每次分析只报一条。② 接收者 = 类方法桥的实例
（`instanceForMethodBridge`，构造实参按构造器形参注解；静态 getter 在类值上读）；继承的 getter 沿 `superClass`
链。③ **对象字面量访问器**已随对象访问器契约切片交付（2026-12-17）：对象字面量 getter 与类 getter 同口径进入口表，
侧车袋成员契约（`api = { double: fn({}, number()) }`）绑定并执法；setter 仍不是入口。其余：dts 面访问器入口不发方法声明（方法 + 同名访问器 = 重复成员），`Case:` 叠加挂
`get` 行，基类访问器在子类不重发；test 面见证用注册表 `accessors` / `staticAccessors` 沿 `EvalClassSpec` 链检测
getter、`$get` 派发（不新增公开导出）。

## 9. 风险与回滚

- **`typescript` 是运行时依赖**：可选 peer，惰性解析；不可解析时 dts 自动回落 nudo 推断并落台账，
  JS 输入路径完全不加载它。
- **有效性闸门会让此前「静默错产物」的导出变成 exit 1**：这是有意的行为变化（changeset 写明）；
  `--dts-gate off` 是逃生口。
- **LSP 符号 / 导航面换 AST 口径**：保留 TS 节点的 AST 多出 TS 种类节点，既有按节点类型分派的分支要逐个确认；
  值使用的既有导航用例逐字不变是验收线。
- **回滚**：每个切片一个 changeset、可独立 revert；Phase 5 的回滚不牵动 service / core。

# Nudo 类型系统架构（单轨）

> **唯一真理源**：`Abs = shape × term × pred × conf`（类型即计算）。
> 位置：`@nudojs/core/src/algebra`。
>
> 产品命令面 / any·unknown / check 门禁语义见
> [`cli-semantics.md`](./cli-semantics.md)。
>
> **无第二套 IR**：生产求值 Abs 原生、单引擎 **evaluator**（transpile+exec）；
> 不可求值 / 求值失败 **fail-closed**（unknown/空导出），无解释兜底。
> dts / schema / guard / LSP hover / 序列化都是 **Abs 的单向外延投影**
> （`formatShape` / `absToTSType` / `absToSchemaSource` / 守卫生成器）。
> 约束构建器（`number()` / `shape({...})` 等，`*.nudo.js` 模板）进入 Abs 作为 Pred。
>
> 无 `NUDO_KERNEL` 开关、无 `packages/kernel`、无双矩阵。

> **Executive summary (EN).** This document is the single source of truth for the Abs architecture: `Abs = shape × term × pred × conf` (types as computation). There is one IR and one evaluation engine (evaluator: transpile + `new Function`); failures fail closed (unknown / empty exports) — no interpreter fallback. dts / schema / guard / LSP hover / serialization are **one-way lossy projections** of Abs and are never read back. Constraint builders (`number()`, `shape({…})`, …) enter Abs as Preds and participate in algebra. Trust boundary: analysis **executes** target code in-process — treat `nudo check` / `nudo test` like running the code; sidecar `*.nudo.js` and mocks are ordinary JS inside that boundary. Cross-product invariants are listed near the end of this document; product CLI face lives in `cli-semantics.md`.

---

## 分层

```
parser ──▶ core
            ├── algebra/     ← 类型本体（Abs / Term / Pred / Φ / check / surface）
            ├── format       ← 外延投影（formatShape / formatAbs / absToTSType）
            └── refinements  ← *.nudo.js 约束构建器 → Pred
                 │
                 ▼
            service/evaluator    ← Abs 原生：evaluator（transpile+exec）单引擎
                 │
                 ▼
            service / lsp / vscode / dts / schema
```

## 运算路径

| 运算 | 路径 |
|---|---|
| `+ - * / %` 数值/字符串 | 代数 `add/sub/mul/div/mod` |
| `< <= > >=` 数值/字符串字面量 | 代数 `cmp` |
| `=== !==`（含 nullish） | 代数 `strictEqAbs` / `cmp` |
| `typeof` / `!` / 一元 `-` | 代数 `surface.ts`（`typeofAbs` / `notAbs` / `negAbs`） |
| 对象 spread / join | 代数 `spread` / `joinAbs` |
| range narrow | Pred 编码进 Abs |
| union | 逐成员代数 |
| refined 方法/属性 | `dispatchMethod/Property`（宿主扩展） |
| 混合 `+` / 无法判定的比较 | 粗化回 shape 基类型（Abs 内部，不传播约束） |

路由：`algebra/surface.ts`（一元/相等）+ `algebra/arithmetic.ts`（二元算术/比较）+ `algebra/objects.ts`（spread/join）。

## 约束如何传播

1. 调用点参数 `tagParamArg` 挂 `var(name)` 项身份（WeakMap 旁路）。
2. `if (x > 5)` → 真臂以 `withExecPhi(Φ ∧ test.pred)` 作用域进入路径前提 Φ（假臂合取否定）。
3. 分支内 `x+1` / `x>=3` 读 Φ 与自身 pred，单调性推出新约束。
4. narrow 产生的 range refined 保留 term，`toAbsWithTerms` 编码成 `ge/le` Pred。
5. `nudo check`：`checkSource` 做蕴含门禁（调用前置 vs clamp 不算违例）。

## 置信度

| conf | 含义 |
|---|---|
| exact | 字面量 / 可精确求值 |
| path | 依赖路径约束 |
| widened | 丢失结构后的保守外延 |
| mock | 来自 harvest/mock 声明而非观测求值 |
| partial / opaque | 未知或不可投影 |

外延投影丢 term/pred 时不得假装 exact。

## 宿主同源与内建类型名单（dts 宿主同源决策 D2/D3）

- **宿主同源（D2）**：模块说明符解析（core `moduleSpecifier` 表 / `nodeNextSpecRewrites`、service
  `moduleResolveCandidates`，CJS 与 ESM 分表）、求值失败诊断折叠、agent 机器面信封与渲染、
  LSP 符号 / 导航面（读保留 TS 节点的 `keepTs` AST）各留**一份实现**；CLI / LSP / vite / agent
  只调用共享实现。门禁：`pnpm run host:parity`（同一夹具在 CLI / LSP / vite / agent 四个 dist
  宿主上结论一致，六条 case：侧车 / 求值失败 / test 信封 / what-if / 签名帮助 / 补充诊断通道）
  与 `face:matrix` 一变量对照。
- **内建类型名单数据驱动（D3）**：`scripts/gen-lib-global-types.mjs` 从已安装 `typescript` 的
  `lib/lib.*.d.ts` 生成 `packages/core/src/algebra/contract/lib-global-types.generated.ts`
  （对象类型名 / 可迭代类型名 / 值名表），并生成 `packages/env/src/dom-surfaces.generated.ts`
  （DOM 宿主名字集）；`--check` 挂 `lint:hygiene`。注解折叠 default 臂先查生成表；service 的
  `TS_TYPE_TOKENS` / `isRuntimeGlobalCtorName` 读同一来源；手写模型只保留结构可表达且常用的类型。
- **守卫降级单一路径（D4）**：短路路径（三元 / `&&` / `||`）与 `if` / `switch` 的守卫收窄同走
  `typeNarrowCallOf` 与单一谓词事实层（`stmt/predicates-*`），不各自拼窄化调用。
- **Abs brand 声明面身份（harvest）**：收割产物的 brand 形状可带 `qid`（包 + 命名空间链 + 声明名）
  与结构化 `args`；`absKey` 对带 `qid` 的 brand 只按 `b:<qid><args>` 取键、不展开成员面（没有
  `qid` 的用户类 / 内建 brand 仍走结构键）。身份只挂在物化态，递归守卫出口的 open 态不带；
  α 实例化的别名副本不带身份。任何派生/改写后的 brand 不再携带 `qid`（退回结构键）。健全性靠
  就地写屏障：副本生成点登记身份子树（`tagIdentitySubtreePair`），容器就地写统一入口摘掉
  相关身份（`noteInPlaceWrite`），env 离开收割器时全量登记（内存收割 + 磁盘读回）；
  从未被复制的单例无需登记。磁盘序列化透传 `qid`/`args` 与全部槽位 flag
  （`HARVEST_DISK_ABI = nudo-harvest-disk-v17`，有界 DAG 节点表格式：每个不同 Abs 只存一次、
  引用按 id；`MAX_HARVEST_DISK_DAG_NODES = 2^22` 不同节点 / `MAX_HARVEST_DISK_DAG_BYTES = 64 MiB`
  输出预算，流式写临时文件成功才原子落盘；超限整包不落盘、冷收割）。

## 模块边界

- **algebra 无 fs/path**：模块解析、harvest、scan 在 service/cli/scripts。
- **scripts 不进 `packages/*/src`**。
- **core 不依赖 parser 包**（`parseSource` 用 `@babel/parser` + `stripTypes`）。
- **求值引擎位置**：exec 在 `packages/core/src/algebra/exec/**`（引擎消费者），
  内核 Abs 代数在其上层平级模块；`exec/` 对内核/状态的正向边保留。
- **state 子域（内核安全的运行态）**：`packages/core/src/algebra/state/**`
  收敛 exec 运行期共享态——`class-registry` / `brand-tables` / `match-iter` /
  `hooks` / `phi` / `invariant-spec` / `invariant-apply` / `exit-stacks` /
  `host-bridge` / `lit-abs` / `runtime-state` / `capabilities`（宿主能力清单与
  快照，叶子模块）。旧 `exec/{class-registry,match-iter,hooks,capabilities}.ts`
  与 `exec/runtime/{state,phi,exit-stacks,host-bridge,
  invariant-apply,brand-tables}.ts` 仅保留纯 re-export shim（既有 import
  路径与公共导出不变）；内部消费方一律直连 `state/`。`noteEvalFallback` 与
  回落计数/collector 收敛在 `exec/fallback-stats.ts`（`body-fn` 不经 `run`）。
- **generalize 子域**：`packages/core/src/algebra/generalize/**` 承载原
  `algebra/generalize.ts`（约 4600 行热点）按职责拆分的模块（run-memo /
  isolation / annotation-domain / entry-domain / param-domains / receiver /
  class-members / class-entry / extract / memo / uncached / observe 等）；
  `algebra/generalize.ts` 仅保留薄 facade（导出名、类型性、既有导入路径与
  `resetGeneralizeMemo` 组合语义不变），子模块只向下依赖、不得反向 import
  facade。顶层 `algebra/` 仍冻结在 42 个 `.ts`（本子域加入
  `scripts/check-core-subdomains.mjs` 的 `SUBDOMAINS`；2026-12-31 `constraint.ts`
  拆入 `contract/constraint-*.ts` 后再降 1）。
- **builtins object 子域**：`packages/core/src/algebra/builtins/object.ts` 保留
  公开导入面（facade）；`Object.*` / 对象描述符实现拆在
  `builtins/object/**`（descriptor / enum-entries / methods / keys-view /
  integrity / create-proto / descriptor-ops / group-by / eval-helpers），
  `methods.ts` 只保留分派与共享臂，arm 模块只向下依赖、不反向 import facade。
- **check 子域**：`packages/core/src/algebra/check/**` 承载 check 门禁实现
  （`check.ts` 与按职责拆出的 `check-report` / `check-signatures` /
  `check-assign` / `check-return` / `check-case-scan` / `check-may-throw` /
  `check-memo` / `check-contract-drift` / `shape-kinds` / `check-types`）；
  热点拆分进度不改变架构事实：入口表单源、Abs 单轨与索引只读边界不变。
- **runtime bridge（非 exec → exec 的唯一运行期通道）**：
  `packages/core/src/algebra/state/runtime-bridge.ts` 定义 typed `RuntimeBridge` +
  `setRuntimeBridge` / `getRuntimeBridge`，纯内核类型、零 `exec/**` 依赖；
  `exec/runtime-bridge-register.ts` 在 evaluator 入口（`exec/index`、`run`、`rt`、
  `class`、`runtime`）同步注册实现。builtins / arithmetic / surface / template /
  methods / contract ts-type-shape 通过 bridge 访问迭代、容器、Proxy、正则等
  引擎操作，不得直接 import `exec/**`。剩余非 `exec` → `exec` 引用只允许出现在
  有意的高层分析消费者（`check/**`、`generalize/**`、`scan/**`、`format/inlay.ts`、
  `bridge-instance.ts`、`index.ts`）。
- **强制边界（`scripts/check-core-deps.mjs`，接入 `pnpm run lint:hygiene`）**：
  1. `state/**` 不得 import `exec/**`（throw / may-throw 直接用
     `algebra/diagnostics/nudo-throw.ts`、`algebra/diagnostics/may-throw.ts`）；
  2. 非 `exec/**` 模块不得 import 上述已迁移的 `exec` shim 路径；
  3. algebra 相对 import 图（含 type-only）必须无环：零 SCC、零 self-import。
  `scripts/check-service-emit-deps.mjs`（同挂 `lint:hygiene`）对
  `packages/service/src/emit/**` 的相对 import 图（含 type-only）执行同一
  零 SCC / 零 self-import 门禁。
  throw 原语定居内核叶子 `algebra/diagnostics/nudo-throw.ts`（NudoThrow 载荷）
  与 `algebra/diagnostics/may-throw.ts`（may-throw 效果收集 / errorTypeAbs /
  L2 过滤器；依赖仅 `abs.ts`、`collector-scope.ts` 与 `state/class-registry.ts`）；
  arithmetic / surface / methods / builtins/* 直接消费这两个 diagnostics 叶子。
  `exec/nudo-throw.ts`、`exec/may-throw.ts` 仅作 re-export 面保留（runtime/*、
  check*、internal.ts 既有路径不断；transpile 协议注入的 `$`op 经 `rt.ts`
  绑定表解析，与二者无关）。高层分析面（check / generalize/** / scan /
  format/inlay / bridge-instance / index）的 exec 消费是保留的有意边；
  runtime-dependent builtins 一律经 `state/runtime-bridge.ts`，不得直接 import
  `exec/**`；求值器内部 `rt.ts` 的 `import * as runtime` 绑定表保留。

## 绑定索引层（ADR 0001 · 不是第二 IR）

> 决策与迁移计划见 `adr-0001-semantic-index-and-evidence.md`。本节只钉**架构边界**。

- `algebra/scan/semantic-index.ts` 一次 binding 产出**纯数据索引**：`SymbolId`
  （`scopeUid + declarationStart`）是跨面引用的唯一身份；`refs` /
  `exportSlots` / `entries` / `members` / `spans` / `calls` 一律只读。
  索引是**绑定元数据，不是值 IR**：不参与求值、不进 Abs shape、不改
  `leqAbs` / `formatShape` / 缓存 ABI。Abs 仍是唯一类型表示。
- `algebra/diagnostics/evidence.ts` 是**分析期证据标签**（`declared` /
  `observed` / `degraded`），同样不是 Abs 槽位；`unknown` 只由 `degraded`
  产生，没有「降级成 `any`」的构造子。
- 跨包唯一出口是 `@nudojs/core/internal`；`.`（产品面）不得泄漏索引符号。
  投影仍单向有损，「Nothing reads a projection back」不变。
- 索引缓存以 `File` 为键（`WeakMap<File, SemanticIndex>`），与 `parseSource`
  的 AST 同生命周期，不引入第二套 AST 缓存。
- `algebra/scan` 不得 import `exec/transpile`（沿用上文「模块边界」纪律）；
  解构模式收集与该处同形实现，不制造反向依赖。
- **入口面单源（阶段 1 后续切片 + Phase 4 收口）**：`check` 与 service 共用
  `SemanticIndex.entryInfos`——索引携带节点 / 语句 / 13 种入口形态与结构化
  `exported` 字段，是「什么算入口」的唯一裁定处；旧 `listTopFunctions` /
  `listClassEntryNames` / `SUPPLEMENTARY_ENTRY_FORMS` 以及迁移期影子双读 /
  fallback 开关（`entry-face-shadow.ts`、`semanticIndexShadowActive`、
  `setSemanticIndexEntryFace`、`idx0`/`idx1` 缓存段）均已删除。service 的
  `collectTopLevelFunctions`（`packages/service/src/entry-face.ts`）只是入口表
  的只读投影：不投影类名入口 / 无节点别名槽；
  `packages/service/src/__tests__/entry-census-parity.test.ts` 常驻对拍 service
  名字序列与入口表。`packages/service/src/emit/callable-projection.ts`
  （body-read-types / contract-draft 共享）同样经 `collectTopLevelFunctions` /
  `entryInfosOf` 读索引，旧 `walk-top-callables.ts` 已删。
- **绑定表 / 导出槽 / 类构造器与单 CJS 函数导出已收口到索引**：
  service `collectBindings`（`analyzer-ast.ts`）投影 `SemanticIndex.topLevelBindingDecls`（经
  `entry-face.ts` 的 `topLevelBindingDeclsOf`，不再遍历 `Program.body`）；core
  `algebra/contract/export-slot.ts` 的 `resolveExportSlotCall` 只查索引的
  `exportSpecifiers` / `exportSlotInfos` / `cjsObjectExportMembers` /
  `cjsSlotAliases`，不再枚举 AST 导出形态。类构造器与单顶层
  `module.exports = <function>` 事实也在索引（`classConstructorNodes` /
  `singleCjsFunctionExport`），`entry-face.ts` 的 `classConstructorNodeOf` /
  `findSingleModuleExportsFunction` 只读索引，无残余非索引 AST 扫描；新入口形态
  只在索引一处登记。
- 索引 `entries` / `entryInfos` 只收**模块顶层**的可调用形态：函数体内嵌套声明、
  getter / setter 访问器都不得成为公共入口（否则名字解析不到 ⇒ 假
  `nudo:opaque-result` / `entry-may-throw`）。绑定表（`symbols` / `refs` /
  `spans` / `calls`）仍遍历整棵 AST，不受此门控影响。
- **契约解析会话**：`algebra/contract/session.ts` 的 `ContractSession` 以
  AsyncLocalStorage 提供分析作用域缓存：full key（source hash / fnName /
  fromFile / loadModule identity / autoBind identity / projectDir + 注册的
  sidecar/deps 指纹）缓存 `effectiveContract` 与诊断回放，faces 亦按会话隔离；
  standalone `effectiveContract` 无会话时保持未缓存语义。`checkSource` 新开
  会话；service 经 `packages/service/src/contract-session.ts` 适配
  （`withServiceContractSession` / `resolveServiceContract*` /
  `registerServiceContractFingerprints`），分析入口、case emitter、契约推导 /
  draft / surface 及指纹注册均走该会话。service 侧契约 memo 已由 core
  `ContractSession` 统一承载。
- **证据层与发布门（D2 / D3 现状）**：`algebra/diagnostics/evidence.ts` 的
  `Evidence<T>` 仍经 `@nudojs/core/internal` 暴露，生产消费入口是
  `algebra/contract/entry-evidence.ts`（`resolveEntryAbs` /
  `resolveEntryEvidence` → service dts / guard 语义面），不存入 Abs 槽位。
  `evidence-shadow.ts`、`publishBlockedBy` 与 `publishGateShadow` API 均已删除；
  发布门唯一判据在 `packages/nudojs/src/commands/export/diagnostics.ts`，降级族
  由 `algebra/diagnostics/degradation.ts` 单点定义：`CONTRACT_EVIDENCE_CODES`
  （load / param-mismatch / conflict / syntax / cycle）恒阻断；
  `SURFACE_DEGRADED_CODES`（契约证据 + generic）全部上屏（fail-closed surface，
  不按码白名单丢弃）。阻断 = 契约证据 ∨（申报过契约 ∧ 一般降级归因到申报入口或
  无 `fn` 的模块级降级）；未申报入口的降级只上屏。诊断码按 §10 决议 2 复用现有码。

## Collector 作用域（ALS）

- **动机**：collector / 诊断通道曾是模块级单变量 + set→finally→restore 配对；
  同步路径单线程下正确，但宿主 async 入口存在 await 窗口——LSP
  `validateText`、`analyzeFileAsync` 的 path-env preload、`emitContract` 的
  `await analyzeFileAsync`。两轮「await 窗口偷诊断」事故根因相同：交错分析
  共享同一缓冲 / collector（since 锚只缓解全量 take 变体）。
- **机制**（单一定义：`algebra/collector-scope.ts` + `algebra/diag-channel.ts`，
  把 may-throw.ts / member-diag.ts 的 ALS 先例抽成共享原语，
  经 `@nudojs/core/internal` 导出）：
  - `createScopedSlot`：模块级 fallback + ALS store；无作用域时读写
    fallback（行为与收敛前逐位一致），公共 setter/getter 签名不变；既有
    save/restore 在作用域内写最内层 store，配对语义继续正确。
  - `createScopedDiagChannel`：作用域内空缓冲、seq 归零（锚与缓冲是消费方
    私有），观察者继承。
  - `runWithCollectorScope`：幂等（ALS 标记）；最外层调用为全部注册参与者
    开 store，嵌套 / 同异步链调用直接执行 body；async 续体沿 ALS 继承，
    交错分析各开各的。plain 槽开作用域时继承当前值（嵌套语义 = 今日模块
    全局）。
- **入口包裹**（粒度 = 一次完整分析的 collector 生命周期）：core
  `checkSource` / `runTranspiled` / `callTranspiledExportFull`；service
  `tryRunEval` / `tryEvalCallFull` / `tryEvalCall` / `analyzeFile` /
  `analyzeFileAsync`（先于 preload await）/ `emitContract`；lsp
  `validateText`。new Function 求值路径（transpile 注入的 runtime 在同步
  调用链上）继承 ALS 上下文，跨帧读 collector 正确。

| 状态 | 状态点 | 理由 |
|---|---|---|
| 已收敛 | refine / contract 诊断通道（`nudo:contract-*`）；侧车加载失败去重表；evalCall / evalAssign collector；bindingSink；absTruncation collector；memberDiag collector；evalFallback collector；implicationOracle；derivation 会话（collector / 节点表 / id 序号）；envHarvestConflict collector（service）；yieldStack / genPathSensitive / genJoinOverride 生成器收集槽（runtime/control.ts） | 跨 await 存活的分析态，必须随作用域隔离；生成器三槽虽在单次生成器求值（同步）内 push/pop 与 save/restore 配对完成，但跨 await 窗口的交错分析仍需各开各的 store——已 `createScopedSlot` + `registerCollectorScopeParticipant` |
| 保留 | 调用 / fork 预算计数器与 `@nudo:budget` 上限；phi 栈 / armOverlays / forkTouchedStack；`_fb*` 回落计数器；ID 序号（symbolIdSeq / fnCallIdSeq / moduleMapIdSeq / nextLoadModuleId / leakCounter / classEpoch / truncDepsSeq）；缓存 / memo（check-memo、hash-source、pureMemo / pureCallMemo、objectProtoSingleton）；may-throw.ts；member-diag 的 evalMissingSlot；service analysis-session `defaultSession` / session-cache-limits；同步 save/restore 配对旗标 `awaitUnsettledHit`（runtime/async.ts，`$async` 入口 save/reset、finally 恢复）与 `loopSignalFromAbstractArm`（runtime/state.ts，`withAbstractForkArm` finally 恢复） | 预算与各栈是严格同步调用栈生命周期，await 窗口必为空 / 已恢复；`_fb*` 是进程级 health 指标、刻意累计；ID 序号跨分析唯一性是语义；缓存 / memo 按内容键、无害共享；may-throw.ts 与 evalMissingSlot 已有各自 ALS 会话（`runWithMayThrowSession` / `runWithEvalMissingSlot`）；`defaultSession` 是进程级配置、非分析态（setter 仅测试使用），session-cache-limits 是 env 纯函数读取 |

> 历史残留行已清空：parser `directiveDiags` side-channel 缓冲已删除退役
> （2026-10，@nudojs/parser major）——诊断通道唯一形态为显式
> `extractDirectives(ast, { diags })` / `runWithDirectiveDiags(fn)`，仓库内
> 消费方（nudojs check D1 等）已全部迁移。parser 的字面量助手已并轨
> `@nudojs/core/internal` 的 `absLit` 单源（parser 本就依赖
> `@nudojs/core`，见上方分层图，旧「不得引入 parser→core 依赖」表述作废）。

## 执行模型与信任边界

> **本节是信任边界的唯一事实源。** 用户侧警告见 README「Security」与 website
> `concepts/semantics.md`「Trust boundary」；求值引擎机械细节见
> [`evaluation.md`](./evaluation.md)。

生产分析是 **分析即执行**：evaluator 把目标源码转译成 `$add` / `$fork` 等代数调用后，
用 **`new Function` 编译并运行**（`runTranspiled` / `callTranspiledExportFull`）。
被分析代码以抽象值（Abs）在分析器进程内**真实求值**——顶层副作用、
`import` / `require`、以及侧车 `*.nudo.js` 与 `@nudo:mock` / `@nudo:mock-module`
提供的普通 JS 都在分析期执行。

**信任边界**：`nudo check` / `nudo test`（以及 LSP / vite 插件的分析路径）
等价于「在本机执行目标代码」。

- **默认流程不要**对 untrusted 代码运行 nudo（陌生 npm 包、用户提交、未经审查的 PR）。
- `nudo check --isolated` 提供 opt-in 子进程隔离（Node 权限模型：只读文件系统、禁写盘/网络/子进程/addons/WASI/inspector/FFI；构建后的 CLI 同时禁 worker；仅传白名单环境、磁盘缓存关闭；`--fix`/`--write`/`--only`/`--dry-run`/`--gitlab`/`--watch` 拒绝组合）。它仍会执行目标代码与侧车 JS，宿主文件只读仍可读（不是隐藏秘密的监牢），也不替代容器/一次性 runner 的进程外隔离；在无密钥的一次性 runner 上作为额外防线使用。
- CI 上只分析**可信仓库**；不可信 PR 需要反馈时用无密钥一次性 runner + `--isolated`，或只做不执行代码的审查。
- 侧车契约与 mock 也是普通 JS，同属信任边界之内——它们不是声明式数据。

`--capabilities` 不是沙箱；无 `--isolated` 时 Nudo **没有**隔离求值进程。预算（`MAX_CALL_DEPTH` / `MAX_TOTAL_CALLS` / forks 截断）只防失控分析，**不构成安全边界**。

## 不变量（跨产品）

- 检查的是 Abs 上的 **Pred 蕴含**，不是 TS 式类型匹配。
- 投影单向：分析从不读回 dts/schema/guard。
- 入口无约束参数产品展示为 **`any`**；**`unknown` = 推导失败**（见 cli-semantics §2）。
- L2 入口 may-throw 是运行时效果门禁，不是 body AST 必填 slot（C0）。

## 历史

历史上的 kernel 独立包、`NUDO_KERNEL` 开关、TypeValue 求值 IR 均已删除。
迁移见 git：`feat/typevalue-algebra` → `feat/mimo`。

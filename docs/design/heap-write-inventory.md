# Heap 写点与侧表清单（Phase 0/1 审计）

> 状态：**审计清单（2026-12-17；2026-12-18 残余侧表复核与分类）**；配套报告型扫描器
> `node scripts/check-heap-write-points.mjs`（始终 exit 0，不是 CI 门禁）。
> 事务模型与实施状态见 [`store-passing-evaluation.md`](./store-passing-evaluation.md)；
> 仍有效限制见 [`limitations.md`](./limitations.md) 的 Fork 行。

本文是 **Phase 0 写点清单的可机审补充**：列出当前事务写屏障入口、已注册侧表
codec、出生标记调用点，以及收尾审计后的残余侧表/报告型候选。**扫描器输出是报告，
不是“全部已隔离”的证明**；未注册/Opaque 侧表与未分类的直接写分支仍需人工复核。
2026-12-18 残余复核已逐项分类（见 §4.1/§6.1），并修正了三处可复现的 fork 侧表
隔离缺口（见 §4.2）。

## 1. 扫描器用法与口径

```sh
node scripts/check-heap-write-points.mjs            # 摘要 + 有写点的文件
node scripts/check-heap-write-points.mjs --verbose  # 逐行 finding + 未注册侧表全表
node scripts/check-heap-write-points.mjs --json     # 结构化报告
```

扫描范围：`packages/core/src/algebra` 下非测试 `.ts`（排除 `__tests__` /
`*.test.ts`）。报告：

- `root-field`：`.` + `shape` / `term` / `pred` / `conf` / `facets` 直接赋值；
- `set-slot`：`setSlot(...)` 调用；
- `slot-mutation`：`.slots[...] =`、`.slots =`、`.elements[...] =`、
  `.elements =`、`delete … .slots / .elements`；
- `side-table-write`：模块级 `WeakMap` / `WeakSet` 上的 `.set` / `.add` / `.delete`；
- `nearbyBarrier`：同一行或前 12 行内出现 `noteHeapWrite` / `writeInPlace` /
  `clearStaleTermPred` / `markArrayView`。这是**行级启发式**，必须人工复核
  （可能落在不可变构造器、codec `restore`、事务/身份簿记或缓存上，也可能因距离
  超过窗口而漏判）；
- 已注册 codec：`registerHeapSideCodec({ name, … })`。

2026-12-18 残余复核时扫描摘要（随代码演进，以现场运行为准）：
355 个非测试文件；184 个直接变异候选（root-field 103 / set-slot 57 /
slot-mutation 24；78 个 nearby-barrier、95 个 no-nearby-barrier，另有 11 个
事务内部候选不计入 nearby 统计）；253 个侧表写（含本轮新增/迁移 codec 的写点）；
63 个带模块级 Weak 表的模块，其中 15 个模块带 Weak 表 codec（另有
`builtins/invariants.ts` 的 symbol 属性侧表），其余模块级 WeakMap/WeakSet/可变
Map/Set 逐项分类在 `scripts/heap-side-table-classifications.json`（
`heap-side-table-audit.test.ts` 强制新增未分类表失败）；源内
`registerHeapSideCodec` 共 **32 项 / 19 个 owner 模块**（含 2026-12-25 新增的
`fn-type-predicate` 及 `symbol-meta`/`domain-shared`/`fn-parent-name`/
`known-empty-instance-ctor`/`fn-proto`/`fn-proto-obj`/`builtin-ctor-identity`/
`proto-brand-spec`/`gen-proto`/`array-subclass-bridged` 等）。

## 2. 写屏障 API 与不变式

| 文件 | 导出 | 作用 |
|---|---|---|
| `state/heap-barrier.ts` | `noteHeapWrite(target)` / `setHeapWriteHandler` / `isHeapArmActive` | 无运行时依赖叶子门面；非 arm 期间单次 null 检查、零分配。handler 仅在活跃 fork arm 期间由事务安装。 |
| `state/heap-birth.ts` | `noteHeapBorn(obj)` / `currentHeapAllocationSeq` / `heapAllocationSeqOf` | 单调分配序号；仅在 `beginHeapFork` tracking depth > 0 时登记。arm 内 `birth > frame.startSeq` 的目标是 arm-private。 |
| `state/heap-side-tables.ts` | `registerHeapSideCodec` / `captureHeapSide` / `restoreHeapSide` / `applyMergedHeapSide` / `HEAP_SIDE_ABSENT` | 侧表快照/恢复/合并注册表；`fromMergedAlways` 由 `joinAbs` 结果决定，`merge`/`equal` 覆盖默认相等合并。 |
| `exec/runtime/heap-transaction.ts` | `beginHeapFork` / `pushHeapArm` / `popHeapArm` / `endHeapFork` / `heapArmHasSharedWrites` / `cloneImmediateShape` / `resetHeapTransactionForTest` | fork/switch 臂事务：baseline 快照、brand 内层递归跟踪、臂尾回滚、按 `joinAbs` 合并、原地写回。 |

**顺序不变式**：`noteHeapWrite(target)` 必须在实际变异**之前**调用（首次共享写
捕获 baseline）。`clearStaleTermPred` / `writeInPlace` 本身已把 `noteHeapWrite`
放在 `term/pred` 清理之前；新增直接写点必须自己保证顺序。`noteInPlaceWrite`
只做共享身份失效（`abs.ts` 的 identity/brand 簿记），**不是**堆事务写屏障。
侧表的同时变更也必须先触发屏障再改表（例：`ensureArraySubclassMethods` 现在
先 `noteHeapWrite(proto)` 再写 `arraySubclassBridged` 标记与原型槽）。

## 3. 已接线写入口（`noteHeapWrite` / 等价屏障调用点）

| 模块 | 已接线的写入面 |
|---|---|
| `state/runtime-state.ts` | `writeInPlace`、`clearStaleTermPred`（统一兜底） |
| `abs.ts` / `abs-fn.ts` | `markArrayView`、`attachFnImpl` |
| `objects.ts` | `setInstanceProto`、对象原型写（`protoTable`）、`markNullProtoObj`（另 `objOf` 等创建器调用 `noteHeapBorn`） |
| `accessors.ts` | `$objAccessor` 注册/改写对象字面量访问器 |
| `builtins/invariants.ts` | `markExtState`、`setPropFlags`（invariants 侧表） |
| `class-mark.ts` / `state/class-registry.ts` | `markClassValue`、`attachClassSpec`、`markArraySubclassBridged`（由 `construct.ts` 在标记前触发） |
| `key/instance-id.ts` | `markExternalObject`、`markFreshInstance` |
| `exec/runtime/containers/member.ts` | `$set` 各 shape 分支（obj/brand/tuple/arr/fn）、`setArrayExpando`、`$delete` 类、host fn facade、`$setKey` 路由 |
| `exec/runtime/containers/obj.ts` | `$syncLive` 原地写回（另有 `$copy`/`$objRest` 的 `noteHeapBorn`） |
| `exec/runtime/containers/arr-index.ts` | `$idxSetInner` 下标写/数组降级 |
| `exec/runtime/containers/arr-methods.ts` | `mutateArrayLike` |
| `exec/runtime/members.ts` | `setReplacedProto`、`delInner`（对象/fn/tuple/arr 删除） |
| `exec/runtime/sum-parts.ts` | 和成员就地写 |
| `exec/class/construct.ts` / `super.ts` / `this-member.ts` | 构造器自有属性/原型桥/URL 槽（含 `ensureArraySubclassMethods` 桥）、`super` 写、`this` 键写 |
| `exec/super-access.ts` | `markSuperCalled` / `carrySuperCalledMarks` / `notePendingSuper` / `clearPendingSuper`（构造期 super 状态侧表；本轮补齐） |
| `exec/regexp-runtime.ts` | 编译态/内层就地更新（`re` 与 `inner`） |
| `builtins/object/descriptor.ts` | `putProtoSlotsInPlace` / prototype 分支、`assignIntoBrandInner`、`mergeAssignObject`、`assignFnFromEntries`、`assignArrayTarget`、open 源写入 |
| `builtins/object/integrity.ts` | `Object.freeze` / `Object.seal` 目标写 |
| `builtins/error/web.ts` / `builtins/error/dispatch.ts` | URL 组件/`URLSearchParams` 条目、ArrayBuffer resize `byteLength` |
| `exec/runtime/async.ts` / `exec/runtime/url-live.ts` | Promise/生成器结算与 live 触发合并、URL `searchParams` → 父 URL 回写 |
| `state/match-iter.ts` | match/template/user-iter/generator drain/deferred/replay/trigger/proxy 表写入 |
| `exec/runtime/control.ts` | `$fork` / `$switch` 生命周期、`copyEscapedForkArm` 逃逸值复制 |

Map/Set 不走 `noteHeapWrite`：它们在 `collections.ts` 使用独立 per-arm overlay
（`beginCollectionFork` / `pushCollectionArm` / `popCollectionArm` /
`endCollectionFork`），由 `$fork` / `$switch` 与 heap transaction 同步驱动。

## 4. 已注册侧表 codec（32 项 / 19 个 owner 模块）

| 模块 | codec | 备注 |
|---|---|---|
| `abs-fn.ts` | `fn-impl`、`fn-type-predicate` | `fn-impl` 自定义 `merge`（一致取之，否则 baseline；merged 非 fn 则缺席）；`fn-type-predicate` 单调身份元数据随快照视图迁移（symbol/Rare-impl 双载体） |
| `accessors.ts` | `accessors` | `fromMergedAlways` |
| `builtins/ctor.ts` | `builtin-ctor-identity`、`proto-brand-spec` | 单调身份元数据（原型 brand→绑定规格）随快照视图迁移 |
| `builtins/invariants.ts` | `invariants` | 自定义 `merge`（ext 取最严，flags 一致或保守回落；symbol 属性侧表） |
| `class-mark.ts` | `class-mark` | 默认相等合并 |
| `exec/runtime/containers/member.ts` | `gen-proto`、`array-expando` | `gen-proto` 单调身份映射；`array-expando` 深拷贝 Map |
| `exec/runtime/members.ts` | `replaced-proto` | 默认相等合并 |
| `exec/runtime/url-live.ts` | `url-parent` | 默认相等合并（`URLSearchParams` → 父 `URL` 引用） |
| `exec/super-access.ts` | `super-called-marks`、`pending-super-marks` | `noteHeapWrite` + Set 快照/恢复；分歧臂回落 baseline（fail-closed），构造期 path-sensitive 限制见 §6.2 |
| `key/instance-id.ts` | `fresh-instance-id`、`external-source` | 默认相等合并；external 同时标记 shape |
| `key/symbol-id.ts` | `symbol-meta` | symbol id/description/abstract-key 元数据随快照视图迁移 |
| `len-sharing.ts` | `domain-shared` | 域共享标记单调身份元数据 |
| `objects.ts` | `null-proto`、`proto-table`、`instance-proto-table`、`user-fn-slot-owners` | 默认相等合并 |
| `state/class-registry.ts` | `class-spec`、`array-subclass-bridged`、`fn-parent-name`、`known-empty-instance-ctor`、`fn-proto`、`fn-proto-obj` | `array-subclass-bridged` 随原型槽回滚（见 §4.2）；fn 身份/原型驻留单调迁移 |
| `state/gen-suspend-side.ts` | `gen-suspend-tables` | 生成器挂起帧：clone timeline、join/禁用不安全重放；iter-managed 帧保留迭代事务结果 |
| `state/iter-meta.ts` | `iter-meta` | `exactLen`/`rest`/`abstractSeqElem` 元数据 + copy 迁移；分歧 fail-closed |
| `state/iter-transaction.ts` | `iter-fork-state` | iterator fork 记录映射 |
| `state/match-iter.ts` | `match-iter` | 打包 match/template/user-iter/generator drain/deferred/replay/trigger/proxy 表；deferred 克隆+保守合并；分歧闭包/用户 iterable opaque guard |
| `state/promise-side.ts` | `promise-pending-waiters` | pending 态 + waiter 列表；分歧并集回调身份，不丢 waiter/不误判 settled |

不注册 codec 的侧表分类（逐项见 §4.1）：

- **独立 collection overlay**：`collections.ts` 的 `mapTables` / `setTables`
  （已有 arm overlay，不属于 heap codec）。
- **事务/身份簿记（不走值快照）**：`abs.ts` 的 identity/brand 登记表；写入时经
  `noteInPlaceWrite` 摘除 `qid`/`args` 并推进共享写代数。`diagnostics/module-init.ts`
  的 injected 标记与 `heap-birth.ts` 的 birth/shared 表是事务自身的簿记面。
- **共享/不可变语义元数据**：`builtins/ctor.ts` 的构造器/brand 驻留表、
  `key/symbol-id.ts` + `builtins/symbol.ts` 的 symbol 元数据/全局 Symbol.for 驻留、
  `len-sharing.ts` 的域共享标记、`exec/class/facets.ts` 的 bind 构造 facet（本轮
  补 impl-key 副本持久化）、`state/class-registry.ts` 的 fnParent/proto/known-empty
  表、`exec/runtime/containers/member.ts` 的 `genProtoByFn`/`classMethodValues`
  懒身份缓存、`exec/runtime/gen-return-at.ts` 的挂起恢复闭包。
- **纯缓存/会话/解析表**：`call-budget`、`check-signatures`、`directive-scan`、
  `generalize/*`、`key/*` fingerprint/identity 表、`pred` oracle memo、
  `scan/*`、`contract/ts-type-shape`、`exec/body-fn` 编译缓存、`exec/calls` 判定
  缓存、`host-surface` 名字集缓存、`tuple-view` len-term memo、`objects` 的
  `fnImplIds`/`fromWriteReadCache`、`exit-stacks` 结构键 memo 等。它们的值是
  AST/源码/指纹/展示派生量，可丢弃或按内容重建；**若未来缓存被当作值语义侧表
  使用，必须重新分类并注册 codec**。
- **OPAQUE 闭包 / 共享缓存边界（残余）**：直接 user iterator `.next()` / 任意
  host closure 状态仍是 host-closure 边界（spread/for-of/`yield*` 路径已
  fail-closed）；进程全局 Promise 微任务队列不随 heap 事务回滚。
- **host/run 边界**：`host-bridge` 稳定函数门面/戳、`exec/live-imports` 的
  run→import 表、`exec/run` 的导出表元数据、`contract/*` 会话/诊断、
  `derivation.byAbs` 分析侧信道；生命周期跟宿主会话/导出对象，不是 Abs 值堆状态。

### 4.1 残余未注册侧表逐项分类（2026-12-18）

分类口径：`codec-needed`（fork 可观察可变态）、`shared/immutable`（共享/不可变
身份或声明元数据）、`cache-only`（可丢弃/重建缓存）、`host/process boundary`
（宿主/运行/分析会话边界）、`transaction-internal`（事务/事务簿记或独立 overlay）。
下表覆盖扫描器报告的全部 **48 个无 codec 模块**，以及带 codec 模块中的未注册次级表。

| 模块 | 残余侧表 | 分类 | 依据 / 验证 |
|---|---|---|---|
| `abs.ts` | `identityOwner`/`identityOwnerMore`/`brandOuter`/`brandOuterMore`/`identityTagged`/`sharedIdentityBrands` | shared/immutable | 身份登记图；写后经 `noteInPlaceWrite` 摘 `qid`/`args`，`sharedWriteEpoch` 失效会话缓存；`abs-key-unified.test.ts`（身份子树/共享写代数）。 |
| `builtins/ctor.ts` | `builtinCtorByAbs`/`protoBrandByIdentity`/`protoBrandSpecs` | shared/immutable | 内建构造器/brand 驻留写一次；`makeProtoBrand` 标记 `markHeapShared`；`fork-lazy-cache-identity.test.ts` 覆盖类原型 brand 懒建与写隔离。 |
| `builtins/symbol.ts` | `abstractKeySymbols` | shared/immutable | 抽象键 `Symbol.for` 全局驻留与原生注册表语义一致；结果 symbol prim 不可变；`markSymbolAbstractKey` 只作用于刚创建 symbol。 |
| `call-budget.ts` | `pureUserFnCache` | cache-only | 宿主/转译函数纯度判定 memo；可重算，不含值状态。 |
| `check/check-signatures.ts` | `sigFormatCache` | cache-only | 签名展示/详情格式化 memo；check 分析期缓存。 |
| `collections.ts` | `mapTables`/`setTables` | transaction-internal | 独立 per-arm collection overlay（`beginCollectionFork`/push/pop）；由 `$fork` 同步驱动；`collections-fork.test.ts`/`map-fork.test.ts`。 |
| `contract/constraint-core.ts` | `intFlaggedBuilders` | shared/immutable | builder 创建时一次标记；归一化后 `int` 进数据字段。 |
| `contract/constraint-builders.ts` | `lazyDerefMemo` | cache-only | 约束 thunk 的确定性 deref memo（按 thunk 身份），可重算。 |
| `containers.ts` | `filterResultElements` | cache-only | 仅 `arr-index.ts` 读、生产侧无调用者（死元数据/精度 memo）；不构成值隔离缺口。 |
| `contract/contract-face.ts` | `facesByFn` | host/process boundary | 手工/独立契约面会话回退表（分析会话 WeakMap），非运行时 Abs 堆值。 |
| `contract/contract.ts` | `consumedContractDiags` | host/process boundary | 诊断排空/重放簿记（WeakSet 以诊断对象为键），分析会话通道。 |
| `contract/session.ts` | `autoBindIds` | cache-only | 谓词函数身份的稳定 memo-key id（进程内唯一，不参与求值值域）。 |
| `contract/ts-type-shape.ts` | `tablesByTree`/`nodeOwnerSource`/`sameFileEnvMemoByBase` | cache-only | TS 解析树/AST 类型表与注解环境 memo；AST 中心不可变。 |
| `derivation.ts` | `byAbs` | host/process boundary | 推导漂移分析侧信道（session collector 输出），非运行时值状态；fork 臂节点并入会话图是预期观察。 |
| `diagnostics/module-init.ts` | `injectedModuleValues` | transaction-internal | 注入模块图单调身份标记，供 `$forkBaseline` 判断隔离根；`injected-module-fork-isolation.test.ts`。 |
| `directive-scan.ts` | `fnScopeCache`/`objectOwnerCache` | cache-only | 源码 AST 扫描派生缓存（File 身份键）。 |
| `exec/body-fn.ts` | `compiledByImpl` | cache-only | body 编译 runner memo（按 impl 身份）；可重建。 |
| `exec/body-fn.ts` | `selfAbsByBody` | shared/immutable | 自名函数 Abs 身份缓存（按 body 对象）；首次创建在 arm 内时的共享标记风险见 §6.2（未复现 wrong-exact）。 |
| `exec/calls.ts` | `namedSummaryEligibilityCache` | cache-only | 转译函数自递归纯白名单资格缓存（按宿主函数）。 |
| `exec/class/construct.ts` | `hostCtorProtoFaceCache` | host/process boundary | 宿主构造器原型面读缓存（键为宿主 `Function`；只读采集，失败保留已采部分）。 |
| `exec/class/facets.ts` | `bindCtorFacets`/`bindCtorFacetsByImpl` | shared/immutable | bind 产物构造 facet；本轮补 impl 身份二级键使 `$copy`/fork 逃逸副本保留语义；`heap-residual-side-tables.test.ts`。 |
| `exec/live-imports.ts` | `tablesByRun` | host/process boundary | run 导出表 → import slot 表，会话缓存；`clearLiveImportRefreshers` 统一清理。 |
| `exec/run.ts` | `runBindings`/`unsupportedRecordsByExports` | host/process boundary | 导出表对象元数据（WeakMap 键为 run 结果），宿主/run 生命周期。 |
| `exec/runtime/containers/obj.ts` | `liveContainers`/`liveCopyRoots` | transaction-internal | live 迭代器桥簿记（BUG-161）：标记幂等、`$syncLive` 只在 join 写回；不存值域侧表。 |
| `exec/runtime/containers/tuple-view.ts` | `lenTermMemo` | cache-only | 接收者→`len#N` 项 memo；就地变异走 `invalidateLenTerm`；丢失只降精度。 |
| `exec/runtime/gen-return-at.ts` | `registry` | shared/immutable | 生成器 abrupt-return 闭包（创建/`mergeDeferredBody` 时登记）；`$copy` 未迁移见 §6.2，未复现 wrong-exact。 |
| `exec/runtime/heap-transaction.ts` | `injectedForkBaselines` | transaction-internal | heap transaction 自身的注入基线标记（脚本已标 ti）。 |
| `exec/runtime/host-surface.ts` | `surfaceSets` | host/process boundary | `hostSurface` facet 的只读 Set 派生缓存（宿主边界面）。 |
| `exec/transpile/expr/optional-chain.ts` | `chainTmpNames` | cache-only | 转译期可选链临时名 memo；`exec/transpile/**` 由转译分片负责。 |
| `exec/transpile/helper/directive-match.ts` | `replacingNodes` | cache-only | 转译期替换展开递归保护 WeakSet；仅编译期。 |
| `exec/transpile/helper/param-face.ts` | `fnFacetsCache` | cache-only | AST 形参面分析 memo；编译期。 |
| `exec/transpile/helper/scope-collect.ts` | 变量提升/自由写/捕获等 13 张缓存表（含 `forkFnDeclScope`/`directFnNodesCache`） | cache-only | AST 语句/节点身份分析缓存；编译期；由转译分片维护。 |
| `generalize/ast-cache.ts` | `strictRegionCache` | cache-only | 严格模式区间解析缓存（File/AST 身份）。 |
| `generalize/class-entry.ts` | `fnValueGraphCache` | cache-only | 类入口函数值图缓存（File AST 身份）。 |
| `generalize/class-members.ts` | `moduleLiteralConstsCache` | cache-only | 模块字面量 const 表缓存（File AST 身份）。 |
| `generalize/isolation.ts` | `moduleStateScanCache`/`mutableDepPlanCache` | cache-only | 模块状态扫描/可变依赖计划缓存（后者按模块表/epoch 缓存）。 |
| `generalize/receiver.ts` | `astReceiverMemo` | cache-only | generalize receiver 推导 memo（AST 身份）。 |
| `generalize/run-memo.ts` | `mockScopeDeclsCache` | cache-only | `@nudo:mock` 作用域声明缓存（AST 身份）。 |
| `key/fn-fp.ts` | `fileVariantIds`/`fnFpVariantOrder` | cache-only | 指纹变体 id + SourceRecord fact LRU（可失效重建）。 |
| `key/load-deps-fp.ts` | `depFpLoaderIds` | cache-only | loader 身份编号（memo-key 组件）。 |
| `key/memo-identity.ts` | `loadModuleIds`/`moduleMapIds` | cache-only | loader/模块表稳定 id（memo-key 组件）。 |
| `key/source-record.ts` | `states` | cache-only | SourceRecord fact/预算状态（源码驻留缓存，非 Abs 值）。 |
| `key/symbol-id.ts` | `symbolMeta` | shared/immutable | symbol 创建时的 id/description/abstractKey 元数据；symbol prim 不就地写。 |
| `len-sharing.ts` | `domainShared` | shared/immutable | 元素域分发标记；只关闭 len 项 memo（sound 保守），不是可变值状态。 |
| `pred.ts` | `oracleAnswerMemo` | cache-only | 蕴含 oracle 答案缓存（512 上限，按 phi/pred 串）。 |
| `scan/file-facts.ts` | `astFactMaps` | cache-only | AST 派生 fact 表（File 身份缓存，reset 清理）。 |
| `scan/semantic-index.ts` | `indexCache`/`entryIndexCache` | cache-only | 语义索引/入口导出索引缓存（File AST 身份）。 |
| `state/exit-stacks.ts` | `throwExitKeyCache` | cache-only | throw 载荷结构键 memo（`absKey` 派生；不存值状态）。 |
| `state/heap-birth.ts` | `birthSeqs`/`sharedObjs` | transaction-internal | 分配序号/共享标记，事务内部簿记（脚本已标 ti）。 |
| `state/host-bridge.ts` | `hostFnAbsCache`/`hostFnKindRegistry`/`hostFnSigRegistry` | host/process boundary | 宿主函数稳定门面（`markHeapShared`）与转译种类/签名戳；宿主身份边界。 |
| `abs-fn.ts`（次级） | `ctorProbeCache` | cache-only | 宿主函数 IsConstructor 探针缓存（函数内部槽不可变）。 |
| `abs-fn.ts`（次级） | `fnTypePredicates` | codec (`fn-type-predicate`) | 源码声明的回调类型谓词；2026-12-25 注册单调身份 codec，快照/回滚/合并保留声明元数据；`$copy` 未迁移见 §6.2，未复现 wrong-exact。 |
| `objects.ts`（次级） | `fnImplIds`/`fromWriteReadCache` | cache-only | impl 身份编号（sum 去重键）/纯 `joinAbs` 读投影 memo。 |
| `state/class-registry.ts`（次级） | `fnParentNames`/`knownEmptyInstanceCtors`/`fnProtos`/`fnProtoObjs` | shared/immutable | 匿名构造器伪父名/空体事实/函数 prototype 驻留与身份集；`fnProtos` 标记 `markHeapShared`，`fork-lazy-cache-identity.test.ts` 覆盖懒建原型；`$copy` 未迁移见 §6.2。 |
| `exec/runtime/containers/member.ts`（次级） | `genProtoByFn`/`classMethodValues` | shared/immutable | 生成器原型/类方法值懒身份缓存（`markHeapShared`/fresh-instance id）；`fork-lazy-cache-identity.test.ts` 覆盖两例（旧文档“仍共享缓存可能滞留臂变异”已不准确，已更正）。 |
| `state/gen-suspend-side.ts`（次级） | `frameOwners` | transaction-internal | 挂起帧→owner 的反向簿记，由 `gen-suspend-tables` codec restore/merge 维持，不独立合并。 |
| `state/promise-side.ts`（次级） | `shapeOwners` | transaction-internal | shape→promise owner 反向簿记，辅助 `noteHeapWrite`；值语义由 `promise-pending-waiters` codec 及 shape symbol 镜像承载。 |
| `key/instance-id.ts`（次级） | `externalShapes` | shared/immutable | 外部来源的 shape 身份镜像；随 `external-source` codec 的 `applyExternalMark` 迁移（不是独立表）。 |

### 4.2 本轮修复的可复现 fork 侧表问题

| 问题 | 证据（修复前） | 修复 | 回归 |
|---|---|---|---|
| `arraySubclassBridged` 标记不随臂回滚 | `class A extends Array {}` 两臂各 `push`，抽象条件得到 `1 \| 0`（原生双臂均为 1） | 标记迁入 `class-registry.ts`（heap-transaction 已 side-effect import），注册 `array-subclass-bridged` codec；`ensureArraySubclassMethods` 在 `markArraySubclassBridged` 前先 `noteHeapWrite(proto)` | `heap-residual-side-tables.test.ts`；原有 array/class/heap 测试通过 |
| `bindCtorFacets` 逃逸副本丢构造 facet | 参数共享写臂内 `return A.bind(null, 7)`，抽象条件变 `new B()` 抛 `TypeError` 而原生为 7 | `facets.ts` 增加按共享 impl 的二级键（`$copy`/快照保留 impl），`bindCtorFacetOf` 双查；不改公共类型 | `heap-residual-side-tables.test.ts` |
| `superCalledMarks`/`pendingSuperMarks` 无屏障/无 codec | 一臂调用 `super()` 后标记泄漏到兄弟臂；条件 `super` 产生不可能返回 `undefined` 且不漏 `ReferenceError` | `super-access.ts` 在每次改表前 `noteHeapWrite`，注册 `super-called-marks`/`pending-super-marks`（Set 快照/恢复，分歧回落 baseline）；`test` 覆盖双臂均抛异常的原生差分 | `heap-residual-side-tables.test.ts`；既有 super 测试通过 |

## 5. 出生标记（`noteHeapBorn`）当前调用点

- `abs.ts`：`obj`、`abs`（通用构造器）；
- `abs-fn.ts`：`absFunction`（在 `attachFnImpl` 之前登记）；
- `objects.ts`：`objOf`、`joinAbs` 各对象/数组/sum 输出、`fnOf`、
  `withJoinPathNote` 等；
- `exec/runtime/containers/obj.ts`：`$copy` 对象/函数分支、`$objRest`；
- `exec/runtime/narrow.ts`、`exec/runtime/assume.ts`、`hof.ts`、
  `key/generalize-key.ts`、`exec/fn-return-trial.ts`、`builtins/symbol.ts`：
  本轮收尾补齐的裸创建点；`state/runtime-state.ts` 的局部构造点也有标记；
- `state/heap-birth.ts`：对 `prim` / `never` / `any` / `unknown` 叶子形状跳过
  登记（不可变叶子不参与 arm 变异）。

其余未经过上述统一创建器/已补点的裸 `Abs` 字面量（若未来新增）仍应按同样标准
审查：arm 内创建并就地变异却无 birth seq 时会被误判为共享 baseline。

## 6. 收尾审计后的报告型候选与残余

本轮收尾把屏障覆盖推进到主要运行时/内建路径（见 §3 与
[`store-passing-evaluation.md`](./store-passing-evaluation.md)「收尾屏障 / 出生
审计」），并新增/补齐 `super-called-marks`、`pending-super-marks`、
`array-subclass-bridged` codec（§4/§4.2）。扫描器仍标出 95 个
`no-nearby-barrier` 直接变异候选：**不能**直接等同 bug（很多是新建输出的局部
槽填充、`$copy` 构造、缓存/不可变派生，或 barrier 在 12 行窗口之外/调用方），
也不能把 `barrier-nearby` 等同完整。逐文件人工分类口径仍为：①不可变派生/新建
对象；②已有调用方 barrier 覆盖（超出窗口）；③事务/身份/缓存内部；④仍缺失
barrier 的就地写（需补 `noteHeapWrite`）。

### 6.1 95 个 no-nearby 直接变异候选（按文件归类，2026-12-18）

| 文件（finding 数） | 分类 | 复核依据 |
|---|---|---|
| `exec/runtime/containers/obj.ts` (17) | ①（$copy 新对象） | `$copy`/`$objRest`/`$spread` 重建 `next` 并 `noteHeapBorn`；`$syncLive` 写回前有 `noteHeapWrite(root)`；直接字段写入均在新对象上。 |
| `builtins/object/descriptor.ts` (14) | ②/① | `mergeAssignObject`/`assignIntoBrandInner`/`assignArrayTarget` 等入口有 `noteHeapWrite`（部分距 finding 超过 12 行窗口）；其余为 `acc`/拷贝新对象槽填充。 |
| `builtins/error/iterator.ts` (7) | ① | 生成器/模板/迭代器对象新建时填 `slots`/`facets`，对象在创建后即返回/发布。 |
| `builtins/error/web.ts` (2) | ②/① | URL 槽写入在具名初始化/同步函数内（既有 `noteHeapWrite` 在窗口外或新建槽表）。 |
| `builtins/ctor.ts` (2) | ① | `makeProtoBrand` 新建 brand 的 `facets`（lazy 驻留单例；创建期写）。 |
| `builtins/object/integrity.ts` (1) | ② | `evalFreeze` 开头已 `noteHeapWrite(a0)`（距第 255 行超过窗口）；`frozen` 为同一结果 Abs。 |
| `builtins/json.ts` (1) | ① | `jsonValueToAbs` 新建对象槽填充。 |
| `builtins/regexp.ts` (1) | ① | RegExp 对象新 `slots` 填充。 |
| `collections.ts` (5) | ③ | `t.elements` 是集合 overlay 内部条目数组；由 collection arm overlay 管理，非对共享 Abs 的直接写。 |
| `contract/ts-type-shape.ts` (6) | ① | TS 类型映射新建 `out`/`fn` 的 facets；分析派生输出。 |
| `exec/class/declare.ts` (5) | ① | `$class` 构造新类值 `val`/`slots`（`val.facets`、`name`/静态槽）。 |
| `exec/class/this-member.ts` (1) | ① | `next` 为 `objOf` 新建对象，随后设 `conf`。 |
| `exec/runtime/async.ts` (2) | ② | `mergeDeferredBody` 开头 `noteHeapWrite(shell)`；`shell.conf`/`facets` 在函数内窗口外。 |
| `exec/runtime/containers/arr-index.ts` (3) | ② | `$idxSetInner` 分支前已有 `noteHeapWrite(a)`（窗口外）；后续 `a.shape`/`a.conf` 写为同一已跟踪目标。 |
| `exec/runtime/containers/member.ts` (4) | ②/① | length 写开头 `noteHeapWrite(o)` 在窗口外（`invalidateLenTerm`/shape 重写）；`member.ts:397` 为新生成器原型 brand `p.facets`。 |
| `exec/runtime/containers/template-object.ts` (4) | ① | 模板对象新 `slots` 填充。 |
| `exec/runtime/loop-widen.ts` (4) | ① | `Object.create(null)` 新建局部 slots 表，随后经 `abs(...)` 构造新 Abs；非共享目标。 |
| `exec/runtime/members.ts` (1) | ① | `$classExpr` 新建 `v.facets`。 |
| `exec/runtime/url-live.ts` (2) | ② | `syncUrlSearchParamsParent` 开头 `noteHeapWrite(url)`；两处 `setSlot` 距头超过 12 行。 |
| `hof.ts` (4) | ① | `snapshotAbs`/`substAbs` 新建副本的 shape/slots/facets。 |
| `key/generalize-key.ts` (4) | ① | `renameAbs`/`renameShape` 新建重命名副本。 |
| `methods.ts` (1) | ① | `replace` 回调新建 `gslots` 对象。 |
| `objects.ts` (4) | ①/② | spread/join/拷贝新 slots 与 `result.facets`；`joinAbs` 结果对象。 |

### 6.2 已知残余风险（接受边界 / 后续跟进）

1. **条件 `super()` 的路径敏感语义**：本轮已让 `superCalledMarks` 按臂快照/
   恢复，但 `constructClass` 的“必须调 super”检查在 fork 合并之后执行，单值
   侧表无法同时表示「一臂已调、一臂未调」。分歧臂当前按 baseline 回落
   （fail-closed：可能多报 `ReferenceError`），原生精确的 `value | throw/catch`
   需要 fork 路径敏感延续或构造器出口检查下沉到臂内；未在本分片扩大修改。
   回归测试 `heap-residual-side-tables.test.ts` 锁定“同抛异常”场景的精确性。
2. **`$copy`/snapshot 次级表迁移缺口（未复现 wrong-exact）**：
   - `fnProtos`（`state/class-registry.ts`）按 fn Abs 身份驻留 prototype；
     `$copy`/snapshot 副本会新建 prototype（单元探针可观察身份变化）。e2e fork
     场景未复现错值，暂不扩 codec；若后续函数副本在臂间比较 `f.prototype === f.prototype`
     触发错误需补 `migrateFnProto` 或把 prototype 挂在随 shape 携带的槽。
   - `fnTypePredicates` / `knownEmptyInstanceCtors` 声明元数据不在 `$copy`
     迁移（heap snapshot/rollback 已由 `fn-type-predicate`/`known-empty-instance-ctor`
     codec 覆盖）；当前影响方向是保守降精度（谓词/空体快照），未见 wrong-exact。
   - `genReturnAt` 生成器 abrupt-return 闭包不在 `$copy` 迁移；for-of/break/
     finally 复现用例仍精确，保留观察。
   - `selfAbsByBody` 若首次编译发生在 arm 内，其缓存的 self Abs 未标
     `markHeapShared`；当前未构造出 wrong-exact 复现，后续若新增共享缓存
     创建点应按 `hostFnAbsCache`/`fnProtos` 先例标记。
3. **类注册表 `classStateSlot`**：按分析作用域隔离而非按 fork 臂隔离；类声明
   在抽象臂内注册为 last-wins scoped state。类值通常随值携带 spec，未复现错值，
   但跨臂同名类声明仍属观察项。
4. **OPAQUE 闭包 / 宿主微任务**：用户 iterator 的隐藏闭包状态、自定义 thenable
   / host closure 仍按 host-closure 边界（spread/for-of/`yield*` 已 fail-closed）；
   进程全局 Promise 微任务队列不随 heap 事务回滚。
5. **扫描器仍非 CI 门禁**：`exec/transpile/**` 的转译缓存由转译分片负责；本清单
   只记录其缓存分类，不将其纳入 heap codec 范围。

## 7. 机器可审更新流程

1. 改 runtime/builtins 写路径时，先确认目标是否共享 `Abs`，在变异前调用
   `noteHeapWrite`（或走已接线入口）；brand 内层写经 brand 目标自动递归跟踪。
2. 新造可变异 Abs 时调用 `noteHeapBorn`（或在 `abs` / `obj` / `objOf` /
   `absFunction` / `$copy` 等统一创建器内）。
3. 新值语义侧表在 owner 模块注册 `registerHeapSideCodec`（含 capture/restore，
   必要时 merge/equal/fromMergedAlways），并确保 `heap-transaction.ts` 的
   side-effect import 能加载到 owner（无环叶子优先）。表变更前先 `noteHeapWrite`
   且在 capture 前完成 baseline（注意 marker 与槽位同一快照）。其他新增模块级
   WeakMap/WeakSet/可变 Map/Set 必须在 `scripts/heap-side-table-classifications.json`
   分类（`heap-side-table-audit.test.ts` 会拒绝未分类表；纯缓存不改入事务）。
4. 运行 `node scripts/check-heap-write-points.mjs --verbose` 复核新增/残留候选，
   更新本文 §1、§4、§4.1、§6 的分类与残余说明；不要把它加入失败门禁，除非
   清单已清零。

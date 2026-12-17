# Heap 写点与侧表清单（Phase 0/1 审计）

> 状态：**审计清单（2026-12-17；2026-12-18 侧表迁移后续）**；配套报告型扫描器
> `node scripts/check-heap-write-points.mjs`（始终 exit 0，不是 CI 门禁）。
> 事务模型与实施状态见 [`store-passing-evaluation.md`](./store-passing-evaluation.md)；
> 仍有效限制见 [`limitations.md`](./limitations.md) 的 Fork 行。

本文是 **Phase 0 写点清单的可机审补充**：列出当前事务写屏障入口、已注册侧表
codec、出生标记调用点，以及收尾审计后的残余侧表/报告型候选。**扫描器输出是报告，
不是“全部已隔离”的证明**；未注册/Opaque 侧表与未分类的直接写分支仍需人工复核。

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
  超过窗口而漏判）。
- 已注册 codec：`registerHeapSideCodec({ name, … })`。

2026-12-18 续作后扫描摘要（随代码演进，以现场运行为准）：
355 个非测试文件；184 个直接变异候选（root-field 103 / set-slot 57 /
slot-mutation 24；78 个 nearby-barrier、95 个 no-nearby-barrier，另有 11 个
事务内部候选不计入 nearby 统计）；244 个侧表写；63 个模块级 Weak 表声明（脚本按
WeakMap 识别 14 个带 codec 模块；源内 `registerHeapSideCodec` 共 19 项 / 15 个
owner 模块，含 `builtins/invariants.ts` 的 symbol 属性侧表；其余多为纯缓存/身份
/转译缓存）。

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

## 3. 已接线写入口（`noteHeapWrite` / 等价屏障调用点）

| 模块 | 已接线的写入面 |
|---|---|
| `state/runtime-state.ts` | `writeInPlace`、`clearStaleTermPred`（统一兜底） |
| `abs.ts` / `abs-fn.ts` | `markArrayView`、`attachFnImpl` |
| `objects.ts` | `setInstanceProto`、对象原型写（`protoTable`）、`markNullProtoObj`（另 `objOf` 等创建器调用 `noteHeapBorn`） |
| `accessors.ts` | `$objAccessor` 注册/改写对象字面量访问器 |
| `builtins/invariants.ts` | `markExtState`、`setPropFlags`（invariants 侧表） |
| `class-mark.ts` / `state/class-registry.ts` | `markClassValue`、`attachClassSpec` |
| `key/instance-id.ts` | `markExternalObject`、`markFreshInstance` |
| `exec/runtime/containers/member.ts` | `$set` 各 shape 分支（obj/brand/tuple/arr/fn）、`setArrayExpando`、`$delete` 类、host fn facade、`$setKey` 路由 |
| `exec/runtime/containers/obj.ts` | `$syncLive` 原地写回（另有 `$copy`/`$objRest` 的 `noteHeapBorn`） |
| `exec/runtime/containers/arr-index.ts` | `$idxSetInner` 下标写/数组降级 |
| `exec/runtime/containers/arr-methods.ts` | `mutateArrayLike` |
| `exec/runtime/members.ts` | `setReplacedProto`、`delInner`（对象/fn/tuple/arr 删除） |
| `exec/runtime/sum-parts.ts` | 和成员就地写 |
| `exec/class/construct.ts` / `super.ts` / `this-member.ts` | 构造器自有属性/原型桥/URL 槽、`super` 写、`this` 键写 |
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

## 4. 已注册侧表 codec（19 项 / 15 个 owner 模块）

| 模块 | codec | 备注 |
|---|---|---|
| `abs-fn.ts` | `fn-impl` | 自定义 `merge`（一致取之，否则 baseline；merged 非 fn 则缺席） |
| `accessors.ts` | `accessors` | `fromMergedAlways` |
| `builtins/invariants.ts` | `invariants` | 自定义 `merge`（ext 取最严，flags 一致或保守回落；symbol 属性侧表） |
| `class-mark.ts` | `class-mark` | 默认相等合并 |
| `exec/runtime/containers/member.ts` | `array-expando` | 深拷贝 Map |
| `exec/runtime/members.ts` | `replaced-proto` | 默认相等合并 |
| `exec/runtime/url-live.ts` | `url-parent` | 默认相等合并（`URLSearchParams` → 父 `URL` 引用） |
| `key/instance-id.ts` | `fresh-instance-id`、`external-source` | 默认相等合并；external 同时标记 shape |
| `state/class-registry.ts` | `class-spec` | 默认相等合并 |
| `objects.ts` | `null-proto`、`proto-table`、`instance-proto-table`、`user-fn-slot-owners` | 默认相等合并 |
| `state/match-iter.ts` | `match-iter` | 打包 match/template/user-iter/generator drain/deferred/replay/trigger/proxy 表；deferred 克隆+保守合并；分歧闭包/用户 iterable opaque guard |
| `state/iter-transaction.ts` | `iter-fork-state` | iterator fork 记录映射 |
| `state/promise-side.ts` | `promise-pending-waiters` | pending 态 + waiter 列表；分歧并集回调身份，不丢 waiter/不误判 settled |
| `state/gen-suspend-side.ts` | `gen-suspend-tables` | 生成器挂起帧：clone timeline、join/禁用不安全重放；iter-managed 帧保留迭代事务结果 |
| `state/iter-meta.ts` | `iter-meta` | `exactLen`/`rest`/`abstractSeqElem` 元数据 + copy 迁移；分歧 fail-closed |

不注册 codec 的侧表分类（**残余边界**需按类判断）：

- **独立 collection overlay**：`collections.ts` 的 `mapTables` / `setTables`
  （已有 arm overlay，不属于 heap codec）。
- **仍未注册的次级/缓存型侧表**：
  - `state/class-registry.ts`：`fnParentNames`、`knownEmptyInstanceCtors`、
    `fnProtos`、`fnProtoObjs`；
  - `builtins/ctor.ts`：`builtinCtorByAbs`、`protoBrandByIdentity`、
    `protoBrandSpecs`；
  - `key/symbol-id.ts`：`symbolMeta`；
  - `exec/runtime/containers/member.ts`：`genProtoByFn`、`classMethodValues`；
  - `len-sharing.ts`：`domainShared`；
  - `exec/runtime/containers/obj.ts`：live-root 表（`liveContainers` /
    `liveCopyRoots`）。
  已迁移：`pendingPromiseWaiters`（`state/promise-side.ts`）、`genSuspendTables`
  （`state/gen-suspend-side.ts`）、`exactLenTables`/`restTables`/
  `abstractSeqElemTables`（`state/iter-meta.ts`）；`match-iter` 的 OPAQUE 闭包改为
  fail-closed guard/deep clone。
- **OPAQUE 闭包 / 共享缓存（残余）**：直接 user iterator `.next()`/任意 host
  closure 状态仍是 host-closure 边界（spread/for-of/`yield*` 路径已 fail-closed）；
  进程全局 Promise 微任务队列不随 heap 事务回滚；`genProtoByFn` 的 lazy
  prototype brand 缓存仍是共享缓存（可能滞留臂内变异/引用）。
- **身份/共享簿记（不走值快照）**：`abs.ts` 的 `identityOwner` /
  `identityOwnerMore` / `brandOuter` / `brandOuterMore` / `identityTagged` /
  `sharedIdentityBrands`；写入时经 `noteInPlaceWrite` 做身份失效。
- **纯缓存/会话/解析表（按设计不入事务）**：转译 `scope-collect` 缓存、
  `scan`/`semantic-index` 缓存、`call-budget`、`check-signatures`、
  `directive-scan`、`generalize/*`、`key/*` 指纹/身份表、`pred` oracle memo 等。
  缓存可丢弃/按内容重建时不改变值语义；**若未来缓存被当作值语义侧表使用，
  必须重新分类并注册 codec**。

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

原先把 `narrow.ts` 等列为未标记的审计项已在本轮收尾关闭。其余未经过上述统一
创建器/已补点的裸 `Abs` 字面量（若未来新增）仍应按同样标准审查：arm 内创建
并就地变异却无 birth seq 时会被误判为共享 baseline。

## 6. 收尾审计后的报告型候选与残余

本轮收尾已把屏障覆盖推进到主要运行时/内建路径（见 §3 与
[`store-passing-evaluation.md`](./store-passing-evaluation.md)「收尾屏障 / 出生
审计」），并把 `match-iter`、`url-parent` 注册为 codec。扫描器仍把一些
`no-nearby-barrier` 候选标出：**不能**直接等同 bug（很多是新建输出的局部槽
填充、`$copy` 构造、缓存/不可变派生，或 barrier 在 12 行窗口之外/调用方），
也不能把 `barrier-nearby` 等同完整（可能是兄弟分支或 `clearStaleTermPred`
之后的写）。逐文件人工分类口径为：①不可变派生/新建对象；②已有调用方 barrier
覆盖；③事务/身份/缓存内部；④仍缺失 barrier 的就地写（需补 `noteHeapWrite`）。

2026-12-18 后 codec 覆盖扩至 19 项（新增 `promise-pending-waiters`、
`gen-suspend-tables`、`iter-meta`，并补齐 `iter-fork-state` 文档口径）；
`pendingPromiseWaiters`/`genSuspendTables`/迭代器元数据表已不再属于未注册项。
当前仍优先关注 §4 列出的未注册次级/缓存型表（无新增值语义 mutable 写点时按
缓存/身份口径观察）以及扫描器标出的 `builtins/ctor.ts`、`builtins/json.ts`、
`builtins/regexp.ts`、`exec/class/declare.ts`、`loop-widen.ts`、
`template-object.ts`、`methods.ts`、`contract/ts-type-shape.ts` 等候选；它们多数
是新建输出/不可变派生/缓存，需人工判定并按需补屏障或归为接受边界。真实包
per-reason 统计与 Phase 4 评估见 [`store-passing-evaluation.md`](./store-passing-evaluation.md)
§1.4。不再把 `match-iter`、`url-live`、`promise-side`、`gen-suspend-side`、
`iter-meta` 或 `narrow` 列为未覆盖项。

## 7. 机器可审更新流程

1. 改 runtime/builtins 写路径时，先确认目标是否共享 `Abs`，在变异前调用
   `noteHeapWrite`（或走已接线入口）；brand 内层写经 brand 目标自动递归跟踪。
2. 新造可变异 Abs 时调用 `noteHeapBorn`（或在 `abs` / `obj` / `objOf` /
   `absFunction` / `$copy` 等统一创建器内）。
3. 新值语义侧表在 owner 模块注册 `registerHeapSideCodec`（含 capture/restore，
   必要时 merge/equal/fromMergedAlways），并确保 `heap-transaction.ts` 的
   side-effect import 能加载到 owner（无环叶子优先）。
4. 运行 `node scripts/check-heap-write-points.mjs --verbose` 复核新增/残留候选，
   更新本文第 3–6 节的分类与残余说明；不要把它加入失败门禁，除非清单已清零。

# Store-passing / 事务堆求值模型评估（fork 臂隔离）

> 状态：**评估结论 + 模型 B Phase 0–3 已落地（2026-12-17）**；**不是**经典全量
> store-passing 重写，Phase 4 未做，不改 `kernel-merge.md` 的单引擎纪律。
> 关联：[`kernel-merge.md`](./kernel-merge.md)、[`evaluation.md`](./evaluation.md)、
> [`limitations.md`](./limitations.md)、[`heap-write-inventory.md`](./heap-write-inventory.md)、
> [`plans/2026-12-05-dts-authority-and-host-parity.md`](./plans/2026-12-05-dts-authority-and-host-parity.md)
> 的 fork 残余、`plans/2026-11-24-root-cause-eradication.md` §2.6。

## 1. 问题与目标

当前 `$fork` 把两条抽象臂**在同一宿主 JS 执行上下文里顺序执行**，臂隔离靠转译侧
静态分析：

1. 收集臂内写到的外层绑定 + 循环携带绑定 + 被调展开写到的绑定（含访问器槽）；
2. fork 前 `$copy(binding, memo)` 做深拷贝基线；
3. 每臂入口把绑定恢复成基线的副本，臂尾保存臂终态；
4. `$fork` 后按臂状态 `$join` 回写。

词法变量直接写 + 已知被调展开的形态已有保护，但仍有**非词法变异**不可静态追踪：

- 通过形参 / `this` 传入的对象、数组、Map/Set 等容器就地变异；
- 对象别名（`const p = o; p.x = ...` / 多级成员链 / 动态 `let g = cond ? a : b`）；
- 通过参数传递的回调、`.bind`、类实例方法、`this.set()`；
- 间接调用里写外层绑定而被遮蔽的边界形态（部分走 `fork-callee-shadowed` fail-closed）。

这些形态会共享同一个可变 `Abs` 对象，兄弟臂互相覆盖，产生**自信的错值**。同时，
`$copy` 深拷贝整个对象图是 ABS-17 病态负载的主要成本（合成 N=800 夹具剩余 31.6%
在真实副本分配）。本评估回答：是否/如何转向 **store-passing 求值模型**，以及
最值得落地的中间路线。

要求：

- **soundness**：任何被臂写过的可变位置，另一臂与 fork 之后的读不得看到被污染的值；
- **值面/门禁兼容**：不改变 `Abs = shape × term × pred × conf`、`leqAbs`、dts/投影、
  现有 fork/loop/generator 语义与诊断口径；
- **可增量落地**：能用现有测试/差分/金标/真实包门禁逐阶段验收，不停机重写。

## 1.1 实施状态（2026-12-17）：模型 B Phase 0/1 已落地

**落地范围**：fork/switch 臂内非词法堆变异的事务隔离（模型 B 的 Phase 0/1）。
词法绑定的静态 snapshot/join 原样保留；不是全量 store-passing，Phase 2/3
见 §1.2 / §1.3，Phase 4 未做。

### API 与数据流

新增叶子/运行时模块：

- `packages/core/src/algebra/state/heap-birth.ts`：`noteHeapBorn(obj)` 与单调
  `allocationSeq`；仅在 `beginHeapFork` 的 tracking depth > 0 时登记。`currentHeapAllocationSeq` /
  `heapAllocationSeqOf` 供事务判断新鲜度。
- `packages/core/src/algebra/state/heap-barrier.ts`：无运行时依赖的 `noteHeapWrite(target)`
  门面；非 arm 期间只有一次 null 检查（零分配）。`setHeapWriteHandler` 仅由活跃
  heap transaction 安装；`isHeapArmActive` 提供状态查询。
- `packages/core/src/algebra/state/heap-side-tables.ts`：侧表 codec 注册表
  （`capture` / `restore` / `fromMergedAlways` / 可选 `merge` / `equal`），
  侧表 owner 在模块加载时注册，事务本身不反向 import 它们。
- `packages/core/src/algebra/exec/runtime/heap-transaction.ts`：`beginHeapFork` /
  `pushHeapArm` / `popHeapArm` / `endHeapFork` / `heapArmHasSharedWrites`，
  以及 `cloneImmediateShape`、`noteHeapWrite` re-export。

数据流（`$fork` 与 `$switch` 统一走 `control.ts`）：

1. `beginHeapFork()` 记录 `startSeq = currentHeapAllocationSeq()` 并开启 birth tracking；
   每臂 `pushHeapArm()` 安装写 handler。
2. 第一次写共享目标时，`noteHeapWriteImpl` 为其建立 baseline：`makeSnapshotView`
   浅克隆即时 shape 容器（共享子 Abs 引用）+ `captureHeapSide` 侧表快照，并递归
   跟踪 brand 的内层 Abs 位置。写入必须发生在实际变异**之前**。
3. **新鲜度跳过**：若目标 birth seq > 当前 fork 的 `startSeq`（arm 内新造对象），
   它是 arm-private，不进入 baseline/回滚/merge，臂内变异原样保留。`abs` / `obj` /
   `absFunction` / `$copy` / 若干 `$objRest` 等创建点调用 `noteHeapBorn`。
4. 臂结束：`copyEscapedForkArm` 在回滚前用共享 memo 的 `$copy` 复制逃逸值
   （非 loop 臂的返回值与新增 throw-exit；仅当 `heapArmHasSharedWrites()` 为真），
   随后 `popHeapArm()` 捕获臂终态并恢复 baseline。
5. 合并：`endHeapFork()` 对所有被触及目标，将各臂 after 视图（未写臂贡献
   baseline）依次 `joinAbs`（复用现有 loop/fork 宽度与缺席语义），用 `assignRootFrom`
   原地写回，再由 `applyMergedHeapSide` 合并侧表并 `noteInPlaceWrite`。嵌套 fork
   通过 fork/arm 栈在内层 `endHeapFork` 原地合入外层 arm，外层 `popHeapArm` 仍恢复
   自己的 baseline。
6. 集合（Map/Set）继续使用既有 `collections.ts` 的 per-arm overlay
   （`beginCollectionFork` / `pushCollectionArm` / `popCollectionArm` / `endCollectionFork`），
   在 `$fork`/`$switch` 中与 heap fork 同步 begin/arm/end；二者是并列分区，不是
   同一套 codec。

### 已注册侧表 codec（15 项 / 11 个模块）

| 模块 | codec | 合并口径 |
|---|---|---|
| `abs-fn.ts` | `fn-impl` | 各臂一致取之，否则回落 baseline（`merged` 非 fn 时为缺席） |
| `accessors.ts` | `accessors` | `fromMergedAlways`：由 `joinAbs` 后的访问器表决定 |
| `builtins/invariants.ts` | `invariants` | 自定义 merge（ext 状态取最严；flags 同/arm 否则保守回落） |
| `class-mark.ts` | `class-mark` | 默认相等合并 |
| `exec/runtime/containers/member.ts` | `array-expando` | 默认相等合并（深拷贝 Map） |
| `exec/runtime/members.ts` | `replaced-proto` | 默认相等合并 |
| `exec/runtime/url-live.ts` | `url-parent` | 默认相等合并（`URLSearchParams` → 父 `URL` 绑定） |
| `key/instance-id.ts` | `fresh-instance-id`、`external-source` | 默认相等合并 |
| `state/class-registry.ts` | `class-spec` | 默认相等合并 |
| `objects.ts` | `null-proto`、`proto-table`、`instance-proto-table`、`user-fn-slot-owners` | 默认相等合并 |
| `state/match-iter.ts` | `match-iter` | 自定义 `equal`：打包 match/template/user-iter/generator drain/deferred/replay/trigger/proxy 表；数组深拷贝，视图/闭包按引用 |

`heap-transaction.ts` 在模块加载时 import 上述 owner（含 `state/match-iter.ts` 与
`exec/runtime/url-live.ts`）以触发注册。

### 收尾屏障 / 出生审计（2026-12-17）

本轮收尾补齐了以下写点与创建点：

- 写屏障：`descriptor`（`putProtoSlotsInPlace` / prototype 分支）、
  `integrity`（`Object.freeze` / `Object.seal`）、`error/web`（URL 组件与
  `URLSearchParams` 条目）、`error/dispatch`（ArrayBuffer resize）、
  `exec/runtime/async`（Promise / 生成器结算与 live 触发）、`construct`/`url-live`、
  `state/match-iter`、`exec/runtime/containers/obj` 的 `$syncLive`、
  `exec/runtime/containers/member` 的 `setArrayExpando`。
- 出生标记：`narrow`、`assume`、`hof`、`generalize-key`、`fn-return-trial`、
  `builtins/symbol` 等裸创建点补 `noteHeapBorn`；`state/heap-birth.ts` 对
  `prim` / `never` / `any` / `unknown` 叶子形状跳过标记（不可变叶子无需 birth seq）。
- 侧表 codec：新增 `match-iter`（`state/match-iter.ts`）与 `url-parent`
  （`exec/runtime/url-live.ts`）。

### 回归证据

- `packages/core/src/algebra/__tests__/heap-transaction.test.ts`：事务核心
  （无 fork 零状态、rollback + `joinAbs` merge、嵌套 fork、新鲜对象跳过、
  访问器/类规格/身份侧表恢复、不可变目标拒写 no-op）。
- `packages/core/src/algebra/__tests__/fork-heap-isolation.test.ts`：14 条非词法
  变异回归（形参/`this`/对象别名/多级成员链/回调/类实例方法/Map/Set/条件写与
  `delete`/嵌套 fork/switch/早退返回值与 throw 逃逸/具体条件不虚假放宽/词法写保持）。
- `packages/core/src/algebra/__tests__/heap-barrier-coverage.test.ts`：8 条屏障
  覆盖回归（`Object.defineProperty` getter 与原型内层槽、`Object.freeze` /
  `Object.seal`、数组 length/delete/expando、`Reflect.set` / `deleteProperty` /
  `defineProperty`、嵌套 fork 别名组）。
- 写点与侧表审计清单与只读扫描器：
  [`heap-write-inventory.md`](./heap-write-inventory.md)、
  `node scripts/check-heap-write-points.mjs`（报告型，始终 exit 0）。

### 诚实边界 / 未完成（Phase 0–1 之后）

- **侧表覆盖为 15 项 / 11 模块，仍有未注册的次级侧表**：
  - `state/class-registry.ts`：`fnParentNames`、`knownEmptyInstanceCtors`、
    `fnProtos`、`fnProtoObjs`；
  - `builtins/ctor.ts`：`builtinCtorByAbs`、`protoBrandByIdentity`、
    `protoBrandSpecs`；
  - `key/symbol-id.ts`：`symbolMeta`；
  - `builtins/error/iterator.ts`：`exactLenTables`、`restTables`、
    `abstractSeqElemTables`；
  - `exec/runtime/async.ts`：`genSuspendTables`；
  - `builtins/promise.ts`：`pendingPromiseWaiters`；
  - `exec/runtime/containers/member.ts`：`hostFnFacades`、`genProtoByFn`、
    `classMethodValues`；
  - `len-sharing.ts`：`domainShared`；
  - `exec/runtime/containers/obj.ts`：live-root 表（`liveContainers` /
    `liveCopyRoots`）。
  `match-iter` 与 `url-parent` 已注册，但 **OPAQUE 闭包状态**（如
  `GenIterView` 的 `drain`/`peek`、`genReplay`/`genTrigger` 闭包）只按引用捕获与
  相等比较，不深拷其内部状态；`genProtoByFn` 的 lazy prototype brand 缓存仍是
  未事务化的共享缓存（可能滞留臂内变异/引用）。Map/Set 表和 `collections.ts`
  仍走独立 collection overlay；纯缓存/身份/会话表按设计不入事务。未注册/OPAQUE
  侧表不能宣称已被 fork 隔离。
- **写屏障/出生标记本轮已收尾，但扫描器仍是报告型审计工具**：
  `scripts/check-heap-write-points.mjs` 对新建对象、缓存、不可变派生与真实共享
  写点的行级启发式分类仍需人工复核；扫描器输出不等于“全部路径已隔离”的证明。
  未列入已接线入口且经人工判定为共享写点的分支仍需补 `noteHeapWrite`。
- **仍非全量 store-passing**：词法变量继续由转译侧 snapshot/join 管理；动态词法写
  仍 fail-closed（`fork-dynamic-callee` / `fork-callee-shadowed` /
  `fork-callee-budget`）；逃逸臂值仍走 `$copy` 深拷贝（Phase 2 保留了这一项，
  ABS-17 残余路径精度边界见 §1.2）。
- **Phase 2 已落地、Phase 3–4 未做**：Phase 2（fork/switch 浅引用 + 事务、循环
  pack / 生成器 capture 惰性 COW）见 §1.2；Phase 3（收窄 `scopeFns`/访问器槽/
  `$copy` 静态写集，动态词法写 fail-closed 须保留）、Phase 4（可选词法绑定
  cell 化）未做。
- **屏障时序纪律**：`clearStaleTermPred` / `writeInPlace` 自己调用
  `noteHeapWrite` 前置于 `term/pred` 清理；其他直接写分支必须保证屏障在实际
  变异前调用。`noteInPlaceWrite` 是身份失效钩子，不是堆事务写屏障。

## 1.2 实施状态（2026-12-17）：Phase 2 惰性 COW 快照已落地

**落地范围**：fork/switch 基线/臂恢复改为浅引用 + 事务隔离；循环 pack 与
生成器 capture 改为惰性写时复制（`$snap`）；生成器 restore / 循环 unpack 仍在
活绑定边界做一次 `$copy`。不改变 Abs/joinAbs/诊断口径。

- **fork/switch**（`exec/transpile/emit.ts`、`stmt/switch-stmt.ts`、
  `exec/runtime/heap-transaction.ts`）：
  - 基线 `__fk0_*` / `__sw0_*` 改为浅引用（测试/判别式求值之后取）；臂入口
    经 `$forkArmInit` 恢复：普通对象/数组/元组/函数保持引用，共享堆写由
    `$fork`/`$switch` 内的 heap transaction 基线/回滚/合并隔离；**sum（联合）
    绑定**在臂入口浅拷贝根与成员根（成员递归、深层子节点共享），避免抽象
    递归循环里 sum 成员写把事务拖进巨大图合并（lodash `_baseFlatten` 由
    >90s/OOM 恢复 ~4s，lodash oracle 8s）。`$fork`/`$switch` 具体单臂路径
    （litTruth / 具体判别式）不开启事务，也不做深拷贝。
  - 臂尾槽位在 arm 有共享写时由 `$forkArmSnap(value, baseline)` 做
    **path-copy**：只复制当前 arm `touched` 节点及其可达祖先（浅视图 +
    侧表快照，按 arm 共享 view cache 保持别名/环），未触碰子树共享；未重绑
    基线引用不再把兄弟臂基线混进绑定 join（嵌套写 + 兄弟臂重绑也精确）。
  - 注入模块值走 `$forkBaseline` / `$forkArmInit`：基线是注入单例时深拷贝
    并标记，臂入口再从基线深拷贝（保持进程级模块单例不被 arm 事务原地写
    污染）；本地对象/形参仍走浅引用 + heap transaction。
  - `switch` 抽象判别式的 case 测试改在 `beginSwitchArms()` **之前**求值一次
    （与旧版首臂 `__swEvalAll` 顺序/throw 口径对齐），测试里的对象/Map/Set
    写进入共享基线，不再被臂回滚吞掉或误并入单臂 diff；case 测试刷新
    `__sw0_*` 只更新浅引用。
  - `copyEscapedForkArm` 保留 `$copy`（早退 return/throw 逃逸值需要臂终态
    路径精度，不能只留合并后的引用）。
- **惰性 COW `$snap` / `$snapFreeze`**（`exec/runtime/heap-transaction.ts`）：
  - `$snap(a, memo)` 返回即时 shape 浅视图 + 侧表快照，登记 pending group
    （source/snap 用 WeakRef，超阈值 prune），不立即深拷贝。
  - 写屏障 `noteHeapWrite` 触发 target-aware 检查：只对「快照视图可达」或
    「写目标就是 pending 快照本身」的 group 物化（用 group 共享 memo 深隔离
    可达节点，保留别名/环/侧表）；无关写只做 O(1) reach 缓存命中/首次 DFS
    建集，不深拷贝。reach 缓存用 WeakSet（不强持有对象图）；pending
    source/snap 用 WeakRef，死 group 在阈值/周期 prune 时清理。事务
    rollback/merge、`beginHeapFork`、`popHeapArm`、`endHeapFork` 前显式
    flush pending，避免原地恢复/合并污染快照。
  - 兼容 API `$copy` 保留；`heap-barrier.ts` 增加 `addHeapWriteObserver` 供
    调用点自建缓存观察写（calls.ts/run.ts 实参快照由该侧维护）。
- **循环 pack / unpack**（`stmt/loop-stmt.ts`）：`packSrcOf` 用
  `$snap(name, memo)`（不再每个边界深拷贝）；`unpackSrcOf` 写回活绑定前用
  共享 memo `$copy` 一次（保持别名身份，避免后续就地写污染 exitJoin/leaf
  快照，并规避 pending 浅视图在嵌套 holder 写入时被物化替换的问题）。
- **生成器**（`exec/transpile/emit.ts`）：`genSuspendTail` capture 用
  `$snap`；restore 用共享 memo `$copy` 写回活绑定（时间轴快照保持不可变，
  嵌套/别名状态恢复）；`genFreeWriteWrap` 基线用 `$snap`，finally join 前
  `$snapFreeze` 物化，避免 pending 视图进入活绑定。live 真挂起与 eager
  fallback 共用同一 hooks，sound 守卫不变。
- **回归**：新增 `fork-snapshot-cow.test.ts`（lazy COW 单测：无关写不物化、
  嵌套写隔离/别名/环；fork/switch/loop/generator native 差分含嵌套别名就地
  变异；live/eager 生成器；发射协议断言）；既有 `fork-*`/`switch`/`loop`/
  `generator`/`copy`/`collection`/`heap-*` 定向回归全绿；lint /
  `check-core-deps` / `check-core-subdomains` 通过。
- **ABS-17 实测（本机 2026-12-17，`06-esbuild-object-exports.js` N=200）**：
  改前约 636ms / 266 MiB；改后两次约 354ms / 226 MiB、363ms / 218 MiB
  （含 sibling Phase2ArgCopies 对 `exec/calls.ts`/`run.ts` 实参快照的优化；
  本阶段 fork/switch/loop/generator 快照改动不单独拆分归因）。
- **诚实残余**：
  - `$forkBaseline` 的注入模块隔离按绑定值根身份判定（`isInjectedModuleValue`）；
    若注入单例只作为未标记本地对象的深层子节点被间接写，仍依赖 heap
    transaction 对子目标的跟踪，不会自动深拷贝整条本地基线（既有 collection
    / 未注册侧表边界同理）。
  - sum 绑定臂入口的浅拷贝隔离根/成员根以换取抽象递归循环性能；非词法参数
    别名直接写同一 sum 根的路径沿用 copy 语义，不走事务同步（对象/数组/元组
    绑定仍走引用 + 事务，无此限制）。
  - `$snap` reachability 只遍历 shape 子 Abs；未注册/OPAQUE 侧表、Map/Set
    条目表（走 collection overlay，`noteCollectionWrite` 不走 heap 写屏障）
    不在惰性快照的 target-aware 追踪内；沿用既有 `$copy`/collection 边界。
  - 循环 unpack / 生成器 restore / `copyEscapedForkArm` 仍用 `$copy`（活绑定
    或逃逸路径精度所必需）；`$copy` 兼容 API 与 calls.ts/run.ts 实参复制保留。
  - 侧表覆盖边界（§1.1）与写屏障审计仍是报告型；Phase 3 已落地（§1.3），Phase 4 未做。

## 1.3 实施状态（2026-12-17）：Phase 3 静态写集收窄已落地

**落地范围**：fork/switch/`if`/早退/短路/三元/可选链的静态写集只跟踪**词法闭包
绑定重绑**；堆就地变异（成员写、自增、成员删除、有状态方法接收者、被调仅写堆）
不再产生 fork/switch 槽、alias 槽、`forkAccessors` 候选或 callee 展开写名。堆
变异继续由 heap transaction + COW 隔离；循环 pack/unpack、generator
capture/restore、setter 别名回收仍用 full 写集。值面/门禁/诊断口径不变。

- **唯一新分析口径**：`collectFreeAssignedNames`（full）之外新增
  `collectFreeAssignedNamesLexical`（独立 WeakMap 缓存）：仍收标识符赋值/更新/
  var 声明，但不收成员链根与被调有状态方法接收者。`collectForkBindingNamesDetailed`
  与 `...ForEmit[Detailed]`、callee 展开、`collectForkArmCalleeExpandedNames`、
  `boundaryForkAccessorNames` 默认 lexical-only（`lexicalOnly=false` 供 full
  消费者）；逃逸写者捕获分析改用 lexical 口径，动态被调仍只对可能写**捕获词法
  绑定**的形态 fail-closed。
- **发射面收窄**：`stmt/statement.ts`、`stmt/fn-body.ts`、`stmt/switch-stmt.ts`、
  `expr/short-circuit.ts`、`expr/optional-chain.ts` 移除 fork/switch/if/早退/
  短路/可选链的 alias 扩展；可选 delete 去掉旧写回根绑定槽。`expr/operators.ts`
  与 `optional-chain.ts` 的 delete 路径不再经 `memberWriteRootIfe` 写回根。
  `analyze-strip.ts` 顶层 `if` 保留判定仍用 full 写集（保住纯堆副作用），
  `emitIfStatement` 的槽判定 lexical-only——两者有意分层：分析剥离保堆写，
  发射槽只保词法绑定。
- **非同一性 `$set` / host function facade**：`containers/member.ts`、
  `containers/host-fn-write.ts`、`state/host-bridge.ts`、`state/heap-birth.ts`
  将宿主函数 `prototype`/expando 写落稳定 facade Abs 并返回该 facade 供根绑定
  重绑（保持 `typeof` / 静态继承 / dts / harvest 类型面）；`hostFnWriteTarget`
  在 fork 臂也落到同一稳定门面，`markHeapShared` 将其标为跨 arm 共享节点，
  heap transaction 始终记录基线/回滚/合并（首次在 arm 内物化也不视为
  arm-private）。函数 `prototype` 读、`$new` / `instanceof` 与静态继承链查
  facade 槽；heap transaction `mergeFnTargetViews` 按 fn 槽位合并、缺席键标
  optional（prototype 缺席 join 默认原型），避免条件写退化为函数 sum；`$del`
  对 brand inner 写也是就地更新。`invokePropertyValue` 对可调用 union 属性值经
  `$call` 派发（嵌套 fn expando 合并调用）。
  例：`function F(){}; if (c) F.prototype={x:1}; return new F().x` 抽象条件结果
  `1 | undefined`，具体 true/false 与 native 一致。
- **模块共享值成员写**：模块 `import` 绑定名经 `forkMemberRootNames` 传入
  lexical 收集器——import 根名字的成员写/有状态方法接收者仍纳入绑定快照，
  `$forkBaseline` 对注入模块值深拷贝，避免 heap transaction 永久污染共享模块
  导出表；其余成员根仍不产生槽。
- **guard 窄化 / brand 分支**：`runtime/narrow.ts` 的 `$removeMemberNullish` /
  `$removeMemberFalsy` 增加可选 `inPlace` 参数（不增公开导出名）；`member.ts`/
  `members.ts` 的 brand inner 写/删改就地更新，`stmt/predicates-typeguard.ts`
  隐式 else 成员守卫不再重绑根绑定；单层成员逻辑赋值的保留臂窄化仍需要显式
  根槽，嵌套成员逻辑赋值已无根槽。
- **回归**：新增 `fork-lexical-write-set.test.ts`（纯堆写无槽、词法写最小槽、
  被调写堆无访问器/fail-closed、host function prototype 条件写/native 差分、别名
  /参数/回调/Map-Set/早退/delete/switch/短路/三元）；校准
  `fork-snapshot-cow` / `free-assigned-scope` / `module-alias-identity` /
  `switch-arm-local-scope` 旧断言。定向回归 44 files / 927 passed | 4 todo；
  lint / lint:tests / core deps / subdomains 通过。
- **诚实残余**：
  - 单层 `o.a ||= x` / `o.a ??= x` 仍保留显式根槽（`extraBindingNames`）以便
    保留臂执行现有类型窄化根重绑；若要彻底去槽需把该窄化改成可事务化堆槽表示。
  - 条件函数 expando 的缺失臂经 heap transaction optional 槽合并读为
    `1 | undefined`（旧断言 `1 | unknown` 已校准）；宿主全局函数 prototype 写
    与未覆盖的非词法宿主对象写未额外差分审计。
  - 循环 pack/unpack、generator capture/restore、setter aliasNames 仍 full 写集
    + alias 展开（它们需要退出 join/时间轴快照），未强改；`$copy` 兼容 API 保留。
  - `analyze-strip` 与发射端为**分层同源**（full 保堆副作用 / lexical 定槽），
    不是单一写集；侧表覆盖（§1.1）与写屏障审计仍是报告型；Phase 4 未做。

## 2. 现状结构压力（为什么不是小补丁）

审计基线（源码计数，用来判断迁移面，不是性能指标）：

- core `algebra/` 非测试代码里 **63** 个文件实例化 `WeakMap`，大量侧表以 `Abs`/`Shape`
  **对象身份**为键：函数 impl（`abs-fn.ts`）、match-iter 表、accessor/propFlags/invariants、
  class/proto/brand 表、live-copy roots、fresh-instance id、pure memo 等；
- **31** 处直接替换 `.shape =`，**110** 处直接写 `Abs` 根字段（`term/pred/conf/facets`），
  **57** 处 `setSlot(...)`；此外还有数组/slot 的 `delete`、`Object.defineProperty`
  与大量 specialized mutator（Array/Map/Set/Object 内建、Promise settle 就地进行）。
- `Abs` 按引用可变是很多语义的承重结构：`$syncLive`（HOF/迭代 live 视图）、loop
  widening、promise live shape、generator trigger/suspend、Proxy/类构造身份等。

因此“经典 store-passing”不是只改 `$fork`：它要求把**所有**可变 JS 绑定/对象状态
从宿主 JS 变量与可变 `Abs` 引用里搬到显式 store，并由求值器逐点 thread。

## 3. 候选模型对比

| 模型 | 语义 | 改动面 | 优点 | 主要风险/成本 | 结论 |
|---|---|---|---|---|---|
| A · 经典全量 store-passing | 求值上下文携带 `(env, store, phi, effects)`；表达式返回 `(Abs, store)`；闭包捕获 env/store；对象位置在 store；fork 分叉 store 后 join | 转译器/运行时几乎全重写；`Abs` 需不可变化或全面 cell 化；63 个身份侧表迁移/嵌进 Abs；控制流/异常/循环/生成器/异步全部显式 thread | 语义最干净；别名/参数/`this`/回调/动态被调天然隔离；理论上也能消除 `$copy` | 触及约 5 万行 `exec/` 与大量 `algebra` 内核；V8 热点与冷/暖性能需要重建；13k 测试与金标/真实包门禁全量重跑；过渡期混合模型易出 soundness 漏洞 | **不建议现在整核重写**；作为长期架构目标记录 |
| B · 事务堆 / COW overlay（store-passing 的聚焦子集） | 保留 JS 词法变量（现有 snapshot/join 继续管词法绑定）；把**可变堆状态**（对象/数组/函数 expando/类实例/集合/侧表）纳入事务：fork 每臂起 overlay/undo log，写先记录基线/臂差异，臂尾回滚，双/多臂按位置 `joinAbs` 后原子提交 | 主要落在 `exec/runtime` 的写原语与可变侧表；复用现有 `collections.ts` 的 `pushCollectionArm/popCollectionArm/endCollectionFork` 模式；转译侧可逐步删 `$copy`/写集分析 | 解决非词法变异而无需静态追踪；天然处理别名/参数/`this`/回调；可顺带把 `$copy` 变成按需 COW，清 ABS-17 残余；只对写路径付成本 | 必须给**所有**可变写入建屏障（含形状替换/侧表写）；嵌套 fork/loop/switch/generator 事务层要统一；侧表语义要分类；仍是 M–XL 工程量 | **推荐路径**；分阶段、每阶段可回归 |
| C · 继续静态写集 + 扩大 fail-closed | 扩展静态分析覆盖更多被调/别名；未覆盖直接 `NudoUnsupportedError` | 小到中（转译分析继续长） | 短期止血，无内核风险 | 动态/回调/参数/`this` 本质上不可静态穷尽；每个新覆盖形态都要测试与访问器/遮蔽补丁；错误降级会让真实包大量不可分析 | 只作为 B 落地前的兜底，不作为终态 |

### 3.1 为什么经典 store-passing 不是当前最优

1. **单引擎/宿主 JS 控制流是性能与语义基础**：`new Function` + JS 词法变量让 V8 承担
   控制流/栈/闭包；显式 env/store 会让每次读写变成运行时调用与 Map 查找，冷/暖性能指标
   （dist time-to-green、watch 编辑、OSS 真实包）需要重新建立基线，且很可能先退化。
2. **`Abs` 身份是侧表协议**：63 个 `WeakMap` 侧表与 live 视图、in-place 写入耦合；
   全量不可变表示等于重做 `Abs` 表示与所有消费者，属于“另立内核”级别，不是局部优化。
3. **问题边界其实小于全核**：当前已经靠 snapshot/join 处理了纯词法变量写；缺口集中在
   **堆/对象状态**与动态调用路径。事务堆正好覆盖这一层，且和已有 collection arm overlay
   同构。

## 4. 推荐模型 B：事务堆 / 写屏障 + 按需 COW

### 4.1 语义定义

把可变状态看成逻辑位置（location）：

- `Abs` 根状态：`shape / term / pred / conf / facets`；
- 容器内容：obj `slots/index/open`、tuple `elements/rest/holes`、arr `element`、fn
  expando `slots/impl`、brand inner/proto、sum members、eff promise inner/rejected/unsettled；
- 语义侧表：accessor 表、propFlags、invariants、class/proto/brand 表、match-iter
  元素/延迟异常/drain 表、live-copy roots、fresh-instance/identity 标记等；
- 词法作用域变量（JS closure bindings）：**继续由转译侧 snapshot/join 管理**；仅当未来
  需要彻底去掉静态写集分析/访问器时，再考虑把闭包绑定 cell 化（见 §5 Phase 4）。

fork 执行协议：

```
基线 B（当前 store）
beginFork()
  pushArm(arm0)      // 臂内读：overlay ∪ B；写：记录 old value，更新 overlay/可见视图
  run arm0
  arm0Diff = popArm() // 生成臂终态 diff；回滚可见状态到 B
  pushArm(arm1)
  run arm1
  arm1Diff = popArm()
  rollback to B
mergeArms([arm0Diff, arm1Diff, implicitElseDiff]) // 按 location joinAbs；纯写/删除/缺席 arm 计数
commit(merged)      // 原子应用到 store
```

- **未写入的位置零拷贝、零 diff**；只对写过的节点复制/记录（COW），大对象图在只读/单臂
  写时不需要全量 `$copy`。
- **读-写自洽**：臂内读必须看到本臂 overlay，不能看到兄弟臂写；嵌套 fork 的 overlay
  叠在外层 arm overlay 上（`nested` 判定同 `collection.ts`）。
- **合并规则**：
  - 数值/形状字段：`joinAbs` + 现有 loop/fork 宽化规则；
  - 键存在性：某臂写/删除/未写 → 键可能缺席时按现有 `maybeAbsent`/open 语义放宽；
  - 不可变 side table（如函数 impl 只读映射）：可共享；可变 side table 走同一
    overlay/事务或从 `Abs` 字段重建；缓存型 WeakMap 可不参与事务（读缓存可丢弃/按内容
    键，不影响值语义）。
- **词法动态写**：没有访问器的动态写仍然 fail-closed（现有 `fork-dynamic-callee` /
  `fork-callee-shadowed`），因为 JS 闭包变量没有位置句柄；这不阻塞堆隔离的收益。
- **值域/诊断保真**：事务的 merge 必须复用现有 `joinAbs`/`maybeAbsent`/conf 规则，
  不新建第二套类型语义；发射产物/dts/check 签名不得回退。

### 4.2 与现有实现的可复用点

- `collections.ts` 已实现 per-arm overlay（`pushCollectionArm` / `popCollectionArm` /
  `endCollectionFork`，含嵌套 arm commit、臂计数、join）。这是模型 B 的直接原型；
  把它提升为通用 `HeapTransaction`（集合表是其中一个 store 分区）即可避免第二套机制。
- 运行时已有集中写入口的子集：`setSlot`、`$set`、`$idxSet`、数组 mutator、`writeInPlace` /
  `noteInPlaceWrite`、`clearStaleTermPred`、invariant/accessor 迁移链；先把这些收敛为
  统一 `recordHeapWrite(target, field, before)` 屏障，再逐步补齐直接赋值点。
- fork 运行时 `$fork` 已有 `pushCollectionArm`、`withAbstractForkArm`、arm 列表与
  `endCollectionFork` 生命周期，可直接扩展为通用事务生命周期；`$switch`/`$for`/pack 点
  可复用同一事务协议。
- `$copy` 目前用于 fork/switch/generator 快照；事务就位后，堆快照可改为“只记录基线引用
  + 按写 COW”，`$copy` 仍保留给语义上确实需要独立副本的调用点（如 generator capture
  的时间轴），二者可并存过渡。

### 4.3 必须解决的工程难点

1. **写屏障覆盖率**：审计并收口 `Abs` 根字段直接写（110 处）、`.shape =`（31 处）、
   `setSlot`（57 处）以及集合/内建 mutator 的就地写。漏一处的后果是静默 wrong-exact，
   必须有“写点审计 + 源码门禁 + 突变测试”兜底。
2. **侧表分类**：63 个 `WeakMap` 侧表按语义分三类：
   - 值语义/可变（accessor、propFlags、invariants、match-iter 表、class/proto 身份等）→
     事务化或迁入 shape/facets；
   - 身份/新鲜实例标记 → 事务化或稳定 location id；
   - 纯缓存（abs key/oracle/format memo 等）→ 不入事务，按键/内容可重建。
3. **live 视图与身份**：`$syncLive`、promise live shape、generator trigger、Proxy/类
   实例在副本/事务回滚后的身份连续性；事务提交必须原地更新根身份（不能换对象导致
   live 引用读旧值），或显式提供 redirect 表。
4. **性能**：事务写屏障在无 fork 的常规路径应零成本（`transactionDepth === 0` 快速返回）；
   arm 内只记录首个写的基线（undo log）或按节点 COW。需要建立微基准与 ABS-17 复核：
   目标 so far 是消除非词法隔离缺口 + 把 ABS-17 的深拷贝分配降下来，不以牺牲普通路径
   为代价。
5. **控制流/副作用栈**：`phi`、`throwExits`、`loopExits`、`may-throw` 帧、`yield` 收集
   已有独立栈/overlay；事务提交时机必须与 `settleForkArms`、异常退出（`NudoThrow`/
   `NudoReturn`/loop signal）及 generator 挂起/唤醒对齐，不能出现“臂 diff 已提交但
   异常退出路径回滚不一致”。

## 5. 分阶段落地计划（每阶段独立门禁）

**Phase 0 · 写点清单与事务骨架（零行为变化）** — **已落地（2026-12-17；写点清单
见 [`heap-write-inventory.md`](./heap-write-inventory.md) 与
`scripts/check-heap-write-points.mjs`，写屏障审计仍待补齐）**
- 建立 `HeapTransaction` 接口（begin/arm/commit/merge/rollback + 嵌套深度）与
  collection overlay 适配；空事务/无 fork 路径零分配。
- 产出可机审的“可变写点清单”（`setSlot`/`shape=`/根字段写/内建 mutator/侧表写），
  给现有 `noteInPlaceWrite` 类钩子补统一屏障入口。
- 验收：现有 fork/switch/loop/generator/collection 测试全绿；事务空跑不影响输出。

**Phase 1 · fork 臂堆事务** — **已落地（2026-12-17；`$fork`/`$switch` 臂事务 +
collection overlay 对齐；回归见 `fork-heap-isolation.test.ts` / `heap-transaction.test.ts`；
残余覆盖边界见 §1.1）**
- 仅对堆/对象/数组/函数 expando/集合/类实例写启用事务；词法绑定 snapshot/join 保留。
- 在 `$fork` / `$switch` / 短路 / 三元 / 可选链臂统一接事务；对象/数组/Map/Set 写
  走 overlay；嵌套 fork 回滚/提交对齐。
- 增加非词法变异回归：形参对象写、`this` 对象写、对象别名、多级成员链、回调写、
  类实例方法写、Map/Set 容器写、条件写与删除；用 native 差分 + 现有
  `fork-join-bindings`/`fork-arm-thunk-shared`/`eval-loop-*` 回归。
- 验收：新增形态零 wrong-exact；词法 fail-closed 策略不变；普通路径无回归。

**Phase 2 · 事务化循环/generator 快照与 COW 替换 `$copy` 热路径** — **已落地（2026-12-17；详见 §1.2）**
- fork/switch 基线/臂恢复改为浅引用 + heap transaction；循环 pack / 生成器
  capture 改为 `$snap` 惰性写时复制；restore/unpack 在活绑定边界保留 `$copy`。
- 对照 ABS-17 病态夹具：本机 N=200 约 636ms/266MiB → 354–363ms/218–226MiB
  （与 calls.ts/run.ts 实参快照优化共同贡献）；OSS 真实包基准未在本阶段全跑。
- 验收：`fork-*`、switch、loop、generator、collection、copy、heap 定向回归
  与 lint/依赖门禁通过；新增 `fork-snapshot-cow.test.ts`。

**Phase 3 · 缩减静态写集分析与 fail-closed 面** — **已落地（2026-12-17；详见 §1.3）**
- fork/switch/条件/短路/可选链改用 `collectFreeAssignedNamesLexical`：只收词法
  闭包绑定赋值/更新，成员链根与有状态方法接收者不再进快照槽、callee 展开、
  `forkAccessors` 候选或 alias 槽；循环 pack/unpack、generator 捕获/恢复、setter
  别名回收保留 full 写集 + alias 展开。
- 逃逸写者捕获分析改用 lexical 口径；动态/不可追踪被调写捕获词法绑定仍
  fail-closed（`fork-callee-shadowed` / `fork-dynamic-callee` / `fork-callee-budget`
  不放松）。
- host function prototype/expando 写落稳定 facade Abs（`$set`/`$del` 返回
  facade 供根重绑，facade 经 `markHeapShared` 纳入 heap transaction 基线/回滚/
  合并），brand inner 写/删改就地；可选 delete 与隐式 else 守卫移除不必要的根
  重绑槽。模块 import 绑定成员写经 `forkMemberRootNames` 仍保留快照以隔离共享
  模块值；`invokePropertyValue` 支持可调用 union 属性值派发。
- 更新 `limitations.md` / 根因计划 / 本文档状态与残余；保留旧测试作为回归锚并
  校准过时断言；新增 `fork-lexical-write-set.test.ts`。残余：单层成员逻辑
  赋值 `||=`/`??=` 仍需类型窄化根槽、共享 import 根成员写保留绑定快照、循环/
  生成器/setter 仍 full。Phase 4 未做。

**Phase 4（可选，仅当 Phase 1–3 证明需要）· 词法绑定 store cell 化** — **未做**
- 将闭包可变绑定 cell 化（env map），消除 `fork-callee-shadowed`/`fork-dynamic-callee`
  并对齐经典 store-passing；这是最后一步，不是前置条件。

## 6. 结论与建议

- **不建议**当前直接把整个求值器重写成经典全量 store-passing：改动跨转译器、运行时、
  `Abs` 表示/侧表与性能基线，属于另立内核级别，当前项目主线还有更便宜的收益。
- **建议采用模型 B（事务堆 / COW overlay）**作为“store-passing 的务实子集”：
  它直接补上 fork 非词法变异这一 soundness 缺口，复用 `collections.ts` 现有 arm
  overlay 的设计，并和 ABS-17 `$copy` 优化天然合流。
- Phase 0–1（写屏障 + fork 臂事务）、Phase 2（fork/switch 浅引用 + 循环/
  生成器惰性 COW）与 Phase 3（静态写集收窄到词法闭包绑定）已落地，用定向回归
  证明零 wrong-exact；Phase 4（可选词法绑定 cell 化）未做；若后续性能/Side-table
  限制突破，再评估 Phase 4 的完整 store-passing。

# Store-passing / 事务堆求值模型评估（fork 臂隔离）

> 状态：**模型 B Phase 0–3（2026-12-17）+ 2026-12-25 store-passing kernel 重写（已并入 main、默认开启）：显式 per-scope EvalStore 拥有 heap/collection/iterator/generator 事务状态，捕获可变词法绑定默认 cell 化（含 classic `for`/`for (var …)`、`for-of/in` 头与赋值左值、`for(var …)` 头、catch、host 导出），生成器快照支持 cell；直 `eval`/`with`、未覆盖绑定与 ESM target 导出仍走 fail-closed。** 模块级可变侧表由 `scripts/heap-side-table-classifications.json` + `heap-side-table-audit.test.ts` 机审分类。仍不改 `kernel-merge.md` 的单引擎纪律；后续硬化与残余见 §8–§10。§1–§7 中「默认关闭 / 暂缓」为 2026-12-17～20 的评估历史，现行状态见 §8/§10 与 [`limitations.md`](./limitations.md) 的 Phase 4 行。
> 关联：[`kernel-merge.md`](./kernel-merge.md)、[`evaluation.md`](./evaluation.md)、
> [`limitations.md`](./limitations.md)、[`heap-write-inventory.md`](./heap-write-inventory.md)、
> [`plans/2026-12-24-open-tasks-reapproval.md`](./plans/2026-12-24-open-tasks-reapproval.md)（fork 残余 B5/B7）。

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
见 §1.2 / §1.3；Phase 4 评估见 §1.4（2026-12-25 起已默认开启，见 §8/§10）。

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

### 已注册侧表 codec（32 项 / 19 个 owner 模块）

| 模块 | codec | 合并口径 |
|---|---|---|
| `abs-fn.ts` | `fn-impl`、`fn-type-predicate` | `fn-impl` 各臂一致取之，否则回落 baseline（`merged` 非 fn 时为缺席）；`fn-type-predicate` 单调身份元数据随快照视图迁移 |
| `accessors.ts` | `accessors` | `fromMergedAlways`：由 `joinAbs` 后的访问器表决定 |
| `builtins/ctor.ts` | `builtin-ctor-identity`、`proto-brand-spec` | 单调身份元数据（原型 brand→绑定规格）随快照视图迁移 |
| `builtins/invariants.ts` | `invariants` | 自定义 merge（ext 状态取最严；flags 同/arm 否则保守回落） |
| `class-mark.ts` | `class-mark` | 默认相等合并 |
| `exec/runtime/containers/member.ts` | `gen-proto`、`array-expando` | `gen-proto` 单调身份映射；`array-expando` 默认相等合并（深拷贝 Map） |
| `exec/runtime/members.ts` | `replaced-proto` | 默认相等合并 |
| `exec/runtime/url-live.ts` | `url-parent` | 默认相等合并（`URLSearchParams` → 父 `URL` 绑定） |
| `exec/super-access.ts` | `super-called-marks`、`pending-super-marks` | `noteHeapWrite` + Set 快照/恢复；分歧臂回落 baseline（构造期路径敏感限制见 [`heap-write-inventory.md`](./heap-write-inventory.md) §6.2） |
| `key/instance-id.ts` | `fresh-instance-id`、`external-source` | 默认相等合并 |
| `key/symbol-id.ts` | `symbol-meta` | symbol id/description/abstract-key 元数据随快照视图迁移 |
| `len-sharing.ts` | `domain-shared` | 域共享标记单调身份元数据 |
| `state/class-registry.ts` | `class-spec`、`array-subclass-bridged`、`fn-parent-name`、`known-empty-instance-ctor`、`fn-proto`、`fn-proto-obj` | 类规格/回调身份与原型驻留；`array-subclass-bridged` 随原型槽回滚 |
| `objects.ts` | `null-proto`、`proto-table`、`instance-proto-table`、`user-fn-slot-owners` | 默认相等合并 |
| `state/match-iter.ts` | `match-iter` | 自定义 `equal`/`merge`：打包 match/template/user-iter/generator drain/deferred/replay/trigger/proxy 表；数组深拷贝，deferred 浅结构深拷贝并保守合并，闭包视图按引用 |
| `state/iter-transaction.ts` | `iter-fork-state` | 迭代器/生成器 fork 记录映射（消费基线的注册侧） |
| `state/promise-side.ts` | `promise-pending-waiters` | pending 态 + waiter 列表；同臂一致精确，分歧按回调身份并集（不丢 waiter，不误判 settled） |
| `state/gen-suspend-side.ts` | `gen-suspend-tables` | 生成器挂起帧：clone timeline 与 `pre` 事前快照、按挂起点 join/禁用不安全重放；iter-managed 帧保留迭代事务结果 |
| `state/iter-meta.ts` | `iter-meta` | 迭代器元数据：exactLen/rest/abstractSeqElem；分歧 fail-closed 到 unknown-length 保守域 |

`heap-transaction.ts` 在模块加载时 import 上述 owner（含 `state/match-iter.ts`、
`state/promise-side.ts`、`state/gen-suspend-side.ts`、`exec/super-access.ts`
与 `exec/runtime/url-live.ts`）以触发注册；`iter-meta` 经 `match-iter.ts` 的既有
导入链注册。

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

- **侧表覆盖为 32 项 codec / 19 个 owner 模块（2026-12-25 复核后）**：
  - 已迁移：`builtins/promise.ts` 的 `pendingPromiseWaiters`（`state/promise-side.ts`）、
    `exec/runtime/async.ts` 的 `genSuspendTables`（`state/gen-suspend-side.ts`）、
    `builtins/error/iterator.ts` 的 `exactLenTables` / `restTables` /
    `abstractSeqElemTables`（`state/iter-meta.ts`）、`abs-fn.ts` 的 `fnTypePredicates`
    （`fn-type-predicate`）；`match-iter` 现在对 closure-backed
    `GenIterView`/`genReplay`/`genTrigger` 与用户 iterable 走保守 guard/合并，
    `genDeferred` 深拷贝副作用时间轴；`iter-fork-state` 记录映射也注册 codec。
  - 未注册且保留在事务外的表已逐项分类到
    `scripts/heap-side-table-classifications.json`（`heap-side-table-audit.test.ts`
    强制新模块级 WeakMap/WeakSet/可变 Map/Set 必须先分类）：身份/元数据表
    （`state/class-registry` 及 `builtins/ctor` 的已登记项、`key/symbol-id`、
    `len-sharing`、`exec/runtime/containers/member` 的 `classMethodValues`、
    `exec/class/facets` 的 bind 构造 facet）、事务内部表
    （`exec/runtime/containers/obj` 的 live-root、collection overlay、EvalStore
    簿记）与纯缓存/会话表；`genProtoByFn` 已由 `gen-proto` codec 覆盖。
  - **残余 OPAQUE/宿主边界**：用户 iterator 的直接 `.next()` / 任意宿主闭包状态
    仍是一般 host-closure 隔离边界（经 `userIteratorFn`/spread/for-of/`yield*`
    路径已对 fork arm fail-closed）；Promise 微任务队列本身仍是进程全局，arm 中
    `flushPromiseWaiters` 会即时排微任务（heap side 表状态已恢复/合并正确，但已排
    队列回调不事务化）。Map/Set 表和 `collections.ts` 仍走独立 collection overlay；
    纯缓存/身份/会话表按设计不入事务。未注册/OPAQUE 侧表不能宣称已被 fork 隔离。
- **写屏障/出生标记本轮已收尾，但扫描器仍是报告型审计工具**：
  `scripts/check-heap-write-points.mjs` 对新建对象、缓存、不可变派生与真实共享
  写点的行级启发式分类仍需人工复核；扫描器输出不等于“全部路径已隔离”的证明。
  未列入已接线入口且经人工判定为共享写点的分支仍需补 `noteHeapWrite`。
- **仍非全量经典 store-passing（模型 A）**：词法变量由转译侧 lowering 到
  cell-backed 位置并保留 snapshot/join（2026-12-25 起默认开启，见 §8/§10）；
  未覆盖词法写仍走 `fork-dynamic-callee` / `fork-callee-shadowed` /
  `fork-callee-budget` fail-closed；逃逸臂值仍走 `$copy` 深拷贝（Phase 2 保留了这一项，
  ABS-17 残余路径精度边界见 §1.2）。
- **Phase 2/3/4 均已落地**：Phase 2（fork/switch 浅引用 + 事务、循环
  pack / 生成器 capture 惰性 COW）见 §1.2；Phase 3（收窄 `scopeFns`/访问器槽/
  `$copy` 静态写集，动态词法写 fail-closed 须保留）见 §1.3；Phase 4（词法绑定
  cell 化）2026-12-25 起默认开启，残余见 §8/§10。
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
  - 侧表覆盖边界（§1.1）与写屏障审计仍是报告型；Phase 3 已落地（§1.3），Phase 4 已于 2026-12-25 默认开启（§8/§10）。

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
    不是单一写集；侧表覆盖（§1.1）与写屏障审计仍是报告型；Phase 4 评估暂缓（§1.4，历史；2026-12-25 起已默认开启，见 §8/§10）。

## 1.4 Phase 4 词法绑定 cell 化评估与残余边界处理（2026-12-17）

> 2026-12-25 更新：Phase 4 已默认开启并扩展至 §8/§10；以下 §1.4 的「暂缓/不做/默认关闭」为 2026-12-17～20 评估历史记录。

### 1.4.1 结论：**2026-12-17 暂缓（NO for now）**

Phase 4（把闭包可变绑定迁入显式 env/cell）当时**不做**；后续于 2026-12-25 默认开启（见 §8/§10）。当时主要依据：

- **改写面是全转译器级**：声明（`let/const/var`、var 提升）、参数/解构/默认值、
  函数与类声明/表达式、catch、for/for-of/for-in（每轮 let cell）、import/live
  binding、`this`/`arguments` 槽、解构写回都要改成 cell 读写；读点集中
  `expr/atom.ts`、调用位 `expr/call.ts`、成员根 `member-path.ts`，写点分散
  `expr/assignment.ts`、`expr/operators.ts`、`emit.ts`、`loop-stmt.ts`、
  `try-stmt.ts`、`statement.ts`、`class-emit.ts`、`expr/object.ts`。不是局部补丁。
- **事务可复用但成本落在所有路径**：若 cell 用稳定 Abs 对象，可复用
  `noteHeapWrite` / heap transaction baseline/rollback/`joinAbs`；但每次读从宿主
  裸变量变成对象/helper 间接访问，每次写要过屏障；且 arm 内首次创建的 cell 有
  `birth > startSeq` 会被当 arm-private，逃逸闭包 env/cells 不在 `$copy` 的 Abs
  图内——这是 cell 化新增的 soundness 边界，不能直接删掉 fail-closed。
- **直接 `eval` 仍无法由 cell 化消除**：`eval` 目前未编译、直接折 `unknown`；
  `fork-dynamic-callee:eval` 仍需保留，除非做 env/cell 解释器。
- **真实收益缺少证据（2026-12-18 已量化）**：新增
  `algebra/diagnostics/unsupported-reason-stats.ts` 与
  `scripts/scan-unsupported-reasons.ts`（`pnpm run stats:unsupported`），并以
  `pnpm run stats:unsupported:check` 对
  `scripts/unsupported-reasons-baseline.json` 做棘轮门禁。默认语料 10 包 /
  61 文件：0 check error、0 fallback；声明边界 owner 精确化消除 `p-limit`
  的 `fork-callee-shadowed` 后，剩余 **3 条 `nudo:unsupported-syntax` warning /
  9 local events**，均为 `fork-dynamic-callee`：`debug/src/common.js` 2 条
  （6 events：`logFn.apply(self,args)`、`createDebug.init(debug)`）、
  `p-limit/index.js` 1 条（3 events：`queue.dequeue().reject(abortError)`）。
  这 3 处经最小复现确认为当前模型下真实的动态被调 fail-closed，而非可低价
  修复的误报；其余 59 个扫描文件无 unsupported 事件。
- **扩展真实包抽样（2026-12-18，临时语料）**：同一 stats 命令额外扫描已安装的
  `semver`（40 文件）、`tsup`（12）、`yargs`（20）、`typescript`（7），共
  79 文件：0 check error / 0 fallback，**77 warnings / 1041 local events**（全部
  `fork-dynamic-callee`）；按文件：`tsup` 4/12 文件 57 warnings、`yargs`
  3/20 文件 20 warnings（另有 `yargs-factory.js` 2 events、0 warning）、
  `typescript` 2/7 文件 336 events 但 0 warning、`semver` 0。合并默认语料为
  140 文件、**80 warnings（9 文件）/ 1050 local events（12 文件受影响）**、
  0 fallback。打包型 CLI/构建工具（`tsup`、`yargs`）
  命中显著，说明 `fork-dynamic-callee` 不只存在于极小边缘包；受影响函数级
  抽样见下条。该抽样不纳入默认 gate 基线；命令：
  `pnpm exec tsx scripts/scan-unsupported-reasons.ts --json semver tsup yargs typescript`。
- **入口级抽样（2026-12-18，checkSource warningFn）**：`tsup` 受影响函数含
  `_optionalChain`、`loadJson`、`loadTsupConfig`、`loadPkg`、`colorize`、
  `makeLabel`、`log`、`setup`、`renderChunk`、`buildAll`、`startWatcher` 等；
  `yargs` 含 `applyExtends`、`checkForCircularExtends`、`nonOptionCount`、
  `positionalCount`、`requiredArguments`、`unknownArguments`、`unknownCommands`、
  `recommendCommands`、`fail`、`help`、`filterHiddenOptions` 等（均为声明级
  `unknown` 降级而非仅私有死代码；脚本输出已附 `warningFns` 字段以可复现）。
  这说明触发条件 1 的入口级信号已经出现；本轮在 `cellPrototype` flag 原型上
  继续扩展覆盖边界（解构、复杂形参、`for-of/in` 循环头、非导出模块级绑定），
  并据此做正式 Phase 4 决策：**原型已能把默认+扩展 140 文件语料中的
  `fork-dynamic-callee` warning/event 全部清零，但正式全量 Phase 4 仍不推进**
  （理由见 §1.4.1 末尾）。
- **入口级收益抽样（2026-12-18 复核，可复现脚本）**：新增
  `scripts/sample-entry-precision.ts`（`pnpm run stats:entry-precision`；
  `--out` 写 JSON、`--compare` 对 flag 关快照逐入口 diff、`--modules` 可选
  构建 import 模块图，默认深度 4）。按 `report.signatures` 的 `entry:true`
  统计 `entrySignatures` / `entryUnknown`（真 unknown 或 `never`）/
  `entryImprecise`（再加 opaque/partial）。复核中发现并修复两项口径/实现问题：
  - **早退函数边界缺失（引擎缺陷，与 flag 无关）**：类方法、静态方法、构造器、
    类/对象访问器是裸闭包，未包 `callAtFunctionBoundary`。方法体内早退
    （`if (c) return x;`）发射的 `$loopReturn` 会越过方法边界直接结束调用方：
    `new C().m(k) + "z"` 在 flag 关时返回 `"x"` 而原生是 `"xz"`（wrong-exact），
    单臂早退还会推进调用方 loop-exits；签名泛化桥 `$invoke` 收到未吸收的
    NudoReturn 则把带分支的类方法签名折成 unknown opaque。修复：
    `exec/class/declare.ts` 在 `$class` 规格拷贝统一给 ctor/methods/
    staticMethods/accessors/staticAccessors 包 `wrapFunctionBoundary`
    （`state/host-bridge.ts`，原函数弱缓存、join/迁移不重复包）；
    `accessors.ts` 的 `$objAccessor` 同口径包装，原始侧表下沉到叶子
    `state/accessor-table.ts` 避免 accessors↔objects 环。`method-early-return.test.ts`
    新增类/静态方法、对象/类 getter 表达式、构造器早退与类方法/访问器签名
    回归（13 tests 通过），并修掉 yargs-factory 大量分支方法 opaque。
  - **抽样缺模块图会低估入口精度**：`checkSource` 未传 `modules` 时，引用导入名
    （如 `argsert`、`applyExtends`）的函数在泛化门 `unresolvableImports` 处关闭
    B 求值，整类入口退 opaque unknown。脚本 `--modules`（`evalAbsModuleGraph`）
    补上相对 import 导出表后入口接近 CLI/SERVICE 口径；旧的无模块 121 入口
    94→89 数字作废，以下为复核结果：
  - **默认语料（61 文件，无模块图，`NUDO_CELL_PROTOTYPE=0/1`）**：
    warnings 3→0；230 个入口签名，`entryUnknown` **65→64**，
    `entryImprecise` **74→73**，changed 2 / improved 1 / regressed 0：
    `p-limit.limitFunction` `never` → `(...arguments_) => promise<unknown>`；
    `p-limit.pLimit` 仅 `throws` 由占位 `Error` 变 `TypeError`。
  - **模块图样本（`debug p-limit yargs`，25 文件，`--modules --modules-depth=4`，
    脚本 `--out/--compare` 口径）**：warnings **23→0**；170 个入口，
    `entryUnknown` **44→41**，`entryImprecise` **57→53**，changed 9 /
    improved 5 / regressed 0：`p-limit` 的 `pLimit` 与 `limitFunction` 均
    `never`→函数形状；`yargs` `validation` 的 `nonOptionCount`/
    `positionalCount`/`unknownArguments` 等未知方法槽全部变成具体函数类型、
    `usage` 的 `fail`/`help`/`deferY18nLookup` 等未知槽去掉（imprecise→exact）、
    `applyExtends` unknown→`{}`（opaque sum）；`debug` `setup` 保持形状；
    `yargs-factory` 87 个入口在模块图下有 **21 个 unknown**（无图时因导入门
    是 72 个），其中 17 条 `nudo:unknown-inference` 都是私有 `WeakMap` 字段
    getter/method（`getDetectLocale`/`getOptions`/`getStrict` 等，`__classPrivateFieldGet`
    依赖未建模的 WeakMap 存取），另 `coerce`/`option`/`options`/
    `getInternalMethods` 仍 opaque unknown——均与 `fork-dynamic-callee` 无关。
  - **tsup 受影响块（per-file 模块图抽样）**：`chunk-TWFEYLU4` 入口 unknown
    12→11（`debouncePromise` unknown→`(...args) => undefined`），
    `chunk-VGC3FXLU` 4→2（`loadTsupConfig`→`promise<{path,data}|{}>`、
    `loadPkg`→`promise<unknown|{}>`）；`tsup rollup.js` 43 条 warning 所在
    文件 0 个入口签名；主入口 `build` 返回仍 `promise<undefined>`、仅 throws
    变宽（`Error`→`Error|TypeError|unknown`）。`--modules` 对含大型裸依赖的
    打包产物（`tsup/dist/index.js`）仍可能 OOM，只建议小组件包/抽样使用。
  - **p-limit 直接调用样本**：`runTranspiled` 载入 `yocto-queue` + `p-limit`
    后调用 `default`/`limitFunction`，flag off 均为 `never #exact` 且
    `unsupported=[fork-dynamic-callee]`；flag on 为函数形状、`unsupported=[]`，
    `throws` 由 `ReferenceError|TypeError` 收敛为 `never`/`TypeError`。
  - **无模块图 / 模块图入口复核（2026-12-18 续作）**：
    - 新增的 `WeakMap` 身份条目表（`collections.ts`）按 Abs 引用身份处理
      构造条目与 `set/get/has/delete`；抽象/代表构造保留 `cardinalityUnknown`，
      抽象键写入走 shadow。`bridge-instance.ts` 的裸实例（构造器桥失败兜底）
      标 `domainShared`；`collections.ts` 对内部 unknown 的 opaque brand 键
      保守查询，避免构造器桥失败时 `w.has(this)` 折 exact false 使
      `__classPrivateFieldGet` 假抛 TypeError、类方法签名退 `never`。
    - `$class` 计算键折叠与 `$invokeKey` 接入 `symbolSlotKeyOf`：用户符号
      `Symbol("k")` / `Symbol.for("k")` 折内部槽键 `@@sym#<身份 id>`，类方法
      `[k]()` / `this[k]()` 可按槽键派发（此前方法被丢弃、调用恒 unknown，
      是 `yargs-factory` 构造器桥失败的直接原因之一）。
    - `check.ts` 对入口表中非可调用的 CJS 别名槽（`cjs-slot` + Identifier，
      如 `exports.version = version`）静默跳过，不再误报 `nudo:no-signature`。
    - 模块图样本 `debug p-limit yargs`（25 文件、flag 关）复核：
      `entryUnknown` **44→42**、`entryImprecise` **57→55**；`yargs-factory`
      87 入口下 `entryUnknown` **21→19**（无模块图下 `yargs-factory` 的 7 条
      私有字段 `unknown-inference` 降至 1 条，剩余为动态 `middleware`）。
    - 默认+扩展 140 文件全量 warning triage（无模块图）：`unsupported-syntax`
      80、`unknown-inference` **40**（semver 26、debug 3、lodash 3、tsup 3、
      yargs 3、commander 2）、`no-signature` **3→1**（仅剩 tsup
      `PrettyError` 类表达式导出 CJS 槽无法泛化；旧 `version`/`__require` 两条
      非可调用 `cjs-slot` 误报已消）。剩余 unknown 主因是动态
      host/require/`new Function`/未建模 host env（模块图可消掉部分导入类，
      如 lodash `_arrayLikeKeys`、commander `_getHelpOption`），而非
      `fork-dynamic-callee`。
  - 结论：修正口径与边界后，cell 原型在 p-limit 两个入口、yargs validation/
    usage/applyExtends 等具体入口上有真实形状收益（样本 improved 5/170 = 2.9%
    全量，warning 文件内显著更高），且与 cell 无关的类/访问器边界修复本身即
    提升所有带早退的类入口；`WeakMap`/用户 symbol 修复进一步收掉 yargs
    `yargs-factory` 的私有字段入口未知与 CJS 非函数导出误报。但剩余最大块
    （semver 26 / debug 3 / lodash 3 / tsup 3 / yargs 3 unknown-inference 等）
    是动态 host/require/`new Function`、未建模 host env 与少量类表达式导出
    泛化，`fork-dynamic-callee` 并非当前主要入口未知来源。正式全量 Phase 4
    仍不推进（覆盖与性能预算不足以默认开启），保留 flag 默认关闭并仅按需/按
    文件考虑；后续优先项是 host/require/动态函数与剩余 `PrettyError` 类表达式
    导出归因，而非继续扩张 cell 原型覆盖。

**重新评估触发条件**（任一满足再开 Phase 4）：

1. 对真实包/差分语料按 reason 统计后，确认 `fork-dynamic-callee` /
   `fork-callee-shadowed` / `fork-callee-budget` 命中导致关键入口持续 `unknown`，
   且无法用访问器/局部静态收窄低成本解决；
2. 需要统一动态环境（direct eval 等）或要把 loop pack/unpack、generator
   capture/restore 的快照协议整体迁到 env/cell；
3. 单点 cell 原型（仅捕获可变 `let/var`，稳定 Abs cell + `noteHeapWrite`）通过
   native 差分、逃逸闭包/arm 内新建 cell 语义测试，且 `bench-fork`/OSS 性能与
   内存无不可接受回归。

**最小验证路线（先于正式 Phase 4）**：① **已做（2026-12-18）**：加 per-reason
诊断计数脚本与 CI 基线门禁（flag 关默认语料当前为 3 warnings / 9 local events /
0 fallback；扩展抽样 77 warnings / 1041 local events）；② **已做原型（2026-12-18）**：
`TranspileOptions.cellPrototype` / `RunTranspiledOptions.cellPrototype` /
`NUDO_CELL_PROTOTYPE=1`（默认关；2026-12-25 起默认开启，见 §8/§10）接入
`algebra/exec/transpile/cell-prototype.ts` 与 `algebra/exec/runtime/cell.ts`
（`$cellNew/$cellGet/$cellSet/$cellPostUpdateAdd/$cellPostUpdateSub`，稳定 Abs cell
+ 内部槽 + `noteHeapWrite`）。原型覆盖单函数/模块作用域内被捕获且可变、带静态
写点的绑定：简单/多声明符 `let/var`、模块级非导出 `let/var`（`var` 模块顶提升、
`let` 保留原声明 TDZ；导出绑定跳过）、简单与复杂形参（默认值/解构/rest，函数体
入口按归一化形参建 cell；参数表内回指该绑定的参数保守不 cell 化）、解构声明与
解构赋值目标（object/array/默认值/rest/嵌套/计算键，经 `emitDestructure` 的
`__nudoCellBind` 标记在逐项绑定原位置建 cell/写 cell，保持求值顺序）、
`for-of/in` 简单 `let` 头每轮在循环体入口建 cell、块/循环体 `let` 每轮新建、
嵌套 fork/switch、逃逸闭包/`copyEscapedForkArm`、对象 shorthand、算术复合赋值、
逻辑赋值（`||= &&= ??=`）与前后缀更新表达式；覆盖按绑定粒度降级。③ **已做
（2026-12-18）**：`cell-prototype.test.ts` **29 条**行为/边界测试（flag 关保持旧
fail-closed；flag 开把动态被调写入从 `fork-dynamic-callee` + `unknown` 变为
`5 | 0 #exact`；解构/复杂形参/循环头/模块级/更新/逻辑赋值/参数默认回指/
for-of-left/经典 for 头等边界均覆盖；未改写绑定仍保留 strict throw / analyze
unsupported 记录）。`NUDO_CELL_PROTOTYPE=1` 下 3 个 differential 语料文件（185
测试）通过；semantic-index/runtime-import-surface/public-api 回归 103 测试通过。
**语料结果（2026-12-18 本轮扩展后）**：flag 开默认 61 文件为 0 warning / 0 event
/ 0 fallback（原 3/9）；扩展 79 文件（semver/tsup/yargs/typescript）为 **0 warning
/ 0 event / 0 fallback**（原 77/1041；tsup/yargs 的 `fork-dynamic-callee` 降级全部
消失）；默认+扩展合计 140 文件 0 warning/0 event。flag 关基线未变（默认 3/9）。
**性能**（本轮热路径微基准，flag on/off）：无捕获/只读模块 `let` 文件 ~0.98–0.99x
（预扫写点过滤避免建索引/克隆）；捕获 `let` 1.21x；模块级可变 `let` 1.35x；
解构赋值 1.57x；复杂形参 1.56x；`for-of` 头 1.70x；运行时原语路径此前测得
~1.00–1.02x、基本持平。**未覆盖边界仍保留原 fail-closed**：经典
`for (let i = …; …; …)` 头、解构/模式 `for-of/in` 头、`for (x of …)` 赋值左值、
class/function/catch 声明绑定、导出模块绑定（live binding）、import 绑定、
`delete` 等未支持写/读取形态、同名重复 var/形参、直接 `eval`/`with`；同一
owner 中未改写绑定不阻塞其他可安全改写绑定，旧 fork-callee/shadowed 检查
原样保留，不能删除。**结论：不推进正式全量 Phase 4（NO for full Phase 4）**，
保留 `cellPrototype` flag 默认关闭（历史；2026-12-25 起默认开启，见 §8/§10）的实验性原型，理由：（a）flag 关默认门禁已
0 error/0 fallback 且仅 3 条 warning，生产路径没有迫使替换快照机制的故障；
（b）虽然原型能把 140 文件 warning/event 清零，但这是第二套整文件预扫/克隆/
降级路径，受影响文件热转译成本 1.2–1.7x，默认开启会给所有含捕获可变绑定的
模块付费；（c）剩余边界中经典 `for` 头每轮 env/update/continue、loop/generator
pack/unpack、direct eval 等需要运行时 env/cell 协议整体迁移，不满足触发条件 2，
也不适合用局部 AST 补丁硬塞；（d）正式 Phase 4 会与现有快照/写集机制长期并行
或大范围替换，需先完成剩余边界的完整环境模型、native 差分全量与性能预算。
后续若出现真实入口级 `unknown` 投诉，优先做**按需/函数级** cell 化或局部静态
收窄，而不是默认全量开启。
与 Phase 3 残余关系：单层 `o.a ||=`/`??=` 根槽可独立用 `inPlace` 窄化去掉；共享
import 根深拷贝不会自动消失；loop/generator/setter full 写集需重构运行时协议，
不是 cell 化自动收益。

**2026-12-20 `debug` 残余 adoption 分诊**（`nudo check --json --profile adoption
/tmp/nudo-adoption/debug`）：默认 16 warnings / 14 fn；`NUDO_CELL_PROTOTYPE=1`
只消掉 `common.js` 2 条 `unsupported-syntax`（`debug`/`createDebug` 的
`fork-dynamic-callee`），warning 16→14，且 `setup` 从 fail-closed
`may throw Error` 变为 `Object.keys(env)`（`env: any` 未约束）`may throw
TypeError`；browser/node 签名与 warning 不变。剩余 14 条归因：未约束入口形参 /
裸 `this`（`default(config)`、`formatArgs(args)`/`this.color`、`init(debug)`、
`setup(env)`，契约/守卫面）、capability 边界（`module` / `localStorage` / `tty`）、
以及环境模型未声明（debug 源无 `@nudo:env`：`browser.js useColors` 的
`navigator.userAgent` 落未建模宿主全局 ⇒ `.match`/`parseInt(m[1])` 记
`ToString may throw (Symbol)` + 返回 `unknown`；node `load`/`log` 的 `process`
/ `util` 为 `unknown`）。实测加 `/// @nudo:env web` 后 browser `useColors`
`parseInt` TypeError 与 `localStorage` capability warning 消失，仍有
`window: prim.unknown` / `document.documentElement: prim.unknown`（含 Electron
`window.process` 探测）造成的 `unknown`；加 `/// @nudo:env node` 后 `load`/`log`
转精确，`useColors` 仍因 capability-denied `tty` 保留 `unknown`。结论：这些残余
均非词法绑定 cell 化缺口，属诚实环境 / 能力 / 未约束入口边界；当时正式全量 Phase 4
继续暂缓，`cellPrototype` 保持默认关闭，不因 debug 残余改默认或触发条件（2026-12-25 起默认开启，见 §8/§10）。

### 1.4.2 残余边界评估与处理顺序

以下按已复现证据分级（2026-12-17 只读探针；未改仓库代码）：

| 级别 | 残余/边界 | 证据与现状 | 处理建议 |
|---|---|---|---|
| **P0（已修，2026-12-18）** | Fork 臂内消费共享迭代器/生成器的 OPAQUE 闭包状态 | `function* g(){yield 1;yield 2;} const it=g(); if(c){it.next();} return it.next().value;` 引擎给 `2 #exact`（native `1 \| 2`）；`[10,20].values()` 同形态给 `20 #exact`（native `10 \| 20`）。`heap-write-inventory.md` §4 已知 `GenIterView`/`genReplay`/`genTrigger`、`genSuspendTables`、`error/iterator` 闭包等只按引用捕获。 | **下一内核优先项**：把迭代器/生成器消费状态（游标/remaining `restTables`/`pendingPromiseWaiters`）建模为可事务 Abs 或注册带写屏障的 side table；若暂不能全量，至少在 fork 臂内检测共享迭代器消费并 fail-closed；补 native 差分测试。 |
| **P1（已修，2026-12-18；模块顶层 2026-12-27）** | 注入模块值经本地别名/形参间接成员写 | 直接 `import { box }` 根写因 `forkMemberRootNames` 深拷贝保持 `box` 初始 `{note:"init"}`；别名 `const p=box; if(c) p.meta.note="A"` 或 `function w(t){t.meta.note="A"}` 后 `box.meta.note` 被原地 join 成 `"A" \| "init"`（跨 run 污染共享单例）。 | 将 import 绑定名的别名/参数传递闭包纳入 fork 根写集（静态别名解析）或让 heap transaction 对 `isInjectedModuleValue` 目标做 detach/避免原地 commit；补 direct/alias/param/callback 回归。 |
| **P1（已修，2026-12-18）** | 宿主全局函数 `prototype` 写与宿主对象写 | 探针 `Array.prototype = {x:1}; return 1` 当前返回 `1 #exact` / `throws never`（原生 ESM strict 对不可写 `prototype` 应抛 TypeError；需确认严格模式口径）。`setHostMember` 对 `key === "prototype"` 在 `isHostGlobalFn` 判断前直接走 `hostFnPrototypeSet`；宿主全局 facade 为进程级缓存。 | 加 native 差分测试（`Array/Error.prototype`、宿主对象跨 run）；在 `hostFnPrototypeSet` 前先判 `isHostGlobalFn` 并按属性描述符 fail-closed/抛 TypeError；非词法宿主对象按 env/import 共享值审计。 |
| **P1（已修，2026-12-18）** | 未注册懒身份缓存 / OPAQUE 侧表 | `fnProtos`/`protoBrandByIdentity`/`genProtoByFn`/`classMethodValues` 首次在 arm 内创建 Abs 后写进全局 WeakMap（birth > startSeq 跳过事务）；`genSuspendTables`、`pendingPromiseWaiters`、`error/iterator` 迭代器游标无 codec；`heap-write-inventory.md` §4 已列。 | 先补 fork 臂内首访/消费差分测试；修复优先：注册 codec/写屏障，或 arm 内不持久化懒缓存；无法事务化的状态在 fork 臂越界消费时 fail-closed。（历史问题已于 2026-12-18 续作按 codec 迁移处理） |
| **P2（已修，2026-12-18）** | 单层 `o.a \|\|= x` / `o.a ??= x` 显式根槽 | `assignment.ts` 保留臂仍 `extraBindingNames: [rootName]` 并重绑根；`narrow.ts` 已有 `$removeMemberNullish/Falsy(..., true)` 原地路径（`predicates-typeguard.ts` 已用）。 | 改为 `keepOf` 原地窄化并去掉根槽；补 `const/let/param/this` 根、抽象臂 join、alias 可见性、无 `__fk0_o` 发射断言；低风险。 |
| **P2（已修，2026-12-18）** | `hostFnFacades` 死表、analyze/emit 分层防漂移 | `member.ts` 的 `hostFnFacades` 只写不读（实际缓存是 `hostFnAbsCache`）；`analyze-strip` 顶层 `if` full 保留堆副作用 vs emit lexical 定槽是有意分层。 | 删死表；加“if 堆写/词法写/被调写 + 顶层 for/while”矩阵测试和注释，不改行为。 |
| **接受（保留/记录）** | 直接 import 根深拷贝快照、loop/generator/setter full 写集 + `$copy`、`$copy` 公共 API、低风险 side table（`symbolMeta`/`domainShared`/`live*`/`builtinCtorByAbs`）、报告型写点扫描器 | Phase 2/3 语义理由：共享注入模块值不能原地 commit；循环/生成器需要退出 join/时间轴历史状态；`$copy` 仍被 escape/unpack/restore/arg snapshot 依赖。 | 不强行收窄；在代码/文档固定理由，后续新增写点按 `heap-write-inventory.md` §7 补 `noteHeapWrite`/`noteHeapBorn`/codec。 |

**2026-12-18 处理结果**：

- **P0 迭代器/生成器**：新增 `state/iter-transaction.ts`（fork/arm 栈、touch 前基线捕获/恢复、分歧合并、opaque 元素域），在 `$fork`/`$switch` 臂生命周期接线；generator eager/live、Array/Map/Set 迭代器、惰性 `map/filter/take/drop`、`.return()/.throw()`、嵌套 fork 与 deferred effects 均加 native 差分回归（`iter-fork-isolation.test.ts`）。悬停 host-generator 不可回滚时 fail-closed；后续 2026-12-18 已迁入 `pendingPromiseWaiters`/`genSuspendTables`/迭代器元数据 codec，并让 `yield*`/用户 iterable 分歧走 unknown-length/fail-closed 保守面（详见下方续作）。
- **P1 注入模块别名/形参**：`markInjectedModuleValue` 递归标记导出图；顶层 `callTranspiledExportFull` 用 heap write observer 对首次被写的注入节点做基线快照，调用结束（含抛错）原地恢复，结果若仍引用注入图则在恢复前 `$copy`。别名 / 形参 / 回调在同一调用内共享对象图，跨分析恢复初始基线；未采用易导致 const 初始化 RHS TDZ 的“全部根扩张”静态方案。**2026-12-27 模块顶层**：`runTranspiled` 模块体在 collector 作用域内包进同一 `runWithInjectedModuleIsolation`（正常返回 / 抛出 / SyntaxError 重试均恢复共享基线）；恢复前用多根路径复制（`isolateValuesFromInjected`，按本次实际写入目标、共享 memo 保别名/环，克隆的注入节点浅标记保留注入身份）重绑 import 绑定、顶层/嵌套块/循环头绑定与导出数据值；只读装载跳过扫描/拷贝保持共享身份，导出函数/值观察模块顶层写后状态。**2026-12-27 残余捕获形态**：class 静态字段/class 声明绑定（含嵌套块与导出类）、classic `for` 头（test/update/body thunk；cell 化头读写 cell 值槽）、`for-of/in` 解构头子名（含 cell 化与 `var` 解构）和 `catch` 形参（简单/解构/cell 化）均经同一 `$recordBindingAccessor`/`bindingWriters` 机制在恢复前重绑为本次已写目标的路径复制视图；未触及注入节点保持共享身份。剩余诚实边界：直接 `eval`/`with` 仍按既有 fail-closed 处理，非注入普通对象参数继续由 heap transaction 就地隔离。
- **P1 宿主全局 prototype / 懒缓存**：`Array/Function/...` 宿主构造器 `prototype` 按原生不可写描述符抛 strict TypeError（sloppy 静默），不再建 facade；`fnProtos`/`protoBrandByIdentity`/`protoBrandForSpec`/`genProtoByFn`/`classMethodValues` 首次 arm 内物化时 `markHeapShared` 纳入事务，`hostFnFacades` 死表删除。
- **P2 逻辑赋值 / 分层**：单层 `o.a ||= x` / `o.a ??= x` 保留臂改 `$removeMemberFalsy/Nullish(..., true)` 原地槽窄化，无根槽/`extraBindingNames`；`narrow.ts` 修 sum 维持原地成员更新；新增 analyze/emit 矩阵测试；删 `short-circuit` 的 `extraBindingNames` 死选项。

**2026-12-18 续作（per-reason 统计 + 残余侧表迁移）**：

- **per-reason 统计**：`algebra/diagnostics/unsupported-reason-stats.ts`（作用域化
  local/fallback/total 计数、reason 归一化）挂入 `degrade.ts` 与 `fallback-stats.ts`；
  `scripts/scan-unsupported-reasons.ts`（`pnpm run stats:unsupported`）支持语料包
  参数与 `--json`，`--check` 对 `scripts/unsupported-reasons-baseline.json` 做
  warning / event / reason / 文件级棘轮门禁，脚本文档见 `scripts/README.md`。
  默认语料当前复测（声明边界精确化后）10 包 / 61 文件：0 error、3 warnings、
  9 local events（debug/common.js 6 × fork-dynamic-callee；p-limit/index.js
  3 × fork-dynamic-callee）、0 fallback；`p-limit` 的 `fork-callee-shadowed`
  已由 shadow-scope owner 解析修复。证据见 §1.4.1。
- **`pendingPromiseWaiters`**：迁入 `state/promise-side.ts`（按 promise shape 存储 +
  owner Abs 写屏障映射 + heap codec `promise-pending-waiters`）；arm 分歧按回调
  身份并集，不丢 waiter / 不误判 settled；`$copy` 经 shape spread 保留独立 pending
  状态；`promise.ts`/`async.ts` 写点补 `noteHeapWrite`（arm-private 新 promise 由
  birth 跳过）。残余：Promise 微任务队列仍是进程全局，arm 中已排入的 microtask
  不随事务回滚。
- **`genSuspendTables`**：迁入 `state/gen-suspend-side.ts`（heap codec
  `gen-suspend-tables`），timeline 深克隆/按挂起点 join，iter-managed 帧保留迭代
  事务结果；`async.ts` 的挂起点/终态/回放/merge 写点补屏障；snapshot view 不再
  抢占 live frame owner（view 获得独立 frame wrapper）。
- **迭代器残余**：新增 `state/iter-meta.ts`（`exactLen`/`rest`/`abstractSeqElem`
  元数据 + `iter-meta` codec + copy 迁移），`error/iterator.ts` 改用该叶子模块；
  `match-iter.ts` 为不可快照闭包注册 opaque guard，drain/peek/replay/trigger 前
  `noteIterTouch`，分歧后保守 fail-closed；`genDeferred`（含 `effectTimeline`/
  `throwAt`）深拷贝与结构合并；`copyMatchIterTables` 迁移元数据并共享/拷贝正确
  状态；`iter-transaction.ts` 增 `hasIterForkState`。回归：`iter-fork-isolation`、
  `iterator-residual-fork.test.ts`、generator consumption/precision/protocol、
  `algebra-async-promise`、`promise-gen-side-tables-fork.test.ts` 均通过。
- **剩余边界**：直接 user `.next()`/任意 host closure 状态仍是一般 host-closure
  隔离边界；身份/缓存/会话次级表（`symbolMeta`/`domainShared`/`live*`/ctor 关联表等）
  按身份/缓存口径保留（2026-12-25 起已补 10 个 codec 并在
  `scripts/heap-side-table-classifications.json` 全部分类，见 §1.1/§8）；loop/generator/setter full 写集与 `$copy`
  兼容 API 不变；`eval` 仍 fail-closed。
- **本轮补充（2026-12-18）**：`collectForkBindingNames...` 改为声明边界 owner 精确
  比较（`forkDeclScope`/`forkFnDeclScope`/`calleeWriters`），修复 `p-limit` 的
  `fork-callee-shadowed` 误报并保留真实遮蔽 fail-closed；`debug` 与 `p-limit`
  剩余 3 条 `fork-dynamic-callee` 经最小复现归类为真实 fail-closed。残余侧表审计
  （`heap-write-inventory.md` §4.1/§6.1）完成 48 个无 codec 模块与 95 个
  no-nearby 写点分类，修复 `arraySubclassBridged`、`bindCtorFacets` `$copy`
  副本、`superCalledMarks`/`pendingSuperMarks` 三个可复现 fork 缺口；codec 总数
  增至 22 项 / 16 个 owner 模块。`stats:unsupported:check` 已接入 CI lint job，
  默认基线为 3 warnings / 9 local events / 0 fallback。

**后续顺序（2026-12-18 记录；Phase 4 已于 2026-12-25 默认开启，见 §8/§10）**：当时 Phase 4 暂缓（扩展抽样已出现 `fork-dynamic-callee` 数量与
入口级信号，但单点 cell 原型未验证）；下一步先做单点 cell flag 原型与低成本
局部静态收窄对照，再按 §1.4.1 触发条件 2/3 决定。本轮已复现的 wrong-exact 缺口均已闭合；
剩余为本节记录的 host-closure/缓存边界。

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
  生成器/setter 仍 full。Phase 4 评估暂缓（§1.4，历史；2026-12-25 起默认开启，见 §8/§10）。

**Phase 4（可选，仅当 Phase 1–3 证明需要）· 词法绑定 store cell 化** — **评估结论：暂缓（2026-12-17；2026-12-18 证据更新见 §1.4）；2026-12-25 起已默认开启（§8/§10）**
- 暂缓依据：全局绑定读/写/声明/参数/循环/生成器/import 改写面大；cell 读间接化
  与写屏障成本落在所有路径；arm 内新建 cell 与逃逸闭包 env 是新的 soundness 边界；
  直接 `eval` 仍无法消除；2026-12-18 per-reason 默认语料统计（3 warnings / 9 local
  events / 2 文件）显示剩余均为真实 fail-closed，扩展抽样（77 warnings / 1041
  local events，含 `tsup`/`yargs` 入口函数）已出现数量与入口信号，但单点 cell
  flag 原型（条件 3）未验证。
- 触发条件、最小 flag 原型（仅捕获可变绑定 cell + `noteHeapWrite`）与验收见 §1.4.1；
  §1.4.2 的 P0/P1/P2 残余已修；下一步先做单点 flag 原型与低成本局部静态收窄对照，
  通过差分/性能验收后再评估正式启动。

## 6. 结论与建议

- **不建议**当前直接把整个求值器重写成经典全量 store-passing：改动跨转译器、运行时、
  `Abs` 表示/侧表与性能基线，属于另立内核级别，当前项目主线还有更便宜的收益。
- **建议采用模型 B（事务堆 / COW overlay）**作为“store-passing 的务实子集”：
  它直接补上 fork 非词法变异这一 soundness 缺口，复用 `collections.ts` 现有 arm
  overlay 的设计，并和 ABS-17 `$copy` 优化天然合流。
- Phase 0–1（写屏障 + fork 臂事务）、Phase 2（fork/switch 浅引用 + 循环/
  生成器惰性 COW）与 Phase 3（静态写集收窄到词法闭包绑定）已落地，用定向回归
  证明零 wrong-exact；Phase 4（可选词法绑定 cell 化）初评**暂缓**（§1.4），
  2026-12-18 的 per-reason 默认语料统计（3 warnings / 9 local events / 0 fallback /
  2 文件受影响）与扩展抽样（77 warnings / 1041 local events，全部
  `fork-dynamic-callee`）在当时不足以启动全转译器级 cell 化，后于 2026-12-25 默认开启（§8/§10）；已复现的 OPAQUE 迭代器/
  生成器、import 别名共享值等残余及 `pendingPromiseWaiters`/`genSuspendTables`/
  迭代器元数据侧表已迁入事务 codec，本轮侧表审计又修复 3 个可复现 fork 缺口，
  剩余仅为 host-closure/缓存边界。

## 7. 2026-12-25 B7 实验记录：大图快照的增量路径复制

**背景**：`debug@3.2.7` 作为顶层依赖（`main.js → debug`，含 `ms`/`supports-color`）
在 512 MB 堆下稳定 OOM（约 16s）。分配栈采样显示主因不是 `$copy`/`buildArmView`，
而是 `materializeGroup`/`isolateChildrenOf` 反复整图物化：旧实现在每次
`beginHeapFork`/`popHeapArm`/`endHeapFork` 都 `materializePendingSnapshots()`
全量深拷贝所有 pending `$snap` 组，并在首次可达写时整组物化后移除。

**变更**（`packages/core/src/algebra/exec/runtime/heap-transaction.ts`）：

- `PendingGroup` 增加 `isoMemo` / `privateNodes`：记录已隔离的 source→快照节点与
  快照私有节点，别名/环身份跨多次写保持。
- 小图（可达可变节点 ≤ 32）仍走全量物化并移除组，避免普通求值长期扫描 pending
  组；大图（> 32）标记 `keepPending`，写屏障只沿「快照根 → 写目标」的可达祖先
  路径做增量 `makeSnapshotView` 路径复制，不改活图；未写子树继续共享。
- `beginHeapFork` / `popHeapArm` / `endHeapFork` 不再全量 flush 所有 pending 组：
  边界只清理小图组；`popHeapArm` 恢复前、`mergeForkFrame` 原地写回前按目标调用
  `materializeForWrite(target)` 隔离相关路径。显式 checkpoint / `$snapFreeze` /
  测试仍可使用全量 `materializePendingSnapshots()`。
- 新增回归：`fork-snapshot-cow.test.ts` 的“大图快照写入只路径复制祖先链、
  未写兄弟继续共享”测试。

**验证（本机 Node 26，exp/b7-store-passing-cps 分支）**：

- `debug@3.2.7` 顶层依赖 fixture：128 / 256 / 512 MB 堆均 exit 0（约 1.2s，输出
  0 error / 1 warning / 1 info）；改前 512 MB 堆 OOM（退出码 134，约 16s）。
- 定向 `fork-snapshot-cow` / `heap-transaction` / `fork-heap-isolation` /
  `heap-barrier-coverage`：49 passed；`pnpm run lint` / `lint:tests` 通过。
- `benchmark:oss`：L1 FP 0 / cold 13229.83ms / check all 5742.85ms / hub-edit
  yargs 2624.63ms、semver 6132.35ms（全量 93s；与改前调查同量级，无新超时）。
  已知 `benchmark:oss:gate` 仍报 semver/check/@changesets/cli 等超入口封套
  （改前调查已存在，非本变更引入）。
- 全量 `vitest run --maxWorkers=4`：1115 files passed / 1 failed（仅
  `cli-e2e-golden.e2e.test.ts` 两条快照，源自提交 `8de1a9d1` 更新 check 报告
  布局未同步快照，非本变更）；14,707 tests passed / 1 expected fail / 4 todo。

**诚实边界**：这是 B7 的“事务路径复制”实验切片，不是生成器 fallback 全量 CPS，
也不是经典 store-passing 整核改写；生成器 fallback 效果时间轴仍按 §5.4 的既有
CPS 边界保留。阈值 32 是基于 debug fixture 图规模（11–124 节点）与 semver/yargs
普通包回归的经验门槛（后续 2026-12-26 已降至 8，并补协作预算与累计 heap 估算，见 §9/§10）；极密 SCC/超大祖先链仍可能放大路径复制成本，后续若要彻底
资源可预测仍需 live 堆预算或正式 store-passing/CPS 设计。

## 8. 2026-12-25 store-passing kernel 重写（实验分支 `exp/store-passing-rewrite`）

**目标**：把分散在 `heap-transaction` / `collections` / `iter-transaction` / `async`
的模块级事务状态收敛为显式 per-scope `EvalStore`，并把捕获可变词法绑定默认迁到
cell-backed 位置（cell 本身作为 EvalStore 事务中的堆位置），使词法写、堆写、
集合、迭代器、生成器快照共享同一个 store 隔离模型。

**落地**：

- `state/eval-store.ts`：`EvalStore` 拥有 heap fork/arm 栈、pending snapshot 组/
  映射、物化状态、注入模块隔离、collection arm overlays/touched stack、iterator
  fork/arm 栈、generator delegation/suspend/effect 栈、abstract-arm loop signal；
  `createScopedStateSlot` 每个顶层 collector scope 分配新 store，嵌套 scope 复用，
  作用域结束 detach。`run.ts` 的 `callTranspiledExportFull` 先开 collector scope
  再开 `runWithInjectedModuleIsolation`，注入隔离状态落在调用自己的 store。
- `heap-transaction.ts` / `collections.ts` / `iter-transaction.ts` /
  `exec/runtime/async.ts` / `state/runtime-state.ts`：模块级可变栈全部改走
  `currentEvalStore()`；写屏障用 active-store dispatcher，最后一个 store 离开时
  卸载；保留 fallback store 供直接 runtime/test 调用。
- **per-scope 运行时预算 / 协作取消**（2026-12-25）：`EvalStore.runtimeBudget` 持有每作用域
  独立的 `steps` / `writes` / `allocations` / `maxWallMs` / 取消信号状态；`$for`/`$whileSeq`/
  `$forOf`/`$collectionForEach` 每轮、`$callNamed`/`$call`/`$invoke` 每次调用、`noteHeapWrite`/
  `noteCollectionWrite` 每次写、`noteHeapBorn` 每次 Abs 分配都在边界检查（默认仅一次全局
  计数比较；无预算时零分配）。超限或取消抛 `EvalRuntimeAbortError` 哨兵（非 `NudoThrow`，
  用户 `catch` 透传），在模块装载与导出调用边界转保守 `unknown` + `nudo:eval-aborted` 诊断；
  作用域关闭时 detach，fallback store 由 reset 清理；新作用域按配置克隆全新计数（支持
  `withEvalRuntimeBudget` / `withEvalCancelSignal`、`RunTranspiledOptions.runtimeBudget` /
  `cancelSignal`、服务/CLI 环境变量）。见 `limitations.md` §1.4 的诚实边界（协作式；2026-12-26 起提供累计
  `maxHeapBytes` 估算，仍非 live RSS/精确堆边界，详见 §9.3/§10.3）。

- **cell-backed 词法绑定默认开启**（`cellPrototypeEnabled`；opt-out 为
  `cellPrototype:false` 或 `NUDO_CELL_PROTOTYPE=0`）：覆盖捕获可变
  `let`/`var`/形参/解构、classic `for` 头（含函数与模块级 `for (var …)`）、
  `for-of/in` 头（含模块顶层 `var` 头）、`catch` 形参、函数/类声明绑定（函数提升
  cell、类 TDZ/内部不可变类名保留）、host target 导出绑定（含解构/多声明符/local
  specifier live export 与模块顶层函数/类）；ESM target 导出保持原形态/fail-closed。
- cell 运行时：join 保留 `internal/readonly/optional/inherited/symbolKey/cell`
  槽元数据；cell 槽直接存值 Abs 并打 `cell: true`（`leqShape` 对 cell 槽跳过普通
  prim 槽的字面量拓宽、`joinObjects` 走 `joinAbs`），不再用单元素 tuple 包裹；
  模块级解构的 `$recordBinding` 走 `$cellGet`；host 导出 getter / 静态描述符
  走 `$cellGet(cell)`（经算子卫生改名）。
- 生成器快照：`genOuterFreeWriteNames` 扫描 `$cellSet/$cellPostUpdate*`/解构 set
  标记，把外层 cell 变量纳入自由写集；`genFreeWriteWrap` / `genSuspendTail` 对
  cell 用 `$cellGet` 捕获、`$cellSet` 回放/join（cell 变量是 const，不改写绑定名）。
  `snapshotAliasGroups`（前导声明段含 let/var 直接别名）只用于生成器 capture/restore
  的别名扩展（含 `__nudoCell_<name>` 映射），与 fork/pack 的 `aliasGroups` 分开；
  `GenSuspendFrame.pre` 为 fallback 未启动 abrupt 恢复事前值，随 `gen-suspend-tables`
  codec 克隆/比较/合并。
- 静态写集/analyze 剥离：cell 写被视为可观察效应，顶层 if 臂的 cell 写不再被
  analyze 模式剥除；legacy snapshot 协议测试显式 opt-out。
- **`for-of/in` 赋值左值覆盖**（`cell-for-left.test.ts`）：既有捕获可变绑定
  `for (x of xs)`/`for (x in obj)` 以及**全 cell 解构模式** `for ({a} of xs)`
  改写为 per-iteration 临时量 + 体内 `$cellSet`/解构赋值；保留共享绑定、赋值先于
  循环体、`break`/`continue`、单语句体和 receiver 单次求值；混合非 cell 目标当时
  保持非 cell / fail-closed（2026-12-27 §10.1 补逐目标 cell）。`loop-stmt.ts`
  同步补赋值模式头 `for ([a, o.x] of …)` 的通用写回（此前非 cell 模式头整条赋值
  缺失）。
- **`for (var …)` 函数/模块级共享 cell**：classic `for (var i = init, …; …)` 与
  `for (var x of/in …)`（含简单与解构头）把 var 声明提升为函数体/模块体入口
  cell，循环头在体内入口赋值（保留混合声明符初始化顺序与循环后可见性）；var 无
  逐轮 clone，闭包共享同一 cell。模块顶层 cell 按源名登记绑定表、host 导出 getter
  读 cell；ESM target 导出绑定保持 fail-closed。
- **残余值语义侧表治理**（`heap-residual-side-table-codecs.test.ts`）：新增 10 个
  `HeapSideCodec`（`symbol-meta`、`domain-shared`、`fn-parent-name`、
  `known-empty-instance-ctor`、`fn-proto`、`fn-proto-obj`、`builtin-ctor-identity`、
  `proto-brand-spec`、`gen-proto`、`fn-type-predicate`）；全部模块级 WeakMap/
  WeakSet/可变 Map/Set 在 `scripts/heap-side-table-classifications.json` 逐项分类
  （`codec`/`identity`/`cache`/`transaction-internal`/`host-session`），由
  `heap-side-table-audit.test.ts` 断言新增未分类表失败、codec 类 owner 必注册
  codec；保留并分类为稳定身份/缓存/会话表而不参与事务的表（`protoBrandByIdentity`、
  `protoBrandByName`、`builtinCtorByName`、`classMethodValues`、`liveContainers`、
  `liveCopyRoots`、单例缓存、scoped class registry）见
  `heap-residual-side-table-codecs.test.ts` 与本节诚实边界；值语义表在 fork/switch
  回滚/合并中保持身份。
- **大图调用实参惰性 COW**（`call-arg-lazy-snapshot.test.ts`）：`snapshotCallArgs`
  小图（≤32 可变节点）保持 `$copy`，大图使用 `$snap` + `keepPending` 共享 memo；
  跨作用域关闭后由写观察者在首个可达写前冻结（closed batch 上限 64，超出物化），
  保留 `f(obj,obj)` 别名/入参态；`run.ts` 的 D1 导出边界和逃脱结果仍用 `$copy`。

**2026-12-25 cell 化性能收口（默认开启后的降级/转译/运行时成本）**：

- 转译侧：`cell-prototype.ts` 预扫去掉冗余 `allIdentNames` 收集、改并行栈免每节点
  包装分配、`allIdentNames` 仅 possible 时构建；按 File 缓存预扫 / 父映射 / 候选
  选择（候选键含有效 target）；合并 AST 克隆与 orig→clone 映射为单遍
  `cloneAstWithMap`。`semantic-index.ts` 的 selected binding 索引在标识符处先按
  selected 名字过滤、`bindingNamesOf` 支持 selected 过滤、声明符单次模式遍历。
  `tmp-names.ts` 的 `userIdentInfoOf` 按「源信息对象 + userIdents 内容签名」缓存
  并集结果（此前每次临时名分配都复制整份源词形集）。
- 发射侧：`transpile.ts` 的小容量 LRU（≤8 个结果，键 = File 身份 + host/other
  target + userIdents 内容）复用 cell lowering 结果；热转译同 AST 同时命中发射器
  以克隆节点身份为键的 scope-collect 缓存。完整发射仍只读该克隆 AST（卫生占位
  改写 try/finally 还原）。
- cell 运行时：`cell.ts` 槽直接存值 Abs（`internal: true, cell: true`），去掉每次
  `$cellNew/$cellSet/$cellPostUpdate*` 的单元素 tuple 包装与 `$cellGet` 解包；
  `objects.ts` / `leq.ts` / `keys/abs-key.ts` / `containers/obj.ts` /
  `control.ts` 保留 `cell` 槽标记并保持精确 leq / `joinAbs` 合并语义。
- **测量**（`npx tsx benchmark/micro/bench-cell.mts`，10,949 字节合成夹具：10 组
  捕获可变 let/for-let/解构/for-of/var 头 + 80 个只读填充函数；paired interleaved
  采样；基线 `cb5014b6cd` vs 本轮，记录两次运行的区间）：

| 指标 | 基线 | 本轮 | 变化 |
|---|---|---|---|
| 冷转译 cell on（ms） | 23.34 / 22.80 | 22.60 / 21.76 | 约 −3%–4.5% |
| 热转译 cell on（ms） | 16.23 / 16.45 | 8.00 / 7.90 | 约 −51% |
| 热转译 on/off 比 | 2.26× / 2.30× | 1.11× / 1.13× | 基本消除克隆导致的缓存 miss |
| 冷分析 `analyzeFile`（ms） | 182.88 / 184.29 | 173.28 / 178.27 | 约 −3.3%–5.2% |
| `$cellSet`+`$cellGet`（ns/op） | 63.1 / 63.8 | 48.3 / 42.6 | 约 −23%–33% |
| 两个 cell `joinObjects`（ns/op） | 2124 / 2075 | 849 / 844 | 约 −59%–60% |

- **残余成本**：冷分析首次命中候选文件仍需遍历 AST 建 selected 绑定索引、建父
  映射并全树 clone/transform（上表冷转译 on/off 仍约 1.5×；无候选文件首次仍付
  一次预扫，随后按 File 缓存命中）；lowering LRU 最多保留 8 份克隆 AST（键只含
  target 与 userIdents，其他发射选项复用同一 AST）；cell 仍是稳定 Abs + 槽，
  `$cellNew`/`$cellSet` 各含一次对象/槽分配，cell 合并时改为在 join 处递归
  `joinAbs`（与原先延迟到 `$cellGet` 的语义一致）；generic 槽重建路径若遇到
  cell 槽必须保留 `cell` 标记（本轮已更新 clone / join / loop-widen 路径）。

**验证（本机）**：

- 全量 `vitest run --maxWorkers=4`：**1119 files passed / 1 failed**；**14,763
  tests passed / 2 failed / 1 expected fail / 4 todo**；仅 `cli-e2e-golden.e2e.test.ts`
  两条既有快照失败（来自提交 `8de1a9d1` 的 check 报告布局未同步，与本重写无关）。
- 变更门禁 `--changed --maxWorkers=4`：1012 files / 13,829 passed；新增/扩展回归：
  `cell-for-left` 14、`cell-prototype` 46、`heap-residual-side-table-codecs` 12、
  `call-arg-lazy-snapshot` 5。
- 2026-12-25 收尾切片（`for (var …)` 共享 cell + 侧表分类审计）：
  `--changed --maxWorkers=4`：**1013 files passed / 13,834 tests passed / 1 expected
  fail / 4 todo**；定向 8 文件 123 passed（`cell-prototype` 47、
  `cell-for-left` 15、`heap-residual-side-table-codecs` 13、
  `heap-side-table-audit` 2、`analyze-strip-emit` 等）；`lint` / `lint:tests` /
  `verify-readme-links` 通过。
- `benchmark:oss`：L1 FP 0；cold 15569.81ms / check all 5566.26ms；`benchmark:oss:gate`
  仍报 4 条既有信封超限（semver cold/hub-edit、@changesets/cli check all、kleur
  check all，非本变更引入）。
- `stats:unsupported:check`：61 files / 0 warnings / 0 events，baseline 已缩至 0；
  `validator:roundtrip`：12 families / 726 checks / 0 divergences。
- `lint` / `lint:tests` / `lint:website` / `lint:hygiene` / `verify-readme-links` 通过。
- 2026-12-25 cell 性能收口：定向 20 文件 608 tests 通过（cell-prototype / cell-for-left /
  heap-transaction / heap-barrier-coverage / fork-heap-isolation / fork-join-bindings /
  fork-snapshot-cow / fork-analyze-emit-matrix / fork-lexical-write-set /
  fork-callee-shadow-scope / exec-generator* / eval-generator-semantics /
  destructure-mutability-and-export-names / runtime-import-surface / semantic-index-* /
  ast-keys / transpile-temp-names / algebra-transpile）；扩展 fork/heap/generator/alias
  40 文件 484 tests（新增 cache 表已登记 `scripts/heap-side-table-classifications.json`，
  `heap-side-table-audit` 复跑通过）；新增 `cell-prototype` lowering 缓存键回归
  （token/target/userIdents，48 tests）；`benchmark/micro/bench-cell.mts` 为可复现夹具
  基准；`lint` / `lint:tests` / `git diff --check` 通过。

**2026-12-26 残余快照 / COW 与导出边界收口**：

- **pending group 簿记摊还**：`EvalStore.pendingPruneAt` 在 `$snap` 建组时按
  「达到阈值才 prune，prune 后阈值至少翻倍」调度，避免同一同步 tick 内大量
  存活快照触发 O(n²) prune（500 个 41 节点快照创建从约 24.6ms 降到 2.8–3.0ms）。
  写检查点每 64 次写做一次有界 dead-group prune，超过
  `MAX_PENDING_SNAPSHOT_GROUPS = 1024` 时先物化最旧溢出组，写屏障每次扫描
  的 pending 组数有界（2000 组首次写约 36ms 一次性冻结溢出、后续写约
  0.18ms/次；500 组首次可达写约 3–6ms，后续无关写约 0.03–0.14ms/次）。
- **写时物化阈值收窄到 8 可变节点**：`SNAPSHOT_FULL_MATERIALIZE_MAX_NODES`
  32→8；极小图（≤8）首次可达写/fork 边界仍全量物化并移除组（避免小快照长期
  挂起屏障），>8 的组走增量路径复制并在 fork 边界保持 pending（不再整图
  flush）。单次 `$snap` 创建在 17/33/65 节点图上的测量约 2.8/4.4/11.2µs，对比
  `$copy` 6.1/13.2/23.1µs（见 `benchmark/micro/bench-snapshot.mts`）；首次可达
  写的路径复制在扁平中等图上可能高于直接 eager copy（33 节点约 29µs vs
  13µs），换来未写快照零深拷贝与超大图避免整图复制。
- **侧表快照快路径**：`captureHeapSide` 在无任何注册侧表状态时返回共享空数组
  （不再每节点分配 34 长度数组）；新增 `applyFreshHeapSide` 只恢复实际捕获
  到的 codec，新鲜视图不再对 absent 槽逐 codec 调 delete/clear；现有目标
  restore 仍走 `restoreHeapSide` 清理完整状态。所有 codec 的 absent restore
  分支经审计均为 delete/no-op。
- **物化使用共享 memo 的追踪深拷贝**：`copyAbsGraphTracked` 复用 `$copy` 的
  identity graph 路径（直接迁移侧表/别名/环），把新副本登记进 group
  `privateNodes` / `isoMemo`；`cloneImmediateShape` 修复 arr/tuple `readonly`
  元数据丢失，`makeSnapshotView` 为带 `qid` 的 brand 登记身份子树配对，
  `$copy` 补齐 tuple/arr/obj/eff/sum 的 `fresh-instance-id` 与 obj `view`
  facet 迁移，cell/optional/readonly/internal/symbolKey 槽与 `fromWrite` 索引
  标记在拷贝/快照/路径复制中保留。
- **导出边界按已写注入目标隔离**：`runWithInjectedModuleIsolation` 暴露本次
  调用实际写过的注入目标集合（`currentInjectedWriteTargets`）；
  只读调用（集合为空）直接跳过结果遍历与拷贝；有写时
  `isolateResultFromInjected(root, writtenTargets)` 只复制结果中可达的已写
  注入节点及其祖先路径，保留别名/环/侧表/readonly 元数据，未触及的本地子树
  继续共享（不再整图 `$copy`）。对 1,093 节点本地子树 + 1 个注入节点的结果，
  路径复制与全量 `$copy` 大致同量级（约 0.25–0.31ms vs 0.30ms，取决于形状），
  空写集合路径为 O(1)（约 50–80ns）。
- **调用实参阈值保持 32**：`$snap` 裸创建约 9 节点起优于 `$copy`，但调用点
  记录快照还付 batch/observer 建组成本且被调可能写实参；实测把阈值降到 8 后
  20 节点只读调用夹具 700 次从 53ms 退化到 94ms，因此维持 ≤32 个可变节点
  用 `$copy`、大图用 `$snap` + `keepPending`（closed batch 上限 64）。
- **仍保留 `$copy` 的路径（有意）**：循环 unpack 与生成器 restore（活绑定需要
  独立可变图；`$snap` 视图的写屏障隔离的是历史/快照侧而非活绑定侧，直接写入
  活绑定会让嵌套写改到源对象而视图指向旧副本）、`copyEscapedForkArm` 逃逸臂
  值、注入模块 `$forkBaseline`/`$forkArmInit` 深基线、`run.ts` D1 宿主实参
  `shapeExportCallArgs`、`structuredClone` 的 `snapshotAbs`、以及显式 opt-out
  的 legacy 协议。这些路径保持完整深拷贝以维持别名/逃逸/宿主隔离边界。
- **回归与测量**：新增
  `packages/core/src/algebra/__tests__/snapshot-metadata-boundary.test.ts`
  （readonly/slot/fromWrite/brand pair/嵌套环/注入路径复制/写集合/组上限），
  扩展 `call-arg-lazy-snapshot.test.ts`（lazy 子数组 readonly）、
  `injected-module-fork-isolation.test.ts`（只读共享 vs 写入隔离 composite
  result）；`benchmark/micro/bench-snapshot.mts` 为可复现夹具；`$copy` 默认路径
  与基线 worktree 交替微基准比值 0.99–1.02（9/41/121 节点）。

**诚实边界**：

- 这是**事务堆 + cell-backed 词法位置**的 store-passing kernel；不是把 `Abs` 改成
  不可变 IR 的经典模型 A。模块级侧表仍以 WeakMap/Map/Set 承载，值语义表由事务
  codec 捕获/恢复（32 项 codec / 19 个 owner 模块，含本轮新增 `fn-type-predicate`），
  其余身份/缓存/事务内部/宿主会话表由 `scripts/heap-side-table-classifications.json`
  分类并由 `heap-side-table-audit.test.ts` 机审；`$copy`/static snapshot 仍保留给
  非 cell 化路径、小图实参和逃逸值。
- 未覆盖绑定继续 fail-closed：直接 `eval`/`with`、ESM target 导出不 cell 化、
  自引用 classic `for (let …)` header（含初始化期闭包）、非函数体嵌套块函数声明
  （Annex B 歧义）、`delete`/未知 LVal；函数/类声明绑定、模块顶层 `for (var …)`
  与混合 cell/non-cell `for-of/in` 赋值/`var` 解构已由 §10.1 补齐；生成器
  fallback 全量 CPS 仍未做。

## 9. 2026-12-26 当前架构剩余硬化（六个独立切片）

> 全部在现有“转译 JS + Node/V8 + EvalStore + cell”架构内完成，未改经典不可变
> store-passing 模型 A。每个切片独立提交。

### 9.1 cell 剩余 lowering 与冷路径性能

- **覆盖**：classic `for (let …)` multi-declarator/解构头走 per-iteration store cell +
  局部别名（含无 `update` 的 CreatePerIterationEnvironment、init/TDZ/顺序/break/continue）；
  classic `for (var …)` 解构头走函数/模块级共享 cell 并在声明位按序写入；混合
  cell/non-cell `for-of/in` `let` 解构按绑定逐项 cell（2026-12-27 §10.1 补逐目标混合模式）；函数/类声明绑定与模块顶层
  `for (var …)` 于 2026-12-27 补齐（§10.1）。仍 fail-closed：直接 `eval`/`with`、
  自引用 classic `for (let …)` header（含初始化期闭包）、非函数体嵌套块函数声明、
  `delete`/未知 LVal、ESM target 导出。
- **冷性能**：`cloneAstWithMap` 只克隆 dirty 子树并共享未变只读子树（仅复制需改容器数组）；
  父映射按 selected occurrence 路径裁剪；无 pattern 头跳过 for-left pattern 扫描；预扫减少
  分配；cell runtime 用字面量槽 shape / 直接内部槽 / 惰性 normalize。
  `bench-cell.mts` 同夹具对照：cold transpose off 17.4→14.6ms、on 25.0→19.2ms（on/off
  1.44→1.31）、warm on 10.1→8.2ms、cold analyze 221.9→175.6ms、`$cellSet/$cellGet`
  55→40ns、cell join 1025→851ns；fresh distinct-file paired cold lowering 3.64→3.15ms
  （1.155×）。绝对数受宿主负载影响；残余为首次建索引/预扫、LRU≤8、cell 每次分配。

### 9.2 残余快照 / COW 精修

- `prunePendingGroups` 增加无分配快路径（仅在发现死组/需裁剪时构造新数组）；pending
  materialize/reachability 直接迭代 record，去掉每 record 包装对象；路径复制 parent link
  改为单父/数组紧凑形式；`mapViewChildrenOf` 写回前比较避免无变化赋值；snapshot view 叶槽
  记录共享（排除 `open` / `lastIndex` 槽）；注入可达性遍历改 BFS。
- 微基（`bench-snapshot.mts`）：17/33/65 节点 `$snap` 约 5.7/8.4/10.3→3.0/4.3/7.1–11.9µs；
  500 snapshots 3.53→2.53–3.06ms；2000 snapshots 19.7→10.2–16.9ms；注入结果 path copy
  261→134–156µs。仍保留循环 unpack、generator restore、逃逸臂值、注入模块深基线、
  D1 宿主实参、`structuredClone` 等有意 `$copy` 边界；>32 节点调用实参惰性 COW 的
  batch/observer 成本保留（2026-12-27 §10.2 已合并 per-store batch 并缓存 reach）。

### 9.3 EvalRuntimeBudget 覆盖与近似堆预算

- 新增 `maxHeapBytes`（`EvalRuntimeBudget` / `RunTranspiledOptions.runtimeBudget` /
  `NUDO_EVAL_MAX_HEAP_BYTES`），统计字段 `EvalRuntimeBudgetStats.heapBytes`，
  超限 `tripped: "heap"`；在 Abs 分配（`noteHeapBorn`）、容器/集合扩展/复制边界按估算字节
  累计，默认无 budget 时保持零开销快路径。复制路径计费覆盖 `$copy`/`copyAbsGraphTracked`
  出生后的 obj 槽表、tuple/sum 元素表与 index 域填充（不重复计已由 `noteHeapBorn` 计过的
  Abs 与已填 shape）；post-birth 增长覆盖 obj/brand/fn 槽新增、array-like 索引/length、
  `Object.assign`/`defineProperty` 目标、tuple 下标/length 扩展；Map/Set 新条目与 fork
  overlay 表克隆按条目估算；cell 经 `$cellNew` 的 `abs` 出生计费；快照
  restore/merge 的 `cloneImmediateShape` 物化与合并 shape 计入。
- 协作 tick 扩展到 `$new`/`$super`/super method/computed invoke、数组 HOF/`Array.from`
  回调、iterator helper 终止循环及容器扩展循环；保留 per-scope 配置继承/收紧、latched
  abort、cancel 与 `nudo:eval-aborted`（2026-12-27 §10.3 补跨 scope 传播/诊断字段与 tick）。
  **诚实边界**：`maxHeapBytes` 是确定性累计估算，不是 live RSS，也不读 GC/宿主内存探针或计
  宿主内建内部/旁表元数据对象的精确字节；host/native 内建内部不可抢占；常量估算不逐分配器精确。

### 9.4 生成器 catch replay 与 delegate `.throw`

- 直接 terminal generator `try/catch`（catch 无 `yield`/`return`/`break`/`continue`/
  `await`/`var`、无外层活动 catch）发射 replay thunk；fallback `.throw()` 恢复挂起点后执行
  catch，使写入/软 may-throw 在 `.throw()` 步落盘并区分确定抛出；finalizer 按 pre-/post-catch
  拆分，完成后的 `.throw()` 不重复重放。
- 新增 `throwAt` rewind registry：`yield*` 委托 `.throw(e)` 在消费步重放真实内层 `.throw`
  路径，内层 catch 写入/抛出可精确传播；terminal 匹配折 `done:true`，非 terminal/不安全
  continuation 宽化捕获绑定。
- 剩余：安全 replay 子集之外仍保守宽化（2026-12-27 §10.4 已扩外层 catch 链与 inner
  pre-catch finalizer；剩余 catch 含 yield/return/await 与不安全活动 catch）；delegate
  `.throw` 非 terminal 续体现扩到纯/常量外层（写绑定/捕获名重叠/unsafe finalizer 仍保守）；
  全量 CPS 与 `finally` 含 `yield`/`return` 仍不做。详见 `generator-laziness.md`。

### 9.5 A10 局部精度

- 已闭合：`format.ts` construct-only fn 渲染 `new (...) => …`；标准 ES 全局函数值
  （`parseInt`/`parseFloat`/`isNaN`/`isFinite`/URI/`atob`/`btoa`/`escape`/`unescape`）
  `typeof` 映射为函数域；抽象 RegExp `exec` 返回 `null | match-array`（`m[0]` string、
  未知 capture 槽 `string | undefined`）；TypedArray `.BYTES_PER_ELEMENT` 按家族返回精确常量。
- 复核：`globalThis` capabilities 与 `new Set(xs)[0]` 已闭合。仍保留：`forEach` shadow /
  maybeAbsent collection 回落快照、未建模 DOM/Node 宿主函数值注解落 `any`、未知模式
  capture 读保守 `string | undefined`。

### 9.6 验证与门禁

- `vitest run --changed HEAD~6 --maxWorkers=4`：**1019 files / 13,946 passed / 1 expected
  fail / 4 todo**（覆盖六个切片）。
- `pnpm run lint` / `lint:tests` / `lint:hygiene`：通过（修复了 cell 冷路径缓存中
  `parentMap` narrowing 的 lint 错误）。
- 各切片定向回归：cell 69、snapshot/budget 44+249、generator 33（更广 25 文件/565）、
  A10 10 文件/248；详见各提交与测试文件。

## 10. 2026-12-27 当前架构残余硬化第二轮（四个独立切片）

> 全部在现有“转译 JS + Node/V8 + EvalStore + cell”架构内完成，不引入经典不可变
> store-passing 模型 A 或全量 CPS。A10 仍未排期（无采用证据）。

### 10.1 cell 混合模式补齐

- 混合 cell/non-cell 的 `for-of/in` 赋值模式（对象/数组/嵌套模式）：合格捕获可变目标逐项
  `$cellSet`，非 cell 标识符保持普通赋值，成员表达式走既有写回；保持解构顺序/default/rest/
  计算键、闭包、`for-in`/`for-of` 语义；循环体包内层 block 防止体内词法声明遮蔽头部非 cell
  目标/默认表达式。非 cell 目标/成员根通过 `__nudoCellForLeftRoots` 传入 pack/unpack 集合。
- 混合 cell/non-cell 的 `for-of/in` `var` 解构头：合格目标函数级/模块级共享 cell，其余目标合成
  hoist `var` 避免自由变量；默认/rest/计算键/嵌套/body shadowing 保持。
- **函数/类声明绑定与模块顶层 `for (var …)`（2026-12-27）**：捕获可变且被重赋值的
  函数声明在所属语句列表顶部提升 cell，初始化自宿主提升后的函数值（保留函数提升、
  递归/重赋值可见性与 `.name`）；类声明在声明语句后创建 cell，保留原 class 声明以
  维持 TDZ 与类体内不可变内部类名绑定（类体内部引用不改写，外部读写走 cell）；
  模块顶层函数/类 host 导出 getter 与 `run.ts` analysis/hidden 函数槽读 cell，
  ESM target 导出仍 fail-closed。模块顶层 `for (var …)`（classic、`for-of/in`、
  含混合解构）cell 提升到模块体顶部并按源名登记绑定表（host 导出 live getter 读
  cell；ESM target 导出保持 fail-closed），未选中兄弟 var 保留 legacy 提升。
- 仍 fail-closed：直接 `eval`/`with`、ESM target 导出绑定、自引用 classic
  `for (let …)` header（`for (let i = i; …)` / 解构默认回指及初始化期闭包：现有
  store-cell 别名无法保留初始循环环境 CreatePerIterationEnvironment 语义）、
  非函数体嵌套块函数声明（sloppy Annex B var 提升歧义）、`export default`
  函数/类声明、简单非模式成员头 `for (o.x of …)`、`delete`/未知 LVal 形状。

### 10.2 快照 / COW overflow 与实参摊还

- pending 溢出组迁入有界 store overflow list（硬上限 9216，创建期摊还批量淘汰而非首写整图
  物化）；overflow 快照仍 lazy/path-copy。
- 新增单调 pending change log + per-target negative write cache、同源视图 children reach
  共享（带子列表校验，patched group 回落精确遍历）。
- 大图调用实参惰性快照合并 per collector scope/store batch，按组跟踪而非每 view WeakRef
  batch；跨 store write observer 使用 per-group/shared reach cache 和 checked-target cache；
  同 store 写使缓存失效，无 collector 地区仍零开销。
- 微基（`bench-snapshot.mts`）：500×41 快照创建 3.7→2.89ms、首写 3.84→1.25ms、后续写
  54.4→0.52µs；2000×41 首写 42.2→4.75ms；调用 50 calls 4.13→1.43ms、200 calls 11.7→4.8ms。
  残余见 limitations 行：必要 `$copy` 路径保留，硬上限 9216 外仍 amortized 全量物化。

### 10.3 EvalRuntimeBudget 传播与诊断

- 新 collector scope 继承父已 trip/latched 的 abort（fresh Error，同 kind/limit/observed/reason）、
  已 abort signal 或过期 wall deadline；子 scope trip 不回传父/兄弟；共享同一 EvalStore 的嵌套
  scope 仍共享 tripped/latched。outer/inner signal 组合保持 live；already-aborted signal
  seed `tripped:"cancel"` with reason。
- `EvalRuntimeBudgetStats` 新增 `trippedLimit`/`trippedObserved`/`trippedReason`/`latched`
  （additive；不改变 `EvalRuntimeBudget` shape）。
- 清理覆盖 sync throw/async rejection/export+module options restore；async scope 优先继承
  outer frame store budget。
- tick 补齐 `copyWithin`、array-like push/unshift/splice/delete/sealed 扫描、
  `validateJoinElements`、`Array.from` array-like slot、iterator ensure/drop、collection
  ctor/validation expansion（均以 active count 守卫保持默认零开销）。
- 诚实边界同 §9.3：协作式、native/host 内建不可抢占、heap 是累计估算非 live RSS。

### 10.4 生成器局部 replay / delegate 续体

- 安全 replay 扩到外层 catch 链：inner→outer 顺序、写入/替换错误精确、内层 catch 吸收跳过
  外层 catch；inner pre-catch finalizer 在 catch body 前按 native 顺序执行（finalizer throw
  替换注入错误），outer finalizer 在 catch 后执行。
- 新增 `YIELD_FINALLY_UNSAFE` guard：活动 finalizer 含 yield/return/break/continue/await/var
  时禁止部分 replay。
- delegate `.throw` 非 terminal 外层续体：内层 replay-safe catch 吸收 `.throw()` 后，纯/常量
  外层续体（常量 yield、纯读、常量 return）可精确 resume；active outer terminal finalizer
  按 native 顺序 replay；捕获名重叠保守拒绝。
- async generator 路径同口径覆盖。
- 仍保守：catch 含 yield/return/await 或不安全活动 catch；post-try 写；delegate 外层写绑定
  （即使常量赋值）/捕获名重叠/unsafe finalizer；`finally` 含 yield/return；任意宿主副作用
  时间轴/全量 CPS；host generator `liveState`。

### 10.5 验证

- 集成后 `npx vitest run --changed HEAD~4 --maxWorkers=4`：**1019 files / 13,995 passed /
  1 expected fail / 4 todo**。
- 定向：cell `cell-for-left` + `cell-prototype` 83；budget core/service 34 + array/iterator/
  collection 234；snapshot/COW 5 files 59；generator 17 files 311 + 5 files 240。

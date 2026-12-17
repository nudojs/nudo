# Store-passing / 事务堆求值模型评估（fork 臂隔离）

> 状态：**评估结论（2026-12-17）**；不是现行实现，不改 `kernel-merge.md` 的单引擎纪律。
> 关联：[`kernel-merge.md`](./kernel-merge.md)、[`evaluation.md`](./evaluation.md)、
> [`limitations.md`](./limitations.md)、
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

**Phase 0 · 写点清单与事务骨架（零行为变化）**
- 建立 `HeapTransaction` 接口（begin/arm/commit/merge/rollback + 嵌套深度）与
  collection overlay 适配；空事务/无 fork 路径零分配。
- 产出可机审的“可变写点清单”（`setSlot`/`shape=`/根字段写/内建 mutator/侧表写），
  给现有 `noteInPlaceWrite` 类钩子补统一屏障入口。
- 验收：现有 fork/switch/loop/generator/collection 测试全绿；事务空跑不影响输出。

**Phase 1 · fork 臂堆事务**
- 仅对堆/对象/数组/函数 expando/集合/类实例写启用事务；词法绑定 snapshot/join 保留。
- 在 `$fork` / `$switch` / 短路 / 三元 / 可选链臂统一接事务；对象/数组/Map/Set 写
  走 overlay；嵌套 fork 回滚/提交对齐。
- 增加非词法变异回归：形参对象写、`this` 对象写、对象别名、多级成员链、回调写、
  类实例方法写、Map/Set 容器写、条件写与删除；用 native 差分 + 现有
  `fork-join-bindings`/`fork-arm-thunk-shared`/`eval-loop-*` 回归。
- 验收：新增形态零 wrong-exact；词法 fail-closed 策略不变；普通路径无回归。

**Phase 2 · 事务化循环/generator 快照与 COW 替换 `$copy` 热路径**
- 把 `$copy` 在 fork/pack/generator capture 的深拷贝改为事务基线 + 写时复制；
  保留需要独立语义的 snapshot 作为兼容 API。
- 对照 ABS-17 病态夹具与 OSS 真实包基准，确认耗时/内存下降且普通冷/暖基准不退化。
- 验收：`fork-*`、generator、they/loop/collection 全绿；ABS-17 指标低于改前。

**Phase 3 · 缩减静态写集分析与 fail-closed 面**
- 删除/收窄为堆变异服务的 `scopeFns` 展开、`forkAccessors` 访问器槽与 `$copy` 槽；
  仅保留词法闭包绑定的最小快照/退出处理。
- 更新 `limitations.md` / 根因计划 / 本文档的状态与残余，保留旧测试作为回归锚。

**Phase 4（可选，仅当 Phase 1–3 证明需要）· 词法绑定 store cell 化**
- 将闭包可变绑定 cell 化（env map），消除 `fork-callee-shadowed`/`fork-dynamic-callee`
  并对齐经典 store-passing；这是最后一步，不是前置条件。

## 6. 结论与建议

- **不建议**当前直接把整个求值器重写成经典全量 store-passing：改动跨转译器、运行时、
  `Abs` 表示/侧表与性能基线，属于另立内核级别，当前项目主线还有更便宜的收益。
- **建议采用模型 B（事务堆 / COW overlay）**作为“store-passing 的务实子集”：
  它直接补上 fork 非词法变异这一 soundness 缺口，复用 `collections.ts` 现有 arm
  overlay 的设计，并和 ABS-17 `$copy` 优化天然合流。
- 近期先做 Phase 0–1（写屏障 + fork 臂事务），用现有门禁和新增非词法回归证明零
  wrong-exact；Phase 2 再清 `$copy` 残余；若 Phase 1–2 突破性能/Side-table 限制，
  再评估 Phase 4 的完整 store-passing。

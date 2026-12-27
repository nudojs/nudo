/**
 * 对象构造/展开/rest 与容器快照：$obj/$setProto/$spread/$objRest/$copy。
 *
 * Invariants:
 * - $copy 是兼容的独立深快照 API（Phase 2 起 fork/switch 基线/臂恢复改走
 *   事务浅引用，循环 pack/生成器 capture 走惰性 COW `$snap`；$copy 仍用于
 *   逃逸臂值、循环 unpack、生成器 restore 与实参复制）：所有可挂侧表的形状
 *   （extState/propFlags/accessorTable/nullProto/matchIter）必须随快照
 *   迁移，副本丢失侧表 = 臂内写不再硬抛 / 延迟异常静默丢弃。
 * - fn 形状同样是可扩展对象：expando 槽面（含 optionalParams/ctor/类型
 *   侧信息）逐臂独立复制（共享槽面会让兄弟臂写互相覆盖）；impl 身份、
 *   槽面写权限侧表（objects.ts 的 userFnSlotOwners）、null-proto 标记与
 *   新鲜实例 id 随副本迁移（侧表丢失 ⇒ `__proto__` 读翻转 / `===` 退化）。
 * - $spread 原生语义会**调用**源对象 getter 并把结果拷为数据槽——必须
 *   用 getter 求值后的副本（accessorTable 求值，抛/失败折 unknown）。
 * - $objRest 同理：原生 CopyDataProperties 对保留键发 Get ⇒ getter 必须
 *   被调用（副作用发生），rest 槽落 getter 的**返回值**（非占位 undefined）。
 */
import type { Abs, Shape } from "../../../abs.ts";
import {
  abs,
  confJoin,
  litValue,
  unknown,
  isAbsLike,
  noteInPlaceWrite,
  tagIdentitySubtreePair,
} from "../../../abs.ts";
import {
  joinAbs,
  objOf,
  isObj,
  spread as spreadObj,
  type ObjShape,
  type Slot,
  migrateNullProto,
  migrateUserFnSlots,
  getSlot,
  setSlot,
  setProtoAbs,
  isNullProtoObj,
  getInstanceProto,
  markKeySetOpenAbs,
} from "../../../objects.ts";
import {
  migrateInvariants,
  enumOwnKeys,
  isEnumerableView,
} from "../../../builtins.ts";
import {
  isNullishAbs,
} from "../../member-diag.ts";
import { TYPED_ARRAY_ELEMENT } from "../../../builtins/shared.ts";
import { typedArrayEnumKeyView } from "../../../builtins/object/enum-entries.ts";
import { errorTypeAbs, recordMayThrow } from "../../may-throw.ts";
import { evalSumMembers } from "../sum-parts.ts";
import { getEvalClass, classInstanceInnerOf, carryClassSpec } from "../../../state/class-registry.ts";
import { classNameOfValue, markClassValue } from "../../../class-mark.ts";
import { carryFnImpl } from "../../../abs-fn.ts";
import { markFreshInstance, migrateExternalSource, migrateFreshInstance } from "../../../key/instance-id.ts";
import {
  NudoThrow,
  clearStaleTermPred,
  asAbsVal,
} from "../../../state/runtime-state.ts";
import { evalClassChain, migrateReplacedProto, setReplacedProto } from "../members.ts";
import { migrateAccessors, accessorTable } from "../../../accessors.ts";
import { copyMatchIterTables } from "../../../state/match-iter.ts";
import { slotKeyOfSymbolAbs } from "../symbol-key.ts";
import { setAbsCopyRuntime } from "./copy-hook.ts";
import {
  noteHeapBorn,
  noteHeapBytes,
  noteHeapFilledSlots,
} from "../../../state/heap-birth.ts";
import { activeEvalRuntimeBudgetCount } from "../../../state/eval-runtime-budget.ts";
import { noteHeapWrite } from "../../../state/heap-barrier.ts";

/**
 * 私有名接收者校验（Bug 78 "#" 混淆键设计）：原生
 * PrivateFieldGet/Set/PrivateCall 要求接收者是**声明该私有名的
 * 类**的实例，否则 TypeError。私有名是类作用域——不经继承链
 * （子类实例不含父类私有名）。
 * - brand：自有槽（私有字段/静态字段）/ 私有访问器 / 私有方法
 *   命中即声明类实例；否则确定 foreign receiver → 硬抛。
 * - prim/eff/fn/tuple/arr：绝非类实例 → 硬抛。
 * - obj/any/sum：抽象对象可能是声明类实例 → may TypeError。
 * 公有名零开销（首字符前缀判定）。
 */
export function privateNameGuard(o: unknown, key: string): void {
  if (key.charCodeAt(0) !== 35 /* # */) return;
  if (!isAbsLike(o)) {
    // 宿主值作私有名接收者：原生 TypeError（私有名语法只可达
    // 类实例；泄漏宿主值时 fail-closed 硬抛）
    throw new NudoThrow(errorTypeAbs("TypeError"));
  }
  const s = (o as Abs).shape;
  if (s.k === "brand") {
    const inner = s.shape;
    if (inner?.shape.k === "obj") {
      const slot = getSlot(inner.shape.slots, key);
      if (slot && !slot.optional) return; // 声明的私有字段
    }
    const spec = getEvalClass(s.name);
    if (!spec) throw new NudoThrow(errorTypeAbs("TypeError"));
    if (classNameOfValue(o as object) === s.name) {
      // 类值接收者：私有静态成员（静态槽/静态访问器/静态方法；
      // 声明的静态字段——$class 求值期槽尚未存在）
      if (
        spec.staticAccessors?.[key] ||
        spec.staticMethods?.[key] ||
        (spec.statics !== undefined && key in spec.statics)
      ) {
        return;
      }
    } else {
      // 实例接收者：私有实例成员。私有名沿构造链安装到子类
      // 实例（InitializeInstanceElements 逐类执行——父类私有
      // 字段/方法会物化到子类实例）——声明检查沿类链；槽上
      // 已物化字段在上方命中，此处补覆盖初始化期尚未物化的
      // 声明字段/访问器/方法（applyInstanceFields 写父类字段
      // 时接收者品牌是子类名）
      for (const n of evalClassChain(s.name)) {
        const sup = getEvalClass(n);
        if (
          sup?.accessors?.[key] ||
          sup?.methods?.[key] ||
          sup?.instanceFields?.some((f) => f.name === key)
        ) {
          return;
        }
      }
    }
    throw new NudoThrow(errorTypeAbs("TypeError"));
  }
  if (
    s.k === "prim" ||
    s.k === "eff" ||
    s.k === "fn" ||
    s.k === "tuple" ||
    s.k === "arr"
  ) {
    throw new NudoThrow(errorTypeAbs("TypeError"));
  }
  if (s.k === "obj" || s.k === "any" || s.k === "sum") {
    // Bug 115：闭 obj（对象字面量 / spread 产物 / Object.create(null) 靶）
    // 必无私有名——私有名只安装于类实例（brand 内槽 / class spec 声明面）
    // → 定抛 TypeError。open obj（动态键/未知槽/代理靶）与 any/sum 保留
    // may 档。携带同名槽的克隆/代理靶（非 optional）放行——与 brand 臂
    // 槽探测同口径。
    if (s.k === "obj") {
      const os = s as { slots: Record<string, { value: Abs; optional?: boolean }>; open?: boolean };
      const slot = getSlot(os.slots, key);
      if (slot && !slot.optional) return;
      if (os.open !== true && !("index" in os)) {
        throw new NudoThrow(errorTypeAbs("TypeError"));
      }
    }
    recordMayThrow({
      kind: "TypeError",
      cause: `private member ${key} on receiver that may not declare it`,
    });
  }
  // unknown：fail-closed 令牌，不记（与 $call/$in 口径一致）
}

/**
 * 深拷贝可变容器（兼容快照 API：逃逸臂值 / 循环 unpack / 生成器 restore /
 * 实参复制等需要独立深副本的边界；Phase 2 的热路径改用 `$snap` 惰性 COW）。
 * 容器写就地进行后（引用语义），独立副本边界必须靠拷贝——浅引用快照会让
 * 臂间/迭代间互相污染。
 *
 * `memo` 是**身份图**：同一原始 Abs 在同一次快照里必须映射到同一个副本。
 * - 循环引用（`o.self = o`）靠「先占位、后填空」终止递归；
 * - 共享子图（DAG）不再指数复制；
 * - 同一次快照/调用边界里的多个绑定保持别名关系（memo 必须由调用方共享；
 *   `$copy(a)` 单参调用只为兼容旧行为，等价于每次新建 memo）。
 *
 * 注意：这只能保证**被复制集合内部**的身份关系。若 `b` 是 `a` 的别名但
 * 不在同一次快照的绑定集合里，fork/pack 仍会断开 `a`/`b`；调用方必须把
 * 别名伙伴一起纳入复制集合（见 transpile 的 aliasGroups）。
 */
export function $copy(
  a: Abs,
  memo?: WeakMap<object, Abs>,
): Abs {
  // DEC-006 B/C 同口径（$get / $set 已各自实施）：free identifier 可能把
  // **宿主值**漏进转译产物（fork 快照对 `globalThis` / `process` / `Math`… 
  // 这类未遮蔽的宿主全局发射 `$copy(<宿主对象>)`）——非 Abs 目标
  // fail-closed **返回原值**（调用点 `x = $copy(x)` 重绑为自赋值 no-op），
  // 禁止裸读 `.shape` 抛宿主 TypeError（那会被 run.ts 的 evalFallbackOf
  // 归为 nudo:internal ⇒ 合法代码门禁假红 + 引擎内部异常原文泄漏）。
  if (!isAbsLike(a)) return a;
  // 叶子形状不可变、共享安全：直接返回（与 copyWithMemo 的叶子判定同口径）。
  // 同时省掉单参调用时的 `new WeakMap()` 分配与 registerLiveCopy 调用
  // （copy === src 时它本来就早退）。
  const k = a.shape.k;
  if (k === "prim" || k === "never" || k === "any" || k === "unknown") return a;
  const out = copyWithMemo(a, memo ?? new WeakMap());
  registerLiveCopy(out, a);
  return out;
}

// ---------------------------------------------------------------------------
// BUG-161：fork 快照与 live 迭代器的桥
//
// `$forOf` / 数组 HOF 的 live 视图按值捕获接收者 Abs；条件分支臂的
// `a = $copy(snapshot)` 把绑定重定向到副本，臂内 `a.pop()` 只改副本 ⇒
// live 视图继续读**原 Abs**（陈旧长度/元素）。修法不是取消快照（那是
// fork 隔离的基础），而是：
// - 迭代/HOF 开始时把接收者登记为 live；
// - `$copy` 若复制 live 接收者（或它的副本），登记「副本 → 原 Abs」；
// - fork join 时把最终态**写回原 Abs 的身份**（`$syncLive`）⇒ 下一次
//   live 读（下一轮迭代 / 下一个回调）看到真实状态。
// 两个分支仍从各自的快照副本开始（臂间不串味）；同步只发生在 join 之后。
// ---------------------------------------------------------------------------

const liveContainers = new WeakSet<object>();
const liveCopyRoots = new WeakMap<object, Abs>();

// Heap transaction classification: live-iterator bridge bookkeeping (BUG-161),
// not value state. Deliberately NOT a side codec: snapshot/path-copy views are
// arm representations, and copying the `liveContainers` marker onto a view
// would make `liveRootOf` treat the view as the live root, so `$syncLive` would
// write the joined state into the temporary view instead of the iterator's
// original Abs. Markings are monotonic (add/set only); the live root's value
// contents are isolated normally through `noteHeapWrite` / `$syncLive`.

/** 登记 live 接收者（数组/元组；HOF 与 for-of 共用） */
export function markLiveContainer(a: Abs): void {
  if (!isAbsLike(a)) return;
  // 已是 live 根的快照副本 ⇒ 链已在 `$copy` 登记；把副本再标成 live 会
  // **截断**副本 → 根链，fork join 就同步到副本而不是迭代器持有的原 Abs。
  if (liveCopyRoots.has(a as object)) return;
  if (a.shape.k === "tuple" || a.shape.k === "arr") liveContainers.add(a as object);
}

function liveRootOf(a: Abs): Abs | undefined {
  if (!isAbsLike(a)) return undefined;
  let cur: object = a as object;
  // 深度防御：副本链只应有一层（snapshot → arm copy），环则放弃。
  for (let depth = 0; depth < 16; depth++) {
    if (liveContainers.has(cur)) return cur as Abs;
    const next = liveCopyRoots.get(cur);
    if (next === undefined) return undefined;
    cur = next as object;
  }
  return undefined;
}

function registerLiveCopy(copy: Abs, src: Abs): void {
  if (copy === src) return;
  const root = liveRootOf(src);
  if (root !== undefined) liveCopyRoots.set(copy as object, root);
}

/** Register an arm/snapshot copy with the live-iterator bridge (BUG-161). */
export function registerLiveSnapshotCopy(copy: Abs, src: Abs): void {
  registerLiveCopy(copy, src);
}

/**
 * fork join 的 live 同步：把 join 结果写回原 Abs 的**身份**（identity），
 * 返回 join 结果供绑定重写。非 live 接收者零行为。
 */
export function $syncLive(joined: Abs, current: Abs): Abs {
  const root = liveRootOf(current);
  if (root === undefined || root === joined) return joined;
  // 只同步数组族形状：sum（两臂元素不同时的 join）不是 live 视图能读的
  // 容器形态；把它写回 root 还会让 sum 成员反向引用 root（成环 ⇒ 后续
  // `$len` / format 递归爆栈，BUG-161 回归测试的 RangeError）。
  if (joined.shape.k !== "tuple" && joined.shape.k !== "arr") return joined;
  noteHeapWrite(root);
  root.shape = joined.shape;
  root.term = joined.term;
  root.pred = joined.pred;
  root.conf = joined.conf;
  noteInPlaceWrite(root);
  return joined;
}

/*
 * 槽对象克隆：默认只带 value，按需复制元数据标记。
 * 槽对象在引擎里是不可变记录（写槽走 setSlot 换表项）——例外只有：
 * - regexp-runtime 的 lastIndex 就地改 `slot.value`；
 * - bindNamespace 的 live getter 槽（shape.open）：复制时必须求值后物化。
 * 因此叶子值槽可直接共享源槽对象（见 obj 分支），其余走本克隆。
 *
 * 不用 `{ ...v, value }`：展开会走通用 CopyDataProperties 且无法省字段。
 */
function cloneSlot(v: Slot, value: Abs): Slot {
  const out: Slot = { value };
  if (v.optional !== undefined) out.optional = v.optional;
  if (v.readonly !== undefined) out.readonly = v.readonly;
  if (v.internal !== undefined) out.internal = v.internal;
  if (v.inherited !== undefined) out.inherited = v.inherited;
  if (v.symbolKey !== undefined) out.symbolKey = v.symbolKey;
  if (v.cell !== undefined) out.cell = v.cell;
  return out;
}

/** Optional tracking sink used by lazy snapshot materialization (see copy graph helper below). */
let trackedCopies: Abs[] | undefined;

function copyWithMemo(a: Abs, memo: WeakMap<object, Abs>): Abs {
  const s = a.shape;
  // 叶子形状：不可变、不进 memo、无环 ⇒ 拷贝可原样返回（共享安全）。
  // 先判叶子与先查 memo 等价（叶子从不 memo.set），但省掉一次 WeakMap 查询。
  // 对象图拷贝热点里 71.4% 的调用是叶子（ABS-17 夹具 N=800 实测 2269 万次
  // 调用 / 1621 万次叶子）。内联判定（不再经 isLeafShape 调用：该函数曾占
  // 2.3% self）。
  const sk = s.k;
  if (sk === "prim" || sk === "never" || sk === "any" || sk === "unknown") return a;
  const hit = memo.get(a as object);
  if (hit) return hit;
  // 所有可能挂 extState/propFlags 的形状都必须迁移不变性侧表：
  // fork/switch 用 $copy 做快照，副本丢失 frozen/sealed 会让臂内写不再硬抛
  if (s.k === "tuple") {
    const elements: Abs[] = [];
    const next = abs(
      {
        k: "tuple",
        elements,
        holes: s.holes ? [...s.holes] : undefined,
        ...(s.readonly === true ? { readonly: true as const } : {}),
      },
      a.term,
      a.pred,
      a.conf,
    );
    memo.set(a, next);
    if (trackedCopies !== undefined) trackedCopies.push(next);
    for (const el of s.elements) elements.push(copyWithMemo(el, memo));
    if (activeEvalRuntimeBudgetCount !== 0 && s.elements.length > 0) {
      noteHeapBytes(s.elements.length * 16);
    }
    // rest 槽必须随快照迁移（与 hof snapshotAbs 同口径），否则副本丢尾段
    if (s.rest) (next.shape as Extract<Shape, { k: "tuple" }>).rest = copyWithMemo(s.rest, memo);
    if (a.facets !== undefined) next.facets = a.facets;
    migrateInvariants(a, next);
    migrateFreshInstance(a, next);
    migrateExternalSource(a, next);
    return next;
  }
  if (s.k === "arr") {
    const next = abs(
      { k: "arr", element: unknown, ...(s.readonly === true ? { readonly: true as const } : {}) },
      a.term,
      a.pred,
      a.conf,
    );
    memo.set(a, next);
    if (trackedCopies !== undefined) trackedCopies.push(next);
    (next.shape as Extract<Shape, { k: "arr" }>).element = copyWithMemo(s.element, memo);
    if (a.facets !== undefined) next.facets = a.facets;
    migrateInvariants(a, next);
    migrateFreshInstance(a, next);
    migrateExternalSource(a, next);
    return next;
  }
  if (s.k === "obj") {
    const slots: Record<string, Slot> = {};
    // 内联 objOf + abs：objOf 只是 `{ shape:{k,slots[,open]}, conf:"exact" }`，
    // 随后本分支把 term/pred/conf 逐个补回。直接构造省掉一次调用、一个
    // opts 对象与三次属性写（obj 副本 1036 万次）。pred 的 `op === "true"`
    // 归一化与 abs() 同口径。
    const shape: Extract<Shape, { k: "obj" }> = { k: "obj", slots };
    if (s.open) shape.open = true;
    if (s.view) shape.view = s.view;
    const next: Abs = {
      shape,
      term: a.term,
      pred: a.pred && a.pred.op !== "true" ? a.pred : undefined,
      conf: a.conf,
    };
    noteHeapBorn(next);
    memo.set(a, next);
    if (trackedCopies !== undefined) trackedCopies.push(next);
    // `for...in` + hasOwn（own-only 语义与 Object.keys 相同，不枚举继承
    // 属性），避免每节点分配 Object.keys 结果数组（ABS-17 夹具 N=800 每次
    // analyze 约 392 万 obj 副本）；不用 `Object.entries` 是为了免掉每个
    // `[k, v]` 数组分配。
    // 叶子槽：`vv` 是不可变叶子 ⇒ 槽值与原槽相同，且槽对象在引擎里不可变
    // （例外见 cloneSlot 注释）⇒ 直接共享源槽对象，省掉每槽一次对象分配
    // （ABS-17 夹具里 obj 槽 ~80% 是叶子槽；N=800 每次 analyze 约 320 万次
    // 槽分配 → GC 压力）。共享槽必须同时满足：
    //  - `!s.open`：open 对象的槽可能是 live getter（bindNamespace），
    //    快照必须求值物化，不能共享 getter 描述符；
    //  - `k !== "lastIndex"`：regexp-runtime 会对该槽就地 `slot.value =`
    //    （其余槽写全会替换槽表项，不改槽对象）。
    const shareLeafSlots = !s.open;
    const srcSlots = s.slots;
    for (const k in srcSlots) {
      if (!Object.prototype.hasOwnProperty.call(srcSlots, k)) continue;
      const v = srcSlots[k]!;
      const vv = v.value;
      const vk = vv.shape.k;
      const leaf = vk === "prim" || vk === "never" || vk === "any" || vk === "unknown";
      const slotCopy =
        leaf && shareLeafSlots && k !== "lastIndex"
          ? v
          : cloneSlot(v, leaf ? vv : copyWithMemo(vv, memo));
      // setSlot 的内联版（本文件热点：每节点每槽一次调用；用 setSlot 会
      // 白付 22M 次函数调用）。`__proto__` 仍需 defineProperty——裸赋值会
      // 改槽表原型而不是建自有键。
      if (k === "__proto__") {
        Object.defineProperty(slots, k, {
          value: slotCopy, enumerable: true, writable: true, configurable: true,
        });
      } else {
        slots[k] = slotCopy;
      }
    }
    if (activeEvalRuntimeBudgetCount !== 0) noteHeapFilledSlots(slots);
    if (s.index) {
      (next.shape as Extract<Shape, { k: "obj" }>).index = {
        key: copyWithMemo(s.index.key, memo),
        value: copyWithMemo(s.index.value, memo),
        ...(s.index.fromWrite ? { fromWrite: true } : {}),
      };
      if (activeEvalRuntimeBudgetCount !== 0) noteHeapBytes(32);
    }
    // term/pred 随快照迁移（与 tuple/arr/sum/eff 分支及 snapshotAbs 同口径；
    // objOf 不带项位——此前 obj 副本丢项，导出桥 $copy 实参后递归各层的
    // callBudgetKey 指纹全坍缩成同键，父帧/子帧误判 cycle 截断 → unknown
    // 污染（issue #120 的 lazy 递归模板实测暴露）。上面构造已带上。
    // 观察面 facet（provenance / 集合身份 / 生成器元素域）随快照整包搬运。
    // 导出桥的实参隔离走本函数；丢 facets 会让 `[...m]` 的 Map 身份在
    // 被调函数内消失（BUG-401）。
    if (a.facets !== undefined) next.facets = a.facets;
    migrateAccessors(a, next);
    migrateInvariants(a, next);
    migrateNullProto(a, next);
    // 生成器 / 模板标签 / matchAll 迭代器对象（obj 形 +
    // @@iterator 槽）：侧表随副本迁移，否则臂内消费点
    // 重放查不到副本（延迟异常静默丢弃，L2 假阴）
    copyMatchIterTables(a, next);
    migrateFreshInstance(a, next);
    migrateExternalSource(a, next);
    return next;
  }
  if (s.k === "fn") {
    /**
     * 函数对象亦是**可扩展对象**：expando 槽 / optionalParams / ctor 随
     * 快照独立复制——fork 臂共享同一槽面会让兄弟臂的写互相覆盖
     *（`if (cond) { g.x = 1 } else { g.x = 2 }` 折成 `2 #exact`）。
     * impl / 槽面所有权是身份侧表，副本必须继承：否则臂内调用退化
     * unknown、臂内再写 expando 静默丢弃。term/pred/conf 同其它分支。
     */
    // params / optionalParams 是**构造后只读**的字符串/布尔表（全引擎无就地
    // 写点：只有读取与逐元素比较，见 objects.ts:1113、hof.ts:834、leq.ts:70），
    // 快照可直接共享该数组——每 fn 节点省一次数组分配。可写面只有槽表
    // （下面单独复制）与 impl（abs-fn 侧表）。
    const shape: Extract<Shape, { k: "fn" }> = { ...s };
    // 内联 abs：省掉一次调用（fn 副本 1490 万次）；pred 归一化同 abs 口径。
    const next: Abs = {
      shape,
      term: a.term,
      pred: a.pred && a.pred.op !== "true" ? a.pred : undefined,
      conf: a.conf,
    };
    noteHeapBorn(next);
    memo.set(a, next);
    if (trackedCopies !== undefined) trackedCopies.push(next);
    if (s.paramTypes) {
      const ps = s.paramTypes;
      const out = new Array<Abs>(ps.length);
      for (let i = 0; i < ps.length; i++) out[i] = copyWithMemo(ps[i]!, memo);
      shape.paramTypes = out;
    }
    if (s.returnType) shape.returnType = copyWithMemo(s.returnType, memo);
    if (s.slots) {
      const slots: NonNullable<Extract<Shape, { k: "fn" }>["slots"]> = {};
      // 同 obj 分支：for...in + hasOwn（own-only）+ 叶子值复用，避免
      // Object.keys / [k, v] 数组分配。
      const srcFnSlots = s.slots;
      for (const k in srcFnSlots) {
        if (!Object.prototype.hasOwnProperty.call(srcFnSlots, k)) continue;
        const slot = srcFnSlots[k]!;
        const vv = slot.value;
        const vk = vv.shape.k;
        const leaf = vk === "prim" || vk === "never" || vk === "any" || vk === "unknown";
        const slotCopy = cloneSlot(slot, leaf ? vv : copyWithMemo(vv, memo));
        if (k === "__proto__") {
          Object.defineProperty(slots, k, {
            value: slotCopy, enumerable: true, writable: true, configurable: true,
          });
        } else {
          slots[k] = slotCopy;
        }
      }
      shape.slots = slots;
    }
    // impl 的主存位在 Abs 对象（abs-fn.ts FN_IMPL）：`{ ...s }` 已把 shape
    // 上的镜像 symbol 带过来，carryFnImpl 在下面兜底 shape 被替换过的源。
    if (a.facets !== undefined) next.facets = a.facets;
    migrateUserFnSlots(a, next);
    migrateInvariants(a, next);
    // impl 在 Abs 对象的 symbol 上（shape 整体替换不丢）；shape 展开已带
    // 镜像时零成本，只有源 shape 被替换过的 fn 才写副本对象一次。
    carryFnImpl(a, next);
    // 侧表身份不得随副本丢失：null-proto 标记（`f.__proto__` 读 undefined）
    // 与新鲜实例 id（strictEq 对不创建事件折 false）。
    migrateNullProto(a, next);
    migrateFreshInstance(a, next);
    migrateExternalSource(a, next);
    return next;
  }
  if (s.k === "brand") {
    // 先占位（inner 暂 unknown），再解引用 inner：brand 自引用（类实例字段
    // 指回自身）也由 memo 终止。
    const next = abs({ ...s, shape: unknown }, a.term, a.pred, a.conf);
    memo.set(a, next);
    if (trackedCopies !== undefined) trackedCopies.push(next);
    (next.shape as Extract<Shape, { k: "brand" }>).shape = copyWithMemo(s.shape, memo);
    // 身份键 × 就地写：副本可独立于源被改 ⇒ 源与副本各登记身份子树（abs.ts）
    if (s.qid !== undefined) tagIdentitySubtreePair(s, next.shape as Extract<Shape, { k: "brand" }>);
    const clsName = classNameOfValue(a as object);
    if (clsName) markClassValue(next as object, clsName);
    // BUG-172：类规格随值携带——快照副本必须继承（否则 fork 臂里的实例
    // 退回裸名回表，跨模块同名类再次串味）。
    carryClassSpec(a, next);
    if (a.facets !== undefined) next.facets = a.facets;
    migrateInvariants(a, next);
    // 新鲜实例 id 随快照迁移（fork 副本 = 同一次创建事件）：否则
    // `a === new C()` 从 false 退化成 unknown（同 fn 分支的缺口）。
    migrateFreshInstance(a, next);
    // 运行期换过的 [[Prototype]] 随快照迁移（fork 臂里的换原型读面）
    migrateReplacedProto(a, next);
    // RegExpMatchIterator brand：匹配项侧表随副本迁移
    copyMatchIterTables(a, next);
    migrateExternalSource(a, next);
    return next;
  }
  if (s.k === "eff") {
    // rejected/unsettled 是 promise 的可观测态——副本必须保留（旧实现只
    // 复制 inner，fork 后拒绝臂/悬挂面静默丢失）。
    const next = abs({ ...s, inner: unknown }, a.term, a.pred, a.conf);
    memo.set(a, next);
    if (trackedCopies !== undefined) trackedCopies.push(next);
    (next.shape as Extract<Shape, { k: "eff" }>).inner = copyWithMemo(s.inner, memo);
    if (s.rejected) (next.shape as Extract<Shape, { k: "eff" }>).rejected = copyWithMemo(s.rejected, memo);
    if (a.facets !== undefined) next.facets = a.facets;
    migrateInvariants(a, next);
    migrateFreshInstance(a, next);
    migrateExternalSource(a, next);
    return next;
  }
  if (s.k === "sum") {
    const next = abs({ k: "sum", members: [] }, a.term, a.pred, a.conf);
    memo.set(a, next);
    if (trackedCopies !== undefined) trackedCopies.push(next);
    (next.shape as Extract<Shape, { k: "sum" }>).members = s.members.map((m) => copyWithMemo(m, memo));
    if (activeEvalRuntimeBudgetCount !== 0 && s.members.length > 0) {
      noteHeapBytes(s.members.length * 16);
    }
    if (a.facets !== undefined) next.facets = a.facets;
    // 所有可能挂 extState/propFlags 的形状都必须迁移不变性侧表（与
    // tuple/arr/obj/fn/brand 同口径）：入口声明域标记（objects.ts 的
    // markEntryDomainAbs）就挂在 sum 上——fork/调用边界快照丢标记会把
    // `x?: T` 的 nullish 臂重新折成「无入口 throws」（BUG-208 回退）。
    migrateInvariants(a, next);
    migrateFreshInstance(a, next);
    migrateExternalSource(a, next);
    return next;
  }
  // prim / never / any / unknown：已在函数开头返回（不可变、不进 memo、无环）。
  // 保留本行只为让 switch 的形状覆盖在类型层闭合（运行期不可达）。
  return a;
}

/**
 * Internal snapshot materialization helper: copy `a`'s reachable graph with
 * the shared identity memo while collecting every newly allocated copy into
 * `created`. Leaf values and memo hits allocate nothing and are not reported.
 * Not part of the public API surface.
 */
export function copyAbsGraphTracked(
  a: Abs,
  memo: WeakMap<object, Abs>,
  created: Abs[],
): Abs {
  const prev = trackedCopies;
  trackedCopies = created;
  try {
    return copyWithMemo(a, memo);
  } finally {
    trackedCopies = prev;
  }
}

/** 对象字面量 → Abs obj（槽位写走 setSlot，`__proto__` 不踩宿主 setter） */
export function $obj(slots: Record<string, Abs>): Abs {
  const s: Record<string, { value: Abs }> = Object.create(null);
  for (const k of Object.keys(slots)) {
    setSlot(s, k, { value: asAbsVal(slots[k]!) });
  }
  // R2b：每次字面量求值产出新对象——打新鲜实例标（=== 折 false）
  return markFreshInstance(objOf(s));
}

/**
 * 对象字面量非计算 `__proto__: v` 的特殊原型设定（ES PropertyDefinition）。
 * - v 为 null → null-proto（无 Object.prototype 回退）
 * - v 为 object → 保守 open（继承读不折 exact undefined；细节不建模）
 * - v 为 primitive → 原生忽略（无自有键、不改原型）
 */
export function $setProto(o: Abs, proto: Abs): Abs {
  const next = setProtoAbs(o, proto);
  if (next !== o) clearStaleTermPred(o);
  // brand 接收者（类实例 / X.prototype）：记下运行期换成的原型，读取面据此
  // 把继承面切到「换成的原型 → 它自己的原型链」。setProtoAbs 对原始值字面量
  // 原样返回（原生 setter 忽略该值）、对不可变目标拒绝改原型 ⇒ 只有真的
  // 改成了才记（判据取改后侧表：null → 标记，对象 / 抽象 → 记录的原型）。
  if (o.shape.k === "brand" && classNameOfValue(o as object) !== o.shape.name) {
    const pv = litValue(proto);
    if (pv.ok && pv.value === null) {
      if (isNullProtoObj(next)) setReplacedProto(o, null);
    } else if (!(pv.ok && typeof pv.value !== "object")) {
      if (getInstanceProto(next) === proto) setReplacedProto(o, proto);
    }
  }
  return next;
}

/** 对象展开 { ...a, b } */
export function $spread(a: Abs, b: Abs): Abs {
  let bb = asAbsVal(b);
  // 原生展开会**调用**源对象 getter 并把结果作为数据槽拷入。Bug 109：
  // CopyDataProperties 只拷枚举自有键——枚举视图（defineProperty 记的
  // enumerable:false 键 / internal 私有槽剔除）与 getter 物化同趟重组
  //（flag 侧表键控**原始** Abs 身份：先物化后过滤会丢 flag 表、先过滤后
  // 物化会丢 accessorTable——单趟按枚举键集物化访问器再建副本）。
  // 非枚举访问器的 getter 原生不调用。重组副本丢侧表（结果槽是纯数据面）。
  const acc = bb && typeof bb === "object" ? accessorTable.get(bb as object) : undefined;
  if (bb && bb.shape.k === "obj") {
    const os = bb.shape as ObjShape;
    const enumKeys = new Set(enumOwnKeys(bb, os.slots));
    // 纯访问器键可能无同名数据槽（不在 slots）——枚举访问器键并入
    //（isEnumerableView 只查 flag，internal 槽不挂访问器）
    if (acc) {
      for (const k of acc.keys()) {
        if (isEnumerableView(bb, k)) enumKeys.add(k);
      }
    }
    if (enumKeys.size !== Object.keys(os.slots).length || acc) {
      const slots: Record<string, Slot> = {};
      for (const k of enumKeys) {
        const g = acc?.get(k)?.get;
        if (g) {
          // 纯 getter（无同名数据槽）也要求值拷入——{ get x(){return 5} } 展开后 .x===5
          setSlot(slots, k, { value: g(bb) });
        } else {
          setSlot(slots, k, getSlot(os.slots, k)!);
        }
      }
      const rebuilt: ObjShape = { k: "obj", slots };
      if (os.open) rebuilt.open = true;
      if (os.index) rebuilt.index = os.index;
      bb = abs(rebuilt, undefined, undefined, bb.conf);
    }
  }
  // any 展开：无约束键 → open obj（不是空 {} / unknown）
  const aa = asAbsVal(a);
  // 必须用 getter 求值后的 bb（不是原始 b0）——否则展开丢掉访问器结果
  let b0 = bb;
  // Bug 84：类实例 brand 源（{...new A()}）——展开公有可枚举自有槽（私有
  // Slot.internal 与 enumerable:false 剔除；此前 brand 源键集不可判 → 保守
  // open 空 obj，公有字段全丢）
  {
    const ciInner = classInstanceInnerOf(b0);
    if (ciInner) {
      const ciSlots = (ciInner.shape as ObjShape).slots;
      const pub: Record<string, Slot> = {};
      // Bug 115：`Object.defineProperty(instance, k, { get, enumerable })`
      // 的真 getter 住内层 obj 的 accessorTable（槽里只有占位成本）——
      // CopyDataProperties 必须**调用** getter（this = 实例）并拷结果。
      // 键集取枚举自有槽 ∪ 可枚举访问器键（纯访问器键可能无同名槽）。
      const ciAcc = accessorTable.get(ciInner as object);
      const keys = new Set(enumOwnKeys(b0, ciSlots));
      if (ciAcc) {
        for (const k of ciAcc.keys()) {
          if (isEnumerableView(b0, k)) keys.add(k);
        }
      }
      for (const k of keys) {
        const g = ciAcc?.get(k)?.get;
        const slot = getSlot(ciSlots, k);
        if (g) {
          setSlot(pub, k, { value: g(b0) });
        } else if (slot) {
          setSlot(pub, k, slot);
        }
      }
      b0 = abs({ k: "obj", slots: pub }, undefined, undefined, b0.conf);
    }
  }
  // Bug 125 残余：TypedArray 源（{...ta}）——CopyDataProperties 展开自有
  // 可枚举索引键，按长度槽投影 "0".."n-1"（值 = 元素域；与
  // assignSourceSlots 的 TA 臂同口径）；长度不可判 → 保持 brand 走
  // spreadObj 的 elemsOf 域（sound 抽象，不折 wrong-exact 空）。
  {
    const bs = b0?.shape;
    if (bs?.k === "brand" && TYPED_ARRAY_ELEMENT[bs.name] !== undefined) {
      const view = typedArrayEnumKeyView(b0);
      if (view?.k === "exact") {
        const pub: Record<string, Slot> = {};
        for (let i = 0; i < view.count; i++) {
          setSlot(pub, String(i), {
            value: abs({ k: "prim", type: TYPED_ARRAY_ELEMENT[bs.name]! }, undefined, undefined, "exact"),
          });
        }
        b0 = abs({ k: "obj", slots: pub }, undefined, undefined, b0.conf);
      }
    }
  }
  // any 展开：无约束键 → open obj（不是空 {} / unknown）
  // BUG-1071：`any` 源的**自有键集不可判**（可能新增任意键）——合成的
  // open obj 必须带 `markKeySetOpenAbs`（与 objects.ts `spread()` 的抽象源
  // 臂同语义），否则键家族（Object.keys/values/entries）会把 `{...x}` 折
  // exact 空元组（自信的确切错值），原型链读面也会把继承值当定值。
  // 具体对象源仍走原路径（键集已知 ⇒ 结果可精确）。
  const anySpreadSrc = (): Abs =>
    markKeySetOpenAbs(abs({ k: "obj", slots: {}, open: true }, undefined, undefined, "partial"));
  if (aa?.shape?.k === "any" || b0?.shape?.k === "any") {
    const base = spreadObj(
      aa?.shape?.k === "any" ? anySpreadSrc() : aa,
      b0?.shape?.k === "any" ? anySpreadSrc() : b0,
    );
    return markSpreadFresh(base);
  }
  return markSpreadFresh(spreadObj(aa, b0));
}

/**
 * 展开/rest 结果是**新对象**（CopyDataProperties 恒建新普通对象，除源为
 * 忽略型原始值）⇒ 打新鲜实例标：既让 `===` 折 false，也让可扩展性判定
 * 有创建事件证据（`Object.isFrozen({...frozen})` 原生 false——副本不继承
 * 源的不可变等级，`spread()` 本就不迁移 extState 侧表）。非对象结果
 * （unknown 等）不打标：那些守护了「未知」的源，不得冒充可扩展对象。
 */
function markSpreadFresh(r: Abs): Abs {
  return r.shape.k === "obj" ? markFreshInstance(r) : r;
}

/** 对象解构接收者守卫（Bug 32）：原生对象解构 = ToObject(receiver) +
 *  CopyDataProperties——null/undefined 接收者在任何键读/排除之前就抛
 *  TypeError（"Cannot destructure 'null' as it is null"）。rest-only 模式
 *  （`const {...r} = X`）此前只发 $objRest 不发 $get，接收者从不校验。
 *  - nullish 字面量 → hard NudoThrow（tier 1；键路径经 $get 同口径）
 *  - any → may TypeError（tier 2；值域投影不变）
 *  - 非 nullish prim（含字符串/number/symbol/bigint）→ 原生 ToObject 装箱，
 *    CopyDataProperties 全量（node 实测 `const {...r} = "ab"` → {"0":"a","1":"b"}）
 *  unknown 是引擎 fail-closed 令牌，不记（与 $call 同口径，避免 L2 假报）。
 *  sum 由 `$objRest` 的 sum 分支逐成员派发（每成员的守卫即本函数），不到这里。 */
function objRestGuard(o: Abs): void {
  const arm = (x: Abs): "nullish" | "may" | "total" => {
    if (isNullishAbs(x)) return "nullish";
    const k = x.shape.k;
    if (k === "any") return "may";
    return "total";
  };
  const a = arm(o);
  if (a === "nullish") throw new NudoThrow(errorTypeAbs("TypeError"));
  if (a === "may") {
    recordMayThrow({
      kind: "TypeError",
      cause: "object rest destructuring of possibly nullish receiver",
    });
  }
}

/**
 * 解构 rest：`const { a, ...rest } = o` → rest = o 去掉 named keys。
 * 排除集可含**动态计算键**（Abs）——原生按求值后的键排除（Bug 160）。
 * closed obj：剩余槽 closed；open / optional 键：rest 仍 open（可能有未知键）。
 */
export function $objRest(o: Abs, keys: Array<string | Abs>): Abs {
  o = asAbsVal(o);
  if (o.shape.k === "sum") {
    // sum 接收者（替代路径的并）：成员逐一解构 rest 后 join。成员解构的抛
    // （nullish 成员原生 TypeError："Cannot destructure 'undefined'"）是
    // **throw 出口**——try/catch 可吸收、函数边界并入 throws；值只 join 未抛
    // 成员；全成员都抛 ⇒ 确定抛（口径同 evalSumMembers）。此前 sum 先过
    // 聚合守卫（只记软 may-throw）再逐成员直调：nullish 成员的硬抛冒泡出
    // `$objRest` ⇒ 另一臂的 rest 值整个丢失。
    return evalSumMembers(o.shape.members, (m) => $objRest(m, keys));
  }
  objRestGuard(o);
  if (!isObj(o)) {
    // any 解构 rest：无约束对象面（open），不是 unknown
    if (o.shape.k === "any") {
      const shape: Abs["shape"] = { k: "obj", slots: {}, open: true };
      const out: Abs = { shape, conf: "partial" };
      noteHeapBorn(out);
      return out;
    }
    return unknown;
  }
  const drop = new Set<string>();
  // Bug 160：动态计算键（Abs）——原生按**求值后的键**排除；键值不可判时
  // 无法排除 ⇒ rest 降 open（诚实过近似：键可能仍在 rest 里）。
  let keyUndecidable = false;
  for (const k of keys) {
    if (typeof k === "string") {
      drop.add(k);
      continue;
    }
    const kv = litValue(asAbsVal(k));
    if (kv.ok && (typeof kv.value === "string" || typeof kv.value === "number")) {
      drop.add(String(kv.value));
    } else if (kv.ok && typeof kv.value === "symbol") {
      // 符号键：内部槽键表示 "@@name"（与读写面同口径）
      const sk = slotKeyOfSymbolAbs(asAbsVal(k));
      if (sk !== undefined) drop.add(sk);
      else keyUndecidable = true;
    } else {
      keyUndecidable = true;
    }
  }
  const slots: Record<string, { value: Abs; optional?: boolean; readonly?: boolean }> = {};
  let openRest = o.shape.open === true || keyUndecidable;
  // Bug 109：rest 只收枚举自有键（CopyDataProperties 同口径——
  // defineProperty 记的 enumerable:false 键 / internal 私有槽不进 rest；
  // enumOwnKeys 视图，obj 源 flag 侧表键控本 Abs 身份）
  //
  // Bug 226：rest 走**读路径**——原生 CopyDataProperties 对每个保留键发一次
  // Get（访问器被调用、副作用发生；rest 里落的是 getter 的**返回值**，不是
  // 占位槽 undefined）。此前按结构搬槽（直接取 slots[k]）跳过读路径 → 对象
  // 字面量 getter 从不被调用，副作用整体丢失（$spread / Object.assign 同族
  // 路径本就发 Get → 只有 rest 漏）。
  const acc = accessorTable.get(o as object);
  const enumKeys = new Set(enumOwnKeys(o, o.shape.slots));
  if (acc) {
    // 纯 getter（无同名数据槽）也要进 rest（{ get x(){…} } 的 rest 里有 x）
    for (const k of acc.keys()) {
      if (isEnumerableView(o, k)) enumKeys.add(k);
    }
  }
  for (const k of enumKeys) {
    if (drop.has(k)) continue;
    const g = acc?.get(k)?.get;
    if (g) {
      // getter 以接收者为 this 求值（原生 Get 的 receiver = 源对象）
      setSlot(slots, k, { value: asAbsVal(g(o)) });
      continue;
    }
    const slot = getSlot(o.shape.slots, k);
    if (slot) setSlot(slots, k, slot);
    // optional 源键可能仍以 undefined 出现在 rest 的动态面；闭槽无需 open
  }
  // 提取的 optional 键：JS rest 会排除该键，但 open 对象上未知键仍可能进 rest
  if (o.shape.open) openRest = true;
  const shape: Abs["shape"] = { k: "obj", slots };
  if (openRest) (shape as { open?: boolean }).open = true;
  const out: Abs = { shape, conf: o.conf === "exact" ? "exact" : confJoin(o.conf, "partial") };
  noteHeapBorn(out);
  return markFreshInstance(out);
}

// host-fn-write 叶子经 hook 取 $copy（模块初始化即注册）。
setAbsCopyRuntime($copy);

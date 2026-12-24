/**
 * 对象不变性侧表（freeze/seal/preventExtensions/defineProperty）。
 * 侧表挂在 Abs 的 symbol 属性上（记录不可变、可共享）：写路径读侧表复现
 * sloppy 静默失败。
 *
 * Invariants（Bug 295）：
 * - 枚举视图分**两套口径**，不得混用：
 *   - `enumOwnKeys` = **CopyDataProperties 视图**（自有可枚举键，**含**
 *     symbol 投影槽）——原生 spread `{...o}` / **对象 rest** / Object.assign
 *     复制自有可枚举 **symbol 键**（node v26 实测：rest 也拷——`rest[
 *     Symbol.toStringTag] === 2`；`{...{[Symbol.iterator](){}}}` 仍可迭代 ⇒
 *     引擎的 @@iterator 协议槽正靠这条拷贝链落地）。
 *   - `enumOwnStringKeys` = **字符串键视图**（**剔除** symbol 投影槽）——
 *     原生 for-in / Object.keys|values|entries / getOwnPropertyNames /
 *     JSON.stringify 只枚举字符串键。
 *     **注意**（Bug 1075）：`Object.getOwnPropertyDescriptors` **不在**此列——
 *     原生 gOPDs 走 [[OwnPropertyKeys]]（**含** symbol 键：结果对象带真
 *     symbol 键，`Object.getOwnPropertySymbols(gOPDs(o))` 看得到）。
 * - 报告建议「给 enumOwnKeys 补 symbolKey 过滤」与原生 oracle 冲突：它会
 *   把 symbol 键从 spread/assign/rest 的拷贝链里剔掉 ⇒ 折坏 @@iterator 协议
 *   槽（core 既有 8 处回归）。故按 oracle 拆两套视图，调用点分流。
 */
import type { Abs } from "../abs.ts";
import { noteHeapWrite } from "../state/heap-barrier.ts";
import { HEAP_SIDE_ABSENT, registerHeapSideCodec } from "../state/heap-side-tables.ts";

export type ExtState = "nonext" | "sealed" | "frozen";
export type PropFlags = {
  writable?: boolean;
  enumerable?: boolean;
  configurable?: boolean;
};

/**
 * 不变性侧表：extState / propFlags 合并为逐 Abs 的**单条不可变记录**，
 * 挂在 Abs 的 symbol 属性上（旧实现是两个 WeakMap + 迁移时 clone flags Map，
 * 占 fork 深拷贝 15.5% self）。
 *
 * 记录不可变：markExtState / setPropFlags 用 `{ ...rec, 改字段 }` 换新记录
 * （flags 亦换新 Map），任何一方再标记都只换掉自己那份，不污染别人。
 *
 * 属性必须**不可枚举**：可枚举 symbol 会被 `{ ...abs }` 派生带走，也会被
 * own-symbol 枚举面（`@@sym#N` 渲染）看见——两者都是旧侧表没有的可观测面
 * （fork-copy 实测：自分析 `objects.ts` 的签名出现 `@@sym#N: { flags: Map }`）。
 * 副本携带只走显式 `migrateInvariants`。
 */
type InvarRecord = { ext?: ExtState; flags?: Map<string, PropFlags> };

const INVAR = Symbol("nudo.invar");

function recOf(o: Abs): InvarRecord | undefined {
  return (o as Record<symbol, InvarRecord | undefined>)[INVAR];
}

/** 复用同一描述符对象：迁移热路径（19.6% 的副本带记录）每节点一次
 *  `defineProperty`，逐次新建 `{ value, writable, … }` 会多一次分配。 */
const INVAR_DESC: PropertyDescriptor = {
  value: undefined,
  writable: true,
  enumerable: false,
  configurable: true,
};

function setRec(o: Abs, r: InvarRecord): void {
  const t = o as Record<symbol, InvarRecord | undefined>;
  if (t[INVAR] !== undefined) {
    t[INVAR] = r;
    return;
  }
  INVAR_DESC.value = r;
  Object.defineProperty(o, INVAR, INVAR_DESC);
}

export function markExtState(o: Abs, s: ExtState): Abs {
  noteHeapWrite(o);
  setRec(o, { ...recOf(o), ext: s });
  return o;
}

export function extStateOf(o: Abs): ExtState | undefined {
  return recOf(o)?.ext;
}

export function getPropFlags(o: Abs): Map<string, PropFlags> | undefined {
  return recOf(o)?.flags;
}

/** 枚举视图键（for-in / Object.keys|values|entries / Object.assign）：
 *  剔除 defineProperty 记下的 enumerable:false 自有键与 internal 私有槽
 *  （Bug 84：私有字段是内部槽，枚举面不可见；$in/$get 不走此视图）。
 *  注："#" 键空间与公共字符串键共存——`"#x" in obj` 无法区分私有 in 与
 *  字符串 in（Bug 78 混淆键设计权衡），internal 标志只来自 transpile 期
 *  PrivateName 标记，公共 {"#x":1} 不受影响。
 *
 *  **含 symbol 投影槽**（Slot.symbolKey，Bug 73/117）——本视图是
 *  CopyDataProperties 视图（原生 spread / 对象 rest / Object.assign 复制
 *  可枚举 symbol 键）。只枚举字符串键的调用点（for-in / Object.keys 家族）
 *  须改用 `enumOwnStringKeys`。 */
export function enumOwnKeys(o: Abs, slots: Record<string, unknown>): string[] {
  const flags = getPropFlags(o);
  return Object.keys(slots).filter(
    (k) =>
      !isNonEnumerable(o, k, flags) &&
      (slots[k] as { internal?: boolean } | undefined)?.internal !== true &&
      // Bug 275：inherited 槽是原型链解析槽（Object.create 镜像的 proto
      // 字段 / Error 的 name）——CopyDataProperties 只复制**自有**属性，
      // 原型链可达的键不计（原生 `{...Object.create({a:1})}` → {}）。
      (slots[k] as { inherited?: boolean } | undefined)?.inherited !== true,
  );
}

/**
 * 枚举视图的**字符串键**视图（Bug 295）：在 `enumOwnKeys` 口径上再剔除
 * **symbol 投影槽**（Slot.symbolKey）——原生 for-in / Object.keys|values|
 * entries / getOwnPropertyNames / JSON.stringify 只枚举**字符串**键。
 *
 * **不含** `Object.getOwnPropertyDescriptors`（Bug 1075）：原生 gOPDs 走
 * [[OwnPropertyKeys]]——**含** symbol 键（结果对象带真 symbol 键）。
 *
 * 与 `enumOwnKeys`（CopyDataProperties 视图，含 symbol 键）的分工见文件头
 * 不变量：把 symbol 键从 spread/assign/**对象 rest** 的拷贝链剔掉会折坏
 * @@iterator 协议槽（原生 `{...{[Symbol.iterator](){}}}` 仍可迭代；原生对象
 * rest 也拷 symbol 键——node v26 实测）。
 *
 * ⚠️ 只应切**枚举面**的调用点（for-in / keys 家族 / gOPD）；**不要**切
 * spread / 对象 rest / assign 的拷贝链（那些是 CopyDataProperties 视图）。
 */
export function enumOwnStringKeys(o: Abs, slots: Record<string, unknown>): string[] {
  const flags = getPropFlags(o);
  return Object.keys(slots).filter(
    (k) =>
      !isNonEnumerable(o, k, flags) &&
      (slots[k] as { internal?: boolean } | undefined)?.internal !== true &&
      // Bug 275：inherited 原型链槽不进自有键视图（Object.create 镜像的
      // proto 字段在原生是原型链属性——keys/JSON/for-in 均不可见）
      (slots[k] as { inherited?: boolean } | undefined)?.inherited !== true &&
      (slots[k] as { symbolKey?: boolean } | undefined)?.symbolKey !== true,
  );
}

/**
 * 键是否被标为**不可枚举**。
 *
 * flags 表存在**两套载体**约定（必须并查，否则漏判）：
 * - brand 的**内层 obj**（boxed.ts / error-family.ts / binary.ts / promise.ts
 *   等：`setPropFlags(inner, …)`）——枚举面查的是内层 obj 的槽；
 * - brand **自身**（objectProtoBrand()：`setPropFlags(a, …)`）——枚举面查的
 *   是 brand 的槽。
 * 原型对象的 `constructor` 槽（原生 enumerable:false）正是走后者 ⇒ 只查
 * 一侧 ⇒ for-in 把 `constructor` 当可枚举键发布（wrong-exact）。
 */
function isNonEnumerable(
  o: Abs,
  key: string,
  flags: Map<string, PropFlags> | undefined,
): boolean {
  if (flags?.get(key)?.enumerable === false) return true;
  if (o.shape.k === "brand") {
    const inner = o.shape.shape;
    if (inner.shape.k === "obj") {
      const innerFlags = getPropFlags(inner);
      if (innerFlags?.get(key)?.enumerable === false) return true;
    }
  }
  return false;
}

/** 该键是否出现在枚举视图（无 flags 表 = 默认 enumerable） */
export function isEnumerableView(o: Abs, key: string): boolean {
  return !isNonEnumerable(o, key, getPropFlags(o));
}

export function setPropFlags(o: Abs, key: string, f: PropFlags): void {
  noteHeapWrite(o);
  const r = recOf(o);
  const prev = r?.flags;
  const m = new Map<string, PropFlags>();
  if (prev !== undefined) prev.forEach((v, k) => void m.set(k, v));
  m.set(key, f);
  setRec(o, { ...r, flags: m });
}

/** 写路径产生新副本时迁移不变性侧表（同 migrateAccessors 模式）。
 *  记录不可变 ⇒ 副本直接共享（旧实现逐副本 `new Map(f)`；一臂 defineProperty
 *  只会换掉自己的记录，不污染另一臂）。 */
export function migrateInvariants(from: Abs, to: Abs): void {
  if (to === from) return;
  const r = recOf(from);
  if (r === undefined) return;
  // 记录不可变 ⇒ 副本直接共享（无记录时零写入：绝大多数节点走这条）。
  setRec(to, r);
}

const EXT_RANK: Record<string, number> = { nonext: 1, sealed: 2, frozen: 3 };
const EXT_BY_RANK: ExtState[] = ["nonext", "sealed", "frozen"];

registerHeapSideCodec({
  name: "invariants",
  capture(target) {
    return recOf(target) ?? HEAP_SIDE_ABSENT;
  },
  restore(target, state) {
    if (state === HEAP_SIDE_ABSENT) {
      delete (target as Record<symbol, unknown>)[INVAR];
    } else {
      setRec(target, state as InvarRecord);
    }
  },
  merge(states, baseline) {
    const records = states.filter((s): s is InvarRecord => s !== HEAP_SIDE_ABSENT) as InvarRecord[];
    if (records.length === 0) return baseline ?? HEAP_SIDE_ABSENT;
    if (records.every((r) => r === records[0])) return records[0]!;
    let rank = 0;
    let flags: Map<string, PropFlags> | undefined;
    for (const r of records) {
      rank = Math.max(rank, EXT_RANK[r.ext ?? ""] ?? 0);
      if (r.flags) {
        flags ??= new Map();
        for (const [k, f] of r.flags) {
          const prev = flags.get(k) ?? {};
          flags.set(k, {
            ...(prev.writable === false || f.writable === false
              ? { writable: false }
              : prev.writable === true || f.writable === true
                ? { writable: true }
                : {}),
            ...(prev.enumerable === false || f.enumerable === false
              ? { enumerable: false }
              : prev.enumerable === true || f.enumerable === true
                ? { enumerable: true }
                : {}),
            ...(prev.configurable === false || f.configurable === false
              ? { configurable: false }
              : prev.configurable === true || f.configurable === true
                ? { configurable: true }
                : {}),
          });
        }
      }
    }
    return { ...(rank > 0 ? { ext: EXT_BY_RANK[rank - 1]! } : {}), ...(flags ? { flags } : {}) };
  },
});

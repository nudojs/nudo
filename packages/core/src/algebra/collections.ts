/**
 * Map / Set 字面量条目追踪（C1.1 / C1.2）。
 * 按 Abs 对象身份挂 side table：`m.set("k", v)` 后同 identity 的 `m.get("k")`
 * 可回查。非字面量 key 不入表；get/has 对未知 key 保守回落。
 */

import type { Abs } from "./abs.ts";
import { currentEvalStore } from "./state/eval-store.ts";
import { activeEvalRuntimeBudgetCount } from "./state/eval-runtime-budget.ts";
import { runtimeStepBoundary, runtimeWriteBoundary } from "./state/eval-runtime-guard.ts";
import { noteHeapBytes } from "./state/heap-birth.ts";
import { abs, anyAbs, litValue, unknown, confJoin, strLit, boolLit } from "./abs.ts";
import { objOf, joinAbs, joinValuesFold } from "./objects.ts";
import { undefAbs } from "./hof.ts";
import { isDomainShared, markDomainShared } from "./len-sharing.ts";
import { NudoThrow } from "./diagnostics/nudo-throw.ts";
import { errorTypeAbs, recordMayThrow } from "./diagnostics/may-throw.ts";

type LitKey = string | number | boolean | null | undefined;
/** litKeyOf 无字面量哨兵：lit(undefined) 是合法键，不得与「无字面量」共用 undefined */
const NO_LIT_KEY: unique symbol = Symbol("nudo:no-lit-key");
type LitKeyResult = LitKey | typeof NO_LIT_KEY;

/** Estimated bytes added to collection tables by one new entry. */
const MAP_ENTRY_BYTES = 64;
const SET_ENTRY_BYTES = 48;

/** BUG-260：Map 插入序条目——宿主 Map 按**写入序**迭代，字面量键与身份键
 *  混排，两张分通道的条目表拼不出真实顺序，必须另记。 */
type MapOrderEntry = { kind: "lit"; key: LitKey } | { kind: "ident"; key: Abs };

/** shadow 序列的分块（不可变；追加新建块，旧块可跨 fork 共享） */
type ShadowChunk = { readonly values: readonly Abs[]; readonly prev: ShadowChunk | null };
const SHADOW_CHUNK = 16;

/**
 * 不可变 shadow 序列：push 序 + 增量左折叠。
 *
 * 为什么要不可变：未知键写入会把表撑到百万级（抽象键在递归里每次写都追加），
 * 而 fork 每个臂都 `cloneMapTable` 一次——旧实现 `[...shadowValues]` 复制整条
 * 数组（leq 自分析实测 474 次 clone、臂长千万级），4GB 堆直接爆。分块链让
 * clone 共享全部历史，追加只新建一个 ≤16 元素的块（摊还 O(1)）。
 *
 * `fold` 与按序 `joinAll` 逐字节同值（join 只依赖顺序）：mapGetEntry 的
 * 未知键读取只折「上次读取之后新增的尾部」（每个元素一生只折一次）。
 */
class ShadowList implements Iterable<Abs> {
  private flatCache?: readonly Abs[];
  private foldValue: Abs | undefined;
  private foldedCount: number;
  constructor(
    private readonly head: ShadowChunk | null,
    private readonly len: number,
    foldValue: Abs | undefined,
    foldedCount: number,
  ) {
    this.foldValue = foldValue;
    this.foldedCount = foldedCount;
  }
  get length(): number {
    return this.len;
  }
  /** 按 push 序的左折叠；惰性——写入后无人读时不算（cli 面写入 >> 读取）。 */
  get fold(): Abs | undefined {
    this.ensureFolded();
    return this.foldValue;
  }
  append(v: Abs): ShadowList {
    const head = this.head;
    const next: ShadowChunk =
      head !== null && head.values.length < SHADOW_CHUNK
        ? { values: [...head.values, v], prev: head.prev }
        : { values: [v], prev: head };
    // 未折部分随 chunk 链共享；只把已折前缀的缓存抄给新版本。
    return new ShadowList(next, this.len + 1, this.foldValue, this.foldedCount);
  }
  private ensureFolded(): void {
    if (this.foldedCount === this.len) return;
    const need = this.len - this.foldedCount;
    const chunks: (readonly Abs[])[] = [];
    let have = 0;
    for (let c = this.head; c !== null && have < need; c = c.prev) {
      chunks.push(c.values);
      have += c.values.length;
    }
    // chunks 是「新→旧」；从最旧一段开始，跳过不属于未折部分的元素。
    let skip = have - need;
    let acc = this.foldValue;
    for (let k = chunks.length - 1; k >= 0; k--) {
      const values = chunks[k]!;
      for (let i = 0; i < values.length; i++) {
        if (skip > 0) {
          skip--;
          continue;
        }
        const v = values[i]!;
        acc = acc === undefined ? v : joinAbs(acc, v);
      }
    }
    this.foldValue = acc;
    this.foldedCount = this.len;
  }
  materialize(): readonly Abs[] {
    if (this.flatCache) return this.flatCache;
    const chunks: (readonly Abs[])[] = [];
    for (let c = this.head; c !== null; c = c.prev) chunks.push(c.values);
    const out: Abs[] = new Array(this.len);
    let i = 0;
    for (let k = chunks.length - 1; k >= 0; k--) {
      for (const v of chunks[k]!) out[i++] = v;
    }
    this.flatCache = out;
    return out;
  }
  [Symbol.iterator](): Iterator<Abs> {
    return this.materialize()[Symbol.iterator]();
  }
}
const EMPTY_SHADOW = new ShadowList(null, 0, undefined, 0);
/** 键不可知的 shadow 条目的键位（条目迭代投影 `[unknown, v]`） */
const unkKey: Abs = abs({ k: "unknown" }, undefined, undefined, "partial");

/**
 * shadow 通道条目上限。`new Map()` 在源里只出现一次、却被抽象执行里每个
 * 动态调用写一遍（抽象表按 source site 建模），未知键写入因此可以无界增长：
 * leq.ts 的自分析在 4GB 堆里写到千万级仍不收敛（真值域每轮都在变宽）。
 * 超过上限后先按引用身份去重（同一 Abs 对象重复写入只留首个代表——join
 * 幂等，值域不变；leq 正是「同一对象反复写」）；去重后的代表数再次满员又
 * 来了全新身份时**不丢值**，而是把通道整体放宽为 unknown（上近似，与
 * MAX_UNION_WIDTH 同一纪律：超限上近似，不截断值集）。
 * 131072 > 全部仓库语料实测峰值（template.ts 73855），因此正常文件逐字节不变。
 */
export const SHADOW_BUDGET = 131072;

type ShadowSeen = Set<Abs>;

type MapTable = {
  byLit: Map<LitKey, Abs>;
  /** 非字面量 key 写入的值（get 未知 key 时 join 用；保持 push 序，
   *  含重复——join 的中间结果与槽序依赖完整序列，不能去重）。 */
  shadowValues: ShadowList;
  /** 超过 {@link SHADOW_BUDGET} 后启用的身份去重索引 */
  shadowSeen?: ShadowSeen;
  /** 去重后代表数再次满员且来了全新身份 → 通道整体放宽为 unknown（上近似） */
  shadowWidened?: boolean;
  /**
   * shadow 条目的键（与 shadowValues 同序同长）：抽象键写入保留键 Abs，
   * 条目迭代的键域不再丢成 unknown；键不可知的位置记 unknown 键单例
   * （{@link unkKey}）。缺省 = 迄今全部键不可知（不为全 unknown 的链分配）。
   */
  shadowKeys?: ShadowList;
  /** 身份去重丢弃的写入所带的键（并入各 shadow 条目的键域，键域不因去重丢失） */
  shadowKeyExtra?: Abs;
  /**
   * Bug 88：身份键条目（同一非字面量值——对象/函数/brand/any 绑定——
   * 重复写不重复计数）。键不可字面量化但有可判身份（identKeyOf），
   * size/keys/entries 仍可折 exact；无身份键的非字面量写入仍走
   * shadowValues（size 保守）。
   */
  identEntries: Array<{ key: Abs; value: Abs }>;
  /** BUG-260：键插入序（宿主 Map 语义：重写既有键不换位、delete 后再写换到末尾） */
  order: MapOrderEntry[];
  /**
   * BUG-230：条目表**非权威**——构造源是抽象/未知可迭代（any / unknown /
   * 无界数组），byLit/identEntries 只是**代表条目**，真实基数不可知。
   * ⇒ size 折 `number`(path)、has 折 partial、get 不再折精确 miss。
   */
  cardinalityUnknown?: true;
  /** 抽象分支并入后「可能不存在」的字面量键（get/has 需保守） */
  maybeAbsent?: Set<LitKey>;
};

type SetTable = {
  elements: Abs[];
  /**
   * fork 后 membership 不确定。
   * - `true`：整表不确定（未知 delete / 非字面量元素混杂）
   * - `Set<LitKey>`：这些字面 key 可能在部分臂缺失（跨臂 delete 不同元素时，长度启发式不够）
   */
  maybeAbsent?: true | Set<LitKey>;
  /** BUG-230：同 MapTable.cardinalityUnknown（elements 只是代表元素） */
  cardinalityUnknown?: true;
  /**
   * 表内两个元素可能 SameValueZero 相等（抽象值与同值类的其它元素）⇒
   * `elements.length` 只是真实基数的上界。membership 事实仍然确切
   * （has 照折），只有基数不确切（size / 展开长度）。
   */
  elementsMayCollide?: true;
  /** 碰撞判定的增量摘要（见 noteSetCollide）：全部元素 / 其中抽象元素的值类掩码 */
  collideAll?: number;
  collideAbs?: number;
};

const mapTables = new WeakMap<object, MapTable>();
const setTables = new WeakMap<object, SetTable>();

/** $fork 抽象分支：每侧独立 overlay，避免身份表被另一侧 set 污染。
 *  惰性：无集合写入时不分配 WeakMap（fork 热路径上无 Map/Set 是常态）。 */
type ArmOverlay = WeakMap<object, { map?: MapTable; set?: SetTable }>;

/** Per-store arm overlay stack for the current collector scope. */
function currentArmOverlays(): (ArmOverlay | null)[] {
  return currentEvalStore().collectionArmOverlays as unknown as (ArmOverlay | null)[];
}

export function pushCollectionArm(): void {
  currentArmOverlays().push(null);
}

/**
 * 当前是否处在 `$fork` / `$switch` 的**抽象分支臂**内（臂可能不执行）。
 * 臂内的写只对臂内可见——与臂隔离无关的侧表（如宿主函数门面的用户槽，
 * 见 containers/member.ts 的 `setHostMember`）据此决定写落原对象还是落快照副本。
 */
export function inForkArmScope(): boolean {
  return currentArmOverlays().length > 0;
}

export function popCollectionArm(): ArmOverlay | undefined {
  return currentArmOverlays().pop() ?? undefined;
}

function topArmOverlay(): ArmOverlay {
  const overlays = currentArmOverlays();
  const i = overlays.length - 1;
  let top = overlays[i];
  if (!top) {
    top = new WeakMap();
    overlays[i] = top;
  }
  return top;
}

function cloneMapTable(t: MapTable): MapTable {
  return {
    byLit: new Map(t.byLit),
    shadowValues: t.shadowValues,
    shadowSeen: t.shadowSeen ? new Set(t.shadowSeen) : undefined,
    shadowWidened: t.shadowWidened,
    shadowKeys: t.shadowKeys,
    shadowKeyExtra: t.shadowKeyExtra,
    identEntries: t.identEntries.map((e) => ({ ...e })),
    // 序条目是不可变记录：浅拷贝即可（ident 键 Abs 的身份语义要求共享引用）
    order: [...t.order],
    cardinalityUnknown: t.cardinalityUnknown,
    maybeAbsent: t.maybeAbsent ? new Set(t.maybeAbsent) : undefined,
  };
}

function cloneSetTable(t: SetTable): SetTable {
  return {
    elements: [...t.elements],
    cardinalityUnknown: t.cardinalityUnknown,
    elementsMayCollide: t.elementsMayCollide,
    collideAll: t.collideAll,
    collideAbs: t.collideAbs,
    maybeAbsent:
      t.maybeAbsent instanceof Set ? new Set(t.maybeAbsent) : t.maybeAbsent,
  };
}

function estimateMapTableCloneBytes(t: MapTable): number {
  return (
    64 +
    t.byLit.size * 48 +
    t.identEntries.length * 48 +
    t.order.length * 16 +
    (t.shadowSeen ? t.shadowSeen.size * 16 : 0) +
    (t.maybeAbsent ? t.maybeAbsent.size * 8 : 0)
  );
}

function estimateSetTableCloneBytes(t: SetTable): number {
  return (
    48 +
    t.elements.length * SET_ENTRY_BYTES +
    (t.maybeAbsent instanceof Set ? t.maybeAbsent.size * 8 : 0)
  );
}

/** 未知键写入：追加（折叠惰性，读到才算，结果与 joinAll 同序同值）。
 *  达到 {@link SHADOW_BUDGET} 后进入身份去重模式（见 enterShadowBudget）。
 *  `key` 是该写入的键 Abs（缺省 / unknown 键 ⇒ 键不可知）：与值同序留在
 *  shadowKeys，只供条目迭代投影键域——get / has / size 只读值链，口径不变。 */
function pushShadowValue(t: MapTable, v: Abs, key: Abs = unkKey): void {
  // 已放宽为 unknown：上近似已覆盖任何后续值，不再追加
  if (t.shadowWidened) return;
  const seen = t.shadowSeen;
  if (seen) {
    // 同一 Abs 对象重复写：join 幂等，跳过不改变值域
    if (seen.has(v)) {
      noteShadowKeyExtra(t, key);
      return;
    }
    // 去重后的代表数再次满员又来了全新身份：不得丢值 → 通道整体放宽为
    // unknown（与 MAX_UNION_WIDTH 同一纪律：超限上近似，不截断值集）
    if (t.shadowValues.length >= SHADOW_BUDGET) {
      t.shadowWidened = true;
      return;
    }
    seen.add(v);
    t.shadowValues = t.shadowValues.append(v);
    t.shadowKeys = appendShadowKey(t.shadowKeys, key, t.shadowValues.length - 1);
    return;
  }
  t.shadowValues = t.shadowValues.append(v);
  t.shadowKeys = appendShadowKey(t.shadowKeys, key, t.shadowValues.length - 1);
  if (t.shadowValues.length >= SHADOW_BUDGET) enterShadowBudget(t);
}

/** shadow 键链追加：键全部不可知的表不分配链；首个可判键到达时补齐 unknown 前缀 */
function appendShadowKey(
  keys: ShadowList | undefined,
  key: Abs,
  index: number,
): ShadowList | undefined {
  if (key === unkKey) return keys?.append(key);
  return (keys ?? unknownKeys(index)).append(key);
}

function unknownKeys(n: number): ShadowList {
  let list = EMPTY_SHADOW;
  for (let i = 0; i < n; i++) list = list.append(unkKey);
  return list;
}

/** 去重丢弃的写入的键并入键域上界（值已有代表，键仍可能出现在真实条目里） */
function noteShadowKeyExtra(t: MapTable, key: Abs): void {
  if (key === unkKey) return;
  t.shadowKeyExtra = t.shadowKeyExtra ? joinAbs(t.shadowKeyExtra, key) : key;
}

/** 通道达上限：按引用身份去重重建，并启用后续写入的身份判定。
 *  新序列首次被读时按去重后的顺序折叠——join 只依赖顺序，同值合并后结果同值。 */
function enterShadowBudget(t: MapTable): void {
  const ids = new Set<Abs>();
  const vs = t.shadowValues.materialize();
  const ks = t.shadowKeys?.materialize();
  let list = EMPTY_SHADOW;
  let keys: ShadowList | undefined;
  for (let i = 0; i < vs.length; i++) {
    const v = vs[i]!;
    const key = ks?.[i] ?? unkKey;
    if (ids.has(v)) {
      noteShadowKeyExtra(t, key);
      continue;
    }
    ids.add(v);
    list = list.append(v);
    keys = appendShadowKey(keys, key, list.length - 1);
  }
  t.shadowValues = list;
  t.shadowKeys = keys;
  t.shadowSeen = ids;
}

/** shadow 通道的整体 join（仅当 byLit/ident 前缀为空时等价于 joinAll 全表）。
 *  已放宽的通道值域是 unknown（上近似），不再返回代表条目的联合。 */
function shadowJoin(t: MapTable): Abs | undefined {
  if (t.shadowWidened) return unknown;
  return t.shadowValues.fold;
}

function setAbsentKey(t: SetTable | undefined, k: LitKey): boolean {
  if (!t) return false;
  if (t.maybeAbsent === true) return true;
  return t.maybeAbsent instanceof Set && t.maybeAbsent.has(k);
}

function setAnyAbsent(t: SetTable | undefined): boolean {
  if (!t) return false;
  return t.maybeAbsent === true || (t.maybeAbsent instanceof Set && t.maybeAbsent.size > 0);
}

// ---------------------------------------------------------------------------
// Set 基数：元素可能碰撞
//
// `elements` 是去重后的条目表，但去重只认字面量（SameValueZero）与身份键。
// 抽象值（prim 域 / 域共享代表 / any / sum）彼此、与同值类的其它元素都可能
// 是同一个具体值：`new Set([s1, s2])` 的 size 是 1 或 2，`elements.length`
// 只是上界。此时 membership 事实仍然确切（has 照折），基数不确切。
//
// 判定按值类（位掩码）做：只有同值类的两个元素才可能相等；特定值（字面量 /
// 引用身份键）彼此恒不等，只与既有的抽象元素碰撞；any / unknown 与任何元素
// 都可能同值。摘要增量维护（入表 O(1)），元素集变化（删除 / fork 合并）时
// 整体重建。
// ---------------------------------------------------------------------------

const COLLIDE_STRING = 1 << 0;
const COLLIDE_NUMBER = 1 << 1;
const COLLIDE_BOOLEAN = 1 << 2;
const COLLIDE_BIGINT = 1 << 3;
const COLLIDE_SYMBOL = 1 << 4;
const COLLIDE_REF = 1 << 5;
const COLLIDE_ANY = (1 << 6) - 1;

/** 抽象元素可能落入的值类（位掩码）；never 无值类 */
function collideMask(a: Abs): number {
  const k = a.shape.k;
  if (k === "any" || k === "unknown") return COLLIDE_ANY;
  if (k === "sum") {
    let m = 0;
    for (const mem of a.shape.members) m |= collideMask(mem);
    return m;
  }
  if (k === "prim") {
    switch (a.shape.type) {
      case "string":
        return COLLIDE_STRING;
      case "number":
        return COLLIDE_NUMBER;
      case "boolean":
        return COLLIDE_BOOLEAN;
      case "bigint":
        return COLLIDE_BIGINT;
      case "symbol":
        return COLLIDE_SYMBOL;
      default:
        return 0;
    }
  }
  if (k === "never") return 0;
  // obj / arr / tuple / fn / brand / eff：域共享代表值只可能与另一个引用相等
  return COLLIDE_REF;
}

/** 元素入表后登记碰撞（去重之后调用） */
function noteSetCollide(t: SetTable, el: Abs): void {
  if (t.elementsMayCollide) return;
  const m = collideMask(el);
  if (m === 0) return;
  const all = t.collideAll ?? 0;
  // any / unknown 无值类约束，可能与**任何**其它元素同值——Bug 88 的绑定级
  // 身份键只保证「同绑定去重」，不保证两个绑定恒不等 ⇒ 开放元素对后续
  // 元素一律按抽象元素登记（进 collideAbs），自身入表时表非空即碰撞
  if (m & (t.collideAbs ?? 0)) t.elementsMayCollide = true;
  if (isLitKey(litKeyOf(el)) || identKeyOf(el) !== undefined) {
    if (m === COLLIDE_ANY) {
      if (all !== 0) t.elementsMayCollide = true;
      t.collideAbs = (t.collideAbs ?? 0) | m;
    }
  } else {
    if (m & all) t.elementsMayCollide = true;
    t.collideAbs = (t.collideAbs ?? 0) | m;
  }
  t.collideAll = all | m;
}

/** 元素集变化后按当前表重建碰撞摘要 */
function reindexSetCollide(t: SetTable): void {
  delete t.elementsMayCollide;
  delete t.collideAll;
  delete t.collideAbs;
  for (const el of t.elements) noteSetCollide(t, el);
}

/**
 * 条目表的 membership 事实是否确切：代表表（cardinalityUnknown）、fork 后
 * 不确定（maybeAbsent / Map shadow）⇒ 否。基数另有独立口径——Set 元素可能
 * 碰撞时 membership 确切而基数不确切，见 {@link collectionExactLen}。
 */
function membersExact(c: Abs): boolean {
  if (isSetAbs(c)) {
    const t = setTableForRead(c);
    return !!t && !t.cardinalityUnknown && !setAnyAbsent(t);
  }
  if (isMapAbs(c)) {
    const t = mapTableForRead(c);
    return (
      !!t &&
      !t.cardinalityUnknown &&
      t.shadowValues.length === 0 &&
      !(t.maybeAbsent && t.maybeAbsent.size > 0)
    );
  }
  return false;
}

/**
 * 合并 fork 各臂 overlay → 全局表（由 endCollectionFork 实现）。
 * 保留导出名以免外部测试/调用点漂移。
 */
export function mergeCollectionArms(arms: Array<ArmOverlay | undefined | null>): void {
  endCollectionFork(arms);
}

/** $fork 用：记录本 fork 探索中被写过的 identity。
 *  惰性：无写入时栈槽为 null（fork 常态），避免每 fork 分配 Set。 */
function currentForkTouchedStack(): (Set<object> | null)[] {
  return currentEvalStore().collectionForkTouchedStack;
}

export function beginCollectionFork(): void {
  currentForkTouchedStack().push(null);
}

export function noteCollectionWrite(id: object): void {
  if (activeEvalRuntimeBudgetCount !== 0) {
    runtimeWriteBoundary();
    noteHeapBytes(32);
  }
  const stack = currentForkTouchedStack();
  const i = stack.length - 1;
  if (i < 0) return;
  let top = stack[i];
  if (!top) {
    top = new Set();
    stack[i] = top;
  }
  top.add(id);
}

export function endCollectionFork(arms: Array<ArmOverlay | undefined | null>): void {
  const touched = currentForkTouchedStack().pop();
  // 无集合写入 → 零 merge（fork 热路径快出）
  if (!touched || touched.size === 0) return;
  // 空臂槽位必须计入 perArm.length（条件写入的 maybeAbsent 依赖臂计数）
  if (arms.length === 0) return;
  // 嵌套 fork：外层臂 overlay 仍在栈上时，merge 结果只能写入当前臂，
  // 绝不能落盘全局——否则兄弟臂未写时会读到内层污染。
  // 外层臂可能尚未 materialize（惰性 overlay）——commit 时再建，不能落全局。
  const overlays = currentArmOverlays();
  const nested = overlays.length > 0;
  const outerArm = nested ? overlays[overlays.length - 1] : undefined;
  const commitMap = (id: object, merged: MapTable): void => {
    if (nested) {
      const outer = topArmOverlay();
      const e = outer.get(id) ?? {};
      outer.set(id, { ...e, map: merged });
    } else {
      mapTables.set(id, merged);
    }
  };
  const commitSet = (id: object, merged: SetTable): void => {
    if (nested) {
      const outer = topArmOverlay();
      const e = outer.get(id) ?? {};
      outer.set(id, { ...e, set: merged });
    } else {
      setTables.set(id, merged);
    }
  };
  for (const id of touched) {
    const armTables: Array<MapTable | undefined> = [];
    const armSetTables: Array<SetTable | undefined> = [];
    let anyMap = false;
    let anySet = false;
    for (const arm of arms) {
      const e = arm?.get(id);
      if (e?.map) {
        anyMap = true;
        armTables.push(e.map);
      } else if (anyMap || armTables.length > 0) {
        armTables.push(undefined);
      }
      if (e?.set) {
        anySet = true;
        armSetTables.push(e.set);
      } else if (anySet || armSetTables.length > 0) {
        armSetTables.push(undefined);
      }
    }
    // 对齐各臂：未写入的臂用基表（嵌套时优先读外层 overlay，再读全局）
    if (anyMap || armTables.some(Boolean)) {
      const base =
        (nested ? mapTableForReadBase(outerArm, id) : mapTables.get(id)) ?? emptyMapTable();
      const perArm: MapTable[] = arms.map((arm) => {
        const e = arm?.get(id);
        return e?.map ?? cloneMapTable(base);
      });
      const merged: MapTable = { byLit: new Map(), shadowValues: EMPTY_SHADOW, identEntries: [], order: [], maybeAbsent: new Set() };
      // BUG-230：任一臂的条目表是代表表 ⇒ 合并结果基数仍不可知
      if (perArm.some((t) => t.cardinalityUnknown)) merged.cardinalityUnknown = true;
      // 任一臂通道已放宽 ⇒ 合并后的值域同样是 unknown
      if (perArm.some((t) => t.shadowWidened)) merged.shadowWidened = true;
      const keyArms = new Map<LitKey, number>();
      const forcedAbsent = new Set<LitKey>();
      // Bug 88：身份键条目按臂计数——全臂在场的键保 exact（值 join），
      // 部分臂在场 → 键可能缺席 → 值降级 shadowValues（size/get 保守）
      const identArms = new Map<object, { key: Abs; value: Abs; count: number }>();
      for (const t of perArm) {
        for (const [k, v] of t.byLit) {
          const prev = merged.byLit.get(k);
          merged.byLit.set(k, prev ? joinAbs(prev, v) : v);
          keyArms.set(k, (keyArms.get(k) ?? 0) + 1);
        }
        // shadow 条目连同键一起重放（各臂的键域随并集保留）
        const sKeys = t.shadowKeys?.materialize();
        let si = 0;
        for (const sv of t.shadowValues) pushShadowValue(merged, sv, sKeys?.[si++] ?? unkKey);
        if (t.shadowKeyExtra) noteShadowKeyExtra(merged, t.shadowKeyExtra);
        for (const e of t.identEntries) {
          const ik = refIdentKeyOf(e.key) ?? (e.key as object);
          const prev = identArms.get(ik);
          if (prev) {
            prev.value = joinAbs(prev.value, e.value);
            prev.count++;
          } else {
            identArms.set(ik, { key: e.key, value: e.value, count: 1 });
          }
        }
        // 未知 key delete 只标 maybeAbsent、byLit 仍保留：键计数不够，必须并集
        if (t.maybeAbsent) {
          for (const k of t.maybeAbsent) forcedAbsent.add(k);
        }
      }
      for (const [k, count] of keyArms) {
        if (count < perArm.length) merged.maybeAbsent!.add(k);
      }
      for (const k of forcedAbsent) merged.maybeAbsent!.add(k);
      for (const e of identArms.values()) {
        if (e.count >= perArm.length) merged.identEntries.push({ key: e.key, value: e.value });
        else pushShadowValue(merged, e.value, e.key);
      }
      // BUG-260：合并插入序——按臂序首次出现（跨臂顺序本身是抽象并集）
      const litOrdered = new Set<LitKey>();
      const identOrdered = new Set<object>();
      const pushOrder = (o: MapOrderEntry): void => {
        if (o.kind === "lit") {
          if (!merged.byLit.has(o.key) || litOrdered.has(o.key)) return;
          litOrdered.add(o.key);
        } else {
          const ik = refIdentKeyOf(o.key);
          if (ik === undefined || identOrdered.has(ik)) return;
          // 降级到 shadowValues 的条目无插入序可言（键未知的位置）
          if (!merged.identEntries.some((e) => refIdentKeyOf(e.key) === ik)) return;
          identOrdered.add(ik);
        }
        merged.order.push(o);
      };
      for (const t of perArm) for (const o of t.order) pushOrder(o);
      // 兜底：表内有条目但序里缺失（投影不得丢条目）
      for (const k of merged.byLit.keys()) pushOrder({ kind: "lit", key: k });
      for (const e of merged.identEntries) pushOrder({ kind: "ident", key: e.key });
      if (merged.maybeAbsent!.size === 0) delete merged.maybeAbsent;
      commitMap(id, merged);
    }
    if (anySet || armSetTables.some(Boolean)) {
      const base =
        (nested ? setTableForReadBase(outerArm, id) : setTables.get(id)) ?? emptySetTable();
      const perArm: SetTable[] = arms.map((arm) => {
        const e = arm?.get(id);
        return e?.set ?? cloneSetTable(base);
      });
      const seen = new Set<LitKey>();
      const mergedEls: Abs[] = [];
      // per-key 臂计数（对齐 Map merge）：跨臂 delete 不同字面 key、长度相同也必须 maybeAbsent
      const litArmCount = new Map<LitKey, number>();
      const forcedAbsent = new Set<LitKey>();
      // Bug 88：身份键元素跨臂并集去重（同身份 = 原生同一对象），臂计数对齐
      // 字面 key——部分臂在场 → membership 不确定（wholeUncertain）
      const identSeen = new Set<object>();
      const identArmCount = new Map<object, number>();
      let wholeUncertain = false;
      let hasNonLit = false;
      for (const t of perArm) {
        if (t.maybeAbsent === true) wholeUncertain = true;
        if (t.maybeAbsent instanceof Set) {
          for (const k of t.maybeAbsent) forcedAbsent.add(k);
        }
        const armLits = new Set<LitKey>();
        const armIdents = new Set<object>();
        for (const el of t.elements) {
          const lk = litKeyOf(el);
          if (isLitKey(lk)) {
            if (!seen.has(lk)) {
              seen.add(lk);
              mergedEls.push(el);
            }
            armLits.add(lk);
          } else {
            const ik = identKeyOf(el);
            if (ik !== undefined) {
              if (!identSeen.has(ik)) {
                identSeen.add(ik);
                mergedEls.push(el);
              }
              armIdents.add(ik);
            } else {
              hasNonLit = true;
              mergedEls.push(el);
            }
          }
        }
        for (const k of armLits) {
          litArmCount.set(k, (litArmCount.get(k) ?? 0) + 1);
        }
        for (const ik of armIdents) {
          identArmCount.set(ik, (identArmCount.get(ik) ?? 0) + 1);
        }
      }
      const maybeKeys = new Set<LitKey>();
      if (wholeUncertain || hasNonLit) {
        wholeUncertain = true;
      } else {
        for (const [k, count] of litArmCount) {
          if (count < perArm.length) maybeKeys.add(k);
        }
        for (const k of forcedAbsent) maybeKeys.add(k);
        // Bug 88：身份键部分臂在场 → 该元素 membership 不确定 → 整表不确定
        for (const count of identArmCount.values()) {
          if (count < perArm.length) wholeUncertain = true;
        }
      }
      const mergedSet: SetTable = {
        elements: mergedEls,
        // BUG-230：任一臂的元素表是代表表 ⇒ 合并结果基数仍不可知
        cardinalityUnknown: perArm.some((t) => t.cardinalityUnknown) ? true : undefined,
        maybeAbsent: wholeUncertain
          ? true
          : maybeKeys.size > 0
            ? maybeKeys
            : undefined,
      };
      // 元素可能碰撞 ⇒ 基数上界（跨臂并入的抽象元素之间同样可能相等）
      reindexSetCollide(mergedSet);
      commitSet(id, mergedSet);
    }
  }
}

function mapTableForReadBase(arm: ArmOverlay | null | undefined, id: object): MapTable | undefined {
  return arm?.get(id)?.map ?? mapTables.get(id);
}

function setTableForReadBase(arm: ArmOverlay | null | undefined, id: object): SetTable | undefined {
  return arm?.get(id)?.set ?? setTables.get(id);
}

function emptyMapTable(): MapTable {
  return { byLit: new Map(), shadowValues: EMPTY_SHADOW, identEntries: [], order: [] };
}

function emptySetTable(): SetTable {
  return { elements: [] };
}

function brandOf(name: string): Abs {
  return abs(
    { k: "brand", name, shape: objOf({}) },
    undefined,
    undefined,
    "path",
  );
}

function litKeyOf(a: Abs | undefined): LitKeyResult {
  if (!a) return NO_LIT_KEY;
  // 仅 term lit 是字面量键（含 lit(undefined)）；抽象 Abs → NO_LIT_KEY
  if (a.term?.op === "lit") return a.term.value as LitKey;
  return NO_LIT_KEY;
}

function isLitKey(x: LitKeyResult): x is LitKey {
  return x !== NO_LIT_KEY;
}

/** SameValueZero（JS Set/Map 键语义）：NaN 相等、+0/-0 相等 */
function sameValueZeroKey(a: LitKeyResult, b: LitKeyResult): boolean {
  if (a === NO_LIT_KEY || b === NO_LIT_KEY) return false;
  if (a === b) return true;
  return typeof a === "number" && typeof b === "number" && Number.isNaN(a) && Number.isNaN(b);
}

/**
 * Bug 88：**引用语义**身份键——同键 ⇒ 原生同一引用值（SameValueZero 相等）。
 * 引用语义形态（obj/arr/tuple/fn/brand/eff + symbol）以 **Abs 引用** 为身份：
 * 同一创建事件 / 同一绑定的别名传播（变量赋值、槽位存取、函数传参）复用
 * 同一 Abs 引用（instance-id.ts 同一健全性依据，strictEqAbs 同引用臂同口径）。
 * 不可作身份键（返回 undefined）：
 * - 字面量键（走 byLit 通道，含 lit(undefined)/NaN）；
 * - 域共享值（len-sharing.ts：xs[0]/xs[1] 元素域分发、回调元素实参）——
 *   同一 Abs 代表**多个**具体值，去重会假 1；
 * - 抽象 prim 域（无 lit term 的 number/string/bool/bigint）、any/unknown、
 *   sum——同 Abs 只保证同抽象域，不保证同具体值。
 * 该谓词可安全用于「未命中 ⇒ 一定不存在」的精确 miss 折叠：引用值与
 * 字面量/其它引用恒不等（fresh instance 身份，strictEqAbs 同口径）。
 */
function refIdentKeyOf(a: Abs | undefined): object | undefined {
  if (!a) return undefined;
  if (isLitKey(litKeyOf(a))) return undefined;
  if (isDomainShared(a)) return undefined;
  if (isOpaqueBrandKey(a)) return undefined; // 构造器失败 bare 实例：非确定引用
  const k = a.shape.k;
  if (k === "obj" || k === "arr" || k === "tuple" || k === "fn" || k === "brand" || k === "eff") {
    return a as object;
  }
  // symbol：同引用同符号（strictEqAbs 同口径；symbol-id 侧表另有细分，此处只取同引用恒等）
  if (k === "prim" && a.shape.type === "symbol") return a as object;
  return undefined;
}

/** 键是 opaque brand（内层 unknown，如方法桥 bare 实例）：任何集合查询
 *  都必须是保守未知，不得从其它键的表项 join 出精确值（构造器失败留下
 *  的半初始化条目不能当作该接收者的真实状态）。 */
function isOpaqueBrandKey(a: Abs | undefined): boolean {
  return !!a && a.shape.k === "brand" && (a.shape as { shape: Abs }).shape.shape.k === "unknown";
}

function opaqueBoolAbs(): Abs {
  return abs({ k: "prim", type: "boolean" }, undefined, undefined, "path");
}

/**
 * Bug 88：**绑定级**身份键 = 引用语义键 + 非单例 any/unknown 绑定值
 * （逐形参/逐成员铸造的新 Abs，如 check 入口的 any 形参）。同一 Abs 引用
 * = 同一绑定/同一创建事件 → 原生同一值，可用于**同绑定去重**（add 侧）；
 * 但 any/unknown 键原生可能恰为某字面量/其它引用（形参无约束），**不得**
 * 用于精确 miss / 键域全特定 / Map 键通道（那类判断用 refIdentKeyOf）。
 * 全局共享单例 anyAbs/unknown（失败兜底值跨来源复用同一引用）除外。
 * 注意：两个**不同**身份键只代表「不同绑定/创建事件」，原生仍可能巧合
 * 同引用（s.add(x); s.add(y) 两 any 形参实参相同对象）——该残余过近似
 * 是既有口径（此前同样折 exact 计数），不在 Bug 88 范围。
 */
function identKeyOf(a: Abs | undefined): object | undefined {
  const ref = refIdentKeyOf(a);
  if (ref !== undefined || !a) return ref;
  const k = a.shape.k;
  if ((k === "any" || k === "unknown") && a !== anyAbs && a !== unknown) return a as object;
  return undefined;
}

export function isMapAbs(a: Abs | undefined): boolean {
  return !!a && a.shape.k === "brand" && a.shape.name === "Map";
}

export function isSetAbs(a: Abs | undefined): boolean {
  return !!a && a.shape.k === "brand" && a.shape.name === "Set";
}

/**
 * BUG-230：从可迭代 Abs 抽取「元素代表表 + 基数是否确切」。
 *
 * `els` 首先是**元素类型**的代表（抽象数组只给 1 个代表元素），只有
 * `exact === true` 时它才同时是**真实条目表**、`els.length` 才是真实基数。
 * 抽象/未知可迭代（any / unknown / 无界 arr / 含抽象成员的 sum）必须
 * `exact === false`——把代表表当真实表会折出宿主不可能产出的 exact 0/1。
 * nullish 字面量（new Set(null) / new Set(undefined)）是合法空容器 → exact。
 */
type ElementsFrom = { els: Abs[]; exact: boolean };

function elementsFrom(iterable: Abs | undefined): ElementsFrom {
  if (!iterable) return { els: [], exact: true }; // 缺省 ≡ 无实参 → 空容器
  // nullish 字面量：空容器（native new Set(null).size === 0，确切）
  if (iterable.term?.op === "lit" && iterable.term.value == null) {
    return { els: [], exact: true };
  }
  if (iterable.shape.k === "tuple") {
    // rest 尾段：代表元入表、基数不可知（同 arr）
    if (iterable.shape.rest !== undefined) {
      return {
        els: [...iterable.shape.elements, markDomainShared(iterable.shape.rest)],
        exact: false,
      };
    }
    return { els: [...iterable.shape.elements], exact: true };
  }
  if (iterable.shape.k === "arr") {
    // 抽象数组：保留单元素类型（真实长度不可知）；有界展开交给 for-of 路径
    return { els: [iterable.shape.element], exact: false };
  }
  if (iterable.shape.k === "sum") {
    // 成员并集：任一无界成员（arr / any / unknown）⇒ 整体基数不可知
    const parts = iterable.shape.members.map((m) => elementsFrom(m));
    return { els: parts.flatMap((p) => p.els), exact: parts.every((p) => p.exact) };
  }
  // 字符串字面量：按 code point 迭代（new Set('aab') → {a,b}）
  const svR = litValue(iterable);
  const sv = svR.ok && typeof svR.value === "string" ? svR.value : undefined;
  if (typeof sv === "string") {
    return { els: [...sv].map((c) => strLit(c)), exact: true };
  }
  // Set/Map 拷贝：条目表（Map 条目是 [k,v] 元组）；基数随源表是否确切。
  // Set 源只问 membership：源元素可能碰撞时拷贝仍是一张确切的成员表
  // （碰撞标记由 makeSetAbs 逐元素重建），has 精度不因拷贝丢失
  if (isSetAbs(iterable)) {
    return {
      els: [...setElementsAbs(iterable)],
      exact: membersExact(iterable),
    };
  }
  if (isMapAbs(iterable)) {
    return {
      els: [...mapEntriesAbs(iterable)],
      exact: collectionExactLen(iterable) !== undefined,
    };
  }
  // any / unknown / 抽象 prim / obj：迭代性与基数皆不可知
  return { els: [], exact: false };
}

/** Bug 43：CanBeHeldWeakly 校验分类（FinalizationRegistry.register/unregister 弱键；
 *  Bug 8 起也供集合构造器条目键复用。自 builtins/error.ts 移入本内核叶子，
 *  避免 collections ↔ builtins 新环，单一口径。） */
export type WeakHeldClass = { k: "ok" } | { k: "def" } | { k: "may" };

/**
 * Bug 43：ES CanBeHeldWeakly 分类——对象形态（obj/tuple/arr/fn/brand/eff）
 * 与 symbol 是合法弱键（node 26 实测 register(Symbol(),1) 不抛）；
 * number/string/boolean/bigint 字面量与 nullish 字面量/缺省 ≡ undefined
 * → 确定非弱键；抽象 prim/any/unknown/含坏成员 union → may。
 */
export function classifyCanBeHeldWeakly(a: Abs | undefined): WeakHeldClass {
  if (!a) return { k: "def" }; // 缺省 ≡ undefined：非弱键
  const s = a.shape;
  if (s.k === "prim") {
    // shape-first：symbol 恒无 lit term（无 symbol 字面量），先查形态
    if (s.type === "symbol") return { k: "ok" };
    return a.term?.op === "lit" ? { k: "def" } : { k: "may" }; // 抽象 prim：值未知
  }
  if (s.k === "any" || s.k === "unknown") {
    if (a.term?.op !== "lit") return { k: "may" };
    // nullish 字面量挂 k:"unknown" + lit term（与 isNullishLit 同口径）→
    // 非弱键；symbol 字面量同挂 unknown 形态（shapeOfTerm）但可弱持有
    // （node 实测 new WeakSet([Symbol()]) 不抛）
    return typeof a.term.value === "symbol" ? { k: "ok" } : { k: "def" };
  }
  if (s.k === "sum") {
    // 有坏成员但可能取好成员 → 整体 may（与 classifyToIndex 同口径，不 definite）
    for (const m of s.members) {
      if (classifyCanBeHeldWeakly(m).k !== "ok") return { k: "may" };
    }
    return { k: "ok" };
  }
  return { k: "ok" }; // obj/fn/brand/tuple/arr/eff：对象 → 弱键合法
}

/** Bug 8：条目「是对象」分类（Map/WeakMap AddEntriesFromIterable 的 IsObject，
 *  node 实测 new Map([null]) / ([1]) / (["s"]) / ([Symbol()]) 均
 *  TypeError "Iterator value … is not an entry object"）：
 *  prim（number/string/bool/bigint/symbol——含抽象 prim）与 nullish/symbol
 *  字面量（shape unknown + lit term）→ 确定非对象；any/unknown 非字面量、
 *  开放 obj → 可能非对象；tuple/arr/fn/brand/eff/闭 obj → 对象。 */
type EntryObjectClass = { k: "ok" } | { k: "def" } | { k: "may" };

function classifyEntryObject(a: Abs | undefined): EntryObjectClass {
  if (!a) return { k: "def" }; // 缺省 ≡ undefined：非 entry 对象
  const s = a.shape;
  if (s.k === "prim") return { k: "def" };
  if (s.k === "any" || s.k === "unknown") {
    return a.term?.op === "lit" ? { k: "def" } : { k: "may" };
  }
  if (s.k === "obj") return s.open === true ? { k: "may" } : { k: "ok" };
  if (s.k === "sum") {
    for (const m of s.members) {
      if (classifyEntryObject(m).k !== "ok") return { k: "may" };
    }
    return { k: "ok" };
  }
  return { k: "ok" }; // tuple/arr/fn/brand/eff/never：对象（never 空臂不可达）
}

/** Bug 8：WeakMap 条目键 = Get(entry, "0")——按条目形态取下标 0 的值。
 *  keyUndefined 表示键不可知（开放对象/index/eff 等查不到 0 槽的形态），
 *  供 may 记录；tuple 缺首元素 / 闭形态无 0 槽 ≡ 键 undefined（非弱键）。 */
function weakMapEntryKey(el: Abs): { key: Abs | undefined; keyUnknown: boolean } {
  let s: Abs["shape"] = el.shape;
  while (s.k === "brand") s = s.shape.shape;
  if (s.k === "tuple") {
    if (s.holes?.includes(0)) return { key: undefined, keyUnknown: false };
    return { key: s.elements[0], keyUnknown: false };
  }
  if (s.k === "obj" || s.k === "fn") {
    const slot0 = s.slots?.["0"];
    if (slot0) return { key: slot0.value, keyUnknown: false };
    if (s.k === "obj" && (s.open === true || s.index)) return { key: undefined, keyUnknown: true };
    return { key: undefined, keyUnknown: false };
  }
  if (s.k === "arr") return { key: s.element, keyUnknown: false };
  return { key: undefined, keyUnknown: true };
}

/** WeakMap 构造条目 Value = Get(entry, "1")：缺省/空槽是 undefined；
 *  开放条目或非 tuple/obj 的代表形态不可判 → unknown（不猜）。 */
function weakMapEntryValue(el: Abs): Abs {
  let s: Abs["shape"] = el.shape;
  while (s.k === "brand") s = s.shape.shape;
  if (s.k === "tuple") {
    if (s.holes?.includes(1)) return undefAbs();
    return s.elements[1] ?? undefAbs();
  }
  if (s.k === "obj" || s.k === "fn") {
    const slot1 = s.slots?.["1"];
    if (slot1) return slot1.value;
    if (s.k === "obj" && (s.open === true || s.index)) return unknown;
    return undefAbs();
  }
  if (s.k === "arr") return unknown;
  return unknown;
}

/**
 * 对象形态的同步迭代协议分类（供集合构造器实参校验共用）：
 * - `"iterable"`：确定带可调用的 `@@iterator` 协议槽（注解 `Set<T>` /
 *   `Map<K, V>` / `Iterable<T>`、迭代器对象 `set.values()` / `map.entries()`、
 *   生成器对象、手写 `{ [Symbol.iterator]() {} }`）或携带 Set/Map/Generator
 *   品牌面（快照/重建后内部槽可能丢失）。
 * - `"non-iterable"`：确定不可迭代——闭对象无 `@@iterator` 槽，或 `@@iterator`
 *   槽值确定不可调用（非函数 prim / tuple / arr / nullish 字面量 / 仅构造类）。
 * - `"may"`：开放对象无 `@@iterator` 槽、`@@iterator` 为可选槽、或槽值形态
 *   不可判（any / unknown / sum / brand）。
 */
function objIterability(a: Abs): "iterable" | "non-iterable" | "may" {
  if (a.shape.k !== "obj") return "may";
  const iterSlot = a.shape.slots["@@iterator"];
  if (iterSlot !== undefined) {
    if (iterSlot.optional === true) return "may";
    const iv = iterSlot.value;
    if (iv.shape.k === "fn") {
      return iv.facets?.callable === false ? "non-iterable" : "iterable";
    }
    if (
      iv.shape.k === "prim" ||
      iv.shape.k === "tuple" ||
      iv.shape.k === "arr" ||
      (iv.term?.op === "lit" && (iv.term.value === undefined || iv.term.value === null))
    ) {
      return "non-iterable";
    }
    return "may";
  }
  const brand = a.facets?.brand;
  if (brand === "Set" || brand === "Map" || brand === "Generator") return "iterable";
  return a.shape.open === true ? "may" : "non-iterable";
}

function isDefinitelyNonIterable(a: Abs): boolean {
  if (a.shape.k === "prim") {
    // 字符串（字面量与抽象）均按 code point 可迭代；
    // 其余原语（number / boolean / symbol / bigint）恒不可迭代。
    return a.shape.type !== "string";
  }
  // symbol 字面量挂 unknown 形态（shapeOfTerm），同样不可迭代
  if (a.shape.k === "unknown" && a.term?.op === "lit" && typeof a.term.value === "symbol") {
    return true;
  }
  if (a.shape.k === "obj") return objIterability(a) === "non-iterable";
  return false;
}

function hasAbstractString(a: Abs): boolean {
  if (a.shape.k === "prim") return a.shape.type === "string" && a.term?.op !== "lit";
  if (a.shape.k === "sum") return a.shape.members.some(hasAbstractString);
  return false;
}

/** Bug 8：外层 iterable「可能非可迭代」——迭代性不确定的形态记 may TypeError。
 *  Map/Set brand、内层全量可迭代的 brand、以及带可调用 @@iterator 协议槽的
 *  obj（注解 Map/Set/Iterable、迭代器对象、手写 iterable）自身带迭代协议，
 *  不记假 may；prim 非串臂仅 sum 成员可达（顶层已被 isDefinitelyNonIterable 定抛）。 */
function mayBeNonIterableOuter(a: Abs): boolean {
  // nullish 字面量：集合构造器把 null / undefined 视为空容器，恒不抛
  if (a.term?.op === "lit" && (a.term.value === null || a.term.value === undefined)) {
    return false;
  }
  const k = a.shape.k;
  if (k === "prim") return (a.shape as { k: "prim"; type: string }).type !== "string";
  if (k === "sum") return (a.shape as { k: "sum"; members: Abs[] }).members.some(mayBeNonIterableOuter);
  if (k === "brand") {
    const n = (a.shape as { k: "brand"; name: string }).name;
    if (n === "Map" || n === "Set") return false;
    const inner = (a.shape as { k: "brand"; shape: Abs }).shape;
    if (inner && !mayBeNonIterableOuter(inner) && !isDefinitelyNonIterable(inner)) return false;
    return true;
  }
  if (k === "obj") return objIterability(a) !== "iterable";
  return k === "any" || k === "unknown" || k === "fn";
}

/**
 * 构造器实参**确定**非法（原生 TypeError 域）：
 * - 非可迭代值（number/boolean/symbol/bigint 原语、无 @@iterator 或 @@iterator
 *   不可调用的闭对象、symbol 字面量）→ 四个集合构造器都抛
 * - Map/WeakMap 条目必须是对象（IsObject）：prim 条目（含字符串实参的
 *   每个字符、tuple/Set 元素）与 nullish 字面量条目 → TypeError
 *   （Bug 8：null/undefined/symbol 字面量挂 shape unknown + lit term，
 *   旧 primEntry 只查 prim 形态 → 漏抛）
 * - WeakMap 键 = Get(entry, "0") 须可弱持有（classifyCanBeHeldWeakly 同
 *   口径）：零/一元组、闭对象/fn/无 0 槽 brand 条目键 undefined、prim/
 *   nullish 键 → TypeError（Bug 8：旧口径只查 ≥2 元组首元素 prim）
 * - WeakSet 元素须可弱持有：prim/nullish 字面量元素（含字符串字符）→
 *   TypeError；symbol 元素合法（node 实测 new WeakSet([Symbol()]) 不抛）
 * - Bug 8 gate 面：抽象外层 iterable（any/unknown/开放 obj/fn/其它 brand）
 *   可能非可迭代、抽象元素（含抽象字符串实参的字符臂）可能非 entry/
 *   非弱键 → recordMayThrow（三个分派点共用本判定，集中记录）
 */
export function ctorArgDefinitelyInvalid(
  name: "Map" | "Set" | "WeakMap" | "WeakSet",
  iterable: Abs | undefined,
): boolean {
  if (!iterable) return false; // null/undefined → 空容器
  // nullish 字面量：空容器（new Set(null) 合法）
  if (iterable.term?.op === "lit" && iterable.term.value === null) return false;
  if (iterable.term?.op === "lit" && iterable.term.value === undefined) return false;
  if (isDefinitelyNonIterable(iterable)) return true;
  // Bug 8：抽象外层 iterable 可能非可迭代 → L2 gate 记 may TypeError；
  // 抽象字符串实参的字符是非 entry prim / 非弱键（空串臂合法）→ 同记
  // （Set 不查元素形态，仅非可迭代面）
  if (mayBeNonIterableOuter(iterable)) {
    recordMayThrow({
      kind: "TypeError",
      cause: `new ${name}(x) iterable may be non-iterable`,
    });
  } else if (name !== "Set" && hasAbstractString(iterable)) {
    recordMayThrow({
      kind: "TypeError",
      cause: `new ${name}(str) char entries may be non-object or non-weak key`,
    });
  }
  if (name === "Set") return false;
  // Map/WeakMap/WeakSet：逐条目/元素校验（elementsFrom 与值侧同源：
  // tuple/arr/sum/字符串字面量/Set/Map 拷贝）
  const fromEls = elementsFrom(iterable).els;
  for (const el of fromEls) {
    if (activeEvalRuntimeBudgetCount !== 0) runtimeStepBoundary();
    if (name === "WeakSet") {
      const wk = classifyCanBeHeldWeakly(el);
      if (wk.k === "def") return true;
      if (wk.k === "may") {
        recordMayThrow({
          kind: "TypeError",
          cause: "new WeakSet(x) element may not be weakly holdable",
        });
      }
      continue;
    }
    const eo = classifyEntryObject(el);
    if (eo.k === "def") return true;
    if (name === "WeakMap") {
      const { key, keyUnknown } = weakMapEntryKey(el);
      const wk = classifyCanBeHeldWeakly(key);
      if (wk.k === "def") return true;
      if (wk.k === "may" || keyUnknown || eo.k === "may") {
        recordMayThrow({
          kind: "TypeError",
          cause: "new WeakMap(x) entry key may not be weakly holdable",
        });
      }
      continue;
    }
    if (eo.k === "may") {
      recordMayThrow({
        kind: "TypeError",
        cause: "new Map(x) iterator value may not be an entry object",
      });
    }
  }
  // 声明式可迭代对象（Set<T> / Map<K,V> / Iterable<T> / set.values()）：
  // elementsFrom 保持空表（不向 makeMapAbs 注入假条目），但 facets.genElements
  // 携带元素域代表；基数未知（空容器合法），仅在非空臂可能非法时记 may。
  if (fromEls.length === 0 && iterable.shape.k === "obj" && iterable.facets?.genElements) {
    for (const el of iterable.facets.genElements) {
      if (activeEvalRuntimeBudgetCount !== 0) runtimeStepBoundary();
      if (name === "WeakSet") {
        if (classifyCanBeHeldWeakly(el).k !== "ok") {
          recordMayThrow({
            kind: "TypeError",
            cause: "new WeakSet(x) element may not be weakly holdable",
          });
        }
        continue;
      }
      const eo = classifyEntryObject(el);
      if (name === "WeakMap") {
        const { key, keyUnknown } = weakMapEntryKey(el);
        const wk = classifyCanBeHeldWeakly(key);
        if (eo.k !== "ok" || keyUnknown || wk.k !== "ok") {
          recordMayThrow({
            kind: "TypeError",
            cause: "new WeakMap(x) entry key may not be weakly holdable",
          });
        }
        continue;
      }
      if (eo.k !== "ok") {
        recordMayThrow({
          kind: "TypeError",
          cause: "new Map(x) iterator value may not be an entry object",
        });
      }
    }
  }
  return false;
}

/**
 * Bug 15：new WeakMap/WeakSet(iterable) —— Map/Set 同口径的 iterable 实参校验
 * （非可迭代字面量 / prim 条目·元素 / WeakMap prim 键 → 原生 TypeError，
 * NudoThrow 由调用边界收成 throws）；缺省/nullish/空串合法 → 空 brand。
 *
 * WeakMap 条目表按 Abs 引用身份建模（与 Map 的 identEntries 同口径）：
 * 私有字段降级代码（`__classPrivateFieldGet/Set`）以 receiver `this` 为键
 * 读写 WeakMap，身份表精确后 `get/has/delete` 才能跟随 set/write；非字面量
 * 键的未知/抽象写入仍走 shadow（保守上界），不会折假 exact miss。
 * WeakSet 仍保守（无 WeakMap 私有字段需求，保持既有诚实域）。
 */
function initWeakMapTable(table: MapTable, iterable: Abs | undefined): void {
  if (!iterable) return;
  if (iterable.term?.op === "lit" && (iterable.term.value === null || iterable.term.value === undefined)) {
    return;
  }
  const from = elementsFrom(iterable);
  if (!from.exact) {
    // 代表条目不是完整构造清单：保留 cardinalityUnknown，任何 get/has 保守。
    table.cardinalityUnknown = true;
    return;
  }
  for (const el of from.els) {
    if (activeEvalRuntimeBudgetCount !== 0) {
      runtimeStepBoundary();
      noteHeapBytes(32);
    }
    const keyInfo = weakMapEntryKey(el);
    const value = weakMapEntryValue(el);
    if (keyInfo.keyUnknown) {
      // 条目键不可判（开放对象/索引对象/抽象代表）→ 键可能是任一新引用；
      // 记入 shadow 而不是按已知身份折叠，后续查询保守。
      mapTableSet(table, keyInfo.key ?? unknown, value);
      continue;
    }
    if (classifyCanBeHeldWeakly(keyInfo.key).k === "def") {
      // 确定非法键由 ctorArgDefinitelyInvalid 先定抛；若调用方绕过该校验，
      // fail-closed 不把非法键当可查询条目。
      table.cardinalityUnknown = true;
      continue;
    }
    mapTableSet(table, keyInfo.key ?? unknown, value);
  }
}

export function makeWeakCollectionAbs(
  name: "WeakMap" | "WeakSet",
  iterable: Abs | undefined,
): Abs {
  if (ctorArgDefinitelyInvalid(name, iterable)) {
    throw new NudoThrow(errorTypeAbs("TypeError"));
  }
  if (name === "WeakMap") {
    const m = brandOf("WeakMap");
    const table = emptyMapTable();
    initWeakMapTable(table, iterable);
    mapTables.set(m as object, table);
    return m;
  }
  return brandOf("WeakSet");
}

export function makeMapAbs(iterable?: Abs): Abs {
  const m = brandOf("Map");
  const table = emptyMapTable();
  const from = elementsFrom(iterable);
  // BUG-230：抽象/未知可迭代的条目表只是代表 ⇒ 基数未知（size/has 不折确定值）
  if (!from.exact) table.cardinalityUnknown = true;
  for (const el of from.els) {
    if (activeEvalRuntimeBudgetCount !== 0) {
      runtimeStepBoundary();
      noteHeapBytes(32);
    }
    // Map 构造接收 entry 元组 [k, v] 时拆开；否则整段作 value、key 未建模。
    // Bug 8：一元/零元组也是合法条目（缺省键/值 ≡ undefined——native
    // new Map([["a"]]).size === new Map([[]]).size === 1），此前 ≥2 元组
    // 才入表 → size 假 0
    if (el.shape.k === "tuple") {
      const k = el.shape.elements[0] ?? undefAbs();
      const v = el.shape.elements[1] ?? undefAbs();
      // Bug 88：非字面量键走身份通道（同键覆盖写）——new Map([[k,1],[k,2]])
      // 原生单条目
      mapTableSet(table, k, v);
      continue;
    }
    // Bug 8：对象条目键 = Get(entry, "0")——闭形态（obj/fn/brand 剥壳）无
    // 0 槽 → undefined 键入表（size 精确 +1）；开放 obj/index → 键不可知
    // → shadow（size 诚实 unknown）
    let s: Abs["shape"] = el.shape;
    while (s.k === "brand") s = s.shape.shape;
    if (s.k === "obj" || s.k === "fn") {
      const slot0 = s.slots?.["0"];
      const slot1 = s.slots?.["1"];
      if (slot0) {
        // Bug 88：同上——键可判身份时精确入表
        mapTableSet(table, slot0.value, slot1?.value ?? undefAbs());
      } else if (s.k === "obj" && (s.open === true || s.index)) {
        pushShadowValue(table, undefAbs());
      } else {
        mapSetLitRaw(table, undefined, undefAbs());
      }
      continue;
    }
    if (s.k === "arr") {
      // 数组条目：键 = 首元素（抽象数组的元素域）
      const lk = litKeyOf(s.element);
      if (isLitKey(lk)) mapSetLitRaw(table, lk, undefAbs());
      else pushShadowValue(table, undefAbs());
      continue;
    }
    // 抽象条目（any/unknown/sum）：可能入包 → size 不可折（shadow 保底）
    pushShadowValue(table, unknown);
  }
  mapTables.set(m as object, table);
  return m;
}

export function makeSetAbs(iterable?: Abs): Abs {
  const s = brandOf("Set");
  const table = emptySetTable();
  const seen = new Set<LitKey>();
  // Bug 88：非字面量元素按身份去重（new Set([k,k]) → 单条目）
  const seenIdent = new Set<object>();
  const from = elementsFrom(iterable);
  // BUG-230：代表元素只定元素类型；基数未知 ⇒ size/has 不得折确定值
  if (!from.exact) table.cardinalityUnknown = true;
  for (const el of from.els) {
    if (activeEvalRuntimeBudgetCount !== 0) {
      runtimeStepBoundary();
      noteHeapBytes(32);
    }
    const lk = litKeyOf(el);
    if (isLitKey(lk)) {
      if (seen.has(lk)) continue;
      seen.add(lk);
    } else {
      const ik = identKeyOf(el);
      if (ik !== undefined) {
        if (seenIdent.has(ik)) continue;
        seenIdent.add(ik);
      }
    }
    table.elements.push(el);
    noteSetCollide(table, el);
  }
  setTables.set(s as object, table);
  return s;
}

function mapTableOf(a: Abs): MapTable {
  const existing = mapTables.get(a as object);
  if (existing) return existing;
  const t = emptyMapTable();
  mapTables.set(a as object, t);
  return t;
}

function setTableOf(a: Abs): SetTable {
  const existing = setTables.get(a as object);
  if (existing) return existing;
  const t = emptySetTable();
  setTables.set(a as object, t);
  return t;
}

function mapTableForWrite(a: Abs): MapTable {
  noteCollectionWrite(a as object);
  const overlays = currentArmOverlays();
  if (overlays.length > 0) {
    let base: MapTable | undefined;
    for (let i = 0; i < overlays.length; i++) {
      const e = overlays[i]?.get(a as object);
      if (e?.map) base = e.map;
    }
    if (!base) base = mapTables.get(a as object);
    const top = topArmOverlay();
    let entry = top.get(a as object);
    if (!entry?.map) {
      const baseTable = base ?? emptyMapTable();
      const cloned = cloneMapTable(baseTable);
      if (activeEvalRuntimeBudgetCount !== 0) {
        noteHeapBytes(estimateMapTableCloneBytes(baseTable));
      }
      entry = { ...(entry ?? {}), map: cloned };
      top.set(a as object, entry);
      return cloned;
    }
    return entry.map;
  }
  return mapTableOf(a);
}

function mapTableForRead(a: Abs): MapTable | undefined {
  const overlays = currentArmOverlays();
  for (let i = overlays.length - 1; i >= 0; i--) {
    const entry = overlays[i]?.get(a as object);
    if (entry?.map) return entry.map;
  }
  return mapTables.get(a as object);
}

function setTableForWrite(a: Abs): SetTable {
  noteCollectionWrite(a as object);
  const overlays = currentArmOverlays();
  if (overlays.length > 0) {
    let base: SetTable | undefined;
    for (let i = 0; i < overlays.length; i++) {
      const e = overlays[i]?.get(a as object);
      if (e?.set) base = e.set;
    }
    if (!base) base = setTables.get(a as object);
    const top = topArmOverlay();
    let entry = top.get(a as object);
    if (!entry?.set) {
      const baseTable = base ?? emptySetTable();
      const cloned = cloneSetTable(baseTable);
      if (activeEvalRuntimeBudgetCount !== 0) {
        noteHeapBytes(estimateSetTableCloneBytes(baseTable));
      }
      entry = { ...(entry ?? {}), set: cloned };
      top.set(a as object, entry);
      return cloned;
    }
    return entry.set;
  }
  return setTableOf(a);
}

function setTableForRead(a: Abs): SetTable | undefined {
  const overlays = currentArmOverlays();
  for (let i = overlays.length - 1; i >= 0; i--) {
    const entry = overlays[i]?.get(a as object);
    if (entry?.set) return entry.set;
  }
  return setTables.get(a as object);
}

/**
 * Bug 88：MapTable 条目写入——字面量键 byLit、引用身份键 identEntries
 * （Map#set 覆盖写：同 SameValueZero 键替换值、不重复计数）、其余非字面量
 * 键 shadowValues（size 保守）。身份键只取**引用语义**形态（refIdentKeyOf）：
 * any/unknown 键原生可能恰为某字面量/其它引用，入身份通道会让字面量
 * miss 折 exact false——必须留在 shadow 通道。
 *
 * BUG-260：每次新键写入同时登记插入序（`order`）；重写既有键不动位置
 * （宿主 Map 语义：`m.set(k, v2)` 不改变 k 的迭代位置）。
 */
function mapSetLitRaw(t: MapTable, lk: LitKey, value: Abs): boolean {
  const added = !t.byLit.has(lk);
  if (added) t.order.push({ kind: "lit", key: lk });
  t.byLit.set(lk, value);
  return added;
}

/**
 * 未知键 Map 写入（`m.set(抽象键, v)`）的进程级单调计数。每次写入都往影子
 * 通道追加一条**无上界**的值 ⇒ 循环里每轮写一次的抽象态不收敛。循环驱动的
 * 延展相（`forUnrolled` / `whileSeqUnrolled`）按一轮前后的差值判定并停止
 * 延展——import-meta-resolve 的 `getPackageScopeConfig` 正是「恒真循环 + 每轮
 * `cache.set(抽象路径, …)`」：延展到硬上限 1024 轮把通道打到 SHADOW_BUDGET，
 * fork 收尾逐臂重放影子值 ⇒ 单文件 2400 万次追加 / 131 s。
 */
let unknownKeyMapWrites = 0;

/** 未知键 Map 写入累计次数（循环驱动延展相的增长探针；进程级单调） */
export function unknownKeyMapWriteCount(): number {
  return unknownKeyMapWrites;
}

function noteUnknownKeyMapWrite(): void {
  unknownKeyMapWrites++;
}

function mapTableSet(t: MapTable, key: Abs, value: Abs): number {
  const lk = litKeyOf(key);
  if (isLitKey(lk)) {
    return mapSetLitRaw(t, lk, value) ? MAP_ENTRY_BYTES : 0;
  }
  const ik = refIdentKeyOf(key);
  if (ik !== undefined) {
    const hit = t.identEntries.find((e) => refIdentKeyOf(e.key) === ik);
    if (hit) {
      hit.value = value;
      return 0;
    }
    t.identEntries.push({ key, value });
    t.order.push({ kind: "ident", key });
    return MAP_ENTRY_BYTES;
  }
  noteUnknownKeyMapWrite();
  const before = t.shadowValues.length;
  pushShadowValue(t, value, key);
  return t.shadowValues.length > before ? MAP_ENTRY_BYTES : 0;
}

/** BUG-260：删除字面量键的插入序记录（SameValueZero 对齐 byLit 键语义） */
function dropOrderLit(t: MapTable, k: LitKey): void {
  for (let i = 0; i < t.order.length; i++) {
    const o = t.order[i]!;
    if (o.kind === "lit" && sameValueZeroKey(o.key, k)) {
      t.order.splice(i, 1);
      return;
    }
  }
}

/** BUG-260：删除身份键的插入序记录 */
function dropOrderIdent(t: MapTable, ik: object): void {
  t.order = t.order.filter((o) => o.kind !== "ident" || refIdentKeyOf(o.key) !== ik);
}

/** Map#set：fork 内写 overlay；否则原地。返回同一 Abs（JS 可变语义） */
export function mapSetEntry(mapAbs: Abs, key: Abs | undefined, value: Abs): Abs {
  const t = mapTableForWrite(mapAbs);
  let addedBytes = 0;
  if (key) addedBytes = mapTableSet(t, key, value);
  else if (value) {
    noteUnknownKeyMapWrite();
    const before = t.shadowValues.length;
    pushShadowValue(t, value);
    if (t.shadowValues.length > before) addedBytes = MAP_ENTRY_BYTES;
  }
  if (addedBytes > 0 && activeEvalRuntimeBudgetCount !== 0) noteHeapBytes(addedBytes);
  return mapAbs;
}

/** Map#delete：fork overlay 内移除字面量键；未知 key 仅标 shadow 不确定。
 * Bug 88：引用身份键删除可精确命中（同引用条目移除）/精确 miss（键域全
 * 特定且无 shadow 时）。any/unknown 等无引用身份的抽象键删除 → 身份条目
 * 降级 shadow（键可能就是任一身份键，size/get 回保守）。 */
export function mapDeleteEntry(mapAbs: Abs, key: Abs | undefined): Abs {
  if (isOpaqueBrandKey(key)) return opaqueBoolAbs();
  const t = mapTableForWrite(mapAbs);
  const k = litKeyOf(key);
  if (isLitKey(k)) {
    t.byLit.delete(k);
    t.maybeAbsent?.delete(k);
    // BUG-260：删除即退出插入序（原生 delete 后再 set 会排到末尾）
    dropOrderLit(t, k);
    // 删除后若仍有 shadow 写入，get/has 仍须保守
    return abs(
      { k: "prim", type: "boolean" },
      undefined,
      undefined,
      "path",
    );
  }
  const ik = refIdentKeyOf(key);
  if (ik !== undefined) {
    const before = t.identEntries.length;
    t.identEntries = t.identEntries.filter((e) => refIdentKeyOf(e.key) !== ik);
    if (t.identEntries.length < before) {
      dropOrderIdent(t, ik);
      return boolLit(true);
    }
    if (t.shadowValues.length === 0) return boolLit(false);
    // shadow 存在：未知键可能就是查询键 → 删除结果不确定（保守 partial）
    return abs(
      { k: "prim", type: "boolean" },
      undefined,
      undefined,
      "path",
    );
  }
  // 抽象键（any/unknown/域共享/prim 域）：可能删掉任一已知键——字面量键
  // maybeAbsent；身份条目降级 shadow（不降级会让 get/has/keys 假精确）
  if (t.byLit.size > 0) t.maybeAbsent = new Set(t.byLit.keys());
  for (const e of t.identEntries) pushShadowValue(t, e.value, e.key);
  t.identEntries.length = 0;
  // BUG-260：身份条目已无位置可言（键未知）→ 序里只留字面量键
  t.order = t.order.filter((o) => o.kind === "lit");
  return abs(
    { k: "prim", type: "boolean" },
    undefined,
    undefined,
    "path",
  );
}

/** Map#clear：清空条目；fork 下仍走 overlay */
export function mapClearEntries(mapAbs: Abs): Abs {
  const t = mapTableForWrite(mapAbs);
  t.byLit.clear();
  t.shadowValues = EMPTY_SHADOW;
  delete t.shadowSeen;
  delete t.shadowWidened;
  delete t.shadowKeys;
  delete t.shadowKeyExtra;
  t.identEntries.length = 0;
  t.order.length = 0;
  delete t.maybeAbsent;
  // clear() 之后容器确定为空（原生 m.clear(); m.size === 0）
  delete t.cardinalityUnknown;
  return undefAbs();
}

function joinAll(els: Abs[]): Abs | undefined {
  return joinValuesFold(els);
}

/** Map#get：命中字面量/身份 key → 精确；miss / 未知 key / maybeAbsent / shadow 并 undefined */
export function mapGetEntry(mapAbs: Abs, key: Abs | undefined): Abs {
  if (isOpaqueBrandKey(key)) return unknown;
  const t = mapTableForRead(mapAbs);
  if (!t) return unknown;
  // 通道已放宽：动态键可能以 unknown 值覆盖任一键 ⇒ 任一键的值都是 unknown
  if (t.shadowWidened) return unknown;
  // BUG-230：条目表只是代表 ⇒ 键的在场与值都不可知——已知代表值并入
  // undefined（键可能不在真实表里），无代表值则 unknown
  if (t.cardinalityUnknown) {
    const known =
      t.byLit.size === 0 && t.identEntries.length === 0
        ? shadowJoin(t)
        : joinAll([
            ...t.byLit.values(),
            ...t.identEntries.map((e) => e.value),
            ...t.shadowValues,
          ]);
    return known === undefined ? unknown : joinAbs(known, undefAbs());
  }
  const k = litKeyOf(key);
  if (isLitKey(k)) {
    const v = t.byLit.get(k);
    const absent = t.maybeAbsent?.has(k) === true;
    if (v !== undefined && !absent && t.shadowValues.length === 0) return v;
    if (v !== undefined) {
      // shadow key 可能覆盖同一字面量键；maybeAbsent 表示键可能不存在
      return joinAll([v, ...t.shadowValues, undefAbs()]) ?? undefAbs();
    }
    if (t.shadowValues.length === 0) return undefAbs();
  }
  // Bug 88：引用身份键命中——shadow 为空时精确（get(k) 只依赖键 k 的条目）；
  // shadow key（未知键，原生可能就是 k 且后写覆盖）须并入
  const ik = refIdentKeyOf(key);
  if (ik !== undefined) {
    const hit = t.identEntries.find((e) => refIdentKeyOf(e.key) === ik);
    if (hit) {
      if (t.shadowValues.length === 0) return hit.value;
      return joinAll([hit.value, ...t.shadowValues, undefAbs()]) ?? undefAbs();
    }
    if (t.shadowValues.length === 0) {
      // 精确 miss：引用键 ≠ 字面量键/其它引用键（maybeAbsent 只涉字面量键）
      return undefAbs();
    }
  }
  // 字面量 miss / 未知 key：并入 undefined（存在性）+ 全部已知值
  const joined =
    t.byLit.size === 0 && t.identEntries.length === 0
      ? shadowJoin(t)
      : joinAll([...t.byLit.values(), ...t.identEntries.map((e) => e.value), ...t.shadowValues]);
  if (isLitKey(k) && t.shadowValues.length === 0) {
    // 纯字面量 miss：值只能是 undefined（shadows 为空时）
    return undefAbs();
  }
  if (joined === undefined) {
    return isLitKey(k) ? undefAbs() : unknown;
  }
  return joinAbs(joined, undefAbs());
}

/** Map#has：字面量 miss 折 exact false 时，get 必须是 undefined（不可再并 value） */
export function mapHasEntry(mapAbs: Abs, key: Abs | undefined): Abs {
  if (isOpaqueBrandKey(key)) return opaqueBoolAbs();
  const t = mapTableForRead(mapAbs);
  if (!t) return unknown;
  // BUG-230：代表表 ⇒ 在场性不可知（既不能折 exact true 也不能折 exact false）
  if (t.cardinalityUnknown) {
    return t.byLit.size > 0 || t.shadowValues.length > 0 || t.identEntries.length > 0
      ? abs({ k: "prim", type: "boolean" }, undefined, undefined, "partial")
      : unknown;
  }
  const k = litKeyOf(key);
  if (!isLitKey(k)) {
    // Bug 88：引用身份键命中 → 条目在场（覆盖写不改在场性）→ exact true；
    // miss 且无 shadow → 键域全特定 → exact false。any/unknown 查询键无
    // 引用身份 → 保守 partial（可能就是任一身份键）
    const ik = refIdentKeyOf(key);
    if (ik !== undefined) {
      const hit = t.identEntries.some((e) => refIdentKeyOf(e.key) === ik);
      if (hit) return boolLit(true);
      if (t.shadowValues.length === 0) return boolLit(false);
    }
    // 未知 key：有条目则可能 true/false，无条目 unknown
    return t.byLit.size > 0 || t.shadowValues.length > 0 || t.identEntries.length > 0
      ? abs({ k: "prim", type: "boolean" }, undefined, undefined, "partial")
      : unknown;
  }
  const hit = t.byLit.has(k);
  const maybeAbsent = t.maybeAbsent?.has(k) === true;
  // shadow key / fork maybeAbsent 不能折 exact true/false
  if (t.shadowValues.length > 0 || maybeAbsent) {
    return abs({ k: "prim", type: "boolean" }, undefined, undefined, "partial");
  }
  return abs(
    { k: "prim", type: "boolean" },
    { op: "lit", value: hit },
    undefined,
    "exact",
  );
}

export function mapSizeAbs(mapAbs: Abs): Abs {
  const t = mapTableForRead(mapAbs);
  // shadow key / maybeAbsent 键 → 真实 size 不确定
  // Bug 88：引用身份条目计数确定（覆盖写不增长）——size 保持 exact
  // BUG-230：代表表（cardinalityUnknown）的条目数不是真实基数 → path number
  if (
    !t ||
    t.cardinalityUnknown ||
    t.shadowValues.length > 0 ||
    (t.maybeAbsent && t.maybeAbsent.size > 0)
  ) {
    return abs({ k: "prim", type: "number" }, undefined, undefined, "path");
  }
  return abs(
    { k: "prim", type: "number" },
    { op: "lit", value: (t.byLit.size + t.identEntries.length) as never },
    undefined,
    "exact",
  );
}

/**
 * BUG-260：身份键条目按 refIdentKeyOf 身份建索引（迭代序投影用）。
 * 空表返回 null，热路径不分配 Map。
 */
function identEntryIndex(t: MapTable): Map<object, { key: Abs; value: Abs }> | null {
  if (t.identEntries.length === 0) return null;
  const idx = new Map<object, { key: Abs; value: Abs }>();
  for (const e of t.identEntries) {
    const ik = refIdentKeyOf(e.key);
    if (ik !== undefined) idx.set(ik, e);
  }
  return idx;
}

/** 序条目 → 现存条目（已删除的条目返回 undefined） */
function entryOfOrder(
  t: MapTable,
  o: MapOrderEntry,
  idx: Map<object, { key: Abs; value: Abs }> | null,
): { key: Abs; value: Abs } | undefined {
  if (o.kind === "lit") {
    const v = t.byLit.get(o.key);
    return v === undefined ? undefined : { key: keyAbsFromLitKey(o.key), value: v };
  }
  const ik = refIdentKeyOf(o.key);
  return ik !== undefined && idx ? idx.get(ik) : undefined;
}

/** Map#values：宿主按插入序产出（BUG-260）；shadow 写入键未知 → 末尾 */
export function mapValuesAbs(mapAbs: Abs): Abs[] {
  const t = mapTableForRead(mapAbs);
  if (!t) return [];
  const values: Abs[] = [];
  const idx = identEntryIndex(t);
  for (const o of t.order) {
    const e = entryOfOrder(t, o, idx);
    if (e) values.push(e.value);
  }
  for (const sv of t.shadowValues) values.push(sv);
  // 通道已放宽：值域上界是 unknown（代表条目之外还可能是任意值）
  if (t.shadowWidened) values.push(unknown);
  return values;
}

/** LitKey → key Abs（Map entry 迭代用）；非字面量 key 走 unknown */
function keyAbsFromLitKey(k: LitKey): Abs {
  if (k === null) {
    return abs({ k: "unknown" }, { op: "lit", value: null }, undefined, "exact");
  }
  if (k === undefined) return undefAbs();
  if (typeof k === "string") return abs({ k: "prim", type: "string" }, { op: "lit", value: k }, undefined, "exact");
  if (typeof k === "number") return abs({ k: "prim", type: "number" }, { op: "lit", value: k }, undefined, "exact");
  return abs({ k: "prim", type: "boolean" }, { op: "lit", value: k }, undefined, "exact");
}

/**
 * Map 迭代条目：JS `for (const [k,v] of map)` / `Array.from(map)` 产出
 * `[key, value]` 元组 Abs。字面量 key 精确；shadow 写入 key 为 unknown。
 *
 * BUG-260：宿主 Map 按**插入序**迭代（字面量键与对象键混排），必须按
 * `order` 投影；此前「先 byLit、再 identEntries」恒把字面量键排在前面。
 */
export function mapEntriesAbs(mapAbs: Abs): Abs[] {
  const t = mapTableForRead(mapAbs);
  if (!t) return [];
  const entries: Abs[] = [];
  const idx = identEntryIndex(t);
  for (const o of t.order) {
    const e = entryOfOrder(t, o, idx);
    if (!e) continue;
    entries.push(
      abs(
        { k: "tuple", elements: [e.key, e.value] },
        undefined,
        undefined,
        confJoin(e.value.conf, "exact"),
      ),
    );
  }
  // shadow 条目：键取写入时留下的键 Abs（抽象键的值域）；键不可知的位置
  // 是 unknown；被身份去重丢弃的键并入每个条目的键域
  const sKeys = t.shadowKeys?.materialize();
  const extraKey = t.shadowKeyExtra;
  let si = 0;
  for (const v of t.shadowValues) {
    const key = sKeys?.[si++] ?? unkKey;
    entries.push(
      abs(
        { k: "tuple", elements: [extraKey ? joinAbs(key, extraKey) : key, v] },
        undefined,
        undefined,
        "partial",
      ),
    );
  }
  // 通道已放宽：值域上界是 unknown（代表条目之外还可能是任意值）
  if (t.shadowWidened) {
    entries.push(
      abs({ k: "tuple", elements: [unkKey, unknown] }, undefined, undefined, "partial"),
    );
  }
  return entries;
}

/**
 * Bug 28：Map 键序列——ES2025 Set 方法族的 Map 实参语义：GetSetRecord
 * 迭代 `other.keys()`，条目值不参与（`set.union(map)` = 元素 ∪ map 键）。
 * 调用方以 collectionExactLen 前置门控保证无影子键（全字面键）。
 * Bug 88：引用身份键条目计入（union 并集原生含对象键；其余运算经
 * setMethodFold 的全字面量门自然保守回落）。
 */
function mapKeysAbs(mapAbs: Abs): Abs[] {
  const t = mapTableForRead(mapAbs);
  if (!t) return [];
  const keys: Abs[] = [];
  // BUG-260：宿主 keys() 按插入序（字面量键/身份键混排）
  const idx = identEntryIndex(t);
  for (const o of t.order) {
    const e = entryOfOrder(t, o, idx);
    if (e) keys.push(e.key);
  }
  return keys;
}

/** Set#add：fork 内写 overlay；返回同一 Abs */
export function setAddEntry(setAbs: Abs, value: Abs): Abs {
  const t = setTableForWrite(setAbs);
  const lk = litKeyOf(value);
  if (isLitKey(lk) && t.elements.some((el) => sameValueZeroKey(litKeyOf(el), lk))) {
    return setAbs; // JS Set 语义：重复 add 不增长（SameValueZero）
  }
  // Bug 88：非字面量值可判身份时按 SameValueZero 去重（s.add(k); s.add(k)
  // 原生单条目）；无身份键（抽象值/域共享/单例）保持逐次入表
  const ik = identKeyOf(value);
  if (ik !== undefined && t.elements.some((el) => identKeyOf(el) === ik)) {
    return setAbs;
  }
  t.elements.push(value);
  if (activeEvalRuntimeBudgetCount !== 0) noteHeapBytes(SET_ENTRY_BYTES);
  noteSetCollide(t, value);
  return setAbs;
}

/** Set#delete：按字面量/身份元素移除；fork overlay 内生效。
 * 字面量删除且无残留非字面量元素 → 该臂可精确 miss；
 * 臂间分歧由 endCollectionFork 按元素数差标 maybeAbsent。
 * Bug 88：身份删除按绑定级身份匹配（s.add(x); s.delete(x) 同绑定必命中）；
 * 「无残留不确定元素」的精确 miss 判定用引用级身份——any/unknown 元素
 * 原生可能恰为被删字面量/查询引用，不得当特定值。 */
export function setDeleteEntry(setAbs: Abs, value: Abs): Abs {
  const t = setTableForWrite(setAbs);
  const lk = litKeyOf(value);
  // 残留元素中「值不可判」的：非字面量且无引用级身份（any/unknown/域共享/prim 域）
  const hasAbstract = (els: Abs[]): boolean =>
    els.some((el) => !isLitKey(litKeyOf(el)) && refIdentKeyOf(el) === undefined);
  if (isLitKey(lk)) {
    t.elements = t.elements.filter((el) => !sameValueZeroKey(litKeyOf(el), lk));
    reindexSetCollide(t);
    // Bug 88：引用级身份元素是特定引用 ≠ 被删字面量——不构成「可能删掉了它」
    if (hasAbstract(t.elements)) t.maybeAbsent = true;
    else delete t.maybeAbsent;
  } else {
    const ik = identKeyOf(value);
    const rk = refIdentKeyOf(value);
    if (ik !== undefined) {
      const before = t.elements.length;
      t.elements = t.elements.filter((el) => identKeyOf(el) !== ik);
      reindexSetCollide(t);
      const removed = t.elements.length < before;
      const abstractLeft = hasAbstract(t.elements);
      if (abstractLeft) t.maybeAbsent = true;
      else delete t.maybeAbsent;
      if (removed) return boolLit(true);
      // 精确 miss 仅限引用语义查询键：any/unknown 绑定键可能等值于表中
      // 字面量/引用元素（delete 结果原生可为 true），不得折 false
      if (rk !== undefined && !abstractLeft) return boolLit(false);
    } else {
      t.maybeAbsent = true;
    }
  }
  return abs({ k: "prim", type: "boolean" }, undefined, undefined, "path");
}

/** Set#clear */
export function setClearEntries(setAbs: Abs): Abs {
  const t = setTableForWrite(setAbs);
  t.elements = [];
  delete t.maybeAbsent;
  delete t.elementsMayCollide;
  delete t.collideAll;
  delete t.collideAbs;
  // clear() 之后容器确定为空（原生 s.clear(); s.size === 0）
  delete t.cardinalityUnknown;
  return undefAbs();
}

export function setHasEntry(setAbs: Abs, value: Abs): Abs {
  const t = setTableForRead(setAbs);
  if (!t) return unknown;
  // BUG-230：elements 只是代表元素 ⇒ membership 不可折确定值
  if (t.cardinalityUnknown) {
    return abs({ k: "prim", type: "boolean" }, undefined, undefined, "partial");
  }
  const k = litKeyOf(value);
  if (isLitKey(k)) {
    const hit = t.elements.some((el) => sameValueZeroKey(litKeyOf(el), k));
    // 该字面 key 跨臂 membership 不一致 → 不能折 exact
    if (setAbsentKey(t, k)) {
      return abs({ k: "prim", type: "boolean" }, undefined, undefined, "partial");
    }
    // Bug 88：miss 时若有「值不可判」元素（any/unknown/域共享/prim 域——
    // 原生可能恰为该字面量）不得折 exact false；引用级身份元素是特定
    // 引用，恒不等字面量，不构成不确定性
    if (!hit && t.elements.some((el) => !isLitKey(litKeyOf(el)) && refIdentKeyOf(el) === undefined)) {
      return abs({ k: "prim", type: "boolean" }, undefined, undefined, "partial");
    }
    return abs(
      { k: "prim", type: "boolean" },
      { op: "lit", value: hit },
      undefined,
      "exact",
    );
  }
  // Bug 88：绑定级身份命中 → 该特定值在场 → exact true；引用语义查询键
  // 的 miss 在表内无非字面量「值不可判」元素（any/unknown/域共享/prim 域
  // ——它们可能恰为查询引用）时 → exact false（该特定引用 ≠ 任何字面量
  // /其它引用）。any/unknown 查询键不作精确 miss（可能等值于其它抽象
  // 元素）；fork membership 不确定（setAnyAbsent）时保守 partial。
  const ik = identKeyOf(value);
  if (ik !== undefined && !setAnyAbsent(t)) {
    if (t.elements.some((el) => identKeyOf(el) === ik)) return boolLit(true);
    if (
      refIdentKeyOf(value) !== undefined &&
      !t.elements.some((el) => !isLitKey(litKeyOf(el)) && refIdentKeyOf(el) === undefined)
    ) {
      return boolLit(false);
    }
  }
  return abs({ k: "prim", type: "boolean" }, undefined, undefined, "partial");
}

export function setSizeAbs(setAbs: Abs): Abs {
  const t = setTableForRead(setAbs);
  // 任一字面 key 不确定或整表不确定 → size 不能 exact
  // BUG-230：代表元素表（cardinalityUnknown）的元素数不是真实基数 → path number
  // 元素可能碰撞：元素数只是基数的上界 → 同样 path number
  if (!t || t.cardinalityUnknown || t.elementsMayCollide || setAnyAbsent(t)) {
    return abs({ k: "prim", type: "number" }, undefined, undefined, "path");
  }
  return abs(
    { k: "prim", type: "number" },
    { op: "lit", value: t.elements.length as never },
    undefined,
    "exact",
  );
}

export function setElementsAbs(setAbs: Abs): Abs[] {
  const t = setTableForRead(setAbs);
  return t ? [...t.elements] : [];
}

/**
 * Bug 28：ES2025 Set 方法族值域折叠（union/intersection/difference/
 * symmetricDifference/isSubsetOf/isSupersetOf/isDisjointFrom）。
 * 前提：receiver 与实参（Set/Map brand）均持有 membership 确切的条目表
 * （membersExact：无表 / maybeAbsent / shadow 不折，调用方先过
 * enforceSetMethodArg 校验面）。Map 实参语义是键域（GetSetRecord 迭代
 * other.keys()，条目值不参与——node 实测 set.union(map) = 元素 ∪ map 键）。
 * union 恒折（元素并，SameValueZero 字面量去重，抽象元素可能重复——
 * 表域口径；元素可能碰撞的 receiver 照折，结果表的碰撞标记由 makeSetAbs
 * 重建，size 自然不折精确）；其余运算与 is* 谓词仅在双方元素全字面量
 * （SameValueZero 成员判定可判）时折，否则返回 undefined（集合运算诚实
 * unknown / is* 抽象 boolean 由调用方兜底）。
 */
export function setMethodFold(recv: Abs, method: string, arg: Abs): Abs | undefined {
  if (!membersExact(recv)) return undefined;
  if (!isSetAbs(arg) && !isMapAbs(arg)) return undefined;
  if (!membersExact(arg)) return undefined;
  const recvEls = setElementsAbs(recv);
  const argEls = isSetAbs(arg) ? setElementsAbs(arg) : mapKeysAbs(arg);
  if (method === "union") {
    return makeSetAbs(
      abs({ k: "tuple", elements: [...recvEls, ...argEls] }, undefined, undefined, "path"),
    );
  }
  // 其余运算：双方元素全字面量才可做成员判定
  const recvKeysAll = recvEls.map(litKeyOf);
  const argKeysAll = argEls.map(litKeyOf);
  if (recvKeysAll.some((k) => !isLitKey(k)) || argKeysAll.some((k) => !isLitKey(k))) {
    return undefined;
  }
  const recvKeys = recvKeysAll.filter(isLitKey);
  const argKeys = argKeysAll.filter(isLitKey);
  const hasKey = (keys: LitKey[], k: LitKey) => keys.some((b) => sameValueZeroKey(k, b));
  switch (method) {
    case "intersection":
      return makeSetAbs(
        abs(
          { k: "tuple", elements: recvEls.filter((_, i) => hasKey(argKeys, recvKeys[i]!)) },
          undefined,
          undefined,
          "path",
        ),
      );
    case "difference":
      return makeSetAbs(
        abs(
          { k: "tuple", elements: recvEls.filter((_, i) => !hasKey(argKeys, recvKeys[i]!)) },
          undefined,
          undefined,
          "path",
        ),
      );
    case "symmetricDifference":
      return makeSetAbs(
        abs(
          {
            k: "tuple",
            elements: [
              ...recvEls.filter((_, i) => !hasKey(argKeys, recvKeys[i]!)),
              ...argEls.filter((_, i) => !hasKey(recvKeys, argKeys[i]!)),
            ],
          },
          undefined,
          undefined,
          "path",
        ),
      );
    case "isSubsetOf":
      return boolLit(recvKeys.every((k) => hasKey(argKeys, k)));
    case "isSupersetOf":
      return boolLit(argKeys.every((k) => hasKey(recvKeys, k)));
    case "isDisjointFrom":
      return boolLit(!recvKeys.some((k) => hasKey(argKeys, k)));
    default:
      return undefined;
  }
}

/**
 * 确切条目数：Set 无 maybeAbsent / Map 无 shadow+maybeAbsent 时返回长度；
 * 否则 undefined（for-of 不得假装有界）。
 * Set 元素可能碰撞（elementsMayCollide）时长度只是上界 ⇒ 同样 undefined——
 * 条目表是「精确序列」还是「代表表」由本函数这一处判定，消费面只问它、
 * 不按容器种类写死：展开 / rest / yield* / 解构经
 * `collectionTableInexact`（iterable-capability.ts）与迭代检查
 * （iter-check.ts）问它；flatMap / live 视图直接问它。
 */
export function collectionExactLen(c: Abs): number | undefined {
  if (isSetAbs(c)) {
    const t = setTableForRead(c);
    if (!t) return undefined;
    // BUG-230：代表元素表 ⇒ 长度不可知（for-of/Array.from 不得假装有界）
    if (t.cardinalityUnknown) return undefined;
    if (t.elementsMayCollide) return undefined;
    if (t.maybeAbsent === true || (t.maybeAbsent instanceof Set && t.maybeAbsent.size > 0)) {
      return undefined;
    }
    return t.elements.length;
  }
  if (isMapAbs(c)) {
    const t = mapTableForRead(c);
    if (!t) return undefined;
    // BUG-230：代表条目表 ⇒ 长度不可知
    if (t.cardinalityUnknown) return undefined;
    if (t.shadowValues.length > 0 || (t.maybeAbsent && t.maybeAbsent.size > 0)) {
      return undefined;
    }
    // Bug 88：引用身份条目计数确定
    return t.byLit.size + t.identEntries.length;
  }
  return undefined;
}

/** 元素联合（for-of / Array.from）；无表 → unknown。
 *  Map 语义是 entry `[k,v]` 元组联合，不是裸 value。 */
export function collectionElementJoin(c: Abs): Abs {
  const els = isSetAbs(c) ? setElementsAbs(c) : isMapAbs(c) ? mapEntriesAbs(c) : [];
  if (els.length === 0) return unknown;
  return joinValuesFold(els)!;
}

export function clearCollectionTables(): void {
  // WeakMap 无 clear；仅测试用——新建 Abs 即新表
}

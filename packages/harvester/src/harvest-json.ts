/**
 * HarvestJson：L2 harvest 磁盘投影（design-persistent-cache）。
 * 纯 JSON 签名投影——不存 Abs 本体；读回 materialize 为 mock Abs 导出表。
 * fail-open：未知节点 / 损坏 JSON → undefined（miss，不 throw）。
 */

import { createHash } from "node:crypto";
import {
  type Abs,
  type AbsFnImpl,
  type Shape,
  type Slot,
  abs,
  attachFnImpl,
  confJoin,
  relationFn,
  getFnImpl,
} from "@nudojs/core";
import { tagIdentitySubtrees } from "@nudojs/core/internal";
import {
  boundedAbsKey,
  markPromotedNames,
  promotedNamesOf,
  registerHarvestedEnvBrands,
  type HarvestedEnv,
} from "./harvest-dts.ts";

/**
 * 本次 `materializeHarvestJson` 物化出的带身份 brand：env 拼完之后统一登记身份子树
 * （身份键 × 就地写）。按值序列化会把原本共享的实例读回成多个同键对象，它们不经
 * 任何副本点。只在 materialize 期间非空。
 */
let materializedIdentityBrands: Abs[] | undefined;

/** 有界签名指纹（与 harvest-dts 的 `sigFingerprint` 同口径） */
function boundedAbsKeyFingerprint(pts: readonly Abs[], ret: Abs): string {
  return `harv(${pts.map((p) => boundedAbsKey(p)).join(",")})=>${boundedAbsKey(ret)}`;
}

/**
 * 无原型字典（own-property 纪律）。
 *
 * 普通 `{}` 的原型链上挂着 `toString` / `constructor` / `__proto__` 等成员：
 *   - 裸读 `rec[name]` 会命中原型成员 ⇒ 撞名的导出被当成「不存在」；
 *   - 裸写 `rec["__proto__"] = v` 走 `[[SetPrototypeOf]]` ⇒ 键被吞 /
 *     写穿到原型链（进程级原型污染）。
 * `Object.create(null)` ⇒ 只有自有键可见，`__proto__` 只是普通数据键。
 */
function nullDict<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

/**
 * 签名投影节点（可 JSON 化；足够 mock Abs 的 shape 面）。
 * lit.value 含 undefined：JSON 往返靠「键缺省」区分 null（显式存）与 undefined（键省略）。
 */
export type HarvestSig =
  | { k: "prim"; type: string }
  | { k: "unknown" }
  | { k: "any" }
  | { k: "never" }
  | { k: "lit"; value: number | string | boolean | null | undefined }
  | { k: "arr"; element: HarvestSig }
  | { k: "tuple"; elements: HarvestSig[]; rest?: HarvestSig }
  | {
      k: "obj";
      slots: Record<
        string,
        {
          v: HarvestSig;
          opt?: boolean;
          readonly?: boolean;
          internal?: boolean;
          inherited?: boolean;
          symbolKey?: boolean;
          cell?: boolean;
        }
      >;
      /** 族 27 Bug 803：索引签名（`Record<K,V>` / `obj[k]: V`）——不投影则
       *  缓存往返会把「开放对象 + 值域」抹成闭合空对象 ⇒ 成员读 undefined ⇒ 定抛。 */
      index?: { key: HarvestSig; value: HarvestSig };
      /** 开放对象（索引签名的承载标志） */
      open?: boolean;
    }
  | {
      k: "fn";
      params: string[];
      paramTypes: HarvestSig[];
      returns: HarvestSig;
      /** 逐位「可省略」标记（可选 / rest 形参，Bug 126）——不投影则回读后元数偏大 */
      opt?: boolean[];
      ctor?: boolean;
      slots?: Record<string, { v: HarvestSig; opt?: boolean; readonly?: boolean }>;
      /** 族 27 Bug 821 残留：条件类型的 `infer` 绑定线索。不投影 ⇒ 磁盘缓存
       *  命中后条件元数据丢失 ⇒ 同一份 .d.ts 冷/热缓存给出**不同**类型。 */
      inferFrom?: { fromVar: string; via: "arr" | "promise"; inferVar: string };
      /** 条件类型判不出时的假支（`condFallback`） */
      condFallback?: HarvestSig;
      /** A6：重载集（逐 arm 声明序）。不投影 ⇒ 磁盘缓存命中后 overload 派发面
       *  丢失（同一份 .d.ts 冷/热缓存给出不同派发结果）。 */
      overloads?: { paramTypes: HarvestSig[]; returns: HarvestSig }[];
      /** A2 残余：无 `new` 的 [[Call]] 定抛（类值不可裸调用）。不投影 ⇒
       *  磁盘缓存命中后 `JSON.stringify(obj, DeclaredClass)` 等产品面又变
       *  回「声称不抛」的假绿（冷/热缓存结论不一致）。 */
      callable?: boolean;
    }
  | { k: "sum"; members: HarvestSig[] }
  | { k: "promise"; value: HarvestSig }
  | { k: "generator"; value: HarvestSig }
  | {
      k: "brand";
      name: string;
      shape: HarvestSig;
      /** 声明面身份（与 core brand 的 `qid` / `args` 同口径）——不投影则磁盘命中的 brand 退回结构键 */
      qid?: string;
      args?: HarvestSig[];
    }
  /** 泛型形参（T）——α 替换用 */
  | { k: "tvar"; name: string };

/**
 * 磁盘 ABI / harvest 物化版本。**改动 Abs 投影或 interface 合并语义时必须 +1**，
 * 否则旧缓存会把提升前的空导出表当命中（lodash 场景）。
 *
 * 族 27（Bug 791–836 等 56 条）改的正是「Abs 投影 + interface 合并 + 导出表物化」语义
 * ⇒ **v8 → v9**。否则用户本地 `~/.cache/nudo/deps/` 里的旧收割产物会继续命中
 * ⇒ CLI **看不到本轮修复**（实测：同一夹具，旧缓存 ⇒ `useDefault(xs: any) => unknown`；
 * `NUDO_DEPS_CACHE_DIR` 指向新目录 ⇒ `number[]`）。
 *
 * **v9 → v10**：族 27 收口时又改了三处投影/合并语义 ——
 * ① `this` 形参不再进收割签名（Bug 794 的收割面）；② `declare class` 进入
 * 接口成员表并带 `ctor` facet（Bug 796 / 826）；③ 顶层 `declare namespace`
 * 的运行时成员收进命名空间自有记录（Bug 793）。任一条都会让旧缓存的
 * 物化结果与新收割器**不一致** ⇒ 必须让旧缓存 miss。
 *
 * **v10 → v11**：族 52（片 W2）改了七处收割语义 —— ①非限定类型引用按「引用点
 * 所在命名空间」解析；②`extends` 基接口按基声明分别代入类型实参；③条件类型按
 * 绑定实参求值真支；④泛型实例化顺序反转（成员在类型实参作用域里映射）；
 * ⑤模块作用域的命名空间不再摊平进模块记录（`export = ns` 的模块导出面仍摊平）；
 * ⑥`stats.degraded` 记录「类型未建模」降级；⑦匿名默认导出不再被丢掉。
 * ①②③④⑦ 都会让旧缓存的物化结果与新收割器**不一致** ⇒ 必须让旧缓存 miss。
 *
 * **v11 → v12**：族 16 改了五处收割/投影语义 —— ①同名 namespace 的第二份声明
 * 合并成员（Bug 141）；②`namespace` 先声明 + `function` 后到时保留函数
 * （Bug 212）；③`export declare namespace` 进导出面（Bug 143）；④可选/rest 形参
 * 的 `optionalParams` 落盘（Bug 126）；⑤磁盘回读把**声明的**字面量恢复成
 * `exact`（Bug 280：`mock` 会被放宽成基类型 ⇒ 冷/热缓存产物不同）。
 *
 * **v12 → v13**：磁盘投影新增**提升 provenance**（`promoted`）—— 接口成员提升
 * 出来的名字既不是导出、也不是全局（Bug 123 / 253）⇒ 记录级标记必须一起往返，
 * 否则热缓存又把幽灵导出 / 幽灵全局放回来。
 *
 * **v14 → v15**：A2 残余 —— `HarvestSig` 的 fn 变体新增 `callable`
 * （`declare class` 类值不可裸调用）。旧缓存不含该字段 ⇒ 必须 miss，
 * 否则热缓存命中的类值丢掉 `facets.callable` ⇒
 * `JSON.stringify(obj, DeclaredClass)` 等产品面又变「声称不抛」的假绿。
 *
 * **v15 → v16**：brand 节点新增声明面身份（`qid` / `args`，与 core brand 的身份
 * 字段同口径）。旧缓存不带 ⇒ 热缓存命中的 brand 退回**按值**结构键 ⇒ 递归簇上
 * 键长 = 路径数（`typescript.d.ts` 收割后 `nudo check` OOM）。必须让旧缓存 miss。
 *
 * **v16 → v17**：磁盘落盘形态从「按值展开的 HarvestSig」改为**有界 DAG 节点表**
 * （每个不同 Abs 对象只序列化一次、引用按 id；节点数 / 输出字节双预算，流式写盘；
 * 超限整包不落盘）。旧的按值缓存既无法表示共享 DAG，也携带旧 ABI ⇒ 必须 miss。
 * 同时补齐槽位 flag（optional / readonly / …）往返。
 */
export const HARVEST_DISK_ABI = "nudo-harvest-disk-v17";

export type HarvestJson = {
  v: 1;
  pkg: string;
  pkgVersion?: string;
  /** harvest 旋钮（maxFiles 等）进键 */
  knobs: { maxFiles: number; abi: string };
  /** 全部 dts 内容 sha256（不只入口） */
  dtsHash: string;
  modules: Record<string, Record<string, HarvestSig>>;
  globals: Record<string, HarvestSig>;
  /**
   * 提升出来的接口成员（值位置接口声明）：它们既不是模块导出、也不是全局
   * （Bug 123 / 253）⇒ 记录级 provenance 必须一起往返，否则磁盘命中后
   * 「冷 / 热」两面又分叉（幽灵导出 / 幽灵全局随缓存冷热出现）。
   */
  promoted?: { globals?: string[]; modules?: Record<string, string[]> };
  /**
   * 收割统计（族 52 第 6 条）。
   *
   * - `skipped`：**丢了**（符号没进收割面）
   * - `degraded`：**降级**（符号在，但类型有未建模的部分）——**可选**字段，
   *   没有降级时**不出现**（旧磁盘缓存没有它 ⇒ 读回是 `undefined` ⇒ 视作 0）。
   */
  stats: { files: number; symbols: number; skipped: number; degraded?: number; budgetHit?: true };
};

export function sha256Hex(data: string): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * 落盘预算（DAG 表形态，v17）：
 *
 * - **节点数** = 不同 Abs 对象的数量（按对象身份去重）。共享 DAG 只算一次；
 *   菱形共享的路径数不再进入预算（`absToHarvestSig` 按值展开才是旧 OOM 根因）。
 * - **字节数** = 实际流式 JSON 输出字节数上限。
 *
 * 磁盘层只是冷启动优化 ⇒ 任一超限整包**不落盘**（不截断、不写半截缓存），
 * 冷路径照常 fresh harvest。默认节点数 2^22（高于 typescript.d.ts 实测 1,808,864
 * 个不同节点）；默认字节 64 MiB（typescript.d.ts 实测 ~47 MB）。
 */
export const MAX_HARVEST_DISK_DAG_NODES = 1 << 22;
export const MAX_HARVEST_DISK_DAG_BYTES = 64 * 1024 * 1024;
/** 旧常量名兼容别名：语义已从「路径数」改为「不同节点数」 */
export const MAX_HARVEST_DISK_SIG_NODES = MAX_HARVEST_DISK_DAG_NODES;

export type HarvestDagLimits = { maxNodes?: number; maxBytes?: number };

export type HarvestDagJson = {
  v: 1;
  format: "dag";
  abi: string;
  pkg: string;
  pkgVersion?: string;
  knobs: { maxFiles: number; abi: string };
  dtsHash: string;
  /** 不同 Abs 对象的表；引用按数组下标。 */
  nodes: unknown[];
  modules: Record<string, Record<string, number>>;
  globals: Record<string, number>;
  promoted?: { globals?: string[]; modules?: Record<string, string[]> };
  stats: { files: number; symbols: number; skipped: number; degraded?: number; budgetHit?: true };
};

export type HarvestDagWriteResult =
  | { ok: true; nodes: number; bytes: number }
  | { ok: false; reason: "nodes" | "bytes"; nodes: number; bytes: number };

type SlotLike = {
  value: Abs;
  optional?: boolean;
  readonly?: boolean;
  internal?: boolean;
  inherited?: boolean;
  symbolKey?: boolean;
  cell?: boolean;
};

const SLOT_OPT = 1;
const SLOT_RO = 2;
const SLOT_INT = 4;
const SLOT_INH = 8;
const SLOT_SYM = 16;
const SLOT_CELL = 32;

function slotBits(slot: SlotLike): number {
  let bits = 0;
  if (slot.optional === true) bits |= SLOT_OPT;
  if (slot.readonly === true) bits |= SLOT_RO;
  if (slot.internal === true) bits |= SLOT_INT;
  if (slot.inherited === true) bits |= SLOT_INH;
  if (slot.symbolKey === true) bits |= SLOT_SYM;
  if (slot.cell === true) bits |= SLOT_CELL;
  return bits;
}

/** `absToHarvestSig` / DAG 编码会下钻的子 Abs（精确同口径，不含未投影的 args） */
function forEachSigChild(a: Abs, visit: (child: Abs) => void): void {
  const s = a.shape;
  switch (s.k) {
    case "arr":
      visit(s.element);
      break;
    case "tuple":
      for (const e of s.elements) visit(e);
      if (s.rest) visit(s.rest);
      break;
    case "obj":
      for (const slot of Object.values(s.slots)) visit(slot.value);
      if (s.index) {
        visit(s.index.key);
        visit(s.index.value);
      }
      break;
    case "fn": {
      const rel = getFnImpl(a)?.relation;
      for (const p of rel?.paramTypes ?? s.paramTypes ?? []) visit(p);
      const ret = rel?.returnType ?? s.returnType;
      if (ret) visit(ret);
      if (rel?.condFallback) visit(rel.condFallback);
      for (const slot of Object.values(s.slots ?? {})) visit(slot.value);
      for (const o of s.overloads ?? []) {
        for (const p of o.paramTypes) visit(p);
        visit(o.returnType);
      }
      break;
    }
    case "sum":
      for (const m of s.members) visit(m);
      break;
    case "eff":
      visit(s.inner);
      break;
    case "brand":
      visit(s.shape);
      if (s.qid !== undefined) {
        for (const arg of s.args ?? []) visit(arg);
      }
      break;
    default:
      break;
  }
}

/** 合成 unknown（缺省 paramTypes / returnType 的投影保底）：用 -1 引用，解码时逐个新建。 */
const DAG_UNKNOWN_REF = -1;

function encodeDagSlots(
  slots: Record<string, SlotLike>,
  ref: (a: Abs) => number,
): unknown[] {
  const out: unknown[] = [];
  for (const [key, slot] of Object.entries(slots)) {
    const bits = slotBits(slot);
    out.push(bits === 0 ? [key, ref(slot.value)] : [key, ref(slot.value), bits]);
  }
  return out;
}

/** Abs → 紧凑 DAG 节点数组（引用按 id；投影语义与 absToHarvestSig 逐项对齐） */
function encodeDagNode(a: Abs, ids: Map<Abs, number>): unknown[] {
  const ref = (x: Abs): number => {
    const id = ids.get(x);
    if (id === undefined) throw new Error("dag-closed");
    return id;
  };
  if (a.term?.op === "var") return ["v", a.term.id];
  if (a.term?.op === "lit") {
    const v = a.term.value;
    if (v === undefined) return ["l"];
    if (v === null) return ["l", null];
    if (typeof v === "number" || typeof v === "string" || typeof v === "boolean") {
      return ["l", v];
    }
  }
  const s = a.shape;
  switch (s.k) {
    case "prim":
      return ["p", s.type];
    case "unknown":
      return ["u"];
    case "any":
      return ["a"];
    case "never":
      return ["n"];
    case "arr":
      return ["A", ref(s.element)];
    case "tuple":
      return ["T", s.elements.map(ref), s.rest ? ref(s.rest) : null];
    case "obj": {
      const index = s.index
        ? [ref(s.index.key), ref(s.index.value), s.index.fromWrite ? 1 : 0]
        : null;
      return ["O", encodeDagSlots(s.slots, ref), index, s.open ? 1 : 0];
    }
    case "fn": {
      const rel = getFnImpl(a)?.relation;
      const pts = rel?.paramTypes ?? s.paramTypes;
      const ret = rel?.returnType ?? s.returnType;
      const out: unknown[] = [
        "F",
        s.params,
        pts ? pts.map(ref) : s.params.map(() => DAG_UNKNOWN_REF),
        ret ? ref(ret) : DAG_UNKNOWN_REF,
      ];
      const extras: unknown[] = [];
      // 固定尾槽顺序：[opt, ctor, slots, inferFrom, condFallback, overloads, callable]
      const setExtra = (i: number, v: unknown): void => {
        while (extras.length <= i) extras.push(null);
        extras[i] = v;
      };
      if (s.optionalParams) setExtra(0, s.optionalParams.map((b) => (b ? 1 : 0)));
      if (s.ctor !== undefined) setExtra(1, s.ctor ? 1 : 0);
      if (s.slots && Object.keys(s.slots).length > 0) {
        setExtra(2, encodeDagSlots(s.slots, ref));
      }
      if (rel?.inferFrom) {
        setExtra(3, [rel.inferFrom.fromVar, rel.inferFrom.via, rel.inferFrom.inferVar]);
      }
      if (rel?.condFallback) setExtra(4, ref(rel.condFallback));
      if (s.overloads) {
        setExtra(
          5,
          s.overloads.map((o) => [o.paramTypes.map(ref), ref(o.returnType)]),
        );
      }
      if (a.facets?.callable !== undefined) setExtra(6, a.facets.callable ? 1 : 0);
      if (extras.length > 0) out.push(...extras);
      return out;
    }
    case "sum":
      return ["S", s.members.map(ref)];
    case "eff":
      return ["E", s.eff === "generator" ? "g" : "p", ref(s.inner)];
    case "brand": {
      const out: unknown[] = ["B", s.name, ref(s.shape)];
      if (s.qid !== undefined) {
        out.push(s.qid);
        out.push((s.args ?? []).map(ref));
      }
      return out;
    }
    default:
      return ["u"];
  }
}

function encodeDagNodeSafe(a: Abs, ids: Map<Abs, number>): unknown[] {
  try {
    return encodeDagNode(a, ids);
  } catch {
    return ["u"];
  }
}

/**
 * 流式写出 HarvestDag JSON。`emit` 可能已收到前缀/若干节点后函数返回
 * `{ok:false}`（超预算）——调用方必须写临时文件并在失败时删除，永远不落半截
 * 正式缓存。节点表按对象身份去重，**不构造**整棵 by-value 对象树，也不
 * `JSON.stringify` 整个大对象。
 */
export function writeHarvestDag(
  pkg: string,
  env: HarvestedEnv,
  meta: { dtsHash: string; maxFiles: number; pkgVersion?: string },
  emit: (chunk: string) => void,
  limits?: HarvestDagLimits,
): HarvestDagWriteResult {
  const maxNodes = limits?.maxNodes ?? MAX_HARVEST_DISK_DAG_NODES;
  const maxBytes = limits?.maxBytes ?? MAX_HARVEST_DISK_DAG_BYTES;
  const ids = new Map<Abs, number>();
  const list: Abs[] = [];
  let overflow = false;
  const assign = (a: Abs): void => {
    if (overflow) return;
    if (ids.has(a)) return;
    if (list.length >= maxNodes) {
      overflow = true;
      return;
    }
    ids.set(a, list.length);
    list.push(a);
  };
  for (const v of Object.values(env.globals)) assign(v);
  for (const rec of Object.values(env.modules)) {
    for (const v of Object.values(rec)) assign(v);
  }
  // 广度优先：先只按对象身份收集不同节点（O(不同节点数)，无路径展开）
  for (let i = 0; i < list.length && !overflow; i++) {
    forEachSigChild(list[i]!, assign);
  }
  if (overflow) {
    return { ok: false, reason: "nodes", nodes: list.length, bytes: 0 };
  }

  const idsOf = (v: Abs): number => {
    const id = ids.get(v);
    if (id === undefined) throw new Error("dag-closed");
    return id;
  };
  const globals: Record<string, number> = nullDict();
  for (const [k, v] of Object.entries(env.globals)) globals[k] = idsOf(v);
  const modules: Record<string, Record<string, number>> = nullDict();
  for (const [mod, rec] of Object.entries(env.modules)) {
    const named: Record<string, number> = nullDict();
    for (const [k, v] of Object.entries(rec)) named[k] = idsOf(v);
    modules[mod] = named;
  }
  const promotedGlobals = [...promotedNamesOf(env.globals)];
  const promotedModules: Record<string, string[]> = nullDict();
  for (const [mod, rec] of Object.entries(env.modules)) {
    const names = [...promotedNamesOf(rec)];
    if (names.length > 0) promotedModules[mod] = names;
  }
  const header = {
    v: 1,
    format: "dag",
    abi: HARVEST_DISK_ABI,
    pkg,
    ...(meta.pkgVersion ? { pkgVersion: meta.pkgVersion } : {}),
    knobs: { maxFiles: meta.maxFiles, abi: HARVEST_DISK_ABI },
    dtsHash: meta.dtsHash,
    modules,
    globals,
    ...(promotedGlobals.length > 0 || Object.keys(promotedModules).length > 0
      ? {
          promoted: {
            ...(promotedGlobals.length > 0 ? { globals: promotedGlobals } : {}),
            ...(Object.keys(promotedModules).length > 0 ? { modules: promotedModules } : {}),
          },
        }
      : {}),
    stats: env.stats,
  };

  let bytes = 0;
  const emitChunk = (chunk: string): boolean => {
    if (chunk.length === 0) return true;
    const b = Buffer.byteLength(chunk, "utf8");
    if (bytes + b > maxBytes) return false;
    emit(chunk);
    bytes += b;
    return true;
  };

  const head = JSON.stringify(header);
  const prefix = `${head.slice(0, -1)},"nodes":[`;
  if (!emitChunk(prefix)) {
    return { ok: false, reason: "bytes", nodes: list.length, bytes: 0 };
  }
  let pending: string[] = [];
  let pendingChars = 0;
  const flush = (): boolean => {
    if (pending.length === 0) return true;
    const chunk = pending.join("");
    pending = [];
    pendingChars = 0;
    return emitChunk(chunk);
  };
  for (let i = 0; i < list.length; i++) {
    const node = encodeDagNodeSafe(list[i]!, ids);
    const piece = `${i === 0 ? "" : ","}${JSON.stringify(node)}`;
    pending.push(piece);
    pendingChars += piece.length;
    if (pendingChars >= 65_536) {
      if (!flush()) return { ok: false, reason: "bytes", nodes: list.length, bytes };
    }
    if (pendingChars > maxBytes - bytes) {
      return { ok: false, reason: "bytes", nodes: list.length, bytes: bytes + pendingChars };
    }
  }
  if (!flush()) return { ok: false, reason: "bytes", nodes: list.length, bytes };
  if (!emitChunk("]}")) return { ok: false, reason: "bytes", nodes: list.length, bytes };
  return { ok: true, nodes: list.length, bytes };
}

/** 测量 env 的 DAG 落盘预算（不写盘；与 writeHarvestDag 同一编码/计数口径） */
export function measureHarvestDag(
  env: HarvestedEnv,
  limits?: HarvestDagLimits,
): HarvestDagWriteResult {
  return writeHarvestDag("", env, { dtsHash: "", maxFiles: 0 }, () => {}, limits);
}

/**
 * env 是否在 DAG 落盘预算内（落盘前的门）。按对象身份 memo 的不同节点数 +
 * 输出字节数判定；共享 DAG 不按路径数展开。超限 ⇒ false（整包不落盘）。
 */
export function harvestEnvWithinDiskBudget(
  env: HarvestedEnv,
  limits?: HarvestDagLimits,
): boolean {
  return measureHarvestDag(env, limits).ok;
}

/** Abs → 签名投影（丢 pred/conf；fn 只留参数名+类型面；保留泛型 α 与 lit term） */
export function absToHarvestSig(a: Abs): HarvestSig {
  if (a.term?.op === "var") {
    return { k: "tvar", name: a.term.id };
  }
  // lit term 优先：保留字面量值（bigint 按 prim 降级，不进 JSON）
  if (a.term?.op === "lit") {
    const v = a.term.value;
    if (v === null || v === undefined) return { k: "lit", value: v };
    if (typeof v === "number" || typeof v === "string" || typeof v === "boolean") {
      return { k: "lit", value: v };
    }
  }
  const s = a.shape;
  switch (s.k) {
    case "prim":
      return { k: "prim", type: s.type };
    case "unknown":
      return { k: "unknown" };
    case "any":
      return { k: "any" };
    case "never":
      return { k: "never" };
    case "arr":
      return { k: "arr", element: absToHarvestSig(s.element) };
    case "tuple":
      return {
        k: "tuple",
        elements: s.elements.map(absToHarvestSig),
        ...(s.rest ? { rest: absToHarvestSig(s.rest) } : {}),
      };
    case "obj": {
      const slots: Record<
        string,
        {
          v: HarvestSig;
          opt?: boolean;
          readonly?: boolean;
          internal?: boolean;
          inherited?: boolean;
          symbolKey?: boolean;
          cell?: boolean;
        }
      > = nullDict();
      for (const [key, slot] of Object.entries(s.slots)) {
        slots[key] = {
          v: absToHarvestSig(slot.value),
          ...(slot.optional ? { opt: true } : {}),
          ...(slot.readonly ? { readonly: true } : {}),
          ...(slot.internal ? { internal: true } : {}),
          ...(slot.inherited ? { inherited: true } : {}),
          ...(slot.symbolKey ? { symbolKey: true } : {}),
          ...(slot.cell ? { cell: true } : {}),
        };
      }
      return {
        k: "obj",
        slots,
        ...(s.index ? { index: { key: absToHarvestSig(s.index.key), value: absToHarvestSig(s.index.value) } } : {}),
        ...(s.open ? { open: true } : {}),
      };
    }
    case "fn": {
      // relation 槽是 α 替换真源（overload 合并可能只改 shape.returnType）
      const rel = getFnImpl(a)?.relation;
      const pts = rel?.paramTypes ?? s.paramTypes ?? s.params.map(() => ({ shape: { k: "unknown" }, conf: "mock" } as Abs));
      const paramTypes = pts.map(absToHarvestSig);
      const retSrc = rel?.returnType ?? s.returnType ?? ({ shape: { k: "unknown" }, conf: "mock" } as Abs);
      // 族 27 Bug 829 / 830：ctor facet 与静态槽不投影 ⇒ 缓存往返会把
      // 「构造器」抹成普通 fn（new 落「可构造性未知」⇒ 假红），
      // 把「类型字面量的调用签名带的具名成员」抹掉。
      const fnSlots: Record<string, { v: HarvestSig; opt?: boolean; readonly?: boolean }> = nullDict();
      for (const [key, slot] of Object.entries(s.slots ?? {})) {
        fnSlots[key] = {
          v: absToHarvestSig(slot.value),
          ...(slot.optional ? { opt: true } : {}),
          ...(slot.readonly ? { readonly: true } : {}),
        };
      }
      return {
        k: "fn",
        params: s.params,
        paramTypes,
        returns: absToHarvestSig(retSrc),
        ...(s.optionalParams ? { opt: [...s.optionalParams] } : {}),
        ...(s.ctor !== undefined ? { ctor: s.ctor } : {}),
        ...(Object.keys(fnSlots).length > 0 ? { slots: fnSlots } : {}),
        ...(rel?.inferFrom ? { inferFrom: rel.inferFrom } : {}),
        ...(rel?.condFallback ? { condFallback: absToHarvestSig(rel.condFallback) } : {}),
        // A6：重载集必须随 JSON 往返（否则磁盘缓存命中后派发面静默丢失）
        ...(s.overloads
          ? {
              overloads: s.overloads.map((o) => ({
                paramTypes: o.paramTypes.map(absToHarvestSig),
                returns: absToHarvestSig(o.returnType),
              })),
            }
          : {}),
        // A2 残余：类值的不可裸调用槽位必须随 JSON 往返（同 A6 overloads 纪律）
        ...(a.facets?.callable !== undefined ? { callable: a.facets.callable } : {}),
      };
    }
    case "sum":
      return { k: "sum", members: s.members.map(absToHarvestSig) };
    case "eff":
      return {
        k: s.eff === "generator" ? "generator" : "promise",
        value: absToHarvestSig(s.inner),
      };
    case "brand":
      return {
        k: "brand",
        name: s.name,
        // 声明面身份随 JSON 往返（否则磁盘命中的 brand 退回按值结构键）
        ...(s.qid !== undefined ? { qid: s.qid, args: (s.args ?? []).map(absToHarvestSig) } : {}),
        shape: absToHarvestSig(s.shape),
      };
    default:
      // 未建模 shape：诚实 unknown，不猜
      return { k: "unknown" };
  }
}

/** 签名投影 → mock Abs（conf 合 mock） */
export function harvestSigToAbs(sig: HarvestSig): Abs {
  const mark = (a: Abs): Abs => {
    a.conf = confJoin(a.conf, "mock");
    return a;
  };
  switch (sig.k) {
    case "prim": {
      // 原语类型白名单：bigint / symbol 与内存收割面同口径（Bug 795）。
      // 旧实现用 `as "number" | "string" | "boolean" | "bigint"` 硬转 —— 运行时
      // 侥幸透传 "symbol"，但类型上撒谎，且未知 prim 会被静默当成合法 prim。
      const t = sig.type;
      if (
        t !== "number" && t !== "string" && t !== "boolean" &&
        t !== "bigint" && t !== "symbol"
      ) {
        return mark(abs({ k: "unknown" }, undefined, undefined, "mock"));
      }
      return mark(abs({ k: "prim", type: t }, undefined, undefined, "mock"));
    }
    case "unknown":
      return mark(abs({ k: "unknown" }, undefined, undefined, "mock"));
    case "any":
      return mark(abs({ k: "any" }, undefined, undefined, "mock"));
    case "never":
      return mark(abs({ k: "never" }, undefined, undefined, "mock"));
    case "lit": {
      // Bug 280：磁盘投影里的 `lit` **只**来自 `.d.ts` 的**声明**（磁盘层没有
      // 「观测」数据）⇒ 它的置信度是 `exact`，不是「不确观测」。此前统一
      // `confJoin(..., "mock")` ⇒ 声明的字面量被 `widenUncertainLiteral`
      // 放宽成基类型 ⇒ 同一份 `.d.ts` 冷 / 热缓存发布**不同**的 zod / standard
      // 产物（热产物接受集更宽 ⇒ 消费端假绿）。
      const t =
        typeof sig.value === "number"
          ? "number"
          : typeof sig.value === "string"
            ? "string"
            : typeof sig.value === "boolean"
              ? "boolean"
              : typeof sig.value === "bigint"
                ? "bigint"
                : null;
      if (sig.value === null || t === null) {
        return abs({ k: "unknown" }, { op: "lit", value: sig.value }, undefined, "exact");
      }
      return abs(
        { k: "prim", type: t as "number" | "string" | "boolean" | "bigint" },
        { op: "lit", value: sig.value },
        undefined,
        "exact",
      );
    }
    case "arr":
      return mark(abs({ k: "arr", element: harvestSigToAbs(sig.element) }, undefined, undefined, "mock"));
    case "tuple":
      return mark(
        abs(
          {
            k: "tuple",
            elements: sig.elements.map(harvestSigToAbs),
            ...(sig.rest ? { rest: harvestSigToAbs(sig.rest) } : {}),
          },
          undefined,
          undefined,
          "mock",
        ),
      );
    case "obj": {
      const slots: Record<
        string,
        {
          value: Abs;
          optional?: boolean;
          readonly?: boolean;
          internal?: boolean;
          inherited?: boolean;
          symbolKey?: boolean;
          cell?: boolean;
        }
      > = nullDict();
      for (const [key, slot] of Object.entries(sig.slots)) {
        slots[key] = {
          value: harvestSigToAbs(slot.v),
          ...(slot.opt ? { optional: true } : {}),
          ...(slot.readonly ? { readonly: true } : {}),
          ...(slot.internal ? { internal: true } : {}),
          ...(slot.inherited ? { inherited: true } : {}),
          ...(slot.symbolKey ? { symbolKey: true } : {}),
          ...(slot.cell ? { cell: true } : {}),
        };
      }
      // 族 27 Bug 803：索引签名 + 开放对象标志必须还原 ⇒ 否则缓存往返把
      // 「开放对象 + 值域」抹成闭合空对象 ⇒ 成员读 undefined ⇒ 定抛 TypeError。
      return mark(
        abs(
          {
            k: "obj",
            slots,
            ...(sig.index
              ? { index: { key: harvestSigToAbs(sig.index.key), value: harvestSigToAbs(sig.index.value) } }
              : {}),
            ...(sig.open ? { open: true } : {}),
          },
          undefined,
          undefined,
          "mock",
        ),
      );
    }
    case "tvar":
      return mark(abs({ k: "any" }, { op: "var", id: sig.name }, undefined, "mock"));
    case "fn": {
      const paramTypes = sig.paramTypes.map(harvestSigToAbs);
      const returnType = harvestSigToAbs(sig.returns);
      // relationFn 双写 shape + impl.relation（磁盘回放后仍可 α 替换）
      const fn = relationFn(paramTypes, returnType, {
        params: sig.params,
        conf: "mock",
        // Bug 213：有界指纹（core 缺省指纹在共享 DAG 上指数级）
        fingerprint: boundedAbsKeyFingerprint(paramTypes, returnType),
        // 族 27 Bug 821 残留：条件元数据必须一起往返，否则缓存命中后
        // `infer` 绑定与假支丢失 ⇒ 冷/热缓存结论不一致。
        ...(sig.inferFrom ? { inferFrom: sig.inferFrom } : {}),
        ...(sig.condFallback ? { condFallback: harvestSigToAbs(sig.condFallback) } : {}),
      });
      // 族 27 Bug 829 / 830：ctor facet 与静态槽必须还原 ⇒ 否则缓存往返把
      // 「构造器」抹成普通 fn（`new` 落「可构造性未知」⇒ 假红），
      // 把「类型字面量的调用签名带的具名成员」抹掉。
      const fnShape = fn.shape;
      if (fnShape.k === "fn") {
        const fnSlots: Record<string, { value: Abs; optional?: boolean; readonly?: boolean }> = nullDict();
        for (const [key, slot] of Object.entries(sig.slots ?? {})) {
          fnSlots[key] = {
            value: harvestSigToAbs(slot.v),
            ...(slot.opt ? { optional: true } : {}),
            ...(slot.readonly ? { readonly: true } : {}),
          };
        }
        fn.shape = {
          ...fnShape,
          ...(sig.opt ? { optionalParams: [...sig.opt] } : {}),
          ...(sig.ctor !== undefined ? { ctor: sig.ctor } : {}),
          ...(Object.keys(fnSlots).length > 0 ? { slots: fnSlots } : {}),
          // A6：重载集随 JSON 往返还原（逐 arm 声明序）
          ...(sig.overloads
            ? {
                overloads: sig.overloads.map((o) => ({
                  paramTypes: o.paramTypes.map(harvestSigToAbs),
                  returnType: harvestSigToAbs(o.returns),
                })),
              }
            : {}),
        };
        // impl 与 shape 不得分叉（core 的必选元数两处都读）
        const impl = getFnImpl(fn);
        if (impl && sig.opt) impl.optionalParams = [...sig.opt];
      }
      // A2 残余：类值的「不可裸调用」槽位随磁盘往返还原 —— 不还原则热缓存
      // 命中的 declare class 值又退回「声称不抛」的假绿（冷/热不一致）。
      if (sig.callable !== undefined) {
        fn.facets = { ...(fn.facets ?? {}), callable: sig.callable };
      }
      return mark(fn);
    }
    case "sum":
      return mark(
        abs({ k: "sum", members: sig.members.map(harvestSigToAbs) }, undefined, undefined, "mock"),
      );
    case "promise":
    case "generator":
      return mark(
        abs(
          {
            k: "eff",
            eff: sig.k === "generator" ? "generator" : "promise",
            inner: harvestSigToAbs(sig.value),
          },
          undefined,
          undefined,
          "mock",
        ),
      );
    case "brand": {
      const out = mark(
        abs(
          {
            k: "brand",
            name: sig.name,
            // 声明面身份随 JSON 往返（磁盘命中的 brand 必须与 fresh harvest 同键）
            ...(sig.qid !== undefined
              ? { qid: sig.qid, args: (sig.args ?? []).map(harvestSigToAbs) }
              : {}),
            shape: harvestSigToAbs(sig.shape),
          },
          undefined,
          undefined,
          "mock",
        ),
      );
      // 按值读回的 brand 不经副本点：记下来，env 拼完统一登记身份子树
      if (sig.qid !== undefined && materializedIdentityBrands !== undefined) {
        materializedIdentityBrands.push(out);
      }
      return out;
    }
    default:
      return mark(abs({ k: "unknown" }, undefined, undefined, "mock"));
  }
}

export function serializeHarvestJson(
  pkg: string,
  env: HarvestedEnv,
  meta: { dtsHash: string; maxFiles: number; pkgVersion?: string },
): HarvestJson {
  // 无原型表：模块名 / 导出名撞 Object.prototype 成员（`__proto__` /
  // `constructor` / `toString` …）时既不会被吞，也不会写穿原型链
  // （Bug 828 / Bug 836）。
  const modules: Record<string, Record<string, HarvestSig>> = nullDict();
  for (const [mod, rec] of Object.entries(env.modules)) {
    const named: Record<string, HarvestSig> = nullDict();
    for (const [k, v] of Object.entries(rec)) named[k] = absToHarvestSig(v);
    modules[mod] = named;
  }
  const globals: Record<string, HarvestSig> = nullDict();
  for (const [k, v] of Object.entries(env.globals)) globals[k] = absToHarvestSig(v);
  const promotedGlobals = [...promotedNamesOf(env.globals)];
  const promotedModules: Record<string, string[]> = nullDict();
  for (const [mod, rec] of Object.entries(env.modules)) {
    const names = [...promotedNamesOf(rec)];
    if (names.length > 0) promotedModules[mod] = names;
  }
  return {
    v: 1,
    pkg,
    ...(meta.pkgVersion ? { pkgVersion: meta.pkgVersion } : {}),
    knobs: { maxFiles: meta.maxFiles, abi: HARVEST_DISK_ABI },
    dtsHash: meta.dtsHash,
    modules,
    globals,
    ...(promotedGlobals.length > 0 || Object.keys(promotedModules).length > 0
      ? {
          promoted: {
            ...(promotedGlobals.length > 0 ? { globals: promotedGlobals } : {}),
            ...(Object.keys(promotedModules).length > 0 ? { modules: promotedModules } : {}),
          },
        }
      : {}),
    stats: env.stats,
  };
}

/** HarvestJson → mock Abs 导出表（materialize）；损坏/版本不符 → null */
export function materializeHarvestJson(j: unknown): HarvestedEnv | null {
  if (!j || typeof j !== "object") return null;
  const h = j as HarvestJson;
  if (h.v !== 1) return null;
  // 旧 ABI（无 abi 字段或版本不符）→ 当 miss，避免空导出表命中
  if (h.knobs?.abi !== HARVEST_DISK_ABI) return null;
  if (!h.modules || typeof h.modules !== "object") return null;
  const identityBrands: Abs[] = [];
  materializedIdentityBrands = identityBrands;
  try {
    const modules: Record<string, Record<string, Abs>> = nullDict();
    for (const [mod, rec] of Object.entries(h.modules)) {
      const named: Record<string, Abs> = nullDict();
      for (const [k, sig] of Object.entries(rec)) named[k] = harvestSigToAbs(sig);
      modules[mod] = named;
    }
    const globals: Record<string, Abs> = nullDict();
    for (const [k, sig] of Object.entries(h.globals ?? {})) {
      globals[k] = harvestSigToAbs(sig);
    }
    // 提升 provenance 重放（记录级、不进 globals/modules 的键面）
    if (h.promoted?.globals) markPromotedNames(globals, h.promoted.globals);
    for (const [mod, names] of Object.entries(h.promoted?.modules ?? {})) {
      const rec = Object.hasOwn(modules, mod) ? modules[mod] : undefined;
      if (rec) markPromotedNames(rec, names);
    }
    const env: HarvestedEnv = {
      globals,
      modules,
      stats: h.stats ?? { files: 0, symbols: 0, skipped: 0 },
    };
    // 按值序列化 ⇒ 原本共享的实例读回成多个同键对象，不经任何副本点：身份键 ×
    // 就地写的登记在此补齐（内存收割的 `harvestDts` 同口径）
    registerHarvestedEnvBrands(env, tagIdentitySubtrees(identityBrands));
    return env;
  } catch {
    /* optional: malformed harvest JSON — treat as missing */
    return null;
  } finally {
    materializedIdentityBrands = undefined;
  }
}

function decodeDagSlots(
  raw: unknown,
  ref: (id: unknown) => Abs,
  fnOnly: boolean,
): Record<string, Slot> {
  if (!Array.isArray(raw)) throw new Error("dag-bad-slots");
  const slots: Record<string, Slot> = nullDict();
  for (const ent of raw) {
    if (!Array.isArray(ent) || ent.length < 2 || typeof ent[0] !== "string") {
      throw new Error("dag-bad-slot");
    }
    const bits = ent.length > 2 ? ent[2] : 0;
    if (typeof bits !== "number" || !Number.isInteger(bits) || bits < 0) {
      throw new Error("dag-bad-slot-flags");
    }
    const slot: Slot = { value: ref(ent[1]) };
    if (bits & SLOT_OPT) slot.optional = true;
    if (bits & SLOT_RO) slot.readonly = true;
    if (!fnOnly) {
      if (bits & SLOT_INT) slot.internal = true;
      if (bits & SLOT_INH) slot.inherited = true;
      if (bits & SLOT_SYM) slot.symbolKey = true;
      if (bits & SLOT_CELL) slot.cell = true;
    }
    slots[ent[0]] = slot;
  }
  return slots;
}

function decodeDagFn(
  shell: Abs,
  raw: unknown[],
  ref: (id: unknown) => Abs,
  refOrUnknown: (id: unknown) => Abs,
): void {
  const params = raw[1];
  const ptRaw = raw[2];
  const retRaw = raw[3];
  if (
    !Array.isArray(params) ||
    !params.every((p) => typeof p === "string") ||
    !Array.isArray(ptRaw) ||
    typeof retRaw !== "number"
  ) {
    throw new Error("dag-bad-fn");
  }
  const paramTypes = ptRaw.map((id) => refOrUnknown(id));
  const returnType = refOrUnknown(retRaw);
  const shape: Extract<Shape, { k: "fn" }> = {
    k: "fn",
    params: params as string[],
    paramTypes,
    returnType,
  };
  const relation: NonNullable<AbsFnImpl["relation"]> = { paramTypes, returnType };
  const impl: AbsFnImpl = {
    params: shape.params,
    relation,
    fingerprint: boundedAbsKeyFingerprint(paramTypes, returnType),
  };
  const optRaw = raw[4];
  let optionalParams: boolean[] | undefined;
  if (optRaw !== undefined && optRaw !== null) {
    if (!Array.isArray(optRaw)) throw new Error("dag-bad-opt");
    optionalParams = optRaw.map((b) => b === 1 || b === true);
    shape.optionalParams = optionalParams;
    impl.optionalParams = optionalParams;
  }
  const ctorRaw = raw[5];
  if (ctorRaw !== undefined && ctorRaw !== null) {
    if (ctorRaw !== 0 && ctorRaw !== 1) throw new Error("dag-bad-ctor");
    shape.ctor = ctorRaw === 1;
  }
  const slotsRaw = raw[6];
  if (slotsRaw !== undefined && slotsRaw !== null) {
    const slots = decodeDagSlots(slotsRaw, ref, true);
    const fnSlots: Record<string, { value: Abs; optional?: boolean; readonly?: boolean }> =
      nullDict();
    for (const [k, slot] of Object.entries(slots)) {
      fnSlots[k] = {
        value: slot.value,
        ...(slot.optional ? { optional: true } : {}),
        ...(slot.readonly ? { readonly: true } : {}),
      };
    }
    shape.slots = fnSlots;
  }
  const inferRaw = raw[7];
  if (inferRaw !== undefined && inferRaw !== null) {
    if (
      !Array.isArray(inferRaw) ||
      inferRaw.length < 3 ||
      typeof inferRaw[0] !== "string" ||
      (inferRaw[1] !== "arr" && inferRaw[1] !== "promise") ||
      typeof inferRaw[2] !== "string"
    ) {
      throw new Error("dag-bad-infer");
    }
    relation.inferFrom = { fromVar: inferRaw[0], via: inferRaw[1], inferVar: inferRaw[2] };
  }
  const fallbackRaw = raw[8];
  if (fallbackRaw !== undefined && fallbackRaw !== null) {
    relation.condFallback = ref(fallbackRaw);
  }
  const overloadsRaw = raw[9];
  if (overloadsRaw !== undefined && overloadsRaw !== null) {
    if (!Array.isArray(overloadsRaw)) throw new Error("dag-bad-overloads");
    shape.overloads = overloadsRaw.map((o) => {
      if (!Array.isArray(o) || !Array.isArray(o[0]) || typeof o[1] !== "number") {
        throw new Error("dag-bad-overload");
      }
      return {
        paramTypes: o[0].map((id) => ref(id)),
        returnType: ref(o[1]),
      };
    });
  }
  const callableRaw = raw[10];
  if (callableRaw !== undefined && callableRaw !== null) {
    if (callableRaw !== 0 && callableRaw !== 1) throw new Error("dag-bad-callable");
  }
  shell.shape = shape;
  shell.conf = "mock";
  attachFnImpl(shell, impl);
  if (callableRaw !== undefined && callableRaw !== null) {
    shell.facets = { ...(shell.facets ?? {}), callable: callableRaw === 1 };
  }
}

function fillDagNode(
  shell: Abs,
  raw: unknown,
  ref: (id: unknown) => Abs,
  refOrUnknown: (id: unknown) => Abs,
  brands: Abs[],
): void {
  if (!Array.isArray(raw) || typeof raw[0] !== "string") {
    throw new Error("dag-bad-node");
  }
  const tag = raw[0];
  switch (tag) {
    case "v": {
      if (typeof raw[1] !== "string") throw new Error("dag-bad-tvar");
      shell.shape = { k: "any" };
      shell.term = { op: "var", id: raw[1] };
      shell.conf = "mock";
      return;
    }
    case "l": {
      const v = raw.length === 1 ? undefined : raw[1];
      if (v === null || v === undefined) {
        shell.shape = { k: "unknown" };
        shell.term = { op: "lit", value: v };
        shell.conf = "exact";
        return;
      }
      if (typeof v === "number") shell.shape = { k: "prim", type: "number" };
      else if (typeof v === "string") shell.shape = { k: "prim", type: "string" };
      else if (typeof v === "boolean") shell.shape = { k: "prim", type: "boolean" };
      else throw new Error("dag-bad-lit");
      shell.term = { op: "lit", value: v };
      shell.conf = "exact";
      return;
    }
    case "p": {
      const t = raw[1];
      if (
        t !== "number" &&
        t !== "string" &&
        t !== "boolean" &&
        t !== "bigint" &&
        t !== "symbol"
      ) {
        shell.shape = { k: "unknown" };
      } else {
        shell.shape = { k: "prim", type: t };
      }
      shell.conf = "mock";
      return;
    }
    case "u":
      shell.shape = { k: "unknown" };
      shell.conf = "mock";
      return;
    case "a":
      shell.shape = { k: "any" };
      shell.conf = "mock";
      return;
    case "n":
      shell.shape = { k: "never" };
      shell.conf = "mock";
      return;
    case "A":
      shell.shape = { k: "arr", element: ref(raw[1]) };
      shell.conf = "mock";
      return;
    case "T": {
      if (!Array.isArray(raw[1])) throw new Error("dag-bad-tuple");
      shell.shape = {
        k: "tuple",
        elements: raw[1].map((id) => ref(id)),
        ...(raw[2] !== null && raw[2] !== undefined ? { rest: ref(raw[2]) } : {}),
      };
      shell.conf = "mock";
      return;
    }
    case "O": {
      const slots = decodeDagSlots(raw[1], ref, false);
      const shape: Extract<Shape, { k: "obj" }> = { k: "obj", slots };
      const idx = raw[2];
      if (idx !== null && idx !== undefined) {
        if (!Array.isArray(idx) || idx.length < 2) throw new Error("dag-bad-index");
        shape.index = {
          key: ref(idx[0]),
          value: ref(idx[1]),
          ...(idx[2] === 1 ? { fromWrite: true } : {}),
        };
      }
      if (raw[3] === 1) shape.open = true;
      shell.shape = shape;
      shell.conf = "mock";
      return;
    }
    case "F":
      decodeDagFn(shell, raw, ref, refOrUnknown);
      return;
    case "S": {
      if (!Array.isArray(raw[1])) throw new Error("dag-bad-sum");
      shell.shape = { k: "sum", members: raw[1].map((id) => ref(id)) };
      shell.conf = "mock";
      return;
    }
    case "E": {
      if (raw[1] !== "g" && raw[1] !== "p") throw new Error("dag-bad-eff");
      shell.shape = {
        k: "eff",
        eff: raw[1] === "g" ? "generator" : "promise",
        inner: ref(raw[2]),
      };
      shell.conf = "mock";
      return;
    }
    case "B": {
      if (typeof raw[1] !== "string") throw new Error("dag-bad-brand");
      const shape: Extract<Shape, { k: "brand" }> = {
        k: "brand",
        name: raw[1],
        shape: ref(raw[2]),
      };
      if (raw.length > 3) {
        if (typeof raw[3] !== "string" || !Array.isArray(raw[4])) {
          throw new Error("dag-bad-brand-qid");
        }
        shape.qid = raw[3];
        shape.args = raw[4].map((id) => ref(id));
        brands.push(shell);
      }
      shell.shape = shape;
      shell.conf = "mock";
      return;
    }
    default: {
      shell.shape = { k: "unknown" };
      shell.conf = "mock";
    }
  }
}

/** HarvestDag JSON → mock Abs 导出表（materialize）；损坏/ABI 不符 → null */
export function materializeHarvestDag(j: unknown): HarvestedEnv | null {
  if (!j || typeof j !== "object") return null;
  const d = j as Partial<HarvestDagJson>;
  if (
    d.v !== 1 ||
    d.format !== "dag" ||
    d.abi !== HARVEST_DISK_ABI ||
    d.knobs?.abi !== HARVEST_DISK_ABI
  ) {
    return null;
  }
  if (!Array.isArray(d.nodes) || d.nodes.length > MAX_HARVEST_DISK_DAG_NODES) return null;
  if (!d.modules || typeof d.modules !== "object" || !d.globals || typeof d.globals !== "object") {
    return null;
  }
  try {
    const nodes = d.nodes;
    const n = nodes.length;
    const cells: Abs[] = new Array(n);
    for (let i = 0; i < n; i++) {
      cells[i] = abs({ k: "unknown" }, undefined, undefined, "mock");
    }
    const ref = (id: unknown): Abs => {
      if (typeof id !== "number" || !Number.isInteger(id) || id < 0 || id >= n) {
        throw new Error("dag-bad-ref");
      }
      return cells[id]!;
    };
    const refOrUnknown = (id: unknown): Abs => {
      if (id === DAG_UNKNOWN_REF) {
        return abs({ k: "unknown" }, undefined, undefined, "mock");
      }
      return ref(id);
    };
    const brands: Abs[] = [];
    for (let i = 0; i < n; i++) {
      fillDagNode(cells[i]!, nodes[i], ref, refOrUnknown, brands);
    }
    const modules: Record<string, Record<string, Abs>> = nullDict();
    for (const [mod, rec] of Object.entries(d.modules)) {
      if (!rec || typeof rec !== "object") throw new Error("dag-bad-modules");
      const named: Record<string, Abs> = nullDict();
      for (const [k, id] of Object.entries(rec)) named[k] = ref(id);
      modules[mod] = named;
    }
    const globals: Record<string, Abs> = nullDict();
    for (const [k, id] of Object.entries(d.globals)) globals[k] = ref(id);
    if (d.promoted?.globals) markPromotedNames(globals, d.promoted.globals);
    for (const [mod, names] of Object.entries(d.promoted?.modules ?? {})) {
      const rec = Object.hasOwn(modules, mod) ? modules[mod] : undefined;
      if (rec) markPromotedNames(rec, names);
    }
    const rawStats = d.stats as Record<string, unknown> | undefined;
    const files = typeof rawStats?.files === "number" ? rawStats.files : 0;
    const symbols = typeof rawStats?.symbols === "number" ? rawStats.symbols : 0;
    const skipped = typeof rawStats?.skipped === "number" ? rawStats.skipped : 0;
    const stats: HarvestedEnv["stats"] = { files, symbols, skipped };
    if (typeof rawStats?.degraded === "number") stats.degraded = rawStats.degraded;
    if (rawStats?.budgetHit === true) stats.budgetHit = true;
    const env: HarvestedEnv = { globals, modules, stats };
    // 身份 brand 登记与内存收割 / 按值 materialize 同口径：共享 DAG 只登记一次
    registerHarvestedEnvBrands(env, tagIdentitySubtrees(brands));
    return env;
  } catch {
    /* optional: malformed DAG harvest JSON — treat as missing */
    return null;
  }
}

/** L2 键：pkg + version + knobs + dtsClosureHash（相对化；content-addressable） */
export function harvestCacheKey(
  pkg: string,
  meta: { dtsHash: string; maxFiles: number; pkgVersion?: string },
): string {
  const raw = [
    HARVEST_DISK_ABI,
    pkg,
    meta.pkgVersion ?? "-",
    String(meta.maxFiles),
    meta.dtsHash,
  ].join("\0");
  return sha256Hex(raw);
}

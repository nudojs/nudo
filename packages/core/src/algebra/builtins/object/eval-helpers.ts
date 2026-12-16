/**
 * Object.* 静态面共享 helper：nullish 接收者守卫、枚举键/值投影、类实例与
 * TA 枚举素材、自有键元组与描述符槽段、Object.create 的继承槽镜像。
 *
 * 仅向下依赖 abs/objects/invariants/descriptor 等叶子模块，不导入
 * methods.ts（避免静态面内部循环依赖）。
 */

import type { Abs } from "../../abs.ts";
import { abs, boolLit, strLit, unknown } from "../../abs.ts";
import {
  getSlot,
  joinAbs,
  markKeySetOpenAbs,
  keySetIncompleteAbs,
  type ObjShape,
} from "../../objects.ts";
import { undefAbs } from "../../hof.ts";
import { NudoThrow } from "../../diagnostics/nudo-throw.ts";
import { errorTypeAbs, recordMayThrow } from "../../diagnostics/may-throw.ts";
import { lookupObjAccessor, accessorTable } from "../../accessors.ts";
import { absFunction } from "../../abs-fn.ts";
import { str, noBody, typedArrayElementOf } from "../shared.ts";
import { getPropFlags, isEnumerableView } from "../invariants.ts";
import { classInstanceInnerOf } from "../../state/class-registry.ts";
import { mkPropDescAbs } from "./descriptor.ts";
import { typedArrayEnumKeyView } from "./enum-entries.ts";

/** 标记「自有键集不完备」（组键运行时决定、静态不可知的那一族） */
export function markKeySetOpen(o: Abs): Abs {
  return markKeySetOpenAbs(o);
}

/** 该对象的自有键集是否不完备（⇒ 键家族折 partial） */
export function keySetIncomplete(o: Abs): boolean {
  return keySetIncompleteAbs(o);
}

/**
 * obj 接收者的索引签名值域（`shape.index.value`，如 `Record<string, number>`
 * 的 number）。
 */
export function objIndexValue(a: Abs): Abs | undefined {
  return a.shape.k === "obj" ? (a.shape as ObjShape).index?.value : undefined;
}

/** values / entries 折 partial 的元素值域：已知槽值域 ∪ 索引签名值域；空 ⇒ unknown */
export function enumOpenValueDomain(vals: Abs[], indexValue: Abs | undefined): Abs {
  const parts = indexValue !== undefined ? [...vals, indexValue] : vals;
  if (parts.length === 0) return unknown;
  return parts.reduce((x, y) => joinAbs(x, y));
}

/**
 * 抽象接收者可能 nullish → ToObject/RequireObjectCoercible may TypeError
 *（Bug 27/35/61：仅补 throws 效果，值域不变；any/unknown/含 nullish 臂
 * union 才记——prim/obj/tuple/fn/brand 形态原生全定）。
 */
export function noteRecvMayNullish(a: Abs | undefined, cause: string): void {
  if (!a) return;
  const mayNullish = (m: Abs): boolean =>
    m.shape.k === "any" ||
    m.shape.k === "unknown" ||
    (m.term?.op === "lit" && (m.term.value === null || m.term.value === undefined));
  const k = a.shape.k;
  if (
    k === "any" ||
    k === "unknown" ||
    (k === "sum" && (a.shape as unknown as { members: Abs[] }).members.some(mayNullish))
  ) {
    recordMayThrow({ kind: "TypeError", cause });
  }
}

/** nullish 接收者守卫（Object 静态面共用）：缺省 ≡ undefined（Bug 61）或
 *  nullish 字面量（Bug 35）→ ToObject/RequireObjectCoercible 定抛 TypeError。 */
export function throwIfNullishRecv(a0: Abs | undefined): void {
  if (!a0 || (a0.term?.op === "lit" && (a0.term.value === null || a0.term.value === undefined))) {
    throw new NudoThrow(errorTypeAbs("TypeError"));
  }
}

/** enumerable:false（defineProperty 记录）/ internal 私有槽（Bug 84）的键
 *  从枚举视图剔除；includeSymbols 供 assign/defineProperties（原生
 *  [[OwnPropertyKeys]] 含可枚举 symbol——经 "@@X" 投影槽），默认剔除
 *  （Object.keys/values/entries 是字符串键视图，Bug 117）
 *
 *  Bug 276：可枚举性判定走 `isEnumerableView`（invariants.ts）——flags 表
 *  有**两套载体**（brand 自身 / brand 的内层 obj），必须并查，否则漏判
 *  （defineProperty 记在 brand 上、枚举面查 inner ⇒ 不可枚举自有键被当
 *  可枚举键发布，与 for-in 面互斥）。 */
export function enumKeys(
  slots: Record<string, unknown>,
  target: Abs,
  includeSymbols = false,
): string[] {
  return Object.keys(slots).filter(
    (k) =>
      isEnumerableView(target, k) &&
      (slots[k] as { internal?: boolean })?.internal !== true &&
      // Bug 275：inherited 槽是**原型链**解析槽（Object.create 镜像的
      // proto 字段 / Error 的 name）——原生自有键视图一律看不到
      (slots[k] as { inherited?: boolean })?.inherited !== true &&
      (includeSymbols || (slots[k] as { symbolKey?: boolean })?.symbolKey !== true),
  );
}

/** Bug 84/115：用户类实例的公有可枚举自有键（顺序 = 槽序 ∪ 访问器安装序）。
 *  **不求值 getter**——Object.keys / gOPN 是纯键视图（原生不执行 [[Get]]，
 *  访问器只由 accessorTable 侧表记录）；非类实例面 → undefined。
 *  Bug 295：Object.keys 家族是**字符串键**视图——symbol 键不进（原生类实例
 *  的 keys 家族看不到 Symbol.toStringTag）。enumKeys 是 CopyDataProperties
 *  视图（含 symbol 键）⇒ 这里用本地 enumKeys（includeSymbols 默认 false）。 */
export function classInstanceEnumKeys(a0: Abs | undefined): string[] | undefined {
  const inner = a0 ? classInstanceInnerOf(a0) : undefined;
  if (!inner) return undefined;
  const slots = (inner.shape as ObjShape).slots as Record<string, { value: Abs }>;
  // Bug 276：flags 载体取 **brand**（a0）——isEnumerableView 会并查 brand
  // 自身与其内层 obj 两套载体（defineProperty 的 flags 记在 brand 上）
  // Bug 115：自有 getter 住内层 obj 的 accessorTable —— 键集 = 枚举槽 ∪
  // 可枚举访问器键。
  const acc = accessorTable.get(inner as object);
  const keys = new Set(enumKeys(slots, a0!));
  if (acc) {
    for (const k of acc.keys()) {
      if (isEnumerableView(a0!, k)) keys.add(k);
    }
  }
  return [...keys];
}

/** Bug 84/115：用户类实例的公有可枚举自有键值对（私有 Slot.internal
 *  剔除）；非类实例面 → undefined（调用方保持既有保守口径）。
 *  Object.values / entries / spread / assign 是 **[[Get]] 语义**——真 getter
 *  （this = 实例）在此求值；纯键视图必须走 classInstanceEnumKeys。 */
export function classInstanceEnumEntries(
  a0: Abs | undefined,
): Array<[string, Abs]> | undefined {
  const inner = a0 ? classInstanceInnerOf(a0) : undefined;
  const keys = classInstanceEnumKeys(a0);
  if (!inner || !keys) return undefined;
  const slots = (inner.shape as ObjShape).slots as Record<string, { value: Abs }>;
  const acc = accessorTable.get(inner as object);
  return keys.map((k): [string, Abs] => {
    const g = acc?.get(k)?.get;
    return [k, g ? g(a0!) : (getSlot(slots, k)?.value ?? unknown)];
  });
}

/** Bug 125：TA brand 枚举投影素材——typedArrayEnumKeyView（exact/open/
 * 非 TA）+ 元素域 prim（枚举键全在界内，元素读不并入越界 undefined 臂） */
export function taEnumInfo(
  a0: Abs | undefined,
): { view: { k: "exact"; count: number } | { k: "open" }; elem: Abs } | undefined {
  const view = typedArrayEnumKeyView(a0);
  if (!view) return undefined;
  const et = typedArrayElementOf((a0!.shape as { name?: string }).name ?? "") ?? "number";
  return { view, elem: abs({ k: "prim", type: et }, undefined, undefined, "exact") };
}

/** Bug 129：freeze/seal 的 TA 非空守卫——SetIntegrityLevel 对整数索引
 * 异质对象不可行：长度槽可证 >0 → 定抛 TypeError（V8「Cannot freeze|
 * seal array buffer views with elements」）、==0 合法照冻、长度抽象/
 * 未建模（无 length 槽）→ may。抽象接收者（any/unknown/含 any 臂或
 * 开放长度 TA 臂的 sum）可能是非空 TA → may（gate 面）。preventExtensions/
 * isFrozen/isSealed 原生对 TA 不抛——不走此守卫。 */
export function taSetIntegrityGuard(recv: Abs | undefined, what: "freeze" | "seal"): void {
  const view = typedArrayEnumKeyView(recv);
  if (view) {
    if (view.k === "exact") {
      if (view.count > 0) throw new NudoThrow(errorTypeAbs("TypeError"));
    } else {
      recordMayThrow({ kind: "TypeError", cause: `Cannot ${what} array buffer views with elements` });
    }
    return;
  }
  const cause = `Cannot ${what} array buffer views with elements`;
  const mayTa = (m: Abs): boolean =>
    m.shape.k === "any" || m.shape.k === "unknown" || typedArrayEnumKeyView(m) !== undefined;
  const k = recv?.shape.k;
  if (k === "any" || k === "unknown") {
    recordMayThrow({ kind: "TypeError", cause });
  } else if (k === "sum") {
    if ((recv!.shape as unknown as { members: Abs[] }).members.some(mayTa)) {
      recordMayThrow({ kind: "TypeError", cause });
    }
  }
}

/** Object.keys/values/entries/assign + 不变性方法 */
/** 字符串字面量接收者的下标枚举（keys / entries 共用骨架）：code unit
 *  下标（不是 Array.from 的 code point 序号），长度/键序/精确度单源——
 *  keys 逐字符、entries 逐 [下标, 字符] 对，元素构造由 make 注入。 */
export function stringIndexTupleAbs(s: string, make: (i: number) => Abs): Abs {
  return abs(
    { k: "tuple", elements: Array.from({ length: s.length }, (_, i) => make(i)) },
    undefined,
    undefined,
    "exact",
  );
}

/**
 * 族 65 · Bug 240：`Object.getOwnPropertySymbols` 的**自有 symbol 键**投影。
 *
 * 键集**不可判**时（开放 obj / 抽象 brand / arr / eff / any / unknown /
 * sum / Proxy / 原型 brand——引擎未建模原型对象自身的 symbol 键）⇒ 返回
 * undefined（调用方沿保守 `symbol[]` 域，**不折空**：空是自信的确切错值）。
 */
export function ownSymbolKeysAbs(a0: Abs): Abs | undefined {
  const symPrim = (): Abs => abs({ k: "prim", type: "symbol" }, undefined, undefined, "path");
  const tupleOf = (n: number): Abs =>
    abs({ k: "tuple", elements: Array.from({ length: n }, () => symPrim()) }, undefined, undefined, "exact");
  const countOwn = (
    slots: Record<string, { value: Abs; internal?: boolean; inherited?: boolean; symbolKey?: boolean }>,
  ): number =>
    Object.keys(slots).filter((n) => {
      const s = slots[n]!;
      return s.symbolKey === true && s.internal !== true && s.inherited !== true;
    }).length;
  // 闭合槽表 → 自有 symbol 键计数元组；open / index 槽表不可判 → undefined
  //（obj 臂与 brand 内层臂同款收尾，单源）。
  const ownSymbolsTuple = (os: {
    slots: Record<string, { value: Abs; internal?: boolean; inherited?: boolean; symbolKey?: boolean }>;
    open?: boolean;
    index?: unknown;
  }): Abs | undefined =>
    os.open === true || os.index !== undefined ? undefined : tupleOf(countOwn(os.slots));
  const s = a0.shape;
  if (s.k === "obj") {
    return ownSymbolsTuple(s as unknown as Parameters<typeof ownSymbolsTuple>[0]);
  }
  if (s.k === "brand") {
    // Proxy：ownKeys 陷阱可给任意 symbol 键 ⇒ 不可判。
    if (s.name === "Proxy") return undefined;
    // 原型 brand（`X.prototype`）：引擎只建模了原型的**字符串**自有键，
    // 原型的自有 symbol 键未建模 ⇒ 不可判（不折空）。
    // A10 例外：值显式携带 `facets.protoOwnKeys.symbols` 时按携带的键数
    // 精确投影；未携带 ⇒ 旧行为逐字不变（不凭空折空）。
    if (s.name.endsWith(".prototype")) {
      const symbols = a0.facets?.protoOwnKeys?.symbols;
      return symbols === undefined ? undefined : tupleOf(symbols.length);
    }
    const inner = s.shape;
    if (inner.shape.k !== "obj") return undefined;
    return ownSymbolsTuple(inner.shape as unknown as Parameters<typeof ownSymbolsTuple>[0]);
  }
  if (s.k === "tuple") {
    // 元组 = 闭合数组值：引擎槽域无 symbol 键 ⇒ 原生无自有 symbol 键。
    return tupleOf(0);
  }
  if (s.k === "prim") {
    // 装箱原始值（Number / String / Boolean / BigInt / Symbol 包装）：
    // 原生包装器无自有 symbol 键。
    return tupleOf(0);
  }
  if (s.k === "fn") {
    // 函数值：自有键 = 静态 / expando 槽（引擎建模在 fn 槽域）⇒ symbol 键
    // 取 symbolKey 槽计数。
    const slots = s.slots;
    if (!slots) return tupleOf(0);
    return tupleOf(countOwn(slots));
  }
  return undefined;
}

/**
 * Bug 57/84：访问器属性描述符（get/set thunk 包成 fn Abs；调用经 apply 钩子
 * 求值）。this 回退 target——描述符 getter 被调用时 this 为接收者（obj 臂为
 * 本体、类实例臂为承载槽的内层 inner，但原生 this 是 brand 实例，侧表 thunk
 * 闭包已绑定接收者语义）。gOPD 与 gOPDs 共用（单一实现）。
 */
export function accessorPropDescAbs(target: Abs, key: string): Abs | undefined {
  const acc = lookupObjAccessor(target, key);
  if (!acc) return undefined;
  const flags = getPropFlags(target)?.get(key);
  const wrapGet = (thunk: (t: Abs) => Abs): Abs =>
    absFunction(["_this"], {
      body: noBody,
      apply: (_args, thisVal) => thunk(thisVal ?? target),
    });
  const wrapSet = (thunk: (t: Abs, v: Abs) => Abs): Abs =>
    absFunction(["_this", "value"], {
      body: noBody,
      apply: (args2, thisVal) => {
        thunk(thisVal ?? target, args2[0] ?? undefAbs());
        return undefAbs(); // setter 返回值原生丢弃
      },
    });
  return abs(
    {
      k: "obj",
      slots: {
        get: { value: acc.get ? wrapGet(acc.get) : undefAbs() },
        set: { value: acc.set ? wrapSet(acc.set) : undefAbs() },
        enumerable: { value: boolLit(flags?.enumerable !== false) },
        configurable: { value: boolLit(flags?.configurable !== false) },
      },
    },
    undefined,
    undefined,
    "exact",
  );
}

/**
 * Bug 125：TA brand 的枚举键元组（Object.keys 面 / gOPN 面同键集）——下标键
 * "0".."n-1"（整数索引异质属性，自有可枚举；length 是 %TypedArray%.prototype%
 * 访问器非自有键——gOPN 原生也不含，node 实测 gOPN(new Uint8Array(3)) →
 * ["0","1","2"]）。长度槽可知（数字/字面量源构造形态）→ 精确键元组；长度
 * 开放 → 诚实 partial string[]（此前整族折 []——wrong-exact）。非 TA →
 * undefined（调用方走后续 brand 分类）。
 */
export function taOwnKeysTuple(a0: Abs | undefined): Abs | undefined {
  const view = typedArrayEnumKeyView(a0);
  if (!view) return undefined;
  return view.k === "exact"
    ? abs(
        { k: "tuple", elements: Array.from({ length: view.count }, (_, i) => strLit(String(i))) },
        undefined,
        undefined,
        "exact",
      )
    : abs({ k: "arr", element: str("path") }, undefined, undefined, "partial");
}

/**
 * gOPD 三个内层闭 obj 臂（.prototype 原型槽 / 用户类实例 / Error 家族 brand）
 * 共用的「自有槽 → 描述符」段。
 */
export function ownSlotDescriptor(
  a0: Abs,
  inner: Abs,
  key: string,
  skipInherited: boolean,
): Abs | undefined {
  const slots = (inner.shape as ObjShape)
    .slots as Record<string, { value: Abs; internal?: boolean; inherited?: boolean }>;
  if (!Object.prototype.hasOwnProperty.call(slots, key)) return undefined;
  const slot = slots[key]!;
  if (slot.internal === true || (skipInherited && slot.inherited === true)) {
    return undefAbs();
  }
  const accDesc = accessorPropDescAbs(inner, key);
  if (accDesc) return accDesc;
  const flags = getPropFlags(a0)?.get(key) ?? getPropFlags(inner)?.get(key);
  return mkPropDescAbs(
    slot.value,
    flags?.writable !== false,
    flags?.enumerable !== false,
    flags?.configurable !== false,
  );
}

/**
 * Bug 275：`Object.create(proto)` 的对象 Abs 必须**可见** proto 上的字段
 * （运行时 HasProperty / TS 结构类型口径）。把 proto 的自有槽**键**镜像到
 * 新对象并打 `Slot.inherited`；值折 `unknown`。
 */
export function inheritedProtoSlots(proto: Abs): Record<string, { value: Abs; inherited: boolean }> {
  const inner =
    proto.shape.k === "brand"
      ? proto.shape.shape.shape.k === "obj"
        ? proto.shape.shape.shape
        : undefined
      : proto.shape.k === "obj"
        ? proto.shape
        : undefined;
  if (!inner) return {};
  const out: Record<string, { value: Abs; inherited: boolean }> = {};
  for (const [k, s] of Object.entries((inner as ObjShape).slots)) {
    // internal 私有槽 / symbol 投影槽不是字符串属性面（原生不可见）
    if (s.internal === true || s.symbolKey === true) continue;
    out[k] = { value: unknown, inherited: true };
  }
  return out;
}

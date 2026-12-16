/**
 * 枚举视图的接收者键投影与 groupBy 折叠：boxedStringEnumEntries（装箱
 * String 下标字符槽）、BUILTIN_BRAND_NO_ENUM_KEYS（零可枚举自有键的内建
 * brand 表）、GroupByFold/groupByElements/foldGroupBy（Object.groupBy /
 * Map.groupBy 共用）。
 *
 * Invariants:
 * - 键投影与 invariants 域同口径：isEnumerableView（propFlags enumerable:
 *   false + Slot.internal）剔除；TypedArray 不入零键表（Bug 125——整数
 *   索引自有可枚举，走 typedArrayEnumKeyView 按长度槽投影；length 槽虽
 *   入 brand 但 enumerable:false）。
 * - foldGroupBy 是 array-grouping 单一折叠（Bug 5/26）：校验序
 *   RequireObjectCoercible → 回调 IsCallable → items 可迭代性（非字符串
 *   prim 定抛 not iterable）；回调逐元素执行（(value, k) 双参）求键，键非
 *   可装字面量 → 键集开放（unkeyed 收元素域，Map shadow 值用）；property
 *   模式键经 ToPropertyKey 折字符串槽键、map 模式原始键 SameValueZero
 *   字面量合并（type 前缀区分 1 与 "1"）。
 * - 不可判（any/unknown/sum items、obj/fn/未知 brand items、不可执行回调）
 *   → status "unknown"/open，may-throw 在此记录，调用方折保守值。
 * - Bug 308：**两套键视图不得混用**——BUILTIN_BRAND_NO_ENUM_KEYS 是「零
 *   **可枚举**自有键」（服务 Object.keys/values/entries/for..in），
 *   builtinBrandOwnKeyNames 是「**全部**自有键」（gOPN 语义）——RegExp
 *   实例的自有 `lastIndex`（非可枚举）只进后者。
 *
 * 兄弟模块边界：methods.ts（Object.groupBy/枚举 case）与 error/ 域
 * （namespace 的 Map.groupBy）共用 foldGroupBy。
 */

import type { Abs } from "../../abs.ts";
import { litValue, numLit, strLit, unknown } from "../../abs.ts";
import { mapEntriesAbs, setElementsAbs } from "../../collections.ts";
import { undefAbs, applyCallbackValue, validateCallableArg } from "../../hof.ts";
import { isNullishLitAbs } from "../../state/abs-predicates.ts";
import { pTrue } from "../../pred.ts";
import { defaultLeakBudget } from "../../diagnostics/leak.ts";
import { emptyEnv } from "../../ast-env.ts";
import { TYPED_ARRAY_ELEMENT } from "../shared.ts";
import { NudoThrow } from "../../diagnostics/nudo-throw.ts";
import { errorTypeAbs, recordMayThrow } from "../../diagnostics/may-throw.ts";
import { str } from "../shared.ts";
import { markDomainShared } from "../../len-sharing.ts";
import { isEnumerableView } from "../invariants.ts";
// 族 58 · Bug 321/3：原型 brand 的自有键集判定（单一事实源）。
import { protoOwnKeysOf } from "../../state/brand-tables.ts";

/**
 * Bug 43：boxed String brand（new String("ab") / Object('ab') 字面量箱）的
 * 可枚举自有键值对——下标字符槽（"0".."n-1"；length 不可枚举、
 * [[PrimitiveValue]] 内部槽已标 enumerable:false）。open 空箱键集未知 →
 * undefined（调用方落 generic 保守域）。
 */
export function boxedStringEnumEntries(a0: Abs | undefined): Array<[string, Abs]> | undefined {
  if (!a0 || a0.shape.k !== "brand" || (a0.shape as { name?: string }).name !== "String") {
    return undefined;
  }
  const inner = (a0.shape as { shape?: Abs }).shape;
  if (!inner || inner.shape.k !== "obj") return undefined;
  const os = inner.shape as unknown as {
    slots: Record<string, { value: Abs }>;
    open?: boolean;
  };
  if (os.open) return undefined;
  const out: Array<[string, Abs]> = [];
  for (const [k, v] of Object.entries(os.slots)) {
    if (k === "length") continue;
    if (!isEnumerableView(inner, k)) continue;
    out.push([k, v.value]);
  }
  out.sort((a, b) => Number(a[0]) - Number(b[0]));
  return out;
}

/** Bug 43：零可枚举自有字符串键的内建 brand（Map/Set/Date/Error 家族/…；
 *  Number/Boolean 是装箱 brand（Object(1)/new Boolean）——内建构造器本身
 *  不是 brand 形态，无混淆） */
const BUILTIN_BRAND_NO_ENUM_KEYS = new Set([
  "Map", "Set", "WeakMap", "WeakSet", "WeakRef", "FinalizationRegistry",
  "Date", "RegExp", "Promise", "Number", "Boolean",
  "Error", "TypeError", "RangeError", "ReferenceError", "SyntaxError",
  "EvalError", "URIError", "AggregateError",
  "URL", "URLSearchParams", "ArrayBuffer", "SharedArrayBuffer", "DataView",
  "RegExpMatchIterator", "RegExpStringIterator",
]);

/** Bug 125：TypedArray 不入零键表——整数索引异质属性（ECMA-262 §10.4.5）
 * 是自有 { enumerable: true } 键 "0".."length-1"（length 才是原型访问器，
 * 非自有键）。此前整族折空是 wrong-exact；键投影走 typedArrayEnumKeyView
 *（与 for-in 的 $forInKeys 同口径）。 */
export function builtinBrandNoEnumKeys(a0: Abs | undefined): boolean {
  if (!a0 || a0.shape.k !== "brand") return false;
  const name = (a0.shape as { name?: string }).name ?? "";
  // 族 58 · Bug 321/3：原型 brand（`X.prototype`）也归「零**可枚举**自有键」
  // ——原生原型对象的自有成员（constructor / 方法 / 访问器）**全是**不可枚举
  // 数据属性（node v26.10.0 实测：Object.keys(Error.prototype) === []、
  // Object.keys(class A { m(){} }.prototype) === []）⇒ 可枚举自有键恒空。
  // （gOPN 面是「**全部**自有键」，另走 builtinBrandOwnKeyNames。）
  if (name.endsWith(".prototype")) return true;
  if (!BUILTIN_BRAND_NO_ENUM_KEYS.has(name)) return false;
  // Bug 277：用户可在实例上新增自有可枚举属性（`e.code = 42` / `m.foo = 1`
  // / `d.bar = 2`）⇒「零可枚举自有键」只对**没被用户改过**的实例成立
  // ⇒ 判定须先查接收者的内层槽表（不得折 exact 空）。
  const user = builtinBrandUserEnumEntries(a0);
  return !user || user.length === 0;
}

/**
 * Bug 277：内层槽表装的是**内部数据**（而非自有属性）的内建 brand 家族——
 * RegExp 的 source/flags/global（原生是 `%RegExp.prototype%` 上的**访问器**
 * ——非自有键）、URL 的 href/origin/…、ArrayBuffer 的 byteLength、DataView
 * 的 byteOffset/byteLength……⇒ 这些槽**不得**当「用户新增的自有键」投影
 *（否则把内部数据当自有键发布 = 自信的确切错值）。这些家族的 gOPN 面另走
 * builtinBrandOwnKeyNames（RegExp 的 `lastIndex` 是唯一自有键）。
 */
const BUILTIN_BRAND_INTERNAL_SLOT_FAMILIES = new Set([
  "RegExp",
  "URL",
  "URLSearchParams",
  "ArrayBuffer",
  "SharedArrayBuffer",
  "DataView",
]);

/** 内建 brand 的内层 obj（构造期装内部槽 / 用户新增属性的那张槽表） */
function builtinBrandInnerObj(a0: Abs): Abs | undefined {
  const inner = (a0.shape as { shape?: Abs }).shape;
  if (!inner || inner.shape.k !== "obj") return undefined;
  const os = inner.shape as unknown as { open?: boolean; index?: unknown };
  if (os.open || os.index) return undefined;
  return inner;
}

/**
 * Bug 277：内建 brand 实例上**用户新增的自有可枚举键**（枚举视图）——
 * 内层槽表里非 internal 私有槽 / 非 inherited 原型链槽 / 非 symbol 投影槽，
 * 且**未被标 enumerable:false** 的那些（构造期装的内部槽——Error 家族的
 * stack/message/name、装箱 brand 的 [[PrimitiveValue]]——皆标不可枚举）。
 *
 * 返回 undefined = 该 brand 不适用本投影（用户类实例走
 * classInstanceEnumEntries；原型 brand / 内部数据家族见各自说明）。
 */
export function builtinBrandUserEnumEntries(a0: Abs | undefined): Array<[string, Abs]> | undefined {
  if (!a0 || a0.shape.k !== "brand") return undefined;
  const name = (a0.shape as { name?: string }).name ?? "";
  if (name.endsWith(".prototype")) return undefined;
  if (!BUILTIN_BRAND_NO_ENUM_KEYS.has(name)) return undefined;
  if (BUILTIN_BRAND_INTERNAL_SLOT_FAMILIES.has(name)) return undefined;
  const inner = builtinBrandInnerObj(a0);
  if (!inner) return undefined;
  const os = inner.shape as unknown as {
    slots: Record<string, { value: Abs; internal?: boolean; inherited?: boolean; symbolKey?: boolean }>;
  };
  const out: Array<[string, Abs]> = [];
  for (const [k, v] of Object.entries(os.slots)) {
    if (v.internal === true || v.inherited === true || v.symbolKey === true) continue;
    // 可枚举性并查两套载体（brand 自身 / brand 的内层 obj——invariants.ts
    // 的 isEnumerableView 口径）
    if (!isEnumerableView(a0, k)) continue;
    out.push([k, v.value]);
  }
  return out;
}

/**
 * Bug 277：内建 brand 实例上**用户新增的自有键**（gOPN 语义 = **全部**自有
 * 键，含不可枚举）——同 builtinBrandUserEnumEntries 的槽来源，但**不**按
 * 可枚举性过滤。
 */
export function builtinBrandUserOwnKeys(a0: Abs | undefined): string[] | undefined {
  const entries = builtinBrandUserEnumEntries(a0);
  if (!entries) return undefined;
  const inner = builtinBrandInnerObj(a0!);
  if (!inner) return undefined;
  const os = inner.shape as unknown as {
    slots: Record<string, { value: Abs; internal?: boolean; inherited?: boolean; symbolKey?: boolean }>;
  };
  return Object.keys(os.slots).filter(
    (k) =>
      os.slots[k]!.internal !== true &&
      os.slots[k]!.inherited !== true &&
      os.slots[k]!.symbolKey !== true,
  );
}

/**
 * Bug 308：内建 brand 的**自有键集**（gOPN 语义：「全部自有键」）。
 * ECMA-262 §22.2.6：每个 RegExp 实例有一个**自有** `lastIndex` 数据属性
 * （非可枚举）⇒ `Object.getOwnPropertyNames(/x/)` 原生是 ["lastIndex"]。
 * 此前 gOPN 复用了「零**可枚举**自有键」表（BUILTIN_BRAND_NO_ENUM_KEYS，
 * 服务 Object.keys/values/entries/for..in）⇒ RegExp 被折成 exact 空元组
 * （自信的确切错值）。source/flags/global 等在原生是**原型访问器**（非
 * 自有键）⇒ 不入此集。其余 brand 暂无自有键 ⇒ undefined（调用方沿既有
 * 零可枚举键口径）。
 */
export function builtinBrandOwnKeyNames(a0: Abs | undefined): string[] | undefined {
  if (!a0 || a0.shape.k !== "brand") return undefined;
  const name = (a0.shape as { name?: string }).name ?? "";
  if (name === "RegExp") return ["lastIndex"];
  // 族 58 · Bug 321/3：原型 brand（`X.prototype`）的**自有键**（gOPN 语义）
  // ——引擎已建模成员的原型（Error 家族 / 用户类）可给精确清单；其余原型
  // 仍开放（undefined ⇒ 调用方沿既有保守域 string[]）。
  // A10 判定单一事实源：protoOwnKeysOf 优先读随值携带的
  // `facets.protoOwnKeys`，缺省才回落按名表（既有保守域逐字不变）。
  return protoOwnKeysOf(a0)?.strings;
}

/**
 * Bug 125：TypedArray brand 的枚举键视图。整数索引异质属性是自有可枚举
 * 键 "0".."length-1"（原生 Object.keys/gOPN/for-in 同序）；length 是
 * %TypedArray%.prototype 上的访问器，非自有键（gOPN 不含）。
 * 长度读内层 length 槽（makeTypedArrayAbs 数字形态折入；字面量源形态
 * Bug 125 补入，均标 enumerable:false）：
 * - { k: "exact", count }：长度字面量可知 → 键集精确可投影；
 * - { k: "open" }：TA 但长度抽象/未建模（arr/open obj 源、buffer/from/of
 *   形态）→ 键集开放——调用方折保守域（partial string[] / may-throw），
 *   不得再折空（wrong-exact 根源）；
 * - undefined：非 TypedArray brand。
 * 消费方：Object.keys/values/entries/gOPN（methods.ts）、for-in
 *（$forInKeys）、freeze/seal 非空定抛（methods.ts Bug 129）——同口径。
 */
export type TaEnumKeyView = { k: "exact"; count: number } | { k: "open" };

export function typedArrayEnumKeyView(a0: Abs | undefined): TaEnumKeyView | undefined {
  if (!a0 || a0.shape.k !== "brand") return undefined;
  if (TYPED_ARRAY_ELEMENT[(a0.shape as { name?: string }).name ?? ""] === undefined) {
    return undefined;
  }
  const inner = (a0.shape as { shape?: Abs }).shape;
  if (!inner || inner.shape.k !== "obj") return { k: "open" };
  const lenA = (inner.shape as unknown as { slots: Record<string, { value: Abs }> }).slots[
    "length"
  ]?.value;
  if (!lenA) return { k: "open" };
  const v = litValue(lenA);
  return v.ok && typeof v.value === "number" ? { k: "exact", count: v.value } : { k: "open" };
}

/**
 * Bug 5/26：Object.groupBy / Map.groupBy（ES2024 array-grouping）共用的
 * 校验 + 分组折叠。node v26 实测校验序：items nullish（V8 的
 * RequireObjectCoercible 先于 IsCallable——groupBy(null,null) 报 nullish、
 * groupBy(1,null) 报 not-a-function）→ 回调 IsCallable（回调必填，undefined
 * 不豁免）→ items 可迭代性（非字符串 prim 定抛 not iterable——number/bool/
 * bigint/symbol 均无 @@iterator；字符串按 code point 可迭代）。
 * - mode "property"（Object.groupBy）：键经 ToPropertyKey 折字符串槽键
 *   （string/number/boolean/bigint/null/undefined 字面量 → String(v)；
 *   symbol 键引擎字符串槽不装 → 键集开放）；
 * - mode "map"（Map.groupBy）：原始键 SameValueZero 字面量合并（1 与 "1"
 *   异键——type 前缀区分；-0/+0、NaN 同串合并；symbol 键不装 → 开放）。
 * 不可判（any/unknown/sum items、obj/fn/未知 brand items、不可执行回调、
 * 非字面量键）→ status "unknown" / open（调用方折保守值），may-throw 在
 * 此记录；unkeyed = 键不可判组的元素域（Map shadow 值用）。
 */
export type GroupByFold =
  | { status: "unknown" }
  | {
      status: "ok";
      groups: Array<{ key: Abs; slotKey: string; values: Abs[] }>;
      open: boolean;
      unkeyed: Abs[];
    };

function groupByElements(items: Abs): { els: Abs[]; open: boolean } | undefined {
  const k = items.shape.k;
  if (k === "tuple") {
    const holes = (items.shape as { holes?: number[] }).holes ?? [];
    // hole 位按迭代器 Get 语义产出 undefined（实槽）
    const els = items.shape.elements.map((e, i) => (holes.includes(i) ? undefAbs() : e));
    // rest 元组：尾段单代表元，键集不完备
    if (items.shape.rest !== undefined) return { els: [...els, markDomainShared(items.shape.rest)], open: true };
    return { els, open: false };
  }
  if (k === "arr") {
    // 抽象数组：索引未知 → 单代表元素，键集不完备
    return { els: [items.shape.element], open: true };
  }
  if (k === "prim") {
    // type === "string"（调用方已排除其余 prim）
    const svR = litValue(items);
    if (svR.ok && typeof svR.value === "string") {
      return { els: [...svR.value].map((c) => strLit(c)), open: false }; // code point
    }
    return { els: [str()], open: true };
  }
  if (k === "brand") {
    const name = (items.shape as { name?: string }).name;
    if (name === "Map") return { els: mapEntriesAbs(items), open: false };
    if (name === "Set") return { els: setElementsAbs(items), open: false };
    return undefined; // RegExp/Promise/…：可能自定义 @@iterator → 不可判
  }
  // obj/fn/eff/any/unknown/sum：迭代性不可判
  return undefined;
}

export function foldGroupBy(
  items: Abs | undefined,
  cb: Abs | undefined,
  tag: string,
  mode: "property" | "map",
): GroupByFold {
  // ① items RequireObjectCoercible：缺省/nullish 字面量 → 定抛
  if (!items || isNullishLitAbs(items)) throw new NudoThrow(errorTypeAbs("TypeError"));
  // ② 回调 IsCallable：字面量非函数/prim/tuple/arr/闭 obj → 定抛；
  //   any/unknown/开 obj/sum → may（validateCallableArg 记录）
  validateCallableArg(cb, `${tag} callback may not be callable`);
  // ③ items 可迭代性：any/unknown/含 nullish 臂 sum → may ToObject
  const k = items.shape.k;
  if (
    k === "any" ||
    k === "unknown" ||
    (k === "sum" && (items.shape as { members: Abs[] }).members.some(isNullishLitAbs))
  ) {
    recordMayThrow({ kind: "TypeError", cause: `${tag} items may be null or undefined` });
  }
  if (k === "prim" && (items.shape as { type?: string }).type !== "string") {
    // number/boolean/bigint/symbol（字面量与抽象 prim 同）不可迭代
    throw new NudoThrow(errorTypeAbs("TypeError"));
  }
  const els = groupByElements(items);
  if (!els) {
    recordMayThrow({ kind: "TypeError", cause: `${tag} items may not be iterable` });
    return { status: "unknown" };
  }
  // ④ 逐元素执行回调求键（(value, k) 双参——node v26 实测回调收 2 实参）；
  //   回调不可执行 / 键非可装字面量 → 键集开放（unkeyed 收元素域）
  const groups: Array<{ key: Abs; slotKey: string; values: Abs[] }> = [];
  const indexOf = new Map<string, number>();
  const unkeyed: Abs[] = [];
  let open = els.open;
  for (let i = 0; i < els.els.length; i++) {
    const el = els.els[i]!;
    const keyAbs = applyCallbackValue(cb!, [el, numLit(i)], emptyEnv(), pTrue, defaultLeakBudget);
    const t = keyAbs?.term;
    let slotKey: string | undefined;
    if (t?.op === "lit" && typeof t.value !== "symbol") {
      slotKey =
        mode === "property"
          ? String(t.value) // ToPropertyKey：null/undefined/number/bool/bigint → 字符串
          : `${typeof t.value}:${String(t.value)}`; // Map SameValueZero 字面量合并
    }
    if (slotKey === undefined) {
      open = true;
      unkeyed.push(el);
      continue;
    }
    const idx = indexOf.get(slotKey);
    if (idx === undefined) {
      indexOf.set(slotKey, groups.length);
      groups.push({ key: keyAbs, slotKey, values: [el] });
    } else {
      groups[idx]!.values.push(el);
    }
  }
  return { status: "ok", groups, open, unkeyed };
}

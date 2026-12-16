/**
 * Object 静态面键视图族：keys / values / entries / hasOwn /
 * getOwnPropertyNames / getOwnPropertySymbols。
 *
 * Invariants:
 * - Bug 326：键家族对**自有键集不完备**的对象折 partial（不得折 exact 空
 *   元组）；索引签名（objIndexValue）同样使键集无界 ⇒ partial，值域并入
 *   签名值域。
 * - Bug 57：values/entries 是 [[Get]] 语义——访问器 getter 求值；keys /
 *   gOPN 是纯键视图（不求值 getter）。
 * - gOPN 返回**全部自有字符串键**（含不可枚举 / 数组 length；symbol 剔除）；
 *   gOPS 返回自有 symbol 键（Bug 240/1075）。
 * - Proxy 接收者优先走 ownKeys 陷阱（Bug 210），无陷阱转发靶面。
 */

import type { Abs } from "../../abs.ts";
import { abs, boolLit, litValue, strLit, unknown } from "../../abs.ts";
import { getSlot, type ObjShape } from "../../objects.ts";
import { NudoThrow } from "../../diagnostics/nudo-throw.ts";
import { errorTypeAbs } from "../../diagnostics/may-throw.ts";
import { getRuntimeBridge } from "../../state/runtime-bridge.ts";
import { boolPrim, str } from "../shared.ts";
import { isEnumerableView } from "../invariants.ts";
import { classInstanceInnerOf } from "../../state/class-registry.ts";
import { isErrorCtorName } from "../../diagnostics/error-names.ts";
import {
  proxyGetOwnPropDescTrap,
  proxyOwnKeysTrapKeys,
  proxyTargetEnumerableStringKeys,
  proxyTargetOwnStringKeys,
  readProperty as readPropertyValue,
} from "./descriptor.ts";
// 族 58 · Bug 321：原型 brand 的自有键集判定（单一事实源，见 members.ts）。
import { protoOwnKeysOf } from "../../state/brand-tables.ts";
import {
  boxedStringEnumEntries,
  builtinBrandNoEnumKeys,
  builtinBrandOwnKeyNames,
  builtinBrandUserEnumEntries,
  builtinBrandUserOwnKeys,
} from "./enum-entries.ts";
import {
  classInstanceEnumEntries,
  classInstanceEnumKeys,
  enumKeys,
  enumOpenValueDomain,
  keySetIncomplete,
  noteRecvMayNullish,
  objIndexValue,
  ownSymbolKeysAbs,
  stringIndexTupleAbs,
  taEnumInfo,
  taOwnKeysTuple,
  throwIfNullishRecv,
} from "./eval-helpers.ts";

export function evalKeys(args: Abs[]): Abs | undefined {
  const a0 = args[0];
  // Bug 61：缺省 ≡ undefined → ToObject 定抛；nullish 字面量同（原仅字面量臂）
  throwIfNullishRecv(a0);
  /**
   * Bug 210：Proxy ownKeys 陷阱优先（[[OwnPropertyKeys]]）——原生
   * Object.keys(proxy) 走 handler 的 "ownKeys" 陷阱，再按**可枚举**性
   * 过滤（[[GetOwnProperty]] 面：靶上无该键 / 该键不可枚举 → 不进结果）。
   * 无陷阱 → 规范 step 6 转发**靶**的自有键面。
   */
  {
    const outcome = proxyOwnKeysTrapKeys(a0);
    if (outcome.k === "keys") {
      // Bug 200：可枚举性按 [[GetOwnProperty]] 逐键判定（handler 的
      // "getOwnPropertyDescriptor" 陷阱 → 缺陷阱才回退靶），**不得**用
      // 靶的可枚举键集做交集——靶可扩展时 ownKeys 陷阱返回靶外键是
      // 合法的（enforceProxyOwnKeysInvariant 只在靶不可扩展时禁 extra），
      // 交集会静默丢掉这些键，也看不到陷阱描述符的 enumerable:false。
      const targetEnumerable = proxyTargetEnumerableStringKeys(outcome.target);
      const names: string[] = [];
      let uncertain = false;
      for (const k of outcome.keys) {
        const kv: unknown = k.term?.op === "lit" ? k.term.value : undefined;
        // symbol 键不进 Object.keys（原生）；抽象键 → 键集不完备
        if (typeof kv === "symbol") continue;
        if (typeof kv !== "string") {
          uncertain = true;
          continue;
        }
        const d = proxyGetOwnPropDescTrap(a0, strLit(kv));
        if (d.k === "opaque") {
          uncertain = true;
          continue;
        }
        if (d.k === "absent") {
          // 无 gOPD 陷阱 ⇒ [[GetOwnProperty]] 转发靶：靶上没有该键
          // （或不可枚举）⇒ 该键不出现
          if (targetEnumerable === undefined) {
            uncertain = true;
            continue;
          }
          if (targetEnumerable.includes(kv)) names.push(kv);
          continue;
        }
        const ds = d.desc.shape;
        const en = ds.k === "obj" ? getSlot((ds as ObjShape).slots, "enumerable") : undefined;
        const enV = en ? litValue(en.value) : { ok: false as const };
        // 不可判 ⇒ 该键是否入列未知 → 整个键集不完备
        if (!enV.ok) {
          uncertain = true;
          continue;
        }
        if (enV.value === true) names.push(kv);
      }
      if (uncertain) {
        return abs({ k: "arr", element: str("path") }, undefined, undefined, "partial");
      }
      return abs({ k: "tuple", elements: names.map((n) => strLit(n)) }, undefined, undefined, "exact");
    }
    if (outcome.k === "opaque") {
      return abs({ k: "arr", element: str("path") }, undefined, undefined, "partial");
    }
    // absent（无 ownKeys 陷阱）→ 靶的可枚举自有键（原生转发 target 面）
    if (outcome.target) {
      const enumKeys = proxyTargetEnumerableStringKeys(outcome.target);
      if (enumKeys === undefined) {
        return abs({ k: "arr", element: str("path") }, undefined, undefined, "partial");
      }
      return abs(
        { k: "tuple", elements: enumKeys.map((n) => strLit(n)) },
        undefined,
        undefined,
        "exact",
      );
    }
  }
  if (a0?.shape.k === "obj") {
    // Bug 326：**自有键集不完备**的开放对象（典型产物：Object.groupBy 的
    // 分组对象——组键由回调运行时 ToPropertyKey 决定，静态不可知）折
    // partial；此前折 exact 空元组 = 自信的确切错值（native
    // keys(groupBy(...)) = ["[object Object]"] vs 引擎 []）⇒ dts/zod/
    // guard 三个产物面据此判「只接受空数组」。判据见 keySetIncomplete。
    if (keySetIncomplete(a0)) {
      return abs({ k: "arr", element: str("path") }, undefined, undefined, "partial");
    }
    const os = a0.shape as { slots: Record<string, unknown> };
    const keys = enumKeys(os.slots, a0).map((k) => strLit(k));
    return abs({ k: "tuple", elements: keys }, undefined, undefined, "exact");
  }
  if (a0?.shape.k === "tuple") {
    // rest 元组：尾段下标未知 ⇒ 字符串域（"0".. 前缀 + 任意数字串）
    if ((a0.shape as { rest?: Abs }).rest !== undefined) {
      return abs({ k: "arr", element: str("path") }, undefined, undefined, "partial");
    }
    // 数组：索引键（hole 槽无键；defineProperty 记下的 enumerable:false
    // 下标同样剔除——Bug 86）
    const holes = (a0.shape as { holes?: number[] }).holes ?? [];
    const keys = a0.shape.elements
      .map((_, i) => i)
      .filter((i) => !holes.includes(i) && isEnumerableView(a0, String(i)))
      .map((i) => strLit(String(i)));
    return abs({ k: "tuple", elements: keys }, undefined, undefined, "exact");
  }
  if (a0?.term?.op === "lit" && typeof a0.term.value === "string") {
    // 字符串装箱：code unit 索引键
    const s = a0.term.value;
    return abs(
      { k: "tuple", elements: Array.from({ length: s.length }, (_, i) => strLit(String(i))) },
      undefined,
      undefined,
      "exact",
    );
  }
  if (a0?.term?.op === "lit" && typeof a0.term.value === "number") {
    return abs({ k: "tuple", elements: [] }, undefined, undefined, "exact");
  }
  // Bug 43：非字符串 prim（boolean/bigint/symbol 字面量 + 抽象 prim）装
  // 箱零可枚举自有属性 → []（gOPN Bug 35 同款臂；keys 对抽象 string
  // 保持 string[]——长度未知，generic 同域）
  if (a0?.shape.k === "prim" && (a0.shape as { type?: string }).type !== "string") {
    return abs({ k: "tuple", elements: [] }, undefined, undefined, "exact");
  }
  // Bug 43：内建 brand 接收者分类——boxed String → 下标键（length 不可
  // 枚举）；其余内建 brand 零可枚举自有键；用户/未知 brand 保持 generic
  {
    // Bug 125：TA brand——下标键 "0".."n-1"（整数索引异质属性，自有
    // 可枚举；length 是原型访问器非自有键）；见 taOwnKeysTuple
    const taKeys = taOwnKeysTuple(a0);
    if (taKeys) return taKeys;
    const brandKeys = boxedStringEnumEntries(a0);
    if (brandKeys) {
      return abs({ k: "tuple", elements: brandKeys.map(([k]) => strLit(k)) }, undefined, undefined, "exact");
    }
    // Bug 277：内建 brand 实例上**用户新增的自有可枚举键**（e.code /
    // m.foo / d.bar）——内层槽表投影；此前 builtinBrandNoEnumKeys 直接
    // 短路面族表 ⇒ 折 exact 空（自信的确切错值，且与 gOPN/gOPD 面互斥）
    const brandUserKeys = builtinBrandUserEnumEntries(a0);
    if (brandUserKeys && brandUserKeys.length > 0) {
      return abs(
        { k: "tuple", elements: brandUserKeys.map(([k]) => strLit(k)) },
        undefined,
        undefined,
        "exact",
      );
    }
    if (builtinBrandNoEnumKeys(a0)) {
      // Bug 308 口径分离：此处是「**可枚举**自有键」视图（Object.keys
      // 语义）——RegExp 的 `lastIndex` 是自有但**非可枚举** ⇒ 不入
      // （原生 Object.keys(/x/) = []）；gOPN（「全部自有键」）另走
      // builtinBrandOwnKeyNames。
      return abs({ k: "tuple", elements: [] }, undefined, undefined, "exact");
    }
    // Bug 84：用户类实例——内层闭 obj 公有可枚举自有键（私有槽 internal 剔除；
    // 此前整 brand 保守 partial string[]）
    // Bug 115：Object.keys 是纯键视图——只取键集，**不求值 getter**
    const ciKeys = classInstanceEnumKeys(a0);
    if (ciKeys) {
      return abs({ k: "tuple", elements: ciKeys.map((k) => strLit(k)) }, undefined, undefined, "exact");
    }
  }
  // Bug 61：抽象接收者（any/unknown/含 nullish 臂 union）may ToObject 抛——
  // 仅补 throws 效果，partial 值域不变
  noteRecvMayNullish(a0, "Object.keys receiver ToObject");
  return abs({ k: "arr", element: str("path") }, undefined, undefined, "partial");
}

export function evalValues(args: Abs[]): Abs | undefined {
  const a0 = args[0];
  throwIfNullishRecv(a0);
  if (a0?.shape.k === "obj") {
    const os = a0.shape as { slots: Record<string, { value: Abs }> };
    const slots = os.slots;
    // Bug 57：[[Get]] 语义——访问器 getter 求值（直接读占位槽会折
    // undefined/unknown）
    const vals = enumKeys(slots, a0).map((k) => readPropertyValue(a0, k));
    // 索引签名 ⇒ 键集无界（判据见 objIndexValue）：不得折 exact / 字面量
    // 元组；值域 = 已知槽值域 ∪ 签名值域（`Record<string, number>` ⇒
    // number[]，此前折 exact []）。
    const idxVal = objIndexValue(a0);
    if (idxVal !== undefined) {
      return abs(
        { k: "arr", element: enumOpenValueDomain(vals, idxVal) },
        undefined,
        undefined,
        "partial",
      );
    }
    // Bug 326：自有键集不完备 ⇒ 诚实 partial（此前 exact 空元组 =
    // 自信的确切错值，native values = [[1,2]]）。
    // BUG-365：但已声明槽的值域仍要投影——参数注解的封闭对象
    // （`o: { a: number; b: string }`）在入口 Abs 上带键集开放标记，
    // 元素域应取已知槽值域 join（tsc 的 `(string | number)[]`），
    // 不得整条退 unknown（那会让 dts 发 `unknown[]`、guard 恒真）。
    // 无已知槽时才真正无信息（unknown）。
    if (keySetIncomplete(a0)) {
      return abs(
        { k: "arr", element: enumOpenValueDomain(vals, undefined) },
        undefined,
        undefined,
        "partial",
      );
    }
    return abs({ k: "tuple", elements: vals }, undefined, undefined, "exact");
  }
  if (a0?.shape.k === "tuple") {
    const holes = (a0.shape as { holes?: number[] }).holes ?? [];
    // rest 元组：尾段长度未知 ⇒ arr（元素域 = 前缀 ∪ 尾域）
    if ((a0.shape as { rest?: Abs }).rest !== undefined) {
      return abs(
        { k: "arr", element: getRuntimeBridge().tupleWidenElement(a0.shape) },
        undefined,
        undefined,
        a0.conf,
      );
    }
    // Bug 86：enumerable:false 下标键剔除（与 keys 同口径）
    return abs(
      {
        k: "tuple",
        elements: a0.shape.elements.filter(
          (_, i) => !holes.includes(i) && isEnumerableView(a0, String(i)),
        ),
      },
      undefined,
      undefined,
      a0.conf,
    );
  }
  if (a0?.term?.op === "lit" && typeof a0.term.value === "string") {
    // code unit（与 Object.keys 同口径），不是 Array.from 的 code point
    const s = a0.term.value;
    return stringIndexTupleAbs(s, (i) => strLit(s[i]!));
  }
  if (a0?.term?.op === "lit" && typeof a0.term.value === "number") {
    return abs({ k: "tuple", elements: [] }, undefined, undefined, "exact");
  }
  // Bug 43：非字符串 prim（boolean/bigint/symbol 字面量 + 抽象 prim）装
  // 箱零可枚举自有属性 → []；抽象 string prim → string[]（字符序列）
  if (a0?.shape.k === "prim") {
    if ((a0.shape as { type?: string }).type !== "string") {
      return abs({ k: "tuple", elements: [] }, undefined, undefined, "exact");
    }
    return abs({ k: "arr", element: str("path") }, undefined, undefined, "partial");
  }
  // Bug 43：内建 brand 接收者分类——boxed String → 下标槽字符；其余
  // 内建 brand 零可枚举自有键；用户/未知 brand 保持 generic
  {
    // Bug 125：TA brand——值走元素域（枚举键全在界内，无越界 undefined
    // 臂）；长度开放 → partial <元素域>[]（keys 同口径不再折空）
    const ta = taEnumInfo(a0);
    if (ta) {
      return ta.view.k === "exact"
        ? abs(
            { k: "tuple", elements: Array.from({ length: ta.view.count }, () => ta.elem) },
            undefined,
            undefined,
            "exact",
          )
        : abs({ k: "arr", element: ta.elem }, undefined, undefined, "partial");
    }
    const brandVals = boxedStringEnumEntries(a0);
    if (brandVals) {
      return abs({ k: "tuple", elements: brandVals.map(([, v]) => v) }, undefined, undefined, "exact");
    }
    // Bug 277：内建 brand 实例上**用户新增的自有可枚举值**（内层槽表投影）
    const brandUserVals = builtinBrandUserEnumEntries(a0);
    if (brandUserVals && brandUserVals.length > 0) {
      return abs(
        { k: "tuple", elements: brandUserVals.map(([, v]) => v) },
        undefined,
        undefined,
        "exact",
      );
    }
    if (builtinBrandNoEnumKeys(a0)) {
      // Bug 308 口径分离：此处是「**可枚举**自有值」视图——RegExp 的
      // `lastIndex` 非可枚举 ⇒ 不入（原生 Object.values(/x/) = []）。
      return abs({ k: "tuple", elements: [] }, undefined, undefined, "exact");
    }
    // Bug 84：用户类实例——公有可枚举自有值（私有槽 internal 剔除）
    const ciVals = classInstanceEnumEntries(a0);
    if (ciVals) {
      return abs({ k: "tuple", elements: ciVals.map(([, v]) => v) }, undefined, undefined, "exact");
    }
  }
  // Bug 61：同 keys——抽象接收者 may ToObject 抛
  noteRecvMayNullish(a0, "Object.values receiver ToObject");
  return abs({ k: "arr", element: unknown }, undefined, undefined, "partial");
}

export function evalEntries(args: Abs[]): Abs | undefined {
  const a0 = args[0];
  throwIfNullishRecv(a0);
  if (a0?.shape.k === "obj") {
    const os = a0.shape as { slots: Record<string, { value: Abs }> };
    const slots = os.slots;
    // Bug 57：[[Get]] 语义——访问器 getter 求值（每条目恰一次）
    const keys = enumKeys(slots, a0);
    const vals = keys.map((k) => readPropertyValue(a0, k));
    // 索引签名 ⇒ 键集无界（判据见 objIndexValue）：不得折 exact / 字面量
    // 元组；值域 = 已知槽值域 ∪ 签名值域。
    // Bug 326：自有键集不完备 ⇒ 诚实 partial（此前 exact 空元组 =
    // 自信的确切错值，native entries = [["[object Object]",[1,2]]]）。
    // BUG-365：同 values——已声明槽的条目域仍要投影（`[string,
    // string | number][]`），不得把值域整条退 unknown。无已知槽时
    // 保留 unknown 的诚实面。
    const idxVal = objIndexValue(a0);
    if (idxVal !== undefined || keySetIncomplete(a0)) {
      // 元素域 = 单个 [string, 槽值域 ∪ 签名值域] 元组——不得发成各槽
      // 元组的联合：dts 的同构元组拓宽会把 `["a", number] | ["b",
      // string]` 里的齐次臂折成 `string[]`（产物
      // `([string, number] | string[])[]`）。
      // 键域恒 string（自有可枚举字符串键）；无已知槽且无签名值时保留
      // unknown 的诚实面。
      const element = abs(
        {
          k: "tuple",
          elements: [str("path"), enumOpenValueDomain(vals, idxVal)],
        },
        undefined,
        undefined,
        "partial",
      );
      return abs({ k: "arr", element }, undefined, undefined, "partial");
    }
    const entries = keys.map((k, i) =>
      abs(
        { k: "tuple", elements: [strLit(k), vals[i]!] },
        undefined,
        undefined,
        "exact",
      ),
    );
    return abs({ k: "tuple", elements: entries }, undefined, undefined, "exact");
  }
  if (a0?.shape.k === "tuple") {
    const holes = (a0.shape as { holes?: number[] }).holes ?? [];
    // rest 元组：尾段长度未知 ⇒ arr（元素 = [string, 前缀 ∪ 尾域]）
    if ((a0.shape as { rest?: Abs }).rest !== undefined) {
      const element = abs(
        { k: "tuple", elements: [str("path"), getRuntimeBridge().tupleWidenElement(a0.shape)] },
        undefined,
        undefined,
        "partial",
      );
      return abs({ k: "arr", element }, undefined, undefined, "partial");
    }
    // Bug 86：enumerable:false 下标键剔除（与 keys 同口径）
    const entries = a0.shape.elements
      .map((el, i) => ({ el, i }))
      .filter(({ i }) => !holes.includes(i) && isEnumerableView(a0, String(i)))
      .map(({ el, i }) =>
        abs({ k: "tuple", elements: [strLit(String(i)), el] }, undefined, undefined, "exact"),
      );
    return abs({ k: "tuple", elements: entries }, undefined, undefined, "exact");
  }
  if (a0?.term?.op === "lit" && typeof a0.term.value === "string") {
    // code unit 下标（与 Object.keys 同口径），不是 code point 序号
    const s = a0.term.value;
    return stringIndexTupleAbs(s, (i) =>
      abs({ k: "tuple", elements: [strLit(String(i)), strLit(s[i]!)] }, undefined, undefined, "exact"));
  }
  if (a0?.term?.op === "lit" && typeof a0.term.value === "number") {
    return abs({ k: "tuple", elements: [] }, undefined, undefined, "exact");
  }
  // Bug 43：非字符串 prim → []；抽象 string prim → [string, string][]
  if (a0?.shape.k === "prim") {
    if ((a0.shape as { type?: string }).type !== "string") {
      return abs({ k: "tuple", elements: [] }, undefined, undefined, "exact");
    }
    return abs(
      {
        k: "arr",
        element: abs(
          { k: "tuple", elements: [str("path"), str("path")] },
          undefined,
          undefined,
          "path",
        ),
      },
      undefined,
      undefined,
      "partial",
    );
  }
  // Bug 43：内建 brand 分类（同 keys/values）
  {
    // Bug 125：TA brand——["i", 元素域] 键值对（键集与 keys 同口径）；
    // 此前整族折 []，entries[0] 下标读被证 always-throw（false-throw）
    const ta = taEnumInfo(a0);
    if (ta) {
      const entry = (i: number): Abs =>
        abs({ k: "tuple", elements: [strLit(String(i)), ta.elem] }, undefined, undefined, "exact");
      return ta.view.k === "exact"
        ? abs(
            { k: "tuple", elements: Array.from({ length: ta.view.count }, (_, i) => entry(i)) },
            undefined,
            undefined,
            "exact",
          )
        : abs({ k: "arr", element: entry(0) }, undefined, undefined, "partial");
    }
    const brandEntries = boxedStringEnumEntries(a0);
    if (brandEntries) {
      return abs(
        {
          k: "tuple",
          elements: brandEntries.map(([k, v]) =>
            abs({ k: "tuple", elements: [strLit(k), v] }, undefined, undefined, "exact"),
          ),
        },
        undefined,
        undefined,
        "exact",
      );
    }
    // Bug 277：内建 brand 实例上**用户新增的自有可枚举键值对**
    const brandUserEntries = builtinBrandUserEnumEntries(a0);
    if (brandUserEntries && brandUserEntries.length > 0) {
      return abs(
        {
          k: "tuple",
          elements: brandUserEntries.map(([k, v]) =>
            abs({ k: "tuple", elements: [strLit(k), v] }, undefined, undefined, "exact"),
          ),
        },
        undefined,
        undefined,
        "exact",
      );
    }
    if (builtinBrandNoEnumKeys(a0)) {
      // Bug 308 口径分离：此处是「**可枚举**自有键值对」视图——RegExp 的
      // `lastIndex` 非可枚举 ⇒ 不入（原生 Object.entries(/x/) = []）。
      return abs({ k: "tuple", elements: [] }, undefined, undefined, "exact");
    }
    // Bug 84：用户类实例——公有可枚举自有键值对（私有槽 internal 剔除）
    const ciEntries = classInstanceEnumEntries(a0);
    if (ciEntries) {
      return abs(
        {
          k: "tuple",
          elements: ciEntries.map(([k, v]) =>
            abs({ k: "tuple", elements: [strLit(k), v] }, undefined, undefined, "exact"),
          ),
        },
        undefined,
        undefined,
        "exact",
      );
    }
  }
  // Bug 61：同 keys——抽象接收者 may ToObject 抛
  noteRecvMayNullish(a0, "Object.entries receiver ToObject");
  return abs({ k: "arr", element: unknown }, undefined, undefined, "partial");
}

export function evalHasOwn(args: Abs[]): Abs | undefined {
  const a0 = args[0];
  if (!a0) return boolPrim();
  if (a0.term?.op === "lit" && (a0.term.value === null || a0.term.value === undefined)) {
    throw new NudoThrow(errorTypeAbs("TypeError"));
  }
  // Bug 4：抽象接收者（any/unknown/含 nullish 臂 union）may
  // RequireObjectCoercible 抛——接收者效应与键形态无关，同 keys 口径
  noteRecvMayNullish(a0, "Object.hasOwn receiver RequireObjectCoercible");
  const keyR = args[1] ? litValue(args[1]) : undefined;
  const key = keyR?.ok ? keyR.value : undefined;
  if (typeof key !== "string") return boolPrim();
  if (a0.shape.k === "obj") {
    const shape = a0.shape as { slots: Record<string, unknown>; open?: boolean };
    // Bug 84：internal 私有槽非自有属性（内部槽，GetOwnProperty 不可见）；
    // Bug 66：inherited 槽（errorBrandAbs 的 name——原型链解析）同折 false
    const own = shape.slots[key] as
      | { internal?: boolean; inherited?: boolean; optional?: boolean }
      | undefined;
    if (own?.internal === true || own?.inherited === true) {
      return boolLit(false);
    }
    // BUG-405：可选槽运行期可能缺席 ⇒ 不能折精确 true（与下方类实例
    // 分支的 `slot.optional → boolPrim()` 同口径）。
    if (own?.optional === true) return boolPrim();
    if (Object.prototype.hasOwnProperty.call(shape.slots, key)) return boolLit(true);
    // 闭 exact 对象确定无槽 → false；open/非 exact conf → 保守
    if (!shape.open && a0.conf === "exact") return boolLit(false);
    return boolPrim();
  }
  // Bug 84：用户类实例——internal 私有槽 → false；公有槽自有 → true；
  // 闭 inner 缺席键 → false（与 obj 臂同口径）
  {
    const inner = classInstanceInnerOf(a0);
    if (inner) {
      const slots = (inner.shape as ObjShape).slots;
      const slot = getSlot(slots, key);
      if (slot?.internal || slot?.inherited) return boolLit(false);
      if (slot && !slot.optional) return boolLit(true);
      if (slot?.optional) return boolPrim();
      return boolLit(false);
    }
  }
  // 族 58 · Bug 321：原型 brand（`X.prototype`）的**自有**成员判定——
  // 引擎已建模成员的原型的自有键集可精确列举（Error 家族：name/message
  // 是原型对象的自有数据属性；用户类：constructor + 自有方法/访问器）⇒
  // 折确定 boolean（原生 Object.hasOwn(Error.prototype,"name") === true，
  // 此前折保守 partial boolean）。未建模原型的键集仍开放 ⇒ 沿既有保守
  // boolean。判定单一事实源：exec/runtime/members.ts 的
  // protoBrandOwnStringKeys。
  if (a0.shape.k === "brand") {
    // A10：优先读随值携带的 facets.protoOwnKeys；缺省回落按名表
    // （protoOwnKeysOf 内），既有保守域逐字不变。
    const ownKeys = protoOwnKeysOf(a0)?.strings;
    if (ownKeys) return boolLit(ownKeys.includes(key));
  }
  // R4a：Error 家族 brand——自有槽 presence 精确折（message/stack（/
  // errors/cause）自有 → true；name 是 inherited 原型链槽 → false；
  // 闭内层缺席键 → false——自有键集构造期静态可知；$set 公有覆写
  // inherited 槽已落地转自有不受影响）。其余内建 brand（URL/Map/…
  // 内层槽是建模槽非原生自有属性）保持保守不折。
  if (a0.shape.k === "brand" && isErrorCtorName((a0.shape as { name?: string }).name)) {
    const inner = a0.shape.shape;
    if (inner.shape.k === "obj" && !inner.shape.open) {
      const slot = getSlot(inner.shape.slots, key);
      if (slot?.internal || slot?.inherited) return boolLit(false);
      if (slot && !slot.optional) return boolLit(true);
      if (slot?.optional) return boolPrim();
      return boolLit(false);
    }
  }
  return boolPrim();
}

export function evalGetOwnPropertyNames(args: Abs[]): Abs | undefined {
  const a0 = args[0];
  // Bug 35：ToObject 接收者校验 + 自有**字符串**键投影（含不可枚举键
  // 与数组 length；symbol 键不在返回域——node 实测 gOPN([,1]) →
  // ["1","length"]、gOPN('ab') → ["0","1","length"]、gOPN(1) → []）
  throwIfNullishRecv(a0);
  if (a0.term?.op === "lit" && typeof a0.term.value === "string") {
    // 字符串装箱：code unit 下标 + length
    const s = a0.term.value;
    const names = Array.from({ length: s.length }, (_, i) => String(i));
    names.push("length");
    return abs({ k: "tuple", elements: names.map((n) => strLit(n)) }, undefined, undefined, "exact");
  }
  if (a0.shape.k === "prim" && (a0.shape as { type?: string }).type !== "string") {
    // number/boolean/bigint/symbol 装箱：无自有字符串键（装箱 total 不抛）
    return abs({ k: "tuple", elements: [] }, undefined, undefined, "exact");
  }
  // Bug 43：brand 接收者——boxed String → 下标 + length（不可枚举也含）；
  // Error 家族 → message/stack 等自有槽；其余内建 brand → []
  /**
   * Bug 210：Proxy ownKeys 陷阱优先（[[OwnPropertyKeys]]）——原生
   * Object.getOwnPropertyNames(proxy) 走 handler 的 "ownKeys" 陷阱并只
   * 取其中的**字符串**键；陷阱结果过规范不变量（重复名 / 漏不可扩展靶的
   * 自有键 / 多余键 / 非字符串键 → 定抛 TypeError）。
   * 无陷阱 → 规范 step 6 转发**靶**的自有键面。
   */
  {
    const outcome = proxyOwnKeysTrapKeys(a0!);
    if (outcome.k === "keys") {
      return abs(
        {
          k: "tuple",
          elements: outcome.keys.filter((k) => {
            const v = k.term?.op === "lit" ? k.term.value : undefined;
            return typeof v === "string";
          }),
        },
        undefined,
        undefined,
        "exact",
      );
    }
    if (outcome.k === "opaque") {
      return abs({ k: "arr", element: str("path") }, undefined, undefined, "partial");
    }
    // absent（无 ownKeys 陷阱）→ 靶的自有字符串键（原生转发 target 面）
    if (outcome.target) {
      const ownKeys = proxyTargetOwnStringKeys(outcome.target);
      if (ownKeys === undefined) {
        return abs({ k: "arr", element: str("path") }, undefined, undefined, "partial");
      }
      return abs(
        { k: "tuple", elements: ownKeys.map((n) => strLit(n)) },
        undefined,
        undefined,
        "exact",
      );
    }
  }
  if (a0.shape.k === "brand") {
    // Bug 125：TA brand——与 keys 同键集（整数索引自有键；gOPN 原生
    // 不含 length——它是 %TypedArray%.prototype 访问器非自有键）；见
    // taOwnKeysTuple
    const taKeys = taOwnKeysTuple(a0);
    if (taKeys) return taKeys;
    const brandName = (a0.shape as { name?: string }).name ?? "";
    const inner = (a0.shape as { shape?: Abs }).shape;
    if (brandName === "String" && inner && inner.shape.k === "obj") {
      const os = inner.shape as unknown as { slots: Record<string, unknown>; open?: boolean };
      if (!os.open) {
        const names = Object.keys(os.slots)
          .filter((k) => isEnumerableView(inner, k))
          .sort((a, b) => Number(a) - Number(b))
          // 下标升序在前、length 收尾（与原生 gOPN(new String) 序一致）
          .sort((a, b) => (a === "length" ? 1 : b === "length" ? -1 : 0));
        return abs({ k: "tuple", elements: names.map((n) => strLit(n)) }, undefined, undefined, "exact");
      }
    }
    if (isErrorCtorName(brandName) && inner && inner.shape.k === "obj") {
      const os = inner.shape as unknown as { slots: Record<string, unknown>; open?: boolean };
      if (!os.open) {
        // Bug 66：inherited 槽（name——原生经 X.prototype 原型链解析，
        // 非实例自有）不在 gOPN 面；message/stack（/errors/cause）自有
        // 不可枚举照列
        // 族 62 · 第 3 条：optional 槽（cause 的「键不可判」槽——装
        // unknown 值）不证明键存在 ⇒ 不入自有键清单（原生该情形下
        // gOPN 不可判；不得折出确定的 "cause" 键）。
        return abs(
          {
            k: "tuple",
            elements: Object.keys(os.slots)
              .filter(
                (n) =>
                  (os.slots[n] as { inherited?: boolean; optional?: boolean } | undefined)?.inherited !==
                    true &&
                  (os.slots[n] as { optional?: boolean } | undefined)?.optional !== true,
              )
              .map((n) => strLit(n)),
          },
          undefined,
          undefined,
          "exact",
        );
      }
    }
    // 族 58 · Bug 321/3：原型 brand（`X.prototype`）的 gOPN 面——自有键集
    // 可精确列举时（引擎已建模成员的原型）折精确元组；键集不可判（其余
    // 原型）⇒ 保守 partial string[]（**不**折空——空是自信的确切错值：
    // 原生 gOPN(Array.prototype) 有 41 个键）。
    // Bug 277：内建 brand 实例上**用户新增的自有键**（m.foo / d.bar…）
    // ——gOPN 语义 = **全部**自有键（含不可枚举）⇒ 内层槽表投影；
    // 与 builtinBrandOwnKeyNames 的已知自有键（RegExp 的 lastIndex /
    // 原型 brand 的成员）并集，已知键在前（原生安装序）。
    {
      const userOwn = builtinBrandUserOwnKeys(a0);
      if (userOwn && userOwn.length > 0) {
        const known = builtinBrandOwnKeyNames(a0) ?? [];
        const names = [...known, ...userOwn.filter((n) => !known.includes(n))];
        return abs(
          { k: "tuple", elements: names.map((n) => strLit(n)) },
          undefined,
          undefined,
          "exact",
        );
      }
    }
    {
      const protoOwn = builtinBrandOwnKeyNames(a0);
      if (protoOwn) {
        return abs(
          { k: "tuple", elements: protoOwn.map((n) => strLit(n)) },
          undefined,
          undefined,
          "exact",
        );
      }
      if (brandName.endsWith(".prototype")) {
        return abs({ k: "arr", element: str("path") }, undefined, undefined, "partial");
      }
    }
    if (builtinBrandNoEnumKeys(a0)) {
      // Bug 308：gOPN 语义是「**全部**自有键」——RegExp 实例有自有的
      // `lastIndex`（ECMA-262 §22.2.6，非可枚举）⇒ 原生
      // gOPN(/x/) = ["lastIndex"]；此前与「零**可枚举**键」表共用 →
      // 折 exact 空元组（自信的确切错值）。source/flags/global 是原型
      // 访问器（非自有键）⇒ 不入。
      const brandOwn = builtinBrandOwnKeyNames(a0);
      if (brandOwn) {
        return abs(
          { k: "tuple", elements: brandOwn.map((n) => strLit(n)) },
          undefined,
          undefined,
          "exact",
        );
      }
      return abs({ k: "tuple", elements: [] }, undefined, undefined, "exact");
    }
    // Bug 84：用户类实例——自有字符串键投影（含不可枚举；私有槽
    // Slot.internal 剔除——原生私有字段对 gOPN 不可见；此前整 brand
    // 保守 partial string[]）；Bug 66 inherited 槽（error 家族 name）同剔
    {
      const inner = classInstanceInnerOf(a0);
      if (inner) {
        const os = inner.shape as unknown as {
          slots: Record<string, { internal?: boolean; inherited?: boolean; symbolKey?: boolean }>;
        };
        const names = Object.keys(os.slots).filter(
          (k) =>
            os.slots[k]!.internal !== true &&
            os.slots[k]!.inherited !== true &&
            os.slots[k]!.symbolKey !== true,
        );
        return abs(
          { k: "tuple", elements: names.map((n) => strLit(n)) },
          undefined,
          undefined,
          "exact",
        );
      }
    }
  }
  if (a0.shape.k === "obj") {
    const os = a0.shape as { slots: Record<string, unknown>; open?: boolean; index?: unknown };
    if (!os.open && !os.index) {
      // 含不可枚举（defineProperty enumerable:false）——不过滤；
      // internal 私有槽剔除（Bug 84——内部槽对 gOPN 不可见）；
      // symbol 投影槽（"@@X"）剔除——原生 gOPN 只返回**字符串**键
      // （Bug 213 顺带：宿主对象自有 symbol 键投影后也不进 gOPN 面）
      return abs(
        {
          k: "tuple",
          elements: Object.keys(os.slots)
            .filter(
              (n) =>
                (os.slots[n] as { internal?: boolean })?.internal !== true &&
                (os.slots[n] as { symbolKey?: boolean })?.symbolKey !== true,
            )
            .map((n) => strLit(n)),
        },
        undefined,
        undefined,
        "exact",
      );
    }
  } else if (a0.shape.k === "tuple" && a0.shape.rest !== undefined) {
    // rest 元组：尾段下标未知 ⇒ 字符串域
    return abs({ k: "arr", element: str("path") }, undefined, undefined, "partial");
  } else if (a0.shape.k === "tuple") {
    const holes = (a0.shape as { holes?: number[] }).holes ?? [];
    const names = a0.shape.elements
      .map((_, i) => i)
      .filter((i) => !holes.includes(i))
      .map(String);
    names.push("length");
    return abs({ k: "tuple", elements: names.map((n) => strLit(n)) }, undefined, undefined, "exact");
  }
  // 抽象/开放面：may ToObject + 保守 string[]
  noteRecvMayNullish(a0, "Object.getOwnPropertyNames receiver ToObject");
  return abs({ k: "arr", element: str("path") }, undefined, undefined, "partial");
}

export function evalGetOwnPropertySymbols(args: Abs[]): Abs | undefined {
  const a0 = args[0];
  // Bug 35：nullish 接收者定抛
  throwIfNullishRecv(a0);
  noteRecvMayNullish(a0, "Object.getOwnPropertySymbols receiver ToObject");
  // 族 65 · Bug 240：原生返回**自有 symbol 键数组**——键集可判时折精确
  // 元组（此前恒折保守 symbol[] ⇒ 生成器对象等「确定无自有 symbol 键」
  // 的目标被折成「可能有任意符号」的保守域）。键集不可判（开放 obj /
  // 抽象 brand / arr / any / unknown / sum / Proxy）⇒ 保守 symbol[]。
  const ownSyms = ownSymbolKeysAbs(a0);
  if (ownSyms) return ownSyms;
  return abs(
    { k: "arr", element: abs({ k: "prim", type: "symbol" }, undefined, undefined, "path") },
    undefined,
    undefined,
    "partial",
  );
}

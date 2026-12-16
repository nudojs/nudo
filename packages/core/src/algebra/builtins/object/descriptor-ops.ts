/**
 * Object 静态面描述符族：defineProperty / defineProperties /
 * getOwnPropertyDescriptors / getOwnPropertyDescriptor，以及 fromEntries。
 *
 * Invariants:
 * - Bug 8/39：target IsObject + 描述符校验抽共享 helper；安装机器在
 *   descriptor.ts 的 applyPropertyDescriptor（单一实现）。描述符校验先于
 *   key 保守回退。
 * - Bug 117：键走 ToPropertyKey 投影（number/bigint/bool/null/undefined/
 *   缺省 → 字符串键）；symbol 键经 "@@X" 投影槽 + symbolKey 标记。
 * - Bug 291：gOPDs/gOPD 访问器描述符 = {get, set, enumerable, configurable}
 *   （无 value/writable）；共用一个 accessorPropDescAbs。
 * - Bug 1075：gOPDs 走 [[OwnPropertyKeys]]——含 symbol 键；结果对象保留
 *   symbol 投影槽 + symbolKey 标记。
 * - Bug 300：gOPD 的 Proxy getOwnPropertyDescriptor 陷阱派发 + 陷阱缺席
 *   转发靶（直接调用本模块 gOPD arm，不经 dispatcher）。
 * - Bug 44：fromEntries 迭代性/条目对象校验与投影。
 */

import type { Abs } from "../../abs.ts";
import {
  abs,
  boolLit,
  confJoin,
  litValue,
  numLit,
  strLit,
  unknown,
} from "../../abs.ts";
import {
  canonicalArrayIndex,
  getSlot,
  joinAbs,
  markKeySetOpenAbs,
  propertyKeyOf,
  type ObjShape,
} from "../../objects.ts";
import { mapEntriesAbs } from "../../collections.ts";
import { undefAbs } from "../../hof.ts";
import { NudoThrow } from "../../diagnostics/nudo-throw.ts";
import { errorTypeAbs, recordMayThrow } from "../../diagnostics/may-throw.ts";
import { absFunction } from "../../abs-fn.ts";
import { isSymbolAbs } from "../symbol.ts";
import { numPrim, str, noBody } from "../shared.ts";
import { getRuntimeBridge } from "../../state/runtime-bridge.ts";
import { getPropFlags } from "../invariants.ts";
import { classInstanceInnerOf, getEvalClass } from "../../state/class-registry.ts";
import { classNameOfValue } from "../../class-mark.ts";
import { isErrorCtorName } from "../../diagnostics/error-names.ts";
import { isRegExpBrandAbs } from "../regexp.ts";
import { protoBrandOwnMember } from "../../state/brand-tables.ts";
import {
  applyPropertyDescriptor,
  maybePropDescAbs,
  mkPropDescAbs,
  proxyGetOwnPropDescTrap,
  readProperty,
  validateDefineTarget,
  validateDescriptorObject,
  wellKnownSymbolSlotKey,
} from "./descriptor.ts";
import { proxyPartsOf } from "../../state/match-iter.ts";
import { builtinBrandOwnKeyNames } from "./enum-entries.ts";
import {
  accessorPropDescAbs,
  enumKeys,
  noteRecvMayNullish,
  ownSlotDescriptor,
  taEnumInfo,
  throwIfNullishRecv,
} from "./eval-helpers.ts";

export function evalDefineProperty(args: Abs[]): Abs | undefined {
  const a0 = args[0];
  // Bug 8/39：target IsObject + 描述符校验抽共享 helper（defineProperties
  // 复用）；安装机器在 applyPropertyDescriptor（单一实现）
  validateDefineTarget(a0, "Object.defineProperty");
  // Bug 39：描述符校验先于 key 保守回退——原生 ToPropertyDescriptor 对
  // key 值不敏感，desc 定抛/may 抛都要记
  validateDescriptorObject(args[2], "Object.defineProperty");
  // Bug 124：defineProperty 陷阱优先（Object 口径）——falsy 字面量结果
  // 定抛 TypeError、truthy 返回 target（属性安装责任在陷阱，引擎不装
  // 槽/flags）；opaque 保守返回 target 不装
  if (a0) {
    const trapR = getRuntimeBridge().proxyBooleanTrap(
      a0,
      "defineProperty",
      (t) => [t, args[1] ?? undefAbs(), args[2] ?? undefAbs()],
    );
    if (trapR === "opaque") {
      recordMayThrow({ kind: "TypeError", cause: "Proxy defineProperty trap may return falsy" });
      return a0;
    }
    if (trapR !== undefined) {
      if (trapR.term?.op === "lit" && trapR.term.value === false) {
        throw new NudoThrow(errorTypeAbs("TypeError"));
      }
      return a0;
    }
  }
  // Bug 117：键走 ToPropertyKey 投影（propertyKeyOf：number/bigint/bool/
  // null/undefined/缺省 → 字符串键）。此前 typeof 门（string/number 才
  // 装）把 symbol/bool/null/undefined 键静默丢弃——无槽无 may-throw，
  // 后续成员读折 exact undefined。symbol 键 → 写路径同款 "@@X" 投影 +
  // symbolKey 标记（读路径 $get(o,"@@X") 同键）；Symbol("k") 等无名
  // symbol / 抽象键无可投影槽键——目标 open 化（读不折 exact
  // undefined），不装精确面。
  const kAbs = args[1] ?? undefAbs();
  const kStr = propertyKeyOf(kAbs);
  if (kStr !== undefined) {
    return applyPropertyDescriptor(a0!, kStr, args[2]!);
  }
  if (isSymbolAbs(kAbs)) {
    const sk = wellKnownSymbolSlotKey(kAbs);
    if (sk !== undefined) {
      return applyPropertyDescriptor(a0!, sk, args[2]!, { symbolKey: true });
    }
    if (a0 && a0.shape.k === "obj") {
      return abs({ ...(a0.shape as ObjShape), open: true } as ObjShape, undefined, undefined, a0.conf);
    }
    return a0;
  }
  return a0; // 抽象键：保守 no-op（现状）
}

export function evalDefineProperties(args: Abs[]): Abs | undefined {
  const a0 = args[0];
  // Bug 8：defineProperties(target, props) —— 返回值恒为 target（原生
  // 语义）；逐（可枚举字符串键）描述符复用 defineProperty 机器。
  // props 缺省/nullish/prim → ToObject 定抛；any/unknown/sum → may；
  // tuple/arr/fn/brand 是对象（无字符串键槽 → 无操作）
  validateDefineTarget(a0, "Object.defineProperties");
  const props = args[1];
  // Bug 324：第二实参走 **ToObject** —— null/undefined ⇒ 定抛 TypeError；
  // 其它**原始值** ⇒ 装箱成零自有可枚举属性的包装器 ⇒ **不定义任何
  // 属性、不抛**（node 实测 defineProperties(o, 5/true/1n) OK）；非空
  // 字符串装箱后有下标键（"0"/"1"…）⇒ 每个「描述符」是字符（非对象）
  // ⇒ ToPropertyDescriptor 定抛；空串零键 ⇒ 无操作不抛。
  if (
    !props ||
    (props.term?.op === "lit" && (props.term.value === null || props.term.value === undefined))
  ) {
    throw new NudoThrow(errorTypeAbs("TypeError"));
  }
  if (props.shape.k === "prim") {
    const isStringProps =
      props.term?.op === "lit"
        ? typeof props.term.value === "string"
        : (props.shape as { type?: string }).type === "string";
    if (isStringProps) {
      if (props.term?.op === "lit") {
        if ((props.term.value as string).length > 0) {
          throw new NudoThrow(errorTypeAbs("TypeError"));
        }
      } else {
        // 抽象 string prim：长度未知 ⇒ 可能非空 ⇒ may TypeError
        recordMayThrow({
          kind: "TypeError",
          cause: "Object.defineProperties props must be an object",
        });
      }
    }
    // 其它 prim（number/boolean/bigint/symbol）⇒ 零自有可枚举属性 ⇒
    // 无操作（返回 target 原样，不装任何属性）
    return a0!;
  }
  if (props.shape.k === "any" || props.shape.k === "unknown" || props.shape.k === "sum") {
    recordMayThrow({
      kind: "TypeError",
      cause: "Object.defineProperties props must be an object",
    });
    return a0!;
  }
  let out = a0!;
  if (props.shape.k === "obj") {
    const ps = props.shape as unknown as {
      slots: Record<string, { value: Abs }>;
      open?: boolean;
      index?: unknown;
    };
    // 原生只取自有**可枚举**键（EnumerableTrue 过滤；含 symbol 键——
    // 经 "@@X" 投影槽，Bug 117 标记随安装传递）
    for (const key of ps.open || ps.index ? [] : enumKeys(ps.slots, props, true)) {
      const slot = ps.slots[key]! as { value: Abs; symbolKey?: boolean };
      validateDescriptorObject(slot.value, "Object.defineProperties");
      out = applyPropertyDescriptor(
        out,
        key,
        slot.value,
        slot.symbolKey ? { symbolKey: true } : undefined,
      );
    }
  }
  return out;
}

export function evalGetOwnPropertyDescriptors(args: Abs[]): Abs | undefined {
  const a0 = args[0];
  // Bug 8：nullish 接收者定抛（gOPD 同口径）；closed obj → 逐自有键
  // exact 描述符对象（mkPropDescAbs / flags 与 gOPD 同口径）；
  // tuple → 索引 + length 描述符；字符串装箱 → 字符 + length（不可写）；
  // 其余 prim 装箱 → {}；open/抽象 → 开放 obj（槽值 descriptor|undefined）
  // Bug 1075：自有键面走 [[OwnPropertyKeys]]——**含 symbol 键**（原生
  // gOPDs 的结果对象带真 symbol 键；symbol 投影槽保留 + symbolKey 标记）
  throwIfNullishRecv(a0);
  noteRecvMayNullish(a0, "Object.getOwnPropertyDescriptors receiver ToObject");
  const descSlotsOf = (
    entries: Array<[string, Abs]>,
    flagsOf: (key: string) => { writable: boolean; enumerable: boolean; configurable: boolean },
  ): Abs => {
    const slots: Record<string, { value: Abs }> = {};
    for (const [key, value] of entries) {
      const f = flagsOf(key);
      slots[key] = { value: mkPropDescAbs(value, f.writable, f.enumerable, f.configurable) };
    }
    return abs({ k: "obj", slots }, undefined, undefined, "exact");
  };
  /**
   * Bug 291：gOPDs 的**访问器**描述符——原生
   * `Object.getOwnPropertyDescriptors({get a(){}}).a` 是
   * `{get: ƒ, set: undefined, enumerable, configurable}`（**无**
   * value / writable 键）。与 gOPD 同口径（accessorPropDescAbs 单一实现）。
   */
  const descSlotsOfWithAccessors = (
    target: Abs,
    entries: Array<[string, Abs]>,
    flagsOf: (key: string) => { writable: boolean; enumerable: boolean; configurable: boolean },
    symbolKeyOf?: (key: string) => boolean,
  ): Abs => {
    const slots: Record<string, { value: Abs; symbolKey?: boolean }> = {};
    for (const [key, value] of entries) {
      const accDesc = accessorPropDescAbs(target, key);
      const f = flagsOf(key);
      const desc = accDesc ?? mkPropDescAbs(value, f.writable, f.enumerable, f.configurable);
      slots[key] = symbolKeyOf?.(key) ? { value: desc, symbolKey: true } : { value: desc };
    }
    return abs({ k: "obj", slots }, undefined, undefined, "exact");
  };
  if (a0.shape.k === "obj") {
    const os = a0.shape as {
      slots: Record<string, { value: Abs; symbolKey?: boolean }>;
      open?: boolean;
      index?: unknown;
    };
    if (os.open || os.index) {
      // 槽开放：可能有未知自有键 → 开放 obj（已知键精确，未知键按
      // open 语义折 descriptor|undefined 保守域）
      const slots: Record<string, { value: Abs; symbolKey?: boolean }> = {};
      for (const key of Object.keys(os.slots)) {
        // Bug 84：internal 私有槽非自有属性，不产 descriptor
        if ((os.slots[key] as { internal?: boolean })?.internal === true) continue;
        // Bug 1075：symbol 键**保留**（原生 gOPDs 走 [[OwnPropertyKeys]]
        // ——含 symbol 键；结果对象带该 symbol 键 ⇒ gOPS 看得到、
        // Object.keys / gOPN 看不到——靠 symbolKey 标记分流）
        const isSym = (os.slots[key] as { symbolKey?: boolean })?.symbolKey === true;
        const value = os.slots[key]!.value;
        const flags = getPropFlags(a0)?.get(key);
        // Bug 291：访问器描述符（get/set 键，无 value/writable）
        const accDesc = accessorPropDescAbs(a0, key);
        const desc =
          accDesc ??
          mkPropDescAbs(
            value,
            flags?.writable !== false,
            flags?.enumerable !== false,
            flags?.configurable !== false,
          );
        slots[key] = isSym ? { value: desc, symbolKey: true } : { value: desc };
      }
      return abs({ k: "obj", slots, open: true }, undefined, undefined, "partial");
    }
    // Bug 84：internal 私有槽非自有属性，不产 descriptor
    // Bug 1075：gOPDs 走 [[OwnPropertyKeys]]——**含 symbol 键**（原生
    // `Object.getOwnPropertyDescriptors({[Symbol.toStringTag]:1})` 的结果
    // 对象带该 symbol 键；此前按 symbolKey 过滤掉 ⇒ 结果对象少一个
    // 自有属性、键数少 1——自信的错值）
    const entries = Object.keys(os.slots)
      .filter((key) => (os.slots[key] as { internal?: boolean })?.internal !== true)
      .map((key) => [key, os.slots[key]!.value] as [string, Abs]);
    const flagsMap = getPropFlags(a0);
    return descSlotsOfWithAccessors(
      a0,
      entries,
      (key) => {
        const f = flagsMap?.get(key);
        return {
          writable: f?.writable !== false,
          enumerable: f?.enumerable !== false,
          configurable: f?.configurable !== false,
        };
      },
      (key) => (os.slots[key] as { symbolKey?: boolean })?.symbolKey === true,
    );
  }
  // rest 元组：尾段键未知 ⇒ 键集不可判，落通用开放面
  if (a0.shape.k === "tuple" && a0.shape.rest === undefined) {
    const holes = (a0.shape as { holes?: number[] }).holes ?? [];
    // Bug 221：空洞下标**不是**自有属性（OwnPropertyKeys 不含它）——
    // 不得凭空造一条 `{ value: undefined, … }` 描述符；与同引擎的
    // gOPN（先 filter holes）/ gOPD（空洞 → undefined）同口径。
    const entries: Array<[string, Abs]> = a0.shape.elements
      .map((el, i) => [i, el] as [number, Abs])
      .filter(([i]) => !holes.includes(i))
      .map(([i, el]) => [String(i), el] as [string, Abs]);
    entries.push(["length", numLit(a0.shape.elements.length)]);
    // 数组 length：writable:true、不可枚举、不可配置（node 实测）；
    // 索引元素全自有可写可枚举可配置（gOPD tuple 分支同口径）
    // Bug 291：冻结/密封后的键级标志（flags 表记在 tuple 自身）
    const tFlags = getPropFlags(a0);
    return descSlotsOf(entries, (key) => {
      const f = tFlags?.get(key);
      return key === "length"
        ? {
            writable: f?.writable !== false,
            enumerable: false,
            configurable: false,
          }
        : {
            writable: f?.writable !== false,
            // Bug 222：下标可枚举性读**同一标志表**（defineProperty 记下的
            // enumerable:false 必须在此可见——Object.keys 面早已用它剔除）
            enumerable: f?.enumerable !== false,
            configurable: f?.configurable !== false,
          };
    });
  }
  if (a0.term?.op === "lit" && typeof a0.term.value === "string") {
    // 字符串装箱：字符下标（不可写、可枚举、不可配置）+ length（全 false）
    const s = a0.term.value;
    const entries: Array<[string, Abs]> = Array.from({ length: s.length }, (_, i) => [
      String(i),
      strLit(s[i]!),
    ] as [string, Abs]);
    entries.push(["length", numLit(s.length)]);
    return descSlotsOf(entries, (key) =>
      key === "length"
        ? { writable: false, enumerable: false, configurable: false }
        : { writable: false, enumerable: true, configurable: false },
    );
  }
  if (a0.shape.k === "prim" && (a0.shape as { type?: string }).type !== "string") {
    // number/boolean/bigint/symbol 装箱：无自有字符串键
    return abs({ k: "obj", slots: {} }, undefined, undefined, "exact");
  }
  if (a0.shape.k === "brand") {
    /**
     * Bug 281：**复数** gOPDs 此前没有 brand 分支 ⇒ 类实例 / 内建 brand
     * 一路落「键集不可判 → 开放 obj」兜底（零槽）⇒ `Object.keys(gOPDs(x))`
     * 折 **exact 空元组**（自信的确切错值），而同一引擎的 gOPN（exact
     * 键集）与 gOPD(单数)（exact 描述符）都说键在 ⇒ 三面互斥。
     *
     * 键源与 gOPN 面同口径：内层闭 obj 槽表（剔除 internal 私有槽 /
     * inherited 原型链槽）+ 已知自有键（builtinBrandOwnKeyNames——
     * RegExp 的 lastIndex / 原型 brand 的自有成员）；flags 并查 brand 与
     * 内层 obj 两套载体。TA brand 走 typedArrayEnumKeyView（整数索引
     * 自有键）。
     */
    {
      const ta = taEnumInfo(a0);
      if (ta) {
        if (ta.view.k !== "exact") {
          // 长度不可判 ⇒ 键集不可判，诚实降级（打键集不完备标记）
          return markKeySetOpenAbs(
            abs({ k: "obj", slots: {}, open: true }, undefined, undefined, "partial"),
          );
        }
        const entries: Array<[string, Abs]> = Array.from(
          { length: ta.view.count },
          (_, i) => [String(i), ta.elem] as [string, Abs],
        );
        return descSlotsOf(entries, () => ({
          writable: true,
          enumerable: true,
          configurable: true,
        }));
      }
      const brandName = (a0.shape as { name?: string }).name ?? "";
      const bInner = a0.shape.shape;
      const bObj =
        bInner.shape.k === "obj" &&
        !(bInner.shape as ObjShape).open &&
        !(bInner.shape as ObjShape).index
          ? bInner
          : undefined;
      const bSlots = bObj
        ? ((bObj.shape as ObjShape).slots as Record<
            string,
            { value: Abs; internal?: boolean; inherited?: boolean; symbolKey?: boolean }
          >)
        : undefined;
      if (bSlots) {
        const isProtoBrand = brandName.endsWith(".prototype");
        const entries: Array<[string, Abs]> = [];
        const seen = new Set<string>();
        for (const [key, slot] of Object.entries(bSlots)) {
          // Bug 84：internal 私有槽非自有属性；Bug 66：inherited 槽是
          // 原型链解析槽（如 Error 家族的 name）⇒ 均不产 descriptor
          if (slot.internal === true || slot.inherited === true) continue;
          entries.push([key, slot.value]);
          seen.add(key);
        }
        // gOPN 面的已知自有键（RegExp 的 lastIndex / 原型 brand 的成员）
        for (const key of builtinBrandOwnKeyNames(a0) ?? []) {
          if (seen.has(key)) continue;
          entries.push([key, getRuntimeBridge().$get(a0, key)]);
          seen.add(key);
        }
        return descSlotsOfWithAccessors(
          a0,
          entries,
          (key) => {
            const f = getPropFlags(a0)?.get(key) ?? getPropFlags(bInner)?.get(key);
            if (f) {
              return {
                writable: f.writable !== false,
                enumerable: f.enumerable !== false,
                configurable: f.configurable !== false,
              };
            }
            // 无 flags ⇒ 族默认：RegExp 的 lastIndex 可写/不可枚举/不可
            // 配置（ECMA-262 §22.2.6）；原型 brand 的自有成员不可枚举、
            // 可配置（与 gOPD 的 proto 臂同口径）；其余数据槽全真
            if (key === "lastIndex" && isRegExpBrandAbs(a0)) {
              return { writable: true, enumerable: false, configurable: false };
            }
            if (isProtoBrand) {
              return { writable: true, enumerable: false, configurable: true };
            }
            return { writable: true, enumerable: true, configurable: true };
          },
          (key) => bSlots[key]?.symbolKey === true,
        );
      }
    }
  }
  // arr/fn/sum/any/unknown/开放 brand：键集不可判 → 开放 obj
  // Bug 281：兜底对象**必须**打「键集不完备」标记——否则键家族面把它当
  // 闭对象 ⇒ 折 exact 空元组（自信的确切错值）而不是诚实的 partial。
  return markKeySetOpenAbs(
    abs({ k: "obj", slots: {}, open: true }, undefined, undefined, "partial"),
  );
}

export function evalGetOwnPropertyDescriptor(args: Abs[]): Abs | undefined {
  const a0 = args[0];
  // Bug 35：nullish 接收者定抛；描述符 obj 或 undefined 投影
  throwIfNullishRecv(a0);
  noteRecvMayNullish(a0, "Object.getOwnPropertyDescriptor receiver ToObject");
  const kvR = args[1] ? litValue(args[1]) : undefined;
  const kv = kvR?.ok ? kvR.value : undefined;
  const key = typeof kv === "string" || typeof kv === "number" ? String(kv) : undefined;
  // Bug 8：与 getOwnPropertyDescriptors 共用的模块级 helper
  const mkDesc = mkPropDescAbs;
  // 键不可判 / 槽开放：可能有也可能没有 → descriptor | undefined 联合
  const maybeDesc = maybePropDescAbs;
  // Bug 300：Proxy 的 getOwnPropertyDescriptor 陷阱此前**从不派发**
  // （Proxy brand 落不进 obj 分支 ⇒ 折「descriptor | undefined」并集 ⇒
  // 读 .value 定抛 TypeError）。与 Reflect 面同款实现（descriptor.ts 的
  // proxyGetOwnPropDescTrap：陷阱派发 + ToPropertyDescriptor 非对象定抛 +
  // 描述符补全）。非 Proxy 接收者返回 absent ⇒ 既有分支不受影响。
  const proxyDesc = proxyGetOwnPropDescTrap(a0, args[1]);
  if (proxyDesc.k === "desc") return proxyDesc.desc;
  if (proxyDesc.k === "opaque") return unknown;
  if (proxyDesc.k === "absent") {
    // Bug 300 顺带：Proxy **无** getOwnPropertyDescriptor 陷阱 ⇒ 原生
    // 转发**靶**的 [[GetOwnProperty]]（规范 Proxy [[GetOwnProperty]] 的
    // 陷阱缺席分支）。此前落「descriptor | undefined」并集 ⇒ 读 `.value`
    // 定抛 TypeError（wrong-exact：原生恒有描述符）。
    // 转发到靶走同函数的普通分支（靶不是 Proxy ⇒ 不会再次进入本段）。
    const parts = proxyPartsOf(a0);
    if (parts) {
      return evalGetOwnPropertyDescriptor([parts.target, ...args.slice(1)]);
    }
  }
  if (a0.shape.k === "obj") {
    const os = a0.shape as { slots: Record<string, { value: Abs }>; open?: boolean; index?: unknown };
    if (os.open || os.index || key === undefined) return maybeDesc();
    // Bug 84：internal 私有槽非自有属性——GetOwnProperty 折 undefined
    if ((os.slots[key] as { internal?: boolean } | undefined)?.internal === true) {
      return undefAbs();
    }
    if (Object.prototype.hasOwnProperty.call(os.slots, key)) {
      // Bug 57：访问器侧表优先——访问器描述符 { get: ƒ|undefined,
      // set: ƒ|undefined, enumerable, configurable }（无 value/writable）
      const accDesc = accessorPropDescAbs(a0, key);
      if (accDesc) return accDesc;
      const flags = getPropFlags(a0)?.get(key);
      return mkDesc(
        readProperty(a0, key),
        flags?.writable !== false,
        flags?.enumerable !== false,
        flags?.configurable !== false,
      );
    }
    if (a0.conf === "exact") return undefAbs();
    return maybeDesc();
  }
  /**
   * Bug 8：**函数 / 类**接收者——`name` / `length` / `prototype` 是函数
   * **自有属性**（原生恒有描述符）；其它键仍走保守并。
   */
  if (a0.shape.k === "fn" && key !== undefined) {
    const fnSlots = (a0.shape as { slots?: Record<string, { value: Abs; optional?: boolean }> })
      .slots;
    const ownSlot = fnSlots ? getSlot(fnSlots, key) : undefined;
    if (ownSlot && !ownSlot.optional) {
      const flags = getPropFlags(a0)?.get(key);
      return mkDesc(
        ownSlot.value,
        flags?.writable !== false,
        flags?.enumerable !== false,
        flags?.configurable !== false,
      );
    }
    if (key === "name") {
      const nm = (a0.shape as { name?: string }).name;
      return mkDesc(typeof nm === "string" && nm ? strLit(nm) : str(), false, false, true);
    }
    if (key === "length") {
      return mkDesc(getRuntimeBridge().$get(a0, "length"), false, false, true);
    }
    if (key === "prototype") {
      // 箭头 / 方法简写**没有** prototype 自有属性 ⇒ 无描述符
      if ((a0.shape as { ctor?: boolean }).ctor === false) return undefAbs();
      // 类值的 prototype 不可写（原生 class A{} 的 prototype
      // writable:false），普通函数的 prototype 可写。类值判据：注册类
      // 值标记（classNameOfValue）+ **空类体类表达式快路径**
      // （$classExpr → fn 形状 + noBody impl + ctor facet）。
      const isClassVal =
        classNameOfValue(a0 as object) !== undefined ||
        (a0.shape as { params?: string[] }).params?.[0] === "_rest";
      return mkDesc(getRuntimeBridge().$get(a0, "prototype"), !isClassVal, false, false);
    }
    return maybeDesc();
  }
  /**
   * Bug 192 衍生：`A.prototype` 上 owner 类的**自有**实例方法 / 访问器是
   * A.prototype 的**自有属性**；类值：owner 的**自有**静态方法 / 访问器。
   */
  if (a0.shape.k === "brand" && key !== undefined) {
    const bname = (a0.shape as { name?: string }).name ?? "";
    const isProtoBrand = bname.endsWith(".prototype");
    const isClassValue = !isProtoBrand && classNameOfValue(a0 as object) === bname;
    const spec = getEvalClass(isProtoBrand ? bname.slice(0, -".prototype".length) : bname);
    // proto brand：owner 的**自有**实例方法 / 访问器（判定单一事实源在
    // members.ts 的 protoBrandOwnMember）；类值：owner 的**自有**静态
    // 方法 / 访问器（spec 表——静态面不沿原型链）。
    const ownAcc = isProtoBrand
      ? protoBrandOwnMember(bname, key)
        ? spec?.accessors?.[key]
        : undefined
      : isClassValue
        ? spec?.staticAccessors?.[key]
        : undefined;
    const ownMethod = isProtoBrand
      ? protoBrandOwnMember(bname, key)
        ? spec?.methods?.[key]
        : undefined
      : isClassValue
        ? spec?.staticMethods?.[key]
        : undefined;
    if (ownMethod !== undefined || ownAcc !== undefined) {
      if (ownAcc) {
        // 访问器描述符（无 value/writable 字段——原生同款）
        const wrapGet = (thunk: (t: Abs) => Abs): Abs =>
          absFunction(["_this"], {
            body: noBody,
            apply: (_args, thisVal) => thunk(thisVal ?? a0),
          });
        const wrapSet = (thunk: (t: Abs, v: Abs) => Abs): Abs =>
          absFunction(["_this", "value"], {
            body: noBody,
            apply: (a2, thisVal) => {
              thunk(thisVal ?? a0, a2[0] ?? undefAbs());
              return undefAbs();
            },
          });
        return abs(
          {
            k: "obj",
            slots: {
              get: { value: ownAcc.get ? wrapGet(ownAcc.get) : undefAbs() },
              set: { value: ownAcc.set ? wrapSet(ownAcc.set) : undefAbs() },
              enumerable: { value: boolLit(false) },
              configurable: { value: boolLit(true) },
            },
          },
          undefined,
          undefined,
          "exact",
        );
      }
      // 方法：value = 与成员读面**同一函数对象**（$get 复用同一驻留
      // ——A.prototype.m === new A().m 恒 true）
      return mkDesc(getRuntimeBridge().$get(a0, key), true, false, true);
    }
  }
  // 族 58 · Bug 321/3：原型 brand（`X.prototype`）上 defineProperty 安装的
  // **自有数据槽**（内层 obj 槽 + 标志表）——原生 gOPD 折**精确描述符**
  // （原型对象上的自有属性）；此前整族落「descriptor | undefined」并 ⇒
  // 读 `.writable` / `.value` 即**定抛 TypeError**（wrong-**throw**：原生
  // 恒有描述符——含「writable:true 重定义后读出新的 writable」这条）。
  // 缺席键沿既有保守并（不折 undefined——内层 obj 闭但键集面另有归属）。
  if (a0.shape.k === "brand" && key !== undefined) {
    const pname = (a0.shape as { name?: string }).name ?? "";
    if (pname.endsWith(".prototype")) {
      const pInner = a0.shape.shape;
      if (pInner.shape.k === "obj" && !pInner.shape.open) {
        // 自有槽描述符段（见 ownSlotDescriptor；缺席键沿既有保守并——
        // 不折 undefined，落到后续类实例臂）
        const pDesc = ownSlotDescriptor(a0, pInner, key, true);
        if (pDesc !== undefined) return pDesc;
      }
    }
  }
  // Bug 84：用户类实例——内层闭 obj 自有槽精确描述符（此前整
  // brand 保守 descriptor|undefined）。类字段原生描述符
  // writable/enumerable/configurable 全 true（defineProperty
  // 收紧的 flags 经 getPropFlags——flags 表记在内层 Abs 上）；
  // 动态 defineProperty 安装的访问器经内层侧表派发（同 obj 臂
  // Bug 57 口径——安装机器把侧表注册在新内层 obj Abs）；
  // internal 私有槽非自有属性 → undefined；闭内层缺席键 → undefined
  {
    const inner = classInstanceInnerOf(a0);
    if (inner && key !== undefined) {
      return ownSlotDescriptor(a0, inner, key, false) ?? undefAbs();
    }
  }
  // R4a：Error 家族 brand——内层闭 obj 自有槽带 flags 侧表
  // （errorBrandAbs 的 enumerable:false 记在内层；后续 defineProperty
  // 的 flags 记在外层 brand——brand 优先）折精确数据描述符；
  // inherited 槽（name——原生经 X.prototype 原型链解析非自有）与
  // internal 私有槽 → undefined；闭内层缺席键 → undefined（自有键集
  // 构造期静态可知）。动态 defineProperty 安装的访问器经内层侧表
  // 派发（同上臂 Bug 57 口径）。
  // Bug 308：RegExp 实例的**自有** `lastIndex` 数据属性（ECMA-262
  // §22.2.6）——可写、非可枚举、不可配置（node 实测
  // gOPD(/x/,"lastIndex").writable === true）；此前整 brand 落
  // 「descriptor | undefined」⇒ 读 .writable 即定抛 TypeError。
  // source/flags/global 等是**原型访问器**（非自有键）⇒ 不在此臂。
  if (key === "lastIndex" && isRegExpBrandAbs(a0)) {
    const rInner = a0.shape.shape;
    if (rInner.shape.k === "obj" && !rInner.shape.open) {
      const rSlots = (rInner.shape as ObjShape).slots as Record<string, { value: Abs }>;
      if (Object.prototype.hasOwnProperty.call(rSlots, key)) {
        return mkDesc(rSlots[key]!.value, true, false, false);
      }
    }
    return undefAbs();
  }
  if (
    key !== undefined &&
    a0.shape.k === "brand" &&
    isErrorCtorName((a0.shape as { name?: string }).name)
  ) {
    const inner = a0.shape.shape;
    if (inner.shape.k === "obj" && !inner.shape.open) {
      return ownSlotDescriptor(a0, inner, key, true) ?? undefAbs();
    }
  }
  if (a0.shape.k === "tuple" && key !== undefined) {
    const holes = (a0.shape as { holes?: number[] }).holes ?? [];
    const rest = a0.shape.rest;
    // Bug 291：冻结/密封后的键级标志（flags 表记在 tuple 自身）
    const tFlags = getPropFlags(a0)?.get(key);
    if (key === "length") {
      // 数组 length：writable:true、不可枚举、不可配置（node 实测）；
      // rest 元组长度 = 前缀 + 未知尾段条数
      return mkDesc(
        rest !== undefined ? numPrim("partial") : numLit(a0.shape.elements.length),
        tFlags?.writable !== false,
        false,
        false,
      );
    }
    const idx = canonicalArrayIndex(key);
    if (idx !== undefined) {
      if (idx < a0.shape.elements.length && !holes.includes(idx)) {
        return mkDesc(
          a0.shape.elements[idx]!,
          tFlags?.writable !== false,
          // Bug 222：enumerable 不是恒 true——defineProperty 记在 flags 表
          // 的 enumerable:false 必须投影到描述符面（Object.keys 面已生效，
          // 两面对同一事实不得给出相反结论）。
          tFlags?.enumerable !== false,
          tFlags?.configurable !== false,
        );
      }
      // rest 元组：下标 ≥ 前缀长度的键可能在场（尾段长度未知）
      if (rest !== undefined && idx >= a0.shape.elements.length) return maybeDesc();
      return undefAbs();
    }
    return maybeDesc();
  }
  if (a0.term?.op === "lit" && typeof a0.term.value === "string" && key !== undefined) {
    // 字符串装箱下标：writable:false、enumerable:true、configurable:false
    const s = a0.term.value;
    if (key === "length") return mkDesc(numLit(s.length), false, false, false);
    const idx = canonicalArrayIndex(key);
    if (idx !== undefined && idx < s.length) {
      return mkDesc(strLit(s[idx]!), false, true, false);
    }
    return undefAbs();
  }
  if (
    a0.shape.k === "prim" &&
    (a0.shape as { type?: string }).type !== "string" &&
    key !== undefined
  ) {
    // number/boolean/bigint/symbol 装箱：无自有键（原型键非自有）
    return undefAbs();
  }
  return maybeDesc();
}

export function evalFromEntries(args: Abs[]): Abs | undefined {
  const a0 = args[0];
  // Bug 44：可迭代性 + 条目对象校验与投影（node v26 实测）：
  // - 缺省/nullish/非字符串 prim 接收者 → 定抛（not iterable）
  // - 字符串接收者可迭代，但条目是字符（非对象）：空串 → {}，非空 →
  //   定抛「Iterator value … is not an entry object」
  // - 条目非对象（nullish/prim/hole）→ 定抛；symbol 键**不** ToString
  //   ——直接作键保留（ES2024+ CreateDataProperty；引擎槽域字符串键
  //   → 开放对象）
  throwIfNullishRecv(a0);
  const slots: Record<string, { value: Abs }> = {};
  let open = false;
  let conf: Abs["conf"] = "exact";
  /**
   * BUG-289：抽象键条目的**索引值域**（`shape.index`）。键不可折时槽表
   * 装不下条目，但值域可投影：`Object.fromEntries(kv)` 的后续成员读
   * （`obj[k]` / `.a`）应给值域而不是 unknown。此前抽象键只置 `open`，
   * 值域直接丢弃。
   */
  let indexKey: Abs | undefined;
  let indexValue: Abs | undefined;
  const putEntry = (k0: Abs | undefined, v1: Abs | undefined): void => {
    const value = v1 ?? undefAbs();
    conf = confJoin(conf, value.conf);
    if (!k0) {
      // Get(entry,"0") = undefined → 键 ToString(undefined) = "undefined"
      slots["undefined"] = { value };
      return;
    }
    const t = k0.term;
    if (t?.op === "lit") {
      slots[String(t.value)] = { value };
      return;
    }
    // symbol prim 键保留（不建模）或抽象键 → 键集不完备
    indexKey = indexKey ? joinAbs(indexKey, k0) : k0;
    indexValue = indexValue ? joinAbs(indexValue, value) : value;
    open = true;
  };
  const noteEntry = (el: Abs): void => {
    const ev = el.term?.op === "lit" ? el.term.value : undefined;
    if (el.term?.op === "lit" && (ev === null || ev === undefined || typeof ev !== "object")) {
      throw new NudoThrow(errorTypeAbs("TypeError"));
    }
    const es = el.shape;
    if (es.k === "prim") {
      // 无 lit 项 prim（symbol/抽象 refined prim/字符串 prim 条目）：非对象
      throw new NudoThrow(errorTypeAbs("TypeError"));
    }
    if (es.k === "never") return;
    if (es.k === "tuple") {
      if ((es as { rest?: Abs }).rest) open = true;
      putEntry(es.elements[0], es.elements[1]);
      return;
    }
    if (es.k === "obj") {
      const os = es as { slots: Record<string, { value: Abs }>; open?: boolean; index?: unknown };
      if (os.open || os.index) open = true;
      putEntry(os.slots["0"]?.value, os.slots["1"]?.value);
      return;
    }
    // any/unknown/sum/fn/brand/eff/arr：条目性不可判 → may
    recordMayThrow({ kind: "TypeError", cause: "Object.fromEntries entry may not be an object" });
    open = true;
  };
  /** 结果对象（开放时带抽象键的索引值域）。 */
  const outObj = (o: boolean): Abs => {
    const shape: ObjShape = o ? { k: "obj", slots, open: true } : { k: "obj", slots };
    if (indexValue !== undefined) {
      shape.index = { key: indexKey ?? str("path"), value: indexValue };
    }
    return abs(shape, undefined, undefined, o ? "partial" : conf);
  };
  if (a0.shape.k === "prim") {
    if ((a0.shape as { type?: string }).type === "string") {
      const sv = litValue(a0);
      if (sv.ok) {
        if (sv.value === "") return abs({ k: "obj", slots: {} }, undefined, undefined, "exact");
        throw new NudoThrow(errorTypeAbs("TypeError"));
      }
      recordMayThrow({
        kind: "TypeError",
        cause: "Object.fromEntries string receiver yields non-object entries",
      });
      return abs({ k: "obj", slots: {}, open: true }, undefined, undefined, "partial");
    }
    throw new NudoThrow(errorTypeAbs("TypeError"));
  }
  if (a0.shape.k === "tuple") {
    const holes = (a0.shape as { holes?: number[] }).holes ?? [];
    const rest = (a0.shape as { rest?: Abs }).rest;
    if (rest) {
      recordMayThrow({ kind: "TypeError", cause: "Object.fromEntries entries may not be objects" });
      open = true;
    }
    for (let i = 0; i < a0.shape.elements.length; i++) {
      if (holes.includes(i)) {
        // hole 迭代产出 undefined 条目 → 原生定抛（node 实测）
        throw new NudoThrow(errorTypeAbs("TypeError"));
      }
      noteEntry(a0.shape.elements[i]!);
    }
    return outObj(open);
  }
  if (a0.shape.k === "brand" && (a0.shape as { name?: string }).name === "Map") {
    // Map 条目即 [k,v]：键值表投影（shadow 键 → 开放）
    for (const entry of mapEntriesAbs(a0)) {
      if (entry.shape.k === "tuple") {
        putEntry(entry.shape.elements[0], entry.shape.elements[1]);
      } else {
        open = true;
      }
    }
    return outObj(open);
  }
  if (a0.shape.k === "arr") {
    // BUG-289：元素域已定型的条目数组（`[string, number][]` /
    // `Object.entries(o)` 的返回）——元素 Abs 就是全体条目的域代表，
    // 投影一次即覆盖全体。此前 arr 落兜底 ⇒ 无条件记 may-throw +
    // 开放空对象（合法调用假红、值域 unknown）。
    noteEntry(a0.shape.element);
    return outObj(open);
  }
  // obj/fn/brand/eff/any/unknown/sum：迭代性·条目性不可判 →
  // may + 开放 obj（含 {} —— 原生不可迭代抛，但 symbol 计算键迭代器
  // 不可见，不硬抛）
  recordMayThrow({
    kind: "TypeError",
    cause: "Object.fromEntries receiver may not be iterable or entries not objects",
  });
  return abs({ k: "obj", slots: {}, open: true }, undefined, undefined, "partial");
}

/**
 * 二进制缓冲族：ArrayBuffer/SharedArrayBuffer/DataView/TypedArray 构造
 * （makeXxxAbs）+ ToIndex 校验机制（classifyToIndex/enforceToIndex/
 * toIndexLiteralValue）+ %TypedArray%.from/of 静态面（evalTypedArrayStatic）
 * + set-like 实参校验（enforceSetMethodArg，GetSetRecord 三读）。
 *
 * Invariants:
 * - ToIndex 三档（Bug 41/63）：range/type → NudoThrow；may →
 *   recordMayThrow(RangeError)（值域不变）；数值折叠与 ok 档同口径
 *  （nullish/NaN/良性 valueOf → 0，字面量 trunc(ToNumber(v))）。
 * - 构造实参存 brand 槽（Bug 15：byteLength/maxByteLength/resizable|growable、
 *   DataView byteOffset/byteLength、TA length）——字面量 ToIndex 精确折叠、
 *   抽象 → number 域；resizable/growable 三分（absent/present/
 *   undecidable）不得假折 false；TA length 槽 enumerable:false（枚举视图空）。
 * - ctor/实例方法的越界档（Bug 35/38：DV off+len > bufLen、resize > max、
 *   TA set off+srcLen > tgtLen）读这些槽判 definite RangeError，组合不可判
 *   → may；消费方在 dispatch.ts。
 * - TA from 不做 iterable 校验（非可迭代非 array-like 原生折空数组不抛，
 *   与 Map/Set ctor 口径不同）；mapFn IsCallable 前置 + tuple items 逐元素
 *   执行（Bug 37 对齐 Array.from）；of 逐项过元素转换（number ToNumber /
 *   bigint ToBigInt——enforceTaBigIntItem）。
 * - TA buffer 形态缺省长度（Bug 303）：剩余字节数（bufLen − off）须为元素
 *   大小整数倍，否则定抛 RangeError（原生 AllocateTypedArrayBuffer；不再
 *   用 Math.floor 截断折出确定长度）；bufLen 不可判 → may RangeError。
 * - set-like 校验（Bug 28）：IsObject / ToNumber(.size) 非 NaN / .has·.keys
 *   callable 三读——Set/Map brand 天然合法、闭 obj 逐槽（无 size 槽定抛）、
 *   open obj/fn/any/unknown/sum → may。
 */

import type { Abs } from "../../abs.ts";
import { abs, numLit, litValue, boolLit, bool, unknown, strLit, bigintLit } from "../../abs.ts";
import { objOf, getSlot, canonicalArrayIndex } from "../../objects.ts";
import { lookupObjAccessor } from "../../accessors.ts";
import { isSetAbs, isMapAbs, collectionExactLen, setElementsAbs, mapEntriesAbs } from "../../collections.ts";
import { validateCallableArg, applyCallbackValue, undefAbs } from "../../hof.ts";
import { pTrue } from "../../pred.ts";
import { defaultLeakBudget } from "../../diagnostics/leak.ts";
import { emptyEnv } from "../../ast-env.ts";
import { NudoThrow } from "../../diagnostics/nudo-throw.ts";
import { errorTypeAbs, recordMayThrow } from "../../diagnostics/may-throw.ts";
import { setPropFlags } from "../invariants.ts";
import { isSymbolAbs } from "../symbol.ts";
import {
  numPrim,
  boolPrim,
  mayCoerceThrowOperand,
  isBigintPrimAbs,
  typedArrayElementOf,
} from "../shared.ts";

import { isNullishLit, isDefinitelyUndefinedArg } from "./error-family.ts";
import { classInstanceInnerOf } from "../../state/class-registry.ts";
import { getRuntimeBridge } from "../../state/runtime-bridge.ts";
import { TUPLE_MATERIALIZE_CAP } from "../../containers.ts";

/** ES ToIndex 校验分类（ArrayBuffer length / DataView byteOffset·byteLength） */
type ToIndexClass = { k: "ok" } | { k: "range" } | { k: "type" } | { k: "may" };

const MAX_TO_INDEX = 2 ** 53 - 1;

/**
 * Bug 41/63：ES ToIndex —— ToNumber 后整数值 < 0 或 > 2^53-1 → RangeError；
 * symbol/bigint 的 ToNumber → TypeError；NaN/nullish → 0 合法；对象经
 * valueOf（良性惯例）→ NaN → 0 合法；any/unknown/抽象 prim → may。
 */
function classifyToIndex(a: Abs | undefined): ToIndexClass {
  if (!a || isNullishLit(a)) return { k: "ok" }; // 缺省/nullish：ToNumber → NaN → 0
  const s = a.shape;
  if (s.k === "prim") {
    // shape-first：symbol 恒无 lit term（JS 无 symbol 字面量），先查形态
    if (s.type === "symbol") return { k: "type" };
    const vR = litValue(a);
    if (!vR.ok) return { k: "may" }; // 抽象 prim（约束参数）：值未知
    const v = vR.value;
    if (v === undefined || v === null) return { k: "ok" }; // ToNumber → NaN → 0
    if (typeof v === "bigint") return { k: "type" }; // ToNumber(bigint) 原生 TypeError
    const n = Number(v); // number/string/boolean 的 ToNumber（含 "8"/"-1" 字符串折算）
    if (Number.isNaN(n)) return { k: "ok" }; // "abc"/undefined 字符串 → NaN → 0
    if (n === Infinity || n === -Infinity) return { k: "range" };
    const t = Math.trunc(n);
    return t < 0 || t > MAX_TO_INDEX ? { k: "range" } : { k: "ok" };
  }
  if (s.k === "any" || s.k === "unknown") return { k: "may" };
  if (s.k === "sum") {
    for (const m of s.members) {
      const c = classifyToIndex(m);
      // 有坏成员但可能取好成员 → 整体 may（不 definite）
      if (c.k !== "ok") return { k: "may" };
    }
    return { k: "ok" };
  }
  return { k: "ok" }; // obj/fn/brand/tuple/arr/eff：valueOf 良性 → 0
}

/** ToIndex 校验落地：range/type → NudoThrow；may → recordMayThrow(RangeError) */
export function enforceToIndex(a: Abs | undefined, what: string): void {
  const c = classifyToIndex(a);
  if (c.k === "range") throw new NudoThrow(errorTypeAbs("RangeError"));
  if (c.k === "type") throw new NudoThrow(errorTypeAbs("TypeError"));
  if (c.k === "may") {
    recordMayThrow({ kind: "RangeError", cause: `${what} may be negative or invalid (ToIndex)` });
  }
}

/**
 * Bug 15：ToIndex 数值折叠（与 classifyToIndex ok 档同口径的数值面）：
 * 字面量 prim → trunc(ToNumber(v))；nullish/NaN → 0；抽象/对象形态 →
 * undefined（域不可折，调用方落 number 域）。type/range 档已由 enforceToIndex
 * 先行抛出，这里不再重复判定。
 */
export function toIndexLiteralValue(a: Abs | undefined): number | undefined {
  if (!a) return 0;
  // nullish 字面量（shape k:"unknown" + lit term）→ ToNumber → NaN → 0
  if (a.term?.op === "lit" && (a.term.value === null || a.term.value === undefined)) return 0;
  const s = a.shape;
  if (s.k !== "prim") return undefined;
  if (s.type === "symbol") return undefined;
  // 直接读 term（litValue 对 lit undefined 返回 not-ok——undefined 是哨兵）
  if (a.term?.op !== "lit") return undefined;
  const v = a.term.value;
  if (v === undefined || v === null) return 0;
  if (typeof v === "bigint") return undefined;
  const n = Number(v);
  if (Number.isNaN(n)) return 0;
  return Math.trunc(n);
}

/**
 * Bug 15 补（review）：options.maxByteLength 三分可判性。
 * - absent：无 options / nullish 字面量（node v26 实测 `new ArrayBuffer(8, null)`
 *   同 undefined —— 不抛、非 resizable）/ 闭对象无自有槽 / 槽为字面量
 *   undefined —— ES2024 `Get(options,"maxByteLength")` 返回 undefined
 *   （缺省 ≡ 显式 undefined）⇒ 非 resizable，maxByteLength = byteLength
 *   （native 实测：`new ArrayBuffer(8,{maxByteLength:undefined}).resizable === false`）；
 * - present：闭对象自有非-undefined 槽 ⇒ resizable，走 ToIndex 校验 + 折叠
 *   （null 槽值 ≠ undefined：ToIndex(null)=0，0 < byteLength → RangeError）；
 * - undecidable：open obj / any / unknown / sum —— 运行时可能带任意
 *   maxByteLength，不得折叠 false（false precision）。
 */
type BufferOptionsClass =
  | { k: "absent" }
  | { k: "present"; value: Abs }
  | { k: "undecidable" };

function classifyBufferOptions(options: Abs | undefined): BufferOptionsClass {
  if (!options) return { k: "absent" };
  if (options.term?.op === "lit" && (options.term.value === null || options.term.value === undefined)) {
    return { k: "absent" };
  }
  const s = options.shape;
  if (s.k === "obj" && s.open !== true) {
    const slot = getSlot(s.slots, "maxByteLength");
    if (slot === undefined) return { k: "absent" };
    if (slot.value.term?.op === "lit" && slot.value.term.value === undefined) return { k: "absent" };
    return { k: "present", value: slot.value };
  }
  if (s.k === "any" || s.k === "unknown" || s.k === "sum" || (s.k === "obj" && s.open === true)) {
    return { k: "undecidable" };
  }
  // 其余闭形态（prim/tuple/arr/fn/brand…）：ToObject 后无 maxByteLength 键 → absent
  return { k: "absent" };
}

/**
 * Bug 41 / Bug 15：new ArrayBuffer(length, options?) 与
 * new SharedArrayBuffer(length, options?) —— 同款 ToIndex 校验 + 槽构造
 * （byteLength / maxByteLength / resizable|growable），双生构造经
 * makeBufferAbs 参数化单实现：
 * - length 过 ToIndex：负数/±∞/超 2^53-1 → RangeError；symbol/bigint →
 *   TypeError（ToNumber）；缺省/NaN → 0 合法。
 * - 构造实参存入 brand 槽（字面量 ToIndex 精确折叠、抽象 → number 域）；
 *   maxByteLength 缺省 ≡ byteLength。
 * - present 且 maxByteLength < byteLength → RangeError（native 实测）；
 *   任一侧抽象 → 该比较 may-throw；undecidable → 布尔域不折 false。
 * SAB 面差异只有：brand 名、可变槽名（growable——原型无 resizable 访问器）、
 * 诊断文案里的类名。
 */
function makeBufferAbs(
  brand: "ArrayBuffer" | "SharedArrayBuffer",
  len: Abs | undefined,
  options?: Abs | undefined,
): Abs {
  const sizeSlot = brand === "ArrayBuffer" ? "resizable" : "growable";
  enforceToIndex(len, `${brand} length`);
  const oc = classifyBufferOptions(options);
  const bl = toIndexLiteralValue(len);
  let maxV: number | undefined;
  if (oc.k === "present") {
    enforceToIndex(oc.value, `${brand} maxByteLength`);
    maxV = toIndexLiteralValue(oc.value);
    if (maxV !== undefined && bl !== undefined) {
      if (maxV < bl) throw new NudoThrow(errorTypeAbs("RangeError"));
    } else {
      recordMayThrow({ kind: "RangeError", cause: `${brand} maxByteLength may be less than byteLength` });
    }
  } else if (oc.k === "undecidable") {
    recordMayThrow({ kind: "RangeError", cause: `${brand} maxByteLength may be negative or invalid (ToIndex)` });
    recordMayThrow({ kind: "RangeError", cause: `${brand} maxByteLength may be less than byteLength` });
  }
  const slots: Record<string, { value: Abs }> = {
    byteLength: { value: bl !== undefined ? numLit(bl) : numPrim("path") },
    maxByteLength: {
      value:
        oc.k === "absent"
          ? bl !== undefined ? numLit(bl) : numPrim("path")
          : maxV !== undefined ? numLit(maxV) : numPrim("path"),
    },
    [sizeSlot]: { value: oc.k === "absent" ? boolLit(false) : oc.k === "undecidable" ? boolPrim() : boolLit(true) },
  };
  return abs({ k: "brand", name: brand, shape: objOf(slots) }, undefined, undefined, "path");
}

export function makeArrayBufferAbs(len: Abs | undefined, options?: Abs | undefined): Abs {
  return makeBufferAbs("ArrayBuffer", len, options);
}

export function makeSharedArrayBufferAbs(len: Abs | undefined, options?: Abs | undefined): Abs {
  return makeBufferAbs("SharedArrayBuffer", len, options);
}

/**
 * Bug 63：new DataView(buffer, byteOffset?, byteLength?) —— buffer 必须
 * ArrayBuffer/SharedArrayBuffer（其余闭形态确定 TypeError，any/unknown/
 * open obj/union → may）；byteOffset/byteLength 过 ToIndex（负 → RangeError）。
 * Bug 35：ctor bounds——byteOffset/byteLength 越出 buffer.byteLength →
 * 定抛 RangeError；组合不可判 → may；byteLength 显式 undefined ≡ 缺省
 * （填满缓冲区）。
 */
export function makeDataViewAbs(
  buf: Abs | undefined,
  off: Abs | undefined,
  len: Abs | undefined,
): Abs {
  if (!buf || isNullishLit(buf)) {
    throw new NudoThrow(errorTypeAbs("TypeError")); // 缺省/nullish ≡ 非 buffer
  }
  const k = buf.shape.k;
  const isBufferBrand =
    k === "brand" && (buf.shape.name === "ArrayBuffer" || buf.shape.name === "SharedArrayBuffer");
  if (isBufferBrand) {
    // 合法 buffer：仅做 ToIndex 校验
  } else if (k === "any" || k === "unknown" || k === "sum" || (k === "obj" && buf.shape.open === true)) {
    recordMayThrow({ kind: "TypeError", cause: "DataView buffer may not be an ArrayBuffer" });
  } else {
    // prim/tuple/arr/fn/eff/闭对象/其余 brand：确定非 ArrayBuffer
    throw new NudoThrow(errorTypeAbs("TypeError"));
  }
  enforceToIndex(off, "DataView byteOffset");
  enforceToIndex(len, "DataView byteLength");
  // Bug 35：byteLength 显式 undefined ≡ 缺省（原生构造器先判 undefined 再
  // ToIndex——new DataView(buf, 2, undefined).byteLength 是 bufLen−off 而非
  // ToIndex(undefined)=0，node 实测 6；null 仍走 ToIndex → 0）。
  const lenDefaulted = isDefinitelyUndefinedArg(len);
  // Bug 15：byteOffset/byteLength 存入 brand 槽（字面量 ToIndex 折叠、抽象 →
  // number 域）。byteLength 缺省 = buffer 的 byteLength 槽 − byteOffset
  // （buffer 为 ArrayBuffer/SharedArrayBuffer brand 时可读其槽）。
  const offV = off !== undefined ? toIndexLiteralValue(off) : 0;
  const bufLenV = isBufferBrand ? bufferByteLengthLiteral(buf) : undefined;
  const lenV =
    !lenDefaulted && len !== undefined
      ? toIndexLiteralValue(len)
      : offV !== undefined && bufLenV !== undefined
        ? Math.max(0, bufLenV - offV)
        : undefined;
  // Bug 35 ctor bounds：byteOffset > buffer.byteLength 或（显式长度时）
  // byteOffset + byteLength > buffer.byteLength → 定抛 RangeError（node 实测
  // new DataView(buf8, 9) / (buf8, 4, 8) / (buf8, 100) 均 RangeError）；
  // 组合不可判 → may RangeError。缺省长度臂 = 填满缓冲区恒不越界，仅
  // byteOffset 需判；off=0 的缺省长度（含 any buffer 的 new DataView(x)）
  // 恒安全不记 may。
  if (offV !== undefined && bufLenV !== undefined) {
    if (offV > bufLenV) throw new NudoThrow(errorTypeAbs("RangeError"));
    if (!lenDefaulted) {
      if (lenV !== undefined) {
        if (offV + lenV > bufLenV) throw new NudoThrow(errorTypeAbs("RangeError"));
      } else {
        recordMayThrow({ kind: "RangeError", cause: "DataView byteLength may exceed the buffer bounds" });
      }
    }
  } else if (!(offV === 0 && lenDefaulted)) {
    recordMayThrow({ kind: "RangeError", cause: "DataView byteOffset/byteLength may exceed the buffer bounds" });
  }
  const slots: Record<string, { value: Abs }> = {
    byteOffset: { value: offV !== undefined ? numLit(offV) : numPrim("path") },
    byteLength: { value: lenV !== undefined ? numLit(lenV) : numPrim("path") },
  };
  return abs({ k: "brand", name: "DataView", shape: objOf(slots) }, undefined, undefined, "path");
}

/**
 * Bug 21：new <TA>(length) —— length 实参过 ToIndex（与 makeArrayBufferAbs
 * 同口径：负/±∞/超 2^53-1 → RangeError；symbol/bigint → TypeError；缺省/
 * NaN/截断小数合法）。抽象长度除 may RangeError 外还 may TypeError（any 载体
 * 可能是 Symbol——ToNumber 定抛）。iterable/array-like/对象实参走 ToPrimitive
 * 良性惯例 → 不抛（长度不建模，值域 imprecision 非 wrong-exact）。evalBuiltinNew
 * （Abs 面）与 $new 宿主分支共用本 builder。Bug 38 补：数字 length 形态
 * （单 prim 实参）length 入槽（非可枚举），set 的越界档据此可判。
 * Bug 101 补：buffer 形态（args[0] 是 ArrayBuffer/SharedArrayBuffer brand）
 * 走 makeTypedArrayFromBuffer——镜像 makeDataViewAbs 的 ToIndex + 对齐 +
 * 越界 bounds 检查。Bug 131 补：tuple/arr 源逐项元素转换（.of 同款）。
 * Bug 125 载体：字面量源形态（tuple）length 槽 = elements.length（hole
 * 计入，node 实测 new Uint8Array([1,,3]).length === 3），enumerable:false
 * ——keys/values/entries/gOPN/for-in 精确投影与 freeze/seal 非空定抛的
 * 消费面（methods.ts/enum-entries.ts/iterate.ts）读内层 length 槽。
 */
export function makeTypedArrayAbs(name: string, args: Abs[]): Abs {
  const len = args[0];
  // Bug 101：buffer 形态（new Uint8Array(buf, off?, len?)）——先于 length
  // 路径分派（buffer brand 不是数字长度；原生该形态做 ToIndex/对齐/越界
  // 校验，而非把 args[0] 当长度）
  if (
    len &&
    len.shape.k === "brand" &&
    (len.shape.name === "ArrayBuffer" || len.shape.name === "SharedArrayBuffer")
  ) {
    return makeTypedArrayFromBuffer(name, len, args[1], args[2]);
  }
  // ToIndex 三档复用 enforceToIndex（range/type 定抛 / may → may RangeError）；
  // may 档额外记 may TypeError——any/obj 载体可能取 Symbol（ToNumber 定抛）
  enforceToIndex(len, "typed array length");
  if (classifyToIndex(len).k === "may" && mayCoerceThrowOperand(len)) {
    recordMayThrow({ kind: "TypeError", cause: "typed array length ToNumber may throw (Symbol/BigInt)" });
  }
  // Bug 38：数字 length 形态入槽（new <TA>(8).length === 8——原生非可枚举
  // 自有数据属性；字面量 ToIndex 折叠，抽象数字 → number 域；iterable/
  // buffer 形态长度不建模无槽——buffer 形态例外见上方分派）。%TypedArray%.
  // prototype.set 的越界档（offset + srcLen > targetLen）据此可判。
  // length 槽标 enumerable:false——for-in / Object.keys 枚举视图保持空
  //（原生同）。
  const slots: Record<string, { value: Abs; internal?: boolean }> = {
    // BUG-129：数组 / 长度形态的视图起点恒 0（原生 byteOffset 访问器）。
    byteOffset: { value: numLit(0) },
  };
  let lenSlotExactForm = false;
  if (len && len.shape.k === "prim" && args.length === 1) {
    lenSlotExactForm = true;
    const lenV = toIndexLiteralValue(len);
    slots.length = { value: lenV !== undefined ? numLit(lenV) : numPrim("path") };
  } else if (len && len.shape.k === "tuple") {
    // Bug 125 载体：字面量源形态——elements.length 计长（hole 计入）。
    // 只对闭 tuple 精确计长；rest 尾段（open 元组）长度不可判不入槽。
    if (!len.shape.rest) {
      lenSlotExactForm = true;
      slots.length = { value: numLit(len.shape.elements.length) };
    }
  }
  // Bug 131：tuple/arr 源逐项元素转换（与 .of 同款：number 家族拒 symbol/
  // bigint 项、bigint 家族走 enforceTaBigIntItem；抽象项 → may）。此前构造
  // 面完全跳过元素转换 → new Uint8Array([1n]) 的 throws 域 never（假 total,
  // 原生定抛 TypeError）。长度/值域 imprecision 保持既有口径。
  if (len && (len.shape.k === "tuple" || len.shape.k === "arr")) {
    enforceTaItemConversion(name, len);
  }
  // 族 62 · 第 4 条：元素**值**入索引槽（此前只做 throws 面 ⇒ 任何元素读
  // 都只给「元素域 ∪ undefined」——`new Int8Array(["3"])[0]` 读出 number |
  // undefined，原生是 3）。闭 tuple 源逐元素过 ToNumber / ToBigInt + 家族
  // 取值转换（整数 TA 的模 2^n 回绕、Float32 的 fround 舍入）⇒ 值精确。
  // 非字面量项（对象源的 valueOf / 抽象域）不入槽——值不可判（读面回落
  // 元素域 ∪ undefined，不得假精确）。
  if (len && len.shape.k === "tuple" && !len.shape.rest) {
    const elem = typedArrayElementOf(name);
    if (elem !== undefined) {
      for (let i = 0; i < len.shape.elements.length; i++) {
        const v = taItemValueAbs(name, elem, len.shape.elements[i]!);
        if (v !== undefined) slots[String(i)] = { value: v };
      }
    }
  }
  const inner = objOf(slots);
  if (lenSlotExactForm) setPropFlags(inner, "length", { enumerable: false });
  setPropFlags(inner, "byteOffset", { enumerable: false });
  // BUG-129：数组/长度形态使用新分配、恰好覆盖全部字节的缓冲区 ⇒
  // buffer.byteLength = length × BYTES_PER_ELEMENT（长度可判时入槽）。
  const selfLenV = slots.length ? toIndexLiteralValue(slots.length.value) : undefined;
  const selfBpe = TA_BYTES_PER_ELEMENT[name] ?? 1;
  if (selfLenV !== undefined) {
    slots["@@bufferByteLength"] = { internal: true, value: numLit(selfLenV * selfBpe) };
    setPropFlags(inner, "@@bufferByteLength", { enumerable: false });
  }
  return abs({ k: "brand", name, shape: inner }, undefined, undefined, "path");
}

/** TypedArray 家族 BYTES_PER_ELEMENT（Bug 101 bounds/对齐/长度折叠用） */
const TA_BYTES_PER_ELEMENT: Record<string, number> = {
  Int8Array: 1,
  Uint8Array: 1,
  Uint8ClampedArray: 1,
  Int16Array: 2,
  Uint16Array: 2,
  Float16Array: 2,
  Int32Array: 4,
  Uint32Array: 4,
  Float32Array: 4,
  Float64Array: 8,
  BigInt64Array: 8,
  BigUint64Array: 8,
};

/**
 * Bug 101：new <TA>(buffer, byteOffset?, byteLength?) —— 镜像 makeDataViewAbs
 * （Bug 35 ctor bounds）：byteOffset/byteLength 过 ToIndex（负/超界 →
 * RangeError、symbol/bigint → TypeError）；byteOffset 越出 buffer.byteLength
 * 或 % BYTES_PER_ELEMENT !== 0（对齐）或 off + len*BPE > bufLen → 定抛
 * RangeError（node 实测 new Uint8Array(buf8,9) / (buf8,2,100) / Int32(buf8,6)
 * 均 RangeError）；组合不可判 → may RangeError。byteLength 显式 undefined ≡
 * 缺省（填满缓冲区，ToIndex(undefined)=0 同 DataView 口径）。字面量组合折
 * length 槽（显式 lenV / 缺省 (bufLen-offV)/BPE——Bug 303 起为整除，
 * enumerable:false）。
 */
function makeTypedArrayFromBuffer(
  name: string,
  buf: Abs,
  off: Abs | undefined,
  len: Abs | undefined,
): Abs {
  const bpe = TA_BYTES_PER_ELEMENT[name] ?? 1;
  enforceToIndex(off, `${name} byteOffset`);
  enforceToIndex(len, `${name} length`);
  // byteLength 显式 undefined ≡ 缺省（同 makeDataViewAbs：先判 undefined
  // 再 ToIndex——new Uint8Array(buf, 4, undefined) 长度填满尾段）
  const lenDefaulted = len === undefined || isDefinitelyUndefinedArg(len);
  const offV = off !== undefined ? toIndexLiteralValue(off) : 0;
  const bufLenV = bufferByteLengthLiteral(buf);
  const lenV = !lenDefaulted && len !== undefined ? toIndexLiteralValue(len) : undefined;
  if (offV !== undefined && bufLenV !== undefined) {
    // 越界先于对齐（node 报错序：Int32(buf8,12) 报越界、Int32(buf8,6) 报对齐）
    if (offV < 0 || offV > bufLenV) throw new NudoThrow(errorTypeAbs("RangeError"));
    if (bpe > 1 && offV % bpe !== 0) throw new NudoThrow(errorTypeAbs("RangeError"));
    if (!lenDefaulted) {
      if (lenV !== undefined) {
        if (lenV < 0 || offV + lenV * bpe > bufLenV) {
          throw new NudoThrow(errorTypeAbs("RangeError"));
        }
      } else {
        recordMayThrow({ kind: "RangeError", cause: `${name} length may exceed the buffer bounds` });
      }
    } else {
      // Bug 303：缺省长度时「bufferByteLength − byteOffset 须是 elementSize
      // 的整数倍」（原生 AllocateTypedArrayBuffer；node 实测 new Int32Array(
      // buf6) → RangeError "byte length of Int32Array should be a multiple
      // of 4"）。此前整支缺失 → Math.floor 截断折出确定错长度（buf6 → 1）。
      if ((bufLenV - offV) % bpe !== 0) throw new NudoThrow(errorTypeAbs("RangeError"));
    }
  } else {
    // 不可判：缺省长度臂的新失败模式是「剩余字节数不是元素大小整数倍」
    // （bufLen 抽象 → 可能非倍数）→ may RangeError；显式长度臂是越界档。
    recordMayThrow({
      kind: "RangeError",
      cause: lenDefaulted
        ? `${name} buffer byteLength may not be a multiple of the element size`
        : `${name} byteOffset/length may exceed the buffer bounds`,
    });
  }
  // length 槽：可折则折（显式 lenV / 缺省尾段整除；buffer 形态原生非
  // 可枚举自有数据属性，同数字形态口径）
  // BUG-129：byteOffset 也是视图状态（原生原型访问器读该值）——buffer
  // 形态记录构造 offset；数组/长度形态恒 0（下方 makeTypedArrayAbs 同）。
  const slots: Record<string, { value: Abs; internal?: boolean }> = {
    byteOffset: { value: offV !== undefined ? numLit(offV) : numPrim("path") },
  };
  const foldLen =
    !lenDefaulted && lenV !== undefined
      ? lenV
      : lenDefaulted && offV !== undefined && bufLenV !== undefined
        ? (bufLenV - offV) / bpe
        : undefined;
  if (foldLen !== undefined) slots.length = { value: numLit(foldLen) };
  // BUG-129：`.buffer` 的 byteLength 是**底层缓冲区**长度（视图可能只覆盖
  // 一段）。记录构造期已知的 bufLen；不可判则缺席 ⇒ `.buffer` 的 byteLength
  // 折 unknown（不把视图长度冒充缓冲区长度）。
  if (bufLenV !== undefined) slots["@@bufferByteLength"] = { internal: true, value: numLit(bufLenV) };
  // BUG-129：`.buffer` 重建视图——synthetic ArrayBuffer 携带源 TA 引用时，
  // 元素对齐（同 BYTES_PER_ELEMENT、相对源视图起点按元素对齐）则逐元素保留
  // 值；不齐（混合元素大小 / 非对齐视图 / 源 offset 不可判）只折长度，值域
  // 走元素域 ∪ undefined。
  const srcTa =
    buf.shape.k === "brand" &&
    buf.shape.name === "ArrayBuffer" &&
    buf.shape.shape.shape.k === "obj"
      ? getSlot(
          (buf.shape.shape.shape as { slots: Record<string, { value: Abs }> }).slots,
          "@@taSource",
        )?.value
      : undefined;
  if (srcTa && srcTa.shape.k === "brand" && foldLen !== undefined && offV !== undefined) {
    const srcBpe = TA_BYTES_PER_ELEMENT[srcTa.shape.name];
    const srcInner = srcTa.shape.shape;
    if (srcBpe === bpe && srcInner.shape.k === "obj") {
      const srcSlots = (srcInner.shape as { slots: Record<string, { value: Abs }> }).slots;
      const srcByteOffAbs = srcSlots.byteOffset ? toIndexLiteralValue(srcSlots.byteOffset.value) : undefined;
      if (srcByteOffAbs !== undefined && offV >= srcByteOffAbs && (offV - srcByteOffAbs) % bpe === 0) {
        const srcOffset = (offV - srcByteOffAbs) / bpe;
        // BUG-129：只拷源视图**实际存在**的数字槽。原实现按 foldLen 逐下标取槽
        // ——foldLen 来自底层缓冲区 byteLength（可达 2^53-1，如
        // `new Uint8Array(new Uint8Array(2e9).buffer)`）⇒ 巨大缓冲区的循环把
        // 分析拖死；缺失槽 getSlot 本就返回 undefined ⇒ 两口径等价，但上界
        // 变成源槽数。
        for (const [k, s] of Object.entries(srcSlots)) {
          const idx = canonicalArrayIndex(k);
          if (idx === undefined) continue;
          const i = idx - srcOffset;
          if (i < 0 || i >= foldLen) continue;
          slots[String(i)] = { value: s.value };
        }
      }
    }
  }
  const inner = objOf(slots);
  if (slots.length) setPropFlags(inner, "length", { enumerable: false });
  setPropFlags(inner, "byteOffset", { enumerable: false });
  if (slots["@@bufferByteLength"]) setPropFlags(inner, "@@bufferByteLength", { enumerable: false });
  return abs({ k: "brand", name, shape: inner }, undefined, undefined, "path");
}

/**
 * buffer brand 内层 obj 的 `byteLength` 槽字面量（DataView / TypedArray
 * buffer 视图共用单源——原两处内联同款四行展开）。非 buffer brand /
 * 内层非 obj / 槽不可折 → undefined。
 */
function bufferByteLengthLiteral(buf: Abs): number | undefined {
  if (buf.shape.k !== "brand") return undefined;
  const inner = buf.shape.shape;
  if (inner.shape.k !== "obj") return undefined;
  const slot = getSlot(inner.shape.slots, "byteLength")?.value;
  return slot !== undefined ? toIndexLiteralValue(slot) : undefined;
}

/**
 * BUG-129：TypedArray 实例二进制访问器（`.buffer` / `.byteLength` /
 * `.byteOffset`）的值读模型。这三个名字此前只在 BUILTIN_BRAND_ACCESSORS
 * 的 `$in` presence 表里，值读直接折诚实 unknown ⇒ `a.byteLength` 无精度、
 * `new Uint8Array(a.buffer)` 不命中 buffer 形态（落 length 形态，被
 * ToIndex 记假 RangeError | TypeError）。
 *
 * - `.byteLength` = length × BYTES_PER_ELEMENT（length 槽精确时可折）；
 * - `.byteOffset` = 构造期记录的 byteOffset 槽（数组/长度形态恒 0）；
 * - `.buffer` = ArrayBuffer brand（byteLength 槽 + 内部 `@@taSource` 引用，
 *   供 `makeTypedArrayFromBuffer` 在元素对齐时保留元素值）。
 *
 * 返回 undefined = 不是 TypedArray（调用方继续既有表/unknown 面）。
 */
export function typedArrayAccessorAbs(ta: Abs, key: string): Abs | undefined {
  if (ta.shape.k !== "brand") return undefined;
  // 用户类可同名 `Uint8Array`（polyfill / 包装）——实例不是内建 TA，
  // 不套二进制访问器模型（值身份判据同 classInstanceInnerOf）。
  if (classInstanceInnerOf(ta) !== undefined) return undefined;
  const bpe = TA_BYTES_PER_ELEMENT[ta.shape.name];
  if (bpe === undefined) return undefined;
  const inner = ta.shape.shape;
  const slots =
    inner.shape.k === "obj"
      ? (inner.shape as { slots: Record<string, { value: Abs }> }).slots
      : undefined;
  const lenV = slots?.length ? toIndexLiteralValue(slots.length.value) : undefined;
  // A10：继承自 %TypedArray%.prototype 的常量数据属性（宿主实测
  // `new Uint8Array().BYTES_PER_ELEMENT === 1`）此前落 BUILTIN_BRAND_ACCESSORS
  // 的诚实 unknown 兜底；家族名决定唯一精确值。
  if (key === "BYTES_PER_ELEMENT") return numLit(bpe);
  if (key === "byteLength") {
    return lenV !== undefined ? numLit(lenV * bpe) : numPrim("path");
  }
  if (key === "byteOffset") {
    const offV = slots?.byteOffset ? toIndexLiteralValue(slots.byteOffset.value) : undefined;
    // 所有已建模构造来源（数组 / 长度 / buffer）都记录 byteOffset；
    // 缺失（from/of 产物等）时 0 是原生默认视图起点（不冒充越界值）。
    return numLit(offV ?? 0);
  }
  if (key === "buffer") {
    const bslots: Record<string, { value: Abs }> = { "@@taSource": { value: ta } };
    // 底层缓冲区长度（视图可能只覆盖一段）——不拿视图长度冒充。
    const bufLenV = slots?.["@@bufferByteLength"]
      ? toIndexLiteralValue(slots["@@bufferByteLength"]!.value)
      : undefined;
    if (bufLenV !== undefined) bslots.byteLength = { value: numLit(bufLenV) };
    const bufInner = objOf(bslots);
    setPropFlags(bufInner, "@@taSource", { enumerable: false });
    if (bslots.byteLength) setPropFlags(bufInner, "byteLength", { enumerable: false });
    return abs(
      { k: "brand", name: "ArrayBuffer", shape: bufInner },
      undefined,
      undefined,
      bufLenV !== undefined ? "exact" : "path",
    );
  }
  return undefined;
}

/**
 * Bug 131：TypedArray 单项元素转换检查（elem 为家族元素域）：
 * number 家族 ToNumber（symbol prim / bigint prim / bigint 字面量 → 定抛
 * TypeError；抽象项（any/obj/fn/brand/sum 载体）→ may TypeError）；
 * bigint 家族 ToBigInt（enforceTaBigIntItem：number/symbol/nullish 字面量
 * 定抛、string 字面量 StringToBigInt、抽象项 may）。
 * hole/undefined 项合法（ToNumber(undefined)=NaN → 0）。
 */
function enforceTaItem(it: Abs, elem: "number" | "bigint"): void {
  if (elem === "bigint") {
    enforceTaBigIntItem(it);
    return;
  }
  enforceTaNumberItem(it, "TypedArray item ToNumber may throw (Symbol/BigInt)");
}

/** number 域单项执法（enforceTaItem 与 `TypedArray.of` 臂共用；cause 进诊断文案）。 */
function enforceTaNumberItem(it: Abs, cause: string): void {
  // ToNumber——symbol（shape 恒无 lit）/bigint 字面量/抽象 bigint prim →
  // 定抛 TypeError；any/obj/fn/brand/sum 抽象项 → may
  if (isSymbolAbs(it) || isBigintPrimAbs(it)) throw new NudoThrow(errorTypeAbs("TypeError"));
  if (it.term?.op === "lit" && typeof it.term.value === "bigint") {
    throw new NudoThrow(errorTypeAbs("TypeError"));
  }
  if (it.term?.op !== "lit" && mayCoerceThrowOperand(it)) {
    recordMayThrow({ kind: "TypeError", cause });
  }
}

/**
 * 族 62 · 第 4 条：TA 单项**元素值**折叠（ToNumber / ToBigInt + 家族的取值
 * 转换）。
 *
 * 原生 `new Int8Array(["3"])[0]` → 3（ToNumber("3") = 3 → 存进 Int8 槽）、
 * `new Uint8Array([256])[0]` → 0（模 2^8 回绕）、`new Int8Array([200])[0]` →
 * -56（回绕后落有符号半区）、`new Int8Array([1.5])[0]` → 1（向零截断）、
 * `new Float32Array([0.1])[0]` → 0.10000000149011612（Float32 舍入——
 * Math.fround 与 V8 存值同口径）。
 *
 * 只折**字面量**项（值可判）；对象源（valueOf 回调）与抽象项不入槽——值
 * 不可判（读面回落「元素域 ∪ undefined」，不假精确）。
 */
function taItemValueAbs(
  name: string,
  elem: "number" | "bigint",
  item: Abs,
): Abs | undefined {
  if (item.term?.op !== "lit") return undefined;
  const v = item.term.value;
  if (elem === "bigint") {
    if (typeof v === "bigint") return bigintLit(taStoreBigInt(name, v));
    if (typeof v === "boolean") return bigintLit(taStoreBigInt(name, v ? 1n : 0n));
    if (typeof v === "string") {
      // 非法字符串 → SyntaxError（enforceTaBigIntItem 已定抛）⇒ 到此必合法。
      try {
        return bigintLit(taStoreBigInt(name, BigInt(v)));
      } catch {
        return undefined;
      }
    }
    return undefined; // number / null / undefined / symbol → 原生定抛（已抛）
  }
  // number 家族：ToNumber
  let n: number;
  if (typeof v === "number") n = v;
  else if (typeof v === "string") n = Number(v);
  else if (typeof v === "boolean") n = v ? 1 : 0;
  else if (v === null) n = 0;
  else if (v === undefined) n = NaN;
  else return undefined; // bigint / symbol → 原生定抛（已抛）
  const stored = taStoreNumber(name, n);
  return stored === undefined ? undefined : numLit(stored);
}

/** 整数 TA 的取值转换：ToIntegerOrInfinity（向零截断、NaN → 0）+ 模 2^n 回绕 */
function taStoreNumber(name: string, n: number): number | undefined {
  // 浮点家族：原样存（不向零截断——ToIntegerOrInfinity 只用于**整数** TA；
  // Float32 额外过 fround 舍入，与 V8 存值同口径）。
  if (name === "Float32Array") return Math.fround(n);
  if (name === "Float64Array") return n;
  // Bug 1076：Uint8ClampedArray 的转换是 **ToUint8Clamp**（ES2024 7.1.7）
  // ——「就近偶数」取整，**不先向零截断**（原生 new Uint8ClampedArray([1.5])[0]
  // === 2、new Uint8ClampedArray([3.5])[0] === 4）。此前先 Math.trunc 再钳位
  // ⇒ 折出自信的错值（1 / 3）。taClampUint8 自带 NaN / ±Infinity / 0 / 255
  // 边界处理 ⇒ 直接吃**未截断**的 n。
  if (name === "Uint8ClampedArray") return taClampUint8(n);
  const trunc = Number.isFinite(n) ? Math.trunc(n) : n;
  if (Number.isNaN(trunc)) return 0;
  switch (name) {
    case "Int8Array":
      return taWrapSigned(trunc, 8);
    case "Uint8Array":
      return taWrapUnsigned(trunc, 8);
    case "Int16Array":
      return taWrapSigned(trunc, 16);
    case "Uint16Array":
      return taWrapUnsigned(trunc, 16);
    case "Int32Array":
      return taWrapSigned(trunc, 32);
    case "Uint32Array":
      return taWrapUnsigned(trunc, 32);
    default:
      return undefined;
  }
}

function taWrapUnsigned(v: number, bits: number): number {
  if (!Number.isFinite(v)) return 0;
  const mod = 2 ** bits;
  return ((v % mod) + mod) % mod;
}

function taWrapSigned(v: number, bits: number): number {
  const u = taWrapUnsigned(v, bits);
  const half = 2 ** (bits - 1);
  return u >= half ? u - 2 ** bits : u;
}

/** ToUint8Clamp：NaN → 0；≤0 → 0；≥255 → 255；其余四舍五入（偶数优先） */
function taClampUint8(v: number): number {
  if (Number.isNaN(v)) return 0;
  if (v <= 0) return 0;
  if (v >= 255) return 255;
  const f = Math.floor(v);
  const diff = v - f;
  if (diff > 0.5) return f + 1;
  if (diff < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

/** bigint 家族的取值转换：模 2^64 回绕（BigInt64 有符号 / BigUint64 无符号） */
function taStoreBigInt(name: string, v: bigint): bigint {
  if (name === "BigInt64Array") return BigInt.asIntN(64, v);
  if (name === "BigUint64Array") return BigInt.asUintN(64, v);
  return v;
}

/**
 * Bug 131：TypedArray 构造源逐项元素转换（tuple 逐元素；arr 检查单代表
 * 元素域——bigint prim 域 → 定抛、unknown → may）。.of/.from/构造共用。
 */
function enforceTaItemConversion(name: string, items: Abs): void {
  const elem = typedArrayElementOf(name);
  if (elem === undefined) return;
  if (items.shape.k === "tuple") {
    for (const el of items.shape.elements) enforceTaItem(el, elem);
    return;
  }
  if (items.shape.k === "arr") {
    enforceTaItem(items.shape.element, elem);
  }
}

/**
 * Bug 305：%TypedArray%.prototype.set 的**源元素逐项转换**判定（number 域
 * ToNumber / bigint 域 ToBigInt）——与构造器 / from / of 同一口径
 * （enforceTaItem / enforceTaItemConversion）。原生 %TypedArray%.prototype.set
 * 对每个源元素做**目标元素类型**的转换（node 实测：new Uint8Array(2).set([1n])
 * → TypeError；new BigInt64Array(2).set([1]) → TypeError；set([true]) /
 * set(["2"]) 合法）。源形态：
 * - tuple：逐元素；
 * - arr：元素域代表（bigint prim 域 → 定抛、unknown → may）；
 * - string prim：bigint 域**逐字符** StringToBigInt（坏字符 → SyntaxError；
 *   node 实测 new BigInt64Array(2).set("ab") → SyntaxError）；number 域
 *   ToNumber(字符) 恒 NaN→0 不抛（不判）；
 * - TA 源：元素已是目标内容类型（Bug 304 先校验一致）→ 无转换面；
 * - 其余（闭对象/open obj/any…）：元素不可判 → 不记（值域 imprecision）。
 */
export function enforceTaSetItemConversion(name: string, src: Abs): void {
  const elem = typedArrayElementOf(name);
  if (elem === undefined) return;
  const k = src.shape.k;
  if (k === "tuple" || k === "arr") {
    enforceTaItemConversion(name, src);
    return;
  }
  if (elem === "bigint" && k === "prim" && (src.shape as { type?: string }).type === "string") {
    const r = litValue(src);
    if (r.ok && typeof r.value === "string") {
      for (const ch of r.value) enforceTaBigIntItem(strLit(ch));
      return;
    }
    // 抽象 string prim：字符可判性未知 → may SyntaxError（enforceTaBigIntItem 口径）
    enforceTaBigIntItem(src);
  }
}

/** Bug 27：可能取 null/undefined 的抽象实参（ToObject 定抛面）——any/unknown
 * （nullish 字面量挂 k:"unknown"+lit，由 isNullishLit 定抛分支处理）/含
 * 可能 nullish 臂的 sum；prim（非 nullish 值域）/obj/tuple/arr/fn/brand 恒非。 */
export function mayBeNullishOperand(a: Abs | undefined): boolean {
  if (!a || isNullishLit(a)) return false;
  const k = a.shape.k;
  if (k === "any" || k === "unknown") return true;
  if (k === "sum") {
    return (a.shape as { k: "sum"; members: Abs[] }).members.some(mayBeNullishOperand);
  }
  return false;
}

/**
 * Bug 28：set-like `.size` 槽的 ToNumber 分类（GetSetRecord 第一读）。
 * ok = 数值可折（number/string/bool 字面量、null→0、抽象 bool）；
 * nan = NaN 定抛（undefined 字面量、NaN、不可解析 string 字面量）；
 * type = ToNumber 定抛 TypeError（symbol/bigint 形态）；
 * may = 抽象 number/string（可能 NaN）/对象强转路径不可判。
 * 注意 nullish 字面量挂 k:"unknown"+lit（isNullishLit 同口径）：
 * ToNumber(null)=0 合法、ToNumber(undefined)=NaN 定抛。
 */
function classifySetArgSizeNumber(v: Abs): "ok" | "nan" | "type" | "may" {
  if (isNullishLit(v)) {
    // isNullishLit 保证 lit term；此处显式收窄仅为类型（行为不变）
    const t = v.term;
    return t?.op === "lit" && t.value === null ? "ok" : "nan";
  }
  const s = v.shape;
  if (s.k === "prim") {
    if (s.type === "symbol") return "type"; // shape-first：symbol 恒无 lit term
    const r = litValue(v);
    if (!r.ok) {
      // 抽象 prim：bool 恒 0/1；抽象 number 可能 NaN、string 可能不可解析
      return s.type === "boolean" ? "ok" : "may";
    }
    const val = r.value;
    if (typeof val === "bigint") return "type"; // ToNumber(bigint) 原生 TypeError
    return Number.isNaN(Number(val)) ? "nan" : "ok"; // number/string/bool 折算
  }
  return "may"; // obj/tuple/arr/fn/brand/sum/any/unknown：valueOf 路径不可判
}

/**
 * Bug 28：ES2025 Set 方法实参的 GetSetRecord 校验（union/intersection/
 * difference/symmetricDifference/isSubsetOf/isSupersetOf/isDisjointFrom
 * 共用，node 实测）。原生三读：① 非对象 → "argument must be an object"
 * TypeError；② ToNumber(arg.size) 为 NaN 或 ToNumber 抛（symbol/bigint）
 * → TypeError；③ arg.has / arg.keys 非 callable → TypeError。Set/Map
 * brand 天然合法；tuple/arr/闭 obj 无 size 槽 → 定抛（.size 读取
 * undefined → NaN）；闭 obj 带 size 槽 → 逐槽三读（数值 size + 可调用
 * has/keys 全过才放行——duck-typed set-like 原生合法）；open obj/fn/
 * 其他 brand/any/unknown/sum/eff → may（可能有数值 size + 可调用槽，
 * 如自定义 set-like 类实例）。
 */
export function enforceSetMethodArg(a: Abs | undefined, method: string): void {
  const what = `Set.prototype.${method} argument`;
  if (!a || isNullishLit(a) || a.shape.k === "prim") {
    throw new NudoThrow(errorTypeAbs("TypeError")); // 缺省/nullish/prim：非对象
  }
  const k = a.shape.k;
  if (k === "tuple" || k === "arr") {
    throw new NudoThrow(errorTypeAbs("TypeError")); // .size 读取 undefined → NaN
  }
  // Set/Map brand：数值 size + 可调用 has/keys 由构造保证 → 全定合法
  if (isSetAbs(a) || isMapAbs(a)) return;
  if (k === "obj") {
    const s = a.shape as Extract<Abs["shape"], { k: "obj" }>;
    if (s.open === true || s.index) {
      recordMayThrow({
        kind: "TypeError",
        cause: `${what} .size may be NaN / .has .keys may not be callable (open object)`,
      });
      return;
    }
    const sizeSlot = getSlot(s.slots, "size");
    if (!sizeSlot) throw new NudoThrow(errorTypeAbs("TypeError")); // 无 size 槽 → NaN
    if (sizeSlot.optional) {
      recordMayThrow({ kind: "TypeError", cause: `${what} .size may be absent (NaN)` });
    } else {
      const c = classifySetArgSizeNumber(sizeSlot.value);
      if (c === "nan" || c === "type") throw new NudoThrow(errorTypeAbs("TypeError"));
      if (c === "may") {
        recordMayThrow({ kind: "TypeError", cause: `${what} .size may be NaN` });
      }
    }
    for (const name of ["has", "keys"] as const) {
      const slot = getSlot(s.slots, name);
      if (!slot) throw new NudoThrow(errorTypeAbs("TypeError")); // undefined 非 callable
      if (slot.optional) {
        recordMayThrow({ kind: "TypeError", cause: `${what} .${name} may not be callable` });
        continue;
      }
      validateCallableArg(slot.value, `${what} .${name} may not be callable`);
    }
    return;
  }
  // fn/brand(非 Set/Map)/any/unknown/sum/eff：set-like 可能（不可判）→ may
  if (mayCoerceThrowOperand(a) || k === "eff") {
    recordMayThrow({
      kind: "TypeError",
      cause: `${what} .size may be NaN / .has .keys may not be callable`,
    });
  }
}

/**
 * Bug 27：ToBigInt 单项校验（bigint 域 of 的逐项面，与 evalBigIntStatic 的
 * value 档同口径）：bigint/boolean 字面量合法；number/symbol/nullish 字面量
 * 与 symbol prim → 定抛 TypeError；string 字面量 StringToBigInt（非法 →
 * SyntaxError）；prim number → may TypeError、prim string → may SyntaxError；
 * 闭对象无 valueOf/toString 自有槽 → ToPrimitive 恒 "[object Object]" →
 * 定抛 SyntaxError；其余（any/带强转槽 obj/fn/brand/sum/tuple…）→ may。
 */
function enforceTaBigIntItem(it: Abs): void {
  if (it.term?.op === "lit") {
    const v = it.term.value;
    if (typeof v === "bigint" || typeof v === "boolean") return; // ToBigInt 全定
    if (typeof v === "number" || typeof v === "symbol" || v === null || v === undefined) {
      throw new NudoThrow(errorTypeAbs("TypeError"));
    }
    if (typeof v === "string") {
      try {
        BigInt(v);
      } catch {
        throw new NudoThrow(errorTypeAbs("SyntaxError"));
      }
    }
    return; // 其余对象字面量：ToPrimitive 良性惯例 → 下方保守面不重复记
  }
  if (isSymbolAbs(it)) throw new NudoThrow(errorTypeAbs("TypeError"));
  if (it.shape.k === "prim") {
    const t = (it.shape as { type?: string }).type;
    if (t === "number") {
      recordMayThrow({ kind: "TypeError", cause: "TypedArray.of item ToBigInt(Number) may throw" });
    } else if (t === "string") {
      recordMayThrow({ kind: "SyntaxError", cause: "TypedArray.of item StringToBigInt may throw" });
    }
    return; // bigint/boolean prim：ToBigInt 全定
  }
  if (
    it.shape.k === "obj" &&
    (it.shape as { open?: boolean }).open !== true &&
    !getSlot((it.shape as { slots: Record<string, { value: Abs }> }).slots, "valueOf") &&
    !getSlot((it.shape as { slots: Record<string, { value: Abs }> }).slots, "toString")
  ) {
    throw new NudoThrow(errorTypeAbs("SyntaxError"));
  }
  recordMayThrow({ kind: "TypeError", cause: "TypedArray.of item ToBigInt may throw (Symbol/Number via ToPrimitive)" });
  recordMayThrow({ kind: "SyntaxError", cause: "TypedArray.of item StringToBigInt may throw" });
}

/**
 * %TypedArray%.from 的字面量源元素提取（长度已知时）：
 * - 闭元组：逐元素（hole 位按迭代器 Get 语义产出 undefined）；
 * - 字面量字符串：按 code point 产出字符；其余 prim（非 string/非 nullish）
 *   ToObject 后无可迭代面、无 length ⇒ 空序列；
 * - Set / Map：条目表基数确切时逐条产出（Map 产出 [k, v] 元组）；
 * - 内建可迭代 brand（URLSearchParams / boxed String / 精确 TA 等）与
 *   runtime bridge 给定的精确元素序列；
 * - 闭对象 array-like：自有 length 字面量且无访问器 / 无 @@iterator（迭代
 *   路径优先）⇒ 逐索引读槽（缺失 = undefined）。
 * 任一位不可判 / 抽象长度 / rest 元组 / open 对象 / 抽象 iterable ⇒
 * undefined（调用方保持长度未知的保守 brand）。
 */
function typedArrayFromKnownElements(items: Abs | undefined): Abs[] | undefined {
  if (!items) return undefined;
  const k = items.shape.k;
  if (k === "tuple") {
    if (items.shape.rest !== undefined) return undefined;
    const holes = items.shape.holes ?? [];
    return items.shape.elements.map((e, i) => (holes.includes(i) ? undefAbs() : e));
  }
  if (k === "prim") {
    const t = (items.shape as { type?: string }).type;
    if (t === "string") {
      const r = litValue(items);
      if (r.ok && typeof r.value === "string") return [...r.value].map((c) => strLit(c));
      return undefined;
    }
    // nullish 已在调用方定抛；其余原语 ToObject 后无可迭代面 / 无 length。
    return [];
  }
  if (isSetAbs(items)) {
    if (collectionExactLen(items) === undefined) return undefined;
    return [...setElementsAbs(items)];
  }
  if (isMapAbs(items)) {
    if (collectionExactLen(items) === undefined) return undefined;
    return [...mapEntriesAbs(items)];
  }
  if (k === "brand") {
    const exact =
      getRuntimeBridge().builtinExactIterableElems(items) ??
      getRuntimeBridge().iterableExactElements(items);
    return exact ? [...exact] : undefined;
  }
  if (k === "obj") {
    const os = items.shape as {
      slots?: Record<string, { value: Abs; optional?: boolean }>;
      open?: boolean;
      index?: unknown;
    };
    const slots = os.slots ?? {};
    // 迭代路径优先于 array-like；带 @@iterator 槽（可能是抽象/用户迭代器）
    // 或 open/index 对象 => 长度不可静态确定。
    if (Object.prototype.hasOwnProperty.call(slots, "@@iterator")) return undefined;
    if (os.open || os.index) return undefined;
    if (getRuntimeBridge().iterabilityKind(items) === "total") return undefined;
    if (lookupObjAccessor(items, "length")) return undefined;
    const lenSlot = getSlot(slots, "length");
    if (!lenSlot) return [];
    if (lenSlot.optional) return undefined;
    const lenAbs = lenSlot.value;
    if (isSymbolAbs(lenAbs) || isBigintPrimAbs(lenAbs)) throw new NudoThrow(errorTypeAbs("TypeError"));
    if (lenAbs.term?.op !== "lit") return undefined;
    const raw = lenAbs.term.value;
    if (typeof raw === "bigint") throw new NudoThrow(errorTypeAbs("TypeError"));
    if (raw === null || raw === undefined) return [];
    const num = Number(raw);
    const n = Number.isNaN(num) ? 0 : Math.min(Math.max(Math.trunc(num), 0), Number.MAX_SAFE_INTEGER);
    if (n > TUPLE_MATERIALIZE_CAP) return undefined;
    const out: Abs[] = [];
    for (let i = 0; i < n; i++) {
      if (lookupObjAccessor(items, String(i))) return undefined;
      out.push(slots[String(i)]?.value ?? undefAbs());
    }
    return out;
  }
  return undefined;
}

/**
 * %TypedArray%.from / .of 的结果 brand：元素个数 / 元素值域精确落地（与
 * makeTypedArrayAbs 同形：length / byteOffset / @@bufferByteLength 非枚举，
 * 数字索引槽装载转换后的字面量值或元素域）。values 由 known 源逐位产出，
 * 调用方已完成元素转换校验。
 */
function typedArrayBrandFromValues(
  name: string,
  elem: "number" | "bigint",
  values: Abs[],
): Abs {
  const slots: Record<string, { value: Abs; internal?: boolean }> = {
    byteOffset: { value: numLit(0) },
    length: { value: numLit(values.length) },
  };
  for (let i = 0; i < values.length; i++) {
    const converted = taItemValueAbs(name, elem, values[i]!);
    slots[String(i)] = {
      value:
        converted ?? abs({ k: "prim", type: elem }, undefined, undefined, "path"),
    };
  }
  const inner = objOf(slots);
  setPropFlags(inner, "length", { enumerable: false });
  setPropFlags(inner, "byteOffset", { enumerable: false });
  const bpe = TA_BYTES_PER_ELEMENT[name] ?? 1;
  slots["@@bufferByteLength"] = { internal: true, value: numLit(values.length * bpe) };
  setPropFlags(inner, "@@bufferByteLength", { enumerable: false });
  return abs({ k: "brand", name, shape: inner }, undefined, undefined, "path");
}

/**
 * Bug 27：%TypedArray%.from / .of 静态面（12 家族，TYPED_ARRAY_ELEMENT 键）：
 * - from：items 过 ToObject——null/undefined 字面量 → 定抛 TypeError（原生
 *   "object null is not iterable"）；可能 nullish 的抽象 → may TypeError。
 *   非可迭代非 array-like 对象（含 Symbol() 装箱、number prim）原生折空
 *   数组不抛——不做 iterable 校验（与 Map/Set ctor 口径不同）。元素转换
 *   （Bug 131）：无 mapper 检查源项、有 mapper 检查映射结果（原生 mapper
 *   先于转换）——tuple 逐项 / arr 单代表域 / 其余抽象源 may。
 *   mapFn IsCallable 前置校验 + tuple items 的 mapper 逐元素执行（Bug 37，
 *   validateCallableArg/applyCallbackValue 对齐 Array.from 口径）。
 * - of：逐项过元素转换——number 域 ToNumber（symbol/bigint → 定抛
 *   TypeError、抽象 may）；bigint 域 ToBigInt（enforceTaBigIntItem）。
 * 值域：元素域 brand（长度/内容不建模，$idx 走 TYPED_ARRAY_ELEMENT 投影）。
 */
export function evalTypedArrayStatic(
  name: string,
  method: string,
  args: Abs[],
): Abs | undefined {
  const elem = typedArrayElementOf(name);
  if (elem === undefined) return undefined;
  const brand = () => abs({ k: "brand", name, shape: objOf({}) }, undefined, undefined, "path");
  if (method === "from") {
    const items = args[0];
    if (items && isNullishLit(items)) throw new NudoThrow(errorTypeAbs("TypeError"));
    if (items && mayBeNullishOperand(items)) {
      recordMayThrow({ kind: "TypeError", cause: "TypedArray.from items ToObject may throw (null/undefined)" });
    }
    // Bug 37：? GetMethod(mapFn) 前置校验——对齐 Array.from（Bug 49）口径：
    // 原生 mapFn 先于任何元素映射过 IsCallable（空 items 也抛）。缺省/严格
    // undefined → 无 mapper；null/prim/闭 obj/tuple → 确定 TypeError；
    // any/unknown/open obj/含不可调用臂 sum → may TypeError
    validateCallableArg(args[1], "TypedArray.from mapFn may not be callable", {
      undefinedOk: true,
    });
    // 合法 mapper + 字面量元素（tuple items）：逐元素执行——副作用/体内
    // 抛错传播落地（对齐 Array.from 的 mapOne；元素转换与值域不建模，
    // brand 元素域投影同 Bug 27 口径）。抽象 items 元素未知，不执行。
    // isDefinitelyUndefinedArg：严格 undefined 字面量 ≡ 无 mapper（原生同，
    // validateCallableArg 的 undefinedOk 豁免同口径——不重蹈 Array.from
    // 对 undefined-lit mapper 误执行的覆辙）
    const mapFn = args[1];
    const hasMapper = !!mapFn && !isDefinitelyUndefinedArg(mapFn);
    // Bug 131：元素转换（原生 from：mapFn 结果再过 ToNumber/ToBigInt 入
    // 元素）——无 mapper 时检查源项；有 mapper 时检查映射结果（先 mapper
    // 后转换，Uint8Array.from([1n], () => 0) 原生不抛）。
    // 长度/元素可静态确定（闭元组 / 字面量字符串 / 精确 Set·Map / 精确
    // brand / 闭 array-like）：逐项映射 + 转换并按顺序落结果槽；抽象源
    // 保持长度未知的保守 brand。
    const knownEls = typedArrayFromKnownElements(items);
    if (knownEls !== undefined) {
      const values: Abs[] = [];
      for (let i = 0; i < knownEls.length; i++) {
        const v = hasMapper
          ? applyCallbackValue(
              mapFn,
              [knownEls[i]!, numLit(i)],
              emptyEnv(),
              pTrue,
              defaultLeakBudget,
              // Bug 128：第三实参 thisArg 透传（原生 %TypedArray%.from(items,
              // mapFn, thisArg)）——缺省会令回调 this 恒 undefined，合法
              // `this.k` 读取被记成必抛 TypeError（Array.from 同款已传）。
              args[2],
            )
          : knownEls[i]!;
        enforceTaItem(v, elem);
        values.push(v);
      }
      return typedArrayBrandFromValues(name, elem, values);
    }
    // 未知长度源（含 rest 元组）：保留既有校验面。
    if (hasMapper && items && items.shape.k === "tuple") {
      const els = (items.shape as { elements: Abs[] }).elements;
      for (let i = 0; i < els.length; i++) {
        enforceTaItem(
          applyCallbackValue(
            mapFn,
            [els[i]!, numLit(i)],
            emptyEnv(),
            pTrue,
            defaultLeakBudget,
            args[2],
          ),
          elem,
        );
      }
    } else if (items && (items.shape.k === "tuple" || items.shape.k === "arr")) {
      enforceTaItemConversion(name, items);
    } else if (hasMapper && items) {
      enforceTaItem(unknown, elem);
    }
    return brand();
  }
  if (method === "of") {
    // 单项执法与 from/enforceTaItemConversion 同源（Bug 131 注释）；
    // 实参序列即已知元素序列（长度 = args.length）⇒ 结果 length / 元素
    // 槽同样精确落地。
    for (const it of args) enforceTaItem(it, elem);
    return typedArrayBrandFromValues(name, elem, args);
  }
  return undefined;
}

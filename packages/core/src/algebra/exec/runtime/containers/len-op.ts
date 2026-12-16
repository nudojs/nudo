/**
 * 数组/字符串/成员 `.length` 实现（$len）——从 arr-index.ts 抽出为叶子。
 *
 * 仅类值 length 委托内层 $get（经 member-get-hook 由 member.ts 注册），
 * 断开 arr-index ↔ member 模块环；arr-index.ts / containers.ts 保持既有
 * $len 导出面（re-export）。
 */
import type { Abs } from "../../../abs.ts";
import { abs, litValue, numLit, unknown, isAbsLike } from "../../../abs.ts";
import { lit } from "../../../term.ts";
import { pTrue, ge } from "../../../pred.ts";
import { joinAbs, getSlot, type ObjShape } from "../../../objects.ts";
import { TYPED_ARRAY_ELEMENT } from "../../../builtins/shared.ts";
import { proxyPartsOf, proxyTrapOf } from "../../../state/match-iter.ts";
import {
  noteAnyMemberMayThrow,
  noteNullishMemberThrows,
  anyMemberResult,
} from "../../member-diag.ts";
import { errorTypeAbs } from "../../may-throw.ts";
import { collectSumMembers, settleSumMembers } from "../sum-parts.ts";
import { pushThrowExit } from "../../../state/exit-stacks.ts";
import { classNameOfValue } from "../../../class-mark.ts";
import { NudoThrow, undef, isOobUndef } from "../../../state/runtime-state.ts";
import { lenTermOf, tupleLenAbs } from "./tuple-view.ts";
import { brandLengthSlotValue } from "../members.ts";
import { accessorReadDomain } from "../../../accessors.ts";
import { getFnImpl } from "../../../abs-fn.ts";
import { $getForLen } from "./member-get-hook.ts";

/** 该 Abs 是否是「**确切的** undefined」（$len 的 undefined 臂：RegExp 匹配
 *  迭代器等）——shape 是 unknown 令牌 + term 是 lit undefined。 */
function isUndefinedLitAbs(a: Abs): boolean {
  return (
    a.shape.k === "unknown" &&
    a.term?.op === "lit" &&
    (a.term as { value?: unknown }).value === undefined
  );
}

/** 该成员**确定没有** .length 属性（原生读出 undefined，Bug 239）：
 *  - prim 且非 string（number/boolean/bigint/symbol）
 *  - 闭 obj 且无 length 槽
 *  其余（unknown/any/brand/open obj/sum）长度**不可知**——不并 undefined 臂
 *  （把「不可知」误当「确定无」会制造 L1 假红）。 */
function memberHasNoLength(m: Abs): boolean {
  const k = m.shape.k;
  if (k === "prim") return (m.shape as { type?: string }).type !== "string";
  if (k === "obj") {
    const s = m.shape as ObjShape;
    if (s.open) return false;
    return getSlot(s.slots, "length") === undefined;
  }
  return false;
}

/** 抽象长度：number + var term + pred ≥0（字符串/数组长度恒非负）。
 *  供 `new Array(len + 1)` 等消费（add 的 addPred 平移界 → ctor 证非负
 *  不再记 RangeError，issue #98）。 */
function abstractLen(a: Abs): Abs {
  // 长度项注册表在 tuple-view.ts（lenTermOf）：域共享接收者不 memo（#175
  // 残留修复——xs[0].length - xs[1].length 不假折 0），原绑定接收者跨读同
  // term（同一绑定同一值，sound）
  const t = lenTermOf(a);
  return abs({ k: "prim", type: "number" }, t, ge(t, lit(0)), "path");
}

/** 数组/字符串长度。opts.silent：可选链（a?.length）守卫臂——接收者已过
 *  $removeNullish，仅 any 不记 may-throw（Bug 3，与 $get 的 silent 同口径）。 */
export function $len(a: Abs, opts?: { silent?: boolean }): Abs {
  // DEC-006 B/C：形参/回调可能漏出 JS undefined（rest 未包 $arr、map 缺第 3 参）——
  // 非 Abs 入参 fail-closed unknown，禁止读 .shape 炸宿主 TypeError
  if (!isAbsLike(a)) {
    // Bug 9：transpile 泄漏的宿主函数（函数声明绑定等）——v.length 是宿主
    // 真值（首个默认值/rest 形参前的形参数），exact 折叠
    if (typeof a === "function") {
      return numLit((a as { length: number }).length);
    }
    return unknown;
  }
  // OOB 合成 undefined 接收者（下标读可能 miss 后的 .length）：引擎精度产物，
  // 不记 may-throw / 不硬抛；marker 透传（与 $get / $idx 同口径，issue #98）。
  if (isOobUndef(a)) return a;
  // Bug 3：nullish 接收者 .length 与 $get 同口径——记 throws 域并硬抛
  //（原生 null.length / undefined.length 定抛 TypeError，此前直落尾 unknown）
  if (noteNullishMemberThrows(a, "length", "property")) {
    throw new NudoThrow(errorTypeAbs("TypeError"));
  }
  // any 上的 .length：无约束成员（any ≠ unknown——不得报引擎债）；
  // 非可选链记 may-throw（Bug 3，与 $get 同口径——L2 gate 不再漏 .length）
  if (a?.shape?.k === "any") {
    if (!opts?.silent) noteAnyMemberMayThrow(a, "length", "property");
    return anyMemberResult();
  }
  if (a.shape.k === "tuple") {
    // rest 元组 `[A, ...B[]]` 的 length 是「前缀 + 任意条数」，不是前缀长度：
    // 精确折成 `elements.length` 会让 `restLen(x)` 报 1，而原生
    // `["a","b","c"].length === 3`。位置前缀之外的条数不可知 ⇒ number。
    if (a.shape.rest) return tupleLenAbs(a);
    return abs(
      { k: "prim", type: "number" },
      { op: "lit", value: a.shape.elements.length },
      pTrue,
      "exact",
    );
  }
  if (a.shape.k === "arr") {
    return abstractLen(a);
  }
  if (a.shape.k === "sum") {
    // 成员逐一求长：成员的建模抛（nullish 成员的 `.length` 原生定抛 TypeError）
    // 是 **throw 出口**——try/catch 可吸收、函数边界并入 throws；值只 join
    // 未抛成员，全成员都抛 ⇒ 确定抛。此前直接 map，一个成员抛就冒泡出 `$len`
    // ⇒ 另一条路径的长度值整个丢失（`n.length`（n: undefined | {a:1}）报
    // never + TypeError，原生有一半路径读出 undefined）。
    const members: Abs[] = [];
    const { parts: lens, thrown } = collectSumMembers(a.shape.members, (m) => {
      const l = $len(m, opts);
      members.push(m); // 只登记未抛成员（与 lens 同序对齐）
      return l;
    });
    // 空 sum / 全成员抛：收口折 unknown / 确定抛
    if (lens.length === 0) return settleSumMembers(lens, thrown);
    for (const t of thrown) pushThrowExit(t);
    // 全成员长度同字面量 → 折叠（fork join 后 a.length 常见场景）；
    // 否则 number（成员长度可能不同）
    const lits = lens.map(litValue);
    if (
      lits.length > 0 &&
      lits.every((v) => v.ok && lits[0]!.ok && Object.is(v.value, lits[0]!.value))
    ) {
      return lens[0]!;
    }
    // Bug 239：union 接收者读 .length 必须**保留各成员的长度**——某成员
    // 根本没有 .length（原生 (7).length → undefined）时，旧口径
    // `return abstractLen(a)` 把「无 length」当成「有 length」⇒ 恒 number
    // ⇒ L1 契约 `number()` 被判成立、零诊断的**假绿**。
    // 逐成员长度 join（同 $idx / $get 的 sum 分支口径）：确定「无 length」
    // 的成员贡献 undefined 臂；长度不可知（unknown/any/brand/open obj）
    // 的成员保持原值（不误并 undefined 臂 → 不制造假红）。
    const arms: Abs[] = [];
    let hasUndefArm = false;
    for (let i = 0; i < lens.length; i++) {
      const l = lens[i]!;
      if (memberHasNoLength(members[i]!)) {
        arms.push(undef()); // 原生：成员没有 length 属性 → 读出 undefined
        hasUndefArm = true;
        continue;
      }
      if (isUndefinedLitAbs(l)) {
        arms.push(l); // 长度**就是** undefined（exact）
        hasUndefArm = true;
        continue;
      }
      arms.push(l);
    }
    if (!hasUndefArm) return abstractLen(a);
    return arms.reduce((x, y) => joinAbs(x, y));
  }
  // Bug 56：Arguments brand → tuple 内层长度（arguments.length 精确）
  if (a.shape.k === "brand" && a.shape.name === "Arguments") {
    return $len(a.shape.shape, opts);
  }
  // Bug 57：Proxy——长度读即 get("length")：无陷阱回退靶长度；陷阱存在
  //（可判定/不可判）时值域不可信 → 抽象 number（sound）
  if (a.shape.k === "brand" && a.shape.name === "Proxy") {
    const parts = proxyPartsOf(a);
    if (parts) {
      if (proxyTrapOf(parts.handler, "get").k === "absent") {
        return $len(parts.target, opts);
      }
      return abstractLen(a);
    }
  }
  // Bug 9：函数值 length（f.length = 首个默认值/rest 形参前的形参数）。
  // impl.length 静态已知（宿主函数 v.length / 全 Identifier 形参）→ exact；
  // 否则（默认值/嵌套默认模式不可判）保守 number≥0（与抽象数组同口径）。
  if (a.shape.k === "fn") {
    const implLen = getFnImpl(a)?.length;
    if (typeof implLen === "number") {
      return numLit(implLen);
    }
    return abstractLen(a);
  }
  const svR = litValue(a);
  const sv = svR.ok && typeof svR.value === "string" ? svR.value : undefined;
  if (typeof sv === "string") {
    return abs(
      { k: "prim", type: "number" },
      { op: "lit", value: sv.length },
      pTrue,
      "exact",
    );
  }
  // obj 自有 length 槽（Bug 34：$tpl 模板对象的 quasis 数；也覆盖
  // {length: n} 字面量）——成员读取语义，闭槽精确
  if (a.shape.k === "obj") {
    // Bug 127：自有 `get length()` 的真值住访问器侧表（槽里只有
    // transpile 落的 `$lit(void 0)` 占位；defineProperty 形态甚至无槽）——
    // 裸读槽会把 length 折精确 undefined、getter 副作用整体丢失。
    // Array.from 的 array-like 臂已走同一读法（accessorReadDomain）。
    const accLen = accessorReadDomain(a, "length");
    if (accLen !== undefined) return accLen;
    const slot = getSlot(a.shape.slots, "length");
    if (slot && !slot.optional) return slot.value;
  }
  // 抽象 string prim（含模板串、拼接结果）：内容未知但 .length 恒为 number。
  // 此前落到末尾 unknown —— `String(x).length` / `${x}.length` 被污染成
  // unknown 并误报 nudo:unknown-inference（类型上不可能不是 number）。
  if (a.shape.k === "prim" && a.shape.type === "string") {
    return abstractLen(a);
  }
  // String 包装对象（Object('ab') / new String）：内层 length 槽
  if (a.shape.k === "brand" && a.shape.name === "String") {
    const inner = a.shape.shape;
    if (inner.shape.k === "obj") {
      const lenSlot = inner.shape.slots["length"];
      if (lenSlot && !lenSlot.optional) return lenSlot.value;
    }
  }
  // Bug 38：TypedArray brand 的 length 槽（makeTypedArrayAbs 数字形态入槽，
  // 非可枚举自有数据属性——.length 编译为 $len，不经 $get 品牌槽路径）；
  // iterable/buffer 形态无槽沿尾 unknown（长度不建模口径）
  if (
    a.shape.k === "brand" &&
    TYPED_ARRAY_ELEMENT[(a.shape as { name?: string }).name ?? ""] !== undefined
  ) {
    const inner = (a.shape as { shape: Abs }).shape;
    if (inner.shape.k === "obj") {
      const lenSlot = getSlot((inner.shape as { slots: Record<string, { value: Abs; optional?: boolean }> }).slots, "length");
      if (lenSlot && !lenSlot.optional) return lenSlot.value;
    }
  }
  // RegExpStringIterator（matchAll 结果）：无 length 属性 → undefined
  if (a.shape.k === "brand" && a.shape.name === "RegExpMatchIterator") {
    return undef();
  }
  // P2b：类值 length = 构造器元数——委托 $get 品牌面一处口径（自有静态
  // length 槽 → 静态访问器 → 链上恰名 length 的静态方法/祖先槽 → 元数
  // （transpile ctorLength 通道，隐式 ctor 恒 0；未记录 → unknown 不假 0））。
  // `.length` 成员读编译为 $len（TypedArray 槽同款注释位），计算键
  // C["length"] 直接走 $get 同臂；内建构造器 brand（Array 等）无注册
  // spec → unknown（与改前 $len 尾 unknown 同值）。
  if (a.shape.k === "brand" && classNameOfValue(a as object) === a.shape.name) {
    return $getForLen(a, "length", opts);
  }
  // 族 58 · Bug 5：任意 brand 的 "length" 槽——env 声明面建模的槽（如
  // Buffer 实例的 length）此前不可读（core 的 $len 只认 String / TypedArray
  // 家族 / Arguments / Proxy，其余 brand 一律折 unknown ⇒ buf.length 拿不到）。
  // 口径：只认内层 obj 的**非可选** "length" 槽（无槽的 brand 沿尾 unknown；
  // 可选槽沿既有 unknown 口径）——判定由 exec/runtime/members.ts 的
  // brandLengthSlotValue 单一事实源给出（与 $get 品牌内层槽读同口径 ⇒
  // `buf.length` 与 `buf["length"]` 一致）。
  const brandLen = brandLengthSlotValue(a);
  if (brandLen !== undefined) return brandLen;
  return unknown;
}

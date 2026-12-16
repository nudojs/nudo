/**
 * Object 静态面原型族：create / getPrototypeOf / setPrototypeOf。
 *
 * Invariants:
 * - create：null 原型走 nullProto 标记；Abs 对象原型进 protoTable；第二实参
 *   propertiesObject 逐可枚举键过 ToPropertyDescriptor 安装自有属性（Bug
 *   32/23/323/324）；proto 自身字段经 inheritedProtoSlots 镜像（Bug 275）。
 * - getPrototypeOf：Proxy 陷阱优先（Bug 124）；运行期换原型读 replacedProto；
 *   缺省走 protoOfRecv；symbol prim 接收者定抛（Bug 76）。
 * - setPrototypeOf：Proto 为 prim/缺参定抛；Proxy 陷阱优先；不可扩展目标
 *   经 protoChangeAllowed 判定（由 methods.ts 注入，Reflect/Object 单一事实
 *   源，避免本模块反向导入 methods.ts 造成环）。
 */

import type { Abs } from "../../abs.ts";
import { abs, litValue, unknown } from "../../abs.ts";
import { markNullProtoObj, setProtoAbs } from "../../objects.ts";
import { NudoThrow } from "../../diagnostics/nudo-throw.ts";
import { errorTypeAbs, recordMayThrow } from "../../diagnostics/may-throw.ts";
import { markDomainShared } from "../../len-sharing.ts";
import { getRuntimeBridge } from "../../state/runtime-bridge.ts";
import { isSymbolAbs } from "../symbol.ts";
import { protoOfRecv } from "../ctor.ts";
import { applyPropertyDescriptor, validateDescriptorObject } from "./descriptor.ts";
import { enumKeys, inheritedProtoSlots, noteRecvMayNullish } from "./eval-helpers.ts";

export function evalCreate(args: Abs[]): Abs | undefined {
  const a0 = args[0];
  // null 原型：空闭对象 + nullProto 标记（in 不回退 Object.prototype）。
  // create()/create(undefined)/prim 字面量 proto：原生 TypeError 硬抛
  if (a0 === undefined || (a0.term?.op === "lit" && a0.term.value === undefined)) {
    throw new NudoThrow(errorTypeAbs("TypeError"));
  }
  const protoVR = litValue(a0);
  const protoV = protoVR.ok ? protoVR.value : undefined;
  let base: Abs | undefined;
  let nullProto = false;
  // Bug 67 联动：Abs 对象原型进 protoTable（[[Prototype]] 事实）——
  // instanceof Object 的链终止判定（null 终止链不得折 true）与
  // gPo(super) 投影消费；宿主原始对象原型不收形，不入表
  let protoToRecord: Abs | undefined;
  if (protoV === null) {
    base = abs({ k: "obj", slots: {} }, undefined, undefined, "exact");
    nullProto = true;
  } else if (typeof protoV === "object") {
    // Bug 275：宿主字面量对象原型（protoV 可判）——镜像其 Abs 槽键
    base = abs({ k: "obj", slots: inheritedProtoSlots(a0) }, undefined, undefined, "path");
  } else if (a0.term?.op === "lit") {
    // number/string/bool/bigint/symbol 字面量 proto：原生 TypeError
    throw new NudoThrow(errorTypeAbs("TypeError"));
  } else if (a0.shape.k === "prim") {
    // Bug 33：shape 先于 lit 判定——prim 形态（symbol prim 无 lit 项，
    // Symbol() 产物；抽象 number/string/bool/bigint prim 同为非对象）→
    // 原生定抛（Object prototype may only be an Object or null）
    throw new NudoThrow(errorTypeAbs("TypeError"));
  } else if (a0.shape.k === "any" || a0.shape.k === "unknown" || a0.shape.k === "sum") {
    // 抽象 proto（any/unknown/含 prim 臂 union）→ may TypeError；值域
    // 保持 unknown（descriptors 不可装）
    recordMayThrow({ kind: "TypeError", cause: "Object.create proto must be an object or null" });
  } else {
    // Bug 41：obj/tuple/arr/fn/brand/eff proto——合法对象（ToObject 全
    // 定、下游 keys 家族恒 total 不再假 may-throw）。
    // Bug 275：动态继承**至少**在存在性面建模——proto 的自有槽键镜像为
    // inherited 槽（值 unknown），否则 shape 契约逐字段对账看不到原型链
    // 可达字段（门禁假红，与宿主 / TS / guard / zod / standard 相反）。
    // open 保持（缺槽读保守 unknown，兼容「不得折成 false」pin；keys
    // 家族走 obj 分支精确枚举自有槽——inherited 槽被枚举面剔除）。
    base = abs(
      { k: "obj", slots: inheritedProtoSlots(a0), open: true },
      undefined,
      undefined,
      "path",
    );
    protoToRecord = a0;
  }
  // Bug 32：第二实参 propertiesObject——逐（可枚举字符串键）描述符经
  // ToPropertyDescriptor + DefineOwnProperty 安装为**自有属性**（此前
  // 整体忽略：createDescNull 静默 undefined / obj-proto 变体假 unknown）。
  const props = args[1];
  // Bug 323：第二实参按**值**判定（规范「If properties is not undefined」）
  // ——实参槽缺席与**显式** `undefined` 同义（整步跳过：只建对象、不定义
  // 任何属性、不抛；node 实测 create(o) 与 create(o, undefined) 同为 OK）
  // ⇒ 此前「槽在 + 值是 undefined」被误判成必抛 TypeError（L2 假红 +
  // 返回值错折 never，与 1 参形态自相矛盾）；`null` 走 ToObject → 仍定抛。
  const propsValueIsUndefined =
    props !== undefined && props.term?.op === "lit" && props.term.value === undefined;
  if (props !== undefined && !propsValueIsUndefined) {
    if (!props || (props.term?.op === "lit" && props.term.value === null)) {
      throw new NudoThrow(errorTypeAbs("TypeError"));
    }
    if (props.shape.k === "any" || props.shape.k === "unknown" || props.shape.k === "sum") {
      recordMayThrow({
        kind: "TypeError",
        cause: "Object.create propertiesObject must be an object",
      });
    } else if (base !== undefined && props.shape.k === "obj") {
      const ps = props.shape as unknown as {
        slots: Record<string, { value: Abs }>;
        open?: boolean;
        index?: unknown;
      };
      // 原生只取自有**可枚举**键（EnumerableTrue 过滤；含 symbol 键——
      // 经 "@@X" 投影槽，Bug 117 标记随安装传递）
      for (const key of ps.open || ps.index ? [] : enumKeys(ps.slots, props, true)) {
        const slot = ps.slots[key]! as { value: Abs; symbolKey?: boolean };
        validateDescriptorObject(slot.value, "Object.create");
        base = applyPropertyDescriptor(
          base,
          key,
          slot.value,
          slot.symbolKey ? { symbolKey: true } : undefined,
        );
      }
    } else if (props.shape.k === "tuple") {
      // Bug 23：tuple props——下标槽即自有可枚举键（hole 位无键跳过），
      // 元素照 obj 臂逐一经 ToPropertyDescriptor（validateDescriptorObject
      // 单一分类：lit prim/nullish 定抛、抽象 may）+ 安装 "i"（原生
      // node 实测 [{}] 落键 "0"）
      const holes = (props.shape as { holes?: number[] }).holes ?? [];
      props.shape.elements.forEach((el, i) => {
        if (holes.includes(i)) return;
        validateDescriptorObject(el, "Object.create");
        if (base !== undefined) base = applyPropertyDescriptor(base, String(i), el);
      });
      // rest 元组：尾段元素同样逐一经 ToPropertyDescriptor（单代表元）；
      // 落键 "n".. 未知 ⇒ 基对象开放
      const propsRest = (props.shape as { rest?: Abs }).rest;
      if (propsRest !== undefined) {
        validateDescriptorObject(markDomainShared(propsRest), "Object.create");
        if (base !== undefined && base.shape.k === "obj") {
          base = abs({ ...base.shape, open: true }, base.term, base.pred, base.conf);
        }
      }
    } else if (props.term?.op === "lit" && typeof props.term.value === "string") {
      // Bug 23：字符串字面量 props——非空串装箱后 "0".."n-1" 全是单字符
      // string（非对象）→ ToPropertyDescriptor 定抛；空串零可枚举键，
      // 不抛不装
      if (props.term.value.length > 0) {
        throw new NudoThrow(errorTypeAbs("TypeError"));
      }
    } else if (
      (props.shape.k === "prim" &&
        (props.shape as { type?: string }).type === "string") ||
      props.shape.k === "arr"
    ) {
      // Bug 23：抽象 string（可能非空）与抽象数组（元素可能非对象）
      // props → may TypeError
      recordMayThrow({
        kind: "TypeError",
        cause: "Object.create propertiesObject must be an object",
      });
    }
    // 其余 prim propertiesObject（number/bool/bigint/symbol 字面量与
    // 抽象）：ToObject 装箱零可枚举自有键 → 无属性安装（node 实测
    // Object.create(null, 5/true/1n/Symbol()) 静默）；fn/brand 无字符
    // 串可枚举键槽同理
  }
  if (base !== undefined && nullProto) return markNullProtoObj(base);
  if (base !== undefined && protoToRecord !== undefined) {
    return setProtoAbs(base, protoToRecord);
  }
  return base; // 抽象 proto 臂：保守 unknown（值域与前一致）
}

export function evalGetPrototypeOf(args: Abs[]): Abs | undefined {
  const a0 = args[0];
  if (!a0) return unknown;
  if (a0.term?.op === "lit" && (a0.term.value === null || a0.term.value === undefined)) {
    throw new NudoThrow(errorTypeAbs("TypeError"));
  }
  // Bug 4：抽象接收者 may ToObject 抛（prim 装箱合法，note 的
  // any/unknown/sum 过滤保持可靠）——同 keys 口径
  noteRecvMayNullish(a0, "Object.getPrototypeOf receiver ToObject");
  // Bug 76：symbol prim 接收者（无 lit 项——Symbol() 调用产物）→ 宿主
  // ToObject 特例定抛（node 实测：Symbol.prototype [ @@toPrimitive ]
  // requires that 'this' be a Symbol）；number/string/boolean/bigint
  // 装箱合法（protoOfRecv 投影）
  if (isSymbolAbs(a0)) {
    throw new NudoThrow(errorTypeAbs("TypeError"));
  }
  // Bug 124：getPrototypeOf 陷阱优先——返回陷阱结果（Object/null，非对象
  // 非 null 字面量定抛 TypeError）；absent → protoOfRecv 靶原型
  {
    const trapR = getRuntimeBridge().proxyGetProtoTrap(a0!);
    if (trapR === "opaque") return unknown;
    if (trapR !== undefined) return trapR;
  }
  // 运行期换过原型（`.__proto__ = …` / setPrototypeOf）→ 换成的原型
  // （null → null 字面量）；否则 protoOfRecv 靶原型
  const replAbs = getRuntimeBridge().replacedProtoValueOf(a0);
  if (replAbs !== undefined) return replAbs;
  // 具体原型带 constructor 槽（.constructor.name 链可解）；不可判保持 unknown
  return protoOfRecv(a0);
}

export function evalSetPrototypeOf(
  args: Abs[],
  protoChangeAllowed: (t0: Abs, p0: Abs) => boolean,
): Abs | undefined {
  // Object.setPrototypeOf(o, proto) → 返回 o；proto 为 object/null 时改原型
  // （分析侧：null → nullProto 标记；object → open，继承读不折 exact）。
  // proto 为 primitive 或缺参：原生 TypeError 硬抛
  if (!args.length) {
    throw new NudoThrow(errorTypeAbs("TypeError"));
  }
  const t0 = args[0];
  const p0 = args[1];
  // 缺 proto 实参（args[1] 为 JS undefined）≡ proto=undefined → TypeError
  if (!t0 || !p0) {
    throw new NudoThrow(errorTypeAbs("TypeError"));
  }
  // Bug 27：target nullish 字面量 → RequireObjectCoercible 定抛（此前
  // 只验 proto 侧，null/undefined target 原样返回）。prim target 原生
  // **合法**（步骤「Type(O) 非 Object → 返回原值」，node 实测
  // setPrototypeOf(1, {}) → 1）——维持返回 t0。
  if (t0.term?.op === "lit" && (t0.term.value === null || t0.term.value === undefined)) {
    throw new NudoThrow(errorTypeAbs("TypeError"));
  }
  // 抽象 target（any/unknown/含 nullish 臂 union）may nullish → may TypeError
  noteRecvMayNullish(t0, "Object.setPrototypeOf target may be nullish (RequireObjectCoercible)");
  const pvR = litValue(p0);
  const pv = pvR.ok ? pvR.value : undefined;
  if (p0.term?.op === "lit" && (pv === undefined || (pv !== null && typeof pv !== "object"))) {
    throw new NudoThrow(errorTypeAbs("TypeError"));
  }
  // Bug 27：proto 为 prim 形态（symbol prim 无 lit 项；抽象
  // number/string/bool/bigint prim 同非对象）→ 定抛（Object prototype
  // may only be an Object or null）
  if (p0.shape.k === "prim") {
    throw new NudoThrow(errorTypeAbs("TypeError"));
  }
  // 抽象 proto（any/unknown/sum，无 lit 项——null-lit shape 是 unknown
  // 但已合法放行）→ may
  if (
    p0.term?.op !== "lit" &&
    (p0.shape.k === "any" || p0.shape.k === "unknown" || p0.shape.k === "sum")
  ) {
    recordMayThrow({ kind: "TypeError", cause: "Object.setPrototypeOf proto must be an object or null" });
  }
  // Bug 124：setPrototypeOf 陷阱优先（Object 口径）——falsy 字面量结果
  // 定抛 TypeError、truthy 返回 target（原型设定责任在陷阱，不落侧表）；
  // opaque handler 保守返回 target 不落标记
  {
    const trapR = getRuntimeBridge().proxyBooleanTrap(t0!, "setPrototypeOf", (t) => [t, p0]);
    if (trapR === "opaque") {
      recordMayThrow({ kind: "TypeError", cause: "Proxy setPrototypeOf trap may return falsy" });
      return t0;
    }
    if (trapR !== undefined) {
      if (trapR.term?.op === "lit" && trapR.term.value === false) {
        throw new NudoThrow(errorTypeAbs("TypeError"));
      }
      return t0;
    }
  }
  // Bug 120：不可扩展目标（freeze/seal/preventExtensions 标记）改原型
  // → TypeError（OrdinarySetPrototypeOf step 4）；SameValue 同原型豁免
  // 在先（step 3——frozen 重设同原型不抛）。判定与 Reflect.setPrototypeOf
  // 共享 protoChangeAllowed（Reflect 返 boolean、Object 抛——单一事实源）。
  if (!protoChangeAllowed(t0, p0)) {
    throw new NudoThrow(errorTypeAbs("TypeError"));
  }
  // brand 接收者的换原型记录（读取面据此切换继承面）走 $setProto 单一入口
  return getRuntimeBridge().$setProto(t0, p0);
}

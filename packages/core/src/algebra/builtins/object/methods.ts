/**
 * evalObjectMethod：Object.* 静态面大分派（create/keys/values/entries/
 * hasOwn/getPrototypeOf/setPrototypeOf/assign/is/freeze 族/defineProperty
 * 族/getOwnPropertyDescriptor(s)/getOwnPropertyNames/getOwnPropertySymbols/
 * fromEntries/groupBy）。
 *
 * 按域拆分（arm 模块仅向下依赖共享 helper，不反向导入本文件）：
 * - eval-helpers    共享 nullish 守卫 / 枚举键值投影 / 描述符槽段等
 * - keys-view       keys / values / entries / hasOwn / gOPN / gOPS
 * - integrity       freeze / seal / preventExtensions / isFrozen /
 *                   isSealed / isExtensible
 * - create-proto    create / getPrototypeOf / setPrototypeOf
 * - descriptor-ops  defineProperty / defineProperties / gOPDs / gOPD /
 *                   fromEntries
 * - group-by        groupBy
 *
 * methods.ts 保留 protoChangeAllowed（Reflect.setPrototypeOf 共享事实源）、
 * assign/is 臂与 switch 分派。
 *
 * Invariants:
 * - 枚举/读值/描述符机器复用 descriptor.ts 与 enum-entries.ts（单一实现不
 *   复制）；Error 家族判定经 error.ts facade（isErrorCtorName）。
 * - 抽象接收者 may-nullish 只记 throws 效果、值域不变（Bug 27/35/61）。
 * - create：null 原型走 nullProto 标记（in 不回退 Object.prototype）；
 *   Abs 对象原型进 protoTable（[[Prototype]] 事实，Bug 67）；第二实参
 *   propertiesObject 逐可枚举键过 ToPropertyDescriptor 安装自有属性
 *   （Bug 32/23/323/324）。
 * - Bug 291：freeze / seal 落键级标志＋ isFrozen / isSealed 平凡真判定；
 *   Bug 301：freeze / seal 对 Proxy 走陷阱；Bug 308：RegExp lastIndex；
 *   Bug 315：访问器描述符 {get, set}；Bug 326：键家族对键集不完备折
 *   partial；Bug 1075：gOPDs 含 symbol 键；Bug 1077：不可变原型置 null
 *   放行（protoChangeAllowed；置非 null 拒——Object 面抛 / Reflect 面 false）。
 * - 未建模方法 → undefined 走通用回退。
 */

import type { Abs } from "../../abs.ts";
import { boolLit, isExactLit } from "../../abs.ts";
import {
  getProtoAbs,
  isImmutableProtoAbs,
  isNullProtoObj,
  protoChainContains,
} from "../../objects.ts";
import { extStateOf } from "../invariants.ts";
import { objectProtoBrand } from "../ctor.ts";
import { boolPrim } from "../shared.ts";
import { performObjectAssign } from "./descriptor.ts";
import { evalCreate, evalGetPrototypeOf, evalSetPrototypeOf } from "./create-proto.ts";
import {
  evalEntries,
  evalGetOwnPropertyNames,
  evalGetOwnPropertySymbols,
  evalHasOwn,
  evalKeys,
  evalValues,
} from "./keys-view.ts";
import {
  evalFreeze,
  evalIsExtensible,
  evalIsFrozen,
  evalIsSealed,
  evalPreventExtensions,
  evalSeal,
} from "./integrity.ts";
import {
  evalDefineProperties,
  evalDefineProperty,
  evalFromEntries,
  evalGetOwnPropertyDescriptor,
  evalGetOwnPropertyDescriptors,
} from "./descriptor-ops.ts";
import { evalGroupBy } from "./group-by.ts";

/**
 * Bug 120：OrdinarySetPrototypeOf step 3+4（ES2024）——可扩展目标恒允许；
 * 不可扩展（freeze/seal/preventExtensions 侧表标记）目标仅 SameValue 同
 * 原型豁免：nullProto ↔ lit null / protoTable 同 Abs 身份 / 缺省原型 ↔
 * Object.prototype 单例。抽自 reflect.ts 的 Reflect.setPrototypeOf 判定块
 *（两入口同一事实源：Reflect 据此返 boolean、Object.setPrototypeOf 据此
 * 抛 TypeError；SameValue 检查先于 extensibility——frozen 重设同原型不抛，
 * eval-value-read-reflect.test.ts 已 pin）。
 */
export function protoChangeAllowed(t0: Abs, p0: Abs): boolean {
  // Bug 386 / 1077：不可变原型对象（Object.prototype）——[[SetPrototypeOf]]
  // 拒绝**非 null** 原型（原生：Object.setPrototypeOf 抛 TypeError: Immutable
  // prototype object 'Object.prototype' cannot have their prototype set；
  // Reflect 返 false）；**置 null 放行**——ES2024 10.4.1.2 的
  // Object.prototype.[[SetPrototypeOf]] 只在 V **非 null** 时抛，node v26
  // 实测 `Object.setPrototypeOf(Object.prototype, null)` 不抛（Object.prototype
  // 的 [[Prototype]] 本就是 null ⇒ 空操作）、`Reflect.setPrototypeOf(...)` 返
  // true。规范 + V8 一致：仅 Object.prototype 是不可变原型，其余内建原型可改。
  if (isImmutableProtoAbs(t0)) {
    return p0.term?.op === "lit" && p0.term.value === null;
  }
  // Bug 385：原型环——新原型的 [[Prototype]] 链上溯已含 t0 ⇒ 拒绝
  // （原生：Object.setPrototypeOf 抛 TypeError: Cyclic __proto__ value；
  // Reflect 返 false）。修前引擎**静默建出活原型环**（native 不存在该状态）。
  if (protoChainContains(p0, t0)) return false;
  if (extStateOf(t0) === undefined) return true;
  const curIsNull = isNullProtoObj(t0);
  const p0IsNull = p0.term?.op === "lit" && p0.term.value === null;
  if (curIsNull && p0IsNull) return true;
  if (curIsNull !== p0IsNull) return false; // 一侧 null 一侧对象：必不同
  if (getProtoAbs(t0) === p0) return true;
  if (getProtoAbs(t0) === undefined && p0 === objectProtoBrand()) return true;
  return false;
}

export function evalObjectMethod(name: string, args: Abs[]): Abs | undefined {
  switch (name) {
    case "create":
      return evalCreate(args);
    case "keys":
      return evalKeys(args);
    case "values":
      return evalValues(args);
    case "entries":
      return evalEntries(args);
    case "hasOwn":
      return evalHasOwn(args);
    case "getPrototypeOf":
      return evalGetPrototypeOf(args);
    case "setPrototypeOf":
      return evalSetPrototypeOf(args, protoChangeAllowed);
    case "assign": {
      // 单一实现（descriptor.ts 的 performObjectAssign）：obj/tuple/brand
      // 目标就地写（引用语义——别名与语句位可见）；prim/boxed 目标口径不变。
      return performObjectAssign(args);
    }
    case "is": {
      // SameValue：±0 区分、NaN 自等（与 -0 语义同族入口）
      const a0 = args[0];
      const a1 = args[1];
      if (a0 && a1 && isExactLit(a0) && isExactLit(a1)) {
        const va = (a0.term as { op: "lit"; value: unknown }).value;
        const vb = (a1.term as { op: "lit"; value: unknown }).value;
        return boolLit(Object.is(va, vb));
      }
      return boolPrim();
    }
    case "freeze":
      return evalFreeze(args);
    case "seal":
      return evalSeal(args);
    case "preventExtensions":
      return evalPreventExtensions(args);
    case "isFrozen":
      return evalIsFrozen(args);
    case "isSealed":
      return evalIsSealed(args);
    case "isExtensible":
      return evalIsExtensible(args);
    case "defineProperty":
      return evalDefineProperty(args);
    case "defineProperties":
      return evalDefineProperties(args);
    case "getOwnPropertyDescriptors":
      return evalGetOwnPropertyDescriptors(args);
    case "getOwnPropertyNames":
      return evalGetOwnPropertyNames(args);
    case "getOwnPropertySymbols":
      return evalGetOwnPropertySymbols(args);
    case "getOwnPropertyDescriptor":
      return evalGetOwnPropertyDescriptor(args);
    case "fromEntries":
      return evalFromEntries(args);
    case "groupBy":
      return evalGroupBy(args);
    default:
      return undefined;
  }
}

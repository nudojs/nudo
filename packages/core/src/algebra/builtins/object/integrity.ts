/**
 * Object 静态面完整性族：freeze / seal / preventExtensions / isFrozen /
 * isSealed / isExtensible。
 *
 * Invariants:
 * - Bug 291：freeze/seal 落**键级标志**（freeze ⇒ writable+configurable 假；
 *   seal ⇒ configurable 假）＋ isFrozen/isSealed 的平凡真判定（不可扩展 ∧
 *   每个自有属性不可配置 ∧（数据属性）不可写）。
 * - Bug 301：freeze/seal 对 Proxy 走陷阱（preventExtensions + 逐键
 *   defineProperty；falsy ⇒ TypeError）；preventExtensions/isExtensible 同
 *   源陷阱派发（Bug 124/284）。
 * - Bug 129：非空 TypedArray 的 freeze/seal 定抛；preventExtensions /
 *   isFrozen / isSealed 不抛。
 */

import type { Abs } from "../../abs.ts";
import { abs, boolLit, litValue, strLit } from "../../abs.ts";
import type { ObjShape } from "../../objects.ts";
import { NudoThrow } from "../../diagnostics/nudo-throw.ts";
import { errorTypeAbs, recordMayThrow } from "../../diagnostics/may-throw.ts";
import { lookupObjAccessor } from "../../accessors.ts";
import { isExternallySourced } from "../../key/instance-id.ts";
import { boolPrim, isPrimLike } from "../shared.ts";
import { getRuntimeBridge } from "../../state/runtime-bridge.ts";
import { classInstanceInnerOf } from "../../state/class-registry.ts";
import { getPropFlags, markExtState, extStateOf, setPropFlags } from "../invariants.ts";
import { noteHeapWrite } from "../../state/heap-barrier.ts";
import { proxyPartsOf, proxyTrapOf } from "../../state/match-iter.ts";
import { proxyOwnKeysTrapKeys, proxyTargetOwnStringKeys } from "./descriptor.ts";
import { taSetIntegrityGuard } from "./eval-helpers.ts";

/** Bug 291/301：Proxy 判定（brand 名为 "Proxy"） */
function isProxyAbs(o: Abs): boolean {
  return o.shape.k === "brand" && (o.shape as { name?: string }).name === "Proxy";
}

/**
 * Bug 291：不变性（freeze / seal）作用时的**自有键**集合 + 标志落点。
 * - obj：槽表键（internal 私有槽剔除——非自有属性）
 * - tuple：下标键（+ "length"）
 * - fn：函数自身槽（expando）
 * - brand（用户类实例）：内层 obj 的槽（类字段）；标志记在 **brand** 上
 * 键集不可判（开放 obj / 抽象接收者）→ undefined（不逐键落地标志）。
 */
function integrityOwnKeys(o: Abs): { target: Abs; keys: string[] } | undefined {
  const s = o.shape;
  if (s.k === "obj") {
    const os = s as { slots: Record<string, { internal?: boolean }>; open?: boolean };
    if (os.open) return undefined;
    return {
      target: o,
      keys: Object.keys(os.slots).filter((k) => os.slots[k]?.internal !== true),
    };
  }
  if (s.k === "tuple") {
    // rest 元组：尾段键（"n"..）不可枚举 ⇒ 键集不可判
    if ((s as { rest?: Abs }).rest !== undefined) return undefined;
    const holes = (s as { holes?: number[] }).holes ?? [];
    const keys = (s as { elements: Abs[] }).elements
      .map((_, i) => String(i))
      .filter((k) => !holes.includes(Number(k)));
    keys.push("length");
    return { target: o, keys };
  }
  if (s.k === "fn") {
    const slots = (s as { slots?: Record<string, unknown> }).slots;
    return { target: o, keys: slots ? Object.keys(slots) : [] };
  }
  if (s.k === "brand") {
    const inner = classInstanceInnerOf(o);
    if (!inner) return undefined;
    const islots = (inner.shape as ObjShape).slots as Record<string, { internal?: boolean }>;
    return {
      target: o,
      keys: Object.keys(islots).filter((k) => islots[k]?.internal !== true),
    };
  }
  return undefined;
}

/**
 * Bug 291：键级不变性标志落地——Object.freeze 把每个自有键的 writable /
 * configurable 置 false；Object.seal 只置 configurable false（writable /
 * enumerable 保持）。
 */
function applyIntegrityFlags(o: Abs, level: "frozen" | "sealed"): void {
  const t = integrityOwnKeys(o);
  if (!t) return;
  for (const key of t.keys) {
    const prev = getPropFlags(t.target)?.get(key);
    setPropFlags(t.target, key, {
      writable: level === "frozen" ? false : prev?.writable,
      enumerable: prev?.enumerable,
      configurable: false,
    });
  }
}

/** 该自有键是**数据**属性（非访问器）——访问器无 [[Writable]]，不阻碍 frozen */
function isDataProperty(o: Abs, key: string): boolean {
  const s = o.shape;
  if (s.k === "obj") return !lookupObjAccessor(o, key);
  if (s.k === "brand") {
    const inner = classInstanceInnerOf(o);
    return inner ? !lookupObjAccessor(inner, key) : true;
  }
  return true; // tuple / fn：槽即数据属性
}

/**
 * Bug 291：isFrozen / isSealed 判定（ES2024 §7.3.15/16 + node v26 实测）。
 */
function integrityTruth(t: Abs, wantFrozen: boolean): boolean | undefined {
  const st = extStateOf(t);
  if (wantFrozen ? st === "frozen" : st === "sealed" || st === "frozen") return true;
  // extState 的 `undefined` 语义是「**没有证据**」，不是「可扩展」：只有
  // 本次求值新建的对象（有创建事件）才能确定除显式 freeze/seal/
  // preventExtensions 外没有被动过可扩展性；入口参数 / 宿主对象可能原本
  // 就冻结或密封 ⇒ 折 definite false 是 wrong-definite（原生取决于调用方
  // 传入的对象）。不可判返回 undefined，调用方发 boolean 域。
  if (st === undefined) return extensibilityKnown(t) ? false : undefined;
  const own = integrityOwnKeys(t);
  // 自有键集不完备（open 对象）⇒ 键级判据不可判，同样不得折 definite false。
  if (!own) return undefined;
  for (const key of own.keys) {
    const flags = getPropFlags(own.target)?.get(key);
    if (flags?.configurable !== false) return false;
    if (wantFrozen && isDataProperty(t, key) && flags?.writable !== false) return false;
  }
  return true;
}

/**
 * 可扩展性是否可判定：**除外部来源对象外**都可判定。函数值例外：引擎里的
 * 函数值只来自源码定义或宿主内建（原生恒可扩展；显式 freeze 落 extState）。
 */
function extensibilityKnown(t: Abs): boolean {
  if (t.shape.k === "fn") return true;
  if (t.shape.k === "any" || t.shape.k === "unknown") return false;
  return !isExternallySourced(t);
}

/**
 * Bug 301：Proxy 的 freeze / seal 陷阱派发（原生 SetIntegrityLevel,
 * ES2024 10.4.6）：先 [[PreventExtensions]]（preventExtensions 陷阱），
 * 再对每个自有键 [[DefineOwnProperty]]（defineProperty 陷阱，描述符带
 * 当前 writable / enumerable + configurable:false）；任一陷阱返回 falsy ⇒
 * TypeError。
 */
function proxySetIntegrity(o: Abs, level: "frozen" | "sealed"): void {
  const pe = getRuntimeBridge().proxyBooleanTrap(o, "preventExtensions", (t) => [t]);
  if (pe === "opaque") {
    recordMayThrow({ kind: "TypeError", cause: "Proxy preventExtensions trap result unknown" });
    return;
  }
  if (pe !== undefined && pe.term?.op === "lit" && pe.term.value === false) {
    throw new NudoThrow(errorTypeAbs("TypeError"));
  }
  const outcome = proxyOwnKeysTrapKeys(o);
  let target: Abs | undefined;
  let keys: string[] | undefined;
  if (outcome.k === "keys") {
    target = outcome.target;
    keys = outcome.keys.map((k) => {
      const kv = litValue(k);
      return kv.ok ? String(kv.value) : "";
    });
  } else if (outcome.k === "absent") {
    target = outcome.target;
    keys = target ? proxyTargetOwnStringKeys(target) : undefined;
  }
  if (keys === undefined) {
    recordMayThrow({ kind: "TypeError", cause: "Proxy own keys unknown" });
    return;
  }
  for (const key of keys) {
    const cur = target ? getPropFlags(target)?.get(key) : undefined;
    const desc = abs(
      {
        k: "obj",
        slots: {
          writable: { value: boolLit(level === "frozen" ? false : cur?.writable !== false) },
          enumerable: { value: boolLit(cur?.enumerable !== false) },
          configurable: { value: boolLit(false) },
        },
      },
      undefined,
      undefined,
      "exact",
    );
    const dp = getRuntimeBridge().proxyBooleanTrap(o, "defineProperty", (t) => [t, strLit(key), desc]);
    if (dp === "opaque") {
      recordMayThrow({ kind: "TypeError", cause: "Proxy defineProperty trap result unknown" });
      continue;
    }
    if (dp !== undefined && dp.term?.op === "lit" && dp.term.value === false) {
      throw new NudoThrow(errorTypeAbs("TypeError"));
    }
  }
}

/**
 * Bug 284：Proxy 的 [[IsExtensible]]（ES2024 10.5.4）——陷阱缺席 ⇒ 回退
 * 靶的 [[IsExtensible]]；陷阱结果与靶的实际可扩展性不一致 ⇒ TypeError。
 */
function proxyIsExtensible(o: Abs): Abs | undefined {
  const parts = proxyPartsOf(o);
  if (!parts) return undefined; // 无 Proxy 侧表 ⇒ 落通用口径
  const targetExtensible =
    extStateOf(parts.target) === undefined &&
    !(
      extStateOf(o) !== undefined &&
      proxyTrapOf(parts.handler, "preventExtensions").k === "absent"
    );
  const trap = proxyTrapOf(parts.handler, "isExtensible");
  if (trap.k === "absent") return boolLit(targetExtensible); // 规范 step 4：回退靶语义
  if (trap.k === "dead") throw new NudoThrow(errorTypeAbs("TypeError"));
  if (trap.k === "opaque") {
    recordMayThrow({ kind: "TypeError", cause: "Proxy isExtensible trap result unknown" });
    return boolPrim();
  }
  const r = getRuntimeBridge().$call(trap.fn, [parts.target], parts.handler);
  const rv = litValue(r);
  if (!rv.ok) {
    // 抽象结果：ToBoolean 不可判 ⇒ 不变量不可判（may）⇒ 保守 boolean 域
    recordMayThrow({ kind: "TypeError", cause: "Proxy isExtensible trap result is abstract" });
    return boolPrim();
  }
  const trapExtensible = Boolean(rv.value);
  if (trapExtensible !== targetExtensible) {
    throw new NudoThrow(errorTypeAbs("TypeError"));
  }
  return boolLit(trapExtensible);
}

export function evalFreeze(args: Abs[]): Abs | undefined {
  const a0 = args[0];
  // Bug 129：非空 TypedArray 冻结定抛（SetIntegrityLevel 对整数索引
  // 异质对象不可行——「Cannot freeze array buffer views with elements」）
  if (a0) {
    noteHeapWrite(a0);
    taSetIntegrityGuard(a0, "freeze");
    // Bug 301：Proxy 走陷阱派发（原生 SetIntegrityLevel：preventExtensions
    // + 逐键 defineProperty；falsy ⇒ TypeError）
    if (isProxyAbs(a0)) {
      proxySetIntegrity(a0, "frozen");
      const frozen = markExtState(a0, "frozen");
      // BUG-392：只读观察面随 Abs 搬运（dts 投影 `Readonly<T>`）。
      frozen.facets = { ...(frozen.facets ?? {}), frozen: true };
      return frozen;
    }
    // Bug 291：键级标志落地（writable:false / configurable:false）
    applyIntegrityFlags(a0, "frozen");
    const frozen = markExtState(a0, "frozen");
    frozen.facets = { ...(frozen.facets ?? {}), frozen: true };
    return frozen;
  }
  return undefined;
}

export function evalSeal(args: Abs[]): Abs | undefined {
  const a0 = args[0];
  // Bug 129：非空 TypedArray 密封同款定抛（length>0 可证 → 硬抛；
  // 抽象长度 → may）；preventExtensions/isFrozen/isSealed 原生对 TA
  // 不抛（V8 允许 preventExt）——不走守卫
  if (a0) {
    noteHeapWrite(a0);
    taSetIntegrityGuard(a0, "seal");
    // Bug 301：Proxy 走陷阱派发（同 freeze）
    if (isProxyAbs(a0)) {
      proxySetIntegrity(a0, "sealed");
      return markExtState(a0, "sealed");
    }
    // Bug 291：键级标志落地（configurable:false；writable 保持）
    applyIntegrityFlags(a0, "sealed");
    return markExtState(a0, "sealed");
  }
  return undefined;
}

export function evalPreventExtensions(args: Abs[]): Abs | undefined {
  const a0 = args[0];
  // Bug 124：preventExtensions 陷阱优先（Object 口径）——falsy 字面量结果
  // 定抛 TypeError、truthy 返回 target（不落 nonext 标记）；opaque 保守
  // 返回 target 不落标记（陷阱可能在/可能 falsy → may）
  if (a0) {
    const trapR = getRuntimeBridge().proxyBooleanTrap(a0, "preventExtensions", (t) => [t]);
    if (trapR === "opaque") {
      recordMayThrow({ kind: "TypeError", cause: "Proxy preventExtensions trap may return falsy" });
      return a0;
    }
    if (trapR !== undefined) {
      if (trapR.term?.op === "lit" && trapR.term.value === false) {
        throw new NudoThrow(errorTypeAbs("TypeError"));
      }
      return a0;
    }
    return markExtState(a0, "nonext");
  }
  return undefined;
}

export function evalIsFrozen(args: Abs[]): Abs | undefined {
  const t = args[0];
  // ES：非对象（prim/null/undefined，含无实参）恒 frozen——不抛
  if (isPrimLike(t)) return boolLit(true);
  if (!t) return boolLit(false);
  // Bug 291：平凡真判定（不可扩展 + 每个自有属性不可配置 + 数据属性
  // 不可写）——此前只认 extState 标签。不可判 ⇒ boolean 域（原生恒 boolean）。
  const truth = integrityTruth(t, true);
  return truth === undefined ? boolPrim() : boolLit(truth);
}

export function evalIsSealed(args: Abs[]): Abs | undefined {
  const t = args[0];
  if (isPrimLike(t)) return boolLit(true);
  if (!t) return boolLit(false);
  // Bug 291：平凡真判定（不可扩展 + 每个自有属性不可配置）
  const truth = integrityTruth(t, false);
  return truth === undefined ? boolPrim() : boolLit(truth);
}

export function evalIsExtensible(args: Abs[]): Abs | undefined {
  const t = args[0];
  // ES：非对象恒不可扩展——不抛
  if (isPrimLike(t)) return boolLit(false);
  // Bug 284：Proxy 走 [[IsExtensible]]（派发 isExtensible 陷阱 + 可扩展性
  // 不变量校验）——此前无派发点 ⇒ 恒折 true（假绿 + 陷阱副作用丢失）。
  if (isProxyAbs(t!)) {
    const r = proxyIsExtensible(t!);
    if (r !== undefined) return r;
  }
  const st = extStateOf(t!);
  if (st !== undefined) return boolLit(false);
  // 无 extState：新建对象（创建事件）才能确定可扩展；入口参数 / 宿主
  // 对象没有创建证据 ⇒ boolean 域（不得折 definite true）。
  return extensibilityKnown(t!) ? boolLit(true) : boolPrim();
}

/**
 * Boxed primitive brand slot read/write key and unwrapping helper.
 * Leaf module: only depends on abs (types) and objects.getSlot.
 */
import type { Abs } from "../abs.ts";
import { getSlot } from "../objects.ts";

/** Bug 22：装箱 brand 包装原始值的内部槽键（非原生属性名；用户面不可见） */
export const BOXED_PRIMITIVE_SLOT = "[[PrimitiveValue]]";

/**
 * Bug 22：装箱 brand 实例方法派发用——读 [[PrimitiveValue]] 槽拆箱。
 * 非装箱 brand / 无槽 → undefined（调用方不接管）。
 */
export function boxedPrimitiveValue(recv: Abs): Abs | undefined {
  if (recv.shape.k !== "brand") return undefined;
  const name = recv.shape.name;
  // Bug 318/329：白名单含 **BigInt / Symbol**——`Object(1n)` /
  // `Object(Symbol("x"))` 的包装对象也带 [[PrimitiveValue]] 槽（global.ts 的
  // makeBoxedPrimAbs 落的）；此前只认 String/Number/Boolean ⇒ 拆箱派发
  // 够不着 ⇒ `typeof Object(1n).valueOf()` 折 "object"（原生 "bigint"）、
  // `Object(1n) + 1` 不抛（原生必抛 BigInt/number 混合 TypeError）。
  if (
    name !== "String" &&
    name !== "Number" &&
    name !== "Boolean" &&
    name !== "BigInt" &&
    name !== "Symbol"
  ) {
    return undefined;
  }
  const inner = recv.shape.shape;
  if (!inner || inner.shape.k !== "obj") return undefined;
  return getSlot(inner.shape.slots, BOXED_PRIMITIVE_SLOT)?.value;
}

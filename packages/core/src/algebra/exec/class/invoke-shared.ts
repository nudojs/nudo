/**
 * 调用派发与 proto-borrow 共用的纯叶子判据（无 exec 环依赖）。
 * 从 invoke.ts 下沉：PRIM_HOME_BRAND / isCallableValue / builtinProtoOwnSlot。
 */
import type { Abs } from "../../abs.ts";
import { isAbsLike } from "../../abs.ts";
import { getFnImpl } from "../../abs-fn.ts";
import { getSlot } from "../../objects.ts";
import { protoBrandAbs } from "../../builtins.ts";

/** prim 型 home（member.ts :832 的 protoMethodValueAbs(type, key)）→ brand 名 */
export const PRIM_HOME_BRAND: Record<string, string> = {
  number: "Number",
  string: "String",
  boolean: "Boolean",
  bigint: "BigInt",
  symbol: "Symbol",
};

/** Abs 值是否可调用（fn 形状或挂了 impl 的宿主成员值） */
export function isCallableValue(a: Abs): boolean {
  if (!isAbsLike(a)) return false;
  if (a.shape.k === "fn") return true;
  return getFnImpl(a) !== undefined;
}

/** 内建原型对象（`X.prototype`）内层 obj 的自有槽取值 */
export function builtinProtoOwnSlot(ctorName: string, method: string): Abs | undefined {
  const pb = protoBrandAbs(ctorName);
  const inner = pb.shape.k === "brand" ? pb.shape.shape : undefined;
  if (inner?.shape.k !== "obj") return undefined;
  const slot = getSlot(inner.shape.slots, method);
  return slot && !slot.optional ? slot.value : undefined;
}

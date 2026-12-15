/**
 * %GeneratorPrototype% 协议面方法值（next / return / throw）——从 async.ts
 * 下沉为叶子，供 containers/member.ts 直接消费（断开 member ↔ async 环）。
 */
import type { Abs } from "../../abs.ts";
import { absFunction } from "../../abs-fn.ts";
import type { ObjShape } from "../../objects.ts";
import { getSlot } from "../../objects.ts";
import { noBody } from "../../state/runtime-state.ts";
import { $call } from "../call.ts";
import { NudoThrow } from "../nudo-throw.ts";
import { errorTypeAbs } from "../may-throw.ts";

/**
 * 族 58 · Bug 4：%GeneratorPrototype% 的**协议面**方法值（next / return /
 * throw）——原生 generator 函数 `g` 的 `g.prototype`（原型对象）**继承**
 * %GeneratorPrototype% 的三个协议方法（node v26.10.0 实测：
 * `typeof g.prototype.next === "function"`；`Object.getOwnPropertyNames(
 * g.prototype)` === []——协议方法**不是**原型对象的自有键，原生在原型链上）。
 *
 * 值语义：apply 时按**接收者**派发——
 * - 接收者是生成器对象（内部 next/return/throw 槽）→ 转发到该槽的函数
 *   （原生 `g.prototype.next.call(it)` 与 `it.next()` 同款语义）；
 * - 否则原生定抛 TypeError（"Method [Generator].prototype.next called on
 *   incompatible receiver"）。
 */
export function generatorProtoProtocolMember(name: "next" | "return" | "throw"): Abs {
  return absFunction(
    [],
    {
      body: noBody,
      apply: (args: Abs[], thisVal?: Abs): Abs => {
        const recv = thisVal;
        const slot =
          recv && recv.shape.k === "obj"
            ? getSlot((recv.shape as ObjShape).slots, name)
            : undefined;
        if (slot) {
          // 经 $call 路由（不走裸 impl.apply）——保留 throws 通道
          // （生成器的 .throw() 定抛 / 延迟抛点在调用边界统一收口）。
          return $call(slot.value, args, recv);
        }
        // 原生定抛（"called on incompatible receiver"）。
        throw new NudoThrow(errorTypeAbs("TypeError"));
      },
    },
    { ctor: false },
  );
}

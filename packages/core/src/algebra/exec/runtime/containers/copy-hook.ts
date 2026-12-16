/**
 * `$copy` hook：host-fn-write.ts（被 runtime/members.ts 消费）需要 obj.ts 的
 * 快照复制能力，而 obj.ts → members.ts。provider 由 obj.ts 注册，断开回边。
 */
import type { Abs } from "../../../abs.ts";

type CopyImpl = (a: Abs, memo?: WeakMap<object, Abs>) => Abs;

let impl: CopyImpl | undefined;

export function setAbsCopyRuntime(fn: CopyImpl): void {
  impl = fn;
}

export function copyAbs(a: Abs, memo?: WeakMap<object, Abs>): Abs {
  if (!impl) {
    throw new Error(
      "$copy hook 未初始化——必须先加载 exec/runtime/containers/obj.ts（快照实现）",
    );
  }
  return impl(a, memo);
}

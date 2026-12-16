/**
 * `$invoke` 低层调用 hook：proto-borrow.ts 的回调体需要回调 invoke.ts 的
 * `$invoke`，直接 import 会与 invoke.ts 的 side-effect import 成环。
 * invoke.ts 模块初始化时注册实现；未注册即调用显式抛错。
 */
import type { Abs } from "../../abs.ts";

type InvokeImpl = (thisVal: Abs, method: string, args: Abs[]) => Abs;

let impl: InvokeImpl | undefined;

export function setInvokeRuntime(fn: InvokeImpl): void {
  impl = fn;
}

export function $invoke(thisVal: Abs, method: string, args: Abs[]): Abs {
  if (!impl) {
    throw new Error(
      "$invoke hook 未初始化——必须先加载 exec/class/invoke.ts（proto-borrow 借用派发注册方）",
    );
  }
  return impl(thisVal, method, args);
}

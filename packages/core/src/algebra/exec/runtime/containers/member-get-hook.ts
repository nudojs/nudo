/**
 * 成员读 hook：$len（len-op.ts 叶子）只对类值 length 委托内层 $get。
 * member.ts 模块初始化时注册 $get 实现，断开 arr-index ↔ member 环。
 */
import type { Abs } from "../../../abs.ts";

type GetImpl = (
  o: Abs,
  key: string,
  opts?: { silent?: boolean; symbolKey?: boolean },
) => Abs;

let impl: GetImpl | undefined;

export function setMemberGetRuntime(fn: GetImpl): void {
  impl = fn;
}

export function $getForLen(
  o: Abs,
  key: string,
  opts?: { silent?: boolean; symbolKey?: boolean },
): Abs {
  if (!impl) {
    throw new Error(
      "$get hook 未初始化——必须先加载 exec/runtime/containers/member.ts（成员读实现）",
    );
  }
  return impl(o, key, opts);
}

/**
 * 宿主函数用户槽写目标（从 containers/member.ts 下沉为叶子，断开
 * members ↔ member 模块环）。复制能力经 copy-hook 由 obj.ts 提供；
 * 宿主全局判定来自 host-global-fn.ts 叶子。
 */
import type { Abs } from "../../../abs.ts";
import { asAbsVal } from "../../../state/runtime-state.ts";
import { isHostGlobalFn } from "../../host-global-fn.ts";

/**
 * 宿主函数（转译产物里的真实 JS 函数、非 Abs）的**用户槽写目标**：
 * `asAbsVal` 的稳定门面——`$get` 的读回落、`$set` 写臂、Object.assign /
 * defineProperty 的函数目标写臂、`delete`（`$del`）落的是同一张槽面。
 *
 * 稳定门面是进程级恒同一 Abs（hostFnAbsCache）——在 fork 臂内也直接写它，
 * 由 heap transaction 记录基线/回滚/合并；返回 facade Abs 供调用点重绑根
 * 绑定（类型面/静态继承/dts 与旧口径一致），共享门面经 markHeapShared
 * 保证即使首次物化发生在 arm 内也不会被当成 arm-private 跳过。
 *
 * 返回 undefined ⇒ 该接收者不承载用户槽：宿主全局函数（parseInt / fetch …）
 * 是**进程级身份**，稳定门面进程级缓存，用户槽不得落上去（与出生自带 slots 的
 * dual-facet env fn 只读同口径：跨分析复用的 Abs 原地突变会泄漏到后续分析）。
 */
export function hostFnWriteTarget(hostFn: Function): Abs | undefined {
  if (isHostGlobalFn(hostFn)) return undefined;
  return asAbsVal(hostFn);
}

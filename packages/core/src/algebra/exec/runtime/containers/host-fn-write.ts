/**
 * 宿主函数用户槽写目标（从 containers/member.ts 下沉为叶子，断开
 * members ↔ member 模块环）。复制能力经 copy-hook 由 obj.ts 提供；
 * 宿主全局判定来自 host-global-fn.ts 叶子。
 */
import type { Abs } from "../../../abs.ts";
import { inForkArmScope } from "../../../collections.ts";
import { asAbsVal } from "../../../state/runtime-state.ts";
import { isHostGlobalFn } from "../../host-global-fn.ts";
import { copyAbs } from "./copy-hook.ts";

/**
 * 宿主函数（转译产物里的真实 JS 函数、非 Abs）的**用户槽写目标**：
 * `asAbsVal` 的稳定门面——`$get` 的读回落、`$set` 写臂、Object.assign /
 * defineProperty 的函数目标写臂、`delete`（`$del`）落的是同一张槽面。
 *
 * 抽象分支臂内（臂可能不执行）改落门面的**快照副本**：宿主函数不是 Abs，
 * 转译层的臂入口 `$copy(宿主函数)` 原样透传 ⇒ 直接写门面会把条件写变成
 * 必然写；落副本后与绑定已持有 fn Abs 时（臂入口 `$copy` 出独立槽面）同款
 * ——臂尾 join 回 `1 | unknown`，稳定门面不被污染。
 *
 * 返回 undefined ⇒ 该接收者不承载用户槽：宿主全局函数（parseInt / fetch …）
 * 是**进程级身份**，稳定门面进程级缓存，用户槽不得落上去（与出生自带 slots 的
 * dual-facet env fn 只读同口径：跨分析复用的 Abs 原地突变会泄漏到后续分析）。
 */
export function hostFnWriteTarget(hostFn: Function): Abs | undefined {
  if (isHostGlobalFn(hostFn)) return undefined;
  const facade = asAbsVal(hostFn);
  return inForkArmScope() ? copyAbs(facade) : facade;
}

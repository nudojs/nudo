/**
 * 语句域共享纯判定（leaf：只依赖类型，无模块环风险）。
 */
import type { TranspileOptions } from "../types.ts";

/** 宿主内建 `undefined` 是否仍是**未遮蔽**的字面量——nullish 守卫 / case 标签
 *  等静态窄化事实的前提。本单元内被用户绑定遮蔽（`const undefined = 5` /
 *  形参名）时，比较值/标签是绑定值，不得当 undefined 字面量识别
 *  （transpileFile / transpileBodyNode 经 opts.shadowedIntrinsics 线程化）。
 *  loop/switch 域发射器（./loop-stmt.ts、./switch-stmt.ts）共引本判定。 */
export function undefinedIsIntrinsicOf(opts: TranspileOptions): boolean {
  return opts.shadowedIntrinsics?.has("undefined") !== true;
}

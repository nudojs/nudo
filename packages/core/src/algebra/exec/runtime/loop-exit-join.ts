/**
 * 循环出口 join 的统一收口（Bug 215 不变式实施 + Bug 47/48 出口宽化 +
 * joinAbs 快照合并）。
 *
 * `$whileSeq`（while / do-while，control.ts）、`$forOf`（for-of，
 * containers/iterate.ts）与 `$for`（control.ts）的出口 join 闭包共享实现：
 * - `$whileSeq` 仅预算耗尽出口（exhausted=true）宽化（定假出口 /
 *   definite break 忠实语义不宽化）；
 * - `$forOf` 出口恒宽化（exhausted 恒 true，与旧
 *   `widen ? widenFinal(joined) : joined` 等价）；
 * - `$for` 额外经 joinWiden 注入容器宽化（widenLoopJoin：不同长度
 *   tuple 的 sum → arr，#156/#98）+ #176 预强化——剩余分歧（与另两处
 *   调用方）有二，均已收敛为参数/文档化：
 *   ① 容器宽化只属 $for（另两形态的快照 join 无长度增长表示），经
 *     joinWiden 表达；
 *   ② 不变式实施时机：$for 在 widenFinal **之前**预强化（强化后的域喂
 *     下一轮迭代体读点与出口读点，见 control.ts widenLoopJoin 注释），
 *     预强化内接在 joinWiden 里；本函数出口的统一实施（Bug 215）在其后
 *     再跑一次——applyInvariantsToPack 对已强化包幂等（strengthenLeaf
 *     复用已 mint 的 term、pred 并集经 and() 去重），不新增 mint，产物
 *     逐字节不变（探针钉住）。
 *
 * 纯函数模块：无模块体加载期注册 / 回调 setter（vite SSR 循环图对加载期
 * 副作用敏感，见 containers/member.ts 的直连绑定教训）。
 */
import type { Abs } from "../../abs.ts";
import { joinAbs } from "../../objects.ts";
import { makeLoopWidener, type LoopCarriedWidener } from "./loop-widen.ts";
import { applyExitJoinInvariants, hasInvariantSpecs } from "../../state/invariant-apply.ts";

export interface LoopExitJoinOpts {
  /** 把当前绑定收成 Abs 状态（transpile 注入；pack/unpack 缺一即无操作） */
  pack?: (() => Abs) | undefined;
  /** 把 join 后的状态写回绑定 */
  unpack?: ((s: Abs) => void) | undefined;
  /** 出口 join 快照（无快照 = 具体出口路径，走 Bug 215 不变式直施分支） */
  exitJoin: Abs | undefined;
  /** 循环携带绑定宽化器（Bug 47/48） */
  widen?: LoopCarriedWidener | undefined;
  /** 仅预算耗尽出口宽化（$whileSeq 定假出口 / definite break 传 false） */
  exhausted: boolean;
  /** join 产物的容器宽化（$for 专属：widenLoopJoin，含 #176 预强化）；
   *  在 widenFinal 之前应用。缺省恒等（$whileSeq / $forOf）。 */
  joinWiden?: ((joined: Abs) => Abs) | undefined;
  /** 调用方已取得的当前 pack 快照（可选）：提供时跳过再次 pack()。 */
  current?: Abs | undefined;
  /** current 已由 observe 并入 exitJoin：跳过重复 joinAbs（只做最终宽化/
   *  invariant）。仅 current 与 exitJoin 均存在时有意义。 */
  currentObserved?: boolean | undefined;
}

export function applyLoopExitJoin(opts: LoopExitJoinOpts): void {
  const { pack, unpack, exitJoin, widen, exhausted, joinWiden, current, currentObserved } = opts;
  if (!pack || !unpack) return;
  // Bug 215：具体出口（无快照 join）也须实施 @nudo:invariant——否则
  // while / do-while / for-of 的公理被静默丢弃（$for 走 applyExtJoin 有
  // 实施）。无公理时不取绑定包（零行为变化：取包会暴露转译侧 pack 闭包
  // 的既有缺陷）。
  if (!exitJoin) {
    if (!hasInvariantSpecs()) return;
    const cur = current ?? pack();
    const strengthened = applyExitJoinInvariants(cur);
    if (strengthened !== cur) unpack(strengthened);
    return;
  }
  const joined = currentObserved ? exitJoin : joinAbs(exitJoin, current ?? pack());
  const prepared = joinWiden ? joinWiden(joined) : joined;
  unpack(
    applyExitJoinInvariants(exhausted && widen ? widen.widenFinal(prepared) : prepared),
  );
}

/** 三个循环驱动共用的出口状态跟踪器：统一快照、join、打断标记与出口收口。 */
export interface LoopExitTracker {
  /** 累计的出口 join（无快照 = undefined） */
  readonly exitJoin: Abs | undefined;
  /** 增长宽化器（pack 缺省 / 无宽化需求时为 undefined） */
  readonly widen: LoopCarriedWidener | undefined;
  /** 观察一个状态（并入增长检测 + 出口 join） */
  observe(state: Abs): void;
  /** 取一次 pack 快照并观察（无 pack = no-op） */
  snapshot(): void;
  /** 标注代表体被抽象打断（耗尽出口整体宽化） */
  markInterrupted(): void;
  /** 统一出口收口（applyLoopExitJoin）；current 预取快照时跳过 pack。 */
  applyJoin(exhausted: boolean, current?: Abs, currentObserved?: boolean): void;
  /** 仅宽化终态（$for 的计数器状态线程） */
  widenFinal(final: Abs): Abs;
}

export interface LoopExitTrackerOpts {
  /** 把当前绑定收成 Abs 状态（transpile 注入；缺省 = 无绑定快照） */
  pack?: (() => Abs) | undefined;
  /** 把 join 后的状态写回绑定 */
  unpack?: ((s: Abs) => void) | undefined;
  /** 容器宽化（$for 的 widenLoopJoin） */
  joinWiden?: ((joined: Abs) => Abs) | undefined;
  /** 无 pack 也创建宽化器（$for 计数器状态线程）；缺省 = 有 pack 才创建 */
  widen?: boolean | undefined;
}

export function createLoopExitTracker(opts: LoopExitTrackerOpts): LoopExitTracker {
  const { pack, unpack, joinWiden } = opts;
  const widen = (opts.widen ?? pack !== undefined) ? makeLoopWidener() : undefined;
  let exitJoin: Abs | undefined;
  const observe = (state: Abs): void => {
    widen?.observe(state);
    exitJoin = exitJoin ? joinAbs(exitJoin, state) : state;
  };
  return {
    get exitJoin(): Abs | undefined {
      return exitJoin;
    },
    get widen(): LoopCarriedWidener | undefined {
      return widen;
    },
    observe,
    snapshot(): void {
      if (!pack) return;
      observe(pack());
    },
    markInterrupted(): void {
      widen?.markInterrupted();
    },
    applyJoin(exhausted: boolean, current?: Abs, currentObserved?: boolean): void {
      applyLoopExitJoin({
        pack,
        unpack,
        exitJoin,
        widen,
        exhausted,
        joinWiden,
        current,
        currentObserved,
      });
    },
    widenFinal(final: Abs): Abs {
      return widen ? widen.widenFinal(final) : final;
    },
  };
}

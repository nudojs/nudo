/**
 * 循环统一摘要引擎：exact prefix + head-widening fixpoint + exit join。
 *
 * 三个循环驱动（$for / $whileSeq / $forOf）只负责各自的迭代语义，所有
 * 抽象轮次的摘要状态、出口 join / widen、收敛判定与预算统计都走这里：
 * - concrete / known-length 迭代仍由驱动按原样精确执行；
 * - 进入抽象迭代后，前 `widenAfter` 轮按 post-state 精确推进（用于需要
 *   保留有限退出字面量的状态依赖 break，或单代表 iterable），之后用
 *   `widenAbsJoin` 对 head 逐步宽化到后不动点；
 * - 出口观测与 #215 invariant / #47/#48 出口宽化统一在这里收口。
 *
 * 策略参数（LoopSummaryOptions）：
 * - `budget`：摘要阶段最多抽象迭代轮数（缺省由驱动传入 maxIters）；
 * - `widenAfter`：在 head widening 之前先精确展开多少轮；>= budget
 *   表示只做有界精确摘要（没有 head widening）。
 */
import type { Abs } from "../../abs.ts";
import { joinAbs } from "../../objects.ts";
import { applyExitJoinInvariants, hasInvariantSpecs } from "../../state/invariant-apply.ts";
import {
  collapseCoveredSums,
  makeLoopWidener,
  type LoopCarriedWidener,
  widenAbsJoin,
} from "./loop-widen.ts";

export interface LoopSummaryStats {
  activations: number;
  bodySteps: number;
  converged: number;
  budgetExhausted: number;
}

const stats: LoopSummaryStats = {
  activations: 0,
  bodySteps: 0,
  converged: 0,
  budgetExhausted: 0,
};

export function getLoopSummaryStats(): LoopSummaryStats {
  return { ...stats };
}

export function resetLoopSummaryStats(): void {
  stats.activations = 0;
  stats.bodySteps = 0;
  stats.converged = 0;
  stats.budgetExhausted = 0;
}

export interface LoopSummaryOptions {
  pack?: (() => Abs) | undefined;
  unpack?: ((s: Abs) => void) | undefined;
  joinWiden?: ((joined: Abs) => Abs) | undefined;
  /** 独立状态线程（$for 的循环变量 counter） */
  counter?: boolean | undefined;
  budget: number;
  widenAfter: number;
}

export interface LoopSummaryAdvance {
  /** 已收敛（或达到精确摘要终点/预算切换）：调用方结束或继续按摘要推进 */
  done: boolean;
  /** 下一轮使用的 counter 状态（$for）；无 counter 时 undefined */
  counter?: Abs | undefined;
}

interface ExitTracker {
  readonly exitJoin: Abs | undefined;
  readonly widen: LoopCarriedWidener | undefined;
  observe(state: Abs): void;
  snapshot(pack: (() => Abs) | undefined): void;
  markInterrupted(): void;
  applyJoin(
    exhausted: boolean,
    pack: (() => Abs) | undefined,
    current?: Abs,
    currentObserved?: boolean,
    preservePrimGrowth?: boolean,
  ): void;
  widenFinal(final: Abs): Abs;
}

function applyLoopExitJoin(opts: {
  pack?: (() => Abs) | undefined;
  unpack?: ((s: Abs) => void) | undefined;
  exitJoin: Abs | undefined;
  widen: LoopCarriedWidener | undefined;
  exhausted: boolean;
  joinWiden?: ((joined: Abs) => Abs) | undefined;
  current?: Abs | undefined;
  currentObserved?: boolean | undefined;
  preservePrimGrowth?: boolean | undefined;
}): void {
  const {
    pack,
    unpack,
    exitJoin,
    widen,
    exhausted,
    joinWiden,
    current,
    currentObserved,
    preservePrimGrowth,
  } = opts;
  if (!pack || !unpack) return;
  // Bug 215：具体出口（无快照 join）也须实施 @nudo:invariant。
  if (!exitJoin) {
    if (!hasInvariantSpecs()) return;
    const cur = current ?? pack();
    const strengthened = applyExitJoinInvariants(cur);
    if (strengthened !== cur) unpack(strengthened);
    return;
  }
  const joined = currentObserved ? exitJoin : joinAbs(exitJoin, current ?? pack());
  const prepared = joinWiden ? joinWiden(joined) : joined;
  const finalized = widen
    ? exhausted
      ? widen.widenFinal(prepared)
      : preservePrimGrowth
        ? widen.widenFinal(prepared, true)
        : collapseCoveredSums(prepared)
    : collapseCoveredSums(prepared);
  unpack(applyExitJoinInvariants(finalized));
}

function createExitTracker(opts: {
  pack?: (() => Abs) | undefined;
  unpack?: ((s: Abs) => void) | undefined;
  joinWiden?: ((joined: Abs) => Abs) | undefined;
  widen?: boolean | undefined;
}): ExitTracker {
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
    snapshot(p): void {
      if (!p) return;
      observe(p());
    },
    markInterrupted(): void {
      widen?.markInterrupted();
    },
    applyJoin(exhausted, p, current, currentObserved, preservePrimGrowth): void {
      applyLoopExitJoin({
        pack: p,
        unpack,
        exitJoin,
        widen,
        exhausted,
        joinWiden,
        current,
        currentObserved,
        preservePrimGrowth,
      });
    },
    widenFinal(final: Abs): Abs {
      return widen ? widen.widenFinal(final) : final;
    },
  };
}

export interface LoopSummary {
  readonly budget: number;
  readonly widenAfter: number;
  readonly active: boolean;
  readonly converged: boolean;
  readonly interrupted: boolean;
  readonly exactOnly: boolean;
  readonly counterExitJoin: Abs | undefined;
  readonly extExitJoin: Abs | undefined;

  observeExt(state: Abs): void;
  snapshotExt(): void;
  snapshotCounter(state: Abs): void;
  markInterrupted(): void;
  markExtInterrupted(): void;
  applyExtJoin(exhausted: boolean, current?: Abs, currentObserved?: boolean): void;
  widenCounterFinal(state: Abs): Abs;

  /** 进入摘要阶段；`afterExact` 表示调用方已经跑完一轮精确抽象迭代（如恒真循
   *  环在体内观察到抽象分支后）——下一轮直接比较 head。 */
  activate(initialCounter?: Abs, afterExact?: boolean): void;
  /** 一轮抽象迭代完成后的推进；返回是否收敛/结束以及下一轮 counter 状态。 */
  advance(nextCounter?: Abs, currentExt?: Abs): LoopSummaryAdvance;
  /** 有界精确阶段耗尽但条件仍抽象：转入 widening 继续求后不动点（sound
   *  兜底，避免把预算窗口内未触发的出口误报成 #exact）。 */
  promoteToWidening(): void;
  /** 正常循环结束（预算边界）时记一次 budgetExhausted 遥测。 */
  noteBudgetExhausted(): void;
}

export function createLoopSummary(opts: LoopSummaryOptions): LoopSummary {
  const { pack, unpack, joinWiden, budget } = opts;
  const widenAfter = opts.widenAfter;
  let exactOnly = widenAfter >= budget;
  const hasCounter = opts.counter === true;
  const ext = pack ? createExitTracker({ pack, unpack, joinWiden }) : undefined;
  const counter = hasCounter ? createExitTracker({ widen: true }) : undefined;
  let active = false;
  let converged = false;
  let interrupted = false;
  let steps = 0;
  let headCounter: Abs | undefined;
  let headExt: Abs | undefined;

  const activate = (initialCounter?: Abs, afterExact = false): void => {
    if (active) return;
    active = true;
    stats.activations++;
    if (counter) headCounter = initialCounter;
    if (ext) headExt = pack!();
    steps = afterExact ? widenAfter : 0;
  };

  const advance = (nextCounter?: Abs, currentExt?: Abs): LoopSummaryAdvance => {
    if (!active) return { done: false, counter: nextCounter };
    stats.bodySteps++;
    const nextExt = ext ? currentExt ?? pack!() : undefined;
    if (exactOnly || steps < widenAfter) {
      steps++;
      if (counter) headCounter = nextCounter;
      if (ext) headExt = nextExt;
      // 精确阶段沿 post-state 继续；bindings 已是下一轮状态，无需 unpack。
      return { done: false, counter: nextCounter };
    }
    if (counter && headCounter === undefined) headCounter = nextCounter;
    if (ext && headExt === undefined) headExt = nextExt;
    let changed = false;
    if (counter && headCounter !== undefined && nextCounter !== undefined) {
      const r = widenAbsJoin(headCounter, nextCounter);
      if (r.changed) {
        headCounter = r.value;
        changed = true;
      }
    }
    if (ext && headExt !== undefined && nextExt !== undefined) {
      const r = widenAbsJoin(headExt, nextExt);
      if (r.changed) {
        headExt = r.value;
        changed = true;
      }
    }
    if (!changed) {
      converged = true;
      stats.converged++;
      // 收敛时保留本轮 post-state：出口 join 需要当前轮观测，不把状态回退成 head。
      return { done: true, counter: nextCounter };
    }
    if (ext && headExt !== undefined) unpack?.(headExt);
    return { done: false, counter: headCounter };
  };

  return {
    budget,
    widenAfter,
    get active(): boolean {
      return active;
    },
    get converged(): boolean {
      return converged;
    },
    get interrupted(): boolean {
      return interrupted;
    },
    get exactOnly(): boolean {
      return exactOnly;
    },
    get counterExitJoin(): Abs | undefined {
      return counter?.exitJoin;
    },
    get extExitJoin(): Abs | undefined {
      return ext?.exitJoin;
    },
    observeExt(state: Abs): void {
      ext?.observe(state);
    },
    snapshotExt(): void {
      ext?.snapshot(pack);
    },
    snapshotCounter(state: Abs): void {
      counter?.observe(state);
    },
    markInterrupted(): void {
      interrupted = true;
      ext?.markInterrupted();
      counter?.markInterrupted();
    },
    markExtInterrupted(): void {
      interrupted = true;
      ext?.markInterrupted();
    },
    applyExtJoin(exhausted: boolean, current?: Abs, currentObserved?: boolean): void {
      ext?.applyJoin(
        exhausted,
        pack,
        current,
        currentObserved,
        !exhausted && converged && !interrupted,
      );
    },
    widenCounterFinal(state: Abs): Abs {
      return counter ? counter.widenFinal(state) : state;
    },
    activate,
    advance,
    promoteToWidening(): void {
      exactOnly = false;
      steps = Math.max(steps, widenAfter);
    },
    noteBudgetExhausted(): void {
      if (active && !converged && !exactOnly) stats.budgetExhausted++;
    },
  };
}

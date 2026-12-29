/**
 * 实验分支：循环抽象不动点摘要（head-widening）。
 *
 * 仅在抽象条件迭代上启用（具体循环保持精确展开）。每轮把 body 后的状态
 * 与当前 head 摘要做 join-widen：状态已包含于 head ⇒ 后不动点，停止迭代；
 * 否则以宽化后的 head 作为下一轮迭代输入，直到收敛或触到 maxIters 预算。
 * 收敛时出口状态保留 post-body 观测（不回退成 head）；含跳出 break 的循环
 * 由转译器注 `fixpoint: false`（保有限退出字面量）。
 *
 * 环境变量 `NUDO_LOOP_FIXPOINT=0` 可关闭（同进程 A/B 对照用）。
 */
import type { Abs } from "../../abs.ts";
import { widenAbsJoin } from "./loop-widen.ts";

export function loopFixpointEnabled(): boolean {
  return process.env.NUDO_LOOP_FIXPOINT !== "0";
}

export interface LoopFixpointStep {
  value: Abs;
  changed: boolean;
}

export function loopFixpointStep(prev: Abs, next: Abs): LoopFixpointStep {
  return widenAbsJoin(prev, next);
}

/** 实验观测（仅脚本/诊断读取；不参与语义） */
export interface LoopFixpointStats {
  activations: number;
  bodySteps: number;
  converged: number;
  budgetExhausted: number;
}

const stats: LoopFixpointStats = {
  activations: 0,
  bodySteps: 0,
  converged: 0,
  budgetExhausted: 0,
};

export function getLoopFixpointStats(): LoopFixpointStats {
  return { ...stats };
}

export function resetLoopFixpointStats(): void {
  stats.activations = 0;
  stats.bodySteps = 0;
  stats.converged = 0;
  stats.budgetExhausted = 0;
}

export function noteLoopFixpointActivation(): void {
  stats.activations++;
}

export function noteLoopFixpointStep(): void {
  stats.bodySteps++;
}

export function noteLoopFixpointConverged(): void {
  stats.converged++;
}

export function noteLoopFixpointBudgetExhausted(): void {
  stats.budgetExhausted++;
}

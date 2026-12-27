/**
 * 求值回落观测与计数（从 exec/run.ts 抽出的叶子）：noteEvalFallback、
 * 回落 collector 槽、进程级 _fb* 计数器与 stats 读写。
 *
 * 供 body-fn 等不发 run 依赖的求值模块直接消费，断开
 * call→body-fn→run→call 环；run.ts 原样 re-export 既有观测面。
 */
import { createScopedSlot, registerCollectorScopeParticipant } from "../collector-scope.ts";
import { isNudoThrow } from "../diagnostics/nudo-throw.ts";
import { noteUnsupportedReason } from "../diagnostics/unsupported-reason-stats.ts";
import { NudoUnsupportedError } from "./unsupported.ts";
import { isEvalRuntimeAbort } from "../state/eval-runtime-budget.ts";

/**
 * evaluator 回落事件（观测单一埋点）。
 *
 * **两个维度互不替代**（BUG-073 之后）：
 * - `reason` = **标签**（这次回落是什么）：
 *   - `unsupported:*` —— **能力边界**（转译未 lowering 的构造）：不是缺陷；
 *   - `module-throw` —— **程序自身抛**（建模内抛 NudoThrow，或**用户代码
 *     求值时逃逸的原生异常**：拼错标识符 / 空值访问 / JSON.parse …）⇒
 *     catch 可吸收，**不是**引擎缺陷（BUG-073：此前一律归 internal ⇒ CLI
 *     把用户的拼写错误报成「engine bug」）；
 *   - `eval-aborted` —— **运行时预算/取消中止**（`EvalRuntimeAbortError`
 *     哨兵）：求值被显式限额或取消信号中止，结果保守回落 unknown。
 *   - `internal` —— **引擎/宿主边界自身违约**（宿主函数抛、引擎产出非 Abs
 *     结果等）：引擎看不见其源码 ⇒ 按 DEC-006 记 canary。
 * - `gateFatal` = **可见性**（这次回落是否让引擎**无法裁决**该文件）：
 *   装载期逃逸的失败 ⇒ 该模块装载失败（导出全丢）⇒ 闸门看不到任何入口
 *   ⇒ 必须 fail-closed（BUG-072）。**能力边界不进**（不得假红）。
 *
 * ⇒ 标签是「谁的责任」，可见性是「闸门能不能裁决」——两件事，故分列两个字段。
 */
export type EvalFallback = {
  reason: string;
  message: string;
  loc?: { line: number; column: number };
  /** 回落来源：module（用户代码求值）/ host（宿主函数边界）/ engine（引擎自身违约） */
  origin?: "module" | "host" | "engine";
  /** 该回落是否让引擎**无法裁决**该文件（闸门必须 fail-closed） */
  gateFatal?: boolean;
};

/** 回落事件 collector（作用域化：runWithCollectorScope 内各分析互不串台；
 *  无作用域 = fallback 模块级单变量，行为同今日。
 *  注意：_fb* 计数器刻意保持进程级累计（health 指标口径，与 collector 无关）。 */
const evalFallbackCollectorSlot = createScopedSlot<
  ((f: EvalFallback) => void) | null
>(() => null);
registerCollectorScopeParticipant((body) => evalFallbackCollectorSlot.runScoped(body));

export function setEvalFallbackCollector(
  collector: ((f: EvalFallback) => void) | null,
): void {
  evalFallbackCollectorSlot.set(collector);
}

/** 当前回落 collector（无则 null）。整文件 memo 的链式 collector 用它把事件
 *  转发给上一层（CLI 整窗 / service 闸门窗口不丢事件）。 */
export function getEvalFallbackCollector(): ((f: EvalFallback) => void) | null {
  return evalFallbackCollectorSlot.get();
}

/** 回落计数（D6-A：internal 可暴露为 health 指标，不静默吞） */
export type EvalFallbackStats = {
  internal: number;
  unsupported: number;
  moduleThrow: number;
  evalAborted: number;
  total: number;
};

let _fbInternal = 0;
let _fbUnsupported = 0;
let _fbModuleThrow = 0;
let _fbEvalAborted = 0;

/** 始终累计（与 collector 无关）——health / 测试读同一口径 */
export function getEvalFallbackStats(): EvalFallbackStats {
  return {
    internal: _fbInternal,
    unsupported: _fbUnsupported,
    moduleThrow: _fbModuleThrow,
    evalAborted: _fbEvalAborted,
    total: _fbInternal + _fbUnsupported + _fbModuleThrow + _fbEvalAborted,
  };
}

/** 宿主入口 / health 按文件分析前重置 */
export function resetEvalFallbackStats(): void {
  _fbInternal = 0;
  _fbUnsupported = 0;
  _fbModuleThrow = 0;
  _fbEvalAborted = 0;
}

/**
 * 回落来源：
 * - `module` —— transpiled **用户代码**求值（模块体 / 编译体 / 调用面）；
 * - `host` —— **宿主函数边界**（无源码可分析的宿主实现：mock / 桥接 / 内建）；
 * - `engine` —— **引擎自身违约**（引擎产出了非 Abs 结果等）。
 */
export type EvalFallbackOrigin = "engine" | "host" | "module";

/** 回落事件归类（unsupported:* 能力边界 / module-throw 程序自身抛 / internal 引擎缺陷） */
export function evalFallbackOf(e: unknown, origin: EvalFallbackOrigin = "module"): EvalFallback {
  if (isEvalRuntimeAbort(e)) {
    return { reason: "eval-aborted", message: e.message, origin };
  }
  if (e instanceof NudoUnsupportedError) {
    return {
      reason: `unsupported:${e.reason}`,
      message: e.message,
      ...(e.loc ? { loc: e.loc } : {}),
      origin,
    };
  }
  if (isNudoThrow(e)) {
    // NudoThrow：程序自身的抛（如顶层 this 写 / strict 写 TypeError）——
    // 模块装载失败，不是 B 能力边界也不是 B 缺陷（catch 可吸收）
    return { reason: "module-throw", message: e instanceof Error ? e.message : String(e), origin };
  }
  if (origin === "module") {
    // BUG-073：其余原生异常来自**求值用户代码**（ReferenceError 拼错
    // 标识符 / TypeError 空值访问 / SyntaxError JSON.parse …）⇒ 属于
    // 程序自身抛（catch 可吸收），不是引擎缺陷。此前一律归 internal
    // ⇒ CLI 把用户的拼写错误报成「engine bug」。
    return { reason: "module-throw", message: e instanceof Error ? e.message : String(e), origin };
  }
  // 宿主函数 / 引擎自身抛出：引擎看不见其源码 ⇒ 区分不了「用户代码自身抛」
  // 与「宿主/引擎契约破裂」⇒ 按 DEC-006 记 internal（canary，不静默）。
  // BUG-073 的 module-throw 归类只适用于 **transpiled 用户代码**，宿主
  // 边界不在其列。
  return { reason: "internal", message: e instanceof Error ? e.message : String(e), origin };
}

/**
 * 闸门 fail-closed 判据（**可见性**：这次回落是否让引擎无法裁决该文件）。
 *
 * - 能力边界（`unsupported:*`）⇒ **不进**（能力边界不得假红：真实包里一大片
 *   未 lowering 的构造 ⇒ 全红即废）；
 * - 建模内抛（NudoThrow ⇒ 标签 module-throw）⇒ **不进**：引擎**知道**程序在
 *   抛（这是模型的结论，不是引擎的失败）⇒ 归 `nudo:module-throw` 通道
 *   （core check 面按句法证据发诊断）⇒ 不得再当「引擎失败」报给用户。
 * - 宿主 / 引擎边界（标签 internal）⇒ **进**（引擎缺陷 ⇒ 闸门必须红）。
 * - 用户代码原生异常（BUG-073 ⇒ 标签 module-throw）⇒ **装载期逃逸时进**：
 *   模块装载失败 ⇒ 导出全丢 ⇒ 闸门看不到任何入口 ⇒ 假绿（BUG-072）；
 *   调用期的逃逸不进（该次调用的 throws 面已由 L2 入口证据承载）。
 */
export function gateFatalOf(
  e: unknown,
  origin: EvalFallbackOrigin,
  loadFailure: boolean,
): boolean {
  // Budget/cancel abort leaves the result incomplete; the gate cannot decide
  // this file/entry, so fail-closed regardless of load-time vs call-time.
  if (isEvalRuntimeAbort(e)) return true;
  if (e instanceof NudoUnsupportedError) return false;
  if (isNudoThrow(e)) return false;
  if (origin !== "module") return true;
  return loadFailure;
}

/** 记录一次 B 回落（body-fn / tryRunTranspiled / call 边界兜底共用）。
 *  opts.loadFailure：**模块装载期**逃逸的失败（模块体求值抛 ⇒ 该模块导出
 *  全丢 ⇒ 闸门无法裁决该文件 ⇒ fail-closed）。 */
export function noteEvalFallback(
  e: unknown,
  origin: EvalFallbackOrigin = "module",
  opts?: { loadFailure?: boolean },
): void {
  const loadFailure = opts?.loadFailure === true;
  const f: EvalFallback = {
    ...evalFallbackOf(e, origin),
    gateFatal: gateFatalOf(e, origin, loadFailure),
  };
  if (f.reason === "internal") _fbInternal++;
  else if (f.reason === "module-throw") _fbModuleThrow++;
  else if (f.reason === "eval-aborted") _fbEvalAborted++;
  else if (f.reason.startsWith("unsupported:")) {
    _fbUnsupported++;
    noteUnsupportedReason(f.reason, "fallback");
  }
  const evalFallbackCollector = evalFallbackCollectorSlot.get();
  if (!evalFallbackCollector) return;
  try {
    evalFallbackCollector(f);
  } catch {
    /* collector 不得打断 */
  }
}

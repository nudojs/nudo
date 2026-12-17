/**
 * Unsupported 原因统计（按通道分列，作用域隔离）。
 *
 * 目的：在决定是否做 Phase 4 词法单元迁移前，用真实语料度量每类 unsupported
 * 原因的出现次数（局部降级 vs 求值回落），判断哪些原因值得迁移。
 *
 * 正常路径零成本：只有 `noteUnsupported` 真正记录降级、或
 * `noteEvalFallback` 归类为 `unsupported:*` 时才调用 {@link noteUnsupportedReason}；
 * 普通分析和无关回落（module-throw / internal）不触碰该槽。
 */
import { createScopedStateSlot } from "../collector-scope.ts";

export type UnsupportedReasonChannel = "local" | "fallback";

export type UnsupportedReasonCount = {
  readonly local: number;
  readonly fallback: number;
  readonly total: number;
};

export type UnsupportedReasonStats = {
  readonly total: number;
  readonly reasons: Readonly<Record<string, UnsupportedReasonCount>>;
};

type MutableReasonStats = {
  total: number;
  reasons: Map<string, { local: number; fallback: number }>;
};

function emptyStats(): MutableReasonStats {
  return { total: 0, reasons: new Map() };
}

const statsSlot = createScopedStateSlot<MutableReasonStats>({ init: emptyStats });

/**
 * 规范化原因键：
 * - 去掉 `unsupported:` 前缀（本地记录不带前缀，回落带）；
 * - `fork-callee-shadowed:<name>` 折叠为 `fork-callee-shadowed`（被遮蔽名字
 *   不改变可迁移性）；
 * - `fork-dynamic-callee:eval` 保持独立（直接 eval 不能靠词法单元化修复）；
 * - 其余原因原样保留。
 */
function normalizeReason(reason: string): string {
  const prefix = "unsupported:";
  const bare = reason.startsWith(prefix) ? reason.slice(prefix.length) : reason;
  if (bare.startsWith("fork-callee-shadowed:")) return "fork-callee-shadowed";
  return bare;
}

/** 记一次 unsupported 原因（局部降级 = "local"，求值回落 = "fallback"）。 */
export function noteUnsupportedReason(
  reason: string,
  channel: UnsupportedReasonChannel,
): void {
  const key = normalizeReason(reason);
  const state = statsSlot.get();
  state.total++;
  let entry = state.reasons.get(key);
  if (entry === undefined) {
    entry = { local: 0, fallback: 0 };
    state.reasons.set(key, entry);
  }
  entry[channel]++;
}

/** 当前作用域的稳定快照（原因键按字典序排序，对象与条目冻结）。 */
export function getUnsupportedReasonStats(): UnsupportedReasonStats {
  const state = statsSlot.get();
  const reasons: Record<string, UnsupportedReasonCount> = {};
  for (const key of [...state.reasons.keys()].sort()) {
    const entry = state.reasons.get(key)!;
    reasons[key] = Object.freeze({
      local: entry.local,
      fallback: entry.fallback,
      total: entry.local + entry.fallback,
    });
  }
  return Object.freeze({ total: state.total, reasons: Object.freeze(reasons) });
}

/** 清空当前作用域的统计（不影响其它作用域）。 */
export function resetUnsupportedReasonStats(): void {
  statsSlot.set(emptyStats());
}

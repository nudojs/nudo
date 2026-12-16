/**
 * 赋值记录去重（Bug 363 收集窗口扩大后的副作用补偿）与 prev/next 值键。
 *
 * 从 check.ts 拆出的内聚段：纯函数，无 check.ts 状态依赖。
 */

import type { AbsAssignRecord } from "../ast-records.ts";
import type { Abs } from "../abs.ts";
import { formatAbs } from "../format/format.ts";

/**
 * 赋值记录去重（Bug 363 收集窗口扩大后的副作用补偿）。
 *
 * 窗口含函数体求值 ⇒ 同一个赋值点会被**多次求值**（模块顶层在每次
 * generalize 的模块求值里重跑；被调函数在每个调用点的求值里重跑）⇒ 同一处
 * 赋值会在报告里出现多条同文诊断。
 *
 * 去重键 =（点位 + prev/next 值）：同点**同值**的重复求值折叠成一条；
 * **不同值**（同一处赋值在不同调用点取到不同实参）保留 ⇒ 不丢真实漂移。
 */
export function dedupeAssignRecords(records: AbsAssignRecord[]): AbsAssignRecord[] {
  const seen = new Set<string>();
  const out: AbsAssignRecord[] = [];
  for (const r of records) {
    const key = JSON.stringify([
      r.name,
      r.line ?? "",
      r.column ?? "",
      r.conditional ? "1" : "0",
      assignValueKey(r.prev),
      assignValueKey(r.next),
    ]);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

/**
 * 赋值记录的 prev/next 值键（Abs → formatAbs；裸宿主值 → 类型标记）。
 *
 * S1 语义约定：eval 通道的 prev/next 是**原始运行时值**（Abs 或裸宿主值）
 * ⇒ 这里自己过 Abs 闸（口径同 exec/run.ts 的 isAbsVal：`shape` + `conf`）。
 */
export function assignValueKey(v: unknown): string {
  if (v === undefined) return "-";
  if (v === null) return "null";
  if (typeof v !== "object") return `host:${typeof v}:${String(v)}`;
  const o = v as { shape?: { k?: string }; conf?: string };
  if (!("shape" in o) || !("conf" in o)) return `host:${typeof v}`;
  try {
    return formatAbs(v as Abs);
  } catch {
    return `abs:${o.shape?.k ?? "?"}:${o.conf ?? "?"}`;
  }
}

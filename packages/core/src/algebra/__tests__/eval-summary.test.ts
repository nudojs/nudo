/**
 * 递归/HOF 有界求值摘要（范围化缓存；fail-closed 前置）。
 *
 * 验证：自递归纯函数按值基/参数域复用结果（线性重复调用、二元递归线性化）、
 * 同键 cycle 仍报 cycle、互递归有界、HOF 重复纯回调按形参数复用且不跳过
 * 结果、scope 间缓存隔离、reset 清账。
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  runTranspiled,
  callTranspiledExportFull,
  $lit,
  litValue,
  formatAbs,
  numLit,
  abs as makeAbs,
} from "../index.ts";
import { v } from "../term.ts";
import {
  getAbsCallBudgetStats,
  resetAbsCallBudget,
  setAbsTruncationCollector,
} from "../call-budget.ts";
import { $call } from "../exec/call.ts";
import { absFunction } from "../abs-fn.ts";
import { runWithCollectorScope } from "../collector-scope.ts";

function callFn(src: string, name: string, args: unknown[] = []) {
  const run = runTranspiled(src, { mode: "analyze" });
  return callTranspiledExportFull(run, name, args as never[]);
}

beforeEach(() => {
  resetAbsCallBudget();
  setAbsTruncationCollector(null);
});
afterEach(() => {
  resetAbsCallBudget();
  setAbsTruncationCollector(null);
});

describe("有界递归/HOF 求值摘要", () => {
  it("线性递归（参数逐层变化）：结果精确，重复调用命中摘要", () => {
    const src = `
export function sum(n) { if (n <= 0) { return 0; } return n + sum(n - 1); }
export function twice(n) { return sum(n) + sum(n); }`;
    const single = callFn(src, "sum", [$lit(10)]);
    expect(litValue(single.result)).toEqual({ ok: true, value: 55 });

    resetAbsCallBudget();
    const twice = callFn(src, "twice", [$lit(10)]);
    expect(litValue(twice.result)).toEqual({ ok: true, value: 110 });
    // 无摘要时两次 sum(10) 各展开 ~10 层；摘要后第二次直接命中
    expect(getAbsCallBudgetStats().evalCalls).toBeLessThanOrEqual(12);
  });

  it("二元递归：fib(20) 精确且调用数线性化（不再触发 calls 上限）", () => {
    const src = `
export function fib(n) { return n < 2 ? n : fib(n - 1) + fib(n - 2); }`;
    const r = callFn(src, "fib", [$lit(20)]);
    expect(litValue(r.result)).toEqual({ ok: true, value: 6765 });
    expect(getAbsCallBudgetStats().evalCalls).toBeLessThanOrEqual(40);
    expect(getAbsCallBudgetStats().reasons).toEqual([]);
  });

  it("抽象参数二元递归：有界且比无摘要展开少一个数量级", () => {
    const src = `
export function bin(n) { return n < 2 ? n : bin(n - 1) + bin(n - 2); }`;
    const run = runTranspiled(src, { mode: "analyze" });
    const arg = makeAbs({ k: "prim", type: "number" }, v("n"), undefined, "path");
    const r = callTranspiledExportFull(run, "bin", [arg]);
    expect(r.result.shape.k).not.toBe("never");
    expect(formatAbs(r.result)).not.toBe("");
    expect(getAbsCallBudgetStats().evalCalls).toBeLessThanOrEqual(128);
  });

  it("同键重入仍报 cycle（摘要不绕过环守卫）", () => {
    const seen: Array<{ label: string; reason?: string }> = [];
    setAbsTruncationCollector((label, reason) => seen.push({ label, reason }));
    const src = `export function sameArgs(x) { sameArgs(x); return x; }`;
    const r = callFn(src, "sameArgs", [$lit(1)]);
    expect(litValue(r.result)).toEqual({ ok: true, value: 1 });
    expect(seen.some((s) => s.label === "sameArgs" && s.reason === "cycle")).toBe(true);
    expect(getAbsCallBudgetStats().evalReasons).toEqual(["cycle"]);
  });

  it("互递归：小参数精确完成；同实参互相重入仍报 cycle", () => {
    const finite = `
export function a(n) { if (n <= 0) { return 0; } return b(n - 1); }
export function b(n) { if (n <= 0) { return 0; } return a(n - 1); }`;
    expect(litValue(callFn(finite, "a", [$lit(6)]).result)).toEqual({ ok: true, value: 0 });

    resetAbsCallBudget();
    const cyclic = `
export function a(x) { return b(x); }
export function b(x) { return a(x); }`;
    const r = callFn(cyclic, "a", [$lit(1)]);
    expect(r.result.conf).toBe("opaque");
    expect(getAbsCallBudgetStats().reasons).toContain("cycle");
  });

  it("HOF 重复纯回调：结果正确且按声明形参数复用（索引不参与结果时不重复求值）", () => {
    const src = `
export function f() { return [1, 1, 1, 1, 1, 1].map((x) => x * 2); }`;
    const r = callFn(src, "f");
    expect(formatAbs(r.result).startsWith("[2, 2, 2, 2, 2, 2]")).toBe(true);
    // 6 个元素只第一次进入回调（摘要命中后不再计数 A 调用预算）
    expect(getAbsCallBudgetStats().calls).toBe(1);
  });

  it("副作用回调不进摘要：每个元素仍执行", () => {
    const src = `
export function f() {
  let n = 0;
  [1, 1, 1].map((x) => { n++; return x; });
  return n;
}`;
    expect(litValue(callFn(src, "f").result)).toEqual({ ok: true, value: 3 });
  });

  it("scope 隔离：交错分析共享同一纯回调对象也不串缓存；reset 清账", async () => {
    let applyCalls = 0;
    const fn = absFunction(["x"], {
      apply: (args) => {
        applyCalls++;
        return args[0] ?? numLit(0);
      },
      effectFree: true,
      closed: true,
    });
    const arg = numLit(7);

    let aFirst!: () => void;
    const aReady = new Promise<void>((r) => (aFirst = r));
    let bFirst!: () => void;
    const bReady = new Promise<void>((r) => (bFirst = r));

    const runA = runWithCollectorScope(async () => {
      const first = $call(fn, [arg]);
      aFirst();
      await bReady;
      const second = $call(fn, [arg]);
      return [litValue(first), litValue(second)];
    });
    const runB = runWithCollectorScope(async () => {
      await aReady;
      const first = $call(fn, [arg]);
      bFirst();
      const second = $call(fn, [arg]);
      return [litValue(first), litValue(second)];
    });
    const [a, b] = await Promise.all([runA, runB]);
    expect(a).toEqual([
      { ok: true, value: 7 },
      { ok: true, value: 7 },
    ]);
    expect(b).toEqual([
      { ok: true, value: 7 },
      { ok: true, value: 7 },
    ]);
    // 每个 scope 各执行一次首次、第二次命中；若跨 scope 泄漏只会执行一次
    expect(applyCalls).toBe(2);

    // fallback（无作用域）也可由 reset 清账
    resetAbsCallBudget();
    applyCalls = 0;
    $call(fn, [arg]);
    $call(fn, [arg]);
    expect(applyCalls).toBe(1);
    resetAbsCallBudget();
    $call(fn, [arg]);
    expect(applyCalls).toBe(2);
  });
});

import { describe, it, expect, beforeEach } from "vitest";
import {
  checkSource,
  resetCheckSourceMemo,
  evictCheckSourceMemoForPaths,
  resetGeneralizeMemo,
  setEvalFallbackCollector,
  pTrue,
} from "../index.ts";
import { STD_NUDO_SRC, withStdImport } from "./nudo-constraints.ts";
import { MAX_CHECK_MEMO, checkMemoSize } from "../check/check-memo.ts";

const SRC = `
function add(a, b) {
  return a + b;
}
function needsPositive(x) {
  /** @nudo:contract x positive */
  return x + 1;
}
`;

beforeEach(() => {
  resetCheckSourceMemo();
  resetGeneralizeMemo();
});

describe("checkSource whole-file memo", () => {
  it("hit returns equivalent report for same source", () => {
    const a = checkSource("/t/a.js", SRC, pTrue, {});
    const b = checkSource("/t/a.js", SRC, pTrue, {});
    expect(b.ok).toBe(a.ok);
    expect(b.signatures.map((s) => s.name)).toEqual(a.signatures.map((s) => s.name));
    expect(b.issues.map((i) => i.code)).toEqual(a.issues.map((i) => i.code));
    expect(b.summary).toEqual(a.summary);
  });

  it("evictCheckSourceMemoForPaths drops dependents of that dep", () => {
    const loadModule = () => "export const positive = number().gt(0);\n";
    const opts = { loadModule, fromFile: "/t/a.js" };
    const src = `
/// @nudo:import { positive } from "./shapes.nudo.js"
function needsPositive(x) {
  /** @nudo:contract x positive */
  return x + 1;
}
`;
    checkSource("/t/a.js", src, pTrue, opts);
    checkSource("/t/b.js", SRC, pTrue, {});
    const n = evictCheckSourceMemoForPaths(["/t/shapes.nudo.js"]);
    expect(n).toBeGreaterThan(0);
  });

  it("mutating returned issues does not corrupt cache", () => {
    const a = checkSource("/t/a.js", SRC, pTrue, {});
    a.issues.push({
      severity: "error",
      code: "x",
      message: "mutated",
    });
    a.signatures.length = 0;
    const b = checkSource("/t/a.js", SRC, pTrue, {});
    expect(b.issues.some((i) => i.message === "mutated")).toBe(false);
    expect(b.signatures.length).toBeGreaterThan(0);
  });

  it("reports constraint violation for const-assigned literal call", () => {
    const loadModule = (spec: string) =>
      spec.includes("std") ? STD_NUDO_SRC : undefined;
    const src = `${withStdImport(`
/**
 * @nudo:contract x positive
 */
function needsPositive(x) {
  if (x > 0) return x;
  return 0;
}
const bad = needsPositive(-1);
`)}`;
    const r = checkSource("/t/scan.js", src, pTrue, { loadModule, fromFile: "/t/scan.js" });
    expect(r.issues.some((i) => i.code === "nudo:constraint-violated")).toBe(true);
  });

  it("reports constraint violation for if-condition literal call", () => {
    const loadModule = (spec: string) =>
      spec.includes("std") ? STD_NUDO_SRC : undefined;
    const src = `${withStdImport(`
/**
 * @nudo:contract x positive
 */
function needsPositive(x) {
  if (x > 0) return x;
  return 0;
}
if (needsPositive(-1)) {}
`)}`;
    const r = checkSource("/t/scan-if.js", src, pTrue, { loadModule, fromFile: "/t/scan-if.js" });
    expect(r.issues.some((i) => i.code === "nudo:constraint-violated")).toBe(true);
  });

  it("全量扫描 > 256 个文件时最先的条目不被逐出（LRU 抖动回归）", () => {
    // 2026-11-12：原 MAX_CHECK_MEMO=256 小于中型仓工作集（本仓干净语料 286）。
    // 顺序重扫时 LRU 恰好逐出「下一个要访问的条目」⇒ 命中率归零、
    // warm `check all` 41.0s；200 文件（容量内）对照仅 433.70ms。
    const SIMPLE = "function id(x) { return x; }";
    const n = 300;
    expect(MAX_CHECK_MEMO).toBeGreaterThan(n);
    for (let i = 0; i < n; i++) checkSource(`/t/f${i}.js`, SIMPLE, pTrue, {});
    expect(checkMemoSize()).toBe(n);
    // 第二轮完整重扫后仍是同样的 n 条（容量内 ⇒ 顺序重扫不逐出）
    for (let i = 0; i < n; i++) checkSource(`/t/f${i}.js`, SIMPLE, pTrue, {});
    expect(checkMemoSize()).toBe(n);
  });
});

// ---------------------------------------------------------------------------
// 整文件 memo 条目携带求值回落，命中时重放——fail-closed 闸门（nudo:module-throw）
// 在命中路径同样成立：回落是求值的属性，不是「谁先调谁倒霉」的装配顺序。
// ---------------------------------------------------------------------------
describe("checkSource memo：条目携带求值回落，命中时重放", () => {
  // 装载期抛错（TDZ）让引擎无法裁决该文件：每个顶层入口的求值各回落一次 ⇒
  // 本轮多条 gateFatal 回落（宿主 stderr `×n` 的 n 就来自事件条数）。
  const TDZ = `export const a = b + 1;
const b = 2;
export function f(x) {
  return x;
}
`;
  type Fallback = { reason: string; gateFatal?: boolean; message?: string };
  const isGateFatal = (f: Fallback): boolean => f.reason === "module-throw" && f.gateFatal === true;
  const collect = (fn: () => unknown): Fallback[] => {
    const seen: Fallback[] = [];
    setEvalFallbackCollector((f) => seen.push(f));
    try {
      fn();
    } finally {
      setEvalFallbackCollector(null);
    }
    return seen;
  };

  it("同键第二次调用换新 collector 仍收到全部回落（改前：命中轮不求值 ⇒ 0 条）", () => {
    const file = "/t/gate/tdz.js";
    const first = collect(() => checkSource(file, TDZ, pTrue, {}));
    expect(first.length).toBeGreaterThan(1);
    expect(first.every(isGateFatal)).toBe(true);
    const second = collect(() => checkSource(file, TDZ, pTrue, {}));
    // 一条不少、顺序不变 ⇒ 宿主按事件条数印出的 `×n` 在命中轮保持
    expect(second).toEqual(first);
  });

  it("裸 checkSource（不装 collector）先 prime memo ⇒ 装 collector 的一方首次调用就收到回落", () => {
    const file = "/t/gate/primed.js";
    checkSource(file, TDZ, pTrue, {});
    const seen = collect(() => checkSource(file, TDZ, pTrue, {}));
    expect(seen.length).toBeGreaterThan(1);
    expect(seen.every(isGateFatal)).toBe(true);
  });

  it("上一层 collector 抛错不打断分析也不丢记录；重放逐条独立", () => {
    const file = "/t/gate/throwing.js";
    setEvalFallbackCollector(() => {
      throw new Error("collector boom");
    });
    try {
      checkSource(file, TDZ, pTrue, {});
    } finally {
      setEvalFallbackCollector(null);
    }
    let calls = 0;
    let delivered = 0;
    setEvalFallbackCollector(() => {
      calls++;
      if (calls % 2 === 1) throw new Error("collector boom");
      delivered++;
    });
    try {
      checkSource(file, TDZ, pTrue, {});
    } finally {
      setEvalFallbackCollector(null);
    }
    // 奇数条抛错后偶数条照常送达 ⇒ 单条 collector 抛错不打断后续重放
    expect(calls).toBeGreaterThan(1);
    expect(delivered).toBe(Math.floor(calls / 2));
  });

  it("无 collector 的裸消费方不变：报告相同、不外露重放载荷、health 计数不在命中轮重复累计", async () => {
    const { getEvalFallbackStats } = await import("@nudojs/core/internal");
    const file = "/t/gate/bare.js";
    const first = checkSource(file, TDZ, pTrue, {});
    expect(first.issues.length).toBeGreaterThan(0);
    const before = getEvalFallbackStats();
    const hit = checkSource(file, TDZ, pTrue, {});
    expect(getEvalFallbackStats()).toEqual(before);
    expect(hit).toEqual(first);
    expect(Object.getOwnPropertySymbols(hit)).toEqual([]);
    // 装了 collector 也不改变报告本身（重放载荷只挂在 memo 条目上）
    let underCollector: ReturnType<typeof checkSource> | undefined;
    const seen = collect(() => {
      underCollector = checkSource(file, TDZ, pTrue, {});
    });
    expect(seen.length).toBeGreaterThan(0);
    expect(underCollector).toEqual(first);
    expect(Object.getOwnPropertySymbols(underCollector!)).toEqual([]);
  });
});

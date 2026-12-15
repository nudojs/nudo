import { describe, it, expect, beforeEach } from "vitest";
import {
  checkSource,
  resetCheckSourceMemo,
  evictCheckSourceMemoForPaths,
  resetGeneralizeMemo,
  setEvalFallbackCollector,
  pTrue,
  runTranspiled,
  absFunction,
  callTranspiledExportApply,
  litValue,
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

describe("入口求值状态隔离：兄弟导出不互相污染", () => {
  /** 取签名落地值：字面量取 value，否则退回显示串（便于断言 widening）。 */
  const litOf = (r: ReturnType<typeof checkSource>, name: string): unknown => {
    const sig = r.signatures.find((x) => x.name === name);
    expect(sig).toBeDefined();
    const v = litValue(sig!.abs);
    return v.ok ? v.value : sig!.display;
  };

  const SIB_A = `export let m = 0;
export function one(): number { return ++m; }
export function peek(): number { return m; }`;
  const SIB_B = `export let m = 0;
export function peek(): number { return m; }
export function one(): number { return ++m; }`;

  it("同文件模块级 let：每个入口从初始状态求值，声明顺序不影响结果", () => {
    const a = checkSource("/t/iso/sib-a.js", SIB_A, pTrue, {});
    const b = checkSource("/t/iso/sib-b.js", SIB_B, pTrue, {});
    for (const r of [a, b]) {
      // 原生 fresh import 语义：one() 自增到 1（返回 1），peek() 仍读初始 0
      expect(litOf(r, "one")).toBe(1);
      expect(litOf(r, "peek")).toBe(0);
    }
  });

  it("可变容器：兄弟入口的就地写入不泄漏（顺序无关）", () => {
    const C_A = `export const box = { v: 0 };
export function inc(): number { box.v += 1; return box.v; }
export function peek(): number { return box.v; }`;
    const C_B = `export const box = { v: 0 };
export function peek(): number { return box.v; }
export function inc(): number { box.v += 1; return box.v; }`;
    const a = checkSource("/t/iso/cnt-a.js", C_A, pTrue, {});
    const b = checkSource("/t/iso/cnt-b.js", C_B, pTrue, {});
    for (const r of [a, b]) {
      expect(litOf(r, "inc")).toBe(1);
      expect(litOf(r, "peek")).toBe(0);
    }
  });

  it("跨模块 let：可变依赖按入口重建，读到的不是兄弟入口改写后的活状态", () => {
    const depSrc = `export let live = 1;
export function bump(): number { live += 1; return live; }
export function peek(): number { return live; }`;
    const depRun = runTranspiled(depSrc, { mode: "analyze" });
    expect(depRun).toBeDefined();
    const bridge = (name: string) =>
      absFunction([], {
        apply: callTranspiledExportApply(depRun!, name),
        kind: "eval-export",
        strict: true,
        fingerprint: `iso-dep#${name}`,
      });
    const modules = {
      "./dep.js": { named: { bump: bridge("bump"), peek: bridge("peek") }, evaluated: true },
    };
    const loadModule = (spec: string) => (spec === "./dep.js" ? depSrc : undefined);
    const AB = `import { bump, peek } from "./dep.js";
export function useBump(): number { return bump(); }
export function useLive(): number { return peek(); }`;
    const BA = `import { bump, peek } from "./dep.js";
export function useLive(): number { return peek(); }
export function useBump(): number { return bump(); }`;
    const a = checkSource("/t/iso/xm-ab.js", AB, pTrue, {
      modules,
      loadModule,
      fromFile: "/t/iso/xm-ab.js",
    } as never);
    const b = checkSource("/t/iso/xm-ba.js", BA, pTrue, {
      modules,
      loadModule,
      fromFile: "/t/iso/xm-ba.js",
    } as never);
    for (const r of [a, b]) {
      // 每个入口各看一份 fresh 依赖：bump 从 1 自增到 2，peek 仍读 1
      expect(litOf(r, "useBump")).toBe(2);
      expect(litOf(r, "useLive")).toBe(1);
    }
    // 共享的宿主依赖实例可能被无 loader 的 L2 面探测改写（既有路径），
    // 但**签名面**不受其活状态影响：两轮之后重算仍是同一组值。
    const again = checkSource("/t/iso/xm-ba.js", BA, pTrue, {
      modules,
      loadModule,
      fromFile: "/t/iso/xm-ba.js",
    } as never);
    expect(litOf(again, "useBump")).toBe(2);
    expect(litOf(again, "useLive")).toBe(1);
  });

  it("依赖重建不向根文件记录窗口泄漏 assign 记录", () => {
    // 依赖顶层重新赋值 live: number = "oops"：重建时的求值若落进根文件的
    // assign 记录窗口，会生成一条线号指向依赖的假 assign-mismatch。
    const depSrc = `export let live: number = 1;
export function peek(): string { return String(live); }
live = "oops";`;
    const depRun = runTranspiled(depSrc, { mode: "analyze" });
    expect(depRun).toBeDefined();
    const modules = {
      "./dep.js": {
        named: {
          peek: absFunction([], {
            apply: callTranspiledExportApply(depRun!, "peek"),
            kind: "eval-export",
            strict: true,
            fingerprint: "iso-leak#peek",
          }),
        },
        evaluated: true,
      },
    };
    const loadModule = (spec: string) => (spec === "./dep.js" ? depSrc : undefined);
    const root = `import { peek } from "./dep.js";
export function useLive(): string { return peek(); }`;
    const r = checkSource("/t/iso/leak.js", root, pTrue, {
      modules,
      loadModule,
      fromFile: "/t/iso/leak.js",
    } as never);
    expect(r.issues.find((i) => i.code === "nudo:assign-mismatch")).toBeUndefined();
    expect(litOf(r, "useLive")).toBe("oops");
  });
});

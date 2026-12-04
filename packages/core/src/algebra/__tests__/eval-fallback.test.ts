/**
 * B 回落观测（能力知识单一事实源在转译点）：
 * - 未 lowering 的构造（动态 import / 顶层 this / 未知语句）→ transpile 抛
 * NudoUnsupportedError → tryRunTranspiled 记录 `unsupported:*` 并回落；
 * - 引擎自身缺陷（转译器/运行时异常）→ 记录 `internal:*`；
 * - 语料内零回落不变量由差分门禁承担（`differential/harness.ts` 的
 * `runCorpus` 在同一次语料执行里收集回落，三个 differential 套件断言为零；
 * 本文件不再重跑全语料）。
 */
import {describe, it, expect} from "vitest";
import {runTranspiled, tryRunTranspiled, callTranspiledExportFull, setEvalFallbackCollector, litValue, anyAbs, type EvalFallback, type TranspiledCallResult} from "@nudojs/core";
import {formatAbs} from "../format/format.ts";

function withCollector<T>(fn: () => T): { result: T; fallbacks: EvalFallback[] } {
  const fallbacks: EvalFallback[] = [];
  setEvalFallbackCollector((f) => fallbacks.push(f));
  try {
    return { result: fn(), fallbacks };
  } finally {
    setEvalFallbackCollector(null);
  }
}

describe("B fallback observation (unsupported at transpile time)", () => {
  it("dynamic import / import.meta lower conservatively (no fallback, no false precision)", () => {
    // import() → Promise<open obj>；import.meta.url → string（非字面量 URL）
    {
      const src = `export function f() { return import("./x.js"); }`;
      const { result, fallbacks } = withCollector(() => tryRunTranspiled(src, { mode: "analyze" }));
      expect(result, src).toBeDefined();
      expect(fallbacks, src).toEqual([]);
      const r = callTranspiledExportFull(result!, "f", []);
      expect(formatAbs(r.result), src).toContain("promise");
      // 不假精确 undefined / 字面量
      expect(litValue(r.result), src).toEqual({ ok: false });
    }
    {
      const src = `export function f() { return import.meta.url; }`;
      const { result, fallbacks } = withCollector(() => tryRunTranspiled(src, { mode: "analyze" }));
      expect(result, src).toBeDefined();
      expect(fallbacks, src).toEqual([]);
      const r = callTranspiledExportFull(result!, "f", []);
      expect(formatAbs(r.result), src).toContain("string");
      expect(litValue(r.result), src).toEqual({ ok: false });
    }
  });

  it("top-level this.x write throws at module load (ESM strict TypeError, not a B fallback)", () => {
    // ESM 语义：this === undefined → 写经 strict 写路径硬抛 TypeError。
    // 这是模块装载失败（程序行为），不是 B 能力边界——tryRunTranspiled
    // 仍返回 undefined（调用方回落），但不得记为 unsupported 回落。
    const src = `this.y = 1; export function f(x) { return x; }`;
    const { result, fallbacks } = withCollector(() => tryRunTranspiled(src, { mode: "analyze" }));
    expect(result).toBeUndefined();
    expect(fallbacks.every((f) => !f.reason.startsWith("unsupported:top-level-this"))).toBe(true);
    // 顶层 this 读（无写）不再回落：this === undefined
    const { result: r2, fallbacks: f2 } = withCollector(() =>
      tryRunTranspiled(`export const t = this; export function f(x) { return x; }`, { mode: "analyze" }),
    );
    expect(r2).toBeDefined();
    expect(f2).toEqual([]);
  });

  it("in-function this and object-method this stay capable (no fallback)", () => {
    for (const src of [
      `export function f() { return this.x; }`,
      `export function f() { return { m() { return this.x; } }; }`,
    ]) {
      const { result, fallbacks } = withCollector(() => tryRunTranspiled(src, { mode: "analyze" }));
      expect(result, src).toBeDefined();
      expect(fallbacks, src).toEqual([]);
    }
  });

  it("benign statements (empty / debugger) stay capable", () => {
    const src = `;; debugger; export function f(x) { return x + 1; }`;
    const { result, fallbacks } = withCollector(() => tryRunTranspiled(src, { mode: "analyze" }));
    expect(result).toBeDefined();
    expect(fallbacks).toEqual([]);
  });
});

describe("call-boundary internal fallback canary (DEC-006 / D6-A)", () => {
  it("callTranspiledExportFull notes internal fallback on native host throw", async () => {
    const {getEvalFallbackStats, resetEvalFallbackStats} = await import("@nudojs/core/internal");
    resetEvalFallbackStats();
    const exports = {
      boom: () => {
        throw new TypeError("host boom");
      },
    };
    const { result, fallbacks } = withCollector(() =>
      callTranspiledExportFull(exports as never, "boom", []),
    );
    // 异常进 throws 域（），且 canary 记 internal 回落（不静默）
    expect(result.throws.shape.k).not.toBe("never");
    expect(fallbacks.some((f) => f.reason === "internal" && /host boom/.test(f.message))).toBe(true);
    const stats = getEvalFallbackStats();
    expect(stats.internal).toBeGreaterThanOrEqual(1);
    resetEvalFallbackStats();
    expect(getEvalFallbackStats().internal).toBe(0);
  });

  it("NudoThrow at call boundary is not an internal fallback", async () => {
    const {getEvalFallbackStats, resetEvalFallbackStats} = await import("@nudojs/core/internal");
    resetEvalFallbackStats();
    const src = `export function f() { throw new TypeError("user throw"); }`;
    const exports = runTranspiled(src, { mode: "analyze" });
    const { fallbacks } = withCollector(() => callTranspiledExportFull(exports, "f", []));
    expect(fallbacks.filter((f) => f.reason === "internal")).toEqual([]);
    expect(getEvalFallbackStats().internal).toBe(0);
    resetEvalFallbackStats();
  });
});

/**
 * sum = 替代路径的并：某个成员路径上抛（NudoThrow）是**出口**（throws 面 /
 * try 可吸收），不是整个求值的中止。此前 `$get` / `$call` 的 sum 分派直接
 * map 成员：一个成员抛就冒泡——函数级报成「恒抛、永不返回」（原生有一半路径
 * 正常返回），模块顶层的 `n.a`（n: undefined | { a: 1 }）直接让整个模块装载
 * 失败（导出全丢、全文件降 unknown）。
 */
describe("sum 成员路径上的抛出：出口而非中止", () => {
  const runF = (src: string, args: never[] = []): TranspiledCallResult => {
    const exports = runTranspiled(src, { mode: "analyze" });
    return callTranspiledExportFull(exports, "f", args);
  };

  it("模块顶层 sum 接收者的可能抛不中止装载（导出表仍然可用）", () => {
    const src = `const n = Math.random() > 0.5 ? undefined : { a: 1 };
const v = n.a;
export function f() { return v; }`;
    const { result, fallbacks } = withCollector(() => tryRunTranspiled(src, { mode: "analyze" }));
    expect(result).toBeDefined();
    expect(fallbacks).toEqual([]);
    const r = callTranspiledExportFull(result!, "f", []);
    expect(litValue(r.result)).toEqual({ ok: true, value: 1 });
    expect(formatAbs(r.throws)).toContain("never");
  });

  it("函数内 sum 接收者：值域取未抛成员，throws 记抛出类型（不再恒抛）", () => {
    const r = runF(`export function f(c) { const n = c ? undefined : { a: 1 }; return n.a; }`, [anyAbs as never]);
    expect(litValue(r.result)).toEqual({ ok: true, value: 1 });
    expect(formatAbs(r.throws)).toContain("TypeError");
  });

  it("全成员都抛 ⇒ 确定抛：result=never，throws 为载荷 join", () => {
    const r = runF(`export function f(c) { const n = c ? null : undefined; return n.a; }`, [anyAbs as never]);
    expect(r.result.shape.k).toBe("never");
    expect(formatAbs(r.throws)).toContain("TypeError");
  });

  it("try/catch 内：抛出的成员路径并入 catch 分支（值域 = catch ∪ 正常路径）", () => {
    const r = runF(
      `export function f(c) { const n = c ? undefined : { a: 1 }; try { return n.a; } catch { return -1; } }`,
      [anyAbs as never],
    );
    const shown = formatAbs(r.result);
    expect(shown).toContain("-1");
    expect(shown).toContain("1");
    expect(formatAbs(r.throws)).toContain("never");
  });

  it("函数调用 union：一个成员恒抛不吞掉其它成员的返回与抛出", () => {
    const one = runF(
      `function ok(a) { return a + 1; }
function bad() { throw new RangeError("bad"); }
export function f(c) { const g = c ? bad : ok; return g(1); }`,
      [anyAbs as never],
    );
    expect(litValue(one.result)).toEqual({ ok: true, value: 2 });
    expect(formatAbs(one.throws)).toContain("RangeError");
    const all = runF(
      `function a1() { throw new RangeError("bad"); }
function a2() { throw new TypeError("worse"); }
export function f(c) { const g = c ? a1 : a2; return g(1); }`,
      [anyAbs as never],
    );
    expect(all.result.shape.k).toBe("never");
    expect(formatAbs(all.throws)).toContain("RangeError");
    expect(formatAbs(all.throws)).toContain("TypeError");
  });
});

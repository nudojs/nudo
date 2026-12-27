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
import {runTranspiled, tryRunTranspiled, callTranspiledExportFull, setEvalFallbackCollector, litValue, anyAbs, absFunction, type Abs, type EvalFallback, type TranspiledCallResult} from "@nudojs/core";
import {formatAbs} from "../format/format.ts";
import {NudoThrow} from "../exec/runtime.ts";
import {errorTypeAbs} from "../diagnostics/may-throw.ts";
import {setModuleInitThrowCollector} from "../diagnostics/module-init.ts";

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

  it("成员写：对象臂就地写成功、nullish 臂严格写 TypeError —— 值取写后的成员，写落共享容器", () => {
    // 原生：truthy 臂 o.a = 2 → { a: 2 }；falsy 臂 undefined.a = 2 → TypeError。
    const src = `export function f(c) { let o; if (c) o = { a: 1 }; o.a = 2; return o; }`;
    const r = runF(src, [anyAbs as never]);
    expect(r.result.shape.k).toBe("obj");
    expect(formatAbs(r.result)).toContain("2");
    expect(formatAbs(r.result)).not.toContain("undefined");
    expect(formatAbs(r.throws)).toContain("TypeError");
    // 写后的读：同一 sum 分支写进成员容器 ⇒ 读到新值（此前写被整段丢弃）
    const read = runF(
      `export function f(c) { let o; if (c) o = { a: 1 }; o.a = 2; return o.a; }`,
      [anyAbs as never],
    );
    expect(litValue(read.result)).toEqual({ ok: true, value: 2 });
    expect(formatAbs(read.throws)).toContain("TypeError");
    // 负控制：非 nullish 的 union 成员写不记 throws，别名读回新值
    const alias = runF(
      `export function f(c) { const o = c ? { a: 1 } : { a: 9 }; const p = o; o.a = 2; return p.a; }`,
      [anyAbs as never],
    );
    expect(litValue(alias.result)).toEqual({ ok: true, value: 2 });
    expect(formatAbs(alias.throws)).toContain("never");
  });

  it("成员方法调用：nullish 臂的方法读定抛 TypeError（throw 出口，另一臂照常返回）", () => {
    // 原生：truthy 臂 o.m() → 1；falsy 臂 undefined.m() → TypeError。
    const r = runF(
      `export function f(c) { let o; if (c) o = { m() { return 1 } }; return o.m(); }`,
      [anyAbs as never],
    );
    expect(litValue(r.result)).toEqual({ ok: true, value: 1 });
    expect(formatAbs(r.throws)).toContain("TypeError");
  });

  it("成员方法调用：联合被外层 fork 的快照复制后仍按臂合并处理（嵌套 fork 不退化）", () => {
    // 原生：c 真 ∧ d 真 → o.m() → 1；c 假 ∧ d 真 → undefined.m() → TypeError；d 假 → 0。
    // `o = o` 是为了把 o 放进外层 fork 的快照集：臂入口会把 o 回滚成 $copy 副本，
    // 后面的 o.m() 作用在**副本**上——臂合并标必须随副本迁移，否则 nullish 臂的抛丢失。
    const r = runF(
      `export function f(c, d) { let o; if (c) o = { m() { return 1 } }; let r = 0; if (d) { o = o; r = o.m(); } return r; }`,
      [anyAbs as never, anyAbs as never],
    );
    expect(formatAbs(r.result)).toContain("1");
    expect(formatAbs(r.result)).toContain("0");
    expect(formatAbs(r.throws)).toContain("TypeError");
  });

  it("全成员都写 nullish ⇒ 确定抛：result=never，throws 为载荷 join", () => {
    const r = runF(
      `export function f(c) { let o; if (c) o = null; else o = undefined; o.a = 2; return o; }`,
      [anyAbs as never],
    );
    expect(r.result.shape.k).toBe("never");
    expect(formatAbs(r.throws)).toContain("TypeError");
  });

  it("try/catch 吸收成员写 / 成员调用的抛：catch 分支与正常臂都保留，throws 折 never", () => {
    const write = runF(
      `export function f(c) { let o; if (c) o = { a: 1 }; try { o.a = 2; return o.a; } catch { return -1; } }`,
      [anyAbs as never],
    );
    expect(formatAbs(write.result)).toContain("-1");
    expect(formatAbs(write.result)).toContain("2");
    expect(formatAbs(write.throws)).toContain("never");
    const call = runF(
      `export function f(c) { let o; if (c) o = { m() { return 1 } }; try { return o.m(); } catch { return -1; } }`,
      [anyAbs as never],
    );
    expect(formatAbs(call.result)).toContain("-1");
    expect(litValue(call.result)).toEqual({ ok: false });
    expect(formatAbs(call.throws)).toContain("never");
  });

  it("delete：nullish 臂的删除走严格写（TypeError 出口），另一臂得到删键后的容器", () => {
    // 原生：truthy 臂 delete { a: 1 }.a → {}；falsy 臂 delete undefined.a → TypeError。
    const r = runF(
      `export function f(c) { let o; if (c) o = { a: 1 }; delete o.a; return o; }`,
      [anyAbs as never],
    );
    expect(r.result.shape.k).toBe("obj");
    expect(formatAbs(r.result)).not.toContain("a: 1");
    expect(formatAbs(r.throws)).toContain("TypeError");
  });

  it("下标写：对象臂落计算键、nullish 臂严格写 TypeError（此前整条写被丢弃）", () => {
    const r = runF(
      `export function f(c) { let o; if (c) o = { a: 1 }; o[0] = 2; return o; }`,
      [anyAbs as never],
    );
    expect(formatAbs(r.result)).toContain("2");
    expect(formatAbs(r.result)).toContain("a: 1");
    expect(formatAbs(r.throws)).toContain("TypeError");
  });

  it("in：prim 成员的硬抛是出口（boolean 值保留），nullish 成员仍只记 may-throw", () => {
    // 原生：truthy 臂 "a" in { a: 1 } → true；falsy 臂 "a" in 5 → TypeError。
    const prim = runF(
      `export function f(c) { let o; if (c) o = { a: 1 }; else o = 5; return "a" in o; }`,
      [anyAbs as never],
    );
    expect(litValue(prim.result)).toEqual({ ok: true, value: true });
    expect(formatAbs(prim.throws)).toContain("TypeError");
    // 负控制：nullish 成员按「守卫分支只走非空侧」折 boolean + 软 may-throw
    const nullish = runF(
      `export function f(c) { let o; if (c) o = { a: 1 }; return "a" in o; }`,
      [anyAbs as never],
    );
    expect(formatAbs(nullish.result)).toContain("boolean");
    expect(formatAbs(nullish.throws)).toContain("never");
  });

  it("length / 对象 rest：nullish 成员的抛是出口，另一臂的长度 / rest 值不再丢失", () => {
    const len = runF(
      `export function f(c) { let o; if (c) o = { a: 1 }; return o.length; }`,
      [anyAbs as never],
    );
    expect(litValue(len.result)).toEqual({ ok: true, value: undefined });
    expect(formatAbs(len.throws)).toContain("TypeError");
    const rest = runF(
      `export function f(c) { let o; if (c) o = { a: 1 }; const { a, ...r } = o; return r; }`,
      [anyAbs as never],
    );
    expect(formatAbs(rest.result)).not.toContain("undefined");
    expect(formatAbs(rest.throws)).toContain("TypeError");
  });
});

/**
 * 模块初始化期**直调注入模块表**的函数抛出（环境相关吸收，计划 §2.6 · 批 3）。
 *
 * 判据按被调者身份 + 模块初始化期：只有依赖模块导出的函数在模块体执行时抛出
 * 才吸收（结果折 unknown、继续装载、记一条诊断面记录）。用户代码自己的确定抛
 * 照旧中止装载（`nudo:module-eval-aborted` 面）。
 */
describe("模块初始化期跨模块调用抛出（环境相关）", () => {
  const DEP = "./dep.js";
  const thrower = (): Abs =>
    absFunction([], {
      apply: () => {
        throw new NudoThrow(errorTypeAbs("TypeError"));
      },
      fingerprint: "module-init-thrower",
    }) as Abs;
  const withModules = (src: string): Record<string, unknown> | undefined => {
    const mods = { [DEP]: { named: { boom: thrower() }, evaluated: true } };
    return tryRunTranspiled(src, { mode: "analyze", modules: mods as never });
  };

  it("依赖函数在顶层直调抛出：吸收为 unknown，模块照常装载", () => {
    const src = `import { boom } from "${DEP}";
boom();
export function f() { return 1; }`;
    const records: Array<{ name: string; cause: string; line?: number }> = [];
    setModuleInitThrowCollector((t) => records.push(t));
    let run: Record<string, unknown> | undefined;
    try {
      run = withModules(src);
    } finally {
      setModuleInitThrowCollector(null);
    }
    expect(run).toBeDefined();
    expect(litValue(callTranspiledExportFull(run!, "f", []).result)).toEqual({
      ok: true,
      value: 1,
    });
    expect(records).toHaveLength(1);
    expect(records[0]!.name).toBe("boom");
    expect(records[0]!.cause).toContain("TypeError");
    expect(records[0]!.line).toBe(2);
  });

  it("模块体 try/catch 内直调依赖函数抛出：进入原生 catch，不吸收、不记诊断", () => {
    // 顶层 try 的 $tryMark 必须生效（模块体有独立退出作用域）⇒ 吸收守卫
    // 看到用户 try 帧，NudoThrow 交给原生 catch 吸收。
    const src = `import { boom } from "${DEP}";
let v;
try { v = boom(); } catch { v = "caught"; }
export function f() { return v; }`;
    const records: Array<{ name: string; cause: string }> = [];
    setModuleInitThrowCollector((t) => records.push(t));
    let run: Record<string, unknown> | undefined;
    try {
      run = withModules(src);
    } finally {
      setModuleInitThrowCollector(null);
    }
    expect(run).toBeDefined();
    expect(litValue(callTranspiledExportFull(run!, "f", []).result)).toEqual({
      ok: true,
      value: "caught",
    });
    expect(records).toHaveLength(0);
  });

  it("模块体 try/catch 包裹本地抛出函数：catch 生效（对照）", () => {
    const src = `function local() { throw new TypeError("user"); }
let v;
try { v = local(); } catch { v = "caught"; }
export function f() { return v; }`;
    const run = withModules(src);
    expect(run).toBeDefined();
    expect(litValue(callTranspiledExportFull(run!, "f", []).result)).toEqual({
      ok: true,
      value: "caught",
    });
  });

  it("模块体嵌套 try + catch 重抛：外层 catch 吸收，不泄漏 try 标记", () => {
    const src = `import { boom } from "${DEP}";
let v;
try {
  try { v = boom(); } catch (e) { throw e; }
} catch {
  v = "caught";
}
export function f() { return v; }`;
    const records: Array<{ name: string; cause: string }> = [];
    setModuleInitThrowCollector((t) => records.push(t));
    let run: Record<string, unknown> | undefined;
    try {
      run = withModules(src);
    } finally {
      setModuleInitThrowCollector(null);
    }
    expect(run).toBeDefined();
    expect(litValue(callTranspiledExportFull(run!, "f", []).result)).toEqual({
      ok: true,
      value: "caught",
    });
    expect(records).toHaveLength(0);
  });

  it("对照：用户代码自己的顶层确定抛仍中止装载（不吸收）", () => {
    const src = `function local() { throw new TypeError("user"); }
local();
export function f() { return 1; }`;
    const records: unknown[] = [];
    setModuleInitThrowCollector((t) => records.push(t));
    let run: Record<string, unknown> | undefined;
    try {
      run = withModules(src);
    } finally {
      setModuleInitThrowCollector(null);
    }
    expect(run).toBeUndefined();
    expect(records).toHaveLength(0);
  });

  it("对照：依赖函数在**非**初始化期（导出函数体内）抛出仍照常进 throws 面", () => {
    const src = `import { boom } from "${DEP}";
export function f() { return boom(); }`;
    const run = withModules(src);
    expect(run).toBeDefined();
    const r = callTranspiledExportFull(run!, "f", []);
    expect(formatAbs(r.throws)).toContain("TypeError");
  });
});

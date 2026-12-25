/**
 * fork-callee-shadowed 精确遮蔽判定（声明边界链）：
 * - 被调方写的名字与调用方声明在**同一边界**（外层函数 / 块），内层 fork
 *   作用域没有同源重声明 ⇒ 快照按源名解析到的就是被调写的那个绑定 ⇒ 精确；
 * - 中间作用域确有重声明（遮蔽外层绑定）⇒ 仍必须 fail-closed，不得输出错值。
 */
import { describe, it, expect, beforeEach } from "vitest";
import { abs, anyAbs, litValue, type Abs } from "../abs.ts";
import { formatAbs } from "../format/format.ts";
import { transpileSource } from "../exec/transpile.ts";
import { runTranspiled, callTranspiledExportFull, tryRunTranspiledDetailed } from "../exec/run.ts";
import { unsupportedRecordsOf } from "../../internal.ts";
import { resetEngineCaches } from "./eval-helpers.ts";

function boolAbs(v: boolean): Abs {
  return abs({ k: "prim", type: "boolean" }, { op: "lit", value: v }, undefined, "exact");
}

function nativeCall(src: string, fnName: string, args: unknown[]): unknown {
  const code = src.replace(/\bexport\s+/g, "");
  // eslint-disable-next-line no-new-func
  return new Function("__args", `${code}\nreturn ${fnName}(...__args);`)(args);
}

const LEGACY_CELL = { cellPrototype: false } as const;

function analyze(src: string, legacyCell = false) {
  const attempt = tryRunTranspiledDetailed(src, {
    mode: "analyze",
    ...(legacyCell ? LEGACY_CELL : {}),
  });
  expect(attempt.fallback, src).toBeUndefined();
  const run = attempt.run!;
  return {
    run,
    reasons: unsupportedRecordsOf(run).map((r) => r.reason),
    call: (name: string, args: Abs[]) => callTranspiledExportFull(run, name, args).result,
  };
}

const stripConf = (s: string): string =>
  s.replace(/\s+#[a-z]+(\s+join\([^)]*\))?$/, "");

beforeEach(() => resetEngineCaches());

describe("fork 被调写遮蔽：声明边界链精确解析", () => {
  it("外层函数声明被调与其写的绑定，内层函数 fork 无重声明 ⇒ 精确且零降级", () => {
    const src = `export function outer(x) {
      let n = 0;
      function set() { n = 5; }
      function inner(c) { if (c) set(); return n; }
      return inner(x);
    }`;
    const a = analyze(src);
    expect(a.reasons).toEqual([]);
    expect(litValue(a.call("outer", [boolAbs(true)]))).toEqual({ ok: true, value: 5 });
    expect(litValue(a.call("outer", [boolAbs(false)]))).toEqual({ ok: true, value: 0 });
    expect(stripConf(formatAbs(a.call("outer", [anyAbs])))).toBe("5 | 0");
    for (const c of [true, false]) {
      expect(litValue(a.call("outer", [boolAbs(c)]))).toEqual({
        ok: true,
        value: nativeCall(src, "outer", [c]),
      });
    }
  });

  it("箭头被调 + 嵌套块 fork 无重声明（p-limit 形态）⇒ 精确且零降级", () => {
    const src = `export function f(c) {
      let activeCount = 0;
      const resumeNext = () => { activeCount++; };
      const enqueue = (flag) => {
        if (flag) resumeNext();
        return activeCount;
      };
      { return enqueue(c); }
    }`;
    const a = analyze(src);
    expect(a.reasons).toEqual([]);
    for (const c of [true, false]) {
      expect(litValue(a.call("f", [boolAbs(c)]))).toEqual({
        ok: true,
        value: nativeCall(src, "f", [c]),
      });
    }
    expect(stripConf(formatAbs(a.call("f", [anyAbs])))).toBe("1 | 0");
  });

  it("块内被调整体无重声明（同名声明在被调与 fork 的公共外层）⇒ 精确", () => {
    const src = `export function f(x) {
      let n = 0;
      function set() { n = 5; }
      { if (x) set(); }
      return n;
    }`;
    const a = analyze(src);
    expect(a.reasons).toEqual([]);
    expect(stripConf(formatAbs(a.call("f", [anyAbs])))).toBe("5 | 0");

    const blockSrc = `export function f(x) {
      let n = 0;
      function set() { n = 5; }
      {
        let local = 1;
        if (x) set();
      }
      return n;
    }`;
    const b = analyze(blockSrc);
    expect(b.reasons).toEqual([]);
    expect(stripConf(formatAbs(b.call("f", [anyAbs])))).toBe("5 | 0");
  });

  it("中间作用域确有重声明（外层模块被调写被遮蔽）⇒ 仍 fail-closed", () => {
    const src = `let n = 0;
function set() { n = 5; }
export function outer(x) {
  let n = 0;
  function inner(c) { if (c) set(); return n; }
  return inner(x);
}`;
    expect(() => transpileSource(src, { source: src, ...LEGACY_CELL })).toThrow(
      /fork-callee-shadowed:n/,
    );
    const a = analyze(src, true);
    expect(a.reasons).toContain("fork-callee-shadowed:n");
    expect(a.call("outer", [anyAbs]).shape.k).toBe("unknown");
  });

  it("循环头 let 绑定 / 函数级 var 遮蔽外层被调写 ⇒ 仍 fail-closed", () => {
    const cases: Array<[string, string]> = [
      [
        "for-header-let",
        `export function f(x) {
          let n = 0;
          function set() { n = 5; }
          for (let n = 0; n < 1; n++) { if (x) set(); }
          return n;
        }`,
      ],
      [
        "function-var",
        `let n = 0;
        function set() { n = 5; }
        export function f(x) {
          var n = 0;
          if (x) set();
          return n;
        }`,
      ],
    ];
    for (const [label, src] of cases) {
      expect(() => transpileSource(src, { source: src, ...LEGACY_CELL }), label).toThrow(
        /fork-callee-shadowed:n/,
      );
      const a = analyze(src, true);
      expect(a.reasons, label).toContain("fork-callee-shadowed:n");
      expect(a.call("f", [anyAbs]).shape.k, label).toBe("unknown");
    }
  });

  it("catch 形参遮蔽仍 fail-closed（边界额外遮蔽名不丢失）", () => {
    const src = `export function f(x) {
      let n = 0;
      function set() { n = 5; }
      try { throw 1; } catch (n) { if (x) { set(); } }
      return n;
    }`;
    const a = analyze(src, true);
    expect(a.reasons.some((r) => r.startsWith("fork-callee-shadowed"))).toBe(true);
    expect(a.call("f", [anyAbs]).shape.k).toBe("unknown");
  });
});

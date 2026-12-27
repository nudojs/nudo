/**
 * Phase 4 cell 原型（flag 驱动）行为/边界回归。
 *
 * 覆盖：单函数捕获 let、嵌套 fork/switch、循环体每轮 cell、逃逸闭包 /
 * copyEscapedForkArm、动态被调从 fail-closed 变精确、未覆盖绑定保持原样。
 */
import { describe, it, expect, beforeEach } from "vitest";
import { abs, anyAbs, litValue, type Abs } from "../abs.ts";
import { formatAbs } from "../format/format.ts";
import { joinObjects } from "../objects.ts";
import { $cellGet, $cellNew } from "../exec/runtime/cell.ts";
import { transpileModule, transpileSource } from "../exec/transpile.ts";
import { tryRunTranspiledDetailed, callTranspiledExportFull } from "../exec/run.ts";
import { unsupportedRecordsOf } from "../../internal.ts";
import { resetEngineCaches } from "./eval-helpers.ts";

function boolAbs(v: boolean): Abs {
  return abs({ k: "prim", type: "boolean" }, { op: "lit", value: v }, undefined, "exact");
}

function numAbs(v: number): Abs {
  return abs({ k: "prim", type: "number" }, { op: "lit", value: v }, undefined, "exact");
}

const stripConf = (s: string): string =>
  s.replace(/\s+#[a-z]+(\s+join\([^)]*\))?$/, "");

function runCell(src: string) {
  const attempt = tryRunTranspiledDetailed(src, { mode: "analyze", cellPrototype: true });
  expect(attempt.fallback).toBeUndefined();
  const run = attempt.run!;
  return {
    run,
    reasons: unsupportedRecordsOf(run).map((r) => r.reason),
    call: (fn: string, args: Abs[]) => callTranspiledExportFull(run, fn, args),
  };
}

/** 原生 JS oracle（Node new Function）——用于 cell 化的逐值差分测试。 */
function nativeCall(src: string, fn: string, args: unknown[] = []): unknown {
  const body = src.replace(/\bexport\s+/g, "");
  // eslint-disable-next-line no-new-func
  const factory = new Function(`${body}\nreturn ${fn};`) as () => (...a: unknown[]) => unknown;
  return factory()(...args);
}

/** 引擎具体值与原生结果逐值对比（native-diff）。 */
function expectNativeExact(src: string, fn: string, args: unknown[], absArgs: Abs[]): void {
  const nativeVal = nativeCall(src, fn, args);
  const { call, reasons } = runCell(src);
  expect(reasons).toEqual([]);
  const lv = litValue(call(fn, absArgs).result);
  expect(lv.ok).toBe(true);
  if (lv.ok) expect(lv.value).toBe(nativeVal);
}

beforeEach(() => resetEngineCaches());

const BASIC = `export function f(c) {
  let n = 0;
  function set() { n = 5; }
  if (c) set();
  return n;
}`;

describe("cell prototype: captured mutable let", () => {
  it("defaults on; explicit opt-out emits no cell ops and is unchanged", () => {
    const def = transpileSource(BASIC, { filename: "/t/cell.js" });
    const off = transpileSource(BASIC, { filename: "/t/cell.js", cellPrototype: false });
    const on = transpileSource(BASIC, { filename: "/t/cell.js", cellPrototype: true });
    expect(def).toBe(on);
    expect(off).not.toContain("$cellNew");
    expect(off).not.toContain("$cellGet");
    expect(off).not.toContain("$cellSet");
    expect(off).not.toContain("__nudoCell_");
    expect(on).toContain("let __nudoCell_n = $cellNew($lit(0));");
    expect(on).toMatch(/\$cellSet\(__nudoCell_n, [\w$]+\)/);
    expect(on).toContain("$cellGet(__nudoCell_n)");
    expect(on.split("\n")[1]).toContain("$cellNew");
    // clone 改写不得污染 parse-source 缓存树
    expect(transpileSource(BASIC, { filename: "/t/cell.js" })).toBe(on);
  });

  it("concrete conditions and abstract join stay native-exact", () => {
    const { call, reasons } = runCell(BASIC);
    expect(reasons).toEqual([]);
    expect(stripConf(formatAbs(call("f", [boolAbs(true)]).result))).toBe("5");
    expect(stripConf(formatAbs(call("f", [boolAbs(false)]).result))).toBe("0");
    expect(stripConf(formatAbs(call("f", [anyAbs]).result))).toBe("5 | 0");
  });

  it("nested fork + switch + compound assignment", () => {
    const src = `export function f(c, k) {
      let n = 0;
      function bump(v) { n += v; }
      if (c) {
        switch (k) {
          case 1: bump(2); break;
          default: bump(3); break;
        }
      } else {
        bump(1);
      }
      return n;
    }`;
    const { call, reasons } = runCell(src);
    expect(reasons).toEqual([]);
    expect(stripConf(formatAbs(call("f", [boolAbs(true), numAbs(1)]).result))).toBe("2");
    expect(stripConf(formatAbs(call("f", [boolAbs(true), numAbs(2)]).result))).toBe("3");
    expect(stripConf(formatAbs(call("f", [boolAbs(false), numAbs(1)]).result))).toBe("1");
    expect(stripConf(formatAbs(call("f", [boolAbs(true), anyAbs]).result))).toBe("2 | 3");
  });

  it("object shorthand read keeps key and reads the cell", () => {
    const src = `export function f(c) {
      let n = 1;
      function set() { n = 2; }
      if (c) set();
      const o = { n };
      return o.n;
    }`;
    const { call, reasons } = runCell(src);
    expect(reasons).toEqual([]);
    expect(stripConf(formatAbs(call("f", [boolAbs(true)]).result))).toBe("2");
    expect(stripConf(formatAbs(call("f", [boolAbs(false)]).result))).toBe("1");
    expect(stripConf(formatAbs(call("f", [anyAbs]).result))).toBe("2 | 1");
  });

  it("loop body let allocates a fresh cell per iteration", () => {
    const src = `export function f() {
      let out = 0;
      for (let i = 0; i < 2; i++) {
        let x = i;
        const get = () => x;
        if (i === 0) x = 7;
        if (i === 1) out = get();
      }
      return out;
    }`;
    const { call, reasons } = runCell(src);
    expect(reasons).toEqual([]);
    expect(stripConf(formatAbs(call("f", []).result))).toBe("1");
  });

  it("escaped closure returned from a fork arm still sees its cell value", () => {
    const src = `function make(c) {
      let n = 1;
      const set = (v) => { n = v; };
      if (c) {
        set(5);
        return () => n;
      }
      return () => n;
    }
    export function f(c) {
      const get = make(c);
      return get();
    }`;
    const { call, reasons } = runCell(src);
    expect(reasons).toEqual([]);
    expect(stripConf(formatAbs(call("f", [boolAbs(true)]).result))).toBe("5");
    expect(stripConf(formatAbs(call("f", [boolAbs(false)]).result))).toBe("1");
    expect(stripConf(formatAbs(call("f", [anyAbs]).result))).toBe("5 | 1");
  });

  it("arm-created cell escaping through a returned closure keeps its value", () => {
    const src = `function make(c) {
      if (c) {
        let x = 2;
        return () => x;
      }
      let x = 3;
      return () => x;
    }
    export function f(c) {
      const get = make(c);
      return get();
    }`;
    const { call, reasons } = runCell(src);
    expect(reasons).toEqual([]);
    expect(stripConf(formatAbs(call("f", [boolAbs(true)]).result))).toBe("2");
    expect(stripConf(formatAbs(call("f", [boolAbs(false)]).result))).toBe("3");
    expect(stripConf(formatAbs(call("f", [anyAbs]).result))).toBe("2 | 3");
  });

  it("dynamic callback write no longer forces fail-closed once binding is a cell", () => {
    const src = `export function f(c) {
      let n = 0;
      function set() { n = 5; }
      const fns = [set];
      if (c) fns[0]();
      return n;
    }`;
    const { call, reasons } = runCell(src);
    expect(reasons).toEqual([]);
    expect(stripConf(formatAbs(call("f", [boolAbs(true)]).result))).toBe("5");
    expect(stripConf(formatAbs(call("f", [boolAbs(false)]).result))).toBe("0");
    expect(stripConf(formatAbs(call("f", [anyAbs]).result))).toBe("5 | 0");
    // 对照：显式 opt-out 保留旧 fork-dynamic-callee fail-closed。
    const off = tryRunTranspiledDetailed(src, { mode: "analyze", cellPrototype: false });
    expect(off.fallback).toBeUndefined();
    expect(unsupportedRecordsOf(off.run!).map((r) => r.reason)).toEqual([
      "fork-dynamic-callee",
    ]);
    expect(formatAbs(callTranspiledExportFull(off.run!, "f", [anyAbs]).result)).toMatch(
      /^unknown\b/,
    );
  });

  it("var cell exists before declaration and var initializer runs in source order", () => {
    const src = `export function f() {
      function get() { return n; }
      const before = get();
      var n = 7;
      return before === undefined ? get() : -1;
    }`;
    expect(stripConf(formatAbs(runCell(src).call("f", []).result))).toBe("7");
  });

  it("logical assignment RHS stays short-circuited", () => {
    const src = `export function f() {
      let n = 1;
      let hits = 0;
      const get = () => n;
      function run() {
        n ||= (hits = hits + 1, 2);
        n &&= (hits = hits + 1, 3);
        n ??= (hits = hits + 1, 4);
        return get() * 10 + hits;
      }
      return run();
    }`;
    expect(stripConf(formatAbs(runCell(src).call("f", []).result))).toBe("31");
  });

  it("eligible siblings still cellize while an unsupported binding keeps fail-closed", () => {
    // Nested-block function declarations remain fail-closed (Annex B hoisting
    // ambiguity): the dynamic callee write to `g` keeps the existing
    // fork-dynamic-callee fail-closed path while sibling `n` is still eligible.
    const src = `export function f(c) {
      let n = 0;
      if (c) {
        function g() { return 0; }
        function setAll() { n = 1; g = 2; }
        const fns = [setAll];
        if (c) fns[0]();
      }
      return n;
    }`;
    const { run, call } = runCell(src);
    expect(() =>
      transpileSource(src, { filename: "/t/cell.js", cellPrototype: true }),
    ).toThrow(/fork-dynamic-callee/);
    expect(unsupportedRecordsOf(run).map((r) => r.reason)).toContain(
      "fork-dynamic-callee",
    );
    expect(formatAbs(call("f", [anyAbs]).result)).toMatch(/^unknown\b/);
  });

  it("var declaration inside a block keeps hoisted undefined when not executed", () => {
    const src = `export function f(c) {
      function set() { n = 5; }
      if (c) { var n = 0; }
      return n;
    }`;
    const { call, reasons } = runCell(src);
    expect(reasons).toEqual([]);
    expect(stripConf(formatAbs(call("f", [boolAbs(true)]).result))).toBe("0");
    expect(stripConf(formatAbs(call("f", [boolAbs(false)]).result))).toBe("undefined");
  });

  it("captured mutable parameter on an arrow body is cellized", () => {
    const src = `export function f(c, p) {
      const run = (q) => {
        function bump() { q += 2; }
        if (c) bump();
        return q;
      };
      return run(p);
    }`;
    const { call, reasons } = runCell(src);
    expect(reasons).toEqual([]);
    expect(stripConf(formatAbs(call("f", [boolAbs(true), numAbs(1)]).result))).toBe("3");
    expect(stripConf(formatAbs(call("f", [boolAbs(false), numAbs(1)]).result))).toBe("1");
  });

  it("captured mutable parameter on a class method is cellized", () => {
    const src = `class C {
      m(c, p) {
        function bump() { p += 2; }
        if (c) bump();
        return p;
      }
    }
    export function f(c, p) {
      const obj = new C();
      return obj.m(c, p);
    }`;
    const { call, reasons } = runCell(src);
    expect(reasons).toEqual([]);
    expect(stripConf(formatAbs(call("f", [boolAbs(true), numAbs(1)]).result))).toBe("3");
    expect(stripConf(formatAbs(call("f", [boolAbs(false), numAbs(1)]).result))).toBe("1");
  });

  it("cellizing the outer let removes the catch-param shadow fail-closed boundary", () => {
    const src = `export function f(x) {
      let n = 0;
      function set() { n = 5; }
      try { throw 1; } catch (n) { if (x) { set(); } }
      return n;
    }`;
    const { call, reasons } = runCell(src);
    expect(reasons).toEqual([]);
    expect(stripConf(formatAbs(call("f", [boolAbs(true)]).result))).toBe("5");
    expect(stripConf(formatAbs(call("f", [boolAbs(false)]).result))).toBe("0");
  });

  it("captured mutable var uses hoisted cell while preserving var init timing", () => {
    const src = `export function f(c) {
      function set() { n = 5; }
      var n = 0;
      if (c) set();
      return n;
    }`;
    const { call, reasons } = runCell(src);
    expect(reasons).toEqual([]);
    expect(stripConf(formatAbs(call("f", [boolAbs(true)]).result))).toBe("5");
    expect(stripConf(formatAbs(call("f", [boolAbs(false)]).result))).toBe("0");
    expect(
      transpileSource(src, { filename: "/t/cell.js", cellPrototype: true }),
    ).toContain("$cellNew()");
  });

  it("captured mutable simple parameter is initialized from the normalized parameter", () => {
    const src = `export function f(c, p) {
      function bump() { p += 2; }
      if (c) bump();
      return p;
    }`;
    const { call, reasons } = runCell(src);
    expect(reasons).toEqual([]);
    expect(stripConf(formatAbs(call("f", [boolAbs(true), numAbs(1)]).result))).toBe("3");
    expect(stripConf(formatAbs(call("f", [boolAbs(false), numAbs(1)]).result))).toBe("1");
    expect(stripConf(formatAbs(call("f", [boolAbs(true), anyAbs]).result))).not.toContain(
      "unknown",
    );
  });

  it("prefix and postfix updates preserve numeric and old-value semantics", () => {
    const post = `export function f() {
      let n = 1;
      const read = () => n;
      const old = n++;
      return old * 10 + read();
    }`;
    const pre = `export function f() {
      let n = 1;
      const read = () => n;
      const next = ++n;
      return next * 10 + read();
    }`;
    const sub = `export function f() {
      let n = 5;
      const read = () => n;
      const old = n--;
      return old * 10 + read();
    }`;
    const stringInc = `export function f() {
      let n = "5";
      const read = () => n;
      const old = n++;
      return old * 100 + read();
    }`;
    expect(stripConf(formatAbs(runCell(post).call("f", []).result))).toBe("12");
    expect(stripConf(formatAbs(runCell(pre).call("f", []).result))).toBe("22");
    expect(stripConf(formatAbs(runCell(sub).call("f", []).result))).toBe("54");
    expect(stripConf(formatAbs(runCell(stringInc).call("f", []).result))).toBe("506");
  });

  it("logical assignments short-circuit and write through the cell", () => {
    const orSrc = `export function f(c) {
      let n = 0;
      function set() { n ||= 5; }
      if (c) set();
      return n;
    }`;
    const andSrc = `export function f(c) {
      let n = 1;
      function set() { n &&= 7; }
      if (c) set();
      return n;
    }`;
    const nullishKeep = `export function f(c) {
      let n = 0;
      function set() { n ??= 9; }
      if (c) set();
      return n;
    }`;
    const nullishWrite = `export function f(c) {
      let n = null;
      function set() { n ??= 9; }
      if (c) set();
      return n;
    }`;
    expect(stripConf(formatAbs(runCell(orSrc).call("f", [boolAbs(true)]).result))).toBe("5");
    expect(stripConf(formatAbs(runCell(andSrc).call("f", [boolAbs(true)]).result))).toBe("7");
    expect(stripConf(formatAbs(runCell(nullishKeep).call("f", [boolAbs(true)]).result))).toBe("0");
    expect(stripConf(formatAbs(runCell(nullishWrite).call("f", [boolAbs(true)]).result))).toBe("9");
  });

  it("multiple declarators are split safely and only eligible bindings become cells", () => {
    const src = `export function f(c) {
      let a = 0, b = 1, c2 = 2;
      function set() { a = 5; c2 = 7; }
      if (c) set();
      return a + b + c2;
    }`;
    const { call, reasons } = runCell(src);
    expect(reasons).toEqual([]);
    expect(stripConf(formatAbs(call("f", [boolAbs(true)]).result))).toBe("13");
    expect(stripConf(formatAbs(call("f", [boolAbs(false)]).result))).toBe("3");
    const code = transpileSource(src, { filename: "/t/cell.js", cellPrototype: true });
    expect(code).toContain("__nudoCell_a");
    expect(code).toContain("__nudoCell_c2");
    expect(code).not.toContain("__nudoCell_b");
  });

  it("an unsupported captured binding does not block eligible siblings", () => {
    const src = `export function f(c, a, b = a) {
      let n = 0;
      function set() { n = 5; }
      function setA() { a = 2; }
      if (c) set();
      return n;
    }`;
    const { call, reasons } = runCell(src);
    expect(reasons).toEqual([]);
    expect(stripConf(formatAbs(call("f", [boolAbs(true), numAbs(1), numAbs(1)]).result))).toBe("5");
    expect(stripConf(formatAbs(call("f", [boolAbs(false), numAbs(1), numAbs(1)]).result))).toBe("0");
    const code = transpileSource(src, { filename: "/t/cell.js", cellPrototype: true });
    expect(code).toContain("__nudoCell_n");
    expect(code).not.toContain("__nudoCell_a");
  });

  it("unsupported captured bindings keep the old non-cell path", () => {
    const paramDefaultBackRef = `export function f(a, b = a) {
      function set() { a = 2; }
      set();
      return b;
    }`;
    const selfInitHeader = `export function f() {
      const get = () => i;
      for (let i = i; i < 2; i++) { get(); }
      return get();
    }`;
    const selfDefaultPattern = `export function f() {
      const get = () => x;
      for (let { x = x } = {}; x < 2; x++) { get(); }
      return get();
    }`;
    for (const src of [
      paramDefaultBackRef,
      selfInitHeader,
      selfDefaultPattern,
    ]) {
      const code = transpileSource(src, { filename: "/t/cell.js", cellPrototype: true });
      expect(code).not.toMatch(/\$cellNew\(/);
      expect(code).not.toMatch(/\$cellGet\(/);
      expect(code).not.toContain("__nudoCell_");
    }
  });
});

describe("cell prototype: expanded boundaries", () => {
  it("destructuring declarations create cells at each binding position", () => {
    const objectSrc = `export function f(c) {
      let { a, b: d = 2, ...r } = { a: 1, b: 3, x: 4 };
      function set() { a = 5; d = 6; r = { x: 9 }; }
      if (c) set();
      return a + d + r.x;
    }`;
    const obj = runCell(objectSrc);
    expect(obj.reasons).toEqual([]);
    expect(stripConf(formatAbs(obj.call("f", [boolAbs(true)]).result))).toBe("20");
    expect(stripConf(formatAbs(obj.call("f", [boolAbs(false)]).result))).toBe("8");

    const arraySrc = `export function f(c) {
      let [a, ...r] = [1, 2, 3];
      function set() { [a] = [4]; r = []; }
      if (c) set();
      return a * 10 + r.length;
    }`;
    const arr = runCell(arraySrc);
    expect(arr.reasons).toEqual([]);
    expect(stripConf(formatAbs(arr.call("f", [boolAbs(true)]).result))).toBe("40");
    expect(stripConf(formatAbs(arr.call("f", [boolAbs(false)]).result))).toBe("12");
  });

  it("var destructuring hoists the cell and writes it at the declaration point", () => {
    const src = `export function f(c) {
      function get() { return a; }
      function set() { a = 9; }
      const before = get();
      var { a } = { a: 7 };
      if (c) set();
      return before === undefined ? get() : -1;
    }`;
    const { call, reasons } = runCell(src);
    expect(reasons).toEqual([]);
    expect(stripConf(formatAbs(call("f", [boolAbs(true)]).result))).toBe("9");
    expect(stripConf(formatAbs(call("f", [boolAbs(false)]).result))).toBe("7");
    expect(
      transpileSource(src, { filename: "/t/cell.js", cellPrototype: true }),
    ).toContain("__nudoCell_a");
  });

  it("destructuring assignments preserve target order and swap semantics", () => {
    const computedSrc = `export function f(c) {
      let a = 1, b = 2;
      function set() {
        ({ [a]: a, b = 7 } = { 1: 5, b: void 0 });
      }
      if (c) set();
      return a * 10 + b;
    }`;
    const computed = runCell(computedSrc);
    expect(computed.reasons).toEqual([]);
    expect(stripConf(formatAbs(computed.call("f", [boolAbs(true)]).result))).toBe("57");
    expect(stripConf(formatAbs(computed.call("f", [boolAbs(false)]).result))).toBe("12");

    const swapSrc = `export function f(c) {
      let a = 1, b = 2;
      function set() { [a, b] = [b, a]; }
      if (c) set();
      return a * 10 + b;
    }`;
    const swap = runCell(swapSrc);
    expect(swap.reasons).toEqual([]);
    expect(stripConf(formatAbs(swap.call("f", [boolAbs(true)]).result))).toBe("21");
    expect(stripConf(formatAbs(swap.call("f", [boolAbs(false)]).result))).toBe("12");
  });

  it("default, destructured and rest parameters feed body-top cells", () => {
    const defaultSrc = `function run(c, p = 5) {
      function set() { p += 2; }
      if (c) set();
      return p;
    }
    export function f(c) { return run(c); }`;
    const def = runCell(defaultSrc);
    expect(def.reasons).toEqual([]);
    expect(stripConf(formatAbs(def.call("f", [boolAbs(true)]).result))).toBe("7");
    expect(stripConf(formatAbs(def.call("f", [boolAbs(false)]).result))).toBe("5");

    const patternSrc = `function run(c, { a, b: d = 2 }, ...rest) {
      function set() { a += 1; d += 1; rest = [9, 8]; }
      if (c) set();
      return a * 100 + d * 10 + rest.length;
    }
    export function f(c) { return run(c, { a: 1, b: 3 }, 1, 2, 3); }`;
    const pat = runCell(patternSrc);
    expect(pat.reasons).toEqual([]);
    expect(stripConf(formatAbs(pat.call("f", [boolAbs(true)]).result))).toBe("242");
    expect(stripConf(formatAbs(pat.call("f", [boolAbs(false)]).result))).toBe("133");
  });

  it("for-of and for-in header cells are fresh per iteration", () => {
    const forOfSrc = `export function f(c) {
      let out = 0;
      const fns = [];
      for (let x of [1, 2, 3]) {
        const get = () => x;
        if (c) x = x + 10;
        out += x;
        fns.push(get);
      }
      return out + fns[0]();
    }`;
    const forOf = runCell(forOfSrc);
    expect(forOf.reasons).toEqual([]);
    expect(stripConf(formatAbs(forOf.call("f", [boolAbs(true)]).result))).toBe("47");
    expect(stripConf(formatAbs(forOf.call("f", [boolAbs(false)]).result))).toBe("7");

    const forInSrc = `export function f(c) {
      let out = 0;
      const fns = [];
      for (let k in { a: 1, b: 2 }) {
        const get = () => k;
        if (c) k = k + "!";
        out += k.length;
        fns.push(get);
      }
      return out + fns[0]().length;
    }`;
    const forIn = runCell(forInSrc);
    expect(forIn.reasons).toEqual([]);
    expect(stripConf(formatAbs(forIn.call("f", [boolAbs(true)]).result))).toBe("6");
    expect(stripConf(formatAbs(forIn.call("f", [boolAbs(false)]).result))).toBe("3");
  });

  it("single-statement for-of body is wrapped with its per-iteration cell", () => {
    const src = `export function f(c) {
      let out = 0;
      for (let x of [1, 2]) (() => { if (c) x = 5; out += x; })();
      return out;
    }`;
    const { call, reasons } = runCell(src);
    expect(reasons).toEqual([]);
    expect(stripConf(formatAbs(call("f", [boolAbs(true)]).result))).toBe("10");
    expect(stripConf(formatAbs(call("f", [boolAbs(false)]).result))).toBe("3");
  });

  it("module-level mutable let/var are cellized; exported bindings stay untouched", () => {
    const letSrc = `let silent = false;
    function set(v) { silent = !!v; }
    export function f(c) {
      if (c) set(true);
      return silent;
    }`;
    const letRun = runCell(letSrc);
    expect(letRun.reasons).toEqual([]);
    expect(stripConf(formatAbs(letRun.call("f", [boolAbs(false)]).result))).toBe("false");
    expect(stripConf(formatAbs(letRun.call("f", [boolAbs(true)]).result))).toBe("true");

    const varSrc = `var n = 0;
    export function f(c) {
      function inc() { n += 1; }
      if (c) inc();
      return n;
    }`;
    const varRun = runCell(varSrc);
    expect(varRun.reasons).toEqual([]);
    expect(stripConf(formatAbs(varRun.call("f", [boolAbs(false)]).result))).toBe("0");
    expect(stripConf(formatAbs(varRun.call("f", [boolAbs(true)]).result))).toBe("1");

    const exportedSrc = `export let x = 0;
    export function f(c) {
      function set() { x = 1; }
      if (c) set();
      return x;
    }`;
    const code = transpileSource(exportedSrc, {
      filename: "/t/cell.js",
      cellPrototype: true,
    });
    expect(code).not.toContain("__nudoCell_x");
    const exported = runCell(exportedSrc);
    expect(stripConf(formatAbs(exported.call("f", [boolAbs(true)]).result))).toBe("1");
  });

  it("module-level destructured let/var record source names through $cellGet", () => {
    const letSrc = `let { a, b } = { a: 1, b: 2 };
    export function f(c) {
      function set() { a = 5; }
      if (c) set();
      return a * 10 + b;
    }`;
    const letCode = transpileSource(letSrc, { filename: "/t/mod-let.js", cellPrototype: true });
    expect(letCode).toContain('$recordBinding("a", $cellGet(__nudoCell_a));');
    expect(letCode).toContain('$recordBinding("b", b);');
    expect(letCode).not.toContain('$recordBinding("a", a);');
    const letRun = runCell(letSrc);
    expect(letRun.reasons).toEqual([]);
    expect(stripConf(formatAbs(letRun.call("f", [boolAbs(false)]).result))).toBe("12");
    expect(stripConf(formatAbs(letRun.call("f", [boolAbs(true)]).result))).toBe("52");

    // var destructuring: cell hoisted before the declaration point, then set at
    // the original binding position; recordBinding must read the cell value and
    // must not emit the old internal cell variable name.
    const varSrc = `var { a, b } = { a: 1, b: 2 };
    export function f(c) {
      function set() { a = 5; }
      if (c) set();
      return a * 10 + b;
    }`;
    const varCode = transpileSource(varSrc, { filename: "/t/mod-var.js", cellPrototype: true });
    expect(varCode).toContain('$recordBinding("a", $cellGet(__nudoCell_a));');
    expect(varCode).toContain('$recordBinding("b", b);');
    expect(varCode).not.toContain('$recordBinding("a", a);');
    const varRun = runCell(varSrc);
    expect(varRun.reasons).toEqual([]);
    expect(stripConf(formatAbs(varRun.call("f", [boolAbs(false)]).result))).toBe("12");
    expect(stripConf(formatAbs(varRun.call("f", [boolAbs(true)]).result))).toBe("52");
  });
});

describe("cell prototype: function/class declarations and module for-var heads", () => {
  it("captured mutable function declarations are hoisted cells with live closure writes", () => {
    const src = `export function f(c) {
      const first = target();
      function target() { return 1; }
      function set() { target = () => 2; }
      const fns = [set];
      if (c) fns[0]();
      return first * 10 + target();
    }`;
    expectNativeExact(src, "f", [true], [boolAbs(true)]);
    expectNativeExact(src, "f", [false], [boolAbs(false)]);
    const code = transpileSource(src, { filename: "/t/cell-fn-decl.js", cellPrototype: true });
    expect(code).toContain("__nudoCell_target");
    expect(code).toContain("$cellNew(target)");
    expect(code).toContain("$cellSet(__nudoCell_target,");
    expect(code).toContain("$cellGet(__nudoCell_target)");
  });

  it("function declaration recursion observes reassignment through the same cell", () => {
    const src = `export function f(c) {
      function g(n) { return n <= 0 ? 1 : g(n - 1) + 1; }
      function set() { g = () => 0; }
      if (c) set();
      return g(2);
    }`;
    expectNativeExact(src, "f", [true], [boolAbs(true)]);
    expectNativeExact(src, "f", [false], [boolAbs(false)]);
  });

  it("class declaration keeps TDZ and inner class-name binding while outer writes use a cell", () => {
    const src = `export function f(c) {
      let before = "none";
      try { typeof C; } catch (e) { before = "tdz"; }
      class C { m() { return C; } }
      const orig = C;
      function set() { C = 7; }
      if (c) set();
      return before + ":" + typeof C + ":" + ((new orig()).m() === orig);
    }`;
    expectNativeExact(src, "f", [true], [boolAbs(true)]);
    expectNativeExact(src, "f", [false], [boolAbs(false)]);
    const code = transpileSource(src, { filename: "/t/cell-class-decl.js", cellPrototype: true });
    expect(code).toContain("__nudoCell_C");
    expect(code).toContain("$cellNew(C)");
  });

  it("module top-level class declarations are cells with live host exports and ESM fail-closed", () => {
    const src = `export class C { m() { return C; } }
    export function set() { C = 5; }
    export function read() { return typeof C; }`;
    const host = transpileModule(src, { target: "host", cellPrototype: true });
    expect(host.code).toContain("__nudoCell_C");
    expect(host.code).toContain('__nudoExportLazy("C", () => $cellGet(__nudoCell_C));');
    expect(host.meta.cellExports?.get("C")).toBe("__nudoCell_C");
    const { reasons, call } = runCell(src);
    expect(reasons).toEqual([]);
    expect(litValue(call("read", []).result)).toEqual({ ok: true, value: "function" });
    call("set", []);
    expect(litValue(call("read", []).result)).toEqual({ ok: true, value: "number" });
    const esm = transpileSource(src, {
      filename: "/t/cell-esm-export-class.js",
      target: "esm",
      cellPrototype: true,
    });
    expect(esm).not.toContain("__nudoCell_C");
  });

  it("module top-level classic and for-of var headers use module hoisted cells with shared closures", () => {
    const expectExecNativeExact = (
      src: string,
      args: unknown[],
      absArgs: Abs[],
    ): void => {
      const nativeVal = nativeCall(src, "f", args);
      const attempt = tryRunTranspiledDetailed(src, {
        mode: "exec",
        cellPrototype: true,
      });
      expect(attempt.fallback).toBeUndefined();
      const run = attempt.run!;
      expect(unsupportedRecordsOf(run).map((r) => r.reason)).toEqual([]);
      const lv = litValue(callTranspiledExportFull(run, "f", absArgs).result);
      expect(lv).toEqual({ ok: true, value: nativeVal });
    };
    const classicSrc = `export function shared() { return i; }
    for (var i = 0; i < 3; i++) {}
    export function f(c) {
      function set(v) { i = v; }
      if (c) set(9);
      return shared() * 100 + shared() * 10 + i;
    }`;
    expectExecNativeExact(classicSrc, [true], [boolAbs(true)]);
    expectExecNativeExact(classicSrc, [false], [boolAbs(false)]);
    const classicCode = transpileSource(classicSrc, {
      filename: "/t/cell-module-classic-forvar.js",
      cellPrototype: true,
    });
    expect(classicCode).toContain("__nudoCell_i");
    expect(classicCode).not.toContain("for (var i =");

    const forOfSrc = `export function shared() { return x; }
    for (var x of [1, 2, 3]) {}
    export function f(c) {
      function set(v) { x = v; }
      if (c) set(7);
      return shared() * 100 + shared() * 10 + x;
    }`;
    expectExecNativeExact(forOfSrc, [true], [boolAbs(true)]);
    expectExecNativeExact(forOfSrc, [false], [boolAbs(false)]);
    const forOfCode = transpileSource(forOfSrc, {
      filename: "/t/cell-module-forof-var.js",
      cellPrototype: true,
    });
    expect(forOfCode).toContain("__nudoCell_x");
    expect(forOfCode).toContain("__nudoCellLoopVal");
  });

  it("module top-level for-var exports stay live on host and fail closed on ESM target", () => {
    const forOfExport = `for (var x of [1, 2]) {}
    export { x };
    export function set(v) { x = v; }`;
    const host = transpileModule(forOfExport, { target: "host", cellPrototype: true });
    expect(host.code).toContain("__nudoCell_x");
    expect(host.code).toContain('__nudoExportLazy("x", () => $cellGet(__nudoCell_x));');
    expect(host.meta.cellExports?.get("x")).toBe("__nudoCell_x");
    const { run, reasons, call } = runCell(forOfExport);
    expect(reasons).toEqual([]);
    expect(litValue(run.x as never)).toEqual({ ok: true, value: 2 });
    call("set", [numAbs(5)]);
    expect(litValue(run.x as never)).toEqual({ ok: true, value: 5 });

    const classicExport = `for (var y = 0; y < 2; y++) {}
    export { y };
    export function setY(v) { y = v; }`;
    for (const src of [forOfExport, classicExport]) {
      const esm = transpileSource(src, {
        filename: "/t/cell-esm-module-forvar.js",
        target: "esm",
        cellPrototype: true,
      });
      expect(esm).not.toContain("__nudoCell_");
    }
  });

  it("module top-level function declarations are cells with live host exports and ESM fail-closed", () => {
    const privateSrc = `function g() { return 1; }
    export function set() { g = () => 2; }
    export function read() { return g(); }`;
    const privateHost = transpileModule(privateSrc, { target: "host", cellPrototype: true });
    expect(privateHost.code).toContain("__nudoCell_g");
    expect(privateHost.meta.cellExports?.get("g")).toBe("__nudoCell_g");
    const privateRun = runCell(privateSrc);
    expect(privateRun.reasons).toEqual([]);
    expect(stripConf(formatAbs(privateRun.call("read", []).result))).toBe("1");
    privateRun.call("set", []);
    expect(stripConf(formatAbs(privateRun.call("read", []).result))).toBe("2");

    const exportedSrc = `export function g() { return 1; }
    export function set() { g = () => 2; }
    export function read() { return g(); }`;
    const exportedHost = transpileModule(exportedSrc, { target: "host", cellPrototype: true });
    expect(exportedHost.code).toContain("__nudoCell_g");
    expect(exportedHost.code).toContain('__nudoExportLazy("g", () => $cellGet(__nudoCell_g));');
    expect(exportedHost.meta.cellExports?.get("g")).toBe("__nudoCell_g");
    const exportedRun = runCell(exportedSrc);
    expect(exportedRun.reasons).toEqual([]);
    expect(stripConf(formatAbs(exportedRun.call("read", []).result))).toBe("1");
    exportedRun.call("set", []);
    expect(stripConf(formatAbs(exportedRun.call("read", []).result))).toBe("2");
    expect(stripConf(formatAbs(exportedRun.call("g", []).result))).toBe("2");

    const esm = transpileSource(exportedSrc, {
      filename: "/t/cell-esm-export-fn.js",
      target: "esm",
      cellPrototype: true,
    });
    expect(esm).not.toContain("__nudoCell_g");
  });

  it("direct eval keeps the whole file fail-closed", () => {
    const src = `export function f(c) {
      let n = 0;
      function set() { n = 5; }
      if (c) { eval(""); set(); }
      return n;
    }`;
    expect(() =>
      transpileSource(src, { filename: "/t/cell-eval.js", cellPrototype: true }),
    ).toThrow(/fork-dynamic-callee:eval/);
    const degraded = transpileSource(src, {
      filename: "/t/cell-eval.js",
      cellPrototype: true,
      degradeUnsupported: true,
    });
    expect(degraded).not.toContain("__nudoCell_");
    expect(degraded).not.toContain("$cellNew");
  });
});

describe("cell prototype: joined cell slot metadata", () => {
  it("joinObjects preserves internal/readonly/optional slot flags", () => {
    const obj = (value: Abs, flags: { internal?: boolean; readonly?: boolean; optional?: boolean }) =>
      abs(
        { k: "obj", slots: { cell: { value, ...flags } } },
        undefined,
        undefined,
        "exact",
      );
    const flags = { internal: true, readonly: true, optional: true };
    const a = obj(numAbs(1), flags);
    const b = obj(numAbs(2), flags);
    const joined = joinObjects(a, b);
    expect(joined.shape.k).toBe("obj");
    if (joined.shape.k !== "obj") return;
    const slot = joined.shape.slots.cell;
    expect(slot?.internal).toBe(true);
    expect(slot?.readonly).toBe(true);
    expect(slot?.optional).toBe(true);
    // readonly 合并要求两臂都只读：一侧可写 ⇒ 结果可写（避免假 readonlyWrite）
    const writable = obj(numAbs(3), { internal: true, optional: true });
    const mixed = joinObjects(obj(numAbs(1), flags), writable);
    if (mixed.shape.k !== "obj") return;
    expect(mixed.shape.slots.cell?.internal).toBe(true);
    expect(mixed.shape.slots.cell?.optional).toBe(true);
    expect(mixed.shape.slots.cell?.readonly).toBeUndefined();
  });

  it("joined cells stay internal and $cellGet returns the joined value domain", () => {
    const c1 = $cellNew(numAbs(1));
    const c2 = $cellNew(numAbs(2));
    const joined = joinObjects(c1, c2);
    expect(joined.shape.k).toBe("obj");
    if (joined.shape.k !== "obj") return;
    const internalSlots = Object.values(joined.shape.slots).filter((s) => s.internal === true);
    expect(internalSlots.length).toBeGreaterThan(0);
    expect(stripConf(formatAbs($cellGet(joined)))).toBe("1 | 2");
  });
});

describe("cell prototype: classic for, catch and loop-pattern hardening", () => {
  it("classic for header per-iteration cells match native closures/timing", () => {
    const cases: Array<{ src: string; args: unknown[]; absArgs: Abs[] }> = [
      {
        // escaped closures capture each iteration's own cell
        src: `export function f() {
          const fns = [];
          for (let i = 0; i < 3; i++) { fns.push(() => i); }
          return fns[0]() * 100 + fns[1]() * 10 + fns[2]();
        }`,
        args: [],
        absArgs: [],
      },
      {
        // a closure called inside the body writes through to the step/update
        src: `export function f() {
          let out = 0;
          for (let i = 0; i < 3; i++) {
            const inc = () => { i = i + 1; };
            inc();
            out = out * 10 + i;
          }
          return out;
        }`,
        args: [],
        absArgs: [],
      },
      {
        // continue observes body writes in the next iteration's update env
        src: `export function f() {
          const fns = [];
          let out = 0;
          for (let i = 0; i < 3; i++) {
            fns.push(() => i);
            if (i === 1) { i = 5; continue; }
            out += i;
          }
          return out * 100 + fns[0]() * 10 + fns[1]();
        }`,
        args: [],
        absArgs: [],
      },
      {
        // missing update still copies a fresh per-iteration cell
        src: `export function f() {
          const fns = [];
          for (let i = 0; i < 2; ) { fns.push(() => i); i++; }
          return fns[0]() * 10 + fns[1]();
        }`,
        args: [],
        absArgs: [],
      },
      {
        // test and body share the iteration cell; update gets its own cell
        src: `export function f() {
          const fns = [];
          for (let i = 0; (fns.push(() => i), i < 1); i++) { i = 5; }
          return fns[0]();
        }`,
        args: [],
        absArgs: [],
      },
      {
        src: `export function f() {
          const fns = [];
          for (let i = 0; i < 2; i = (fns.push(() => i), i + 1)) { if (i === 0) i = 2; }
          return fns[0]();
        }`,
        args: [],
        absArgs: [],
      },
    ];
    for (const c of cases) {
      expectNativeExact(c.src, "f", c.args, c.absArgs);
      const code = transpileSource(c.src, { filename: "/t/for.js", cellPrototype: true });
      expect(code).toContain("__nudoCell_i");
      expect(code).not.toContain("$recordBinding(\"__nudoCell_i\"");
    }
  });

  it("classic for (var …) headers use function-scoped shared cells with preserved init order", () => {
    const singleSrc = `export function f(c) {
      let out = 0;
      function set() { x = 5; }
      for (var x = 0; x < 2; x++) {
        if (c) set();
        out += x;
      }
      return out * 10 + x;
    }`;
    expectNativeExact(singleSrc, "f", [true], [boolAbs(true)]);
    expectNativeExact(singleSrc, "f", [false], [boolAbs(false)]);
    const singleCode = transpileSource(singleSrc, {
      filename: "/t/cell-for-var-classic.js",
      cellPrototype: true,
    });
    expect(singleCode).toContain("__nudoCell_x");
    expect(singleCode).not.toContain("__nudoCellInitVal");
    expect(singleCode).toContain("$cellSet(__nudoCell_x,");
    expect(singleCode).not.toContain("for (var x =");

    const multiSrc = `export function f(c) {
      let out = 0;
      function set() { i = 5; j = 7; }
      for (var i = 0, j = 1; i < 2; i++, j++) {
        if (c) set();
        out += i * 10 + j;
      }
      return out * 100 + i * 10 + j;
    }`;
    expectNativeExact(multiSrc, "f", [true], [boolAbs(true)]);
    expectNativeExact(multiSrc, "f", [false], [boolAbs(false)]);
    const multiCode = transpileSource(multiSrc, {
      filename: "/t/cell-for-var-multi.js",
      cellPrototype: true,
    });
    expect(multiCode).toContain("__nudoCell_i");
    expect(multiCode).toContain("__nudoCell_j");
    expect(multiCode).not.toContain("__nudoCellInitVal");
    expect(multiCode).toContain("$cellSet(__nudoCell_i,");
    expect(multiCode).toContain("$cellSet(__nudoCell_j,");

    // Mixed cell / non-cell var declarators keep their original order and
    // side-effect timing.
    const mixedSrc = `export function f(c) {
      let out = 0;
      function bump() { i = 5; }
      for (var k = 1, i = 0; i < 2; i++) {
        if (c) bump();
        out += i + k;
      }
      return out * 10 + i;
    }`;
    expectNativeExact(mixedSrc, "f", [true], [boolAbs(true)]);
    expectNativeExact(mixedSrc, "f", [false], [boolAbs(false)]);
    const mixedCode = transpileSource(mixedSrc, {
      filename: "/t/cell-for-var-mixed.js",
      cellPrototype: true,
    });
    expect(mixedCode).toContain("__nudoCell_i");
    expect(mixedCode).toContain("k = $lit(1)");
    expect(mixedCode).not.toContain("__nudoCell_k");
  });

  it("catch parameter bindings (simple and destructured) are cells and match native", () => {
    const simpleSrc = `export function f(c) {
      try { throw 1; } catch (e) {
        const inc = () => { e = 5; };
        if (c) inc();
        return e;
      }
    }`;
    expectNativeExact(simpleSrc, "f", [true], [boolAbs(true)]);
    expectNativeExact(simpleSrc, "f", [false], [boolAbs(false)]);
    const simpleCode = transpileSource(simpleSrc, { filename: "/t/catch.js", cellPrototype: true });
    expect(simpleCode).toContain("__nudoCell_e");

    const patternSrc = `export function f(c) {
      try { throw { a: 1, b: 2 }; } catch ({ a, b = 7 }) {
        const inc = () => { a = 5; };
        if (c) inc();
        return a * 10 + b;
      }
    }`;
    expectNativeExact(patternSrc, "f", [true], [boolAbs(true)]);
    expectNativeExact(patternSrc, "f", [false], [boolAbs(false)]);
    const patternCode = transpileSource(patternSrc, { filename: "/t/catch-pat.js", cellPrototype: true });
    expect(patternCode).toContain("__nudoCell_a");

    const escapedSrc = `export function f() {
      let get = () => 0;
      try { throw 7; } catch (e) {
        get = () => e;
        e = 9;
      }
      return get();
    }`;
    expectNativeExact(escapedSrc, "f", [], []);
  });

  it("destructured for-of/in let headers create a fresh cell per iteration", () => {
    const forOfSrc = `export function f() {
      let out = 0;
      for (let { x } of [{ x: 1 }, { x: 2 }]) {
        const get = () => x;
        if (x === 1) x = 7;
        out += get();
      }
      return out;
    }`;
    expectNativeExact(forOfSrc, "f", [], []);
    const code = transpileSource(forOfSrc, { filename: "/t/forof-pat.js", cellPrototype: true });
    expect(code).toContain("__nudoCell_x");

    const forInSrc = `export function f() {
      let out = 0;
      for (let [a, b] in { xy: 1 }) {
        const get = () => a + b;
        a = "Z";
        out = get();
      }
      return out;
    }`;
    // Array destructuring of a for-in key string yields characters "x","y".
    expectNativeExact(forInSrc, "f", [], []);
  });
});

describe("cell prototype: host-target exported module bindings", () => {
  it("export let is cellized with live export getter and source-name meta", () => {
    const src = `export let x = 0;
    export function set(v) { x = v; }
    export function read() { return x; }`;
    const mod = transpileModule(src, { target: "host", cellPrototype: true });
    expect(mod.code).toContain("let __nudoCell_x = $cellNew($lit(0));");
    expect(mod.code).toContain('$recordBinding("x", $cellGet(__nudoCell_x));');
    expect(mod.code).toContain('__nudoExportLazy("x", () => $cellGet(__nudoCell_x));');
    expect(mod.code).not.toContain('__nudoExportLazy("x", () => x);');
    expect(mod.code).toMatch(/\$cellSet\(__nudoCell_x, [\w$]+\)/);
    expect(mod.meta.staticExportNames).toEqual(["x", "set", "read"]);
    expect(mod.meta.declaredNames).toContain("x");
    expect(mod.meta.declaredNames).not.toContain("__nudoCell_x");
    expect(mod.meta.cellExports?.get("x")).toBe("__nudoCell_x");

    const { run, reasons, call } = runCell(src);
    expect(reasons).toEqual([]);
    expect(litValue(run.x as never)).toEqual({ ok: true, value: 0 });
    expect(litValue(call("read", []).result)).toEqual({ ok: true, value: 0 });
    call("set", [numAbs(5)]);
    expect(litValue(run.x as never)).toEqual({ ok: true, value: 5 });
    expect(litValue(call("read", []).result)).toEqual({ ok: true, value: 5 });
  });

  it("export var is cellized with hoisted cell and live export getter", () => {
    const src = `export var x = 0;
    export function set(v) { x = v; }
    export function read() { return x; }`;
    const mod = transpileModule(src, { target: "host", cellPrototype: true });
    expect(mod.code).toMatch(/^let __nudoCell_x = \$cellNew\(\);$/m);
    expect(mod.code).toContain("$cellSet(__nudoCell_x, $lit(0));");
    expect(mod.code).toContain('$recordBinding("x", $cellGet(__nudoCell_x));');
    expect(mod.code).toContain('__nudoExportLazy("x", () => $cellGet(__nudoCell_x));');
    expect(mod.code).not.toContain('__nudoExportLazy("x", () => x);');
    expect(mod.meta.staticExportNames).toEqual(["x", "set", "read"]);
    expect(mod.meta.declaredNames).toContain("x");
    expect(mod.meta.declaredNames).not.toContain("__nudoCell_x");
    expect(mod.meta.cellExports?.get("x")).toBe("__nudoCell_x");

    const { run, reasons, call } = runCell(src);
    expect(reasons).toEqual([]);
    expect(litValue(run.x as never)).toEqual({ ok: true, value: 0 });
    call("set", [numAbs(7)]);
    expect(litValue(run.x as never)).toEqual({ ok: true, value: 7 });
    expect(litValue(call("read", []).result)).toEqual({ ok: true, value: 7 });
  });

  it("destructured export let/var cellize only mutated bindings and keep source export names", () => {
    for (const kind of ["let", "var"] as const) {
      const src = `export ${kind} { a, b } = { a: 1, b: 2 };
      export function set(v) { a = v; }
      export function read() { return a * 10 + b; }`;
      const mod = transpileModule(src, { target: "host", cellPrototype: true });
      expect(mod.code).toContain('$recordBinding("a", $cellGet(__nudoCell_a));');
      expect(mod.code).toContain('$recordBinding("b", b);');
      expect(mod.code).not.toContain('$recordBinding("a", a);');
      expect(mod.code).toContain('__nudoExportLazy("a", () => $cellGet(__nudoCell_a));');
      expect(mod.code).toContain('__nudoExportLazy("b", () => b);');
      expect(mod.code).not.toContain('__nudoExportLazy("__nudoCell_a"');
      expect(mod.meta.staticExportNames).toEqual(["set", "read"]);
      expect(mod.meta.explicitExportNames).toEqual(["a", "b"]);
      expect(mod.meta.declaredNames).toEqual(expect.arrayContaining(["a", "b"]));
      expect(mod.meta.declaredNames).not.toContain("__nudoCell_a");
      expect(mod.meta.cellExports?.get("a")).toBe("__nudoCell_a");
      expect(mod.meta.cellExports?.has("b")).toBe(false);
      if (kind === "var") {
        expect(mod.code).toMatch(/^let __nudoCell_a = \$cellNew\(\);$/m);
        expect(mod.code).toContain("$cellSet(__nudoCell_a, $get(_d0, \"a\"));");
      } else {
        expect(mod.code).toContain("const __nudoCell_a = $cellNew($get(_d0, \"a\"));");
      }

      const { run, reasons, call } = runCell(src);
      expect(reasons).toEqual([]);
      expect(litValue(run.a as never)).toEqual({ ok: true, value: 1 });
      expect(litValue(run.b as never)).toEqual({ ok: true, value: 2 });
      call("set", [numAbs(5)]);
      expect(litValue(run.a as never)).toEqual({ ok: true, value: 5 });
      expect(litValue(run.b as never)).toEqual({ ok: true, value: 2 });
      expect(litValue(call("read", []).result)).toEqual({ ok: true, value: 52 });
    }
  });

  it("local export specifier emits a cell getter without rewriting the specifier name", () => {
    const src = `let x = 0;
    export { x as y };
    export function set(v) { x = v; }
    export function read() { return x; }`;
    const mod = transpileModule(src, { target: "host", cellPrototype: true });
    expect(mod.code).toContain('$recordBinding("x", $cellGet(__nudoCell_x));');
    expect(mod.code).toContain('__nudoExportLazy("y", () => $cellGet(__nudoCell_x));');
    expect(mod.code).not.toContain('__nudoExportLazy("y", () => y);');
    expect(mod.meta.staticExportNames).toEqual(["set", "read"]);
    expect(mod.meta.explicitExportNames).toEqual(["y"]);
    expect(mod.meta.declaredNames).toContain("x");
    expect(mod.meta.declaredNames).not.toContain("__nudoCell_x");
    expect(mod.meta.cellExports?.get("x")).toBe("__nudoCell_x");

    const { run, reasons, call } = runCell(src);
    expect(reasons).toEqual([]);
    expect(Object.keys(run).sort()).toEqual(["read", "set", "y"]);
    expect(litValue(run.y as never)).toEqual({ ok: true, value: 0 });
    call("set", [numAbs(9)]);
    expect(litValue(run.y as never)).toEqual({ ok: true, value: 9 });
    expect(litValue(call("read", []).result)).toEqual({ ok: true, value: 9 });
  });

  it("multi-declarator export preserves order and source-name getters", () => {
    const src = `export let a = 1, b = 2;
    export function set(v) { b = v; }
    export function read() { return a * 10 + b; }`;
    const { run, reasons, call } = runCell(src);
    expect(reasons).toEqual([]);
    expect(litValue(run.a as never)).toEqual({ ok: true, value: 1 });
    expect(litValue(run.b as never)).toEqual({ ok: true, value: 2 });
    call("set", [numAbs(7)]);
    expect(litValue(run.a as never)).toEqual({ ok: true, value: 1 });
    expect(litValue(run.b as never)).toEqual({ ok: true, value: 7 });
    expect(litValue(call("read", []).result)).toEqual({ ok: true, value: 17 });
  });

  it("ESM target exported bindings remain non-cellized", () => {
    const src = `export let x = 0;
    export function set(v) { x = v; }`;
    const esm = transpileSource(src, {
      filename: "/t/esm-export.js",
      target: "esm",
      cellPrototype: true,
    });
    expect(esm).not.toContain("__nudoCell_x");
    expect(esm).toContain("export let x = ");
    const host = transpileModule(src, { target: "host", cellPrototype: true });
    expect(host.meta.cellExports?.get("x")).toBe("__nudoCell_x");
  });

  it("static export descriptors use hygiene-renamed $cellGet for live cells", () => {
    const src = `let $cellGet = 5;
    export let x = 0;
    export function set(v) { x = v; }
    export function read() { return x + $cellGet; }`;
    const mod = transpileModule(src, { target: "host", cellPrototype: true });
    expect(mod.code).toContain("//@nudo-op-renames");
    const { run, reasons, call } = runCell(src);
    expect(reasons).toEqual([]);
    expect(litValue(run.x as never)).toEqual({ ok: true, value: 0 });
    expect(litValue(call("read", []).result)).toEqual({ ok: true, value: 5 });
    call("set", [numAbs(7)]);
    expect(litValue(run.x as never)).toEqual({ ok: true, value: 7 });
    expect(litValue(call("read", []).result)).toEqual({ ok: true, value: 12 });
  });
});

describe("cell prototype: default-on precision and opt-out regressions", () => {
  it("captured mutable binding + dynamic callback is precise by default", () => {
    const src = `export function f(c) {
      let n = 0;
      function set() { n = 5; }
      const fns = [set];
      if (c) fns[0]();
      return n;
    }`;
    const code = transpileSource(src);
    expect(code).toContain("__nudoCell_n");
    expect(code).toMatch(/\$cellSet\(__nudoCell_n, [\w$]+\)/);
    const attempt = tryRunTranspiledDetailed(src, { mode: "analyze" });
    expect(attempt.fallback).toBeUndefined();
    const run = attempt.run!;
    expect(unsupportedRecordsOf(run)).toEqual([]);
    expect(stripConf(formatAbs(callTranspiledExportFull(run, "f", [boolAbs(true)]).result))).toBe("5");
    expect(stripConf(formatAbs(callTranspiledExportFull(run, "f", [boolAbs(false)]).result))).toBe("0");
    expect(stripConf(formatAbs(callTranspiledExportFull(run, "f", [anyAbs]).result))).toBe("5 | 0");
  });

  it("classic for and catch bindings are cell-backed by default", () => {
    const forSrc = `export function f() {
      const fns = [];
      for (let i = 0; i < 3; i++) { fns.push(() => i); }
      return fns[0]() * 100 + fns[1]() * 10 + fns[2]();
    }`;
    const catchSrc = `export function f(c) {
      try { throw 1; } catch (e) {
        const inc = () => { e = 5; };
        if (c) inc();
        return e;
      }
    }`;
    expect(transpileSource(forSrc)).toContain("__nudoCell_i");
    expect(transpileSource(catchSrc)).toContain("__nudoCell_e");
    expectNativeExact(forSrc, "f", [], []);
    expectNativeExact(catchSrc, "f", [true], [boolAbs(true)]);
    expectNativeExact(catchSrc, "f", [false], [boolAbs(false)]);
  });

  it("explicit opt-out and NUDO_CELL_PROTOTYPE=0 disable cells and keep legacy fail-closed", () => {
    const src = `export function f(c) {
      let n = 0;
      function set() { n = 5; }
      const fns = [set];
      if (c) fns[0]();
      return n;
    }`;
    expect(
      transpileSource(src, { mode: "analyze", degradeUnsupported: true, cellPrototype: false }),
    ).not.toContain("__nudoCell_");
    const prev = process.env.NUDO_CELL_PROTOTYPE;
    try {
      process.env.NUDO_CELL_PROTOTYPE = "0";
      expect(
        transpileSource(src, { mode: "analyze", degradeUnsupported: true }),
      ).not.toContain("__nudoCell_");
      for (const opts of [{ mode: "analyze" as const }, { mode: "analyze" as const, cellPrototype: false }]) {
        const off = tryRunTranspiledDetailed(src, opts);
        expect(off.fallback).toBeUndefined();
        expect(unsupportedRecordsOf(off.run!).map((r) => r.reason)).toEqual([
          "fork-dynamic-callee",
        ]);
        expect(formatAbs(callTranspiledExportFull(off.run!, "f", [anyAbs]).result)).toMatch(
          /^unknown\b/,
        );
      }
    } finally {
      if (prev === undefined) delete process.env.NUDO_CELL_PROTOTYPE;
      else process.env.NUDO_CELL_PROTOTYPE = prev;
    }
  });

  it("cell lowering cache keys effective target and userIdents", () => {
    const modSrc = `export let count = 0;
export function inc() { count += 1; return count; }`;
    const esm = transpileModule(modSrc, { target: "esm", cellPrototype: true }).code;
    const host = transpileModule(modSrc, { target: "host", cellPrototype: true }).code;
    expect(esm).not.toContain("__nudoCell_count");
    expect(host).toContain("__nudoCell_count");
    const innerSrc = `export function f(c) {
      let n = 0;
      function set() { n = 5; }
      if (c) set();
      return n;
    }`;
    const base = transpileSource(innerSrc, { filename: "/t/cell-cache.js" });
    const shifted = transpileSource(innerSrc, {
      filename: "/t/cell-cache.js",
      userIdents: new Set(["__nudoCell_n"]),
    });
    expect(base).toContain("__nudoCell_n = $cellNew");
    expect(shifted).toContain("__nudoCell_n_1 = $cellNew");
    expect(transpileSource(innerSrc, { filename: "/t/cell-cache.js" })).toBe(base);
  });

  it("run.ts transpile cache distinguishes default-on from env opt-out", () => {
    const src = `export function f(c) {
      let n = 0;
      function set() { n = 5; }
      const fns = [set];
      if (c) fns[0]();
      return n;
    }`;
    const prev = process.env.NUDO_CELL_PROTOTYPE;
    try {
      delete process.env.NUDO_CELL_PROTOTYPE;
      const on = tryRunTranspiledDetailed(src, { mode: "analyze" });
      expect(on.fallback).toBeUndefined();
      expect(unsupportedRecordsOf(on.run!).map((r) => r.reason)).toEqual([]);
      expect(
        stripConf(formatAbs(callTranspiledExportFull(on.run!, "f", [anyAbs]).result)),
      ).toBe("5 | 0");
      process.env.NUDO_CELL_PROTOTYPE = "0";
      const off = tryRunTranspiledDetailed(src, { mode: "analyze" });
      expect(off.fallback).toBeUndefined();
      expect(unsupportedRecordsOf(off.run!).map((r) => r.reason)).toEqual([
        "fork-dynamic-callee",
      ]);
      expect(formatAbs(callTranspiledExportFull(off.run!, "f", [anyAbs]).result)).toMatch(
        /^unknown\b/,
      );
    } finally {
      if (prev === undefined) delete process.env.NUDO_CELL_PROTOTYPE;
      else process.env.NUDO_CELL_PROTOTYPE = prev;
    }
  });

  it("cold/warm lowering and target/userIdents cache-key transitions stay byte-identical", () => {
    const src = `export let x = 0;
    export function f(c) {
      let out = 0;
      for (let i = 0, j = 1; i < 2; i++, j++) {
        const get = () => i + j;
        if (c) x = x + get();
        out += get();
      }
      return out;
    }`;
    const opts = { filename: "/t/cache-parity.js", cellPrototype: true };
    const first = transpileSource(src, opts);
    const warm = transpileSource(src, opts);
    const host = transpileSource(src, { ...opts, target: "host" });
    const afterHost = transpileSource(src, opts);
    const shifted = transpileSource(src, {
      ...opts,
      userIdents: new Set(["__nudoCell_i"]),
    });
    const afterShifted = transpileSource(src, opts);
    expect(warm).toBe(first);
    expect(afterHost).toBe(first);
    expect(afterShifted).toBe(first);
    expect(host).not.toBe(first);
    expect(host).toContain("__nudoCell_x");
    expect(first).toContain("__nudoCell_i");
    expect(shifted).toContain("__nudoCell_i_1");
  });
});

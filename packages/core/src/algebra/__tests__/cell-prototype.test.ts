/**
 * Phase 4 cell 原型（flag 驱动）行为/边界回归。
 *
 * 覆盖：单函数捕获 let、嵌套 fork/switch、循环体每轮 cell、逃逸闭包 /
 * copyEscapedForkArm、动态被调从 fail-closed 变精确、未覆盖绑定保持原样。
 */
import { describe, it, expect, beforeEach } from "vitest";
import { abs, anyAbs, type Abs } from "../abs.ts";
import { formatAbs } from "../format/format.ts";
import { transpileSource } from "../exec/transpile.ts";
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

beforeEach(() => resetEngineCaches());

const BASIC = `export function f(c) {
  let n = 0;
  function set() { n = 5; }
  if (c) set();
  return n;
}`;

describe("cell prototype: captured mutable let", () => {
  it("emits $cellNew/$cellSet/$cellGet only when flag on; off is unchanged", () => {
    const off = transpileSource(BASIC, { filename: "/t/cell.js" });
    const on = transpileSource(BASIC, { filename: "/t/cell.js", cellPrototype: true });
    expect(off).not.toContain("$cellNew");
    expect(off).not.toContain("$cellGet");
    expect(off).not.toContain("$cellSet");
    expect(off).not.toContain("__nudoCell_");
    expect(on).toContain("let __nudoCell_n = $cellNew($lit(0));");
    expect(on).toContain("$cellSet(__nudoCell_n, $lit(5));");
    expect(on).toContain("$cellGet(__nudoCell_n)");
    expect(on.split("\n")[1]).toContain("$cellNew");
    // clone 改写不得污染 parse-source 缓存树
    expect(transpileSource(BASIC, { filename: "/t/cell.js" })).toBe(off);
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
    // 对照：flag 关保留旧 fork-dynamic-callee fail-closed。
    const off = tryRunTranspiledDetailed(src, { mode: "analyze" });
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
    const src = `export function f(c) {
      let n = 0;
      let m = 0;
      function setAll() { n = 1; m = 2; for (m of [3]) {} }
      const fns = [setAll];
      if (c) fns[0]();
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
    const src = `export function f(c) {
      let n = 0;
      let m = 0;
      function set() { n = 5; }
      function setM() { for (m of [2]) {} }
      if (c) set();
      return n;
    }`;
    const { call, reasons } = runCell(src);
    expect(reasons).toEqual([]);
    expect(stripConf(formatAbs(call("f", [boolAbs(true)]).result))).toBe("5");
    expect(stripConf(formatAbs(call("f", [boolAbs(false)]).result))).toBe("0");
    const code = transpileSource(src, { filename: "/t/cell.js", cellPrototype: true });
    expect(code).toContain("__nudoCell_n");
    expect(code).not.toContain("__nudoCell_m");
  });

  it("unsupported captured bindings keep the old non-cell path", () => {
    const classicForHeader = `export function f() {
      let out = 0;
      for (let i = 0; i < 2; i++) {
        const get = () => i;
        if (i === 1) out = get();
      }
      return out;
    }`;
    const forOfPatternHeader = `export function f() {
      let out = 0;
      for (let { x } of [{ x: 1 }]) {
        const get = () => x;
        out = get();
      }
      return out;
    }`;
    const paramDefaultBackRef = `export function f(a, b = a) {
      function set() { a = 2; }
      set();
      return b;
    }`;
    for (const src of [classicForHeader, forOfPatternHeader, paramDefaultBackRef]) {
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
});

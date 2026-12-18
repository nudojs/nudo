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

  it("unsupported captured bindings keep the old non-cell path", () => {
    const varSrc = `export function f(c) {
      var n = 0;
      function set() { n = 5; }
      if (c) set();
      return n;
    }`;
    const updateSrc = `export function f(c) {
      let n = 0;
      function inc() { n++; }
      if (c) inc();
      return n;
    }`;
    for (const src of [varSrc, updateSrc]) {
      const code = transpileSource(src, { filename: "/t/cell.js", cellPrototype: true });
      expect(code).not.toMatch(/\$cellNew\(/);
      expect(code).not.toMatch(/\$cellGet\(/);
      expect(code).not.toContain("__nudoCell_");
    }
  });
});

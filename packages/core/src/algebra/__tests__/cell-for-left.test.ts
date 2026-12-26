/**
 * Cell-backed lexical bindings: `for (x of/in …)` assignment-left to existing
 * bindings, plus the fail-closed boundary for unsupported header forms.
 *
 * Existing-binding heads mutate the shared binding (not a fresh per-iteration
 * declaration): every closure created in the loop observes the same cell, while
 * `let` header declarations remain per-iteration cells. Native-diff tests pin
 * assignment order, defaults/rest destructuring, break/continue, and dynamic
 * callback writes.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { abs, anyAbs, litValue, type Abs } from "../abs.ts";
import { formatAbs } from "../format/format.ts";
import { transpileModule, transpileSource } from "../exec/transpile.ts";
import { tryRunTranspiledDetailed, callTranspiledExportFull } from "../exec/run.ts";
import { unsupportedRecordsOf } from "../../internal.ts";
import { resetEngineCaches } from "./eval-helpers.ts";

function boolAbs(v: boolean): Abs {
  return abs({ k: "prim", type: "boolean" }, { op: "lit", value: v }, undefined, "exact");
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

/** Native JS oracle (Node new Function) for exact per-value differential checks. */
function nativeCall(src: string, fn: string, args: unknown[] = []): unknown {
  const body = src.replace(/\bexport\s+/g, "");
  // eslint-disable-next-line no-new-func
  const factory = new Function(`${body}\nreturn ${fn};`) as () => (...a: unknown[]) => unknown;
  return factory()(...args);
}

function expectNativeExact(src: string, fn: string, args: unknown[], absArgs: Abs[]): void {
  const nativeVal = nativeCall(src, fn, args);
  const { call, reasons } = runCell(src);
  expect(reasons).toEqual([]);
  const lv = litValue(call(fn, absArgs).result);
  expect(lv.ok).toBe(true);
  if (lv.ok) expect(lv.value).toBe(nativeVal);
}

beforeEach(() => resetEngineCaches());

describe("cell prototype: for-of/in assignment to existing bindings", () => {
  it("for (x of xs) writes the shared cell before body and keeps closures shared", () => {
    const src = `export function f(c) {
      let x = 0;
      function set() { x = 5; }
      const fns = [set];
      const getters = [];
      for (x of [1, 2]) {
        if (c) fns[0]();
        getters.push(() => x);
        x = x + 1;
      }
      return getters[0]() * 1000 + getters[1]() * 10 + x;
    }`;
    // c=true: each iteration set() -> 5, then body x += 1 => final x=6,
    // both shared closures observe 6 => 6*1000 + 6*10 + 6.
    expectNativeExact(src, "f", [true], [boolAbs(true)]);
    expectNativeExact(src, "f", [false], [boolAbs(false)]);
    const code = transpileSource(src, { filename: "/t/cell-forof.js", cellPrototype: true });
    expect(code).toContain("__nudoCell_x");
    expect(code).toContain("__nudoCellLoopVal");
    expect(code).toContain("$cellSet(__nudoCell_x,");
    // any-arg abstract call no longer falls back to dynamic-callee unknown.
    const anyRun = runCell(src);
    expect(stripConf(formatAbs(anyRun.call("f", [anyAbs]).result))).not.toContain("unknown");
  });

  it("for (x of xs) preserves break/continue and body writes across iterations", () => {
    const src = `export function f(c) {
      let x = 0;
      let out = 0;
      function touch() { x = x + 0; }
      if (c) touch();
      for (x of [1, 2, 3, 4]) {
        if (x === 2) continue;
        if (x === 4) break;
        out = out * 10 + x;
        x = x + 10;
      }
      return out * 100 + x;
    }`;
    expectNativeExact(src, "f", [true], [boolAbs(true)]);
    expectNativeExact(src, "f", [false], [boolAbs(false)]);
  });

  it("for (k in obj) assigns iteration keys through the shared cell", () => {
    const src = `export function f(c) {
      let k = "";
      const getters = [];
      function set(v) { k = v; }
      let out = "";
      for (k in { a: 1, b: 2, c: 3 }) {
        getters.push(() => k);
        if (k === "b") continue;
        out += k;
        if (c) set(k + "!");
        if (k === "c") break;
      }
      return out + "|" + k + "|" + getters.map((g) => g()).join(",");
    }`;
    expectNativeExact(src, "f", [true], [boolAbs(true)]);
    expectNativeExact(src, "f", [false], [boolAbs(false)]);
    const code = transpileSource(src, { filename: "/t/cell-forin.js", cellPrototype: true });
    expect(code).toContain("__nudoCell_k");
    expect(code).toContain("__nudoCellLoopVal");
    expect(code).toContain("$cellSet(__nudoCell_k,");
  });

  it("for (x of/in …) single-statement bodies still assign before the body", () => {
    const src = `export function f(c) {
      let x = 0;
      let out = 0;
      function touch() { x = x + 0; }
      if (c) touch();
      for (x of [1, 2]) out = out * 10 + x;
      for (x in { 7: 1, 8: 1 }) out = out * 100 + Number(x);
      return out;
    }`;
    expectNativeExact(src, "f", [true], [boolAbs(true)]);
    expectNativeExact(src, "f", [false], [boolAbs(false)]);
  });

  it("inner for-of writes an outer loop-header cell", () => {
    const src = `export function f() {
      const out = [];
      for (let x of [1, 2]) {
        const get = () => x;
        for (x of [x * 10]) {}
        out.push(get());
      }
      return out[0] * 100 + out[1];
    }`;
    expectNativeExact(src, "f", [], []);
    const code = transpileSource(src, { filename: "/t/cell-nested-loop.js", cellPrototype: true });
    expect(code).toContain("__nudoCell_x");
    expect(code).toContain("__nudoCellLoopVal");
  });

  it("for (x in x) evaluates the receiver once through the cell", () => {
    const src = `export function f(c) {
      let x = { a: 1, b: 2 };
      let out = 0;
      function touch() { x = x; }
      if (c) touch();
      for (x in x) { out = out + 1; }
      return out * 10 + (x === "b" ? 1 : 0);
    }`;
    expectNativeExact(src, "f", [true], [boolAbs(true)]);
    expectNativeExact(src, "f", [false], [boolAbs(false)]);
  });
});

describe("cell prototype: destructuring for-of assignment to existing bindings", () => {
  it("array default/rest pattern writes each captured cell in source order", () => {
    const src = `export function f(c) {
      let a = 0, b = 0, r = [];
      const values = [];
      const getters = [];
      function touch() { a += 0; b += 0; r = r; }
      if (c) touch();
      for ([a, b = 7, ...r] of [[1, 2, 3], [4]]) {
        if (c && a === 1) a = 9;
        values.push(a * 100 + b * 10 + r.length);
        getters.push(() => a);
      }
      return values[0] * 1000 + values[1] * 10 + getters[0]();
    }`;
    expectNativeExact(src, "f", [true], [boolAbs(true)]);
    expectNativeExact(src, "f", [false], [boolAbs(false)]);
    const code = transpileSource(src, { filename: "/t/cell-forof-pat.js", cellPrototype: true });
    expect(code).toContain("__nudoCell_a");
    expect(code).toContain("__nudoCell_b");
    expect(code).toContain("__nudoCell_r");
    expect(code).toContain("__nudoCellLoopVal");
  });

  it("nested object/array pattern with default assigns captured cells", () => {
    const src = `export function f() {
      let x = 0, y = 0;
      const seen = [];
      function touch() { x += 0; y += 0; }
      touch();
      for ({ a: [x], b: { c: y = 6 } } of [
        { a: [1], b: { c: 2 } },
        { a: [3], b: {} },
      ]) {
        seen.push(x * 10 + y);
      }
      return seen[0] * 100 + seen[1];
    }`;
    expectNativeExact(src, "f", [], []);
    const code = transpileSource(src, { filename: "/t/cell-forof-nested.js", cellPrototype: true });
    expect(code).toContain("__nudoCell_x");
    expect(code).toContain("__nudoCell_y");
  });

  it("destructuring for-in assignment targets captured cells", () => {
    const src = `export function f() {
      let a = 0, b = 0;
      let out = 0;
      function touch() { a += 0; b += 0; }
      touch();
      for ([a, b] in { xy: 1 }) {
        out = out * 100 + a + b;
      }
      return out;
    }`;
    // for-in keys are "xy" -> destructuring yields "x", "y".
    expectNativeExact(src, "f", [], []);
    const code = transpileSource(src, { filename: "/t/cell-forin-pat.js", cellPrototype: true });
    expect(code).toContain("__nudoCell_a");
    expect(code).toContain("__nudoCell_b");
  });

  it("mixed selected/non-selected pattern targets stay all-or-nothing fail-closed", () => {
    const src = `export function f(pairs) {
      let a = 0, b = 0;
      const seen = [];
      function touch() { a += 0; }
      for ([a, b] of pairs) {
        if (a < 0) touch();
        seen.push(a + b);
      }
      return seen.length;
    }`;
    // b is not a selected cell binding, so the pattern group is rejected as a
    // whole; a must not be partially cellized with the head assignment lost.
    const code = transpileSource(src, { filename: "/t/cell-mixed-pat.js", cellPrototype: true });
    expect(code).not.toContain("__nudoCell_a");
    expect(code).not.toContain("__nudoCellLoopVal");
  });
});

describe("cell prototype: target and unsupported header boundaries", () => {
  it("host exported binding is cellized through for-of; ESM export stays untouched", () => {
    const src = `export let x = 0;
    export function f() {
      for (x of [1, 2, 3]) {}
      return x;
    }`;
    const mod = transpileModule(src, { target: "host", cellPrototype: true });
    expect(mod.code).toContain("__nudoCell_x");
    expect(mod.code).toContain("__nudoCellLoopVal");
    expect(mod.code).toContain('__nudoExportLazy("x", () => $cellGet(__nudoCell_x));');
    const { run, reasons, call } = runCell(src);
    expect(reasons).toEqual([]);
    expect(litValue(call("f", []).result)).toEqual({ ok: true, value: 3 });
    expect(litValue(run.x as never)).toEqual({ ok: true, value: 3 });

    const esm = transpileSource(src, {
      filename: "/t/esm-forof.js",
      target: "esm",
      cellPrototype: true,
    });
    expect(esm).not.toContain("__nudoCell_x");
    expect(esm).not.toContain("__nudoCellLoopVal");
    expect(esm).toContain("export let x = ");
  });

  it("for (var …) header bindings are function-scoped cells shared by closures", () => {
    const simpleSrc = `export function f(c) {
      let out = 0;
      function set() { x = 5; }
      for (var x of [1, 2]) {
        if (c) set();
        out += x;
      }
      return out * 10 + x;
    }`;
    expectNativeExact(simpleSrc, "f", [true], [boolAbs(true)]);
    expectNativeExact(simpleSrc, "f", [false], [boolAbs(false)]);
    const code = transpileSource(simpleSrc, { filename: "/t/cell-forvar.js", cellPrototype: true });
    expect(code).toContain("__nudoCell_x");
    expect(code).toContain("__nudoCellLoopVal");
    expect(code).toContain("$cellSet(__nudoCell_x,");
    expect(code).not.toContain("for (var x of");

    const forInSrc = `export function f(c) {
      let out = 0;
      function set(v) { k = v; }
      for (var k in { a: 1, b: 2 }) {
        if (c) set(k + "!");
        out += k.length;
      }
      return out * 100 + k.length;
    }`;
    expectNativeExact(forInSrc, "f", [true], [boolAbs(true)]);
    expectNativeExact(forInSrc, "f", [false], [boolAbs(false)]);
    const inCode = transpileSource(forInSrc, { filename: "/t/cell-forvar-in.js", cellPrototype: true });
    expect(inCode).toContain("__nudoCell_k");
    expect(inCode).toContain("__nudoCellLoopVal");

    const patternSrc = `export function f(c) {
      let out = 0;
      function set() { a = 5; b = 6; }
      for (var { a, b } of [{ a: 1, b: 2 }, { a: 3, b: 4 }]) {
        if (c) set();
        out += a * 10 + b;
      }
      return out * 100 + a * 10 + b;
    }`;
    expectNativeExact(patternSrc, "f", [true], [boolAbs(true)]);
    expectNativeExact(patternSrc, "f", [false], [boolAbs(false)]);
    const patCode = transpileSource(patternSrc, { filename: "/t/cell-forvar-pat.js", cellPrototype: true });
    expect(patCode).toContain("__nudoCell_a");
    expect(patCode).toContain("__nudoCell_b");
    expect(patCode).toContain("__nudoCellLoopVal");

    // Mixed selected/non-selected var destructuring stays all-or-nothing fail-closed.
    const mixedSrc = `export function f(c) {
      let out = 0;
      function set() { a = 5; }
      for (var { a, b } of [{ a: 1, b: 2 }]) {
        if (c) set();
        out += a + b;
      }
      return out;
    }`;
    expectNativeExact(mixedSrc, "f", [true], [boolAbs(true)]);
    const mixedCode = transpileSource(mixedSrc, { filename: "/t/cell-forvar-mixed.js", cellPrototype: true });
    expect(mixedCode).not.toContain("__nudoCell_a");
    expect(mixedCode).not.toContain("__nudoCellLoopVal");
  });

  it("member-expression for-of/in left targets stay non-cell and preserve concrete semantics", () => {
    const memberRootSrc = `export function f(c) {
      let o = { x: 0 };
      function set() { o = { x: 5 }; }
      let out = 0;
      for (o.x of [1, 2]) {
        if (c) set();
        out += o.x;
      }
      return out * 10 + o.x;
    }`;
    expectNativeExact(memberRootSrc, "f", [true], [boolAbs(true)]);
    expectNativeExact(memberRootSrc, "f", [false], [boolAbs(false)]);
    const rootCode = transpileSource(memberRootSrc, { filename: "/t/cell-forof-member.js", cellPrototype: true });
    expect(rootCode).not.toContain("__nudoCellLoopVal");

    const memberPatternSrc = `export function f() {
      let a = 0;
      const o = { x: 0 };
      function touch() { a += 0; }
      touch();
      let out = 0;
      for ([o.x, a] of [[1, 2], [3, 4]]) {
        out = out * 100 + a + o.x;
      }
      return out;
    }`;
    expectNativeExact(memberPatternSrc, "f", [], []);
    const patCode = transpileSource(memberPatternSrc, { filename: "/t/cell-forof-member-pat.js", cellPrototype: true });
    expect(patCode).not.toContain("__nudoCell_a");
    expect(patCode).not.toContain("__nudoCellLoopVal");
  });

  it("class/function bindings stay unsupported", () => {
    const unsupported = [
      `export function f(c) {
        class C { m() { return 1; } }
        function set() { C = 2; }
        if (c) set();
        return typeof C;
      }`,
      `export function f(c) {
        function g() { return 1; }
        function set() { g = 2; }
        if (c) set();
        return typeof g;
      }`,
    ];
    for (const src of unsupported) {
      const code = transpileSource(src, { filename: "/t/cell-unsupported.js", cellPrototype: true });
      expect(code).not.toContain("__nudoCell_");
      expect(code).not.toContain("$cellNew");
      expect(code).not.toContain("$cellGet");
      expect(code).not.toContain("$cellSet");
    }
  });

  it("unsupported captured bindings still trigger fork-dynamic-callee fail-closed", () => {
    const src = `export function f(c) {
      let n = 0;
      class M {}
      function setAll() { n = 1; M = 2; }
      const fns = [setAll];
      if (c) fns[0]();
      return n;
    }`;
    expect(() =>
      transpileSource(src, { filename: "/t/cell-dyn-class.js", cellPrototype: true }),
    ).toThrow(/fork-dynamic-callee/);
    const attempt = tryRunTranspiledDetailed(src, { mode: "analyze", cellPrototype: true });
    expect(attempt.fallback).toBeUndefined();
    expect(unsupportedRecordsOf(attempt.run!).map((r) => r.reason)).toContain(
      "fork-dynamic-callee",
    );
    expect(formatAbs(callTranspiledExportFull(attempt.run!, "f", [anyAbs]).result)).toMatch(
      /^unknown\b/,
    );
  });
});

describe("cell prototype: classic for header multi-declarator and destructuring lowering", () => {
  it("for (let i, j; …) lowers per-iteration cells and preserves closure identity", () => {
    const src = `export function f(c) {
      const gets = [];
      const setters = [];
      let out = 0;
      for (let i = 0, j = 10; i < 4; i++, j++) {
        gets.push(() => i * 100 + j);
        setters.push((v) => { i = v; });
        if (c && i === 1) { j = 7; continue; }
        if (i === 3) break;
        out = out * 10 + i + j;
      }
      setters[0](9);
      return out * 100000 + gets[0]() * 1000 + gets[1]() * 10 + gets[2]();
    }`;
    expectNativeExact(src, "f", [true], [boolAbs(true)]);
    expectNativeExact(src, "f", [false], [boolAbs(false)]);
    const code = transpileSource(src, { filename: "/t/cell-forlet-multi.js", cellPrototype: true });
    expect(code).toContain("__nudoCell_Store_i");
    expect(code).toContain("__nudoCell_Store_j");
    expect(code).toContain("const __nudoCell_i = __nudoCell_Store_i;");
    expect(code).toContain("__nudoCell_Store_i = $cellNew($cellGet(__nudoCell_Store_i));");
    expect(code).toMatch(/\$cellPostUpdateAdd\(__nudoCell_i\)/);
    expect(code).not.toContain("let i =");

    const singleStmtSrc = `export function f() {
      let out = 0;
      for (let i = 0, j = 0; i < 3; i++, j++) out = out * 10 + i + j;
      return out;
    }`;
    expectNativeExact(singleStmtSrc, "f", [], []);
  });

  it("destructured classic for (let …) cells only captured mutable targets", () => {
    const src = `export function f(c) {
      const gets = [];
      let out = 0;
      for (let [a, b = 7, ...r] = [0]; a < 3; a++) {
        gets.push(() => a * 100 + b * 10 + r.length);
        if (c && a === 1) { a = 1; continue; }
        if (a === 2) break;
        out = out * 10 + a + b + r.length;
      }
      return out * 10000 + gets[0]() * 100 + gets[1]() * 10 + gets[2]();
    }`;
    expectNativeExact(src, "f", [true], [boolAbs(true)]);
    expectNativeExact(src, "f", [false], [boolAbs(false)]);
    const code = transpileSource(src, { filename: "/t/cell-forlet-pat.js", cellPrototype: true });
    expect(code).toContain("__nudoCell_Store_a");
    expect(code).toContain("const __nudoCell_a = __nudoCell_Store_a;");
    expect(code).toContain("let __nudoCell_Store_a = $cellNew(");
    expect(code).not.toContain("__nudoCell_b");
    expect(code).not.toContain("__nudoCell_r");
    expect(code).not.toContain("__nudoCell_Store_b");
  });

  it("mixed cell/non-cell for-of let destructuring lowers the mutated cell only", () => {
    const src = `export function f(c) {
      const gets = [];
      let out = 0;
      for (let { a, b = 3 } of [{ a: 1, b: 2 }, { a: 3, b: 4 }, { a: 5 }]) {
        gets.push(() => a * 10 + b);
        if (c) a = a + 1;
        if (a === 4) continue;
        out = out * 100 + a * 10 + b;
      }
      return out * 10000 + gets[0]() * 100 + gets[1]() * 10 + gets[2]();
    }`;
    expectNativeExact(src, "f", [true], [boolAbs(true)]);
    expectNativeExact(src, "f", [false], [boolAbs(false)]);
    const code = transpileSource(src, { filename: "/t/cell-forof-mixed-let.js", cellPrototype: true });
    expect(code).toContain("__nudoCell_a");
    expect(code).toMatch(/let b = \$orDefault\(/);
    expect(code).not.toContain("__nudoCell_b");
  });

  it("for (var { … } = init; …) shares function-scoped cells across iterations", () => {
    const src = `export function f(c) {
      const gets = [];
      let out = 0;
      for (var { a, b = 2 } = { a: 0 }; a < 3; a++) {
        gets.push(() => a * 10 + b);
        if (c && a === 0) b = b + 5;
        if (a === 1) continue;
        if (a === 2) break;
        out = out * 100 + a * 10 + b;
      }
      return out * 1000 + gets.length * 100 + gets[0]();
    }`;
    expectNativeExact(src, "f", [true], [boolAbs(true)]);
    expectNativeExact(src, "f", [false], [boolAbs(false)]);
    const code = transpileSource(src, { filename: "/t/cell-forvar-pat-classic.js", cellPrototype: true });
    expect(code).toContain("__nudoCell_a");
    expect(code).toContain("__nudoCell_b");
    expect(code).toContain("$cellSet(__nudoCell_a,");
    expect(code).toContain("$cellSet(__nudoCell_b,");
    expect(code).not.toContain("__nudoCell_Store_");
  });

  it("classic for (var { … } = init, k = …) keeps mixed declarator init order", () => {
    const src = `export function f(c) {
      let out = 0;
      for (var { a, u } = { a: 0, u: 1 }, k = 2; a < 2; a++, k++) {
        const get = () => a + u;
        if (c && a === 0) a = a + 1;
        out = out * 100 + get() * 10 + k;
      }
      return out * 10 + k;
    }`;
    expectNativeExact(src, "f", [true], [boolAbs(true)]);
    expectNativeExact(src, "f", [false], [boolAbs(false)]);
    const code = transpileSource(src, { filename: "/t/cell-forvar-pat-mixed.js", cellPrototype: true });
    expect(code).toContain("__nudoCell_a");
    expect(code).not.toContain("__nudoCell_u");
    expect(code).not.toContain("__nudoCell_k");
  });
});

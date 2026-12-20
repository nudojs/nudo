/**
 * 方法体早退 if 必须与 FunctionDeclaration 同轨（transpileFnBodyStmts 提升）。
 * 回归：逐语句 map 会把 `if (c) return X; return Y` 的早退值丢进 $fork thunk，
 * 恒折 fall-through（假精确）。
 */
import {describe, it, expect} from "vitest";
import {litValue, $lit, transpileSource, anyAbs, formatAbs, checkSource, pTrue} from "@nudojs/core";
import {call} from "./eval-helpers.ts";

const n0 = () => $lit(0);
const n5 = () => $lit(5);
const nNeg = () => $lit(-1);

describe("method early-return if (object / class / fn-val property)", () => {
  it("object method: if (n<=0) return 0; return 1", () => {
    const src = `export function f(n) {
  const o = { d(n) { if (n <= 0) { return 0; } return 1; } };
  return o.d(n);
}`;
    expect(litValue(call(src, "f", [n0()]).result)).toEqual({ ok: true, value: 0 });
    expect(litValue(call(src, "f", [nNeg()]).result)).toEqual({ ok: true, value: 0 });
    expect(litValue(call(src, "f", [n5()]).result)).toEqual({ ok: true, value: 1 });
  });

  it("class instance method: early return", () => {
    const src = `export class C {
  d(n) { if (n <= 0) { return 0; } return 1; }
}
export function f(n) { return new C().d(n); }`;
    expect(litValue(call(src, "f", [n0()]).result)).toEqual({ ok: true, value: 0 });
    expect(litValue(call(src, "f", [n5()]).result)).toEqual({ ok: true, value: 1 });
  });

  it("class static method: early return", () => {
    const src = `export class C {
  static d(n) { if (n <= 0) { return 0; } return 1; }
}
export function f(n) { return C.d(n); }`;
    expect(litValue(call(src, "f", [n0()]).result)).toEqual({ ok: true, value: 0 });
    expect(litValue(call(src, "f", [n5()]).result)).toEqual({ ok: true, value: 1 });
  });

  it("property FunctionExpression: early return", () => {
    const src = `export function f(n) {
  const o = { d: function (n) { if (n <= 0) { return 0; } return 1; } };
  return o.d(n);
}`;
    expect(litValue(call(src, "f", [n0()]).result)).toEqual({ ok: true, value: 0 });
    expect(litValue(call(src, "f", [n5()]).result)).toEqual({ ok: true, value: 1 });
  });

  it("chained guards (compareVersions pattern)", () => {
    const src = `export function f(a, b) {
  const o = {
    cmp(a, b) {
      if (a > b) { return 1; }
      if (a < b) { return -1; }
      return 0;
    }
  };
  return o.cmp(a, b);
}`;
    expect(litValue(call(src, "f", [$lit(2), $lit(1)]).result)).toEqual({ ok: true, value: 1 });
    expect(litValue(call(src, "f", [$lit(1), $lit(2)]).result)).toEqual({ ok: true, value: -1 });
    expect(litValue(call(src, "f", [$lit(1), $lit(1)]).result)).toEqual({ ok: true, value: 0 });
  });

  it("recursive object method with base case", () => {
    const src = `export function f(n) {
  const o = { d(n) { if (n <= 0) { return 0; } return this.d(n - 1); } };
  return o.d(n);
}`;
    expect(litValue(call(src, "f", [n0()]).result)).toEqual({ ok: true, value: 0 });
    expect(litValue(call(src, "f", [$lit(3)]).result)).toEqual({ ok: true, value: 0 });
  });

  it("object method transpile folds early-return into return $fork", () => {
    const src = `export function f() {
  const o = { d(n) { if (n <= 0) { return 0; } return 1; } };
  return o.d(0);
}`;
    const js = transpileSource(src, { source: src });
    expect(js).toMatch(/return \$fork\(/);
  });

  it("class method early return inside a surrounding expression does not skip the rest of the caller", () => {
    const src = `export class C {
  m(k) { if (k === 'a') return 'x'; return 'y'; }
}
export function f(k) { return new C().m(k) + 'z'; }`;
    expect(litValue(call(src, "f", [$lit("a")]).result)).toEqual({ ok: true, value: "xz" });
    expect(litValue(call(src, "f", [$lit("b")]).result)).toEqual({ ok: true, value: "yz" });
    // 符号实参：两分支返回值都并入调用表达式，不能被早退信号吃掉 + 'z'
    expect(formatAbs(call(src, "f", [anyAbs]).result).replace(/\s+#[a-z0-9]+$/, "")).toBe(
      '"xz" | "yz"',
    );
  });

  it("static method early return inside a surrounding expression", () => {
    const src = `export class C {
  static m(k) { if (k === 'a') return 1; return 2; }
}
export function f(k) { return C.m(k) + 10; }`;
    expect(litValue(call(src, "f", [$lit("a")]).result)).toEqual({ ok: true, value: 11 });
    expect(litValue(call(src, "f", [$lit("b")]).result)).toEqual({ ok: true, value: 12 });
    expect(formatAbs(call(src, "f", [anyAbs]).result).replace(/\s+#[a-z0-9]+$/, "")).toBe(
      "11 | 12",
    );
  });

  it("object and class getter early return inside a surrounding expression", () => {
    const objSrc = `export function f(k) {
  const o = { get x() { if (k === 'a') return 'x'; return 'y'; } };
  return o.x + 'z';
}`;
    expect(litValue(call(objSrc, "f", [$lit("a")]).result)).toEqual({ ok: true, value: "xz" });
    expect(litValue(call(objSrc, "f", [$lit("b")]).result)).toEqual({ ok: true, value: "yz" });
    expect(formatAbs(call(objSrc, "f", [anyAbs]).result).replace(/\s+#[a-z0-9]+$/, "")).toBe(
      '"xz" | "yz"',
    );
    const clsSrc = `export class C {
  constructor(k) { this.k = k; }
  get x() { if (this.k === 'a') return 'x'; return 'y'; }
}
export function f(k) { return new C(k).x + 'z'; }`;
    expect(litValue(call(clsSrc, "f", [$lit("a")]).result)).toEqual({ ok: true, value: "xz" });
    expect(litValue(call(clsSrc, "f", [$lit("b")]).result)).toEqual({ ok: true, value: "yz" });
    expect(formatAbs(call(clsSrc, "f", [anyAbs]).result).replace(/\s+#[a-z0-9]+$/, "")).toBe(
      '"xz" | "yz"',
    );
  });

  it("constructor early return keeps prior field writes", () => {
    const src = `export class C {
  constructor(k) { this.v = 1; if (k === 'skip') return; this.v = 2; }
}
export function f(k) { return new C(k).v; }`;
    expect(litValue(call(src, "f", [$lit("skip")]).result)).toEqual({ ok: true, value: 1 });
    expect(litValue(call(src, "f", [$lit("run")]).result)).toEqual({ ok: true, value: 2 });
  });

  it("class method/getter signatures with early returns are inferred instead of opaque unknown", () => {
    const src = `export class C {
  m(k) { if (k === 'a') return 1; return 2; }
  get x() { if (this.m('a') === 1) return 'x'; return 'y'; }
}`;
    const r = checkSource("/t/class-early.js", src, pTrue, { entryThrows: "off" });
    const m = r.signatures.find((s) => s.name === "C.m");
    const x = r.signatures.find((s) => s.name === "C.x");
    expect(m?.conf).not.toBe("opaque");
    expect(m?.display).not.toBe("unknown");
    expect(x?.conf).not.toBe("opaque");
    expect(x?.display).not.toBe("unknown");
  });

  it("early-exit if before rest lexical declarations does not snapshot thunk-local bindings", () => {
    const src = `export function f(c) {
  if (c) throw new Error("x");
  let count = 0;
  const inc = () => { count++; };
  inc();
  return count;
}`;
    expect(() => transpileSource(src)).not.toThrow();
    expect(litValue(call(src, "f", [$lit(false)]).result)).toEqual({ ok: true, value: 1 });
    expect(litValue(call(src, "f", [$lit(true)]).result)).toEqual({ ok: false });
  });

  it("valueless early exit + rest lexical loop keeps dynamic callee out of a fork arm", () => {
    const src = `export function f(flag, queue) {
  if (!flag) {
    queue.clear();
    return;
  }
  let count = 0;
  while (count < 1) {
    queue.dequeue().reject(1);
    count++;
  }
}`;
    expect(() => transpileSource(src)).not.toThrow();
    const rep = checkSource("/t/valueless-early.js", src, pTrue, { entryThrows: "off" });
    expect(rep.issues.filter((i) => i.code === "nudo:unsupported-syntax")).toEqual([]);
  });

  it("native parity on the original repro", () => {
    const src = `export function f(n) {
  const o = { d(n) { if (n <= 0) { return 0; } return 1; } };
  return o.d(n);
}`;
    const native = new Function(
      "n",
      `const o = { d(n) { if (n <= 0) { return 0; } return 1; } }; return o.d(n);`,
    ) as (n: number) => number;
    for (const v of [0, -1, 5]) {
      expect(litValue(call(src, "f", [$lit(v)]).result)).toEqual({ ok: true, value: native(v) });
    }
  });
});

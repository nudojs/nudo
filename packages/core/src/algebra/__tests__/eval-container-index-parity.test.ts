/**
 * Regression: non-array protocol objects obey ordinary object property
 * semantics for numeric keys.
 *
 * Native probes:
 * - generator object: g[0] === undefined, "0" in g === false, own keys empty,
 *   while next/return/throw/@@iterator and yield consumption work.
 * - Set/Map: set[0] / map[0] === undefined, "0" in set/map === false, while
 *   iteration/size/has/get/destructuring/spread/Array.from keep working.
 */
import { describe, it, expect } from "vitest";
import { val } from "./eval-helpers.ts";

function nativeGeneratorProbe() {
  const g = (function* () {
    yield 1;
    yield 2;
  })();
  const indexed = g as unknown as Record<number, unknown>;
  return {
    idx: indexed[0],
    has0: "0" in g,
    own: Object.getOwnPropertyNames(g),
    keys: Object.keys(g),
  };
}

describe("generator numeric property parity", () => {
  const GEN = `function* g() { yield 1; yield 2; } const gv = g();`;

  it("g[0] is exact undefined and typeof is undefined", () => {
    const probe = nativeGeneratorProbe();
    expect(val(`export function f() { ${GEN} return gv[0]; }`)).toEqual({
      ok: true,
      value: probe.idx,
    });
    expect(val(`export function f() { ${GEN} return typeof gv[0]; }`)).toEqual({
      ok: true,
      value: typeof probe.idx,
    });
  });

  it('"0" in g is false; "next" in g stays true', () => {
    const probe = nativeGeneratorProbe();
    expect(val(`export function f() { ${GEN} return "0" in gv; }`)).toEqual({
      ok: true,
      value: probe.has0,
    });
    expect(val(`export function f() { ${GEN} return "next" in gv; }`)).toEqual({
      ok: true,
      value: true,
    });
  });

  it("own-key views stay empty and protocol members stay usable", () => {
    const probe = nativeGeneratorProbe();
    expect(
      val(`export function f() { ${GEN} return Object.getOwnPropertyNames(gv).join(","); }`),
    ).toEqual({ ok: true, value: probe.own.join(",") });
    expect(val(`export function f() { ${GEN} return Object.keys(gv).join(","); }`)).toEqual({
      ok: true,
      value: probe.keys.join(","),
    });
    expect(val(`export function f() { ${GEN} return typeof gv.next; }`)).toEqual({
      ok: true,
      value: "function",
    });
    expect(val(`export function f() { ${GEN} return typeof gv[Symbol.iterator]; }`)).toEqual({
      ok: true,
      value: "function",
    });
    expect(
      val(`export function f() { ${GEN} return Object.prototype.toString.call(gv); }`),
    ).toEqual({ ok: true, value: "[object Generator]" });
  });

  it("spread / for-of / Array.from / destructuring still consume yields", () => {
    expect(val(`export function f() { ${GEN} return [...gv].join(","); }`)).toEqual({
      ok: true,
      value: "1,2",
    });
    expect(
      val(`export function f() { function* g(){ yield 1; yield 2; } let t = 0; for (const x of g()) t += x; return t; }`),
    ).toEqual({ ok: true, value: 3 });
    expect(
      val(`export function f() { function* g(){ yield 1; yield 2; } return Array.from(g()).join(","); }`),
    ).toEqual({ ok: true, value: "1,2" });
    expect(
      val(`export function f() { function* g(){ yield 1; yield 2; } const [a, b] = g(); return a + b; }`),
    ).toEqual({ ok: true, value: 3 });
    expect(
      val(`export function f() { function* g(){ yield 1; yield 2; yield 3; } const [a, ...r] = g(); return a + ":" + r.join(","); }`),
    ).toEqual({ ok: true, value: "1:2,3" });
  });

  it("nested generator method numeric access is also absent while protocol works", () => {
    expect(
      val(`export function f() { class C { *m() { yield 5; } } const it = new C().m(); return it[0]; }`),
    ).toEqual({ ok: true, value: undefined });
    expect(
      val(`export function f() { class C { *m() { yield 5; } } const it = new C().m(); return it.next().value; }`),
    ).toEqual({ ok: true, value: 5 });
  });
});

describe("Set/Map numeric property parity", () => {
  it("set[0] / map[0] are undefined; numeric in is false", () => {
    expect(
      val(`export function f() { return new Set([1, 2])[0]; }`),
    ).toEqual({ ok: true, value: (new Set([1, 2]) as unknown as Record<number, unknown>)[0] });
    expect(
      val(`export function f() { return new Map([["a", 1]])[0]; }`),
    ).toEqual({ ok: true, value: (new Map([["a", 1]]) as unknown as Record<number, unknown>)[0] });
    expect(val(`export function f() { return "0" in new Set([1, 2]); }`)).toEqual({
      ok: true,
      value: "0" in new Set([1, 2]),
    });
    expect(val(`export function f() { return "0" in new Map([["a", 1]]); }`)).toEqual({
      ok: true,
      value: "0" in new Map([["a", 1]]),
    });
  });

  it("Set/Map iteration, size, and member methods keep working", () => {
    expect(val(`export function f() { return [...new Set([1, 2])].join(","); }`)).toEqual({
      ok: true,
      value: "1,2",
    });
    expect(val(`export function f() { const s = new Set([1, 2]); return s.size + ":" + s.has(2); }`)).toEqual({
      ok: true,
      value: "2:true",
    });
    expect(
      val(`export function f() { const m = new Map([["a", 1], ["b", 2]]); return m.size + ":" + m.get("b"); }`),
    ).toEqual({ ok: true, value: "2:2" });
    expect(
      val(`export function f() { let t = 0; for (const x of new Set([1, 2, 3])) t += x; return t; }`),
    ).toEqual({ ok: true, value: 6 });
    expect(
      val(`export function f() { return typeof Array.from(new Set([4, 5])).length; }`),
    ).toEqual({ ok: true, value: "number" });
  });

  it("Set/Map destructuring still follows the iteration protocol", () => {
    expect(
      val(`export function f() { const [a, b] = new Set([1, 2]); return a + b; }`),
    ).toEqual({ ok: true, value: 3 });
    expect(
      val(`export function f() { const [...all] = new Set([1, 2, 3]); return all.length; }`),
    ).toEqual({ ok: true, value: 3 });
    expect(
      val(`export function f() { const [a] = new Map([["a", 1]]); return a.join(":"); }`),
    ).toEqual({ ok: true, value: "a:1" });
    expect(
      val(`export function f() { const s = new Set(); const [a] = s; return typeof a; }`),
    ).toEqual({ ok: true, value: "undefined" });
  });

  it("array/tuple/string indexing controls remain unchanged", () => {
    expect(val(`export function f() { return [1, 2][0]; }`)).toEqual({ ok: true, value: 1 });
    expect(val(`export function f() { return "ab"[1]; }`)).toEqual({ ok: true, value: "b" });
    expect(
      val(`export function f() { return new Int8Array([3, 4])[1]; }`),
    ).toEqual({ ok: true, value: 4 });
  });
});

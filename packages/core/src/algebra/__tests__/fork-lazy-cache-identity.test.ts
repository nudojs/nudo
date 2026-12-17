/**
 * Phase 4 residual P1: lazy WeakMap identity caches created inside fork arms.
 *
 * First reads of `F.prototype` (fnProtos), generator `.prototype`
 * (genProtoByFn), class prototype brands (protoBrandForSpec) and class method
 * values (classMethodValues) may happen inside an `if (c)` arm. Those cached
 * Abs objects are shared identities (native `===`), so arm writes must go
 * through the heap transaction: rollback before the sibling arm and join at
 * arm end — instead of being misclassified as arm-private by allocation birth.
 */
import { describe, it, expect, beforeEach } from "vitest";
import vm from "node:vm";
import { abs, anyAbs, litValue, type Abs } from "../abs.ts";
import { formatAbs } from "../format/format.ts";
import { runTranspiled, callTranspiledExportFull } from "../exec/run.ts";
import { resetEngineCaches } from "./eval-helpers.ts";
import { resetHeapTransactionForTest } from "../exec/runtime/heap-transaction.ts";

function boolAbs(v: boolean): Abs {
  return abs({ k: "prim", type: "boolean" }, { op: "lit", value: v }, undefined, "exact");
}

function nativeValue(src: string, c: boolean): unknown {
  const script = `${src.replace(/^export\s+/gm, "")}\n;f(__c)`;
  return vm.runInNewContext(script, { __c: c }, { timeout: 2000 });
}

function engineCall(src: string, arg: Abs) {
  const ex = runTranspiled(src, { mode: "analyze" });
  return callTranspiledExportFull(ex, "f", [arg]);
}

beforeEach(() => {
  resetEngineCaches();
  resetHeapTransactionForTest();
});

describe("lazy identity caches participate in heap transaction inside fork arms", () => {
  const cases: Array<{ name: string; src: string }> = [
    {
      name: "F.prototype (fnProtos)",
      src: `export function f(c) {
        function F() {}
        if (c) { const p = F.prototype; p.x = 1; }
        const q = F.prototype;
        return q.x;
      }`,
    },
    {
      name: "generator prototype (genProtoByFn)",
      src: `export function f(c) {
        function* g() {}
        if (c) { const p = g.prototype; p.x = 1; }
        const q = g.prototype;
        return q.x;
      }`,
    },
    {
      name: "class prototype brand (protoBrandForSpec)",
      src: `export function f(c) {
        class A { m() {} }
        if (c) { const p = A.prototype; p.x = 1; }
        const q = A.prototype;
        return q.x;
      }`,
    },
    {
      name: "class method value (classMethodValues)",
      src: `export function f(c) {
        class A { m() {} }
        if (c) { const m = A.prototype.m; m.x = 1; }
        const n = A.prototype.m;
        return n.x;
      }`,
    },
  ];

  for (const tc of cases) {
    it(`${tc.name}: concrete c matches native; unknown c joins arm mutation with baseline`, () => {
      for (const c of [true, false]) {
        const r = engineCall(tc.src, boolAbs(c));
        const expected = nativeValue(tc.src, c);
        if (expected === undefined) {
          // Some function-expando reads stay conservative unknown when the
          // property is absent; the essential invariant is "must not leak 1".
          const lv = litValue(r.result);
          expect(lv.ok && lv.value !== undefined).toBe(false);
          expect(formatAbs(r.result) ?? "").not.toContain("1");
        } else {
          expect(litValue(r.result)).toEqual({ ok: true, value: expected });
        }
      }
      const r = engineCall(tc.src, anyAbs);
      expect(litValue(r.result).ok).toBe(false);
      const text = formatAbs(r.result) ?? "";
      expect(text).toContain("1");
      expect(text).toContain("undefined");
    });
  }

  it("sibling arm mutations of a cache first materialized in an arm do not leak into each other", () => {
    const src = `export function f(c) {
      function F() {}
      if (c) { const p = F.prototype; p.x = 1; }
      else { const p = F.prototype; p.x = 2; }
      return F.prototype.x;
    }`;
    for (const c of [true, false]) {
      const r = engineCall(src, boolAbs(c));
      expect(litValue(r.result)).toEqual({ ok: true, value: nativeValue(src, c) });
    }
    const any = engineCall(src, anyAbs);
    const text = formatAbs(any.result) ?? "";
    expect(text).toContain("1");
    expect(text).toContain("2");
    expect(litValue(any.result).ok).toBe(false);
  });

  it("reads of cached prototypes / method values preserve === identity", () => {
    const proto = `export function f(c) {
      function F() {}
      if (c) { const p = F.prototype; p.x = 1; }
      return F.prototype === F.prototype;
    }`;
    expect(litValue(engineCall(proto, anyAbs).result)).toEqual({ ok: true, value: true });

    const gen = `export function f(c) {
      function* g() {}
      if (c) { const p = g.prototype; p.x = 1; }
      return g.prototype === g.prototype;
    }`;
    expect(litValue(engineCall(gen, anyAbs).result)).toEqual({ ok: true, value: true });

    const cls = `export function f(c) {
      class A { m() {} }
      if (c) { const m = A.prototype.m; m.x = 1; }
      return A.prototype.m === A.prototype.m;
    }`;
    expect(litValue(engineCall(cls, anyAbs).result)).toEqual({ ok: true, value: true });
  });
});

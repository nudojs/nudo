/**
 * Residual heap side-table fork isolation:
 * - array-subclass prototype bridge marker (`arraySubclassBridged`): rollback
 *   of the prototype slots must also roll back the "already bridged" marker;
 * - bind constructor facet (`bindCtorFacet`): escaping a bound function from a
 *   shared-write arm copies its Abs; the construct facet follows the shared
 *   fn impl so `new` still resolves the target constructor;
 * - derived-constructor super marks (`superCalledMarks`): conditional super()
 *   in one arm must not leak "already called" into the sibling arm.
 *
 * Each case is checked against native JS for concrete conditions and for the
 * joined abstract outcome.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { abs, anyAbs, litValue, numLit, type Abs } from "../abs.ts";
import { formatAbs } from "../format/format.ts";
import { runTranspiled, callTranspiledExportFull } from "../exec/run.ts";
import { resetHeapTransactionForTest } from "../exec/runtime/heap-transaction.ts";
import { resetEngineCaches } from "./eval-helpers.ts";

function boolAbs(v: boolean): Abs {
  return abs({ k: "prim", type: "boolean" }, { op: "lit", value: v }, undefined, "exact");
}

function objAbs(): Abs {
  return abs(
    { k: "obj", slots: { z: { value: numLit(0) } } },
    undefined,
    undefined,
    "exact",
  );
}

function nativeOutcome(
  src: string,
  fnName: string,
  args: unknown[],
): { threw: true; error: string } | { threw: false; value: unknown } {
  const code = src.replace(/\bexport\s+/g, "");
  try {
    // eslint-disable-next-line no-new-func
    const value = new Function("__args", `${code}\nreturn ${fnName}(...__args);`)(args);
    return { threw: false, value };
  } catch (e) {
    return { threw: true, error: e instanceof Error ? e.name : String(e) };
  }
}

function engineCall(src: string, fnName: string, args: Abs[]) {
  const ex = runTranspiled(src, { mode: "analyze" });
  return callTranspiledExportFull(ex, fnName, args);
}

beforeEach(() => {
  resetEngineCaches();
  resetHeapTransactionForTest();
});

describe("array-subclass bridge marker side table", () => {
  it("arm rollback restores the bridge marker with the prototype slots", () => {
    const src = `export function f(c) {
      class ForkHeapArray extends Array {}
      if (c) {
        const a = new ForkHeapArray();
        a.push(1);
        return a.length;
      }
      const b = new ForkHeapArray();
      b.push(2);
      return b.length;
    }`;
    for (const c of [true, false]) {
      const native = nativeOutcome(src, "f", [c]);
      const r = engineCall(src, "f", [boolAbs(c)]);
      expect(litValue(r.result), `c=${c}`).toEqual(native.threw
        ? { ok: false }
        : { ok: true, value: native.value });
    }
    // Both native arms return 1: a stale bridged marker would make the
    // sibling arm skip the prototype bridge and leak a spurious 0.
    expect(litValue(engineCall(src, "f", [anyAbs]).result)).toEqual({ ok: true, value: 1 });
  });
});

describe("bind constructor facet side table", () => {
  it("escaping a bound constructor from a shared-write arm keeps new semantics", () => {
    const src = `class ForkBindTarget {
      constructor(x) { this.x = x; }
    }
    function make(o, c) {
      if (c) {
        o.z = 1;
        return ForkBindTarget.bind(null, 7);
      }
      throw new Error("no");
    }
    export function f(c, o) {
      const B = make(o, c);
      return new B().x;
    }`;
    for (const c of [true, false]) {
      const native = nativeOutcome(src, "f", [c, { z: 0 }]);
      const r = engineCall(src, "f", [boolAbs(c), objAbs()]);
      if (native.threw) {
        expect(litValue(r.result), `c=${c}`).toEqual({ ok: false });
        expect(formatAbs(r.throws)).toContain(native.error);
      } else {
        expect(litValue(r.result), `c=${c}`).toEqual({ ok: true, value: native.value });
      }
    }
    // True arm escapes 7 with the shared write; false arm throws Error.
    const r = engineCall(src, "f", [anyAbs, objAbs()]);
    expect(litValue(r.result)).toEqual({ ok: true, value: 7 });
    expect(formatAbs(r.throws)).toContain("Error");
  });
});

describe("derived constructor super side table", () => {
  it("conditional super in one arm does not leak marks into the sibling arm", () => {
    const src = `class ForkSuperBase {
      constructor() { this.x = 0; }
    }
    export function f(c) {
      class ForkSuperDerived extends ForkSuperBase {
        constructor() {
          if (c) {
            super();
            throw new TypeError("t");
          }
        }
      }
      return new ForkSuperDerived().x;
    }`;
    for (const c of [true, false]) {
      const native = nativeOutcome(src, "f", [c]);
      const r = engineCall(src, "f", [boolAbs(c)]);
      expect(native.threw, `native c=${c}`).toBe(true);
      expect(litValue(r.result), `c=${c}`).toEqual({ ok: false });
      expect(formatAbs(r.throws), `c=${c}`).toContain(
        native.threw ? native.error : "",
      );
    }
    // True arm throws TypeError after super; false arm falls through without
    // super and must still report ReferenceError (leaked mark used to return
    // a spurious constructed value instead).
    const r = engineCall(src, "f", [anyAbs]);
    expect(litValue(r.result)).toEqual({ ok: false });
    expect(formatAbs(r.result)).toBe("never  #exact");
    const throws = formatAbs(r.throws);
    expect(throws).toContain("TypeError");
    expect(throws).toContain("ReferenceError");
  });
});

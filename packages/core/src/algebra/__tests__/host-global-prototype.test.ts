/**
 * Phase 4 residual P1: host global `prototype` writes + integrity behavior.
 *
 * - `Array.prototype = {x:1}` / `Function.prototype = ...` must match native
 *   strict-mode failure (TypeError from non-writable own `prototype`), not
 *   create a writable facade slot on the process-wide host constructor.
 * - Host global write must not mutate host `globalThis` or a facade slot, and
 *   must not fold a false exact success.
 * - User function declarations retain Phase 3 facade prototype writes
 *   (including fork isolation), with native freeze/seal behavior.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { abs, anyAbs, litValue, type Abs } from "../abs.ts";
import { formatAbs } from "../format/format.ts";
import { runTranspiled, callTranspiledExportFull } from "../exec/run.ts";
import { asAbsVal } from "../state/host-bridge.ts";
import { resetEngineCaches } from "./eval-helpers.ts";
import { resetHeapTransactionForTest } from "../exec/runtime/heap-transaction.ts";

function boolAbs(v: boolean): Abs {
  return abs({ k: "prim", type: "boolean" }, { op: "lit", value: v }, undefined, "exact");
}

function callSrc(src: string, fn = "f", args: Abs[] = []) {
  const ex = runTranspiled(src, { mode: "analyze" });
  return callTranspiledExportFull(ex, fn, args);
}

beforeEach(() => {
  resetEngineCaches();
  resetHeapTransactionForTest();
});

describe("host global prototype write matches native non-writable behavior", () => {
  it("Array.prototype / Function.prototype assignment throws TypeError in strict mode and leaves prototype unchanged", () => {
    const originalArrayProto = Array.prototype;
    const originalFunctionProto = Function.prototype;
    for (const ctor of ["Array", "Function"]) {
      const src = `export function f() {
        try { ${ctor}.prototype = { x: 1 }; return "ok"; }
        catch (e) { return "caught:" + e.constructor.name; }
      }`;
      const r = callSrc(src);
      expect(litValue(r.result)).toEqual({ ok: true, value: "caught:TypeError" });
    }
    expect(Array.prototype).toBe(originalArrayProto);
    expect((Array.prototype as unknown as { x?: unknown }).x).toBeUndefined();
    expect(Function.prototype).toBe(originalFunctionProto);

    const facade = asAbsVal(Array);
    const slots = (facade.shape as { slots?: Record<string, unknown> }).slots;
    expect(slots?.["prototype"]).toBeUndefined();

    const uncaught = callSrc(`export function f() { Array.prototype = { x: 1 }; return "ok"; }`);
    expect(litValue(uncaught.result).ok).toBe(false);
    expect(formatAbs(uncaught.throws) ?? "").toContain("TypeError");
    expect(formatAbs(uncaught.result) ?? "").toContain("never");
  });

  it("host global expando write does not mutate host global or facade, and is rejected when frozen", () => {
    const before = Object.getOwnPropertyDescriptor(Array, "superfluidProbe");
    callSrc(`export function f() { Array.superfluidProbe = 1; return 1; }`);
    expect(Object.getOwnPropertyDescriptor(Array, "superfluidProbe")).toEqual(before);
    expect((asAbsVal(Array).shape as { slots?: Record<string, unknown> }).slots?.["superfluidProbe"]).toBeUndefined();

    const r = callSrc(`export function f() {
      Object.freeze(Array);
      try { Array.superfluidProbe = 1; return "ok"; }
      catch (e) { return "caught:" + e.constructor.name; }
    }`);
    expect(litValue(r.result)).toEqual({ ok: true, value: "caught:TypeError" });
    expect(Object.getOwnPropertyDescriptor(Array, "superfluidProbe")).toEqual(before);
  });
});

describe("user function prototype writes remain isolated and honor freeze/seal", () => {
  it("user function prototype assignment works and conditional write stays isolated (native parity)", () => {
    const src = `export function f(c) {
      function F() {}
      if (c) { F.prototype = { x: 1 }; }
      return new F().x;
    }`;
    const ex = runTranspiled(src, { mode: "analyze" });
    for (const c of [true, false]) {
      const r = callTranspiledExportFull(ex, "f", [boolAbs(c)]);
      const expected = c ? 1 : undefined;
      if (expected === undefined) {
        expect(formatAbs(r.result)).toContain("undefined");
      } else {
        expect(litValue(r.result)).toEqual({ ok: true, value: expected });
      }
    }
    const any = callTranspiledExportFull(ex, "f", [anyAbs]);
    const text = formatAbs(any.result) ?? "";
    expect(text).toContain("1");
    expect(text).toContain("undefined");
  });

  it("Object.freeze(F) rejects prototype/expando writes; seal/preventExtensions keep existing writable prototype", () => {
    const frozenProto = callSrc(`export function f() {
      function F() {}
      Object.freeze(F);
      try { F.prototype = { x: 1 }; return "ok"; }
      catch (e) { return "caught:" + e.constructor.name; }
    }`);
    expect(litValue(frozenProto.result)).toEqual({ ok: true, value: "caught:TypeError" });

    const frozenExpando = callSrc(`export function f() {
      function F() {}
      Object.freeze(F);
      try { F.x = 1; return "ok"; }
      catch (e) { return "caught:" + e.constructor.name; }
    }`);
    expect(litValue(frozenExpando.result)).toEqual({ ok: true, value: "caught:TypeError" });

    for (const method of ["seal", "preventExtensions"]) {
      const r = callSrc(`export function f() {
        function F() {}
        Object.${method}(F);
        F.prototype = { x: 1 };
        return new F().x;
      }`);
      expect(litValue(r.result)).toEqual({ ok: true, value: 1 });
    }

    const sealedExpando = callSrc(`export function f() {
      function F() {}
      Object.seal(F);
      try { F.x = 1; return "ok"; }
      catch (e) { return "caught:" + e.constructor.name; }
    }`);
    expect(litValue(sealedExpando.result)).toEqual({ ok: true, value: "caught:TypeError" });
  });
});

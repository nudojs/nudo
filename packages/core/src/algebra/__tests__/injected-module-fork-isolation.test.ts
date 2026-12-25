/**
 * Phase 4 residual P1: injected module value pollution through aliases/params.
 *
 * Module B imports `{ box }` (an injected module export Abs shared across
 * analyses). Writing `box.meta.note` through a local alias / nested alias /
 * wrapper / function parameter / callback must:
 * - keep the function result sound (unknown condition => A | init),
 * - leave the injected module export graph at its initial baseline (`init`)
 *   after analysis (no in-place heap-transaction merge into the shared graph),
 * - be order independent across repeated function analyses.
 *
 * Concrete conditions are differentially checked against native JS semantics.
 */
import { describe, it, expect, beforeEach } from "vitest";
import vm from "node:vm";
import { abs, anyAbs, litValue, strLit, type Abs } from "../abs.ts";
import { objOf, type ObjShape } from "../objects.ts";
import { formatAbs } from "../format/format.ts";
import { runTranspiled, callTranspiledExportFull } from "../exec/run.ts";
import { resetHeapTransactionForTest } from "../exec/runtime/heap-transaction.ts";
import {
  isInjectedModuleValue,
  markInjectedModuleValue,
} from "../diagnostics/module-init.ts";
import { resetEngineCaches } from "./eval-helpers.ts";

function boolAbs(v: boolean): Abs {
  return abs({ k: "prim", type: "boolean" }, { op: "lit", value: v }, undefined, "exact");
}

function makeBox(): Abs {
  const meta = objOf({ note: { value: strLit("init") } });
  return objOf({ meta: { value: meta } });
}

function noteOf(box: Abs): Abs {
  const meta = (box.shape as ObjShape).slots.meta!.value;
  return (meta.shape as ObjShape).slots.note!.value;
}

function runModule(body: string, box: Abs) {
  const src = `import { box } from "./a.js";\n${body}`;
  const ex = runTranspiled(src, {
    mode: "analyze",
    modules: { "./a.js": { named: { box }, evaluated: true } },
  });
  return ex;
}

function nativeValue(body: string, callExpr: string, c: boolean): unknown {
  const script = `const box = { meta: { note: "init" } };\n${body.replace(/^export\s+/gm, "")}\n;${callExpr}`;
  return vm.runInNewContext(script, { __c: c }, { timeout: 2000 });
}

function resultLiterals(a: Abs): string[] {
  return [...(formatAbs(a) ?? "").matchAll(/"([^"]*)"/g)].map((m) => m[1]!).sort();
}

beforeEach(() => {
  resetEngineCaches();
  resetHeapTransactionForTest();
});

describe("injected module value fork isolation (aliases / params / callbacks)", () => {
  const cases: Array<{
    name: string;
    body: string;
    fn: string;
    args: (c: Abs, box: Abs) => Abs[];
    callExpr: string;
  }> = [
    {
      name: "direct root write",
      body: `export function f(c) { if (c) box.meta.note = "A"; return box.meta.note; }`,
      fn: "f",
      args: (c) => [c],
      callExpr: "f(__c)",
    },
    {
      name: "local alias",
      body: `export function f(c) { const p = box; if (c) p.meta.note = "A"; return p.meta.note; }`,
      fn: "f",
      args: (c) => [c],
      callExpr: "f(__c)",
    },
    {
      name: "nested member alias",
      body: `export function f(c) { const m = box.meta; if (c) m.note = "A"; return m.note; }`,
      fn: "f",
      args: (c) => [c],
      callExpr: "f(__c)",
    },
    {
      name: "local wrapper around injected value",
      body: `export function f(c) { const o = { a: box }; if (c) o.a.meta.note = "A"; return box.meta.note; }`,
      fn: "f",
      args: (c) => [c],
      callExpr: "f(__c)",
    },
    {
      name: "function parameter",
      body: `export function w(t, c) { if (c) t.meta.note = "A"; return t.meta.note; }`,
      fn: "w",
      args: (c, box) => [box, c],
      callExpr: "w(box, __c)",
    },
    {
      name: "nested callback parameter",
      body: `export function f(c) { const p = box; const set = (t) => { if (c) t.meta.note = "A"; }; set(p); return p.meta.note; }`,
      fn: "f",
      args: (c) => [c],
      callExpr: "f(__c)",
    },
    {
      name: "nested helper parameter",
      body: `export function f(c) { const p = box; function set(t) { if (c) t.meta.note = "A"; } set(p); return p.meta.note; }`,
      fn: "f",
      args: (c) => [c],
      callExpr: "f(__c)",
    },
  ];

  for (const tc of cases) {
    it(`${tc.name}: concrete c matches native; unknown c is sound and module baseline stays init`, () => {
      for (const c of [true, false]) {
        const box = makeBox();
        const ex = runModule(tc.body, box);
        const r = callTranspiledExportFull(ex, tc.fn, tc.args(boolAbs(c), box));
        expect(litValue(r.result)).toEqual({ ok: true, value: nativeValue(tc.body, tc.callExpr, c) });
        expect(litValue(noteOf(box))).toEqual({ ok: true, value: "init" });
      }
      const box = makeBox();
      const ex = runModule(tc.body, box);
      const r = callTranspiledExportFull(ex, tc.fn, tc.args(anyAbs, box));
      expect(litValue(r.result).ok).toBe(false);
      const text = formatAbs(r.result) ?? "";
      expect(text).toContain('"A"');
      expect(text).toContain('"init"');
      expect(litValue(noteOf(box))).toEqual({ ok: true, value: "init" });
    });
  }

  it("alias and imported root stay aliased after an unknown-condition fork", () => {
    const body = `export function f(c) {
      const p = box;
      if (c) { p.meta.note = "A"; }
      return [p.meta.note, box.meta.note];
    }`;
    const box = makeBox();
    const ex = runModule(body, box);
    const r = callTranspiledExportFull(ex, "f", [anyAbs]);
    const text = formatAbs(r.result) ?? "";
    expect(text).toContain('"A"');
    expect(text).toContain('"init"');
    // Both tuple elements must carry the joined domain (identity preserved).
    expect(text.split('"A"').length - 1).toBeGreaterThanOrEqual(2);
    expect(litValue(noteOf(box))).toEqual({ ok: true, value: "init" });
  });

  it("export boundary isolates injected paths inside a composite result while restoring baseline", () => {
    const body = `export function f(c) {
      const local = { tag: 1 };
      if (c) { box.meta.note = "A"; }
      return { box, local, again: box };
    }`;
    const box = makeBox();
    const ex = runModule(body, box);
    const r = callTranspiledExportFull(ex, "f", [boolAbs(true)]);
    const text = formatAbs(r.result) ?? "";
    expect(text).toContain('"A"');
    expect(text.split('"A"').length - 1).toBeGreaterThanOrEqual(2);
    expect(litValue(noteOf(box))).toEqual({ ok: true, value: "init" });
  });

  it("read-only export result shares untouched injected graph; written target is isolated", () => {
    const body = `export function readBox() { return box; }
export function writeBox(c) { if (c) { box.meta.note = "A"; } return box; }`;
    const box = makeBox();
    const ex = runModule(body, box);
    const read = callTranspiledExportFull(ex, "readBox", []);
    expect(read.result).toBe(box);
    const write = callTranspiledExportFull(ex, "writeBox", [boolAbs(true)]);
    expect(write.result).not.toBe(box);
    const boxResult = write.result;
    const metaSlot = (boxResult.shape as ObjShape).slots.meta!.value;
    expect(litValue((metaSlot.shape as ObjShape).slots.note!.value)).toEqual({
      ok: true,
      value: "A",
    });
    expect(litValue(noteOf(box))).toEqual({ ok: true, value: "init" });
  });

  it("nested injected Abs are marked and snapshotted independently", () => {
    const box = makeBox();
    markInjectedModuleValue(box);
    const meta = (box.shape as ObjShape).slots.meta!.value;
    expect(isInjectedModuleValue(box)).toBe(true);
    expect(isInjectedModuleValue(meta)).toBe(true);
    expect(isInjectedModuleValue(noteOf(box))).toBe(true);
  });

  it("repeated analyses across functions are order independent and keep module baseline init", () => {
    const body = `export function f(c) { const p = box; if (c) p.meta.note = "A"; return p.meta.note; }
export function w(t, c) { if (c) t.meta.note = "A"; return t.meta.note; }
export function d(c) { if (c) box.meta.note = "A"; return box.meta.note; }`;
    for (const order of [
      ["f", "w", "d"],
      ["w", "d", "f"],
      ["d", "f", "w"],
    ] as const) {
      resetEngineCaches();
      resetHeapTransactionForTest();
      const box = makeBox();
      const ex = runModule(body, box);
      for (const fn of order) {
        const args = fn === "w" ? [box, anyAbs] : [anyAbs];
        const r = callTranspiledExportFull(ex, fn, args);
        expect(resultLiterals(r.result)).toEqual(["A", "init"]);
        expect(litValue(noteOf(box))).toEqual({ ok: true, value: "init" });
      }
      // Repeating the same analysis yields the same sound domain.
      const again = callTranspiledExportFull(ex, "f", [anyAbs]);
      expect(resultLiterals(again.result)).toEqual(["A", "init"]);
      expect(litValue(noteOf(box))).toEqual({ ok: true, value: "init" });
    }
  });
});

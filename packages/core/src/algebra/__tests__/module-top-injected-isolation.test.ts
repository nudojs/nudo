/**
 * Module top-level evaluation isolation for injected module graphs.
 *
 * `runTranspiled` evaluates the module body under the same injected-module
 * baseline isolation as export calls: writes to dependency export graphs
 * (direct / alias / nested block / loop header / param / callback) are
 * snapshotted and restored after the load (normal return or throw), while the
 * module's own exported functions/values observe the module's post-top-level
 * state via isolated module-scope bindings. Read-only loads stay zero-copy.
 */
import { describe, it, expect, beforeEach } from "vitest";
import vm from "node:vm";
import { abs, anyAbs, litValue, strLit, type Abs } from "../abs.ts";
import { objOf, type ObjShape } from "../objects.ts";
import { formatAbs } from "../format/format.ts";
import { runTranspiled, callTranspiledExportFull } from "../exec/run.ts";
import { resetHeapTransactionForTest } from "../exec/runtime/heap-transaction.ts";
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

function runModule(
  body: string,
  box: Abs,
  opts: { mode?: "analyze" | "exec"; envGlobals?: Record<string, Abs> } = {},
) {
  const src = `import { box } from "./a.js";\n${body}`;
  return runTranspiled(src, {
    mode: opts.mode ?? "analyze",
    ...(opts.envGlobals ? { envGlobals: opts.envGlobals } : {}),
    modules: { "./a.js": { named: { box }, evaluated: true } },
  });
}

function nativeValue(
  body: string,
  callExpr: string,
  globals: Record<string, unknown> = {},
): unknown {
  const script = `const box = { meta: { note: "init" } };\n${body
    .replace(/^export\s+\{[^}]*\};?\s*$/gm, "")
    .replace(/^export\s+/gm, "")}\n;${callExpr}`;
  return vm.runInNewContext(script, globals, { timeout: 2000 });
}

function resultLiterals(a: Abs): string[] {
  return [...(formatAbs(a) ?? "").matchAll(/"([^"]*)"/g)].map((m) => m[1]!).sort();
}

beforeEach(() => {
  resetEngineCaches();
  resetHeapTransactionForTest();
});

describe("module top-level injected graph isolation", () => {
  it("direct top-level write restores baseline; exported getter/value observe post-write state", () => {
    const body = `box.meta.note = "A";
export function get() { return box.meta.note; }
export const snap = box.meta.note;
export function getBox() { return box; }`;
    const box = makeBox();
    const ex = runModule(body, box);
    expect(litValue(noteOf(box))).toEqual({ ok: true, value: "init" });
    expect(litValue(ex.snap as Abs)).toEqual({ ok: true, value: "A" });
    const get = callTranspiledExportFull(ex, "get", []);
    expect(litValue(get.result)).toEqual({ ok: true, value: "A" });
    const getBox = callTranspiledExportFull(ex, "getBox", []);
    expect(getBox.result).not.toBe(box);
    expect(litValue(noteOf(getBox.result))).toEqual({ ok: true, value: "A" });

    // Native check for the module-visible observable values (baseline
    // restoration is the engine's cross-analysis isolation contract).
    expect(litValue(get.result)).toEqual({
      ok: true,
      value: nativeValue(
        `box.meta.note = "A";
export function get() { return box.meta.note; }
export const snap = box.meta.note;
export function getBox() { return box; }`,
        "get()",
      ),
    });
  });

  it("whole-member replacement restores baseline and rebinds exported closure state", () => {
    const body = `box.meta = { note: "A" };
export function get() { return box.meta.note; }`;
    const box = makeBox();
    const ex = runModule(body, box);
    expect(litValue(noteOf(box))).toEqual({ ok: true, value: "init" });
    expect(litValue(callTranspiledExportFull(ex, "get", []).result)).toEqual({
      ok: true,
      value: "A",
    });
  });

  it("alias / destructuring / nested block / loop header / param / callback top-level writes restore baseline and keep exported semantics + alias identity", () => {
    const cases: Array<{ name: string; body: string; fn: string; nativeExpr: string }> = [
      {
        name: "top-level alias",
        body: `const p = box;
p.meta.note = "A";
export function f() { return p.meta.note; }`,
        fn: "f",
        nativeExpr: "f()",
      },
      {
        name: "destructuring alias",
        body: `const { meta } = box;
meta.note = "A";
export function f() { return meta.note; }`,
        fn: "f",
        nativeExpr: "f()",
      },
      {
        name: "nested block alias",
        body: `let get;
{ const p = box; p.meta.note = "A"; get = () => p.meta.note; }
export { get };`,
        fn: "get",
        nativeExpr: "get()",
      },
      {
        name: "top-level for-of header alias",
        body: `let get;
for (const p of [box]) { p.meta.note = "A"; get = () => p.meta.note; }
export { get };`,
        fn: "get",
        nativeExpr: "get()",
      },
      {
        name: "parameter and callback",
        body: `const p = box;
function w(t) { t.meta.note = "A"; }
const cb = (t) => { t.meta.note = "A"; };
w(p);
cb(p);
export function f() { return p.meta.note; }`,
        fn: "f",
        nativeExpr: "f()",
      },
    ];
    for (const tc of cases) {
      const box = makeBox();
      const ex = runModule(tc.body, box);
      const r = callTranspiledExportFull(ex, tc.fn, []);
      expect(litValue(r.result), tc.name).toEqual({
        ok: true,
        value: nativeValue(tc.body, tc.nativeExpr),
      });
      expect(litValue(noteOf(box)), tc.name).toEqual({ ok: true, value: "init" });
    }

    const box = makeBox();
    const ex = runModule(
      `const p = box;
const m = box.meta;
box.meta.note = "A";
export function sameRoot() { return p === box; }
export function sameMeta() { return m === box.meta; }
export function get() { return p.meta.note; }`,
      box,
    );
    expect(litValue(callTranspiledExportFull(ex, "sameRoot", []).result)).toEqual({
      ok: true,
      value: true,
    });
    expect(litValue(callTranspiledExportFull(ex, "sameMeta", []).result)).toEqual({
      ok: true,
      value: true,
    });
    expect(litValue(callTranspiledExportFull(ex, "get", []).result)).toEqual({
      ok: true,
      value: "A",
    });
    expect(litValue(noteOf(box))).toEqual({ ok: true, value: "init" });
  });

  it("throw after top-level write restores baseline (including SyntaxError retry path)", () => {
    const box = makeBox();
    expect(() =>
      runModule(`box.meta.note = "A";\nthrow new Error("boom");`, box),
    ).toThrow();
    expect(litValue(noteOf(box))).toEqual({ ok: true, value: "init" });

    const retryBox = makeBox();
    expect(() =>
      runModule(`box.meta.note = "A";\nthrow new SyntaxError("retry");`, retryBox),
    ).toThrow();
    expect(litValue(noteOf(retryBox))).toEqual({ ok: true, value: "init" });
  });

  it("read-only module load stays zero-copy and shares injected Abs identity", () => {
    const body = `export function readBox() { return box; }
export const held = box;
export default box;`;
    const box = makeBox();
    const ex = runModule(body, box);
    expect(ex.held).toBe(box);
    expect(ex.default).toBe(box);
    expect(callTranspiledExportFull(ex, "readBox", []).result).toBe(box);
    expect(litValue(noteOf(box))).toEqual({ ok: true, value: "init" });
  });

  it("conditional top-level write in exec mode stays sound and restores baseline", () => {
    const body = `if (c) box.meta.note = "A";
export function get() { return box.meta.note; }`;
    for (const c of [true, false]) {
      resetEngineCaches();
      resetHeapTransactionForTest();
      const box = makeBox();
      const ex = runModule(body, box, {
        mode: "exec",
        envGlobals: { c: boolAbs(c) },
      });
      expect(litValue(callTranspiledExportFull(ex, "get", []).result)).toEqual({
        ok: true,
        value: nativeValue(body, "get()", { c }),
      });
      expect(litValue(noteOf(box))).toEqual({ ok: true, value: "init" });
    }

    resetEngineCaches();
    resetHeapTransactionForTest();
    const box = makeBox();
    const ex = runModule(body, box, { mode: "exec", envGlobals: { c: anyAbs } });
    const r = callTranspiledExportFull(ex, "get", []);
    expect(litValue(r.result).ok).toBe(false);
    expect(resultLiterals(r.result)).toEqual(["A", "init"]);
    expect(litValue(noteOf(box))).toEqual({ ok: true, value: "init" });
  });

  it("post-load export calls keep call-boundary isolation without double restore or leak", () => {
    const body = `box.meta.note = "A";
export function get() { return box.meta.note; }
export function bump() { box.meta.note = "B"; return box.meta.note; }`;
    const box = makeBox();
    const ex = runModule(body, box);
    expect(litValue(callTranspiledExportFull(ex, "get", []).result)).toEqual({
      ok: true,
      value: "A",
    });
    expect(litValue(callTranspiledExportFull(ex, "bump", []).result)).toEqual({
      ok: true,
      value: "B",
    });
    expect(litValue(noteOf(box))).toEqual({ ok: true, value: "init" });
    expect(litValue(callTranspiledExportFull(ex, "get", []).result)).toEqual({
      ok: true,
      value: "A",
    });
  });

  it("repeated module loads are order independent and keep the shared baseline", () => {
    const writeBody = `box.meta.note = "A";
export function get() { return box.meta.note; }`;
    const readBody = `export function get() { return box.meta.note; }`;
    for (const order of [
      ["write", "read"],
      ["read", "write"],
    ] as const) {
      resetEngineCaches();
      resetHeapTransactionForTest();
      const box = makeBox();
      for (const step of order) {
        const ex = runModule(step === "write" ? writeBody : readBody, box);
        expect(litValue(callTranspiledExportFull(ex, "get", []).result)).toEqual({
          ok: true,
          value: step === "write" ? "A" : "init",
        });
        expect(litValue(noteOf(box))).toEqual({ ok: true, value: "init" });
      }
    }
  });
});

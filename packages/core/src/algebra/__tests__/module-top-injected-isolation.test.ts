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

  it("class static fields and class declaration bindings observe post-write state while baseline restores", () => {
    const cases: Array<{ name: string; body: string; fn?: string }> = [
      {
        name: "direct write with exported snap",
        body: `class C { static p = box; }
box.meta.note = "A";
export function get() { return C.p.meta.note; }
export const snap = C.p.meta.note;`,
      },
      {
        name: "write through class static alias",
        body: `class C { static p = box; }
C.p.meta.note = "A";
export function get() { return C.p.meta.note; }`,
      },
      {
        name: "nested block class binding captured by closure",
        body: `let get;
{ class C { static p = box; } C.p.meta.note = "A"; get = () => C.p.meta.note; }
export { get };`,
      },
      {
        name: "exported class declaration",
        body: `export class C { static p = box; }
box.meta.note = "A";
export function get() { return C.p.meta.note; }`,
      },
    ];
    for (const tc of cases) {
      const box = makeBox();
      const ex = runModule(tc.body, box);
      expect(
        litValue(callTranspiledExportFull(ex, tc.fn ?? "get", []).result),
        tc.name,
      ).toEqual({
        ok: true,
        value: nativeValue(tc.body, `${tc.fn ?? "get"}()`),
      });
      if ("snap" in ex) {
        expect(litValue(ex.snap as Abs), tc.name).toEqual({ ok: true, value: "A" });
      }
      expect(litValue(noteOf(box)), tc.name).toEqual({ ok: true, value: "init" });
    }
  });

  it("classic for header bindings isolate aliases written through them", () => {
    const cases: Array<{ name: string; body: string; fn?: string }> = [
      {
        name: "single let header",
        body: `let once = true;
let get;
for (let p = box; once; once = false) { p.meta.note = "A"; get = () => p.meta.note; }
export { get };`,
      },
      {
        name: "cellized header reassigned in body",
        body: `let once = true;
let get;
for (let p = box; once; once = false) { p.meta.note = "A"; p = box; get = () => p.meta.note; }
export { get };`,
      },
      {
        name: "multi-declarator header",
        body: `let get;
for (let i = 0, q = box; i < 1; i++) { q.meta.note = "A"; get = () => q.meta.note; }
export { get };`,
      },
      {
        name: "destructured header",
        body: `let once = true;
let get;
for (let [x] = [box]; once; once = false) { x.meta.note = "A"; get = () => x.meta.note; }
export { get };`,
      },
      {
        name: "header closure created in test",
        body: `let f;
for (let p = box; (p.meta.note = "A", f = () => p.meta.note, false); ) {}
export { f };`,
        fn: "f",
      },
      {
        name: "header closure created in update",
        body: `let once = true;
let f;
for (let p = box; once; once = false, (p.meta.note = "A", f = () => p.meta.note)) {}
export { f };`,
        fn: "f",
      },
    ];
    for (const tc of cases) {
      const box = makeBox();
      const ex = runModule(tc.body, box, { mode: "exec" });
      expect(
        litValue(callTranspiledExportFull(ex, tc.fn ?? "get", []).result),
        tc.name,
      ).toEqual({
        ok: true,
        value: nativeValue(tc.body, `${tc.fn ?? "get"}()`),
      });
      expect(litValue(noteOf(box)), tc.name).toEqual({ ok: true, value: "init" });
    }
  });

  it("for-of/in destructured header sub-bindings isolate aliases", () => {
    const cases: Array<{ name: string; body: string }> = [
      {
        name: "array const destructure",
        body: `let get;
for (const [x] of [[box]]) { x.meta.note = "A"; get = () => x.meta.note; }
export { get };`,
      },
      {
        name: "object const destructure",
        body: `let get;
for (const { k: x } of [{ k: box }]) { x.meta.note = "A"; get = () => x.meta.note; }
export { get };`,
      },
      {
        name: "cellized let destructure",
        body: `let get;
for (let [x] of [[box]]) { x.meta.note = "A"; x = box; get = () => x.meta.note; }
export { get };`,
      },
      {
        name: "var destructure",
        body: `let get;
for (var [x] of [[box]]) { x.meta.note = "A"; get = () => x.meta.note; }
export { get };`,
      },
    ];
    for (const tc of cases) {
      const box = makeBox();
      const ex = runModule(tc.body, box);
      expect(litValue(callTranspiledExportFull(ex, "get", []).result), tc.name).toEqual({
        ok: true,
        value: nativeValue(tc.body, "get()"),
      });
      expect(litValue(noteOf(box)), tc.name).toEqual({ ok: true, value: "init" });
    }
  });

  it("catch parameter bindings isolate aliases written through them", () => {
    const cases: Array<{ name: string; body: string }> = [
      {
        name: "simple catch parameter",
        body: `let get;
try { throw box; } catch (p) { p.meta.note = "A"; get = () => p.meta.note; }
export { get };`,
      },
      {
        name: "destructured catch parameter",
        body: `let get;
try { throw { meta: box }; } catch ({ meta: p }) { p.meta.note = "A"; get = () => p.meta.note; }
export { get };`,
      },
      {
        name: "cellized catch parameter reassigned",
        body: `let get;
try { throw box; } catch (p) { p.meta.note = "A"; p = box; get = () => p.meta.note; }
export { get };`,
      },
      {
        name: "cellized destructured catch parameter",
        body: `let get;
try { throw { meta: box }; } catch ({ meta: p }) { p.meta.note = "A"; p = box; get = () => p.meta.note; }
export { get };`,
      },
    ];
    for (const tc of cases) {
      const box = makeBox();
      const ex = runModule(tc.body, box);
      expect(litValue(callTranspiledExportFull(ex, "get", []).result), tc.name).toEqual({
        ok: true,
        value: nativeValue(tc.body, "get()"),
      });
      expect(litValue(noteOf(box)), tc.name).toEqual({ ok: true, value: "init" });
    }
  });

  it("untouched injected bindings stay shared and sibling analyses see restored baseline", () => {
    const readOnlyCases = [
      `class C { static p = box; }
export function getBox() { return C.p; }`,
      `let getBox;
for (const [x] of [[box]]) { getBox = () => x; }
export { getBox };`,
      `let getBox;
try { throw box; } catch (p) { getBox = () => p; }
export { getBox };`,
    ];
    for (const body of readOnlyCases) {
      const box = makeBox();
      const ex = runModule(body, box);
      expect(callTranspiledExportFull(ex, "getBox", []).result).toBe(box);
      expect(litValue(noteOf(box))).toEqual({ ok: true, value: "init" });
    }

    const box = makeBox();
    const other = makeBox();
    const ex = runTranspiled(
      `import { box, other } from "./a.js";
class C { static p = box; }
box.meta.note = "A";
export function getOther() { return other; }
export function getClass() { return C.p.meta.note; }`,
      {
        mode: "analyze",
        modules: { "./a.js": { named: { box, other }, evaluated: true } },
      },
    );
    expect(callTranspiledExportFull(ex, "getOther", []).result).toBe(other);
    expect(litValue(callTranspiledExportFull(ex, "getClass", []).result)).toEqual({
      ok: true,
      value: "A",
    });
    expect(litValue(noteOf(box))).toEqual({ ok: true, value: "init" });
    expect(litValue(noteOf(other))).toEqual({ ok: true, value: "init" });

    const writeCases: Array<{ body: string; mode?: "exec" }> = [
      {
        body: `class C { static p = box; }
box.meta.note = "A";
export function get() { return C.p.meta.note; }`,
      },
      {
        body: `let once = true;
let get;
for (let p = box; once; once = false) { p.meta.note = "A"; get = () => p.meta.note; }
export { get };`,
        mode: "exec",
      },
      {
        body: `let get;
for (const [x] of [[box]]) { x.meta.note = "A"; get = () => x.meta.note; }
export { get };`,
      },
      {
        body: `let get;
try { throw box; } catch (p) { p.meta.note = "A"; get = () => p.meta.note; }
export { get };`,
      },
    ];
    for (const tc of writeCases) {
      const box = makeBox();
      const writeEx = runModule(tc.body, box, tc.mode ? { mode: tc.mode } : {});
      expect(litValue(callTranspiledExportFull(writeEx, "get", []).result)).toEqual({
        ok: true,
        value: "A",
      });
      expect(litValue(noteOf(box))).toEqual({ ok: true, value: "init" });
      const readEx = runModule(`export function read() { return box.meta.note; }`, box);
      expect(litValue(callTranspiledExportFull(readEx, "read", []).result)).toEqual({
        ok: true,
        value: "init",
      });
    }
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

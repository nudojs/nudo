/**
 * Phase 2 snapshot COW regressions:
 * - lazy `$snap` snapshots materialize on reachable writes (nested/alias safe),
 *   unrelated writes stay O(1) and do not deep-copy;
 * - fork/switch baselines are shallow references backed by the heap transaction
 *   (arm-end shallow views keep direct-slot join precision);
 * - loop pack snapshots are lazy COW and unpack copies into live bindings;
 * - generator capture is lazy COW and restore copies into live bindings;
 * - native differential for nested/aliased in-place mutations across fork /
 *   switch / loop / generator (live + eager fallback).
 */
import { describe, it, expect, beforeEach } from "vitest";
import v8 from "node:v8";
import vm from "node:vm";
import { anyAbs, abs, litValue, numLit, type Abs } from "../abs.ts";
import { formatAbs } from "../format/format.ts";
import { makeSum, objOf, setSlot, type ObjShape } from "../objects.ts";
import { markInjectedModuleValue } from "../diagnostics/module-init.ts";
import {
  $snap,
  $forkBaseline,
  $forkArmInit,
  materializePendingSnapshots,
  noteHeapWrite,
  pendingSnapshotDebugForTest,
  prunePendingSnapshotsForTest,
  resetHeapTransactionForTest,
} from "../exec/runtime/heap-transaction.ts";
import { call, resetEngineCaches } from "./eval-helpers.ts";
import { runTranspiled, callTranspiledExportFull } from "../exec/run.ts";
import { transpileSource } from "../exec/transpile.ts";

function boolAbs(v: boolean): Abs {
  return abs({ k: "prim", type: "boolean" }, { op: "lit", value: v }, undefined, "exact");
}

function nativeCall(src: string, fnName: string, args: unknown[]): unknown {
  const code = src.replace(/\bexport\s+/g, "");
  // eslint-disable-next-line no-new-func
  return new Function("__args", `${code}\nreturn ${fnName}(...__args);`)(args);
}

function engineLit(
  src: string,
  fnName: string,
  args: Abs[],
  opts?: { disableGenLive?: boolean },
): unknown {
  const ex = runTranspiled(src, { mode: "analyze", ...(opts ?? {}) });
  const r = callTranspiledExportFull(ex, fnName, args);
  return literalValueOf(r.result);
}

function literalValueOf(a: Abs): unknown {
  const lv = litValue(a);
  if (lv.ok) return lv.value;
  if (a.shape.k === "tuple") {
    const out: unknown[] = [];
    for (const el of a.shape.elements) {
      const l = litValue(el);
      if (!l.ok) return `not-lit:${formatAbs(a)}`;
      out.push(l.value);
    }
    return out;
  }
  return `not-lit:${formatAbs(a)}`;
}

function slotVal(o: Abs, key: string): Abs {
  return (o.shape as ObjShape).slots[key]!.value;
}

describe("lazy $snap COW", () => {
  beforeEach(() => {
    resetEngineCaches();
    resetHeapTransactionForTest();
  });

  it("leaves and host values pass through", () => {
    const leaf = numLit(3);
    expect($snap(leaf)).toBe(leaf);
    const host = { not: "abs" };
    expect($snap(host as unknown as Abs)).toBe(host);
  });

  it("injected module values get deep baselines and arm-entry copies; local values stay shallow", () => {
    const local = objOf({ x: { value: numLit(1) } });
    expect($forkBaseline(local)).toBe(local);
    const meta = objOf({ note: { value: numLit(0) } });
    const box = objOf({ meta: { value: meta } });
    markInjectedModuleValue(box);
    const base = $forkBaseline(box, new WeakMap());
    expect(base).not.toBe(box);
    expect(slotVal(base, "meta")).not.toBe(meta);
    const arm = $forkArmInit(base, new WeakMap());
    expect(arm).not.toBe(base);
    expect(slotVal(arm, "meta")).not.toBe(slotVal(base, "meta"));
    expect($forkArmInit(local, new WeakMap())).toBe(local);
    // Union (sum) bindings get shallow arm copies (with member roots copied)
    // so abstract recursive loops do not drive the heap transaction over
    // shared union members.
    const a = objOf({ x: { value: numLit(1) } });
    const b = objOf({ x: { value: numLit(2) } });
    const sum = makeSum(a, b);
    const sumArm = $forkArmInit(sum, new WeakMap());
    expect(sumArm).not.toBe(sum);
    const members = (sumArm.shape as Extract<Abs["shape"], { k: "sum" }>).members;
    expect(members[0]).not.toBe(a);
    expect(members[1]).not.toBe(b);
  });

  it("unrelated writes do not materialize; reachable nested writes isolate and preserve aliases", () => {
    const inner = objOf({ x: { value: numLit(1) } });
    const root = objOf({ inner: { value: inner } });
    const memo = new WeakMap<object, Abs>();
    const snapRoot = $snap(root, memo);
    const snapInner = $snap(inner, memo);

    // Shallow view: child ref still points at the live inner until a write.
    expect(slotVal(snapRoot, "inner")).toBe(inner);

    // Unrelated target write must not force materialization.
    const other = objOf({ y: { value: numLit(0) } });
    noteHeapWrite(other);
    setSlot((other.shape as ObjShape).slots, "y", { value: numLit(9) });
    expect(slotVal(snapRoot, "inner")).toBe(inner);

    // Nested reachable write materializes the group BEFORE mutation.
    noteHeapWrite(inner);
    setSlot((inner.shape as ObjShape).slots, "x", { value: numLit(2) });

    const snapChild = slotVal(snapRoot, "inner");
    expect(snapChild).toBe(snapInner); // memo alias identity preserved
    expect(litValue(slotVal(snapChild, "x"))).toEqual({ ok: true, value: 1 });
    expect(litValue(slotVal(inner, "x"))).toEqual({ ok: true, value: 2 });
    expect(litValue(slotVal(slotVal(root, "inner"), "x"))).toEqual({ ok: true, value: 2 });
  });

  it("self-referential snapshot materializes to its own identity", () => {
    const o = objOf({ x: { value: numLit(0) } });
    (o.shape as ObjShape).slots.self = { value: o };
    const snap = $snap(o);
    noteHeapWrite(o);
    setSlot((o.shape as ObjShape).slots, "x", { value: numLit(1) });
    expect(slotVal(snap, "self")).toBe(snap);
    expect(litValue(slotVal(snap, "x"))).toEqual({ ok: true, value: 0 });
    expect(litValue(slotVal(o, "x"))).toEqual({ ok: true, value: 1 });
  });

  it("explicit flush materializes pending snapshots", () => {
    const o = objOf({ x: { value: numLit(1) } });
    const snap = $snap(o);
    materializePendingSnapshots();
    expect(slotVal(snap, "x")).not.toBe(o);
    setSlot((o.shape as ObjShape).slots, "x", { value: numLit(5) });
    expect(litValue(slotVal(snap, "x"))).toEqual({ ok: true, value: 1 });
  });

  it("large snapshot write path-copies only the ancestor chain and keeps untouched siblings shared", () => {
    const siblings = Array.from({ length: 40 }, (_, i) => objOf({ v: { value: numLit(i) } }));
    const target = objOf({ x: { value: numLit(2) } });
    const spec: Record<string, { value: Abs }> = { target: { value: target } };
    for (let i = 0; i < siblings.length; i++) spec[`s${i}`] = { value: siblings[i]! };
    const root = objOf(spec);
    const snap = $snap(root);
    noteHeapWrite(target);
    setSlot((target.shape as ObjShape).slots, "x", { value: numLit(3) });
    expect(slotVal(snap, "s0")).toBe(siblings[0]);
    const snapTarget = slotVal(snap, "target");
    expect(snapTarget).not.toBe(target);
    expect(litValue(slotVal(snapTarget, "x"))).toEqual({ ok: true, value: 2 });
    expect(litValue(slotVal(target, "x"))).toEqual({ ok: true, value: 3 });
  });

  it("pending reachability cache is weak and dead snapshots prune without retaining the graph", async () => {
    let inner: Abs | undefined = objOf({ x: { value: numLit(1) } });
    let root: Abs | undefined = objOf({ inner: { value: inner } });
    let snap: Abs | undefined = $snap(root);
    const weakSnap = new WeakRef(snap);
    // An unrelated write builds/caches reachability but must not retain nodes strongly.
    const other = objOf({ y: { value: numLit(0) } });
    noteHeapWrite(other);
    setSlot((other.shape as ObjShape).slots, "y", { value: numLit(9) });
    expect(pendingSnapshotDebugForTest().reachCached).toBe(1);

    snap = undefined;
    root = undefined;
    inner = undefined;
    v8.setFlagsFromString("--expose-gc");
    const gc = vm.runInNewContext("gc") as () => void;
    for (let i = 0; i < 6; i++) {
      gc();
      await new Promise((r) => setTimeout(r, 0));
    }
    expect(weakSnap.deref()).toBeUndefined();
    prunePendingSnapshotsForTest();
    expect(pendingSnapshotDebugForTest()).toEqual({ groups: 0, records: 0, reachCached: 0 });
  });
});

describe("fork/switch shallow baselines + transaction", () => {
  beforeEach(() => resetEngineCaches());

  it("fork nested alias mutation/rebind: concrete branches match native, abstract is sound", () => {
    const src = `export function f(c) {
      let o = { inner: { x: 0 } };
      let p = o;
      if (c) { p.inner.x = 1; } else { p = { inner: { x: 2 } }; }
      return [o.inner.x, p.inner.x];
    }`;
    for (const flag of [true, false]) {
      expect(engineLit(src, "f", [boolAbs(flag)])).toEqual(nativeCall(src, "f", [flag]));
    }
    const r = call(src, "f", [anyAbs]).result;
    expect(litValue(r).ok).toBe(false);
    const text = formatAbs(r) ?? "";
    expect(text).toContain("1");
    expect(text).toContain("2");
  });

  it("fork direct-slot mutate + sibling rebind keeps exact join", () => {
    const src = `export function f(c) {
      let p = { x: 0 };
      if (c) { p.x = 1; } else { p = { x: 2 }; }
      return p.x;
    }`;
    for (const flag of [true, false]) {
      expect(engineLit(src, "f", [boolAbs(flag)])).toEqual(nativeCall(src, "f", [flag]));
    }
    expect(formatAbs(call(src, "f", [anyAbs]).result)).toMatch(/^1 \| 2\s/);
  });

  it("fork nested mutate + sibling rebind keeps rebound binding exact (no baseline leak)", () => {
    const src = `export function f(c) {
      let p = { inner: { x: 0 } };
      if (c) { p.inner.x = 1; } else { p = { inner: { x: 2 } }; }
      return p.inner.x;
    }`;
    expect(formatAbs(call(src, "f", [anyAbs]).result)).toMatch(/^1 \| 2\s/);
  });

  it("switch case-test object mutation stays in the shared baseline", () => {
    const src = `export function f(x) {
      const state = { n: 0 };
      const t = (v) => { state.n = state.n + 1; return v; };
      switch (x) { case t(1): break; case t(2): break; }
      return state.n;
    }`;
    expect(engineLit(src, "f", [numLit(1)])).toBe(nativeCall(src, "f", [1]));
    expect(engineLit(src, "f", [numLit(2)])).toBe(nativeCall(src, "f", [2]));
    // Abstract disc evaluates all case tests (upper-bound side effects).
    expect(litValue(call(src, "f", [anyAbs]).result)).toEqual({ ok: true, value: 2 });
  });

  it("switch case-test Map mutation stays in the shared baseline", () => {
    const src = `export function f(x) {
      const m = new Map();
      const t = (v) => { m.set(v, v); return v; };
      switch (x) { case t(1): break; case t(2): break; }
      return m.size;
    }`;
    expect(engineLit(src, "f", [numLit(1)])).toBe(nativeCall(src, "f", [1]));
    expect(engineLit(src, "f", [numLit(2)])).toBe(nativeCall(src, "f", [2]));
    expect(litValue(call(src, "f", [anyAbs]).result)).toEqual({ ok: true, value: 2 });
  });
});

describe("loop pack lazy snapshots + unpack isolation", () => {
  beforeEach(() => resetEngineCaches());

  it("nested object mutation across iterations matches native; abstract break is not wrong-exact", () => {
    const src = `export function f(flag) {
      let p = { inner: { x: 0 } };
      for (const v of [1, 2, 3]) {
        p.inner.x = p.inner.x + 1;
        if (flag) break;
      }
      return p.inner.x;
    }`;
    for (const flag of [true, false]) {
      expect(engineLit(src, "f", [boolAbs(flag)])).toEqual(nativeCall(src, "f", [flag]));
    }
    const r = call(src, "f", [anyAbs]).result;
    expect(litValue(r).ok).toBe(false);
    expect(formatAbs(r)).not.toBe("1  #exact");
    expect(formatAbs(r)).not.toBe("3  #exact");
  });

  it("outer binding reassignment + nested mutation is exact", () => {
    const src = `export function f() {
      let p = { inner: { x: 0 } };
      for (const v of [1, 2, 3]) {
        p = { inner: { x: v } };
        p.inner.x = p.inner.x + 10;
      }
      return p.inner.x;
    }`;
    expect(engineLit(src, "f", [])).toEqual(nativeCall(src, "f", []));
  });

  it("loop-carried nested object mutation without abstract exits is exact", () => {
    const src = `export function f() {
      let p = { inner: { s: "" } };
      for (const v of [1, 2, 3]) { p.inner.s = p.inner.s + v; }
      return p.inner.s;
    }`;
    expect(engineLit(src, "f", [])).toEqual(nativeCall(src, "f", []));
  });
});

describe("generator capture lazy COW + restore isolation (live & eager)", () => {
  beforeEach(() => resetEngineCaches());

  it("nested in-place mutation timeline is not polluted; both paths match native", () => {
    const src = `export function f() {
      let o = { inner: { x: 0 } };
      function* g() {
        o.inner.x = o.inner.x + 1;
        yield o.inner.x;
        o.inner.x = o.inner.x + 1;
        yield o.inner.x;
      }
      const it = g();
      it.next();
      const a = o.inner.x;
      it.next();
      const b = o.inner.x;
      return [a, b];
    }`;
    const native = nativeCall(src, "f", []);
    expect(engineLit(src, "f", [])).toEqual(native);
    expect(engineLit(src, "f", [], { disableGenLive: true })).toEqual(native);
  });

  it("restore restores nested/aliased state independently of timeline snapshots", () => {
    const src = `export function f() {
      let o = { v: 1 };
      let p = o;
      function* g() { o.v = 2; yield 1; p.v = 3; yield 2; }
      const it = g();
      it.next();
      return [o.v, p.v, o === p];
    }`;
    const native = nativeCall(src, "f", []);
    expect(engineLit(src, "f", [])).toEqual(native);
    expect(engineLit(src, "f", [], { disableGenLive: true })).toEqual(native);
  });

  it("eager fallback join snapshot is isolated from later outer mutations", () => {
    const src = `export function f() {
      let o = { inner: { x: 0 } };
      function* g() { o.inner.x = 7; yield 1; }
      const it = g();
      it.next();
      const a = o.inner.x;
      o.inner.x = 9;
      return [a, o.inner.x];
    }`;
    const native = nativeCall(src, "f", []);
    expect(engineLit(src, "f", [], { disableGenLive: true })).toEqual(native);
    expect(engineLit(src, "f", [])).toEqual(native);
  });
});

describe("Phase 2 emitted protocol", () => {
  it("fork/switch use shallow baselines and arm-end shallow views; loop/gen use $snap + unpack/restore $copy", () => {
    // legacy 词法快照协议（cell-backed 默认路径不再走这些槽位）。
    const legacy = { cellPrototype: false } as const;
    const forkSrc = `export function f(c) { let o = { x: 0 }; if (c) { o = { x: 1 }; } return o.x; }`;
    const forkJs = transpileSource(forkSrc, { source: forkSrc, ...legacy });
    expect(forkJs).toContain("const __fk0_o = $forkBaseline(o, __fkCopyMemo);");
    expect(forkJs).toContain("o = $forkArmInit(__fk0_o, __fkArmMemo);");
    expect(forkJs).toContain("$forkArmSnap(o, __fk0_o)");
    expect(forkJs).not.toContain("$copy(__fk0_o");

    const swSrc = `export function f(c) { let o = { x: 0 }; switch (c) { case 1: o = { x: 1 }; break; default: o = { x: 2 }; } return o.x; }`;
    const swJs = transpileSource(swSrc, { source: swSrc, ...legacy });
    expect(swJs).toContain("let __sw0_o = $forkBaseline(o, __swCopyMemo);");
    expect(swJs).toContain("o = $forkArmInit(__sw0_o, __swArmMemo);");
    expect(swJs).toContain("$forkArmSnap(o, __sw0_o)");
    expect(swJs).not.toContain("$copy(__sw0_o");

    const loopSrc = `export function f(xs) { let s = 0; for (const x of xs) { s = s + x; } return s; }`;
    const loopJs = transpileSource(loopSrc, { source: loopSrc, ...legacy });
    expect(loopJs).toContain('$snap(s, __packCopyMemo)');
    expect(loopJs).toContain('$copy($get(__lp, "s"), __unpackCopyMemo)');

    const genSrc = `export function f() { let n = 0; function* g() { n = n + 1; yield 1; } const it = g(); it.next(); return n; }`;
    const genJs = transpileSource(genSrc, { source: genSrc, ...legacy });
    expect(genJs).toContain("$snap(n, __gSnapMemo)");
    expect(genJs).toContain("$copy(__gSnapVals[0], __gRestoreMemo)");
  });
});

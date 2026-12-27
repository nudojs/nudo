import { describe, it, expect, beforeEach } from "vitest";
import { abs, numLit, litValue, anyAbs, type Abs } from "../abs.ts";
import { objOf } from "../objects.ts";
import { $set } from "../exec/runtime/containers/member.ts";
import { runTranspiled, callTranspiledExportFull } from "../exec/run.ts";
import { setEvalCallCollector, type EvalCallRecord } from "../exec/calls.ts";
import { resetEngineCaches } from "./eval-helpers.ts";
import { resetHeapTransactionForTest } from "../exec/runtime/heap-transaction.ts";

type SlotMap = Record<string, { value: Abs }>;

function slotsOf(a: Abs): SlotMap {
  return (a.shape as { slots: SlotMap }).slots;
}

function numAt(a: Abs): unknown {
  const r = litValue(a);
  return r.ok ? r.value : undefined;
}

/** >32 mutable nodes so snapshotCallArgs takes the lazy $snap path. */
function bigGraph(): { root: Abs; g0: Abs; g1: Abs } {
  const slots: SlotMap = {};
  for (let i = 0; i < 40; i++) {
    slots[`g${i}`] = { value: objOf({ v: { value: numLit(i) } }) };
  }
  slots.tuple = {
    value: abs({ k: "tuple", elements: [numLit(1), numLit(2)] }, undefined, undefined, "exact"),
  };
  const root = objOf(slots);
  return { root, g0: slots.g0!.value, g1: slots.g1!.value };
}

function boolAbs(v: boolean): Abs {
  return abs({ k: "prim", type: "boolean" }, { op: "lit", value: v }, undefined, "exact");
}

function withCollector<T>(body: (records: EvalCallRecord[]) => T): T {
  const records: EvalCallRecord[] = [];
  const prev = setEvalCallCollector((r) => records.push(r));
  try {
    return body(records);
  } finally {
    setEvalCallCollector(prev);
  }
}

beforeEach(() => {
  resetEngineCaches();
  resetHeapTransactionForTest();
});

describe("call argument snapshots (lazy large graphs)", () => {
  it("collector observes pre-call state across set/delete/add/push mutations", () => {
    const src = `
      function mutate(o) {
        o.g0.v = 100;
        delete o.g1.v;
        o.g2.extra = 1;
        o.tuple.push(3);
        return o.g0.v;
      }
      export function f(o) { return mutate(o); }
    `;
    withCollector((records) => {
      const run = runTranspiled(src, { mode: "analyze" });
      const { root } = bigGraph();
      const res = callTranspiledExportFull(run, "f", [root]);
      expect(numAt(res.result)).toBe(100);
      const rec = records.find((r) => r.fnName === "mutate");
      expect(rec).toBeDefined();
      const arg = rec!.args[0]!;
      const slots = slotsOf(arg);
      expect(numAt(slots.g0!.value && slotsOf(slots.g0!.value).v!.value)).toBe(0);
      expect(Object.prototype.hasOwnProperty.call(slotsOf(slots.g1!.value), "v")).toBe(true);
      expect(Object.prototype.hasOwnProperty.call(slotsOf(slots.g2!.value), "extra")).toBe(false);
      const tuple = slots.tuple!.value;
      expect(tuple.shape.k).toBe("tuple");
      expect((tuple.shape as { elements: Abs[] }).elements).toHaveLength(2);
    });
  });

  it("preserves f(obj, obj) alias identity in records and snapshots pre-call state", () => {
    const src = `
      function pair(a, b) { a.g0.v = 7; return a === b; }
      export function f(o) { return pair(o, o); }
    `;
    withCollector((records) => {
      const run = runTranspiled(src, { mode: "analyze" });
      const { root } = bigGraph();
      callTranspiledExportFull(run, "f", [root]);
      const rec = records.find((r) => r.fnName === "pair");
      expect(rec).toBeDefined();
      expect(rec!.args[0]).toBe(rec!.args[1]);
      const g0 = slotsOf(rec!.args[0]!).g0!.value;
      expect(numAt(slotsOf(g0).v!.value)).toBe(0);
    });
  });

  it("preserves pre-call state for calls inside fork/switch arms", () => {
    const src = `
      function bump(o) { o.g0.v = o.g0.v + 1; }
      export function f(c, o) {
        if (c) { bump(o); } else { o.g0.v = 4; }
        return o.g0.v;
      }
    `;
    withCollector((records) => {
      const run = runTranspiled(src, { mode: "analyze" });
      const { root } = bigGraph();
      callTranspiledExportFull(run, "f", [anyAbs, root]);
      const bumpRec = records.find((r) => r.fnName === "bump");
      expect(bumpRec).toBeDefined();
      const g0 = slotsOf(bumpRec!.args[0]!).g0!.value;
      expect(numAt(slotsOf(g0).v!.value)).toBe(0);
      // concrete branches still match native behavior
      expect(numAt(callTranspiledExportFull(run, "f", [boolAbs(true), bigGraph().root]).result)).toBe(1);
      expect(numAt(callTranspiledExportFull(run, "f", [boolAbs(false), bigGraph().root]).result)).toBe(4);
    });
  });

  it("keeps escaped snapshot pre-call when its shared child is mutated in a later scope", () => {
    const src = `
      function spy(o) { return o.g0.v; }
      export function f(o) { return spy(o); }
    `;
    let root!: Abs;
    let g0!: Abs;
    const rec = withCollector((records) => {
      const run = runTranspiled(src, { mode: "analyze" });
      ({ root, g0 } = bigGraph());
      callTranspiledExportFull(run, "f", [root], { shareArgs: true });
      return records.find((r) => r.fnName === "spy")!;
    });
    expect(rec).toBeDefined();
    // Later-scope write to a nested node shared with the snapshot view.
    $set(g0, "v", numLit(99));
    expect(numAt(slotsOf(g0).v!.value)).toBe(99);
    const slug = slotsOf(rec.args[0]!).g0!.value;
    expect(numAt(slotsOf(slug).v!.value)).toBe(0);
  });

  it("preserves readonly metadata on lazily snapshot-cloned child arrays/tuples", () => {
    const src = `
      function touch(o) {
        o.roTuple.push(3);
        o.roArr.push(9);
        return 1;
      }
      export function f(o) { return touch(o); }
    `;
    const roTuple = abs(
      { k: "tuple", elements: [numLit(1), numLit(2)], readonly: true },
      undefined,
      undefined,
      "exact",
    );
    const roArr = abs(
      { k: "arr", element: numLit(1), readonly: true },
      undefined,
      undefined,
      "exact",
    );
    withCollector((records) => {
      const run = runTranspiled(src, { mode: "analyze" });
      const slots: SlotMap = {};
      for (let i = 0; i < 40; i++) slots[`g${i}`] = { value: objOf({ v: { value: numLit(i) } }) };
      slots.roTuple = { value: roTuple };
      slots.roArr = { value: roArr };
      const root = objOf(slots);
      callTranspiledExportFull(run, "f", [root]);
      const rec = records.find((r) => r.fnName === "touch");
      expect(rec).toBeDefined();
      const arg = rec!.args[0]!;
      const snapTuple = slotsOf(arg).roTuple!.value;
      expect((snapTuple.shape as { readonly?: boolean }).readonly).toBe(true);
      expect((snapTuple.shape as { elements: Abs[] }).elements).toHaveLength(2);
      const snapArr = slotsOf(arg).roArr!.value;
      expect((snapArr.shape as { readonly?: boolean }).readonly).toBe(true);
    });
  });

  it("generated export boundary still isolates external mutable args (D1)", () => {
    const src = `
      function touch(o) { o.g0.v = 5; }
      export function f(o) { touch(o); return o.g0.v; }
    `;
    withCollector((records) => {
      const run = runTranspiled(src, { mode: "analyze" });
      const { root, g0 } = bigGraph();
      const res = callTranspiledExportFull(run, "f", [root]);
      expect(numAt(res.result)).toBe(5);
      // external argument untouched (defensive copy at export call boundary)
      expect(numAt(slotsOf(g0).v!.value)).toBe(0);
      const rec = records.find((r) => r.fnName === "touch");
      expect(rec).toBeDefined();
      expect(numAt(slotsOf(slotsOf(rec!.args[0]!).g0!.value).v!.value)).toBe(0);
    });
  });

  it("coalesces scope lazy batches and freezes only the affected escaped group later", () => {
    const src = `
      function spyA(o) { return o.g0.v; }
      function spyB(o) { return o.g0.v; }
      export function f(a, b) { spyA(a); spyB(b); return 1; }
    `;
    const a = bigGraph();
    const b = bigGraph();
    let recA!: EvalCallRecord;
    let recB!: EvalCallRecord;
    withCollector((records) => {
      const run = runTranspiled(src, { mode: "analyze" });
      callTranspiledExportFull(run, "f", [a.root, b.root], { shareArgs: true });
      recA = records.find((r) => r.fnName === "spyA")!;
      recB = records.find((r) => r.fnName === "spyB")!;
    });
    expect(recA).toBeDefined();
    expect(recB).toBeDefined();
    // Both escaped snapshots are still lazy and share their live child nodes.
    expect(slotsOf(recA.args[0]!).g0!.value).toBe(a.g0);
    expect(slotsOf(recB.args[0]!).g0!.value).toBe(b.g0);
    // An unrelated later-scope write does not freeze either group.
    const other = objOf({ y: { value: numLit(0) } });
    $set(other, "y", numLit(1));
    expect(slotsOf(recA.args[0]!).g0!.value).toBe(a.g0);
    expect(slotsOf(recB.args[0]!).g0!.value).toBe(b.g0);
    // Writing B's shared child freezes only B's group; A stays lazy/shared.
    $set(b.g0, "v", numLit(77));
    expect(numAt(slotsOf(slotsOf(recB.args[0]!).g0!.value).v!.value)).toBe(0);
    expect(slotsOf(recA.args[0]!).g0!.value).toBe(a.g0);
    expect(numAt(slotsOf(a.g0).v!.value)).toBe(0);
    // Then writing A's child freezes A's snapshot pre-call state.
    $set(a.g0, "v", numLit(88));
    const recAG0 = slotsOf(recA.args[0]!).g0!.value;
    expect(recAG0).not.toBe(a.g0);
    expect(numAt(slotsOf(recAG0).v!.value)).toBe(0);
    expect(numAt(slotsOf(a.g0).v!.value)).toBe(88);
  });

  it("keeps alias identity and readonly metadata across coalesced escaped arg groups", () => {
    const src = `
      function pair(a, b) { return a === b; }
      function ro(o) { return o.roTuple.length; }
      export function f(a, b) { pair(a, a); ro(b); return 1; }
    `;
    const roTuple = abs(
      { k: "tuple", elements: [numLit(1), numLit(2)], readonly: true },
      undefined,
      undefined,
      "exact",
    );
    const a = bigGraph();
    const bSlots: SlotMap = {};
    for (let i = 0; i < 40; i++) bSlots[`g${i}`] = { value: objOf({ v: { value: numLit(i) } }) };
    bSlots.roTuple = { value: roTuple };
    const bRoot = objOf(bSlots);
    const bTarget = bSlots.g0!.value;
    let pairRec!: EvalCallRecord;
    let roRec!: EvalCallRecord;
    withCollector((records) => {
      const run = runTranspiled(src, { mode: "analyze" });
      callTranspiledExportFull(run, "f", [a.root, bRoot], { shareArgs: true });
      pairRec = records.find((r) => r.fnName === "pair")!;
      roRec = records.find((r) => r.fnName === "ro")!;
    });
    expect(pairRec.args[0]).toBe(pairRec.args[1]);
    const pairRoot = pairRec.args[0]!;
    const roArg = roRec.args[0]!;
    expect(slotsOf(pairRoot).g0!.value).toBe(a.g0);
    expect(slotsOf(roArg).g0!.value).toBe(bTarget);
    // Later-scope write on B freezes B's group only (readonly metadata survives).
    $set(bTarget, "v", numLit(42));
    const roTupleSnap = slotsOf(roArg).roTuple!.value;
    expect((roTupleSnap.shape as { readonly?: boolean }).readonly).toBe(true);
    expect(numAt(slotsOf(slotsOf(roArg).g0!.value).v!.value)).toBe(0);
    // Alias snapshot group stays lazy until its own target is written.
    expect(slotsOf(pairRoot).g0!.value).toBe(a.g0);
    expect(pairRec.args[0]).toBe(pairRec.args[1]);
    $set(a.g0, "v", numLit(43));
    expect(numAt(slotsOf(slotsOf(pairRec.args[0]!).g0!.value).v!.value)).toBe(0);
    expect(pairRec.args[0]).toBe(pairRec.args[1]);
  });
});

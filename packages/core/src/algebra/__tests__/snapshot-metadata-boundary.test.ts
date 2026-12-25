/**
 * COW / snapshot metadata & boundary regressions (2026-12-26):
 * - readonly arr/tuple, slot optional/readonly/internal/symbolKey/cell and
 *   index `fromWrite` metadata survive clone / lazy snapshot / path-copy;
 * - declared-brand identity pairs are registered for snapshot views;
 * - fast tracked-copy materialization preserves nested cycles back to the
 *   snapshot root;
 * - injected-module result isolation path-copies only injected nodes and
 *   ancestors, keeping untouched local subtrees shared and aliases/cycles
 *   intact;
 * - pending-snapshot pruning is amortized and write checkpoints cap the
 *   scanned population.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { abs, numLit, litValue, noteInPlaceWrite, type Abs, type Shape } from "../abs.ts";
import { objOf, setSlot, type ObjShape, type Slot } from "../objects.ts";
import { $copy } from "../exec/runtime/containers/obj.ts";
import {
  $snap,
  isolateResultFromInjected,
  noteHeapWrite,
  pendingSnapshotDebugForTest,
  resetHeapTransactionForTest,
} from "../exec/runtime/heap-transaction.ts";
import { markInjectedModuleValue } from "../diagnostics/module-init.ts";
import { freshInstanceIdOf, markFreshInstance } from "../key/instance-id.ts";

type BrandShape = Extract<Shape, { k: "brand" }>;

function strAbs(value: string): Abs {
  return abs({ k: "prim", type: "string" }, { op: "lit", value }, undefined, "exact");
}

function numOf(a: Abs): unknown {
  const r = litValue(a);
  return r.ok ? r.value : undefined;
}

function slotOf(o: Abs, key: string): Slot {
  return (o.shape as ObjShape).slots[key]!;
}

function slotValue(o: Abs, key: string): Abs {
  return slotOf(o, key).value;
}

function readonlyArr(): Abs {
  return abs({ k: "arr", element: numLit(1), readonly: true }, undefined, undefined, "exact");
}

function readonlyTuple(): Abs {
  return abs({ k: "tuple", elements: [numLit(1), numLit(2)], readonly: true }, undefined, undefined, "exact");
}

beforeEach(() => {
  resetHeapTransactionForTest();
});

describe("snapshot / clone metadata survival", () => {
  it("$copy and $snap preserve readonly, slot metadata, fromWrite index and fresh-instance id", () => {
    const arr = readonlyArr();
    const tuple = readonlyTuple();
    const node = objOf({
      arr: { value: arr, optional: true, readonly: true },
      tuple: { value: tuple, optional: true },
      cell: { value: numLit(7), internal: true, symbolKey: true, cell: true },
    });
    (node.shape as ObjShape).index = {
      key: strAbs("k"),
      value: numLit(3),
      fromWrite: true,
    };
    markFreshInstance(node);

    const copy = $copy(node, new WeakMap());
    expect((slotValue(copy, "arr").shape as { readonly?: boolean }).readonly).toBe(true);
    expect(slotOf(copy, "arr").optional).toBe(true);
    expect(slotOf(copy, "arr").readonly).toBe(true);
    expect((slotValue(copy, "tuple").shape as { readonly?: boolean }).readonly).toBe(true);
    expect(slotOf(copy, "tuple").optional).toBe(true);
    expect(slotOf(copy, "cell").cell).toBe(true);
    expect(slotOf(copy, "cell").internal).toBe(true);
    expect(slotOf(copy, "cell").symbolKey).toBe(true);
    expect((copy.shape as ObjShape).index?.fromWrite).toBe(true);
    expect(freshInstanceIdOf(copy)).toBe(freshInstanceIdOf(node));

    const snap = $snap(node);
    expect((slotValue(snap, "arr").shape as { readonly?: boolean }).readonly).toBe(true);
    expect(slotOf(snap, "arr").optional).toBe(true);
    expect(slotOf(snap, "arr").readonly).toBe(true);
    expect((slotValue(snap, "tuple").shape as { readonly?: boolean }).readonly).toBe(true);
    expect(slotOf(snap, "cell").cell).toBe(true);
    expect(slotOf(snap, "cell").symbolKey).toBe(true);
    expect((snap.shape as ObjShape).index?.fromWrite).toBe(true);

    const viewObj = abs(
      { k: "obj", slots: { length: { value: numLit(1) } }, view: "array" },
      undefined,
      undefined,
      "exact",
    );
    expect(($copy(viewObj, new WeakMap()).shape as Shape & { view?: string }).view).toBe("array");
  });

  it("path-copy keeps readonly metadata on cloned arr children", () => {
    const arr = readonlyArr();
    const target = objOf({ arr: { value: arr } });
    const spec: Record<string, { value: Abs }> = { target: { value: target } };
    for (let i = 0; i < 20; i++) {
      spec[`s${i}`] = { value: objOf({ v: { value: numLit(i) } }) };
    }
    const root = objOf(spec);
    const snap = $snap(root);
    noteHeapWrite(arr);
    const snapArr = slotValue(slotValue(snap, "target"), "arr");
    expect(snapArr).not.toBe(arr);
    expect((snapArr.shape as { readonly?: boolean }).readonly).toBe(true);
  });

  it("snapshot view registers declared-brand identity pair on shared member face", () => {
    const inner = objOf({ x: { value: numLit(1) } });
    const src = abs(
      { k: "brand", name: "Box", shape: inner, qid: "pkg::Box", args: [] },
      undefined,
      undefined,
      "exact",
    );
    const snap = $snap(src);
    expect((snap.shape as BrandShape).qid).toBe("pkg::Box");
    // In-place write on the shared member face must strip the snapshot brand
    // identity (registered by the snapshot view pair).
    noteInPlaceWrite(inner);
    expect((snap.shape as BrandShape).qid).toBeUndefined();
    expect((src.shape as BrandShape).qid).toBeUndefined();
  });

  it("tracked-copy materialization preserves cycles back to the snapshot root", () => {
    const child = objOf({ x: { value: numLit(1) } });
    const root = objOf({ child: { value: child } });
    (child.shape as ObjShape).slots.back = { value: root };
    const snap = $snap(root);
    noteHeapWrite(child);
    setSlot((child.shape as ObjShape).slots, "x", { value: numLit(2) });

    const snapChild = slotValue(snap, "child");
    expect(snapChild).not.toBe(child);
    expect(slotValue(snapChild, "back")).toBe(snap);
    expect(numOf(slotValue(snapChild, "x"))).toBe(1);
    expect(numOf(slotValue(child, "x"))).toBe(2);
  });
});

describe("injected result isolation path-copy", () => {
  it("returns non-injected values unchanged", () => {
    const local = objOf({ v: { value: numLit(1) } });
    expect(isolateResultFromInjected(local)).toBe(local);
  });

  it("only isolates written injected targets; empty target set skips copying", () => {
    const injectedA = objOf({ note: { value: numLit(1) } });
    const injectedB = objOf({ note: { value: numLit(2) } });
    markInjectedModuleValue(injectedA);
    markInjectedModuleValue(injectedB);
    const local = objOf({ y: { value: numLit(3) } });
    const root = objOf({
      a: { value: injectedA },
      b: { value: injectedB },
      local: { value: local },
    });
    expect(isolateResultFromInjected(root, new Map())).toBe(root);
    const out = isolateResultFromInjected(root, new Map([[injectedA as Abs, true]]));
    expect(out).not.toBe(root);
    expect(slotValue(out, "a")).not.toBe(injectedA);
    expect(slotValue(out, "b")).toBe(injectedB);
    expect(slotValue(out, "local")).toBe(local);
  });

  it("copies injected nodes + ancestors only, preserving aliases, cycles and metadata", () => {
    const injectedInner = objOf({ note: { value: numLit(1) } });
    const injectedBox = objOf({ inner: { value: injectedInner } });
    markInjectedModuleValue(injectedBox);
    (injectedInner.shape as ObjShape).slots.self = { value: injectedBox };

    const local = objOf({ y: { value: numLit(2) } });
    const root = objOf({
      box: { value: injectedBox, readonly: true },
      alias: { value: injectedBox },
      local: { value: local },
    });

    const out = isolateResultFromInjected(root);
    expect(out).not.toBe(root);
    expect(slotOf(out, "box").readonly).toBe(true);
    const outBox = slotValue(out, "box");
    expect(outBox).not.toBe(injectedBox);
    expect(slotValue(out, "alias")).toBe(outBox);
    expect(slotValue(out, "local")).toBe(local);
    const outInner = slotValue(outBox, "inner");
    expect(outInner).not.toBe(injectedInner);
    expect(slotValue(outInner, "self")).toBe(outBox);
    expect(numOf(slotValue(outInner, "note"))).toBe(1);
  });
});

describe("pending snapshot group bookkeeping", () => {
  it("amortizes prune while keeping many live snapshots valid", () => {
    const roots: Abs[] = [];
    const targets: Abs[] = [];
    for (let i = 0; i < 80; i++) {
      const target = objOf({ v: { value: numLit(i) } });
      const spec: Record<string, { value: Abs }> = { t: { value: target } };
      for (let j = 0; j < 8; j++) spec[`s${j}`] = { value: objOf({ v: { value: numLit(i + j) } }) };
      roots.push(objOf(spec));
      targets.push(target);
    }
    const snaps = roots.map((r) => $snap(r));
    expect(pendingSnapshotDebugForTest().groups).toBe(80);
    noteHeapWrite(targets[0]!);
    setSlot((targets[0]!.shape as ObjShape).slots, "v", { value: numLit(99) });
    expect(numOf(slotValue(slotValue(snaps[0]!, "t"), "v"))).toBe(0);
    expect(numOf(slotValue(slotValue(snaps[79]!, "t"), "v"))).toBe(79);
    expect(numOf(slotValue(targets[0]!, "v"))).toBe(99);
  });

  it("caps pending population at write checkpoints without corrupting snapshots", () => {
    const roots: Abs[] = [];
    const targets: Abs[] = [];
    for (let i = 0; i < 1030; i++) {
      const target = objOf({ v: { value: numLit(i) } });
      roots.push(objOf({ t: { value: target } }));
      targets.push(target);
    }
    const snaps = roots.map((r) => $snap(r));
    expect(pendingSnapshotDebugForTest().groups).toBe(1030);
    // Write to target 1 triggers overflow materialization of oldest groups.
    noteHeapWrite(targets[1]!);
    setSlot((targets[1]!.shape as ObjShape).slots, "v", { value: numLit(777) });
    expect(pendingSnapshotDebugForTest().groups).toBeLessThanOrEqual(1024);
    // Oldest frozen snapshots keep their pre-write state; newer pending ones
    // remain lazy and still isolate on their own reachable write.
    expect(numOf(slotValue(slotValue(snaps[0]!, "t"), "v"))).toBe(0);
    expect(numOf(slotValue(slotValue(snaps[1]!, "t"), "v"))).toBe(1);
    const last = snaps.length - 1;
    noteHeapWrite(targets[last]!);
    setSlot((targets[last]!.shape as ObjShape).slots, "v", { value: numLit(555) });
    expect(numOf(slotValue(slotValue(snaps[last]!, "t"), "v"))).toBe(last);
    expect(numOf(slotValue(targets[last]!, "v"))).toBe(555);
  });
});

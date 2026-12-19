import { describe, it, expect, beforeEach } from "vitest";
import { anyAbs, abs, litValue, numLit, type Abs } from "../abs.ts";
import { objOf, setSlot, type ObjShape } from "../objects.ts";
import { formatAbs } from "../format/format.ts";
import {
  beginHeapFork,
  endHeapFork,
  heapArmHasSharedWrites,
  noteHeapWrite,
  popHeapArm,
  pushHeapArm,
  resetHeapTransactionForTest,
} from "../exec/runtime/heap-transaction.ts";
import { currentHeapAllocationSeq, heapAllocationSeqOf } from "../state/heap-birth.ts";
import { $objAccessor, lookupObjAccessor } from "../accessors.ts";
import { attachClassSpec, classSpecOfAbs, type EvalClassSpec } from "../state/class-registry.ts";
import {
  freshInstanceIdOf,
  isExternallySourced,
  markExternalObject,
  markFreshInstance,
} from "../key/instance-id.ts";
import { call, resetEngineCaches } from "./eval-helpers.ts";

function slotVal(o: Abs): Abs {
  return (o.shape as ObjShape).slots.x!.value;
}

function setSlotVal(o: Abs, value: Abs): void {
  setSlot((o.shape as ObjShape).slots, "x", { value });
}

function textOf(a: Abs): string {
  return formatAbs(a) ?? "";
}

describe("heap transaction core", () => {
  beforeEach(() => {
    resetEngineCaches();
    resetHeapTransactionForTest();
  });

  it("no state / birth sequence change outside an active fork", () => {
    const o = objOf({ x: { value: numLit(0) } });
    noteHeapWrite(o);
    expect(currentHeapAllocationSeq()).toBe(0);
    expect(heapAllocationSeqOf(o)).toBeUndefined();
    expect(heapArmHasSharedWrites()).toBe(false);
  });

  it("rolls back an arm and merges touched state with untouched baseline via joinAbs", () => {
    const o = objOf({ x: { value: numLit(0) } });
    beginHeapFork();
    pushHeapArm();
    noteHeapWrite(o);
    setSlotVal(o, numLit(1));
    expect(heapArmHasSharedWrites()).toBe(true);
    popHeapArm();
    // rollback restored the baseline before the sibling arm
    expect(litValue(slotVal(o))).toEqual({ ok: true, value: 0 });

    pushHeapArm();
    popHeapArm(); // untouched implicit-else arm contributes baseline
    endHeapFork();

    const merged = slotVal(o);
    expect(litValue(merged).ok).toBe(false);
    expect(textOf(merged)).toContain("0");
    expect(textOf(merged)).toContain("1");
  });

  it("nested forks restore/merge outward correctly", () => {
    const o = objOf({ x: { value: numLit(0) } });
    beginHeapFork();
    pushHeapArm();
    noteHeapWrite(o);
    setSlotVal(o, numLit(4));

    beginHeapFork();
    pushHeapArm();
    noteHeapWrite(o);
    setSlotVal(o, numLit(1));
    popHeapArm();

    pushHeapArm();
    noteHeapWrite(o);
    setSlotVal(o, numLit(2));
    popHeapArm();
    endHeapFork();

    // inner merged in place inside outer arm; outer still restores baseline on pop
    expect(litValue(slotVal(o)).ok).toBe(false);
    expect(textOf(slotVal(o))).toContain("1");
    expect(textOf(slotVal(o))).toContain("2");

    popHeapArm();
    expect(litValue(slotVal(o))).toEqual({ ok: true, value: 0 });
    pushHeapArm();
    popHeapArm(); // outer false arm
    endHeapFork();

    const merged = slotVal(o);
    expect(litValue(merged).ok).toBe(false);
    expect(textOf(merged)).toContain("0");
    expect(textOf(merged)).toContain("1");
    expect(textOf(merged)).toContain("2");
  });

  it("birth mark is non-enumerable, does not copy with spread, and reset invalidates it", () => {
    beginHeapFork();
    const fresh = objOf({ x: { value: numLit(0) } });
    expect(heapAllocationSeqOf(fresh)).toBeDefined();
    // 不可枚举 symbol 不随 `{ ...abs }` 派生（与 WeakMap 未登记副本同口径）
    const copy = { ...fresh };
    expect(heapAllocationSeqOf(copy)).toBeUndefined();
    endHeapFork();
    resetHeapTransactionForTest();
    // reset 以 epoch 隔离旧对象，无需逐对象清理
    expect(heapAllocationSeqOf(fresh)).toBeUndefined();
    expect(currentHeapAllocationSeq()).toBe(0);
  });

  it("arm-fresh objects are not rolled back or merged with baseline", () => {
    const baseline = objOf({ x: { value: numLit(0) } });
    beginHeapFork();
    const fresh = objOf({ x: { value: numLit(0) } });
    const seq = heapAllocationSeqOf(fresh);
    expect(seq).toBeDefined();

    pushHeapArm();
    noteHeapWrite(fresh);
    setSlotVal(fresh, numLit(5));
    expect(heapArmHasSharedWrites()).toBe(false);
    noteHeapWrite(baseline);
    setSlotVal(baseline, numLit(1));
    expect(heapArmHasSharedWrites()).toBe(true);
    popHeapArm();

    // fresh survives unchanged; baseline restored
    expect(litValue(slotVal(fresh))).toEqual({ ok: true, value: 5 });
    expect(litValue(slotVal(baseline))).toEqual({ ok: true, value: 0 });
    pushHeapArm();
    popHeapArm();
    endHeapFork();
    expect(litValue(slotVal(fresh))).toEqual({ ok: true, value: 5 });
  });

  it("restores accessor side state mutated inside an arm", () => {
    const o = objOf({ x: { value: numLit(0) } });
    $objAccessor(o, "x", () => numLit(1), null);
    beginHeapFork();
    pushHeapArm();
    $objAccessor(o, "y", () => numLit(2), null);
    expect(lookupObjAccessor(o, "y")).toBeDefined();
    popHeapArm();
    expect(lookupObjAccessor(o, "y")).toBeUndefined();
    expect(lookupObjAccessor(o, "x")).toBeDefined();
    pushHeapArm();
    popHeapArm();
    endHeapFork();
  });

  it("keeps class spec / fresh id / external marks through merge and restores arm mutations", () => {
    const spec: EvalClassSpec = { name: "A" };
    const inner = objOf({ n: { value: numLit(0) } });
    const inst = abs(
      { k: "brand", name: "A", shape: inner },
      undefined,
      undefined,
      "exact",
    );
    attachClassSpec(inst, spec);
    markFreshInstance(inst);
    markExternalObject(inst);
    const id = freshInstanceIdOf(inst);
    expect(id).toBeDefined();

    beginHeapFork();
    pushHeapArm();
    noteHeapWrite(inst);
    setSlot((inner.shape as ObjShape).slots, "n", { value: numLit(1) });
    const otherSpec: EvalClassSpec = { name: "B" };
    attachClassSpec(inst, otherSpec);
    popHeapArm();

    // arm-mutated side state rolled back
    expect(classSpecOfAbs(inst)).toBe(spec);
    expect(litValue((inner.shape as ObjShape).slots.n!.value)).toEqual({ ok: true, value: 0 });

    pushHeapArm();
    popHeapArm();
    endHeapFork();

    expect(classSpecOfAbs(inst)).toBe(spec);
    expect(freshInstanceIdOf(inst)).toBe(id);
    expect(isExternallySourced(inst)).toBe(true);
    expect(litValue((inner.shape as ObjShape).slots.n!.value).ok).toBe(false);
  });

  it("rejected writes on immutable targets do not widen state (non-mutating no-op)", () => {
    const r = call(
      `export function f(c) {
        const o = Object.freeze({ x: 0 });
        try { if (c) { o.x = 1; } } catch (e) {}
        return o.x;
      }`,
      "f",
      [anyAbs],
    );
    expect(litValue(r.result)).toEqual({ ok: true, value: 0 });
  });
});

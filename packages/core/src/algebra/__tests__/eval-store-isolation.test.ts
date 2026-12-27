/**
 * Explicit EvalStore isolation across collector scopes:
 * - every top-level collector scope gets a fresh store; nested scopes reuse it;
 * - concurrent interleaved scopes keep pending lazy snapshots and fork-arm state
 *   separate (writes in one scope materialize only that scope's snapshots);
 * - the global write barrier stays installed while any store is active and is
 *   uninstalled only when the last active store releases it;
 * - scope close detaches a store even when pending snapshots remain.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { anyAbs, litValue, numLit, strLit, type Abs } from "../abs.ts";
import { objOf, setSlot, type ObjShape } from "../objects.ts";
import { formatAbs } from "../format/format.ts";
import {
  $snap,
  beginHeapFork,
  endHeapFork,
  heapArmHasSharedWrites,
  noteHeapWrite,
  pendingSnapshotDebugForTest,
  popHeapArm,
  pushHeapArm,
  resetHeapTransactionForTest,
} from "../exec/runtime/heap-transaction.ts";
import { runWithCollectorScope, runWithCollectorScopeSync } from "../collector-scope.ts";
import { isHeapArmActive } from "../state/heap-barrier.ts";
import {
  beginCollectionFork,
  endCollectionFork,
  inForkArmScope,
  makeMapAbs,
  mapGetEntry,
  mapSetEntry,
  popCollectionArm,
  pushCollectionArm,
} from "../collections.ts";
import {
  activeIterForkTokens,
  beginIterFork,
  endIterFork,
  iterForkArmActive,
  popIterArm,
  pushIterArm,
  resetIterTransactionForTest,
} from "../state/iter-transaction.ts";
import { currentEvalStore, fallbackEvalStore } from "../state/eval-store.ts";
import { NudoLoopSignal, withAbstractForkArm } from "../state/runtime-state.ts";
import { $gen, $yield } from "../exec/runtime/async.ts";
import { callTranspiledExportFull, runTranspiled } from "../exec/run.ts";
import { fireGenTrigger } from "../state/match-iter.ts";
import { resetEngineCaches } from "./eval-helpers.ts";

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function slotVal(o: Abs, key: string): Abs {
  return (o.shape as ObjShape).slots[key]!.value;
}

function setSlotVal(o: Abs, key: string, value: Abs): void {
  setSlot((o.shape as ObjShape).slots, key, { value });
}

beforeEach(() => {
  resetEngineCaches();
  resetHeapTransactionForTest();
  resetIterTransactionForTest();
});

describe("EvalStore scope isolation", () => {
  it("creates a fresh store per collector scope, reuses it when nested, and keeps fallback separate", () => {
    expect(currentEvalStore()).toBe(fallbackEvalStore);
    const first = runWithCollectorScopeSync(() => {
      const store = currentEvalStore();
      expect(store).not.toBe(fallbackEvalStore);
      const nested = runWithCollectorScopeSync(() => currentEvalStore());
      expect(nested).toBe(store);
      return store;
    });
    const second = runWithCollectorScopeSync(() => currentEvalStore());
    expect(second).not.toBe(first);
    expect(second).not.toBe(fallbackEvalStore);
    expect(currentEvalStore()).toBe(fallbackEvalStore);
  });

  it("detaches a scope store at scope close even when lazy snapshots stay pending", () => {
    const o = objOf({ x: { value: numLit(1) } });
    runWithCollectorScopeSync(() => {
      $snap(o);
      expect(pendingSnapshotDebugForTest().groups).toBe(1);
      expect(isHeapArmActive()).toBe(true);
    });
    // Scope-local pending snapshot is not published to the fallback store and
    // the closed store no longer keeps the global write barrier installed.
    expect(pendingSnapshotDebugForTest().groups).toBe(0);
    expect(isHeapArmActive()).toBe(false);
  });

  it("isolates lazy snapshots across interleaved async scopes", async () => {
    const aReady = deferred();
    const bReady = deferred();
    const aWrote = deferred();

    const runA = runWithCollectorScope(async () => {
      const innerA = objOf({ x: { value: numLit(1) } });
      const oa = objOf({ inner: { value: innerA } });
      const sa = $snap(oa);
      expect(pendingSnapshotDebugForTest().groups).toBe(1);
      aReady.resolve();
      await bReady.promise;
      // B has its own pending snapshot; writing A's reachable child must
      // materialize only A's store.
      noteHeapWrite(innerA);
      setSlotVal(innerA, "x", numLit(2));
      const snapInner = slotVal(sa, "inner");
      expect(snapInner).not.toBe(innerA);
      expect(litValue(slotVal(snapInner, "x"))).toEqual({ ok: true, value: 1 });
      expect(litValue(slotVal(innerA, "x"))).toEqual({ ok: true, value: 2 });
      expect(pendingSnapshotDebugForTest().groups).toBe(0);
      aWrote.resolve();
      return pendingSnapshotDebugForTest();
    });

    const runB = runWithCollectorScope(async () => {
      await aReady.promise;
      const innerB = objOf({ x: { value: numLit(10) } });
      const ob = objOf({ inner: { value: innerB } });
      const sb = $snap(ob);
      // A's pending group is invisible in B.
      expect(pendingSnapshotDebugForTest().groups).toBe(1);
      bReady.resolve();
      await aWrote.promise;
      // A's write neither materialized nor isolated B's snapshot; the lazy
      // child ref is still shared until B writes its own target.
      expect(pendingSnapshotDebugForTest().groups).toBe(1);
      expect(slotVal(sb, "inner")).toBe(innerB);
      noteHeapWrite(innerB);
      setSlotVal(innerB, "x", numLit(11));
      expect(litValue(slotVal(slotVal(sb, "inner"), "x"))).toEqual({ ok: true, value: 10 });
      expect(pendingSnapshotDebugForTest().groups).toBe(0);
      return pendingSnapshotDebugForTest();
    });

    const [a, b] = await Promise.all([runA, runB]);
    expect(a.groups).toBe(0);
    expect(b.groups).toBe(0);
    // Outside both scopes the fallback store was never touched.
    expect(pendingSnapshotDebugForTest().groups).toBe(0);
    expect(isHeapArmActive()).toBe(false);
  });

  it("keeps the write barrier working for another active store when one scope ends", async () => {
    const aReady = deferred();
    const bReady = deferred();
    const aDone = deferred();

    const runA = runWithCollectorScope(async () => {
      beginHeapFork();
      pushHeapArm();
      aReady.resolve();
      await bReady.promise;
      popHeapArm();
      endHeapFork();
      // B still holds an arm: the barrier must remain installed for B.
      expect(isHeapArmActive()).toBe(true);
      aDone.resolve();
    });

    const runB = runWithCollectorScope(async () => {
      const ob = objOf({ x: { value: numLit(0) } });
      await aReady.promise;
      beginHeapFork();
      pushHeapArm();
      bReady.resolve();
      await aDone.promise;
      noteHeapWrite(ob);
      expect(heapArmHasSharedWrites()).toBe(true);
      setSlotVal(ob, "x", numLit(1));
      popHeapArm();
      expect(litValue(slotVal(ob, "x"))).toEqual({ ok: true, value: 0 });
      pushHeapArm();
      popHeapArm();
      endHeapFork();
      const merged = slotVal(ob, "x");
      expect(litValue(merged).ok).toBe(false);
      return merged;
    });

    const [, merged] = await Promise.all([runA, runB]);
    expect(litValue(merged).ok).toBe(false);
    expect(isHeapArmActive()).toBe(false);
  });

  it("isolates interleaved collection fork arms across async scopes", async () => {
    const mA = makeMapAbs();
    const mB = makeMapAbs();
    const aReady = deferred();
    const bReady = deferred();
    const aDone = deferred();

    const runA = runWithCollectorScope(async () => {
      beginCollectionFork();
      pushCollectionArm();
      mapSetEntry(mA, strLit("a"), numLit(2));
      aReady.resolve();
      await bReady.promise;
      // B's fork/arm activity must not have touched A's stacks.
      expect(inForkArmScope()).toBe(true);
      endCollectionFork([popCollectionArm()]);
      expect(inForkArmScope()).toBe(false);
      aDone.resolve();
    });

    const runB = runWithCollectorScope(async () => {
      await aReady.promise;
      // A's overlay and write-tracking are invisible in B.
      expect(inForkArmScope()).toBe(false);
      expect(formatAbs(mapGetEntry(mA, strLit("a"))) ?? "").not.toContain("2");
      beginCollectionFork();
      pushCollectionArm();
      mapSetEntry(mB, strLit("b"), numLit(3));
      bReady.resolve();
      await aDone.promise;
      // A's fork end must not pop B's open arm or merge B's writes early.
      expect(inForkArmScope()).toBe(true);
      expect(formatAbs(mapGetEntry(mB, strLit("b"))) ?? "").toContain("3");
      endCollectionFork([popCollectionArm()]);
      expect(inForkArmScope()).toBe(false);
    });

    await Promise.all([runA, runB]);
    expect(formatAbs(mapGetEntry(mA, strLit("a"))) ?? "").toContain("2");
    expect(formatAbs(mapGetEntry(mB, strLit("b"))) ?? "").toContain("3");
    expect(inForkArmScope()).toBe(false);
  });

  it("isolates interleaved iterator fork and arm stacks across async scopes", async () => {
    const aReady = deferred();
    const bReady = deferred();
    const aDone = deferred();

    const runA = runWithCollectorScope(async () => {
      beginIterFork();
      pushIterArm();
      const tokensA = activeIterForkTokens();
      expect(tokensA.length).toBe(1);
      aReady.resolve();
      await bReady.promise;
      // B's frame/arm must not appear in A's store stacks.
      expect(iterForkArmActive()).toBe(true);
      expect(activeIterForkTokens().length).toBe(1);
      expect(activeIterForkTokens()[0]).toBe(tokensA[0]);
      popIterArm();
      endIterFork();
      expect(iterForkArmActive()).toBe(false);
      expect(activeIterForkTokens().length).toBe(0);
      aDone.resolve();
    });

    const runB = runWithCollectorScope(async () => {
      await aReady.promise;
      // A's active fork/arm is invisible in B.
      expect(iterForkArmActive()).toBe(false);
      expect(activeIterForkTokens().length).toBe(0);
      beginIterFork();
      pushIterArm();
      const tokensB = activeIterForkTokens();
      expect(tokensB.length).toBe(1);
      bReady.resolve();
      await aDone.promise;
      // A's pop/end must not have popped B's frame or arm.
      expect(iterForkArmActive()).toBe(true);
      expect(activeIterForkTokens().length).toBe(1);
      expect(activeIterForkTokens()[0]).toBe(tokensB[0]);
      popIterArm();
      endIterFork();
      expect(iterForkArmActive()).toBe(false);
      expect(activeIterForkTokens().length).toBe(0);
    });

    await Promise.all([runA, runB]);
    expect(currentEvalStore()).toBe(fallbackEvalStore);
    expect(iterForkArmActive()).toBe(false);
    expect(activeIterForkTokens().length).toBe(0);
  });

  it("isolates interleaved generator stacks and abstract-arm loop signal across async scopes", async () => {
    const aReady = deferred();
    const bReady = deferred();
    const aDone = deferred();
    const aDelegation = ["a-delegation"];
    const aSuspend = "a-suspend";
    const aEffect = "a-effect";

    const runA = runWithCollectorScope(async () => {
      const storeA = currentEvalStore();
      storeA.genDelegationStack.push(aDelegation);
      storeA.genSuspendStack.push(aSuspend);
      storeA.genEffectStack.push(aEffect);
      storeA.loopSignalFromAbstractArm = true;
      aReady.resolve();
      await bReady.promise;
      // B's generator collection and abstract-arm execution must touch only
      // B's store: A's in-progress stacks and flag stay intact.
      expect(storeA.genDelegationStack).toEqual([aDelegation]);
      expect(storeA.genSuspendStack).toEqual([aSuspend]);
      expect(storeA.genEffectStack).toEqual([aEffect]);
      expect(storeA.loopSignalFromAbstractArm).toBe(true);
      storeA.genDelegationStack.length = 0;
      storeA.genSuspendStack.length = 0;
      storeA.genEffectStack.length = 0;
      storeA.loopSignalFromAbstractArm = false;
      aDone.resolve();
    });

    const runB = runWithCollectorScope(async () => {
      await aReady.promise;
      const storeB = currentEvalStore();
      expect(storeB).not.toBe(fallbackEvalStore);
      // A's generator state is invisible here.
      expect(storeB.genDelegationStack).toEqual([]);
      expect(storeB.genSuspendStack).toEqual([]);
      expect(storeB.genEffectStack).toEqual([]);
      expect(storeB.loopSignalFromAbstractArm).toBe(false);

      let sawDelegation = -1;
      let sawSuspend = -1;
      let sawEffect = -1;
      const g = $gen(() => {
        sawDelegation = storeB.genDelegationStack.length;
        sawSuspend = storeB.genSuspendStack.length;
        sawEffect = storeB.genEffectStack.length;
        $yield(numLit(1), 0);
        return numLit(2);
      });
      fireGenTrigger(g);
      // Collection pushed its frames onto B's current store and popped them.
      expect(sawDelegation).toBe(1);
      expect(sawSuspend).toBe(1);
      expect(sawEffect).toBe(1);
      expect(storeB.genDelegationStack).toEqual([]);
      expect(storeB.genSuspendStack).toEqual([]);
      expect(storeB.genEffectStack).toEqual([]);

      let flagInArm = false;
      const signal = withAbstractForkArm(() => {
        flagInArm = storeB.loopSignalFromAbstractArm;
        return new NudoLoopSignal("break");
      });
      expect(flagInArm).toBe(true);
      expect(signal.abstract).toBe(true);
      expect(storeB.loopSignalFromAbstractArm).toBe(false);
      expect(new NudoLoopSignal("continue").abstract).toBe(false);

      bReady.resolve();
      await aDone.promise;
      expect(storeB.genSuspendStack).toEqual([]);
      expect(storeB.loopSignalFromAbstractArm).toBe(false);
    });

    await Promise.all([runA, runB]);
    expect(fallbackEvalStore.genDelegationStack).toEqual([]);
    expect(fallbackEvalStore.genSuspendStack).toEqual([]);
    expect(fallbackEvalStore.genEffectStack).toEqual([]);
    expect(fallbackEvalStore.loopSignalFromAbstractArm).toBe(false);
  });

  it("runs injected module isolation inside the export call's fresh store scope", () => {
    const meta = objOf({ note: { value: strLit("init") } });
    const box = objOf({ meta: { value: meta } });
    const ex = runTranspiled(
      `import { box } from "./a.js";\nexport function f(c) { if (c) box.meta.note = "A"; return box.meta.note; }`,
      { mode: "analyze", modules: { "./a.js": { named: { box }, evaluated: true } } },
    );
    const r = callTranspiledExportFull(ex, "f", [anyAbs]);
    const text = formatAbs(r.result) ?? "";
    expect(text).toContain('"A"');
    expect(text).toContain('"init"');
    // Injected baseline is restored after the call.
    expect(litValue(slotVal(slotVal(box, "meta"), "note"))).toEqual({ ok: true, value: "init" });
    // The call opened and closed its own scope store; fallback isolation state
    // was never touched.
    expect(fallbackEvalStore.injectedIsolationDepth).toBe(0);
    expect(fallbackEvalStore.injectedSnapshots).toBeNull();
    expect(currentEvalStore()).toBe(fallbackEvalStore);
  });
});

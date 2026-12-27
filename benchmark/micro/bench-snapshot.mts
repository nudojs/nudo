/**
 * Focused snapshot / COW micro-benchmark (2026-12-26).
 *
 * Measures:
 *  - eager `$copy` vs lazy `$snap` creation and first reachable write by graph
 *    size (mutable-node count);
 *  - bulk lazy snapshot creation + first/subsequent unrelated write scans
 *    (amortized prune + bounded write-checkpoint population);
 *  - export result isolation: full `$copy` vs path-copy of only injected nodes
 *    and ancestors on a result with a large local subtree.
 *
 * Run: npx tsx benchmark/micro/bench-snapshot.mts
 */
import { performance } from "node:perf_hooks";
import { abs, numLit, type Abs } from "../../packages/core/src/algebra/abs.ts";
import { objOf, setSlot, type ObjShape } from "../../packages/core/src/algebra/objects.ts";
import { $copy } from "../../packages/core/src/algebra/exec/runtime/containers/obj.ts";
import {
  $snap,
  isolateResultFromInjected,
  noteHeapWrite,
  resetHeapTransactionForTest,
} from "../../packages/core/src/algebra/exec/runtime/heap-transaction.ts";
import { markInjectedModuleValue } from "../../packages/core/src/algebra/diagnostics/module-init.ts";

function med(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** Root object with one flat mutable child per node (mutable nodes = 1 + n). */
function flatGraph(n: number, offset = 0): { root: Abs; target: Abs } {
  const slots: Record<string, { value: Abs }> = {};
  let target: Abs | undefined;
  for (let i = 0; i < n; i++) {
    const child = objOf({ v: { value: numLit(i + offset) } });
    slots[`g${i}`] = { value: child };
    if (i === n - 1) target = child;
  }
  return { root: objOf(slots), target: target! };
}

function timeOp(reps: number, iters: number, op: () => void, resetEach: boolean): number {
  const runs: number[] = [];
  for (let r = 0; r < reps; r++) {
    let total = 0;
    for (let i = 0; i < iters; i++) {
      if (resetEach) resetHeapTransactionForTest();
      const t = performance.now();
      op();
      total += performance.now() - t;
    }
    runs.push(total / iters);
  }
  return med(runs);
}

function measureSize(n: number): {
  copyCreateNs: number;
  snapCreateNs: number;
  copyWriteNs: number;
  snapWriteNs: number;
} {
  const g = flatGraph(n);
  // Warm both paths (JIT + codec registration).
  for (let i = 0; i < 20; i++) {
    resetHeapTransactionForTest();
    $copy(g.root, new WeakMap());
    $snap(g.root);
    noteHeapWrite(g.target);
  }
  const copyCreateNs = timeOp(5, 150, () => {
    $copy(g.root, new WeakMap());
  }, true) * 1e6;
  const snapCreateNs = timeOp(5, 150, () => {
    $snap(g.root);
  }, true) * 1e6;
  const copyWriteNs = timeOp(5, 150, () => {
    const copy = $copy(g.root, new WeakMap());
    setSlot((copy.shape as ObjShape).slots["g0"]!, "v", { value: numLit(0) });
  }, true) * 1e6;
  const snapWriteNs = timeOp(5, 150, () => {
    $snap(g.root);
    noteHeapWrite(g.target);
    setSlot((g.target.shape as ObjShape).slots, "v", { value: numLit(9) });
  }, true) * 1e6;
  return {
    copyCreateNs: +copyCreateNs.toFixed(0),
    snapCreateNs: +snapCreateNs.toFixed(0),
    copyWriteNs: +copyWriteNs.toFixed(0),
    snapWriteNs: +snapWriteNs.toFixed(0),
  };
}

function measureBulkSnapshots(n: number): {
  totalMs: number;
  perSnapNs: number;
  firstWriteMs: number;
  subsequentWriteNs: number;
} {
  const g = flatGraph(40);
  // Warm.
  for (let i = 0; i < 5; i++) {
    resetHeapTransactionForTest();
    $snap(g.root);
  }
  const runs: number[] = [];
  let firstWriteMs = 0;
  let subsequentWriteNs = 0;
  for (let r = 0; r < 5; r++) {
    resetHeapTransactionForTest();
    const keep: Abs[] = [];
    const t = performance.now();
    for (let i = 0; i < n; i++) keep.push($snap(g.root));
    const totalMs = performance.now() - t;
    runs.push(totalMs);
    const other = objOf({ y: { value: numLit(0) } });
    const tw = performance.now();
    noteHeapWrite(other);
    setSlot((other.shape as ObjShape).slots, "y", { value: numLit(1) });
    firstWriteMs += performance.now() - tw;
    const tc = performance.now();
    for (let i = 0; i < 20; i++) {
      noteHeapWrite(other);
      setSlot((other.shape as ObjShape).slots, "y", { value: numLit(i + 2) });
    }
    subsequentWriteNs += ((performance.now() - tc) * 1e6) / 20;
    // Keep snapshots alive past the measured writes.
    if (keep.length < 0) console.log(keep.length);
  }
  const totalMs = med(runs);
  return {
    totalMs: +totalMs.toFixed(2),
    perSnapNs: +((totalMs * 1e6) / n).toFixed(0),
    firstWriteMs: +(firstWriteMs / 5).toFixed(2),
    subsequentWriteNs: +(subsequentWriteNs / 5).toFixed(0),
  };
}

function localSubtree(depth: number): Abs {
  if (depth <= 0) return objOf({ leaf: { value: numLit(1) } });
  const slots: Record<string, { value: Abs }> = {};
  for (let i = 0; i < 3; i++) slots[`n${i}`] = { value: localSubtree(depth - 1) };
  return objOf(slots);
}

function measureInjectedResult(depth: number): {
  readOnlyEmptyTargetsNs: number;
  fullCopyNs: number;
  pathCopyNs: number;
} {
  const injected = objOf({ note: { value: numLit(1) } });
  markInjectedModuleValue(injected);
  const root = objOf({
    injected: { value: injected },
    local: { value: localSubtree(depth) },
  });
  // Warm + sanity.
  for (let i = 0; i < 20; i++) {
    $copy(root, new WeakMap());
    isolateResultFromInjected(root);
  }
  const emptyTargets = new Map<Abs, unknown>();
  const fullCopyNs = timeOp(5, 150, () => {
    $copy(root, new WeakMap());
  }, false) * 1e6;
  const pathCopyNs = timeOp(5, 150, () => {
    isolateResultFromInjected(root);
  }, false) * 1e6;
  const readOnlyEmptyTargetsNs = timeOp(5, 150, () => {
    isolateResultFromInjected(root, emptyTargets);
  }, false) * 1e6;
  return {
    readOnlyEmptyTargetsNs: +readOnlyEmptyTargetsNs.toFixed(0),
    fullCopyNs: +fullCopyNs.toFixed(0),
    pathCopyNs: +pathCopyNs.toFixed(0),
  };
}

const sizes = [8, 16, 32, 64].map((n) => ({ mutableNodes: n + 1, ...measureSize(n) }));
const bulk = {
  snapshots500: measureBulkSnapshots(500),
  snapshots2000: measureBulkSnapshots(2000),
};
const injectedResult = {
  localNodes121: measureInjectedResult(4),
  localNodes1093: measureInjectedResult(6),
};

console.log(JSON.stringify({ sizes, bulk, injectedResult }, null, 2));

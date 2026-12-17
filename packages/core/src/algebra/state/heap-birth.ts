/**
 * Heap transaction birth tracking (Phase 0/1 leaf).
 *
 * Monotonic allocation sequence + active tracking depth. Outside an active
 * fork the marker is a single-depth check no-op; while active, newly allocated
 * mutable Abs nodes are tagged with the allocation sequence so an arm frame
 * can tell arm-private values (born after frame start) from baseline values
 * that need rollback/merge.
 */
let allocationSeq = 0;
let trackingDepth = 0;
let birthSeqs = new WeakMap<object, number>();
/** 跨 fork 身份稳定、不属于某一 arm 的共享节点（宿主函数稳定门面等）：
 *  birth 永不视为 arm-private，写屏障始终纳入基线/回滚/合并。 */
let sharedObjs = new WeakSet<object>();

export function markHeapShared(obj: object): void {
  sharedObjs.add(obj);
}

export function noteHeapBorn(obj: object): void {
  if (trackingDepth === 0) return;
  if (sharedObjs.has(obj)) return;
  if (birthSeqs.has(obj)) return;
  // Leaf shapes are immutable and cannot be mutated in an arm; skipping them
  // avoids WeakMap marking masses of primitive literals during fork arms.
  const shape = (obj as { shape?: { k?: string } }).shape;
  if (
    shape !== undefined &&
    (shape.k === "prim" || shape.k === "never" || shape.k === "any" || shape.k === "unknown")
  ) {
    return;
  }
  birthSeqs.set(obj, ++allocationSeq);
}

export function currentHeapAllocationSeq(): number {
  return allocationSeq;
}

export function heapAllocationSeqOf(obj: object): number | undefined {
  if (sharedObjs.has(obj)) return undefined;
  return birthSeqs.get(obj);
}

export function beginHeapAllocationTracking(): void {
  trackingDepth++;
}

export function endHeapAllocationTracking(): void {
  if (trackingDepth > 0) trackingDepth--;
}

/** Test-only reset. */
export function resetHeapBirthForTest(): void {
  allocationSeq = 0;
  trackingDepth = 0;
  birthSeqs = new WeakMap();
  sharedObjs = new WeakSet();
}

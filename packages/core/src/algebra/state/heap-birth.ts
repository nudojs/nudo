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
/**
 * 出生序号挂在 Abs 对象的**不可枚举 symbol** 上（不是 WeakMap）：
 * - 冷分析 `$fork` 求值期每次 Abs 构造都 noteHeapBorn，semver 20 文件实测
 *   WeakMap.set 占 10.5% CPU（无该 symbol 时读也是 WeakMap.get）；
 * - 不可枚举 ⇒ `{ ...abs }` 派生 / Object.assign / for-in 都不带走（与
 *   WeakMap 语义一致：副本是未登记的 fresh 节点，由构造点显式 noteHeapBorn）；
 * - 重设（仅测试 reset）用 epoch 前缀隔离旧序号，无需遍历清对象。
 */
const HEAP_BIRTH = Symbol("nudo.heapBirth");
let birthEpochBase = 0;
const BIRTH_EPOCH_SPAN = 0x100000000;
const BIRTH_DESC: PropertyDescriptor = {
  value: 0,
  writable: true,
  enumerable: false,
  configurable: true,
};
/** 跨 fork 身份稳定、不属于某一 arm 的共享节点（宿主函数稳定门面等）：
 *  birth 永不视为 arm-private，写屏障始终纳入基线/回滚/合并。 */
let sharedObjs = new WeakSet<object>();

export function markHeapShared(obj: object): void {
  sharedObjs.add(obj);
}

export function noteHeapBorn(obj: object): void {
  if (trackingDepth === 0) return;
  if (sharedObjs.has(obj)) return;
  if ((obj as Record<symbol, unknown>)[HEAP_BIRTH] !== undefined) return;
  // Leaf shapes are immutable and cannot be mutated in an arm; skipping them
  // avoids marking masses of primitive literals during fork arms.
  const shape = (obj as { shape?: { k?: string } }).shape;
  if (
    shape !== undefined &&
    (shape.k === "prim" || shape.k === "never" || shape.k === "any" || shape.k === "unknown")
  ) {
    return;
  }
  BIRTH_DESC.value = birthEpochBase + ++allocationSeq;
  Object.defineProperty(obj, HEAP_BIRTH, BIRTH_DESC);
}

export function currentHeapAllocationSeq(): number {
  return allocationSeq;
}

export function heapAllocationSeqOf(obj: object): number | undefined {
  if (sharedObjs.has(obj)) return undefined;
  const code = (obj as Record<symbol, unknown>)[HEAP_BIRTH];
  if (typeof code !== "number") return undefined;
  const rel = code - birthEpochBase;
  return rel >= 0 && rel < BIRTH_EPOCH_SPAN ? rel : undefined;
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
  birthEpochBase += BIRTH_EPOCH_SPAN;
  sharedObjs = new WeakSet();
}

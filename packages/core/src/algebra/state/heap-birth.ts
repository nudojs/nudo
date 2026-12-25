/**
 * Heap transaction birth tracking (Phase 0/1 leaf).
 *
 * Monotonic allocation sequence + active tracking depth. Outside an active
 * fork the marker is a single-depth check no-op; while active, newly allocated
 * mutable Abs nodes are tagged with the allocation sequence so an arm frame
 * can tell arm-private values (born after frame start) from baseline values
 * that need rollback/merge.
 */
import {
  activeEvalRuntimeBudgetCount,
  notifyEvalRuntimeAllocationBoundary,
} from "./eval-runtime-budget.ts";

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
const HEAP_SHARED = Symbol("nudo.heapShared");
let birthEpochBase = 0;
const BIRTH_EPOCH_SPAN = 0x100000000;
const BIRTH_DESC: PropertyDescriptor = {
  value: 0,
  writable: true,
  enumerable: false,
  configurable: true,
};
const SHARED_DESC: PropertyDescriptor = {
  value: true,
  writable: false,
  enumerable: false,
  configurable: false,
};
/** markHeapShared 失败（不可扩展对象）时的兜底表；常态为空 ⇒ 热路径不查。 */
let sharedFallback = new WeakSet<object>();
let hasSharedFallback = false;

export function markHeapShared(obj: object): void {
  if ((obj as Record<symbol, unknown>)[HEAP_SHARED] === true) return;
  if (hasSharedFallback && sharedFallback.has(obj)) return;
  try {
    Object.defineProperty(obj, HEAP_SHARED, SHARED_DESC);
  } catch {
    sharedFallback.add(obj);
    hasSharedFallback = true;
  }
}

function isHeapShared(obj: object): boolean {
  if ((obj as Record<symbol, unknown>)[HEAP_SHARED] === true) return true;
  return hasSharedFallback && sharedFallback.has(obj);
}

export function noteHeapBorn(obj: object): void {
  if (activeEvalRuntimeBudgetCount !== 0) notifyEvalRuntimeAllocationBoundary();
  if (trackingDepth === 0) return;
  // Leaf shapes are immutable and cannot be mutated in an arm; most Abs nodes
  // constructed in fork arms are primitives/never/unknown (semver profile:
  // noteHeapBorn 4.6% before this fast reject). Check before symbol/WeakSet.
  const shape = (obj as { shape?: { k?: string } }).shape;
  if (
    shape !== undefined &&
    (shape.k === "prim" || shape.k === "never" || shape.k === "any" || shape.k === "unknown")
  ) {
    return;
  }
  if (isHeapShared(obj)) return;
  if ((obj as Record<symbol, unknown>)[HEAP_BIRTH] !== undefined) return;
  BIRTH_DESC.value = birthEpochBase + ++allocationSeq;
  Object.defineProperty(obj, HEAP_BIRTH, BIRTH_DESC);
}

export function currentHeapAllocationSeq(): number {
  return allocationSeq;
}

export function heapAllocationSeqOf(obj: object): number | undefined {
  if (isHeapShared(obj)) return undefined;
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
  // Bootstrapped shared objects (host fn facades / prototypes) are re-marked
  // lazily by their owners; only fallback entries need clearing. Symbol-marked
  // shared objects carry the flag on the object already.
  sharedFallback = new WeakSet();
  hasSharedFallback = false;
}

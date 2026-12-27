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
  notifyEvalRuntimeHeapBoundary,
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

type EstimableShape = {
  k?: string;
  slots?: Record<string, unknown>;
  index?: unknown;
  elements?: unknown[];
  holes?: unknown[];
  params?: unknown[];
  paramTypes?: unknown[];
  returnType?: unknown;
  members?: unknown[];
  inner?: unknown;
  rejected?: unknown;
};

function estimateSlots(slots: Record<string, unknown> | undefined): number {
  if (slots === undefined) return 0;
  let count = 0;
  for (const key in slots) {
    if (Object.prototype.hasOwnProperty.call(slots, key)) count++;
  }
  return count * 48;
}

function estimateShapeContainerBytes(shape: unknown): number {
  if (shape === null || typeof shape !== "object") return 0;
  const s = shape as EstimableShape;
  switch (s.k) {
    case "obj":
      return 64 + estimateSlots(s.slots) + (s.index !== undefined ? 32 : 0);
    case "arr":
      return 48;
    case "tuple":
      return (
        32 +
        (Array.isArray(s.elements) ? s.elements.length * 16 : 0) +
        (Array.isArray(s.holes) ? s.holes.length * 8 : 0)
      );
    case "fn":
      return (
        64 +
        estimateSlots(s.slots) +
        (Array.isArray(s.params) ? s.params.length * 8 : 0) +
        (Array.isArray(s.paramTypes) ? s.paramTypes.length * 16 : 0) +
        (s.returnType !== undefined ? 16 : 0)
      );
    case "brand":
      return 16;
    case "eff":
      return 32 + (s.rejected !== undefined ? 16 : 0);
    case "sum":
      return 32 + (Array.isArray(s.members) ? s.members.length * 16 : 0);
    default:
      return 0;
  }
}

function estimateHeapBytesOfAbs(obj: object): number {
  const shape = (obj as { shape?: unknown }).shape;
  const s = shape as EstimableShape | undefined;
  const k = s?.k;
  let bytes =
    k === "prim" || k === "never" || k === "any" || k === "unknown" ? 64 : 96;
  const a = obj as { term?: unknown; pred?: unknown; facets?: unknown };
  if (a.term !== undefined) bytes += 16;
  if (a.pred !== undefined) bytes += 8;
  if (a.facets !== undefined) bytes += 48;
  return bytes + estimateShapeContainerBytes(shape);
}

/** Charge estimated heap bytes for a container allocation/expansion boundary. */
export function noteHeapBytes(estimatedBytes: number): void {
  if (activeEvalRuntimeBudgetCount !== 0 && estimatedBytes > 0) {
    notifyEvalRuntimeHeapBoundary(estimatedBytes);
  }
}

/** Charge estimated bytes of a (new/replaced) shape's container structures. */
export function noteHeapShapeBytes(shape: unknown): void {
  if (activeEvalRuntimeBudgetCount === 0) return;
  const bytes = estimateShapeContainerBytes(shape);
  if (bytes > 0) notifyEvalRuntimeHeapBoundary(bytes);
}

/** Charge slot-table entries added after a shape was first charged/born. */
export function noteHeapFilledSlots(slots: Record<string, unknown> | undefined): void {
  if (activeEvalRuntimeBudgetCount === 0 || slots === undefined) return;
  const bytes = estimateSlots(slots);
  if (bytes > 0) notifyEvalRuntimeHeapBoundary(bytes);
}

export function noteHeapBorn(obj: object): void {
  if (activeEvalRuntimeBudgetCount !== 0) {
    notifyEvalRuntimeAllocationBoundary(estimateHeapBytesOfAbs(obj));
  }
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

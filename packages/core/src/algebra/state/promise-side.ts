/**
 * Pending live-promise waiter side table (leaf).
 *
 * The table is logically keyed by the promise Abs (the heap transaction's
 * snapshot/restore target), while the public helpers historically accepted the
 * promise `shape` object. Storage lives on the shape (WeakMap + an enumerable
 * symbol mirror) so `$copy`'s eff branch (`{ ...shape, inner }`) preserves the
 * pending state; writes replace the immutable state record, keeping copies
 * independent. `shapeOwners` maps shape -> owner Abs so the pre-write barrier
 * (`noteHeapWrite`) can be fired for pre-existing promises even when callers
 * pass a shape. The heap side codec captures/restores/merges via `target.shape`
 * and keeps O(1) absent fast paths.
 */
import type { Abs } from "../abs.ts";
import { noteHeapWrite } from "./heap-barrier.ts";
import { HEAP_SIDE_ABSENT, registerHeapSideCodec } from "./heap-side-tables.ts";

type PendingWaiterState = { readonly waiters: readonly (() => void)[] };

const pendingStateByShape = new WeakMap<object, PendingWaiterState>();
const shapeOwners = new WeakMap<object, Abs>();
/** Enumerable symbol so `$copy`'s eff shape spread carries pending state. */
const PENDING_STATE = Symbol("nudo.pendingPromiseState");

type ShapeOrAbs = {
  shape?: unknown;
  k?: unknown;
};

function splitShapeArg(arg: object): { shape: object; owner: Abs | undefined } {
  const maybe = arg as ShapeOrAbs;
  const sh = maybe?.shape;
  if (sh && typeof sh === "object" && "k" in (sh as object)) {
    return { shape: sh, owner: arg as Abs };
  }
  return { shape: arg, owner: shapeOwners.get(arg) };
}

function stateOfShape(shape: object): PendingWaiterState | undefined {
  const cached = pendingStateByShape.get(shape);
  if (cached !== undefined) return cached;
  const mirrored = (shape as Record<symbol, unknown>)[PENDING_STATE] as
    | PendingWaiterState
    | undefined;
  if (mirrored !== undefined) {
    pendingStateByShape.set(shape, mirrored);
    return mirrored;
  }
  return undefined;
}

function setStateOnShape(shape: object, state: PendingWaiterState): void {
  pendingStateByShape.set(shape, state);
  (shape as Record<symbol, unknown>)[PENDING_STATE] = state;
}

function clearStateOnShape(shape: object): void {
  pendingStateByShape.delete(shape);
  delete (shape as Record<symbol, unknown>)[PENDING_STATE];
}

function noteWriteForShape(shape: object, owner: Abs | undefined): void {
  const target = owner ?? shapeOwners.get(shape);
  if (target !== undefined) noteHeapWrite(target);
  if (owner !== undefined) shapeOwners.set(shape, owner);
}

/** Whether the promise shape is pending (live body not settled yet). */
export function isPendingPromiseState(arg: object): boolean {
  const { shape } = splitShapeArg(arg);
  return stateOfShape(shape) !== undefined;
}

/** Register a fresh pending live promise (new promise Abs, or legacy shape). */
export function registerPendingPromiseState(arg: object, owner?: Abs): void {
  const resolved = splitShapeArg(arg);
  const target = owner ?? resolved.owner;
  noteWriteForShape(resolved.shape, target);
  setStateOnShape(resolved.shape, { waiters: [] });
}

/**
 * Append a settle waiter. Returns false when the promise is already settled
 * (absent from the pending table) so callers can queue immediately.
 */
export function addPendingPromiseWaiter(arg: object, cb: () => void): boolean {
  const resolved = splitShapeArg(arg);
  const st = stateOfShape(resolved.shape);
  if (st === undefined) return false;
  noteWriteForShape(resolved.shape, resolved.owner);
  setStateOnShape(resolved.shape, { waiters: [...st.waiters, cb] });
  return true;
}

/** Remove the pending state and return its waiters in registration order. */
export function takePendingPromiseWaiters(arg: object): readonly (() => void)[] | undefined {
  const resolved = splitShapeArg(arg);
  const st = stateOfShape(resolved.shape);
  if (st === undefined) return undefined;
  noteWriteForShape(resolved.shape, resolved.owner);
  clearStateOnShape(resolved.shape);
  return st.waiters;
}

type PendingSideState = { waiters: (() => void)[] };

function asWaiters(raw: unknown): (() => void)[] | undefined {
  if (raw === HEAP_SIDE_ABSENT || raw === undefined || raw === null) return undefined;
  return (raw as PendingSideState).waiters;
}

function sameWaiters(a: (() => void)[], b: (() => void)[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

registerHeapSideCodec({
  name: "promise-pending-waiters",
  capture(target) {
    const st = stateOfShape(target.shape);
    if (st === undefined) return HEAP_SIDE_ABSENT;
    return { waiters: st.waiters.slice() } satisfies PendingSideState;
  },
  restore(target, raw) {
    const shape = target.shape;
    if (raw === HEAP_SIDE_ABSENT || raw === undefined) {
      clearStateOnShape(shape);
      return;
    }
    const waiters = asWaiters(raw);
    if (waiters === undefined) {
      clearStateOnShape(shape);
      return;
    }
    setStateOnShape(shape, { waiters: waiters.slice() });
    shapeOwners.set(shape, target);
  },
  equal(a, b) {
    const wa = asWaiters(a);
    const wb = asWaiters(b);
    if (wa === undefined || wb === undefined) return wa === wb;
    return sameWaiters(wa, wb);
  },
  merge(states) {
    const present: (() => void)[][] = [];
    let allPresent = true;
    for (const raw of states) {
      const waiters = asWaiters(raw);
      if (waiters === undefined) {
        allPresent = false;
        continue;
      }
      present.push(waiters);
    }
    if (present.length === 0) return HEAP_SIDE_ABSENT;
    if (allPresent && present.every((list) => sameWaiters(list, present[0]!))) {
      return { waiters: present[0]!.slice() } satisfies PendingSideState;
    }
    // Divergent arms: union preserving first-seen order and max multiplicity
    // per callback identity (never drop waiters; never claim settled if any
    // arm is still pending).
    const counts = new Map<() => void, number>();
    for (const list of present) {
      const local = new Map<() => void, number>();
      for (const cb of list) local.set(cb, (local.get(cb) ?? 0) + 1);
      for (const [cb, n] of local) counts.set(cb, Math.max(counts.get(cb) ?? 0, n));
    }
    const merged: (() => void)[] = [];
    for (const [cb, n] of counts) {
      for (let i = 0; i < n; i++) merged.push(cb);
    }
    return { waiters: merged } satisfies PendingSideState;
  },
});

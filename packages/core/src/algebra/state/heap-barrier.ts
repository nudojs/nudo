/**
 * Heap write barrier facade.
 *
 * runtime/state/builtins/objects import `noteHeapWrite` from here, while
 * `exec/runtime/heap-transaction.ts` installs its active handler only while a
 * fork arm or a lazy snapshot is active. Outside an active fork arm / snapshot
 * and without an active runtime budget this is a branch on a zero counter plus
 * a null check (zero allocation, no state).
 */
import {
  activeEvalRuntimeBudgetCount,
  notifyEvalRuntimeWriteBoundary,
} from "./eval-runtime-budget.ts";

export type HeapWriteTarget = { shape: unknown };
export type HeapWriteHandler = (target: HeapWriteTarget) => void;

let handler: HeapWriteHandler | null = null;
let observers: HeapWriteHandler[] | null = null;

export function setHeapWriteHandler(next: HeapWriteHandler | null): void {
  handler = next;
}

/** Register a pre-write observer (runs before the active handler). Returns a
 * disposer. Observers are for callers that keep their own snapshot cache (e.g.
 * argument copies); the heap transaction's own snapshot machinery uses the
 * installed handler instead. */
export function addHeapWriteObserver(fn: HeapWriteHandler): () => void {
  if (observers === null) observers = [fn];
  else observers.push(fn);
  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    const list = observers;
    if (list === null) return;
    const i = list.indexOf(fn);
    if (i >= 0) list.splice(i, 1);
    if (list.length === 0) observers = null;
  };
}

export function noteHeapWrite(target: HeapWriteTarget): void {
  // Runtime write budget/cancel boundary (default path: one live-binding check).
  if (activeEvalRuntimeBudgetCount !== 0) notifyEvalRuntimeWriteBoundary();
  const obs = observers;
  if (obs !== null) {
    // Copy-on-iterate: an observer may register/dispose while running.
    for (let i = 0; i < obs.length; i++) obs[i]!(target);
  }
  const h = handler;
  if (h !== null) h(target);
}

/** True while inside a fork/switch arm with an active heap transaction. */
export function isHeapArmActive(): boolean {
  return handler !== null;
}

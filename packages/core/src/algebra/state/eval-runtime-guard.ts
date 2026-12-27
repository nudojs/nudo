/**
 * Runtime budget / cooperative cancellation guard (current scope resolution +
 * boundary charging + scoped abort observation).
 *
 * Dependencies: `eval-store.ts` -> `eval-runtime-budget.ts` (leaf). Boundary
 * runtime modules import the functions here (or the live guard count) without
 * creating a cycle.
 */
import { currentEvalStore, fallbackEvalStore } from "./eval-store.ts";
import { createScopedSlot, registerCollectorScopeParticipant } from "../collector-scope.ts";
import {
  activeEvalRuntimeBudgetCount,
  attachEvalRuntimeBudgetState,
  chargeEvalRuntimeAllocation,
  chargeEvalRuntimeHeap,
  chargeEvalRuntimeStep,
  chargeEvalRuntimeWrite,
  checkEvalRuntimeBudgetAbort,
  combineEvalCancelSignals,
  createEvalRuntimeBudgetState,
  detachEvalRuntimeBudgetState,
  evalRuntimeBudgetAborted,
  evalRuntimeBudgetStatsOf,
  latchEvalRuntimeAbortState,
  setEvalRuntimeBoundaryHooks,
  tightenEvalRuntimeBudgetState,
  type EvalCancelSignalLike,
  type EvalRuntimeAbortError,
  type EvalRuntimeAbortRecord,
  type EvalRuntimeBudget,
  type EvalRuntimeBudgetState,
  type EvalRuntimeBudgetStats,
} from "./eval-runtime-budget.ts";

type BudgetStore = { runtimeBudget: EvalRuntimeBudgetState | null };

const NOOP = (): void => {};

let abortSuppressionDepth = 0;
let evaluationDepth = 0;

/** Mark user/generated evaluation execution (loops/calls/writes/allocations
 * charge budgets only inside this window; analyzer host bookkeeping does not). */
export function enterEvalRuntimeEvaluation(): void {
  evaluationDepth++;
}

export function exitEvalRuntimeEvaluation(): void {
  if (evaluationDepth > 0) evaluationDepth--;
}

export function runWithEvalRuntimeEvaluation<R>(body: () => R): R {
  evaluationDepth++;
  try {
    return body();
  } finally {
    if (evaluationDepth > 0) evaluationDepth--;
  }
}

/** Temporarily suspend runtime budget checks while a boundary builds its
 * conservative unknown result / cleans up after an abort. */
export function withEvalRuntimeAbortSuppressed<R>(fn: () => R): R {
  abortSuppressionDepth++;
  try {
    return fn();
  } finally {
    abortSuppressionDepth--;
  }
}

function mergeInstallConfig(
  budget: EvalRuntimeBudget | null | undefined,
  signal: EvalCancelSignalLike | null | undefined,
): EvalRuntimeBudget | null {
  if (budget === undefined || budget === null) {
    return signal === undefined || signal === null ? null : { signal };
  }
  if (signal === undefined || signal === null || budget.signal === signal) return budget;
  return {
    ...budget,
    signal: budget.signal ? combineEvalCancelSignals(budget.signal, signal) : signal,
  };
}

function installOnStore(
  store: BudgetStore,
  budget: EvalRuntimeBudget | null | undefined,
  signal: EvalCancelSignalLike | null | undefined,
): () => void {
  const cfg = mergeInstallConfig(budget, signal);
  if (cfg === null) return NOOP;
  const prev = store.runtimeBudget;
  if (prev === null) {
    const state = createEvalRuntimeBudgetState(cfg);
    if (state === null) return NOOP;
    attachEvalRuntimeBudgetState(state);
    store.runtimeBudget = state;
    return () => {
      if (store.runtimeBudget === state) store.runtimeBudget = null;
      detachEvalRuntimeBudgetState(state);
    };
  }
  // Existing budget in this scope: tighten limits/signals for the duration,
  // share counters and tripped/latched state so an inner call cannot relax an
  // outer cap. Restore only reverts limits/deadline/signal: a trip in this
  // nested child remains latched on the shared scope state, while a new
  // collector scope cloned from it never flows its own trips back up.
  return tightenEvalRuntimeBudgetState(prev, cfg);
}

/**
 * Install a runtime budget/signal on the current EvalStore for the duration of
 * the returned restore function. Used by runTranspiled/callTranspiledExportFull
 * options and service entry points. If a budget is already active in this
 * scope its limits are tightened (never relaxed) and restored afterwards.
 */
export function installEvalRuntimeBudget(
  budget?: EvalRuntimeBudget | null,
  signal?: EvalCancelSignalLike | null,
): () => void {
  if ((budget === undefined || budget === null) && (signal === undefined || signal === null)) {
    return NOOP;
  }
  return installOnStore(currentEvalStore(), budget, signal);
}

function withInstalledBudget<R>(
  budget: EvalRuntimeBudget | null | undefined,
  signal: EvalCancelSignalLike | undefined,
  body: () => R,
): R {
  const restore = installEvalRuntimeBudget(budget, signal);
  if (restore === NOOP) return body();
  let restored = false;
  const restoreOnce = (): void => {
    if (restored) return;
    restored = true;
    restore();
  };
  let out: R;
  try {
    out = body();
  } catch (e) {
    restoreOnce();
    throw e;
  }
  if (out instanceof Promise) {
    return Promise.resolve(out).then(
      (v) => {
        restoreOnce();
        return v;
      },
      (e) => {
        restoreOnce();
        throw e;
      },
    ) as R;
  }
  restoreOnce();
  return out;
}

/**
 * Run `body` with a runtime budget on the current EvalStore (or fallback store
 * outside a collector scope). New collector scopes created inside `body`
 * inherit the budget configuration with fresh counters.
 */
export function withEvalRuntimeBudget<R>(
  budget: EvalRuntimeBudget | null | undefined,
  body: () => R,
): R {
  if (budget === undefined || budget === null) return body();
  return withInstalledBudget(budget, undefined, body);
}

/** Run `body` with a cooperative cancel signal on the current EvalStore. */
export function withEvalCancelSignal<R>(
  signal: EvalCancelSignalLike | null | undefined,
  body: () => R,
): R {
  if (signal === undefined || signal === null) return body();
  return withInstalledBudget({ signal }, undefined, body);
}

/** Current scope's runtime budget stats, or null when no budget/signal is active. */
export function getEvalRuntimeBudgetStats(): EvalRuntimeBudgetStats | null {
  const state = currentEvalStore().runtimeBudget;
  return state === null ? null : evalRuntimeBudgetStatsOf(state);
}

/** Latch a handled abort on the current scope (called by module/export boundaries). */
export function latchEvalRuntimeAbort(): void {
  const state = currentEvalStore().runtimeBudget;
  if (state !== null) latchEvalRuntimeAbortState(state);
}

/** True when the current scope's budget is tripped or a signal/deadline fired. */
export function isEvalRuntimeAborted(): boolean {
  const state = currentEvalStore().runtimeBudget;
  return state !== null && evalRuntimeBudgetAborted(state);
}

function clearRuntimeBudgetOnStore(store: BudgetStore): void {
  const state = store.runtimeBudget;
  if (state === null) return;
  detachEvalRuntimeBudgetState(state);
  store.runtimeBudget = null;
}

/** Test helper: clear runtime budget/cancel state on the current and fallback stores. */
export function resetEvalRuntimeBudgetForTest(): void {
  clearRuntimeBudgetOnStore(currentEvalStore());
  clearRuntimeBudgetOnStore(fallbackEvalStore);
}

// --- scoped abort observation (service diagnostics) -------------------------

const abortCollectorSlot = createScopedSlot<
  ((record: EvalRuntimeAbortRecord) => void) | null
>(() => null);
registerCollectorScopeParticipant((body) => abortCollectorSlot.runScoped(body));

export function setEvalRuntimeAbortCollector(
  collector: ((record: EvalRuntimeAbortRecord) => void) | null,
): ((record: EvalRuntimeAbortRecord) => void) | null {
  const prev = abortCollectorSlot.get();
  abortCollectorSlot.set(collector);
  return prev;
}

const reportedAborts = new WeakSet<object>();

function reportAbort(error: EvalRuntimeAbortError): void {
  if (reportedAborts.has(error)) return;
  reportedAborts.add(error);
  const collector = abortCollectorSlot.get();
  if (!collector) return;
  const record: EvalRuntimeAbortRecord = {
    kind: error.kind,
    message: error.message,
    ...(error.limit !== undefined ? { limit: error.limit } : {}),
    ...(error.observed !== undefined ? { observed: error.observed } : {}),
    ...(error.reason !== undefined ? { reason: error.reason } : {}),
  };
  try {
    collector(record);
  } catch {
    /* collectors must never break evaluation */
  }
}

function withActiveBudgetState(
  action: (state: EvalRuntimeBudgetState) => void,
  allowOutsideEvaluation = false,
): void {
  if (abortSuppressionDepth > 0 || activeEvalRuntimeBudgetCount === 0) return;
  const store = currentEvalStore();
  const state = store.runtimeBudget;
  if (state === null) return;
  // Direct runtime-helper callers outside any collector scope run on the
  // fallback store and remain budgeted; inside a collector scope only actual
  // evaluation execution charges limits (host/analyzer Abs construction does not).
  // Step boundaries are only invoked by runtime call/loop entries, so they are
  // safe even when the caller enters a runtime helper directly inside a scope.
  if (
    !allowOutsideEvaluation &&
    evaluationDepth === 0 &&
    store !== fallbackEvalStore
  ) {
    return;
  }
  try {
    action(state);
  } catch (e) {
    if (e instanceof Error && e.name === "EvalRuntimeAbortError") {
      reportAbort(e as EvalRuntimeAbortError);
    }
    throw e;
  }
}

// --- hot boundary helpers ----------------------------------------------------

/** Charge one loop-iteration / call boundary against the active budget. */
export function runtimeStepBoundary(): void {
  withActiveBudgetState(chargeEvalRuntimeStep, true);
}

/** Charge one heap/collection write boundary against the active budget. */
export function runtimeWriteBoundary(): void {
  withActiveBudgetState(chargeEvalRuntimeWrite);
}

/** Charge one Abs allocation boundary (and estimated allocated bytes). */
export function runtimeAllocationBoundary(estimatedBytes = 0): void {
  withActiveBudgetState((state) => chargeEvalRuntimeAllocation(state, estimatedBytes));
}

/** Charge estimated heap bytes at container allocation/expansion boundaries. */
export function runtimeHeapBoundary(estimatedBytes: number): void {
  withActiveBudgetState((state) => chargeEvalRuntimeHeap(state, estimatedBytes));
}

/** Check cancellation / deadline / tripped state without incrementing a counter. */
export function runtimeAbortCheckpoint(): void {
  withActiveBudgetState(checkEvalRuntimeBudgetAbort);
}

setEvalRuntimeBoundaryHooks({
  write: runtimeWriteBoundary,
  allocation: runtimeAllocationBoundary,
  heap: runtimeHeapBoundary,
});

export {
  EvalRuntimeAbortError,
  isEvalRuntimeAbort,
  type EvalCancelSignalLike,
  type EvalRuntimeAbortDetails,
  type EvalRuntimeAbortKind,
  type EvalRuntimeAbortRecord,
  type EvalRuntimeBudget,
  type EvalRuntimeBudgetStats,
} from "./eval-runtime-budget.ts";

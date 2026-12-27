/**
 * Per-scope evaluation runtime budget / cooperative cancellation state.
 *
 * Leaf module (no runtime imports): the state machine, sentinel error and
 * env/config parsing live here; scope resolution + boundary checks live in
 * `eval-runtime-guard.ts` (which imports `eval-store.ts`). `eval-store.ts`
 * imports this module to attach/clone/detach budget state without a cycle.
 */

/** AbortSignal-like cancellation token (AbortSignal and simple tokens work). */
export type EvalCancelSignalLike = {
  readonly aborted?: boolean;
  /** Some lightweight cancel tokens use `cancelled` instead of `aborted`. */
  readonly cancelled?: boolean;
  readonly reason?: unknown;
};

/**
 * Runtime budget configuration for one evaluation scope.
 *
 * These limits are orthogonal to the existing call-depth/call-count budgets:
 * call budgets cap recursion/expansion; these cap total work and allow
 * cooperative cancellation. Omitted limits are unlimited.
 */
export type EvalRuntimeBudget = {
  /** Loop iterations + function/method call boundaries. */
  maxSteps?: number;
  /** Heap object/array/cell writes and collection (Map/Set) writes. */
  maxWrites?: number;
  /** Abs object allocations (abs()/obj() creation points). */
  maxAllocations?: number;
  /** Approximate cumulative heap bytes allocated/expanded by evaluated code. */
  maxHeapBytes?: number;
  /** Wall-clock budget in milliseconds measured from budget installation. */
  maxWallMs?: number;
  /** Cooperative cancellation token checked at every boundary. */
  signal?: EvalCancelSignalLike | null;
};

export type EvalRuntimeAbortKind =
  | "steps"
  | "writes"
  | "allocations"
  | "heap"
  | "wall"
  | "cancel";

export type EvalRuntimeAbortDetails = {
  limit?: number;
  observed?: number;
  reason?: string;
};

/** Dedicated internal sentinel thrown at runtime boundaries. Never a NudoThrow. */
export class EvalRuntimeAbortError extends Error {
  readonly kind: EvalRuntimeAbortKind;
  readonly limit?: number;
  readonly observed?: number;
  readonly reason?: string;

  constructor(kind: EvalRuntimeAbortKind, message: string, details: EvalRuntimeAbortDetails = {}) {
    super(message);
    this.name = "EvalRuntimeAbortError";
    this.kind = kind;
    if (details.limit !== undefined) this.limit = details.limit;
    if (details.observed !== undefined) this.observed = details.observed;
    if (details.reason !== undefined) this.reason = details.reason;
  }
}

export function isEvalRuntimeAbort(e: unknown): e is EvalRuntimeAbortError {
  return e instanceof EvalRuntimeAbortError;
}

/** Record surfaced through the scoped abort collector (service diagnostics). */
export type EvalRuntimeAbortRecord = {
  kind: EvalRuntimeAbortKind;
  message: string;
  limit?: number;
  observed?: number;
  reason?: string;
};

export type EvalRuntimeBudgetState = {
  maxSteps: number | null;
  maxWrites: number | null;
  maxAllocations: number | null;
  maxHeapBytes: number | null;
  maxWallMs: number | null;
  deadlineAt: number | null;
  signal: EvalCancelSignalLike | null;
  steps: number;
  writes: number;
  allocations: number;
  heapBytes: number;
  startedAt: number;
  tripped: EvalRuntimeAbortKind | null;
  error: EvalRuntimeAbortError | null;
  /** Abort was handled at a module/export boundary: charge boundaries stop
   * throwing so host/analyzer bookkeeping can finish; explicit entry
   * checkpoints still rethrow `error` for further evaluations. */
  latched: boolean;
  attached: boolean;
};

export type EvalRuntimeBudgetStats = {
  steps: number;
  writes: number;
  allocations: number;
  heapBytes: number;
  elapsedMs: number;
  maxSteps: number | null;
  maxWrites: number | null;
  maxAllocations: number | null;
  maxHeapBytes: number | null;
  maxWallMs: number | null;
  tripped: EvalRuntimeAbortKind | null;
  /** Details of the first trip for this scope (null until tripped). */
  trippedLimit: number | null;
  trippedObserved: number | null;
  trippedReason: string | null;
  /** Whether a boundary handled the abort and latched it for this scope. */
  latched: boolean;
  signalAborted: boolean;
};

/**
 * Number of stores with an attached runtime budget. Boundary helpers read this
 * live binding before resolving the current store: default runs (no budget and
 * no cancel signal anywhere) take a single zero comparison.
 */
export let activeEvalRuntimeBudgetCount = 0;

/**
 * Boundary hooks registered by `eval-runtime-guard.ts` at load. Low-level
 * allocation/write facades import only this leaf module, avoiding a cycle
 * through eval-store while keeping the default path a single zero check.
 */
let evalRuntimeWriteHook: (() => void) | null = null;
let evalRuntimeAllocationHook: ((estimatedBytes: number) => void) | null = null;
let evalRuntimeHeapHook: ((estimatedBytes: number) => void) | null = null;

export function setEvalRuntimeBoundaryHooks(hooks: {
  write: (() => void) | null;
  allocation: ((estimatedBytes: number) => void) | null;
  heap?: ((estimatedBytes: number) => void) | null;
}): void {
  evalRuntimeWriteHook = hooks.write;
  evalRuntimeAllocationHook = hooks.allocation;
  evalRuntimeHeapHook = hooks.heap ?? null;
}

export function notifyEvalRuntimeWriteBoundary(): void {
  if (activeEvalRuntimeBudgetCount !== 0) evalRuntimeWriteHook?.();
}

export function notifyEvalRuntimeAllocationBoundary(estimatedBytes = 0): void {
  if (activeEvalRuntimeBudgetCount !== 0) evalRuntimeAllocationHook?.(estimatedBytes);
}

export function notifyEvalRuntimeHeapBoundary(estimatedBytes: number): void {
  if (activeEvalRuntimeBudgetCount !== 0) evalRuntimeHeapHook?.(estimatedBytes);
}

export function attachEvalRuntimeBudgetState(state: EvalRuntimeBudgetState): void {
  if (state.attached) return;
  state.attached = true;
  activeEvalRuntimeBudgetCount++;
}

export function detachEvalRuntimeBudgetState(state: EvalRuntimeBudgetState): void {
  if (!state.attached) return;
  state.attached = false;
  if (activeEvalRuntimeBudgetCount > 0) activeEvalRuntimeBudgetCount--;
}

function validateLimit(value: number | undefined, name: string): number | null {
  if (value === undefined) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError(
      `EvalRuntimeBudget.${name} must be a finite non-negative number (got ${String(value)})`,
    );
  }
  return Math.floor(value);
}

export function isSignalAborted(signal: EvalCancelSignalLike | null | undefined): boolean {
  if (!signal) return false;
  return signal.aborted === true || signal.cancelled === true;
}

function signalReasonString(signal: EvalCancelSignalLike): string | undefined {
  const reason = signal.reason;
  if (reason === undefined) return undefined;
  if (reason instanceof Error) return reason.message || reason.name;
  if (typeof reason === "string") return reason;
  try {
    return String(reason);
  } catch {
    return undefined;
  }
}

export function combineEvalCancelSignals(
  a: EvalCancelSignalLike,
  b: EvalCancelSignalLike,
): EvalCancelSignalLike {
  if (a === b) return a;
  return {
    get aborted(): boolean {
      return a.aborted === true || a.cancelled === true || b.aborted === true || b.cancelled === true;
    },
    get cancelled(): boolean {
      return a.aborted === true || a.cancelled === true || b.aborted === true || b.cancelled === true;
    },
    get reason(): unknown {
      if (isSignalAborted(a)) return a.reason;
      if (isSignalAborted(b)) return b.reason;
      return undefined;
    },
  };
}

function readSignal(signal: EvalCancelSignalLike | null | undefined): EvalCancelSignalLike | null {
  if (signal === undefined || signal === null) return null;
  if (typeof signal !== "object") {
    throw new TypeError("EvalRuntimeBudget.signal must be an AbortSignal-like object");
  }
  return signal;
}

/** Create a fresh budget state (no counters) from config, or null if empty. */
export function createEvalRuntimeBudgetState(
  budget: EvalRuntimeBudget | null | undefined,
): EvalRuntimeBudgetState | null {
  if (budget === undefined || budget === null) return null;
  const maxSteps = validateLimit(budget.maxSteps, "maxSteps");
  const maxWrites = validateLimit(budget.maxWrites, "maxWrites");
  const maxAllocations = validateLimit(budget.maxAllocations, "maxAllocations");
  const maxHeapBytes = validateLimit(budget.maxHeapBytes, "maxHeapBytes");
  const maxWallMs = validateLimit(budget.maxWallMs, "maxWallMs");
  const signal = readSignal(budget.signal);
  if (
    maxSteps === null &&
    maxWrites === null &&
    maxAllocations === null &&
    maxHeapBytes === null &&
    maxWallMs === null &&
    signal === null
  ) {
    return null;
  }
  const startedAt = Date.now();
  const state: EvalRuntimeBudgetState = {
    maxSteps,
    maxWrites,
    maxAllocations,
    maxHeapBytes,
    maxWallMs,
    deadlineAt: maxWallMs === null ? null : startedAt + maxWallMs,
    signal,
    steps: 0,
    writes: 0,
    allocations: 0,
    heapBytes: 0,
    startedAt,
    tripped: null,
    error: null,
    latched: false,
    attached: false,
  };
  seedEvalRuntimeAbortIfDue(state);
  return state;
}

/**
 * Clone the *configuration* (limits + signal) into a fresh state with zero
 * counters. Used when a new collector scope inherits a budget configured on the
 * outer/fallback store: budgets are fresh per scope, never shared counters.
 *
 * Conservative propagation policy:
 * - Parent -> child: an already tripped/latched source scope seeds the child
 *   with the same abort details (fresh Error object so per-scope diagnostics
 *   dedup independently) and a latched flag. An already-aborted signal or
 *   expired wall deadline also seeds the child abort. Counters still start at 0;
 *   the child never mutates the parent state.
 * - Child -> parent: a trip in a cloned child scope does NOT latch the parent
 *   or sibling scopes. A new scope is an evaluation boundary (fresh counters,
 *   isolated state); propagating upward would leak stale cancellation across
 *   independent/interleaved analyses. Nested scopes that share one EvalStore
 *   (idempotent runWithCollectorScope / tightenEvalRuntimeBudgetState) already
 *   share tripped + latched state, so a child trip there does latch the parent.
 */
export function cloneEvalRuntimeBudgetConfigState(
  source: EvalRuntimeBudgetState,
): EvalRuntimeBudgetState | null {
  const hasLimit =
    source.maxSteps !== null ||
    source.maxWrites !== null ||
    source.maxAllocations !== null ||
    source.maxHeapBytes !== null ||
    source.maxWallMs !== null;
  if (!hasLimit && source.signal === null) return null;
  const startedAt = Date.now();
  const state: EvalRuntimeBudgetState = {
    maxSteps: source.maxSteps,
    maxWrites: source.maxWrites,
    maxAllocations: source.maxAllocations,
    maxHeapBytes: source.maxHeapBytes,
    maxWallMs: source.maxWallMs,
    deadlineAt: source.maxWallMs === null ? null : startedAt + source.maxWallMs,
    signal: source.signal,
    steps: 0,
    writes: 0,
    allocations: 0,
    heapBytes: 0,
    startedAt,
    tripped: null,
    error: null,
    latched: false,
    attached: false,
  };
  const sourceError = source.error;
  if (source.tripped !== null && sourceError !== null) {
    const details: EvalRuntimeAbortDetails = {};
    if (sourceError.limit !== undefined) details.limit = sourceError.limit;
    if (sourceError.observed !== undefined) details.observed = sourceError.observed;
    if (sourceError.reason !== undefined) details.reason = sourceError.reason;
    recordEvalRuntimeTrip(state, sourceError.kind, details);
  } else {
    // Parent aborted-but-not-yet-tripped: seed from the parent's live signal
    // or already-expired wall deadline (child wall deadline is fresh, so it
    // may not be due yet).
    const sourceSignal = source.signal;
    const now = Date.now();
    if (sourceSignal !== null && isSignalAborted(sourceSignal)) {
      const reason = signalReasonString(sourceSignal);
      recordEvalRuntimeTrip(state, "cancel", reason === undefined ? {} : { reason });
    } else if (source.deadlineAt !== null && now >= source.deadlineAt) {
      recordEvalRuntimeTrip(state, "wall", {
        ...(source.maxWallMs === null ? {} : { limit: source.maxWallMs }),
        observed: Math.max(0, now - source.startedAt),
      });
    } else {
      seedEvalRuntimeAbortIfDue(state);
    }
  }
  if (source.latched && state.error !== null) state.latched = true;
  return state;
}

/**
 * Tighten an already-installed state with an additional budget config and
 * return a restore function (restores limits/deadline/signal; counters and the
 * tripped flag stay on the shared state).
 */
export function tightenEvalRuntimeBudgetState(
  state: EvalRuntimeBudgetState,
  budget: EvalRuntimeBudget | null | undefined,
): () => void {
  if (budget === undefined || budget === null) return () => {};
  const maxSteps = validateLimit(budget.maxSteps, "maxSteps");
  const maxWrites = validateLimit(budget.maxWrites, "maxWrites");
  const maxAllocations = validateLimit(budget.maxAllocations, "maxAllocations");
  const maxHeapBytes = validateLimit(budget.maxHeapBytes, "maxHeapBytes");
  const maxWallMs = validateLimit(budget.maxWallMs, "maxWallMs");
  const signal = readSignal(budget.signal);
  if (
    maxSteps === null &&
    maxWrites === null &&
    maxAllocations === null &&
    maxHeapBytes === null &&
    maxWallMs === null &&
    signal === null
  ) {
    return () => {};
  }
  const prev = {
    maxSteps: state.maxSteps,
    maxWrites: state.maxWrites,
    maxAllocations: state.maxAllocations,
    maxHeapBytes: state.maxHeapBytes,
    maxWallMs: state.maxWallMs,
    deadlineAt: state.deadlineAt,
    signal: state.signal,
  };
  if (maxSteps !== null) {
    state.maxSteps = state.maxSteps === null ? maxSteps : Math.min(state.maxSteps, maxSteps);
  }
  if (maxWrites !== null) {
    state.maxWrites = state.maxWrites === null ? maxWrites : Math.min(state.maxWrites, maxWrites);
  }
  if (maxAllocations !== null) {
    state.maxAllocations =
      state.maxAllocations === null ? maxAllocations : Math.min(state.maxAllocations, maxAllocations);
  }
  if (maxHeapBytes !== null) {
    state.maxHeapBytes =
      state.maxHeapBytes === null ? maxHeapBytes : Math.min(state.maxHeapBytes, maxHeapBytes);
  }
  if (maxWallMs !== null) {
    const deadline = Date.now() + maxWallMs;
    state.deadlineAt = state.deadlineAt === null ? deadline : Math.min(state.deadlineAt, deadline);
    state.maxWallMs =
      state.maxWallMs === null ? maxWallMs : Math.min(state.maxWallMs, maxWallMs);
  }
  if (signal !== null) {
    state.signal = state.signal === null ? signal : combineEvalCancelSignals(state.signal, signal);
  }
  return () => {
    state.maxSteps = prev.maxSteps;
    state.maxWrites = prev.maxWrites;
    state.maxAllocations = prev.maxAllocations;
    state.maxHeapBytes = prev.maxHeapBytes;
    state.maxWallMs = prev.maxWallMs;
    state.deadlineAt = prev.deadlineAt;
    state.signal = prev.signal;
  };
}

function abortMessage(
  kind: EvalRuntimeAbortKind,
  details: EvalRuntimeAbortDetails,
): string {
  switch (kind) {
    case "steps":
      return `evaluation runtime budget exceeded (steps: ${details.observed ?? "?"} > maxSteps=${details.limit ?? "?"})`;
    case "writes":
      return `evaluation runtime budget exceeded (writes: ${details.observed ?? "?"} > maxWrites=${details.limit ?? "?"})`;
    case "allocations":
      return `evaluation runtime budget exceeded (allocations: ${details.observed ?? "?"} > maxAllocations=${details.limit ?? "?"})`;
    case "heap":
      return `evaluation runtime budget exceeded (heapBytes: ${details.observed ?? "?"} > maxHeapBytes=${details.limit ?? "?"})`;
    case "wall":
      return `evaluation wall-clock budget exceeded (maxWallMs=${details.limit ?? "?"})`;
    case "cancel":
      return details.reason ? `evaluation cancelled (${details.reason})` : "evaluation cancelled";
  }
}

function recordEvalRuntimeTrip(
  state: EvalRuntimeBudgetState,
  kind: EvalRuntimeAbortKind,
  details: EvalRuntimeAbortDetails,
): EvalRuntimeAbortError {
  const error = new EvalRuntimeAbortError(kind, abortMessage(kind, details), details);
  state.tripped = kind;
  state.error = error;
  return error;
}

/** Seed an abort before any boundary has run (already-aborted signal / expired
 * wall budget at scope creation). Observability only: boundaries still throw
 * and latch the recorded error on first touch. */
function seedEvalRuntimeAbortIfDue(state: EvalRuntimeBudgetState): void {
  if (state.error !== null || state.tripped !== null) return;
  const signal = state.signal;
  if (signal !== null && isSignalAborted(signal)) {
    const reason = signalReasonString(signal);
    recordEvalRuntimeTrip(state, "cancel", reason === undefined ? {} : { reason });
    return;
  }
  const now = Date.now();
  if (state.deadlineAt !== null && now >= state.deadlineAt) {
    recordEvalRuntimeTrip(state, "wall", {
      ...(state.maxWallMs === null ? {} : { limit: state.maxWallMs }),
      observed: Math.max(0, now - state.startedAt),
    });
  }
}

/** Record + throw the dedicated sentinel (same error object on every retry). */
export function tripEvalRuntimeBudget(
  state: EvalRuntimeBudgetState,
  kind: EvalRuntimeAbortKind,
  details: EvalRuntimeAbortDetails = {},
): never {
  if (state.error !== null) throw state.error;
  throw recordEvalRuntimeTrip(state, kind, details);
}

/** Throwing abort check: previously tripped, signal aborted, or wall deadline. */
export function checkEvalRuntimeBudgetAbort(state: EvalRuntimeBudgetState): void {
  if (state.error !== null) throw state.error;
  const signal = state.signal;
  if (signal !== null && isSignalAborted(signal)) {
    const reason = signalReasonString(signal);
    tripEvalRuntimeBudget(state, "cancel", reason === undefined ? {} : { reason });
  }
  if (state.deadlineAt !== null) {
    const now = Date.now();
    if (now >= state.deadlineAt) {
      tripEvalRuntimeBudget(state, "wall", {
        ...(state.maxWallMs === null ? {} : { limit: state.maxWallMs }),
        observed: Math.max(0, now - state.startedAt),
      });
    }
  }
}

export function latchEvalRuntimeAbortState(state: EvalRuntimeBudgetState): void {
  if (state.error !== null) state.latched = true;
}

export function chargeEvalRuntimeStep(state: EvalRuntimeBudgetState): void {
  if (state.latched) return;
  checkEvalRuntimeBudgetAbort(state);
  const observed = ++state.steps;
  if (state.maxSteps !== null && observed > state.maxSteps) {
    tripEvalRuntimeBudget(state, "steps", { limit: state.maxSteps, observed });
  }
}

export function chargeEvalRuntimeWrite(state: EvalRuntimeBudgetState): void {
  if (state.latched) return;
  checkEvalRuntimeBudgetAbort(state);
  const observed = ++state.writes;
  if (state.maxWrites !== null && observed > state.maxWrites) {
    tripEvalRuntimeBudget(state, "writes", { limit: state.maxWrites, observed });
  }
}

export function chargeEvalRuntimeAllocation(
  state: EvalRuntimeBudgetState,
  estimatedBytes = 0,
): void {
  if (state.latched) return;
  checkEvalRuntimeBudgetAbort(state);
  const observed = ++state.allocations;
  if (estimatedBytes > 0) state.heapBytes += estimatedBytes;
  if (state.maxAllocations !== null && observed > state.maxAllocations) {
    tripEvalRuntimeBudget(state, "allocations", {
      limit: state.maxAllocations,
      observed,
    });
  }
  if (state.maxHeapBytes !== null && state.heapBytes > state.maxHeapBytes) {
    tripEvalRuntimeBudget(state, "heap", {
      limit: state.maxHeapBytes,
      observed: state.heapBytes,
    });
  }
}

export function chargeEvalRuntimeHeap(
  state: EvalRuntimeBudgetState,
  estimatedBytes: number,
): void {
  if (state.latched || estimatedBytes <= 0) return;
  checkEvalRuntimeBudgetAbort(state);
  state.heapBytes += estimatedBytes;
  if (state.maxHeapBytes !== null && state.heapBytes > state.maxHeapBytes) {
    tripEvalRuntimeBudget(state, "heap", {
      limit: state.maxHeapBytes,
      observed: state.heapBytes,
    });
  }
}

export function evalRuntimeBudgetStatsOf(
  state: EvalRuntimeBudgetState,
): EvalRuntimeBudgetStats {
  const error = state.error;
  return {
    steps: state.steps,
    writes: state.writes,
    allocations: state.allocations,
    heapBytes: state.heapBytes,
    elapsedMs: Math.max(0, Date.now() - state.startedAt),
    maxSteps: state.maxSteps,
    maxWrites: state.maxWrites,
    maxAllocations: state.maxAllocations,
    maxHeapBytes: state.maxHeapBytes,
    maxWallMs: state.maxWallMs,
    tripped: state.tripped,
    trippedLimit: error?.limit ?? null,
    trippedObserved: error?.observed ?? null,
    trippedReason: error?.reason ?? null,
    latched: state.latched,
    signalAborted: isSignalAborted(state.signal),
  };
}

export function evalRuntimeBudgetAborted(state: EvalRuntimeBudgetState): boolean {
  if (state.tripped !== null) return true;
  if (state.signal !== null && isSignalAborted(state.signal)) return true;
  if (state.deadlineAt !== null && Date.now() >= state.deadlineAt) return true;
  return false;
}

function parseEnvLimit(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0) return undefined;
  return Math.floor(value);
}

/** Build env-configured budget (`NUDO_EVAL_MAX_STEPS/WRITES/ALLOCATIONS/HEAP_BYTES/WALL_MS`). */
export function evalRuntimeBudgetFromEnv(): EvalRuntimeBudget | null {
  const maxSteps = parseEnvLimit("NUDO_EVAL_MAX_STEPS");
  const maxWrites = parseEnvLimit("NUDO_EVAL_MAX_WRITES");
  const maxAllocations = parseEnvLimit("NUDO_EVAL_MAX_ALLOCATIONS");
  const maxHeapBytes = parseEnvLimit("NUDO_EVAL_MAX_HEAP_BYTES");
  const maxWallMs = parseEnvLimit("NUDO_EVAL_MAX_WALL_MS");
  if (
    maxSteps === undefined &&
    maxWrites === undefined &&
    maxAllocations === undefined &&
    maxHeapBytes === undefined &&
    maxWallMs === undefined
  ) {
    return null;
  }
  return {
    ...(maxSteps !== undefined ? { maxSteps } : {}),
    ...(maxWrites !== undefined ? { maxWrites } : {}),
    ...(maxAllocations !== undefined ? { maxAllocations } : {}),
    ...(maxHeapBytes !== undefined ? { maxHeapBytes } : {}),
    ...(maxWallMs !== undefined ? { maxWallMs } : {}),
  };
}

export function createEvalRuntimeBudgetStateFromEnv(): EvalRuntimeBudgetState | null {
  return createEvalRuntimeBudgetState(evalRuntimeBudgetFromEnv());
}

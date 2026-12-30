/**
 * Explicit per-run evaluation store for heap-transaction / COW snapshot state.
 *
 * All mutable transaction state (fork/arm stacks, lazy snapshot groups/maps,
 * materialization guard, prune counter, injected module isolation state, and
 * injected fork baselines) lives on an {@link EvalStore}. The current store is
 * resolved through the collector-scope state slot (AsyncLocalStorage / sync
 * frame), so interleaved analyses each get a fresh store and never share
 * pending snapshots, fork arms, or isolation depth. Code that runs outside any
 * collector scope (unit tests, direct runtime helpers) uses the module-level
 * {@link fallbackEvalStore}, which `resetHeapTransactionForTest` resets.
 *
 * Scope lifecycle: top-level `runWithCollectorScope*` allocates a fresh store;
 * nested scopes reuse the outer store (collector-scope idempotence). At scope
 * close the store is detached from the write-barrier dispatcher and dropped.
 */
import type { Abs } from "../abs.ts";
import type { HeapSideState } from "./heap-side-tables.ts";
import { createScopedStateSlot } from "../collector-scope.ts";
import {
  attachEvalRuntimeBudgetState,
  cloneEvalRuntimeBudgetConfigState,
  createEvalRuntimeBudgetStateFromEnv,
  detachEvalRuntimeBudgetState,
  type EvalRuntimeBudgetState,
} from "./eval-runtime-budget.ts";

export type TargetSnapshot = {
  /** Snapshot Abs view (cloned immediate containers, shared child Abs refs). */
  view: Abs;
  /** Side-table captures aligned with registered codecs. */
  side: HeapSideState[];
};

export type ArmEntry = {
  baseline: TargetSnapshot;
  after?: TargetSnapshot;
};

export type ArmFrame = {
  fork: ForkFrame;
  /** Lazy: most fork arms write no shared heap targets (no Map allocation). */
  touched: Map<Abs, ArmEntry> | null;
  sharedWrites: boolean;
  /** Arm-end path-copy views shared by all bindings in this arm. */
  snapViews?: WeakMap<object, Abs | null>;
};

export type ForkFrame = {
  startSeq: number;
  arms: ArmFrame[];
};

export type PendingRecord = {
  sourceRef: WeakRef<Abs>;
  snapRef: WeakRef<Abs>;
  /** Cached reachable mutable-object set (WeakSet: never retains the graph). */
  reach?: WeakSet<object>;
};

export type PendingGroup = {
  memoRef: WeakRef<object>;
  records: PendingRecord[];
  birthSeq: number;
  /** 已完成隔离的 source -> snapshot 节点映射（跨多次写保持别名/环身份） */
  isoMemo: WeakMap<object, Abs>;
  /** 只属于本快照组的节点：可安全原地改写子指针（路径复制不碰活图） */
  privateNodes: WeakSet<object>;
  /** 大图组：不再在 fork 边界全量 flush，改由写屏障增量路径复制 */
  keepPending?: boolean;
};

export type EvalStore = {
  forkStack: ForkFrame[];
  armStack: ArmFrame[];
  pendingGroups: PendingGroup[];
  groupByMemo: WeakMap<object, PendingGroup>;
  pendingBySnap: WeakMap<object, PendingGroup>;
  materializingSnapshots: boolean;
  writesSinceSnapshotPrune: number;
  /** Next pending-group count that triggers a dead-snapshot prune (amortized). */
  pendingPruneAt: number;
  injectedForkBaselines: WeakSet<object>;
  injectedIsolationDepth: number;
  injectedSnapshots: Map<Abs, TargetSnapshot> | null;
  /** Collection fork arm overlays (owned by algebra/collections.ts). */
  collectionArmOverlays: (WeakMap<object, { map?: unknown; set?: unknown }> | null)[];
  /** Collection fork write-tracking stack (owned by algebra/collections.ts). */
  collectionForkTouchedStack: (Set<object> | null)[];
  /** Iterator fork frames (owned by algebra/state/iter-transaction.ts). */
  iterForkStack: unknown[];
  /** Iterator fork arm frames (owned by algebra/state/iter-transaction.ts). */
  iterArmStack: unknown[];
  /** Generator `yield*` delegation frames (owned by algebra/exec/runtime/async.ts). */
  genDelegationStack: unknown[];
  /** Generator suspend-point timeline frames (owned by algebra/exec/runtime/async.ts). */
  genSuspendStack: unknown[];
  /** Generator yield-segment effect frames (owned by algebra/exec/runtime/async.ts). */
  genEffectStack: unknown[];
  /** True while executing an abstract fork arm (abstract loop signal flag). */
  loopSignalFromAbstractArm: boolean;
  /** Number of abstract `$fork` decisions taken in this evaluation scope
   *  (vacuous-loop summary activation signal; concrete branches and the
   *  separate `$switch` abstract-arm runner do not count). */
  abstractForkCount: number;
  /** Per-scope runtime budget / cooperative cancellation state (owned by eval-runtime). */
  runtimeBudget: EvalRuntimeBudgetState | null;
};

export function createEvalStore(): EvalStore {
  return {
    forkStack: [],
    armStack: [],
    pendingGroups: [],
    groupByMemo: new WeakMap(),
    pendingBySnap: new WeakMap(),
    materializingSnapshots: false,
    writesSinceSnapshotPrune: 0,
    pendingPruneAt: 64,
    injectedForkBaselines: new WeakSet(),
    injectedIsolationDepth: 0,
    injectedSnapshots: null,
    collectionArmOverlays: [],
    collectionForkTouchedStack: [],
    iterForkStack: [],
    iterArmStack: [],
    genDelegationStack: [],
    genSuspendStack: [],
    genEffectStack: [],
    loopSignalFromAbstractArm: false,
    abstractForkCount: 0,
    runtimeBudget: null,
  };
}

/** Reset a store in place (keeps object identity for fallback / scoped slots). */
export function resetEvalStore(store: EvalStore): void {
  store.forkStack.length = 0;
  store.armStack.length = 0;
  store.pendingGroups = [];
  store.groupByMemo = new WeakMap();
  store.pendingBySnap = new WeakMap();
  store.materializingSnapshots = false;
  store.writesSinceSnapshotPrune = 0;
  store.pendingPruneAt = 64;
  store.injectedForkBaselines = new WeakSet();
  store.injectedIsolationDepth = 0;
  store.injectedSnapshots = null;
  store.collectionArmOverlays.length = 0;
  store.collectionForkTouchedStack.length = 0;
  store.iterForkStack.length = 0;
  store.iterArmStack.length = 0;
  store.genDelegationStack.length = 0;
  store.genSuspendStack.length = 0;
  store.genEffectStack.length = 0;
  store.loopSignalFromAbstractArm = false;
  store.abstractForkCount = 0;
  if (store.runtimeBudget !== null) {
    detachEvalRuntimeBudgetState(store.runtimeBudget);
    store.runtimeBudget = null;
  }
}

/** Module-level fallback store used outside any collector scope (tests/direct helpers). */
export const fallbackEvalStore: EvalStore = createEvalStore();

/** Detach hook invoked when a top-level collector scope ends. */
let onScopeClosed: ((store: EvalStore) => void) | null = null;

export function setEvalStoreScopeClosedHandler(
  handler: ((store: EvalStore) => void) | null,
): void {
  onScopeClosed = handler;
}

const storeSlot = createScopedStateSlot<EvalStore>({
  // Fallback cell holds the shared test/direct-helper store; scoped runs get a
  // fresh store and never publish it back into the fallback.
  init: () => fallbackEvalStore,
  initScope: (fallback) => {
    const store = createEvalStore();
    // Budget/cancel: inherit config from the outer store when a parent frame
    // carried one (nested new scope), else from the fallback store (budget
    // installed outside any collector scope). Counters are fresh; an already
    // tripped/latched parent is propagated by the clone (see
    // cloneEvalRuntimeBudgetConfigState) while child trips never flow upward.
    const outer = currentEvalStore().runtimeBudget ?? fallback.runtimeBudget;
    const budget =
      outer !== null
        ? cloneEvalRuntimeBudgetConfigState(outer)
        : createEvalRuntimeBudgetStateFromEnv();
    if (budget !== null) {
      attachEvalRuntimeBudgetState(budget);
      store.runtimeBudget = budget;
    }
    return store;
  },
  publish: (scopeStore) => {
    // Scope close is the single cleanup point for cloned env/inherited budget
    // state: detach from the active-store counter and drop the reference even
    // when the body threw/rejected. resetEvalRuntimeBudgetForTest uses the same
    // detach discipline (attached flag keeps double-detach a no-op).
    if (scopeStore.runtimeBudget !== null) {
      detachEvalRuntimeBudgetState(scopeStore.runtimeBudget);
      scopeStore.runtimeBudget = null;
    }
    onScopeClosed?.(scopeStore);
  },
});

/** The EvalStore for the active collector scope, or the fallback store. */
export function currentEvalStore(): EvalStore {
  return storeSlot.get();
}

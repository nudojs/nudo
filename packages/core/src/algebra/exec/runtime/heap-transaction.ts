/**
 * Heap transaction / COW overlay for fork/switch arms (Phase 0/1).
 *
 * Lifecycle:
 *   beginHeapFork()
 *     pushHeapArm(); run arm; (copy escaped values while shared writes visible)
 *     popHeapArm();  // capture after-state + restore baseline
 *   endHeapFork()      // join per-arm states with joinAbs + apply in place
 *
 * Freshness: an Abs born after a frame's startSeq is arm-private and never
 * snapshotted/merged for that frame (its in-arm mutations survive unchanged).
 */
import type { Abs, Shape } from "../../abs.ts";
import { cloneAbsFacets, confJoin, isAbsLike, noteInPlaceWrite, tagIdentitySubtreePair } from "../../abs.ts";
import { joinAbs } from "../../objects.ts";
import { fnProtoOf } from "../../state/class-registry.ts";
import {
  beginHeapAllocationTracking,
  currentHeapAllocationSeq,
  endHeapAllocationTracking,
  heapAllocationSeqOf,
  noteHeapBorn,
  noteHeapShapeBytes,
  resetHeapBirthForTest,
} from "../../state/heap-birth.ts";
import {
  addHeapWriteObserver,
  noteHeapWrite,
  setHeapWriteHandler,
  type HeapWriteTarget,
} from "../../state/heap-barrier.ts";
import { $copy, copyAbsGraphTracked, registerLiveSnapshotCopy } from "./containers/obj.ts";
import {
  isInjectedModuleValue,
  markInjectedModuleValueShallow,
} from "../../diagnostics/module-init.ts";
import {
  applyFreshHeapSide,
  applyMergedHeapSide,
  captureHeapSide,
  restoreHeapSide,
  type HeapSideState,
} from "../../state/heap-side-tables.ts";
import {
  currentEvalStore,
  fallbackEvalStore,
  resetEvalStore,
  setEvalStoreScopeClosedHandler,
  type ArmFrame,
  type EvalStore,
  type ForkFrame,
  type PendingGroup,
  type PendingRecord,
  type TargetSnapshot,
} from "../../state/eval-store.ts";

// Side-table codecs register at module load (registration lives in owners).
import "../../accessors.ts";
import "../../abs-fn.ts";
import "../../class-mark.ts";
import "../../objects.ts";
import "../../builtins/invariants.ts";
import "../../builtins/ctor.ts";
import "../../key/instance-id.ts";
import "../../key/symbol-id.ts";
import "../../len-sharing.ts";
import "../../state/class-registry.ts";
import "./members.ts";
import "./containers/member.ts";
import "../../state/match-iter.ts";
import "../../state/promise-side.ts";
import "../../state/gen-suspend-side.ts";
import "./url-live.ts";
import "../super-access.ts";

export { noteHeapWrite };

// ---------------------------------------------------------------------------
// Lazy COW snapshots (loop pack / generator capture / other snapshot sites)
//
// A snapshot is created as a shallow view (immediate shape containers cloned,
// child Abs refs shared) plus a pending group. Nothing is deep-copied until a
// write to a *reachable* target is about to happen. The write barrier then
// materializes the affected snapshot group (deep-isolating only reachable
// mutable nodes with a per-group memo) BEFORE the mutation. Snapshots whose
// graph is never mutated stay lazy (O(immediate slots) at creation, no deep
// copy), and unrelated writes do not materialize them (reachability check).
// ---------------------------------------------------------------------------
/**
 * Very small snapshot groups still materialize fully and drop their pending
 * group on the first reachable write / fork boundary (cheap, avoids keeping the
 * write barrier installed for tiny snapshots). Larger groups use incremental
 * path-copy instead: 2026-12-26 measurement showed path-copy is faster than
 * full materialization from ~9 mutable nodes on and avoids whole-graph copies
 * for large graphs (debug OOM regression).
 */
const SNAPSHOT_FULL_MATERIALIZE_MAX_NODES = 8;
/** Active scanned pending group cap per store. Groups above this cap move to
 * the store's weak overflow list (still pending, path-copied on reachable
 * writes) instead of being eagerly materialized on the first write. The total
 * pending population stays bounded; only extreme live-snapshot counts
 * materialize a batch during snapshot creation. */
const MAX_PENDING_SNAPSHOT_GROUPS = 1024;
/** Hard total pending-group bound (active + overflow). Overflow evolution is
 * amortized: a batch is frozen only when the population exceeds the hard bound
 * plus slack, spreading full materialization across snapshot creation instead
 * of charging it to the first write checkpoint. */
const MAX_TOTAL_PENDING_SNAPSHOT_GROUPS = MAX_PENDING_SNAPSHOT_GROUPS * 8;
const PENDING_GROUP_EVICT_SLACK = 1024;

type PendingViewReachEntry = {
  children: Abs[];
  reach: WeakSet<object>;
};

type PendingStoreState = {
  /** `store.pendingGroups` array identity this state belongs to (reset detection). */
  groupsRef: PendingGroup[];
  /** Older pending groups beyond the active cap, oldest first (still pending). */
  overflow: PendingGroup[];
  /** All pending groups (active + overflow). */
  pending: WeakSet<PendingGroup>;
  groupChangeSeq: WeakMap<PendingGroup, number>;
  nextChangeSeq: number;
  /** Monotonic change log (pending group creation / record addition). */
  changeGroups: PendingGroup[];
  changeSeqs: number[];
  /** Per write target: highest group-change seq already checked (negative cache). */
  targetChecked: WeakMap<object, number>;
};

const pendingStoreStates = new WeakMap<EvalStore, PendingStoreState>();
/** Groups whose views were incrementally path-copied: their reachable graph
 * diverges from the source graph, so per-source reach sharing cannot be used. */
const patchedPendingGroups = new WeakSet<PendingGroup>();

function pendingStateOf(store: EvalStore): PendingStoreState {
  const existing = pendingStoreStates.get(store);
  if (existing !== undefined && existing.groupsRef === store.pendingGroups) return existing;
  const state: PendingStoreState = {
    groupsRef: store.pendingGroups,
    overflow: [],
    pending: new WeakSet(),
    groupChangeSeq: new WeakMap(),
    nextChangeSeq: 0,
    changeGroups: [],
    changeSeqs: [],
    targetChecked: new WeakMap(),
  };
  for (const g of store.pendingGroups) {
    state.pending.add(g);
    const seq = ++state.nextChangeSeq;
    state.groupChangeSeq.set(g, seq);
    state.changeGroups.push(g);
    state.changeSeqs.push(seq);
  }
  pendingStoreStates.set(store, state);
  return state;
}

function registerPendingGroup(store: EvalStore, group: PendingGroup, existing: boolean): void {
  const state = pendingStateOf(store);
  if (!existing) state.pending.add(group);
  const seq = ++state.nextChangeSeq;
  state.groupChangeSeq.set(group, seq);
  state.changeGroups.push(group);
  state.changeSeqs.push(seq);
}

function totalPendingCount(store: EvalStore, state: PendingStoreState): number {
  return store.pendingGroups.length + state.overflow.length;
}

function compactPendingChangeLog(store: EvalStore, state: PendingStoreState): void {
  const pendingCount = totalPendingCount(store, state);
  if (state.changeGroups.length <= pendingCount * 4 + 256) return;
  const entries: Array<{ seq: number; group: PendingGroup }> = [];
  for (const g of store.pendingGroups) {
    const seq = state.groupChangeSeq.get(g);
    if (seq !== undefined) entries.push({ seq, group: g });
  }
  for (const g of state.overflow) {
    const seq = state.groupChangeSeq.get(g);
    if (seq !== undefined) entries.push({ seq, group: g });
  }
  entries.sort((a, b) => a.seq - b.seq);
  state.changeGroups = entries.map((e) => e.group);
  state.changeSeqs = entries.map((e) => e.seq);
}

/** Keep the newest `MAX_PENDING_SNAPSHOT_GROUPS` groups active, preserving
 * combined creation order (overflow oldest … active newest). */
function normalizePendingActive(store: EvalStore, state: PendingStoreState): void {
  const active = store.pendingGroups;
  if (active.length > MAX_PENDING_SNAPSHOT_GROUPS) {
    state.overflow.push(...active.splice(0, active.length - MAX_PENDING_SNAPSHOT_GROUPS));
    return;
  }
  const need = MAX_PENDING_SNAPSHOT_GROUPS - active.length;
  if (need <= 0 || state.overflow.length === 0) return;
  const take = Math.min(need, state.overflow.length);
  const promote = state.overflow.splice(state.overflow.length - take, take);
  active.unshift(...promote);
}

function removeGroupsFromArray(groups: PendingGroup[], chosen: Set<PendingGroup>): void {
  let w = 0;
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i]!;
    if (chosen.has(g)) continue;
    groups[w++] = g;
  }
  if (w !== groups.length) groups.length = w;
}

function isLeafShape(k: Shape["k"]): boolean {
  return k === "prim" || k === "never" || k === "any" || k === "unknown";
}

function eachMutableChild(a: Abs, fn: (child: Abs) => void): void {
  const s = a.shape;
  switch (s.k) {
    case "obj": {
      const slots = s.slots;
      for (const k in slots) {
        if (Object.prototype.hasOwnProperty.call(slots, k)) fn(slots[k]!.value);
      }
      if (s.index) {
        fn(s.index.key);
        fn(s.index.value);
      }
      break;
    }
    case "arr":
      fn(s.element);
      break;
    case "tuple":
      for (const e of s.elements) fn(e);
      if (s.rest) fn(s.rest);
      break;
    case "fn":
      if (s.paramTypes) for (const p of s.paramTypes) fn(p);
      if (s.returnType) fn(s.returnType);
      if (s.slots) {
        for (const k in s.slots) {
          if (Object.prototype.hasOwnProperty.call(s.slots, k)) fn(s.slots[k]!.value);
        }
      }
      break;
    case "brand":
      if (s.shape) fn(s.shape);
      break;
    case "eff":
      if (s.inner) fn(s.inner);
      if (s.rejected) fn(s.rejected);
      break;
    case "sum":
      for (const m of s.members) fn(m);
      break;
    default:
      break;
  }
}

/** DFS from a snapshot view: true when target is reachable through live child
 * refs. When the search misses, the visited mutable-node set is cached so
 * later unrelated writes are O(1) Set membership checks. */
function targetReachableFrom(rec: PendingRecord, snap: Abs, target: object): boolean {
  const cached = rec.reach;
  if (cached !== undefined) return cached.has(target);
  if (snap === (target as unknown as Abs)) return true;
  const seen = new WeakSet<object>();
  const stack: Abs[] = [snap];
  let found = false;
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (!isAbsLike(cur)) continue;
    if (isLeafShape(cur.shape.k)) continue;
    if (cur === (target as unknown as Abs)) {
      found = true;
      break;
    }
    const id = cur as object;
    if (seen.has(id)) continue;
    seen.add(id);
    eachMutableChild(cur, (child) => {
      if (!isAbsLike(child)) return;
      if (isLeafShape(child.shape.k)) return;
      if (child === (target as unknown as Abs)) {
        found = true;
        return;
      }
      stack.push(child);
    });
    if (found) break;
  }
  if (!found) rec.reach = seen;
  return found;
}

/** Mutable (non-leaf) children of a shallow snapshot view, in traversal order. */
function collectMutableChildren(view: Abs): Abs[] {
  const out: Abs[] = [];
  eachMutableChild(view, (child) => {
    if (isAbsLike(child) && !isLeafShape(child.shape.k)) out.push(child);
  });
  return out;
}

/** True when `view` has the exact same immediate mutable children as `children`. */
function viewMatchesChildren(view: Abs, children: Abs[]): boolean {
  let i = 0;
  let ok = true;
  eachMutableChild(view, (child) => {
    if (!ok || !isAbsLike(child) || isLeafShape(child.shape.k)) return;
    if (i >= children.length || children[i] !== child) {
      ok = false;
      return;
    }
    i++;
  });
  return ok && i === children.length;
}

/** Full mutable-node reachability from a list of immediate children (shared by
 * pristine views that cloned the same source shape state). */
function reachableFromChildren(children: Abs[]): WeakSet<object> {
  const seen = new WeakSet<object>();
  const stack: Abs[] = [];
  for (const child of children) {
    if (seen.has(child as object)) continue;
    seen.add(child as object);
    stack.push(child);
  }
  while (stack.length > 0) {
    const cur = stack.pop()!;
    eachMutableChild(cur, (child) => {
      if (!isAbsLike(child) || isLeafShape(child.shape.k)) return;
      if (seen.has(child as object)) return;
      seen.add(child as object);
      stack.push(child);
    });
  }
  return seen;
}

function mapViewChildrenOf(view: Abs, mapChild: (child: Abs) => Abs): void {
  const s = view.shape;
  switch (s.k) {
    case "obj": {
      const slots = s.slots;
      for (const k in slots) {
        if (!Object.prototype.hasOwnProperty.call(slots, k)) continue;
        const slot = slots[k]!;
        const mapped = mapChild(slot.value);
        if (mapped !== slot.value) slot.value = mapped;
      }
      if (s.index) {
        s.index.key = mapChild(s.index.key);
        s.index.value = mapChild(s.index.value);
      }
      break;
    }
    case "arr":
      s.element = mapChild(s.element);
      break;
    case "tuple":
      for (let i = 0; i < s.elements.length; i++) s.elements[i] = mapChild(s.elements[i]!);
      if (s.rest) s.rest = mapChild(s.rest);
      break;
    case "fn":
      if (s.paramTypes) {
        for (let i = 0; i < s.paramTypes.length; i++) s.paramTypes[i] = mapChild(s.paramTypes[i]!);
      }
      if (s.returnType) s.returnType = mapChild(s.returnType);
      if (s.slots) {
        for (const k in s.slots) {
          if (!Object.prototype.hasOwnProperty.call(s.slots, k)) continue;
          const slot = s.slots[k]!;
          const mapped = mapChild(slot.value);
          if (mapped !== slot.value) slot.value = mapped;
        }
      }
      break;
    case "brand":
      s.shape = mapChild(s.shape);
      break;
    case "eff":
      s.inner = mapChild(s.inner);
      if (s.rejected) s.rejected = mapChild(s.rejected);
      break;
    case "sum":
      for (let i = 0; i < s.members.length; i++) s.members[i] = mapChild(s.members[i]!);
      break;
    default:
      break;
  }
}

function isolateChildrenOf(
  view: Abs,
  memo: WeakMap<object, Abs>,
  privateNodes: WeakSet<object>,
  done: WeakSet<object>,
  created: Abs[],
): void {
  if (done.has(view as object)) return;
  done.add(view as object);
  mapViewChildrenOf(view, (child) => {
    if (!isAbsLike(child)) return child;
    if (isLeafShape(child.shape.k)) return child;
    if (privateNodes.has(child as object)) {
      isolateChildrenOf(child, memo, privateNodes, done, created);
      return child;
    }
    const hit = memo.get(child as object);
    if (hit) {
      privateNodes.add(hit as object);
      isolateChildrenOf(hit, memo, privateNodes, done, created);
      return hit;
    }
    // Deep-copy the whole unshared child subtree in one identity-graph pass
    // (shared `$copy` memo/fast path: direct side-table migrations, DAG/cycle
    // safe) instead of per-node snapshot views + side-codec capture/restore.
    created.length = 0;
    const copy = copyAbsGraphTracked(child, memo, created);
    for (let i = 0; i < created.length; i++) privateNodes.add(created[i]! as object);
    isolateChildrenOf(copy, memo, privateNodes, done, created);
    return copy;
  });
}

function materializeGroup(group: PendingGroup): void {
  const memo = group.isoMemo;
  let anyLive = false;
  for (const rec of group.records) {
    const snap = rec.snapRef.deref();
    if (!snap) continue;
    anyLive = true;
    const source = rec.sourceRef.deref();
    if (source) memo.set(source as object, snap);
    group.privateNodes.add(snap as object);
  }
  if (!anyLive) return;
  const done = new WeakSet<object>();
  const created: Abs[] = [];
  for (const rec of group.records) {
    const snap = rec.snapRef.deref();
    if (!snap) continue;
    isolateChildrenOf(snap, memo, group.privateNodes, done, created);
  }
}

type ParentLink = Abs | Abs[];

function addParentLink(parents: Map<Abs, ParentLink>, child: Abs, parent: Abs): void {
  const cur = parents.get(child);
  if (cur === undefined) {
    parents.set(child, parent);
  } else if (Array.isArray(cur)) {
    cur.push(parent);
  } else if (cur !== parent) {
    parents.set(child, [cur, parent]);
  }
}

/**
 * 增量路径复制：只隔离「快照根 → 写目标」可达路径上的节点/祖先，
 * 不再把整个可达图一次深拷贝。未写子树继续共享；写前把快照侧路径
 * 换成私有副本，活图保持原样继续被写。别名/环通过 group.isoMemo 与
 * privateNodes 保持身份，且只修改快照私有节点（绝不改活图）。
 * 返回 none/full/path：full = 小图交由调用方全量物化并移除组，path = 已按
 * 目标路径复制并继续保留组。
 */
function isolateGroupForWrite(group: PendingGroup, target: Abs): "none" | "full" | "path" {
  const nodes = new Set<Abs>();
  const parents = new Map<Abs, ParentLink>();
  const stack: Abs[] = [];
  for (const rec of group.records) {
    const snap = rec.snapRef.deref();
    if (snap) stack.push(snap);
  }
  if (stack.length === 0) return "none";
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (!isAbsLike(cur) || isLeafShape(cur.shape.k)) continue;
    if (nodes.has(cur)) continue;
    nodes.add(cur);
    eachMutableChild(cur, (child) => {
      if (!isAbsLike(child) || isLeafShape(child.shape.k)) return;
      addParentLink(parents, child, cur);
      if (!nodes.has(child)) stack.push(child);
    });
  }
  if (!nodes.has(target)) return "none";
  if (!group.keepPending && nodes.size <= SNAPSHOT_FULL_MATERIALIZE_MAX_NODES) {
    return "full";
  }
  group.keepPending = true;

  // 反向 BFS：所有能到达 target 的快照图节点（含根/祖先/环）
  const ancestors = new Set<Abs>([target]);
  const q: Abs[] = [target];
  while (q.length > 0) {
    const cur = q.pop()!;
    const ps = parents.get(cur);
    if (!ps) continue;
    if (Array.isArray(ps)) {
      for (const p of ps) {
        if (!ancestors.has(p)) {
          ancestors.add(p);
          q.push(p);
        }
      }
    } else if (!ancestors.has(ps)) {
      ancestors.add(ps);
      q.push(ps);
    }
  }

  const repl = new Map<Abs, Abs>();
  const ensureReplacement = (n: Abs): Abs => {
    const existingRepl = repl.get(n);
    if (existingRepl) return existingRepl;
    if (group.privateNodes.has(n as object)) {
      repl.set(n, n);
      return n;
    }
    const existingIso = group.isoMemo.get(n as object);
    if (existingIso) {
      group.privateNodes.add(existingIso as object);
      repl.set(n, existingIso);
      return existingIso;
    }
    const copy = makeSnapshotView(n);
    applyFreshHeapSide(copy, captureHeapSide(n));
    group.isoMemo.set(n as object, copy);
    group.privateNodes.add(copy as object);
    repl.set(n, copy);
    return copy;
  };
  for (const n of ancestors) ensureReplacement(n);

  const rewired = new WeakSet<object>();
  for (const n of ancestors) {
    const rep = repl.get(n)!;
    if (rewired.has(rep as object)) continue;
    rewired.add(rep as object);
    mapViewChildrenOf(rep, (child) => {
      if (!isAbsLike(child) || isLeafShape(child.shape.k)) return child;
      if (ancestors.has(child)) return repl.get(child) ?? child;
      return child;
    });
  }
  for (const rec of group.records) rec.reach = undefined;
  return "path";
}

function reachableNodeCount(group: PendingGroup): number {
  const seen = new WeakSet<object>();
  const stack: Abs[] = [];
  for (const rec of group.records) {
    const snap = rec.snapRef.deref();
    if (snap) stack.push(snap);
  }
  let count = 0;
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (!isAbsLike(cur) || isLeafShape(cur.shape.k)) continue;
    if (seen.has(cur as object)) continue;
    seen.add(cur as object);
    count++;
    eachMutableChild(cur, (child) => {
      if (isAbsLike(child) && !isLeafShape(child.shape.k) && !seen.has(child as object)) {
        stack.push(child);
      }
    });
  }
  return count;
}

/** 在 fork 边界/周期清理**极小图** pending snapshot（全量物化后移除组）；
 * 其余组保持 pending，由写屏障增量路径复制（不再在边界整图 flush）。 */
function materializeSmallPendingSnapshots(store: EvalStore): void {
  const state = pendingStateOf(store);
  if (totalPendingCount(store, state) === 0) return;
  const small: PendingGroup[] = [];
  for (const g of store.pendingGroups) {
    if (g.keepPending) continue;
    if (reachableNodeCount(g) <= SNAPSHOT_FULL_MATERIALIZE_MAX_NODES) small.push(g);
    else g.keepPending = true;
  }
  for (const g of state.overflow) {
    if (g.keepPending) continue;
    if (reachableNodeCount(g) <= SNAPSHOT_FULL_MATERIALIZE_MAX_NODES) small.push(g);
    else g.keepPending = true;
  }
  if (small.length > 0) materializeGroups(store, small);
}

function prunePendingGroupArray(
  groups: PendingGroup[],
  state: PendingStoreState,
): boolean {
  if (groups.length === 0) return false;
  let changed = false;
  let kept: PendingGroup[] | undefined;
  for (let gi = 0; gi < groups.length; gi++) {
    const g = groups[gi]!;
    let liveCount = 0;
    let dead = false;
    for (const rec of g.records) {
      if (rec.snapRef.deref() !== undefined) liveCount++;
      else dead = true;
    }
    if (!dead && liveCount > 0) {
      if (kept !== undefined) kept.push(g);
      continue;
    }
    changed = true;
    if (kept === undefined) kept = groups.slice(0, gi);
    if (liveCount > 0) {
      const live: PendingRecord[] = [];
      for (const rec of g.records) {
        if (rec.snapRef.deref() !== undefined) live.push(rec);
        else rec.reach = undefined;
      }
      g.records = live;
      kept.push(g);
    } else {
      for (const rec of g.records) rec.reach = undefined;
      state.pending.delete(g);
    }
  }
  if (changed) {
    groups.length = 0;
    if (kept !== undefined) for (const g of kept) groups.push(g);
  }
  return changed;
}

function prunePendingGroups(store: EvalStore): void {
  const state = pendingStateOf(store);
  if (totalPendingCount(store, state) === 0) return;
  const changedActive = prunePendingGroupArray(store.pendingGroups, state);
  const changedOverflow = prunePendingGroupArray(state.overflow, state);
  if (changedActive || changedOverflow) {
    normalizePendingActive(store, state);
    rebuildPendingMaps(store);
    compactPendingChangeLog(store, state);
  }
}

/**
 * Amortized prune scheduling: when many snapshot views stay live in one
 * synchronous analysis turn, re-scanning every group on each new snapshot or
 * write is quadratic. Prune when the population reaches `pendingPruneAt`, then
 * double the threshold if most groups are still live; dead groups below the
 * threshold are bounded in number and still get pruned at write checkpoints.
 */
function runPendingPrune(store: EvalStore): void {
  const state = pendingStateOf(store);
  prunePendingGroups(store);
  store.pendingPruneAt = Math.max(64, totalPendingCount(store, state) * 2);
  store.writesSinceSnapshotPrune = 0;
}

/** Test/debug surface for pending snapshot bookkeeping (no public API). */
export function pendingSnapshotDebugForTest(store: EvalStore = currentEvalStore()): {
  groups: number;
  records: number;
  reachCached: number;
} {
  const state = pendingStateOf(store);
  let records = 0;
  let reachCached = 0;
  for (const g of store.pendingGroups) {
    for (const rec of g.records) {
      records++;
      if (rec.reach !== undefined) reachCached++;
    }
  }
  for (const g of state.overflow) {
    for (const rec of g.records) {
      records++;
      if (rec.reach !== undefined) reachCached++;
    }
  }
  return { groups: store.pendingGroups.length, records, reachCached };
}

export function prunePendingSnapshotsForTest(store: EvalStore = currentEvalStore()): void {
  runPendingPrune(store);
  rebuildPendingMaps(store);
}

function rebuildPendingMaps(store: EvalStore): void {
  const state = pendingStateOf(store);
  const nextSnap = new WeakMap<object, PendingGroup>();
  const nextMemo = new WeakMap<object, PendingGroup>();
  const add = (g: PendingGroup): void => {
    const memo = g.memoRef.deref();
    if (memo) nextMemo.set(memo, g);
    for (const rec of g.records) {
      const snap = rec.snapRef.deref();
      if (snap) nextSnap.set(snap as object, g);
    }
  };
  for (const g of store.pendingGroups) add(g);
  for (const g of state.overflow) add(g);
  store.groupByMemo = nextMemo;
  store.pendingBySnap = nextSnap;
}

function materializeGroups(store: EvalStore, groups: PendingGroup[]): void {
  if (groups.length === 0) return;
  store.materializingSnapshots = true;
  const chosen = new Set(groups);
  const state = pendingStateOf(store);
  removeGroupsFromArray(store.pendingGroups, chosen);
  removeGroupsFromArray(state.overflow, chosen);
  for (const g of chosen) state.pending.delete(g);
  normalizePendingActive(store, state);
  rebuildPendingMaps(store);
  compactPendingChangeLog(store, state);
  try {
    for (const g of groups) materializeGroup(g);
  } finally {
    store.materializingSnapshots = false;
    syncWriteHandler(store);
  }
}

function maybeEvictPendingOverflow(store: EvalStore, state: PendingStoreState): void {
  const total = totalPendingCount(store, state);
  if (total <= MAX_TOTAL_PENDING_SNAPSHOT_GROUPS + PENDING_GROUP_EVICT_SLACK) return;
  const excess = total - MAX_TOTAL_PENDING_SNAPSHOT_GROUPS;
  const evict: PendingGroup[] = [];
  const fromOverflow = Math.min(excess, state.overflow.length);
  if (fromOverflow > 0) {
    for (const g of state.overflow.splice(0, fromOverflow)) evict.push(g);
  }
  const remaining = excess - fromOverflow;
  if (remaining > 0) {
    for (const g of store.pendingGroups.splice(0, remaining)) evict.push(g);
  }
  if (evict.length > 0) materializeGroups(store, evict);
  normalizePendingActive(store, state);
}

function targetReachableForRecord(
  rec: PendingRecord,
  group: PendingGroup,
  snap: Abs,
  targetObj: object,
  localSourceReach: Map<Abs, PendingViewReachEntry>,
): boolean {
  const cached = rec.reach;
  if (cached !== undefined) return cached.has(targetObj);
  if (patchedPendingGroups.has(group)) {
    return targetReachableFrom(rec, snap, targetObj);
  }
  const source = rec.sourceRef.deref();
  if (source === undefined) {
    return targetReachableFrom(rec, snap, targetObj);
  }
  let entry = localSourceReach.get(source);
  if (entry === undefined || !viewMatchesChildren(snap, entry.children)) {
    const children = collectMutableChildren(snap);
    entry = { children, reach: reachableFromChildren(children) };
    localSourceReach.set(source, entry);
  }
  rec.reach = entry.reach;
  return entry.reach.has(targetObj);
}

function materializeForWrite(store: EvalStore, target: HeapWriteTarget): void {
  const state = pendingStateOf(store);
  if (totalPendingCount(store, state) === 0) return;
  if (store.pendingGroups.length > MAX_PENDING_SNAPSHOT_GROUPS) {
    // Older snapshots stay pending in the overflow list (not eagerly frozen);
    // the active list remains bounded for visible bookkeeping.
    normalizePendingActive(store, state);
    store.pendingPruneAt = Math.max(64, totalPendingCount(store, state) * 2);
    store.writesSinceSnapshotPrune = 0;
  } else if (++store.writesSinceSnapshotPrune >= 64) {
    store.writesSinceSnapshotPrune = 0;
    const before = totalPendingCount(store, state);
    prunePendingGroups(store);
    if (totalPendingCount(store, state) < before) {
      store.pendingPruneAt = Math.max(64, totalPendingCount(store, state) * 2);
    }
  }
  const targetObj = target as object;
  const snapGroup = store.pendingBySnap.get(targetObj);
  if (snapGroup) {
    materializeGroups(store, [snapGroup]);
    return;
  }
  const checkedSeq = state.targetChecked.get(targetObj);
  const maxSeq = state.nextChangeSeq;
  if (checkedSeq !== undefined && checkedSeq >= maxSeq) return;

  // Binary-search the monotonic change log for entries after `checkedSeq`.
  let start = 0;
  if (checkedSeq !== undefined) {
    let lo = 0;
    let hi = state.changeSeqs.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (state.changeSeqs[mid]! <= checkedSeq) lo = mid + 1;
      else hi = mid;
    }
    start = lo;
  }
  const tBirth = heapAllocationSeqOf(targetObj);
  const localSourceReach = new Map<Abs, PendingViewReachEntry>();
  const toFull: PendingGroup[] = [];
  const logGroups = state.changeGroups;
  const logSeqs = state.changeSeqs;
  const logLen = logGroups.length;
  for (let i = start; i < logLen; i++) {
    const g = logGroups[i]!;
    if (state.groupChangeSeq.get(g) !== logSeqs[i]) continue;
    if (!state.pending.has(g)) continue;
    if (tBirth !== undefined && tBirth > g.birthSeq) continue;
    let reachable = false;
    for (const rec of g.records) {
      const snap = rec.snapRef.deref();
      if (!snap) continue;
      if (targetReachableForRecord(rec, g, snap, targetObj, localSourceReach)) {
        reachable = true;
        break;
      }
    }
    if (!reachable) continue;
    const mode = isolateGroupForWrite(g, target as Abs);
    if (mode === "full") toFull.push(g);
    else if (mode === "path") patchedPendingGroups.add(g);
  }
  if (toFull.length > 0) materializeGroups(store, toFull);
  // All groups up to `maxSeq` have now been checked for this target (affected
  // ones were materialized away or path-copied so they no longer reach it).
  state.targetChecked.set(targetObj, maxSeq);
}

/** Materialize every pending lazy snapshot now (explicit checkpoint / before
 * transaction rollback/merge mutates shared targets in place). */
export function materializePendingSnapshots(store: EvalStore = currentEvalStore()): void {
  const state = pendingStateOf(store);
  if (totalPendingCount(store, state) === 0 || store.materializingSnapshots) return;
  runPendingPrune(store);
  const all: PendingGroup[] = [];
  for (const g of store.pendingGroups) all.push(g);
  for (const g of state.overflow) all.push(g);
  materializeGroups(store, all);
}

/**
 * Lazy COW snapshot: shallow view of `a` registered for copy-on-first-write.
 * `memo` is shared across one snapshot batch so aliases keep identity (like
 * `$copy`'s memo). Leaf shapes return themselves. Host non-Abs values pass
 * through unchanged (same fail-closed contract as `$copy`).
 */
export function $snap(a: Abs, memo?: WeakMap<object, Abs>): Abs {
  if (!isAbsLike(a)) return a;
  if (isLeafShape(a.shape.k)) return a;
  const store = currentEvalStore();
  const m = memo ?? new WeakMap<object, Abs>();
  const hit = m.get(a as object);
  if (hit) return hit;
  let group = store.groupByMemo.get(m as object);
  let createdGroup = false;
  if (!group) {
    const state = pendingStateOf(store);
    if (totalPendingCount(store, state) >= store.pendingPruneAt) runPendingPrune(store);
    group = {
      memoRef: new WeakRef(m),
      records: [],
      birthSeq: currentHeapAllocationSeq(),
      isoMemo: new WeakMap(),
      privateNodes: new WeakSet(),
    };
    store.groupByMemo.set(m as object, group);
    store.pendingGroups.push(group);
    createdGroup = true;
  }
  const view = makeSnapshotView(a);
  applyFreshHeapSide(view, captureHeapSide(a));
  m.set(a as object, view);
  group.isoMemo.set(a as object, view);
  group.privateNodes.add(view as object);
  const rec: PendingRecord = { sourceRef: new WeakRef(a), snapRef: new WeakRef(view) };
  group.records.push(rec);
  store.pendingBySnap.set(view as object, group);
  registerPendingGroup(store, group, !createdGroup);
  if (createdGroup) maybeEvictPendingOverflow(store, pendingStateOf(store));
  syncWriteHandler(store);
  return view;
}

// Fork baselines for injected module values: the module table holds process-wide
// singletons whose identity must not be mutated in place by an arm transaction.
// Deep-copy the baseline and mark it so each arm entry deep-copies again (the
// pre-Phase-2 isolation semantics for imported values). The marker set lives on
// the active EvalStore (with module fallback) so it travels with the scope.

/** 对象图是否可达注入模块值（局部包装 `{ a: box }` / 嵌套容器写也须隔离：
 * 只按根本身是否带标记会漏掉包装层，臂写会经共享子对象污染模块图）。只在
 * 根未带标记时走（快照根必须已在 forkMemberRootNames 里，范围受限）。 */
export function absGraphReachesInjected(a: Abs): boolean {
  return graphReachesInjected(a);
}

function graphReachesInjected(a: Abs, targets?: ReadonlyMap<Abs, unknown>): boolean {
  const seen = new Set<object>();
  const stack: Abs[] = [a];
  for (let head = 0; head < stack.length; head++) {
    const cur = stack[head]!;
    if (!isAbsLike(cur)) continue;
    const id = cur as object;
    if (seen.has(id)) continue;
    seen.add(id);
    const hit = targets !== undefined ? targets.has(cur) : isInjectedModuleValue(cur);
    if (hit) return true;
    if (isLeafShape(cur.shape.k)) continue;
    let leafHit = false;
    eachMutableChild(cur, (child) => {
      if (!isAbsLike(child)) return;
      if (isLeafShape(child.shape.k)) {
        if (targets !== undefined ? targets.has(child) : isInjectedModuleValue(child)) {
          leafHit = true;
        }
        return;
      }
      if (!seen.has(child as object)) stack.push(child);
    });
    if (leafHit) return true;
  }
  return false;
}

/** Written injected-module targets for the active export call, if isolation is on. */
export function currentInjectedWriteTargets(): ReadonlyMap<Abs, unknown> | undefined {
  const snapshots = currentEvalStore().injectedSnapshots;
  return snapshots === null ? undefined : snapshots;
}

/**
 * Path-copy every root whose graph reaches a written injected-module target
 * (or any injected node when `targets` is omitted). Only written targets and
 * their ancestor paths are cloned; untouched local subtrees stay shared. A
 * shared clone memo preserves aliases/cycles across all roots, and side tables,
 * readonly metadata and declared-brand identity pairs follow the same
 * shallow-view machinery used by heap transactions.
 *
 * When `markClonedInjected` is on, clones of injected source nodes are
 * shallow-marked as injected so later call-boundary isolation still snapshots
 * and restores writes to this module's isolated post-top-level view.
 */
export function isolateValuesFromInjected(
  roots: readonly Abs[],
  targets?: ReadonlyMap<Abs, unknown>,
  opts?: { markClonedInjected?: boolean },
): Abs[] {
  if (roots.length === 0) return [];
  if (targets !== undefined && targets.size === 0) return roots.slice();
  const isTarget = (a: Abs): boolean =>
    targets !== undefined ? targets.has(a) : isInjectedModuleValue(a);
  const hits = new Map<Abs, boolean>();
  const onPath = new Set<Abs>();
  const clones = new Map<Abs, Abs>();
  const visit = (a: Abs): boolean => {
    if (isLeafShape(a.shape.k)) return isTarget(a);
    const memo = hits.get(a);
    if (memo !== undefined) return memo;
    // Conservative back-edge handling: an in-progress cycle returns true so
    // every cycle member that can loop to an injected node is cloned.
    if (onPath.has(a)) return true;
    onPath.add(a);
    let reach = isTarget(a);
    eachMutableChild(a, (child) => {
      if (!isAbsLike(child)) return;
      if (isLeafShape(child.shape.k)) {
        if (isTarget(child)) reach = true;
        return;
      }
      if (visit(child)) reach = true;
    });
    onPath.delete(a);
    hits.set(a, reach);
    if (reach) {
      const view = makeSnapshotView(a);
      applyFreshHeapSide(view, captureHeapSide(a));
      if (opts?.markClonedInjected === true && isInjectedModuleValue(a)) {
        markInjectedModuleValueShallow(view);
      }
      clones.set(a, view);
    }
    return reach;
  };
  let any = false;
  for (const root of roots) {
    if (!isAbsLike(root) || isLeafShape(root.shape.k)) continue;
    if (visit(root)) any = true;
  }
  if (!any) return roots.slice();
  for (const view of clones.values()) {
    mapViewChildrenOf(view, (child) => {
      if (!isAbsLike(child)) return child;
      return clones.get(child as Abs) ?? child;
    });
  }
  return roots.map((root) => {
    if (!isAbsLike(root)) return root;
    const out = clones.get(root);
    if (out === undefined || out === root) return root;
    if (root.shape.k === "tuple" || root.shape.k === "arr") registerLiveSnapshotCopy(out, root);
    return out;
  });
}

/**
 * Export-boundary result isolation for injected module state. When a result
 * graph reaches module-injected Abs nodes (which are restored in place at the
 * end of the call), only those nodes and their ancestor paths need private
 * copies; untouched local subtrees stay shared instead of deep-copying the
 * entire result graph. Aliases, cycles, side tables, readonly metadata and
 * declared-brand identity pairs are preserved via the same shallow-view
 * machinery used by heap transactions. Returns `root` unchanged when no
 * injected value is reachable.
 */
export function isolateResultFromInjected(
  root: Abs,
  targets?: ReadonlyMap<Abs, unknown>,
): Abs {
  if (!isAbsLike(root) || isLeafShape(root.shape.k)) return root;
  if (targets !== undefined && targets.size === 0) return root;
  return isolateValuesFromInjected([root], targets)[0]!;
}

export function $forkBaseline(a: Abs, memo?: WeakMap<object, Abs>): Abs {
  if (!isAbsLike(a)) return a;
  if (isLeafShape(a.shape.k)) return a;
  if (!isInjectedModuleValue(a) && !graphReachesInjected(a)) return a;
  const store = currentEvalStore();
  const m = memo ?? new WeakMap<object, Abs>();
  const hit = m.get(a as object);
  if (hit) {
    store.injectedForkBaselines.add(hit as object);
    return hit;
  }
  const copy = $copy(a, m);
  store.injectedForkBaselines.add(copy as object);
  return copy;
}

/**
 * Shallow arm copy for union (sum) bindings: clone the sum root and each
 * member root's immediate shape/side tables (recursively through nested sums),
 * sharing deeper children. Sum receivers distribute in-place writes to member
 * containers; leaving them shared would make the heap transaction track/merge
 * huge abstract graphs across nested recursive forks (lodash _baseFlatten).
 */
function shallowArmCopy(a: Abs, memo: WeakMap<object, Abs>): Abs {
  if (!isAbsLike(a) || isLeafShape(a.shape.k)) return a;
  const hit = memo.get(a as object);
  if (hit) return hit;
  const copy = makeSnapshotView(a);
  applyFreshHeapSide(copy, captureHeapSide(a));
  if (a.shape.k === "tuple" || a.shape.k === "arr") registerLiveSnapshotCopy(copy, a);
  memo.set(a as object, copy);
  if (a.shape.k === "sum" && copy.shape.k === "sum") {
    const members = (a.shape as Extract<Shape, { k: "sum" }>).members;
    copy.shape.members = members.map((m) => shallowArmCopy(m, memo));
  }
  return copy;
}

export function $forkArmInit(snap: Abs, memo?: WeakMap<object, Abs>): Abs {
  if (!isAbsLike(snap)) return snap;
  if (isLeafShape(snap.shape.k)) return snap;
  const m = memo ?? new WeakMap<object, Abs>();
  const hit = m.get(snap as object);
  if (hit) return hit;
  if (currentEvalStore().injectedForkBaselines.has(snap as object)) return $copy(snap, m);
  const k = snap.shape.k;
  if (k === "sum") return shallowArmCopy(snap, m);
  return snap;
}

/** Path-copy only nodes in `top.touched` and their ancestors reachable from
 * `root`, sharing untouched subtrees. Preserves aliases/cycles and side tables
 * via a per-arm view cache. */
function buildArmView(root: Abs, top: ArmFrame): Abs {
  const views = (top.snapViews ??= new WeakMap<object, Abs | null>());
  const cached = views.get(root as object);
  if (cached !== undefined) return cached ?? root;
  const touched = top.touched;
  if (touched === null || touched.size === 0) {
    views.set(root as object, null);
    return root;
  }
  const nodes = new Map<Abs, Abs[]>();
  const parents = new Map<Abs, Abs[]>();
  const seen = new Set<object>();
  const stack: Abs[] = [root];
  let anyTouched = false;
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (!isAbsLike(cur) || isLeafShape(cur.shape.k)) continue;
    const id = cur as object;
    if (seen.has(id)) continue;
    seen.add(id);
    if (touched.has(cur)) anyTouched = true;
    const kids: Abs[] = [];
    eachMutableChild(cur, (ch) => {
      if (!isAbsLike(ch) || isLeafShape(ch.shape.k)) return;
      kids.push(ch);
      let ps = parents.get(ch);
      if (!ps) {
        ps = [];
        parents.set(ch, ps);
      }
      ps.push(cur);
      if (!seen.has(ch as object)) stack.push(ch);
    });
    nodes.set(cur, kids);
  }
  if (!anyTouched) {
    for (const n of nodes.keys()) {
      if (views.get(n as object) === undefined) views.set(n as object, null);
    }
    return root;
  }
  const need = new Set<Abs>();
  const q: Abs[] = [];
  for (const n of nodes.keys()) {
    if (touched.has(n as Abs)) {
      need.add(n);
      q.push(n);
    }
  }
  while (q.length > 0) {
    const cur = q.pop()!;
    const ps = parents.get(cur);
    if (!ps) continue;
    for (const p of ps) {
      if (!need.has(p)) {
        need.add(p);
        q.push(p);
      }
    }
  }
  if (!need.has(root)) {
    for (const n of nodes.keys()) {
      if (views.get(n as object) === undefined) views.set(n as object, null);
    }
    return root;
  }
  const created: Abs[] = [];
  for (const n of need) {
    if (views.get(n as object) !== undefined) continue;
    const view = makeSnapshotView(n);
    applyFreshHeapSide(view, captureHeapSide(n));
    views.set(n as object, view);
    created.push(view);
  }
  for (const view of created) {
    mapViewChildrenOf(view, (child) => {
      if (!isAbsLike(child) || isLeafShape(child.shape.k)) return child;
      const v = views.get(child as object);
      if (v !== undefined) return v ?? child;
      views.set(child as object, null);
      return child;
    });
  }
  for (const n of nodes.keys()) {
    if (!need.has(n) && views.get(n as object) === undefined) {
      views.set(n as object, null);
    }
  }
  return views.get(root as object) ?? root;
}

/**
 * Arm-end slot snapshot for fork/switch: path-copy touched descendants and
 * their ancestors when the current arm actually mutated shared heap state,
 * otherwise the value itself. Rebound bindings carry the rebound value directly.
 */
export function $forkArmSnap(a: Abs, baseline: Abs): Abs {
  if (!isAbsLike(a)) return a;
  if (isLeafShape(a.shape.k)) return a;
  const store = currentEvalStore();
  const top = store.armStack[store.armStack.length - 1];
  if (!top || !top.sharedWrites) return a;
  void baseline;
  return buildArmView(a, top);
}

/** Read a snapshot value into live code: if it is a lazy snapshot, materialize
 * its group first so the returned value is a plain Abs with no pending lazy
 * state; callers that need an independent live copy should still `$copy`. */
export function materializeSnapshotValue(a: Abs, store: EvalStore = currentEvalStore()): Abs {
  if (!isAbsLike(a)) return a;
  const g = store.pendingBySnap.get(a as object);
  if (g) materializeGroups(store, [g]);
  return a;
}

/** Runtime helper for codegen: freeze a snapshot value before it is joined into
 * a live binding (so no pending lazy view escapes into mutable user state). */
export function $snapFreeze(a: Abs): Abs {
  return materializeSnapshotValue(a);
}

function cloneSlotRecord<T extends { value: Abs }>(slot: T): T {
  return { ...slot };
}

function cloneSlotsMap(
  slots: Record<string, { value: Abs }>,
  shareLeafSlots: boolean,
): Record<string, { value: Abs }> {
  const out: Record<string, { value: Abs }> = {};
  for (const k of Object.keys(slots)) {
    const src = slots[k]!;
    // Leaf slot records are immutable engine records (only regexp `lastIndex`
    // is mutated in place), so snapshot views can share them like `$copy`.
    const slot =
      shareLeafSlots && k !== "lastIndex" && isLeafShape(src.value.shape.k)
        ? src
        : cloneSlotRecord(src);
    if (k === "__proto__") {
      Object.defineProperty(out, k, {
        value: slot,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } else {
      out[k] = slot;
    }
  }
  return out;
}

function copyOwnSymbolDescriptors(from: object, to: object): void {
  for (const sym of Object.getOwnPropertySymbols(from)) {
    const desc = Object.getOwnPropertyDescriptor(from, sym);
    if (desc) Object.defineProperty(to, sym, desc);
  }
}

/** Clone the target's immediate shape containers while keeping child Abs refs. */
export function cloneImmediateShape(s: Shape): Shape {
  switch (s.k) {
    case "obj": {
      const shape: Extract<Shape, { k: "obj" }> = {
        k: "obj",
        slots: cloneSlotsMap(s.slots, s.open !== true) as typeof s.slots,
      };
      if (s.index) shape.index = { ...s.index };
      if (s.open) shape.open = true;
      if (s.view) shape.view = s.view;
      return shape;
    }
    case "arr": {
      const shape: Extract<Shape, { k: "arr" }> = { k: "arr", element: s.element };
      if (s.readonly === true) shape.readonly = true;
      return shape;
    }
    case "tuple": {
      const shape: Extract<Shape, { k: "tuple" }> = {
        k: "tuple",
        elements: s.elements.slice(),
      };
      if (s.rest) shape.rest = s.rest;
      if (s.holes) shape.holes = s.holes.slice();
      if (s.readonly === true) shape.readonly = true;
      return shape;
    }
    case "fn": {
      const shape: Extract<Shape, { k: "fn" }> = { ...s };
      if (s.params) shape.params = s.params.slice();
      if (s.optionalParams) shape.optionalParams = s.optionalParams.slice();
      if (s.paramTypes) shape.paramTypes = s.paramTypes.slice();
      if (s.overloads) shape.overloads = s.overloads.map((o) => ({ ...o, paramTypes: o.paramTypes.slice() }));
      if (s.slots) shape.slots = cloneSlotsMap(s.slots, true) as typeof s.slots;
      copyOwnSymbolDescriptors(s, shape);
      return shape;
    }
    case "brand": {
      const shape: Extract<Shape, { k: "brand" }> = {
        k: "brand",
        name: s.name,
        shape: s.shape,
      };
      if (s.ctor !== undefined) shape.ctor = s.ctor;
      if (s.tv !== undefined) shape.tv = s.tv;
      if (s.qid !== undefined) shape.qid = s.qid;
      if (s.args) shape.args = s.args.slice();
      return shape;
    }
    case "eff": {
      const shape: Extract<Shape, { k: "eff" }> = { k: "eff", eff: s.eff, inner: s.inner };
      if (s.rejected) shape.rejected = s.rejected;
      if (s.unsettled) shape.unsettled = true;
      return shape;
    }
    case "sum":
      return { k: "sum", members: s.members.slice() };
    default:
      return { ...s };
  }
}

function makeSnapshotView(target: Abs): Abs {
  const shape = cloneImmediateShape(target.shape);
  const view: Abs = {
    shape,
    term: target.term,
    pred: target.pred,
    conf: target.conf,
  };
  if (target.pathNote !== undefined) view.pathNote = target.pathNote;
  if (target.facets !== undefined) view.facets = cloneAbsFacets(target.facets);
  noteHeapBorn(view);
  // Declared-brand identity is keyed by qid/args; a clone is initially equal
  // to the source, so register the identity pair exactly like `$copy` does.
  // A later in-place write on either side then strips its own identity.
  if (shape.k === "brand" && shape.qid !== undefined && target.shape.k === "brand") {
    tagIdentitySubtreePair(target.shape, shape);
  }
  return view;
}

function snapshotTarget(target: Abs): TargetSnapshot {
  const view = makeSnapshotView(target);
  const side = captureHeapSide(target);
  applyFreshHeapSide(view, side);
  return { view, side };
}

function assignRootFrom(target: Abs, snapView: Abs): void {
  const nextShape = cloneImmediateShape(snapView.shape);
  target.shape = nextShape;
  noteHeapShapeBytes(nextShape);
  target.term = snapView.term;
  target.pred = snapView.pred;
  target.conf = snapView.conf;
  if (snapView.pathNote !== undefined) target.pathNote = snapView.pathNote;
  else delete target.pathNote;
  if (snapView.facets !== undefined) target.facets = cloneAbsFacets(snapView.facets);
  else delete target.facets;
}

function restoreTarget(target: Abs, snap: TargetSnapshot): void {
  assignRootFrom(target, snap.view);
  restoreHeapSide(target, snap.side);
}

// Active stores that need the write barrier installed. Multiple stores can be
// live concurrently (interleaved async scopes); the single global handler routes
// each write to the store resolved for the current scope, and is uninstalled
// only once the last active store releases it.
const activeStores = new Set<EvalStore>();

function dispatchHeapWrite(target: HeapWriteTarget): void {
  combinedWriteHandler(currentEvalStore(), target);
}

function refreshWriteHandler(): void {
  setHeapWriteHandler(activeStores.size > 0 ? dispatchHeapWrite : null);
}

setEvalStoreScopeClosedHandler((store) => {
  if (activeStores.delete(store)) refreshWriteHandler();
});

function combinedWriteHandler(store: EvalStore, target: HeapWriteTarget): void {
  if (store.materializingSnapshots) return;
  if (store.pendingGroups.length > 0) materializeForWrite(store, target);
  noteHeapWriteImpl(store, target as Abs);
}

function syncWriteHandler(store: EvalStore): void {
  const active = store.armStack.length > 0 || store.pendingGroups.length > 0;
  if (active) {
    if (!activeStores.has(store)) {
      activeStores.add(store);
      refreshWriteHandler();
    }
    return;
  }
  if (activeStores.delete(store)) refreshWriteHandler();
}

function noteHeapWriteImpl(store: EvalStore, target: Abs, seen?: Set<Abs>): void {
  if (store.armStack.length === 0) return;
  if (!target || typeof target !== "object" || !("shape" in (target as object))) return;
  if (seen?.has(target)) return;
  const birth = heapAllocationSeqOf(target as object);
  for (let i = store.armStack.length - 1; i >= 0; i--) {
    const arm = store.armStack[i]!;
    // Arm-private (born after this fork began): never baseline/rollback/merged.
    if (birth !== undefined && birth > arm.fork.startSeq) continue;
    arm.sharedWrites = true;
    let touched = arm.touched;
    if (touched === null) {
      touched = new Map();
      arm.touched = touched;
    }
    if (!touched.has(target)) {
      touched.set(target, { baseline: snapshotTarget(target) });
    }
  }
  // Brand receivers own their inner Abs (class instance / Arguments / Proxy):
  // writes mutate the inner's slot/shape state through the brand, so track it
  // as its own location before mutation.
  if (target.shape.k === "brand") {
    const inner = target.shape.shape;
    if (inner && inner !== target) {
      const s = seen ?? new Set<Abs>();
      s.add(target);
      noteHeapWriteImpl(store, inner, s);
    }
  }
}

export function beginHeapFork(store: EvalStore = currentEvalStore()): void {
  // B7：极小图快照仍在边界全量物化并移除；其余组保留 pending，写屏障按目标
  // 增量路径复制，避免每次 fork 把大图整图深拷贝（debug@3.2.7 OOM）。
  materializeSmallPendingSnapshots(store);
  const frame: ForkFrame = { startSeq: currentHeapAllocationSeq(), arms: [] };
  store.forkStack.push(frame);
  beginHeapAllocationTracking();
}

export function pushHeapArm(store: EvalStore = currentEvalStore()): void {
  const fork = store.forkStack[store.forkStack.length - 1];
  if (!fork) return;
  const arm: ArmFrame = { fork, touched: null, sharedWrites: false };
  store.armStack.push(arm);
  syncWriteHandler(store);
}

export function heapArmHasSharedWrites(store: EvalStore = currentEvalStore()): boolean {
  const top = store.armStack[store.armStack.length - 1];
  return top ? top.sharedWrites : false;
}

export function popHeapArm(store: EvalStore = currentEvalStore()): void {
  const arm = store.armStack.pop();
  if (!arm) return;
  try {
    materializeSmallPendingSnapshots(store);
    arm.snapViews = undefined;
    if (arm.touched !== null) {
      for (const [target, entry] of arm.touched) {
        entry.after = snapshotTarget(target);
        // B7：只隔离当前目标相关的 pending snapshot（路径复制），不做整图 flush。
        materializeForWrite(store, target);
        restoreTarget(target, entry.baseline);
      }
    }
  } finally {
    arm.snapViews = undefined;
    arm.fork.arms.push(arm);
    syncWriteHandler(store);
  }
}

function mergeForkFrame(store: EvalStore, frame: ForkFrame): void {
  if (frame.arms.length === 0) return;
  const targets = new Set<Abs>();
  for (const arm of frame.arms) {
    if (arm.touched !== null) for (const target of arm.touched.keys()) targets.add(target);
  }
  if (targets.size === 0) return;
  for (const target of targets) {
    let baseline: TargetSnapshot | undefined;
    for (const arm of frame.arms) {
      const entry = arm.touched?.get(target);
      if (entry) {
        baseline = entry.baseline;
        break;
      }
    }
    if (!baseline) continue;
    const views: Abs[] = [];
    const armSide: HeapSideState[][] = [];
    for (const arm of frame.arms) {
      const entry = arm.touched?.get(target);
      if (entry?.after) {
        views.push(entry.after.view);
        armSide.push(entry.after.side);
      } else {
        views.push(baseline.view);
        armSide.push(baseline.side);
      }
    }
    let merged = views[0]!;
    for (let i = 1; i < views.length; i++) merged = joinAbs(merged, views[i]!);
    if (target.shape.k === "fn") merged = mergeFnTargetViews(target, views, merged);
    // B7：合并结果原地写回前，先按目标路径复制 pending snapshot。
    materializeForWrite(store, target);
    assignRootFrom(target, merged);
    applyMergedHeapSide(target, merged, armSide, baseline.side);
    noteInPlaceWrite(target);
  }
}

/**
 * Heap transaction merge for a stable fn Abs target (host function facade /
 * function-expression expando): keep one fn shape and join its slots, marking
 * slots that are absent in some arm optional instead of collapsing the whole
 * target into a sum of function values. Prototype override absent in an arm
 * joins the target's default prototype (not "absent = undefined").
 */
function mergeFnTargetViews(target: Abs, views: Abs[], fallback: Abs): Abs {
  if (!views.every((v) => v.shape.k === "fn")) return fallback;
  const firstShape = views[0]!.shape as Extract<Shape, { k: "fn" }>;
  const keys = new Set<string>();
  for (const v of views) {
    const slots = (v.shape as Extract<Shape, { k: "fn" }>).slots;
    if (slots) for (const k of Object.keys(slots)) keys.add(k);
  }
  if (keys.size === 0) return fallback;
  const defaultProto = target.shape.k === "fn" ? fnProtoOf(target) : undefined;
  const slots: NonNullable<Extract<Shape, { k: "fn" }>["slots"]> = {};
  for (const k of keys) {
    let joined: Abs | undefined;
    let missing = false;
    let optional = false;
    let readonly = true;
    for (const v of views) {
      const sh = v.shape as Extract<Shape, { k: "fn" }>;
      const slot = sh.slots && Object.prototype.hasOwnProperty.call(sh.slots, k) ? sh.slots[k] : undefined;
      if (!slot) {
        missing = true;
        readonly = false;
        continue;
      }
      if (slot.optional) optional = true;
      if (slot.readonly !== true) readonly = false;
      joined = joined === undefined ? slot.value : joinAbs(joined, slot.value);
    }
    if (joined === undefined) continue;
    if (missing) {
      if (k === "prototype") {
        joined = joinAbs(joined, defaultProto ?? fnProtoOf(views[0]!));
      } else {
        optional = true;
      }
    }
    slots[k] = {
      value: joined,
      ...(optional ? { optional: true } : {}),
      ...(readonly ? { readonly: true } : {}),
    };
  }
  const shape = cloneImmediateShape(firstShape) as Extract<Shape, { k: "fn" }>;
  shape.slots = slots;
  let conf = views[0]!.conf;
  for (let i = 1; i < views.length; i++) conf = confJoin(conf, views[i]!.conf);
  const merged: Abs = {
    shape,
    ...(views[0]!.term !== undefined ? { term: views[0]!.term } : {}),
    ...(views[0]!.pred !== undefined ? { pred: views[0]!.pred } : {}),
    conf,
  };
  if (views[0]!.facets !== undefined) merged.facets = cloneAbsFacets(views[0]!.facets);
  if (views[0]!.pathNote !== undefined) merged.pathNote = views[0]!.pathNote;
  noteHeapBorn(merged);
  return merged;
}

export function endHeapFork(store: EvalStore = currentEvalStore()): void {
  const frame = store.forkStack.pop();
  if (!frame) return;
  endHeapAllocationTracking();
  materializeSmallPendingSnapshots(store);
  mergeForkFrame(store, frame);
}

/**
 * 顶层导出调用期间的注入模块值隔离：
 * 依赖模块导出的稳定 Abs 图由多次分析共享；fork 臂事务与普通堆写只负责
 * 本次调用的前后一致性，若把臂终态/普通写留在共享图上，会污染后续函数分析
 * （尤其经别名 / 形参 / 回调传入时，它们不在词法 import 根快照集里）。
 *
 * 在宿主入口最外层用 write observer 记录每个首次被写的注入节点基线快照，
 * 调用结束（含抛错）原地恢复；单次分析内的别名/形参/回调看到同一对象图，
 * 跨分析/跨函数模块表仍回到初始态。嵌套导出调用共享同一外层快照。
 * 隔离状态属于当前 EvalStore；调用方须在对应 collector 作用域内进入。
 */
function observeInjectedWrite(target: HeapWriteTarget): void {
  // Resolve at write time so concurrently active scopes observe only their own
  // store's snapshots (observer registration itself is process-wide).
  const snapshots = currentEvalStore().injectedSnapshots;
  if (snapshots === null) return;
  const a = target as unknown as Abs;
  if (!isAbsLike(a) || !isInjectedModuleValue(a)) return;
  if (snapshots.has(a)) return;
  // 写入发生在 arm 事务 / 普通 `$set` 之前；记录首次写的基线视图。
  snapshots.set(a, snapshotTarget(a));
}

export function runWithInjectedModuleIsolation<T>(
  fn: () => T,
  store: EvalStore = currentEvalStore(),
): T {
  if (store.injectedIsolationDepth > 0) {
    store.injectedIsolationDepth++;
    try {
      return fn();
    } finally {
      store.injectedIsolationDepth--;
    }
  }
  store.injectedIsolationDepth = 1;
  const snapshots = new Map<Abs, TargetSnapshot>();
  store.injectedSnapshots = snapshots;
  const dispose = addHeapWriteObserver(observeInjectedWrite);
  let result: T | undefined;
  try {
    result = fn();
  } finally {
    dispose();
    store.injectedIsolationDepth = 0;
    store.injectedSnapshots = null;
    for (const [target, snap] of snapshots) restoreTarget(target, snap);
  }
  return result as T;
}

export function resetHeapTransactionForTest(store?: EvalStore): void {
  const targets: EvalStore[] = [];
  if (store !== undefined) {
    targets.push(store);
  } else {
    const current = currentEvalStore();
    if (current !== fallbackEvalStore) targets.push(current);
    targets.push(fallbackEvalStore);
  }
  for (const s of targets) {
    pendingStoreStates.delete(s);
    resetEvalStore(s);
    syncWriteHandler(s);
  }
  if (activeStores.size === 0) refreshWriteHandler();
  resetHeapBirthForTest();
}

/**
 * 求值引擎调用点记录：transpile 把 `f(args)` 改成 $callNamed，
 * 分析时可收集 call@ 所需的 AbsCallRecord。
 * 成员缺失诊断见 member-diag.ts（共用，避免循环依赖）。
 */

import type { Abs } from "../abs.ts";
import { abs, litValue, unknown, isAbsLike } from "../abs.ts";
import { DENIED_HOST_GLOBALS, getCapabilityMode } from "../state/capabilities.ts";
import { evalGlobalFn, hostBuiltinCtorName } from "../builtins.ts";
import { mayCoerceThrowOperand, noBody } from "../builtins/shared.ts";
import { isSymbolAbs } from "../builtins/symbol.ts";
import { $call, routeApplyThrows, clearPureMemo, joinThrowsSince } from "./call.ts";
import { callAtFunctionBoundary, asAbsVal } from "../state/runtime-state.ts";
import { $copy } from "./runtime/containers/obj.ts";
import { $snap, materializeSnapshotValue } from "./runtime/heap-transaction.ts";
import { currentEvalStore, type EvalStore, type PendingGroup } from "../state/eval-store.ts";
import { activeEvalRuntimeBudgetCount } from "../state/eval-runtime-budget.ts";
import { runtimeStepBoundary } from "../state/eval-runtime-guard.ts";
import { addHeapWriteObserver, type HeapWriteTarget } from "../state/heap-barrier.ts";
// 环参与方直接 import hooks 叶子（不经 state.ts 再导出）：本模块加载期
// 顶层注册时，state.ts 在环上可能尚未执行到其 re-export 行（与 invoke.ts
// 的 setProtoMethodDispatch 同一加载序事故形态）。hooks 零依赖，恒可用。
import { setHostGlobalFnCall } from "../state/hooks.ts";
import { setHostGlobalCallBridge, snapshotAbs, undefAbs, validateCallableArg } from "../hof.ts";
import { markFreshInstance } from "../key/instance-id.ts";
import { throwPayloadOf, recordMayThrow, errorTypeAbs } from "./may-throw.ts";
import { NudoThrow } from "./nudo-throw.ts";
import { pureFnNameOf, makeAbsApplyResult, getFnImpl } from "../abs-fn.ts";
import {
  MAX_CALL_DEPTH,
  MAX_EVAL_TOTAL_FORKS,
  MAX_SAFE_CALL_DEPTH,
  MAX_TOTAL_CALLS,
  callBudgetKey,
  createCallBudget,
  resetEvalForkBudget,
  resetEvalForkCount,
  noteHostEffectBlocked,
  registerEvalCallBudgetProbe,
  swapAbsCallBudget,
  getAbsCallBudgetStats,
  withSpeculativeEvalObservability,
  runSpeculativeEvalTrial,
  isEvalSummaryEnabled,
  getEvalSummary,
  setEvalSummary,
  clearEvalSummary,
  evalSummaryExactKey,
  evalSummaryDomainKey,
  widenEvalSummaryResult,
  isExactSummaryResult,
  isDomainSummaryResult,
  isPureUserFunction,
  type CallBudget,
} from "../call-budget.ts";
import {
  tagAbsOrigins,
  pushCallLoc,
  popCallLoc,
} from "./member-diag.ts";
import { throwExitsMark, peekThrowExitsSince, tryMarksAls, isNudoThrow, pushThrowExit } from "../state/runtime-state.ts";
import {
  isModuleInit,
  isInjectedModuleValue,
  noteModuleInitCallThrow,
} from "../diagnostics/module-init.ts";
import { throwAbsToKinds } from "../diagnostics/may-throw.ts";
import { clearAllPureMemos, createPureMemo } from "./pure-memo.ts";
import { isHostGlobalFn } from "./host-global-fn.ts";
export { isHostGlobalFn, collectHostGlobalFnEntryNames } from "./host-global-fn.ts";
import {
  createScopedSlot,
  createScopedStateSlot,
  registerCollectorScopeParticipant,
} from "../collector-scope.ts";
import {
  adoptCallArgsToFaces,
  attachContractFaces,
  contractFacesOf,
  presentCallResultFace,
  resolveContractFacesByName,
} from "../contract/contract-face.ts";

export type EvalCallRecord = {
  fnName: string;
  args: Abs[];
  result: Abs;
  callLoc?: { line: number; column: number };
  /** BUG-028：必填——漏设时异常 payload 会被当成功结果
   * （resultAbs=payload、throwsAbs=never，isLeakedCallRecord
   * 的 never+never 拦不住）。5 处 emitter 均已显式设置。 */
  threw: boolean;
  /** 调用方帧深度（0 = 最外层求值帧；递归内层帧 ≥1）。
   *  局部量投影按帧过滤重入记录（与 $nodoPos 同口径）。 */
  depth?: number;
};

/** @nudo:pure 宿主调用结果缓存（$callNamed 路径实例；值基键见 pure-memo.ts） */
const pureCallMemo = createPureMemo();

/**
 * 命名空间静态成员投影（`Object.getOwnPropertyDescriptor` / `Object.defineProperty`
 * 等）在 `runtime/containers/member.ts` 的 `getHostMember` 里以
 * `absFunction([`${ns}.${key}`], { body: noBody, apply: ... })` 构造：单形参名
 * 带 `.` 且没有用户 body（合法 JS 形参名不含 `.` ⇒ 与转译用户函数 / env
 * 声明 / host 桥可无歧义区分）。
 *
 * 这类调用只执行引擎内建语义，没有用户源码体；它们既不是契约/返回后置的
 * 目标函数，也不是 drift / call@ 见证的候选（消费侧按**用户源码函数名**匹配），
 * 记录其 args 没有消费者，却会在对象导出型 bundle 的批量拷贝循环里把大对象图
 * 反复深拷贝（ABS-17：`__getOwnPropDesc(big, key)` 600 次 ≈ 247ms）。
 * 省掉记录/快照不改变执行语义或调用方可见变异；用户函数（含别名/envelope）
 * 与注入函数（非该投影形态）照常记录并保持入参快照独立。
 */
function isCuratedNamespaceProjection(fn: unknown): boolean {
  if (!isAbsLike(fn)) return false;
  const s = (fn as Abs).shape;
  if (s.k !== "fn" || s.params.length !== 1) return false;
  const param = s.params[0];
  if (param === undefined || param.indexOf(".") <= 0) return false;
  const impl = getFnImpl(fn as Abs);
  return impl?.body === noBody && impl.apply !== undefined;
}

/** Call-argument snapshot limit: above this mutable-node count use lazy `$snap`
 *  views instead of eager `$copy` (measured crossover is ~9 nodes for bare
 *  snapshots, but recorded call args also pay batch/observer setup and can be
 *  mutated by the callee, so medium graphs keep the eager copy). */
const LAZY_SNAPSHOT_NODE_LIMIT = 32;
/** 跨作用域仍需保持待处理状态的惰性批次上限（防止旧分析作用域的图长期滞留扫描面）。 */
const MAX_CLOSED_LAZY_BATCHES = 64;

function isLeafShapeKind(k: Abs["shape"]["k"]): boolean {
  return k === "prim" || k === "never" || k === "any" || k === "unknown";
}

function forEachMutableChild(a: Abs, fn: (child: Abs) => void): void {
  const s = a.shape;
  switch (s.k) {
    case "obj": {
      for (const k in s.slots) {
        if (Object.prototype.hasOwnProperty.call(s.slots, k)) fn(s.slots[k]!.value);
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

const lazySizeSeen = new Set<object>();
const lazySizeStack: Abs[] = [];

/** 图是否超过小图阈值（只数可变节点；到阈值即停，不为大图做全图遍历）。 */
function graphExceedsSnapshotLimit(a: Abs): boolean {
  lazySizeSeen.clear();
  lazySizeStack.length = 0;
  lazySizeStack.push(a);
  let count = 0;
  try {
    while (lazySizeStack.length > 0) {
      const cur = lazySizeStack.pop()!;
      if (!isAbsLike(cur) || isLeafShapeKind(cur.shape.k)) continue;
      const id = cur as object;
      if (lazySizeSeen.has(id)) continue;
      lazySizeSeen.add(id);
      if (++count > LAZY_SNAPSHOT_NODE_LIMIT) return true;
      forEachMutableChild(cur, (child) => {
        if (isAbsLike(child) && !isLeafShapeKind(child.shape.k) && !lazySizeSeen.has(child as object)) {
          lazySizeStack.push(child);
        }
      });
    }
    return false;
  } finally {
    lazySizeSeen.clear();
    lazySizeStack.length = 0;
  }
}

type LazySnapshotBatch = {
  store: EvalStore;
  /** Pending snapshot groups collected in this collector scope/store. */
  groups: PendingGroup[];
  groupSeen: WeakSet<object>;
  /** Per-group cached reachability (WeakSet never retains the graph). */
  groupReach: WeakMap<object, WeakSet<object>>;
  reachCached: boolean;
  /** Targets already verified unreachable for the current group population. */
  checkedTargets: WeakSet<object>;
  done: boolean;
  closed: boolean;
  scope: LazySnapshotScope | null;
};

type LazySnapshotScope = {
  store: EvalStore | null;
  batches: Set<LazySnapshotBatch>;
};

const lazySnapshotScopeSlot = createScopedStateSlot<LazySnapshotScope>({
  init: () => ({ store: null, batches: new Set() }),
  initScope: () => ({ store: null, batches: new Set() }),
  publish: (scope) => closeLazySnapshotScope(scope),
});

const lazyBatchesByStore = new Map<EvalStore, Set<LazySnapshotBatch>>();
let closedLazyBatches: LazySnapshotBatch[] = [];
let disposeLazyObserver: (() => void) | undefined;

function removeLazyBatch(batch: LazySnapshotBatch): void {
  if (batch.done) return;
  batch.done = true;
  const scope = batch.scope;
  if (scope !== null) {
    batch.scope = null;
    scope.batches.delete(batch);
  }
  const set = lazyBatchesByStore.get(batch.store);
  if (set !== undefined) {
    set.delete(batch);
    if (set.size === 0) lazyBatchesByStore.delete(batch.store);
  }
  if (lazyBatchesByStore.size === 0 && disposeLazyObserver !== undefined) {
    const dispose = disposeLazyObserver;
    disposeLazyObserver = undefined;
    dispose();
  }
}

function groupHasPendingView(batch: LazySnapshotBatch, group: PendingGroup): boolean {
  const pendingBySnap = batch.store.pendingBySnap;
  for (const rec of group.records) {
    const view = rec.snapRef.deref();
    if (view !== undefined && pendingBySnap.has(view as object)) return true;
  }
  return false;
}

function batchHasPendingView(batch: LazySnapshotBatch): boolean {
  for (const group of batch.groups) {
    if (groupHasPendingView(batch, group)) return true;
  }
  return false;
}

function materializeLazyGroup(batch: LazySnapshotBatch, group: PendingGroup): boolean {
  const pendingBySnap = batch.store.pendingBySnap;
  for (const rec of group.records) {
    const view = rec.snapRef.deref();
    if (view !== undefined && pendingBySnap.has(view as object)) {
      materializeSnapshotValue(view, batch.store);
      return true;
    }
  }
  return false;
}

function materializeLazyBatch(batch: LazySnapshotBatch): void {
  if (batch.done) return;
  for (const group of batch.groups) materializeLazyGroup(batch, group);
  batch.groups.length = 0;
  batch.groupReach = new WeakMap();
  batch.reachCached = false;
  removeLazyBatch(batch);
}

type LazyGroupReach = { found: boolean; reach?: WeakSet<object> };
type LazyViewReach = { children: Abs[]; reach: WeakSet<object> };

function collectMutableChildren(view: Abs): Abs[] {
  const out: Abs[] = [];
  forEachMutableChild(view, (child) => {
    if (isAbsLike(child) && !isLeafShapeKind(child.shape.k)) out.push(child);
  });
  return out;
}

function viewMatchesChildren(view: Abs, children: Abs[]): boolean {
  let i = 0;
  let ok = true;
  forEachMutableChild(view, (child) => {
    if (!ok || !isAbsLike(child) || isLeafShapeKind(child.shape.k)) return;
    if (i >= children.length || children[i] !== child) {
      ok = false;
      return;
    }
    i++;
  });
  return ok && i === children.length;
}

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
    forEachMutableChild(cur, (child) => {
      if (!isAbsLike(child) || isLeafShapeKind(child.shape.k)) return;
      if (seen.has(child as object)) return;
      seen.add(child as object);
      stack.push(child);
    });
  }
  return seen;
}

function viewReachForRecord(
  rec: PendingGroup["records"][number],
  view: Abs,
  localSourceReach: Map<Abs, LazyViewReach>,
): WeakSet<object> {
  const source = rec.sourceRef.deref();
  if (source !== undefined) {
    let entry = localSourceReach.get(source);
    if (entry === undefined || !viewMatchesChildren(view, entry.children)) {
      const children = collectMutableChildren(view);
      entry = { children, reach: reachableFromChildren(children) };
      localSourceReach.set(source, entry);
    }
    return entry.reach;
  }
  const children = collectMutableChildren(view);
  return reachableFromChildren(children);
}

function traverseGroupReach(batch: LazySnapshotBatch, group: PendingGroup): WeakSet<object> {
  const pendingBySnap = batch.store.pendingBySnap;
  const seen = new WeakSet<object>();
  const stack: Abs[] = [];
  for (const rec of group.records) {
    const view = rec.snapRef.deref();
    if (view === undefined || !pendingBySnap.has(view as object)) continue;
    if (!seen.has(view as object)) {
      seen.add(view as object);
      stack.push(view);
    }
  }
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (!isAbsLike(cur) || isLeafShapeKind(cur.shape.k)) continue;
    forEachMutableChild(cur, (child) => {
      if (!isAbsLike(child) || isLeafShapeKind(child.shape.k)) return;
      if (seen.has(child as object)) return;
      seen.add(child as object);
      stack.push(child);
    });
  }
  return seen;
}

/** Reachability of a single pending group (all live pending record views). */
function groupReachesTarget(
  batch: LazySnapshotBatch,
  group: PendingGroup,
  target: HeapWriteTarget,
  localSourceReach: Map<Abs, LazyViewReach>,
): LazyGroupReach {
  const targetObj = target as object;
  const pendingBySnap = batch.store.pendingBySnap;
  let liveRecords = 0;
  let singleReach: WeakSet<object> | undefined;
  for (const rec of group.records) {
    const view = rec.snapRef.deref();
    if (view === undefined || !pendingBySnap.has(view as object)) continue;
    liveRecords++;
    if ((view as object) === targetObj) return { found: true };
    if (isLeafShapeKind(view.shape.k)) continue;
    const reach = viewReachForRecord(rec, view, localSourceReach);
    if (reach.has(targetObj)) return { found: true };
    if (singleReach === undefined) singleReach = reach;
    else if (singleReach !== reach) singleReach = undefined;
  }
  if (liveRecords === 1 && singleReach !== undefined) {
    return { found: false, reach: singleReach };
  }
  return { found: false, reach: traverseGroupReach(batch, group) };
}

/** Process one batch for a cross-store heap write; materializes every group
 * whose pending snapshot graph reaches the target. */
function processLazyBatchWrite(batch: LazySnapshotBatch, target: HeapWriteTarget): void {
  if (batch.done) return;
  const targetObj = target as object;
  if (batch.checkedTargets.has(targetObj)) return;
  const localSourceReach = new Map<Abs, LazyViewReach>();
  const kept: PendingGroup[] = [];
  for (const group of batch.groups) {
    // Cached reachability is the common path after the first few writes: a
    // fresh target is almost never reachable, and checking the cached set is
    // O(1) vs dereferencing every pending WeakRef on every write.
    const cached = batch.groupReach.get(group as object);
    if (cached !== undefined) {
      if (cached.has(targetObj)) {
        materializeLazyGroup(batch, group);
        batch.groupReach.delete(group as object);
        continue;
      }
      kept.push(group);
      continue;
    }
    if (!groupHasPendingView(batch, group)) {
      batch.groupReach.delete(group as object);
      continue;
    }
    const result = groupReachesTarget(batch, group, target, localSourceReach);
    if (result.found) {
      materializeLazyGroup(batch, group);
      batch.groupReach.delete(group as object);
      continue;
    }
    batch.groupReach.set(group as object, result.reach!);
    batch.reachCached = true;
    kept.push(group);
  }
  batch.groups = kept;
  if (kept.length === 0) {
    batch.reachCached = false;
    removeLazyBatch(batch);
    return;
  }
  batch.checkedTargets.add(targetObj);
}

function onLazyHeapWrite(target: HeapWriteTarget): void {
  if (lazyBatchesByStore.size === 0) return;
  const current = currentEvalStore();
  // Fast path: only the active store has lazy batches. Same-store writes are
  // handled by the heap transaction's own write handler; we only need to drop
  // cached cross-store reach sets after a same-store write so later escaped
  // writes observe path-copied private nodes.
  if (lazyBatchesByStore.size === 1 && lazyBatchesByStore.has(current)) {
    const batches = lazyBatchesByStore.get(current)!;
    for (const batch of batches) {
      if (batch.done) continue;
      if (batch.reachCached) {
        batch.groupReach = new WeakMap();
        batch.reachCached = false;
      }
    }
    return;
  }
  for (const [store, batches] of lazyBatchesByStore) {
    if (store === current) {
      for (const batch of batches) {
        if (!batch.done && batch.reachCached) {
          batch.groupReach = new WeakMap();
          batch.reachCached = false;
        }
      }
      continue;
    }
    for (const batch of batches) {
      if (batch.done) {
        batches.delete(batch);
        continue;
      }
      processLazyBatchWrite(batch, target);
    }
    if (batches.size === 0) lazyBatchesByStore.delete(store);
  }
}

function enforceClosedLazyBatchCap(): void {
  const keep: LazySnapshotBatch[] = [];
  for (const batch of closedLazyBatches) {
    if (batch.done) continue;
    if (!batchHasPendingView(batch)) {
      removeLazyBatch(batch);
      continue;
    }
    keep.push(batch);
  }
  const overflow = keep.length - MAX_CLOSED_LAZY_BATCHES;
  if (overflow > 0) {
    for (let i = 0; i < overflow; i++) materializeLazyBatch(keep[i]!);
    keep.splice(0, overflow);
  }
  closedLazyBatches = keep;
}

function closeLazySnapshotScope(scope: LazySnapshotScope): void {
  if (scope.store === null || scope.batches.size === 0) return;
  for (const batch of scope.batches) {
    batch.closed = true;
    if (batch.done) continue;
    if (!batchHasPendingView(batch)) {
      removeLazyBatch(batch);
      continue;
    }
    closedLazyBatches.push(batch);
  }
  scope.batches.clear();
  enforceClosedLazyBatchCap();
}

function createLazySnapshotBatch(store: EvalStore): LazySnapshotBatch {
  const batch: LazySnapshotBatch = {
    store,
    groups: [],
    groupSeen: new WeakSet(),
    groupReach: new WeakMap(),
    reachCached: false,
    checkedTargets: new WeakSet(),
    done: false,
    closed: false,
    scope: null,
  };
  let batches = lazyBatchesByStore.get(store);
  if (batches === undefined) {
    batches = new Set();
    lazyBatchesByStore.set(store, batches);
  }
  batches.add(batch);
  if (disposeLazyObserver === undefined) {
    disposeLazyObserver = addHeapWriteObserver(onLazyHeapWrite);
  }
  const scope = lazySnapshotScopeSlot.get();
  if (scope.store === null) scope.store = store;
  scope.batches.add(batch);
  batch.scope = scope;
  return batch;
}

function activeLazySnapshotBatch(store: EvalStore): LazySnapshotBatch {
  const scope = lazySnapshotScopeSlot.get();
  for (const batch of scope.batches) {
    if (!batch.done && !batch.closed && batch.store === store) return batch;
  }
  return createLazySnapshotBatch(store);
}

/**
 * 入参记录快照：叶子形状不可变、直接共享；小图（≤32 可变节点）保持原样
 * 深拷贝；大图用 `$snap` 惰性 COW 视图（heap transaction 在写入时物化/路径
 * 复制），落出分析作用域后由本模块的堆写观察者在首次跨作用域可达写前冻结，
 * 因此记录始终保留入参态且别名身份（`f(obj, obj)`）不变。
 */
function snapshotCallArgs(args: Abs[]): Abs[] {
  if (args.length === 0) return [];
  let memo: WeakMap<object, Abs> | undefined;
  let store: EvalStore | undefined;
  let batch: LazySnapshotBatch | undefined;
  return args.map((a) => {
    if (!isAbsLike(a)) return a as Abs;
    if (isLeafShapeKind(a.shape.k)) return a;
    if (memo !== undefined) {
      const hit = memo.get(a as object);
      if (hit !== undefined) return hit;
    }
    if (!graphExceedsSnapshotLimit(a)) {
      return $copy(a, memo ??= new WeakMap<object, Abs>());
    }
    const m = memo ??= new WeakMap<object, Abs>();
    const s = store ??= currentEvalStore();
    const view = $snap(a, m);
    const group = s.pendingBySnap.get(view as object);
    if (group !== undefined) {
      group.keepPending = true;
      const b = batch ??= activeLazySnapshotBatch(s);
      if (!b.groupSeen.has(group as object)) {
        b.groupSeen.add(group as object);
        b.groups.push(group);
        // A new group may reach targets previously cached as unreachable.
        if (b.checkedTargets) b.checkedTargets = new WeakSet();
      }
    }
    return view;
  });
}

/** 清空 pure memo（宿主入口 / 会话缓存失效；清**全部**实例——两条调用路径） */
export function clearPureCallMemo(): void {
  clearAllPureMemos();
  clearEvalSummary();
}

/** 调用点 collector（作用域化：runWithCollectorScope 内各分析互不串台；
 *  无作用域 = fallback 模块级单变量，行为同今日） */
const evalCallCollectorSlot = createScopedSlot<
  ((r: EvalCallRecord) => void) | null
>(() => null);
registerCollectorScopeParticipant((body) => evalCallCollectorSlot.runScoped(body));

/** B 赋值记录（与 ast-records.ts AbsAssignRecord 同形；structuralAssignIssues 消费） */
export type EvalAbsAssignRecord = {
  name: string;
  prev: Abs | undefined;
  next: Abs;
  line?: number;
  column?: number;
  conditional?: boolean;
  /** 写目标是函数形参（AbsAssignRecord.paramBinding） */
  paramBinding?: boolean;
  /** 调用方帧深度（0 = 最外层求值帧；与 EvalCallRecord.depth 同口径） */
  depth?: number;
};

/** 赋值记录 collector（作用域化，同 evalCallCollectorSlot） */
const evalAssignCollectorSlot = createScopedSlot<
  ((r: EvalAbsAssignRecord) => void) | null
>(() => null);
registerCollectorScopeParticipant((body) => evalAssignCollectorSlot.runScoped(body));

/** 返回先前 collector，便于嵌套调用 save/restore（禁止 finally 置 null 砸外层） */
export function setEvalAssignCollector(
  collector: ((r: EvalAbsAssignRecord) => void) | null,
): ((r: EvalAbsAssignRecord) => void) | null {
  const prev = evalAssignCollectorSlot.get();
  evalAssignCollectorSlot.set(collector);
  return prev;
}

/** 结构赋值记录（transpile 插桩调用；无收集器时 no-op） */
export function $assignRecord(
  name: string,
  prev: Abs | undefined,
  next: Abs,
  line: number,
  column: number,
  conditional: boolean,
  /** 写目标是函数形参（可选；缺省 false ⇒ 产物逐字不变） */
  paramBinding?: boolean,
): void {
  const evalAssignCollector = evalAssignCollectorSlot.get();
  if (!evalAssignCollector) return;
  try {
    evalAssignCollector({
      name,
      prev,
      next,
      line: line || undefined,
      column: column || undefined,
      conditional,
      ...(paramBinding === true ? { paramBinding: true } : {}),
      // 调用方帧深度（与 EvalCallRecord.depth 同口径——局部量投影按帧过滤）
      depth: evalBudgetSlot.get().budget.depth,
    });
  } catch {
    /* collector 不得打断执行 */
  }
}

/** 顶层绑定表收集 sink（run.ts 每次执行时安装；真实 ESM 路径 no-op；
 *  作用域化，同 evalCallCollectorSlot） */
const bindingSinkSlot = createScopedSlot<Map<string, unknown> | null>(() => null);
registerCollectorScopeParticipant((body) => bindingSinkSlot.runScoped(body));

/** 顶层绑定写回 setter（run.ts 模块求值用：顶层求值写注入模块图后隔离并
 * 重绑模块作用域绑定）；键为当前 sink 表身份，随 sink 释放。 */
const bindingWritersBySink = new WeakMap<
  Map<string, unknown>,
  Map<string, (v: unknown) => void>
>();

/** 模块作用域（含顶层块）绑定访问器：read 取当前值、write 写回模块绑定。 */
export type EvalBindingAccessor = {
  read: () => unknown;
  write: (v: unknown) => void;
};
const bindingAccessorsBySink = new WeakMap<
  Map<string, unknown>,
  EvalBindingAccessor[]
>();

/** 位置级 Abs 记录（hover 重放插桩 `$nodoPos` 消费）：
 * (1-based 行, 0-based 列) → 该位置表达式求值态 Abs */
export type EvalPosRecord = {
  line: number;
  column: number;
  abs: Abs;
};

/** 位置 collector（作用域化，同 evalCallCollectorSlot） */
const evalPosCollectorSlot = createScopedSlot<
  ((r: EvalPosRecord) => void) | null
>(() => null);
registerCollectorScopeParticipant((body) => evalPosCollectorSlot.runScoped(body));

/** 返回先前 collector，便于嵌套调用 save/restore（禁止 finally 置 null 砸外层） */
export function setPosCollector(
  collector: ((r: EvalPosRecord) => void) | null,
): ((r: EvalPosRecord) => void) | null {
  const prev = evalPosCollectorSlot.get();
  evalPosCollectorSlot.set(collector);
  return prev;
}

export function getPosCollector(): ((r: EvalPosRecord) => void) | null {
  return evalPosCollectorSlot.get();
}

/**
 * 位置级 Abs 记录（transpile 插桩调用——`recordPositions` 时
 * Identifier 值读 / 静态成员读包此调用）：把 (行, 列) → Abs
 * 记入活跃 collector 并**原样返回**（语义恒等）；无收集器时
 * 直通（热路径零开销——仅重放开插桩）。
 *
 * 仅记最外层求值帧（evalBudget.depth === 0）：递归函数的内层帧
 * （$callNamed/$new 预算帧）会以重入态重执行同一源码位置——
 * 自递归类型（lazy 自引用契约）下内层帧携带 cycle 截断的
 * opaque unknown，first-wins 记录会以外层正确值被污染为序；
 * 编辑器位置的语义以最外层调用帧（hover 重放的单次入口）为准。
 */
export function $nodoPos(v: Abs, line: number, column: number): Abs {
  const collector = evalPosCollectorSlot.get();
  if (collector && evalBudgetSlot.get().budget.depth === 0) {
    try {
      collector({ line, column, abs: v });
    } catch {
      /* collector 不得打断执行 */
    }
  }
  return v;
}

export function setEvalBindingSink(
  sink: Map<string, unknown> | null,
  writers?: Map<string, (v: unknown) => void> | null,
  accessors?: EvalBindingAccessor[] | null,
): void {
  bindingSinkSlot.set(sink);
  if (sink !== null) {
    if (writers !== undefined) {
      if (writers === null) bindingWritersBySink.delete(sink);
      else bindingWritersBySink.set(sink, writers);
    }
    if (accessors !== undefined) {
      if (accessors === null) bindingAccessorsBySink.delete(sink);
      else bindingAccessorsBySink.set(sink, accessors);
    }
  }
}

/** 模块顶层块/循环作用域绑定访问器登记（无活跃 sink 时 no-op）。 */
export function $recordBindingAccessor(
  read: () => unknown,
  write: (v: unknown) => void,
): void {
  const bindingSink = bindingSinkSlot.get();
  if (!bindingSink) return;
  let accessors = bindingAccessorsBySink.get(bindingSink);
  if (accessors === undefined) {
    accessors = [];
    bindingAccessorsBySink.set(bindingSink, accessors);
  }
  accessors.push({ read, write });
}

/** 顶层绑定记录（transpile 插桩调用；可选写回 setter 供模块求值隔离重绑） */
export function $recordBinding(
  name: string,
  value: unknown,
  write?: (v: unknown) => void,
): void {
  const bindingSink = bindingSinkSlot.get();
  if (!bindingSink) return;
  bindingSink.set(name, value);
  if (typeof write === "function") {
    let writers = bindingWritersBySink.get(bindingSink);
    if (writers === undefined) {
      writers = new Map();
      bindingWritersBySink.set(bindingSink, writers);
    }
    writers.set(name, write);
  }
}

/** evalGlobalFn 覆盖的宿主全局函数名（身份校验后再派发） */
const GLOBAL_FNS = new Set([
  "parseInt",
  "parseFloat",
  "isNaN",
  "isFinite",
  "Number",
  "String",
  "Boolean",
  "Object",
  "Array",
  "eval",
  "Symbol",
  // 原生构造器无 `new` 调用（BigInt / Error 家族 / Map·Set·Promise 等）：
  // 必须走 Abs 分发，禁止裸宿主调用（Abs 实参会炸 internal / 静默假精确）
  "BigInt",
  "Error",
  "TypeError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "URIError",
  "EvalError",
  "AggregateError",
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
  "Promise",
  // Bug 5：URI/escape 族——env 声明 prim.str()→prim.str() 此前被
  // callHostGlobalLiteralOnly 的「抽象实参一律 unknown」兜底遮蔽；登记后
  // evalGlobalFn 折叠字面量、抽象 prim 按 str + may-throw 面分派
  "encodeURI",
  "decodeURI",
  "encodeURIComponent",
  "decodeURIComponent",
  "btoa",
  "atob",
  "escape",
  "unescape",
]);

/**
 * 分析期禁止真实执行的宿主全局（网络 / 定时器 / 调度）：
 * 直接执行会把 Abs 实参喂给原生实现——真实网络 I/O、真实定时器。
 * `fetch(unknownAbs)` 会以 `[object Object]` 发起真请求：同步侧
 * ERR_INVALID_URL / 未处理 rejection 直接崩掉分析进程（nudo check 非零退出）。
 * `new WebSocket(abs)` 同理：构造器真执行会开真实 socket。
 * 命中即 fail-closed（unknown + 截断上报），不执行。$callNamed 与 $new 共用。
 */
// 导出面=漂移探针（__tests__/host-global-drift.test.ts）比对已审计拦截面；
// 拦截行为仍经 neverExecHostName / blockHostSideEffect 消费，不直接遍历。
export const NEVER_EXEC_HOST_FN_NAMES = [
  "fetch",
  "XMLHttpRequest",
  "WebSocket",
  "EventSource",
  "setTimeout",
  "setInterval",
  "setImmediate",
  "queueMicrotask",
  "requestAnimationFrame",
  "requestIdleCallback",
] as const;

/**
 * ABS-12 R12-D：`DENIED_HOST_GLOBALS` 中**函数值**的身份表（懒建）。
 *
 * 显式名单只覆盖已知高危面；本表把「清单里所有 denied 函数」都纳入身份拦截
 * （别名同样命中）。未列名全局由 default-deny 兜住（runtime 对非 Abs 值
 * fail-closed），并由漂移门禁强制先分类。
 */
const deniedHostFnNames = new Map<unknown, string>();
let deniedHostFnTableBuilt = false;
function ensureDeniedHostFnTable(): void {
  if (deniedHostFnTableBuilt) return;
  deniedHostFnTableBuilt = true;
  const g = globalThis as Record<string, unknown>;
  for (const n of DENIED_HOST_GLOBALS) {
    // BUG-093：Node 把 localStorage / sessionStorage 装成 accessor，裸读会触发
    // ExperimentalWarning（stderr 污染，机器契约面要求干净）。身份表只收
    // **函数值**，descriptor 有 get/无 value 时不可能有函数值可登记 ⇒ 跳过。
    const desc = Object.getOwnPropertyDescriptor(g, n);
    if (desc !== undefined && desc.value === undefined) continue;
    const v = desc !== undefined ? desc.value : g[n];
    if (typeof v === "function") deniedHostFnNames.set(v, n);
  }
}

/** 身份校验（含 `const f = fetch` 别名）：命中返回宿主名，否则 null */
export function neverExecHostName(fn: unknown): string | null {
  if (typeof fn !== "function") return null;
  const g = globalThis as Record<string, unknown>;
  for (const n of NEVER_EXEC_HOST_FN_NAMES) {
    if (fn === g[n]) return n;
  }
  // trusted 档保留旧行为（只拦手写高危名单）
  if (getCapabilityMode() !== "strict") return null;
  ensureDeniedHostFnTable();
  return deniedHostFnNames.get(fn) ?? null;
}

/**
 * 守卫宿主副作用（调用与构造共用）：命中名单 → 上报 + 返回 opaque unknown；
 * 未命中 → null，调用方继续正常路径。
 * Bug 30（强转三连）：queueMicrotask 原生同步校验 IsCallable——fail-closed
 * 仍不执行回调，但校验是纯静态的，与原生同口径（setTimeout/fetch 等名单
 * 其余成员原生接受任意首实参，无校验可言，维持纯拦截）。
 */
export function blockHostSideEffect(fn: unknown, args?: Abs[]): Abs | null {
  const hostName = neverExecHostName(fn);
  if (hostName === null) return null;
  if (hostName === "queueMicrotask" && args) {
    validateCallableArg(args[0], "queueMicrotask callback must be callable");
  }
  noteHostEffectBlocked(hostName);
  return abs({ k: "unknown" }, undefined, undefined, "opaque");
}

/** 返回先前 collector，便于嵌套调用 save/restore（禁止 finally 置 null 砸外层） */
/** 成员/方法调用点打点（$invoke 等；无收集器时 no-op）。不进 $callNamed 预算。 */
export function noteEvalCallRecord(r: EvalCallRecord): void {
  const evalCallCollector = evalCallCollectorSlot.get();
  if (!evalCallCollector) return;
  try {
    evalCallCollector(r);
  } catch {
    /* collector 不得打断 */
  }
}

export function setEvalCallCollector(
  collector: ((r: EvalCallRecord) => void) | null,
): ((r: EvalCallRecord) => void) | null {
  const prev = evalCallCollectorSlot.get();
  evalCallCollectorSlot.set(collector);
  return prev;
}

export function getEvalCallCollector(): ((r: EvalCallRecord) => void) | null {
  return evalCallCollectorSlot.get();
}

/**
 * Bug 288：`structuredClone` 的实参**可克隆性**分档。
 *
 * `structuredClone` 是宿主全局里唯一走**结构化克隆算法**（而非 ToString /
 * ToNumber 强转）的纯函数 ⇒「抽象实参 ⇒ 保守 unknown + may TypeError
 * （Symbol coercion）」那条通用兜底对它**不成立**（那条推理只对「对实参
 * 做 ToString / ToNumber」的宿主函数成立：parseInt / Number /
 * decodeURIComponent / btoa …）：
 * - **可克隆形态**（普通对象 / 数组 / Date / Map / Set / RegExp /
 *   ArrayBuffer / TypedArray / 原始值）⇒ 原生**不抛** ⇒ 记抛 = **假红**
 *   （L1/L2 门禁红，而 native 不抛）；抽象实参的结果保留其形状 / 域
 *   （`structuredCloneAbsOf`，BUG-517）；
 * - **不可克隆形态**（函数 / Symbol / WeakMap / WeakSet / WeakRef /
 *   Promise / generator）⇒ 原生抛 **DOMException(DataCloneError)** ⇒
 *   记 `TypeError` = **抛错类型错**（用户写不出 `@nudo:throws
 *   DataCloneError`，契约面无法申报）。
 *
 * 分档只看**实参形态**（禁反模式：Abs 直接进真 JS 函数），不看具体值。
 */
type Cloneability = "cloneable" | "not-cloneable" | "unknown";

/** 不可克隆的品牌（宿主内建：Weak 家族 / Promise / Proxy） */
const NON_CLONEABLE_BRANDS: ReadonlySet<string> = new Set([
  "WeakMap",
  "WeakSet",
  "WeakRef",
  "Promise",
  "Proxy",
]);

/** 可克隆性递归深度阀（自引用结构 ⇒ 判 unknown，不无限递归） */
const CLONEABILITY_MAX_DEPTH = 8;

/**
 * 合档（**必然存在**的槽位 / 元素）：不可克隆 > 未知 > 可克隆。
 * 用于 obj 的自有槽、tuple 的定长元素、brand 的实例槽 —— 这些位置在运行时
 * 必然存在 ⇒ 该位不可克隆 ⇒ 整体**确定**不可克隆。
 */
function mergeCloneability(a: Cloneability, b: Cloneability): Cloneability {
  if (a === "not-cloneable" || b === "not-cloneable") return "not-cloneable";
  if (a === "unknown" || b === "unknown") return "unknown";
  return "cloneable";
}

/**
 * 合档（**可能不存在**的位）：不可克隆降级为「未知」。
 * 用于 sum 的臂、arr 的元素域、obj 的索引槽 —— 这些位在运行时可能不出现
 * （空数组 / 未命中的分支 / 无该键）⇒ 该位不可克隆只是「**可能**抛」。
 */
function mergeMaybeCloneability(a: Cloneability, b: Cloneability): Cloneability {
  if (a === "not-cloneable" || b === "not-cloneable") return "unknown";
  if (a === "unknown" || b === "unknown") return "unknown";
  return "cloneable";
}

/**
 * Abs 实参 ⇒ 结构化克隆可克隆性。
 * - prim（非 symbol）⇒ 可克隆（原始值皆可克隆）
 * - symbol prim / fn / eff（promise·generator）⇒ **不可克隆**（宿主定抛
 *   DataCloneError）
 * - brand ⇒ Weak 家族 / Promise / Proxy 不可克隆；其余（Date / Map / Set /
 *   RegExp / ArrayBuffer / TypedArray / Error 家族 / 用户类）按实例槽分档
 *   （用户类的函数属性不可克隆 ⇒ 记 DataCloneError）
 * - obj / arr / tuple ⇒ 按槽与元素分档（私有字段槽 / symbol 键槽不参与
 *   结构化克隆 ⇒ 不参与分档）
 * - any / unknown ⇒ **未知**（实参本身可能是函数）
 */
function cloneabilityOf(a: Abs, depth = 0): Cloneability {
  if (depth > CLONEABILITY_MAX_DEPTH) return "unknown";
  const s = a.shape;
  switch (s.k) {
    case "never":
      return "cloneable";
    case "prim":
      return s.type === "symbol" ? "not-cloneable" : "cloneable";
    case "fn":
      return "not-cloneable";
    case "eff":
      return "not-cloneable";
    case "any":
    case "unknown":
      return "unknown";
    case "arr":
      // 数组可能为空 ⇒ 元素域不可克隆只是「可能」抛
      return mergeMaybeCloneability(
        "cloneable",
        cloneabilityOf(s.element, depth + 1),
      );
    case "tuple": {
      let v: Cloneability = "cloneable";
      for (const e of s.elements) {
        v = mergeCloneability(v, cloneabilityOf(e, depth + 1));
      }
      if (s.rest) {
        v = mergeMaybeCloneability(v, cloneabilityOf(s.rest, depth + 1));
      }
      return v;
    }
    case "obj": {
      let v: Cloneability = "cloneable";
      for (const slot of Object.values(s.slots ?? {})) {
        // 引擎内部槽（私有字段）/ symbol 键槽不是克隆面 ⇒ 不参与分档
        if (slot.internal || slot.symbolKey) continue;
        v = mergeCloneability(v, cloneabilityOf(slot.value, depth + 1));
      }
      if (s.index) {
        // 索引槽可能不存在 ⇒ 只算「可能」
        v = mergeMaybeCloneability(v, cloneabilityOf(s.index.value, depth + 1));
      }
      return v;
    }
    case "brand": {
      if (NON_CLONEABLE_BRANDS.has(s.name)) return "not-cloneable";
      return cloneabilityOf(s.shape, depth + 1);
    }
    case "sum": {
      // 运行时只命中一个臂 ⇒ 臂不可克隆只是「可能」抛
      let v: Cloneability = "cloneable";
      for (const m of s.members) {
        v = mergeMaybeCloneability(v, cloneabilityOf(m, depth + 1));
      }
      return v;
    }
    default:
      // 新形态兜底：判未知（可能不可克隆）⇒ 记 DataCloneError
      return "unknown";
  }
}

/**
 * BUG-517：确定可克隆的抽象实参 ⇒ 结构化克隆结果的 Abs。
 *
 * 结构化克隆保存被克隆值的形状 / 域（普通对象 / 数组 / Date / Map / Set /
 * RegExp / 原始值等），因此结果沿用实参的 Abs 域；但对象值在原生层是**新
 * 引用**：
 * - 形状经 `snapshotAbs` 深拷贝，后续写副本不再污染实参的槽表（共享可变
 *   容器身份正是引擎区分副本 / 源的地方）；
 * - 非原始值打**新鲜实例**标（`markFreshInstance`）：克隆是新的创建事件，
 *   不得沿用源的实例 id（否则 `===` 会把源与克隆误折 same）。
 * 原始值域（`prim` / `never` / 仅由原始值组成的 `sum`）没有引用身份，
 * 原样沿用。
 */
function structuredCloneAbsOf(a: Abs, depth = 0): Abs {
  if (lacksReferenceIdentity(a, depth)) return a;
  return markFreshInstance(snapshotAbs(a));
}

/** 纯原始值域（prim / never / 仅由它们组成的 sum）：克隆无引用身份可言。 */
function lacksReferenceIdentity(a: Abs, depth = 0): boolean {
  if (depth > CLONEABILITY_MAX_DEPTH) return false;
  const s = a.shape;
  if (s.k === "prim" || s.k === "never") return true;
  return s.k === "sum" && s.members.every((m) => lacksReferenceIdentity(m, depth + 1));
}

/**
 * 实参不做 ToString/ToNumber 的宿主全局（按函数值身份识别，别名同样命中）。
 *
 * Node 的 `clearTimeout` / `clearInterval` / `clearImmediate` 只按句柄查表，
 * 从不读取实参的原始值（node v26 实测：Symbol / 对象 / bigint / null /
 * undefined / `valueOf`·`toString` 抛错的对象全不抛）。
 *
 * 为什么需要这条：兜底 `callHostGlobalLiteralOnly` 的「抽象实参 ⇒ symbol
 * 载体可能 ToString 抛」只对**确实强转实参**的宿主函数成立（parseInt /
 * decodeURIComponent / btoa …）；定时器清除族不做强转，套用该推理会给
 * 「arm + clear」的常见写法发假 `nudo:entry-may-throw`（`--capabilities
 * trusted` 下 exit 1），并把符号实参折成假确定 TypeError。
 */
function isNoCoercionHostFn(fn: unknown): boolean {
  if (typeof fn !== "function") return false;
  const g = globalThis as Record<string, unknown>;
  return fn === g["clearTimeout"] || fn === g["clearInterval"] || fn === g["clearImmediate"];
}

/** 宿主 structuredClone 身份判定（别名 `const f = structuredClone` 也命中） */
function isStructuredCloneHost(fn: unknown): boolean {
  if (typeof fn !== "function") return false;
  return fn === (globalThis as Record<string, unknown>)["structuredClone"];
}

/**
 * Bug 20：宿主全局的字面量实参守卫执行——
 * - 全部实参均为 prim 字面量（含 null/undefined/bigint）→ 转真值执行，
 *   宿主异常（URIError/DOMException/…）折 NudoThrow(throwPayloadOf(e))
 *   进 throws 域；返回值经 litAbsFromJs 诚实转 Abs
 * - 任一抽象/对象实参 → 不喂宿主（禁反模式：Abs 直接进真 JS 函数），
 *   保守 unknown + may TypeError（实参可能是抛异常形态——symbol 载体的
 *   ToString 定抛；与 parseInt/Number 的抽象臂同口径）
 * GLOBAL_FNS 的既有折算（evalGlobalFn）不受影响。
 *
 * Bug 288：`structuredClone` 走结构化克隆算法（**不对实参做 ToString**）⇒
 * 上面那条「symbol 载体 ⇒ may TypeError」的推理对它不成立 ⇒ 单独分档：
 * 可克隆形态**不记抛**（native 也不抛 ⇒ 原口径是假红）；不可克隆形态记
 * **DataCloneError**（宿主 DOMException 的 name，**不是 TypeError**）。
 * BUG-517：单实参且可克隆性确定时，结果保留实参形状 / 域（新对象身份），
 * 不再一律 unknown；可克隆性未知仍记 may-throw DataCloneError + unknown。
 */
function callHostGlobalLiteralOnly(
  name: string,
  fn: (...a: unknown[]) => unknown,
  args: Abs[],
): Abs {
  // 实参**不做 ToString/ToNumber** 的宿主函数：实参形态不构成 throws 面。
  // Node 的定时器清除族完全不读实参（node v26 实测 clearTimeout /
  // clearInterval / clearImmediate 对 Symbol / 对象 / bigint / null /
  // undefined / 抛错 valueOf·toString 的对象全不抛——只按句柄身份查表）
  // ⇒ 抽象实参不是「symbol 载体可能强转抛」，symbol 实参也不是确定 TypeError。
  // 属性路径（`globalThis.clearTimeout`）本来就按 env 声明（brandOf("Timeout")
  // → undef）得到同一结论，这里让裸标识符兜底对齐。
  if (isNoCoercionHostFn(fn)) return undefAbs();
  const jsArgs: unknown[] = [];
  // Bug 288：structuredClone 身份命中 ⇒ 实参按「可克隆性」分档
  const structured = isStructuredCloneHost(fn);
  let cloneVerdict: Cloneability = "cloneable";
  let abstractArg = false;
  for (const a of args) {
    if (isAbsLike(a)) {
      if (structured) {
        // 字面量原始值（string/number/boolean/null/undefined/bigint）⇒ 可克隆
        // ⇒ 照常真执行（宿主返回精确值）
        const lv = litValue(a as Abs);
        if (lv.ok) {
          jsArgs.push(lv.value);
          continue;
        }
        // 抽象实参：Abs 不可喂宿主 ⇒ 不走宿主真执行；throws 面按可克隆性
        // 分档，结果域见下方（可克隆时保留形状 / 域，BUG-517）
        abstractArg = true;
        const v = cloneabilityOf(a as Abs);
        cloneVerdict = mergeCloneability(cloneVerdict, v);
        if (v === "not-cloneable") {
          // 宿主确定抛 DOMException(DataCloneError)——**不是 TypeError**
          throw new NudoThrow(errorTypeAbs("DataCloneError"));
        }
        continue;
      }
      // symbol prim（Symbol() 产物，无 lit 项）：一切 ToString/ToNumber 面
      // 定抛（node 实测 encodeURIComponent/decodeURIComponent/btoa/
      // escape(Symbol()) → TypeError）→ 硬抛，不落保守 may
      if (isSymbolAbs(a as Abs)) throw new NudoThrow(errorTypeAbs("TypeError"));
      const lv = litValue(a as Abs);
      if (!lv.ok) {
        // symbol 载体（any/unknown/obj/fn/brand/sum）→ may TypeError；
        // 抽象 prim（refined string/number）无 symbol 可能 → 不记
        if (mayCoerceThrowOperand(a as Abs)) {
          recordMayThrow({
            kind: "TypeError",
            cause: `${name}(...) host call with abstract argument may throw (Symbol coercion)`,
          });
        }
        return unknown;
      }
      jsArgs.push(lv.value);
    } else {
      jsArgs.push(a); // 裸 JS 值（B run 模块函数实参）——真值直传
    }
  }
  if (structured && abstractArg) {
    // 可克隆性未知 ⇒ 记 DataCloneError（实参本身可能是函数等不可克隆形态），
    // 结果保持 unknown（实参域不足以确定克隆结果）
    if (cloneVerdict === "unknown") {
      recordMayThrow({
        kind: "DataCloneError",
        cause: `${name}(...) host call may throw DataCloneError (argument may not be cloneable)`,
      });
      return unknown;
    }
    // BUG-517：可克隆形态 ⇒ **不记抛**（native 也不抛）。仅**单实参**的抽象
    // 可克隆值建模克隆结果（保留原形状 / 域，新对象身份）；带 options /
    // transfer 列表等多实参调用保持原有保守 unknown（transfer 语义未建模，
    // 不臆造结果）。
    if (args.length === 1) return structuredCloneAbsOf(args[0] as Abs);
    return unknown;
  }
  try {
    return asAbsVal(fn(...jsArgs));
  } catch (e) {
    // 宿主异常折进 throws 域（不裸冒泡——payload 与 class.ts 同约定）
    throw new NudoThrow(throwPayloadOf(e));
  }
}

/**
 * Bug 26：宿主全局函数**值**的一等公民调用桥——被调用位（$callNamed 内层
 * 分派）同款路由，供回调位（callFn / applyCallbackValue）、.call/.apply
 * 接收者位（$invokeInner）、asAbsVal 的 apply 钩子共用：
 * GLOBAL_FNS 名字+身份 → evalGlobalFn；宿主内建构造器身份 → evalGlobalFn；
 * 副作用名单 → fail-closed；其余宿主全局 → callHostGlobalLiteralOnly。
 * 非宿主全局（模块转译函数等）返回 undefined，调用方走原路径。
 */
export function callHostGlobalFn(fn: unknown, args: Abs[]): Abs | undefined {
  if (typeof fn !== "function" || !isHostGlobalFn(fn)) return undefined;
  const name = fn.name || "hostGlobal";
  let g: Abs | undefined;
  if (GLOBAL_FNS.has(name) && fn === (globalThis as Record<string, unknown>)[name]) {
    g = evalGlobalFn(name, args);
  } else {
    const ctorName = hostBuiltinCtorName(fn);
    if (ctorName !== undefined) {
      g = evalGlobalFn(ctorName, args);
    }
  }
  if (g !== undefined) return g;
  const blocked = blockHostSideEffect(fn, args);
  if (blocked !== null) return blocked;
  return callHostGlobalLiteralOnly(name, fn as (...a: unknown[]) => unknown, args);
}

// Bug 26：把桥注入 hof.ts（applyCallbackValue 回调位）与 state.ts
// （asAbsVal 的 apply 钩子）——两文件均为被依赖方，注册式避免反向 import
setHostGlobalCallBridge(callHostGlobalFn);
setHostGlobalFnCall(callHostGlobalFn);

/**
 * 按名调用并记录。
 * loc: [line, column]（1-based line，0-based column，与 Babel 一致）
 * argLocs: 与 args 对齐的实参字面量源位置（provenance；无 loc 用 null）
 */
// --- eval 调用预算 -----------------------------------------------------------
// 命名调用（transpile 的 $callNamed 是 B run 全部标识符调用的派发点）此前无
// 预算：直接自递归/互递归裸奔原生 JS 递归 → 栈溢出，RangeError 被
// callTranspiledExportFull 兜底静默吞成 unknown+partial（假结果）。预算：
// 深度 64 / 总调用 20k / cycle（同 name+arg 指纹）→ 截断 opaque。
// 状态机住在 call-budget.ts（与 A 路径同一实现），本模块只是第二个实例；
// 会话/观测两轴语义见 createCallBudget 注释。

/** B 命名调用深度上限——与 A 路径同值（@nudo:budget 可逐函数抬高） */
export const MAX_EVAL_CALL_DEPTH = MAX_CALL_DEPTH;
/** B 命名调用总调用上限——与 A 路径同值（递归×循环×分支展开的规模阀） */
export const MAX_EVAL_TOTAL_CALLS = MAX_TOTAL_CALLS;

/** B 路径预算实例（session 重置/观测累计由状态机区分；分析作用域隔离）。
 *  作用域初值继承作用域外当前生效上限（withEvalBudgetOverride 包裹宿主入口
 *  的场景），计数/观测累计按作用域重新开始；作用域结束终态写回 fallback
 *  （作用域外 stats 读取保持单次分析语义）。显式试算实例（delegate）原样
 *  带入嵌套作用域——否则试算体里新开的作用域会 shadow 掉它。 */
type EvalBudgetState = { budget: CallBudget; delegate: boolean };
function freshEvalBudgetState(limits: { maxDepth: number; maxCalls: number }): EvalBudgetState {
  return { budget: createCallBudget(limits), delegate: false };
}
const evalBudgetSlot = createScopedStateSlot<EvalBudgetState>({
  init: () =>
    freshEvalBudgetState({
      maxDepth: MAX_EVAL_CALL_DEPTH,
      maxCalls: MAX_EVAL_TOTAL_CALLS,
    }),
  initScope: (fallback) =>
    fallback.delegate
      ? { budget: fallback.budget, delegate: true }
      : freshEvalBudgetState(fallback.budget.getLimits()),
});

/** 执行会话嵌套深度：导出桥 re-entry 是被调帧，不是宿主入口 */
const evalBudgetSessionDepthSlot = createScopedStateSlot<number>({
  init: () => 0,
});
type EvalCallIdTable = { ids: WeakMap<object, string>; seq: number };
const evalCallIdsSlot = createScopedStateSlot<EvalCallIdTable>({
  init: () => ({ ids: new WeakMap(), seq: 0 }),
  publish: false,
});

// 探针注册（call-budget 反向 import 破环 → 注册式；本模块加载即生效）。
// 观测累计跨执行会话（check --json 的 budget 块要反映整个宿主入口）。
// 探针是静态注册钩子，本身不持每分析状态；方法读取当前作用域的预算槽。
registerEvalCallBudgetProbe({
  stats: () => evalBudgetSlot.get().budget.stats(),
  resetObservability: () => evalBudgetSlot.get().budget.resetObservability(),
});

function evalStableId(obj: object): string {
  const table = evalCallIdsSlot.get();
  let id = table.ids.get(obj);
  if (id === undefined) {
    id = `#${++table.seq}`;
    table.ids.set(obj, id);
  }
  return id;
}

/** 宿主入口前强制清零（测试 / 显式 API）。执行入口请用 enterEvalCallBudgetSession。 */
export function resetEvalCallBudget(): void {
  evalBudgetSlot.get().budget.reset();
  evalBudgetSessionDepthSlot.set(0);
  // fork 总次数与调用预算同轮生命周期（不跨宿主入口累积）
  resetEvalForkBudget();
  // pure memo 同轮生命周期（宿主入口清零，防长驻进程无界膨胀；
  // clearPureMemo 已清全部实例——两个 clear API 共享同一清理面）
  clearPureMemo();
  clearEvalSummary();
}

/** @nudo:budget：在 run 期间抬高 B 路径 depth/calls 上限；finally 恢复 */
export function withEvalBudgetOverride(
  budget: { depth?: number; calls?: number },
  run: () => void,
): void {
  const currentBudget = evalBudgetSlot.get().budget;
  const prev = currentBudget.getLimits();
  if (typeof budget.depth === "number" && Number.isFinite(budget.depth) && budget.depth >= 1) {
    // BUG-172：同 A 路径——抽象预算不得超过宿主栈安全线。
    currentBudget.setLimits({
      maxDepth: Math.min(Math.floor(budget.depth), MAX_SAFE_CALL_DEPTH),
    });
  }
  if (typeof budget.calls === "number" && Number.isFinite(budget.calls) && budget.calls >= 1) {
    currentBudget.setLimits({ maxCalls: Math.floor(budget.calls) });
  }
  try {
    run();
  } finally {
    evalBudgetSlot.get().budget.setLimits(prev);
  }
}

/**
 * BUG-248：自递归函数在 B（求值）路径上的**有界试算**。
 *
 * 自递归的风险不是「递归」本身：结构投影递归（`staticName(node.object)`）
 * 在 lazy 模板深度处被环检测收住，几层即收敛，产物远精确于解释面。风险在
 * 抽象实参的 term 逐层**变形**（`bin(n-1)`）⇒ 环检测键永不重复 ⇒ 展开只
 * 受 depth/calls 封顶，而每层分支的 term 成员数随层数**指数**增长
 * （`bin(n-1)+bin(n-2)` 第 d 层 ~2^d 成员）⇒ 预算生效之前堆先爆。
 *
 * 判据因此是**动态**的：换一次性预算实例（depth/calls 收紧）跑一遍，只有
 * 「没撞预算」的试算才算收敛；撞 depth/calls ⇒ `budgetTruncated`，调用方
 * 回落到「不评估」（即 BUG-248 的 fail-closed，签名仍是 unknown + L2 证据）。
 *
 * 试算可能被丢弃 ⇒ 观测必须可回滚：截断观测与 fork 计数由
 * withSpeculativeEvalObservability 隔离；一次性预算实例天然不污染共享
 * 预算状态机；被丢弃时连 pure memo 一并清账（低预算下写入的记忆化结果
 * 比真实求值更宽，留着就是陈旧值）。
 *
 * 但「这次求值被预算截断」这个**事实**必须回到宿主预算面（否则宿主面
 * 只看到旁证的 cycle ⇒ health 与 check 对同一文件给出不同归因，见函数体
 * 末的重新记账）：回滚的是试算的**内部阈值与计数**，不是「撞了预算」这件事。
 */
export function runEvalCallBudgetTrial<R>(
  limits: { depth: number; calls: number },
  body: () => R,
): { result: R; budgetTruncated: boolean } {
  const outerBudget = evalBudgetSlot.get();
  const outerSessionDepth = evalBudgetSessionDepthSlot.get();
  const trial = createCallBudget({ maxDepth: limits.depth, maxCalls: limits.calls });
  evalBudgetSlot.set({ budget: trial, delegate: true });
  evalBudgetSessionDepthSlot.set(0);
  let result!: R;
  let budgetTruncated = false;
  let budgetReason: "depth" | "calls" | undefined;
  try {
    result = withSpeculativeEvalObservability(body);
    const reasons = trial.stats().reasons;
    budgetTruncated = reasons.includes("depth") || reasons.includes("calls");
    // 守卫顺序 = cycle → depth → calls ⇒ depth 先于 calls ⇒ 两者同报时取 depth
    budgetReason = reasons.includes("depth")
      ? "depth"
      : reasons.includes("calls")
        ? "calls"
        : undefined;
  } finally {
    evalBudgetSlot.set(outerBudget);
    evalBudgetSessionDepthSlot.set(outerSessionDepth);
  }
  if (budgetTruncated) {
    // **重新记账**（根因修复）：试算是**探针**——结果被丢弃 ⇒ 调用方回落
    // fail-closed ⇒「这次求值被预算截断」正是结果变 unknown 的原因，必须
    // 回到宿主**预算面**（budget 块 / 上屏归因）。
    //
    // 不做这一步的后果（#health-budget 单一实现）：宿主面只看到旁证的
    // cycle（探针把 depth 吞了）⇒ health 报「call cycle — not a budget
    // limit」，而同一文件 check 面报「eval depth 64/64」⇒ 两面口径分裂，
    // 且把「抬 @nudo:budget 有效」误报成「抬预算也解不开的环」。
    //
    // 计数口径：**宿主实例的生效上限**（试算的内部阈值不上屏——它既不是
    // 宿主预算，也不是用户能调的旋钮；@nudo:budget 覆盖期间取覆盖值）。
    // 诊断面（cycle vs 预算，#158）**不**动：归因由真正跑那条求值的路径
    // 上报，探针撞的是探针阈值、不是用户的预算。
    if (budgetReason) outerBudget.budget.noteTruncation(budgetReason);
    clearPureMemo();
  }
  return { result, budgetTruncated };
}

/**
 * **观测整体回滚**的同步试算（调用方：fn-return-trial.ts 的值通道返回位
 * 试算——调用是合成的，源码里没有这个调用点，被丢弃时函数值保持原样）。
 *
 * 与 {@link runEvalCallBudgetTrial} 的分工：那边撞预算 = 这次求值被放弃的
 * 原因，「被截断」这个事实必须回到宿主预算面；这边的试算只是**旁证**，
 * 宿主的诊断 / budget 块都不得知道它跑过 ⇒ A、B 两个预算实例都换成一次性
 * 实例（默认上限，调用方可传更紧的试算上限），共享观测面由
 * {@link runSpeculativeEvalTrial} 与 A 实例恢复函数回滚：fork / loop / union
 * 截断按**本次试算**自己是否撞限判断（宿主此前已 latch 的截断不影响），
 * 并**不向宿主预算面重新记账**。返回的 `truncated` 只用于调用方的那一个
 * 决定（截断 ⇒ 不采纳结果），不进任何报告。
 *
 * **只接受同步 body**：A 实例是模块级可变全局（见 swapAbsCallBudget），
 * swap 到 restore 之间一旦让出事件循环，交错进来的另一条分析就会用到这次
 * 试算的一次性实例。body 抛出（含 NudoThrow）原样上抛，两个实例与观测面
 * 照样还原。
 *
 * 截断的试算连带清 pure memo（口径同 runEvalCallBudgetTrial）：被截断的
 * 内层调用会把宽于真实求值的结果记进 memo，留着就是陈旧值。
 */
export function runWithIsolatedCallBudget<R>(
  body: () => R,
  limits: { maxDepth?: number; maxCalls?: number; maxForks?: number } = {},
): { result: R; truncated: boolean } {
  const outerBudget = evalBudgetSlot.get();
  const outerSessionDepth = evalBudgetSessionDepthSlot.get();
  const maxDepth = limits.maxDepth ?? MAX_CALL_DEPTH;
  const maxCalls = limits.maxCalls ?? MAX_TOTAL_CALLS;
  const maxForks = limits.maxForks ?? MAX_EVAL_TOTAL_FORKS;
  const restoreAbsBudget = swapAbsCallBudget(createCallBudget({ maxDepth, maxCalls }));
  evalBudgetSlot.set({
    budget: createCallBudget({ maxDepth, maxCalls }),
    delegate: true,
  });
  evalBudgetSessionDepthSlot.set(0);
  let result!: R;
  let callTruncated = false;
  let truncated = false;
  try {
    const trial = runSpeculativeEvalTrial(maxForks, () => {
      const out = body();
      const st = getAbsCallBudgetStats();
      // 两个一次性调用预算实例的旗标由实例自己维护（宿主此前截断不影响）；
      // fork/loop/union 由 runSpeculativeEvalTrial 隔离出**本次试算**的轴旗标
      callTruncated = st.callTruncated || st.evalCallTruncated;
      return out;
    });
    result = trial.result;
    truncated =
      callTruncated ||
      trial.truncated.fork ||
      trial.truncated.loop ||
      trial.truncated.union;
  } finally {
    evalBudgetSlot.set(outerBudget);
    evalBudgetSessionDepthSlot.set(outerSessionDepth);
    restoreAbsBudget();
  }
  if (truncated) clearPureMemo();
  return { result, truncated };
}

/**
 * 进入执行会话。最外层才重置预算；嵌套（导出桥 $call → apply →
 * callTranspiledExportFull）必须继承外层深度/cycle 键/totalCalls，否则
 * 外层帧被抹掉，$callNamed 的 evalExitCall 再把 depth 打成负数。
 */
export function enterEvalCallBudgetSession(): void {
  if (evalBudgetSessionDepthSlot.get() === 0) {
    evalBudgetSlot.get().budget.resetSession();
    // 只清 fork 预算计数（新会话拿满额度）；截断旗标/观测累计 latch 到
    // 宿主入口（#158：stats 不得与已上报诊断矛盾）
    resetEvalForkCount();
  }
  evalBudgetSessionDepthSlot.set(evalBudgetSessionDepthSlot.get() + 1);
}

/** 退出执行会话。禁止把 sessionDepth 留在负数。 */
export function exitEvalCallBudgetSession(): void {
  const depth = evalBudgetSessionDepthSlot.get();
  if (depth > 0) evalBudgetSessionDepthSlot.set(depth - 1);
}

/** 预算快照（测试/诊断：断言嵌套期间 depth/keys 不被清空、depth 不为负） */
export function getEvalCallBudgetState(): {
  depth: number;
  totalCalls: number;
  activeKeys: number;
  sessionDepth: number;
} {
  return {
    ...evalBudgetSlot.get().budget.getState(),
    sessionDepth: evalBudgetSessionDepthSlot.get(),
  };
}

/** 截断结果：unknown#opaque——预算截断，不触发 unknown-inference
 *  （$new 宿主函数 [[Construct]] 共用，Bug 16） */
export function evalTruncatedAbs(): Abs {
  return abs({ k: "unknown" }, undefined, undefined, "opaque");
}

function evalCallBudgetKey(name: string, fn: unknown, args: Abs[]): string {
  // 实参可能是裸 JS 值（B run 里模块函数作实参传的就是 JS 函数）——统一走
  // call-budget 的防御化键（不得裸读 shape）
  const id = fn && typeof fn === "object" ? evalStableId(fn) : "prim";
  return callBudgetKey(name, id, args);
}

/** B 摘要可用性前置：默认预算（@nudo:budget/试算不参与摘要，保持既有归因） */
function evalSummaryBudgetActive(): boolean {
  if (!isEvalSummaryEnabled()) return false;
  const st = evalBudgetSlot.get();
  if (st.delegate) return false;
  const lim = st.budget.getLimits();
  return lim.maxDepth === MAX_EVAL_CALL_DEPTH && lim.maxCalls === MAX_EVAL_TOTAL_CALLS;
}

/** 资格已判定为 active 后：当前预算下同 key 是否未被 cycle/depth/calls 拦截 */
function evalSummaryBudgetReady(key: string, active: boolean): boolean {
  if (!active) return false;
  return evalBudgetSlot.get().budget.wouldTruncate(key) === undefined;
}

type NamedEvalSummaryPlan = { key: string; kind: "exact" | "domain" };
type NamedSummaryEligibility = { name: string; eligible: boolean };

/** 命名摘要资格缓存：按 fn 对象缓存 toString/自调用/纯白名单判定结果 */
const namedSummaryEligibilityCache = new WeakMap<object, NamedSummaryEligibility>();

function isNamedSummaryEligible(fn: Function, name: string): boolean {
  const cached = namedSummaryEligibilityCache.get(fn);
  if (cached !== undefined && cached.name === name) return cached.eligible;
  let eligible = false;
  let src = "";
  try {
    src = Function.prototype.toString.call(fn);
  } catch {
    namedSummaryEligibilityCache.set(fn, { name, eligible: false });
    return false;
  }
  if (src.includes(`$callNamed(${JSON.stringify(name)}`) && isPureUserFunction(fn)) {
    eligible = true;
  }
  namedSummaryEligibilityCache.set(fn, { name, eligible });
  return eligible;
}

/**
 * 命名调用（$callNamed 用户 JS 函数）的递归摘要计划：
 * 仅自递归且通过转译产物纯白名单的函数；键优先值基精确键，否则抽象原语
 * 参数域键；都不可判 → undefined（走既有预算路径）。
 */
function namedEvalSummaryPlan(
  name: string,
  fn: unknown,
  args: Abs[],
): NamedEvalSummaryPlan | undefined {
  if (typeof fn !== "function") return undefined;
  if ((fn as { name?: string }).name !== name) return undefined;
  if (!isNamedSummaryEligible(fn, name)) return undefined;
  const id = evalStableId(fn as object);
  const exact = evalSummaryExactKey(id, args);
  if (exact !== undefined) return { key: exact, kind: "exact" };
  const domain = evalSummaryDomainKey(id, args);
  if (domain !== undefined) return { key: domain, kind: "domain" };
  return undefined;
}

function storeNamedEvalSummary(plan: NamedEvalSummaryPlan, result: Abs): void {
  if (!evalSummaryBudgetActive()) return;
  if (plan.kind === "exact") {
    if (isExactSummaryResult(result)) setEvalSummary(plan.key, result);
  } else if (isDomainSummaryResult(result)) {
    const widened = widenEvalSummaryResult(result);
    if (widened !== undefined) setEvalSummary(plan.key, widened);
  }
}

/** 进入命名调用：cycle/超限 → 不执行，返回 opaque（并上报截断）。
 *  $new 的宿主函数 [[Construct]] 体执行共用（Bug 16，递归构造深度守卫）。
 *  归因（#158）：cycle=同 name+arg 指纹已在栈上（预算抬不动），先于
 *  depth/calls 判定——与守卫的短路顺序一致。 */
export function evalEnterCall(name: string, fn: unknown, args: Abs[]): { ok: boolean; key?: string } {
  const key = evalCallBudgetKey(name, fn, args);
  if (evalBudgetSlot.get().budget.enter(key, name) !== undefined) return { ok: false };
  return { ok: true, key };
}

/** 热路径版本：直接返回预算实例（失败 undefined），省掉结果对象与退出时
 *  再查一次作用域槽；调用方 finally 里 `budget.exit()` 配对。 */
export function evalEnterCallBudget(name: string, fn: unknown, args: Abs[]): CallBudget | undefined {
  const key = evalCallBudgetKey(name, fn, args);
  const budget = evalBudgetSlot.get().budget;
  if (budget.enter(key, name) !== undefined) return undefined;
  return budget;
}

export function evalExitCall(): void {
  evalBudgetSlot.get().budget.exit();
}

export function $callNamed(
  name: string,
  fn: unknown,
  args: Abs[],
  loc?: [number, number],
  argLocs?: Array<[number, number] | null | undefined>,
): Abs {
  if (activeEvalRuntimeBudgetCount !== 0) runtimeStepBoundary();
  // #123 fix B：同文件 callee 的契约面——按名 resolver（checkSource 安装，
  // 对被分析文件自身的同名契约）优先（每次分析现解析，不滞留），对象注册
  // 兜底；命中后回写对象注册，同对象别名调用点（`const g = f`）后续直接命中。
  // 跨模块桥接走 bindImport wrapper → $call（wrapper 无面，桥接 Abs 在 $call 消费）。
  const faces = resolveContractFacesByName(name) ?? contractFacesOf(fn);
  const fnObj = fn && (typeof fn === "object" || typeof fn === "function")
    ? (fn as object)
    : undefined;
  if (faces && fnObj) attachContractFaces(fnObj, faces);
  const execArgs = faces ? adoptCallArgsToFaces(args, faces) : args;
  // @nudo:pure：宿主 JS 函数 / Abs 上的 `_memoize` 标记 → 同实参命中缓存。
  // 键取采用后实参（与执行一致）：面存在与否改变执行世界，键随之区分。
  const pureName = pureFnNameOf(fn);
  const memoEntry = pureName ? pureCallMemo.keyOf(fn, execArgs) : undefined;
  if (memoEntry) {
    const hit = pureCallMemo.get(memoEntry);
    if (hit !== undefined) {
      const routed = routeApplyThrows(hit.abs, hit.throws);
      return faces ? presentCallResultFace(routed, faces) : routed;
    }
  }
  let result: Abs = unknown;
  let threw = false;
  let throwMark = -1;
  if (memoEntry) throwMark = throwExitsMark();
  if (argLocs && argLocs.length > 0) {
    tagAbsOrigins(args, argLocs);
  }
  // D1：调用前快照实参——mutator（pop/push）会就地改写，记录必须是入参态。
  // 同一次调用共享身份图 memo：`f(obj, obj)` 的两个实参保持别名。
  //
  // 快照**只为调用点记录服务**（finally 里喂 evalCallCollector）。collector
  // 在分析边界安装（check.ts 的求值窗口 / 测试），调用进行中不会出现/消失，
  // 因此在入参取 store：无 collector 的调用（实测 91%）不必深拷贝实参——
  // fork-copy 剖析：该快照此前占整图拷贝量的 34%（11.1M 节点）。
  const skipRecord = isCuratedNamespaceProjection(fn) && faces === undefined;
  const collectorAtEntry = evalCallCollectorSlot.get();
  let argsSnapshot: Abs[] | undefined =
    collectorAtEntry && !skipRecord ? snapshotCallArgs(args) : undefined;
  if (loc) pushCallLoc(loc);
  try {
    if (typeof fn === "function") {
      // 宿主全局函数（Number/String/parseInt…）：按身份识别，路由到 Abs builtin 表。
      // 直接调用会把 Abs 喂给真 JS 函数（Number(absObj) → NaN）——静默错误。
      // 原生构造器（BigInt/Error/Map…）同样禁止裸调：BigInt(absObj) 炸
      // "Cannot convert [object Object] to a BigInt"，AggregateError(absArr) 炸
      // "object is not iterable"。GLOBAL_FNS 按名匹配不够（别名 `const f = BigInt`），
      // 补 hostBuiltinCtorName 身份兜底。
      let g: Abs | undefined;
      if (GLOBAL_FNS.has(name) && fn === (globalThis as Record<string, unknown>)[name]) {
        g = evalGlobalFn(name, args);
      } else {
        const ctorName = hostBuiltinCtorName(fn);
        if (ctorName !== undefined) {
          g = evalGlobalFn(ctorName, args);
        }
      }
      const blockedHost = g === undefined ? blockHostSideEffect(fn, args) : null;
      if (g !== undefined) {
        result = g;
      } else if (blockedHost !== null) {
        result = blockedHost;
      } else if (isHostGlobalFn(fn)) {
        // Bug 20：未进 Abs 表的宿主全局——字面量实参守卫执行（宿主异常折
        // NudoThrow）；抽象实参保守 unknown + may。见 callHostGlobalLiteralOnly。
        result = callHostGlobalLiteralOnly(name, fn as (...a: unknown[]) => unknown, args);
      } else {
        const summaryActive = evalSummaryBudgetActive();
        const plan = summaryActive
          ? namedEvalSummaryPlan(name, fn, execArgs)
          : undefined;
        const budgetKey = plan ? evalCallBudgetKey(name, fn, execArgs) : undefined;
        const summaryReady = plan !== undefined && budgetKey !== undefined
          ? evalSummaryBudgetReady(budgetKey, summaryActive)
          : false;
        const hit = summaryReady && plan ? getEvalSummary(plan.key) : undefined;
        if (hit !== undefined) {
          result = hit;
        } else {
          const budget = evalEnterCallBudget(name, fn, execArgs);
          if (!budget) {
            result = evalTruncatedAbs();
          } else {
            if (summaryReady) throwMark = throwExitsMark();
            try {
              // 嵌套 求值引擎函数：调用边界收 NudoReturn，不得污染 caller。
              // #123：执行实参 = 契约面采用后（仅无信息位被声明面替换）。
              result = callAtFunctionBoundary(() => (fn as (...a: Abs[]) => Abs)(...execArgs));
              if (
                summaryReady &&
                plan &&
                peekThrowExitsSince(throwMark).length === 0
              ) {
                storeNamedEvalSummary(plan, result);
              }
            } finally {
              budget.exit();
            }
          }
        }
      }
    } else if (isAbsLike(fn)) {
      // Abs fn 分支同口径预算（编译递归经 $call 会绕到此处——cycle/深度守卫）
      const budget = evalEnterCallBudget(name, fn, execArgs);
      if (!budget) {
        result = evalTruncatedAbs();
      } else {
        try {
          // #123：execArgs 已按名 resolver 采用；$call 内对象面路径幂等
          result = $call(fn as Abs, execArgs);
        } finally {
          budget.exit();
        }
      }
    }
  } catch (e) {
    threw = true;
    // 模块初始化期（根 / 依赖模块体的顶层）**直调注入模块表的函数**抛出：
    // 环境相关（见 ../diagnostics/module-init.ts）——被调方可能只是需要引擎没建模的
    // 运行时环境（`describe()` 里 `runner` 尚由 runner 生命周期赋值）。吸收：
    // 结果折 unknown、载荷进 throw 出口、记一条 warning 面；否则照常上抛。
    // 用户 try 帧内不吸收（那是用户 catch 的路径；模块体顶层无帧 ⇒ 该守卫
    // 只在被调方体内的 try 上生效）。
    if (
      isModuleInit() &&
      isNudoThrow(e) &&
      isInjectedModuleValue(fn) &&
      (tryMarksAls.getStore()?.length ?? 0) === 0
    ) {
      const cause = throwAbsToKinds(e.absValue).join(" | ") || "Error";
      noteModuleInitCallThrow({
        name,
        ...(loc ? { line: loc[0], column: loc[1] } : {}),
        cause,
      });
      pushThrowExit(e.absValue);
      result = unknown;
      threw = false;
    } else {
      // 抛出载荷进 record：与 class.ts 同约定——threw 时 result 位承载抛出 Abs
      //（桥 callRecordFromAbsCall 据此填 throwsAbs），不得留初值 unknown。
      result = throwPayloadOf(e);
      throw e;
    }
  } finally {
    if (loc) popCallLoc();
    if (memoEntry && !threw) {
      // 捕获本帧新增 throws 面（body/apply 路径的 pushThrowExit 已入帧）；
      // 命中时 routeApplyThrows 重放（只缓存 abs 会在命中时假「不抛」）。
      pureCallMemo.set(memoEntry, makeAbsApplyResult(result, joinThrowsSince(throwMark)));
    }
    const evalCallCollector = evalCallCollectorSlot.get();
    if (evalCallCollector && !skipRecord) {
      // 入参无 collector、返回前却出现了（跨分析边界重入；本仓无此形态）
      // ⇒ 补一次快照，保持记录字段恒为 Abs[]。
      argsSnapshot ??= snapshotCallArgs(args);
      try {
        evalCallCollector({
          fnName: name,
          args: argsSnapshot,
          result,
          callLoc: loc ? { line: loc[0], column: loc[1] } : undefined,
          threw,
          // 调用方帧深度（evalEnterCall 已弹栈后记录）：0 = 最外层
          // 求值帧。递归内层帧的重入记录与顶层帧同 callLoc——局部量
          // 投影（collectEnclosingFnLocals）按帧过滤，与 $nodoPos 同口径。
          depth: evalBudgetSlot.get().budget.depth,
        });
      } catch {
        /* collector 不得打断 */
      }
    }
  }
  // #123：返回位呈现声明面（字面量等已满足契约的推断面保留；threw 路径
  // 在上方 catch re-throw，不经过此处）
  return faces ? presentCallResultFace(result, faces) : result;
}

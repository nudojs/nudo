/**
 * Iterator/generator fork transaction (P0 soundness, leaf module).
 *
 * Forks/switch arms run sequentially over the same shared Abs iterator objects
 * whose cursor/closure state lives in JavaScript closures and WeakMap side
 * tables (not in the mutable Abs shape the heap transaction snapshots). This
 * module gives those iterators a capture/restore/merge protocol hooked into
 * the same arm lifecycle as `heap-transaction`:
 *
 *   beginIterFork()
 *     pushIterArm(); ... noteIterTouch(iter) before every cursor mutation ...
 *     popIterArm();  // capture arm after-state, restore baseline for sibling
 *   endIterFork()    // identical arm states stay exact; divergence converts
 *                    // the iterator to a conservative joined state
 *
 * Freshness: iterators born after a frame's start allocation sequence are
 * arm-private and never rolled back/merged for that frame (same rule as the
 * heap transaction). Copies (`$copy` / `snapshotAbs`) share the same state
 * record so restoring/merging the shared closure state reaches all aliases.
 */
import type { Abs } from "../abs.ts";
import { currentEvalStore, fallbackEvalStore } from "./eval-store.ts";
import { HEAP_SIDE_ABSENT, registerHeapSideCodec } from "./heap-side-tables.ts";
import {
  beginHeapAllocationTracking,
  currentHeapAllocationSeq,
  endHeapAllocationTracking,
  heapAllocationSeqOf,
} from "./heap-birth.ts";

export interface IterForkHooks {
  /** Capture a deep snapshot of the iterator's observable cursor state. */
  capture(): unknown;
  /** Install a previously captured state (must not alias mutable live containers). */
  restore(state: unknown): void;
  /** Structural/deep equality between two captured states. */
  equal(a: unknown, b: unknown): boolean;
  /**
   * Merge divergent arm states into a conservative state. Must install the
   * merged state into the iterator closures and return its snapshot.
   */
  merge(states: unknown[], baseline: unknown): unknown;
  /** Optional restorability check (e.g. host-generator live cursor can't rewind). */
  canRestore?(state: unknown): boolean;
  /** Optional opaque metadata for consumption accessors (`matchIterElements` etc). */
  opaqueInfo?(state: unknown): { diverged: boolean; el?: Abs } | undefined;
  /** Static uncapturable iterator (true host-generator suspension). */
  irreversible?: boolean;
  /** Install conservative opaque behavior immediately (irreversible path). */
  failClosed?(): void;
}

interface IterRecord {
  hooks: IterForkHooks;
  birth: number | undefined;
  diverged: boolean;
  opaqueEl: Abs | undefined;
}

interface ArmEntry {
  baseline?: unknown;
  after?: unknown;
  unrecordable?: boolean;
}

interface IterArm {
  fork: IterForkFrame;
  /** Lazy: most fork arms touch no registered iterator. */
  touched: Map<IterRecord, ArmEntry> | null;
  /** Arm left abruptly. Return arms still carry escaped values (e.g. returned
   * iterators) whose final state must merge; throw/loop arms do not reach the
   * post-fork continuation. */
  exitKind?: "ret" | "throw" | "loop";
}

interface IterForkFrame {
  startSeq: number;
  arms: IterArm[];
}

const recordByAbs = new WeakMap<object, IterRecord>();

/** Per-store iterator fork stacks for the current collector scope. */
function currentIterForkStack(): IterForkFrame[] {
  return currentEvalStore().iterForkStack as IterForkFrame[];
}

function currentIterArmStack(): IterArm[] {
  return currentEvalStore().iterArmStack as IterArm[];
}

function syncRecord(rec: IterRecord, state: unknown): void {
  const info = rec.hooks.opaqueInfo?.(state);
  if (info) {
    rec.diverged = info.diverged;
    rec.opaqueEl = info.el;
  } else {
    rec.diverged = false;
    rec.opaqueEl = undefined;
  }
}

/** Register fork hooks for an iterator Abs (idempotent for same hooks). */
export function registerIterForkState(val: Abs, hooks: IterForkHooks): void {
  const obj = val as object;
  const old = recordByAbs.get(obj);
  if (old && old.hooks === hooks) return;
  const rec: IterRecord = {
    hooks,
    birth: heapAllocationSeqOf(obj),
    diverged: false,
    opaqueEl: undefined,
  };
  // Preserve the earliest birth when a triggered generator shell adopts the
  // fresh eager body object (the shell existed before the fork frame).
  if (old && old.birth !== undefined && (rec.birth === undefined || old.birth < rec.birth)) {
    rec.birth = old.birth;
  }
  recordByAbs.set(obj, rec);
}

/** True when `val` already has an iterator fork-state registration. */
export function hasIterForkState(val: Abs | undefined): boolean {
  return val !== undefined && recordByAbs.has(val as object);
}

/** Copy the shared state registration from `src` to an alias/copy `dst`. */
export function copyIterForkState(src: Abs, dst: Abs): void {
  const rec = recordByAbs.get(src as object);
  if (rec) recordByAbs.set(dst as object, rec);
}

/**
 * Deferred generator body merge: the shell (baseline) now points at the fresh
 * protocol closures/state. Rebase the fresh state's birth to the shell's
 * original birth so the arm transaction tracks/restores it, and map the shell
 * identity to the same record. The heap side codec snapshots/restores the
 * shell's mapping at arm pop (its baseline shell record).
 */
export function adoptIterForkState(shell: Abs, fresh: Abs): void {
  const shellRec = recordByAbs.get(shell as object);
  const freshRec = recordByAbs.get(fresh as object);
  if (freshRec && shellRec) {
    if (shellRec.birth === undefined) {
      // Shell existed before allocation tracking (normal pre-fork lifetime):
      // the fresh body state must be treated as shared baseline too.
      freshRec.birth = undefined;
    } else if (freshRec.birth === undefined || shellRec.birth < freshRec.birth) {
      freshRec.birth = shellRec.birth;
    }
  }
  if (freshRec) recordByAbs.set(shell as object, freshRec);
  else if (shellRec) recordByAbs.set(fresh as object, shellRec);
}

function failClosedRecord(rec: IterRecord): void {
  if (!rec.diverged || !rec.hooks.irreversible) {
    rec.hooks.failClosed?.();
  }
  rec.diverged = true;
  const st = rec.hooks.capture();
  const info = rec.hooks.opaqueInfo?.(st);
  if (info) {
    rec.diverged = info.diverged;
    if (info.el !== undefined) rec.opaqueEl = info.el;
  }
}

/**
 * Called immediately BEFORE any iterator cursor/protocol mutation. Records
 * the pre-arm baseline in every enclosing active arm (first touch only).
 */
export function noteIterTouch(val: Abs | undefined): void {
  const armStack = currentIterArmStack();
  if (!val || armStack.length === 0) return;
  const rec = recordByAbs.get(val as object);
  if (!rec) return;
  if (rec.hooks.irreversible) {
    if (!rec.diverged) failClosedRecord(rec);
    for (let i = armStack.length - 1; i >= 0; i--) {
      const arm = armStack[i]!;
      if (rec.birth !== undefined && rec.birth > arm.fork.startSeq) continue;
      const touched = (arm.touched ??= new Map());
      if (!touched.has(rec)) touched.set(rec, { unrecordable: true });
    }
    return;
  }
  for (let i = armStack.length - 1; i >= 0; i--) {
    const arm = armStack[i]!;
    if (rec.birth !== undefined && rec.birth > arm.fork.startSeq) continue;
    const touched = (arm.touched ??= new Map());
    if (touched.has(rec)) continue;
    const baseline = rec.hooks.capture();
    if (rec.hooks.canRestore && !rec.hooks.canRestore(baseline)) {
      touched.set(rec, { unrecordable: true });
      failClosedRecord(rec);
      continue;
    }
    touched.set(rec, { baseline });
    syncRecord(rec, baseline);
  }
}

export function beginIterFork(): void {
  // Arm-private allocation tracking mirrors the heap transaction; nested with
  // beginHeapFork is fine (trackingDepth is incremented twice).
  beginHeapAllocationTracking();
  currentIterForkStack().push({ startSeq: currentHeapAllocationSeq(), arms: [] });
}

export function pushIterArm(): void {
  const forkStack = currentIterForkStack();
  const fork = forkStack[forkStack.length - 1];
  if (!fork) return;
  currentIterArmStack().push({ fork, touched: null });
}

export function popIterArm(): void {
  const arm = currentIterArmStack().pop();
  if (!arm) return;
  if (arm.touched !== null) {
    for (const [rec, entry] of arm.touched) {
      if (entry.unrecordable || rec.hooks.irreversible) {
        entry.after = rec.hooks.capture();
        continue;
      }
      entry.after = rec.hooks.capture();
      try {
        rec.hooks.restore(entry.baseline);
        syncRecord(rec, entry.baseline);
      } catch (e) {
        // Restore must not mask the arm result; fail closed conservatively.
        failClosedRecord(rec);
        throw e;
      }
    }
  }
  arm.fork.arms.push(arm);
}

/** Mark the currently executing arm as non-fall-through (throw/ret/loop). */
export function markIterArmTerminated(kind: "ret" | "throw" | "loop" = "throw"): void {
  const armStack = currentIterArmStack();
  const arm = armStack[armStack.length - 1];
  if (arm && !arm.exitKind) arm.exitKind = kind;
}

export function endIterFork(): void {
  const frame = currentIterForkStack().pop();
  if (!frame) return;
  endHeapAllocationTracking();
  if (frame.arms.length === 0) return;
  const records = new Set<IterRecord>();
  for (const arm of frame.arms) {
    if (arm.touched !== null) for (const rec of arm.touched.keys()) records.add(rec);
  }
  if (records.size === 0) return;
  // Merge older (source) states before newer wrappers so wrapper hooks can
  // query an already-merged child opaque element domain if needed.
  const ordered = [...records].sort((a, b) => (a.birth ?? -1) - (b.birth ?? -1));
  // Include return arms: an escaping iterator returned by a ret arm shares
  // its closure state with the fall-through alias (copied via copyEscapedForkArm)
  // and must observe the merged arm states. Throw/loop arms are excluded so
  // they cannot dilute continuation behavior (catch/all-throw paths).
  const continuingArms = frame.arms.filter(
    (arm) => arm.exitKind !== "throw" && arm.exitKind !== "loop",
  );
  for (const rec of ordered) {
    const allEntries = frame.arms.map((arm) => arm.touched?.get(rec));
    let baseline: unknown;
    let hasBaseline = false;
    let irreversible = rec.hooks.irreversible;
    for (const e of allEntries) {
      if (e?.unrecordable) irreversible = true;
      if (e && Object.prototype.hasOwnProperty.call(e, "baseline")) {
        baseline = e.baseline;
        hasBaseline = true;
      }
    }
    if (irreversible) {
      const st = rec.hooks.capture();
      syncRecord(rec, st);
      rec.diverged = true;
      continue;
    }
    if (!hasBaseline) continue;
    if (continuingArms.length === 0) {
      rec.hooks.restore(baseline);
      syncRecord(rec, baseline);
      continue;
    }
    const states: unknown[] = [];
    for (const arm of continuingArms) {
      const e = arm.touched?.get(rec);
      if (e && Object.prototype.hasOwnProperty.call(e, "after")) states.push(e.after);
      else states.push(baseline);
    }
    if (states.length === 0) continue;
    if (states.every((s) => rec.hooks.equal(s, states[0]))) {
      rec.hooks.restore(states[0]);
      syncRecord(rec, states[0]);
    } else {
      const merged = rec.hooks.merge(states, baseline);
      syncRecord(rec, merged);
    }
  }
}

/** Active fork frame tokens (for may-throw effect dedup across arms). */
export function activeIterForkTokens(): readonly object[] {
  return currentIterForkStack();
}

/** True while an iterator fork arm is currently executing. */
export function iterForkArmActive(): boolean {
  return currentIterArmStack().length > 0;
}

/** True when the iterator's record is currently in conservative opaque mode. */
export function isIterForkDiverged(a: Abs | undefined): boolean {
  if (!a) return false;
  return recordByAbs.get(a as object)?.diverged === true;
}

/** Capture another registered iterator's state raw (for coupled wrappers such
 * as lazy iterator helpers that need per-state source cursors). */
export function captureIterStateRaw(a: Abs | undefined): unknown {
  if (!a) return undefined;
  return recordByAbs.get(a as object)?.hooks.capture();
}

/** Install a raw state captured by captureIterStateRaw (or arm snapshots). */
export function restoreIterStateRaw(a: Abs | undefined, raw: unknown): void {
  if (!a || raw === undefined) return;
  const rec = recordByAbs.get(a as object);
  if (!rec) return;
  rec.hooks.restore(raw);
  syncRecord(rec, raw);
}

/** Equality for two raw states of the same registered iterator. */
export function equalIterStateRaw(
  a: Abs | undefined,
  x: unknown,
  y: unknown,
): boolean {
  if (x === y) return true;
  if (!a || x === undefined || y === undefined) return false;
  const rec = recordByAbs.get(a as object);
  return rec ? rec.hooks.equal(x, y) : Object.is(x, y);
}

/** Conservative element domain registered for a diverged iterator. */
export function iterOpaqueElementOf(a: Abs | undefined): Abs | undefined {
  if (!a) return undefined;
  const r = recordByAbs.get(a as object);
  return r?.diverged ? r.opaqueEl : undefined;
}

/** Test-only reset. */
export function resetIterTransactionForTest(): void {
  const current = currentEvalStore();
  current.iterForkStack.length = 0;
  current.iterArmStack.length = 0;
  if (current !== fallbackEvalStore) {
    fallbackEvalStore.iterForkStack.length = 0;
    fallbackEvalStore.iterArmStack.length = 0;
  }
}

// Heap transaction side codec: snapshots/restores the iterator state mapping
// for targets the heap transaction rolls back/merges (e.g. triggered generator
// shells whose protocol slots/side tables are swapped in an arm).
registerHeapSideCodec({
  name: "iter-fork-state",
  capture(target) {
    return recordByAbs.get(target as object) ?? HEAP_SIDE_ABSENT;
  },
  restore(target, state) {
    if (state === HEAP_SIDE_ABSENT || state === undefined) recordByAbs.delete(target as object);
    else recordByAbs.set(target as object, state as IterRecord);
  },
  equal(a, b) {
    return a === b;
  },
  merge(states, baseline) {
    const first = states[0] ?? HEAP_SIDE_ABSENT;
    if (states.every((s) => s === first)) return first;
    for (const s of states) {
      if (s !== baseline && s !== HEAP_SIDE_ABSENT) return s;
    }
    return first;
  },
});

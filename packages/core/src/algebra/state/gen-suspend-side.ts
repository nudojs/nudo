/**
 * Generator suspend timeline side table (leaf).
 *
 * `genSuspendTables` maps a generator Abs to its GenSuspendFrame (outer free
 * binding timeline + hooks + replay cursor). The iter-transaction generator
 * hooks remain authoritative for cursor/env state; this heap side codec
 * captures/restores/merges the table so heap snapshots/rollbacks keep aliases
 * coherent. When the iter transaction managed a frame in the current fork,
 * merge defers to its already-installed state (fail-safe keep-current).
 */
import type { Abs } from "../abs.ts";
import { joinAbs } from "../objects.ts";
import { noteHeapWrite } from "./heap-barrier.ts";
import { HEAP_SIDE_ABSENT, registerHeapSideCodec } from "./heap-side-tables.ts";

export interface GenSuspendHooks {
  /** Capture outer free-write bindings at a suspension point. */
  capture: () => Abs[];
  /** Restore outer free-write bindings from a captured snapshot. */
  restore: (values: Abs[]) => void;
  /**
   * Widen the named outer free-write bindings to `unknown` (conservative
   * over-approximation for catch bodies whose execution cannot be replayed).
   */
  widen?: (names: readonly string[]) => void;
  /** Widen every captured outer free-write binding to `unknown`. */
  widenAll?: () => void;
  /** Captured outer free-write binding names (same order as capture()). */
  names?: readonly string[];
}

export interface GenSuspendFrame {
  hooks: GenSuspendHooks;
  timeline: Abs[][];
  enabled: boolean;
  lastApplied: number;
  /** Pre-body capture of outer bindings (fallback unstarted abrupt exactness). */
  pre?: Abs[];
  /** Ephemeral: set when the iter transaction captured/restored this frame. */
  iterManaged?: boolean;
}

type FrameSideState = {
  hooks: GenSuspendHooks;
  timeline: Abs[][];
  enabled: boolean;
  lastApplied: number;
  pre?: Abs[];
  iterManaged?: boolean;
  /** Original frame object (identity preservation across snapshot views). */
  frame?: GenSuspendFrame;
};

type KeepCurrentSideState = {
  keepCurrent: true;
  frame?: GenSuspendFrame;
};

const genSuspendTables = new WeakMap<object, GenSuspendFrame>();
const frameOwners = new WeakMap<GenSuspendFrame, Abs>();

export function genSuspendFrameOf(g: Abs | object): GenSuspendFrame | undefined {
  return genSuspendTables.get(g as object);
}

/** Install/replace a frame on a generator Abs; fires the write barrier. */
export function installGenSuspendFrame(target: Abs, frame: GenSuspendFrame): void {
  noteHeapWrite(target);
  genSuspendTables.set(target as object, frame);
  frameOwners.set(frame, target);
}

/** Pre-write barrier for in-place frame mutations (timeline/lastApplied). */
export function noteGenSuspendFrameWrite(frame: GenSuspendFrame): void {
  const owner = frameOwners.get(frame);
  if (owner !== undefined) noteHeapWrite(owner);
}

export function markGenSuspendFrameIterManaged(frame: GenSuspendFrame): void {
  frame.iterManaged = true;
}

function cloneTimeline(timeline: readonly Abs[][]): Abs[][] {
  return timeline.map((row) => row.slice());
}

function captureState(frame: GenSuspendFrame): FrameSideState {
  return {
    hooks: frame.hooks,
    timeline: cloneTimeline(frame.timeline),
    enabled: frame.enabled,
    lastApplied: frame.lastApplied,
    ...(frame.pre !== undefined ? { pre: frame.pre.slice() } : {}),
    ...(frame.iterManaged === true ? { iterManaged: true } : {}),
    frame,
  };
}

function asState(raw: unknown): FrameSideState | undefined {
  if (raw === HEAP_SIDE_ABSENT || raw === undefined || raw === null) return undefined;
  if ((raw as { keepCurrent?: boolean }).keepCurrent === true) return undefined;
  return raw as FrameSideState;
}

function isKeepCurrent(raw: unknown): raw is KeepCurrentSideState {
  return (
    raw !== null &&
    typeof raw === "object" &&
    (raw as KeepCurrentSideState).keepCurrent === true
  );
}

function sameTimeline(a: readonly Abs[][], b: readonly Abs[][]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const ra = a[i]!;
    const rb = b[i]!;
    if (ra.length !== rb.length) return false;
    for (let j = 0; j < ra.length; j++) if (ra[j] !== rb[j]) return false;
  }
  return true;
}

function sameRow(a: readonly Abs[] | undefined, b: readonly Abs[] | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function sameState(a: FrameSideState, b: FrameSideState): boolean {
  return (
    a.hooks === b.hooks &&
    a.enabled === b.enabled &&
    a.lastApplied === b.lastApplied &&
    sameRow(a.pre, b.pre) &&
    sameTimeline(a.timeline, b.timeline)
  );
}

/** Conservative timeline merge: per suspension index/slot join across arms. */
function mergeTimelines(timelines: Abs[][][]): Abs[][] {
  let maxLen = 0;
  for (const t of timelines) if (t.length > maxLen) maxLen = t.length;
  const out: Abs[][] = [];
  for (let i = 0; i < maxLen; i++) {
    const rows: Abs[][] = [];
    for (const t of timelines) {
      if (i < t.length) rows.push(t[i]!);
    }
    let maxCols = 0;
    for (const r of rows) if (r.length > maxCols) maxCols = r.length;
    const row: Abs[] = [];
    for (let j = 0; j < maxCols; j++) {
      let acc: Abs | undefined;
      for (const r of rows) {
        if (j >= r.length) continue;
        const v = r[j]!;
        if (acc === undefined) acc = v;
        else if (acc !== v) acc = joinAbs(acc, v);
      }
      if (acc !== undefined) row.push(acc);
    }
    out.push(row);
  }
  return out;
}

function freshFrameFromState(state: FrameSideState): GenSuspendFrame {
  return {
    hooks: state.hooks,
    timeline: [],
    enabled: state.enabled,
    lastApplied: state.lastApplied,
    ...(state.pre !== undefined ? { pre: state.pre.slice() } : {}),
  };
}

/** A captured frame may be reused in place only by its owning Abs. Snapshot
 * views and copies must get their own frame wrapper so restoring/merging a
 * view never retargets the owner of the live generator's frame. */
function reusableFrame(
  target: Abs,
  state: FrameSideState,
  existing: GenSuspendFrame | undefined,
): GenSuspendFrame | undefined {
  if (existing !== undefined) return existing;
  if (state.frame === undefined) return undefined;
  const owner = frameOwners.get(state.frame);
  return owner === undefined || owner === target ? state.frame : undefined;
}

function restoreFrame(target: Abs, state: FrameSideState): void {
  const obj = target as object;
  const existing = genSuspendTables.get(obj);
  const frame =
    reusableFrame(target, state, existing) ?? freshFrameFromState(state);
  if (existing !== undefined && existing !== frame) frameOwners.delete(existing);
  frame.hooks = state.hooks;
  frame.timeline = cloneTimeline(state.timeline);
  frame.enabled = state.enabled;
  frame.lastApplied = state.lastApplied;
  if (state.pre !== undefined) frame.pre = state.pre.slice();
  else delete frame.pre;
  frame.iterManaged = state.iterManaged === true;
  genSuspendTables.set(obj, frame);
  frameOwners.set(frame, target);
}

registerHeapSideCodec({
  name: "gen-suspend-tables",
  capture(target) {
    const frame = genSuspendTables.get(target as object);
    if (frame === undefined) return HEAP_SIDE_ABSENT;
    return captureState(frame);
  },
  restore(target, raw) {
    const obj = target as object;
    if (isKeepCurrent(raw)) {
      let frame = genSuspendTables.get(obj);
      if (frame === undefined && raw.frame !== undefined) {
        const owner = frameOwners.get(raw.frame);
        frame =
          owner === undefined || owner === target
            ? raw.frame
            : {
                hooks: raw.frame.hooks,
                timeline: cloneTimeline(raw.frame.timeline),
                enabled: raw.frame.enabled,
                lastApplied: raw.frame.lastApplied,
                ...(raw.frame.pre !== undefined ? { pre: raw.frame.pre.slice() } : {}),
                ...(raw.frame.iterManaged === true ? { iterManaged: true } : {}),
              };
        genSuspendTables.set(obj, frame);
        frameOwners.set(frame, target);
      }
      return;
    }
    if (raw === HEAP_SIDE_ABSENT || raw === undefined) {
      const old = genSuspendTables.get(obj);
      if (old !== undefined) frameOwners.delete(old);
      genSuspendTables.delete(obj);
      return;
    }
    const state = asState(raw);
    if (state === undefined) {
      const old = genSuspendTables.get(obj);
      if (old !== undefined) frameOwners.delete(old);
      genSuspendTables.delete(obj);
      return;
    }
    restoreFrame(target, state);
  },
  equal(a, b) {
    const sa = asState(a);
    const sb = asState(b);
    if (sa === undefined || sb === undefined) return sa === sb;
    return sameState(sa, sb);
  },
  merge(states, baseline) {
    const present: FrameSideState[] = [];
    let allPresent = true;
    for (const raw of states) {
      const s = asState(raw);
      if (s === undefined) {
        allPresent = false;
        continue;
      }
      present.push(s);
    }
    if (present.length === 0) return HEAP_SIDE_ABSENT;
    const base = asState(baseline);
    // Existing iter-transaction generator hooks are authoritative for cursor
    // and outer-binding replay; keep whatever frame state they installed.
    if (present.some((s) => s.iterManaged === true) || base?.iterManaged === true) {
      const frame =
        present.find((s) => s.iterManaged === true && s.frame !== undefined)?.frame ??
        present.find((s) => s.frame !== undefined)?.frame ??
        base?.frame;
      return { keepCurrent: true, ...(frame !== undefined ? { frame } : {}) } satisfies KeepCurrentSideState;
    }
    if (allPresent && present.every((s) => sameState(s, present[0]!))) {
      return present[0]!;
    }
    let hooks = present[0]!.hooks;
    let hooksSame = true;
    for (const s of present) {
      if (s.hooks !== hooks) hooksSame = false;
    }
    if (!hooksSame && base !== undefined) hooks = base.hooks;
    const enabled =
      allPresent &&
      hooksSame &&
      present.every((s) => s.enabled) &&
      present.every((s) => s.lastApplied === present[0]!.lastApplied) &&
      present.every((s) => sameTimeline(s.timeline, present[0]!.timeline));
    const timeline = mergeTimelines(present.map((s) => s.timeline));
    let lastApplied = 0;
    for (const s of present) if (s.lastApplied > lastApplied) lastApplied = s.lastApplied;
    const frame = present.find((s) => s.frame !== undefined)?.frame ?? base?.frame;
    const preOut = present.every((s) => s.pre !== undefined && sameRow(s.pre, present[0]!.pre))
      ? present[0]!.pre!.slice()
      : undefined;
    return {
      hooks,
      timeline,
      enabled,
      lastApplied,
      ...(preOut !== undefined ? { pre: preOut } : {}),
      ...(frame !== undefined ? { frame } : {}),
    } satisfies FrameSideState;
  },
});

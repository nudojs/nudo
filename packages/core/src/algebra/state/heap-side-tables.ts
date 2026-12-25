/**
 * Side-table codec registry for the heap transaction (leaf).
 *
 * Side-table owners register snapshot/restore codecs at module load; keys are
 * Abs object identity (WeakMap/WeakSet/symbol properties). The transaction
 * creates snapshot views carrying the same side metadata so existing joinAbs /
 * class / fn-impl semantics can read them, and restores/merges target state
 * without importing side-table modules (avoiding cycles).
 */
import type { Abs } from "../abs.ts";

export const HEAP_SIDE_ABSENT: unique symbol = Symbol("nudo:heap-side-absent");

export type HeapSideState = unknown;

export type HeapSideCodec = {
  name: string;
  /** Capture target side state; return HEAP_SIDE_ABSENT if none. */
  capture(target: Abs): HeapSideState;
  /** Install captured state onto target (restore must deep-clone mutable containers). */
  restore(target: Abs, state: HeapSideState): void;
  /**
   * True: always sync target from capture(mergedAbs), even when absent
   * (e.g. accessors whose merged presence is decided by joinAbs).
   */
  fromMergedAlways?: boolean;
  /** Optional fallback merge when mergedAbs does not carry this table. */
  merge?(states: HeapSideState[], baseline: HeapSideState, merged: Abs): HeapSideState;
  /** Optional deep equality used by default merge. */
  equal?(a: HeapSideState, b: HeapSideState): boolean;
};

const codecs: HeapSideCodec[] = [];
/** Shared empty capture result for nodes with no registered side-table state. */
const NO_HEAP_SIDE: HeapSideState[] = [];

export function registerHeapSideCodec(codec: HeapSideCodec): void {
  codecs.push(codec);
}

/**
 * Capture all registered side state for `target`. The result array is only
 * allocated when at least one codec reports state; the common no-side-state
 * node returns a shared empty array so snapshot creation / path-copy does not
 * pay per-node array allocation for absent tables.
 */
export function captureHeapSide(target: Abs): HeapSideState[] {
  let out: HeapSideState[] | undefined;
  for (let i = 0; i < codecs.length; i++) {
    const state = codecs[i]!.capture(target);
    if (state !== HEAP_SIDE_ABSENT) {
      if (out === undefined) {
        out = new Array<HeapSideState>(codecs.length);
        out.fill(HEAP_SIDE_ABSENT);
      }
      out[i] = state;
    }
  }
  return out ?? NO_HEAP_SIDE;
}

/** Restore an existing target: absent entries must clear stale side state. */
export function restoreHeapSide(target: Abs, states: HeapSideState[]): void {
  for (let i = 0; i < codecs.length; i++) {
    codecs[i]!.restore(target, states[i] ?? HEAP_SIDE_ABSENT);
  }
}

/**
 * Apply captured state to a freshly-created snapshot view. A fresh view has no
 * pre-existing side state, so absent entries need no cleanup pass; only codecs
 * that actually captured state run (none when `states` is the empty sentinel).
 */
export function applyFreshHeapSide(target: Abs, states: HeapSideState[]): void {
  if (states.length === 0) return;
  for (let i = 0; i < codecs.length; i++) {
    const state = states[i];
    if (state === undefined || state === HEAP_SIDE_ABSENT) continue;
    codecs[i]!.restore(target, state);
  }
}

export function applyMergedHeapSide(
  target: Abs,
  merged: Abs,
  armStates: HeapSideState[][],
  baseline: HeapSideState[],
): void {
  for (let i = 0; i < codecs.length; i++) {
    const codec = codecs[i]!;
    if (codec.fromMergedAlways) {
      codec.restore(target, codec.capture(merged));
      continue;
    }
    const states = armStates.map((s) => s[i] ?? HEAP_SIDE_ABSENT);
    let out: HeapSideState;
    if (codec.merge) {
      out = codec.merge(states, baseline[i] ?? HEAP_SIDE_ABSENT, merged);
    } else if (codec.equal) {
      out = states.every((s) => codec.equal!(s, states[0])) ? states[0]! : (baseline[i] ?? HEAP_SIDE_ABSENT);
    } else {
      out = states.every((s) => Object.is(s, states[0])) ? states[0]! : (baseline[i] ?? HEAP_SIDE_ABSENT);
    }
    codec.restore(target, out);
  }
}

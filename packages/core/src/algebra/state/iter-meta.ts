/**
 * Iterator metadata side tables (leaf module).
 *
 * Owns the static metadata previously kept private in builtins/error/iterator.ts
 * so both iterator construction and $copy / snapshotAbs can migrate it and the
 * heap transaction can snapshot/restore/merge it:
 * - exactLen: whether the iterator's remaining length is statically exact
 * - rest: remaining elements consumer (closure state itself is restored by
 *   iter-transaction hooks; this table is identity metadata)
 * - abstractSeqElem: representative element domain for unknown-length sequence
 *   iterators (never declares length)
 *
 * Imported by match-iter.ts (so the heap codec registers through the import
 * path already pulled in by heap-transaction) and by error/iterator.ts.
 */
import type { Abs } from "../abs.ts";
import { unknown } from "../abs.ts";
import { noteHeapWrite } from "./heap-barrier.ts";
import { HEAP_SIDE_ABSENT, registerHeapSideCodec } from "./heap-side-tables.ts";

export interface IterRest {
  els: Abs[];
  known: boolean;
  tail?: Abs;
}

const exactLenTables = new WeakMap<object, boolean>();
const restTables = new WeakMap<object, () => IterRest>();
const abstractSeqElemTables = new WeakMap<object, Abs>();

export function setIterExactRemaining(val: Abs, exact: boolean): void {
  const key = val as object;
  const prev = exactLenTables.get(key);
  if (prev === exact && exactLenTables.has(key)) return;
  noteHeapWrite(val);
  exactLenTables.set(key, exact);
}

export function iterExactRemainingOf(val: Abs): boolean {
  return exactLenTables.get(val as object) === true;
}

export function setIterRestOf(val: Abs, rest: () => IterRest): void {
  const key = val as object;
  if (restTables.get(key) === rest) return;
  noteHeapWrite(val);
  restTables.set(key, rest);
}

export function iterRestOf(val: Abs): (() => IterRest) | undefined {
  return restTables.get(val as object);
}

export function setAbstractSeqElement(val: Abs, el: Abs): void {
  const key = val as object;
  if (abstractSeqElemTables.get(key) === el) return;
  noteHeapWrite(val);
  abstractSeqElemTables.set(key, el);
}

export function abstractSeqElementTableOf(val: Abs): Abs | undefined {
  return abstractSeqElemTables.get(val as object);
}

export function hasIterMetaTables(src: Abs): boolean {
  const s = src as object;
  return exactLenTables.has(s) || restTables.has(s) || abstractSeqElemTables.has(s);
}

/** Migrate metadata tables to a copy; the caller must run the write barrier
 * before calling this (copyMatchIterTables marks once before all copies). */
export function copyIterMetaTables(src: Abs, dst: Abs): void {
  const s = src as object;
  const d = dst as object;
  if (exactLenTables.has(s)) exactLenTables.set(d, exactLenTables.get(s)!);
  if (restTables.has(s)) restTables.set(d, restTables.get(s)!);
  if (abstractSeqElemTables.has(s)) abstractSeqElemTables.set(d, abstractSeqElemTables.get(s)!);
}

type IterMetaState = {
  exact?: boolean;
  rest?: () => IterRest;
  absSeq?: Abs;
};

function conservativeRest(): IterRest {
  return { els: [], known: false, tail: unknown };
}

function metaEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === HEAP_SIDE_ABSENT || b === HEAP_SIDE_ABSENT || !a || !b) return false;
  const x = a as IterMetaState;
  const y = b as IterMetaState;
  return x.exact === y.exact && x.rest === y.rest && x.absSeq === y.absSeq;
}

registerHeapSideCodec({
  name: "iter-meta",
  capture(target) {
    const s = target as object;
    const state: IterMetaState = {};
    let any = false;
    if (exactLenTables.has(s)) {
      state.exact = exactLenTables.get(s);
      any = true;
    }
    const rest = restTables.get(s);
    if (rest) {
      state.rest = rest;
      any = true;
    }
    const absSeq = abstractSeqElemTables.get(s);
    if (absSeq) {
      state.absSeq = absSeq;
      any = true;
    }
    return any ? state : HEAP_SIDE_ABSENT;
  },
  restore(target, raw) {
    const s = target as object;
    exactLenTables.delete(s);
    restTables.delete(s);
    abstractSeqElemTables.delete(s);
    if (raw === HEAP_SIDE_ABSENT || raw === undefined) return;
    const st = raw as IterMetaState;
    if (st.exact !== undefined) exactLenTables.set(s, st.exact);
    if (st.rest) restTables.set(s, st.rest);
    if (st.absSeq) abstractSeqElemTables.set(s, st.absSeq);
  },
  equal: metaEqual,
  merge(states, baseline) {
    if (states.every((s) => metaEqual(s, states[0]))) return states[0] ?? HEAP_SIDE_ABSENT;
    const present = states.filter(
      (s): s is IterMetaState => s !== HEAP_SIDE_ABSENT && s !== undefined,
    );
    const base =
      baseline !== HEAP_SIDE_ABSENT && baseline !== undefined
        ? (baseline as IterMetaState)
        : undefined;
    if (present.length === 0) return baseline ?? HEAP_SIDE_ABSENT;
    // Static metadata divergence cannot be snapshotted precisely: fail closed
    // (length unknown, rest conservative, element domain unknown) rather than
    // claiming one arm's exact metadata.
    const out: IterMetaState = {};
    if (base?.exact !== undefined && present.every((p) => p.exact === base.exact)) {
      out.exact = base.exact;
    } else if (present.length === states.length && present.every((p) => p.exact === true)) {
      out.exact = true;
    }
    const restRef = present[0]!.rest;
    if (restRef !== undefined && present.every((p) => p.rest === restRef)) {
      out.rest = restRef;
    } else {
      out.rest = conservativeRest;
    }
    const seqRef = present[0]!.absSeq;
    if (seqRef !== undefined && present.every((p) => p.absSeq === seqRef)) {
      out.absSeq = seqRef;
    } else {
      out.absSeq = unknown;
    }
    return out;
  },
});

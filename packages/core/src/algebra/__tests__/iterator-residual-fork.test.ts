/**
 * Residual iterator/generator fork isolation:
 * - metadata side tables (exactLen / rest / abstractSeqElem) survive $copy,
 *   snapshotAbs and heap snapshot views;
 * - yield* delegation and user iterable consumption under fork arms stay
 *   conservative instead of leaking hidden closure state into wrong-exact
 *   results; deferred data is snapshotted/merged conservatively.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { abs, anyAbs, litValue, numLit, type Abs } from "../abs.ts";
import { formatAbs } from "../format/format.ts";
import { runTranspiled, callTranspiledExportFull } from "../exec/run.ts";
import { resetEngineCaches, call } from "./eval-helpers.ts";
import { snapshotAbs } from "../hof.ts";
import { $copy } from "../exec/runtime/containers/obj.ts";
import {
  $snap,
  materializePendingSnapshots,
} from "../exec/runtime/heap-transaction.ts";
import {
  collectionIteratorAbs,
  abstractSeqIteratorAbs,
  abstractSeqElementOf,
} from "../builtins/error/iterator.ts";
import {
  iterExactRemainingOf,
  iterRestOf,
} from "../state/iter-meta.ts";
import { isNudoThrow } from "../diagnostics/nudo-throw.ts";
import {
  registerGenDeferred,
  replayGenDeferred,
  type GenDeferred,
} from "../state/match-iter.ts";

function nativeCall(src: string, fnName: string, args: unknown[]): unknown {
  const code = src.replace(/\bexport\s+/g, "");
  // eslint-disable-next-line no-new-func
  return new Function("__args", `${code}\nreturn ${fnName}(...__args);`)(args);
}

function boolAbs(v: boolean): Abs {
  return abs({ k: "prim", type: "boolean" }, { op: "lit", value: v }, undefined, "exact");
}

function runFixture(src: string, fnName: string, args: Abs[]) {
  const ex = runTranspiled(src, { mode: "analyze" });
  return callTranspiledExportFull(ex, fnName, args);
}

function engineLit(src: string, fnName: string, args: Abs[]): unknown {
  const r = runFixture(src, fnName, args).result;
  const lv = litValue(r);
  if (!lv.ok) throw new Error(`expected literal, got ${formatAbs(r)}`);
  return lv.value;
}

function rawResult(src: string, fnName: string, args: Abs[]): Abs {
  return runFixture(src, fnName, args).result;
}

function unionMembers(a: Abs): string[] {
  const text = formatAbs(a).replace(/\s+#[a-z]+.*$/, "").trim();
  return text.split(/\s+\|\s+/).map((s) => s.trim());
}

beforeEach(() => {
  resetEngineCaches();
});

describe("iterator metadata side tables across copies/snapshots", () => {
  it("abstractSeq element domain survives snapshotAbs / $copy / heap snapshot view", () => {
    const seq = abstractSeqIteratorAbs(numLit(7));
    expect(formatAbs(abstractSeqElementOf(seq)!)).toBe("7  #exact");
    const copied = $copy(seq);
    expect(formatAbs(abstractSeqElementOf(copied)!)).toBe("7  #exact");
    const snapped = snapshotAbs(seq);
    expect(formatAbs(abstractSeqElementOf(snapped)!)).toBe("7  #exact");
    const view = $snap(seq);
    expect(formatAbs(abstractSeqElementOf(view)!)).toBe("7  #exact");
    materializePendingSnapshots();
  });

  it("exact-remaining / rest metadata migrates to $copy and snapshotAbs", () => {
    const col = collectionIteratorAbs([numLit(1), numLit(2)]);
    expect(iterExactRemainingOf(col)).toBe(true);
    const colCopy = $copy(col);
    expect(iterExactRemainingOf(colCopy)).toBe(true);
    expect(iterRestOf(colCopy)).toBe(iterRestOf(col));

    // lenKnown=false lazy helper has a rest consumer but no genDrain view, so
    // without metadata migration the copy would fall back to empty/unknown.
    const lazy = call(
      `export function f() { return [1, 2, 3].values().filter(x => x > 1); }`,
    ).result;
    expect(iterRestOf(lazy)).toBeDefined();
    const lazyCopy = $copy(lazy);
    expect(iterRestOf(lazyCopy)).toBe(iterRestOf(lazy));
    const lazySnap = snapshotAbs(lazy);
    expect(iterRestOf(lazySnap)).toBe(iterRestOf(lazy));
  });

  it("copyMatchIterTables deep-copies deferred throw/effectTimeline state", () => {
    const src = abs(
      { k: "obj", slots: { "@@iterator": { value: numLit(0) } } },
      undefined,
      undefined,
      "exact",
    );
    const deferred: GenDeferred = {
      throw: numLit(42),
      soft: [],
      effectTimeline: [[{ kind: "TypeError", cause: "seg" }]],
      throwAt: 1,
    };
    registerGenDeferred(src, deferred);
    const copy = snapshotAbs(src);
    // Mutating the source table object after the copy must not alter the copy.
    deferred.throw = numLit(99);
    deferred.effectTimeline![0]!.push({ kind: "RangeError", cause: "mutated" });
    deferred.throwAt = 0;
    let thrown: Abs | undefined;
    try {
      replayGenDeferred(copy);
    } catch (e) {
      if (isNudoThrow(e)) thrown = e.absValue;
      else throw e;
    }
    expect(thrown && formatAbs(thrown)).toBe("42  #exact");
    let srcThrown: Abs | undefined;
    try {
      replayGenDeferred(src);
    } catch (e) {
      if (isNudoThrow(e)) srcThrown = e.absValue;
      else throw e;
    }
    expect(srcThrown && formatAbs(srcThrown)).toBe("99  #exact");
  });
});

describe("yield* delegation under fork arms", () => {
  it("yield* generator joins arm positions (native differential)", () => {
    const src = `export function* inner() { yield 1; yield 2; }
export function* outer() { yield* inner(); }
export function f(c) { const it = outer(); if (c) it.next(); return it.next().value; }`;
    for (const c of [true, false]) {
      expect(engineLit(src, "f", [boolAbs(c)]), `c=${c}`).toBe(nativeCall(src, "f", [c]));
    }
    expect(unionMembers(rawResult(src, "f", [anyAbs])).sort()).toEqual(["1", "2"]);
  });

  it("yield* spread after fork does not claim one arm's exact length", () => {
    const src = `export function* inner() { yield 1; yield 2; yield 3; }
export function f(c) {
  const inner = (function*(){ yield 1; yield 2; yield 3; })();
  const it = (function*(){ yield* inner; })();
  if (c) it.next();
  return [...it].length;
}`;
    for (const c of [true, false]) {
      expect(engineLit(src, "f", [boolAbs(c)]), `c=${c}`).toBe(nativeCall(src, "f", [c]));
    }
    expect(litValue(rawResult(src, "f", [anyAbs])).ok).toBe(false);
  });

  it("yield* .return forwarding under fork merges delegated completion", () => {
    const src = `export function f(c) {
  function* inner() { yield 1; yield 2; yield 3; }
  const innerIt = inner();
  function* outer() { yield* innerIt; }
  const it = outer();
  it.next();
  if (c) it.return(9);
  return it.next().value;
}`;
    for (const c of [true, false]) {
      expect(engineLit(src, "f", [boolAbs(c)]), `c=${c}`).toBe(nativeCall(src, "f", [c]));
    }
    expect(unionMembers(rawResult(src, "f", [anyAbs])).sort()).toEqual(["2", "undefined"]);
  });

  it("yield* delegating to a live generator under fork joins arm positions", () => {
    const src = `export function f(c, o) {
  function* inner() { yield 1; o.x; yield 2; }
  function* outer() { yield* inner(); }
  const it = outer(); if (c) it.next(); return it.next().value;
}`;
    for (const c of [true, false]) {
      expect(engineLit(src, "f", [boolAbs(c), anyAbs]), `c=${c}`).toBe(
        nativeCall(src, "f", [c, { x: 1 }]),
      );
    }
    expect(unionMembers(rawResult(src, "f", [anyAbs, anyAbs])).sort()).toEqual(["1", "2"]);
  });

  it("yield* user iterable with hidden closure state stays exact for concrete arms", () => {
    const src = `export function f(c) {
  const it = (() => {
    let i = 0;
    return {
      next() { i++; return i <= 2 ? { value: i, done: false } : { value: undefined, done: true }; },
      [Symbol.iterator]() { return this; },
    };
  })();
  function* g() { yield* it; }
  const run = g();
  if (c) run.next();
  return run.next().value;
}`;
    for (const c of [true, false]) {
      expect(engineLit(src, "f", [boolAbs(c)]), `c=${c}`).toBe(nativeCall(src, "f", [c]));
    }
    expect(unionMembers(rawResult(src, "f", [anyAbs])).sort()).toEqual(["1", "2"]);
  });
});

describe("user iterable consumption and live/eager generator replay under fork", () => {
  it("hidden-closure user iterable consumed in an arm fails closed after fork", () => {
    const src = `export function f(c) {
  const it = (() => {
    let i = 0;
    return {
      next() { i++; return i <= 2 ? { value: i, done: false } : { value: undefined, done: true }; },
      [Symbol.iterator]() { return this; },
    };
  })();
  if (c) { [...it]; }
  return Array.from(it).length;
}`;
    for (const c of [true, false]) {
      expect(engineLit(src, "f", [boolAbs(c)]), `c=${c}`).toBe(nativeCall(src, "f", [c]));
    }
    const res = rawResult(src, "f", [anyAbs]);
    expect(litValue(res).ok, "abstract user-iterable fork must not fold exact").toBe(false);
  });

  it("live generator spread after fork stays conservative (replay fail-closed)", () => {
    const src = `export function f(c, o) {
  function* g() { yield 1; o.x; yield 2; }
  const it = g();
  if (c) it.next();
  return [...it].length;
}`;
    for (const c of [true, false]) {
      expect(engineLit(src, "f", [boolAbs(c), anyAbs]), `c=${c}`).toBe(
        nativeCall(src, "f", [c, { x: 1 }]),
      );
    }
    expect(litValue(rawResult(src, "f", [anyAbs, anyAbs])).ok).toBe(false);
  });

  it("eager fallback generator effect timeline spread after fork is conservative", () => {
    const src = `export function f(c, o) {
  function* g() { o.x; yield 1; yield* [2]; }
  const it = g();
  if (c) it.next();
  return [...it].length;
}`;
    for (const c of [true, false]) {
      expect(engineLit(src, "f", [boolAbs(c), anyAbs]), `c=${c}`).toBe(
        nativeCall(src, "f", [c, { x: 1 }]),
      );
    }
    expect(litValue(rawResult(src, "f", [anyAbs, anyAbs])).ok).toBe(false);
  });
});

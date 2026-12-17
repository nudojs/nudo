/**
 * Fork isolation for residual runtime side tables:
 * - `pendingPromiseWaiters` (live pending promises + Promise.all combinators)
 * - `genSuspendTables` (generator outer-free-write suspension timeline)
 *
 * Direct side-table scenarios use the heap transaction through `$fork`; the
 * async/generator runtime cases pin native-equivalent concrete arms, abstract
 * joins, and identical-arm exactness.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { abs, anyAbs, litValue, numLit, unknown, type Abs } from "../abs.ts";
import { formatAbs } from "../format/format.ts";
import { $copy, $get } from "../exec/runtime/containers.ts";
import { $call } from "../exec/call.ts";
import { $fork } from "../exec/runtime/control.ts";
import { undef } from "../exec/runtime/state.ts";
import { $gen, $yield, $await, type GenSuspendHooks } from "../exec/runtime/async.ts";
import { drainPendingGens } from "../state/match-iter.ts";
import { resetIterTransactionForTest } from "../state/iter-transaction.ts";
import {
  beginHeapFork,
  pushHeapArm,
  popHeapArm,
  endHeapFork,
  noteHeapWrite,
  resetHeapTransactionForTest,
  $snap,
  materializePendingSnapshots,
} from "../exec/runtime/heap-transaction.ts";
import { genSuspendFrameOf } from "../state/gen-suspend-side.ts";
import {
  registerPendingPromise,
  onPromiseSettled,
  flushPromiseWaiters,
  isPendingPromiseShape,
  drainPromiseMicros,
  evalPromiseStatic,
} from "../builtins/promise.ts";
import { runTranspiled, callTranspiledExportFull } from "../exec/run.ts";
import { resetEngineCaches } from "./eval-helpers.ts";

function boolAbs(v: boolean): Abs {
  return abs({ k: "prim", type: "boolean" }, { op: "lit", value: v }, undefined, "exact");
}

function unionMembers(a: Abs): string[] {
  const text = formatAbs(a).replace(/\s+#[a-z]+.*$/, "").trim();
  return text.split(/\s+\|\s+/).map((s) => s.trim());
}

function nativeCall(src: string, fnName: string, args: unknown[]): unknown {
  const code = src.replace(/\bexport\s+/g, "");
  // eslint-disable-next-line no-new-func
  return new Function("__args", `${code}\nreturn ${fnName}(...__args);`)(args);
}

function engineCall(src: string, fnName: string, args: Abs[]): Abs {
  const ex = runTranspiled(src, { mode: "analyze" });
  return callTranspiledExportFull(ex, fnName, args).result;
}

function awaitedVal(src: string, fnName: string, args: Abs[]): unknown {
  const r = engineCall(src, fnName, args);
  const lv = litValue($await(r));
  return lv.ok ? lv.value : lv;
}

function pendingPromiseAbs(): Abs {
  const p = abs(
    { k: "eff", eff: "promise", inner: unknown, unsettled: true },
    undefined,
    undefined,
    "path",
  );
  registerPendingPromise(p);
  return p;
}

function settlePending(p: Abs, value: Abs): void {
  const sh = p.shape as { inner: Abs; rejected?: Abs; unsettled?: boolean };
  sh.inner = value;
  delete sh.unsettled;
  flushPromiseWaiters(p);
  drainPromiseMicros();
}

function hookedGenerator() {
  let n: Abs = numLit(0);
  const hooks: GenSuspendHooks = {
    capture: () => [$copy(n)],
    restore: (v: Abs[]) => {
      n = v[0]!;
    },
  };
  const g = $gen(() => {
    n = numLit(1);
    $yield(numLit(1), 0);
    n = numLit(5);
    $yield(numLit(2), 0);
    return undef();
  }, false, hooks);
  const nextOf = (): Abs => {
    const fn = $get(g, "next", { silent: true });
    expect(fn).toBeDefined();
    return $call(fn!, []);
  };
  return { g, nextOf, read: () => n };
}

beforeEach(() => {
  resetEngineCaches();
  resetHeapTransactionForTest();
  resetIterTransactionForTest();
  drainPromiseMicros();
  drainPendingGens();
});

afterEach(() => {
  drainPromiseMicros();
  drainPendingGens();
});

describe("pending promise waiter side table under fork", () => {
  it("divergent waiter attachments union; identical arms stay exact", () => {
    const p = pendingPromiseAbs();
    const calls: string[] = [];
    const base = () => calls.push("base");
    const a = () => calls.push("a");
    const b = () => calls.push("b");
    onPromiseSettled(p, base);

    $fork(anyAbs, () => {
      onPromiseSettled(p, a);
      return undef();
    }, () => {
      onPromiseSettled(p, b);
      return undef();
    });
    expect(isPendingPromiseShape(p.shape)).toBe(true);
    flushPromiseWaiters(p);
    drainPromiseMicros();
    expect(calls).toEqual(["base", "a", "b"]);

    // Identical arms registering the same waiter must not duplicate it.
    const q = pendingPromiseAbs();
    const calls2: string[] = [];
    const base2 = () => calls2.push("base");
    const shared = () => calls2.push("shared");
    onPromiseSettled(q, base2);
    $fork(anyAbs, () => {
      onPromiseSettled(q, shared);
      return undef();
    }, () => {
      onPromiseSettled(q, shared);
      return undef();
    });
    flushPromiseWaiters(q);
    drainPromiseMicros();
    expect(calls2).toEqual(["base", "shared"]);
  });

  it("flushing in one arm does not delete or prematurely flush sibling waiters", () => {
    const p = pendingPromiseAbs();
    const calls: string[] = [];
    const base = () => calls.push("base");
    const a = () => calls.push("a");
    onPromiseSettled(p, base);

    $fork(anyAbs, () => {
      onPromiseSettled(p, a);
      return undef();
    }, () => {
      flushPromiseWaiters(p);
      return undef();
    });

    // Sibling flush queued only the baseline waiter; the arm-added waiter and
    // pending marker survive the merge.
    expect(isPendingPromiseShape(p.shape)).toBe(true);
    expect(calls).toEqual([]);
    drainPromiseMicros();
    expect(calls).toEqual(["base"]);
    const before = calls.length;
    flushPromiseWaiters(p);
    drainPromiseMicros();
    expect(calls.slice(before)).toEqual(["base", "a"]);
    expect(isPendingPromiseShape(p.shape)).toBe(false);
  });

  it("Promise.all live aggregation across fork keeps every arm waiter", () => {
    const p = pendingPromiseAbs();
    const tuple = abs({ k: "tuple", elements: [p] }, undefined, undefined, "path");
    const allBase = evalPromiseStatic("all", [tuple])!;
    expect(isPendingPromiseShape(allBase.shape)).toBe(true);

    let allArm: Abs | undefined;
    $fork(anyAbs, () => {
      allArm = evalPromiseStatic("all", [tuple])!;
      return undef();
    }, () => undef());

    expect(isPendingPromiseShape(p.shape)).toBe(true);
    expect(allArm && isPendingPromiseShape(allArm.shape)).toBe(true);
    settlePending(p, numLit(2));
    expect(isPendingPromiseShape(allBase.shape)).toBe(false);
    expect(formatAbs(allBase)).toContain("[2]");
    expect(allArm && isPendingPromiseShape(allArm.shape)).toBe(false);
    expect(formatAbs(allArm!)).toContain("[2]");
  });

  it("$copy preserves pending state independently from the source promise", () => {
    const p = pendingPromiseAbs();
    const copy = $copy(p);
    expect(isPendingPromiseShape(copy.shape)).toBe(true);
    const calls: string[] = [];
    const cp = () => calls.push("p");
    const cc = () => calls.push("copy");
    onPromiseSettled(p, cp);
    onPromiseSettled(copy, cc);
    expect(isPendingPromiseShape(p.shape)).toBe(true);
    expect(isPendingPromiseShape(copy.shape)).toBe(true);
    flushPromiseWaiters(p);
    drainPromiseMicros();
    expect(calls).toEqual(["p"]);
    expect(isPendingPromiseShape(copy.shape)).toBe(true);
    flushPromiseWaiters(copy);
    drainPromiseMicros();
    expect(calls).toEqual(["p", "copy"]);
  });

  it("native differential: pending .then attachment across a concrete fork", async () => {
    const src = `const log = [];
async function inner() { await null; await null; return 2; }
export async function f(c) { const p = inner(); if (c) { p.then(v => log.push("a" + v)); } await p; await null; return log.join(","); }`;
    for (const c of [true, false]) {
      const native = await nativeCall(src, "f", [c]);
      expect(awaitedVal(src, "f", [boolAbs(c)]), `c=${c}`).toBe(native);
    }
    // Abstract fork retains the possible arm reaction.
    expect(awaitedVal(src, "f", [anyAbs])).toBe("a2");
  });
});

describe("generator suspend timeline side table under fork", () => {
  it("normal no-fork replay remains exact", () => {
    const h = hookedGenerator();
    expect(formatAbs(h.read())).toBe("0  #exact");
    h.nextOf();
    expect(formatAbs(h.read())).toBe("1  #exact");
    h.nextOf();
    expect(formatAbs(h.read())).toBe("5  #exact");
    const frame = genSuspendFrameOf(h.g);
    expect(frame?.enabled).toBe(true);
    expect(frame?.lastApplied).toBe(2);
    expect(frame?.timeline).toHaveLength(3);
  });

  it("snapshot views keep independent suspend frames and never hijack the live owner", () => {
    const h = hookedGenerator();
    h.nextOf();
    const original = genSuspendFrameOf(h.g)!;
    const view = $snap(h.g);
    try {
      const viewFrame = genSuspendFrameOf(view);
      expect(viewFrame).toBeDefined();
      expect(viewFrame).not.toBe(original);
      expect(viewFrame?.hooks).toBe(original.hooks);
      expect(viewFrame?.lastApplied).toBe(original.lastApplied);
      viewFrame!.lastApplied = 99;
      expect(original.lastApplied).toBe(1);
    } finally {
      materializePendingSnapshots();
    }
  });

  it("divergent fork arm consumption joins outer free writes", () => {
    const h = hookedGenerator();
    h.nextOf();
    expect(formatAbs(h.read())).toBe("1  #exact");
    $fork(anyAbs, () => {
      h.nextOf();
      return undef();
    }, () => undef());
    const members = unionMembers(h.read());
    expect(members).toContain("1");
    expect(members).toContain("5");
    expect(litValue(h.read()).ok).toBe(false);
    expect(genSuspendFrameOf(h.g)?.enabled).toBe(true);
  });

  it("identical fork arms preserve exact suspend timeline state", () => {
    const h = hookedGenerator();
    h.nextOf();
    $fork(anyAbs, () => {
      h.nextOf();
      return undef();
    }, () => {
      h.nextOf();
      return undef();
    });
    expect(formatAbs(h.read())).toBe("5  #exact");
    const frame = genSuspendFrameOf(h.g);
    expect(frame?.enabled).toBe(true);
    expect(frame?.lastApplied).toBe(2);
  });

  it("concrete arm consumption matches native generator semantics", () => {
    const src = `let n = 0;
export function* g() { n = 1; yield 1; n = 5; yield 2; }
export function f(c) { const it = g(); it.next(); if (c) it.next(); return n; }`;
    for (const c of [true, false]) {
      const h = hookedGenerator();
      h.nextOf();
      $fork(boolAbs(c), () => {
        h.nextOf();
        return undef();
      }, () => undef());
      const lv = litValue(h.read());
      expect(lv.ok ? lv.value : undefined, `c=${c}`).toBe(nativeCall(src, "f", [c]));
    }
  });

  it("heap side codec clones timelines and merges divergent frame state conservatively", () => {
    const rowA = [numLit(7)];
    const rowB = [numLit(9)];

    // Identical arm mutations merge exact and restore baseline between arms.
    const h = hookedGenerator();
    h.nextOf();
    const frame = genSuspendFrameOf(h.g)!;
    expect(frame.timeline).toHaveLength(3);
    beginHeapFork();
    pushHeapArm();
    noteHeapWrite(h.g);
    frame.lastApplied = 2;
    frame.timeline.push(rowA.slice());
    popHeapArm();
    expect(frame.lastApplied).toBe(1);
    expect(frame.timeline).toHaveLength(3);
    pushHeapArm();
    noteHeapWrite(h.g);
    frame.lastApplied = 2;
    frame.timeline.push(rowA.slice());
    popHeapArm();
    endHeapFork();
    expect(frame.lastApplied).toBe(2);
    expect(frame.enabled).toBe(true);
    expect(frame.timeline).toHaveLength(4);

    // Divergent timeline rows join conservatively and disable unsafe replay.
    resetHeapTransactionForTest();
    const h2 = hookedGenerator();
    h2.nextOf();
    const frame2 = genSuspendFrameOf(h2.g)!;
    beginHeapFork();
    pushHeapArm();
    noteHeapWrite(h2.g);
    frame2.lastApplied = 2;
    frame2.timeline.push(rowA.slice());
    popHeapArm();
    pushHeapArm();
    noteHeapWrite(h2.g);
    frame2.lastApplied = 3;
    frame2.timeline.push(rowB.slice());
    popHeapArm();
    endHeapFork();
    expect(frame2.enabled).toBe(false);
    expect(frame2.timeline).toHaveLength(4);
    const joinedRow = frame2.timeline[3]!;
    expect(joinedRow).toHaveLength(1);
    expect(litValue(joinedRow[0]!).ok).toBe(false);
    expect(formatAbs(joinedRow[0]!)).toContain("7");
    expect(formatAbs(joinedRow[0]!)).toContain("9");
  });
});

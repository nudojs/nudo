/**
 * Per-EvalStore runtime budget + cooperative cancellation:
 * - deterministic step/write/allocation/wall limits trip at runtime boundaries;
 * - cancellation-before / cancellation-during abort analysis conservatively;
 * - budget/cancel state is per collector scope (and fallback reset clears it);
 * - default unbudgeted runs are unaffected.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { abs, anyAbs, litValue, numLit, type Abs } from "../abs.ts";
import { absFunction } from "../abs-fn.ts";
import { objOf } from "../objects.ts";
import {
  makeMapAbs,
  makeSetAbs,
  mapSetEntry,
  setAddEntry,
} from "../collections.ts";
import { $arrMutContainer, $copy, $set } from "../exec/runtime/containers.ts";
import { $cellNew } from "../exec/runtime/cell.ts";
import { runWithCollectorScope, runWithCollectorScopeSync } from "../collector-scope.ts";
import { runTranspiled, tryRunTranspiled, callTranspiledExportFull, type EvalFallback } from "../exec/run.ts";
import {
  EvalRuntimeAbortError,
  getEvalRuntimeBudgetStats,
  installEvalRuntimeBudget,
  isEvalRuntimeAbort,
  isEvalRuntimeAborted,
  latchEvalRuntimeAbort,
  resetEvalRuntimeBudgetForTest,
  runtimeStepBoundary,
  setEvalRuntimeAbortCollector,
  withEvalCancelSignal,
  withEvalRuntimeBudget,
} from "../state/eval-runtime-guard.ts";
import {
  activeEvalRuntimeBudgetCount,
  type EvalRuntimeAbortRecord,
} from "../state/eval-runtime-budget.ts";
import {
  currentEvalStore,
  fallbackEvalStore,
  resetEvalStore,
} from "../state/eval-store.ts";
import { resetHeapTransactionForTest } from "../exec/runtime/heap-transaction.ts";
import { getEvalFallbackCollector, setEvalFallbackCollector } from "../exec/fallback-stats.ts";
import { checkSource } from "../check/check.ts";
import { resetEngineCaches } from "./eval-helpers.ts";

const LOOP_SRC = `export function f(n) {
  let s = 0;
  for (let i = 0; i < n; i++) s += i;
  return s;
}`;

const LOOP_WRITES_SRC = `export function f(n, o) {
  for (let i = 0; i < n; i++) o[i] = i;
  return o;
}`;

const FORK_SRC = `export function f(o, c) {
  if (c) o.a = 1; else o.b = 2;
  return o;
}`;

const OBJ_LOOP_SRC = `export function f(n) {
  const out = [];
  for (let i = 0; i < n; i++) out.push({ i });
  return out;
}`;

function collectFallbacks<T>(body: () => T): { out: T; fallbacks: EvalFallback[] } {
  const fallbacks: EvalFallback[] = [];
  const prev = getEvalFallbackCollector();
  setEvalFallbackCollector((f) => fallbacks.push(f));
  try {
    return { out: body(), fallbacks };
  } finally {
    setEvalFallbackCollector(prev);
  }
}

beforeEach(() => {
  resetEngineCaches();
  resetHeapTransactionForTest();
  resetEvalRuntimeBudgetForTest();
});

describe("runtime budget boundaries", () => {
  it("aborts mid-loop on maxSteps and returns conservative unknown", () => {
    const exports = runTranspiled(LOOP_SRC, { mode: "analyze" });
    let result: ReturnType<typeof callTranspiledExportFull> | undefined;
    runWithCollectorScopeSync(() => {
      withEvalRuntimeBudget({ maxSteps: 3 }, () => {
        const { out, fallbacks } = collectFallbacks(() =>
          callTranspiledExportFull(exports, "f", [numLit(10)]),
        );
        result = out;
        const stats = getEvalRuntimeBudgetStats();
        expect(stats?.tripped).toBe("steps");
        expect(stats?.steps).toBeGreaterThan(3);
        expect(fallbacks.some((f) => f.reason === "eval-aborted")).toBe(true);
      });
    });
    expect(result?.result.shape.k).toBe("unknown");
    // Default run remains exact after the aborted budgeted attempt.
    const normal = callTranspiledExportFull(exports, "f", [numLit(10)]);
    expect(litValue(normal.result)).toEqual({ ok: true, value: 45 });
  });

  it("aborts on maxWrites during heap/collection writes", () => {
    const exports = runTranspiled(LOOP_WRITES_SRC, { mode: "analyze" });
    const obj = objOf({});
    const { out, fallbacks } = collectFallbacks(() =>
      runWithCollectorScopeSync(() =>
        withEvalRuntimeBudget({ maxWrites: 2 }, () => {
          const r = callTranspiledExportFull(exports, "f", [numLit(10), obj]);
          expect(getEvalRuntimeBudgetStats()?.tripped).toBe("writes");
          return r;
        }),
      ),
    );
    expect(out.result.shape.k).toBe("unknown");
    expect(fallbacks.some((f) => f.reason === "eval-aborted")).toBe(true);
  });

  it("aborts inside a fork heap transaction and cleans up arm/fork stacks", () => {
    const exports = runTranspiled(FORK_SRC, { mode: "analyze" });
    const obj = objOf({});
    let result: ReturnType<typeof callTranspiledExportFull> | undefined;
    runWithCollectorScopeSync(() => {
      withEvalRuntimeBudget({ maxWrites: 1 }, () => {
        const { out, fallbacks } = collectFallbacks(() =>
          callTranspiledExportFull(exports, "f", [obj, anyAbs]),
        );
        result = out;
        expect(fallbacks.some((f) => f.reason === "eval-aborted")).toBe(true);
        const store = currentEvalStore();
        expect(store.armStack.length).toBe(0);
        expect(store.forkStack.length).toBe(0);
        expect(getEvalRuntimeBudgetStats()?.tripped).toBe("writes");
      });
    });
    expect(result?.result.shape.k).toBe("unknown");
    // The object/transaction state did not leak into a later default run.
    const normal = callTranspiledExportFull(exports, "f", [objOf({}), anyAbs]);
    expect(normal.result.shape.k).not.toBe("never");
  });

  it("aborts on maxAllocations during object allocation", () => {
    const exports = runTranspiled(OBJ_LOOP_SRC, { mode: "analyze" });
    let result: ReturnType<typeof callTranspiledExportFull> | undefined;
    runWithCollectorScopeSync(() => {
      withEvalRuntimeBudget({ maxAllocations: 5 }, () => {
        result = callTranspiledExportFull(exports, "f", [numLit(20)]);
        expect(getEvalRuntimeBudgetStats()?.tripped).toBe("allocations");
      });
    });
    expect(result?.result.shape.k).toBe("unknown");
  });

  it("aborts on maxHeapBytes during allocation and reports estimated heap stats", () => {
    const exports = runTranspiled(OBJ_LOOP_SRC, { mode: "analyze" });
    let result: ReturnType<typeof callTranspiledExportFull> | undefined;
    runWithCollectorScopeSync(() => {
      withEvalRuntimeBudget({ maxHeapBytes: 200 }, () => {
        const { out, fallbacks } = collectFallbacks(() =>
          callTranspiledExportFull(exports, "f", [numLit(20)]),
        );
        result = out;
        const stats = getEvalRuntimeBudgetStats();
        expect(stats).toMatchObject({
          tripped: "heap",
          maxHeapBytes: 200,
          trippedLimit: 200,
          latched: true,
        });
        expect(stats?.heapBytes).toBeGreaterThan(200);
        expect(stats?.trippedObserved).toBe(stats?.heapBytes);
        expect(fallbacks.some((f) => f.reason === "eval-aborted")).toBe(true);
      });
    });
    expect(result?.result.shape.k).toBe("unknown");
  });

  it("maxHeapBytes counts container expansion boundaries during array growth", () => {
    const src = `export function grow(n) {
      const out = [];
      for (let i = 0; i < n; i++) out.push(i);
      return out;
    }`;
    const exports = runTranspiled(src, { mode: "analyze" });
    let result: ReturnType<typeof callTranspiledExportFull> | undefined;
    runWithCollectorScopeSync(() => {
      withEvalRuntimeBudget({ maxHeapBytes: 400 }, () => {
        result = callTranspiledExportFull(exports, "grow", [numLit(40)]);
        const stats = getEvalRuntimeBudgetStats();
        expect(stats?.tripped).toBe("heap");
        expect(stats?.heapBytes).toBeGreaterThan(400);
      });
    });
    expect(result?.result.shape.k).toBe("unknown");
  });

  it("inherits maxHeapBytes with fresh counters in a new scope and tightens nested limits", () => {
    const restoreOuter = installEvalRuntimeBudget({ maxHeapBytes: 4096 });
    try {
      const scoped = runWithCollectorScopeSync(() => getEvalRuntimeBudgetStats());
      expect(scoped?.maxHeapBytes).toBe(4096);
      expect(scoped?.heapBytes).toBe(0);
    } finally {
      restoreOuter();
    }
    withEvalRuntimeBudget({ maxHeapBytes: 4096 }, () => {
      expect(getEvalRuntimeBudgetStats()?.maxHeapBytes).toBe(4096);
      const restoreInner = installEvalRuntimeBudget({ maxHeapBytes: 512 });
      expect(getEvalRuntimeBudgetStats()?.maxHeapBytes).toBe(512);
      restoreInner();
      expect(getEvalRuntimeBudgetStats()?.maxHeapBytes).toBe(4096);
    });
  });

  it("honors runtimeBudget/cancelSignal options on export and module APIs", () => {
    const exports = runTranspiled(LOOP_SRC, { mode: "analyze" });
    const { out, fallbacks } = collectFallbacks(() =>
      callTranspiledExportFull(exports, "f", [numLit(10)], {
        runtimeBudget: { maxSteps: 2 },
      }),
    );
    expect(out.result.shape.k).toBe("unknown");
    expect(fallbacks.some((f) => f.reason === "eval-aborted")).toBe(true);

    const controller = new AbortController();
    controller.abort("via-option");
    const { out: mod, fallbacks: modFallbacks } = collectFallbacks(() =>
      tryRunTranspiled(
        `let s = 0; for (let i = 0; i < 3; i++) s += i; export const x = s;`,
        { mode: "exec", cancelSignal: controller.signal },
      ),
    );
    expect(mod).toBeUndefined();
    expect(modFallbacks.some((f) => f.reason === "eval-aborted")).toBe(true);
  });

  it("aborts deterministically on wall budget (maxWallMs: 0)", () => {
    const exports = runTranspiled(LOOP_SRC, { mode: "analyze" });
    let result: ReturnType<typeof callTranspiledExportFull> | undefined;
    runWithCollectorScopeSync(() => {
      withEvalRuntimeBudget({ maxWallMs: 0 }, () => {
        result = callTranspiledExportFull(exports, "f", [numLit(10)]);
        const stats = getEvalRuntimeBudgetStats();
        expect(stats).toMatchObject({
          tripped: "wall",
          trippedLimit: 0,
          latched: true,
        });
        expect(stats!.trippedObserved).toBeGreaterThanOrEqual(0);
      });
    });
    expect(result?.result.shape.k).toBe("unknown");
  });

  it("charges cooperative ticks on new, computed invoke early paths, and collection helpers", () => {
    const cases: Array<{ src: string; fn: string; budget: number }> = [
      {
        src: `export function f() { function C() { this.x = 1; } return new C().x; }`,
        fn: "f",
        budget: 0,
      },
      {
        src: `export function f(o, k) { return o[k](); }`,
        fn: "f",
        budget: 0,
      },
      {
        src: `export function f() { return [1, 2, 3].map((x) => x + 1); }`,
        fn: "f",
        budget: 2,
      },
      {
        src: `export function f() { return Array.from([1, 2, 3], (x) => x + 1); }`,
        fn: "f",
        budget: 2,
      },
    ];
    for (const tc of cases) {
      resetEngineCaches();
      const exports = runTranspiled(tc.src, { mode: "analyze" });
      const args = tc.fn === "f" && tc.src.includes("o[k]") ? [anyAbs, anyAbs] : [];
      let result: ReturnType<typeof callTranspiledExportFull> | undefined;
      runWithCollectorScopeSync(() => {
        withEvalRuntimeBudget({ maxSteps: tc.budget }, () => {
          const { out, fallbacks } = collectFallbacks(() =>
            callTranspiledExportFull(exports, tc.fn, args),
          );
          result = out;
          expect(getEvalRuntimeBudgetStats()?.tripped).toBe("steps");
          expect(fallbacks.some((f) => f.reason === "eval-aborted")).toBe(true);
        });
      });
      expect(result?.result.shape.k).toBe("unknown");
    }
  });
});

describe("cooperative cancellation", () => {
  it("cancellation before analysis aborts conservatively with an explicit fallback", () => {
    const controller = new AbortController();
    controller.abort("stop-before-analysis");
    const source = `let s = 0; for (let i = 0; i < 5; i++) s += i; export const out = s;`;
    const { out, fallbacks } = collectFallbacks(() =>
      withEvalCancelSignal(controller.signal, () =>
        tryRunTranspiled(source, { mode: "exec" }),
      ),
    );
    expect(out).toBeUndefined();
    expect(fallbacks.some((f) => f.reason === "eval-aborted" && /cancelled/.test(f.message))).toBe(true);
  });

  it("cancellation during analysis (from an injected host call) stops the loop", () => {
    const controller = new AbortController();
    const tick = absFunction(
      [],
      {
        apply: () => {
          controller.abort("stop-mid-loop");
          return numLit(1);
        },
      },
      { name: "tick" },
    );
    const src = `export function f(n) {
      let s = 0;
      for (let i = 0; i < n; i++) s += tick();
      return s;
    }`;
    const exports = runTranspiled(src, { mode: "analyze", envGlobals: { tick } });
    let result: ReturnType<typeof callTranspiledExportFull> | undefined;
    runWithCollectorScopeSync(() => {
      withEvalCancelSignal(controller.signal, () => {
        const { out, fallbacks } = collectFallbacks(() =>
          callTranspiledExportFull(exports, "f", [numLit(10)]),
        );
        result = out;
        expect(fallbacks.some((f) => f.reason === "eval-aborted" && /cancelled/.test(f.message))).toBe(true);
        expect(getEvalRuntimeBudgetStats()?.tripped).toBe("cancel");
      });
    });
    expect(result?.result.shape.k).toBe("unknown");
  });

  it("runTranspiled exposes the dedicated sentinel (not NudoThrow) to direct callers", () => {
    const controller = new AbortController();
    controller.abort();
    let caught: unknown;
    try {
      withEvalCancelSignal(controller.signal, () =>
        runTranspiled(`export const x = 1;`, { mode: "analyze" }),
      );
    } catch (e) {
      caught = e;
    }
    expect(isEvalRuntimeAbort(caught)).toBe(true);
    expect(caught).toBeInstanceOf(EvalRuntimeAbortError);
    expect((caught as EvalRuntimeAbortError).kind).toBe("cancel");
  });
});

describe("core analysis boundary (checkSource)", () => {
  it("aborts conservatively without throwing when checkSource runs under a budget", () => {
    let report: ReturnType<typeof checkSource> | undefined;
    expect(() => {
      report = withEvalRuntimeBudget({ maxSteps: 2 }, () =>
        checkSource("/t/runtime-budget-check.js", LOOP_SRC),
      );
    }).not.toThrow();
    expect(report).toBeDefined();
    // No exact return claim survives the aborted evaluation.
    expect(report!.signatures.length).toBeGreaterThan(0);
  });
});

describe("scope isolation and fallback reset", () => {
  it("one store's budget does not leak to another scope or to default runs", async () => {
    const exports = runTranspiled(LOOP_SRC, { mode: "analyze" });
    const budgetedScope = runWithCollectorScope(async () => {
      const restore = installEvalRuntimeBudget({ maxSteps: 2 });
      try {
        await Promise.resolve();
        return callTranspiledExportFull(exports, "f", [numLit(10)]);
      } finally {
        restore();
      }
    });
    const defaultScope = runWithCollectorScope(async () => {
      await Promise.resolve();
      return callTranspiledExportFull(exports, "f", [numLit(10)]);
    });
    const [a, b] = await Promise.all([budgetedScope, defaultScope]);
    expect(a.result.shape.k).toBe("unknown");
    expect(litValue(b.result)).toEqual({ ok: true, value: 45 });
    expect(fallbackEvalStore.runtimeBudget).toBeNull();
    expect(currentEvalStore()).toBe(fallbackEvalStore);
  });

  it("fallback store budget resets in place and restores remaining behavior", () => {
    expect(currentEvalStore()).toBe(fallbackEvalStore);
    const restore = installEvalRuntimeBudget({ maxSteps: 1 });
    expect(fallbackEvalStore.runtimeBudget).not.toBeNull();
    expect(getEvalRuntimeBudgetStats()?.maxSteps).toBe(1);
    resetEvalStore(fallbackEvalStore);
    expect(fallbackEvalStore.runtimeBudget).toBeNull();
    expect(getEvalRuntimeBudgetStats()).toBeNull();
    restore();
    // Plain loop runtime call is unaffected after reset.
    expect(() => {
      const exports = runTranspiled(LOOP_SRC, { mode: "analyze" });
      const r = callTranspiledExportFull(exports, "f", [numLit(4)]);
      expect(litValue(r.result)).toEqual({ ok: true, value: 6 });
    }).not.toThrow();
  });

  it("default runs carry no budget state", () => {
    expect(getEvalRuntimeBudgetStats()).toBeNull();
    expect(activeEvalRuntimeBudgetCount).toBe(0);
    const exports = runTranspiled(LOOP_SRC, { mode: "analyze" });
    const r = callTranspiledExportFull(exports, "f", [numLit(10)]);
    expect(litValue(r.result)).toEqual({ ok: true, value: 45 });
    expect(getEvalRuntimeBudgetStats()).toBeNull();
    expect(activeEvalRuntimeBudgetCount).toBe(0);
  });
});

describe("nested scope propagation and diagnostics", () => {
  it("propagates a tripped/latched parent into a fresh-counter child scope and exposes abort details", () => {
    const exports = runTranspiled(LOOP_SRC, { mode: "analyze" });
    const records: EvalRuntimeAbortRecord[] = [];
    const restore = installEvalRuntimeBudget({ maxSteps: 2 });
    try {
      const prev = setEvalRuntimeAbortCollector((r) => records.push(r));
      try {
        expect(() => {
          runtimeStepBoundary();
          runtimeStepBoundary();
          runtimeStepBoundary();
        }).toThrow(EvalRuntimeAbortError);
      } finally {
        setEvalRuntimeAbortCollector(prev);
      }
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ kind: "steps", limit: 2, observed: 3 });
      const parent = getEvalRuntimeBudgetStats();
      expect(parent).toMatchObject({
        tripped: "steps",
        trippedLimit: 2,
        trippedObserved: 3,
        trippedReason: null,
        latched: false,
      });
      latchEvalRuntimeAbort();
      expect(getEvalRuntimeBudgetStats()?.latched).toBe(true);

      const child = runWithCollectorScopeSync(() => {
        const stats = getEvalRuntimeBudgetStats();
        // Child evaluation aborts at entry because the parent trip propagated,
        // while its own counters stay fresh (no work charged).
        const r = callTranspiledExportFull(exports, "f", [numLit(10)]);
        expect(r.result.shape.k).toBe("unknown");
        return stats;
      });
      expect(child).toMatchObject({
        maxSteps: 2,
        steps: 0,
        tripped: "steps",
        trippedLimit: 2,
        trippedObserved: 3,
        latched: true,
      });
      // The child's abort never mutated the parent's counters or error.
      expect(getEvalRuntimeBudgetStats()).toMatchObject({
        steps: 3,
        tripped: "steps",
        trippedObserved: 3,
        latched: true,
      });
    } finally {
      restore();
    }
    expect(getEvalRuntimeBudgetStats()).toBeNull();
    expect(fallbackEvalStore.runtimeBudget).toBeNull();
    expect(activeEvalRuntimeBudgetCount).toBe(0);
  });

  it("propagates an already-aborted parent signal into a new child scope with its reason", () => {
    const ctl = new AbortController();
    ctl.abort("pre-aborted");
    const restore = installEvalRuntimeBudget({ signal: ctl.signal });
    try {
      expect(getEvalRuntimeBudgetStats()).toMatchObject({
        tripped: "cancel",
        trippedReason: "pre-aborted",
        latched: false,
        signalAborted: true,
      });
      const child = runWithCollectorScopeSync(() => getEvalRuntimeBudgetStats());
      expect(child).toMatchObject({
        steps: 0,
        tripped: "cancel",
        trippedReason: "pre-aborted",
        signalAborted: true,
      });
    } finally {
      restore();
    }
    expect(getEvalRuntimeBudgetStats()).toBeNull();
    expect(activeEvalRuntimeBudgetCount).toBe(0);
  });

  it("keeps a cloned child trip isolated from the parent and lets a fresh sibling recover", () => {
    const exports = runTranspiled(LOOP_SRC, { mode: "analyze" });
    const restoreOuter = installEvalRuntimeBudget({ maxSteps: 100 });
    try {
      const first = runWithCollectorScopeSync(() => {
        withEvalRuntimeBudget({ maxSteps: 2 }, () => {
          const r = callTranspiledExportFull(exports, "f", [numLit(10)]);
          expect(r.result.shape.k).toBe("unknown");
        });
        return getEvalRuntimeBudgetStats();
      });
      expect(first).toMatchObject({ tripped: "steps", latched: true, trippedLimit: 2 });
      expect(first!.trippedObserved).toBeGreaterThan(2);
      // Parent fallback state stays clean: a child trip must not latch upward.
      expect(getEvalRuntimeBudgetStats()).toMatchObject({
        steps: 0,
        tripped: null,
        latched: false,
      });
      const second = runWithCollectorScopeSync(() => {
        const r = callTranspiledExportFull(exports, "f", [numLit(10)]);
        return { r, stats: getEvalRuntimeBudgetStats() };
      });
      expect(litValue(second.r.result)).toEqual({ ok: true, value: 45 });
      expect(second.stats).toMatchObject({ tripped: null, latched: false });
    } finally {
      restoreOuter();
    }
    expect(getEvalRuntimeBudgetStats()).toBeNull();
    expect(fallbackEvalStore.runtimeBudget).toBeNull();
    expect(activeEvalRuntimeBudgetCount).toBe(0);
  });

  it("honors an outer AbortSignal aborting after child scope creation with combined child signals", () => {
    for (const which of ["outer", "inner"] as const) {
      resetEngineCaches();
      const outerCtl = new AbortController();
      const innerCtl = new AbortController();
      const tick = absFunction(
        [],
        {
          apply: () => {
            (which === "outer" ? outerCtl : innerCtl).abort(`${which}-abort`);
            return numLit(1);
          },
        },
        { name: "tick" },
      );
      const src = `export function f(n) {
        let s = 0;
        for (let i = 0; i < n; i++) s += tick();
        return s;
      }`;
      const exports = runTranspiled(src, { mode: "analyze", envGlobals: { tick } });
      const restoreOuter = installEvalRuntimeBudget({
        maxSteps: 100,
        signal: outerCtl.signal,
      });
      try {
        const { out, fallbacks } = collectFallbacks(() =>
          runWithCollectorScopeSync(() => {
            expect(getEvalRuntimeBudgetStats()?.signalAborted).toBe(false);
            return withEvalCancelSignal(innerCtl.signal, () => {
              const r = callTranspiledExportFull(exports, "f", [numLit(10)]);
              const stats = getEvalRuntimeBudgetStats();
              expect(stats).toMatchObject({
                tripped: "cancel",
                trippedReason: `${which}-abort`,
                trippedLimit: null,
                trippedObserved: null,
                latched: true,
                signalAborted: true,
              });
              expect(isEvalRuntimeAborted()).toBe(true);
              return r;
            });
          }),
        );
        expect(out.result.shape.k).toBe("unknown");
        expect(
          fallbacks.some(
            (f) => f.reason === "eval-aborted" && f.message.includes(`${which}-abort`),
          ),
        ).toBe(true);
      } finally {
        restoreOuter();
      }
      expect(getEvalRuntimeBudgetStats()).toBeNull();
      expect(activeEvalRuntimeBudgetCount).toBe(0);
      const normal = callTranspiledExportFull(exports, "f", [numLit(2)]);
      expect(litValue(normal.result)).toEqual({ ok: true, value: 2 });
    }
  });

  it("cleans up export/module entry options and thrown wrappers within an open scope", () => {
    const exports = runTranspiled(LOOP_SRC, { mode: "analyze" });
    const moduleLoop = `let s = 0; for (let i = 0; i < 5; i++) s += i; export const x = s;`;
    runWithCollectorScopeSync(() => {
      expect(getEvalRuntimeBudgetStats()).toBeNull();
      const aborted = callTranspiledExportFull(exports, "f", [numLit(10)], {
        runtimeBudget: { maxSteps: 2 },
      });
      expect(aborted.result.shape.k).toBe("unknown");
      expect(getEvalRuntimeBudgetStats()).toBeNull();
      const normal = callTranspiledExportFull(exports, "f", [numLit(10)]);
      expect(litValue(normal.result)).toEqual({ ok: true, value: 45 });
      const abortedModule = new AbortController();
      abortedModule.abort("module-option-cancel");
      expect(
        tryRunTranspiled(moduleLoop, {
          mode: "analyze",
          cancelSignal: abortedModule.signal,
        }),
      ).toBeUndefined();
      expect(getEvalRuntimeBudgetStats()).toBeNull();
      expect(
        tryRunTranspiled(moduleLoop, {
          mode: "exec",
          runtimeBudget: { maxSteps: 1 },
        }),
      ).toBeUndefined();
      expect(getEvalRuntimeBudgetStats()).toBeNull();
      expect(() =>
        withEvalRuntimeBudget({ maxSteps: 10 }, () => {
          throw new Error("body-fail");
        }),
      ).toThrow("body-fail");
      expect(getEvalRuntimeBudgetStats()).toBeNull();
      expect(() =>
        withEvalCancelSignal(new AbortController().signal, () => {
          throw new Error("cancel-body-fail");
        }),
      ).toThrow("cancel-body-fail");
      expect(getEvalRuntimeBudgetStats()).toBeNull();
      const after = callTranspiledExportFull(exports, "f", [numLit(10)]);
      expect(litValue(after.result)).toEqual({ ok: true, value: 45 });
    });
    expect(getEvalRuntimeBudgetStats()).toBeNull();
    expect(activeEvalRuntimeBudgetCount).toBe(0);
  });

  it("restores the outer signal after an inner cancel scope exits", () => {
    const exports = runTranspiled(LOOP_SRC, { mode: "analyze" });
    const outerCtl = new AbortController();
    const innerCtl = new AbortController();
    const restore = installEvalRuntimeBudget({ signal: outerCtl.signal });
    try {
      runWithCollectorScopeSync(() => {
        withEvalCancelSignal(innerCtl.signal, () => {
          const r = callTranspiledExportFull(exports, "f", [numLit(4)]);
          expect(litValue(r.result)).toEqual({ ok: true, value: 6 });
          expect(getEvalRuntimeBudgetStats()?.signalAborted).toBe(false);
        });
        outerCtl.abort("after-inner-restore");
        const r = callTranspiledExportFull(exports, "f", [numLit(4)]);
        expect(r.result.shape.k).toBe("unknown");
        expect(getEvalRuntimeBudgetStats()).toMatchObject({
          tripped: "cancel",
          trippedReason: "after-inner-restore",
          latched: true,
          signalAborted: true,
        });
      });
    } finally {
      restore();
    }
    expect(getEvalRuntimeBudgetStats()).toBeNull();
    expect(activeEvalRuntimeBudgetCount).toBe(0);
  });

  it("detaches cloned budget state when an async collector scope rejects", async () => {
    const restore = installEvalRuntimeBudget({ maxSteps: 5 });
    try {
      await expect(
        runWithCollectorScope(async () => {
          expect(activeEvalRuntimeBudgetCount).toBe(2);
          await Promise.resolve();
          expect(getEvalRuntimeBudgetStats()?.maxSteps).toBe(5);
          throw new Error("async-scope-fail");
        }),
      ).rejects.toThrow("async-scope-fail");
      expect(activeEvalRuntimeBudgetCount).toBe(1);
      expect(fallbackEvalStore.runtimeBudget).not.toBeNull();
    } finally {
      restore();
    }
    expect(activeEvalRuntimeBudgetCount).toBe(0);
    expect(getEvalRuntimeBudgetStats()).toBeNull();
  });

  it("resetEvalRuntimeBudgetForTest clears active scope + fallback and detaches counters", () => {
    const restore = installEvalRuntimeBudget({ maxSteps: 5 });
    expect(activeEvalRuntimeBudgetCount).toBe(1);
    // A throwing child scope must still detach its cloned state.
    expect(() =>
      runWithCollectorScopeSync(() => {
        expect(activeEvalRuntimeBudgetCount).toBe(2);
        throw new Error("scope-fail");
      }),
    ).toThrow("scope-fail");
    expect(activeEvalRuntimeBudgetCount).toBe(1);
    runWithCollectorScopeSync(() => {
      expect(getEvalRuntimeBudgetStats()?.maxSteps).toBe(5);
      expect(activeEvalRuntimeBudgetCount).toBe(2);
      resetEvalRuntimeBudgetForTest();
      expect(getEvalRuntimeBudgetStats()).toBeNull();
      expect(fallbackEvalStore.runtimeBudget).toBeNull();
      expect(activeEvalRuntimeBudgetCount).toBe(0);
    });
    expect(activeEvalRuntimeBudgetCount).toBe(0);
    restore(); // idempotent after reset (attached guard prevents negative count)
    expect(activeEvalRuntimeBudgetCount).toBe(0);
    expect(getEvalRuntimeBudgetStats()).toBeNull();
  });
});

describe("remaining runtime tick coverage", () => {
  it("charges array copyWithin/join loops that previously lacked ticks", () => {
    const bodies = [
      `return a.copyWithin(0, 5);`,
      `return a.join(",");`,
    ];
    for (const body of bodies) {
      resetEngineCaches();
      const tuple = abs(
        { k: "tuple", elements: Array.from({ length: 20 }, (_, i) => numLit(i)) },
        undefined,
        undefined,
        "exact",
      );
      const exports = runTranspiled(`export function f(a) { ${body} }`, {
        mode: "analyze",
      });
      let result: ReturnType<typeof callTranspiledExportFull> | undefined;
      runWithCollectorScopeSync(() => {
        withEvalRuntimeBudget({ maxSteps: 12 }, () => {
          result = callTranspiledExportFull(exports, "f", [tuple], { shareArgs: true });
          const stats = getEvalRuntimeBudgetStats();
          expect(stats).toMatchObject({
            tripped: "steps",
            trippedLimit: 12,
            latched: true,
          });
          expect(stats!.trippedObserved).toBeGreaterThan(12);
        });
      });
      expect(result?.result.shape.k).toBe("unknown");
    }
  });

  it("charges step and heap ticks in collection constructor expansion", () => {
    const tuple = abs(
      { k: "tuple", elements: Array.from({ length: 20 }, (_, i) => numLit(i)) },
      undefined,
      undefined,
      "exact",
    );
    const restoreSteps = installEvalRuntimeBudget({ maxSteps: 4 });
    try {
      expect(() => makeSetAbs(tuple)).toThrow(EvalRuntimeAbortError);
      const stats = getEvalRuntimeBudgetStats();
      expect(stats).toMatchObject({ tripped: "steps", trippedLimit: 4 });
      expect(stats!.trippedObserved).toBeGreaterThan(4);
    } finally {
      restoreSteps();
    }
    const restoreHeap = installEvalRuntimeBudget({ maxHeapBytes: 600 });
    try {
      expect(() => makeSetAbs(tuple)).toThrow(EvalRuntimeAbortError);
      const stats = getEvalRuntimeBudgetStats();
      expect(stats).toMatchObject({ tripped: "heap", trippedLimit: 600 });
      expect(stats!.heapBytes).toBeGreaterThan(600);
      expect(stats!.trippedObserved).toBe(stats!.heapBytes);
    } finally {
      restoreHeap();
    }
  });

  it("charges collection forEach callback ticks and exposes eval-aborted fallback", () => {
    const setAbs = makeSetAbs(
      abs(
        { k: "tuple", elements: [1, 2, 3, 4, 5, 6].map((n) => numLit(n)) },
        undefined,
        undefined,
        "exact",
      ),
    );
    const src = `export function f(s) {
      let n = 0;
      s.forEach((v) => { n += v; });
      return n;
    }`;
    const exports = runTranspiled(src, { mode: "analyze" });
    let result: ReturnType<typeof callTranspiledExportFull> | undefined;
    const { fallbacks } = collectFallbacks(() => {
      runWithCollectorScopeSync(() => {
        withEvalRuntimeBudget({ maxSteps: 3 }, () => {
          result = callTranspiledExportFull(exports, "f", [setAbs], { shareArgs: true });
          expect(getEvalRuntimeBudgetStats()?.tripped).toBe("steps");
        });
      });
      return undefined;
    });
    expect(result?.result.shape.k).toBe("unknown");
    expect(fallbacks.some((f) => f.reason === "eval-aborted")).toBe(true);
  });
});

describe("heap byte accounting coverage", () => {
  it("charges $copy inline slot fills and trips on a large copied object", () => {
    const slots: Record<string, { value: Abs }> = {};
    for (let i = 0; i < 40; i++) slots[`k${i}`] = { value: numLit(i) };
    const source = objOf(slots);
    withEvalRuntimeBudget({ maxHeapBytes: 1500 }, () => {
      expect(() => $copy(source)).toThrow(EvalRuntimeAbortError);
      const stats = getEvalRuntimeBudgetStats();
      expect(stats).toMatchObject({ tripped: "heap", trippedLimit: 1500 });
      expect(stats!.heapBytes).toBeGreaterThan(1500);
      expect(stats!.trippedObserved).toBe(stats!.heapBytes);
    });
  });

  it("charges $copy recursively across a copied object graph", () => {
    const leaves: Abs[] = [];
    for (let n = 0; n < 4; n++) {
      const leafSlots: Record<string, { value: Abs }> = {};
      for (let i = 0; i < 12; i++) leafSlots[`v${i}`] = { value: numLit(i) };
      leaves.push(objOf(leafSlots));
    }
    const rootSlots: Record<string, { value: Abs }> = {};
    for (let i = 0; i < leaves.length; i++) rootSlots[`c${i}`] = { value: leaves[i]! };
    const root = objOf(rootSlots);
    withEvalRuntimeBudget({ maxHeapBytes: 2500 }, () => {
      expect(() => $copy(root)).toThrow(EvalRuntimeAbortError);
      const stats = getEvalRuntimeBudgetStats();
      expect(stats).toMatchObject({ tripped: "heap", trippedLimit: 2500 });
      expect(stats!.heapBytes).toBeGreaterThan(2500);
    });
  });

  it("charges post-birth object slot growth", () => {
    const target = objOf({});
    const values = Array.from({ length: 10 }, (_, i) => numLit(i));
    withEvalRuntimeBudget({ maxHeapBytes: 250 }, () => {
      expect(() => {
        for (let i = 0; i < values.length; i++) $set(target, `k${i}`, values[i]!);
      }).toThrow(EvalRuntimeAbortError);
      const stats = getEvalRuntimeBudgetStats();
      expect(stats).toMatchObject({ tripped: "heap", trippedLimit: 250 });
      expect(stats!.heapBytes).toBeGreaterThan(250);
    });
  });

  it("charges post-birth array-like and tuple growth", () => {
    const like = objOf({ length: { value: numLit(0) } });
    const values = Array.from({ length: 10 }, (_, i) => numLit(i));
    withEvalRuntimeBudget({ maxHeapBytes: 250 }, () => {
      expect(() => {
        for (let i = 0; i < values.length; i++) {
          $arrMutContainer(like, "push", [values[i]!]);
        }
      }).toThrow(EvalRuntimeAbortError);
      const stats = getEvalRuntimeBudgetStats();
      expect(stats).toMatchObject({ tripped: "heap", trippedLimit: 250 });
      expect(stats!.heapBytes).toBeGreaterThan(250);
    });
    const tuple = abs({ k: "tuple", elements: [] }, undefined, undefined, "exact");
    withEvalRuntimeBudget({ maxHeapBytes: 400 }, () => {
      expect(() => {
        for (let i = 0; i < values.length; i++) {
          $arrMutContainer(tuple, "push", [values[i]!]);
        }
      }).toThrow(EvalRuntimeAbortError);
      const stats = getEvalRuntimeBudgetStats();
      expect(stats).toMatchObject({ tripped: "heap", trippedLimit: 400 });
      expect(stats!.heapBytes).toBeGreaterThan(400);
    });
  });

  it("charges post-birth Map and Set entry additions", () => {
    const values = Array.from({ length: 10 }, (_, i) => numLit(i));
    const map = makeMapAbs();
    withEvalRuntimeBudget({ maxHeapBytes: 500 }, () => {
      expect(() => {
        for (let i = 0; i < values.length; i++) {
          mapSetEntry(map, values[i]!, values[i]!);
        }
      }).toThrow(EvalRuntimeAbortError);
      const stats = getEvalRuntimeBudgetStats();
      expect(stats).toMatchObject({ tripped: "heap", trippedLimit: 500 });
      expect(stats!.heapBytes).toBeGreaterThan(500);
    });
    const set = makeSetAbs();
    withEvalRuntimeBudget({ maxHeapBytes: 500 }, () => {
      expect(() => {
        for (let i = 0; i < values.length; i++) setAddEntry(set, values[i]!);
      }).toThrow(EvalRuntimeAbortError);
      const stats = getEvalRuntimeBudgetStats();
      expect(stats).toMatchObject({ tripped: "heap", trippedLimit: 500 });
      expect(stats!.heapBytes).toBeGreaterThan(500);
    });
  });

  it("charges cell allocation through Abs birth", () => {
    const init = numLit(1);
    withEvalRuntimeBudget({ maxHeapBytes: 150 }, () => {
      expect(() => $cellNew(init)).toThrow(EvalRuntimeAbortError);
      const stats = getEvalRuntimeBudgetStats();
      expect(stats).toMatchObject({ tripped: "heap", trippedLimit: 150 });
      expect(stats!.heapBytes).toBeGreaterThan(150);
    });
  });

  it("does not double-charge small copy and push allocations", () => {
    const source = objOf({ a: { value: numLit(1) } });
    withEvalRuntimeBudget({ maxHeapBytes: 240 }, () => {
      const copied = $copy(source);
      expect(copied.shape.k).toBe("obj");
      const stats = getEvalRuntimeBudgetStats();
      expect(stats?.tripped).toBeNull();
      expect(stats!.heapBytes).toBeGreaterThan(180);
      expect(stats!.heapBytes).toBeLessThanOrEqual(240);
    });
    const empty = abs({ k: "tuple", elements: [] }, undefined, undefined, "exact");
    const one = numLit(1);
    withEvalRuntimeBudget({ maxHeapBytes: 160 }, () => {
      const grown = $arrMutContainer(empty, "push", [one]);
      expect(grown.shape.k).toBe("tuple");
      const stats = getEvalRuntimeBudgetStats();
      expect(stats?.tripped).toBeNull();
      expect(stats!.heapBytes).toBeGreaterThan(120);
      expect(stats!.heapBytes).toBeLessThanOrEqual(160);
    });
  });

  it("keeps the no-budget default path free of budget state", () => {
    expect(activeEvalRuntimeBudgetCount).toBe(0);
    expect(getEvalRuntimeBudgetStats()).toBeNull();
    const obj = objOf({});
    const value = numLit(1);
    const map = makeMapAbs();
    const set = makeSetAbs();
    const tuple = abs({ k: "tuple", elements: [value] }, undefined, undefined, "exact");
    const copied = $copy(obj);
    expect(copied.shape.k).toBe("obj");
    $set(obj, "x", value);
    expect($arrMutContainer(tuple, "push", [value]).shape.k).toBe("tuple");
    mapSetEntry(map, value, value);
    setAddEntry(set, value);
    expect($cellNew(value).shape.k).toBe("obj");
    expect(activeEvalRuntimeBudgetCount).toBe(0);
    expect(getEvalRuntimeBudgetStats()).toBeNull();
  });
});

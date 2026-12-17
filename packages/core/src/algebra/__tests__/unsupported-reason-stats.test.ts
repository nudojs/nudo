import { describe, it, expect, afterEach } from "vitest";
import {
  checkSource,
  noteEvalFallback,
  pTrue,
  runTranspiled,
  tryRunTranspiled,
} from "../../index.ts";
import {
  getUnsupportedReasonStats,
  noteUnsupportedReason,
  resetUnsupportedReasonStats,
} from "../../internal.ts";
import { runWithCollectorScope } from "../collector-scope.ts";

const EMPTY_STATS = { total: 0, reasons: {} };

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

afterEach(() => {
  resetUnsupportedReasonStats();
});

describe("unsupported reason stats", () => {
  it("records local degradation from analyze-mode transpile", () => {
    resetUnsupportedReasonStats();
    runTranspiled("@dec\nexport class DecoratedStats {} ", { mode: "analyze" });
    expect(getUnsupportedReasonStats()).toEqual({
      total: 1,
      reasons: { decorator: { local: 1, fallback: 0, total: 1 } },
    });
  });

  it("records unsupported eval fallback with fallback channel", () => {
    resetUnsupportedReasonStats();
    const run = tryRunTranspiled("export function f() { using x = foo(); }", {
      mode: "exec",
    });
    expect(run).toBeUndefined();
    expect(getUnsupportedReasonStats()).toEqual({
      total: 1,
      reasons: { using: { local: 0, fallback: 1, total: 1 } },
    });
  });

  it("does not count normal code or unrelated fallback classes", () => {
    resetUnsupportedReasonStats();
    runTranspiled("export function f(x) { return x + 1; }", { mode: "analyze" });
    expect(getUnsupportedReasonStats()).toEqual(EMPTY_STATS);

    checkSource(
      "/t/unsupported-reason-stats-normal.js",
      "export function f(x) { return x + 1; }",
      pTrue,
      { entryThrows: "off" },
    );
    expect(getUnsupportedReasonStats()).toEqual(EMPTY_STATS);

    // module-throw 回落（程序自身抛）
    tryRunTranspiled("this.y = 1; export function f(x) { return x; }", { mode: "exec" });
    // internal 回落（宿主 / 引擎边界）
    noteEvalFallback(new Error("host boom"), "host");
    expect(getUnsupportedReasonStats()).toEqual(EMPTY_STATS);
  });

  it("normalizes keys, keeps dynamic eval distinct, and returns sorted frozen snapshots", () => {
    resetUnsupportedReasonStats();
    noteUnsupportedReason("fork-callee-shadowed:foo", "local");
    noteUnsupportedReason("unsupported:fork-callee-shadowed:bar", "fallback");
    noteUnsupportedReason("fork-dynamic-callee:eval", "local");
    noteUnsupportedReason("unsupported:fork-dynamic-callee", "fallback");
    noteUnsupportedReason("unsupported:decorator", "fallback");

    const stats = getUnsupportedReasonStats();
    expect(stats.total).toBe(5);
    expect(Object.keys(stats.reasons)).toEqual([
      "decorator",
      "fork-callee-shadowed",
      "fork-dynamic-callee",
      "fork-dynamic-callee:eval",
    ]);
    expect(stats.reasons["fork-callee-shadowed"]).toEqual({
      local: 1,
      fallback: 1,
      total: 2,
    });
    expect(stats.reasons["fork-dynamic-callee"]).toEqual({
      local: 0,
      fallback: 1,
      total: 1,
    });
    expect(stats.reasons["fork-dynamic-callee:eval"]).toEqual({
      local: 1,
      fallback: 0,
      total: 1,
    });
    expect(stats.reasons.decorator).toEqual({ local: 0, fallback: 1, total: 1 });
    expect(Object.isFrozen(stats)).toBe(true);
    expect(Object.isFrozen(stats.reasons)).toBe(true);
    expect(Object.isFrozen(stats.reasons.decorator)).toBe(true);

    noteUnsupportedReason("late", "local");
    expect(stats.total).toBe(5);
    expect(Object.keys(stats.reasons)).not.toContain("late");
  });

  it("reset clears only the current scope; interleaved scopes stay isolated", async () => {
    resetUnsupportedReasonStats();
    const aReady = deferred();
    const bReady = deferred();

    const runA = runWithCollectorScope(async () => {
      noteUnsupportedReason("scope-a", "local");
      aReady.resolve();
      await bReady.promise;
      return getUnsupportedReasonStats();
    });

    const runB = runWithCollectorScope(async () => {
      await aReady.promise;
      noteUnsupportedReason("scope-b", "fallback");
      const beforeReset = getUnsupportedReasonStats();
      resetUnsupportedReasonStats();
      const afterReset = getUnsupportedReasonStats();
      bReady.resolve();
      return { beforeReset, afterReset };
    });

    const [a, b] = await Promise.all([runA, runB]);
    expect(b.beforeReset).toEqual({
      total: 1,
      reasons: { "scope-b": { local: 0, fallback: 1, total: 1 } },
    });
    expect(b.afterReset).toEqual(EMPTY_STATS);
    expect(a).toEqual({
      total: 1,
      reasons: { "scope-a": { local: 1, fallback: 0, total: 1 } },
    });
  });
});

/**
 * Service-side runtime budget/cancel observability:
 * - env-configured limits abort evaluation without crashing analysis;
 * - analyzer emits explicit `nudo:eval-aborted` warning;
 * - cooperative cancellation before/during analysis yields conservative results;
 * - aborted analyses are not memoized as definitive results.
 */
import { describe, it, expect, afterEach } from "vitest";
import { analyzeFile, analyzeFileWithEvalFailures } from "../analyzer.ts";
import { withEvalCancelSignal } from "@nudojs/core";
import { withTmpProject } from "./tmp-project.ts";
import { join } from "node:path";
import { checkSourceWithEvalGate } from "../check-issues.ts";
import { litValue } from "@nudojs/core";

const ENV_KEYS = [
  "NUDO_EVAL_MAX_STEPS",
  "NUDO_EVAL_MAX_WRITES",
  "NUDO_EVAL_MAX_ALLOCATIONS",
  "NUDO_EVAL_MAX_HEAP_BYTES",
  "NUDO_EVAL_MAX_WALL_MS",
] as const;

const savedEnv = new Map<string, string | undefined>();

function setEnv(values: Partial<Record<(typeof ENV_KEYS)[number], string>>): void {
  for (const key of ENV_KEYS) {
    if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
    const value = values[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

afterEach(() => {
  for (const key of ENV_KEYS) {
    const prev = savedEnv.get(key);
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  }
  savedEnv.clear();
});

describe("service runtime budget / cancellation", () => {
  it("env max wall budget aborts module loading with nudo:eval-aborted and unknown fallback", () => {
    setEnv({ NUDO_EVAL_MAX_WALL_MS: "0" });
    withTmpProject("nudo-eval-budget-wall-", (dir) => {
      const file = join(dir, "mod.js");
      const source = `export function id(x) { return x; }\n`;
      const result = analyzeFile(file, source);
      const aborted = result.diagnostics.find((d) => d.code === "nudo:eval-aborted");
      expect(aborted).toBeDefined();
      expect(aborted!.severity).toBe("warning");
      expect(aborted!.message).toContain("wall-clock budget");
      expect(result.functions.length).toBeGreaterThan(0);
    });
  });

  it("env max steps aborts a function evaluation mid-loop with diagnostic and gate failure", () => {
    setEnv({ NUDO_EVAL_MAX_STEPS: "3" });
    withTmpProject("nudo-eval-budget-steps-", (dir) => {
      const file = join(dir, "loop.js");
      const source = `// @nudo:case "loop" (10)
export function sum(n) {
  let s = 0;
  for (let i = 0; i < n; i++) s += i;
  return s;
}
`;
      const { analysis, evalFailures } = analyzeFileWithEvalFailures(file, source);
      const aborted = analysis.diagnostics.find((d) => d.code === "nudo:eval-aborted");
      expect(aborted).toBeDefined();
      expect(aborted!.message).toContain("steps");
      expect(evalFailures.some((f) => f.reason === "eval-aborted")).toBe(true);
      const fn = analysis.functions.find((f) => f.name === "sum");
      expect(fn).toBeDefined();
    });
  });

  it("env max heap bytes aborts allocation-heavy analysis with a heap diagnostic", () => {
    setEnv({ NUDO_EVAL_MAX_HEAP_BYTES: "1" });
    withTmpProject("nudo-eval-budget-heap-", (dir) => {
      const file = join(dir, "alloc.js");
      const source = `// @nudo:case "alloc" (8)
export function build(n) {
  const out = {};
  for (let i = 0; i < n; i++) out["k" + i] = { i };
  return out;
}
`;
      const { analysis, evalFailures } = analyzeFileWithEvalFailures(file, source);
      const aborted = analysis.diagnostics.find((d) => d.code === "nudo:eval-aborted");
      expect(aborted).toBeDefined();
      expect(aborted!.message).toContain("heapBytes");
      expect(evalFailures.some((f) => f.reason === "eval-aborted")).toBe(true);
      const fn = analysis.functions.find((f) => f.name === "build");
      expect(fn).toBeDefined();
    });
  });

  it("aborted analysis is not memoized as a definitive result", () => {
    setEnv({ NUDO_EVAL_MAX_STEPS: "3" });
    withTmpProject("nudo-eval-budget-cache-", (dir) => {
      const file = join(dir, "loop.js");
      const source = `// @nudo:case "loop" (10)
export function sum(n) {
  let s = 0;
  for (let i = 0; i < n; i++) s += i;
  return s;
}
`;
      const first = analyzeFile(file, source);
      expect(first.diagnostics.some((d) => d.code === "nudo:eval-aborted")).toBe(true);
      // Clear env and re-analyze the same file/source: if the aborted result had
      // been cached, the exact witness would not come back.
      setEnv({});
      const second = analyzeFile(file, source);
      expect(second.diagnostics.some((d) => d.code === "nudo:eval-aborted")).toBe(false);
      const fn = second.functions.find((f) => f.name === "sum");
      expect(fn).toBeDefined();
      const value = litValue(fn!.cases[0]!.abs);
      expect(value).toEqual({ ok: true, value: 45 });
    });
  });

  it("checkSourceWithEvalGate folds eval-aborted as a fail-closed error", () => {
    setEnv({ NUDO_EVAL_MAX_WALL_MS: "0" });
    const gate = checkSourceWithEvalGate(
      "/tmp/runtime-budget-gate.js",
      `export function f(n) { return n + 1; }\n`,
    );
    expect(gate.evalFailures.some((f) => f.reason === "eval-aborted")).toBe(true);
    expect(gate.report.ok).toBe(false);
    expect(gate.report.issues.some((i) => i.code === "nudo:eval-aborted")).toBe(true);
  });

  it("cancellation before analysis yields conservative result + warning, never a throw", () => {
    const controller = new AbortController();
    controller.abort("before-analysis");
    withTmpProject("nudo-eval-cancel-", (dir) => {
      const file = join(dir, "cancel.js");
      const source = `export function f(n) { return n + 1; }\n`;
      const result = withEvalCancelSignal(controller.signal, () => analyzeFile(file, source));
      const aborted = result.diagnostics.find((d) => d.code === "nudo:eval-aborted");
      expect(aborted).toBeDefined();
      expect(aborted!.message).toContain("cancelled");
    });
  });
});

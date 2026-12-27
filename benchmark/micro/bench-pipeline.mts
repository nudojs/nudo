/**
 * Pipeline micro-benchmark: same-fixture phases for analyzeFile / checkSource /
 * dts projection / guard projection.
 *
 * Fixtures: w1, w3-50, w3-200 (synthetic) and commander (node_modules real file).
 * Protocol per {fixture, phase}:
 *   - 3 warmups (JIT/lazy init, unmeasured)
 *   - 15 measured calls (5 for w3-200 / commander); before each measured call
 *     clear clearAnalysisFileCache / clearEvalCache / resetCheckSourceMemo /
 *     resetParseSourceCache, so each sample is a cold call
 *   - report median/min/p95 of the cold samples (coldMs = first sample)
 * Invariants (functions, diagnostics, check issue codes, dts line count, guard
 * entry parity) are asserted on the first cold sample; a failed invariant
 * exits 1 so a fast-but-degraded run cannot pass.
 *
 * stdout: stable JSON (`nudo-micro-pipeline-v1`) for gate consumption.
 * Run: npx tsx benchmark/micro/bench-pipeline.mts
 *      node benchmark/micro/bench-pipeline.mts  (self re-execs via local tsx)
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { performance } from "node:perf_hooks";
import { w1Nudo, w3Nudo } from "./fixtures.mjs";

const ROOT = join(import.meta.dirname, "..", "..");
const OUT_DIR = join(ROOT, "benchmark", "micro", "out");
const TSX_REEXEC_ENV = "NUDO_MICRO_PIPELINE_TSX";

// Node's built-in type stripping cannot load packages/core source (parameter
// properties), so plain `node bench-pipeline.mts` re-execs under the repo's
// tsx convention. Under tsx this branch is a no-op.
const underTsx = process.execArgv.some((arg) => arg.includes("tsx"));
if (!underTsx && !process.env[TSX_REEXEC_ENV]) {
  const tsxBin = join(
    ROOT,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "tsx.cmd" : "tsx",
  );
  if (existsSync(tsxBin)) {
    const child = spawnSync(tsxBin, [import.meta.filename, ...process.argv.slice(2)], {
      stdio: "inherit",
      env: { ...process.env, [TSX_REEXEC_ENV]: "1" },
    });
    process.exit(child.status ?? 1);
  }
}

const WARMUPS = 3;
const REPS_SMALL = 15;
const REPS_LARGE = 5;

type PhaseName = "analyzeFile" | "checkSource" | "dts" | "guard";

type ExpectedInvariants = {
  analyzeFunctions: number;
  analyzeDiagnosticCodes: string[];
  checkFunctions: number;
  checkIssueCodes: string[];
  checkOk: boolean;
  dtsLines: number;
};

type FixtureSpec = {
  label: string;
  path: string;
  source: string;
  reps: number;
  expected: ExpectedInvariants;
};

type PhaseResult = {
  fixture: string;
  phase: PhaseName;
  reps: number;
  warmups: number;
  coldMs: number;
  medianMs: number;
  minMs: number;
  p95Ms: number;
  meta: Record<string, unknown>;
};

type GuardRuntime =
  | {
      status: "measured";
      projectGuard: (entries: unknown[], options?: unknown) => {
        code: string;
        diagnostics: readonly unknown[];
        entries: readonly { name?: string; validate?: string }[];
      };
      resolveEntrySemantics: (fn: unknown, contract?: unknown, surface?: unknown) => unknown;
    }
  | { status: "unavailable"; note: string };

function round3(x: number): number {
  return Math.round(x * 1000) / 1000;
}

function sortedCodes(codes: Array<string | undefined>): string[] {
  return [...new Set(codes.map((c) => c ?? "(none)"))].sort();
}

function summarize(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const n = sorted.length;
  const mid = n >> 1;
  const median = n % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  const p95Index = Math.min(n - 1, Math.ceil(n * 0.95) - 1);
  return {
    medianMs: round3(median),
    minMs: round3(sorted[0]!),
    p95Ms: round3(sorted[p95Index]!),
  };
}

function sameStrings(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function invariantError(fixture: string, phase: PhaseName, failures: string[]): never {
  throw new Error(
    `Invariant failure [${fixture}/${phase}]:\n${failures.map((f) => `  - ${f}`).join("\n")}`,
  );
}

function buildFixtures(): FixtureSpec[] {
  mkdirSync(OUT_DIR, { recursive: true });
  const w1Path = join(OUT_DIR, "w1_nudo.js");
  const w3_50Path = join(OUT_DIR, "w3_nudo_50.js");
  const w3_200Path = join(OUT_DIR, "w3_nudo_200.js");
  const w1Src = w1Nudo();
  const w3_50Src = w3Nudo(50);
  const w3_200Src = w3Nudo(200);
  writeFileSync(w1Path, w1Src);
  writeFileSync(w3_50Path, w3_50Src);
  writeFileSync(w3_200Path, w3_200Src);

  const fixtures: FixtureSpec[] = [
    {
      label: "w1",
      path: w1Path,
      source: w1Src,
      reps: REPS_SMALL,
      expected: {
        analyzeFunctions: 1,
        analyzeDiagnosticCodes: [],
        checkFunctions: 1,
        checkIssueCodes: [],
        checkOk: true,
        dtsLines: 7,
      },
    },
    {
      label: "w3-50",
      path: w3_50Path,
      source: w3_50Src,
      reps: REPS_SMALL,
      expected: {
        analyzeFunctions: 50,
        analyzeDiagnosticCodes: [],
        checkFunctions: 50,
        checkIssueCodes: [],
        checkOk: true,
        dtsLines: 300,
      },
    },
    {
      label: "w3-200",
      path: w3_200Path,
      source: w3_200Src,
      reps: REPS_LARGE,
      expected: {
        analyzeFunctions: 200,
        analyzeDiagnosticCodes: [],
        checkFunctions: 200,
        checkIssueCodes: [],
        checkOk: true,
        dtsLines: 1200,
      },
    },
  ];

  // Same real fixture as bench-analyze.mts / bench-memo.mts when commander is installed.
  const commanderPath = join(ROOT, "node_modules", "commander", "lib", "command.js");
  if (existsSync(commanderPath)) {
    fixtures.push({
      label: "commander",
      path: commanderPath,
      source: readFileSync(commanderPath, "utf-8"),
      reps: REPS_LARGE,
      expected: {
        analyzeFunctions: 100,
        analyzeDiagnosticCodes: [
          "nudo:builtin-unknown",
          "nudo:capability-denied",
          "nudo:contract-entry-only",
          "nudo:unknown-recv",
        ],
        checkFunctions: 101,
        checkIssueCodes: [
          "nudo:entry-may-throw",
          "nudo:opaque-result",
          "nudo:unknown-inference",
        ],
        checkOk: false,
        dtsLines: 566,
      },
    });
  }
  return fixtures;
}

async function loadGuard(serviceEmit: {
  resolveEntrySemantics?: unknown;
}): Promise<GuardRuntime> {
  // Guard runtime is optional: dynamic import only, never a static unresolved import.
  try {
    const guard = (await import(join(ROOT, "packages", "service", "src", "emit", "projection", "index.ts"))) as {
      projectGuard?: unknown;
    };
    if (typeof guard.projectGuard !== "function") {
      return {
        status: "unavailable",
        note:
          "guard projection phase intentionally absent: @nudojs/service/emit/projection has no runtime projectGuard export; no fallback is timed.",
      };
    }
    if (typeof serviceEmit.resolveEntrySemantics !== "function") {
      return {
        status: "unavailable",
        note:
          "guard projection phase intentionally absent: @nudojs/service/emit has no resolveEntrySemantics export; no fallback is timed.",
      };
    }
    return {
      status: "measured",
      projectGuard: guard.projectGuard as never,
      resolveEntrySemantics: serviceEmit.resolveEntrySemantics as never,
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      status: "unavailable",
      note:
        `guard projection phase intentionally absent: @nudojs/service/emit/projection runtime API unavailable (${reason}); no fallback is timed.`,
    };
  }
}

async function main() {
  const service = await import(join(ROOT, "packages", "service", "src", "index.ts"));
  const core = await import(join(ROOT, "packages", "core", "src", "index.ts"));
  const emit = await import(join(ROOT, "packages", "service", "src", "emit", "index.ts"));

  const {
    analyzeFile,
    clearAnalysisFileCache,
    clearEvalCache,
    defaultLoadModule,
  } = service as {
    analyzeFile: (path: string, source: string) => { functions: any[]; diagnostics: any[] };
    clearAnalysisFileCache: () => void;
    clearEvalCache: () => void;
    defaultLoadModule: (spec: string, fromFile: string) => string | undefined;
  };
  const { checkSource, pTrue, resetCheckSourceMemo, resetParseSourceCache } = core as {
    checkSource: (
      path: string,
      source: string,
      phi: unknown,
      opts: { loadModule: unknown; fromFile: string },
    ) => {
      file: string;
      issues: Array<{ code?: string }>;
      ok: boolean;
      summary: { functions: number };
    };
    pTrue: unknown;
    resetCheckSourceMemo: () => void;
    resetParseSourceCache?: () => void;
  };
  const { generateDts } = emit as {
    generateDts: (result: unknown) => string;
  };

  const resetAllCaches = () => {
    clearAnalysisFileCache();
    clearEvalCache();
    resetCheckSourceMemo();
    resetParseSourceCache?.();
  };

  const fixtures = buildFixtures();
  const guard = await loadGuard(emit as { resolveEntrySemantics?: unknown });
  if (guard.status === "unavailable") console.error(guard.note);

  // One tiny throwaway analysis warms JIT/lazy module init before the first
  // cold phase; every phase below still resets caches before its cold call.
  if (fixtures.length > 0) {
    resetAllCaches();
    analyzeFile(fixtures[0]!.path, fixtures[0]!.source);
  }

  const results: PhaseResult[] = [];

  for (const fixture of fixtures) {
    const { label, path, source, reps, expected } = fixture;

    // --- analyzeFile ---
    const analyzeValidate = (result: { functions: any[]; diagnostics: any[] }) => {
      const failures: string[] = [];
      const fnCount = result.functions.length;
      const diagCodes = sortedCodes(result.diagnostics.map((d) => d.code));
      if (fnCount !== expected.analyzeFunctions) {
        failures.push(`analyze functions ${fnCount} != expected ${expected.analyzeFunctions}`);
      }
      if (!sameStrings(diagCodes, expected.analyzeDiagnosticCodes)) {
        failures.push(
          `analyze diagnostic codes [${diagCodes.join(", ")}] != expected [${expected.analyzeDiagnosticCodes.join(", ")}]`,
        );
      }
      if (failures.length > 0) invariantError(label, "analyzeFile", failures);
      return { functions: fnCount, diagnosticCodes: diagCodes };
    };
    const analyzePhase = await measurePhase(
      label,
      "analyzeFile",
      reps,
      resetAllCaches,
      () => analyzeFile(path, source),
      analyzeValidate,
    );
    results.push(analyzePhase.result);
    // The cold analysis result feeds the pure projection phases.
    const prepared = analyzePhase.coldOutput;
    const functions: any[] = prepared.functions;

    // --- checkSource ---
    {
      const opts = { loadModule: defaultLoadModule, fromFile: path };
      const validate = (report: ReturnType<typeof checkSource>) => {
        const failures: string[] = [];
        if (report.file !== path) failures.push(`report.file ${report.file} != ${path}`);
        if (report.summary.functions !== expected.checkFunctions) {
          failures.push(
            `check functions ${report.summary.functions} != expected ${expected.checkFunctions}`,
          );
        }
        if (report.ok !== expected.checkOk) {
          failures.push(`check ok ${report.ok} != expected ${expected.checkOk}`);
        }
        const issueCodes = sortedCodes(report.issues.map((i) => i.code));
        if (!sameStrings(issueCodes, expected.checkIssueCodes)) {
          failures.push(
            `check issue codes [${issueCodes.join(", ")}] != expected [${expected.checkIssueCodes.join(", ")}]`,
          );
        }
        if (failures.length > 0) invariantError(label, "checkSource", failures);
        return {
          functions: report.summary.functions,
          issueCount: report.issues.length,
          issueCodes,
          ok: report.ok,
        };
      };
      results.push(
        (
          await measurePhase(
            label,
            "checkSource",
            reps,
            resetAllCaches,
            () => checkSource(path, source, pTrue, opts),
            validate,
          )
        ).result,
      );
    }

    // --- dts projection ---
    {
      const validate = (dts: string) => {
        const failures: string[] = [];
        if (typeof dts !== "string" || dts.length === 0) failures.push("dts output is empty");
        if (typeof dts === "string" && !dts.endsWith("\n")) failures.push("dts output lacks trailing newline");
        const lines = typeof dts === "string" ? dts.split("\n").length - 1 : -1;
        if (lines !== expected.dtsLines) {
          failures.push(`dts lines ${lines} != expected ${expected.dtsLines}`);
        }
        if (failures.length > 0) invariantError(label, "dts", failures);
        return { lines, chars: dts.length };
      };
      results.push(
        (
          await measurePhase(
            label,
            "dts",
            reps,
            resetAllCaches,
            () => generateDts(prepared),
            validate,
          )
        ).result,
      );
    }

    // --- guard projection (optional runtime phase) ---
    if (guard.status === "measured") {
      let guardEntries: unknown[];
      try {
        guardEntries = functions.map((fn) =>
          guard.resolveEntrySemantics(fn, undefined, undefined),
        );
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        invariantError(label, "guard", [`resolveEntrySemantics failed: ${reason}`]);
      }
      const validate = (projection: ReturnType<typeof guard.projectGuard>) => {
        const failures: string[] = [];
        if (!projection || typeof projection.code !== "string" || projection.code.length === 0) {
          failures.push("guard projection code is empty");
        }
        if (typeof projection?.code === "string" && !projection.code.endsWith("\n")) {
          failures.push("guard projection code lacks trailing newline");
        }
        if (!Array.isArray(projection?.entries)) {
          failures.push("guard projection entries missing");
        } else {
          if (projection.entries.length !== functions.length) {
            failures.push(
              `guard entries ${projection.entries.length} != analysis functions ${functions.length}`,
            );
          }
          const names = projection.entries.map((e) => e.name);
          const fnNames = functions.map((fn) => fn.name);
          if (!sameStrings(names as string[], fnNames as string[])) {
            failures.push("guard entry names do not match analyzed function names");
          }
          if (!projection.entries.every((e) => typeof e.validate === "string" && e.validate.length > 0)) {
            failures.push("guard entry missing validate name");
          }
        }
        if (failures.length > 0) invariantError(label, "guard", failures);
        return {
          entries: projection.entries.length,
          guardDiagnostics: projection.diagnostics.length,
          lines: projection.code.split("\n").length - 1,
        };
      };
      results.push(
        (
          await measurePhase(
            label,
            "guard",
            reps,
            resetAllCaches,
            () => guard.projectGuard(guardEntries),
            validate,
          )
        ).result,
      );
    }
  }

  const report = {
    schema: "nudo-micro-pipeline-v1",
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    protocol: {
      warmups: WARMUPS,
      repsSmall: REPS_SMALL,
      repsLarge: REPS_LARGE,
      p95: "nearest-rank",
      order: "3 warmups → reps × (clear caches → cold timed call)",
      coldCacheReset: ["clearAnalysisFileCache", "clearEvalCache", "resetCheckSourceMemo", "resetParseSourceCache"],
      dtsApi: "generateDts(analyzeFileResult)",
      guardApi: guard.status === "measured" ? "projectGuard(resolveEntrySemantics(...))" : null,
    },
    fixtures: fixtures.map((f) => ({
      name: f.label,
      path: relative(ROOT, f.path),
      reps: f.reps,
      expected: f.expected,
    })),
    guard,
    invariants: { ok: true },
    results,
  };
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
}

async function measurePhase<T>(
  fixture: string,
  phase: PhaseName,
  reps: number,
  resetCaches: () => void,
  run: () => T,
  validate: (output: T) => Record<string, unknown>,
): Promise<{ result: PhaseResult; coldOutput: T }> {
  // Warm JIT/lazy paths first, then clear caches before every measured sample
  // so each repetition measures the cold pipeline (and the median absorbs
  // single-sample scheduler/GC noise).
  resetCaches();
  for (let i = 0; i < WARMUPS; i++) run();

  const samples: number[] = [];
  let coldOut: T | undefined;
  let meta: Record<string, unknown> | undefined;
  for (let i = 0; i < reps; i++) {
    resetCaches();
    const t = performance.now();
    const out = run();
    samples.push(performance.now() - t);
    if (i === 0) {
      coldOut = out;
      meta = validate(out);
    }
  }
  const stats = summarize(samples);
  return {
    coldOutput: coldOut!,
    result: {
      fixture,
      phase,
      reps,
      warmups: WARMUPS,
      coldMs: round3(samples[0]!),
      medianMs: stats.medianMs,
      minMs: stats.minMs,
      p95Ms: stats.p95Ms,
      meta: meta!,
    },
  };
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});

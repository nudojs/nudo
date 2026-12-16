/**
 * Pipeline micro-benchmark gate — fail only on regressions or invariant failures.
 *
 * Runs benchmark/micro/bench-pipeline.mts (or consumes a saved report with
 * --report <path>), compares per-{fixture,phase} coldMs/medianMs against
 * benchmark/micro/budgets.json, and fails when worse than the envelope:
 *   local limit = max(baseline × 1.15, 30ms)
 *   CI    limit = max(baseline × 3.0,  30ms)   (GITHUB_ACTIONS)
 * Never fails for being faster than baseline. Invariant failures never pass.
 *
 * Usage:
 *   node benchmark/micro/gate.mjs
 *   node benchmark/micro/gate.mjs --report <report.json>
 *   node benchmark/micro/gate.mjs --update-baseline   # seed/raise only, never tighten
 *   node benchmark/micro/gate.mjs --allow-uniform-shift
 * Exit 0 = within envelope · exit 1 = regression / invariant / input error.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { detectUniformShift, formatUniformShiftHint } from "../src/noise.js";

const BENCH_DIR = import.meta.dirname;
const ROOT = join(BENCH_DIR, "..", "..");
const HARNESS = join(BENCH_DIR, "bench-pipeline.mts");
const BUDGETS = join(BENCH_DIR, "budgets.json");

const REPORT_SCHEMA = "nudo-micro-pipeline-v1";
const BUDGETS_SCHEMA = "nudo-micro-pipeline-budgets-v1";
const LOCAL_SLACK = 1.15;
const CI_SLACK = 3.0;
const TIME_SLACK = process.env.GITHUB_ACTIONS ? CI_SLACK : LOCAL_SLACK;
const TIME_FLOOR_MS = 30;
const METRICS = ["medianMs"];
const PHASES = ["analyzeFile", "checkSource", "dts", "guard"];

const args = process.argv.slice(2);
let reportArg;
let updateBaseline = false;
let allowUniformShift = false;
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--report") {
    reportArg = args[++i];
    if (!reportArg) {
      console.error("Gate: --report requires a path");
      process.exit(1);
    }
  } else if (arg.startsWith("--report=")) {
    reportArg = arg.slice("--report=".length);
  } else if (arg === "--update-baseline") {
    updateBaseline = true;
  } else if (arg === "--allow-uniform-shift") {
    allowUniformShift = true;
  } else {
    console.error(`Gate: unknown argument ${arg}`);
    process.exit(1);
  }
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function round3(x) {
  return Math.round(x * 1000) / 1000;
}

function runHarness() {
  const tsxBin = join(
    ROOT,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "tsx.cmd" : "tsx",
  );
  const useLocal = existsSync(tsxBin);
  const cmd = useLocal ? tsxBin : "npx";
  const cmdArgs = useLocal ? [HARNESS] : ["tsx", HARNESS];
  const res = spawnSync(cmd, cmdArgs, {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, NUDO_MICRO_PIPELINE_TSX: "1" },
  });
  if (res.stderr) process.stderr.write(res.stderr);
  if (res.error) {
    console.error(`Gate: failed to launch harness (${cmd}): ${res.error.message}`);
    process.exit(1);
  }
  if (res.status !== 0) {
    console.error(`Gate: harness failed with exit ${res.status ?? "signal"}`);
    process.exit(1);
  }
  try {
    return JSON.parse(res.stdout);
  } catch (err) {
    console.error(`Gate: harness produced invalid JSON: ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  }
}

function loadReport() {
  if (reportArg) {
    if (!existsSync(reportArg)) {
      console.error(`Gate: report not found: ${reportArg}`);
      process.exit(1);
    }
    return readJson(reportArg);
  }
  return runHarness();
}

function validateReport(report) {
  const failures = [];
  if (!report || typeof report !== "object") return ["report is not an object"];
  if (report.schema !== REPORT_SCHEMA) {
    failures.push(`report schema ${report.schema ?? "(missing)"} != ${REPORT_SCHEMA}`);
  }
  if (report.invariants?.ok !== true) {
    failures.push("harness invariants did not pass (report.invariants.ok !== true)");
  }
  if (!Array.isArray(report.results) || report.results.length === 0) {
    failures.push("report.results missing or empty");
  } else {
    for (const r of report.results) {
      if (typeof r?.fixture !== "string" || typeof r?.phase !== "string") {
        failures.push(`malformed result entry: ${JSON.stringify(r)}`);
        continue;
      }
      for (const metric of METRICS) {
        if (!Number.isFinite(r[metric]) || r[metric] < 0) {
          failures.push(`malformed result ${r.fixture}/${r.phase}.${metric}`);
        }
      }
    }
  }
  return failures;
}

function hostTag() {
  const cpus = os.cpus();
  return {
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    cpu: cpus[0]?.model ?? "unknown",
    cpuCount: typeof os.availableParallelism === "function" ? os.availableParallelism() : cpus.length,
  };
}

const report = loadReport();
const reportFailures = validateReport(report);
if (reportFailures.length > 0) {
  console.error("Micro pipeline gate FAILED (invalid report):");
  for (const f of reportFailures) console.error("  - " + f);
  process.exit(1);
}

if (updateBaseline) {
  let existing = {};
  if (existsSync(BUDGETS)) {
    existing = readJson(BUDGETS);
    if (existing.schema && existing.schema !== BUDGETS_SCHEMA) {
      console.error(`Gate: unsupported budgets schema ${existing.schema}`);
      process.exit(1);
    }
  }
  const prevBudgets = existing.budgets ?? {};
  const nextBudgets = {};
  for (const fixture of Object.keys(prevBudgets).sort()) {
    for (const phase of Object.keys(prevBudgets[fixture] ?? {}).sort()) {
      nextBudgets[fixture] ??= {};
      nextBudgets[fixture][phase] = { ...prevBudgets[fixture][phase] };
    }
  }

  const reportByKey = new Map(
    report.results.map((r) => [`${r.fixture}/${r.phase}`, r]),
  );
  let added = 0;
  let raised = 0;
  let unchanged = 0;
  for (const key of [...reportByKey.keys()].sort()) {
    const r = reportByKey.get(key);
    const fixture = r.fixture;
    const phase = r.phase;
    nextBudgets[fixture] ??= {};
    const entry = { ...(nextBudgets[fixture][phase] ?? {}) };
    const hadEntry = nextBudgets[fixture][phase] !== undefined;
    for (const metric of METRICS) {
      const measured = round3(r[metric]);
      const prev = entry[metric];
      if (!Number.isFinite(prev)) {
        if (hadEntry) raised++;
        else added++;
        entry[metric] = measured;
      } else if (measured > prev) {
        raised++;
        entry[metric] = measured;
      } else {
        unchanged++;
        entry[metric] = prev; // never tighten an existing budget
      }
      // Counts above are per budget value (coldMs/medianMs), not per phase.
    }
    nextBudgets[fixture][phase] = entry;
  }

  // Stable key order for fixture/phase/metrics.
  const sortedBudgets = {};
  for (const fixture of Object.keys(nextBudgets).sort()) {
    sortedBudgets[fixture] = {};
    for (const phase of PHASES) {
      if (nextBudgets[fixture][phase] === undefined) continue;
      const entry = nextBudgets[fixture][phase];
      sortedBudgets[fixture][phase] = {
        medianMs: entry.medianMs,
      };
    }
    for (const phase of Object.keys(nextBudgets[fixture]).sort()) {
      if (sortedBudgets[fixture][phase] === undefined) {
        sortedBudgets[fixture][phase] = nextBudgets[fixture][phase];
      }
    }
  }

  const next = {
    schema: BUDGETS_SCHEMA,
    note:
      "Trusted single-run seed (never auto-tightened). Gate limits: local baseline × 1.15, CI baseline × 3.0, floor 30ms; faster always passes. --update-baseline only adds/raises entries; delete this file to re-seed from scratch. Re-seed after integration on a quiet host.",
    generatedAt: new Date().toISOString(),
    host: hostTag(),
    slack: { local: LOCAL_SLACK, ci: CI_SLACK },
    timeFloorMs: TIME_FLOOR_MS,
    budgets: sortedBudgets,
  };
  writeFileSync(BUDGETS, JSON.stringify(next, null, 2) + "\n");
  console.log(
    `Micro pipeline budgets updated — values added=${added}, raised=${raised}, unchanged=${unchanged} (never tightened)`,
  );
  process.exit(0);
}

if (!existsSync(BUDGETS)) {
  console.error(
    "Gate: missing benchmark/micro/budgets.json — run `node benchmark/micro/gate.mjs --update-baseline` once on a trusted host, then commit the seed.",
  );
  process.exit(1);
}
const baseline = readJson(BUDGETS);
const baselineFailures = [];
if (baseline.schema !== BUDGETS_SCHEMA) {
  baselineFailures.push(`budgets schema ${baseline.schema ?? "(missing)"} != ${BUDGETS_SCHEMA}`);
}
if (!baseline.budgets || typeof baseline.budgets !== "object") {
  baselineFailures.push("budgets.budgets missing");
}
if (baselineFailures.length > 0) {
  console.error("Micro pipeline gate FAILED (invalid budgets):");
  for (const f of baselineFailures) console.error("  - " + f);
  process.exit(1);
}

if (
  baseline.host &&
  (baseline.host.node !== report.node || baseline.host.platform !== report.platform)
) {
  console.error(
    `Gate note: report host ${report.node}/${report.platform} differs from seeded host ${baseline.host.node}/${baseline.host.platform}; thresholds still apply.`,
  );
}

const failures = [];
const timeMetrics = [];
let timingFailures = 0;
let checked = 0;
let maxLimitRatio = 0;

function checkTime(label, baselineMs, currentMs) {
  if (!Number.isFinite(baselineMs) || baselineMs < 0) {
    failures.push(`${label}: missing/invalid baseline ${baselineMs}`);
    return;
  }
  if (!Number.isFinite(currentMs) || currentMs < 0) {
    failures.push(`${label}: missing/invalid current timing ${currentMs}`);
    return;
  }
  timeMetrics.push({ name: label, baseline: baselineMs, current: currentMs });
  checked++;
  const limit = Math.max(baselineMs * TIME_SLACK, TIME_FLOOR_MS);
  const limitRatio = currentMs / limit;
  if (limitRatio > maxLimitRatio) maxLimitRatio = limitRatio;
  if (currentMs > limit) {
    failures.push(
      `${label} ${currentMs}ms > limit ${limit}ms (baseline ${baselineMs}ms, slack ×${TIME_SLACK}, floor ${TIME_FLOOR_MS}ms)`,
    );
    timingFailures++;
  }
}

const reportByKey = new Map(
  report.results.map((r) => [`${r.fixture}/${r.phase}`, r]),
);
const guardUnavailable = report.guard?.status !== "measured";
if (guardUnavailable && report.guard?.note) console.error(`Gate note: ${report.guard.note}`);

const budgetKeys = new Set();
for (const fixture of Object.keys(baseline.budgets).sort()) {
  const phasesForFixture = baseline.budgets[fixture] ?? {};
  for (const phase of Object.keys(phasesForFixture).sort()) {
    const key = `${fixture}/${phase}`;
    budgetKeys.add(key);
    if (phase === "guard" && guardUnavailable) {
      // Guard phase is intentionally optional; skip its budgets when the runtime is absent.
      continue;
    }
    const r = reportByKey.get(key);
    if (!r) {
      failures.push(`missing result for budgeted ${key}`);
      continue;
    }
    const entry = phasesForFixture[phase];
    for (const metric of METRICS) {
      checkTime(`${key}.${metric}`, entry?.[metric], r[metric]);
    }
  }
}

for (const key of [...reportByKey.keys()].sort()) {
  if (!budgetKeys.has(key)) {
    failures.push(`no budget for measured ${key} — run --update-baseline on a trusted host`);
  }
}

if (failures.length > 0) {
  console.error("Micro pipeline gate FAILED (regression/invariant):");
  for (const f of failures) console.error("  - " + f);
  const shift = detectUniformShift(timeMetrics);
  if (shift.uniform && timingFailures > 0) {
    console.error(formatUniformShiftHint(shift.medianRatio));
    if (allowUniformShift && failures.length === timingFailures) {
      console.error(
        "--allow-uniform-shift: all failures are timing metrics with uniform drift; passing.",
      );
      process.exit(0);
    }
  }
  process.exit(1);
}

const fixturesChecked = new Set(
  [...reportByKey.keys()].filter((key) => {
    const [fixture, phase] = key.split("/");
    return !(phase === "guard" && guardUnavailable) && baseline.budgets?.[fixture]?.[phase];
  }).map((key) => key.split("/")[0]),
).size;
console.log(
  `Micro pipeline gate OK — ${checked} timings across ${fixturesChecked} fixtures (max current/limit ${maxLimitRatio.toFixed(2)}, slack ×${TIME_SLACK}, floor ${TIME_FLOOR_MS}ms)`,
);

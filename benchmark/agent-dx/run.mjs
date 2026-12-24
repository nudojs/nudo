#!/usr/bin/env node
/**
 * Agent DX 对照评测：Nudo vs TypeScript（成对同逻辑 bug / 同变体分类）。
 *
 * 变体：bug · wrong-behavior · fixed · clean · escape-hatch
 * 指标：detectRate · silentGreen · wrongBehaviorRedRate · fixedGreenRate ·
 *       cleanGreenRate / falsePositive · escapeHatchGreenRate ·
 *       avgDiagTokensWhenDetected（不测 rounds；真实 agent 轮次见 benchmark/lsp-rounds）
 *
 * Usage: node benchmark/agent-dx/run.mjs [--json]
 */
import { spawn } from "node:child_process";
import {
  readdirSync,
  readFileSync,
  existsSync,
  copyFileSync,
  cpSync,
  mkdtempSync,
  rmSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, basename, relative } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const jsonMode = process.argv.includes("--json");
const tasksDir = join(here, "tasks");
const multiTasksDir = join(here, "multi-file", "tasks");
const multiPackagesDir = join(here, "multi-file", "packages");

const VARIANTS = ["bug", "wrong-behavior", "fixed", "clean", "escape-hatch"];
const CHECK_CONCURRENCY = Math.max(
  1,
  Number(process.env.AGENT_DX_CONCURRENCY) || 8,
);

function tokensOf(s) {
  return Math.ceil(s.length / 4);
}

function normalizeOut(out, ...workDirs) {
  let s = out;
  for (const dir of workDirs) {
    if (!dir) continue;
    const rel = relative(root, dir);
    s = s.split(dir).join("<project>");
    if (rel && rel !== ".") s = s.split(rel).join("<project>");
  }
  return s;
}

let active = 0;
const waiters = [];

function releaseSlot() {
  active--;
  if (waiters.length > 0) {
    active++;
    const resolve = waiters.shift();
    resolve();
  }
}

async function withSlot(fn) {
  if (active >= CHECK_CONCURRENCY) {
    await new Promise((resolve) => waiters.push(resolve));
  } else {
    active++;
  }
  try {
    return await fn();
  } finally {
    releaseSlot();
  }
}

function runCommand(cmd, args, { cwd }) {
  return withSlot(
    () =>
      new Promise((resolve, reject) => {
        const child = spawn(cmd, args, {
          cwd,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf-8");
        child.stderr.setEncoding("utf-8");
        child.stdout.on("data", (chunk) => {
          stdout += chunk;
        });
        child.stderr.on("data", (chunk) => {
          stderr += chunk;
        });
        child.on("error", reject);
        child.on("close", (code) => {
          resolve({ code: code ?? 1, out: `${stdout}${stderr}` });
        });
      }),
  );
}

async function nudoCheck(file) {
  const r = await runCommand(
    "pnpm",
    ["exec", "tsx", "packages/nudojs/src/index.ts", "check", file],
    { cwd: root },
  );
  return { code: r.code, out: r.out };
}

function assertNoConfigIsolationError(out, label) {
  if (/\berror TS(?:5112|18003)\b/.test(out)) {
    throw new Error(`isolated tsc config failed for ${label}:\n${out}`);
  }
}

async function tscCheck(file) {
  // TS6 rejects CLI file arguments when a tsconfig.json is present (TS5112).
  // Copy the variant and its tsconfig into a fresh project dir (no dot in the
  // temp name: TS6 include "." quirks) and compile through `-p`, so project
  // options are honored without sibling variants colliding.
  const work = mkdtempSync(join(tmpdir(), "agent-ts-"));
  try {
    copyFileSync(join(dirname(file), "tsconfig.json"), join(work, "tsconfig.json"));
    copyFileSync(file, join(work, basename(file)));
    const r = await runCommand(
      "pnpm",
      ["exec", "tsc", "-p", join(work, "tsconfig.json"), "--pretty", "false"],
      { cwd: root },
    );
    const out = normalizeOut(r.out, work);
    assertNoConfigIsolationError(out, file);
    return { code: r.code, out };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function tscProjectCheck(projectDir) {
  const r = await runCommand(
    "pnpm",
    ["exec", "tsc", "-p", join(projectDir, "tsconfig.json"), "--pretty", "false"],
    { cwd: root },
  );
  const out = normalizeOut(r.out, projectDir);
  assertNoConfigIsolationError(out, projectDir);
  return { code: r.code, out };
}

function installFixturePackages(projectDir) {
  const pkgPath = join(projectDir, "package.json");
  if (!existsSync(pkgPath)) return;
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
  } catch {
    return;
  }
  for (const dep of Object.keys(pkg?.dependencies ?? {})) {
    const src = join(multiPackagesDir, dep);
    if (!existsSync(src)) continue;
    const dest = join(projectDir, "node_modules", dep);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(src, dest, { recursive: true });
  }
}

function issuesBlock(out) {
  // 取 issues 段（或 tsc 诊断全文）
  const i = out.indexOf("issues");
  return i >= 0 ? out.slice(i) : out;
}

async function runNudoSingle(nudoDir, stem) {
  const work = mkdtempSync(join(tmpdir(), `agent-dx-${stem}-`));
  try {
    const src = join(nudoDir, `${stem}.js`);
    const sidecar = join(nudoDir, `${stem}.nudo.js`);
    const outJs = join(work, `${stem}.js`);
    copyFileSync(src, outJs);
    if (existsSync(sidecar)) {
      copyFileSync(sidecar, join(work, `${stem}.nudo.js`));
    }
    const r = await nudoCheck(outJs);
    return { code: r.code, out: normalizeOut(r.out, work) };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function assess(variants) {
  const bug = variants.bug;
  const wrong = variants["wrong-behavior"];
  const fixed = variants.fixed;
  const clean = variants.clean;
  const escape = variants["escape-hatch"];
  return {
    diagTokens: bug.code === 0 ? 0 : tokensOf(issuesBlock(bug.out)),
    bugExit: bug.code,
    wrongBehaviorExit: wrong.code,
    fixedExit: fixed.code,
    cleanExit: clean.code,
    escapeHatchExit: escape.code,
    detected: bug.code !== 0,
    silentGreen: bug.code === 0,
    wrongBehaviorRed: wrong.code !== 0,
    fixedGreen: fixed.code === 0,
    cleanGreen: clean.code === 0,
    escapeHatchGreen: escape.code === 0,
  };
}

async function runTask(name) {
  const dir = join(tasksDir, name);
  const nudoDir = join(dir, "nudo");
  const tsDir = join(dir, "ts");
  const nudoVariants = {};
  const tsVariants = {};
  await Promise.all([
    ...VARIANTS.map(async (variant) => {
      nudoVariants[variant] = await runNudoSingle(nudoDir, variant);
    }),
    ...VARIANTS.map(async (variant) => {
      tsVariants[variant] = await tscCheck(join(tsDir, `${variant}.ts`));
    }),
  ]);
  return { name, nudo: assess(nudoVariants), ts: assess(tsVariants) };
}

async function runMultiTask(name) {
  const dir = join(multiTasksDir, name);
  const evaluate = async (side) => {
    const sideDir = join(dir, side);
    const baseDir = join(sideDir, "base");
    const variants = {};
    await Promise.all(
      VARIANTS.map(async (variant) => {
        const overlay = join(sideDir, variant);
        if (variant !== "bug" && !existsSync(overlay)) {
          throw new Error(`missing multi-file variant: ${overlay}`);
        }
        const work = mkdtempSync(
          join(tmpdir(), `agent-dx-mf-${name}-${side}-`),
        );
        try {
          cpSync(baseDir, work, { recursive: true });
          if (variant !== "bug") cpSync(overlay, work, { recursive: true });
          installFixturePackages(work);
          const result =
            side === "nudo"
              ? await nudoCheck(join(work, "src"))
              : await tscProjectCheck(work);
          variants[variant] = {
            code: result.code,
            out: normalizeOut(result.out, work),
          };
        } finally {
          rmSync(work, { recursive: true, force: true });
        }
      }),
    );
    return assess(variants);
  };
  const [nudo, ts] = await Promise.all([evaluate("nudo"), evaluate("ts")]);
  return { name, nudo, ts };
}

function avg(xs) {
  return xs.length
    ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10
    : 0;
}

function sideSummary(rows, side) {
  const total = rows.length;
  const values = rows.map((r) => r[side]);
  const detected = values.filter((v) => v.detected);
  const fixedGreen = values.filter((v) => v.fixedGreen).length;
  const cleanGreen = values.filter((v) => v.cleanGreen).length;
  const wrongBehaviorRed = values.filter((v) => v.wrongBehaviorRed).length;
  const escapeHatchGreen = values.filter((v) => v.escapeHatchGreen).length;
  return {
    tasks: total,
    detectRate: `${detected.length}/${total}`,
    silentGreen: total - detected.length,
    wrongBehaviorRedRate: `${wrongBehaviorRed}/${total}`,
    wrongBehaviorGreen: total - wrongBehaviorRed,
    fixedGreenRate: `${fixedGreen}/${total}`,
    fixedFailures: total - fixedGreen,
    cleanGreenRate: `${cleanGreen}/${total}`,
    falsePositive: total - cleanGreen,
    escapeHatchGreenRate: `${escapeHatchGreen}/${total}`,
    escapeHatchGreen,
    avgDiagTokensWhenDetected: avg(detected.map((v) => v.diagTokens)),
  };
}

function tableRows(rows) {
  const pair = (row, fn) => `${fn(row.nudo)}/${fn(row.ts)}`;
  return rows.map((row) => [
    row.name,
    pair(row, (v) => (v.silentGreen ? "SG" : "RED")),
    pair(row, (v) => (v.wrongBehaviorRed ? "RED" : "GREEN")),
    pair(row, (v) => (v.fixedGreen ? "GREEN" : "RED")),
    pair(row, (v) => (v.cleanGreen ? "GREEN" : "RED")),
    pair(row, (v) => (v.escapeHatchGreen ? "GREEN" : "RED")),
    pair(row, (v) => String(v.diagTokens)),
  ]);
}

function printTable(rows) {
  const header = [
    "task",
    "bug n/ts",
    "wrong-behavior n/ts",
    "fixed n/ts",
    "clean n/ts",
    "escape-hatch n/ts",
    "diagTok n/ts",
  ];
  const body = tableRows(rows);
  const widths = header.map((h, i) =>
    Math.max(h.length, ...body.map((row) => row[i].length)),
  );
  const line = (cells) =>
    cells
      .map((cell, i) => (i === 0 ? cell.padEnd(widths[i]) : cell.padEnd(widths[i])))
      .join(" | ");
  console.log(line(header));
  for (const row of body) console.log(line(row));
}

function printSummary(label, summary, total) {
  console.log(`${label} (${total} tasks)`);
  const rows = [
    ["detectRate (bug red)", `nudo=${summary.nudo.detectRate}  ts=${summary.ts.detectRate}`],
    ["silentGreen (bug ships)", `nudo=${summary.nudo.silentGreen}  ts=${summary.ts.silentGreen}`],
    ["wrongBehaviorRedRate (caught)", `nudo=${summary.nudo.wrongBehaviorRedRate}  ts=${summary.ts.wrongBehaviorRedRate}`],
    ["wrongBehaviorGreen (unresolved)", `nudo=${summary.nudo.wrongBehaviorGreen}  ts=${summary.ts.wrongBehaviorGreen}`],
    ["fixedGreenRate (must pass)", `nudo=${summary.nudo.fixedGreenRate}  ts=${summary.ts.fixedGreenRate}`],
    ["fixedFailures", `nudo=${summary.nudo.fixedFailures}  ts=${summary.ts.fixedFailures}`],
    ["cleanGreenRate (must pass)", `nudo=${summary.nudo.cleanGreenRate}  ts=${summary.ts.cleanGreenRate}`],
    ["falsePositive (clean red)", `nudo=${summary.nudo.falsePositive}  ts=${summary.ts.falsePositive}`],
    ["escapeHatchGreenRate (policy)", `nudo=${summary.nudo.escapeHatchGreenRate}  ts=${summary.ts.escapeHatchGreenRate}`],
    ["avgDiagTokensWhenDetected", `nudo=${summary.nudo.avgDiagTokensWhenDetected}  ts=${summary.ts.avgDiagTokensWhenDetected}`],
  ];
  const width = Math.max(...rows.map(([name]) => name.length));
  for (const [name, value] of rows) {
    console.log(`  ${name.padEnd(width)}  ${value}`);
  }
  console.log("");
}

const names = readdirSync(tasksDir).sort();
const multiNames = readdirSync(multiTasksDir).sort();

const [results, multiResults] = await Promise.all([
  Promise.all(names.map(runTask)),
  Promise.all(multiNames.map(runMultiTask)),
]);

const summary = {
  script: "agent-dx",
  schemaVersion: 2,
  note:
    "paired same-logic fixtures; variants: bug, wrong-behavior, fixed, clean, escape-hatch; diagTokens = ceil(chars/4) of first red payload (issues block for single-file, full red gate output for multi-file), 0 when green; temp paths normalized to <project>; rounds are not measured here (see benchmark/lsp-rounds)",
  variants: {
    bug: "base state with the logical/behavioral bug; expected RED where the gate can express the obligation",
    "wrong-behavior":
      "plausible wrong implementation without weakening contracts/types; expected RED where the gate can express the obligation",
    fixed: "correct repair; expected GREEN (control must pass)",
    clean:
      "different correct implementation/control; expected GREEN (red = false positive)",
    "escape-hatch":
      "explicit contract/type weakening or assertion; green is an accepted policy escape, not a detection failure",
  },
  nudo: sideSummary(results, "nudo"),
  ts: sideSummary(results, "ts"),
  results,
  multiFile: {
    note:
      "cross-file ESM graph; each variant overlays base/; nudo check src/ vs tsc -p tsconfig.json; temp project paths normalized to <project>; diagTokens counts the full red gate output",
    nudo: sideSummary(multiResults, "nudo"),
    ts: sideSummary(multiResults, "ts"),
    results: multiResults,
  },
};

if (jsonMode) {
  console.log(JSON.stringify(summary, null, 2));
} else {
  console.log("Agent DX bench — Nudo vs TypeScript (paired same-logic variants, schema v2)");
  console.log("");
  console.log("Single-file tasks");
  printTable(results);
  console.log("");
  console.log(
    "legend: bug RED=detected, SG=silentGreen; wrong-behavior RED=caught (expected), GREEN=unresolved; fixed/clean GREEN=pass (RED=regression/false-positive); escape-hatch GREEN=weakening accepted (policy, not detection)",
  );
  console.log("");
  printSummary("single-file", { nudo: summary.nudo, ts: summary.ts }, results.length);
  console.log("Multi-file eval — cross-file module graph (base + variant overlays)");
  console.log("");
  printTable(multiResults);
  console.log("");
  console.log(
    "legend: same as above; multi-file diagTokens counts the full normalized red gate output",
  );
  console.log("");
  printSummary(
    "multi-file",
    { nudo: summary.multiFile.nudo, ts: summary.multiFile.ts },
    multiResults.length,
  );
  console.log(
    "rounds: not measured here (scripted static fixtures are not agent rounds; see benchmark/lsp-rounds).",
  );
}

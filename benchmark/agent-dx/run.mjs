#!/usr/bin/env node
/**
 * Agent DX 对照评测：Nudo vs TypeScript（成对同 bug）。
 * 指标：diagTokens · rounds · silentGreen · wrongFixGreen
 * Usage: node benchmark/agent-dx/run.mjs [--json]
 */
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, existsSync, copyFileSync, cpSync, mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, basename, relative } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const jsonMode = process.argv.includes("--json");
const tasksDir = join(here, "tasks");
const multiTasksDir = join(here, "multi-file", "tasks");
const multiPackagesDir = join(here, "multi-file", "packages");

function tokensOf(s) {
  return Math.ceil(s.length / 4);
}

function nudoCheck(file, extra = []) {
  const r = spawnSync(
    "pnpm",
    ["exec", "tsx", "packages/nudojs/src/index.ts", "check", file, ...extra],
    { cwd: root, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] },
  );
  return { code: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

function tscCheck(file) {
  // TS6 rejects CLI file arguments when a tsconfig.json is present (TS5112).
  // Copy the variant and its tsconfig into a fresh project dir and compile
  // through `-p` so project options are honored without sibling variants
  // colliding (duplicate function / interface diagnostics).
  // The temp dir name must not contain a dot (TS6 include "." quirk).
  const work = mkdtempSync(join(tmpdir(), "agent-ts-"));
  try {
    copyFileSync(join(dirname(file), "tsconfig.json"), join(work, "tsconfig.json"));
    copyFileSync(file, join(work, basename(file)));
    const r = spawnSync(
      "pnpm",
      ["exec", "tsc", "-p", join(work, "tsconfig.json"), "--pretty", "false"],
      { cwd: root, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] },
    );
    const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
    assertNoConfigIsolationError(out, file);
    return { code: r.status ?? 1, out };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function assertNoConfigIsolationError(out, label) {
  if (/\berror TS(?:5112|18003)\b/.test(out)) {
    throw new Error(`isolated tsc config failed for ${label}:\n${out}`);
  }
}

function tscProjectCheck(projectDir) {
  const r = spawnSync(
    "pnpm",
    ["exec", "tsc", "-p", join(projectDir, "tsconfig.json"), "--pretty", "false"],
    { cwd: root, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] },
  );
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  assertNoConfigIsolationError(out, projectDir);
  return { code: r.status ?? 1, out };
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

function runTask(name) {
  const dir = join(tasksDir, name);
  const nudoDir = join(dir, "nudo");
  const tsDir = join(dir, "ts");
  const work = mkdtempSync(join(tmpdir(), `agent-dx-${name}-`));

  const nudo = (stem) => {
    const js = join(nudoDir, `${stem}.js`);
    const sc = join(nudoDir, `${stem}.nudo.js`);
    // 复制到 tmp 以隔离侧车
    const outJs = join(work, `${stem}.js`);
    copyFileSync(js, outJs);
    if (existsSync(sc)) copyFileSync(sc, join(work, `${stem}.nudo.js`));
    return nudoCheck(outJs);
  };

  const ts = (stem) => tscCheck(join(tsDir, `${stem}.ts`));

  const nBug = nudo("bug");
  const nFixed = nudo("fixed");
  const nWrong = nudo("wrong-fix");
  const tBug = ts("bug");
  const tFixed = ts("fixed");
  const tWrong = ts("wrong-fix");

  rmSync(work, { recursive: true, force: true });

  return {
    name,
    nudo: {
      diagTokens: tokensOf(issuesBlock(nBug.out)),
      bugExit: nBug.code,
      silentGreen: nBug.code === 0,
      rounds: nFixed.code === 0 && nBug.code !== 0 ? 1 : nFixed.code === 0 ? 0 : 9,
      wrongFixGreen: nWrong.code === 0,
    },
    ts: {
      diagTokens: tokensOf(issuesBlock(tBug.out)),
      bugExit: tBug.code,
      silentGreen: tBug.code === 0,
      rounds: tFixed.code === 0 && tBug.code !== 0 ? 1 : tFixed.code === 0 ? 0 : 9,
      wrongFixGreen: tWrong.code === 0,
    },
  };
}

function runMultiTask(name) {
  const dir = join(multiTasksDir, name);
  const evaluate = (side) => {
    const sideDir = join(dir, side);
    const baseDir = join(sideDir, "base");
    const runVariant = (variant) => {
      const work = mkdtempSync(join(tmpdir(), `agent-dx-mf-${name}-${side}-`));
      try {
        cpSync(baseDir, work, { recursive: true });
        const overlay = join(sideDir, variant);
        if (existsSync(overlay)) cpSync(overlay, work, { recursive: true });
        installFixturePackages(work);
        const result = side === "nudo" ? nudoCheck(join(work, "src")) : tscProjectCheck(work);
        // Normalize temp project paths so diagTokens is stable across runs/machines.
        const relWork = relative(root, work);
        const out = result.out
          .split(work)
          .join("<project>")
          .split(relWork)
          .join("<project>");
        return { code: result.code, out };
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    };
    const bug = runVariant("bug");
    const fixed = runVariant("fixed");
    const wrong = runVariant("wrong-fix");
    return {
      diagTokens: bug.code === 0 ? 0 : tokensOf(bug.out),
      bugExit: bug.code,
      silentGreen: bug.code === 0,
      rounds: fixed.code === 0 && bug.code !== 0 ? 1 : fixed.code === 0 ? 0 : 9,
      wrongFixGreen: wrong.code === 0,
    };
  };
  return { name, nudo: evaluate("nudo"), ts: evaluate("ts") };
}

const names = readdirSync(tasksDir).sort();
const results = names.map(runTask);
const multiNames = readdirSync(multiTasksDir).sort();
const multiResults = multiNames.map(runMultiTask);

function avg(xs) {
  return xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : 0;
}

function sideSummary(rows, side) {
  const detected = rows.filter((r) => !r[side].silentGreen);
  return {
    detectRate: `${detected.length}/${rows.length}`,
    silentGreen: rows.filter((r) => r[side].silentGreen).length,
    wrongFixGreen: rows.filter((r) => r[side].wrongFixGreen).length,
    avgDiagTokensWhenDetected: avg(detected.map((r) => r[side].diagTokens)),
    avgRoundsWhenDetected: avg(detected.map((r) => r[side].rounds)),
  };
}

const summary = {
  script: "agent-dx",
  note: "paired same-bug fixtures; diagTokens ≈ chars/4 on first red payload",
  nudo: sideSummary(results, "nudo"),
  ts: sideSummary(results, "ts"),
  results,
  multiFile: {
    note: "cross-file ESM graph; base is buggy, fixed/ and wrong-fix/ overlay files; nudo check src/ vs tsc -p tsconfig.json; multi-file diagTokens ≈ chars/4 on the full red gate output",
    nudo: sideSummary(multiResults, "nudo"),
    ts: sideSummary(multiResults, "ts"),
    results: multiResults,
  },
};

if (jsonMode) {
  console.log(JSON.stringify(summary, null, 2));
} else {
  console.log("Agent DX bench — Nudo vs TypeScript (same logical bugs)");
  console.log("");
  console.log("task                | detect n/ts | diagTok n/ts (when fired) | wrongFixGreen n/ts | rounds n/ts");
  for (const r of results) {
    const dn = r.nudo.silentGreen ? "SG" : "RED";
    const dt = r.ts.silentGreen ? "SG" : "RED";
    console.log(
      `${r.name.padEnd(18)} | ${`${dn}/${dt}`.padEnd(11)} | ${`${r.nudo.diagTokens}/${r.ts.diagTokens}`.padEnd(23)} | ${`${r.nudo.wrongFixGreen}/${r.ts.wrongFixGreen}`.padEnd(17)} | ${`${r.nudo.rounds}/${r.ts.rounds}`}`,
    );
  }
  console.log("");
  console.log(`detectRate (bug is red at the gate)   nudo=${summary.nudo.detectRate}   ts=${summary.ts.detectRate}`);
  console.log(`silentGreen (bug ships, gate green)   nudo=${summary.nudo.silentGreen}/5   ts=${summary.ts.silentGreen}/5   ← lower is better`);
  console.log(`wrongFixGreen (gate cheats)           nudo=${summary.nudo.wrongFixGreen}/5   ts=${summary.ts.wrongFixGreen}/5`);
  console.log(`avgDiagTokens when detected           nudo=${summary.nudo.avgDiagTokensWhenDetected}   ts=${summary.ts.avgDiagTokensWhenDetected}`);
  console.log(`avgRounds when detected               nudo=${summary.nudo.avgRoundsWhenDetected}   ts=${summary.ts.avgRoundsWhenDetected}`);
  console.log("");
  console.log("Read: TS “cheap” tokens are often silence (SG) — the agent never sees the bug.");
  console.log("");
  console.log("Multi-file eval — cross-file module graph (base bug + fixed/wrong-fix overlays)");
  console.log("");
  console.log("task                | detect n/ts | diagTok n/ts (red gate) | wrongFixGreen n/ts | rounds n/ts");
  for (const r of multiResults) {
    const dn = r.nudo.silentGreen ? "SG" : "RED";
    const dt = r.ts.silentGreen ? "SG" : "RED";
    console.log(
      `${r.name.padEnd(18)} | ${`${dn}/${dt}`.padEnd(11)} | ${`${r.nudo.diagTokens}/${r.ts.diagTokens}`.padEnd(23)} | ${`${r.nudo.wrongFixGreen}/${r.ts.wrongFixGreen}`.padEnd(17)} | ${`${r.nudo.rounds}/${r.ts.rounds}`}`,
    );
  }
  console.log("");
  console.log(`multi-file detectRate (bug is red at gate) nudo=${summary.multiFile.nudo.detectRate}   ts=${summary.multiFile.ts.detectRate}`);
  console.log(`multi-file silentGreen (bug ships)         nudo=${summary.multiFile.nudo.silentGreen}/${multiResults.length}   ts=${summary.multiFile.ts.silentGreen}/${multiResults.length}`);
  console.log(`multi-file wrongFixGreen (gate cheats)     nudo=${summary.multiFile.nudo.wrongFixGreen}/${multiResults.length}   ts=${summary.multiFile.ts.wrongFixGreen}/${multiResults.length}`);
  console.log(`multi-file avgDiagTokens when detected     nudo=${summary.multiFile.nudo.avgDiagTokensWhenDetected}   ts=${summary.multiFile.ts.avgDiagTokensWhenDetected}`);
  console.log("");
  console.log("Read: task 02 crosses the package contract boundary; TS sees the number, not the ≥100 refinement.");
}

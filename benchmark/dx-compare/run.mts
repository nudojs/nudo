/**
 * Comparative DX benchmark: Nudo `check` vs TypeScript `tsc --noEmit` on a
 * deterministic, synthetic parallel fixture.
 *
 * Usage (from the repo root):
 *   pnpm exec tsx benchmark/dx-compare/run.mts --quick --json
 *   pnpm exec tsx benchmark/dx-compare/run.mts
 *
 * Reports are written to benchmark/dx-compare/out/ (gitignored):
 *   dx-compare.json, dx-compare.md
 *
 * Both gates run as fresh child processes; wall time is measured around the
 * spawn and peak RSS is reported by the measured process via rss-hook.mjs.
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { arch, cpus, platform, release, tmpdir, totalmem } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { generateDxFixture, type DxFixtureMeta } from "./generate-fixture.mts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "../..");
const outDir = join(__dirname, "out");
const corpusDir = join(outDir, "corpus");
const rssHook = pathToFileURL(join(__dirname, "rss-hook.mjs")).href;
const CHILD_TIMEOUT_MS = 120_000;
const MAX_BUFFER = 64 * 1024 * 1024;

let rssSerial = 0;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type Sample = {
  ms: number;
  peakRssMiB: number;
  exitCode: number | null;
};

type PhaseStats = {
  samples: number;
  wallMs: { median: number; min: number; max: number };
  peakRssMiB: { median: number; min: number; max: number };
  exitCodes: Array<number | null>;
};

type NudoCounts = {
  errors: number;
  warnings: number;
  infos: number;
  functions: number;
  files: number;
};

type NudoDiagnostics = NudoCounts & { stableAcrossSamples: boolean };

type TscCounts = { errors: number; warnings: number };
type TscDiagnostics = TscCounts & { stableAcrossSamples: boolean };

type ResolvedNudo = {
  mode: "built" | "source";
  entryPath: string;
  entryRel: string;
  prefixArgs: string[];
};

type ResolvedTsc = {
  binPath: string;
  binaryRel: string;
  version: string;
};

type MeasuredNudo = {
  cache: { enabled: boolean; dir: string; entries: number; bytes: number };
  cold: PhaseStats;
  warm: PhaseStats;
  diagnostics: NudoDiagnostics;
};

type MeasuredTsc = {
  version: string;
  binary: string;
  incremental: { tsBuildInfo: string; bytes: number };
  cold: PhaseStats;
  warm: PhaseStats;
  diagnostics: TscDiagnostics;
};

type InstrumentedResult = {
  sample: Sample;
  stdout: string;
  stderr: string;
};

type Options = {
  help: boolean;
  selfCheck: boolean;
  quick: boolean;
  json: boolean;
  keep: boolean;
  source: boolean;
  runs: number | undefined;
  out: string | undefined;
  modules: number | undefined;
  scales: number[] | undefined;
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function ratio(numerator: number, denominator: number): number | null {
  if (!(denominator > 0)) return null;
  return round(numerator / denominator, 2);
}

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

function relToRepo(path: string): string {
  return toPosix(relative(repoRoot, path));
}

function displayPath(path: string): string {
  const rel = relative(repoRoot, path);
  return rel.startsWith("..") || isAbsolute(rel) ? path : toPosix(rel);
}

function excerpt(text: string, max = 2000): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed || "(empty)";
  return `${trimmed.slice(0, max)}… (${trimmed.length - max} more chars)`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1024 ** 2).toFixed(2)} MiB`;
}

function fmtRatio(value: number | null): string {
  return value === null ? "—" : `${value.toFixed(2)}×`;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

// ---------------------------------------------------------------------------
// Child process instrumentation
// ---------------------------------------------------------------------------

function runInstrumented(
  label: string,
  command: string,
  args: string[],
  cwd: string,
  rssDir: string,
  extraEnv: Record<string, string> = {},
): InstrumentedResult {
  const rssFile = join(rssDir, `rss-${process.pid}-${rssSerial++}.json`);
  rmSync(rssFile, { force: true });

  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.NUDO_CACHE_DIR;
  delete env.NUDO_CACHE_KEY;
  delete env.NUDO_MAX_FORKS;
  delete env.NUDO_BENCH_RSS_FILE;
  delete env.TSX_TSCONFIG_PATH;
  env.NO_COLOR = "1";
  env.NUDO_BENCH_RSS_FILE = rssFile;
  for (const [key, value] of Object.entries(extraEnv)) env[key] = value;

  const started = performance.now();
  const res = spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    timeout: CHILD_TIMEOUT_MS,
    maxBuffer: MAX_BUFFER,
  });
  const ms = performance.now() - started;

  try {
    if (res.error) {
      const code = (res.error as { code?: string }).code;
      if (code === "ETIMEDOUT" || res.signal) {
        throw new Error(`${label} timed out after ${CHILD_TIMEOUT_MS} ms`);
      }
      if (code === "ENOENT") {
        throw new Error(`${label} failed to spawn: command not found (${command})`);
      }
      throw new Error(`${label} failed to spawn: ${res.error.message}`);
    }
    if (res.signal) {
      throw new Error(`${label} was killed by signal ${res.signal}`);
    }
    if (typeof res.status !== "number") {
      throw new Error(`${label} exited without a numeric status`);
    }

    if (!existsSync(rssFile)) {
      throw new Error(
        `${label} produced no RSS report (${rssFile}); rss-hook.mjs did not run`,
      );
    }
    let parsed: { maxRSSKiB?: unknown };
    try {
      parsed = JSON.parse(readFileSync(rssFile, "utf8")) as { maxRSSKiB?: unknown };
    } catch (err) {
      throw new Error(
        `${label} RSS report was not valid JSON: ${(err as Error).message}`,
      );
    }
    if (typeof parsed.maxRSSKiB !== "number" || !(parsed.maxRSSKiB > 0)) {
      throw new Error(`${label} RSS report has no positive maxRSSKiB`);
    }

    return {
      sample: {
        ms: round(ms, 1),
        peakRssMiB: round(parsed.maxRSSKiB / 1024, 1),
        exitCode: res.status,
      },
      stdout: res.stdout ?? "",
      stderr: res.stderr ?? "",
    };
  } finally {
    rmSync(rssFile, { force: true });
  }
}

// ---------------------------------------------------------------------------
// Output parsers
// ---------------------------------------------------------------------------

function parseNudoJson(
  stdout: string,
  stderr: string,
  exitCode: number | null = null,
): NudoCounts {
  const text = stdout.trim();
  if (!text) {
    throw new Error(
      `nudo check produced no JSON on stdout (exit ${String(exitCode)})\nstderr: ${excerpt(stderr)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(
      `nudo check stdout was not valid JSON (exit ${String(exitCode)}): ${(err as Error).message}\nstdout: ${excerpt(text)}\nstderr: ${excerpt(stderr)}`,
    );
  }
  const summary = (parsed as { summary?: unknown } | null)?.summary;
  if (
    !summary ||
    typeof summary !== "object" ||
    typeof (summary as { errors?: unknown }).errors !== "number"
  ) {
    throw new Error(
      `nudo check JSON has no summary diagnostic counts (exit ${String(exitCode)})\nstdout: ${excerpt(text)}\nstderr: ${excerpt(stderr)}`,
    );
  }
  const s = summary as Record<string, unknown>;
  const num = (key: string): number =>
    typeof s[key] === "number" ? (s[key] as number) : 0;
  return {
    errors: num("errors"),
    warnings: num("warnings"),
    infos: num("infos"),
    functions: num("functions"),
    files: num("files"),
  };
}

function parseTscDiagnostics(stdout: string, stderr: string): TscCounts {
  const text = `${stdout}\n${stderr}`;
  const errors = (text.match(/\berror TS\d+:/g) ?? []).length;
  const warnings = (text.match(/\bwarning TS\d+:/g) ?? []).length;
  return { errors, warnings };
}

function sameNudoCounts(a: NudoCounts, b: NudoCounts): boolean {
  return (
    a.errors === b.errors &&
    a.warnings === b.warnings &&
    a.infos === b.infos &&
    a.functions === b.functions &&
    a.files === b.files
  );
}

function sameTscCounts(a: TscCounts, b: TscCounts): boolean {
  return a.errors === b.errors && a.warnings === b.warnings;
}

function summarizeSamples(samples: Sample[]): PhaseStats {
  if (samples.length === 0) throw new Error("cannot summarize zero samples");
  const walls = samples.map((s) => s.ms);
  const rss = samples.map((s) => s.peakRssMiB);
  return {
    samples: samples.length,
    wallMs: {
      median: round(median(walls), 1),
      min: round(Math.min(...walls), 1),
      max: round(Math.max(...walls), 1),
    },
    peakRssMiB: {
      median: round(median(rss), 1),
      min: round(Math.min(...rss), 1),
      max: round(Math.max(...rss), 1),
    },
    exitCodes: samples.map((s) => s.exitCode),
  };
}

// ---------------------------------------------------------------------------
// Tool resolution and filesystem stats
// ---------------------------------------------------------------------------

function resolveNudoCli(forceSource: boolean): ResolvedNudo {
  const built = join(repoRoot, "packages/nudojs/dist/index.js");
  const src = join(repoRoot, "packages/nudojs/src/index.ts");

  if (!forceSource && existsSync(built)) {
    return {
      mode: "built",
      entryPath: built,
      entryRel: relToRepo(built),
      prefixArgs: ["--import", rssHook, built],
    };
  }

  if (!existsSync(src)) {
    throw new Error(
      `Nudo CLI not found: no built entry at ${relToRepo(built)} and no source entry at ${relToRepo(src)}. Run \`pnpm build\` first.`,
    );
  }

  let tsxLoaderUrl: string;
  try {
    const requireFromRoot = createRequire(join(repoRoot, "package.json"));
    tsxLoaderUrl = pathToFileURL(requireFromRoot.resolve("tsx")).href;
  } catch (err) {
    throw new Error(
      `Nudo built CLI is missing and the workspace tsx fallback is unavailable: ${(err as Error).message}. Run \`pnpm install\` or \`pnpm build\`.`,
    );
  }

  return {
    mode: "source",
    entryPath: src,
    entryRel: relToRepo(src),
    prefixArgs: ["--import", rssHook, "--import", tsxLoaderUrl, src],
  };
}

function resolveTsc(): ResolvedTsc {
  const binPath = join(repoRoot, "node_modules/typescript/bin/tsc");
  if (!existsSync(binPath)) {
    throw new Error(
      `workspace TypeScript compiler not found at ${relToRepo(binPath)}. Run \`pnpm install\` first (the benchmark uses the workspace typescript binary, never a global tsc).`,
    );
  }
  let version = "unknown";
  try {
    const pkg = JSON.parse(
      readFileSync(join(repoRoot, "node_modules/typescript/package.json"), "utf8"),
    ) as { version?: unknown };
    if (typeof pkg.version === "string") version = pkg.version;
  } catch {
    /* version is informational only */
  }
  return { binPath, binaryRel: relToRepo(binPath), version };
}

function directoryStats(dir: string): { entries: number; bytes: number } {
  if (!existsSync(dir)) return { entries: 0, bytes: 0 };
  let entries = 0;
  let bytes = 0;
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        entries += 1;
        bytes += statSync(full).size;
      }
    }
  };
  walk(dir);
  return { entries, bytes };
}

function fileBytes(path: string): number {
  return existsSync(path) ? statSync(path).size : 0;
}

// ---------------------------------------------------------------------------
// Measurements
// ---------------------------------------------------------------------------

function measureNudo(
  cli: ResolvedNudo,
  fixture: DxFixtureMeta,
  runs: number,
  rssDir: string,
  progress: (message: string) => void,
): MeasuredNudo {
  const cacheDir = join(fixture.jsDir, ".nudo-cache");
  const extraEnv: Record<string, string> =
    cli.mode === "source"
      ? { TSX_TSCONFIG_PATH: join(repoRoot, "tsconfig.json") }
      : {};

  const runOnce = (
    phase: "cold" | "warm",
    index: number,
  ): { sample: Sample; counts: NudoCounts } => {
    progress(`nudo check ${phase} ${index + 1}/${runs}`);
    const result = runInstrumented(
      `nudo check (${phase})`,
      process.execPath,
      [...cli.prefixArgs, "check", "src", "--json"],
      fixture.jsDir,
      rssDir,
      extraEnv,
    );
    const counts = parseNudoJson(
      result.stdout,
      result.stderr,
      result.sample.exitCode,
    );
    return { sample: result.sample, counts };
  };

  const coldRuns: Array<{ sample: Sample; counts: NudoCounts }> = [];
  for (let i = 0; i < runs; i += 1) {
    rmSync(cacheDir, { recursive: true, force: true });
    coldRuns.push(runOnce("cold", i));
  }

  const warmRuns: Array<{ sample: Sample; counts: NudoCounts }> = [];
  for (let i = 0; i < runs; i += 1) {
    warmRuns.push(runOnce("warm", i));
  }

  const allCounts = [...coldRuns, ...warmRuns].map((r) => r.counts);
  const stable = allCounts.every((counts) => sameNudoCounts(counts, allCounts[0]!));
  const last = allCounts[allCounts.length - 1]!;
  const cache = directoryStats(cacheDir);

  return {
    cache: {
      enabled: true,
      dir: ".nudo-cache",
      entries: cache.entries,
      bytes: cache.bytes,
    },
    cold: summarizeSamples(coldRuns.map((r) => r.sample)),
    warm: summarizeSamples(warmRuns.map((r) => r.sample)),
    diagnostics: { ...last, stableAcrossSamples: stable },
  };
}

function measureTsc(
  tsc: ResolvedTsc,
  fixture: DxFixtureMeta,
  runs: number,
  rssDir: string,
  progress: (message: string) => void,
): MeasuredTsc {
  const buildInfoPath = join(fixture.tsDir, ".tsbuildinfo");
  const tscArgs = [
    "--noEmit",
    "--pretty",
    "false",
    "--incremental",
    "--tsBuildInfoFile",
    ".tsbuildinfo",
    "-p",
    "tsconfig.json",
  ];

  const runOnce = (
    phase: "cold" | "warm",
    index: number,
  ): { sample: Sample; counts: TscCounts } => {
    progress(`tsc ${phase} ${index + 1}/${runs}`);
    const result = runInstrumented(
      `tsc (${phase})`,
      process.execPath,
      ["--import", rssHook, tsc.binPath, ...tscArgs],
      fixture.tsDir,
      rssDir,
    );
    const counts = parseTscDiagnostics(result.stdout, result.stderr);
    if (
      result.sample.exitCode !== 0 &&
      counts.errors === 0 &&
      counts.warnings === 0
    ) {
      throw new Error(
        `tsc exited ${String(result.sample.exitCode)} without parseable diagnostics\nstdout: ${excerpt(result.stdout)}\nstderr: ${excerpt(result.stderr)}`,
      );
    }
    return { sample: result.sample, counts };
  };

  const coldRuns: Array<{ sample: Sample; counts: TscCounts }> = [];
  for (let i = 0; i < runs; i += 1) {
    rmSync(buildInfoPath, { force: true });
    coldRuns.push(runOnce("cold", i));
  }

  const warmRuns: Array<{ sample: Sample; counts: TscCounts }> = [];
  for (let i = 0; i < runs; i += 1) {
    warmRuns.push(runOnce("warm", i));
  }

  const allCounts = [...coldRuns, ...warmRuns].map((r) => r.counts);
  const stable = allCounts.every((counts) => sameTscCounts(counts, allCounts[0]!));
  const last = allCounts[allCounts.length - 1]!;

  return {
    version: tsc.version,
    binary: tsc.binaryRel,
    incremental: {
      tsBuildInfo: ".tsbuildinfo",
      bytes: fileBytes(buildInfoPath),
    },
    cold: summarizeSamples(coldRuns.map((r) => r.sample)),
    warm: summarizeSamples(warmRuns.map((r) => r.sample)),
    diagnostics: { ...last, stableAcrossSamples: stable },
  };
}

// ---------------------------------------------------------------------------
// Report construction
// ---------------------------------------------------------------------------

function buildReport(args: {
  fixture: DxFixtureMeta;
  fixtureKept: boolean;
  runs: number;
  quick: boolean;
  nudoCli: ResolvedNudo;
  nudo: MeasuredNudo;
  tsc: MeasuredTsc;
}) {
  const { fixture, nudo, tsc } = args;
  return {
    schemaVersion: 1,
    benchmark: "dx-compare",
    quick: args.quick,
    runs: args.runs,
    host: {
      node: process.version,
      platform: platform(),
      arch: arch(),
      release: release(),
      cpus: cpus().length,
      totalMemMiB: Math.round(totalmem() / 1024 ** 2),
    },
    fixture: {
      synthetic: true,
      path: relToRepo(fixture.root),
      kept: args.fixtureKept,
      hash: fixture.hash,
      modulesPerSide: fixture.counts.modulesPerSide,
      files: {
        jsSource: fixture.counts.jsSourceFiles,
        contracts: fixture.counts.contractFiles,
        tsSource: fixture.counts.tsSourceFiles,
        dependencyFiles: fixture.counts.dependencyFiles,
        total: fixture.counts.totalFiles,
      },
    },
    nudo: {
      tool: "nudojs",
      entry: { mode: args.nudoCli.mode, path: args.nudoCli.entryRel },
      command: "nudo check src --json",
      cache: nudo.cache,
      cold: nudo.cold,
      warm: nudo.warm,
      speedupColdToWarm: ratio(
        nudo.cold.wallMs.median,
        nudo.warm.wallMs.median,
      ),
      diagnostics: nudo.diagnostics,
    },
    tsc: {
      tool: "typescript",
      version: tsc.version,
      binary: tsc.binary,
      command:
        "tsc --noEmit --pretty false --incremental --tsBuildInfoFile .tsbuildinfo -p tsconfig.json",
      incremental: tsc.incremental,
      cold: tsc.cold,
      warm: tsc.warm,
      speedupColdToWarm: ratio(tsc.cold.wallMs.median, tsc.warm.wallMs.median),
      diagnostics: tsc.diagnostics,
    },
    comparison: {
      nudoOverTsc: {
        coldWallRatio: ratio(
          nudo.cold.wallMs.median,
          tsc.cold.wallMs.median,
        ),
        warmWallRatio: ratio(
          nudo.warm.wallMs.median,
          tsc.warm.wallMs.median,
        ),
        coldPeakRssRatio: ratio(
          nudo.cold.peakRssMiB.median,
          tsc.cold.peakRssMiB.median,
        ),
        warmPeakRssRatio: ratio(
          nudo.warm.peakRssMiB.median,
          tsc.warm.peakRssMiB.median,
        ),
      },
    },
  };
}

type DxReport = ReturnType<typeof buildReport>;

function renderMarkdown(report: DxReport): string {
  const n = report.nudo;
  const t = report.tsc;
  const rows = [
    ["Nudo", "`nudo check src --json`", "cold", n.cold],
    ["Nudo", "`nudo check src --json`", "warm", n.warm],
    ["tsc", "`tsc --noEmit ...`", "cold", t.cold],
    ["tsc", "`tsc --noEmit ...`", "warm", t.warm],
  ] as const;

  const resultRows = rows
    .map(
      ([gate, command, phase, stats]) =>
        `| ${gate} | ${command} | ${phase} | ${stats.wallMs.median.toFixed(1)} | ${stats.wallMs.min.toFixed(1)}–${stats.wallMs.max.toFixed(1)} | ${stats.peakRssMiB.median.toFixed(1)} | ${stats.peakRssMiB.min.toFixed(1)}–${stats.peakRssMiB.max.toFixed(1)} |`,
    )
    .join("\n");

  const comparison = report.comparison.nudoOverTsc;
  const fixtureState = report.fixture.kept
    ? "kept for inspection"
    : "removed after run";

  return `# DX compare — Nudo check vs TypeScript tsc

> Generated by \`pnpm exec tsx benchmark/dx-compare/run.mts\` — do not hand-edit numbers.
> Synthetic generated fixture: this is a reproducible baseline harness, **not** a general performance claim.

- Host: Node ${report.host.node}, ${report.host.platform}/${report.host.arch}, ${report.host.cpus} CPUs, ${report.host.totalMemMiB} MiB RAM
- Fixture: \`${report.fixture.path}\` (${fixtureState}); ${report.fixture.modulesPerSide} app modules per side; ${report.fixture.files.jsSource} JS + ${report.fixture.files.contracts} app contract sidecars + ${report.fixture.files.tsSource} TS source files + ${report.fixture.files.dependencyFiles} dependency files (JS implementation + \`.nudo.js\` contract or \`.d.ts\` per side; ${report.fixture.files.total} files total); hash \`${report.fixture.hash}\`
- Sampling: ${plural(report.runs, "sample")} per phase${report.quick ? " (`--quick`)" : ""}
- Nudo: ${n.entry.mode} entry \`${n.entry.path}\`; check cache \`.nudo-cache\` holds ${n.cache.entries} entries (${formatBytes(n.cache.bytes)}) after the warm phase
- TypeScript: workspace \`${t.binary}\` v${t.version}; incremental build info \`${t.incremental.tsBuildInfo}\` (${formatBytes(t.incremental.bytes)})

## Wall time and peak RSS

| Gate | Command | Phase | Wall median (ms) | Wall min–max (ms) | Peak RSS median (MiB) | Peak RSS min–max (MiB) |
|---|---|---|---:|---:|---:|---:|
${resultRows}

## Diagnostic counts

| Gate | errors | warnings | infos | functions | files | stable across samples |
|---|---:|---:|---:|---:|---:|---|
| Nudo check | ${n.diagnostics.errors} | ${n.diagnostics.warnings} | ${n.diagnostics.infos} | ${n.diagnostics.functions} | ${n.diagnostics.files} | ${n.diagnostics.stableAcrossSamples ? "yes" : "no"} |
| tsc --noEmit | ${t.diagnostics.errors} | ${t.diagnostics.warnings} | — | — | — | ${t.diagnostics.stableAcrossSamples ? "yes" : "no"} |

## Relative comparison

Ratios are Nudo / tsc; below 1.00× means Nudo is lower on that dimension.

| Metric | Value |
|---|---:|
| cold wall time | ${fmtRatio(comparison.coldWallRatio)} |
| warm wall time | ${fmtRatio(comparison.warmWallRatio)} |
| cold peak RSS | ${fmtRatio(comparison.coldPeakRssRatio)} |
| warm peak RSS | ${fmtRatio(comparison.warmPeakRssRatio)} |
| cold → warm speedup (Nudo) | ${fmtRatio(n.speedupColdToWarm)} |
| cold → warm speedup (tsc) | ${fmtRatio(t.speedupColdToWarm)} |

## Fixture shape

Both \`js/\` and \`ts/\` describe the same ${report.fixture.modulesPerSide}-module application plus a prebuilt dependency package:

- \`node_modules/dx-shared\` — dependency package with the same \`dist/index.js\` implementation on both sides:
  - Nudo side: manifest \`exports["."].nudo = "./dist/index.nudo.js"\` contract.
  - TypeScript side: manifest \`types = "./dist/index.d.ts"\` declaration resolved by \`tsc\` (\`skipLibCheck: true\` skips declaration internals only; callsites are still typechecked).
- \`common\` — app module calling the dependency (\`clampScore\`), checked through the dependency contract/declaration.
- \`shapes\` — \`Point\` / \`Label\` shapes (optional \`weight\`), \`distance\`, \`isOrigin\` predicate, \`formatLabel\`
- \`models\` — \`Counter\` class (klass contract in JS), optional constructor/step params
- \`inventory\` — array-of-shape contracts, \`totalValue\`, \`findSku\` returning nullable shape
- \`pricing\` — optional discount shape with bounded percent predicate
- \`text\` — string function with optional separator and cross-module call to \`dx-shared\`
- \`index\` — call sites composing all modules and the dependency
- Generated \`work_XXXX\` modules (when \`--modules > 7\`) also call \`clampScore\` from \`dx-shared\`.

## Reading the numbers

- **Cold Nudo**: \`.nudo-cache\` is deleted before each sample. **Warm Nudo**: the same cache is retained across fresh CLI processes.
- **Cold tsc**: \`.tsbuildinfo\` is deleted before each sample. **Warm tsc**: incremental build info is retained; the command is \`tsc --noEmit\` with explicit incremental flags.
- **Wall time** is measured around each fresh child process spawn, so both gates include their runtime/startup cost.
- **Peak RSS** is the child \`process.resourceUsage().maxRSS\` reported by \`rss-hook.mjs\` in MiB. It covers the measured process, not arbitrary worker children.
- **Synthetic caveat**: the fixture is small and startup-dominated. Use it to reproduce this harness, verify the gates still run, and compare on the same host/build; do not extrapolate to large real repositories.
`;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function usage(): string {
  return `Usage: pnpm exec tsx benchmark/dx-compare/run.mts [options]

Options:
  --quick           1 sample per cold/warm phase (default: 3)
  --runs <n>        explicit samples per cold/warm phase (positive integer)
  --modules <n>     modules per side for the fixture (default 7; >7 adds work modules)
  --scales <a,b,c>  run multiple module scales in one report (e.g. 7,100,500,2000)
  --json            print the JSON report to stdout (Markdown/JSON still written)
  --out <path>      output path/stem; writes <path>.json + <path>.md
                    (default: benchmark/dx-compare/out/dx-compare.{json,md};
                    with --scales and no --out: dx-compare-scales.{json,md})
  --keep            keep the generated fixture at benchmark/dx-compare/out/corpus
  --source          force tsx source mode for Nudo instead of the built dist CLI
  --self-check      run fixture/parser sanity checks only (no benchmark)
  -h, --help        show this help`;
}

function parsePositiveInt(raw: string, flag: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${flag} expects a positive integer, got ${JSON.stringify(raw)}`);
  }
  return value;
}

function parseArgs(argv: string[]): Options {
  const opts: Options = {
    help: false,
    selfCheck: false,
    quick: false,
    json: false,
    keep: false,
    source: false,
    runs: undefined,
    out: undefined,
    modules: undefined,
    scales: undefined,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--" && i === 0) continue;
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--self-check") {
      opts.selfCheck = true;
    } else if (arg === "--quick") {
      opts.quick = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--keep") {
      opts.keep = true;
    } else if (arg === "--source") {
      opts.source = true;
    } else if (arg === "--modules") {
      const raw = argv[++i];
      if (raw === undefined) throw new Error("--modules expects a positive integer");
      opts.modules = parsePositiveInt(raw, "--modules");
      if (opts.modules < 7) throw new Error("--modules must be >= 7 (the base fixture has 7 modules)");
    } else if (arg === "--scales") {
      const raw = argv[++i];
      if (raw === undefined) throw new Error("--scales expects comma-separated positive integers");
      const parts = raw.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
      if (parts.length === 0) throw new Error("--scales expects comma-separated positive integers");
      const scales = parts.map((p) => parsePositiveInt(p, "--scales"));
      if (scales.some((n) => n < 7)) throw new Error("--scales values must be >= 7");
      opts.scales = [...new Set(scales)];
    } else if (arg === "--runs") {
      const raw = argv[++i];
      if (raw === undefined) throw new Error("--runs expects a positive integer");
      opts.runs = parsePositiveInt(raw, "--runs");
    } else if (arg === "--out") {
      const raw = argv[++i];
      if (raw === undefined || raw.startsWith("--")) {
        throw new Error("--out expects a file path or stem");
      }
      opts.out = raw;
    } else {
      throw new Error(`unknown option ${arg}\n\n${usage()}`);
    }
  }
  return opts;
}

function resolveOutPaths(
  outArg: string | undefined,
  defaultName = "dx-compare",
): { jsonPath: string; mdPath: string } {
  let stem: string;
  if (outArg === undefined) {
    stem = join(outDir, defaultName);
  } else {
    let raw = outArg;
    if (raw.endsWith("/") || raw.endsWith("\\")) {
      stem = join(isAbsolute(raw) ? raw : resolve(process.cwd(), raw), defaultName);
    } else {
      if (raw.endsWith(".json")) raw = raw.slice(0, -".json".length);
      else if (raw.endsWith(".md")) raw = raw.slice(0, -".md".length);
      if (existsSync(raw) && statSync(raw).isDirectory()) {
        stem = join(isAbsolute(raw) ? raw : resolve(process.cwd(), raw), defaultName);
      } else if (isAbsolute(raw) || raw.includes("/") || raw.includes("\\")) {
        stem = resolve(process.cwd(), raw);
      } else {
        stem = join(outDir, raw);
      }
    }
  }
  return { jsonPath: `${stem}.json`, mdPath: `${stem}.md` };
}

function selfCheck(): void {
  const root = mkdtempSync(join(tmpdir(), "nudo-dx-selfcheck-"));
  try {
    const a = generateDxFixture(join(root, "a"));
    const b = generateDxFixture(join(root, "b"));
    if (a.hash !== b.hash || a.files.length !== b.files.length) {
      throw new Error(
        `fixture generator is not deterministic (${a.hash} vs ${b.hash})`,
      );
    }
    if (
      a.counts.modulesPerSide !== 7 ||
      a.counts.contractFiles !== 7 ||
      a.counts.dependencyFiles !== 6
    ) {
      throw new Error(`unexpected fixture counts: ${JSON.stringify(a.counts)}`);
    }
    const scaledA = generateDxFixture(join(root, "scaled-a"), { modulesPerSide: 12 });
    const scaledB = generateDxFixture(join(root, "scaled-b"), { modulesPerSide: 12 });
    if (scaledA.hash !== scaledB.hash || scaledA.files.length !== scaledB.files.length) {
      throw new Error("scaled fixture generator is not deterministic");
    }
    if (
      scaledA.counts.modulesPerSide !== 12 ||
      scaledA.counts.contractFiles !== 12 ||
      scaledA.counts.dependencyFiles !== 6
    ) {
      throw new Error(`unexpected scaled fixture counts: ${JSON.stringify(scaledA.counts)}`);
    }

    const nudoCounts = parseNudoJson(
      JSON.stringify({
        version: 1,
        kind: "multi",
        ok: false,
        summary: { errors: 2, warnings: 1, infos: 3, functions: 5, files: 6 },
      }),
      "",
      1,
    );
    if (
      nudoCounts.errors !== 2 ||
      nudoCounts.warnings !== 1 ||
      nudoCounts.infos !== 3 ||
      nudoCounts.functions !== 5 ||
      nudoCounts.files !== 6
    ) {
      throw new Error(`Nudo parser mismatch: ${JSON.stringify(nudoCounts)}`);
    }

    const tscCounts = parseTscDiagnostics(
      "src/a.ts(1,2): error TS2322: Type 'string' is not assignable to type 'number'.\n",
      "src/b.ts(3,4): warning TS6133: 'x' is declared but its value is never read.\n",
    );
    if (tscCounts.errors !== 1 || tscCounts.warnings !== 1) {
      throw new Error(`tsc parser mismatch: ${JSON.stringify(tscCounts)}`);
    }

    let invalidRejected = false;
    try {
      parseNudoJson("not json", "", 1);
    } catch {
      invalidRejected = true;
    }
    if (!invalidRejected) throw new Error("Nudo parser accepted invalid JSON");

    const stats = summarizeSamples([
      { ms: 30, peakRssMiB: 3, exitCode: 0 },
      { ms: 10, peakRssMiB: 1, exitCode: 0 },
      { ms: 20, peakRssMiB: 2, exitCode: 0 },
    ]);
    if (
      stats.wallMs.median !== 20 ||
      stats.wallMs.min !== 10 ||
      stats.wallMs.max !== 30 ||
      stats.peakRssMiB.median !== 2
    ) {
      throw new Error(`stats helper mismatch: ${JSON.stringify(stats)}`);
    }

    console.log(
      `self-check ok: fixture ${a.files.length} files ${a.hash}; Nudo/tsc parsers and stats verified`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function printHumanSummary(
  report: DxReport,
  outPaths: { jsonPath: string; mdPath: string },
): void {
  const n = report.nudo;
  const t = report.tsc;
  console.log(
    `nudo check   cold ${n.cold.wallMs.median.toFixed(1)} ms / ${n.cold.peakRssMiB.median.toFixed(1)} MiB   warm ${n.warm.wallMs.median.toFixed(1)} ms / ${n.warm.peakRssMiB.median.toFixed(1)} MiB   diagnostics errors=${n.diagnostics.errors} warnings=${n.diagnostics.warnings} infos=${n.diagnostics.infos}`,
  );
  console.log(
    `tsc --noEmit cold ${t.cold.wallMs.median.toFixed(1)} ms / ${t.cold.peakRssMiB.median.toFixed(1)} MiB   warm ${t.warm.wallMs.median.toFixed(1)} ms / ${t.warm.peakRssMiB.median.toFixed(1)} MiB   diagnostics errors=${t.diagnostics.errors} warnings=${t.diagnostics.warnings}`,
  );
  console.log(`wrote ${displayPath(outPaths.jsonPath)}`);
  console.log(`wrote ${displayPath(outPaths.mdPath)}`);
  if (report.fixture.kept) {
    console.log(`kept fixture at ${report.fixture.path}`);
  } else {
    console.log(`fixture removed from ${report.fixture.path}`);
  }
}

function renderScaleSuiteMarkdown(reports: DxReport[]): string {
  const rows = reports
    .map(
      (r) =>
        `| ${r.fixture.modulesPerSide} | ${r.fixture.files.total} | ${r.nudo.cold.wallMs.median.toFixed(1)} | ${r.nudo.warm.wallMs.median.toFixed(1)} | ${r.tsc.cold.wallMs.median.toFixed(1)} | ${r.tsc.warm.wallMs.median.toFixed(1)} | ${fmtRatio(r.comparison.nudoOverTsc.coldWallRatio)} | ${fmtRatio(r.comparison.nudoOverTsc.warmWallRatio)} | ${r.nudo.cold.peakRssMiB.median.toFixed(1)} | ${r.tsc.cold.peakRssMiB.median.toFixed(1)} |`,
    )
    .join("\n");
  const host = reports[0]?.host;
  const runs = reports[0]?.runs ?? 0;
  const quick = reports[0]?.quick === true;
  return `# DX compare — module scale suite (Nudo check vs TypeScript tsc)

> Generated by \`pnpm exec tsx benchmark/dx-compare/run.mts --scales …\` — do not hand-edit numbers.
> Synthetic generated fixtures: reproducible baselines, **not** general performance claims.

- Host: ${host ? `Node ${host.node}, ${host.platform}/${host.arch}, ${host.cpus} CPUs, ${host.totalMemMiB} MiB RAM` : "unknown"}
- Sampling: ${plural(runs, "sample")} per cold/warm phase${quick ? " (\`--quick\`)" : ""}
- Scales (modules per side): ${reports.map((r) => r.fixture.modulesPerSide).join(", ")}

## Wall time and peak RSS by scale

| Modules/side | Files | Nudo cold ms | Nudo warm ms | tsc cold ms | tsc warm ms | cold ratio | warm ratio | Nudo cold RSS MiB | tsc cold RSS MiB |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
${rows}

## Reading the numbers

- Cold = fresh process with cache/build info removed; warm = fresh process with cache/build info retained.
- Both sides import a prebuilt dependency package (\`dx-shared\`) that ships JS plus a \`.nudo.js\` contract (Nudo) or \`.d.ts\` declaration (TypeScript); only app cache/build info is cleared between cold samples.
- Wall time includes process startup. Compare the slope between scales (per-module cost) against the small-scale intercept (fixed startup cost).
- **Synthetic caveat**: generated modules are simple source modules importing one prebuilt dependency (\`dx-shared\`); use this to track startup vs per-file scaling, not as a real-repository claim or large dependency-graph claim.
`;
}

function main(): void {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(usage());
    return;
  }
  if (opts.selfCheck) {
    selfCheck();
    return;
  }
  if (opts.modules !== undefined && opts.scales !== undefined) {
    throw new Error("--modules and --scales are mutually exclusive");
  }

  const runs = opts.runs ?? (opts.quick ? 1 : 3);
  const scales = opts.scales ?? [opts.modules ?? 7];
  const outPaths = resolveOutPaths(
    opts.out,
    opts.scales !== undefined ? "dx-compare-scales" : "dx-compare",
  );
  const nudoCli = resolveNudoCli(opts.source);
  const tsc = resolveTsc();
  const progress = opts.json
    ? () => {}
    : (message: string) => process.stderr.write(`dx-compare: ${message}\n`);

  const rssDir = mkdtempSync(join(tmpdir(), "nudo-dx-rss-"));
  let reports: DxReport[] = [];

  try {
    for (const modules of scales) {
      const fixture = generateDxFixture(corpusDir, { modulesPerSide: modules });
      progress(
        `fixture ${fixture.hash} (${fixture.counts.totalFiles} files, ${modules} modules/side) ready`,
      );
      const nudo = measureNudo(nudoCli, fixture, runs, rssDir, progress);
      const tscMeasured = measureTsc(tsc, fixture, runs, rssDir, progress);
      reports.push(
        buildReport({
          fixture,
          fixtureKept: opts.keep && modules === scales[scales.length - 1],
          runs,
          quick: opts.quick,
          nudoCli,
          nudo,
          tsc: tscMeasured,
        }),
      );
    }

    mkdirSync(dirname(outPaths.jsonPath), { recursive: true });
    mkdirSync(dirname(outPaths.mdPath), { recursive: true });
    if (reports.length === 1) {
      const report = reports[0]!;
      writeFileSync(outPaths.jsonPath, `${JSON.stringify(report, null, 2)}\n`);
      writeFileSync(outPaths.mdPath, renderMarkdown(report));
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      } else {
        printHumanSummary(report, outPaths);
      }
    } else {
      const suite = {
        schemaVersion: 1,
        benchmark: "dx-compare-scales",
        runs,
        quick: opts.quick,
        scales: reports,
      };
      writeFileSync(outPaths.jsonPath, `${JSON.stringify(suite, null, 2)}\n`);
      writeFileSync(outPaths.mdPath, renderScaleSuiteMarkdown(reports));
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(suite, null, 2)}\n`);
      } else {
        for (const report of reports) {
          const n = report.nudo;
          const t = report.tsc;
          console.log(
            `modules=${report.fixture.modulesPerSide} nudo cold ${n.cold.wallMs.median.toFixed(1)} ms / warm ${n.warm.wallMs.median.toFixed(1)} ms; tsc cold ${t.cold.wallMs.median.toFixed(1)} ms / warm ${t.warm.wallMs.median.toFixed(1)} ms`,
          );
        }
        console.log(`wrote ${displayPath(outPaths.jsonPath)}`);
        console.log(`wrote ${displayPath(outPaths.mdPath)}`);
        if (opts.keep) console.log(`kept last fixture at ${relToRepo(corpusDir)}`);
      }
    }
  } finally {
    rmSync(rssDir, { recursive: true, force: true });
    if (opts.keep) {
      if (!opts.json) {
        process.stderr.write(
          `dx-compare: kept fixture at ${relToRepo(corpusDir)}\n`,
        );
      }
    } else {
      rmSync(corpusDir, { recursive: true, force: true });
    }
  }
}

const invokedPath = process.argv[1];
const isDirectRun =
  invokedPath !== undefined &&
  resolve(invokedPath) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  try {
    main();
  } catch (err) {
    console.error(
      `dx-compare: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exitCode = 1;
  }
}

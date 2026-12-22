/**
 * Public cache benchmark: CLI cold / warm / CI one-file-edit / max-RSS for the
 * opt-in project disk cache (nudo.cache).
 *
 * The fixture is generated deterministically under benchmark/cache/.corpus
 * (gitignored). Each workload runs as a fresh CLI process:
 *   - no-cache: package.json nudo.cache=false (baseline)
 *   - cold:     empty .nudo-cache project directory, cache enabled
 *   - warm:     same project, cache retained, repeated runs (median)
 *   - ci-edit:  cache retained, one source/contract file edited (miss only that file)
 *
 * Usage:
 *   pnpm run benchmark:cache             # build first; uses packages/nudojs/dist/index.js
 *   pnpm run benchmark:cache -- --quick
 *   pnpm run benchmark:cache -- --source # dev mode (tsx source loader; startup overhead included)
 */
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { arch, cpus, platform, release, totalmem } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { generateCacheBenchFixture } from "./generate-fixture.mts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "../..");

type WorkloadDef = {
  id: string;
  label: string;
  args: string[];
  editFile: string;
};

type RunResult = { ms: number; maxRssMiB: number };

type WorkloadResult = {
  command: string;
  nocache: RunResult;
  cold: RunResult;
  warm: {
    medianMs: number;
    minMs: number;
    maxMs: number;
    medianMaxRssMiB: number;
    samples: number;
  };
  ciEdit: RunResult;
  cache: CacheStats;
};

type CacheStats = {
  entries: number;
  bytes: number;
  namespaces: Record<string, { entries: number; bytes: number }>;
};

const WORKLOADS: WorkloadDef[] = [
  {
    id: "check",
    label: "check src",
    args: ["check", "src", "--json"],
    editFile: "src/mod00.js",
  },
  {
    id: "test",
    label: "test src",
    args: ["test", "src", "--json"],
    editFile: "src/mod00.js",
  },
  {
    id: "coverage",
    label: "contract --coverage src",
    args: ["contract", "--coverage", "src", "--min-coverage", "100", "--json"],
    editFile: "src/mod00.js",
  },
  {
    id: "emit",
    label: "contract --emit emitme.js --all --dry-run",
    args: ["contract", "--emit", "emitme.js", "--all", "--dry-run", "--json"],
    editFile: "emitme.js",
  },
  {
    id: "dts",
    label: "export --format dts bench-dep contract",
    args: [
      "export",
      "--format",
      "dts",
      "node_modules/bench-dep/index.nudo.js",
      "--dts-gate",
      "off",
      "--json",
    ],
    editFile: "node_modules/bench-dep/index.nudo.js",
  },
  {
    id: "projection",
    label: "export --format guard src/mod00.js",
    args: ["export", "--format", "guard", "src/mod00.js", "--json"],
    editFile: "src/mod00.js",
  },
  {
    id: "dts-src",
    label: "export --format dts src/mod00.js",
    args: [
      "export",
      "--format",
      "dts",
      "src/mod00.js",
      "--dts-gate",
      "off",
      "--json",
    ],
    editFile: "src/mod00.js",
  },
];

function usage(): string {
  return `Usage: pnpm run benchmark:cache [-- options]

Options:
  --quick              one sample per phase (default: 3 warm samples)
  --runs <n>           warm samples (default: 3)
  --modules <n>        generated src modules (default: 32, range 1..200)
  --source             run the CLI through tsx source (includes tsx startup)
  --cli <path>         explicit CLI JS entry (implies built mode)
  --out <name>         report basename under docs/reports (default: cache-perf-baseline)
  --keep               keep the generated fixture under benchmark/cache/.corpus/run
  -h, --help           show this help`;
}

function parsePositiveInt(raw: string, flag: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`${flag} expects a positive integer, got ${JSON.stringify(raw)}`);
  }
  return n;
}

function parseArgs(argv: string[]): {
  help: boolean;
  quick: boolean;
  runs: number | undefined;
  modules: number | undefined;
  source: boolean;
  cli: string | undefined;
  out: string;
  keep: boolean;
} {
  let help = false;
  let quick = false;
  let runs: number | undefined;
  let modules: number | undefined;
  let source = false;
  let cli: string | undefined;
  let out = "cache-perf-baseline";
  let keep = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--" && i === 0) continue;
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--quick") {
      quick = true;
    } else if (arg === "--runs") {
      runs = parsePositiveInt(argv[++i] ?? "", "--runs");
    } else if (arg === "--modules") {
      modules = parsePositiveInt(argv[++i] ?? "", "--modules");
    } else if (arg === "--source") {
      source = true;
    } else if (arg === "--cli") {
      cli = argv[++i];
      if (!cli) throw new Error("--cli expects a path");
    } else if (arg === "--out") {
      out = argv[++i] ?? "";
      if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(out)) {
        throw new Error(`--out must be a simple report name (letters/digits/hyphen), got ${JSON.stringify(out)}`);
      }
    } else if (arg === "--keep") {
      keep = true;
    } else {
      throw new Error(`unknown option ${arg}\n\n${usage()}`);
    }
  }
  return { help, quick, runs, modules, source, cli, out, keep };
}

type CliSpec = {
  mode: "built" | "source" | "explicit";
  entry: string;
  nodeArgs: string[];
};

function resolveCli(opts: { source: boolean; cli: string | undefined }): CliSpec {
  const rssHook = pathToFileURL(join(__dirname, "rss-hook.mjs")).href;
  if (opts.cli !== undefined) {
    const entry = resolve(process.cwd(), opts.cli);
    if (!existsSync(entry)) throw new Error(`--cli entry does not exist: ${entry}`);
    return { mode: "explicit", entry, nodeArgs: ["--import", rssHook, entry] };
  }
  if (opts.source) {
    const require = createRequire(import.meta.url);
    const tsxLoader = pathToFileURL(require.resolve("tsx")).href;
    const entry = join(repoRoot, "packages/nudojs/src/index.ts");
    return {
      mode: "source",
      entry,
      nodeArgs: ["--import", rssHook, "--import", tsxLoader, entry],
    };
  }
  const entry = join(repoRoot, "packages/nudojs/dist/index.js");
  if (!existsSync(entry)) {
    throw new Error(
      `built CLI not found at ${entry}; run \`pnpm build\` first or pass --source`,
    );
  }
  return { mode: "built", entry, nodeArgs: ["--import", rssHook, entry] };
}

let rssSerial = 0;

function runCli(
  cli: CliSpec,
  cwd: string,
  args: string[],
  rssDir: string,
): RunResult {
  const rssFile = join(rssDir, `rss-${process.pid}-${rssSerial++}.json`);
  rmSync(rssFile, { force: true });
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.NUDO_CACHE_DIR;
  delete env.NUDO_CACHE_KEY;
  delete env.NUDO_MAX_FORKS;
  delete env.NUDO_BENCH_RSS_FILE;
  env.NUDO_BENCH_RSS_FILE = rssFile;

  const started = performance.now();
  const res = spawnSync(process.execPath, [...cli.nodeArgs, ...args], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 180_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const ms = performance.now() - started;
  if (res.error) {
    throw new Error(`failed to spawn nudo ${args.join(" ")}: ${res.error.message}`);
  }
  if (res.status !== 0) {
    const out = res.stdout.length > 2000 ? `${res.stdout.slice(0, 2000)}…` : res.stdout;
    const err = res.stderr.length > 4000 ? `${res.stderr.slice(0, 4000)}…` : res.stderr;
    throw new Error(
      `nudo ${args.join(" ")} exited ${String(res.status)} in ${cwd}\nstdout:\n${out}\nstderr:\n${err}`,
    );
  }
  if (!res.stdout.trim()) {
    throw new Error(`nudo ${args.join(" ")} produced empty stdout in ${cwd}`);
  }
  let maxRssMiB = 0;
  try {
    if (existsSync(rssFile)) {
      const parsed = JSON.parse(readFileSync(rssFile, "utf8")) as { maxRSSKiB?: number };
      if (typeof parsed.maxRSSKiB === "number" && parsed.maxRSSKiB > 0) {
        maxRssMiB = parsed.maxRSSKiB / 1024;
      }
    }
  } finally {
    rmSync(rssFile, { force: true });
  }
  return { ms: round(ms, 1), maxRssMiB: round(maxRssMiB, 1) };
}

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

function readCacheStats(cacheDir: string): CacheStats {
  const namespaces: Record<string, { entries: number; bytes: number }> = {};
  let entries = 0;
  let bytes = 0;
  if (!existsSync(cacheDir)) return { entries, bytes, namespaces };
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      const st = statSync(p);
      if (st.isDirectory()) {
        walk(p);
        continue;
      }
      const rel = relative(cacheDir, p).split("\\").join("/");
      const ns = rel.includes("/") ? rel.slice(0, rel.indexOf("/")) : "root";
      const bucket = (namespaces[ns] ??= { entries: 0, bytes: 0 });
      bucket.entries += 1;
      bucket.bytes += st.size;
      entries += 1;
      bytes += st.size;
    }
  };
  walk(cacheDir);
  const sorted: Record<string, { entries: number; bytes: number }> = {};
  for (const key of Object.keys(namespaces).sort()) sorted[key] = namespaces[key]!;
  return { entries, bytes, namespaces: sorted };
}

function editOnce(
  projectDir: string,
  relFile: string,
  editToken: string,
  run: () => RunResult,
): RunResult {
  const target = join(projectDir, relFile);
  const original = readFileSync(target, "utf8");
  try {
    writeFileSync(target, `${original}\n// ${editToken}\n`);
    return run();
  } finally {
    writeFileSync(target, original);
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function renderMarkdown(payload: ReturnType<typeof buildPayload>): string {
  const rows = WORKLOADS.map((w) => {
    const r = payload.workloads[w.id]!;
    const speedup = r.warm.medianMs > 0 ? r.nocache.ms / r.warm.medianMs : 0;
    const ns = Object.entries(r.cache.namespaces)
      .map(([name, v]) => `${name}:${v.entries}`)
      .join(", ");
    return `| ${w.label} | \`nudo ${w.args.join(" ")}\` | ${r.nocache.ms} | ${r.cold.ms} | ${r.warm.medianMs} | ${speedup.toFixed(2)}× | ${r.ciEdit.ms} | ${r.warm.medianMaxRssMiB} | ${r.cache.entries} / ${formatBytes(r.cache.bytes)} | ${ns || "—"} |`;
  });
  const cliLabel =
    payload.cli.mode === "source"
      ? "source via tsx (startup overhead included)"
      : payload.cli.mode === "explicit"
        ? `explicit entry \`${payload.cli.entry}\``
        : `built entry \`${payload.cli.entry}\``;
  return `# Project cache benchmark — cold / warm / CI-edit / memory

> Generated by \`pnpm run benchmark:cache\` — do not hand-edit numbers.

- Host: Node ${payload.host.node}, ${payload.host.platform}/${payload.host.arch}, ${payload.host.cpus} CPUs, ${payload.host.totalMemMiB} MiB RAM
- CLI: ${cliLabel}
- Fixture: synthetic generated project (${payload.fixture.modules} modules, ${payload.fixture.functions} functions, ${payload.fixture.files} files) under \`benchmark/cache/.corpus/run\` (gitignored)
- Sampling: no-cache baseline median of ${payload.runs.baselineSamples}; warm median of ${payload.runs.warmSamples} fresh processes; cold and CI-edit are single runs${payload.runs.quick ? " (`--quick`)" : ""}

| Workload | Command | No cache (ms) | Cold cache (ms) | Warm median (ms) | Warm speedup vs no-cache | CI one-file edit (ms) | Warm max RSS (MiB) | Cache entries / size | Namespaces |
|---|---|---:|---:|---:|---:|---:|---:|---|---|
${rows.join("\n")}

## How to read this

- **No cache**: \`nudo.cache\` is off in \`package.json\`; every process recomputes the full analysis.
- **Cold cache**: cache enabled, \`.nudo-cache\` removed before the run — process cold + empty disk cache.
- **Warm (CI restore)**: same cache directory retained; each sample is a fresh CLI process (the CI restore case).
- **CI one-file edit**: cache retained, one source/contract file appended with a comment then restored — only that file's key changes.
- **max RSS**: child \`process.resourceUsage().maxRSS\` via the benchmark RSS hook (Linux reports KiB; the hook converts to MiB).
- Cache size is the \`.nudo-cache\` directory left by that workload after the warm phase; namespaces are the disk-cache subdirectories (\`check\`, \`test\`, \`contract\`, \`contract-emit\`, \`package-contract\`).
- \`--source\` mode includes tsx startup (~0.7 s) and loader memory; built mode is the product measurement.

This suite measures the **opt-in disk cache and process memory** only. It is not a TypeScript comparison, not an accuracy suite, and not a substitute for the S1 / OSS latency suites. Numbers are host-dependent; compare within one host and one CLI build.
`;
}

function buildPayload(args: {
  cli: CliSpec;
  fixture: ReturnType<typeof generateCacheBenchFixture>;
  workloads: Record<string, WorkloadResult>;
  quick: boolean;
  baselineSamples: number;
  warmSamples: number;
}) {
  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    host: {
      node: process.version,
      platform: platform(),
      arch: arch(),
      release: release(),
      cpus: cpus().length,
      totalMemMiB: Math.round(totalmem() / 1024 ** 2),
    },
    cli: {
      mode: args.cli.mode,
      entry: relative(repoRoot, args.cli.entry).split("\\").join("/") || args.cli.entry,
    },
    fixture: {
      modules: args.fixture.modules,
      functions: args.fixture.functions,
      files: args.fixture.files,
    },
    runs: {
      quick: args.quick,
      baselineSamples: args.baselineSamples,
      warmSamples: args.warmSamples,
    },
    workloads: args.workloads,
  };
}

function main(): void {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(usage());
    return;
  }
  const warmSamples = opts.runs ?? (opts.quick ? 1 : 3);
  const baselineSamples = opts.quick ? 1 : Math.min(warmSamples, 3);
  const cli = resolveCli(opts);
  const corpusRoot = join(__dirname, ".corpus", "run");
  const rssDir = join(__dirname, ".corpus", "rss");
  rmSync(rssDir, { recursive: true, force: true });
  mkdirSync(rssDir, { recursive: true });

  const fixture = generateCacheBenchFixture(corpusRoot, {
    ...(opts.modules !== undefined ? { modules: opts.modules } : {}),
  });
  const cacheDir = join(fixture.cacheProject, ".nudo-cache");
  const results: Record<string, WorkloadResult> = {};

  try {
    for (const w of WORKLOADS) {
      process.stderr.write(`benchmark[${w.id}] …\n`);
      const baseline: RunResult[] = [];
      for (let i = 0; i < baselineSamples; i += 1) {
        baseline.push(runCli(cli, fixture.noCacheProject, w.args, rssDir));
      }
      const nocache: RunResult = {
        ms: round(median(baseline.map((r) => r.ms)), 1),
        maxRssMiB: round(median(baseline.map((r) => r.maxRssMiB)), 1),
      };

      rmSync(cacheDir, { recursive: true, force: true });
      const cold = runCli(cli, fixture.cacheProject, w.args, rssDir);

      const warm: RunResult[] = [];
      for (let i = 0; i < warmSamples; i += 1) {
        warm.push(runCli(cli, fixture.cacheProject, w.args, rssDir));
      }
      const cache = readCacheStats(cacheDir);

      const ciEdit = editOnce(fixture.cacheProject, w.editFile, `bench-ci-edit-${w.id}`, () =>
        runCli(cli, fixture.cacheProject, w.args, rssDir),
      );

      results[w.id] = {
        command: `nudo ${w.args.join(" ")}`,
        nocache,
        cold,
        warm: {
          medianMs: round(median(warm.map((r) => r.ms)), 1),
          minMs: Math.min(...warm.map((r) => r.ms)),
          maxMs: Math.max(...warm.map((r) => r.ms)),
          medianMaxRssMiB: round(median(warm.map((r) => r.maxRssMiB)), 1),
          samples: warmSamples,
        },
        ciEdit,
        cache,
      };
    }

    const payload = buildPayload({
      cli,
      fixture,
      workloads: results,
      quick: opts.quick,
      baselineSamples,
      warmSamples,
    });
    const reportsDir = join(repoRoot, "docs", "reports");
    mkdirSync(reportsDir, { recursive: true });
    const jsonPath = join(reportsDir, `${opts.out}.json`);
    const mdPath = join(reportsDir, `${opts.out}.md`);
    writeFileSync(jsonPath, `${JSON.stringify(payload, null, 2)}\n`);
    const md = renderMarkdown(payload);
    writeFileSync(mdPath, md);
    process.stderr.write(`wrote ${relative(repoRoot, jsonPath)} + ${relative(repoRoot, mdPath)}\n`);
    for (const w of WORKLOADS) {
      const r = results[w.id]!;
      console.log(
        `${w.id.padEnd(8)} no-cache ${String(r.nocache.ms).padStart(7)} ms  cold ${String(r.cold.ms).padStart(7)} ms  warm ${String(r.warm.medianMs).padStart(7)} ms  ci-edit ${String(r.ciEdit.ms).padStart(7)} ms  warmRSS ${r.warm.medianMaxRssMiB} MiB`,
      );
    }
  } finally {
    rmSync(rssDir, { recursive: true, force: true });
    if (!opts.keep) rmSync(join(__dirname, ".corpus"), { recursive: true, force: true });
    else process.stderr.write(`kept fixture at ${relative(repoRoot, corpusRoot)}\n`);
  }
}

main();

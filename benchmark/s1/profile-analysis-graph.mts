/**
 * 分析图 spike（只读 profiler）：把真实小包的冷/暖 analyzeFile 与 checkSource
 * 按文件、loadModule 调用和缓存边界拆开，用于评估「项目级按需分析图 / 模块摘要」
 * 是否值得做。
 *
 * 只读：不写仓库文件，不修改生产代码；原始 JSON 可选写到 --out（建议 /tmp/...）。
 * 默认语料 = node_modules/semver 的前 20 个 JS 文件（--limit 可调；--files 可显式指定）。
 *
 * 用法（仓根）：
 *   pnpm exec tsx benchmark/s1/profile-analysis-graph.mts
 *   pnpm exec tsx benchmark/s1/profile-analysis-graph.mts --package commander --limit 7 --rounds 2
 *   pnpm exec tsx benchmark/s1/profile-analysis-graph.mts --package semver --limit 20 --json > /tmp/analysis-graph.json
 *   pnpm exec tsx benchmark/s1/profile-analysis-graph.mts --files node_modules/semver/index.js,node_modules/semver/classes/semver.js --rounds 2
 *
 * 内存：语料按 --max-bytes（默认 256 KiB）跳过超大文件；默认小包/小文件避免 OOM。
 * 大包或慢宿主建议显式限制堆：
 *   NODE_OPTIONS=--max-old-space-size=4096 pnpm exec tsx benchmark/s1/profile-analysis-graph.mts --package yargs --limit 10
 *
 * 阶段口径：
 * - cold analyzeFile：每轮 resetAllAnalysisCaches() + resetFnSummaryCache()；
 * - warm analyzeFile：不重置，连续跑同一批文件（应命中 analysis-file 缓存）；
 * - cold checkSource：每轮重置 service/core 会话缓存、check/parse/generalize/exec memo 与 fn-summary；
 * - warm checkSource：不重置（应命中 checkSource 整文件 memo）；
 * - isolated cold analyzeFile：每个抽样文件前重置全部会话缓存，再单独 analyzeFile 一次
 *   （近似「按需分析一个入口」的冷启动成本，抽样数由 --isolated-limit 控制）。
 *
 * 说明：instrumented loadModule 是稳定身份的包装器（warm memo 键不因包装器换身份而失效）；
 * loadModule 调用量与耗时来自该包装器，包含 defaultLoadModule 的解析 + 读盘。
 */
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { arch, cpus, platform, totalmem } from "node:os";
import { join, relative as pathRelative, resolve as pathResolve } from "node:path";
import { performance } from "node:perf_hooks";

const ROOT = join(import.meta.dirname, "..", "..");
const argv = process.argv.slice(2);
const has = (name: string): boolean => argv.includes(name);
const opt = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  if (i === -1) return undefined;
  const v = argv[i + 1];
  if (v === undefined || v.startsWith("--")) {
    console.error(`[profile-analysis-graph] ${name} requires a value`);
    process.exit(2);
  }
  return v;
};
const intOpt = (name: string, fallback: number, min: number): number => {
  const raw = opt(name);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) {
    console.error(`[profile-analysis-graph] ${name} requires an integer >= ${min}`);
    process.exit(2);
  }
  return n;
};

if (has("--help") || has("-h")) {
  console.log(`Usage: pnpm exec tsx benchmark/s1/profile-analysis-graph.mts [options]

Options:
  --package <name>         node_modules package to profile (default: semver)
  --files <a,b,...>        explicit file list (overrides --package)
  --limit <n>              keep first n sorted files; 0 = no cap (default: 20)
  --rounds <n>             rounds for each cold/warm phase (default: 2)
  --isolated-limit <n>     sampled files for isolated per-entry cold analyze; 0 = skip (default: 6)
  --max-bytes <n>          skip files larger than n bytes (default: 262144)
  --entry-throws <mode>    checkSource entryThrows: error|warning|off (default: off)
  --json                   print JSON payload to stdout (human report suppressed)
  --out <path>             write JSON payload to path (use a temp path)
  --help, -h               show this help

Memory: restrict heap for large packages, e.g.
  NODE_OPTIONS=--max-old-space-size=4096 pnpm exec tsx benchmark/s1/profile-analysis-graph.mts --package yargs --limit 10`);
  process.exit(0);
}

const PACKAGE = opt("--package") ?? "semver";
const FILES_ARG = opt("--files");
const LIMIT = intOpt("--limit", 20, 0);
const ROUNDS = intOpt("--rounds", 2, 1);
const ISOLATED_LIMIT = intOpt("--isolated-limit", 6, 0);
const MAX_BYTES = intOpt("--max-bytes", 256 * 1024, 1);
const ENTRY_THROWS = opt("--entry-throws") ?? "off";
if (ENTRY_THROWS !== "error" && ENTRY_THROWS !== "warning" && ENTRY_THROWS !== "off") {
  console.error("[profile-analysis-graph] --entry-throws must be error|warning|off");
  process.exit(2);
}
const JSON_STDOUT = has("--json");
const OUT_PATH = opt("--out");

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "coverage", ".nudo", ".bundles", "out", "tmp"]);
const JS_EXTS = [".js", ".mjs", ".cjs"];

type CorpusFile = { path: string; label: string; source: string; bytes: number };

function fail(msg: string): never {
  console.error(`[profile-analysis-graph] ${msg}`);
  process.exit(2);
}

function collectJsFiles(rootDir: string): { files: string[]; skippedLarge: number } {
  const out: string[] = [];
  let skippedLarge = 0;
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) stack.push(p);
      } else if (e.isFile() && JS_EXTS.some((ext) => e.name.endsWith(ext)) && !e.name.endsWith(".nudo.js")) {
        try {
          if (statSync(p).size > MAX_BYTES) {
            skippedLarge++;
            continue;
          }
        } catch {
          continue;
        }
        out.push(p);
      }
    }
  }
  return { files: out.sort(), skippedLarge };
}

let corpusKind: "package" | "files";
let corpusDisplay: string;
let packageName: string | undefined;
let packageDir: string | undefined;
let discovered: string[] = [];
let skippedLarge = 0;
let files: CorpusFile[] = [];

if (FILES_ARG !== undefined) {
  corpusKind = "files";
  packageName = undefined;
  corpusDisplay = "explicit --files";
  const requested = FILES_ARG.split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (requested.length === 0) fail("--files is empty");
  for (const raw of requested) {
    const p = pathResolve(process.cwd(), raw);
    if (!existsSync(p) || !statSync(p).isFile()) fail(`file not found: ${raw}`);
    if (statSync(p).size > MAX_BYTES) {
      skippedLarge++;
      continue;
    }
    discovered.push(p);
  }
  if (discovered.length === 0) fail(`no files left after --max-bytes=${MAX_BYTES}`);
  const ordered = [...discovered].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const selectedPaths = LIMIT > 0 ? ordered.slice(0, LIMIT) : ordered;
  files = selectedPaths.map((p) => {
    const relRoot = pathRelative(ROOT, p);
    const label = relRoot.startsWith("..") ? p : relRoot;
    const source = readFileSync(p, "utf-8");
    return { path: p, label, source, bytes: source.length };
  });
} else {
  corpusKind = "package";
  packageName = PACKAGE;
  packageDir = join(ROOT, "node_modules", PACKAGE);
  if (!existsSync(packageDir)) fail(`package not found: node_modules/${PACKAGE}`);
  corpusDisplay = `node_modules/${PACKAGE}`;
  const found = collectJsFiles(packageDir);
  discovered = found.files;
  skippedLarge = found.skippedLarge;
  if (discovered.length === 0) fail(`no JS files found under ${packageDir}`);
  const selectedPaths = LIMIT > 0 ? discovered.slice(0, LIMIT) : discovered;
  files = selectedPaths.map((p) => {
    const label = pathRelative(packageDir!, p).split("\\").join("/");
    const source = readFileSync(p, "utf-8");
    return { path: p, label, source, bytes: source.length };
  });
}

const totalBytes = files.reduce((n, f) => n + f.bytes, 0);
console.error(
  `[profile-analysis-graph] corpus=${corpusDisplay} files=${files.length}/${discovered.length} bytes=${totalBytes} rounds=${ROUNDS} limit=${LIMIT} isolatedLimit=${ISOLATED_LIMIT} node=${process.version}`,
);

// ---------------------------------------------------------------------------
// 动态加载公开入口（与既有 benchmark 同口径：直接载入源码入口，不起子进程）
// ---------------------------------------------------------------------------

type LoadModule = (spec: string, fromFile: string) => string | undefined;
type AnalysisResultLike = {
  functions: Array<{ name: string; cases?: unknown[] }>;
  diagnostics: Array<{ severity?: string; code?: string }>;
  bindings: Map<string, unknown>;
  externalFunctions?: Array<unknown>;
  caseHints?: Array<unknown>;
};
type CheckReportLike = {
  ok: boolean;
  issues: Array<{ severity: string; code?: string }>;
  signatures: Array<{ entry?: boolean; name?: string }>;
  summary: { functions: number; errors: number; warnings: number; infos: number };
};

const svc = (await import(join(ROOT, "packages/service/src/index.ts"))) as {
  analyzeFile: (
    filePath: string,
    source: string,
    activeCases?: Map<string, number>,
    externalCallRecords?: unknown[],
    loadModule?: LoadModule,
  ) => AnalysisResultLike;
  defaultLoadModule: LoadModule;
  resetAllAnalysisCaches: () => void;
  buildModuleGraph: (
    files: string[],
    cache?: Map<string, { mtimeMs: number; size: number; edges: string[] }>,
  ) => { imports: Map<string, Set<string>>; dependents: Map<string, Set<string>> };
  computeDirtySet: (dependents: Map<string, Set<string>>, changed: string) => string[];
  topoSortDirty: (imports: Map<string, Set<string>>, dirty: string[]) => string[];
  getAnalysisFileCacheSize: () => number;
  getFnAnalysisCacheSize: () => number;
  getEvalCacheSize: () => number;
  getAbsModuleCacheSize: () => number;
};
const core = (await import(join(ROOT, "packages/core/src/index.ts"))) as {
  checkSource: (
    filePath: string,
    source: string,
    phi: unknown,
    opts?: Record<string, unknown>,
  ) => CheckReportLike;
  pTrue: unknown;
  resetCheckSourceMemo: () => void;
  resetGeneralizeMemo: () => void;
  resetNudoModuleExecCache: () => void;
  resetParseSourceCache: () => void;
  getParseSourceCacheSize: () => number;
  getGeneralizeMemoSize: () => number;
};
const coreInternal = (await import(join(ROOT, "packages/core/src/internal.ts"))) as {
  getEvalFallbackStats: () => { internal: number; unsupported: number; moduleThrow: number; total: number };
  registerDiskLoadModuleAlias: (alias: object, base: object) => void;
  getDepGraphStats: () => {
    contentHits: number;
    contentMisses: number;
    contentStores: number;
    resolveMisses: number;
    resolveErrors: number;
    specHits: number;
    specMisses: number;
    evicted: number;
  };
};
const summaryMod = (await import(join(ROOT, "packages/core/src/algebra/key/fn-summary.ts"))) as {
  resetFnSummaryCache: () => void;
  fnSummaryStats: () => { size: number; hits: number; misses: number; stores: number };
  fnSummaryFnLevelStats: () => { hits: number; misses: number; stores: number; applied: number };
};

// 观测包装器与 defaultLoadModule 内容严格等价：依赖图 A/B 时共享磁盘验证钩子
// （NUDO_DEP_GRAPH=1 下命中不再走 instrumentedLoad；默认关时注册不生效）。
// 注册点必须在 instrumentedLoad 定义之后（下方）。

// ---------------------------------------------------------------------------
// 模块图（静态相对/裸包 import 边）：冷/暖构建 + hub/leaf 选择
// ---------------------------------------------------------------------------

const edgeCache = new Map<string, { mtimeMs: number; size: number; edges: string[] }>();
const graph0 = performance.now();
const graph = svc.buildModuleGraph(
  files.map((f) => f.path),
  edgeCache,
);
const graphBuildColdMs = +(performance.now() - graph0).toFixed(2);
const graph1 = performance.now();
svc.buildModuleGraph(
  files.map((f) => f.path),
  edgeCache,
);
const graphBuildWarmMs = +(performance.now() - graph1).toFixed(2);

const selectedPathSet = new Set(files.map((f) => f.path));
let edgeCount = 0;
let internalEdgeCount = 0;
for (const targets of graph.imports.values()) {
  for (const target of targets) {
    edgeCount++;
    if (selectedPathSet.has(target)) internalEdgeCount++;
  }
}
const fanInOf = (filePath: string): number => graph.dependents.get(filePath)?.size ?? 0;
const hubFile = files.reduce((a, b) => (fanInOf(b.path) > fanInOf(a.path) ? b : a), files[0]!);
const leafFile = files.reduce((a, b) => (fanInOf(b.path) < fanInOf(a.path) ? b : a), files[0]!);
const hubDirty = svc.topoSortDirty(
  graph.imports,
  svc.computeDirtySet(graph.dependents, hubFile.path),
);

// ---------------------------------------------------------------------------
// 观测工具
// ---------------------------------------------------------------------------

const r2 = (n: number): number => +n.toFixed(2);
const median = (xs: number[]): number => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
const quantiles = (xs: number[]) => {
  if (xs.length === 0) return { n: 0, p50: 0, p90: 0, p99: 0, min: 0, max: 0, mean: 0, sum: 0 };
  const s = [...xs].sort((a, b) => a - b);
  const at = (p: number): number => r2(s[Math.min(s.length - 1, Math.floor(s.length * p))]!);
  const sum = s.reduce((a, b) => a + b, 0);
  return {
    n: s.length,
    p50: at(0.5),
    p90: at(0.9),
    p99: at(0.99),
    min: r2(s[0]!),
    max: r2(s[s.length - 1]!),
    mean: r2(sum / s.length),
    sum: r2(sum),
  };
};

type LoadSnap = { calls: number; ms: number; bytes: number };
type PairStat = { calls: number; ms: number };
const loadStats = {
  calls: 0,
  ms: 0,
  bytes: 0,
  pairs: new Map<string, PairStat>(),
};
const resetLoadStats = (): void => {
  loadStats.calls = 0;
  loadStats.ms = 0;
  loadStats.bytes = 0;
  loadStats.pairs.clear();
};
const loadSnap = (): LoadSnap => ({ calls: loadStats.calls, ms: loadStats.ms, bytes: loadStats.bytes });
const loadDelta = (before: LoadSnap): LoadSnap => ({
  calls: loadStats.calls - before.calls,
  ms: r2(loadStats.ms - before.ms),
  bytes: loadStats.bytes - before.bytes,
});
const loadWindowSummary = () => {
  let duplicatePairs = 0;
  let duplicateCalls = 0;
  for (const p of loadStats.pairs.values()) {
    if (p.calls > 1) {
      duplicatePairs++;
      duplicateCalls += p.calls - 1;
    }
  }
  return {
    calls: loadStats.calls,
    ms: r2(loadStats.ms),
    bytes: loadStats.bytes,
    uniquePairs: loadStats.pairs.size,
    duplicatePairs,
    duplicateCalls,
  };
};

const instrumentedLoad: LoadModule = (spec, fromFile) => {
  const t = performance.now();
  let out: string | undefined;
  let completed = false;
  try {
    out = svc.defaultLoadModule(spec, fromFile);
    completed = true;
    return out;
  } finally {
    const dt = performance.now() - t;
    loadStats.calls++;
    loadStats.ms += dt;
    if (completed && out !== undefined) loadStats.bytes += out.length;
    const key = `${fromFile}\0${spec}`;
    const p = loadStats.pairs.get(key);
    if (p) {
      p.calls++;
      p.ms += dt;
    } else {
      loadStats.pairs.set(key, { calls: 1, ms: dt });
    }
  }
};

coreInternal.registerDiskLoadModuleAlias(instrumentedLoad, svc.defaultLoadModule);

type SummarySnap = {
  inst: { size: number; hits: number; misses: number; stores: number };
  fn: { hits: number; misses: number; stores: number; applied: number };
};
const summarySnap = (): SummarySnap => ({
  inst: summaryMod.fnSummaryStats(),
  fn: summaryMod.fnSummaryFnLevelStats(),
});
const summaryDelta = (a: SummarySnap, b: SummarySnap) => ({
  inst: {
    hits: b.inst.hits - a.inst.hits,
    misses: b.inst.misses - a.inst.misses,
    stores: b.inst.stores - a.inst.stores,
    sizeAfter: b.inst.size,
  },
  fn: {
    hits: b.fn.hits - a.fn.hits,
    misses: b.fn.misses - a.fn.misses,
    stores: b.fn.stores - a.fn.stores,
    applied: b.fn.applied - a.fn.applied,
  },
});

const cacheSnap = () => {
  const fb = coreInternal.getEvalFallbackStats();
  return {
    analysisFile: svc.getAnalysisFileCacheSize(),
    fnAnalysis: svc.getFnAnalysisCacheSize(),
    evalCache: svc.getEvalCacheSize(),
    absModuleCache: svc.getAbsModuleCacheSize(),
    parseSource: core.getParseSourceCacheSize(),
    generalizeMemo: core.getGeneralizeMemoSize(),
    evalFallbacks: { total: fb.total, internal: fb.internal, unsupported: fb.unsupported, moduleThrow: fb.moduleThrow },
    depGraph: coreInternal.getDepGraphStats(),
  };
};
const memorySnap = () => {
  const m = process.memoryUsage();
  return { rssMiB: +(m.rss / 1048576).toFixed(1), heapUsedMiB: +(m.heapUsed / 1048576).toFixed(1) };
};
let rssPeakMiB = 0;
const touchRss = (): void => {
  rssPeakMiB = Math.max(rssPeakMiB, process.memoryUsage().rss / 1048576);
};

type MetricRow = {
  file: string;
  ms: number;
  loadCalls: number;
  loadMs: number;
  loadBytes: number;
  error?: string;
  functions?: number;
  externalFunctions?: number;
  diagnostics?: number;
  cases?: number;
  bindings?: number;
  entries?: number;
  entrySignatures?: number;
  checkFunctions?: number;
  issues?: number;
  errors?: number;
  warnings?: number;
  infos?: number;
};

function analyzeRow(file: string, ms: number, load: LoadSnap, result?: AnalysisResultLike, error?: string): MetricRow {
  const row: MetricRow = {
    file,
    ms: r2(ms),
    loadCalls: load.calls,
    loadMs: load.ms,
    loadBytes: load.bytes,
  };
  if (error !== undefined) row.error = error;
  if (result !== undefined) {
    const fns = result.functions ?? [];
    row.functions = fns.length;
    row.externalFunctions = result.externalFunctions?.length ?? 0;
    row.diagnostics = result.diagnostics?.length ?? 0;
    row.cases = fns.reduce((n, f) => n + (f.cases?.length ?? 0), 0);
    row.bindings = result.bindings?.size ?? 0;
  }
  return row;
}

function checkRow(file: string, ms: number, load: LoadSnap, report?: CheckReportLike, error?: string): MetricRow {
  const row: MetricRow = {
    file,
    ms: r2(ms),
    loadCalls: load.calls,
    loadMs: load.ms,
    loadBytes: load.bytes,
  };
  if (error !== undefined) row.error = error;
  if (report !== undefined) {
    const sigs = report.signatures ?? [];
    row.entries = sigs.length;
    row.entrySignatures = sigs.filter((s) => s.entry === true).length;
    row.checkFunctions = report.summary?.functions ?? 0;
    row.issues = report.issues?.length ?? 0;
    row.errors = report.issues?.filter((i) => i.severity === "error").length ?? 0;
    row.warnings = report.issues?.filter((i) => i.severity === "warning").length ?? 0;
    row.infos = report.issues?.filter((i) => i.severity === "info").length ?? 0;
  }
  return row;
}

type PhaseRound = {
  round: number;
  totalMs: number;
  load: ReturnType<typeof loadWindowSummary>;
  summaryDelta: ReturnType<typeof summaryDelta>;
  caches: ReturnType<typeof cacheSnap>;
  memory: ReturnType<typeof memorySnap>;
  errors: number;
  rows: MetricRow[];
};

const COUNT_KEYS = [
  "functions",
  "externalFunctions",
  "diagnostics",
  "cases",
  "bindings",
  "entries",
  "entrySignatures",
  "checkFunctions",
  "issues",
  "errors",
  "warnings",
  "infos",
] as const;

type PerFileSummary = MetricRow & {
  medianMs: number;
  minMs: number;
  maxMs: number;
  medianLoadMs: number;
};

function summarizePhase(rounds: PhaseRound[]) {
  const byFile = new Map<string, MetricRow[]>();
  for (const round of rounds) {
    for (const row of round.rows) {
      const list = byFile.get(row.file);
      if (list) list.push(row);
      else byFile.set(row.file, [row]);
    }
  }
  const perFile: PerFileSummary[] = [...byFile.entries()]
    .map(([file, rs]) => {
      const times = rs.map((r) => r.ms);
      const first = rs[0]!;
      const loadMs = rs.map((r) => r.loadMs);
      const loadCalls = rs.map((r) => r.loadCalls);
      return {
        ...first,
        file,
        ms: r2(median(times)),
        medianMs: r2(median(times)),
        minMs: r2(Math.min(...times)),
        maxMs: r2(Math.max(...times)),
        loadCalls: Math.round(median(loadCalls)),
        loadMs: r2(median(loadMs)),
        medianLoadMs: r2(median(loadMs)),
      };
    })
    .sort((a, b) => b.medianMs - a.medianMs);

  const totals: Record<string, number> = {};
  for (const key of COUNT_KEYS) {
    if (rounds[0]!.rows.some((r) => r[key] !== undefined)) {
      totals[key] = rounds[0]!.rows.reduce((n, r) => n + (r[key] ?? 0), 0);
    }
  }
  return {
    rounds,
    perFile,
    quantiles: quantiles(perFile.map((p) => p.medianMs)),
    totals,
  };
}

function pickEvenly<T>(xs: T[], k: number): T[] {
  if (k <= 0 || xs.length === 0) return [];
  if (k >= xs.length) return [...xs];
  if (k === 1) return [xs[0]!];
  const idx = new Map<number, T>();
  for (let i = 0; i < k; i++) {
    const j = Math.round((i * (xs.length - 1)) / (k - 1));
    idx.set(j, xs[j]!);
  }
  return [...idx.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
}

// ---------------------------------------------------------------------------
// 测量阶段
// ---------------------------------------------------------------------------

const rssStartMiB = +(process.memoryUsage().rss / 1048576).toFixed(1);
touchRss();

// 1) cold analyzeFile
const coldAnalyzeRounds: PhaseRound[] = [];
for (let r = 0; r < ROUNDS; r++) {
  svc.resetAllAnalysisCaches();
  core.resetCheckSourceMemo();
  core.resetGeneralizeMemo();
  core.resetNudoModuleExecCache();
  core.resetParseSourceCache();
  summaryMod.resetFnSummaryCache();
  resetLoadStats();
  const sumBefore = summarySnap();
  const t0 = performance.now();
  const rows: MetricRow[] = [];
  let errors = 0;
  for (const f of files) {
    const l0 = loadSnap();
    const t = performance.now();
    let result: AnalysisResultLike | undefined;
    let error: string | undefined;
    try {
      result = svc.analyzeFile(f.path, f.source, undefined, undefined, instrumentedLoad);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    const ms = performance.now() - t;
    touchRss();
    if (error !== undefined) errors++;
    rows.push(analyzeRow(f.label, ms, loadDelta(l0), result, error));
  }
  const totalMs = performance.now() - t0;
  coldAnalyzeRounds.push({
    round: r + 1,
    totalMs: r2(totalMs),
    load: loadWindowSummary(),
    summaryDelta: summaryDelta(sumBefore, summarySnap()),
    caches: cacheSnap(),
    memory: memorySnap(),
    errors,
    rows,
  });
  console.error(`[profile-analysis-graph] cold analyze round ${r + 1}: ${r2(totalMs)} ms`);
}

// 2) warm analyzeFile（不重置，复用刚建立的会话缓存）
const warmAnalyzeRounds: PhaseRound[] = [];
for (let r = 0; r < ROUNDS; r++) {
  resetLoadStats();
  const sumBefore = summarySnap();
  const t0 = performance.now();
  const rows: MetricRow[] = [];
  let errors = 0;
  for (const f of files) {
    const l0 = loadSnap();
    const t = performance.now();
    let result: AnalysisResultLike | undefined;
    let error: string | undefined;
    try {
      result = svc.analyzeFile(f.path, f.source, undefined, undefined, instrumentedLoad);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    const ms = performance.now() - t;
    touchRss();
    if (error !== undefined) errors++;
    rows.push(analyzeRow(f.label, ms, loadDelta(l0), result, error));
  }
  const totalMs = performance.now() - t0;
  warmAnalyzeRounds.push({
    round: r + 1,
    totalMs: r2(totalMs),
    load: loadWindowSummary(),
    summaryDelta: summaryDelta(sumBefore, summarySnap()),
    caches: cacheSnap(),
    memory: memorySnap(),
    errors,
    rows,
  });
  console.error(`[profile-analysis-graph] warm analyze round ${r + 1}: ${r2(totalMs)} ms`);
}

// 3) cold checkSource
const coldCheckRounds: PhaseRound[] = [];
for (let r = 0; r < ROUNDS; r++) {
  svc.resetAllAnalysisCaches();
  core.resetCheckSourceMemo();
  core.resetGeneralizeMemo();
  core.resetNudoModuleExecCache();
  core.resetParseSourceCache();
  summaryMod.resetFnSummaryCache();
  resetLoadStats();
  const sumBefore = summarySnap();
  const t0 = performance.now();
  const rows: MetricRow[] = [];
  let errors = 0;
  for (const f of files) {
    const l0 = loadSnap();
    const t = performance.now();
    let report: CheckReportLike | undefined;
    let error: string | undefined;
    try {
      report = core.checkSource(f.path, f.source, core.pTrue, {
        entryThrows: ENTRY_THROWS,
        loadModule: instrumentedLoad,
        fromFile: f.path,
      });
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    const ms = performance.now() - t;
    touchRss();
    if (error !== undefined) errors++;
    rows.push(checkRow(f.label, ms, loadDelta(l0), report, error));
  }
  const totalMs = performance.now() - t0;
  coldCheckRounds.push({
    round: r + 1,
    totalMs: r2(totalMs),
    load: loadWindowSummary(),
    summaryDelta: summaryDelta(sumBefore, summarySnap()),
    caches: cacheSnap(),
    memory: memorySnap(),
    errors,
    rows,
  });
  console.error(`[profile-analysis-graph] cold check round ${r + 1}: ${r2(totalMs)} ms`);
}

// 4) warm checkSource（不重置 check memo）
const warmCheckRounds: PhaseRound[] = [];
for (let r = 0; r < ROUNDS; r++) {
  resetLoadStats();
  const sumBefore = summarySnap();
  const t0 = performance.now();
  const rows: MetricRow[] = [];
  let errors = 0;
  for (const f of files) {
    const l0 = loadSnap();
    const t = performance.now();
    let report: CheckReportLike | undefined;
    let error: string | undefined;
    try {
      report = core.checkSource(f.path, f.source, core.pTrue, {
        entryThrows: ENTRY_THROWS,
        loadModule: instrumentedLoad,
        fromFile: f.path,
      });
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    const ms = performance.now() - t;
    touchRss();
    if (error !== undefined) errors++;
    rows.push(checkRow(f.label, ms, loadDelta(l0), report, error));
  }
  const totalMs = performance.now() - t0;
  warmCheckRounds.push({
    round: r + 1,
    totalMs: r2(totalMs),
    load: loadWindowSummary(),
    summaryDelta: summaryDelta(sumBefore, summarySnap()),
    caches: cacheSnap(),
    memory: memorySnap(),
    errors,
    rows,
  });
  console.error(`[profile-analysis-graph] warm check round ${r + 1}: ${r2(totalMs)} ms`);
}

// 5) isolated per-entry cold analyzeFile（每个文件单独清缓存）
type IsolatedSample = MetricRow & {
  loadMs: number;
  loadBytes: number;
};
const isolatedSamples: IsolatedSample[] = [];
let isolatedTotalMs = 0;
let isolatedErrors = 0;
for (const f of pickEvenly(files, ISOLATED_LIMIT)) {
  svc.resetAllAnalysisCaches();
  core.resetCheckSourceMemo();
  core.resetGeneralizeMemo();
  core.resetNudoModuleExecCache();
  core.resetParseSourceCache();
  summaryMod.resetFnSummaryCache();
  resetLoadStats();
  const l0 = loadSnap();
  const t = performance.now();
  let result: AnalysisResultLike | undefined;
  let error: string | undefined;
  try {
    result = svc.analyzeFile(f.path, f.source, undefined, undefined, instrumentedLoad);
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  const ms = performance.now() - t;
  touchRss();
  if (error !== undefined) isolatedErrors++;
  isolatedTotalMs += ms;
  const row = analyzeRow(f.label, ms, loadDelta(l0), result, error);
  isolatedSamples.push(row);
}
console.error(
  `[profile-analysis-graph] isolated cold analyze: ${isolatedSamples.length} files, ${r2(isolatedTotalMs)} ms`,
);

const coldAnalyze = summarizePhase(coldAnalyzeRounds);
const warmAnalyze = summarizePhase(warmAnalyzeRounds);
const coldCheck = summarizePhase(coldCheckRounds);
const warmCheck = summarizePhase(warmCheckRounds);
const isolatedColdAnalyze = {
  samples: isolatedSamples.sort((a, b) => b.ms - a.ms),
  quantiles: quantiles(isolatedSamples.map((s) => s.ms)),
  totalMs: r2(isolatedTotalMs),
  errors: isolatedErrors,
  load: {
    calls: isolatedSamples.reduce((n, s) => n + s.loadCalls, 0),
    ms: r2(isolatedSamples.reduce((n, s) => n + s.loadMs, 0)),
    bytes: isolatedSamples.reduce((n, s) => n + (s.loadBytes ?? 0), 0),
  },
  totals: Object.fromEntries(
    COUNT_KEYS.map((key) => [
      key,
      isolatedSamples.reduce((n, s) => n + (s[key] ?? 0), 0),
    ]).filter(([, sum]) => sum !== 0),
  ) as Record<string, number>,
};

// ---------------------------------------------------------------------------
// 报告
// ---------------------------------------------------------------------------

const cpuModel = cpus()[0]?.model ?? "unknown";
const payload = {
  generatedAt: new Date().toISOString(),
  kind: "analysis-graph-spike-profile",
  meta: {
    node: process.version,
    platform: platform(),
    arch: arch(),
    cpu: cpuModel,
    cores: cpus().length,
    totalMemGiB: +(totalmem() / 1024 ** 3).toFixed(1),
    nodeOptions: process.env.NODE_OPTIONS ? "set" : "unset",
    fsBrokerShimInjected: /shim|broker/i.test(process.env.NODE_OPTIONS ?? ""),
    rssMiBStart: rssStartMiB,
    rssMiBPeak: +rssPeakMiB.toFixed(1),
    rssMiBEnd: memorySnap().rssMiB,
    options: {
      corpusKind,
      package: packageName,
      limit: LIMIT,
      rounds: ROUNDS,
      isolatedLimit: ISOLATED_LIMIT,
      maxBytes: MAX_BYTES,
      entryThrows: ENTRY_THROWS,
      depGraph: process.env.NUDO_DEP_GRAPH === "1" ? "on" : "off",
    },
  },
  depGraphStats: coreInternal.getDepGraphStats(),
  corpus: {
    source: corpusDisplay,
    discoveredFiles: discovered.length,
    selectedFiles: files.length,
    skippedLarge,
    maxBytes: MAX_BYTES,
    bytes: totalBytes,
    files: files.map((f) => ({ file: f.label, bytes: f.bytes })),
    graph: {
      edges: edgeCount,
      internalEdges: internalEdgeCount,
      hub: { file: hubFile.label, dependents: fanInOf(hubFile.path), dirtyCount: hubDirty.length },
      leaf: { file: leafFile.label, dependents: fanInOf(leafFile.path) },
      buildColdMs: graphBuildColdMs,
      buildWarmCachedMs: graphBuildWarmMs,
    },
  },
  phases: {
    coldAnalyze,
    warmAnalyze,
    coldCheck,
    warmCheck,
    isolatedColdAnalyze,
  },
};

const payloadJson = JSON.stringify(payload, null, 2);
if (OUT_PATH !== undefined) {
  const outPath = pathResolve(process.cwd(), OUT_PATH);
  writeFileSync(outPath, payloadJson + "\n");
  console.error(`[profile-analysis-graph] JSON -> ${outPath}`);
}

const fmtLoad = (load: { calls: number; ms: number; bytes: number; uniquePairs?: number; duplicatePairs?: number; duplicateCalls?: number }) =>
  `${load.calls} calls / ${r2(load.ms)} ms / ${load.bytes} chars` +
  (load.uniquePairs !== undefined ? ` (uniquePairs=${load.uniquePairs}, dupPairs=${load.duplicatePairs}, dupCalls=${load.duplicateCalls})` : "");

const fmtCaches = (c: ReturnType<typeof cacheSnap>) =>
  `analysisFile=${c.analysisFile} fnAnalysis=${c.fnAnalysis} eval=${c.evalCache} absModule=${c.absModuleCache} parse=${c.parseSource} generalize=${c.generalizeMemo} fallbacks=${c.evalFallbacks.total} (internal=${c.evalFallbacks.internal}, unsupported=${c.evalFallbacks.unsupported}, moduleThrow=${c.evalFallbacks.moduleThrow}) depGraph=${c.depGraph.contentHits}hit/${c.depGraph.contentMisses}miss/${c.depGraph.contentStores}store/${c.depGraph.resolveMisses}resMiss/${c.depGraph.specHits}specHit`;

const fmtSummaryDelta = (d: ReturnType<typeof summaryDelta>) =>
  `inst hits/misses/stores=${d.inst.hits}/${d.inst.misses}/${d.inst.stores} (size=${d.inst.sizeAfter}); fn hits/misses/stores/applied=${d.fn.hits}/${d.fn.misses}/${d.fn.stores}/${d.fn.applied}`;

function humanPhase(
  title: string,
  phase: ReturnType<typeof summarizePhase>,
  top = 6,
): string[] {
  const lines: string[] = [];
  const last = phase.rounds[phase.rounds.length - 1]!;
  const loadLines = phase.rounds
    .map((r) => `r${r.round}: ${fmtLoad(r.load)}; summary ${fmtSummaryDelta(r.summaryDelta)}`)
    .join(" | ");
  lines.push(`=== ${title} ===`);
  lines.push(`round totals (ms): ${phase.rounds.map((r) => `${r.round}=${r.totalMs}`).join(" ")}`);
  lines.push(
    `per-file ms: p50=${phase.quantiles.p50} p90=${phase.quantiles.p90} p99=${phase.quantiles.p99} min=${phase.quantiles.min} max=${phase.quantiles.max} mean=${phase.quantiles.mean}`,
  );
  lines.push(`loadModule: ${loadLines}`);
  const totals = Object.entries(phase.totals)
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
  if (totals.length > 0) lines.push(`totals: ${totals}`);
  lines.push(`caches (last round): ${fmtCaches(last.caches)}`);
  lines.push(`rss/heap (last round): ${last.memory.rssMiB} MiB / ${last.memory.heapUsedMiB} MiB; errors=${phase.rounds.reduce((n, r) => n + r.errors, 0)}`);
  lines.push(`slowest ${Math.min(top, phase.perFile.length)} files (median ms, load calls/ms):`);
  for (const row of phase.perFile.slice(0, top)) {
    lines.push(
      `  ${String(row.medianMs).padStart(9)} ms  load=${String(row.loadCalls).padStart(4)}/${String(row.loadMs).padStart(8)}ms  ${row.file}${row.error ? `  ERROR=${row.error}` : ""}`,
    );
  }
  return lines;
}

const humanLines: string[] = [];
humanLines.push(
  `analysis-graph spike profile — ${corpusDisplay}: ${files.length}/${discovered.length} files, ${totalBytes} bytes; node=${process.version}; ${platform()} ${arch()}; ${cpuModel} (${cpus().length} cores); NODE_OPTIONS=${process.env.NODE_OPTIONS ? "set" : "unset"}; fsBrokerShim=${/shim|broker/i.test(process.env.NODE_OPTIONS ?? "")}`,
);
humanLines.push(
  `graph: edges=${edgeCount} (internal=${internalEdgeCount}); hub=${hubFile.label} dependents=${fanInOf(hubFile.path)} dirty=${hubDirty.length}; leaf=${leafFile.label} dependents=${fanInOf(leafFile.path)}; build cold=${graphBuildColdMs}ms warmCached=${graphBuildWarmMs}ms`,
);
humanLines.push(
  `options: limit=${LIMIT} rounds=${ROUNDS} isolatedLimit=${ISOLATED_LIMIT} maxBytes=${MAX_BYTES} entryThrows=${ENTRY_THROWS} skippedLarge=${skippedLarge}`,
);
humanLines.push(...humanPhase("cold analyzeFile", coldAnalyze));
humanLines.push(...humanPhase("warm analyzeFile", warmAnalyze));
humanLines.push(...humanPhase("cold checkSource", coldCheck));
humanLines.push(...humanPhase("warm checkSource", warmCheck));
humanLines.push("=== isolated per-entry cold analyzeFile ===");
humanLines.push(
  `samples=${isolatedColdAnalyze.samples.length} total=${isolatedColdAnalyze.totalMs}ms p50=${isolatedColdAnalyze.quantiles.p50} p90=${isolatedColdAnalyze.quantiles.p90} p99=${isolatedColdAnalyze.quantiles.p99} max=${isolatedColdAnalyze.quantiles.max}`,
);
humanLines.push(
  `loadModule: calls=${isolatedColdAnalyze.load.calls} / ${isolatedColdAnalyze.load.ms}ms; errors=${isolatedColdAnalyze.errors}`,
);
for (const s of isolatedColdAnalyze.samples) {
  humanLines.push(
    `  ${String(s.ms).padStart(9)} ms  load=${String(s.loadCalls).padStart(4)}/${String(s.loadMs).padStart(8)}ms  ${s.file}${s.error ? `  ERROR=${s.error}` : ""}`,
  );
}
humanLines.push(
  `rss: start=${rssStartMiB} MiB peak=${r2(rssPeakMiB)} MiB end=${memorySnap().rssMiB} MiB`,
);

if (JSON_STDOUT) {
  process.stdout.write(payloadJson + "\n");
} else {
  console.log(humanLines.join("\n"));
}

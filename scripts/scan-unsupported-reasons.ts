#!/usr/bin/env tsx
/**
 * 真实 npm 包 unsupported 原因统计扫描（Phase 4 迁移证据 + CI 预算门禁）。
 *
 * 用法：
 *   tsx scripts/scan-unsupported-reasons.ts [--json] [pkg...]
 *   tsx scripts/scan-unsupported-reasons.ts --check [--baseline <path>] [--json] [pkg...]
 *   tsx scripts/scan-unsupported-reasons.ts --update-baseline [--baseline <path>]
 * 默认：scripts/lib/corpus.mjs 的全量语料（与 scan-real-packages.ts 同序）。
 *
 * 每个文件前重置统计，checkSource 后读取快照，累加 local（局部降级）/
 * fallback（求值回落）计数与受影响文件数；不写任何文档。
 *
 * `--check` 对比 `scripts/unsupported-reasons-baseline.json`（可在测试/局部扫描时
 * 用 `--baseline <path>` 指向别处）：以下任一情况 exit 1，并打印 package / file /
 * reason 级差异：
 *   - checkErrors（扫描异常）超过基线；
 *   - 任何 fallback 事件（fail-closed 违规，基线不豁免）；
 *   - 新增受影响文件 / 新增 reason；
 *   - unsupported warning 总数或单文件 warning 数超过基线；
 *   - 全局 / 单文件 / 单 reason 事件数超过基线。
 * 计数下降不失败（只提示基线可收缩，`--update-baseline` 重写）。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { checkSource, pTrue } from "../packages/core/src/index.ts";
import {
  DIAG,
  getUnsupportedReasonStats,
  resetUnsupportedReasonStats,
  type UnsupportedReasonStats,
} from "../packages/core/src/internal.ts";
import { defaultLoadModule } from "../packages/service/src/index.ts";
import { CORPUS, corpusPkgDir } from "./lib/corpus.mjs";

const root = resolve(".");
const rawArgv = process.argv.slice(2).filter((arg) => arg !== "--");
let jsonOutput = false;
let checkMode = false;
let updateBaseline = false;
let baselinePath = join(root, "scripts", "unsupported-reasons-baseline.json");
let baselineExplicit = false;
const packageArgs: string[] = [];

for (let i = 0; i < rawArgv.length; i++) {
  const arg = rawArgv[i]!;
  if (arg === "--json") {
    jsonOutput = true;
  } else if (arg === "--check") {
    checkMode = true;
  } else if (arg === "--update-baseline") {
    updateBaseline = true;
  } else if (arg === "--baseline") {
    const value = rawArgv[++i];
    if (!value) {
      console.error("error: --baseline requires a path");
      process.exit(2);
    }
    baselinePath = resolve(value);
    baselineExplicit = true;
  } else if (arg.startsWith("--baseline=")) {
    const value = arg.slice("--baseline=".length);
    if (!value) {
      console.error("error: --baseline requires a path");
      process.exit(2);
    }
    baselinePath = resolve(value);
    baselineExplicit = true;
  } else if (arg.startsWith("-")) {
    console.error(`error: unknown flag ${arg}`);
    process.exit(2);
  } else {
    packageArgs.push(arg);
  }
}

if (checkMode && updateBaseline) {
  console.error("error: --check and --update-baseline are mutually exclusive");
  process.exit(2);
}
if (updateBaseline && packageArgs.length > 0 && !baselineExplicit) {
  console.error(
    "error: --update-baseline must scan the full corpus unless --baseline <path> is explicit",
  );
  process.exit(2);
}

const pkgs = packageArgs.length > 0 ? packageArgs : CORPUS;

type ChannelTotals = { local: number; fallback: number; total: number };

type ReasonCount = ChannelTotals;

type ReasonAggregate = ChannelTotals & { files: number };

type ScanError = { file: string; message: string };

type FileSummary = {
  /** package-relative path（POSIX 分隔符） */
  path: string;
  /** unsupported warning 数（`nudo:unsupported-syntax` warning issue） */
  warnings: number;
  /** 被 unsupported warning 点名的函数名（去重排序；入口影响抽样用） */
  warningFns: string[];
  /** checkSource warning + error issue 总数（定位用；门禁看 warnings） */
  issues: number;
  /** unsupported 事件通道计数 */
  total: ChannelTotals;
  /** 按 reason 的 unsupported 事件计数（无 files 字段） */
  reasons: Record<string, ReasonCount>;
};

type PackageSummary = {
  pkg: string;
  filesScanned: number;
  filesWithUnsupported: number;
  checkErrors: number;
  warnings: number;
  total: ChannelTotals;
  reasons: Record<string, ReasonAggregate>;
  errors: ScanError[];
  /** 仅列出受影响文件（有 unsupported 事件、warning 或 error） */
  files: FileSummary[];
};

type ScanPayload = {
  corpus: string[];
  filesScanned: number;
  filesWithUnsupported: number;
  checkErrors: number;
  warnings: number;
  total: ChannelTotals;
  reasons: Record<string, ReasonAggregate>;
  packages: PackageSummary[];
};

type BaselineFile = FileSummary & { pkg: string };

type Baseline = {
  version: 1;
  corpus: string[];
  filesScanned: number;
  filesWithUnsupported: number;
  checkErrors: number;
  warnings: number;
  total: ChannelTotals;
  reasons: Record<string, ReasonAggregate>;
  files: BaselineFile[];
};

type GateResult = {
  ok: boolean;
  failures: string[];
  hints: string[];
};

function emptyTotals(): ChannelTotals {
  return { local: 0, fallback: 0, total: 0 };
}

function collectJs(dir: string, max = 40): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    if (out.length >= max) return;
    let entries: string[];
    try {
      entries = readdirSync(d);
    } catch {
      return;
    }
    for (const name of entries) {
      if (out.length >= max) return;
      if (name === "node_modules" || name === "test" || name === "tests") continue;
      const p = join(d, name);
      let st;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(p);
      else if (name.endsWith(".js") && !name.endsWith(".min.js")) out.push(p);
    }
  };
  walk(dir);
  return out;
}

function addReasonStats(
  reasons: Map<string, ReasonAggregate>,
  stats: UnsupportedReasonStats,
): void {
  for (const [reason, count] of Object.entries(stats.reasons)) {
    let entry = reasons.get(reason);
    if (entry === undefined) {
      entry = { local: 0, fallback: 0, total: 0, files: 0 };
      reasons.set(reason, entry);
    }
    entry.local += count.local;
    entry.fallback += count.fallback;
    entry.total += count.total;
    entry.files += 1;
  }
}

function sortedReasons(
  reasons: Map<string, ReasonAggregate>,
): Record<string, ReasonAggregate> {
  const out: Record<string, ReasonAggregate> = {};
  for (const reason of [...reasons.keys()].sort()) {
    out[reason] = reasons.get(reason)!;
  }
  return out;
}

function sortedReasonCounts(
  reasons: Readonly<Record<string, ReasonCount>>,
): Record<string, ReasonCount> {
  const out: Record<string, ReasonCount> = {};
  for (const reason of [...Object.keys(reasons)].sort()) {
    const count = reasons[reason]!;
    out[reason] = { local: count.local, fallback: count.fallback, total: count.total };
  }
  return out;
}

function formatFileKey(pkg: string, path: string): string {
  return `${pkg}/${path}`;
}

function formatReasons(reasons: Record<string, ChannelTotals>): string {
  return Object.entries(reasons)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([reason, count]) => `${reason}(${count.local}L/${count.fallback}F/${count.total}T)`)
    .join(", ");
}

function buildBaseline(payload: ScanPayload): Baseline {
  const files: BaselineFile[] = [];
  for (const pkg of payload.packages) {
    for (const file of pkg.files) {
      files.push({ pkg: pkg.pkg, ...file });
    }
  }
  files.sort((a, b) => {
    const byPkg = a.pkg < b.pkg ? -1 : a.pkg > b.pkg ? 1 : 0;
    return byPkg !== 0 ? byPkg : a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });
  return {
    version: 1,
    corpus: payload.corpus,
    filesScanned: payload.filesScanned,
    filesWithUnsupported: payload.filesWithUnsupported,
    checkErrors: payload.checkErrors,
    warnings: payload.warnings,
    total: payload.total,
    reasons: payload.reasons,
    files,
  };
}

function readBaseline(path: string): Baseline {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new Error(
      `cannot read baseline ${path}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error(`invalid baseline ${path}: expected an object`);
  }
  const b = parsed as Partial<Baseline>;
  if (b.version !== 1) {
    throw new Error(`invalid baseline ${path}: unsupported version ${String(b.version)}`);
  }
  for (const key of ["filesScanned", "filesWithUnsupported", "checkErrors", "warnings"] as const) {
    if (typeof b[key] !== "number") {
      throw new Error(`invalid baseline ${path}: missing numeric "${key}"`);
    }
  }
  if (
    !b.total ||
    typeof b.total.local !== "number" ||
    typeof b.total.fallback !== "number" ||
    typeof b.total.total !== "number"
  ) {
    throw new Error(`invalid baseline ${path}: missing totals`);
  }
  if (!b.reasons || typeof b.reasons !== "object") {
    throw new Error(`invalid baseline ${path}: missing "reasons"`);
  }
  if (!Array.isArray(b.files)) {
    throw new Error(`invalid baseline ${path}: missing "files" array`);
  }
  return b as Baseline;
}

function compareWithBaseline(current: ScanPayload, baseline: Baseline): GateResult {
  const failures: string[] = [];
  const hints: string[] = [];

  // --- check errors -------------------------------------------------------
  if (current.checkErrors > baseline.checkErrors) {
    failures.push(
      `CHECK ERRORS ${current.checkErrors} > baseline ${baseline.checkErrors}` +
        ` (+${current.checkErrors - baseline.checkErrors})`,
    );
    for (const pkg of current.packages) {
      for (const error of pkg.errors) {
        failures.push(`  scan error ${pkg.pkg}: ${error.file}: ${error.message}`);
      }
    }
  } else if (current.checkErrors < baseline.checkErrors) {
    hints.push(`checkErrors ${current.checkErrors} < baseline ${baseline.checkErrors}`);
  }

  // --- fallback fail-closed ----------------------------------------------
  if (current.total.fallback > 0) {
    failures.push(`FALLBACK EVENTS ${current.total.fallback} (must be 0)`);
    for (const pkg of current.packages) {
      for (const file of pkg.files) {
        for (const [reason, count] of Object.entries(file.reasons)) {
          if (count.fallback > 0) {
            failures.push(
              `  fallback ${formatFileKey(pkg.pkg, file.path)} reason="${reason}":` +
                ` fallback=${count.fallback} local=${count.local} total=${count.total}`,
            );
          }
        }
      }
    }
  }

  // --- global counts ------------------------------------------------------
  if (current.filesWithUnsupported > baseline.filesWithUnsupported) {
    failures.push(
      `AFFECTED FILES (unsupported) ${current.filesWithUnsupported} > baseline` +
        ` ${baseline.filesWithUnsupported} (+${current.filesWithUnsupported - baseline.filesWithUnsupported})`,
    );
  } else if (current.filesWithUnsupported < baseline.filesWithUnsupported) {
    hints.push(
      `filesWithUnsupported ${current.filesWithUnsupported} < baseline ${baseline.filesWithUnsupported}`,
    );
  }

  if (current.warnings > baseline.warnings) {
    failures.push(
      `UNSUPPORTED WARNINGS ${current.warnings} > baseline ${baseline.warnings}` +
        ` (+${current.warnings - baseline.warnings})`,
    );
  } else if (current.warnings < baseline.warnings) {
    hints.push(`warnings ${current.warnings} < baseline ${baseline.warnings}`);
  }

  if (current.total.total > baseline.total.total) {
    failures.push(
      `EVENTS ${current.total.total} > baseline ${baseline.total.total}` +
        ` (+${current.total.total - baseline.total.total})`,
    );
  } else if (current.total.total < baseline.total.total) {
    hints.push(`events ${current.total.total} < baseline ${baseline.total.total}`);
  }

  // 每个 reason 当前出现在哪些文件（用于新增 reason 的定位）
  const filesByReason = new Map<string, string[]>();
  for (const pkg of current.packages) {
    for (const file of pkg.files) {
      const key = formatFileKey(pkg.pkg, file.path);
      for (const reason of Object.keys(file.reasons)) {
        const list = filesByReason.get(reason);
        if (list) list.push(key);
        else filesByReason.set(reason, [key]);
      }
    }
  }

  // --- global reasons -----------------------------------------------------
  for (const [reason, count] of Object.entries(current.reasons)) {
    const base = baseline.reasons[reason];
    if (!base) {
      const locations = filesByReason.get(reason) ?? [];
      failures.push(
        `NEW REASON "${reason}" local=${count.local} fallback=${count.fallback}` +
          ` total=${count.total} files=${count.files}` +
          (locations.length > 0 ? ` in ${locations.join(", ")}` : ""),
      );
      continue;
    }
    if (count.total > base.total) {
      failures.push(
        `REASON INCREASE "${reason}" events ${count.total} > baseline ${base.total}` +
          ` (+${count.total - base.total})`,
      );
    }
    if (count.files > base.files) {
      failures.push(
        `REASON FILES "${reason}" ${count.files} > baseline ${base.files}` +
          ` (+${count.files - base.files})` +
          (filesByReason.get(reason)?.length
            ? ` in ${filesByReason.get(reason)!.join(", ")}`
            : ""),
      );
    }
    if (count.total < base.total) {
      hints.push(`reason "${reason}" events ${count.total} < baseline ${base.total}`);
    }
  }
  for (const reason of Object.keys(baseline.reasons)) {
    if (!current.reasons[reason]) hints.push(`reason "${reason}" no longer observed`);
  }

  // --- per-file diffs -----------------------------------------------------
  const currentFiles = new Map<string, FileSummary>();
  for (const pkg of current.packages) {
    for (const file of pkg.files) {
      currentFiles.set(formatFileKey(pkg.pkg, file.path), file);
    }
  }
  const baselineFiles = new Map<string, BaselineFile>();
  for (const file of baseline.files) {
    baselineFiles.set(formatFileKey(file.pkg, file.path), file);
  }

  for (const [key, file] of currentFiles) {
    const base = baselineFiles.get(key);
    if (!base) {
      const reasons = formatReasons(file.reasons);
      failures.push(
        `NEW AFFECTED FILE ${key} warnings=${file.warnings} issues=${file.issues}` +
          ` events=${file.total.total}` +
          (reasons ? ` reasons=[${reasons}]` : ""),
      );
      continue;
    }
    if (file.warnings > base.warnings) {
      failures.push(
        `WARNINGS ${key}: ${file.warnings} > baseline ${base.warnings}` +
          ` (+${file.warnings - base.warnings})`,
      );
    } else if (file.warnings < base.warnings) {
      hints.push(`${key} warnings ${file.warnings} < baseline ${base.warnings}`);
    }
    if (file.total.total > base.total.total) {
      failures.push(
        `FILE EVENTS ${key}: ${file.total.total} > baseline ${base.total.total}` +
          ` (+${file.total.total - base.total.total})`,
      );
    } else if (file.total.total < base.total.total) {
      hints.push(`${key} events ${file.total.total} < baseline ${base.total.total}`);
    }
    for (const [reason, count] of Object.entries(file.reasons)) {
      const baseReason = base.reasons[reason];
      if (!baseReason) {
        // 全局新 reason 已在上面报告位置；这里只补「已有 reason 新进入该文件」
        if (baseline.reasons[reason] !== undefined) {
          failures.push(
            `NEW FILE REASON ${key}: "${reason}" local=${count.local}` +
              ` fallback=${count.fallback} total=${count.total}`,
          );
        }
        continue;
      }
      if (count.total > baseReason.total) {
        failures.push(
          `FILE REASON INCREASE ${key} "${reason}": ${count.total} > baseline` +
            ` ${baseReason.total} (+${count.total - baseReason.total})`,
        );
      }
    }
  }
  for (const [key, base] of baselineFiles) {
    const now = currentFiles.get(key);
    if (!now) {
      hints.push(`baseline file ${key} no longer affected`);
      continue;
    }
    if (now.warnings === base.warnings && now.total.total === base.total.total) {
      continue;
    }
    if (now.warnings <= base.warnings && now.total.total <= base.total.total) {
      hints.push(`baseline file ${key} can shrink`);
    }
  }

  return { ok: failures.length === 0, failures, hints };
}

function formatGateLines(result: GateResult, baselineLabel: string): string[] {
  const lines: string[] = [];
  lines.push(
    result.ok
      ? `unsupported budget gate ok (${baselineLabel})`
      : `unsupported budget gate FAILED (${baselineLabel})`,
  );
  for (const failure of result.failures) lines.push(`  ${failure}`);
  for (const hint of result.hints) lines.push(`  note: ${hint}`);
  if (!result.ok) {
    lines.push(
      "  review the diffs above, then refresh with: pnpm run stats:unsupported -- --update-baseline",
    );
  } else if (result.hints.length > 0) {
    lines.push(
      "  baseline can shrink: pnpm run stats:unsupported -- --update-baseline",
    );
  }
  return lines;
}

const globalTotals = emptyTotals();
const globalReasons = new Map<string, ReasonAggregate>();
const packageSummaries: PackageSummary[] = [];
let totalFiles = 0;
let totalFilesWithUnsupported = 0;
let totalCheckErrors = 0;
let totalWarnings = 0;

for (const pkg of pkgs) {
  const candidates = [
    corpusPkgDir(pkg),
    join(root, "node_modules", pkg),
    join(root, "node_modules", "@types", pkg),
  ];
  const dir = candidates.find((c) => existsSync(c));
  if (!dir) {
    console.error(`skip ${pkg}: not in node_modules`);
    packageSummaries.push({
      pkg,
      filesScanned: 0,
      filesWithUnsupported: 0,
      checkErrors: 0,
      warnings: 0,
      total: emptyTotals(),
      reasons: {},
      errors: [],
      files: [],
    });
    continue;
  }

  const pkgTotals = emptyTotals();
  const pkgReasons = new Map<string, ReasonAggregate>();
  const pkgErrors: ScanError[] = [];
  const pkgFilesList: FileSummary[] = [];
  let pkgFiles = 0;
  let pkgFilesWithUnsupported = 0;
  let pkgWarnings = 0;

  for (const f of collectJs(dir)) {
    let source: string;
    try {
      source = readFileSync(f, "utf8");
    } catch {
      continue;
    }
    if (source.length > 400_000) continue;
    pkgFiles++;

    resetUnsupportedReasonStats();
    let warnings = 0;
    let warningFns: string[] = [];
    let issues = 0;
    try {
      const report = checkSource(f, source, pTrue, {
        entryThrows: "off",
        loadModule: defaultLoadModule,
        fromFile: f,
      });
      const unsupported = report.issues.filter(
        (i) => i.severity === "warning" && i.code === DIAG.unsupportedSyntax,
      );
      warnings = unsupported.length;
      warningFns = [...new Set(unsupported.map((i) => (typeof i.fn === "string" ? i.fn : "(top-level)")))].sort();
      issues = report.issues.filter(
        (i) => i.severity === "warning" || i.severity === "error",
      ).length;
    } catch (e) {
      pkgErrors.push({ file: relative(root, f), message: String(e) });
    }

    pkgWarnings += warnings;
    totalWarnings += warnings;

    const stats = getUnsupportedReasonStats();
    const fileReasons = sortedReasonCounts(stats.reasons);
    const fileTotals = emptyTotals();
    if (stats.total > 0) {
      pkgFilesWithUnsupported++;
      addReasonStats(pkgReasons, stats);
      addReasonStats(globalReasons, stats);
      for (const count of Object.values(stats.reasons)) {
        pkgTotals.local += count.local;
        pkgTotals.fallback += count.fallback;
        pkgTotals.total += count.total;
        globalTotals.local += count.local;
        globalTotals.fallback += count.fallback;
        globalTotals.total += count.total;
        fileTotals.local += count.local;
        fileTotals.fallback += count.fallback;
        fileTotals.total += count.total;
      }
    }

    if (stats.total > 0 || warnings > 0) {
      pkgFilesList.push({
        path: relative(dir, f).replaceAll("\\", "/"),
        warnings,
        warningFns,
        issues,
        total: fileTotals,
        reasons: fileReasons,
      });
    }
  }

  pkgFilesList.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  packageSummaries.push({
    pkg,
    filesScanned: pkgFiles,
    filesWithUnsupported: pkgFilesWithUnsupported,
    checkErrors: pkgErrors.length,
    warnings: pkgWarnings,
    total: pkgTotals,
    reasons: sortedReasons(pkgReasons),
    errors: pkgErrors,
    files: pkgFilesList,
  });

  totalFiles += pkgFiles;
  totalFilesWithUnsupported += pkgFilesWithUnsupported;
  totalCheckErrors += pkgErrors.length;
}

const payload: ScanPayload = {
  corpus: pkgs,
  filesScanned: totalFiles,
  filesWithUnsupported: totalFilesWithUnsupported,
  checkErrors: totalCheckErrors,
  warnings: totalWarnings,
  total: globalTotals,
  reasons: sortedReasons(globalReasons),
  packages: packageSummaries,
};

let gateResult: GateResult | null = null;
let baselineLabel = relative(root, baselinePath) || baselinePath;
let fatal: string | null = null;

if (updateBaseline) {
  try {
    mkdirSync(dirname(baselinePath), { recursive: true });
    writeFileSync(baselinePath, JSON.stringify(buildBaseline(payload), null, 2) + "\n", "utf8");
  } catch (e) {
    fatal = `cannot write baseline ${baselinePath}: ${e instanceof Error ? e.message : String(e)}`;
  }
}

if (checkMode && fatal === null) {
  try {
    const baseline = readBaseline(baselinePath);
    gateResult = compareWithBaseline(payload, baseline);
  } catch (e) {
    fatal = e instanceof Error ? e.message : String(e);
  }
}

if (fatal !== null) {
  console.error(`error: ${fatal}`);
  if (checkMode) {
    console.error(
      "  no baseline at expected path? create one with: pnpm run stats:unsupported -- --update-baseline",
    );
  }
  process.exit(2);
}

if (jsonOutput) {
  if (gateResult !== null) {
    console.log(
      JSON.stringify(
        {
          ...payload,
          gate: {
            ok: gateResult.ok,
            baseline: baselineLabel,
            failures: gateResult.failures,
            hints: gateResult.hints,
          },
        },
        null,
        2,
      ),
    );
    if (!gateResult.ok) {
      for (const line of formatGateLines(gateResult, baselineLabel).slice(1)) {
        console.error(line);
      }
    }
  } else {
    console.log(JSON.stringify(payload, null, 2));
  }
  if (updateBaseline) console.error(`baseline updated: ${baselineLabel}`);
} else {
  const lines: string[] = [];
  lines.push(
    `scanned ${totalFiles} JS files across ${pkgs.length} packages` +
      ` (${totalFilesWithUnsupported} with unsupported, ${totalWarnings} warnings,` +
      ` ${totalCheckErrors} check errors)`,
  );
  lines.push(
    `unsupported: ${globalTotals.local} local + ${globalTotals.fallback} fallback = ${globalTotals.total} events`,
  );

  if (globalReasons.size === 0) {
    lines.push("no unsupported reasons recorded");
  } else {
    const rows = [...globalReasons.entries()].sort(
      (a, b) => b[1].total - a[1].total || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0),
    );
    const reasonWidth = Math.max(6, ...rows.map(([reason]) => reason.length));
    lines.push("");
    lines.push(
      `reason`.padEnd(reasonWidth) +
        `  ${"local".padStart(7)}  ${"fallback".padStart(8)}  ${"total".padStart(6)}  ${"files".padStart(5)}`,
    );
    for (const [reason, count] of rows) {
      lines.push(
        reason.padEnd(reasonWidth) +
          `  ${String(count.local).padStart(7)}` +
          `  ${String(count.fallback).padStart(8)}` +
          `  ${String(count.total).padStart(6)}` +
          `  ${String(count.files).padStart(5)}`,
      );
    }
  }

  lines.push("");
  for (const pkg of packageSummaries) {
    const reasons = Object.entries(pkg.reasons);
    lines.push(
      `## ${pkg.pkg} — ${pkg.filesScanned} files, ${pkg.total.total} events` +
        ` (${pkg.total.local} local / ${pkg.total.fallback} fallback),` +
        ` ${pkg.filesWithUnsupported} affected, ${pkg.checkErrors} errors,` +
        ` ${pkg.warnings} warnings`,
    );
    if (reasons.length === 0) {
      lines.push("  (none)");
    } else {
      for (const [reason, count] of reasons) {
        lines.push(
          `  ${reason}: local=${count.local} fallback=${count.fallback}` +
            ` total=${count.total} files=${count.files}`,
        );
      }
    }
    for (const file of pkg.files) {
      const fileReasons = formatReasons(file.reasons);
      lines.push(
        `  ! ${file.path}: ${file.total.total} events` +
          ` (${file.total.local} local / ${file.total.fallback} fallback),` +
          ` ${file.warnings} warnings, ${file.issues} issues` +
          (fileReasons ? ` [${fileReasons}]` : "") +
          (file.warningFns.length > 0 ? ` fns=${file.warningFns.join(",")}` : ""),
      );
    }
  }
  if (updateBaseline) {
    lines.push("");
    lines.push(`baseline updated: ${baselineLabel}`);
  }
  if (gateResult !== null) {
    lines.push("");
    lines.push(...formatGateLines(gateResult, baselineLabel));
  }
  console.log(lines.join("\n"));
}

if (gateResult !== null && !gateResult.ok) {
  process.exitCode = 1;
}

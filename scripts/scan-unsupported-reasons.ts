#!/usr/bin/env tsx
/**
 * 真实 npm 包 unsupported 原因统计扫描（决定 Phase 4 词法单元迁移是否值得）。
 * 用法：npx tsx scripts/scan-unsupported-reasons.ts [--json] [pkg...]
 * 默认：scripts/lib/corpus.mjs 的全量语料（与 scan-real-packages.ts 同序）。
 *
 * 每个文件前重置统计，checkSource 后读取快照，累加 local（局部降级）/
 * fallback（求值回落）计数与受影响文件数；不写任何文档。
 */
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { checkSource, pTrue } from "../packages/core/src/index.ts";
import {
  getUnsupportedReasonStats,
  resetUnsupportedReasonStats,
  type UnsupportedReasonStats,
} from "../packages/core/src/internal.ts";
import { defaultLoadModule } from "../packages/service/src/index.ts";
import { CORPUS, corpusPkgDir } from "./lib/corpus.mjs";

const root = resolve(".");
const argv = process.argv.slice(2).filter((arg) => arg !== "--");
const jsonOutput = argv.includes("--json");
const packageArgs = argv.filter((arg) => arg !== "--json");
const pkgs = packageArgs.length > 0 ? packageArgs : CORPUS;

type ChannelTotals = { local: number; fallback: number; total: number };

type ReasonAggregate = ChannelTotals & { files: number };

type ScanError = { file: string; message: string };

type PackageSummary = {
  pkg: string;
  filesScanned: number;
  filesWithUnsupported: number;
  checkErrors: number;
  total: ChannelTotals;
  reasons: Record<string, ReasonAggregate>;
  errors: ScanError[];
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

const globalTotals = emptyTotals();
const globalReasons = new Map<string, ReasonAggregate>();
const packageSummaries: PackageSummary[] = [];
let totalFiles = 0;
let totalFilesWithUnsupported = 0;
let totalCheckErrors = 0;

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
      total: emptyTotals(),
      reasons: {},
      errors: [],
    });
    continue;
  }

  const pkgTotals = emptyTotals();
  const pkgReasons = new Map<string, ReasonAggregate>();
  const pkgErrors: ScanError[] = [];
  let pkgFiles = 0;
  let pkgFilesWithUnsupported = 0;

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
    try {
      checkSource(f, source, pTrue, {
        entryThrows: "off",
        loadModule: defaultLoadModule,
        fromFile: f,
      });
    } catch (e) {
      pkgErrors.push({ file: relative(root, f), message: String(e) });
    }

    const stats = getUnsupportedReasonStats();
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
      }
    }
  }

  packageSummaries.push({
    pkg,
    filesScanned: pkgFiles,
    filesWithUnsupported: pkgFilesWithUnsupported,
    checkErrors: pkgErrors.length,
    total: pkgTotals,
    reasons: sortedReasons(pkgReasons),
    errors: pkgErrors,
  });

  totalFiles += pkgFiles;
  totalFilesWithUnsupported += pkgFilesWithUnsupported;
  totalCheckErrors += pkgErrors.length;
}

if (jsonOutput) {
  const payload = {
    corpus: pkgs,
    filesScanned: totalFiles,
    filesWithUnsupported: totalFilesWithUnsupported,
    checkErrors: totalCheckErrors,
    total: globalTotals,
    reasons: sortedReasons(globalReasons),
    packages: packageSummaries,
  };
  console.log(JSON.stringify(payload, null, 2));
} else {
  const lines: string[] = [];
  lines.push(
    `scanned ${totalFiles} JS files across ${pkgs.length} packages` +
      ` (${totalFilesWithUnsupported} with unsupported, ${totalCheckErrors} check errors)`,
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
        ` ${pkg.filesWithUnsupported} affected, ${pkg.checkErrors} errors`,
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
  }
  console.log(lines.join("\n"));
}

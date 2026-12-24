#!/usr/bin/env tsx
/**
 * 入口级精度抽样（Phase 4 评估 / 回归对照）。
 *
 * 用法：
 *   tsx scripts/sample-entry-precision.ts [--json] [--out <path>] [--modules]
 *     [--modules-depth <n>] [--compare <baseline.json>] [pkg...]
 * 默认：scripts/lib/corpus.mjs 的全量语料；pkg 参数可追加扩展包
 * （如 `semver tsup yargs typescript`）。
 *
 * 每个文件调用 `checkSource(..., { entryThrows:"off", loadModule, fromFile })`，
 * 取 `report.signatures` 中 `entry:true` 的导出/类方法入口，统计：
 * - `entryUnknown`：真 unknown（`isTrueUnknownAbs` 口径：shape unknown 无 lit
 *   term，含 union 含 unknown）或 `never` 的入口数；
 * - `entryImprecise`：`entryUnknown` 或 conf 为 `opaque` / `partial` 的入口数；
 * - 每个入口的 name/display/conf/shape/throws 便于与基线对照。
 *
 * `--modules`：对每个文件先用 service 的 `evalAbsModuleGraph` 构建相对 import
 * 模块图并传给 checkSource（更接近 CLI/SERVICE 的入口推断；较慢）。默认
 * `--modules-depth=4` 限制递归深度（无界深链在 tsup/大包依赖图可能 OOM）；
 * 但含大型裸依赖/打包产物的文件（如 `tsup/dist/index.js`）带模块图求值仍可能
 * 很慢或耗尽内存——该模式只建议对小组件包/抽样文件使用；默认不建图（与
 * `scan-unsupported-reasons` 同口径）。
 *
 * `--compare <path>`：读入同一脚本在 flag 关时写出的 JSON，逐入口比较：
 * 输出 improved（unknown→known）/ regressed / changed（display/conf/throws/shape
 * 变化）计数与明细。典型 flag 对照：
 *   NUDO_CELL_PROTOTYPE=0 tsx scripts/sample-entry-precision.ts --out /tmp/off.json
 *   NUDO_CELL_PROTOTYPE=1 tsx scripts/sample-entry-precision.ts --out /tmp/on.json \
 *     --compare /tmp/off.json
 *
 * 不写文档、不改全局基线；仅作评估证据与复现入口。
 */
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { checkSource, pTrue, type Abs, type AbsModuleExports } from "../packages/core/src/index.ts";
import { DIAG } from "../packages/core/src/internal.ts";
import { defaultLoadModule, evalAbsModuleGraph } from "../packages/service/src/index.ts";
import { CORPUS, corpusPkgDir } from "./lib/corpus.mjs";

const root = resolve(".");
let jsonOutput = false;
let outPath: string | undefined;
let withModules = false;
let modulesDepth = 4;
let comparePath: string | undefined;
const packageArgs: string[] = [];
const rawArgv = process.argv.slice(2).filter((arg) => arg !== "--");

for (let i = 0; i < rawArgv.length; i++) {
  const arg = rawArgv[i]!;
  if (arg === "--json") {
    jsonOutput = true;
  } else if (arg === "--modules") {
    withModules = true;
  } else if (arg === "--modules-depth") {
    const value = rawArgv[++i];
    if (!value || !/^\d+$/.test(value) || Number(value) < 1) {
      console.error("error: --modules-depth requires a positive integer");
      process.exit(2);
    }
    modulesDepth = Number(value);
  } else if (arg.startsWith("--modules-depth=")) {
    const value = arg.slice("--modules-depth=".length);
    if (!/^\d+$/.test(value) || Number(value) < 1) {
      console.error("error: --modules-depth requires a positive integer");
      process.exit(2);
    }
    modulesDepth = Number(value);
  } else if (arg === "--out") {
    const value = rawArgv[++i];
    if (!value) {
      console.error("error: --out requires a path");
      process.exit(2);
    }
    outPath = resolve(value);
  } else if (arg.startsWith("--out=")) {
    outPath = resolve(arg.slice("--out=".length));
  } else if (arg === "--compare") {
    const value = rawArgv[++i];
    if (!value) {
      console.error("error: --compare requires a path");
      process.exit(2);
    }
    comparePath = resolve(value);
  } else if (arg.startsWith("--compare=")) {
    comparePath = resolve(arg.slice("--compare=".length));
  } else if (arg === "--help" || arg === "-h") {
    console.log(
      [
        "usage: tsx scripts/sample-entry-precision.ts [--json] [--out <path>] [--modules]",
        "       [--modules-depth <n>] [--compare <baseline.json>] [pkg...]",
        "env: NUDO_CELL_PROTOTYPE=0|1",
      ].join("\n"),
    );
    process.exit(0);
  } else if (arg.startsWith("-")) {
    console.error(`error: unknown flag ${arg}`);
    process.exit(2);
  } else {
    packageArgs.push(arg);
  }
}

const pkgs = packageArgs.length > 0 ? packageArgs : CORPUS;

type EntrySummary = {
  name: string;
  display: string;
  conf: string;
  shape: string;
  throws?: string;
  unknown: boolean;
  imprecise: boolean;
};

type FileSummary = {
  pkg: string;
  path: string;
  warnings: number;
  warningFns: string[];
  entrySignatures: number;
  entryUnknown: number;
  entryImprecise: number;
  entries: EntrySummary[];
  scanError?: string;
};

type PackageSummary = {
  pkg: string;
  filesScanned: number;
  filesWithUnsupported: number;
  warnings: number;
  entrySignatures: number;
  entryUnknown: number;
  entryImprecise: number;
  files: FileSummary[];
  scanErrors: number;
};

type ScanPayload = {
  version: 1;
  env: { cellPrototype: string };
  modules: boolean;
  modulesDepth?: number;
  corpus: string[];
  filesScanned: number;
  filesWithUnsupported: number;
  warnings: number;
  entrySignatures: number;
  entryUnknown: number;
  entryImprecise: number;
  scanErrors: number;
  packages: PackageSummary[];
};

type EntryDelta = {
  pkg: string;
  path: string;
  name: string;
  kind: "improved" | "regressed" | "changed" | "added" | "removed";
  off?: Omit<EntrySummary, "unknown" | "imprecise">;
  on?: Omit<EntrySummary, "unknown" | "imprecise">;
};

type Comparison = {
  baseline: string;
  warningsDelta: number;
  entrySignaturesDelta: number;
  entryUnknownDelta: number;
  entryImpreciseDelta: number;
  changedEntries: number;
  improvedEntries: number;
  regressedEntries: number;
  deltas: EntryDelta[];
};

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

function isTrueUnknown(a: Abs | undefined): boolean {
  if (!a) return false;
  if (a.shape.k === "unknown") return a.term?.op !== "lit";
  if (a.shape.k === "sum") return a.shape.members.some((m) => isTrueUnknown(m));
  return false;
}

function entrySummary(sig: {
  name: string;
  display: string;
  conf: string;
  throws?: string;
  abs: Abs;
}): EntrySummary {
  const unknown = isTrueUnknown(sig.abs) || sig.abs.shape.k === "never";
  const shape = sig.abs.shape.k;
  return {
    name: sig.name,
    display: sig.display,
    conf: sig.conf,
    shape,
    ...(sig.throws !== undefined ? { throws: sig.throws } : {}),
    unknown,
    imprecise: unknown || sig.conf === "opaque" || sig.conf === "partial",
  };
}

function summaryWithoutFlags(
  e: EntrySummary,
): Omit<EntrySummary, "unknown" | "imprecise"> {
  const { unknown: _unknown, imprecise: _imprecise, ...rest } = e;
  return rest;
}

function sameEntryFace(a: EntrySummary, b: EntrySummary): boolean {
  return (
    a.display === b.display &&
    a.conf === b.conf &&
    a.shape === b.shape &&
    (a.throws ?? "") === (b.throws ?? "")
  );
}

function scanPkg(pkg: string): PackageSummary {
  const dirCandidates = [
    corpusPkgDir(pkg),
    join(root, "node_modules", pkg),
    join(root, "node_modules", "@types", pkg),
  ];
  const dir = dirCandidates.find((c) => existsSync(c));
  const pkgSummary: PackageSummary = {
    pkg,
    filesScanned: 0,
    filesWithUnsupported: 0,
    warnings: 0,
    entrySignatures: 0,
    entryUnknown: 0,
    entryImprecise: 0,
    files: [],
    scanErrors: 0,
  };
  if (!dir) return pkgSummary;

  for (const file of collectJs(dir)) {
    let source: string;
    try {
      source = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    if (source.length > 400_000) continue;
    pkgSummary.filesScanned++;

    let modules: Record<string, AbsModuleExports> | undefined;
    if (withModules) {
      try {
        modules = evalAbsModuleGraph(source, file, { maxDepth: modulesDepth }).modules;
      } catch {
        modules = undefined;
      }
    }

    const relPath = relative(dir, file).replaceAll("\\", "/");
    let warnings = 0;
    let warningFns: string[] = [];
    let entries: EntrySummary[] = [];
    let scanError: string | undefined;
    try {
      const report = checkSource(file, source, pTrue, {
        entryThrows: "off",
        loadModule: defaultLoadModule,
        fromFile: file,
        ...(modules ? { modules } : {}),
      });
      const unsupported = report.issues.filter(
        (i) => i.severity === "warning" && i.code === DIAG.unsupportedSyntax,
      );
      warnings = unsupported.length;
      warningFns = [
        ...new Set(unsupported.map((i) => (typeof i.fn === "string" ? i.fn : "(top-level)"))),
      ].sort();
      entries = report.signatures
        .filter((s) => s.entry === true)
        .map(entrySummary)
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    } catch (e) {
      scanError = String(e);
      pkgSummary.scanErrors++;
    }

    const entryUnknown = entries.filter((e) => e.unknown).length;
    const entryImprecise = entries.filter((e) => e.imprecise).length;
    pkgSummary.warnings += warnings;
    pkgSummary.entrySignatures += entries.length;
    pkgSummary.entryUnknown += entryUnknown;
    pkgSummary.entryImprecise += entryImprecise;
    if (warnings > 0) pkgSummary.filesWithUnsupported++;

    if (warnings > 0 || entries.length > 0 || scanError !== undefined) {
      pkgSummary.files.push({
        pkg,
        path: relPath,
        warnings,
        warningFns,
        entrySignatures: entries.length,
        entryUnknown,
        entryImprecise,
        entries,
        ...(scanError !== undefined ? { scanError } : {}),
      });
    }
  }
  return pkgSummary;
}

const packages = pkgs.map((pkg) => scanPkg(pkg));
const payload: ScanPayload = {
  version: 1,
  env: {
    cellPrototype:
      process.env.NUDO_CELL_PROTOTYPE === "1"
        ? "1"
        : process.env.NUDO_CELL_PROTOTYPE === "0"
          ? "0"
          : "unset",
  },
  modules: withModules,
  ...(withModules ? { modulesDepth } : {}),
  corpus: [...pkgs],
  filesScanned: packages.reduce((s, p) => s + p.filesScanned, 0),
  filesWithUnsupported: packages.reduce((s, p) => s + p.filesWithUnsupported, 0),
  warnings: packages.reduce((s, p) => s + p.warnings, 0),
  entrySignatures: packages.reduce((s, p) => s + p.entrySignatures, 0),
  entryUnknown: packages.reduce((s, p) => s + p.entryUnknown, 0),
  entryImprecise: packages.reduce((s, p) => s + p.entryImprecise, 0),
  scanErrors: packages.reduce((s, p) => s + p.scanErrors, 0),
  packages,
};

let comparison: Comparison | undefined;
if (comparePath !== undefined) {
  const baseline = JSON.parse(readFileSync(comparePath, "utf8")) as ScanPayload;
  const baselineFiles = new Map<string, FileSummary>();
  for (const pkg of baseline.packages ?? []) {
    for (const f of pkg.files ?? []) baselineFiles.set(`${f.pkg}/${f.path}`, f);
  }
  const deltas: EntryDelta[] = [];
  for (const pkg of packages) {
    for (const f of pkg.files) {
      const base = baselineFiles.get(`${f.pkg}/${f.path}`);
      const baseEntries = new Map<string, EntrySummary>();
      for (const e of base?.entries ?? []) baseEntries.set(e.name, e);
      const currentNames = new Set<string>();
      for (const e of f.entries) {
        currentNames.add(e.name);
        const b = baseEntries.get(e.name);
        if (b === undefined) {
          deltas.push({
            pkg: f.pkg,
            path: f.path,
            name: e.name,
            kind: "added",
            on: summaryWithoutFlags(e),
          });
          continue;
        }
        if (sameEntryFace(b, e)) continue;
        const improved =
          (b.unknown && !e.unknown) || (b.imprecise && !e.imprecise);
        const regressed =
          (!b.unknown && e.unknown) ||
          (!b.imprecise && e.imprecise);
        const kind: EntryDelta["kind"] = improved
          ? "improved"
          : regressed
            ? "regressed"
            : "changed";
        deltas.push({
          pkg: f.pkg,
          path: f.path,
          name: e.name,
          kind,
          off: summaryWithoutFlags(b),
          on: summaryWithoutFlags(e),
        });
      }
      for (const b of baseEntries.values()) {
        if (currentNames.has(b.name)) continue;
        deltas.push({
          pkg: f.pkg,
          path: f.path,
          name: b.name,
          kind: "removed",
          off: summaryWithoutFlags(b),
        });
      }
    }
  }
  comparison = {
    baseline: relative(root, comparePath).replaceAll("\\", "/"),
    warningsDelta: payload.warnings - (baseline.warnings ?? 0),
    entrySignaturesDelta: payload.entrySignatures - (baseline.entrySignatures ?? 0),
    entryUnknownDelta: payload.entryUnknown - (baseline.entryUnknown ?? 0),
    entryImpreciseDelta: payload.entryImprecise - (baseline.entryImprecise ?? 0),
    changedEntries: deltas.length,
    improvedEntries: deltas.filter((d) => d.kind === "improved").length,
    regressedEntries: deltas.filter((d) => d.kind === "regressed").length,
    deltas,
  };
}

if (outPath !== undefined) {
  writeFileSync(
    outPath,
    JSON.stringify({ ...payload, ...(comparison ? { comparison } : {}) }, null, 2) + "\n",
    "utf8",
  );
}

if (jsonOutput) {
  console.log(JSON.stringify({ ...payload, ...(comparison ? { comparison } : {}) }, null, 2));
} else {
  console.log("package\tfiles\twarn\tentries\tunknown\timprecise");
  for (const pkg of packages) {
    console.log(
      [
        pkg.pkg,
        pkg.filesScanned,
        pkg.warnings,
        pkg.entrySignatures,
        pkg.entryUnknown,
        pkg.entryImprecise,
      ].join("\t"),
    );
  }
  console.log(
    [
      "TOTAL",
      payload.filesScanned,
      payload.warnings,
      payload.entrySignatures,
      payload.entryUnknown,
      payload.entryImprecise,
    ].join("\t"),
  );
  if (comparison) {
    console.log(
      `\ncompare ${comparison.baseline}: warnings ${comparison.warningsDelta >= 0 ? "+" : ""}${comparison.warningsDelta}, ` +
        `entries ${comparison.entrySignaturesDelta >= 0 ? "+" : ""}${comparison.entrySignaturesDelta}, ` +
        `entryUnknown ${comparison.entryUnknownDelta >= 0 ? "+" : ""}${comparison.entryUnknownDelta}, ` +
        `entryImprecise ${comparison.entryImpreciseDelta >= 0 ? "+" : ""}${comparison.entryImpreciseDelta}, ` +
        `changed ${comparison.changedEntries} (improved ${comparison.improvedEntries}, regressed ${comparison.regressedEntries})`,
    );
    for (const d of comparison.deltas.slice(0, 40)) {
      console.log(`  [${d.kind}] ${d.pkg}/${d.path} :: ${d.name}`);
      if (d.off) console.log(`    off: ${d.off.display} (${d.off.conf}/${d.off.shape})`);
      if (d.on) console.log(`    on:  ${d.on.display} (${d.on.conf}/${d.on.shape})`);
    }
    if (comparison.deltas.length > 40) {
      console.log(`  ... +${comparison.deltas.length - 40} more in --json/--out`);
    }
  }
}

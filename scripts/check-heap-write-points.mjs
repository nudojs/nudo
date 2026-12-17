#!/usr/bin/env node
/**
 * Report-only heap write-point inventory scanner (Phase 0/1 audit aid).
 *
 * Scans packages/core/src/algebra (non-test .ts files) for:
 *   - direct `.shape=` / `.term=` / `.pred=` / `.conf=` / `.facets=` writes;
 *   - `setSlot(...)` calls and direct `.slots[...]` / `delete .slots` / `.elements[...]`
 *     mutations;
 *   - writes (`set/add/delete`) to module-level WeakMap/WeakSet side tables;
 *   - whether a nearby `noteHeapWrite(...)` / `writeInPlace(...)` /
 *     `clearStaleTermPred(...)` barrier appears in the same function area;
 *   - registered heap side-table codecs (`registerHeapSideCodec`).
 *
 * This is an audit report, NOT a CI gate: unwired direct-mutation branches and
 * uncodified side tables still exist and are documented as pending audit in
 * docs/design/heap-write-inventory.md. Exit code is always 0 unless the scan
 * itself fails to read the source tree.
 *
 * Usage:
 *   node scripts/check-heap-write-points.mjs
 *   node scripts/check-heap-write-points.mjs --verbose
 *   node scripts/check-heap-write-points.mjs --json
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const scanRoot = join(repoRoot, "packages/core/src/algebra");
const verbose = process.argv.includes("--verbose");
const asJson = process.argv.includes("--json");

const TRANSACTION_INTERNAL = new Set([
  "packages/core/src/algebra/exec/runtime/heap-transaction.ts",
  "packages/core/src/algebra/state/heap-birth.ts",
  "packages/core/src/algebra/state/heap-barrier.ts",
  "packages/core/src/algebra/state/heap-side-tables.ts",
]);

const BARRIER_RE = /\b(noteHeapWrite|writeInPlace|clearStaleTermPred|markArrayView)\s*\(/;
const ROOT_FIELD_RE = /\.(shape|term|pred|conf|facets)\s*=(?!=)/g;
const SET_SLOT_RE = /\bsetSlot\s*\(/;
const SLOT_MUTATION_RE =
  /(?:\.slots\s*\[[^\]]+\]\s*=(?!=)|\.slots\s*=(?!=)|\.elements\s*\[[^\]]+\]\s*=(?!=)|\.elements\s*=(?!=)|delete\s+[\w$.]+\.(?:slots|elements)(?:\.[\w$]+|\[[^\]]+\])?)/;
const SIDE_DECL_RE =
  /^(?:export\s+)?(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*new\s+Weak(?:Map|Set)\b/;
const CODEC_RE = /registerHeapSideCodec\(\{\s*name:\s*["']([^"']+)["']/g;
const NEARBY_BEFORE = 12;

function walk(dir, out = []) {
  for (const entry of readdirSync(dir).sort()) {
    if (entry === "__tests__" || entry === "node_modules" || entry === "dist") continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, out);
    else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts")) out.push(full);
  }
  return out;
}

/** Strip block comments and trailing line comments (line-oriented; audit only). */
function stripCommentsLines(text) {
  const out = [];
  let inBlock = false;
  for (const raw of text.split(/\r?\n/)) {
    let line = raw;
    let acc = "";
    let i = 0;
    while (i < line.length) {
      if (inBlock) {
        const end = line.indexOf("*/", i);
        if (end < 0) {
          i = line.length;
          break;
        }
        inBlock = false;
        i = end + 2;
      } else {
        const block = line.indexOf("/*", i);
        const slashes = line.indexOf("//", i);
        if (block >= 0 && (slashes < 0 || block < slashes)) {
          acc += line.slice(i, block);
          inBlock = true;
          i = block + 2;
        } else if (slashes >= 0) {
          acc += line.slice(i, slashes);
          i = line.length;
        } else {
          acc += line.slice(i);
          i = line.length;
        }
      }
    }
    out.push(acc);
  }
  return out;
}

const files = walk(scanRoot);
const findings = [];
const sideTablesByFile = new Map();
const codecsByFile = new Map();
const filesWithFindings = new Map();

for (const full of files) {
  const rel = relative(repoRoot, full);
  const lines = stripCommentsLines(readFileSync(full, "utf8"));

  const declaredTables = [];
  for (const line of lines) {
    const m = SIDE_DECL_RE.exec(line);
    if (m) declaredTables.push(m[1]);
  }
  if (declaredTables.length > 0) sideTablesByFile.set(rel, declaredTables);

  const codecs = [];
  const codecRe = new RegExp(CODEC_RE.source, "g");
  for (const m of readFileSync(full, "utf8").matchAll(codecRe)) codecs.push(m[1]);
  if (codecs.length > 0) codecsByFile.set(rel, codecs);

  const barrierLines = [];
  for (let i = 0; i < lines.length; i++) {
    if (BARRIER_RE.test(lines[i])) barrierLines.push(i);
  }
  const hasNearbyBarrier = (idx) => barrierLines.some((b) => b <= idx && b >= idx - NEARBY_BEFORE);

  const fileFindings = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;

    for (const kind of ["root-field", "set-slot", "slot-mutation"]) {
      let matches = [];
      if (kind === "root-field") {
        for (const m of line.matchAll(ROOT_FIELD_RE)) {
          matches.push({ field: m[1], index: m.index ?? 0 });
        }
      } else if (kind === "set-slot" && SET_SLOT_RE.test(line)) {
        matches.push({ field: "setSlot", index: line.indexOf("setSlot") });
      } else if (kind === "slot-mutation") {
        const m = SLOT_MUTATION_RE.exec(line);
        if (m) matches.push({ field: m[0].trim(), index: m.index });
      }
      for (const m of matches) {
        const finding = {
          file: rel,
          line: i + 1,
          category: kind,
          detail: m.field,
          nearbyBarrier: hasNearbyBarrier(i),
          transactionInternal: TRANSACTION_INTERNAL.has(rel),
          snippet: line.trim().slice(0, 140),
        };
        fileFindings.push(finding);
        findings.push(finding);
      }
    }

    for (const table of declaredTables) {
      const re = new RegExp(`\\b${table}\\.(set|add|delete)\\s*\\(`, "g");
      for (const m of line.matchAll(re)) {
        const finding = {
          file: rel,
          line: i + 1,
          category: "side-table-write",
          detail: `${table}.${m[1]}`,
          nearbyBarrier: hasNearbyBarrier(i),
          transactionInternal: TRANSACTION_INTERNAL.has(rel),
          snippet: line.trim().slice(0, 140),
        };
        fileFindings.push(finding);
        findings.push(finding);
      }
    }
  }

  const mutationFindings = fileFindings.filter((f) => f.category !== "side-table-write");
  if (mutationFindings.length > 0) {
    const nearby = mutationFindings.filter((f) => f.nearbyBarrier).length;
    filesWithFindings.set(rel, {
      total: mutationFindings.length,
      nearby,
      unbarriered: mutationFindings.length - nearby,
    });
  }
}

const byCategory = {};
for (const f of findings) byCategory[f.category] = (byCategory[f.category] ?? 0) + 1;
const mutationFindings = findings.filter((f) => f.category !== "side-table-write");
const sideTableWrites = findings.filter((f) => f.category === "side-table-write");

const sideTables = [...sideTablesByFile.entries()].map(([file, names]) => ({
  file,
  tables: names,
  codecs: codecsByFile.get(file) ?? [],
}));
const uncodifiedTables = sideTables.filter((s) => s.codecs.length === 0);
const codifiedTables = sideTables.filter((s) => s.codecs.length > 0);
const allCodecNames = [...codecsByFile.values()].flat();
const unbarrieredMutations = mutationFindings.filter((f) => !f.nearbyBarrier && !f.transactionInternal);

const report = {
  scanRoot: relative(repoRoot, scanRoot),
  filesScanned: files.length,
  mutationFindingsTotal: mutationFindings.length,
  mutationFindingsNearbyBarrier: mutationFindings.filter((f) => f.nearbyBarrier).length,
  mutationFindingsUnbarriered: unbarrieredMutations.length,
  sideTableWritesTotal: sideTableWrites.length,
  mutationByCategory: Object.fromEntries(
    Object.entries(byCategory).filter(([k]) => k !== "side-table-write"),
  ),
  filesWithMutations: Object.fromEntries([...filesWithFindings.entries()].sort()),
  sideTablesDeclared: sideTables.length,
  sideTableModulesWithCodec: codifiedTables.length,
  sideTableModulesWithoutCodec: uncodifiedTables.length,
  codecsRegistered: allCodecNames,
  codecsByFile: Object.fromEntries([...codecsByFile.entries()].sort()),
  uncodifiedSideTables: uncodifiedTables.map((s) => ({ file: s.file, tables: s.tables })),
  unbarrieredMutationFiles: [
    ...new Set(unbarrieredMutations.map((f) => f.file)),
  ].sort(),
  findings,
};

if (asJson) {
  console.log(JSON.stringify(report, null, 2));
  process.exit(0);
}

console.log("heap write-point inventory (report-only; not a CI gate)");
console.log(`scan: ${report.scanRoot} (${report.filesScanned} non-test .ts files)`);
console.log(
  `mutation findings: ${report.mutationFindingsTotal} ` +
    `(nearby barrier: ${report.mutationFindingsNearbyBarrier}, ` +
    `no nearby barrier: ${report.mutationFindingsUnbarriered}) ` +
    "[" +
    Object.entries(report.mutationByCategory)
      .map(([k, v]) => `${k}=${v}`)
      .join(", ") +
    "]",
);
console.log(`side-table writes: ${report.sideTableWritesTotal}`);
console.log(
  `side-table modules: ${report.sideTablesDeclared} declared (${report.sideTableModulesWithCodec} with codec, ` +
    `${report.sideTableModulesWithoutCodec} without codec)`,
);
console.log(`registered codecs (${allCodecNames.length}): ${allCodecNames.join(", ")}`);
console.log("");
console.log("files with direct mutation findings (total / nearby-barrier / unbarriered):");
for (const [file, stats] of Object.entries(report.filesWithMutations)) {
  const tag = TRANSACTION_INTERNAL.has(file) ? " [transaction-internal]" : "";
  console.log(
    `  ${file}: ${stats.total} / ${stats.nearby} / ${stats.unbarriered}${tag}`,
  );
}
console.log("");
console.log(`side-table modules without heap codec (${uncodifiedTables.length}):`);
if (verbose) {
  for (const s of uncodifiedTables) console.log(`  ${s.file}: ${s.tables.join(", ")}`);
} else {
  console.log("  (use --verbose or --json for the full list)");
}
if (verbose) {
  console.log("");
  console.log("findings:");
  for (const f of findings) {
    console.log(
      `  ${f.file}:${f.line} [${f.category}]${f.nearbyBarrier ? " barrier-nearby" : " no-nearby-barrier"}` +
        ` ${f.detail} :: ${f.snippet}`,
    );
  }
}
console.log("");
console.log("note: report only; see docs/design/heap-write-inventory.md for the audit scope.");
process.exit(0);

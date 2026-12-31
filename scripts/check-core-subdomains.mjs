/**
 * Boundary gate for packages/core/src/algebra.
 *
 * core holds ~54% of the repo's TypeScript. 2026-11-05: 50 of the 93 flat
 * algebra/*.ts files were relocated into six new subdomains by a one-off
 * codemod (795 relative specifiers rewritten mechanically; the codemod itself
 * was retired with the migration). The remaining flat files are the unclassified
 * core kernels (abs.ts / objects.ts / leq.ts / hof.ts / …). The runtime-state
 * subdomain algebra/state/ was added later to hold kernel-safe exec state
 * (boundary enforced by scripts/check-core-deps.mjs).
 *
 * This gate freezes the remaining flat area and forces NEW modules into an
 * existing subdomain. A further consolidation moves files by hand (the one-off
 * relocation codemod was retired with the 2026-11-05 change) and LOWERS
 * MAX_TOP_LEVEL_TS; never raise it without a review.
 *
 *   node scripts/check-core-subdomains.mjs
 *
 * Raising MAX_TOP_LEVEL_TS or adding a subdomain is an architecture decision:
 * update the constant/set here AND docs/design/kernel-merge.md in the same PR.
 */
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const algebra = join(repoRoot, "packages/core/src/algebra");

const SUBDOMAINS = new Set([
  "__tests__", "arithmetic", "builtins", "exec", "state", "scan",
  "check", "format", "contract", "diagnostics", "key", "generalize",
]);

// Frozen after the 2026-11-05 relocation: 93 - 50 moved = 43 remaining.
// 2026-12-31: constraint.ts moved into contract/constraint-*.ts (7 modules) -> 42.
// Intent: no NEW flat files — a further consolidation should LOWER this.
const MAX_TOP_LEVEL_TS = 42;

const entries = readdirSync(algebra, { withFileTypes: true });
const topLevelTs = entries.filter((e) => e.isFile() && e.name.endsWith(".ts"));
const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();

const problems = [];
if (topLevelTs.length > MAX_TOP_LEVEL_TS) {
  problems.push(
    `algebra/ top level has ${topLevelTs.length} .ts files (baseline ${MAX_TOP_LEVEL_TS}); ` +
      `put new modules under ${[...SUBDOMAINS].filter((d) => d !== "__tests__").join(" / ")}, not the flat root.`,
  );
}
for (const d of dirs) {
  if (!SUBDOMAINS.has(d)) {
    problems.push(
      `unknown subdomain directory algebra/${d} — add it to SUBDOMAINS with an architecture note`,
    );
  }
}

if (problems.length > 0) {
  console.error("Core subdomain gate FAILED:");
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}

console.log(
  `ok: algebra/ top level ${topLevelTs.length}/${MAX_TOP_LEVEL_TS} .ts; subdomains: ${dirs.join(", ")}`,
);

/**
 * Dependency gate for packages/core/src/algebra.
 *
 * Enforces the kernel/state boundary:
 *   (a) no import cycles anywhere in algebra (runtime + type-only relative
 *       imports), including self-imports;
 *   (b) algebra/state/** must never import algebra/exec/**;
 *   (c) non-exec modules must import moved implementations from algebra/state/,
 *       not through the compatibility re-export shims left in exec/.
 *
 *   node scripts/check-core-deps.mjs
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const algebraRoot = join(repoRoot, "packages/core/src/algebra");
const execRoot = join(algebraRoot, "exec");
const stateRoot = join(algebraRoot, "state");

const MOVED_EXEC_FACADES = new Set([
  "exec/class-registry.ts",
  "exec/match-iter.ts",
  "exec/hooks.ts",
  "exec/runtime/state.ts",
  "exec/runtime/phi.ts",
  "exec/runtime/exit-stacks.ts",
  "exec/runtime/host-bridge.ts",
  "exec/runtime/invariant-apply.ts",
  "exec/runtime/brand-tables.ts",
  "exec/capabilities.ts",
]);

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__") continue;
      walk(path, out);
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      out.push(path);
    }
  }
  return out;
}

const IMPORT_RE =
  /(?:^|\n)\s*(?:import\s+(?:type\s+)?(?:[^;"'\n]|\n)*?\sfrom\s*|import\s*|export\s+(?:type\s+)?(?:\*(?:\s*as\s+[A-Za-z_$][\w$]*)?|\{[^}]*\})\s*from\s*)["']([^"']+)["']/g;

function relativeSpecifiers(file) {
  const text = readFileSync(file, "utf8");
  const specs = [];
  for (const match of text.matchAll(IMPORT_RE)) {
    const spec = match[1];
    if (!spec.startsWith(".")) continue;
    specs.push(spec);
  }
  return specs;
}

function resolveTargets(fromFile, spec) {
  const base = resolve(dirname(fromFile), spec);
  return base.endsWith(".ts") ? [base] : [base, `${base}.ts`];
}

const allFiles = walk(algebraRoot);
const fileSet = new Set(allFiles.map((f) => resolve(f)));

const problems = [];
const graph = new Map();
const selfImports = [];

for (const file of allFiles) {
  const absFile = resolve(file);
  const deps = new Set();
  for (const spec of relativeSpecifiers(file)) {
    const targets = resolveTargets(file, spec);
    const hit = targets.find((t) => fileSet.has(t) && existsSync(t));
    if (hit) deps.add(hit);
  }
  graph.set(absFile, deps);

  const relFile = relative(algebraRoot, absFile).split(sep).join("/");
  if (deps.has(absFile)) selfImports.push(relFile);

  const inExec = absFile === execRoot || absFile.startsWith(execRoot + sep);
  const inState = absFile === stateRoot || absFile.startsWith(stateRoot + sep);
  for (const spec of relativeSpecifiers(file)) {
    for (const target of resolveTargets(file, spec)) {
      const normalized = resolve(target);
      const underExec = normalized === execRoot || normalized.startsWith(execRoot + sep);
      if (inState && underExec) {
        problems.push(`${relFile}: state module imports exec (${spec}) — use algebra/diagnostics/* leaves instead`);
      }
      if (!inExec && underExec) {
        const relTarget = relative(algebraRoot, normalized).split(sep).join("/");
        if (MOVED_EXEC_FACADES.has(relTarget)) {
          problems.push(
            `${relFile}: imports moved implementation through exec shim ${relTarget} (${spec}) — import algebra/state/ directly`,
          );
        }
      }
    }
  }
}

// Tarjan SCC over the relative import graph.
let visitIndex = 0;
const stack = [];
const onStack = new Set();
const indices = new Map();
const lowlink = new Map();
const cyclic = [];

function strongConnect(v) {
  indices.set(v, visitIndex);
  lowlink.set(v, visitIndex);
  visitIndex++;
  stack.push(v);
  onStack.add(v);
  for (const w of graph.get(v) ?? []) {
    if (!indices.has(w)) {
      strongConnect(w);
      lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
    } else if (onStack.has(w)) {
      lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
    }
  }
  if (lowlink.get(v) === indices.get(v)) {
    const component = [];
    let w;
    do {
      w = stack.pop();
      onStack.delete(w);
      component.push(w);
    } while (w !== v);
    if (component.length > 1) {
      cyclic.push(component.map((f) => relative(algebraRoot, f).split(sep).join("/")).sort());
    }
  }
}

for (const file of graph.keys()) {
  if (!indices.has(file)) strongConnect(file);
}

for (const file of selfImports.sort()) {
  problems.push(`self import cycle: ${file}`);
}
for (const component of cyclic.sort((a, b) => b.length - a.length || a.join("\0").localeCompare(b.join("\0")))) {
  problems.push(`import cycle (${component.length} files): ${component.join(", ")}`);
}

if (problems.length > 0) {
  console.error("Core dependency gate FAILED:");
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}

console.log(
  `ok: algebra deps — state→exec 0; moved facades 0; cyclic SCCs 0; files ${allFiles.length}`,
);

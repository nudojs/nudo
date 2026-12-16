/**
 * Dependency gate for packages/service/src/emit.
 *
 * Enforces zero relative-import cycles (runtime + type-only) and zero
 * self-imports across the service emit projection modules. Keeps the
 * dts/emit projection leaves acyclic as new faces (guard adapters, schema,
 * standard) are added.
 *
 *   node scripts/check-service-emit-deps.mjs
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const emitRoot = join(repoRoot, "packages/service/src/emit");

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

const IMPORT_RE = /(?:^|\n)\s*(import|export)\s+(?:type\s+)?([\s\S]*?)["']([^"']+)["']/g;

function relativeSpecifiers(file) {
  const text = readFileSync(file, "utf8");
  const specs = [];
  for (const match of text.matchAll(IMPORT_RE)) {
    const spec = match[3];
    if (!spec.startsWith(".")) continue;
    specs.push(spec);
  }
  return specs;
}

function resolveTargets(fromFile, spec) {
  const base = resolve(dirname(fromFile), spec);
  return base.endsWith(".ts") ? [base] : [base, `${base}.ts`];
}

const allFiles = walk(emitRoot);
const fileSet = new Set(allFiles.map((f) => resolve(f)));
const problems = [];
const graph = new Map();
const selfImports = [];

for (const file of allFiles) {
  const absFile = resolve(file);
  const deps = new Set();
  for (const spec of relativeSpecifiers(file)) {
    for (const target of resolveTargets(file, spec)) {
      const normalized = resolve(target);
      if (fileSet.has(normalized) && existsSync(normalized)) deps.add(normalized);
    }
  }
  graph.set(absFile, deps);
  if (deps.has(absFile)) {
    selfImports.push(relative(emitRoot, absFile).split(sep).join("/"));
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
      cyclic.push(component.map((f) => relative(emitRoot, f).split(sep).join("/")).sort());
    }
  }
}

for (const file of graph.keys()) {
  if (!indices.has(file)) strongConnect(file);
}

for (const file of selfImports.sort()) {
  problems.push(`self import cycle: ${file}`);
}
for (const component of cyclic.sort(
  (a, b) => b.length - a.length || a.join("\0").localeCompare(b.join("\0")),
)) {
  problems.push(`import cycle (${component.length} files): ${component.join(", ")}`);
}

if (problems.length > 0) {
  console.error("Service emit dependency gate FAILED:");
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}

console.log(
  `ok: service emit deps — self imports 0; cyclic SCCs 0; files ${allFiles.length}`,
);

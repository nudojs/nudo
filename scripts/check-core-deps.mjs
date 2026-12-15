/**
 * Dependency gate for packages/core/src/algebra.
 *
 * Enforces the kernel/state boundary:
 *   (a) no new import cycles (runtime import graph; current residual SCCs are
 *       frozen explicitly below — the 99-file engine/kernel SCC is the known
 *       mutual builtins↔exec dependency awaiting the semantic-convergence phase;
 *       the 2-file SCC is the type-only AbsFacets↔facet-specs edge).
 *   (b) algebra/state/** must never import algebra/exec/**.
 *   (c) non-exec modules must import moved implementations from algebra/state/,
 *       not through the compatibility re-export shims left in exec/.
 *
 *   node scripts/check-core-deps.mjs
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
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
]);

/** Frozen residual cycles (exact file lists, sorted). Lower this list; never grow it. */
const BASELINE_CYCLIC_SCCS = [
  [
    "arithmetic.ts",
    "arithmetic/addsub.ts",
    "arithmetic/cmp.ts",
    "arithmetic/coerce.ts",
    "arithmetic/muldiv.ts",
    "arithmetic/shared.ts",
    "builtins.ts",
    "builtins/array.ts",
    "builtins/error.ts",
    "builtins/error/binary.ts",
    "builtins/error/boxed.ts",
    "builtins/error/dispatch.ts",
    "builtins/error/error-family.ts",
    "builtins/error/intl.ts",
    "builtins/error/iterator.ts",
    "builtins/error/misc-ctor.ts",
    "builtins/error/namespace.ts",
    "builtins/error/web.ts",
    "builtins/global.ts",
    "builtins/json.ts",
    "builtins/math.ts",
    "builtins/number.ts",
    "builtins/object-proto.ts",
    "builtins/object.ts",
    "builtins/object/descriptor.ts",
    "builtins/object/enum-entries.ts",
    "builtins/object/methods.ts",
    "builtins/promise.ts",
    "builtins/reflect.ts",
    "builtins/string.ts",
    "builtins/symbol.ts",
    "contract/ts-type-shape.ts",
    "exec/body-fn.ts",
    "exec/call.ts",
    "exec/calls.ts",
    "exec/class.ts",
    "exec/class/assign.ts",
    "exec/class/construct.ts",
    "exec/class/declare.ts",
    "exec/class/invoke-arr.ts",
    "exec/class/invoke.ts",
    "exec/class/prim-methods.ts",
    "exec/class/proto-borrow.ts",
    "exec/class/super.ts",
    "exec/class/this-member.ts",
    "exec/rt.ts",
    "exec/runtime.ts",
    "exec/runtime/async.ts",
    "exec/runtime/containers.ts",
    "exec/runtime/containers/arr-index.ts",
    "exec/runtime/containers/arr-make.ts",
    "exec/runtime/containers/arr-methods.ts",
    "exec/runtime/containers/collection-foreach.ts",
    "exec/runtime/containers/elems.ts",
    "exec/runtime/containers/for-in-keys.ts",
    "exec/runtime/containers/for-of.ts",
    "exec/runtime/containers/guarded-entry.ts",
    "exec/runtime/containers/iter-check.ts",
    "exec/runtime/containers/iterability.ts",
    "exec/runtime/containers/iterable-capability.ts",
    "exec/runtime/containers/iterable-guard.ts",
    "exec/runtime/containers/iterate-brand-elements.ts",
    "exec/runtime/containers/iterate.ts",
    "exec/runtime/containers/member.ts",
    "exec/runtime/containers/obj.ts",
    "exec/runtime/containers/spread-rest.ts",
    "exec/runtime/containers/template-object.ts",
    "exec/runtime/containers/user-iterator.ts",
    "exec/runtime/control.ts",
    "exec/runtime/loop-exit-join.ts",
    "exec/runtime/loop-widen.ts",
    "exec/runtime/members.ts",
    "exec/runtime/narrow.ts",
    "exec/runtime/ops.ts",
    "exec/runtime/url-live.ts",
    "exec/transpile.ts",
    "exec/transpile/async-plan.ts",
    "exec/transpile/class-emit.ts",
    "exec/transpile/degrade.ts",
    "exec/transpile/expr.ts",
    "exec/transpile/expr/assignment.ts",
    "exec/transpile/expr/function.ts",
    "exec/transpile/expr/object.ts",
    "exec/transpile/expr/operators.ts",
    "exec/transpile/expr/short-circuit.ts",
    "exec/transpile/expr/transpile.ts",
    "exec/transpile/stmt.ts",
    "exec/transpile/stmt/block.ts",
    "exec/transpile/stmt/fn-body.ts",
    "exec/transpile/stmt/loop-stmt.ts",
    "exec/transpile/stmt/module-stmt.ts",
    "exec/transpile/stmt/predicates-rel.ts",
    "exec/transpile/stmt/predicates.ts",
    "exec/transpile/stmt/statement.ts",
    "exec/transpile/stmt/switch-stmt.ts",
    "exec/transpile/stmt/try-stmt.ts",
    "methods.ts",
    "surface.ts",
    "template.ts",
  ],
  ["abs.ts", "key/facet-specs.ts"],
];

function isTestPath(file) {
  return file.split(sep).includes("__tests__");
}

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

const allFiles = walk(algebraRoot);
const fileSet = new Set(allFiles.map((f) => resolve(f)));

const problems = [];
const graph = new Map();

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
  const inState = absFile === stateRoot || absFile.startsWith(stateRoot + sep);
  const inExec = absFile === execRoot || absFile.startsWith(execRoot + sep);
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

const sortCycles = (cycles) =>
  [...cycles].map((c) => [...c].sort()).sort((a, b) => b.length - a.length || a.join("\0").localeCompare(b.join("\0")));
const actualCycles = sortCycles(cyclic);
const baselineCycles = sortCycles(BASELINE_CYCLIC_SCCS);
if (JSON.stringify(actualCycles) !== JSON.stringify(baselineCycles)) {
  const baselineKeys = new Set(baselineCycles.map((c) => c.join("\0")));
  const actualKeys = new Set(actualCycles.map((c) => c.join("\0")));
  for (const c of actualCycles) {
    if (!baselineKeys.has(c.join("\0"))) {
      problems.push(`new/changed import cycle (${c.length} files): ${c.join(", ")}`);
    }
  }
  for (const c of baselineCycles) {
    if (!actualKeys.has(c.join("\0"))) {
      problems.push(`frozen baseline cycle dissolved/improved (${c.length} files) — shrink BASELINE_CYCLIC_SCCS: ${c.join(", ")}`);
    }
  }
}

if (problems.length > 0) {
  console.error("Core dependency gate FAILED:");
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}

console.log(
  `ok: algebra deps — state→exec 0; moved facades 0; cyclic SCCs ${actualCycles.length} (frozen baseline: ${actualCycles.map((c) => c.length).join(", ")})`,
);

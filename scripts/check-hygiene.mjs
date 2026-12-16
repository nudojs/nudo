/**
 * Static hygiene gate. This repo deliberately has no ESLint / Prettier
 * (CONTRIBUTING.md "No ESLint / no Prettier — type-check only"), so the few
 * rules a type-checker cannot see are enforced here instead of by reviewers.
 *
 *   node scripts/check-hygiene.mjs
 *
 * Hard failures:
 *   1. Empty catch (real CatchClause, no statements AND no comment) in
 *      production sources. Parsed with @babel/parser — a regex would flag the
 *      many `try{}catch(e){}` snippets held as *strings* in test corpora.
 *   2. Re-implemented test harness: a local `tmpProject` that also inlines
 *      `mkdtempSync`. Thin adapters around the shared helper are allowed.
 *   3. `console.log` in non-CLI production sources (CLI output belongs to
 *      packages/nudojs; libraries use console.error/warn or the diagnostic
 *      channel).
 *   4. Published package inventory: every non-private workspace package ships
 *      README.md + LICENSE and is listed in README.md, AGENT.md,
 *      scripts/gen-releases.mjs PKGS, and docs/versioning.md.
 *
 * Scope: git-tracked .ts under packages/ (dist / node_modules excluded).
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "@babel/parser";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

const files = execFileSync("git", ["ls-files", "packages"], {
  cwd: repoRoot,
  encoding: "utf8",
})
  .split("\n")
  .filter((f) => f.endsWith(".ts") || f.endsWith(".tsx"))
  .filter((f) => !f.includes("/node_modules/") && !f.includes("/dist/"))
  // git ls-files 仍列出未提交的删除；本地跑 gate 时跳过它们
  .filter((f) => existsSync(join(repoRoot, f)));

const problems = [];

/** Minimal recursive AST walk (Babel nodes only, no comment subtrees). */
function walk(node, visit) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
    return;
  }
  if (typeof node.type === "string") visit(node);
  for (const [key, value] of Object.entries(node)) {
    if (
      key === "loc" ||
      key === "leadingComments" ||
      key === "innerComments" ||
      key === "trailingComments" ||
      key === "tokens" ||
      key === "comments"
    ) {
      continue;
    }
    walk(value, visit);
  }
}

for (const rel of files) {
  const src = readFileSync(join(repoRoot, rel), "utf8");
  const isTestSurface =
    rel.includes("/__tests__/") || rel.endsWith(".test.ts") || rel.endsWith(".spec.ts");

  // 1. real empty catch in production sources
  if (!isTestSurface) {
    let ast;
    try {
      ast = parse(src, {
        sourceType: "module",
        errorRecovery: true,
        plugins: ["typescript", "jsx"],
      });
    } catch {
      // Non-parseable source is the type-checker's job, not this gate's.
      ast = null;
    }
    if (ast) {
      walk(ast, (node) => {
        if (node.type !== "CatchClause") return;
        const body = node.body;
        const slice = src.slice(body.start, body.end);
        if (body.body.length === 0 && !/\/\/|\/\*/.test(slice)) {
          const line = src.slice(0, node.start).split("\n").length;
          problems.push(
            `${rel}:${line} empty catch without explanation — handle the error or document why it is intentionally ignored`,
          );
        }
      });
    }
  }

  // 2. inline harness re-implementation (the shared helper files are exempt)
  const isSharedHelper = rel.endsWith("/tmp-project.ts");
  if (
    !isSharedHelper &&
    /function\s+tmpProject\b/.test(src) &&
    /\bmkdtempSync\s*\(/.test(src)
  ) {
    const line = src.slice(0, src.search(/function\s+tmpProject\b/)).split("\n").length;
    problems.push(
      `${rel}:${line} inlines tmpProject — import the package's shared __tests__/tmp-project.ts (or helpers/tmp-project.ts)`,
    );
  }

  // 3. console.log in non-CLI production sources
  if (!isTestSurface && !rel.startsWith("packages/nudojs/")) {
    for (const m of src.matchAll(/\bconsole\.log\s*\(/g)) {
      const line = src.slice(0, m.index).split("\n").length;
      problems.push(
        `${rel}:${line} console.log in production source — use console.error/warn or the diagnostic channel`,
      );
    }
  }
}

// 4. known second implementations (Phase 4.2). 这些是曾出现过的孪生点；
// 新增长在共享实现里，不要复制出第二份。
const twinRules = [
  {
    pattern: /\bfunction\s+parseTypeExpr\s*\(/,
    allow: null,
    msg: "second type parser — use core absTypeForTsTypeText (or the TSType node fold)",
  },
  {
    pattern: /\bfunction\s+collectImportBindings\s*\(/,
    allow: "packages/lsp/src/symbols.ts",
    msg: "second import-specifier scanner — extend collectImportBindings",
  },
  {
    pattern: /\bfunction\s+hasPropertyByOwner\s*\(/,
    allow: "packages/core/src/algebra/denote.ts",
    msg: "second key-presence predicate — use core hasPropertyByOwner / hasPropertyClause",
  },
  {
    pattern: /\bfunction\s+renderDtsType\s*\(/,
    allow: "packages/service/src/emit/dts-type.ts",
    msg: "second dts type renderer — use renderDtsType",
  },
  {
    pattern: /\bfunction\s+sameFileAnnotationEnv\s*\(/,
    allow: "packages/core/src/algebra/contract/ts-type-shape.ts",
    msg: "second same-file annotation env assembly — use core sameFileAnnotationEnv",
  },
  {
    pattern: /\bfunction\s+annotationEnvForFile\s*\(/,
    allow: "packages/service/src/ts-annotation.ts",
    msg: "second file annotation env assembly — use service annotationEnvForFile",
  },
  {
    pattern: /\bfunction\s+importedTypesForSource\s*\(/,
    allow: "packages/core/src/algebra/contract/ts-type-shape.ts",
    msg: "second imported-type table scanner — extend importedTypesForSource",
  },
];
for (const rel of files) {
  const src = readFileSync(join(repoRoot, rel), "utf8");
  for (const rule of twinRules) {
    if (rule.allow === rel) continue;
    const m = rule.pattern.exec(src);
    if (!m) continue;
    const line = src.slice(0, m.index).split("\n").length;
    problems.push(`${rel}:${line} ${rule.msg}`);
  }
}

// 5. Published package inventory. A package that is published but missing from
//    the human indexes or the release generator silently drifts out of docs.
const rootReadme = readFileSync(join(repoRoot, "README.md"), "utf8");
const agentDoc = readFileSync(join(repoRoot, "AGENT.md"), "utf8");
const genReleases = readFileSync(join(repoRoot, "scripts/gen-releases.mjs"), "utf8");
const versioningDoc = readFileSync(join(repoRoot, "docs/versioning.md"), "utf8");
for (const entry of readdirSync(join(repoRoot, "packages"), { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const pkgDir = join(repoRoot, "packages", entry.name);
  const pkgJson = join(pkgDir, "package.json");
  if (!existsSync(pkgJson)) continue;
  const pkg = JSON.parse(readFileSync(pkgJson, "utf8"));
  if (pkg.private === true) continue;
  const rel = `packages/${entry.name}`;
  if (!existsSync(join(pkgDir, "README.md"))) {
    problems.push(`${rel}: published package is missing README.md`);
  }
  if (!existsSync(join(pkgDir, "LICENSE"))) {
    problems.push(`${rel}: published package is missing LICENSE`);
  }
  if (!rootReadme.includes(`(./${rel})`)) {
    problems.push(`${rel}: published package is missing from README.md package table`);
  }
  if (!agentDoc.includes(`\`${rel}\``)) {
    problems.push(`${rel}: published package is missing from AGENT.md package table`);
  }
  if (!genReleases.includes(`dir: "${entry.name}"`)) {
    problems.push(`${rel}: published package is missing from scripts/gen-releases.mjs PKGS`);
  }
  if (!versioningDoc.includes(`\`${pkg.name}\``)) {
    problems.push(`${rel}: published package is missing from docs/versioning.md package policy table`);
  }
}

// 6. Babel traverse sites in packages/lsp are a frozen allowlist.  The LSP
//    method / rename face answers name+binding facts from SemanticIndex; Babel
//    traversals survive only where the index deliberately records no position
//    (cursor hit-testing, edit-range surgery) or for unrelated AST features
//    (extract function, sidecar insert, signature help, …).  A new traversal
//    must either read the index or be added below with a reason.  Keyed by
//    file → enclosing function → call count; any new site / extra call / stale
//    entry fails the gate.
const lspTraverseAllowlist = {
  "packages/lsp/src/extract-function.ts": {
    selectionUsesDynamicReceiver: 1,
    analyzeSelectionBindings: 1,
    usedOutside: 1,
    extractFunction: 1,
  },
  "packages/lsp/src/lsp-surface/position.ts": {
    findIdentNameAtPosition: 1,
    findFunctionNameAtPosition: 1,
    findEnclosingFunction: 1,
  },
  "packages/lsp/src/lsp-surface/replay.ts": {
    absNodeAtPosition: 1,
  },
  "packages/lsp/src/refactor-b2.ts": {
    // `freeVarsStable` walks the initializer of the inlined variable
    // (Bug 738 capture stability) — the inline-variable refactor, not the
    // rename / navigation channel.
    freeVarsStable: 1,
    inlineVariableAt: 1,
    makeParamOptionalAt: 1,
  },
  "packages/lsp/src/server-code-actions.ts": {
    findCallArgObjectInsertPos: 1,
  },
  "packages/lsp/src/server-ide.ts": {
    findEnclosingCall: 1,
    // Signature help: the type annotation of a member callee's receiver binding
    // (`c: Counter`). Param-scope containment is cursor hit-testing, and the
    // annotation nodes exist only on the keepTs tree — the index records no
    // position for them.
    annotatedReceiverType: 1,
  },
  "packages/lsp/src/sidecar-insert.ts": {
    findFnContractInsertPos: 1,
  },
  "packages/lsp/src/symbols.ts": {
    // The rename face keeps four Babel-path consumers; only the two below
    // invoke traverse. `ownerOfMethodKey` (parent-chain walk) and
    // `buildRenameEdits` (loc/shorthand surgery) consume path / loc metadata
    // without a traversal, so they have no site to count — adding one to
    // either function is a new site and fails the gate.
    // Cursor-only positions the index does not record: property keys / labels /
    // import-export sides (rename target) and the identifier under the cursor.
    renameTargetFromAst: 1,
    findIdentifierAtPosition: 1,
  },
};

const traverseNames = new Set(["traverse", "traverseFn", "traverseEsm"]);

/** Root callee name of a Babel traversal: `traverse(…)`, `traverseFn(…)`,
 *  `traverseEsm()(…)`, or `path.traverse(…)`. */
function traverseCalleeRoot(callee) {
  let node = callee;
  while (node && (node.type === "CallExpression" || node.type === "OptionalCallExpression")) {
    node = node.callee;
  }
  if (!node) return null;
  if (node.type === "Identifier") {
    return traverseNames.has(node.name) ? node.name : null;
  }
  if (node.type === "MemberExpression" || node.type === "OptionalMemberExpression") {
    const prop = node.property;
    if (!node.computed && prop?.type === "Identifier" && prop.name === "traverse") {
      return ".traverse";
    }
  }
  return null;
}

function enclosingFunctionName(node, parent) {
  if (node.id?.type === "Identifier") return node.id.name;
  if (node.key) {
    if (node.key.type === "Identifier") return node.key.name;
    if (node.key.type === "StringLiteral") return node.key.value;
    if (node.key.type === "PrivateName" && node.key.id?.type === "Identifier") {
      return `#${node.key.id.name}`;
    }
  }
  if (parent) {
    if (parent.type === "VariableDeclarator" && parent.id?.type === "Identifier") {
      return parent.id.name;
    }
    if (
      (parent.type === "ObjectProperty" || parent.type === "ClassProperty") &&
      parent.key?.type === "Identifier"
    ) {
      return parent.key.name;
    }
    if (parent.type === "AssignmentExpression" && parent.left?.type === "Identifier") {
      return parent.left.name;
    }
  }
  return null;
}

function collectBabelTraverseSites(ast) {
  const sites = [];
  const fnStack = [];
  const skipKeys = new Set([
    "loc", "start", "end", "extra",
    "leadingComments", "innerComments", "trailingComments",
    "tokens", "comments", "errors",
  ]);
  const visit = (node, parent) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) visit(child, parent);
      return;
    }
    if (typeof node.type !== "string") return;
    const isFunction =
      node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression" ||
      node.type === "ObjectMethod" ||
      node.type === "ClassMethod" ||
      node.type === "ClassPrivateMethod";
    if (isFunction) {
      const name =
        enclosingFunctionName(node, parent) ??
        `(anonymous under ${fnStack[fnStack.length - 1] ?? "top"})`;
      fnStack.push(name);
    } else if (node.type === "CallExpression" || node.type === "OptionalCallExpression") {
      const innerOfCallee =
        parent &&
        (parent.type === "CallExpression" || parent.type === "OptionalCallExpression") &&
        parent.callee === node;
      const root = traverseCalleeRoot(node.callee);
      // `traverseEsm()` / `traverseFn()` with no arguments is the interop
      // getter, not a traversal; `traverseFn()(ast, …)` is the outer call.
      const getter =
        node.arguments.length === 0 &&
        node.callee.type === "Identifier" &&
        (node.callee.name === "traverseEsm" || node.callee.name === "traverseFn");
      if (root && !innerOfCallee && !getter) {
        sites.push({ line: node.loc?.start.line ?? 0, fn: fnStack[fnStack.length - 1] ?? "(top)", kind: root });
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (skipKeys.has(key)) continue;
      visit(value, node);
    }
    if (isFunction) fnStack.pop();
  };
  visit(ast, null);
  return sites;
}

const lspSources = files.filter(
  (rel) =>
    rel.startsWith("packages/lsp/src/") &&
    !rel.includes("/__tests__/") &&
    !rel.endsWith(".test.ts") &&
    !rel.endsWith(".spec.ts"),
);
const foundTraverse = new Map(); // `${rel}\u0000${fn}` → { rel, fn, lines }
for (const rel of lspSources) {
  const src = readFileSync(join(repoRoot, rel), "utf8");
  let ast;
  try {
    ast = parse(src, { sourceType: "module", errorRecovery: true, plugins: ["typescript", "jsx"] });
  } catch {
    continue; // non-parseable source is the type-checker's job
  }
  for (const site of collectBabelTraverseSites(ast)) {
    const key = `${rel}\u0000${site.fn}`;
    const entry = foundTraverse.get(key) ?? { rel, fn: site.fn, lines: [] };
    entry.lines.push(site.line);
    foundTraverse.set(key, entry);
  }
}
const expectedTraverse = new Map();
for (const [rel, fns] of Object.entries(lspTraverseAllowlist)) {
  for (const [fn, count] of Object.entries(fns)) {
    expectedTraverse.set(`${rel}\u0000${fn}`, { rel, fn, count });
  }
}
for (const entry of foundTraverse.values()) {
  const expected = expectedTraverse.get(`${entry.rel}\u0000${entry.fn}`);
  if (!expected) {
    for (const line of entry.lines) {
      problems.push(
        `${entry.rel}:${line} new Babel traverse in ${entry.fn}() — new Babel traversals must use the SemanticIndex; if this is genuinely cursor / edit-range surgery, add it to lspTraverseAllowlist in scripts/check-hygiene.mjs with a reason`,
      );
    }
  } else if (entry.lines.length > expected.count) {
    problems.push(
      `${entry.rel} ${entry.fn}(): ${entry.lines.length} Babel traverse sites (allowlist ${expected.count}; lines ${entry.lines.join(", ")}) — a new Babel traversal must use the SemanticIndex; if it is genuinely cursor / edit-range surgery, raise the allowlist count in scripts/check-hygiene.mjs and explain why`,
    );
  }
}
for (const [key, expected] of expectedTraverse) {
  const entry = foundTraverse.get(key);
  if (!entry) {
    problems.push(
      `${expected.rel} ${expected.fn}(): allowlist entry has no Babel traverse site left — remove it from lspTraverseAllowlist in scripts/check-hygiene.mjs`,
    );
  } else if (entry.lines.length < expected.count) {
    problems.push(
      `${expected.rel} ${expected.fn}(): ${entry.lines.length} Babel traverse sites but the allowlist says ${expected.count} — update lspTraverseAllowlist in scripts/check-hygiene.mjs`,
    );
  }
}

if (problems.length > 0) {
  console.error(`Hygiene gate FAILED (${problems.length}):`);
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}

console.log(
  `ok: hygiene clean across ${files.length} tracked .ts files (empty catch / inline harness / console.log / LSP Babel traverse allowlist / published package inventory)`,
);

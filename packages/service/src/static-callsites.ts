/**
 * Package-wide static call-site discovery.
 *
 * Default evidence for `check` / `test` / `contract` / `health` when `--from`
 * is omitted. Unlike `collectCallRecords` (explicit `--from`), this never
 * evaluates usage-site files: it parses their AST, resolves import bindings,
 * evaluates statically known arguments, and evaluates only the target export
 * with those arguments to obtain its result domain.
 */
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import {
  evalExprAbs,
  formatAbs,
  localNamedExports,
  type Abs,
} from "@nudojs/core";
import { defaultExportLocalName } from "@nudojs/core/internal";
import { parse } from "@nudojs/parser";
import { buildAbsImportLocalMap, resolveExportSite } from "./analyzer-abs-eval.ts";
import { collectEnvNames } from "./analyzer-orchestrate-calls.ts";
import { analysisConfig, findProjectConfig } from "./evaluator/config.ts";
import { tryEvalCallFull } from "./eval-run.ts";
import {
  packageRootOf,
  packageUsageSnapshot,
} from "./package-usage-fingerprint.ts";
import { collectNudoFiles } from "./targets.ts";
import type { CallSiteRecord } from "./analyzer-orchestrate-calls.ts";

export { packageRootOf };

type AnyNode = {
  type?: string;
  loc?: { start?: { line?: number; column?: number } };
  [key: string]: unknown;
};

type Scope = {
  values: Map<string, Abs>;
  shadowed: Set<string>;
};

function childScope(parent: Scope): Scope {
  return {
    values: new Map(parent.values),
    shadowed: new Set(parent.shadowed),
  };
}

function normalizePath(p: string): string {
  try {
    return realpathSync(resolve(p));
  } catch {
    return resolve(p);
  }
}

function isKnownStaticAbs(a: Abs | undefined): a is Abs {
  if (!a || typeof a !== "object") return false;
  if (a.shape.k === "any" || a.shape.k === "never") return false;
  if (a.shape.k === "unknown") return a.term?.op === "lit";
  return true;
}

/** Expressions that bind names of their own, perform effects, or read host
 *  context: never statically known regardless of their free names. */
const NON_STATIC_EXPRESSION_TYPES: ReadonlySet<string> = new Set([
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ClassExpression",
  "ObjectMethod",
  "AssignmentExpression",
  "UpdateExpression",
  "AwaitExpression",
  "YieldExpression",
  "TaggedTemplateExpression",
  "ImportExpression",
  "ThisExpression",
  "Super",
  "MetaProperty",
]);

/** Transparent wrappers: only the inner expression carries value reads
 *  (TS type positions never reference a runtime binding). */
const TRANSPARENT_EXPRESSION_TYPES: ReadonlySet<string> = new Set([
  "ParenthesizedExpression",
  "ChainExpression",
  "TSNonNullExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
  "TypeCastExpression",
]);

/** Pure, non-writable host globals; the transpiler folds them to literal Abs. */
const STATIC_GLOBALS: ReadonlySet<string> = new Set(["undefined", "NaN", "Infinity"]);

const NON_CHILD_KEYS: ReadonlySet<string> = new Set([
  "loc",
  "start",
  "end",
  "extra",
  "comments",
  "tokens",
  "typeParameters",
  "typeArguments",
  "typeAnnotation",
  "returnType",
]);

/**
 * Whether `expr` reads nothing but statically known values.
 *
 * `evalExprAbs` compiles the expression into a runtime unit whose formals are
 * the whole engine runtime table (`$gen`, `$copy`, …) followed by the supplied
 * bindings, so a free identifier that is not a binding resolves to a runtime
 * helper or a host global: evaluating it executes scanned code instead of
 * reading a literal (a stray `const g = $gen(…)` left a pending generator shell
 * that the next analysis drained into `hooks.capture is not a function`).
 * Every referenced identifier must therefore be a static binding.
 */
function isStaticExpression(expr: AnyNode, scope: Scope): boolean {
  const stack: unknown[] = [expr];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== "object") continue;
    if (Array.isArray(current)) {
      for (const item of current) stack.push(item);
      continue;
    }
    const n = current as AnyNode;
    if (typeof n.type !== "string") continue;
    if (NON_STATIC_EXPRESSION_TYPES.has(n.type)) return false;
    if (n.type === "UnaryExpression" && n.operator === "delete") return false;
    if (TRANSPARENT_EXPRESSION_TYPES.has(n.type)) {
      stack.push(n.expression);
      continue;
    }
    if (n.type === "Identifier") {
      const name = String(n.name);
      if (STATIC_GLOBALS.has(name)) continue;
      const value = scope.values.get(name);
      // Mirrors the bindings filter below: a shadowed name is only a binding
      // when its value is already known.
      if (!value || (scope.shadowed.has(name) && value.shape.k === "unknown")) return false;
      continue;
    }
    if (n.type === "MemberExpression" || n.type === "OptionalMemberExpression") {
      stack.push(n.object);
      if (n.computed === true) stack.push(n.property);
      continue;
    }
    if (n.type === "ObjectProperty") {
      if (n.computed === true) stack.push(n.key);
      stack.push(n.value);
      continue;
    }
    for (const key of Object.keys(n)) {
      if (NON_CHILD_KEYS.has(key)) continue;
      const value = n[key];
      if (value && typeof value === "object") stack.push(value);
    }
  }
  return true;
}

function staticEval(
  node: unknown,
  scope: Scope,
): Abs | undefined {
  if (!node || typeof node !== "object") return undefined;
  const n = node as AnyNode;
  if (n.type === "SpreadElement" || n.type === "SpreadProperty") return undefined;
  if (!isStaticExpression(n, scope)) return undefined;
  try {
    const bindings: Record<string, Abs> = {};
    for (const [name, value] of scope.values) {
      if (!scope.shadowed.has(name) || value.shape.k !== "unknown") bindings[name] = value;
    }
    const out = evalExprAbs(n as never, bindings);
    return isKnownStaticAbs(out) ? out : undefined;
  } catch {
    return undefined;
  }
}

function declaredNames(node: unknown, out: string[]): void {
  if (!node || typeof node !== "object") return;
  const n = node as AnyNode;
  if (n.type === "Identifier" && typeof n.name === "string") {
    out.push(n.name);
    return;
  }
  if (n.type === "AssignmentPattern") {
    declaredNames(n.left, out);
    return;
  }
  if (n.type === "RestElement") {
    declaredNames(n.argument, out);
    return;
  }
  if (n.type === "ObjectPattern") {
    for (const prop of (n.properties as AnyNode[] | undefined) ?? []) {
      if (prop.type === "RestElement") declaredNames(prop.argument, out);
      else declaredNames(prop.value, out);
    }
    return;
  }
  if (n.type === "ArrayPattern") {
    for (const el of (n.elements as Array<AnyNode | null> | undefined) ?? []) {
      declaredNames(el, out);
    }
  }
}

function memberName(node: AnyNode): string | undefined {
  if (node.computed === true) {
    const prop = node.property as AnyNode | undefined;
    if (prop?.type === "StringLiteral" && typeof prop.value === "string") return prop.value;
    if (prop?.type === "NumericLiteral" && typeof prop.value === "number") return String(prop.value);
    return undefined;
  }
  const prop = node.property as AnyNode | undefined;
  if (prop?.type === "Identifier" && typeof prop.name === "string") return prop.name;
  return undefined;
}

type ResolvedCallee = {
  fnName: string;
  targetModule: string;
  targetExport: string;
};

function resolveCallee(
  callee: AnyNode,
  filePath: string,
  imports: Map<string, { modulePath: string; exportName: string; directExportName?: string }>,
  localExports: Set<string>,
  scope: Scope,
): ResolvedCallee | undefined {
  const localTarget = (name: string): ResolvedCallee | undefined => {
    if (!localExports.has(name)) return undefined;
    return { fnName: name, targetModule: filePath, targetExport: name };
  };
  const importedTarget = (
    modulePath: string,
    exportName: string,
    fnName: string,
  ): ResolvedCallee | undefined => {
    const site = resolveExportSite(modulePath, exportName);
    return {
      fnName,
      targetModule: site?.modulePath ?? modulePath,
      targetExport: site?.exportName ?? exportName,
    };
  };

  if (callee.type === "Identifier" && typeof callee.name === "string") {
    const name = callee.name;
    if (scope.shadowed.has(name)) return localTarget(name);
    const imp = imports.get(name);
    if (imp) {
      return importedTarget(imp.modulePath, imp.directExportName ?? imp.exportName, name);
    }
    return localTarget(name);
  }

  if (
    callee.type === "MemberExpression" ||
    callee.type === "OptionalMemberExpression"
  ) {
    const obj = callee.object as AnyNode | undefined;
    if (!obj || obj.type !== "Identifier" || typeof obj.name !== "string") return undefined;
    const baseName = obj.name;
    if (scope.shadowed.has(baseName)) return undefined;
    const member = memberName(callee);
    if (!member) return undefined;
    const base = imports.get(baseName);
    if (!base) return undefined;
    if (base.exportName === "*") {
      return importedTarget(base.modulePath, member, `${baseName}.${member}`);
    }
    // `import { Class } ...; Class.method(...)` is not a static function route
    // without a matching exported member; keep the old conservative behavior.
    return undefined;
  }

  return undefined;
}

/**
 * Collect static call-site records from the package containing each target.
 *
 * - Only calls that resolve to one of `targetPaths` are returned.
 * - Usage-site files are parsed, never evaluated.
 * - Arguments must be statically known (literals, literals composites, const
 *   initializers); dynamic calls are left out instead of inventing `unknown`.
 */
export type PackageStaticCallState = {
  records: CallSiteRecord[];
  /** Fingerprint of package usage-site files; safe to include in cache keys. */
  fingerprint: string;
};

export function collectPackageStaticCallState(
  targetPaths: readonly string[],
): PackageStaticCallState {
  const targets = [...new Set(targetPaths.map(normalizePath))];
  const snapshot = packageUsageSnapshot(targets, {
    extraFiles: targets,
    configForRoot: (root) => {
      const cfg = analysisConfig(findProjectConfig(root)?.config);
      return { include: cfg.include, exclude: cfg.exclude };
    },
  });
  if (targets.length === 0) {
    return { records: [], fingerprint: snapshot.fingerprint };
  }
  const targetSet = new Set(targets);

  const packageRoots = [...new Set(
    targets
      .map((p) => packageRootOf(p))
      .filter((p): p is string => p !== undefined),
  )].sort();
  if (packageRoots.length === 0) {
    return { records: [], fingerprint: snapshot.fingerprint };
  }

  // Read cache: one read per file; target AST/source reused for evaluation.
  // Snapshot already read package source files while computing the fingerprint.
  const sources = snapshot.sources;
  const readSource = (p: string): string | undefined => {
    const cached = sources.get(p);
    if (cached !== undefined) return cached;
    try {
      const text = readFileSync(p, "utf-8");
      sources.set(p, text);
      return text;
    } catch {
      return undefined;
    }
  };

  const targetEvalMeta = new Map<string, { source: string; envNames: string[]; defaultName?: string }>();
  const evalMetaOf = (p: string) => {
    let meta = targetEvalMeta.get(p);
    if (meta) return meta;
    const source = readSource(p);
    if (source === undefined) return undefined;
    meta = {
      source,
      envNames: collectEnvNames(p, source, true),
      defaultName: defaultExportLocalName(source),
    };
    targetEvalMeta.set(p, meta);
    return meta;
  };

  const resultCache = new Map<string, ReturnType<typeof tryEvalCallFull> | null>();
  const evalTarget = (
    filePath: string,
    exportName: string,
    args: Abs[],
  ): ReturnType<typeof tryEvalCallFull> | undefined => {
    const meta = evalMetaOf(filePath);
    if (!meta) return undefined;
    const evalName = exportName === "default" ? (meta.defaultName ?? "default") : exportName;
    const key = `${filePath}\0${evalName}\0${args.map((a) => formatAbs(a)).join("\u0001")}`;
    if (resultCache.has(key)) return resultCache.get(key) ?? undefined;
    let result: ReturnType<typeof tryEvalCallFull> | undefined;
    try {
      result = tryEvalCallFull(meta.source, filePath, evalName, args, {
        envNames: meta.envNames,
      });
    } catch {
      result = undefined;
    }
    resultCache.set(key, result ?? null);
    return result;
  };

  const records: CallSiteRecord[] = [];
  const siteFiles = new Set<string>();
  for (const root of packageRoots) {
    let files: string[] = [];
    try {
      files = collectNudoFiles(root, { scope: "package" });
    } catch {
      files = [];
    }
    for (const f of files) siteFiles.add(f);
  }

  for (const filePath of [...siteFiles].sort()) {
    const source = readSource(filePath);
    if (source === undefined) continue;
    let file;
    try {
      file = parse(source, { filename: filePath });
    } catch {
      continue;
    }
    const imports = buildAbsImportLocalMap(source, filePath);
    const localExports = localNamedExports(source, filePath);
    const moduleScope: Scope = { values: new Map(), shadowed: new Set() };
    const rootNode = file as unknown as AnyNode;
    const program = rootNode.program as AnyNode | undefined;

    const recordCall = (node: AnyNode, scope: Scope): void => {
      const callee = node.callee as AnyNode | undefined;
      if (!callee) return;
      const resolved = resolveCallee(callee, filePath, imports, localExports, scope);
      if (!resolved) return;
      if (!targetSet.has(normalizePath(resolved.targetModule))) return;
      // Calls inside the target module itself are already collected by the
      // local analyzer. Re-injecting them as "external" records would duplicate
      // diagnostics and mislabel local evidence as external.
      if (normalizePath(filePath) === normalizePath(resolved.targetModule)) return;
      const argsRaw = (node.arguments as unknown[] | undefined) ?? [];
      const argAbs: Abs[] = [];
      for (const arg of argsRaw) {
        const abs = staticEval(arg, scope);
        if (!abs) return; // dynamic args: leave them out instead of fabricating unknown
        argAbs.push(abs);
      }
      const full = evalTarget(resolved.targetModule, resolved.targetExport, argAbs);
      if (!full) return;
      if (full.result.shape.k === "never" && full.throws.shape.k === "never") return;
      const start = node.loc?.start;
      const callLoc =
        typeof start?.line === "number" && typeof start.column === "number"
          ? { line: start.line, column: start.column }
          : undefined;
      records.push({
        fnName: resolved.fnName,
        argAbs,
        resultAbs: full.result,
        throwsAbs: full.throws,
        ...(callLoc ? { callLoc } : {}),
        targetModule: resolved.targetModule,
        targetExport: resolved.targetExport,
        callSiteFile: filePath,
      });
    };

    const visit = (node: unknown, scope: Scope, isModuleScope = false): void => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const item of node) visit(item, scope, isModuleScope);
        return;
      }
      const n = node as AnyNode;
      if (typeof n.type !== "string") return;
      if (n.type === "ImportDeclaration") return;

      if (n.type === "VariableDeclaration") {
        const declarations = (n.declarations as AnyNode[] | undefined) ?? [];
        for (const d of declarations) {
          const id = d.id as AnyNode | undefined;
          const init = d.init as AnyNode | undefined;
          if (init) visit(init, scope, isModuleScope);
          const names: string[] = [];
          declaredNames(id, names);
          for (const name of names) {
            if (isModuleScope && imports.has(name)) continue;
            if (!isModuleScope || !imports.has(name)) scope.shadowed.add(name);
            let known: Abs | undefined;
            if (n.kind === "const" && init && id?.type === "Identifier") {
              known = staticEval(init, scope);
            }
            if (known) scope.values.set(name, known);
            else scope.values.delete(name);
          }
        }
        return;
      }

      if (
        n.type === "FunctionDeclaration" ||
        n.type === "FunctionExpression" ||
        n.type === "ArrowFunctionExpression" ||
        n.type === "ObjectMethod" ||
        n.type === "ClassMethod" ||
        n.type === "ClassPrivateMethod"
      ) {
        const child = childScope(scope);
        const params = (n.params as AnyNode[] | undefined) ?? [];
        for (const p of params) {
          const names: string[] = [];
          declaredNames(p, names);
          for (const name of names) {
            child.shadowed.add(name);
            child.values.delete(name);
          }
        }
        visit(n.body, child, false);
        return;
      }

      if (n.type === "BlockStatement") {
        const child = childScope(scope);
        const body = (n.body as AnyNode[] | undefined) ?? [];
        for (const stmt of body) visit(stmt, child, false);
        return;
      }

      if (
        n.type === "CallExpression" ||
        n.type === "OptionalCallExpression" ||
        n.type === "NewExpression"
      ) {
        recordCall(n, scope);
        visit(n.callee, scope, isModuleScope);
        visit(n.arguments, scope, isModuleScope);
        return;
      }

      for (const key of Object.keys(n)) {
        if (
          key === "loc" ||
          key === "start" ||
          key === "end" ||
          key === "extra" ||
          key === "comments" ||
          key === "tokens"
        ) {
          continue;
        }
        const value = n[key];
        if (value && typeof value === "object") visit(value, scope, isModuleScope);
      }
    };

    if (program) visit(program, moduleScope, true);
  }

  return { records, fingerprint: snapshot.fingerprint };
}

export function collectPackageStaticCallRecords(
  targetPaths: readonly string[],
): CallSiteRecord[] {
  return collectPackageStaticCallState(targetPaths).records;
}

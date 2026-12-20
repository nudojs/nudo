import { readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parse } from "@nudojs/parser";
import { MIGRATE_DIAG, type MigrateDiagnostic, type MigrateReexportOutcome } from "./types.ts";
import {
  errorDiagnostic,
  isRelativeSpecifier,
  lineColOf,
  warningDiagnostic,
} from "./util.ts";

export type ExportClassification = "value" | "type-only" | "unknown";

type ExportEntry =
  | { kind: "value" }
  | { kind: "type-only" }
  | { kind: "reexport"; source: string; imported: string }
  | { kind: "local"; local: string }
  | { kind: "unknown" };

type ImportBinding = {
  source: string;
  imported: string;
  namespace: boolean;
};

export type ExportTable = {
  fileAbs: string;
  exported: Map<string, ExportEntry>;
  stars: string[];
  localValue: Set<string>;
  localTypeOnly: Set<string>;
  localImports: Map<string, ImportBinding>;
  error?: string;
};

type TableMemo = { table: ExportTable | null; error?: string };

function identifierName(node: unknown): string | undefined {
  if (!node || typeof node !== "object") return undefined;
  const rec = node as { type?: unknown; name?: unknown; value?: unknown };
  if (rec.type === "Identifier" && typeof rec.name === "string") return rec.name;
  if ((rec.type === "StringLiteral" || rec.type === "NumericLiteral") && typeof rec.value === "string") {
    return rec.value;
  }
  if (rec.type === "StringLiteral" && typeof rec.value === "number") return String(rec.value);
  return undefined;
}

function bindingNames(pattern: unknown, out: string[]): void {
  if (!pattern || typeof pattern !== "object") return;
  const rec = pattern as Record<string, unknown>;
  switch (rec.type) {
    case "Identifier":
      if (typeof rec.name === "string") out.push(rec.name);
      return;
    case "ObjectPattern": {
      const props = rec.properties;
      if (Array.isArray(props)) {
        for (const prop of props) {
          const p = prop as Record<string, unknown>;
          if (p.type === "RestElement") bindingNames(p.argument, out);
          else bindingNames(p.value, out);
        }
      }
      return;
    }
    case "ArrayPattern": {
      const els = rec.elements;
      if (Array.isArray(els)) {
        for (const el of els) if (el) bindingNames(el, out);
      }
      return;
    }
    case "AssignmentPattern":
      bindingNames(rec.left, out);
      return;
    case "RestElement":
      bindingNames(rec.argument, out);
      return;
    case "TSParameterProperty":
      bindingNames(rec.parameter, out);
      return;
    default:
      return;
  }
}

function isDeclareLike(node: Record<string, unknown>): boolean {
  return node.declare === true;
}

function isTypeOnlyDeclarationNode(node: Record<string, unknown>): boolean {
  switch (node.type) {
    case "TSInterfaceDeclaration":
    case "TSTypeAliasDeclaration":
    case "TSDeclareFunction":
      return true;
    case "TSEnumDeclaration":
    case "TSModuleDeclaration":
    case "ClassDeclaration":
    case "VariableDeclaration":
    case "FunctionDeclaration":
      return isDeclareLike(node);
    default:
      return false;
  }
}

function addLocalFromDeclaration(node: Record<string, unknown>, table: ExportTable): void {
  const typeOnly = isTypeOnlyDeclarationNode(node);
  const names: string[] = [];
  switch (node.type) {
    case "TSInterfaceDeclaration":
    case "TSTypeAliasDeclaration":
    case "TSDeclareFunction":
    case "FunctionDeclaration":
    case "ClassDeclaration":
    case "TSEnumDeclaration":
    case "TSModuleDeclaration": {
      const name = identifierName(node.id);
      if (name) names.push(name);
      break;
    }
    case "VariableDeclaration": {
      const decls = node.declarations;
      if (Array.isArray(decls)) {
        for (const d of decls) {
          const decl = d as Record<string, unknown>;
          bindingNames(decl.id, names);
        }
      }
      break;
    }
    default:
      break;
  }
  for (const name of names) {
    if (typeOnly) table.localTypeOnly.add(name);
    else table.localValue.add(name);
  }
}

function addExportedFromDeclaration(node: Record<string, unknown>, table: ExportTable): void {
  const typeOnly = isTypeOnlyDeclarationNode(node);
  const names: string[] = [];
  switch (node.type) {
    case "TSInterfaceDeclaration":
    case "TSTypeAliasDeclaration":
    case "TSDeclareFunction":
    case "FunctionDeclaration":
    case "ClassDeclaration":
    case "TSEnumDeclaration":
    case "TSModuleDeclaration": {
      const name = identifierName(node.id);
      if (name) names.push(name);
      break;
    }
    case "VariableDeclaration": {
      const decls = node.declarations;
      if (Array.isArray(decls)) {
        for (const d of decls) {
          const decl = d as Record<string, unknown>;
          bindingNames(decl.id, names);
        }
      }
      break;
    }
    default:
      break;
  }
  for (const name of names) {
    // A value declaration wins over a type-only declaration with the same name
    // (class/function/enum declaration merging).
    if (!typeOnly || !table.exported.has(name)) {
      table.exported.set(name, { kind: typeOnly ? "type-only" : "value" });
    }
    if (!typeOnly) {
      table.localValue.add(name);
      table.exported.set(name, { kind: "value" });
    } else {
      table.localTypeOnly.add(name);
    }
  }
}

function collectModuleImportBindings(node: Record<string, unknown>, table: ExportTable): void {
  const source = identifierName(node.source);
  if (!source) return;
  const importKind = typeof node.importKind === "string" ? node.importKind : "value";
  const specifiers = node.specifiers;
  if (!Array.isArray(specifiers)) return;
  for (const raw of specifiers) {
    const spec = raw as Record<string, unknown>;
    const local = identifierName(spec.local);
    if (!local) continue;
    const specKind = typeof spec.importKind === "string" ? spec.importKind : importKind;
    if (specKind === "type" || specKind === "typeof") {
      table.localTypeOnly.add(local);
      continue;
    }
    if (spec.type === "ImportDefaultSpecifier") {
      table.localImports.set(local, { source, imported: "default", namespace: false });
    } else if (spec.type === "ImportNamespaceSpecifier") {
      table.localImports.set(local, { source, imported: "*", namespace: true });
    } else if (spec.type === "ImportSpecifier") {
      const imported = identifierName(spec.imported) ?? local;
      table.localImports.set(local, { source, imported, namespace: false });
    }
  }
}

function extractTable(ast: Record<string, unknown>, fileAbs: string): ExportTable {
  const table: ExportTable = {
    fileAbs,
    exported: new Map(),
    stars: [],
    localValue: new Set(),
    localTypeOnly: new Set(),
    localImports: new Map(),
  };
  const program = ast.program as Record<string, unknown> | undefined;
  const body = program?.body;
  if (!Array.isArray(body)) return table;

  for (const rawStmt of body) {
    const stmt = rawStmt as Record<string, unknown>;
    switch (stmt.type) {
      case "ImportDeclaration":
        collectModuleImportBindings(stmt, table);
        break;
      case "ExportNamedDeclaration": {
        const exportKind = typeof stmt.exportKind === "string" ? stmt.exportKind : "value";
        const decl = stmt.declaration as Record<string, unknown> | null | undefined;
        const specs = Array.isArray(stmt.specifiers)
          ? (stmt.specifiers as Array<Record<string, unknown>>)
          : [];
        const source = identifierName(stmt.source);
        if (decl) {
          addExportedFromDeclaration(decl, table);
          addLocalFromDeclaration(decl, table);
        }
        for (const spec of specs) {
          const local = identifierName(spec.local);
          const exported = identifierName(spec.exported) ?? local;
          if (!local || !exported) continue;
          const specKind = typeof spec.exportKind === "string" ? spec.exportKind : exportKind;
          if (specKind === "type" || specKind === "typeof") {
            table.exported.set(exported, { kind: "type-only" });
            continue;
          }
          if (source) {
            table.exported.set(exported, { kind: "reexport", source, imported: local });
          } else {
            // Local export; resolution against local declarations happens lazily.
            table.exported.set(exported, { kind: "local", local });
          }
        }
        if (exportKind === "type" && specs.length === 0 && !decl) {
          // `export type {}` no names
        }
        break;
      }
      case "ExportAllDeclaration": {
        const source = identifierName(stmt.source);
        const exportKind = typeof stmt.exportKind === "string" ? stmt.exportKind : "value";
        if (exportKind === "type") break;
        const exported = identifierName(stmt.exported);
        if (exported) {
          table.exported.set(exported, { kind: "value" });
        } else if (source) {
          table.stars.push(source);
        }
        break;
      }
      case "ExportDefaultDeclaration": {
        const decl = stmt.declaration as Record<string, unknown> | undefined;
        const kind =
          decl && isTypeOnlyDeclarationNode(decl) ? "type-only" : "value";
        table.exported.set("default", { kind });
        if (decl) addLocalFromDeclaration(decl, table);
        break;
      }
      case "TSInterfaceDeclaration":
      case "TSTypeAliasDeclaration":
      case "TSDeclareFunction":
      case "FunctionDeclaration":
      case "ClassDeclaration":
      case "TSEnumDeclaration":
      case "TSModuleDeclaration":
      case "VariableDeclaration":
        addLocalFromDeclaration(stmt, table);
        break;
      default:
        break;
    }
  }
  return table;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function resolveSourceModule(fromFileAbs: string, spec: string): string | null {
  if (!isRelativeSpecifier(spec)) return null;
  const base = resolve(dirname(fromFileAbs), spec);
  const lower = base.toLowerCase();
  const candidates: string[] = [];
  if (lower.endsWith(".js")) {
    const stem = base.slice(0, -3);
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.d.ts`, base);
  } else if (lower.endsWith(".mjs")) {
    const stem = base.slice(0, -4);
    candidates.push(`${stem}.mts`, `${stem}.d.mts`, base);
  } else if (lower.endsWith(".cjs")) {
    const stem = base.slice(0, -4);
    candidates.push(`${stem}.cts`, `${stem}.d.cts`, base);
  } else if (lower.endsWith(".jsx")) {
    const stem = base.slice(0, -4);
    candidates.push(`${stem}.tsx`, `${stem}.ts`, base);
  } else if (lower.endsWith(".ts") || lower.endsWith(".mts") || lower.endsWith(".cts") || lower.endsWith(".tsx")) {
    candidates.push(base);
  } else {
    candidates.push(
      base,
      `${base}.ts`,
      `${base}.mts`,
      `${base}.cts`,
      `${base}.tsx`,
      `${base}.jsx`,
      `${base}.d.ts`,
      `${base}.js`,
      `${base}.mjs`,
      `${base}.cjs`,
    );
  }
  for (const candidate of candidates) {
    if (isFile(candidate)) return candidate;
  }
  return null;
}

/**
 * Module export-table cache used by both the plan proof pass and the rewrite
 * callbacks (`isTypeOnlyReExport`). Keeps parse results per absolute path and
 * handles re-export chains with cycle detection.
 */
export class ModuleExports {
  private readonly memo = new Map<string, TableMemo>();

  clear(): void {
    this.memo.clear();
  }

  getTable(fileAbs: string): ExportTable | null {
    const cached = this.memo.get(fileAbs);
    if (cached !== undefined) return cached.table;
    let source: string;
    try {
      source = readFileSync(fileAbs, "utf8");
    } catch (err) {
      this.memo.set(fileAbs, {
        table: null,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
    try {
      const ast = parse(source, { keepTs: true, filename: fileAbs }) as unknown as Record<string, unknown>;
      const table = extractTable(ast, fileAbs);
      this.memo.set(fileAbs, { table });
      return table;
    } catch (err) {
      const table: ExportTable = {
        fileAbs,
        exported: new Map(),
        stars: [],
        localValue: new Set(),
        localTypeOnly: new Set(),
        localImports: new Map(),
        error: err instanceof Error ? err.message : String(err),
      };
      this.memo.set(fileAbs, { table, error: table.error });
      return table;
    }
  }

  classifyExport(fileAbs: string, name: string, seen: Set<string> = new Set()): ExportClassification {
    const key = `${fileAbs}\0${name}`;
    if (seen.has(key)) return "unknown";
    seen.add(key);
    const table = this.getTable(fileAbs);
    if (!table || table.error) return "unknown";
    const entry = table.exported.get(name);
    if (entry) {
      if (entry.kind === "value") return "value";
      if (entry.kind === "type-only") return "type-only";
      if (entry.kind === "reexport") {
        const resolved = resolveSourceModule(fileAbs, entry.source);
        if (!resolved) return "unknown";
        return this.classifyExport(resolved, entry.imported, seen);
      }
      if (entry.kind === "local") {
        // Local export specifier without declaration (e.g. `export { X }` or
        // `export { X as Y }`): resolve against local declarations/imports.
        const local = this.classifyLocalName(table, entry.local, seen);
        if (local !== "unknown") return local;
      }
    }
    if (table.stars.length > 0 && name !== "default") {
      let sawUnknown = false;
      let sawTypeOnly = false;
      for (const source of table.stars) {
        const resolved = resolveSourceModule(fileAbs, source);
        if (!resolved) {
          sawUnknown = true;
          continue;
        }
        const c = this.classifyExport(resolved, name, seen);
        if (c === "value") return "value";
        if (c === "type-only") sawTypeOnly = true;
        else sawUnknown = true;
      }
      if (sawUnknown) return "unknown";
      if (sawTypeOnly) return "type-only";
    }
    return "unknown";
  }

  classifyLocalName(table: ExportTable, localName: string, seen: Set<string>): ExportClassification {
    if (table.localValue.has(localName)) return "value";
    if (table.localTypeOnly.has(localName)) return "type-only";
    const imp = table.localImports.get(localName);
    if (imp) {
      if (imp.namespace || imp.imported === "default") return "value";
      const resolved = resolveSourceModule(table.fileAbs, imp.source);
      if (!resolved) return "unknown";
      return this.classifyExport(resolved, imp.imported, seen);
    }
    // A local export of an unknown binding (e.g. a global or an imported
    // binding that could not be resolved) must not be elided.
    return "unknown";
  }

  isTypeOnlyReExport(fromFileAbs: string, sourceSpec: string, name: string): boolean {
    if (!isRelativeSpecifier(sourceSpec)) return false;
    const resolved = resolveSourceModule(fromFileAbs, sourceSpec);
    if (!resolved) return false;
    return this.classifyExport(resolved, name) === "type-only";
  }
}

export type ReexportAnalysis = {
  outcomes: MigrateReexportOutcome[];
  diagnostics: MigrateDiagnostic[];
  blocked: boolean;
};

/**
 * Prove every non-`type` re-export specifier that points at a relative module.
 * Unresolved local proofs block the file (conservative fail-closed), package
 * specifiers are report-only because nudo does not elide package exports.
 */
export function analyzeReexports(
  ast: Record<string, unknown>,
  fileAbs: string,
  fileRel: string,
  cache: ModuleExports,
): ReexportAnalysis {
  const outcomes: MigrateReexportOutcome[] = [];
  const diagnostics: MigrateDiagnostic[] = [];
  let blocked = false;
  const program = ast.program as Record<string, unknown> | undefined;
  const body = program?.body;
  if (!Array.isArray(body)) return { outcomes, diagnostics, blocked };

  for (const rawStmt of body) {
    const stmt = rawStmt as Record<string, unknown>;
    if (stmt.type !== "ExportNamedDeclaration") continue;
    const source = identifierName(stmt.source);
    if (!source) continue;
    const stmtKind = typeof stmt.exportKind === "string" ? stmt.exportKind : "value";
    const specs = Array.isArray(stmt.specifiers)
      ? (stmt.specifiers as Array<Record<string, unknown>>)
      : [];
    if (specs.length === 0) continue;
    for (const spec of specs) {
      const local = identifierName(spec.local);
      const exported = identifierName(spec.exported) ?? local;
      const specKind = typeof spec.exportKind === "string" ? spec.exportKind : stmtKind;
      if (!local || !exported) continue;
      if (specKind === "type" || specKind === "typeof") {
        outcomes.push({ source, name: exported, action: "elided" });
        continue;
      }
      if (!isRelativeSpecifier(source)) {
        outcomes.push({ source, name: exported, action: "kept" });
        diagnostics.push(
          warningDiagnostic(
            MIGRATE_DIAG.packageReexportKept,
            `Package re-export kept without type-only proof: ${exported} from "${source}"`,
            {
              file: fileRel,
              ...lineColOf(spec),
              suggestion: "Review the package's runtime exports; use `export type` when the symbol is type-only.",
            },
          ),
        );
        continue;
      }
      const resolved = resolveSourceModule(fileAbs, source);
      const classification = resolved ? cache.classifyExport(resolved, local) : "unknown";
      if (classification === "type-only") {
        outcomes.push({ source, name: exported, action: "elided" });
      } else if (classification === "value") {
        outcomes.push({ source, name: exported, action: "kept" });
      } else {
        outcomes.push({ source, name: exported, action: "kept" });
        blocked = true;
        diagnostics.push(
          errorDiagnostic(
            MIGRATE_DIAG.typeOnlyReexportUnresolved,
            `Cannot prove whether re-exported symbol "${local}" from "${source}" is type-only or a runtime value`,
            {
              file: fileRel,
              ...lineColOf(spec),
              suggestion: "export the symbol explicitly with `export type` or migrate the source module together with this file.",
            },
          ),
        );
      }
    }
  }
  return { outcomes, diagnostics, blocked };
}

export type LocalExportPreparation = {
  diagnostics: MigrateDiagnostic[];
  elided: number;
};

/**
 * Mark local type-only export specifiers (`export { Shape }` where `Shape` is
 * only an interface/type declaration) as `exportKind: "type"` before calling
 * `stripTypes`, so the public strip pass removes them exactly like explicit
 * `export type` specifiers. Returns any `@nudo:` directive-loss diagnostics.
 */
export function prepareLocalTypeOnlyExports(
  ast: Record<string, unknown>,
  fileAbs: string,
  fileRel: string,
  cache: ModuleExports,
): LocalExportPreparation {
  const diagnostics: MigrateDiagnostic[] = [];
  let elided = 0;
  const table = cache.getTable(fileAbs);
  if (!table || table.error) return { diagnostics, elided };
  const program = ast.program as Record<string, unknown> | undefined;
  const body = program?.body;
  if (!Array.isArray(body)) return { diagnostics, elided };

  for (const rawStmt of body) {
    const stmt = rawStmt as Record<string, unknown>;
    if (stmt.type !== "ExportNamedDeclaration") continue;
    if (stmt.source || stmt.declaration) continue;
    const stmtKind = typeof stmt.exportKind === "string" ? stmt.exportKind : "value";
    if (stmtKind === "type") continue;
    const specs = Array.isArray(stmt.specifiers)
      ? (stmt.specifiers as Array<Record<string, unknown>>)
      : [];
    for (const spec of specs) {
      const specKind = typeof spec.exportKind === "string" ? spec.exportKind : "value";
      if (specKind === "type" || specKind === "typeof") continue;
      const local = identifierName(spec.local);
      if (!local) continue;
      const classification = cache.classifyLocalName(table, local, new Set());
      if (classification !== "type-only") continue;
      // Directive comments attached to a removed specifier would be lost.
      const comments = [
        ...(Array.isArray(spec.leadingComments) ? (spec.leadingComments as Array<{ value?: unknown }>) : []),
        ...(Array.isArray(spec.trailingComments) ? (spec.trailingComments as Array<{ value?: unknown }>) : []),
      ];
      if (comments.some((c) => typeof c.value === "string" && c.value.includes("@nudo:"))) {
        diagnostics.push(
          errorDiagnostic(
            MIGRATE_DIAG.directivesDropped,
            `@nudo: directive is attached to type-only export specifier "${local}" and would be dropped`,
            {
              file: fileRel,
              ...lineColOf(spec),
              suggestion: "move the directive onto a runtime declaration before migrating.",
            },
          ),
        );
      }
      spec.exportKind = "type";
      elided++;
    }
  }
  return { diagnostics, elided };
}


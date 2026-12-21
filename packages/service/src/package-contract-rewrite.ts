/**
 * CommonJS static export helpers for package contracts.
 *
 * Supported forms (top-level only):
 *   exports.foo = <expr>;
 *   module.exports.foo = <expr>;
 *   module.exports = <expr>;            // bound to public `default`
 *   module.exports = { foo: <expr> };   // flattened to public named exports
 *   export { foo as bar } from "./dep.nudo.js"; // rewritten to import + alias export
 *
 * Static assignments are unioned into the public export namespace; duplicate
 * names fail closed. Assignments nested in control flow / functions, compound
 * assignments, dynamic keys and reassigning `exports` are rejected. Trusted JS
 * contracts are rewritten to equivalent ESM exports before the sidecar executor;
 * the restricted interpreter executes the same static target model directly.
 * `export *` / `export * as` are rejected explicitly in the trusted fallback
 * because the sidecar executor only supports statically named exports.
 */
import { parse } from "@nudojs/parser";
import { isJsBindingIdent } from "@nudojs/core/internal";

export type CjsAssignmentTarget =
  | { kind: "whole" }
  | { kind: "named"; name: string }
  | { kind: "unsupported"; detail: string };

type AstRecord = Record<string, unknown>;

function isRecord(v: unknown): v is AstRecord {
  return typeof v === "object" && v !== null;
}

/** Static property name of a MemberExpression; undefined for dynamic keys. */
export function cjsStaticMemberProp(node: AstRecord): string | undefined {
  if (node.computed === true) {
    const p = node.property as { type?: unknown; value?: unknown } | undefined;
    if (p?.type === "StringLiteral" || p?.type === "NumericLiteral") {
      if (typeof p.value === "string" || typeof p.value === "number") return String(p.value);
    }
    return undefined;
  }
  const p = node.property as { type?: unknown; name?: unknown } | undefined;
  return p?.type === "Identifier" && typeof p.name === "string" ? p.name : undefined;
}

function isModuleIdentifier(node: unknown): boolean {
  return isRecord(node) && node.type === "Identifier" && node.name === "module";
}

function isExportsIdentifier(node: unknown): boolean {
  return isRecord(node) && node.type === "Identifier" && node.name === "exports";
}

function isModuleExportsMember(node: unknown): boolean {
  if (!isRecord(node) || node.type !== "MemberExpression") return false;
  return isModuleIdentifier(node.object) && cjsStaticMemberProp(node) === "exports";
}

function isCjsRootMember(node: unknown): boolean {
  if (!isRecord(node) || node.type !== "MemberExpression") return false;
  if (isExportsIdentifier(node.object) || isModuleIdentifier(node.object)) return true;
  return isCjsRootMember(node.object);
}

/**
 * Classify the left-hand side of an assignment. Returns undefined when the
 * target is not CommonJS-export shaped (e.g. `obj.value = 1`).
 */
export function parseCjsAssignmentTarget(left: unknown): CjsAssignmentTarget | undefined {
  if (!isRecord(left)) return undefined;
  if (left.type !== "MemberExpression") {
    if (isExportsIdentifier(left)) {
      return { kind: "unsupported", detail: "reassigning 'exports' is not supported" };
    }
    if (isModuleIdentifier(left)) {
      return { kind: "unsupported", detail: "assigning to 'module' is not supported" };
    }
    return undefined;
  }
  if (!isCjsRootMember(left)) return undefined;
  const prop = cjsStaticMemberProp(left);
  const obj = left.object;
  if (isExportsIdentifier(obj)) {
    return prop !== undefined
      ? { kind: "named", name: prop }
      : { kind: "unsupported", detail: "exports[...] requires a static string/number key" };
  }
  if (isModuleIdentifier(obj)) {
    return prop === "exports"
      ? { kind: "whole" }
      : { kind: "unsupported", detail: "only module.exports assignments are supported" };
  }
  if (isModuleExportsMember(obj)) {
    return prop !== undefined
      ? { kind: "named", name: prop }
      : { kind: "unsupported", detail: "module.exports[...] requires a static string/number key" };
  }
  return { kind: "unsupported", detail: "nested CommonJS export assignments are not supported" };
}

function exportedName(node: unknown): string | undefined {
  if (!isRecord(node)) return undefined;
  if (node.type === "Identifier" && typeof node.name === "string") return node.name;
  if (
    (node.type === "StringLiteral" || node.type === "NumericLiteral") &&
    (typeof node.value === "string" || typeof node.value === "number")
  ) {
    return String(node.value);
  }
  return undefined;
}

function collectEsmExportNames(body: unknown[]): Set<string> {
  const names = new Set<string>();
  for (const raw of body) {
    if (!isRecord(raw)) continue;
    if (raw.type === "ExportDefaultDeclaration") {
      names.add("default");
      continue;
    }
    if (raw.type !== "ExportNamedDeclaration") continue;
    // Direct re-exports are rewritten and registered separately.
    if (raw.source !== undefined && raw.source !== null) continue;
    const decl = raw.declaration;
    if (isRecord(decl)) {
      if (decl.type === "VariableDeclaration") {
        for (const d of (decl.declarations as unknown[] | undefined) ?? []) {
          if (isRecord(d) && isRecord(d.id) && d.id.type === "Identifier") {
            if (typeof d.id.name === "string") names.add(d.id.name);
          }
        }
      } else if (decl.type === "FunctionDeclaration" || decl.type === "ClassDeclaration") {
        if (isRecord(decl.id) && typeof decl.id.name === "string") names.add(decl.id.name);
      }
    }
    for (const sp of (raw.specifiers as unknown[] | undefined) ?? []) {
      if (!isRecord(sp)) continue;
      const name = exportedName(sp.exported);
      if (name !== undefined) names.add(name);
    }
  }
  return names;
}

function findNestedCjsAssignment(node: unknown): string | undefined {
  if (!isRecord(node)) return undefined;
  if (node.type === "AssignmentExpression") {
    const target = parseCjsAssignmentTarget(node.left);
    if (target) {
      return target.kind === "unsupported"
        ? target.detail
        : "CommonJS export assignments are only supported as direct top-level statements";
    }
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === "loc" || key === "start" || key === "end" || key === "extra") continue;
    if (Array.isArray(value)) {
      for (const child of value) {
        const found = findNestedCjsAssignment(child);
        if (found) return found;
      }
    } else if (isRecord(value) && typeof value.type === "string") {
      const found = findNestedCjsAssignment(value);
      if (found) return found;
    }
  }
  return undefined;
}

function aliasClause(local: string, name: string): string {
  const alias = name === "default" || isJsBindingIdent(name) ? name : JSON.stringify(name);
  return `export { ${local} as ${alias} };`;
}

export function rewriteTrustedPackageContractSource(source: string, filePath: string): string {
  if (!/\b(?:module|exports|export)\b/.test(source)) return source;
  let ast: ReturnType<typeof parse>;
  try {
    ast = parse(source, { filename: filePath });
  } catch {
    // Syntax errors are surfaced by the sidecar executor with its own message.
    return source;
  }
  const body = ((ast as unknown as { program?: { body?: unknown[] } }).program?.body ?? []);
  const replacements: Array<{ start: number; end: number; text: string }> = [];
  const seen = collectEsmExportNames(body);
  let counter = 0;
  const addName = (name: string, where: string): void => {
    if (name === "__proto__" || name === "constructor" || name === "prototype") {
      throw new Error(`package contract export name '${name}' is not allowed (${filePath}${where})`);
    }
    if (seen.has(name)) {
      throw new Error(`package contract has duplicate export '${name}' (${filePath}${where})`);
    }
    seen.add(name);
  };
  const range = (node: unknown, what: string): { start: number; end: number } => {
    if (!isRecord(node) || typeof node.start !== "number" || typeof node.end !== "number") {
      throw new Error(`package contract CommonJS ${what} has no source range (${filePath})`);
    }
    return { start: node.start, end: node.end };
  };

  for (const rawStmt of body) {
    if (!isRecord(rawStmt)) continue;
    let handled = false;
    if (rawStmt.type === "ExportNamedDeclaration" && rawStmt.source !== undefined && rawStmt.source !== null) {
      handled = true;
      const sourceNode = rawStmt.source as { value?: unknown };
      if (typeof sourceNode.value !== "string") {
        throw new Error(`package contract re-export source must be a string (${filePath})`);
      }
      const stmtRange = range(rawStmt, "re-export statement");
      const parts: string[] = [];
      for (const rawSp of (rawStmt.specifiers as unknown[] | undefined) ?? []) {
        if (!isRecord(rawSp) || rawSp.type !== "ExportSpecifier") {
          throw new Error(
            `package contract re-export namespace/star specifiers are not supported by the trusted JS fallback (${filePath})`,
          );
        }
        const localName = exportedName(rawSp.local);
        const exported = exportedName(rawSp.exported) ?? localName;
        if (localName === undefined || exported === undefined) {
          throw new Error(`package contract re-export requires static names (${filePath})`);
        }
        if (localName !== "default" && !isJsBindingIdent(localName)) {
          throw new Error(
            `package contract re-export source name '${localName}' must be a binding identifier or default (${filePath})`,
          );
        }
        addName(exported, "");
        const temp = `__nudoReexport${counter++}`;
        parts.push(
          `import { ${localName} as ${temp} } from ${JSON.stringify(sourceNode.value)};`,
        );
        parts.push(aliasClause(temp, exported));
      }
      replacements.push({
        start: stmtRange.start,
        end: stmtRange.end,
        text: parts.length > 0 ? parts.join(" ") : ";",
      });
      continue;
    }
    if (rawStmt.type === "ExportAllDeclaration") {
      throw new Error(
        `package contract 'export * from' is not supported by the trusted JS fallback; use named re-exports or explicit imports (${filePath})`,
      );
    }
    if (rawStmt.type === "ExpressionStatement" && isRecord(rawStmt.expression)) {
      const expr = rawStmt.expression;
      if (expr.type === "AssignmentExpression") {
        const target = parseCjsAssignmentTarget(expr.left);
        if (target) {
          handled = true;
          const where = typeof rawStmt.start === "number" ? ` at offset ${rawStmt.start}` : "";
          if (target.kind === "unsupported") {
            throw new Error(`package contract CommonJS export form is not supported: ${target.detail} (${filePath}${where})`);
          }
          if (expr.operator !== "=") {
            throw new Error(`package contract CommonJS export assignment must use '=' (${filePath}${where})`);
          }
          const stmtRange = range(rawStmt, "export statement");
          const parts: string[] = [];
          if (target.kind === "named") {
            addName(target.name, where);
            const rhs = range(expr.right, "export expression");
            const local = `__nudoCjsExport${counter++}`;
            parts.push(`const ${local} = (${source.slice(rhs.start, rhs.end)});`);
            parts.push(aliasClause(local, target.name));
          } else if (isRecord(expr.right) && expr.right.type === "ObjectExpression") {
            const props = (expr.right.properties as unknown[] | undefined) ?? [];
            for (const rawProp of props) {
              if (!isRecord(rawProp) || rawProp.type !== "ObjectProperty") {
                throw new Error(
                  `package contract CommonJS module.exports object only supports plain static properties (${filePath}${where})`,
                );
              }
              if (rawProp.computed === true || rawProp.method === true) {
                throw new Error(
                  `package contract CommonJS module.exports object does not support computed/method properties (${filePath}${where})`,
                );
              }
              if (rawProp.kind !== undefined && rawProp.kind !== "init") {
                throw new Error(
                  `package contract CommonJS module.exports object does not support ${String(rawProp.kind)} properties (${filePath}${where})`,
                );
              }
              const key = exportedName(rawProp.key);
              if (key === undefined) {
                throw new Error(
                  `package contract CommonJS module.exports property requires a static key (${filePath}${where})`,
                );
              }
              addName(key, where);
              const rhs = range(rawProp.value, "export property value");
              const local = `__nudoCjsExport${counter++}`;
              parts.push(`const ${local} = (${source.slice(rhs.start, rhs.end)});`);
              parts.push(aliasClause(local, key));
            }
          } else {
            addName("default", where);
            const rhs = range(expr.right, "export expression");
            const local = `__nudoCjsExport${counter++}`;
            parts.push(`const ${local} = (${source.slice(rhs.start, rhs.end)});`);
            parts.push(aliasClause(local, "default"));
          }
          replacements.push({
            start: stmtRange.start,
            end: stmtRange.end,
            text: parts.length > 0 ? parts.join(" ") : ";",
          });
        }
      }
    }
    if (!handled) {
      const nested = findNestedCjsAssignment(rawStmt);
      if (nested) {
        throw new Error(`package contract CommonJS export form is not supported: ${nested} (${filePath})`);
      }
    }
  }
  if (replacements.length === 0) return source;
  replacements.sort((a, b) => a.start - b.start);
  let out = "";
  let pos = 0;
  for (const r of replacements) {
    if (r.start < pos) continue;
    out += source.slice(pos, r.start) + r.text;
    pos = r.end;
  }
  return out + source.slice(pos);
}

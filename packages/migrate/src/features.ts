import {
  MIGRATE_DIAG,
  type MigrateDiagnostic,
} from "./types.ts";
import {
  COMMENT_KEYS,
  collectComments,
  errorDiagnostic,
  lineColOf,
  warningDiagnostic,
} from "./util.ts";

export type FeatureOptions = {
  allowConstEnum?: boolean;
  /** Preserve JSX for `.jsx` output targets; reject JSX in `.js` targets. */
  allowJsx?: boolean;
};

export type FeatureReport = {
  diagnostics: MigrateDiagnostic[];
  blocking: boolean;
  hasJsx: boolean;
  hasDecorator: boolean;
  hasAccessor: boolean;
  hasRuntimeNamespace: boolean;
  hasImportEquals: boolean;
  hasExportEquals: boolean;
  hasConstEnum: boolean;
};

function isTypeOnlyDecl(node: Record<string, unknown>): boolean {
  switch (node.type) {
    case "TSInterfaceDeclaration":
    case "TSTypeAliasDeclaration":
    case "TSDeclareFunction":
      return true;
    case "TSEnumDeclaration":
    case "TSModuleDeclaration":
    case "VariableDeclaration":
    case "ClassDeclaration":
    case "FunctionDeclaration":
      return node.declare === true;
    default:
      return false;
  }
}

function isStatementRemovedByStrip(node: Record<string, unknown>): boolean {
  switch (node.type) {
    case "TSInterfaceDeclaration":
    case "TSTypeAliasDeclaration":
    case "TSDeclareFunction":
      return true;
    case "TSEnumDeclaration":
    case "TSModuleDeclaration":
    case "VariableDeclaration":
    case "ClassDeclaration":
    case "FunctionDeclaration":
      return node.declare === true;
    case "TSIndexSignature":
    case "TSDeclareMethod":
      return true;
    case "ClassProperty":
    case "ClassPrivateProperty":
      return node.declare === true || node.abstract === true;
    case "ImportDeclaration": {
      if (node.importKind === "type" || node.importKind === "typeof") return true;
      const specs = node.specifiers;
      return (
        Array.isArray(specs) &&
        specs.length > 0 &&
        specs.every((s) => {
          const rec = s as Record<string, unknown>;
          return rec.importKind === "type" || rec.importKind === "typeof";
        })
      );
    }
    case "ExportNamedDeclaration": {
      if (node.exportKind === "type" || node.exportKind === "typeof") return true;
      const decl = node.declaration as Record<string, unknown> | null | undefined;
      if (decl && isTypeOnlyDecl(decl)) return true;
      const specs = node.specifiers;
      return (
        !decl &&
        Array.isArray(specs) &&
        specs.length > 0 &&
        specs.every((s) => {
          const rec = s as Record<string, unknown>;
          return rec.exportKind === "type" || rec.exportKind === "typeof";
        })
      );
    }
    case "ExportAllDeclaration":
      return node.exportKind === "type" || node.exportKind === "typeof";
    case "ExportDefaultDeclaration": {
      const decl = node.declaration as Record<string, unknown> | undefined;
      return decl ? isTypeOnlyDecl(decl) : false;
    }
    default:
      return false;
  }
}

function hasNudoDirectiveComment(node: Record<string, unknown>): boolean {
  for (const key of COMMENT_KEYS) {
    const comments = node[key];
    if (!Array.isArray(comments)) continue;
    for (const c of comments) {
      if (c && typeof c === "object" && typeof (c as { value?: unknown }).value === "string") {
        if ((c as { value: string }).value.includes("@nudo:")) return true;
      }
    }
  }
  return false;
}

/**
 * Classify a keepTs AST before rewriting. Blocking constructs are rejected
 * conservatively (no translation, no silent loss); report-only observations
 * become warnings. This is pure (no mutation, no disk access).
 */
export function classifyFeatures(
  ast: Record<string, unknown>,
  source: string,
  fileRel: string,
  opts: FeatureOptions = {},
): FeatureReport {
  const diagnostics: MigrateDiagnostic[] = [];
  const seenCodes = new Set<string>();
  const reportFlags = {
    hasJsx: false,
    hasDecorator: false,
    hasAccessor: false,
    hasRuntimeNamespace: false,
    hasImportEquals: false,
    hasExportEquals: false,
    hasConstEnum: false,
  };

  const pushOnce = (
    code: string,
    message: string,
    node: { loc?: unknown } | null,
    suggestion?: string,
  ): void => {
    if (seenCodes.has(code)) return;
    seenCodes.add(code);
    const loc = lineColOf(node);
    diagnostics.push(
      errorDiagnostic(code, message, {
        file: fileRel,
        ...loc,
        ...(suggestion !== undefined ? { suggestion } : {}),
      }),
    );
  };

  const removedDirectiveComments = new Map<
    object,
    { comment: { value?: unknown }; node: Record<string, unknown> }
  >();
  const survivingDirectiveComments = new Set<object>();

  const walk = (value: unknown, insideRemoved: boolean): void => {
    if (value === null || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item, insideRemoved);
      return;
    }
    const node = value as Record<string, unknown>;
    if (typeof node.type !== "string") return;

    // Directives on deleted declarations (including comments inside them).
    const removedSelf = isStatementRemovedByStrip(node);
    const specifierRemoved =
      (node.type === "ImportSpecifier" || node.type === "ExportSpecifier") &&
      (node.importKind === "type" ||
        node.importKind === "typeof" ||
        node.exportKind === "type" ||
        node.exportKind === "typeof");
    const removed = removedSelf || specifierRemoved || insideRemoved;
    if (hasNudoDirectiveComment(node)) {
      for (const key of COMMENT_KEYS) {
        const comments = node[key];
        if (!Array.isArray(comments)) continue;
        for (const raw of comments) {
          if (!raw || typeof raw !== "object") continue;
          const comment = raw as { value?: unknown };
          if (typeof comment.value !== "string" || !comment.value.includes("@nudo:")) continue;
          if (removed) {
            if (!removedDirectiveComments.has(comment)) {
              removedDirectiveComments.set(comment, { comment, node });
            }
          } else {
            survivingDirectiveComments.add(comment);
          }
        }
      }
    }

    switch (node.type) {
      case "Decorator":
        reportFlags.hasDecorator = true;
        pushOnce(
          MIGRATE_DIAG.unsupportedDecorator,
          "Decorators are not translated by migrate",
          node,
          "remove decorators or keep this file on the original build pipeline",
        );
        break;
      case "ClassAccessorProperty":
        reportFlags.hasAccessor = true;
        pushOnce(
          MIGRATE_DIAG.unsupportedAccessor,
          "Class `accessor` auto-accessors are not translated by migrate",
          node,
          "rewrite the field/accessor manually before migrating",
        );
        break;
      case "TSModuleDeclaration":
        if (node.declare !== true) {
          reportFlags.hasRuntimeNamespace = true;
          pushOnce(
            MIGRATE_DIAG.unsupportedNamespace,
            "Runtime `namespace` declarations are not translated by migrate",
            node,
            "use ES modules or a runtime object instead of a TypeScript namespace",
          );
        }
        break;
      case "TSImportEqualsDeclaration":
        reportFlags.hasImportEquals = true;
        pushOnce(
          MIGRATE_DIAG.unsupportedImportEquals,
          "`import x = require(...)` is not translated by migrate",
          node,
          "convert to a standard import/require before migrating",
        );
        break;
      case "TSExportAssignment":
        reportFlags.hasExportEquals = true;
        pushOnce(
          MIGRATE_DIAG.unsupportedExportEquals,
          "`export =` is not translated by migrate",
          node,
          "convert to ES module exports or standard `module.exports` before migrating",
        );
        break;
      case "TSNamespaceExportDeclaration":
        reportFlags.hasExportEquals = true;
        pushOnce(
          MIGRATE_DIAG.unsupportedExportEquals,
          "`export as namespace` is not translated by migrate",
          node,
          "remove the ambient namespace export declaration",
        );
        break;
      case "TSEnumDeclaration":
        if (node.const === true) {
          reportFlags.hasConstEnum = true;
          if (opts.allowConstEnum !== true) {
            pushOnce(
              MIGRATE_DIAG.unsupportedConstEnum,
              "`const enum` is rejected by default (stripping would change tsc's inline semantics)",
              node,
              "use a regular `enum`, or pass --allow-const-enum to emit it as a runtime enum",
            );
          } else {
            diagnostics.push(
              warningDiagnostic(
                MIGRATE_DIAG.constEnumAllowed,
                "`const enum` emitted as a runtime enum because --allow-const-enum was set",
                { file: fileRel, ...lineColOf(node) },
              ),
            );
          }
        }
        break;
      default:
        if (typeof node.type === "string" && node.type.startsWith("JSX")) {
          reportFlags.hasJsx = true;
          if (opts.allowJsx !== true) {
            pushOnce(
              MIGRATE_DIAG.unsupportedJsx,
              "JSX is not supported by the migration target",
              node,
              "emit JSX only from toolchain-backed .tsx sources to .jsx targets; keep other JSX on the original build pipeline",
            );
          }
        }
        if (typeof node.type === "string" && node.type.startsWith("Class")) {
          if (node.accessor === true) {
            reportFlags.hasAccessor = true;
            pushOnce(
              MIGRATE_DIAG.unsupportedAccessor,
              "Class `accessor` auto-accessors are not translated by migrate",
              node,
            );
          }
        }
        break;
    }

    // `export =` is lowered by parseSource(keepTs) into a marked CJS assignment.
    if (node.nudoCjsExportAssignment === true) {
      reportFlags.hasExportEquals = true;
      pushOnce(
        MIGRATE_DIAG.unsupportedExportEquals,
        "`export =` is not translated by migrate",
        node,
        "convert to ES module exports or standard `module.exports` before migrating",
      );
    }

    for (const [key, child] of Object.entries(node)) {
      if (
        key === "loc" ||
        key === "start" ||
        key === "end" ||
        key === "extra" ||
        key === "errors" ||
        key === "tokens" ||
        key === "comments" ||
        (COMMENT_KEYS as readonly string[]).includes(key) ||
        key === "nudoCjsExportAssignment"
      ) {
        continue;
      }
      walk(child, removed);
    }
  };

  walk(ast, false);

  // A directive comment may be attached both to a deleted declaration and to
  // the next surviving node (Babel reuses the comment object); only flag
  // comments that survive on no node at all.
  for (const [comment, info] of removedDirectiveComments) {
    if (survivingDirectiveComments.has(comment)) continue;
    diagnostics.push(
      errorDiagnostic(
        MIGRATE_DIAG.directivesDropped,
        "A @nudo: directive is attached to a declaration that type stripping would delete",
        {
          file: fileRel,
          ...lineColOf(info.node),
          suggestion:
            "move the @nudo: directive onto a runtime declaration (or a file-level comment separated from the deleted declaration).",
        },
      ),
    );
  }

  // Report-only: @ts-ignore / @ts-expect-error / @ts-nocheck comments.
  let ignoreLine: number | undefined;
  let ignoreColumn: number | undefined;
  for (const comment of collectComments(ast)) {
    if (typeof comment.value !== "string") continue;
    if (
      !comment.value.includes("@ts-ignore") &&
      !comment.value.includes("@ts-expect-error") &&
      !comment.value.includes("@ts-nocheck")
    ) {
      continue;
    }
    if (typeof comment.start === "number") {
      const before = source.slice(0, comment.start);
      ignoreLine = before.split("\n").length;
      ignoreColumn = before.length - before.lastIndexOf("\n");
    }
    break;
  }
  if (ignoreLine !== undefined || ignoreColumn !== undefined) {
    diagnostics.push(
      warningDiagnostic(
        MIGRATE_DIAG.tsIgnoreComment,
        "TypeScript suppression comment (@ts-ignore/@ts-expect-error/@ts-nocheck) left unchanged",
        {
          file: fileRel,
          ...(ignoreLine !== undefined ? { line: ignoreLine } : {}),
          ...(ignoreColumn !== undefined ? { column: ignoreColumn } : {}),
        },
      ),
    );
  }

  return {
    diagnostics,
    blocking: diagnostics.some((d) => d.severity === "error"),
    ...reportFlags,
  };
}

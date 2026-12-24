import { parse as babelParse } from "@babel/parser";
import { targetModuleFormat } from "./scan.ts";
import { MIGRATE_DIAG, type MigrateDiagnostic } from "./types.ts";
import {
  countNudoDirectiveComments,
  errorDiagnostic,
  walkAst,
  warningDiagnostic,
} from "./util.ts";

export type StripReportLike = {
  directivesBefore?: number;
  directivesAfter?: number;
  directivesDropped?: boolean;
  namespaceKept?: boolean;
  importEqualsKept?: boolean;
  exportAssignmentRemoved?: boolean;
  ctorParamPropsSuperMissing?: boolean;
  typeOnlyImportKept?: boolean;
  typeOnlyImportRemoved?: boolean;
  enumSynthesized?: boolean;
  enumRemoved?: boolean;
};

export type ProductGateInput = {
  sourceDirectiveCount: number;
  generatedCode: string;
  targetAbs: string;
  fileRel: string;
  stripReport?: StripReportLike;
};

export type ProductGateResult = {
  ok: boolean;
  diagnostics: MigrateDiagnostic[];
  hasEsmSyntax: boolean;
  hasCjsSyntax: boolean;
  targetFormat: "esm" | "cjs";
};

function isCjsAssignment(node: Record<string, unknown>): boolean {
  if (node.type !== "AssignmentExpression") return false;
  const left = node.left as Record<string, unknown> | undefined;
  if (!left || left.type !== "MemberExpression") return false;
  const obj = left.object as Record<string, unknown> | undefined;
  if (!obj || obj.type !== "Identifier") return false;
  if (obj.name === "module") {
    const prop = left.property as Record<string, unknown> | undefined;
    return (
      prop !== undefined &&
      ((prop.type === "Identifier" && prop.name === "exports") ||
        (prop.type === "StringLiteral" && prop.value === "exports"))
    );
  }
  return obj.name === "exports";
}

function detectModuleSyntax(ast: Record<string, unknown>): { esm: boolean; cjs: boolean } {
  let esm = false;
  let cjs = false;
  walkAst(ast, (node) => {
    switch (node.type) {
      case "ImportDeclaration":
      case "ExportNamedDeclaration":
      case "ExportDefaultDeclaration":
      case "ExportAllDeclaration":
        esm = true;
        break;
      case "MetaProperty": {
        const meta = node.meta as Record<string, unknown> | undefined;
        const prop = node.property as Record<string, unknown> | undefined;
        if (meta?.name === "import" && prop?.name === "meta") esm = true;
        break;
      }
      case "CallExpression": {
        const callee = node.callee as Record<string, unknown> | undefined;
        if (callee?.type === "Identifier" && callee.name === "require") cjs = true;
        break;
      }
      case "AssignmentExpression":
        if (isCjsAssignment(node)) cjs = true;
        break;
      default:
        break;
    }
  });
  return { esm, cjs };
}

/**
 * Strict JavaScript product gate: parses the emitted output with Babel's plain
 * JS parser (adding only the `jsx` plugin for `.jsx` output targets, never
 * TypeScript/decorator/accessor plugins), verifies no residual TS/decorator/
 * accessor (or non-target JSX) nodes, checks @nudo directive counts, and
 * enforces module-format compatibility with the target file's package scope.
 */
export function runProductGate(input: ProductGateInput): ProductGateResult {
  const diagnostics: MigrateDiagnostic[] = [];
  const report = input.stripReport;
  const targetFormat = targetModuleFormat(input.targetAbs);
  const jsxTarget = input.targetAbs.toLowerCase().endsWith(".jsx");

  if (report?.directivesDropped === true) {
    diagnostics.push(
      errorDiagnostic(
        MIGRATE_DIAG.directivesDropped,
        "@nudo: directives were lost while stripping TypeScript syntax",
        { file: input.fileRel, suggestion: "move directives onto runtime declarations before migrating." },
      ),
    );
  }
  if (report?.namespaceKept === true) {
    diagnostics.push(
      errorDiagnostic(
        MIGRATE_DIAG.unsupportedNamespace,
        "Runtime namespace syntax survived type stripping",
        { file: input.fileRel },
      ),
    );
  }
  if (report?.importEqualsKept === true) {
    diagnostics.push(
      errorDiagnostic(
        MIGRATE_DIAG.unsupportedImportEquals,
        "`import x = require(...)` survived type stripping",
        { file: input.fileRel },
      ),
    );
  }
  if (report?.exportAssignmentRemoved === true) {
    diagnostics.push(
      errorDiagnostic(
        MIGRATE_DIAG.unsupportedExportEquals,
        "`export =` / `export as namespace` was removed by type stripping",
        { file: input.fileRel },
      ),
    );
  }
  if (report?.ctorParamPropsSuperMissing === true) {
    diagnostics.push(
      warningDiagnostic(
        MIGRATE_DIAG.ctorParamSuperMissing,
        "Derived-class constructor parameter property has no top-level super() call; assignments were placed at constructor start for manual review",
        { file: input.fileRel },
      ),
    );
  }
  if (report?.typeOnlyImportKept === true) {
    diagnostics.push(
      warningDiagnostic(
        MIGRATE_DIAG.typeOnlyImportKept,
        "A type-only import was kept (package specifier or ambiguous re-export); review runtime exports",
        { file: input.fileRel },
      ),
    );
  }
  if (report?.enumSynthesized === true) {
    diagnostics.push({
      code: MIGRATE_DIAG.enumSynthesized,
      severity: "info",
      message: "TypeScript enum lowered to a runtime IIFE object",
      file: input.fileRel,
    });
  }

  const sourceDirectives = input.sourceDirectiveCount;

  let parsed: Record<string, unknown>;
  try {
    parsed = babelParse(input.generatedCode, {
      sourceType: "unambiguous",
      plugins: jsxTarget ? ["jsx"] : [],
    }) as unknown as Record<string, unknown>;
  } catch (err) {
    const loc = (err as { loc?: { line?: number; column?: number } }).loc;
    diagnostics.push(
      errorDiagnostic(
        MIGRATE_DIAG.productSyntaxError,
        `Generated output is not ${jsxTarget ? "valid JavaScript/JSX" : "strict JavaScript"}: ${err instanceof Error ? err.message : String(err)}`,
        {
          file: input.fileRel,
          ...(loc && typeof loc.line === "number" ? { line: loc.line } : {}),
          ...(loc && typeof loc.column === "number" ? { column: loc.column + 1 } : {}),
          suggestion:
            "report this source shape or migrate it manually; migrate never writes a product that fails strict JS/JSX parsing.",
        },
      ),
    );
    return {
      ok: false,
      diagnostics,
      hasEsmSyntax: false,
      hasCjsSyntax: false,
      targetFormat,
    };
  }

  let residualType: string | null = null;
  walkAst(parsed, (node) => {
    if (residualType) return;
    const type = typeof node.type === "string" ? node.type : "";
    if (
      type.startsWith("TS") ||
      (type.startsWith("JSX") && !jsxTarget) ||
      type === "Decorator" ||
      type === "ClassAccessorProperty"
    ) {
      residualType = type;
    }
  });
  if (residualType) {
    diagnostics.push(
      errorDiagnostic(
        MIGRATE_DIAG.productSyntaxError,
        `Generated output still contains non-JavaScript syntax node ${residualType}`,
        { file: input.fileRel, suggestion: "report this source shape or migrate it manually." },
      ),
    );
  }

  const outputDirectives = countNudoDirectiveComments(parsed);
  if (outputDirectives !== sourceDirectives) {
    diagnostics.push(
      errorDiagnostic(
        MIGRATE_DIAG.directivesDropped,
        `@nudo: directive count changed during migration (source ${sourceDirectives}, output ${outputDirectives})`,
        { file: input.fileRel, suggestion: "move directives onto runtime declarations before migrating." },
      ),
    );
  }

  const { esm, cjs } = detectModuleSyntax(parsed);
  if (esm && cjs) {
    diagnostics.push(
      errorDiagnostic(
        MIGRATE_DIAG.moduleFormatMismatch,
        "Generated output mixes ES module syntax with CommonJS require/module.exports syntax",
        {
          file: input.fileRel,
          suggestion: "migrate this file to one module format manually; migrate does not convert module formats.",
        },
      ),
    );
  } else if (esm && targetFormat !== "esm") {
    diagnostics.push(
      errorDiagnostic(
        MIGRATE_DIAG.moduleFormatMismatch,
        `Output uses ES module syntax but target ${input.targetAbs} resolves as CommonJS`,
        {
          file: input.fileRel,
          suggestion: "set the package to type:module (or use .mts/.mjs); migrate does not transpile ESM to CommonJS.",
        },
      ),
    );
  } else if (cjs && targetFormat !== "cjs") {
    diagnostics.push(
      errorDiagnostic(
        MIGRATE_DIAG.moduleFormatMismatch,
        `Output uses CommonJS syntax but target ${input.targetAbs} resolves as an ES module`,
        {
          file: input.fileRel,
          suggestion: "use .cts/.cjs or a CommonJS package scope; migrate does not transpile CommonJS to ESM.",
        },
      ),
    );
  }

  return {
    ok: diagnostics.every((d) => d.severity !== "error"),
    diagnostics,
    hasEsmSyntax: esm,
    hasCjsSyntax: cjs,
    targetFormat,
  };
}

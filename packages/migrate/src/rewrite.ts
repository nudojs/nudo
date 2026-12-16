import { generate } from "@babel/generator";
import { parseSource, stripTypes } from "@nudojs/core";
import type { File } from "@babel/types";
import { runProductGate, type StripReportLike } from "./product-gate.ts";
import { ModuleExports, prepareLocalTypeOnlyExports } from "./reexports.ts";
import { makeSpecifierResolver, type SpecifierTargetInfo } from "./specifiers.ts";
import { MIGRATE_DIAG, type MigrateDiagnostic, type MigrateReexportOutcome } from "./types.ts";
import {
  countNudoDirectiveComments,
  errorDiagnostic,
  lineColOf,
} from "./util.ts";

type StripOptions = NonNullable<Parameters<typeof stripTypes>[2]>;

export type RewriteInput = {
  source: string;
  sourceAbs: string;
  fileRel: string;
  targetAbs: string;
  targets: ReadonlyMap<string, SpecifierTargetInfo>;
  exportsCache: ModuleExports;
};

export type RewriteResult = {
  ok: boolean;
  /** Generated JS body without the migrate marker line. */
  generatedBody: string;
  diagnostics: MigrateDiagnostic[];
  specifiers: Record<string, string>;
  stripReport: StripReportLike;
  directiveCount: number;
  typeOnlyReExports?: MigrateReexportOutcome[];
};

function parseErrorDiagnostic(sourceAbs: string, fileRel: string, err: unknown): MigrateDiagnostic {
  const loc = (err as { loc?: { line?: number; column?: number } }).loc;
  const locInfo = lineColOf({ loc: loc ? { start: loc } : null });
  return errorDiagnostic(
    MIGRATE_DIAG.parseError,
    `Cannot parse TypeScript source: ${err instanceof Error ? err.message : String(err)}`,
    {
      file: fileRel,
      ...locInfo,
      suggestion: "fix the syntax error (or keep this file on the original TypeScript build).",
    },
  );
}

function normalizeBody(code: string): string {
  if (code.length === 0) return "";
  return code.endsWith("\n") ? code : `${code}\n`;
}

/**
 * Mechanical TS→JS rewrite using the public `parseSource` / `stripTypes` pass
 * and `@babel/generator`. The input AST is parsed fresh (keepTs uncached)
 * because `stripTypes` mutates it in place.
 */
export function rewriteSource(input: RewriteInput): RewriteResult {
  let ast: File;
  try {
    ast = parseSource(input.source, { keepTs: true, filename: input.sourceAbs });
  } catch (err) {
    return {
      ok: false,
      generatedBody: "",
      diagnostics: [parseErrorDiagnostic(input.sourceAbs, input.fileRel, err)],
      specifiers: {},
      stripReport: {},
      directiveCount: 0,
    };
  }
  let directiveCount = 0;
  try {
    directiveCount = countNudoDirectiveComments(ast);
  } catch {
    // Counting should not fail on a parsed AST; default to 0 for diagnostics.
    directiveCount = 0;
  }

  const astRecord = ast as unknown as Record<string, unknown>;
  const prep = prepareLocalTypeOnlyExports(
    astRecord,
    input.sourceAbs,
    input.fileRel,
    input.exportsCache,
  );
  const diagnostics: MigrateDiagnostic[] = [...prep.diagnostics];

  const specCtx = {
    fromFileAbs: input.sourceAbs,
    fileRel: input.fileRel,
    targets: input.targets,
    diagnostics,
  };
  const specResolver = makeSpecifierResolver(specCtx);

  const report: NonNullable<StripOptions["report"]> = {};
  try {
    stripTypes(ast, undefined, {
      report,
      resolveSpecifier: specResolver.resolve,
      isTypeOnlyReExport: (sourceSpec, name) =>
        input.exportsCache.isTypeOnlyReExport(input.sourceAbs, sourceSpec, name),
      exportAssignment: "drop",
      extendMergedEnums: true,
    });
  } catch (err) {
    diagnostics.push(
      errorDiagnostic(
        MIGRATE_DIAG.productSyntaxError,
        `Type stripping failed: ${err instanceof Error ? err.message : String(err)}`,
        {
          file: input.fileRel,
          suggestion: "report this source shape or migrate it manually.",
        },
      ),
    );
    return {
      ok: false,
      generatedBody: "",
      diagnostics,
      specifiers: specResolver.mapping,
      stripReport: report,
      directiveCount,
    };
  }

  let generatedCode: string;
  try {
    generatedCode = generate(ast, {
      retainLines: true,
      comments: true,
      compact: false,
    }).code;
  } catch (err) {
    diagnostics.push(
      errorDiagnostic(
        MIGRATE_DIAG.productSyntaxError,
        `JavaScript generation failed: ${err instanceof Error ? err.message : String(err)}`,
        {
          file: input.fileRel,
          suggestion: "report this source shape or migrate it manually.",
        },
      ),
    );
    return {
      ok: false,
      generatedBody: "",
      diagnostics,
      specifiers: specResolver.mapping,
      stripReport: report,
      directiveCount,
    };
  }

  const generatedBody = normalizeBody(generatedCode);
  const gate = runProductGate({
    sourceDirectiveCount: directiveCount,
    generatedCode,
    targetAbs: input.targetAbs,
    fileRel: input.fileRel,
    stripReport: report,
  });
  diagnostics.push(...gate.diagnostics);

  return {
    ok: diagnostics.every((d) => d.severity !== "error"),
    generatedBody,
    diagnostics,
    specifiers: specResolver.mapping,
    stripReport: report,
    directiveCount,
  };
}

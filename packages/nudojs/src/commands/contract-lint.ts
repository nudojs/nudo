/**
 * `nudo contract --lint` — read-only contract lint mode.
 *
 * Reports contract loading/binding errors, contract-surface consistency issues
 * (extra params, conflict/undecidable conjunctions), and generated-section
 * metadata drift in the target's sidecar. Style findings use
 * `nudo:contract-lint` and are fixable by `nudo contract --format` (canonical
 * metadata) or `--emit` (missing/stale metadata).
 */
import { actionsForIssue } from "@nudojs/core";
import { DIAG } from "@nudojs/core/internal";
import { USAGE_ERROR_CODE } from "@nudojs/service";
import {
  lintContractFile,
  type ContractLintDiagnostic,
  type ContractLintSummary,
} from "@nudojs/service/emit";
import {
  pathErrorEntry,
  relFromCwd,
  type PathError,
} from "./shared.ts";

type CliLintDiagnostic = Omit<ContractLintDiagnostic, "file"> & { file: string };

type CliLintFile = {
  file: string;
  sidecar: string | null;
  ok: boolean;
  summary: ContractLintSummary;
  diagnostics: CliLintDiagnostic[];
};

type CliPathError = {
  path: string;
  code: string;
  message: string;
  suggestion: string;
};

export type ContractLintCliOpts = {
  json: boolean;
  targetErrors: readonly PathError[];
  noTargetsMessage?: string;
};

export async function runContractLint(
  roots: readonly string[],
  opts: ContractLintCliOpts,
): Promise<void> {
  const relOf = (p: string): string => relFromCwd(p) || p;
  const pathErrors: CliPathError[] = opts.targetErrors.map((e) => ({ ...e }));
  if (opts.noTargetsMessage !== undefined && pathErrors.length === 0) {
    pathErrors.push({
      path: "",
      code: USAGE_ERROR_CODE,
      message: opts.noTargetsMessage,
      suggestion:
        "pass one or more .js/.mjs/.cjs/.ts analysis targets (or a directory containing them)",
    });
  }

  const files: CliLintFile[] = [];
  let errors = 0;
  let warnings = 0;
  let infos = 0;

  for (const root of roots) {
    const rel = relOf(root);
    try {
      const result = await lintContractFile(root, { commandFile: rel });
      const diagnostics: CliLintDiagnostic[] = result.diagnostics.map((d) => ({
        ...d,
        file: relOf(d.file),
      }));
      files.push({
        file: rel,
        sidecar:
          result.sidecarPath !== null ? relOf(result.sidecarPath) : null,
        ok: result.ok,
        summary: result.summary,
        diagnostics,
      });
      errors += result.summary.errors;
      warnings += result.summary.warnings;
      infos += result.summary.infos;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const summary: ContractLintSummary = { errors: 1, warnings: 0, infos: 0 };
      files.push({
        file: rel,
        sidecar: null,
        ok: false,
        summary,
        diagnostics: [
          {
            code: DIAG.contractAnalysisFailed,
            severity: "error",
            rule: "load",
            message,
            file: rel,
            actions: actionsForIssue({ code: DIAG.contractAnalysisFailed, file: rel }),
            fix: "fix the target or sidecar, then rerun `nudo contract --lint`",
          },
        ],
      });
      errors += 1;
    }
  }

  const ok =
    pathErrors.length === 0 && files.every((file) => file.ok) && errors === 0;

  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          ok,
          summary: { files: files.length, errors, warnings, infos },
          files,
          ...(pathErrors.length > 0
            ? { pathErrors: pathErrors.map(pathErrorEntry) }
            : {}),
          ...(opts.targetErrors.length > 0
            ? { targetErrors: opts.targetErrors.map(pathErrorEntry) }
            : {}),
        },
        null,
        2,
      ),
    );
  } else {
    for (const error of pathErrors) {
      console.error(`error: ${error.message}`);
      if (error.suggestion !== "") console.error(`fix:  ${error.suggestion}`);
    }
    for (const file of files) {
      const target = file.sidecar !== null ? `${file.file} (${file.sidecar})` : file.file;
      if (file.diagnostics.length === 0) {
        console.log(`${target}  OK`);
        continue;
      }
      console.log(
        `${target}  ${file.summary.errors} error(s), ${file.summary.warnings} warning(s), ${file.summary.infos} info(s)`,
      );
      for (const d of file.diagnostics) {
        const loc =
          d.line !== undefined
            ? `:${d.line}${d.column !== undefined ? `:${d.column}` : ""}`
            : "";
        console.error(`${d.severity}: [${d.code}] ${d.file}${loc}: ${d.message}`);
        if (d.fix !== undefined) console.error(`  fix: ${d.fix}`);
      }
    }
    if (files.length > 0 || pathErrors.length === 0) {
      console.log(
        ok
          ? `contract lint: OK (${files.length} file(s))`
          : `contract lint: ${errors} error(s), ${warnings} warning(s), ${infos} info(s) across ${files.length} file(s)`,
      );
    }
  }

  if (!ok) process.exitCode = 1;
}

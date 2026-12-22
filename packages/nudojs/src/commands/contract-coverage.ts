/**
 * `nudo contract --coverage` — exported callable contract coverage report and
 * optional aggregate threshold gate.
 *
 * This is an authoring signal over the existing contract surface, not a
 * replacement for `nudo check`: handwritten and generated entries count as
 * covered, implicit observations remain uncovered. A failed gate exits 1 and
 * the JSON face always emits one object (including path/usage failures).
 */
import { actionsForIssue, type CheckAction } from "@nudojs/core";
import { DIAG } from "@nudojs/core/internal";
import { USAGE_ERROR_CODE } from "@nudojs/service";
import {
  contractCoverage,
  type ContractCoverageReport,
} from "@nudojs/service/emit";
import {
  pathErrorEntry,
  relFromCwd,
  type PathError,
} from "./shared.ts";

type CoverageDiagnostic = {
  code: string;
  severity: "error" | "warning" | "info";
  message: string;
  file?: string;
  /** 结构化下一步：与 `check --json` / `--lint --json` 同一枚举、同一来源。 */
  actions?: CheckAction[];
};

type CoveragePathError = {
  path: string;
  code: string;
  message: string;
  suggestion: string;
};

type CoverageFileReport = ContractCoverageReport & { file: string };

export type ContractCoverageCliOpts = {
  minCoverage?: number;
  json?: boolean;
  /** Target-gate path errors collected by the caller. */
  targetErrors: readonly PathError[];
  /** Usage error for roots.length === 0 when no path error already explains it. */
  noTargetsMessage?: string;
};

function formatPercent(value: number): string {
  return `${Number.isInteger(value) ? value : value.toFixed(2)}%`;
}

export async function runContractCoverage(
  roots: readonly string[],
  opts: ContractCoverageCliOpts,
): Promise<void> {
  const jsonMode = opts.json === true;
  const pathErrors: CoveragePathError[] = opts.targetErrors.map((e) => ({ ...e }));
  if (opts.noTargetsMessage !== undefined && pathErrors.length === 0) {
    pathErrors.push({
      path: "",
      code: USAGE_ERROR_CODE,
      message: opts.noTargetsMessage,
      suggestion:
        "pass one or more .js/.mjs/.cjs/.ts analysis targets (or a directory containing them)",
    });
  }

  const files: CoverageFileReport[] = [];
  const diagnostics: CoverageDiagnostic[] = [];

  for (const root of roots) {
    const rel = relFromCwd(root) || root;
    const rootDiagnostics: Array<{
      code: string;
      severity: "error" | "warning" | "info";
      message: string;
    }> = [];
    try {
      const report = await contractCoverage(root, { diagnostics: rootDiagnostics });
      files.push({ file: rel, ...report });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      rootDiagnostics.push({
        code: DIAG.contractAnalysisFailed,
        severity: "error",
        message,
      });
      files.push({
        file: rel,
        total: 0,
        covered: 0,
        handwritten: 0,
        generated: 0,
        implicit: 0,
        coverage: 100,
        entries: [],
        uncovered: [],
      });
    }
    for (const diagnostic of rootDiagnostics) {
      const actions = actionsForIssue({ code: diagnostic.code, file: rel });
      diagnostics.push({
        ...diagnostic,
        file: rel,
        ...(actions.length > 0 ? { actions } : {}),
      });
    }
  }

  const total = files.reduce((sum, file) => sum + file.total, 0);
  const covered = files.reduce((sum, file) => sum + file.covered, 0);
  const handwritten = files.reduce((sum, file) => sum + file.handwritten, 0);
  const generated = files.reduce((sum, file) => sum + file.generated, 0);
  const implicit = files.reduce((sum, file) => sum + file.implicit, 0);
  const coverage =
    total === 0 ? 100 : Math.round((covered / total) * 10000) / 100;
  const belowThreshold =
    opts.minCoverage !== undefined &&
    total > 0 &&
    covered * 100 < opts.minCoverage * total;
  const hasErrorDiagnostic = diagnostics.some((d) => d.severity === "error");
  const ok =
    pathErrors.length === 0 && !hasErrorDiagnostic && !belowThreshold;

  const doc = {
    ok,
    ...(opts.minCoverage !== undefined ? { minCoverage: opts.minCoverage } : {}),
    total,
    covered,
    handwritten,
    generated,
    implicit,
    coverage,
    files,
    ...(pathErrors.length > 0
      ? { pathErrors: pathErrors.map(pathErrorEntry) }
      : {}),
    ...(opts.targetErrors.length > 0
      ? { targetErrors: opts.targetErrors.map(pathErrorEntry) }
      : {}),
    ...(diagnostics.length > 0 ? { diagnostics } : {}),
  };

  if (jsonMode) {
    console.log(JSON.stringify(doc, null, 2));
  } else {
    if (pathErrors.length > 0) {
      for (const error of pathErrors) {
        console.error(`error: ${error.message}`);
        if (error.suggestion !== undefined) console.error(`fix:  ${error.suggestion}`);
      }
    }
    for (const diagnostic of diagnostics) {
      const label = diagnostic.severity === "error" ? "error" : "warning";
      const where = diagnostic.file !== undefined ? `${diagnostic.file}: ` : "";
      console.error(`${label}: [${diagnostic.code}] ${where}${diagnostic.message}`);
    }
    for (const file of files) {
      const uncovered =
        file.uncovered.length > 0 ? ` — uncovered: ${file.uncovered.join(", ")}` : "";
      console.log(
        `${file.file}  ${formatPercent(file.coverage)}  (${file.covered}/${file.total})${uncovered}`,
      );
    }
    if (files.length > 0 || pathErrors.length === 0) {
      const minimum =
        opts.minCoverage !== undefined ? `, minimum ${opts.minCoverage}%` : "";
      console.log(
        `contract coverage: ${formatPercent(coverage)} (${covered}/${total}: ` +
          `${handwritten} handwritten, ${generated} generated, ${implicit} implicit${minimum})`,
      );
    }
    if (belowThreshold) {
      console.error(
        `error: contract coverage ${formatPercent(coverage)} is below --min-coverage ${opts.minCoverage}%`,
      );
    }
  }

  if (!ok) process.exitCode = 1;
}

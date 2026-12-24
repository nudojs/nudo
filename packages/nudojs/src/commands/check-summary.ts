/**
 * Lightweight `nudo check --summary` / `--json --summary` formatting helpers.
 *
 * Intentionally free of runtime engine imports: `check-fast.ts` imports this
 * module so warm-cache summary runs never evaluate core/service/parser.
 */
import type { CheckJson, CheckJsonMulti } from "@nudojs/core";

/** Path-level error entry (same JSON shape as the full check envelope). */
export type CheckSummaryPathError = {
  path: string;
  code: string;
  message: string;
  suggestion?: string;
};

/** Compact report retained by `--json --summary`: diagnostics/actions without the signature table. */
export type CheckSummaryReport = Omit<CheckJson, "signatures">;

/** Compact JSON machine contract for `nudo check --json --summary`. */
export type CheckJsonSummary = {
  version: 1;
  kind: "summary";
  ok: boolean;
  summary: {
    errors: number;
    warnings: number;
    infos: number;
    functions: number;
    files: number;
    affectedFiles: number;
    pathErrors?: number;
    budgetTruncated?: boolean;
    degraded?: number;
  };
  pathErrors?: CheckSummaryPathError[];
  targetErrors?: CheckSummaryPathError[];
  budget?: CheckJsonMulti["budget"];
  reports: CheckSummaryReport[];
};

export type CheckSummaryCounts = {
  errors: number;
  warnings: number;
  infos: number;
  functions: number;
};

/** Human `--summary` aggregation state (one batch across all targets). */
export type CheckSummaryBatch = CheckSummaryCounts & {
  files: number;
  pathErrors: number;
  affected: number;
  failed: boolean;
  failedStatusShown: boolean;
  lastFile?: string;
};

export function freshCheckSummaryBatch(): CheckSummaryBatch {
  return {
    errors: 0,
    warnings: 0,
    infos: 0,
    functions: 0,
    files: 0,
    pathErrors: 0,
    affected: 0,
    failed: false,
    failedStatusShown: false,
  };
}

/**
 * Record one file report into the human summary batch.
 * Returns true when the file is "affected" (must print a compact report).
 */
export function noteCheckSummaryReport(
  batch: CheckSummaryBatch,
  filePath: string,
  report: {
    ok: boolean;
    issues: readonly unknown[];
    summary: CheckSummaryCounts;
    budget?: { truncated?: boolean };
  },
  injectionSetupFailed: boolean,
): boolean {
  const affected =
    !report.ok ||
    report.issues.length > 0 ||
    report.budget?.truncated === true ||
    injectionSetupFailed;
  batch.files += 1;
  batch.errors += report.summary.errors;
  batch.warnings += report.summary.warnings;
  batch.infos += report.summary.infos;
  batch.functions += report.summary.functions;
  batch.lastFile = filePath;
  if (affected) batch.affected += 1;
  if (!report.ok || injectionSetupFailed) batch.failed = true;
  if (!report.ok) batch.failedStatusShown = true;
  return affected;
}

/** Stable one-line human summary (single file keeps the `--quiet` clean style). */
export function formatCheckSummaryLine(opts: {
  file?: string;
  files?: number;
  ok: boolean;
  errors: number;
  warnings: number;
  infos: number;
  functions: number;
  pathErrors?: number;
}): string {
  const status = opts.ok ? "OK" : "FAILED";
  const counts = `${opts.errors} error · ${opts.warnings} warning · ${opts.infos} info · ${opts.functions} fn`;
  const pathSuffix =
    opts.pathErrors && opts.pathErrors > 0
      ? ` · ${opts.pathErrors} path error${opts.pathErrors === 1 ? "" : "s"}`
      : "";
  if (opts.file !== undefined) {
    return `nudo check  ${opts.file}  ${status}  ${counts}${pathSuffix}`;
  }
  const files = opts.files ?? 0;
  return `nudo check  ${files} file${files === 1 ? "" : "s"}  ${status}  ${counts}${pathSuffix}`;
}

function mapPathErrors(errors: readonly CheckSummaryPathError[]): CheckSummaryPathError[] {
  return errors.map((e) => ({
    path: e.path,
    code: e.code,
    message: e.message,
    ...(e.suggestion !== undefined ? { suggestion: e.suggestion } : {}),
  }));
}

/**
 * Build the compact JSON summary document from a serialized multi report.
 * Clean files are omitted from `reports`; affected files keep compact reports
 * (issues with actions/diagnostics, summary, budget/state) without the bulky
 * signature table. Use full `--json` when signatures are needed.
 */
export function buildCheckJsonSummary(
  multi: Pick<CheckJsonMulti, "ok" | "summary" | "budget" | "reports">,
  opts: {
    pathErrors?: readonly CheckSummaryPathError[];
    targetErrors?: readonly CheckSummaryPathError[];
    injectionFailedFiles?: readonly string[];
    injectionSetupFailed?: boolean;
  } = {},
): CheckJsonSummary {
  const pathErrors = opts.pathErrors ?? [];
  const targetErrors = opts.targetErrors ?? [];
  const failedFiles = new Set(opts.injectionFailedFiles ?? []);
  const reports: CheckSummaryReport[] = multi.reports
    .filter((r) => {
      if (r.ok !== true || r.issues.length > 0) return true;
      if (failedFiles.has(r.file)) return true;
      if (r.budget?.truncated === true) return true;
      if ((r.summary.degraded ?? 0) > 0) return true;
      return false;
    })
    .map((r) => {
      const { signatures: _signatures, ...compact } = r;
      return compact;
    });
  const ok =
    multi.ok &&
    pathErrors.length === 0 &&
    targetErrors.length === 0 &&
    failedFiles.size === 0 &&
    opts.injectionSetupFailed !== true;
  const source = multi.summary;
  return {
    version: 1,
    kind: "summary",
    ok,
    summary: {
      errors: source.errors,
      warnings: source.warnings,
      infos: source.infos,
      functions: source.functions,
      files: source.files,
      affectedFiles: reports.length,
      ...(pathErrors.length > 0 ? { pathErrors: pathErrors.length } : {}),
      ...(source.budgetTruncated ? { budgetTruncated: true } : {}),
      ...(source.degraded !== undefined && source.degraded > 0
        ? { degraded: source.degraded }
        : {}),
    },
    ...(pathErrors.length > 0 ? { pathErrors: mapPathErrors(pathErrors) } : {}),
    ...(targetErrors.length > 0 ? { targetErrors: mapPathErrors(targetErrors) } : {}),
    ...(source.budgetTruncated && multi.budget !== undefined
      ? { budget: multi.budget }
      : {}),
    reports,
  };
}

/**
 * `nudo contract --lint` data source.
 *
 * Reuses `contractSurface` (same sidecar/inline resolution as `nudo contract`
 * print / coverage / check) and adds generated-section metadata style checks.
 * Lint is read-only and never invents obligations or rewrites files.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { sidecarPathOf } from "@nudojs/core";
import { DIAG } from "@nudojs/core/internal";
import {
  contractSurface,
  type ContractFaceDiagnostic,
  type ContractSurfaceEntry,
  type ContractSurfaceOpts,
} from "./contract-surface.ts";
import {
  scanGeneratedMetadata,
  type GeneratedMetadataIssue,
  type GeneratedMetadataRule,
} from "./generated-section.ts";

export type ContractLintRule =
  | "load"
  | "param-mismatch"
  | "conflict"
  | "undecidable"
  | GeneratedMetadataRule
  /** `contract --format` write failure (not produced by lint). */
  | "write";

export type ContractLintDiagnostic = {
  code: string;
  severity: "error" | "warning" | "info";
  rule: ContractLintRule;
  message: string;
  /** Absolute path (analysis target for surface issues; sidecar for style issues). */
  file: string;
  line?: number;
  column?: number;
  fix?: string;
};

export type ContractLintSummary = {
  errors: number;
  warnings: number;
  infos: number;
};

export type ContractLintOpts = Omit<ContractSurfaceOpts, "diagnostics"> & {
  /** Buffer override for the sidecar source (tests / editors). */
  sidecarSource?: string;
};

export type ContractLintResult = {
  /** Analysis target path (absolute). */
  file: string;
  /** Sidecar path when present (or supplied via `sidecarSource`); otherwise null. */
  sidecarPath: string | null;
  ok: boolean;
  summary: ContractLintSummary;
  diagnostics: ContractLintDiagnostic[];
};

function fixForMetadataIssue(issue: GeneratedMetadataIssue): string {
  return issue.fixable
    ? "run `nudo contract --format <source>` to canonicalize generated metadata"
    : "run `nudo contract --emit <source>` to refresh generated sections";
}

function summarize(diagnostics: readonly ContractLintDiagnostic[]): ContractLintSummary {
  let errors = 0;
  let warnings = 0;
  let infos = 0;
  for (const d of diagnostics) {
    if (d.severity === "error") errors += 1;
    else if (d.severity === "warning") warnings += 1;
    else infos += 1;
  }
  return { errors, warnings, infos };
}

function dedupeDiagnostics(
  diagnostics: readonly ContractLintDiagnostic[],
): ContractLintDiagnostic[] {
  const seen = new Set<string>();
  const out: ContractLintDiagnostic[] = [];
  for (const d of diagnostics) {
    const key = [
      d.code,
      d.severity,
      d.rule,
      d.file,
      d.line ?? "",
      d.column ?? "",
      d.message,
    ].join("\u0000");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(d);
  }
  return out;
}

function entryLabel(entry: ContractSurfaceEntry): string {
  return entry.identity ?? entry.fn;
}

function pushSurfaceDiagnostic(
  out: ContractLintDiagnostic[],
  d: ContractFaceDiagnostic,
  file: string,
): void {
  out.push({
    code: d.code,
    severity: d.severity,
    rule: d.code === DIAG.contractParamMismatch ? "param-mismatch" : "load",
    message: d.message,
    file,
    ...(d.severity === "error"
      ? { fix: "fix the contract or sidecar binding, then rerun `nudo contract --lint`" }
      : {}),
  });
}

function pushEntryDiagnostics(
  out: ContractLintDiagnostic[],
  entry: ContractSurfaceEntry,
  file: string,
): void {
  const label = entryLabel(entry);
  if (entry.extraParams !== undefined && entry.extraParams.length > 0) {
    const names = entry.extraParams.map((p) => p.name).join(", ");
    out.push({
      code: DIAG.contractParamMismatch,
      severity: "error",
      rule: "param-mismatch",
      message: `${label}: contract parameter name(s) not in the formal parameter list (${names})`,
      file,
      fix: "align the contract parameter names with the formal parameters (or rename the source parameters)",
    });
  }
  if (entry.conflict !== undefined) {
    if (entry.conflict.params.length > 0) {
      out.push({
        code: DIAG.contractConflict,
        severity: "error",
        rule: "conflict",
        message: `${label}: contract conjunction unsatisfiable (${entry.conflict.params.join(", ")})`,
        file,
        fix: "remove contradictory constant bounds between the source @nudo:contract and the sidecar binding",
      });
    }
    if (entry.conflict.returns === true) {
      out.push({
        code: DIAG.contractConflict,
        severity: "error",
        rule: "conflict",
        message: `${label}: contract conjunction unsatisfiable on the return slot`,
        file,
        fix: "remove contradictory return constraints between @nudo:contract and the sidecar fn() return slot",
      });
    }
  }
  if (entry.undecidable !== undefined) {
    if (entry.undecidable.params.length > 0) {
      out.push({
        code: DIAG.contractConflict,
        severity: "warning",
        rule: "undecidable",
        message: `${label}: contract conjunction not computable (${entry.undecidable.params.join(", ")}) — only one side is enforced`,
        file,
        fix: "merge the structural contracts by hand; only one side is enforced",
      });
    }
    if (entry.undecidable.returns === true) {
      out.push({
        code: DIAG.contractConflict,
        severity: "warning",
        rule: "undecidable",
        message: `${label}: contract conjunction not computable on the return slot — only one side is enforced`,
        file,
        fix: "merge the structural return contracts by hand; only one side is enforced",
      });
    }
  }
}

/**
 * Lint one analysis target: contract loading/binding, contract surface
 * consistency (extra params, unsatisfiable/undecidable conjunctions), and
 * generated-section metadata in its sidecar.
 */
export async function lintContractFile(
  filePath: string,
  opts: ContractLintOpts = {},
): Promise<ContractLintResult> {
  const abs = resolve(filePath);
  const collected: ContractLintDiagnostic[] = [];
  const surfaceDiagnostics: ContractFaceDiagnostic[] = [];
  const surfaceOpts: ContractSurfaceOpts = {
    ...(opts.autoBind !== undefined ? { autoBind: opts.autoBind } : { autoBind: true }),
    ...(opts.loadModule !== undefined ? { loadModule: opts.loadModule } : {}),
    ...(opts.records !== undefined ? { records: opts.records } : {}),
    ...(opts.source !== undefined ? { source: opts.source } : {}),
    diagnostics: surfaceDiagnostics,
  };

  let entries: ContractSurfaceEntry[] = [];
  try {
    entries = await contractSurface(abs, surfaceOpts);
  } catch (error) {
    collected.push({
      code: DIAG.contractLoad,
      severity: "error",
      rule: "load",
      message: error instanceof Error ? error.message : String(error),
      file: abs,
      fix: "fix the source or sidecar, then rerun `nudo contract --lint`",
    });
  }

  for (const d of surfaceDiagnostics) pushSurfaceDiagnostic(collected, d, abs);
  for (const entry of entries) pushEntryDiagnostics(collected, entry, abs);

  const sidecarPath = sidecarPathOf(abs);
  let sidecarText: string | undefined = opts.sidecarSource;
  if (sidecarText === undefined && existsSync(sidecarPath)) {
    try {
      sidecarText = readFileSync(sidecarPath, "utf-8");
    } catch (error) {
      collected.push({
        code: DIAG.contractLoad,
        severity: "error",
        rule: "load",
        message: `sidecar '${sidecarPath}' could not be read: ${
          error instanceof Error ? error.message : String(error)
        }`,
        file: sidecarPath,
        fix: "check the sidecar file permissions and rerun `nudo contract --lint`",
      });
    }
  }

  if (sidecarText !== undefined) {
    for (const issue of scanGeneratedMetadata(sidecarText)) {
      collected.push({
        code: DIAG.contractLint,
        severity: "error",
        rule: issue.rule,
        message: issue.message,
        file: sidecarPath,
        line: issue.line,
        fix: fixForMetadataIssue(issue),
      });
    }
  }

  const diagnostics = dedupeDiagnostics(collected);
  const summary = summarize(diagnostics);
  return {
    file: abs,
    sidecarPath: sidecarText !== undefined ? sidecarPath : null,
    ok: summary.errors === 0,
    summary,
    diagnostics,
  };
}

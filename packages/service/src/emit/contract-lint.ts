/**
 * `nudo contract --lint` data source.
 *
 * Reuses `contractSurface` (same sidecar/inline resolution as `nudo contract`
 * print / coverage / check) and adds generated-section metadata style checks.
 * Lint is read-only and never invents obligations or rewrites files.
 *
 * Every diagnostic carries structured `actions` from the same single source as
 * the `check` envelope (`actionsForIssue`); the human `fix` line is derived
 * from those actions so the two faces cannot drift.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { actionsForIssue, sidecarPathOf, type CheckAction } from "@nudojs/core";
import { DIAG } from "@nudojs/core/internal";
import {
  contractSurface,
  type ContractFaceDiagnostic,
  type ContractSurfaceEntry,
  type ContractSurfaceOpts,
} from "./contract-surface.ts";
import {
  scanGeneratedMetadata,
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
  /** 结构化下一步：与 `check --json` 的 `issues[].actions` 同一枚举、同一来源。 */
  actions: CheckAction[];
  /** 人类面修复提示：由 `actions` 的首个（主要）动作派生（含可执行命令）。 */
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
  /**
   * Path used as the target argument of executable action commands (defaults
   * to the resolved analysis target). The CLI passes its cwd-relative display
   * path so commands match the envelope's `file` fields.
   */
  commandFile?: string;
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

type LintInput = {
  code: string;
  severity: ContractLintDiagnostic["severity"];
  rule: ContractLintRule;
  message: string;
  file: string;
  line?: number;
  column?: number;
  suggestion?: string;
  expected?: string;
  actual?: string;
  fn?: string;
  /** `nudo:contract-lint`：能否由 `nudo contract --format` 修复。 */
  fixable?: boolean;
};

/**
 * `fix` 行 = **首个（主要）**动作的 label；带命令的动作在其后附 `run \`…\``。
 * 完整动作列表在 `actions`（机器面）；人类面只给最该先做的那一步。
 */
function primaryFix(actions: readonly CheckAction[]): string | undefined {
  const primary = actions[0];
  if (primary === undefined) return undefined;
  return primary.command ? `${primary.label} — run \`${primary.command}\`` : primary.label;
}

function makeDiagnostic(i: LintInput, commandFile: string | undefined): ContractLintDiagnostic {
  const actions = actionsForIssue({
    code: i.code,
    ...(i.suggestion !== undefined ? { suggestion: i.suggestion } : {}),
    ...(i.expected !== undefined ? { expected: i.expected } : {}),
    ...(i.actual !== undefined ? { actual: i.actual } : {}),
    ...(i.fn !== undefined ? { fn: i.fn } : {}),
    ...(i.fixable !== undefined ? { fixable: i.fixable } : {}),
    // 装载失败的动作本就是「去看 lint 报告」——这里已经是 lint 报告，不再自指。
    file: i.code === DIAG.contractLoad ? undefined : commandFile,
  });
  const fix = primaryFix(actions);
  return {
    code: i.code,
    severity: i.severity,
    rule: i.rule,
    message: i.message,
    file: i.file,
    ...(i.line !== undefined ? { line: i.line } : {}),
    ...(i.column !== undefined ? { column: i.column } : {}),
    actions,
    ...(fix !== undefined ? { fix } : {}),
  };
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
    const key = [d.code, d.severity, d.rule, d.file, d.line ?? "", d.column ?? "", d.message]
      .join("\u0000");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(d);
  }
  return out;
}

function entryLabel(entry: ContractSurfaceEntry): string {
  return entry.identity ?? entry.fn;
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
  const commandFile = opts.commandFile ?? abs;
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
    collected.push(
      makeDiagnostic(
        {
          code: DIAG.contractLoad,
          severity: "error",
          rule: "load",
          message: error instanceof Error ? error.message : String(error),
          file: abs,
        },
        commandFile,
      ),
    );
  }

  for (const d of surfaceDiagnostics) {
    collected.push(
      makeDiagnostic(
        {
          code: d.code,
          severity: d.severity,
          rule: d.code === DIAG.contractParamMismatch ? "param-mismatch" : "load",
          message: d.message,
          file: abs,
        },
        commandFile,
      ),
    );
  }

  for (const entry of entries) {
    const label = entryLabel(entry);
    if (entry.extraParams !== undefined && entry.extraParams.length > 0) {
      const names = entry.extraParams.map((p) => p.name).join(", ");
      const formalNames = entry.params.map((p) => p.name).join(", ") || "(no params)";
      collected.push(
        makeDiagnostic(
          {
            code: DIAG.contractParamMismatch,
            severity: "error",
            rule: "param-mismatch",
            message: `${label}: contract parameter name(s) not in the formal parameter list (${names})`,
            file: abs,
            actual: names,
            expected: formalNames,
            fn: label,
          },
          commandFile,
        ),
      );
    }
    if (entry.conflict !== undefined) {
      if (entry.conflict.params.length > 0) {
        collected.push(
          makeDiagnostic(
            {
              code: DIAG.contractConflict,
              severity: "error",
              rule: "conflict",
              message: `${label}: contract conjunction unsatisfiable (${entry.conflict.params.join(", ")})`,
              file: abs,
              fn: label,
              suggestion:
                "remove the contradictory constant bounds between the source @nudo:contract and the sidecar binding",
            },
            commandFile,
          ),
        );
      }
      if (entry.conflict.returns === true) {
        collected.push(
          makeDiagnostic(
            {
              code: DIAG.contractConflict,
              severity: "error",
              rule: "conflict",
              message: `${label}: contract conjunction unsatisfiable on the return slot`,
              file: abs,
              fn: label,
              suggestion:
                "remove the contradictory return constraints between @nudo:contract and the sidecar fn() return slot",
            },
            commandFile,
          ),
        );
      }
    }
    if (entry.undecidable !== undefined) {
      if (entry.undecidable.params.length > 0) {
        collected.push(
          makeDiagnostic(
            {
              code: DIAG.contractConflict,
              severity: "warning",
              rule: "undecidable",
              message: `${label}: contract conjunction not computable (${entry.undecidable.params.join(", ")}) — only one side is enforced`,
              file: abs,
              fn: label,
              suggestion: "merge the structural contracts by hand; only one side is enforced",
            },
            commandFile,
          ),
        );
      }
      if (entry.undecidable.returns === true) {
        collected.push(
          makeDiagnostic(
            {
              code: DIAG.contractConflict,
              severity: "warning",
              rule: "undecidable",
              message: `${label}: contract conjunction not computable on the return slot — only one side is enforced`,
              file: abs,
              fn: label,
              suggestion: "merge the structural return contracts by hand; only one side is enforced",
            },
            commandFile,
          ),
        );
      }
    }
  }

  const sidecarPath = sidecarPathOf(abs);
  let sidecarText: string | undefined = opts.sidecarSource;
  if (sidecarText === undefined && existsSync(sidecarPath)) {
    try {
      sidecarText = readFileSync(sidecarPath, "utf-8");
    } catch (error) {
      collected.push(
        makeDiagnostic(
          {
            code: DIAG.contractLoad,
            severity: "error",
            rule: "load",
            message: `sidecar '${sidecarPath}' could not be read: ${
              error instanceof Error ? error.message : String(error)
            }`,
            file: sidecarPath,
          },
          commandFile,
        ),
      );
    }
  }

  if (sidecarText !== undefined) {
    for (const issue of scanGeneratedMetadata(sidecarText)) {
      collected.push(
        makeDiagnostic(
          {
            code: DIAG.contractLint,
            severity: "error",
            rule: issue.rule,
            message: issue.message,
            file: sidecarPath,
            line: issue.line,
            fixable: issue.fixable,
          },
          commandFile,
        ),
      );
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

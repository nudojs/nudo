import type {
  MigrateApplyResult,
  MigrateContractWorkflow,
  MigrateDiagnostic,
  MigrateFilePlan,
  MigratePathError,
  MigratePlan,
  MigrateVerificationResult,
  MigrateVerifyResult,
} from "./types.ts";

function formatDiagnostic(d: MigrateDiagnostic, indent = "  "): string {
  const location =
    d.file !== undefined
      ? `${d.file}${d.line !== undefined ? `:${d.line}${d.column !== undefined ? `:${d.column}` : ""}` : ""}`
      : "";
  const label = `${d.severity === "error" ? "error" : d.severity === "warning" ? "warning" : "info"}`;
  const lines = [`${indent}${label} ${d.code}: ${d.message}${location ? ` (${location})` : ""}`];
  if (d.suggestion !== undefined) lines.push(`${indent}  fix: ${d.suggestion}`);
  return lines.join("\n");
}

function formatPathError(e: MigratePathError): string {
  return `  path-error ${e.code}: ${e.message} (${e.path})\n    fix: ${e.suggestion}`;
}

function fileLine(file: MigrateFilePlan | MigrateApplyResult["files"][number]): string {
  const target = file.target !== null ? ` -> ${file.target}` : "";
  if ("status" in file) {
    switch (file.status) {
      case "written":
        return `written   ${file.source}${target}${file.backupPath ? ` (backup ${file.backupPath})` : ""}`;
      case "planned":
        return `planned   ${file.source}${target}`;
      case "unchanged":
        return `unchanged ${file.source}${target}`;
      case "failed":
        return `failed    ${file.source}${target}`;
      case "blocked":
        return `blocked   ${file.source}${target}${file.reason ? ` [${file.reason}]` : ""}`;
      default:
        break;
    }
  }
  switch (file.action) {
    case "rewrite":
      return `rewrite   ${file.source}${target}`;
    case "skip":
      return `unchanged ${file.source}${target}`;
    case "reject":
      return `blocked   ${file.source}${target}${file.reason ? ` [${file.reason}]` : ""}`;
    default:
      return `${file.action} ${file.source}${target}`;
  }
}

function planFileLabel(file: MigrateFilePlan | MigrateApplyResult["files"][number]): string {
  return fileLine(file);
}

function contractWorkflowLines(workflow: MigrateContractWorkflow): string[] {
  const lines: string[] = [
    `  contracts: ${workflow.steps.length} step(s) — advisory; package.json is never edited`,
  ];
  for (const step of workflow.steps) {
    lines.push(`    ${step.target} -> ${step.sidecar} (suggested subpath ${step.subpath})`);
    lines.push(`      draft: ${step.commands.draft}`);
    lines.push(`      lint: ${step.commands.lint}`);
    lines.push(`      emit: ${step.commands.emit}`);
    lines.push(`      coverage: ${step.commands.coverage}`);
    lines.push(`      apiHash: ${step.commands.apiHash}`);
  }
  for (const d of workflow.fromDts) {
    lines.push(`    from-dts: ${d.declaration} -> ${d.command}`);
  }
  if (Object.keys(workflow.publish.contracts).length > 0) {
    lines.push(`    suggested nudo.contracts: ${JSON.stringify(workflow.publish.contracts)}`);
  }
  for (const command of workflow.publish.commands) lines.push(`    publish: ${command}`);
  for (const note of workflow.publish.notes) lines.push(`    note: ${note}`);
  if (workflow.drafts !== undefined) {
    for (const d of workflow.drafts) {
      lines.push(`    draft ${d.status}: ${d.draft}${d.error ? ` (${d.error})` : ""}`);
    }
  }
  return lines;
}

export function formatPlanReport(plan: MigratePlan, opts: { diff?: boolean } = {}): string {
  const s = plan.summary;
  const lines: string[] = [
    `nudo-migrate plan — ${s.rewrite} rewrite, ${s.skip} unchanged, ${s.reject} blocked, ${s.errors} error(s), ${s.warnings} warning(s)`,
  ];
  for (const file of plan.files) {
    lines.push(`  ${planFileLabel(file)}`);
    for (const d of file.diagnostics) lines.push(formatDiagnostic(d));
    if (opts.diff === true && file.diff !== undefined && file.diff.length > 0) {
      lines.push(file.diff.replace(/\n$/, ""));
    }
  }
  for (const d of plan.diagnostics) lines.push(formatDiagnostic(d));
  for (const e of plan.pathErrors) lines.push(formatPathError(e));
  if (plan.contracts !== undefined) lines.push(...contractWorkflowLines(plan.contracts));
  return `${lines.join("\n")}\n`;
}

function verificationLines(v: MigrateVerificationResult, indent = "  "): string[] {
  const lines: string[] = [`${indent}verification: ${v.status}${v.reason ? ` (${v.reason})` : ""}`];
  if (v.nudo !== undefined) lines.push(`${indent}  nudo: ${v.nudo}`);
  if (v.check !== null) {
    lines.push(
      `${indent}  check: ${v.check.gateOk ? "ok" : "failed"} (raw ${v.check.ok ? "ok" : "failed"}, exit ${v.check.exitCode}) — ${v.check.summary.errors} error(s), ${v.check.summary.warnings} warning(s), ${v.check.issues.length} issue(s)`,
    );
    for (const issue of v.check.issues) {
      const loc =
        issue.file !== undefined
          ? ` (${issue.file}${issue.line !== undefined ? `:${issue.line}` : ""})`
          : "";
      lines.push(`${indent}    [${issue.severity.toUpperCase()}] ${issue.code}: ${issue.message}${loc}`);
    }
    for (const p of v.check.pathErrors) {
      lines.push(`${indent}    path-error${p.code ? ` ${p.code}` : ""}: ${p.message}`);
    }
  }
  if (v.tests !== null) {
    lines.push(
      `${indent}  tests: ${v.tests.ok ? "ok" : "failed"} — ${v.tests.passed} passed · ${v.tests.failed} failed · ${v.tests.unchecked} unchecked across ${v.tests.files.length} file(s)`,
    );
    for (const f of v.tests.files) {
      if (!f.ok) lines.push(`${indent}    failed ${f.file}${f.error ? `: ${f.error}` : ""}`);
    }
  }
  if (v.dts !== null) {
    lines.push(`${indent}  dts: ${v.dts.ok ? "ok" : "failed"} — out ${v.dts.outDir} (${v.dts.targets.length} target(s))`);
    for (const t of v.dts.targets) {
      if (!t.ok) {
        const detail = t.error ?? t.dtsValidity?.diagnostics[0] ?? "dts gate failed";
        lines.push(`${indent}    failed ${t.target}: ${detail}`);
      }
    }
  }
  if (v.baseline !== null) {
    lines.push(
      `${indent}  baseline: ${v.baseline.ok ? "ok" : "invalid"} — ${v.baseline.path}${v.baseline.error ? `: ${v.baseline.error}` : ""}`,
    );
    for (const d of v.baseline.deltas) {
      if (d.delta !== 0) {
        lines.push(
          `${indent}    ${d.code}: ${d.baseline} -> ${d.current} (${d.delta >= 0 ? "+" : ""}${d.delta})`,
        );
      }
    }
  }
  if (v.l2 !== null) {
    const delta = v.l2.delta === null ? "" : `, ${v.l2.delta >= 0 ? "+" : ""}${v.l2.delta} vs baseline`;
    lines.push(
      `${indent}  l2: entryThrows=${v.l2.entryThrows}${v.l2.strictConfig ? " (strict)" : ""} — ${v.l2.current} entry-may-throw${delta}`,
    );
  }
  for (const d of v.diagnostics) lines.push(formatDiagnostic(d, `${indent}  `));
  return lines;
}

export function formatApplyReport(result: MigrateApplyResult, opts: { diff?: boolean } = {}): string {
  const s = result.summary;
  const lines: string[] = [
    `nudo-migrate apply (${result.mode}) — ${s.written} written, ${s.planned} planned, ${s.unchanged} unchanged, ${s.reject} blocked, ${s.errors} error(s), ${s.warnings} warning(s)`,
  ];
  for (const file of result.files) {
    lines.push(`  ${fileLine(file)}`);
    for (const d of file.diagnostics) lines.push(formatDiagnostic(d));
    if (opts.diff === true && file.diff !== undefined && file.diff.length > 0) {
      lines.push(file.diff.replace(/\n$/, ""));
    }
  }
  for (const d of result.diagnostics) lines.push(formatDiagnostic(d));
  for (const e of result.pathErrors) lines.push(formatPathError(e));
  lines.push(...verificationLines(result.verification));
  if (result.contracts !== undefined) lines.push(...contractWorkflowLines(result.contracts));
  return `${lines.join("\n")}\n`;
}

export function formatVerifyReport(result: MigrateVerifyResult): string {
  const lines: string[] = [
    `nudo-migrate verify — ${result.ok ? "passed" : "failed"} (${result.targets.length} target(s))`,
  ];
  lines.push(...verificationLines(result.verification));
  for (const e of result.pathErrors) lines.push(formatPathError(e));
  return `${lines.join("\n")}\n`;
}

export function renderJsonEnvelope(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

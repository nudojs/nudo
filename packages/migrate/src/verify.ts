import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  type Dirent,
} from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkConfig, findProjectConfig, isNudoTargetPathWithToolchain } from "@nudojs/service";
import { DEFAULT_EXCLUDED_DIR_NAMES } from "./scan.ts";
import {
  MIGRATE_DIAG,
  MIGRATE_TOOL_NAME,
  MIGRATE_VERIFY_VERSION,
  type ApplyOptions,
  type MigrateDiagnostic,
  type MigratePathError,
  type MigrateVerificationResult,
  type MigrateVerifyBaselineDelta,
  type MigrateVerifyBaselineResult,
  type MigrateVerifyCheckIssue,
  type MigrateVerifyCheckResult,
  type MigrateVerifyDtsResult,
  type MigrateVerifyDtsTargetResult,
  type MigrateVerifyDtsValidity,
  type MigrateVerifyL2Result,
  type MigrateVerifyMessage,
  type MigrateVerifyOptionsRecord,
  type MigrateVerifyPathError,
  type MigrateVerifyResult,
  type MigrateVerifyTestFileResult,
  type MigrateVerifyTestsResult,
  type VerifyOptions,
} from "./types.ts";
import {
  displayPath,
  errorDiagnostic,
  isDeclarationPath,
  isSidecarPath,
  normalizeRealPathSafe,
  resolveFromCwd,
  warningDiagnostic,
} from "./util.ts";
import { MIGRATE_TOOL_VERSION } from "./version.ts";

export type NudoExecutable = {
  command: string;
  args: string[];
  display: string;
  source: "option" | "env" | "project" | "path" | "workspace";
};

export type ResolveNudoResult =
  | { ok: true; executable: NudoExecutable }
  | { ok: false; diagnostic: MigrateDiagnostic };

export type ResolveNudoOptions = {
  cwd?: string;
  nudoBin?: string;
  env?: NodeJS.ProcessEnv;
  workspaceRoot?: string;
};

const NUDO_INSTALL_SUGGESTION =
  "install `nudojs` in the project (so `nudo` is on PATH or node_modules/.bin/nudo), or set NUDO_BIN to the nudo executable.";

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    if (process.platform === "win32") return true;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function nodeRunnableIfJs(path: string): NudoExecutable | null {
  if (!isFile(path) || !/\.[cm]?js$/i.test(path)) return null;
  return {
    command: process.execPath,
    args: [path],
    display: path,
    source: "option",
  };
}

function executableForResolvedPath(
  abs: string,
  source: "option" | "env",
): NudoExecutable | null {
  if (isExecutableFile(abs)) {
    return { command: abs, args: [], display: abs, source };
  }
  const viaNode = nodeRunnableIfJs(abs);
  if (viaNode) return { ...viaNode, source };
  return null;
}

function explicitFailure(label: string, raw: string, abs: string, exists: boolean): ResolveNudoResult {
  return {
    ok: false,
    diagnostic: errorDiagnostic(
      MIGRATE_DIAG.verifyUnavailable,
      exists
        ? `${label} (${raw}) is not executable: ${abs}`
        : `${label} (${raw}) does not point to an existing nudo executable: ${abs}`,
      {
        suggestion: exists
          ? `make ${abs} executable, or point ${label} at the nudo CLI binary; ${NUDO_INSTALL_SUGGESTION}`
          : `${NUDO_INSTALL_SUGGESTION}`,
      },
    ),
  };
}

function resolveExplicit(raw: string, cwd: string, source: "option" | "env"): ResolveNudoResult {
  const label = source === "option" ? "nudoBin" : "NUDO_BIN";
  const abs = resolveFromCwd(cwd, raw);
  const exists = existsSync(abs);
  if (!exists) return explicitFailure(label, raw, abs, false);
  const executable = executableForResolvedPath(abs, source);
  if (!executable) return explicitFailure(label, raw, abs, true);
  return { ok: true, executable };
}

function findOnPath(env: NodeJS.ProcessEnv, cwd: string): NudoExecutable | null {
  const pathValue = env.PATH ?? env.Path ?? "";
  if (pathValue === "") return null;
  const names =
    process.platform === "win32"
      ? ["nudo.cmd", "nudo.exe", "nudo"]
      : ["nudo"];
  for (const dir of pathValue.split(delimiter)) {
    if (dir === "") continue;
    const base = resolve(cwd, dir);
    for (const name of names) {
      const candidate = join(base, name);
      if (isExecutableFile(candidate)) {
        return { command: candidate, args: [], display: candidate, source: "path" };
      }
    }
  }
  return null;
}

function findProjectLocal(cwd: string): NudoExecutable | null {
  let dir = resolve(cwd);
  const root = resolve("/");
  while (true) {
    const names =
      process.platform === "win32" ? ["nudo.cmd", "nudo.exe", "nudo"] : ["nudo"];
    for (const name of names) {
      const candidate = join(dir, "node_modules", ".bin", name);
      if (isExecutableFile(candidate)) {
        return { command: candidate, args: [], display: candidate, source: "project" };
      }
    }
    if (dir === root) break;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function findWorkspaceLocal(workspaceRoot: string): NudoExecutable | null {
  const binCandidates =
    process.platform === "win32"
      ? [join(workspaceRoot, "node_modules", ".bin", "nudo.cmd"), join(workspaceRoot, "node_modules", ".bin", "nudo")]
      : [join(workspaceRoot, "node_modules", ".bin", "nudo")];
  for (const candidate of binCandidates) {
    if (isExecutableFile(candidate)) {
      return { command: candidate, args: [], display: candidate, source: "workspace" };
    }
  }
  const distEntry = join(workspaceRoot, "packages", "nudojs", "dist", "index.js");
  if (isFile(distEntry)) {
    return {
      command: process.execPath,
      args: [distEntry],
      display: distEntry,
      source: "workspace",
    };
  }
  const srcEntry = join(workspaceRoot, "packages", "nudojs", "src", "index.ts");
  if (isFile(srcEntry)) {
    const tsxCli = join(workspaceRoot, "node_modules", "tsx", "dist", "cli.mjs");
    if (isFile(tsxCli)) {
      return {
        command: process.execPath,
        args: [tsxCli, srcEntry],
        display: srcEntry,
        source: "workspace",
      };
    }
    const tsxBin = join(workspaceRoot, "node_modules", ".bin", "tsx");
    if (isExecutableFile(tsxBin)) {
      return {
        command: tsxBin,
        args: [srcEntry],
        display: srcEntry,
        source: "workspace",
      };
    }
  }
  return null;
}

/**
 * Resolve the public `nudo` CLI executable.
 *
 * Order: explicit `nudoBin` option -> `NUDO_BIN` env override -> project-local
 * `node_modules/.bin/nudo` (walking up from cwd) -> `PATH` -> repo/workspace
 * `packages/nudojs` source or dist (for tests / source checkouts).
 */
export function resolveNudoExecutable(opts: ResolveNudoOptions = {}): ResolveNudoResult {
  const cwd = resolve(opts.cwd ?? process.cwd());
  const env = opts.env ?? process.env;

  if (opts.nudoBin !== undefined && opts.nudoBin.trim() !== "") {
    return resolveExplicit(opts.nudoBin.trim(), cwd, "option");
  }
  if (env.NUDO_BIN !== undefined && env.NUDO_BIN.trim() !== "") {
    return resolveExplicit(env.NUDO_BIN.trim(), cwd, "env");
  }

  const projectLocal = findProjectLocal(cwd);
  if (projectLocal) return { ok: true, executable: projectLocal };

  const onPath = findOnPath(env, cwd);
  if (onPath) return { ok: true, executable: onPath };

  const workspaceRoot =
    opts.workspaceRoot ?? fileURLToPath(new URL("../../../", import.meta.url));
  const workspaceLocal = findWorkspaceLocal(workspaceRoot);
  if (workspaceLocal) return { ok: true, executable: workspaceLocal };

  return {
    ok: false,
    diagnostic: errorDiagnostic(
      MIGRATE_DIAG.verifyUnavailable,
      "Could not find the `nudo` CLI executable for verification (tried NUDO_BIN, project node_modules/.bin/nudo, PATH, and workspace packages/nudojs).",
      { suggestion: NUDO_INSTALL_SUGGESTION },
    ),
  };
}

type SpawnOutcome = {
  status: number;
  stdout: string;
  stderr: string;
  error?: string;
};

function spawnNudo(
  executable: NudoExecutable,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  extraEnv?: NodeJS.ProcessEnv,
): SpawnOutcome {
  const mergedEnv: NodeJS.ProcessEnv = {
    ...env,
    ...(extraEnv ?? {}),
    NO_COLOR: "1",
    GITHUB_ACTIONS: "false",
  };
  const result = spawnSync(executable.command, [...executable.args, ...args], {
    cwd,
    encoding: "utf8",
    env: mergedEnv,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) {
    return {
      status: 1,
      stdout: "",
      stderr: "",
      error: result.error.message,
    };
  }
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function commandLabel(executable: NudoExecutable, args: string[]): string {
  const joined = args
    .map((a) => (/[\s"]/.test(a) ? JSON.stringify(a) : a))
    .join(" ");
  return `${executable.display} ${joined}`.trim();
}

function tryParseJson(text: string): { ok: true; value: unknown } | { ok: false; error: string } {
  const trimmed = text.trim();
  if (trimmed === "") return { ok: false, error: "empty stdout" };
  try {
    return { ok: true, value: JSON.parse(trimmed) as unknown };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function normalizePathError(raw: unknown): MigrateVerifyPathError | null {
  const rec = asObject(raw);
  if (!rec) return null;
  const message = typeof rec.message === "string" ? rec.message : "Unknown path error";
  return {
    message,
    ...(typeof rec.path === "string" ? { path: rec.path } : {}),
    ...(typeof rec.code === "string" ? { code: rec.code } : {}),
    ...(typeof rec.suggestion === "string" ? { suggestion: rec.suggestion } : {}),
  };
}

function normalizePathErrors(raw: unknown): MigrateVerifyPathError[] {
  if (!Array.isArray(raw)) return [];
  const out: MigrateVerifyPathError[] = [];
  for (const item of raw) {
    const e = normalizePathError(item);
    if (e) out.push(e);
  }
  return out;
}

function normalizeCheckIssue(
  raw: unknown,
  fallbackFile?: string,
): MigrateVerifyCheckIssue | null {
  const rec = asObject(raw);
  if (!rec) return null;
  const code = typeof rec.code === "string" ? rec.code : "nudo:unknown";
  const message = typeof rec.message === "string" ? rec.message : "";
  const severity = typeof rec.severity === "string" ? rec.severity : "error";
  const file =
    typeof rec.file === "string" ? rec.file : fallbackFile;
  return {
    severity,
    code,
    message,
    ...(file !== undefined ? { file } : {}),
    ...(typeof rec.fn === "string" ? { fn: rec.fn } : {}),
    ...(typeof rec.line === "number" ? { line: rec.line } : {}),
    ...(typeof rec.column === "number" ? { column: rec.column } : {}),
  };
}

type CheckDocument = {
  rawOk: boolean | undefined;
  issues: MigrateVerifyCheckIssue[];
  pathErrors: MigrateVerifyPathError[];
  summary: { errors: number; warnings: number; infos: number };
  files: number;
};

function numberField(rec: Record<string, unknown> | null, key: string): number {
  const v = rec?.[key];
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function parseCheckDocument(raw: unknown): CheckDocument | null {
  const rec = asObject(raw);
  if (!rec) return null;
  const rawOk = typeof rec.ok === "boolean" ? rec.ok : undefined;

  if (rec.kind === "multi" && Array.isArray(rec.reports)) {
    const issues: MigrateVerifyCheckIssue[] = [];
    const reports = rec.reports;
    for (const report of reports) {
      const reportRec = asObject(report);
      if (!reportRec) return null;
      if (!Array.isArray(reportRec.issues)) return null;
      const file = typeof reportRec.file === "string" ? reportRec.file : undefined;
      for (const item of reportRec.issues) {
        const issue = normalizeCheckIssue(item, file);
        if (issue) issues.push(issue);
      }
    }
    const summaryRec = asObject(rec.summary);
    return {
      rawOk,
      issues,
      pathErrors: normalizePathErrors(rec.pathErrors),
      summary: {
        errors: numberField(summaryRec, "errors"),
        warnings: numberField(summaryRec, "warnings"),
        infos: numberField(summaryRec, "infos"),
      },
      files: numberField(summaryRec, "files") || reports.length,
    };
  }

  if (Array.isArray(rec.issues)) {
    const file = typeof rec.file === "string" ? rec.file : undefined;
    const issues: MigrateVerifyCheckIssue[] = [];
    for (const item of rec.issues) {
      const issue = normalizeCheckIssue(item, file);
      if (issue) issues.push(issue);
    }
    const summaryRec = asObject(rec.summary);
    return {
      rawOk,
      issues,
      pathErrors: normalizePathErrors(rec.pathErrors),
      summary: {
        errors: numberField(summaryRec, "errors"),
        warnings: numberField(summaryRec, "warnings"),
        infos: numberField(summaryRec, "infos"),
      },
      files: 1,
    };
  }

  return null;
}

type CodeCounts = {
  total: number;
  errors: number;
};

function countIssueCodes(issues: readonly MigrateVerifyCheckIssue[]): Map<string, CodeCounts> {
  const counts = new Map<string, CodeCounts>();
  for (const issue of issues) {
    const cur = counts.get(issue.code) ?? { total: 0, errors: 0 };
    cur.total++;
    if (issue.severity === "error") cur.errors++;
    counts.set(issue.code, cur);
  }
  return counts;
}

function buildBaselineResult(
  path: string,
  baselineIssues: readonly MigrateVerifyCheckIssue[],
  currentIssues: readonly MigrateVerifyCheckIssue[],
): MigrateVerifyBaselineResult {
  const baselineCounts = countIssueCodes(baselineIssues);
  const currentCounts = countIssueCodes(currentIssues);
  const codes = [...new Set([...baselineCounts.keys(), ...currentCounts.keys()])].sort();
  const deltas: MigrateVerifyBaselineDelta[] = codes.map((code) => {
    const base = baselineCounts.get(code)?.total ?? 0;
    const cur = currentCounts.get(code)?.total ?? 0;
    return { code, baseline: base, current: cur, delta: cur - base };
  });
  const newCodes = deltas
    .filter((d) => d.baseline === 0 && d.current > 0)
    .map((d) => d.code);
  const resolvedCodes = deltas
    .filter((d) => d.baseline > 0 && d.current === 0)
    .map((d) => d.code);
  const errorRegressions = codes.filter((code) => {
    const baseErrors = baselineCounts.get(code)?.errors ?? 0;
    const curErrors = currentCounts.get(code)?.errors ?? 0;
    return curErrors > baseErrors;
  });
  return {
    path,
    ok: true,
    deltas,
    newCodes,
    resolvedCodes,
    errorRegressions,
  };
}

function failedBaselineResult(path: string, error: string): MigrateVerifyBaselineResult {
  return {
    path,
    ok: false,
    error,
    deltas: [],
    newCodes: [],
    resolvedCodes: [],
    errorRegressions: [],
  };
}

function parseBaselineFile(
  baselinePath: string,
  cwd: string,
): { result: MigrateVerifyBaselineResult; issues: MigrateVerifyCheckIssue[] | null; diagnostic?: MigrateDiagnostic } {
  const abs = resolveFromCwd(cwd, baselinePath);
  const shown = displayPath(abs, cwd);
  let text: string;
  try {
    text = readFileSync(abs, "utf8");
  } catch (err) {
    const message = `Cannot read baseline check file ${shown}: ${err instanceof Error ? err.message : String(err)}`;
    return {
      result: failedBaselineResult(shown, message),
      issues: null,
      diagnostic: errorDiagnostic(MIGRATE_DIAG.verifyBaselineInvalid, message, {
        file: shown,
        suggestion: "generate the baseline with `nudo check <paths> --json > baseline.json` and pass `--baseline baseline.json`.",
      }),
    };
  }
  const parsed = tryParseJson(text);
  if (!parsed.ok) {
    const message = `Baseline check file ${shown} is not valid JSON: ${parsed.error}`;
    return {
      result: failedBaselineResult(shown, message),
      issues: null,
      diagnostic: errorDiagnostic(MIGRATE_DIAG.verifyBaselineInvalid, message, {
        file: shown,
        suggestion: "regenerate the baseline with `nudo check <paths> --json > baseline.json`.",
      }),
    };
  }
  const doc = parseCheckDocument(parsed.value);
  if (!doc) {
    const message = `Baseline check file ${shown} does not match nudo check --json (CheckJson / CheckJsonMulti).`;
    return {
      result: failedBaselineResult(shown, message),
      issues: null,
      diagnostic: errorDiagnostic(MIGRATE_DIAG.verifyBaselineInvalid, message, {
        file: shown,
        suggestion: "pass a JSON file produced by `nudo check <paths> --json`.",
      }),
    };
  }
  return {
    result: {
      path: shown,
      ok: true,
      deltas: [],
      newCodes: [],
      resolvedCodes: [],
      errorRegressions: [],
    },
    issues: doc.issues,
  };
}

function runCheck(
  executable: NudoExecutable,
  targets: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  extraEnv?: NodeJS.ProcessEnv,
): {
  result: MigrateVerifyCheckResult;
  diagnostics: MigrateDiagnostic[];
  issues: MigrateVerifyCheckIssue[];
} {
  const args = ["check", ...targets, "--json"];
  const command = commandLabel(executable, args);
  const outcome = spawnNudo(executable, args, cwd, env, extraEnv);
  if (outcome.error) {
    const diag = errorDiagnostic(
      MIGRATE_DIAG.verifyFailed,
      `Failed to run nudo check: ${outcome.error}`,
      { suggestion: NUDO_INSTALL_SUGGESTION },
    );
    return {
      result: {
        command,
        exitCode: outcome.status,
        ok: false,
        gateOk: false,
        files: 0,
        summary: { errors: 0, warnings: 0, infos: 0 },
        issues: [],
        pathErrors: [],
      },
      diagnostics: [diag],
      issues: [],
    };
  }
  const parsed = tryParseJson(outcome.stdout);
  if (!parsed.ok) {
    const detail = outcome.stderr.trim() || parsed.error;
    const diag = errorDiagnostic(
      MIGRATE_DIAG.verifyInvalidOutput,
      `nudo check did not produce a valid JSON envelope (exit ${outcome.status}): ${detail}`,
      {
        suggestion: "run `nudo check <targets> --json` directly to inspect the CLI output.",
      },
    );
    return {
      result: {
        command,
        exitCode: outcome.status,
        ok: false,
        gateOk: false,
        files: 0,
        summary: { errors: 0, warnings: 0, infos: 0 },
        issues: [],
        pathErrors: [],
      },
      diagnostics: [diag],
      issues: [],
    };
  }
  const doc = parseCheckDocument(parsed.value);
  if (!doc) {
    const diag = errorDiagnostic(
      MIGRATE_DIAG.verifyInvalidOutput,
      `nudo check returned JSON that is not a CheckJson / CheckJsonMulti envelope (exit ${outcome.status}).`,
      {
        suggestion: "run `nudo check <targets> --json` directly to inspect the CLI output.",
      },
    );
    return {
      result: {
        command,
        exitCode: outcome.status,
        ok: false,
        gateOk: false,
        files: 0,
        summary: { errors: 0, warnings: 0, infos: 0 },
        issues: [],
        pathErrors: [],
      },
      diagnostics: [diag],
      issues: [],
    };
  }
  const rawOk = doc.rawOk ?? (outcome.status === 0 && doc.summary.errors === 0);
  const ok = rawOk && outcome.status === 0;
  return {
    result: {
      command,
      exitCode: outcome.status,
      ok,
      gateOk: ok,
      files: doc.files,
      summary: doc.summary,
      issues: doc.issues,
      pathErrors: doc.pathErrors,
    },
    diagnostics: [],
    issues: doc.issues,
  };
}

function parseTestResult(raw: unknown): {
  ok?: boolean;
  assertions: { passed: number; failed: number; unchecked: number };
  pathErrors: MigrateVerifyPathError[];
  diagnostics: MigrateVerifyMessage[];
} | null {
  const rec = asObject(raw);
  if (!rec) return null;
  const assertionsRec = asObject(rec.assertions);
  const diagnostics: MigrateVerifyMessage[] = [];
  if (Array.isArray(rec.diagnostics)) {
    for (const item of rec.diagnostics) {
      const d = asObject(item);
      if (!d) continue;
      diagnostics.push({
        message: typeof d.message === "string" ? d.message : "",
        ...(typeof d.code === "string" ? { code: d.code } : {}),
        ...(typeof d.severity === "string" ? { severity: d.severity } : {}),
      });
    }
  }
  return {
    ...(typeof rec.ok === "boolean" ? { ok: rec.ok } : {}),
    assertions: {
      passed: numberField(assertionsRec, "passed"),
      failed: numberField(assertionsRec, "failed"),
      unchecked: numberField(assertionsRec, "unchecked"),
    },
    pathErrors: normalizePathErrors(rec.pathErrors),
    diagnostics,
  };
}

function runTests(
  executable: NudoExecutable,
  targets: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  extraEnv?: NodeJS.ProcessEnv,
): MigrateVerifyTestsResult {
  const files: MigrateVerifyTestFileResult[] = [];
  let passed = 0;
  let failed = 0;
  let unchecked = 0;
  for (const target of targets) {
    const args = ["test", target, "--json"];
    const command = commandLabel(executable, args);
    const outcome = spawnNudo(executable, args, cwd, env, extraEnv);
    if (outcome.error) {
      files.push({
        file: target,
        command,
        exitCode: outcome.status,
        ok: false,
        assertions: { passed: 0, failed: 0, unchecked: 0 },
        pathErrors: [],
        diagnostics: [],
        error: `Failed to run nudo test: ${outcome.error}`,
      });
      continue;
    }
    const parsed = tryParseJson(outcome.stdout);
    if (!parsed.ok) {
      files.push({
        file: target,
        command,
        exitCode: outcome.status,
        ok: false,
        assertions: { passed: 0, failed: 0, unchecked: 0 },
        pathErrors: [],
        diagnostics: [],
        error: `nudo test did not produce valid JSON (exit ${outcome.status}): ${outcome.stderr.trim() || parsed.error}`,
      });
      continue;
    }
    const doc = parseTestResult(parsed.value);
    if (!doc) {
      files.push({
        file: target,
        command,
        exitCode: outcome.status,
        ok: false,
        assertions: { passed: 0, failed: 0, unchecked: 0 },
        pathErrors: [],
        diagnostics: [],
        error: `nudo test returned JSON that is not a CaseJson envelope (exit ${outcome.status}).`,
      });
      continue;
    }
    const diagnosticsErrors = doc.diagnostics.filter((d) => d.severity === "error").length;
    const fileOk =
      outcome.status === 0 &&
      doc.ok !== false &&
      doc.assertions.failed === 0 &&
      doc.pathErrors.length === 0 &&
      diagnosticsErrors === 0;
    passed += doc.assertions.passed;
    failed += doc.assertions.failed;
    unchecked += doc.assertions.unchecked;
    files.push({
      file: target,
      command,
      exitCode: outcome.status,
      ok: fileOk,
      assertions: doc.assertions,
      pathErrors: doc.pathErrors,
      diagnostics: doc.diagnostics,
    });
  }
  return {
    ok: files.every((f) => f.ok),
    files,
    passed,
    failed,
    unchecked,
  };
}

function parseDtsValidity(raw: unknown): MigrateVerifyDtsValidity | null {
  const rec = asObject(raw);
  if (!rec) return null;
  if (typeof rec.ok === "boolean") {
    const diagnostics = Array.isArray(rec.diagnostics)
      ? rec.diagnostics.map((item) => {
          const d = asObject(item);
          if (!d) return String(item);
          const line = typeof d.line === "number" ? d.line : 0;
          const column = typeof d.column === "number" ? d.column : 0;
          const code = typeof d.code === "string" ? d.code : "error";
          const message = typeof d.message === "string" ? d.message : String(item);
          return `${line}:${column} ${code} ${message}`;
        })
      : [];
    return { ok: rec.ok, diagnostics };
  }
  if (typeof rec.skipped === "string") {
    return { ok: true, diagnostics: [], skipped: rec.skipped };
  }
  return null;
}

function parseDtsResult(raw: unknown): {
  written: string[];
  dtsValidity: MigrateVerifyDtsValidity | null;
  error?: string;
} | null {
  const rec = asObject(raw);
  if (!rec) return null;
  const written = Array.isArray(rec.written)
    ? rec.written.filter((x): x is string => typeof x === "string")
    : [];
  const dtsValidity = parseDtsValidity(rec.dtsValidity);
  if (rec.dtsValidity !== undefined && dtsValidity === null) {
    return { written, dtsValidity: null, error: "unrecognized dtsValidity field" };
  }
  const error =
    typeof rec.error === "string"
      ? rec.error
      : typeof rec.message === "string" && dtsValidity?.ok === false
        ? rec.message
        : undefined;
  return {
    written,
    dtsValidity,
    ...(error !== undefined ? { error } : {}),
  };
}

function runDts(
  executable: NudoExecutable,
  targets: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  extraEnv: NodeJS.ProcessEnv | undefined,
  dtsDirRaw: string,
): MigrateVerifyDtsResult {
  const outDirDisplay = displayPath(resolveFromCwd(cwd, dtsDirRaw), cwd);
  const results: MigrateVerifyDtsTargetResult[] = [];
  for (const target of targets) {
    const args = [
      "export",
      target,
      "--format",
      "dts",
      "--out",
      dtsDirRaw,
      "--dts-gate",
      "on",
      "--json",
    ];
    const command = commandLabel(executable, args);
    const outcome = spawnNudo(executable, args, cwd, env, extraEnv);
    if (outcome.error) {
      results.push({
        target,
        command,
        exitCode: outcome.status,
        ok: false,
        written: [],
        dtsValidity: null,
        error: `Failed to run nudo export: ${outcome.error}`,
      });
      continue;
    }
    const parsed = tryParseJson(outcome.stdout);
    if (!parsed.ok) {
      results.push({
        target,
        command,
        exitCode: outcome.status,
        ok: false,
        written: [],
        dtsValidity: null,
        error: `nudo export did not produce valid JSON (exit ${outcome.status}): ${outcome.stderr.trim() || parsed.error}`,
      });
      continue;
    }
    const doc = parseDtsResult(parsed.value);
    if (!doc) {
      results.push({
        target,
        command,
        exitCode: outcome.status,
        ok: false,
        written: [],
        dtsValidity: null,
        error: `nudo export returned JSON that is not an export document (exit ${outcome.status}).`,
      });
      continue;
    }
    const ok =
      outcome.status === 0 &&
      doc.error === undefined &&
      (doc.dtsValidity === null || doc.dtsValidity.ok);
    results.push({
      target,
      command,
      exitCode: outcome.status,
      ok,
      written: doc.written,
      dtsValidity: doc.dtsValidity,
      ...(doc.error !== undefined ? { error: doc.error } : {}),
    });
  }
  return {
    ok: results.every((r) => r.ok),
    outDir: outDirDisplay,
    targets: results,
  };
}

function computeL2Result(
  cwd: string,
  currentIssues: readonly MigrateVerifyCheckIssue[],
  baselineIssues: readonly MigrateVerifyCheckIssue[] | null,
): MigrateVerifyL2Result {
  const projectConfig = findProjectConfig(cwd);
  const entryThrows = checkConfig(projectConfig?.config).entryThrows;
  const countL2 = (issues: readonly MigrateVerifyCheckIssue[]): number =>
    issues.filter((i) => i.code === "nudo:entry-may-throw" && i.severity === "error").length;
  const current = countL2(currentIssues);
  const baseline = baselineIssues === null ? null : countL2(baselineIssues);
  return {
    strictConfig: entryThrows === "error",
    entryThrows,
    baseline,
    current,
    delta: baseline === null ? null : current - baseline,
  };
}

export function skippedVerification(reason: string): MigrateVerificationResult {
  return {
    status: "skipped",
    ok: true,
    enabled: false,
    reason,
    targets: [],
    check: null,
    tests: null,
    dts: null,
    baseline: null,
    l2: null,
    diagnostics: [],
  };
}

/**
 * Run verification on already-resolved target files (used by both the
 * `verify` subcommand and post-write `apply`).
 */
export function runVerificationTargets(
  targetAbs: readonly string[],
  opts: VerifyOptions,
  cwdInput?: string,
): MigrateVerificationResult {
  const cwd = resolve(cwdInput ?? opts.cwd ?? process.cwd());
  const env = opts.env ?? process.env;
  const extraEnv = opts.env;
  const targets = targetAbs.map((abs) => displayPath(abs, cwd));
  const diagnostics: MigrateDiagnostic[] = [];

  if (targets.length === 0) {
    diagnostics.push(
      errorDiagnostic(MIGRATE_DIAG.verifyFailed, "No analysis targets to verify.", {
        suggestion: "pass .js/.mjs/.cjs/.ts/.mts/.cts files or directories containing them.",
      }),
    );
    return {
      status: "failed",
      ok: false,
      enabled: true,
      targets,
      check: null,
      tests: null,
      dts: null,
      baseline: null,
      l2: null,
      diagnostics,
    };
  }

  const resolvedExe = resolveNudoExecutable({
    cwd,
    ...(opts.nudoBin !== undefined ? { nudoBin: opts.nudoBin } : {}),
    env,
  });
  if (!resolvedExe.ok) {
    diagnostics.push(resolvedExe.diagnostic);
    return {
      status: "failed",
      ok: false,
      enabled: true,
      targets,
      check: null,
      tests: null,
      dts: null,
      baseline: null,
      l2: null,
      diagnostics,
    };
  }
  const executable = resolvedExe.executable;

  let baselineIssues: MigrateVerifyCheckIssue[] | null = null;
  let baselineResult: MigrateVerifyBaselineResult | null = null;
  if (opts.baseline !== undefined) {
    const parsedBaseline = parseBaselineFile(opts.baseline, cwd);
    baselineResult = parsedBaseline.result;
    if (parsedBaseline.diagnostic) diagnostics.push(parsedBaseline.diagnostic);
    baselineIssues = parsedBaseline.issues;
  }

  const checkRun = runCheck(executable, targets, cwd, env, extraEnv);
  diagnostics.push(...checkRun.diagnostics);
  const check = checkRun.result;

  if (baselineIssues !== null) {
    baselineResult = buildBaselineResult(
      baselineResult?.path ?? opts.baseline ?? "",
      baselineIssues,
      checkRun.issues,
    );
  }

  // Baseline policy: without a valid baseline, the post-check exit/ok is
  // authoritative. With one, pre-existing error-level issues are allowed as
  // long as no error code count increased (new errors still fail).
  if (baselineResult?.ok && baselineIssues !== null && !check.ok) {
    const currentErrorCount = checkRun.issues.filter((i) => i.severity === "error").length;
    const preExistingOnly =
      check.pathErrors.length === 0 &&
      currentErrorCount > 0 &&
      baselineResult.errorRegressions.length === 0;
    if (preExistingOnly) {
      check.gateOk = true;
    }
  }

  if (!check.gateOk && checkRun.diagnostics.length === 0) {
    const parts = [
      `nudo check failed (exit ${check.exitCode}): ${check.summary.errors} error(s), ${check.summary.warnings} warning(s)`,
    ];
    if (check.pathErrors.length > 0) {
      parts.push(`${check.pathErrors.length} path error(s)`);
    }
    if (baselineResult?.ok && baselineResult.errorRegressions.length > 0) {
      parts.push(`new/increased error codes vs baseline: ${baselineResult.errorRegressions.join(", ")}`);
    }
    diagnostics.push(
      errorDiagnostic(MIGRATE_DIAG.verifyFailed, parts.join("; "), {
        suggestion:
          "fix the reported nudo check issues and re-run; see `nudo check --help` for gate profiles.",
      }),
    );
  }

  let testsResult: MigrateVerifyTestsResult | null = null;
  if (opts.tests === true) {
    testsResult = runTests(executable, targets, cwd, env, extraEnv);
    if (!testsResult.ok) {
      const badFiles = testsResult.files.filter((f) => !f.ok);
      const first = badFiles[0];
      const detail = first
        ? first.error ?? first.diagnostics.find((d) => d.severity === "error")?.message ?? first.pathErrors[0]?.message
        : undefined;
      diagnostics.push(
        errorDiagnostic(
          MIGRATE_DIAG.verifyFailed,
          `nudo test failed: ${testsResult.failed} declared assertion failure(s) across ${badFiles.length} file(s)${detail ? ` (${detail})` : ""}`,
          {
            suggestion:
              "fix the failing @nudo:case assertions or update the expectations/cases, then re-run verification.",
          },
        ),
      );
    }
  }

  let dtsResult: MigrateVerifyDtsResult | null = null;
  if (opts.dtsDir !== undefined) {
    dtsResult = runDts(executable, targets, cwd, env, extraEnv, opts.dtsDir);
    if (!dtsResult.ok) {
      const bad = dtsResult.targets.filter((t) => !t.ok);
      const first = bad[0];
      const detail = first?.error ?? first?.dtsValidity?.diagnostics[0];
      diagnostics.push(
        errorDiagnostic(
          MIGRATE_DIAG.verifyFailed,
          `nudo export --dts-gate failed for ${bad.length}/${dtsResult.targets.length} target(s)${detail ? ` (${detail})` : ""}`,
          {
            suggestion:
              "fix the declaration-gate diagnostics and re-run, or choose a generated-only --dts output directory.",
          },
        ),
      );
    }
  }

  const l2 = computeL2Result(cwd, checkRun.issues, baselineIssues);
  if (l2.strictConfig && l2.current > 0) {
    const deltaText =
      l2.delta === null
        ? ""
        : ` (${l2.delta >= 0 ? "+" : ""}${l2.delta} vs baseline)`;
    diagnostics.push(
      warningDiagnostic(
        MIGRATE_DIAG.l2AnnotationDelta,
        `L2 entry may-throw diagnostics appeared after stripping annotations: ${l2.current} under strict config${deltaText}.`,
        {
          suggestion:
            "config was not changed. Preview with `nudo check --profile near-strict` (unconstrained entries warn; contracted entries stay error) or `--profile adoption` (all L2 entry may-throw becomes warning), or write the near-strict baseline with `nudo init`; L1 stays error. Or add contracts/cases.",
        },
      ),
    );
  }

  const failed = diagnostics.some((d) => d.severity === "error");
  return {
    status: failed ? "failed" : "passed",
    ok: !failed,
    enabled: true,
    nudo: executable.display,
    targets,
    check,
    tests: testsResult,
    dts: dtsResult,
    baseline: baselineResult,
    l2,
    diagnostics,
  };
}

type ResolveVerifyTargetsResult = {
  targets: string[];
  diagnostics: MigrateDiagnostic[];
  pathErrors: MigratePathError[];
};

function statEntry(
  path: string,
): { kind: "file" | "dir"; error?: undefined } | { kind?: undefined; error: string; code?: string } {
  try {
    const st = statSync(path);
    if (st.isDirectory()) return { kind: "dir" };
    if (st.isFile()) return { kind: "file" };
    return { error: "Not a regular file or directory", code: MIGRATE_DIAG.pathNotTarget };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { error: "Not found", code: MIGRATE_DIAG.pathNotFound };
    return {
      error: err instanceof Error ? err.message : String(err),
      code: MIGRATE_DIAG.ioError,
    };
  }
}

function collectVerifyDirectory(
  dir: string,
  cwd: string,
  out: Map<string, string>,
  seenDirs: Set<string>,
): { found: number; ioError?: string } {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    return {
      found: 0,
      ioError: `Cannot read directory ${displayPath(dir, cwd)}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  let found = 0;
  for (const entry of entries) {
    const full = join(dir, entry.name);
    let isDir = entry.isDirectory();
    let isRegular = entry.isFile();
    if (entry.isSymbolicLink()) {
      const st = statSync(full, { throwIfNoEntry: false });
      isDir = st?.isDirectory() === true;
      isRegular = st?.isFile() === true;
    }
    if (isDir) {
      if (DEFAULT_EXCLUDED_DIR_NAMES.has(entry.name) || entry.name === ".nudo") continue;
      const real = normalizeRealPathSafe(full);
      if (seenDirs.has(real)) continue;
      seenDirs.add(real);
      const nested = collectVerifyDirectory(full, cwd, out, seenDirs);
      if (nested.ioError !== undefined) return { found: found + nested.found, ioError: nested.ioError };
      found += nested.found;
      continue;
    }
    if (!isRegular) continue;
    if (isSidecarPath(full) || isDeclarationPath(full)) continue;
    if (!isNudoTargetPathWithToolchain(full)) continue;
    const abs = resolve(full);
    if (!out.has(abs)) {
      out.set(abs, abs);
      found++;
    }
  }
  return { found };
}

function resolveVerifyTargets(paths: readonly string[], cwd: string): ResolveVerifyTargetsResult {
  const targets = new Map<string, string>();
  const diagnostics: MigrateDiagnostic[] = [];
  const pathErrors: MigratePathError[] = [];
  const seenDirs = new Set<string>();
  for (const input of paths) {
    const resolved = resolveFromCwd(cwd, input);
    const shown = displayPath(resolved, cwd);
    const st = statEntry(resolved);
    if (st.error !== undefined) {
      pathErrors.push({
        code: st.code ?? MIGRATE_DIAG.pathNotTarget,
        path: shown,
        message:
          st.code === MIGRATE_DIAG.pathNotFound
            ? `Not found: ${shown}`
            : st.code === MIGRATE_DIAG.pathNotTarget
              ? `${st.error}: ${shown}`
              : `Cannot access ${shown}: ${st.error}`,
        suggestion:
          st.code === MIGRATE_DIAG.pathNotTarget
            ? "pass a .js/.mjs/.cjs/.ts/.mts/.cts file, or a .tsx/.jsx file backed by a supported project toolchain (Babel / Vite / esbuild / tsup / SWC), or a directory containing them"
            : "check the path and filesystem permissions, then retry.",
      });
      continue;
    }
    if (st.kind === "dir") {
      const real = normalizeRealPathSafe(resolved);
      if (!seenDirs.has(real)) {
        seenDirs.add(real);
        const collected = collectVerifyDirectory(resolved, cwd, targets, seenDirs);
        if (collected.ioError !== undefined) {
          diagnostics.push(
            errorDiagnostic(MIGRATE_DIAG.ioError, collected.ioError, {
              file: shown,
              suggestion: "check filesystem permissions and retry.",
            }),
          );
        }
        if (collected.found === 0 && collected.ioError === undefined) {
          pathErrors.push({
            code: MIGRATE_DIAG.pathEmptyDir,
            path: shown,
            message: `No analysis targets found under ${shown}`,
            suggestion:
              "pass a directory containing .js/.mjs/.cjs/.ts/.mts/.cts (or toolchain-backed .tsx/.jsx) analysis targets.",
          });
        }
      }
      continue;
    }
    if (isSidecarPath(resolved) || isDeclarationPath(resolved) || !isNudoTargetPathWithToolchain(resolved)) {
      pathErrors.push({
        code: MIGRATE_DIAG.pathNotTarget,
        path: shown,
        message: `Not an analysis target (need .js/.mjs/.cjs/.ts/.mts/.cts, or .tsx/.jsx with a supported project toolchain; not sidecar/decl): ${shown}`,
        suggestion:
          "pass a .js/.mjs/.cjs/.ts/.mts/.cts file, or a .tsx/.jsx file with a supported project toolchain, or a directory containing them.",
      });
      continue;
    }
    const abs = resolve(resolved);
    if (!targets.has(abs)) targets.set(abs, abs);
  }
  const sorted = [...targets.keys()].sort((a, b) =>
    displayPath(a, cwd).localeCompare(displayPath(b, cwd)),
  );
  return { targets: sorted, diagnostics, pathErrors };
}

export function verifyMigration(
  paths: readonly string[],
  opts: VerifyOptions = {},
): MigrateVerifyResult {
  const cwd = resolve(opts.cwd ?? process.cwd());
  const resolved = resolveVerifyTargets(paths, cwd);
  const targetDisplays = resolved.targets.map((abs) => displayPath(abs, cwd));
  const verification =
    resolved.targets.length === 0
      ? (() => {
          const v = runVerificationTargets([], opts, cwd);
          return { ...v, diagnostics: [...resolved.diagnostics, ...v.diagnostics] };
        })()
      : runVerificationTargets(resolved.targets, opts, cwd);
  if (resolved.targets.length > 0 && resolved.diagnostics.length > 0) {
    verification.diagnostics.unshift(...resolved.diagnostics);
    if (verification.diagnostics.some((d) => d.severity === "error")) {
      verification.status = "failed";
      verification.ok = false;
    }
  }
  const ok = resolved.pathErrors.length === 0 && verification.status === "passed";
  const options: MigrateVerifyOptionsRecord = {
    tests: opts.tests === true,
    ...(opts.dtsDir !== undefined ? { dtsDir: opts.dtsDir } : {}),
    ...(opts.baseline !== undefined ? { baseline: opts.baseline } : {}),
  };
  return {
    kind: "nudo-migrate-verify",
    version: MIGRATE_VERIFY_VERSION,
    tool: MIGRATE_TOOL_NAME,
    toolVersion: MIGRATE_TOOL_VERSION,
    ok,
    root: cwd,
    options,
    targets: targetDisplays,
    verification,
    diagnostics: verification.diagnostics,
    pathErrors: resolved.pathErrors,
  };
}

export function validateApplyVerifyOptions(opts: ApplyOptions): MigrateDiagnostic | null {
  const verifyDisabled = opts.verify === false;
  const hasExtra =
    opts.tests === true || opts.dtsDir !== undefined || opts.baseline !== undefined;
  if (verifyDisabled && hasExtra) {
    return errorDiagnostic(
      MIGRATE_DIAG.verifyOptions,
      "`--no-verify` cannot be combined with --tests, --dts, or --baseline.",
      { suggestion: "drop --no-verify, or remove the verification options." },
    );
  }
  if (opts.write !== true && hasExtra) {
    return errorDiagnostic(
      MIGRATE_DIAG.verifyOptions,
      "Verification options --tests/--dts/--baseline require --write (dry-run never writes or verifies targets).",
      { suggestion: "add --write, or drop the verification options." },
    );
  }
  if (opts.write !== true && opts.verify === true) {
    return errorDiagnostic(
      MIGRATE_DIAG.verifyOptions,
      "`--verify` requires --write; apply without --write is a read-only dry-run.",
      { suggestion: "add --write, or drop --verify." },
    );
  }
  return null;
}

import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyMigration,
  resolveNudoExecutable,
  verifyMigration,
  type MigrateApplyResult,
  type MigrateVerifyResult,
} from "../index.ts";
import { MIGRATE_DIAG } from "../types.ts";
import {
  createTempProject,
  runMigrateCli,
  type TempProject,
} from "./tmp-project.ts";

const temps: TempProject[] = [];

afterEach(() => {
  for (const t of temps.splice(0)) t.remove();
});

function makeProject(extra: Record<string, string> = {}, pkg: Record<string, unknown> = {}): TempProject {
  const project = createTempProject({
    "package.json": JSON.stringify({
      name: "verify-case",
      private: true,
      type: "module",
      ...pkg,
    }),
    "src/a.js": "export const a = 1;\n",
    ...extra,
  });
  temps.push(project);
  return project;
}

function makeTsProject(extra: Record<string, string> = {}, pkg: Record<string, unknown> = {}): TempProject {
  const project = createTempProject({
    "package.json": JSON.stringify({
      name: "verify-ts-case",
      private: true,
      type: "module",
      ...pkg,
    }),
    "src/a.ts": "export const a: number = 1;\n",
    ...extra,
  });
  temps.push(project);
  return project;
}

type StubEntry = {
  exitCode?: number;
  json?: unknown;
  stdout?: string;
  stderr?: string;
  byFile?: Record<string, StubEntry>;
  default?: StubEntry;
};

type StubScenario = {
  check?: StubEntry;
  test?: StubEntry;
  export?: StubEntry;
};

const STUB_SCRIPT = `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const command = args[0] ?? "";
const rest = args.slice(1);
const cwd = process.cwd();
appendFileSync(join(cwd, ".nudo-stub-calls.jsonl"), JSON.stringify({ command, args: rest, cwd }) + "\\n");
const defaults = {
  check: {
    exitCode: 0,
    json: {
      version: 1,
      file: rest[0] ?? "",
      ok: true,
      summary: { errors: 0, warnings: 0, infos: 0, functions: 0 },
      signatures: [],
      issues: []
    }
  },
  test: {
    exitCode: 0,
    json: {
      version: 1,
      file: rest[0] ?? "",
      ok: true,
      summary: { functions: 0, externalFunctions: 0, cases: 0, diagnostics: 0, errors: 0 },
      functions: [],
      diagnostics: [],
      assertions: { passed: 0, failed: 0, unchecked: 0 }
    }
  },
  export: {
    exitCode: 0,
    json: { format: "dts", dtsValidity: { ok: true, diagnostics: [] }, written: [] }
  }
};
const scenarioPath = join(cwd, ".nudo-stub.json");
const scenario = existsSync(scenarioPath) ? JSON.parse(readFileSync(scenarioPath, "utf8")) : {};
const target = rest[0] ?? "";
const base = scenario[command] ?? defaults[command] ?? {};
let entry = base;
if (base.byFile) {
  const key = Object.keys(base.byFile).find((k) => target === k || target.endsWith("/" + k));
  entry = key !== undefined ? base.byFile[key] : (base.default ?? {});
}
if (entry.stderr !== undefined) process.stderr.write(entry.stderr);
if (entry.stdout !== undefined) process.stdout.write(entry.stdout);
else if (entry.json !== undefined) process.stdout.write(JSON.stringify(entry.json, null, 2));
process.exit(entry.exitCode ?? 0);
`;

function installNudoStub(project: TempProject, scenario: StubScenario = {}): string {
  const stubPath = project.write(".nudo-stub.mjs", STUB_SCRIPT, 0o755);
  project.write(".nudo-stub.json", JSON.stringify(scenario, null, 2));
  return stubPath;
}

function readStubCalls(project: TempProject): Array<{ command: string; args: string[]; cwd: string }> {
  if (!project.exists(".nudo-stub-calls.jsonl")) return [];
  return project
    .read(".nudo-stub-calls.jsonl")
    .trim()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as { command: string; args: string[]; cwd: string });
}

function checkJson(issues: Array<Record<string, unknown>>, opts: { ok?: boolean; file?: string } = {}): Record<string, unknown> {
  const errors = issues.filter((i) => i.severity === "error").length;
  const warnings = issues.filter((i) => i.severity === "warning").length;
  const infos = issues.filter((i) => i.severity === "info").length;
  const ok = opts.ok ?? errors === 0;
  return {
    version: 1,
    file: opts.file ?? "src/a.js",
    ok,
    summary: { errors, warnings, infos, functions: 1 },
    signatures: [],
    issues,
  };
}

describe("migrate verify library", () => {
  it("verifies resolved analysis targets via nudo check and returns a stable envelope", () => {
    const project = makeProject({
      "src/a.d.ts": "export declare const ambient: number;\n",
      "src/a.nudo.js": "export default {};\n",
      "src/view.tsx": "export const view = 1;\n",
      "src/b.js": "export const b = 2;\n",
    });
    const stub = installNudoStub(project);
    const result = verifyMigration(["src"], { cwd: project.root, nudoBin: stub });
    expect(result.kind).toBe("nudo-migrate-verify");
    expect(result.version).toBe(1);
    expect(result.tool).toBe("nudo-migrate");
    expect(result.ok).toBe(true);
    expect(result.targets).toEqual(["src/a.js", "src/b.js"]);
    expect(Array.isArray(result.diagnostics)).toBe(true);
    expect(Array.isArray(result.pathErrors)).toBe(true);
    expect(result.verification.status).toBe("passed");
    expect(result.verification.check?.ok).toBe(true);
    expect(result.verification.check?.gateOk).toBe(true);
    expect(result.verification.check?.summary.errors).toBe(0);

    const calls = readStubCalls(project);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.command).toBe("check");
    expect(calls[0]!.args).toEqual(["src/a.js", "src/b.js", "--json"]);
    expect(resolve(calls[0]!.cwd)).toBe(resolve(project.root));
  });

  it("fails on nudo check issues and surfaces them in the verification result", () => {
    const project = makeProject();
    const stub = installNudoStub(project, {
      check: {
        exitCode: 1,
        json: checkJson(
          [
            {
              severity: "error",
              code: "nudo:constraint-violated",
              message: "a must be number",
              fn: "a",
              line: 1,
            },
          ],
          { ok: false },
        ),
      },
    });
    const result = verifyMigration(["src/a.js"], { cwd: project.root, nudoBin: stub });
    expect(result.ok).toBe(false);
    expect(result.verification.status).toBe("failed");
    expect(result.verification.check?.ok).toBe(false);
    expect(result.verification.check?.gateOk).toBe(false);
    expect(result.verification.check?.issues[0]?.code).toBe("nudo:constraint-violated");
    expect(result.diagnostics.some((d) => d.code === MIGRATE_DIAG.verifyFailed && d.severity === "error")).toBe(true);
  });

  it("aggregates declared test assertion failures per target with --tests", () => {
    const project = makeProject({ "src/b.js": "export const b = 2;\n" });
    const stub = installNudoStub(project, {
      test: {
        byFile: {
          "src/a.js": {
            exitCode: 0,
            json: {
              version: 1,
              ok: true,
              summary: { functions: 0, externalFunctions: 0, cases: 0, diagnostics: 0, errors: 0 },
              functions: [],
              diagnostics: [],
              assertions: { passed: 2, failed: 0, unchecked: 0 },
            },
          },
          "src/b.js": {
            exitCode: 1,
            json: {
              version: 1,
              ok: false,
              summary: { functions: 1, externalFunctions: 0, cases: 1, diagnostics: 1, errors: 1 },
              functions: [],
              diagnostics: [
                { severity: "error", code: "nudo:case-expected", message: "expected string, got 3" },
              ],
              assertions: { passed: 1, failed: 2, unchecked: 0 },
            },
          },
        },
      },
    });
    const result = verifyMigration(["src"], { cwd: project.root, nudoBin: stub, tests: true });
    expect(result.ok).toBe(false);
    expect(result.verification.tests?.ok).toBe(false);
    expect(result.verification.tests?.passed).toBe(3);
    expect(result.verification.tests?.failed).toBe(2);
    expect(result.verification.tests?.files).toHaveLength(2);
    expect(result.verification.tests?.files.find((f) => f.file === "src/b.js")?.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === MIGRATE_DIAG.verifyFailed)).toBe(true);
    const calls = readStubCalls(project);
    expect(calls.map((c) => c.command)).toEqual(["check", "test", "test"]);
    expect(calls[1]!.args).toEqual(["src/a.js", "--json"]);
    expect(calls[2]!.args).toEqual(["src/b.js", "--json"]);
  });

  it("gates dts validity per target with --dts", () => {
    const project = makeProject();
    const stub = installNudoStub(project, {
      export: {
        exitCode: 1,
        json: {
          file: "src/a.js",
          format: "dts",
          dtsAuthority: "nudo",
          dtsValidity: {
            ok: false,
            diagnostics: [
              { line: 1, column: 1, code: "TS2322", message: "Type 'string' is not assignable to type 'number'" },
            ],
          },
          written: [],
        },
      },
    });
    const result = verifyMigration(["src/a.js"], {
      cwd: project.root,
      nudoBin: stub,
      dtsDir: "types",
    });
    expect(result.ok).toBe(false);
    expect(result.verification.dts?.ok).toBe(false);
    expect(result.verification.dts?.outDir).toBe("types");
    const target = result.verification.dts?.targets[0];
    expect(target?.ok).toBe(false);
    expect(target?.dtsValidity?.ok).toBe(false);
    expect(target?.dtsValidity?.diagnostics[0]).toContain("TS2322");
    expect(result.diagnostics.some((d) => d.code === MIGRATE_DIAG.verifyFailed)).toBe(true);
    const exportCall = readStubCalls(project).find((c) => c.command === "export");
    expect(exportCall?.args).toEqual([
      "src/a.js",
      "--format",
      "dts",
      "--out",
      "types",
      "--dts-gate",
      "on",
      "--json",
    ]);
  });

  it("compares issue codes/counts against a baseline and allows only pre-existing errors", () => {
    const project = makeProject();
    const baseline = {
      version: 1,
      file: "src/a.ts",
      ok: false,
      summary: { errors: 1, warnings: 1, infos: 0, functions: 1 },
      signatures: [],
      issues: [
        { severity: "error", code: "nudo:existing", message: "pre-existing" },
        { severity: "warning", code: "nudo:removed-warning", message: "old warning" },
      ],
    };
    project.write("baseline.json", JSON.stringify(baseline));
    const stub = installNudoStub(project, {
      check: {
        exitCode: 1,
        json: checkJson(
          [
            { severity: "error", code: "nudo:existing", message: "pre-existing" },
            { severity: "warning", code: "nudo:new-warning", message: "new warning" },
            { severity: "info", code: "nudo:contract-entry-only", message: "entry only" },
          ],
          { ok: false },
        ),
      },
    });
    const result = verifyMigration(["src/a.js"], {
      cwd: project.root,
      nudoBin: stub,
      baseline: "baseline.json",
    });
    expect(result.ok).toBe(true);
    expect(result.verification.status).toBe("passed");
    expect(result.verification.check?.ok).toBe(false);
    expect(result.verification.check?.gateOk).toBe(true);
    expect(result.verification.baseline?.ok).toBe(true);
    const deltas = result.verification.baseline?.deltas ?? [];
    expect(deltas.find((d) => d.code === "nudo:existing")).toEqual({
      code: "nudo:existing",
      baseline: 1,
      current: 1,
      delta: 0,
    });
    expect(deltas.find((d) => d.code === "nudo:new-warning")).toEqual({
      code: "nudo:new-warning",
      baseline: 0,
      current: 1,
      delta: 1,
    });
    expect(deltas.find((d) => d.code === "nudo:removed-warning")).toEqual({
      code: "nudo:removed-warning",
      baseline: 1,
      current: 0,
      delta: -1,
    });
    expect(result.verification.baseline?.newCodes).toContain("nudo:new-warning");
    expect(result.verification.baseline?.resolvedCodes).toContain("nudo:removed-warning");

    // Adding a new error code still fails even with a baseline.
    project.write(".nudo-stub.json", JSON.stringify({
      check: {
        exitCode: 1,
        json: checkJson(
          [
            { severity: "error", code: "nudo:existing", message: "pre-existing" },
            { severity: "error", code: "nudo:brand-new", message: "regression" },
          ],
          { ok: false },
        ),
      },
    } satisfies StubScenario));
    const regressed = verifyMigration(["src/a.js"], {
      cwd: project.root,
      nudoBin: stub,
      baseline: "baseline.json",
    });
    expect(regressed.ok).toBe(false);
    expect(regressed.verification.baseline?.errorRegressions).toContain("nudo:brand-new");
    expect(regressed.diagnostics.some((d) => d.code === MIGRATE_DIAG.verifyFailed)).toBe(true);
  });

  it("reports a strict-config L2 annotation delta without overriding config", () => {
    const project = makeProject({}, { nudo: { check: { profile: "strict" } } });
    const before = project.read("package.json");
    const stub = installNudoStub(project, {
      check: {
        exitCode: 1,
        json: checkJson(
          [
            {
              severity: "error",
              code: "nudo:entry-may-throw",
              message: "a (export): may throw TypeError",
              fn: "a",
              line: 1,
            },
          ],
          { ok: false },
        ),
      },
    });
    const result = verifyMigration(["src/a.js"], { cwd: project.root, nudoBin: stub });
    expect(result.ok).toBe(false);
    expect(result.verification.l2?.strictConfig).toBe(true);
    expect(result.verification.l2?.entryThrows).toBe("error");
    expect(result.verification.l2?.current).toBe(1);
    const l2Diag = result.diagnostics.find((d) => d.code === MIGRATE_DIAG.l2AnnotationDelta);
    expect(l2Diag?.severity).toBe("warning");
    expect(l2Diag?.suggestion).toContain("nudo init");
    expect(l2Diag?.suggestion).toContain("--profile adoption");
    expect(project.read("package.json")).toBe(before);
  });

  it("fails with an actionable diagnostic when the nudo binary is missing", () => {
    const project = makeProject();
    const missing = join(project.root, "missing-nudo");
    const result = verifyMigration(["src/a.js"], { cwd: project.root, nudoBin: missing });
    expect(result.ok).toBe(false);
    expect(result.verification.status).toBe("failed");
    const diag = result.diagnostics.find((d) => d.code === MIGRATE_DIAG.verifyUnavailable);
    expect(diag?.message).toMatch(/NUDO_BIN|nudoBin/);
    expect(diag?.suggestion).toContain("NUDO_BIN");
    expect(diag?.suggestion).toContain("nudojs");

    const resolved = resolveNudoExecutable({
      cwd: project.root,
      nudoBin: missing,
    });
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) {
      expect(resolved.diagnostic.code).toBe(MIGRATE_DIAG.verifyUnavailable);
    }
  });

  it("reports path errors and rejects non-analysis targets", () => {
    const project = makeProject({ "src/view.tsx": "export const view = 1;\n" });
    const missing = verifyMigration(["does-not-exist.js"], { cwd: project.root });
    expect(missing.ok).toBe(false);
    expect(missing.pathErrors[0]?.code).toBe(MIGRATE_DIAG.pathNotFound);
    expect(missing.verification.status).toBe("failed");

    const nonTarget = verifyMigration(["src/view.tsx"], { cwd: project.root });
    expect(nonTarget.ok).toBe(false);
    expect(nonTarget.pathErrors[0]?.code).toBe(MIGRATE_DIAG.pathNotTarget);
  });

  it("admits Babel-configured .tsx/.jsx targets for explicit and directory verify", () => {
    const project = makeProject({
      "babel.config.json": JSON.stringify({ plugins: [] }),
      "src/view.tsx": "export const view = 1;\n",
      "src/widget.jsx": "export const widget = 1;\n",
    });
    const stub = installNudoStub(project);

    const byDir = verifyMigration(["src"], { cwd: project.root, nudoBin: stub });
    expect(byDir.pathErrors).toEqual([]);
    expect(byDir.ok).toBe(true);
    expect(byDir.targets).toEqual(["src/a.js", "src/view.tsx", "src/widget.jsx"]);

    const explicit = verifyMigration(["src/view.tsx", "src/widget.jsx"], {
      cwd: project.root,
      nudoBin: stub,
    });
    expect(explicit.pathErrors).toEqual([]);
    expect(explicit.ok).toBe(true);
    expect(explicit.targets).toEqual(["src/view.tsx", "src/widget.jsx"]);

    const checkArgs = readStubCalls(project)
      .filter((c) => c.command === "check")
      .map((c) => c.args);
    expect(checkArgs).toContainEqual(["src/a.js", "src/view.tsx", "src/widget.jsx", "--json"]);
    expect(checkArgs).toContainEqual(["src/view.tsx", "src/widget.jsx", "--json"]);
  });

  it("admits .tsx verify targets when Babel config is in package.json#babel", () => {
    const project = makeProject(
      { "src/view.tsx": "export const view = 1;\n" },
      { babel: { plugins: [] } },
    );
    const stub = installNudoStub(project);
    const result = verifyMigration(["src/view.tsx"], { cwd: project.root, nudoBin: stub });
    expect(result.pathErrors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.targets).toEqual(["src/view.tsx"]);
  });

  it("admits .tsx/.jsx verify targets for Vite and tsup toolchains (not only Babel)", () => {
    const toolchains: Array<{ name: string; config: Record<string, string> }> = [
      { name: "vite", config: { "vite.config.ts": "export default {};\n" } },
      { name: "tsup", config: { "tsup.config.ts": "export default {};\n" } },
    ];
    for (const toolchain of toolchains) {
      const project = makeProject({
        ...toolchain.config,
        "src/view.tsx": "export const view = 1;\n",
        "src/widget.jsx": "export const widget = 1;\n",
      });
      const stub = installNudoStub(project);

      const byDir = verifyMigration(["src"], { cwd: project.root, nudoBin: stub });
      expect(byDir.pathErrors, toolchain.name).toEqual([]);
      expect(byDir.ok, toolchain.name).toBe(true);
      expect(byDir.targets, toolchain.name).toEqual(["src/a.js", "src/view.tsx", "src/widget.jsx"]);

      const explicit = verifyMigration(["src/view.tsx", "src/widget.jsx"], {
        cwd: project.root,
        nudoBin: stub,
      });
      expect(explicit.pathErrors, toolchain.name).toEqual([]);
      expect(explicit.ok, toolchain.name).toBe(true);
      expect(explicit.targets, toolchain.name).toEqual(["src/view.tsx", "src/widget.jsx"]);

      const checkArgs = readStubCalls(project)
        .filter((c) => c.command === "check")
        .map((c) => c.args);
      expect(checkArgs, toolchain.name).toContainEqual(["src/a.js", "src/view.tsx", "src/widget.jsx", "--json"]);
      expect(checkArgs, toolchain.name).toContainEqual(["src/view.tsx", "src/widget.jsx", "--json"]);
    }
  });

  it("fails validation when verify options are combined with --no-verify or dry-run", () => {
    const project = makeTsProject();
    const noVerify = applyMigration(["src/a.ts"], {
      cwd: project.root,
      write: true,
      verify: false,
      tests: true,
    });
    expect(noVerify.ok).toBe(false);
    expect(noVerify.verification.status).toBe("skipped");
    expect(noVerify.verification.reason).toBe("verify-options");
    expect(noVerify.diagnostics.some((d) => d.code === MIGRATE_DIAG.verifyOptions)).toBe(true);
    expect(project.exists("src/a.js")).toBe(false);

    const dryRun = applyMigration(["src/a.ts"], {
      cwd: project.root,
      tests: true,
    });
    expect(dryRun.ok).toBe(false);
    expect(dryRun.diagnostics.some((d) => d.code === MIGRATE_DIAG.verifyOptions)).toBe(true);
  });

  it("rolls back writes, backups, and --out trees when post-write verification fails", () => {
    const failingProject = makeTsProject();
    const failingStub = installNudoStub(failingProject, {
      check: {
        exitCode: 1,
        json: checkJson(
          [{ severity: "error", code: "nudo:entry-may-throw", message: "may throw" }],
          { ok: false },
        ),
      },
    });
    const failed = applyMigration(["src/a.ts"], {
      cwd: failingProject.root,
      write: true,
      nudoBin: failingStub,
      verify: true,
    });
    expect(failed.ok).toBe(false);
    expect(failed.verification.status).toBe("failed");
    expect(failed.files.every((f) => f.status === "failed" && !f.written)).toBe(true);
    expect(failingProject.exists("src/a.js")).toBe(false);
    expect(failed.diagnostics.some((d) => d.code === MIGRATE_DIAG.verifyFailed)).toBe(true);

    // --out tree rollback removes newly created files and directories.
    const outProject = makeTsProject();
    const outStub = installNudoStub(outProject, {
      check: {
        exitCode: 1,
        json: checkJson([{ severity: "error", code: "nudo:bad", message: "bad" }], { ok: false }),
      },
    });
    const outFailed = applyMigration(["src/a.ts"], {
      cwd: outProject.root,
      write: true,
      outDir: "dist",
      nudoBin: outStub,
    });
    expect(outFailed.ok).toBe(false);
    expect(outFailed.verification.status).toBe("failed");
    expect(outProject.exists("dist/src/a.js")).toBe(false);
    expect(outProject.exists("dist")).toBe(false);

    // Existing target + backup are restored and the backup is removed.
    const backupProject = makeTsProject({ "src/a.js": "export const a = 'old';\n" });
    const backupStub = installNudoStub(backupProject, {
      check: {
        exitCode: 1,
        json: checkJson([{ severity: "error", code: "nudo:bad", message: "bad" }], { ok: false }),
      },
    });
    const backupFailed = applyMigration(["src/a.ts"], {
      cwd: backupProject.root,
      write: true,
      backup: true,
      force: true,
      nudoBin: backupStub,
    });
    expect(backupFailed.ok).toBe(false);
    expect(backupProject.read("src/a.js")).toBe("export const a = 'old';\n");
    expect(backupProject.exists("src/a.js.bak")).toBe(false);
    expect(backupProject.exists("src/a.js.1.bak")).toBe(false);
  });
});

describe("nudo-migrate verify CLI", () => {
  it("runs verify with JSON envelope and exit codes through NUDO_BIN", () => {
    const project = makeProject();
    const stub = installNudoStub(project);
    const okRun = runMigrateCli(["verify", "src", "--json"], project.root, { NUDO_BIN: stub });
    expect(okRun.status).toBe(0);
    const okJson = JSON.parse(okRun.stdout) as MigrateVerifyResult;
    expect(okJson.kind).toBe("nudo-migrate-verify");
    expect(okJson.version).toBe(1);
    expect(okJson.ok).toBe(true);
    expect(okJson.targets).toEqual(["src/a.js"]);
    expect(okJson.verification.status).toBe("passed");
    expect(Array.isArray(okJson.diagnostics)).toBe(true);
    expect(Array.isArray(okJson.pathErrors)).toBe(true);

    project.write(".nudo-stub.json", JSON.stringify({
      check: {
        exitCode: 1,
        json: checkJson(
          [{ severity: "error", code: "nudo:bad", message: "bad" }],
          { ok: false },
        ),
      },
    } satisfies StubScenario));
    const badRun = runMigrateCli(["verify", "src/a.js", "--json"], project.root, { NUDO_BIN: stub });
    expect(badRun.status).toBe(1);
    const badJson = JSON.parse(badRun.stdout) as MigrateVerifyResult;
    expect(badJson.ok).toBe(false);
    expect(badJson.verification.status).toBe("failed");
    expect(badJson.verification.check?.issues[0]?.code).toBe("nudo:bad");
    expect(badJson.diagnostics.some((d) => d.code === MIGRATE_DIAG.verifyFailed)).toBe(true);
  });

  it("reports missing nudo as actionable JSON with exit 1", () => {
    const project = makeProject();
    const missing = join(project.root, "missing-nudo");
    const run = runMigrateCli(["verify", "src/a.js", "--json"], project.root, { NUDO_BIN: missing });
    expect(run.status).toBe(1);
    const json = JSON.parse(run.stdout) as MigrateVerifyResult;
    expect(json.ok).toBe(false);
    expect(json.verification.status).toBe("failed");
    const diag = json.diagnostics.find((d) => d.code === MIGRATE_DIAG.verifyUnavailable);
    expect(diag?.message).toContain("NUDO_BIN");
    expect(diag?.suggestion).toContain("NUDO_BIN");
  });

  it("applies with default verification rollback and --no-verify skip", () => {
    const project = makeTsProject();
    const stub = installNudoStub(project, {
      check: {
        exitCode: 1,
        json: checkJson(
          [{ severity: "error", code: "nudo:entry-may-throw", message: "may throw" }],
          { ok: false },
        ),
      },
    });
    const failedRun = runMigrateCli(["apply", "src", "--write", "--json"], project.root, {
      NUDO_BIN: stub,
    });
    expect(failedRun.status).toBe(1);
    const failed = JSON.parse(failedRun.stdout) as MigrateApplyResult;
    expect(failed.kind).toBe("nudo-migrate-apply");
    expect(failed.ok).toBe(false);
    expect(failed.verification.status).toBe("failed");
    expect(failed.files[0]!.status).toBe("failed");
    expect(failed.files[0]!.written).toBe(false);
    expect(failed.diagnostics.some((d) => d.code === MIGRATE_DIAG.verifyFailed)).toBe(true);
    expect(project.exists("src/a.js")).toBe(false);

    const skippedRun = runMigrateCli(
      ["apply", "src", "--write", "--no-verify", "--json"],
      project.root,
      { NUDO_BIN: stub },
    );
    expect(skippedRun.status).toBe(0);
    const skipped = JSON.parse(skippedRun.stdout) as MigrateApplyResult;
    expect(skipped.ok).toBe(true);
    expect(skipped.verification.status).toBe("skipped");
    expect(skipped.verification.reason).toBe("--no-verify");
    expect(skipped.verification.check).toBeNull();
    expect(project.exists("src/a.js")).toBe(true);
    expect(readStubCalls(project).filter((c) => c.command === "check")).toHaveLength(1);
  });

  it("applies with --write and runs check, tests, and dts gate by default flags", () => {
    const project = makeTsProject();
    const stub = installNudoStub(project);
    const run = runMigrateCli(
      ["apply", "src", "--write", "--tests", "--dts", "types", "--json"],
      project.root,
      { NUDO_BIN: stub },
    );
    expect(run.status).toBe(0);
    const json = JSON.parse(run.stdout) as MigrateApplyResult;
    expect(json.ok).toBe(true);
    expect(json.verification.status).toBe("passed");
    expect(json.verification.check?.ok).toBe(true);
    expect(json.verification.tests?.ok).toBe(true);
    expect(json.verification.dts?.ok).toBe(true);
    expect(json.options.tests).toBe(true);
    expect(json.options.dtsDir).toBe("types");
    const calls = readStubCalls(project);
    expect(calls.map((c) => c.command)).toEqual(["check", "test", "export"]);
  });

  it("smoke-verifies through the workspace nudo CLI when available", () => {
    const project = makeProject();
    const run = runMigrateCli(["verify", "src/a.js", "--json"], project.root, {
      NUDO_BIN: undefined,
    });
    expect(run.status).toBe(0);
    const json = JSON.parse(run.stdout) as MigrateVerifyResult;
    expect(json.ok).toBe(true);
    expect(json.verification.check?.ok).toBe(true);
  }, 20000);
});

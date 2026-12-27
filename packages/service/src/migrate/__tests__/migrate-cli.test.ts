import { afterEach, describe, expect, it } from "vitest";
import { MIGRATE_DIAG } from "../types.ts";
import { createTempProject, runMigrateCli, type TempProject } from "./tmp-project.ts";

const temps: TempProject[] = [];

afterEach(() => {
  for (const t of temps.splice(0)) t.remove();
});

function makeProject(extra: Record<string, string> = {}): TempProject {
  const project = createTempProject({
    "package.json": JSON.stringify({ name: "cli-case", private: true, type: "module" }),
    "src/a.ts": "export const a: number = 1;\n",
    "src/b.ts": "export const b: number = 2;\n",
    ...extra,
  });
  temps.push(project);
  return project;
}

describe("nudo-migrate CLI", () => {
  it("plans read-only with a stable JSON envelope", () => {
    const project = makeProject();
    const run = runMigrateCli(["plan", "src", "--json"], project.root);
    expect(run.status).toBe(0);
    const json = JSON.parse(run.stdout) as Record<string, unknown>;
    expect(json.kind).toBe("nudo-migrate-plan");
    expect(json.version).toBe(1);
    expect(json.tool).toBe("nudo-migrate");
    expect(json.ok).toBe(true);
    expect(Array.isArray(json.files)).toBe(true);
    expect((json.files as unknown[]).length).toBe(2);
    expect(project.exists("src/a.js")).toBe(false);
    expect(project.exists("src/b.js")).toBe(false);
  });

  it("writes plan.json then applies it; a second apply is unchanged", () => {
    const project = makeProject();
    const planRun = runMigrateCli(["plan", "src", "--out", "plan.json", "--json"], project.root);
    expect(planRun.status).toBe(0);
    expect(project.exists("plan.json")).toBe(true);
    expect(project.exists("src/a.js")).toBe(false);

    const applyRun = runMigrateCli(["apply", "plan.json", "--write", "--no-verify", "--json"], project.root);
    expect(applyRun.status).toBe(0);
    const applied = JSON.parse(applyRun.stdout) as {
      kind: string;
      ok: boolean;
      mode: string;
      summary: { written: number };
    };
    expect(applied.kind).toBe("nudo-migrate-apply");
    expect(applied.mode).toBe("write");
    expect(applied.ok).toBe(true);
    expect(applied.summary.written).toBe(2);
    expect(project.exists("src/a.js")).toBe(true);

    const rerun = runMigrateCli(["apply", "src", "--write", "--no-verify", "--json"], project.root);
    expect(rerun.status).toBe(0);
    const rerunJson = JSON.parse(rerun.stdout) as { summary: { written: number; unchanged: number } };
    expect(rerunJson.summary.written).toBe(0);
    expect(rerunJson.summary.unchanged).toBe(2);
  });

  it("applies dry-run by default with diffs and no disk writes", () => {
    const project = makeProject();
    const run = runMigrateCli(["apply", "src/a.ts"], project.root);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("dry-run");
    expect(run.stdout).toContain("planned");
    expect(run.stdout).toContain("--- a/src/a.js");
    expect(project.exists("src/a.js")).toBe(false);

    const jsonRun = runMigrateCli(["apply", "src/a.ts", "--json"], project.root);
    expect(jsonRun.status).toBe(0);
    const json = JSON.parse(jsonRun.stdout) as {
      ok: boolean;
      mode: string;
      files: Array<{ status: string; written: boolean }>;
    };
    expect(json.ok).toBe(true);
    expect(json.mode).toBe("dry-run");
    expect(json.files[0]!.status).toBe("planned");
    expect(json.files[0]!.written).toBe(false);
    expect(project.exists("src/a.js")).toBe(false);
  });

  it("blocks unsupported constructs and missing paths with exit 1 JSON envelopes", () => {
    const project = makeProject({
      "src/bad.ts": "function dec(target: unknown): void { void target; }\n@dec\nexport class Bad {}\n",
    });
    const run = runMigrateCli(["apply", "src", "--write", "--no-verify", "--json"], project.root);
    expect(run.status).toBe(1);
    const json = JSON.parse(run.stdout) as {
      ok: boolean;
      summary: { reject: number; written: number };
      files: Array<{ status: string }>;
    };
    expect(json.ok).toBe(false);
    expect(json.summary.reject).toBe(1);
    expect(json.summary.written).toBe(0);
    expect(json.files.every((f) => f.status === "blocked" || f.status === "unchanged")).toBe(true);
    expect(project.exists("src/a.js")).toBe(false);
    expect(project.exists("src/bad.js")).toBe(false);

    const missing = runMigrateCli(["plan", "does-not-exist.ts", "--json"], project.root);
    expect(missing.status).toBe(1);
    const missingJson = JSON.parse(missing.stdout) as {
      ok: boolean;
      pathErrors: Array<{ code: string }>;
    };
    expect(missingJson.ok).toBe(false);
    expect(missingJson.pathErrors[0]!.code).toBe(MIGRATE_DIAG.pathNotFound);
  });

  it("reports malformed plan files with exit 1 and a stable apply envelope", () => {
    const project = makeProject();
    project.write("broken.json", "{not json");
    const run = runMigrateCli(["apply", "broken.json", "--json"], project.root);
    expect(run.status).toBe(1);
    const json = JSON.parse(run.stdout) as {
      kind: string;
      ok: boolean;
      diagnostics: Array<{ code: string }>;
    };
    expect(json.kind).toBe("nudo-migrate-apply");
    expect(json.ok).toBe(false);
    expect(json.diagnostics.some((d) => d.code === MIGRATE_DIAG.planInvalid)).toBe(true);
  });
});

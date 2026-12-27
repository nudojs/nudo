import {
  chmodSync,
  lstatSync,
  readdirSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyMigration, loadPlanFile, planMigration } from "../index.ts";
import { MIGRATE_DIAG, type MigratePlan } from "../types.ts";
import { createTempProject, type TempProject } from "./tmp-project.ts";

const temps: TempProject[] = [];

afterEach(() => {
  for (const t of temps.splice(0)) t.remove();
});

function makeProject(extra: Record<string, string> = {}): TempProject {
  const project = createTempProject({
    "package.json": JSON.stringify({ name: "write-case", private: true, type: "module" }),
    "src/a.ts": "export const a: number = 1;\n",
    "src/b.ts": "export const b: number = 2;\n",
    ...extra,
  });
  temps.push(project);
  return project;
}

function filesIn(project: TempProject, rel: string): string[] {
  return readdirSync(project.abs(rel)).sort();
}

describe("migrate safe write guarantees", () => {
  it("creates targets with marker after shebang, preserves mode, and never deletes sources", () => {
    const pkg = JSON.stringify({ name: "write-case", private: true, type: "module" });
    const project = makeProject({
      "package.json": pkg,
      "src/cli.ts": "#!/usr/bin/env node\nexport const cli: number = 1;\n",
      "src/types.d.ts": "export declare const ambient: number;\n",
    });
    chmodSync(project.abs("src/cli.ts"), 0o755);

    const result = applyMigration(["src/cli.ts"], { cwd: project.root, write: true, verify: false });
    expect(result.ok).toBe(true);
    expect(result.summary.written).toBe(1);
    expect(project.exists("src/cli.js")).toBe(true);
    expect(project.exists("src/cli.ts")).toBe(true);
    expect(project.exists("src/types.d.ts")).toBe(true);
    expect(project.read("package.json")).toBe(pkg);
    expect(statSync(project.abs("src/cli.js")).mode & 0o777).toBe(0o755);

    const js = project.read("src/cli.js");
    const lines = js.split("\n");
    expect(lines[0]).toBe("#!/usr/bin/env node");
    expect(lines[1]).toMatch(/^\/\/ @nudo-migrate: generated from cli\.ts; source-sha256=[0-9a-f]{64}; tool=/);
    expect(filesIn(project, "src")).toEqual(["a.ts", "b.ts", "cli.js", "cli.ts", "types.d.ts"]);
  });

  it("refuses user-owned targets unless backup or force, with .bak naming", () => {
    const project = makeProject({ "src/a.js": "export const handwritten = true;\n" });
    const plan = planMigration(["src/a.ts"], { cwd: project.root });
    expect(plan.ok).toBe(false);
    expect(plan.files[0]!.action).toBe("reject");
    expect(plan.files[0]!.targetState).toBe("user-owned");
    expect(plan.files[0]!.diagnostics.some((d) => d.code === MIGRATE_DIAG.targetUserOwned)).toBe(true);

    const blocked = applyMigration(["src/a.ts"], { cwd: project.root, write: true, verify: false });
    expect(blocked.ok).toBe(false);
    expect(project.read("src/a.js")).toBe("export const handwritten = true;\n");
    expect(project.exists("src/a.js.bak")).toBe(false);

    const backedUp = applyMigration(["src/a.ts"], { cwd: project.root, write: true, verify: false, backup: true });
    expect(backedUp.ok).toBe(true);
    expect(backedUp.summary.written).toBe(1);
    expect(backedUp.summary.backedUp).toBe(1);
    expect(backedUp.files[0]!.backupPath).toBe("src/a.js.bak");
    expect(project.read("src/a.js.bak")).toBe("export const handwritten = true;\n");
    expect(project.read("src/a.js")).toContain("export const a = 1;");

    const forcedProject = makeProject({ "src/a.js": "export const handwritten = true;\n" });
    const forced = applyMigration(["src/a.ts"], { cwd: forcedProject.root, write: true, verify: false, force: true });
    expect(forced.ok).toBe(true);
    expect(forcedProject.read("src/a.js")).toContain("export const a = 1;");
    expect(forcedProject.exists("src/a.js.bak")).toBe(false);
  });

  it("refuses edited generated targets and edited sources unless force or backup; second backup is .1.bak", () => {
    const project = makeProject();
    expect(applyMigration(["src/a.ts"], { cwd: project.root, write: true, verify: false }).ok).toBe(true);

    // User edits generated target.
    const edited = `${project.read("src/a.js")}// user edit\n`;
    project.write("src/a.js", edited);
    const modifiedPlan = planMigration(["src/a.ts"], { cwd: project.root });
    expect(modifiedPlan.ok).toBe(false);
    expect(modifiedPlan.files[0]!.targetState).toBe("generated-modified");
    expect(modifiedPlan.files[0]!.diagnostics.some((d) => d.code === MIGRATE_DIAG.targetModified)).toBe(true);
    expect(applyMigration(["src/a.ts"], { cwd: project.root, write: true, verify: false }).ok).toBe(false);
    expect(project.read("src/a.js")).toBe(edited);

    const firstBackup = applyMigration(["src/a.ts"], { cwd: project.root, write: true, verify: false, backup: true });
    expect(firstBackup.ok).toBe(true);
    expect(firstBackup.files[0]!.backupPath).toBe("src/a.js.bak");
    expect(project.read("src/a.js.bak")).toBe(edited);

    // Edit again; existing .bak forces the next backup to .1.bak.
    const editedAgain = `${project.read("src/a.js")}// second edit\n`;
    project.write("src/a.js", editedAgain);
    const secondBackup = applyMigration(["src/a.ts"], { cwd: project.root, write: true, verify: false, backup: true });
    expect(secondBackup.ok).toBe(true);
    expect(secondBackup.files[0]!.backupPath).toBe("src/a.js.1.bak");
    expect(project.read("src/a.js.1.bak")).toBe(editedAgain);

    // Source edited after generation.
    const staleProject = makeProject();
    expect(applyMigration(["src/a.ts"], { cwd: staleProject.root, write: true, verify: false }).ok).toBe(true);
    staleProject.write("src/a.ts", "export const a: number = 99;\n");
    const stalePlan = planMigration(["src/a.ts"], { cwd: staleProject.root });
    expect(stalePlan.ok).toBe(false);
    expect(stalePlan.files[0]!.targetState).toBe("generated-stale");
    expect(stalePlan.files[0]!.diagnostics.some((d) => d.code === MIGRATE_DIAG.targetStaleSource)).toBe(true);
    expect(applyMigration(["src/a.ts"], { cwd: staleProject.root, write: true, verify: false }).ok).toBe(false);
    expect(staleProject.read("src/a.js")).toContain("export const a = 1;");
    const staleBackup = applyMigration(["src/a.ts"], { cwd: staleProject.root, write: true, verify: false, backup: true });
    expect(staleBackup.ok).toBe(true);
    expect(staleBackup.files[0]!.backupPath).toBe("src/a.js.bak");
    expect(staleProject.read("src/a.js")).toContain("export const a = 99;");
  });

  it("refuses symlink targets unless force", () => {
    const project = makeProject({ "real.js": "export const real = true;\n" });
    symlinkSync("../real.js", project.abs("src/a.js"));

    const plan = planMigration(["src/a.ts"], { cwd: project.root });
    expect(plan.ok).toBe(false);
    expect(plan.files[0]!.targetState).toBe("symlink");
    expect(plan.files[0]!.diagnostics.some((d) => d.code === MIGRATE_DIAG.targetSymlink)).toBe(true);
    expect(applyMigration(["src/a.ts"], { cwd: project.root, write: true, verify: false }).ok).toBe(false);
    // --backup alone cannot replace a symlink (force is required).
    expect(applyMigration(["src/a.ts"], { cwd: project.root, write: true, verify: false, backup: true }).ok).toBe(false);
    expect(lstatSync(project.abs("src/a.js")).isSymbolicLink()).toBe(true);

    const forced = applyMigration(["src/a.ts"], { cwd: project.root, write: true, verify: false, force: true });
    expect(forced.ok).toBe(true);
    expect(lstatSync(project.abs("src/a.js")).isSymbolicLink()).toBe(false);
    expect(project.read("src/a.js")).toContain("export const a = 1;");
    expect(project.read("real.js")).toBe("export const real = true;\n");
  });

  it("blocks whole batches on any reject/conflict with zero writes", () => {
    const rejected = makeProject({
      "src/bad.ts": "function dec(target: unknown): void { void target; }\n@dec\nexport class Bad {}\n",
    });
    const result = applyMigration(["src"], { cwd: rejected.root, write: true, verify: false });
    expect(result.ok).toBe(false);
    expect(rejected.exists("src/a.js")).toBe(false);
    expect(rejected.exists("src/b.js")).toBe(false);
    expect(rejected.exists("src/bad.js")).toBe(false);

    const conflict = makeProject({ "src/b.js": "export const handwritten = 1;\n" });
    const conflictResult = applyMigration(["src"], { cwd: conflict.root, write: true, verify: false });
    expect(conflictResult.ok).toBe(false);
    expect(conflict.exists("src/a.js")).toBe(false);
    expect(conflict.read("src/b.js")).toBe("export const handwritten = 1;\n");
  });

  it("rolls back every write and backup on post-write failure", () => {
    const project = makeProject();
    const hookFailure = applyMigration(["src"], {
      cwd: project.root,
      write: true, verify: false,
      afterWrite: () => {
        throw new Error("simulated verify failure");
      },
    });
    expect(hookFailure.ok).toBe(false);
    expect(hookFailure.diagnostics.some((d) => d.code === MIGRATE_DIAG.postWriteFailure)).toBe(true);
    expect(project.exists("src/a.js")).toBe(false);
    expect(project.exists("src/b.js")).toBe(false);

    const existing = makeProject({
      "src/a.js": "export const a = 'old-a';\n",
      "src/b.js": "export const b = 'old-b';\n",
    });
    const existingFailure = applyMigration(["src"], {
      cwd: existing.root,
      write: true, verify: false,
      backup: true,
      afterWrite: () => {
        throw new Error("simulated verify failure");
      },
    });
    expect(existingFailure.ok).toBe(false);
    expect(existing.read("src/a.js")).toBe("export const a = 'old-a';\n");
    expect(existing.read("src/b.js")).toBe("export const b = 'old-b';\n");
    expect(filesIn(existing, "src")).toEqual(["a.js", "a.ts", "b.js", "b.ts"]);
  });

  it("validates source and target hashes when applying a plan (TOCTOU)", () => {
    const sourceChanged = makeProject();
    const plan = JSON.parse(
      JSON.stringify(planMigration(["src/a.ts"], { cwd: sourceChanged.root })),
    ) as MigratePlan;
    sourceChanged.write("src/a.ts", "export const a: number = 123;\n");
    const changedResult = applyMigration(plan, { cwd: sourceChanged.root, write: true, verify: false });
    expect(changedResult.ok).toBe(false);
    expect(changedResult.diagnostics.some((d) => d.code === MIGRATE_DIAG.sourceChanged)).toBe(true);
    expect(sourceChanged.exists("src/a.js")).toBe(false);

    const targetChanged = makeProject();
    const targetPlan = JSON.parse(
      JSON.stringify(planMigration(["src/a.ts"], { cwd: targetChanged.root })),
    ) as MigratePlan;
    targetChanged.write("src/a.js", "export const tampered = true;\n");
    const tamperedResult = applyMigration(targetPlan, { cwd: targetChanged.root, write: true, verify: false });
    expect(tamperedResult.ok).toBe(false);
    expect(tamperedResult.diagnostics.some((d) => d.code === MIGRATE_DIAG.targetChanged)).toBe(true);
    expect(targetChanged.read("src/a.js")).toBe("export const tampered = true;\n");

    const forced = applyMigration(targetPlan, { cwd: targetChanged.root, write: true, verify: false, force: true });
    expect(forced.ok).toBe(true);
    expect(targetChanged.read("src/a.js")).toContain("export const a = 1;");
  });

  it("mirrors --out outputs, reloads plan files, and rejects malformed plan files", () => {
    const project = makeProject();
    const plan = planMigration(["src/a.ts"], { cwd: project.root, outDir: "dist" });
    expect(plan.ok).toBe(true);
    expect(plan.files[0]!.target).toBe("dist/src/a.js");
    expect(plan.options.outDir).toBe("dist");

    const applied = applyMigration(plan, { cwd: project.root, write: true, verify: false });
    expect(applied.ok).toBe(true);
    expect(project.exists("dist/src/a.js")).toBe(true);
    expect(project.exists("src/a.js")).toBe(false);
    expect(project.exists("src/a.ts")).toBe(true);
    expect(project.read("dist/src/a.js")).toContain("generated from ../../src/a.ts;");
    expect(applyMigration(plan, { cwd: project.root, write: true, verify: false }).summary.unchanged).toBe(1);

    const planFileContent = JSON.stringify(plan);
    project.write("plan.json", planFileContent);
    const loaded = loadPlanFile("plan.json", project.root);
    expect(loaded.error).toBeUndefined();
    expect(loaded.plan?.kind).toBe("nudo-migrate-plan");

    project.write("bad.json", JSON.stringify({ kind: "something-else", version: 1, files: [] }));
    const bad = loadPlanFile("bad.json", project.root);
    expect(bad.error?.code).toBe(MIGRATE_DIAG.planInvalid);
    project.write("broken.json", "{not json");
    expect(loadPlanFile("broken.json", project.root).error?.code).toBe(MIGRATE_DIAG.planInvalid);
  });
});

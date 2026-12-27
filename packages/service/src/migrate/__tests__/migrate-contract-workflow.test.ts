/**
 * `nudo-migrate --contracts`: advisory contract draft/publish workflow
 * (steps, `.d.ts` from-dts preflight, suggested manifest entries, draft
 * materialization) without ever editing package.json or creating ambient
 * sidecars.
 */
import { afterEach, describe, expect, it } from "vitest";
import { applyMigration, draftMigrationContracts, planMigration } from "../index.ts";
import { createTempProject, runMigrateCli, type TempProject } from "./tmp-project.ts";

const temps: TempProject[] = [];

afterEach(() => {
  for (const t of temps.splice(0)) t.remove();
});

function makeProject(extra: Record<string, string> = {}): TempProject {
  const project = createTempProject({
    "package.json": JSON.stringify({ name: "contract-case", version: "1.0.0", type: "module" }),
    "src/a.ts": "export function add(a: number, b: number): number {\n  return a + b;\n}\n",
    "src/a.d.ts": "export declare function add(a: number, b: number): number;\n",
    ...extra,
  });
  temps.push(project);
  return project;
}

describe("nudo-migrate contract workflow", () => {
  it("omits contracts unless requested and reports steps/d.ts preflight/manifest when enabled", () => {
    const project = makeProject();
    const plain = planMigration(["src/a.ts"], { cwd: project.root });
    expect(plain.contracts).toBeUndefined();
    expect(plain.options.contracts).toBeUndefined();

    const plan = planMigration(["src/a.ts"], { cwd: project.root, contracts: true });
    expect(plan.options.contracts).toBe(true);
    const workflow = plan.contracts!;
    expect(workflow.templates).toEqual(["fn", "package"]);
    expect(workflow.steps).toHaveLength(1);
    expect(workflow.steps[0]).toMatchObject({
      source: "src/a.ts",
      target: "src/a.js",
      sidecar: "src/a.nudo.js",
      draft: "src/a.nudo.draft.js",
      subpath: "./src/a",
    });
    expect(workflow.steps[0]!.commands.draft).toBe("nudo contract --draft src/a.js --write");
    expect(workflow.steps[0]!.commands.lint).toBe("nudo contract --lint src/a.js");
    expect(workflow.steps[0]!.commands.emit).toBe("nudo contract --emit src/a.js --all");
    expect(workflow.steps[0]!.commands.coverage).toContain("--coverage src/a.js");
    expect(workflow.steps[0]!.commands.apiHash).toBe("nudo contract --api-hash src/a.nudo.js");
    expect(workflow.fromDts).toEqual([
      {
        declaration: "src/a.d.ts",
        target: "src/a.js",
        command: "nudo contract --from-dts src/a.d.ts --write",
      },
    ]);
    expect(workflow.publish.contracts).toEqual({ "./src/a": "src/a.nudo.js" });
    expect(workflow.publish.commands).toContain("nudo contract --lint src/a.js");
    expect(workflow.publish.commands.some((c) => c.includes("--api-hash"))).toBe(true);
    expect(workflow.publish.notes.join(" ")).toContain("never edits package.json");
    // advisory only: plan never writes package.json or any sidecar
    expect(project.read("package.json")).not.toContain("nudo");
    expect(project.exists("src/a.js")).toBe(false);
  });

  it("suggests root subpath for dist/index.js and quotes shell paths", () => {
    const project = makeProject({
      "dist/index.ts": "export const x: number = 1;\n",
      "dir with space/b.ts": "export const y: number = 2;\n",
    });
    const plan = planMigration(["dist/index.ts", "dir with space/b.ts"], {
      cwd: project.root,
      contracts: true,
    });
    const steps = plan.contracts!.steps;
    expect(steps.find((s) => s.target === "dist/index.js")!.subpath).toBe(".");
    const spaced = steps.find((s) => s.target === "dir with space/b.js")!;
    expect(spaced.commands.lint).toBe("nudo contract --lint 'dir with space/b.js'");
  });

  it("materializes reviewable draft sidecars on apply --write --contracts without promoting them", async () => {
    const project = makeProject();
    const pkgBefore = project.read("package.json");
    const applied = applyMigration(["src/a.ts"], {
      cwd: project.root,
      write: true,
      verify: false,
      contracts: true,
    });
    expect(applied.ok).toBe(true);
    expect(applied.contracts).toBeDefined();
    expect(applied.options.contracts).toBe(true);
    const drafts = await draftMigrationContracts(applied, project.root);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({
      target: "src/a.js",
      draft: "src/a.nudo.draft.js",
      status: "written",
    });
    expect(project.exists("src/a.js")).toBe(true);
    expect(project.exists("src/a.nudo.draft.js")).toBe(true);
    expect(project.read("src/a.nudo.draft.js")).toContain("// @nudo:draft");
    // never promotes the draft to an ambient sidecar and never edits package.json
    expect(project.exists("src/a.nudo.js")).toBe(false);
    expect(project.read("package.json")).toBe(pkgBefore);
  });

  it("CLI apply --write --contracts attaches drafts to the JSON envelope", () => {
    const project = makeProject();
    const pkgBefore = project.read("package.json");
    const run = runMigrateCli(
      ["apply", "src/a.ts", "--write", "--contracts", "--no-verify", "--json"],
      project.root,
    );
    expect(run.status, run.stderr).toBe(0);
    const doc = JSON.parse(run.stdout);
    expect(doc.contracts.steps).toHaveLength(1);
    expect(doc.contracts.drafts).toEqual([
      { target: "src/a.js", draft: "src/a.nudo.draft.js", status: "written" },
    ]);
    expect(project.exists("src/a.nudo.draft.js")).toBe(true);
    expect(project.read("package.json")).toBe(pkgBefore);
  });

  it("CLI plan --contracts includes the advisory workflow in the plan envelope", () => {
    const project = makeProject();
    const run = runMigrateCli(["plan", "src/a.ts", "--contracts", "--json"], project.root);
    expect(run.status, run.stderr).toBe(0);
    const doc = JSON.parse(run.stdout);
    expect(doc.options.contracts).toBe(true);
    expect(doc.contracts.steps[0].sidecar).toBe("src/a.nudo.js");
    expect(doc.contracts.fromDts[0].command).toBe(
      "nudo contract --from-dts src/a.d.ts --write",
    );
  });
});

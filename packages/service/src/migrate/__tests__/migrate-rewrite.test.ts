import { chmodSync, statSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parse as babelParse } from "@babel/parser";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyMigration, planMigration } from "../index.ts";
import { MIGRATE_DIAG } from "../types.ts";
import { copyFixture, createTempProject, type TempProject } from "./tmp-project.ts";

let project: TempProject;

beforeEach(() => {
  project = copyFixture("supported-basic");
});

afterEach(() => {
  project.remove();
});

function strictParse(code: string): void {
  babelParse(code, { sourceType: "unambiguous", plugins: [] });
}

async function importGenerated(rel: string): Promise<Record<string, any>> {
  const href = pathToFileURL(project.abs(rel)).href;
  return (await import(/* @vite-ignore */ href)) as Record<string, any>;
}

describe("migrate supported rewrite", () => {
  it("plans supported TypeScript constructs with specifier and re-export tables", () => {
    const plan = planMigration(["src"], { cwd: project.root });
    expect(plan.ok).toBe(true);
    expect(plan.kind).toBe("nudo-migrate-plan");
    expect(plan.version).toBe(1);
    expect(plan.files).toHaveLength(3);
    expect(plan.files.every((f) => f.action === "rewrite")).toBe(true);
    const main = plan.files.find((f) => f.source === "src/main.ts")!;
    expect(main.target).toBe("src/main.js");
    expect(main.specifiers).toEqual({
      "./helper": "./helper.js",
      "./types": "./types.js",
    });
    expect(main.typeOnlyReExports).toEqual([
      { source: "./types", name: "Shape", action: "elided" },
      { source: "./types", name: "VALUE", action: "kept" },
    ]);
    expect(main.sourceSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(main.outputSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(main.targetSha256).toBeNull();
    expect(main.targetState).toBe("absent");
  });

  it("writes strict JS targets preserving comments, directives, enums and src/shape", async () => {
    chmodSync(project.abs("src/main.ts"), 0o755);
    const result = applyMigration(["src"], { cwd: project.root, write: true, verify: false });
    expect(result.ok).toBe(true);
    expect(result.summary.written).toBe(3);
    expect(project.exists("src/main.js")).toBe(true);
    expect(project.exists("src/types.js")).toBe(true);
    expect(project.exists("src/helper.js")).toBe(true);
    // Sources are never deleted.
    expect(project.exists("src/main.ts")).toBe(true);
    expect(project.exists("src/helper.ts")).toBe(true);
    expect(project.exists("src/types.ts")).toBe(true);
    // Mode preserved from source.
    expect(statSync(project.abs("src/main.js")).mode & 0o777).toBe(0o755);

    const mainJs = project.read("src/main.js");
    const helperJs = project.read("src/helper.js");
    const typesJs = project.read("src/types.js");
    for (const code of [mainJs, helperJs, typesJs]) strictParse(code);

    // Marker after shebang on main.js; first line on non-shebang targets.
    const mainLines = mainJs.split("\n");
    expect(mainLines[0]).toBe("#!/usr/bin/env node");
    expect(mainLines[1]).toMatch(/^\/\/ @nudo-migrate: generated from main\.ts; source-sha256=[0-9a-f]{64}; tool=/);
    expect(helperJs.split("\n")[0]).toMatch(/^\/\/ @nudo-migrate: generated from helper\.ts; source-sha256=/);
    expect(typesJs.split("\n")[0]).toMatch(/^\/\/ @nudo-migrate: generated from types\.ts; source-sha256=/);

    // Comments and directives preserved; type-only declarations gone.
    expect(mainJs).toContain("// @nudo:pure");
    expect(helperJs).toContain("// @nudo:pure");
    expect(helperJs).toContain("// trailing comment");
    expect(typesJs).toContain("Kept block comment before type-only declarations.");
    expect(mainJs).not.toContain("LocalOnly");
    expect(mainJs).not.toContain("Shape } from");
    expect(helperJs).not.toContain("ambientHook");
    expect(helperJs).not.toContain(": number");
    expect(mainJs).not.toContain("./helper\"");
    expect(mainJs).toContain('from "./helper.js"');

    // Runtime semantics.
    const helper = await importGenerated("src/helper.js");
    expect(helper.add(1, 2)).toBe(3);
    expect(helper.overloaded("4")).toBe(4);
    expect(helper.overloaded(5)).toBe("5");
    expect(helper.pureAdd(2, 3)).toBe(5);
    expect(helper.keepComment).toBe(true);

    const types = await importGenerated("src/types.js");
    expect(types.VALUE).toBe(41);
    expect(types.Color.Red).toBe(0);
    expect(types.Color.Green).toBe(5);
    expect(types.Color.Blue).toBe(6);
    expect(types.Color.Extra).toBe(10);
    expect(types.Color[5]).toBe("Green");
    expect(types.Label.Default).toBe("default");
    expect(types.Label.Custom).toBe("custom");

    const main = await importGenerated("src/main.js");
    expect(main.VALUE).toBe(41);
    expect(main.describeShape({ area: () => 2 })).toBe(44);
    const derived = main.runDerived() as { name: string; count: number; total(): number };
    expect(derived.name).toBe("demo");
    expect(derived.total()).toBe(43);
    expect((main.callWithThis as (extra: number) => number).call({ n: 3 }, 4)).toBe(7);
    expect(main.metaOf()).toEqual({ name: "ok" });
    expect("LocalOnly" in main).toBe(false);
    expect("Shape" in main).toBe(false);
  });

  it("is idempotent: second apply skips unchanged generated targets", () => {
    const first = applyMigration(["src"], { cwd: project.root, write: true, verify: false });
    expect(first.ok).toBe(true);
    const before = project.read("src/main.js");
    const second = planMigration(["src"], { cwd: project.root });
    expect(second.ok).toBe(true);
    expect(second.files.every((f) => f.action === "skip")).toBe(true);
    const secondApply = applyMigration(["src"], { cwd: project.root, write: true, verify: false });
    expect(secondApply.ok).toBe(true);
    expect(secondApply.summary.written).toBe(0);
    expect(secondApply.summary.unchanged).toBe(3);
    expect(project.read("src/main.js")).toBe(before);
  });

  it("elides local type-only export specifiers while keeping value exports", async () => {
    project.write(
      "src/local.ts",
      [
        "interface Secret { value: string }",
        "const visible: number = 7;",
        "export { Secret, visible };",
        "",
      ].join("\n"),
    );
    const plan = planMigration(["src/local.ts"], { cwd: project.root });
    expect(plan.ok).toBe(true);
    const result = applyMigration(["src/local.ts"], { cwd: project.root, write: true, verify: false });
    expect(result.ok).toBe(true);
    const js = project.read("src/local.js");
    strictParse(js);
    expect(js).not.toContain("Secret");
    const mod = await importGenerated("src/local.js");
    expect(mod.visible).toBe(7);
    expect(Object.keys(mod)).toEqual(["visible"]);
  });

  it("reports report-only package import and unresolved specifier warnings", () => {
    project.write(
      "src/package-import.ts",
      [
        'import { ExternalThing } from "some-package";',
        "export function use(x: ExternalThing): void {",
        "  void x;",
        "}",
        "",
      ].join("\n"),
    );
    const pkgPlan = planMigration(["src/package-import.ts"], { cwd: project.root });
    expect(pkgPlan.ok).toBe(true);
    const pkgFile = pkgPlan.files[0]!;
    expect(pkgFile.action).toBe("rewrite");
    expect(pkgFile.diagnostics.some((d) => d.code === MIGRATE_DIAG.typeOnlyImportKept)).toBe(true);

    project.write("src/external.ts", "export const external: number = 1;\n");
    project.write("src/outside.ts", 'export { external } from "./external";\n');
    const outsidePlan = planMigration(["src/outside.ts"], { cwd: project.root });
    expect(outsidePlan.ok).toBe(true);
    const outside = outsidePlan.files.find((f) => f.source === "src/outside.ts")!;
    expect(outside.diagnostics.some((d) => d.code === MIGRATE_DIAG.specifierOutsideTarget)).toBe(true);
    expect(outside.specifiers).toEqual({});

    project.write("src/missing-import.ts", 'import { x } from "./missing";\nexport const y = x;\n');
    const missingPlan = planMigration(["src/missing-import.ts"], { cwd: project.root });
    expect(missingPlan.ok).toBe(true);
    const missing = missingPlan.files.find((f) => f.source === "src/missing-import.ts")!;
    expect(missing.diagnostics.some((d) => d.code === MIGRATE_DIAG.specifierUnresolved)).toBe(true);
    expect(missing.specifiers).toEqual({ "./missing": "./missing.js" });
  });

  it("rewrites explicit .ts specifiers and proves .js-mapped type-only re-exports", () => {
    const proj = createTempProject({
      "package.json": JSON.stringify({ name: "spec-case", private: true, type: "module" }),
      "src/types.ts": "export interface Shape { area(): number }\nexport const value: number = 3;\n",
      "src/helper.ts": "export function add(a: number, b: number): number { return a + b; }\n",
      "src/consumer.ts": [
        'import { add } from "./helper.ts";',
        'export { Shape } from "./types.js";',
        "export const sum: number = add(1, 2);",
        "",
      ].join("\n"),
    });
    try {
      const plan = planMigration(["src"], { cwd: proj.root });
      expect(plan.ok).toBe(true);
      const consumer = plan.files.find((f) => f.source === "src/consumer.ts")!;
      expect(consumer.specifiers).toEqual({ "./helper.ts": "./helper.js" });
      expect(consumer.typeOnlyReExports).toEqual([{ source: "./types.js", name: "Shape", action: "elided" }]);
      expect(applyMigration(["src"], { cwd: proj.root, write: true, verify: false }).ok).toBe(true);
      const js = proj.read("src/consumer.js");
      strictParse(js);
      expect(js).toContain('from "./helper.js"');
      expect(js).not.toContain("Shape");
      expect(js).not.toContain("./types");
    } finally {
      proj.remove();
    }
  });

  it("supports .mts/.cts targets with matching .mjs/.cjs extension mapping", async () => {
    const mts = createTempProject({
      "package.json": JSON.stringify({ name: "fmt", type: "module" }),
      "src/a.mts": "export const a: number = 1;\n",
      "src/b.cts": "const b: number = 2;\nmodule.exports = { b };\n",
    });
    try {
      const plan = planMigration(["src"], { cwd: mts.root });
      expect(plan.ok).toBe(true);
      const targets = plan.files.map((f) => f.target).sort();
      expect(targets).toEqual(["src/a.mjs", "src/b.cjs"]);
      const applied = applyMigration(["src"], { cwd: mts.root, write: true, verify: false });
      expect(applied.ok).toBe(true);
      strictParse(mts.read("src/a.mjs"));
      strictParse(mts.read("src/b.cjs"));
      const mod = await import(/* @vite-ignore */ pathToFileURL(mts.abs("src/a.mjs")).href);
      expect((mod as { a: number }).a).toBe(1);
    } finally {
      mts.remove();
    }
  });
});

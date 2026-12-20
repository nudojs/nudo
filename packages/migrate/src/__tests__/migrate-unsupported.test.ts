import { createRequire } from "node:module";
import { parse as babelParse } from "@babel/parser";
import { afterEach, describe, expect, it } from "vitest";
import { applyMigration, planMigration, runProductGate } from "../index.ts";
import { MIGRATE_DIAG } from "../types.ts";
import { copyFixture, createTempProject, type TempProject } from "./tmp-project.ts";

const temps: TempProject[] = [];

afterEach(() => {
  for (const t of temps.splice(0)) t.remove();
});

function makeModuleProject(extra: Record<string, string> = {}, moduleType: "module" | "commonjs" = "module"): TempProject {
  const project = createTempProject({
    "package.json": JSON.stringify({ name: "case", private: true, type: moduleType }),
    ...extra,
  });
  temps.push(project);
  return project;
}

describe("migrate unsupported construct matrix", () => {
  const cases: Array<{ name: string; source: string; code: string; moduleType?: "module" | "commonjs" }> = [
    {
      name: "decorator",
      source: "function dec(target: unknown): void { void target; }\n@dec\nexport class A {}\n",
      code: MIGRATE_DIAG.unsupportedDecorator,
    },
    {
      name: "class accessor",
      source: "export class A { accessor x: number = 1; }\n",
      code: MIGRATE_DIAG.unsupportedAccessor,
    },
    {
      name: "runtime namespace",
      source: "namespace N { export const a = 1; }\nexport const b = N.a;\n",
      code: MIGRATE_DIAG.unsupportedNamespace,
    },
    {
      name: "import equals",
      source: 'import fs = require("fs");\nexport const x = fs;\n',
      code: MIGRATE_DIAG.unsupportedImportEquals,
    },
    {
      name: "export equals",
      source: "const value = 1;\nexport = value;\n",
      code: MIGRATE_DIAG.unsupportedExportEquals,
    },
    {
      name: "export as namespace",
      source: "export as namespace Foo;\nexport const a = 1;\n",
      code: MIGRATE_DIAG.unsupportedExportEquals,
    },
    {
      name: "const enum",
      source: "export const enum E { A = 1 }\nexport const x = E.A;\n",
      code: MIGRATE_DIAG.unsupportedConstEnum,
    },
    {
      name: "directive on deleted declaration",
      source: "// @nudo:skip\ninterface Removed { a: string }\nexport const x = 1;\n",
      code: MIGRATE_DIAG.directivesDropped,
    },
    {
      name: "directive on type-only import",
      source: "// @nudo:mock\nimport type { X } from './types';\nexport const x = 1;\n",
      code: MIGRATE_DIAG.directivesDropped,
    },
    {
      name: "unresolved type-only re-export proof",
      source: 'export { Missing } from "./missing";\n',
      code: MIGRATE_DIAG.typeOnlyReexportUnresolved,
    },
    {
      name: "module format mismatch (ESM in CJS package)",
      source: "export const answer: number = 42;\n",
      code: MIGRATE_DIAG.moduleFormatMismatch,
      moduleType: "commonjs",
    },
    {
      name: "parse error",
      source: "export const x: = 1;\n",
      code: MIGRATE_DIAG.parseError,
    },
  ];

  it("rejects each unsupported construct with zero writes", () => {
    for (const c of cases) {
      const moduleType = c.moduleType ?? "module";
      const project = makeModuleProject({}, moduleType);
      project.write("src/case.ts", c.source);
      const plan = planMigration(["src/case.ts"], { cwd: project.root });
      expect(plan.ok, c.name).toBe(false);
      expect(plan.files, c.name).toHaveLength(1);
      const file = plan.files[0]!;
      expect(file.action, c.name).toBe("reject");
      expect(file.diagnostics.some((d) => d.code === c.code && d.severity === "error"), c.name).toBe(true);

      const result = applyMigration(["src/case.ts"], { cwd: project.root, write: true, verify: false });
      expect(result.ok, c.name).toBe(false);
      expect(project.exists("src/case.js"), c.name).toBe(false);
      expect(project.exists("src/case.mjs"), c.name).toBe(false);
      expect(project.exists("src/case.cjs"), c.name).toBe(false);
      expect(project.exists("src/case.ts"), c.name).toBe(true);
    }
  });

  it("rejects JSX fixtures and explicit .jsx paths without a supported toolchain", () => {
    const jsxFixture = copyFixture("unsupported-jsx");
    temps.push(jsxFixture);
    const plan = planMigration(["src"], { cwd: jsxFixture.root });
    expect(plan.ok).toBe(false);
    const tsx = plan.files.find((f) => f.source.endsWith("view.tsx"))!;
    expect(tsx.action).toBe("reject");
    expect(tsx.target).toBeNull();
    expect(tsx.diagnostics.some((d) => d.code === MIGRATE_DIAG.unsupportedJsx)).toBe(true);
    const applied = applyMigration(["src"], { cwd: jsxFixture.root, write: true, verify: false });
    expect(applied.ok).toBe(false);
    expect(jsxFixture.exists("src/view.js")).toBe(false);
    expect(jsxFixture.exists("src/view.jsx")).toBe(false);

    const jsxProject = makeModuleProject({ "src/widget.jsx": "export const x = <div/>;\n" });
    const jsxPlan = planMigration(["src/widget.jsx"], { cwd: jsxProject.root });
    expect(jsxPlan.ok).toBe(false);
    expect(jsxPlan.files[0]!.diagnostics.some((d) => d.code === MIGRATE_DIAG.unsupportedJsx)).toBe(true);

    // A supported toolchain admits .tsx rewriting to .jsx (added fixtures cover
    // the full rewrite); existing .jsx inputs are skipped non-blockingly.
    const babelJsxProject = makeModuleProject({
      "babel.config.json": JSON.stringify({ plugins: [] }),
      "src/view.tsx": "export const view = <div/>;\n",
    });
    const babelPlan = planMigration(["src/view.tsx"], { cwd: babelJsxProject.root });
    expect(babelPlan.ok).toBe(true);
    expect(babelPlan.files[0]!.action).toBe("rewrite");
    expect(babelPlan.files[0]!.target).toBe("src/view.jsx");
    const babelApplied = applyMigration(["src/view.tsx"], {
      cwd: babelJsxProject.root,
      write: true,
      verify: false,
    });
    expect(babelApplied.ok).toBe(true);
    expect(babelJsxProject.exists("src/view.jsx")).toBe(true);
    expect(babelJsxProject.exists("src/view.js")).toBe(false);
  });

  it("blocks the decorator fixture with zero writes", () => {
    const fixture = copyFixture("unsupported-decorator");
    temps.push(fixture);
    const plan = planMigration(["src"], { cwd: fixture.root });
    expect(plan.ok).toBe(false);
    expect(plan.files[0]!.diagnostics.some((d) => d.code === MIGRATE_DIAG.unsupportedDecorator)).toBe(true);
    const applied = applyMigration(["src"], { cwd: fixture.root, write: true, verify: false });
    expect(applied.ok).toBe(false);
    expect(fixture.exists("src/decorated.js")).toBe(false);
  });

  it("allows const enum only with the explicit flag and emits a runtime enum", async () => {
    const project = makeModuleProject({
      "src/e.ts": "export const enum E { A = 1, B = 2 }\nexport const value: number = E.B;\n",
    });
    const blocked = planMigration(["src/e.ts"], { cwd: project.root });
    expect(blocked.ok).toBe(false);
    expect(blocked.files[0]!.action).toBe("reject");

    const plan = planMigration(["src/e.ts"], { cwd: project.root, allowConstEnum: true });
    expect(plan.ok).toBe(true);
    const file = plan.files[0]!;
    expect(file.action).toBe("rewrite");
    expect(file.diagnostics.some((d) => d.code === MIGRATE_DIAG.constEnumAllowed && d.severity === "warning")).toBe(true);
    const applied = applyMigration(["src/e.ts"], { cwd: project.root, write: true, verify: false, allowConstEnum: true });
    expect(applied.ok).toBe(true);
    const code = project.read("src/e.js");
    babelParse(code, { sourceType: "unambiguous", plugins: [] });
    const mod = await import(/* @vite-ignore */ `file://${project.abs("src/e.js")}`);
    expect((mod as { E: { A: number; B: number } }).E.B).toBe(2);
    expect((mod as { value: number }).value).toBe(2);
  });

  it("supports CJS output in a commonjs package and rejects ESM mismatch", () => {
    const fixture = copyFixture("cjs-package");
    temps.push(fixture);
    const plan = planMigration(["src"], { cwd: fixture.root });
    expect(plan.ok).toBe(false);
    const mismatch = plan.files.find((f) => f.source === "src/esm-in-cjs.ts")!;
    expect(mismatch.action).toBe("reject");
    expect(mismatch.diagnostics.some((d) => d.code === MIGRATE_DIAG.moduleFormatMismatch)).toBe(true);
    const legacy = plan.files.find((f) => f.source === "src/legacy.ts")!;
    expect(legacy.action).toBe("rewrite");

    const legacyApply = applyMigration(["src/legacy.ts"], { cwd: fixture.root, write: true, verify: false });
    expect(legacyApply.ok).toBe(true);
    const req = createRequire(import.meta.url);
    const mod = req(fixture.abs("src/legacy.js")) as { answer: number };
    expect(mod.answer).toBe(42);
    expect(fixture.exists("src/esm-in-cjs.js")).toBe(false);
  });
});

describe("migrate report-only warnings and product gate", () => {
  it("reports sidecar, ts-ignore and no-target warnings", () => {
    const project = makeModuleProject({
      "src/a.ts": "// @ts-ignore\nexport const a: number = 1;\n",
      "src/contract.nudo.ts": "export const sidecar = 1;\n",
    });
    const plan = planMigration(["src"], { cwd: project.root });
    expect(plan.ok).toBe(true);
    expect(plan.diagnostics.some((d) => d.code === MIGRATE_DIAG.sidecarTs)).toBe(true);
    const a = plan.files.find((f) => f.source === "src/a.ts")!;
    expect(a.action).toBe("rewrite");
    expect(a.diagnostics.some((d) => d.code === MIGRATE_DIAG.tsIgnoreComment)).toBe(true);
    expect(plan.files.some((f) => f.source.includes(".nudo."))).toBe(false);

    project.write("src/types.d.ts", "export declare const x: number;\n");
    const emptyProject = makeModuleProject({
      "src/types.d.ts": "export declare const x: number;\n",
    });
    const declPlan = planMigration(["src/types.d.ts"], { cwd: emptyProject.root });
    expect(declPlan.ok).toBe(true);
    expect(declPlan.diagnostics.some((d) => d.code === MIGRATE_DIAG.declarationSkipped)).toBe(true);
    expect(declPlan.files).toHaveLength(0);
  });

  it("runs product gate on strict JS parse, directive counts and module format", () => {
    const project = makeModuleProject(
      {
        "cjs.js": "export const x = 1;\n",
      },
      "module",
    );
    const projectCjs = makeModuleProject({ "cjs.js": "export const x = 1;\n" }, "commonjs");
    const tsOutput = runProductGate({
      sourceDirectiveCount: 0,
      generatedCode: "const a: number = 1;\n",
      targetAbs: project.abs("out.js"),
      fileRel: "src/a.ts",
    });
    expect(tsOutput.ok).toBe(false);
    expect(tsOutput.diagnostics.some((d) => d.code === MIGRATE_DIAG.productSyntaxError)).toBe(true);

    const accessorOutput = runProductGate({
      sourceDirectiveCount: 0,
      generatedCode: "class A { accessor x = 1; }\n",
      targetAbs: project.abs("out.js"),
      fileRel: "src/a.ts",
    });
    expect(accessorOutput.ok).toBe(false);
    expect(accessorOutput.diagnostics.some((d) => d.code === MIGRATE_DIAG.productSyntaxError)).toBe(true);

    const directiveOutput = runProductGate({
      sourceDirectiveCount: 1,
      generatedCode: "export const a = 1;\n",
      targetAbs: project.abs("out.js"),
      fileRel: "src/a.ts",
    });
    expect(directiveOutput.ok).toBe(false);
    expect(directiveOutput.diagnostics.some((d) => d.code === MIGRATE_DIAG.directivesDropped)).toBe(true);

    const mismatch = runProductGate({
      sourceDirectiveCount: 0,
      generatedCode: "export const x = 1;\n",
      targetAbs: projectCjs.abs("cjs.js"),
      fileRel: "src/a.ts",
    });
    expect(mismatch.ok).toBe(false);
    expect(mismatch.diagnostics.some((d) => d.code === MIGRATE_DIAG.moduleFormatMismatch)).toBe(true);

    const cjsInEsm = runProductGate({
      sourceDirectiveCount: 0,
      generatedCode: 'const x = require("x");\nmodule.exports = x;\n',
      targetAbs: project.abs("out.js"),
      fileRel: "src/a.ts",
    });
    expect(cjsInEsm.ok).toBe(false);
    expect(cjsInEsm.diagnostics.some((d) => d.code === MIGRATE_DIAG.moduleFormatMismatch)).toBe(true);

    const jsxOk = runProductGate({
      sourceDirectiveCount: 0,
      generatedCode: "export function View() { return <div className=\"x\">{1 + 2}</div>; }\n",
      targetAbs: project.abs("out.jsx"),
      fileRel: "src/view.tsx",
    });
    expect(jsxOk.ok).toBe(true);

    const jsxInJsTarget = runProductGate({
      sourceDirectiveCount: 0,
      generatedCode: "export function View() { return <div />; }\n",
      targetAbs: project.abs("out.js"),
      fileRel: "src/view.tsx",
    });
    expect(jsxInJsTarget.ok).toBe(false);
    expect(jsxInJsTarget.diagnostics.some((d) => d.code === MIGRATE_DIAG.productSyntaxError)).toBe(true);

    const residualTsInJsx = runProductGate({
      sourceDirectiveCount: 0,
      generatedCode: "export const view: number = 1;\nexport const el = <div />;\n",
      targetAbs: project.abs("out.jsx"),
      fileRel: "src/view.tsx",
    });
    expect(residualTsInJsx.ok).toBe(false);
    expect(residualTsInJsx.diagnostics.some((d) => d.code === MIGRATE_DIAG.productSyntaxError)).toBe(true);

    const jsxDirectiveMismatch = runProductGate({
      sourceDirectiveCount: 1,
      generatedCode: "export function View() { return <div />; }\n",
      targetAbs: project.abs("out.jsx"),
      fileRel: "src/view.tsx",
    });
    expect(jsxDirectiveMismatch.ok).toBe(false);
    expect(jsxDirectiveMismatch.diagnostics.some((d) => d.code === MIGRATE_DIAG.directivesDropped)).toBe(true);
  });
});

/**
 * `nudo contract --coverage` — exported callable contract coverage report,
 * `--min-coverage` aggregate gate, JSON object face, path/usage errors, and
 * sidecar-load diagnostics.
 */
import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCliTsx, writeSrcTsconfig } from "./helpers/run-cli.ts";

const LIB = `export function covered(x) {
  return x + 1;
}
export function uncovered(x) {
  return x;
}
`;

const SIDECAR = `import { fn, number } from "@nudojs/core";
export const covered = fn({ x: number() }, number());
`;

function fixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "nudo-contract-coverage-"));
  writeSrcTsconfig(dir);
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "coverage-cli", type: "module", private: true }),
    "utf-8",
  );
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content, "utf-8");
  return dir;
}

describe("contract coverage CLI", () => {
  it("reports per-file and aggregate coverage and gates with --min-coverage", () => {
    const dir = fixture({ "lib.js": LIB, "lib.nudo.js": SIDECAR });
    try {
      const report = runCliTsx(["contract", "--coverage", "lib.js"], { cwd: dir });
      expect(report.status, report.stderr).toBe(0);
      expect(report.stdout).toContain("lib.js");
      expect(report.stdout).toContain("50%");
      expect(report.stdout).toContain("uncovered: uncovered");
      expect(report.stdout).toContain("contract coverage: 50% (1/2: 1 handwritten, 0 generated, 1 implicit)");

      const pass = runCliTsx(["contract", "--coverage", "--min-coverage", "50", "lib.js"], {
        cwd: dir,
      });
      expect(pass.status, pass.stderr).toBe(0);
      expect(pass.stdout).toContain("minimum 50%");

      const fail = runCliTsx(["contract", "--coverage", "--min-coverage", "60", "lib.js"], {
        cwd: dir,
      });
      expect(fail.status).toBe(1);
      expect(fail.stderr).toContain("below --min-coverage 60%");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);

  it("emits one JSON object with entries, threshold state, and path/usage failures", () => {
    const dir = fixture({ "lib.js": LIB, "lib.nudo.js": SIDECAR });
    try {
      const gated = runCliTsx(
        ["contract", "--coverage", "--min-coverage", "60", "--json", "lib.js"],
        { cwd: dir },
      );
      expect(gated.status).toBe(1);
      const doc = JSON.parse(gated.stdout);
      expect(doc.ok).toBe(false);
      expect(doc.minCoverage).toBe(60);
      expect(doc.total).toBe(2);
      expect(doc.covered).toBe(1);
      expect(doc.handwritten).toBe(1);
      expect(doc.generated).toBe(0);
      expect(doc.implicit).toBe(1);
      expect(doc.coverage).toBe(50);
      expect(doc.files).toHaveLength(1);
      expect(doc.files[0].file).toContain("lib.js");
      expect(doc.files[0].uncovered).toEqual(["uncovered"]);
      expect(doc.files[0].entries).toEqual(
        expect.arrayContaining([
          { name: "covered", fn: "covered", source: "handwritten", covered: true },
          { name: "uncovered", fn: "uncovered", source: "implicit", covered: false },
        ]),
      );

      const missing = runCliTsx(["contract", "--coverage", "--json", "missing.js"], { cwd: dir });
      expect(missing.status).toBe(1);
      const missingDoc = JSON.parse(missing.stdout);
      expect(missingDoc.ok).toBe(false);
      expect(missingDoc.pathErrors.length).toBeGreaterThan(0);
      expect(missingDoc.targetErrors.length).toBeGreaterThan(0);

      const noPaths = runCliTsx(["contract", "--coverage", "--json"], { cwd: dir });
      expect(noPaths.status).toBe(1);
      const noPathsDoc = JSON.parse(noPaths.stdout);
      expect(noPathsDoc.ok).toBe(false);
      expect(noPathsDoc.pathErrors[0].code).toBe("nudo:usage-error");

      const missingFlag = runCliTsx(["contract", "--min-coverage", "50", "lib.js"], { cwd: dir });
      expect(missingFlag.status).toBe(1);
      expect(missingFlag.stderr).toContain("--min-coverage requires --coverage");

      const badThreshold = runCliTsx(
        ["contract", "--coverage", "--min-coverage", "101", "lib.js"],
        { cwd: dir },
      );
      expect(badThreshold.status).toBe(1);
      expect(badThreshold.stderr).toContain("between 0 and 100");

      const conflict = runCliTsx(["contract", "--coverage", "--emit", "lib.js"], { cwd: dir });
      expect(conflict.status).toBe(1);
      expect(conflict.stderr).toContain("--coverage cannot be combined with --emit");

      const trustedConflict = runCliTsx(
        ["contract", "--coverage", "--trusted", "lib.js"],
        { cwd: dir },
      );
      expect(trustedConflict.status).toBe(1);
      expect(trustedConflict.stderr).toContain("--trusted");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);

  it("fails on sidecar load diagnostics and aggregates directory targets", () => {
    const dir = fixture({
      "a.js": "export function a(x) { return x; }\n",
      "a.nudo.js": "import { fn, number } from \"@nudojs/core\";\nexport const a = fn({ x: number() }, number());\n",
      "b.js": "export function b(x) { return x; }\n",
    });
    try {
      const aggregate = runCliTsx(
        ["contract", "--coverage", "--min-coverage", "50", "--json", "."],
        { cwd: dir },
      );
      expect(aggregate.status, aggregate.stderr).toBe(0);
      const doc = JSON.parse(aggregate.stdout);
      expect(doc.ok).toBe(true);
      expect(doc.total).toBe(2);
      expect(doc.covered).toBe(1);
      expect(doc.coverage).toBe(50);
      expect(doc.files.map((f: { file: string }) => f.file).sort()).toEqual(["a.js", "b.js"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const bad = fixture({
      "lib.js": "export function f(x) { return x; }\n",
      "lib.nudo.js": "export const f = fn({ x: ;\n",
    });
    try {
      const json = runCliTsx(["contract", "--coverage", "--json", "lib.js"], { cwd: bad });
      expect(json.status).toBe(1);
      const doc = JSON.parse(json.stdout);
      expect(doc.ok).toBe(false);
      expect(doc.diagnostics.some((d: { code: string; severity: string }) => d.code === "nudo:contract-load" && d.severity === "error")).toBe(true);
      // 侧车装载失败：结构化动作 = 带目标的只读 lint（与 check --json 同一枚举）
      expect(
        doc.diagnostics.find((d: { code: string }) => d.code === "nudo:contract-load").actions,
      ).toEqual([
        { kind: "info", command: "nudo contract --lint lib.js", label: expect.any(String) },
      ]);
      expect(doc.files[0].covered).toBe(0);

      const human = runCliTsx(["contract", "--coverage", "lib.js"], { cwd: bad });
      expect(human.status).toBe(1);
      expect(human.stderr).toContain("[nudo:contract-load]");
    } finally {
      rmSync(bad, { recursive: true, force: true });
    }
  }, 60000);
});

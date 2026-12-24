/**
 * Default human report layout: one tightened, lossless surface.
 *
 * Verifies same gate/exit semantics, every diagnostic field/signature/fix/docs
 * link retained (full clickable URL, no encoded docs-base), header collapse,
 * tightened onboarding, and that the removed `--compact` flag is not accepted.
 */
import { describe, it, expect } from "vitest";
import { runCliTsx } from "./helpers/run-cli.ts";
import { tmpProject } from "./helpers/tmp-project.ts";

const PACKAGE_JSON = JSON.stringify({
  name: "report-layout-fixture",
  version: "1.0.0",
  private: true,
  type: "module",
  nudo: { cache: ".nudo-cache" },
});

const BAD_FILES = {
  "bad.js": "export function setDelay(ms) { return ms; }\nsetDelay(0);\n",
  "bad.nudo.js":
    'import { fn, number } from "@nudojs/core";\n\nexport const setDelay = fn({ ms: number().gt(0) }, number());\n',
};

const CLEAN_FILES = {
  "clean.js": "export function getId(x) { return x; }\n",
  "clean.nudo.js":
    'import { fn, number } from "@nudojs/core";\n\nexport const getId = fn({ x: number() }, number());\n',
};

const ENTRY_FILES = {
  "l2.js": "export function getName(user) {\n  return user.name;\n}\n",
};

const DOCS_BASE = "https://nudojs.github.io/nudo/docs/reference/diagnostics";

function project(files: Record<string, string>, withPackage = true): string {
  return tmpProject("nudo-check-layout-", {
    ...(withPackage ? { "package.json": PACKAGE_JSON } : {}),
    ...files,
  });
}

describe("check default human report layout", () => {
  it("keeps signatures, all issue fields, fix command, and clickable docs link", () => {
    const dir = project(BAD_FILES);
    const r = runCliTsx(["check", "bad.js"], { cwd: dir });
    expect(r.status, r.stderr).toBe(1);
    const lines = r.stdout.split("\n");
    expect(lines[0]).toMatch(/^nudo check  .*bad\.js  FAILED  1 error · 0 warning · 0 info · 1 fn$/);
    expect(r.stdout).toContain("\nsignatures\n  setDelay(ms: number) => number\n");
    expect(r.stdout).toContain("\nissues\n");
    expect(r.stdout).toContain("nudo:constraint-violated");
    expect(r.stdout).toContain("actual:   0  #exact");
    expect(r.stdout).toContain("expected: ms > 0");
    expect(r.stdout).toContain("→ use a value satisfying ms > 0, or relax the precondition on ms");
    expect(r.stdout).toContain("fix:  nudo contract --draft  (emit a sidecar draft you can edit)");
    expect(r.stdout).toContain(
      `\ndocs\n  nudo:constraint-violated → ${DOCS_BASE}#nudo-constraint-violated`,
    );
    expect(r.stdout).not.toContain("docs-base");
    expect(r.stdout).not.toContain("a=0");
    // No decorative blank lines inside the report (trailing newline excepted).
    expect(lines.slice(0, -1).every((line) => line.length > 0)).toBe(true);
  });

  it("clean file still prints the signature table and (no issues)", () => {
    const dir = project(CLEAN_FILES);
    const r = runCliTsx(["check", "clean.js"], { cwd: dir });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^nudo check  .*clean\.js  OK  0 error · 0 warning · 0 info · 1 fn\n/);
    expect(r.stdout).toContain("signatures\n  getId(x: number) => number\n");
    expect(r.stdout).toContain("(no issues)");
  });

  it("onboarding retains every next-step fact on fewer lines", () => {
    const dir = project(ENTRY_FILES, false);
    const r = runCliTsx(["check", "l2.js"], { cwd: dir });
    expect(r.status, r.stderr).toBe(1);
    expect(r.stdout).toContain("onboarding");
    expect(r.stdout).toContain("L2 entry may-throw");
    expect(r.stdout).toContain("unconstrained or contracted entry can throw");
    expect(r.stdout).toContain("no @nudo:* directives");
    expect(r.stdout).toContain("package.json#nudo");
    expect(r.stdout).toContain("nudo init — write a near-strict baseline config");
    expect(r.stdout).toContain("nudo contract --draft <file> — draft a *.nudo.js sidecar contract");
    expect(r.stdout).toContain(
      "nudo check --profile near-strict — preview the gate with unconstrained L2 as warnings",
    );
  });

  it("removed --compact flag is rejected as an unknown option", () => {
    const dir = project(CLEAN_FILES);
    const r = runCliTsx(["check", "clean.js", "--compact"], { cwd: dir });
    expect(r.status).toBe(1);
    expect(`${r.stdout}${r.stderr}`).toContain("unknown option");
  });
});

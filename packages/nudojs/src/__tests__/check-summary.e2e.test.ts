/**
 * `nudo check --summary` / `--json --summary` focused e2e coverage.
 *
 * Covers clean and affected batches, compact JSON filtering, path/syntax
 * errors, exit-code parity with full --json, flag conflicts, and machine
 * contract preservation for --gitlab.
 */
import { describe, it, expect } from "vitest";
import { runCliTsx } from "./helpers/run-cli.ts";
import { tmpProject } from "./helpers/tmp-project.ts";

const PACKAGE_JSON = JSON.stringify({
  name: "summary-fixture",
  version: "1.0.0",
  private: true,
  type: "module",
  nudo: { cache: ".nudo-cache" },
});

function cleanFiles(name: string): Record<string, string> {
  return {
    [`${name}.js`]: `export function ${name}(x) {\n  return x;\n}\n`,
    [`${name}.nudo.js`]: `import { fn, number } from "@nudojs/core";\n\nexport const ${name} = fn({ x: number() }, number());\n`,
  };
}

const BAD_L1_FILES = {
  "bad.js": "export function getName(user) {\n  return user.name;\n}\n",
  "bad.nudo.js":
    'import { fn, number } from "@nudojs/core";\n\nexport const getName = fn({ user: number() }, number());\n',
};

const WARN_FILES = {
  "warn.js": "export function pick(user) {\n  return user.name;\n}\n",
};

const SYNTAX_FILES = {
  "broken.js": "export function broken( {\n",
};

function project(files: Record<string, string>): string {
  return tmpProject("nudo-check-summary-", {
    "package.json": PACKAGE_JSON,
    ...files,
  });
}

describe("check --summary human output", () => {
  it("single clean file matches --quiet's one-line summary", () => {
    const dir = project(cleanFiles("clean"));
    const quiet = runCliTsx(["check", "clean.js", "--quiet"], { cwd: dir });
    const summary = runCliTsx(["check", "clean.js", "--summary"], { cwd: dir });
    expect(quiet.status, quiet.stderr).toBe(0);
    expect(summary.status, summary.stderr).toBe(0);
    expect(summary.stdout).toBe(quiet.stdout);
    expect(summary.stdout.trim()).toBe(
      "nudo check  clean.js  OK  0 error · 0 warning · 0 info · 1 fn",
    );
  });

  it("clean batch prints one aggregate summary line (no per-file OK lines or signatures)", () => {
    const dir = project({ ...cleanFiles("alpha"), ...cleanFiles("beta") });
    const r = runCliTsx(["check", "alpha.js", "beta.js", "--summary"], { cwd: dir });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).not.toContain("signatures");
    const lines = r.stdout.split("\n").filter((l) => l.length > 0);
    expect(lines).toEqual([
      "nudo check  2 files  OK  0 error · 0 warning · 0 info · 2 fn",
    ]);
  });

  it("multi-file failure prints compact report only for affected files, then batch summary", () => {
    const dir = project({ ...cleanFiles("clean"), ...BAD_L1_FILES });
    const r = runCliTsx(["check", "clean.js", "bad.js", "--summary"], { cwd: dir });
    expect(r.status).toBe(1);
    expect(r.stdout).not.toContain("signatures");
    expect(r.stdout).toContain("nudo:constraint-violated");
    expect(r.stdout).toContain("FAILED");
    expect(r.stdout).toContain("issues");
    expect(r.stdout).toContain("docs");
    // clean file is suppressed (its compact header never appears)
    expect(r.stdout).not.toContain(`nudo check  ${dir}/clean.js`);
    expect(r.stdout).not.toContain("nudo check  clean.js");
    expect(r.stdout).toContain(
      "nudo check  2 files  FAILED  1 error · 0 warning · 0 info · 2 fn",
    );
  });

  it("warnings-only batch exits 0 and reports the affected warning file", () => {
    const dir = project({
      ...cleanFiles("clean"),
      ...WARN_FILES,
    });
    // no sidecar for warn.js -> unconstrained L2 entry; adoption demotes to warning
    const r = runCliTsx(
      ["check", "clean.js", "warn.js", "--summary", "--profile", "adoption"],
      { cwd: dir },
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).not.toContain("signatures");
    expect(r.stdout).toContain("nudo:entry-may-throw");
    expect(r.stdout).toContain("WARNING");
    expect(r.stdout).toContain(
      "nudo check  2 files  OK  0 error · 1 warning · 1 info · 2 fn",
    );
  });

  it("path errors stay visible and fail closed instead of printing OK", () => {
    const dir = project(cleanFiles("clean"));
    const r = runCliTsx(["check", "missing.js", "clean.js", "--summary"], { cwd: dir });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Not found:");
    expect(r.stdout).toContain("FAILED");
    expect(r.stdout).toContain("1 path error");
    expect(r.stdout).not.toMatch(/\bOK\b/);
  });

  it("syntax errors show the tsc-style block and fail the batch summary", () => {
    const dir = project({ ...cleanFiles("clean"), ...SYNTAX_FILES });
    const r = runCliTsx(["check", "clean.js", "broken.js", "--summary"], { cwd: dir });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("syntax error: Unexpected token");
    expect(r.stderr).toContain("^");
    expect(r.stdout).toContain("FAILED");
    expect(r.stdout).toContain("1 path error");
    expect(r.stdout).not.toMatch(/\bOK\b/);
  });
});

describe("check --json --summary compact machine output", () => {
  it("clean batch emits a tiny kind:summary document; full --json stays multi", () => {
    const dir = project({ ...cleanFiles("alpha"), ...cleanFiles("beta") });
    const full = runCliTsx(["check", "alpha.js", "beta.js", "--json"], { cwd: dir });
    const compact = runCliTsx(
      ["check", "alpha.js", "beta.js", "--json", "--summary"],
      { cwd: dir },
    );
    expect(full.status, full.stderr).toBe(0);
    expect(compact.status, compact.stderr).toBe(0);
    const fullDoc = JSON.parse(full.stdout);
    const summary = JSON.parse(compact.stdout);
    expect(fullDoc.kind).toBe("multi");
    expect(fullDoc.reports).toHaveLength(2);
    expect(summary.kind).toBe("summary");
    expect(summary.version).toBe(1);
    expect(summary.ok).toBe(true);
    expect(summary.reports).toEqual([]);
    expect(summary.summary).toMatchObject({
      errors: 0,
      warnings: 0,
      infos: 0,
      functions: 2,
      files: 2,
      affectedFiles: 0,
    });
    expect(summary.pathErrors).toBeUndefined();
    expect(compact.stdout.length).toBeLessThan(full.stdout.length);
  });

  it("failure batch keeps compact affected reports (issues + actions, no signatures) and matching exit 1", () => {
    const dir = project({ ...cleanFiles("clean"), ...BAD_L1_FILES });
    const full = runCliTsx(["check", "clean.js", "bad.js", "--json"], { cwd: dir });
    const compact = runCliTsx(
      ["check", "clean.js", "bad.js", "--json", "--summary"],
      { cwd: dir },
    );
    expect(full.status).toBe(1);
    expect(compact.status).toBe(1);
    const fullDoc = JSON.parse(full.stdout);
    const summary = JSON.parse(compact.stdout);
    expect(summary.kind).toBe("summary");
    expect(summary.ok).toBe(false);
    expect(summary.reports).toHaveLength(1);
    expect(summary.reports[0].file).toBe(`${dir}/bad.js`);
    expect(summary.reports[0].ok).toBe(false);
    expect(summary.reports[0].issues[0].code).toBe("nudo:constraint-violated");
    expect(Array.isArray(summary.reports[0].issues[0].actions)).toBe(true);
    expect(summary.reports[0].issues[0].actions.length).toBeGreaterThan(0);
    expect(fullDoc.reports[0].signatures.length).toBeGreaterThan(0);
    expect(summary.reports[0].signatures).toBeUndefined();
    expect(summary.summary).toMatchObject({
      errors: fullDoc.summary.errors,
      warnings: fullDoc.summary.warnings,
      infos: fullDoc.summary.infos,
      functions: fullDoc.summary.functions,
      files: fullDoc.summary.files,
      affectedFiles: 1,
    });
  });

  it("single-file --json --summary emits the summary envelope (not bare CheckJson)", () => {
    const dir = project(BAD_L1_FILES);
    const full = runCliTsx(["check", "bad.js", "--json"], { cwd: dir });
    const compact = runCliTsx(["check", "bad.js", "--json", "--summary"], { cwd: dir });
    expect(full.status).toBe(1);
    expect(compact.status).toBe(1);
    const fullDoc = JSON.parse(full.stdout);
    const summary = JSON.parse(compact.stdout);
    expect(fullDoc.kind).toBeUndefined();
    expect(summary.kind).toBe("summary");
    expect(summary.reports).toHaveLength(1);
    expect(summary.reports[0].issues[0].actions.length).toBeGreaterThan(0);
  });

  it("retains path and syntax errors alongside clean reports", () => {
    const missingDir = project(cleanFiles("clean"));
    const missing = runCliTsx(
      ["check", "missing.js", "clean.js", "--json", "--summary"],
      { cwd: missingDir },
    );
    expect(missing.status).toBe(1);
    const missingDoc = JSON.parse(missing.stdout);
    expect(missingDoc.kind).toBe("summary");
    expect(missingDoc.ok).toBe(false);
    expect(missingDoc.summary.pathErrors).toBe(1);
    expect(missingDoc.pathErrors).toHaveLength(1);
    expect(missingDoc.pathErrors[0].code).toBe("nudo:path-not-found");
    expect(missingDoc.targetErrors).toHaveLength(1);
    expect(missingDoc.reports).toEqual([]);

    const syntaxDir = project({ ...cleanFiles("clean"), ...SYNTAX_FILES });
    const syntax = runCliTsx(
      ["check", "clean.js", "broken.js", "--json", "--summary"],
      { cwd: syntaxDir },
    );
    expect(syntax.status).toBe(1);
    const syntaxDoc = JSON.parse(syntax.stdout);
    expect(syntaxDoc.kind).toBe("summary");
    expect(syntaxDoc.ok).toBe(false);
    expect(syntaxDoc.summary.pathErrors).toBe(1);
    expect(syntaxDoc.pathErrors[0].code).toBe("syntax-error");
    expect(syntaxDoc.reports).toEqual([]);
  });

  it("usage errors under --json --summary use the compact shape; full --json unchanged", () => {
    const dir = project({});
    const compact = runCliTsx(["check", "--json", "--summary"], { cwd: dir });
    const full = runCliTsx(["check", "--json"], { cwd: dir });
    expect(compact.status).toBe(1);
    expect(full.status).toBe(1);
    const compactDoc = JSON.parse(compact.stdout);
    const fullDoc = JSON.parse(full.stdout);
    expect(compactDoc.kind).toBe("summary");
    expect(compactDoc.ok).toBe(false);
    expect(compactDoc.pathErrors[0].code).toBe("nudo:usage-error");
    expect(fullDoc.kind).toBe("multi");
    expect(fullDoc.ok).toBe(false);
  });
});

describe("check --summary flag interactions", () => {
  it("rejects incompatible observation/watch/fix flags", () => {
    const dir = project(cleanFiles("clean"));
    const cases: Array<{ args: string[]; message: string }> = [
      { args: ["check", "clean.js", "--summary", "--abs"], message: "--summary cannot be combined with" },
      { args: ["check", "clean.js", "--summary", "--watch"], message: "--summary cannot be combined with" },
      {
        args: ["check", "clean.js", "--summary", "--explain-unknown"],
        message: "--summary cannot be combined with",
      },
      { args: ["check", "clean.js", "--summary", "--fix"], message: "--fix cannot be combined with" },
    ];
    for (const c of cases) {
      const r = runCliTsx(c.args, { cwd: dir });
      expect(r.status, c.args.join(" ")).toBe(1);
      expect(r.stderr, c.args.join(" ")).toContain(c.message);
    }
  });

  it("--summary with --verbose still prints the clean single line", () => {
    const dir = project(cleanFiles("clean"));
    const r = runCliTsx(["check", "clean.js", "--summary", "--verbose"], { cwd: dir });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe(
      "nudo check  clean.js  OK  0 error · 0 warning · 0 info · 1 fn\n",
    );
  });

  it("--gitlab machine array is unaffected by --summary", () => {
    const dir = project(BAD_L1_FILES);
    const plain = runCliTsx(["check", "bad.js", "--gitlab"], { cwd: dir });
    const withSummary = runCliTsx(["check", "bad.js", "--gitlab", "--summary"], {
      cwd: dir,
    });
    expect(plain.status).toBe(1);
    expect(withSummary.status).toBe(1);
    expect(withSummary.stdout).toBe(plain.stdout);
  });
});

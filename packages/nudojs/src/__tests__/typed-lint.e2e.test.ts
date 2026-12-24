/**
 * P4.3 `nudo check --lint`：从报告签名派生 warning 级类型 lint
 * （未约束 any 形参 / 推导失败 unknown）——additive、不挡门禁、默认零产出。
 */
import { describe, it, expect } from "vitest";
import { join } from "node:path";
import { runCliTsx } from "./helpers/run-cli.ts";
import { tmpProject, writeTmpFiles } from "./helpers/tmp-project.ts";

function writeFixture(files: Record<string, string>): { dir: string; file: string } {
  const dir = tmpProject("nudo-typed-lint-", files);
  return { dir, file: join(dir, "lib.js") };
}

describe("nudo check --lint", () => {
  it("flag absent: no lint codes and unchanged summary/exit", () => {
    const { dir, file } = writeFixture({
      "lib.js": "export function id(x) { return x; }\n",
    });
    const r = runCliTsx(["check", file, "--json"], { cwd: dir });
    expect(r.status).toBe(0);
    const json = JSON.parse(r.stdout);
    expect(json.ok).toBe(true);
    expect(json.summary.warnings).toBe(0);
    expect(
      json.issues.filter((i: { code: string }) => i.code.startsWith("nudo:lint-")),
    ).toEqual([]);
  });

  it("unconstrained param: human warning names fn + parameter, exit stays 0", () => {
    const { dir, file } = writeFixture({
      "lib.js": "export function id(x) { return x; }\n",
    });
    const r = runCliTsx(["check", file, "--lint"], { cwd: dir });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("WARNING");
    expect(r.stdout).toContain("nudo:lint-unconstrained-param");
    expect(r.stdout).toContain("parameter 'x'");
    expect(r.stdout).toContain("id");
    expect(r.stdout).toMatch(/0 error · [1-9]\d* warning · 1 info · 1 fn/);
  });

  it("JSON output: warning-level issue with actual/expected, action draft and exit 0", () => {
    const { dir, file } = writeFixture({
      "lib.js": "export function id(x) { return x; }\n",
    });
    const r = runCliTsx(["check", file, "--json", "--lint"], { cwd: dir });
    expect(r.status).toBe(0);
    const json = JSON.parse(r.stdout);
    expect(json.ok).toBe(true);
    expect(json.summary.errors).toBe(0);
    expect(json.summary.warnings).toBeGreaterThanOrEqual(1);
    const issue = json.issues.find(
      (i: { code: string }) => i.code === "nudo:lint-unconstrained-param",
    );
    expect(issue).toBeDefined();
    expect(issue.severity).toBe("warning");
    expect(issue.fn).toBe("id");
    expect(issue.message).toContain("parameter 'x'");
    expect(issue.actual).toBe("any");
    expect(issue.expected).toBe("explicit contract");
    expect(issue.suggestion).toContain("explicit contract");
    expect(issue.actions?.[0]?.kind).toBe("draft");
    expect(issue.actions?.[0]?.command).toBe(`nudo contract --draft ${file}`);
  });

  it("unknown inference: flags unknown return, ignores quoted literal 'unknown'", () => {
    const { dir, file } = writeFixture({
      "lib.js": [
        "export function unk() { return globalThis.unknownThing; }",
        'export function lit() { return "unknown"; }',
        "",
      ].join("\n"),
    });
    const r = runCliTsx(["check", file, "--json", "--lint"], { cwd: dir });
    expect(r.status).toBe(0);
    const json = JSON.parse(r.stdout);
    const unknownLint = json.issues.filter(
      (i: { code: string }) => i.code === "nudo:lint-unknown-inference",
    );
    expect(unknownLint).toHaveLength(1);
    expect(unknownLint[0].severity).toBe("warning");
    expect(unknownLint[0].fn).toBe("unk");
    expect(unknownLint[0].message).toContain("unknown");
    expect(unknownLint[0].expected).toContain("computable Abs");
    expect(unknownLint[0].suggestion).toMatch(/@nudo:case|@nudo:contract/);
    expect(unknownLint.some((i: { fn: string }) => i.fn === "lit")).toBe(false);
  });

  it("contract-constrained export is not flagged", () => {
    const { dir, file } = writeFixture({
      "lib.js": "export function constr(x) { return x; }\n",
      "lib.nudo.js": [
        'import { fn, number } from "@nudojs/core";',
        "export const constr = fn({ x: number() }, number());",
        "",
      ].join("\n"),
    });
    const r = runCliTsx(["check", file, "--json", "--lint"], { cwd: dir });
    expect(r.status).toBe(0);
    const json = JSON.parse(r.stdout);
    expect(
      json.issues.filter((i: { code: string }) => i.code.startsWith("nudo:lint-")),
    ).toEqual([]);
  });

  it("GHA and GitLab output include lint warnings", () => {
    const { dir, file } = writeFixture({
      "lib.js": "export function id(x) { return x; }\n",
    });
    const gha = runCliTsx(["check", file, "--lint", "--gha"], { cwd: dir });
    expect(gha.status).toBe(0);
    expect(gha.stdout).toContain("::warning");
    expect(gha.stdout).toContain("nudo:lint-unconstrained-param");

    const gitlab = runCliTsx(["check", file, "--lint", "--gitlab"], { cwd: dir });
    expect(gitlab.status).toBe(0);
    const rows = JSON.parse(gitlab.stdout);
    expect(
      rows.find(
        (row: { check_name: string }) => row.check_name === "nudo:lint-unconstrained-param",
      ),
    ).toBeDefined();
  });

  it("cached and fresh --lint reports match; lint is not persisted into cache", () => {
    const { dir, file } = writeFixture({
      "lib.js": "export function id(x) { return x; }\n",
      "package.json": JSON.stringify({ nudo: { cache: true } }),
    });
    const env = { NUDO_CACHE_DIR: join(dir, ".cache") };
    const miss = runCliTsx(["check", file, "--json", "--lint"], { cwd: dir, env });
    expect(miss.status).toBe(0);
    const hit = runCliTsx(["check", file, "--json", "--lint"], { cwd: dir, env });
    expect(hit.status).toBe(0);
    expect(JSON.parse(hit.stdout)).toEqual(JSON.parse(miss.stdout));

    const plain = runCliTsx(["check", file, "--json"], { cwd: dir, env });
    expect(plain.status).toBe(0);
    const plainJson = JSON.parse(plain.stdout);
    expect(
      plainJson.issues.filter((i: { code: string }) => i.code.startsWith("nudo:lint-")),
    ).toEqual([]);
    expect(plainJson.summary.warnings).toBe(0);
  });
});

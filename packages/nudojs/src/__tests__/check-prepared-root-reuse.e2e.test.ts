import { describe, it, expect } from "vitest";
import { runCliTsx as runCli } from "./helpers/run-cli.ts";
import { tmpProject } from "./helpers/tmp-project.ts";

describe("check single-file analysis context", () => {
  it("carries root-evaluation assignment records into the check report", () => {
    const dir = tmpProject("nudo-root-eval-", {
      "package.json": JSON.stringify({ name: "root-eval", type: "module" }),
      "src/main.js": [
        "let n = 1;",
        'n = "str";',
        "export function read() {",
        "  return n;",
        "}",
      ].join("\n"),
    });
    const out = runCli(["check", "src/main.js", "--json"], { cwd: dir });
    expect(out.stderr).not.toContain("analysis setup failed");
    const parsed = JSON.parse(out.stdout) as {
      issues?: Array<{ code?: string }>;
    };
    const assignIssues = (parsed.issues ?? []).filter(
      (i) => i.code === "nudo:assign-mismatch",
    );
    expect(assignIssues).toHaveLength(1);
  });
});

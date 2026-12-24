/**
 * `nudo contract --template <kind>` — official contract templates: stdout
 * printing, JSON object face, usage errors, and the fn template loading as a
 * real sidecar.
 */
import { describe, it, expect } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCliTsx, writeSrcTsconfig } from "./helpers/run-cli.ts";
import { CONTRACT_TEMPLATE_KINDS } from "../commands/contract-template.ts";

describe("contract --template CLI", () => {
  it("prints every official template to stdout and mirrors it in --json", () => {
    for (const kind of CONTRACT_TEMPLATE_KINDS) {
      const human = runCliTsx(["contract", "--template", kind], {});
      expect(human.status, human.stderr).toBe(0);
      expect(human.stdout.length).toBeGreaterThan(20);
      const json = runCliTsx(["contract", "--template", kind, "--json"], {});
      expect(json.status, json.stderr).toBe(0);
      const doc = JSON.parse(json.stdout);
      expect(doc.ok).toBe(true);
      expect(doc.kind).toBe(kind);
      expect(typeof doc.filename).toBe("string");
      expect(doc.source).toBe(human.stdout);
    }
  }, 60000);

  it("rejects unknown kinds, positional paths, and mode combinations", () => {
    const bad = runCliTsx(["contract", "--template", "nope"], {});
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("unknown contract template 'nope'");
    expect(bad.stderr).toContain("fn, shapes, klass, package, directive");

    const badJson = runCliTsx(["contract", "--template", "nope", "--json"], {});
    expect(badJson.status).toBe(1);
    const doc = JSON.parse(badJson.stdout);
    expect(doc.ok).toBe(false);
    expect(doc.pathErrors[0].code).toBe("nudo:usage-error");

    const conflict = runCliTsx(["contract", "--template", "fn", "--lint"], {});
    expect(conflict.status).toBe(1);
    expect(conflict.stderr).toContain("--template cannot be combined with --lint");

    const withPath = runCliTsx(["contract", "--template", "fn", "lib.js"], {});
    expect(withPath.status).toBe(1);
    expect(withPath.stderr).toContain("does not accept positional paths");
  }, 60000);

  it("fn template is accepted as a sidecar for matching source exports", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-contract-template-"));
    try {
      writeSrcTsconfig(dir);
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ name: "contract-template", type: "module", private: true }),
        "utf-8",
      );
      const source = `export function add(a, b) {
  return a + b;
}
export function join(sep, ...parts) {
  return parts.join(sep ?? "");
}
export function parse(text) {
  return Number(text);
}
`;
      writeFileSync(join(dir, "lib.js"), source, "utf-8");
      const tpl = runCliTsx(["contract", "--template", "fn"], {});
      expect(tpl.status, tpl.stderr).toBe(0);
      writeFileSync(join(dir, "lib.nudo.js"), tpl.stdout, "utf-8");
      // template content is exactly what landed on disk
      expect(readFileSync(join(dir, "lib.nudo.js"), "utf-8")).toBe(tpl.stdout);
      const lint = runCliTsx(["contract", "--lint", "lib.js", "--json"], { cwd: dir });
      const lintDoc = JSON.parse(lint.stdout);
      const loadOrMismatch = (lintDoc.files ?? []).flatMap(
        (f: { diagnostics?: Array<{ code: string }> }) => f.diagnostics ?? [],
      );
      expect(loadOrMismatch.map((d: { code: string }) => d.code)).not.toContain("nudo:contract-load");
      expect(loadOrMismatch.map((d: { code: string }) => d.code)).not.toContain(
        "nudo:contract-param-mismatch",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);
});

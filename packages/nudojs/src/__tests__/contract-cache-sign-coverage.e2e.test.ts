/**
 * `nudo contract` cache-using modes must preflight `nudo.cache.sign`: missing
 * `NUDO_CACHE_KEY` / invalid sign shape fail closed across `--api-docs`,
 * `--api-hash`, `--api-diff`, `--health`, and `--registry` instead of running
 * unsigned or failing with a raw cache error. With a configured key they run
 * normally.
 */
import { describe, it, expect } from "vitest";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCliTsx, writeSrcTsconfig } from "./helpers/run-cli.ts";

function makeFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "nudo-contract-cache-sign-"));
  writeSrcTsconfig(dir);
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: "contract-cache-sign",
      version: "1.0.0",
      type: "module",
      private: true,
      nudo: { cache: { sign: true } },
    }),
    "utf8",
  );
  writeFileSync(
    join(dir, "lib.js"),
    "export function add(a, b) { return a + b; }\n",
    "utf8",
  );
  writeFileSync(
    join(dir, "api.nudo.js"),
    'import { fn, number } from "@nudojs/core";\nexport const add = fn({ a: number(), b: number() }, number());\n',
    "utf8",
  );
  return dir;
}

describe("contract cache signing preflight", () => {
  it("refuses api-docs / governance / registry modes without NUDO_CACHE_KEY and writes nothing", { timeout: 60_000 }, () => {
    const dir = makeFixture();
    const env = { NUDO_CACHE_KEY: "" };
    const cases: Array<{ args: string[]; okField: boolean }> = [
      {
        args: ["contract", "--api-docs", "lib.js", "--out", "docs/api.md", "--json"],
        okField: true,
      },
      { args: ["contract", "--api-hash", "api.nudo.js", "--json"], okField: false },
      {
        args: ["contract", "api.nudo.js", "--api-diff", "api.nudo.js", "--json"],
        okField: false,
      },
      { args: ["contract", "--health", ".", "--json"], okField: false },
      {
        args: ["contract", "--registry", ".", "--out", "docs/registry.json", "--json"],
        okField: true,
      },
    ];
    for (const c of cases) {
      const r = runCliTsx(c.args, { cwd: dir, env });
      expect(r.status, c.args.join(" ")).toBe(1);
      expect(r.stdout.length, c.args.join(" ")).toBeGreaterThan(0);
      expect(r.stdout).toContain("NUDO_CACHE_KEY");
      const doc = JSON.parse(r.stdout) as Record<string, unknown>;
      if (c.okField) expect(doc.ok, c.args.join(" ")).toBe(false);
    }
    expect(existsSync(join(dir, "docs", "api.md"))).toBe(false);
    expect(existsSync(join(dir, "docs", "registry.json"))).toBe(false);
  });

  it("rejects invalid sign shape on governance/api-docs with a machine-readable envelope", { timeout: 60_000 }, () => {
    const dir = makeFixture();
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        name: "contract-cache-sign",
        version: "1.0.0",
        type: "module",
        private: true,
        nudo: { cache: { sign: "true" } },
      }),
      "utf8",
    );
    for (const args of [
      ["contract", "--api-docs", "lib.js", "--json"],
      ["contract", "--api-hash", "api.nudo.js", "--json"],
      ["contract", "--registry", ".", "--json"],
    ]) {
      const r = runCliTsx(args, { cwd: dir, env: { NUDO_CACHE_KEY: "ci-key" } });
      expect(r.status, args.join(" ")).toBe(1);
      expect(r.stdout).toContain("NUDO_CACHE_KEY");
      expect(r.stdout).toContain("invalid value");
    }
  });

  it("allows api-docs / api-hash / registry with a configured signing key", { timeout: 60_000 }, () => {
    const dir = makeFixture();
    const env = {
      NUDO_CACHE_KEY: "ci-signing-key",
      NUDO_CACHE_DIR: join(dir, ".nudo-test-cache"),
    };
    const docs = runCliTsx(["contract", "--api-docs", "lib.js"], { cwd: dir, env });
    expect(docs.status).toBe(0);
    expect(docs.stdout).toContain("# API Reference");

    const hash = runCliTsx(["contract", "--api-hash", "api.nudo.js", "--json"], {
      cwd: dir,
      env,
    });
    expect(hash.status).toBe(0);
    const hashDoc = JSON.parse(hash.stdout) as Array<{ hash?: string }>;
    expect(hashDoc[0]?.hash).toMatch(/^sha256:/);

    const registry = runCliTsx(["contract", "--registry", "api.nudo.js", "--json"], {
      cwd: dir,
      env,
    });
    expect(registry.status).toBe(0);
    const registryDoc = JSON.parse(registry.stdout) as {
      ok: boolean;
      schema: string;
      entries: unknown[];
    };
    expect(registryDoc.ok).toBe(true);
    expect(registryDoc.schema).toBe("nudo-contract-registry-v1");
    expect(registryDoc.entries).toHaveLength(1);
  });
});

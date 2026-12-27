/**
 * P3 acceptance — real-repo-equivalent TS package migration → JS + contract.
 *
 * A small typed package (`src/format.ts` with a class, optional option shape,
 * default export and `@nudo:case` witnesses) is migrated through the public
 * `nudo-migrate` CLI, reviewed into a handwritten sidecar, retired (TS files
 * removed), and then exercised end to end through public `nudo` commands:
 * `check`, `test`, `contract --lint/--coverage/--health`, and
 * `export --format dts`. Migrated JS carries no TS annotations; enforcement
 * comes from the contract.
 */
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoRoot, runCliTsx, writeSrcTsconfig } from "./helpers/run-cli.ts";

const TS_SOURCE = `export type FormatOptions = { long?: boolean };

export class Formatter {
  long: boolean;
  constructor(options: FormatOptions = {}) {
    this.long = options.long === true;
  }
  format(value: number): string {
    const sign = value < 0 ? "-" : "";
    const n = Math.abs(value);
    return this.long ? \`\${sign}\${n} days\` : \`\${sign}\${n}d\`;
  }
}

/**
 * @nudo:case "short" (3, {}) => "3d"
 * @nudo:case "long" (3, { long: true }) => "3 days"
 */
export function format(value: number, options?: FormatOptions): string {
  return new Formatter(options).format(value);
}

export default format;
`;

const SIDECAR = `import { fn, klass, shape, string, number, boolean } from "@nudojs/core";

export const FormatOptions = shape({ long: boolean().optional() });

export const Formatter = klass(
  "Formatter",
  shape({
    long: boolean(),
    format: fn({ value: number() }, string()),
  }),
  fn({ options: FormatOptions.optional() }),
);

export const format = fn(
  { value: number(), options: FormatOptions.optional() },
  string(),
);

export default format;
`;

function runMigrate(args: string[], cwd: string): { status: number; stdout: string; stderr: string } {
  const r = spawnSync(
    join(repoRoot, "node_modules/.bin/tsx"),
    [join(repoRoot, "packages/service/src/migrate/cli.ts"), ...args],
    { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } },
  );
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

describe("TS → JS + contract migration acceptance", () => {
  it("migrates, accepts contracts, retires TS, and passes check/test/contract/export", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-migrate-accept-"));
    const env = { NUDO_CACHE_DIR: join(dir, ".nudo-cache") };
    try {
      writeSrcTsconfig(dir);
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ name: "mini-format", version: "1.0.0", type: "module", private: true }),
        "utf-8",
      );
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src/format.ts"), TS_SOURCE, "utf-8");
      writeFileSync(
        join(dir, "src/format.d.ts"),
        "export declare function format(value: number, options?: FormatOptions): string;\nexport default format;\n",
        "utf-8",
      );

      // 1) migrate + advisory contract workflow (draft sidecar written)
      const apply = runMigrate(
        ["apply", "src/format.ts", "--write", "--contracts", "--no-verify", "--json"],
        dir,
      );
      expect(apply.status, apply.stderr).toBe(0);
      const applyJson = JSON.parse(apply.stdout) as {
        ok: boolean;
        files: Array<{ source: string; target: string; status: string }>;
        contracts?: { drafts?: Array<{ target: string; draft: string; status: string }> };
      };
      expect(applyJson.ok).toBe(true);
      expect(applyJson.files).toEqual([
        expect.objectContaining({ source: "src/format.ts", target: "src/format.js", status: "written" }),
      ]);
      expect(applyJson.contracts?.drafts).toEqual([
        expect.objectContaining({
          target: "src/format.js",
          draft: "src/format.nudo.draft.js",
          status: "written",
        }),
      ]);

      const migrated = readFileSync(join(dir, "src/format.js"), "utf-8");
      // Route A end state: no TS annotations remain in the migrated JS.
      expect(migrated).not.toContain(": string");
      expect(migrated).not.toContain(": number");
      expect(migrated).not.toContain("options?:");
      expect(migrated).toContain("@nudo:case");
      const draft = readFileSync(join(dir, "src/format.nudo.draft.js"), "utf-8");
      expect(draft).toContain("NOT loaded as a sidecar");
      expect(draft).toContain("format");

      // 2) review the draft into a handwritten contract, then retire the TS inputs
      writeFileSync(join(dir, "src/format.nudo.js"), SIDECAR, "utf-8");
      unlinkSync(join(dir, "src/format.nudo.draft.js"));
      unlinkSync(join(dir, "src/format.ts"));
      unlinkSync(join(dir, "src/format.d.ts"));

      // 3) package manifest wiring (migrate never edits package.json; copy by hand)
      const hashRun = runCliTsx(["contract", "--api-hash", "src/format.nudo.js", "--json"], {
        cwd: dir,
        env,
      });
      expect(hashRun.status, hashRun.stderr).toBe(0);
      const hashDoc = JSON.parse(hashRun.stdout) as Array<{ hash: string }>;
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8")) as Record<
        string,
        unknown
      >;
      pkg.nudo = {
        contracts: { ".": "src/format.nudo.js" },
        contractApiHashes: { ".": hashDoc[0]!.hash },
      };
      writeFileSync(join(dir, "package.json"), JSON.stringify(pkg, null, 2), "utf-8");

      // 4) check — zero errors/warnings on the migrated JS + reviewed contract
      const checkRun = runCliTsx(["check", "src/format.js", "--json"], { cwd: dir, env });
      expect(checkRun.status, checkRun.stderr).toBe(0);
      const checkDoc = JSON.parse(checkRun.stdout) as {
        ok: boolean;
        summary: { errors: number; warnings: number };
        issues: unknown[];
      };
      expect(checkDoc.ok).toBe(true);
      expect(checkDoc.summary).toMatchObject({ errors: 0, warnings: 0 });
      expect(checkDoc.issues).toEqual([]);

      // 5) test — @nudo:case witnesses pass
      const testRun = runCliTsx(["test", "src/format.js", "--json"], { cwd: dir, env });
      expect(testRun.status, testRun.stderr).toBe(0);
      const testDoc = JSON.parse(testRun.stdout) as {
        ok: boolean;
        summary: { errors: number; cases: number };
      };
      expect(testDoc.ok).toBe(true);
      expect(testDoc.summary.errors).toBe(0);
      expect(testDoc.summary.cases).toBeGreaterThanOrEqual(2);

      // 6) contract surface — lint, coverage gate, package health
      const lintRun = runCliTsx(["contract", "--lint", "src/format.js", "--json"], {
        cwd: dir,
        env,
      });
      expect(lintRun.status, lintRun.stderr).toBe(0);
      const lintDoc = JSON.parse(lintRun.stdout) as { ok: boolean };
      expect(lintDoc.ok).toBe(true);

      const coverageRun = runCliTsx(
        ["contract", "--coverage", "--min-coverage", "100", "src/format.js", "--json"],
        { cwd: dir, env },
      );
      expect(coverageRun.status, coverageRun.stderr).toBe(0);
      const coverageDoc = JSON.parse(coverageRun.stdout) as {
        ok: boolean;
        total: number;
        implicit: number;
        coverage: number;
      };
      expect(coverageDoc).toMatchObject({ ok: true, implicit: 0, coverage: 100 });
      expect(coverageDoc.total).toBeGreaterThan(0);

      const healthRun = runCliTsx(["contract", "--health", "--json"], { cwd: dir, env });
      expect(healthRun.status, healthRun.stderr).toBe(0);
      const healthDoc = JSON.parse(healthRun.stdout) as {
        ok: boolean;
        diagnostics: unknown[];
      };
      expect(healthDoc.ok).toBe(true);
      expect(healthDoc.diagnostics).toEqual([]);

      // 7) .d.ts interoperability projection from the contract (one-way)
      const typesDir = join(dir, "types");
      const exportRun = runCliTsx(
        ["export", "--format", "dts", "src/format.nudo.js", "--out", "types"],
        { cwd: dir, env },
      );
      expect(exportRun.status, exportRun.stderr).toBe(0);
      const dts = readFileSync(join(typesDir, "format.d.ts"), "utf-8");
      expect(dts).toContain(
        "export declare function format(value: number, options?: { long?: boolean }): string;",
      );
      expect(dts).toContain(
        "export default function (value: number, options?: { long?: boolean }): string;",
      );
      expect(dts).toContain("export declare class Formatter");
      expect(dts).toContain("format(value: number): string;");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);
});

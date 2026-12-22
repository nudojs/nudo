/**
 * `nudo export --format dts <contract.nudo.js>` — direct package contract
 * projection: stdout/--out/--json wiring, default export ambientization,
 * trusted local JS fallback, gate default, and fail-closed diagnostics.
 */
import { describe, it, expect } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCliTsx, writeSrcTsconfig } from "./helpers/run-cli.ts";

function fixtureDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "nudo-contract-dts-"));
  writeSrcTsconfig(dir);
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "contract-fixture", version: "1.0.0", type: "module", private: true }),
    "utf-8",
  );
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content, "utf-8");
  }
  return dir;
}

const CONTRACT = `
import { fn, number, string, boolean, array, overloads } from "@nudojs/core";
export const add = fn({ a: number(), b: string().optional() }, number());
export const join = fn({ parts: array(string()), "...rest": array(number()) }, string());
export const conv = overloads(fn({ x: number() }, string()), fn({ x: string() }, number()));
export default fn({ flag: boolean() }, string());
`;

describe("export --format dts from package contract", () => {
  it("projects named/default/overload/optional/rest to stdout with gate on by default", () => {
    const dir = fixtureDir({ "api.nudo.js": CONTRACT });
    try {
      const r = runCliTsx(["export", "api.nudo.js", "--format", "dts"], { cwd: dir });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain("export declare function add(a: number, b?: string): number;");
      expect(r.stdout).toContain("export declare function join(parts: string[], ...rest: number[]): string;");
      expect(r.stdout).toContain("export declare function conv(x: number): string;");
      expect(r.stdout).toContain("export declare function conv(x: string): number;");
      // stdout module is ordinary TS: anonymous default declaration is ambientized
      expect(r.stdout).toContain("declare function _default(flag: boolean): string;");
      expect(r.stdout).toContain("export { _default as default };");
      expect(r.stderr).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);

  it("persists the package contract graph under nudo.cache and reuses it on the next run", () => {
    const dir = fixtureDir({
      "api.nudo.js": 'import { fn, number } from "@nudojs/core";\nexport const one = fn({ x: number() }, number());\n',
    });
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        name: "contract-fixture",
        version: "1.0.0",
        type: "module",
        private: true,
        nudo: { cache: true },
      }),
      "utf-8",
    );
    try {
      const first = runCliTsx(
        ["export", "api.nudo.js", "--format", "dts", "--dts-gate", "off"],
        { cwd: dir },
      );
      expect(first.status, first.stderr).toBe(0);
      expect(first.stdout).toContain("export declare function one(x: number): number;");
      expect(existsSync(join(dir, ".nudo/cache/package-contract"))).toBe(true);
      const second = runCliTsx(
        ["export", "api.nudo.js", "--format", "dts", "--dts-gate", "off"],
        { cwd: dir },
      );
      expect(second.status, second.stderr).toBe(0);
      expect(second.stdout).toBe(first.stdout);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);

  it("--out writes <stem>.d.ts with module marker and --json reports written path", () => {
    const dir = fixtureDir({
      "api.nudo.js": 'import { fn, number } from "@nudojs/core";\nexport const one = fn({ x: number() }, number());\n',
    });
    try {
      const out = join(dir, "types");
      const r = runCliTsx(
        ["export", "api.nudo.js", "--format", "dts", "--out", out, "--dts-gate", "off", "--json"],
        { cwd: dir },
      );
      expect(r.status, r.stderr).toBe(0);
      const doc = JSON.parse(r.stdout);
      expect(doc.format).toBe("dts");
      expect(doc.dtsAuthority).toBe("nudo");
      expect(doc.dtsValidity).toEqual({ skipped: "dts gate off", diagnostics: [] });
      expect(doc.written).toHaveLength(1);
      expect(doc.written[0]).toMatch(/types[\\/]api\.d\.ts$/);
      const written = readFileSync(join(out, "api.d.ts"), "utf-8");
      expect(written.split("\n")[0]).toContain("// nudo-export-module:");
      expect(written).not.toContain(dir);
      expect(written).toContain("export declare function one(x: number): number;");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);

  it("uses trusted local contract JS fallback when the contract exceeds the restricted subset", () => {
    const dir = fixtureDir({
      "loop.nudo.js": `
import { fn, number } from "@nudojs/core";
const bounded = () => {
  let total = 3;
  for (let i = 0; i < 2; i++) total += i;
  return number().gt(total);
};
export const f = fn({ x: bounded() }, number());
`,
    });
    try {
      const r = runCliTsx(
        ["export", "loop.nudo.js", "--format", "dts", "--dts-gate", "off"],
        { cwd: dir },
      );
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain("export declare function f(x: number): number;");
      expect(r.stdout).toContain("number().gt(4)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);

  it("fails closed on invalid contract JS and invalid object bags", () => {
    const dir = fixtureDir({
      "broken.nudo.js": 'import { fn, number } from "@nudojs/core";\nexport const f = fn({ x: number() }, number());\nexport const bad = ;\n',
      "bag.nudo.js": 'import { fn, number } from "@nudojs/core";\nexport const BadBag = { inc: fn({ n: number() }, number()), bad: () => 1 };\n',
    });
    try {
      const broken = runCliTsx(["export", "broken.nudo.js", "--format", "dts"], { cwd: dir });
      expect(broken.status).toBe(1);
      expect(broken.stderr).toContain("nudo:contract-load");
      expect(broken.stdout).not.toContain("export declare function f");

      const bag = runCliTsx(["export", "bag.nudo.js", "--format", "dts"], { cwd: dir });
      expect(bag.status).toBe(1);
      expect(bag.stderr).toContain("nudo:contract-not-projectable");
      expect(bag.stdout).not.toContain("Bag");

      const bagJson = runCliTsx(
        ["export", "bag.nudo.js", "--format", "dts", "--json"],
        { cwd: dir },
      );
      expect(bagJson.status).toBe(1);
      const doc = JSON.parse(bagJson.stdout);
      expect(doc.dtsAuthority).toBe("nudo");
      expect(doc.diagnostics[0].code).toBe("nudo:contract-not-projectable");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);

  it("emits @deprecated JSDoc from package contracts and local sidecar contracts", () => {
    const dir = fixtureDir({
      "api.nudo.js": `import { fn, number, string } from "@nudojs/core";
export const legacy = fn({ x: number() }, number()).deprecated("use modern");
export const oldValue = string().deprecated();
`,
      "side.js": `export function oldSide(x) { return x; }\n`,
      "side.nudo.js": `import { fn, number } from "@nudojs/core";
export const oldSide = fn({ x: number() }, number()).deprecated("sidecar reason");
`,
    });
    try {
      const pkg = runCliTsx(
        ["export", "api.nudo.js", "--format", "dts", "--dts-gate", "off"],
        { cwd: dir },
      );
      expect(pkg.status, pkg.stderr).toBe(0);
      expect(pkg.stdout).toContain("/**\n * @deprecated use modern\n * Contract: x: number()\n * Contract: return: number()\n */\nexport declare function legacy(x: number): number;");
      expect(pkg.stdout).toContain("/**\n * @deprecated\n */\nexport declare const oldValue: string;");

      const side = runCliTsx(
        ["export", "side.js", "--format", "dts", "--dts-gate", "off"],
        { cwd: dir },
      );
      expect(side.status, side.stderr).toBe(0);
      expect(side.stdout).toContain(" * @deprecated sidecar reason\n");
      expect(side.stdout).toContain("export declare function oldSide(x: number): number;");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);
});

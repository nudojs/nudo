/**
 * Deterministic package-contract registry: package manifest inputs (nudo.contracts /
 * exports.nudo, API-hash checks, files) and explicit contract files.
 */
import { describe, it, expect } from "vitest";
import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import {
  PACKAGE_CONTRACT_API_ALGORITHM,
  describePackageContractApi,
} from "../package-contract-api.ts";
import {
  PACKAGE_CONTRACT_REGISTRY_SCHEMA,
  buildPackageContractRegistry,
} from "../package-contract-registry.ts";
import { loadPackageContractFile } from "../package-contract.ts";
import { withTmpProject } from "./tmp-project.ts";

const INDEX = `import { fn, number, string } from "@nudojs/core";
export const add = fn({ a: number(), b: number() }, number());
export const old = fn({ x: number() }, string()).deprecated("use add");
`;

const SUB = `import { fn, boolean } from "@nudojs/core";
export const ok = fn({ value: boolean() }, boolean());
`;

function packageFixture(
  root: string,
  opts?: { apiHashes?: Record<string, string>; contract?: string },
): string {
  const contract = opts?.contract ?? INDEX;
  const dist = join(root, "dist");
  writeFileSync(join(root, "package.json"), JSON.stringify({
    name: "registry-lib",
    version: "1.2.3",
    type: "module",
    files: ["dist"],
    exports: {
      ".": { import: "./dist/index.js" },
      "./sub": { nudo: "./dist/sub.nudo.js", import: "./dist/sub.js" },
    },
    nudo: {
      contracts: { ".": "./dist/index.nudo.js" },
      ...(opts?.apiHashes !== undefined ? { contractApiHashes: opts.apiHashes } : {}),
    },
  }), "utf-8");
  // `files` is checked by the manifest scanner; create directories explicitly.
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, "index.nudo.js"), contract, "utf-8");
  writeFileSync(join(dist, "sub.nudo.js"), SUB, "utf-8");
  return join(dist, "index.nudo.js");
}

function expectedHashes(root: string): Record<string, string> {
  const index = loadPackageContractFile(join(root, "dist", "index.nudo.js"), { pkgRoot: root });
  const sub = loadPackageContractFile(join(root, "dist", "sub.nudo.js"), { pkgRoot: root });
  if (index.kind !== "found" || sub.kind !== "found") throw new Error("fixture contract failed to load");
  return {
    ".": describePackageContractApi(index.exports).hash,
    "./sub": describePackageContractApi(sub.exports).hash,
  };
}

describe("package contract registry", () => {
  it("builds deterministic entries for package directories and explicit contract files", () => {
    withTmpProject("nudo-contract-registry-", (root) => {
      packageFixture(root);
      const hashes = expectedHashes(root);
      packageFixture(root, { apiHashes: hashes });

      const report = buildPackageContractRegistry([{ kind: "package", root }], {});
      expect(report.ok).toBe(true);
      expect(report.schema).toBe(PACKAGE_CONTRACT_REGISTRY_SCHEMA);
      expect(report.diagnostics).toEqual([]);
      expect(report.entries.map((e) => [e.package, e.version, e.subpath, e.source])).toEqual([
        ["registry-lib", "1.2.3", ".", "nudo.contracts"],
        ["registry-lib", "1.2.3", "./sub", "exports.nudo"],
      ]);
      const index = report.entries[0]!;
      expect(index.file).toBe(join(root, "dist", "index.nudo.js"));
      expect(index.algorithm).toBe(PACKAGE_CONTRACT_API_ALGORITHM);
      expect(index.apiHash).toBe(hashes["."]);
      expect(index.declaredApiHash).toBe(hashes["."]);
      expect(index.apiHashMatches).toBe(true);
      expect(index.fingerprint).toEqual(expect.any(String));
      expect(index.exports.map((e) => [e.exportName, e.kind])).toEqual([
        ["add", "fn"],
        ["old", "fn"],
      ]);
      expect(index.exports.find((e) => e.exportName === "old")!.deprecation).toEqual({
        reason: "use add",
      });
      expect(index.exports[0]!.display).toContain("number()");
      expect(report.entries[1]!.apiHash).toBe(hashes["./sub"]);

      const again = buildPackageContractRegistry([{ kind: "package", root }], {});
      expect(JSON.stringify(again)).toBe(JSON.stringify(report));

      const explicit = buildPackageContractRegistry(
        [{ kind: "file", file: join(root, "dist", "index.nudo.js") }],
        {},
      );
      expect(explicit.ok).toBe(true);
      expect(explicit.entries).toHaveLength(1);
      const entry = explicit.entries[0]!;
      expect(entry).toMatchObject({
        file: join(root, "dist", "index.nudo.js"),
        package: "registry-lib",
        version: "1.2.3",
        algorithm: PACKAGE_CONTRACT_API_ALGORITHM,
        apiHash: hashes["."],
      });
      expect(entry.subpath).toBeUndefined();
      expect(entry.source).toBeUndefined();
      expect("declaredApiHash" in entry).toBe(false);
      expect("apiHashMatches" in entry).toBe(false);
      expect(entry.exports.map((e) => e.exportName)).toEqual(["add", "old"]);
    });
  });

  it("fails closed on API hash mismatches and invalid contracts, and reports missing declarations", () => {
    withTmpProject("nudo-contract-registry-mismatch-", (root) => {
      const bogus = `sha256:${"0".repeat(64)}`;
      packageFixture(root, { apiHashes: { ".": bogus } });
      const report = buildPackageContractRegistry([{ kind: "package", root }], {});
      expect(report.ok).toBe(false);
      const mismatch = report.diagnostics.find(
        (d) => d.code === "nudo:contract-version-mismatch",
      );
      expect(mismatch).toMatchObject({ severity: "error", subpath: "." });
      expect(mismatch!.actions?.some((a) => a.kind === "emit")).toBe(true);
      expect(mismatch!.actions!.find((a) => a.kind === "emit")!.command).toContain(
        "nudo contract --api-hash",
      );
      expect(report.entries.find((e) => e.subpath === ".")).toMatchObject({
        declaredApiHash: bogus,
        apiHashMatches: false,
      });
    });

    withTmpProject("nudo-contract-registry-invalid-", (root) => {
      const badFile = join(root, "bad.nudo.js");
      writeFileSync(badFile, "export const x = ;\n", "utf-8");
      const report = buildPackageContractRegistry([{ kind: "file", file: badFile }], {});
      expect(report.ok).toBe(false);
      expect(report.entries).toEqual([]);
      expect(report.diagnostics[0]).toMatchObject({
        code: "nudo:contract-load",
        severity: "error",
        path: badFile,
      });
    });

    withTmpProject("nudo-contract-registry-missing-", (root) => {
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({ name: "no-contracts", version: "1.0.0" }),
        "utf-8",
      );
      const report = buildPackageContractRegistry([{ kind: "package", root }], {});
      expect(report.ok).toBe(true);
      expect(report.entries).toEqual([]);
      const diagnostic = report.diagnostics.find((d) => d.code === "nudo:contract-missing");
      expect(diagnostic).toMatchObject({ severity: "info" });
      expect(diagnostic!.actions?.some((a) => a.kind === "draft")).toBe(true);
    });
  });
});

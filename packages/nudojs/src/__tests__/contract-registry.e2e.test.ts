/**
 * `nudo contract --registry` — deterministic package-contract registry artifact,
 * package-directory and explicit-file inputs, `--out` atomic write, and
 * fail-closed path/manifest/load handling.
 */
import { describe, it, expect } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCliTsx } from "./helpers/run-cli.ts";

const INDEX = `import { fn, number, string } from "@nudojs/core";
export const add = fn({ a: number(), b: number() }, number());
export const old = fn({ x: number() }, string()).deprecated("use add");
`;

const SUB = `import { fn, boolean } from "@nudojs/core";
export const ok = fn({ value: boolean() }, boolean());
`;

type Manifest = {
  name: string;
  version: string;
  type: string;
  files: string[];
  exports: Record<string, unknown>;
  nudo: Record<string, unknown>;
};

function manifest(apiHashes?: Record<string, string>): Manifest {
  return {
    name: "registry-fixture",
    version: "1.2.3",
    type: "module",
    files: ["dist"],
    exports: {
      ".": { import: "./dist/index.js" },
      "./sub": { nudo: "./dist/sub.nudo.js", import: "./dist/sub.js" },
    },
    nudo: {
      contracts: { ".": "./dist/index.nudo.js" },
      ...(apiHashes !== undefined ? { contractApiHashes: apiHashes } : {}),
    },
  };
}

function fixture(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "nudo-contract-registry-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify(manifest()), "utf-8");
  mkdirSync(join(dir, "dist"), { recursive: true });
  writeFileSync(join(dir, "dist", "index.nudo.js"), INDEX, "utf-8");
  writeFileSync(join(dir, "dist", "sub.nudo.js"), SUB, "utf-8");
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content, "utf-8");
  }
  return dir;
}

function writeManifest(dir: string, body: Manifest): void {
  writeFileSync(join(dir, "package.json"), JSON.stringify(body), "utf-8");
}

describe("contract --registry CLI", () => {
  it("registers package manifests and explicit contract files deterministically and writes --out atomically", () => {
    const dir = fixture();
    try {
      const first = runCliTsx(["contract", "--registry", ".", "--json"], { cwd: dir });
      expect(first.status, first.stderr).toBe(0);
      const draft = JSON.parse(first.stdout);
      expect(draft.ok).toBe(true);
      expect(draft.schema).toBe("nudo-contract-registry-v1");
      expect(draft.entries.map((e: { file: string }) => e.file)).toEqual([
        "dist/index.nudo.js",
        "dist/sub.nudo.js",
      ]);
      expect(draft.entries[0]).toMatchObject({
        package: "registry-fixture",
        version: "1.2.3",
        subpath: ".",
        source: "nudo.contracts",
      });
      expect(draft.entries[1]).toMatchObject({
        package: "registry-fixture",
        version: "1.2.3",
        subpath: "./sub",
        source: "exports.nudo",
      });
      expect(draft.entries[0].exports.map((e: { exportName: string }) => e.exportName)).toEqual([
        "add",
        "old",
      ]);
      expect(draft.entries[0].exports[1].deprecation).toEqual({ reason: "use add" });

      const hashes = Object.fromEntries(
        draft.entries.map((e: { subpath: string; apiHash: string }) => [e.subpath, e.apiHash]),
      );
      writeManifest(dir, manifest(hashes));

      const json = runCliTsx(["contract", "--registry", ".", "--json"], { cwd: dir });
      expect(json.status, json.stderr).toBe(0);
      const doc = JSON.parse(json.stdout);
      expect(doc.ok).toBe(true);
      expect(doc.diagnostics).toBeUndefined();
      for (const entry of doc.entries) {
        expect(entry.declaredApiHash).toBe(entry.apiHash);
        expect(entry.apiHashMatches).toBe(true);
        expect(entry.fingerprint).toEqual(expect.any(String));
      }

      const human = runCliTsx(["contract", "--registry", "."], { cwd: dir });
      expect(human.status, human.stderr).toBe(0);
      expect(human.stdout).toContain("contract registry: 2 contract(s)");
      expect(human.stdout).toContain("dist/index.nudo.js");
      expect(human.stdout).toContain("registry-fixture@1.2.3 .");
      expect(human.stdout).toContain("registry-fixture@1.2.3 ./sub");
      expect(human.stdout).toContain("deprecated=[old]");

      const outJson = runCliTsx(
        ["contract", "--registry", "--out", "docs/registry.json", "--json", "."],
        { cwd: dir },
      );
      expect(outJson.status, outJson.stderr).toBe(0);
      const outDoc = JSON.parse(outJson.stdout);
      expect(outDoc).toMatchObject({
        ok: true,
        schema: "nudo-contract-registry-v1",
        out: "docs/registry.json",
        written: true,
      });
      expect(outDoc.entries).toEqual(doc.entries);
      expect(outJson.stdout).not.toContain("contractApiHashes");
      const artifact = JSON.parse(readFileSync(join(dir, "docs", "registry.json"), "utf-8"));
      expect(artifact).toEqual({
        schema: "nudo-contract-registry-v1",
        entries: doc.entries,
      });

      const outHuman = runCliTsx(
        ["contract", "--registry", "--out", "docs/registry2.json", "."],
        { cwd: dir },
      );
      expect(outHuman.status, outHuman.stderr).toBe(0);
      expect(outHuman.stdout).toBe("wrote docs/registry2.json\n");
      expect(readFileSync(join(dir, "docs", "registry2.json"), "utf-8")).toBe(
        readFileSync(join(dir, "docs", "registry.json"), "utf-8"),
      );

      const explicit = runCliTsx(
        ["contract", "--registry", "dist/index.nudo.js", "--json"],
        { cwd: dir },
      );
      expect(explicit.status, explicit.stderr).toBe(0);
      const explicitDoc = JSON.parse(explicit.stdout);
      expect(explicitDoc.entries).toHaveLength(1);
      expect(explicitDoc.entries[0]).toMatchObject({
        file: "dist/index.nudo.js",
        package: "registry-fixture",
        version: "1.2.3",
      });
      expect(explicitDoc.entries[0].subpath).toBeUndefined();
      expect(explicitDoc.entries[0].declaredApiHash).toBeUndefined();

      const viaManifest = runCliTsx(["contract", "--registry", "package.json", "--json"], {
        cwd: dir,
      });
      expect(viaManifest.status, viaManifest.stderr).toBe(0);
      expect(JSON.parse(viaManifest.stdout).entries).toEqual(doc.entries);

      mkdirSync(join(dir, "out-dir"));
      const unwritable = runCliTsx(
        ["contract", "--registry", "--out", "out-dir", "--json", "."],
        { cwd: dir },
      );
      expect(unwritable.status).toBe(1);
      const unwritableDoc = JSON.parse(unwritable.stdout);
      expect(unwritableDoc.ok).toBe(false);
      expect(unwritableDoc.written).toBe(false);
      expect(unwritableDoc.pathErrors[0].code).toBe("nudo:path-io");
      expect(existsSync(join(dir, "out-dir"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);

  it("fails closed on path, manifest/load, hash mismatch and usage errors", () => {
    const dir = fixture({ "note.txt": "not a contract\n" });
    try {
      const missing = runCliTsx(["contract", "--registry", "missing.json", "--json"], {
        cwd: dir,
      });
      expect(missing.status).toBe(1);
      const missingDoc = JSON.parse(missing.stdout);
      expect(missingDoc).toMatchObject({
        ok: false,
        schema: "nudo-contract-registry-v1",
        entries: [],
      });
      expect(missingDoc.pathErrors[0].code).toBe("nudo:path-not-found");
      expect(missingDoc.pathErrors[0].suggestion).toContain("*.nudo.js / *.nudo.mjs contract file");

      const wrongFile = runCliTsx(["contract", "--registry", "note.txt", "--json"], {
        cwd: dir,
      });
      expect(wrongFile.status).toBe(1);
      expect(JSON.parse(wrongFile.stdout).pathErrors[0].code).toBe("nudo:path-not-target");

      const mixed = runCliTsx(
        ["contract", "--registry", ".", "missing.json", "--out", "docs/bad.json", "--json"],
        { cwd: dir },
      );
      expect(mixed.status).toBe(1);
      const mixedDoc = JSON.parse(mixed.stdout);
      expect(mixedDoc.ok).toBe(false);
      expect(mixedDoc.written).toBe(false);
      expect(mixedDoc.entries).toHaveLength(2);
      expect(mixedDoc.pathErrors[0].code).toBe("nudo:path-not-found");
      expect(existsSync(join(dir, "docs", "bad.json"))).toBe(false);

      const noPaths = runCliTsx(["contract", "--registry", "--json"], { cwd: dir });
      expect(noPaths.status).toBe(1);
      const noPathsDoc = JSON.parse(noPaths.stdout);
      expect(noPathsDoc.ok).toBe(false);
      expect(noPathsDoc.pathErrors[0].code).toBe("nudo:usage-error");
      expect(noPathsDoc.pathErrors[0].message).toContain("needs at least one package directory");

      const emptyOut = runCliTsx(
        ["contract", "--registry", "--out", "", ".", "--json"],
        { cwd: dir },
      );
      expect(emptyOut.status).toBe(1);
      expect(JSON.parse(emptyOut.stdout).pathErrors[0].message).toContain("--out needs a file path");

      const conflict = runCliTsx(["contract", "--registry", "--api-hash", "."], { cwd: dir });
      expect(conflict.status).toBe(1);
      expect(conflict.stderr).toContain("mutually exclusive");

      const lintConflict = runCliTsx(["contract", "--registry", "--lint", "."], { cwd: dir });
      expect(lintConflict.status).toBe(1);
      expect(lintConflict.stderr).toContain("--lint cannot be combined with --registry");

      const writeConflict = runCliTsx(["contract", "--registry", "--write", "."], { cwd: dir });
      expect(writeConflict.status).toBe(1);
      expect(writeConflict.stderr).toContain("--registry cannot be combined with --write");

      const outWithoutRegistry = runCliTsx(["contract", "--out", "x.json", "note.txt"], {
        cwd: dir,
      });
      expect(outWithoutRegistry.status).toBe(1);
      expect(outWithoutRegistry.stderr).toContain("--out requires --api-docs or --registry");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const hashDir = fixture();
    try {
      writeManifest(
        hashDir,
        manifest({ ".": `sha256:${"0".repeat(64)}` }),
      );
      const mismatch = runCliTsx(
        ["contract", "--registry", "--out", "docs/mismatch.json", ".", "--json"],
        { cwd: hashDir },
      );
      expect(mismatch.status).toBe(1);
      const mismatchDoc = JSON.parse(mismatch.stdout);
      expect(mismatchDoc.ok).toBe(false);
      expect(mismatchDoc.written).toBe(false);
      const diag = mismatchDoc.diagnostics.find(
        (d: { code: string }) => d.code === "nudo:contract-version-mismatch",
      );
      expect(diag).toBeDefined();
      expect(diag.actions.some((a: { kind: string }) => a.kind === "emit")).toBe(true);
      expect(existsSync(join(hashDir, "docs", "mismatch.json"))).toBe(false);
    } finally {
      rmSync(hashDir, { recursive: true, force: true });
    }

    const badDir = fixture();
    try {
      writeFileSync(join(badDir, "dist", "index.nudo.js"), "export const x = ;\n", "utf-8");
      const bad = runCliTsx(["contract", "--registry", "--out", "docs/bad.json", "--json", "."], {
        cwd: badDir,
      });
      expect(bad.status).toBe(1);
      const badDoc = JSON.parse(bad.stdout);
      expect(badDoc.ok).toBe(false);
      expect(badDoc.written).toBe(false);
      expect(
        badDoc.diagnostics.some((d: { code: string }) => d.code === "nudo:contract-load"),
      ).toBe(true);
      expect(existsSync(join(badDir, "docs", "bad.json"))).toBe(false);
    } finally {
      rmSync(badDir, { recursive: true, force: true });
    }
  }, 60000);
});

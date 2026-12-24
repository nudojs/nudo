/**
 * `nudo contract api-hash` / `api-diff` / `health` — package contract governance
 * CLI surfaces: deterministic hashing, conservative compatibility gate, manifest
 * API-hash verification, and restricted/trusted health loading.
 */
import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCliTsx, writeSrcTsconfig } from "./helpers/run-cli.ts";

function fixtureDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "nudo-contract-governance-"));
  writeSrcTsconfig(dir);
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "governance-fixture", version: "1.0.0", type: "module", private: true }),
    "utf-8",
  );
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content, "utf-8");
  return dir;
}

const V1 = `import { fn, number, string } from "@nudojs/core";
export const add = fn({ a: number() }, number());
export const old = fn({ x: string() }, string());
`;

const V2_ADD = `import { fn, number, boolean, string } from "@nudojs/core";
export const add = fn({ a: number() }, number());
export const old = fn({ x: boolean() }, string());
export const extra = fn({ ok: number() }, number());
`;

const LOOP = `import { fn, number } from "@nudojs/core";
const bounded = () => {
  let total = 3;
  for (let i = 0; i < 2; i++) total += i;
  return number().gt(total);
};
export const f = fn({ x: bounded() }, number());
`;

describe("contract governance CLI", () => {
  it("api-hash emits deterministic array JSON and fails closed on load errors", () => {
    const dir = fixtureDir({ "v1.nudo.js": V1, "bad.nudo.js": "export const x = ;\n" });
    try {
      const a = runCliTsx(["contract", "--api-hash", "v1.nudo.js", "--json"], { cwd: dir });
      expect(a.status, a.stderr).toBe(0);
      const doc = JSON.parse(a.stdout);
      expect(Array.isArray(doc)).toBe(true);
      expect(doc).toHaveLength(1);
      expect(doc[0].file).toContain("v1.nudo.js");
      expect(doc[0].algorithm).toBe("nudo-package-api-v1");
      expect(doc[0].hash).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(doc[0].entries.map((e: { exportName: string }) => e.exportName)).toEqual(["add", "old"]);

      const again = runCliTsx(["contract", "--api-hash", "v1.nudo.js", "--json"], { cwd: dir });
      expect(again.status).toBe(0);
      expect(JSON.parse(again.stdout)[0].hash).toBe(doc[0].hash);

      const bad = runCliTsx(["contract", "--api-hash", "v1.nudo.js", "bad.nudo.js", "--json"], {
        cwd: dir,
      });
      expect(bad.status).toBe(1);
      const badDoc = JSON.parse(bad.stdout);
      expect(badDoc).toHaveLength(2);
      expect(badDoc[1].errors[0].code).toBe("nudo:contract-load");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);

  it("api-diff reports additions as compatible and changed exports as breaking; --fail-on-breaking gates exit", () => {
    const dir = fixtureDir({
      "v1.nudo.js": V1,
      "v2.nudo.js": `import { fn, number, string } from "@nudojs/core";
export const add = fn({ a: number() }, number());
export const old = fn({ x: string() }, string());
export const extra = fn({ count: number() }, number());
`,
      "v3.nudo.js": V2_ADD,
    });
    try {
      const added = runCliTsx(
        ["contract", "--api-diff", "v1.nudo.js", "v2.nudo.js", "--fail-on-breaking", "--json"],
        { cwd: dir },
      );
      expect(added.status, added.stderr).toBe(0);
      const addedDoc = JSON.parse(added.stdout);
      expect(addedDoc.compatible).toBe(true);
      expect(addedDoc.added).toEqual(["extra"]);
      expect(addedDoc.removed).toEqual([]);
      expect(addedDoc.changed).toEqual([]);
      expect(addedDoc.baseHash).toMatch(/^sha256:/);

      const changed = runCliTsx(["contract", "--api-diff", "v1.nudo.js", "v3.nudo.js", "--json"], {
        cwd: dir,
      });
      expect(changed.status).toBe(0);
      const changedDoc = JSON.parse(changed.stdout);
      expect(changedDoc.compatible).toBe(false);
      expect(changedDoc.changed).toEqual(["old"]);
      expect(changedDoc.added).toEqual(["extra"]);
      expect(changedDoc.changes.find((c: { exportName: string }) => c.exportName === "old").compatibility).toBe(
        "breaking",
      );
      // machine actions: breaking changes carry a callsite action; every change
      // carries an emit action pointing at the target file's api-hash command.
      const breakingChange = changedDoc.changes.find(
        (c: { exportName: string }) => c.exportName === "old",
      );
      expect(breakingChange.actions[0]).toMatchObject({
        kind: "callsite",
        hint: "old",
      });
      expect(breakingChange.actions[1]).toMatchObject({
        kind: "emit",
      });
      expect(breakingChange.actions[1].command).toContain("nudo contract --api-hash");
      expect(breakingChange.actions[1].command).toContain("v3.nudo.js");
      expect(Array.isArray(changedDoc.actions)).toBe(true);
      expect(changedDoc.actions.some((a: { kind: string }) => a.kind === "callsite")).toBe(true);
      const addedOnly = addedDoc.changes.find(
        (c: { exportName: string }) => c.exportName === "extra",
      );
      expect(addedOnly.actions.some((a: { kind: string }) => a.kind === "callsite")).toBe(false);
      expect(addedOnly.actions.some((a: { kind: string }) => a.kind === "emit")).toBe(true);

      const gated = runCliTsx(
        ["contract", "--api-diff", "v1.nudo.js", "v3.nudo.js", "--fail-on-breaking"],
        { cwd: dir },
      );
      expect(gated.status).toBe(1);
      expect(gated.stdout).toContain("~ old (breaking)");
      expect(gated.stdout).toContain("API breaking: 0 removed, 1 changed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);

  it("health verifies manifest API hashes, reports mismatches/missing contracts, and supports --trusted", () => {
    const dir = fixtureDir({ "v1.nudo.js": V1, "loop.nudo.js": LOOP });
    try {
      const hashed = runCliTsx(["contract", "--api-hash", "v1.nudo.js", "--json"], { cwd: dir });
      expect(hashed.status).toBe(0);
      const hash = JSON.parse(hashed.stdout)[0].hash as string;

      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({
          name: "governance-fixture",
          version: "1.0.0",
          type: "module",
          nudo: { contracts: { ".": "./v1.nudo.js" }, contractApiHashes: { ".": hash } },
        }),
        "utf-8",
      );
      const ok = runCliTsx(["contract", "--health", ".", "--json"], { cwd: dir });
      expect(ok.status, ok.stderr).toBe(0);
      const okDoc = JSON.parse(ok.stdout);
      expect(okDoc.ok).toBe(true);
      expect(okDoc.apiHash).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(okDoc.entries[0].apiHash).toBe(hash);
      expect(okDoc.entries[0].expectedApiHash).toBe(hash);
      expect(okDoc.diagnostics).toEqual([]);

      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({
          name: "governance-fixture",
          version: "1.0.0",
          type: "module",
          nudo: {
            contracts: { ".": "./v1.nudo.js" },
            contractApiHashes: { ".": `sha256:${"0".repeat(64)}` },
          },
        }),
        "utf-8",
      );
      const mismatch = runCliTsx(["contract", "--health", "."], { cwd: dir });
      expect(mismatch.status).toBe(1);
      expect(mismatch.stderr).toContain("nudo:contract-version-mismatch");
      expect(mismatch.stdout).toContain("summary: error");

      const mismatchJson = runCliTsx(["contract", "--health", ".", "--json"], { cwd: dir });
      expect(mismatchJson.status).toBe(1);
      // hash 漂移：机器可处理的下一步 = 对出问题的契约文件重算 `--api-hash`
      expect(JSON.parse(mismatchJson.stdout).diagnostics[0].actions).toEqual([
        {
          kind: "emit",
          command: expect.stringMatching(/^nudo contract --api-hash .*v1\.nudo\.js$/),
          label: expect.any(String),
        },
      ]);

      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({
          name: "governance-fixture",
          version: "1.0.0",
          type: "module",
          nudo: { contracts: { ".": "./loop.nudo.js" } },
        }),
        "utf-8",
      );
      const restricted = runCliTsx(["contract", "--health", "."], { cwd: dir });
      expect(restricted.status).toBe(1);
      expect(restricted.stderr).toContain("nudo:contract-load");
      const trusted = runCliTsx(["contract", "--health", ".", "--trusted", "--json"], { cwd: dir });
      expect(trusted.status, trusted.stderr).toBe(0);
      const trustedDoc = JSON.parse(trusted.stdout);
      expect(trustedDoc.ok).toBe(true);
      expect(trustedDoc.trusted).toBe(true);
      expect(trustedDoc.entries).toHaveLength(1);

      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ name: "governance-fixture", version: "1.0.0", type: "module" }),
        "utf-8",
      );
      const none = runCliTsx(["contract", "--health", ".", "--json"], { cwd: dir });
      expect(none.status).toBe(0);
      const noneDoc = JSON.parse(none.stdout);
      expect(noneDoc.ok).toBe(true);
      expect(noneDoc.diagnostics.map((d: { code: string }) => d.code)).toEqual(["nudo:contract-missing"]);
      // 缺失包契约：机器可处理的下一步 = 对包目录起草契约
      expect(noneDoc.diagnostics[0].actions).toEqual([
        {
          kind: "draft",
          command: `nudo contract --draft ${dir}`,
          label: expect.any(String),
        },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);

  it("propagates .deprecated markers through --api-hash, --api-diff and --health output", () => {
    const DEPRECATED = `
import { fn, number } from "@nudojs/core";
export const old = fn({ x: number() }, number()).deprecated("use fresh");
export const retired = fn({ x: number() }, number()).deprecated();
`;
    const FRESH = `
import { fn, number } from "@nudojs/core";
export const old = fn({ x: number() }, number()).deprecated("use brand-new");
export const retired = fn({ x: number() }, number()).deprecated();
`;
    const dir = fixtureDir({ "old.nudo.js": DEPRECATED, "fresh.nudo.js": FRESH });
    try {
      const hash = runCliTsx(["contract", "--api-hash", "old.nudo.js", "--json"], { cwd: dir });
      expect(hash.status, hash.stderr).toBe(0);
      const hashDoc = JSON.parse(hash.stdout);
      const entries = hashDoc[0].entries as Array<{ exportName: string; deprecation?: { reason?: string }; display: string }>;
      expect(entries.find((e) => e.exportName === "old")?.deprecation).toEqual({ reason: "use fresh" });
      expect(entries.find((e) => e.exportName === "old")?.display).toContain("[deprecated: use fresh]");
      expect(entries.find((e) => e.exportName === "retired")?.deprecation).toEqual({});

      const diff = runCliTsx(
        ["contract", "--api-diff", "old.nudo.js", "fresh.nudo.js", "--json"],
        { cwd: dir },
      );
      expect(diff.status, diff.stderr).toBe(0);
      const diffDoc = JSON.parse(diff.stdout);
      expect(diffDoc.changed).toEqual(["old"]);
      expect(diffDoc.changes[0].nextDisplay).toContain("[deprecated: use brand-new]");

      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({
          name: "governance-fixture",
          version: "1.0.0",
          type: "module",
          nudo: { contracts: { ".": "./old.nudo.js" } },
        }),
        "utf-8",
      );
      const health = runCliTsx(["contract", "--health", ".", "--json"], { cwd: dir });
      expect(health.status, health.stderr).toBe(0);
      const healthDoc = JSON.parse(health.stdout);
      expect(healthDoc.ok).toBe(true);
      expect(healthDoc.entries[0].deprecations).toEqual([
        { exportName: "old", reason: "use fresh" },
        { exportName: "retired" },
      ]);
      expect(healthDoc.diagnostics.map((d: { code: string }) => d.code)).toEqual([
        "nudo:contract-deprecated",
        "nudo:contract-deprecated",
      ]);
      expect(
        healthDoc.diagnostics.map(
          (d: { actions?: Array<{ hint?: string }> }) => d.actions?.[0]?.hint,
        ),
      ).toEqual(["use fresh", undefined]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);
});

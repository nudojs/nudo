/**
 * P2 package governance: deterministic API hash/model, conservative API diff,
 * manifest `nudo.contractApiHashes` verification, and package health checks.
 */
import { describe, it, expect } from "vitest";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { checkSource, pTrue, type CheckReport } from "@nudojs/core";
import { defaultLoadModule } from "../load-module.ts";
import {
  PACKAGE_CONTRACT_API_ALGORITHM,
  PackageContractApiError,
  describePackageContractApi,
  diffPackageContractApis,
  packageContractApiHash,
} from "../package-contract-api.ts";
import { checkPackageContractHealth } from "../package-contract-governance.ts";
import {
  resolvePackageContractForFile,
  resolvePackageContractForSpec,
} from "../package-contract.ts";
import { tmpProject } from "./tmp-project.ts";

const HASH_RE = /^sha256:[0-9a-f]{64}$/;

function pkgFixture(
  manifest: Record<string, unknown>,
  files: Record<string, string>,
  pkg = "governance-lib",
): { dir: string; pkgDir: string; app: string } {
  const entries: Record<string, string> = {
    "package.json": JSON.stringify({ name: "app", type: "module", private: true }),
    [`node_modules/${pkg}/package.json`]: JSON.stringify({
      name: pkg,
      version: "1.0.0",
      type: "module",
      exports: { ".": { import: "./index.js" } },
      ...manifest,
    }),
  };
  for (const [rel, content] of Object.entries(files)) {
    entries[`node_modules/${pkg}/${rel}`] = content;
  }
  const dir = tmpProject("nudo-package-governance-", entries);
  return { dir, pkgDir: join(dir, "node_modules", pkg), app: join(dir, "app.js") };
}

describe("package contract API model and hash", () => {
  it("is deterministic across export order and shape field order, and distinguishes constraint changes", async () => {
    const exportsA: Record<string, unknown> = {};
    const exportsB: Record<string, unknown> = {};
    const core = await import("@nudojs/core");
    exportsA.b = core.fn({ x: core.number() }, core.number());
    exportsA.a = core.fn({ input: core.shape({ z: core.string(), a: core.number().gt(0) }) }, core.boolean());
    exportsB.a = core.fn({ input: core.shape({ a: core.number().gt(0), z: core.string() }) }, core.boolean());
    exportsB.b = core.fn({ x: core.number() }, core.number());
    const da = describePackageContractApi(exportsA);
    const db = describePackageContractApi(exportsB);
    expect(da.algorithm).toBe(PACKAGE_CONTRACT_API_ALGORITHM);
    expect(da.hash).toMatch(HASH_RE);
    expect(da.hash).toBe(db.hash);
    expect(da.exports.map((e) => e.exportName)).toEqual(["a", "b"]);
    expect(da.exports[0]!.kind).toBe("fn");
    expect(da.exports[0]!.hash).toMatch(HASH_RE);
    expect(da.exports[0]!.display).toContain("shape({");

    exportsB.b = core.fn({ x: core.number().gt(0) }, core.number());
    const db2 = describePackageContractApi(exportsB);
    expect(db2.hash).not.toBe(da.hash);
    expect(db2.exports.find((e) => e.exportName === "b")!.hash).not.toBe(
      da.exports.find((e) => e.exportName === "b")!.hash,
    );
  });

  it("models fn/value/escape/bag exports, expands lazy constraints, and fails closed on invalid/cyclic values", async () => {
    const core = await import("@nudojs/core");
    const exports: Record<string, unknown> = {
      f: core.fn({ x: core.number().optional() }, core.string()),
      answer: core.number().ge(0),
      escaped: { skip: true, returns: core.number() },
      Bag: { inc: core.fn({ n: core.number() }, core.number()) },
      Counter: core.klass(
        "Counter",
        core.shape({ value: core.number() }),
        core.fn({ start: core.number() }),
      ),
    };
    const desc = describePackageContractApi(exports);
    expect(desc.exports.map((e) => [e.exportName, e.kind])).toEqual([
      ["Bag", "bag"],
      ["Counter", "class"],
      ["answer", "value"],
      ["escaped", "escape"],
      ["f", "fn"],
    ]);
    expect(desc.exports.find((e) => e.exportName === "Counter")!.display).toContain("klass(");
    expect(desc.exports.find((e) => e.exportName === "escaped")!.display).toContain("(skip)");

    const lazyExports = { n: core.lazy(() => core.number().gt(1)) };
    const direct = { n: core.number().gt(1) };
    expect(packageContractApiHash(lazyExports)).toBe(packageContractApiHash(direct));

    expect(() => describePackageContractApi({ bad: { skip: false } })).toThrow(PackageContractApiError);
    expect(() => describePackageContractApi({ bad: { skip: true, extra: 1 } })).toThrow(
      PackageContractApiError,
    );
    expect(() =>
      describePackageContractApi({ bad: { skip: true, deprecated: 42 } }),
    ).toThrow(PackageContractApiError);
    expect(() => describePackageContractApi({ bad: () => 1 })).toThrow(PackageContractApiError);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => describePackageContractApi({ bad: cyclic })).toThrow(/cyclic/);
  });

  it("includes klass extends and ctorInherited in the canonical API hash", async () => {
    const core = await import("@nudojs/core");
    const base = core.klass(
      "Base",
      core.shape({ id: core.number() }),
      core.fn({ id: core.number() }),
    );
    const plain = {
      Base: base,
      Derived: core.klass("Derived", core.shape({ tag: core.string() }), core.fn({})),
    };
    const extended = {
      Base: base,
      Derived: core.klass(
        "Derived",
        core.shape({ tag: core.string() }),
        core.fn({}),
        undefined,
        { extends: base },
      ),
    };
    const inherited = {
      Base: base,
      Derived: core.klass(
        "Derived",
        core.shape({ tag: core.string() }),
        undefined,
        undefined,
        { extends: base },
      ),
    };
    expect(packageContractApiHash(extended)).not.toBe(packageContractApiHash(plain));
    expect(packageContractApiHash(inherited)).not.toBe(packageContractApiHash(extended));
    expect(
      describePackageContractApi(extended).exports.find((e) => e.exportName === "Derived")!.display,
    ).toContain("extends:");
    const diff = diffPackageContractApis(plain, extended);
    expect(diff.changed).toEqual(["Derived"]);
  });

  it("diffs additions as compatible and removals/changes as breaking (conservative)", () => {
    const base = {
      keep: { __nudoConstraint: true, prim: "number", preds: [] },
      removed: { __nudoConstraint: true, prim: "string", preds: [] },
      changed: { __nudoConstraint: true, prim: "number", preds: [] },
    };
    const next = {
      keep: { __nudoConstraint: true, prim: "number", preds: [] },
      changed: { __nudoConstraint: true, prim: "string", preds: [] },
      added: { __nudoConstraint: true, prim: "boolean", preds: [] },
    };
    const diff = diffPackageContractApis(base, next);
    expect(diff.added).toEqual(["added"]);
    expect(diff.removed).toEqual(["removed"]);
    expect(diff.changed).toEqual(["changed"]);
    expect(diff.compatible).toBe(false);
    expect(diff.changes.find((c) => c.exportName === "added")!.compatibility).toBe("compatible");
    expect(diff.changes.find((c) => c.exportName === "removed")!.compatibility).toBe("breaking");
    expect(diff.changes.find((c) => c.exportName === "changed")!.compatibility).toBe("breaking");

    const additionOnly = diffPackageContractApis(base, { ...base, extra: { __nudoConstraint: true, prim: "boolean", preds: [] } });
    expect(additionOnly.compatible).toBe(true);
    expect(additionOnly.added).toEqual(["extra"]);
    expect(additionOnly.removed).toEqual([]);
    expect(additionOnly.changed).toEqual([]);

    const unchanged = diffPackageContractApis(base, base);
    expect(unchanged.compatible).toBe(true);
    expect(unchanged.changes).toEqual([]);
  });
});

describe("package contract manifest API hash verification", () => {
  it("accepts a matching declared API hash and fails closed with version-mismatch on drift", async () => {
    const core = await import("@nudojs/core");
    const contract = core.fn({ x: core.number() }, core.number());
    const expected = packageContractApiHash({ f: contract });
    const files = {
      "index.js": "export function f(x) { return x; }\n",
      "index.nudo.js":
        'import { fn, number } from "@nudojs/core";\nexport const f = fn({ x: number() }, number());\n',
    };
    const good = pkgFixture(
      {
        nudo: {
          contracts: { ".": "./index.nudo.js" },
          contractApiHashes: { ".": expected },
        },
      },
      files,
    );
    expect(resolvePackageContractForSpec("governance-lib", good.dir).kind).toBe("found");
    expect(resolvePackageContractForFile(join(good.pkgDir, "index.js"), "f").kind).toBe("found");

    const wrongHash = `sha256:${"0".repeat(64)}`;
    const bad = pkgFixture(
      {
        nudo: {
          contracts: { ".": "./index.nudo.js" },
          contractApiHashes: { ".": wrongHash },
        },
      },
      files,
      "governance-bad",
    );
    const spec = resolvePackageContractForSpec("governance-bad", bad.dir);
    expect(spec.kind).toBe("error");
    if (spec.kind === "error") {
      expect(spec.code).toBe("nudo:contract-version-mismatch");
      expect(spec.message).toContain("API hash mismatch");
      expect(spec.message).toContain(expected);
      expect(spec.message).toContain(wrongHash);
    }
    const file = resolvePackageContractForFile(join(bad.pkgDir, "index.js"), "f");
    expect(file.kind).toBe("error");
    if (file.kind === "error") {
      expect(file.code).toBe("nudo:contract-version-mismatch");
    }

    const appSource = 'import { f } from "governance-bad";\nf(1);\n';
    writeFileSync(bad.app, appSource, "utf-8");
    const report: CheckReport = checkSource(bad.app, appSource, pTrue, {
      loadModule: defaultLoadModule,
      fromFile: bad.app,
      entryThrows: "off",
    });
    expect(
      report.issues.some(
        (i) => i.code === "nudo:contract-version-mismatch" && i.severity === "error",
      ),
    ).toBe(true);
  });

  it("rejects malformed nudo.contractApiHashes fail-closed", () => {
    const { dir } = pkgFixture(
      {
        nudo: {
          contracts: { ".": "./index.nudo.js" },
          contractApiHashes: { ".": "not-a-hash", "bad key": "sha256:" + "a".repeat(64) },
        },
      },
      {
        "index.js": "export function f(x){return x;}\n",
        "index.nudo.js":
          'import { fn, number } from "@nudojs/core";\nexport const f = fn({ x: number() }, number());\n',
      },
      "governance-malformed",
    );
    const r = resolvePackageContractForSpec("governance-malformed", dir);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toMatch(/contractApiHashes/);
  });
});

describe("package contract health", () => {
  it("reports healthy contracts, aggregate API hash, mismatch diagnostics, and missing-contract legacy info", async () => {
    const core = await import("@nudojs/core");
    const contractFile =
      'import { fn, number } from "@nudojs/core";\nexport const f = fn({ x: number() }, number());\n';
    const expected = packageContractApiHash({ f: core.fn({ x: core.number() }, core.number()) });
    const good = pkgFixture(
      {
        nudo: {
          contracts: { ".": "./index.nudo.js" },
          contractApiHashes: { ".": expected },
        },
      },
      {
        "index.js": "export function f(x){return x;}\n",
        "index.nudo.js": contractFile,
      },
      "health-good",
    );
    const report = checkPackageContractHealth(good.pkgDir);
    expect(report.ok).toBe(true);
    expect(report.trusted).toBe(false);
    expect(report.pkgName).toBe("health-good");
    expect(report.version).toBe("1.0.0");
    expect(report.apiHash).toMatch(HASH_RE);
    expect(report.entries).toHaveLength(1);
    expect(report.entries[0]).toMatchObject({
      subpath: ".",
      source: "nudo.contracts",
      ok: true,
      apiHash: expected,
      expectedApiHash: expected,
      exports: ["f"],
    });
    expect(report.diagnostics).toEqual([]);

    const mismatched = pkgFixture(
      {
        nudo: {
          contracts: { ".": "./index.nudo.js" },
          contractApiHashes: { ".": `sha256:${"f".repeat(64)}` },
        },
      },
      { "index.js": "export function f(x){return x;}\n", "index.nudo.js": contractFile },
      "health-mismatch",
    );
    const bad = checkPackageContractHealth(mismatched.pkgDir);
    expect(bad.ok).toBe(false);
    expect(bad.diagnostics.some((d) => d.code === "nudo:contract-version-mismatch")).toBe(true);
    // hash 漂移：动作指向出问题的契约文件（`--api-hash <file>` 可直接执行）
    expect(
      bad.diagnostics.find((d) => d.code === "nudo:contract-version-mismatch"),
    ).toMatchObject({
      actions: [
        {
          kind: "emit",
          command: expect.stringMatching(/^nudo contract --api-hash .*index\.nudo\.js$/),
        },
      ],
    });
    expect(bad.entries[0]!.ok).toBe(false);

    const none = pkgFixture({}, { "index.js": "export function f(x){return x;}\n" }, "health-none");
    const empty = checkPackageContractHealth(none.pkgDir);
    expect(empty.ok).toBe(true);
    expect(empty.entries).toEqual([]);
    expect(empty.diagnostics).toEqual([
      expect.objectContaining({
        code: "nudo:contract-missing",
        severity: "info",
        // 缺失包契约：机器可处理的下一步 = 对包目录起草契约（命令带目标）
        actions: [
          {
            kind: "draft",
            command: `nudo contract --draft ${none.pkgDir}`,
            label: expect.stringContaining("package contract"),
          },
        ],
      }),
    ]);
  });

  it("reports load failures and supports explicit trusted fallback for reviewed local contracts", () => {
    const loopContract = `
import { fn, number } from "@nudojs/core";
const bounded = () => {
  let total = 3;
  for (let i = 0; i < 2; i++) total += i;
  return number().gt(total);
};
export const f = fn({ x: bounded() }, number());
`;
    const fixture = pkgFixture(
      {
        nudo: {
          contracts: { ".": "./loop.nudo.js" },
        },
      },
      { "index.js": "export function f(x){return x;}\n", "loop.nudo.js": loopContract },
      "health-loop",
    );
    const restricted = checkPackageContractHealth(fixture.pkgDir);
    expect(restricted.ok).toBe(false);
    expect(restricted.diagnostics[0]!.code).toBe("nudo:contract-load");

    const trusted = checkPackageContractHealth(fixture.pkgDir, { trusted: true });
    expect(trusted.ok).toBe(true);
    expect(trusted.trusted).toBe(true);
    expect(trusted.entries[0]!.apiHash).toMatch(HASH_RE);

    const broken = pkgFixture(
      { nudo: { contracts: { ".": "./missing.nudo.js" } } },
      { "index.js": "export function f(x){return x;}\n" },
      "health-broken",
    );
    const failed = checkPackageContractHealth(join(broken.pkgDir, "package.json"));
    expect(failed.ok).toBe(false);
    expect(failed.diagnostics.some((d) => d.severity === "error" && d.code === "nudo:contract-load")).toBe(
      true,
    );
  });

  it("propagates .deprecated(reason?) through API hash/diff/display and health info diagnostics", async () => {
    const core = await import("@nudojs/core");
    const legacyA = {
      legacy: core.fn({ x: core.number() }, core.number()).deprecated("use modern"),
      gone: core.string().deprecated(),
      escaped: { skip: true, deprecated: "use legacy", returns: core.number() },
    };
    const legacyB = {
      legacy: core.fn({ x: core.number() }, core.number()).deprecated("use newer"),
      gone: core.string().deprecated(),
      escaped: { skip: true, deprecated: "use legacy v2", returns: core.number() },
    };
    const descA = describePackageContractApi(legacyA);
    const legacyEntry = descA.exports.find((e) => e.exportName === "legacy")!;
    expect(legacyEntry.deprecation).toEqual({ reason: "use modern" });
    expect(legacyEntry.display).toContain("[deprecated: use modern]");
    expect(descA.exports.find((e) => e.exportName === "gone")!.deprecation).toEqual({});
    expect(descA.exports.find((e) => e.exportName === "gone")!.display).toContain("[deprecated]");
    const escapedEntry = descA.exports.find((e) => e.exportName === "escaped")!;
    expect(escapedEntry.kind).toBe("escape");
    expect(escapedEntry.deprecation).toEqual({ reason: "use legacy" });
    expect(escapedEntry.display).toContain("[deprecated: use legacy]");
    const descB = describePackageContractApi(legacyB);
    expect(descB.hash).not.toBe(descA.hash);
    const diff = diffPackageContractApis(legacyA, legacyB);
    expect(diff.changed).toEqual(["escaped", "legacy"]);
    const changed = diff.changes.find((c) => c.exportName === "legacy")!;
    expect(changed.compatibility).toBe("breaking");
    expect(changed.nextDisplay).toContain("[deprecated: use newer]");

    const fixture = pkgFixture(
      {
        nudo: {
          contracts: { ".": "./index.nudo.js" },
        },
      },
      {
        "index.js": "export function legacy(x){return x;}\n",
        "index.nudo.js": `
import { fn, number } from "@nudojs/core";
export const legacy = fn({ x: number() }, number()).deprecated("use modern");
export const oldEscape = { skip: true, deprecated: "use legacy", returns: number() };
`,
      },
      "health-deprecated",
    );
    const health = checkPackageContractHealth(fixture.pkgDir);
    expect(health.ok).toBe(true);
    expect(health.entries[0]!.deprecations).toEqual([
      { exportName: "legacy", reason: "use modern" },
      { exportName: "oldEscape", reason: "use legacy" },
    ]);
    const info = health.diagnostics.find((d) => d.code === "nudo:contract-deprecated");
    expect(info?.severity).toBe("info");
    expect(info?.message).toContain("legacy");
    expect(info?.message).toContain("use modern");
    expect(info?.reason).toBe("use modern");
    expect(info?.actions).toEqual([
      {
        kind: "callsite",
        label: expect.stringContaining("replace calls to legacy"),
        hint: "use modern",
      },
    ]);
  });
});

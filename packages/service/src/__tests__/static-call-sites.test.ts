import { describe, expect, it, vi } from "vitest";
import { symlinkSync, writeFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { formatShape } from "@nudojs/core";
import {
  collectPackageStaticCallRecords,
  collectPackageStaticCallState,
} from "../static-callsites.ts";
import {
  checkCacheKey,
  contractCacheKey,
  contractEmitCacheKey,
  healthCacheKey,
  testCacheKey,
} from "../disk-cache.ts";
import { tmpProject, writeTmpFile } from "./tmp-project.ts";

describe("collectPackageStaticCallRecords", () => {
  it("collects package-wide static clauses without executing usage-site files", () => {
    const dir = tmpProject("nudo-static-calls-", {
      "package.json": JSON.stringify({ name: "fx", private: true, type: "module", nudo: {} }),
      "src/order.js": [
        "export function orderTotal(price, qty, coupon = 0) {",
        "  return price * qty - coupon;",
        "}",
        "",
      ].join("\n"),
      "test/usage.js": [
        "import { orderTotal as total } from '../src/order.js';",
        "throw new Error('static collection must not execute usage files');",
        "export function run() { return total(0.5, 4, 0); }",
        "const base = 12;",
        "total(base, 3);",
        "total(12, 3, 5);",
        "",
      ].join("\n"),
    });
    const targetPath = join(dir, "src", "order.js");
    const records = collectPackageStaticCallRecords([targetPath]);
    expect(records).toHaveLength(3);
    const clauses = records
      .map((r) => `${r.argAbs.map((a) => formatShape(a)).join(",")}=>${formatShape(r.resultAbs)}`)
      .sort();
    expect(clauses).toEqual(["0.5,4,0=>2", "12,3,5=>31", "12,3=>36"]);
    expect(records.every((r) => r.targetModule === targetPath)).toBe(true);
    expect(records.every((r) => r.targetExport === "orderTotal")).toBe(true);
    expect(records.every((r) => r.callSiteFile === join(dir, "test", "usage.js"))).toBe(true);
  });

  it("never executes engine runtime helpers named in usage-site const initializers", () => {
    // `evalExprAbs` injects the engine runtime table as unit formals, so a
    // free `$gen` in a scanned file would run the real helper and leave a
    // pending generator shell behind for the next analysis to drain.
    const dir = tmpProject("nudo-static-no-exec-", {
      "package.json": JSON.stringify({ name: "fx", private: true, type: "module", nudo: {} }),
      "src/order.js": "export function orderTotal(price) { return price; }\n",
      "test/usage.js": [
        "import { orderTotal } from '../src/order.js';",
        "const gen = $gen(() => 1);",
        "const base = 12;",
        "orderTotal(gen);",
        "orderTotal(base);",
        "",
      ].join("\n"),
    });
    const records = collectPackageStaticCallRecords([join(dir, "src", "order.js")]);
    expect(records.map((r) => r.argAbs.map((a) => formatShape(a)).join(","))).toEqual(["12"]);
  });

  it("finds usage sites behind a re-exporting barrel", () => {
    const dir = tmpProject("nudo-static-reach-", {
      "package.json": JSON.stringify({ name: "fx", private: true, type: "module", nudo: {} }),
      "src/order.js": "export function orderTotal(price, qty) { return price * qty; }\n",
      "src/index.js": "export * from './order.js';\n",
      "test/usage.js": [
        "import { orderTotal as total } from '../src/index.js';",
        "total(1, 2);",
        "",
      ].join("\n"),
      "test/noise.js": "const pad = '../src/order.js';\n",
      "test/helper.js": "export const helper = () => 0;\n",
      "test/unrelated.js": "import { helper } from './helper.js';\nhelper();\n",
    });
    const records = collectPackageStaticCallRecords([join(dir, "src", "order.js")]);
    expect(
      records.map((r) => `${basename(r.callSiteFile ?? "")}:${r.argAbs.map((a) => formatShape(a)).join(",")}`),
    ).toEqual(["usage.js:1,2"]);
  });

  it("keeps usage sites that reach the target through scope-excluded or unobservable re-exporters", () => {
    const shortLines = (kb: number): string =>
      `// ${"x".repeat(60)}\n`.repeat(Math.ceil((kb * 1024) / 64));
    const dir = tmpProject("nudo-static-hop-", {
      "package.json": JSON.stringify({
        name: "fx",
        private: true,
        type: "module",
        nudo: { exclude: ["**/internal/**"] },
      }),
      "src/order.js": "export function orderTotal(price, qty) { return price * qty; }\n",
      "internal/barrel.js": "export { orderTotal } from '../src/order.js';\n",
      "internal/types.d.ts": "export { orderTotal } from '../src/order.js';\n",
      "internal/min.js": `${"// " + "m".repeat(2000)}\nexport { orderTotal } from '../src/order.js';\n`,
      "internal/huge.js": `${shortLines(1200)}export { orderTotal } from '../src/order.js';\n`,
      "test/usage.js": [
        "import { orderTotal } from '../internal/barrel.js';",
        "orderTotal(5, 6);",
        "",
      ].join("\n"),
      "test/usage-dts.js": [
        "import { orderTotal } from '../internal/types.d.ts';",
        "orderTotal(1, 1);",
        "",
      ].join("\n"),
      "test/usage-min.js": [
        "import { orderTotal } from '../internal/min.js';",
        "orderTotal(2, 2);",
        "",
      ].join("\n"),
      "test/usage-huge.js": [
        "import { orderTotal } from '../internal/huge.js';",
        "orderTotal(3, 3);",
        "",
      ].join("\n"),
    });
    const outside = tmpProject("nudo-static-outside-", {
      "barrel.js": `export { orderTotal } from ${JSON.stringify(join(dir, "src", "order.js"))};\n`,
    });
    writeTmpFile(
      dir,
      "test/usage-outside.js",
      `import { orderTotal } from ${JSON.stringify(`${relative(join(dir, "test"), outside)}/barrel.js`)};\norderTotal(9, 1);\n`,
    );
    const records = collectPackageStaticCallRecords([join(dir, "src", "order.js")]);
    expect(
      records.map((r) => `${basename(r.callSiteFile ?? "")}:${r.argAbs.map((a) => formatShape(a)).join(",")}`),
    ).toEqual([
      "usage-dts.js:1,1",
      "usage-huge.js:3,3",
      "usage-min.js:2,2",
      "usage-outside.js:9,1",
      "usage.js:5,6",
    ]);
  });

  it("matches importers through a symlinked directory by real path", () => {
    const dir = tmpProject("nudo-static-symlink-", {
      "package.json": JSON.stringify({ name: "fx", private: true, type: "module", nudo: {} }),
      "real/order.js": "export function orderTotal(price, qty) { return price * qty; }\n",
      "test/usage.js": "import { orderTotal } from '../link/order.js';\norderTotal(4, 5);\n",
    });
    symlinkSync(join(dir, "real"), join(dir, "link"), "dir");
    const records = collectPackageStaticCallRecords([join(dir, "real", "order.js")]);
    expect(
      records.map((r) => `${basename(r.callSiteFile ?? "")}:${r.argAbs.map((a) => formatShape(a)).join(",")}`),
    ).toEqual(["usage.js:4,5"]);
  });

  it("treats a file that is both a target and a usage site as a candidate", () => {
    const dir = tmpProject("nudo-static-seed-", {
      "package.json": JSON.stringify({ name: "fx", private: true, type: "module", nudo: {} }),
      "src/order.js": "export function orderTotal(price, qty) { return price * qty; }\n",
      "src/checkout.js": [
        "import { orderTotal } from './order.js';",
        "export function checkout() { return orderTotal(2, 3); }",
        "checkout();",
        "",
      ].join("\n"),
    });
    const order = join(dir, "src", "order.js");
    const checkout = join(dir, "src", "checkout.js");
    const records = collectPackageStaticCallRecords([order, checkout]);
    expect(
      records
        .filter((r) => r.targetModule === order)
        .map((r) => `${basename(r.callSiteFile ?? "")}:${r.argAbs.map((a) => formatShape(a)).join(",")}`),
    ).toEqual(["checkout.js:2,3"]);
  });

  it("keeps hand-written long files and drops generated or oversized ones from hash and scan", () => {
    const shortLines = (kb: number): string =>
      `// ${"x".repeat(60)}\n`.repeat(Math.ceil((kb * 1024) / 64));
    const dir = tmpProject("nudo-static-budget-", {
      "package.json": JSON.stringify({ name: "fx", private: true, type: "module", nudo: {} }),
      "src/order.js": "export function orderTotal(price, qty) { return price * qty; }\n",
      "test/usage.js": "import { orderTotal } from '../src/order.js';\norderTotal(1, 2);\n",
      "test/long-lines.js": `${shortLines(300)}import { orderTotal } from '../src/order.js';\norderTotal(5, 5);\n`,
      "test/generated.js": `${"// " + "y".repeat(2000)}\nimport { orderTotal } from '../src/order.js';\norderTotal(9, 9);\n`,
      "test/oversized.js": `${shortLines(1200)}import { orderTotal } from '../src/order.js';\norderTotal(8, 8);\n`,
    });
    const target = join(dir, "src", "order.js");
    const first = collectPackageStaticCallState([target]);
    expect(first.records.map((r) => `${basename(r.callSiteFile ?? "")}:${r.argAbs.map((a) => formatShape(a)).join(",")}`)).toEqual([
      "long-lines.js:5,5",
      "usage.js:1,2",
    ]);

    writeFileSync(
      join(dir, "test", "generated.js"),
      `${"// " + "z".repeat(2000)}\nimport { orderTotal } from '../src/order.js';\norderTotal(9, 9);\n`,
      "utf-8",
    );
    writeFileSync(
      join(dir, "test", "oversized.js"),
      `${shortLines(1300)}import { orderTotal } from '../src/order.js';\norderTotal(8, 8);\n`,
      "utf-8",
    );
    expect(collectPackageStaticCallState([target]).fingerprint).toBe(first.fingerprint);
  });

  it("honors root nudo.include/exclude before legacy analysis scope", () => {
    const dir = tmpProject("nudo-static-scope-", {
      "package.json": JSON.stringify({
        name: "fx",
        private: true,
        type: "module",
        nudo: {
          include: ["src/**", "test/**"],
          exclude: ["**/fixtures/**"],
          analysis: { include: ["legacy/**"] },
        },
      }),
      "src/order.js": "export function orderTotal(price, qty) { return price * qty; }\n",
      "test/ok.js": [
        "import { orderTotal } from '../src/order.js';",
        "orderTotal(2, 3);",
      ].join("\n"),
      "other/excluded.js": [
        "import { orderTotal } from '../src/order.js';",
        "orderTotal(9, 9);",
      ].join("\n"),
      "test/fixtures/ignored.js": [
        "import { orderTotal } from '../../src/order.js';",
        "orderTotal(8, 8);",
      ].join("\n"),
    });
    const records = collectPackageStaticCallRecords([join(dir, "src", "order.js")]);
    expect(records).toHaveLength(1);
    expect(records[0]!.argAbs.map((a) => formatShape(a))).toEqual(["2", "3"]);
    expect(records[0]!.callSiteFile).toBe(join(dir, "test", "ok.js"));
  });

  it("falls back to legacy analysis.include/exclude when root keys are absent", () => {
    const dir = tmpProject("nudo-static-legacy-", {
      "package.json": JSON.stringify({
        name: "fx",
        private: true,
        type: "module",
        nudo: { analysis: { include: ["src/**"] } },
      }),
      "src/order.js": "export function orderTotal(price, qty) { return price * qty; }\n",
      "src/usage.js": [
        "import { orderTotal } from './order.js';",
        "orderTotal(4, 5);",
      ].join("\n"),
      "test/ignored.js": [
        "import { orderTotal } from '../src/order.js';",
        "orderTotal(7, 7);",
      ].join("\n"),
    });
    const targetPath = join(dir, "src", "order.js");
    const records = collectPackageStaticCallRecords([targetPath]);
    expect(records).toHaveLength(1);
    expect(records[0]!.callSiteFile).toBe(join(dir, "src", "usage.js"));
  });

  it("requires a nudo key in the package manifest to opt into package-wide discovery", () => {
    const dir = tmpProject("nudo-static-optin-", {
      "package.json": JSON.stringify({ name: "fx", private: true, type: "module" }),
      "src/order.js": "export function orderTotal(price, qty) { return price * qty; }\n",
      "test/usage.js": "import { orderTotal } from '../src/order.js';\norderTotal(1, 2);\n",
    });
    const target = join(dir, "src", "order.js");
    const off = collectPackageStaticCallState([target]);
    expect(off.records).toEqual([]);

    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "fx", private: true, type: "module", nudo: {} }),
      "utf-8",
    );
    const on = collectPackageStaticCallState([target]);
    expect(on.records.map((r) => r.argAbs.map((a) => formatShape(a)).join(","))).toEqual(["1,2"]);
    expect(on.fingerprint).not.toBe(off.fingerprint);
  });

  it("inherits the nudo marker from a monorepo root but scans only the target's own package", () => {
    const dir = tmpProject("nudo-static-mono-", {
      "package.json": JSON.stringify({ name: "mono", private: true, type: "module", nudo: {} }),
      "packages/a/package.json": JSON.stringify({ name: "a", private: true, type: "module" }),
      "packages/b/package.json": JSON.stringify({ name: "b", private: true, type: "module" }),
      "packages/a/src/package.json": JSON.stringify({ type: "module" }),
      "packages/a/src/order.js": "export function orderTotal(price, qty) { return price * qty; }\n",
      "packages/a/test/usage.js": "import { orderTotal } from '../src/order.js';\norderTotal(2, 3);\n",
      "packages/b/test/usage.js": "import { orderTotal } from '../../a/src/order.js';\norderTotal(4, 5);\n",
    });
    const records = collectPackageStaticCallRecords([join(dir, "packages", "a", "src", "order.js")]);
    expect(
      records.map((r) => `${relative(dir, r.callSiteFile ?? "")}:${r.argAbs.map((a) => formatShape(a)).join(",")}`),
    ).toEqual(["packages/a/test/usage.js:2,3"]);
  });

  it("ignores nameless manifests and unusable nudo keys", () => {
    const nameless = tmpProject("nudo-static-nameless-", {
      "package.json": JSON.stringify({ type: "module", dependencies: { vue: "^3.4.0" } }),
      "order.js": "export function orderTotal(x) { return x; }\n",
      "usage.js": "import { orderTotal } from './order.js';\norderTotal(1);\n",
    });
    expect(collectPackageStaticCallRecords([join(nameless, "order.js")])).toEqual([]);

    const invalid = tmpProject("nudo-static-invalid-nudo-", {
      "package.json": JSON.stringify({ name: "fx", private: true, type: "module", nudo: false }),
      "order.js": "export function orderTotal(x) { return x; }\n",
      "usage.js": "import { orderTotal } from './order.js';\norderTotal(1);\n",
    });
    expect(collectPackageStaticCallRecords([join(invalid, "order.js")])).toEqual([]);
  });

  it("truncates discovery when a walk exceeds its entry budget", () => {
    const dir = tmpProject("nudo-static-walk-budget-", {
      "package.json": JSON.stringify({ name: "fx", private: true, type: "module", nudo: {} }),
      "src/order.js": "export function orderTotal(price, qty) { return price * qty; }\n",
      "test/usage.js": "import { orderTotal } from '../src/order.js';\norderTotal(1, 2);\n",
    });
    const target = join(dir, "src", "order.js");
    const full = collectPackageStaticCallState([target]);
    expect(full.records).toHaveLength(1);

    const prev = process.env.NUDO_PACKAGE_USAGE_MAX_WALK_ENTRIES;
    const writes: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    process.env.NUDO_PACKAGE_USAGE_MAX_WALK_ENTRIES = "1";
    try {
      const first = collectPackageStaticCallState([target]);
      const second = collectPackageStaticCallState([target]);
      expect(first.records).toEqual([]);
      expect(first.fingerprint).not.toBe(full.fingerprint);
      expect(second.fingerprint).toBe(first.fingerprint);
      expect(writes.join("")).toContain("nudo: package usage scan truncated");
    } finally {
      spy.mockRestore();
      if (prev === undefined) delete process.env.NUDO_PACKAGE_USAGE_MAX_WALK_ENTRIES;
      else process.env.NUDO_PACKAGE_USAGE_MAX_WALK_ENTRIES = prev;
    }
  });

  it("returns nothing when the target has no package boundary", () => {
    const dir = tmpProject("nudo-static-nopkg-", {
      "order.js": "export function orderTotal(x) { return x; }\n",
      "usage.js": "import { orderTotal } from './order.js';\norderTotal(1);\n",
    });
    expect(collectPackageStaticCallRecords([join(dir, "order.js")])).toEqual([]);
  });

  it("does not re-inject calls inside the target module as external evidence", () => {
    const dir = tmpProject("nudo-static-same-file-", {
      "package.json": JSON.stringify({ name: "fx", private: true, type: "module", nudo: {} }),
      "src/order.js": [
        "export function orderTotal(price, qty) { return price * qty; }",
        "orderTotal(1, 2);",
        "",
      ].join("\n"),
      "test/usage.js": [
        "import { orderTotal } from '../src/order.js';",
        "orderTotal(3, 4);",
      ].join("\n"),
    });
    const records = collectPackageStaticCallRecords([join(dir, "src", "order.js")]);
    expect(records).toHaveLength(1);
    expect(records[0]!.argAbs.map((a) => formatShape(a))).toEqual(["3", "4"]);
    expect(records[0]!.callSiteFile).toBe(join(dir, "test", "usage.js"));
  });

  it("fingerprints package usage sites and invalidates on included file changes", () => {
    const dir = tmpProject("nudo-static-fp-", {
      "package.json": JSON.stringify({
        name: "fx",
        private: true,
        type: "module",
        nudo: { exclude: ["**/fixtures/**"] },
      }),
      "src/order.js": "export function orderTotal(price, qty) { return price * qty; }\n",
      "test/usage.js": "import { orderTotal } from '../src/order.js';\norderTotal(2, 3);\n",
      "test/fixtures/ignored.js": "export const ignored = 1;\n",
    });
    const target = join(dir, "src", "order.js");
    const first = collectPackageStaticCallState([target]);
    expect(first.fingerprint).toMatch(/^[0-9a-f]{64}$/);

    writeFileSync(
      join(dir, "test", "fixtures", "ignored.js"),
      "export const ignored = 2;\n",
      "utf-8",
    );
    const afterExcludedEdit = collectPackageStaticCallState([target]);
    expect(afterExcludedEdit.fingerprint).toBe(first.fingerprint);

    writeFileSync(
      join(dir, "test", "usage.js"),
      "import { orderTotal } from '../src/order.js';\norderTotal(4, 5);\n",
      "utf-8",
    );
    const afterUsageEdit = collectPackageStaticCallState([target]);
    expect(afterUsageEdit.fingerprint).not.toBe(first.fingerprint);
    expect(afterUsageEdit.records[0]!.argAbs.map((a) => formatShape(a))).toEqual(["4", "5"]);
  });

  it("threads the package fingerprint into report cache keys", () => {
    const file = "/p/order.js";
    const source = "export function orderTotal(price, qty) { return price * qty; }\n";
    const base = {
      autoBind: true,
      projectDir: "/p",
      sidecarContent: null,
    };
    expect(
      checkCacheKey(file, source, { ...base, packageCallsiteFingerprint: "fp-a" }),
    ).not.toBe(checkCacheKey(file, source, { ...base, packageCallsiteFingerprint: "fp-b" }));
    expect(
      testCacheKey(file, source, { ...base, packageCallsiteFingerprint: "fp-a" }),
    ).not.toBe(testCacheKey(file, source, { ...base, packageCallsiteFingerprint: "fp-b" }));
    expect(
      healthCacheKey(file, source, { ...base, packageCallsiteFingerprint: "fp-a" }),
    ).not.toBe(healthCacheKey(file, source, { ...base, packageCallsiteFingerprint: "fp-b" }));
    expect(
      contractCacheKey(file, source, {
        autoBind: true,
        projectDir: "/p",
        packageCallsiteFingerprint: "fp-a",
      }),
    ).not.toBe(
      contractCacheKey(file, source, {
        autoBind: true,
        projectDir: "/p",
        packageCallsiteFingerprint: "fp-b",
      }),
    );
    expect(
      contractEmitCacheKey(file, source, {
        ...base,
        mode: "update",
        packageCallsiteFingerprint: "fp-a",
      }),
    ).not.toBe(
      contractEmitCacheKey(file, source, {
        ...base,
        mode: "update",
        packageCallsiteFingerprint: "fp-b",
      }),
    );
  });
});

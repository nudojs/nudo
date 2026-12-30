import { describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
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
import { tmpProject } from "./tmp-project.ts";

describe("collectPackageStaticCallRecords", () => {
  it("collects package-wide static clauses without executing usage-site files", () => {
    const dir = tmpProject("nudo-static-calls-", {
      "package.json": JSON.stringify({ name: "fx", private: true, type: "module" }),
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
      "package.json": JSON.stringify({ name: "fx", private: true, type: "module" }),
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

  it("returns nothing when the target has no package boundary", () => {
    const dir = tmpProject("nudo-static-nopkg-", {
      "order.js": "export function orderTotal(x) { return x; }\n",
      "usage.js": "import { orderTotal } from './order.js';\norderTotal(1);\n",
    });
    expect(collectPackageStaticCallRecords([join(dir, "order.js")])).toEqual([]);
  });

  it("does not re-inject calls inside the target module as external evidence", () => {
    const dir = tmpProject("nudo-static-same-file-", {
      "package.json": JSON.stringify({ name: "fx", private: true, type: "module" }),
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

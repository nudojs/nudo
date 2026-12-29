import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { formatShape } from "@nudojs/core";
import { collectPackageStaticCallRecords } from "../static-callsites.ts";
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
});

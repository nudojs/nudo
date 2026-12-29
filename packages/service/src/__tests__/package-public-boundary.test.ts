/**
 * Package public-entry boundary: module local / module export / package public
 * entry (`nudo.contracts` / `exports.nudo`), including the policy that a
 * package public export without an explicit contract must not aggregate
 * internal call-site evidence.
 */
import { describe, it, expect } from "vitest";
import { join } from "node:path";
import { analyzeFile, analyzeFileCheckDiagnosticsAsync } from "../analyzer.ts";
import { checkIssuesFromDiagnostics } from "@nudojs/core/internal";
import { contractSurface, formatContractSurfaceLine } from "../emit/contract-surface.ts";
import { packagePublicSurfaceOf } from "../package-public.ts";
import { tmpProject } from "./tmp-project.ts";

const PKG_MANIFEST = {
  name: "boundary-fixture",
  type: "module",
  exports: {
    ".": "./src/index.js",
    "./sub": "./src/sub.js",
  },
  nudo: {
    contracts: {
      ".": "./src/index.nudo.js",
      "./sub": "./src/sub.nudo.js",
    },
  },
};

describe("package public boundary", () => {
  it("classifies local, module export, and package public exports", async () => {
    const root = tmpProject("nudo-public-boundary-", {
      "package.json": JSON.stringify(PKG_MANIFEST),
      "src/index.js": [
        'export { orderTotal } from "./order.js";',
        "export function publicAdd(a, b) {",
        "  return a + b;",
        "}",
      ].join("\n"),
      "src/order.js": [
        "export function orderTotal(price, qty, coupon = 0) {",
        "  return price * qty - coupon;",
        "}",
        "export function internalHelper(x) {",
        "  return x * 2;",
        "}",
        "function localOnly(x) {",
        "  return x + 1;",
        "}",
        "orderTotal(12, 3);",
        "internalHelper(4);",
        "localOnly(1);",
      ].join("\n"),
      "src/sub.js": "export function subApi(x) { return x; }\n",
      "src/index.nudo.js": "export const publicAdd = fn({ a: number(), b: number() }, number());\n",
      "src/sub.nudo.js": "export const subApi = fn({ x: number() }, number());\n",
    });

    const indexPath = join(root, "src/index.js");
    const indexSource = [
      'export { orderTotal } from "./order.js";',
      "export function publicAdd(a, b) {",
      "  return a + b;",
      "}",
    ].join("\n");
    const indexPublic = packagePublicSurfaceOf(indexPath, indexSource);
    expect(indexPublic?.subpaths).toEqual([".", "./sub"]);
    // The barrel re-export is public from index.js, but its local declaration
    // lives in order.js; only publicAdd is a local declaration here.
    expect([...(indexPublic?.publicNames ?? [])].sort()).toEqual(["publicAdd"]);

    const orderPath = join(root, "src/order.js");
    const orderSource = [
      "export function orderTotal(price, qty, coupon = 0) {",
      "  return price * qty - coupon;",
      "}",
      "export function internalHelper(x) {",
      "  return x * 2;",
      "}",
      "function localOnly(x) {",
      "  return x + 1;",
      "}",
      "orderTotal(12, 3);",
      "internalHelper(4);",
      "localOnly(1);",
    ].join("\n");
    const orderPublic = packagePublicSurfaceOf(orderPath, orderSource);
    expect([...(orderPublic?.publicNames ?? [])]).toEqual(["orderTotal"]);

    const surface = await contractSurface(orderPath);
    const order = surface.find((e) => e.fn === "orderTotal")!;
    const internal = surface.find((e) => e.fn === "internalHelper")!;
    const local = surface.find((e) => e.fn === "localOnly")!;
    expect(order.kind).toBe("public");
    expect(order.uncontracted).toBe(true);
    expect(formatContractSurfaceLine(order)).toContain("(public, uncontracted)");
    // Public uncontracted: no correlated call-site clauses / observed literals.
    expect(order.clauses).toBeUndefined();
    expect(order.params.map((p) => p.display)).toEqual(["any", "any", "number"]);
    expect(internal.kind).toBe("export");
    expect(internal.clauses).toEqual([
      { params: [{ name: "x", display: "4" }], returns: "8" },
    ]);
    expect(local.kind).toBe("local");
  });

  it("blocks internal call-site synthesis and emits an error for uncontracted public exports", async () => {
    const root = tmpProject("nudo-public-uncontracted-", {
      "package.json": JSON.stringify(PKG_MANIFEST),
      "src/index.js": [
        'export { orderTotal } from "./order.js";',
        "orderTotal(12, 3);",
      ].join("\n"),
      "src/order.js": [
        "export function orderTotal(price, qty, coupon = 0) {",
        "  return price * qty - coupon;",
        "}",
        "orderTotal(12, 3);",
        "orderTotal(0.5, 4, 0);",
      ].join("\n"),
    });
    const orderPath = join(root, "src/order.js");
    const orderSource = [
      "export function orderTotal(price, qty, coupon = 0) {",
      "  return price * qty - coupon;",
      "}",
      "orderTotal(12, 3);",
      "orderTotal(0.5, 4, 0);",
    ].join("\n");
    const result = analyzeFile(orderPath, orderSource, undefined, undefined, undefined, "none");
    const order = result.functions.find((f) => f.name === "orderTotal")!;
    expect(order.cases.some((c) => c.source === "callsite")).toBe(false);
    expect(order.cases.every((c) => c.name.startsWith("entry@"))).toBe(true);
    expect(
      result.diagnostics.some(
        (d) => d.code === "nudo:contract-public-uncontracted" && d.severity === "error",
      ),
    ).toBe(true);

    const diagnosticsOnly = await analyzeFileCheckDiagnosticsAsync(orderPath, orderSource);
    const checkIssues = checkIssuesFromDiagnostics(diagnosticsOnly.diagnostics);
    expect(
      checkIssues.some((i) => i.code === "nudo:contract-public-uncontracted" && i.severity === "error"),
    ).toBe(true);
  });

  it("accepts explicit sidecar contracts for public exports and supports exports.nudo fallback", async () => {
    const root = tmpProject("nudo-public-contracted-", {
      "package.json": JSON.stringify({
        name: "exports-nudo-fixture",
        type: "module",
        exports: {
          ".": { nudo: "./src/index.nudo.js", default: "./src/index.js" },
        },
      }),
      "src/index.js": "export function add(a, b) { return a + b; }\nadd(1, 2);\n",
      "src/index.nudo.js": "export const add = fn({ a: number(), b: number() }, number());\n",
    });
    const file = join(root, "src/index.js");
    const surface = await contractSurface(file);
    const add = surface.find((e) => e.fn === "add")!;
    expect(add.kind).toBe("public");
    expect(add.source).toBe("handwritten");
    expect(add.uncontracted).toBeUndefined();
    expect(formatContractSurfaceLine(add)).toContain("(public)");
    expect(add.params).toEqual([
      { name: "a", display: "number()" },
      { name: "b", display: "number()" },
    ]);

    const result = analyzeFile(
      file,
      "export function add(a, b) { return a + b; }\nadd(1, 2);\n",
      undefined,
      undefined,
      undefined,
      "none",
    );
    expect(result.diagnostics.some((d) => d.code === "nudo:contract-public-uncontracted")).toBe(
      false,
    );
  });
});

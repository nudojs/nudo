import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { repoRoot, runCliTsx } from "./helpers/run-cli.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function fixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "nudo-default-callsites-"));
  dirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const p = join(dir, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content, "utf-8");
  }
  return dir;
}

const SIDECAR = `import { fn, number } from "@nudojs/core";
export const orderTotal = fn({ price: number(), qty: number(), coupon: number() }, number());
`;

describe("default package-wide static call-site collection", () => {
  it("declares the CLI bundle's runtime @babel/core so Babel projects are not skipped", () => {
    const nudojs = JSON.parse(
      readFileSync(join(repoRoot, "packages/nudojs/package.json"), "utf-8"),
    ) as { dependencies?: Record<string, string> };
    const service = JSON.parse(
      readFileSync(join(repoRoot, "packages/service/package.json"), "utf-8"),
    ) as { dependencies?: Record<string, string> };
    expect(nudojs.dependencies?.["@babel/core"]).toBe(service.dependencies?.["@babel/core"]);
    // The bundle loads Babel configs via createRequire(import.meta.url) from
    // packages/nudojs/dist, i.e. through this package's own dependency link.
    const requireFromDist = createRequire(join(repoRoot, "packages/nudojs/dist/index.js"));
    expect(requireFromDist.resolve("@babel/core")).toContain("@babel/core");
  });

  it("contract uses package callsites without --from and keeps correlated clauses", () => {
    const dir = fixture({
      "package.json": JSON.stringify({ name: "fx", private: true, type: "module", nudo: {} }),
      "src/order.js": [
        "export function orderTotal(price, qty, coupon = 0) {",
        "  return price * qty - coupon;",
        "}",
        "",
      ].join("\n"),
      "test/usage.js": [
        "import { orderTotal as total } from '../src/order.js';",
        "export function run() { return total(0.5, 4, 0); }",
        "total(12, 3);",
        "total(12, 3, 5);",
        "",
      ].join("\n"),
    });
    const r = runCliTsx(["contract", "src/order.js", "--json"], { cwd: dir });
    expect(r.status, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout) as Array<{
      entries?: Array<{ signature?: string; clauses?: Array<{ params: Array<{ display: string }>; returns: string }> }>;
    }>;
    const entry = doc[0]?.entries?.[0];
    expect(entry?.signature).toContain("orderTotal(price: 0.5, qty: 4, coupon: 0) => 2");
    expect(entry?.signature).toContain("orderTotal(price: 12, qty: 3, coupon: 0) => 36");
    expect(entry?.signature).toContain("orderTotal(price: 12, qty: 3, coupon: 5) => 31");
  }, 60000);

  it("check gates package-internal callsite violations without --from", () => {
    const dir = fixture({
      "package.json": JSON.stringify({ name: "fx", private: true, type: "module", nudo: {} }),
      "src/order.js": "export function orderTotal(price, qty, coupon = 0) { return price * qty - coupon; }\n",
      "src/order.nudo.js": SIDECAR.replace("price: number()", "price: number().gt(0)"),
      "test/usage.js": [
        "import { orderTotal } from '../src/order.js';",
        "export function run() { return orderTotal(-1, 3); }",
        "",
      ].join("\n"),
    });
    const r = runCliTsx(["check", "src/order.js", "--json"], { cwd: dir });
    expect(r.status).toBe(1);
    const doc = JSON.parse(r.stdout) as { issues?: Array<{ code: string }> };
    expect(doc.issues?.map((i) => i.code)).toContain("nudo:contract-domain-exceeds");
  }, 60000);

  it("root nudo.include/exclude scope default package discovery before legacy analysis scope", () => {
    const dir = fixture({
      "package.json": JSON.stringify({
        name: "fx",
        private: true,
        type: "module",
        nudo: {
          include: ["src/**"],
          exclude: ["**/ignored/**"],
          analysis: { include: ["legacy/**"] },
        },
      }),
      "src/order.js": "export function orderTotal(price, qty) { return price * qty; }\n",
      "src/usage.js": "import { orderTotal } from './order.js';\norderTotal(2, 3);\n",
      "outside/usage.js": "import { orderTotal } from '../src/order.js';\norderTotal(9, 9);\n",
    });
    const r = runCliTsx(["contract", "src/order.js", "--json"], { cwd: dir });
    expect(r.status, r.stderr).toBe(0);
    const text = r.stdout;
    expect(text).toContain("orderTotal(price: 2, qty: 3) => 6");
    expect(text).not.toContain("price: 9");
  }, 60000);

  it("check cache invalidates when package usage-site changes", () => {
    const dir = fixture({
      "package.json": JSON.stringify({
        name: "fx",
        private: true,
        type: "module",
        nudo: { cache: true },
      }),
      "src/order.js": "export function orderTotal(price, qty, coupon = 0) { return price * qty - coupon; }\n",
      "src/order.nudo.js": SIDECAR.replace("price: number()", "price: number().gt(0)"),
      "test/usage.js": [
        "import { orderTotal } from '../src/order.js';",
        "orderTotal(2, 3);",
        "",
      ].join("\n"),
    });
    const first = runCliTsx(["check", "src/order.js", "--json"], { cwd: dir });
    expect(first.status, first.stderr).toBe(0);

    writeFileSync(
      join(dir, "test", "usage.js"),
      [
        "import { orderTotal } from '../src/order.js';",
        "orderTotal(-1, 3);",
        "",
      ].join("\n"),
      "utf-8",
    );
    const second = runCliTsx(["check", "src/order.js", "--json"], { cwd: dir });
    expect(second.status).toBe(1);
    const doc = JSON.parse(second.stdout) as { issues?: Array<{ code: string }> };
    expect(doc.issues?.map((i) => i.code)).toContain("nudo:contract-domain-exceeds");
  }, 60000);

  it("test cache invalidates when package usage-site changes", () => {
    const dir = fixture({
      "package.json": JSON.stringify({
        name: "fx",
        private: true,
        type: "module",
        nudo: { cache: true },
      }),
      "src/order.js": "export function orderTotal(price, qty, coupon = 0) { return price * qty - coupon; }\n",
      "test/usage.js": [
        "import { orderTotal } from '../src/order.js';",
        "orderTotal(2, 3);",
        "",
      ].join("\n"),
    });
    const first = runCliTsx(["test", "src/order.js", "--json"], { cwd: dir });
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toContain('"result": "6"');

    writeFileSync(
      join(dir, "test", "usage.js"),
      [
        "import { orderTotal } from '../src/order.js';",
        "orderTotal(4, 5);",
        "",
      ].join("\n"),
      "utf-8",
    );
    const second = runCliTsx(["test", "src/order.js", "--json"], { cwd: dir });
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout).toContain('"result": "20"');
    expect(second.stdout).not.toContain('"result": "6"');
  }, 60000);

  it("keeps single-file analysis without a nudo key (opt-in)", () => {
    const dir = fixture({
      "package.json": JSON.stringify({ name: "fx", private: true, type: "module" }),
      "src/order.js": "export function orderTotal(price, qty, coupon = 0) { return price * qty - coupon; }\n",
      "src/order.nudo.js": SIDECAR.replace("price: number()", "price: number().gt(0)"),
      "test/usage.js": [
        "import { orderTotal } from '../src/order.js';",
        "export function run() { return orderTotal(-1, 3); }",
        "",
      ].join("\n"),
    });
    const off = runCliTsx(["check", "src/order.js", "--json"], { cwd: dir });
    expect(off.status, off.stderr).toBe(0);
    const offDoc = JSON.parse(off.stdout) as { issues?: Array<{ code: string }> };
    expect(offDoc.issues?.map((i) => i.code)).not.toContain("nudo:contract-domain-exceeds");

    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "fx", private: true, type: "module", nudo: {} }),
      "utf-8",
    );
    const on = runCliTsx(["check", "src/order.js", "--json"], { cwd: dir });
    expect(on.status).toBe(1);
    const onDoc = JSON.parse(on.stdout) as { issues?: Array<{ code: string }> };
    expect(onDoc.issues?.map((i) => i.code)).toContain("nudo:contract-domain-exceeds");
  }, 60000);

  it("explicit --from still works and does not fall back to package static records", () => {
    const dir = fixture({
      "package.json": JSON.stringify({ name: "fx", private: true, type: "module", nudo: {} }),
      "src/lib.js": "export function addOne(x) { return x + 1; }\n",
      "src/pkg-usage.js": "import { addOne } from './lib.js';\naddOne(10);\n",
      "site/use.js": "import { addOne } from '../src/lib.js';\naddOne(2);\n",
    });
    const r = runCliTsx(
      ["contract", "src/lib.js", "--from", "site/use.js", "--json"],
      { cwd: dir },
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("(addOne(x: 2) => 3)");
    expect(r.stdout).not.toContain("(addOne(x: 10) => 11)");
  }, 60000);
});

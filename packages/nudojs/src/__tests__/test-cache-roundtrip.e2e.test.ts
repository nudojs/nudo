/**
 * `nudo test` 磁盘缓存：miss/hit 输出逐字节一致、命中确实读盘、sidecar
 * 变更失效、`--both-paths` 分键、`nudo.cache.sign` 预检 fail-closed。
 */
import { describe, it, expect } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCliTsx } from "./helpers/run-cli.ts";

function testCacheFiles(cacheDir: string): string[] {
  try {
    const ns = join(cacheDir, "test");
    return readdirSync(ns, { recursive: true })
      .map((f) => join(ns, String(f)))
      .filter((p) => p.endsWith(".json"));
  } catch {
    return [];
  }
}

describe("test disk-cache roundtrip", () => {
  it(
    "human report is byte-identical on hit; hit reads disk; sidecar change misses",
    { timeout: 60_000 },
    () => {
      const dir = mkdtempSync(join(tmpdir(), "nudo-test-cache-"));
      const file = join(dir, "math.js");
      const sidecar = join(dir, "math.nudo.js");
      writeFileSync(file, "export function add(a, b) { return a + b; }\n", "utf8");
      writeFileSync(
        sidecar,
        'import { fn, number } from "@nudojs/core";\n\nexport const add = fn({ a: number(), b: number() }, number());\n',
        "utf8",
      );
      const cache = join(dir, "cache");
      const env = { NUDO_CACHE_DIR: cache, NUDO_CACHE_KEY: "" };

      const r1 = runCliTsx(["test", file], { env });
      expect(r1.status).toBe(0);
      expect(r1.stdout).toContain("entry@ runs the unconstrained entry face");
      const files = testCacheFiles(cache);
      expect(files.length).toBeGreaterThan(0);

      const r2 = runCliTsx(["test", file], { env });
      expect(r2.status).toBe(r1.status);
      expect(r2.stdout).toBe(r1.stdout);
      expect(r2.stderr).toBe(r1.stderr);

      // 篡改缓存报告文本 → 命中轮必须直接消费磁盘条目（证明不是重算）
      const raw = JSON.parse(readFileSync(files[0]!, "utf8")) as {
        value: { report: { caseLines: string[] } };
      };
      raw.value.report.caseLines = ["CACHE_HIT_SENTINEL"];
      writeFileSync(files[0]!, JSON.stringify(raw), "utf8");
      const r3 = runCliTsx(["test", file], { env });
      expect(r3.status).toBe(r1.status);
      expect(r3.stdout).toContain("CACHE_HIT_SENTINEL");

      // 侧车内容变 → 键变 → miss（不复用被篡改的旧条目）
      writeFileSync(
        sidecar,
        'import { fn, number } from "@nudojs/core";\n\nexport const add = fn({ a: number().gt(0), b: number() }, number());\n',
        "utf8",
      );
      const r4 = runCliTsx(["test", file], { env });
      expect(r4.status).toBe(0);
      expect(r4.stdout).not.toContain("CACHE_HIT_SENTINEL");
    },
  );

  it(
    "--json envelope is byte-identical on hit; --both-paths uses a separate key",
    { timeout: 60_000 },
    () => {
      const dir = mkdtempSync(join(tmpdir(), "nudo-test-cache-json-"));
      const file = join(dir, "cases.js");
      writeFileSync(
        file,
        `/**
 * @nudo:case "one" (1) => number()
 */
export function inc(x) { return x + 1; }
`,
        "utf8",
      );
      const cache = join(dir, "cache");
      const env = { NUDO_CACHE_DIR: cache, NUDO_CACHE_KEY: "" };

      const r1 = runCliTsx(["test", file, "--json"], { env });
      expect(r1.status).toBe(0);
      const j1 = JSON.parse(r1.stdout) as {
        ok: boolean;
        assertions?: { passed: number };
        functions: Array<{ cases: unknown[] }>;
      };
      expect(j1.ok).toBe(true);
      expect(j1.assertions?.passed).toBe(1);
      expect(testCacheFiles(cache).length).toBeGreaterThan(0);

      const r2 = runCliTsx(["test", file, "--json"], { env });
      expect(r2.status).toBe(r1.status);
      expect(r2.stdout).toBe(r1.stdout);
      expect(r2.stderr).toBe(r1.stderr);

      // --both-paths 与默认互斥面分键：不得命中默认入口的缓存
      const both = runCliTsx(["test", file, "--json", "--both-paths"], { env });
      expect(both.status).toBe(0);
      expect(both.stdout).not.toBe(r1.stdout);
      const jBoth = JSON.parse(both.stdout) as {
        functions: Array<{ cases: Array<{ name: string }> }>;
      };
      expect(jBoth.functions[0]!.cases.length).toBeGreaterThan(j1.functions[0]!.cases.length);
    },
  );

  it(
    "invalid nudo.cache.sign config fails closed with a CaseJson failure envelope",
    { timeout: 60_000 },
    () => {
      const dir = mkdtempSync(join(tmpdir(), "nudo-test-cache-sign-"));
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ name: "signed-test", version: "1.0.0", nudo: { cache: { sign: true } } }),
        "utf8",
      );
      const file = join(dir, "a.js");
      writeFileSync(file, "export function f(x) { return x; }\n", "utf8");
      const r = runCliTsx(["test", file, "--json"], {
        env: { NUDO_CACHE_KEY: "", NUDO_CACHE_DIR: "" },
      });
      expect(r.status).toBe(1);
      const parsed = JSON.parse(r.stdout) as {
        ok: boolean;
        pathErrors?: Array<{ message: string }>;
      };
      expect(parsed.ok).toBe(false);
      expect(parsed.pathErrors?.[0]?.message).toContain("NUDO_CACHE_KEY");
    },
  );
});

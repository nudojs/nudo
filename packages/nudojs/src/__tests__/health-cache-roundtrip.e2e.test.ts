/**
 * `nudo health` 磁盘缓存：miss/hit 输出逐字节一致、命中确实读盘、
 * configShape 实时覆盖（不把旧配置形状带出缓存）。
 */
import { describe, it, expect } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCliTsx } from "./helpers/run-cli.ts";

function healthCacheFiles(cacheDir: string): string[] {
  try {
    const ns = join(cacheDir, "health");
    return readdirSync(ns, { recursive: true })
      .map((f) => join(ns, String(f)))
      .filter((p) => p.endsWith(".json"));
  } catch {
    return [];
  }
}

describe("health disk-cache roundtrip", () => {
  it(
    "human and JSON output are byte-identical on hit; hit reads disk",
    { timeout: 60_000 },
    () => {
      const dir = mkdtempSync(join(tmpdir(), "nudo-health-cache-"));
      const file = join(dir, "lib.js");
      writeFileSync(file, "export function add(a, b) { return a + b; }\n", "utf8");
      const cache = join(dir, "cache");
      const env = { NUDO_CACHE_DIR: cache, NUDO_CACHE_KEY: "" };

      const r1 = runCliTsx(["health", file], { env });
      expect(r1.status).toBe(0);
      expect(r1.stdout).toContain("1 function(s)");
      const files = healthCacheFiles(cache);
      expect(files.length).toBeGreaterThan(0);

      const r2 = runCliTsx(["health", file], { env });
      expect(r2.status).toBe(r1.status);
      expect(r2.stdout).toBe(r1.stdout);
      expect(r2.stderr).toBe(r1.stderr);

      // 篡改缓存报告数字 → 命中轮必须消费缓存（证明不是重算）
      const raw = JSON.parse(readFileSync(files[0]!, "utf8")) as {
        value: { report: { functions: number } };
      };
      raw.value.report.functions = 999;
      writeFileSync(files[0]!, JSON.stringify(raw), "utf8");
      const r3 = runCliTsx(["health", file], { env });
      expect(r3.status).toBe(r1.status);
      expect(r3.stdout).toContain("999 function(s)");

      const cacheJson = join(dir, "cache-json");
      const envJson = { NUDO_CACHE_DIR: cacheJson, NUDO_CACHE_KEY: "" };
      const j1 = runCliTsx(["health", file, "--json"], { env: envJson });
      expect(j1.status).toBe(0);
      const parsed = JSON.parse(j1.stdout) as { files: Array<{ functions: number }> };
      expect(parsed.files[0]?.functions).toBe(1);
      const j2 = runCliTsx(["health", file, "--json"], { env: envJson });
      expect(j2.status).toBe(j1.status);
      expect(j2.stdout).toBe(j1.stdout);
      expect(j2.stderr).toBe(j1.stderr);
    },
  );

  it(
    "configShape is recomputed live on cache hit instead of replayed stale",
    { timeout: 60_000 },
    () => {
      const dir = mkdtempSync(join(tmpdir(), "nudo-health-cache-shape-"));
      const file = join(dir, "lib.js");
      writeFileSync(file, "export function add(a, b) { return a + b; }\n", "utf8");
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ name: "shape-pkg", version: "1.0.0", nudo: true }),
        "utf8",
      );
      const cache = join(dir, "cache");
      const env = { NUDO_CACHE_DIR: cache, NUDO_CACHE_KEY: "" };

      const r1 = runCliTsx(["health", file, "--json"], { env });
      const j1 = JSON.parse(r1.stdout) as {
        ok: boolean;
        files: Array<{ configShape?: unknown }>;
      };
      expect(j1.files[0]?.configShape).toBeDefined();

      // 同一源/依赖/配置输入下修正 package.json 形状 → 键不变但实时 shape 消失
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({
          name: "shape-pkg",
          version: "1.0.0",
          nudo: { check: { profile: "near-strict" } },
        }),
        "utf8",
      );
      const r2 = runCliTsx(["health", file, "--json"], { env });
      const j2 = JSON.parse(r2.stdout) as {
        ok: boolean;
        files: Array<{ configShape?: unknown }>;
      };
      expect(j2.files[0]?.configShape).toBeUndefined();
    },
  );
});

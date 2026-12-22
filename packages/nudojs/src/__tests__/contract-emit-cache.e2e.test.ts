/**
 * `contract --emit` 磁盘缓存：dry-run JSON miss/hit 逐字节一致、命中确实读盘、
 * 源变更失效。
 */
import { describe, it, expect } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCliTsx } from "./helpers/run-cli.ts";

function emitCacheFiles(cacheDir: string): string[] {
  try {
    const ns = join(cacheDir, "contract-emit");
    return readdirSync(ns, { recursive: true })
      .map((f) => join(ns, String(f)))
      .filter((p) => p.endsWith(".json"));
  } catch {
    return [];
  }
}

describe("contract --emit disk-cache roundtrip", () => {
  it(
    "dry-run JSON is byte-identical on hit; hit reads disk; source change misses",
    { timeout: 60_000 },
    () => {
      const dir = mkdtempSync(join(tmpdir(), "nudo-emit-cache-"));
      const file = join(dir, "lib.js");
      writeFileSync(
        file,
        "export function alpha(p) {\n  return p.x;\n}\nalpha({ x: 5 });\n",
        "utf8",
      );
      const cache = join(dir, "cache");
      const env = { NUDO_CACHE_DIR: cache, NUDO_CACHE_KEY: "" };
      const run = () =>
        runCliTsx(["contract", "--emit", "--all", "--dry-run", "--json", file], { env });

      const r1 = run();
      expect(r1.status).toBe(0);
      const j1 = JSON.parse(r1.stdout) as Array<{
        changed: boolean;
        wouldWrite?: string[];
      }>;
      expect(j1[0]?.changed).toBe(true);
      expect(j1[0]?.wouldWrite).toContain("alpha");
      const files = emitCacheFiles(cache);
      expect(files.length).toBeGreaterThan(0);

      const r2 = run();
      expect(r2.status).toBe(r1.status);
      expect(r2.stdout).toBe(r1.stdout);
      expect(r2.stderr).toBe(r1.stderr);

      // 篡改缓存结果 → 命中轮必须直接消费磁盘条目（证明不是重算）
      const raw = JSON.parse(readFileSync(files[0]!, "utf8")) as {
        value: { result: { written: string[] } };
      };
      raw.value.result.written = ["CACHE_HIT_SENTINEL"];
      writeFileSync(files[0]!, JSON.stringify(raw), "utf8");
      const r3 = run();
      expect(r3.status).toBe(0);
      expect(r3.stdout).toContain("CACHE_HIT_SENTINEL");

      // 源变更 → 键变 → miss（不复用被篡改条目）
      writeFileSync(
        file,
        "export function alpha(p) {\n  return p.x;\n}\nalpha({ x: 5 });\nexport function beta(p) {\n  return p.y;\n}\nbeta({ y: 6 });\n",
        "utf8",
      );
      const r4 = run();
      expect(r4.status).toBe(0);
      expect(r4.stdout).not.toContain("CACHE_HIT_SENTINEL");
      const j4 = JSON.parse(r4.stdout) as Array<{ wouldWrite?: string[] }>;
      expect(j4[0]?.wouldWrite).toEqual(expect.arrayContaining(["alpha", "beta"]));
    },
  );
});

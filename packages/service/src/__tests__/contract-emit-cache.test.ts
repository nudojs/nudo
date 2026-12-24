/**
 * `emitContract` 磁盘缓存写入副作用：dryRun miss 缓存结果后，非 dryRun 命中
 * 仍完成原子写盘（缓存命中的结果不能跳过 writeFileAtomic）。
 */
import { describe, it, expect } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emitContract } from "../emit/index.ts";

describe("contract emit cache", () => {
  it("non-dryRun cache hit writes the cached finalContent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-service-emit-cache-"));
    const prevCacheDir = process.env.NUDO_CACHE_DIR;
    const prevCacheKey = process.env.NUDO_CACHE_KEY;
    try {
      process.env.NUDO_CACHE_DIR = join(dir, "cache");
      delete process.env.NUDO_CACHE_KEY;
      const file = join(dir, "lib.js");
      const sidecar = join(dir, "lib.nudo.js");
      writeFileSync(file, "export function alpha(p) {\n  return p.x;\n}\nalpha({ x: 5 });\n", "utf8");

      const first = await emitContract(file, { mode: "update", all: true, dryRun: true });
      expect(first.changed).toBe(true);
      expect(existsSync(sidecar)).toBe(false);

      const second = await emitContract(file, { mode: "update", all: true });
      expect(second.changed).toBe(true);
      expect(existsSync(sidecar)).toBe(true);
      expect(readFileSync(sidecar, "utf8")).toBe(second.finalContent);
    } finally {
      if (prevCacheDir === undefined) delete process.env.NUDO_CACHE_DIR;
      else process.env.NUDO_CACHE_DIR = prevCacheDir;
      if (prevCacheKey === undefined) delete process.env.NUDO_CACHE_KEY;
      else process.env.NUDO_CACHE_KEY = prevCacheKey;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * Phase 1 依赖图缓存与 service 会话生命周期接线（NUDO_DEP_GRAPH=1，默认关）：
 * - `defaultLoadModule` 注册后，重复指纹复用磁盘文件事实；
 * - 依赖变化（size/mtime）自动 miss；
 * - 同 size+同 mtime 写回依赖 `evictAnalysisCachesForFiles` 逐出兜底；
 * - `clearAnalysisSessionCaches` 全清。
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearDepGraphCache,
  getDepGraphStats,
  loadModuleDepsFingerprint,
} from "@nudojs/core/internal";
import { defaultLoadModule } from "../load-module.ts";
import {
  clearAnalysisSessionCaches,
  evictAnalysisCachesForFiles,
} from "../session-cache.ts";

const dirs: string[] = [];
const savedFlag = process.env.NUDO_DEP_GRAPH;

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nudo-dep-graph-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  if (savedFlag === undefined) delete process.env.NUDO_DEP_GRAPH;
  else process.env.NUDO_DEP_GRAPH = savedFlag;
  clearDepGraphCache();
  clearAnalysisSessionCaches();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Phase 1 dep graph cache — service defaultLoader wiring", () => {
  it("默认关：不使用图缓存", () => {
    const dir = tempDir();
    const entry = join(dir, "entry.js");
    const dep = join(dir, "dep.js");
    writeFileSync(entry, 'import { f } from "./dep.js";\nexport const g = f;\n');
    writeFileSync(dep, "export const f = 1;\n");
    delete process.env.NUDO_DEP_GRAPH;
    const before = getDepGraphStats().contentHits;
    const src = 'import { f } from "./dep.js";\nexport const g = f;\n';
    loadModuleDepsFingerprint(src, defaultLoadModule, entry);
    loadModuleDepsFingerprint(src, defaultLoadModule, entry);
    expect(getDepGraphStats().contentHits).toBe(before);
  });

  it("开启：重复指纹命中图缓存，改动自动 miss，显式逐出覆盖同 size+同 mtime", () => {
    const dir = tempDir();
    const entry = join(dir, "entry.js");
    const dep = join(dir, "dep.js");
    const src = 'import { f } from "./dep.js";\nexport const g = f;\n';
    writeFileSync(entry, src);
    writeFileSync(dep, "export const f = 1;\n");
    process.env.NUDO_DEP_GRAPH = "1";
    const before = getDepGraphStats();
    const a = loadModuleDepsFingerprint(src, defaultLoadModule, entry);
    const b = loadModuleDepsFingerprint(src, defaultLoadModule, entry);
    const mid = getDepGraphStats();
    expect(b.fp).toBe(a.fp);
    expect(mid.contentHits - before.contentHits).toBeGreaterThan(0);

    // 正常编辑：size 改变 → 自动 miss 并翻转指纹
    writeFileSync(dep, "export const f = 22;\n");
    const c = loadModuleDepsFingerprint(src, defaultLoadModule, entry);
    expect(c.fp).not.toBe(a.fp);

    // 同 size+同 mtime 写回：stat 不变；宿主 evictAnalysisCachesForFiles 兜底
    const same1 = "export const f = 33;\n";
    const same2 = "export const f = 44;\n";
    expect(same1.length).toBe(same2.length);
    const st = statSync(dep);
    writeFileSync(dep, same1);
    utimesSync(dep, st.atime, st.mtime);
    const d = loadModuleDepsFingerprint(src, defaultLoadModule, entry);
    writeFileSync(dep, same2);
    utimesSync(dep, st.atime, st.mtime);
    evictAnalysisCachesForFiles([dep]);
    const e = loadModuleDepsFingerprint(src, defaultLoadModule, entry);
    expect(e.fp).not.toBe(d.fp);

    // 会话全清 → 下次重新存储
    const storesBefore = getDepGraphStats().contentStores;
    clearAnalysisSessionCaches();
    loadModuleDepsFingerprint(src, defaultLoadModule, entry);
    expect(getDepGraphStats().contentStores).toBeGreaterThan(storesBefore);
  });
});

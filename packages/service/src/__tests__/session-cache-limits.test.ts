/**
 * 会话 LRU 上限参数化：显式 set > env > package.json 层 > 默认。
 * 多项目内存封顶 / 单大仓调高。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getHeapStatistics } from "node:v8";
import { getParseSourceCacheSize, parseSource } from "@nudojs/core";
import { bareSpecToAbsModules, getHarvestCacheSize } from "@nudojs/harvester";
import {
  analyzeFileAsync,
  onAnalysisMemoryRelease,
  defaultAnalysisMemoryBudgetBytes,
  getAnalysisMemoryBudget,
  releaseAnalysisCachesUnderMemoryPressure,
  resetAllAnalysisCaches,
  setAnalysisMemoryBudget,
  type AnalysisMemoryRelease,
} from "@nudojs/service";
import { getAbsModuleCacheSize } from "../abs-modules-graph.ts";
import { tmpProject, writeTmpFiles } from "./tmp-project.ts";
import {
  getSessionCacheLimits,
  setSessionCacheLimits,
  setSessionCacheFromProject,
  resetSessionCacheLimitState,
  DEFAULT_SESSION_CACHE_LIMITS,
} from "../session-cache-limits.ts";
import {
  analysisCacheGet,
  analysisCacheSet,
  clearAnalysisFileCache,
  getAnalysisFileCacheSize,
  trimAnalysisFileCache,
} from "../analysis-file-cache.ts";
import { applySessionCacheConfig } from "../session-cache.ts";

describe("session cache limits", () => {
  beforeEach(() => {
    resetSessionCacheLimitState();
    clearAnalysisFileCache();
  });
  afterEach(() => {
    resetSessionCacheLimitState();
    clearAnalysisFileCache();
  });

  it("defaults are conservative (multi-project memory)", () => {
    expect(getSessionCacheLimits({})).toEqual(DEFAULT_SESSION_CACHE_LIMITS);
  });

  it("env wins over project layer", () => {
    setSessionCacheFromProject({ maxFiles: 512 });
    const l = getSessionCacheLimits({
      NUDO_CACHE_MAX_FILES: "32",
    } as NodeJS.ProcessEnv);
    expect(l.maxFiles).toBe(32);
  });

  it("explicit set wins over env (real conflict); env fills unset keys", () => {
    setSessionCacheLimits({ maxFiles: 8 });
    const l = getSessionCacheLimits({
      NUDO_CACHE_MAX_FILES: "32",
      NUDO_CACHE_MAX_FNS: "7",
    } as NodeJS.ProcessEnv);
    expect(l.maxFiles).toBe(8); // 显式层压过同键 env
    expect(l.maxFns).toBe(7); // 未显式设置的键仍由 env 提供
  });

  it("env argument is honoured on every call, not only the first", () => {
    expect(getSessionCacheLimits({} as NodeJS.ProcessEnv).maxFiles).toBe(
      DEFAULT_SESSION_CACHE_LIMITS.maxFiles,
    );
    expect(getSessionCacheLimits({ NUDO_CACHE_MAX_FILES: "0" } as NodeJS.ProcessEnv).maxFiles).toBe(0);
    expect(getSessionCacheLimits({ NUDO_CACHE_MAX_FILES: "off" } as NodeJS.ProcessEnv).maxFiles).toBe(
      0,
    );
    expect(getSessionCacheLimits({} as NodeJS.ProcessEnv).maxFiles).toBe(
      DEFAULT_SESSION_CACHE_LIMITS.maxFiles,
    );
  });

  it("NUDO_CACHE_MAX_FILES=off disables file cache", () => {
    resetSessionCacheLimitState();
    const l = getSessionCacheLimits({
      NUDO_CACHE_MAX_FILES: "off",
    } as NodeJS.ProcessEnv);
    expect(l.maxFiles).toBe(0);
  });

  it("file LRU respects maxFiles and 0 disables writes", () => {
    setSessionCacheLimits({ maxFiles: 2 });
    analysisCacheSet("/a", "s1", "k", 1);
    analysisCacheSet("/b", "s2", "k", 2);
    analysisCacheSet("/c", "s3", "k", 3);
    expect(getAnalysisFileCacheSize()).toBe(2);
    expect(analysisCacheGet("/a", "s1", "k")).toBeUndefined();
    expect(analysisCacheGet("/c", "s3", "k")).toBe(3);

    setSessionCacheLimits({ maxFiles: 0 });
    analysisCacheSet("/d", "s4", "k", 4);
    expect(analysisCacheGet("/d", "s4", "k")).toBeUndefined();
  });

  it("overwriting an existing key refreshes its LRU position (BUG-012)", () => {
    setSessionCacheLimits({ maxFiles: 2 });
    analysisCacheSet("/a", "s1", "k", 1);
    analysisCacheSet("/b", "s1", "k", 2);
    // 编辑后重算 /a：覆盖写必须刷新为最近使用（与 BoundedLruMap.set 一致）
    analysisCacheSet("/a", "s2", "k", 3);
    analysisCacheSet("/c", "s1", "k", 4); // 容量 2：逐出 /b，而不是刚写过的 /a
    expect(analysisCacheGet("/a", "s2", "k")).toBe(3);
    expect(analysisCacheGet("/b", "s1", "k")).toBeUndefined();
    expect(getAnalysisFileCacheSize()).toBe(2);
  });

  it("maxFiles=0 disables reads too — pre-existing entries stop serving (BUG-012)", () => {
    setSessionCacheLimits({ maxFiles: 2 });
    analysisCacheSet("/a", "s1", "k", 1);
    setSessionCacheLimits({ maxFiles: 0 });
    expect(analysisCacheGet("/a", "s1", "k")).toBeUndefined();
  });

  it("trim drops entries when limit shrinks", () => {
    setSessionCacheLimits({ maxFiles: 8 });
    for (let i = 0; i < 8; i++) analysisCacheSet(`/f${i}`, `s${i}`, "k", i);
    expect(getAnalysisFileCacheSize()).toBe(8);
    setSessionCacheLimits({ maxFiles: 2 });
    trimAnalysisFileCache();
    expect(getAnalysisFileCacheSize()).toBe(2);
  });

  it("applySessionCacheConfig wires package.json layer and trims", () => {
    setSessionCacheLimits(null);
    setSessionCacheFromProject(null);
    // 先用默认 64 装满 8 条，再经 package.json 层压到 3
    for (let i = 0; i < 8; i++) analysisCacheSet(`/p${i}`, `s${i}`, "k", i);
    expect(getAnalysisFileCacheSize()).toBe(8);
    const l = applySessionCacheConfig({ sessionCache: { maxFiles: 3 } });
    expect(l.maxFiles).toBe(3);
    expect(getAnalysisFileCacheSize()).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// 分析内存预算：按字节封顶会话缓存的驻留（条数上限约束不住条目大小）
// ---------------------------------------------------------------------------
describe("analysis memory budget", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    setAnalysisMemoryBudget(undefined);
    resetAllAnalysisCaches();
  });

  /** 三个依赖层各留可观测的条目：收割层（d.ts → Abs）/ 模块求值层 / 解析层（AST） */
  function primeDependencyLayers(dir: string): void {
    writeTmpFiles(dir, {
      "node_modules/leftpad/package.json": `{"name":"leftpad","types":"index.d.ts"}\n`,
      "node_modules/leftpad/index.d.ts": `export declare function leftpad(s: string, n: number): string;\n`,
      "util.js": `export function inc(x) { return x + 1; }\n`,
      "other.js": `export function dec(x) { return x - 1; }\n`,
      "main.js": `import { inc } from "./util.js";\nimport { dec } from "./other.js";\nexport function go(n) { return inc(dec(n)); }\n`,
    });
    bareSpecToAbsModules("leftpad", join(dir, "main.js"));
    parseSource("export const probe = 1;\n");
  }

  async function analyze(dir: string, name: string) {
    const file = join(dir, name);
    return analyzeFileAsync(file, readFileSync(file, "utf8"));
  }

  /** 把 `process.memoryUsage().heapUsed` 钉成可控值（状态机测试不依赖真实堆） */
  let heapUsed = 0;
  function pinHeapUsed(): void {
    const real = process.memoryUsage();
    vi.spyOn(process, "memoryUsage").mockImplementation(() => ({ ...real, heapUsed }));
  }

  const kindsOf = (n: number): AnalysisMemoryRelease["kind"][] =>
    Array.from({ length: n }, () => releaseAnalysisCachesUnderMemoryPressure().kind);

  it("is off until a host wires a budget: nothing is released", async () => {
    const dir = tmpProject("nudo-membudget-off-");
    primeDependencyLayers(dir);
    await analyze(dir, "main.js");
    const before = [getParseSourceCacheSize(), getHarvestCacheSize(), getAbsModuleCacheSize()];
    expect(before.every((n) => n > 0)).toBe(true);
    expect(releaseAnalysisCachesUnderMemoryPressure()).toEqual({ kind: "none" });
    expect([getParseSourceCacheSize(), getHarvestCacheSize(), getAbsModuleCacheSize()]).toEqual(before);
  });

  it("over budget: drops the parse and harvest layers, keeps the modules the last analysis used", async () => {
    const dir = tmpProject("nudo-membudget-cold-");
    primeDependencyLayers(dir);
    await analyze(dir, "main.js");
    expect(getAbsModuleCacheSize()).toBe(2);
    setAnalysisMemoryBudget(1);
    const seen: AnalysisMemoryRelease[] = [];
    const off = onAnalysisMemoryRelease((r) => seen.push(r));
    expect(releaseAnalysisCachesUnderMemoryPressure()).toMatchObject({
      kind: "cold",
      budgetBytes: 1,
      evictedModules: 0,
    });
    off();
    expect(getParseSourceCacheSize()).toBe(0);
    expect(getHarvestCacheSize()).toBe(0);
    expect(getAbsModuleCacheSize(), "util.js + other.js 都被最近一轮分析用到").toBe(2);
    expect(seen.map((r) => r.kind)).toEqual(["cold"]);
  });

  it("evicts only the dependency modules the last analysis did not use", async () => {
    const dir = tmpProject("nudo-membudget-generations-");
    primeDependencyLayers(dir);
    writeTmpFiles(dir, {
      "again.js": `import { inc } from "./util.js";\nexport function again(n) { return inc(n); }\n`,
      "third.js": `import { inc } from "./util.js";\nimport { dec } from "./other.js";\nexport function both(n) { return inc(dec(n)); }\n`,
    });
    await analyze(dir, "main.js"); // 用到 util.js + other.js
    await analyze(dir, "again.js"); // 只用到 util.js
    expect(getAbsModuleCacheSize()).toBe(2);
    setAnalysisMemoryBudget(1);
    expect(releaseAnalysisCachesUnderMemoryPressure()).toMatchObject({
      kind: "cold",
      evictedModules: 1,
    });
    expect(getAbsModuleCacheSize()).toBe(1);
    // 被逐出的模块在下一次需要它的分析里重新求值，结论照常
    const r = await analyze(dir, "third.js");
    expect(getAbsModuleCacheSize()).toBe(2);
    expect(r.diagnostics.map((d) => d.code)).not.toContain("nudo:internal");
  });

  it("releases are spaced by a cooldown of two file boundaries", () => {
    pinHeapUsed();
    setAnalysisMemoryBudget(1000);
    heapUsed = 1500;
    expect(kindsOf(3)).toEqual(["cold", "none", "none"]);
    // 第二个窗口仍然超预算 ⇒ 升级（见下一条用例）
    expect(kindsOf(3)).toEqual(["all", "none", "none"]);
  });

  it("a second pressured window in a row escalates to a full session reset", () => {
    pinHeapUsed();
    setAnalysisMemoryBudget(1000);
    heapUsed = 1500;
    expect(releaseAnalysisCachesUnderMemoryPressure().kind).toBe("cold");
    expect(kindsOf(2)).toEqual(["none", "none"]);
    // 冷释放之后活跃堆仍达预算 ⇒ 残留不在冷条目里 ⇒ 整个会话缓存清空
    expect(releaseAnalysisCachesUnderMemoryPressure().kind).toBe("all");
    expect(kindsOf(2)).toEqual(["none", "none"]);
    // 全清之后窗口计数归零：下一轮又是冷释放
    expect(releaseAnalysisCachesUnderMemoryPressure().kind).toBe("cold");
  });

  it("escalation keeps warm dependency modules when non-module caches drop live heap under budget", async () => {
    const dir = tmpProject("nudo-membudget-progressive-");
    primeDependencyLayers(dir);
    await analyze(dir, "main.js");
    expect(getAbsModuleCacheSize()).toBe(2);

    // 第一窗口：冷释放（读 2 次：预判 + 强制 GC 后）
    let read = 0;
    const real = process.memoryUsage();
    const sequence = [1500, 1500, 1500, 1500, 900];
    vi.spyOn(process, "memoryUsage").mockImplementation(() => ({
      ...real,
      heapUsed: sequence[Math.min(read++, sequence.length - 1)]!,
    }));
    setAnalysisMemoryBudget(1000);
    expect(releaseAnalysisCachesUnderMemoryPressure().kind).toBe("cold");
    expect(kindsOf(2)).toEqual(["none", "none"]);
    // 第二窗口：渐进式全清只丢非模块层，活跃堆复判落回预算内 ⇒ 热依赖模块留下
    const release = releaseAnalysisCachesUnderMemoryPressure();
    expect(release).toMatchObject({ kind: "cold", budgetBytes: 1000, evictedModules: 0 });
    expect(getAbsModuleCacheSize()).toBe(2);
    expect(getParseSourceCacheSize()).toBe(0);
    expect(getHarvestCacheSize()).toBe(0);
  });

  it("escalation clears warm dependency modules when live heap stays over budget", async () => {
    const dir = tmpProject("nudo-membudget-escalate-modules-");
    primeDependencyLayers(dir);
    await analyze(dir, "main.js");
    expect(getAbsModuleCacheSize()).toBe(2);

    pinHeapUsed();
    setAnalysisMemoryBudget(1000);
    heapUsed = 1500;
    expect(releaseAnalysisCachesUnderMemoryPressure().kind).toBe("cold");
    expect(getAbsModuleCacheSize()).toBe(2);
    expect(kindsOf(2)).toEqual(["none", "none"]);
    expect(releaseAnalysisCachesUnderMemoryPressure().kind).toBe("all");
    expect(getAbsModuleCacheSize()).toBe(0);
  });

  it("a boundary whose live heap is under budget starts the escalation over", () => {
    pinHeapUsed();
    setAnalysisMemoryBudget(1000);
    heapUsed = 1500;
    expect(releaseAnalysisCachesUnderMemoryPressure().kind).toBe("cold");
    kindsOf(2);
    heapUsed = 900; // 强制 GC 之后活跃堆落回预算之下 ⇒ 压力不持续
    expect(releaseAnalysisCachesUnderMemoryPressure().kind).toBe("none");
    heapUsed = 1500;
    expect(releaseAnalysisCachesUnderMemoryPressure().kind).toBe("cold");
  });

  it("heap over budget from uncollected garbage alone releases nothing", () => {
    const real = process.memoryUsage();
    let reads = 0;
    // 第 1 次读（判定前）超预算，强制 GC 之后的读数落回预算内：全是垃圾
    vi.spyOn(process, "memoryUsage").mockImplementation(() => ({
      ...real,
      heapUsed: reads++ === 0 ? 1500 : 500,
    }));
    setAnalysisMemoryBudget(1000);
    expect(releaseAnalysisCachesUnderMemoryPressure()).toEqual({ kind: "none" });
    expect(reads).toBe(2);
  });

  it("an armed budget yields a macrotask turn at each async analysis boundary", async () => {
    const dir = tmpProject("nudo-membudget-yield-");
    writeTmpFiles(dir, { "a.js": `export function inc(x) { return x + 1; }\n` });
    // V8 的 WeakRef 保活表要到微任务队列清空才清空：批处理宿主若只靠 await
    // 衔接，被引擎 WeakRef 持有过的大对象图整批保活。边界上让出宏任务是回收的前提。
    let macrotaskRan = false;
    setImmediate(() => {
      macrotaskRan = true;
    });
    setAnalysisMemoryBudget(1);
    await analyze(dir, "a.js");
    expect(macrotaskRan).toBe(true);
  });

  it("invalid budgets are off; the default budget is a quarter of the heap limit", () => {
    pinHeapUsed();
    heapUsed = Number.MAX_SAFE_INTEGER;
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      setAnalysisMemoryBudget(bad);
      expect(getAnalysisMemoryBudget()).toBeUndefined();
    }
    expect(releaseAnalysisCachesUnderMemoryPressure()).toEqual({ kind: "none" });
    expect(defaultAnalysisMemoryBudgetBytes()).toBe(
      Math.floor(getHeapStatistics().heap_size_limit / 4),
    );
  });
});

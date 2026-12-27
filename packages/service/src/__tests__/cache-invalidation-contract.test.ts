/**
 * Host cache-invalidation contract — docs/design/cache-invalidation.md.
 * Anchors C1–C8 pin natural miss, host eviction, residual gap, and path-env clear.
 */
import { describe, it, expect, afterEach } from "vitest";
import { writeFileSync, utimesSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import {
  analyzeFile,
  analyzeFileAsync,
  clearAnalysisSessionCaches,
  clearPathEnvCaches,
  evictAnalysisCachesForFiles,
  evictAbsModuleCacheFiles,
  evictAnalysisFileCacheForFiles,
  evictEvalCacheForFiles,
  evictFnAnalysisCacheForFiles,
  getAnalysisFileCacheSize,
  getPathEnvCacheSizes,
  getAnalysisSession,
  defaultAbsLoadModule,
  type AnalysisResult,
} from "@nudojs/service";
import {
  analysisCacheGet,
  analysisCacheSet,
  isAnalysisFileCacheStale,
  markAnalysisFileCacheStaleForFiles,
} from "../analysis-file-cache.ts";
import { formatShape } from "@nudojs/core";
import { tmpProject } from "./tmp-project.ts";

afterEach(() => {
  clearAnalysisSessionCaches();
});

function caseResultOf(result: AnalysisResult, fnName: string, caseName: string): string {
  const fn = result.functions.find((f) => f.name === fnName);
  const c = fn?.cases.find((x) => x.name === caseName);
  if (!c) throw new Error(`missing case ${fnName}/${caseName}`);
  return formatShape(c.abs);
}

const MAIN = `
const util = require("./util.js");
/**
 * @nudo:case "t" (1)
 */
function go(n) {
  return util.inc(n);
}
`;

/** 2 层图（DESIGN-002）：entry e.js → mid m.js → leaf z.js */
const MID = `
const z = require("./z.js");
export function wrap(x) {
  return z.base(x);
}
`;

const ENTRY2 = `
const m = require("./m.js");
/**
 * @nudo:case "t" (1)
 */
function go(n) {
  return m.wrap(n);
}
`;

function tmpGraph(): { dir: string; depPath: string; mainPath: string; tSec: number } {
  const dir = tmpProject("nudo-cic-");
  const depPath = join(dir, "util.js");
  const mainPath = join(dir, "main.js");
  writeFileSync(depPath, `export function inc(x) { return x + 1; }\n`);
  writeFileSync(mainPath, MAIN);
  // Pin whole-second mtime BEFORE first analyze so absModuleCache stores this fingerprint.
  const tSec = Math.floor(Date.now() / 1000);
  utimesSync(depPath, tSec, tSec);
  return { dir, depPath, mainPath, tSec };
}

/** same-length body edit + restore pinned mtime → abs-module stat fingerprint unchanged */
function editDepPinned(depPath: string, tSec: number, to: number): void {
  const before = statSync(depPath);
  writeFileSync(depPath, `export function inc(x) { return x + ${to}; }\n`);
  utimesSync(depPath, tSec, tSec);
  const after = statSync(depPath);
  expect(after.mtimeMs).toBe(before.mtimeMs);
  expect(after.size).toBe(before.size);
}

/** 2 层依赖图：e.js → m.js → z.js（叶子内容可编辑；m 是会话缓存的中间模块） */
function tmpGraph2(): { dir: string; zPath: string; mPath: string; ePath: string } {
  const dir = tmpProject("nudo-cic2-");
  const zPath = join(dir, "z.js");
  const mPath = join(dir, "m.js");
  const ePath = join(dir, "e.js");
  writeFileSync(zPath, `export function base(x) { return x + 1; }\n`);
  writeFileSync(mPath, MID);
  writeFileSync(ePath, ENTRY2);
  return { dir, zPath, mPath, ePath };
}

describe("host cache-invalidation contract", () => {
  it("C1: size-changing dep edit is a natural miss without host eviction", () => {
    clearAnalysisSessionCaches();
    const { depPath, mainPath } = tmpGraph();
    expect(caseResultOf(analyzeFile(mainPath, MAIN), "go", "t")).toBe("2");
    writeFileSync(depPath, `export function inc(x) { return x + 99; }\n`);
    expect(caseResultOf(analyzeFile(mainPath, MAIN), "go", "t")).toBe("100");
  });

  it("C2: evictAnalysisCachesForFiles refreshes after transitive dep change (2-layer)", () => {
    clearAnalysisSessionCaches();
    const { zPath, ePath } = tmpGraph2();
    expect(caseResultOf(analyzeFile(ePath, ENTRY2), "go", "t")).toBe("2");
    writeFileSync(zPath, `export function base(x) { return x + 99; }\n`);
    // 宿主契约只报入口（dependents-only）：中间模块 m.js 的 abs-module 条目
    // 不被逐出，其子树内容指纹必须自行翻转（DESIGN-002；改前此处陈旧命中 "2"）。
    evictAnalysisCachesForFiles([ePath]);
    expect(caseResultOf(analyzeFile(ePath, ENTRY2), "go", "t")).toBe("100");
  });

  it("C3: same-size pinned-mtime dep edit is stale under dependents-only eviction", () => {
    clearAnalysisSessionCaches();
    const { depPath, mainPath, tSec } = tmpGraph();
    expect(caseResultOf(analyzeFile(mainPath, MAIN), "go", "t")).toBe("2");
    editDepPinned(depPath, tSec, 2);
    // Residual gap (docs/design/cache-invalidation.md §3.1):
    // absModuleCache is mtimeMs+size keyed — dependents-only eviction does not
    // drop dep entries, so the fresh body is not observed. Do NOT "fix" this
    // assert without updating the design doc + host matrix.
    evictAnalysisCachesForFiles([mainPath]);
    expect(caseResultOf(analyzeFile(mainPath, MAIN), "go", "t")).toBe("2");
  });

  it("C4: evictAbsModuleCacheFiles(dep) + evictAnalysisCachesForFiles(entry) recovers", () => {
    clearAnalysisSessionCaches();
    const { depPath, mainPath, tSec } = tmpGraph();
    expect(caseResultOf(analyzeFile(mainPath, MAIN), "go", "t")).toBe("2");
    editDepPinned(depPath, tSec, 2);
    evictAbsModuleCacheFiles([depPath]);
    evictAnalysisCachesForFiles([mainPath]);
    expect(caseResultOf(analyzeFile(mainPath, MAIN), "go", "t")).toBe("3");
  });

  it("C5: clearAnalysisSessionCaches is a full reset including residual gap", () => {
    clearAnalysisSessionCaches();
    const { depPath, mainPath, tSec } = tmpGraph();
    expect(caseResultOf(analyzeFile(mainPath, MAIN), "go", "t")).toBe("2");
    editDepPinned(depPath, tSec, 2);
    clearAnalysisSessionCaches();
    expect(caseResultOf(analyzeFile(mainPath, MAIN), "go", "t")).toBe("3");
  });

  it("C6: evictAnalysisCachesForFiles clears path-env caches", async () => {
    clearAnalysisSessionCaches();
    const dir = tmpProject("nudo-cic-env-");
    writeFileSync(
      join(dir, "custom.env.ts"),
      `import { numLit } from "@nudojs/core";
export function defineEnv() {
  return { globals: { MAGIC: numLit(99) } };
}
`,
    );
    const main = `/// @nudo:env ./custom.env.ts

/**
 * @nudo:case "t" ()
 */
function getMagic() {
  return MAGIC;
}
`;
    const mainPath = join(dir, "main.js");
    writeFileSync(mainPath, main, "utf-8");
    const result = await analyzeFileAsync(mainPath, main);
    expect(caseResultOf(result, "getMagic", "t")).toBe("99");
    expect(getPathEnvCacheSizes().byPath).toBeGreaterThan(0);

    evictAnalysisCachesForFiles([mainPath]);
    const sizes = getPathEnvCacheSizes();
    expect(sizes.byPath).toBe(0);
    expect(sizes.byKey).toBe(0);
    expect(sizes.baseDirs).toBe(0);
  });

  it("C7: AnalysisSession.evictForDependents is the same host contract (2-layer)", () => {
    clearAnalysisSessionCaches();
    const { zPath, ePath } = tmpGraph2();
    expect(caseResultOf(analyzeFile(ePath, ENTRY2), "go", "t")).toBe("2");
    writeFileSync(zPath, `export function base(x) { return x + 99; }\n`);
    getAnalysisSession().evictForDependents([ePath]);
    expect(caseResultOf(analyzeFile(ePath, ENTRY2), "go", "t")).toBe("100");
  });

  it("C8: clearAnalysisSessionCaches refreshes after dep change", () => {
    clearAnalysisSessionCaches();
    const { depPath, mainPath } = tmpGraph();
    expect(caseResultOf(analyzeFile(mainPath, MAIN), "go", "t")).toBe("2");
    writeFileSync(depPath, `export function inc(x) { return x + 5; }\n`);
    clearAnalysisSessionCaches();
    expect(caseResultOf(analyzeFile(mainPath, MAIN), "go", "t")).toBe("6");
  });

  it("C9: LSP-style dirty loop (changed-file abs-module eviction only) is fresh on 2-layer graphs", () => {
    clearAnalysisSessionCaches();
    const { zPath, ePath } = tmpGraph2();
    expect(caseResultOf(analyzeFile(ePath, ENTRY2), "go", "t")).toBe("2");
    writeFileSync(zPath, `export function base(x) { return x + 99; }\n`);
    // 镜像 lsp/src/validation.ts 脏传播循环：dependent 只清 file/fn/eval 缓存，
    // abs-module 只逐出变更文件 z 自身——m.js 条目靠子树内容指纹翻转（DESIGN-002）。
    evictEvalCacheForFiles([ePath]);
    evictAnalysisFileCacheForFiles([ePath]);
    evictFnAnalysisCacheForFiles([ePath]);
    clearPathEnvCaches();
    evictAbsModuleCacheFiles([zPath]);
    expect(caseResultOf(analyzeFile(ePath, ENTRY2), "go", "t")).toBe("100");
  });

  it("C10: LSP-style dirty loop is fresh on a module cycle (cycle members stay out of the session cache)", () => {
    clearAnalysisSessionCaches();
    const dir = tmpProject("nudo-cic-cycle-");
    const aPath = join(dir, "a.js");
    const bPath = join(dir, "b.js");
    const ePath = join(dir, "e.js");
    writeFileSync(aPath, `import { b } from "./b.js";\nexport function fa(x) {\n  return x + b;\n}\n`);
    writeFileSync(bPath, `import { fa } from "./a.js";\nexport const b = 1;\n`);
    const entry = `import { fa } from "./a.js";\n/**\n * @nudo:case "t" (1)\n */\nfunction go(n) {\n  return fa(n);\n}\n`;
    writeFileSync(ePath, entry, "utf-8");
    expect(caseResultOf(analyzeFile(ePath, entry), "go", "t")).toBe("2");
    // 环成员不进会话缓存（DESIGN-002 fail-closed 契约不变）：只逐出入口侧缓存、
    // 不逐出任何环成员时，变更成员 b 也必须反映到下一轮。
    writeFileSync(bPath, `import { fa } from "./a.js";\nexport const b = 10;\n`);
    evictEvalCacheForFiles([ePath]);
    evictAnalysisFileCacheForFiles([ePath]);
    evictFnAnalysisCacheForFiles([ePath]);
    clearPathEnvCaches();
    evictAbsModuleCacheFiles([bPath]);
    expect(caseResultOf(analyzeFile(ePath, entry), "go", "t")).toBe("11");
  });

  /**
   * 只计**模块图组装**（evalAbsModuleGraph 遍历）发起的装载询问次数，按
   * (spec, fromFile) 记。依赖指纹 BFS（loadModuleDepsFingerprint）也经同一
   * loader 读盘——按调用栈区分（遍历内 loader ← evalDep（命中校验 / miss 重
   * 装载）← buildModulesForFile ← … ← evalAbsModuleGraph）。
   */
  function graphAskCountingLoader(asks: Map<string, number>) {
    return (spec: string, fromFile: string): string | undefined => {
      if ((new Error().stack ?? "").includes("evalAbsModuleGraph")) {
        const k = `${spec}@${basename(fromFile)}`;
        asks.set(k, (asks.get(k) ?? 0) + 1);
      }
      return defaultAbsLoadModule(spec, fromFile);
    };
  }

  it("C13: soft eviction reuses comment-only edits, misses semantic edits, and keeps LSP hard eviction", () => {
    clearAnalysisSessionCaches();
    const { mainPath } = tmpGraph();
    expect(caseResultOf(analyzeFile(mainPath, MAIN), "go", "t")).toBe("2");
    expect(getAnalysisFileCacheSize()).toBe(1);

    // 宿主脏集逐出是软失效：条目留在缓存里，等下次分析 fresh 复核 dep 指纹。
    evictAnalysisCachesForFiles([mainPath]);
    expect(getAnalysisFileCacheSize()).toBe(1);
    expect(isAnalysisFileCacheStale(mainPath)).toBe(true);

    // 尾部普通注释不进 stableAnalyzeKeySource；复核后同键复用并清 stale。
    const commented = `${MAIN}\n// comment-only edit\n`;
    expect(caseResultOf(analyzeFile(mainPath, commented), "go", "t")).toBe("2");
    expect(isAnalysisFileCacheStale(mainPath)).toBe(false);

    // 真语义编辑仍 miss 重算。
    const semantic = MAIN.replace("util.inc(n)", "util.inc(n) + 10");
    expect(caseResultOf(analyzeFile(mainPath, semantic), "go", "t")).toBe("12");

    // LSP 直接调用的是硬逐出：条目立即消失。
    expect(evictAnalysisFileCacheForFiles([mainPath])).toBe(1);
    expect(getAnalysisFileCacheSize()).toBe(0);
  });

  it("C14: soft-stale marker is idempotent, overwritten by set, and dropped with entry", () => {
    clearAnalysisSessionCaches();
    const path = "/tmp/nudo-soft-marker.js";
    analysisCacheSet(path, "src", "aux", 1);
    expect(markAnalysisFileCacheStaleForFiles([path])).toBe(1);
    expect(markAnalysisFileCacheStaleForFiles([path])).toBe(0);
    expect(isAnalysisFileCacheStale(path)).toBe(true);
    // 软失效不改可读快照；调用方自己的 fresh 复核决定是否复用。
    expect(analysisCacheGet(path, "src", "aux")).toBe(1);
    // 重新写入新条目会清掉旧 stale（新结果本身是刚重算的）。
    analysisCacheSet(path, "src2", "aux", 2);
    expect(isAnalysisFileCacheStale(path)).toBe(false);
    markAnalysisFileCacheStaleForFiles([path]);
    expect(evictAnalysisFileCacheForFiles([path])).toBe(1);
    expect(isAnalysisFileCacheStale(path)).toBe(false);
  });

  it("C11: one analysis composes the dependency graph once across entries — wide graph (dep fingerprint truncated ⇒ eval memo disabled)", () => {
    clearAnalysisSessionCaches();
    const dir = tmpProject("nudo-cic-once-");
    // 66 个直接依赖（> 依赖指纹节点上限 64）⇒ depKey=null ⇒ 跨入口的 eval memo
    // 整体禁用。此前每个入口都重组整张依赖图（dogfood：descriptor.ts 25 个导出
    // ⇒ 23 次全图重走，热缓存时每次都对全部依赖做命中校验）；现在一次分析内
    // 同 (文件, loader, 源码) 的图只组一次。
    const N = 66;
    for (let i = 0; i < N; i++) {
      writeFileSync(join(dir, `m${i}.js`), `export const v${i} = ${i};\n`);
    }
    const entry = `${Array.from({ length: N }, (_, i) => `import { v${i} } from "./m${i}.js";`).join("\n")}\n${["f1", "f2", "f3"]
      .map((f, i) => `/**\n * @nudo:case "t" ()\n */\nfunction ${f}() {\n  return v0 + ${i};\n}\n`)
      .join("")}`;
    const ePath = join(dir, "e.js");
    writeFileSync(ePath, entry, "utf-8");
    const asks = new Map<string, number>();
    const result = analyzeFile(ePath, entry, undefined, undefined, graphAskCountingLoader(asks));
    for (const f of ["f1", "f2", "f3"]) {
      // 跨模块的加法不折叠成字面量：只钉「入口确有非 unknown 的 case」
      expect(formatShape(result.functions.find((x) => x.name === f)!.cases[0]!.abs), f).not.toBe("unknown");
    }
    // 每个依赖整轮只被图组装询问一次（基线：1 次组装 + 每入口 1 次命中校验 = 4）
    expect(asks.size).toBe(N);
    expect([...asks.values()].every((n) => n === 1)).toBe(true);
  });

  it("C12: one analysis composes the dependency graph once across entries — per-function mock scopes (distinct eval keys)", () => {
    clearAnalysisSessionCaches();
    const dir = tmpProject("nudo-cic-once-mock-");
    writeFileSync(join(dir, "util.js"), `export function tag(s) {\n  return "[" + s + "]";\n}\n`);
    const entry = `import { tag } from "./util.js";\n/**\n * @nudo:case "t" ()\n */\nfunction f1() {\n  // @nudo:mock fetch = stub().returns("a")\n  return tag(fetch("/x"));\n}\n/**\n * @nudo:case "t" ()\n */\nfunction f2() {\n  // @nudo:mock fetch = stub().returns("b")\n  return tag(fetch("/y"));\n}\n`;
    const ePath = join(dir, "e.js");
    writeFileSync(ePath, entry, "utf-8");
    const asks = new Map<string, number>();
    const result = analyzeFile(ePath, entry, undefined, undefined, graphAskCountingLoader(asks));
    // mock 生效（fetch 被 stub 成字面量串 ⇒ 结果是 string 而非 unknown）
    expect(caseResultOf(result, "f1", "t")).not.toBe("unknown");
    expect(caseResultOf(result, "f2", "t")).not.toBe("unknown");
    // 逐函数的 mock 选择不同 ⇒ eval memo 键不同 ⇒ 此前每个函数各重组一次依赖图
    expect(asks.get("./util.js@e.js")).toBe(1);
  });
});

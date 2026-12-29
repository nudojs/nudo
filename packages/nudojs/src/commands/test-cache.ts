/**
 * `nudo test` 报告磁盘缓存（L1，design-persistent-cache）。
 *
 * 只缓存**可序列化的报告事实**（`CaseJson` + 断言报告数据 + 环境加载失败
 * 记录）——不缓存 Abs / AST / AnalysisResult。键复用 `@nudojs/service` 的
 * `testCacheKey`（源码/侧车/依赖/env/analysis 配置/能力档 + `--both-paths`
 * 选择）；命中前不调用分析器。
 *
 * 边界：
 * - 仅 `nudo.cache` 开启时读写；
 * - 显式 `--from` / `--freeze` / `--abs` 不走缓存；未指定 `--from` 时的默认
 *   包级静态调用点证据按包 usage-site 指纹入键，可安全复用缓存；
 * - 依赖指纹截断或 bare miss ⇒ 不读不写（fail-closed）；
 * - 损坏/版本不符/结构非法条目 ⇒ miss（fail-open 重算）；
 * - 继承 `nudo.cache.sign` 条目签名（`openDiskCache`）。
 */
import { dirname } from "node:path";
import {
  findProjectConfig,
  getPathEnvLoadErrors,
  openDiskCache,
  testCacheKey,
  type AlsoSynthesizeCases,
  type CallRecord,
  type DiskCache,
  type TestReport,
} from "@nudojs/service";
import type { CaseJson } from "@nudojs/service/emit";
import { collectFileCacheInputs } from "./cache-inputs.ts";

export type CachedTestReport = Omit<TestReport, "file">;

export type CachedTestFile = {
  v: 1;
  json: CaseJson;
  report: CachedTestReport;
  analysisErrors: number;
  bothPathsHint: string[];
  envLoadErrors: Array<{ path: string; error: string; baseDir: string }>;
};

export type TestCacheState = {
  disk: DiskCache | undefined;
  key: string | undefined;
  cached: CachedTestFile | undefined;
};

function isCachedTestFile(value: unknown): value is CachedTestFile {
  if (value === null || typeof value !== "object") return false;
  const v = value as Partial<CachedTestFile>;
  if (v.v !== 1) return false;
  if (v.json === null || typeof v.json !== "object") return false;
  if (v.report === null || typeof v.report !== "object") return false;
  const report = v.report as Partial<CachedTestReport>;
  if (
    typeof report.passed !== "number" ||
    typeof report.failed !== "number" ||
    typeof report.unchecked !== "number" ||
    !Array.isArray(report.outcomes) ||
    !Array.isArray(report.caseLines)
  ) {
    return false;
  }
  if (typeof v.analysisErrors !== "number") return false;
  if (!Array.isArray(v.bothPathsHint)) return false;
  if (!Array.isArray(v.envLoadErrors)) return false;
  return true;
}

/**
 * 准备 `test` 磁盘缓存上下文。只有 `nudo.cache` 开启且调用形态允许复用时
 * 才收集依赖/env 并查表；默认（缓存关）快速返回，不改变既有行为。
 */
export async function prepareTestCache(
  filePath: string,
  source: string,
  opts: {
    from?: CallRecord[] | undefined;
    /** Default package static callsite fingerprint (explicit --from leaves it undefined). */
    packageCallsiteFingerprint?: string;
    hasFreeze?: boolean;
    abs?: boolean;
    alsoSynthesizeCases?: AlsoSynthesizeCases | undefined;
  },
): Promise<TestCacheState> {
  if (
    (opts.from !== undefined && opts.packageCallsiteFingerprint === undefined) ||
    opts.hasFreeze === true ||
    opts.abs === true
  ) {
    return { disk: undefined, key: undefined, cached: undefined };
  }
  const proj = findProjectConfig(dirname(filePath));
  const disk = openDiskCache({
    config: proj?.config,
    projectDir: proj?.projectDir,
    namespace: "test",
  });
  if (!disk.enabled) {
    return { disk, key: undefined, cached: undefined };
  }
  const inputs = await collectFileCacheInputs(filePath, source, proj);
  if (!inputs) {
    return { disk, key: undefined, cached: undefined };
  }
  const key = testCacheKey(filePath, source, {
    autoBind: inputs.autoBind,
    ...(proj?.projectDir !== undefined ? { projectDir: proj.projectDir } : {}),
    sidecarContent: inputs.sidecarContent,
    depContents: inputs.depContents,
    projectEnvNames: inputs.projectEnvNames,
    analysisCfg: {
      mode: inputs.aCfg.mode,
      evalMissingSlot: inputs.aCfg.evalMissingSlot,
      callSiteBudget: inputs.aCfg.callSiteBudget,
      maxForks: inputs.aCfg.maxForks,
      diagnostics: inputs.aCfg.diagnostics,
    },
    ...(opts.alsoSynthesizeCases !== undefined
      ? { alsoSynthesizeCases: opts.alsoSynthesizeCases }
      : {}),
    ...(opts.packageCallsiteFingerprint !== undefined
      ? { packageCallsiteFingerprint: opts.packageCallsiteFingerprint }
      : {}),
  });
  const cached = disk.get<unknown>(key);
  return { disk, key, cached: isCachedTestFile(cached) ? cached : undefined };
}

/** 写回成功分析产生的报告缓存；仅成功、未截断、缓存开启时落盘。 */
export function storeTestCache(cache: TestCacheState, entry: CachedTestFile): void {
  if (!cache.disk?.enabled || cache.key === undefined || cache.cached !== undefined) return;
  cache.disk.set(cache.key, entry);
}

/** 供测试/CLI 复用的环境失败读取（目录精确过滤）。 */
export function testEnvLoadErrors(filePath: string): Array<{
  path: string;
  error: string;
  baseDir: string;
}> {
  return getPathEnvLoadErrors(dirname(filePath));
}

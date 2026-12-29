/**
 * `nudo health` 报告磁盘缓存（L1，design-persistent-cache）。
 *
 * 缓存可 JSON 化的 HealthReport 事实（不含 file 展示路径——命中时按当前
 * cwd 重新渲染；configShape 也在命中时按实时项目配置覆盖/清除）。键复用
 * `healthCacheKey`（源码/侧车/依赖/env/analysis 配置/能力档 + 默认包级
 * 静态调用点指纹）。显式 `--from` 注入执行态调用记录时调用方不查不写。
 */
import { dirname } from "node:path";
import {
  findProjectConfig,
  healthCacheKey,
  openDiskCache,
  type DiskCache,
} from "@nudojs/service";
import { collectFileCacheInputs } from "./cache-inputs.ts";
import type { HealthReport } from "./health.ts";

export type CachedHealthReport = Omit<HealthReport, "file">;

export type CachedHealthFile = {
  v: 1;
  report: CachedHealthReport;
};

export type HealthCacheState = {
  disk: DiskCache | undefined;
  key: string | undefined;
  cached: CachedHealthFile | undefined;
};

function isCachedHealthFile(value: unknown): value is CachedHealthFile {
  if (value === null || typeof value !== "object") return false;
  const v = value as Partial<CachedHealthFile>;
  if (v.v !== 1) return false;
  if (v.report === null || typeof v.report !== "object") return false;
  const report = v.report as Partial<CachedHealthReport>;
  if (
    typeof report.functions !== "number" ||
    typeof report.entryOnly !== "number" ||
    !Array.isArray(report.uncovered)
  ) {
    return false;
  }
  return true;
}

export async function prepareHealthCache(
  filePath: string,
  source: string,
  opts: { hasRecords?: boolean; packageCallsiteFingerprint?: string } = {},
): Promise<HealthCacheState> {
  if (opts.hasRecords === true && opts.packageCallsiteFingerprint === undefined) {
    return { disk: undefined, key: undefined, cached: undefined };
  }
  const proj = findProjectConfig(dirname(filePath));
  const disk = openDiskCache({
    config: proj?.config,
    projectDir: proj?.projectDir,
    namespace: "health",
  });
  if (!disk.enabled) {
    return { disk, key: undefined, cached: undefined };
  }
  const inputs = await collectFileCacheInputs(filePath, source, proj);
  if (!inputs) {
    return { disk, key: undefined, cached: undefined };
  }
  const key = healthCacheKey(filePath, source, {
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
    ...(opts.packageCallsiteFingerprint !== undefined
      ? { packageCallsiteFingerprint: opts.packageCallsiteFingerprint }
      : {}),
  });
  const cached = disk.get<unknown>(key);
  return { disk, key, cached: isCachedHealthFile(cached) ? cached : undefined };
}

export function storeHealthCache(cache: HealthCacheState, report: HealthReport): void {
  if (!cache.disk?.enabled || cache.key === undefined || cache.cached !== undefined) return;
  const { file: _file, ...rest } = report;
  cache.disk.set(cache.key, { v: 1, report: rest });
}

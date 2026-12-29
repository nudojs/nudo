/**
 * `contract --emit` 直写分支磁盘缓存（L1，design-persistent-cache）：缓存
 * `emitContract` 的可序列化结果（含 `finalContent`/`diff`/台账/诊断），命中时
 * 跳过分析器与投影自检；仅默认磁盘 loader + 无显式 `--from` / 缓冲源时启用。
 * 默认包级静态调用点证据通过包 usage-site 指纹进入键（显式 `--from` 仍不走
 * 缓存）；结果随输入（源码/侧车/依赖/env/配置/选项/cwd）内容寻址；损坏或
 * 结构非法 fail-open 重算。非 dryRun 命中时由本模块补执行原子写盘，保持写盘副作用。
 */
import { dirname, resolve } from "node:path";
import { extractFileEnvNames } from "@nudojs/core";
import { analysisConfig, contractConfig, findProjectConfig } from "../evaluator/config.ts";
import { collectLoadDepContents } from "../dep-contents.ts";
import { defaultLoadModule } from "../load-module.ts";
import {
  absolutizeEnvSpec,
  getPathEnvDepContents,
  preloadPathEnvs,
} from "../evaluator/env-loader.ts";
import { contractEmitCacheKey, openDiskCache, type DiskCache } from "../disk-cache.ts";
import { withBundlerConfigEnv } from "../bundler-config-context.ts";
import { writeFileAtomic } from "../write-atomic.ts";
import type { EmitContractResult } from "./contract-emit-types.ts";

export type CachedEmitContractResult = Omit<EmitContractResult, "sidecarPath">;

export type EmitCacheState = {
  disk: DiskCache | undefined;
  key: string | undefined;
  cached: CachedEmitContractResult | undefined;
};

function dedupeDepContents(
  items: Array<{ path: string; content: string | null }>,
): Array<{ path: string; content: string | null }> {
  const seen = new Set<string>();
  const out: Array<{ path: string; content: string | null }> = [];
  for (const item of items) {
    if (seen.has(item.path)) continue;
    seen.add(item.path);
    out.push(item);
  }
  return out;
}

function isCachedEmitEntry(
  value: unknown,
): value is { v: 1; result: CachedEmitContractResult } {
  if (value === null || typeof value !== "object") return false;
  const entry = value as Partial<{ v: number; result: unknown }>;
  return entry.v === 1 && isCachedEmitResult(entry.result);
}

function isCachedEmitResult(value: unknown): value is CachedEmitContractResult {
  if (value === null || typeof value !== "object") return false;
  const v = value as Partial<CachedEmitContractResult>;
  if (!Array.isArray(v.written) || !v.written.every((x) => typeof x === "string")) return false;
  if (!Array.isArray(v.skipped)) return false;
  if (typeof v.changed !== "boolean") return false;
  if (!Array.isArray(v.issues)) return false;
  if (typeof v.finalContent !== "string") return false;
  if (v.diff !== undefined && typeof v.diff !== "string") return false;
  if (v.removed !== undefined && !Array.isArray(v.removed)) return false;
  if (v.emptyDefaultTargets !== undefined && typeof v.emptyDefaultTargets !== "boolean") {
    return false;
  }
  return true;
}

export async function prepareEmitCache(
  filePath: string,
  source: string,
  sidecarRaw: string,
  opts: {
    mode: "add" | "update";
    all?: boolean;
    fnNames?: string[];
    records?: unknown;
    packageCallsiteFingerprint?: string;
    source?: string;
    loadModule?: unknown;
  },
): Promise<EmitCacheState> {
  if (
    (opts.records !== undefined && opts.packageCallsiteFingerprint === undefined) ||
    opts.source !== undefined ||
    opts.loadModule !== undefined
  ) {
    return { disk: undefined, key: undefined, cached: undefined };
  }
  const abs = resolve(filePath);
  const proj = findProjectConfig(dirname(abs));
  const disk = openDiskCache({
    config: proj?.config,
    projectDir: proj?.projectDir,
    namespace: "contract-emit",
  });
  if (!disk.enabled) return { disk, key: undefined, cached: undefined };
  const autoBind = contractConfig(proj?.config).autoBind !== false;
  const aCfg = analysisConfig(proj?.config);
  const dep = collectLoadDepContents(abs, source, defaultLoadModule);
  const hasBareMiss = (dep.depContents ?? []).some((d) => d.content == null);
  if (dep.truncated || hasBareMiss) {
    return { disk, key: undefined, cached: undefined };
  }
  const fileEnvBaseDir = dirname(abs);
  const projectEnvBaseDir = proj?.projectDir ?? fileEnvBaseDir;
  const rawProjectEnv = proj?.config.env;
  const projectEnvNames = Array.isArray(rawProjectEnv)
    ? rawProjectEnv.filter((n): n is string => typeof n === "string")
    : [];
  const projectEnvSpec = absolutizeEnvSpec(projectEnvNames, projectEnvBaseDir);
  const fileEnvNames = extractFileEnvNames(source);
  await preloadPathEnvs(projectEnvSpec, projectEnvBaseDir);
  await preloadPathEnvs(fileEnvNames, fileEnvBaseDir);
  const envDepContents = dedupeDepContents([
    ...getPathEnvDepContents(fileEnvBaseDir),
    ...getPathEnvDepContents(projectEnvBaseDir),
  ]);
  const key = contractEmitCacheKey(abs, source, {
    autoBind,
    ...(proj?.projectDir !== undefined ? { projectDir: proj.projectDir } : {}),
    sidecarContent: sidecarRaw,
    depContents: [...(dep.depContents ?? []), ...envDepContents],
    projectEnvNames: withBundlerConfigEnv(abs, [
      ...new Set([...projectEnvSpec, ...fileEnvNames]),
    ]),
    analysisCfg: {
      mode: aCfg.mode,
      evalMissingSlot: aCfg.evalMissingSlot,
      callSiteBudget: aCfg.callSiteBudget,
      maxForks: aCfg.maxForks,
      diagnostics: aCfg.diagnostics,
    },
    mode: opts.mode,
    ...(opts.all !== undefined ? { all: opts.all } : {}),
    ...(opts.fnNames !== undefined ? { fnNames: opts.fnNames } : {}),
    ...(opts.packageCallsiteFingerprint !== undefined
      ? { packageCallsiteFingerprint: opts.packageCallsiteFingerprint }
      : {}),
  });
  const rawCached = disk.get<unknown>(key);
  return {
    disk,
    key,
    cached: isCachedEmitEntry(rawCached) ? rawCached.result : undefined,
  };
}

export function restoreEmitCache(
  cache: EmitCacheState,
  sidecarPath: string,
  dryRun: boolean,
): EmitContractResult | undefined {
  if (cache.cached === undefined) return undefined;
  const result: EmitContractResult = { ...cache.cached, sidecarPath };
  if (result.changed && !dryRun) {
    if (typeof result.finalContent !== "string") return undefined;
    writeFileAtomic(sidecarPath, result.finalContent);
  }
  return result;
}

export function storeEmitCache(cache: EmitCacheState, result: EmitContractResult): void {
  if (!cache.disk?.enabled || cache.key === undefined || cache.cached !== undefined) return;
  const { sidecarPath: _sidecarPath, ...rest } = result;
  cache.disk.set(cache.key, { v: 1, result: rest });
}

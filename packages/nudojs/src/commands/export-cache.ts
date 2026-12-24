/**
 * `nudo export` 整条投影链磁盘缓存（L1，design-persistent-cache）。
 *
 * 只缓存**可 JSON 化的投影结果**：不缓存 Abs / AST / AnalysisResult。
 * 命中前不调用分析器、不加载投影包；输出目录与 `--json` 只影响渲染，
 * 由调用方按当前调用形态重放（写盘副作用重放、display 路径按当前 cwd 重算）。
 *
 * 边界：
 * - 仅 `nudo.cache` 开启时读写；
 * - 依赖指纹截断或 bare miss ⇒ 不读不写（fail-closed）；
 * - 损坏 / 版本不符 / 结构非法条目 ⇒ miss（fail-open 重算）；
 * - 继承 `nudo.cache.sign` 条目签名（`openDiskCache`）。
 */
import { basename, dirname, resolve, sep } from "node:path";
import {
  ANALYSIS_ABI,
  diskCacheSignState,
  exportCacheKey,
  findProjectConfig,
  openDiskCache,
  relativizePath,
  sha256Hex,
  type DiskCache,
} from "@nudojs/service";
import type { ExportFormat, ProjectionFormat } from "../export-format.ts";
import { collectFileCacheInputs } from "./cache-inputs.ts";
import type {
  ProjectionDiagnostic,
  ProjectionEntryReport,
} from "./export/projection-face.ts";

export type CachedExportDts = {
  kind: "dts";
  unpublishedExports: string[];
  chunks: string[];
  unevidencedParams: string[];
  mockWarning?: string;
};

export type CachedExportProjection = {
  kind: "projection";
  format: ProjectionFormat;
  code: string;
  declaration: string;
  diagnostics: ProjectionDiagnostic[];
  entries: ProjectionEntryReport[];
  mockWarning?: string;
};

export type CachedExportPackageDts = {
  kind: "package-dts";
  code: string;
};

export type ExportCacheEntry = CachedExportDts | CachedExportProjection;

export type ExportCacheState = {
  disk: DiskCache | undefined;
  key: string | undefined;
  cached: ExportCacheEntry | undefined;
};

export type PackageDtsCacheState = {
  disk: DiskCache | undefined;
  key: string | undefined;
  cached: CachedExportPackageDts | undefined;
};

export type ExportCachePrepareOptions = {
  format: ExportFormat;
  includeReturn: boolean;
  dialect: string;
  brandRegistry?: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isProjectionDiagnostic(value: unknown): value is ProjectionDiagnostic {
  return (
    isRecord(value) &&
    typeof value.code === "string" &&
    value.severity === "error" &&
    typeof value.entry === "string" &&
    typeof value.path === "string" &&
    typeof value.message === "string"
  );
}

function isProjectionEntry(value: unknown): value is ProjectionEntryReport {
  return (
    isRecord(value) &&
    typeof value.name === "string" &&
    typeof value.ok === "boolean" &&
    typeof value.ident === "string"
  );
}

function isCachedExportEntry(value: unknown, format: ExportFormat): value is ExportCacheEntry {
  if (!isRecord(value) || value.v !== 1) return false;
  if (value.kind === "dts") {
    if (format !== "dts") return false;
    if (
      !isStringArray(value.chunks) ||
      !isStringArray(value.unpublishedExports) ||
      !isStringArray(value.unevidencedParams)
    ) {
      return false;
    }
    if (value.mockWarning !== undefined && typeof value.mockWarning !== "string") return false;
    return true;
  }
  if (value.kind === "projection") {
    if (format === "dts" || value.format !== format) return false;
    if (typeof value.code !== "string" || typeof value.declaration !== "string") return false;
    if (!Array.isArray(value.diagnostics) || !value.diagnostics.every(isProjectionDiagnostic)) {
      return false;
    }
    if (!Array.isArray(value.entries) || !value.entries.every(isProjectionEntry)) return false;
    if (value.mockWarning !== undefined && typeof value.mockWarning !== "string") return false;
    return true;
  }
  return false;
}

function isCachedPackageDtsEntry(value: unknown): value is CachedExportPackageDts {
  if (!isRecord(value) || value.v !== 1 || value.kind !== "package-dts") return false;
  if (typeof value.code !== "string" || value.code.length === 0) return false;
  return true;
}

/**
 * 所属缓存项目（消费者项目）：包契约文件可能位于 `node_modules/<pkg>`，
 * 依赖包自带的 `package.json#nudo` 不是缓存配置的所有者（与 package-contract
 * 图缓存同口径，从 `node_modules` 外沿查找）。
 */
function findCacheProjectConfig(filePath: string): ReturnType<typeof findProjectConfig> {
  let dir = dirname(resolve(filePath));
  if (resolve(filePath).split(sep).includes("node_modules")) {
    for (;;) {
      if (basename(dir) === "node_modules") {
        dir = dirname(dir);
        break;
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return findProjectConfig(dir);
}

/** `nudo.cache.sign` 预检（export 面）：按缓存所属项目解析，覆盖 node_modules 包契约。 */
export function exportCacheSignErrorFor(targetPath: string): string | null {
  const proj = findCacheProjectConfig(targetPath);
  if (!proj?.projectDir) return null;
  const st = diskCacheSignState(proj.config);
  return st.kind === "error" ? st.message : null;
}

/**
 * 准备 export 磁盘缓存上下文。只有 `nudo.cache` 开启且调用形态允许复用时
 * 才收集依赖/env 并查表；默认（缓存关）快速返回，不改变既有行为。
 */
export async function prepareExportCache(
  filePath: string,
  source: string,
  opts: ExportCachePrepareOptions,
): Promise<ExportCacheState> {
  const proj = findCacheProjectConfig(filePath);
  const disk = openDiskCache({
    config: proj?.config,
    projectDir: proj?.projectDir,
    namespace: "export",
  });
  if (!disk.enabled) return { disk, key: undefined, cached: undefined };
  const inputs = await collectFileCacheInputs(filePath, source, proj);
  if (!inputs) return { disk, key: undefined, cached: undefined };
  const key = exportCacheKey(filePath, source, {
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
    format: opts.format,
    includeReturn: opts.includeReturn,
    dialect: opts.dialect,
    ...(opts.brandRegistry !== undefined ? { brandRegistry: opts.brandRegistry } : {}),
  });
  const cached = disk.get<unknown>(key);
  return {
    disk,
    key,
    cached: isCachedExportEntry(cached, opts.format) ? cached : undefined,
  };
}

/** 写回成功投影结果；仅成功、未截断、缓存开启时落盘（结构非法不写）。 */
export function storeExportCache(cache: ExportCacheState, entry: ExportCacheEntry): void {
  if (!cache.disk?.enabled || cache.key === undefined || cache.cached !== undefined) return;
  cache.disk.set(cache.key, { v: 1, ...entry });
}

/**
 * 包契约输入 `export --format dts <file.nudo.js>` 投影结果缓存：键绑定包契约
 * 加载指纹（源码 + 闭包）与 `trusted`；图加载本身已由 `package-contract`
 * 命名空间缓存。
 */
export async function preparePackageDtsCache(
  contractPath: string,
  fingerprint: string,
  opts: { trusted: boolean },
): Promise<PackageDtsCacheState> {
  const proj = findCacheProjectConfig(contractPath);
  const disk = openDiskCache({
    config: proj?.config,
    projectDir: proj?.projectDir,
    namespace: "export",
  });
  if (!disk.enabled) return { disk, key: undefined, cached: undefined };
  const key = sha256Hex(
    [
      ANALYSIS_ABI,
      "export-package-dts",
      relativizePath(resolve(contractPath), proj?.projectDir),
      fingerprint,
      opts.trusted ? "trusted" : "restricted",
    ].join("\0"),
  );
  const cached = disk.get<unknown>(key);
  return {
    disk,
    key,
    cached: isCachedPackageDtsEntry(cached) ? cached : undefined,
  };
}

export function storePackageDtsCache(
  cache: PackageDtsCacheState,
  entry: CachedExportPackageDts,
): void {
  if (!cache.disk?.enabled || cache.key === undefined || cache.cached !== undefined) return;
  cache.disk.set(cache.key, { v: 1, ...entry });
}

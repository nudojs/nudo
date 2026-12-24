/**
 * Babel 配置发现（service 内部；不对外导出）。
 *
 * nudo 在调用 Babel SDK 前先按被分析文件解析项目配置。这里只负责：
 * 1. 决定 Babel root（向上找 `babel.config.*`；否则最近的 package.json）；
 * 2. 调 `loadPartialConfigSync` 读取用户 Babel 配置；
 * 3. 缓存纯“无配置”结果，并对已发现配置文件做 mtime/size 指纹检查。
 *
 * 编译器实现与插件注入见 `babel-transform.ts`。
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { CallerMetadata, PartialConfig } from "@babel/core";
import { isNodeModulesPath } from "@nudojs/core";
import { fromDirOf, resolvePathAbs } from "../path-fast.ts";
import { BoundedLruMap, memoizeDepFingerprintEpoch } from "@nudojs/core/internal";
import { babelNodeRequire, getBabelCore } from "./core.ts";

const BABEL_CONFIG_FILENAMES = [
  "babel.config.js",
  "babel.config.cjs",
  "babel.config.mjs",
  "babel.config.json",
  "babel.config.json5",
  "babel.config.yaml",
  "babel.config.yml",
  "babel.config.ts",
  "babel.config.cts",
  "babel.config.mts",
] as const;

const BABELRC_FILENAMES = [
  ".babelrc",
  ".babelrc.js",
  ".babelrc.cjs",
  ".babelrc.mjs",
  ".babelrc.json",
  ".babelrc.json5",
  ".babelrc.yaml",
  ".babelrc.yml",
  ".babelrc.ts",
  ".babelrc.cts",
  ".babelrc.mts",
] as const;

/**
 * 传给 Babel 的 caller 能力声明。
 *
 * - `supportsStaticESM` 让 `@babel/preset-env` 等按调用方保留 ESM；
 * - nudo 自身的模块图/静态导出面依赖 ESM 语法，不能默认按 bundle 目标
 *   把模块改写成 CJS。
 */
export const NUDO_BABEL_CALLER: CallerMetadata = {
  name: "nudo",
  supportsStaticESM: true,
  supportsDynamicImport: true,
  supportsTopLevelAwait: true,
  supportsExportNamespaceFrom: true,
};

export type BabelConfigState = {
  partial: PartialConfig;
  /** Babel 配置文件 stat 指纹 + Babel 版本；用于编译缓存失效。 */
  fingerprint: string;
};

type ConfigCacheEntry =
  | { kind: "none" }
  | {
      kind: "config";
      partial: PartialConfig;
      trackedFiles: string[];
      filesFingerprint: string;
      fingerprint: string;
    };

/** partial.options.plugins/presets 里的 Babel 描述项 / ConfigItem 形状（服务内部只读这部分）。 */
type ResolvedConfigItem = {
  value?: unknown;
  options?: Record<string, unknown> | false;
  dirname?: string;
  file?: { request?: string; resolved?: string };
};

const configCache = new BoundedLruMap<ConfigCacheEntry>(256);
/** 目录级“无 Babel 配置”缓存，避免同一目录每个文件都跑一次 config 解析。 */
const noConfigDirs = new BoundedLruMap<true>(512);

/** 清空配置发现缓存（测试隔离 / 宿主 watch 配置变化时调用）。 */
export function clearBabelConfigCache(): void {
  configCache.clear();
  noConfigDirs.clear();
}

/** Babel 配置缓存键：文件名 + 当前 env（Babel 的 env 解析依赖这两个环境变量）。 */
function configCacheKey(filename: string): string {
  return `${filename}\u0000${process.env.BABEL_ENV ?? ""}\u0000${process.env.NODE_ENV ?? ""}`;
}

/** 路径是否值得尝试 Babel（避免对 node_modules 与 JSON/声明文件做无意义探测）。 */
function isBabelEligiblePath(filename: string): boolean {
  if (!filename) return false;
  if (isNodeModulesPath(filename)) return false;
  if (/\.d\.[cm]?ts$/i.test(filename)) return false;
  return /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/i.test(filename);
}

/**
 * 从被分析文件向上确定 Babel root：
 * - 先找最近的 `babel.config.*`（Babel 的 root config 只在该目录生效）；
 * - 没有时用最近的 package.json 目录；都没有则用文件所在目录。
 */
function findBabelRoot(filename: string): string {
  const fileDir = dirname(resolve(filename));
  let dir = fileDir;
  let packageDir: string | undefined;
  for (;;) {
    if (BABEL_CONFIG_FILENAMES.some((name) => existsSync(join(dir, name)))) {
      return dir;
    }
    if (packageDir === undefined && existsSync(join(dir, "package.json"))) {
      packageDir = dir;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return packageDir ?? fileDir;
}

function statFilesFingerprint(files: Iterable<string>): string {
  const entries: string[] = [];
  for (const file of [...files].sort()) {
    const st = statSync(file, { throwIfNoEntry: false });
    entries.push(
      st === undefined
        ? `${file}:missing`
        : `${file}:${st.mtimeMs}:${st.size}`,
    );
  }
  return entries.length === 0 ? "none" : entries.join("|");
}

/**
 * 快速判断路径链上是否存在 Babel 配置候选，避免无配置项目加载 Babel SDK。
 *
 * 覆盖 `babel.config.*`、`.babelrc*` 与 package.json 的 `babel` 字段；
 * 存在候选时才让 Babel 自己做完整配置解析/合并。
 */
function hasBabelConfigCandidate(filename: string): boolean {
  let dir = dirname(resolve(filename));
  for (;;) {
    if (BABEL_CONFIG_FILENAMES.some((name) => existsSync(join(dir, name)))) return true;
    if (BABELRC_FILENAMES.some((name) => existsSync(join(dir, name)))) return true;
    const packageJson = join(dir, "package.json");
    if (existsSync(packageJson)) {
      try {
        const text = readFileSync(packageJson, "utf-8");
        if (/"babel"\s*:/.test(text)) return true;
      } catch {
        // package.json 不可读：保守交给 Babel 处理，不在此伪造无配置。
        return true;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return false;
}

/**
 * Babel 用 Node 的 require 缓存加载 `.cjs`/`.js` 配置；配置文件内容变化后
 * 清掉对应缓存，否则重新 `loadPartialConfigSync` 仍拿到旧配置对象。
 * JSON 配置由 Babel 自己的 mtime 缓存处理；清 require 缓存对其无副作用。
 */
function clearConfigRequireCache(files: Iterable<string>): void {
  for (const file of files) {
    try {
      delete babelNodeRequire.cache[resolve(file)];
    } catch {
      // 非 CJS / 路径解析失败：没有 require 缓存条目可清，继续保持原错误路径。
    }
  }
}

/** 单个配置项（数组形态取首项）解析到的本地模块文件。 */
function resolvedModuleFileOf(item: unknown): string | undefined {
  let target = item;
  if (Array.isArray(target)) target = target[0];
  if (!target || typeof target !== "object") return undefined;
  const resolved = (target as ResolvedConfigItem).file?.resolved;
  return typeof resolved === "string" && resolved.length > 0 ? resolve(resolved) : undefined;
}

/**
 * 从 `loadPartialConfigSync` 的描述项收集已解析的本地插件 / 预设模块文件。
 * `partial.files` 只含配置文件本身；插件/预设模块自己的变更不在其中。
 */
function resolvedPluginPresetFiles(partial: PartialConfig): string[] {
  const files = new Set<string>();
  for (const kind of ["plugins", "presets"] as const) {
    const items = partial.options[kind];
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      const resolved = resolvedModuleFileOf(item);
      if (resolved !== undefined) files.add(resolved);
    }
  }
  return [...files].sort();
}

function unwrapBabelModuleExport(mod: unknown): unknown {
  if (mod && typeof mod === "object") {
    const rec = mod as Record<PropertyKey, unknown>;
    if (rec.__esModule === true || rec[Symbol.toStringTag] === "Module") {
      return rec.default !== undefined ? rec.default : mod;
    }
  }
  return mod;
}

/**
 * Babel 自己会按配置对象/描述项缓存已加载的插件/预设模块：仅清 Node 的
 * `require.cache` 对 JSON / package.json 配置（配置值被 Babel 静态缓存）不够。
 * 这里在检测到被跟踪文件变化后重建带 `file.resolved` 的描述项，让最新模块
 * 函数进入本次转换；`.cjs` 配置重新 require 时已拿到新模块，直接复用避免二次
 * 执行模块顶层副作用。
 */
function refreshResolvedConfigItems(partial: PartialConfig): PartialConfig {
  const files = resolvedPluginPresetFiles(partial);
  if (files.length === 0) return partial;
  const babel = getBabelCore();
  const freshByFile = new Map<string, unknown>();
  const loadFresh = (resolved: string, currentValue: unknown): unknown => {
    const cached = babelNodeRequire.cache[resolved];
    if (cached !== undefined) {
      const cachedValue = unwrapBabelModuleExport(cached.exports);
      if (cachedValue === currentValue) return currentValue;
    }
    if (!freshByFile.has(resolved)) {
      try {
        delete babelNodeRequire.cache[resolved];
      } catch {
        // 无缓存条目 / 路径解析失败：交给 require 继续走原错误路径。
      }
      freshByFile.set(resolved, unwrapBabelModuleExport(babelNodeRequire(resolved)));
    }
    return freshByFile.get(resolved);
  };
  const rebuild = (items: unknown, type: "plugin" | "preset"): unknown => {
    if (!Array.isArray(items)) return items;
    return items.map((item) => {
      const resolved = resolvedModuleFileOf(item);
      if (resolved === undefined) return item;
      let target = item;
      if (Array.isArray(target)) target = target[0];
      const current = target as ResolvedConfigItem;
      const value = loadFresh(resolved, current.value);
      if (value === current.value) return item;
      const options = current.options;
      return babel.createConfigItemSync(
        [value, options && typeof options === "object" ? options : {}],
        { type, dirname: current.dirname ?? dirname(resolved) },
      );
    });
  };
  return {
    ...partial,
    options: {
      ...partial.options,
      plugins: rebuild(partial.options.plugins, "plugin") as never,
      presets: rebuild(partial.options.presets, "preset") as never,
    },
    hasFilesystemConfig: () => partial.hasFilesystemConfig(),
  };
}

/**
 * 解析文件适用的 Babel 配置；无配置 / 非 Babel 适用路径返回 null。
 *
 * 已发现配置的 stat 指纹变化时重新加载；纯“无配置”结果按目录/文件缓存，
 * 需要检测运行期间新增配置文件时由宿主调用 `clearBabelConfigCache`。
 */
/** Whether Babel config discovery already knows this file's directory has no config. */
export function isBabelConfigAbsentForDir(filename: string): boolean {
  if (!filename || !isBabelEligiblePath(filename)) return false;
  const resolved = resolvePathAbs(filename);
  const envSuffix = `${process.env.BABEL_ENV ?? ""}\u0000${process.env.NODE_ENV ?? ""}`;
  const dirKey = `${fromDirOf(resolved)}\u0000${envSuffix}`;
  return noConfigDirs.has(dirKey);
}

export function getBabelConfigState(filename: string | undefined): BabelConfigState | null {
  if (!filename || !isBabelEligiblePath(filename)) return null;
  const resolved = resolvePathAbs(filename);
  const envSuffix = `${process.env.BABEL_ENV ?? ""}\u0000${process.env.NODE_ENV ?? ""}`;
  const dirKey = `${fromDirOf(resolved)}\u0000${envSuffix}`;
  if (noConfigDirs.has(dirKey)) return null;
  const key = configCacheKey(resolved);
  let refreshResolved = false;
  const hit = configCache.get(key);
  if (hit !== undefined) {
    if (hit.kind === "none") return null;
    const currentFiles = memoizeDepFingerprintEpoch(
      `babel:validate:${hit.filesFingerprint}:${hit.trackedFiles.join("\u0000")}`,
      () => statFilesFingerprint(hit.trackedFiles),
    );
    if (currentFiles === hit.filesFingerprint) {
      return { partial: hit.partial, fingerprint: hit.fingerprint };
    }
    clearConfigRequireCache(hit.trackedFiles);
    configCache.delete(key);
    refreshResolved = true;
  }

  if (!hasBabelConfigCandidate(resolved)) {
    configCache.set(key, { kind: "none" });
    noConfigDirs.set(dirKey, true);
    return null;
  }

  const root = findBabelRoot(resolved);
  const babel = getBabelCore();
  const partial = babel.loadPartialConfigSync({
    filename: resolved,
    cwd: root,
    root,
    caller: NUDO_BABEL_CALLER,
  });
  if (partial === null) {
    // 文件被 Babel ignore 等边界情况：本次不启用 Babel，但**不能**把整个
    // 目录缓存成“无配置”——同目录其它文件可能仍适用配置。
    configCache.set(key, { kind: "none" });
    return null;
  }
  if (!partial.hasFilesystemConfig()) {
    configCache.set(key, { kind: "none" });
    noConfigDirs.set(dirKey, true);
    return null;
  }
  noConfigDirs.delete(dirKey);
  const resolvedModuleFiles = resolvedPluginPresetFiles(partial);
  const trackedFiles = [
    ...new Set([...partial.files].map((file) => resolve(file)).concat(resolvedModuleFiles)),
  ].sort();
  const filesFingerprint = statFilesFingerprint(trackedFiles);
  const fingerprint = [
    "babel",
    babel.version,
    filesFingerprint,
    process.env.BABEL_ENV ?? "",
    process.env.NODE_ENV ?? "",
  ].join("|");
  // 重新加载路径（配置文件、插件或预设模块变更）：清过 require 缓存后，JSON /
  // package.json 配置仍可能命中 Babel 的描述项缓存 ⇒ 重建插件/预设项拿到最新模块。
  const effectivePartial = refreshResolved ? refreshResolvedConfigItems(partial) : partial;
  configCache.set(key, {
    kind: "config",
    partial: effectivePartial,
    trackedFiles,
    filesFingerprint,
    fingerprint,
  });
  return { partial: effectivePartial, fingerprint };
}

/**
 * 项目源工具链发现（service 内部）。
 *
 * 优先级：Babel 配置（既有行为，`babel/config.ts`）最高；无适用 Babel 配置时
 * 探测 Vite/esbuild / tsup / SWC 项目信号：
 * - 配置文件：`vite.config.*` / `tsup.config.*` / `.swcrc`；
 * - package.json 依赖：`vite` / `esbuild` / `tsup` / `@swc/core`。
 *
 * 只做轻量探测与 stat/版本指纹，不加载工具链 SDK（`esbuild` / `@swc/core`
 * 在真正转换时才按需 require）；无信号项目零额外开销。缓存按目录 + env，
 * 跟踪目录 mtime（配置创建/删除）与被发现配置/package.json 的 mtime+size
 * （配置修改）以及 SDK 版本，配置变化即重新探测/失效。
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fromDirOf, resolvePathAbs } from "../path-fast.ts";
import { isNodeModulesPath } from "@nudojs/core";
import { BoundedLruMap, memoizeDepFingerprintEpoch } from "@nudojs/core/internal";
import {
  clearBabelConfigCache,
  getBabelConfigState,
  isBabelConfigAbsentForDir,
  type BabelConfigState,
} from "../babel/config.ts";
import { isBundlerConfigFile } from "../bundler-config-context.ts";

const VITE_CONFIG_FILENAMES = [
  "vite.config.js",
  "vite.config.cjs",
  "vite.config.mjs",
  "vite.config.ts",
  "vite.config.cts",
  "vite.config.mts",
] as const;

const TSUP_CONFIG_FILENAMES = [
  "tsup.config.js",
  "tsup.config.cjs",
  "tsup.config.mjs",
  "tsup.config.ts",
  "tsup.config.cts",
  "tsup.config.mts",
] as const;

const SWC_CONFIG_FILENAMES = [".swcrc"] as const;

export type BabelProjectToolchainState = {
  kind: "babel";
  fingerprint: string;
  babel: BabelConfigState;
};

export type NonBabelProjectToolchainState = {
  kind: "swc" | "esbuild";
  /** 实际提供转换能力的包/配置来源（诊断用）：vite / esbuild / tsup / swc。 */
  provider: "vite" | "esbuild" | "tsup" | "swc";
  fingerprint: string;
  root: string;
  /** 确立工具链信号的配置文件（`vite.config.*` / `tsup.config.*` / `.swcrc`）路径（若有）。 */
  configFile?: string;
  /** 项目内可解析到的 SDK 入口（缺失 ⇒ undefined；转换时 fail-closed）。 */
  sdkEntry?: string;
  /** SDK 版本（指纹组成 / 诊断用）。 */
  sdkVersion?: string;
};

export type ProjectToolchainState =
  | BabelProjectToolchainState
  | NonBabelProjectToolchainState;

type DetectionResult = {
  state: NonBabelProjectToolchainState | null;
  trackedFiles: string[];
  filesFingerprint: string;
};

type ConfigCacheEntry = DetectionResult;

const configCache = new BoundedLruMap<ConfigCacheEntry>(512);

/** 清空非 Babel 工具链配置发现缓存。 */
export function clearNonBabelToolchainCache(): void {
  configCache.clear();
}

/** 清空全部源工具链配置发现缓存（Babel + 非 Babel）。 */
export function clearToolchainConfigCache(): void {
  clearBabelConfigCache();
  clearNonBabelToolchainCache();
}

/** 路径是否可能是源转换目标（与 Babel 自动发现同口径）。 */
function isSourceToolchainEligiblePath(filename: string): boolean {
  if (!filename) return false;
  if (isNodeModulesPath(filename)) return false;
  if (/\.d\.[cm]?ts$/i.test(filename)) return false;
  return /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/i.test(filename);
}

/** 非 Babel 工具链需要做源码转换的扩展名（JSX/TSX 与 TS；纯 JS 保持既有路径）。 */
export function isToolchainTransformExtension(filename: string): boolean {
  return /\.(?:[cm]?ts|tsx|jsx)$/i.test(filename);
}

function statFilesFingerprint(files: Iterable<string>): string {
  const entries: string[] = [];
  for (const file of [...files].sort()) {
    const st = statSync(file, { throwIfNoEntry: false });
    entries.push(
      st === undefined ? `${file}:missing` : `${file}:${st.mtimeMs}:${st.size}`,
    );
  }
  return entries.length === 0 ? "none" : entries.join("|");
}

function envSuffix(): string {
  return `${process.env.NODE_ENV ?? ""}\u0000${process.env.SWC_ENV ?? ""}`;
}

function configCacheKey(dir: string): string {
  return `${dir}\u0000${envSuffix()}`;
}

type PackageSignals = {
  vite: boolean;
  esbuild: boolean;
  tsup: boolean;
  swc: boolean;
};

function readPackageSignals(packageJsonPath: string): PackageSignals | undefined {
  try {
    const parsed = JSON.parse(readFileSync(packageJsonPath, "utf-8")) as {
      dependencies?: Record<string, unknown>;
      devDependencies?: Record<string, unknown>;
      peerDependencies?: Record<string, unknown>;
      optionalDependencies?: Record<string, unknown>;
    };
    const names = new Set<string>();
    for (const table of [
      parsed.dependencies,
      parsed.devDependencies,
      parsed.peerDependencies,
      parsed.optionalDependencies,
    ]) {
      if (!table || typeof table !== "object") continue;
      for (const name of Object.keys(table)) names.add(name);
    }
    return {
      vite: names.has("vite"),
      esbuild: names.has("esbuild"),
      tsup: names.has("tsup"),
      swc: names.has("@swc/core"),
    };
  } catch {
    return undefined;
  }
}

type SdkResolution = {
  entry?: string;
  version?: string;
  versionFile?: string;
};

function packageVersionOf(entry: string): { version?: string; versionFile?: string } {
  let dir = dirname(entry);
  for (let i = 0; i < 16; i++) {
    const pkgPath = join(dir, "package.json");
    if (existsSync(pkgPath)) {
      try {
        const parsed = JSON.parse(readFileSync(pkgPath, "utf-8")) as { version?: unknown };
        if (typeof parsed.version === "string") {
          return { version: parsed.version, versionFile: pkgPath };
        }
      } catch {
        /* 读不到版本：版本号按 missing 进指纹，不阻断转换探测 */
      }
      return { versionFile: pkgPath };
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return {};
}

/** 仅按项目目录树找 node_modules 包（不回落到 NODE_PATH/全局安装）。 */
function findLocalPackageDir(startDir: string, name: string): string | undefined {
  const segments = name.split("/");
  let dir = startDir;
  for (;;) {
    const candidate = join(dir, "node_modules", ...segments);
    if (existsSync(join(candidate, "package.json"))) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

function resolveLocalPackage(startDir: string, name: string): string | undefined {
  const packageDir = findLocalPackageDir(startDir, name);
  if (packageDir === undefined) return undefined;
  try {
    // 从该包自身目录解析入口：优先本地包自身，不用全局/环境 NODE_PATH。
    const req = createRequire(join(packageDir, "package.json"));
    return req.resolve(name);
  } catch {
    return undefined;
  }
}

function resolveSdk(
  kind: NonBabelProjectToolchainState["kind"],
  root: string,
  fallbackProvider: NonBabelProjectToolchainState["provider"],
): SdkResolution & { provider?: NonBabelProjectToolchainState["provider"] } {
  if (kind === "swc") {
    const entry = resolveLocalPackage(root, "@swc/core");
    if (entry === undefined) return { provider: "swc" };
    const version = packageVersionOf(entry);
    return { entry, version: version.version, versionFile: version.versionFile, provider: "swc" };
  }
  const direct = resolveLocalPackage(root, "esbuild");
  if (direct !== undefined) {
    const version = packageVersionOf(direct);
    return { entry: direct, version: version.version, versionFile: version.versionFile, provider: "esbuild" };
  }
  for (const provider of ["vite", "tsup"] as const) {
    const hostEntry = resolveLocalPackage(root, provider);
    if (hostEntry === undefined) continue;
    const nested = resolveLocalPackage(dirname(hostEntry), "esbuild");
    if (nested !== undefined) {
      const version = packageVersionOf(nested);
      return { entry: nested, version: version.version, versionFile: version.versionFile, provider };
    }
    return { provider };
  }
  return { provider: fallbackProvider };
}

type DirProbe = {
  kind: NonBabelProjectToolchainState["kind"] | null;
  provider?: NonBabelProjectToolchainState["provider"];
  configFile?: string;
  files: string[];
};

function findFirstExisting(dir: string, names: readonly string[]): string | undefined {
  for (const name of names) {
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function probeDir(dir: string): DirProbe {
  const files: string[] = [];
  const swcConfig = findFirstExisting(dir, SWC_CONFIG_FILENAMES);
  const viteConfig = findFirstExisting(dir, VITE_CONFIG_FILENAMES);
  const tsupConfig = findFirstExisting(dir, TSUP_CONFIG_FILENAMES);
  if (swcConfig !== undefined) files.push(swcConfig);
  if (viteConfig !== undefined) files.push(viteConfig);
  if (tsupConfig !== undefined) files.push(tsupConfig);
  const packageJsonPath = join(dir, "package.json");
  let packageSignals: PackageSignals | undefined;
  if (existsSync(packageJsonPath)) {
    files.push(packageJsonPath);
    packageSignals = readPackageSignals(packageJsonPath);
  }
  if (swcConfig !== undefined) {
    return { kind: "swc", provider: "swc", configFile: swcConfig, files };
  }
  if (viteConfig !== undefined) {
    return { kind: "esbuild", provider: "vite", configFile: viteConfig, files };
  }
  if (tsupConfig !== undefined) {
    return { kind: "esbuild", provider: "tsup", configFile: tsupConfig, files };
  }
  if (packageSignals?.vite === true) {
    return { kind: "esbuild", provider: "vite", files };
  }
  if (packageSignals?.esbuild === true) {
    return { kind: "esbuild", provider: "esbuild", files };
  }
  if (packageSignals?.tsup === true) {
    return { kind: "esbuild", provider: "tsup", files };
  }
  if (packageSignals?.swc === true) {
    return { kind: "swc", provider: "swc", files };
  }
  return { kind: null, files };
}
function detectForDir(startDir: string): DetectionResult {
  // tracked = 目录 mtime + 发现文件（用于缓存失效校验，新增/删除配置也能发现）；
  // contentFiles = 真正影响工具链配置指纹的文件（不含目录，避免无关文件创建
  // 让全项目工具链指纹翻转）。
  const tracked = new Set<string>();
  const contentFiles = new Set<string>();
  let found: {
    kind: NonBabelProjectToolchainState["kind"];
    provider: NonBabelProjectToolchainState["provider"];
    configFile?: string;
  } | null = null;
  let dir = startDir;
  for (;;) {
    const probed = probeDir(dir);
    tracked.add(dir);
    for (const file of probed.files) {
      tracked.add(file);
      contentFiles.add(file);
    }
    if (probed.kind !== null) {
      found = {
        kind: probed.kind,
        provider: probed.provider ?? (probed.kind === "swc" ? "swc" : "esbuild"),
        ...(probed.configFile !== undefined ? { configFile: probed.configFile } : {}),
      };
      break;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (found === null) {
    const trackedFiles = [...tracked].sort();
    return {
      state: null,
      trackedFiles,
      filesFingerprint: statFilesFingerprint(trackedFiles),
    };
  }
  const sdk = resolveSdk(found.kind, dir, found.provider);
  if (sdk.versionFile !== undefined) {
    tracked.add(sdk.versionFile);
    contentFiles.add(sdk.versionFile);
  }
  const trackedFiles = [...tracked].sort();
  const filesFingerprint = statFilesFingerprint(trackedFiles);
  const contentFingerprint = statFilesFingerprint(contentFiles);
  const fingerprint = [
    `${found.kind}-toolchain`,
    sdk.provider ?? found.provider,
    dir,
    contentFingerprint,
    `sdk=${sdk.version ?? "missing"}`,
    process.env.NODE_ENV ?? "",
    ...(found.kind === "swc" ? [process.env.SWC_ENV ?? ""] : []),
  ].join("|");
  const state: NonBabelProjectToolchainState = {
    kind: found.kind,
    provider: sdk.provider ?? found.provider,
    fingerprint,
    root: dir,
    ...(found.configFile !== undefined ? { configFile: found.configFile } : {}),
    ...(sdk.entry !== undefined ? { sdkEntry: sdk.entry } : {}),
    ...(sdk.version !== undefined ? { sdkVersion: sdk.version } : {}),
  };
  return { state, trackedFiles, filesFingerprint };
}
/**
 * 探测文件适用的非 Babel 工具链；无信号 / 非适用路径返回 null。
 * 只读 fs stat / package.json，不加载 esbuild / @swc/core / vite SDK。
 */
export function getNonBabelToolchainState(
  filename: string | undefined,
): NonBabelProjectToolchainState | null {
  if (!filename || !isSourceToolchainEligiblePath(filename)) return null;
  const resolved = resolvePathAbs(filename);
  const dir = fromDirOf(resolved);
  const key = configCacheKey(dir);
  return memoizeDepFingerprintEpoch(`toolchain:nonbabel:${key}`, () => {
    const hit = configCache.get(key);
    if (hit !== undefined) {
      const current = memoizeDepFingerprintEpoch(
        `toolchain:nonbabel-fp:${key}:${hit.filesFingerprint}:${hit.trackedFiles.join("\u0000")}`,
        () => statFilesFingerprint(hit.trackedFiles),
      );
      if (current === hit.filesFingerprint) {
        return hit.state;
      }
      configCache.delete(key);
    }
    const detected = detectForDir(dir);
    configCache.set(key, detected);
    return detected.state;
  });
}

/**
 * 文件适用的项目源工具链：Babel 配置优先；否则非 Babel（Vite/esbuild/SWC）。
 * 无信号返回 null。用于目标准入 / 模块解析 / 模块图缓存指纹。
 */
export function getProjectToolchainState(
  filename: string | undefined,
): ProjectToolchainState | null {
  if (!filename) return null;
  const resolved = resolvePathAbs(filename);
  const envKey = `${process.env.BABEL_ENV ?? ""}\u0000${process.env.NODE_ENV ?? ""}\u0000${process.env.SWC_ENV ?? ""}`;
  // Once this directory is known to have no Babel config, the project state
  // is only the directory-level non-Babel detection (same for every eligible
  // source file). Share it by directory instead of repeating the full
  // per-file memo lookup for every module.
  if (
    isSourceToolchainEligiblePath(resolved) &&
    isBabelConfigAbsentForDir(resolved)
  ) {
    return memoizeDepFingerprintEpoch(
      `toolchain:project-dir:${fromDirOf(resolved)}\u0000${envKey}`,
      () => getNonBabelToolchainState(resolved),
    );
  }
  return memoizeDepFingerprintEpoch(
    `toolchain:project:${resolved}\u0000${envKey}`,
    () => {
      const babel = getBabelConfigState(resolved);
      if (babel !== null) {
        return { kind: "babel", fingerprint: babel.fingerprint, babel };
      }
      return getNonBabelToolchainState(resolved);
    },
  );
}

/**
 * 目录级项目工具链探测（init 等没有具体源文件路径的调用方）。
 * 用目录内合成的 TSX 探测路径复用 {@link getProjectToolchainState} 的
 * Babel 优先 / Vite-esbuild-SWC 发现逻辑；该探测文件无需存在。
 */
export function getProjectToolchainStateForDir(dir: string): ProjectToolchainState | null {
  if (!dir) return null;
  return getProjectToolchainState(join(resolve(dir), "index.tsx"));
}

/**
 * 文件是否实际需要由工具链转换源码：Babel 配置对全部适用路径生效；
 * 非 Babel 工具链只转换 TS/TSX/JSX（纯 JS 保持既有 nudo 路径）。
 */
export function getTransformToolchainState(
  filename: string | undefined,
  projectState?: ProjectToolchainState | null,
): ProjectToolchainState | null {
  if (!filename) return null;
  const state =
    projectState === undefined ? getProjectToolchainState(filename) : projectState;
  if (state === null) return null;
  if (state.kind === "babel") return state;
  // 打包器配置文件（vite/tsup/esbuild.config.*）与 `.js`/`.mjs` 配置一样
  // 直接交给分析器解析；Vite/tsup 的 esbuild 转换服务的是项目源模块
  // （TSX/JSX 等），不能因为分析配置文件本身而要求项目里可解析到 SDK
  // （否则裸项目分析 vite.config.ts 会因 SDK 缺失报无关的 fail-closed
  // module-throw）。
  if (isBundlerConfigFile(filename)) return null;
  return isToolchainTransformExtension(filename) ? state : null;
}

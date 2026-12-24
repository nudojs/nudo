/**
 * 非 Babel 工具链（Vite/esbuild、SWC）隐式集成（service 内部）。
 *
 * 与 Babel 集成同构：
 * 1. 模块图预扫描前 `prepareNonBabelModule` 转换源码 → 解析出的 JS AST + 最终
 *    静态依赖表（转换后新增依赖如自动 JSX runtime 由模块图解析器装载，无解析器
 *    fail-closed）；
 * 2. `compileWithNonBabel` 对转换后 AST 做既有边界检查后直接 `transpileFileWithMeta`
 *    发射求值代码，同一分析作用域内复用预转换 AST；
 * 3. 转换结果与编译单元按源码 + 工具链配置指纹缓存；SDK 按项目根动态解析，
 *    无硬依赖。
 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { File } from "@babel/types";
import { parse } from "@nudojs/parser";
import {
  BoundedLruMap,
  collectDependencySpecsWithMode,
  hashSource,
  transpileFileWithMeta,
  type CompiledSourceUnit,
  type DependencySpecEntry,
  type SourceCompileContext,
} from "@nudojs/core/internal";
import {
  preparedTransformFor,
  type PreparedSourceTransform,
} from "../analysis-source-ast.ts";
import {
  assertTransformedProgramCompatible,
  collectOriginalProgramFacts,
  type BabelSourceFactsHolder,
} from "../babel/guards.ts";
import {
  clearNonBabelToolchainCache,
  getTransformToolchainState,
  type NonBabelProjectToolchainState,
} from "./config.ts";
import { compileCacheKeyFor } from "./compile-cache-key.ts";

const NON_BABEL_INTEGRATION_VERSION = 1;
const MAX_COMPILED_UNITS = 512;
const MAX_PREPARED_TRANSFORMS = 256;

type NonBabelSdk = {
  transformSync?: (source: string, options?: Record<string, unknown>) => {
    code?: string;
  };
};

const compiledCache = new BoundedLruMap<CompiledSourceUnit>(MAX_COMPILED_UNITS);
const preparedTransformCache = new BoundedLruMap<WeakRef<PreparedSourceTransform>>(
  MAX_PREPARED_TRANSFORMS,
);

/** 清空非 Babel 工具链的编译/转换/配置缓存。 */
export function clearNonBabelTransformCache(): void {
  compiledCache.clear();
  preparedTransformCache.clear();
  clearNonBabelToolchainCache();
}

export type NonBabelPreparedModule = {
  transform: PreparedSourceTransform;
  dependencies: readonly DependencySpecEntry[];
};

function readPreparedTransform(key: string): PreparedSourceTransform | undefined {
  const ref = preparedTransformCache.get(key);
  if (ref === undefined) return undefined;
  const transform = ref.deref();
  if (transform === undefined) {
    preparedTransformCache.delete(key);
    return undefined;
  }
  return transform;
}

function cachePreparedTransform(key: string, transform: PreparedSourceTransform): void {
  preparedTransformCache.set(key, new WeakRef(transform));
}

function preparedCacheKey(
  source: string,
  filename: string,
  configFingerprint: string,
): string {
  return [
    `non-babel-prepared-v${NON_BABEL_INTEGRATION_VERSION}`,
    `config=${configFingerprint}`,
    `filename=${filename}`,
    `sourceHash=${hashSource(source)}:${source.length}`,
  ].join("\u0000");
}

function toolchainLabelOf(state: NonBabelProjectToolchainState): string {
  if (state.kind === "swc") return "SWC";
  if (state.provider === "vite") return "Vite/esbuild";
  if (state.provider === "tsup") return "tsup/esbuild";
  return "esbuild";
}

function transformError(state: NonBabelProjectToolchainState, filename: string, err: unknown): Error {
  const detail = err instanceof Error ? err.message : String(err);
  return new Error(
    `nudo ${toolchainLabelOf(state)} toolchain integration: failed to transform ${filename} (fail-closed): ${detail}`,
    err instanceof Error ? { cause: err } : undefined,
  );
}

function requireSdk(
  state: NonBabelProjectToolchainState,
  filename: string,
): NonBabelSdk {
  const label = toolchainLabelOf(state);
  if (state.sdkEntry === undefined) {
    const sdkName = state.kind === "swc" ? "@swc/core" : "esbuild";
    throw new Error(
      `nudo ${label} toolchain integration: ${label} toolchain detected for project root ${state.root}, but ${sdkName} could not be resolved from the project (fail-closed; install it or remove the toolchain config): ${filename}`,
    );
  }
  try {
    const req = createRequire(resolve(state.root, "package.json"));
    const mod = req(state.sdkEntry) as NonBabelSdk;
    if (mod === null || typeof mod !== "object" || typeof mod.transformSync !== "function") {
      throw new Error(`${label} does not expose transformSync`);
    }
    return mod;
  } catch (err) {
    throw transformError(state, filename, err);
  }
}

function swcParserOptions(
  filename: string,
  config: Record<string, unknown>,
): Record<string, unknown> {
  const lower = filename.toLowerCase();
  const ext = /\.[^.]+$/.exec(lower)?.[0] ?? "";
  const isTs = ext === ".ts" || ext === ".tsx" || ext === ".mts" || ext === ".cts";
  const isTsx = ext === ".tsx";
  const isJsx = ext === ".jsx";
  const jsc = (config.jsc ?? {}) as Record<string, unknown>;
  const existingParser = (jsc.parser ?? {}) as Record<string, unknown>;
  if (isTs) {
    return {
      ...existingParser,
      syntax: "typescript",
      tsx: isTsx,
      decorators: existingParser.decorators ?? true,
    };
  }
  return {
    ...existingParser,
    syntax: "ecmascript",
    jsx: isJsx || existingParser.jsx === true,
    decorators: existingParser.decorators ?? true,
  };
}

function readSwcConfig(
  state: NonBabelProjectToolchainState,
  filename: string,
): Record<string, unknown> {
  if (state.configFile === undefined) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(state.configFile, "utf-8"));
  } catch (err) {
    throw transformError(
      state,
      filename,
      new Error(`cannot parse ${state.configFile}: ${err instanceof Error ? err.message : String(err)}`),
    );
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw transformError(state, filename, new Error(`${state.configFile} must contain a JSON object`));
  }
  return parsed as Record<string, unknown>;
}

function transformSourceWithSdk(
  source: string,
  filename: string,
  state: NonBabelProjectToolchainState,
): string {
  const sdk = requireSdk(state, filename);
  if (state.kind === "swc") {
    const config = readSwcConfig(state, filename);
    const jscIn = (config.jsc ?? {}) as Record<string, unknown>;
    const options: Record<string, unknown> = {
      ...config,
      filename,
      sourceMaps: false,
      swcrc: false,
      jsc: {
        ...jscIn,
        parser: swcParserOptions(filename, config),
        target: typeof jscIn.target === "string" ? jscIn.target : "es2020",
      },
      // 保留 ESM：nudo 依赖静态 import/export 语义；绝不强制 CJS。
      module: {
        ...((config.module && typeof config.module === "object"
          ? (config.module as Record<string, unknown>)
          : {}) as Record<string, unknown>),
        type: "es6",
      },
    };
    try {
      const result = sdk.transformSync!(source, options);
      if (typeof result.code !== "string") {
        throw new Error("SWC transform returned no code");
      }
      return result.code;
    } catch (err) {
      throw transformError(state, filename, err);
    }
  }
  const lower = filename.toLowerCase();
  const ext = /\.[^.]+$/.exec(lower)?.[0] ?? "";
  const loader =
    ext === ".tsx" ? "tsx" : ext === ".ts" || ext === ".mts" || ext === ".cts" ? "ts" : "jsx";
  try {
    const result = sdk.transformSync!(source, {
      loader,
      format: "esm",
      target: "esnext",
      jsx: "transform",
      sourcefile: filename,
      logLevel: "silent",
    });
    if (typeof result.code !== "string") {
      throw new Error("esbuild transform returned no code");
    }
    return result.code;
  } catch (err) {
    throw transformError(state, filename, err);
  }
}

function transformWithNonBabel(
  source: string,
  filename: string,
  state: NonBabelProjectToolchainState,
  rawAst: File | undefined,
): PreparedSourceTransform {
  const originalAst = rawAst ?? parse(source, { filename });
  const facts: BabelSourceFactsHolder = {
    collected: true,
    ...collectOriginalProgramFacts(originalAst.program, source),
  };
  const transformed = transformSourceWithSdk(source, filename, state);
  let ast: File;
  try {
    ast = parse(transformed, { filename });
  } catch (err) {
    throw transformError(
      state,
      filename,
      new Error(
        `toolchain output is not parseable JS: ${err instanceof Error ? err.message : String(err)}`,
      ),
    );
  }
  return {
    source,
    filename,
    configFingerprint: state.fingerprint,
    toolchain: state.kind,
    ast,
    facts,
    dependencies: collectDependencySpecsWithMode(ast),
  };
}

/**
 * 模块图预扫描入口：依赖扫描前用项目非 Babel 工具链转换源码并返回最终依赖表。
 * 无工具链 / 不适用返回 undefined；转换失败抛错（模块图调用方回退原依赖扫描，
 * 编译期按 fail-closed 报告同一错误）。
 */
export function prepareNonBabelModule(
  source: string,
  filename: string,
  rawAst: File | undefined,
  state: NonBabelProjectToolchainState,
): NonBabelPreparedModule | undefined {
  const resolved = resolve(filename);
  const key = preparedCacheKey(source, resolved, state.fingerprint);
  const cached = readPreparedTransform(key);
  if (cached !== undefined) {
    return { transform: cached, dependencies: cached.dependencies };
  }
  const prepared = transformWithNonBabel(source, resolved, state, rawAst);
  cachePreparedTransform(key, prepared);
  return { transform: prepared, dependencies: prepared.dependencies };
}

/**
 * 非 Babel 工具链编译入口：转换后 AST 做边界检查并发射求值代码。
 * 转换后新增依赖经宿主模块图解析器装入；无解析器 fail-closed。
 */
export function compileWithNonBabel(
  {
    source,
    options,
    rawAst,
    resolveDependencies,
  }: SourceCompileContext,
  stateOverride?: NonBabelProjectToolchainState,
): CompiledSourceUnit | undefined {
  if (!options.filename) return undefined;
  const filename = resolve(options.filename);
  const state = stateOverride ?? getNonBabelTransformState(filename);
  if (state === null) return undefined;

  const cacheKey = compileCacheKeyFor(
    `non-babel-${state.kind}-v${NON_BABEL_INTEGRATION_VERSION}`,
    source,
    options,
    state.fingerprint,
  );
  if (cacheKey !== undefined) {
    const hit = compiledCache.get(cacheKey);
    if (hit !== undefined) {
      ensureInjectedDependenciesLoaded(hit, resolveDependencies, state);
      return hit;
    }
  }

  let prepared = preparedTransformFor(source, filename, state.fingerprint);
  if (prepared === undefined) {
    const prepKey = preparedCacheKey(source, filename, state.fingerprint);
    prepared = readPreparedTransform(prepKey);
    if (prepared === undefined) {
      prepared = transformWithNonBabel(source, filename, state, rawAst);
      cachePreparedTransform(prepKey, prepared);
    }
  }

  const compatible = assertTransformedProgramCompatible(
    prepared.ast,
    source,
    options,
    prepared.facts,
    state.kind === "swc" ? "SWC" : "Vite/esbuild",
    "names",
  );
  const compiled = transpileFileWithMeta(prepared.ast, options);
  const unit: CompiledSourceUnit = {
    code: compiled.code,
    meta: compiled.meta,
    injectedDependencies: compatible.injectedDependencies,
  };
  ensureInjectedDependenciesLoaded(unit, resolveDependencies, state);
  if (cacheKey !== undefined) compiledCache.set(cacheKey, unit);
  return unit;
}

function getNonBabelTransformState(
  filename: string,
): NonBabelProjectToolchainState | null {
  const state = getTransformToolchainState(filename);
  return state === null || state.kind === "babel" ? null : state;
}

function ensureInjectedDependenciesLoaded(
  unit: CompiledSourceUnit,
  resolveDependencies: SourceCompileContext["resolveDependencies"],
  state: NonBabelProjectToolchainState,
): void {
  const injected = unit.injectedDependencies;
  if (injected === undefined || injected.length === 0) return;
  if (resolveDependencies === undefined) {
    const specs = [...new Set(injected.map((d) => d.spec))].sort();
    throw new Error(
      `nudo ${state.kind === "swc" ? "SWC" : "Vite/esbuild"} toolchain integration: toolchain configuration introduced module dependency(s) ${specs
        .map((spec) => JSON.stringify(spec))
        .join(", ")} that are not imported by the original source, and no module dependency resolver is available for this evaluation (fail-closed).`,
    );
  }
  resolveDependencies(injected);
}

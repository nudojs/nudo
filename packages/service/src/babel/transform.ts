/**
 * Babel 隐式集成（service 内部；不发独立包、不对外暴露插件 API）。
 *
 * 阶段拆成两步，但都由 nudo 调用同一个项目 Babel 配置完成：
 * 1. `prepareBabelModule`：在**模块图依赖扫描前**用 Babel SDK
 *    （`ast: true`, `code: false`）一次转换源文件，产出转换后 AST、原源码事实
 *    和最终静态依赖表；有共享 raw AST 时用 `transformFromAstSync` 跳过 Babel
 *    二次 parse（否则 `transformSync`）。隐式追加的原源码事实插件排在最前；
 *    用户插件删除/改写的 import（如 `import "./style.css"`）直接反映在最终
 *    依赖表中，不会留在模块图里。
 * 2. `compileWithBabel`：对该转换后 AST 做边界检查并调 core
 *    `transpileFileWithMeta` 发射求值代码；同一分析作用域内的 prepared AST
 *    直接复用，不再次 Babel transform。转换后新增依赖仍交给宿主模块图解析器
 *    （无解析器时 fail-closed）。
 *
 * 配置发现/缓存见 `config.ts`：配置、本地插件/预设模块或环境变化会改变
 * `configFingerprint`，从而同时失效 prepared/compiled 缓存与模块图缓存。
 */
import { resolve } from "node:path";
import type { PluginObj, TransformOptions } from "@babel/core";
import type { File, Program } from "@babel/types";
import type { TranspileOptions } from "@nudojs/core";
import {
  BoundedLruMap,
  collectDependencySpecsWithMode,
  getSourceCompiler,
  hashSource,
  setSourceCompiler,
  transpileFileWithMeta,
  type CompiledSourceUnit,
  type DependencySpecEntry,
  type SourceCompileContext,
} from "@nudojs/core/internal";
import type { BabelConfigState } from "./config.ts";
import { clearBabelConfigCache, getBabelConfigState } from "./config.ts";
import { getBabelCore } from "./core.ts";
import {
  assertTransformedProgramCompatible,
  collectOriginalProgramFacts,
  type BabelSourceFactsHolder,
} from "./guards.ts";
import {
  preparedBabelTransformFor,
  type PreparedBabelTransform,
} from "../analysis-source-ast.ts";

const BABEL_INTEGRATION_VERSION = 3;
const MAX_COMPILED_UNITS = 512;
const MAX_PREPARED_TRANSFORMS = 256;

const compiledCache = new BoundedLruMap<CompiledSourceUnit>(MAX_COMPILED_UNITS);
/**
 * 转换后 AST + 最终依赖表的跨分析复用层：WeakRef 值，内存压力下由 GC 回收；
 * 强引用只由当前分析作用域 / 求值调用链持有。命中时依赖扫描与图后处理共享
 * 同一棵转换后树；回收后下次按同一源码/config 重新转换，保持 AST/依赖一致。
 */
const preparedTransformCache = new BoundedLruMap<WeakRef<PreparedBabelTransform>>(
  MAX_PREPARED_TRANSFORMS,
);

/** 清空 Babel 编译/转换/配置缓存（测试隔离 / 宿主 watch 配置变更）。 */
export function clearBabelTransformCache(): void {
  compiledCache.clear();
  preparedTransformCache.clear();
  clearBabelConfigCache();
}

/** 方便测试/诊断观察当前编译单元缓存大小（不暴露为产品 API）。 */
export function getBabelTransformCacheSize(): number {
  return compiledCache.size;
}

/**
 * nudo 隐式源码事实插件（第一顺位）：在用户插件 / preset 做任何转换前记录
 * 原源码事实（运行期 ESM 声明数、静态依赖说明符、import.meta）。必须排在
 * 最前面，否则用户插件改写模块语法后采集不到原始形态。
 */
function createSourceFactsPlugin(source: string, facts: BabelSourceFactsHolder): () => PluginObj {
  return () => ({
    name: "nudo-internal-source-facts",
    visitor: {
      Program(path: { node?: unknown }) {
        if (facts.collected) return;
        facts.collected = true;
        const program = path.node as Program | undefined;
        if (!program) {
          throw new Error("nudo Babel plugin: source facts collected without a Program node");
        }
        Object.assign(facts, collectOriginalProgramFacts(program, source));
      },
    },
  });
}

function readPreparedTransform(
  key: string,
): PreparedBabelTransform | undefined {
  const ref = preparedTransformCache.get(key);
  if (ref === undefined) return undefined;
  const transform = ref.deref();
  if (transform === undefined) {
    preparedTransformCache.delete(key);
    return undefined;
  }
  return transform;
}

function cachePreparedTransform(key: string, transform: PreparedBabelTransform): void {
  preparedTransformCache.set(key, new WeakRef(transform));
}

/** prepared/依赖表缓存键（与编译选项无关：同一 Babel 转换结果可服务不同 nudo 选项）。 */
function preparedCacheKey(
  source: string,
  filename: string,
  configFingerprint: string,
): string {
  return [
    `babel-prepared-v${BABEL_INTEGRATION_VERSION}`,
    `config=${configFingerprint}`,
    `filename=${filename}`,
    `sourceHash=${hashSource(source)}:${source.length}`,
  ].join("\u0000");
}

function transformWithBabel(
  source: string,
  filename: string,
  config: BabelConfigState,
  rawAst: File | undefined,
): PreparedBabelTransform | undefined {
  const partialOptions = config.partial.options;
  const existingPlugins = partialOptions.plugins ?? [];
  const sourceFacts: BabelSourceFactsHolder = {
    collected: false,
    runtimeEsmDecls: 0,
    runtimeEsmImports: 0,
    runtimeEsmExports: 0,
    hasImportMeta: false,
    dependencySpecs: new Set(),
    requireCounts: new Map(),
  };
  const transformOptions: TransformOptions = {
    ...partialOptions,
    filename,
    // 未由用户配置指定时与 Babel 默认的 module 区分：CJS 源码应在脚本语义下
    // 解析，ESM 源仍由 import/export 自动判为 module（与 nudo 自身源类型
    // 规则一致，避免 `.cjs` 合法顶层语法被 module 语法规则误拒）。
    sourceType: partialOptions.sourceType ?? "unambiguous",
    ast: true,
    code: false,
    sourceMaps: false,
    plugins: [createSourceFactsPlugin(source, sourceFacts), ...existingPlugins],
  };
  const result = rawAst
    ? getBabelCore().transformFromAstSync(rawAst, source, transformOptions)
    : getBabelCore().transformSync(source, transformOptions);
  if (result === null) return undefined;
  const file = result.ast as File | null | undefined;
  if (file === null || file === undefined || file.type !== "File" || !file.program) {
    throw new Error("nudo Babel integration: transform did not produce a Babel File AST");
  }
  if (!sourceFacts.collected) {
    throw new Error(
      "nudo Babel integration: original source facts were not collected before transform (fail-closed)",
    );
  }
  return {
    source,
    filename,
    configFingerprint: config.fingerprint,
    ast: file,
    facts: sourceFacts,
    dependencies: collectDependencySpecsWithMode(file),
  };
}

export type BabelPreparedModule = {
  /** 转换后 AST（模块图依赖扫描与后续 nudo 发射/后处理共用）。 */
  transform: PreparedBabelTransform;
  /** 转换后 AST 的最终静态依赖（模块图据此扫描，已反映被删除/改写的 import）。 */
  dependencies: readonly DependencySpecEntry[];
};

/**
 * 模块图预扫描入口：在依赖扫描前用项目 Babel 配置转换源码并返回最终依赖表。
 *
 * - 无适用 Babel 配置 / Babel 忽略该文件 → undefined（调用方走原有源码依赖扫描）；
 * - 转换失败 → 抛错（模块图调用方自行决定是否回退原依赖，编译期仍会按既有
 *   fail-closed 报告同一错误）；
 * - 转换成功 → 转换后 AST 记入弱缓存（JIT 生命周期），依赖表记入强缓存；
 *   同一分析作用域后续的 nudo 发射可直接复用该 AST。
 */
export function prepareBabelModule(
  source: string,
  filename: string,
  rawAst?: File,
  configState?: BabelConfigState | null,
): BabelPreparedModule | undefined {
  const resolved = resolve(filename);
  const config = configState === undefined ? getBabelConfigState(resolved) : configState;
  if (config === null) return undefined;
  const key = preparedCacheKey(source, resolved, config.fingerprint);
  const cachedTransform = readPreparedTransform(key);
  if (cachedTransform !== undefined) {
    return { transform: cachedTransform, dependencies: cachedTransform.dependencies };
  }
  const prepared = transformWithBabel(source, resolved, config, rawAst);
  if (prepared === undefined) return undefined;
  cachePreparedTransform(key, prepared);
  return { transform: prepared, dependencies: prepared.dependencies };
}

/** 当前生效的源编译器是否就是 Babel 集成（宿主测试替换编译器时不走预转换）。 */
export function isBabelTransformActive(): boolean {
  return getSourceCompiler() === compileWithBabel;
}

/**
 * 转换后新增依赖必须在本轮求值前由宿主模块图装载。
 *
 * 无解析器（直接 `runTranspiled` 且未提供带解析器的 modules 表）时保持
 * fail-closed，不能静默把新增 import/require 解析成 unknown；有解析器时
 * 即使编译缓存命中也要把依赖装入**当前**调用方 modules 表（不同入口/宿主
 * 的模块表可能不同）。
 */
function ensureInjectedDependenciesLoaded(
  unit: CompiledSourceUnit,
  resolveDependencies: SourceCompileContext["resolveDependencies"],
): void {
  const injected = unit.injectedDependencies;
  if (injected === undefined || injected.length === 0) return;
  if (resolveDependencies === undefined) {
    const specs = [...new Set(injected.map((d) => d.spec))].sort();
    throw new Error(
      `nudo Babel integration: Babel configuration introduced module dependency(s) ${specs
        .map((spec) => JSON.stringify(spec))
        .join(", ")} that are not imported by the original source, and no module dependency resolver is available for this evaluation (fail-closed).`,
    );
  }
  resolveDependencies(injected);
}

function sortedSet(set: ReadonlySet<string> | undefined): string {
  return set === undefined ? "-" : [...set].sort().join(",");
}

/**
 * 编译缓存键。
 *
 * 任何改变发射结果的选项都必须进键；含 Abs/区间注入表的选项无法做可靠
 * 内容键，保守不缓存（返回 undefined）。`filename` 也进键：Babel overrides
 * 与 nudo parse 模式都可能按文件区分。
 */
function compileCacheKey(
  source: string,
  opts: TranspileOptions,
  configFingerprint: string,
): string | undefined {
  if (
    (opts.replacements !== undefined && opts.replacements.length > 0) ||
    (opts.asOverrides !== undefined && opts.asOverrides.length > 0) ||
    (opts.opaqueOverrides !== undefined && opts.opaqueOverrides.length > 0) ||
    (opts.skips !== undefined && opts.skips.size > 0) ||
    (opts.anchorDeclNodes !== undefined && opts.anchorDeclNodes.size > 0) ||
    opts.unsupportedRecords !== undefined
  ) {
    return undefined;
  }
  const parts = [
    `v=${BABEL_INTEGRATION_VERSION}`,
    `config=${configFingerprint}`,
    `filename=${opts.filename ?? ""}`,
    `sourceHash=${hashSource(source)}:${source.length}`,
    `target=${opts.target ?? ""}`,
    `runtimeImport=${opts.runtimeImport === null ? "null" : (opts.runtimeImport ?? "")}`,
    `mode=${opts.mode ?? ""}`,
    `degrade=${opts.degradeUnsupported === true ? "1" : "0"}`,
    `lenient=${opts.lenientGlobals === true ? "1" : "0"}`,
    `positions=${opts.recordPositions === true ? "1" : "0"}`,
    `cell=${opts.cellPrototype === true ? "1" : opts.cellPrototype === false ? "0" : "auto"}`,
    `cellEnv=${process.env.NUDO_CELL_PROTOTYPE ?? ""}`,
    `asyncGen=${opts.disableAsyncGen === true ? "0" : "1"}`,
    `genLive=${opts.disableGenLive === true ? "0" : "1"}`,
    `iters=${opts.maxLoopIters ?? ""}`,
    `thisParam=${opts.thisParam ?? ""}`,
    `assumeFile=${opts.assumeDirectiveFile === true ? "1" : "0"}`,
    `mockNames=${sortedSet(opts.mockNames)}`,
    `userIds=${sortedSet(opts.userIdents)}`,
    `shadowed=${sortedSet(opts.shadowedIntrinsics)}`,
  ];
  return parts.join("\u0000");
}

/**
 * 用项目 Babel 配置 + 隐式内部集成编译一个源文件。
 *
 * - 未发现适用 Babel 配置 → 返回 undefined（调用方走原有 nudo 路径）；
 * - Babel 配置存在但转换/插件失败 → 抛错（保持模块失败/fail-closed 语义）；
 * - 成功 → 返回直接可用于 `runTranspiled` 的 `{ code, meta }`。
 */
export function compileWithBabel({
  source,
  options,
  rawAst,
  resolveDependencies,
}: SourceCompileContext): CompiledSourceUnit | undefined {
  if (!options.filename) return undefined;
  const filename = resolve(options.filename);
  const config = getBabelConfigState(filename);
  if (config === null) return undefined;

  const cacheKey = compileCacheKey(source, options, config.fingerprint);
  if (cacheKey !== undefined) {
    const hit = compiledCache.get(cacheKey);
    if (hit !== undefined) {
      ensureInjectedDependenciesLoaded(hit, resolveDependencies);
      return hit;
    }
  }

  let prepared = preparedBabelTransformFor(source, filename, config.fingerprint);
  if (prepared === undefined) {
    const prepKey = preparedCacheKey(source, filename, config.fingerprint);
    prepared = readPreparedTransform(prepKey);
    if (prepared === undefined) {
      prepared = transformWithBabel(source, filename, config, rawAst);
      if (prepared === undefined) return undefined;
      cachePreparedTransform(prepKey, prepared);
    }
  }

  const compatible = assertTransformedProgramCompatible(
    prepared.ast,
    source,
    options,
    prepared.facts,
  );
  const compiled = transpileFileWithMeta(prepared.ast, options);
  const unit: CompiledSourceUnit = {
    code: compiled.code,
    meta: compiled.meta,
    injectedDependencies: compatible.injectedDependencies,
  };
  ensureInjectedDependenciesLoaded(unit, resolveDependencies);
  if (cacheKey !== undefined) compiledCache.set(cacheKey, unit);
  return unit;
}

/**
 * 注册 Babel 源编译器（service 模块加载时调用一次）。
 *
 * 只注册内部钩子；core 不依赖 Babel。无 Babel 配置时 `compileWithBabel`
 * 返回 undefined，由 `runTranspiledInner` 回退原有 parse/emit 路径。
 */
export function registerBabelSourceCompiler(): void {
  setSourceCompiler(compileWithBabel);
}

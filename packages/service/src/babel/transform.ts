/**
 * Babel 隐式插件集成（service 内部；不发独立包、不对外暴露插件 API）。
 *
 * 流程：`getBabelConfigState(filename)` 读取项目 Babel 配置 → 调 Babel SDK
 * （`ast: true`, `code: false`）：有共享原源码 AST 时用 `transformFromAstSync`
 * 直接消费（跳过 Babel 二次 parse），否则 `transformSync`；隐式追加 nudo 内部
 * 插件 → 插件在 `post(file)` 里用项目配置转换后的 AST 调 core
 * `transpileFileWithMeta` 直接产出求值代码 `{ code, meta }`，写入
 * `file.metadata.nudo`。
 *
 * 这样 Babel 负责一次 parse / 用户语法转换，nudo 不再二次 parse，也不把
 * Babel 生成的 JS 文本再交给 nudo parser。配置发现/缓存见 `config.ts`。
 */
import { resolve } from "node:path";
import type { BabelFile, PluginObj, TransformOptions } from "@babel/core";
import type { File, Program } from "@babel/types";
import type { TranspileOptions } from "@nudojs/core";
import {
  BoundedLruMap,
  hashSource,
  setSourceCompiler,
  transpileFileWithMeta,
  type CompiledSourceUnit,
  type DependencySpecEntry,
  type SourceCompileContext,
  type TranspileMeta,
} from "@nudojs/core/internal";
import { getBabelCore } from "./core.ts";
import { clearBabelConfigCache, getBabelConfigState } from "./config.ts";
import {
  assertTransformedProgramCompatible,
  collectOriginalProgramFacts,
  type BabelSourceFactsHolder,
} from "./guards.ts";

const NUDO_BABEL_ABI = 2;
const MAX_COMPILED_UNITS = 512;

type NudoBabelMetadata = {
  abi: number;
  code: string;
  meta: TranspileMeta;
  injectedDependencies: DependencySpecEntry[];
};

const compiledCache = new BoundedLruMap<CompiledSourceUnit>(MAX_COMPILED_UNITS);

/** 清空 Babel 编译缓存与配置缓存（测试隔离 / 宿主 watch 配置变更）。 */
export function clearBabelTransformCache(): void {
  compiledCache.clear();
  clearBabelConfigCache();
}

/** 方便测试/诊断观察当前缓存大小（不暴露为产品 API）。 */
export function getBabelTransformCacheSize(): number {
  return compiledCache.size;
}

/**
 * nudo 内部 Babel 插件（第一顺位）：在用户插件 / preset 做任何转换前记录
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

/**
 * nudo 内部 Babel 插件：不导出为公共 API。
 *
 * 在 Babel 的 `post` 阶段运行时，用户配置里的 presets/plugins（TS、JSX、
 * decorators…）已经完成转换；此时直接消费最终 AST，把 nudo 发射结果写进
 * `file.metadata.nudo`。`code: false` 让 Babel 不生成普通 JS 文本。
 */
function createNudoBabelPlugin(
  options: TranspileOptions,
  source: string,
  facts: BabelSourceFactsHolder,
): () => PluginObj {
  return () => ({
    name: "nudo-internal-emit",
    post(file: BabelFile) {
      const ast = file.ast;
      if (!ast) {
        throw new Error("nudo Babel plugin: transformed Babel file has no AST");
      }
      // 保守边界（ESM→CJS / 行内指令失配）：违例直接抛错，沿用模块装载失败
      // fail-closed 与现有回落观测通道。转换后新增的模块依赖（JSX runtime、
      // helper、自定义插件注入 import/require 等）不从源码导入表猜：由
      // compileWithBabel 交给宿主模块图解析器装载，并在无解析器时 fail-closed。
      const compatible = assertTransformedProgramCompatible(ast, source, options, facts);
      const compiled = transpileFileWithMeta(ast as File, options);
      const metadata = file.metadata;
      const unit: NudoBabelMetadata = {
        abi: NUDO_BABEL_ABI,
        code: compiled.code,
        meta: compiled.meta,
        injectedDependencies: compatible.injectedDependencies,
      };
      metadata.nudo = unit;
    },
  });
}

function readNudoMetadata(metadata: Record<string, unknown> | undefined): CompiledSourceUnit {
  const unit = metadata?.nudo as NudoBabelMetadata | undefined;
  if (
    unit === undefined ||
    unit.abi !== NUDO_BABEL_ABI ||
    typeof unit.code !== "string" ||
    unit.meta === undefined
  ) {
    throw new Error(
      `nudo Babel plugin did not emit a valid compiled unit (expected internal ABI ${NUDO_BABEL_ABI})`,
    );
  }
  const injected = unit.injectedDependencies;
  if (
    !Array.isArray(injected) ||
    injected.some(
      (d) =>
        d === null ||
        typeof d !== "object" ||
        typeof d.spec !== "string" ||
        (d.mode !== "import" && d.mode !== "require"),
    )
  ) {
    throw new Error(
      `nudo Babel plugin emitted invalid injected dependency metadata (expected internal ABI ${NUDO_BABEL_ABI})`,
    );
  }
  return {
    code: unit.code,
    meta: unit.meta,
    injectedDependencies: injected,
  };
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
    `abi=${NUDO_BABEL_ABI}`,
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
 * 用项目 Babel 配置 + 隐式 nudo 插件编译一个源文件。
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

  const partialOptions = config.partial.options;
  const existingPlugins = partialOptions.plugins ?? [];
  const sourceFacts: BabelSourceFactsHolder = {
    collected: false,
    runtimeEsmDecls: 0,
    hasImportMeta: false,
    dependencySpecs: new Set(),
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
    plugins: [
      createSourceFactsPlugin(source, sourceFacts),
      ...existingPlugins,
      createNudoBabelPlugin(options, source, sourceFacts),
    ],
  };
  const result = rawAst
    ? getBabelCore().transformFromAstSync(rawAst, source, transformOptions)
    : getBabelCore().transformSync(source, transformOptions);
  if (result === null) {
    return undefined;
  }
  const compiled = readNudoMetadata(result.metadata);
  ensureInjectedDependenciesLoaded(compiled, resolveDependencies);
  if (cacheKey !== undefined) compiledCache.set(cacheKey, compiled);
  return compiled;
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

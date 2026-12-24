/**
 * Host：import 图（相对 + 裸包 harvest）→ Abs 导出表 → 注入入口。
 * 读 fs / 解析路径 / harvest 在这里；core 只收 modules 表。
 */
import "./babel/register.ts";

import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { extractDirectivesQuiet, extractFileEnvNames, parse } from "@nudojs/parser";
import {
  absFunction,
  bindingsOf,
  tryRunTranspiled,
  callTranspiledExportApply,
  hostFnCtorFacet,
  isCjsMainRun,
  namespaceAbsOf,
  noteEvalFallback,
  undefAbs,
  unknown,
  abs,
  type Abs,
  type AbsModuleExports,
} from "@nudojs/core";
import { type File, type Node, type Program } from "@babel/types";
import { bareSpecToAbsModules } from "@nudojs/harvester";
import { resolvePackageContractForSpec, contractExportsToAbsModule } from "./package-contract.ts";
import {
  hashSource,
  stablePathKey,
  clearLiveImportRefreshers,
  BoundedLruMap,
  getSourceCompiler,
  isEsmProgram,
  collectDependencySpecsWithMode,
  memoizeDepFingerprintEpoch,
  parseModeFor,
  type DependencySpecEntry,
} from "@nudojs/core/internal";
import { resolveNpmJsEntryDetailed } from "./evaluator/resolve-npm.ts";
import {
  moduleResolveCandidates,
  loadModuleOutcome,
  resolveModuleFileWithStat,
  ModuleReadError,
  statFingerprint,
  type ModuleLoadOutcome,
} from "./load-module.ts";
import { resolveEvalInjection } from "./eval-injection.ts";
import { enforceSharedWriteBoundary } from "./shared-write-boundary.ts";
import { analysisGeneration } from "./analysis-generation.ts";
import { mockDirectivesToAbsSeeds, mockSeedsToAbsMocks } from "./mock-abs.ts";
import {
  prepareSharedSourceAst,
  preparedTransformFor,
  recordPreparedTransform,
  runWithSharedSourceAstScope,
  sharedSourceAstFor,
  withPreparedTransform,
  type PreparedSourceTransform,
} from "./analysis-source-ast.ts";
import { setModuleDependencyResolver } from "./module-dependency-resolver.ts";
import { withBundlerConfigEnv } from "./bundler-config-context.ts";
import { collectEnvGlobals, collectEnvModules, mergeHarvestUnderEnv } from "./env-modules.ts";
import { absolutizeEnvSpec, pathEnvPreloadFingerprint } from "./evaluator/env-loader.ts";
import { pathEnvContentFingerprint } from "./eval-cache.ts";
import {
  getProjectToolchainState,
  getTransformToolchainState,
  type ProjectToolchainState,
} from "./toolchain/config.ts";
import {
  isToolchainTransformActive,
  prepareToolchainModule,
  type PreparedToolchainModule,
} from "./source-toolchain.ts";

/**
 * 模块 AST 的**源面严格性**（原生 strict mode code 判据）：
 * - ESM（静态 import/export 声明或任意位置 `import.meta`）→ true；
 * - **或** Program 指令序言含 `"use strict"`（CJS 风格脚本首部的指令同样使
 *   整个源 strict——块级函数声明失去 Annex B 提升）；
 * - 其余 CJS/sloppy → false。
 *
 * 与 core 的 `code-text.ts#sourceIsStrict`（B run 模块体 strict 前缀）同口径；
 * ESM 语法判定直接复用 `@nudojs/core/internal` 的 `isEsmProgram`（此前内嵌
 * 逐字拷贝靠头注释互称同口径）。host 侧按**已解析的 AST**判定（不重扫文本、
 * 不按函数猜，指令是字符串字面量、文本扫描看不见）。AST 由 core 的
 * parseSource LRU 复用 ⇒ 按对象身份缓存，同一模块 AST 只走一次。
 */
const strictByModuleAst = new WeakMap<object, boolean>();

function moduleSourceIsStrict(file: Node): boolean {
  const cached = strictByModuleAst.get(file);
  if (cached !== undefined) return cached;
  const root = ((file as unknown as { program?: Program }).program ?? file) as Program;
  // 指令序言：Program.directives 是 AST 面（文本扫描剥字符串后不可见）。
  const isStrict = hasUseStrictDirective(root) || isEsmProgram(root);
  strictByModuleAst.set(file, isStrict);
  return isStrict;
}

/** AST 节点的指令序言是否含 `"use strict"`（Program / 函数体 BlockStatement）。 */
function hasUseStrictDirective(node: Node): boolean {
  const dirs = (node as unknown as {
    directives?: Array<{ value?: { value?: unknown } }>;
  }).directives;
  if (!Array.isArray(dirs)) return false;
  return dirs.some((d) => d?.value?.value === "use strict");
}

/**
 * seedFns → Abs fn（本地副本，避免 mock-abs ↔ 本模块循环依赖）。
 *
 * 严格性：mock 载荷是 **@nudo:mock 指令表达式**（独立解析的 AST），不是本
 * 模块源的函数声明——`seedFns` 条目没有源种类通道 ⇒ 不写 `strict`
 * （= sloppy，保守）。mock 函数是合成值（apply/常量返回为主），body 仅作
 * 关系面兜底；真实模块导出函数走 `evalExportsToModuleExports`（带源种类）。
 */
function seedFnsToMocks(
  seedVars: Record<string, Abs>,
  seedFns: Record<string, { params: string[]; body: unknown; async?: boolean }>,
): Record<string, Abs> {
  const out: Record<string, Abs> = { ...seedVars };
  for (const [name, fn] of Object.entries(seedFns)) {
    out[name] = absFunction(fn.params, {
      body: fn.body as never,
      async: fn.async ?? false,
    });
  }
  return out;
}

export type AbsLoadModule = (spec: string, fromFile: string) => string | undefined;

/**
 * 相对/绝对说明符 → 首个**存在的**候选（三态结果，与 load-module.ts 同口径）。
 *
 * 三态：`ok`（路径 + 内容）/ `missing`（无此文件）/ `unreadable`（文件在，
 * 但读不了——EACCES/EIO/…）。旧口径把 `readFileSync` 的**所有**错误都
 * catch 掉 ⇒ EACCES 被说成「文件不存在」——诊断与事实相反（文件就在那儿，
 * 只是读不了）。现在与 `loadModuleOutcome` 同一口径（Bug 499）。
 */
function readFirstRel(spec: string, fromFile: string): ModuleLoadOutcome {
  return loadModuleOutcome(spec, fromFile);
}

/** 相对说明符 → 源码（与 defaultLoadModule 同一扩展名/入口候选表） */
export function defaultAbsLoadModule(spec: string, fromFile: string): string | undefined {
  const r = readFirstRel(spec, fromFile);
  return r.kind === "ok" ? r.content : undefined;
}

function resolveRel(spec: string, fromFile: string): string | null {
  // 只做候选 stat，不读内容：实际内容由 evalDep 的 loader / module cache 获取。
  // 旧实现走 loadModuleOutcome 会把同一相对依赖读两遍（resolve 时读一遍并丢弃，
  // evalDep 再读一遍）。stat 级真实故障仍返回候选路径，让上游报 unreadable 而非 missing。
  try {
    return resolveModuleFileWithStat(spec, fromFile)?.path ?? null;
  } catch (e) {
    if (e instanceof ModuleReadError) return e.path;
    throw e;
  }
}

/**
 * 静态资源说明符（CSS/预处理器、图片、字体、音视频、wasm 等）：模块图不把它们
 * 当 JS 源码求值。Babel 转换已删除的 import 不会进依赖表；转换后仍保留的资源
 * import（由 bundler/loader 处理）在这里按外部/宿主资源跳过——不解析、不报
 * missing/unreadable、不尝试 parse CSS 为 JS，也不污染依赖指纹。
 *
 * 仅按说明符扩展名判定（忽略 `?query`/`#hash`）；JS/TS/JSX/JSON 不在表内。
 */
const STATIC_ASSET_EXTENSIONS = new Set([
  "css",
  "scss",
  "sass",
  "less",
  "styl",
  "stylus",
  "pcss",
  "postcss",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "svg",
  "webp",
  "avif",
  "ico",
  "bmp",
  "tif",
  "tiff",
  "woff",
  "woff2",
  "ttf",
  "otf",
  "eot",
  "mp3",
  "mp4",
  "webm",
  "ogg",
  "wav",
  "flac",
  "aac",
  "m4a",
  "mov",
  "avi",
  "wasm",
]);

function isStaticAssetSpecifier(spec: string): boolean {
  const pathPart = spec.split(/[?#]/, 1)[0] ?? spec;
  const match = /\.([a-z0-9]+)$/i.exec(pathPart);
  return match !== null && STATIC_ASSET_EXTENSIONS.has(match[1]!.toLowerCase());
}

type ToolchainLookup = { state: ProjectToolchainState | null; fingerprint: string };

/**
 * 单轮模块图内按路径记忆当前源工具链状态/指纹（Babel 优先，其次 Vite/esbuild/SWC）。
 * 配置读取失败记哨兵指纹：不匹配任何旧缓存条目（宁冷勿陈旧），实际编译仍按
 * 原路径抛错/fail-closed；无源工具链集成激活（宿主测试替换编译器）时不探测。
 */
function makeToolchainLookup(): (absPath: string) => ToolchainLookup {
  const memo = new Map<string, ToolchainLookup>();
  return (absPath: string): ToolchainLookup => {
    const hit = memo.get(absPath);
    if (hit !== undefined) return hit;
    let out: ToolchainLookup;
    if (getSourceCompiler() === undefined) {
      out = { state: null, fingerprint: "" };
    } else {
      try {
        const state = getProjectToolchainState(absPath);
        out =
          state === null
            ? { state: null, fingerprint: "" }
            : { state, fingerprint: state.fingerprint };
      } catch {
        out = { state: null, fingerprint: "\u0000toolchain-config-error" };
      }
    }
    memo.set(absPath, out);
    return out;
  };
}

type GraphToolchainPreparation = {
  toolchainFingerprint: string;
  prepared?: PreparedToolchainModule;
};

/**
 * 在依赖扫描前准备单个模块的工具链转换。转换失败不在此处抛出：调用方回退
 * 原源码依赖扫描，后续编译仍走原有 fail-closed 路径并报告同一错误；成功时
 * 返回转换后的最终依赖表供 `buildModulesForFile` 使用。
 */
function prepareGraphModule(
  source: string,
  absPath: string,
  rawAst: File | undefined,
  lookup: (absPath: string) => ToolchainLookup,
  skipTransform: boolean,
): GraphToolchainPreparation {
  const info = lookup(absPath);
  if (skipTransform || info.state === null || !isToolchainTransformActive()) {
    return { toolchainFingerprint: info.fingerprint };
  }
  try {
    const prepared = prepareToolchainModule(source, absPath, rawAst, info.state);
    return prepared === undefined
      ? { toolchainFingerprint: info.fingerprint }
      : { toolchainFingerprint: info.fingerprint, prepared };
  } catch {
    return { toolchainFingerprint: info.fingerprint };
  }
}

/** 一条 import 依赖：说明符 + **消费形态**（ESM import / CJS require，Bug 238）。
 * 形态决定裸包 `exports` 的条件键集合——压成 string[] 时这条事实就丢了
 * ⇒ dual package 的 require 消费方被解析到 ESM 构建。
 * （`NpmLoadMode` 与 core 的 `DependencySpecMode` 同为 "import" | "require"。） */
type ImportSpec = DependencySpecEntry;

/** ast（可选）：调用方对本文件源码的**单次解析**结果访问器（同一轮内多个消费方
 * 共用一份 AST；缺省各自解析）。 */
function importSpecs(source: string, filename?: string, ast?: (filename?: string) => File): ImportSpec[] {
  try {
    // 逐 stmt 交织顺序（import/re-export 与 require 混排）由 core 单源保证
    return collectDependencySpecsWithMode(ast ? ast(filename) : parse(source, filename ? { filename } : undefined));
  } catch {
    return [];
  }
}

/**
 * 裸包 JS 入口求值的源码体积预算（字符数）。包 JS 是**发行产物**（打包器 chunk）：
 * 到这个量级时「转译 + 顶层求值」的代价远超按声明面 harvest（`typescript` 夹具里
 * `vitest` 的 315 KB chunk = 6.7 s 转译 + 约 2 GB 峰值），且这类 chunk 常引用宿主
 * 缺失的全局（`self` / `window`）。超预算 ⇒ 不执行、由裸包分支回落
 * `bareSpecToAbsModules`（没有声明面 ⇒ 空导出表 = 显式无信息）。
 * `NUDO_JS_EVAL_MAX_CHARS` 覆盖（测试 / 诊断）。
 */
const DEFAULT_PACKAGE_JS_MAX_CHARS = 256 * 1024;
function packageJsMaxChars(): number {
  const raw = process.env.NUDO_JS_EVAL_MAX_CHARS;
  if (raw === undefined) return DEFAULT_PACKAGE_JS_MAX_CHARS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_PACKAGE_JS_MAX_CHARS;
}

/**
 * 单个裸包依赖图（包入口 JS 及其相对/裸包传递依赖）的**图预算**：
 * 模块数 + 累计源码字符数。重型工具链包（tsup/vite/webpack 等）的依赖图
 * 会牵出数百个包（含 `typescript` 9MB / `rollup` 1MB 等发行 chunk 与其
 * 声明面收割），即使每个单文件都在 `packageJsMaxChars` 内，整图仍可把堆
 * 推到 V8 上限。超预算 ⇒ 该包图整体按**不透明包**处理（不继续扫描/求值/
 * harvest 传递依赖，调用方回落该包自己的声明面 harvest）；绝不丢弃仓库
 * 运行时源文件（预算只作用于 `node_modules` 包 JS 图，入口/相对源码不受限）。
 * `NUDO_PACKAGE_GRAPH_MAX_MODULES` / `NUDO_PACKAGE_GRAPH_MAX_CHARS` 覆盖。
 */
const DEFAULT_PACKAGE_GRAPH_MAX_MODULES = 64;
const DEFAULT_PACKAGE_GRAPH_MAX_CHARS = 1024 * 1024;
function packageGraphBudgetValue(envName: string, fallback: number): number {
  const raw = process.env[envName];
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}
function packageGraphMaxModules(): number {
  return packageGraphBudgetValue("NUDO_PACKAGE_GRAPH_MAX_MODULES", DEFAULT_PACKAGE_GRAPH_MAX_MODULES);
}
function packageGraphMaxChars(): number {
  return packageGraphBudgetValue("NUDO_PACKAGE_GRAPH_MAX_CHARS", DEFAULT_PACKAGE_GRAPH_MAX_CHARS);
}

/**
 * 嵌套 `node_modules` 包入口（包内自带版本依赖：`…/node_modules/<pkg>/
 * node_modules/<dep>/…`，含 scoped 包）。这类传递依赖有自己的版本与发行 JS，
 * 不是顶层包图的一部分；其顶层求值可触发求值器的病态放大（如
 * `debug@3.2.7/src/common.js` 的自引用函数对象 + 抽象 `String.split` 循环
 * 反复物化堆事务快照），而模块数/字符预算对它太小、拦不住。只把**嵌套包入口**
 * 按不透明包处理（不解析/求值其 JS；调用方回落该包声明面 harvest/空表），
 * 顶层包自身脚本与仓库源码不变——嵌套依赖的运行时值退化为保守未知，保持
 * soundness；用户直接分析嵌套包源码（入口文件自身）不受影响（pkgJsDepth=0）。
 */
function isNestedNodeModulesPackage(absPath: string): boolean {
  return /(?:^|[/\\])node_modules[/\\](?:@[^/\\]+[/\\])?[^/\\]+[/\\]node_modules[/\\]/.test(absPath);
}

type ModuleSpecLoadOutcome =
  | { kind: "loaded"; exports: AbsModuleExports }
  | { kind: "missing" }
  | { kind: "skipped" };

/** 把当前文件的全部 import（相对 + 裸包）编成 modules 表。
 * localDepsOut（可选）：收集本文件 evalDep 过的解析路径（stablePathKey 形态，
 * 相对依赖 + 裸包入口 JS）——供调用方组合子树内容指纹（DESIGN-002）。
 * dependencySpecs（可选）：Babel 预转换后的最终依赖表（已反映删除/改写/注入），
 * 优先于从原源码 `importSpecs` 扫描；缺省走原有原源码路径（无 Babel 配置）。
 * 静态资源说明符（CSS/图片/字体等）按外部/宿主资源跳过，不当 JS 装载。
 * 转换后新增依赖（JSX runtime / helper / 任意插件 import·require）也由同一
 * loader/缓存/深度/issue 口径装载；resolver 只兜底直接 runTranspiled 时
 * 尚未进入图依赖表的晚到依赖。 */
function buildModulesForFile(
  source: string,
  fromFile: string,
  load: AbsLoadModule,
  evalDep: (
    absPath: string,
    spec: string,
    fromFile: string,
    depth: number,
    envNames: readonly string[],
  ) => AbsModuleExports,
  /** 裸包入口求值（接住抛出、装载栈复原；调用方据此回落 harvest） */
  evalPkg: (
    absPath: string,
    spec: string,
    fromFile: string,
    depth: number,
    envNames: readonly string[],
  ) => { exports?: AbsModuleExports; thrown?: unknown },
  depth: number,
  maxDepth: number,
  onIssue: (kind: AbsModuleLoadIssue["kind"], label: string, reason: string) => void,
  /** 本模块求值时生效的 env 名（继承给其依赖） */
  envNames: readonly string[],
  localDepsOut?: string[],
  ast?: (filename?: string) => File,
  dependencySpecs?: readonly DependencySpecEntry[],
  /** 包 JS 图预算已耗尽：跳过本级包图剩余依赖（不装载/不 harvest） */
  isPackageGraphExhausted?: () => boolean,
): Record<string, AbsModuleExports> {
  const modules: Record<string, AbsModuleExports> = {};
  const resolveSpec = (
    spec: string,
    mode: DependencySpecEntry["mode"],
  ): ModuleSpecLoadOutcome => {
    if (isPackageGraphExhausted?.()) return { kind: "skipped" };
    if (spec.startsWith("node:")) return { kind: "skipped" };
    if (isStaticAssetSpecifier(spec)) return { kind: "skipped" };
    if (spec.startsWith(".") || spec.startsWith("/")) {
      const childPath = resolveRel(spec, fromFile);
      if (!childPath) {
        onIssue("missing", spec, `Module file not found for '${spec}' (from ${moduleLabel(fromFile)}); tried: ${moduleResolveCandidates(spec, fromFile).join(", ")}`);
        return { kind: "missing" };
      }
      const exports = evalDep(childPath, spec, fromFile, depth + 1, envNames);
      localDepsOut?.push(stablePathKey(childPath));
      return { kind: "loaded", exports };
    }
    // P2：manifest 声明的依赖包契约（`nudo.contracts` / `exports.nudo`）是
    // 公共入口权威面（先于包 JS 观测与 .d.ts harvest）。manifest 声明损坏/加载
    // 失败 ⇒ fail-closed（不执行 JS 也不退回 harvest；check 面由 core 契约诊断
    // 通道报 nudo:contract-load）。
    const pkgContract = resolvePackageContractForSpec(spec, dirname(fromFile), mode);
    if (pkgContract.kind === "found") {
      const contractModule = memoizeDepFingerprintEpoch(
        `pkg-contract-abs:${pkgContract.path}\u0000${pkgContract.fingerprint}`,
        () => contractExportsToAbsModule(pkgContract.exports, pkgContract.path),
      );
      return {
        kind: "loaded",
        exports: contractModule,
      };
    }
    if (pkgContract.kind === "error") {
      return { kind: "loaded", exports: { named: {} } };
    }
    // A3：优先执行包入口 JS（ms/debug 等纯 JS 包返回面可折叠）；无入口 / **求值抛出**
    // / **超体积预算**（`evalDep` 内部按 `pkgJsDepth` + `packageJsMaxChars` 跳过）再
    // harvest stub。包 JS = 发行产物：顶层副作用可能引用宿主缺失的全局
    // （`self` / `window`），那是**这个包**的装载失败，不是被分析文件的——回落
    // 声明面继续分析（BUG-072 的 fail-closed 只在两处都没有信息时保留）。
    // 消费形态透传（Bug 238）：require 消费方必须拿到 `require` 条件构建。
    const resolved = resolveNpmJsEntryDetailed(spec, dirname(fromFile), mode);
    if (resolved.exportsUnresolved) {
      onIssue(
        "exports-unresolved",
        spec,
        `package.json exports declared but '${spec}' did not resolve (from ${moduleLabel(fromFile)}); falling back to harvest`,
      );
    }
    let thrown: unknown;
    if (resolved.path) {
      const attempt = evalPkg(resolved.path, spec, fromFile, depth + 1, envNames);
      localDepsOut?.push(stablePathKey(resolved.path));
      let executed = attempt.exports;
      if (
        executed &&
        executed.cjsMain &&
        Object.keys(executed.named ?? {}).length === 0
      ) {
        // CJS 包入口 `module.exports = require(...)` / `export = React` 的
        // 执行面只拿到 default；声明面的具名成员（如 react 的 useState）
        // 对 ESM named import 同样合法（TS/Node CJS 互操作），合并回来。
        const declared = bareSpecToAbsModules(spec, fromFile);
        const declaredNamed = declared?.named ?? {};
        const extra: Record<string, Abs> = {};
        for (const [k, v] of Object.entries(declaredNamed)) {
          if (k !== "default") extra[k] = v;
        }
        if (Object.keys(extra).length > 0) {
          executed = { ...executed, named: { ...extra, ...executed.named } };
        }
      }
      if (executed && (executed.default !== undefined || Object.keys(executed.named ?? {}).length > 0)) {
        return { kind: "loaded", exports: executed };
      }
      thrown = attempt.thrown;
    }
    const bare = bareSpecToAbsModules(spec, fromFile);
    if (bare) return { kind: "loaded", exports: bare };
    if (thrown !== undefined) {
      // 求值抛出且没有声明面回落 ⇒ 该包无信息 ⇒ 保留 fail-closed（BUG-072）：
      // 不静默判绿。仍然只影响「这个包的导出表」，不是整文件网关失败以外的语义。
      noteEvalFallback(thrown, "module", { loadFailure: true });
    }
    // 裸包 harvest 失败 ≠ 文件缺失（可能是未覆盖的包形态），不报 missing
    return { kind: "missing" };
  };

  const resolvedOutcomes = new Map<string, ModuleSpecLoadOutcome>();
  const dependencies = dependencySpecs ?? importSpecs(source, fromFile, ast);
  for (const { spec, mode } of dependencies) {
    const outcome = resolveSpec(spec, mode);
    resolvedOutcomes.set(spec, outcome);
    if (outcome.kind === "loaded") modules[spec] = outcome.exports;
  }

  setModuleDependencyResolver(modules, (deps, targetModules) => {
    for (const { spec, mode } of deps) {
      if (spec.startsWith("node:") || isStaticAssetSpecifier(spec)) continue;
      if (Object.prototype.hasOwnProperty.call(targetModules, spec)) continue;
      let outcome = resolvedOutcomes.get(spec);
      if (outcome === undefined) {
        outcome = resolveSpec(spec, mode);
        resolvedOutcomes.set(spec, outcome);
      }
      if (outcome.kind === "loaded") {
        targetModules[spec] = outcome.exports;
      } else if (outcome.kind === "missing") {
        throw new Error(
          `nudo module graph: transformed dependency ${JSON.stringify(spec)} could not be resolved from ${moduleLabel(fromFile)} (fail-closed)`,
        );
      }
    }
  });

  void maxDepth;
  return modules;
}

/**
 * Env identity for module evaluation/caching: names + path-env file contents
 * + async preload state (same dimensions as tryRunEval's envKey). Empty env
 * names return "" so the no-env path pays no I/O and cache behavior is
 * byte-for-byte unchanged.
 */
function envKeyFor(envNames: readonly string[], baseDir: string): string {
  if (envNames.length === 0) return "";
  const names = [...envNames];
  return `${names.join(",")}#${pathEnvContentFingerprint(names, baseDir)}#${pathEnvPreloadFingerprint() || "-"}`;
}

/**
 * File-level `/// @nudo:env` directives of one module, with relative path
 * specs resolved against that module's own directory (so later lookup is
 * independent of the process-level env baseDir).
 */
function ownEnvNamesOf(source: string, filePath: string): string[] {
  const names = extractFileEnvNames(source, filePath);
  // 打包器配置文件无论作为入口还是被依赖装载，都带内置 node 上下文。
  return withBundlerConfigEnv(
    filePath,
    names.length === 0 ? [] : absolutizeEnvSpec(names, dirname(filePath)),
  );
}

/**
 * Merge inherited env names with a module's own file-level directives.
 * Inherited context flows down to dependencies; a dependency's own directive
 * applies to itself and its descendants, never back to parents/siblings.
 */
function effectiveEnvNames(
  inherited: readonly string[],
  own: readonly string[],
): string[] {
  if (inherited.length === 0) return [...new Set(own)];
  if (own.length === 0) return [...new Set(inherited)];
  return [...new Set([...inherited, ...own])];
}

/** 模块装载问题分类（求值引擎是唯一上报源；analyzer 映射诊断用） */
export type AbsModuleLoadIssue = {
  kind:
    | "cycle"
    | "depth"
    | "missing"
    | "missing-export"
    | "exports-unresolved"
    | "unreadable"
    | "json-invalid";
  /** 诊断定位用标签（文件 basename 或 require/import 说明符） */
  label: string;
  reason: string;
};

export type AbsModuleGraphResult = {
  /** 入口 import 说明符 → 依赖导出表 */
  modules: Record<string, AbsModuleExports>;
  /** 绝对路径 → 导出表（含依赖；循环占位求值后就地回填） */
  byPath: Map<string, AbsModuleExports>;
  /** cycle / depth / missing（求值引擎权威上报——单一诊断源） */
  issues: AbsModuleLoadIssue[];
};

export type AbsGraphOptions = {
  loadModule?: AbsLoadModule;
  seedVars?: Record<string, Abs>;
  seedFns?: Record<string, { params: string[]; body: Node; async?: boolean }>;
  /**
   * Analysis-context env names (project-level `package.json#nudo.env` +
   * entry file-level `/// @nudo:env`). Propagated to every dependency module
   * evaluated in this graph; each dependency additionally unions its own
   * file-level `/// @nudo:env` directives for itself and its transitive
   * dependencies (never back to parents or siblings). Empty/undefined keeps
   * the historical no-env behavior.
   */
  envNames?: string[];
  /**
   * 装载链深度上限；缺省 / 非有限数 = 不按深度截断，只靠环检测终止。
   *
   * 默认不截断的原因：装载链的深度是**入口到该模块的最长路径**，不是模块
   * 自身的属性。截断让「一个模块能不能被完整求值」取决于谁先导入它——
   * nudo 自身源码的链最长 17 层，恰好压在旧的默认上限 16 之外一层，于是
   * 单独检查一个文件时报几十条 `nudo:module-depth`、深链模块的类型退化成
   * unknown；而同一进程里只要先检查过一个把该模块以更短链装进来的文件，
   * 第二个文件就一条都不报、类型反而精确。环由 `loading` 上的检测终止，
   * 每个模块一轮只求值一次，深度本身不产生重复工作。
   */
  maxDepth?: number;
};

/** 单条本地依赖的内容指纹：解析后稳定路径 + 求值时源码的 hashSource
 * （与 loadModuleDepsFingerprint 同一 hash 口径，DESIGN-002 不另起第二套）。
 * via = 装载询问证据（求值装载该依赖所用 spec/fromFile 对，无条件记录——
 * 该对恒已知，且 fresh 求值同一口径下 loader（若有）会被问同一对）：子树
 * 复核在当前调用带 custom loader 时按它重问 loader——loader 覆写内容
 * （LSP 未保存 buffer）对磁盘 stat 不可见，只按磁盘比对既会陈旧（buffer
 * A→B 磁盘未动 / loader 新近接管）也会永久 miss（虚拟内容 ≠ 磁盘但稳定）。
 * 条目不存 loader 引用：当前世界由当前调用的 loader 定义。缺省 = 防御性
 * 兼容（磁盘复核，不问 loader）。 */
export type AbsModuleDepFingerprint = {
  path: string;
  hash: string;
  /** 该依赖文件适用的 Babel 配置指纹（无配置 ""；配置/插件变更使父条目失效）。 */
  toolchainFingerprint: string;
  via?: { spec: string; fromFile: string };
  /** 该依赖求值时生效的 env 名（含继承 + 自身指令；仅非空时记录）。 */
  envNames?: string[];
  /** 该依赖求值时的 env 指纹（名 + path env 内容 + 预载状态；仅非空时记录）。 */
  envKey?: string;
};

/** 会话级依赖模块缓存条目：自身 stat 指纹 + 子树内容指纹 + 导出 + 子树装载 issue。 */
export type AbsModuleCacheEntry = {
  mtimeMs: number;
  size: number;
  /** 该模块自身源码声明的 env 名（已按模块目录绝对化）。 */
  ownEnvNames: string[];
  /** 该模块求值时生效的 env 名（继承 ∪ 自身；无 env 时为空）。 */
  envNames: string[];
  /** 该模块求值时的 env 指纹（无 env 时为 ""）。 */
  envKey: string;
  /**
   * 插入时实际求值源码（loadModule 返回或磁盘回读）的内容 hash。
   * custom loader 接管本路径时，条目自身的命中校验即按此 hash（loader 当前
   * 内容复核——stat 对 loader 覆写内容磁盘盲）；loader 不接手 / 默认 loader
   * 仍按 stat。此值亦供父模块组合子树指纹复用——父模块插入时对已命中的
   * 子依赖不再做第二次磁盘读。
   */
  contentHash: string;
  /** 该模块适用 Babel 配置/插件指纹；配置变更使条目失效（模块导出由 Babel 转换决定）。 */
  toolchainFingerprint: string;
  /**
   * 传递本地依赖闭包（自身除外）的 path → 内容 hash + 装载询问证据
   * （DESIGN-002，loader 感知复核见 depFingerprintCurrent）。命中时逐项
   * 取「当前装载内容」比对 hash：任一翻转或取失败 → miss 重求值——任何
   * 下游文件内容变更（含 stat 不可见的同 size 编辑 / loader 覆写）都会
   * 翻转中间模块条目。子树不可追踪（环进行中 / depth 截断 / 依赖缺失）
   * 的模块不进会话缓存（fail-closed）。
   */
  depFingerprints: AbsModuleDepFingerprint[];
  exports: AbsModuleExports;
  /** 该模块子树首次求值时记录的 cycle/depth/missing；命中时重放。 */
  issues: AbsModuleLoadIssue[];
  /**
   * 最后一次被用到时的分析代际（analysis-generation.ts）：内存预算触发释放时
   * 逐出「最近一代没被用过」的条目——同目录连续文件共享的依赖是热的，很久
   * 以前分析过的文件的依赖是冷的。条数上限（512）约束不住字节量：一个包入口
   * 条目就驻留几百 MB。
   */
  touchedGeneration: number;
};

/**
 * 跨入口复用的依赖模块缓存（LSP 脏传播重验 N 个入口、共享同一依赖树时，
 * 避免每个入口重复 parse + 抽象求值全部依赖）。键为解析后的绝对路径，
 * 命中条件 = 自身指纹 **且** 子树内容指纹逐项复核通过（DESIGN-002）：自身
 * 指纹默认按 stat（mtimeMs+size）严格相等；custom loader（opts.loadModule）
 * 接管本路径时改按「loader 当前内容 hash == contentHash」——loader 覆写
 * 内容（LSP 未保存 buffer）磁盘 stat 不可见，stat 命中会陈旧返回旧导出；
 * loader 不接手（undefined / 抛错）回落 stat。子树指纹同口径 loader 感知：
 * 依赖条目带装载询问证据（via.spec/fromFile）时按原询问对重问当前 loader
 * 比对，loader 不接手回落磁盘（depFingerprintCurrent）——loader 覆写传递
 * 依赖且磁盘未动不再陈旧，虚拟内容稳定也不再永久 miss。custom loader 命中
 * 因此每依赖多一次 loader 取内容（内存串，成本低；宁冷勿陈旧）。传递依赖
 * 内容变更由指纹自然失效，宿主无需逐出中间模块；
 * 条目自身的「同 size + 同 mtime」编辑仍是残余缺口（见设计文档 §3.1），
 * 删除经 evictAbsModuleCacheFiles / clearAbsModuleCache 逐出
 * （删除即使不逐出也自愈：stat / 指纹读抛错走 miss）。
 *
 * 命中时重放子树首次求值的 cycle/depth/missing issue，保持「每个入口文件
 * 都报告其依赖树装载问题」的诊断口径；method-missing / recursion-truncated
 * 等执行期诊断不随缓存重放——它们属于触发执行的调用方文件，且依赖文件
 * 自身被验证时会独立产出。
 *
 * 上限 ABS_MODULE_CACHE_MAX（512 个依赖模块条目）+ LRU：命中/写入移到队尾，
 * 超限删最旧。条目含 AbsModuleExports（导出表）+ 子树 issue 切片，是依赖树
 * 层主要驻留；大仓分析后 retained 内存由此钉在上界内。evict/clear 语义不变。
 */
const ABS_MODULE_CACHE_MAX = 512;
const absModuleCache = new BoundedLruMap<AbsModuleCacheEntry>(ABS_MODULE_CACHE_MAX);

/** 测试/诊断：当前条目数（≤ ABS_MODULE_CACHE_MAX） */
export function getAbsModuleCacheSize(): number {
  return absModuleCache.size;
}

export function clearAbsModuleCache(): void {
  absModuleCache.clear();
  // 模块缓存全清 = 依赖模块实例（及其 run 表）不再可达 → 其 live import
  // refresh 闭包无须再刷新，显式清注册表（core 侧持弱引用，本就会随模块域
  // 回收；此处让下一轮从空开始）。
  clearLiveImportRefreshers();
}

/** 键身份统一 stablePathKey（FIX-RESIDUAL-4）：跨盘符形态删除/命中一致 */
export function evictAbsModuleCacheFiles(paths: string[]): void {
  for (const p of paths) absModuleCache.delete(stablePathKey(p));
}

/**
 * 逐出「上次被用到早于 `since` 代」的依赖模块条目（内存预算的冷条目释放）。
 * 命中与插入都刷新代际，所以 `since = 当前代际` 时留下的是最近一轮分析用过的
 * 条目。返回逐出条数。
 */
export function evictAbsModuleCacheUntouchedSince(since: number): number {
  let evicted = 0;
  for (const [key, entry] of absModuleCache.entries()) {
    if (entry.touchedGeneration >= since) continue;
    absModuleCache.delete(key);
    evicted++;
  }
  return evicted;
}

function moduleLabel(p: string): string {
  const parts = p.split(/[/\\]/);
  return parts[parts.length - 1] || p;
}

function isAbsVal(v: unknown): v is Abs {
  return !!v && typeof v === "object" && "shape" in (v as object) && "conf" in (v as object);
}

/** null 值的 Abs 表示（export default null 等；与 undefAbs 同口径） */
function nullAbs(): Abs {
  return abs({ k: "unknown" }, { op: "lit", value: null }, undefined, "exact");
}

/** JSON 依赖（`.json` 扩展名）判定——按解析后的绝对路径（spec 可无扩展名） */
function isJsonModulePath(absPath: string): boolean {
  return /\.json$/i.test(absPath);
}

/** JSON 解析错误文案（供诊断；解析失败返回 undefined） */
function jsonParseErrorOf(text: string): string {
  try {
    JSON.parse(text);
    return "";
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/**
 * JSON 依赖 → 导出表：default 槽 = 整个文档（原生 require 返回它本身；
 * ESM `import d from "./x.json"` 的 default 也是它）。**不产具名导出**——
 * 原生 JSON 模块没有具名导出（`import { a } from "./x.json"` 原生报错），
 * 给了具名导出反而会把原生报错变成引擎「假绿」。
 * cjsMain：require 返回 default 本身（与原生 require 一致）。
 * 文档值 → Abs 借求值引擎的 default 导出通道（与 JS 模块同一套值语义）。
 * 解析/求值失败 → undefined（调用方发诊断，不静默丢值）。
 */
function jsonModuleExports(text: string): AbsModuleExports | undefined {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return undefined;
  }
  const run = tryRunTranspiled(`export default (${JSON.stringify(doc)});`, { mode: "analyze" });
  const def = run?.["default"];
  if (!isAbsVal(def)) return undefined;
  return { named: {}, default: def, evaluated: true, cjsMain: true };
}

type ParamNodeLike = {
  type?: string;
  name?: string;
  /** AssignmentPattern 的左值（`b = 2` 的真名在 left，不在节点自身） */
  left?: { type?: string; name?: string } | null;
  argument?: { type?: string; name?: string } | null;
};

/** 形参展示名（Babel 形参节点 → 名字）；未知形态落 `arg{i}` 兜底 */
function paramNameOf(p: ParamNodeLike, i: number): string {
  if (p.type === "Identifier" && p.name) return p.name;
  // 默认值形参 `b = 2` 是 AssignmentPattern——真名在 left（与 core
  // formalParamsFromNodes 同口径）。此前不认该形态 ⇒ 带默认值的形参名字
  // 整个丢失，弹窗里显示成 `arg1`（假名）。
  if (p.type === "AssignmentPattern" && p.left?.type === "Identifier" && p.left.name) {
    return p.left.name;
  }
  if (p.type === "RestElement" && p.argument?.type === "Identifier" && p.argument.name) {
    return `...${p.argument.name}`;
  }
  return `arg${i}`;
}

/** 函数形态节点（声明 / 表达式 / 箭头）的声明形参表；非函数形态 → undefined */
function declaredParams(node: {
  type?: string;
  params?: ParamNodeLike[];
} | null | undefined): string[] | undefined {
  if (!node) return undefined;
  if (
    node.type !== "FunctionDeclaration" &&
    node.type !== "FunctionExpression" &&
    node.type !== "ArrowFunctionExpression"
  ) {
    return undefined;
  }
  if (!node.params) return undefined;
  return node.params.map(paramNameOf);
}

/** 成员表达式节点（`exports.X` / `module.exports.X` 的左值） */
type MemberNodeLike = {
  type?: string;
  name?: string;
  object?: MemberNodeLike | null;
  property?: MemberNodeLike | null;
  computed?: boolean;
};

/** CJS 导出键：`exports.X` / `module.exports.X` → "X"；其它形态 → undefined */
function cjsExportKey(left: MemberNodeLike | null | undefined): string | undefined {
  if (!left || left.type !== "MemberExpression" || left.computed) return undefined;
  const obj = left.object;
  const prop = left.property;
  if (!obj || !prop || prop.type !== "Identifier" || !prop.name) return undefined;
  if (obj.type === "Identifier" && obj.name === "exports") return prop.name;
  if (
    obj.type === "MemberExpression" &&
    !obj.computed &&
    obj.object?.type === "Identifier" &&
    obj.object.name === "module" &&
    obj.property?.type === "Identifier" &&
    obj.property.name === "exports"
  ) {
    return prop.name;
  }
  return undefined;
}

/** 顶层语句的最小结构（只取形参表需要的字段） */
type StmtNodeLike = {
  type?: string;
  exportKind?: string;
  /** 标识符节点的名字（`export default <本地标识符>` 用） */
  name?: string;
  id?: { name?: string } | null;
  params?: ParamNodeLike[];
  declaration?: StmtNodeLike | null;
  declarations?: Array<{ id?: { name?: string } | null; init?: StmtNodeLike | null }>;
  specifiers?: Array<{
    type?: string;
    exportKind?: string;
    local?: { name?: string; value?: string } | null;
    exported?: { name?: string; value?: string } | null;
  }>;
  source?: { value?: unknown } | null;
  expression?: {
    type?: string;
    left?: MemberNodeLike | null;
    right?: StmtNodeLike | null;
  } | null;
};

/**
 * 顶层函数声明/导出的**声明形参**表（evaluator JS 函数 → Abs fn 桥接用）：
 * key 为「导出名」——named 用声明名、default 用 "default"；value = 源码里
 * 声明了几个形参 + 各自的名字。
 *
 * 声明口径（不是运行期 `Function.length`——后者按规范**不计**带默认值 / rest
 * 的形参，用它当声明形参数会把那几段整个吞掉）。
 * 覆盖形态：裸函数声明 / `export function`（ExportNamedDeclaration 包着的
 * FunctionDeclaration）/ `export default function|箭头` / `export const f = 箭头` /
 * `export { local as exported }` 别名 / CJS `exports.X = function`。
 */
function topLevelFnParams(file: Node): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const body = ((file as { program?: { body?: unknown[] } }).program?.body ?? []) as StmtNodeLike[];

  // ① 本地声明 → 声明形参（函数声明 / const 绑定的函数表达式 / CJS 赋值导出）
  const local = new Map<string, string[]>();
  const record = (name: string | undefined, params: string[] | undefined): void => {
    if (name && params) local.set(name, params);
  };
  for (const stmt of body) {
    const decl = stmt.declaration;
    if (stmt.type === "FunctionDeclaration") record(stmt.id?.name, declaredParams(stmt));
    if (stmt.type === "ExportNamedDeclaration" && !isTypeExportKind(stmt.exportKind)) {
      if (decl?.type === "FunctionDeclaration") record(decl.id?.name, declaredParams(decl));
      if (decl?.type === "VariableDeclaration") {
        for (const d of decl.declarations ?? []) record(d.id?.name, declaredParams(d.init));
      }
    }
    if (stmt.type === "ExportDefaultDeclaration") {
      record("default", declaredParams(decl));
      // 具名 default（export default function main）的本地绑定名也进
      // bindingsOf 分析槽——合成表转换按同一 source paramTable 取形参。
      if (decl?.type === "FunctionDeclaration" && decl.id) {
        record(decl.id.name, declaredParams(decl));
      }
    }
    if (stmt.type === "VariableDeclaration") {
      for (const d of stmt.declarations ?? []) record(d.id?.name, declaredParams(d.init));
    }
    if (stmt.type === "ExpressionStatement" && stmt.expression?.type === "AssignmentExpression") {
      record(cjsExportKey(stmt.expression.left), declaredParams(stmt.expression.right));
    }
  }
  for (const [name, params] of local) out.set(name, params);

  // ② 导出名 → 声明形参：别名导出（`export { local as exported }`）与
  //    `export default <本地标识符>`——两者的导出值都是本地声明的函数。
  for (const stmt of body) {
    if (stmt.type === "ExportNamedDeclaration" && !isTypeExportKind(stmt.exportKind) && !stmt.source) {
      for (const sp of stmt.specifiers ?? []) {
        if (sp.type !== "ExportSpecifier" || isTypeExportKind(sp.exportKind)) continue;
        const exported = sp.exported?.name ?? sp.exported?.value;
        const localName = sp.local?.name;
        if (!exported || !localName) continue;
        const params = local.get(localName);
        if (params) out.set(exported, params);
      }
    }
    if (stmt.type === "ExportDefaultDeclaration") {
      const d = stmt.declaration;
      if (d?.type === "Identifier" && d.name) {
        const params = local.get(d.name);
        if (params) out.set("default", params);
      }
    }
  }
  return out;
}

/**
 * evaluator 执行产出的导出表 → AbsModuleExports。
 * run 表的键 = 导出名（P1-a：specifier/re-export/star/default 全量收进
 * __nudoExport 动态表）；JS 函数经 absFunction(apply) 桥接成 Abs fn——
 * apply 优先于 body 派发（callFunctionUnchecked 第三路径），跨边界调用
 * 由 callTranspiledExportFull 回进 evaluator 函数执行。
 */

/** BUG-180：依赖模块自己的 `@nudo:mock` 按声明函数作用域注入。
 *
 * 无 mock 指令 ⇒ 零开销直接返回（绝大多数依赖）。有指令时每个作用域各跑
 * 一次模块求值（只保留该作用域声明的 mock），用其同名导出覆盖基线导出；
 * 基线（无 mock）保其它函数为真实依赖语义。这与根侧 generalize 的
 * `scopeSelectedInject` 同口径 ⇒ 同一文件「作为目标」与「作为依赖」一致。
 */
function applyDependencyScopedMocks(
  source: string,
  absPath: string,
  inj: ReturnType<typeof resolveEvalInjection>,
  modules: Record<string, AbsModuleExports>,
  exports: AbsModuleExports,
  loadModule?: AbsGraphOptions["loadModule"],
  /** 原源码 AST（抽取指令注释用；不改写） */
  directiveAst?: (filename?: string) => File,
  rawAst?: File,
  /** 转换后 AST（导出参数桥接与运行时一致） */
  exportAst?: (filename?: string) => File,
  preparedTransform?: PreparedSourceTransform,
  envGlobals?: Record<string, Abs>,
): void {
  try {
    const directives = extractDirectivesQuiet(
      directiveAst ? directiveAst(absPath) : parse(source, { filename: absPath }),
    );
    if (directives.length === 0) return;
    const seeds = mockDirectivesToAbsSeeds(directives, {
      fromFile: absPath,
      ...(loadModule ? { loadModule } : {}),
    });
    const scoped = seeds.scoped;
    if (!scoped || scoped.length === 0) return;
    const file = exportAst ? exportAst() : parse(source);
    for (const scopeSeeds of scoped) {
      const scope = scopeSeeds.scope;
      if (!scope || typeof exports.named[scope] === "undefined") continue;
      const mocks = mockSeedsToAbsMocks({
        seedVars: scopeSeeds.seedVars,
        seedFns: scopeSeeds.seedFns,
      });
      if (Object.keys(mocks).length === 0) continue;
      const scopedRun = withPreparedTransform(source, absPath, preparedTransform, () =>
        tryRunTranspiled(source, {
          mode: "analyze",
          filename: absPath,
          modules,
          ...inj,
          ...(envGlobals && Object.keys(envGlobals).length > 0 ? { envGlobals } : {}),
          mocks,
          ...(rawAst !== undefined ? { rawAst } : {}),
        }),
      );
      if (!scopedRun) continue;
      const scopedExports = evalExportsToModuleExports(
        scopedRun,
        file,
        `eval:${absPath}#mock:${scope}`,
      );
      const replacement = scopedExports.named[scope];
      if (replacement !== undefined) {
        // live 槽是 getter（configurable）⇒ 用 defineProperty 覆盖
        Object.defineProperty(exports.named, scope, {
          enumerable: true,
          configurable: true,
          writable: true,
          value: replacement,
        });
      }
    }
  } catch {
    /* mock 指令解析/装载失败 ⇒ 保持无 mock 基线（不阻断模块装载） */
  }
}

export function evalExportsToModuleExports(
  run: Record<string, unknown>,
  file: Node,
  fingerprintPrefix: string,
): AbsModuleExports {
  const named: Record<string, Abs> = {};
  let def: Abs | undefined;
  let defGetter: (() => unknown) | undefined;
  const paramTable = topLevelFnParams(file);
  // 源面严格性（模块 AST 判定一次，所有桥接 fn 同值）：ESM 模块**或**带
  // `"use strict"` 指令序言的脚本，其导出函数与模块体同口径（strict）；
  // 其余 CJS/sloppy 源保持 sloppy（显式 false，不是缺省不写）。
  const sourceStrict = moduleSourceIsStrict(file);
  // Bug ②（ESM live binding）：run 表的导出槽是 getter（run.ts ret 挂载），
  // 读取时解析模块作用域当前值。转换侧同样挂 getter 保持 liveness——
  // 若此处按值快照（Object.entries 求值），依赖内部变异对导入方不可见。
  // 桥接 fn 按底层函数身份 memo：依赖重绑导出到新函数后按需重建桥，
  // 同一函数重复读取保持 Abs 身份稳定。
  const fnBridgeMemo = new WeakMap<Function, Abs>();
  const convert = (v: unknown, k: string): Abs => {
    if (v === undefined || v === null) {
      // 「名存在但值 undefined/null」≠「从未导出」：保留槽位
      return v === null ? nullAbs() : undefAbs();
    }
    if (isAbsVal(v)) return v;
    if (typeof v === "function") {
      const hit = fnBridgeMemo.get(v as Function);
      if (hit) return hit;
      // 声明形参表命中 → 用源码里的真名与真个数（AST 口径）。
      // 未命中（本模块 AST 里没有该导出的声明）→ **不合成假名**（`arg0`/`arg1`
      // 不是源码里的名字）也**不用运行期 `Function.length`**（按规范不计带
      // 默认值 / rest 的形参 ⇒ 声明形参数被整段吞掉）：交白（无声明形参
      // 信息），类型面按设计口径回落 any。
      const params = paramTable.get(k) ?? [];
      // Bug 9：求值模块的宿主函数导出（函数声明产物）——generator/async 不可
      // new，普通声明可 new。可构造性 facet 进 shape（$new 校验）。
      const ctorFacet = hostFnCtorFacet(v as Function);
      const bridged = absFunction(params, {
        // H1：throws 面经 apply 返回值通道保留（callTranspiledExportApply），
        // $call 统一路由——桥内不得再手拆 .result / 自行 re-throw（BUG-006 根治）。
        apply: callTranspiledExportApply(run, k),
        kind: "eval-export",
        // 源面严格性：ESM 模块或 `"use strict"` 脚本的导出函数按 strict 面
        // 记录（body 编译单元 / 下游桥接与模块运行同口径）；纯 sloppy 源为 false。
        strict: sourceStrict,
        // 无 body 的桥接 fn 预算键 = fingerprint ?? anon#N——缺省会让所有
        // 桥接导出共享 anon#1，嵌套跨模块调用（a 调 b 调 a'）撞
        // _activeCallKeys 递归守卫被误截断为 opaque。按 模块#导出 唯一化。
        fingerprint: `${fingerprintPrefix}#${k}`,
      }, ctorFacet !== undefined ? { ctor: ctorFacet } : undefined);
      fnBridgeMemo.set(v as Function, bridged);
      return bridged;
    }
    return unknown;
  };
  for (const k of Object.keys(run)) {
    const d = Object.getOwnPropertyDescriptor(run, k);
    if (d?.get) {
      // live 槽：getter 读取时转换（值/函数均按当前值）
      const resolve = d.get;
      if (k === "default") {
        defGetter = resolve;
      } else {
        Object.defineProperty(named, k, {
          enumerable: true,
          configurable: true,
          get: () => convert(resolve(), k),
        });
      }
      continue;
    }
    const absVal = convert(run[k], k);
    if (k === "default") def = absVal;
    else named[k] = absVal;
  }
  const out: AbsModuleExports = { named, evaluated: true };
  if (defGetter) {
    Object.defineProperty(out, "default", {
      enumerable: true,
      configurable: true,
      get: () => convert(defGetter!(), "default"),
    });
  } else if (def !== undefined) out.default = def;
  // CJS `module.exports = X` 重赋值形态：原生 require 返回 X 本身——
  // 供 run.ts requireFromModules 返回 default（Bug 10 obj-callee 定抛
  // 暴露的形状失真：单函数导出包折成 namespace obj 后不可调）。
  if (isCjsMainRun(run)) out.cjsMain = true;
  return out;
}

function isTypeImportKind(kind: unknown): boolean {
  return kind === "type" || kind === "typeof";
}

function isTypeExportKind(kind: unknown): boolean {
  return kind === "type";
}

function hasRuntimeExport(mod: AbsModuleExports, name: string): boolean {
  return name === "default" ? mod.default !== undefined : Object.hasOwn(mod.named, name);
}

/**
 * 已求值 TS 模块的**纯类型导出名**侧表（`export type` / `export interface` /
 * `export declare` / `export type { ... }` / 传递类型再导出）。
 *
 * 按 `AbsModuleExports` 实例身份挂载（与 `absModuleCache` 条目同生命周期：
 * 缓存命中复用同一对象引用，逐出时随 GC 回收，不改变 `AbsModuleExports` 公共形状）。
 */
const moduleTypeExports = new WeakMap<AbsModuleExports, ReadonlySet<string>>();

const TS_TYPE_ONLY_FIELDS = new Set([
  "typeAnnotation",
  "returnType",
  "typeParameters",
  "typeArguments",
  "superTypeParameters",
  "superTypeArguments",
  "implements",
  "predicate",
]);

const TS_TYPE_ONLY_NODES = new Set([
  "TSTypeAliasDeclaration",
  "TSTypeParameterDeclaration",
  "TSTypeParameterInstantiation",
  "TSInterfaceDeclaration",
  "TSInterfaceBody",
  "TSPropertySignature",
  "TSMethodSignature",
  "TSIndexSignature",
  "TSCallSignatureDeclaration",
  "TSConstructSignatureDeclaration",
  "TSTypeAnnotation",
  "TSTypeQuery",
  "TSTypeReference",
  "TSQualifiedName",
  "TSTypeOperator",
  "TSArrayType",
  "TSTupleType",
  "TSOptionalType",
  "TSRestType",
  "TSUnionType",
  "TSIntersectionType",
  "TSConditionalType",
  "TSInferType",
  "TSMappedType",
  "TSIndexedAccessType",
  "TSParenthesizedType",
  "TSLiteralType",
  "TSTemplateLiteralType",
  "TSImportType",
  "TSFunctionType",
  "TSConstructorType",
  "TSTypePredicate",
  "TSNamedTupleMember",
  "TSDeclareFunction",
  "TSDeclareMethod",
]);

const AST_META_KEYS = new Set([
  "loc",
  "start",
  "end",
  "range",
  "leadingComments",
  "trailingComments",
  "innerComments",
  "comments",
  "tokens",
  "extra",
]);

type TsImportUsage = {
  /** 运行时值位置被引用的本地标识符名（保守：未知形态按值引用记入） */
  valueRefs: Set<string>;
  /** TS 类型位置被引用的本地标识符名（仅收集真实类型引用，不收属性/形参声明名） */
  typeRefs: Set<string>;
};

function rootEntityName(node: unknown): string | undefined {
  let cur: unknown = node;
  while (cur && typeof cur === "object") {
    const rec = cur as Record<string, unknown>;
    if (rec.type === "Identifier") {
      return typeof rec.name === "string" ? rec.name : undefined;
    }
    if (rec.type === "TSQualifiedName") {
      cur = rec.left;
      continue;
    }
    if (rec.type === "MemberExpression" && rec.computed !== true) {
      cur = rec.object;
      continue;
    }
    return undefined;
  }
  return undefined;
}

/**
 * 收集 TS 源码（keepTs AST）里本地标识符的值位置与类型位置引用。
 *
 * 用于判定值语法导入（`import { PathError } from "@nudojs/service"`）在 TS
 * 中是否被 import elision 擦除：仅在「运行时值位置零引用」且「类型位置有引用」
 * （或源模块导出纯类型）时才视为纯类型导入；只要在任意值位置被用到，仍报
 * `nudo:missing-export`。
 */
function collectTsImportUsage(root: Node): TsImportUsage {
  const valueRefs = new Set<string>();
  const typeRefs = new Set<string>();

  const collectTypeRefs = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const el of node) collectTypeRefs(el);
      return;
    }
    if (!node || typeof node !== "object") return;
    const rec = node as Record<string, unknown>;
    const type = rec.type;
    if (typeof type !== "string") return;

    switch (type) {
      case "TSTypeReference": {
        const rootName = rootEntityName(rec.typeName);
        if (rootName) typeRefs.add(rootName);
        collectTypeRefs(rec.typeParameters);
        collectTypeRefs(rec.typeArguments);
        return;
      }
      case "TSTypeQuery": {
        const rootName = rootEntityName(rec.exprName);
        if (rootName) typeRefs.add(rootName);
        collectTypeRefs(rec.typeArguments);
        collectTypeRefs(rec.typeParameters);
        return;
      }
      case "TSExpressionWithTypeArguments":
      case "TSInterfaceHeritage":
      case "TSClassImplements": {
        const rootName = rootEntityName(rec.expression);
        if (rootName) typeRefs.add(rootName);
        collectTypeRefs(rec.typeParameters);
        collectTypeRefs(rec.typeArguments);
        return;
      }
      case "TSTypeAliasDeclaration":
        collectTypeRefs(rec.typeParameters);
        collectTypeRefs(rec.typeAnnotation);
        return;
      case "TSInterfaceDeclaration":
        collectTypeRefs(rec.typeParameters);
        collectTypeRefs(rec.extends);
        collectTypeRefs(rec.body);
        return;
      case "TSPropertySignature":
      case "TSMethodSignature":
        if (rec.computed === true) collectTypeRefs(rec.key);
        collectTypeRefs(rec.typeParameters);
        collectTypeRefs(rec.parameters);
        collectTypeRefs(rec.params);
        collectTypeRefs(rec.typeAnnotation);
        collectTypeRefs(rec.returnType);
        return;
      case "TSTypeParameter":
        collectTypeRefs(rec.constraint);
        collectTypeRefs(rec.default);
        return;
      case "TSNamedTupleMember":
        collectTypeRefs(rec.elementType);
        return;
      case "TSMappedType":
        collectTypeRefs(rec.typeParameter);
        collectTypeRefs(rec.nameType);
        collectTypeRefs(rec.typeAnnotation);
        return;
      case "TSInferType":
        collectTypeRefs(rec.typeParameter);
        return;
      case "TSTypePredicate":
        collectTypeRefs(rec.typeAnnotation);
        return;
      case "TSImportType":
        collectTypeRefs(rec.typeParameters);
        collectTypeRefs(rec.typeArguments);
        return;
      case "Identifier":
        // 形参绑定（如 `(x: T) => R` 中的 `x`）：只走其自身类型注解，不把形参名当引用
        collectTypeRefs(rec.typeAnnotation);
        return;
      default:
        break;
    }

    for (const key of Object.keys(rec)) {
      if (AST_META_KEYS.has(key)) continue;
      const child = rec[key];
      if (child && typeof child === "object") collectTypeRefs(child);
    }
  };

  const collectOwnTypeRefs = (rec: Record<string, unknown>): void => {
    for (const key of TS_TYPE_ONLY_FIELDS) {
      const child = rec[key];
      if (child && typeof child === "object") collectTypeRefs(child);
    }
  };

  const visitPattern = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const el of node) visitPattern(el);
      return;
    }
    if (!node || typeof node !== "object") return;
    const rec = node as Record<string, unknown>;
    collectOwnTypeRefs(rec);
    switch (rec.type) {
      case "Identifier":
        return;
      case "ObjectPattern": {
        const props = rec.properties;
        if (Array.isArray(props)) {
          for (const p of props) {
            const prop = p as Record<string, unknown>;
            if (prop.type === "RestElement") {
              visitPattern(prop.argument);
              continue;
            }
            if (prop.computed === true) visit(prop.key);
            visitPattern(prop.value);
          }
        }
        return;
      }
      case "ArrayPattern": {
        const elems = rec.elements;
        if (Array.isArray(elems)) for (const e of elems) visitPattern(e);
        return;
      }
      case "AssignmentPattern":
        visit(rec.right);
        visitPattern(rec.left);
        return;
      case "RestElement":
        visitPattern(rec.argument);
        return;
      case "TSParameterProperty":
        visitPattern(rec.parameter);
        return;
      default:
        visit(node);
    }
  };

  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const el of node) visit(el);
      return;
    }
    if (!node || typeof node !== "object") return;
    const rec = node as Record<string, unknown>;
    const type = rec.type;
    if (typeof type !== "string") return;

    if (rec.declare === true || TS_TYPE_ONLY_NODES.has(type)) {
      collectTypeRefs(node);
      return;
    }
    if (
      (type === "ClassProperty" || type === "ClassPrivateProperty") &&
      rec.abstract === true
    ) {
      collectTypeRefs(node);
      return;
    }

    collectOwnTypeRefs(rec);

    switch (type) {
      case "Identifier":
        if (typeof rec.name === "string") valueRefs.add(rec.name);
        return;
      case "JSXIdentifier":
        if (typeof rec.name === "string") valueRefs.add(rec.name);
        return;
      case "ImportDeclaration":
      case "ExportAllDeclaration":
      case "PrivateName":
      case "MetaProperty":
      case "JSXClosingElement":
        return;
      case "JSXOpeningElement": {
        const name = rec.name as Record<string, unknown> | undefined;
        if (name && !(name.type === "JSXIdentifier" && typeof name.name === "string" && /^[a-z]/.test(name.name))) {
          visit(name);
        }
        visit(rec.attributes);
        return;
      }
      case "JSXAttribute":
        visit(rec.value);
        return;
      case "JSXMemberExpression":
        visit(rec.object);
        return;
      case "ExportNamedDeclaration": {
        if (isTypeExportKind(rec.exportKind)) {
          if (!rec.source) {
            collectTypeRefs(rec.declaration);
            const specs = rec.specifiers;
            if (Array.isArray(specs)) {
              for (const s of specs) {
                const local = (s as { local?: { name?: string } }).local?.name;
                if (local) typeRefs.add(local);
              }
            }
          }
          return;
        }
        if (rec.source) {
          visit(rec.declaration);
          return;
        }
        visit(rec.declaration);
        const specs = rec.specifiers;
        if (Array.isArray(specs)) {
          for (const s of specs) {
            const sp = s as { exportKind?: string; local?: { name?: string } };
            const local = sp.local?.name;
            if (!local) continue;
            // 本地再导出（`import { I } from "./dep"; export { I };`）不是值使用：
            // 它随被再导出绑定自身的种类擦除——源模块把该名导出为纯类型时整条
            // 再导出在编译期消失，由源模块的类型导出侧表裁定（见
            // makeElidedTypeImport）；值绑定的再导出处仍在运行时表里。
            if (isTypeExportKind(sp.exportKind)) typeRefs.add(local);
          }
        }
        return;
      }
      case "ExportDefaultDeclaration": {
        const decl = rec.declaration as Record<string, unknown> | undefined;
        if (
          isTypeExportKind(rec.exportKind) ||
          (decl && (decl.declare === true || TS_TYPE_ONLY_NODES.has(String(decl.type ?? ""))))
        ) {
          collectTypeRefs(decl);
          return;
        }
        visit(decl);
        return;
      }
      case "VariableDeclarator":
        visitPattern(rec.id);
        visit(rec.init);
        return;
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression":
        if (Array.isArray(rec.params)) for (const p of rec.params) visitPattern(p);
        visit(rec.body);
        return;
      case "ClassDeclaration":
      case "ClassExpression":
        visit(rec.decorators);
        visit(rec.superClass);
        visit(rec.body);
        return;
      case "ClassMethod":
      case "ClassPrivateMethod":
      case "ObjectMethod":
        visit(rec.decorators);
        if (rec.computed === true) visit(rec.key);
        if (Array.isArray(rec.params)) for (const p of rec.params) visitPattern(p);
        visit(rec.body);
        return;
      case "ClassProperty":
      case "ClassPrivateProperty":
      case "ClassAccessorProperty":
        visit(rec.decorators);
        if (rec.computed === true) visit(rec.key);
        visit(rec.value);
        return;
      case "ObjectProperty":
        if (rec.computed === true || rec.shorthand === true) visit(rec.key);
        visit(rec.value);
        return;
      case "MemberExpression":
      case "OptionalMemberExpression":
        visit(rec.object);
        if (rec.computed === true) visit(rec.property);
        return;
      case "CatchClause":
        visitPattern(rec.param);
        visit(rec.body);
        return;
      case "LabeledStatement":
      case "BreakStatement":
      case "ContinueStatement":
        visit(rec.body);
        return;
      case "TSEnumDeclaration": {
        const body = rec.body as { members?: unknown[] } | undefined;
        const members = Array.isArray(body?.members)
          ? body.members
          : Array.isArray(rec.members)
            ? rec.members
            : [];
        for (const m of members) {
          visit((m as { initializer?: unknown }).initializer);
        }
        return;
      }
      case "TSModuleDeclaration":
        visit(rec.body);
        return;
      case "RestElement":
      case "AssignmentPattern":
      case "ObjectPattern":
      case "ArrayPattern":
      case "TSParameterProperty":
        visitPattern(rec);
        return;
      default:
        break;
    }

    for (const key of Object.keys(rec)) {
      if (AST_META_KEYS.has(key) || TS_TYPE_ONLY_FIELDS.has(key)) continue;
      const child = rec[key];
      if (child && typeof child === "object") visit(child);
    }
  };

  visit(root);
  return { valueRefs, typeRefs };
}

function parseTsImportUsage(source: string, filename: string | undefined): TsImportUsage | null {
  try {
    const keepTs = parse(source, filename ? { filename, keepTs: true } : { keepTs: true });
    return collectTsImportUsage(keepTs);
  } catch {
    /* 非常规源 / keepTs 解析失败 ⇒ 保守回落（不跳过缺名诊断） */
    return null;
  }
}

/**
 * TS import elision 判据：值语法导入的本地名是否会被编译期擦除——
 * 非 JS 文件、运行时值位置零引用，且（类型位置有引用，或源模块把该名导出为纯类型）。
 * 判定为擦除 ⇒ 不报 `missing-export`，也不产生运行时绑定。
 */
function makeElidedTypeImport(
  source: string,
  fromFile: string | undefined,
): (local: string, imported: string | undefined, mod: AbsModuleExports) => boolean {
  if (parseModeFor(fromFile) === "js") return () => false;
  let usage: TsImportUsage | null | undefined;
  return (local, imported, mod) => {
    if (usage === undefined) usage = parseTsImportUsage(source, fromFile);
    if (!usage || usage.valueRefs.has(local)) return false;
    if (usage.typeRefs.has(local)) return true;
    return imported !== undefined && (moduleTypeExports.get(mod)?.has(imported) ?? false);
  };
}

function isTypeOnlyDeclNode(decl: Record<string, unknown> | null | undefined): boolean {
  if (!decl) return false;
  if (decl.declare === true) return true;
  const t = decl.type;
  return (
    t === "TSTypeAliasDeclaration" ||
    t === "TSInterfaceDeclaration" ||
    t === "TSDeclareFunction"
  );
}

function collectDeclaredNames(decl: Record<string, unknown> | null | undefined, out: Set<string>): void {
  if (!decl) return;
  if (decl.type === "VariableDeclaration" && Array.isArray(decl.declarations)) {
    for (const d of decl.declarations) {
      const id = (d as { id?: { type?: string; name?: string } }).id;
      if (id?.type === "Identifier" && id.name) out.add(id.name);
    }
    return;
  }
  const id = decl.id as { type?: string; name?: string } | undefined;
  if (id?.type === "Identifier" && id.name) out.add(id.name);
}

function exportIdentName(node: { type?: string; name?: string; value?: string } | null | undefined): string | undefined {
  if (!node) return undefined;
  return node.type === "StringLiteral" ? node.value : node.name;
}

/**
 * 值语法导入里会在编译期被擦除的本地名：显式 `type` 导入，或源模块把该名导出
 * 为纯类型且没有同名运行时导出（`import { Shape } from "./dep.ts"` 而依赖只有
 * `export interface Shape`）。这类本地名不产生运行时绑定；以它为目标的本地再
 * 导出（`export { Shape };`）同样随它在编译期消失，不进运行时导出表。
 */
function elidedTypeImportLocals(
  body: Array<Record<string, unknown>>,
  modules: Record<string, AbsModuleExports>,
): Set<string> {
  const out = new Set<string>();
  for (const stmt of body) {
    if (stmt.type !== "ImportDeclaration") continue;
    const spec = (stmt.source as { value?: unknown } | undefined)?.value;
    const dep = typeof spec === "string" ? modules[spec] : undefined;
    const depTypes = dep ? moduleTypeExports.get(dep) : undefined;
    const specs = Array.isArray(stmt.specifiers) ? stmt.specifiers : [];
    for (const rawSp of specs) {
      const sp = rawSp as {
        type?: string;
        importKind?: string;
        local?: { name?: string } | null;
        imported?: { type?: string; name?: string; value?: string } | null;
      };
      const local = sp.local?.name;
      if (!local) continue;
      if (isTypeImportKind(stmt.importKind) || isTypeImportKind(sp.importKind)) {
        out.add(local);
        continue;
      }
      if (dep && depTypes) {
        const imported =
          sp.type === "ImportDefaultSpecifier"
            ? "default"
            : sp.type === "ImportSpecifier"
              ? exportIdentName(sp.imported)
              : undefined;
        if (imported && !hasRuntimeExport(dep, imported) && depTypes.has(imported)) {
          out.add(local);
        }
      }
    }
  }
  return out;
}

/**
 * 收集 TS 模块（keepTs AST）中**仅在类型空间存在**的导出名集合。
 * 同名值导出存在（声明合并：`export const X = ...; export type X = ...`）时
 * 不计入纯类型导出，保证值导出语义优先。
 */
function collectTypeOnlyExportNames(
  keepTsFile: Node,
  modules: Record<string, AbsModuleExports>,
  runtimeExports: AbsModuleExports,
): Set<string> {
  const out = new Set<string>();
  const body = ((keepTsFile as { program?: { body?: unknown[] } }).program?.body ?? []) as Array<
    Record<string, unknown>
  >;

  const localTypeDecls = elidedTypeImportLocals(body, modules);
  for (const stmt of body) {
    if (isTypeOnlyDeclNode(stmt)) collectDeclaredNames(stmt, localTypeDecls);
  }

  for (const stmt of body) {
    if (stmt.type === "ExportNamedDeclaration") {
      const sourceSpec = (stmt.source as { value?: unknown } | undefined)?.value;
      if (typeof sourceSpec === "string") {
        const dep = modules[sourceSpec];
        const depTypes = dep ? moduleTypeExports.get(dep) : undefined;
        const specs = Array.isArray(stmt.specifiers) ? stmt.specifiers : [];
        for (const rawSp of specs) {
          const sp = rawSp as {
            type?: string;
            exportKind?: string;
            local?: { type?: string; name?: string; value?: string } | null;
            exported?: { type?: string; name?: string; value?: string } | null;
          };
          const exported = exportIdentName(sp.exported);
          if (!exported) continue;
          if (sp.type === "ExportNamespaceSpecifier") {
            if (isTypeExportKind(stmt.exportKind)) out.add(exported);
            continue;
          }
          if (sp.type !== "ExportSpecifier") continue;
          if (isTypeExportKind(stmt.exportKind) || isTypeExportKind(sp.exportKind)) {
            out.add(exported);
            continue;
          }
          const local = exportIdentName(sp.local);
          if (local && dep && !hasRuntimeExport(dep, local) && depTypes?.has(local)) {
            out.add(exported);
          }
        }
      } else {
        const decl = stmt.declaration as Record<string, unknown> | null | undefined;
        if (decl && (isTypeExportKind(stmt.exportKind) || isTypeOnlyDeclNode(decl))) {
          collectDeclaredNames(decl, out);
        }
        const specs = Array.isArray(stmt.specifiers) ? stmt.specifiers : [];
        for (const rawSp of specs) {
          const sp = rawSp as {
            type?: string;
            exportKind?: string;
            local?: { name?: string } | null;
            exported?: { type?: string; name?: string; value?: string } | null;
          };
          if (sp.type !== "ExportSpecifier") continue;
          const exported = exportIdentName(sp.exported);
          const local = sp.local?.name;
          if (!exported || !local) continue;
          if (isTypeExportKind(stmt.exportKind) || isTypeExportKind(sp.exportKind) || localTypeDecls.has(local)) {
            out.add(exported);
          }
        }
      }
    } else if (stmt.type === "ExportAllDeclaration") {
      const sourceSpec = (stmt.source as { value?: unknown } | undefined)?.value;
      const dep = typeof sourceSpec === "string" ? modules[sourceSpec] : undefined;
      const depTypes = dep ? moduleTypeExports.get(dep) : undefined;
      if (depTypes) {
        for (const name of depTypes) {
          if (name !== "default") out.add(name);
        }
      }
    } else if (stmt.type === "ExportDefaultDeclaration") {
      const decl = stmt.declaration as Record<string, unknown> | null | undefined;
      if (
        isTypeExportKind(stmt.exportKind) ||
        isTypeOnlyDeclNode(decl) ||
        (decl?.type === "Identifier" && typeof decl.name === "string" && localTypeDecls.has(decl.name))
      ) {
        out.add("default");
      }
    }
  }

  for (const name of [...out]) {
    if (hasRuntimeExport(runtimeExports, name)) out.delete(name);
  }
  return out;
}

/**
 * 剔除值语法再导出因未带 `type` 关键字而落进运行时导出表的伪 `unknown` 槽——
 * 仅当源模块确实将该名导出为纯类型（且无值导出）时剔除，不触及真实缺名再导出
 * （`export { nope } from "./m.js"` 仍保留 unknown 槽）。两种写法同一口径：
 * `export { T } from "./dep.ts"`，以及先导入再本地转出
 * （`import { T } from "./dep.ts"; export { T };`）。
 */
function pruneTypeOnlyReExports(
  keepTsFile: Node,
  modules: Record<string, AbsModuleExports>,
  exports: AbsModuleExports,
): void {
  if (!exports.evaluated) return;
  const body = ((keepTsFile as { program?: { body?: unknown[] } }).program?.body ?? []) as Array<
    Record<string, unknown>
  >;
  const elidedImports = elidedTypeImportLocals(body, modules);
  for (const stmt of body) {
    if (stmt.type !== "ExportNamedDeclaration" || isTypeExportKind(stmt.exportKind)) continue;
    const sourceSpec = (stmt.source as { value?: unknown } | undefined)?.value;
    if (typeof sourceSpec !== "string") {
      // 本地转出（无 source）：目标是被擦除的纯类型导入 ⇒ 不进运行时导出表
      for (const rawSp of (Array.isArray(stmt.specifiers) ? stmt.specifiers : [])) {
        const sp = rawSp as {
          type?: string;
          exportKind?: string;
          local?: { name?: string } | null;
          exported?: { type?: string; name?: string; value?: string } | null;
        };
        if (sp.type !== "ExportSpecifier" || isTypeExportKind(sp.exportKind)) continue;
        const local = sp.local?.name;
        const exported = exportIdentName(sp.exported);
        if (!local || !exported || !elidedImports.has(local)) continue;
        if (exported === "default") delete exports.default;
        else delete exports.named[exported];
      }
      continue;
    }
    const dep = modules[sourceSpec];
    if (!dep?.evaluated) continue;
    const depTypes = moduleTypeExports.get(dep);
    if (!depTypes || depTypes.size === 0) continue;
    const specs = Array.isArray(stmt.specifiers) ? stmt.specifiers : [];
    for (const rawSp of specs) {
      const sp = rawSp as {
        type?: string;
        exportKind?: string;
        local?: { type?: string; name?: string; value?: string } | null;
        exported?: { type?: string; name?: string; value?: string } | null;
      };
      if (sp.type !== "ExportSpecifier" || isTypeExportKind(sp.exportKind)) continue;
      const local = exportIdentName(sp.local);
      const exported = exportIdentName(sp.exported);
      if (!local || !exported) continue;
      if (!hasRuntimeExport(dep, local) && depTypes.has(local)) {
        if (exported === "default") delete exports.default;
        else delete exports.named[exported];
      }
    }
  }
}

/**
 * named import / re-export 缺名 → missing-export issue。
 * zero-FP：仅当源模块导出表来自成功求值（`evaluated`）才报——fail-closed 空表 /
 * harvest stub / 缺模块不报，避免与 module-missing 叠报。
 *
 * TypeScript 纯类型导入/再导出（显式 `import type` / `import { type T }` /
 * `export type { T }` / `export { type T }`，以及 TS 文件中仅在类型位置使用或
 * 再导出纯类型的值语法形式）在编译期擦除，不产生运行时导出依赖，不报缺名；
 * 若纯类型在运行时值位置被引用（或值导出真缺失）仍严格上报 `nudo:missing-export`。
 */
export function collectMissingExportIssues(
  source: string,
  modules: Record<string, AbsModuleExports>,
  fromFile: string,
  ast?: (filename?: string) => File,
): AbsModuleLoadIssue[] {
  const issues: AbsModuleLoadIssue[] = [];
  let file: Node;
  try {
    file = ast ? ast(fromFile) : parse(source, { filename: fromFile });
  } catch {
    return issues;
  }
  const tsFile = parseModeFor(fromFile) !== "js";
  const isElidedTypeImport = makeElidedTypeImport(source, fromFile);
  const from = moduleLabel(fromFile);
  const push = (spec: string, name: string, kind: "import" | "re-export") => {
    issues.push({
      kind: "missing-export",
      label: `${spec}#${name}`,
      reason:
        kind === "import"
          ? `Module '${spec}' has no export '${name}' (from ${from})`
          : `Module '${spec}' has no export '${name}' to re-export (from ${from})`,
    });
  };
  const checkName = (
    spec: string,
    name: string,
    kind: "import" | "re-export",
    localName?: string,
  ) => {
    const mod = modules[spec];
    // 仅成功求值的导出表才可作缺名判定（zero-FP）
    if (!mod?.evaluated) return;
    // own-property：`in` 走原型链，toString 等继承名会漏报缺名
    if (hasRuntimeExport(mod, name)) return;
    if (tsFile) {
      if (kind === "re-export") {
        if (moduleTypeExports.get(mod)?.has(name)) return;
      } else if (localName && isElidedTypeImport(localName, name, mod)) {
        return;
      }
    }
    push(spec, name, kind);
  };

  const body = ((file as { program?: { body?: unknown[] } }).program?.body ?? []) as Array<{
    type?: string;
    importKind?: string;
    exportKind?: string;
    source?: { value?: unknown };
    specifiers?: Array<{
      type?: string;
      importKind?: string;
      exportKind?: string;
      local?: { name?: string; type?: string; value?: string } | null;
      imported?: { type?: string; name?: string; value?: string } | null;
      exported?: { type?: string; name?: string; value?: string } | null;
    }>;
  }>;
  for (const stmt of body) {
    if (stmt.type === "ImportDeclaration" && typeof stmt.source?.value === "string") {
      if (isTypeImportKind(stmt.importKind)) continue;
      const spec = stmt.source.value;
      for (const sp of stmt.specifiers ?? []) {
        if (sp.type === "ImportDefaultSpecifier") {
          checkName(spec, "default", "import", sp.local?.name);
        } else if (sp.type === "ImportSpecifier") {
          if (isTypeImportKind(sp.importKind)) continue;
          const imported =
            sp.imported?.type === "StringLiteral" ? sp.imported.value : sp.imported?.name;
          if (imported !== undefined) checkName(spec, imported, "import", sp.local?.name);
        }
      }
    } else if (
      stmt.type === "ExportNamedDeclaration" &&
      typeof stmt.source?.value === "string"
    ) {
      if (isTypeExportKind(stmt.exportKind)) continue;
      const spec = stmt.source.value;
      for (const sp of stmt.specifiers ?? []) {
        if (sp.type !== "ExportSpecifier" || isTypeExportKind(sp.exportKind)) continue;
        const local = sp.local?.type === "StringLiteral" ? sp.local.value : sp.local?.name;
        if (local !== undefined) checkName(spec, local, "re-export");
      }
    }
  }
  return issues;
}

/**
 * `export *` 同名冲突 ⇒ ESM **歧义导出**（Bug 269）：同名绑定若来自**不同
 * 模块**，按规范该名**不导出**（宿主的导入方在链接期
 * `SyntaxError: contains conflicting star exports for name 'x'`）。
 *
 * 运行时合并（core `__nudoExportStar`）按源序后者覆盖——那是取值取舍；本函数
 * 在模块导出表上**剔除歧义名**，使导入方走 `nudo:missing-export`（ERROR）而不是
 * 拿到一个宿主不可能产出的确定字面量。与 core `collectAbsExports` 的歧义口径
 * 一致（显式导出遮蔽星号导出 ⇒ 永不歧义）。
 */
function dropAmbiguousStarExports(
  file: Node,
  modules: Record<string, AbsModuleExports>,
  exports: AbsModuleExports,
): void {
  const body = ((file as { program?: { body?: unknown[] } }).program?.body ?? []) as Array<{
    type?: string;
    exportKind?: string;
    source?: { value?: unknown };
    declaration?: { type?: string; id?: { name?: string } | null; declarations?: Array<{ id?: { type?: string; name?: string } }> };
    specifiers?: Array<{
      type?: string;
      exportKind?: string;
      local?: { type?: string; name?: string; value?: string } | null;
      exported?: { type?: string; name?: string; value?: string } | null;
    }>;
  }>;

  // 显式导出名（decl / specifier / 显式 re-export）恒压过星号导出。
  const explicit = new Set<string>();
  const starSpecs: string[] = [];
  for (const stmt of body) {
    if (stmt.type === "ExportAllDeclaration") {
      if (!isTypeExportKind(stmt.exportKind) && typeof stmt.source?.value === "string") {
        starSpecs.push(stmt.source.value);
      }
      continue;
    }
    if (stmt.type !== "ExportNamedDeclaration" || isTypeExportKind(stmt.exportKind)) continue;
    for (const sp of stmt.specifiers ?? []) {
      if (sp.type !== "ExportSpecifier" && sp.type !== "ExportNamespaceSpecifier") continue;
      if (isTypeExportKind(sp.exportKind)) continue;
      const name = sp.exported?.type === "StringLiteral" ? sp.exported.value : sp.exported?.name;
      if (name !== undefined) explicit.add(name);
    }
    const decl = stmt.declaration;
    if (!decl) continue;
    if (decl.id?.name) explicit.add(decl.id.name);
    for (const d of decl.declarations ?? []) {
      if (d.id?.type === "Identifier" && d.id.name) explicit.add(d.id.name);
    }
  }
  if (starSpecs.length < 2) return;

  const providers = new Map<string, Abs>();
  const ambiguous = new Set<string>();
  for (const spec of starSpecs) {
    const mod = modules[spec];
    if (!mod?.named) continue;
    for (const [k, v] of Object.entries(mod.named)) {
      if (explicit.has(k) || ambiguous.has(k)) continue;
      const prev = providers.get(k);
      if (prev !== undefined && prev !== v) {
        ambiguous.add(k);
        delete exports.named[k];
        continue;
      }
      providers.set(k, v);
    }
  }
}

/**
 * 递归求值相对依赖 + 裸包 harvest，产出入口可用的 modules 表。
 * 循环依赖：先放空表再回填（partial 导出表——环内尚未求值的导出不可见），
 * 并记录 cycle/depth/missing/missing-export 供诊断。
 */
export function evalAbsModuleGraph(
  entrySource: string,
  entryFile: string,
  opts: AbsGraphOptions = {},
): AbsModuleGraphResult {
  return runWithSharedSourceAstScope(() =>
    evalAbsModuleGraphUnscoped(entrySource, entryFile, opts),
  );
}

function evalAbsModuleGraphUnscoped(
  entrySource: string,
  entryFile: string,
  opts: AbsGraphOptions = {},
): AbsModuleGraphResult {
  // 共享写边界：本函数是不经 analyzeFile 的宿主（LSP hover / code action / agent 工具的
  // checkSource 注入装配、vite 插件）读会话缓存的唯一入口 ⇒ 读缓存（absModuleCache /
  // harvest 缓存）之前先丢弃被上一轮就地写污染的条目。analyzeFile* 已在入口做过同一
  // 检查（代数没变 ⇒ 这里零成本）。
  enforceSharedWriteBoundary();
  // Bug ② / Bug 456：**不再**每轮清空 live import 刷新注册表。模块实例会被
  // 会话缓存（abs-module 缓存 / evaluator run 缓存）跨轮复用，其 refresh 闭包
  // 仍须活着——清了它，跨模块 import 绑定就永久停在绑定时刻的快照：ESM import
  // 环里先求值的一侧绑定到 unknown 且此后无人再刷新，环内调用恒得 unknown。
  // 注册表现按「模块域存活」自清（core live-imports.ts 持弱引用；闭包由模块域
  // 变量强持有）——显式清理由 clearAbsModuleCache（模块缓存全清）承担。
  const load = opts.loadModule ?? defaultAbsLoadModule;
  // 命中校验分叉开关：opts.loadModule 存在（custom loader，LSP buffer 等）时
  // 条目自身按 loader 内容复核；缺省（默认 loader）保持 stat 快路径（见
  // evalDep 命中段）——注意判据是 opts 而非 load（load 恒为函数）。
  const customLoad = opts.loadModule;
  // 缺省不按深度截断（见 AbsGraphOptions.maxDepth）：Infinity 使 `depth > maxDepth` 恒假。
  const maxDepth = opts.maxDepth !== undefined && Number.isFinite(opts.maxDepth) ? opts.maxDepth : Number.POSITIVE_INFINITY;
  const cache = new Map<string, AbsModuleExports>();
  const loading: string[] = [];
  const lookupToolchain = makeToolchainLookup();
  // 入口分析上下文的 env（项目级 + 入口文件级；相对路径说明符按入口目录
  // 绝对化 ⇒ 后续依赖求值不再依赖进程级 env 基准槽）。继承给整张依赖图；
  // 依赖自身的 `/// @nudo:env` 只并入该依赖及其子树。
  const rootEnvNames = withBundlerConfigEnv(
    entryFile,
    opts.envNames && opts.envNames.length > 0
      ? absolutizeEnvSpec(opts.envNames, dirname(entryFile))
      : [],
  );
  type GraphEnvBundle = {
    names: string[];
    key: string;
    globals: Record<string, Abs>;
    modules: Record<string, AbsModuleExports>;
  };
  const envBundles = new Map<string, GraphEnvBundle>();
  const envBundleOf = (names: string[], baseDir: string): GraphEnvBundle => {
    const key = envKeyFor(names, baseDir);
    let hit = envBundles.get(key);
    if (hit) return hit;
    hit = {
      names,
      key,
      globals: names.length > 0 ? collectEnvGlobals(names) : {},
      modules: names.length > 0 ? collectEnvModules(names) : {},
    };
    envBundles.set(key, hit);
    return hit;
  };
  /**
   * 当前求值链是否在**包 JS**（裸包入口及其相对依赖）里。`evalDep` 据此做两件事：
   * 装载失败不设 gate-fatal（包里顶层副作用引用宿主缺失的全局不该判死整文件）、
   * 体积超预算不执行（回落 harvest，见 `packageJsMaxChars`）。
   */
  let pkgJsDepth = 0;
  /**
   * 当前顶层裸包依赖图预算（`evalPackageJsEntry` 在 pkgJsDepth 0→1 时新建）。
   * 超预算 ⇒ 该包图剩余模块/依赖全部不透明：不 parse、不递归、不 harvest
   * 传递依赖；回落到该包自己的声明面 harvest。嵌套包共享同一预算。
   */
  type PackageGraphBudget = { modules: number; chars: number; exhausted: boolean };
  let packageGraphBudget: PackageGraphBudget | undefined;
  const issues: AbsModuleLoadIssue[] = [];
  const seenIssue = new Set<string>();
  // 未去重的全量 issue 流水：缓存条目的子树切片从这里截取，保证自包含。
  // seenIssue 只服务入口 flat 列表的展示去重；若切片也从去重后的 issues 截取，
  // 兄弟模块共享同一 issue（两个模块 import 同一缺失文件）时，后到兄弟的
  // 切片被饿死为空，缓存命中重放丢失该子树装载诊断（BUG-010）。
  const issueFlow: AbsModuleLoadIssue[] = [];
  // 本轮求值内各依赖模块的子树指纹元数据（DESIGN-002）：命中条目从缓存条目
  // 回填，新求值模块组合自直接本地依赖（已含各依赖的传递闭包）——父模块
  // 组合零额外 I/O。via = 本模块自身的装载询问对（无条件记录：fresh 求值
  // 同一口径下 loader（若有）会被问同一对，含此前未接手的接管方向）。
  // null = 子树不可追踪（环进行中 / depth 截断 / 依赖缺失），向上传播
  // fail-closed：不可追踪的模块不进会话缓存（宁冷勿陈旧）。
  const depMeta = new Map<
    string,
    | {
        contentHash: string;
        toolchainFingerprint: string;
        depFingerprints: AbsModuleDepFingerprint[];
        via?: { spec: string; fromFile: string };
        envNames?: string[];
        envKey?: string;
      }
    | null
  >();

  const pushIssue = (kind: AbsModuleLoadIssue["kind"], label: string, reason: string) => {
    const iss: AbsModuleLoadIssue = { kind, label, reason };
    issueFlow.push(iss);
    const key = `${kind}:${label}`;
    if (seenIssue.has(key)) return;
    seenIssue.add(key);
    issues.push(iss);
  };

  // 单轮 I/O 记忆。不变量：一轮遍历是**同步** DFS（无 await），期间磁盘世界
  // 与 loader 视图不变 ⇒ 同一装载询问对、同一磁盘路径至多取一次内容、算一次
  // hashSource。命中校验对每个命中条目都逐文件复核其传递闭包，无记忆时同一
  // 文件被重读重哈希 O(命中数 × 闭包大小) 次（dogfood：descriptor.ts 90 秒内
  // 11,080 次命中 ⇒ 97,550 次读盘 + hashSource）。异常不记忆：读失败 / loader
  // 抛错按原语义当场传播，不把瞬时故障钉成结论。
  // hash 记忆键 = 来源 + 身份：loader 内容按询问对（同一文件经不同询问对可被
  // loader 覆写——按路径记会把磁盘 hash 钉给 buffer 内容），磁盘内容按稳定路径。
  const askMemo = new Map<string, string | undefined>();
  const diskMemo = new Map<string, string>();
  const hashMemo = new Map<string, string>();
  const askLoader = (spec: string, fromFile: string): string | undefined => {
    if (customLoad === undefined) return undefined;
    const key = `${spec}\u0000${fromFile}`;
    if (!askMemo.has(key)) askMemo.set(key, customLoad(spec, fromFile));
    return askMemo.get(key);
  };
  const diskContent = (path: string): string => {
    let content = diskMemo.get(path);
    if (content === undefined) {
      content = readFileSync(path, "utf-8");
      diskMemo.set(path, content);
    }
    return content;
  };
  const hashOnce = (key: string, compute: () => string): string => {
    let hash = hashMemo.get(key);
    if (hash === undefined) {
      hash = compute();
      hashMemo.set(key, hash);
    }
    return hash;
  };
  const askHash = (spec: string, fromFile: string): string =>
    hashOnce(`ask\u0000${spec}\u0000${fromFile}`, () => hashSource(askLoader(spec, fromFile)!));
  const diskHash = (path: string): string =>
    hashOnce(`disk\u0000${path}`, () => hashSource(diskContent(path)));
  /**
   * 子树内容指纹复核（DESIGN-002，loader 感知）：对条目记录的每个传递依赖取
   * 「当前装载内容」并 hashSource 比对——当前调用带 custom loader 且条目带装载
   * 询问证据（via.spec/fromFile）→ 先按原询问对重问 loader（loader 覆写内容对
   * 磁盘 stat 不可见：磁盘比对既会陈旧——buffer A→B 磁盘未动，也会永久 miss
   * ——虚拟内容 ≠ 磁盘但稳定）；loader 不接手（undefined）→ 该依赖此刻本就从
   * 磁盘装载，回落磁盘读取。无 custom loader（默认路径）纯磁盘读取——与历史
   * 行为逐字节一致，stat 快路径语义不动。读失败（依赖被删）/ loader 抛错 /
   * hash 翻转 → false（miss 重求值：删除场景重求值会重新报 missing，而不是
   * 重放旧 issue；宁冷勿陈旧）。成本经上方记忆收敛为每文件每轮一次取内容 +
   * hash。
   */
  const depFingerprintCurrent = (deps: AbsModuleDepFingerprint[]): boolean => {
    for (const d of deps) {
      // Babel 配置/插件变化会改变该依赖的转换结果（即使文件内容/stat 未动）。
      // 无配置 "" 与配置出现/消失同样必须逐项比对，保证暖缓存不陈旧。
      if (lookupToolchain(d.path).fingerprint !== d.toolchainFingerprint) return false;
      // env 身份（含 path env 内容 / 预载状态）变了 ⇒ 该依赖的求值结果可能
      // 不同（env 全局 / env 模块可见性），父条目不得回放旧子树。
      if (d.envKey && envKeyFor(d.envNames ?? [], dirname(d.path)) !== d.envKey) return false;
      let hash: string;
      try {
        const via = customLoad ? d.via : undefined;
        if (via === undefined) {
          hash = diskHash(d.path);
        } else {
          const viaLoader = askLoader(via.spec, via.fromFile);
          hash =
            viaLoader === undefined
              ? diskHash(d.path)
              : hashOnce(`ask\u0000${via.spec}\u0000${via.fromFile}`, () => hashSource(viaLoader));
        }
      } catch {
        return false;
      }
      if (hash !== d.hash) return false;
    }
    return true;
  };

  /**
   * 裸包入口求值。包 JS 是**发行产物**（打包器 chunk）：顶层副作用可引用宿主缺失的
   * 全局（`self` / `window`）⇒ 原生 ReferenceError。这里接住并**丢弃该包**（调用方
   * 回落 harvest），同时把装载栈复原到调用前——`evalDep` 的 `loading.pop()` 只在正常
   * 返回时发生，异常会把半截链路留在栈上，后续模块会被误判成环（`cache` 里已写入的
   * 空占位保留：fail-closed 空导出表，兄弟导入方拿到空表后同样回落 harvest）。
   */
  function evalPackageJsEntry(
    absPath: string,
    spec: string,
    fromFile: string,
    depth: number,
    envNames: readonly string[],
  ): { exports?: AbsModuleExports; thrown?: unknown } {
    const mark = loading.length;
    const isRootPackage = pkgJsDepth === 0;
    const prevBudget = packageGraphBudget;
    if (isRootPackage) packageGraphBudget = { modules: 0, chars: 0, exhausted: false };
    pkgJsDepth++;
    try {
      return { exports: evalDep(absPath, spec, fromFile, depth, envNames) };
    } catch (thrown) {
      loading.length = mark;
      return { thrown };
    } finally {
      pkgJsDepth--;
      if (isRootPackage) packageGraphBudget = prevBudget;
    }
  }

  function evalDep(
    absPathRaw: string,
    spec: string,
    fromFile: string,
    depth: number,
    inheritedEnvNames: readonly string[],
  ): AbsModuleExports {
    // 键/图节点统一 stablePathKey（FIX-RESIDUAL-4）：resolve 输出是 fs 原生
    // 形态（Windows `c:\x`），逐出方可能传 `c:/x` / `/c:/x`——同键才命中。
    // fs 调用（stat/read）接受 `/` 形态，无需保留原拼写。
    const absPath = stablePathKey(absPathRaw);
    const cycleIndex = loading.indexOf(absPath);
    if (cycleIndex !== -1) {
      const chain = [...loading.slice(cycleIndex), absPath];
      pushIssue(
        "cycle",
        moduleLabel(absPath),
        `Circular module load: ${chain.join(" -> ")} (bindings inside the cycle resolve to their partially evaluated types)`,
      );
      return cache.get(absPath) ?? { named: {} };
    }

    // 本轮已定出导出表的模块：直接返回（环内 / 已走过的子树不重走）。
    if (cache.has(absPath)) return cache.get(absPath)!;

    const toolchainFingerprint = lookupToolchain(absPath).fingerprint;

    // 会话缓存命中：自身指纹 + 子树内容指纹（DESIGN-002）逐项复核，跳过重读
    // 重解析；byPath 也回填完整导出。指纹翻转（任何传递依赖内容变更）→
    // 删条目走 miss 重求值。自身指纹按 loader 分叉：custom loader（LSP 未保存
    // buffer 等）对「磁盘存在 + loader 覆写内容」磁盘盲——stat 相等不代表
    // loader 内容未变，改按「loader 当前内容 hash == 插入时实际求值源码 hash」
    // 复核（宁冷勿陈旧）；loader 不接手该路径（undefined）→ 求值源码本来自
    // 磁盘，回落 stat。默认 loader（无 opts.loadModule）保持 stat 快路径，
    // 不退化为每依赖内容读。
    const shared = absModuleCache.get(absPath);
    // 命中校验已取过的内容：miss 后重装载直接复用（同参同时刻），
    // 不对同一 loader 二次调用。
    let preloaded: string | undefined;
    if (shared) {
      // 当前继承 env ∪ 条目记录的自身指令 env ⇒ 当前生效 env 指纹。
      // env 变化（项目配置 / 入口文件指令 / path env 内容或预载状态）必须
      // miss，不得回放按另一套 env 求出的导出表。
      const hitEnvNames = effectiveEnvNames(inheritedEnvNames, shared.ownEnvNames ?? []);
      const hitEnvKey = envKeyFor(hitEnvNames, dirname(absPath));
      let hit =
        shared.toolchainFingerprint === toolchainFingerprint &&
        shared.envKey === hitEnvKey;
      if (hit) {
        try {
          const viaLoader = askLoader(spec, fromFile);
          if (viaLoader !== undefined) {
            preloaded = viaLoader;
            hit = askHash(spec, fromFile) === shared.contentHash;
          } else {
            const st = statFingerprint(absPath);
            hit = st !== undefined && st.mtimeMs === shared.mtimeMs && st.size === shared.size;
            // custom loader 在场但当前不接管该路径：条目可能是 loader 时期的
            // 覆写内容（如 LSP buffer 未保存即关闭回退磁盘），stat 只证明磁盘
            // 未动、不证明条目内容 == 磁盘内容——补内容 hash 复核（宁冷勿陈旧；
            // 读出的磁盘内容进 preloaded，miss 重装载复用不二次读盘）。
            // 默认 loader（无 opts.loadModule）插入内容本就来自磁盘，保持纯
            // stat 快路径（DESIGN-002），不退化为每依赖内容读。
            if (hit && customLoad) {
              preloaded = diskContent(absPath);
              hit = diskHash(absPath) === shared.contentHash;
            }
          }
          // 子树复核同口径 loader 感知：带装载证据的传递依赖按原询问对重问
          // 当前 loader（depFingerprintCurrent）——loader 覆写传递依赖且磁盘
          // 未动时，自身指纹双双通过也不得陈旧命中。
          if (hit) hit = depFingerprintCurrent(shared.depFingerprints);
        } catch {
          /* 文件已删除 / loader 抛错 → 指纹失效，走 miss 重新装载 */
        }
      }
      if (hit) {
        shared.touchedGeneration = analysisGeneration();
        for (const iss of shared.issues) pushIssue(iss.kind, iss.label, iss.reason);
        cache.set(absPath, shared.exports);
        // via 无条件记录（装载询问对）：本轮 loader 未接手不代表后续调用
        // 的 loader 不接管——父条目复核按当前 loader 重问同一对。
        depMeta.set(absPath, {
          contentHash: shared.contentHash,
          toolchainFingerprint: shared.toolchainFingerprint,
          depFingerprints: shared.depFingerprints,
          via: { spec, fromFile },
          ...(shared.envKey
            ? { envNames: shared.envNames, envKey: shared.envKey }
            : {}),
        });
        return shared.exports;
      }
      absModuleCache.delete(absPath);
    }

    if (cache.has(absPath)) return cache.get(absPath)!;
    if (depth > maxDepth) {
      const chain = [...loading, absPath];
      pushIssue(
        "depth",
        moduleLabel(absPath),
        `Module load chain too deep (depth ${chain.length} > ${maxDepth} max): ${chain.join(" -> ")} (loading truncated, deeper modules typed as unknown)`,
      );
      const empty: AbsModuleExports = { named: {} };
      cache.set(absPath, empty);
      return empty;
    }
    // 循环占位：后续 cache 重绑不得换对象——环内消费者持有本引用，必须就地回填。
    const placeholder: AbsModuleExports = { named: {} };
    cache.set(absPath, placeholder);
    loading.push(absPath);

    // 装载询问证据（via）：本模块求值装载所用的 spec/fromFile 对——无论内容
    // 出自 loader 还是磁盘都记录：fresh 求值同一口径下 loader（若有）会被问
    // 同一对（含此前未接手的接管方向）；条目不存 loader 引用，当前世界由
    // 当前调用的 loader 定义。customLoad 存在且 load 返回内容 → 内容出自
    // loader（load === customLoad）；返回 undefined → 磁盘 readFileSync 回落。
    let source: string | undefined = preloaded;
    const viaLoadPair: { spec: string; fromFile: string } = { spec, fromFile };
    if (source === undefined) {
      // loader 抛错 = 真实 fs 故障（EACCES/EIO/…）：宿主 loader（service 的
      // defaultLoadModule）按契约抛 ModuleReadError ⇒ 这里接住并报成
      // 「不可读」——**不得**让异常穿透整轮（CLI 会整轮崩、stdout 0 字节），
      // 也不得折叠成「文件不存在」（Bug 499）。
      try {
        const loaded = load(spec, fromFile);
        if (loaded !== undefined) source = loaded;
      } catch (err) {
        // loader 抛错：**只降级 errno 级读故障**（EACCES / EIO / EMFILE /
        // ESTALE…）——那是环境问题（文件在，读不了）⇒ 报成「不可读」，
        // 既不折叠成「文件不存在」，也不让异常穿透整轮（CLI 会整轮崩、
        // stdout 0 字节）。
        // 其它异常（loader 内部错误 / 编程错误 / 宿主异常）**保持 fail-loud**
        // （原样上抛）——吞掉会掩盖真实缺陷（既有 fail-closed 契约：图装载
        // 失败必须以 graphError 可见，而不是静默空 modules）。
        const e = err as { code?: string; message?: string } | undefined;
        const code = e?.code;
        if (typeof code !== "string" || !/^E[A-Z0-9_]+$/.test(code)) throw err;
        pushIssue(
          "unreadable",
          spec,
          // 措辞与 load-module.ts 的 ModuleReadError / core 的 check 面同源：
          // 「cannot read module '<path>' (<errno>): …」——「读不到」≠
          // 「不存在」（说成 not found 与事实相反：用户会去建一个已存在的
          // 依赖文件）。
          `cannot read module '${absPath}' (${code}): ${e?.message ?? String(err)}`,
        );
        loading.pop();
        return placeholder;
      }
    }
    if (source === undefined) {
      // A3：裸包入口用已解析的绝对路径读源（load 只认 import 说明符）；
      // preloaded = 命中校验已取过的 loader 内容，复用不再二次调用
      try {
        source = diskContent(absPath);
      } catch (err) {
        // 「不可读」与「不存在」必须分开（Bug 499）：EACCES 等真实 fs 故障
        // 说明文件在、只是读不了——报成「Module file not found」与事实相反。
        const code = (err as { code?: string } | undefined)?.code;
        if (code !== undefined && code !== "ENOENT") {
          pushIssue(
            "unreadable",
            spec,
            // 措辞与 load-module.ts 的 ModuleReadError / core 的 check 面同源：
            // 「cannot read module '<path>' (<errno>): …」——「读不到」≠
            // 「不存在」（说成 not found 与事实相反：用户会去建一个已存在的
            // 依赖文件）。
            `cannot read module '${absPath}' (${code}): dependency '${spec}' (from ${moduleLabel(fromFile)}) is unreadable`,
          );
          loading.pop();
          return placeholder;
        }
        source = undefined;
      }
    }
    if (source === undefined) {
      pushIssue(
        "missing",
        spec,
        `Module file not found for '${spec}' (from ${moduleLabel(fromFile)}); tried: ${absPath}`,
      );
      loading.pop();
      return placeholder;
    }

    // 本模块的生效 env = 继承上下文 ∪ 本文件 `/// @nudo:env`（相对 path
    // 说明符按本模块目录绝对化）。只沿装载链向下传播，不回漏父/兄弟模块。
    const ownEnvNames = isJsonModulePath(absPath) ? [] : ownEnvNamesOf(source, absPath);
    const moduleEnvNames = effectiveEnvNames(inheritedEnvNames, ownEnvNames);
    const envBundle = envBundleOf(moduleEnvNames, dirname(absPath));

    // 包 JS 图预算：每个顶层裸包依赖图独立的模块数/字符预算；超限或单文件
    // 超体积 ⇒ 本模块（及其包图）按不透明处理——不 parse/不递归/不求值/不
    // harvest 传递依赖，调用方回落该包自己的声明面。仓库源码（pkgJsDepth=0）
    // 与 JSON 源不受此预算影响，不静默丢弃任何运行时源文件。
    const activePackageBudget = pkgJsDepth > 0 ? packageGraphBudget : undefined;
    let packageOpaque = false;
    if (activePackageBudget !== undefined && !isJsonModulePath(absPath)) {
      if (activePackageBudget.exhausted) {
        packageOpaque = true;
      } else {
        activePackageBudget.modules++;
        activePackageBudget.chars += source.length;
        if (
          source.length > packageJsMaxChars() ||
          activePackageBudget.modules > packageGraphMaxModules() ||
          activePackageBudget.chars > packageGraphMaxChars()
        ) {
          activePackageBudget.exhausted = true;
          packageOpaque = true;
        } else if (isNestedNodeModulesPackage(absPath)) {
          // 嵌套版本包入口不透明（见 isNestedNodeModulesPackage）；仍计入父包图预算，
          // 但不因自身耗尽父包剩余预算（父包后续模块可继续）。
          packageOpaque = true;
        }
      }
    }

    // 子树 issue 切片起点：本模块自身（含其依赖）产生的装载问题。
    // 锚定 issueFlow（未去重）——切片必须与兄弟模块是否先报过同一 issue 无关。
    const issueStart = issueFlow.length;
    const localDeps: string[] = [];
    // 有 Babel 配置才 parse raw keepTs AST（登记给外部源编译器并供下面的
    // parse 经 core 缓存 clone+stripTypes 派生分析树）。JSON 不是 JS 源，跳过。
    // 单轮 lookup 已判定无配置时不重复探测配置；有配置时复用 lookup 结果。
    const transformState = packageOpaque
      ? null
      : getTransformToolchainState(absPath, lookupToolchain(absPath).state);
    const sharedRawAst =
      packageOpaque || isJsonModulePath(absPath) || transformState === null
        ? undefined
        : (sharedSourceAstFor(source, absPath) ??
          prepareSharedSourceAst(source, absPath, { configPresent: true }));
    // 依赖扫描前先用项目 Babel 配置转换（转换后的最终依赖表才反映被删除/
    // 改写的 import/require）。包 JS 超体积预算时不执行也不白跑 Babel。
    const skipBabelForBudget =
      packageOpaque || (pkgJsDepth > 0 && source.length > packageJsMaxChars());
    const graphToolchain: GraphToolchainPreparation =
      packageOpaque || isJsonModulePath(absPath)
        ? { toolchainFingerprint: lookupToolchain(absPath).fingerprint }
        : prepareGraphModule(source, absPath, sharedRawAst, lookupToolchain, skipBabelForBudget);
    const preparedTransform = graphToolchain.prepared?.transform;
    // 本模块的 AST 每轮只解析一次，各消费方共用（装载说明符表 / 导出表桥接 /
    // mock 作用域 / 歧义剪枝 / 缺名）。不变量：同一轮内 source 不变。filename
    // 决定解析模式（`.js` 跳过 strip-types），按实参分别记忆（此前 5 个消费方
    // 各自全量 Babel 解析同一份源码）；解析抛错不记忆——各调用方的 try/catch
    // 语义（fail-open / fail-loud）逐处不变。
    const astMemo = new Map<string, File>();
    const originalDepParse = (filename?: string): File => {
      let file = astMemo.get(filename ?? "");
      if (file === undefined) {
        file = parse(source, filename === undefined ? undefined : { filename });
        astMemo.set(filename ?? "", file);
      }
      return file;
    };
    // 图后处理（缺名/歧义 star/mock 导出桥）必须与 Babel 实际执行/依赖表同一
    // AST 口面：Babel 转换成功时一律用转换后 AST；无 Babel 配置或转换失败时
    // 回退原源码 parse（无 Babel 配置路径不受影响）。
    const depParse = (filename?: string): File =>
      preparedTransform !== undefined ? preparedTransform.ast : originalDepParse(filename);
    const rawModules = packageOpaque
      ? {}
      : buildModulesForFile(
          source,
          absPath,
          load,
          evalDep,
          evalPackageJsEntry,
          depth,
          maxDepth,
          (kind, label, reason) => {
            pushIssue(kind, label, reason);
          },
          moduleEnvNames,
          localDeps,
          depParse,
          graphToolchain.prepared?.dependencies,
          () => pkgJsDepth > 0 && packageGraphBudget?.exhausted === true,
        );
    // 依赖求值途中包图预算耗尽 ⇒ 本模块也不求值（整包图不透明，向上回落）。
    if (activePackageBudget?.exhausted) packageOpaque = true;
    // env 模块（node:fs / path …）必须进入依赖模块自己的 modules 表，否则
    // 依赖顶层 `import fs from "node:fs"` 只能看到 unknown。手写 env 优先于
    // harvest（B8）——与 composeEvalModules 根侧同一合并入口。
    const modules = packageOpaque
      ? {}
      : Object.keys(envBundle.modules).length > 0
        ? mergeHarvestUnderEnv(rawModules, envBundle.modules)
        : rawModules;
    let exports: AbsModuleExports;
    if (packageOpaque) {
      exports = { named: {} };
    } else if (isJsonModulePath(absPath)) {
      // JSON 依赖：不是 JS 源——按 JSON 解析成导出表。原生语义（Node）：
      //   - `require("./data.json")` → 整个文档（default 槽 = 文档本身）
      //   - `import d from "./data.json"` → default 槽 = 整个文档
      //   - JSON 模块**没有具名导出**（`import { a } from "./data.json"` 原生报错）
      // 此前一律当 JS 转译：`{"a": 1}` 不是合法 JS 表达式语句（Babel
      // "Missing semicolon"）→ fail-closed 空导出表且**零诊断** ⇒ 值被静默丢弃。
      const jsonExports = jsonModuleExports(source);
      if (jsonExports) {
        exports = jsonExports;
      } else {
        // 「JSON 语法错」是**专用**诊断码（不是 module-missing——文件在、
        // 语法坏了，与「文件不存在」是两种形态）（Bug 457）。
        pushIssue(
          "json-invalid",
          spec,
          `JSON module '${spec}' (from ${moduleLabel(fromFile)}) is not valid JSON: ${jsonParseErrorOf(source)}`,
        );
        exports = { named: {} };
      }
    } else {
      // 依赖模块的行内指令注入（Bug 473）：按**本依赖的源码**取注入表——
      // 此前只有 root source 走 collectEvalReplacements，依赖模块里的
      // @nudo:as / @nudo:replace 被静默忽略 ⇒ 同一文件「作为根」与
      // 「作为依赖」给出不同类型。
      const inj = resolveEvalInjection(source);
      const inPackageJs = pkgJsDepth > 0;
      if (inPackageJs && source.length > packageJsMaxChars()) {
        // 体积预算：发行 chunk 的转译 + 顶层求值代价远超按声明面 harvest ⇒ 不执行
        // （导出表留空，裸包分支回落 harvest）。体积是可查事实，不是失败，不记回落。
        exports = { named: {} };
      } else {
        const evalRun = withPreparedTransform(source, absPath, preparedTransform, () =>
          tryRunTranspiled(source, {
            mode: "analyze",
            filename: absPath,
            modules,
            ...inj,
            ...(Object.keys(envBundle.globals).length > 0
              ? { envGlobals: envBundle.globals }
              : {}),
            ...(sharedRawAst !== undefined ? { rawAst: sharedRawAst } : {}),
            // 包 JS 的装载失败有回落来源（harvest）⇒ 不让整文件失败；根 / 相对依赖
            // 保持缺省（fail-closed）
            loadFailureFatal: !inPackageJs,
          }),
        );
        if (evalRun) {
          // P1：evaluator 优先——转译执行收集导出（specifier/re-export/star/default
          // 全量进 __nudoExport 动态表）；unsupported/internal 回落见
          // tryRunTranspiled（回落事件入收集器）。
          exports = evalExportsToModuleExports(evalRun, depParse(absPath), `eval:${absPath}`);
        } else {
          // fail-closed：B 失败 = 无信息（空导出表）——旧 ast-eval 兜底
          // （evalProgramAbs + collectAbsExports）已删，无第二求值路径。
          exports = { named: {} };
        }
        // BUG-180（二）：依赖模块**自己声明**的 `@nudo:mock` 此前完全不注入
        // （graph 只传根 seeds）⇒ 同一个函数「作为目标」与「作为依赖」给出
        // 互斥结论。按**声明函数作用域**逐份重求值：mock 只覆盖该函数导出，
        // 其它函数保留无 mock 基线（`@nudo:mock` 是函数级指令，不泄漏）。
        applyDependencyScopedMocks(
          source,
          absPath,
          inj,
          modules,
          exports,
          opts.loadModule,
          originalDepParse,
          sharedRawAst,
          depParse,
          preparedTransform,
          envBundle.globals,
        );
        // `export *` 同名冲突 ⇒ 歧义名不导出（Bug 269）：宿主链接期 SyntaxError，
        // 引擎不得给确定值 ⇒ 剔除后导入方走 missing-export。
        // 只在 **JS 模块**分支做（JSON 源不是 JS，`parse` 会抛）。
        try {
          dropAmbiguousStarExports(depParse(absPath), modules, exports);
        } catch {
          /* 解析失败（非常规源）⇒ 不做歧义剪枝（fail-open：保留既有导出表） */
        }
      }
    }
    let depTypeExports: Set<string> | undefined;
    if (
      !packageOpaque &&
      !isJsonModulePath(absPath) &&
      parseModeFor(absPath) !== "js" &&
      source.includes("export")
    ) {
      try {
        const keepTsFile = parse(source, { filename: absPath, keepTs: true });
        pruneTypeOnlyReExports(keepTsFile, modules, exports);
        const collected = collectTypeOnlyExportNames(keepTsFile, modules, exports);
        if (collected.size > 0) depTypeExports = collected;
      } catch {
        /* 非常规源 keepTs 解析失败 ⇒ 不记录纯类型导出（保守，不阻断模块装载） */
      }
    }
    // named import / re-export 缺名（仅 evaluated 表；fail-closed 空表不报）
    if (!packageOpaque) {
      for (const iss of collectMissingExportIssues(source, modules, absPath, depParse)) {
        pushIssue(iss.kind, iss.label, iss.reason);
      }
    }
    loading.pop();
    // 就地回填占位：环内 import 持有的是 placeholder 引用，换新对象会永远空导出。
    // 描述符迁移（Bug ②）：Object.assign 会把 named 表的 live getter 求值成
    // 数据快照——getter 原样搬运，保持导出槽读取时解析模块当前值。
    for (const k of Object.keys(exports.named)) {
      const d = Object.getOwnPropertyDescriptor(exports.named, k);
      if (!d) continue;
      Object.defineProperty(
        placeholder.named,
        k,
        d.get
          ? { enumerable: true, configurable: true, get: d.get }
          : { enumerable: true, configurable: true, writable: true, value: d.value },
      );
    }
    const defDesc = Object.getOwnPropertyDescriptor(exports, "default");
    if (defDesc) {
      Object.defineProperty(
        placeholder,
        "default",
        defDesc.get
          ? { enumerable: true, configurable: true, get: defDesc.get }
          : { enumerable: true, configurable: true, writable: true, value: defDesc.value },
      );
    } else if (exports.default !== undefined) {
      placeholder.default = exports.default;
    }
    if (exports.evaluated) placeholder.evaluated = true;
    // CJS `module.exports = X` 重赋值标记（require 返回 X 本身，Bug 10 回归）
    if (exports.cjsMain) placeholder.cjsMain = true;
    if (depTypeExports) moduleTypeExports.set(placeholder, depTypeExports);
    cache.set(absPath, placeholder);

    // 子树内容指纹组合（DESIGN-002）：直接本地依赖的 contentHash + 各依赖
    // 已记录的传递闭包，全部来自本轮已追踪的元数据——组合零额外 I/O。
    // 任一子依赖元数据缺失（环进行中 / depth 截断 / 缺文件早退）→ 子树不可
    // 追踪：记 null 向上传播，本模块不入会话缓存（fail-closed，宁冷勿陈旧）。
    const depFingerprints: AbsModuleDepFingerprint[] = [];
    const seenDep = new Set<string>();
    let untrackable = false;
    for (const depPath of localDeps) {
      const meta = depMeta.get(depPath);
      if (!meta) {
        untrackable = true;
        break;
      }
      if (!seenDep.has(depPath)) {
        seenDep.add(depPath);
        // 直接依赖的本体条目：带上子依赖本轮的装载询问证据（via）——复核时
        // 按原 spec/fromFile 重问 loader；传递闭包条目（下方 for）原样传播，
        // 其 via 由更深的装载轮次记录。
        const direct: AbsModuleDepFingerprint = {
          path: depPath,
          hash: meta.contentHash,
          toolchainFingerprint: meta.toolchainFingerprint,
          ...(meta.via ? { via: meta.via } : {}),
          ...(meta.envKey ? { envNames: meta.envNames, envKey: meta.envKey } : {}),
        };
        depFingerprints.push(direct);
      }
      for (const e of meta.depFingerprints) {
        if (seenDep.has(e.path)) continue;
        seenDep.add(e.path);
        depFingerprints.push(e);
      }
    }
    const subtree = untrackable
      ? null
      : {
          contentHash: hashSource(source),
          toolchainFingerprint,
          depFingerprints,
          via: viaLoadPair,
          ...(envBundle.key ? { envNames: moduleEnvNames, envKey: envBundle.key } : {}),
        };
    depMeta.set(absPath, subtree);

    let fingerprint: { mtimeMs: number; size: number } | undefined;
    try {
      fingerprint = statFingerprint(absPath);
    } catch {
      /* 无指纹（如自定义 loader 的虚拟文件）→ 不入会话缓存 */
    }
    if (fingerprint && subtree && !packageOpaque) {
      absModuleCache.set(absPath, {
        ...fingerprint,
        ownEnvNames,
        envNames: moduleEnvNames,
        envKey: envBundle.key,
        contentHash: subtree.contentHash,
        toolchainFingerprint: subtree.toolchainFingerprint,
        depFingerprints: subtree.depFingerprints,
        exports: placeholder,
        issues: issueFlow.slice(issueStart),
        touchedGeneration: analysisGeneration(),
      });
    }
    return placeholder;
  }

  // 根模块同样先经 Babel 转换再扫描依赖（根源码里的删除/改写 import 必须
  // 立即反映在图依赖表里）；转换后 AST 登记到当前分析作用域，后续根求值
  // 直接复用不再 Babel transform。
  const rootTransformState = getTransformToolchainState(
    entryFile,
    lookupToolchain(entryFile).state,
  );
  const rootSharedRawAst =
    isJsonModulePath(entryFile) || rootTransformState === null
      ? undefined
      : (sharedSourceAstFor(entrySource, entryFile) ??
        prepareSharedSourceAst(entrySource, entryFile, { configPresent: true }));
  const rootToolchain: GraphToolchainPreparation = isJsonModulePath(entryFile)
    ? { toolchainFingerprint: lookupToolchain(entryFile).fingerprint }
    : prepareGraphModule(entrySource, entryFile, rootSharedRawAst, lookupToolchain, false);
  const rootPreparedTransform = rootToolchain.prepared?.transform;
  if (rootPreparedTransform !== undefined) {
    recordPreparedTransform(entrySource, entryFile, rootPreparedTransform);
  }
  const modules = buildModulesForFile(
    entrySource,
    entryFile,
    load,
    evalDep,
    evalPackageJsEntry,
    0,
    maxDepth,
    (kind, label, reason) => {
      pushIssue(kind, label, reason);
    },
    rootEnvNames,
    undefined,
    undefined,
    rootToolchain.prepared?.dependencies,
  );
  // 入口文件自身的 named import / re-export 缺名（用转换后 AST，避免把
  // Babel 已删除/改写的原 import 当运行时依赖面）
  const rootAst = rootPreparedTransform === undefined ? undefined : () => rootPreparedTransform.ast;
  for (const iss of collectMissingExportIssues(entrySource, modules, entryFile, rootAst)) {
    pushIssue(iss.kind, iss.label, iss.reason);
  }

  return { modules, byPath: cache, issues };
}

/** import 本地名 → 依赖模块导出（与 core host 发射的 __nudoBindImport 同语义） */
function importLocalBindings(
  source: string,
  modules: Record<string, AbsModuleExports>,
  filename?: string,
  fileOverride?: File,
): Map<string, Abs> {
  const out = new Map<string, Abs>();
  let file: Node;
  try {
    file = fileOverride ?? parse(source, filename ? { filename } : undefined);
  } catch {
    return out;
  }
  const isElidedTypeImport = makeElidedTypeImport(source, filename);
  const body = ((file as { program?: { body?: unknown[] } }).program?.body ?? []) as Array<{
    type?: string;
    importKind?: string;
    source?: { value?: unknown };
    specifiers?: Array<{
      type?: string;
      importKind?: string;
      local?: { name?: string } | null;
      imported?: { type?: string; name?: string; value?: string } | null;
    }>;
  }>;
  for (const stmt of body) {
    if (stmt.type !== "ImportDeclaration" || typeof stmt.source?.value !== "string") continue;
    if (isTypeImportKind(stmt.importKind)) continue;
    const mod = modules[stmt.source.value];
    if (!mod) continue;
    for (const sp of stmt.specifiers ?? []) {
      const local = sp.local?.name;
      if (!local) continue;
      if (sp.type === "ImportNamespaceSpecifier") {
        if (isElidedTypeImport(local, undefined, mod)) continue;
        // 命名空间（named + default 槽）→ open obj Abs（与 namespaceAbsOf 同口径）
        out.set(local, namespaceAbsOf(mod));
      } else if (sp.type === "ImportDefaultSpecifier") {
        if (mod.default === undefined && isElidedTypeImport(local, "default", mod)) continue;
        // 缺 default 也留槽（unknown），与「从未 import」可区分
        out.set(local, mod.default ?? unknown);
      } else if (sp.type === "ImportSpecifier") {
        if (isTypeImportKind(sp.importKind)) continue;
        const imported =
          sp.imported?.type === "StringLiteral" ? sp.imported.value : sp.imported?.name;
        if (imported === undefined) continue;
        // 自有属性读：依赖未导出 toString 等名时裸读会把 Object.prototype 方法漏进 Abs 域
        const absVal =
          imported === "default"
            ? mod.default
            : Object.hasOwn(mod.named, imported)
              ? mod.named[imported]
              : undefined;
        if (absVal === undefined && isElidedTypeImport(local, imported, mod)) continue;
        out.set(local, absVal ?? unknown);
      }
    }
  }
  return out;
}

/**
 * 把一次已完成的根 `run` 结果投影为顶层绑定表。
 *
 * 抽取自 {@link collectAbsBindingsFromGraph} 的后半段：`run` 是
 * `tryRunEval` / `tryRunTranspiled` 返回的原始导出表（带 bindingsOf 分析槽），
 * 允许分析编排复用 `assembleModuleGraph` 已经完成的根求值，避免同一次分析内
 * 对根模块重复编译/求值。失败按 fail-closed 返回已收集部分（与旧实现同口径）。
 *
 * 仅供 service 内部复用，不在 `@nudojs/service` 公共面转出。
 */
export function collectAbsBindingsFromEvalRun(
  source: string,
  filePath: string,
  run: Record<string, unknown>,
  modules: Record<string, AbsModuleExports>,
): Map<string, Abs> {
  const out = new Map<string, Abs>();
  try {
    fillAbsBindingsFromRun(out, source, filePath, run, modules);
  } catch {
    /* fail-closed：保留已投影的部分（与 collectAbsBindingsFromGraph 同口径） */
  }
  return out;
}

/**
 * 收集顶层绑定名 → Abs（含相对 import / 裸包 harvest 注入）。
 * 供 bindings / hover 从 Abs 投影（求值引擎绑定表是唯一来源）。
 *
 * evaluator fail-closed：绑定 = B run 绑定表（$recordBinding：顶层 const/let，
 * arrow/function 表达式经 $fnVal 已是 Abs fn）+ 导出表桥接（export
 * function/const）+ import 本地名（模块图解析）；B 失败 → 空 Map
 * （显式无信息，不回落解释求值）。
 */
export function collectAbsBindingsFromGraph(
  source: string,
  filePath: string,
  opts: AbsGraphOptions = {},
): Map<string, Abs> {
  return runWithSharedSourceAstScope(() => {
    const out = new Map<string, Abs>();
    try {
      const { modules: graphModules } = evalAbsModuleGraph(source, filePath, opts);
      const envNames = opts.envNames ?? [];
      const envGlobals = envNames.length > 0 ? collectEnvGlobals(envNames) : {};
      const envModules = envNames.length > 0 ? collectEnvModules(envNames) : {};
      const modules =
        Object.keys(envModules).length > 0
          ? mergeHarvestUnderEnv(graphModules, envModules)
          : graphModules;
      const mocks = seedFnsToMocks(opts.seedVars ?? {}, opts.seedFns ?? {});
      // 根侧同样按源码取注入表（Bug 473）：与依赖侧同源 ⇒ 同一文件作为根 /
      // 作为依赖得到同一类型。
      const inj = resolveEvalInjection(source);
      const sharedRawAst = prepareSharedSourceAst(source, filePath);
      const run = tryRunTranspiled(source, {
        mode: "analyze",
        modules,
        filename: filePath,
        ...(sharedRawAst !== undefined ? { rawAst: sharedRawAst } : {}),
        ...(Object.keys(envGlobals).length > 0 ? { envGlobals } : {}),
        // Bug 274（service 侧剩余半边）：seed 造的 mock 走 `mocks` 形参，
        // **不再**混进 `envGlobals`——core 的注入面按两张表分别过滤，
        // 「不遮蔽宿主内建」跳过表只作用于 env 全局 ⇒ 宿主内建名的 mock
        // 不再被静默丢弃（env 全局里若也有同名，mock 仍然赢：core 的
        // `__nudoEnv` 读面 = { ...envGlobals, ...mocks }）。
        mocks: Object.keys(mocks).length ? mocks : undefined,
        ...inj,
      });
      if (!run) return out;
      fillAbsBindingsFromRun(out, source, filePath, run, modules);
    } catch {
      /* ignore */
    }
    return out;
  });
}

function activePreparedTransform(
  source: string,
  filePath: string,
): PreparedSourceTransform | undefined {
  if (!isToolchainTransformActive()) return undefined;
  try {
    const state = getTransformToolchainState(filePath);
    return state === null ? undefined : preparedTransformFor(source, filePath, state.fingerprint);
  } catch {
    return undefined;
  }
}

function fillAbsBindingsFromRun(
  out: Map<string, Abs>,
  source: string,
  filePath: string,
  run: Record<string, unknown>,
  modules: Record<string, AbsModuleExports>,
): void {
  const prepared = activePreparedTransform(source, filePath);
  const file = prepared?.ast ?? parse(source, { filename: filePath });
  // 顶层 const/let（$recordBinding 通道，Abs 值）+ 私有顶层函数声明
  // （宿主 JS 函数，见 core bindingsOf）
  const binds = bindingsOf(run);
  const hostFns: Record<string, unknown> = {};
  if (binds) {
    for (const [name, v] of binds) {
      if (isAbsVal(v)) out.set(name, v);
      else if (typeof v === "function") hostFns[name] = v;
    }
  }
  // 私有顶层函数：复用**导出面**的宿主 fn → Abs 转换（同一 source
  // paramTable / ctor facet / apply 桥口径），不另立 second convention。
  // 合成表是普通对象（无 ANALYSIS_SLOTS）⇒ apply 桥回落自身属性（直接调
  // 宿主函数）；独立指纹前缀避免与真实导出桥的预算键撞车。
  if (Object.keys(hostFns).length > 0) {
    const fnExports = evalExportsToModuleExports(
      hostFns,
      file,
      `eval:bindings-fn:${filePath}`,
    );
    for (const [name, v] of Object.entries(fnExports.named)) {
      if (!out.has(name)) out.set(name, v);
    }
  }
  // 导出名（export function/const + specifier/star/default）→ fn Abs 桥接。
  // 与依赖装载同口径：转出被擦除的纯类型导入的本地再导出
  // （`import { T } from "./dep.ts"; export { T };`）不进运行时导出表，
  // 否则它会以伪绑定出现在 bindings / hover 面。
  const exports = evalExportsToModuleExports(run, file, `eval:bindings:${filePath}`);
  if (parseModeFor(filePath) !== "js") {
    try {
      pruneTypeOnlyReExports(
        parse(source, { filename: filePath, keepTs: true }),
        modules,
        exports,
      );
    } catch {
      /* 非常规源 keepTs 解析失败 ⇒ 不剪枝（保守，保留既有导出表） */
    }
  }
  for (const [name, v] of Object.entries(exports.named)) {
    if (!out.has(name)) out.set(name, v);
  }
  // import 本地名 → 依赖模块导出（转换后 AST 优先：Babel 改写的导入面
  // 才能与依赖表键对齐）
  for (const [local, absVal] of importLocalBindings(source, modules, filePath, file)) {
    if (!out.has(local)) out.set(local, absVal);
  }
}

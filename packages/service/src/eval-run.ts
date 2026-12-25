/**
 * 求值引擎能力判定 + 进程内 transpile 执行（service 入口）。
 *
 * 分析默认 mode="analyze"：不执行顶层副作用，只保留函数定义。
 * throws 经 callTranspiledExportFull 捕获 $throw。
 *
 * 拆叶（ServiceReviewer S2）：env 全局/模块表与 harvest 合并在 `env-modules.ts`，
 * evaluator run 缓存与缓存键指纹在 `eval-cache.ts`——两叶均不环入本模块；
 * 符号在此转出以保持既有导入面（`eval-run.ts` 是公开入口）。
 */
import "./babel/register.ts";

import { $invoke, runTranspiled, callTranspiledExport, callTranspiledExportFull, setEvalCallCollector, noteEvalFallback, isAbsVal, isNudoThrow, isEvalRuntimeAbort, never, withExecPhi, type EvalCallRecord, type TranspiledCallResult, type EvalRuntimeBudget, type EvalCancelSignalLike, type EvalRuntimeAbortKind, type Abs, type AbsModuleExports, type Phi } from "@nudojs/core";
import { entryIsolationOf } from "@nudojs/core/internal";
import { unsupportedRecordsOf, type UnsupportedSyntaxRecord } from "@nudojs/core/internal";
import { setMemberDiagCollector, setAbsTruncationCollector, runWithCollectorScope, formatThrowsAbs, type EvalMemberDiag, stableAnalyzeKeySource, installEvalRuntimeBudget, latchEvalRuntimeAbort, runWithEvalRuntimeEvaluation } from "@nudojs/core/internal";
import { parse, type FileDirective } from "@nudojs/parser";
import { dirname } from "node:path";
import { pathEnvPreloadFingerprint } from "./evaluator/env-loader.ts";
import { evalAbsModuleGraph, type AbsGraphOptions, type AbsModuleLoadIssue } from "./abs-modules-graph.ts";
import { applyMockModuleDirectives, applyMockModuleDirectivesFromSource } from "./mock-module.ts";
import { mockScopeSelected, type FromMockError } from "./mock-abs.ts";
import { defaultLoadModule, type LoadModule } from "./load-module.ts";
import { runWithSharedSourceAstScope, sharedSourceAstFor } from "./analysis-source-ast.ts";
import { collectEvalReplacementsFromProgram } from "./eval-injection.ts";
import { cjsObjectExportMemberNames } from "./analyzer-ast.ts";
import { applyPureMarkers, pureFnNamesOfAst } from "./eval-pure.ts";
import { collectEnvGlobals, collectEnvModules, mergeHarvestUnderEnv } from "./env-modules.ts";
import { withBundlerConfigEnv } from "./bundler-config-context.ts";
import {
  evalCacheGet,
  evalCachePeek,
  evalCacheSet,
  evalCacheEntryMatches,
  evalDepKey,
  mockSeedFingerprint,
  pathEnvContentFingerprint,
  skipSeedFingerprint,
} from "./eval-cache.ts";

/**
 * 行内指令注入表（@nudo:replace / @nudo:as）——收集器在叶子模块
 * `eval-injection.ts`（根侧与依赖侧共用，避免 eval-run ↔ abs-modules-graph 成环）。
 * 这里转出以保持既有导入面（`eval-run.ts` 是公开入口）。
 */
export { collectEvalReplacements, resolveEvalInjection, type EvalInjection } from "./eval-injection.ts";

/** env 全局/模块表 + harvest 合并（拆叶转出，见文件头） */
export {
  collectEnvGlobals,
  collectEnvModules,
  mergeHarvestUnderEnv,
  setEnvHarvestConflictCollector,
  getEnvHarvestConflictCollector,
  type EnvHarvestConflict,
  type MergeHarvestOptions,
} from "./env-modules.ts";

/** evaluator run 缓存 + 缓存键指纹（拆叶转出，见文件头） */
export {
  pathEnvContentFingerprint,
  mockSeedFingerprint,
  clearEvalCache,
  evictEvalCacheForFiles,
  trimEvalCache,
  getEvalCacheSize,
} from "./eval-cache.ts";

export type EvalRunResult = {
  exports: Record<string, unknown>;
  modules: Record<string, AbsModuleExports>;
  /** 顶层执行期 method-missing */
  memberDiags?: EvalMemberDiag[];
  /** 模块图 cycle/depth/missing（eval 权威） */
  moduleIssues?: import("./abs-modules-graph.ts").AbsModuleLoadIssue[];
  /** Abs 求值递归截断的函数标签 */
  truncatedFns?: string[];
  /** 顶层 $callNamed 调用点（call@ 合成；setEvalCallCollector 采集面） */
  calls?: EvalCallRecord[];
  /** 局部降级记录（unsupported syntax → 所在声明退化为 unknown） */
  unsupported?: UnsupportedSyntaxRecord[];
};

/**
 * 模块图组装的共享产物：analyzer 与 tryRunEval 走同一序列
 * （evalAbsModuleGraph → collectEnvModules → mergeHarvestUnderEnv →
 * applyMockModule*），单一事实源，不再各自漂移。
 */
export type ComposedEvalModules = {
  modules: Record<string, AbsModuleExports>;
  /** Module graph cycle/depth/missing/missing-export (eval authority) */
  issues: AbsModuleLoadIssue[];
  /** @nudo:mock-module application failures (analyzer maps nudo:module-missing) */
  mockErrors: string[];
  /**
   * Same as above in structured form (name/fromPath/message/code) — consumed
   * by injection assembly; analyzer reads mockErrors (message mapping).
   */
  mockModuleErrors: FromMockError[];
  /** Env name list used to assemble this graph (for safe caller reuse). */
  envNames: string[];
};

/**
 * 模块图组装单一入口：相对/harvest 模块图 → @nudo:env modules 并入
 * （手写 env wins，B8）→ @nudo:mock-module 覆盖。
 * `fileDirectives`：调用方已抽取的文件指令（省一次 parse）；缺省从 source 解析。
 *
 * 消费方差异全部显式参数化（ServiceReviewer S1，装配序列归一）：
 * - `seedVars` / `seedFns`：analyzer 面把 @nudo:mock 种子注入**模块图**（B 路径
 *   成员求值用）；inject 装配面不传——其 mock 走 runTranspiled 的
 *   `inject.mocks`（运行时注入，不入图），两口径不得混。
 * - `loadModule`：宿主加载器（虚拟 FS / 侧车），透传图组装与 mock-module。
 * - `fileDirectives`：预抽取 vs 从 source 解析（省一次 parse）。
 */
export function composeEvalModules(
  source: string,
  filePath: string,
  opts: {
    envNames?: string[];
    seedVars?: Record<string, Abs>;
    seedFns?: AbsGraphOptions["seedFns"];
    /** 宿主模块加载器（虚拟 FS / 侧车）；缺省 defaultAbsLoadModule */
    loadModule?: LoadModule;
    fileDirectives?: FileDirective[];
  } = {},
): ComposedEvalModules {
  const envNames = withBundlerConfigEnv(filePath, opts.envNames ?? []);
  const g = evalAbsModuleGraph(source, filePath, {
    ...(envNames.length > 0 ? { envNames } : {}),
    ...(opts.seedVars ? { seedVars: opts.seedVars } : {}),
    ...(opts.seedFns ? { seedFns: opts.seedFns } : {}),
    ...(opts.loadModule ? { loadModule: opts.loadModule } : {}),
  });
  // env modules 必须并入图：@nudo:env 的 node:* / 裸包由 loadEnvs 提供，
  // 模块图只处理相对 import 与 harvest 裸包（跳过 node: 前缀）。
  let modules = mergeHarvestUnderEnv(g.modules, collectEnvModules(envNames));
  const mockOpts = {
    fromFile: filePath,
    ...(opts.loadModule ? { loadModule: opts.loadModule } : {}),
  };
  const mm = opts.fileDirectives
    ? applyMockModuleDirectives(modules, opts.fileDirectives, mockOpts)
    : applyMockModuleDirectivesFromSource(source, modules, mockOpts);
  modules = mm.modules;
  return {
    modules,
    issues: g.issues,
    mockErrors: mm.errors.map((e) => e.message),
    mockModuleErrors: mm.errors,
    envNames: [...envNames],
  };
}

/**
 * 一次分析内的模块图作用域（per-analysis graph scope）。
 *
 * 不变量：`analyzeFileUncached` 的一次**同步**执行内，组图输入相同的
 * tryRunEval 调用必然得到同一张依赖图。组图输入只有四项——入口路径（相对
 * 说明符的解析基）、稳定源码（import 说明符 + @nudo:mock-module 指令）、
 * envKey（env 名 + path env 内容 + 预载状态；collectEnvModules 的全部输入）、
 * loader 身份（装载世界）；evalAbsModuleGraph 不读 seedVars/seedFns，mock 只
 * 在**根 run** 期注入，故逐入口 / 逐 mockKey 的 fresh 调用之间这四项恒同。
 * 同一次分析内 recompose 出的图与第一张逐项同构，只是把整个依赖闭包重读
 * 重解析重转译重求值一遍（dogfood：descriptor.ts 25 个导出 ⇒ 23 次全图重走）。
 *
 * 与跨分析 memo（evalCache）正交：memo 在 depKey=null（依赖指纹截断，
 * fail-closed）时整体禁用，逐函数 mockKey 不同时也逐槽重组——作用域 memo
 * 不依赖 depKey。生命周期严格等于一次分析的同步执行（不跨 await、不跨
 * 文件），期间磁盘世界不变，故不引入任何陈旧窗口；分析结束作用域即弃，
 * 跨分析复用仍只走 evalCache / absModuleCache 的各自指纹契约。
 *
 * 幂等：已在作用域内（同步嵌套）直接执行 body——键含入口路径，不同文件
 * 的图并存互不干扰，同一文件的嵌套分析复用外层已组的图。
 */
type EvalGraphScope = {
  graphs: Array<{
    filePath: string;
    envKey: string;
    loader: LoadModule | undefined;
    stable: string;
    composed: ComposedEvalModules;
  }>;
};
let activeEvalGraphScope: EvalGraphScope | undefined;

/** 进入一次分析的模块图作用域（analyzeFileUncached 包裹 UncachedInner；同步幂等）。 */
export function runWithEvalGraphScope<R>(body: () => R): R {
  if (activeEvalGraphScope !== undefined) return body();
  activeEvalGraphScope = { graphs: [] };
  try {
    return body();
  } finally {
    activeEvalGraphScope = undefined;
  }
}

/**
 * 根模块**顶层求值中止**的观察面（装载失败的可见性）。
 *
 * 回落记录（noteEvalFallback）不带文件、也不区分「建模内抛」——分析器要发
 * `nudo:module-eval-aborted` 就得在调用点拿到成因。tryRunEval 的公开签名不动
 * （内联 opts 类型是 API 面），改用作用域化 sink：调用方在**同步**调用前后
 * 安装 / 还原（tryRunEval 全同步 ⇒ 无并发窗口；嵌套安装还原为外层 sink）。
 */
export type RootEvalFailure = {
  /** 成因展示：`throws TypeError` / `native ReferenceError: x is not defined` */
  message: string;
  /**
   * 建模内抛（NudoThrow）：引擎**知道**程序在这条路径上抛——但分不清「程序
   * 真的在加载期抛」与「宿主近似造成的抛」（宿主 API / 运行时生命周期没建模）。
   * 原生异常（modeled=false）走装载期 fail-closed 通道（gateFatal），另有诊断。
   */
  modeled: boolean;
  /** 中止的模块（调用 tryRunEval 时传入的 filePath） */
  filePath: string;
  /** Runtime budget / cooperative cancellation abort details (not a user throw). */
  abort?: {
    kind: EvalRuntimeAbortKind;
    limit?: number;
    observed?: number;
    reason?: string;
  };
};

let rootLoadFailureSink: ((f: RootEvalFailure) => void) | undefined;

/** 在根模块装载中止 sink 的作用域内运行 body（同步；嵌套还原外层 sink）。 */
export function runWithRootLoadFailureSink<R>(sink: (f: RootEvalFailure) => void, body: () => R): R {
  const prev = rootLoadFailureSink;
  rootLoadFailureSink = sink;
  try {
    return body();
  } finally {
    rootLoadFailureSink = prev;
  }
}

/**
 * 装载期逃逸的异常 → 顶层求值中止的成因面。NudoThrow 的 message 是控制流
 * 标记（`nudo:throw`），对读者零信息 ⇒ 展示抛出载荷的类型；原生异常带名字。
 */
function noteRootLoadFailure(e: unknown, filePath: string): void {
  if (isEvalRuntimeAbort(e)) {
    rootLoadFailureSink?.({
      message: e.message,
      modeled: true,
      filePath,
      abort: {
        kind: e.kind,
        ...(e.limit !== undefined ? { limit: e.limit } : {}),
        ...(e.observed !== undefined ? { observed: e.observed } : {}),
        ...(e.reason !== undefined ? { reason: e.reason } : {}),
      },
    });
    return;
  }
  const modeled = isNudoThrow(e);
  rootLoadFailureSink?.({
    message: modeled
      ? `throws ${formatThrowsAbs(e.absValue) ?? "Error"}`
      : `native ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`,
    modeled,
    filePath,
  });
}

/** 模块图 + runTranspiled（默认 analyze 模式） */
export function tryRunEval(
  source: string,
  filePath: string,
  opts: {
    maxLoopIters?: number;
    mode?: "exec" | "analyze";
    envNames?: string[];
    /** @nudo:mock → Abs，注入为全局绑定（防止顶层调用真 fetch 等） */
    mocks?: Record<string, Abs>;
    /** 宽松全局（调用点发现 exec 采集） */
    lenientGlobals?: boolean;
    /** @nudo:skip 函数名表（选择性地跳过转译期函数体） */
    skips?: ReadonlyMap<string, Abs | null>;
    /** 宿主模块加载器（虚拟 FS / 侧车）；透传图组装与 depKey，缺省 defaultLoadModule */
    loadModule?: LoadModule;
    /**
     * 宿主已计算的依赖指纹（hashSource(loadModuleDepsFingerprint(src, loader, path).fp)）。
     * 提供时跳过重算（per-fn 循环复用宿主一次 BFS，R2-5）；null = fail-closed 禁缓存。
     */
    depKey?: string | null;
    /** 宿主已组装的模块图（analyzer 一次分析内复用，消除重复 parse/eval） */
    composed?: ComposedEvalModules;
    /**
     * 新建独立模块实例（不复用 memo 里的活实例）——调用面专用。
     * memo 里的实例捕获着模块级 `let` 绑定：一次调用改写它，后续用例
     * 就会看到被污染的状态（合成 entry@ 用例之间「串味」，Bug 472）。
     * fresh 实例重建**根模块**；依赖图共享，其中**可变的自包含依赖**
     * （模块级可写状态、无 import、无 `@nudo:` 指令）按本次调用重建
     * （与 check 面的入口隔离同口径）；fresh 结果不入 memo 的 value
     * （实例会被调用污染）。
     */
    fresh?: boolean;
    /** Per-scope runtime budget (steps/writes/allocations/wall). */
    runtimeBudget?: EvalRuntimeBudget;
    /** Cooperative cancellation token (AbortSignal-like). */
    cancelSignal?: EvalCancelSignalLike;
  } = {},
): EvalRunResult | undefined {
  // collector 作用域（幂等）：本入口安装 collector，先开作用域再装才能隔离；
  // 嵌套（checkSource / 宿主外层已开）零开销复用外层 store。
  // 同一同步执行内共享 raw/prepared AST 作用域：模块图预转换的根 AST 与
  // Babel 共享 raw AST 可被后续根 runTranspiled 直接复用（不二次 parse/transform）。
  return runWithSharedSourceAstScope(() => {
    const restoreBudget = installEvalRuntimeBudget(opts.runtimeBudget, opts.cancelSignal);
    try {
      return runWithCollectorScope(() => {
    const mode = opts.mode ?? "analyze";
    const envNames = withBundlerConfigEnv(filePath, opts.envNames ?? []);
    // env 维度 = 名字 + 项目级 path env 的**内容**（Bug 501：env 文件改了
    // 类型必须跟着变——只编码名字会让 memo 命中陈旧导出表）
    // + **预载状态**（Bug 993：path 型 env 只能异步装载，同一份源码在
    // 「预载前 / 预载后」得到两份不同结果——env 全局可见性不同。内容指纹
    // 两边相同 ⇒ 不加这一段时「先同步（未预载）、后异步（已预载）」会命中
    // 前者那份「无 env」的陈旧 memo）。
    const envKey = `${envNames.join(",")}#${pathEnvContentFingerprint(
      envNames,
      dirname(filePath),
    )}#${pathEnvPreloadFingerprint() || "-"}`;
    const mockKey = mockSeedFingerprint(opts.mocks);
    const lenientKey = opts.lenientGlobals === true ? "1" : "0";
    const itersKey = opts.maxLoopIters === undefined ? "" : String(opts.maxLoopIters);
    const skipKey = skipSeedFingerprint(opts.skips);
    // fresh：新建独立模块实例（不复用 memo 里的活实例）——调用面专用。
    const fresh = opts.fresh === true;
    // 尾部无 @nudo 注释不参与：comment-only 编辑命中 evaluator。
    // 同 source 引用时 stable 快路径返回原串 → 下方 === 为 O(1)。
    const stable = stableAnalyzeKeySource(source);
    // 指纹截断/异常 → 禁止读写 memo（fail-closed）；0 = 关闭：读路径也
    // miss（evalCacheGet 内判）
    const depKey = opts.depKey !== undefined ? opts.depKey : evalDepKey(source, filePath, opts.loadModule);
    const canCache = depKey !== null;
    // 六维键打包：读命中与写回 sameSlot 共用 evalCacheEntryMatches（单一
    // 谓词，eval-cache）——两处各留 === 链会漂移（新增维度只改一边）。
    // canCache=false（depKey=null）时读/写均不发生，此处打包无害。
    const dims = { stableSource: stable, envKey, mockKey, depKey: depKey!, lenientKey, itersKey, skipKey };
    /** fresh 路径复用 memo 里的组图（依赖状态共享，根模块状态独立） */
    let cachedComposed: ComposedEvalModules | undefined;
    // evalCacheGet：命中刷新 MRU（BoundedLruMap.get）
    const cached = canCache ? evalCacheGet(filePath, mode) : undefined;
    if (cached && evalCacheEntryMatches(cached, dims)) {
      if (!fresh) {
        // memo 里的实例可能被调用污染过（模块级状态）→ 调用面不得复用
        if (cached.value) return cached.value;
      } else {
        cachedComposed = cached.composed;
      }
    }
    let out: EvalRunResult | null = null;
    /** 本轮实际使用的组图（写 memo 时带上——fresh 路径据此复用） */
    let usedComposed: ComposedEvalModules | undefined;
    try {
      const memberDiags: EvalMemberDiag[] = [];
      const truncated = new Set<string>();
      const topCalls: EvalCallRecord[] = [];
      // collector 先于模块图：import 函数体在 evalAbsModuleGraph 内的 method-missing 也要收
      const prevMember = setMemberDiagCollector((d) => memberDiags.push(d));
      const prevTrunc = setAbsTruncationCollector((label, reason) => {
        truncated.add(label);
        // BUG-099：**链式**转发。collector 是单槽，装自己的就把外层的截断观察
        // 面（analyzer 的诊断映射、宿主回调）静默掐断——`nudo test` / `--json`
        // 面因此看不到任何递归/预算截断。setter 只存槽不回调，故闭包内引用
        // `prevTrunc` 时它已初始化。
        prevTrunc?.(label, reason);
      });
      const prevCall = setEvalCallCollector((r) => topCalls.push(r));
      try {
        // 单一组装入口（与 analyzer 共用）；宿主已组装时直接复用；
        // fresh 路径复用 memo 里的组图（依赖状态共享、根模块状态独立）。
        // 解析序：显式 composed → 本次分析作用域内的同输入图 → 跨分析 memo
        // → 现组；本次分析内首次解析到的图登记进作用域（同输入的后继调用
        // 复用，不再逐入口 recompose——见 EvalGraphScope 不变量）。
        const scope = activeEvalGraphScope;
        const scoped =
          scope === undefined
            ? undefined
            : scope.graphs.find(
                (g) =>
                  g.filePath === filePath &&
                  g.envKey === envKey &&
                  g.loader === opts.loadModule &&
                  g.stable === stable,
              )?.composed;
        // 模块世界的求值（依赖图 + 根模块体）由 `runTranspiled` 统一开独立
        // may-throw 会话（见 run.ts）——顶层 soft 效果属于模块，不属于触发
        // 装载的那次函数求值。
        const composed =
          opts.composed ??
          scoped ??
          cachedComposed ??
          composeEvalModules(source, filePath, {
            envNames,
            loadModule: opts.loadModule,
          });
        if (scope !== undefined && scoped === undefined) {
          scope.graphs.push({
            filePath,
            envKey,
            loader: opts.loadModule,
            stable,
            composed,
          });
        }
        usedComposed = composed;
        // fresh（调用面）：可变的**自包含**依赖也按本次调用重建。只重建根模块时
        // 依赖实例在入口之间共享 ⇒ 前一个入口改写的模块级状态留给后一个入口
        // （`nudo test` 的 entry@ 见证随导出顺序漂移，与 check 面的入口隔离
        // 分叉）。只读依赖照常共享（一轮一份，编译成本不按入口数放大）。
        // 组图没有显式 loader 时按磁盘读（与 evalAbsModuleGraph 的缺省装载面一致）。
        const modules =
          fresh
            ? ((entryIsolationOf(source, undefined, composed.modules as never, {
                  loadModule: (opts.loadModule ?? defaultLoadModule) as never,
                  fromFile: filePath,
                }, "tryRunEval:fresh")?.freshModules?.() as never | undefined) ??
              composed.modules)
            : composed.modules;
        // 一次 parse 两用：行内指令注入表（@nudo:as / @nudo:replace）
        // + 纯函数名（@nudo:pure）——同源同次，避免重复 parse。
        const ast = parse(source, { filename: filePath });
        const { targets, values, asTargets, asValues, opaques } = collectEvalReplacementsFromProgram(
          ast.program,
          source,
        );
        const pureFns = source.includes("@nudo:pure") ? pureFnNamesOfAst(ast) : [];
        // Bug 274（service 侧剩余半边）：mock 与 env **分表传**。
        //
        // 此前 mock 被并进 `envGlobals` 一张表 ⇒ core 收到时**分不清哪些是
        // mock** ⇒ core 注入面的「不遮蔽宿主内建」跳过表（ENV_SHADOW_SKIP，
        // 只该作用于 env 全局）把名单内的 mock 一并吞掉 ⇒
        // `@nudo:mock Math` / `JSON` / `Date` 静默 no-op（跑的是宿主内建）。
        //
        // 口径：env 全局只装 env；mock 走 `mocks` 形参（core 按两张表分别
        // 过滤）。**优先级不变**——core 的 `__nudoEnv` 读面是
        // `{ ...(opts.envGlobals ?? {}), ...(opts.mocks ?? {}) }` ⇒ 同名时
        // mock 覆盖 env（与此前「合并表里 mock 在后」逐字等价）。
        const envGlobals = collectEnvGlobals(envNames);
        const mocks = opts.mocks ?? {};
        // 模块装载期的 soft may-throw 由 `runTranspiled` 统一隔离（run.ts）。
        const sharedRawAst = sharedSourceAstFor(source, filePath);
        const exports = runTranspiled(source, {
          modules: modules as never,
          maxLoopIters: opts.maxLoopIters,
          mode,
          replacementTargets: targets.length ? targets : undefined,
          replacements: targets.length ? values : undefined,
          asOverrideTargets: asTargets.length ? asTargets : undefined,
          asOverrides: asTargets.length ? asValues : undefined,
          opaqueOverrides: opaques.length ? opaques : undefined,
          skips: opts.skips,
          envGlobals: Object.keys(envGlobals).length ? envGlobals : undefined,
          mocks: Object.keys(mocks).length ? mocks : undefined,
          lenientGlobals: opts.lenientGlobals,
          filename: filePath,
          ...(sharedRawAst !== undefined ? { rawAst: sharedRawAst } : {}),
        });
        // 纯度标记落在**刚诞生的这个实例**上（Bug 462 + 分片 J 的 fresh
        // 语义）：memo 实例与 fresh 实例都带标记 ⇒ 标记与调用点解析到
        // 同一对象身份（memo 以对象身份为键）。
        applyPureMarkers(exports, pureFns);
        const unsupported = unsupportedRecordsOf(exports);
        out = {
          exports,
          modules,
          memberDiags: memberDiags.length ? memberDiags : undefined,
          moduleIssues: composed.issues.length ? composed.issues : undefined,
          truncatedFns: truncated.size ? [...truncated] : undefined,
          calls: topCalls.length ? topCalls : undefined,
          unsupported: unsupported.length ? [...unsupported] : undefined,
        };
      } finally {
        setMemberDiagCollector(prevMember);
        setAbsTruncationCollector(prevTrunc);
        setEvalCallCollector(prevCall);
      }
    } catch (e) {
      // 与 tryRunTranspiled 同口径：失败可观测，且不得写入 memo
      // （瞬时失败入缓存会把该 source 固化成永久空导出）
      //
      // **装载期**失败 ⇒ 该文件的模块装载失败（导出全丢）⇒ 闸门看不到任何
      // 入口 ⇒ 假绿（BUG-072）⇒ 标 loadFailure：可见性（fail-closed）与
      // 标签（BUG-073：用户代码的原生异常 ⇒ module-throw）**分列两维**。
      noteEvalFallback(e, "module", { loadFailure: true });
      noteRootLoadFailure(e, filePath);
      if (isEvalRuntimeAbort(e)) latchEvalRuntimeAbort();
      out = null;
    }
    if (out !== null && canCache) {
      // 纯读探测（不刷新 MRU）：写回 evalCacheSet 自会刷新
      const prev = evalCachePeek(filePath, mode);
      // 同槽判定与读命中共用同一谓词（任一维不同 ⇒ 旧 value 不续期）
      const sameSlot = prev !== undefined && evalCacheEntryMatches(prev, dims);
      if (fresh) {
        // fresh 实例会被调用污染 → **不入 memo 的 value**；只补齐组图
        // （memo 里的干净实例保持不变，供分析面复用）
        evalCacheSet(filePath, mode, {
          ...dims,
          composed: usedComposed,
          value: sameSlot ? prev?.value : undefined,
        });
      } else {
        evalCacheSet(filePath, mode, {
          ...dims,
          composed: usedComposed,
          value: out,
        });
      }
    }
    return out ?? undefined;
      });
    } finally {
      restoreBudget();
    }
  });
}

/**
 * CJS 对象字面量导出（`module.exports = { h(){} }`）的成员派发接收者（BUG-045）。
 *
 * 只在**导出表里没有同名槽**时调用（具名槽优先，既有解析口径不变）。AST 判据
 * 与普查同源（{@link cjsObjectExportMemberNames}）：只有普查登记过的成员键才允许
 * 从 `default` 槽派发——`export default { … }` 的成员不在此列（它没有 CJS 导出槽
 * 语义，按名求值不该命中）。接收者必须是 `obj` Abs（`$invoke` 的通用槽位面）。
 */
function cjsMemberReceiverOf(
  source: string,
  exports: Record<string, unknown>,
  fnName: string,
): Abs | undefined {
  const recv = exports["default"];
  if (!isAbsVal(recv) || recv.shape.k !== "obj") return undefined;
  try {
    return cjsObjectExportMemberNames(parse(source)).has(fnName) ? recv : undefined;
  } catch {
    /* 解析失败 ⇒ 不猜（与普查同源的前提不成立） */
    return undefined;
  }
}

/**
 * CJS 成员调用：接收者 = `module.exports` 对象 ⇒ 方法体内的 `this` 绑定正确
 * （对象字面量方法可能读写 `this`，按裸值 apply 会丢绑定）。
 *
 * 选型（不做骨架统一）：core 的 `callTranspiledExportApply` /
 * `callTranspiledExportFull` 是**导出槽**骨架（按 `exports[name]` 取函数后
 * 裸调用，runExportCallGuarded 框住）——无接收者 `this` 注入、无入口 Φ
 * 种子；本派发的目标是 `default` 槽对象上的**成员**（不在导出表里）⇒ 无法
 * 复用，保留独立实现。
 *
 * 异常分类口径与 core 骨架钉同（漂移门：service-bug-045 测试文件
 * 「invokeCjsMember 异常分类」）：`NudoThrow` ⇒ `result = never` +
 * `throws = 载荷`（用户 throw，**不进** noteEvalFallback 计数）；其它原生
 * 异常 ⇒ `noteEvalFallback`（不静默吞）+ fail-closed（`undefined`）。
 */
function invokeCjsMember(
  recv: Abs,
  member: string,
  args: Abs[],
  phi: Phi | undefined,
): TranspiledCallResult | undefined {
  try {
    const call = () => $invoke(recv, member, args);
    const result = phi ? withExecPhi(phi, call) : call();
    return isAbsVal(result) ? { result, throws: never } : undefined;
  } catch (e) {
    if (isNudoThrow(e)) return { result: never, throws: e.absValue };
    noteEvalFallback(e);
    return undefined;
  }
}

/**
 * 求值引擎求值具名导出（结果 + throws）；opts.collectCalls 时附带调用点记录。
 *
 * `calls` 只含**本次具名调用期间**（callTranspiledExportFull 内）发生的
 * 调用点——不含模块级顶层调用（run.calls）。模块级记录由主分析流程
 * 另行收集（analyzer 的 evalTopCallRecords / absCallRecords）；在此重复返回
 * 会把 求值引擎结果（常为 unknown）当第二组记录推给 analyzer，dedupe 因
 * 结果形态不同而保留，污染被调函数的 case 列表（多余 call@L 重复 +
 * call@symbolic 聚合 case，见 analyzer directive-case 分支）。
 */
export function tryEvalCallFull(
  source: string,
  filePath: string,
  fnName: string,
  args: Abs[],
  opts: {
    collectCalls?: boolean;
    collectMemberDiags?: boolean;
    envNames?: string[];
    mocks?: Record<string, Abs>;
    /** 入口 Φ 种子（assume 约束——eval 侧路径条件收窄） */
    phi?: Phi;
    /** BUG-133：TS `this: T` 接收者 Abs（自由函数入口求值） */
    thisArg?: Abs;
    /** 宿主模块加载器；透传 tryRunEval（图组装 + depKey 同口径） */
    loadModule?: LoadModule;
    /** 宿主已计算的依赖指纹（跳过重算）；null = fail-closed 禁缓存 */
    depKey?: string | null;
    /** Per-scope runtime budget; installed around the module + export call. */
    runtimeBudget?: EvalRuntimeBudget;
    /** Cooperative cancellation token (AbortSignal-like). */
    cancelSignal?: EvalCancelSignalLike;
  } = {},
): (TranspiledCallResult & {
  calls?: EvalCallRecord[];
  memberDiags?: EvalMemberDiag[];
  moduleIssues?: import("./abs-modules-graph.ts").AbsModuleLoadIssue[];
  truncatedFns?: string[];
}) | undefined {
  // collector 作用域（幂等）：同 tryRunEval——先开作用域再装 collector。
  const restoreBudget = installEvalRuntimeBudget(opts.runtimeBudget, opts.cancelSignal);
  try {
  return runWithCollectorScope(() => {
    const run = tryRunEval(source, filePath, {
      envNames: opts.envNames,
      // mock 表按**被求值的函数作用域**选（Bug 455）：同名 `@nudo:mock`
      // 各归各函数——不分作用域则先声明的函数被后声明的同名 mock 改写成
      // 错误类型（产物面 dts / case 值都受影响）。
      mocks: opts.mocks ? mockScopeSelected(opts.mocks, fnName) : undefined,
      ...(opts.loadModule ? { loadModule: opts.loadModule } : {}),
      ...(opts.depKey !== undefined ? { depKey: opts.depKey } : {}),
      // fresh：每次调用一个独立模块实例——调用会改写模块级状态（`n++` 等），
      // 复用同一实例会让后一个用例看到前一个用例的残留（Bug 472）。
      fresh: true,
    });
    if (!run) return undefined;
    // own-property：`in` 走原型链，toString/constructor 等继承名会被当模块导出调用
    const namedSlot = Object.hasOwn(run.exports, fnName);
    // BUG-045：CJS 对象字面量导出的成员（`module.exports = { h(){} }`）既不是模块
    // 作用域绑定、也不是顶层导出槽 ⇒ 按名取落空。导出面（dts / schema / guard）与
    // `nudo check` 必须同源 ⇒ 按 core 的导出槽口径（export-slot.ts 的 cjs-member）
    // 从 `default` 槽派发成员调用；否则三方言一起退化成 unknown / z.unknown() /
    // `return true`（校验器变空操作 = 假绿）。
    const cjsReceiver = namedSlot ? undefined : cjsMemberReceiverOf(source, run.exports, fnName);
    if (!namedSlot && cjsReceiver === undefined) return undefined;
    const collected: EvalCallRecord[] = [];
    const memberDiags: EvalMemberDiag[] = [];
    // CJS 成员派发是**合成的入口调用**（源码里没有这个调用点）⇒ `$invoke` 打的
    // 那条调用点记录（无 `callLoc`）不是见证证据：滤掉。否则它会凭空合成一条
    // `call@L<成员定义行>`（`callsiteCaseName` 的 fallbackLine 兜底）——冻结与
    // `contract --emit` 会把一个不存在的调用点写进源码，且真实调用点域名被
    // 这条假记录支撑（假绿方向）。
    const skipSyntheticEntryRecord = cjsReceiver !== undefined;
    // undefined = 本次未安装（finally 不动全局）；null = 之前就是空
    const prevCall:
      | ((r: EvalCallRecord) => void)
      | null
      | undefined = opts.collectCalls
        ? setEvalCallCollector((r) => {
            if (skipSyntheticEntryRecord && r.callLoc === undefined && r.fnName === fnName) {
              return;
            }
            collected.push(r);
          })
        : undefined;
    const wantMember = opts.collectMemberDiags ?? true;
    const prevMember:
      | ((d: EvalMemberDiag) => void)
      | null
      | undefined = wantMember
        ? setMemberDiagCollector((d) => memberDiags.push(d))
        : undefined;
    try {
      // 按源码本地函数名分析（@nudo:case 见证 / symbolic 聚合）：同名
      // re-export / CJS 合并不得顶替本地私有函数 ⇒ preferLocal。
      const full = runWithEvalRuntimeEvaluation(() =>
        cjsReceiver !== undefined
          ? invokeCjsMember(cjsReceiver, fnName, args, opts.phi)
          : callTranspiledExportFull(run.exports, fnName, args, {
              preferLocal: true,
              ...(opts.phi ? { phi: opts.phi } : {}),
              ...(opts.thisArg ? { thisArg: opts.thisArg } : {}),
            }),
      );
      if (!full) return undefined;
      const all = [...(run.memberDiags ?? []), ...memberDiags];
      return {
        ...full,
        calls: opts.collectCalls ? collected : undefined,
        memberDiags: all.length ? all : undefined,
        moduleIssues: run.moduleIssues,
        truncatedFns: run.truncatedFns,
        unsupported: run.unsupported,
      };
    } finally {
      if (prevCall !== undefined) setEvalCallCollector(prevCall);
      if (prevMember !== undefined) setMemberDiagCollector(prevMember);
    }
  });
  } finally {
    restoreBudget();
  }
}

/** 求值引擎求值具名导出（仅成功结果） */
export function tryEvalCall(
  source: string,
  filePath: string,
  fnName: string,
  args: Abs[],
  opts: {
    envNames?: string[];
    mocks?: Record<string, Abs>;
    phi?: Phi;
    /** 宿主模块加载器；透传 tryRunEval（图组装 + depKey 同口径） */
    loadModule?: LoadModule;
    /** 宿主已计算的依赖指纹（跳过重算）；null = fail-closed 禁缓存 */
    depKey?: string | null;
    runtimeBudget?: EvalRuntimeBudget;
    cancelSignal?: EvalCancelSignalLike;
    /**
     * Bug 91：`--abs` 观察面专用。「证明必抛」是**精确结论**
     * （`result = never` + `throws ≠ never`），不是推断失败；其它消费点
     * （export 的 dts / contract face）仍按 fail-closed 折成 undefined，
     * 由调用方回落 unknown。只有显式打开本开关才保留 never Abs。
     */
    keepNeverThrows?: boolean;
  } = {},
): Abs | undefined {
  // collector 作用域（幂等）：透传 tryEvalCallFull（已开），此处兜底独立入口。
  return runWithCollectorScope(() => {
    const full = tryEvalCallFull(source, filePath, fnName, args, opts);
    if (!full) return undefined;
    const r = full.result;
    // BUG-028：类型级 result 必填，但运行时不变量
    // 可能被破坏（producer 缺陷）——显式 isAbsVal
    // 守卫 + 回落观测（旧实现 !r 死检查：缺 result
    // 的记录静默 undefined，原因不可观测）
    if (!isAbsVal(r)) {
      // **引擎自身违约**（producer 产出了非 Abs 值）⇒ 不是用户代码抛 ⇒ 标签
      // 仍是 internal（BUG-073 的 module-throw 只归用户代码求值时的原生异常）
      // ⇒ 闸门必须红（引擎缺陷）。
      noteEvalFallback(
        new Error(
          `tryEvalCall: '${fnName}' result is not an Abs value (producer contract violation)`,
        ),
        "engine",
      );
      return undefined;
    }
    if (
      r.shape.k === "never" &&
      full.throws.shape.k !== "never" &&
      !opts.keepNeverThrows
    ) {
      return undefined;
    }
    if (r.shape.k === "unknown" && !r.term) return undefined;
    return r;
  });
}

export { callTranspiledExport, callTranspiledExportFull };

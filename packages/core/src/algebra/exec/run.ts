/**
 * 进程内 求值引擎执行：transpile 源码 → new Function 跑在 runtime 上。
 * 不写临时文件；相对 import 用注入的 AbsModuleExports / JS 导出绑定。
 *
 * mode:
 * - "exec"（默认）：执行全部顶层（含副作用）
 * - "analyze"：transpile 阶段只发射非效应顶层语句（`TranspileOptions.mode`;
 *   判定见 transpile/analyze-strip.ts）——跳过顶层表达式/循环/if 的副作用，
 *   分析入口安全，不触发 fetch 等顶层副作用
 *
 * analyze 的剥离在**发射期**完成：本文件不再解析生成产物做二次剥除。
 */

import "./runtime-bridge-register.ts";
import { drainPendingGens } from "../state/match-iter.ts";
import { ALLOWED_NODE_BUILTINS, DENIED_NODE_BUILTINS } from "../state/capabilities.ts";

import {
  rtAllBindings,
  compileRuntimeModuleUnit,
  compileRuntimeUnit,
  runtimeArgValues,
  runtimeModuleArgValues,
} from "./rt.ts";
import {
  enterEvalCallBudgetSession,
  evalTruncatedAbs,
  exitEvalCallBudgetSession,
  setEvalBindingSink,
  type EvalBindingAccessor,
} from "./calls.ts";
import {
  isEvalRuntimeAbort,
  type EvalCancelSignalLike,
  type EvalRuntimeBudget,
} from "../state/eval-runtime-budget.ts";
import {
  installEvalRuntimeBudget,
  isEvalRuntimeAborted,
  latchEvalRuntimeAbort,
  runWithEvalRuntimeEvaluation,
  runtimeAbortCheckpoint,
  withEvalRuntimeAbortSuppressed,
} from "../state/eval-runtime-guard.ts";
import { withExecPhi } from "../state/phi.ts";
import { $copy } from "./runtime/containers.ts";
import { setWriteStrict, isWriteStrict, runWithWriteStrict } from "../state/runtime-state.ts";

/** Bug 82：导出表上记录本模块 strictness 的非枚举键（调用侧恢复写门口径）。 */
const WRITE_STRICT_META = Symbol("nudo.writeStrict");
/**
 * 宿主模块图挂在 modules 表上的非字符串键（与 service
 * `module-dependency-resolver.ts` 同 key）：外部工具链（Babel 等）转换后新增的
 * 静态依赖由该回调装入当前 modules 表。使用 Symbol.for 避免泄漏到
 * Object.keys / 字符串查表面；缺失表示当前求值没有模块图装载能力（注入依赖
 * 必须 fail-closed）。
 */
const MODULE_DEPENDENCY_RESOLVER_KEY = Symbol.for("nudo.moduleDependencyResolver");
import type { File } from "@babel/types";
import type { Abs } from "../abs.ts";
import type { Phi } from "../pred.ts";
import { never, unknown, abs, strLit, isAbsLike } from "../abs.ts";
import { makeAbsApplyResult, getFnImpl, type AbsApplyResult } from "../abs-fn.ts";
import { joinAbs } from "../objects.ts";
import { getSourceRecord, invalidateSourceFacts } from "../key/source-record.ts";
import { type AbsModuleExports, namespaceAbsOf, defaultImportBindingOf } from "../abs-modules.ts";
import { formatAbs } from "../format/format.ts";
import {
  cellPrototypeEnabled,
  transpileModule,
  transpileExpression,
} from "./transpile.ts";
import { compileWithExternalSourceCompiler } from "./source-compiler.ts";
import type { TranspileOptions, UnsupportedSyntaxRecord } from "./transpile/types.ts";
export type { UnsupportedSyntaxRecord } from "./transpile/types.ts";
import { shadowedIntrinsicsOf } from "./transpile/helpers.ts";
import {
  parseOpRenameMarker,
  RUNTIME_IMPORT_RE,
  splitOpRenameMarker,
} from "./transpile/runtime-import.ts";
import { HOST_INTRINSIC_NAMES, HOST_INTRINSIC_SET } from "./transpile/intrinsics.ts";
import { NAMESPACE_GLOBALS } from "./runtime/containers.ts";
import { NudoUnsupportedError } from "./unsupported.ts";
import { markExternalObject } from "../key/instance-id.ts";
import { drainClassCollisions, beginClassEpoch } from "../state/class-registry.ts";
import { evalFallbackOf, gateFatalOf, noteEvalFallback } from "./fallback-stats.ts";
import type { EvalFallback, EvalFallbackOrigin } from "./fallback-stats.ts";
export {
  type EvalFallback,
  type EvalFallbackStats,
  getEvalFallbackCollector,
  getEvalFallbackStats,
  noteEvalFallback,
  resetEvalFallbackStats,
  setEvalFallbackCollector,
} from "./fallback-stats.ts";
import {
  type ImportProbe,
  type ImportSlotTable,
  addImportSlot,
  beginImportObserve,
  endImportObserve,
  holdImportSlots,
  liveExportGetter,
  newImportSlotTable,
  noteModuleEntry,
  noteModuleLoad,
  refreshLiveImports,
} from "./live-imports.ts";
import { errorTypeAbs, throwPayloadOf, runWithMayThrowSessionSync } from "./may-throw.ts";
import { drainPromiseMicros, errorBrandAbs } from "../builtins.ts";
import {
  enterModuleInit,
  exitModuleInit,
  markInjectedModuleValue,
} from "../diagnostics/module-init.ts";
import { sourceHasCjsExports, sourceHasEsmSyntax, sourceIsStrict } from "../format/code-text.ts";
import { NudoThrow, isNudoThrow } from "../diagnostics/nudo-throw.ts";
import { isNudoReturn, runWithLoopExits, takeLoopExits, takeThrowExits } from "../state/exit-stacks.ts";
import { $isForkExit } from "./runtime/control.ts";
import {
  currentInjectedWriteTargets,
  isolateResultFromInjected,
  isolateValuesFromInjected,
  runWithInjectedModuleIsolation,
} from "./runtime/heap-transaction.ts";
import { asAbsVal, callWithNewTargetReset } from "../state/runtime-state.ts";
import { $call } from "./call.ts";
import { $invoke } from "./class/invoke.ts";
import { refineFnReturnType } from "./class.ts";
import { runWithCollectorScopeSync } from "../collector-scope.ts";

export type RunTranspiledOptions = {
  /** 说明符 → 依赖导出（host 模块图或 runTranspiled 产物） */
  modules?: Record<string, AbsModuleExports | Record<string, unknown>>;
  maxLoopIters?: number;
  /** analyze = 跳过效应性顶层语句 */
  mode?: "exec" | "analyze";
  /** @nudo:replace 注入值：varName → Abs */
  replacements?: Record<string, Abs>;
  /** @nudo:replace 匹配表：传给 transpile（stmtStart/stmtEnd = **字符区间**
   *  `[start, end)`，非行号——Bug 166 起按 AST 节点身份定位） */
  replacementTargets?: Array<{
    target: string;
    varName: string;
    stmtStart?: number;
    stmtEnd?: number;
  }>;
  /** @nudo:as 注入值：varName → Abs */
  asOverrides?: Record<string, Abs>;
  /** @nudo:as 语句范围表（stmtStart/stmtEnd = **字符区间**，非行号） */
  asOverrideTargets?: Array<{ varName: string; stmtStart: number; stmtEnd: number }>;
  /**
   * 局部降级开关。缺省：`mode === "analyze"` 时为 true（能力边界只降级所在
   * 声明，兄弟导出照常分析）；`exec` 缺省 false（严格——求值不得静默近似）。
   * 显式 `false` 一律关闭。
   */
  degradeUnsupported?: boolean;
  /** `@nudo:skip` 函数名表（声明返回 Abs；null = 未声明）→ 转译期 stub */
  skips?: ReadonlyMap<string, Abs | null>;
  /** 语句级 `// @nudo:opaque` 覆盖表（承载语句字符区间 → 声明值） */
  opaqueOverrides?: Array<{
    stmtStart: number;
    stmtEnd: number;
    value: Abs | null;
  }>;
  /** @nudo:env 全局 Abs（JSON/Math/console…）→ 作用域绑定 */
  envGlobals?: Record<string, Abs>;
  /** @nudo:mock 注入值：name → Abs（mockDirectivesToAbsSeeds 产物） */
  mocks?: Record<string, Abs>;
  /** 节点级 Abs 记录插桩（hover 重放用——透传 transpile 的
   * recordPositions：Identifier 值读 / 静态成员读包 $nodoPos） */
  recordPositions?: boolean;
  /** Phase 4 cell-backed 词法绑定降级（默认开启；显式 false 或 NUDO_CELL_PROTOTYPE=0 opt-out）。 */
  cellPrototype?: boolean;
  /** 宽松全局（调用点发现 exec 采集：未声明全局调用保守 unknown 不中断） */
  lenientGlobals?: boolean;
  /** 源文件路径：parse 模式选择（.js 跳过 strip-types），透传 transpile */
  filename?: string;
  /**
   * 供宿主工具链编译器（如 Babel 隐式插件）定位项目配置/转换上下文的路径。
   * 只传给外部源编译器；无外部编译器或未命中时回退原有 `transpileModule`
   * 仍使用 `filename`，不改变原有 parse 模式行为。
   */
  compilerFilename?: string;
  /**
   * 调用方已解析的原源码 AST（keepTs，保留 TS/JSX/注释/start/end）。
   * 只传给外部源编译器（`SourceCompileContext.rawAst`），供其跳过二次 parse
   * （如 Babel `transformFromAstSync`）；缺省时编译器自行 parse。
   * 不参与转译结果语义（同 source 等价），因此不进 memo 键。
   */
  rawAst?: File;
  /**
   * **关闭** async 体的生成器路径（`$async` 同步路径）——安全网。
   *
   * Bug 1139：生成器模式下 `await` 的位置表与转译侧脱节 ⇒ `yield` 落进嵌套
   * 箭头 ⇒ `new Function` SyntaxError ⇒ **整个模块**编译失败 ⇒ 全部导出
   * 丢失 ⇒ L2 闸门**假绿**（exit 0）。本开关让求值引擎能在生成器模式编译
   * 失败时**重试一次**（关闭生成器路径）⇒ 模块至少编译得出来 ⇒ 导出可见。
   */
  disableAsyncGen?: boolean;
  /** 强制关闭生成器体的宿主生成器真挂起路径（编译失败安全网，同 disableAsyncGen）。 */
  disableGenLive?: boolean;
  /**
   * 装载期失败是否让**闸门**无法裁决（fail-closed）。缺省 true：根文件求值
   * 失败 ⇒ 该文件导出全丢 ⇒ 必须红。**依赖**的求值有回落来源（裸包 → harvest
   * 声明面）时由调用方置 false：失败仍计数（`_fbModuleThrow` / collector 观测
   * 面），但不让整文件失败——`vitest` 这类发行 chunk 的顶层副作用（引用宿主
   * 缺失的 `self`）不该把 import 它的每个文件判死。
   */
  loadFailureFatal?: boolean;
  /** Per-run runtime budget / cooperative cancellation (steps/writes/allocations/wall). */
  runtimeBudget?: EvalRuntimeBudget;
  /** Cooperative cancellation token (AbortSignal-like); same as runtimeBudget.signal. */
  cancelSignal?: EvalCancelSignalLike;
};

/**
 * 局部降级记录（`degradeUnsupported` 产物）挂在**导出表对象**上，但不改
 * `Object.keys` / 可枚举面（导出面是消费者契约）。WeakMap 让记录随导出表
 * 回收，不要求调用方清理。
 */
const unsupportedRecordsByExports = new WeakMap<
  object,
  readonly UnsupportedSyntaxRecord[]
>();

/** 本 run 的局部降级记录（无降级 / 非导出表对象 ⇒ 空数组）。 */
export function unsupportedRecordsOf(
  exports: unknown,
): readonly UnsupportedSyntaxRecord[] {
  if ((typeof exports !== "object" && typeof exports !== "function") || exports === null) {
    return [];
  }
  return unsupportedRecordsByExports.get(exports as object) ?? [];
}

/**
 * 源码逃生舱**派生包**：`@nudo:replace` / `@nudo:as` / `@nudo:opaque` 的注入表
 * （与 `RunTranspiledOptions` 同名同义字段）。
 */
export type SourceEscapeDerivation = Pick<
  RunTranspiledOptions,
  | "replacementTargets"
  | "replacements"
  | "asOverrideTargets"
  | "asOverrides"
  | "opaqueOverrides"
>;

/**
 * 源码逃生舱**派生器**（宿主编排层注册）：source → 注入表。
 *
 * 为什么 core 需要这把钩子：逃生舱文法住在 `@nudojs/parser`，而 core 只依赖
 * `@babel/*`（parser 依赖 core ⇒ core 不得反向 import）。但 B 路径的入口
 * （`generalizeFromAst` → `evalRunOf`/`runTranspiled`）在 core 内部有多个
 * 调用方，其中若干（字面量调用点扫描、intension 附着、模块导出面探测）没有
 * 宿主的注入包可透传 ⇒ 逃生舱在这些路径上**整体消失**：声明为 opaque 的
 * 语句被真执行（`document` 未定义 ⇒ module-throw）、`@nudo:as` 被忽略
 * （假精确）。派生器由 service 的 `eval-injection` 在模块加载时注册一次
 * （`probeEvalInjection`，与根/依赖两条转译入口同一份文法）⇒ analyze 的
 * `runTranspiled` 在调用方未给逃生舱字段时按源码自行补齐 ⇒ 所有 generalize
 * 调用点行为一致。
 *
 * 口径：**派生只补缺省，不覆盖**调用方显式提供的表（宿主表已含 source
 * 指令 + 侧车合并，优先级更高）；派生器缺省未注册 ⇒ 行为与今日逐位一致
 * （core 独立使用 / core 自身测试不加载 service）。
 */
export type SourceEscapeDeriver = (source: string) => SourceEscapeDerivation | undefined;

let sourceEscapeDeriver: SourceEscapeDeriver | undefined;

/** 派生结果挂在统一 SourceRecord 的 fact 下（同一模块在一次分析里被多次
 *  generalize / 多次试跑）；null = 已派生出「无逃生舱」 ⇒ 不重复 parse。 */
const SOURCE_ESCAPE_FACT = "run:sourceEscape";

/** 注册（或清除）源码逃生舱派生器。注册变化 ⇒ 已派生 fact 全部失效。 */
export function setSourceEscapeDeriver(deriver: SourceEscapeDeriver | undefined): void {
  if (sourceEscapeDeriver === deriver) return;
  sourceEscapeDeriver = deriver;
  invalidateSourceFacts(SOURCE_ESCAPE_FACT);
}

/** 当前注册的派生器（未注册 ⇒ undefined）。 */
export function getSourceEscapeDeriver(): SourceEscapeDeriver | undefined {
  return sourceEscapeDeriver;
}

/**
 * 源码的逃生舱派生包（未注册派生器 / 派生失败 / 无指令 ⇒ undefined）。
 * 纯查询：派生器内部异常一律吞掉（逃生舱缺失 = 今日行为，不得把宿主异常
 * 变成模块求值失败）。
 */
export function derivedSourceEscapes(source: string): SourceEscapeDerivation | undefined {
  const deriver = sourceEscapeDeriver;
  if (!deriver) return undefined;
  const hit = getSourceRecord(source).getFact<SourceEscapeDerivation | null>(
    SOURCE_ESCAPE_FACT,
    (record) => {
      // 快速否定：没有 `@nudo:` 文本的源码不可能含逃生舱 ⇒ 不 parse。
      // （`@nudo:case` 等其它指令会走派生器，成本可接受；结果进 record fact。）
      if (!record.source.includes("@nudo:")) return null;
      try {
        return deriver(record.source) ?? null;
      } catch {
        return null;
      }
    },
  );
  return hit ?? undefined;
}

/**
 * 转译期注入包的**有效形态**：调用方表 + 源码派生表**合并**，调用方条目在
 * 前（同一注入名 / 同一语句区间先匹配者胜），派生只补调用方没覆盖的部分。
 * 不能用「字段非空就整表胜出」：调用方表可能只覆盖局部（侧车 `opaque` 与
 * 源码 `@nudo:opaque` 并存时 check 面只把侧车区间拼进 `inject`），整表胜出
 * 会让其余源码逃生舱静默消失（opaque 语句被真执行 ⇒ module-throw）。
 *
 * 既是 `runTranspiled` 的执行口径，也是 generalize memo 键的口径（键必须
 * 反映**实际执行**的注入包，见 `generalizeMemoKey`）；合并顺序确定（调用方
 * 表序 + 派生表序）⇒ 同一 (source, opts) 恒同一键。
 */
export function effectiveRunInjection(
  source: string,
  opts: RunTranspiledOptions | undefined,
): RunTranspiledOptions {
  const o = opts ?? {};
  const derived = derivedSourceEscapes(source);
  if (!derived) return o;
  const out: RunTranspiledOptions = { ...o };
  const targets = mergeTargetTables(
    o.replacementTargets,
    derived.replacementTargets,
    (t) => `${t.target}\u0000${t.varName}\u0000${t.stmtStart ?? ""}:${t.stmtEnd ?? ""}`,
  );
  if (targets !== undefined) out.replacementTargets = targets;
  const reps = mergeValueTables(o.replacements, derived.replacements);
  if (reps !== undefined) out.replacements = reps;
  const asTargets = mergeTargetTables(
    o.asOverrideTargets,
    derived.asOverrideTargets,
    (t) => `${t.varName}\u0000${t.stmtStart}:${t.stmtEnd}`,
  );
  if (asTargets !== undefined) out.asOverrideTargets = asTargets;
  const asVals = mergeValueTables(o.asOverrides, derived.asOverrides);
  if (asVals !== undefined) out.asOverrides = asVals;
  const opaques = mergeTargetTables(
    o.opaqueOverrides,
    derived.opaqueOverrides,
    (t) => `${t.stmtStart}:${t.stmtEnd}`,
  );
  if (opaques !== undefined) out.opaqueOverrides = opaques;
  return out;
}

/** 有序列合并：调用方在前；派生只追加调用方没有的键（按 `key` 判重）。 */
function mergeTargetTables<T>(
  caller: T[] | undefined,
  derived: readonly T[] | undefined,
  key: (v: T) => string,
): T[] | undefined {
  const base = caller ?? [];
  if (!derived || derived.length === 0) return base.length > 0 ? base : undefined;
  const seen = new Set(base.map(key));
  const extra = derived.filter((d) => !seen.has(key(d)));
  if (extra.length === 0) return base.length > 0 ? base : undefined;
  return [...base, ...extra];
}

/** 注入名表合并：调用方值覆盖派生值（同名调用方胜）。 */
function mergeValueTables(
  caller: Record<string, Abs> | undefined,
  derived: Record<string, Abs> | undefined,
): Record<string, Abs> | undefined {
  const dNames = derived ? Object.keys(derived) : [];
  const cNames = caller ? Object.keys(caller) : [];
  if (dNames.length === 0) return caller;
  if (cNames.length === 0) return derived;
  return { ...derived, ...caller };
}

/**
 * inject/modules **内容**指纹（memo 键）。对象身份对「每次新建同内容」
 * 的 CLI 注入不稳——同一语义的 inject 跨 checkSource 调用会 miss 缓存。
 */
export function runTranspiledOptionsMemoKey(
  opts: RunTranspiledOptions | undefined,
): string {
  // 有效 cell 模式必须进键：默认开 + `NUDO_CELL_PROTOTYPE=0` opt-out 或
  // 显式 `cellPrototype:false` 产出不同代码，不能复用同一 memo 条目。
  const cellMode = cellPrototypeEnabled(opts ?? {}) ? "cell1" : "cell0";
  if (!opts) return `${cellMode}|-`;
  const seen = new WeakSet<object>();
  const fmt = (v: unknown): string => {
    if (v === null || v === undefined) return String(v);
    if (typeof v === "function") return "fn";
    if (typeof v !== "object") return String(v);
    const obj = v as object;
    if (seen.has(obj)) return "@";
    seen.add(obj);
    if (isAbsLike(obj)) {
      try {
        return formatAbs(obj as Abs);
      } catch {
        return "?abs";
      }
    }
    if (v instanceof Map) {
      // @nudo:skip / opaque 等 Map 选项：按 key 排序的内容指纹（对象身份不稳）
      const entries = [...v.entries()]
        .map(([k, val]) => [String(k), val] as const)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      let out = "Map[";
      for (let i = 0; i < entries.length; i++) {
        if (i > 0) out += ",";
        const [k, val] = entries[i]!;
        out += `${k}=>${fmt(val)}`;
      }
      return `${out}]`;
    }
    if (Array.isArray(v)) {
      let out = "[";
      for (let i = 0; i < v.length; i++) {
        if (i > 0) out += ",";
        out += fmt(v[i]);
      }
      return `${out}]`;
    }
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o);
    if (keys.length > 1) keys.sort();
    let out = "{";
    let first = true;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      if (k === "rawAst") continue;
      if (!first) out += ",";
      first = false;
      out += `${k}:${fmt(o[k])}`;
    }
    return `${out}}`;
  };
  return `${cellMode}|${fmt(opts)}`;
}

/** 运行时 import 行正则：单一真值源在 `transpile/runtime-import.ts`。
 *  宿主编译单元（模块体 / body-fn / evalExprAbs）已不再拼运行时 import 行
 *  （运行时符号由 compileRuntimeUnit 以形参注入）；本文件按**公开面**原样
 *  再导出（exec/index.ts 的公开符号，运行时消费方按它剥离生成物）。 */
export { RUNTIME_IMPORT_RE };

/**
 * 具名导入的绑定物化：**原样直出声明 Abs**（不再把 fn Abs 包成 JS 箭头 wrapper）。
 *
 * Bug 932：此前 fn Abs 被包成 `w = (...args) => $call(v, args)`（原 Abs 只挂在
 * `w.__nudoAbsFn` 上，没有任何一处在物化绑定时读它）⇒ 绑定值成了引擎为宿主
 * 函数合成的**裸 fn 形状**（无 `paramTypes` / 无 `returnType`）⇒ 值面退化成
 * 通用 fn，签名面渲染成**非法占位符** `() => ?`；而同一份 env 声明经
 * **命名空间**导入（`bindNamespace`：槽直填原 Abs）渲染成完整的
 * `(CallbackFn) => PromiseFn` ⇒ 同一文件、同一导出、两种导入形态两种类型。
 *
 * 直出原 Abs 后，具名与命名空间**共用同一物化逻辑**（都是原 Abs）⇒ 两种导入
 * 形态给出同一个类型；调用面照旧派发到同一份声明类型。
 *
 * **可调用性不丢**：Abs 一等函数在两条调用面上原生可派发——
 * 标识符调用走 `$callNamed`（Abs 分支 → `$call(fn, args)`，exec/calls.ts:769），
 * `new` 走 `$new`（Abs 分支 → exec/class/declare.ts:565）。JS wrapper 只在
 * 「宿主 JS 侧需要一个真函数」时才有意义，本路径没有这种需求。
 *
 * 读取单一路径（readImportBinding）：初绑与刷新（live-imports.ts）都经它读
 * 依赖导出表 ⇒ 同一绑定在任何时刻口径一致。读时开观察窗（beginImportObserve）：
 * 窗内**第一条**导出槽原始读就是该绑定值的根源槽——直接导出即依赖 run 表槽
 * 本身；再导出 getter（`export { a as b } from …` 发射为
 * `() => __nudoBindImport(…)`）在窗内嵌套开自己的窗、下探到链根，各窗取
 * 自己段的第一条，外层窗的第一条就是整条链的根。
 */
function readImportBinding(
  modules: RunTranspiledOptions["modules"],
  spec: string,
  name: string,
): ImportProbe {
  const mod = modules?.[spec] as AbsModuleExports | undefined;
  if (!mod) return NO_MODULE_PROBE;
  if (name === "default") {
    // Bug 282：默认导入的绑定值走 core 单一事实源（defaultImportBindingOf）——
    // CJS 互操作模块（env 模块：node:fs…）的 default = **模块对象本身**
    // （= 命名空间）⇒ 与同一模块的命名空间导入给出同一个类型；用户模块缺
    // default ⇒ 仍是 unknown（Bug 990 口径，不得回退到命名空间）。
    if (!Object.hasOwn(mod, "default")) {
      // 无自有 default 槽：互操作命名空间（live 名集，绑定后无需逐次刷新）
      // 或 unknown（absent：装载中的占位表可能回填 default）。
      const d = defaultImportBindingOf(mod);
      markInjectedModuleValue(d);
      return { value: d, probe: undefined, raw: undefined, absent: d === unknown, fixed: true };
    }
    const o = observedRead(() => defaultImportBindingOf(mod));
    return { value: o.value, probe: o.probe, raw: o.raw, absent: false, fixed: false };
  }
  const named = (mod as AbsModuleExports).named;
  const o = observedRead(() => named?.[name]);
  if (o.value !== undefined) return { value: o.value, probe: o.probe, raw: o.raw, absent: false, fixed: false };
  const rec = (mod as Record<string, unknown>)[name];
  if (typeof rec === "function") {
    markInjectedModuleValue(rec);
    return { value: rec, probe: undefined, raw: undefined, absent: false, fixed: false };
  }
  // 缺名：unknown Abs（非 JS undefined）——re-export 走 __nudoExport 时留槽。
  // 导出表存在而无此名 ⇒ absent（依赖装载中的空占位表 / 环内未回填）。
  return {
    value: unknown,
    probe: undefined,
    raw: undefined,
    absent: named !== undefined && !Object.hasOwn(named, name),
    fixed: false,
  };
}

/** 窗内读一次的结果：值 + 根源槽（probe / raw）。 */
type ObservedRead = { value: unknown; probe: (() => unknown) | undefined; raw: unknown };

/** 在观察窗内读模块导出表。窗口必须在读取抛出时同样关闭（finally 对称）：
 *  泄漏的窗口会让此后所有导出槽读都记进日志。 */
function observedRead(read: () => unknown): ObservedRead {
  const mark = beginImportObserve();
  let closed = false;
  try {
    const value = read();
    // 依赖模块提供的值：身份标记供模块初始化期跨模块抛出的环境相关判定。
    markInjectedModuleValue(value);
    const o = endImportObserve(mark);
    closed = true;
    return { value, probe: o.probe, raw: o.raw };
  } finally {
    if (!closed) endImportObserve(mark);
  }
}

/** 无模块表项：值 unknown、无从探测、不记 absent（表项不会事后出现）。 */
const NO_MODULE_PROBE: ImportProbe = {
  value: unknown,
  probe: undefined,
  raw: undefined,
  absent: false,
  fixed: false,
};

/** `import * as ns` / 互操作 default 的读取：值是 live 命名空间，导出名集在
 *  首次非空时固定（ESM link-time 名集）；空表 / 无模块 ⇒ absent。 */
function readNamespaceBinding(
  modules: RunTranspiledOptions["modules"],
  spec: string,
): ImportProbe {
  const mod = modules?.[spec] as AbsModuleExports | undefined;
  const named = mod?.named;
  const empty =
    named === undefined || (Object.keys(named).length === 0 && mod?.default === undefined);
  return { value: bindNamespace(modules, spec), probe: undefined, raw: undefined, absent: empty, fixed: true };
}

/**
 * import 绑定的初绑（生成码 `let x = __nudoBindImport(spec, name, setter)` /
 * `let ns = __nudoBindNamespace(spec, setter)`）：登记一个刷新 slot 并返回
 * 绑定值。`setter` 写回模块作用域的 import 绑定；无 setter（副作用 import
 * `void __nudoBindNamespace(spec)`、再导出 getter 里的读取）不登记。
 */
function bindImportSlot(
  state: ImportSlotState,
  read: () => ImportProbe,
  setter: ((v: unknown) => void) | undefined,
): unknown {
  const p = read();
  if (setter === undefined) return p.value;
  return addImportSlot((state.table ??= newImportSlotTable()), read, setter, p);
}

/**
 * 一次模块求值的 import 刷新面：slot 表（首个带 setter 的绑定时惰性建）。模块
 * 体返回后由 run 结果（导出表）强持有并注册进弱引用注册表（Bug 456 口径，
 * 见 live-imports.ts 文件头）。不经 runTranspiledInner 的低层单元（直接
 * transpileStatement）的绑定仍进本求值的表，只是不注册（不刷新）。
 */
type ImportSlotState = { table: ImportSlotTable | undefined };

/** `import * as ns`：整命名空间（named + default 槽）→ Abs 对象。
 *  ESM namespace 对象成员是 live binding（Bug ②）：`const N = U; mut(); N.x`
 *  原生仍读当前值——槽 value 经 getter 读取时解析依赖当前导出表（导出名集
 *  在命名空间构建时固定，与 ESM link-time 名集一致）。 */
function bindNamespace(modules: RunTranspiledOptions["modules"], spec: string): Abs {
  const mod = modules?.[spec] as AbsModuleExports | undefined;
  if (!mod) return unknown;
  if (!mod.named) return unknown;
  const named = mod.named;
  // 键是被导入模块的导出名：`__proto__` 直赋普通对象会落 Object.prototype 的原型
  // setter（导出从命名空间对象丢失）⇒ null 原型表（同 confPartialPacked）
  const slots: Record<string, { value: Abs }> = Object.create(null);
  const liveSlot = (read: () => Abs): { value: Abs } => {
    const slot = {} as { value: Abs };
    Object.defineProperty(slot, "value", { get: read });
    return slot;
  };
  for (const key of Object.keys(named)) {
    slots[key] = liveSlot(() => named[key]);
  }
  if (mod.default !== undefined) {
    slots["default"] = liveSlot(() => (mod as AbsModuleExports).default as Abs);
  }
  return abs({ k: "obj", slots, open: true }, undefined, undefined, "path");
}

/**
 * require 值解析（普通 require 与可选 require **共用**口径）：
 * `module.exports = X` 重赋值形态（cjsMain）→ 原生 require 返回 X 本身
 * （ms 等单函数导出包可直接调用），返回 default 而非命名空间对象——
 * Bug 10 的 obj-callee 定抛暴露了旧口径的形状失真（namespace obj 不可调）。
 * 否则 → 可 $get 的 namespace Abs。
 */
function requireValueOf(mod: AbsModuleExports): unknown {
  if (mod.cjsMain) {
    const d = (mod as AbsModuleExports).default;
    if (d !== undefined) return d;
  }
  if (mod.named) return namespaceAbsOf(mod);
  return mod;
}

/**
 * CJS require：modules[spec] → 可 $get 的 namespace Abs；非字符串 → unknown（不炸）。
 *
 * Bug 276：**缺失模块必须抛**（原生 require 缺失 → MODULE_NOT_FOUND）。
 * 此前缺失被当作普通值 `unknown` 返回 ⇒ 用户 try/catch 的 **catch 臂成死
 * 代码** ⇒ 引擎声称「不抛」⇒ L2 `nudo:entry-may-throw` 门禁**少报**。
 * 抛 NudoThrow（Error brand）：用户的 catch 臂可吸收（$catchVal 认
 * NudoThrow ⇒ 绑错误 Abs），未吸收则如实计入 throws 面。
 *
 * `loading` = 模块**装载期**（模块体正在求值）。装载期的 require 缺失 =
 * **模块装载失败**（原生 MODULE_NOT_FOUND 打断装载）——引擎保持既有降级
 * （该 require 折 unknown，文件其余部分照常分析；缺模块由诊断面
 * `nudo:module-missing` 报）。若装载期也抛 ⇒ 整文件装载失败 ⇒ 全文件
 * 退化 unknown ⇒ 门禁假绿（且顶层绑定未记录 ⇒ 跨文件契约检查失效）。
 * 调用期（模块已装载，导出函数被调用）的 require 缺失 = 抛 ✔。
 */
function requireFromModules(
  modules: RunTranspiledOptions["modules"],
  spec: string,
  loading: boolean,
): unknown {
  if (typeof spec !== "string") return unknown;
  const mod = modules?.[spec] as AbsModuleExports | undefined;
  if (!mod) {
    // BUG-396：`require("path")` / `require("node:fs")` 在宿主里必定成功。
    // 无注入模块时不得按「缺失模块」硬抛 Error（那会把合法入口判 exit 1）；
    // 与 ESM import 的 `!mod → unknown` 同口径。真缺失（相对 / npm 包）
    // 仍在调用期抛 Error。
    const name = spec.replace(/^node:/, "");
    if (
      spec.startsWith("node:") ||
      ALLOWED_NODE_BUILTINS.has(name) ||
      DENIED_NODE_BUILTINS.has(name)
    ) {
      return unknown;
    }
    if (loading) return unknown;
    throw new NudoThrow(
      errorBrandAbs("Error", [strLit(`Cannot find module '${spec}'`)]),
    );
  }
  return requireValueOf(mod);
}

/**
 * 可选 require（try/catch 双侧字面量）：优先成功侧——第一个能解析的 spec；
 * 全不能解析 → unknown（诚实降级，不假装某模块）。
 *
 * Bug 275：此前**漏了 cjsMain 分支**——`module.exports = X` 的模块经可选
 * require 拿到的是**命名空间**而非 X 本身（与普通 require 口径分叉）。
 */
function requireOptionalFromModules(
  modules: RunTranspiledOptions["modules"],
  specs: string[],
): unknown {
  if (!Array.isArray(specs)) return unknown;
  for (const spec of specs) {
    if (typeof spec !== "string") continue;
    const mod = modules?.[spec] as AbsModuleExports | undefined;
    if (!mod) continue;
    return requireValueOf(mod);
  }
  return unknown;
}

/** runTranspiled 顶层绑定表（checkSource varAbs 通道；WeakMap 不碰返回面） */
const runBindings = new WeakMap<object, Map<string, unknown>>();

/**
 * env 全局注入时**不得**遮蔽的宿主内建名——**派生**自两张单一事实源，
 * 不再手工维护第三份名单：
 *
 * - `HOST_INTRINSIC_NAMES`（未遮蔽 → 转译器按字面量折叠：`void 0` / `0/0` /
 *   `1/0`；被用户绑定遮蔽时标识符读点发 `$absVal(<标识符>)`，按 JS 词法
 *   绑定决定读值）。注入形式是模块级 `let <name> = __nudoEnv["<name>"]`
 *   （可写绑定，原生 globalThis 属性可赋值），会**取代**宿主全局；env 注入
 *   还绕过源 AST 声明扫描（转译器看不到注入，无法判定遮蔽）。
 *   典型故障（已修）：env 把 `undefined` 绑成 Abs 后，
 *   `$fork(test, cons, undefined)` 的第三参从「省略」变成 truthy 非函数 →
 *   调用炸 → fail-closed unknown；`NaN` 绑成抽象 number 时 `0 === NaN` 从
 *   恒 false 退化成 boolean。env 注入对这三个名字无收益 → 跳过。
 * - `NAMESPACE_GLOBALS` 名字（namespaceNameOf 的宿主对象身份路由表）：
 *   env 若注入 `const Math = …` 会把 `$get`/`$invoke` 接收者从宿主对象换成
 *   Abs 表项 ⇒ 路由失效、区间透传/内建语义回退（issue #87）。跳过后接收者
 *   回到宿主身份，等价于 env 关。名单与路由表同源 ⇒ 路由名必 skip、skip 名
 *   必有路由收益，两个方向的漂移都从结构上消失。
 *
 * 表外全局（console / document / process …）不跳过：没有身份路由收益的
 * 跳过只会丢弃用户的 env 声明、让代码退化 unknown。
 *
 * @nudo:mock 相反——mock 遮蔽宿主全局正是意图（Bug 274），其名字进转译
 * 选项 shadowedIntrinsics（见下方 mockedIntrinsicNames），不经过本名单。
 *
 * Bug 322（连带后果记录）：URL 的 skip 保住了「宿主身份路由不被 env 遮蔽」，
 * 却让 env 侧更完整的 URL 实例模型（packages/env/src/web.ts 的
 * `searchParams: URLSearchParams`）永远到不了构造面——`new URL(...)` 走 core
 * 的 makeUrlAbs（exec/class/declare.ts），不看 env 注入；构造面的实例槽由
 * core 侧补齐（declare.ts 的 withUrlSearchParamsSlot）。
 *
 * **延迟派生**：run.ts 位于模块图的环上（body-fn / call ↔ run ↔
 * runtime/containers/member），模块求值期 `NAMESPACE_GLOBALS` 可能仍是 TDZ
 * ——不能顶层 `new Set([...NAMESPACE_GLOBALS])`。首次注入时派生并记忆。
 */
let envShadowSkipGlobalsCache: ReadonlySet<string> | undefined;

export function getEnvShadowSkipGlobals(): ReadonlySet<string> {
  return (envShadowSkipGlobalsCache ??= new Set([
    ...HOST_INTRINSIC_NAMES,
    ...NAMESPACE_GLOBALS.map(([name]) => name),
  ]));
}

/**
 * Bug 254：env 全局注入的**绑定名**必须能当合法 `let <名>` 用。
 *
 * 注入形态是模块级 `let <名> = __nudoEnv["<名>"];`（见下方 runTranspiledInner
 * 的 env 注入点）——**查表键**加了 `JSON.stringify`，**绑定名**没有。于是 env
 * 文件里一个叫 `default` 的全局（harvester 的 `emitEnvModule` 对**任何**带
 * default 导出的包必产一个，`@types/lodash` 的 `export = _` 即命中）会拼出
 * `let default = …` ⇒ 模块体是 strict mode ⇒
 * `new Function` 抛 `SyntaxError: Unexpected strict mode reserved word`
 * ⇒ **整个模块 fail-closed**（导出全丢 + `nudo:internal`/exit 1）。
 * env 文件本身语法完全合法 ⇒ 用户几乎不可能自查到。
 *
 * 口径（与 Bug 273 的「模块级绑定优先」同族）：**非法绑定名不注入**——该 env
 * 全局在本次求值里就当不存在（引用它的读点落宿主/未声明路径），绝不让一个
 * env 文件里的名字把**用户的整个文件**打挂。
 *
 * 覆盖三类不可绑名：
 * - 关键字 / 字面量（`default` / `this` / `null` / `class` …）；
 * - strict-mode 保留字（`static` / `implements` / `package` …——模块体恒
 *   strict，故 sloppy 下合法的 `let yield` 也一并不注入）；
 * - strict 下的禁绑标识符 `eval` / `arguments` / `await`。
 */
const RESERVED_LET_BINDING_NAMES: ReadonlySet<string> = new Set([
  // 关键字 / 字面量
  "break", "case", "catch", "class", "const", "continue", "debugger",
  "default", "delete", "do", "else", "enum", "export", "extends", "false",
  "finally", "for", "function", "if", "import", "in", "instanceof", "new",
  "null", "return", "super", "switch", "this", "throw", "true", "try",
  "typeof", "var", "void", "while", "with",
  // strict-mode 保留字
  "implements", "interface", "let", "package", "private", "protected",
  "public", "static", "yield",
  // strict 下的禁绑名（modules 里 `await` 亦保留）
  "await", "eval", "arguments",
]);

/** 合法 `let` 绑定名的标识符形态（Unicode ID_Start / ID_Continue + `$` `_`）。 */
const LET_BINDING_IDENT_RE = /^[\p{ID_Start}$_][\p{ID_Continue}$\u200C\u200D]*$/u;

/** Bug 254：`name` 能否拼成 `let <name> = …` 而不触发 `new Function` SyntaxError。 */
export function isValidLetBindingName(name: string): boolean {
  return LET_BINDING_IDENT_RE.test(name) && !RESERVED_LET_BINDING_NAMES.has(name);
}

/**
 * CJS 顶层 `this` 的模块级绑定名（Bug 277）：Node CJS 把模块体包在
 * `wrapper.call(module.exports, …)` 里 ⇒ **顶层 this === module.exports**。
 * 转译器把顶层 `this` 折成 `opts.thisParam`（缺省 `$lit(void 0)` = ESM
 * 语义）⇒ 本绑定名即该 `thisParam`；绑定**值**按文件口味定（CJS ⇒ exports；
 * 纯 ESM ⇒ undefined；非 ESM 无 CJS 面 ⇒ 空对象 = module.exports 初始形态）。
 */
const CJS_THIS_BIND = "__nudoCjsThis";

/**
 * `__nudoEnv` 合并表（env 全局 + `@nudo:mock`）。表里的对象值是**外部来源**
 * （调用方 / 宿主的真实值，可能原本就冻结 / 密封）⇒ 完整性谓词
 * （`Object.isFrozen` / `isSealed` / `isExtensible`）不折 definite 值
 * （见 `key/instance-id.ts` 的外部来源侧表）。
 */
function envTableOf(opts: {
  envGlobals?: Record<string, unknown>;
  mocks?: Record<string, unknown>;
}): Record<string, unknown> {
  const table = { ...(opts.envGlobals ?? {}), ...(opts.mocks ?? {}) };
  for (const value of Object.values(table)) {
    if (value !== null && typeof value === "object") markExternalObject(value as never);
  }
  return table;
}

/**
 * 模块体宿主**注入形参名**（12 个 `__nudo*`）——单一真值。
 *
 * `compileRuntimeModuleUnit` 以本名单作为 new Function 的**形参面**，实参值
 * 由下方 hostArgs 按同序供给；发射器（transpile/…）在生成码里**按名引用**
 * 这些绑定（`__nudoBindImport(...)` / `__nudoExportLazy(...)` / require 改写
 * `__nudoRequire(...)` …）。静默改名任一侧 = 生成码 ReferenceError ⇒ 整模块
 * fail-closed（无诊断）。drift-gate：`algebra/__tests__/nudo-injection-names.test.ts`
 * 互钉（名单 ↔ 发射面 ↔ 产物扫描）。
 */
export const NUDO_HOST_ARG_NAMES: readonly string[] = [
  "__nudoModules",
  "__nudoBindImport",
  "__nudoBindNamespace",
  "__nudoReplaces",
  "__nudoRequire",
  "__nudoRequireOptional",
  "__nudoEnv",
  "__nudoExport",
  "__nudoExportLazy",
  "__nudoExportStar",
  "__nudoExports",
  "__nudoLiveExport",
];

/**
 * 分析面槽位表（Symbol 键，非枚举）——run 表返回对象的**第二个面**：
 * 键 = 顶层函数**本地名**，值 = 读取本地绑定的 thunk。
 *
 * 为什么需要：run 表的字符串键是**导出面**（同名 re-export / 别名会覆盖
 * 私有本地函数名）。按函数名分析（generalize / 调用点 / LSP replay）必须以
 * **源码绑定**为准，不能走导出槽——否则 `function g(){}` +
 * `export { g } from "./dd.js"` 会把依赖的 g 当成待分析函数。
 * `Object.keys(run)` 不受影响（Symbol + 非枚举）。
 */
const ANALYSIS_SLOTS_KEY = "nudo.analysis";
const ANALYSIS_SLOTS = Symbol.for(ANALYSIS_SLOTS_KEY);

/**
 * run 表的**顶层绑定表**：
 * - 顶层 const/let（`$recordBinding` 通道，Abs 值）；
 * - **私有**顶层函数声明（宿主 JS 函数；与 ANALYSIS_SLOTS 同源，导出面同名
 *   可枚举键不重复登记——导出函数只走导出表）。
 *
 * 后者供 LSP completion / collectAbsBindingsFromGraph 与导出面复用同一套
 * 宿主函数 → Abs 转换（源码形参表 / ctor facet）。
 */
export function bindingsOf(run: Record<string, unknown>): Map<string, unknown> | undefined {
  return runBindings.get(run);
}

const MAX_TRANSPILE_CACHE = 64;
const MAX_TRANSPILE_SOURCE = 512 * 1024;
const transpiledModuleCache = new Map<string, ReturnType<typeof transpileModule>>();

function transpileSetKey(set: ReadonlySet<string> | undefined): string {
  if (set === undefined || set.size === 0) return "";
  return [...set].sort().join("\u0001");
}

/**
 * Pure `transpileModule` memo for the common no-injection path. Only caches
 * when no directive replacement/as/opaque/skip tables are supplied (those
 * carry Abs values / source offsets whose identity or mutable collectors make a
 * string key unsafe); key includes source plus every primitive option that
 * changes emit output. Bounded LRU prevents source-code retention growth.
 */
function transpileModuleCached(
  source: string,
  opts: TranspileOptions,
): ReturnType<typeof transpileModule> {
  if (
    source.length > MAX_TRANSPILE_SOURCE ||
    (opts.replacements !== undefined && opts.replacements.length > 0) ||
    (opts.asOverrides !== undefined && opts.asOverrides.length > 0) ||
    (opts.opaqueOverrides !== undefined && opts.opaqueOverrides.length > 0) ||
    opts.skips !== undefined ||
    opts.anchorDeclNodes !== undefined ||
    opts.unsupportedRecords !== undefined
  ) {
    return transpileModule(source, opts);
  }
  const key = [
    String(source.length),
    source,
    // cell 化默认开启且可被 `NUDO_CELL_PROTOTYPE=0` 或显式 false 关闭：键里
    // 必须放**有效模式**（不能只放原始 option），否则默认开与 env opt-out
    // 会复用彼此的转译缓存，产出错模式代码。
    cellPrototypeEnabled(opts) ? "cell1" : "cell0",
    opts.target ?? "",
    opts.hostModuleBindingSetters === true ? "mbs1" : "mbs0",
    opts.runtimeImport === null ? "\u0000null" : (opts.runtimeImport ?? ""),
    opts.mode ?? "",
    opts.filename ?? "",
    opts.strictMode ? "strict1" : "strict0",
    opts.degradeUnsupported ? "degrade1" : "degrade0",
    String(opts.maxLoopIters ?? ""),
    opts.lenientGlobals ? "lenient1" : "lenient0",
    opts.recordPositions ? "pos1" : "pos0",
    opts.assumeDirectiveFile ? "assume1" : "assume0",
    opts.disableAsyncGen ? "noAsyncGen" : "asyncGen",
    opts.disableGenLive ? "noGenLive" : "genLive",
    opts.thisParam ?? "",
    transpileSetKey(opts.userIdents),
    transpileSetKey(opts.mockNames),
    transpileSetKey(opts.shadowedIntrinsics),
  ].join("\0");
  const hit = transpiledModuleCache.get(key);
  if (hit !== undefined) {
    transpiledModuleCache.delete(key);
    transpiledModuleCache.set(key, hit);
    return hit;
  }
  const out = transpileModule(source, opts);
  if (transpiledModuleCache.size >= MAX_TRANSPILE_CACHE) {
    const oldest = transpiledModuleCache.keys().next().value;
    if (oldest !== undefined) transpiledModuleCache.delete(oldest);
  }
  transpiledModuleCache.set(key, out);
  return out;
}

/**
 * 执行一段 求值引擎程序，返回顶层 `export function` / `export const`。
 */
export function runTranspiled(
  source: string,
  opts: RunTranspiledOptions = {},
): Record<string, unknown> {
  // 逃生舱（@nudo:replace / @nudo:as / @nudo:opaque）：调用方缺省时按源码
  // 派生（宿主编排层注册的派生器；未注册 = 无）。与 tryRunEval 的
  // exec/analyze 两档口径一致——source 指令在 exec 求值里同样生效。
  // 调用方显式提供的表优先（宿主表含侧车合并，见 effectiveRunInjection）。
  const effective = effectiveRunInjection(source, opts);
  // collector 作用域（幂等）：宿主入口包一次；嵌套（checkSource 内 /
  // 导出桥 re-entry）零开销复用外层 store。无外层宿主时行为 = fallback。
  return runWithCollectorScopeSync(() => {
    const restoreBudget = installEvalRuntimeBudget(opts.runtimeBudget, opts.cancelSignal);
    enterEvalCallBudgetSession(); // 宿主入口：最外层重置；嵌套导出桥继承外层预算
    // 模块装载期的 soft may-throw 效果（顶层 `const v = n.a`、`JSON.parse(cfg)`
    // …）属于**模块**，不属于触发装载的那次函数求值。入口 throws 证据面
    // （check-may-throw 的 session + collector）、generalize 与 service 的
    // entry 求值都会在收集域里首跑（memo 未命中）根模块——不隔离就把顶层
    // 成因记到那个函数名下（假 `nudo:entry-may-throw`，文案是别处的）。
    // 单一收口点：所有宿主（CLI / LSP / agent / test）都经本函数装载模块。
    // 与实例桥同口径（内层 collector = null）；硬抛照常冒泡，装载失败仍由
    // 调用方 fail-closed。
    const evalModuleIsolated = (o: RunTranspiledOptions): Record<string, unknown> =>
      runWithInjectedModuleIsolation(() =>
        runWithMayThrowSessionSync(() => runTranspiledInner(source, o)),
      );
    try {
      try {
        const out = evalModuleIsolated(effective);
        runtimeAbortCheckpoint();
        return out;
      } catch (e) {
        // Bug 1139（安全网）：**生成器模式编译失败**（`new Function` 抛
        // SyntaxError：`yield` 落进了嵌套箭头）⇒ 关闭 asyncGen **重试一次**
        // ⇒ `await` 退化为 `$await`（同步近似）⇒ 模块至少**编译得出来**
        // ⇒ 导出可见 ⇒ L2 闸门照常判定。
        //
        // 为什么必须重试而不是直接回落：编译失败 ⇒ **整个模块**的导出全部
        // 丢失 ⇒ 闸门看不到任何入口 ⇒ **零诊断 + exit 0** ⇒ CI 闸门**假绿**
        // （合法代码与违约代码都判绿）。宁可少精确，不可整模块消失。
        //
        // 只在**首次**尝试（未关闭 asyncGen）时重试 ⇒ 不会无限递归。
        if (e instanceof SyntaxError && (!effective.disableAsyncGen || !effective.disableGenLive)) {
          const retried = evalModuleIsolated({
            ...effective,
            disableAsyncGen: true,
            disableGenLive: true,
          });
          runtimeAbortCheckpoint();
          return retried;
        }
        if (isEvalRuntimeAbort(e)) latchEvalRuntimeAbort();
        throw e;
      }
    } finally {
      exitEvalCallBudgetSession();
      restoreBudget();
    }
  });
}

/**
 * Module top-level evaluation runs under injected-module isolation: writes to
 * shared dependency Abs graphs are snapshotted/restored in place. Before that
 * restore, isolate the module's own bindings and exported data values on the
 * written targets so exported functions/values observe the module's post-write
 * state instead of the restored baseline. Untouched graphs stay shared.
 */
function isolateModuleInjectedState(
  result: Record<string, unknown>,
  bindings: Map<string, unknown>,
  bindingWriters: ReadonlyMap<string, (v: unknown) => void>,
  bindingAccessors: readonly EvalBindingAccessor[],
  importSlotState: ImportSlotState,
): void {
  const written = currentInjectedWriteTargets();
  if (written === undefined || written.size === 0) return;
  const roots: Abs[] = [];
  const apply: Array<(v: Abs) => void> = [];
  const push = (value: unknown, write: (v: Abs) => void): void => {
    if (!isAbsLike(value)) return;
    roots.push(value);
    apply.push(write);
  };
  const slotTable = importSlotState.table;
  if (slotTable !== undefined) {
    for (const slot of slotTable.slots) {
      push(slot.last, (v) => {
        try {
          // Keep slot.last at the dependency baseline value: live-import refresh
          // compares re-read source values against it, so an unchanged source
          // does not overwrite the module's isolated post-write binding.
          slot.write(v);
        } catch {
          /* binding write-back may hit TDZ/scope boundary; keep isolated view unused */
        }
      });
    }
  }
  for (const [name, write] of bindingWriters) {
    const value = bindings.get(name);
    push(value, (v) => {
      bindings.set(name, v);
      try {
        write(v);
      } catch {
        /* binding write-back may hit scope boundary */
      }
    });
  }
  for (const accessor of bindingAccessors) {
    let value: unknown;
    try {
      value = accessor.read();
    } catch {
      continue;
    }
    push(value, (v) => {
      try {
        accessor.write(v);
      } catch {
        /* binding write-back may hit scope boundary */
      }
    });
  }
  for (const key of Object.keys(result)) {
    const desc = Object.getOwnPropertyDescriptor(result, key);
    if (desc === undefined || desc.get !== undefined || !("value" in desc)) continue;
    const value = desc.value;
    push(value, (v) => {
      try {
        Object.defineProperty(result, key, { ...desc, value: v });
      } catch {
        /* frozen / non-configurable export table: keep original slot */
      }
    });
  }
  if (roots.length === 0) return;
  const mapped = isolateValuesFromInjected(roots, written, { markClonedInjected: true });
  for (let i = 0; i < mapped.length; i++) {
    if (mapped[i] !== roots[i]) apply[i]!(mapped[i]!);
  }
}

function runTranspiledInner(
  source: string,
  opts: RunTranspiledOptions,
): Record<string, unknown> {
  runtimeAbortCheckpoint();
  const modules = opts.modules ?? {};
  // Bug 277：CJS 文件的**顶层 this** === module.exports（Node CJS 语义——
  // 包装函数以 `this = module.exports` 调用）。此前顶层 this 恒 $lit(void 0)
  // （ESM 语义）⇒ `this.x = v` 定抛 TypeError ⇒ 整个模块求值失败
  // （fail-closed unknown ⇒ L2 门禁假绿）。
  //
  // 转译器把**顶层** this（及捕获它的顶层箭头）折成 `opts.thisParam`
  // （缺省 `$lit(void 0)` = ESM 语义）；函数体内的 this 走 __this / $rawThis
  // （不受影响）。本处一律给 thisParam，再按文件口味决定该绑定的**值**：
  // - 有 CJS 面（exports/module）⇒ 绑到 exports（=== module.exports）；
  // - 纯 ESM ⇒ 绑 undefined（原生 ESM 顶层 this 就是 undefined）；
  // - 非 ESM 且无 CJS 面（Node `.js` 默认 CJS）⇒ 绑空对象（module.exports
  //   的初始形态）。
  const hasCjsExports = sourceHasCjsExports(source);
  // @nudo:replace / @nudo:as 绑定（模块级 const，在发射产物前注入）。注入名
  // 先算出——它们要并入转译避让集（见下方 userIdents）。
  const reps = opts.replacements ?? {};
  const asVals = opts.asOverrides ?? {};
  const allInject = { ...reps, ...asVals };
  const injectNames = Object.keys(allInject);
  // @nudo:mock 可遮蔽宿主内建（Bug 274：mock 遮蔽宿主全局正是意图）——mock
  // 名以模块级绑定发射（`let <名> = __nudoEnv[...]`），转译器必须按「已遮蔽」
  // 发射标识符读点（$absVal(<名>)），否则未遮蔽面的字面量折叠（$lit(...)）
  // 会让 mock 值被静默丢弃。源内已有的同名绑定由 transpileFile 自行扫描
  // （重复并入无副作用）。
  const mockedIntrinsicNames = Object.keys(opts.mocks ?? {}).filter((n) => HOST_INTRINSIC_SET.has(n));
  const mockNames = new Set(Object.keys(opts.mocks ?? {}));
  // host target：单次 parse 同时产出代码与结构元数据；import/export 在发射期
  // 直接落成 __nudoBind* / __nudoExport*，不再有文本改写阶段。mock 名由发射器
  // 绑定到 __nudoEnv 且不登记 live refresh（刷新会把 mock 冲掉，Bug 274）。
  //
  // env/mock/replace/as 注入名并入转译避让集：host 发射的内部临时名（解构
  // `_d0` / 匿名默认 `__nudoDefaultFn` …）必须避开这些模块级注入名，否则
  // 重复词法声明 ⇒ new Function SyntaxError ⇒ 整文件 fail-closed。源级同名
  // 绑定由 meta.declaredNames 的撞名跳过处理（模块级绑定优先，Bug 273 口径）。
  // 源级 strict 口径必须先于 transpile 确定（函数转译需要它决定 sloppy
  // `this` 归一 / 宿主 strict 前缀）；meta.isEsm 在编译后才可得，文本口径
  // sourceIsStrict 已覆盖 ESM 语法与 Program 指令序言。
  const sourceStrictForEmit = sourceIsStrict(source);
  const transpileOptions: TranspileOptions = {
    target: "host",
    runtimeImport: null,
    hostModuleBindingSetters: true,
    ...(opts.filename ? { filename: opts.filename } : {}),
    mockNames,
    mode: opts.mode,
    strictMode: sourceStrictForEmit,
    userIdents: new Set([
      ...injectNames,
      ...Object.keys(opts.envGlobals ?? {}),
      ...Object.keys(opts.mocks ?? {}),
    ]),
    maxLoopIters: opts.maxLoopIters,
    source,
    replacements: opts.replacementTargets,
    asOverrides: opts.asOverrideTargets,
    degradeUnsupported: opts.degradeUnsupported ?? opts.mode === "analyze",
    ...(opts.skips ? { skips: opts.skips } : {}),
    ...(opts.opaqueOverrides ? { opaqueOverrides: opts.opaqueOverrides } : {}),
    lenientGlobals: opts.lenientGlobals,
    recordPositions: opts.recordPositions,
    ...(opts.cellPrototype !== undefined ? { cellPrototype: opts.cellPrototype } : {}),
    thisParam: CJS_THIS_BIND,
    disableAsyncGen: opts.disableAsyncGen,
    disableGenLive: opts.disableGenLive,
    ...(mockedIntrinsicNames.length > 0
      ? { shadowedIntrinsics: new Set(mockedIntrinsicNames) }
      : {}),
  };
  // 宿主工具链转译钩子（如 service 的 Babel 隐式插件）：返回已编译单元时
  // 跳过 nudo 自己的 parse/emit；未注册/未命中则走原有 transpileModule。
  // `compilerFilename` 只给外部编译器定位配置；回退路径仍用原来的
  // `transpileOptions.filename`，避免改变无 Babel 配置时的 parse 模式。
  const compilerFilename = opts.compilerFilename ?? opts.filename;
  const compileOptions =
    compilerFilename !== undefined && compilerFilename !== opts.filename
      ? { ...transpileOptions, filename: compilerFilename }
      : transpileOptions;
  const moduleDependencyResolverRaw =
    opts.modules !== undefined
      ? (opts.modules as unknown as Record<PropertyKey, unknown>)[MODULE_DEPENDENCY_RESOLVER_KEY]
      : undefined;
  const resolveDependencies =
    typeof moduleDependencyResolverRaw === "function"
      ? (deps: readonly { spec: string; mode: "import" | "require" }[]): void => {
          (
            moduleDependencyResolverRaw as (
              deps: readonly { spec: string; mode: "import" | "require" }[],
              targetModules: typeof modules,
            ) => void
          )(deps, modules);
        }
      : undefined;
  const transpiled =
    compileWithExternalSourceCompiler(
      source,
      compileOptions,
      opts.rawAst,
      resolveDependencies,
    ) ?? transpileModuleCached(source, transpileOptions);
  let js = transpiled.code;
  const meta = transpiled.meta;
  // 算子名卫生（transpile/hygiene.ts）：转译产物在用户声明与运行时算子同名
  // 时把算子改成 gensym，改名表随代码以标记行传递（rt.ts 据此改 `new Function`
  // 形参名）。本函数拼进**同一宿主单元**的片段（CJS 预置 / 顶层 this 绑定 /
  // cjs 合并）也按 canonical 名写算子引用 ⇒ 必须走同一张表，否则 `$obj` /
  // `$get` / `$lit` 被改名时这些片段引用的是不存在的绑定。
  const opRenames = parseOpRenameMarker(transpiled.code);
  const opOf = (name: string): string => opRenames.get(name) ?? name;
  // 文件口味（strict 前缀 / 顶层 this 的 ESM 值）：meta.isEsm 是 AST 口径，
  // 但 meta 基于**已剥除 TS 的 AST** —— `import type` / `export type` 在剥除
  // 后不留节点，而 .ts 源码因它们**仍是模块**（strict、顶层 this === undefined）。
  // 文本口径补回这一面；JS 源与 AST 口径恒同（注释/字符串/动态 import 都排除）。
  // 旧实现的判据就是文本口径 ⇒ 这里保持行为等价（不因 .ts 类型面变成 sloppy）。
  const isEsmSource = meta.isEsm || sourceHasEsmSyntax(source);
  // 模块体 strict 口径 = 原生 **strict mode code**：ESM 面**或**源码 Program
  // 的指令序言 `"use strict"`（CJS 风格脚本首部的指令同样是 strict——块级
  // 函数声明失去 Annex B 提升、块外引用 ⇒ ReferenceError）。转译产物把源
  // 指令留在 IIFE 内部，**不会**成为 new Function 的序言 ⇒ 必须在此补发
  // 前缀，否则 CJS+指令源按 sloppy 求值（原生抛的 ReferenceError 被折叠成
  // total）。CJS 无指令 ⇒ 保持 sloppy。
  const sourceStrict = isEsmSource || sourceStrictForEmit;
  // 源里有顶层 this（函数体内的 this 不折成本绑定）⇒ 该源需要顶层 this
  // 绑定（否则模块体引用它 → ReferenceError → 整文件求值失败）。
  const usesCjsThis = meta.usesTopLevelThis;

  if (injectNames.length > 0) {
    const binds = injectNames
      .map((n) => `const ${n} = __nudoReplaces[${JSON.stringify(n)}];`)
      .join("\n");
    js = `${binds}\n${js}`;
  }

  // 导出面来自源 AST（meta）：host 产物不残留 export 语句，无需文本回收。
  // 多声明符导出（`export const a = 1, b = 2`）的静态名由源 AST 回收
  // （Bug 280）；发射面已按**真实导出**加 __nudoExport* 调用（私有顶层函数
  // 不再带）⇒ 静态名只含真实导出；私有函数名由下方 hiddenFnNames 单独建
  // 非枚举槽。
  // 静态声明导出名（多声明符全收；解构名走 explicit 面）来自源 AST。
  const staticExportNames = meta.staticExportNames;
  const dynExports: Record<string, unknown> = {};
  // ESM：显式导出（静态 decl 名 + specifier/re-export/default）恒压过
  // export *。star 只填「从未显式导出」的名；star×star 仍按源序后者覆盖。
  // 初始化即完整（host 发射的运行期 __nudoExport* 仍会并入——幂等）。
  const explicitExportNames = new Set<string>([
    ...staticExportNames,
    ...meta.explicitExportNames,
    ...(meta.hasDefault ? ["default"] : []),
  ]);
  // 私有顶层函数**不是**模块导出，但 generalize / 调用点分析仍要能按名直接
  // 调用（callTranspiledExportFull 用 own-property 查表）。它们以**非枚举**
  // 槽先进返回对象——Object.keys(run) 恒等于真正的导出面（service
  // evalExportsToModuleExports 的枚举口径），直接属性访问照常可用。
  // 真实导出名（静态 / specifier）不进私有面 ⇒ 导出槽的插入序与旧实现一致。
  // 名单只能来自源 AST（meta.topLevelFnNames）——转译产物已按真实导出发射
  // __nudoExport* 调用，用它回收会再次把二者混同。
  const topLevelFnNames = meta.topLevelFnNames;
  // Stable top-level function declarations (never reassigned) can be passed as
  // direct values in the analysis table instead of per-module lazy thunks.
  const stableFnSet =
    meta.stableFnNames.length === topLevelFnNames.length
      ? undefined
      : new Set(meta.stableFnNames);
  // 与显式导出同名的私有本地函数不建 hidden 槽（导出槽归导出值）；按名分析
  // 仍由 nudo.analysis 表读**本地绑定**（见下方 analysisSlots）。
  const hiddenFnNames = topLevelFnNames.filter(
    (n) => !explicitExportNames.has(n),
  );
  // 静态槽插入序沿用旧文本回收口径：先**全部导出函数名**（topLevelFnNames
  // 的源序），再其它静态声明名（const/let/class/var、多声明符第 2+ 名；
  // meta.staticExportNames 的源序）。meta 本身是源序，与旧口径在函数/const
  // 混排时不同——这里显式分组，键序不随 meta 实现漂移。
  const staticExportNameSet = new Set(staticExportNames);
  const staticFnNames = topLevelFnNames.filter((n) => staticExportNameSet.has(n));
  const staticFnSet = new Set(staticFnNames);
  const staticExportSlots = [
    ...staticFnNames,
    ...staticExportNames.filter((n) => !staticFnSet.has(n)),
  ];
  type ModuleExportDescriptors = {
    analysis?: Array<[string, unknown, boolean?]>;
    hidden?: Array<[string, () => unknown]>;
    static?: Array<[string, () => unknown]>;
  };
  // Build the module run table in shared runtime code instead of emitting the
  // same ~1KB export-wrapper boilerplate into every module body. The generated
  // module passes only tiny descriptors (name → local-binding thunk); this
  // keeps new Function compilation and per-module closure setup proportional to
  // the module's actual exports.
  const finalizeModule = (
    descriptors: ModuleExportDescriptors,
    cjsMerge?: unknown,
  ): Record<string, unknown> => {
    const ret: Record<string, unknown> = {};
    if (descriptors.analysis !== undefined) {
      const analysis: Record<string, () => unknown> = Object.create(null) as Record<
        string,
        () => unknown
      >;
      for (const [name, get, direct] of descriptors.analysis) {
        Object.defineProperty(analysis, name, {
          value: direct === true ? { v: get } : get,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      Object.defineProperty(ret, Symbol.for(ANALYSIS_SLOTS_KEY), {
        enumerable: false,
        configurable: true,
        value: analysis,
      });
    }
    const hidden = descriptors.hidden;
    const hasHidden = hidden !== undefined && hidden.length > 0;
    if (hasHidden) {
      for (const [name, get] of hidden!) {
        Object.defineProperty(ret, name, {
          enumerable: false,
          configurable: true,
          get,
          set: (v: unknown) => {
            delete ret[name];
            Object.defineProperty(ret, name, {
              enumerable: true,
              configurable: true,
              writable: true,
              value: v,
            });
          },
        });
      }
    }
    const slot = (name: PropertyKey, get: () => unknown): void => {
      const retByKey = ret as Record<PropertyKey, unknown>;
      if (hasHidden) delete retByKey[name];
      Object.defineProperty(ret, name, {
        enumerable: true,
        configurable: true,
        get,
        set: (v: unknown) =>
          Object.defineProperty(ret, name, {
            enumerable: true,
            configurable: true,
            writable: true,
            value: v,
          }),
      });
    };
    const staticNames =
      descriptors.static === undefined
        ? undefined
        : new Set(descriptors.static.map(([name]) => name));
    for (const key of Reflect.ownKeys(dynExports)) {
      if (typeof key === "string" && staticNames?.has(key)) continue;
      const desc = Object.getOwnPropertyDescriptor(dynExports, key);
      if (!desc || !desc.enumerable) continue;
      if (desc.get) {
        slot(key, liveExportGetter(desc.get));
      } else if (!hasHidden) {
        Object.defineProperty(ret, key, desc);
      } else {
        delete (ret as Record<PropertyKey, unknown>)[key];
        Object.defineProperty(ret, key, desc);
      }
    }
    if (cjsMerge !== undefined) Object.assign(ret, cjsMerge);
    if (descriptors.static !== undefined) {
      for (const [name, get] of descriptors.static) {
        slot(name, liveExportGetter(get));
      }
    }
    return ret;
  };
  const bindings = new Map<string, unknown>();
  const bindingWriters = new Map<string, (v: unknown) => void>();
  const bindingAccessors: EvalBindingAccessor[] = [];
  // Bug 276：模块**装载期**标志——模块体求值中为 true，模块装载完成后为
  // false（导出函数被调用时为 false）。缺失 require 的抛/不抛按此分（见
  // requireFromModules 注释）：装载期缺失 = 装载失败（引擎保持降级），
  // 调用期缺失 = 抛（原生 MODULE_NOT_FOUND ⇒ catch 臂是活代码）。
  let moduleLoading = true;
  const hostArgNames = NUDO_HOST_ARG_NAMES;
  // 本模块求值的 import 刷新面（见 bindImportSlot / ImportSlotState）
  const importSlotState: ImportSlotState = { table: undefined };
  const hostArgs = hostArgNames.map((n) => {
    if (n === "__nudoModules") return modules;
    if (n === "__nudoBindImport") {
      return (spec: string, name: string, setter?: (v: unknown) => void) =>
        bindImportSlot(
          importSlotState,
          () => readImportBinding(modules, spec, name),
          setter,
        );
    }
    if (n === "__nudoBindNamespace") {
      return (spec: string, setter?: (v: unknown) => void) =>
        bindImportSlot(importSlotState, () => readNamespaceBinding(modules, spec), setter);
    }
    if (n === "__nudoReplaces") return allInject;
    if (n === "__nudoRequire") {
      // Bug 276：缺失模块按**装载期 / 调用期**分（见 requireFromModules 注释）
      return (spec: string) => requireFromModules(modules, spec, moduleLoading);
    }
    if (n === "__nudoRequireOptional") {
      return (specs: string[]) => requireOptionalFromModules(modules, specs);
    }
    // mock 与 env 同通道绑定（service eval-run 同口径）：check/generalize
    // 的 inject.mocks 若不进自由标识符作用域，函数体调用会 ReferenceError。
    if (n === "__nudoEnv") return envTableOf(opts);
    if (n === "__nudoExport") {
      return (name: string, value: unknown) => {
        dynExports[name] = value;
        explicitExportNames.add(name);
      };
    }
    if (n === "__nudoExportLazy") {
      // ESM live binding（Bug ②）：导出槽挂 getter，读取时解析绑定当前值
      return (name: string, get: () => unknown) => {
        Object.defineProperty(dynExports, name, {
          enumerable: true,
          configurable: true,
          get,
        });
        explicitExportNames.add(name);
      };
    }
    if (n === "__nudoExportStar") {
      return (spec: string) => {
        const mod = modules?.[spec];
        if (mod && "named" in (mod as object)) {
          const namedTbl = (mod as AbsModuleExports).named;
          for (const k of Object.keys(namedTbl)) {
            if (explicitExportNames.has(k)) continue;
            // 描述符拷贝：来源 named 表的 live getter 原样传递（名集按源序
            // 当下固定——ESM star 名集是 link-time 属性）
            const d = Object.getOwnPropertyDescriptor(namedTbl, k);
            if (!d) continue;
            Object.defineProperty(
              dynExports,
              k,
              d.get
                ? { enumerable: true, configurable: true, get: d.get }
                : { enumerable: true, configurable: true, writable: true, value: d.value },
            );
          }
        }
      };
    }
    if (n === "__nudoExports") return finalizeModule;
    if (n === "__nudoLiveExport") {
      // ESM live binding 的可观察面：导出槽 getter 经 live 包装，import 绑定
      // 读取（readImportBinding）据此拿到依赖导出槽的原始读作探测读
      // （live-imports.ts 观察窗）。
      return (get: () => unknown) => liveExportGetter(get);
    }
    return rtAllBindings()[n];
  });

  // @nudo:env 全局 + @nudo:mock 绑定（与 __nudoEnv 合并表一致）。
  //
  // Bug 274：env-skip 名单（getEnvShadowSkipGlobals，「不遮蔽宿主内建」）此前作用在**合并表**上
  // ⇒ `@nudo:mock Math` / `JSON` / `Date` 被**静默丢弃**（no-op）——用户以为
  // mock 生效，实际跑的是宿主内建。口径：skip 名单**只作用于 env 全局**
  // ——mock 的值本身就是一个 Abs，没有宿主对象身份需要保全；遮蔽宿主全局
  // 正是 mock 的意图。
  //
  // let 而非 const：env 全局在原生是 globalThis 的可写属性，`process.exitCode = 1`
  // 这类成员写经 memberPath 写回链重绑根标识符（`process = $set(process, …)`）——
  // const 注入会把它变成原生 TypeError 并毒化整场求值（issue #148：
  // 返回值折 unknown + entry-may-throw）。
  const envTable = opts.envGlobals ?? {};
  const mockTable = opts.mocks ?? {};
  const envInjectNames = Object.keys(envTable).filter((k) => !getEnvShadowSkipGlobals().has(k));
  const mockInjectNames = Object.keys(mockTable);
  // 宿主纯度：本单元会写的自由标识符若是宿主全局（未注入的 `process` 等），
  // 产物里的根重绑（`process = $set(process, …)`）、循环 pack/unpack 的
  // `process = $get(…)`、fork 臂入口的 `process = $copy(…)` 都是对标识符的
  // **普通赋值** ⇒ 写进宿主 `globalThis`（宿主 `process` 被换成 Abs ⇒ CLI /
  // LSP 进程损坏）。`$rebindable` 只守成员写与 fork 归并两处；这里从源头收口：
  // 把它作为单元内 `let`（初值 = 宿主全局本身）引入 ⇒ 读不变，写只落单元局部。
  // 源自己声明了 `globalThis` 时初值表达式读不到宿主全局 ⇒ 不注入（保持旧行为）。
  // `globalThis` 自身也不注入：`let globalThis = globalThis["globalThis"]` 是 TDZ
  // 错误；对它的成员写（`globalThis.x = …`）的根重绑只是把宿主全局赋回自身。
  const occupiedAll = new Set<string>([
    ...meta.declaredNames,
    ...injectNames,
    ...envInjectNames,
    ...mockInjectNames,
  ]);
  const hostWritableNames =
    occupiedAll.has("globalThis")
      ? []
      : meta.assignedFreeNames.filter(
          (k) =>
            k !== "globalThis" &&
            !occupiedAll.has(k) &&
            !HOST_INTRINSIC_SET.has(k) &&
            isValidLetBindingName(k) &&
            k in globalThis,
        );
  const injectCandidates = [...new Set([...envInjectNames, ...mockInjectNames, ...hostWritableNames])];
  if (injectCandidates.length > 0) {
    // Bug 273：注入的 `let <名> = …` 与**模块级同名绑定**重复声明 ⇒
    // new Function SyntaxError ⇒ 整文件求值失败（fail-closed unknown ⇒
    // L2 门禁绿灯 exit 0）。口径：**模块级绑定优先**——撞名的注入跳过
    // （import 绑定的 mock 已在发射期改写为读 __nudoEnv 值，此处不再二次
    // （用户自己声明的同名顶层绑定胜出）。占用名 = 源顶层声明 / import 本地
    // 名 / CJS 前导 + 上方已拼入的 @nudo:replace / @nudo:as 注入绑定。
    const occupied = new Set<string>([
      ...meta.declaredNames,
      ...injectNames,
    ]);
    // Bug 254：**绑定名合法性**是第二道门（与撞名同族、同一个拼接点）。
    // `let <strict 保留字> = …` ⇒ new Function SyntaxError ⇒ 整文件失败
    // （fail-closed unknown + nudo:internal）。名字不可绑 ⇒ 不注入。
    const injectable = injectCandidates.filter(
      (k) => !occupied.has(k) && isValidLetBindingName(k),
    );
    if (injectable.length > 0) {
      // env / mock 名取注入表；宿主全局名取宿主对象本身（见 hostWritableNames）。
      const sourceOf = (k: string): string =>
        envInjectNames.includes(k) || mockInjectNames.includes(k) ? "__nudoEnv" : "globalThis";
      const envBinds = injectable
        .map((k) => `let ${k} = ${sourceOf(k)}[${JSON.stringify(k)}];`)
        .join("\n");
      js = `${envBinds}\n${js}`;
    }
  }

  // CJS 面：exports.X = v / module.exports 命名空间建模（此前 exports 未绑定
  // → ReferenceError → CJS 文件整体 eval-incapable）。exports = 命名空间 obj Abs
  // （$set 写槽）；module.exports 重赋值 → 单导出（default）。
  // 字符串/注释里的 exports. 不算 CJS 面。
  if (hasCjsExports) {
    // Bug 277：顶层 this === module.exports（Node CJS 语义）——本绑定与
    // exports 同一对象（$set 写槽就地改 ⇒ `this.x = v` 对 module.exports
    // 可见，与原生一致）。
    js = `let exports = ${opOf("$obj")}({});\nlet module = ${opOf("$obj")}({ exports });\nconst __nudoCjsOrig = exports;\nlet ${CJS_THIS_BIND} = exports;\n${js}`;
  } else if (usesCjsThis) {
    // 无 exports/module 面的源：顶层 this 仍按文件口味取值——纯 ESM ⇒
    // undefined（原生 ESM 顶层 this 就是 undefined ⇒ `this.x = v` 抛）；
    // 非 ESM（Node `.js` 默认 CJS）⇒ module.exports 的初始形态（空对象）
    // ⇒ `this.x = v` 不再定抛。
    js = `let ${CJS_THIS_BIND} = ${isEsmSource ? `${opOf("$lit")}(void 0)` : `${opOf("$obj")}({})`};\n${js}`;
  }

  // 动态导出（specifier/re-export/star/default）先展开，静态声明名后写。
  // 冲突语义：显式导出（静态 decl / specifier / 显式 re-export）恒压过 export *
  // （ESM 早错保证 decl/specifier 不重名，star×star 按源序后者覆盖——
  // 与 collectAbsExports 顺序口径一致）。
  const cjsMerge = hasCjsExports
    ? `(() => { const me = ${opOf("$get")}(module, "exports"); if (me !== __nudoCjsOrig && me && typeof me === "object" && "shape" in me) { return { default: me, [Symbol.for("nudo.cjsMain")]: true }; } const out = {}; if (__nudoCjsOrig && __nudoCjsOrig.shape && __nudoCjsOrig.shape.k === "obj") { for (const k of Object.keys(__nudoCjsOrig.shape.slots)) out[k] = __nudoCjsOrig.shape.slots[k].value; } return out; })()`
    : usesCjsThis
      // 只用顶层 this 的 CJS 源：顶层 this === module.exports ⇒ 其槽即导出面
      ? `(() => { const out = {}; if (${CJS_THIS_BIND} && ${CJS_THIS_BIND}.shape && ${CJS_THIS_BIND}.shape.k === "obj") { for (const k of Object.keys(${CJS_THIS_BIND}.shape.slots)) out[k] = ${CJS_THIS_BIND}.shape.slots[k].value; } return out; })()`
      : "{}";
  // ESM live binding（Bug ②）：导出表是间接引用——返回对象挂 getter：
  // - 动态导出（__nudoExportLazy 的 getter / star 拷贝的 getter）按描述符
  //   迁移（对象字面量展开会把 getter 求值成快照，liveness 断链）；
  // - 静态声明名 getter 读模块作用域当前值（`export let x` 被导出函数
  //   变异后，读取方拿到当前值而非装载完成时刻快照）。
  // 优先级与旧展开形态一致：dyn → cjs → 静态名（显式压过 star/default 合并）。
  // getter 带 converting setter：宿主侧对 run 表槽位再赋值（mock 桥替换、
  // 测试探针）首次写即降级为普通数据槽——对象保持可写，行为与旧快照面兼容。
  //
  // 分析面槽位表（Symbol，非枚举）：**所有**顶层函数本地名 → 读本地绑定的
  // thunk。与导出面解耦——同名 re-export / 别名覆盖本地名时 run[name] 是
  // 导出值，但按函数名分析（generalize / 调用点 / LSP）仍须拿本地绑定。
  // computed key 避免 `__proto__` 字面量走原型设置特例。
  const descriptorParts: string[] = [];
  const cellGetOp = opOf("$cellGet");
  const fnBindingRead = (n: string): string => {
    const cell = meta.cellExports?.get(n);
    return cell !== undefined ? `()=>${cellGetOp}(${cell})` : `()=>${n}`;
  };
  if (topLevelFnNames.length > 0) {
    descriptorParts.push(
      `analysis:[${topLevelFnNames
        .map((n) => {
          const cell = meta.cellExports?.get(n);
          if (cell !== undefined) {
            return `[${JSON.stringify(n)},${fnBindingRead(n)}]`;
          }
          return stableFnSet === undefined || stableFnSet.has(n)
            ? `[${JSON.stringify(n)},${n},true]`
            : `[${JSON.stringify(n)},()=>${n}]`;
        })
        .join(",")}]`,
    );
  }
  if (hiddenFnNames.length > 0) {
    descriptorParts.push(
      `hidden:[${hiddenFnNames
        .map((n) => `[${JSON.stringify(n)},${fnBindingRead(n)}]`)
        .join(",")}]`,
    );
  }
  if (staticExportSlots.length > 0) {
    // Phase 4 cell 原型（host target）：被 cell 化的静态声明导出绑定在产物
    // 里不再有同名局部变量，静态描述符 getter 必须经 `$cellGet(cell)` 读当前
    // 值；算子名用 opOf 做卫生避让（描述符在转译产物卫生收尾之后拼接，不会
    // 被改名表重写）。finalizeModule 的静态槽优先级保持不变。
    descriptorParts.push(
      `static:[${staticExportSlots
        .map((n) => {
          const cell = meta.cellExports?.get(n);
          return cell !== undefined
            ? `[${JSON.stringify(n)},()=>${cellGetOp}(${cell})]`
            : `[${JSON.stringify(n)},()=>${n}]`;
        })
        .join(",")}]`,
    );
  }
  const ret = cjsMerge === "{}"
    ? `return __nudoExports({${descriptorParts.join(",")}});`
    : `return __nudoExports({${descriptorParts.join(",")}}, ${cjsMerge});`;
  // Bug 116：求值引擎模块体按 ESM 语义应为 strict——此前 new Function 默认
  // sloppy：静默赋值未声明变量（原生 ESM ReferenceError）、重复参数/八进制
  // 字面量/delete 变量等 sloppy 合法面不抛、函数 this 归一 globalThis（strict
  // 应保 undefined/null）。指令前缀必须是函数体首语句（envBinds/CJS prelude
  // 之前拼入）。注：宿主面折叠不覆盖 arguments.callee 读——$arguments 是纯
  // Abs 构造，该面由 $get 的 Arguments brand 毒丸接管（C1 提交另落）。
  // 修订（benchmark 回退）：strict 只对**原生 strict 面**生效——ESM 源
  // （静态 import/export 或 import.meta）**或** Program 指令序言含
  // `"use strict"`（`sourceStrict`）；无二者的源按 Node `.js` 默认 CJS
  // （sloppy）口径。强制 strict 会让 CJS 里合法的 sloppy 语法（yargs 的
  // `arguments` 绑定/赋值等）在 new Function 编译期直接 SyntaxError
  // （"Unexpected eval or arguments in strict mode"）→ 整模块 fail-closed
  // 空导出，且求值失败不进 memo → 每次全量重转译（yargs check 5.5x）。
  // 源自身的 `"use strict"` 指令**不能**指望 transpile 保留成 new Function
  // 序言（产物是 IIFE，指令留在函数体内部）⇒ 脚本形态的 strict 也必须在此
  // 补发前缀；否则块级函数声明走 Annex B 提升（原生 ReferenceError 被折成
  // total）。
  const strictPrefix = sourceStrict ? `"use strict";\n` : "";
  // 先编译、后置写门：编译失败（SyntaxError）不得把本模块的 strictness 留在
  // 进程级写门上（上一个模块的口径要原样留给调用方）。
  const fn = compileRuntimeModuleUnit<Record<string, unknown>>(
    `${strictPrefix}${js}\n${ret}`,
    hostArgNames,
  );
  // Bug 82：源 strictness 同时送进 Abs 层写门（此前只喂宿主 `"use strict"`
  // 前缀 ⇒ 写门恒按 strict，sloppy 源不可变写被误判确定 TypeError）。
  setWriteStrict(sourceStrict);
  setEvalBindingSink(bindings, bindingWriters, bindingAccessors);
  // BUG-026：开新求值 epoch——同名类碰撞只在
  // 本 run 内判定（跨 run 重注册是常态，
  // last-wins 覆盖语义见 class-registry.ts）
  beginClassEpoch();
  try {
    // 模块初始化期标记：`$callNamed` 据此把「顶层直调依赖函数」的建模内抛按
    // 环境相关处理（身份标记在 `bindImports` / `liveExportGetter` 读取漏斗上，
    // 见 diagnostics/module-init.ts）。
    let result: Record<string, unknown>;
    // 模块体求值单独开退出作用域：顶层 try/catch 的 `$tryMark` / soft 帧 /
    // throw、loop 出口收集必须在此帧内生效。此前无作用域 ⇒ try 标记栈为空，
    // `$tryMark` 空转、注入值吸收守卫误判「用户无 try」而吞掉应进原生 catch
    // 的 NudoThrow。退出作用域在模块边界**隔离丢弃**：模块体的 loop/throw
    // exits 与 try 标记不得泄漏到调用方作用域（顶层抽象可能抛仍不中止装载、
    // 不进入口 throws）。enter/exit 仍须配对，throw 时也要收尾。
    enterModuleInit();
    try {
      result = runWithEvalRuntimeEvaluation(() =>
        runWithLoopExits(() =>
          fn(...runtimeModuleArgValues(), ...hostArgs),
        ),
      ) as Record<string, unknown>;
    } finally {
      exitModuleInit();
    }
    isolateModuleInjectedState(
      result,
      bindings,
      bindingWriters,
      bindingAccessors,
      importSlotState,
    );
    // 私有顶层函数进**绑定表**（LSP completion / collectAbsBindingsFromGraph）：
    // 它们既不在导出面（Object.keys）也不走 $recordBinding（只记录 const/let）。
    // 只补**非枚举**名——导出面同名 re-export / CJS 合并等枚举名不重复登记
    // （导出语义仍走导出槽；按名分析另走 ANALYSIS_SLOTS + preferLocal）。
    const analysis = (result as Record<PropertyKey, unknown>)[ANALYSIS_SLOTS];
    if (analysis !== null && typeof analysis === "object") {
      for (const [n, read] of Object.entries(analysis)) {
        if (Object.getOwnPropertyDescriptor(result, n)?.enumerable === true) continue;
        if (typeof read === "function") {
          bindings.set(n, (read as () => unknown)());
        } else if (read !== null && typeof read === "object" && "v" in read) {
          bindings.set(n, (read as { v: unknown }).v);
        }
      }
    }
    runBindings.set(result, bindings);
    // import 刷新 slot 表由本 run 结果强持有（模块体返回后才有稳定的持有方；
    // 见 live-imports.ts 文件头「存活口径」）
    if (importSlotState.table !== undefined) holdImportSlots(result, importSlotState.table);
    // Bug 82：把本模块 strictness 记在导出表上（非枚举 Symbol）——
    // callTranspiledExportFull 调用导出函数体时据此恢复写门口径。
    try {
      Object.defineProperty(result, WRITE_STRICT_META, { value: sourceStrict });
    } catch {
      /* 冻结 / Proxy 导出表：调用侧回落到当前全局口径 */
    }
    // 局部降级记录：随导出表（WeakMap）供 check / L2 / analyzer 归因；
    // 不改导出面可枚举键（Object.keys 契约不变）。
    const degraded = meta.unsupportedRecords;
    if (degraded !== undefined && degraded.length > 0) {
      unsupportedRecordsByExports.set(result, degraded);
    }
    return result;
  } finally {
    // 模块装载完成 ⇒ 之后的 require 缺失按**调用期**语义抛（Bug 276）
    moduleLoading = false;
    // 本模块的导出表就此定型（环内先求值的一侧绑定到的占位表现已回填）
    noteModuleLoad();
    setEvalBindingSink(null);
    // 每次求值出口排空微队列：模块级 Promise.then 不得窜到后续文件的调用窗口
    drainPromiseMicros();
    // BUG-026：同名类碰撞观测——裸名键注册表消歧
    // 失败（不同形 spec 同名注册）排进回落观测面，
    // 不再静默 clobber（查找侧无法消歧：brand 名
    // 即查找键；同形重注册是重评估语义，不在面）
    noteDrainedClassCollisions();
  }
}

/** BUG-026/G3：排空同名类碰撞缓冲进回落观测面。run 顶层出口与
 *  入口调用出口（callTranspiledExportFull）共用——碰撞记录不得
 *  滞留缓冲到下一个无关宿主入口（NudoUnsupportedError 无 path/loc，
 *  滞留即误归属错文件；进程内再无 run 则永不现）。 */
function noteDrainedClassCollisions(): void {
  for (const c of drainClassCollisions()) {
    noteEvalFallback(
      new NudoUnsupportedError(
        "class-collision",
        undefined,
        `class '${c.name}' registered again with a different shape (${c.previous} -> ${c.next}); name-keyed lookup may resolve to either definition`,
      ),
    );
  }
}


/** 表达式级求值（scan 的 case 字面量实参等静态求值面）：编译单表达式经
 *  eval 运行时执行。bindings：表达式自由标识符 → Abs（调用方按绑定表注入）。
 *  编译失败抛错（调用方按需 catch）。 */
export function evalExprAbs(
  expr: import("@babel/types").Expression,
  bindings: Record<string, Abs> = {},
): Abs {
  // 宿主内建（undefined/NaN/Infinity）遮蔽判定 = **声明扫描 ∪ 注入名**：
  // - bindings 以编译单元形参注入 ⇒ 同名宿主内建被**遮蔽**：转译必须发标识符
  //   读点（$absVal）而不是字面量折叠，否则注入值被静默丢弃；
  // - 表达式**内部**的声明（形参名 undefined / let / const / var / catch 参数）
  //   同样遮蔽——此前只按 bindings 键判定 ⇒ 表达式体内的 undefined 仍折
  //   $lit(void 0)（原生读的是形参/局部绑定）。
  // 判据见 helpers.ts 的 shadowedIntrinsicsOf（声明扫描 ∪ extra 名）。
  // 同一份键也是本宿主单元的**形参**（compileRuntimeUnit 的 extraNames）⇒
  // 必须进算子名卫生的词形面（userIdents）：键与运行时算子同名（`$add` /
  // `$get` …）时是重复形参（strict 下 SyntaxError），卫生通道据此给算子走
  // gensym（transpile/hygiene.ts）。
  const bindingNames = new Set(Object.keys(bindings));
  const shadowedIntrinsics = shadowedIntrinsicsOf(expr, bindingNames);
  const src = transpileExpression(
    expr,
    shadowedIntrinsics ? { shadowedIntrinsics, userIdents: bindingNames } : { userIdents: bindingNames },
  );
  // 运行时符号由 compileRuntimeUnit 以形参注入 ⇒ 单元不拼运行时 import 行
  // （宿主编译单元一律无 import/export 语句）。
  // 算子卫生改名标记行必须落在编译单元的**行首**（parseOpRenameMarker 按 `^`
  // 匹配）：表达式产物把标记写在首行，这里提到 `return (` 之前——留在括号里
  // 则形参名不改 ⇒ 与同名绑定键重复形参（strict 下 SyntaxError）。
  const { marker: opRenameMarker, rest: exprCode } = splitOpRenameMarker(src);
  // Bug 116：case 实参等单表达式面同模块体 ESM 语义——strict 前缀
  const js = opRenameMarker
    ? [`"use strict";`, opRenameMarker, `return (${exprCode});`].join("\n")
    : [`"use strict";`, `return (${src});`].join("\n");
  const factory = compileRuntimeUnit<Abs>(js, Object.keys(bindings));
  return runWithEvalRuntimeEvaluation(() =>
    factory(...runtimeArgValues(), ...Object.values(bindings)),
  );
}

/** B 单一入口：runTranspiled + 类型化回落观测。
 * unsupported:*（能力边界）/ internal（B 缺陷）都记录到收集器；
 * 返回 undefined 表示调用方应走解释路径。
 */
/** run 表是否来自 CJS `module.exports = X` 重赋值形态（供桥接层标 cjsMain）。 */
export function isCjsMainRun(run: Record<string, unknown>): boolean {
  return Boolean((run as Record<PropertyKey, unknown>)[Symbol.for("nudo.cjsMain")]);
}

export function tryRunTranspiled(
  source: string,
  opts: RunTranspiledOptions = {},
): Record<string, unknown> | undefined {
  try {
    return runTranspiled(source, opts);
  } catch (e) {
    // **模块装载期**失败 ⇒ 该模块导出全丢 ⇒ 闸门无法裁决该文件（fail-closed）。
    // 依赖侧有回落来源时调用方置 loadFailureFatal=false：失败仍计数、可观测，
    // 但由调用方决定整文件是否失败（见 RunTranspiledOptions.loadFailureFatal）。
    noteEvalFallback(e, "module", { loadFailure: opts.loadFailureFatal !== false });
    return undefined;
  }
}

/**
 * tryRunTranspiled 的**详细形态**：回落原因随失败一起返回。
 *
 * Bug 380：转译器拒绝构造 ⇒ tryRunTranspiled 返回 undefined ⇒ L2 证据面
 * （check-may-throw.ts）把「**没分析出** may-throw」与「**分析出没有**
 * may-throw」当成同一件事 ⇒ 门禁由红转绿。失败原因必须**可观测**，
 * 调用方才能 fail-closed（把「不可判定」显式交给门禁）。
 *
 * 不进 exec/index.ts 的公开面（模块内可见即可；公开面零新增）。
 */
export type TranspileAttempt = {
  /** 成功时的 run 表（导出槽 → 值） */
  run?: Record<string, unknown>;
  /** 失败时的回落原因（unsupported:* / module-throw / internal） */
  fallback?: EvalFallback;
};

export function tryRunTranspiledDetailed(
  source: string,
  opts: RunTranspiledOptions = {},
): TranspileAttempt {
  try {
    return { run: runTranspiled(source, opts) };
  } catch (e) {
    // **模块装载期**失败 ⇒ 导出全丢 ⇒ 闸门无法裁决该文件（fail-closed；依赖侧
    // 有回落来源时 loadFailureFatal=false，见 RunTranspiledOptions）
    const loadFailure = opts.loadFailureFatal !== false;
    noteEvalFallback(e, "module", { loadFailure });
    return {
      fallback: {
        ...evalFallbackOf(e, "module"),
        gateFatal: gateFatalOf(e, "module", loadFailure),
      },
    };
  }
}

export type TranspiledCallResult = {
  result: Abs;
  /** 非 never 表示函数可能 throw 该类型 */
  throws: Abs;
};

export function isAbsVal(v: unknown): v is Abs {
  // 判定面单源：与 exec 域全部内联判定同走 isAbsLike（含 conf 检查——
  // 宿主对象恰好带 shape 属性时不误判 Abs）
  return isAbsLike(v);
}

/** 调用 runTranspiled 导出（捕获 $throw）。opts.phi：入口 Φ 种子
 *  （instantiate/symbolic 的约束入口——eval 侧路径条件收窄）。
 *  opts.shareArgs：evaluator 内部桥（跨模块 import / mock 文件桥，
 *  callTranspiledExportApply）传引用——被调方对容器实参的变异必须对
 *  caller 帧可见（与同文件闭包调用同语义）；宿主重放（case/记录/LSP）
 *  不传，保持 D1 防御副本。
 *  opts.preferLocal：**分析面**语义——按源码本地函数名解析
 *  （nudo.analysis 表优先）。默认 false = 导出语义（callTranspiledExportApply
 *  跨模块导出桥必须走导出槽；同名 re-export / CJS 合并值不得被本地函数顶替）。
 *  嵌套进入（导出桥 apply）继承外层预算；仅最外层宿主入口重置。
 *  #152 assume 前提不设选项位：播种统一走 withAssumePremises 动态域
 *  包裹（check.ts 的 runSeeded extent），单一机制无第二路径。 */
export function callTranspiledExportFull(
  exports: Record<string, unknown>,
  name: string,
  args: Abs[],
  opts?: {
    phi?: Phi;
    shareArgs?: boolean;
    preferLocal?: boolean;
    thisArg?: Abs;
    runtimeBudget?: EvalRuntimeBudget;
    cancelSignal?: EvalCancelSignalLike;
  },
): TranspiledCallResult {
  // 跨模块导出入口 = 唯一能变异模块状态的通道（见 live-imports.ts 纪元说明）。
  // 入口先记一次（入口刷新对齐被调方的 import 绑定），返回后再记一次：
  // 本次调用期间发生的模块级变异要由**调用方**出口的 refresh 重读进绑定。
  noteModuleEntry();
  try {
    // collector 作用域（幂等）：同 runTranspiled——最外层宿主入口开新
    // EvalStore，嵌套（同一次分析内的逐导出调用 / 导出桥）复用外层。
    // 作用域必须先于注入隔离：observeInjectedWrite 在写入时解析当前 store
    // 的 injectedSnapshots，隔离状态不能落到外层/fallback store。
    return runWithCollectorScopeSync(() => {
      const restoreBudget = installEvalRuntimeBudget(opts?.runtimeBudget, opts?.cancelSignal);
      try {
        return runWithInjectedModuleIsolation(() => {
          let result = callTranspiledExportFullBody(exports, name, args, opts);
          // Result may alias the injected module graph that will be restored at
          // session end: copy it while the post-analysis (possibly joined) state
          // is visible so return values keep this call's state without mutating
          // the shared baseline.
          if (isAbsLike(result.result)) {
            const written = currentInjectedWriteTargets();
            if (written === undefined || written.size > 0) {
              const isolated = isolateResultFromInjected(result.result, written);
              if (isolated !== result.result) result = { ...result, result: isolated };
            }
          }
          return result;
        });
      } finally {
        restoreBudget();
      }
    });
  } finally {
    noteModuleEntry();
  }
}

function callTranspiledExportFullBody(
  exports: Record<string, unknown>,
  name: string,
  args: Abs[],
  opts?: { phi?: Phi; shareArgs?: boolean; preferLocal?: boolean; thisArg?: Abs },
): TranspiledCallResult {
  // Bug 82：按导出表所属模块恢复写门 strictness（跨模块导出桥取对侧
  // 口径）；元数据缺失则保持当前全局值，不改变既有行为。
  const metaStrict = (exports as Record<PropertyKey, unknown>)[WRITE_STRICT_META];
  const strict = typeof metaStrict === "boolean" ? metaStrict : isWriteStrict();
  // collector 作用域（幂等）：同 runTranspiled——最外层宿主入口开 store，
  // 嵌套（同一次分析内的逐导出调用 / 导出桥）复用外层。
  return runWithWriteStrict(strict, () => runWithCollectorScopeSync(() => {
    enterEvalCallBudgetSession();
    // G3（BUG-026 epoch 作用域）：入口调用阶段自成求值单元——函数体内
    // 块级同名类正是在此注册（不在 runTranspiled 顶层）。开新 epoch：
    // ① 缓存命中（tryRunEval 不重跑 run）后的重执行不得与无关文件
    // 刚完成 fresh run 的同名类共享陈旧 epoch（跨文件同名类按设计走
    // last-wins 静默）；② 出口排水使碰撞在本次分析即可观测，不再滞留
    // 缓冲误归属到下一个无关 run。last-wins 解析语义不变（观测面修复）。
    beginClassEpoch();
    try {
      // Bug 456：调用**入口**刷新 ESM live import 绑定。此前只在 $call 出口
      // 刷新（调用返回后重读依赖当前导出值）⇒ 被调方在**本次调用内**读到的
      // import 绑定是上一次调用留下的旧值。ESM import 环（a ⇄ b）里先求值的
      // 一侧绑定到 unknown（对侧尚未求值），于是环内第一次调用恒得 unknown，
      // 第二次才开始正确——同一导出按调用次序给出不同结果（原生恒定值）。
      // 入口刷新 = 被调方读绑定前先对齐到依赖当前导出值（ESM live binding
      // 语义）。refresh 闭包纯读不发起新调用（无重入）；注册表空时零开销。
      refreshLiveImports();
      const result = callTranspiledExportFullInner(exports, name, args, opts);
      // A1 步骤 3：求值收口排空未消费的延迟体 ⇒ 既有 eager 值面契约与
      // service 侧 dts 纯投影面的元素域都不退化（消费点已触发者幂等）。
      if (isEvalRuntimeAborted()) {
        withEvalRuntimeAbortSuppressed(() => drainPendingGens());
      } else {
        drainPendingGens();
      }
      return result;
    } finally {
      exitEvalCallBudgetSession();
      noteDrainedClassCollisions();
    }
  }));
}

/**
 * 调用目标解析。默认 = **导出语义**：`exports[name]`（own-property；含
 * 无同名导出冲突时的私有 hidden 槽）。`preferLocal` = **分析面语义**：
 * 先查 nudo.analysis 表（源码本地绑定），再回落导出槽。
 *
 * run 表的字符串键是导出面——同名 re-export / CJS 合并会覆盖私有本地函数名。
 * 按函数名分析（generalize / 调用点 / LSP replay）必须显式 preferLocal；
 * 导出桥（callTranspiledExportApply）必须保持默认，否则跨模块 import 的
 * 被调方会被同名的本地私有函数顶替。
 */
function callTargetOf(
  exports: Record<string, unknown>,
  name: string,
  preferLocal: boolean,
): unknown {
  if (preferLocal) {
    const analysis = (exports as Record<PropertyKey, unknown>)[ANALYSIS_SLOTS];
    if (analysis !== null && typeof analysis === "object") {
      // The analysis slot table is created with a null prototype and only
      // contains own slots, so a direct lookup is safe (no inherited hit).
      const read = (analysis as Record<string, unknown>)[name];
      if (read !== undefined) {
        // 稳定函数直接值（`{ v }`）或可变绑定 thunk（读本地绑定，保持 live 语义）
        if (typeof read === "function") return (read as () => unknown)();
        if (read !== null && typeof read === "object" && "v" in read) {
          return (read as { v: unknown }).v;
        }
        return read;
      }
    }
  }
  // own-property：name 为 toString/constructor 等 Object.prototype 成员且模块
  // 无同名自有导出时，裸读会把原型方法当导出调用（constructor 曾原样返回实参）
  return Object.hasOwn(exports, name) ? exports[name] : undefined;
}

/**
 * 导出调用入口的**异常边界**：目标解析（导出槽 getter / 分析面 thunk 读模块
 * 绑定）、对象方法宿主扫描（`Object.values(exports)` 逐槽读 getter）、实参
 * 收形（asAbsVal / $copy）与结果后处理都在被守护的 invoke **之外**——这里的
 * 宿主异常（生成码里的未绑定引用、Abs 结构不合约…）属于**引擎边界**：既不是
 * 用户程序抛（没有用户语义在执行），也不是「原生必抛」。此前裸逃逸出
 * callTranspiledExportFull，越过 checkSource 的诊断收口（裸异常 + 会话态
 * 悬挂）。统一按引擎回落结算：noteEvalFallback（origin engine ⇒ internal +
 * gateFatal）+ result=unknown（不谎称 never）+ throws=载荷。
 *
 * 结算在新一帧 `runWithLoopExits` 里做：入口若已记下 loop/throw exit，由本帧
 * 结清，不得留到调用方那一帧（`$call` 导出桥内调用时就是被调方自己的帧）。
 * 正常路径只有一层 try（无帧开销）。
 */
function callTranspiledExportFullInner(
  exports: Record<string, unknown>,
  name: string,
  args: Abs[],
  opts?: { phi?: Phi; shareArgs?: boolean; preferLocal?: boolean; thisArg?: Abs },
): TranspiledCallResult {
  try {
    runtimeAbortCheckpoint();
    const out = runWithEvalRuntimeEvaluation(() => resolveExportCall(exports, name, args, opts));
    runtimeAbortCheckpoint();
    return out;
  } catch (e) {
    return runWithLoopExits(() => exportCallFailure(e, EXPORT_CALL_BOUNDARY_POLICY));
  }
}

const EXPORT_CALL_BOUNDARY_POLICY: ExportCallPolicy = {
  referenceErrorIsFallback: true,
  fallbackOrigin: "engine",
};

/**
 * 导出调用实参收形（宿主重放 D1 防御副本 / evaluator 内部桥 shareArgs 传引用）。
 * - shareArgs 直接透传 Abs 引用（跨模块 import 写回语义）；
 * - 宿主重放按一次调用共享身份图 memo 深拷贝，`f(obj, obj)` 保持别名；
 * - 叶子实参不可变、`asAbsVal` 收形不需要深拷贝 ⇒ 不分配 WeakMap/不调 $copy
 *   （空参数/纯字面量调用零分配；ABS-17 arg-copy 热点）。
 */
function shapeExportCallArgs(
  args: Abs[],
  shareArgs: boolean | undefined,
): Abs[] {
  if (shareArgs) {
    return args.map((a) => (isAbsLike(a) ? (a as Abs) : asAbsVal(a)));
  }
  let copyMemo: WeakMap<object, Abs> | undefined;
  return args.map((a) => {
    if (!isAbsLike(a)) return asAbsVal(a);
    const k = a.shape.k;
    if (k === "prim" || k === "never" || k === "any" || k === "unknown") return a;
    return $copy(a, copyMemo ??= new WeakMap<object, Abs>());
  });
}

function resolveExportCall(
  exports: Record<string, unknown>,
  name: string,
  args: Abs[],
  opts?: { phi?: Phi; shareArgs?: boolean; preferLocal?: boolean; thisArg?: Abs },
): TranspiledCallResult {
  const fn = callTargetOf(exports, name, opts?.preferLocal === true);
  // BUG-108：ESM 导出的**对象字面量方法**（含 spread 来源）在入口表里是裸键
  // 名（`api.bad` ⇒ `bad`），但运行时不在顶层导出槽 ⇒ callTargetOf 落空 ⇒
  // L2 throws 求值看不到方法体（`bad() => unknown`，必抛方法判绿）。按导出的
  // 对象值找同名自有 fn 槽，以**接收者绑定**调用；多个宿主按 union 合并
  // （入口名已按裸键折叠，任一宿主的抛域都算该入口的义务）。
  let memberReceivers: Abs[] | undefined;
  if (fn === undefined && !name.includes(".")) {
    for (const v of Object.values(exports)) {
      if (!isAbsVal(v) || (v as Abs).shape.k !== "obj") continue;
      const slot = (v as Abs & { shape: { slots: Record<string, { value: Abs }> } }).shape.slots[name];
      if (slot !== undefined && slot.value.shape.k === "fn") (memberReceivers ??= []).push(v as Abs);
    }
  }
  if (typeof fn === "function") {
    // 宿主裸值（raw string/array/number…）先经 asAbsVal 收成 Abs（与 $fork
    // 对缺参/宿主裸值同口径）：否则裸值流进代数算子（$not/$forOf/…）读
    // .shape.k 直接 TypeError，被记成 internal 回落 + throws TypeError
    // （症状 B：raw 数组实参 → `Cannot read properties of undefined
    // (reading 'k')`）。raw 字面量收成 exact lit，具体实参照常精确求值。
    // D1：宿主重放（case/记录/LSP）用副本——mutator 不得把入参态污染回
    // 调用方/记录。evaluator 内部桥（shareArgs，跨模块 import 调用）传
    // 引用：JS 引用语义下被调方变异必须写回 caller 帧（h.n = v 后 caller
    // 读 h.n 得 v，back === h 折 true）——复制会让 caller 绑定读到 stale
    // 值（假 exact），与同文件闭包调用（直达、无副本）语义分叉。
    // 一次调用内共用身份图 memo：`f(obj, obj)` 的两个实参必须映射到同一个
    // 副本（原生别名语义）；自引用实参也不能让快照栈溢出。
    const callArgs = shapeExportCallArgs(args, opts?.shareArgs);
    // 宿主函数（无源码可分析）⇒ 回落记 internal（DEC-006 canary）
    return runExportCallGuarded(() => {
      const invoke = () =>
        callWithNewTargetReset(
          fn as (...a: unknown[]) => unknown,
          opts?.thisArg,
          callArgs,
        );
      return opts?.phi ? withExecPhi(opts.phi, invoke) : invoke();
    }, { fallbackOrigin: "host" });
  }
  if (fn === undefined && memberReceivers !== undefined && memberReceivers.length > 0) {
    // 别名保真：`o.m(obj, obj)` 的两个实参必须映射到同一个副本（与上方
    // 宿主导出分支共用同一 shapeExportCallArgs 口径）。
    const callArgs = shapeExportCallArgs(args, opts?.shareArgs);
    const results = memberReceivers.map((recv) =>
      runExportCallGuarded(() => {
        const invoke = () => $invoke(recv, name, callArgs);
        return opts?.phi ? withExecPhi(opts.phi, invoke) : invoke();
      }, { fallbackOrigin: "module" }),
    );
    if (results.length === 1) return results[0]!;
    return {
      result: results.reduce((acc, r) => joinAbs(acc, r.result), never),
      throws: results.reduce((acc, r) => joinAbs(acc, r.throws), never),
    };
  }
  if (isAbsVal(fn)) {
    // export const f = (x) => …：导出值是一等 fn Abs —— 按调用语义 apply
    if (fn.shape.k === "fn") {
      // 回落来源（BUG-073 的标签分界）：**宿主实现的 apply 钩子**（mock /
      // 桥接 / 宿主内建）⇒ 引擎看不见其源码 ⇒ 回落记 internal（DEC-006
      // canary）；**编译体**（用户源码转译出来的 body）⇒ 用户代码 ⇒ 其
      // 原生异常按 BUG-073 归 module-throw（不是引擎缺陷）。
      const impl = getFnImpl(fn);
      const fallbackOrigin: EvalFallbackOrigin = impl?.apply ? "host" : "module";
      // 编译体 apply 钩子把 thisArg 送进宿主 this（$rawThis 承接）；缺省
      // undefined ≡ 旧行为（strict 直接调用的 this 也是 undefined）。
      // BUG-1071：此前只在宿主函数分支传 thisArg ⇒ `export const f =
      // function(this: Area){ return this.area() }` 的一等 fn Abs 出口
      // 丢掉接收者 ⇒ 体内 `this` 折 undefined ⇒ 假 entry-may-throw。
      return runExportCallGuarded(() => $call(fn, args, opts?.thisArg), {
        // 观测结果回填 fn.returnType 槽（与类方法槽同口径，展示用
        // 不回写分析）——arity-only fn Abs 调用后携带真实返回
        onNormal: (r) => refineFnReturnType(fn, r),
        // $call 内冒出的原生 ReferenceError（编译体自由名）属引擎回落面：
        // 保持 noteEvalFallback + fail-closed unknown，不走 JS 导出分支的
        // 「原生必抛」TDZ 路由（throws 面两路一致，结果面为既有差异）。
        referenceErrorIsFallback: true,
        fallbackOrigin,
      });
    }
    drainPromiseMicros();
    return { result: fn, throws: never };
  }
  drainPromiseMicros();
  return { result: unknown, throws: never };
}

/**
 * 导出调用的**单一**调用/退出/异常骨架（JS 函数导出与一等 fn Abs 导出共用）。
 *
 * 契约（两个导出分支不得各自长回一份）：
 * - `runWithLoopExits` 框住 invoke + catch：invoke 期间记入的 loop/throw exits
 *   与正常出口 / 异常出口在同一作用域内 join；
 * - 正常返回：先 `drainPromiseMicros()`（同步返回值算完后跑 then/catch 回调），
 *   再经 asAbsVal 收形（宿主裸值 → Abs），`joinControlExits` join 早退 exits，
 *   最后 `onNormal(joined.result)`（Abs fn 分支的 returnType 观测回填）；
 * - 异常出口统一走 {@link exportCallFailure}（`policy` 决定 ReferenceError
 *   的归类与回落来源）。
 */
function runExportCallGuarded(
  invoke: () => unknown,
  opts?: ExportCallPolicy & {
    /** 正常出口 join 后、返回前（Abs fn 分支的 fn.returnType 观测回填） */
    onNormal?: (r: Abs) => void;
  },
): TranspiledCallResult {
  return runWithLoopExits(() => {
    try {
      const r = invoke();
      // 微任务（then/catch 回调）在同步返回值算完后才跑
      drainPromiseMicros();
      // An abort sentinel swallowed by a microtask/async helper must still fail
      // the export boundary conservatively (state.tripped stays set).
      runtimeAbortCheckpoint();
      // Bug 26：宿主裸值（裸全局标识符 return parseInt 等）先经 asAbsVal
      // 收成 Abs（与调用入参同口径）——宿主函数折一等 fn Abs，裸
      // 原始值折字面量，不再弃成 unknown
      const joined = joinControlExits(isAbsVal(r) ? r : asAbsVal(r));
      opts?.onNormal?.(joined.result);
      return joined;
    } catch (e) {
      return exportCallFailure(e, opts);
    }
  });
}

/** 导出调用异常策略（{@link exportCallFailure}）。 */
type ExportCallPolicy = {
  /** 原生 ReferenceError 按引擎回落处理（noteEvalFallback + unknown），而非
   *  JS 导出分支的「原生必抛」never */
  referenceErrorIsFallback?: boolean;
  /** 回落来源（默认 module = transpiled 用户代码；host = 宿主函数边界；
   *  engine = 引擎边界） */
  fallbackOrigin?: EvalFallbackOrigin;
};

/**
 * 导出调用的**单一**异常结算（JS 函数导出 / 一等 fn Abs 导出 / 入口边界
 * 共用——不得各自长回一份）：
 * - `NudoReturn` → 返回值（与 exits join）；`NudoThrow` → result=never + throws=载荷；
 * - 原生 ReferenceError → result=never + throws=ReferenceError（`referenceErrorIsFallback`
 *   时按引擎回落处理：见选项）；
 * - 其余原生异常 → `noteEvalFallback(e)`（D6-A canary，不静默吞）+ result=unknown
 *   （fail-closed，不谎称 never）+ throws=throwPayloadOf(e)。
 *
 * 每个出口都先排空微队列（与旧两份骨架逐路径一致）。调用方负责提供
 * loop/throw exit 的作用域帧（`runWithLoopExits`）——本函数结算时会 take。
 */
function exportCallFailure(e: unknown, policy?: ExportCallPolicy): TranspiledCallResult {
  drainPromiseMicros();
  // Runtime budget / cooperative cancellation: return conservative unknown,
  // never claim exact and never let the sentinel escape the export boundary.
  if (isEvalRuntimeAbort(e)) {
    latchEvalRuntimeAbort();
    return withEvalRuntimeAbortSuppressed(() => {
      noteEvalFallback(e, policy?.fallbackOrigin);
      return {
        result: joinLoopExits(evalTruncatedAbs()),
        throws: joinThrowExits(unknown),
      };
    });
  }
  // C2.1：循环体 $loopReturn → 函数返回值（与 exits join）
  if (isNudoReturn(e)) {
    return joinControlExits(e.absValue);
  }
  if (isNudoThrow(e)) {
    // 全臂 throw：兄弟 throw 已在 throwExits；与早退 exits 一并考虑
    const result = joinLoopExits(never);
    const throws = joinThrowExits(e.absValue);
    return { result, throws };
  }
  // 原生 ReferenceError：class TDZ / 未声明引用——原生必抛，记入 throws
  if (!policy?.referenceErrorIsFallback && e instanceof ReferenceError) {
    return {
      result: joinLoopExits(never),
      throws: joinThrowExits(errorTypeAbs("ReferenceError")),
    };
  }
  // 其余原生异常（TypeError/RangeError/栈溢出/引擎缺陷…）也必须进 throws 域：
  // 折成「… + throws=never」会假报「保证不抛」（L2 entry-may-throw 假阴性）。
  // result 保持 fail-closed unknown（不谎称 never）。
  // D6-A canary：与 tryRunTranspiled 同口径记回落（不静默吞）。
  noteEvalFallback(e, policy?.fallbackOrigin);
  return {
    result: joinLoopExits(unknown),
    throws: joinThrowExits(throwPayloadOf(e)),
  };
}

function joinLoopExits(normal: Abs): Abs {
  const exits = takeLoopExits();
  if (exits.length === 0) return normal;
  return exits.reduce((acc, x) => joinAbs(acc, x), normal);
}

function joinThrowExits(base: Abs | undefined): Abs {
  const exits = takeThrowExits();
  let t = base;
  // 逐个合并共享同一份去重键缓存：每个载荷的键只算一次（出口多时不再逐轮重算）
  const keyCache = exits.length > 1 ? new Map<Abs, string>() : undefined;
  for (const x of exits) t = t ? joinAbs(t, x, keyCache) : x;
  return t ?? never;
}

function joinControlExits(normal: Abs): { result: Abs; throws: Abs } {
  return { result: joinLoopExits(normal), throws: joinThrowExits(undefined) };
}

/** 调用 runTranspiled 导出（仅结果） */
export function callTranspiledExport(
  exports: Record<string, unknown>,
  name: string,
  args: Abs[],
): Abs {
  return callTranspiledExportFull(exports, name, args).result;
}

/**
 * 包装 runTranspiled 导出为 Abs apply 钩子——throws 面经返回值通道强制保留
 * （H1 / DESIGN-003）。这是包装 `callTranspiledExportFull` 的**唯一入口**：
 * 返回 AbsApplyResult（`{abs, throws}`），$call 统一路由 throws。
 * 手拆 `.result` 会静默丢 throws 面（BUG-006 根因）。
 *
 * 桥是 evaluator 内部调用（caller 帧 → 跨模块 import）：实参传引用
 * （shareArgs），被调方 mutator 写回 caller 绑定——与同文件闭包调用同语义；
 * 宿主重放不走此工厂，保持 D1 防御副本。
 *
 * `exports` 可传惰性 getter（互递归模块桥：导出表在桥创建后才赋值）。
 *
 * **不传 preferLocal**：跨模块 import 桥必须调用**导出值**（同名 re-export /
 * CJS 合并不得被本地私有函数顶替）；按名分析由调用方显式 preferLocal。
 */
export function callTranspiledExportApply(
  exports: Record<string, unknown> | (() => Record<string, unknown>),
  name: string,
): (args: Abs[], thisVal?: Abs) => AbsApplyResult {
  const resolve = typeof exports === "function" ? exports : () => exports;
  return (args: Abs[]) => {
    const full = callTranspiledExportFull(resolve(), name, args, { shareArgs: true });
    return makeAbsApplyResult(full.result, full.throws);
  };
}

/**
 * uncached 路径的模块图组装：dep 内容指纹（computeFnDepSegment）、
 * composeEvalModules + tryRunEval 整文件求值（assembleModuleGraph）与
 * eval 静态诊断（pushEvalStaticDiagnostics）。
 * 自 analyzer-orchestrate-uncached.ts 机械拆出；语义未改。
 */
import {
  DIAG,
  loadModuleDepsFingerprint,
  hashSource,
  setModuleInitThrowCollector,
  type EvalMemberDiag,
  type ModuleInitCallThrow,
} from "@nudojs/core/internal";
import type { FileDirective } from "@nudojs/parser";
import {
  composeEvalModules,
  tryRunEval,
  runWithRootLoadFailureSink,
  type RootEvalFailure,
  collectEnvGlobals,
  type ComposedEvalModules,
  type EvalRunResult,
} from "./eval-run.ts";
import { collectEvalDiagnostics } from "./eval-diagnostics.ts";
import { mockSeedsToAbsMocks, type AbsMockSeeds } from "./mock-abs.ts";
import { defaultLoadModule } from "./load-module.ts";
import {
  buildAbsImportLocalMap,
  callRecordFromAbsCall,
} from "./analyzer-abs-eval.ts";
import type { AnalyzeLoadModule, Diagnostic } from "./analyzer-types.ts";
import type { CallRecord } from "./evaluator/call-record.ts";

/** 模块图组装上报的加载问题（cycle / depth / missing / …） */
export type ModuleGraphIssues = Array<{
  kind:
    | "cycle"
    | "depth"
    | "missing"
    | "missing-export"
    | "exports-unresolved"
    | "unreadable"
    | "json-invalid";
  label: string;
  reason: string;
}>;

export type ModuleGraphResult = {
  /** 求值引擎成功宿主本文件（tryRunEval 非 undefined）——主流程分档用（调用记录来源 / nodeTypeMap 是否静态兜底） */
  evalHosted: boolean;
  /** eval 顶层 $callNamed 记录（call@ 合成的唯一来源——单引擎无第二采集路径） */
  evalTopCallRecords: CallRecord[];
  /**
   * 整文件根求值结果（仅 evalHosted 时非 undefined）：调用方复用同一份原始
   * run（`exports`/`modules`）做顶层绑定投影，不再二次 transpile 根模块。
   */
  evalRun?: EvalRunResult;
};

/**
 * mock-module **重复声明**族 message 的固定前缀。
 *
 * `mock-module.ts` 造重复声明错误时 message 以此开头
 * （`Duplicate @nudo:mock-module directive for "…" — …`）。
 * `composeEvalModules` 只把 **message** 带出来（`FromMockError.code` 在那一层被丢掉）
 * ⇒ 最终诊断的**码**在本模块按前缀还原（见 {@link mockModuleErrorCode}）。
 */
const MOCK_MODULE_DUPLICATE_PREFIX = "Duplicate @nudo:mock-module directive";

/**
 * mock-module 错误 message → 诊断**码**（码归因）。
 *
 * 两族（与 `mock-module.ts` 的错误分类一一对应）：
 * - **重复声明**（同一 specifier 被声明两次）⇒ `nudo:mock-invalid`
 *   （指令写法有歧义 ⇒ warning；导出表取并集 ⇒ 分析仍然 sound）；
 * - **装载失败 / 点名缺失**（mock 文件缺失、依赖解析失败、mock 没有导出那个名字）
 *   ⇒ `nudo:module-missing`（fail-closed ⇒ error）。
 *
 * 前缀不命中 ⇒ 落 `nudo:module-missing`（与改前口径一致 ⇒ 保守）。
 */
function mockModuleErrorCode(message: string): string {
  return message.startsWith(MOCK_MODULE_DUPLICATE_PREFIX)
    ? DIAG.mockInvalid
    : DIAG.moduleMissing;
}

/**
 * dep 内容指纹段（整文件 evaluator 缓存键与逐函数 fn 缓存键共用）。
 * truncated / 指纹失败 → fail-closed（fnDepSeg = null = 禁缓存）。
 */
export function computeFnDepSegment(
  source: string,
  loadModule: AnalyzeLoadModule | undefined,
  filePath: string,
): { fnDepSeg: string | null; fnDepFailClosed: boolean } {
  // dep 内容指纹（default 与 custom loader 同口径）：全图 BFS 一次，
  // 整文件 evaluator 缓存键（tryRunEval depKey）与逐函数 fn 缓存键共用
  // ——否则 F 个函数 = F 次读盘（R2-5）。truncated / readerr / 指纹失败：
  // 与整文件 noCache 同口径 fail-closed（null = 禁缓存）。
  let fnDepSeg: string | null = "-";
  let fnDepFailClosed = false;
  try {
    const dfp = loadModuleDepsFingerprint(source, loadModule ?? defaultLoadModule, filePath);
    if (dfp.truncated || dfp.readError) {
      fnDepFailClosed = true;
      fnDepSeg = null;
    } else {
      fnDepSeg = hashSource(dfp.fp);
    }
  } catch {
    fnDepFailClosed = true;
    fnDepSeg = null;
  }
  return { fnDepSeg, fnDepFailClosed };
}

export function assembleModuleGraph(args: {
  source: string;
  filePath: string;
  envNames: string[];
  seeds: AbsMockSeeds;
  loadModule?: AnalyzeLoadModule;
  fileDirectives: FileDirective[];
  /** Caller-built graph from the same injection inputs (used when no mock seeds apply). */
  precomposed?: ComposedEvalModules;
  /** 求值引擎已成功跑通时的 dep 指纹段（tryRunEval depKey） */
  fnDepSeg: string | null;
  diagnostics: Diagnostic[];
  /** 模块加载问题 → 主流程诊断（去重定档后 push diagnostics） */
  pushModuleIssues: (issues: ModuleGraphIssues | undefined) => void;
  /** memberDiag → 主流程诊断（去重 + 定档） */
  pushMemberDiag: (d: EvalMemberDiag, fallbackLine: number) => void;
}): ModuleGraphResult {
  const {
    source,
    filePath,
    envNames,
    seeds,
    loadModule,
    fileDirectives,
    precomposed,
    fnDepSeg,
    diagnostics,
    pushModuleIssues: pushBModuleIssues,
    pushMemberDiag: pushBMemberDiag,
  } = args;
  /** eval 顶层 $callNamed 记录（call@ 合成的唯一来源——单引擎无第二采集路径） */
  const evalTopCallRecords: CallRecord[] = [];
  /** 求值引擎成功宿主本文件（主流程分档用：调用记录来源 / nodeTypeMap 兜底） */
  let evalHosted = false;
  let evalRunOut: EvalRunResult | undefined;
  // B 模块图：cycle/depth/missing + 顶层 memberDiags（注入 @nudo:mock，
  // 避免缩进 const 调到真 fetch；$callNamed 实参 loc 提供参数级 provenance）
  if (filePath) {
    // 组装走 composeEvalModules 单一入口（与 tryRunEval 同序列）；成功时
    // 整体递给 tryRunEval 复用，消除一次分析内的重复 parse/eval。
    let composed: ComposedEvalModules | undefined;
    try {
      const seedsEmpty =
        Object.keys(seeds.seedVars).length === 0 && Object.keys(seeds.seedFns).length === 0;
      // Env modules carry harvest-conflict diagnostics produced during graph
      // composition; the injection precomposition runs without the analyzer's
      // collector, so only the env-free precomposed graph is safely reusable.
      const envsMatch =
        precomposed !== undefined &&
        envNames.length === 0 &&
        precomposed.envNames.length === 0;
      composed =
        precomposed !== undefined && seedsEmpty && loadModule === undefined && envsMatch
          ? precomposed
          : composeEvalModules(source, filePath, {
              envNames,
              seedVars: seeds.seedVars,
              seedFns: seeds.seedFns as never,
              ...(loadModule ? { loadModule } : {}),
              fileDirectives,
            });
      // @nudo:mock-module 应用失败 → 明确诊断（缺文件/缺绑定/重复声明），不静默丢弃
      for (const msg of composed.mockErrors) {
        // 码归因：重复声明 ⇒ nudo:mock-invalid（**不是** nudo:module-missing）
        // ——「重复声明」被说成「模块缺失」是归因错误（码与文案不自洽）。
        const code = mockModuleErrorCode(msg);
        diagnostics.push({
          range: { start: { line: 1, column: 0 }, end: { line: 1, column: 0 } },
          // 同码同级（#460 口径）：mock-invalid = 指令写法有歧义 ⇒ warning
          // （不挡门禁，导出表取并集 ⇒ 分析仍然 sound）；
          // module-missing = fail-closed ⇒ error。
          // 与 check 面（check-issues.ts 的 mockFromErrorIssues）同码同级。
          severity: code === DIAG.mockInvalid ? "warning" : "error",
          message: msg,
          code,
        });
      }
      pushBModuleIssues(composed.issues);
    } catch {
      /* 组装失败不在此诊断：tryRunEval 内部自行重试组装；再失败由其
         catch fail-closed（noteEvalFallback module loadFailure → undefined） */
    }
    // 顶层求值被抛出中止 ⇒ 明确诊断（成因面经作用域化 sink 取得）。原生异常
    // 走装载期 fail-closed 通道（gateFatal ⇒ 宿主侧 error），这里只报建模内抛
    // ——那个通道此前**不报**、文件只剩 unknown 签名。
    let aborted: RootEvalFailure | undefined;
    // 模块初始化期直调依赖函数抛出的调用点（引擎吸收后照常装载）——这是
    // 「为什么这里的结果是 unknown」的可见面（vitest 类测试文件的顶层
    // `describe()` / `suite()`）。装载只跑一次（成功入 memo）⇒ 记录一次。
    const moduleInitThrows: ModuleInitCallThrow[] = [];
    const evalRun = runWithRootLoadFailureSink(
      (f) => {
        if (f.modeled && f.filePath === filePath) aborted ??= f;
      },
      () => {
        setModuleInitThrowCollector((t) => moduleInitThrows.push(t));
        try {
          return tryRunEval(source, filePath, {
            envNames,
            mocks: mockSeedsToAbsMocks(seeds),
            ...(loadModule ? { loadModule } : {}),
            depKey: fnDepSeg,
            ...(composed ? { composed } : {}),
          });
        } finally {
          setModuleInitThrowCollector(null);
        }
      },
    );
    const seenCallThrows = new Set<string>();
    for (const t of moduleInitThrows) {
      const key = `${t.name}\u0000${t.line ?? 0}\u0000${t.column ?? 0}\u0000${t.cause}`;
      if (seenCallThrows.has(key)) continue;
      seenCallThrows.add(key);
      const at = t.line !== undefined ? ` at L${t.line}` : "";
      diagnostics.push({
        range:
          t.line !== undefined
            ? {
                start: { line: t.line, column: t.column ?? 0 },
                end: { line: t.line, column: t.column ?? 0 },
              }
            : { start: { line: 0, column: 0 }, end: { line: 0, column: 0 } },
        severity: "warning",
        code: DIAG.topLevelCallThrows,
        message:
          `top-level call may throw — ${filePath} ${t.name}()${at} threw ${t.cause} while the module was initialising ` +
          `(the engine cannot model that runtime); evaluation continued with an unknown result instead of failing the load`,
        suggestions: [
          "if the call really throws while the module loads, fix the cause (or move the work behind an exported function)",
          "if it only throws under the engine (a runtime the engine cannot model), mock that dependency for analysis: @nudo:mock / @nudo:mock-module",
        ],
      });
    }
    if (aborted && !aborted.abort) {
      diagnostics.push({
        // 无源位置：service 的占位约定（与 internalEvalFailureDiagnostic 同款）——
        // 装载期抛出没有可指的源码位置。
        range: { start: { line: 0, column: 0 }, end: { line: 0, column: 0 } },
        severity: "warning",
        code: DIAG.moduleEvalAborted,
        message:
          `top-level evaluation aborted — ${filePath} ${aborted.message} while the engine ran its top-level code; ` +
          `exports could not be evaluated, so signatures fall back to unknown`,
        suggestions: [
          "if the top-level code really throws on load, fix the cause or move the work behind an exported function",
          "if it only throws under the engine (a runtime the engine cannot model), mock that dependency for analysis: @nudo:mock / @nudo:mock-module",
        ],
      });
    }
    if (evalRun) {
      evalHosted = true;
      evalRunOut = evalRun;
      if (evalRun.memberDiags?.length) {
        for (const d of evalRun.memberDiags) {
          pushBMemberDiag(d, 1);
        }
      }
      if (evalRun.calls?.length) {
        const impMap = buildAbsImportLocalMap(source, filePath);
        for (const c of evalRun.calls) {
          evalTopCallRecords.push(callRecordFromAbsCall(c, impMap));
        }
      }
    }
  }
  return { evalHosted, evalTopCallRecords, ...(evalRunOut ? { evalRun: evalRunOut } : {}) };
}

export function pushEvalStaticDiagnostics(args: {
  source: string;
  envNames: string[];
  seeds: AbsMockSeeds;
  diagnostics: Diagnostic[];
  /** 源文件路径：决定 parse 模式（.js 跳过 strip-types） */
  filePath?: string;
}): void {
  const { source, envNames, seeds, diagnostics, filePath } = args;
  // 求值引擎静态诊断接管 unreachable + builtin-unknown
  // env/mock 已覆盖的全局不在 builtin-unknown 之列（eval 注入后不再是裸原生调用）
  const evalKnownGlobals = new Set<string>([
    ...Object.keys(collectEnvGlobals(envNames)),
    ...Object.keys(mockSeedsToAbsMocks(seeds)),
  ]);
  const evalDiag = collectEvalDiagnostics(
    source,
    evalKnownGlobals,
    filePath,
  );
  for (const ur of evalDiag.unreachable) {
    diagnostics.push({
      range: ur.range,
      severity: "info",
      message: "Code after return/throw statement is unreachable",
      tags: ["unnecessary"],
      code: DIAG.unreachable,
      suggestions: ["Remove the unreachable code after the return/throw statement"],
    });
  }
  for (const b of evalDiag.builtinUnknown) {
    diagnostics.push({
      range: b.range,
      severity: "warning",
      message: `Built-in API "${b.name}" is not covered by Nudo's type inference`,
      code: DIAG.builtinUnknown,
      suggestions: [
        `Use @nudo:mock to define the type: @nudo:mock ${b.name} = stub().returns(...)`,
        `Or use @nudo:contract return <constraint> to declare the return contract`,
      ],
    });
  }
  // ABS-12：strict 能力档下的 denied 面（默认 unknown，不执行宿主）
  for (const b of evalDiag.capabilityDenied) {
    diagnostics.push({
      range: b.range,
      severity: "warning",
      message: `Capability denied: host global "${b.name}" is disabled for untrusted analysis`,
      code: DIAG.capabilityDenied,
      suggestions: [
        `Mock it if the analysis needs its shape: @nudo:mock ${b.name} = stub().returns(...)`,
        `Or run with NUDO_CAPABILITIES=trusted when the source is trusted`,
      ],
    });
  }
  for (const m of evalDiag.deniedModules) {
    diagnostics.push({
      range: m.range,
      severity: "warning",
      message: `Capability denied: module "${m.spec}" is disabled for untrusted analysis`,
      code: DIAG.capabilityDenied,
      suggestions: [
        `Use @nudo:mock-module to provide an abstract surface for ${m.spec}`,
        `Or run with NUDO_CAPABILITIES=trusted when the source is trusted`,
      ],
    });
  }
}

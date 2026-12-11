/**
 * `nudo test` 的**断言汇总**（passed / failed / unchecked）——报告面计算。
 *
 * 背景（Bug 754）：CLI 的 `nudo test --json` 在 case 报告本体之外**并入**
 * 一段 `assertions` 汇总（`packages/nudojs/src/commands/test.ts` 调它），
 * 而 LSP agent 工具面（`packages/lsp/src/agent-tools.ts` 的 `testTool`）
 * 只序列化 case 报告本体 ⇒ 消费方**分不出「见证通过」与「见证失败」**。
 *
 * 本模块是那段汇总计算的落点（自 CLI 包下沉，service 未冻结）：CLI 文本面
 * （`nudojs/src/run-test.ts` 再导出）与 agent JSON 面调**同一份**实现 ⇒
 * 两侧的断言口径不再分叉（文本面与 JSON 面同一实现）。
 *
 * 判定口径（与 CLI 既有实现逐字一致）：
 * - 只有**源码声明**的 case（`source === "directive"`）进断言面；分析器合成
 *   的观察（call@ / entry@）只进展示面，不进 passed/failed/unchecked；
 * - 声明了但**没有** `=> expected` 的 case 记 `unchecked`（不是失败）；
 * - **引擎未能推断**实测值（`unknown` / `conf=opaque`）⇒ 也记 `unchecked`
 *   （Bug 950 第三态：**无法判定** ⇒ 既不是失败，也不是空洞通过）；
 * - 期望判定走 service 的**值级谓词**判定（`caseExpectedSatisfied`）——
 *   与分析面同口径（裸 leqAbs 不做值级判定会让 `number().gt(0)` 恒假红）。
 *
 * `nudo test` 的**分析入口**（{@link analyzeFileForTest}）与断言块文本
 * （{@link formatAssertionsBlock}）也在这里 ⇒ CLI `nudo test` 与 agent
 * `nudo/test` 从分析到信封走同一条实现（信封本体见 `emit/case-json.ts`）。
 */
import {
  formatShape,
  setEvalFallbackCollector,
  type Abs,
  type EvalFallback,
} from "@nudojs/core";
import { runWithCollectorScope } from "@nudojs/core/internal";
import {
  caseExpectedSatisfied,
  formatExpected,
  inferenceFailed,
} from "./analyzer-orchestrate-uncached-cases.ts";
import type { AnalysisResult, CaseResult } from "./analyzer.ts";
import { analyzeFileAsync } from "./analyzer-orchestrate.ts";
import type { AlsoSynthesizeCases, AnalyzeLoadModule } from "./analyzer-types.ts";
import { foldEvalGateFailures } from "./check-issues.ts";
import type { CallRecord } from "./evaluator/call-record.ts";
import { collectEvalReplacements } from "./eval-run.ts";

export type CaseTestOutcome = {
  fn: string;
  caseName: string;
  ok: boolean;
  unchecked: boolean;
  /**
   * `unchecked` 的原因（Bug 950 第三态）：
   * - `"no-expectation"`：声明了 case 但**没写** `=> expected`（既有口径）；
   * - `"inference-failed"`：引擎**未能推断**实测值（`unknown` / `conf=opaque`）
   *     ⇒ **无法判定**（既不是失败，也不是空洞通过）。
   *
   * 缺省 = 合成 case（`synthetic: true`，不进断言面）。
   */
  uncheckedReason?: "no-expectation" | "inference-failed";
  expected?: string;
  actual: string;
  throws?: string;
  /** 合成 case（分析器合成出来的观察，非源码声明）— 不参与 exit */
  synthetic: boolean;
};

export type TestReport = {
  file: string;
  passed: number;
  failed: number;
  unchecked: number;
  outcomes: CaseTestOutcome[];
  /** 逐函数全量 case 展示（含合成） */
  caseLines: string[];
};

/**
 * 人类面见证标签：判据是**见证来源**（`CaseResult.source`），不是名字前缀。
 *
 * `--freeze` 固化的指令见证按构造就叫 `call@L4` / `call@../t.js:L2`（`call@`
 * 还是保留前缀）⇒ 按前缀判定会把**陈旧的固化快照**印成与「当前调用点」逐字
 * 同形的标签，读者会把 `call@L4  (3, 4.5) => 13.5` 当成 L4 现在的调用结果
 * （那时 L4 可能已是 JSDoc 行）——而 `--json` 的 `source` 与 LSP CodeLens 的
 * `case "…"` 都区分得出来（BUG-223）。
 */
function caseLabel(c: CaseResult): string {
  return c.source === "directive" ? `debug "${c.name}"` : c.name;
}

/**
 * 见证行**本体**（不含行首缩进）：`<label>  (args) => <result>[   throws T]`。
 *
 * BUG-136：这是 CLI `nudo test` 报告与 LSP codeLens 标题（`agent-tools.ts`
 * 的 `observationTitle`）的**共享格式**。两面此前各自手写（throws 前 2 vs 3
 * 空格）⇒ 同一事实两种渲染。格式只在这里定义一次：CLI 报告在
 * `caseLines.push` 处加容器缩进，LSP lens 标题**不带**缩进按同一模板渲染
 * （一致性由 `lsp--witness-line-parity.part.ts` 逐字符钉住）。
 */
function formatCaseLine(c: CaseResult): string {
  const argsStr = c.argAbs.map((a) => formatShape(a)).join(", ");
  let line = `${caseLabel(c)}  (${argsStr}) => ${formatShape(c.abs)}`;
  if (c.throwsAbs && c.throwsAbs.shape.k !== "never") {
    line += `   throws ${formatShape(c.throwsAbs)}`;
  }
  return line;
}

/**
 * entry@ 回退 case × 有效契约的注解行：解释「check 全绿但 test 打
 * `(any) => any throws`」的表面矛盾——entry@ 用的是无约束入口 face，
 * 契约作用于 check/export 面；要看到受约束的 case 就加 @nudo:case
 * 或提供调用点。throws 显示保留（那是无约束 face 的诚实结果）。
 */
export const ENTRY_CONTRACT_NOTE =
  "  (entry@ runs the unconstrained entry face — this contract gates check/export; add @nudo:case or call sites for a constrained case)";

/**
 * `call@symbolic`（预算聚合见证）× actionable 提示（精度悬崖 UX）：报告里出现
 * `call@symbolic` = 该函数的调用点数超过了 `callSiteBudget`（默认 3，
 * `package.json#nudo.analysis.callSiteBudget`，1–64），超预算的调用点被折进
 * 一条宽化聚合见证（`#widened`，可解释降级）。两条恢复路径，与 check 面
 * `nudo:recursion-truncated` 的建议句式同构（「事实 — 动作 A or 动作 B」）：
 *  - 抬预算：`package.json#nudo.analysis.callSiteBudget`（1–64）；
 *  - 固化精确见证：`@nudo:case`（limitations §3.2.2 同款口径——递归函数的
 *    精确见证用指令固化，不要依赖 call@：预算只保住前 N 个调用点）。
 *
 * 与 ENTRY_CONTRACT_NOTE 同为**展示面**注解：不进断言计数、不影响退出码。
 */
export const SYMBOLIC_BUDGET_NOTE =
  "  ⚠ call@symbolic: call sites beyond callSiteBudget were folded into one widened witness — raise package.json#nudo.analysis.callSiteBudget (1–64) or pin exact witnesses with @nudo:case (for recursion pin @nudo:case — call@ keeps only the budgeted sites)";

export type TestReportOptions = {
  /** entry@ case 尾部加契约注解的函数名集（entryContractNoteFns 产物）；缺省不注解 */
  entryContractNotes?: ReadonlySet<string>;
};

/**
 * 汇总一份 case 报告的断言结果（+ 逐函数展示行）。
 *
 * 外部（imported）函数的 case 一并计入——与 CLI 的 `nudo test` 报告面
 * 同口径（外部函数的声明 case 同样是源码声明的见证）。
 */
export function buildTestReport(
  file: string,
  result: AnalysisResult,
  opts: TestReportOptions = {},
): TestReport {
  const outcomes: CaseTestOutcome[] = [];
  const caseLines: string[] = [];

  const emitFnCases = (
    fnName: string,
    cases: CaseResult[],
    skipped?: boolean,
    declared?: string,
  ): void => {
    caseLines.push(`=== ${fnName} ===`);
    if (skipped) {
      caseLines.push(
        declared ? `  skipped (declared): ${declared}` : "  skipped (no return type declared)",
      );
      // #176 skip×case 解耦：skip 只声明推断面（combinedAbs）；声明的
      // @nudo:case 是运行时见证，照常逐条打印并计入断言结果——不再
      // 「交易掉运行时真值换声明面」。无 case 的 skip 保持只显示说明行。
      if (cases.length === 0) {
        caseLines.push("");
        return;
      }
    } else if (cases.length === 0) {
      caseLines.push("  (no cases)");
      caseLines.push("");
      return;
    }
    for (const c of cases) {
      // 行首 2 空格 = 报告容器缩进（LSP codeLens 标题不携带，BUG-136）
      caseLines.push(`  ${formatCaseLine(c)}`);
      // synthetic 判据 = **来源**（源里没有这条 case ⇒ 合成出来的观察）。
      // 不能只看名字前缀：`nudo test --freeze` 写回的见证 case 名叫
      // `call@<file>:<line>`，但它是**写在源码里的** case 指令 ⇒ 已声明
      // （无 `=> expected` ⇒ unchecked，不是 synthetic）。按名字前缀判会把它
      // 误算成 synthetic，报告就写成「没有声明的断言」（Bug 511）。
      const synthetic = c.source !== "directive";
      const throwsStr =
        c.throwsAbs && c.throwsAbs.shape.k !== "never" ? formatShape(c.throwsAbs) : undefined;
      if (synthetic) {
        outcomes.push({
          fn: fnName,
          caseName: c.name,
          ok: true,
          unchecked: true,
          actual: formatShape(c.abs),
          ...(throwsStr ? { throws: throwsStr } : {}),
          synthetic: true,
        });
        continue;
      }
      const actual = formatShape(c.abs);
      if (!c.expected) {
        outcomes.push({
          fn: fnName,
          caseName: c.name,
          ok: true,
          unchecked: true,
          uncheckedReason: "no-expectation",
          actual,
          ...(throwsStr ? { throws: throwsStr } : {}),
          synthetic: false,
        });
        continue;
      }
      // Bug 207：期望渲染带谓词（`number (> 0)`）——与 check 诊断面
      // （`nudo:case-expected` 的 expected 文本）同口径；裸 formatShape 会
      // 把谓词期望压成 `number`，用户无从判断判定依据。
      const expected = formatExpected(c.expected as Abs);
      // Bug 950 第三态：引擎**未能推断**实测值（unknown / conf=opaque）⇒
      // **无法判定** ⇒ 记 unchecked（既不是失败，也不是空洞通过）。
      // ⚠ 判在**判定调用之前** ⇒ `any()` / `unknown()` 这类「放宽的期望」
      // 不会借 `leqAbs` 的「目标放宽 ⇒ 通过」捷径空洞判 ok（改前：假红
      // `number()` / 假绿 `any()` —— 同一事实两种期望都不可用）。
      if (inferenceFailed(c.abs)) {
        outcomes.push({
          fn: fnName,
          caseName: c.name,
          ok: false,
          unchecked: true,
          uncheckedReason: "inference-failed",
          expected,
          actual,
          ...(throwsStr ? { throws: throwsStr } : {}),
          synthetic: false,
        });
        continue;
      }
      let ok = false;
      try {
        // 期望判定与 service 分析面**同口径**（值级谓词）：裸 leqAbs 不做
        // 值级判定 ⇒ `number().gt(0)` 这类谓词期望在报告面恒假红
        // （分析面判满足、报告面判不满足）。
        ok = caseExpectedSatisfied(c.abs, c.expected as Abs);
      } catch {
        /* optional: 判定抛错 — treat case as failed */
        ok = false;
      }
      outcomes.push({
        fn: fnName,
        caseName: c.name,
        ok,
        unchecked: false,
        expected,
        actual,
        ...(throwsStr ? { throws: throwsStr } : {}),
        synthetic: false,
      });
    }
    // entry@ 回退 × 有效契约：区块尾注解表面矛盾（只进展示面，不进断言）
    if (!skipped && opts.entryContractNotes?.has(fnName)) {
      caseLines.push(ENTRY_CONTRACT_NOTE);
    }
    caseLines.push("");
  };

  for (const fn of result.functions) {
    emitFnCases(
      fn.name,
      fn.cases,
      fn.skipped,
      fn.skipped && fn.combinedAbs ? formatShape(fn.combinedAbs) : undefined,
    );
  }
  if (result.externalFunctions && result.externalFunctions.length > 0) {
    const byModule = new Map<string, typeof result.externalFunctions>();
    for (const fn of result.externalFunctions) {
      const mod = fn.fromModule ?? "";
      const list = byModule.get(mod) ?? [];
      list.push(fn);
      byModule.set(mod, list);
    }
    for (const [mod, fns] of byModule) {
      caseLines.push(`--- ${mod} (imported) ---`);
      for (const fn of fns) {
        emitFnCases(
          fn.name,
          fn.cases,
          fn.skipped,
          fn.skipped && fn.combinedAbs ? formatShape(fn.combinedAbs) : undefined,
        );
      }
    }
  }

  const declared = outcomes.filter((o) => !o.synthetic);
  return {
    file,
    passed: declared.filter((o) => o.ok && !o.unchecked).length,
    // Bug 950：`unchecked`（无法判定）**不算失败** ⇒ 「引擎没推出来」
    // 不再被压成「断言不符」（假红）⇒ 也不置红（exit 0）。
    failed: declared.filter((o) => !o.ok && !o.unchecked).length,
    // 只计声明 case 的 unchecked；合成 call@/entry@ 不进断言面
    unchecked: declared.filter((o) => o.unchecked).length,
    outcomes,
    caseLines,
  };
}

/**
 * `assertions` 段（汇总行 + 逐条结局）——CLI `nudo test` 报告与 agent
 * `nudo/test` 文本面的**同一段**文本（`✗ 0 passed · 2 failed · 0 unchecked`
 * 这一行是两面共同的胜负判读行）。
 */
export function formatAssertionsBlock(r: TestReport): string[] {
  const lines: string[] = [];
  const declared = r.outcomes.filter((o) => !o.synthetic);
  const syntheticCount = r.outcomes.length - declared.length;
  lines.push("assertions");
  if (declared.length === 0) {
    lines.push(
      `  — 0 passed · 0 failed · 0 unchecked (no declared @nudo:case expectations${syntheticCount > 0 ? `; ${syntheticCount} synthetic case(s) printed above` : ""})`,
    );
  } else {
    const mark = r.failed === 0 ? "✓" : "✗";
    lines.push(`  ${mark} ${r.passed} passed · ${r.failed} failed · ${r.unchecked} unchecked`);
  }
  for (const o of declared) {
    if (o.uncheckedReason === "inference-failed") {
      // Bug 950 第三态：**工具的局限**（引擎没推出来）⇒ 不是「类型不匹配」。
      // 文本指向 check 面同事实的 INFO（`nudo:opaque-result`）的补证据路径。
      lines.push(`  [unchecked] ${o.fn}  case "${o.caseName}" → ${o.actual}`);
      lines.push(
        `         cannot judge — the engine could not infer the actual value (declared expectation: ${o.expected ?? "(none)"}; not a type mismatch)`,
      );
      lines.push(
        `         → nudo:opaque-result: add a call site (@nudo:case) or a sidecar contract`,
      );
    } else if (o.unchecked) {
      lines.push(`  [unchecked] ${o.fn}  case "${o.caseName}" → ${o.actual}`);
    } else if (o.ok) {
      lines.push(`  [ok]   ${o.fn}  case "${o.caseName}" → ${o.actual}`);
    } else {
      lines.push(`  [FAIL] ${o.fn}  case "${o.caseName}"`);
      lines.push(`         expected: ${o.expected}`);
      lines.push(`         actual:   ${o.actual}`);
    }
  }
  return lines;
}

export function formatTestReport(r: TestReport): string {
  const lines: string[] = [];
  lines.push(`nudo test  ${r.file}`);
  lines.push("");
  if (r.caseLines.length > 0) {
    for (const ln of r.caseLines) lines.push(ln);
  } else {
    lines.push("No functions found to analyze.");
  }
  lines.push(...formatAssertionsBlock(r));
  // 精度悬崖提示（DX）：报告含 call@symbolic（超预算调用点折出的符号化聚合
  // 见证）⇒ 报告尾一条 actionable 提示（SYMBOLIC_BUDGET_NOTE）——只进展示
  // 面，不进断言计数、不影响退出码（合成见证本就不判失败）。
  if (r.outcomes.some((o) => o.caseName === "call@symbolic")) {
    lines.push("");
    lines.push(SYMBOLIC_BUDGET_NOTE);
  }
  return lines.join("\n");
}

/**
 * 分析诊断里的 error 级条目数——`nudo test` 信封 `summary.errors` 与胜负判定的
 * 同一来源（BUG-014：error 级分析诊断必须挡 exit，与 check / health 同口径）。
 */
export function analysisErrorCountOf(result: AnalysisResult): number {
  return result.diagnostics.filter((d) => d.severity === "error").length;
}

/**
 * `nudo test` 的分析入口——CLI `nudo test` 与 agent `nudo/test` 的**同一条**
 * 分析路径（信封里的 `diagnostics` / `summary.errors` / `ok` 从这里同源）。
 *
 * 在 `analyzeFileAsync` 之上补两段只有 test 面才有的诊断：
 * 1. **模块级求值失败**（引擎 `internal` 回落 = 生成模块编译失败 / 求值抛
 *    内部错误，BUG-014）：模块全部导出丢失 ⇒ 观察面只拿到编造的
 *    `entry@… => unknown` synthetic case ⇒「0 passed · 0 failed」+ exit 0 的
 *    **假绿**。现在产出一条 **error 级诊断**（与 check 面同码 `nudo:internal`、
 *    同文案）⇒ 观察面可见、胜负判红。只收 `internal`：`unsupported:*` 是
 *    能力边界、`module-throw` 是程序自身抛（调用期由 throws 面承载）⇒ 收
 *    进来就是假红。
 * 2. 行内指令（`@nudo:as` / `@nudo:replace`）的文法诊断（warning）：它们由
 *    `collectEvalReplacements` 写进调用方自备的数组，不在分析面
 *    `result.diagnostics` 里（check / LSP 走 check-issues 的补充通道）。
 *
 * 语法 / 装配错误原样上抛（CLI 面转结构化语法错出口）。collector 在
 * `analyzeFileAsync` 开作用域**之前**装：作用域进入时快照当前 collector ⇒
 * await 窗口内交错的另一次分析各开各的 store，互不串台。
 */
export async function analyzeFileForTest(
  filePath: string,
  source: string,
  opts: {
    /** `--from` 采集的跨文件调用点证据 */
    from?: CallRecord[];
    /** buffer-aware 装载器（LSP）；缺省磁盘 */
    loadModule?: AnalyzeLoadModule;
    /** --both-paths：带 @nudo:case 的函数同轮也走合成路径（教学对比面） */
    alsoSynthesizeCases?: AlsoSynthesizeCases;
  } = {},
): Promise<AnalysisResult> {
  const engineFailures: EvalFallback[] = [];
  // collector 装在**本次分析自己的作用域**里（先开作用域、再装）：slot 的
  // `set` 写最内层 store ⇒ 进程级 fallback 不被碰 ⇒ await 窗口内交错的另一次
  // 分析（LSP 编辑器诊断 / 并发的 agent 调用）各开各的 store，互不串台，也
  // 不需要 finally 卸载。`analyzeFileAsync` 嵌套进来是幂等的（共享本 store）。
  const result = await runWithCollectorScope(async () => {
    setEvalFallbackCollector((f) => {
      if (f.reason === "internal") engineFailures.push(f);
    });
    // --both-paths：第 7 参 —— 带 @nudo:case 的函数同轮也进合成路径
    // （directive case 与 call@/entry@ 同报；默认互斥，limitations §3.2.1）
    return analyzeFileAsync(
      filePath,
      source,
      undefined,
      opts.from,
      opts.loadModule,
      "all",
      opts.alsoSynthesizeCases,
    );
  });
  const extra: AnalysisResult["diagnostics"] = [];
  const inlineDiags: Array<{ code: string; message: string; at?: { line: number; column: number } }> = [];
  try {
    collectEvalReplacements(source, { diags: inlineDiags });
  } catch {
    /* 解析失败由分析面自行报错，不在此造诊断 */
  }
  for (const d of inlineDiags) {
    const at = { line: d.at?.line ?? 0, column: d.at?.column ?? 0 };
    extra.push({
      range: { start: at, end: at },
      severity: "warning",
      code: d.code,
      message: d.message,
      suggestions: ["Fix the directive syntax (see docs/reference/diagnostics.md)"],
    });
  }
  // 与 check 一致：同一原因被多个求值通道各记一条 ⇒ 文案去重，条数如实报
  // 回落**总**数（文案与 check 面的 `nudo:internal` 折叠同一实现）。
  for (const issue of foldEvalGateFailures(filePath, engineFailures).issues) {
    extra.push({
      range: { start: { line: 0, column: 0 }, end: { line: 0, column: 0 } },
      severity: "error",
      code: issue.code,
      message: issue.message,
      suggestions: [
        "the module could not be evaluated (engine internal failure) — the observed cases are NOT trustworthy; fix the reported cause, or report it as an engine bug together with the tested source file",
      ],
    });
  }
  return extra.length > 0 ? { ...result, diagnostics: [...result.diagnostics, ...extra] } : result;
}

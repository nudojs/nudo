/**
 * 整文件分析（uncached 路径）求值后的诊断生成：env harvest 冲突、双入口 info、
 * 截断观测（BUG-099）与匿名入口成员。自 analyzer-orchestrate-uncached.ts 机械
 * 拆出；语义未改（顺序 / 码 / 级 / 文案 / 数据保持一致）。
 */
import type { Node } from "@babel/types";
import {
  DIAG,
  FORK_TRUNCATION_LABEL,
  LOOP_TRUNCATION_LABEL,
  getAbsCallBudgetStats,
  TYPE_EXPANSION_BUDGET_LABEL,
  TYPE_RECURSION_LABEL_PREFIX,
  UNION_TRUNCATION_LABEL,
  suggestedCallsCeiling,
  suggestedDepthCeiling,
  suggestedForkCeiling,
  unionTruncationTexts,
  unnamedEntryTexts,
} from "@nudojs/core/internal";
import type { EvalRuntimeAbortRecord } from "@nudojs/core";
import type { Diagnostic, FunctionAnalysis } from "./analyzer-types.ts";
import type { EnvHarvestConflict } from "./eval-run.ts";
import { findModuleImportLoc } from "./analyzer-diagnose.ts";
import { entryVariantIssueForFile } from "./entry-variants.ts";
import { collectUnnamedExportMembers, locFromNode } from "./analyzer-ast.ts";

/**
 * Runtime budget / cooperative-cancellation aborts observed during analysis →
 * explicit warning diagnostics. The gate additionally fails closed through the
 * `eval-aborted` fallback channel (see check-issues foldEvalGateFailures).
 */
export function evalRuntimeAbortDiagnostics(
  records: readonly EvalRuntimeAbortRecord[],
  filePath: string,
): Diagnostic[] {
  const issues: Diagnostic[] = [];
  for (const r of records) {
    issues.push({
      range: {
        start: { line: 0, column: 0 },
        end: { line: 0, column: 0 },
      },
      severity: "warning",
      code: DIAG.evalAborted,
      message:
        `evaluation aborted — ${filePath} ${r.message}; affected results fall back to unknown`,
      suggestions: [
        r.kind === "cancel"
          ? "cancellation was requested during analysis; rerun without aborting"
          : "raise the runtime budget (maxSteps/maxWrites/maxAllocations/maxHeapBytes/maxWallMs or NUDO_EVAL_MAX_*) or simplify the analyzed code",
      ],
    });
  }
  return issues;
}

export function envHarvestConflictDiagnostics(
  conflicts: readonly EnvHarvestConflict[],
  source: string,
): Diagnostic[] {
  const issues: Diagnostic[] = [];
  for (const c of conflicts) {
    const parts: string[] = [];
    if (c.exports.length > 0) parts.push(`export(s) ${c.exports.join(", ")}`);
    if (c.defaultOverwritten) parts.push("default");
    const detail = parts.length > 0 ? ` — ${parts.join("; ")}` : "";
    const loc = findModuleImportLoc(source, c.module);
    const range = loc
      ? {
          start: { line: loc.line, column: loc.column },
          end: { line: loc.line, column: loc.column + loc.length },
        }
      : // 定位不到 specifier ⇒ 锚在文件首行（1 基）——0 不是合法行号，
        // 会顺着产物面流到 --json / GitLab / GHA（三面都要求 ≥ 1）。
        { start: { line: 1, column: 0 }, end: { line: 1, column: 0 } };
    issues.push({
      range,
      severity: "warning",
      message:
        `handwritten @nudo:env wins over harvest on module "${c.module}"${detail}; ` +
        `harvest only fills missing slots (B8). code=nudo:env-harvest-conflict`,
      code: DIAG.envHarvestConflict,
    });
  }
  return issues;
}

// nudo:dual-entry：browser/node 双入口变体之一被分析 → 记录不跨文件注入，
// 观察面只覆盖本入口（info，不是门禁；单入口包零误报）。
//
// 位置：**被分析入口文件的首行**（1 基行号 / 0 基列号）——与 check 通道
// （entry-variants 的 entryVariantIssueForFile）同一锚点。此前这里硬编码
// `line: 0 / column: 0` ⇒ `--json` 出 `"line": 0`、GitLab 出
// `"lines": {"begin": 0}`、GHA 注解行号 0（三面都要求 ≥ 1）。
export function dualEntryDiagnostics(filePath: string): Diagnostic[] {
  try {
    const dual = entryVariantIssueForFile(filePath);
    if (!dual) return [];
    return [
      {
        range: {
          start: { line: dual.line, column: dual.column },
          end: { line: dual.line, column: dual.column },
        },
        severity: dual.severity,
        message: dual.message,
        code: dual.code,
        suggestions: [dual.suggestion],
      },
    ];
  } catch {
    /* 诊断不得打断分析 */
    return [];
  }
}

// nudo:unnamed-entry：导出可达对象 / 类上键不能静态定名的可调用成员——
// 没有入口名 ⇒ 不在入口表里（没有签名、没有函数级分析）。与 core check 面
// 同码同级，文案单源 unnamedEntryTexts；一条成员一条，range = 键节点。
export function unnamedExportMemberDiagnostics(ast: Node): Diagnostic[] {
  const issues: Diagnostic[] = [];
  for (const m of collectUnnamedExportMembers(ast)) {
    const texts = unnamedEntryTexts(m.owner);
    issues.push({
      range: locFromNode(m.keyNode as Node),
      severity: "info",
      message: texts.message,
      code: DIAG.unnamedEntry,
      suggestions: [texts.suggestion],
    });
  }
  return issues;
}

/**
 * 截断观测 → `nudo:*-truncated` 诊断（BUG-099）。
 *
 * 引擎在预算/环上放弃求值时**必须可观测**：check 面由 core 的 `checkSource`
 * 报告，而分析器面（`nudo test` / `--json` / LSP）此前一条都没有——「引擎
 * 放宽了结果」与「源代码本来就这么宽」在观察面上不可区分。
 *
 * 口径与 core check 面（`packages/core/src/algebra/check.ts` 的截断诊断段）
 * **同码 / 同级 / 同措辞**：fork/depth/calls 臂的具体修值经
 * `@nudojs/core/internal` 的 suggested{Fork,Depth,Calls}Ceiling 单源消费
 * （公式改动只在 core/src/algebra/check-report.ts 一处生效）；纯文案改动
 * 仍需两处同步。
 *
 * 锚点：截断 label 就是被求值函数名 ⇒ 能对上本文件函数时锚在声明处；整轮
 * 标签（fork 预算）锚文件首行（1 基——0 不是合法行号，会顺着 --json /
 * GitLab / GHA 流出去）。其余 `#` 前缀标签（宿主副作用 / promise 微队列 /
 * Math 折叠 / 循环迭代 / 类型注解展开）各有专用码与专用通道，不在此冒充
 * 「递归截断」。
 */
export function truncationDiagnostics(
  truncations: ReadonlyMap<string, ReadonlySet<string>>,
  functions: readonly FunctionAnalysis[],
): Diagnostic[] {
  const issues: Diagnostic[] = [];
  for (const [label, reasons] of truncations) {
    const fn = functions.find((f) => f.name === label);
    const at = fn ? fn.loc.start : { line: 1, column: 0 };
    const range = {
      start: { line: at.line, column: at.column },
      end: { line: at.line, column: at.column },
    };
    if (label === FORK_TRUNCATION_LABEL) {
      // DX：suggestion 给具体修值（与 core check 面同公式同文案——单源
      // suggestedForkCeiling，观测值来自 getAbsCallBudgetStats；改公式/文案
      // 去 core/src/algebra/check-report.ts，两臂自动跟随）
      const observedForks = getAbsCallBudgetStats().forks;
      const forksFix = suggestedForkCeiling(observedForks);
      issues.push({
        range,
        severity: "info",
        message:
          "Branch expansion was truncated (fork budget); affected results widened to unknown#opaque (budget)",
        code: DIAG.forkTruncated,
        suggestions: [
          `fix: package.json#nudo.analysis.maxForks=${forksFix} (observed ${observedForks} forks this run), or @nudo:budget forks=${forksFix} on the function — non-blocking`,
        ],
      });
      continue;
    }
    // 联合宽度截断：不是某个函数的递归，也不是 fork / 调用预算（文案单源
    // unionTruncationTexts，与 core check 面同一段文字）
    if (label === UNION_TRUNCATION_LABEL) {
      const stats = getAbsCallBudgetStats();
      const texts = unionTruncationTexts(stats.unions, stats.maxUnions);
      issues.push({
        range,
        severity: "info",
        message: texts.message,
        code: DIAG.unionTruncated,
        suggestions: [texts.suggestion],
      });
      continue;
    }
    // #158 后续：循环迭代预算**不是**递归、也不是调用预算 —— `@nudo:budget
    // calls=/depth=` 抬不动（两段 maxIters/MAX_CONCRETE_LOOP_ITERS），必须专用
    // 文案，否则用户按 suggestion 抬预算而截断照旧（与 core check 面同码同级
    // 同措辞，见 algebra/check.ts 的 LOOP_TRUNCATION_LABEL 分支）。
    if (label === LOOP_TRUNCATION_LABEL) {
      issues.push({
        range,
        severity: "info",
        message:
          "A loop did not terminate within its iteration budget (abstract unroll cap reached and the exit condition stayed concrete-true); affected loop state was widened (bounded, not exact)",
        code: DIAG.loopTruncated,
        suggestions: [
          "optional: restructure so the exit condition becomes abstract (data-dependent) within a few iterations, or pin the result with @nudo:case / @nudo:contract — non-blocking",
        ],
      });
      continue;
    }
    // 类型注解的具名类型展开到界：不是调用截断——`@nudo:budget` 抬不动，
    // 必须专用码与专用文案（与 core check 面同码同级同措辞，见
    // algebra/check/check.ts 的同名分支）。
    if (label === TYPE_EXPANSION_BUDGET_LABEL) {
      issues.push({
        range,
        severity: "info",
        message:
          "A type annotation exceeded the type-expansion budget (depth or size); affected positions in the declared domain were widened to any (bounded, not exact)",
        code: DIAG.typeExpansionTruncated,
        suggestions: [
          "optional: simplify the annotation (fewer nested generics / smaller recursive types) or pin the domain with @nudo:contract — non-blocking",
        ],
      });
      continue;
    }
    if (label.startsWith(TYPE_RECURSION_LABEL_PREFIX)) {
      const declName = label.slice(TYPE_RECURSION_LABEL_PREFIX.length);
      issues.push({
        range,
        severity: "info",
        message: `Recursive type '${declName}' was unfolded up to its depth bound; the frontier was widened to any (bounded, not exact)`,
        code: DIAG.typeExpansionTruncated,
        suggestions: [
          "optional: pin the domain with @nudo:contract, or accept the bounded unfolding — raising @nudo:budget will not change this",
        ],
      });
      continue;
    }
    if (label.startsWith("#")) continue;
    // 调用截断归因（#158）：全 cycle ⇒ 不是预算，抬 @nudo:budget 永远解不开。
    const allCycle = reasons.size > 0 && [...reasons].every((r) => r === "cycle");
    const depth = reasons.has("depth");
    const calls = reasons.has("calls");
    // DX：depth/calls 臂的 @nudo:budget suggestion 带具体建议值（与 core
    // check 面同公式同文案——单源 suggested{Depth,Calls}Ceiling，观测值
    // A/B 两路径取大；cycle 臂不抬预算，不消费这两个值）
    const recursionStats = getAbsCallBudgetStats();
    const depthFix = suggestedDepthCeiling(Math.max(recursionStats.depth, recursionStats.evalDepth));
    const callsFix = suggestedCallsCeiling(Math.max(recursionStats.calls, recursionStats.evalCalls));
    issues.push({
      range,
      severity: "info",
      message: allCycle
        ? `Recursive evaluation of '${label}' hit a call cycle (same abstract arguments already on the stack); result widened to unknown#opaque (cycle — budget cannot lift this)`
        : `Recursive evaluation of '${label}' was truncated (${depth && calls ? "depth/size budget" : depth ? "call-depth budget" : calls ? "total-calls budget" : "depth/size budget"}); result widened to unknown#opaque (budget — not inference debt)`,
      code: DIAG.recursionTruncated,
      suggestions: [
        allCycle
          ? "a call cycle is not a budget: make the recursion arguments vary per level, narrow the base case, or declare @nudo:contract — raising @nudo:budget will not change this"
          : depth && !calls
            ? `raise the function budget with @nudo:budget depth=${depthFix} (or narrow the recursion base case / declare @nudo:contract return)`
            : calls && !depth
              ? `raise the function budget with @nudo:budget calls=${callsFix} (or narrow the recursion base case / declare @nudo:contract return)`
              : `raise the function budget with @nudo:budget calls=${callsFix} depth=${depthFix} (or narrow the recursion base case / declare @nudo:contract return)`,
      ],
    });
  }
  return issues;
}

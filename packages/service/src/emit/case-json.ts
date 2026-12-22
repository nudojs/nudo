/**
 * Case facts JSON（`nudo test --json` 序列化）。
 *
 * - args / result / throws / combined：formatShape 外延投影（有损）
 *   入口无约束参数展示为 any；unknown 仅表示推导失败
 * - intension.abs*：无损 Abs 展示（主线）
 * - argsAbs / resultAbs：CaseResult 上的无损 Abs（formatAbs）；有则补齐
 */

import { actionsForIssue, formatAbs, formatShape, type Abs, type CheckAction } from "@nudojs/core";
import type { AnalysisResult, CaseResult, FunctionAnalysis, SourceLocation } from "../analyzer.ts";
import type { TestReport } from "../test-report.ts";

export type CaseJsonCase = {
  name: string;
  /** formatShape 外延投影（有损） */
  args: string[];
  result: string;
  throws: string | null;
  source: string | null;
  aggregatedFrom?: number;
  /** 无损参数 Abs 展示（与 args 对齐；缺失位省略） */
  argsAbs?: string[];
  /** 无损结果 Abs 展示 */
  resultAbs?: string;
  /** 无损内涵（Abs）；无则省略 */
  intension?: {
    display?: string;
    abs?: string;
    absMultiline?: string;
    term?: string;
    pred?: string;
    conf?: string;
  };
};

export type CaseJsonFunction = {
  name: string;
  loc: SourceLocation;
  entryOnly: boolean;
  noDeclaration?: boolean;
  cases: CaseJsonCase[];
  combined?: string;
  /** 无损 combined Abs 展示 */
  combinedAbs?: string;
};

export type CaseJson = {
  version: 1;
  file: string;
  summary: {
    functions: number;
    externalFunctions: number;
    cases: number;
    diagnostics: number;
    /** error 级诊断条数（信封的胜负计数；见 `ok`） */
    errors?: number;
    /** 与 check --json 同口径的消歧字段（失败信封：`pathErrors[]` 的条数） */
    pathErrors?: number;
  };
  functions: CaseJsonFunction[];
  externalFunctions?: Array<{
    name: string;
    fromModule?: string;
    cases: CaseJsonCase[];
  }>;
  diagnostics: Array<{
    range: SourceLocation;
    severity: string;
    message: string;
    code?: string;
    suggestions?: string[];
    tags?: string[];
    origin?: { line: number; column: number };
    /**
     * 结构化下一步（additive）：与 `check --json` 的 `issues[].actions` 同一枚举、
     * 同一来源（`actionsForIssue`），目标 = 本信封的分析目标。仅带 `code` 的
     * 诊断派生；无动作 ⇒ 键不出现。
     */
    actions?: CheckAction[];
  }>;
  /**
   * 断言汇总（passed / failed / unchecked）——**additive**。
   *
   * CLI 的 `nudo test --json` 在 case 报告本体之外并入这一段（由
   * `buildTestReport` 算，见 `@nudojs/service` 的 test-report 模块）；
   * agent 工具面此前整段缺失 ⇒ 消费方分不出「见证通过」与「见证失败」
   * （Bug 754）。两侧现在并入**同一份**计算结果。
   */
  assertions?: {
    passed: number;
    failed: number;
    unchecked: number;
  };
  /**
   * 路径错误（additive）——CLI 的 `nudo test --json` 对「路径不可用」给
   * 结构化信封；agent 工具面此前只给裸 ENOENT 文本（Bug 956）。
   */
  pathErrors?: CaseJsonPathError[];
  /**
   * 胜负判定（additive）——成功 / 失败两面**同形**：任何 `nudo test --json`
   * 信封都带 `ok`（Bug 108：此前 `.ok` 恰好只在失败时消失 ⇒ 按
   * `ok === false` 判定的消费方失效）。由 {@link finalizeCaseJson} /
   * {@link caseJsonFailureEnvelope} 写入。
   */
  ok?: boolean;
  /** 分析目标闸门错误的精确子集（additive；无闸门错误 ⇒ 不出现） */
  targetErrors?: CaseJsonPathError[];
};

/** 信封里的路径错误条目（`pathErrors[]` / `targetErrors[]` 的元素形状）。 */
export type CaseJsonPathError = {
  path: string;
  code: string;
  message: string;
  suggestion: string;
};

/** 带胜负判定的 CaseJson 信封（`nudo test --json` 的完整形状）。 */
export type CaseJsonEnvelope = CaseJson & { ok: boolean };

/**
 * 多文件 `nudo test --json` 信封（CI / monorepo）。单文件仍输出裸
 * `CaseJsonEnvelope`；多个目标（或目录展开为多个文件）输出本信封。
 */
export type CaseJsonMulti = {
  version: 1;
  kind: "multi";
  ok: boolean;
  summary: {
    files: number;
    functions: number;
    externalFunctions: number;
    cases: number;
    diagnostics: number;
    errors: number;
    passed: number;
    failed: number;
    unchecked: number;
    pathErrors?: number;
  };
  pathErrors?: CaseJsonPathError[];
  targetErrors?: CaseJsonPathError[];
  reports: CaseJsonEnvelope[];
};

function mapCase(c: CaseResult): CaseJsonCase {
  const out: CaseJsonCase = {
    name: c.name,
    args: c.argAbs.map((a: Abs) => formatShape(a)),
    result: formatShape(c.abs),
    throws: c.throwsAbs.shape.k !== "never" ? formatShape(c.throwsAbs) : null,
    source: c.source ?? null,
  };
  if (c.aggregatedFrom !== undefined) out.aggregatedFrom = c.aggregatedFrom;
  if (c.argAbs.length > 0) {
    out.argsAbs = c.argAbs.map((a: Abs) => {
      try {
        return formatAbs(a);
      } catch {
        return "unknown";
      }
    });
  }
  try {
    out.resultAbs = formatAbs(c.abs);
  } catch {
    /* skip */
  }
  if (c.intension) {
    const i = c.intension;
    out.intension = {
      ...(i.display !== undefined ? { display: i.display } : {}),
      ...(i.abs !== undefined ? { abs: i.abs } : {}),
      ...(i.absMultiline !== undefined ? { absMultiline: i.absMultiline } : {}),
      ...(i.term !== undefined ? { term: i.term } : {}),
      ...(i.pred !== undefined ? { pred: i.pred } : {}),
      ...(i.conf !== undefined ? { conf: i.conf } : {}),
    };
  }
  return out;
}

function mapFunction(f: FunctionAnalysis): CaseJsonFunction {
  const out: CaseJsonFunction = {
    name: f.name,
    loc: f.loc,
    entryOnly: f.entryOnly ?? false,
    cases: f.cases.map(mapCase),
  };
  if (f.noDeclaration) out.noDeclaration = true;
  if (f.combinedAbs) {
    out.combined = formatShape(f.combinedAbs);
    try {
      out.combinedAbs = formatAbs(f.combinedAbs);
    } catch {
      /* skip */
    }
  }
  return out;
}

export function serializeCaseJson(
  result: AnalysisResult,
  file: string,
): CaseJson {
  const functions = result.functions.map(mapFunction);
  const external = result.externalFunctions?.map((f) => ({
    name: f.name,
    fromModule: f.fromModule,
    cases: f.cases.map(mapCase),
  }));
  const caseCount =
    functions.reduce((n, f) => n + f.cases.length, 0) +
    (external ?? []).reduce((n, f) => n + f.cases.length, 0);

  const json: CaseJson = {
    version: 1,
    file,
    summary: {
      functions: functions.length,
      externalFunctions: external?.length ?? 0,
      cases: caseCount,
      diagnostics: result.diagnostics.length,
    },
    functions,
    diagnostics: result.diagnostics.map((d) => {
      const firstSuggestion = d.suggestions?.[0];
      const actions =
        d.code !== undefined
          ? actionsForIssue({
              code: d.code,
              ...(firstSuggestion !== undefined ? { suggestion: firstSuggestion } : {}),
              file,
            })
          : [];
      return {
        range: d.range,
        severity: d.severity,
        message: d.message,
        ...(d.code !== undefined ? { code: d.code } : {}),
        ...(d.suggestions ? { suggestions: d.suggestions } : {}),
        ...(d.tags ? { tags: d.tags } : {}),
        ...(d.origin ? { origin: d.origin } : {}),
        ...(actions.length > 0 ? { actions } : {}),
      };
    }),
  };
  if (external) json.externalFunctions = external;
  return json;
}

/** `pathErrors[]` / `targetErrors[]` 的条目（四字段逐字透传）。 */
function pathErrorEntries(errors: readonly CaseJsonPathError[]): CaseJsonPathError[] {
  return errors.map((e) => ({
    path: e.path,
    code: e.code,
    message: e.message,
    suggestion: e.suggestion,
  }));
}

/**
 * `nudo test --json` 信封的**胜负判定**（唯一实现）：
 * 断言无失败、无路径错误、分析诊断无 error 级条目（BUG-014：模块求值
 * 失败等 error 级诊断也挡 exit——与 check / health 的「模块级求值失败必须
 * 红」同口径）。
 */
function caseJsonOk(input: {
  failed: number;
  pathErrorCount: number;
  analysisErrors: number;
}): boolean {
  return input.failed === 0 && input.pathErrorCount === 0 && input.analysisErrors === 0;
}

/**
 * 给 case 报告本体补齐 `nudo test --json` 信封的其余字段——**CLI `nudo test
 * --json` 与 agent `nudo/test` 的同一个构造器**：
 * `assertions`（断言汇总）→ `pathErrors[]`（仅有错误时出现）→ `ok` →
 * `summary.errors`（error 级分析诊断条数；成功 / 失败两面同形）。
 *
 * 键的追加顺序是机器面契约的一部分（既有消费方按序读）⇒ 两个宿主都必须
 * 走这里，不得各自再手写一份（agent 面此前缺 `ok` / `summary.errors` ⇒
 * 失败被编码成 `undefined`，按 `ok === false` 判定的消费方判成成功）。
 */
export function finalizeCaseJson(
  json: CaseJson,
  report: TestReport,
  pathErrors: readonly CaseJsonPathError[],
  analysisErrors: number,
): CaseJsonEnvelope {
  const base: CaseJson = {
    ...json,
    assertions: {
      passed: report.passed,
      failed: report.failed,
      unchecked: report.unchecked,
    },
  };
  // 键序 = 既有 CLI 信封的追加序（assertions → pathErrors → ok →
  // summary.errors）；`--json` 的字节面是机器消费方的契约。
  if (pathErrors.length > 0) base.pathErrors = pathErrorEntries(pathErrors);
  const out: CaseJsonEnvelope = {
    ...base,
    ok: caseJsonOk({
      failed: report.failed,
      pathErrorCount: pathErrors.length,
      analysisErrors,
    }),
  };
  out.summary = { ...out.summary, errors: analysisErrors };
  return out;
}

/** 多文件信封：逐文件求和 + 路径错误聚合（`ok` = 全绿且无路径错误）。 */
export function serializeCaseJsonMulti(
  reports: readonly CaseJsonEnvelope[],
  pathErrors: readonly CaseJsonPathError[] = [],
  targetErrors: readonly CaseJsonPathError[] = [],
): CaseJsonMulti {
  const summary = {
    files: reports.length,
    functions: 0,
    externalFunctions: 0,
    cases: 0,
    diagnostics: 0,
    errors: 0,
    passed: 0,
    failed: 0,
    unchecked: 0,
  };
  for (const r of reports) {
    summary.functions += r.summary.functions;
    summary.externalFunctions += r.summary.externalFunctions;
    summary.cases += r.summary.cases;
    summary.diagnostics += r.summary.diagnostics;
    summary.errors += r.summary.errors ?? 0;
    summary.passed += r.assertions?.passed ?? 0;
    summary.failed += r.assertions?.failed ?? 0;
    summary.unchecked += r.assertions?.unchecked ?? 0;
  }
  const ok = pathErrors.length === 0 && targetErrors.length === 0 && reports.every((r) => r.ok);
  return {
    version: 1,
    kind: "multi",
    ok,
    summary: {
      ...summary,
      ...(pathErrors.length > 0 ? { pathErrors: pathErrors.length } : {}),
    },
    ...(pathErrors.length > 0 ? { pathErrors: pathErrorEntries(pathErrors) } : {}),
    ...(targetErrors.length > 0 ? { targetErrors: pathErrorEntries(targetErrors) } : {}),
    reports: [...reports],
  };
}

/**
 * `nudo test --json` 的**失败信封**（路径 / 用法 / 语法错共用一条）：与既有
 * 「路径错误」信封逐字同构（version / ok / file / summary / functions /
 * diagnostics / assertions / pathErrors）⇒ `--json` 下绝不出现「空 stdout +
 * 非零 exit」，且带 `ok:false` 与 `summary.errors`（Bug 108）。
 *
 * `targetErrors[]`（可选）= 分析目标闸门错误的**精确子集**（`--from` 路径
 * 错误不在其中）；无闸门错误 ⇒ 该字段**不出现**。
 */
export function caseJsonFailureEnvelope(
  file: string,
  failures: readonly CaseJsonPathError[],
  targetErrors?: readonly CaseJsonPathError[],
): CaseJsonEnvelope {
  return {
    version: 1,
    ok: false,
    file,
    summary: {
      functions: 0,
      externalFunctions: 0,
      cases: 0,
      diagnostics: 0,
      // `targetErrors` 是 `failures` 的**精确子集**（闸门错误同时留在
      // pathErrors）⇒ 不得重复计数。
      errors: failures.length,
      // 与 check --json 同口径的消歧字段。
      pathErrors: failures.length,
    },
    functions: [],
    diagnostics: [],
    assertions: { passed: 0, failed: 0, unchecked: 0 },
    pathErrors: pathErrorEntries(failures),
    ...(targetErrors && targetErrors.length > 0
      ? { targetErrors: pathErrorEntries(targetErrors) }
      : {}),
  };
}

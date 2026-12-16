/**
 * #152 / #176：@nudo:assume 用户引理前提与 @nudo:invariant 循环携带界
 * （文法/形参校验 + 入口种子构造）以及引理消费账本的作用域切换。
 *
 * 从 check.ts 拆出的内聚段：不依赖 check.ts 的状态。
 */

import type { parseSource as parse } from "../parse-source.ts";
import { provenanceOf, type Abs } from "../abs.ts";
import { and as pAndPred, le as lePred, type Phi, type Pred } from "../pred.ts";
import type { Term } from "../term.ts";
import {
  assumeConsumed,
  invariantConsumed,
  noteAssumeConsumed,
  noteInvariantConsumed,
  resetAssumeConsumed,
  type ConsumedInvariantSpec,
} from "../assume-ledger.ts";
import { extractFn } from "../generalize.ts";
import { contractParamNameSet } from "../format/param-surface.ts";
import {
  extractAssumeSegs,
  extractInvariantSegs,
  fnTopLevelLocalNames,
} from "../refine.ts";
import { DIAG } from "../diagnostics/diag-codes.ts";
import type { InvariantSpec } from "../state/invariant-spec.ts";
import type { CheckIssue } from "./check-report.ts";

type ParsedFile = ReturnType<typeof parse>;

/** 项里引用的绑定名（ABS-01 依赖式返回契约的名字校验） */
export function termVarNamesOf(t: Term): string[] {
  const acc = new Set<string>();
  const walk = (x: Term): void => {
    if (x.op === "var") acc.add(x.id);
    else if (x.op === "app") x.args.forEach(walk);
  };
  walk(t);
  return [...acc];
}

/** @nudo:assume / @nudo:invariant 共用的**可锚定面**（#165 单源）：形参
 *  （契约形参名 ∪ AST 形参名）∪ 函数体顶层局部绑定（const/let/var
 *  Identifier 名）。局部绑定走 SSA 语义：引理作用于绑定值，从定义点到
 *  作用域尾。surface = 锚定名的逗号串（诊断的 expected/suggestion 用）。 */
export function anchorSurfaceOf(
  meta: ReturnType<typeof extractFn>,
): { bindable: Set<string>; surface: string } {
  const bindable = new Set<string>([
    ...contractParamNameSet(meta?.formals ?? []),
    ...(meta?.params ?? []),
    ...fnTopLevelLocalNames(meta?.body),
  ]);
  return { bindable, surface: [...bindable].join(", ") };
}

/**
 * `@nudo:assume <param> <= <param>`（`>=` 已在 refine 翻转为 le）：
 * - 文法外形态（`<` / `>` / `==`、字面量界）→ error nudo:assume-invalid（不折）
 * - 引用名不在锚定函数形参 ∪ 函数体顶层局部绑定（#165）→ error
 *   nudo:assume-invalid（消息口径仿 nudo:contract-param-mismatch）；
 *   局部绑定 SSA 语义：引理作用于绑定值，从定义点到作用域尾
 * 合法段构造 le(termVar(lhs), termVar(rhs))（param 契约 Abs 同锚定口径），
 * pAnd 成 Phi 供目标函数入口求值种子（withAssumePremises，不随调用链继承）。
 * display = 合法段原文（`d <= max`），供证明成功时的审计标注
 * （nudo:assume-relied——assume 是用户公理，依赖面必须上屏可见）。
 * premises = 与 display 同序的前提对象（#367：审计归因按**对象身份**认
 * 「本次证明消费过哪条引理」——代数核记账记的就是这些对象）。
 * 无 assume 行（或全部非法不折）→ undefined（零行为变化）。
 */
export function assumePremisesPhiOf(
  name: string,
  source: string,
  file: ParsedFile,
  issues: CheckIssue[],
): { phi: Phi; display: string[]; premises: Pred[] } | undefined {
  const segs = extractAssumeSegs(source, name);
  if (segs.length === 0) return undefined;
  const meta = extractFn(source, name, file);
  const { bindable, surface } = anchorSurfaceOf(meta);
  const preds: Pred[] = [];
  const display: string[] = [];
  for (const seg of segs) {
    // Bug 374：位置 = 出错指令行（不是函数声明行 / 文件首行）
    const pos =
      seg.line !== undefined
        ? { line: seg.line, ...(seg.column !== undefined ? { column: seg.column } : {}) }
        : {};
    if (seg.kind === "bad") {
      issues.push({
        severity: "error",
        code: DIAG.assumeInvalid,
        message: `${name}: malformed @nudo:assume '${seg.raw}' (expected <expr> <= <expr> or <expr> >= <expr>; expr = name / number / name ± number)`,
        actual: seg.raw,
        expected: "<expr> <= <expr>",
        suggestion:
          "cross-variable lemmas: @nudo:assume d <= max — arithmetic: @nudo:assume i + 1 <= n — constant bounds: sidecar number().le(10)",
        fn: name,
        ...pos,
      });
      continue;
    }
    const bad = [...seg.lhsNames, ...seg.rhsNames].filter((n) => !bindable.has(n));
    if (bad.length > 0) {
      issues.push({
        severity: "error",
        code: DIAG.assumeInvalid,
        message: `${name}: @nudo:assume name(s) not bound as parameters or top-level locals (${bad.join(", ")})`,
        actual: bad.join(", "),
        expected: surface || "(no params/locals)",
        suggestion: `reference one of: ${surface || "(no params or top-level locals)"}`,
        fn: name,
        ...pos,
      });
      continue;
    }
    // ABS-01：表达式项直接进 Pred（`i + 1 <= n` ⇒ le(i+1, n)）
    preds.push(lePred(seg.lhsTerm, seg.rhsTerm));
    // ok 段已 le 规范化（`>=` 解析期翻转）——display 用规范形重建
    display.push(`${seg.lhs} <= ${seg.rhs}`);
  }
  if (preds.length === 0) return undefined;
  return { phi: pAndPred(...preds), display, premises: preds };
}

/**
 * 真 unknown（引擎债）判据：shape 恰为 `unknown`，**或** sum 里含真 unknown
 * 成员（`unknown` 是顶类型 ⇒ 含 unknown 的 union 语义上就是 unknown）。
 *
 * BUG-137：旧判据只认裸 `unknown` ⇒ `unknown | null`（env 对未建模宿主对象
 * 的建模形态，如 `document.getElementById`）**不报**引擎债诊断 ⇒ 同一个
 * `document` 对象上「一个报一个不报」；而 docs/design/cli-semantics.md 明文
 * **禁止**「在 check 中对 unknown（失败）静默通过而不报引擎债相关诊断」。
 * 带 `lit` term 的 unknown 是有值证据（`undefined` 值 / 契约字面量成员，
 * Bug 22 口径）⇒ 排除。
 */
export function isTrueUnknownAbs(a: Abs | undefined): boolean {
  if (!a) return false;
  if (a.shape.k === "unknown") {
    // BUG-276：显式 `unknown` 注解带 provenance=declared——它是源码事实，
    // 不是「分析没拿到信息」的引擎债。嵌套对象槽 / union 成员同样生效。
    if (provenanceOf(a) === "declared") return false;
    return a.term?.op !== "lit";
  }
  if (a.shape.k === "sum") return a.shape.members.some((m) => isTrueUnknownAbs(m));
  return false;
}

/**
 * 在指定的引理账本下跑一段判定。账本是**函数级**动态状态（函数循环里每个
 * 入口求值前清账；返回后置判定的 Φ 侧会就地读写）⇒ 推迟到循环之后的判定
 * 重跑前要装回那个函数的账本，跑完还原外层。账本只进归因
 * （nudo:assume-relied / nudo:invariant-relied），不影响任何判定结论。
 */
export function withAssumeLedger<R>(
  ledger: { assume: readonly Pred[]; invariant: readonly ConsumedInvariantSpec[] },
  body: () => R,
): R {
  const load = (l: typeof ledger): void => {
    resetAssumeConsumed();
    for (const p of l.assume) noteAssumeConsumed(p);
    for (const s of l.invariant) noteInvariantConsumed(s);
  };
  const saved = { assume: [...assumeConsumed()], invariant: [...invariantConsumed()] };
  load(ledger);
  try {
    return body();
  } finally {
    load(saved);
  }
}

/**
 * `@nudo:invariant <name><path> <rel> <number>`（如 `dp[*][*] >= 0`）：
 * - 文法外形态（`==`、字面量缺号、非 `[*]`/`.ident` 路径）→ warning
 *   nudo:invariant-invalid（不折；warning 而非 assume 的 error——循环界
 *   声明错只损失该引理的证明力，不产生假面）
 * - 引用名不在锚定函数形参 ∪ 函数体顶层局部绑定 → 同码 warning
 *   （消息口径仿 nudo:assume-invalid）
 * 合法段构造 InvariantSpec 供目标函数入口求值种子（withInvariantSpecs，
 * 不随调用链继承——callee 帧清空）。消费方：exec/runtime/invariant-apply.ts
 * 在循环 join/宽化位（widenLoopJoin / widenFinal）按绑定名实施强化。
 * display = 合法段规范形原文，供证明成功时的审计标注
 * （nudo:invariant-relied——与 assume 同为用户公理，依赖面必须上屏可见）。
 * 无 invariant 行（或全部非法不折）→ undefined（零行为变化）。
 * 注：generalize L0 键不含 specs（与 assume 前提同款）⇒ 种子非平凡时
 * generalizeFromAst 绕过 L0（既不读也不写）：种子的折后界不得经缓存泄漏给
 * 无种子上下文，无种子条目的复用也不得让种子求值跳过实施/账本回填。
 */
export function invariantSpecsOf(
  name: string,
  source: string,
  file: ParsedFile,
  issues: CheckIssue[],
): { specs: InvariantSpec[]; display: string[] } | undefined {
  const segs = extractInvariantSegs(source, name);
  if (segs.length === 0) return undefined;
  const meta = extractFn(source, name, file);
  const { bindable, surface } = anchorSurfaceOf(meta);
  const specs: InvariantSpec[] = [];
  const display: string[] = [];
  for (const seg of segs) {
    // Bug 374：位置 = 出错指令行（不是函数声明行 / 文件首行）
    const pos =
      seg.line !== undefined
        ? { line: seg.line, ...(seg.column !== undefined ? { column: seg.column } : {}) }
        : {};
    if (seg.kind === "bad") {
      issues.push({
        severity: "warning",
        code: DIAG.invariantInvalid,
        message: `${name}: malformed @nudo:invariant '${seg.raw}' (expected <name><path> <rel> <expr>; path = [*] or .member steps, expr = number / name / name ± number)`,
        actual: seg.raw,
        expected: "<name><path> <rel> <expr>",
        suggestion:
          "loop-carried bounds: @nudo:invariant dp[*][*] >= 0 — relational: @nudo:invariant i < n — scalar: @nudo:invariant last >= 1",
        fn: name,
        ...pos,
      });
      continue;
    }
    const badNames = [seg.name, ...seg.rhsNames].filter((n) => !bindable.has(n));
    if (badNames.length > 0) {
      issues.push({
        severity: "warning",
        code: DIAG.invariantInvalid,
        message: `${name}: @nudo:invariant name not bound as a parameter or top-level local (${badNames.join(", ")})`,
        actual: badNames.join(", "),
        expected: surface || "(no params/locals)",
        suggestion: `reference one of: ${surface || "(no params or top-level locals)"}`,
        fn: name,
        ...pos,
      });
      continue;
    }
    // ABS-01：右端可以是变量 / 简单算术（`i < n`）——rhs 项优先于常数读数
    specs.push({
      name: seg.name,
      path: seg.path,
      rel: seg.rel,
      value: seg.value ?? 0,
      rhs: seg.rhsTerm,
    });
    display.push(seg.display);
  }
  if (specs.length === 0) return undefined;
  return { specs, display };
}

/**
 * `rel(...)` / `@nudo:contract return <rel> x` 的**调用点**静态化（可判定子集）。
 *
 * 返回后置的关系义务在入口符号面通常是 `unproven-return`（warning）——关系
 * 右端引用的是被调方形参，而调用点上的实参是具体值。这里在调用点把关系式
 * 右端**可确定**的部分代换成常量界，再交给既有返回证明通道（`assertImplies` /
 * `checkReturnConstraint`）裁决：
 *
 * - 形参实参是精确有限数值字面量（含 `x ± 常量` 的算术项）⇒ 关系右端折叠
 *   为数值常量，构造等价的常量界谓词（`return > 5` 等）；
 * - 实参是符号 / 非字面量 / 复合未知、或引用非形参名字 ⇒ 返回 `undefined`
 *   （调用方保留原关系约束 → 既有 `unproven-return`，fail-closed 不猜）；
 * - 只改检查面派生约束，不改 `constraintToEntryAbs` / 投影面语义（`rel` 仍是
 *   check-only、guard/schema/standard 仍 fail-closed unsupported）。
 */
import type { Abs } from "../abs.ts";
import { absNumLit } from "../abs.ts";
import { SELF, type NudoConstraint } from "../contract/constraint-core.ts";
import type { Pred } from "../pred.ts";
import type { Term } from "../term.ts";

function finiteNum(v: number | undefined): number | undefined {
  return v !== undefined && Number.isFinite(v) ? v : undefined;
}

function evalConcreteTerm(
  term: Term,
  lookup: (name: string) => Abs | undefined,
): number | undefined {
  switch (term.op) {
    case "lit":
      return typeof term.value === "number" ? finiteNum(term.value) : undefined;
    case "var": {
      const arg = lookup(term.id);
      return finiteNum(arg ? absNumLit(arg) : undefined);
    }
    case "app": {
      if (term.args.length !== 2) return undefined;
      // @nudo:contract 关系右端文法只产出 `+` / `-`（parseArithExpr）
      if (term.fn !== "+" && term.fn !== "-") return undefined;
      const a = evalConcreteTerm(term.args[0]!, lookup);
      const b = evalConcreteTerm(term.args[1]!, lookup);
      if (a === undefined || b === undefined) return undefined;
      return finiteNum(term.fn === "+" ? a + b : a - b);
    }
    default:
      return undefined;
  }
}

/**
 * 调用点可判定时返回把 `relational` 常量化的等价约束；不可判定返回 undefined。
 *
 * `paramNames`：被调方源码形参名（与 `args` 位置对齐；解构/rest 占位名不会
 * 命中名字查找 ⇒ 自动 fail-closed）。
 */
export function resolveRelationalConstraintAtCall(
  constraint: NudoConstraint,
  args: readonly Abs[],
  paramNames: readonly string[],
): NudoConstraint | undefined {
  const rel = constraint.relational;
  if (!rel) return undefined;
  const argsByName = new Map<string, Abs>();
  const n = Math.min(paramNames.length, args.length);
  for (let i = 0; i < n; i++) {
    const name = paramNames[i];
    if (name !== undefined && name.length > 0) argsByName.set(name, args[i]!);
  }
  const rhs = evalConcreteTerm(rel.term, (name) => argsByName.get(name));
  if (rhs === undefined) return undefined;
  // 原约束可能还有其它 preds（合取）；保留它们并追加常量界谓词
  const pred: Pred = {
    op: rel.rel,
    a: { op: "var", id: SELF },
    b: { op: "lit", value: rhs },
  };
  const { relational: _relational, ...rest } = constraint;
  return { ...rest, preds: [...constraint.preds, pred] };
}

/**
 * 契约执法共享决策（leaf）：来源分档 / conflict 过滤 / 参数位映射 /
 * 返回显示来源 / drift 点拓宽判定单点实现。
 *
 * 只消费叶子模块（constraint / param-surface / leq / refine / projection /
 * widen-observation），**不 import contract.ts**，避免与 effectiveContract
 * 所在模块形成环（check-core-deps 对 type-only import 也计数）。
 * 本模块不对外导出（仅 core 内部消费）。
 */

import type { Abs } from "../abs.ts";
import { type NudoConstraint } from "./constraint-core.ts";
import { derefConstraint, union } from "./constraint-builders.ts";
import { constraintToEntryAbs } from "./constraint-instantiate.ts";
import {
  contractParamNameSet,
  locateContractParam,
  type FormalParam,
} from "../format/param-surface.ts";
import { leqAbs } from "../leq.ts";
import {
  extractRefineReturnFromSource,
  type RefineResolveOpts,
} from "../refine.ts";
import { isPointConstraint, widenObservationAbs } from "../widen-observation.ts";
import { joinThenProject } from "./projection.ts";

/**
 * 有效契约（EffectiveContract）的最小结构面：本模块不 import contract.ts，
 * 调用方传入的 EffectiveContract 结构兼容。
 */
export type ContractDecisionView = {
  source: string;
  params: ReadonlyArray<{ param: string; constraint: NudoConstraint }>;
  returns?: { constraint: NudoConstraint };
  conflict?: { params: ReadonlyArray<string>; returns?: boolean };
  /** 依赖包契约：简单形参按声明顺序映射到实现形参位（不按名匹配）。 */
  positionalParams?: boolean;
};

/**
 * §3.3 执法分档：只有 handwritten 契约执法；generated 段是事实快照
 * （由 nudo:contract-drift 覆盖）、implicit 无契约。
 */
export function isEnforcedContract<T extends { source: string }>(
  eff: T | null | undefined,
): eff is T & { source: "handwritten" } {
  return eff !== null && eff !== undefined && eff.source === "handwritten";
}

/**
 * 执法面参数契约：仅 handwritten，且跳过 conflict 位（契约本身不可满足时
 * 该位不执法，由 fn 级 nudo:contract-conflict 覆盖）。
 */
export function enforcedContractParams<T extends ContractDecisionView>(
  eff: T | null | undefined,
): ReadonlyArray<T["params"][number]> {
  if (!eff || eff.source !== "handwritten") return [];
  const conflicts = eff.conflict?.params;
  if (!conflicts || conflicts.length === 0) return eff.params;
  const conflictSet = new Set(conflicts);
  return eff.params.filter((p) => !conflictSet.has(p.param));
}

/**
 * 执法面返回契约：仅 handwritten、有 returns、且返回位非 conflict。
 * 返回 undefined = 不执法（调用方跳过返回后置检查）。
 */
export function enforcedReturnConstraint<T extends ContractDecisionView>(
  eff: T | null | undefined,
): NudoConstraint | undefined {
  if (!eff || eff.source !== "handwritten") return undefined;
  if (!eff.returns || eff.conflict?.returns) return undefined;
  return eff.returns.constraint;
}

/**
 * 契约形参名 ∉ 形参表面（C4.5 口径）：展示名 ∪ 契约面名（解构顶层绑定名 /
 * rest 裸名 / 嵌套点路径）之外的契约形参名 = 对不上的名字。冲突位（合取
 * 不可满足）不算对不上——它由 nudo:contract-conflict 报。
 *
 * 同文件路径与跨模块桥接路径共用（Bug 1023）⇒ 两边口径不再分叉。
 */
export function unmatchedContractParams<T extends ContractDecisionView>(
  eff: T,
  formalDisplay: string[],
  formals: FormalParam[],
): string[] {
  const contractNames = contractParamNameSet(formals);
  const display = new Set(formalDisplay);
  const conflictNames = new Set(eff.conflict?.params ?? []);
  return eff.params
    .map((p) => p.param)
    .filter(
      (p) =>
        p &&
        !display.has(p) &&
        !contractNames.has(p) &&
        !conflictNames.has(p),
    );
}

/** 参数位定位结果（display 名直接命中 / formals locateContractParam） */
export type ContractParamSlot = {
  index: number;
  /** 展示名直接命中（true）；经 locateContractParam 命中（false） */
  direct: boolean;
  field?: string;
  fieldPath?: string[];
  rest?: boolean;
  fieldIndex?: number;
};

/**
 * 契约参数名 → 形参位（与 scan/case/face 共用单点规则）：
 * 1. 展示名直接命中 → 该位；
 * 2. 否则走 locateContractParam（默认参 / rest / 解构绑定名 / 嵌套点路径）。
 */
export function locateContractParamSlot(
  contractName: string,
  paramNames: readonly string[],
  formals?: readonly FormalParam[],
): ContractParamSlot | undefined {
  const idx = paramNames.indexOf(contractName);
  if (idx >= 0) {
    const formal = formals?.[idx];
    return {
      index: idx,
      direct: true,
      ...(formal?.kind === "rest" ? { rest: true } : {}),
    };
  }
  if (!formals || formals.length === 0) return undefined;
  const hit = locateContractParam(formals as FormalParam[], contractName);
  if (!hit) return undefined;
  return {
    index: hit.index,
    direct: false,
    ...(hit.field !== undefined ? { field: hit.field } : {}),
    ...(hit.fieldPath !== undefined ? { fieldPath: hit.fieldPath } : {}),
    ...(hit.rest === true ? { rest: true } : {}),
    ...(hit.fieldIndex !== undefined ? { fieldIndex: hit.fieldIndex } : {}),
  };
}

export type ContractParamBinding = {
  index: number;
  param: string;
  constraint: NudoConstraint;
  /** locate 命中的展示名（对象槽 / 数组元素名） */
  field?: string;
  /** 对象槽 / 点路径投影（数组解构按 fieldIndex 寻址时默认无 fieldPath） */
  fieldPath?: string[];
  rest?: boolean;
  fieldIndex?: number;
  direct: boolean;
};

export type ContractParamBindingsOpts = {
  /**
   * 数组解构命中是否需要把 field 退回单段 fieldPath：
   * - false（默认，调用点执法口径）：数组解构走 fieldIndex，fieldPath 保持
   *   undefined（Bug 8：否则 `[x]` 契约被投影成对象槽 `x` ⇒ missing field 假红）；
   * - true（case 见证口径，保持既有行为）：fieldPath 回落 `[field]`。
   */
  arrayFieldAsPath?: boolean;
};

/**
 * 有效契约 → 执法参数绑定表：仅 handwritten，跳过 conflict 位；映射规则
 * 与 locateContractParamSlot 同源（C4.1）。无 formals 时仅精确展示名命中
 * （contract-face 的 exact-name-only 面）。
 */
export function contractParamBindings<T extends ContractDecisionView>(
  eff: T | null | undefined,
  paramNames: readonly string[],
  formals?: readonly FormalParam[],
  opts: ContractParamBindingsOpts = {},
): ContractParamBinding[] {
  const entries: ContractParamBinding[] = [];
  const positional = eff?.positionalParams === true;
  let positionalIndex = 0;
  for (const { param, constraint } of enforcedContractParams(eff)) {
    if (!param) continue;
    const simple = !param.includes(".") && !param.startsWith("...");
    const positionalSlot =
      positional && simple && positionalIndex < paramNames.length
        ? ({ index: positionalIndex, direct: true } as ContractParamSlot)
        : undefined;
    if (positional && simple) positionalIndex++;
    const slot =
      positionalSlot ??
      (positional && simple ? undefined : locateContractParamSlot(param, paramNames, formals));
    if (!slot) continue;
    const fieldPath =
      slot.fieldPath ??
      (slot.field !== undefined &&
      (opts.arrayFieldAsPath === true || slot.fieldIndex === undefined)
        ? [slot.field]
        : undefined);
    entries.push({
      index: slot.index,
      param,
      constraint,
      ...(slot.field !== undefined ? { field: slot.field } : {}),
      ...(fieldPath !== undefined ? { fieldPath } : {}),
      ...(slot.rest ? { rest: true } : {}),
      ...(slot.fieldIndex !== undefined ? { fieldIndex: slot.fieldIndex } : {}),
      direct: slot.direct,
    });
  }
  return entries;
}

/**
 * BUG-197：契约级可选位（constraint.isOptional）→ 形参位次表。
 * 仅 handwritten 执法面；位次映射与 contractParamBindings 同一套规则，
 * 本地调用与跨文件调用共用 ⇒ 两面同口径。
 */
export function enforcedContractOptionalIndexes<T extends ContractDecisionView>(
  eff: T | null | undefined,
  paramNames: readonly string[],
  formals?: readonly FormalParam[],
): ReadonlySet<number> {
  const optional = new Set<number>();
  for (const b of contractParamBindings(eff, paramNames, formals)) {
    if (b.constraint.isOptional === true) optional.add(b.index);
  }
  return optional;
}

/** 返回契约显示 / 来源判定（#378：源码指令 vs 侧车 fn() 返回槽） */
export type ReturnContractDisplay = {
  display: string;
  contractSource: "directive" | "sidecar";
};

/**
 * 规范返回契约显示/来源：源码声明名优先（既有输出契约零改动）；侧车
 * 合取无名单 → 调用方提供的组合式显示回落；来源判定写 returnContracts。
 */
export function resolveReturnContractDisplay(
  source: string,
  fnName: string,
  formatFallback: () => string,
  opts: RefineResolveOpts = {},
): ReturnContractDisplay {
  const named = extractRefineReturnFromSource(source, fnName, opts);
  return {
    display: named?.name ?? formatFallback(),
    contractSource: named ? "directive" : "sidecar",
  };
}

// ---------------------------------------------------------------------------
// nudo:contract-drift：语义域比较（BUG-029 规范化 + BUG-199 点拓宽）
// ---------------------------------------------------------------------------

/** 展平嵌套 union 成员（`union(union(lit1,lit2),lit3)` ⇒ 叶子成员表） */
function flatMembers(c: NudoConstraint): NudoConstraint[] {
  const d = derefConstraint(c);
  if (d.members === undefined) return [d];
  const out: NudoConstraint[] = [];
  for (const m of d.members) out.push(...flatMembers(m));
  return out;
}

/**
 * drift 比较前的规范化（BUG-029）：同一域的不同 union 拼写必须落到同一
 * Abs 形态再比语义（设计：drift 比语义，不比源码字符串）。
 */
function normalizeForDrift(c: NudoConstraint): NudoConstraint {
  const d = derefConstraint(c);
  if (d.members === undefined) return d;
  const flat = flatMembers(d);
  if (flat.length === d.members.length) return d;
  return union(...flat);
}

/** drift 展示/比较用 entry Abs（规范化后进 constraintToEntryAbs） */
export function driftEntryAbs(c: NudoConstraint, name: string): Abs {
  return constraintToEntryAbs(normalizeForDrift(c), name);
}

/** 两侧约束语义相等（经 entry Abs 的双向 leqAbs，不比字符串） */
export function sameContractDomain(
  a: NudoConstraint,
  b: NudoConstraint,
  name: string,
): boolean {
  const ea = constraintToEntryAbs(normalizeForDrift(a), name);
  const eb = constraintToEntryAbs(normalizeForDrift(b), name);
  return leqAbs(ea, eb).ok && leqAbs(eb, ea).ok;
}

/**
 * drift 判据 = 「`--emit` 会不会改写这一位」（BUG-199）：
 * 固化段 == 今日原始域，或 == 今日点拓宽域（`--emit` 自己的产物），
 * 都算新鲜；多值观测域不拓宽（`union(lit…)` 被 `number()` 吸收是真漂移）。
 */
export function contractDomainMatchesPersisted(
  todayC: NudoConstraint,
  persistedC: NudoConstraint,
  name: string,
  evidence: readonly Abs[],
): boolean {
  if (sameContractDomain(todayC, persistedC, name)) return true;
  if (!isPointConstraint(todayC)) return false;
  const widenedC = joinThenProject(evidence.map((a) => widenObservationAbs(a)));
  return widenedC !== undefined && sameContractDomain(widenedC, persistedC, name);
}

/**
 * dts 主签名 / HOF / 契约证据 / 参数位渲染。
 *
 * 声明通道只发布 **JavaScript 可表达**的签名：函数 / 方法的形参名、可选性、
 * 默认值证据、剩余参数、返回 Abs。TypeScript 专有的注解发布（形参注解 /
 * 返回注解 / 类型谓词 / `this` 接收者 / 重载子句）不属于本通道——`.ts` 输入
 * 的声明权威是 `tsc`（见 `export/dts-authority.ts`）。
 */
import type { Abs, LiteralValue, Pred } from "@nudojs/core";
import {
  collectAbsFreeVars,
  substAbs,
} from "@nudojs/core";
import { isJsBindingIdent, tsTypeRefsOfText } from "@nudojs/core/internal";
import type { CaseResult, FunctionAnalysis } from "../analyzer.ts";
import { absToTSTypeIr } from "./dts-context.ts";
import {
  renderDtsParams,
  type DtsModuleSurface,
  type DtsParam,
  type DtsReturnWiden,
} from "./dts-ir.ts";
import { isNoInfoType, sanitizeParamName } from "./dts-text.ts";
import {
  chooseContractOnlyParamRoute,
  chooseContractOnlyReturnRoute,
  resolveEntryAbs,
  widenForSite,
} from "./semantic/index.ts";
import {
  contractPublicationKind,
  dropUndefinedArmAbs,
  isDeclaredAnyAbs,
  isOptionalParamSlot,
  optionalContractParamRenderAbs,
  predicateLiteralValues,
} from "./semantic/decisions.ts";
import { buildHofConjunction, planMainEntry, type HofConjunction } from "./semantic/entry-plan.ts";
import {
  bindingPatternText,
  contractParamMap,
  declaredParams,
  getParamName,
  lookupContractSlot,
  paramDefaultType,
  patternNameFromPaths,
  patternObservedKeys,
  sourceKeyOf,
} from "./semantic/param-slots.ts";
export {
  bindingPatternText,
  contractParamMap,
  declaredParams,
  getParamName,
  insertNestedSlot,
  lookupContractSlot,
  paramDefaultType,
  patternNameFromPaths,
  patternObservedKeys,
  type ContractSlot,
  type DeclaredParam,
} from "./semantic/param-slots.ts";
export { unifyHofWithContract } from "./semantic/decisions.ts";
import type { DtsContractFace } from "./semantic/evidence.ts";
export type { ContractParam, DtsContractFace } from "./semantic/evidence.ts";
import { domainEvidenceCases } from "./domain-cases.ts";

export const predLiteralSet = predicateLiteralValues;

/** α / B:param → TS 类型参数名（`B:transform` → `B_transform`）。 */
function tsTypeParamName(id: string): string {
  let n = id.replace(/[^A-Za-z0-9_$]/g, "_");
  if (!/^[A-Za-z_$]/.test(n)) n = `T_${n}`;
  if (n.length === 0) n = "T";
  return n;
}

/** case 结果 Abs */
function caseResultAbs(c: CaseResult): Abs {
  return c.abs;
}

/** JS 字面量值 → TS 类型字面量（`42` / `"s"` / `true` / `null` / `undefined`） */
export function tsLiteralType(v: LiteralValue): string {
  if (v === null) return "null";
  if (v === undefined) return "undefined";
  switch (typeof v) {
    case "string":
      return JSON.stringify(v);
    case "boolean":
      return String(v);
    case "number":
      // NaN / ±Infinity 不是 TS 类型名 → 基类型
      return Number.isFinite(v) ? String(v) : "number";
    case "bigint":
      return `${String(v)}n`;
    default:
      return "unknown";
  }
}

export function contractLiteralTSType(a: Abs): string | undefined {
  if (a.shape.k === "sum") {
    const members = (a.shape as { members: Abs[] }).members;
    const parts: string[] = [];
    for (const m of members) {
      const s = contractLiteralTSType(m);
      if (s === undefined) return undefined;
      parts.push(s);
    }
    const uniq = [...new Set(parts)];
    if (uniq.length === 0) return undefined;
    return uniq.length === 1 ? uniq[0]! : uniq.join(" | ");
  }
  if (a.term === undefined) return undefined;
  const set = predLiteralSet(a.pred, a.term);
  if (set === undefined || set.length === 0) {
    // **nullish** 字面量在 **term** 里（`lit(null)` / `lit(undefined)`）。
    if (a.term.op === "lit" && (a.term.value === null || a.term.value === undefined)) {
      return tsLiteralType(a.term.value);
    }
    return undefined;
  }
  const parts = [...new Set(set.map(tsLiteralType))];
  if (parts.length === 1) return parts[0]!;
  return parts.join(" | ");
}

export function contractAnyTSType(a: Abs): string | undefined {
  if (a.shape.k !== "any" || a.term?.op !== "var") return undefined;
  if (a.term.id.startsWith("bind:") || a.term.id.startsWith("B:")) return undefined;
  return "any";
}

export function contractReturnTSType(a: Abs, typeVars?: Map<string, string>): string {
  const kind = contractPublicationKind(a);
  if (kind === "any") {
    const anySlot = contractAnyTSType(a);
    if (anySlot !== undefined) return anySlot;
  }
  if (kind === "literal") {
    const lit = contractLiteralTSType(a);
    if (lit !== undefined) return lit;
  }
  return absToTSTypeIr(widenForSite(a, "contractReturn"), typeVars);
}

export function restParamType(
  widened: Abs,
  isRest: boolean,
  typeVars?: Map<string, string>,
): string {
  if (!isRest) return absToTSTypeIr(widened, typeVars);
  if (widened.shape.k === "arr") return absToTSTypeIr(widened, typeVars);
  const ts = absToTSTypeIr(widened, typeVars);
  return widened.shape.k === "sum" || widened.shape.k === "fn" ? `(${ts})[]` : `${ts}[]`;
}

/** 同参数位多 case 的 Abs join + 逆变 widen → TS 串（rest 位提升为数组类型） */
export function paramTypeFromAbs(members: Abs[], isRest = false): string {
  if (members.length === 0) return isRest ? "unknown[]" : "unknown";
  // 声明位置的 any 吸收同位的全部观测（`any ∪ T ≡ any`）：joined 前的成员
  // 判据与 dts-type 的 any 原文投影同源。
  if (!isRest && members.some(isDeclaredAnyAbs)) return "any";
  const joined = resolveEntryAbs({ observed: members }).abs ?? members[0]!;
  return restParamType(widenForSite(joined, "param"), isRest);
}

/** 返回位 Abs：combinedAbs 优先，否则 join case 结果 Abs */
export function returnAbsOf(fn: FunctionAnalysis): Abs | undefined {
  if (fn.combinedAbs) return fn.combinedAbs;
  const results = fn.cases.map(caseResultAbs);
  if (results.length > 0) return resolveEntryAbs({ observed: results }).abs;
  return undefined;
}

/**
 * dts 投影上下文（模块面）：默认值证据按函数名查（`surface.paramDefaults`）。
 * 保留为公开类型以兼容既有 import；JS 通道不再有注解发布位。
 */
export type DtsProjectionCtx = {
  surface?: DtsModuleSurface;
};

export function contractParamType(
  a: Abs,
  isRest: boolean,
  typeVars?: Map<string, string>,
): string {
  const kind = contractPublicationKind(a, isRest);
  if (kind === "any") {
    const anySlot = contractAnyTSType(a);
    if (anySlot !== undefined) return anySlot;
  }
  if (kind === "literal") {
    const lit = contractLiteralTSType(a);
    if (lit !== undefined) return lit;
  }
  return restParamType(widenForSite(a, "contractParam"), isRest, typeVars);
}

export function dropUndefinedArm(a: Abs): Abs {
  return dropUndefinedArmAbs(a);
}

/** 契约参数位 → 渲染用 Abs（可选位去掉 undefined 臂，见 `dropUndefinedArm`） */
export function contractParamRenderAbs(hit: { abs?: Abs; optional?: boolean }): Abs | undefined {
  return optionalContractParamRenderAbs(hit);
}

export type MainSignature = {
  /** 渲染后的参数声明（含 `?` / `...rest`），如 `["x: number", "y?: string"]` */
  params: string[];
  /** 参数声明事实（签名 IR 打印器的输入） */
  paramSlots: DtsParam[];
  /** 去重后的参数名（JSDoc @param 与渲染共用，保证一致） */
  paramNames: string[];
  /** 各参数位 widen 后的 TS 类型串（JSDoc 与精确度比对用） */
  paramTypes: string[];
  /** widen 后的返回类型串 */
  returnType: string;
  /** 返回位 widen 来源（observed / scalar） */
  returnWiden?: DtsReturnWiden;
  /** ABS-03：契约面推导出的类型形参（只含被形参 / 返回位引用的变元） */
  typeParams?: string[];
  /** ABS-14 PR4b：类型形参名 → TS `extends` 约束（只含可表达的简单界） */
  constraints?: ReadonlyMap<string, string>;
};

export function absUnionUndefined(a: Abs): string {
  const ts = absToTSTypeIr(a);
  return `${a.shape.k === "sum" || a.shape.k === "fn" ? `(${ts})` : ts} | undefined`;
}

/**
 * JS 输入的「无返回值函数」返回位：tsc 对函数体里没有任何 `return <表达式>`
 * 的函数推断 `void`（`FunctionAnalysis.returnsNoValue`），而不是 `undefined`——
 * 两者不可互换（子类 `noRet(): void {}` 对着基类声明的 `undefined` 吃
 * TS2416；`const u: undefined = noRet()` 反向假绿）。async 同规则
 * （`Promise<void>`）。
 *
 * 只作用于**观测 / 推断**出的返回位，且返回域恰为 `undefined`；返回域是
 * 联合、`never`（必抛）或任何别的类型 ⇒ 原样。
 */
export function voidAwareReturnText(text: string, fn: Pick<FunctionAnalysis, "returnsNoValue">): string {
  if (fn.returnsNoValue !== true) return text;
  if (text === "undefined") return "void";
  return text === "Promise<undefined>" ? "Promise<void>" : text;
}

/** ABS-03 / ABS-11：契约面类型形参（契约 + 未覆盖位的 HOF 变元）。 */
function contractTypeVarsWithHof(
  contract: DtsContractFace | undefined,
  hof: HofConjunction,
): Map<string, string> {
  if (!contract) return new Map();
  const contractNames = new Set(contract.params.map((p) => p.name));
  const merged: DtsContractFace = {
    params: [
      ...contract.params,
      ...[...hof.hofByParam.entries()]
        .filter(([name]) => !contractNames.has(name))
        .map(([name, hofAbs]) => ({ name, abs: substAbs(hofAbs, hof.hofSubst) })),
    ],
    ...(contract.return ? { return: contract.return } : {}),
  };
  return contractTypeVarsOf(merged);
}

/** Observed 参数位 Abs → TS 文本（声明位置 any 吸收同位观测）。 */
function renderObservedParamText(observedAbs: Abs | undefined, isRest: boolean): string {
  if (observedAbs === undefined) return isRest ? "unknown[]" : "unknown";
  if (!isRest && isDeclaredAnyAbs(observedAbs)) return "any";
  return restParamType(observedAbs, isRest);
}

export function computeMainSignature(
  fn: FunctionAnalysis,
  contract?: DtsContractFace,
  surface?: DtsModuleSurface,
): MainSignature {
  const plan = planMainEntry(fn, contract, surface);
  const typeVars = contractTypeVarsWithHof(contract, plan.hof);
  const slots: DtsParam[] = [];
  const paramNames: string[] = [];
  const paramTypes: string[] = [];
  const usedNames = new Set<string>();
  for (const decision of plan.params) {
    const {
      index: i,
      decl,
      isRest,
      rawName,
      members,
      contractHit,
      contractRender,
      defaultType,
      observedAbs,
      hofParamAbs,
      route: paramRoute,
      optional,
    } = decision;
    const typeStr =
      paramRoute === "contract" && contractRender
        ? contractParamType(contractRender, isRest, typeVars)
        : paramRoute === "hof" && hofParamAbs
          ? restParamType(hofParamAbs, isRest, typeVars)
          : paramRoute === "annotation" && defaultType !== undefined
            ? defaultType
            : renderObservedParamText(observedAbs, isRest);
    // 声明名：解构形参用**绑定模式**形态 `{ a, b }`（公共 API 声明不该出现
    // 求值占位 `_p0`；Bug 538）。键不全时回落占位名——模式形态与类型不匹配
    // 会产出不可编译的 .d.ts。
    const patternKeys = contractHit.abs ? contractHit.keys : patternObservedKeys(members);
    // 绑定被覆盖 = 契约键正好是该绑定名，或该绑定是内层路径的**中间对象**。
    const coveredBy = (b: string): boolean => {
      const key = sourceKeyOf(decl?.propKey ?? {}, b);
      return patternKeys.includes(key) || patternKeys.some((k) => k.startsWith(`${key}.`));
    };
    const boundCovered =
      decl?.isPattern === true && decl.bound.length > 0 && decl.bound.every(coveredBy);
    // BUG-029：契约只覆盖内层点路径（`card.grade`）时，按路径还原模式名。
    const pathPattern =
      decl?.isPattern === true && !boundCovered && contractHit.abs
        ? patternNameFromPaths(contractHit.keys)
        : undefined;
    let name: string;
    if (pathPattern !== undefined) {
      name = pathPattern;
    } else if (boundCovered) {
      // Bug 394：数组解构渲染成**数组形态** `[ a, b ]`（与源码一致）。
      name = decl !== undefined ? bindingPatternText(decl) : rawName;
    } else {
      name = rawName;
      const bare = isRest ? name.slice(3) : name;
      if (!isJsBindingIdent(bare)) {
        name = isRest ? `...arg${i}` : `arg${i}`;
      }
    }
    if (usedNames.has(name)) {
      // 重名会让 .d.ts 非法（tsc TS2300 Duplicate identifier）：模式形态重名
      // 回落求值占位（合法 TS 标识符），其余序号去重。
      const fallback = decl?.name ?? `arg${i}`;
      if (!usedNames.has(fallback)) {
        name = fallback;
      } else {
        let n = 2;
        while (usedNames.has(`${name}${n}`)) n++;
        name = `${name}${n}`;
      }
    }
    usedNames.add(name);
    slots.push({
      name,
      type: typeStr,
      optional,
      ...(isRest ? { isRest: true } : {}),
      ...(optional && contractRender
        ? { unionText: absUnionUndefined(widenForSite(contractRender, "contractParam")) }
        : {}),
    });
    paramNames.push(name);
    paramTypes.push(typeStr);
  }
  const params = renderDtsParams(slots);
  const returnPlan = plan.return;
  // BUG-214 / BUG-206：只有 call@ / entry@ 见证（纯观测）时，返回 Abs 才是
  // **一次调用**的取值 ⇒ 必须递归拓宽；作者写下的 `@nudo:case` 是域声明
  // （`source: "directive"`），维持嵌套精度（见 planMainEntry）。
  const returnType =
    returnPlan.returnRoute === "contract" && returnPlan.declaredReturnAbs
      ? contractReturnTSType(returnPlan.declaredReturnAbs, typeVars)
      : returnPlan.returnRoute === "hof" && returnPlan.hofReturnAbs
        ? voidAwareReturnText(absToTSTypeIr(returnPlan.hofReturnAbs, typeVars), fn)
        : voidAwareReturnText(
            returnPlan.observedReturnAbs
              ? absToTSTypeIr(returnPlan.observedReturnAbs, typeVars)
              : "unknown",
            fn,
          );
  // ABS-03：可达性过滤（与 contractOnlySignature 同源）
  // 可达性只看**类型文本**（paramTypes / returnType）——形参名不是类型引用
  const typeParams = reachableTypeParams(typeVars, [...paramTypes, returnType]);
  // ABS-14 PR4b：契约 Pred 的可表达简单界 → 类型形参 extends。
  const constraints = contractTypeParamConstraints(contract, typeVars);
  return {
    params,
    paramSlots: slots,
    paramNames,
    paramTypes,
    returnType,
    returnWiden: returnPlan.returnWiden,
    ...(typeParams.length > 0 ? { typeParams } : {}),
    ...(constraints.size > 0 ? { constraints } : {}),
  };
}

/**
 * C3.3：从 hof 快照构造 TS 泛型主签名。
 * design-hof-relations §7：fnRels/entryShapes 的 α / B:param → 泛型参数。
 *
 * 策略（避免抢走更精确的 case-widen）：
 * - 无 case（entryOnly / 纯 HOF）→ 用泛型；
 * - 有 case 时，仅当 **所有** HOF 提升形参在 case-widen 下仍是 unknown
 *   才用泛型——`reduceSum([1..5])` 这类 concrete case 的 `number[]`
 *   优于 `A1[]`，继续走 case-widen。
 * 无可用关系时返回 undefined。
 */
export function computeHofSignature(
  fn: FunctionAnalysis,
):
  | {
      typeParams: string[];
      params: string[];
      paramNames: string[];
      paramTypes: string[];
      returnType: string;
    }
  | undefined {
  const hof = fn.hof;
  if (!hof) return undefined;
  const byParam = new Map<string, Abs>();
  for (const s of hof.entryShapes ?? []) byParam.set(s.param, s.abs);
  for (const r of hof.fnRels ?? []) byParam.set(r.param, r.abs);
  if (byParam.size === 0 && !hof.symbolic) return undefined;

  // 有 case 时：HOF 提升位若已有非 unknown / any 外延，让位给 case-widen
  // （Abs any = 未约束、Abs unknown = 推断失败——两者都是「无信息」形态）。
  if (fn.cases.length > 0) {
    for (const [param] of byParam) {
      const idx = fn.paramNames.indexOf(param);
      if (idx < 0) continue;
      const caseType = paramTypeFromAbs(
        domainEvidenceCases(fn.cases)
          .map((c) => c.argAbs[idx])
          .filter((a): a is Abs => !!a),
      );
      const bare = caseType.endsWith("[]") ? caseType.slice(0, -2) : caseType;
      if (!isNoInfoType(bare)) {
        return undefined;
      }
    }
  }

  const arity = Math.max(
    fn.paramNames.length,
    ...[...(byParam.keys())].map((p) => fn.paramNames.indexOf(p) + 1),
    0,
  );
  if (arity === 0 && !hof.symbolic) return undefined;

  // 收集签名位上的自由变元（复用 L2 collectAbsVars）
  const free = new Set<string>();
  for (const a of byParam.values()) {
    for (const id of collectAbsFreeVars(a)) free.add(id);
  }
  const retAbs = hof.symbolic ?? fn.combinedAbs;
  if (retAbs) {
    for (const id of collectAbsFreeVars(retAbs)) free.add(id);
  }
  if (free.size === 0) return undefined;

  // α / B:param → 稳定 TS 名；同名冲突加序号
  const typeVars = new Map<string, string>();
  const used = new Set<string>();
  for (const id of [...free].sort()) {
    let n = tsTypeParamName(id);
    if (used.has(n) || !isJsBindingIdent(n)) {
      let i = 2;
      while (used.has(`${n}${i}`)) i++;
      n = `${n}${i}`;
    }
    used.add(n);
    typeVars.set(id, n);
  }

  const params: string[] = [];
  const paramNames: string[] = [];
  const paramTypes: string[] = [];
  const usedNames = new Set<string>();
  for (let i = 0; i < arity; i++) {
    const rawName = getParamName(fn, i);
    const isRest = rawName.startsWith("...");
    let name = sanitizeParamName(rawName, i);
    if (usedNames.has(name)) {
      let n = 2;
      while (usedNames.has(`${name}${n}`)) n++;
      name = isRest && name.startsWith("...") ? `...${name.slice(3)}${n}` : `${name}${n}`;
    }
    usedNames.add(name);
    const promoted = byParam.get(fn.paramNames[i] ?? rawName) ?? byParam.get(rawName);
    const typeStr = promoted
      ? absToTSTypeIr(widenForSite(promoted, "hofParam"), typeVars)
      : isRest
        ? "unknown[]"
        : "unknown";
    params.push(`${name}: ${typeStr}`);
    paramNames.push(name);
    paramTypes.push(typeStr);
  }
  // 只落在返回位的推导变元不是调用方可指定的类型参数 ⇒ 不发布。
  const boundNames = new Set(reachableTypeParams(typeVars, paramTypes));
  const phantom = new Set([...typeVars].filter(([, n]) => !boundNames.has(n)).map(([id]) => id));
  const renderVars = new Map(typeVars);
  for (const id of phantom) renderVars.set(id, "any");
  const returnType = voidAwareReturnText(
    retAbs
      ? phantomUnionIsAny(retAbs, phantom)
        ? "any"
        : absToTSTypeIr(widenForSite(retAbs, "hofReturn"), renderVars)
      : "unknown",
    fn,
  );
  // ABS-14 PR4a：free 变元全量发射会留下悬空类型参数。按签名文本过滤，
  // 与契约面 reachableTypeParams 同口径；投影单向，不改 Abs 分析结果。
  const published = new Map([...typeVars].filter(([id]) => !phantom.has(id)));
  const reachable = reachableTypeParams(published, [...paramTypes, returnType]);
  return { typeParams: reachable, params, paramNames, paramTypes, returnType };
}

/** 顶层联合的某个成员本身就是幻影变元（`number | A_phantom`）⇒ 整个返回位是 any */
function phantomUnionIsAny(retAbs: Abs, phantom: Set<string>): boolean {
  if (phantom.size === 0) return false;
  const members = retAbs.shape.k === "sum" ? retAbs.shape.members : [retAbs];
  return members.some((m) => m.shape.k === "any" && m.term?.op === "var" && phantom.has(m.term.id));
}

/** 模块面 dts 投影结果 */
export interface DtsModuleProjection {
  /** .d.ts 行（模块级声明 + 类声明 + 再导出） */
  lines: string[];
  /** 各导出的参数位（CLI 的 unknown 提示用） */
  params: Array<{ name: string; type: string }>;
}

/**
 * 模块面合成的**分析面补充证据**（函数入口之外的事实：模块级绑定 Abs）。
 *
 * `values`（BUG-190）：`export const/let/var` 的类型来源。
 *
 * 注：类实例 brand **不能**从这里取 —— 分析面 `bindings` 里的 `class C` 绑定是
 * **构造器面**的 brand（实例形状只有 `name`），不是实例形状；类体字段改由源码面
 * 采集（`DtsClassSurface.instanceFields`，BUG-151）。
 */
export interface DtsModuleExtras {
  /** 模块级值声明的类型来源（本地名 → Abs；分析面的 `bindings`） */
  values?: ReadonlyMap<string, Abs>;
  /** 兼容位：JS 声明通道不收集未导出函数（无标注记 / 无注解引用闭包）。 */
  localFunctions?: ReadonlyMap<string, FunctionAnalysis>;
}

/** projectFunctionDts 的返回面：声明行 + 主签名参数位（unknown = 无证据） */
export interface DtsFunctionProjection {
  /** 声明行（JSDoc + 主签名）；空 = 不发射（不在导出面 / 类成员） */
  lines: string[];
  /** 主签名各参数位（bare 名 + widen 后 TS 串）；legacy rest-args 声明面为空 */
  params: Array<{ name: string; type: string }>;
  /**
   * 导出名（模块面解析后的**导出名**）：`export { internal as publicName }`
   * ⇒ publicName；`export default function f` ⇒ default；类成员 ⇒ undefined
   * （类成员不是模块级导出）。
   */
  exportName?: string;

  classMember?: { className: string; member: string; lines: string[] };
}

/**
 * ABS-03：契约面自由变元 → TS 类型形参映射（`bind:<name>` ⇒ `<name>`）。
 * 确定性：按 term id 排序 ⇒ 声明顺序稳定（快照可钉）。
 */
export function contractTypeVarsOf(
  contract: DtsContractFace | undefined,
): Map<string, string> {
  // 契约槽 anchor 是值槽名而非类型绑定，不能收成候选类型形参。
  const anchors = new Set<string>(["return", "throws"]);
  for (const p of contract?.params ?? []) anchors.add(p.name);
  const freeIds = new Set<string>();
  for (const p of contract?.params ?? []) {
    for (const id of collectAbsFreeVars(p.abs)) {
      if (!id.startsWith("bind:") && anchors.has(id)) continue;
      freeIds.add(id);
    }
  }
  if (contract?.return) {
    for (const id of collectAbsFreeVars(contract.return)) {
      if (!id.startsWith("bind:") && anchors.has(id)) continue;
      freeIds.add(id);
    }
  }
  const typeVars = new Map<string, string>();
  const usedNames = new Set<string>();
  for (const id of [...freeIds].sort()) {
    const bare = id.startsWith("bind:") ? id.slice("bind:".length) : id;
    let n = tsTypeParamName(bare);
    if (usedNames.has(n) || !isJsBindingIdent(n)) {
      let i = 2;
      while (usedNames.has(`${n}${i}`)) i++;
      n = `${n}${i}`;
    }
    usedNames.add(n);
    typeVars.set(id, n);
  }
  return typeVars;
}

/**
 * 可达性过滤（ABS-03）：类型形参必须在最终签名的**类型文本**里作为类型名
 * 出现（结构解析；`typeof 值` 的值名也算）。某段文本解析不了 ⇒ 保守视为
 * 全部可达（宁可留一个悬空形参，也不删掉真被引用的）。
 */
function reachableTypeParams(
  typeVars: Map<string, string>,
  typeTexts: readonly string[],
): string[] {
  const parsed = typeTexts.map((text) => tsTypeRefsOfText(text));
  return [...new Set(typeVars.values())].filter((n) =>
    parsed.some(
      (refs) =>
        refs === undefined ||
        refs.typeRefs.includes(n) ||
        refs.valueRefs.includes(n) ||
        refs.computedKeyRefs.includes(n) ||
        refs.bareRefs.has(n),
    ),
  );
}

// ---------------------------------------------------------------------------
// ABS-14 PR4b：契约的简单界 → TS 类型形参 `extends`
//
// 口径（计划 §5 实现拆分 4b + ABS-03「不可表达时诚实省略」）：
// - 只翻译 TS 有对应类型的叶：`typeof` 的基元标签、`eq(var, lit)` 的字面量；
// - 数值界（gt/ge/lt/le）、长度、`not` / `ne`、`assumeFinite`、含 `app` term
//   的关系 TS 无类型 ⇒ 跳过该叶，不整条丢弃、也不静默放宽；
// - `and` 逐叶展平；`or` 只有所有臂都可表达且指向同一 var 时才联合
//   （只投半边会把契约域错误收窄 ⇒ 整条省略）；
// - `typeof "object" / "function"` 与 TS 的 `object` / `Function` 语义有偏差
//   （null、可调用签名）⇒ 诚实省略；
// - 投影单向：不改 Abs 分析结果，不回写分析结果对象。
// ---------------------------------------------------------------------------

export type BoundLeaf = { id: string; type: string };

/** `typeof` 标签 → TS 约束类型；语义有偏差的标签返回 undefined（省略）。 */
export function typeofExtendsType(t: string): string | undefined {
  switch (t) {
    case "number":
    case "string":
    case "boolean":
    case "bigint":
    case "symbol":
    case "undefined":
      return t;
    default:
      return undefined;
  }
}

/** 逐叶抽取可表达界（var id 保持 Pred 空间，由 typeVars 映射到 TS 名）。 */
export function predBoundLeaves(pred: Pred | undefined): BoundLeaf[] {
  if (pred === undefined) return [];
  switch (pred.op) {
    case "and":
      return pred.args.flatMap(predBoundLeaves);
    case "or": {
      const arms = pred.args.map(predBoundLeaves);
      if (arms.length === 0 || arms.some((a) => a.length !== 1)) return [];
      const id = arms[0]![0]!.id;
      if (arms.some((a) => a[0]!.id !== id)) return [];
      return [{ id, type: [...new Set(arms.map((a) => a[0]!.type))].join(" | ") }];
    }
    case "typeof": {
      const ts = typeofExtendsType(pred.type);
      return pred.t.op === "var" && ts !== undefined ? [{ id: pred.t.id, type: ts }] : [];
    }
    case "eq": {
      const { a, b } = pred;
      if (a.op === "var" && b.op === "lit") {
        return [{ id: a.id, type: tsLiteralType(b.value) }];
      }
      if (b.op === "var" && a.op === "lit") {
        return [{ id: b.id, type: tsLiteralType(a.value) }];
      }
      return [];
    }
    default:
      return [];
  }
}

/** 契约参数位 → TS 类型形参名 → 约束串。 */
export function contractTypeParamConstraints(
  contract: DtsContractFace | undefined,
  typeVars: Map<string, string>,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const p of contract?.params ?? []) {
    for (const leaf of predBoundLeaves(p.abs.pred)) {
      const name = typeVars.get(leaf.id);
      if (name !== undefined && !out.has(name)) out.set(name, leaf.type);
    }
  }
  return out;
}

/** `<A extends number, B>` 的声明元素；无约束时与旧输出逐字节一致。 */
export function typeParamDecls(
  names: readonly string[],
  constraints?: ReadonlyMap<string, string>,
): string {
  if (constraints === undefined || constraints.size === 0) return names.join(", ");
  return names
    .map((n) => {
      const c = constraints.get(n);
      return c === undefined ? n : `${n} extends ${c}`;
    })
    .join(", ");
}

/** 契约-only 参数签名（skip / 无 case 函数 + 手写契约参数位）：具名参数 + 声明返回 */
export function contractOnlySignature(
  fn: FunctionAnalysis,
  contract: DtsContractFace,
  surface?: DtsModuleSurface,
): MainSignature {
  const byName = contractParamMap(contract);
  const declared = declaredParams(fn);
  // ABS-11：契约 × HOF 关系合取——契约覆盖位把 HOF α 绑定到契约子结构，
  // 未覆盖位继续用 HOF 关系面（写契约不再静默丢 β 链接）。
  const hof = buildHofConjunction(fn, contract);
  // ABS-03：契约面的自由变元（`bind:<name>` 项）→ TS 类型形参；
  // ABS-11：未覆盖形参的 HOF 变元同样参与（已代入的从 substAbs 结果收集）。
  const typeVars = contractTypeVarsWithHof(contract, hof);
  const slots: DtsParam[] = [];
  const paramNames: string[] = [];
  const paramTypes: string[] = [];
  const usedNames = new Set<string>();
  for (let i = 0; i < declared.length; i++) {
    const decl = declared[i]!;
    const raw = decl.name;
    const isRest = decl.isRest;
    const hit = lookupContractSlot(decl, raw, byName);
    // 解构形参：绑定模式形态（键不全时回落占位名——见 computeMainSignature）
    const boundCovered =
      decl.isPattern &&
      decl.bound.length > 0 &&
      decl.bound.every((b) => hit.keys.includes(sourceKeyOf(decl.propKey, b)));
    // BUG-029：只覆盖内层点路径时按路径还原模式名（`{ card: { grade } }`）
    const pathPattern =
      !boundCovered && hit.abs !== undefined ? patternNameFromPaths(hit.keys) : undefined;
    let name =
      pathPattern ?? (boundCovered ? bindingPatternText(decl) : sanitizeParamName(raw, i));
    if (usedNames.has(name)) {
      let n = 2;
      while (usedNames.has(`${name}${n}`)) n++;
      name = `${name}${n}`;
    }
    usedNames.add(name);
    const defaultType = paramDefaultType(fn, i, isRest, surface);
    const hitRender = contractParamRenderAbs(hit);
    const hofAbs = hof.hofByParam.get(decl.name);
    const paramRoute = chooseContractOnlyParamRoute({
      hasContract: hitRender !== undefined,
      hasHof: hofAbs !== undefined,
      hasDefault: defaultType !== undefined,
    });
    const typeStr =
      paramRoute === "contract" && hitRender
        ? contractParamType(hitRender, isRest, typeVars)
        : paramRoute === "hof" && hofAbs
          ? restParamType(
              widenForSite(substAbs(hofAbs, hof.hofSubst), "hofParam"),
              isRest,
              typeVars,
            )
          : paramRoute === "default" && defaultType !== undefined
            ? defaultType
            : isRest
              ? "unknown[]"
              : "unknown";
    // 可选性（与 computeMainSignature 同口径）：契约级 ∪ 声明级（默认值）。
    // BUG-108：契约覆盖该位时旧实现**只看契约级** ⇒ 与 standard 面互斥；
    // 声明级默认值是 JS 语义的「可省略」，契约没否决它 ⇒ 两来源取并。
    const optional = isOptionalParamSlot({
      isRest,
      isPattern: decl.isPattern,
      hasDefault: decl.hasDefault,
      contractCovered: hit.abs !== undefined,
      contractOptional: hit.optional,
    });
    slots.push({
      name,
      type: typeStr,
      optional,
      ...(isRest ? { isRest: true } : {}),
      ...(optional && hitRender
        ? { unionText: absUnionUndefined(widenForSite(hitRender, "contractParam")) }
        : {}),
    });
    paramNames.push(name);
    paramTypes.push(typeStr);
  }
  const params = renderDtsParams(slots);
  // 契约里多出、形参表对不上的参数名不投影（arity 谎言；check 面报
  // nudo:contract-param-mismatch，export 不执法）
  const returnResolution = resolveEntryAbs({
    ...(contract.return !== undefined ? { contract: contract.return } : {}),
    ...(contract.return === undefined && fn.combinedAbs !== undefined
      ? { observed: [fn.combinedAbs] }
      : {}),
  });
  const returnRoute = chooseContractOnlyReturnRoute({
    hasContract: returnResolution.provenance === "declared" && returnResolution.abs !== undefined,
    hasObserved: returnResolution.abs !== undefined,
  });
  const returnType =
    returnRoute === "contract" && returnResolution.abs
      ? contractReturnTSType(returnResolution.abs, typeVars)
      : returnRoute === "observed" && returnResolution.abs
        ? absToTSTypeIr(widenForSite(returnResolution.abs, "raw"), typeVars)
        : "unknown";
  // 可达性过滤：只发射在最终签名文本里真正出现的类型形参
  const typeParams = reachableTypeParams(typeVars, [...paramTypes, returnType]);
  // ABS-14 PR4b：契约 Pred 的可表达简单界 → 类型形参 extends。
  const constraints = contractTypeParamConstraints(contract, typeVars);
  return {
    params,
    paramSlots: slots,
    paramNames,
    paramTypes,
    returnType,
    ...(typeParams.length > 0 ? { typeParams } : {}),
    ...(constraints.size > 0 ? { constraints } : {}),
  };
}

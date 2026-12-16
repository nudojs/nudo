/**
 * Semantic decision layer — shared main-entry plan (dts + runtime faces).
 *
 * `computeMainSignature` (dts text) and `resolveEntrySemantics` (runtime validation
 * domains) used to re-derive the same Main-entry decisions independently: arity,
 * observed evidence collection, contract × HOF conjunction, param route precedence,
 * optional/rest slot semantics, widen sites, and return resolution. This module
 * owns that decision layer once; each face only renders its own representation
 * (TS text vs normalized Abs).
 *
 * All returned Abs values are already at their widen-site domain. Rest binding
 * wrapping is applied by the renderer/face that publishes the runtime binding
 * (`restParamType` vs `restParamBindingAbs`) because it belongs to rendering.
 */
import { substAbs, type Abs } from "@nudojs/core";
import type { FunctionAnalysis } from "../../analyzer-types.ts";
import { domainEvidenceCases } from "../domain-cases.ts";
import { dtsReturnWidenOf, type DtsModuleSurface, type DtsReturnWiden } from "../dts-ir.ts";
import {
  isDeclaredAnyAbs,
  isNoInfoAbs,
  isOptionalParamSlot,
  optionalContractParamRenderAbs,
  unifyHofWithContract,
} from "./decisions.ts";
import {
  chooseEntryRoute,
  resolveEntryAbs,
  type DtsContractFace,
  type EntryRoute,
} from "./evidence.ts";
import {
  contractParamMap,
  declaredParams,
  getParamName,
  lookupContractSlot,
  paramDefaultType,
  type ContractSlot,
  type DeclaredParam,
} from "./param-slots.ts";
import { widenForSite } from "./widen.ts";

/** HOF relation surface after contract × HOF conjunction (ABS-11). */
export type HofConjunction = {
  readonly hofByParam: Map<string, Abs>;
  readonly hofSubst: Map<string, Abs>;
};

/**
 * Build the HOF relation param map and bind its type variables against the
 * matching handwritten-contract slots (structural alignment). Shared by main and
 * contract-only projections on both faces.
 */
export function buildHofConjunction(
  fn: FunctionAnalysis,
  contract: DtsContractFace | undefined,
): HofConjunction {
  const hofByParam = new Map<string, Abs>();
  for (const s of fn.hof?.entryShapes ?? []) hofByParam.set(s.param, s.abs);
  for (const r of fn.hof?.fnRels ?? []) hofByParam.set(r.param, r.abs);
  const hofSubst = new Map<string, Abs>();
  for (const [name, hofAbs] of hofByParam) {
    const c = contract?.params.find((p) => p.name === name)?.abs;
    if (c) unifyHofWithContract(hofAbs, c, hofSubst);
  }
  return { hofByParam, hofSubst };
}

export type MainEntryParamDecision = {
  readonly index: number;
  readonly decl: DeclaredParam | undefined;
  readonly isRest: boolean;
  readonly rawName: string;
  readonly members: Abs[];
  readonly contractHit: ContractSlot;
  /** Contract slot with an optional `undefined` arm dropped (rendering Abs). */
  readonly contractRender: Abs | undefined;
  readonly defaultType: string | undefined;
  /** Observed join + `param` widen (declared `any` preserved; pre-rest wrap). */
  readonly observedAbs: Abs | undefined;
  /** HOF relation substituted through contract conjunction + `hofParam` widen. */
  readonly hofParamAbs: Abs | undefined;
  readonly route: EntryRoute;
  readonly optional: boolean;
};

export type MainEntryReturnDecision = {
  readonly returnRoute: EntryRoute;
  readonly declaredReturnAbs: Abs | undefined;
  /** HOF symbolic return substituted through contract conjunction + `hofReturn` widen. */
  readonly hofReturnAbs: Abs | undefined;
  /** Observed/declared resolved return + `return` widen (deep iff observed). */
  readonly observedReturnAbs: Abs | undefined;
  readonly returnWiden: DtsReturnWiden;
};

export type MainEntryPlan = {
  readonly hof: HofConjunction;
  readonly params: readonly MainEntryParamDecision[];
  readonly return: MainEntryReturnDecision;
};

/**
 * Resolve the canonical observed parameter Abs for a main entry slot.
 * Declared `any` absorbs the slot before joining (`any ∪ T ≡ any`), matching dts
 * declaration-position projection. Rest wrapping is left to the face.
 */
function resolveObservedParamAbs(members: readonly Abs[], isRest: boolean): Abs | undefined {
  if (members.length === 0) return undefined;
  if (!isRest) {
    const declaredAny = members.find(isDeclaredAnyAbs);
    if (declaredAny !== undefined) return declaredAny;
  }
  const joined = resolveEntryAbs({ observed: [...members] }).abs ?? members[0]!;
  return widenForSite(joined, "param");
}

export function planMainEntry(
  fn: FunctionAnalysis,
  contract: DtsContractFace | undefined,
  surface: DtsModuleSurface | undefined,
): MainEntryPlan {
  const hof = buildHofConjunction(fn, contract);
  const contractByParam = contractParamMap(contract);
  const declared = declaredParams(fn);
  const declaredArity = declared.length;
  const observedArity =
    fn.cases.length > 0 ? Math.max(...fn.cases.map((c) => c.argAbs.length)) : 0;
  const observedMinArity =
    fn.cases.length > 0 ? Math.min(...fn.cases.map((c) => c.argAbs.length)) : 0;
  // Bug 506 / 516：声明形参表决定参数表长度（case 只贡献类型证据）；rest 吞掉
  // 全部尾部实参且必须居末位（TS1014）。
  const hasRest = declared.some((d) => d.isRest);
  const arity = hasRest ? declaredArity : Math.max(declaredArity, observedArity);
  const evidenceCases = domainEvidenceCases(fn.cases);

  const params: MainEntryParamDecision[] = [];
  for (let i = 0; i < arity; i++) {
    const decl = declared[i];
    const members: Abs[] = [];
    for (const c of evidenceCases) {
      if (i >= c.argAbs.length) continue;
      const a = c.argAbs[i];
      if (a) members.push(a);
    }
    const isRest = decl?.isRest ?? false;
    const rawName = decl?.name ?? getParamName(fn, i);
    const contractHit = lookupContractSlot(decl, rawName, contractByParam);
    const contractRender = optionalContractParamRenderAbs(contractHit);
    const defaultType = paramDefaultType(fn, i, isRest, surface);
    const observedAbs = resolveObservedParamAbs(members, isRest);
    const observedNoInfo =
      observedAbs !== undefined ? isNoInfoAbs(observedAbs) : true;
    const hofAbs = hof.hofByParam.get(rawName) ?? hof.hofByParam.get(decl?.name ?? "");
    // 优先级：契约 > 默认值 > 具体 case 证据 > HOF 关系面。
    const route = chooseEntryRoute({
      hasContract: contractRender !== undefined,
      hasAnnotation: defaultType !== undefined,
      hasObserved: members.length > 0,
      observedNoInfo,
      hasRelation: hofAbs !== undefined,
    });
    const hofParamAbs =
      hofAbs !== undefined
        ? widenForSite(substAbs(hofAbs, hof.hofSubst), "hofParam")
        : undefined;
    const optional = isOptionalParamSlot({
      isRest,
      isPattern: decl?.isPattern === true,
      hasDefault: decl?.hasDefault === true,
      contractCovered: contractHit.abs !== undefined,
      contractOptional: contractHit.optional,
      observedMinArity,
      index: i,
    });
    params.push({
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
      route,
      optional,
    });
  }

  const returnResolution = resolveEntryAbs({
    ...(contract?.return !== undefined ? { contract: contract.return } : {}),
    ...(contract?.return === undefined
      ? {
          observed: fn.combinedAbs ? [fn.combinedAbs] : fn.cases.map((c) => c.abs),
        }
      : {}),
  });
  const retAbs = returnResolution.abs;
  const declaredReturnAbs =
    returnResolution.provenance === "declared" ? returnResolution.abs : undefined;
  // 契约返回位权威且保形；纯观测位递归 widen；无信息时回落 HOF 关系面。
  const hofReturn =
    declaredReturnAbs === undefined && fn.hof?.symbolic
      ? substAbs(fn.hof.symbolic, hof.hofSubst)
      : undefined;
  const hofReturnAbs =
    hofReturn !== undefined ? widenForSite(hofReturn, "hofReturn") : undefined;
  const returnWiden = dtsReturnWidenOf(fn.cases);
  const observedReturnAbs = retAbs
    ? widenForSite(retAbs, "return", { deep: returnWiden === "observed" })
    : undefined;
  const returnNoInfo =
    observedReturnAbs !== undefined ? isNoInfoAbs(observedReturnAbs) : true;
  const returnRoute = chooseEntryRoute({
    hasContract: declaredReturnAbs !== undefined,
    hasObserved: retAbs !== undefined,
    observedNoInfo: returnNoInfo,
    hasRelation: hofReturnAbs !== undefined,
  });

  return {
    hof,
    params,
    return: {
      returnRoute,
      declaredReturnAbs,
      hofReturnAbs,
      observedReturnAbs,
      returnWiden,
    },
  };
}

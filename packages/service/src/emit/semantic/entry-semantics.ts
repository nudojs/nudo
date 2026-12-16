/**
 * Semantic decision layer — entry semantics (params + return) for projections.
 *
 * Guard v1 consumes this resolution instead of re-deciding observed vs contract,
 * widen sites, optional/rest slot semantics, or tuple collapse. dts continues to
 * render its own text, but both paths call the same semantic decisions:
 *
 * - route precedence: {@link chooseEntryRoute} / contract-only route helpers;
 * - observed join + widen: {@link resolveEntryAbs} + {@link widenForSite};
 * - contract param optionality / undefined arm: {@link optionalContractParamRenderAbs}
 *   + {@link isOptionalParamSlot};
 * - contract literal / any publication: `contractPublished*Abs` helpers over
 *   shared literal-domain predicates;
 * - projection runtime domain normalization: {@link normalizeProjectionAbs}.
 *
 * Returned `abs` values are the **runtime validation domains** (including the
 * explicit `undefined` value for optional params / optional object slots).
 */
import { substAbs, unknown, type Abs, type EffectiveContract } from "@nudojs/core";
import type { FunctionAnalysis } from "../../analyzer-types.ts";
import { domainEvidenceCases } from "../domain-cases.ts";
import { dtsReturnWidenOf, type DtsModuleSurface } from "../dts-ir.ts";
import {
  contractAnyPublishedAbs,
  contractLiteralPublishedAbs,
  isDeclaredAnyAbs,
  isNoInfoAbs,
  isOptionalParamSlot,
  optionalContractParamRenderAbs,
  optionalSlotValueAbs,
  restParamBindingAbs,
  unifyHofWithContract,
} from "./decisions.ts";
import {
  chooseContractOnlyParamRoute,
  chooseContractOnlyReturnRoute,
  chooseEntryRoute,
  contractParamsSupersedeHof,
  resolveEntryAbs,
  type DtsContractFace,
  type EntryRoute,
} from "./evidence.ts";
import { resolveDtsContractFace, type FaceContext } from "./contract-entry.ts";
import {
  contractParamMap,
  declaredParams,
  getParamName,
  lookupContractSlot,
  paramDefaultType,
  type DeclaredParam,
} from "./param-slots.ts";
import { normalizeProjectionAbs } from "./projection-domain.ts";
import { widenForSite } from "./widen.ts";

export type EntrySignatureKind = "main" | "contractOnly" | "hof" | "restArgs";
export type EntrySemanticRoute = EntryRoute | "default" | "unknown";

export type EntryParamSemantics = {
  /** Public-ish display name (rest has no `...`; destructuring patterns use `argN`). */
  name: string;
  /** Runtime validation domain after semantic publish/widen/optional normalization. */
  abs: Abs;
  optional: boolean;
  rest: boolean;
  route: EntrySemanticRoute;
};

export type EntrySemantics = {
  name: string;
  signatureKind: EntrySignatureKind;
  params: readonly EntryParamSemantics[];
  returnAbs: Abs;
  returnRoute: EntrySemanticRoute;
  /** Human-readable contract return display (dts JSDoc / guard diagnostics). */
  returnDisplay?: string;
};

function contractPublishedParamAbs(a: Abs, isRest: boolean): Abs {
  if (!isRest) {
    const anyAbs = contractAnyPublishedAbs(a);
    if (anyAbs !== undefined) return anyAbs;
    const lit = contractLiteralPublishedAbs(a);
    if (lit !== undefined) return lit;
  }
  const widened = widenForSite(a, "contractParam");
  return isRest ? restParamBindingAbs(widened) : widened;
}

function contractPublishedReturnAbs(a: Abs): Abs {
  return (
    contractAnyPublishedAbs(a) ??
    contractLiteralPublishedAbs(a) ??
    widenForSite(a, "contractReturn")
  );
}

function observedParamAbs(members: Abs[], isRest: boolean): Abs | undefined {
  if (members.length === 0) return undefined;
  if (!isRest) {
    const declaredAny = members.find(isDeclaredAnyAbs);
    if (declaredAny !== undefined) return declaredAny;
  }
  const joined = resolveEntryAbs({ observed: members }).abs ?? members[0]!;
  const widened = widenForSite(joined, "param");
  return isRest ? restParamBindingAbs(widened) : widened;
}

function hofParamAbs(hofAbs: Abs, hofSubst: Map<string, Abs>, isRest: boolean): Abs {
  const widened = widenForSite(substAbs(hofAbs, hofSubst), "hofParam");
  return isRest ? restParamBindingAbs(widened) : widened;
}

function paramDisplayName(decl: DeclaredParam | undefined, index: number, isRest: boolean): string {
  if (decl === undefined || decl.isPattern) return `arg${index}`;
  return isRest ? decl.name.replace(/^\.\.\./, "") : decl.name;
}

function domainAbs(raw: Abs, optional: boolean): Abs {
  return normalizeProjectionAbs(optional ? optionalSlotValueAbs(raw) : raw);
}

function withReturnDisplay<T extends EntrySemantics>(sem: T, contract: DtsContractFace | undefined): T {
  if (contract?.returnDisplay !== undefined) {
    return { ...sem, returnDisplay: contract.returnDisplay };
  }
  return sem;
}

function emptyHofMaps(fn: FunctionAnalysis, contract: DtsContractFace | undefined): {
  hofByParam: Map<string, Abs>;
  hofSubst: Map<string, Abs>;
} {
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

function mainEntrySemantics(
  fn: FunctionAnalysis,
  contract: DtsContractFace | undefined,
  surface: DtsModuleSurface | undefined,
): EntrySemantics {
  const { hofByParam, hofSubst } = emptyHofMaps(fn, contract);
  const contractByParam = contractParamMap(contract);
  const declared = declaredParams(fn);
  const declaredArity = declared.length;
  const observedArity =
    fn.cases.length > 0 ? Math.max(...fn.cases.map((c) => c.argAbs.length)) : 0;
  const observedMinArity =
    fn.cases.length > 0 ? Math.min(...fn.cases.map((c) => c.argAbs.length)) : 0;
  const hasRest = declared.some((d) => d.isRest);
  const arity = hasRest ? declaredArity : Math.max(declaredArity, observedArity);
  const evidenceCases = domainEvidenceCases(fn.cases);

  const params: EntryParamSemantics[] = [];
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
    const observedAbs = observedParamAbs(members, isRest);
    const caseNoInfo =
      defaultType !== undefined
        ? false
        : observedAbs !== undefined
          ? isNoInfoAbs(observedAbs)
          : true;
    const hofAbs = hofByParam.get(rawName) ?? hofByParam.get(decl?.name ?? "");
    const route = chooseEntryRoute({
      hasContract: contractRender !== undefined,
      hasAnnotation: defaultType !== undefined,
      hasObserved: members.length > 0,
      observedNoInfo: caseNoInfo,
      hasRelation: hofAbs !== undefined,
    });
    const rawAbs =
      route === "contract" && contractRender !== undefined
        ? contractPublishedParamAbs(contractRender, isRest)
        : route === "annotation" || route === "observed"
          ? observedAbs ?? unknown
          : route === "hof" && hofAbs !== undefined
            ? hofParamAbs(hofAbs, hofSubst, isRest)
            : unknown;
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
      name: paramDisplayName(decl, i, isRest),
      abs: domainAbs(rawAbs, optional),
      optional,
      rest: isRest,
      route,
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
  const hofReturn =
    declaredReturnAbs === undefined && fn.hof?.symbolic
      ? substAbs(fn.hof.symbolic, hofSubst)
      : undefined;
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
    hasRelation: hofReturn !== undefined,
  });
  const rawReturn =
    returnRoute === "contract" && declaredReturnAbs !== undefined
      ? contractPublishedReturnAbs(declaredReturnAbs)
      : returnRoute === "hof" && hofReturn !== undefined
        ? widenForSite(hofReturn, "hofReturn")
        : observedReturnAbs ?? unknown;

  return withReturnDisplay(
    {
      name: fn.name,
      signatureKind: "main",
      params,
      returnAbs: normalizeProjectionAbs(rawReturn),
      returnRoute,
    },
    contract,
  );
}

function contractOnlyEntrySemantics(
  fn: FunctionAnalysis,
  contract: DtsContractFace,
  surface: DtsModuleSurface | undefined,
): EntrySemantics {
  const { hofByParam, hofSubst } = emptyHofMaps(fn, contract);
  const byName = contractParamMap(contract);
  const declared = declaredParams(fn);
  const evidenceCases = domainEvidenceCases(fn.cases);

  const params: EntryParamSemantics[] = [];
  for (let i = 0; i < declared.length; i++) {
    const decl = declared[i]!;
    const raw = decl.name;
    const isRest = decl.isRest;
    const hit = lookupContractSlot(decl, raw, byName);
    const hitRender = optionalContractParamRenderAbs(hit);
    const defaultType = paramDefaultType(fn, i, isRest, surface);
    const members = evidenceCases
      .map((c) => c.argAbs[i])
      .filter((a): a is Abs => a !== undefined);
    const observedAbs = observedParamAbs(members, isRest);
    const hofAbs = hofByParam.get(decl.name);
    const route = chooseContractOnlyParamRoute({
      hasContract: hitRender !== undefined,
      hasHof: hofAbs !== undefined,
      hasDefault: defaultType !== undefined,
    });
    const rawAbs =
      route === "contract" && hitRender !== undefined
        ? contractPublishedParamAbs(hitRender, isRest)
        : route === "hof" && hofAbs !== undefined
          ? hofParamAbs(hofAbs, hofSubst, isRest)
          : route === "default"
            ? observedAbs ?? unknown
            : unknown;
    const optional = isOptionalParamSlot({
      isRest,
      isPattern: decl.isPattern,
      hasDefault: decl.hasDefault,
      contractCovered: hit.abs !== undefined,
      contractOptional: hit.optional,
    });
    params.push({
      name: paramDisplayName(decl, i, isRest),
      abs: domainAbs(rawAbs, optional),
      optional,
      rest: isRest,
      route,
    });
  }

  const returnResolution = resolveEntryAbs({
    ...(contract.return !== undefined ? { contract: contract.return } : {}),
    ...(contract.return === undefined && fn.combinedAbs !== undefined
      ? { observed: [fn.combinedAbs] }
      : {}),
  });
  const returnRoute = chooseContractOnlyReturnRoute({
    hasContract:
      returnResolution.provenance === "declared" && returnResolution.abs !== undefined,
    hasObserved: returnResolution.abs !== undefined,
  });
  const rawReturn =
    returnRoute === "contract" && returnResolution.abs !== undefined
      ? contractPublishedReturnAbs(returnResolution.abs)
      : returnRoute === "observed" && returnResolution.abs !== undefined
        ? widenForSite(returnResolution.abs, "raw")
        : unknown;

  return withReturnDisplay(
    {
      name: fn.name,
      signatureKind: "contractOnly",
      params,
      returnAbs: normalizeProjectionAbs(rawReturn),
      returnRoute,
    },
    contract,
  );
}

/**
 * Resolve one analyzed entry into guard-facing semantics. The caller supplies the
 * contract face already reviewed by `resolveDtsContractFace` (contract enforcement
 * + seed fallback + return display).
 */
export function resolveEntrySemantics(
  fn: FunctionAnalysis,
  contract?: DtsContractFace,
  surface?: DtsModuleSurface,
): EntrySemantics {
  const hasContractParams = contractParamsSupersedeHof(contract);
  if (!hasContractParams && fn.hof !== undefined) {
    return withReturnDisplay(
      {
        name: fn.name,
        signatureKind: "hof",
        params: [],
        returnAbs: unknown,
        returnRoute: "hof",
      },
      contract,
    );
  }
  if (fn.skipped || fn.cases.length === 0) {
    if (hasContractParams) return contractOnlyEntrySemantics(fn, contract!, surface);
    const rawReturn = fn.combinedAbs ?? unknown;
    return withReturnDisplay(
      {
        name: fn.name,
        signatureKind: "restArgs",
        params: [
          {
            name: "args",
            abs: normalizeProjectionAbs(restParamBindingAbs(unknown)),
            optional: false,
            rest: true,
            route: "degraded",
          },
        ],
        returnAbs: normalizeProjectionAbs(rawReturn),
        returnRoute: "degraded",
      },
      contract,
    );
  }
  return mainEntrySemantics(fn, contract, surface);
}

/**
 * Convenience resolver that runs contract enforcement/review/seed fallback
 * (`resolveDtsContractFace`) before entry semantics. CLI / tests share this path.
 */
export function resolveEntrySemanticsForContract(
  fn: FunctionAnalysis,
  eff: EffectiveContract | undefined,
  ctx?: FaceContext,
  surface?: DtsModuleSurface,
): EntrySemantics {
  const face = resolveDtsContractFace(fn, eff, ctx);
  return resolveEntrySemantics(fn, face, surface);
}

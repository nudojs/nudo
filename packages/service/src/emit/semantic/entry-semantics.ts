/**
 * Semantic decision layer — entry semantics (params + return) for projections.
 *
 * Guard / schema / standard v1 consume this resolution instead of re-deciding
 * observed vs contract, widen sites, optional/rest slot semantics, or tuple collapse.
 * dts renders its own text, but both paths call the same semantic decisions:
 *
 * - main-entry orchestration: `planMainEntry` in `entry-plan.ts` (arity, observed
 *   evidence, contract × HOF conjunction, route precedence, optional/widen, return
 *   resolution) — the same plan `computeMainSignature` renders to dts text;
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
import type { DtsModuleSurface } from "../dts-ir.ts";
import {
  contractAnyPublishedAbs,
  contractLiteralPublishedAbs,
  contractPublicationKind,
  isDeclaredAnyAbs,
  isOptionalParamSlot,
  optionalContractParamRenderAbs,
  optionalSlotValueAbs,
  restParamBindingAbs,
} from "./decisions.ts";
import { buildHofConjunction, planMainEntry } from "./entry-plan.ts";
import {
  chooseContractOnlyParamRoute,
  chooseContractOnlyReturnRoute,
  contractParamsSupersedeHof,
  resolveEntryAbs,
  type DtsContractFace,
  type EntryRoute,
} from "./evidence.ts";
import { resolveDtsContractFace, type FaceContext } from "./contract-entry.ts";
import {
  contractParamMap,
  declaredParams,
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
  /**
   * Check-only relational obligations (`rel(op, name)`) declared by the contract,
   * as `slot: display` entries. Validator projections (guard/schema/standard)
   * fail closed on entries carrying them.
   */
  relational?: readonly string[];
};

/**
 * Runtime validator domains keep contract predicate annotations across
 * `contractParam` widen. `widenParamAbs` strips term/pred because declaration
 * text cannot encode most predicates; validator projections must still see
 * them (the shared support traversal decides which predicate subset is
 * executable and fails closed on the rest). Structural widening still decides
 * shapes; annotations are only reattached where a widened node corresponds to
 * the original contract node.
 */
function retainContractPredicates(original: Abs, widened: Abs): Abs {
  let nextShape = widened.shape;
  const o = original.shape;
  const w = widened.shape;
  if (o.k === "arr" && w.k === "arr") {
    const element = retainContractPredicates(o.element, w.element);
    if (element !== w.element) nextShape = { ...w, element };
  } else if (o.k === "tuple" && w.k === "tuple" && o.elements.length === w.elements.length) {
    const elements = o.elements.map((el, i) => retainContractPredicates(el, w.elements[i]!));
    const rest =
      o.rest !== undefined && w.rest !== undefined
        ? retainContractPredicates(o.rest, w.rest)
        : w.rest;
    if (elements.some((el, i) => el !== w.elements[i]) || rest !== w.rest) {
      nextShape = {
        ...w,
        elements,
        ...(rest !== undefined ? { rest } : {}),
      };
    }
  } else if (
    o.k === "sum" &&
    w.k === "sum" &&
    o.members.length === w.members.length
  ) {
    const members = o.members.map((m, i) => retainContractPredicates(m, w.members[i]!));
    if (members.some((m, i) => m !== w.members[i])) nextShape = { ...w, members };
  } else if (o.k === "obj" && w.k === "obj") {
    const slots = Object.create(null) as typeof w.slots;
    let slotsChanged = false;
    for (const [key, slot] of Object.entries(w.slots)) {
      const originalSlot = o.slots[key];
      if (originalSlot === undefined) {
        slots[key] = slot;
        continue;
      }
      const value = retainContractPredicates(originalSlot.value, slot.value);
      if (value !== slot.value) {
        slots[key] = { ...slot, value };
        slotsChanged = true;
      } else {
        slots[key] = slot;
      }
    }
    let index = w.index;
    if (o.index !== undefined && w.index !== undefined) {
      // Keep the widened index key bare: index-key support requires a
      // primitive string/number shape without term/pred annotations; the
      // runtime checks only the value domain of each indexed property.
      const value = retainContractPredicates(o.index.value, w.index.value);
      if (value !== w.index.value) {
        index = { ...w.index, value };
      }
    }
    if (slotsChanged || index !== w.index) {
      nextShape = { ...w, slots, ...(index !== undefined ? { index } : {}) };
    }
  }
  let out: Abs = nextShape === w ? widened : { ...widened, shape: nextShape };
  if (original.pred !== undefined) {
    out = {
      ...out,
      ...(original.term !== undefined ? { term: original.term } : {}),
      pred: original.pred,
    };
  }
  return out;
}

function contractPublishedParamAbs(a: Abs, isRest: boolean): Abs {
  const kind = contractPublicationKind(a, isRest);
  if (kind === "any") {
    const anyAbs = contractAnyPublishedAbs(a);
    if (anyAbs !== undefined) return anyAbs;
  }
  if (kind === "literal") {
    const lit = contractLiteralPublishedAbs(a);
    if (lit !== undefined) return lit;
  }
  const widened = retainContractPredicates(a, widenForSite(a, "contractParam"));
  return isRest ? restParamBindingAbs(widened) : widened;
}

function contractPublishedReturnAbs(a: Abs): Abs {
  const kind = contractPublicationKind(a);
  if (kind === "any") {
    const anyAbs = contractAnyPublishedAbs(a);
    if (anyAbs !== undefined) return anyAbs;
  }
  if (kind === "literal") {
    const lit = contractLiteralPublishedAbs(a);
    if (lit !== undefined) return lit;
  }
  return widenForSite(a, "contractReturn");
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
  let out = sem;
  if (contract?.returnDisplay !== undefined) {
    out = { ...out, returnDisplay: contract.returnDisplay };
  }
  if (contract?.relational !== undefined && contract.relational.length > 0) {
    out = { ...out, relational: contract.relational };
  }
  return out;
}

function mainEntrySemantics(
  fn: FunctionAnalysis,
  contract: DtsContractFace | undefined,
  surface: DtsModuleSurface | undefined,
): EntrySemantics {
  const plan = planMainEntry(fn, contract, surface);
  const params: EntryParamSemantics[] = plan.params.map((p) => {
    const rawAbs =
      p.route === "contract" && p.contractRender !== undefined
        ? contractPublishedParamAbs(p.contractRender, p.isRest)
        : p.route === "annotation" || p.route === "observed"
          ? p.observedAbs !== undefined
            ? p.isRest
              ? restParamBindingAbs(p.observedAbs)
              : p.observedAbs
            : unknown
          : p.route === "hof" && p.hofParamAbs !== undefined
            ? p.isRest
              ? restParamBindingAbs(p.hofParamAbs)
              : p.hofParamAbs
            : unknown;
    return {
      name: paramDisplayName(p.decl, p.index, p.isRest),
      abs: domainAbs(rawAbs, p.optional),
      optional: p.optional,
      rest: p.isRest,
      route: p.route,
    };
  });

  const returnPlan = plan.return;
  const rawReturn =
    returnPlan.returnRoute === "contract" && returnPlan.declaredReturnAbs !== undefined
      ? contractPublishedReturnAbs(returnPlan.declaredReturnAbs)
      : returnPlan.returnRoute === "hof" && returnPlan.hofReturnAbs !== undefined
        ? returnPlan.hofReturnAbs
        : returnPlan.observedReturnAbs ?? unknown;

  return withReturnDisplay(
    {
      name: fn.name,
      signatureKind: "main",
      params,
      returnAbs: normalizeProjectionAbs(rawReturn),
      returnRoute: returnPlan.returnRoute,
    },
    contract,
  );
}

function contractOnlyEntrySemantics(
  fn: FunctionAnalysis,
  contract: DtsContractFace,
  surface: DtsModuleSurface | undefined,
): EntrySemantics {
  const { hofByParam, hofSubst } = buildHofConjunction(fn, contract);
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
    // Legacy rest-args surface: one rest container over the collected arguments.
    // The element domain is unknown when no typed evidence exists; validator
    // projections fail closed unless a supported rest element domain is supplied.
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

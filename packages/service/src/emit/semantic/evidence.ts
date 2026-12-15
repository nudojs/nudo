/**
 * Semantic decision layer — entry evidence precedence.
 *
 * Public params / return choose between declared contract/annotation evidence, joined
 * observed evidence, and degraded (no evidence). This module encodes that precedence
 * with core `Evidence<Abs>` (`declared > observed/join > degraded`) while keeping Abs
 * as the sole type representation: `Evidence` is an ephemeral decision wrapper, never
 * stored on Abs or in products.
 *
 * Join fallback matches the legacy dts behavior exactly: joining observed Abs values
 * uses `joinAbs`, and if a join throws the first observed value wins (instead of
 * aborting the projection).
 */
import { joinAbs, type Abs } from "@nudojs/core";
import {
  DIAG,
  declaredOf,
  degradedOf,
  observedOf,
  resolvePublicType,
  type DiagCode,
  type Evidence,
} from "@nudojs/core/internal";

export type AbsEvidence = Evidence<Abs>;
export type AbsProvenance = AbsEvidence["kind"];

export type EntryAbsInput = {
  /** Handwritten contract evidence (highest precedence). */
  readonly contract?: Abs;
  /** Annotation / declaration evidence (second declared source). */
  readonly annotation?: Abs;
  /** Observed Abs values (call/case evidence), joined in order. */
  readonly observed?: readonly Abs[];
  /** Optional path count per observed source (defaults to 1 each). */
  readonly observedPaths?: readonly number[];
  /** Degraded reason when neither declared nor observed evidence exists. */
  readonly degraded?: DiagCode;
};

export type EntryAbsResolution = {
  /** Winning lattice node, preserving Abs + provenance explicitly. */
  readonly evidence: AbsEvidence;
  readonly provenance: AbsProvenance;
  /** Winning Abs; undefined only when provenance is `degraded`. */
  readonly abs: Abs | undefined;
};

/** Legacy join fallback: on a throwing join, the first observed value wins. */
function safeObservedJoin(fallback: Abs): (a: Abs, b: Abs) => Abs {
  let failed = false;
  return (a, b) => {
    if (failed) return fallback;
    try {
      return joinAbs(a, b);
    } catch {
      failed = true;
      return fallback;
    }
  };
}

/**
 * Resolve explicit `Evidence<Abs>` sources through core's precedence lattice.
 */
export function resolveEntryEvidence(sources: readonly AbsEvidence[]): EntryAbsResolution {
  const firstObserved = sources.find((s) => s.kind === "observed")?.value;
  const join =
    firstObserved === undefined ? joinAbs : safeObservedJoin(firstObserved);
  const evidence = resolvePublicType(sources, join);
  return {
    evidence,
    provenance: evidence.kind,
    abs: evidence.kind === "degraded" ? undefined : evidence.value,
  };
}

/**
 * Resolve a public entry Abs from declared / observed Abs inputs.
 *
 * Precedence: contract > annotation > joined observed values > degraded. The final
 * `degraded` source only applies when no declared/observed Abs was supplied.
 */
export function resolveEntryAbs(input: EntryAbsInput): EntryAbsResolution {
  const sources: AbsEvidence[] = [];
  if (input.contract !== undefined) sources.push(declaredOf(input.contract, "contract"));
  if (input.annotation !== undefined) sources.push(declaredOf(input.annotation, "annotation"));
  const observed = input.observed ?? [];
  for (let i = 0; i < observed.length; i++) {
    sources.push(observedOf(observed[i]!, input.observedPaths?.[i] ?? 1));
  }
  sources.push(degradedOf(input.degraded ?? DIAG.unknownInference));
  return resolveEntryEvidence(sources);
}

// ---------------------------------------------------------------------------
// Route decisions (renderer-facing provenance)
// ---------------------------------------------------------------------------

/**
 * Which source supplies a rendered public slot:
 * contract > annotation/default > observed (when informative) > HOF relation > degraded.
 *
 * `observedNoInfo` corresponds to the legacy text check `isNoInfoType(text)` (unknown /
 * any): an uninformative observation yields to a HOF relation when one exists.
 */
export type EntryRoute = "contract" | "annotation" | "observed" | "hof" | "degraded";

export type EntryRouteInput = {
  readonly hasContract: boolean;
  readonly hasAnnotation?: boolean;
  readonly hasObserved?: boolean;
  readonly observedNoInfo?: boolean;
  readonly hasRelation?: boolean;
};

export function chooseEntryRoute(input: EntryRouteInput): EntryRoute {
  if (input.hasContract) return "contract";
  if (input.hasAnnotation) return "annotation";
  if (input.hasObserved && input.observedNoInfo !== true) return "observed";
  if (input.hasRelation) return "hof";
  if (input.hasObserved) return "observed";
  return "degraded";
}

/**
 * Contract param face: declared params + optional reviewed contract return + readable
 * return display. Returns undefined when there is no declared evidence at all.
 */
export interface DtsContractFace {
  params: Array<{ name: string; abs: Abs; optional?: boolean; display?: string }>;
  return?: Abs;
  /** Readable contract text for JSDoc only (does not participate in type projection). */
  returnDisplay?: string;
}

/** Contract param slot (Abs + optionality flag). */
export type ContractParam = { abs: Abs; optional?: boolean };

/**
 * Build a dts contract face from already-reviewed declared evidence. Byte-compatible
 * with the object construction formerly inlined in `nudojs/export/dts-face.ts`.
 */
export function contractFaceOf(
  params: Array<{ name: string; abs: Abs; optional?: boolean; display?: string }>,
  returnAbs: Abs | undefined,
  returnDisplay?: string,
): DtsContractFace | undefined {
  if (params.length === 0 && returnAbs === undefined) return undefined;
  return {
    params,
    ...(returnAbs !== undefined ? { return: returnAbs } : {}),
    ...(returnDisplay !== undefined ? { returnDisplay } : {}),
  };
}

/**
 * A non-empty handwritten contract param face suppresses the top-level HOF generic
 * projection (declared contract params are the authority; HOF relations still merge
 * per-slot in `computeMainSignature`).
 */
export function contractParamsSupersedeHof(
  contract: Pick<DtsContractFace, "params"> | undefined,
): boolean {
  return (contract?.params.length ?? 0) > 0;
}

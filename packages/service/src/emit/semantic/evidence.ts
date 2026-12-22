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
import type { Abs } from "@nudojs/core";
// 通用入口证据优先级原语已迁至 core（internal 面）；此处只做 re-export 保持
// service semantic 的模块导出不变，service-only 路由 / contract face 留在本文件。
export {
  resolveEntryAbs,
  resolveEntryEvidence,
  type AbsEvidence,
  type AbsProvenance,
  type EntryAbsInput,
  type EntryAbsResolution,
} from "@nudojs/core/internal";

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
 * Contract-only param source precedence (`contractOnlySignature`):
 * declared contract slot > HOF relation > JS default-value evidence > unknown.
 */
export type ContractOnlyParamRoute = "contract" | "hof" | "default" | "unknown";

export type ContractOnlyParamRouteInput = {
  readonly hasContract: boolean;
  readonly hasHof: boolean;
  readonly hasDefault: boolean;
};

export function chooseContractOnlyParamRoute(
  input: ContractOnlyParamRouteInput,
): ContractOnlyParamRoute {
  if (input.hasContract) return "contract";
  if (input.hasHof) return "hof";
  if (input.hasDefault) return "default";
  return "unknown";
}

/**
 * Contract-only return precedence (`contractOnlySignature`): declared contract
 * return > observed fallback (raw widen) > unknown.
 */
export type ContractOnlyReturnRoute = "contract" | "observed" | "unknown";

export type ContractOnlyReturnRouteInput = {
  readonly hasContract: boolean;
  readonly hasObserved: boolean;
};

export function chooseContractOnlyReturnRoute(
  input: ContractOnlyReturnRouteInput,
): ContractOnlyReturnRoute {
  if (input.hasContract) return "contract";
  if (input.hasObserved) return "observed";
  return "unknown";
}

/** One contract-level overload arm face (shared layout; per-arm param/return Abs). */
export type DtsOverloadFace = {
  params: Array<{ name: string; abs: Abs; optional?: boolean }>;
  return?: Abs;
};

/**
 * Contract param face: declared params + optional reviewed contract return + readable
 * return display. Returns undefined when there is no declared evidence at all.
 */
export interface DtsContractFace {
  params: Array<{ name: string; abs: Abs; optional?: boolean; display?: string }>;
  return?: Abs;
  /** Readable contract text for JSDoc only (does not participate in type projection). */
  returnDisplay?: string;
  /**
   * Check-only relational obligations (`rel(op, name)`) declared by the contract,
   * as `slot: display` entries. Validator projections fail closed on entries that
   * carry them; dts emits the slot domain plus the `Contract:` comment only.
   */
  relational?: readonly string[];
  /**
   * Sidecar `overloads(...)` arms (declaration order). When present, top-level
   * dts emission renders one signature per arm instead of collapsing to the
   * canonical union face; the arm Abs values are already per-arm constraints.
   */
  overloads?: DtsOverloadFace[];
  /** Export-root deprecation marker (`.deprecated(reason?)`) → `@deprecated` JSDoc. */
  deprecated?: { readonly reason?: string };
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

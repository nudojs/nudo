/**
 * Entry evidence precedence（core 共享原语，此前住在 service semantic 层）。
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
 *
 * 仅 import 叶子模块（abs / objects / diagnostics），不得 import contract.ts 或 exec，
 * 避免与 contract decision 面互相成环。
 */
import type { Abs } from "../abs.ts";
import { joinAbs } from "../objects.ts";
import { DIAG, type DiagCode } from "../diagnostics/diag-codes.ts";
import {
  declaredOf,
  degradedOf,
  observedOf,
  resolvePublicType,
  type Evidence,
} from "../diagnostics/evidence.ts";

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
export function safeObservedJoin(fallback: Abs): (a: Abs, b: Abs) => Abs {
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

/**
 * Canonical degradation taxonomy (ADR 0001 §4 D3).
 *
 * Single source of truth for:
 * - contract evidence codes: diagnoses that can only arise because a contract
 *   was declared (sidecar/inline) and its resolution / conjunction failed;
 * - surface degradation codes: evidence that the public surface lost a
 *   declared guarantee or precision (contract evidence + generic inference /
 *   load degradation);
 * - unknown-explanation issue families consumed by `diagnostics/explain.ts`.
 *
 * Leaf module: imports only `diag-codes.ts` (no exec / service / nudojs).
 */
import { DIAG, type DiagCode } from "./diag-codes.ts";

/**
 * Contract evidence family. Each code is producible only by contract
 * resolution / loading / conjunction, so its presence is itself proof that a
 * contract was declared — even when provenance cannot be recovered because
 * resolution failed.
 */
export const CONTRACT_EVIDENCE_CODES: readonly DiagCode[] = [
  DIAG.contractLoad,
  DIAG.contractParamMismatch,
  DIAG.contractConflict,
  DIAG.contractSyntax,
  DIAG.contractCycle,
];

/**
 * Degradation evidence that does not itself prove a contract was declared:
 * engine/internal failures, unmodelled source surface, and module-level
 * load/eval failures.
 */
const GENERIC_DEGRADED_CODES: readonly DiagCode[] = [
  DIAG.internal,
  DIAG.unknownInference,
  DIAG.moduleThrow,
  DIAG.moduleEvalAborted,
  DIAG.evalAborted,
  DIAG.annotationUnresolved,
  DIAG.typeExpansionTruncated,
  DIAG.recursionTruncated,
];

/**
 * Complete set of diagnostics that mean the public surface is degraded.
 * Export surfaces every member (fail-closed); the publish gate additionally
 * decides blocking from contract evidence / declared-contract attribution.
 */
export const SURFACE_DEGRADED_CODES: readonly DiagCode[] = [
  ...CONTRACT_EVIDENCE_CODES,
  ...GENERIC_DEGRADED_CODES,
];

const CONTRACT_EVIDENCE_SET: ReadonlySet<string> = new Set(CONTRACT_EVIDENCE_CODES);
const SURFACE_DEGRADED_SET: ReadonlySet<string> = new Set(SURFACE_DEGRADED_CODES);

export function isContractEvidenceCode(code: string): boolean {
  return CONTRACT_EVIDENCE_SET.has(code);
}

export function isDegradedCode(code: string): boolean {
  return SURFACE_DEGRADED_SET.has(code);
}

/**
 * Unknown-explanation issue families (ABS-02, `diagnostics/explain.ts`).
 * Anchored on `DIAG` where a registered code exists; `nudo:call-truncated`
 * predates the registry and is kept verbatim to preserve explain behavior.
 */
export const MISSING_ENV_DIAG_CODES: ReadonlySet<string> = new Set<string>([
  DIAG.envUnresolved,
  DIAG.moduleMissing,
  DIAG.moduleUnreadable,
  DIAG.moduleCycle,
  DIAG.moduleDepth,
  DIAG.missingExport,
  DIAG.exportsUnresolved,
  DIAG.contractLoad,
]);

export const UNSUPPORTED_DIAG_CODES: ReadonlySet<string> = new Set<string>([
  DIAG.noMethod,
  DIAG.missingSlot,
  DIAG.unknownRecv,
  DIAG.unknownInference,
  DIAG.hostEffectBlocked,
  DIAG.mockInvalid,
  DIAG.unsupportedSyntax,
]);

export const BUDGET_DIAG_CODES: ReadonlySet<string> = new Set<string>([
  DIAG.recursionTruncated,
  DIAG.loopTruncated,
  DIAG.promiseMicroTruncated,
  "nudo:call-truncated",
]);

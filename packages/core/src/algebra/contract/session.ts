/**
 * Analysis-scoped contract resolution session.
 *
 * `effectiveContract` is the single read point for handwritten/sidecar/generated
 * contracts, but it is intentionally uncached for standalone callers. Inside one
 * analysis (checkSource, scans, generalize), the same (source, function, options)
 * pair is resolved repeatedly by different callers (same-file faces, cross-module
 * faces, case scan, literal scans, generalize L0). This module owns the
 * per-analysis cache:
 *
 * - Scope: AsyncLocalStorage, opened fresh by checkSource (`runWithContractSession`)
 *   and lazily by standalone scan entry points (`withContractSession`). Standalone
 *   `effectiveContract` calls outside a session keep their exact uncached semantics.
 * - Key: source hash, fnName, fromFile, loadModule identity, autoBind identity,
 *   projectDir, and file-level sidecar/deps fingerprints registered by the analysis
 *   entry (or supplied explicitly).
 * - Diagnostics: each miss records the contract diagnostics emitted during
 *   resolution alongside `eff`. Diagnostics are emitted normally on the miss (not
 *   stolen/reordered) and cached hits do not re-emit them, matching the previous
 *   per-caller memos (no double-report on repeated resolves in one analysis).
 *   Callers that need the recorded list can use `resolveEffectiveContractWithDiags`.
 * - Faces: the session also owns the per-analysis contract-face WeakMap (see
 *   contract-face.ts) so reused module objects cannot carry stale faces from a
 *   previous check into the next.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { hashSource } from "../key/hash-source.ts";
import { loadModuleId } from "../key/memo-identity.ts";
import {
  captureContractDiags,
  effectiveContract,
  isContractDiagConsumed,
  replayContractDiag,
  type ContractDiag,
  type EffectiveContract,
  type EffectiveContractOpts,
} from "./contract.ts";

/** Identity registry for autoBind predicates (same lifetime/role as loadModuleId). */
const autoBindIds = new WeakMap<object, number>();
let nextAutoBindId = 1;

/** Stable memo-key component for `EffectiveContractOpts.autoBind`. */
export function autoBindIdentityKey(
  autoBind: EffectiveContractOpts["autoBind"],
): string {
  if (autoBind === undefined || autoBind === true) return "ab1";
  if (autoBind === false) return "ab0";
  let id = autoBindIds.get(autoBind);
  if (id === undefined) {
    id = nextAutoBindId++;
    autoBindIds.set(autoBind, id);
  }
  return `abf${id}`;
}

/** File-level dependency fingerprints that can affect contract resolution. */
export type ContractFileFingerprints = {
  /** Ambient sidecar closure fingerprint (sidecarClosureFingerprint / check memo). */
  sidecarFp?: string;
  /** Load-deps fingerprint (loadModuleDepsFingerprint / check/generalize memo). */
  depsFp?: string;
};

/** Result of one session resolution (cached entries keep their diagnostic list). */
export type ContractResolution = {
  eff: EffectiveContract | undefined;
  diags: ContractDiag[];
};

/** Identity part shared by all functions resolved from the same file/options. */
function fileIdentityKey(source: string, opts: EffectiveContractOpts): string {
  return [
    hashSource(source),
    opts.fromFile ?? "",
    String(loadModuleId(opts.loadModule)),
    autoBindIdentityKey(opts.autoBind),
    opts.projectDir ?? "-",
  ].join("\u0000");
}

function mergeFingerprints(
  base: ContractFileFingerprints | undefined,
  override: ContractFileFingerprints | undefined,
): ContractFileFingerprints | undefined {
  if (base === undefined && override === undefined) return undefined;
  const out: ContractFileFingerprints = { ...(base ?? {}) };
  if (override?.sidecarFp !== undefined) out.sidecarFp = override.sidecarFp;
  if (override?.depsFp !== undefined) out.depsFp = override.depsFp;
  return out;
}

export class ContractSession {
  private readonly entries = new Map<string, ContractResolution>();
  private readonly fingerprints = new Map<string, ContractFileFingerprints>();
  /**
   * Per-analysis contract-face registry (WeakMap keyed by fn object identity).
   * Typed loosely as `unknown` values to avoid a contract-face -> session ->
   * contract-face type cycle; contract-face.ts owns the concrete view.
   */
  readonly faces = new WeakMap<object, unknown>();

  registerFingerprints(
    source: string,
    opts: EffectiveContractOpts,
    fp: ContractFileFingerprints,
  ): void {
    const key = fileIdentityKey(source, opts);
    this.fingerprints.set(key, mergeFingerprints(this.fingerprints.get(key), fp)!);
  }

  private resolutionKey(
    source: string,
    fnName: string,
    opts: EffectiveContractOpts,
    fpOverride?: ContractFileFingerprints,
  ): string {
    const fileKey = fileIdentityKey(source, opts);
    // The analysis entry's registered file fingerprints are authoritative for
    // every caller sharing this file identity (one resolve key across
    // generalize/scan/faces). Explicit fingerprints are the fallback for
    // standalone session use.
    const registered = this.fingerprints.get(fileKey);
    const fp = registered ?? mergeFingerprints(undefined, fpOverride);
    return [
      fileKey,
      fnName,
      fp?.depsFp ?? "-",
      fp?.sidecarFp ?? "-",
    ].join("\u0000");
  }

  resolve(
    source: string,
    fnName: string,
    opts: EffectiveContractOpts = {},
    fpOverride?: ContractFileFingerprints,
  ): ContractResolution {
    const key = this.resolutionKey(source, fnName, opts, fpOverride);
    const hit = this.entries.get(key);
    if (hit !== undefined) {
      // Normally cached diagnostics stay pending in the scoped channel and hits
      // do not re-emit them (no duplicate reports). If an inner speculative
      // probe drained them (fn-return trial anchors takeContractDiagsSince and
      // discards the slice), restore them so the real caller still observes
      // contract diagnostics.
      for (const d of hit.diags) {
        if (isContractDiagConsumed(d)) replayContractDiag(d);
      }
      return hit;
    }
    const { value, diags } = captureContractDiags(() =>
      effectiveContract(source, fnName, opts),
    );
    const entry: ContractResolution = { eff: value, diags };
    this.entries.set(key, entry);
    return entry;
  }
}

const sessionAls = new AsyncLocalStorage<ContractSession>();
/** Synchronous analysis entries avoid creating an AsyncContextFrame per file. */
let activeSyncSession: ContractSession | undefined;

/** Current analysis contract session (undefined outside scoped analysis). */
export function currentContractSession(): ContractSession | undefined {
  return activeSyncSession ?? sessionAls.getStore();
}

/** Run `body` with a brand-new contract session (nested analysis isolation; async-safe). */
export function runWithContractSession<R>(body: () => R): R {
  return sessionAls.run(new ContractSession(), body);
}

/**
 * Synchronous fast path for entries that are fully synchronous (checkSource,
 * analyzeFileUncached). Uses a plain stack instead of AsyncLocalStorage.
 */
export function runWithContractSessionSync<R>(body: () => R): R {
  const prev = activeSyncSession;
  activeSyncSession = new ContractSession();
  try {
    return body();
  } finally {
    activeSyncSession = prev;
  }
}

/** Reuse the active session, or open a fresh one for a standalone entry point. */
export function withContractSession<R>(body: () => R): R {
  return currentContractSession() !== undefined ? body() : runWithContractSession(body);
}

/** Synchronous standalone scope helper (same reuse rule as withContractSession). */
export function withContractSessionSync<R>(body: () => R): R {
  return currentContractSession() !== undefined ? body() : runWithContractSessionSync(body);
}

/** Register file fingerprints for later resolves matching source/options in this analysis. */
export function registerContractFingerprints(
  source: string,
  opts: EffectiveContractOpts,
  fp: ContractFileFingerprints,
): void {
  currentContractSession()?.registerFingerprints(source, opts, fp);
}

/**
 * Session-aware effectiveContract resolver. Outside an analysis session this
 * delegates directly to uncached `effectiveContract` (standalone semantics
 * byte-identical, including diagnostic emission order).
 */
export function resolveEffectiveContract(
  source: string,
  fnName: string,
  opts: EffectiveContractOpts = {},
  fpOverride?: ContractFileFingerprints,
): EffectiveContract | undefined {
  const session = currentContractSession();
  if (session === undefined) return effectiveContract(source, fnName, opts);
  return session.resolve(source, fnName, opts, fpOverride).eff;
}

/** Like resolveEffectiveContract but returns the recorded diagnostics too. */
export function resolveEffectiveContractWithDiags(
  source: string,
  fnName: string,
  opts: EffectiveContractOpts = {},
  fpOverride?: ContractFileFingerprints,
): ContractResolution {
  const session = currentContractSession();
  if (session !== undefined) return session.resolve(source, fnName, opts, fpOverride);
  const { value, diags } = captureContractDiags(() =>
    effectiveContract(source, fnName, opts),
  );
  return { eff: value, diags };
}

/**
 * Service-side adapter over core's analysis-scoped contract resolution session.
 *
 * Every service contract read (analyzer cases/entry, case emitter, derivation,
 * draft, contract surface) resolves through `resolveServiceContract*` so one
 * analysis/command shares a single full-key cache (source hash, fn name,
 * fromFile, loadModule identity, autoBind identity, projectDir, and sidecar/dep
 * fingerprints). Standalone callers outside a session keep core's exact
 * uncached semantics.
 *
 * Fingerprints are registered per service invocation before resolving. The
 * per-session cache lets a command that ran an uncached analysis first (which
 * already computed the dependency fingerprint) reuse that registration for its
 * subsequent emit reads instead of rescanning the module graph; a later
 * invocation still refreshes the fingerprint, so edits inside a long-lived
 * session cannot hit stale contract resolutions.
 */
import type { EffectiveContract, EffectiveContractOpts } from "@nudojs/core";
import {
  type ContractFileFingerprints,
  type ContractResolution,
  type ContractSession,
  currentContractSession,
  hashSource,
  loadModuleDepsFingerprint,
  registerContractFingerprints,
  resolveEffectiveContract,
  resolveEffectiveContractWithDiags,
  withContractSession,
  withContractSessionSync,
} from "@nudojs/core/internal";

type ContractFpOptions = {
  /**
   * Pre-computed dependency fingerprint (already hashed with `hashSource`,
   * matching the analyzer's `fnDepSeg`). `null`/missing asks the adapter to
   * compute it (used when analyzer fingerprinting failed closed).
   */
  depsFp?: string | null;
};

type CachedFingerprints = {
  fp: ContractFileFingerprints;
  seq: number;
};

const loaderIds = new WeakMap<object, number>();
let nextLoaderId = 1;

function loaderKey(loadModule: EffectiveContractOpts["loadModule"]): string {
  if (!loadModule) return "lm0";
  let id = loaderIds.get(loadModule);
  if (id === undefined) {
    id = nextLoaderId++;
    loaderIds.set(loadModule, id);
  }
  return `lm${id}`;
}

const autoBindIds = new WeakMap<object, number>();
let nextAutoBindId = 1;

function autoBindKey(autoBind: EffectiveContractOpts["autoBind"]): string {
  if (autoBind === undefined || autoBind === true) return "ab1";
  if (autoBind === false) return "ab0";
  let id = autoBindIds.get(autoBind);
  if (id === undefined) {
    id = nextAutoBindId++;
    autoBindIds.set(autoBind, id);
  }
  return `abf${id}`;
}

/** Mirror core session's file identity so helper-side reuse matches contract keys. */
function serviceFileKey(source: string, opts: EffectiveContractOpts): string {
  return [
    hashSource(source),
    opts.fromFile ?? "",
    loaderKey(opts.loadModule),
    autoBindKey(opts.autoBind),
    opts.projectDir ?? "-",
  ].join("\u0000");
}

const fingerprintCache = new WeakMap<ContractSession, Map<string, CachedFingerprints>>();
let fingerprintSeq = 0;

function cacheOf(session: ContractSession): Map<string, CachedFingerprints> {
  let cache = fingerprintCache.get(session);
  if (!cache) {
    cache = new Map();
    fingerprintCache.set(session, cache);
  }
  return cache;
}

/** Monotonic sequence for fingerprint registrations; used to detect in-invocation registration. */
export function currentServiceContractFingerprintSeq(): number {
  return fingerprintSeq;
}

function computeFingerprints(
  source: string,
  opts: EffectiveContractOpts,
): ContractFileFingerprints | undefined {
  if (!opts.loadModule || !opts.fromFile) return undefined;
  try {
    const dfp = loadModuleDepsFingerprint(source, opts.loadModule, opts.fromFile);
    // Match the analyzer's `fnDepSeg` representation (hashSource(dfp.fp)) so an
    // analysis registration and an emit registration hit the exact same key.
    return { depsFp: hashSource(dfp.fp) };
  } catch {
    return undefined;
  }
}

/** Open a session or reuse the active one (standalone binary-identical fallback in core). */
export function withServiceContractSession<R>(body: () => R): R {
  return withContractSession(body);
}

/** Synchronous analysis entry fast path (no AsyncLocalStorage frame). */
export function withServiceContractSessionSync<R>(body: () => R): R {
  return withContractSessionSync(body);
}

/** Session-aware effective contract read for service sites. */
export function resolveServiceContract(
  source: string,
  fnName: string,
  opts: EffectiveContractOpts = {},
  fpOverride?: ContractFileFingerprints,
): EffectiveContract | undefined {
  return resolveEffectiveContract(source, fnName, opts, fpOverride);
}

/** Session-aware effective contract read plus the resolution's recorded diagnostics. */
export function resolveServiceContractWithDiags(
  source: string,
  fnName: string,
  opts: EffectiveContractOpts = {},
  fpOverride?: ContractFileFingerprints,
): ContractResolution {
  return resolveEffectiveContractWithDiags(source, fnName, opts, fpOverride);
}

/**
 * Register fingerprints for an authoritative analysis entry. A pre-computed
 * `depsFp` (analyzer `fnDepSeg`) avoids a second module-graph scan; when the
 * analyzer failed closed (`null`), recompute so the key still changes if the
 * graph later becomes readable.
 */
export function registerServiceContractFingerprints(
  source: string,
  opts: EffectiveContractOpts,
  options: ContractFpOptions = {},
): void {
  const session = currentContractSession();
  if (!session) return;
  const fp =
    options.depsFp !== undefined && options.depsFp !== null && options.depsFp !== ""
      ? { depsFp: options.depsFp }
      : computeFingerprints(source, opts);
  if (!fp) return;
  const key = serviceFileKey(source, opts);
  const seq = ++fingerprintSeq;
  cacheOf(session).set(key, { fp, seq });
  registerContractFingerprints(source, opts, fp);
}

/**
 * Ensure fingerprints are registered before an emit resolution. If the same
 * invocation already registered this exact file identity (e.g. its analysis
 * step), reuse it; otherwise compute and register fresh fingerprints so a
 * stale registration from an earlier invocation in the same session is never
 * reused after a sidecar/dependency edit.
 */
export function ensureServiceContractFingerprints(
  source: string,
  opts: EffectiveContractOpts,
  sinceSeq: number,
): void {
  const session = currentContractSession();
  if (!session) return;
  const key = serviceFileKey(source, opts);
  const cached = cacheOf(session).get(key);
  if (cached !== undefined && cached.seq > sinceSeq) return;
  const fp = computeFingerprints(source, opts);
  if (!fp) return;
  const seq = ++fingerprintSeq;
  cacheOf(session).set(key, { fp, seq });
  registerContractFingerprints(source, opts, fp);
}

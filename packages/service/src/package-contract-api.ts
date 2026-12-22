/**
 * Package contract API model: deterministic canonicalization, API hash, and
 * conservative compatibility diff for `*.nudo.js` / `*.nudo.mjs` exports.
 *
 * Pure leaf module (no package-contract loader import): usable by the resolver
 * (manifest API-hash verification / cache fingerprints), `.d.ts` projection,
 * package health checks, and CLI governance commands without cycles.
 */
import { createHash } from "node:crypto";
import {
  derefConstraint,
  formatConstraint,
  isIntFlag,
  isNudoConstraint,
  type NudoConstraint,
  type NudoFnConstraint,
  type NudoKlassConstraint,
} from "@nudojs/core";

export const PACKAGE_CONTRACT_API_ALGORITHM = "nudo-package-api-v1";

const API_CONSTRAINT_MAX_DEPTH = 64;
const API_VALUE_MAX_DEPTH = 64;

export class PackageContractApiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PackageContractApiError";
  }
}

export const PACKAGE_CONTRACT_SIGNATURE_ALGORITHM = "ed25519";

export type PackageContractSignature = {
  readonly algorithm: typeof PACKAGE_CONTRACT_SIGNATURE_ALGORITHM;
  readonly keyId: string;
  /** Canonical base64url Ed25519 signature (64 raw bytes / 86 chars). */
  readonly signature: string;
};

const SIGNATURE_KEYS = new Set(["algorithm", "keyId", "signature"]);
const SIGNATURE_KEY_ID_MAX_CHARS = 128;

/**
 * Validate a manifest `nudo.contractSignatures[subpath]` declaration. Shape
 * errors fail closed (manifest scan error / `nudo:contract-load`); cryptographic
 * verification happens later against consumer-trusted keys.
 */
export function parsePackageContractSignature(
  value: unknown,
): { ok: true; signature: PackageContractSignature } | { ok: false; reason: string } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, reason: "signature declaration must be an object" };
  }
  const rec = value as Record<string, unknown>;
  const unknown = Object.keys(rec).filter((k) => !SIGNATURE_KEYS.has(k));
  if (unknown.length > 0) {
    return {
      ok: false,
      reason: `unknown key(s) ${unknown.map((k) => JSON.stringify(k)).join(", ")}; allowed keys are algorithm, keyId, signature`,
    };
  }
  if (rec.algorithm !== PACKAGE_CONTRACT_SIGNATURE_ALGORITHM) {
    return {
      ok: false,
      reason: `algorithm must be ${JSON.stringify(PACKAGE_CONTRACT_SIGNATURE_ALGORITHM)}`,
    };
  }
  if (typeof rec.keyId !== "string" || rec.keyId.trim().length === 0) {
    return { ok: false, reason: "keyId must be a non-empty string" };
  }
  const keyId = rec.keyId.trim();
  if (keyId.length > SIGNATURE_KEY_ID_MAX_CHARS) {
    return {
      ok: false,
      reason: `keyId exceeds ${SIGNATURE_KEY_ID_MAX_CHARS} characters`,
    };
  }
  if (typeof rec.signature !== "string") {
    return { ok: false, reason: "signature must be a base64url string" };
  }
  if (!/^[A-Za-z0-9_-]+$/.test(rec.signature)) {
    return { ok: false, reason: "signature must be unpadded base64url" };
  }
  const bytes = Buffer.from(rec.signature, "base64url");
  if (bytes.length !== 64 || bytes.toString("base64url") !== rec.signature) {
    return {
      ok: false,
      reason: "signature must be a canonical 64-byte Ed25519 base64url value",
    };
  }
  return {
    ok: true,
    signature: {
      algorithm: PACKAGE_CONTRACT_SIGNATURE_ALGORITHM,
      keyId,
      signature: rec.signature,
    },
  };
}

export type PackageContractEscapeMarker = {
  readonly kind: "skip" | "opaque";
  readonly returns?: NudoConstraint;
  /** P2.7 export-root deprecation metadata (`deprecated: true | reason`). */
  readonly deprecation?: PackageContractDeprecation;
};

export type PackageContractDeprecation = {
  readonly reason?: string;
};

const DEPRECATION_REASON_MAX_CHARS = 512;
const DEPRECATION_KEYS = new Set(["reason"]);

/**
 * Validate an export-root deprecation metadata object
 * (`NudoConstraint.deprecation` from `.deprecated(reason?)`). Shared by API
 * hashing, `.d.ts` projection and health checks; malformed/unknown keys fail
 * closed instead of being silently ignored.
 */
export function parsePackageContractDeprecation(
  value: unknown,
): { ok: true; deprecation?: PackageContractDeprecation } | { ok: false; reason: string } {
  if (value === undefined) return { ok: true };
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, reason: "deprecation must be an object { reason?: string }" };
  }
  const rec = value as Record<string, unknown>;
  const unknown = Object.keys(rec).filter((k) => !DEPRECATION_KEYS.has(k));
  if (unknown.length > 0) {
    return {
      ok: false,
      reason: `unknown key(s) ${unknown.map((k) => JSON.stringify(k)).join(", ")}; allowed key is reason`,
    };
  }
  if (rec.reason === undefined) return { ok: true, deprecation: {} };
  if (typeof rec.reason !== "string") {
    return { ok: false, reason: "deprecation reason must be a string" };
  }
  const trimmed = rec.reason.trim();
  if (trimmed.length > DEPRECATION_REASON_MAX_CHARS) {
    return {
      ok: false,
      reason: `deprecation reason exceeds ${DEPRECATION_REASON_MAX_CHARS} characters`,
    };
  }
  return { ok: true, deprecation: trimmed.length > 0 ? { reason: trimmed } : {} };
}

const ESCAPE_MARKER_KEYS = new Set(["skip", "opaque", "returns", "deprecated"]);

/**
 * Validate an independent escape-marker export (`{ skip: true }` /
 * `{ opaque: true, returns: <constraint>, deprecated: true | reason }`).
 * Shared by `.d.ts` projection, API hashing and health checks; unknown keys and
 * invalid `returns`/`deprecated` fail closed.
 */
export function parsePackageContractEscapeMarker(
  value: unknown,
): { ok: true; marker: PackageContractEscapeMarker } | { ok: false; reason: string } | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  if (isNudoConstraint(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (!Object.hasOwn(record, "skip") && !Object.hasOwn(record, "opaque")) return undefined;
  const unknown = Object.keys(record).filter((k) => !ESCAPE_MARKER_KEYS.has(k));
  if (unknown.length > 0) {
    return {
      ok: false,
      reason: `unknown key(s) ${unknown.map((k) => JSON.stringify(k)).join(", ")}; allowed keys are skip, opaque, returns, deprecated`,
    };
  }
  const skip = record.skip;
  const opaque = record.opaque;
  if (skip !== undefined && skip !== true) {
    return { ok: false, reason: "skip must be true when present" };
  }
  if (opaque !== undefined && opaque !== true) {
    return { ok: false, reason: "opaque must be true when present" };
  }
  if (skip === true && opaque === true) {
    return { ok: false, reason: "skip and opaque are mutually exclusive" };
  }
  if (record.returns !== undefined && !isNudoConstraint(record.returns)) {
    return { ok: false, reason: "returns must be a NudoConstraint when present" };
  }
  let deprecation: PackageContractDeprecation | undefined;
  if (Object.hasOwn(record, "deprecated")) {
    const raw = record.deprecated;
    if (raw === true) {
      deprecation = {};
    } else if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (trimmed.length > DEPRECATION_REASON_MAX_CHARS) {
        return {
          ok: false,
          reason: `deprecated reason exceeds ${DEPRECATION_REASON_MAX_CHARS} characters`,
        };
      }
      deprecation = trimmed.length > 0 ? { reason: trimmed } : {};
    } else {
      return { ok: false, reason: "deprecated must be true or a string reason when present" };
    }
  }
  return {
    ok: true,
    marker: {
      kind: skip === true ? "skip" : "opaque",
      ...(record.returns !== undefined ? { returns: record.returns as NudoConstraint } : {}),
      ...(deprecation !== undefined ? { deprecation } : {}),
    },
  };
}

export type PackageContractApiExportKind = "fn" | "class" | "value" | "escape" | "bag";

export type PackageContractApiEntry = {
  readonly exportName: string;
  readonly kind: PackageContractApiExportKind;
  /** Deterministic per-export API hash (`sha256:<hex>`). */
  readonly hash: string;
  /** Human-readable contract display (not part of the hash identity). */
  readonly display: string;
  /** Export-root deprecation marker (`fn(...).deprecated(reason?)`) when present. */
  readonly deprecation?: PackageContractDeprecation;
};

export type PackageContractApiDescription = {
  readonly algorithm: typeof PACKAGE_CONTRACT_API_ALGORITHM;
  /** Deterministic public API hash over every export (`sha256:<hex>`). */
  readonly hash: string;
  readonly exports: readonly PackageContractApiEntry[];
};

function sha256Tagged(text: string): string {
  return `sha256:${createHash("sha256").update(text).digest("hex")}`;
}

function encodeSpecialNumber(n: number): { $number: string } {
  if (Number.isNaN(n)) return { $number: "NaN" };
  if (Object.is(n, -0)) return { $number: "-0" };
  if (n === Infinity) return { $number: "Infinity" };
  if (n === -Infinity) return { $number: "-Infinity" };
  return { $number: String(n) };
}

function stableJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => stableJson(v)).join(",")}]`;
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec).sort();
    return `{${keys
      .map((k) => `${JSON.stringify(k)}:${stableJson(rec[k])}`)
      .join(",")}}`;
  }
  throw new PackageContractApiError(`cannot canonicalize value of type ${typeof value}`);
}

type CanonState = {
  active: Set<object>;
  depth: number;
};

function canonTermOrPred(value: unknown, state: CanonState, where: string): unknown {
  if (state.depth > API_CONSTRAINT_MAX_DEPTH) {
    throw new PackageContractApiError(`constraint nesting exceeds ${API_CONSTRAINT_MAX_DEPTH} at ${where}`);
  }
  if (value === null) return null;
  if (value === undefined) return { $undefined: true };
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return encodeSpecialNumber(value);
  if (typeof value === "bigint") return { $bigint: value.toString() };
  if (typeof value === "function" || typeof value === "symbol") {
    throw new PackageContractApiError(`unsupported ${typeof value} value in contract at ${where}`);
  }
  if (typeof value !== "object") {
    throw new PackageContractApiError(`unsupported value in contract at ${where}`);
  }
  if (state.active.has(value)) {
    throw new PackageContractApiError(`cyclic contract value at ${where}`);
  }
  if (isNudoConstraint(value)) {
    return canonConstraint(value, state, where);
  }
  if (Array.isArray(value)) {
    state.active.add(value);
    state.depth += 1;
    const out = value.map((item, i) => canonTermOrPred(item, state, `${where}[${i}]`));
    state.depth -= 1;
    state.active.delete(value);
    return out;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== null && proto !== Object.prototype) {
    throw new PackageContractApiError(`non-plain object in contract at ${where}`);
  }
  state.active.add(value);
  state.depth += 1;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    out[key] = canonTermOrPred((value as Record<string, unknown>)[key], state, `${where}.${key}`);
  }
  state.depth -= 1;
  state.active.delete(value);
  return out;
}

/**
 * P2.14: canonical klass constraint — `extends` (base klass tree) and
 * `ctorInherited` are part of the API surface (they change the emitted .d.ts
 * and constructor signature), so they enter the hash.
 */
function canonKlass(k: NudoKlassConstraint, state: CanonState, where: string): unknown {
  if (state.depth > API_CONSTRAINT_MAX_DEPTH) {
    throw new PackageContractApiError(`constraint nesting exceeds ${API_CONSTRAINT_MAX_DEPTH} at ${where}`);
  }
  state.depth += 1;
  try {
    const out: Record<string, unknown> = {
      name: k.name,
      instance: canonConstraint(k.instance, state, `${where}.instance`),
      ctor: canonFn(k.ctor, state, `${where}.ctor`),
      ...(k.ctorInherited === true ? { ctorInherited: true } : {}),
      ...(k.statics !== undefined
        ? {
            statics: Object.keys(k.statics)
              .sort()
              .map((key) => [
                key,
                canonConstraint(k.statics![key]!, state, `${where}.statics.${key}`),
              ]),
          }
        : {}),
      ...(k.extends !== undefined
        ? { extends: canonKlass(k.extends, state, `${where}.extends`) }
        : {}),
    };
    return out;
  } finally {
    state.depth -= 1;
  }
}

function canonFn(fn: NudoFnConstraint, state: CanonState, where: string): unknown {
  if (state.depth > API_CONSTRAINT_MAX_DEPTH) {
    throw new PackageContractApiError(`constraint nesting exceeds ${API_CONSTRAINT_MAX_DEPTH} at ${where}`);
  }
  state.depth += 1;
  const out: Record<string, unknown> = {
    params: Object.entries(fn.params).map(([name, c]) => [name, canonConstraint(c, state, `${where}.${name}`)]),
  };
  if (fn.returns !== undefined) out.returns = canonConstraint(fn.returns, state, `${where}.returns`);
  if (fn.throws !== undefined) out.throws = canonConstraint(fn.throws, state, `${where}.throws`);
  if (fn.escape !== undefined) out.escape = fn.escape;
  if (fn.overloads !== undefined) {
    out.overloads = fn.overloads.map((arm, i) => canonFn(arm, state, `${where}.overloads[${i}]`));
  }
  state.depth -= 1;
  return out;
}

function canonConstraint(c: NudoConstraint, state: CanonState, where: string): unknown {
  if (state.depth > API_CONSTRAINT_MAX_DEPTH) {
    throw new PackageContractApiError(`constraint nesting exceeds ${API_CONSTRAINT_MAX_DEPTH} at ${where}`);
  }
  if (state.active.has(c)) {
    throw new PackageContractApiError(`cyclic constraint at ${where}`);
  }
  state.active.add(c);
  state.depth += 1;
  try {
    if (c.lazy) {
      let expanded: NudoConstraint;
      try {
        expanded = derefConstraint(c);
      } catch (e) {
        throw new PackageContractApiError(
          `lazy constraint at ${where} failed: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
      return canonConstraint(expanded, state, `${where}<lazy>`);
    }
    const out: Record<string, unknown> = {};
    if (c.binder !== undefined) out.binder = c.binder;
    if (c.ref !== undefined) {
      out.ref = {
        name: c.ref.name,
        ...(c.ref.path !== undefined ? { path: [...c.ref.path] } : {}),
      };
    }
    if (c.relational !== undefined) {
      out.relational = {
        rel: c.relational.rel,
        term: canonTermOrPred(c.relational.term, state, `${where}.relational.term`),
      };
    }
    if (c.prim !== undefined) out.prim = c.prim;
    if (isIntFlag(c)) out.int = true;
    if (c.readonly === true) out.readonly = true;
    if (c.isOptional === true) out.isOptional = true;
    if (c.deprecation !== undefined) {
      const parsed = parsePackageContractDeprecation(c.deprecation);
      if (!parsed.ok) {
        throw new PackageContractApiError(`${where}.deprecation is invalid: ${parsed.reason}`);
      }
      out.deprecation = parsed.deprecation ?? {};
    }
    if (c.preds.length > 0) {
      out.preds = c.preds.map((p, i) => canonTermOrPred(p, state, `${where}.preds[${i}]`));
    }
    if (c.fields !== undefined) {
      out.fields = Object.keys(c.fields)
        .sort()
        .map((key) => {
          const f = c.fields![key]!;
          return [
            key,
            {
              constraint: canonConstraint(f.constraint, state, `${where}.fields.${key}`),
              ...(f.optional === true ? { optional: true } : {}),
              ...(f.readonly === true ? { readonly: true } : {}),
            },
          ];
        });
    }
    if (c.index !== undefined) {
      out.index = {
        key: canonConstraint(c.index.key, state, `${where}.index.key`),
        value: canonConstraint(c.index.value, state, `${where}.index.value`),
      };
    }
    if (c.element !== undefined) out.element = canonConstraint(c.element, state, `${where}.element`);
    if (c.members !== undefined) {
      out.members = c.members.map((m, i) => canonConstraint(m, state, `${where}.members[${i}]`));
    }
    if (c.fn !== undefined) out.fn = canonFn(c.fn, state, `${where}.fn`);
    if (c.tuple !== undefined) {
      out.tuple = {
        elements: c.tuple.elements.map((el, i) =>
          canonConstraint(el, state, `${where}.tuple[${i}]`),
        ),
        ...(c.tuple.rest !== undefined
          ? { rest: canonConstraint(c.tuple.rest, state, `${where}.tuple.rest`) }
          : {}),
        ...(c.tuple.holes !== undefined ? { holes: [...c.tuple.holes] } : {}),
      };
    }
    if (c.brand !== undefined) {
      out.brand = {
        name: c.brand.name,
        shape: canonConstraint(c.brand.shape, state, `${where}.brand.shape`),
      };
    }
    if (c.eff !== undefined) {
      out.eff = {
        kind: c.eff.kind,
        inner: canonConstraint(c.eff.inner, state, `${where}.eff.inner`),
      };
    }
    if (c.klass !== undefined) {
      out.klass = canonKlass(c.klass, state, `${where}.klass`);
    }
    return out;
  } finally {
    state.depth -= 1;
    state.active.delete(c);
  }
}

function canonGeneric(value: unknown, state: CanonState, where: string): unknown {
  if (state.depth > API_VALUE_MAX_DEPTH) {
    throw new PackageContractApiError(`value nesting exceeds ${API_VALUE_MAX_DEPTH} at ${where}`);
  }
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return encodeSpecialNumber(value);
  if (typeof value === "bigint") return { $bigint: value.toString() };
  if (value === undefined) return { $undefined: true };
  if (typeof value === "function" || typeof value === "symbol") {
    throw new PackageContractApiError(`unsupported ${typeof value} export value at ${where}`);
  }
  if (typeof value !== "object") {
    throw new PackageContractApiError(`unsupported value type at ${where}`);
  }
  if (state.active.has(value)) {
    throw new PackageContractApiError(`cyclic value at ${where}`);
  }
  if (isNudoConstraint(value)) return canonConstraint(value, state, where);
  if (Array.isArray(value)) {
    state.active.add(value);
    state.depth += 1;
    const out = value.map((item, i) => canonGeneric(item, state, `${where}[${i}]`));
    state.depth -= 1;
    state.active.delete(value);
    return out;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== null && proto !== Object.prototype) {
    throw new PackageContractApiError(`non-plain object export value at ${where}`);
  }
  state.active.add(value);
  state.depth += 1;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    out[key] = canonGeneric((value as Record<string, unknown>)[key], state, `${where}.${key}`);
  }
  state.depth -= 1;
  state.active.delete(value);
  return out;
}

function displayOfConstraint(c: NudoConstraint): string {
  try {
    return formatConstraint(c);
  } catch {
    return "constraint";
  }
}

/**
 * Derive the deterministic public API description for package contract exports.
 * Deterministic over export-name ordering, shape-field ordering and canonical
 * constraint/value encoding; any unsupported/cyclic/non-finite-lazy export
 * fails closed with a `PackageContractApiError`.
 */
export function describePackageContractApi(
  exports: Record<string, unknown>,
): PackageContractApiDescription {
  if (exports === null || typeof exports !== "object" || Array.isArray(exports)) {
    throw new PackageContractApiError("package contract exports must be an object");
  }
  if (Object.getOwnPropertySymbols(exports).length > 0) {
    throw new PackageContractApiError("symbol-keyed package contract exports are not supported");
  }
  const names = Object.keys(exports).sort();
  const entries: PackageContractApiEntry[] = names.map((exportName) => {
    const value = exports[exportName];
    const where = `export ${JSON.stringify(exportName)}`;
    const marker = parsePackageContractEscapeMarker(value);
    if (marker !== undefined) {
      if (!marker.ok) {
        throw new PackageContractApiError(`${where} has an invalid escape marker: ${marker.reason}`);
      }
      const state: CanonState = { active: new Set(), depth: 0 };
      const canonical = {
        kind: "escape",
        escape: marker.marker.kind,
        ...(marker.marker.returns !== undefined
          ? { returns: canonConstraint(marker.marker.returns, state, `${where}.returns`) }
          : {}),
        ...(marker.marker.deprecation !== undefined
          ? { deprecation: marker.marker.deprecation }
          : {}),
      };
      const returnsDisplay =
        marker.marker.returns !== undefined ? ` -> ${displayOfConstraint(marker.marker.returns)}` : "";
      const depSuffix = marker.marker.deprecation
        ? ` [deprecated${marker.marker.deprecation.reason ? `: ${marker.marker.deprecation.reason}` : ""}]`
        : "";
      return {
        exportName,
        kind: "escape" as const,
        hash: sha256Tagged(`${PACKAGE_CONTRACT_API_ALGORITHM}\0export\0${exportName}\0${stableJson(canonical)}`),
        display: `(${marker.marker.kind})${returnsDisplay}${depSuffix}`,
        ...(marker.marker.deprecation !== undefined
          ? { deprecation: marker.marker.deprecation }
          : {}),
      };
    }
    if (isNudoConstraint(value)) {
      const parsedDeprecation = parsePackageContractDeprecation(value.deprecation);
      if (!parsedDeprecation.ok) {
        throw new PackageContractApiError(`${where}.deprecation is invalid: ${parsedDeprecation.reason}`);
      }
      const state: CanonState = { active: new Set(), depth: 0 };
      const classKind = value.klass !== undefined;
      const canonical = {
        kind: classKind ? "class" : value.fn ? "fn" : "value",
        constraint: canonConstraint(value, state, where),
      };
      const depSuffix = parsedDeprecation.deprecation
        ? ` [deprecated${parsedDeprecation.deprecation.reason ? `: ${parsedDeprecation.deprecation.reason}` : ""}]`
        : "";
      return {
        exportName,
        kind: classKind ? ("class" as const) : value.fn ? ("fn" as const) : ("value" as const),
        hash: sha256Tagged(`${PACKAGE_CONTRACT_API_ALGORITHM}\0export\0${exportName}\0${stableJson(canonical)}`),
        display: `${displayOfConstraint(value)}${depSuffix}`,
        ...(parsedDeprecation.deprecation !== undefined
          ? { deprecation: parsedDeprecation.deprecation }
          : {}),
      };
    }
    const state: CanonState = { active: new Set(), depth: 0 };
    const canonical = { kind: "bag", value: canonGeneric(value, state, where) };
    return {
      exportName,
      kind: "bag" as const,
      hash: sha256Tagged(`${PACKAGE_CONTRACT_API_ALGORITHM}\0export\0${exportName}\0${stableJson(canonical)}`),
      display: Array.isArray(value)
        ? "array"
        : value !== null && typeof value === "object"
          ? "object bag"
          : String(value),
    };
  });
  const h = createHash("sha256");
  h.update(`${PACKAGE_CONTRACT_API_ALGORITHM}\0`);
  for (const entry of entries) {
    h.update(entry.exportName);
    h.update("\0");
    h.update(entry.hash);
    h.update("\0");
  }
  return {
    algorithm: PACKAGE_CONTRACT_API_ALGORITHM,
    hash: `sha256:${h.digest("hex")}`,
    exports: entries,
  };
}

/** Deterministic package-contract API hash (`sha256:<hex>`). */
export function packageContractApiHash(exports: Record<string, unknown>): string {
  return describePackageContractApi(exports).hash;
}

export type PackageContractApiChangeKind = "added" | "removed" | "changed";
export type PackageContractApiCompatibility = "compatible" | "breaking";

export type PackageContractApiChange = {
  readonly exportName: string;
  readonly kind: PackageContractApiChangeKind;
  readonly compatibility: PackageContractApiCompatibility;
  readonly baseHash?: string;
  readonly nextHash?: string;
  readonly baseDisplay?: string;
  readonly nextDisplay?: string;
};

export type PackageContractApiDiff = {
  readonly algorithm: typeof PACKAGE_CONTRACT_API_ALGORITHM;
  readonly baseHash: string;
  readonly nextHash: string;
  /** Added exports are compatible; removed or changed exports are breaking. */
  readonly compatible: boolean;
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly changed: readonly string[];
  readonly changes: readonly PackageContractApiChange[];
};

/**
 * Conservative API compatibility diff. Additions are compatible; removals and
 * any changed export are reported as breaking (never claims semantic
 * compatibility for a changed contract without explicit review).
 */
export function diffPackageContractApis(
  baseExports: Record<string, unknown>,
  nextExports: Record<string, unknown>,
): PackageContractApiDiff {
  const base = describePackageContractApi(baseExports);
  const next = describePackageContractApi(nextExports);
  const baseByName = new Map(base.exports.map((e) => [e.exportName, e]));
  const nextByName = new Map(next.exports.map((e) => [e.exportName, e]));
  const names = [...new Set([...baseByName.keys(), ...nextByName.keys()])].sort();
  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];
  const changes: PackageContractApiChange[] = [];
  for (const exportName of names) {
    const b = baseByName.get(exportName);
    const n = nextByName.get(exportName);
    if (!b && n) {
      added.push(exportName);
      changes.push({
        exportName,
        kind: "added",
        compatibility: "compatible",
        nextHash: n.hash,
        nextDisplay: n.display,
      });
      continue;
    }
    if (b && !n) {
      removed.push(exportName);
      changes.push({
        exportName,
        kind: "removed",
        compatibility: "breaking",
        baseHash: b.hash,
        baseDisplay: b.display,
      });
      continue;
    }
    if (b && n && b.hash !== n.hash) {
      changed.push(exportName);
      changes.push({
        exportName,
        kind: "changed",
        compatibility: "breaking",
        baseHash: b.hash,
        nextHash: n.hash,
        baseDisplay: b.display,
        nextDisplay: n.display,
      });
    }
  }
  return {
    algorithm: PACKAGE_CONTRACT_API_ALGORITHM,
    baseHash: base.hash,
    nextHash: next.hash,
    compatible: removed.length === 0 && changed.length === 0,
    added,
    removed,
    changed,
    changes,
  };
}

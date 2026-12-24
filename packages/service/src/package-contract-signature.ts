/**
 * Package contract provenance signatures (P2.6): deterministic signing payload,
 * Ed25519 signing/verification, and consumer trust-key parsing.
 *
 * The signature binds package identity/version, subpath, declared API hash
 * (when present), and the SHA-256 of every file in the static relative
 * `.nudo.js` / `.nudo.mjs` closure. Verification happens before package contract
 * execution and fails closed (`nudo:contract-signature`).
 *
 * Node-only service helper; keeps package-contract-api.ts leaf-pure for API
 * hashing/diff.
 */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { parse } from "@nudojs/parser";
import {
  PACKAGE_CONTRACT_SIGNATURE_ALGORITHM,
  type PackageContractSignature,
} from "./package-contract-api.ts";

export const PACKAGE_CONTRACT_SIGNATURE_PAYLOAD_VERSION = 1 as const;
export const PACKAGE_CONTRACT_SIGNATURE_KIND = "nudo-package-contract-signature" as const;

const SIGNATURE_KEY_ID_MAX_CHARS = 128;
const SIGNATURE_MAX_MODULES_DEFAULT = 64;
const SIGNATURE_MAX_SOURCE_CHARS_DEFAULT = 256 * 1024;
const SIGNATURE_VERIFY_CACHE_MAX = 256;
const CONTRACT_TARGET_EXT = /\.nudo\.(?:js|mjs)$/;

function envPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

function maxSignatureModules(): number {
  return Math.max(
    1,
    envPositiveInt("NUDO_PACKAGE_CONTRACT_MAX_MODULES", SIGNATURE_MAX_MODULES_DEFAULT),
  );
}

function maxSignatureSourceChars(): number {
  return Math.max(
    1,
    envPositiveInt("NUDO_PACKAGE_CONTRACT_MAX_CHARS", SIGNATURE_MAX_SOURCE_CHARS_DEFAULT),
  );
}

function sha256Hex(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex");
}

function hashTagged(text: string): string {
  return `sha256:${sha256Hex(text)}`;
}

function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("non-finite number in signing payload");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec).sort();
    return `{${keys
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`)
      .join(",")}}`;
  }
  throw new Error(`unsupported value in signing payload: ${typeof value}`);
}

export type PackageContractSigningFile = {
  readonly path: string;
  readonly sha256: string;
};

export type PackageContractSigningPayload = {
  readonly v: typeof PACKAGE_CONTRACT_SIGNATURE_PAYLOAD_VERSION;
  readonly kind: typeof PACKAGE_CONTRACT_SIGNATURE_KIND;
  readonly algorithm: typeof PACKAGE_CONTRACT_SIGNATURE_ALGORITHM;
  readonly package: string;
  readonly packageVersion: string;
  readonly subpath: string;
  readonly contract: string;
  readonly apiHash: string | null;
  readonly files: readonly PackageContractSigningFile[];
};

export type PackageContractPayloadArgs = {
  pkgDir: string;
  packageName: string;
  packageVersion: string;
  subpath: string;
  entryPath: string;
  apiHash?: string | null;
};

export type PackageContractSignArgs = PackageContractPayloadArgs & {
  keyId: string;
  privateKey: string | KeyObject;
};

export type PackageContractSignResult = {
  readonly signature: PackageContractSignature;
  readonly payload: PackageContractSigningPayload;
  readonly payloadText: string;
  readonly payloadHash: string;
};

export type PackageContractKeySet = {
  readonly keys: ReadonlyMap<string, KeyObject>;
  /** Deterministic fingerprint over sorted `keyId` → SPKI DER bytes. */
  readonly fingerprint: string;
};

export type PackageContractVerifyArgs = {
  pkgDir: string;
  packageName: string;
  packageVersion: string;
  subpath: string;
  entryPath: string;
  apiHash?: string | null;
  signature: PackageContractSignature | undefined;
  keySet: PackageContractKeySet;
};

export type PackageContractVerifyResult =
  | { readonly ok: true; readonly keyId: string; readonly fingerprint: string }
  | { readonly ok: false; readonly message: string; readonly fingerprint: string };

type ClosureFile = {
  abs: string;
  rel: string;
  source: string;
  sha256: string;
  mtimeMs: number;
  size: number;
};

type FileGlass = { abs: string; mtimeMs: number; size: number };

function isInsideRoot(root: string, target: string): boolean {
  const rel = relative(root, target);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith("../") &&
    !rel.startsWith("..\\") &&
    !isAbsolute(rel)
  );
}

function collectModuleSpecifiers(node: unknown, out: string[]): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectModuleSpecifiers(item, out);
    return;
  }
  const rec = node as Record<string, unknown>;
  const type = rec.type;
  if (
    type === "ImportDeclaration" ||
    type === "ExportNamedDeclaration" ||
    type === "ExportAllDeclaration"
  ) {
    const src = rec.source as Record<string, unknown> | undefined;
    if (src && typeof src.value === "string") out.push(src.value);
    if (type !== "ImportDeclaration" && rec.declaration) {
      collectModuleSpecifiers(rec.declaration, out);
    }
    return;
  }
  if (type === "ImportExpression") {
    throw new Error("package contract signature closure cannot cover dynamic import()");
  }
  if (
    type === "CallExpression" &&
    (rec.callee as Record<string, unknown> | undefined)?.type === "Import"
  ) {
    throw new Error("package contract signature closure cannot cover dynamic import()");
  }
  for (const key of Object.keys(rec)) {
    if (key === "loc" || key === "start" || key === "end" || key === "extra") continue;
    const val = rec[key];
    if (Array.isArray(val)) {
      for (const item of val) collectModuleSpecifiers(item, out);
    } else if (val && typeof val === "object") {
      collectModuleSpecifiers(val, out);
    }
  }
}

function collectClosure(pkgDir: string, entryPath: string): ClosureFile[] {
  const root = resolve(pkgDir);
  const entry = resolve(entryPath);
  if (!isInsideRoot(root, entry)) {
    throw new Error(`package contract signature closure entry escapes package root: ${entryPath}`);
  }
  const files = new Map<string, ClosureFile>();
  const pending: string[] = [entry];
  let totalChars = 0;
  while (pending.length > 0) {
    const abs = resolve(pending.pop()!);
    if (files.has(abs)) continue;
    if (!isInsideRoot(root, abs)) {
      throw new Error(`package contract signature closure escapes package root: ${abs}`);
    }
    if (files.size >= maxSignatureModules()) {
      throw new Error(
        `package contract signature closure exceeds module budget (${maxSignatureModules()})`,
      );
    }
    let source: string;
    try {
      source = readFileSync(abs, "utf-8");
    } catch (e) {
      throw new Error(
        `package contract signature closure file is unreadable: ${abs} (${e instanceof Error ? e.message : String(e)})`,
      );
    }
    totalChars += source.length;
    if (totalChars > maxSignatureSourceChars()) {
      throw new Error(
        `package contract signature closure exceeds source budget (${maxSignatureSourceChars()} chars)`,
      );
    }
    const rel = relative(root, abs).replace(/\\/g, "/");
    let ast: unknown;
    try {
      ast = parse(source);
    } catch (e) {
      throw new Error(
        `package contract signature closure parse failed for ${JSON.stringify(rel)}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    const specs: string[] = [];
    collectModuleSpecifiers(ast, specs);
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(abs);
    } catch (e) {
      throw new Error(
        `package contract signature closure file stat failed: ${abs} (${e instanceof Error ? e.message : String(e)})`,
      );
    }
    files.set(abs, {
      abs,
      rel,
      source,
      sha256: sha256Hex(source),
      mtimeMs: st.mtimeMs,
      size: st.size,
    });
    for (const spec of specs) {
      if (!spec.startsWith(".") && !spec.startsWith("/")) continue;
      if (!CONTRACT_TARGET_EXT.test(spec)) {
        throw new Error(
          `package contract signature closure relative import must target a *.nudo.js (or *.nudo.mjs) file: ${JSON.stringify(spec)}`,
        );
      }
      const dep = spec.startsWith("/") ? resolve(spec) : resolve(dirname(abs), spec);
      if (!isInsideRoot(root, dep)) {
        throw new Error(
          `package contract signature closure import ${JSON.stringify(spec)} escapes package root`,
        );
      }
      pending.push(dep);
    }
  }
  return [...files.values()].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

function assertPackageIdentity(packageName: string, packageVersion: string): void {
  if (typeof packageName !== "string" || packageName.trim().length === 0) {
    throw new Error("package contract signature requires package.json name");
  }
  if (typeof packageVersion !== "string" || packageVersion.trim().length === 0) {
    throw new Error("package contract signature requires package.json version");
  }
}

function payloadForClosure(
  args: PackageContractPayloadArgs,
  files: readonly ClosureFile[],
): PackageContractSigningPayload {
  const root = resolve(args.pkgDir);
  const entry = resolve(args.entryPath);
  return {
    v: PACKAGE_CONTRACT_SIGNATURE_PAYLOAD_VERSION,
    kind: PACKAGE_CONTRACT_SIGNATURE_KIND,
    algorithm: PACKAGE_CONTRACT_SIGNATURE_ALGORITHM,
    package: args.packageName,
    packageVersion: args.packageVersion,
    subpath: args.subpath,
    contract: relative(root, entry).replace(/\\/g, "/"),
    apiHash: args.apiHash ?? null,
    files: files.map((f) => ({ path: f.rel, sha256: f.sha256 })),
  };
}

/** Deterministic signing payload for one package contract subpath. */
export function createPackageContractSigningPayload(
  args: PackageContractPayloadArgs,
): PackageContractSigningPayload {
  assertPackageIdentity(args.packageName, args.packageVersion);
  if (typeof args.subpath !== "string" || args.subpath.length === 0) {
    throw new Error("package contract signature requires a contract subpath");
  }
  const root = resolve(args.pkgDir);
  const entry = resolve(args.entryPath);
  if (!isInsideRoot(root, entry)) {
    throw new Error(`package contract signature entry escapes package root: ${args.entryPath}`);
  }
  const files = collectClosure(root, entry);
  return payloadForClosure(args, files);
}

/** Canonical UTF-8 text signed/verified by Ed25519. */
export function packageContractSigningPayloadText(
  payload: PackageContractSigningPayload,
): string {
  return canonicalJson(payload);
}

/** Generate an Ed25519 keypair as SPKI public PEM / PKCS8 private PEM. */
export function generatePackageContractKeyPair(): { publicKey: string; privateKey: string } {
  const pair = generateKeyPairSync("ed25519");
  return {
    publicKey: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKey: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

function normalizeKeyId(raw: unknown, where: string): string {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new Error(`${where} key id must be a non-empty string`);
  }
  const keyId = raw.trim();
  if (keyId.length > SIGNATURE_KEY_ID_MAX_CHARS) {
    throw new Error(`${where} key id exceeds ${SIGNATURE_KEY_ID_MAX_CHARS} characters`);
  }
  return keyId;
}

function parsePublicKeyPem(pem: unknown, keyId: string): KeyObject {
  if (typeof pem !== "string" || pem.trim().length === 0) {
    throw new Error(`trust key ${JSON.stringify(keyId)} must be a public key PEM string`);
  }
  if (pem.includes("PRIVATE KEY")) {
    throw new Error(
      `trust key ${JSON.stringify(keyId)} must be a public key PEM (private key material is not accepted)`,
    );
  }
  let key: KeyObject;
  try {
    key = createPublicKey(pem);
  } catch (e) {
    throw new Error(
      `trust key ${JSON.stringify(keyId)} is not a valid public key: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error(
      `trust key ${JSON.stringify(keyId)} must be an Ed25519 public key (got ${key.asymmetricKeyType ?? "unknown"})`,
    );
  }
  return key;
}

/**
 * Parse consumer `nudo.packageContractTrust.keys`: non-empty map of key id →
 * Ed25519 public key PEM. Any malformed key fails the whole policy closed.
 */
export function parsePackageContractTrustKeys(
  raw: unknown,
): { ok: true; keySet: PackageContractKeySet } | { ok: false; reason: string } {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "trust keys must be an object mapping key ids to public key PEM strings" };
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length === 0) {
    return { ok: false, reason: "trust keys must contain at least one key" };
  }
  const keys = new Map<string, KeyObject>();
  try {
    for (const [rawId, rawPem] of entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      const keyId = normalizeKeyId(rawId, "trust");
      if (keys.has(keyId)) {
        throw new Error(`duplicate trust key id ${JSON.stringify(keyId)} after trimming`);
      }
      keys.set(keyId, parsePublicKeyPem(rawPem, keyId));
    }
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
  const h = createHash("sha256");
  h.update(`${PACKAGE_CONTRACT_SIGNATURE_ALGORITHM}:trust-keys-v1\0`);
  for (const keyId of [...keys.keys()].sort()) {
    const der = keys.get(keyId)!.export({ type: "spki", format: "der" }) as Buffer;
    h.update(keyId);
    h.update("\0");
    h.update(der);
    h.update("\0");
  }
  return {
    ok: true,
    keySet: { keys, fingerprint: `sha256:${h.digest("hex")}` },
  };
}

/** Sign the deterministic payload for one contract entry with an Ed25519 key. */
export function signPackageContract(args: PackageContractSignArgs): PackageContractSignResult {
  const keyId = normalizeKeyId(args.keyId, "signing");
  let key: KeyObject;
  try {
    key = typeof args.privateKey === "string" ? createPrivateKey(args.privateKey) : args.privateKey;
  } catch (e) {
    throw new Error(`signing private key is invalid: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error(
      `signing private key must be Ed25519 (got ${key.asymmetricKeyType ?? "unknown"})`,
    );
  }
  const payload = createPackageContractSigningPayload(args);
  const payloadText = packageContractSigningPayloadText(payload);
  const sig = sign(null, Buffer.from(payloadText, "utf8"), key).toString("base64url");
  return {
    signature: {
      algorithm: PACKAGE_CONTRACT_SIGNATURE_ALGORITHM,
      keyId,
      signature: sig,
    },
    payload,
    payloadText,
    payloadHash: hashTagged(payloadText),
  };
}

type VerifyCacheEntry = {
  files: FileGlass[];
  outcome: PackageContractVerifyResult;
};

const verifyCache = new Map<string, VerifyCacheEntry>();

function statsUnchanged(files: readonly FileGlass[]): boolean {
  for (const f of files) {
    try {
      const st = statSync(f.abs);
      if (st.mtimeMs !== f.mtimeMs || st.size !== f.size) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function cacheVerify(key: string, files: ClosureFile[], outcome: PackageContractVerifyResult): void {
  verifyCache.set(key, {
    files: files.map((f) => ({ abs: f.abs, mtimeMs: f.mtimeMs, size: f.size })),
    outcome,
  });
  if (verifyCache.size > SIGNATURE_VERIFY_CACHE_MAX) {
    const oldest = verifyCache.keys().next().value;
    if (oldest !== undefined) verifyCache.delete(oldest);
  }
}

/**
 * Verify the signed payload for one contract entry against consumer trust keys.
 * Missing signature, untrusted key id, closure escape/overflow, and signature
 * mismatch all fail closed with deterministic fingerprints.
 */
export function verifyPackageContractSignature(
  args: PackageContractVerifyArgs,
): PackageContractVerifyResult {
  const label = `package contract ${JSON.stringify(args.subpath)}`;
  if (typeof args.packageName !== "string" || args.packageName.trim().length === 0) {
    const message = `${label} signature cannot be verified: package.json name is missing`;
    return { ok: false, message, fingerprint: hashTagged(`sig-error\0${message}`) };
  }
  if (typeof args.packageVersion !== "string" || args.packageVersion.trim().length === 0) {
    const message = `${label} signature cannot be verified: package.json version is missing`;
    return { ok: false, message, fingerprint: hashTagged(`sig-error\0${message}`) };
  }
  if (args.signature === undefined) {
    const message = `${label} is not signed (missing nudo.contractSignatures[${JSON.stringify(args.subpath)}]) while consumer trust keys require signatures`;
    return { ok: false, message, fingerprint: hashTagged(`sig-missing\0${message}`) };
  }
  const signature = args.signature;
  if (
    signature.algorithm !== PACKAGE_CONTRACT_SIGNATURE_ALGORITHM ||
    typeof signature.keyId !== "string" ||
    typeof signature.signature !== "string"
  ) {
    const message = `${label} has a malformed signature declaration`;
    return { ok: false, message, fingerprint: hashTagged(`sig-malformed\0${message}`) };
  }
  const publicKey = args.keySet.keys.get(signature.keyId);
  if (!publicKey) {
    const message = `${label} is signed with keyId ${JSON.stringify(signature.keyId)} which is not present in consumer nudo.packageContractTrust.keys`;
    return {
      ok: false,
      message,
      fingerprint: hashTagged(`sig-unknown-key\0${signature.keyId}\0${message}`),
    };
  }
  const cacheKey = JSON.stringify([
    resolve(args.pkgDir),
    resolve(args.entryPath),
    args.packageName,
    args.packageVersion,
    args.subpath,
    args.apiHash ?? null,
    signature.keyId,
    signature.signature,
    args.keySet.fingerprint,
  ]);
  const cached = verifyCache.get(cacheKey);
  if (cached) {
    if (statsUnchanged(cached.files)) return cached.outcome;
    verifyCache.delete(cacheKey);
  }
  let payload: PackageContractSigningPayload;
  let files: ClosureFile[];
  try {
    files = collectClosure(resolve(args.pkgDir), resolve(args.entryPath));
    payload = payloadForClosure(args, files);
  } catch (e) {
    const message = `${label} signature payload failed: ${e instanceof Error ? e.message : String(e)}`;
    return { ok: false, message, fingerprint: hashTagged(`sig-error\0${message}`) };
  }
  const payloadText = packageContractSigningPayloadText(payload);
  const payloadHash = hashTagged(payloadText);
  let valid = false;
  try {
    valid = verify(
      null,
      Buffer.from(payloadText, "utf8"),
      publicKey,
      Buffer.from(signature.signature, "base64url"),
    );
  } catch {
    valid = false;
  }
  const outcome: PackageContractVerifyResult = valid
    ? {
        ok: true,
        keyId: signature.keyId,
        fingerprint: hashTagged(`sig-ok\0${signature.keyId}\0${payloadHash}`),
      }
    : {
        ok: false,
        message: `${label} Ed25519 signature verification failed for keyId ${JSON.stringify(signature.keyId)} (signed payload mismatch or tampered contract files)`,
        fingerprint: hashTagged(`sig-fail\0${signature.keyId}\0${payloadHash}`),
      };
  cacheVerify(cacheKey, files, outcome);
  return outcome;
}

/**
 * Package public-entry boundary.
 *
 * Three scopes are distinguished for contract surfaces:
 * - `local`: not exported from the module;
 * - `export`: exported from the module, but not reachable from a declared
 *   package public entry;
 * - `public`: reachable from a package public entry declared by
 *   `package.json#nudo.contracts` or `exports` `"nudo"` condition.
 *
 * The boundary is activated only when the package declares package contracts:
 * legacy packages without `nudo.contracts` / `exports.nudo` keep the existing
 * module-export semantics (no implicit public classification). Once activated,
 * a public export must have an explicit contract (sidecar / `@nudo:contract`);
 * internal call-site aggregation is not allowed to define its type face.
 */
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { localNamedExports } from "@nudojs/core";
import { defaultExportLocalName, exportedNameOfLocal } from "@nudojs/core/internal";
import { parse } from "@nudojs/parser";
import { resolveExportSite, resolveImportAbs } from "./analyzer-abs-eval.ts";
import { packageRootOf } from "./package-usage-fingerprint.ts";
import { resolvePackageSubpathEntry } from "./evaluator/resolve-npm.ts";

export type PackagePublicSurface = {
  readonly packageRoot: string;
  /** Declared public subpaths (`"."` / `"./sub"`). */
  readonly subpaths: readonly string[];
  /** Source entry files resolved for those subpaths. */
  readonly entryFiles: readonly string[];
  /** Local declaration names in the current module that are package public. */
  readonly publicNames: ReadonlySet<string>;
  /** Manifest + boundary fingerprint, safe to include in cache keys. */
  readonly fingerprint: string;
};

type ManifestInfo = {
  root: string;
  manifestPath: string;
  mtimeMs: number;
  size: number;
  raw: string;
  subpaths: string[];
  entryFiles: string[];
  fingerprint: string;
};

const manifestCache = new Map<string, ManifestInfo>();
const MANIFEST_CACHE_MAX = 256;

function normalizePath(p: string): string {
  try {
    return realpathSync(resolve(p));
  } catch {
    return resolve(p);
  }
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function hasNudoCondition(entry: unknown): boolean {
  if (!entry || typeof entry !== "object") return false;
  if (Array.isArray(entry)) return entry.some((item) => hasNudoCondition(item));
  const obj = entry as Record<string, unknown>;
  if (Object.hasOwn(obj, "nudo")) return true;
  return Object.values(obj).some((value) => hasNudoCondition(value));
}

function isValidSubpath(key: string): boolean {
  return key === "." || (key.startsWith("./") && key.length > 2 && !key.includes("*"));
}

function declaredContractSubpaths(pkg: Record<string, unknown>): string[] {
  const out = new Set<string>();
  const nudo = pkg.nudo;
  if (nudo !== null && typeof nudo === "object" && !Array.isArray(nudo)) {
    const contracts = (nudo as Record<string, unknown>).contracts;
    if (contracts !== null && typeof contracts === "object" && !Array.isArray(contracts)) {
      for (const key of Object.keys(contracts)) {
        if (isValidSubpath(key)) out.add(key);
      }
    }
  }
  const exportsField = pkg.exports;
  if (exportsField !== null && typeof exportsField === "object" && !Array.isArray(exportsField)) {
    const obj = exportsField as Record<string, unknown>;
    const keys = Object.keys(obj);
    const hasSubpathKeys = keys.some((key) => key.startsWith("."));
    if (hasSubpathKeys) {
      for (const key of keys) {
        if (isValidSubpath(key) && hasNudoCondition(obj[key])) out.add(key);
      }
    } else if (hasNudoCondition(obj)) {
      out.add(".");
    }
  }
  return [...out].sort((a, b) => (a === "." ? -1 : b === "." ? 1 : a.localeCompare(b)));
}

function isSourceTarget(path: string): boolean {
  const lower = path.toLowerCase();
  if (lower.endsWith(".nudo.js") || lower.endsWith(".nudo.mjs") || lower.endsWith(".nudo.ts")) {
    return false;
  }
  if (lower.endsWith(".d.ts") || lower.endsWith(".d.mts") || lower.endsWith(".d.cts")) {
    return false;
  }
  return true;
}

function loadManifestInfo(root: string): ManifestInfo | undefined {
  const manifestPath = join(root, "package.json");
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(manifestPath);
  } catch {
    return undefined;
  }
  const cached = manifestCache.get(root);
  if (
    cached &&
    cached.mtimeMs === st.mtimeMs &&
    cached.size === st.size
  ) {
    return cached;
  }
  let raw: string;
  let pkg: Record<string, unknown>;
  try {
    raw = readFileSync(manifestPath, "utf-8");
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    pkg = parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const subpaths = declaredContractSubpaths(pkg);
  if (subpaths.length === 0) {
    const info: ManifestInfo = {
      root,
      manifestPath,
      mtimeMs: st.mtimeMs,
      size: st.size,
      raw,
      subpaths: [],
      entryFiles: [],
      fingerprint: sha256(`nudo-package-public-v1:${raw}`),
    };
    if (manifestCache.size >= MANIFEST_CACHE_MAX) manifestCache.clear();
    manifestCache.set(root, info);
    return info;
  }
  const entrySet = new Set<string>();
  for (const subpath of subpaths) {
    const hit = resolvePackageSubpathEntry(root, subpath);
    if (!hit) continue;
    const normalized = normalizePath(hit);
    if (!isSourceTarget(normalized)) continue;
    entrySet.add(normalized);
  }
  const entryFiles = [...entrySet].sort();
  const info: ManifestInfo = {
    root,
    manifestPath,
    mtimeMs: st.mtimeMs,
    size: st.size,
    raw,
    subpaths,
    entryFiles,
    fingerprint: sha256(
      `nudo-package-public-v1:${raw}\0${entryFiles
        .map((p) => relative(root, p).replace(/\\/g, "/"))
        .join(",")}`,
    ),
  };
  if (manifestCache.size >= MANIFEST_CACHE_MAX) manifestCache.clear();
  manifestCache.set(root, info);
  return info;
}

function collectExportedNames(
  modulePath: string,
  seen: Set<string>,
): Set<string> {
  const out = new Set<string>();
  const norm = normalizePath(modulePath);
  if (seen.has(norm)) return out;
  seen.add(norm);
  let source: string;
  try {
    source = readFileSync(norm, "utf-8");
  } catch {
    return out;
  }
  for (const name of localNamedExports(source, norm)) out.add(name);
  let file;
  try {
    file = parse(source, { filename: norm });
  } catch {
    return out;
  }
  for (const stmt of file.program.body) {
    if (stmt.type === "ExportNamedDeclaration" && stmt.source) {
      for (const spec of stmt.specifiers) {
        if (spec.type === "ExportSpecifier" || spec.type === "ExportNamespaceSpecifier") {
          const exported =
            spec.exported.type === "Identifier" ? spec.exported.name : String(spec.exported);
          if (exported) out.add(exported);
        }
      }
      continue;
    }
    if (stmt.type === "ExportAllDeclaration") {
      const exportedNode = (stmt as unknown as {
        exported?: { type?: string; name?: string } | null;
      }).exported;
      if (exportedNode) {
        const exported =
          exportedNode.type === "Identifier"
            ? exportedNode.name
            : String(exportedNode);
        if (exported) out.add(exported);
        continue;
      }
      const target = resolveImportAbs(stmt.source.value, norm);
      if (!target) continue;
      for (const name of collectExportedNames(target, seen)) out.add(name);
    }
  }
  return out;
}

/**
 * Resolve the package public boundary for one source module. Returns undefined
 * when the file is outside a package or the package has no declared package
 * contract entry (`nudo.contracts` / `exports.nudo`).
 */
export function packagePublicSurfaceOf(
  filePath: string,
  source: string,
): PackagePublicSurface | undefined {
  const root = packageRootOf(filePath);
  if (!root) return undefined;
  const info = loadManifestInfo(root);
  if (!info || info.subpaths.length === 0) return undefined;

  const currentPath = normalizePath(filePath);
  const currentExported = localNamedExports(source, filePath);
  const publicNames = new Set<string>();
  const addLocalNamesForExport = (exportName: string): void => {
    if (currentExported.has(exportName)) publicNames.add(exportName);
    if (exportName === "default") {
      publicNames.add("default");
      const localDefault = defaultExportLocalName(source, undefined, filePath);
      if (localDefault) publicNames.add(localDefault);
    }
    for (const local of currentExported) {
      if (exportedNameOfLocal(source, local, filePath) === exportName) {
        publicNames.add(local);
      }
    }
  };

  const isEntry = info.entryFiles.some((entry) => normalizePath(entry) === currentPath);
  if (isEntry) {
    for (const name of currentExported) publicNames.add(name);
  } else {
    for (const entry of info.entryFiles) {
      for (const exportedName of collectExportedNames(entry, new Set())) {
        const site = resolveExportSite(entry, exportedName);
        if (!site) continue;
        if (normalizePath(site.modulePath) !== currentPath) continue;
        addLocalNamesForExport(site.exportName);
      }
    }
  }
  // A public class/object export exposes its callable members too.
  for (const name of [...publicNames]) {
    const prefix = `${name}.`;
    for (const member of currentExported) {
      if (member.startsWith(prefix)) publicNames.add(member);
    }
  }

  const sortedNames = [...publicNames].sort();
  return {
    packageRoot: root,
    subpaths: info.subpaths,
    entryFiles: info.entryFiles,
    publicNames,
    fingerprint: sha256(`${info.fingerprint}\0${sortedNames.join(",")}`),
  };
}

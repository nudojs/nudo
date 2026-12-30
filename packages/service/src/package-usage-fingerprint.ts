/**
 * Package-wide usage-site fingerprint.
 *
 * Kept free of engine imports so the CLI warm-cache fast path can hash package
 * sources without loading `@nudojs/core` / the analyzer. The fingerprint is a
 * deterministic content hash of the package manifest, normalized scope config,
 * and every source file the static call-site scanner may observe (plus
 * explicitly supplied analysis targets). Cache keys include it so default
 * package-wide static call-site evidence can be cached safely.
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  type Dirent,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { compilePattern, literalPathHit } from "./glob.ts";

export const DEFAULT_PACKAGE_USAGE_EXCLUDE = [
  "**/node_modules/**",
  "**/dist/**",
  "**/coverage/**",
];

const SKIP_DIRS = new Set(["node_modules", "dist", "coverage", ".git", ".nudo"]);

/**
 * Budgets that keep discovery bounded:
 * - file size: generated/minified output carries lines no hand-written source
 *   would (bundles here reach 300 KiB+ per line, real sources stay under 700
 *   chars), plus a byte backstop of the same order as the package-contract
 *   worker's source budget;
 * - directory walks stop after a fixed number of entries, so a stray manifest
 *   at a scratch/temp directory fails fast instead of walking a huge tree.
 * Only files within the file budgets are hashed and scanned.
 */
export const PACKAGE_USAGE_MAX_SOURCE_BYTES = 1024 * 1024;
export const PACKAGE_USAGE_MAX_LINE_CHARS = 2000;
export const PACKAGE_USAGE_MAX_WALK_ENTRIES = 100_000;

function envBudget(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

export function packageUsageMaxSourceBytes(): number {
  return envBudget("NUDO_PACKAGE_USAGE_MAX_BYTES", PACKAGE_USAGE_MAX_SOURCE_BYTES);
}

export function packageUsageMaxLineChars(): number {
  return envBudget("NUDO_PACKAGE_USAGE_MAX_LINE_CHARS", PACKAGE_USAGE_MAX_LINE_CHARS);
}

export function packageUsageMaxWalkEntries(): number {
  return envBudget("NUDO_PACKAGE_USAGE_MAX_WALK_ENTRIES", PACKAGE_USAGE_MAX_WALK_ENTRIES);
}

/** Shared entry counter for one directory walk. */
export type PackageUsageWalk = { remaining: number; truncated: boolean };

export function createPackageUsageWalk(): PackageUsageWalk {
  return { remaining: packageUsageMaxWalkEntries(), truncated: false };
}

/** Stable fingerprint when a discovery walk hit its entry budget: cache keys
 *  stay deterministic while no usage-site evidence is collected. */
export function packageUsageTruncatedFingerprint(): string {
  return sha256Hex("nudo-package-usage-v1:truncated");
}

/**
 * The one size predicate both halves of the discovery share: the fingerprint
 * hashes exactly the files the scanner may read, so a skipped file can never
 * change records without changing the cache key (and vice versa).
 */
export function withinUsageByteBudget(path: string): boolean {
  const st = statSync(path, { throwIfNoEntry: false });
  return st !== undefined && st.size <= packageUsageMaxSourceBytes();
}

/** Probe for a line longer than `maxLineChars` (generated output); compile once
 *  and reuse across the package's files. */
export function generatedLineProbe(maxLineChars: number): (text: string) => boolean {
  const budget = maxLineChars + 1;
  return (text) => {
    if (text.length < budget) return false;
    let start = 0;
    for (;;) {
      const end = text.indexOf("\n", start);
      if (end === -1) return text.length - start >= budget;
      if (end - start >= budget) return true;
      start = end + 1;
      if (text.length - start < budget) return false;
    }
  };
}

export type PackageUsageScopeConfig = {
  include?: readonly string[];
  exclude?: readonly string[];
};

export type PackageUsageFingerprintOpts = {
  /** Per-package scope config (root/legacy include/exclude). */
  configForRoot?: (root: string) => PackageUsageScopeConfig;
  /** Files that must always be included (analysis targets). */
  extraFiles?: readonly string[];
};

export type PackageUsageSnapshot = {
  fingerprint: string;
  /** Absolute paths of all package source files considered for the hash. */
  files: string[];
  /** Contents read while hashing (reused by static call-site collection). */
  sources: Map<string, string>;
  /** True when a discovery walk hit its entry budget: no files/records are observed. */
  truncated?: boolean;
};

function sha256Hex(data: string): string {
  return createHash("sha256").update(data).digest("hex");
}

function normalizePath(p: string): string {
  try {
    return realpathSync(resolve(p));
  } catch {
    return resolve(p);
  }
}

/** Strip a UTF-8 BOM (editors on Windows write one) and parse a manifest; throws on malformed input. */
function parseManifest(raw: string): unknown {
  return JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
}

/**
 * Nearest npm package directory for a file; undefined if the file is not in a
 * package.
 *
 * A manifest only marks a package boundary when it carries a `name` or a
 * `nudo` key: nested `{ "type": "module" }` ESM markers (common inside `src/`)
 * and stray manifests without either key are skipped while walking up.
 */
export function packageRootOf(filePath: string): string | undefined {
  let dir = dirname(resolve(filePath));
  while (true) {
    const pkgPath = join(dir, "package.json");
    if (existsSync(pkgPath)) {
      try {
        const parsed = parseManifest(readFileSync(pkgPath, "utf-8")) as unknown;
        if (
          parsed !== null &&
          typeof parsed === "object" &&
          !Array.isArray(parsed) &&
          (typeof (parsed as { name?: unknown }).name === "string" ||
            Object.prototype.hasOwnProperty.call(parsed, "nudo"))
        ) {
          return dir;
        }
      } catch {
        // unreadable/malformed manifest is not a package boundary; keep walking
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * Whether default package-wide discovery is opted in for a target file.
 *
 * Opt-in marker: the nearest `package.json` carrying a `nudo` key (the same
 * boundary `findProjectConfig` uses — the key stops the walk even when its
 * value is invalid/falsy, and a malformed manifest fails closed) must hold a
 * usable `nudo` config object. Without this marker the CLI keeps single-file
 * analysis; explicit `--from` is unaffected.
 */
export function hasNudoPackageConfig(filePath: string): boolean {
  let dir = dirname(resolve(filePath));
  while (true) {
    const pkgPath = join(dir, "package.json");
    if (existsSync(pkgPath)) {
      let parsed: unknown;
      try {
        parsed = parseManifest(readFileSync(pkgPath, "utf-8"));
      } catch {
        return false;
      }
      if (
        parsed !== null &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        Object.prototype.hasOwnProperty.call(parsed, "nudo")
      ) {
        const nudo = (parsed as { nudo?: unknown }).nudo;
        return nudo !== null && typeof nudo === "object" && !Array.isArray(nudo);
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

/**
 * Package directories eligible for default package-wide discovery: each
 * target's nearest npm package (`packageRootOf`) only when the target is
 * opted in through a `nudo` config marker (`hasNudoPackageConfig`). The
 * config boundary (inherited up a monorepo) and the package boundary (the
 * subpackage nearest the target) stay separate notions.
 */
export function packageUsageRoots(targetPaths: readonly string[]): string[] {
  const roots = new Set<string>();
  for (const raw of targetPaths) {
    const target = normalizePath(raw);
    if (!hasNudoPackageConfig(target)) continue;
    const root = packageRootOf(target);
    if (root !== undefined) roots.add(root);
  }
  return [...roots].sort();
}

function isPackageSourceFile(path: string): boolean {
  const lower = path.toLowerCase();
  if (lower.endsWith(".d.ts") || lower.endsWith(".d.mts") || lower.endsWith(".d.cts")) {
    return false;
  }
  if (
    lower.endsWith(".nudo.js") ||
    lower.endsWith(".nudo.mjs") ||
    lower.endsWith(".nudo.ts") ||
    lower.endsWith(".nudo.draft.js") ||
    lower.endsWith(".nudo.draft.mjs") ||
    lower.endsWith(".nudo.draft.ts")
  ) {
    return false;
  }
  return (
    lower.endsWith(".js") ||
    lower.endsWith(".mjs") ||
    lower.endsWith(".cjs") ||
    lower.endsWith(".ts") ||
    lower.endsWith(".mts") ||
    lower.endsWith(".cts") ||
    lower.endsWith(".jsx") ||
    lower.endsWith(".tsx")
  );
}

function normalizeRel(root: string, file: string): string {
  const rel = relative(root, file);
  return sep === "/" ? rel : rel.split(sep).join("/");
}

function matchesScope(
  file: string,
  root: string,
  include: readonly string[],
  exclude: readonly string[],
): boolean {
  const norm = file.replace(/\\/g, "/");
  const rel = normalizeRel(root, file);
  for (const pattern of exclude) {
    const match = compilePattern(pattern);
    if (match(norm)) return false;
    if (!rel.startsWith("..") && match(rel)) return false;
  }
  if (include.length > 0) {
    let included = false;
    for (const pattern of include) {
      const pat = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
      if (/[*?]/.test(pat)) {
        const match = compilePattern(pat);
        if (match(norm) || (!rel.startsWith("..") && match(rel))) {
          included = true;
          break;
        }
      } else if (
        (!rel.startsWith("..") && literalPathHit(pat, rel)) ||
        literalPathHit(pat, norm)
      ) {
        included = true;
        break;
      }
    }
    if (!included) return false;
  }
  return true;
}

function entryKind(entry: Dirent, fullPath: string): "file" | "dir" | undefined {
  if (entry.isDirectory()) return "dir";
  if (entry.isFile()) return "file";
  if (!entry.isSymbolicLink()) return undefined;
  const st = statSync(fullPath, { throwIfNoEntry: false });
  if (!st) return undefined;
  if (st.isDirectory()) return "dir";
  if (st.isFile()) return "file";
  return undefined;
}

/**
 * Every observable source file under `root` (`isPackageSourceFile` and within
 * the size budget), optionally narrowed by scope patterns. The fingerprint
 * hashes the scoped set; the call-site scanner also reads the unscoped set as
 * re-export hops, since `resolveExportSite` follows imports regardless of scope.
 */
export function collectPackageSourceFiles(
  root: string,
  include: readonly string[] = [],
  exclude: readonly string[] = [],
  walk: PackageUsageWalk = createPackageUsageWalk(),
): string[] {
  const out: string[] = [];
  const seenDirs = new Set<string>([normalizePath(root)]);
  const visit = (dir: string): void => {
    if (walk.truncated) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true }) as Dirent[];
    } catch {
      return;
    }
    walk.remaining -= entries.length;
    if (walk.remaining < 0) {
      walk.truncated = true;
      return;
    }
    for (const entry of entries) {
      if (walk.truncated) return;
      const full = join(dir, entry.name);
      const kind = entryKind(entry, full);
      if (kind === "dir") {
        if (SKIP_DIRS.has(entry.name)) continue;
        const real = normalizePath(full);
        if (seenDirs.has(real)) continue;
        seenDirs.add(real);
        visit(full);
        continue;
      }
      if (kind !== "file") continue;
      if (!isPackageSourceFile(full)) continue;
      if (!withinUsageByteBudget(full)) continue;
      if (!matchesScope(full, root, include, exclude)) continue;
      out.push(full);
    }
  };
  visit(root);
  return walk.truncated ? [] : out;
}

/**
 * Snapshot package usage-site files and their stable content fingerprint.
 *
 * The hash covers package manifests, sorted normalized scope config, relative
 * source paths and source contents. It intentionally omits absolute package
 * roots so identical checkouts share cache entries across machines; the cache
 * keys already carry the target path identity.
 */
export function packageUsageSnapshot(
  targetPaths: readonly string[],
  opts: PackageUsageFingerprintOpts = {},
): PackageUsageSnapshot {
  const targets = [...new Set(targetPaths.map(normalizePath))];
  const roots = packageUsageRoots(targets);
  const sources = new Map<string, string>();
  const readSource = (p: string): string | undefined => {
    const cached = sources.get(p);
    if (cached !== undefined) return cached;
    try {
      const text = readFileSync(p, "utf-8");
      sources.set(p, text);
      return text;
    } catch {
      return undefined;
    }
  };

  if (roots.length === 0) {
    return { fingerprint: sha256Hex("nudo-package-usage-v1:no-package"), files: [], sources };
  }

  const parts: string[] = ["nudo-package-usage-v1"];
  const allFiles = new Set<string>();
  const walk = createPackageUsageWalk();
  for (const root of roots) {
    if (walk.truncated) break;
    const cfg = opts.configForRoot?.(root) ?? {};
    const include = [...(cfg.include ?? [])].filter((s) => typeof s === "string" && s.length > 0);
    const exclude = [
      ...(cfg.exclude ?? DEFAULT_PACKAGE_USAGE_EXCLUDE),
    ].filter((s) => typeof s === "string" && s.length > 0);
    parts.push(
      `root:${JSON.stringify({
        include: [...include].sort(),
        exclude: [...exclude].sort(),
      })}`,
    );
    const pkgPath = join(root, "package.json");
    const pkgSource = readSource(pkgPath);
    parts.push(`pkg:${pkgSource === undefined ? "missing" : sha256Hex(pkgSource)}`);

    const files = new Set(collectPackageSourceFiles(root, include, exclude, walk));
    if (walk.truncated) break;
    for (const extra of opts.extraFiles ?? []) {
      const extraNorm = normalizePath(extra);
      if (packageRootOf(extraNorm) === root) files.add(extraNorm);
    }
    const generatedLine = generatedLineProbe(packageUsageMaxLineChars());
    for (const file of [...files].sort()) {
      const rel = normalizeRel(root, file);
      const source = readSource(file);
      // Generated/minified output is neither hashed nor scanned; the scanner
      // applies the same predicate so the two halves observe the same set.
      if (source !== undefined && generatedLine(source)) continue;
      allFiles.add(file);
      parts.push(`file:${rel}\0${source === undefined ? "unreadable" : sha256Hex(source)}`);
    }
  }
  if (walk.truncated) {
    return {
      fingerprint: packageUsageTruncatedFingerprint(),
      files: [],
      sources: new Map(),
      truncated: true,
    };
  }
  return {
    fingerprint: sha256Hex(parts.join("\0")),
    files: [...allFiles].sort(),
    sources,
  };
}

/** Stable fingerprint for package-wide static call-site evidence. */
export function packageUsageFingerprint(
  targetPaths: readonly string[],
  opts: PackageUsageFingerprintOpts = {},
): string {
  return packageUsageSnapshot(targetPaths, opts).fingerprint;
}

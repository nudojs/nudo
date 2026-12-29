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

/**
 * Nearest package directory for a file; undefined if the file is not in a package.
 *
 * A nested package.json that only carries `{ "type": "module" }` (common ESM
 * marker inside `src/`) is not a package boundary on its own: keep walking
 * until a manifest with a `name` or `nudo` key, then fall back to the nearest
 * package.json when none qualifies.
 */
export function packageRootOf(filePath: string): string | undefined {
  let dir = dirname(resolve(filePath));
  let first: string | undefined;
  while (true) {
    const pkgPath = join(dir, "package.json");
    if (existsSync(pkgPath)) {
      first ??= dir;
      try {
        const parsed = JSON.parse(readFileSync(pkgPath, "utf-8")) as unknown;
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
        // malformed manifest still marks a boundary candidate; keep looking for a named one
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return first;
    dir = parent;
  }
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

function collectPackageSourceFiles(
  root: string,
  include: readonly string[],
  exclude: readonly string[],
): string[] {
  const out: string[] = [];
  const seenDirs = new Set<string>([normalizePath(root)]);
  const walk = (dir: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true }) as Dirent[];
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const kind = entryKind(entry, full);
      if (kind === "dir") {
        if (SKIP_DIRS.has(entry.name)) continue;
        const real = normalizePath(full);
        if (seenDirs.has(real)) continue;
        seenDirs.add(real);
        walk(full);
        continue;
      }
      if (kind !== "file") continue;
      if (!isPackageSourceFile(full)) continue;
      if (!matchesScope(full, root, include, exclude)) continue;
      out.push(full);
    }
  };
  walk(root);
  return out;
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
  const targetRoots = new Map<string, string | undefined>();
  const rootSet = new Set<string>();
  for (const target of targets) {
    const root = packageRootOf(target);
    targetRoots.set(target, root);
    if (root) rootSet.add(root);
  }
  const roots = [...rootSet].sort();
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
  for (const root of roots) {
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

    const files = new Set(collectPackageSourceFiles(root, include, exclude));
    for (const extra of opts.extraFiles ?? []) {
      const extraNorm = normalizePath(extra);
      if (packageRootOf(extraNorm) === root) files.add(extraNorm);
    }
    for (const file of [...files].sort()) {
      const rel = normalizeRel(root, file);
      const source = readSource(file);
      allFiles.add(file);
      parts.push(`file:${rel}\0${source === undefined ? "unreadable" : sha256Hex(source)}`);
    }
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

/**
 * Check disk-cache locator index.
 *
 * A check cache entry is content-addressed by its full dependency closure
 * (`checkCacheKey`). On a warm run, recomputing that closure parses every
 * reachable source with Babel. The locator lets the CLI's lightweight warm
 * path find an existing entry without parsing:
 *
 * - the locator key binds every non-dependency input (source, sidecar,
 *   project config, gate/analysis dimensions, cwd, capability mode);
 * - the locator value records the final cache key plus raw sha256 hashes of
 *   every dependency file and the directory fingerprints of their directories.
 *
 * A locator hit is only accepted when every recorded file hash and directory
 * fingerprint still matches. Any change fails closed (the full engine path
 * recomputes and refreshes both entries).
 *
 * Only unsigned caches are used by the fast path (the CLI eligibility check
 * rejects `nudo.cache.sign`); signed caches always take the full path.
 */
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const CHECK_LOCATOR_VERSION = 1;
export const CHECK_LOCATOR_KEY_PREFIX = "nudo-check-locator-v1";

export type CheckLocatorDep = { path: string; sha: string };
export type CheckLocatorDir = { path: string; mtimeMs: number; size: number };

export type CheckLocatorEntry = {
  v: typeof CHECK_LOCATOR_VERSION;
  key: string;
  deps: CheckLocatorDep[];
  dirs: CheckLocatorDir[];
};

export type CheckLocatorKeyInput = {
  filePath: string;
  source: string;
  sidecarContent: string | null;
  projectDir: string;
  packageJsonPath: string;
  packageJsonRaw: string;
  cwd: string;
  entryThrows: string;
  ignoreThrows: string;
  autoBind: boolean;
  analysisMode: string;
  evalMissingSlot: string;
  callSiteBudget: number;
  maxForks: number;
  envNames: readonly string[];
  capabilityMode: string;
};

export function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Locator lookup key (hex sha256 — same namespace key shape as DiskCache). */
export function checkLocatorKey(input: CheckLocatorKeyInput): string {
  return sha256Hex(
    [
      CHECK_LOCATOR_KEY_PREFIX,
      input.filePath,
      sha256Hex(input.source),
      input.sidecarContent === null ? "nosidecar" : sha256Hex(input.sidecarContent),
      input.projectDir,
      input.packageJsonPath,
      sha256Hex(input.packageJsonRaw),
      input.cwd,
      input.entryThrows,
      input.ignoreThrows,
      input.autoBind ? "ab1" : "ab0",
      input.analysisMode,
      input.evalMissingSlot,
      String(input.callSiteBudget),
      String(input.maxForks),
      [...input.envNames].sort().join(","),
      input.capabilityMode,
    ].join("\0"),
  );
}

/** `<root>/check/<key[0..2]>/<key>.json` (DiskCache namespace `"check"`). */
export function checkCacheFilePath(root: string, key: string): string {
  return join(root, "check", key.slice(0, 2), `${key}.json`);
}

/** Analysis-stable source projection mirroring @nudojs/core stable-source-key. */
function stableAnalyzeKeySourceForLocator(source: string): string {
  let end = source.length;
  while (end > 0) {
    const ch = source.charCodeAt(end - 1);
    if (ch === 10 || ch === 13 || ch === 32 || ch === 9) {
      end--;
      continue;
    }
    break;
  }
  const lineStart = source.lastIndexOf("\n", end - 1) + 1;
  const lastLine = source.slice(lineStart, end);
  const trimmedLast = lastLine.trim();
  const stripTrailingBlockComments = (body: string): string => {
    let t = body.replace(/\s+$/, "");
    while (t.endsWith("*/")) {
      const start = t.lastIndexOf("/*");
      if (start < 0) break;
      const block = t.slice(start);
      if (block.includes("@nudo")) break;
      const before = t.slice(0, start);
      const startOfLine = before.lastIndexOf("\n") + 1;
      if (before.slice(startOfLine).trim() !== "") break;
      t = before.replace(/\s+$/, "");
    }
    return t;
  };
  if (trimmedLast !== "" && !trimmedLast.startsWith("//") && !trimmedLast.startsWith("/*")) {
    let body = source.slice(0, end);
    if (body.endsWith("*/")) {
      body = stripTrailingBlockComments(body);
      return `${body}\n`;
    }
    const after = source.slice(end);
    if (after === "" || after === "\n") return source;
    return `${source.slice(0, end)}\n`;
  }
  const lines = source.split("\n");
  while (lines.length > 0) {
    const last = lines[lines.length - 1]!;
    if (last.trim() === "") {
      lines.pop();
      continue;
    }
    if (last.trimStart().startsWith("//") && !last.includes("@nudo")) {
      lines.pop();
      continue;
    }
    if (last.trim() === "*/" || last.trimStart().startsWith("/*")) {
      const joined = stripTrailingBlockComments(lines.join("\n"));
      const stripped = joined.split("\n");
      if (stripped.length < lines.length) {
        lines.length = 0;
        lines.push(...stripped);
        continue;
      }
    }
    break;
  }
  let body = lines.join("\n").replace(/\s+$/, "");
  body = stripTrailingBlockComments(body);
  return `${body}\n`;
}

function stableContentSha(path: string): string | undefined {
  try {
    return sha256Hex(stableAnalyzeKeySourceForLocator(readFileSync(path, "utf-8")));
  } catch {
    return undefined;
  }
}

function dirFingerprint(path: string): CheckLocatorDir | undefined {
  try {
    const st = statSync(path);
    if (!st.isDirectory()) return undefined;
    return { path, mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return undefined;
  }
}

/**
 * Record a locator after a successful cache write. Best-effort/fail-open:
 * failing to write the locator never affects analysis; the next warm run just
 * uses the full path.
 */
export function writeCheckCacheLocator(
  disk: { set(key: string, value: unknown): void },
  opts: {
    locatorKey: string;
    cacheKey: string;
    sourcePath: string;
    depContents: ReadonlyArray<{ path: string; content: string | null }>;
  },
): void {
  try {
    const deps: CheckLocatorDep[] = [];
    const seenDeps = new Set<string>();
    const dirs = new Map<string, CheckLocatorDir>();
    const addDir = (path: string): boolean => {
      if (dirs.has(path)) return true;
      const fp = dirFingerprint(path);
      if (fp === undefined) return false;
      dirs.set(path, fp);
      return true;
    };
    if (!addDir(dirname(resolve(opts.sourcePath)))) return;
    for (const item of opts.depContents) {
      if (item.content === null) return;
      const p = resolve(item.path);
      if (seenDeps.has(p)) continue;
      seenDeps.add(p);
      deps.push({ path: p, sha: sha256Hex(item.content) });
      if (!addDir(dirname(p))) return;
    }
    const entry: CheckLocatorEntry = {
      v: CHECK_LOCATOR_VERSION,
      key: opts.cacheKey,
      deps,
      dirs: [...dirs.values()],
    };
    disk.set(opts.locatorKey, entry);
  } catch {
    /* optional: locator write is an optimization only */
  }
}

/** Parse `<root>/check/...` entry; returns undefined on any shape/ABI mismatch. */
export function readUnsignedCacheEntry<T>(
  root: string,
  key: string,
  expectedAbi: string,
): T | undefined {
  try {
    const p = checkCacheFilePath(root, key);
    if (!existsSync(p)) return undefined;
    const parsed = JSON.parse(readFileSync(p, "utf-8")) as {
      abi?: unknown;
      value?: unknown;
      sig?: unknown;
    };
    if (parsed?.abi !== expectedAbi) return undefined;
    if (parsed.sig !== undefined) return undefined;
    return parsed.value as T;
  } catch {
    return undefined;
  }
}

export function isValidCheckLocatorEntry(value: unknown): value is CheckLocatorEntry {
  if (value === null || typeof value !== "object") return false;
  const v = value as Partial<CheckLocatorEntry>;
  if (v.v !== CHECK_LOCATOR_VERSION) return false;
  if (typeof v.key !== "string" || !/^[a-f0-9]{16,128}$/i.test(v.key)) return false;
  if (!Array.isArray(v.deps) || !Array.isArray(v.dirs)) return false;
  if (
    !v.deps.every(
      (d) =>
        d !== null &&
        typeof d === "object" &&
        typeof (d as CheckLocatorDep).path === "string" &&
        typeof (d as CheckLocatorDep).sha === "string",
    )
  ) {
    return false;
  }
  if (
    !v.dirs.every(
      (d) =>
        d !== null &&
        typeof d === "object" &&
        typeof (d as CheckLocatorDir).path === "string" &&
        typeof (d as CheckLocatorDir).mtimeMs === "number" &&
        typeof (d as CheckLocatorDir).size === "number",
    )
  ) {
    return false;
  }
  return true;
}

export type LocatorValidationCache = {
  files?: Map<string, string | undefined>;
  dirs?: Map<string, CheckLocatorDir | undefined>;
};

/** Verify every recorded dependency file hash and directory fingerprint. */
export function checkLocatorStillValid(
  entry: CheckLocatorEntry,
  cache: LocatorValidationCache = {},
): boolean {
  const shaOf = (path: string): string | undefined => {
    const files = cache.files;
    if (files === undefined) return stableContentSha(path);
    if (files.has(path)) return files.get(path);
    const sha = stableContentSha(path);
    files.set(path, sha);
    return sha;
  };
  const dirOf = (path: string): CheckLocatorDir | undefined => {
    const dirs = cache.dirs;
    if (dirs === undefined) return dirFingerprint(path);
    if (dirs.has(path)) return dirs.get(path);
    const fp = dirFingerprint(path);
    dirs.set(path, fp);
    return fp;
  };
  for (const d of entry.deps) {
    if (shaOf(d.path) !== d.sha) return false;
  }
  for (const dir of entry.dirs) {
    const fp = dirOf(dir.path);
    if (fp === undefined || fp.mtimeMs !== dir.mtimeMs || fp.size !== dir.size) return false;
  }
  return true;
}

/**
 * Fast-path ABI string. Must match `ANALYSIS_ABI` in @nudojs/service/disk-cache
 * (`nudo-check-cache-v4+<service version>`).
 */
export function fastAnalysisAbi(): string | undefined {
  try {
    const require = createRequire(import.meta.url);
    const entry = require.resolve("@nudojs/service");
    let dir = dirname(entry);
    for (let i = 0; i < 6; i++) {
      try {
        const parsed = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8")) as {
          name?: unknown;
          version?: unknown;
        };
        if (parsed.name === "@nudojs/service" && typeof parsed.version === "string") {
          return `nudo-check-cache-v4+${parsed.version}`;
        }
      } catch {
        /* keep walking */
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    /* fall through to path probes (source / monorepo layouts) */
  }
  // Layouts:
  //   monorepo dist: packages/nudojs/dist -> ../../service/package.json
  //   monorepo src:  packages/nudojs/src/commands -> ../../../service/package.json
  //   installed:     node_modules/nudojs/dist -> ../../@nudojs/service/package.json
  //   pnpm nested:   .../node_modules/nudojs/dist -> ../../@nudojs/service/package.json
  const candidates = [
    join(import.meta.dirname, "../../service/package.json"),
    join(import.meta.dirname, "../../@nudojs/service/package.json"),
    join(import.meta.dirname, "../node_modules/@nudojs/service/package.json"),
    join(import.meta.dirname, "../../../service/package.json"),
  ];
  for (const pkgPath of candidates) {
    try {
      const raw = readFileSync(pkgPath, "utf-8");
      const parsed = JSON.parse(raw) as { name?: unknown; version?: unknown };
      if (parsed.name === "@nudojs/service" && typeof parsed.version === "string") {
        return `nudo-check-cache-v4+${parsed.version}`;
      }
    } catch {
      /* try next layout */
    }
  }
  return undefined;
}

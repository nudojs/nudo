/**
 * Lightweight warm-cache path for cached `nudo check` invocations.
 *
 * Supported surfaces:
 * - `nudo check <paths...> --json` (single / multi CheckJson);
 * - `nudo check <paths...> --json --summary` (compact `kind:"summary"` doc);
 * - `nudo check <paths...> --quiet` when every target is a clean cache hit
 *   (prints the exact one-line summary of the full quiet branch);
 * - `nudo check <paths...> --summary` when every target is a clean cache hit
 *   (prints the exact single line / aggregate summary of the full branch).
 *
 * The full check command loads the analysis engine (core algebra, parser,
 * service, emit). On a warm cache hit all of that is wasted work: the answer is
 * already in `.nudo-cache/check`. This module intentionally depends only on
 * Node builtins + the locator helper, so a warm hit never evaluates the engine.
 *
 * `tryFastCachedCheck` / `planFastCachedCheck` are conservative:
 * - only exact invocations (`check <paths...> --json` / `--quiet`, no other flags);
 * - only simple projects: `package.json#nudo` cache enabled (`true`, string, or
 *   `{dir?, sign:false}`) plus only explicit default-valued contract/analysis/
 *   check/env/mocks entries, no toolchain config, no relevant env, unsigned;
 * - only plain `.js`/`.mjs`/`.cjs` targets with no `@nudo:` directives and
 *   static `from`/side-effect imports (no require/dynamic import); comments are
 *   allowed (they can only add conservative bare-spec candidate checks). Bare
 *   package imports are accepted only for a root manifest-declared `.nudo.js` /
 *   `.nudo.mjs` contract whose manifest and contract paths are both recorded by
 *   the locator (and therefore hash-validated before the cached report is used);
 * - a locator/bundle entry is accepted only when every recorded dependency
 *   content hash and directory fingerprint still matches, and the referenced
 *   report has the current analysis ABI. Combined bundle entries are read
 *   directly; legacy locator+report pairs remain readable.
 * - when all targets hit, the command is handled without loading the engine;
 *   when a subset misses (changed target/dependency), `planFastCachedCheck`
 *   returns the validated hit reports with `handled: false` so the full command
 *   analyzes only the misses and emits them in the original target order.
 *
 * Anything else returns `false` (and no plan) and the caller falls back to the
 * full CLI path, preserving exact semantics/errors for every unsupported case.
 */
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  type Dirent,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { packageUsageFingerprint } from "@nudojs/service/package-usage-fingerprint";
import {
  CHECK_LOCATOR_VERSION,
  checkCacheFilePath,
  checkLocatorKey,
  checkLocatorStillValid,
  fastAnalysisAbi,
  isCheckCacheBundle,
  isValidCheckLocatorEntry,
  readUnsignedCacheEntry,
  stableContentShaOf,
  type CheckLocatorDir,
  type CheckLocatorEntry,
} from "./check-cache-locator.ts";
import {
  buildCheckJsonSummary,
  formatCheckSummaryLine,
} from "./check-summary.ts";

const DEFAULT_ENTRY_THROWS = "error";
const DEFAULT_IGNORE_THROWS = "";
const DEFAULT_ANALYSIS_MODE = "exports";
const DEFAULT_EVAL_MISSING_SLOT = "off";
const DEFAULT_CALL_SITE_BUDGET = 3;
const DEFAULT_MAX_FORKS = 5000;
const DEFAULT_CAPABILITY = "strict";

const EXCLUDED_DIRS = new Set(["node_modules", "dist", "coverage"]);
const TOOLCHAIN_MARKERS = [
  ".babelrc",
  ".babelrc.js",
  ".babelrc.cjs",
  ".babelrc.mjs",
  ".babelrc.json",
  "babel.config.js",
  "babel.config.cjs",
  "babel.config.mjs",
  "babel.config.json",
  "babel.config.ts",
  "vite.config.js",
  "vite.config.mjs",
  "vite.config.ts",
  "vite.config.cjs",
  "vite.config.mts",
  "esbuild.config.js",
  "esbuild.config.mjs",
  "tsup.config.js",
  "tsup.config.mjs",
  "tsup.config.ts",
  ".swcrc",
  "tsconfig.json",
];

type FastArgs = { paths: string[]; json: boolean; quiet: boolean; summary: boolean };

function parseFastArgs(rawArgs: readonly string[]): FastArgs | null {
  if (rawArgs[0] !== "check") return null;
  const paths: string[] = [];
  let sawJson = false;
  let sawQuiet = false;
  let sawSummary = false;
  for (const token of rawArgs.slice(1)) {
    if (token === "--json") {
      if (sawJson) return null;
      sawJson = true;
      continue;
    }
    if (token === "--quiet") {
      if (sawQuiet) return null;
      sawQuiet = true;
      continue;
    }
    if (token === "--summary") {
      if (sawSummary) return null;
      sawSummary = true;
      continue;
    }
    if (token.length === 0 || token.startsWith("-") || token === "--") return null;
    paths.push(token);
  }
  if ((!sawJson && !sawQuiet && !sawSummary) || paths.length === 0) return null;
  return { paths, json: sawJson, quiet: sawQuiet, summary: sawSummary };
}

function envBlocksFastPath(): boolean {
  if (process.env.GITHUB_ACTIONS === "true") return true;
  if (process.env.NUDO_ISOLATED_CHILD === "1") return true;
  for (const key of [
    "NUDO_CACHE_DIR",
    "NUDO_CACHE_KEY",
    "NUDO_CAPABILITIES",
    "NUDO_MAX_FORKS",
    "NUDO_WATCH_PROFILE",
  ]) {
    const v = process.env[key];
    if (v !== undefined && v !== "") return true;
  }
  return false;
}

function isTargetExtension(name: string): "js" | "other" | "none" {
  const lower = name.toLowerCase();
  if (
    lower.endsWith(".nudo.js") ||
    lower.endsWith(".nudo.mjs") ||
    lower.endsWith(".nudo.ts") ||
    lower.endsWith(".nudo.draft.js") ||
    lower.endsWith(".nudo.draft.mjs") ||
    lower.endsWith(".nudo.draft.ts") ||
    lower.endsWith(".d.ts") ||
    lower.endsWith(".d.mts") ||
    lower.endsWith(".d.cts")
  ) {
    return "none";
  }
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) return "js";
  if (
    lower.endsWith(".ts") ||
    lower.endsWith(".mts") ||
    lower.endsWith(".cts") ||
    lower.endsWith(".jsx") ||
    lower.endsWith(".tsx")
  ) {
    return "other";
  }
  return "none";
}

function collectDirTargets(dir: string, out: string[]): boolean {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true }) as Dirent[];
  } catch {
    return false;
  }
  const dirHasSep = dir.endsWith(sep);
  for (const entry of entries) {
    const name = entry.name;
    if (entry.isSymbolicLink()) return false;
    const full = dirHasSep ? dir + name : dir + sep + name;
    let isDir = entry.isDirectory();
    let isFile = entry.isFile();
    if (!isDir && !isFile) {
      // d_type unknown fallback: keep the exact lstat classification semantics.
      let lstat: ReturnType<typeof lstatSync>;
      try {
        lstat = lstatSync(full);
      } catch {
        return false;
      }
      if (lstat.isSymbolicLink()) return false;
      isDir = lstat.isDirectory();
      isFile = lstat.isFile();
    }
    if (isDir) {
      if (EXCLUDED_DIRS.has(name)) continue;
      if (!collectDirTargets(full, out)) return false;
      continue;
    }
    if (!isFile) continue;
    const kind = isTargetExtension(name);
    if (kind === "other") return false; // TS/JSX product rules / toolchain
    if (kind === "js") out.push(full);
  }
  return true;
}

function resolveFastTargets(paths: readonly string[]): string[] | null {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of paths) {
    const p = resolve(raw);
    let lst: ReturnType<typeof lstatSync>;
    try {
      lst = lstatSync(p);
    } catch {
      return null;
    }
    if (lst.isSymbolicLink()) return null;
    if (lst.isDirectory()) {
      const found: string[] = [];
      if (!collectDirTargets(p, found)) return null;
      if (found.length === 0) return null;
      for (const f of found) {
        if (!seen.has(f)) {
          seen.add(f);
          out.push(f);
        }
      }
      continue;
    }
    if (!lst.isFile()) return null;
    const kind = isTargetExtension(p);
    if (kind !== "js") return null;
    if (!seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  }
  return out.length > 0 ? out : null;
}

type SimpleProjectConfig = {
  projectDir: string;
  packageJsonPath: string;
  packageJsonRaw: string;
  cacheRoot: string;
  autoBind: boolean;
};

function findSimpleProjectConfig(startDir: string): SimpleProjectConfig | null {
  let dir = resolve(startDir);
  const root = resolve("/");
  while (dir !== root) {
    const packageJsonPath = resolve(dir, "package.json");
    if (existsSync(packageJsonPath)) {
      let raw: string;
      let parsed: unknown;
      try {
        raw = readFileSync(packageJsonPath, "utf-8");
        const body = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
        parsed = JSON.parse(body);
      } catch {
        return null;
      }
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      const pkg = parsed as Record<string, unknown>;
      if (!Object.prototype.hasOwnProperty.call(pkg, "nudo")) {
        const parent = dirname(dir);
        if (parent === dir) break;
        dir = parent;
        continue;
      }
      const nudo = pkg.nudo;
      if (nudo === null || typeof nudo !== "object" || Array.isArray(nudo)) return null;
      const nudoObj = nudo as Record<string, unknown>;
      if (Object.keys(nudoObj).length === 0) return null;
      const allowedKeys = new Set(["cache", "contract", "analysis", "check", "env", "mocks"]);
      if (Object.keys(nudoObj).some((k) => !allowedKeys.has(k))) return null;
      if (
        Object.prototype.hasOwnProperty.call(pkg, "browser") ||
        Object.prototype.hasOwnProperty.call(pkg, "exports")
      ) {
        return null;
      }
      // Only accept explicit default-valued config entries whose resolution is
      // identical to the fast-path locator dimensions. Anything non-default or
      // malformed falls back to the full command (which also reports config shapes).
      if (nudoObj.contract !== undefined) {
        const raw = nudoObj.contract;
        if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
        const c = raw as Record<string, unknown>;
        if (Object.keys(c).some((k) => k !== "autoBind")) return null;
        if (c.autoBind !== undefined && typeof c.autoBind !== "boolean") return null;
      }
      if (nudoObj.analysis !== undefined) {
        const raw = nudoObj.analysis;
        if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
        const a = raw as Record<string, unknown>;
        for (const k of Object.keys(a)) {
          if (
            ![
              "mode",
              "evalMissingSlot",
              "callSiteBudget",
              "maxForks",
              "include",
              "exclude",
              "diagnostics",
            ].includes(k)
          ) {
            return null;
          }
        }
        if (a.mode !== undefined && a.mode !== "exports") return null;
        if (a.evalMissingSlot !== undefined && a.evalMissingSlot !== "off") return null;
        if (a.callSiteBudget !== undefined && a.callSiteBudget !== 3) return null;
        if (a.maxForks !== undefined && a.maxForks !== 5000) return null;
        if (a.include !== undefined && (!Array.isArray(a.include) || a.include.length > 0)) {
          return null;
        }
        if (a.exclude !== undefined && (!Array.isArray(a.exclude) || a.exclude.length > 0)) {
          return null;
        }
        if (a.diagnostics !== undefined && a.diagnostics !== "default") return null;
      }
      if (nudoObj.check !== undefined) {
        const raw = nudoObj.check;
        if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
        const c = raw as Record<string, unknown>;
        if (Object.keys(c).some((k) => !["profile", "entryThrows", "ignoreThrows"].includes(k))) {
          return null;
        }
        if (c.profile !== undefined && c.profile !== "strict") return null;
        if (c.entryThrows !== undefined && c.entryThrows !== "error") return null;
        if (
          c.ignoreThrows !== undefined &&
          (!Array.isArray(c.ignoreThrows) || c.ignoreThrows.length > 0)
        ) {
          return null;
        }
      }
      if (nudoObj.env !== undefined) {
        if (!Array.isArray(nudoObj.env) || nudoObj.env.length > 0) return null;
      }
      if (nudoObj.mocks !== undefined) {
        const raw = nudoObj.mocks;
        if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
        if (Object.keys(raw).length > 0) return null;
      }
      const cache = nudoObj.cache;
      let cacheRoot: string;
      if (cache === true) cacheRoot = resolve(dir, ".nudo/cache");
      else if (typeof cache === "string" && cache.length > 0) cacheRoot = resolve(dir, cache);
      else if (cache !== null && typeof cache === "object" && !Array.isArray(cache)) {
        const c = cache as Record<string, unknown>;
        if (Object.keys(c).some((k) => k !== "dir" && k !== "sign")) return null;
        if (c.sign !== undefined && c.sign !== false) return null;
        if (c.dir === false) return null;
        if (typeof c.dir === "string" && c.dir.length > 0) {
          cacheRoot = resolve(dir, c.dir);
        } else if (c.dir === undefined || c.dir === true) {
          cacheRoot = resolve(dir, ".nudo/cache");
        } else {
          return null;
        }
      } else return null;
      const contractRaw = nudoObj.contract;
      const autoBind =
        contractRaw !== null &&
        typeof contractRaw === "object" &&
        !Array.isArray(contractRaw) &&
        (contractRaw as Record<string, unknown>).autoBind === false
          ? false
          : true;
      return {
        projectDir: dir,
        packageJsonPath,
        packageJsonRaw: raw,
        cacheRoot,
        autoBind,
      };
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function hasDirectoryToolchainMarkers(dir: string): boolean {
  for (const marker of TOOLCHAIN_MARKERS) {
    if (existsSync(resolve(dir, marker))) return true;
  }
  return false;
}

function sidecarPathOfFast(file: string): string {
  const f = file.replace(/\\/g, "/");
  if (f.endsWith(".mjs")) return `${f.slice(0, -4)}.nudo.js`;
  if (f.endsWith(".js")) return `${f.slice(0, -3)}.nudo.js`;
  return `${f}.nudo.js`;
}

function readSidecarFast(file: string): { ok: true; content: string | null } | { ok: false } {
  const scPath = sidecarPathOfFast(file);
  try {
    return { ok: true, content: readFileSync(scPath, "utf-8") };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, content: null };
    return { ok: false };
  }
}

const SPEC_REGEXES = [
  /\bfrom\s*["']([^"']+)["']/g,
  /\bimport\s+["']([^"']+)["']/g,
  /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  /\brequire(?:\.resolve)?\s*\(\s*["']([^"']+)["']\s*\)/g,
];

function bareSpecsForFast(source: string): string[] | null {
  if (source.includes("@nudo:")) return null;
  if (/\brequire(?:\.resolve)?\s*\(/.test(source) || /\bimport\s*\(/.test(source)) return null;
  const bare = new Set<string>();
  for (const re of SPEC_REGEXES) {
    let m: RegExpExecArray | null;
    re.lastIndex = 0;
    while ((m = re.exec(source))) {
      const spec = m[1] ?? "";
      if (spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("node:")) continue;
      bare.add(spec);
    }
  }
  return [...bare];
}

function barePackageName(spec: string): string | null {
  if (!spec || spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("node:")) return null;
  if (spec.startsWith("@")) {
    const parts = spec.split("/");
    if (parts.length < 2 || !parts[0] || !parts[1]) return null;
    return `${parts[0]}/${parts[1]}`;
  }
  const slash = spec.indexOf("/");
  const name = slash >= 0 ? spec.slice(0, slash) : spec;
  return name.length > 0 ? name : null;
}

function resolveContractTarget(pkgDir: string, rel: unknown): string | null {
  if (typeof rel !== "string" || rel.length === 0) return null;
  const root = resolve(pkgDir).replace(/\\/g, "/");
  const target = resolve(pkgDir, rel);
  const normalized = target.replace(/\\/g, "/");
  if (!normalized.startsWith(`${root}/`)) return null;
  const lower = normalized.toLowerCase();
  if (!lower.endsWith(".nudo.js") && !lower.endsWith(".nudo.mjs")) return null;
  return target;
}

function manifestContract(manifestPath: string): { manifestPath: string; contractPath: string } | null {
  let parsed: unknown;
  try {
    const raw = readFileSync(manifestPath, "utf-8");
    parsed = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const pkg = parsed as Record<string, unknown>;
  const pkgDir = dirname(manifestPath);
  const nudo = pkg.nudo;
  if (nudo !== null && typeof nudo === "object" && !Array.isArray(nudo)) {
    const contracts = (nudo as Record<string, unknown>).contracts;
    if (contracts !== null && typeof contracts === "object" && !Array.isArray(contracts)) {
      const root = (contracts as Record<string, unknown>)["."];
      if (root !== undefined) {
        const contractPath = resolveContractTarget(pkgDir, root);
        return contractPath ? { manifestPath, contractPath } : null;
      }
    }
  }
  const exportsValue = pkg.exports;
  if (exportsValue !== null && typeof exportsValue === "object" && !Array.isArray(exportsValue)) {
    const exportsObj = exportsValue as Record<string, unknown>;
    const root = Object.prototype.hasOwnProperty.call(exportsObj, ".")
      ? exportsObj["."]
      : exportsObj;
    if (root !== null && typeof root === "object" && !Array.isArray(root)) {
      const nudoCondition = (root as Record<string, unknown>).nudo;
      if (typeof nudoCondition === "string") {
        const contractPath = resolveContractTarget(pkgDir, nudoCondition);
        return contractPath ? { manifestPath, contractPath } : null;
      }
    }
  }
  return null;
}

function findDependencyManifest(startDir: string, pkgName: string): string | null {
  let dir = resolve(startDir);
  const root = resolve("/");
  for (;;) {
    const candidate = resolve(dir, "node_modules", pkgName, "package.json");
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir || dir === root) break;
    dir = parent;
  }
  return null;
}

function normalizePathKey(p: string): string {
  if (
    sep === "/" &&
    p.charCodeAt(0) === 47 &&
    !p.includes("//") &&
    !p.includes("/./") &&
    !p.includes("/../") &&
    !p.includes("\\") &&
    (p.length === 1 || !p.endsWith("/"))
  ) {
    return p;
  }
  return resolve(p).replace(/\\/g, "/");
}

function fastLocatorCoversBareSpec(
  depPaths: ReadonlySet<string>,
  startDir: string,
  spec: string,
  cache: Map<string, { manifestPath: string; contractPath: string } | null>,
): boolean {
  const pkgName = barePackageName(spec);
  // Fast path only covers root package imports; subpaths fall back to the full engine.
  if (!pkgName || spec !== pkgName) return false;
  const key = `${startDir}\0${spec}`;
  let resolved = cache.get(key);
  if (resolved === undefined) {
    const manifestPath = findDependencyManifest(startDir, pkgName);
    const contract = manifestPath ? manifestContract(manifestPath) : null;
    resolved =
      contract !== null
        ? {
            manifestPath: normalizePathKey(contract.manifestPath),
            contractPath: normalizePathKey(contract.contractPath),
          }
        : null;
    cache.set(key, resolved);
  }
  if (!resolved) return false;
  if (!depPaths.has(resolved.manifestPath)) return false;
  return depPaths.has(resolved.contractPath);
}

type CachedCheckJson = {
  version?: unknown;
  file?: unknown;
  ok?: unknown;
  summary?: { errors?: unknown; warnings?: unknown; infos?: unknown; functions?: unknown; degraded?: unknown };
  signatures?: Array<Record<string, unknown>>;
  issues?: unknown[];
  budget?: Record<string, unknown>;
  [k: string]: unknown;
};

function normalizeCachedCheckJson(value: unknown, expectedFile?: string): CachedCheckJson | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const v = value as CachedCheckJson;
  if (v.version !== 1) return undefined;
  if (typeof v.file !== "string") return undefined;
  if (expectedFile !== undefined && v.file !== expectedFile) {
    // `file` is a display path; only require a string (the locator key binds
    // the absolute target + cwd). Still avoid mixing an entirely different
    // cached report by requiring matching basename.
    const base = (p: string): string => p.replace(/\\/g, "/").split("/").pop() ?? p;
    if (base(v.file) !== base(expectedFile)) return undefined;
  }
  if (typeof v.ok !== "boolean") return undefined;
  if (!v.summary || typeof v.summary !== "object") return undefined;
  if (!Array.isArray(v.signatures) || !Array.isArray(v.issues)) return undefined;
  let stripped = false;
  const sigs = v.signatures.map((s) => {
    if (s === null || typeof s !== "object") return s;
    if (!Object.prototype.hasOwnProperty.call(s, "ret")) return s;
    stripped = true;
    const { ret: _ret, ...rest } = s as Record<string, unknown>;
    return rest;
  });
  return stripped ? { ...v, signatures: sigs as Array<Record<string, unknown>> } : v;
}

function serializeMultiFast(reports: CachedCheckJson[]): Record<string, unknown> {
  const summary = { errors: 0, warnings: 0, infos: 0, functions: 0, files: reports.length };
  let calls = 0;
  let forks = 0;
  let maxCalls = 0;
  let maxForks = 0;
  let callTruncated = false;
  let forkTruncated = false;
  let evalCalls = 0;
  let maxEvalCalls = 0;
  let evalCallTruncated = false;
  let cycleTruncated = false;
  let loopTruncated = false;
  let unionTruncated = false;
  let unions = 0;
  let maxUnions = 0;
  const callReasons = new Set<string>();
  const evalReasons = new Set<string>();
  let depth = 0;
  let maxDepth = 0;
  let evalDepth = 0;
  let maxEvalDepth = 0;
  const reasons = new Set<string>();
  let degraded = 0;
  for (const r of reports) {
    const s = r.summary as NonNullable<CachedCheckJson["summary"]>;
    const num = (x: unknown): number => (typeof x === "number" ? x : 0);
    summary.errors += num(s.errors);
    summary.warnings += num(s.warnings);
    summary.infos += num(s.infos);
    summary.functions += num(s.functions);
    degraded += num(s.degraded);
    const b = r.budget;
    if (b) {
      calls += num(b.calls);
      forks += num(b.forks);
      maxCalls = Math.max(maxCalls, num(b.maxCalls));
      maxForks = Math.max(maxForks, num(b.maxForks));
      callTruncated = callTruncated || b.callTruncated === true;
      forkTruncated = forkTruncated || b.forkTruncated === true;
      evalCalls += num(b.evalCalls);
      maxEvalCalls = Math.max(maxEvalCalls, num(b.maxEvalCalls));
      evalCallTruncated = evalCallTruncated || b.evalCallTruncated === true;
      cycleTruncated = cycleTruncated || b.cycleTruncated === true;
      loopTruncated = loopTruncated || b.loopTruncated === true;
      unionTruncated = unionTruncated || b.unionTruncated === true;
      unions = Math.max(unions, num(b.unions));
      maxUnions = Math.max(maxUnions, num(b.maxUnions));
      for (const x of Array.isArray(b.callReasons) ? b.callReasons : []) {
        if (typeof x === "string") callReasons.add(x);
      }
      for (const x of Array.isArray(b.evalReasons) ? b.evalReasons : []) {
        if (typeof x === "string") evalReasons.add(x);
      }
      depth = Math.max(depth, num(b.depth));
      maxDepth = Math.max(maxDepth, num(b.maxDepth));
      evalDepth = Math.max(evalDepth, num(b.evalDepth));
      maxEvalDepth = Math.max(maxEvalDepth, num(b.maxEvalDepth));
      for (const x of Array.isArray(b.reasons) ? b.reasons : []) {
        if (typeof x === "string") reasons.add(x);
      }
    }
  }
  const budgetTruncated =
    callTruncated || evalCallTruncated || forkTruncated || loopTruncated || unionTruncated;
  const hasBudget = reports.some((r) => r.budget !== undefined);
  return {
    version: 1,
    kind: "multi",
    ok: reports.every((r) => r.ok === true),
    summary: {
      ...summary,
      ...(budgetTruncated ? { budgetTruncated: true } : {}),
      ...(degraded > 0 ? { degraded } : {}),
    },
    ...(budgetTruncated || hasBudget
      ? {
          budget: {
            truncated: budgetTruncated,
            callTruncated,
            forkTruncated,
            calls,
            maxCalls,
            forks,
            maxForks,
            evalCalls,
            maxEvalCalls,
            evalCallTruncated,
            cycleTruncated,
            loopTruncated,
            unionTruncated,
            unions,
            maxUnions,
            callReasons: [...callReasons].sort(),
            depth,
            maxDepth,
            evalReasons: [...evalReasons].sort(),
            evalDepth,
            maxEvalDepth,
            reasons: [...reasons].sort(),
          },
        }
      : {}),
    reports,
  };
}

/**
 * Cheap preflight: if the first requested path's project has no cache root on
 * disk (or no `check` namespace yet), the fast cached path can only miss — skip
 * the full target-tree scan (the full command re-resolves and reports exact
 * path errors). Returning false here is always conservative: the caller falls
 * back to the full CLI path.
 */
function fastCacheRootPresent(paths: readonly string[]): boolean {
  const firstRaw = paths[0];
  if (firstRaw === undefined) return false;
  const first = resolve(firstRaw);
  let isDir: boolean;
  try {
    const st = lstatSync(first);
    if (st.isSymbolicLink()) return false;
    isDir = st.isDirectory();
  } catch {
    return false;
  }
  const config = findSimpleProjectConfig(isDir ? first : dirname(first));
  return (
    config !== null &&
    existsSync(config.cacheRoot) &&
    existsSync(join(config.cacheRoot, "check"))
  );
}

/** Validated cached reports for targets handled by the lightweight path. */
export type FastCheckPlan = {
  /** Resolved analysis targets in collection order (fast path validated them). */
  targets: string[];
  cached: Map<string, Record<string, unknown>>;
};

export type FastCheckOutcome =
  | { handled: true }
  | { handled: false; plan?: FastCheckPlan };

/**
 * Attempt the lightweight cached path. On an all-hit batch the command is
 * handled here without loading the engine. When a subset of targets are
 * validated cache hits and the rest miss, returns a partial plan so the full
 * command only analyzes the misses while reusing the validated hit reports.
 */
export function planFastCachedCheck(rawArgs: readonly string[]): FastCheckOutcome {
  const fallback = (): FastCheckOutcome => ({ handled: false });
  const args = parseFastArgs(rawArgs);
  if (!args || envBlocksFastPath()) return fallback();
  const abi = fastAnalysisAbi();
  if (abi === undefined) return fallback();
  if (!fastCacheRootPresent(args.paths)) return fallback();

  const targets = resolveFastTargets(args.paths);
  if (!targets) return fallback();
  const targetDirs = targets.map((t) => dirname(t));
  const targetDirsHaveMarkers = [...new Set(targetDirs)].some(hasDirectoryToolchainMarkers);
  if (targetDirsHaveMarkers) return fallback();

  const projectConfigCache = new Map<string, SimpleProjectConfig | null>();
  const projectMarkersCache = new Map<string, boolean>();
  const locatorCache = {
    files: new Map<string, string | undefined>(),
    dirs: new Map<string, CheckLocatorDir | undefined>(),
  };
  const dependencyResolutionCache = new Map<
    string,
    { manifestPath: string; contractPath: string } | null
  >();

  const packageCallsiteFingerprint = packageUsageFingerprint(targets, {
    extraFiles: targets,
  });
  const reports: CachedCheckJson[] = [];
  const cachedByPath = new Map<string, Record<string, unknown>>();
  let misses = 0;
  const noteMiss = (): boolean => {
    misses++;
    // Cache absent/stale for many leading targets: full path will analyze them
    // anyway; avoid scanning the whole tree only to return no plan.
    return misses > 64 && reports.length === 0;
  };

  for (const filePath of targets) {
    let source: string;
    let sidecar: { ok: true; content: string | null } | { ok: false };
    try {
      source = readFileSync(filePath, "utf-8");
    } catch {
      return fallback();
    }
    const bareSpecs = bareSpecsForFast(source);
    if (bareSpecs === null) return fallback();
    sidecar = readSidecarFast(filePath);
    if (!sidecar.ok) return fallback();
    const startDir = dirname(filePath);
    let config: SimpleProjectConfig | null;
    if (projectConfigCache.has(startDir)) {
      config = projectConfigCache.get(startDir) ?? null;
    } else {
      config = findSimpleProjectConfig(startDir);
      projectConfigCache.set(startDir, config);
    }
    if (!config) return fallback();
    let projectHasMarkers = projectMarkersCache.get(config.projectDir);
    if (projectHasMarkers === undefined) {
      projectHasMarkers = hasDirectoryToolchainMarkers(config.projectDir);
      projectMarkersCache.set(config.projectDir, projectHasMarkers);
    }
    if (projectHasMarkers) return fallback();

    const locatorKey = checkLocatorKey({
      filePath,
      source,
      sidecarContent: sidecar.content,
      projectDir: config.projectDir,
      packageJsonPath: config.packageJsonPath,
      packageJsonRaw: config.packageJsonRaw,
      cwd: process.cwd(),
      entryThrows: DEFAULT_ENTRY_THROWS,
      ignoreThrows: DEFAULT_IGNORE_THROWS,
      autoBind: config.autoBind,
      analysisMode: DEFAULT_ANALYSIS_MODE,
      evalMissingSlot: DEFAULT_EVAL_MISSING_SLOT,
      callSiteBudget: DEFAULT_CALL_SITE_BUDGET,
      maxForks: DEFAULT_MAX_FORKS,
      envNames: [],
      capabilityMode: DEFAULT_CAPABILITY,
      packageCallsiteFingerprint,
    });
    const rawLocator = readUnsignedCacheEntry<unknown>(config.cacheRoot, locatorKey, abi);
    let locator: CheckLocatorEntry | undefined;
    let rawCached: unknown;
    if (isCheckCacheBundle(rawLocator)) {
      if (
        isValidCheckLocatorEntry(rawLocator.locator) &&
        rawLocator.locator.v === CHECK_LOCATOR_VERSION
      ) {
        locator = rawLocator.locator;
        rawCached = rawLocator.report;
      }
    } else if (
      isValidCheckLocatorEntry(rawLocator) &&
      rawLocator.v === CHECK_LOCATOR_VERSION &&
      existsSync(checkCacheFilePath(config.cacheRoot, rawLocator.key))
    ) {
      const legacy = readUnsignedCacheEntry<unknown>(config.cacheRoot, rawLocator.key, abi);
      if (legacy !== undefined) {
        locator = rawLocator;
        rawCached = legacy;
      }
    }
    if (locator === undefined) {
      if (noteMiss()) return fallback();
      continue;
    }
    if (sidecar.content !== null) {
      // The sidecar was just read to build the locator key; reuse its stable
      // content hash for dependency validation instead of reading it again.
      const sidecarPath = normalizePathKey(sidecarPathOfFast(filePath));
      if (!locatorCache.files.has(sidecarPath)) {
        locatorCache.files.set(sidecarPath, stableContentShaOf(sidecar.content));
      }
    }
    if (!checkLocatorStillValid(locator, locatorCache)) {
      if (noteMiss()) return fallback();
      continue;
    }
    if (bareSpecs.length > 0) {
      let depPaths: Set<string> | undefined;
      let covered = true;
      for (const spec of bareSpecs) {
        depPaths ??= new Set(locator.deps.map((d) => normalizePathKey(d.path)));
        if (!fastLocatorCoversBareSpec(depPaths, startDir, spec, dependencyResolutionCache)) {
          covered = false;
          break;
        }
      }
      if (!covered) {
        if (noteMiss()) return fallback();
        continue;
      }
    }
    const report = normalizeCachedCheckJson(rawCached, filePath);
    if (report === undefined) {
      if (noteMiss()) return fallback();
      continue;
    }
    reports.push(report);
    cachedByPath.set(filePath, report as unknown as Record<string, unknown>);
  }

  if (reports.length !== targets.length) {
    // Human --quiet/--summary partial hits fall back to the full command; the
    // JSON aggregate branch can reuse validated hit reports for misses.
    if (!args.json || reports.length === 0 || args.paths.length !== 1) return fallback();
    return { handled: false, plan: { targets, cached: cachedByPath } };
  }

  if (args.summary) {
    if (args.json) {
      const multi = serializeMultiFast(reports);
      const envelope = buildCheckJsonSummary(multi as unknown as Parameters<typeof buildCheckJsonSummary>[0]);
      console.log(JSON.stringify(envelope, null, 2));
      process.exitCode = envelope.ok ? 0 : 1;
      return { handled: true };
    }
    // Human --summary fast path: only all-clean cached reports match the full
    // command's aggregate output exactly. Issue/failure cases fall back.
    for (const r of reports) {
      if (r.ok !== true || !Array.isArray(r.issues) || r.issues.length > 0) return fallback();
      if (r.budget && typeof r.budget === "object" && r.budget.truncated === true) {
        return fallback();
      }
      const s = r.summary as NonNullable<CachedCheckJson["summary"]> | undefined;
      if (
        !s ||
        typeof s.errors !== "number" ||
        typeof s.warnings !== "number" ||
        typeof s.infos !== "number" ||
        typeof s.functions !== "number" ||
        (s.degraded !== undefined && s.degraded !== 0)
      ) {
        return fallback();
      }
    }
    let errors = 0;
    let warnings = 0;
    let infos = 0;
    let functions = 0;
    for (const r of reports) {
      const s = r.summary as NonNullable<CachedCheckJson["summary"]>;
      errors += s.errors as number;
      warnings += s.warnings as number;
      infos += s.infos as number;
      functions += s.functions as number;
    }
    if (targets.length === 1) {
      console.log(
        formatCheckSummaryLine({
          file: basename(targets[0]!),
          ok: true,
          errors,
          warnings,
          infos,
          functions,
        }),
      );
    } else {
      console.log(
        formatCheckSummaryLine({
          files: reports.length,
          ok: true,
          errors,
          warnings,
          infos,
          functions,
        }),
      );
    }
    process.exitCode = 0;
    return { handled: true };
  }

  if (!args.json) {
    for (const r of reports) {
      if (r.ok !== true || !Array.isArray(r.issues) || r.issues.length > 0) return fallback();
      const s = r.summary as NonNullable<CachedCheckJson["summary"]> | undefined;
      if (
        !s ||
        typeof s.errors !== "number" ||
        typeof s.warnings !== "number" ||
        typeof s.infos !== "number" ||
        typeof s.functions !== "number"
      ) {
        return fallback();
      }
    }
    for (let i = 0; i < reports.length; i++) {
      const r = reports[i]!;
      const s = r.summary as NonNullable<CachedCheckJson["summary"]>;
      console.log(
        `nudo check  ${basename(targets[i]!)}  OK  ${s.errors} error · ${s.warnings} warning · ${s.infos} info · ${s.functions} fn`,
      );
    }
    process.exitCode = 0;
    return { handled: true };
  }

  if (reports.length === 1) {
    console.log(JSON.stringify(reports[0], null, 2));
    process.exitCode = reports[0]!.ok === true ? 0 : 1;
    return { handled: true };
  }
  const envelope = serializeMultiFast(reports);
  console.log(JSON.stringify(envelope, null, 2));
  process.exitCode = envelope.ok === true ? 0 : 1;
  return { handled: true };
}

export function tryFastCachedCheck(rawArgs: readonly string[]): boolean {
  return planFastCachedCheck(rawArgs).handled;
}

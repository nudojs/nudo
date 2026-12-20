import { existsSync, readdirSync, readFileSync, statSync, type Dirent } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { MIGRATE_DIAG, type MigrateDiagnostic, type MigratePathError } from "./types.ts";
import {
  displayPath,
  isDeclarationPath,
  isJsxPath,
  isSidecarPath,
  isTsSourcePath,
  normalizeRealPathSafe,
  resolveFromCwd,
  warningDiagnostic,
} from "./util.ts";

export const DEFAULT_EXCLUDED_DIR_NAMES: ReadonlySet<string> = new Set([
  "node_modules",
  "dist",
  "coverage",
  ".git",
]);

export type ScanResult = {
  targets: string[];
  diagnostics: MigrateDiagnostic[];
  pathErrors: MigratePathError[];
};

export type PackageFacts = {
  packageJsonPath: string | null;
  packageDir: string | null;
  moduleType: "module" | "commonjs";
  error?: string;
};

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

function collectDirectory(
  dir: string,
  cwd: string,
  out: Map<string, string>,
  diagnostics: MigrateDiagnostic[],
  seenDirs: Set<string>,
): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    diagnostics.push({
      code: MIGRATE_DIAG.ioError,
      severity: "error",
      message: `Cannot read directory ${displayPath(dir, cwd)}: ${err instanceof Error ? err.message : String(err)}`,
      file: displayPath(dir, cwd),
    });
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    const kind = entryKind(entry, fullPath);
    if (kind === "dir") {
      if (DEFAULT_EXCLUDED_DIR_NAMES.has(entry.name)) continue;
      // Also skip VCS/tooling directories that are never migration sources.
      if (entry.name === ".nudo") continue;
      const real = normalizeRealPathSafe(fullPath);
      if (seenDirs.has(real)) continue;
      seenDirs.add(real);
      collectDirectory(fullPath, cwd, out, diagnostics, seenDirs);
      continue;
    }
    if (kind !== "file") continue;
    if (isSidecarPath(fullPath)) {
      diagnostics.push(
        warningDiagnostic(
          MIGRATE_DIAG.sidecarTs,
          `Sidecar contract module is not rewritten by migrate: ${displayPath(fullPath, cwd)}`,
          { file: displayPath(fullPath, cwd), suggestion: "Keep .nudo.* sidecars as-is and review them separately." },
        ),
      );
      continue;
    }
    if (isDeclarationPath(fullPath)) continue;
    if (isJsxPath(fullPath) || isTsSourcePath(fullPath)) {
      const abs = resolve(fullPath);
      if (!out.has(abs)) out.set(abs, abs);
    }
  }
}

export function scanMigrationTargets(paths: readonly string[], cwd: string): ScanResult {
  const targets = new Map<string, string>();
  const diagnostics: MigrateDiagnostic[] = [];
  const pathErrors: MigratePathError[] = [];
  const seenDirs = new Set<string>();
  let hadExplicitDirectory = false;
  let directoryHadTargets = false;

  for (const input of paths) {
    const resolved = resolveFromCwd(cwd, input);
    let st;
    try {
      st = statSync(resolved);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        pathErrors.push({
          code: MIGRATE_DIAG.pathNotFound,
          path: displayPath(resolved, cwd),
          message: `Not found: ${displayPath(resolved, cwd)}`,
          suggestion:
            "check the path; pass .ts/.mts/.cts files, .tsx files with a supported project toolchain, or directories containing them",
        });
        continue;
      }
      pathErrors.push({
        code: MIGRATE_DIAG.ioError,
        path: displayPath(resolved, cwd),
        message: `Cannot access ${displayPath(resolved, cwd)}: ${err instanceof Error ? err.message : String(err)}`,
        suggestion: "check filesystem permissions and retry",
      });
      continue;
    }
    if (st.isDirectory()) {
      hadExplicitDirectory = true;
      const before = targets.size;
      const real = normalizeRealPathSafe(resolved);
      seenDirs.add(real);
      collectDirectory(resolved, cwd, targets, diagnostics, seenDirs);
      if (targets.size > before) directoryHadTargets = true;
      continue;
    }
    if (!st.isFile()) {
      pathErrors.push({
        code: MIGRATE_DIAG.pathNotTarget,
        path: displayPath(resolved, cwd),
        message: `Not a regular file or directory: ${displayPath(resolved, cwd)}`,
        suggestion: "pass a .ts/.mts/.cts source file, a toolchain-backed .tsx file, or a directory",
      });
      continue;
    }
    if (isSidecarPath(resolved)) {
      diagnostics.push(
        warningDiagnostic(
          MIGRATE_DIAG.sidecarTs,
          `Sidecar contract module is not rewritten by migrate: ${displayPath(resolved, cwd)}`,
          { file: displayPath(resolved, cwd), suggestion: "Keep .nudo.* sidecars as-is and review them separately." },
        ),
      );
      continue;
    }
    if (isDeclarationPath(resolved)) {
      diagnostics.push(
        warningDiagnostic(
          MIGRATE_DIAG.declarationSkipped,
          `Declaration file is not a migration source: ${displayPath(resolved, cwd)}`,
          { file: displayPath(resolved, cwd), suggestion: "Capture .d.ts output with `nudo export --format dts` while .ts sources remain." },
        ),
      );
      continue;
    }
    if (isJsxPath(resolved) || isTsSourcePath(resolved)) {
      if (!targets.has(resolved)) targets.set(resolved, resolved);
      continue;
    }
    pathErrors.push({
      code: MIGRATE_DIAG.pathNotTarget,
      path: displayPath(resolved, cwd),
      message: `Not a TypeScript migration source (.ts/.mts/.cts, or toolchain-backed .tsx): ${displayPath(resolved, cwd)}`,
      suggestion: "pass a .ts/.mts/.cts source file, a .tsx file with a supported project toolchain, or a directory containing them",
    });
  }

  if (hadExplicitDirectory && !directoryHadTargets && targets.size === 0 && pathErrors.length === 0) {
    diagnostics.push(
      warningDiagnostic(
        MIGRATE_DIAG.noTargets,
        "No TypeScript migration targets found in the given directory.",
        {
          suggestion:
            "pass a directory containing .ts/.mts/.cts sources, or .tsx sources with a supported project toolchain (not .d.ts, sidecars, or untoolchained JSX).",
        },
      ),
    );
  }

  return {
    targets: [...targets.keys()].sort((a, b) => displayPath(a, cwd).localeCompare(displayPath(b, cwd))),
    diagnostics,
    pathErrors,
  };
}

const packageCache = new Map<string, PackageFacts>();

function readPackageFactsAt(pkgPath: string): PackageFacts {
  try {
    const raw = readFileSync(pkgPath, "utf8");
    const parsed = JSON.parse(raw) as { type?: unknown };
    const type = parsed.type === "module" ? "module" : "commonjs";
    return { packageJsonPath: pkgPath, packageDir: dirname(pkgPath), moduleType: type };
  } catch (err) {
    return {
      packageJsonPath: pkgPath,
      packageDir: dirname(pkgPath),
      moduleType: "commonjs",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Find the nearest package.json from `startDir` upward without caching across
 * file watching (plain function + small in-process cache keyed by directory).
 */
export function findPackageFacts(startDir: string): PackageFacts {
  const resolvedStart = resolve(startDir);
  const cached = packageCache.get(resolvedStart);
  if (cached !== undefined) return cached;
  let dir = resolvedStart;
  const root = resolve("/");
  while (true) {
    const pkgPath = join(dir, "package.json");
    if (existsSync(pkgPath)) {
      const facts = readPackageFactsAt(pkgPath);
      packageCache.set(resolvedStart, facts);
      return facts;
    }
    if (dir === root) break;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const none: PackageFacts = {
    packageJsonPath: null,
    packageDir: null,
    moduleType: "commonjs",
  };
  packageCache.set(resolvedStart, none);
  return none;
}

export function clearPackageFactsCache(): void {
  packageCache.clear();
}

export function targetModuleFormat(targetAbs: string): "esm" | "cjs" {
  const lower = targetAbs.toLowerCase();
  if (lower.endsWith(".mjs")) return "esm";
  if (lower.endsWith(".cjs")) return "cjs";
  const pkg = findPackageFacts(dirname(targetAbs));
  return pkg.moduleType === "module" ? "esm" : "cjs";
}

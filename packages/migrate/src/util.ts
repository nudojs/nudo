import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { MigrateDiagnostic, MigrateDiagnosticSeverity } from "./types.ts";

export const COMMENT_KEYS = ["leadingComments", "trailingComments", "innerComments"] as const;

export function sha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

export function toPosixPath(path: string): string {
  return sep === "/" ? path : path.split(sep).join("/");
}

export function normalizeRealPathSafe(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    // Missing/broken paths keep their lexical absolute form for identity checks.
    return resolve(path);
  }
}

/** Relative to cwd when meaningful; POSIX separators for stable JSON. */
export function displayPath(absPath: string, cwd: string): string {
  const rel = relative(cwd, absPath);
  if (rel === "") return ".";
  return toPosixPath(rel);
}

/** Resolve a CLI/library path against cwd (absolute paths pass through). */
export function resolveFromCwd(cwd: string, path: string): string {
  return isAbsolute(path) ? resolve(path) : resolve(cwd, path);
}

export function isRelativeSpecifier(spec: string): boolean {
  return spec.startsWith("./") || spec.startsWith("../");
}

export function isTsSourcePath(path: string): boolean {
  const lower = path.toLowerCase();
  return (
    (lower.endsWith(".ts") || lower.endsWith(".mts") || lower.endsWith(".cts")) &&
    !lower.endsWith(".d.ts") &&
    !lower.endsWith(".d.mts") &&
    !lower.endsWith(".d.cts")
  );
}

export function isDeclarationPath(path: string): boolean {
  const lower = path.toLowerCase();
  return lower.endsWith(".d.ts") || lower.endsWith(".d.mts") || lower.endsWith(".d.cts");
}

export function isSidecarPath(path: string): boolean {
  const lower = path.toLowerCase();
  return (
    lower.endsWith(".nudo.ts") ||
    lower.endsWith(".nudo.mts") ||
    lower.endsWith(".nudo.cts") ||
    lower.endsWith(".nudo.js") ||
    lower.endsWith(".nudo.mjs") ||
    lower.endsWith(".nudo.cjs") ||
    lower.includes(".nudo.draft.")
  );
}

export function isJsxPath(path: string): boolean {
  const lower = path.toLowerCase();
  return lower.endsWith(".tsx") || lower.endsWith(".jsx");
}

export function isTsxPath(path: string): boolean {
  return path.toLowerCase().endsWith(".tsx");
}

export function isJsxOnlyPath(path: string): boolean {
  return path.toLowerCase().endsWith(".jsx");
}

export function targetExtForSourceExt(sourceExt: string): string {
  const lower = sourceExt.toLowerCase();
  if (lower.endsWith(".tsx")) return ".jsx";
  if (lower.endsWith(".jsx")) return ".jsx";
  if (lower.endsWith(".mts")) return ".mjs";
  if (lower.endsWith(".cts")) return ".cjs";
  return ".js";
}

export function sourceExtOf(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".d.mts")) return ".d.mts";
  if (lower.endsWith(".d.cts")) return ".d.cts";
  if (lower.endsWith(".d.ts")) return ".d.ts";
  if (lower.endsWith(".tsx")) return ".tsx";
  if (lower.endsWith(".jsx")) return ".jsx";
  if (lower.endsWith(".mts")) return ".mts";
  if (lower.endsWith(".cts")) return ".cts";
  if (lower.endsWith(".ts")) return ".ts";
  return "";
}

export function mappedTargetPath(sourceAbs: string, cwd: string, outDir?: string): string {
  const ext = sourceExtOf(sourceAbs) || ".ts";
  const outExt = targetExtForSourceExt(ext);
  const baseName = sourceAbs.slice(0, sourceAbs.length - ext.length);
  if (!outDir) return `${baseName}${outExt}`;
  const outRoot = resolveFromCwd(cwd, outDir);
  const rel = relative(cwd, sourceAbs);
  if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
    const relNoExt = rel.slice(0, rel.length - ext.length);
    return `${resolve(outRoot, relNoExt)}${outExt}`;
  }
  return `${resolve(outRoot, fileBaseName(baseName))}${outExt}`;
}

export type TargetSnapshot = {
  exists: boolean;
  symlink: boolean;
  isFile: boolean;
  isDirectory: boolean;
  content: string | null;
  mode: number | null;
  sha256: string | null;
};

export function snapshotTarget(targetAbs: string): { snapshot: TargetSnapshot; error?: string } {
  let lst;
  try {
    lst = lstatSync(targetAbs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return {
        snapshot: {
          exists: false,
          symlink: false,
          isFile: false,
          isDirectory: false,
          content: null,
          mode: null,
          sha256: null,
        },
      };
    }
    return {
      snapshot: {
        exists: false,
        symlink: false,
        isFile: false,
        isDirectory: false,
        content: null,
        mode: null,
        sha256: null,
      },
      error: err instanceof Error ? err.message : String(err),
    };
  }
  if (lst.isSymbolicLink()) {
    let targetStat;
    try {
      targetStat = statSync(targetAbs);
    } catch {
      // Dangling symlink: still a symlink target that must not be silently replaced.
      return {
        snapshot: {
          exists: true,
          symlink: true,
          isFile: false,
          isDirectory: false,
          content: null,
          mode: null,
          sha256: null,
        },
      };
    }
    if (targetStat.isDirectory()) {
      return {
        snapshot: {
          exists: true,
          symlink: true,
          isFile: false,
          isDirectory: true,
          content: null,
          mode: null,
          sha256: null,
        },
      };
    }
    try {
      const buf = readFileSync(targetAbs);
      return {
        snapshot: {
          exists: true,
          symlink: true,
          isFile: true,
          isDirectory: false,
          content: buf.toString("utf8"),
          mode: targetStat.mode & 0o777,
          sha256: sha256(buf),
        },
      };
    } catch (err) {
      return {
        snapshot: {
          exists: true,
          symlink: true,
          isFile: true,
          isDirectory: false,
          content: null,
          mode: targetStat.mode & 0o777,
          sha256: null,
        },
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
  if (lst.isDirectory()) {
    return {
      snapshot: {
        exists: true,
        symlink: false,
        isFile: false,
        isDirectory: true,
        content: null,
        mode: lst.mode & 0o777,
        sha256: null,
      },
    };
  }
  if (!lst.isFile()) {
    return {
      snapshot: {
        exists: true,
        symlink: false,
        isFile: false,
        isDirectory: false,
        content: null,
        mode: lst.mode & 0o777,
        sha256: null,
      },
    };
  }
  try {
    const buf = readFileSync(targetAbs);
    return {
      snapshot: {
        exists: true,
        symlink: false,
        isFile: true,
        isDirectory: false,
        content: buf.toString("utf8"),
        mode: lst.mode & 0o777,
        sha256: sha256(buf),
      },
    };
  } catch (err) {
    return {
      snapshot: {
        exists: true,
        symlink: false,
        isFile: true,
        isDirectory: false,
        content: null,
        mode: lst.mode & 0o777,
        sha256: null,
      },
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function makeDiagnostic(
  code: string,
  severity: MigrateDiagnosticSeverity,
  message: string,
  opts: Partial<Pick<MigrateDiagnostic, "file" | "line" | "column" | "suggestion">> = {},
): MigrateDiagnostic {
  return {
    code,
    severity,
    message,
    ...(opts.file !== undefined ? { file: opts.file } : {}),
    ...(opts.line !== undefined ? { line: opts.line } : {}),
    ...(opts.column !== undefined ? { column: opts.column } : {}),
    ...(opts.suggestion !== undefined ? { suggestion: opts.suggestion } : {}),
  };
}

export function errorDiagnostic(
  code: string,
  message: string,
  opts: Partial<Pick<MigrateDiagnostic, "file" | "line" | "column" | "suggestion">> = {},
): MigrateDiagnostic {
  return makeDiagnostic(code, "error", message, opts);
}

export function warningDiagnostic(
  code: string,
  message: string,
  opts: Partial<Pick<MigrateDiagnostic, "file" | "line" | "column" | "suggestion">> = {},
): MigrateDiagnostic {
  return makeDiagnostic(code, "warning", message, opts);
}

export function infoDiagnostic(
  code: string,
  message: string,
  opts: Partial<Pick<MigrateDiagnostic, "file" | "line" | "column" | "suggestion">> = {},
): MigrateDiagnostic {
  return makeDiagnostic(code, "info", message, opts);
}

export function isErrorDiagnostic(d: MigrateDiagnostic): boolean {
  return d.severity === "error";
}

export type NodeWalker = (node: Record<string, unknown>, parent: Record<string, unknown> | null, key: string | null) => void;

export function walkAst(root: unknown, visit: NodeWalker): void {
  const seen = new Set<object>();
  const walk = (value: unknown, parent: Record<string, unknown> | null, key: string | null): void => {
    if (value === null || typeof value !== "object") return;
    if (seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) walk(value[i], parent, key);
      return;
    }
    const rec = value as Record<string, unknown>;
    if (typeof rec.type === "string") visit(rec, parent, key);
    for (const [childKey, child] of Object.entries(rec)) {
      if (
        childKey === "loc" ||
        childKey === "start" ||
        childKey === "end" ||
        childKey === "extra" ||
        childKey === "errors" ||
        childKey === "tokens" ||
        childKey === "comments" ||
        (COMMENT_KEYS as readonly string[]).includes(childKey) ||
        childKey === "nudoCjsExportAssignment"
      ) {
        continue;
      }
      walk(child, rec, childKey);
    }
  };
  walk(root, null, null);
}

/** Collect unique comment nodes from an AST (matches Babel's attached comment slots). */
export function collectComments(root: unknown): Array<{ value?: unknown; start?: number; end?: number }> {
  const seen = new Set<object>();
  const out: Array<{ value?: unknown; start?: number; end?: number }> = [];
  const push = (comment: unknown): void => {
    if (!comment || typeof comment !== "object") return;
    if (seen.has(comment)) return;
    seen.add(comment);
    const rec = comment as { value?: unknown; start?: number; end?: number };
    out.push(rec);
  };
  walkAst(root, (node) => {
    for (const key of COMMENT_KEYS) {
      const comments = node[key];
      if (!Array.isArray(comments)) continue;
      for (const c of comments) push(c);
    }
  });
  const file = root as { comments?: unknown } | null;
  if (file && Array.isArray(file.comments)) {
    for (const c of file.comments) push(c);
  }
  return out;
}

export function countNudoDirectiveComments(root: unknown): number {
  let count = 0;
  for (const comment of collectComments(root)) {
    if (typeof comment.value === "string" && comment.value.includes("@nudo:")) count++;
  }
  return count;
}

export function lineColOf(node: unknown): {
  line?: number;
  column?: number;
} {
  if (!node || typeof node !== "object") return {};
  const loc = (node as { loc?: { start?: { line?: unknown; column?: unknown } } | null }).loc;
  const start = loc?.start;
  if (!start) return {};
  return {
    ...(typeof start.line === "number" ? { line: start.line } : {}),
    ...(typeof start.column === "number" ? { column: start.column + 1 } : {}),
  };
}

export function fileBaseName(path: string): string {
  const idx = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return idx >= 0 ? path.slice(idx + 1) : path;
}


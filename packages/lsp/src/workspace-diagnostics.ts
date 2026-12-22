/**
 * Workspace diagnostics for contract surfaces (P3):
 * `workspace/diagnostic` pull provider support.
 *
 * Bounded, deterministic scan of the workspace roots:
 * - source files that have a same-stem sidecar (`*.nudo.js` / `*.nudo.ts`)
 *   with `autoBind` enabled → full pull diagnostics (check + env + evaluator,
 *   same single source as `textDocument/diagnostic`);
 * - contract modules (`*.nudo.js` / `*.nudo.mjs` / `*.nudo.ts`) → syntax check
 *   diagnostics when the module cannot be parsed.
 *
 * `node_modules`, `.git` and dot-directories are skipped; `build`/`dist` are
 * NOT skipped (published package contracts live there). The scan is bounded by
 * `WORKSPACE_SCAN_MAX_TARGETS` targets and `WORKSPACE_SCAN_MAX_DIRS`
 * directories; results are sorted by file path so reports are deterministic.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  Diagnostic as LspDiagnostic,
  WorkspaceDocumentDiagnosticReport,
} from "vscode-languageserver/node";
import { parseSource, sidecarPathOf } from "@nudojs/core";
import { contractConfig, findProjectConfig } from "@nudojs/service";
import {
  collectPullDiagnostics,
  parseFailureDiagnostic,
  projectConfigFingerprint,
  type ValidateTextDeps,
} from "./validation.ts";

export const WORKSPACE_SCAN_MAX_TARGETS = 200;
export const WORKSPACE_SCAN_MAX_DIRS = 4000;

/** One previous workspace pull result id (LSP `previousResultIds` entry). */
export type WorkspacePreviousResultId = { uri: string; value: string };

type CachedWorkspaceReport = {
  /** Content/config inputs used to compute the cached report. */
  inputKey: string;
  resultId: string;
  items: LspDiagnostic[];
};

/**
 * Session-scoped workspace diagnostic cache. Owned by one LSP server instance
 * (not module-global) so separate servers/tests cannot observe each other.
 */
export type WorkspaceDiagnosticsCache = Map<string, CachedWorkspaceReport>;

export function createWorkspaceDiagnosticsCache(): WorkspaceDiagnosticsCache {
  return new Map();
}

function textFingerprint(text: string): string {
  return createHash("sha1").update(text).digest("hex");
}

function reportResultId(
  uri: string,
  version: number | null,
  items: LspDiagnostic[],
): string {
  return createHash("sha256")
    .update(JSON.stringify({ uri, version, items }))
    .digest("hex");
}

function inputKeyFor(
  filePath: string,
  kind: "source" | "contract",
  text: string,
  version: number | null,
): string {
  return [
    kind,
    textFingerprint(text),
    version ?? "null",
    projectConfigFingerprint(filePath),
  ].join("\0");
}

export type WorkspaceDiagnosticTarget = {
  filePath: string;
  kind: "source" | "contract";
};

function isContractModulePath(path: string): boolean {
  return /\.nudo\.(?:m?js|ts)$/i.test(path);
}

function isSourceCandidate(path: string): boolean {
  if (/\.d\.[cm]?ts$/i.test(path)) return false;
  return /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(path);
}

/**
 * Discover workspace files participating in the contract surface (source files
 * with an auto-bound sidecar + contract modules). Deterministic, bounded scan.
 */
export function discoverWorkspaceContractTargets(
  roots: readonly string[],
  limits: { maxTargets?: number; maxDirs?: number } = {},
): WorkspaceDiagnosticTarget[] {
  const maxTargets = limits.maxTargets ?? WORKSPACE_SCAN_MAX_TARGETS;
  const maxDirs = limits.maxDirs ?? WORKSPACE_SCAN_MAX_DIRS;
  const queue: string[] = [];
  for (const root of roots) {
    const abs = resolve(root);
    try {
      if (existsSync(abs) && statSync(abs).isDirectory()) queue.push(abs);
    } catch {
      /* unreadable root: ignore */
    }
  }
  const seenDirs = new Set<string>();
  const targets = new Map<string, WorkspaceDiagnosticTarget>();
  let dirsVisited = 0;
  while (queue.length > 0 && dirsVisited < maxDirs && targets.size < maxTargets) {
    const dir = queue.shift()!;
    if (seenDirs.has(dir)) continue;
    seenDirs.add(dir);
    dirsVisited++;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (targets.size >= maxTargets) break;
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === ".git" || entry.name.startsWith(".")) {
          continue;
        }
        queue.push(join(dir, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      const full = join(dir, entry.name);
      if (isContractModulePath(full)) {
        targets.set(full, { filePath: full, kind: "contract" });
        continue;
      }
      if (!isSourceCandidate(full)) continue;
      const sidecar = sidecarPathOf(full);
      if (!existsSync(sidecar)) continue;
      const autoBind = contractConfig(findProjectConfig(dirname(full))?.config).autoBind;
      if (autoBind === false) continue;
      targets.set(full, { filePath: full, kind: "source" });
    }
  }
  return [...targets.values()].sort((a, b) => a.filePath.localeCompare(b.filePath));
}

/** Syntax-only diagnostic for a contract module (never guesses semantics). */
function contractSyntaxDiagnostics(filePath: string, text: string): LspDiagnostic[] {
  try {
    parseSource(text, { filename: filePath });
    return [];
  } catch (err) {
    return [parseFailureDiagnostic(filePath, text, err)];
  }
}

export async function collectWorkspaceDiagnostics(opts: {
  roots: readonly string[];
  /** Current open-buffer text for a path (if open in the editor). */
  openDocument?: (filePath: string) => { text: string; version: number } | undefined;
  loadModule?: ValidateTextDeps["loadModule"];
  workspaceRoots?: string[];
  limits?: { maxTargets?: number; maxDirs?: number };
  /** LSP `previousResultIds`; matching reports return `kind: "unchanged"`. */
  previousResultIds?: readonly WorkspacePreviousResultId[];
  /** Optional server-owned cache to avoid recomputing unchanged targets. */
  cache?: WorkspaceDiagnosticsCache;
}): Promise<WorkspaceDocumentDiagnosticReport[]> {
  const targets = discoverWorkspaceContractTargets(opts.roots, opts.limits);
  const previous = new Map<string, string>();
  for (const prev of opts.previousResultIds ?? []) previous.set(prev.uri, prev.value);
  const cache = opts.cache;
  const livePaths = new Set<string>();
  const reports: WorkspaceDocumentDiagnosticReport[] = [];
  for (const target of targets) {
    const cachePath = resolve(target.filePath);
    livePaths.add(cachePath);
    const open = opts.openDocument?.(target.filePath);
    let text = open?.text;
    const version = open?.version ?? null;
    if (text === undefined) {
      try {
        text = readFileSync(target.filePath, "utf-8");
      } catch {
        continue;
      }
    }
    const uri = pathToFileURL(target.filePath).href;
    const inputKey = inputKeyFor(target.filePath, target.kind, text, version);
    const cached = cache?.get(cachePath);
    let items: LspDiagnostic[];
    let resultId: string;
    if (cached && cached.inputKey === inputKey) {
      items = cached.items;
      resultId = cached.resultId;
    } else {
      try {
        items =
          target.kind === "source"
            ? await collectPullDiagnostics({
                filePath: target.filePath,
                uri,
                text,
                version: open?.version ?? 0,
                ...(opts.loadModule ? { loadModule: opts.loadModule } : {}),
                ...(opts.workspaceRoots ? { workspaceRoots: opts.workspaceRoots } : {}),
              })
            : contractSyntaxDiagnostics(target.filePath, text);
      } catch (err) {
        items = [parseFailureDiagnostic(target.filePath, text, err)];
      }
      resultId = reportResultId(uri, version, items);
      cache?.set(cachePath, { inputKey, resultId, items });
    }
    if (previous.get(uri) === resultId) {
      reports.push({ kind: "unchanged", uri, version, resultId });
    } else {
      reports.push({ kind: "full", uri, version, items, resultId });
    }
  }
  if (cache) {
    // Bounded to the current workspace target set: removed/moved files do not
    // leave stale reports behind.
    for (const key of cache.keys()) {
      if (!livePaths.has(key)) cache.delete(key);
    }
  }
  return reports;
}

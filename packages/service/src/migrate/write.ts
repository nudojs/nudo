import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { writeFileAtomic } from "../write-atomic.ts";
import { MIGRATE_DIAG } from "./types.ts";
import {
  displayPath,
  snapshotTarget,
  toPosixPath,
} from "./util.ts";
import { MIGRATE_TOOL_VERSION } from "./version.ts";

export const MIGRATE_MARKER_PREFIX = "// @nudo-migrate: generated from ";

export type MigrateMarker = {
  generatedFrom: string;
  sourceSha256: string;
  tool: string;
};

export function formatMigrateMarker(
  sourceRelToTarget: string,
  sourceSha256: string,
  toolVersion: string = MIGRATE_TOOL_VERSION,
): string {
  return `${MIGRATE_MARKER_PREFIX}${sourceRelToTarget}; source-sha256=${sourceSha256}; tool=${toolVersion}`;
}

export function markerSourceRel(sourceAbs: string, targetAbs: string): string {
  const rel = relative(dirname(targetAbs), sourceAbs);
  return toPosixPath(rel);
}

export function insertMarkerAfterShebang(body: string, marker: string): string {
  if (body.startsWith("#!")) {
    const nl = body.indexOf("\n");
    if (nl === -1) return `${body}\n${marker}\n`;
    return `${body.slice(0, nl + 1)}${marker}\n${body.slice(nl + 1)}`;
  }
  return `${marker}\n${body}`;
}

export function buildTargetContent(
  generatedBody: string,
  sourceAbs: string,
  targetAbs: string,
  sourceSha256: string,
  toolVersion: string = MIGRATE_TOOL_VERSION,
): string {
  const marker = formatMigrateMarker(markerSourceRel(sourceAbs, targetAbs), sourceSha256, toolVersion);
  return insertMarkerAfterShebang(generatedBody, marker);
}

const MARKER_RE = /^\/\/ @nudo-migrate: generated from (.+); source-sha256=([0-9a-f]{64}); tool=(\S+)\s*$/;

export function parseMigrateMarker(content: string): MigrateMarker | null {
  const lines = content.split(/\r?\n/);
  let index = 0;
  if (lines[0]?.startsWith("#!")) index = 1;
  const line = lines[index];
  if (!line) return null;
  const match = MARKER_RE.exec(line);
  if (!match) return null;
  return {
    generatedFrom: match[1]!,
    sourceSha256: match[2]!,
    tool: match[3]!,
  };
}

export type WriteFileEntry = {
  targetAbs: string;
  targetRel: string;
  content: string;
  desiredMode: number;
  /** Create a `.bak`/`.1.bak` backup of any existing target before writing. */
  backup: boolean;
};

export type WriteTransactionResult = {
  ok: boolean;
  written: Array<{ targetRel: string; backupRel: string | null }>;
  error?: {
    code: string;
    message: string;
    file?: string;
  };
  failedTargetRel?: string;
};

type UndoEntry =
  | { kind: "absent"; targetAbs: string }
  | { kind: "file"; targetAbs: string; content: string; mode: number }
  | { kind: "symlink"; targetAbs: string; linkTarget: string };

function chooseBackupPath(targetAbs: string): string {
  let candidate = `${targetAbs}.bak`;
  if (!existsSync(candidate)) return candidate;
  let n = 1;
  while (true) {
    candidate = `${targetAbs}.${n}.bak`;
    if (!existsSync(candidate)) return candidate;
    n++;
  }
}

function ensureDirTracked(dir: string, created: string[]): void {
  const missing: string[] = [];
  let cur = resolve(dir);
  while (!existsSync(cur)) {
    missing.push(cur);
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  for (let i = missing.length - 1; i >= 0; i--) {
    const d = missing[i]!;
    mkdirSync(d, { recursive: true });
    created.push(d);
  }
}

function rollback(
  undo: UndoEntry[],
  backups: string[],
  createdDirs: string[],
): void {
  for (let i = undo.length - 1; i >= 0; i--) {
    const entry = undo[i]!;
    try {
      if (entry.kind === "absent") {
        if (existsSync(entry.targetAbs) || isSymlink(entry.targetAbs)) unlinkSync(entry.targetAbs);
      } else if (entry.kind === "file") {
        if (isSymlink(entry.targetAbs)) unlinkSync(entry.targetAbs);
        writeFileAtomic(entry.targetAbs, entry.content);
        chmodSync(entry.targetAbs, entry.mode);
      } else {
        if (isSymlink(entry.targetAbs) || existsSync(entry.targetAbs)) unlinkSync(entry.targetAbs);
        symlinkSync(entry.linkTarget, entry.targetAbs);
      }
    } catch {
      /* best-effort rollback: continue restoring remaining files */
    }
  }
  for (const backup of backups) {
    try {
      if (existsSync(backup)) unlinkSync(backup);
    } catch {
      /* best-effort backup cleanup */
    }
  }
  for (let i = createdDirs.length - 1; i >= 0; i--) {
    try {
      rmdirSync(createdDirs[i]!);
    } catch {
      /* directory not empty (other files) — leave it */
    }
  }
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function captureUndo(targetAbs: string): { undo: UndoEntry; error?: string } {
  let lst;
  try {
    lst = lstatSync(targetAbs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { undo: { kind: "absent", targetAbs } };
    return {
      undo: { kind: "absent", targetAbs },
      error: err instanceof Error ? err.message : String(err),
    };
  }
  if (lst.isSymbolicLink()) {
    try {
      return { undo: { kind: "symlink", targetAbs, linkTarget: readlinkSync(targetAbs) } };
    } catch (err) {
      return {
        undo: { kind: "absent", targetAbs },
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
  if (lst.isDirectory()) {
    return {
      undo: { kind: "absent", targetAbs },
      error: `Target path is a directory: ${targetAbs}`,
    };
  }
  try {
    const content = readFileSync(targetAbs, "utf8");
    return { undo: { kind: "file", targetAbs, content, mode: lst.mode & 0o777 } };
  } catch (err) {
    return {
      undo: { kind: "absent", targetAbs },
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Transactional write set:
 * - preflights every target (captures restore content/mode/symlink);
 * - writes backups (`*.bak`, then `*.1.bak`), then atomic target writes with
 *   preserved mode;
 * - any failure (including the optional afterWrite hook) rolls back every
 *   previous write, restore/remove backups, and removes dirs it created.
 */
export function writeMigrationFiles(
  entries: readonly WriteFileEntry[],
  opts: {
    cwd: string;
    afterWrite?: (written: Array<{ target: string; backup: string | null }>) => void;
  },
): WriteTransactionResult {
  const undo: UndoEntry[] = [];
  const backups: string[] = [];
  const createdDirs: string[] = [];
  const written: Array<{ targetRel: string; backupRel: string | null }> = [];
  let currentTargetRel: string | undefined;

  try {
    // Phase 1: preflight every target before any write.
    const preflight: Array<{
      entry: WriteFileEntry;
      undo: UndoEntry;
      existingContent: string | null;
      existingMode: number | null;
      hasExisting: boolean;
    }> = [];
    for (const entry of entries) {
      const snapshot = snapshotTarget(entry.targetAbs);
      if (snapshot.error) {
        throw Object.assign(new Error(`Cannot read existing target ${entry.targetRel}: ${snapshot.error}`), {
          code: MIGRATE_DIAG.ioError,
          file: entry.targetRel,
        });
      }
      if (snapshot.snapshot.isDirectory || (!snapshot.snapshot.isFile && snapshot.snapshot.exists && !snapshot.snapshot.symlink)) {
        throw Object.assign(new Error(`Target path is not a regular file: ${entry.targetRel}`), {
          code: MIGRATE_DIAG.targetNotFile,
          file: entry.targetRel,
        });
      }
      const captured = captureUndo(entry.targetAbs);
      if (captured.error !== undefined) {
        throw Object.assign(new Error(`Cannot prepare target ${entry.targetRel}: ${captured.error}`), {
          code: MIGRATE_DIAG.ioError,
          file: entry.targetRel,
        });
      }
      preflight.push({
        entry,
        undo: captured.undo,
        existingContent: snapshot.snapshot.content,
        existingMode: snapshot.snapshot.mode,
        hasExisting: snapshot.snapshot.exists,
      });
    }

    // Phase 2: execute writes.
    for (const item of preflight) {
      const { entry } = item;
      currentTargetRel = entry.targetRel;
      ensureDirTracked(dirname(entry.targetAbs), createdDirs);
      undo.push(item.undo);

      let backupAbs: string | null = null;
      if (entry.backup && item.hasExisting) {
        backupAbs = chooseBackupPath(entry.targetAbs);
        const oldContent = item.existingContent ?? "";
        writeFileAtomic(backupAbs, oldContent);
        backups.push(backupAbs);
        const backupMode = item.existingMode ?? entry.desiredMode;
        chmodSync(backupAbs, backupMode);
      }

      writeFileAtomic(entry.targetAbs, entry.content);
      chmodSync(entry.targetAbs, entry.desiredMode);
      written.push({
        targetRel: entry.targetRel,
        backupRel: backupAbs ? displayPath(backupAbs, opts.cwd) : null,
      });
    }

    invokeAfterWrite(opts, written);
    return { ok: true, written };
  } catch (err) {
    const failure = err as { code?: unknown; message?: unknown; file?: unknown };
    const code =
      typeof failure.code === "string" && failure.code.startsWith("migrate:")
        ? failure.code
        : MIGRATE_DIAG.writeError;
    const message = typeof failure.message === "string" ? failure.message : String(err);
    const file = typeof failure.file === "string" ? failure.file : currentTargetRel;
    rollback(undo, backups, createdDirs);
    return {
      ok: false,
      written: [],
      error: {
        code,
        message,
        ...(file !== undefined ? { file } : {}),
      },
      ...(currentTargetRel !== undefined ? { failedTargetRel: currentTargetRel } : {}),
    };
  }
}

function invokeAfterWrite(
  opts: { afterWrite?: (written: Array<{ target: string; backup: string | null }>) => void },
  written: Array<{ targetRel: string; backupRel: string | null }>,
): void {
  if (!opts.afterWrite) return;
  try {
    opts.afterWrite(written.map((w) => ({ target: w.targetRel, backup: w.backupRel })));
  } catch (err) {
    const wrapped = err instanceof Error ? err : new Error(String(err));
    const existingCode = (wrapped as unknown as { code?: unknown }).code;
    const code =
      typeof existingCode === "string" && existingCode.startsWith("migrate:")
        ? existingCode
        : MIGRATE_DIAG.postWriteFailure;
    throw Object.assign(wrapped, { code });
  }
}

/** Preserve source mode for new targets; existing target mode otherwise. */
export function desiredModeForWrite(
  sourceAbs: string,
  targetAbs: string,
  hasExistingTarget: boolean,
): number {
  try {
    if (hasExistingTarget) return statSync(targetAbs).mode & 0o777;
  } catch {
    // Fall back to source mode when the existing target cannot be stat'ed.
  }
  try {
    return statSync(sourceAbs).mode & 0o777;
  } catch {
    // Default file mode when source stats are unavailable.
    return 0o644;
  }
}

export function writePlanFileAtomic(pathAbs: string, content: string): void {
  const dir = dirname(pathAbs);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileAtomic(pathAbs, content);
}

export function readPlanFileText(pathAbs: string): string {
  return readFileSync(pathAbs, "utf8");
}

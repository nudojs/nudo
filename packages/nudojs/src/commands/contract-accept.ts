/**
 * `nudo contract --accept <draft...>` — promote reviewed draft sidecars
 * (`*.nudo.draft.js` / `*.nudo.draft.ts`) to formal sidecars.
 *
 * Contract:
 * - Only draft-named inputs inside the current workspace are accepted.
 * - Preview is the default (no disk writes); `--write` persists atomically.
 * - Drafts are validated before any write (`execNudoModule` + every export
 *   must be a contract constraint). Invalid drafts fail closed.
 * - An existing target is refused unless `--force`; `--force` never bypasses
 *   draft validation and never touches sources or `package.json`.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  execNudoModule,
  isNudoConstraint,
} from "@nudojs/core";
import { DIAG } from "@nudojs/core/internal";
import {
  normalizeRealPath,
  USAGE_ERROR_CODE,
  writeFileAtomic,
} from "@nudojs/service";
import { unifiedDiff } from "@nudojs/service/emit";
import { pathErrorEntry, relFromCwd, type PathError } from "./shared.ts";

export type ContractAcceptCliOpts = {
  write: boolean;
  dryRun: boolean;
  force: boolean;
  json: boolean;
};

type AcceptItemError = {
  code: string;
  message: string;
};

type ContractAcceptItem = {
  input: string;
  target: string;
  valid: boolean;
  changed: boolean;
  written: boolean;
  dryRun: boolean;
  requested: boolean;
  targetExists: boolean;
  wouldWrite: boolean;
  diff: string;
  refused?: "target-exists";
  errors?: AcceptItemError[];
};

const DRAFT_NAME_RE = /\.nudo\.draft\.(js|ts)$/;

function nearestPackageRoot(dir: string): string {
  let cur = normalizeRealPath(dir);
  const fsRoot = resolve("/");
  while (cur !== fsRoot) {
    if (existsSync(join(cur, "package.json"))) return cur;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return normalizeRealPath(dir);
}

function isInsideRoot(root: string, p: string): boolean {
  const rel = relative(root, normalizeRealPath(p));
  return !(rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel));
}

function isNodeModulesPath(p: string): boolean {
  const norm = p.replace(/\\/g, "/");
  return (
    norm === "node_modules" ||
    norm.startsWith("node_modules/") ||
    norm.includes("/node_modules/") ||
    norm.endsWith("/node_modules")
  );
}

function targetPathOfDraft(draftAbs: string): string | undefined {
  if (!DRAFT_NAME_RE.test(draftAbs)) return undefined;
  return draftAbs.replace(DRAFT_NAME_RE, ".nudo.$1");
}

/**
 * The draft header says "NOT a sidecar contract" and carries the machine
 * fingerprint; strip that leading draft-only block when promoting, keeping
 * the executable module and any per-export review comments.
 */
function promotedSourceOfDraft(source: string): string {
  const withoutBom = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  if (!withoutBom.startsWith("// @nudo:draft")) return withoutBom;
  const m = /^[ \t]*import\b/m.exec(withoutBom);
  return m ? withoutBom.slice(m.index) : withoutBom;
}

function validateDraftSource(
  source: string,
  draftAbs: string,
): { ok: true } | { ok: false; message: string } {
  if (source.replace(/^\uFEFF/, "").trim() === "") {
    return { ok: false, message: "draft is empty" };
  }
  let exports: Record<string, unknown>;
  try {
    exports = execNudoModule(source, { fromFile: draftAbs });
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
  const keys = Object.keys(exports);
  if (keys.length === 0) {
    return { ok: false, message: "draft exports no contract bindings" };
  }
  for (const key of keys) {
    const value = exports[key];
    if (isNudoConstraint(value)) continue;
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      const members = Object.values(value as Record<string, unknown>);
      if (members.length > 0 && members.every((m) => isNudoConstraint(m))) continue;
    }
    return { ok: false, message: `export "${key}" is not a contract constraint` };
  }
  return { ok: true };
}

export async function runContractAccept(
  paths: readonly string[],
  opts: ContractAcceptCliOpts,
): Promise<void> {
  const relOf = (p: string): string => relFromCwd(p) || p;
  const workspaceRoot = nearestPackageRoot(process.cwd());
  const requested = opts.write === true;
  const dryRun = !requested || opts.dryRun === true;
  const pathErrors: PathError[] = [];
  const targetErrors: PathError[] = [];
  const items: ContractAcceptItem[] = [];
  const promotedByItem = new Map<ContractAcceptItem, string>();

  const addPathError = (error: PathError, isTargetGate = true): void => {
    pathErrors.push(error);
    if (isTargetGate) targetErrors.push(error);
  };

  if (paths.length === 0) {
    const message =
      "Usage error: `nudo contract --accept` needs at least one draft file (*.nudo.draft.js / *.nudo.draft.ts).";
    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            ok: false,
            dryRun,
            force: opts.force === true,
            items: [],
            pathErrors: [
              pathErrorEntry({
                path: "",
                code: USAGE_ERROR_CODE,
                message,
                suggestion:
                  "pass draft files generated by `nudo contract --from-dts --write` or `nudo-migrate --contracts`",
              }),
            ],
          },
          null,
          2,
        ),
      );
    } else {
      console.error(message);
    }
    process.exitCode = 1;
    return;
  }

  for (const input of paths) {
    const draftAbs = resolve(input);
    const draftRel = relOf(draftAbs);
    let st;
    try {
      st = statSync(draftAbs, { throwIfNoEntry: false });
    } catch (err) {
      addPathError({
        path: draftRel,
        code: DIAG.pathIo,
        message: `error: cannot access ${draftRel}: ${(err as Error).message}`,
        suggestion: "check permissions and retry",
      });
      continue;
    }
    if (!st) {
      addPathError({
        path: draftRel,
        code: DIAG.pathNotFound,
        message: `path not found for --accept: ${draftRel}`,
        suggestion:
          "check the path; pass an existing *.nudo.draft.js / *.nudo.draft.ts draft file",
      });
      continue;
    }
    if (!st.isFile()) {
      addPathError({
        path: draftRel,
        code: DIAG.pathNotTarget,
        message: `Not a draft file (need *.nudo.draft.js or *.nudo.draft.ts): ${draftRel}`,
        suggestion: "pass one or more draft files, not directories",
      });
      continue;
    }
    const targetAbs = targetPathOfDraft(draftAbs);
    if (targetAbs === undefined) {
      addPathError({
        path: draftRel,
        code: DIAG.pathNotTarget,
        message: `Not a draft sidecar (need *.nudo.draft.js or *.nudo.draft.ts): ${draftRel}`,
        suggestion:
          "pass a draft generated by `nudo contract --from-dts --write` or `nudo-migrate --contracts`",
      });
      continue;
    }
    if (isNodeModulesPath(draftAbs) || isNodeModulesPath(targetAbs)) {
      addPathError({
        path: draftRel,
        code: DIAG.pathNotTarget,
        message: `draft inside node_modules is refused: ${draftRel}`,
        suggestion: "move the draft and target outside node_modules",
      });
      continue;
    }
    if (!isInsideRoot(workspaceRoot, draftAbs) || !isInsideRoot(workspaceRoot, targetAbs)) {
      addPathError({
        path: draftRel,
        code: DIAG.pathNotTarget,
        message: `draft is outside workspace root '${workspaceRoot}': ${draftRel}`,
        suggestion: "run from the workspace/package root containing the draft",
      });
      continue;
    }

    const targetRel = relOf(targetAbs);
    let source: string;
    try {
      source = readFileSync(draftAbs, "utf-8");
    } catch (err) {
      addPathError({
        path: draftRel,
        code: DIAG.pathIo,
        message: `error: cannot read draft ${draftRel}: ${(err as Error).message}`,
        suggestion: "check permissions and retry",
      });
      continue;
    }

    let targetExists = false;
    let targetIsDir = false;
    try {
      targetExists = existsSync(targetAbs);
      if (targetExists) targetIsDir = statSync(targetAbs).isDirectory();
    } catch (err) {
      addPathError({
        path: targetRel,
        code: DIAG.pathIo,
        message: `error: cannot access target ${targetRel}: ${(err as Error).message}`,
        suggestion: "check permissions and retry",
      });
      continue;
    }
    if (targetIsDir) {
      addPathError({
        path: targetRel,
        code: DIAG.pathNotTarget,
        message: `target path is a directory: ${targetRel}`,
        suggestion: "remove the directory or accept a draft with a different name",
      });
      continue;
    }

    const errors: AcceptItemError[] = [];
    const validationSource = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
    const validation = validateDraftSource(validationSource, draftAbs);
    if (!validation.ok) {
      errors.push({
        code: DIAG.contractLoad,
        message: `invalid draft ${draftRel}: ${validation.message}`,
      });
    }
    const promoted = promotedSourceOfDraft(source);
    let prevTarget = "";
    if (targetExists) {
      try {
        prevTarget = readFileSync(targetAbs, "utf-8");
      } catch (err) {
        addPathError({
          path: targetRel,
          code: DIAG.pathIo,
          message: `error: cannot read existing target ${targetRel}: ${(err as Error).message}`,
          suggestion: "check permissions and retry",
        });
        continue;
      }
    }
    const changed = prevTarget !== promoted;
    const diff = unifiedDiff(prevTarget, promoted, targetRel);
    const targetRefused = requested && targetExists && changed && opts.force !== true;
    if (targetRefused) {
      errors.push({
        code: DIAG.pathIo,
        message: `target already exists: ${targetRel} — refusing to overwrite (pass --force to overwrite)`,
      });
    }
    const item: ContractAcceptItem = {
      input: draftRel,
      target: targetRel,
      valid: validation.ok,
      changed,
      written: false,
      dryRun,
      requested,
      targetExists,
      wouldWrite:
        validation.ok &&
        changed &&
        !(targetExists && opts.force !== true),
      diff,
      ...(targetRefused ? { refused: "target-exists" as const } : {}),
      ...(errors.length > 0 ? { errors } : {}),
    };
    items.push(item);
    promotedByItem.set(item, promoted);
  }

  const preflightBlocked =
    pathErrors.length > 0 ||
    items.some(
      (item) =>
        !item.valid ||
        (requested && item.refused === "target-exists"),
    );

  if (requested && !opts.dryRun && !preflightBlocked) {
    for (const item of items) {
      if (!item.changed) continue;
      const targetAbs = targetPathOfDraft(resolve(item.input))!;
      const promoted = promotedByItem.get(item)!;
      try {
        writeFileAtomic(targetAbs, promoted);
        item.written = true;
      } catch (err) {
        item.errors = [
          ...(item.errors ?? []),
          {
            code: DIAG.pathIo,
            message: `error: cannot write target ${item.target}: ${(err as Error).message}`,
          },
        ];
      }
    }
  }

  const ok =
    pathErrors.length === 0 &&
    items.every((item) => item.valid && item.errors === undefined);
  if (!ok) process.exitCode = 1;

  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          ok,
          dryRun,
          force: opts.force === true,
          items,
          ...(pathErrors.length > 0
            ? { pathErrors: pathErrors.map(pathErrorEntry) }
            : {}),
          ...(targetErrors.length > 0
            ? { targetErrors: targetErrors.map(pathErrorEntry) }
            : {}),
        },
        null,
        2,
      ),
    );
    return;
  }

  for (const error of pathErrors) {
    console.error(`Error: ${error.message}`);
    if (error.suggestion !== "") console.error(`fix:  ${error.suggestion}`);
  }
  for (const item of items) {
    for (const error of item.errors ?? []) console.error(`error: ${error.message}`);
    if (!item.valid) continue;
    if (requested && opts.dryRun) {
      if (item.changed && item.diff !== "") {
        console.log(`[dry-run] would write ${item.target}`);
        console.log(item.diff);
      } else if (!item.changed) {
        console.log(`${item.target}: unchanged`);
      }
      continue;
    }
    if (!requested) {
      const status = !item.targetExists
        ? "new file"
        : item.changed
          ? "changed"
          : "unchanged";
      console.log(`[preview] ${item.input} -> ${item.target}  (${status})`);
      if (item.changed && item.diff !== "") console.log(item.diff);
      continue;
    }
    if (item.written) {
      console.log(`wrote  ${item.target}  (from ${item.input})`);
    } else if (!item.changed) {
      console.log(`${item.target}: unchanged`);
    }
  }
}

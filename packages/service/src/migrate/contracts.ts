/**
 * Contract draft/publish workflow suggestions for `nudo-migrate --contracts`.
 *
 * Advisory only: builds the post-migration contract lap (template hints,
 * per-target draft/lint/emit/coverage/api-hash commands, `.d.ts` preflight via
 * `nudo contract --from-dts`, and suggested manifest entries) without ever
 * editing `package.json`. Draft sidecars written by the CLI
 * (`apply --write --contracts`) remain reviewable `*.nudo.draft.js` files and
 * are never promoted to ambient `*.nudo.js` contracts.
 */
import { existsSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { findProjectConfig } from "../evaluator/config.ts";
import type {
  MigrateApplyResult,
  MigrateContractDraftResult,
  MigrateContractFromDtsStep,
  MigrateContractStep,
  MigrateContractWorkflow,
  MigrateFilePlan,
} from "./types.ts";

function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}

/** Shell-safe argument rendering (same single-quote escape discipline as nudo CLI actions). */
export function shellArg(arg: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`;
}

/** JS output → sidecar/draft names matching core `sidecarPathOf` (`*.nudo.js`). */
function sidecarNamesForTarget(target: string): { sidecar: string; draft: string } {
  const base = target.endsWith(".mjs")
    ? target.slice(0, -4)
    : target.endsWith(".js")
      ? target.slice(0, -3)
      : target;
  const sidecar = `${base}.nudo.js`;
  return { sidecar, draft: `${base}.nudo.draft.js` };
}

/** Suggested package.json#nudo.contracts subpath for a target path. */
function subpathForTarget(target: string): string {
  let rel = toPosix(target).replace(/^\.\//, "");
  for (const dir of ["dist/", "build/", "lib/"]) {
    if (rel.startsWith(dir)) {
      rel = rel.slice(dir.length);
      break;
    }
  }
  const withoutExt = rel.replace(/\.[cm]?jsx?$/i, "");
  if (basename(withoutExt) === "index") {
    const dir = withoutExt.slice(0, withoutExt.length - "index".length).replace(/\/$/, "");
    return dir === "" ? "." : `./${dir}`;
  }
  return `./${withoutExt}`;
}

/** Declaration sibling candidates for a TS source/target (`foo.ts` → `foo.d.ts`). */
function declarationCandidates(path: string): string[] {
  const out: string[] = [];
  if (/\.mts$/i.test(path)) out.push(path.replace(/\.mts$/i, ".d.mts"));
  else if (/\.cts$/i.test(path)) out.push(path.replace(/\.cts$/i, ".d.cts"));
  else if (/\.tsx?$/i.test(path)) out.push(path.replace(/\.tsx?$/i, ".d.ts"));
  else if (/\.[cm]?jsx?$/i.test(path)) out.push(path.replace(/\.[cm]?jsx?$/i, ".d.ts"));
  return out;
}

/**
 * Build the advisory contract workflow for the given planned/applied files.
 * Deterministic ordering follows the plan file order.
 */
export function buildContractWorkflow(
  files: readonly MigrateFilePlan[],
  cwd: string,
): MigrateContractWorkflow {
  const steps: MigrateContractStep[] = [];
  const fromDts: MigrateContractFromDtsStep[] = [];
  const seenDecl = new Set<string>();
  for (const file of files) {
    if (file.target === null || file.action === "reject") continue;
    if (!/\.[cm]?jsx?$/i.test(file.target)) continue;
    const { sidecar, draft } = sidecarNamesForTarget(file.target);
    const targetQ = shellArg(file.target);
    const sidecarQ = shellArg(sidecar);
    steps.push({
      source: file.source,
      target: file.target,
      sidecar,
      draft,
      subpath: subpathForTarget(file.target),
      commands: {
        draft: `nudo contract --draft ${targetQ} --write`,
        lint: `nudo contract --lint ${targetQ}`,
        emit: `nudo contract --emit ${targetQ} --all`,
        coverage: `nudo contract --coverage ${targetQ} --min-coverage 80`,
        apiHash: `nudo contract --api-hash ${sidecarQ}`,
      },
    });
    // `.d.ts` preflight: sibling declarations next to the source and next to
    // the output (dist/foo.d.ts) seed `nudo contract --from-dts` drafts.
    const candidates = [
      ...declarationCandidates(file.source),
      ...declarationCandidates(file.target),
    ].filter((p) => /\.d\.[cm]?ts$/i.test(p));
    for (const decl of candidates) {
      if (!existsSync(resolve(cwd, decl))) continue;
      const key = `${decl}\u0000${file.target}`;
      if (seenDecl.has(key)) continue;
      seenDecl.add(key);
      fromDts.push({
        declaration: decl,
        target: file.target,
        command: `nudo contract --from-dts ${shellArg(decl)} --write`,
      });
    }
  }

  const contracts: Record<string, string> = {};
  for (const step of steps) contracts[step.subpath] = step.sidecar;
  const targets = steps.map((s) => shellArg(s.target));
  const sidecars = steps.map((s) => shellArg(s.sidecar));
  const publishCommands: string[] = [];
  if (targets.length > 0) {
    publishCommands.push(`nudo contract --lint ${targets.join(" ")}`);
    publishCommands.push(`nudo contract --coverage ${targets.join(" ")} --min-coverage 80`);
  }
  if (sidecars.length > 0) {
    publishCommands.push(`nudo contract --api-hash ${sidecars.join(" ")}`);
  }
  return {
    templates: ["fn", "package"],
    steps,
    fromDts,
    publish: {
      contracts,
      contractApiHashesNote:
        "run the apiHash command for each published sidecar and add the result under package.json#nudo.contractApiHashes keyed by subpath",
      commands: publishCommands,
      notes: [
        "migrate never edits package.json: add the suggested nudo.contracts / contractApiHashes entries by hand",
        "review generated *.nudo.draft.js drafts, then copy accepted bindings into the formal *.nudo.js sidecar",
        "run `nudo contract --from-dts <file.d.ts> --write` when legacy declaration files still exist",
      ],
    },
  };
}

/**
 * Generate reviewable `*.nudo.draft.js` sidecars for written migration targets
 * (CLI `apply --write --contracts`). Never promotes drafts to `*.nudo.js` and
 * never touches package.json. Failures are recorded per target.
 */
export async function draftMigrationContracts(
  result: MigrateApplyResult,
  cwd: string,
): Promise<MigrateContractDraftResult[]> {
  const outcomes: MigrateContractDraftResult[] = [];
  const workflow = result.contracts;
  if (!workflow) return outcomes;
  const eligible = new Set(
    result.files
      .filter((f) => (f.status === "written" || f.status === "unchanged") && f.target !== null)
      .map((f) => f.target!),
  );
  const { draftContract, writeContractDraft } = await import("../emit/contract-draft.ts");
  for (const step of workflow.steps) {
    if (!eligible.has(step.target)) continue;
    const abs = resolve(cwd, step.target);
    if (!existsSync(abs)) continue;
    try {
      const draft = await draftContract(abs);
      const projectRoot = findProjectConfig(dirname(abs))?.projectDir;
      const write = writeContractDraft(abs, draft.draftSource, {
        entries: draft.entries,
        ...(projectRoot !== undefined ? { projectDir: projectRoot } : {}),
      });
      if (write.skipped === "hand-edited") {
        outcomes.push({
          target: step.target,
          draft: step.draft,
          status: "skipped",
          error: "draft exists and was hand-edited; left untouched",
        });
      } else if (write.written) {
        outcomes.push({ target: step.target, draft: step.draft, status: "written" });
      } else if (!write.changed) {
        outcomes.push({ target: step.target, draft: step.draft, status: "unchanged" });
      } else {
        outcomes.push({
          target: step.target,
          draft: step.draft,
          status: "skipped",
          error: "no writeable exports in the draft",
        });
      }
    } catch (err) {
      outcomes.push({
        target: step.target,
        draft: step.draft,
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return outcomes;
}

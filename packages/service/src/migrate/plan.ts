import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "@nudojs/parser";
import { isNudoTargetPathWithToolchain } from "../target-path.ts";
import { unifiedDiff } from "../emit/case-emitter.ts";
import { buildContractWorkflow } from "./contracts.ts";
import { classifyFeatures } from "./features.ts";
import { ModuleExports, analyzeReexports } from "./reexports.ts";
import { rewriteSource } from "./rewrite.ts";
import { clearPackageFactsCache, scanMigrationTargets } from "./scan.ts";
import type { SpecifierTargetInfo } from "./specifiers.ts";
import {
  MIGRATE_APPLY_VERSION,
  MIGRATE_DIAG,
  MIGRATE_PLAN_VERSION,
  MIGRATE_TOOL_NAME,
  type ApplyOptions,
  type MigrateAction,
  type MigrateApplyResult,
  type MigrateDiagnostic,
  type MigrateFileApplyResult,
  type MigrateFilePlan,
  type MigrateFileWriteStatus,
  type MigratePathError,
  type MigratePlan,
  type MigratePlanOptionsRecord,
  type MigrateReexportOutcome,
  type MigrateTargetState,
  type PlanOptions,
  type MigratePlanSummary,
} from "./types.ts";
import {
  displayPath,
  errorDiagnostic,
  isJsxOnlyPath,
  isJsxPath,
  isTsSourcePath,
  isTsxPath,
  lineColOf,
  mappedTargetPath,
  resolveFromCwd,
  sha256,
  snapshotTarget,
  sourceExtOf,
  targetExtForSourceExt,
  type TargetSnapshot,
} from "./util.ts";
import { MIGRATE_TOOL_VERSION } from "./version.ts";
import {
  buildTargetContent,
  desiredModeForWrite,
  markerSourceRel,
  parseMigrateMarker,
  readPlanFileText,
  writeMigrationFiles,
  type WriteFileEntry,
} from "./write.ts";
import {
  runVerificationTargets,
  skippedVerification,
  validateApplyVerifyOptions,
} from "./verify.ts";
import type { MigrateVerificationResult, VerifyOptions } from "./types.ts";

type PreparedFile = {
  sourceAbs: string;
  sourceRel: string;
  targetAbs: string | null;
  targetRel: string | null;
  action: MigrateAction;
  reason?: string;
  diagnostics: MigrateDiagnostic[];
  sourceSha256: string | null;
  targetSha256: string | null;
  outputSha256: string | null;
  targetState: MigrateTargetState;
  targetExists: boolean;
  specifiers: Record<string, string>;
  typeOnlyReExports: MigrateReexportOutcome[];
  diff?: string;
  targetContentBefore: string | null;
  generatedFinal: string | null;
  needsWrite: boolean;
  backup: boolean;
};

type PlanComputation = {
  plan: MigratePlan;
  entries: PreparedFile[];
};

function firstErrorCode(diagnostics: readonly MigrateDiagnostic[]): string {
  return diagnostics.find((d) => d.severity === "error")?.code ?? "migrate:blocked";
}

function makeSummary(
  files: readonly MigrateFilePlan[],
  topDiagnostics: readonly MigrateDiagnostic[],
  pathErrors: readonly MigratePathError[],
): MigratePlanSummary {
  let rewrite = 0;
  let skip = 0;
  let reject = 0;
  for (const f of files) {
    if (f.action === "rewrite") rewrite++;
    else if (f.action === "skip") skip++;
    else reject++;
  }
  let errors = pathErrors.length;
  let warnings = 0;
  const countDiags = (diags: readonly MigrateDiagnostic[]): void => {
    for (const d of diags) {
      if (d.severity === "error") errors++;
      else if (d.severity === "warning") warnings++;
    }
  };
  for (const f of files) countDiags(f.diagnostics);
  countDiags(topDiagnostics);
  return { targets: files.length, rewrite, skip, reject, errors, warnings };
}

function evaluateTargetState(
  snapshot: TargetSnapshot,
  sourceSha256: string | null,
  expectedMarkerSource: string | null,
  finalContent: string | null,
): MigrateTargetState {
  if (!snapshot.exists) return "absent";
  if (snapshot.symlink) return "symlink";
  if (snapshot.isDirectory || !snapshot.isFile) return "not-regular";
  if (snapshot.content === null) return "error";
  const marker = parseMigrateMarker(snapshot.content);
  if (!marker) return "user-owned";
  if (
    sourceSha256 === null ||
    marker.sourceSha256 !== sourceSha256 ||
    expectedMarkerSource === null ||
    marker.generatedFrom !== expectedMarkerSource
  ) {
    return "generated-stale";
  }
  if (finalContent === null) return "generated-clean";
  return snapshot.content === finalContent ? "generated-clean" : "generated-modified";
}

type ConflictDecision = {
  allowed: boolean;
  backup: boolean;
  diagnostic?: MigrateDiagnostic;
};

function resolveConflict(
  state: MigrateTargetState,
  opts: { backup?: boolean; force?: boolean },
  fileRel: string,
): ConflictDecision {
  const backup = opts.backup === true;
  const force = opts.force === true;
  const allowOverwrite = backup || force;
  switch (state) {
    case "absent":
    case "generated-clean":
      return { allowed: true, backup: false };
    case "user-owned":
      if (allowOverwrite) return { allowed: true, backup };
      return {
        allowed: false,
        backup: false,
        diagnostic: errorDiagnostic(
          MIGRATE_DIAG.targetUserOwned,
          "Target exists without a migrate marker; refusing to overwrite handwritten output",
          {
            file: fileRel,
            suggestion: "use --backup to preserve the existing file, --force to overwrite it, or --out <dir>.",
          },
        ),
      };
    case "generated-modified":
      if (allowOverwrite) return { allowed: true, backup };
      return {
        allowed: false,
        backup: false,
        diagnostic: errorDiagnostic(
          MIGRATE_DIAG.targetModified,
          "Generated target was edited after migration; refusing to overwrite user changes",
          {
            file: fileRel,
            suggestion: "use --backup to preserve the edits, --force to overwrite, or review the target.",
          },
        ),
      };
    case "generated-stale":
      if (allowOverwrite) return { allowed: true, backup };
      return {
        allowed: false,
        backup: false,
        diagnostic: errorDiagnostic(
          MIGRATE_DIAG.targetStaleSource,
          "Target was generated from a different source version; refusing to regenerate without confirmation",
          {
            file: fileRel,
            suggestion: "use --backup or --force to regenerate from the current source.",
          },
        ),
      };
    case "symlink":
      if (force) return { allowed: true, backup };
      return {
        allowed: false,
        backup: false,
        diagnostic: errorDiagnostic(
          MIGRATE_DIAG.targetSymlink,
          "Target is a symbolic link; refusing to replace it",
          {
            file: fileRel,
            suggestion: "remove the symlink or pass --force to replace it with a regular file.",
          },
        ),
      };
    case "not-regular":
      return {
        allowed: false,
        backup: false,
        diagnostic: errorDiagnostic(
          MIGRATE_DIAG.targetNotFile,
          "Target path exists but is not a regular file",
          { file: fileRel, suggestion: "remove the directory/special file or choose another --out directory." },
        ),
      };
    case "error":
      return {
        allowed: false,
        backup: false,
        diagnostic: errorDiagnostic(
          MIGRATE_DIAG.ioError,
          "Cannot inspect existing target for write safety",
          { file: fileRel, suggestion: "check filesystem permissions and target path." },
        ),
      };
    default:
      return { allowed: true, backup };
  }
}

function filePlanFromPrepared(entry: PreparedFile): MigrateFilePlan {
  return {
    source: entry.sourceRel,
    target: entry.targetRel,
    action: entry.action,
    ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
    diagnostics: entry.diagnostics,
    sourceSha256: entry.sourceSha256,
    targetSha256: entry.targetSha256,
    outputSha256: entry.outputSha256,
    targetState: entry.targetState,
    targetExists: entry.targetExists,
    specifiers: entry.specifiers,
    typeOnlyReExports: entry.typeOnlyReExports,
    ...(entry.diff !== undefined ? { diff: entry.diff } : {}),
  };
}

function planOptionsRecord(opts: PlanOptions): MigratePlanOptionsRecord {
  return {
    allowConstEnum: opts.allowConstEnum === true,
    ...(opts.outDir !== undefined ? { outDir: opts.outDir } : {}),
    ...(opts.contracts === true ? { contracts: true } : {}),
  };
}

export function computePlan(paths: readonly string[], opts: PlanOptions = {}): PlanComputation {
  clearPackageFactsCache();
  const cwd = resolve(opts.cwd ?? process.cwd());
  const scan = scanMigrationTargets(paths, cwd);
  const topDiagnostics: MigrateDiagnostic[] = [...scan.diagnostics];
  const pathErrors: MigratePathError[] = [...scan.pathErrors];
  const exportsCache = new ModuleExports();
  const targetInfos = new Map<string, SpecifierTargetInfo>();
  const targetAbsBySource = new Map<string, string>();
  const targetRelBySource = new Map<string, string>();

  for (const sourceAbs of scan.targets) {
    const rewritable =
      isTsSourcePath(sourceAbs) ||
      (isTsxPath(sourceAbs) && isNudoTargetPathWithToolchain(sourceAbs));
    if (!rewritable) continue;
    const targetAbs = mappedTargetPath(sourceAbs, cwd, opts.outDir);
    targetAbsBySource.set(sourceAbs, targetAbs);
    targetRelBySource.set(sourceAbs, displayPath(targetAbs, cwd));
    targetInfos.set(sourceAbs, {
      targetAbs,
      targetRel: targetRelBySource.get(sourceAbs)!,
      targetExt: targetExtForSourceExt(sourceExtOf(sourceAbs) || ".ts"),
    });
  }

  const entries: PreparedFile[] = [];

  for (const sourceAbs of scan.targets) {
    const sourceRel = displayPath(sourceAbs, cwd);

    if (isJsxPath(sourceAbs)) {
      const hasToolchain = isNudoTargetPathWithToolchain(sourceAbs);
      const existingJsxInput = isJsxOnlyPath(sourceAbs);
      if (!hasToolchain || existingJsxInput) {
        let sourceSha: string | null = null;
        try {
          sourceSha = sha256(readFileSync(sourceAbs));
        } catch (err) {
          const d = errorDiagnostic(
            MIGRATE_DIAG.ioError,
            `Cannot read ${sourceRel}: ${err instanceof Error ? err.message : String(err)}`,
            { file: sourceRel, suggestion: "check filesystem permissions and retry." },
          );
          entries.push({
            sourceAbs,
            sourceRel,
            targetAbs: null,
            targetRel: null,
            action: "reject",
            reason: d.code,
            diagnostics: [d],
            sourceSha256: null,
            targetSha256: null,
            outputSha256: null,
            targetState: "absent",
            targetExists: false,
            specifiers: {},
            typeOnlyReExports: [],
            targetContentBefore: null,
            generatedFinal: null,
            needsWrite: false,
            backup: false,
          });
          continue;
        }
        if (!hasToolchain) {
          const d = errorDiagnostic(
            MIGRATE_DIAG.unsupportedJsx,
            `JSX source requires a supported project toolchain: ${sourceRel}`,
            {
              file: sourceRel,
              suggestion:
                "add a Babel config or a Vite/esbuild/tsup/SWC project signal, or keep .tsx/.jsx files on the original build pipeline.",
            },
          );
          entries.push({
            sourceAbs,
            sourceRel,
            targetAbs: null,
            targetRel: null,
            action: "reject",
            reason: d.code,
            diagnostics: [d],
            sourceSha256: sourceSha,
            targetSha256: null,
            outputSha256: null,
            targetState: "absent",
            targetExists: false,
            specifiers: {},
            typeOnlyReExports: [],
            targetContentBefore: null,
            generatedFinal: null,
            needsWrite: false,
            backup: false,
          });
          continue;
        }
        // Existing `.jsx` is already JavaScript/JSX: leave it untouched so a
        // mixed `.tsx` + `.jsx` project can migrate its TypeScript sources.
        entries.push({
          sourceAbs,
          sourceRel,
          targetAbs: null,
          targetRel: null,
          action: "skip",
          reason: "already-jsx",
          diagnostics: [],
          sourceSha256: sourceSha,
          targetSha256: null,
          outputSha256: null,
          targetState: "absent",
          targetExists: false,
          specifiers: {},
          typeOnlyReExports: [],
          targetContentBefore: null,
          generatedFinal: null,
          needsWrite: false,
          backup: false,
        });
        continue;
      }
      // Toolchain-backed `.tsx` continues through the rewrite pipeline below.
    }

    const targetAbs = targetAbsBySource.get(sourceAbs) ?? mappedTargetPath(sourceAbs, cwd, opts.outDir);
    const targetRel = targetRelBySource.get(sourceAbs) ?? displayPath(targetAbs, cwd);
    let source: string;
    let sourceSha: string;
    try {
      const raw = readFileSync(sourceAbs);
      source = raw.toString("utf8");
      sourceSha = sha256(raw);
    } catch (err) {
      const diagnostics: MigrateDiagnostic[] = [
        errorDiagnostic(
          MIGRATE_DIAG.ioError,
          `Cannot read source ${sourceRel}: ${err instanceof Error ? err.message : String(err)}`,
          { file: sourceRel, suggestion: "check filesystem permissions and retry." },
        ),
      ];
      const snapshot = snapshotTarget(targetAbs);
      if (snapshot.error) {
        diagnostics.push(
          errorDiagnostic(MIGRATE_DIAG.ioError, `Cannot inspect target ${targetRel}: ${snapshot.error}`, {
            file: targetRel,
          }),
        );
      }
      entries.push({
        sourceAbs,
        sourceRel,
        targetAbs,
        targetRel,
        action: "reject",
        reason: MIGRATE_DIAG.ioError,
        diagnostics,
        sourceSha256: null,
        targetSha256: snapshot.snapshot.sha256,
        outputSha256: null,
        targetState: snapshot.error
          ? "error"
          : evaluateTargetState(snapshot.snapshot, null, markerSourceRel(sourceAbs, targetAbs), null),
        targetExists: snapshot.snapshot.exists,
        specifiers: {},
        typeOnlyReExports: [],
        targetContentBefore: snapshot.snapshot.content,
        generatedFinal: null,
        needsWrite: false,
        backup: false,
      });
      continue;
    }

    const targetSnapshot = snapshotTarget(targetAbs);
    const snapshot = targetSnapshot.snapshot;
    const baseDiagnostics: MigrateDiagnostic[] = [];
    if (targetSnapshot.error) {
      baseDiagnostics.push(
        errorDiagnostic(MIGRATE_DIAG.ioError, `Cannot inspect target ${targetRel}: ${targetSnapshot.error}`, {
          file: targetRel,
          suggestion: "check filesystem permissions on the target path.",
        }),
      );
    }
    const expectedMarkerSource = markerSourceRel(sourceAbs, targetAbs);

    let ast: Record<string, unknown>;
    try {
      ast = parse(source, { keepTs: true, filename: sourceAbs }) as unknown as Record<string, unknown>;
    } catch (err) {
      const loc = (err as { loc?: { line?: number; column?: number } }).loc;
      const diagnostics: MigrateDiagnostic[] = [
        errorDiagnostic(
          MIGRATE_DIAG.parseError,
          `Cannot parse TypeScript source: ${err instanceof Error ? err.message : String(err)}`,
          {
            file: sourceRel,
            ...lineColOf({ loc: loc ? { start: loc } : null }),
            suggestion: "fix the syntax error (or keep this file on the original TypeScript build).",
          },
        ),
        ...baseDiagnostics,
      ];
      entries.push({
        sourceAbs,
        sourceRel,
        targetAbs,
        targetRel,
        action: "reject",
        reason: MIGRATE_DIAG.parseError,
        diagnostics,
        sourceSha256: sourceSha,
        targetSha256: snapshot.sha256,
        outputSha256: null,
        targetState: targetSnapshot.error
          ? "error"
          : evaluateTargetState(snapshot, sourceSha, expectedMarkerSource, null),
        targetExists: snapshot.exists,
        specifiers: {},
        typeOnlyReExports: [],
        targetContentBefore: snapshot.content,
        generatedFinal: null,
        needsWrite: false,
        backup: false,
      });
      continue;
    }

    const features = classifyFeatures(ast, source, sourceRel, {
      allowConstEnum: opts.allowConstEnum === true,
      allowJsx: isJsxOnlyPath(targetAbs),
    });
    const reexportAnalysis = analyzeReexports(ast, sourceAbs, sourceRel, exportsCache);
    const diagnostics: MigrateDiagnostic[] = [
      ...features.diagnostics,
      ...reexportAnalysis.diagnostics,
      ...baseDiagnostics,
    ];

    const preliminaryState = evaluateTargetState(snapshot, sourceSha, expectedMarkerSource, null);
    const baseFields = {
      sourceAbs,
      sourceRel,
      targetAbs,
      targetRel,
      sourceSha256: sourceSha,
      targetSha256: snapshot.sha256,
      targetState: preliminaryState,
      targetExists: snapshot.exists,
      typeOnlyReExports: reexportAnalysis.outcomes,
      targetContentBefore: snapshot.content,
    };

    if (features.blocking || reexportAnalysis.blocked || diagnostics.some((d) => d.severity === "error")) {
      entries.push({
        ...baseFields,
        action: "reject",
        reason: firstErrorCode(diagnostics),
        diagnostics,
        outputSha256: null,
        specifiers: {},
        generatedFinal: null,
        needsWrite: false,
        backup: false,
      });
      continue;
    }

    const rewrite = rewriteSource({
      source,
      sourceAbs,
      fileRel: sourceRel,
      targetAbs,
      targets: targetInfos,
      exportsCache,
    });
    diagnostics.push(...rewrite.diagnostics);
    if (!rewrite.ok || diagnostics.some((d) => d.severity === "error")) {
      entries.push({
        ...baseFields,
        action: "reject",
        reason: firstErrorCode(diagnostics),
        diagnostics,
        outputSha256: null,
        specifiers: rewrite.specifiers,
        generatedFinal: null,
        needsWrite: false,
        backup: false,
      });
      continue;
    }

    const generatedFinal = buildTargetContent(
      rewrite.generatedBody,
      sourceAbs,
      targetAbs,
      sourceSha,
    );
    const outputSha = sha256(generatedFinal);
    const targetState = evaluateTargetState(snapshot, sourceSha, expectedMarkerSource, generatedFinal);
    const conflict = resolveConflict(targetState, opts, targetRel);
    if (!conflict.allowed) {
      if (conflict.diagnostic) diagnostics.push(conflict.diagnostic);
      entries.push({
        ...baseFields,
        action: "reject",
        reason: firstErrorCode(diagnostics),
        diagnostics,
        outputSha256: outputSha,
        specifiers: rewrite.specifiers,
        generatedFinal,
        targetState,
        needsWrite: false,
        backup: false,
      });
      continue;
    }

    const needsWrite = targetState !== "generated-clean";
    const action: MigrateAction = needsWrite ? "rewrite" : "skip";
    const diff =
      opts.diff === true
        ? needsWrite
          ? unifiedDiff(snapshot.content ?? "", generatedFinal, targetRel)
          : ""
        : undefined;
    entries.push({
      ...baseFields,
      action,
      ...(action === "skip" ? { reason: "unchanged" } : {}),
      diagnostics,
      outputSha256: outputSha,
      specifiers: rewrite.specifiers,
      generatedFinal,
      targetState,
      needsWrite,
      backup: conflict.backup && snapshot.exists,
      ...(diff !== undefined ? { diff } : {}),
    });
  }

  const files = entries.map(filePlanFromPrepared);
  const summary = makeSummary(files, topDiagnostics, pathErrors);
  const plan: MigratePlan = {
    kind: "nudo-migrate-plan",
    version: MIGRATE_PLAN_VERSION,
    tool: MIGRATE_TOOL_NAME,
    toolVersion: MIGRATE_TOOL_VERSION,
    ok: summary.errors === 0,
    root: cwd,
    options: planOptionsRecord(opts),
    summary,
    files,
    diagnostics: topDiagnostics,
    pathErrors,
    ...(opts.contracts === true ? { contracts: buildContractWorkflow(files, cwd) } : {}),
  };
  return { plan, entries };
}

export function planMigration(paths: readonly string[], opts: PlanOptions = {}): MigratePlan {
  return computePlan(paths, opts).plan;
}

function fileApplyFromPrepared(
  entry: PreparedFile,
  status: MigrateFileWriteStatus,
  backupPath: string | null,
): MigrateFileApplyResult {
  return {
    ...filePlanFromPrepared(entry),
    status,
    backupPath,
    written: status === "written",
  };
}

function applyOptionsRecord(opts: ApplyOptions): MigrateApplyResult["options"] {
  return {
    allowConstEnum: opts.allowConstEnum === true,
    ...(opts.outDir !== undefined ? { outDir: opts.outDir } : {}),
    write: opts.write === true,
    backup: opts.backup === true,
    force: opts.force === true,
    verify: opts.verify !== false,
    tests: opts.tests === true,
    ...(opts.dtsDir !== undefined ? { dtsDir: opts.dtsDir } : {}),
    ...(opts.baseline !== undefined ? { baseline: opts.baseline } : {}),
    ...(opts.contracts === true ? { contracts: true } : {}),
  };
}

function verificationOptionsFromApply(opts: ApplyOptions, cwd: string): VerifyOptions {
  return {
    cwd,
    ...(opts.tests === true ? { tests: true } : {}),
    ...(opts.dtsDir !== undefined ? { dtsDir: opts.dtsDir } : {}),
    ...(opts.baseline !== undefined ? { baseline: opts.baseline } : {}),
    ...(opts.nudoBin !== undefined ? { nudoBin: opts.nudoBin } : {}),
  };
}

function buildApplyResult(args: {
  ok: boolean;
  mode: "write" | "dry-run";
  cwd: string;
  opts: ApplyOptions;
  files: MigrateFileApplyResult[];
  verification: MigrateVerificationResult;
  diagnostics: MigrateDiagnostic[];
  pathErrors: MigratePathError[];
}): MigrateApplyResult {
  const filePlans: MigrateFilePlan[] = args.files.map((f) => {
    const base: MigrateFilePlan = {
      source: f.source,
      target: f.target,
      action: f.action,
      ...(f.reason !== undefined ? { reason: f.reason } : {}),
      diagnostics: f.diagnostics,
      sourceSha256: f.sourceSha256,
      targetSha256: f.targetSha256,
      outputSha256: f.outputSha256,
      targetState: f.targetState,
      targetExists: f.targetExists,
      specifiers: f.specifiers,
      typeOnlyReExports: f.typeOnlyReExports,
      ...(f.diff !== undefined ? { diff: f.diff } : {}),
    };
    return base;
  });
  const baseSummary = makeSummary(filePlans, args.diagnostics, args.pathErrors);
  const written = args.files.filter((f) => f.status === "written").length;
  const unchanged = args.files.filter((f) => f.status === "unchanged").length;
  const planned = args.files.filter((f) => f.status === "planned").length;
  const backedUp = args.files.filter((f) => f.backupPath !== null).length;
  const summary = {
    ...baseSummary,
    written,
    unchanged,
    planned,
    backedUp,
  };
  const errors = summary.errors;
  return {
    kind: "nudo-migrate-apply",
    version: MIGRATE_APPLY_VERSION,
    tool: MIGRATE_TOOL_NAME,
    toolVersion: MIGRATE_TOOL_VERSION,
    ok: args.ok && errors === 0 && args.pathErrors.length === 0,
    mode: args.mode,
    root: args.cwd,
    options: applyOptionsRecord(args.opts),
    summary,
    files: args.files,
    verification: args.verification,
    diagnostics: args.diagnostics,
    pathErrors: args.pathErrors,
    ...(args.opts.contracts === true
      ? { contracts: buildContractWorkflow(args.files, args.cwd) }
      : {}),
  };
}

function applyComputation(
  computed: PlanComputation,
  opts: ApplyOptions,
  cwd: string,
  extraTopDiagnostics: MigrateDiagnostic[] = [],
): MigrateApplyResult {
  const write = opts.write === true;
  const mode = write ? "write" : "dry-run";
  const topDiagnostics: MigrateDiagnostic[] = [...computed.plan.diagnostics, ...extraTopDiagnostics];
  const pathErrors = [...computed.plan.pathErrors];
  const hasBlocking = computed.plan.summary.errors > 0;
  const verifyRequested = write && opts.verify !== false;
  const verificationTargets = computed.entries
    .filter((entry) => entry.action !== "reject" && entry.targetAbs !== null)
    .map((entry) => entry.targetAbs!);
  const verifyOpts = verificationOptionsFromApply(opts, cwd);
  let verification: MigrateVerificationResult = skippedVerification(
    !write
      ? "dry-run"
      : opts.verify === false
        ? "--no-verify"
        : hasBlocking
          ? "blocked"
          : "not-run",
  );

  if (hasBlocking) {
    const files = computed.entries.map((entry) =>
      fileApplyFromPrepared(
        entry,
        entry.action === "skip" ? "unchanged" : "blocked",
        null,
      ),
    );
    return buildApplyResult({
      ok: false,
      mode,
      cwd,
      opts,
      files,
      verification,
      diagnostics: topDiagnostics,
      pathErrors,
    });
  }

  const pending: Array<{ entry: PreparedFile; fileIndex: number }> = [];
  const files: MigrateFileApplyResult[] = computed.entries.map((entry, fileIndex) => {
    if (entry.action === "skip") {
      return fileApplyFromPrepared(entry, "unchanged", null);
    }
    if (entry.action === "reject") {
      return fileApplyFromPrepared(entry, "blocked", null);
    }
    if (!write) {
      return fileApplyFromPrepared(entry, "planned", null);
    }
    if (entry.targetAbs === null) {
      return fileApplyFromPrepared(entry, "blocked", null);
    }
    pending.push({ entry, fileIndex });
    return fileApplyFromPrepared(entry, "planned", null);
  });

  if (write && pending.length > 0) {
    const writeEntries: WriteFileEntry[] = pending.map(({ entry }) => ({
      targetAbs: entry.targetAbs!,
      targetRel: entry.targetRel!,
      content: entry.generatedFinal!,
      desiredMode: desiredModeForWrite(entry.sourceAbs, entry.targetAbs!, entry.targetExists),
      backup: entry.backup,
    }));
    const tx = writeMigrationFiles(writeEntries, {
      cwd,
      ...(opts.afterWrite || verifyRequested
        ? {
            afterWrite: (written: Array<{ target: string; backup: string | null }>) => {
              if (opts.afterWrite) opts.afterWrite(written);
              if (!verifyRequested) return;
              const v = runVerificationTargets(verificationTargets, verifyOpts, cwd);
              verification = v;
              if (v.status === "failed") {
                const firstError = v.diagnostics.find((d) => d.severity === "error");
                const err = new Error(
                  firstError?.message ?? "post-write verification failed",
                ) as Error & { code?: string };
                err.code =
                  firstError?.code !== undefined && firstError.code.startsWith("migrate:")
                    ? firstError.code
                    : MIGRATE_DIAG.verifyFailed;
                throw err;
              }
            },
          }
        : {}),
    });
    if (!tx.ok) {
      const errMsg = tx.error?.message ?? "write transaction failed";
      const errCode = tx.error?.code ?? MIGRATE_DIAG.writeError;
      const failedFile = tx.error?.file ?? tx.failedTargetRel;
      const verificationFailed = verification.status === "failed";
      if (verification.status === "skipped" && verification.reason === "not-run") {
        verification = skippedVerification(verificationFailed ? "failed" : "write-failed");
      }
      topDiagnostics.push(
        errorDiagnostic(
          errCode,
          verificationFailed ? `${errMsg}; all writes were rolled back` : errMsg,
          {
            ...(failedFile !== undefined ? { file: failedFile } : {}),
            suggestion: verificationFailed
              ? "fix the verification issues and re-run, or pass --no-verify to skip post-write verification."
              : "the batch was rolled back; fix the filesystem issue and retry.",
          },
        ),
      );
      for (const { fileIndex } of pending) {
        const f = files[fileIndex]!;
        files[fileIndex] = {
          ...f,
          status: "failed",
          written: false,
          backupPath: null,
        };
      }
      return buildApplyResult({
        ok: false,
        mode,
        cwd,
        opts,
        files,
        verification,
        diagnostics: topDiagnostics,
        pathErrors,
      });
    }
    const byTarget = new Map(tx.written.map((w) => [w.targetRel, w.backupRel]));
    for (const { entry, fileIndex } of pending) {
      const backupPath = byTarget.get(entry.targetRel!) ?? null;
      files[fileIndex] = {
        ...files[fileIndex]!,
        status: "written",
        written: true,
        backupPath,
      };
    }
  }

  if (write && verifyRequested && pending.length === 0) {
    if (verificationTargets.length === 0) {
      verification = skippedVerification("no-targets");
    } else {
      const v = runVerificationTargets(verificationTargets, verifyOpts, cwd);
      verification = v;
      if (v.status === "failed") {
        const firstError = v.diagnostics.find((d) => d.severity === "error");
        const code =
          firstError?.code !== undefined && firstError.code.startsWith("migrate:")
            ? firstError.code
            : MIGRATE_DIAG.verifyFailed;
        topDiagnostics.push(
          errorDiagnostic(
            code,
            firstError?.message ?? "post-write verification failed",
            {
              suggestion:
                "fix the verification issues and re-run, or pass --no-verify to skip post-write verification.",
            },
          ),
        );
        return buildApplyResult({
          ok: false,
          mode,
          cwd,
          opts,
          files,
          verification,
          diagnostics: topDiagnostics,
          pathErrors,
        });
      }
    }
  }

  return buildApplyResult({
    ok: true,
    mode,
    cwd,
    opts,
    files,
    verification,
    diagnostics: topDiagnostics,
    pathErrors,
  });
}

export type LoadPlanResult =
  | { plan: MigratePlan; error?: undefined }
  | { plan?: undefined; error: MigrateDiagnostic };

export function loadPlanFile(planFilePath: string, cwd: string = process.cwd()): LoadPlanResult {
  const abs = resolveFromCwd(cwd, planFilePath);
  let text: string;
  try {
    text = readPlanFileText(abs);
  } catch (err) {
    return {
      error: errorDiagnostic(
        MIGRATE_DIAG.planInvalid,
        `Cannot read plan file ${planFilePath}: ${err instanceof Error ? err.message : String(err)}`,
        { file: displayPath(abs, cwd), suggestion: "check the plan file path and permissions." },
      ),
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return {
      error: errorDiagnostic(
        MIGRATE_DIAG.planInvalid,
        `Plan file is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
        { file: displayPath(abs, cwd), suggestion: "regenerate the plan with `nudo-migrate plan --out <file>`." },
      ),
    };
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    (parsed as { kind?: unknown }).kind !== "nudo-migrate-plan" ||
    (parsed as { version?: unknown }).version !== MIGRATE_PLAN_VERSION ||
    !Array.isArray((parsed as { files?: unknown }).files)
  ) {
    return {
      error: errorDiagnostic(
        MIGRATE_DIAG.planInvalid,
        "Plan file does not match the nudo-migrate-plan version 1 envelope",
        { file: displayPath(abs, cwd), suggestion: "regenerate the plan with `nudo-migrate plan --out <file>`." },
      ),
    };
  }
  const plan = parsed as MigratePlan;
  if (!plan.options || typeof plan.options !== "object") {
    plan.options = { allowConstEnum: false };
  }
  if (!Array.isArray(plan.diagnostics)) plan.diagnostics = [];
  if (!Array.isArray(plan.pathErrors)) plan.pathErrors = [];
  if (typeof plan.root !== "string") plan.root = resolve(cwd);
  return { plan };
}

function planFromFileToApplyFile(
  file: MigrateFilePlan,
  status: MigrateFileWriteStatus,
): MigrateFileApplyResult {
  return {
    ...file,
    status,
    backupPath: null,
    written: false,
  };
}

/**
 * Apply a migration. Accepts either explicit target paths (planned fresh with
 * options) or a previously generated `MigrationPlan` (source/target hashes are
 * re-validated and features are recomputed before writing). Without
 * `write: true` this is a dry-run and never touches disk.
 */
export function applyMigration(
  input: readonly string[] | MigratePlan,
  opts: ApplyOptions = {},
): MigrateApplyResult {
  const write = opts.write === true;
  const includeDiff = opts.diff ?? !write;
  const verifyOptionError = validateApplyVerifyOptions(opts);
  if (verifyOptionError !== null) {
    const cwdGuess = Array.isArray(input)
      ? resolve(opts.cwd ?? process.cwd())
      : resolve(
          opts.cwd ??
            (input && typeof input === "object" && typeof (input as MigratePlan).root === "string"
              ? (input as MigratePlan).root
              : process.cwd()),
        );
    return buildApplyResult({
      ok: false,
      mode: write ? "write" : "dry-run",
      cwd: cwdGuess,
      opts,
      files: [],
      verification: skippedVerification("verify-options"),
      diagnostics: [verifyOptionError],
      pathErrors: [],
    });
  }

  if (Array.isArray(input)) {
    const cwd = resolve(opts.cwd ?? process.cwd());
    const computed = computePlan(input, {
      ...opts,
      cwd,
      diff: includeDiff,
    });
    return applyComputation(computed, opts, cwd);
  }

  const plan = input as MigratePlan;
  if (!plan || plan.kind !== "nudo-migrate-plan" || plan.version !== MIGRATE_PLAN_VERSION || !Array.isArray(plan.files)) {
    const cwd = resolve(opts.cwd ?? process.cwd());
    return buildApplyResult({
      ok: false,
      mode: write ? "write" : "dry-run",
      cwd,
      opts,
      files: [],
      verification: skippedVerification("error"),
      diagnostics: [
        errorDiagnostic(
          MIGRATE_DIAG.planInvalid,
          "Plan object does not match the nudo-migrate-plan version 1 envelope",
          { suggestion: "regenerate the plan with `nudo-migrate plan --out <file>`." },
        ),
      ],
      pathErrors: [],
    });
  }

  const cwd = resolve(opts.cwd ?? (typeof plan.root === "string" ? plan.root : process.cwd()));
  const validationDiagnostics: MigrateDiagnostic[] = [];
  const usesOutOverride = opts.outDir !== undefined;

  // TOCTOU: source hashes from the plan must match current files.
  for (const file of plan.files) {
    if (file.sourceSha256 === null) continue;
    const sourceAbs = resolveFromCwd(cwd, file.source);
    let currentSha: string | null = null;
    let readError: string | null = null;
    try {
      currentSha = sha256(readFileSync(sourceAbs));
    } catch (err) {
      readError = err instanceof Error ? err.message : String(err);
    }
    if (readError !== null) {
      validationDiagnostics.push(
        errorDiagnostic(
          MIGRATE_DIAG.sourceChanged,
          `Source changed or vanished since the plan was created (${file.source}): ${readError}`,
          { file: file.source, suggestion: "re-run `nudo-migrate plan` and apply the fresh plan." },
        ),
      );
    } else if (currentSha !== file.sourceSha256) {
      validationDiagnostics.push(
        errorDiagnostic(
          MIGRATE_DIAG.sourceChanged,
          `Source content hash changed since the plan was created: ${file.source}`,
          { file: file.source, suggestion: "re-run `nudo-migrate plan` and apply the fresh plan." },
        ),
      );
    }
  }

  // TOCTOU: target hashes from the plan must match current files (unless
  // --out redirects targets to new paths).
  if (!usesOutOverride) {
    for (const file of plan.files) {
      if (file.target === null) continue;
      const targetAbs = resolveFromCwd(cwd, file.target);
      const snapshot = snapshotTarget(targetAbs);
      if (snapshot.snapshot.sha256 !== file.targetSha256) {
        const matchesPlannedOutput =
          typeof file.outputSha256 === "string" && snapshot.snapshot.sha256 === file.outputSha256;
        if (!matchesPlannedOutput && opts.force !== true) {
          validationDiagnostics.push(
            errorDiagnostic(
              MIGRATE_DIAG.targetChanged,
              `Target changed since the plan was created: ${file.target}`,
              {
                file: file.target,
                suggestion: "re-run `nudo-migrate plan`, or pass --force to override target conflicts.",
              },
            ),
          );
        }
      }
    }
  }

  if (validationDiagnostics.length > 0) {
    const files = plan.files.map((f) =>
      planFromFileToApplyFile(f, f.action === "skip" ? "unchanged" : "blocked"),
    );
    return buildApplyResult({
      ok: false,
      mode: write ? "write" : "dry-run",
      cwd,
      opts,
      files,
      verification: skippedVerification("blocked"),
      diagnostics: [...plan.diagnostics, ...validationDiagnostics],
      pathErrors: [...plan.pathErrors],
    });
  }

  const allowConstEnum =
    opts.allowConstEnum !== undefined ? opts.allowConstEnum : plan.options.allowConstEnum === true;
  const outDir = opts.outDir !== undefined ? opts.outDir : plan.options.outDir;
  const contracts = opts.contracts === true || plan.options.contracts === true;
  const effectiveOpts: ApplyOptions =
    contracts && opts.contracts !== true ? { ...opts, contracts: true } : opts;
  const recomputed = computePlan(
    plan.files.map((f) => f.source),
    {
      cwd,
      ...(outDir !== undefined ? { outDir } : {}),
      allowConstEnum,
      backup: opts.backup,
      force: opts.force,
      diff: includeDiff,
      ...(contracts ? { contracts: true } : {}),
    },
  );
  return applyComputation(recomputed, effectiveOpts, cwd);
}

export function applyErrorResult(
  diagnostic: MigrateDiagnostic,
  opts: ApplyOptions = {},
  cwd: string = opts.cwd ?? process.cwd(),
): MigrateApplyResult {
  return buildApplyResult({
    ok: false,
    mode: opts.write === true ? "write" : "dry-run",
    cwd: resolve(cwd),
    opts,
    files: [],
    verification: skippedVerification("error"),
    diagnostics: [diagnostic],
    pathErrors: [],
  });
}

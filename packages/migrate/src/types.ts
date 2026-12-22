/**
 * Public types and stable diagnostic codes for `@nudojs/migrate`.
 *
 * Migrate is an optional authoring/retirement tool (not an adoption
 * requirement): it mechanically erases TypeScript syntax using the public
 * `stripTypes` pass, rewrites relative specifiers, gates the emitted product as
 * strict JavaScript (or JSX for `.jsx` targets), and writes sibling/`--out`
 * targets with marker + backup safety. Toolchain-backed `.tsx` sources are
 * emitted as `.jsx` with JSX preserved; existing `.jsx` inputs are skipped.
 * Without a supported project toolchain, `.tsx`/`.jsx` are rejected. It
 * performs no type inference, no type checking, and never deletes
 * `.ts`/`.d.ts` sources or edits `package.json`.
 */

export const MIGRATE_PLAN_VERSION = 1 as const;
export const MIGRATE_APPLY_VERSION = 1 as const;
export const MIGRATE_VERIFY_VERSION = 1 as const;
export const MIGRATE_TOOL_NAME = "nudo-migrate";

/** Local diagnostic codes. Migrate deliberately does not import core/internal. */
export const MIGRATE_DIAG = {
  // Blocking feature/classification diagnostics
  unsupportedJsx: "migrate:unsupported-jsx",
  unsupportedDecorator: "migrate:unsupported-decorator",
  unsupportedAccessor: "migrate:unsupported-accessor",
  unsupportedNamespace: "migrate:unsupported-namespace",
  unsupportedImportEquals: "migrate:unsupported-import-equals",
  unsupportedExportEquals: "migrate:unsupported-export-equals",
  unsupportedConstEnum: "migrate:unsupported-const-enum",
  directivesDropped: "migrate:directives-dropped",
  moduleFormatMismatch: "migrate:module-format-mismatch",
  productSyntaxError: "migrate:product-syntax-error",
  typeOnlyReexportUnresolved: "migrate:type-only-reexport-unresolved",
  parseError: "migrate:parse-error",
  // Path / IO / hash / target conflict diagnostics
  pathNotFound: "migrate:path-not-found",
  pathNotTarget: "migrate:path-not-target",
  pathEmptyDir: "migrate:path-empty-dir",
  ioError: "migrate:io-error",
  targetNotFile: "migrate:target-not-file",
  targetUserOwned: "migrate:target-user-owned",
  targetModified: "migrate:target-modified",
  targetStaleSource: "migrate:target-stale-source",
  targetSymlink: "migrate:target-symlink",
  sourceChanged: "migrate:source-changed",
  targetChanged: "migrate:target-changed",
  planInvalid: "migrate:plan-invalid",
  backupError: "migrate:backup-error",
  writeError: "migrate:write-error",
  postWriteFailure: "migrate:post-write-failure",
  // Verification (`nudo check` / `test` / `export` subprocess gates)
  verifyFailed: "migrate:verify-failed",
  verifyUnavailable: "migrate:verify-unavailable",
  verifyInvalidOutput: "migrate:verify-invalid-output",
  verifyBaselineInvalid: "migrate:verify-baseline-invalid",
  verifyOptions: "migrate:verify-options",
  l2AnnotationDelta: "migrate:l2-annotation-delta",
  // Report-only warnings / info
  typeOnlyImportKept: "migrate:type-only-import-kept",
  packageReexportKept: "migrate:package-reexport-kept",
  specifierOutsideTarget: "migrate:specifier-outside-target",
  specifierUnresolved: "migrate:specifier-unresolved",
  sidecarTs: "migrate:sidecar-ts",
  tsIgnoreComment: "migrate:ts-ignore-comment",
  declarationSkipped: "migrate:declaration-skipped",
  enumSynthesized: "migrate:enum-synthesized",
  constEnumAllowed: "migrate:const-enum-allowed",
  ctorParamSuperMissing: "migrate:ctor-param-props-super-missing",
  noTargets: "migrate:no-targets",
} as const;

export type MigrateDiagnosticCode = (typeof MIGRATE_DIAG)[keyof typeof MIGRATE_DIAG];

export type MigrateDiagnosticSeverity = "error" | "warning" | "info";

export type MigrateDiagnostic = {
  code: string;
  severity: MigrateDiagnosticSeverity;
  message: string;
  /** Path relative to the plan root (cwd) when available. */
  file?: string;
  line?: number;
  column?: number;
  suggestion?: string;
};

export type MigratePathError = {
  code: string;
  path: string;
  message: string;
  suggestion: string;
};

export type MigrateAction = "rewrite" | "skip" | "reject";

export type MigrateTargetState =
  | "absent"
  | "symlink"
  | "not-regular"
  | "user-owned"
  | "generated-clean"
  | "generated-modified"
  | "generated-stale"
  | "error";

export type MigrateReexportOutcome = {
  source: string;
  name: string;
  action: "elided" | "kept";
};

export type MigrateFilePlan = {
  /** Source path relative to the plan root (POSIX separators). */
  source: string;
  /** Planned output path relative to the plan root; null for rejected sources and skipped existing .jsx inputs. */
  target: string | null;
  action: MigrateAction;
  reason?: string;
  diagnostics: MigrateDiagnostic[];
  sourceSha256: string | null;
  targetSha256: string | null;
  outputSha256: string | null;
  targetState: MigrateTargetState;
  targetExists: boolean;
  /** Relative specifier rewrites applied to this file (original -> rewritten). */
  specifiers: Record<string, string>;
  /** Type-only re-export decisions proven from source modules. */
  typeOnlyReExports: MigrateReexportOutcome[];
  /** Present only when diff output was requested. */
  diff?: string;
};

export type MigratePlanSummary = {
  targets: number;
  rewrite: number;
  skip: number;
  reject: number;
  errors: number;
  warnings: number;
};

export type MigratePlan = {
  kind: "nudo-migrate-plan";
  version: typeof MIGRATE_PLAN_VERSION;
  tool: string;
  toolVersion: string;
  ok: boolean;
  root: string;
  options: MigratePlanOptionsRecord;
  summary: MigratePlanSummary;
  files: MigrateFilePlan[];
  diagnostics: MigrateDiagnostic[];
  pathErrors: MigratePathError[];
  /** Present when `--contracts` was requested (plan only). */
  contracts?: MigrateContractWorkflow;
};

export type MigratePlanOptionsRecord = {
  allowConstEnum: boolean;
  outDir?: string;
  contracts?: boolean;
};

export type MigrateApplyMode = "write" | "dry-run";

export type MigrateFileWriteStatus =
  | "written"
  | "unchanged"
  | "planned"
  | "blocked"
  | "failed";

export type MigrateFileApplyResult = MigrateFilePlan & {
  status: MigrateFileWriteStatus;
  backupPath: string | null;
  written: boolean;
};

export type MigrateApplySummary = MigratePlanSummary & {
  written: number;
  unchanged: number;
  planned: number;
  backedUp: number;
};

export type MigrateApplyOptionsRecord = MigratePlanOptionsRecord & {
  contracts?: boolean;
  write: boolean;
  backup: boolean;
  force: boolean;
  verify: boolean;
  tests: boolean;
  dtsDir?: string;
  baseline?: string;
};

export type MigrateVerifyStatus = "passed" | "failed" | "skipped";

export type MigrateVerifyCheckIssue = {
  severity: string;
  code: string;
  message: string;
  file?: string;
  fn?: string;
  line?: number;
  column?: number;
};

export type MigrateVerifyPathError = {
  path?: string;
  code?: string;
  message: string;
  suggestion?: string;
};

export type MigrateVerifyCheckResult = {
  command: string;
  exitCode: number;
  /** Raw `nudo check` outcome (`ok` + exit code). */
  ok: boolean;
  /** Gate outcome after applying an optional `--baseline` allowance. */
  gateOk: boolean;
  files: number;
  summary: { errors: number; warnings: number; infos: number };
  issues: MigrateVerifyCheckIssue[];
  pathErrors: MigrateVerifyPathError[];
};

export type MigrateVerifyMessage = {
  code?: string;
  severity?: string;
  message: string;
};

export type MigrateVerifyTestFileResult = {
  file: string;
  command: string;
  exitCode: number;
  ok: boolean;
  assertions: { passed: number; failed: number; unchecked: number };
  pathErrors: MigrateVerifyPathError[];
  diagnostics: MigrateVerifyMessage[];
  error?: string;
};

export type MigrateVerifyTestsResult = {
  ok: boolean;
  files: MigrateVerifyTestFileResult[];
  passed: number;
  failed: number;
  unchecked: number;
};

export type MigrateVerifyDtsValidity = {
  ok: boolean;
  diagnostics: string[];
  skipped?: string;
};

export type MigrateVerifyDtsTargetResult = {
  target: string;
  command: string;
  exitCode: number;
  ok: boolean;
  written: string[];
  dtsValidity: MigrateVerifyDtsValidity | null;
  error?: string;
};

export type MigrateVerifyDtsResult = {
  ok: boolean;
  outDir: string;
  targets: MigrateVerifyDtsTargetResult[];
};

export type MigrateVerifyBaselineDelta = {
  code: string;
  baseline: number;
  current: number;
  delta: number;
};

export type MigrateVerifyBaselineResult = {
  path: string;
  ok: boolean;
  error?: string;
  deltas: MigrateVerifyBaselineDelta[];
  newCodes: string[];
  resolvedCodes: string[];
  /** Error-severity code counts that increased versus the baseline. */
  errorRegressions: string[];
};

export type MigrateVerifyL2Result = {
  strictConfig: boolean;
  entryThrows: "error" | "warning" | "off" | "near-strict";
  baseline: number | null;
  current: number;
  delta: number | null;
};

export type MigrateVerificationResult = {
  status: MigrateVerifyStatus;
  /** True for `passed` / `skipped`; false only for `failed`. */
  ok: boolean;
  enabled: boolean;
  reason?: string;
  nudo?: string;
  targets: string[];
  check: MigrateVerifyCheckResult | null;
  tests: MigrateVerifyTestsResult | null;
  dts: MigrateVerifyDtsResult | null;
  baseline: MigrateVerifyBaselineResult | null;
  l2: MigrateVerifyL2Result | null;
  diagnostics: MigrateDiagnostic[];
};

export type VerifyOptions = {
  cwd?: string;
  tests?: boolean;
  /** Directory passed to `nudo export --format dts --out <dir>` (resolved against cwd). */
  dtsDir?: string;
  /** Baseline `nudo check --json` file for pre/post issue-count comparison. */
  baseline?: string;
  /** Explicit nudo executable (overrides NUDO_BIN / discovery). */
  nudoBin?: string;
  /** Environment override for executable discovery / subprocesses (tests). */
  env?: NodeJS.ProcessEnv;
};

export type MigrateVerifyOptionsRecord = {
  tests: boolean;
  dtsDir?: string;
  baseline?: string;
};

export type MigrateVerifyResult = {
  kind: "nudo-migrate-verify";
  version: typeof MIGRATE_VERIFY_VERSION;
  tool: string;
  toolVersion: string;
  ok: boolean;
  root: string;
  options: MigrateVerifyOptionsRecord;
  targets: string[];
  verification: MigrateVerificationResult;
  diagnostics: MigrateDiagnostic[];
  pathErrors: MigratePathError[];
};

export type MigrateContractStep = {
  /** Source TS path (relative to plan root). */
  source: string;
  /** Planned JS output path (relative to plan root). */
  target: string;
  /** Suggested sidecar path next to target (`*.nudo.js`). */
  sidecar: string;
  /** Reviewable draft path written by `nudo contract --draft --write`. */
  draft: string;
  /** Suggested package.json#nudo.contracts subpath key for this target. */
  subpath: string;
  commands: {
    draft: string;
    lint: string;
    emit: string;
    coverage: string;
    apiHash: string;
  };
};

export type MigrateContractFromDtsStep = {
  declaration: string;
  target: string;
  command: string;
};

export type MigrateContractPublishPlan = {
  /**
   * Suggested `nudo.contracts` entries. Migrate never edits package.json;
   * copy these after reviewing the generated contracts.
   */
  contracts: Record<string, string>;
  /** Where the hash from the `apiHash` command belongs. */
  contractApiHashesNote: string;
  commands: string[];
  notes: string[];
};

export type MigrateContractDraftStatus = "written" | "unchanged" | "skipped" | "failed";

export type MigrateContractDraftResult = {
  target: string;
  draft: string;
  status: MigrateContractDraftStatus;
  error?: string;
};

/**
 * P3 contract draft/publish workflow suggestions (`--contracts`). Purely
 * advisory: the library never edits package.json and never promotes drafts to
 * ambient sidecars.
 */
export type MigrateContractWorkflow = {
  templates: string[];
  steps: MigrateContractStep[];
  fromDts: MigrateContractFromDtsStep[];
  publish: MigrateContractPublishPlan;
  /** Materialized draft statuses after `apply --write --contracts` (CLI). */
  drafts?: MigrateContractDraftResult[];
};

export type MigrateApplyResult = {
  kind: "nudo-migrate-apply";
  version: typeof MIGRATE_APPLY_VERSION;
  tool: string;
  toolVersion: string;
  ok: boolean;
  mode: MigrateApplyMode;
  root: string;
  options: MigrateApplyOptionsRecord;
  summary: MigrateApplySummary;
  files: MigrateFileApplyResult[];
  verification: MigrateVerificationResult;
  diagnostics: MigrateDiagnostic[];
  pathErrors: MigratePathError[];
  /** Present when `contracts` was requested. */
  contracts?: MigrateContractWorkflow;
};

export type PlanOptions = {
  cwd?: string;
  /** Mirror outputs under this directory (resolved against cwd). */
  outDir?: string;
  allowConstEnum?: boolean;
  /** Include unified diffs in the plan result. */
  diff?: boolean;
  /** Conflict policy propagated when planning for an immediate apply. */
  backup?: boolean;
  force?: boolean;
  /** Include the advisory contract draft/publish workflow (`--contracts`). */
  contracts?: boolean;
};

export type ApplyOptions = PlanOptions & {
  /** Actually write files. Omitted/false means dry-run. */
  write?: boolean;
  /**
   * Run post-write verification by spawning the public `nudo` CLI. Defaults to
   * true when `write` is true; pass false (`--no-verify`) to skip explicitly.
   * A verification failure rolls back the whole write batch.
   */
  verify?: boolean;
  /** Also run `nudo test <file> --json` per migrated target. */
  tests?: boolean;
  /** Also run `nudo export <file> --format dts --out <dir> --dts-gate on --json` per target. */
  dtsDir?: string;
  /** Baseline `nudo check --json` document for pre/post issue-count deltas. */
  baseline?: string;
  /** Explicit nudo executable override (tests / embedding); defaults to NUDO_BIN / discovery. */
  nudoBin?: string;
  /**
   * Optional post-write hook (tests and embedders). Runs before post-write
   * verification; any throw triggers all-or-nothing rollback of every write in
   * the batch, including backups.
   */
  afterWrite?: (written: Array<{ target: string; backup: string | null }>) => void;
};


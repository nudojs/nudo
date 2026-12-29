/**
 * `@nudojs/service/emit` — Nudo extensional emit products.
 *
 * Contract face, TypeScript `.d.ts` projection, and debug case reports. These
 * are one-way renderings of Abs (plus the `nudo contract` / `nudo export` /
 * `/ nudo test` product surfaces); nothing here reads a projection back into Abs.
 */
import "../babel/register.ts";

// ─── Contract（侧车 / draft / emit / derive） ──────────────
export {
  contractSurface,
  formatContractSurfaceLine,
  type ContractSurfaceEntry,
  type ContractSurfaceOpts,
} from "./contract-surface.ts";

export {
  formatImplicitCallClauses,
  implicitCallClausesOf,
  implicitParamAbsOf,
  type ImplicitCallClause,
  type ImplicitClauseDisplay,
  type ImplicitClauseSource,
  type ImplicitClauseOpts,
} from "./implicit-call-clauses.ts";

export {
  contractCoverage,
  type ContractCoverageEntry,
  type ContractCoverageReport,
  type ContractCoverageSource,
} from "./contract-coverage.ts";

export {
  lintContractFile,
  type ContractLintDiagnostic,
  type ContractLintOpts,
  type ContractLintResult,
  type ContractLintRule,
  type ContractLintSummary,
} from "./contract-lint.ts";

export {
  formatContractFile,
  type ContractFormatOpts,
  type ContractFormatResult,
} from "./contract-format.ts";

export {
  emitContract,
  formatEmitSummary,
  type EmitContractOpts,
  type EmitContractResult,
  type EmitContractSkipReason,
} from "./contract-emitter.ts";

export {
  draftContract,
  formatDraftModule,
  formatDraftSummary,
  sidecarDraftPath,
  writeContractDraft,
  type DraftEvidence,
  type ContractDraftEntry,
  type ContractDraftOpts,
  type ContractDraftResult,
  type WriteDraftResult,
} from "./contract-draft.ts";

export {
  deriveFromRoot,
  emitDerivedFromRoot,
  formatDerivedSection,
  type ConstraintSourceExpr,
  type DerivedExport,
  type DerivedParam,
  type EmitDerivedResult,
  type RootDeriveOpts,
  type RootDeriveResult,
} from "./contract-derivation.ts";

// what-if 绑定注入仍住在 analysis 侧（../what-if.ts）；contract 面按
// `@nudojs/service/contract` 导出名再导出，避免下游断档。
export {
  injectBindings,
  typeExprToDirective,
  type TypeBinding,
} from "../what-if.ts";

export {
  projectPackageContractDts,
  type PackageContractDtsDiagnostic,
  type PackageContractDtsResult,
} from "./contract-dts.ts";

// ─── DTS（外延投影，单向） ───────────────────────────────────────────
export { dtsModuleSurface } from "./dts-surface-module.ts";
export { anonDefaultLocalName } from "./dts-module-emit.ts";
export { classMemberEntryPartsOf } from "./dts-text.ts";
export {
  generateDts,
  generateFunctionDtsLines,
  projectFunctionDts,
  projectModuleDts,
  type DtsContractFace,
  type DtsFunctionProjection,
  type DtsModuleProjection,
  type DtsModuleExtras,
} from "./dts-generator.ts";
export type {
  DtsClassSurface,
  DtsModuleSurface,
  DtsValueSurface,
} from "./dts-ir.ts";

export { domainEvidenceCases } from "./domain-cases.ts";

// ─── Semantic decision layer（投影面共用的证据 / widen / tuple / optional 决策） ─
export {
  absAllowsUndefined,
  bindingPatternText,
  chooseContractOnlyParamRoute,
  chooseContractOnlyReturnRoute,
  chooseEntryRoute,
  contractAnyPublishedAbs,
  contractFaceOf,
  contractLiteralPublishedAbs,
  contractParamFace,
  contractParamMap,
  contractParamsSupersedeHof,
  contractReturnFace,
  contractSeedArgs,
  declaredParams,
  dropUndefinedArmAbs,
  effectiveContractReturnFace,
  getParamName,
  insertNestedSlot,
  isCollapsibleTuple,
  isContractAnyAbs,
  isDeclaredAnyAbs,
  isEmptyTupleShape,
  isNoInfoAbs,
  isOptionalParamSlot,
  isWidenableLiteralAbs,
  lookupContractSlot,
  normalizeProjectionAbs,
  normalizeProjectionTupleHoles,
  observedReturnFace,
  optionalContractParamRenderAbs,
  optionalSlotPrototypeCollision,
  optionalSlotValueAbs,
  paramDefaultType,
  patternNameFromPaths,
  patternObservedKeys,
  predicateLiteralValues,
  publishesDeclaredAnyAbs,
  resolveDtsContractFace,
  resolveEntryAbs,
  resolveEntryEvidence,
  resolveEntrySemantics,
  resolveEntrySemanticsForContract,
  restParamBindingAbs,
  shouldSeedDtsContractReturn,
  unifyHofWithContract,
  widenForSite,
  type AbsEvidence,
  type AbsProvenance,
  type ContractOnlyParamRoute,
  type ContractOnlyParamRouteInput,
  type ContractOnlyReturnRoute,
  type ContractOnlyReturnRouteInput,
  type ContractParam,
  type ContractSlot,
  type DeclaredParam,
  type EntryAbsInput,
  type EntryAbsResolution,
  type EntryParamSemantics,
  type EntryRoute,
  type EntryRouteInput,
  type EntrySemanticRoute,
  type EntrySemantics,
  type EntrySignatureKind,
  type FaceContext,
  type OptionalParamSlotInput,
  type ParamFace,
  type TupleShapeView,
  type WidenSite,
  type WidenSiteOptions,
} from "./semantic/index.ts";

// ─── Case（debug 见证 / CaseJson / case 注入，非接口产品） ───────────
export {
  serializeCaseJson,
  serializeCaseJsonMulti,
  finalizeCaseJson,
  caseJsonFailureEnvelope,
  type CaseJson,
  type CaseJsonCase,
  type CaseJsonFunction,
  type CaseJsonEnvelope,
  type CaseJsonMulti,
  type CaseJsonPathError,
} from "./case-json.ts";

export {
  serializeCaseArg,
  buildCaseDirective,
  stripGeneratedCaseDirectives,
  blankGeneratedCaseDirectives,
  insertGeneratedCaseDirectives,
  unifiedDiff,
  type EmitSkipReason,
  type EmitResult,
  type InsertCaseOptions,
} from "./case-emitter.ts";

// ─── Quickfix 物化（#69：action-map → 文本编辑；LSP + `check --fix` 共用） ─
export {
  materializeAction,
  applyTextEdits,
  matchSidecarFnDecl,
  normPosixPath,
  resolveRelativeSpec,
  type MaterializeInput,
  type QuickfixPlan,
  type QuickfixTitleKind,
  type TextEdit,
} from "./quickfix-edits.ts";

// ─── body-read 字段类型推断（草稿 / quickfix 自动填类型） ─
export {
  collectParamBodyReadTypes,
  collectParamContracts,
  contractDslOf,
  shapeDslFromFields,
  type BodyReadField,
  type BodyReadTypes,
  type ParamContractEvidence,
  type ParamContracts,
} from "./body-read-types.ts";

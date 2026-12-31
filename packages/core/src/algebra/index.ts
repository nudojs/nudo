// Explicit re-exports only — do not add export *. New symbols → @nudojs/core/internal
// or an explicit list reviewed with PUBLIC_API.md + public-api.snapshot.json.
// @public — Abs core (shape × term × pred × conf). See ../PUBLIC_API.md.

export {
  type LiteralValue, type Term, app, lit, simplifyTerm, termEquals,
  termToString, v
} from "./term.ts";

export {
  type ImplicationOracle, type Phi, type Pred, type PrimName, TYPEOF_NAMES,
  type TypeofName, and, assumeFinite, conjAtoms, emptyPhi, endsWith, eq, ge, geNum,
  getImplicationOracle, gt, gtNum, implies, le, leNum, lt, ltNum, ne,
  negatePred, not, or, pFalse, pTrue, phiAnd, predEquals, predToString,
  predVars, primToTypeof, ptypeof, setImplicationOracle, startsWith, substPred
} from "./pred.ts";

export {
  type Abs, type Confidence, type LitValueResult, type Shape, abs, absToString, anyAbs, anyVar,
  bigintLit, bool, boolLit, confJoin, isBigPrim, isExactLit, isNumPrim,
  isStrPrim, litValue, never, num, numLit, numVar, obj, shapeOfTerm,
  shapeToString, str, strLit, unknown, provenanceOf, withProvenance
} from "./abs.ts";

export {
  type AbsApplyNoThrow, type AbsApplyNoThrowFn,
  type AbsApplyResult, type AbsApplyReturn, type AbsFnImpl, type AbsSigImpl,
  absFunction, absOnly, attachFnImpl, getFnImpl, hostFnCtorFacet,
  isAbsApplyResult, makeAbsApplyResult,
  markPureFn, pureFnNameOf, relationFingerprint, relationFn, shapeOnlyFn
} from "./abs-fn.ts";

export {
  type HofSite, type RelSource,
  applyCallbackAbs, applyCallbackValue, asAbs,
  instantiateReturn, isRelFn, mapElementFallback, projectFlatMapResult,
  setApplyCallbackHost, snapshotAbs, substAbs,
  substPredAbs, undefAbs
} from "./hof.ts";

export {
  add, cmp, div, falseConstraint, matchRelIdentLit, mod, mul,
  refineAbsForRelTrue, sub, trueConstraint
} from "./arithmetic.ts";

export {
  bitandAbs, bitnotAbs, bitorAbs, bitxorAbs, definitelyNotNullishShape,
  isNullishLitAbs, looseEqAbs, negAbs, notAbs, powAbs, shlAbs, shrAbs,
  strictEqAbs, toNumberAbs, toNumericAbs, updateAddAbs, updateSubAbs, typeofAbs, ushrAbs
} from "./surface.ts";

export {
  type ExtState, OBJECT_PROTO_METHOD_NAMES, type PropFlags,
  assignSourceSlots, builtinCtorAbs, builtinCtorNameOf, ctorNameOfRecv,
  drainPromiseMicros, enterPromiseExecutorScope, errorBrandAbs,
  evalArrayStatic, evalBuiltinInstanceMethod, evalBuiltinNew, evalDateCtor,
  evalDateMethod, evalDateStatic, evalGlobalFn, evalJsonMethod,
  evalMathMethod, evalNamespaceCall, evalNumberStatic, evalObjectMethod,
  evalObjectProtoMethod, evalPromiseCtor, evalPromiseMethod,
  evalPromiseStatic, evalRegExpCtor, evalRegExpMethod, evalStringStatic,
  evalSymbolCtor, extStateOf, getPropFlags, hostBuiltinCtorName,
  isErrorCtorName, isObjectProtoBrand, isSymbolAbs,
  leavePromiseExecutorScope, makeArrayCtorAbs, makeSymbolAbs, markExtState,
  migrateInvariants, notePromiseExecutorFork, objectProtoBrand,
  objectProtoMethodAbs, protoBrandAbs, protoOfRecv, queuePromiseMicro,
  regexBrandAbsFrom, setPropFlags, stringOfSymbol, symbolDescriptionAbs,
  symbolIdOf, tryMakeRegexAbs
} from "./builtins.ts";

export {
  callAbsMethod, getAbsProperty
} from "./methods.ts";

export {
  type FnAbs, type ObjShape, type Slot, absShapeKey, canonicalArrayIndex, propertyKeyOf,
  fnOf, getSlot, isNullProtoObj, isObj, joinAbs, joinFunctions,
  joinObjects, joinValues, makeSum, markNullProtoObj, migrateNullProto,
  objOf, spread
} from "./objects.ts";

export {
  beginCollectionFork, clearCollectionTables, collectionElementJoin,
  collectionExactLen, ctorArgDefinitelyInvalid, endCollectionFork,
  isMapAbs, isSetAbs, makeMapAbs, makeSetAbs, mapClearEntries,
  mapDeleteEntry, mapEntriesAbs, mapGetEntry, mapHasEntry, mapSetEntry,
  mapSizeAbs, mapValuesAbs, mergeCollectionArms, noteCollectionWrite,
  popCollectionArm, pushCollectionArm, setAddEntry, setClearEntries,
  setDeleteEntry, setElementsAbs, setHasEntry, setSizeAbs
} from "./collections.ts";

export {
  type LeqResult, leqAbs, requiredFnArity
} from "./leq.ts";

export {
  type AstEnv, emptyEnv, withVar
} from "./ast-env.ts";

export {
  type AbsAssignRecord, type AbsCallRecord
} from "./ast-records.ts";

export {
  type FormatOptions, formatAbs, formatAbsMultiline, formatShape,
  formatShapeSlot
} from "./format/format.ts";

export {
  type PolyFn, type TypeParam, buildArgsFromAssume, collectAbsFreeVars,
  evictGeneralizeMemoForPaths, extractFn, generalizeFromAst,
  getGeneralizeMemoSize, listFunctionNames, resetGeneralizeMemo
} from "./generalize.ts";

export {
  type FormalParam, contractParamNameSet, formalParamDisplayNames,
  formalParamSignatureNames,
  formalParamsFromNodes, locateContractParam
} from "./format/param-surface.ts";

export {
  type Diagnostic, checkArg, checkCall, formatDiagnostics
} from "./diagnostics/diagnostics.ts";

export {
  getParseSourceCacheSize, parseSource, resetParseSourceCache
} from "./parse-source.ts";

export {
  type CheckOptions, checkSource, evictCheckSourceMemoForPaths,
  resetCheckSourceMemo
} from "./check/check.ts";

export {
  type CheckAction, type CheckIssue, type CheckJson, type CheckJsonMulti,
  type CheckReport, type GitlabCodeQualityIssue, type NudoSig,
  actionsForIssue, formatCheckReport, formatGithubAnnotations,
  formatGitlabCodeQuality, serializeCheckJson, serializeCheckJsonMulti
} from "./check/check-report.ts";

export {
  type NamedImport, NudoSidecarError, type RefineDiag, type RefineEntry,
  type RefineResolveOpts, execNudoModule, extractDeclaredThrows, extractFnBudget,
  extractNudoImports, extractRefineReturnFromSource,
  extractRefinesFromSource, refineDiagCount, refineToIndexedFull,
  resetNudoModuleExecCache, setRefineDiagCollector, takeRefineDiags,
  takeRefineDiagsSince
} from "./refine.ts";

export {
  type CaseTag, type FnDirectiveScope, type MockModuleRecord, type NudoImportRecord,
  cleanDirectiveLine, commentTextToLines, extractBalancedParens, extractFileEnvNames,
  extractMockModuleRecords, extractNudoImportRecords, findFnDirectiveScope,
  fnDirectiveCommentLines, listFnDirectiveScopes, parseEnvPayload,
  parseMockModulePayload, parseNudoImportPayload, scanBudgetDecl, scanCaseArgSpans,
  scanCaseTags, scanContractSegments, scanMalformedCaseTagRests, scanMalformedNudoImports,
  scanThrowsDecl
} from "./directive-scan.ts";

export {
  type ConstraintBuilder, type ConstraintInput, type NudoConstraint, type NudoField,
  type NudoFnConstraint, type NudoKlassConstraint, SELF, any, bind, boolean, getTerm,
  isIntFlag, isNudoConstraint, lenTerm, litC, number, ref, rel, string,
} from "./contract/constraint-core.ts";
export {
  andC, array, brand, derefConstraint, eff, fn, lazy, nullable, omit, overloads,
  partial, pick, record, shape, throwConstraintToKinds, tuple, union,
} from "./contract/constraint-builders.ts";
export {
  TEMPLATE_EXPANSION_CAP, indexed, keySet, mapped, template,
} from "./contract/constraint-macros.ts";
export {
  klassEffectiveInstanceConstraint, klassEffectiveInstanceFields,
  klassEffectiveStatics, klassInstanceBrandConstraint, klassMemberConstraintOf,
  klassThisBinders,
} from "./contract/constraint-klass.ts";
export {
  type BinderTable, collectBinders, collectUnboundRefs, constraintAdmitsNullish,
  resolveRefChain,
} from "./contract/constraint-binders.ts";
export {
  constraintToEntryAbs, fnConstraintToEntryReqs, instantiateConstraint,
} from "./contract/constraint-instantiate.ts";
export {
  CONSTRAINT_BUILDERS, CONSTRAINT_BUILDER_NAMES, CONSTRAINT_CHAIN_METHOD_NAMES,
  CONSTRAINT_EXPR_RE, klass, when,
} from "./contract/constraint-surface.ts";

export {
  type AnalysisExplanation, type ExplainInput, type UnknownReason,
  buildUnknownExplanations, formatUnknownExplanations
} from "./diagnostics/explain.ts";

export {
  literalMeetsConstraint
} from "./domain-membership.ts";

export {
  type AbsModuleExports, bindImports, collectAbsExports, namespaceAbsOf
} from "./abs-modules.ts";

export {
  EvalRuntimeAbortError,
  getEvalRuntimeBudgetStats,
  isEvalRuntimeAbort,
  withEvalCancelSignal,
  withEvalRuntimeBudget,
  type EvalCancelSignalLike,
  type EvalRuntimeAbortDetails,
  type EvalRuntimeAbortKind,
  type EvalRuntimeAbortRecord,
  type EvalRuntimeBudget,
  type EvalRuntimeBudgetStats,
} from "./state/eval-runtime-guard.ts";

export {
  $add, $arguments, $arr, $arrMutContainer, $arrRest, $arrWithHoles,
  $assignRecord, $async, $await, $bitand, $bitnot, $bitor,
  $bitxor, $call, $callNamed, $catchVal, $class, $classExpr,
  $collectionForEach, $concat, $copy, $del, $delRes, $div, $dynamicImport,
  $elems, $eq, $eqLoose, $fnVal, $for, $forInKeys, $forOf, $fork,
  $ge, $gen, $get, $gt, $idx, $idxSet, $importMeta, $in, $instanceof,
  $instanceofNonIdent, $invoke, $invokeSuper, $isBreakTo, $isForkExit,
  $join, $le, $len, $lit, $loopBreak, $loopContinue, $loopReturn, $lt,
  $mod, $mul, $ne, $neLoose, $neg, $new, $not, $nullishTest, $obj,
  $objAccessor, $objRest, $optionalGet, $optionalInvoke, $orDefault, $pow,
  $pushLoopExit, $rawThis, $reStateCall, $recordBinding, $regex,
  $rethrowIfNudoReturn, $set, $setKey, $shl, $shr, $spread,
  $sub, $super, $switch, $throw, $toNumber, $toNumeric, $updateAdd, $updateSub,
  $tryCurrentMark, $tryDetachSoftCatch, $tryDigestSoftCatch,
  $tryDiscardSoft, $tryMark, $tryOrphanSoft, $tryPopMark,
  $tryReleaseSoftCatch, $tryReleaseSoftOut, $tryTakeSince, $typeof,
  $unknown, $ushr, $whileSeq, $yield, type EvalAbsAssignRecord,
  type EvalCallRecord, type EvalClassSpec, type EvalFallback,
  DEFAULT_MAX_LOOP_ITERS, MAX_EVAL_CALL_DEPTH, MAX_EVAL_TOTAL_CALLS,
  NudoLoopSignal, NudoReturn, NudoThrow, NudoUnsupportedError,
  RUNTIME_IMPORT_RE, type RunTranspiledOptions, type TranspileOptions,
  type TranspiledCallResult, asAbsVal, bindingsOf, callAtFunctionBoundary,
  callTranspiledExport, callTranspiledExportApply, callTranspiledExportFull, clearBClasses,
  clearStaleTermPred, currentExecPhi, evalExprAbs, fillTuple,
  foldRequireSpecArg, foldStaticStringExpr, getEvalCallCollector, getEvalClass,
  isAbsVal, isArrMutator, isDefinitelyFalse, isDefinitelyTrue, isNudoBreak,
  isNudoContinue, isNudoReturn, isNudoThrow, litTruth, lookupObjAccessor,
  namespaceNameOf, noteEvalCallRecord, noteEvalFallback, pushLoopExit,
  pushThrowExit, registerEvalClass, resetEvalCallBudget, runTranspiled,
  runTranspiledOptionsMemoKey, runWithLoopExits, runtimeImportOf,
  setEvalAssignCollector, setEvalBindingSink, setEvalCallCollector,
  setEvalFallbackCollector, setPosCollector, type EvalPosRecord,
  takeLoopExits, takeThrowExits,
  transpileBodyNode, transpileExpression, transpileFile, transpileSource,
  tryRunTranspiled, withExecPhi, isCjsMainRun
} from "./exec/index.ts";

export {
  type EffectiveContract, type EffectiveContractOpts, type ContractDiag,
  type PackageContractLookup, type PackageContractResolver,
  type ContractSource, type ContractTierInfo, type ContractTierOpts,
  effectiveContract, formatConstraint, formatEffectiveContractDisplay,
  formatContractTierLine, generatedExportNames, contractDiagCount,
  CONTRACT_SOURCE_ABBR,
  contractSourceOf, contractTierOf, isNodeModulesPath, localNamedExports,
  resetSidecarLoadFailureCache, setContractDiagCollector, sidecarClosureFingerprint, sidecarPathOf,
  takeContractDiags, takeContractDiagsSince
} from "./contract/contract.ts";

export {
  absToConstraint, joinThenProject
} from "./contract/projection.ts";

// modules/fs/path belong to the host (service/cli), not the algebra.
// Engine machinery (leak / call-budget / hash / derivation / inlay / template /
// language / scan extras / may-throw collectors) is @nudojs/core/internal —
// see ../internal.ts and ../PUBLIC_API.md §3.

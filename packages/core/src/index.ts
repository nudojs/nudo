// Explicit re-exports only — do not add export *. New symbols → @nudojs/core/internal
// or an explicit list reviewed with PUBLIC_API.md + public-api.snapshot.json.
/**
 * @nudojs/core — 唯一类型系统。
 *
 * 内涵（algebra）：Abs = shape × term × pred × conf，类型即计算。
 */

export {
  type Environment, createEnvironment
} from "./environment.ts";

export {
  type MockHelper, mock, spy, stub
} from "./mock-helpers.ts";

export {
  stripTypes, type StripOptions
} from "./strip-types.ts";

export {
  getParseSourceCacheSize, parseSource, resetParseSourceCache
} from "./algebra/parse-source.ts";

// --- 内涵：类型即计算 ---
// parseSource / resetParseSourceCache / getParseSourceCacheSize are re-exported
// above (host-documented face); omitted here to avoid duplicate identifiers.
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
  $unknown, $ushr, $whileSeq, $yield, type Abs,
  type AbsApplyNoThrow, type AbsApplyNoThrowFn,
  type AbsApplyResult, type AbsApplyReturn, type AnalysisExplanation,
  type AbsAssignRecord, type AbsCallRecord, type AbsFnImpl,
  type AbsModuleExports, type AbsSigImpl, type AstEnv,
  type EvalAbsAssignRecord, type EvalCallRecord, type EvalClassSpec,
  type EvalFallback, type CheckAction, type CheckIssue, type CheckJson,
  type ExplainInput, type UnknownReason,
  type CheckJsonMulti, type CheckOptions, type CheckReport,
  type Confidence, type ConstraintBuilder, type ConstraintInput, DEFAULT_MAX_LOOP_ITERS,
  type Diagnostic, type EffectiveContract, type EffectiveContractOpts,
  type PackageContractLookup, type PackageContractResolver,
  type ExtState, type FnAbs, type FormalParam, type FormatOptions,
  type GitlabCodeQualityIssue, type HofSite,
  type ImplicationOracle, type ContractDiag, type ContractSource,
  type ContractTierInfo, type ContractTierOpts, type LeqResult,
  type LiteralValue, type LitValueResult, MAX_EVAL_CALL_DEPTH, MAX_EVAL_TOTAL_CALLS, type NamedImport,
  type NudoConstraint, type NudoField, type NudoFnConstraint, type NudoKlassConstraint,
  NudoLoopSignal, NudoReturn, NudoSidecarError, type NudoSig, NudoThrow,
  NudoUnsupportedError, OBJECT_PROTO_METHOD_NAMES, type ObjShape, type Phi,
  type PolyFn, type Pred, type PrimName, type PropFlags, RUNTIME_IMPORT_RE,
  type RefineDiag, type RefineEntry, type RefineResolveOpts,
  type RelSource, type RunTranspiledOptions, SELF, type Shape, type Slot,
  TYPEOF_NAMES, type Term, type TranspileOptions,
  type TranspiledCallResult, type TypeParam, type TypeofName, abs,
  absFunction, absOnly, absShapeKey, absToConstraint, absToString, actionsForIssue,
  add, and, andC, any, anyAbs, anyVar, app, applyCallbackAbs,
  applyCallbackValue, array, asAbs, asAbsVal, assignSourceSlots,
  assumeFinite, attachFnImpl, beginCollectionFork, bigintLit, bindImports,
  bindingsOf, bitandAbs, bitnotAbs, bitorAbs, bitxorAbs, bool, boolLit,
  boolean, brand, buildArgsFromAssume, builtinCtorAbs, builtinCtorNameOf,
  callAbsMethod, callAtFunctionBoundary, callTranspiledExport,
  callTranspiledExportApply,
  callTranspiledExportFull, canonicalArrayIndex, propertyKeyOf, checkArg, checkCall,
  checkSource, clearBClasses, clearCollectionTables, clearStaleTermPred,
  cmp, collectAbsExports, collectAbsFreeVars, collectBinders, collectionElementJoin,
  collectionExactLen, confJoin, constraintAdmitsNullish, constraintToEntryAbs, contractParamNameSet,
  CONSTRAINT_BUILDERS, CONSTRAINT_BUILDER_NAMES, CONSTRAINT_CHAIN_METHOD_NAMES, CONSTRAINT_EXPR_RE,
  ctorArgDefinitelyInvalid, ctorNameOfRecv,
  currentExecPhi, definitelyNotNullishShape, derefConstraint, div,
  drainPromiseMicros, effectiveContract, eff, emptyEnv, emptyPhi,
  endCollectionFork, enterPromiseExecutorScope, eq, errorBrandAbs,
  evalArrayStatic, evalBuiltinInstanceMethod, evalBuiltinNew, evalDateCtor,
  evalDateMethod, evalDateStatic, evalExprAbs, evalGlobalFn,
  evalJsonMethod, evalMathMethod, evalNamespaceCall, evalNumberStatic,
  evalObjectMethod, evalObjectProtoMethod, evalPromiseCtor,
  evalPromiseMethod, evalPromiseStatic, evalRegExpCtor, evalRegExpMethod,
  evalStringStatic, evalSymbolCtor, evictCheckSourceMemoForPaths,
  evictGeneralizeMemoForPaths, execNudoModule, extStateOf,
  extractDeclaredThrows, extractFn, extractFnBudget, extractNudoImports,
  extractRefineReturnFromSource, extractRefinesFromSource, falseConstraint,
  fillTuple, fn, fnConstraintToEntryReqs, fnOf, foldRequireSpecArg,
  foldStaticStringExpr, formalParamDisplayNames, formalParamSignatureNames,
  formalParamsFromNodes,
  formatAbs, formatAbsMultiline, formatCheckReport, formatConstraint,
  formatDiagnostics, formatEffectiveContractDisplay,
  formatGithubAnnotations, formatGitlabCodeQuality,
  formatContractTierLine, formatShape, formatShapeSlot, ge, geNum,
  CONTRACT_SOURCE_ABBR,
  // D5=F1 / D6=G2：指令抽取单源 + 作用域绑定（directive-scan）
  extractFileEnvNames, extractMockModuleRecords, extractNudoImportRecords,
  extractBalancedParens, findFnDirectiveScope, fnDirectiveCommentLines, listFnDirectiveScopes,
  parseEnvPayload, parseMockModulePayload, parseNudoImportPayload,
  scanBudgetDecl, scanCaseArgSpans, scanCaseTags, scanContractSegments, scanThrowsDecl,
  type CaseTag, type FnDirectiveScope, type MockModuleRecord, type NudoImportRecord,
  generalizeFromAst, generatedExportNames, getAbsProperty,
  getEvalCallCollector, getEvalClass, getFnImpl, getGeneralizeMemoSize,
  getImplicationOracle, getPropFlags, getSlot,
  getTerm, gt, gtNum, hostBuiltinCtorName, hostFnCtorFacet, implies, instantiateConstraint,
  instantiateReturn, contractDiagCount, contractSourceOf,
  contractTierOf, isAbsApplyResult, isAbsVal, isArrMutator, isBigPrim, isDefinitelyFalse, makeAbsApplyResult,
  isDefinitelyTrue, isErrorCtorName, isExactLit, isIntFlag, isMapAbs,
  buildUnknownExplanations, formatUnknownExplanations,
  isNodeModulesPath, isNudoBreak, isNudoConstraint, isNudoContinue,
  isNudoReturn, isNudoThrow, isNullProtoObj, isNullishLitAbs, isCjsMainRun, isNumPrim,
  isObj, isObjectProtoBrand, isRelFn, isSetAbs, isStrPrim, isSymbolAbs,
  joinAbs, joinFunctions, joinObjects, joinThenProject, joinValues, lazy, le,
  leNum, leavePromiseExecutorScope, lenTerm, leqAbs, listFunctionNames,
  lit, litC, litTruth, litValue, literalMeetsConstraint, localNamedExports,
  locateContractParam, lookupObjAccessor, looseEqAbs, lt, ltNum,
  makeArrayCtorAbs, makeMapAbs, makeSetAbs, makeSum, makeSymbolAbs,
  mapClearEntries, mapDeleteEntry, mapElementFallback, mapEntriesAbs,
  mapGetEntry, mapHasEntry, mapSetEntry, mapSizeAbs, mapValuesAbs,
  markExtState, markNullProtoObj, markPureFn, matchRelIdentLit,
  mergeCollectionArms, migrateInvariants, migrateNullProto, mod, mul,
  namespaceAbsOf, namespaceNameOf, ne, negAbs, negatePred, never, not, notAbs,
  noteEvalCallRecord, noteEvalFallback, noteCollectionWrite,
  notePromiseExecutorFork, nullable, num, numLit, numVar, number, obj, objOf,
  objectProtoBrand, objectProtoMethodAbs, omit, or, overloads, pFalse, pTrue,
  partial, phiAnd, pick, popCollectionArm, powAbs, record, endsWith, startsWith,
  keySet, indexed, klass, klassEffectiveInstanceConstraint, klassEffectiveInstanceFields,
  klassEffectiveStatics, klassInstanceBrandConstraint, klassMemberConstraintOf,
  klassThisBinders, mapped, template, when, TEMPLATE_EXPANSION_CAP,
  conjAtoms, predEquals, predToString, predVars, primToTypeof, projectFlatMapResult,
  protoBrandAbs, protoOfRecv, ptypeof, pureFnNameOf,
  pushCollectionArm, pushLoopExit, pushThrowExit,
  queuePromiseMicro, refineAbsForRelTrue, refineDiagCount,
  refineToIndexedFull, regexBrandAbsFrom, registerEvalClass,
  relationFingerprint, relationFn, requiredFnArity, resetEvalCallBudget,
  resetCheckSourceMemo, resetGeneralizeMemo, resetNudoModuleExecCache,
  resetSidecarLoadFailureCache, runTranspiled,
  runTranspiledOptionsMemoKey, runWithLoopExits, runtimeImportOf,
  serializeCheckJson, serializeCheckJsonMulti, setAddEntry,
  setApplyCallbackHost, setEvalAssignCollector, setEvalBindingSink,
  setEvalCallCollector, setEvalFallbackCollector, setClearEntries,
  setDeleteEntry, setElementsAbs, setHasEntry, setImplicationOracle,
  setContractDiagCollector, setPosCollector, type EvalPosRecord, setPropFlags, setRefineDiagCollector,
  setSizeAbs, shape, shapeOfTerm, shapeOnlyFn, shapeToString, shlAbs,
  shrAbs, sidecarClosureFingerprint, sidecarPathOf, simplifyTerm,
  snapshotAbs, spread, str, strLit, strictEqAbs, string, stringOfSymbol,
  sub, substAbs, substPred, substPredAbs, symbolDescriptionAbs, symbolIdOf,
  takeContractDiags, takeContractDiagsSince, takeLoopExits,
  takeRefineDiags, takeRefineDiagsSince, takeThrowExits, termEquals,
  termToString, throwConstraintToKinds, toNumberAbs,
  transpileBodyNode, transpileExpression, transpileFile, transpileSource,
  trueConstraint, tryMakeRegexAbs,
  tryRunTranspiled, tuple, typeofAbs, undefAbs, union, unknown, ushrAbs, v,
  provenanceOf, withExecPhi, withProvenance, withVar
} from "./algebra/index.ts";


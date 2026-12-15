/**
 * Semantic decision layer for projection products (dts today; guard / schema /
 * standard / migrate later).
 *
 * Abs stays the only type representation. This layer holds the shared decisions that
 * were previously duplicated at projection boundaries:
 *   - entry evidence precedence (`Evidence<Abs>`: contract > annotation > observed join
 *     > degraded) and route selection;
 *   - a single widen policy entry (`widenForSite`) over the canonical implementations;
 *   - pure tuple / optional-slot / provenance decision helpers.
 *
 * It never reads products back into Abs and defines no universal IR.
 */
export {
  chooseContractOnlyParamRoute,
  chooseContractOnlyReturnRoute,
  chooseEntryRoute,
  contractFaceOf,
  contractParamsSupersedeHof,
  resolveEntryAbs,
  resolveEntryEvidence,
  type AbsEvidence,
  type AbsProvenance,
  type ContractOnlyParamRoute,
  type ContractOnlyParamRouteInput,
  type ContractOnlyReturnRoute,
  type ContractOnlyReturnRouteInput,
  type ContractParam,
  type DtsContractFace,
  type EntryAbsInput,
  type EntryAbsResolution,
  type EntryRoute,
  type EntryRouteInput,
} from "./evidence.ts";

export {
  dropUndefinedArmAbs,
  isCollapsibleTuple,
  isDeclaredAnyAbs,
  isEmptyTupleShape,
  isOptionalParamSlot,
  isWidenableLiteralAbs,
  optionalContractParamRenderAbs,
  optionalSlotPrototypeCollision,
  publishesDeclaredAnyAbs,
  type OptionalParamSlotInput,
  type TupleShapeView,
} from "./decisions.ts";

export {
  contractParamFace,
  contractReturnFace,
  contractSeedArgs,
  effectiveContractReturnFace,
  observedReturnFace,
  resolveDtsContractFace,
  shouldSeedDtsContractReturn,
  type FaceContext,
  type ParamFace,
} from "./contract-entry.ts";

export {
  widenForSite,
  type WidenSite,
  type WidenSiteOptions,
} from "./widen.ts";

/**
 * `@nudojs/harvester` — `@types` / `.d.ts` → Abs env harvesting.
 *
 * Low-level dts→Abs harvester (`harvestDts`) plus the orchestration layer
 * (package / auto / disk / json / to-abs / node) used by env-package authoring
 * and analysis auto-fill. Harvest is not a product CLI verb.
 */

export {
  harvestDts,
  emitEnvModule,
  MAX_HARVEST_TYPE_WORK,
  MAX_HARVEST_ABS_NODES,
  type HarvestedEnv,
} from "./harvest-dts.ts";

export {
  dtsToContractDraft,
  dtsPathToContractDraft,
  formatDtsContractDraft,
  type DtsContractDraft,
  type DtsExportDraft,
} from "./dts-contract-draft.ts";

export {
  harvestPackage,
  collectDtsFromEntry,
  formatHarvestSummary,
  lookupHarvested,
  resolvePackageRoot,
  type PackageHarvest,
} from "./harvest-package.ts";

export {
  barePackageName,
  collectBarePackages,
  autoHarvestModules,
  harvestPackageCached,
  clearHarvestCache,
  getHarvestCacheSize,
} from "./harvest-auto.ts";

export {
  depsCacheRoot,
  dtsClosureHash,
  harvestPackageWithDisk,
  readHarvestDisk,
  writeHarvestDisk,
  readHarvestEnvDisk,
  writeHarvestEnvDisk,
} from "./harvest-disk.ts";

export {
  absToHarvestSig,
  harvestSigToAbs,
  serializeHarvestJson,
  materializeHarvestJson,
  harvestCacheKey,
  writeHarvestDag,
  measureHarvestDag,
  materializeHarvestDag,
  harvestEnvWithinDiskBudget,
  MAX_HARVEST_DISK_DAG_NODES,
  MAX_HARVEST_DISK_DAG_BYTES,
  type HarvestJson,
  type HarvestSig,
  type HarvestDagJson,
  type HarvestDagLimits,
  type HarvestDagWriteResult,
} from "./harvest-json.ts";

export {
  packageHarvestToAbsModules,
  bareSpecToAbsModules,
  harvestedValueToAbs,
  clearSubpathCache,
} from "./harvest-to-abs.ts";

export {
  harvestNodeTypes,
  handwrittenNodeEnv,
  clearNodeHarvestCache,
  getNodeHarvestCacheSize,
  isHarvestNodeDisabled,
  HARVEST_NODE_DEFAULT_MAX_FILES,
  HARVEST_NODE_DEFAULT_MAX_MS,
  type NodeEnvResult,
  type HarvestNodeStats,
} from "./harvest-node.ts";

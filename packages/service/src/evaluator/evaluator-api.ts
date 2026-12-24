/**
 * `@nudojs/service/evaluator` — host API surface（宿主接入面），不是生产求值引擎。
 *
 * 生产求值是 Abs-native evaluator：`evalAbsModuleGraph` + `runTranspiled`
 * （见 `@nudojs/service/analysis` / `abs-modules-graph.ts` / `eval-run.ts`）。
 * TypeValue AST 解释器（evaluator.ts）已从生产路径删除；本子路径只保留
 * 宿主仍需要的 env/config/prototype 表与 CallRecord。
 */
import "../babel/register.ts";

export type { CallRecord } from "./call-record.ts";

export {
  BUILTIN_PROTOTYPE_METHOD_APPROXIMATIONS,
  describeAbsMember,
  builtinProtoMember,
  builtinProtoMemberNames,
} from "./builtins/builtin-prototype.ts";

export {
  loadEnvs,
  loadEnvsAsync,
  preloadPathEnvs,
  getPathEnvLoadErrors,
  getPathEnvDepContents,
  pathEnvPreloadFingerprint,
  absolutizeEnvSpec,
  type LoadedEnv,
} from "./env-loader.ts";

export {
  findProjectConfig,
  contractConfig,
  analysisConfig,
  checkConfig,
  diskCacheRoot,
  matchesEmitAllowlist,
  type NudoConfig,
  type ContractConfig,
  type AnalysisConfig,
  type CheckConfig,
  type AnalysisMode,
  type DiagnosticsLevel,
} from "./config.ts";

export {
  resolveNpmNudo,
  resolveNpmNudoDetailed,
  scanPackageContractManifest,
  type NpmNudoResolution,
  type PackageContractManifestScan,
} from "./resolve-npm.ts";

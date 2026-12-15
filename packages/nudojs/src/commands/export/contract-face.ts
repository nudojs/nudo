/**
 * export — 契约面 / 观测面：既有导出面兼容转出。
 *
 * 面计算 / 违约复核 / 种子回落决策已迁入 service 语义层
 * (`packages/service/src/emit/semantic/contract-entry.ts`)，CLI 只做薄装配。
 * 本模块保留原有公开导出，调用方无需改动。
 */
export {
  contractParamFace,
  contractReturnFace,
  contractSeedArgs,
  effectiveContractReturnFace,
  observedReturnFace,
  type FaceContext,
  type ParamFace,
} from "@nudojs/service/emit";

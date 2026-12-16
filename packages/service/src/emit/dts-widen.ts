/**
 * 兼容转出：拓宽实现已迁入语义层 `semantic/widen-rules.ts`（单一 owner）。
 * 保留本路径的既有导出面；新代码走 `semantic/index.ts` / `widenForSite`。
 */
export {
  slotAbsOf,
  widenModuleValueAbs,
  widenParamAbs,
  widenParamAbsInner,
  widenReturnAbs,
} from "./semantic/widen-rules.ts";

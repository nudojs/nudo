/**
 * 兼容转出：顶层字面量拓宽实现已迁入语义叶子
 * `semantic/widen-leaf.ts`（只依赖 core + `semantic/decisions.ts`）。
 * 新代码走 `semantic/index.ts` / 语义叶子；本路径保留既有导出面。
 */
export {
  widenLiteralToPrimAbs,
  widenTopLevelAbs,
} from "./semantic/widen-leaf.ts";

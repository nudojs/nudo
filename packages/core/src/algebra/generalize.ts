// ALIGN:cli-semantics → docs/design/cli-semantics.md §2
// 入口无约束参数已是 any（非 unknown）。展示层/文档仍常写 unknown——冲突在消费者，不在本文件。
/**
 * 真·generalize：在新鲜类型变量 α 上执行用户函数，归纳多态签名，
 * 并支持调用点实例化。
 *
 * - generalize 保留 term 结构（λα. α+1）
 * - 调用点实例化把 α 换成具体 Abs 后再求值
 * - `.ts` 注解映射出的**开放对象** Abs 打 `markKeySetOpenAbs`（键集不完备）
 *   标记，嵌套对象槽递归同口径 ⇒ Object.keys/values/entries 不折成错精确；
 *   标记只落在新建 Abs 上，共享 Shape 不被污染。
 *
 * 实现按子域拆分在 `algebra/generalize/*`；本文件是薄 facade，保持既有
 * 导入路径、导出名与 reset 组合语义不变。
 */

import { resetFnFpCache } from "./key/fn-fp.ts";
import { resetHashSourceCache } from "./key/hash-source.ts";
import { resetFnSummaryCache } from "./key/fn-summary.ts";
import { resetKeepTsAstCache } from "./generalize/ast-cache.ts";
import { resetGeneralizeMemoCache } from "./generalize/memo.ts";
import { clearReceiverMemos } from "./generalize/receiver.ts";
import { clearEvalRunMemo } from "./generalize/run-memo.ts";

// Abs 键 / α-rename → generalize-key.ts
export {
  type VarRename,
  type InstHit,
  termKey,
  predKey,
  absKeyInner,
  collectTermVars,
  collectPredVars,
  collectAbsVars,
  collectAbsFreeVars,
  renameTerm,
  renamePred,
  renameAbs,
  renameShape,
  instantiateMemoKey,
  alphaRenameResult,
} from "./key/generalize-key.ts";

export {
  injectForFunctionScope,
  type EvalRunIsolation,
} from "./generalize/run-memo.ts";

export { entryIsolationOf } from "./generalize/isolation.ts";

export {
  ctorParamCountOf,
  ctorParamAbsArgs,
  buildEntryDomain,
  type EntryParamDomain,
  type EntryDomain,
} from "./generalize/entry-domain.ts";

export {
  classMemberIsGetter,
  classMethodIsStatic,
  classMethodNameOf,
  objectMemberIsGetter,
} from "./generalize/class-members.ts";

export { entrySelfReferenceCount } from "./generalize/class-entry.ts";

export {
  getGeneralizeMemoSize,
  evictGeneralizeMemoForPaths,
} from "./generalize/memo.ts";

export type { TypeParam, PolyFn } from "./generalize/types.ts";

export { extractFn } from "./generalize/extract.ts";

export { generalizeFromAst } from "./generalize/generalize-from-ast.ts";

export { entryEvalArgsOf } from "./generalize/param-domains.ts";

export { entryThisReceiverOf } from "./generalize/receiver.ts";

export {
  listFunctionNames,
  buildArgsFromAssume,
} from "./generalize/observe.ts";

export function resetGeneralizeMemo(): void {
  resetGeneralizeMemoCache();
  resetFnFpCache();
  resetHashSourceCache();
  // ABS-10：跨实例后置摘要同属 generalize 缓存栈（reset 是显式失效钩子；
  // 不清会让重跑拿到上一轮的共享 Abs 对象 ⇒ 跨轮状态复用）。
  resetFnSummaryCache();
  // BUG-056：evaluator 的 run 表同样要清（活模块状态，跨轮不可复用）
  clearEvalRunMemo();
  // BUG-133：`this:` 接收者解析 memo（按源确定性；跨轮清掉避免持有旧 Abs
  // 与整源 keepTs AST）
  clearReceiverMemos();
  resetKeepTsAstCache();
}

/**
 * Per-target CLI isolation: clear live Abs/run/memo state between independent
 * check targets while keeping immutable source-derived facts (parse ASTs,
 * fn fingerprints, receiver facts). Those facts are deterministic functions of
 * unchanged source text and never carry evaluator state, so recomputing them
 * for every file only adds O(pool-size) invalidation scans without changing
 * observed budgets or diagnostics.
 */
export function resetGeneralizeMemoForTarget(): void {
  resetGeneralizeMemoCache();
  resetHashSourceCache();
  resetFnSummaryCache();
  clearEvalRunMemo();
}

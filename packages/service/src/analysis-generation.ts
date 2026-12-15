/**
 * 分析代际：每次（非 memo 命中的）整文件分析开始时前进一步。
 *
 * 只服务于缓存条目的冷热判定——条目记下「最后一次被用到时是第几代」，内存
 * 预算触发释放时逐出「最近一代没被用过」的条目（见 analysis-memory-budget.ts）：
 * 同目录的连续文件共享依赖图，每个文件都会命中的条目是热的、留下；很久以前
 * 分析过的文件的依赖是冷的、逐出。按 LRU 条数封顶做不到这件事——512 条依赖
 * 模块条目里，一个包入口条目就能占几百 MB。
 *
 * 前进点在 analyzeFileUncached（真分析的唯一入口）：memo 命中的边界不前进，
 * 否则两次真分析之间夹一次命中就会让上一轮真分析的条目被当成冷的。
 *
 * 无依赖的叶子模块：abs-modules-graph 与 analysis-memory-budget 都引它，避免
 * 两者互相 import 成环。
 */
let generation = 0;

/** 当前代际 = 最近一次真分析所在的代 */
export function analysisGeneration(): number {
  return generation;
}

export function advanceAnalysisGeneration(): number {
  return ++generation;
}

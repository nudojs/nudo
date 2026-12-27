/**
 * 会话缓存失效入口（宿主契约的唯一接线点）。
 * 契约文档：docs/design/cache-invalidation.md；测试锚 cache-invalidation-contract.test.ts。
 *
 * 内容指纹已进 analysisFileCacheKey / eval depKey / fnDepSeg / abs-module 子树
 * 指纹（常规编辑——含传递依赖——自然 miss，DESIGN-002）；宿主主动逐出仍是义务
 * ——path-env 进程全局须清、abs-module 条目**自身**的 mtime+size 指纹盖不住
 * 「同 size + 同 mtime」编辑、自定义 loader / 截断指纹需要安全网。
 * LSP 走定向逐出；CLI watch / vite-plugin 走这里。
 */
import {
  resetGeneralizeMemo,
  resetCheckSourceMemo,
  resetNudoModuleExecCache,
  resetParseSourceCache,
} from "@nudojs/core";
import {
  clearDepGraphCache,
  clearPureCallMemo,
  clearPureMemo,
  evictDepGraphFiles,
} from "@nudojs/core/internal";
import { clearAbsModuleCache, evictAbsModuleCacheFiles } from "./abs-modules-graph.ts";
import { clearEvalCache, evictEvalCacheForFiles, trimEvalCache } from "./eval-run.ts";
import {
  clearAnalysisFileCache,
  evictAnalysisFileCacheForFiles,
  markAnalysisFileCacheStaleForFiles,
  trimAnalysisFileCache,
} from "./analysis-file-cache.ts";
import {
  clearFnAnalysisCache,
  evictFnAnalysisCacheForFiles,
  trimFnAnalysisCache,
} from "./fn-analysis-cache.ts";
import { clearPathEnvCaches } from "./evaluator/env-loader.ts";
import { clearHarvestCache, clearNodeHarvestCache, clearSubpathCache } from "@nudojs/harvester";
import { evictProjectConfigMemo } from "./evaluator/config.ts";
import { clearBabelTransformCache } from "./babel/transform.ts";
import {
  getSessionCacheLimits,
  setSessionCacheFromProject,
  type SessionCacheLimits,
} from "./session-cache-limits.ts";
import type { NudoConfig } from "./evaluator/config.ts";

/**
 * 依赖内容变更后：按入口文件定向逐出 service 层缓存。
 * 调用方应传「以这些文件为入口」的路径（脏集里的 dependents），
 * 而不是变更的 dep 文件本身——dep 自己 source 变了会自然 miss；
 * 中间模块的传递依赖变更由 absModuleCache 条目自带的子树内容指纹
 * 复核兜住（DESIGN-002），宿主无需逐出中间模块。
 * 残余缺口：absModuleCache 条目自身仍按 mtime/size 键控——「同 size + 同 mtime」
 * 编辑需再 evictAbsModuleCacheFiles([depPath]) 或 clearAnalysisSessionCaches。
 */
export function evictAnalysisCachesForFiles(files: string[]): void {
  if (files.length === 0) return;
  evictEvalCacheForFiles(files);
  markAnalysisFileCacheStaleForFiles(files);
  evictFnAnalysisCacheForFiles(files);
  evictAbsModuleCacheFiles(files);
  evictDepGraphFiles(files);
  // path-env factory 进程全局且 sync analyze 不 mtime 失效：定向逐出若不
  // 清它，新 dep-hash 键会被旧 defineEnv 投毒（只 follow evictForDependents
  // 的宿主契约必须安全）。下次 async preload 会按 mtime 重建。
  clearPathEnvCaches();
}

/**
 * 清空全部会话级分析缓存（service + core）。
 * 适用于：CLI watch 增量批前、vite buildStart / watchChange、测试隔离。
 * 比定向逐出重，但保证无陈旧命中；单次 analyze 内部的 per-fn / generalize
 * memo 不受影响（它们在同一轮里先写后读）。
 */
export function clearAnalysisSessionCaches(): void {
  clearAnalysisSessionCachesWithOptions(false);
}

/**
 * 与 {@link clearAnalysisSessionCaches} 同口径，但保留跨入口复用的依赖模块
 * 求值层（`absModuleCache`）——内存预算的渐进式全清：先丢解析/收割/逐文件
 * memo 与冷依赖模块，只有活跃堆仍达预算时才由调用方再清模块层。热依赖模块
 * 是相邻文件重建代价最高的一部分（整棵依赖图重新 parse + 求值），能在预算内
 * 留下时不应无故丢弃。
 */
export function clearAnalysisSessionCachesKeepingModules(): void {
  clearAnalysisSessionCachesWithOptions(true);
}

function clearAnalysisSessionCachesWithOptions(preserveAbsModules: boolean): void {
  clearEvalCache(); // cascades analysis-file + fn-analysis
  clearDepGraphCache();
  if (!preserveAbsModules) clearAbsModuleCache();
  clearPathEnvCaches();
  // 子路径导出表（harvest-to-abs 的 32 条 LRU）由缓存 env 派生，随 harvest 缓存一并丢弃
  clearSubpathCache();
  // harvest 进程内缓存与宿主会话同生命周期（此前 clearHarvestCache/
  // clearNodeHarvestCache 全仓只有测试调用，中途安装/变更 @types 不可见）：
  // harvest-auto 的 pkg walk 缓存（含 null 占位）与 harvest-node 的
  // @types/node 结果（含 not-found 钉死条目）一并丢弃，重新 harvest。
  clearHarvestCache();
  clearNodeHarvestCache();
  // findProjectConfig 目录链 memo（mtime 自校验；显式清覆盖「同 size+同 mtime」写入）
  evictProjectConfigMemo();
  // 工具链转译配置（Babel config / 插件）变更或显式重置：编译单元与配置缓存
  // 一并丢掉，避免旧插件链生成的求值代码跨轮复用。
  clearBabelTransformCache();
  resetGeneralizeMemo();
  resetCheckSourceMemo();
  resetNudoModuleExecCache();
  // pure memo 同会话生命周期（防 LSP 长会话无界膨胀）
  clearPureMemo();
  clearPureCallMemo();
  // 宿主的派生缓存（LSP analysisCache 等）与本层同生命周期
  for (const listener of sessionCacheClearListeners) listener();
}

/**
 * 会话缓存清空的监听器——`clearAnalysisSessionCaches` 的每次调用（共享写边界、
 * 项目配置变更、宿主显式清空）都通知。持有**派生数据**的宿主据此同步丢弃：
 * LSP 按文档 analysisCache 条目里的活 Abs（bindings / nodeAbsMap）引用的就是会被
 * 就地改写的收割单例。返回取消函数。
 */
const sessionCacheClearListeners = new Set<() => void>();

export function onAnalysisSessionCachesCleared(listener: () => void): () => void {
  sessionCacheClearListeners.add(listener);
  return () => {
    sessionCacheClearListeners.delete(listener);
  };
}

/**
 * 接线 package.json#nudo.sessionCache（进程内 LRU 上限）并立刻 trim。
 * 优先级：显式 setSessionCacheLimits > env `NUDO_CACHE_MAX_FILES|FNS|EVALRUNS`
 * > 此层 > 默认（见 session-cache-limits）。
 */
export function applySessionCacheConfig(config: NudoConfig | null | undefined): SessionCacheLimits {
  setSessionCacheFromProject(config?.sessionCache);
  const limits = getSessionCacheLimits();
  trimAnalysisFileCache();
  trimFnAnalysisCache();
  trimEvalCache();
  return limits;
}

/** 比 clearAnalysisSessionCaches 更彻底：再丢 AST LRU（测试 / 进程复用场景） */
export function resetAllAnalysisCaches(): void {
  clearAnalysisSessionCaches();
  resetParseSourceCache();
}

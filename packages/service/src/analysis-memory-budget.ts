/**
 * 分析内存预算：多文件批处理（CLI 扫目录）与长会话下，缓存驻留的**按字节**上界。
 *
 * 会话级缓存都按**条数**封顶（整文件结果 64 / 函数 1024 / 求值运行 32 / 依赖
 * 模块 512 / harvest 128），条目大小却相差三个量级：一个包的依赖图在解析层
 * （AST 缓存，上限 32M 字符）与收割层（d.ts → Abs）各驻留几百 MB，一个包入口
 * 的依赖模块条目也是几百 MB。条数上限约束不住字节量 ⇒ 大仓扫描随「见过的包」
 * 累加，直到 V8 堆上限 abort（exit 134，一份报告都出不来）。
 *
 * 口径：在**每文件分析的边界**判一次——`heapUsed` 低于预算直接过（零开销）；
 * 否则先强制一次 V8 全量 GC，按**真实活跃堆**判（`heapUsed` 含未回收垃圾，
 * 重文件分析后可达活跃堆的两倍，直接拿它判会让重文件区几乎每个边界都
 * 「超预算」）。活跃堆达到预算就做一次冷释放——只丢「最近一轮分析没用到」
 * 的东西：
 *
 * 1. 解析层 + 收割层整个丢弃。它们只在求值新模块时被读，热路径（依赖已在
 *    模块求值缓存里）不读 ⇒ 丢掉不逼出重建；它们占单包依赖图驻留的八成，
 *    一个重文件就能新增几百 MB。
 * 2. 整文件 / 求值器 memo（eval cache 及其级联的整文件、函数级分析 memo）
 *    整个丢弃：里面装的是**别的文件**的分析结果，批处理里不会再读（watch /
 *    LSP 重分析同一文件时重算）。一个重文件的求值结果就是几十 MB。
 * 3. 模块求值层只逐出**冷条目**（上一轮分析没碰过的，按 analysis-generation
 *    判定）。同目录的连续文件共享依赖图，每轮都命中的条目留下——实测这一层
 *    整体清空会把同目录下一个文件从 3.6 s 拖到 15.9 s，按冷热逐出则不付重建。
 *
 * - 两次释放（以及两次强制 GC 判定）至少间隔 {@link RELEASE_COOLDOWN_FILES} 个
 *   文件：强制 GC 有停顿，不必每个文件都判。
 * - 冷释放之后活跃堆仍达预算、连续 {@link FULL_RESET_AFTER_WINDOWS} 个窗口
 *   ⇒ 残留不在冷条目里（热条目本身 / memo）⇒ 升级为渐进式全清：先逐出冷
 *   依赖模块并清空全部非模块会话缓存（解析/收割/memo），复判活跃堆；落回预算
 *   内则保留热依赖模块（省去相邻文件整棵依赖图重建），否则再清空模块层，
 *   让下一个文件从最小的底座开始。
 *
 * 判定是精确的（GC 后的活跃堆），预算可以定得低：缺省只是堆上限的四分之一。
 * 冷释放便宜且不伤热路径——多释放几次只是多解析几个新模块；漏释放才是 OOM。
 * 单个文件分析自身的瞬时峰值不在预算管辖内（分析中途无法让出）。
 *
 * 同根的另一半：接了预算的异步入口先让出一个宏任务（{@link yieldAnalysisMacrotask}）。
 * V8 的 WeakRef 保活表要到微任务队列清空才清空，纯 await 衔接的批处理循环永不清空
 * ⇒ 引擎用弱引用持有的 live import 表 / pure memo / 类值连同它们钉住的模块上下文
 * 整批保活，任何缓存释放都碰不到（实测 200 文件后全清仍驻留 1.3 GB，让出后 0.3 GB）。
 *
 * 宿主契约：默认不启用（预算 undefined）。一次性批处理宿主（CLI）与长会话宿主
 * 用 {@link setAnalysisMemoryBudget} 接线；缺省预算取
 * {@link defaultAnalysisMemoryBudgetBytes}（V8 堆上限的四分之一）。
 */
import { getHeapStatistics, setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { resetParseSourceCache } from "@nudojs/core";
import {
  clearHarvestCache,
  clearNodeHarvestCache,
  clearSubpathCache,
} from "@nudojs/harvester";
import { analysisGeneration } from "./analysis-generation.ts";
import {
  clearAbsModuleCache,
  evictAbsModuleCacheUntouchedSince,
} from "./abs-modules-graph.ts";
import { clearEvalCache } from "./eval-run.ts";
import { clearAnalysisSessionCachesKeepingModules } from "./session-cache.ts";

const RELEASE_COOLDOWN_FILES = 2;
const FULL_RESET_AFTER_WINDOWS = 2;

/** 一次边界检查的结果：没释放 / 冷释放 / 整个会话缓存清空 */
export type AnalysisMemoryRelease =
  | { kind: "none" }
  | { kind: "cold"; heapUsedBytes: number; budgetBytes: number; evictedModules: number }
  | { kind: "all"; heapUsedBytes: number; budgetBytes: number };

type ReleasedAnalysisMemory = Exclude<AnalysisMemoryRelease, { kind: "none" }>;

let budgetBytes: number | undefined;
let boundariesSinceRelease = RELEASE_COOLDOWN_FILES;
let pressuredWindows = 0;
let releaseCount = 0;
const releaseListeners = new Set<(release: ReleasedAnalysisMemory) => void>();

const NO_RELEASE: AnalysisMemoryRelease = { kind: "none" };

/**
 * 强制一次 V8 全量 GC。宿主没开 `--expose-gc` 时在运行期打开该旗标取 `gc`
 * （只有疑似超预算时才调用：一次停顿换一个可信的活跃堆读数）。
 */
let forcedGc: (() => void) | undefined;
const originalMemoryUsage = process.memoryUsage;

/** `process.memoryUsage().heapUsed` equivalent without building the full object. */
function currentHeapUsedBytes(): number {
  // Tests/hosts may replace process.memoryUsage to control heap readings; keep
  // honoring that hook exactly. Otherwise v8.getHeapStatistics().used_heap_size
  // is the same heap metric at a fraction of the cost.
  if (process.memoryUsage !== originalMemoryUsage) {
    return process.memoryUsage().heapUsed;
  }
  return getHeapStatistics().used_heap_size;
}

function forceMajorGc(): void {
  forcedGc ??= (() => {
    try {
      setFlagsFromString("--expose-gc");
      const gc = runInNewContext("gc");
      return typeof gc === "function" ? (gc as () => void) : () => {};
    } catch {
      return () => {};
    }
  })();
  forcedGc();
}

/**
 * 缺省预算：V8 堆上限的四分之一——留出的四分之三是单文件分析的瞬时余量
 * （重文件分析中途的活跃堆可达 2 GB 量级）。
 */
export function defaultAnalysisMemoryBudgetBytes(): number {
  return Math.floor(getHeapStatistics().heap_size_limit / 4);
}

/**
 * 接线内存预算（字节）。传 undefined / 非正数 / 非有限数 = 关闭。
 * 关闭时分析边界零开销。
 */
export function setAnalysisMemoryBudget(bytes: number | undefined): void {
  budgetBytes =
    bytes !== undefined && Number.isFinite(bytes) && bytes > 0 ? bytes : undefined;
  boundariesSinceRelease = RELEASE_COOLDOWN_FILES;
  pressuredWindows = 0;
}

export function getAnalysisMemoryBudget(): number | undefined {
  return budgetBytes;
}

/** 是否接线了预算（宿主用它在分析边界决定是否让出宏任务） */
export function isAnalysisMemoryBudgetArmed(): boolean {
  return budgetBytes !== undefined;
}

/**
 * 让出一个宏任务（setImmediate）。
 *
 * V8 的 WeakRef「保活表」要到微任务队列清空才清空（WeakRef 的创建与解引用都把
 * 目标加进表里）。纯 `await` 衔接的批处理循环永远不清空微任务队列 ⇒ 整个批处理
 * 期间，被 WeakRef 持有过的大对象图（live import 表、pure memo 实例、类值……
 * 连同它们钉住的模块上下文与 Abs 图）全部保活——GC 与清缓存都放不掉。实测
 * 200 个文件后全清 + GC 仍驻留 1.3 GB，每个文件边界让出一次宏任务后是 0.3 GB。
 *
 * 接线了预算的宿主在每个异步分析入口让一次：也是让强制 GC 的读数反映真实活跃堆。
 */
export function yieldAnalysisMacrotask(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

/** 进程内累计释放次数（诊断 / 测试） */
export function getAnalysisMemoryReleaseCount(): number {
  return releaseCount;
}

/** 每次释放后通知（CLI 把它打到 stderr）。返回取消函数 */
export function onAnalysisMemoryRelease(
  listener: (release: ReleasedAnalysisMemory) => void,
): () => void {
  releaseListeners.add(listener);
  return () => {
    releaseListeners.delete(listener);
  };
}

/**
 * 文件分析边界上的压力检查（每次整文件分析之前、读任何会话缓存之前调用；
 * 由异步入口带进来的嵌套同步入口不调）。未接线预算 ⇒ 恒 `{ kind: "none" }`。
 */
export function releaseAnalysisCachesUnderMemoryPressure(): AnalysisMemoryRelease {
  if (budgetBytes === undefined) return NO_RELEASE;
  if (boundariesSinceRelease < RELEASE_COOLDOWN_FILES) {
    boundariesSinceRelease++;
    return NO_RELEASE;
  }
  if (currentHeapUsedBytes() < budgetBytes) {
    pressuredWindows = 0;
    return NO_RELEASE;
  }
  // 堆占用含未回收垃圾（重文件分析后可达活跃堆的两倍）：先强制一次全量 GC，
  // 按真实活跃堆判——否则重文件区几乎每个边界都「超预算」，白白释放乃至全清。
  forceMajorGc();
  const liveBytes = currentHeapUsedBytes();
  if (liveBytes < budgetBytes) {
    pressuredWindows = 0;
    return NO_RELEASE;
  }
  let release: ReleasedAnalysisMemory;
  if (pressuredWindows + 1 >= FULL_RESET_AFTER_WINDOWS) {
    // 渐进式全清：先逐出冷依赖模块 + 全部非模块会话缓存（解析/收割/逐文件
    // memo/pure memo 等），再按真实活跃堆复判。热依赖模块是相邻文件重建代价
    // 最高的一层（整棵依赖图重新 parse + 求值）；非模块层已让活跃堆落回预算
    // 内时保留热模块，冷释放语义与 stderr 口径不变。只有仍达预算才真正清空
    // 模块层（kind: "all"，保证预算安全）。
    const evictedModules = evictAbsModuleCacheUntouchedSince(analysisGeneration());
    resetParseSourceCache();
    clearAnalysisSessionCachesKeepingModules();
    forceMajorGc();
    const afterNonModule = currentHeapUsedBytes();
    if (afterNonModule < budgetBytes) {
      release = {
        kind: "cold",
        heapUsedBytes: liveBytes,
        budgetBytes,
        evictedModules,
      };
      pressuredWindows++;
    } else {
      clearAbsModuleCache();
      release = { kind: "all", heapUsedBytes: afterNonModule, budgetBytes };
      pressuredWindows = 0;
    }
  } else {
    release = { kind: "cold", heapUsedBytes: liveBytes, budgetBytes, evictedModules: 0 };
    resetParseSourceCache();
    clearHarvestCache();
    clearNodeHarvestCache();
    clearSubpathCache();
    // 整文件 / 求值器 memo 装的是**别的文件**的分析结果：批处理里不会再读
    // （watch / LSP 重分析同一文件时重算）。一个重文件的求值结果就是几十 MB。
    clearEvalCache();
    // since = 当前代际：最近一轮真分析用过的条目留下，其余逐出
    release.evictedModules = evictAbsModuleCacheUntouchedSince(analysisGeneration());
    pressuredWindows++;
  }
  boundariesSinceRelease = 0;
  releaseCount++;
  for (const listener of releaseListeners) listener(release);
  return release;
}

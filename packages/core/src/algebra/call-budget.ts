/**
 * 调用预算 + 截断观测（求值引擎共享面）。
 * 抽象求值对递归做展开而非不动点：参数类型每层变形（fac(n-1)）时
 * cycle key 不重复，必须靠深度/总调用数封顶。超限结果 conf=opaque。
 */
import type { Abs } from "./abs.ts";
import { abs } from "./abs.ts";
import { litKeyString, termToString } from "./term.ts";
import { predToString } from "./pred.ts";
import { parseSource } from "./parse-source.ts";
import {
  createScopedSlot,
  createScopedStateSlot,
  registerCollectorScopeParticipant,
} from "./collector-scope.ts";

export const MAX_CALL_DEPTH = 64;
/**
 * 宿主栈安全上限（BUG-172）：`@nudo:budget depth=` 只能把**抽象预算**
 * 抬高，但每层抽象调用仍对应真实宿主栈帧；抬过本值会在预算守卫触发
 * **之前**打爆宿主栈（`RangeError: Maximum call stack size exceeded` ⇒
 * `nudo:internal`，门禁不可判定）。旧实现无钳制 ⇒ 用户按工具建议
 * （观测深度 ×2）加预算，第三次必崩。
 *
 * 取值留足余量：本仓实测 240 层稳定、256 层起崩（Node 24）；192 既覆盖
 * 常规深递归，又给不同宿主栈余量留出 ~25% 安全边际。需要更深递归的
 * 代码应改结构 / 声明契约，而不是继续抬预算。
 */
export const MAX_SAFE_CALL_DEPTH = 192;
/** 与 B 命名调用（calls.ts MAX_EVAL_TOTAL_CALLS）同阀：病态展开下 200k 级不可接受 */
export const MAX_TOTAL_CALLS = 20_000;

/**
 * 调用截断归因（issue #158）：
 * - `cycle`：同 name+arg 指纹的调用已在栈上——**不是预算**，抬高
 *   `@nudo:budget` 永远解不开（数据依赖自递归在抽象层就是不动点）；
 * - `depth` / `calls`：真预算超限，`@nudo:budget` 可抬。
 */
export type AbsTruncationReason = "cycle" | "depth" | "calls";

type CallIdTable = { ids: WeakMap<object, string>; seq: number };
const callIdTableSlot = createScopedStateSlot<CallIdTable>({
  init: () => ({ ids: new WeakMap(), seq: 0 }),
  publish: false,
});
/** 本轮是否发生循环迭代预算截断（#loop-iterations；与调用预算不同轴） */
const loopTruncatedSlot = createScopedStateSlot<boolean>({
  init: () => false,
});
/** 调用截断原因集合（A+B 经 noteAbsTruncation 单点收集；宿主入口重置） */
const truncReasonsSlot = createScopedStateSlot<Set<AbsTruncationReason>>({
  init: () => new Set(),
});

/**
 * 试算期截断观测静默开关：**可能被整体丢弃**的试算（见
 * {@link withSpeculativeEvalObservability}）不得在观测面留账。
 */
const truncNoteQuietSlot = createScopedSlot<boolean>(() => false);

/**
 * 隔离试算（`runSpeculativeEvalTrial`）的**自身**截断轴记录。
 *
 * 与共享观测面的 latch 分开：宿主此前可能已经截断过（`forkTruncated` /
 * `loopTruncated` / `unionTruncated` 为 true），不能拿「试算后是否为 true」
 * 判断这次试算有没有撞上限——那样会把被截断的试算结果当成可用证据。
 */
type TrialTruncation = { fork: boolean; loop: boolean; union: boolean };
const trialTruncationSlot = createScopedSlot<TrialTruncation | null>(() => null);

function noteTrialTruncation(axis: keyof TrialTruncation): void {
  const trial = trialTruncationSlot.get();
  if (trial !== null) trial[axis] = true;
}

/**
 * 循环迭代预算截断（两段 maxIters 抽象 / MAX_CONCRETE_LOOP_ITERS 硬上限
 * 仍未终止）。与调用预算不同轴：`@nudo:budget calls=/depth=` 抬不动它，
 * 不进 reasons——但计入 truncated 可观测（诊断与 budget 块不得矛盾）。
 */
export function noteLoopTruncation(label: string): void {
  noteTrialTruncation("loop");
  if (truncNoteQuietSlot.get()) return;
  loopTruncatedSlot.set(true);
  noteAbsTruncation(label);
}

/**
 * 试算期（speculative eval）观测隔离：把一次**可能被调用方丢弃**的试算
 * 对共享观测面的写入整体回滚——截断观测（collector + 原因集 + 循环/fork
 * 截断旗标）静默，fork 计数（会话计数与观测累计）恢复原值。
 *
 * 为什么必须回滚（#158）：试算被丢弃时调用方回落成「不评估」，于是签名
 * 说没算过、budget/诊断却说算到被截断——这正是 #158 禁止的自相矛盾
 * （`truncated:false` 与 `nudo:recursion-truncated` 不得共存，反之亦然）。
 * 调用预算实例由调用方自带（exec/calls.ts 的 runEvalCallBudgetTrial 换
 * 一次性实例），故本函数只管**共享**面。
 */
export function withSpeculativeEvalObservability<R>(body: () => R): R {
  const prevQuiet = truncNoteQuietSlot.get();
  const loopTruncated = loopTruncatedSlot.get();
  const forkState = forkBudgetSlot.get();
  const forkCount = forkState.count;
  const forkObs = forkState.obs;
  const forkNoted = forkState.noted;
  const summarySuspended = evalSummarySuspendedSlot.get();
  truncNoteQuietSlot.set(true);
  evalSummarySuspendedSlot.set(true);
  try {
    return body();
  } finally {
    truncNoteQuietSlot.set(prevQuiet);
    evalSummarySuspendedSlot.set(summarySuspended);
    loopTruncatedSlot.set(loopTruncated);
    forkState.count = forkCount;
    forkState.obs = forkObs;
    forkState.noted = forkNoted;
  }
}

/** 调用预算上限（@nudo:budget 可逐函数抬高；默认 = 全局常量） */
export type CallBudgetLimits = {
  maxDepth: number;
  maxCalls: number;
};

/** 预算状态机快照（A/B 两实例同形；A 上屏 callReasons，B 上屏 evalReasons） */
export type CallBudgetStats = {
  /** 进入次数（观测累计；宿主入口内跨执行会话累计）；calls 截断时 = 触发时计数（== 触发时生效上限） */
  calls: number;
  /** 当前生效上限；calls 截断时 = 触发时生效上限 */
  maxCalls: number;
  callTruncated: boolean;
  cycleTruncated: boolean;
  /** 最大进入深度；depth 截断时 = 触发时深度（== 触发时生效上限） */
  depth: number;
  /** 当前生效 depth 上限；depth 截断时 = 触发时生效上限 */
  maxDepth: number;
  /** 本实例截断原因（稳定排序） */
  reasons: AbsTruncationReason[];
};

export type CallBudget = {
  /** 当前进入深度（只读；resetSession 后归零） */
  readonly depth: number;
  /** 进入调用：cycle/超限 → 返回原因（并上报截断）；未命中 → undefined */
  enter(key: string, label: string): AbsTruncationReason | undefined;
  /** 只读探测：同 key 现在进入会否被 cycle/depth/calls 拦截（不改任何计数/观测） */
  wouldTruncate(key: string): AbsTruncationReason | undefined;
  exit(): void;
  /** 新执行会话：只清 depth/totalCalls/activeKeys（观测累计与上限保留） */
  resetSession(): void;
  /** 观测累计清零（宿主入口） */
  resetObservability(): void;
  /** 全清：会话计数 + 观测累计 + 上限回默认 */
  reset(): void;
  getLimits(): CallBudgetLimits;
  setLimits(limits: Partial<CallBudgetLimits>): void;
  getState(): { depth: number; totalCalls: number; activeKeys: number };
  stats(): CallBudgetStats;
  /**
   * 记账一次**外部判定**的预算截断（试算探针撞 depth/calls ⇒ 调用方
   * 回落 fail-closed ⇒ 该截断就是本次求值被放弃的原因，必须回到宿主
   * 观测面）。
   *
   * 与 {@link CallBudget.enter} 的区别：enter 是**本实例自己**撞守卫时
   * 顺带记账；本方法把别处（一次性试算实例）判定的截断记到**本实例**
   * 的生效上限上——试算的内部阈值是实现细节，不得上屏（否则上屏的
   * 「depth 5/5」既不是宿主预算、也不是用户能调的旋钮）。
   *
   * 计数口径与 enter 一致：depth ⇒ 计数/上限取**本实例生效上限**
   * （`@nudo:budget` 覆盖亦如实），calls ⇒ 同理取生效 calls 上限。
   *
   * 只进**预算面**（本实例 reasons + 共享原因集），**不**触发诊断
   * collector：诊断归因（cycle vs 预算，#158）必须由真正跑那条求值的
   * 路径上报。
   */
  noteTruncation(reason: "depth" | "calls"): void;
};

/**
 * 调用预算状态机（A 抽象调用 / B 命名调用各一实例）。
 *
 * 归因顺序 = 守卫顺序（cycle 先于 depth 先于 calls）：同指纹调用已在栈上
 * 时无论预算多深都会立即截断——报 cycle 而不是预算（#158）。
 *
 * 两个计数轴：
 * - 会话计数（depth/totalCalls/activeKeys）——B 在 enterEvalCallBudgetSession
 *   最外层清零（新会话拿满额度）；
 * - 观测累计（observedCalls/截断旗标/reasons/最大深度/depth 截断现场）——
 *   会话切换**不**清，宿主入口（resetAbsCallBudget / resetEvalCallBudget）
 *   才清：stats 必须反映整个宿主入口，而不是最后一个会话。
 */
export function createCallBudget(config: CallBudgetLimits): CallBudget {
  const defaultMaxDepth = config.maxDepth;
  const defaultMaxCalls = config.maxCalls;
  let depth = 0;
  let totalCalls = 0;
  let activeKeys: string[] = [];
  // 活跃键成员查询用 Set（enter/wouldTruncate 每调用两次查栈）：
  // 数组仍保留 LIFO push/pop，exit 弹出栈顶后同步从 Set 删除。
  let activeKeySet = new Set<string>();
  let maxDepthLimit = defaultMaxDepth;
  let maxCallsLimit = defaultMaxCalls;
  // 观测累计（跨执行会话；宿主入口才清）
  let observedCalls = 0;
  let callTruncated = false;
  let cycleTruncated = false;
  const reasons = new Set<AbsTruncationReason>();
  let maxDepthSeen = 0;
  let depthTruncDepth: number | null = null;
  let depthTruncLimit: number | null = null;
  let callsTruncCalls: number | null = null;
  let callsTruncLimit: number | null = null;

  const resetSession = (): void => {
    depth = 0;
    totalCalls = 0;
    activeKeys = [];
    activeKeySet.clear();
  };
  const resetObservability = (): void => {
    observedCalls = 0;
    callTruncated = false;
    cycleTruncated = false;
    reasons.clear();
    maxDepthSeen = 0;
    depthTruncDepth = null;
    depthTruncLimit = null;
    callsTruncCalls = null;
    callsTruncLimit = null;
  };

  return {
    get depth(): number {
      return depth;
    },
    enter(key: string, label: string): AbsTruncationReason | undefined {
      const reason: AbsTruncationReason | undefined = activeKeySet.has(key)
        ? "cycle"
        : depth >= maxDepthLimit
          ? "depth"
          : totalCalls >= maxCallsLimit
            ? "calls"
            : undefined;
      if (reason) {
        callTruncated = true;
        reasons.add(reason);
        if (reason === "cycle") cycleTruncated = true;
        // depth 截断现场（首次）：depth 计数上屏必须用触发时的深度/上限对，
        // 否则 @nudo:budget 覆盖期间触发、恢复后快照会显示「未到顶」
        if (reason === "depth" && depthTruncDepth === null) {
          depthTruncDepth = depth;
          depthTruncLimit = maxDepthLimit;
        }
        // calls 截断现场（首次）：同上——calls 计数上屏必须用触发时的
        // 计数/上限对（未到顶却标 truncated 是自相矛盾）
        if (reason === "calls" && callsTruncCalls === null) {
          callsTruncCalls = totalCalls;
          callsTruncLimit = maxCallsLimit;
        }
        noteAbsTruncation(label, reason);
        return reason;
      }
      activeKeys.push(key);
      activeKeySet.add(key);
      depth++;
      if (depth > maxDepthSeen) maxDepthSeen = depth;
      totalCalls++;
      observedCalls++;
      return undefined;
    },
    wouldTruncate(key: string): AbsTruncationReason | undefined {
      return activeKeySet.has(key)
        ? "cycle"
        : depth >= maxDepthLimit
          ? "depth"
          : totalCalls >= maxCallsLimit
            ? "calls"
            : undefined;
    },
    exit(): void {
      // 禁止负数：嵌套 reset 后 exit 会把 depth 打穿
      if (depth > 0) depth--;
      if (activeKeys.length > 0) {
        const top = activeKeys.pop()!;
        activeKeySet.delete(top);
      }
    },
    resetSession,
    resetObservability,
    reset(): void {
      resetSession();
      resetObservability();
      maxDepthLimit = defaultMaxDepth;
      maxCallsLimit = defaultMaxCalls;
    },
    getLimits: () => ({ maxDepth: maxDepthLimit, maxCalls: maxCallsLimit }),
    setLimits(limits: Partial<CallBudgetLimits>): void {
      if (typeof limits.maxDepth === "number") maxDepthLimit = limits.maxDepth;
      if (typeof limits.maxCalls === "number") maxCallsLimit = limits.maxCalls;
    },
    getState: () => ({ depth, totalCalls, activeKeys: activeKeys.length }),
    noteTruncation: (reason: "depth" | "calls"): void => {
      // 外部判定（试算探针）的截断记到**本实例的生效上限**上：试算的内部
      // 阈值（探针深度/调用上限）是实现细节，不是宿主预算，也不是用户能
      // 调的旋钮——上屏必须是「宿主预算被撞满」这一事实（@nudo:budget
      // 覆盖期间亦取覆盖后的生效上限）。
      //
      // 只进**预算面**（本实例的 reasons + 共享原因集）：诊断归因（cycle vs
      // 预算，#158）由真正跑那条求值的路径上报——探针撞的是**探针阈值**，
      // 把它说成「用户的预算被撞满」会把 cycle 归因误报成「抬预算可解」。
      callTruncated = true;
      reasons.add(reason);
      if (reason === "depth" && depthTruncDepth === null) {
        depthTruncDepth = maxDepthLimit;
        depthTruncLimit = maxDepthLimit;
      }
      if (reason === "calls" && callsTruncCalls === null) {
        callsTruncCalls = maxCallsLimit;
        callsTruncLimit = maxCallsLimit;
      }
      recordTruncReason(reason);
    },
    stats: () => ({
      calls: callsTruncCalls ?? observedCalls,
      maxCalls: callsTruncLimit ?? maxCallsLimit,
      callTruncated,
      cycleTruncated,
      depth: depthTruncDepth ?? maxDepthSeen,
      maxDepth: depthTruncLimit ?? maxDepthLimit,
      reasons: [...reasons].sort(),
    }),
  };
}

/**
 * A 路径（抽象调用 enterCall）预算实例。
 * `let` 而非 `const`：同步隔离试算期间换成一次性实例（见
 * {@link swapAbsCallBudget}）。
 */
type ABudgetState = { budget: CallBudget; delegate: boolean };
function freshABudgetState(limits: CallBudgetLimits): ABudgetState {
  return { budget: createCallBudget(limits), delegate: false };
}
const aBudgetSlot = createScopedStateSlot<ABudgetState>({
  init: () =>
    freshABudgetState({
      maxDepth: MAX_CALL_DEPTH,
      maxCalls: MAX_TOTAL_CALLS,
    }),
  // 普通分析作用域以当前生效上限新建独立预算（不继承上一轮计数/观测累计，
  // 保留作用域外 withFnBudgetOverride 设置的 limits）；显式 swap 进来的
  // 一次性实例（delegate）则原样带入嵌套作用域——否则试算期间的
  // callTranspiledExportFull 新开作用域会 shadow 掉试算实例，trial.stats()
  // 永远为空。
  initScope: (fallback) =>
    fallback.delegate
      ? { budget: fallback.budget, delegate: true }
      : freshABudgetState(fallback.budget.getLimits()),
});

/**
 * **同步隔离试算专用**的逃生口：把 A 实例临时换成调用方自带的实例，返回
 * 恢复函数（调用方在 `finally` 里调）。
 *
 * 只给「观测必须整体回滚」的试算用（exec/calls.ts 的 runWithIsolatedCallBudget
 * ——值通道返回位试算：调用是合成的，宿主诊断 / budget 块都不得知道它跑过）。
 * **普通调用方不得使用**：它不是绕开预算的入口，换进来的实例照样要带
 * depth/calls 上限；也不是 `@nudo:budget` 的替代（抬上限走
 * withAbsCallBudgetOverride）。
 *
 * 两个硬约束：
 * - **同步**：A 实例是模块级可变全局，swap 到 restore 之间不得 `await` / 让出
 *   事件循环——交错进来的另一条分析会用到这次试算的一次性实例。
 * - restore 必须在 `finally`：body 抛出（含 NudoThrow）也要还原。
 *
 * 恢复函数同时回滚联合宽度观测（`_unionTruncNoted` / `_maxUnionWidth`）——
 * 它是本模块里唯一不被 {@link withSpeculativeEvalObservability} 覆盖的
 * 观测位（循环 / fork 旗标与计数由那边回滚）。
 */
export function swapAbsCallBudget(instance: CallBudget): () => void {
  const prevBudget = aBudgetSlot.get();
  const prevUnionNoted = unionTruncNotedSlot.get();
  const prevUnionWidth = maxUnionWidthSlot.get();
  aBudgetSlot.set({ budget: instance, delegate: true });
  return () => {
    aBudgetSlot.set(prevBudget);
    unionTruncNotedSlot.set(prevUnionNoted);
    maxUnionWidthSlot.set(prevUnionWidth);
  };
}

/** A2：预算/截断快照（check --json / health 上屏） */
export type AbsBudgetStats = {
  calls: number;
  maxCalls: number;
  forks: number;
  maxForks: number;
  callTruncated: boolean;
  forkTruncated: boolean;
  /** 任一预算截断 → true（结果可能已 widen 成 unknown） */
  truncated: boolean;
  /** B 命名调用（exec $callNamed）累计进入次数——宿主入口内跨执行会话累计 */
  evalCalls: number;
  /** B 命名调用当前生效上限 */
  maxEvalCalls: number;
  /** B 命名调用发生截断（cycle/depth/calls 任一） */
  evalCallTruncated: boolean;
  /** 任一路径的 cycle 截断（预算抬不动的那类；issue #158） */
  cycleTruncated: boolean;
  /** 循环迭代预算截断（#loop-iterations；maxIters/硬上限，非调用预算） */
  loopTruncated: boolean;
  /** 联合宽度预算截断（单个值域的成员数超过 MAX_UNION_WIDTH；非调用预算） */
  unionTruncated: boolean;
  /** 触发宽度上限时观测到的最大联合宽度（未触发 = 0） */
  unions: number;
  /** 联合宽度上限（固定，不可调） */
  maxUnions: number;
  /** 调用截断原因集合（A+B；稳定排序，进 JSON） */
  reasons: AbsTruncationReason[];
  /** A 路径（enterCall 抽象调用）本轮截断原因——上屏归因用（与合并集 reasons 分流） */
  callReasons: AbsTruncationReason[];
  /** A 路径最大进入深度；depth 截断时 = 触发时深度（== 触发时生效上限） */
  depth: number;
  /** A 路径 depth 上限；depth 截断时 = 触发时生效上限（@nudo:budget 覆盖亦如实） */
  maxDepth: number;
  /** B 路径（$callNamed 求值调用）本轮截断原因 */
  evalReasons: AbsTruncationReason[];
  /** B 路径最大进入深度；depth 截断时 = 触发时深度（== 触发时生效上限） */
  evalDepth: number;
  /** B 路径 depth 上限；depth 截断时 = 触发时生效上限（@nudo:budget 覆盖亦如实） */
  maxEvalDepth: number;
};

/**
 * B 命名调用预算可观测探针（issue #158）：B 路径的预算实例住在 exec/calls.ts
 * （call-budget 不能反向 import exec 模块 → 注册式），模块加载时注册；
 * `getAbsCallBudgetStats` 合并、`resetAbsCallBudget` 联动重置。
 */
export type EvalCallBudgetProbe = {
  stats(): CallBudgetStats;
  resetObservability(): void;
};

let _evalCallProbe: EvalCallBudgetProbe | null = null;

export function registerEvalCallBudgetProbe(probe: EvalCallBudgetProbe | null): void {
  _evalCallProbe = probe;
}

export function getAbsCallBudgetStats(): AbsBudgetStats {
  const b = _evalCallProbe?.stats();
  const a = aBudgetSlot.get().budget.stats();
  const loopTruncated = loopTruncatedSlot.get();
  const forkState = forkBudgetSlot.get();
  const forkTruncNoted = forkState.noted;
  const unionTruncNoted = unionTruncNotedSlot.get();
  return {
    calls: a.calls,
    maxCalls: a.maxCalls,
    forks: forkState.obs,
    maxForks: forkState.limit,
    callTruncated: a.callTruncated,
    forkTruncated: forkTruncNoted,
    truncated:
      a.callTruncated ||
      (b?.callTruncated ?? false) ||
      forkTruncNoted ||
      loopTruncated ||
      unionTruncNoted,
    evalCalls: b?.calls ?? 0,
    maxEvalCalls: b?.maxCalls ?? MAX_TOTAL_CALLS,
    evalCallTruncated: b?.callTruncated ?? false,
    cycleTruncated: a.cycleTruncated || (b?.cycleTruncated ?? false),
    loopTruncated,
    unionTruncated: unionTruncNoted,
    unions: maxUnionWidthSlot.get(),
    maxUnions: MAX_UNION_WIDTH,
    reasons: [...truncReasonsSlot.get()].sort(),
    callReasons: a.reasons,
    depth: a.depth,
    maxDepth: a.maxDepth,
    evalReasons: b?.reasons ?? [],
    evalDepth: b?.depth ?? 0,
    maxEvalDepth: b?.maxDepth ?? MAX_CALL_DEPTH,
  };
}

/** 宿主入口（runTranspiled / callTranspiledExportFull / check）前重置 */
export function resetAbsCallBudget(): void {
  aBudgetSlot.get().budget.reset();
  loopTruncatedSlot.set(false);
  truncReasonsSlot.set(new Set());
  // B 观测累计同轮生命周期（截断旗标跨执行会话 latch，宿主入口统一清）
  _evalCallProbe?.resetObservability();
  resetEvalForkBudget();
  clearEvalSummary();
}

/**
 * 函数级预算覆盖（`@nudo:budget`）：在 fn 期间抬高 depth/calls/forks 上限。
 * 返回 restore 回调（恢复先前值）。非法值忽略对应维。
 */
export function withFnBudgetOverride(
  budget: { depth?: number; calls?: number; forks?: number },
  run: () => void,
): void {
  const currentBudget = aBudgetSlot.get().budget;
  const prev = currentBudget.getLimits();
  const prevForks = forkBudgetSlot.get().limit;
  if (typeof budget.depth === "number" && Number.isFinite(budget.depth) && budget.depth >= 1) {
    // BUG-172：抽象预算不得抬过宿主栈安全线（否则 RangeError 早于预算守卫）。
    currentBudget.setLimits({
      maxDepth: Math.min(Math.floor(budget.depth), MAX_SAFE_CALL_DEPTH),
    });
  }
  if (typeof budget.calls === "number" && Number.isFinite(budget.calls) && budget.calls >= 1) {
    currentBudget.setLimits({ maxCalls: Math.floor(budget.calls) });
  }
  if (typeof budget.forks === "number" && Number.isFinite(budget.forks) && budget.forks >= 1) {
    setEvalForkBudgetLimit(Math.floor(budget.forks));
  }
  try {
    run();
  } finally {
    aBudgetSlot.get().budget.setLimits(prev);
    setEvalForkBudgetLimit(prevForks);
  }
}

export function stableCallId(obj: object): string {
  const table = callIdTableSlot.get();
  let id = table.ids.get(obj);
  if (id === undefined) {
    id = `#${++table.seq}`;
    table.ids.set(obj, id);
  }
  return id;
}

/**
 * 截断结果：分析无信息，conf=opaque。
 * shape=unknown 表示「没有可计算面」，但 **不是** nudo:unknown-inference
 * （那是真推导失败）——截断走 nudo:recursion-truncated / fork-truncated。
 */
export function truncatedAbs(): Abs {
  return abs({ k: "unknown" }, undefined, undefined, "opaque");
}

/** @nudo:pure 记忆化通道的 kind（callBudgetKey 的分流标记） */
const PURE_MEMO_KEY_KIND = "pure";

/** 调用指纹：命名函数用 name+arg shapes；一等函数用对象身份。
 *  实参可能是裸 JS 值（B run 里模块函数作实参）——不得裸读 shape。
 *
 * ⚠ **两种口径**（勿混用，勿互相替代）：
 * - 本函数 = **调用身份**键（shape 种类 + term 的**变量身份**）⇒ 服务
 *   **调用预算 / 环检测**：同一递归点必须撞出同键（term 相同 ⇒ 同键）。
 * - pureValueKey = **值**键（形状内容 + 字面量值）⇒ 服务 **@nudo:pure
 *   记忆化**：按**值**承诺 ⇒ 同值必须同键（变量身份不同但值相同 ⇒ 同键）。
 *
 * @nudo:pure 记忆化通道（kind = "pure" 且 id 为空）在此**分流**到值
 * 基键：记忆化键若带**变量身份**，同一变量重绑定为不同值后仍命中旧缓存
 * ⇒ **陈旧结果**（Bug 281）。预算/环检测通道（kind = absfn / absbody /
 * coerce-hook / 命名调用名，且 id 非空）**口径不变**。
 * pure memo 本体（exec/pure-memo.ts）直接调用 pureValueKey；本分支保留为
 * callBudgetKey 的既有对外语义（同一值基承诺），不改调用方行为。
 */
export function callBudgetKey(kind: string, id: string, args: unknown[]): string {
  if (kind === PURE_MEMO_KEY_KIND && id === "") {
    // 不可比较的实参 ⇒ 每次调用一个**新**键 ⇒ 永不命中（宁可不算命中，
    // 也不能算出错误的命中——错误的命中 = 陈旧值 = Bug 281 的根因）
    return pureValueKey(args) ?? `${PURE_MEMO_KEY_KIND}v|uncomparable|${++_pureValueOpaqueSeq}`;
  }
  let out = `${kind}|${id}|`;
  for (let i = 0; i < args.length; i++) {
    if (i > 0) out += ",";
    const a = args[i] as { shape?: { k?: string }; term?: never } | null | undefined;
    const sh = a?.shape;
    if (!sh) {
      out += `js:${typeof a}`;
      continue;
    }
    const t = a?.term ? termToString(a.term as never) : "";
    out += `${sh.k}:${t}`;
  }
  return out;
}

/** 值基键的展开上限（防病态对象图无限展开：内存 / 超时） */
const PURE_VALUE_MAX_DEPTH = 8;
const PURE_VALUE_MAX_NODES = 256;

/** 不可比较实参的序号（每次调用一个新键 ⇒ 永不命中） */
let _pureValueOpaqueSeq = 0;

/**
 * @nudo:pure 记忆化的**值基**键（Bug 281）。
 *
 * 与 callBudgetKey 的口径**不同**（见 callBudgetKey 的注释）：
 * - callBudgetKey = **调用身份**（term 的变量身份）⇒ 预算 / 环检测；
 * - 本函数 = **值**（形状内容 + 字面量值）⇒ 记忆化（按值承诺）。
 *
 * 旧实现（pureMemoKey = callBudgetKey("pure", "", args)）把**变量身份**
 * 当记忆化键 ⇒ 同一变量重绑定为不同值后仍命中旧缓存 ⇒ 陈旧结果。
 *
 * 返回 `undefined` = **实参不可比较** ⇒ 调用方**不得缓存**：宁可不算
 * 命中，也不能算出**错误的命中**（错误的命中 = 陈旧值 = 本条 bug 根因）。
 */
export function pureValueKey(args: unknown[]): string | undefined {
  const ctx: PureValueCtx = { path: new Set<object>(), nodes: 0 };
  const parts: string[] = [];
  for (const a of args) {
    if (!a || typeof a !== "object" || !("shape" in (a as object))) {
      // 裸 JS 实参（宿主值）：不可比较
      return undefined;
    }
    const vk = pureValueKeyOf(a as Abs, 0, ctx);
    if (vk === undefined) return undefined;
    parts.push(vk);
  }
  return `purev|${parts.join(";")}`;
}

type PureValueCtx = {
  /** 当前路径上的 Abs（环检测：同一 Abs 出现在路径上 ⇒ 值不可判） */
  path: Set<object>;
  /** 已展开节点数（预算） */
  nodes: number;
};

/**
 * 项身份片段（只给**值不可判**的形状用：unknown / any / never）。
 *
 * 这三个形状的 denotation 是「全体」⇒ 值本身不可判 ⇒ 只能按**项身份**
 * 区分（保守：只有同一项才可能同结果）。无项时（引擎的 unknown 令牌）
 * ⇒ 空片段 ⇒ 同一抽象值 ⇒ 可命中（既有语义不变）。
 */
function termPart(t: Abs["term"]): string {
  if (!t) return "";
  return `:V:${termToString(t)}`;
}

/**
 * Abs ⇒ 值基键片段；**不可比较**时返回 undefined（不猜）。
 *
 * 判据（保守优先）：只有**值可判**的 Abs 才进键；不可判的一律退路
 * （不命中）——宁可不算命中，也不能算出错误的命中。
 */
function pureValueKeyOf(a: Abs, depth: number, ctx: PureValueCtx): string | undefined {
  if (depth > PURE_VALUE_MAX_DEPTH) return undefined;
  if (++ctx.nodes > PURE_VALUE_MAX_NODES) return undefined;
  const id = a as unknown as object;
  if (ctx.path.has(id)) return undefined; // 环：值不可判
  ctx.path.add(id);
  try {
    return pureValueKeyInner(a, depth, ctx);
  } finally {
    ctx.path.delete(id);
  }
}

function pureValueKeyInner(a: Abs, depth: number, ctx: PureValueCtx): string | undefined {
  const conf = a.conf;
  const pred = a.pred ? predToString(a.pred) : "";
  const t = a.term;
  // ① 字面量项：值就是字面量本身（-0 与 0 分开、bigint 带 n、NaN 天然区分）
  if (t && t.op === "lit") {
    const v = t.value;
    const ty = typeof v;
    // symbol / 对象 / 函数不是可比较的字面量：两个不同的 Symbol("a") 的
    // String() 相同 ⇒ 按内容比会撞出**错误的命中** ⇒ 退路（不缓存）
    if (ty === "symbol" || ty === "function" || (ty === "object" && v !== null)) return undefined;
    return `lit:${ty}:${litKeyString(v)}|${pred}|${conf}`;
  }
  switch (a.shape.k) {
    case "never":
      return `never${termPart(t)}|${pred}|${conf}`;
    case "any":
      return `any${termPart(t)}|${pred}|${conf}`;
    case "unknown":
      // unknown / any 的**值**不可判（denotation = 全体）⇒ 只能按项身份
      // 区分（保守：同项才可能同结果）。无项时（引擎的 unknown 令牌）⇒
      // 同一抽象值 ⇒ 可命中（既有语义不变）。
      return `unknown${termPart(t)}|${pred}|${conf}`;
    case "prim":
      // 非字面量项的 prim：值不可判（var 项只是**变量身份**，且结果会带
      // 该项 ⇒ 跨 id 命中会把**项**串到别的变量上）
      return undefined;
    case "obj": {
      const s = a.shape;
      // 开放对象：额外属性不可判 ⇒ 值不可判
      if (s.open) return undefined;
      const parts: string[] = [];
      for (const k of Object.keys(s.slots).sort()) {
        const slot = s.slots[k]!;
        const vk = pureValueKeyOf(slot.value, depth + 1, ctx);
        if (vk === undefined) return undefined;
        const flags = `${slot.optional ? "?" : ""}${slot.readonly ? "r" : ""}${slot.internal ? "i" : ""}${slot.symbolKey ? "s" : ""}${slot.inherited ? "h" : ""}`;
        parts.push(`${k}${flags}=${vk}`);
      }
      if (s.index) {
        const kk = pureValueKeyOf(s.index.key, depth + 1, ctx);
        const vv = pureValueKeyOf(s.index.value, depth + 1, ctx);
        if (kk === undefined || vv === undefined) return undefined;
        parts.push(`idx=${kk}=>${vv}${s.index.fromWrite ? ";iw" : ""}`);
      }
      // **不含 a.term**：对象的值在槽里，term 是**变量身份**（Bug 281 根因）
      return `obj{${parts.join(",")}}|${pred}|${conf}`;
    }
    case "tuple": {
      const s = a.shape;
      const parts: string[] = [];
      for (const el of s.elements) {
        const vk = pureValueKeyOf(el, depth + 1, ctx);
        if (vk === undefined) return undefined;
        parts.push(vk);
      }
      let rest = "";
      if (s.rest) {
        const vk = pureValueKeyOf(s.rest, depth + 1, ctx);
        if (vk === undefined) return undefined;
        rest = `...${vk}`;
      }
      const holes =
        s.holes && s.holes.length > 0 ? `holes=${[...s.holes].sort((x, y) => x - y).join(".")}` : "";
      return `tup[${parts.join(",")}]${rest}${holes}|${pred}|${conf}`;
    }
    case "sum": {
      const parts: string[] = [];
      for (const m of a.shape.members) {
        const vk = pureValueKeyOf(m, depth + 1, ctx);
        if (vk === undefined) return undefined;
        parts.push(vk);
      }
      return `sum[${parts.join("|")}]|${pred}|${conf}`;
    }
    case "arr":
      // 长度未知 ⇒ 两个同元素域的数组值仍可能不同（元素个数不同）
      return undefined;
    case "fn":
      // 函数值 = 身份 ⇒ 不可比
      return undefined;
    case "brand":
      // 类实例：可变态 + 身份语义 ⇒ 不按内容比
      return undefined;
    case "eff":
      // promise / generator：有状态 ⇒ 不可比
      return undefined;
  }
}

/** 截断观测 collector（作用域化：runWithCollectorScope 内各分析互不串台；
 *  无作用域 = fallback 模块级单变量，行为同今日）。
 *  reason 只对调用截断（A enterCall / B evalEnterCall）非空——cycle 与
 *  depth/calls 分流是 #158 的观测面。 */
const absTruncCollectorSlot = createScopedSlot<
  ((fnLabel: string, reason?: AbsTruncationReason) => void) | null
>(() => null);
registerCollectorScopeParticipant((body) => absTruncCollectorSlot.runScoped(body));

/** 记录被截断的递归（service 可映射为 nudo:recursion-truncated）。
 *  返回先前 collector，便于嵌套 save/restore。 */
export function setAbsTruncationCollector(
  collector: ((fnLabel: string, reason?: AbsTruncationReason) => void) | null,
): ((fnLabel: string, reason?: AbsTruncationReason) => void) | null {
  const prev = absTruncCollectorSlot.get();
  absTruncCollectorSlot.set(collector);
  return prev;
}

/**
 * 记录截断原因到**共享原因集**（A+B 合并；上屏 JSON 的 `reasons`）。
 *
 * 与 {@link noteAbsTruncation} 的区别：**不**触发诊断 collector——诊断通道
 * 回答的是「这个函数的求值为什么被放弃」（cycle=抬预算解不开，#158），
 * 归因必须由**真正跑那条求值的路径**上报；外部判定（例如试算探针撞了
 * 探针阈值）只进**预算面**，不得改写诊断归因。
 */
function recordTruncReason(reason: AbsTruncationReason): void {
  // 试算期静默：结果可能被丢弃，不得在观测面留账（见 withSpeculativeEvalObservability）
  if (truncNoteQuietSlot.get()) return;
  truncReasonsSlot.get().add(reason);
}

export function noteAbsTruncation(label: string, reason?: AbsTruncationReason): void {
  // 试算期静默：结果可能被丢弃，不得在观测面留账（见 withSpeculativeEvalObservability）
  if (truncNoteQuietSlot.get()) return;
  if (reason) truncReasonsSlot.get().add(reason);
  const absTruncCollector = absTruncCollectorSlot.get();
  if (!absTruncCollector) return;
  try {
    absTruncCollector(label, reason);
  } catch {
    /* collector 不得打断求值 */
  }
}

/** 进入调用：cycle/超限则不执行 body，返回 opaque。
 *  归因顺序 = 守卫顺序（本状态机内）：同指纹调用已在栈上时无论预算多深
 *  都会立即截断——报 cycle 而不是预算（#158）。 */
export function enterCall(key: string, label: string): boolean {
  return aBudgetSlot.get().budget.enter(key, label) === undefined;
}

export function exitCall(): void {
  aBudgetSlot.get().budget.exit();
}

/**
 * 类方法 / 构造器 / 访问器体执行的调用预算包装（与 `$call` 同源）。
 * 这些体是转译发射的裸宿主闭包，不经 `$call`：此前递归/互递归直接打爆
 * 宿主栈（yargs `YargsInstance.options ↔ option` ⇒ nudo:internal）。入口统一
 * 走 A 预算，cycle/depth 截断返回 opaque。
 */
export function callWithMethodBudget(
  callee: object,
  label: string,
  args: Abs[],
  body: () => Abs,
): Abs {
  const key = callBudgetKey("classmethod", stableCallId(callee), args);
  if (!enterCall(key, label)) return truncatedAbs();
  try {
    return body();
  } finally {
    exitCall();
  }
}

const budgetedFnCache = new WeakMap<object, Map<string, Function>>();

/** 把同一函数体包上调用预算（按原函数 + label 记忆化；重复包装返回同一
 *  包装，避免同一方法在多条注册路径上叠加多层预算）。 */
export function withCallBudgetFunction<T extends (...args: never[]) => Abs>(
  fn: T,
  label: string,
): T {
  let byLabel = budgetedFnCache.get(fn as object);
  if (byLabel === undefined) {
    byLabel = new Map();
    budgetedFnCache.set(fn as object, byLabel);
  }
  const hit = byLabel.get(label);
  if (hit !== undefined) return hit as T;
  const wrapped = function (this: unknown, ...args: never[]): Abs {
    return callWithMethodBudget(fn as object, label, args as Abs[], () =>
      (fn as (...a: never[]) => Abs).apply(this, args),
    );
  } as unknown as T;
  byLabel.set(label, wrapped);
  return wrapped;
}

// --- 递归/HOF 有界求值摘要（per-scope；fail-closed） -------------------------
/**
 * 有界、健全的求值摘要缓存：
 * - 只缓存**纯函数**的结果（显式 @nudo:pure、effectFree∧closed 回调、
 *   或转译单元白名单静态判定的自递归纯函数），且结果只能是原语/原语和
 *   （无可变对象身份），避免共享可变 Abs / 跳过副作用；
 * - 键分两档：值基精确键（同值复用原 result）与参数域键（抽象原语实参，
 *   结果经拓宽为 prim/unknown/partial 后复用；语义是上近似，不冒称精确）；
 * - 活在 collector 作用域（publish:false）：交错分析互不串台、宿主入口
 *   resetAbsCallBudget / resetEvalCallBudget 清账；有界 512 条 LRU；
 * - 试算期（withSpeculativeEvalObservability）整体挂起：不得让试算结果
 *   被摘要“救活”，也不得写入试算产物；
 * - 环/预算守卫先于摘要：`wouldTruncate(key)` 非空时绝不走摘要，保证同 key
 *   cycle 与 depth/calls 归因、计数与截断诊断逐字不变。
 */
const MAX_EVAL_SUMMARY_ENTRIES = 512;
const evalSummarySlot = createScopedStateSlot<Map<string, Abs>>({
  init: () => new Map(),
  publish: false,
});
const evalSummarySuspendedSlot = createScopedStateSlot<boolean>({
  init: () => false,
  publish: false,
});

/** 摘要是否启用（试算/部分观测隔离期挂起） */
export function isEvalSummaryEnabled(): boolean {
  return !evalSummarySuspendedSlot.get();
}

export function getEvalSummary(key: string): Abs | undefined {
  if (!isEvalSummaryEnabled()) return undefined;
  const store = evalSummarySlot.get();
  const hit = store.get(key);
  if (hit === undefined) return undefined;
  // LRU：命中移到队尾
  store.delete(key);
  store.set(key, hit);
  return hit;
}

export function setEvalSummary(key: string, result: Abs): void {
  if (!isEvalSummaryEnabled()) return;
  const store = evalSummarySlot.get();
  if (store.has(key)) store.delete(key);
  store.set(key, result);
  while (store.size > MAX_EVAL_SUMMARY_ENTRIES) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
}

/** 当前作用域清空摘要（宿主入口/显式 reset；不影响其它作用域） */
export function clearEvalSummary(): void {
  evalSummarySlot.get().clear();
}

/** 内部观测：摘要条数（测试/诊断） */
export function getEvalSummarySize(): number {
  return evalSummarySlot.get().size;
}

/** 摘要键：fnId + 值基精确键 / 参数域键。不可比值/域 ⇒ undefined（不缓存）。 */
function primDomainTerm(a: Abs): string | undefined {
  const pred = a.pred ? predToString(a.pred) : "";
  const conf = a.conf;
  const lit = a.term?.op === "lit" ? litKeyString(a.term.value) : "";
  switch (a.shape.k) {
    case "prim":
      return `p:${a.shape.type}:${lit}|${pred}|${conf}`;
    case "unknown":
    case "any":
      return `${a.shape.k}${a.term?.op === "lit" ? `:${lit}` : ""}|${pred}|${conf}`;
    case "never":
      return `never|${pred}|${conf}`;
    case "sum": {
      const parts: string[] = [];
      for (const m of a.shape.members) {
        if (m.shape.k === "prim" || m.shape.k === "never" || m.shape.k === "unknown" || m.shape.k === "any") {
          const p = m.term?.op === "lit" ? litKeyString(m.term.value) : "";
          parts.push(`${m.shape.k}:${m.shape.k === "prim" ? m.shape.type : ""}:${p}|${m.pred ? predToString(m.pred) : ""}|${m.conf}`);
        } else return undefined;
      }
      return `sum[${parts.join(",")}]|${pred}|${conf}`;
    }
    default:
      return undefined;
  }
}

/** 值基精确键（同 pureValueKey 口径）；额外带 thisVal 值键。 */
export function evalSummaryExactKey(fnId: string, args: Abs[], thisVal?: Abs, argSlice?: number): string | undefined {
  const useArgs = argSlice !== undefined && argSlice < args.length ? args.slice(0, argSlice) : args;
  const vk = pureValueKey(useArgs);
  if (vk === undefined) return undefined;
  if (thisVal === undefined) return `e|${fnId}|${vk}`;
  const tk = pureValueKey([thisVal]);
  return tk === undefined ? undefined : `e|${fnId}|${vk}|t=${tk}`;
}

/** 抽象原语参数域键（忽略 term 身份，保留 shape/pred/conf/lit）；不可域化 ⇒ undefined */
export function evalSummaryDomainKey(fnId: string, args: Abs[], thisVal?: Abs): string | undefined {
  if (thisVal !== undefined) return undefined;
  const parts: string[] = [];
  for (const a of args) {
    const p = primDomainTerm(a);
    if (p === undefined) return undefined;
    parts.push(p);
  }
  return `d|${fnId}|${parts.join(";")}`;
}

/** 摘要结果拓宽：原语/原语和 → shape-only partial；unknown/any 去 term/pred；其余不缓存。 */
export function widenEvalSummaryResult(a: Abs): Abs | undefined {
  switch (a.shape.k) {
    case "prim":
      return abs({ ...a.shape }, undefined, undefined, a.conf === "opaque" ? "opaque" : "partial");
    case "sum": {
      const members: Abs[] = [];
      for (const m of a.shape.members) {
        if (m.shape.k === "prim") members.push(abs({ ...m.shape }, undefined, undefined, "partial"));
        else if (m.shape.k === "never") members.push(m);
        else return abs({ k: "unknown" }, undefined, undefined, "partial");
      }
      return members.length === 0
        ? abs({ k: "unknown" }, undefined, undefined, "partial")
        : abs({ k: "sum", members }, undefined, undefined, "partial");
    }
    case "unknown":
    case "any":
      return abs({ k: a.shape.k }, undefined, undefined, a.conf === "opaque" ? "opaque" : "partial");
    default:
      return undefined;
  }
}

/** 精确键结果可缓存判定：仅无可变身份的原语，且非截断/降级 conf */
export function isExactSummaryResult(a: Abs): boolean {
  return a.shape.k === "prim" && (a.conf === "exact" || a.conf === "path" || a.conf === "widened");
}

/** 域摘要结果是否可缓存（拓宽后存在） */
export function isDomainSummaryResult(a: Abs): boolean {
  return a.shape.k === "prim" || a.shape.k === "sum" || a.shape.k === "unknown" || a.shape.k === "any";
}

/** A 路径摘要资格：启用、默认预算、非 delegate ⇒ 预算实例；否则 undefined */
function absSummaryBudget(): CallBudget | undefined {
  if (!isEvalSummaryEnabled()) return undefined;
  const st = aBudgetSlot.get();
  if (st.delegate) return undefined;
  const lim = st.budget.getLimits();
  if (lim.maxDepth !== MAX_CALL_DEPTH || lim.maxCalls !== MAX_TOTAL_CALLS) return undefined;
  return st.budget;
}

/** A 路径摘要可用性：默认预算、非 delegate、未被环/深度/调用数拦截 */
export function absSummaryReady(key: string): boolean {
  const budget = absSummaryBudget();
  return budget !== undefined && budget.wouldTruncate(key) === undefined;
}

/** A 路径摘要写入许可：默认预算、非 delegate */
export function absSummaryStoreReady(): boolean {
  return absSummaryBudget() !== undefined;
}

/**
 * 纯用户函数静态判据（转译产物白名单；失败关闭 ⇒ 不缓存）。
 *
 * 只接受「转译后函数体」仅含纯算子 helper / 自身 $callNamed 递归 / 本地
 * 变量读写 / 控制流（if/try-catch/return）的函数：无成员读写、无其它调用、
 * 无外层自由名（必须全部落在形参/体内声明/自名/白名单 helper）。这样缓存
 * 结果不会跳过副作用、外部状态读取或抛错面。仅用于递归/回调摘要，不改变
 * 原有求值路径（不满足即走既有预算/执行）。
 */
const PURE_TRANSPILED_HELPERS = new Set([
  "$absVal", "$lit", "$fork", "$loopReturn", "$catchReturn", "$refineRel", "$refineRelComplement",
  "$add", "$sub", "$mul", "$div", "$mod", "$pow", "$neg", "$bitnot", "$bitand", "$bitor",
  "$bitxor", "$shl", "$shr", "$ushr", "$eq", "$ne", "$eqLoose", "$neLoose", "$lt", "$le",
  "$gt", "$ge", "$not", "$typeof", "$toNumber", "$toNumeric", "$updateAdd", "$updateSub",
  "$join", "$unknown",
]);

type AstRec = { type?: string; [k: string]: unknown };
type PureCtx = { locals: Set<string>; selfName: string };

function astRec(v: unknown): AstRec | undefined {
  return v && typeof v === "object" && typeof (v as AstRec).type === "string"
    ? (v as AstRec)
    : undefined;
}

function astRecs(v: unknown): AstRec[] {
  return Array.isArray(v) ? (v as unknown[]).map(astRec).filter((x): x is AstRec => x !== undefined) : [];
}

function pureFreshCtx(ctx: PureCtx): PureCtx {
  return { locals: new Set(ctx.locals), selfName: ctx.selfName };
}

function pureNestedFn(node: AstRec, ctx: PureCtx): boolean {
  if (node.id !== undefined && node.id !== null) return false;
  const child = pureFreshCtx(ctx);
  for (const p of astRecs(node.params)) {
    if (p.type !== "Identifier" || typeof p.name !== "string") return false;
    if (PURE_TRANSPILED_HELPERS.has(p.name) || p.name === child.selfName) return false;
    child.locals.add(p.name);
  }
  const body = astRec(node.body);
  if (!body) return false;
  return body.type === "BlockStatement"
    ? pureStmts(astRecs(body.body), child)
    : pureExpr(body, child);
}

function pureSelfCall(node: AstRec, ctx: PureCtx): boolean {
  if (ctx.selfName === "") return false;
  const args = astRecs(node.arguments);
  if (args.length < 3) return false;
  const nameLit = args[0]!;
  if (nameLit.type !== "StringLiteral" || nameLit.value !== ctx.selfName) return false;
  const selfRef = args[1]!;
  if (selfRef.type !== "Identifier" || selfRef.name !== ctx.selfName) return false;
  if (ctx.locals.has(ctx.selfName)) return false;
  const list = args[2]!;
  if (list.type !== "ArrayExpression") return false;
  for (const el of astRecs(list.elements)) {
    if (!pureExpr(el, ctx)) return false;
  }
  for (let i = 3; i < args.length; i++) {
    if (!pureExpr(args[i]!, ctx)) return false;
  }
  return true;
}

/**
 * 求值结果是一个**纯函数值**的表达式（转译产物里的守卫剪影包装）：
 * - 函数表达式本身且体纯；
 * - `((x, …) => THUNK)(arg, …)` 形态的剪影 IIFE（返回 THUNK 函数；可嵌套），
 *   其实参 / THUNK 体全纯。惰性臂包装 `() => ((x) => THUNK)(arg)()` 会
 *   多一层「调用 IIFE 返回值」，无此判据会把纯递归函数误判为不纯。
 */
function pureFunctionValueExpr(node: AstRec, ctx: PureCtx): boolean {
  if (node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression") {
    return pureNestedFn(node, ctx);
  }
  if (node.type !== "CallExpression") return false;
  const callee = astRec(node.callee);
  if (!callee || (callee.type !== "ArrowFunctionExpression" && callee.type !== "FunctionExpression")) {
    return false;
  }
  if (callee.id !== undefined && callee.id !== null) return false;
  const inner = pureFreshCtx(ctx);
  for (const p of astRecs(callee.params)) {
    if (p.type !== "Identifier" || typeof p.name !== "string") return false;
    if (PURE_TRANSPILED_HELPERS.has(p.name) || p.name === inner.selfName) return false;
    inner.locals.add(p.name);
  }
  for (const arg of astRecs(node.arguments)) {
    if (!pureExpr(arg, ctx)) return false;
  }
  const body = astRec(callee.body);
  if (!body || body.type === "BlockStatement") return false;
  return pureFunctionValueExpr(body, inner);
}

function pureCall(node: AstRec, ctx: PureCtx): boolean {
  const callee = astRec(node.callee);
  if (!callee) return false;
  const args = astRecs(node.arguments);
  if (callee.type === "Identifier" && typeof callee.name === "string") {
    const name = callee.name;
    if (name === "$callNamed") {
      return pureSelfCall({ ...node, arguments: args }, ctx);
    }
    if (!PURE_TRANSPILED_HELPERS.has(name) || ctx.locals.has(name)) return false;
    for (const a of args) {
      if (!pureExpr(a, ctx)) return false;
    }
    return true;
  }
  if (callee.type === "ArrowFunctionExpression" || callee.type === "FunctionExpression") {
    if (!pureNestedFn(callee, ctx)) return false;
    for (const a of args) {
      if (!pureExpr(a, ctx)) return false;
    }
    return true;
  }
  if (callee.type === "CallExpression") {
    if (!pureFunctionValueExpr(callee, ctx)) return false;
    for (const a of args) {
      if (!pureExpr(a, ctx)) return false;
    }
    return true;
  }
  return false;
}

function pureExpr(node: AstRec, ctx: PureCtx): boolean {
  switch (node.type) {
    case "StringLiteral":
    case "NumericLiteral":
    case "BooleanLiteral":
    case "NullLiteral":
    case "BigIntLiteral":
      return true;
    case "Identifier":
      return typeof node.name === "string" && ctx.locals.has(node.name);
    case "CallExpression":
      return pureCall(node, ctx);
    case "UnaryExpression": {
      const arg = astRec(node.argument);
      return arg !== undefined && pureExpr(arg, ctx);
    }
    case "ConditionalExpression": {
      const test = astRec(node.test);
      const cons = astRec(node.consequent);
      const alt = astRec(node.alternate);
      return !!test && !!cons && !!alt && pureExpr(test, ctx) && pureExpr(cons, ctx) && pureExpr(alt, ctx);
    }
    case "ArrayExpression": {
      const els = node.elements;
      if (!Array.isArray(els)) return false;
      for (const e of els) {
        if (e === null) continue;
        const er = astRec(e);
        if (!er || !pureExpr(er, ctx)) return false;
      }
      return true;
    }
    case "ArrowFunctionExpression":
    case "FunctionExpression":
      return pureNestedFn(node, ctx);
    case "AssignmentExpression": {
      if (node.operator !== "=") return false;
      const left = astRec(node.left);
      const right = astRec(node.right);
      return !!left && !!right && left.type === "Identifier" &&
        typeof left.name === "string" && ctx.locals.has(left.name) &&
        !PURE_TRANSPILED_HELPERS.has(left.name) && left.name !== ctx.selfName &&
        pureExpr(right, ctx);
    }
    default:
      return false;
  }
}

function pureStmts(stmts: AstRec[], ctx: PureCtx): boolean {
  for (const st of stmts) {
    if (!pureStmt(st, ctx)) return false;
  }
  return true;
}

function pureStmt(node: AstRec, ctx: PureCtx): boolean {
  switch (node.type) {
    case "EmptyStatement":
      return true;
    case "ExpressionStatement": {
      const e = astRec(node.expression);
      return !!e && pureExpr(e, ctx);
    }
    case "ReturnStatement": {
      const a = astRec(node.argument);
      return a === undefined ? true : pureExpr(a, ctx);
    }
    case "BlockStatement":
      return pureStmts(astRecs(node.body), pureFreshCtx(ctx));
    case "VariableDeclaration": {
      for (const d of astRecs(node.declarations)) {
        const id = astRec(d.id);
        if (!id || id.type !== "Identifier" || typeof id.name !== "string") return false;
        if (PURE_TRANSPILED_HELPERS.has(id.name) || id.name === ctx.selfName) return false;
        const init = astRec(d.init);
        if (init !== undefined && !pureExpr(init, ctx)) return false;
        ctx.locals.add(id.name);
      }
      return true;
    }
    case "IfStatement": {
      const test = astRec(node.test);
      const cons = astRec(node.consequent);
      const alt = astRec(node.alternate);
      if (!test || !cons || !pureExpr(test, ctx) || !pureStmt(cons, pureFreshCtx(ctx))) return false;
      return alt === undefined ? true : pureStmt(alt, pureFreshCtx(ctx));
    }
    case "TryStatement": {
      const block = astRec(node.block);
      if (!block || !pureStmt(block, pureFreshCtx(ctx))) return false;
      const handler = astRec(node.handler);
      if (handler !== undefined) {
        if (handler.param !== undefined && handler.param !== null) {
          const p = astRec(handler.param);
          if (!p || p.type !== "Identifier" || typeof p.name !== "string") return false;
          if (PURE_TRANSPILED_HELPERS.has(p.name) || p.name === ctx.selfName) return false;
          const hctx = pureFreshCtx(ctx);
          hctx.locals.add(p.name);
          const hb = astRec(handler.body);
          if (!hb || !pureStmt(hb, hctx)) return false;
        } else {
          const hb = astRec(handler.body);
          if (!hb || !pureStmt(hb, pureFreshCtx(ctx))) return false;
        }
      }
      const finalizer = astRec(node.finalizer);
      if (finalizer !== undefined && !pureStmt(finalizer, pureFreshCtx(ctx))) return false;
      return handler !== undefined || finalizer !== undefined;
    }
    default:
      return false;
  }
}

const pureUserFnCache = new WeakMap<object, boolean>();

/** 纯用户函数判定（转译产物）；失败关闭（解析失败/非纯 ⇒ false）。 */
export function isPureUserFunction(fn: object): boolean {
  const cached = pureUserFnCache.get(fn);
  if (cached !== undefined) return cached;
  let pure = false;
  try {
    const src = Function.prototype.toString.call(fn as (...a: never[]) => unknown);
    if (typeof src === "string" && src.length > 0 && !src.includes("[native code]")) {
      const file = parseSource(`(${src})`, { filename: "/nudo-summary.js" });
      const stmt = file.program.body.length === 1 ? astRec(file.program.body[0]) : undefined;
      const expr = stmt?.type === "ExpressionStatement" ? astRec(stmt.expression) : undefined;
      if (
        expr &&
        (expr.type === "FunctionExpression" ||
          expr.type === "ArrowFunctionExpression" ||
          expr.type === "FunctionDeclaration")
      ) {
        const id = astRec(expr.id);
        const selfName =
          (id && id.type === "Identifier" && typeof id.name === "string" ? id.name : "") ||
          (fn as { name?: string }).name ||
          "";
        pure = pureTranspiledFunctionNode(expr, selfName);
      }
    }
  } catch {
    pure = false;
  }
  pureUserFnCache.set(fn, pure);
  return pure;
}

function pureTranspiledFunctionNode(root: AstRec, selfName: string): boolean {
  if (selfName !== "" && PURE_TRANSPILED_HELPERS.has(selfName)) return false;
  const ctx: PureCtx = { locals: new Set(), selfName };
  for (const p of astRecs(root.params)) {
    if (p.type !== "Identifier" || typeof p.name !== "string") return false;
    if (PURE_TRANSPILED_HELPERS.has(p.name) || p.name === selfName) return false;
    ctx.locals.add(p.name);
  }
  const body = astRec(root.body);
  if (!body) return false;
  return body.type === "BlockStatement"
    ? pureStmts(astRecs(body.body), ctx)
    : pureExpr(body, ctx);
}

// --- B $fork 总次数预算 -------------------------------------------------------
/**
 * 为什么是「总次数」而不是「深度」：
 * - 415d3ea 惰性化后单次 fork（集合 overlay / Φ 臂包裹）零堆分配、~0.15µs，
 *   **单次已经便宜**；病态输入（lodash `_baseFlatten`：递归×循环）炸的是
 *   **fork 次数本身**，不是嵌套深度——浅而宽的展开同样失控。
 * - 与 MAX_TOTAL_CALLS 的分工：调用预算管「函数进入次数」（命名调用 /
 *   递归展开），管不到 if/?:/&& 语义在 $fork 上的分支展开；两者独立计数、
 *   独立封顶，任一超限都 fail-closed 成 unknown。
 *
 * 默认 5000：monorepo 语料（含 core/service 全量测试与 check 金门）下
 * 正常函数远低于此；病态递归×循环能在秒级内兜住（对照 MAX_EVAL_TOTAL_CALLS
 * 从 200k 收到 20k 的先例）。可经 setEvalForkBudgetLimit / env NUDO_MAX_FORKS /
 * package.json#nudo.analysis.maxForks 调节。
 */
export const MAX_EVAL_TOTAL_FORKS = 5000;

/** fork 预算状态（上限 / 会话计数 / 观测累计 / 截断已报）：四字段原先各占
 *  一个 scoped state slot，`bumpEvalForkBudget` 每次 fork 要 4 次 ALS get +
 *  多次 set（$fork 热路径）；合并成一个每作用域对象后一次 slot.get 即可原地
 *  更新。initScope 只继承宿主配置的上限，计数/观测/旗标按新作用域清零；
 *  publish 回写四字段（stats 在作用域外读 fallback 时保持原口径）。 */
type ForkBudgetState = {
  limit: number;
  count: number;
  obs: number;
  noted: boolean;
};
const forkBudgetSlot = createScopedStateSlot<ForkBudgetState>({
  init: () => ({ limit: MAX_EVAL_TOTAL_FORKS, count: 0, obs: 0, noted: false }),
  initScope: (fallback) => ({
    limit: fallback.limit,
    count: 0,
    obs: 0,
    noted: false,
  }),
  publish: (scopeValue, fallback) => {
    fallback.limit = scopeValue.limit;
    fallback.count = scopeValue.count;
    fallback.obs = scopeValue.obs;
    fallback.noted = scopeValue.noted;
  },
});

/**
 * 专用标签：fork 截断不是「某个递归函数被截断」，不能复用函数名 label
 * （否则 check 会误报 nudo:recursion-truncated）。service/check 按此标签
 * 映射为 `nudo:fork-truncated`（info —— 预算观测，非质量失败）。
 */
export const FORK_TRUNCATION_LABEL = "#fork-budget";

/**
 * 宿主副作用未执行标签前缀：网络/定时器全局（fetch/setTimeout…）在分析期
 * 不真实执行（Abs 实参喂原生实现会真发请求/真排定时器，且可能崩进程），
 * fail-closed 为 unknown#opaque。专用前缀让 check 映射为
 * `nudo:host-effect-blocked`，不复用「某函数被截断」文案。
 */
export const HOST_EFFECT_LABEL_PREFIX = "#host-effect:";

/** promise 微队列溢出标签（队列硬上限丢弃；check 映射，避免误报 recursion-truncated） */
export const PROMISE_MICRO_OVERFLOW_LABEL = "#promise-micro-overflow";
/** promise 微任务 drain 抛错标签（不得静默吞掉） */
export const PROMISE_MICRO_ERROR_LABEL = "#promise-micro-error";
/** Math 原生折叠抛错标签（宿主篡改/环境分叉的 Math.*；结果拓宽为 number 不得无观测） */
export const MATH_FOLD_ERROR_LABEL = "#math-fold-error";

/** 宿主副作用未执行观测（service/LSP 映射 nudo:host-effect-blocked；与调用截断同 collector 管道） */
export function noteHostEffectBlocked(name: string): void {
  noteAbsTruncation(`${HOST_EFFECT_LABEL_PREFIX}${name}`);
}

/** fork 超限观测（service/LSP 映射 nudo:fork-truncated；与调用截断同 collector 管道） */
export function noteEvalForkTruncation(): void {
  noteAbsTruncation(FORK_TRUNCATION_LABEL);
}

/**
 * 调整 fork 总次数上限。约定：n ≥ 1 的有限整数才生效（向下取整）；
 * 非法值（0 / 负数 / NaN / Infinity / 非数）回默认 MAX_EVAL_TOTAL_FORKS。
 * 返回实际生效值。core 无 IO——env/package.json 由 service 读取后 set 进来。
 */
export function setEvalForkBudgetLimit(n: number): number {
  const next =
    typeof n === "number" && Number.isFinite(n) && n >= 1
      ? Math.floor(n)
      : MAX_EVAL_TOTAL_FORKS;
  forkBudgetSlot.get().limit = next;
  return next;
}

export function getEvalForkBudgetLimit(): number {
  return forkBudgetSlot.get().limit;
}

export function getEvalForkCount(): number {
  return forkBudgetSlot.get().count;
}

/** 会话边界（enterEvalCallBudgetSession）只清预算计数：新执行会话拿满额度；
 *  截断旗标 latch 到宿主入口（resetEvalForkBudget），否则 stats 会与已上报的
 *  nudo:fork-truncated 自相矛盾（#158 同族）。 */
export function resetEvalForkCount(): void {
  forkBudgetSlot.get().count = 0;
}

/** 宿主入口前重置 fork 计数（与 resetAbsCallBudget / resetEvalCallBudget 同口径） */
export function resetEvalForkBudget(): void {
  const state = forkBudgetSlot.get();
  state.count = 0;
  state.noted = false;
  state.obs = 0;
  resetUnionWidthBudget();
}

// --- 联合宽度预算 ---------------------------------------------------------------
/**
 * 一个值域（联合 / sum）允许的最大成员数。
 *
 * fork 预算管「分支展开的次数」，调用预算管「函数进入次数」，都管不到
 * **单个值的可能值集合有多宽**：逐键递归的访问器、字符串折叠这类代码每深
 * 一层就把结果联合翻一倍（2^k 个成员）——fork 次数与调用深度远未到顶，联合
 * 却已经到几万个成员；`makeSum` 的去重对累计联合的每个成员各算一次结构键，
 * fork 臂再各复制一份。此前没有任何上限：nudo 自身的 `load-deps-fp.ts` 的
 * 联合一路涨到 131071 个成员，靠 `push(...members)` 的宿主 RangeError 才停下
 * 来（默认模式 90 秒，main 上 0.46 秒）。
 *
 * 超过上限的联合整体放宽为 unknown#opaque（fail-closed，与 fork 截断同一
 * 形态），并上报 `nudo:union-truncated`。不是可调旋钮：放宽只丢宽度，而
 * 成本随宽度超线性增长。
 *
 * 取 256：nudo 自身 `packages/core/src` 的 273 个非测试文件上，默认模式与
 * cli 模式各跑一遍，64 与 256 两档都没有改变任何一个文件的诊断计数；按耗时
 * 变化看，256 只影响到 1 个文件（`format/code-text.ts`，9 秒 → 1 秒），64
 * 还多 2 个（`builtins/json.ts`、`exec/runtime/state.ts`）——取影响面小的
 * 那档。`load-deps-fp.ts` 默认模式 90 秒 → 6 秒、cli 99 秒 → 7 秒，`leq.ts`
 * cli 从堆溢出 → 8 秒。
 */
export const MAX_UNION_WIDTH = 256;

/**
 * 专用标签：联合宽度截断不是「某个递归函数被截断」，不能复用函数名 label
 * （否则 check 会误报 nudo:recursion-truncated）。check / service 按此标签
 * 映射为 `nudo:union-truncated`（info —— 预算观测，非质量失败）。
 */
export const UNION_TRUNCATION_LABEL = "#union-width-budget";

/** 本轮（宿主入口内）是否发生过联合宽度截断（跨执行会话 latch，入口统一清） */
const unionTruncNotedSlot = createScopedStateSlot<boolean>({
  init: () => false,
});
/** 触发宽度上限时观测到的最大联合宽度（上屏归因段用） */
const maxUnionWidthSlot = createScopedStateSlot<number>({
  init: () => 0,
});

/** 联合超宽观测（check / service 映射 nudo:union-truncated；与调用截断同 collector 管道） */
export function noteUnionWidthTruncation(width: number): void {
  noteTrialTruncation("union");
  if (width > maxUnionWidthSlot.get()) maxUnionWidthSlot.set(width);
  if (unionTruncNotedSlot.get()) return;
  unionTruncNotedSlot.set(true);
  noteAbsTruncation(UNION_TRUNCATION_LABEL);
}

/** 宿主入口前清零（与 resetEvalForkBudget 同口径；旗标 latch 到宿主入口） */
export function resetUnionWidthBudget(): void {
  unionTruncNotedSlot.set(false);
  maxUnionWidthSlot.set(0);
}

/**
 * 隔离试算的共享截断观测：把 fork 计数/上限、循环与联合截断旗标重置为
 * 试算自己的初始值，跑完后原样恢复；同时开启 quiet/summary 挂起（与
 * `withSpeculativeEvalObservability` 同纪律）。返回**这次试算**是否在共享
 * 轴（fork / loop / union）上截断——与宿主此前是否截断无关。
 *
 * 只用于 `runWithIsolatedCallBudget`（core 内部；调用方另有独立 A/B 调用
 * 预算实例）。同步执行，不含 await。
 */
export function runSpeculativeEvalTrial<R>(
  maxForks: number,
  body: () => R,
): { result: R; truncated: TrialTruncation } {
  const prevQuiet = truncNoteQuietSlot.get();
  const prevSummary = evalSummarySuspendedSlot.get();
  const prevLoop = loopTruncatedSlot.get();
  const prevUnion = unionTruncNotedSlot.get();
  const prevUnionWidth = maxUnionWidthSlot.get();
  const forkState = forkBudgetSlot.get();
  const prevFork = {
    limit: forkState.limit,
    count: forkState.count,
    obs: forkState.obs,
    noted: forkState.noted,
  };
  const prevTrial = trialTruncationSlot.get();
  const trial: TrialTruncation = { fork: false, loop: false, union: false };
  truncNoteQuietSlot.set(true);
  evalSummarySuspendedSlot.set(true);
  loopTruncatedSlot.set(false);
  unionTruncNotedSlot.set(false);
  maxUnionWidthSlot.set(0);
  forkState.limit = maxForks;
  forkState.count = 0;
  forkState.obs = 0;
  forkState.noted = false;
  trialTruncationSlot.set(trial);
  try {
    const result = body();
    return { result, truncated: trial };
  } finally {
    truncNoteQuietSlot.set(prevQuiet);
    evalSummarySuspendedSlot.set(prevSummary);
    loopTruncatedSlot.set(prevLoop);
    unionTruncNotedSlot.set(prevUnion);
    maxUnionWidthSlot.set(prevUnionWidth);
    forkState.limit = prevFork.limit;
    forkState.count = prevFork.count;
    forkState.obs = prevFork.obs;
    forkState.noted = prevFork.noted;
    trialTruncationSlot.set(prevTrial);
  }
}

/** $fork 入口：超限放弃该分支（调用方返回 unknown = 最保守，安全）。 */
export function bumpEvalForkBudget(): boolean {
  // 观测口径 = 尝试次数（与预算计数同 ++，可超 maxForks——超限量本身就是信号）
  const state = forkBudgetSlot.get();
  state.obs++;
  const next = ++state.count;
  if (next <= state.limit) return true;
  noteTrialTruncation("fork");
  if (!state.noted) {
    state.noted = true;
    noteEvalForkTruncation();
  }
  return false;
}

/**
 * Replay a cached read-only summary's fork-budget observation so multi-target
 * budget telemetry matches an uncached single run.
 */
export function replayEvalForkBudget(count: number): void {
  for (let i = 0; i < count; i++) bumpEvalForkBudget();
}

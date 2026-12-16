/**
 * 分析级可变状态的 collector 作用域隔离：
 * - 交错（await 窗口）的两轮分析各自拥有独立预算 / 截断旗标 / 引理账本 /
 *   类注册表与 epoch / live-import 观察窗与刷新纪元 / promise 路径臂；
 * - 一方 reset / clearBClasses 只影响当前作用域，不抹掉另一方；
 * - 顶层作用域结束把终态写回 fallback（作用域外单次分析观测口径不变）。
 */
import { describe, it, expect, afterEach } from "vitest";
import { runWithCollectorScope } from "../collector-scope.ts";
import { gt, type Pred } from "../pred.ts";
import { lit, v } from "../term.ts";
import {
  enterCall,
  exitCall,
  noteAbsTruncation,
  noteLoopTruncation,
  getAbsCallBudgetStats,
  resetAbsCallBudget,
  resetEvalForkBudget,
  createCallBudget,
  swapAbsCallBudget,
} from "../call-budget.ts";
import {
  enterEvalCallBudgetSession,
  exitEvalCallBudgetSession,
  evalEnterCall,
  evalExitCall,
  getEvalCallBudgetState,
  resetEvalCallBudget,
  runEvalCallBudgetTrial,
} from "../exec/calls.ts";
import {
  noteAssumeConsumed,
  assumeConsumed,
  resetAssumeConsumed,
} from "../assume-ledger.ts";
import {
  beginClassEpoch,
  registerEvalClass,
  getEvalClass,
  clearBClasses,
} from "../state/class-registry.ts";
import {
  newImportSlotTable,
  addImportSlot,
  holdImportSlots,
  liveExportGetter,
  beginImportObserve,
  endImportObserve,
  noteModuleEntry,
  refreshLiveImports,
} from "../exec/live-imports.ts";
import {
  enterPromiseExecutorScope,
  leavePromiseExecutorScope,
  enterPromiseForkArm,
  leavePromiseForkArm,
  currentPromiseSettleArm,
} from "../builtins/promise.ts";

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const premiseA: Pred = gt(v("x"), lit(1));
const premiseB: Pred = gt(v("x"), lit(2));

afterEach(() => {
  resetAbsCallBudget();
  resetEvalCallBudget();
  resetEvalForkBudget();
  resetAssumeConsumed();
  clearBClasses();
});

describe("分析作用域：可变状态隔离", () => {
  it("交错作用域的预算 / 截断 / 引理账本 / 类注册表互不串台；一方 reset 不影响另一方", async () => {
    clearBClasses();
    const aReady = deferred();
    const bDone = deferred();

    const runA = runWithCollectorScope(async () => {
      enterEvalCallBudgetSession();
      expect(evalEnterCall("fa", { tag: "a" }, []).ok).toBe(true);
      expect(enterCall("a-key", "a-fn")).toBe(true);
      noteAbsTruncation("a-trunc", "cycle");
      noteLoopTruncation("a-loop");
      noteAssumeConsumed(premiseA);
      beginClassEpoch();
      registerEvalClass({ name: "SharedBox", methods: { a: (t) => t } });
      aReady.resolve();
      await bDone.promise;
      const stats = getAbsCallBudgetStats();
      const evalState = getEvalCallBudgetState();
      const consumed = [...assumeConsumed()];
      const methods = Object.keys(getEvalClass("SharedBox")?.methods ?? {});
      exitCall();
      evalExitCall();
      exitEvalCallBudgetSession();
      return {
        evalDepth: evalState.depth,
        reasons: stats.reasons,
        loopTruncated: stats.loopTruncated,
        consumed,
        methods,
      };
    });

    const runB = runWithCollectorScope(async () => {
      await aReady.promise;
      enterEvalCallBudgetSession();
      expect(evalEnterCall("fb", { tag: "b" }, []).ok).toBe(true);
      expect(enterCall("b-key", "b-fn")).toBe(true);
      noteAbsTruncation("b-trunc", "depth");
      noteAssumeConsumed(premiseB);
      beginClassEpoch();
      registerEvalClass({ name: "SharedBox", methods: { b: (t) => t } });
      const beforeReset = {
        reasons: getAbsCallBudgetStats().reasons,
        consumed: [...assumeConsumed()],
        methods: Object.keys(getEvalClass("SharedBox")?.methods ?? {}),
        evalDepth: getEvalCallBudgetState().depth,
      };
      // 本作用域 reset：只清本作用域状态
      resetAbsCallBudget();
      resetEvalCallBudget();
      resetAssumeConsumed();
      clearBClasses();
      const afterReset = {
        truncated: getAbsCallBudgetStats().truncated,
        loopTruncated: getAbsCallBudgetStats().loopTruncated,
        consumed: [...assumeConsumed()],
        cls: getEvalClass("SharedBox"),
        evalDepth: getEvalCallBudgetState().depth,
        sessionDepth: getEvalCallBudgetState().sessionDepth,
      };
      exitEvalCallBudgetSession();
      bDone.resolve();
      return { beforeReset, afterReset };
    });

    const [a, b] = await Promise.all([runA, runB]);

    // B 自己写、reset 前的状态不含 A 的写入
    expect(b.beforeReset.reasons).toEqual(["depth"]);
    expect(b.beforeReset.consumed).toEqual([premiseB]);
    expect(b.beforeReset.methods).toEqual(["b"]);
    expect(b.beforeReset.evalDepth).toBe(1);
    // B reset 清干净自身
    expect(b.afterReset).toEqual({
      truncated: false,
      loopTruncated: false,
      consumed: [],
      cls: undefined,
      evalDepth: 0,
      sessionDepth: 0,
    });
    // A 在 B reset 后仍保有自己全部状态
    expect(a.evalDepth).toBe(1);
    expect(a.reasons).toEqual(["cycle"]);
    expect(a.loopTruncated).toBe(true);
    expect(a.consumed).toEqual([premiseA]);
    expect(a.methods).toEqual(["a"]);
  });

  it("交错作用域的 live-import 观察窗与刷新纪元互不串台", async () => {
    // 可观测刷新次数的 slot 表（REREAD 探测：每次 refresh 都走 read）
    const table = newImportSlotTable();
    const holder = { owner: "import-scope-test" };
    let readCalls = 0;
    addImportSlot(
      table,
      () => {
        readCalls++;
        return { value: 1, probe: undefined, raw: undefined, absent: false, fixed: false };
      },
      () => {},
      { value: 1, probe: undefined, raw: undefined, absent: false, fixed: false },
    );
    holdImportSlots(holder, table);

    const aOpen = deferred();
    const bOpen = deferred();
    const aRead = deferred();
    const bRefreshed = deferred();
    const bRead = deferred();

    const runA = runWithCollectorScope(async () => {
      noteModuleEntry();
      const getter = liveExportGetter(() => "a");
      const mark = beginImportObserve();
      aOpen.resolve();
      await bOpen.promise;
      getter();
      aRead.resolve();
      await bRead.promise;
      const observed = endImportObserve(mark);
      const before = readCalls;
      refreshLiveImports();
      return { raw: observed.raw, refreshDelta: readCalls - before };
    });

    const runB = runWithCollectorScope(async () => {
      await aOpen.promise;
      noteModuleEntry();
      const getter = liveExportGetter(() => "b");
      const mark = beginImportObserve();
      bOpen.resolve();
      await aRead.promise;
      getter();
      const before = readCalls;
      refreshLiveImports();
      const refreshDelta = readCalls - before;
      bRefreshed.resolve();
      await bRead.promise;
      const observed = endImportObserve(mark);
      bRead.resolve();
      return { raw: observed.raw, refreshDelta };
    });

    // A 要等 B 已刷新后再刷新：若共享纪元，A 会被误判为「已刷新」
    const waitBRefreshed = (async () => {
      await bRefreshed.promise;
      bRead.resolve();
    })();
    const [a, b] = await Promise.all([runA, runB, waitBRefreshed]);
    expect(a).toEqual({ raw: "a", refreshDelta: 1 });
    expect(b).toEqual({ raw: "b", refreshDelta: 1 });
  });

  it("交错作用域的 promise executor 路径臂 token 独立", async () => {
    const aArm = deferred();
    const bArm = deferred();
    const release = deferred();

    const runA = runWithCollectorScope(async () => {
      enterPromiseExecutorScope();
      enterPromiseForkArm();
      const own = currentPromiseSettleArm();
      aArm.resolve();
      await bArm.promise;
      const afterB = currentPromiseSettleArm();
      release.resolve();
      leavePromiseForkArm();
      leavePromiseExecutorScope([]);
      return { own, afterB };
    });

    const runB = runWithCollectorScope(async () => {
      await aArm.promise;
      enterPromiseExecutorScope();
      enterPromiseForkArm();
      const own = currentPromiseSettleArm();
      bArm.resolve();
      await release.promise;
      leavePromiseForkArm();
      leavePromiseExecutorScope([]);
      return { own };
    });

    const [a, b] = await Promise.all([runA, runB]);
    expect(a).toEqual({ own: 1, afterB: 1 });
    expect(b).toEqual({ own: 1 });
  });

  it("显式试算预算实例跨嵌套作用域不被 shadow（A swap 与 B trial 均生效）", () => {
    const aTrial = createCallBudget({ maxDepth: 4, maxCalls: 4 });
    const restore = swapAbsCallBudget(aTrial);
    try {
      runWithCollectorScope(() => {
        expect(enterCall("delegate-a", "f")).toBe(true);
        exitCall();
      });
    } finally {
      restore();
    }
    expect(aTrial.stats().calls).toBe(1);

    const trial = runEvalCallBudgetTrial({ depth: 1, calls: 10 }, () =>
      runWithCollectorScope(() => {
        const first = evalEnterCall("delegate-fa", {}, []);
        const second = evalEnterCall("delegate-fb", {}, []);
        evalExitCall();
        return { first: first.ok, second: second.ok };
      }),
    );
    expect(trial.result).toEqual({ first: true, second: false });
    expect(trial.budgetTruncated).toBe(true);
  });

  it("顶层作用域退出后，单次分析终态对作用域外观测可见（fallback 写回）", () => {
    const final = runWithCollectorScope(() => {
      noteAbsTruncation("single-trunc", "depth");
      noteLoopTruncation("single-loop");
      noteAssumeConsumed(premiseA);
      return getAbsCallBudgetStats().truncated;
    });
    expect(final).toBe(true);
    expect(getAbsCallBudgetStats().truncated).toBe(true);
    expect(getAbsCallBudgetStats().loopTruncated).toBe(true);
    expect(getAbsCallBudgetStats().reasons).toContain("depth");
    expect(assumeConsumed()).toContain(premiseA);
  });
});

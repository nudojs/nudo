/**
 * Collector 作用域（ALS）：模块级 collector / 诊断通道的 await 窗口隔离。
 *
 * 两个断言族：
 * 1. fallback（无作用域）= 收敛前的模块全局语义——含交错下的串台
 * （「await 窗口偷诊断」事故形态的活体证明：collector 被交错方覆盖后，
 * 本分析的发射全部落进别人的 collector / 静默丢失）。
 * 2. runWithCollectorScope 内：交错分析各开各的 store，互不串台；
 * new Function 求值路径（transpile 注入的 runtime 跨帧读 collector）
 * 在嵌套 + await 间隔两场景下仍读到最内层正确值。
 */
import {describe, it, expect} from "vitest";
import {
  runWithCollectorScope,
  createScopedSlot,
  createScopedStateSlot,
  currentEvalRoundEpoch,
  registerCollectorScopeParticipant,
} from "../collector-scope.ts";
import {createScopedDiagChannel} from "../diagnostics/diag-channel.ts";
import {setAbsTruncationCollector, noteAbsTruncation, resetAbsCallBudget} from "../call-budget.ts";
import {setEvalCallCollector, setEvalAssignCollector} from "../exec/calls.ts";
import {runTranspiled, callTranspiledExportFull} from "../exec/run.ts";
import {checkSource} from "../check/check.ts";
import {execNudoModule, resetNudoModuleExecCache, setRefineDiagCollector, takeRefineDiags, refineDiagCount, takeRefineDiagsSince} from "../refine.ts";

/** 打点：不走真实求值，隔离验证 collector 路由本身 */
function emitTruncation(label: string): void {
  noteAbsTruncation(label);
}

describe("collector 作用域：scoped slot / channel 原语", () => {
  it("无作用域 = fallback 模块全局（今日语义）：set/get 全局可见", () => {
    const slot = createScopedSlot<number>(() => 0);
    expect(slot.get()).toBe(0);
    slot.set(7);
    expect(slot.get()).toBe(7);
    // 嵌套 runScoped 继承进入时值；退出后回落 fallback
    const inner = slot.runScoped(() => {
      expect(slot.get()).toBe(7);
      slot.set(8);
      return slot.get();
    });
    expect(inner).toBe(8);
    expect(slot.get()).toBe(7);
  });

  it("diag channel：作用域内空缓冲/seq 归零、观察者继承", () => {
    const chan = createScopedDiagChannel<string>(8);
    const seen: string[] = [];
    chan.setCollector((d) => seen.push(d));
    chan.emit("fallback-entry");
    expect(chan.count()).toBe(1);
    const out = chan.runScoped(() => {
      // 空缓冲 + seq 归零；观察者继承（宿主在分析外装的观察器继续可见）
      expect(chan.count()).toBe(0);
      chan.emit("scoped-entry");
      return chan.take();
    });
    expect(out).toEqual(["scoped-entry"]);
    expect(seen).toEqual(["fallback-entry", "scoped-entry"]);
    // 作用域外缓冲未被作用域内条目污染
    expect(chan.take()).toEqual(["fallback-entry"]);
  });
});

describe("collector 作用域：await 窗口交错", () => {
  /**
 * 一次「分析」：装 truncation collector → await（窗口）→ 发射 → restore。
 * scope=true 时整段包 runWithCollectorScope。
 */
  async function observedAnalysis(
    tag: string,
    delayMs: number,
    scope: boolean,
  ): Promise<string[]> {
    const seen: string[] = [];
    const prev = setAbsTruncationCollector((l) => seen.push(`${tag}<-${l}`));
    const body = async () => {
      await new Promise((r) => setTimeout(r, delayMs));
      emitTruncation(tag);
      return seen;
    };
    const out = scope ? await runWithCollectorScope(body) : await body();
    setAbsTruncationCollector(prev);
    return out;
  }

  it("fallback（今日模块全局）：交错分析互相偷走对方的发射（活体证明）", async () => {
    resetAbsCallBudget();
    setAbsTruncationCollector(null);
    // A(5ms) 先恢复：此刻全局 collector 已被后启动的 B 覆盖 → A 的发射进 B
    // 的 collector；A restore 又把全局砸回 null → B 自己的发射彻底丢失。
    const [a, b] = await Promise.all([
      observedAnalysis("A", 5, false),
      observedAnalysis("B", 25, false),
    ]);
    // 今日行为的证明：A 的发射被 B 偷走，B 的发射被 A 的 restore 静默
    expect(a).toEqual([]);
    expect(b).toEqual(["B<-A"]);
    setAbsTruncationCollector(null);
  });

  it("scoped：交错分析各收各的，await 后 collector 仍绑定本分析", async () => {
    resetAbsCallBudget();
    setAbsTruncationCollector(null);
    const [a, b] = await Promise.all([
      observedAnalysis("A", 5, true),
      observedAnalysis("B", 25, true),
    ]);
    expect(a).toEqual(["A<-A"]);
    expect(b).toEqual(["B<-B"]);
    setAbsTruncationCollector(null);
  });

  it("scoped：诊断缓冲不串台——交错分析的 refine 诊断不进对方缓冲", async () => {
    resetNudoModuleExecCache();
    setRefineDiagCollector(null);
    takeRefineDiags();
    // 每方在自己作用域内 await 后触发一次侧车加载失败诊断（不同 specifier
    // 避开 exec 缓存去重），另一方的缓冲里不得出现它
    async function diagAnalysis(spec: string, delayMs: number): Promise<string[]> {
      return runWithCollectorScope(async () => {
        await new Promise((r) => setTimeout(r, delayMs));
        const since = refineDiagCount();
        execNudoModule(
          `import {v} from "${spec}";\nexport const p = v;\n`,
        );
        return takeRefineDiagsSince(since).map((d) => d.message);
      });
    }
    const [a, b] = await Promise.all([
      diagAnalysis("./a-als.nudo.js", 5),
      diagAnalysis("./b-als.nudo.js", 25),
    ]);
    expect(a.length).toBeGreaterThan(0);
    expect(b.length).toBeGreaterThan(0);
    expect(a.every((m) => m.includes("a-als.nudo.js"))).toBe(true);
    expect(b.every((m) => m.includes("b-als.nudo.js"))).toBe(true);
    // 作用域内条目不泄漏到模块级 fallback 缓冲
    expect(takeRefineDiags().filter((d) => d.message.includes("als.nudo.js"))).toEqual([]);
    setRefineDiagCollector(null);
  });
});

describe("collector 作用域：new Function 求值路径", () => {
  // 求值路径的调用点记录只记 $callNamed（函数体内的具名调用）——
  // 导出顶层调用本身不进 evalCall collector（见 exec/calls.ts 语义）
  const SRC_A = `export function entryA() { return helperA(); }\nfunction helperA() { return 1; }`;
  const SRC_B = `export function entryB() { return helperB(); }\nfunction helperB() { return 2; }`;

  /** 触发一次真实求值的调用点记录（transpile → new Function → $callNamed） */
  function evalCall(collectorSeen: string[], entry: string, helper: string, src: string): void {
    const prev = setEvalCallCollector((r) => collectorSeen.push(r.fnName));
    try {
      const run = runTranspiled(src, { mode: "analyze" });
      callTranspiledExportFull(run, entry, []);
      collectorSeen.push(`#${helper}-restore`);
    } finally {
      setEvalCallCollector(prev);
    }
  }

  it("嵌套作用域：runtime 跨帧读最内层 store（外层 collector 不被内层偷走）", () => {
    const outerSeen: string[] = [];
    const innerSeen: string[] = [];
    setEvalCallCollector((r) => outerSeen.push(r.fnName));
    try {
      runWithCollectorScope(() => {
        runWithCollectorScope(() => {
          // 幂等标记使内层复用外层 store：内层 save/restore 配对作用于
          // 同一 store，restore 后回到外层 collector 语义
          evalCall(innerSeen, "entryA", "helperA", SRC_A);
        });
        // 内层 restore 后，外层 collector 继续接收
        evalCall(outerSeen, "entryB", "helperB", SRC_B);
      });
    } finally {
      setEvalCallCollector(null);
    }
    expect(innerSeen).toEqual(["helperA", "#helperA-restore"]);
    expect(outerSeen).toEqual(["helperB", "#helperB-restore"]);
  });

  it("await 间隔：作用域跨 await 后 runtime 仍读到本分析 collector", async () => {
    const seen: string[] = [];
    await runWithCollectorScope(async () => {
      setEvalCallCollector((r) => seen.push(r.fnName));
      await new Promise((r) => setTimeout(r, 5));
      const run = runTranspiled(SRC_A, { mode: "analyze" });
      callTranspiledExportFull(run, "entryA", []);
    });
    setEvalCallCollector(null);
    expect(seen).toContain("helperA");
  });

  it("交错：两段求值分析 await 后各收各的调用记录", async () => {
    async function evalAnalysis(tag: string, delayMs: number): Promise<string[]> {
      return runWithCollectorScope(async () => {
        const seen: string[] = [];
        await new Promise((r) => setTimeout(r, delayMs));
        const prev = setEvalCallCollector((r) => seen.push(r.fnName));
        try {
          const run = runTranspiled(tag === "A" ? SRC_A : SRC_B, { mode: "analyze" });
          callTranspiledExportFull(run, tag === "A" ? "entryA" : "entryB", []);
        } finally {
          setEvalCallCollector(prev);
        }
        return seen;
      });
    }
    const [a, b] = await Promise.all([evalAnalysis("A", 5), evalAnalysis("B", 25)]);
    expect(a).toContain("helperA");
    expect(a).not.toContain("helperB");
    expect(b).toContain("helperB");
    expect(b).not.toContain("helperA");
  });

  it("assign collector（$assignRecord 插桩）在作用域内照常工作", () => {
    const records: Array<{ name: string }> = [];
    runWithCollectorScope(() => {
      const prev = setEvalAssignCollector((r) => records.push({ name: r.name }));
      try {
        runTranspiled(`let n = 1; n = "str";`, { mode: "analyze" });
      } finally {
        setEvalAssignCollector(prev);
      }
    });
    expect(records.map((r) => r.name)).toContain("n");
  });
});

describe("collector 作用域：checkSource 入口", () => {
  it("作用域内外报告一致（同步行为零变更）", () => {
    const src = `/** @nudo:contract number().gt(0) */\nexport function f(x) { return x; }\nf(-1);\n`;
    const plain = checkSource("als-plain.ts", src);
    const scoped = runWithCollectorScope(() => checkSource("als-scoped.ts", src));
    expect(scoped.ok).toBe(plain.ok);
    expect(scoped.issues.map((i) => `${i.code}:${i.message}`)).toEqual(
      plain.issues.map((i) => `${i.code}:${i.message}`),
    );
    expect(scoped.signatures.length).toBe(plain.signatures.length);
  });

  it("作用域内的 checkSource 不泄漏诊断到模块级 fallback 缓冲", () => {
    resetNudoModuleExecCache();
    takeRefineDiags();
    runWithCollectorScope(() => {
      checkSource(
        "als-sidecar.ts",
        `import {v} from "./als-c-plain.nudo.js";\nexport const p = v;\n`,
      );
    });
    // checkSource 在自己的作用域内排干（takeSince）——fallback 缓冲不应
    // 残留本次分析的侧车诊断
    expect(
      takeRefineDiags().filter((d) => d.message.includes("als-c-plain.nudo.js")),
    ).toEqual([]);
  });
});

describe("collector 作用域：共享 frame 与状态槽生命周期", () => {
  // 状态槽测试用槽（在文件收集期创建一次；每个测试显式重置 fallback）
  let customPublished: Array<{ scope: number; fallback: number }> = [];
  const initScopeSlot = createScopedStateSlot<number>({
    init: () => 100,
    initScope: (fallback) => fallback + 1,
  });
  const autoPublishSlot = createScopedStateSlot<number>({
    init: () => 5,
  });
  const noPublishSlot = createScopedStateSlot<number>({
    init: () => 42,
    publish: false,
  });
  const customPublishSlot = createScopedStateSlot<number>({
    init: () => 0,
    initScope: (fallback) => fallback + 10,
    publish: (scope, fallback) => {
      customPublished.push({scope, fallback});
    },
  });

  // 外部参与者路径：沿用既有 registerCollectorScopeParticipant 形态
  const externalSlot = createScopedSlot<number>(() => 0);
  registerCollectorScopeParticipant((body) => externalSlot.runScoped(body));

  it("plain 槽：runScoped/runFresh 在 throw 与 await 后恢复，嵌套继承内层修改", async () => {
    const slot = createScopedSlot<string>(() => "fallback");
    slot.set("base");
    expect(() =>
      slot.runScoped(() => {
        slot.set("inner");
        throw new Error("scoped-throw");
      }),
    ).toThrow("scoped-throw");
    expect(slot.get()).toBe("base");
    expect(() =>
      slot.runFresh(() => {
        slot.set("fresh");
        throw new Error("fresh-throw");
      }),
    ).toThrow("fresh-throw");
    expect(slot.get()).toBe("base");

    await slot.runScoped(async () => {
      expect(slot.get()).toBe("base");
      slot.set("async-scoped");
      await Promise.resolve();
      expect(slot.get()).toBe("async-scoped");
    });
    expect(slot.get()).toBe("base");

    await slot.runFresh(async () => {
      expect(slot.get()).toBe("fallback");
      slot.set("async-fresh");
      await Promise.resolve();
      expect(slot.get()).toBe("async-fresh");
    });
    expect(slot.get()).toBe("base");

    slot.runScoped(() => {
      slot.set("outer");
      slot.runScoped(() => {
        expect(slot.get()).toBe("outer");
        slot.set("inner");
        expect(slot.get()).toBe("inner");
      });
      expect(slot.get()).toBe("outer");
    });
    expect(slot.get()).toBe("base");
  });

  it("plain 槽：runScoped/runFresh 共享非目标槽 cell，仅目标槽隔离", () => {
    const a = createScopedSlot<number>(() => 1);
    const b = createScopedSlot<number>(() => 10);
    b.set(100);
    b.runScoped(() => {
      b.set(200);
      a.runScoped(() => {
        expect(a.get()).toBe(1);
        expect(b.get()).toBe(200);
        a.set(2);
        b.set(300); // 共享父 frame 的 b cell
        expect(a.get()).toBe(2);
        expect(b.get()).toBe(300);
      });
      // a 无 cell ⇒ 写 fallback；b 的共享 cell 修改保留
      expect(a.get()).toBe(1);
      expect(b.get()).toBe(300);
      b.runFresh(() => {
        expect(a.get()).toBe(1);
        expect(b.get()).toBe(10);
        b.set(400);
        a.set(5);
        expect(b.get()).toBe(400);
      });
      expect(b.get()).toBe(300);
      expect(a.get()).toBe(5);
    });
    expect(b.get()).toBe(100);
    expect(a.get()).toBe(5);

    // runFresh 只隔离目标槽：其他槽仍共享外层已存在的 cell
    a.runScoped(() => {
      a.set(7);
      b.runFresh(() => {
        expect(a.get()).toBe(7);
        a.set(8);
        expect(b.get()).toBe(10);
      });
      expect(a.get()).toBe(8);
    });
  });

  it("plain 槽：交错 await 作用域各持自己的 frame", async () => {
    const slot = createScopedSlot<number>(() => 0);
    slot.set(0);
    let resolveA!: () => void;
    let resolveB!: () => void;
    const pa = slot.runScoped(async () => {
      slot.set(1);
      await new Promise<void>((resolve) => {
        resolveA = resolve;
      });
      return slot.get();
    });
    const pb = slot.runScoped(async () => {
      slot.set(2);
      await new Promise<void>((resolve) => {
        resolveB = resolve;
      });
      return slot.get();
    });
    resolveB();
    expect(await pb).toBe(2);
    resolveA();
    expect(await pa).toBe(1);
    expect(slot.get()).toBe(0);
  });

  it("作用域存在后动态创建的槽回退 fallback（旧按槽 ALS 语义）", () => {
    let lateGet: (() => number) | undefined;
    runWithCollectorScope(() => {
      const late = createScopedSlot<number>(() => 7);
      lateGet = () => late.get();
      expect(late.get()).toBe(7);
      late.set(8);
      expect(late.get()).toBe(8);
      late.runScoped(() => {
        expect(late.get()).toBe(8);
        late.set(9);
        expect(late.get()).toBe(9);
      });
      expect(late.get()).toBe(8);
    });
    expect(lateGet!()).toBe(8);
  });

  it("状态槽：顶层 initScope/publish、publish:false 跳过、自定义 publish 入参", () => {
    initScopeSlot.set(10);
    autoPublishSlot.set(5);
    noPublishSlot.set(42);
    customPublishSlot.set(0);
    customPublished = [];
    const result = runWithCollectorScope(() => {
      expect(initScopeSlot.get()).toBe(11);
      expect(autoPublishSlot.get()).toBe(5);
      expect(noPublishSlot.get()).toBe(42);
      expect(customPublishSlot.get()).toBe(10);
      initScopeSlot.set(20);
      autoPublishSlot.set(7);
      noPublishSlot.set(99);
      customPublishSlot.set(3);
      return "ok";
    });
    expect(result).toBe("ok");
    expect(initScopeSlot.get()).toBe(20);
    expect(autoPublishSlot.get()).toBe(7);
    expect(noPublishSlot.get()).toBe(42);
    expect(customPublishSlot.get()).toBe(0);
    expect(customPublished).toEqual([{scope: 3, fallback: 0}]);
  });

  it("状态槽：嵌套幂等不重跑 initScope；正常/throw/async settle/reject 均发布", async () => {
    initScopeSlot.set(50);
    const nested = runWithCollectorScope(() => {
      expect(initScopeSlot.get()).toBe(51);
      initScopeSlot.set(60);
      return runWithCollectorScope(() => {
        expect(initScopeSlot.get()).toBe(60);
        initScopeSlot.set(61);
        return initScopeSlot.get();
      });
    });
    expect(nested).toBe(61);
    expect(initScopeSlot.get()).toBe(61);

    autoPublishSlot.set(0);
    let syncError: unknown;
    try {
      runWithCollectorScope(() => {
        autoPublishSlot.set(31);
        throw new Error("sync-boom");
      });
    } catch (e) {
      syncError = e;
    }
    expect((syncError as Error).message).toBe("sync-boom");
    expect(autoPublishSlot.get()).toBe(31);

    let release!: () => void;
    const pending = runWithCollectorScope(async () => {
      autoPublishSlot.set(21);
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      autoPublishSlot.set(22);
      return "done";
    });
    // settle 前不得提前写回 fallback
    expect(autoPublishSlot.get()).toBe(31);
    release();
    await expect(pending).resolves.toBe("done");
    expect(autoPublishSlot.get()).toBe(22);

    autoPublishSlot.set(0);
    await expect(
      runWithCollectorScope(async () => {
        await Promise.resolve();
        autoPublishSlot.set(32);
        throw new Error("async-boom");
      }),
    ).rejects.toThrow("async-boom");
    expect(autoPublishSlot.get()).toBe(32);

    customPublishSlot.set(4);
    customPublished = [];
    await expect(
      runWithCollectorScope(async () => {
        customPublishSlot.set(9);
        await Promise.resolve();
        throw new Error("custom-boom");
      }),
    ).rejects.toThrow("custom-boom");
    expect(customPublished).toEqual([{scope: 9, fallback: 4}]);
  });

  it("状态槽：并发 async 作用域互不串台，各自 settle 写回终态", async () => {
    autoPublishSlot.set(0);
    let resolveA!: () => void;
    let resolveB!: () => void;
    const pa = runWithCollectorScope(async () => {
      autoPublishSlot.set(1);
      await new Promise<void>((resolve) => {
        resolveA = resolve;
      });
      return autoPublishSlot.get();
    });
    const pb = runWithCollectorScope(async () => {
      autoPublishSlot.set(2);
      await new Promise<void>((resolve) => {
        resolveB = resolve;
      });
      return autoPublishSlot.get();
    });
    resolveB();
    expect(await pb).toBe(2);
    expect(autoPublishSlot.get()).toBe(2);
    resolveA();
    expect(await pa).toBe(1);
    expect(autoPublishSlot.get()).toBe(1);
  });

  it("epoch：仅最外层进入 +1，嵌套与 await 后不涨；throw 仍涨", async () => {
    const before = currentEvalRoundEpoch();
    let outer = 0;
    let inner = 0;
    const result = runWithCollectorScope(() => {
      outer = currentEvalRoundEpoch();
      return runWithCollectorScope(async () => {
        inner = currentEvalRoundEpoch();
        await Promise.resolve();
        expect(currentEvalRoundEpoch()).toBe(outer);
        return "ok";
      });
    });
    await expect(result).resolves.toBe("ok");
    expect(outer).toBe(before + 1);
    expect(inner).toBe(outer);
    expect(currentEvalRoundEpoch()).toBe(outer);

    const beforeThrow = currentEvalRoundEpoch();
    expect(() =>
      runWithCollectorScope(() => {
        throw new Error("epoch-throw");
      }),
    ).toThrow("epoch-throw");
    expect(currentEvalRoundEpoch()).toBe(beforeThrow + 1);
  });

  it("外部参与者：body 同步返回后启动的异步续体仍绑定本作用域 cell", async () => {
    externalSlot.set(0);
    let release!: () => void;
    const continuation = new Promise<number>((resolve) => {
      const out = runWithCollectorScope(() => {
        expect(externalSlot.get()).toBe(0);
        externalSlot.set(11);
        void (async () => {
          await new Promise<void>((r) => {
            release = r;
          });
          resolve(externalSlot.get());
        })();
        return "sync-return";
      });
      expect(out).toBe("sync-return");
    });
    // 顶层同步返回后 fallback 不受影响，但异步续体仍见自己的 cell
    expect(externalSlot.get()).toBe(0);
    release();
    await expect(continuation).resolves.toBe(11);
    expect(externalSlot.get()).toBe(0);
  });

  it("外部参与者：每个分析作用域独立 runScoped，跨 await 互不串台", async () => {
    externalSlot.set(0);
    let resolveA!: () => void;
    let resolveB!: () => void;
    const pa = runWithCollectorScope(async () => {
      expect(externalSlot.get()).toBe(0);
      externalSlot.set(1);
      await new Promise<void>((resolve) => {
        resolveA = resolve;
      });
      return externalSlot.get();
    });
    const pb = runWithCollectorScope(async () => {
      expect(externalSlot.get()).toBe(0);
      externalSlot.set(2);
      await new Promise<void>((resolve) => {
        resolveB = resolve;
      });
      return externalSlot.get();
    });
    resolveB();
    expect(await pb).toBe(2);
    resolveA();
    expect(await pa).toBe(1);
    expect(externalSlot.get()).toBe(0);
  });
});

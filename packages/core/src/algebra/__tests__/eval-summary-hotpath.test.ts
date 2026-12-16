/**
 * 求值摘要热路径门控回归：
 * - A 路径非默认预算 / 试算挂起时跳过摘要（缓存命中与写入），恢复默认后继续复用；
 * - B 路径命名摘要资格按 fn+name 缓存：同名命中复用，改名/别名仍走原路径；
 * - 调用预算 active-key 成员判定（Set）保持 cycle/depth/calls 归因顺序与栈退出语义。
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Abs } from "../abs.ts";
import { numLit } from "../abs.ts";
import { absFunction } from "../abs-fn.ts";
import {
  createCallBudget,
  getAbsCallBudgetStats,
  resetAbsCallBudget,
  withFnBudgetOverride,
  withSpeculativeEvalObservability,
} from "../call-budget.ts";
import { $call } from "../exec/call.ts";
import { $callNamed } from "../exec/calls.ts";
import { $lit } from "../exec/runtime/state.ts";

/**
 * 构造转译产物形态的纯自递归函数（test 模块 import 会被转换改写，
 * 不能直接用作纯判据样本；new Function 保留 `$lit/$callNamed` 源码形态）。
 */
function makeNamedCandidate(): (...args: Abs[]) => Abs {
  const factory = new Function(
    "$callNamed",
    "$lit",
    `return function namedPureCandidate(x) {
      if (x) { return $lit(1); }
      return $callNamed("namedPureCandidate", namedPureCandidate, []);
    };`,
  );
  return factory(
    (name: string, fn: unknown, args: Abs[]) => $callNamed(name, fn, args),
    $lit,
  ) as (...args: Abs[]) => Abs;
}

beforeEach(() => {
  resetAbsCallBudget();
});
afterEach(() => {
  resetAbsCallBudget();
});

describe("求值摘要热路径门控", () => {
  it("A 路径：非默认预算与试算挂起时不命中/不写入摘要，恢复后继续复用", () => {
    let applies = 0;
    const fn = absFunction(["x"], {
      apply: (args) => {
        applies++;
        return args[0] ?? numLit(0);
      },
      effectFree: true,
      closed: true,
    });
    const arg = numLit(7);

    // 默认预算：首次执行写入精确摘要，第二次命中（不再执行 apply）
    $call(fn, [arg]);
    $call(fn, [arg]);
    expect(applies).toBe(1);

    // 非默认预算即使已有条目也不得命中摘要、不得写入新条目
    withFnBudgetOverride({ calls: 100 }, () => {
      $call(fn, [arg]);
      $call(fn, [arg]);
    });
    expect(applies).toBe(3);

    // 试算挂起期同样不命中/不写入
    withSpeculativeEvalObservability(() => {
      $call(fn, [arg]);
      $call(fn, [arg]);
    });
    expect(applies).toBe(5);

    // 恢复默认预算：原有默认预算条目仍可命中
    $call(fn, [arg]);
    expect(applies).toBe(5);
  });

  it("B 路径：命名摘要资格缓存按 fn+name 生效，改名/别名不误命中", () => {
    const candidate = makeNamedCandidate();
    const arg = $lit(1);
    const first = $callNamed("namedPureCandidate", candidate, [arg]);
    expect(first.shape.k).toBe("prim");
    expect(getAbsCallBudgetStats().evalCalls).toBe(1);

    const second = $callNamed("namedPureCandidate", candidate, [arg]);
    expect(second).toBe(first);
    expect(getAbsCallBudgetStats().evalCalls).toBe(1);

    // 别名调用：fn.name 与调用名不匹配 ⇒ 无摘要计划，按原路径逐次执行
    Object.defineProperty(candidate, "name", {
      value: "aliasedCandidate",
      configurable: true,
    });
    try {
      const alias1 = $callNamed("aliasedCandidate", candidate, [arg]);
      expect(getAbsCallBudgetStats().evalCalls).toBe(2);
      const alias2 = $callNamed("aliasedCandidate", candidate, [arg]);
      expect(getAbsCallBudgetStats().evalCalls).toBe(3);
      expect(alias2).not.toBe(alias1);
    } finally {
      Object.defineProperty(candidate, "name", {
        value: "namedPureCandidate",
        configurable: true,
      });
    }

    // 恢复原名：资格按 fn+name 重新判定，既有同名摘要仍可命中
    const restored = $callNamed("namedPureCandidate", candidate, [arg]);
    expect(restored).toBe(first);
    expect(getAbsCallBudgetStats().evalCalls).toBe(3);
  });

  it("调用预算 active-key 成员集合保持 LIFO 退出与 cycle 优先归因", () => {
    const budget = createCallBudget({ maxDepth: 8, maxCalls: 16 });
    expect(budget.enter("k1", "a")).toBeUndefined();
    expect(budget.enter("k2", "b")).toBeUndefined();
    expect(budget.wouldTruncate("k1")).toBe("cycle");
    expect(budget.enter("k1", "a")).toBe("cycle");
    expect(budget.getState()).toEqual({ depth: 2, totalCalls: 2, activeKeys: 2 });

    // 退出栈顶 k2：k1 仍在栈上，k2 可再次进入
    budget.exit();
    expect(budget.wouldTruncate("k1")).toBe("cycle");
    expect(budget.wouldTruncate("k2")).toBeUndefined();
    expect(budget.enter("k2", "b")).toBeUndefined();
    expect(budget.getState()).toEqual({ depth: 2, totalCalls: 3, activeKeys: 2 });

    budget.exit();
    budget.exit();
    expect(budget.getState()).toEqual({ depth: 0, totalCalls: 3, activeKeys: 0 });
    expect(budget.wouldTruncate("k1")).toBeUndefined();

    budget.enter("k1", "a");
    expect(budget.wouldTruncate("k1")).toBe("cycle");
    budget.resetSession();
    expect(budget.getState()).toEqual({ depth: 0, totalCalls: 0, activeKeys: 0 });
    expect(budget.wouldTruncate("k1")).toBeUndefined();

    // 归因顺序：cycle 先于 depth，depth 先于 calls
    const tight = createCallBudget({ maxDepth: 1, maxCalls: 1 });
    expect(tight.enter("a", "a")).toBeUndefined();
    expect(tight.enter("a", "a")).toBe("cycle");
    expect(tight.wouldTruncate("a")).toBe("cycle");
    expect(tight.enter("b", "b")).toBe("depth");
    expect(tight.wouldTruncate("b")).toBe("depth");
  });
});

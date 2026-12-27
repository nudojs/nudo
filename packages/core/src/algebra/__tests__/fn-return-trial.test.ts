/**
 * 值通道函数值返回位试算（createFnReturnTrials）的成本/正确性回归钉：
 * - 同一函数实现 + 同一实参域的克隆 shape 复用结论，不重复执行函数体；
 * - 完全未约束（全 any 实参）的试算按根值/会话封顶：返回对象里成片的
 *   bound 方法不会逐个合成调用，嵌套柯里化仍保留所需的一层下探；
 * - 试算自身撞循环硬上限 ⇒ 丢弃结果（不写返回位），且不把截断旗标泄进
 *   宿主预算面（宿主此前已截断 / 未截断都不影响判定）。
 */
import { describe, expect, it } from "vitest";
import { checkSource, pTrue, resetCheckSourceMemo } from "@nudojs/core";
import { abs, type Abs } from "../abs.ts";
import { absFunction } from "../abs-fn.ts";
import { createFnReturnTrials } from "../exec/fn-return-trial.ts";

const numAbs = (): Abs => abs({ k: "prim", type: "number" }, undefined, undefined, "exact");

/** 未注解/无默认值的单参函数值：声明的实参域 = any（走全 any 试算通道）。 */
function anyFn(apply: () => Abs): Abs {
  return absFunction(["x"], { optionalParams: [false], apply });
}

function objAbs(values: Abs[]): Abs {
  const slots: Record<string, { value: Abs }> = {};
  values.forEach((value, i) => {
    slots[`f${i}`] = { value };
  });
  return abs({ k: "obj", slots }, undefined, undefined, "exact");
}

describe("fn-return-trial: 去重与成本封顶", () => {
  it("同一 impl + 同一实参域的克隆 shape 只执行一次试算", () => {
    let calls = 0;
    const fn = anyFn(() => {
      calls++;
      return numAbs();
    });
    const clone: Abs = { ...fn, shape: { ...fn.shape } };
    const trials = createFnReturnTrials();
    trials.complete(objAbs([fn, clone]));
    expect(calls).toBe(1);
    expect(fn.shape.k === "fn" ? fn.shape.returnType : undefined).toBeDefined();
    expect(clone.shape.k === "fn" ? clone.shape.returnType : undefined).toBeDefined();
  });

  it("返回对象里的成片全 any 成员函数每个根值只试算 1 次", () => {
    let calls = 0;
    const fns = Array.from({ length: 8 }, () =>
      anyFn(() => {
        calls++;
        return numAbs();
      }),
    );
    const trials = createFnReturnTrials();
    trials.complete(objAbs(fns));
    expect(calls).toBe(1);
  });

  it("全 any 试算每个会话封顶 8 次", () => {
    let calls = 0;
    const trials = createFnReturnTrials();
    for (let i = 0; i < 12; i++) {
      const fn = anyFn(() => {
        calls++;
        return numAbs();
      });
      trials.complete(fn);
    }
    expect(calls).toBe(8);
  });

  it("函数根值仍允许一层嵌套返回函数（柯里化 `() => () => …`）", () => {
    let innerCalls = 0;
    const inner = anyFn(() => {
      innerCalls++;
      return numAbs();
    });
    const outer = anyFn(() => inner);
    const trials = createFnReturnTrials();
    trials.complete(outer);
    expect(innerCalls).toBe(1);
    expect(inner.shape.k === "fn" ? inner.shape.returnType : undefined).toBeDefined();
    expect(outer.shape.k === "fn" ? outer.shape.returnType?.shape.k : undefined).toBe("fn");
  });

  it("试算自身循环预算截断 ⇒ 不采纳返回位，也不泄进宿主预算", () => {
    resetCheckSourceMemo();
    const src = `export function mk() {
  return (x = 0) => {
    let s = 0;
    for (let i = 0; i < 1100; i++) s += 1;
    return s;
  };
}
`;
    const report = checkSource("/t/fn-return-trial-loop-truncated.js", src, pTrue, {});
    const mk = report.signatures.find((s) => s.name === "mk");
    expect(mk?.display).toBe("(x) => ?");
    // 试算的截断观测整体回滚：宿主预算块不得出现这次合成调用造成的截断
    expect(report.budget?.loopTruncated).toBe(false);
    expect(report.budget?.truncated).toBe(false);
  });
});

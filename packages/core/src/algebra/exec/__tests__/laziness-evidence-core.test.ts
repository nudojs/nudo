/**
 * 生成器延迟体（A1 步骤 3/4 落地后）的 core 侧结构钉（真实 `$gen` 手工 body）。
 *
 * 步骤 3 后 `$gen` 构造期不跑体：元素面在首次消费触发时收集；body thunk 捕获
 * 活绑定，每个 `$gen` 实例首次消费各执行一次体（按实例缓存，副作用不跨实例）。
 * 本文件补手工 `$gen` 的窄面：空体 / 单 yield 元素表、构造后改写外层绑定的
 * 消费期读取、同一 body thunk 的两个实例各自执行一次体。
 *
 * 其余机制与端到端覆盖：
 * - 触发 / 幂等 / 别名广播 / async：`gen-deferred-body.test.ts`
 * - 挂起点回放 / 终态格 / 嵌套帧隔离：`gen-suspend-replay.test.ts`
 * - 协议面触发：`gen-trigger-protocol-faces.test.ts`
 * - 跨函数消费 / dts 元素面：`algebra/__tests__/eval-generator-cross-function-consume.test.ts`
 */
import { describe, it, expect } from "vitest";
import { numLit, type Abs } from "../../abs.ts";
import { formatAbs } from "../../format/format.ts";
import { $gen, $yield } from "../runtime/async.ts";
import { undef } from "../runtime/state.ts";
import { matchIterElements } from "../match-iter.ts";

/** 单元素生成器的首个 yield 值（`noUncheckedIndexedAccess` 下显式收窄）。 */
function firstYield(g: Abs): string {
  const els = matchIterElements(g) ?? [];
  expect(els).toHaveLength(1);
  const head = els[0];
  if (head === undefined) throw new Error("expected one collected yield");
  return formatAbs(head);
}

describe("生成器延迟体 · 元素面由首次消费触发", () => {
  it("真实 $gen 空体 ⇒ 元素表为空；yield 一次 ⇒ 元素表一项", () => {
    const empty = $gen(() => undef());
    expect(matchIterElements(empty)).toHaveLength(0);
    const collected = $gen(() => {
      $yield(numLit(1), 0);
      return undef();
    });
    expect(matchIterElements(collected)).toHaveLength(1);
  });

  it("首次消费触发收集：元素值取体读取时的外层绑定", () => {
    let n = numLit(0);
    const body = (): Abs => {
      $yield(n, 0);
      return undef();
    };
    expect(firstYield($gen(body))).toBe("0  #exact");
  });
});

describe("生成器延迟体 · body thunk 活绑定与每实例执行", () => {
  it("构造后改写外层绑定：新 $gen 首次消费读到改写后的 9", () => {
    let n = numLit(0);
    const body = (): Abs => {
      $yield(n, 0);
      return undef();
    };
    const first = $gen(body);
    expect(firstYield(first)).toBe("0  #exact");
    // 跨函数消费形态（R3-b）：外层绑定在构造之后被改写
    n = numLit(9);
    const rerun = $gen(body);
    expect(firstYield(rerun)).toBe("9  #exact");
  });

  it("同一 body thunk 的两个 $gen 实例各执行一次体（副作用不跨实例缓存）", () => {
    let n = numLit(0);
    const body = (): Abs => {
      $yield(n, 0);
      n = numLit(99); // 模拟体里的 `n++` / 赋值
      return undef();
    };
    expect(firstYield($gen(body))).toBe("0  #exact");
    // 第二次实例：体先读到被上次副作用写成的 99，再写一次 ⇒ 副作用按实例各执行一次
    expect(firstYield($gen(body))).toBe("99  #exact");
  });
});

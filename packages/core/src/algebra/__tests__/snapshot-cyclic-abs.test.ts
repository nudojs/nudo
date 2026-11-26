/**
 * `snapshotAbs` 的环安全（algebra/hof.ts）。
 *
 * Abs 是**可环**结构：自反迭代器类型的 `@@iterator` 是 relation fn，其
 * `returnType` 指回迭代器自身（builtins/error/iterator.ts 的 selfIteratorFn
 * —— 抽象序列迭代器 `abstractSeqIteratorAbs` 即经此构造，注解 Map/Set 的
 * `keys()` / `values()` 每次调用都产出它）。逐引用盲拷时回边 = 无界递归
 * ⇒ `RangeError: Maximum call stack size exceeded` 裸冒出 checkSource
 * （调用方：generalize 的调用点结果快照）。
 *
 * 契约：回边复用**在途副本**（副本的 `@@iterator` 返回类型仍是副本自身）；
 * 其余引用照旧逐次新拷——无环输入的产物（含 DAG 共享展开成多份）不变。
 */
import { describe, it, expect } from "vitest";
import { abs, numLit, type Abs, type Shape } from "../abs.ts";
import { getSlot } from "../objects.ts";
import { snapshotAbs } from "../hof.ts";
import { formatAbs } from "../format/format.ts";
import { abstractSeqIteratorAbs } from "../builtins/error/iterator.ts";

type FnShape = Extract<Shape, { k: "fn" }>;
type ObjShape = Extract<Shape, { k: "obj" }>;

const objOf = (slots: Record<string, { value: Abs }>): Abs =>
  abs({ k: "obj", slots }, undefined, undefined, "exact");

/**
 * 迭代器 Abs 的 `@@iterator` 返回类型（自反迭代器 ⇒ 迭代器自身）。走 shape
 * 面（`shape.returnType`）：快照递归下钻的是 shape，impl 侧表按身份原样共享。
 */
function iteratorReturns(iter: Abs): Abs | undefined {
  const fn = getSlot((iter.shape as ObjShape).slots, "@@iterator")?.value;
  return fn ? (fn.shape as FnShape).returnType : undefined;
}

describe("snapshotAbs · 环安全", () => {
  it("自反迭代器 Abs：副本的 @@iterator 返回类型回指副本自身", () => {
    const src = abstractSeqIteratorAbs(numLit(1));
    const copy = snapshotAbs(src);
    expect(copy).not.toBe(src);
    expect(iteratorReturns(copy)).toBe(copy);
    // 源不被改写：回边仍指源自身
    expect(iteratorReturns(src)).toBe(src);
    // 同一源上的两次快照互不串扰（在途表是每次调用局部的）
    const again = snapshotAbs(src);
    expect(iteratorReturns(again)).toBe(again);
  });

  it("嵌在容器里的自反迭代器：容器与迭代器都是新副本", () => {
    const iter = abstractSeqIteratorAbs(numLit(1));
    const src = objOf({ values: { value: iter } });
    const copy = snapshotAbs(src);
    const copiedIter = getSlot((copy.shape as ObjShape).slots, "values")!.value;
    expect(copiedIter).not.toBe(iter);
    expect(iteratorReturns(copiedIter)).toBe(copiedIter);
  });

  it("无环输入：共享子 Abs 仍展开成多份独立副本（只有回边复用）", () => {
    const leaf = numLit(2);
    const src = objOf({ a: { value: leaf }, b: { value: leaf } });
    const copy = snapshotAbs(src);
    const a = getSlot((copy.shape as ObjShape).slots, "a")!.value;
    const b = getSlot((copy.shape as ObjShape).slots, "b")!.value;
    expect(a).not.toBe(leaf);
    expect(b).not.toBe(leaf);
    expect(a).not.toBe(b);
    expect(formatAbs(a)).toBe("2  #exact");
    expect(formatAbs(b)).toBe("2  #exact");
  });
});

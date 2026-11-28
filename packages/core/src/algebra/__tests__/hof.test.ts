import { describe, it, expect } from "vitest";
import { dispatchSumArg, snapshotAbs, undefAbs } from "../hof.ts";
import {
  runTranspiled,
  callTranspiledExportFull,
  numLit,
  litValue,
  termToString,
  formatShape,
  formatAbs,
  getSlot,
  abs,
  unknown,
  type Abs,
  type Shape,
} from "../index.ts";
import { abstractSeqIteratorAbs } from "../builtins/error/iterator.ts";

/** 求值引擎驱动：runTranspiled + 导出调用（取代 analyzeFn 的求值面） */
function analyzeExport(src: string, fnName: string, args: Abs[]): Abs {
  const run = runTranspiled(src, { mode: "analyze" });
  return callTranspiledExportFull(run, fnName, args).result;
}

describe("HOF map/reduce from real source", () => {
  it("map doubles literals: [1,2,3].map(x=>x*2) → number[] with joined elem", () => {
    const src = `
      export function doubleAll(xs) {
        return xs.map((x) => x * 2);
      }
    `;
    // 实参数组：arr(number)
    const arr = abs({ k: "arr", element: numLit(1) }, undefined, undefined, "exact");
    const r = analyzeExport(src, "doubleAll", [arr]);
    expect(r.shape.k).toBe("arr");
    if (r.shape.k !== "arr") return;
    // x=1, x*2=2
    expect(litValue(r.shape.element)).toEqual({ ok: true, value: 2 });
  });

  it("map on symbolic element: Arr(number) map x=>x+1 under Φ elem>0", () => {
    // 元素带约束的数组：用 numVar 作为 element 的 term/pred
    const elem = {
      shape: { k: "prim" as const, type: "number" as const },
      term: { op: "var" as const, id: "e" },
      pred: { op: "gt" as const, a: { op: "var" as const, id: "e" }, b: { op: "lit" as const, value: 0 } },
      conf: "path" as const,
    };
    const arr = abs({ k: "arr", element: elem }, undefined, undefined, "path");
    const src = `
      export function incAll(xs) {
        return xs.map((x) => x + 1);
      }
    `;
    const r = analyzeExport(src, "incAll", [arr]);
    expect(r.shape.k).toBe("arr");
    if (r.shape.k !== "arr") return;
    const el = r.shape.element;
    expect(termToString(el.term!)).toBe("(e + 1)");
    expect(el.pred!.op).toBe("gt");
  });

  it("reduce sum of literals: [1,2,3].reduce((acc,n)=>acc+n,0) on arr(1) keeps numeric domain", () => {
    const src = `
      export function sum(xs) {
        return xs.reduce((acc, n) => acc + n, 0);
      }
    `;
    const arr = abs({ k: "arr", element: numLit(1) }, undefined, undefined, "exact");
    const r = analyzeExport(src, "sum", [arr]);
    // 抽象长度 arr：join 字面量枚举或收成 number；不得丢成 never/unknown
    if (r.shape.k === "prim") {
      expect(r.shape.type).toBe("number");
    } else if (r.shape.k === "sum") {
      expect(r.shape.members.every((m) => m.shape.k === "prim")).toBe(true);
    } else {
      expect(["prim", "sum"]).toContain(r.shape.k);
    }
  });

  it("filter preserves element type", () => {
    const src = `
      export function keep(xs) {
        return xs.filter((x) => x > 0);
      }
    `;
    const arr = abs({ k: "arr", element: numLit(5) }, undefined, undefined, "exact");
    const r = analyzeExport(src, "keep", [arr]);
    expect(r.shape.k).toBe("arr");
  });
});

describe("dispatchSumArg（applyCallbackAbs 与 invokeArr callFn 共用）", () => {
  const sumOf = (members: Abs[]): Abs =>
    abs({ k: "sum", members }, undefined, undefined, "path");

  it("无 sum 实参 → handled:false，且不递归", () => {
    let calls = 0;
    const r = dispatchSumArg([numLit(1)], (next) => {
      calls++;
      return next[0]!;
    });
    expect(r.handled).toBe(false);
    expect(calls).toBe(0);
  });

  it("首个 sum 逐成员替换实参并递归，结果 joinAbs 左折", () => {
    const seen: Abs[] = [];
    const r = dispatchSumArg([numLit(0), sumOf([numLit(1), numLit(2)])], (next) => {
      seen.push(next[1]!);
      return next[1]!;
    });
    expect(r.handled).toBe(true);
    expect(seen.map((a) => litValue(a))).toEqual([
      { ok: true, value: 1 },
      { ok: true, value: 2 },
    ]);
    expect(formatShape(r.result)).toBe("1 | 2");
  });

  it("只分发首个 sum 下标（其余 sum 原样传入）", () => {
    const first = sumOf([numLit(1)]);
    const second = sumOf([numLit(2), numLit(3)]);
    const seen: Abs[] = [];
    const r = dispatchSumArg([first, second], (next) => {
      seen.push(next[1]!);
      return next[1]!;
    });
    expect(seen).toEqual([second]);
    expect(r.result).toBe(second);
    expect(formatShape(r.result)).toBe("2 | 3");
  });

  it("空 sum → handled:true 且 unknown（无成员可递归）", () => {
    const empty = sumOf([]);
    const r = dispatchSumArg([empty], () => {
      throw new Error("空 sum 不得递归");
    });
    expect(r.handled).toBe(true);
    expect(r.result).toBe(unknown);
  });

  it("invokeArrMethod callFn 经同一 helper 对 sum 元素逐成员分发", () => {
    const src = `
      export function doubleAll(xs) {
        return xs.map((x) => x * 2);
      }
    `;
    const elem = sumOf([numLit(1), numLit(2)]);
    const arr = abs({ k: "arr", element: elem }, undefined, undefined, "path");
    const r = analyzeExport(src, "doubleAll", [arr]);
    expect(r.shape.k).toBe("arr");
    if (r.shape.k !== "arr") return;
    expect(formatShape(r.shape.element)).toBe("2 | 4");
  });
});

describe("undefAbs 单一实现（collections 与 hof 共用）", () => {
  it("pred 归一为 undefined（abs() 对 pTrue 的规范形态）", () => {
    const u = undefAbs();
    expect(u.shape).toEqual({ k: "unknown" });
    expect(u.term).toEqual({ op: "lit", value: undefined });
    expect(u.pred).toBeUndefined();
    expect(u.conf).toBe("exact");
  });
});

// ---------------------------------------------------------------------------
// `snapshotAbs` 的环安全。
//
// Abs 是**可环**结构：自反迭代器类型的 `@@iterator` 是 relation fn，其
// `returnType` 指回迭代器自身（builtins/error/iterator.ts 的 selfIteratorFn
// —— 抽象序列迭代器 `abstractSeqIteratorAbs` 即经此构造，注解 Map/Set 的
// `keys()` / `values()` 每次调用都产出它）。逐引用盲拷时回边 = 无界递归
// ⇒ `RangeError: Maximum call stack size exceeded` 裸冒出 checkSource
// （调用方：generalize 的调用点结果快照）。
//
// 契约：回边复用**在途副本**（副本的 `@@iterator` 返回类型仍是副本自身）；
// 其余引用照旧逐次新拷——无环输入的产物（含 DAG 共享展开成多份）不变。
// ---------------------------------------------------------------------------

type SnapshotFnShape = Extract<Shape, { k: "fn" }>;
type SnapshotObjShape = Extract<Shape, { k: "obj" }>;

const snapshotObjOf = (slots: Record<string, { value: Abs }>): Abs =>
  abs({ k: "obj", slots }, undefined, undefined, "exact");

/**
 * 迭代器 Abs 的 `@@iterator` 返回类型（自反迭代器 ⇒ 迭代器自身）。走 shape
 * 面（`shape.returnType`）：快照递归下钻的是 shape，impl 侧表按身份原样共享。
 */
function iteratorReturns(iter: Abs): Abs | undefined {
  const fn = getSlot((iter.shape as SnapshotObjShape).slots, "@@iterator")?.value;
  return fn ? (fn.shape as SnapshotFnShape).returnType : undefined;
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
    const src = snapshotObjOf({ values: { value: iter } });
    const copy = snapshotAbs(src);
    const copiedIter = getSlot((copy.shape as SnapshotObjShape).slots, "values")!.value;
    expect(copiedIter).not.toBe(iter);
    expect(iteratorReturns(copiedIter)).toBe(copiedIter);
  });

  it("无环输入：共享子 Abs 仍展开成多份独立副本（只有回边复用）", () => {
    const leaf = numLit(2);
    const src = snapshotObjOf({ a: { value: leaf }, b: { value: leaf } });
    const copy = snapshotAbs(src);
    const a = getSlot((copy.shape as SnapshotObjShape).slots, "a")!.value;
    const b = getSlot((copy.shape as SnapshotObjShape).slots, "b")!.value;
    expect(a).not.toBe(leaf);
    expect(b).not.toBe(leaf);
    expect(a).not.toBe(b);
    expect(formatAbs(a)).toBe("2  #exact");
    expect(formatAbs(b)).toBe("2  #exact");
  });
});

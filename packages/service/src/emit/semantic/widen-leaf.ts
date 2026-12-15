/**
 * Semantic decision layer — top-level literal widen leaf.
 *
 * Leaf module: depends only on `@nudojs/core` and `semantic/decisions.ts`, so
 * `dts-type.ts` (which cannot import modules that transitively import it) can consume
 * the canonical top-level literal widen without closing the render cycle.
 *
 * 返回位（dts `widenReturnAbs`）使用同一函数：仅顶层（含 sum 成员）标量
 * 字面量退化成基类型，嵌套精度保留；`null` / `undefined` / 对象 / 元组
 * 原样保留。判定谓词由语义决策层 `semantic/decisions.ts` 统一提供。
 */
import { abs as makeAbs, type Abs } from "@nudojs/core";
import { isWidenableLiteralAbs } from "./decisions.ts";

export function widenTopLevelAbs(a: Abs): Abs {
  if (a.shape.k === "sum") {
    const prev = a.shape.members;
    const members = prev.map(widenTopLevelAbs);
    return members.every((m, i) => m === prev[i])
      ? a
      : makeAbs({ k: "sum", members }, undefined, undefined, a.conf);
  }
  return widenLiteralToPrimAbs(a);
}

export function widenLiteralToPrimAbs(a: Abs): Abs {
  if (!isWidenableLiteralAbs(a)) return a;
  const widened = makeAbs(a.shape, undefined, undefined, a.conf);
  return a.facets !== undefined ? { ...widened, facets: a.facets } : widened;
}

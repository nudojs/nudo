/**
 * join 路径注释的精确口径回归：同形判定快速路径与对象键差集直接遍历
 * 不得改变 pathNote 文本（含键顺序、跨 kind 碰撞、元组长度差）。
 */
import { describe, it, expect } from "vitest";
import { abs, numLit, strLit, obj } from "../abs.ts";
import { joinAbs } from "../objects.ts";

describe("join 路径注释与形状标签的边界口径", () => {
  it("对象键差集按自有键顺序生成；同键集不加注", () => {
    const a = obj({
      "2": { value: numLit(1) },
      z: { value: numLit(2) },
      a: { value: numLit(3) },
    });
    const b = obj({
      z: { value: numLit(4) },
      "3": { value: strLit("x") },
    });
    expect(joinAbs(a, b).pathNote).toBe("join({…}: +2,a +3)");

    const same = joinAbs(
      obj({ a: { value: numLit(1) }, b: { value: numLit(2) } }),
      obj({ b: { value: numLit(3) }, a: { value: numLit(4) } }),
    );
    expect(same.shape.k).toBe("obj");
    expect(same.pathNote).toBeUndefined();
  });

  it("跨 kind 的 shapeBrief 同文（brand 名撞 prim 名）仍走同形路径且不加注", () => {
    const brand = abs(
      { k: "brand", name: "number", shape: numLit(1) },
      undefined,
      undefined,
      "exact",
    );
    const joined = joinAbs(brand, numLit(2));
    expect(joined.shape.k).toBe("sum");
    expect(joined.pathNote).toBeUndefined();
  });

  it("元组长度差仍生成原文本", () => {
    const t2 = abs(
      { k: "tuple", elements: [numLit(1), numLit(2)] },
      undefined,
      undefined,
      "exact",
    );
    const t3 = abs(
      { k: "tuple", elements: [numLit(1), numLit(2), numLit(3)] },
      undefined,
      undefined,
      "exact",
    );
    expect(joinAbs(t2, t3).pathNote).toBe("join([2] | [3])");
  });
});

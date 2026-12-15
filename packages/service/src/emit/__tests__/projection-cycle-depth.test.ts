/**
 * DESIGN-001：emit 出口（absToTSType / serializeCaseArg）对环与超深 Abs 的
 * 截断。
 *
 * e2e 锚点：evaluator 对真实用户代码 `const a = {}; a.self = a;
 * export default a` 产出**真环**（slot.value 与导出是同一 Abs 对象）——
 * 修复前 formatShape 直接 RangeError（见 core projection-budget-cycle
 * 测试的 fix 前证据），本文件钉住出口全部有界且截断可观测：
 *
 * - absToTSType：`/* nudo:truncated:* *\/ unknown`（合法 TS，过 tsc 门）
 * - serializeCaseArg：null（既有「不可表达」信号）
 */
import { describe, it, expect } from "vitest";
import { abs as makeAbs, num, runTranspiled, formatShape, type Abs } from "@nudojs/core";
import { absToDtsTypeText as absToTSType } from "../dts-type.ts";
import { serializeCaseArg } from "../case-emitter.ts";
import { tscNoEmitSingle as tscNoEmit } from "./dts-tsc.ts";

/** evaluator 产出真环：`const a = {}; a.self = a; export default a` */
function evaluatorCyclicAbs(): Abs {
  const src = `const a = {};
a.self = a;
export default a;
`;
  const exp = runTranspiled(src, {}) as { default: Abs };
  return exp.default;
}

/** n 层嵌套 obj（无环） */
function deepObjAbs(depth: number): Abs {
  let a: Abs = num();
  for (let i = 0; i < depth; i++) {
    a = makeAbs({ k: "obj", slots: { v: { value: a } } }, undefined, undefined, "exact");
  }
  return a;
}

describe("cyclic Abs (evaluator-produced, DESIGN-001)", () => {
  it("is genuinely cyclic (identity back-edge in the shape graph)", () => {
    const a = evaluatorCyclicAbs();
    const slot = (a.shape as { slots: Record<string, { value: Abs }> }).slots.self;
    expect(slot.value).toBe(a);
  });

  it("absToTSType truncates with a legal, observable TS marker", () => {
    const ts = absToTSType(evaluatorCyclicAbs());
    expect(ts).toContain("/* nudo:truncated:cycle */ unknown");
    const check = tscNoEmit(`export type T = ${ts};`);
    expect(check.ok, check.stderr).toBe(true);
  });

  it("serializeCaseArg returns null (grammar cannot express a cycle)", () => {
    expect(serializeCaseArg(evaluatorCyclicAbs())).toBeNull();
  });

  it("formatShape renders an explicit cycle marker (no RangeError)", () => {
    expect(formatShape(evaluatorCyclicAbs())).toBe("{ self: …cycle }");
  });
});

describe("deep-but-acyclic Abs (200 levels, DESIGN-001)", () => {
  it("absToTSType truncates with a legal depth marker", () => {
    const ts = absToTSType(deepObjAbs(200));
    expect(ts).toContain("/* nudo:truncated:depth */ unknown");
    expect(ts).not.toContain("truncated:cycle");
    const check = tscNoEmit(`export type T = ${ts};`);
    expect(check.ok, check.stderr).toBe(true);
  });

  it("serializeCaseArg returns null beyond the budget", () => {
    expect(serializeCaseArg(deepObjAbs(200))).toBeNull();
    // 预算内（60 层）仍可完整序列化
    expect(serializeCaseArg(deepObjAbs(60))).not.toBeNull();
  });
});

/**
 * 「第三种」· service 侧回归钉：元素域同源投影 + 返回注解一致性诊断。
 *
 * 两条纪律：
 * ① `iteratorTSType` 的 T 优先取 `facets.genElements`（完整序列）；
 * 字段缺省时**严格 fallback** 到 shape 数字槽 ⇒ 手工夹具 / harvest
 * / 旧 Abs 的产物逐字不变。
 * ② 返回位有声明注解 ⇒ 产物**发布声明**（与 tsc `--declaration` 同口径）：
 * 实现是事实、声明是断言，两者冲突只落 `nudo:return-annotation-mismatch`
 * 台账，**不改发布类型**。迭代器元素这一档的判据刻意收窄到「两侧都是单一
 * 基类型且互斥」，联合 / 泛型 / 字面量 / unknown 一律不判 ⇒ 零假阳性。
 */
import { describe, it, expect } from "vitest";
import { abs, numLit, snapshotAbs, type Abs } from "@nudojs/core";
import { generateDts } from "../dts-generator.ts";
import { absToDtsTypeText as absToTSType } from "../dts-type.ts";
import { analyzeFile } from "../../analyzer.ts";

function fnSlot(): { value: Abs; internal: boolean } {
  return { value: abs({ k: "fn", params: [] }, undefined, undefined, "exact"), internal: true };
}

/** 生成器形态的手工 Abs（无 facets ⇒ 走旧数字槽路径）。 */
function structuralGen(elems: Abs[]): Abs {
  const slots: Record<string, { value: Abs; internal?: boolean }> = { next: fnSlot() };
  elems.forEach((v, i) => {
    slots[String(i)] = { value: v, internal: true };
  });
  return abs({ k: "obj", slots }, undefined, undefined, "exact");
}

function dtsOf(source: string, path = "/test/third.ts"): string {
  return generateDts(analyzeFile(path, source));
}

describe("元素域同源投影", () => {
  it("只有 facets.genElements、无数字槽 ⇒ 仍投影出精确元素类型", () => {
    const g = structuralGen([]);
    g.facets = { brand: "Generator", genElements: [numLit(7)] };
    expect(absToTSType(g)).toBe("Generator<number>");
  });

  it("只有协议槽 next 的普通对象不是迭代器：数字槽按结构字段发布", () => {
    expect(absToTSType(structuralGen([numLit(3)]))).toBe("{ 0: 3 }");
  });

  it("fork 分支生成器：完整序列救回被 shape 折成 unknown 的联合", () => {
    const out = dtsOf(
      `export function* m(flag: boolean) { if (flag) yield 1; else yield "s"; }`,
    );
    expect(out).toContain("Generator<number | string");
    expect(out).not.toContain("Generator<unknown");
  });

  it("facets.genElements 优先于数字槽（两者不一致时以承载位为准）", () => {
    const g = structuralGen([numLit(1)]);
    g.facets = { brand: "Generator", genElements: [numLit(2)] };
    expect(absToTSType(g)).toContain("Generator<number>");
  });

  it("快照副本深拷贝 shape 槽：原对象原地补写元素槽不泄漏到副本", () => {
    const g = structuralGen([]);
    g.facets = { brand: "Generator" };
    const copy = snapshotAbs(g);
    const gSlots = (g.shape as { k: "obj"; slots: Record<string, { value: Abs; internal?: boolean }> }).slots;
    expect((copy.shape as { slots: unknown }).slots, "快照深拷贝 slots，不共享引用").not.toBe(gSlots);
    gSlots["0"] = { value: numLit(1), internal: true };
    expect(absToTSType(g), "原对象补写后恢复").toBe("Generator<number>");
    expect(absToTSType(copy), "副本拿不到补写").toBe("Generator<unknown>");
  });

  it("投影为纯函数：连续投影幂等且不写回输入 shape", () => {
    const g = structuralGen([numLit(1)]);
    g.facets = { brand: "Generator" };
    const before = JSON.stringify(g.shape);
    expect(absToTSType(g)).toBe("Generator<number>");
    expect(absToTSType(g)).toBe("Generator<number>");
    expect(JSON.stringify(g.shape), "投影不写回 Abs").toBe(before);
  });
});
/**
 * TS rest 元组 `[T, ...U[]]` 的 Shape 播种与展示。
 *
 * Shape 模型本来就能表达 rest 元组（`{ k: "tuple", elements, rest }`），旧
 * 映射却把「变长」一律降级成 `arr(前缀 ∪ rest)` ⇒ 抹掉**位置**维度：
 * `[number, ...string[]]` 的 `t[0]` 恒 `number`（TS / 原生），引擎却折
 * `number | string`，并让 dts 返回位同步变宽（消费方 TS2322 假红）。
 *
 * 同时锁展示面：rest 槽是**元素域**，必须渲染 `...U[]`（漏掉 `[]` 会印成
 * 非法的单值形态 `...string`）。
 */
import { describe, it, expect } from "vitest";
import { absShapeForTsTypeText } from "../contract/ts-type-shape.ts";
import { formatShape } from "../format/format.ts";
import { abs, type Abs } from "../abs.ts";
import { call } from "./eval-helpers.ts";

const shaped = (text: string): string => {
  const s = absShapeForTsTypeText(text);
  if (!s) throw new Error(`unmapped: ${text}`);
  return formatShape(abs(s, undefined, undefined, "exact"));
};

describe("TS rest 元组的 Shape 播种", () => {
  it("BUG-177 `[T, ...U[]]` 保留前缀位置与 rest 元素域；`t[0]` 折前缀类型而不是并集", () => {
    expect(absShapeForTsTypeText("[number, ...string[]]")).toMatchObject({
      k: "tuple",
      elements: [{ shape: { k: "prim", type: "number" } }],
      rest: { shape: { k: "prim", type: "string" } },
    });
    expect(shaped("[number, ...string[]]")).toBe("[number, ...string[]]");
    // union / fn 元素与 arr 面同款加括号（否则 `...number | string[]` 歧义）
    expect(shaped("[number, ...(string | boolean)[]]")).toBe(
      "[number, ...(string | boolean)[]]",
    );
    // 纯 rest 与 arr 同域 ⇒ 仍折 arr
    expect(shaped("[...string[]]")).toBe("string[]");

    const r = call(
      `export function firstRest(t) { return t[0]; }`,
      "firstRest",
      [abs(absShapeForTsTypeText("[number, ...string[]]")!, undefined, undefined, "path")],
    );
    expect(r.result.shape).toMatchObject({ k: "prim", type: "number" });
  });

  it("定长元组不变；可选位按合法长度逐臂保留位置（不再塌成 arr 元素并集）", () => {
    expect(shaped("[number, string]")).toBe("[number, string]");
    expect(shaped("[string, number?]")).toBe("[string] | [string, number]");
    expect(shaped("[number, string?, ...boolean[]]")).toBe(
      "[number, ...boolean[]] | [number, string, ...boolean[]]",
    );

    const opt = absShapeForTsTypeText("[string, number?]");
    if (!opt) throw new Error("unmapped optional tuple");
    const r = call(
      `export function firstOpt(t) { return t[0]; }`,
      "firstOpt",
      [abs(opt, undefined, undefined, "path")],
    );
    // 位置维度保留 ⇒ t[0] 恒 string（旧 arr 并集会给 string | number）。
    expect(r.result.shape).toMatchObject({ k: "prim", type: "string" });
  });

  it("变长位打头 / 居中：其后的位置不再确定 ⇒ 并入元素域（Abs 元组形状只有尾随 rest）", () => {
    // `[...string[], number]` 的精确域是「任意条 string 后恰好一条 number」。
    // Abs 的 tuple 形状（`{ elements, rest }`）只表达「定长前缀 + 尾随变长」，
    // 没有前导变长位 / 定长后缀槽 ⇒ 精确域不可表达；最紧的可靠放宽是与 arr
    // 同域的元素并集。TS 自己对这些读位也给并集（`t[0]` / `t[1]` /
    // `t[t.length - 1]` 均 `string | number`，`length` 为 number）。
    expect(absShapeForTsTypeText("[...string[], number]")).toMatchObject({
      k: "arr",
      element: {
        shape: {
          k: "sum",
          members: [{ shape: { k: "prim", type: "number" } }, { shape: { k: "prim", type: "string" } }],
        },
      },
    });
    expect(shaped("[...string[], number]")).toBe("(number | string)[]");
    expect(shaped("[...string[], number, ...boolean[]]")).toBe("(number | string | boolean)[]");
    // 变长位之前的定长位保住；之后的成员并入 rest 元素域
    expect(shaped("[number, ...string[], boolean]")).toBe("[number, ...(boolean | string)[]]");

    // 读位与 TS 同款并集（不是 any / unknown，也不是越界 undefined）
    const lead = absShapeForTsTypeText("[...string[], number]");
    if (!lead) throw new Error("unmapped leading-rest tuple");
    const r = call(
      `export function read(t) { return [t[0], t[1], t[t.length - 1], t.length]; }`,
      "read",
      [abs(lead, undefined, undefined, "path")],
    );
    const items = (r.result.shape as { elements: Abs[] }).elements;
    expect(items.slice(0, 3).map((a) => formatShape(a))).toEqual([
      "number | string",
      "number | string",
      "number | string | undefined",
    ]);
    expect(items[3]!.shape).toMatchObject({ k: "prim", type: "number" });
  });
});

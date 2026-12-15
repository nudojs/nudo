import { describe, it, expect } from "vitest";
import {
  dtsReturnWidenOf,
  renderDtsParams,
  renderDtsSignature,
  type DtsParam,
} from "../dts-ir.ts";
import { paramDeclsOf } from "../dts-text.ts";

const p = (
  name: string,
  type: string,
  extra: Partial<DtsParam> = {},
): DtsParam => ({ name, type, optional: false, ...extra });

describe("源码面形参声明列表与分析面共用 TS1016 规则", () => {
  it("声明级可省位（`x?`）后跟必填位 ⇒ `T | undefined`，不发 `x?: T`", () => {
    expect(paramDeclsOf(["a?", "b"], ["number", "string"])).toEqual([
      "a: number | undefined",
      "b: string",
    ]);
  });

  it("尾部可省位保持 `?`；rest 位不触发降级", () => {
    expect(paramDeclsOf(["a", "b?"], ["number", "string"])).toEqual([
      "a: number",
      "b?: string",
    ]);
    expect(paramDeclsOf(["a?", "...rest"], ["number", "string[]"])).toEqual([
      "a?: number",
      "...rest: string[]",
    ]);
  });

  it("缺注解补 unknown（顶类型不再叠 `| undefined`）；rest 注解非数组类型补 `[]`", () => {
    expect(paramDeclsOf(["a?", "b"])).toEqual(["a: unknown", "b: unknown"]);
    expect(paramDeclsOf(["...rest"], ["number"])).toEqual(["...rest: number[]"]);
  });
});

describe("dts 参数 IR 打印器", () => {
  it("尾部可选位发 `?`", () => {
    expect(renderDtsParams([p("a", "number"), p("b", "string", { optional: true })])).toEqual([
      "a: number",
      "b?: string",
    ]);
  });

  it("可选位后仍有必填位 ⇒ 降级成 `T | undefined`（TS1016）", () => {
    expect(renderDtsParams([p("a", "number", { optional: true }), p("b", "string")])).toEqual([
      "a: number | undefined",
      "b: string",
    ]);
  });

  it("显式 unionText 优先于默认 `| undefined`", () => {
    expect(
      renderDtsParams([
        p("a", "number", { optional: true, unionText: "number | null" }),
        p("b", "string"),
      ]),
    ).toEqual(["a: number | null", "b: string"]);
  });

  it("rest 位不触发 TS1016：可选位后跟 rest 仍用 `?`", () => {
    expect(
      renderDtsParams([
        p("a", "number", { optional: true }),
        p("...rest", "string[]", { isRest: true }),
      ]),
    ).toEqual(["a?: number", "...rest: string[]"]);
  });

  it("签名打印：类型形参 / this / 空参数", () => {
    expect(
      renderDtsSignature({
        params: [p("a", "number")],
        returnType: { type: "string", widen: "none" },
      }),
    ).toBe("(a: number): string");
    expect(
      renderDtsSignature({
        typeParams: "<T>",
        params: [p("x", "T")],
        returnType: { type: "T", widen: "none" },
      }),
    ).toBe("<T>(x: T): T");
    expect(
      renderDtsSignature({
        thisParam: "this: Box<T>",
        params: [p("x", "number")],
        returnType: { type: "void", widen: "none" },
      }),
    ).toBe("(this: Box<T>, x: number): void");
    expect(
      renderDtsSignature({ params: [], returnType: { type: "void", widen: "none" } }),
    ).toBe("(): void");
  });

  it("返回位 widen 决策：callsite/entry ⇒ observed；directive/无 case ⇒ scalar", () => {
    expect(dtsReturnWidenOf([])).toBe("scalar");
    expect(dtsReturnWidenOf([{ name: "entry@L1" }])).toBe("observed");
    expect(dtsReturnWidenOf([{ source: "callsite", name: "call@L2" }])).toBe("observed");
    expect(dtsReturnWidenOf([{ source: "directive", name: "x" }])).toBe("scalar");
    expect(
      dtsReturnWidenOf([
        { name: "entry@L1" },
        { source: "directive", name: "x" },
      ]),
    ).toBe("scalar");
  });

  it("纯函数：不改写入参，重复渲染同结果", () => {
    const slots = [p("a", "number", { optional: true }), p("b", "string")];
    const first = renderDtsParams(slots);
    expect(renderDtsParams(slots)).toEqual(first);
    expect(slots[0]).toEqual({ name: "a", type: "number", optional: true });
  });
});

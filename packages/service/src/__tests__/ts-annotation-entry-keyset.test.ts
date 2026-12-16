/**
 * Route A：默认分析剥除 TS 注解，entry@ 入口域不读取形参注解；
 * 开放对象注解的「键集不完备」标记只在显式工具链（`tsAnnotationArgAbs`）
 * 保留，默认 `analyzeFile` 走无注解 JS 语义。
 */
import { describe, it, expect, beforeEach } from "vitest";
import type { Abs, Shape } from "@nudojs/core";
import { keySetIncompleteAbs } from "@nudojs/core/internal";
import { analyzeFile, resetAllAnalysisCaches } from "../index.ts";
import { generateDts } from "../emit/dts-generator.ts";
import { tsAnnotationArgAbs } from "../ts-annotation.ts";

const SRC = `export function k0(x: any) { return Object.keys(x); }
export function k1(x: { a: number }) { return Object.keys(x); }
export function k3(x: { a: number; b?: string }) { return Object.keys(x); }
export function kv(x: { a: number }) { return Object.values(x); }
export function ke(x: { a: number }) { return Object.entries(x); }
export function kn(x: { a: { b: number } }) { return Object.keys(x.a); }
`;

function witnessOf(name: string): Abs | undefined {
  return analyzeFile("/t/keys.ts", SRC).functions.find((f) => f.name === name)
    ?.combinedAbs;
}

/** arr 元素的形状（非 arr ⇒ undefined；供断言窄化） */
function elemShapeOf(a: Abs | undefined): Shape | undefined {
  return a && a.shape.k === "arr" ? a.shape.element.shape : undefined;
}

function dtsText(): string {
  return generateDts(analyzeFile("/t/keys.ts", SRC));
}

beforeEach(() => {
  resetAllAnalysisCaches();
});

describe("Route A：TS 注解不播种 entry@ 入口域（键集按无注解 JS 语义）", () => {
  it("所有注解形参入口的 entry@ 实参均为无约束 any", () => {
    const r = analyzeFile("/t/keys.ts", SRC);
    for (const fn of r.functions) {
      const entry = fn.cases.find((c) => c.name.startsWith("entry@"));
      expect(entry, fn.name).toBeDefined();
      expect(entry!.argAbs).toHaveLength(1);
      expect(entry!.argAbs[0]!.shape.k, fn.name).toBe("any");
    }
  });

  it("键家族返回按无注解 JS 语义：keys 是 string[]，values / entries 是 unknown[]", () => {
    for (const name of ["k0", "k1", "k3", "kn"]) {
      const a = witnessOf(name);
      expect(a?.shape.k, name).toBe("arr");
      expect(elemShapeOf(a), name).toMatchObject({ k: "prim", type: "string" });
    }
    for (const name of ["kv", "ke"]) {
      const a = witnessOf(name);
      expect(a?.shape.k, name).toBe("arr");
      expect(elemShapeOf(a)?.k, name).toBe("unknown");
    }
  });

  it("dts 产物面同步：形参退为 unknown；返回按 JS 面发布，不保留注解对象 / 数值槽域", () => {
    const dts = dtsText();
    expect(dts).not.toContain('@returns ["a"]');
    expect(dts).not.toContain("@returns [number]");
    expect(dts).not.toContain("a: number");
    for (const name of ["k0", "k1", "k3", "kv", "ke", "kn"]) {
      expect(dts).toMatch(new RegExp(`function ${name}\\(x: unknown\\)`));
    }
    expect(dts).toMatch(/function k1\(x: unknown\): string\[\];/);
    expect(dts).toMatch(/function kv\(x: unknown\): unknown\[\];/);
    expect(dts).toMatch(/function ke\(x: unknown\): unknown\[\];/);
  });

  it("显式工具 tsAnnotationArgAbs 仍映射注解并保留开放对象键集不完备标记", () => {
    expect(keySetIncompleteAbs(tsAnnotationArgAbs("{ a: number }"))).toBe(true);
    expect(keySetIncompleteAbs(tsAnnotationArgAbs("string"))).toBe(false);
  });
});

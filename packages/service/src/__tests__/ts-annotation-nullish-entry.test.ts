/**
 * TS 注解里的 `null` / `undefined` 在**显式工具** `tsAnnotationArgAbs` 里保留
 * nullish 字面量成员；默认 `analyzeFile` 按 Route A 剥除注解，不播种入口域。
 */
import { describe, it, expect, beforeEach } from "vitest";
import { analyzeFile, resetAllAnalysisCaches } from "../index.ts";
import { generateDts } from "../emit/dts-generator.ts";
import { tsAnnotationArgAbs } from "../ts-annotation.ts";

const SRC = `export function pick(x: string | null): string { return x ?? ""; }
export function plain(x: string): string { return x ?? ""; }
export function guarded(x: string | null): string {
  if (x === null) return "";
  return x.toUpperCase();
}
`;

beforeEach(() => {
  resetAllAnalysisCaches();
});

describe("TS 注解 nullish 成员：显式工具保留，默认分析忽略", () => {
  it("BUG-210 显式工具 `string | null` 保留 null 字面量成员，不整条退 any", () => {
    const a = tsAnnotationArgAbs("string | null");
    expect(a.shape.k).toBe("sum");
    const members = a.shape.k === "sum" ? a.shape.members : [];
    expect(members.some((m) => m.term?.op === "lit" && m.term.value === null)).toBe(true);
    expect(members.some((m) => m.shape.k === "prim" && m.shape.type === "string")).toBe(true);
    // 不可映射 / 无注解仍是 any（负控制：不发明类型）
    expect(tsAnnotationArgAbs("SomeUnmappedAlias").shape.k).toBe("any");
  });

  it("Route A：analyzeFile 不读取入口注解，entry@ 实参 any 且 dts 形参退为 unknown", () => {
    const r = analyzeFile("/t/nullish.ts", SRC);
    for (const name of ["pick", "plain", "guarded"]) {
      const fn = r.functions.find((f) => f.name === name)!;
      const entry = fn.cases.find((c) => c.name.startsWith("entry@"));
      expect(entry, name).toBeDefined();
      expect(entry!.argAbs[0]!.shape.k, name).toBe("any");
    }
    const dts = generateDts(r);
    expect(dts).toMatch(/function pick\(x: unknown\)/);
    expect(dts).toMatch(/function plain\(x: unknown\)/);
    expect(dts).toMatch(/function guarded\(x: unknown\)/);
    expect(dts).not.toContain("x: string | null");
    expect(dts).not.toContain("function pick(x: string");
  });
});

import { describe, it, expect } from "vitest";
import { runTranspiled, callTranspiledExportFull, formatAbs, checkSource, pTrue, type Abs } from "@nudojs/core";
import { sigOf, l2Count } from "./nudo-constraints.ts";

/** 求值引擎驱动：runTranspiled + 导出调用（取代 analyzeFn 的求值面） */
function analyzeExport(src: string, fnName: string, args: Abs[]): Abs {
  const run = runTranspiled(src, { mode: "analyze" });
  return callTranspiledExportFull(run, fnName, args).result;
}

describe("P0 logical assignment on non-lit LHS", () => {
  it("||= keeps truthy abstract LHS via join (not RHS-only)", () => {
    const src = `
      export function f(a) {
        let x = a; // abstract
        x ||= 0;
        return x;
      }
    `;
    const r = analyzeExport(src, "f", []);
    const text = formatAbs(r as never);
    // join(a, 0) — 不得只剩 RHS 0
    expect(text).not.toBe("0");
  });

  it("??= keeps non-nullish abstract LHS via join", () => {
    const src = `
      export function f(a) {
        let x = { n: a };
        x ??= null;
        return x;
      }
    `;
    const r = analyzeExport(src, "f", []);
    const text = formatAbs(r as never);
    // 对象 shape 非 nullish → 应保留 x，不是只留 null
    expect(text).not.toBe("null");
  });
});

describe("||= 保留臂排除 falsy 左值（nullish 剪影）", () => {
  it("keep 臂的 v 不再带 undefined：normalize 发 string、lenAfter 零 L2", () => {
    const r = checkSource(
      "/t/logical-or-assign-keep.ts",
      `export function normalize(s: string | undefined) { let v = s; v ||= "x"; return v; }
export function lenAfter(s: string | undefined): number { let v = s; v ||= "x"; return v.length; }
export function nullishNormalize(s: string | undefined) { let v = s; v ??= "x"; return v; }
export function memberKeep(o: { a?: string }): number { o.a ||= "x"; return o.a.length; }
`,
      pTrue,
    );
    expect(r.summary.errors).toBe(0);
    expect(l2Count(r, "lenAfter")).toBe(0);
    expect(l2Count(r, "memberKeep")).toBe(0);
    expect(sigOf(r, "normalize")).toBe("string");
    expect(sigOf(r, "lenAfter")).toBe("number");
    expect(sigOf(r, "nullishNormalize")).toBe("string");
  });
});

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
      `export function normalize() { let s = Math.random() < 0.5 ? String(Math.random()) : undefined; let v = s; v ||= "x"; return v; }
export function lenAfter() { let s = Math.random() < 0.5 ? String(Math.random()) : undefined; let v = s; v ||= "x"; return v.length; }
export function nullishNormalize() { let s = Math.random() < 0.5 ? String(Math.random()) : undefined; let v = s; v ??= "x"; return v; }
export function memberKeep() { const o = Math.random() < 0.5 ? { a: String(Math.random()) } : {}; o.a ||= "x"; return o.a.length; }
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

describe("真值守卫臂排除确定 falsy 的成员", () => {
  const SRC = `
export function keepOr() { let s = Math.random() < 0.5 ? String(Math.random()) : false; let v = s; v ||= "x"; return v; }
export function memberOr() { const o = Math.random() < 0.5 ? { s: String(Math.random()) } : { s: false }; o.s ||= "d"; return o.s; }
export function orExpr() { const o = Math.random() < 0.5 ? { s: String(Math.random()) } : { s: 0 }; return o.s || "d"; }
export function keepOrValue() { let s = Math.random() < 0.5 ? String(Math.random()) : false; let v = s; return (v ||= "x") + "!"; }
export function ternary() { const x = Math.random() < 0.5 ? String(Math.random()) : Math.random() < 0.5 ? 0 : undefined; return x ? x.toUpperCase() : ""; }
export function memberTernary() { const o = Math.random() < 0.5 ? { s: String(Math.random()) } : { s: false }; return o.s ? o.s : "d"; }
export function ifGuard() { const x = Math.random() < 0.5 ? 0 : Math.random() < 0.5 ? 1 : undefined; if (x) return x + 1; return 0; }
export function notGuard() { const x = Math.random() < 0.5 ? String(Math.random()) : Math.random() < 0.5 ? 0 : undefined; if (!x) return "f"; return x.toUpperCase(); }
export function implicitElse() { const x = Math.random() < 0.5 ? 0 : Math.random() < 0.5 ? 1 : undefined; if (!x) return -1; return x + 1; }
export function afterIf() { const o = Math.random() < 0.5 ? { n: Math.random() } : Math.random() < 0.5 ? { n: false } : {}; if (o.n) return o.n + 1; return 0; }
export function looseNullish() { const x = Math.random() < 0.5 ? String(Math.random()) : Math.random() < 0.5 ? 0 : null; return x != null ? x.length : -1; }
`;

  it("||= / || 的保留臂与三元、if 的真值臂剪掉 0 / \"\" / false / nullish", () => {
    const r = checkSource("/t/truthy-arm-falsy.ts", SRC, pTrue);
    expect(r.summary.errors).toBe(0);
    expect(sigOf(r, "keepOr")).toBe("string");
    expect(sigOf(r, "memberOr")).toBe("string");
    expect(sigOf(r, "orExpr")).toBe("string");
    expect(sigOf(r, "keepOrValue")).toBe("string");
    expect(sigOf(r, "ternary")).toBe("string");
    expect(sigOf(r, "memberTernary")).toBe("string");
    expect(sigOf(r, "ifGuard")).toBe("2 | 0");
    expect(sigOf(r, "notGuard")).toBe("string");
    // 缺 else 的隐式臂同样拿到「测试为假 ⇒ x 真值」的事实
    expect(sigOf(r, "implicitElse")).toBe("-1 | 2");
    expect(sigOf(r, "afterIf")).toBe("number");
  });

  it("宽松 nullish 比较（!= null）只剥 nullish，不按真值剪", () => {
    const r = checkSource("/t/truthy-arm-loose.ts", SRC, pTrue);
    // `0` 留在 x 里 ⇒ `x.length` 仍有 number 上的 undefined 臂
    expect(sigOf(r, "looseNullish")).toBe("number | undefined | -1");
  });
});

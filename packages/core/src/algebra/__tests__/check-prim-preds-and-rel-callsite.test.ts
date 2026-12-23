import { describe, it, expect, beforeEach } from "vitest";
import { checkSource, pTrue } from "../index.ts";
import { makeFiles } from "./nudo-constraints.ts";
import { resetCheckSourceMemo } from "../check/check.ts";
import { resetGeneralizeMemo } from "../generalize.ts";
import { resetEngineCaches } from "./eval-helpers.ts";
import { takeRefineDiags } from "../refine.ts";
import { takeContractDiags } from "../contract/contract.ts";

function checkWith(src: string, base: string, side?: string) {
  const files = side !== undefined ? { [`${base}.nudo.js`]: side } : {};
  const { loadModule } = makeFiles(files);
  return checkSource(`${base}.js`, src, pTrue, {
    loadModule,
    fromFile: `${base}.js`,
    entryThrows: "off",
  });
}

function violations(r: ReturnType<typeof checkSource>) {
  return r.issues.filter((i) => i.code === "nudo:constraint-violated");
}

function errorIssues(r: ReturnType<typeof checkSource>) {
  return r.issues.filter((i) => i.severity === "error");
}

beforeEach(() => {
  resetEngineCaches();
  resetCheckSourceMemo();
  resetGeneralizeMemo();
  takeRefineDiags();
  takeContractDiags();
});

const PRIM_SIDE = `import { fn, string, number, shape, array, union, lit, nullable } from "@nudojs/core";
export const str = fn({ x: string().min(1) });
export const pos = fn({ x: number().gt(0) });
export const boolTrue = fn({ x: lit(true) });
export const strOrNum = fn({ x: union(string().min(1), number()) });
export const numOrStr = fn({ x: union(number().gt(0), string().min(1)) });
export const boolOrStrMin = fn({ x: union(lit(true), string().min(1)) });
export const nullableStr = fn({ x: nullable(string().min(1)) });
export const fieldUnion = fn({ p: shape({ x: union(string().min(1), number()) }) });
export const elemUnion = fn({ a: array(union(string().min(1), number())) });
export const shapeStr = fn({ p: shape({ s: string().min(1), n: number().gt(0) }) });
export const prefixed = fn({ x: string().startsWith("pre").min(1) });
`;

describe("primitive + predicate contracts check the primitive domain at call sites", () => {
  it("direct scalar prim+pred: wrong primitives are rejected; valid strings pass; predicate violations are preserved", () => {
    {
      const r = checkWith(
        `export function str(x) { return x; }\nstr(42);`,
        "/t/pp-direct-num",
        PRIM_SIDE,
      );
      expect(errorIssues(r)).toHaveLength(1);
      expect(violations(r)[0]!.expected).toContain('typeof x = "string"');
    }
    {
      const r = checkWith(
        `export function str(x) { return x; }\nstr(true);`,
        "/t/pp-direct-bool",
        PRIM_SIDE,
      );
      expect(violations(r)).toHaveLength(1);
      expect(violations(r)[0]!.expected).toContain('typeof x = "string"');
    }
    {
      const r = checkWith(
        `export function str(x) { return x; }\nstr("");`,
        "/t/pp-direct-empty",
        PRIM_SIDE,
      );
      expect(violations(r)).toHaveLength(1);
      expect(violations(r)[0]!.expected).toContain("length(x) ≥ 1");
    }
    {
      const r = checkWith(
        `export function str(x) { return x; }\nstr("ok");`,
        "/t/pp-direct-ok",
        PRIM_SIDE,
      );
      expect(violations(r)).toEqual([]);
    }
    {
      const r = checkWith(
        `export function pos(x) { return x; }\npos("x");\npos(true);\npos(-1);`,
        "/t/pp-pos-bad",
        PRIM_SIDE,
      );
      expect(violations(r)).toHaveLength(3);
      expect(violations(r).map((i) => i.expected)).toEqual(
        expect.arrayContaining([
          'typeof x = "number"',
          "x > 0",
        ]),
      );
    }
    {
      const r = checkWith(
        `export function pos(x) { return x; }\npos(1);`,
        "/t/pp-pos-ok",
        PRIM_SIDE,
      );
      expect(violations(r)).toEqual([]);
    }
    {
      const r = checkWith(
        `export function boolTrue(x) { return x; }\nboolTrue(1);\nboolTrue(false);`,
        "/t/pp-bool-bad",
        PRIM_SIDE,
      );
      expect(
        violations(r).some((i) => (i.expected ?? "").includes('typeof x = "boolean"')),
      ).toBe(true);
      expect(violations(r).length).toBeGreaterThanOrEqual(2);
    }
    {
      const r = checkWith(
        `export function boolTrue(x) { return x; }\nboolTrue(true);`,
        "/t/pp-bool-ok",
        PRIM_SIDE,
      );
      expect(violations(r)).toEqual([]);
    }
  });

  it("sum arguments cannot evade primitive domain: all-incompatible arms error; a compatible arm remains unknown (no false error)", () => {
    {
      const r = checkWith(
        `export function str(x) { return x; }
const bad = Math.random() < 0.5 ? 1 : true;
str(bad);`,
        "/t/pp-sum-bad",
        PRIM_SIDE,
      );
      expect(violations(r)).toHaveLength(1);
      expect(violations(r)[0]!.expected).toContain('typeof x = "string"');
    }
    {
      const r = checkWith(
        `export function str(x) { return x; }
const maybe = Math.random() < 0.5 ? "ok" : 1;
str(maybe);`,
        "/t/pp-sum-maybe",
        PRIM_SIDE,
      );
      expect(violations(r)).toEqual([]);
    }
    {
      const r = checkWith(
        `export function str(x) { return x; }
const ok = Math.random() < 0.5 ? "a" : "b";
str(ok);`,
        "/t/pp-sum-ok",
        PRIM_SIDE,
      );
      expect(violations(r)).toEqual([]);
    }
  });

  it("union/nullable member prim+pred: wrong primitive cannot satisfy a member predicate (array length is not string length)", () => {
    {
      const r = checkWith(
        `export function strOrNum(x) { return x; }
strOrNum([1, 2]);`,
        "/t/pp-union-arr",
        PRIM_SIDE,
      );
      expect(violations(r)).toHaveLength(1);
      expect(violations(r)[0]!.expected).toContain("union(string().min(1), number())");
    }
    {
      const r = checkWith(
        `export function strOrNum(x) { return x; }
strOrNum(true);`,
        "/t/pp-union-bool",
        PRIM_SIDE,
      );
      expect(violations(r)).toHaveLength(1);
    }
    {
      const r = checkWith(
        `export function strOrNum(x) { return x; }
strOrNum("");
strOrNum(42);
strOrNum("ok");`,
        "/t/pp-union-mixed",
        PRIM_SIDE,
      );
      expect(violations(r)).toHaveLength(1);
      expect(violations(r)[0]!.actual).toContain('""');
    }
    {
      const r = checkWith(
        `export function numOrStr(x) { return x; }
numOrStr([1]);`,
        "/t/pp-union-numarr",
        PRIM_SIDE,
      );
      expect(violations(r)).toHaveLength(1);
    }
    {
      const r = checkWith(
        `export function boolOrStrMin(x) { return x; }
boolOrStrMin([1]);
boolOrStrMin(true);
boolOrStrMin("ok");`,
        "/t/pp-union-lit",
        PRIM_SIDE,
      );
      expect(violations(r)).toHaveLength(1);
      expect(violations(r)[0]!.actual).toContain("[1]");
    }
    {
      const r = checkWith(
        `export function nullableStr(x) { return x; }
nullableStr([1]);`,
        "/t/pp-nullable-arr",
        PRIM_SIDE,
      );
      expect(violations(r)).toHaveLength(1);
    }
    {
      const r = checkWith(
        `export function nullableStr(x) { return x; }
nullableStr(null);
nullableStr("ok");
nullableStr("");
nullableStr(42);`,
        "/t/pp-nullable-mixed",
        PRIM_SIDE,
      );
      expect(violations(r)).toHaveLength(2);
    }
  });

  it("shape fields and array elements share the same primitive-domain rule (non-literal unions and sum fields included)", () => {
    {
      const r = checkWith(
        `export function fieldUnion(p) { return p; }
fieldUnion({ x: [1] });`,
        "/t/pp-field-union-arr",
        PRIM_SIDE,
      );
      expect(violations(r)).toHaveLength(1);
      expect(violations(r)[0]!.expected).toContain("p.x ∈ union(");
    }
    {
      const r = checkWith(
        `export function fieldUnion(p) { return p; }
fieldUnion({ x: true });
fieldUnion({ x: "" });
fieldUnion({ x: 5 });
fieldUnion({ x: "ok" });`,
        "/t/pp-field-union-mixed",
        PRIM_SIDE,
      );
      expect(violations(r)).toHaveLength(2);
    }
    {
      const r = checkWith(
        `export function elemUnion(a) { return a; }
elemUnion([[1]]);
elemUnion([true]);
elemUnion([1]);
elemUnion(["ok"]);
elemUnion([""]);`,
        "/t/pp-elem-union",
        PRIM_SIDE,
      );
      expect(violations(r)).toHaveLength(3);
    }
    {
      const r = checkWith(
        `export function shapeStr(p) { return p; }
shapeStr({ s: [1], n: 1 });
shapeStr({ s: Math.random() < 0.5 ? 1 : true, n: 1 });
shapeStr({ s: "ok", n: 1 });`,
        "/t/pp-shape-sum",
        PRIM_SIDE,
      );
      expect(violations(r)).toHaveLength(2);
      expect(violations(r).every((i) => (i.expected ?? "").includes('typeof p.s = "string"'))).toBe(
        true,
      );
    }
  });

  it("string predicate + literal behavior is preserved (startsWith/min)", () => {
    {
      const r = checkWith(
        `export function prefixed(x) { return x; }
prefixed("pre");
prefixed("prelude");`,
        "/t/pp-prefix-ok",
        PRIM_SIDE,
      );
      expect(violations(r)).toEqual([]);
    }
    {
      const r = checkWith(
        `export function prefixed(x) { return x; }
prefixed("pr");`,
        "/t/pp-prefix-wrong",
        PRIM_SIDE,
      );
      expect(violations(r)).toHaveLength(1);
      expect(violations(r)[0]!.expected).toContain("startsWith");
    }
    {
      const r = checkWith(
        `export function prefixed(x) { return x; }
prefixed("");`,
        "/t/pp-prefix-empty",
        PRIM_SIDE,
      );
      expect(
        violations(r).some((i) => (i.expected ?? "").includes("length(x) ≥ 1")),
      ).toBe(true);
    }
    {
      const r = checkWith(
        `export function prefixed(x) { return x; }
prefixed(42);`,
        "/t/pp-prefix-prim",
        PRIM_SIDE,
      );
      expect(violations(r)).toHaveLength(1);
      expect(violations(r)[0]!.expected).toContain('typeof x = "string"');
    }
  });
});

const REL_SIDE = `import { fn, number, rel } from "@nudojs/core";
export const clamp = fn({ x: number(), lo: number() }, rel(">", "x"));
`;

describe("rel contract obligations are rechecked at concrete call sites", () => {
  it("directive `return > x`: known valid call passes; known violation errors; same-result args are not deduped", () => {
    {
      const r = checkWith(
        `/**
 * @nudo:contract x number
 * @nudo:contract return > x
 */
export function clampAbove(x, lo) { return Math.max(x, lo); }
clampAbove(1, 5);`,
        "/t/rel-gt-ok",
      );
      expect(violations(r)).toEqual([]);
      expect(r.ok).toBe(true);
    }
    {
      const r = checkWith(
        `/**
 * @nudo:contract x number
 * @nudo:contract return > x
 */
export function clampAbove(x, lo) { return Math.max(x, lo); }
clampAbove(5, 1);`,
        "/t/rel-gt-bad",
      );
      expect(violations(r)).toHaveLength(1);
      expect(violations(r)[0]!.severity).toBe("error");
      expect(violations(r)[0]!.message).toContain("return value ⊭");
      expect(r.ok).toBe(false);
    }
    {
      // 两个调用返回同一个常量 5，但 x 分别为 4 / 5 ⇒ 去重键必须区分实参
      const r = checkWith(
        `/**
 * @nudo:contract x number
 * @nudo:contract return > x
 */
export function pick5(x) { return 5; }
pick5(4);
pick5(5);`,
        "/t/rel-gt-same-result",
      );
      expect(violations(r)).toHaveLength(1);
      expect(r.ok).toBe(false);
    }
  });

  it("supports >=, <, <= and callee arithmetic terms (x ± constant) on concrete literal args", () => {
    {
      const r = checkWith(
        `/**
 * @nudo:contract return >= x
 */
export function pick5(x) { return 5; }
pick5(5);`,
        "/t/rel-ge-ok",
      );
      expect(violations(r)).toEqual([]);
    }
    {
      const r = checkWith(
        `/**
 * @nudo:contract return >= x
 */
export function pick5(x) { return 5; }
pick5(6);`,
        "/t/rel-ge-bad",
      );
      expect(violations(r)).toHaveLength(1);
    }
    {
      const r = checkWith(
        `/**
 * @nudo:contract return < x
 */
export function pick2(x) { return 2; }
pick2(5);`,
        "/t/rel-lt-ok",
      );
      expect(violations(r)).toEqual([]);
    }
    {
      const r = checkWith(
        `/**
 * @nudo:contract return < x
 */
export function pick2(x) { return 2; }
pick2(1);`,
        "/t/rel-lt-bad",
      );
      expect(violations(r)).toHaveLength(1);
    }
    {
      const r = checkWith(
        `/**
 * @nudo:contract return <= x
 */
export function pick3(x) { return 3; }
pick3(3);`,
        "/t/rel-le-ok",
      );
      expect(violations(r)).toEqual([]);
    }
    {
      const r = checkWith(
        `/**
 * @nudo:contract return <= x
 */
export function pick3(x) { return 3; }
pick3(2);`,
        "/t/rel-le-bad",
      );
      expect(violations(r)).toHaveLength(1);
    }
    {
      const r = checkWith(
        `/**
 * @nudo:contract return > x + 1
 */
export function pick3(x) { return 3; }
pick3(1);`,
        "/t/rel-arith-ok",
      );
      expect(violations(r)).toEqual([]);
    }
    {
      const r = checkWith(
        `/**
 * @nudo:contract return > x + 1
 */
export function pick3(x) { return 3; }
pick3(2);`,
        "/t/rel-arith-bad",
      );
      expect(violations(r)).toHaveLength(1);
    }
  });

  it("constant relational RHS (`return > 0`) is decidable without params", () => {
    {
      const r = checkWith(
        `/**
 * @nudo:contract return > 0
 */
export function pos() { return 1; }
pos();`,
        "/t/rel-const-ok",
      );
      expect(violations(r)).toEqual([]);
    }
    {
      const r = checkWith(
        `/**
 * @nudo:contract return > 0
 */
export function neg() { return -1; }
neg();`,
        "/t/rel-const-bad",
      );
      expect(violations(r)).toHaveLength(1);
    }
  });

  it("sidecar rel(...) return slot: concrete valid passes, concrete violation errors", () => {
    {
      const r = checkWith(
        `export function clamp(x, lo) { return Math.max(x, lo); }
clamp(1, 5);`,
        "/t/rel-side-ok",
        REL_SIDE,
      );
      expect(violations(r)).toEqual([]);
      expect(r.ok).toBe(true);
    }
    {
      const r = checkWith(
        `export function clamp(x, lo) { return Math.max(x, lo); }
clamp(5, 1);`,
        "/t/rel-side-bad",
        REL_SIDE,
      );
      expect(violations(r)).toHaveLength(1);
      expect(r.ok).toBe(false);
    }
  });

  it("function-body concrete call sites are checked as well", () => {
    {
      const r = checkWith(
        `/**
 * @nudo:contract x number
 * @nudo:contract return > x
 */
export function clampAbove(x, lo) { return Math.max(x, lo); }
export function useOk() { return clampAbove(1, 5); }`,
        "/t/rel-body-ok",
      );
      expect(violations(r)).toEqual([]);
      expect(r.ok).toBe(true);
    }
    {
      const r = checkWith(
        `/**
 * @nudo:contract x number
 * @nudo:contract return > x
 */
export function clampAbove(x, lo) { return Math.max(x, lo); }
export function useBad() { return clampAbove(5, 1); }`,
        "/t/rel-body-bad",
      );
      expect(violations(r)).toHaveLength(1);
      expect(r.ok).toBe(false);
    }
  });

  it("unknown/symbolic args stay unproven (no false error)", () => {
    const r = checkWith(
      `/**
 * @nudo:contract x number
 * @nudo:contract return > x
 */
export function clampAbove(x, lo) { return Math.max(x, lo); }
const n = Number(process.argv[2]);
clampAbove(n, 1);`,
      "/t/rel-symbolic",
    );
    expect(violations(r)).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.issues.some((i) => i.code === "nudo:unproven-return")).toBe(true);
  });
});

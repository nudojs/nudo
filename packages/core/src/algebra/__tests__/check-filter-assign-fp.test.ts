import { describe, it, expect } from "vitest";
import { checkSource, pTrue } from "../index.ts";
import { sigOf, sidecarOpts } from "./nudo-constraints.ts";
import { DIAG } from "../diagnostics/diag-codes.ts";
import { checkIssuesFromDiagnostics } from "../check/check-report.ts";

/**
 * 回归：OSS 语料 semver/bin/semver.js L109 的 L1 FP（2026-10-03 main 红）。
 *
 * 形态：循环内 push 的可变绑定在出口是 `[] | [unknown]`（push-join sum），
 * 随后重赋 `versions.map(...).filter(...)`。两个失真源叠加曾报
 * nudo:assign-mismatch：
 * 1. filter 对空元组返回 `unknown[]`（无界长度——filter 不增元素，失真）；
 * 对不确定谓词的小元组返回无界 arr 而非有界子序列和。
 * 2. widenForAssign 无 sum 分支：全数组成员的 sum 不按 tuple 分支同口径
 * 拓宽（可变绑定持数组后赋任意数组是合法 JS）。
 *
 * 修复后：filter 空元组 → `[]`；不确定谓词 ≤3 元组 → 精确子集和；
 * 全数组 sum → 拓宽为单 arr。本用例两门齐绿。
 */

function errorCodes(path: string, source: string): string[] {
  const r = checkSource(path, source, pTrue, { entryThrows: "off" });
  return r.issues.filter((i) => i.severity === "error").map((i) => i.code);
}

const SIDE = `
export const str = string();
export const numOrStrArr = array(union(number(), string()));
export const optNum = shape({ a: number().optional() });
export const undef = lit(undefined);
export const nul = lit(null);
export const strOrUndef = union(string(), lit(undefined));
`;
const sideOpts = sidecarOpts("std-filter-fp", SIDE);
const HOF_IMP = `/// @nudo:import { numOrStrArr, optNum } from "./std-filter-fp.nudo.js"\n`;
const NULLISH_SIG_IMP = `/// @nudo:import { undef, nul, strOrUndef } from "./std-filter-fp.nudo.js"\n`;
const PATH_IMP = `/// @nudo:import { str } from "./std-filter-fp.nudo.js"\n`;

describe("check: loop push-join binding reassigned to filter result (semver shape)", () => {
  it("map(...).filter(...) reassignment must not assign-mismatch", () => {
    const codes = errorCodes(
      "semver-shape.js",
      [
        "const argv = process.argv.slice(2)",
        "let versions = []",
        "const range = []",
        "const main = () => {",
        "  while (argv.length) {",
        "    let a = argv.shift()",
        "    switch (a) {",
        "      case '-r':",
        "        range.push(argv.shift())",
        "        break",
        "      default:",
        "        versions.push(a)",
        "        break",
        "    }",
        "  }",
        "  versions = versions.map((v) => v).filter((v) => v)",
        "  if (!versions.length) {",
        "    return 1",
        "  }",
        "  return 0",
        "}",
        "main()",
      ].join("\n"),
    );
    expect(codes).toEqual([]);
  });

  it("direct filter reassignment must not assign-mismatch", () => {
    const codes = errorCodes(
      "filter-reassign.js",
      [
        "const argv = process.argv.slice(2)",
        "let versions = []",
        "const main = () => {",
        "  while (argv.length) {",
        "    versions.push(argv.shift())",
        "  }",
        "  versions = versions.filter((v) => v)",
        "  return versions.length",
        "}",
        "main()",
      ].join("\n"),
    );
    expect(codes).toEqual([]);
  });

  it("类型谓词回调 / tuple filter / keyof 下标 / 可选调用 / hasOwn 可选槽的结果域", () => {
    const r = checkSource(
      "/t/hof-optional.js",
      `${HOF_IMP}/**
 * @nudo:contract xs numOrStrArr
 */
export function filterNums(xs) {
  return xs.filter((x): x is number => typeof x === "number");
}
/**
 * @nudo:contract xs numOrStrArr
 */
export function filterNumsStrip(xs) {
  return xs.filter((x) => typeof x === "number");
}
/**
 * @nudo:contract xs numOrStrArr
 */
export function findNum(xs) {
  return xs.find((x): x is number => typeof x === "number");
}
/**
 * @nudo:contract xs numOrStrArr
 */
export function findNumStrip(xs) {
  return xs.find((x) => typeof x === "number");
}
export function filterTuple() {
  const n = Math.random();
  const s = String(Math.random());
  const t = [n, s];
  const kept = t.filter((x): x is number => typeof x === "number");
  return kept[0];
}
export function filterTupleStrip() {
  const n = Math.random();
  const s = String(Math.random());
  const t = [n, s];
  const kept = t.filter((x) => typeof x === "number");
  return kept[0];
}
export function pickKey() {
  const o = { a: Math.random(), b: String(Math.random()) };
  const k = Math.random() < 0.5 ? "a" : "b";
  return o[k];
}
export function optDirect() {
  const o = { m: Math.random() < 0.5 ? () => Math.random() : undefined };
  return o.m?.();
}
/**
 * @nudo:contract o optNum
 */
export function hasOpt(o) {
  return Object.hasOwn(o, "a");
}
`,
      pTrue,
      sideOpts,
    );
    // Route A：TS 类型谓词回调注解被忽略 ⇒ 结果域与剥除注解的 JS 一致
    expect(sigOf(r, "filterNums")).toBe(sigOf(r, "filterNumsStrip"));
    expect(sigOf(r, "findNum")).toBe(sigOf(r, "findNumStrip"));
    expect(sigOf(r, "filterTuple")).toBe(sigOf(r, "filterTupleStrip"));

    expect(sigOf(r, "filterNums")).toBe("(number | string)[]");
    expect(sigOf(r, "findNum")).toBe("number | string | undefined");
    expect(sigOf(r, "filterTuple")).toMatch(/number/);
    expect(sigOf(r, "pickKey")).toBe("number | string");
    expect(sigOf(r, "optDirect")).toBe("undefined | number");
    expect(sigOf(r, "hasOpt")).toBe("boolean");
    expect(r.summary.errors).toBe(0);
  });

  it("局部声明注解 / new Array<T> 被忽略（与剥除注解的 JS 同口径）；namespace 运行时对象保留", () => {
    const r = checkSource(
      "/t/decl-array-ns.ts",
      `export function local(): string { let x: string | number = 1; x = "abcd"; return x; }
export function newArr(): number[] { return new Array<number>(3).fill(0); }
export namespace NS {
  export const x = 1;
  export function f(): number { return 2; }
}
export function nsX(): number { return NS.x; }
export function useNS(): number { return NS.f(); }
`,
      pTrue,
    );
    const js = checkSource(
      "/t/decl-array-ns.js",
      `export function local() { let x = 1; x = "abcd"; return x; }
export function newArr() { return new Array(3).fill(0); }
export namespace NS {
  export const x = 1;
  export function f() { return 2; }
}
export function nsX() { return NS.x; }
export function useNS() { return NS.f(); }
`,
      pTrue,
    );
    expect(r.signatures.map((s) => [s.name, s.paramTypes, s.display])).toEqual(
      js.signatures.map((s) => [s.name, s.paramTypes, s.display]),
    );
    expect(r.issues.map((i) => `${i.severity}:${i.code}:${i.fn ?? ""}`).sort()).toEqual(
      js.issues.map((i) => `${i.severity}:${i.code}:${i.fn ?? ""}`).sort(),
    );
    // 局部声明注解不再播种绑定域：`let x = 1` ⇒ x 赋值 "abcd" 报 assign-mismatch
    expect(r.summary.errors).toBe(1);
    expect(r.issues.map((i) => i.code)).toContain("nudo:assign-mismatch");
    expect(sigOf(r, "local")).toBe('"abcd"');
    // `new Array<number>` 类型实参被忽略：length 3 的 fill(0) 得定长元组
    expect(sigOf(r, "newArr")).toBe("[0, 0, 0]");
    expect(sigOf(r, "nsX")).toBe("1");
    expect(sigOf(r, "useNS")).toBe("2");
  });

  it("require(node 内建) 与 path 族实参执法：非字面量 string 实参不记假 TypeError", () => {
    const builtin = checkSource(
      "/t/require-builtin.ts",
      `export function joinPath() { return require("path").join("a", "b"); }
`,
      pTrue,
    );
    expect(builtin.summary.errors).toBe(0);
    expect(sigOf(builtin, "joinPath")).toBe("unknown");
    // 真缺失仍然是 Error（不得被内建白名单吞掉）。
    const missing = checkSource(
      "/t/require-missing.ts",
      `export function missing() { return require("./definitely-missing"); }
`,
      pTrue,
    );
    expect(missing.summary.errors).toBeGreaterThan(0);
    expect(sigOf(missing, "missing")).toMatch(/throws Error/);

    const paths = checkSource(
      "/t/path-args.js",
      `${PATH_IMP}/// @nudo:env node
/**
 * @nudo:contract s str
 */
export function dir1(s) { return require("path").dirname(s); }
/**
 * @nudo:contract s str
 */
export function ext1(s) { return require("path").extname(s); }
/**
 * @nudo:contract s str
 */
export function norm1(s) { return require("path").normalize(s); }
/**
 * @nudo:contract s str
 */
export function base1(s) { return require("path").basename(s); }
/**
 * @nudo:contract a str
 * @nudo:contract b str
 */
export function join2(a, b) { return require("path").join(a, b); }
/**
 * @nudo:contract s str
 */
export function parseBase(s) { return require("path").parse(s).base; }
`,
      pTrue,
      sideOpts,
    );
    expect(paths.summary.errors).toBe(0);
    for (const name of ["dir1", "ext1", "norm1", "base1", "join2", "parseBase"]) {
      expect(sigOf(paths, name), name).not.toMatch(/throws/);
    }
  });

  it("独立 nullish 形参契约在签名面印 nullish 名字，不是 true unknown", () => {
    const r = checkSource(
      "/t/nullish-sig.js",
      `${NULLISH_SIG_IMP}/**
 * @nudo:contract x undef
 */
export function u(x) {}
/**
 * @nudo:contract x nul
 */
export function n(x) {}
/**
 * @nudo:contract x strOrUndef
 */
export function un(x) {}
`,
      pTrue,
      sideOpts,
    );
    const sig = (name: string) => r.signatures.find((s) => s.name === name)?.paramTypes?.[0];
    expect(sig("u")).toBe("undefined");
    expect(sig("n")).toBe("null");
    expect(sig("un")).toBe("string | undefined");
  });

  it("check 面可见 nudo-unreachable，且档位为 info（不挡门禁）", () => {
    const issues = checkIssuesFromDiagnostics([
      {
        range: { start: { line: 0, column: 0 } },
        severity: "info",
        message: "Code after return/throw statement is unreachable",
        code: DIAG.unreachable,
      },
    ]);
    expect(issues).toHaveLength(1);
    expect(issues[0]!.code).toBe("nudo-unreachable");
    expect(issues[0]!.severity).toBe("info");
  });

  it("filter reassignment still flags genuinely incompatible element rewrite", () => {
    // 拓宽是「数组→数组」的同伦：元素改型（数组→标量）仍必须报
    const codes = errorCodes(
      "filter-retypes.js",
      [
        "const argv = process.argv.slice(2)",
        "let versions = []",
        "const main = () => {",
        "  while (argv.length) {",
        "    versions.push(argv.shift())",
        "  }",
        "  versions = 42",
        "  return versions",
        "}",
        "main()",
      ].join("\n"),
    );
    expect(codes).toContain("nudo:assign-mismatch");
  });
});

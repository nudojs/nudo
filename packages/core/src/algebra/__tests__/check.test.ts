import { describe, it, expect } from "vitest";
import { checkSource, formatCheckReport, pTrue } from "../index.ts";
import { withStdImport, stdOpts } from "./nudo-constraints.ts";

describe("nudo check gate", () => {
  it("literal call violating constraint is error", () => {
    // @nudo:contract 声明契约；调用 -1 应报错
    const src = `
/**
 * @nudo:contract x positive
 */
function needsPositive(x) {
  if (x > 0) return x;
  return 0;
}
const r = needsPositive(-1);
`;
    const report = checkSource("t.js", withStdImport(src), pTrue, stdOpts);
    expect(report.ok).toBe(false);
    const err = report.issues.find((i) => i.severity === "error");
    expect(err).toBeDefined();
    expect(err!.code).toBe("nudo:constraint-violated");
  });

  it("valid literal call is ok", () => {
    const src = `
/**
 * @nudo:contract x positive
 */
function needsPositive(x) {
  if (x > 0) return x;
  return 0;
}
const r = needsPositive(5);
`;
    const report = checkSource("t.js", withStdImport(src), pTrue, stdOpts);
    expect(report.ok).toBe(true);
    expect(report.signatures.some((f) => f.name === "needsPositive")).toBe(true);
  });

  it("reports intensional signatures", () => {
    const src = `
function add(a, b) { return a + b; }
function scale(x) { return add(x, 1); }
`;
    const report = checkSource("t.js", withStdImport(src), pTrue, stdOpts);
    const scale = report.signatures.find((f) => f.name === "scale");
    // α 名证据在 `detail` 的 term 行（`display` 自 起是人类面口径的
    // shape 渲染，不再带 term 注记）
    expect(scale!.detail).toContain("A1");
  });

  it("formatCheckReport is Nudo-native (signatures + issues)", () => {
    const bad = checkSource(
      "t.js",
      withStdImport(`/**
 * @nudo:contract x positive
 */
function f(x){ if (x>0) return x; return 0; }
f(-1);
`),
      pTrue,
      stdOpts,
    );
    const text = formatCheckReport(bad);
    expect(text).toContain("FAILED");
    expect(text).toContain("signatures");
    expect(text).toContain("actual:");
    expect(text).toContain("expected:");
    expect(text).toContain("nudo contract --draft");
  });

  it("formatCheckReport default omits term/pred/conf detail (D2)", () => {
    const ok = checkSource(
      "t.js",
      withStdImport(`/**
 * @nudo:contract x positive
 */
function f(x){ if (x>0) return x; return 0; }
f(1);
`),
      pTrue,
      stdOpts,
    );
    const text = formatCheckReport(ok);
    expect(text).toContain("OK");
    expect(text).toContain("signatures");
    expect(text).not.toContain("term:");
    const verbose = formatCheckReport(ok, { verbose: true });
    expect(verbose).toContain("term:");
  });
});

describe("nudo check gate: real-world regression (slots prototype leak / guarded access)", () => {
  it("__proto__ member on brand instance must not crash (slots['__proto__'] hits Object.prototype)", () => {
    const r = checkSource(
      "proto-brand",
      "function Events() {}\nvar prefix = '~';\nif (Object.create) {\n  if (!new Events().__proto__) prefix = false;\n}",
    );
    expect(r.issues.filter((i) => i.severity === "error")).toEqual([]);
  });

  it("object literal member named toString/valueOf must not read through the prototype chain", () => {
    const r = checkSource("proto-obj", "var o = {};\nfunction f(x) { return x.toString ? 1 : 0; }\nf(o);");
    expect(r.issues.filter((i) => i.severity === "error")).toEqual([]);
  });

  it("guarded param access (x && x.__esModule && x.default) is not a required slot", () => {
    const r = checkSource(
      "cjs-helper",
      'function getDefaultExportFromCjs(x) { return x && x.__esModule && x.default ? x.default : x; }\nvar ee = { exports: {} };\nvar mod = getDefaultExportFromCjs(ee.exports);',
    );
    expect(r.issues.filter((i) => i.severity === "error" && i.code === "nudo:arg-structure")).toEqual([]);
  });

  it("unconditional scalar retype still violates (gold assign-prim-mismatch), branch retype does not", () => {
    const unconditional = checkSource("prim", 'let n = 1;\nn = "str";');
    expect(unconditional.issues.some((i) => i.code === "nudo:assign-mismatch")).toBe(true);
    const conditional = checkSource("prim-if", 'let n = 1;\nif (Object.create) { n = "str"; }');
    expect(conditional.issues.some((i) => i.code === "nudo:assign-mismatch")).toBe(false);
  });
});

/**
 * 签名行**返回位**与形参位同一条截断规则：声明返回域落在类型展开的截断位
 * （递归类型的有界展开）⇒ 印注解原文，不印展开。此前只有形参位压缩，返回位
 * 仍是整段有界展开（dogfood 上单行 8.6 KB）。
 *
 * Invariants:
 * - 未截断的返回位照旧印推断域；
 * - 推断域可能 `undefined` 而注解没说 ⇒ 并上 `| undefined`；注解自己已含 ⇒ 不重复；
 * - may-throw 的 `actual` 行与 signatures 行同源；其余诊断行不受影响。
 */
describe("check 签名行返回位：截断的声明域印注解原文（与形参位同源）", () => {
  const SRC = `type Tree = { l: Tree; r: Tree; v: number };
function boom(): never {
  throw new RangeError("neg");
}
export function grow(t: Tree): Tree {
  return { l: t, r: t, v: 1 };
}
export function maybeGrow(t: Tree): Tree | undefined {
  if (!t) return undefined;
  return t;
}
export function implicit(t: Tree | undefined): Tree {
  if (t) return t;
}
export function risky(t: Tree): Tree {
  if (t.v < 0) boom();
  return t;
}
export function plain(n: number): number {
  return n + 1;
}
const arrow = (t: Tree): Tree => t;
export { arrow };
export default (t: Tree): Tree => t;
`;

  it("截断的返回位印注解原文；未截断的照旧印域；报告行与记录同源", () => {
    const r = checkSource("/sig-return.ts", SRC, pTrue, {});
    const byName = new Map(r.signatures.map((s) => [s.name, s]));
    // 形参位（既有规则）：截断 ⇒ 注解原文
    expect(byName.get("grow")!.paramTypes).toEqual(["Tree"]);
    // 返回位：同一规则
    expect(byName.get("grow")!.returnType).toBe("Tree");
    expect(byName.get("grow")!.display).toBe("Tree");
    // 注解自己已含 undefined ⇒ 不重复并
    expect(byName.get("maybeGrow")!.returnType).toBe("Tree | undefined");
    // 推断域可能 undefined（有不带 return 的路径）而注解没说 ⇒ 并上
    expect(byName.get("implicit")!.returnType).toBe("Tree | undefined");
    // 函数表达式 / 箭头 / export default 同样定位得到声明返回注解
    expect(byName.get("arrow")!.returnType).toBe("Tree");
    expect(byName.get("default")!.returnType).toBe("Tree");
    // 未截断：无 returnType，照旧印域
    expect(byName.get("plain")!.returnType).toBeUndefined();
    expect(byName.get("plain")!.display).toBe("number");
    expect(byName.get("boom")!.display).toBe("never");

    const lines = formatCheckReport(r).split("\n");
    const sigLine = (name: string): string | undefined =>
      lines.find((l) => l.startsWith(`  ${name}(`));
    expect(sigLine("grow")).toBe("  grow(t: Tree) => Tree");
    expect(sigLine("risky")).toBe("  risky(t: Tree) => Tree  throws RangeError");
    expect(sigLine("plain")).toBe("  plain(n: number) => number");
    // may-throw 的 actual 行同源
    const mayThrow = r.issues.find((i) => i.code === "nudo:entry-may-throw");
    expect(mayThrow?.actual).toBe("risky(t: Tree) => Tree    throws RangeError");
    expect(lines.find((l) => l.trimStart().startsWith("actual:"))).toBe(
      "      actual:   risky(t: Tree) => Tree    throws RangeError",
    );
  });
});

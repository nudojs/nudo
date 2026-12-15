/**
 * 生成代码转义回归（）。
 * 用户可控字符串进 dts 类型/注释时必须转义，否则语法错误或注入：
 * 1. dts 模板固定段：反引号 / `${` / 反斜杠 未转义 → 类型注入
 * 2. dts JSDoc：case 名 / 类型串含块注释终止序列 → 提前闭合
 */
import { describe, it, expect } from "vitest";
import { abs, num, numLit, strLit } from "@nudojs/core";
import { createTemplateAbs } from "@nudojs/core/internal";
import { generateFunctionDtsLines } from "../dts-generator.ts";
import { absToDtsTypeText as absToTSType } from "../dts-type.ts";
import type { CaseResult, FunctionAnalysis } from "../../analyzer-types.ts";

function fnAnalysis(overrides: Partial<FunctionAnalysis> & { cases: CaseResult[] }): FunctionAnalysis {
  return {
    name: "f",
    loc: { start: { line: 1, column: 0 }, end: { line: 1, column: 1 } },
    paramNames: ["x"],
    ...overrides,
  };
}

describe("dts template literal types are escaped", () => {
  it("escapes backticks in fixed segments", () => {
    // "a" + x + "`" → 旧代码 `` `a${number}`` `` 在反引号处截断
    const t = createTemplateAbs([strLit("a"), num(), strLit("`")]);
    const ts = absToTSType(t);
    expect(ts).toBe("`a${number}\\``");
    expect(() => new Function(`return 0;`)).not.toThrow();
    // 反引号必须转义：输出里不允许出现裸固定段反引号提前闭合
    expect(ts.startsWith("`")).toBe(true);
    expect(ts.endsWith("`")).toBe(true);
    expect(ts.slice(1, -1)).not.toMatch(/(^|[^\\])`/);
  });

  it("escapes ${ in fixed segments so it cannot open interpolation", () => {
    // "${" + x + "}" → 旧代码 `` `${${number}}` `` 内层被当二次插值
    const t = createTemplateAbs([strLit("${"), num(), strLit("}")]);
    const ts = absToTSType(t);
    expect(ts).toBe("`\\${${number}}`");
    // 转义后的 `\${` 不是插值起点
    expect(ts).not.toMatch(/[^\\]\$\{\$\{/);
  });

  it("escapes backslashes in fixed segments", () => {
    const t = createTemplateAbs([strLit("a\\b"), num()]);
    const ts = absToTSType(t);
    expect(ts).toBe("`a\\\\b${number}`");
  });
});

describe("dts JSDoc comment bodies cannot break out", () => {
  it("neutralizes */ in case names", () => {
    const c: CaseResult = {
      name: "x*/ process.exit(1); /*",
      argAbs: [numLit(1)],
      abs: numLit(1),
      throwsAbs: abs({ k: "never" }, undefined, undefined, "exact"),
    };
    const lines = generateFunctionDtsLines(fnAnalysis({ cases: [c] }));
    const jsdoc = lines[0]!;
    expect(jsdoc).toContain("/**");
    expect(jsdoc.trimEnd().endsWith("*/")).toBe(true);
    // 注释体内的 `*/` 必须转义成 `*\/`
    expect(jsdoc).toContain("*\\/");
    // 只允许最后的 `*/` 闭合：中间不得出现裸 `*/`
    const withoutClose = jsdoc.slice(0, jsdoc.lastIndexOf("*/"));
    expect(withoutClose).not.toContain("*/");
  });

  it("neutralizes */ in types embedded in JSDoc (@param / Case args)", () => {
    const c: CaseResult = {
      name: "n",
      argAbs: [strLit("a*/b")],
      abs: strLit("a*/b"),
      throwsAbs: abs({ k: "never" }, undefined, undefined, "exact"),
    };
    const lines = generateFunctionDtsLines(fnAnalysis({ cases: [c] }));
    const jsdoc = lines[0]!;
    const withoutClose = jsdoc.slice(0, jsdoc.lastIndexOf("*/"));
    expect(withoutClose).not.toContain("*/");
  });

  it("flattens newlines in case names", () => {
    const c: CaseResult = {
      name: "a\nb",
      argAbs: [numLit(1)],
      abs: numLit(1),
      throwsAbs: abs({ k: "never" }, undefined, undefined, "exact"),
    };
    const lines = generateFunctionDtsLines(fnAnalysis({ cases: [c] }));
    const jsdoc = lines[0]!;
    // 单个 JSDoc 块不得被 case 名撕成多行（除标准 ` * ` 行）
    const inner = jsdoc.split("\n").filter((l) => !l.startsWith(" *") && l !== "/**" && l !== " */");
    expect(inner).toEqual([]);
  });
});

describe("dts param names share the reserved-word gate", () => {
  it("renames reserved param names", () => {
    const c: CaseResult = {
      name: "n",
      argAbs: [numLit(1), numLit(2)],
      abs: numLit(1),
      throwsAbs: abs({ k: "never" }, undefined, undefined, "exact"),
    };
    const lines = generateFunctionDtsLines(
      fnAnalysis({ cases: [c], paramNames: ["class", "let"] }),
    );
    const decl = lines.find((l) => l.includes("=>") || l.includes("number"));
    expect(decl).toBeTruthy();
    expect(decl).not.toMatch(/\bclass\s*[?:]/);
    expect(decl).not.toMatch(/\blet\s*[?:]/);
    expect(decl).toMatch(/arg0/);
    expect(decl).toMatch(/arg1/);
  });
});

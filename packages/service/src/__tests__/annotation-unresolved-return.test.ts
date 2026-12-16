import { describe, it, expect, beforeEach } from "vitest";
import { analyzeFile, resetAllAnalysisCaches } from "../index.ts";

const FILE = "/t/annotation-unresolved-return.ts";

const unresolvedReturn = (r: ReturnType<typeof analyzeFile>) =>
  r.diagnostics.filter((d) => d.code === "nudo:annotation-unresolved");

beforeEach(() => {
  resetAllAnalysisCaches();
});

describe("service 返回注解不可映射诊断", () => {
  it("返回注解映射失败 ⇒ 分析诊断面报一条 warning（回落观测推断）；可映射注解零诊断", () => {
    const bad = analyzeFile(
      FILE,
      "export function bad(): string extends string ? 1 : 0 { return 1; }\n",
    );
    const diags = unresolvedReturn(bad);
    expect(diags).toHaveLength(1);
    expect(diags[0]).toMatchObject({
      severity: "warning",
      code: "nudo:annotation-unresolved",
      data: { actual: "string extends string ? 1 : 0" },
    });
    expect(diags[0]!.message).toContain(
      "bad: unresolved type annotation (return domain falls back to observed inference)",
    );
    const fn = bad.functions.find((f) => f.name === "bad")!;
    expect(fn.declaredReturnType).toBe("string extends string ? 1 : 0");
    expect(fn.declaredReturnAbs).toBeUndefined();

    const good = analyzeFile(
      FILE,
      'export function good(): Promise<string> { return Promise.resolve("x"); }\n',
    );
    expect(unresolvedReturn(good)).toEqual([]);
    expect(good.functions.find((f) => f.name === "good")!.declaredReturnAbs).toBeDefined();
  });

  it("指令函数同时走合成路径也只在返回位置报一次（无重复 spam），缓存命中同口径", () => {
    const src = `/**
 * @nudo:case "symbolic" (number())
 */
export function withCase(x: number): string extends string ? 1 : 0 { return x; }
`;
    const first = analyzeFile(FILE, src);
    const firstDiags = unresolvedReturn(first);
    expect(firstDiags).toHaveLength(1);
    expect(firstDiags[0]!.message).toContain(
      "withCase: unresolved type annotation (return domain falls back to observed inference)",
    );

    const second = analyzeFile(FILE, src);
    expect(unresolvedReturn(second)).toHaveLength(1);
  });

  it("嵌套对象成员 / mapped 值不可映射不误报返回诊断（保持文档化静默回落）", () => {
    const r = analyzeFile(
      FILE,
      `export function nested(): { ok: number; bad: Missing } { return { ok: 1 }; }
export function mapped(): { [K in "a"]: Missing } { return {} as never; }
`,
    );
    expect(unresolvedReturn(r)).toEqual([]);
  });
});

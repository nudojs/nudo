import { describe, it, expect, beforeEach } from "vitest";
import { analyzeFile, resetAllAnalysisCaches } from "../index.ts";

const FILE = "/t/annotation-unresolved-return.ts";

const unresolvedReturn = (r: ReturnType<typeof analyzeFile>) =>
  r.diagnostics.filter((d) => d.code === "nudo:annotation-unresolved");

beforeEach(() => {
  resetAllAnalysisCaches();
});

describe("Route A：默认分析忽略返回类型注解", () => {
  it("返回注解不再映射、不报 annotation-unresolved，也不在函数分析上挂 declaredReturn*", () => {
    for (const src of [
      "export function bad(): string extends string ? 1 : 0 { return 1; }\n",
      'export function good(): Promise<string> { return Promise.resolve("x"); }\n',
    ]) {
      const r = analyzeFile(FILE, src);
      expect(unresolvedReturn(r)).toEqual([]);
      const fn = r.functions.find((f) => f.name === "bad" || f.name === "good")!;
      expect(fn.declaredReturnType).toBeUndefined();
      expect(fn.declaredReturnAbs).toBeUndefined();
    }
  });

  it("带指令函数的返回注解同样被剥除：无告警，缓存命中同口径", () => {
    const src = `/**
 * @nudo:case "symbolic" (number())
 */
export function withCase(x: number): string extends string ? 1 : 0 { return x; }
`;
    const first = analyzeFile(FILE, src);
    expect(unresolvedReturn(first)).toEqual([]);
    expect(first.functions.find((f) => f.name === "withCase")!.declaredReturnAbs).toBeUndefined();

    const second = analyzeFile(FILE, src);
    expect(unresolvedReturn(second)).toEqual([]);
  });

  it("嵌套对象成员 / mapped 返回注解同样不产生诊断，也不挂返回域名", () => {
    const r = analyzeFile(
      FILE,
      `export function nested(): { ok: number; bad: Missing } { return { ok: 1 }; }
export function mapped(): { [K in "a"]: Missing } { return {} as never; }
`,
    );
    expect(unresolvedReturn(r)).toEqual([]);
    for (const fn of r.functions) {
      expect(fn.declaredReturnType).toBeUndefined();
      expect(fn.declaredReturnAbs).toBeUndefined();
    }
  });
});

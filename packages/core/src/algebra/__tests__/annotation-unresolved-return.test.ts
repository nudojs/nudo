/**
 * Route A：默认分析忽略 TS 类型注解——返回 / 形参注解都不再进入入口域，
 * 也不再有 `nudo:annotation-unresolved` 诊断。
 */
import { describe, it, expect, beforeEach } from "vitest";
import { checkSource, resetCheckSourceMemo, pTrue } from "../index.ts";

const FILE = "/t/annotation-unresolved-return.ts";

type Report = ReturnType<typeof checkSource>;
const unresolvedOf = (r: Report) =>
  r.issues.filter((i) => i.code === "nudo:annotation-unresolved");

beforeEach(() => {
  resetCheckSourceMemo();
});

describe("Route A：类型注解不产生 nudo:annotation-unresolved", () => {
  it("不可映射的返回 / 形参 / 嵌套 / mapped 注解都被忽略，零 annotation-unresolved", () => {
    const sources = [
      "export function bad(): string extends string ? 1 : 0 { return 1; }\n",
      "export function paramOnly(x: Missing): number { return 1; }\n",
      "export function both(x: Missing): MissingReturn { return x; }\n",
      "export function nested(): { ok: number; bad: Missing } { return { ok: 1 }; }\n",
      'export function mapped(): { [K in "a"]: Missing } { return {} as never; }\n',
    ];
    for (const src of sources) {
      const r = checkSource(FILE, src, pTrue);
      expect(unresolvedOf(r), src).toEqual([]);
      expect(r.ok).toBe(true);
    }
  });

  it("可映射的返回注解同样不参与观测推断：返回位取函数体观测域", () => {
    const r = checkSource(
      FILE,
      'export function good(): Promise<string> { return 1; }\n',
      pTrue,
    );
    expect(unresolvedOf(r)).toEqual([]);
    const sig = r.signatures.find((s) => s.name === "good");
    expect(sig?.display).toBe("1");
  });

  it("导入类型注解不依赖 annotationEnv：形参退 any，零警告", () => {
    const r = checkSource(
      FILE,
      'import type { Imported } from "./dep.ts";\nexport function f(x: Imported): Imported { return x; }\n',
      pTrue,
    );
    expect(unresolvedOf(r)).toEqual([]);
    const sig = r.signatures.find((s) => s.name === "f");
    expect(sig?.paramTypes).toEqual(["any"]);
    expect(sig?.display).toBe("any");
  });
});

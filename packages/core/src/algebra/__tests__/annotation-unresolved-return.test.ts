import { describe, it, expect, beforeEach } from "vitest";
import { checkSource, resetCheckSourceMemo, pTrue } from "../index.ts";

const FILE = "/t/annotation-unresolved-return.ts";

type Report = ReturnType<typeof checkSource>;
const unresolvedOf = (r: Report) =>
  r.issues.filter((i) => i.code === "nudo:annotation-unresolved");

beforeEach(() => {
  resetCheckSourceMemo();
});

describe("返回注解不可映射的 nudo:annotation-unresolved", () => {
  it("返回注解存在但不可映射 ⇒ 报一条 warning（回落观测推断）；可映射返回注解零诊断", () => {
    const bad = checkSource(
      FILE,
      "export function bad(): string extends string ? 1 : 0 { return 1; }\n",
      pTrue,
    );
    const badIssues = unresolvedOf(bad);
    expect(badIssues).toHaveLength(1);
    expect(badIssues[0]).toMatchObject({
      severity: "warning",
      code: "nudo:annotation-unresolved",
      fn: "bad",
      actual: "string extends string ? 1 : 0",
    });
    expect(badIssues[0]!.message).toContain(
      "bad: unresolved type annotation (return domain falls back to observed inference)",
    );
    // warning 不改变门禁语义（无其它错误时 ok）
    expect(bad.ok).toBe(true);

    const good = checkSource(
      FILE,
      'export function good(): Promise<string> { return Promise.resolve("x"); }\n',
      pTrue,
    );
    expect(unresolvedOf(good)).toEqual([]);
  });

  it("已有形参注解诊断不变：形参不可映射仍是 entry-domain message，且与返回诊断各一条不互相吞并", () => {
    const paramOnly = checkSource(
      FILE,
      "export function paramOnly(x: Missing): number { return 1; }\n",
      pTrue,
    );
    expect(unresolvedOf(paramOnly).map((i) => i.message)).toEqual([
      "paramOnly: unresolved type annotation (entry domain falls back to any)",
    ]);

    const both = checkSource(
      FILE,
      "export function both(x: Missing): MissingReturn { return x; }\n",
      pTrue,
    );
    const issues = unresolvedOf(both);
    expect(issues).toHaveLength(2);
    expect(issues.map((i) => i.message).sort()).toEqual([
      "both: unresolved type annotation (entry domain falls back to any)",
      "both: unresolved type annotation (return domain falls back to observed inference)",
    ]);
  });

  it("嵌套对象成员 / mapped 值不可映射仍按文档化静默回落（不误报顶层 annotation-unresolved）", () => {
    const obj = checkSource(
      FILE,
      "export function nested(): { ok: number; bad: Missing } { return { ok: 1 }; }\n",
      pTrue,
    );
    expect(unresolvedOf(obj)).toEqual([]);

    const mapped = checkSource(
      FILE,
      'export function mapped(): { [K in "a"]: Missing } { return {} as never; }\n',
      pTrue,
    );
    expect(unresolvedOf(mapped)).toEqual([]);
  });

  it("导入类型经 annotationEnv 解析成功 ⇒ 不误报返回注解不可解析", () => {
    const r = checkSource(
      FILE,
      'import type { Imported } from "./dep.ts";\nexport function f(): Imported { return 1 as Imported; }\n',
      pTrue,
      { annotationEnv: { namedTypes: new Map([["Imported", "number"]]) } },
    );
    expect(unresolvedOf(r)).toEqual([]);
  });
});

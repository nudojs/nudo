/**
 * 投影面证据回归：注解词法判据 / 类型名可解析性 / 默认值证据 / 声明器注解 /
 * namespace 成员推断 / 观测域拓宽。
 *
 * 每条缺陷只保留在 `it` 标题的 provenance（文件名不含缺陷编号）。
 */
import { describe, it, expect } from "vitest";
import {
  any,
  constraintToEntryAbs,
  number,
  shape,
  type Abs,
} from "@nudojs/core";
import { analyzeFile } from "@nudojs/service";
import {
  dtsModuleSurface,
  projectFunctionDts,
  projectModuleDts,
  type DtsContractFace,
  type DtsModuleExtras,
} from "../dts-generator.ts";
import { tscNoEmit } from "./dts-tsc.ts";

const PATH = "/test/projection-regressions.ts";

/** 分析面 bindings → 模块面值声明证据（与 CLI `export --format dts` 同口径） */
function valuesOf(source: string): DtsModuleExtras {
  const result = analyzeFile(PATH, source);
  const values = new Map<string, Abs>();
  for (const [name, info] of result.bindings) values.set(name, info.abs);
  return { values };
}

/** 整模块 dts 产物（无手写契约） */
function moduleDts(source: string): string {
  const result = analyzeFile(PATH, source);
  const surface = dtsModuleSurface(source);
  const entries = result.functions.map((fn) => ({
    fn,
    projection: projectFunctionDts(fn, undefined, surface),
  }));
  return projectModuleDts(surface, entries, valuesOf(source)).lines.join("\n");
}

/** 单个函数的 dts 投影（契约面显式给出） */
function contractedDts(source: string, fnName: string, contract: DtsContractFace): string {
  const fn = analyzeFile(PATH.replace(/\.ts$/, ".js"), source).functions.find(
    (f) => f.name === fnName,
  );
  if (!fn) throw new Error(`function not found: ${fnName}`);
  const surface = dtsModuleSurface(source);
  const projection = projectFunctionDts(fn, contract, surface);
  return projectModuleDts(surface, [{ fn, projection, contract }], valuesOf(source)).lines.join(
    "\n",
  );
}

describe("契约泛型不得从槽名发明", () => {
  it("BUG-180 `fn({ v: any() }, any())` 不发明 `<v, return2>`，any 槽投影成 `any`；槽名与返回属性键同名也不长出 `<id extends number>`", () => {
    const anyEntry = (name: string): Abs => constraintToEntryAbs(any(), name);
    const identAny = contractedDts(
      "export function identAny(v) { return v; }",
      "identAny",
      { params: [{ name: "v", abs: anyEntry("v") }], return: anyEntry("return") },
    );
    expect(identAny).toContain("declare function identAny(v: any): any;");
    expect(identAny).not.toContain("<");
    expect(identAny).not.toContain("return2");

    const collide = contractedDts(
      "export function collide(id) { return { id: id }; }",
      "collide",
      {
        params: [{ name: "id", abs: constraintToEntryAbs(number(), "id") }],
        return: constraintToEntryAbs(shape({ id: number() }), "return"),
      },
    );
    expect(collide).toContain("declare function collide(id: number): { id: number };");
    expect(collide).not.toContain("<id");

    const checked = tscNoEmit({
      "ident.d.ts": identAny,
      "use.ts":
        'import { identAny } from "./ident.js";\nexport const a = identAny(5);\nexport const n: number = a.toFixed();\n',
    });
    expect(checked.ok, checked.stderr).toBe(true);
  });
});

describe("形参默认值是类型证据", () => {
  it("BUG-193 `f(x = 1)` ⇒ `x?: number`（字符串 / 布尔 / null / 数组 / 对象同口径），错误实参报 TS2345", () => {
    const dts = moduleDts(`export function f1(x = 1) { return x; }
export function f2(x = "s") { return x; }
export function f3(x = true) { return x; }
export function f4(x = null) { return x; }
export function f5(x = [1, 2]) { return x.length; }
export function f6(x = { a: 1 }) { return x.a; }
export function g1(x: number = 1) { return x; }
`);
    expect(dts).toContain("f1(x?: number)");
    expect(dts).toContain("f2(x?: string)");
    expect(dts).toContain("f3(x?: boolean)");
    expect(dts).toContain("f4(x?: null)");
    expect(dts).toContain("f5(x?: number[])");
    expect(dts).toContain("f6(x?: { a: number })");
    expect(dts).toContain("g1(x?: number)");

    const valid = tscNoEmit({
      "mod.d.ts": dts,
      "use.ts":
        'import { f1, f2, f5, f6 } from "./mod.js";\nexport const a = f1(1);\nexport const b = f2("s");\nexport const c = f5([1, 2]);\nexport const d = f6({ a: 1 });\n',
    });
    expect(valid.ok, valid.stderr).toBe(true);
    const invalid = tscNoEmit({
      "mod.d.ts": dts,
      "use.ts": 'import { f1, f2 } from "./mod.js";\nf1("s");\nf2(1);\n',
    });
    expect(invalid.ok).toBe(false);
    expect(invalid.stderr).toContain("TS2345");
  });
});

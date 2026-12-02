/**
 * 缺陷报告分册 06-module-boundary —— 模块边界与导出扫描（dts 产物面回归）。
 *
 * 覆盖：（`export const C = class {}` 落成 `const C: unknown`）、
 * （CJS 值导出在 dts 面整体缺席 / 值-only 空产物）、（解构导出
 * 绑定在 dts 面整体缺席）、（未导出内部基类发成 `declare class Base {}`）。
 *
 * 用 CLI 同一条模块面投影链 + 真 tsc --noEmit --strict 校验消费端。
 */
import { describe, it, expect } from "vitest";
import ts from "typescript";
import { localNamedExports, type Abs } from "@nudojs/core";
import { analyzeFile } from "@nudojs/service";
import type { AnalysisResult, FunctionAnalysis } from "../../analyzer-types.ts";
import {
  dtsModuleSurface,
  projectFunctionDts,
  projectModuleDts,
} from "../dts-generator.ts";
import { tscDeclaration, tscNoEmit } from "./dts-tsc.ts";

function exportFaceFunctions(source: string, result: AnalysisResult): FunctionAnalysis[] {
  const entryNames = localNamedExports(source);
  const onExportFace = (name: string): boolean => {
    if (entryNames.has(name) || name === "default") return true;
    const m = /^([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)$/.exec(name);
    return m !== null && entryNames.has(m[1]!);
  };
  return result.functions.filter((f) => f.cases.length > 0 && onExportFace(f.name));
}

function moduleDts(source: string, path = "/test/mb/mod.js"): string {
  const result = analyzeFile(path, source);
  const surface = dtsModuleSurface(source);
  const face = exportFaceFunctions(source, result);
  const entries = face.map((fn) => ({
    fn,
    projection: projectFunctionDts(fn, undefined, surface),
  }));
  const faceNames = new Set(face.map((fn) => fn.name));
  // BUG-461：未导出、但被分析到的模块级函数（`typeof helper` 引用时补声明）；
  // 类成员（`C.m`）不是模块级函数。
  const localFunctions = new Map<string, FunctionAnalysis>();
  for (const fn of result.functions) {
    if (faceNames.has(fn.name) || fn.name.includes(".")) continue;
    localFunctions.set(fn.name, fn);
  }
  const values = new Map<string, Abs>();
  for (const [name, info] of result.bindings) values.set(name, info.abs);
  return projectModuleDts(surface, entries, {
    values,
    ...(localFunctions.size > 0 ? { localFunctions } : {}),
  }).lines.join("\n");
}

// ---------------------------------------------------------------------------
// 类表达式
// ---------------------------------------------------------------------------
describe("export const C = class {} 在 dts 面是类，不是 unknown", () => {
  const SRC = `export const C = class {
  constructor() { throw new TypeError("boom"); }
};
export const D = class {
  m() { throw new RangeError("r"); }
};
`;

  it("类表登记 C / D（不是只走 const 值通道）", () => {
    const surface = dtsModuleSurface(SRC);
    expect(surface.classes.has("C")).toBe(true);
    expect(surface.classes.has("D")).toBe(true);
  });

  it("产物含可 new 的类声明，不再是 const C: unknown", () => {
    const dts = moduleDts(SRC);
    // BUG-360：类表达式是**值**（`const C = class`），tsc 发布
    // `const C: typeof <expr>`，不是顶层 `declare class C`。
    expect(dts).toMatch(/export declare const C: typeof \S+/);
    expect(dts).toMatch(/export declare const D: typeof \S+/);
    expect(dts).toContain("constructor();");
    expect(dts).not.toContain("const C: unknown");
    expect(dts).not.toContain("const D: unknown");
  });

  it("消费端 new C() / new D().m() 通过 tsc（不再 TS18046）", () => {
    const check = tscNoEmit({
      "mod.d.ts": moduleDts(SRC),
      "use.ts":
        'import { C, D } from "./mod.js";\nconst c = new C();\nconst d = new D();\nd.m();\nexport { c, d };\n',
    });
    expect(check.ok, check.stderr).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// CJS 值导出
// ---------------------------------------------------------------------------
describe("CJS 值导出进 dts 值声明", () => {
  const VALS = `exports.num = 1;
exports.str = "s";
exports.obj = { a: 1 };
exports.arr = [1, 2];
exports.fn = function fn(x) { return x; };
`;
  const ONLY = `exports.num = 1;
exports.str = "s";
`;

  it("exportBindings 与 values 都登记四个值导出（不再只 bind）", () => {
    const surface = dtsModuleSurface(VALS);
    for (const name of ["num", "str", "obj", "arr"]) {
      expect(surface.exportBindings.has(name)).toBe(true);
      expect(surface.values.has(name)).toBe(true);
    }
  });

  it("产物发射四个值声明，类型不再是 TS2305", () => {
    const dts = moduleDts(VALS, "/test/mb/vals.cjs");
    expect(dts).toContain("export declare const num: number;");
    expect(dts).toContain("export declare const str: string;");
    expect(dts).toContain("export declare const obj: { a: number };");
    expect(dts).toContain("export declare const arr: number[];");
  });

  it("值-only 模块有值声明 ⇒ 不触发空产物早退", () => {
    expect(dtsModuleSurface(ONLY).values.size).toBeGreaterThan(0);
    const dts = moduleDts(ONLY, "/test/mb/only.cjs");
    expect(dts).toContain("export declare const num: number;");
    expect(dts).toContain("export declare const str: string;");
  });

  it("消费端 import { num, str, obj, arr } 通过 tsc", () => {
    const check = tscNoEmit({
      "mod.d.ts": moduleDts(VALS, "/test/mb/vals.cjs"),
      "use.ts":
        'import { num, str, obj, arr } from "./mod.js";\nexport const a: number = num;\nexport const b: string = str;\nexport const c: { a: number } = obj;\nexport const d: number[] = arr;\n',
    });
    expect(check.ok, check.stderr).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// CJS 值侧的模块级标识符（引用 → 声明）
// ---------------------------------------------------------------------------
describe("CJS 值侧标识符进 dts 面（引用 → 声明 / typeof）", () => {
  const COMPUTED = `const k = "a";
function fn(x: number): number { return x + 1; }
module.exports = { [k]: fn };
`;
  const STATIC_MEMBER = `function fn(x: number): number { return x + 1; }
module.exports = { lit: fn };
`;
  const VALUE = `const shared = 7;
module.exports = { value: shared };
`;

  it("`{ [k]: fn }`：入口 a 按声明签名发布，不再是空导出 / unknown", () => {
    const dts = moduleDts(COMPUTED, "/test/mb/cjs-computed.ts");
    // 函数入口面直接声明 a（与 `const a = fn` 的发布形态等价且可解析）
    expect(dts).toContain("export declare function a(x: number): number;");
    expect(dts).not.toContain("unknown");
  });

  it("`{ lit: fn }`：成员签名取声明，引用闭包补出 fn 的 ambient 声明", () => {
    const dts = moduleDts(STATIC_MEMBER, "/test/mb/cjs-static.ts");
    expect(dts).toContain("export declare function lit(x: number): number;");
    expect(dts).toContain("declare function fn(x: number): number;");
    expect(dts).not.toContain("unknown");
  });

  it("非函数模块级标识符成员：值面发 `typeof <本地名>`（不是 unknown）", () => {
    const dts = moduleDts(VALUE, "/test/mb/cjs-value.cjs");
    expect(dts).toContain("export declare const value: typeof shared;");
    expect(dts).toContain("declare const shared: 7;");
    expect(dts).not.toContain("value: unknown");
  });

  it("产物在不跳过 lib check 的 strict 编译下可消费（a / lit / value）", () => {
    const files = {
      "computed.d.ts": moduleDts(COMPUTED, "/test/mb/cjs-computed.ts"),
      "static.d.ts": moduleDts(STATIC_MEMBER, "/test/mb/cjs-static.ts"),
      "value.d.ts": moduleDts(VALUE, "/test/mb/cjs-value.cjs"),
      "use.ts":
        'import { a } from "./computed.js";\nimport { lit } from "./static.js";\nimport { value } from "./value.js";\nexport const x: number = a(1) + lit(1) + value;\n',
    };
    const check = tscNoEmit(files, { skipLibCheck: false });
    expect(check.ok, check.stderr).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 解构导出绑定
// ---------------------------------------------------------------------------
describe("解构导出绑定进 dts 面", () => {
  const SRC = `const src = { a: 1, b: "s" };
export const { a, b } = src;
const arr = [1, 2, 3];
export const [c, ...rest] = arr;
export const plain = 9;
`;
  const ONLY = `const src = { a: 1, b: "s" };
export const { a, b } = src;
`;

  it("exportBindings / values 展开 ObjectPattern 与 ArrayPattern（含 RestElement）", () => {
    const surface = dtsModuleSurface(SRC);
    for (const name of ["a", "b", "c", "rest", "plain"]) {
      expect(surface.exportBindings.has(name)).toBe(true);
      expect(surface.values.has(name)).toBe(true);
    }
  });

  it("四个解构绑定各有声明（不再只剩 plain）", () => {
    const dts = moduleDts(SRC);
    expect(dts).toContain("export declare const a: number;");
    expect(dts).toContain("export declare const b: string;");
    expect(dts).toContain("export declare const c: number;");
    expect(dts).toContain("export declare const rest: number[];");
  });

  it("解构-only 模块也有产物（不空早退）", () => {
    expect(dtsModuleSurface(ONLY).values.size).toBeGreaterThan(0);
    expect(moduleDts(ONLY)).toContain("export declare const a: number;");
  });

  it("消费端 import { a, b, c, rest, plain } 通过 tsc（不再 TS2305）", () => {
    const check = tscNoEmit({
      "mod.d.ts": moduleDts(SRC),
      "use.ts":
        'import { a, b, c, rest, plain } from "./mod.js";\nexport const A: number = a;\nexport const B: string = b;\nexport const C: number = c;\nexport const R: number[] = rest;\nexport const P: number = plain;\n',
    });
    expect(check.ok, check.stderr).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 未导出内部基类
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// 未导出模块局部声明的引用闭包
// ---------------------------------------------------------------------------
describe("未导出模块局部声明：被产品文本引用才补发", () => {
  /**
   * `declare const brand: unique symbol` + `interface X { readonly [brand]: … }`
   * 是 TS 品牌类型的标准写法；非导出 `class Base` 作导出 interface 的 heritage
   * 同样常见。声明集只按导出面算 ⇒ 产物引用未声明的名字（TS2304），整份
   * `.d.ts` 非法。tsc `--declaration` 的口径是「被已发射声明引用到的局部
   * 声明要保留」——每行都用 tscDeclaration 对账。
   */
  /** 这些夹具都是 TS 语法（interface / declare），路径用 .ts 触发 TS 解析 */
  const dtsOf = (src: string): string => moduleDts(src, "/test/mb/mod.ts");
  /**
   * 产物自身可编译：**不开 `skipLibCheck`**（tscNoEmitSingle 会跳过 `.d.ts`
   * 内部诊断——缺声明这类 TS2304 就被静默吞掉，测不到 BUG-461 的症状）。
   */
  const selfCompile = (dts: string) =>
    tscNoEmit(
      { "mod.d.ts": dts },
      {
        skipLibCheck: false,
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
      },
    );

  const ROWS: Array<{ label: string; src: string; decl: string; tscDecl?: string }> = [
    {
      label: "ambient const（unique symbol 计算键）",
      src: `declare const tag: unique symbol;\nexport interface T { readonly [tag]: true }\n`,
      decl: "declare const tag: unique symbol;",
    },
    {
      label: "ambient class（interface 字段）",
      src: `declare class Hidden { a: number }\nexport interface T { v: Hidden }\n`,
      decl: "declare class Hidden {",
    },
    {
      label: "ambient enum（interface 字段）",
      src: `declare enum Hidden { A }\nexport interface T { v: Hidden }\n`,
      decl: "declare enum Hidden {",
    },
    {
      label: "ambient const + typeof 查询",
      src: `declare const obj: { a: number };\nexport interface T { v: typeof obj }\n`,
      decl: "declare const obj: { a: number };",
      // tsc 的打印器会把对象类型改写成多行
      tscDecl: "declare const obj:",
    },
    {
      label: "非导出真实类作 interface heritage",
      src: `class Base { a = 1 }\nexport interface I extends Base { b: string }\n`,
      decl: "declare class Base {",
    },
    {
      label: "ambient class 作构造器形参",
      src: `declare class HiddenCtor { a: number }\nexport class C { constructor(x: HiddenCtor) {} }\nnew C({ a: 1 });\n`,
      decl: "declare class HiddenCtor {",
    },
  ];

  for (const row of ROWS) {
    it(`${row.label}：产物补声明、tsc 自编译通过、与 tscDeclaration 同口径`, () => {
      const dts = dtsOf(row.src);
      expect(dts).toContain(row.decl);
      // 产物自身可编译（tsc：`--noEmit --strict`）
      const self = selfCompile(dts);
      expect(self.ok, self.stderr).toBe(true);
      // tsc 的声明输出同样保留这条局部声明
      const tscDts = tscDeclaration({ "mod.ts": row.src })["mod.d.ts"];
      expect(tscDts, row.label).toContain(row.tscDecl ?? row.decl);
    });
  }

  it("未被引用的私有声明不发射：ambient const / 顶层 class", () => {
    const dts = dtsOf(
      `declare const unusedTag: unique symbol;
class Unused { z = 1 }
export interface T { x: number }
`,
    );
    expect(dts).not.toContain("unusedTag");
    expect(dts).not.toContain("Unused");
    expect(dts).toContain("export interface T { x: number }");
    expect(selfCompile(dts).ok).toBe(true);
  });

  it("链式引用：A 引用 B、B 引用 C ⇒ 三者都补发（不动点）", () => {
    const dts = dtsOf(
      `declare const c: { v: number };
declare const b: { c: typeof c };
export interface A { b: typeof b }
`,
    );
    expect(dts).toContain("declare const b: { c: typeof c };");
    expect(dts).toContain("declare const c: { v: number };");
    expect(selfCompile(dts).ok).toBe(true);
  });

  it("环：两个 interface 互引 ⇒ 闭包终止、产物可编译", () => {
    const dts = dtsOf(
      `export interface A { b: B }
export interface B { a: A }
`,
    );
    expect(dts).toContain("export interface A { b: B }");
    expect(dts).toContain("export interface B { a: A }");
    const self = selfCompile(dts);
    expect(self.ok, self.stderr).toBe(true);
  });

  it("值注解里的 typeof 局部值：值通道在闭包之后发射，也要补 declare const", () => {
    const dts = dtsOf(
      `declare const obj: { a: number };
export const v: typeof obj = obj;
`,
    );
    expect(dts).toContain("declare const obj: { a: number };");
    expect(dts).toContain("export declare const v: typeof obj;");
    const self = selfCompile(dts);
    expect(self.ok, self.stderr).toBe(true);
  });

  it("函数签名里的 typeof 局部值：投影文本入种子后补 declare const", () => {
    const dts = dtsOf(
      `declare const obj: { a: number };
export function g(): typeof obj { return obj; }
g();
`,
    );
    expect(dts).toContain("declare const obj: { a: number };");
    expect(dts).toContain("export declare function g(): typeof obj;");
    const self = selfCompile(dts);
    expect(self.ok, self.stderr).toBe(true);
  });

  it("环：对象包裹的 typeof 互引 ⇒ 各发射一次、闭包终止", () => {
    const dts = dtsOf(
      `declare const a: { next: typeof b };
declare const b: { next: typeof a };
export interface T { a: typeof a }
`,
    );
    expect(dts.match(/declare const a\b/g)?.length).toBe(1);
    expect(dts.match(/declare const b\b/g)?.length).toBe(1);
    const self = selfCompile(dts);
    expect(self.ok, self.stderr).toBe(true);
  });

  it("typeof 引用未导出普通函数：无参 / 带参注解 / 泛型 / async 各补 declare function", () => {
    const src = `function noArgs(): number { return 1; }
function withArgs(a: number, b: string): string { return b + a; }
function generic<T>(x: T): T { return x; }
async function later(): Promise<number> { return 2; }
function unused(): void {}
export interface T {
  a: typeof noArgs;
  b: typeof withArgs;
  c: typeof generic;
  d: typeof later;
}
`;
    const dts = dtsOf(src);
    expect(dts).toContain("declare function noArgs(): number;");
    expect(dts).toContain("declare function withArgs(a: number, b: string): string;");
    expect(dts).toContain("declare function generic<T>(x: T): T;");
    expect(dts).toContain("declare function later(): Promise<number>;");
    // tsc `--declaration`：未被引用的普通函数不带进产物
    expect(dts).not.toContain("declare function unused");
    const self = selfCompile(dts);
    expect(self.ok, self.stderr).toBe(true);
    const tscDts = tscDeclaration({ "mod.ts": src })["mod.d.ts"];
    for (const decl of [
      "declare function noArgs(): number;",
      "declare function withArgs(a: number, b: string): string;",
      "declare function generic<T>(x: T): T;",
      "declare function later(): Promise<number>;",
    ]) {
      expect(tscDts, decl).toContain(decl);
    }
    expect(tscDts).not.toContain("declare function unused");
  });

  it("混合导出语句：未导出绑定逐名合成，不与导出通道重复（TS2300）", () => {
    const dts = dtsOf(
      `declare const a: number, b: string;
export { a };
export interface T { b: typeof b }
`,
    );
    expect(dts).toContain("export declare const a: number;");
    expect(dts).toContain("declare const b: string;");
    expect(dts.match(/declare const a\b/g)?.length).toBe(1);
    const self = selfCompile(dts);
    expect(self.ok, self.stderr).toBe(true);
  });

  it("对照：已导出的 ambient 声明仍走导出通道，产物形态不变", () => {
    const src = `export declare const brand: unique symbol;
export interface UserId { readonly [brand]: "userId"; value: string }
export type MaybeId = UserId | null;
`;
    const dts = dtsOf(src);
    expect(dts).toContain("export declare const brand: unique symbol;");
    expect(dts).not.toMatch(/(?:^|\n)declare const brand\b/);
    expect(selfCompile(dts).ok).toBe(true);
  });
});

describe("内部基类的继承方法在 dts 面可见", () => {
  const SRC = `class Base {
  m() { throw new TypeError("boom"); }
  n() { return 1; }
}
export class Derived extends Base {
  k() { return 2; }
}
`;

  it("非导出基类 Base 的类面带自己的实例方法 m / n", () => {
    const base = dtsModuleSurface(SRC).classes.get("Base");
    expect(base).toBeDefined();
    const names = (base?.instanceMethods ?? []).map((m) => m.name);
    expect(names).toEqual(expect.arrayContaining(["m", "n"]));
  });

  it("产物里 m / n 可见（不再 declare class Base {}）", () => {
    const dts = moduleDts(SRC);
    expect(dts).toMatch(/\bm\(\s*\):/);
    expect(dts).toMatch(/\bn\(\s*\):/);
  });

  it("消费端 d.n() / d.m() 通过 tsc（不再 TS2339）", () => {
    const check = tscNoEmit({
      "mod.d.ts": moduleDts(SRC),
      "use.ts":
        'import { Derived } from "./mod.js";\nconst d = new Derived();\nd.k();\nd.n();\nd.m();\nexport { d };\n',
    });
    expect(check.ok, check.stderr).toBe(true);
  });
});

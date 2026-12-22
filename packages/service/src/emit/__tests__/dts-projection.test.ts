/**
 * 模块套件：dts 投影面（声明形态 × 可编译性 × 负控制）。
 */
import { describe, it, expect } from "vitest";
import { andC, abs, array, constraintToEntryAbs, num, number, objOf, record, shape, string, tuple, type Abs, localNamedExports, str, v, formatAbs } from "@nudojs/core";
import { dtsModuleSurface, projectFunctionDts, projectModuleDts, generateDts, type DtsContractFace } from "../dts-generator.ts";
import { absToDtsTypeText as absToTSType, WELL_KNOWN_SYMBOLS } from "../dts-type.ts";
import { WELL_KNOWN_SYMBOLS as CORE_WELL_KNOWN_SYMBOLS } from "@nudojs/core/internal";
import { classMemberEntryPartsOf, memberKeyText } from "../dts-text.ts";
import { tscDeclaration, tscNoEmit } from "./dts-tsc.ts";
import { analyzeFile } from "@nudojs/service";
import type { AnalysisResult, FunctionAnalysis } from "../../analyzer-types.ts";

/**
 * 模块套件：dts 投影面（声明形态 × 可编译性 × 负控制）。
 *
 * 13 个原 part/entry 的用例按投影面归并：brand/extends/成员/契约可选性/
 * 解构/导出形态/泛型/元数/rest/可解析注解/值导出/namespace。缺陷编号只保留
 * 在 it 标题的 provenance。
 */

// ---------------------------------------------------------------------------
// dts 面不得产出未声明的类型名
// ---------------------------------------------------------------------------
describe("dts 面不得产出未声明的类型名", () => {
/**
 * dts 面不得产出「从未声明的类型名」（用户类 brand）。
 *
 * 改前：`absToTSType(brand("Counter"))` = `Counter` ⇒ 产物里那个类名**从未
 * 声明** ⇒ 消费方 tsc 报 **TS2304**（"Cannot find name 'Counter'"）。
 *
 * 修法（模块面口径）：
 * - **本地声明**的类 ⇒ 保留类名 + `declare class`（既有口径不变）；
 * - **import 进来**的类 ⇒ 保留类名 + 补 `import type { C } from "…";`
 * （族 15 S11 的 zod 白名单口径：「补 import 的类名不能被误杀」——不能把
 * 所有未声明的类型名一律降级）；
 * - **两边都没有**的类名（用户类 brand 来自未声明的名字）⇒ 降级为 `unknown`
 * 并在产物头部留**降级台账**（可诊断）。
 *
 * TS 全局类型名（Date / RegExp / Error / URL …，与 zod 白名单同名单）原样保留。
 * 纯投影面（`absToTSType` 单值投影，无模块面）保持既有口径不变。
 */

const brandOf = (name: string): Abs =>
  abs({ k: "brand", name, shape: objOf({}) }, undefined, undefined, "path");

/** 假 fn（返回位给定） */
function fakeFn(name: string, outAbs: Abs): unknown {
  return { name, cases: [{ name: "c", argAbs: [num()], args: [], abs: outAbs }] };
}

/** 模块面 dts（CLI export --format dts 的产品面路径） */
function moduleDts(source: string, fn: unknown): string {
  const surface = dtsModuleSurface(source);
  const typed = fn as Parameters<typeof projectFunctionDts>[0];
  const projection = projectFunctionDts(typed, undefined, surface);
  return projectModuleDts(surface, [{ fn: typed, projection }]).lines.join("\n");
}

  it("未声明的类 brand：降级为 unknown + 降级台账（改前：TS2304）；import 进来的类：类名保留 + 补 import type（不被误杀）；import 进来的类：产物可编译（消费方能按该类使用）；改前形态确实红（未声明的类型名 ⇒ TS2304）；负控制：本地声明的类不变（Bug 517 口径：声明 + 类名保留）；负控制：TS 全局类型名 brand 逐字不变（与 zod 白名单同名单）；负控制：纯投影面（无模块面）保持既有口径（类名原样）", () => {
  {
    const dts = moduleDts(
      `export function make() { return 1; }\n`,
      fakeFn("make", brandOf("Counter")),
    );
    // 返回位不再是「从未声明的类型名」
    expect(dts).not.toMatch(/:\s*Counter/);
    expect(dts).toMatch(/export declare function make\([^)]*\): unknown;/);
    // 可诊断：台账点名被降级的类名
    expect(dts).toContain("nudo:unresolved-class");
    expect(dts).toContain("Counter");
  }
  {
    const dts = moduleDts(
      `import { Counter } from "./counter.js";\nexport function make() { return 1; }\n`,
      fakeFn("make", brandOf("Counter")),
    );
    expect(dts).toContain('import type { Counter } from "./counter.js";');
    expect(dts).toMatch(/export declare function make\([^)]*\): Counter;/);
    expect(dts).not.toContain("nudo:unresolved-class");
  }
  {
    const dts = moduleDts(
      `import { Counter } from "./counter.js";\nexport function make() { return 1; }\n`,
      fakeFn("make", brandOf("Counter")),
    );
    const check = tscNoEmit({
      "counter.d.ts": `export declare class Counter { v: number; }\n`,
      "lib.d.ts": dts,
      "use.ts": `import { make } from "./lib.js";\nimport { Counter } from "./counter.js";\nexport const c: Counter = make(1);\n`,
    });
    expect(check.ok, check.stderr).toBe(true);
  }
  {
    const before = `export declare function make(x: number): Counter;\n`;
    const check = tscNoEmit({
      "lib.d.ts": before,
      "use.ts": `import { make } from "./lib.js";\nexport const c = make(1);\n`,
    });
    expect(check.ok).toBe(false);
    expect(check.stderr).toContain("TS2304");
  }
  {
    const dts = moduleDts(
      `export class Counter {\n  constructor(v) { this.v = v; }\n}\nexport function make() { return 1; }\n`,
      fakeFn("make", brandOf("Counter")),
    );
    expect(dts).toContain("declare class Counter");
    expect(dts).toMatch(/export declare function make\([^)]*\): Counter;/);
    expect(dts).not.toContain("nudo:unresolved-class");
  }
  {
    const dts = moduleDts(
      `export function make() { return 1; }\n`,
      fakeFn("make", brandOf("Date")),
    );
    expect(dts).toMatch(/export declare function make\([^)]*\): Date;/);
    expect(dts).not.toContain("nudo:unresolved-class");
  }
  {
    expect(absToTSType(brandOf("User"))).toBe("User");
  }
});

});

// ---------------------------------------------------------------------------
// dts 类面保留 extends 与实例字段
// ---------------------------------------------------------------------------
describe("dts 类面保留 extends 与实例字段", () => {
/**
 * 类的 `extends` 在 `.d.ts` 里被整条丢弃（类面扫描只采方法与构造器）
 * ⇒ 产物里 `class B extends A` 变成 `class B`：
 * - `const b: A = new B()` 报 TS2741（缺 A 的成员）；
 * - `b.am()`（继承方法）报 TS2339；
 * - 实例字段（构造器 `this.x = …` / 类属性初始化器）**一个都不声明**
 * ⇒ `b.y` 也是 TS2339。
 *
 * 判据：超类名**可解析**（本地类 / 导入类 / TS 全局构造器）才进 `extends`
 * （否则会造出 TS2304）；实例字段从源码面采集，继承来的字段不重复声明。
 */

function moduleDts(source: string, path = "/test/bug151.ts"): string {
  const result = analyzeFile(path, source);
  const surface = dtsModuleSurface(source);
  const entries = result.functions
    .filter((fn) => fn.cases.length > 0)
    .map((fn) => ({ fn, projection: projectFunctionDts(fn, undefined, surface) }));
  return projectModuleDts(surface, entries).lines.join("\n");
}

  it("`class B extends A` 在产物里带超类；本类字段声明、继承字段不重复；消费方：子类可赋给父类类型；继承方法与字段可访问；类属性初始化器（`count = 3` / `label = \"p\"`）也进实例字段面；负控制：`extends` 一个未声明的名字 ⇒ 不发射 extends（消费方零 TS2304）；负控制：TS 全局构造器名（`extends Error`）照旧放行", () => {
  {
    const dts = moduleDts(`export class A {
  constructor() {
    this.x = 1;
  }
  am() {
    return 1;
  }
}
export class B extends A {
  constructor() {
    super();
    this.y = 2;
  }
  bm() {
    return 2;
  }
}
`);
    expect(dts).toContain("export declare class A {");
    expect(dts).toContain("export declare class B extends A {");
    const bStart = dts.indexOf("export declare class B extends A {");
    const bBody = dts.slice(bStart, dts.indexOf("\n}", bStart));
    // 继承来的字段不在子类里重复声明（语义重复 + 类型面自相矛盾）
    expect(bBody).not.toContain("x: number;");
    expect(bBody).toMatch(/y: number;/);
    expect(dts).toMatch(/am\(/);
    expect(dts).toMatch(/bm\(/);
  }
  {
    const dts = moduleDts(`export class A {
  constructor() {
    this.x = 1;
  }
  am() {
    return 1;
  }
}
export class B extends A {
  constructor() {
    super();
    this.y = "s";
  }
}
`);
    expect(dts).toContain("export declare class B extends A {");
    const check = tscNoEmit({
      "mod.d.ts": dts,
      "use.ts":
        'import { A, B } from "./mod.js";\n' +
        "const b = new B();\n" +
        "const n: number = b.x;\n" +
        "const s: string = b.y;\n" +
        "const r = b.am();\n" +
        "const asA: A = b;\n" +
        "export { n, s, r, asA };\n",
    });
    expect(check.ok, check.stderr).toBe(true);
  }
  {
    const dts = moduleDts(`export class P {
  count = 3;
  label = "p";
  tags = [];
  state = null;
}
`);
    expect(dts).toMatch(/count: number;/);
    expect(dts).toMatch(/label: string;/);
    expect(dts).toMatch(/tags: unknown\[\];/);
    expect(dts).toMatch(/state: null;/);
  }
  {
    const dts = moduleDts(`export class C extends NotDeclaredHere {
  m() {
    return 1;
  }
}
`);
    expect(dts).toContain("export declare class C {");
    expect(dts).not.toContain("extends");
    const check = tscNoEmit({ "mod.d.ts": dts });
    expect(check.ok, check.stderr).toBe(true);
  }
  {
    const dts = moduleDts(`export class MyError extends Error {
  constructor(message) {
    super(message);
    this.name = "MyError";
  }
}
`);
    expect(dts).toContain("export declare class MyError extends Error {");
    const check = tscNoEmit({ "mod.d.ts": dts });
    expect(check.ok, check.stderr).toBe(true);
  }
});

  // ── 负控制：不可解析的超类名不进产物（否则 TS2304）──────────────

});

// ---------------------------------------------------------------------------
// static-only 方法不再多发幻影实例声明
// ---------------------------------------------------------------------------
describe("static-only 方法不再多发幻影实例声明", () => {
/**
 * 缺陷报告分册 05-dts-fidelity —— 类成员面 / 修饰符 / 名义标记 / 索引签名。
 *
 * 覆盖：（static-only 幻影实例方法）、（static 字段 + 访问器）、
 * （abstract 类与成员）、（注解-only 实例字段）、* （TSParameterProperty）、（private / protected）、（#private
 * 名义标记）、（index signature）。
 *
 * 用 CLI 同一条模块面投影链 + 真 tsc --noEmit --strict 校验产物 / 消费端。
 */

function exportFaceFunctions(source: string, result: AnalysisResult): FunctionAnalysis[] {
  const entryNames = localNamedExports(source);
  const onExportFace = (name: string): boolean => {
    if (entryNames.has(name) || name === "default") return true;
    const m = /^([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)$/.exec(name);
    return m !== null && entryNames.has(m[1]!);
  };
  return result.functions.filter((f) => f.cases.length > 0 && onExportFace(f.name));
}

function moduleDts(source: string, path = "/test/bug-report-class.ts"): string {
  const result = analyzeFile(path, source);
  const surface = dtsModuleSurface(source);
  const entries = exportFaceFunctions(source, result).map((fn) => ({
    fn,
    projection: projectFunctionDts(fn, undefined, surface),
  }));
  const values = new Map<string, Abs>();
  for (const [name, info] of result.bindings) values.set(name, info.abs);
  return projectModuleDts(surface, entries, { values }).lines.join("\n");
}

{
  const SRC = `export class C {
  static only(v) { return v; }
}
`;

  it("只声明 static only（没有同名实例方法）；同名 static + instance 同时存在时两者都保留（既有口径不回退）", () => {
  {
    const dts = moduleDts(SRC);
    expect(dts).toContain("static only(");
    expect(dts).not.toMatch(/^  only\(/m);
  }
  {
    const dts = moduleDts(`export class C {
  m() { return 1; }
  static m(y) { return 2; }
}
`);
    expect(dts).toMatch(/^  m\(/m);
    expect(dts).toContain("static m(");
    // 类实例方法返回类型由 的入口兜底派发补全：unknown → number。
    // 本断言的目标是「同名 static / instance 两条声明都在」，类型精度
    // 跟随分析面（与 dts 单元面对齐），不再钉死 unknown。
    expect((dts.match(/^  m\(.*\): (number|unknown);/gm) ?? []).length).toBe(1);
  }
});

}

describe("static 字段与 getter/setter 进产物", () => {
  const SRC = `export class A {
  static count = 0;
  value = 2;
  get double() { return this.value * 2; }
  set double(v) { this.value = v / 2; }
  static { A.count = 5; }
  m() { return 1; }
}
`;

  it("static 字段 / 访问器 / 实例字段都在；消费端读这些成员通过 tsc（改前 TS2339 ×2）", () => {
  {
    const dts = moduleDts(SRC);
    expect(dts).toContain("static count: number;");
    expect(dts).toMatch(/get double\(\):/);
    expect(dts).toMatch(/set double\(v:/);
    expect(dts).toContain("value: number;");
  }
  {
    const check = tscNoEmit({
      "mod.d.ts": moduleDts(SRC),
      "use.ts":
        'import { A } from "./mod.js";\nexport const a = A.count;\nexport const b = new A().double;\nexport const c = new A().value;\n',
    });
    expect(check.ok, check.stderr).toBe(true);
  }
});

  it("getter 进普查后的产物：每个访问器只发一条声明（不发同名方法）；getter 入口的 Case 叠加挂在 get 行；继承的 getter 不在子类里重发；产物过 tsc", () => {
    const SRC2 = `export class A {
  get double() { return 7; }
  set double(v) {}
  static get tag() { return "t"; }
  m() { return 1; }
}
export class B extends A {
  get own() { return "x"; }
}
`;
    const dts = moduleDts(SRC2);
    // 改前（getter 进普查、声明面未收口）：getter 入口被当成零形参方法再发一遍
    // ⇒ `double(): number;` 与 `get double(): number;` 并存 = 重复成员，产物自身
    // 编译不过。
    expect(dts).not.toMatch(/^ {2}double\(/m);
    expect(dts).not.toMatch(/^ {2}tag\(/m);
    expect(dts.match(/get double\(\): number;/g)).toHaveLength(1);
    expect(dts).toContain("set double(v: unknown);");
    expect(dts).toContain("static get tag(): string;");
    // Case 叠加挂在 getter 行上（不是方法行）
    expect(dts).toMatch(/Case: entry@L2 \(\) => 7\n(?:[^\n]*\n)*? {2}get double\(\): number;/);
    expect(dts).toMatch(/Case: entry@L4 \(\) => "t"\n(?:[^\n]*\n)*? {2}static get tag\(\): string;/);
    // 子类：继承的 getter / 静态 getter 由 `extends` 带来，不重发；own getter 带 Case
    const b = dts.slice(dts.indexOf("export declare class B"));
    expect(b).not.toMatch(/double|tag/);
    expect(b).toMatch(/Case: entry@L8 \(\) => "x"\n(?:[^\n]*\n)*? {2}get own\(\): string;/);
    const check = tscNoEmit({
      "mod.d.ts": dts,
      "use.ts":
        'import { A, B } from "./mod.js";\nexport const p: number = new A().double;\nexport const q: string = A.tag;\nexport const r: string = new B().double + new B().own;\n',
    });
    expect(check.ok, check.stderr).toBe(true);
  });

  it("bare return in class method/getter does not crash dts surface scan", () => {
    const SRC = `export class A {
  get x() { return; }
  m() { return; }
}
`;
    const surface = dtsModuleSurface(SRC);
    const cls = surface.classes.get("A");
    expect(cls).toBeDefined();
    expect(cls!.accessors?.find((a) => a.name === "x")?.type).toBe("unknown");
    expect(cls!.instanceMethods.some((m) => m.name === "m")).toBe(true);
  });

  it("分析面：getter 是零实参入口 case，结果 = getter 体的返回值；setter 不产生 case", () => {
    const result = analyzeFile("/test/getter-entry.js", `export class Acct {
  set balance(v) { this.v = v; }
  get balance() { return "not-a-number"; }
}
`);
    const names = result.functions.map((f) => f.name);
    expect(names).toContain("Acct.balance");
    expect(names.filter((n) => n.startsWith("Acct."))).toEqual(["Acct.balance"]);
    const c = result.functions.find((f) => f.name === "Acct.balance")!.cases[0]!;
    expect(c.name).toBe("entry@L3");
    expect(c.argAbs).toEqual([]);
    expect(formatAbs(c.abs)).toBe('"not-a-number"  #exact');
  });

});describe("`#private;` 名义标记", () => {
  const SRC = `export class A { #x = 1; m() { return this.#x; } }
export class B { #y = 2; m() { return this.#y; } }
`;

  it("两个含 # 私有字段的类都带 #private;；A / B 不可结构互赋（改前 exit 0，源码侧 TS2741）", () => {
  {
    const dts = moduleDts(SRC);
    expect((dts.match(/#private;/g) ?? []).length).toBe(2);
    expect(dts).not.toContain("#x");
  }
  {
    const check = tscNoEmit({
      "mod.d.ts": moduleDts(SRC),
      "use.ts":
        'import { A, B } from "./mod.js";\nconst a: A = new B();\nexport const n = a.m();\n',
    });
    expect(check.ok).toBe(false);
  }
});

});});

// ---------------------------------------------------------------------------
// dts 顶层形参吃契约级可选性
// ---------------------------------------------------------------------------
describe("dts 顶层形参吃契约级可选性", () => {
/**
 * 契约的**顶层形参「可选性」**在 dts / zod 面全丢 ⇒ 生成的
 * `.d.ts` **拒绝契约允许的调用**（实测 TS2345）；契约面（权威）却显示
 * `x: number().optional()`。
 *
 * 根因（dts 那半）：顶层形参的「可选」只有**声明级**（带默认值）一个来源，
 * **契约级**（侧车 `fn({ x: number().optional() }, …)`）完全不被读。
 * 契约约束的 `isOptional` 在 `constraintToEntryAbs` 里对标量契约**丢失**
 * （entry Abs 无该信息）⇒ 可选性必须由契约面**显式带过来**。
 *
 * 修法：`DtsContractFace.params[].optional` 新增可选标记（契约面直传
 * `constraint.isOptional`），dts 侧读它渲染 `x?: T`。
 *
 * ⚠️ 越界（不在本分片文件清单内）：CLI 侧
 * `packages/nudojs/src/commands/export.ts` 的 `contractParamsOf` 需补
 * `optional: p.constraint.isOptional === true`；zod 那半
 * （`inputSlots` 装配）归 S6。
 */

const neverAbs = (): Abs =>
  ({ shape: { k: "never" }, conf: "exact" }) as unknown as Abs;

  it("契约声明 optional 的**尾部**形参渲染成 `x?: T`；契约声明 optional 的**中间**形参渲染成 `T | undefined`（TS1016：`?` 不能跟在必填位后）；消费方按契约允许的调用（传 undefined / 省略）不再吃 TS2345；负控制：契约未申报可选的形参仍是必填；负控制：契约覆盖 ⇒ 观测元数不再把契约位标成可选（不裁剪契约义务）", () => {
  {
    const source = `export function act(x, s) { return s; }\n`;
    const result = analyzeFile("/test/s2-copt.js", source);
    const fn = result.functions.find((f) => f.name === "act")!;
    const p = projectFunctionDts(fn, {
      params: [
        { name: "x", abs: num() },
        { name: "s", abs: str(), optional: true },
      ],
    });
    expect(p.lines.join("\n")).toContain(
      "export declare function act(x: number, s?: string)",
    );
  }
  {
    const source = `export function act(x, s) { return s; }\n`;
    const result = analyzeFile("/test/s2-copt-mid.js", source);
    const fn = result.functions.find((f) => f.name === "act")!;
    const p = projectFunctionDts(fn, {
      params: [
        { name: "x", abs: num(), optional: true },
        { name: "s", abs: str() },
      ],
    });
    expect(p.lines.join("\n")).toContain(
      "export declare function act(x: number | undefined, s: string)",
    );
    expect(p.lines.join("\n")).not.toContain("x?: number, s: string");
  }
  {
    const source = `export function act(x, s) { return s; }\n`;
    const result = analyzeFile("/test/s2-copt2.js", source);
    const fn = result.functions.find((f) => f.name === "act")!;
    const p = projectFunctionDts(fn, {
      params: [
        { name: "x", abs: num(), optional: true },
        { name: "s", abs: str() },
      ],
    });
    const check = tscNoEmit({
      "mod.d.ts": p.lines.join("\n") + "\n",
      "use.ts":
        'import { act } from "./mod.js";\nexport const r1 = act(undefined, "hello");\n',
    });
    expect(check.ok, check.stderr).toBe(true);
  }
  {
    const source = `export function act(x, s) { return s; }\n`;
    const result = analyzeFile("/test/s2-copt3.js", source);
    const fn = result.functions.find((f) => f.name === "act")!;
    const p = projectFunctionDts(fn, {
      params: [
        { name: "x", abs: num() },
        { name: "s", abs: str() },
      ],
    });
    expect(p.lines.join("\n")).toContain(
      "export declare function act(x: number, s: string)",
    );
    const check = tscNoEmit({
      "mod.d.ts": p.lines.join("\n") + "\n",
      "use.ts": 'import { act } from "./mod.js";\nexport const r = act(undefined, "hello");\n',
    });
    expect(check.ok).toBe(false);
    expect(check.stderr).toContain("TS2345");
  }
  {
    const fn = {
      name: "addAll",
      loc: { start: { line: 1, column: 0 }, end: { line: 1, column: 0 } },
      paramNames: ["a", "b"],
      cases: [
        { name: "c", argAbs: [num()], abs: neverAbs(), throwsAbs: neverAbs() },
      ],
    } as unknown as Parameters<typeof projectFunctionDts>[0];
    const p = projectFunctionDts(fn, {
      params: [
        { name: "a", abs: num() },
        { name: "b", abs: num() },
      ],
    });
    expect(p.lines.join("\n")).toContain(
      "export declare function addAll(a: number, b: number)",
    );
  }
});

});

// ---------------------------------------------------------------------------
// dts 解构形参吃契约
// ---------------------------------------------------------------------------
describe("dts 解构形参吃契约", () => {
/**
 * **dts 面**对**解构形参**把**整份手写契约丢掉** ⇒ 生成的
 * `.d.ts` 声明 `act(_p0: unknown): number` ⇒ TS 消费方**零类型检查**
 * （错误调用 `tsc` exit 0 静默放行），而同一次导出的 check / zod /
 * standard 三面**都保真**。
 *
 * 根因：dts 生成器把「契约的形参位」与「分析的形参表」**按名字 join**
 * （`contractByParam.get(bare)`）。分析侧的形参名来自
 * `formalParamDisplayNames` —— 对**解构（pattern）形参**返回**求值占位**
 * `_p0`；而契约侧的键是**绑定名**（`a` / `b`）⇒ 两者永不相交 ⇒ 契约
 * Abs 恒为 undefined ⇒ 形参类型回落成 `unknown`。
 *
 * 修法：解构形参的契约**字段级**条目聚合成该形参的**形状**；形参名用
 * **签名展示名**（`{ a, b }`），不再把求值占位 `_p0` 写进公共 API 声明。
 */

const neverAbs = (): Abs =>
  ({ shape: { k: "never" }, conf: "exact" }) as unknown as Abs;

  it("契约的字段级条目聚合成该形参的形状（不再是 unknown）；消费方错误调用不再静默放行（改前 exit 0）；负控制：契约缺该绑定时回落求值占位（不产出不可编译的模式形态）；负控制：具名形参的契约投影不受影响", () => {
  {
    const source = `export function act({ a, b }) { return a + b; }\n`;
    const result = analyzeFile("/test/s2-destr.js", source);
    const fn = result.functions.find((f) => f.name === "act")!;
    const p = projectFunctionDts(fn, {
      params: [
        { name: "a", abs: num() },
        { name: "b", abs: num() },
      ],
    });
    expect(p.lines.join("\n")).toContain(
      "export declare function act({ a, b }: { a: number; b: number })",
    );
    expect(p.lines.join("\n")).not.toContain("_p0");
  }
  {
    const source = `export function act({ a, b }) { return a + b; }\n`;
    const result = analyzeFile("/test/s2-destr2.js", source);
    const fn = result.functions.find((f) => f.name === "act")!;
    const p = projectFunctionDts(fn, {
      params: [
        { name: "a", abs: num() },
        { name: "b", abs: num() },
      ],
    });
    const check = tscNoEmit({
      "mod.d.ts": p.lines.join("\n") + "\n",
      "use.ts": 'import { act } from "./mod.js";\nexport const r = act({ a: "wrong", b: 2 });\n',
    });
    expect(check.ok).toBe(false);
    // 对象字面量内的类型不匹配 ⇒ TS2322（整体不匹配 ⇒ TS2345）
    expect(check.stderr).toMatch(/TS2322|TS2345/);
  }
  {
    const source = `export function act({ a, b }) { return a + b; }\n`;
    const result = analyzeFile("/test/s2-destr3.js", source);
    const fn = result.functions.find((f) => f.name === "act")!;
    const p = projectFunctionDts(fn, {
      // 契约只覆盖 a —— b 无契约证据 ⇒ 模式形态与类型不匹配 ⇒ 回落占位名
      params: [{ name: "a", abs: num() }],
    });
    expect(p.lines.join("\n")).toContain("act(_p0:");
    const check = tscNoEmit({ "mod.d.ts": p.lines.join("\n") + "\n" });
    expect(check.ok, check.stderr).toBe(true);
  }
  {
    const source = `export function act(a, b) { return a + b; }\n`;
    const result = analyzeFile("/test/s2-named.js", source);
    const fn = result.functions.find((f) => f.name === "act")!;
    const p = projectFunctionDts(fn, {
      params: [
        { name: "a", abs: num() },
        { name: "b", abs: num() },
      ],
    });
    expect(p.lines.join("\n")).toContain(
      "export declare function act(a: number, b: number)",
    );
  }
});

});

// ---------------------------------------------------------------------------
// Unicode 导出名原样保留
// ---------------------------------------------------------------------------
describe("Unicode 导出名原样保留", () => {
/**
 * 缺陷报告分册 05-dts-fidelity —— 导出面 / 默认导出 / 再导出 / 顶层类型 / enum。
 *
 * 覆盖：（Unicode 导出名）、（匿名默认类）、* （`export * as ns from`）、（非函数 default 表达式）、* （顶层 export interface / type）、（const enum）、* （再导出字符串名引号）。
 *
 * 用 CLI 同一条模块面投影链（analyzeFile → dtsModuleSurface →
 * projectFunctionDts → projectModuleDts）+ 真 tsc --noEmit --strict 校验产物。
 */

/** CLI export 面筛选（与 packages/nudojs/src/commands/export/dts-face.ts 同口径）。 */
function exportFaceFunctions(source: string, result: AnalysisResult): FunctionAnalysis[] {
  const entryNames = localNamedExports(source);
  const onExportFace = (name: string): boolean => {
    if (entryNames.has(name) || name === "default") return true;
    const m = /^([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)$/.exec(name);
    return m !== null && entryNames.has(m[1]!);
  };
  return result.functions.filter((f) => f.cases.length > 0 && onExportFace(f.name));
}

/** CLI `export --format dts` 的产品面路径（值类型来自分析面 bindings）。 */
function moduleDts(source: string, path = "/test/bug-report-export.ts"): string {
  const result = analyzeFile(path, source);
  const surface = dtsModuleSurface(source);
  const entries = exportFaceFunctions(source, result).map((fn) => ({
    fn,
    projection: projectFunctionDts(fn, undefined, surface),
  }));
  const values = new Map<string, Abs>();
  for (const [name, info] of result.bindings) values.set(name, info.abs);
  return projectModuleDts(surface, entries, { values }).lines.join("\n");
}

{
  const SRC = `export function café(x) { return x; }
export const 日本 = 1;
`;

  it("dts 不再把合法 Unicode 绑定名洗成 ASCII；消费端 `import { café }` 通过 tsc（改前 TS2305）", () => {
  {
    const dts = moduleDts(SRC);
    expect(dts).toContain("export declare function café(");
    expect(dts).not.toContain("caf_");
    expect(dts).toContain("export declare const 日本: 1;");
  }
  {
    const check = tscNoEmit({
      "mod.d.ts": moduleDts(SRC),
      "use.ts": 'import { café, 日本 } from "./mod.js";\nexport const y = café(1);\nexport const z: number = 日本;\n',
    });
    expect(check.ok, check.stderr).toBe(true);
  }
});

}

describe("匿名默认类产出合法 ambient 声明", () => {
  const SRC = `export default class { m() { return 1; } }
`;

  it("不是 `declare class default`（保留字当类名）；产物过 tsc --noEmit --strict（改前 TS1005）", () => {
  {
    const dts = moduleDts(SRC);
    expect(dts).toContain("export default class _default {");
    expect(dts).not.toContain("class default");
    // 补齐类方法入口兜底后返回类型从 unknown 变精确值（此处为
    // number）；本例钉的是匿名默认类的**类名合法性**，不钉返回类型。
    expect(dts).toMatch(/m\(\): [^;]+;/);
  }
  {
    const check = tscNoEmit({ "mod.d.ts": moduleDts(SRC) });
    expect(check.ok, check.stderr).toBe(true);
  }
});

});

describe("`export * as ns from` 发射合法语法", () => {
  const SRC = `export * as ns from "./a.js";
export function anchor(x) { return x; }
`;

  it("用 `export * as ns from`，不是 `export { * as ns } from`；产物过 tsc（改前 TS1003/1005/1128/1434）", () => {
  {
    const dts = moduleDts(SRC);
    expect(dts).toContain('export * as ns from "./a.js";');
    expect(dts).not.toContain("export { * as ns }");
    expect(dts).not.toContain("{ * as");
  }
  {
    const check = tscNoEmit({
      "mod.d.ts": moduleDts(SRC),
      "a.d.ts": "export declare function f(): number;\n",
    });
    expect(check.ok, check.stderr).toBe(true);
  }
});

});

describe("非函数 / 非标识符 default 表达式不消失", () => {
  const SRC = `export default 42;
export function f() { return 1; }
`;

  it("发射 default 值绑定（改前整条消失）；消费端 `import v from` 通过 tsc（改前 TS1192）", () => {
  {
    const dts = moduleDts(SRC);
    // BUG-415：default 通道与具名 const 同挂字面量闸门 ⇒ `42`（tsc 逐字），
    // 不再是拓宽后的 `number`。
    expect(dts).toContain("declare const _default: 42;");
    expect(dts).toContain("export { _default as default };");
  }
  {
    const check = tscNoEmit({
      "mod.d.ts": moduleDts(SRC),
      "use.ts": 'import v from "./mod.js";\nexport const x: number = v;\n',
    });
    expect(check.ok, check.stderr).toBe(true);
  }
});

});

describe("匿名默认导出的合成本地名不与模块里的 `_default` 绑定混淆", () => {
  it("表达式 default：旁边的私有 `_default` 不被发布成 default，产物与没有同名列的模块逐字一致；消费端按对象用通过 tsc", () => {
    const dts = moduleDts(`function _default() { return 1; }
export default { a: 1 };
`);
    const clean = moduleDts(`function helper() { return 1; }
export default { a: 1 };
`);
    expect(dts).toContain("declare const _default: { a: number };");
    expect(dts).toContain("export { _default as default };");
    expect(dts).not.toContain("() => unknown");
    expect(dts).toBe(clean);
    {
      const check = tscNoEmit({
        "mod.d.ts": dts,
        "use.ts": 'import v from "./mod.js";\nexport const x: number = v.a;\n',
      });
      expect(check.ok, check.stderr).toBe(true);
    }
  });

  it("`export default _default`（源码字面）照旧发布函数本身", () => {
    const dts = moduleDts(`function _default() { return 1; }
export default _default;
`);
    expect(dts).toContain("export default function _default(): number;");
    expect(dts).not.toContain("_default_1");
    expect(dts).not.toContain("declare const");
  });

  it("`export { _default }` 与匿名 default 对象并存：值声明的合成名让位（`_default_1`）；产物过 tsc", () => {
    const dts = moduleDts(`function _default() { return 1; }
export { _default };
export default { a: 1 };
`);
    expect(dts).toContain("export declare function _default(): number;");
    expect(dts).toContain("declare const _default_1: { a: number };");
    expect(dts).toContain("export { _default_1 as default };");
    {
      const check = tscNoEmit({
        "mod.d.ts": dts,
        "use.ts": 'import d, { _default } from "./mod.js";\nexport const x: number = d.a + _default();\n',
      });
      expect(check.ok, check.stderr).toBe(true);
    }
  });

  it("匿名 default 类与导出的 `_default` 函数并存：类名让位（`_default_1`）；产物过 tsc", () => {
    const dts = moduleDts(`export function _default() { return 1; }
export default class { m() { return 2; } }
`);
    expect(dts).toContain("export declare function _default(): number;");
    expect(dts).toContain("export default class _default_1 {");
    expect(dts).not.toContain("class _default {");
    {
      const check = tscNoEmit({
        "mod.d.ts": dts,
        "use.ts": 'import C, { _default } from "./mod.js";\nexport const x: number = new C().m() + _default();\n',
      });
      expect(check.ok, check.stderr).toBe(true);
    }
  });
});describe("再导出字符串导出名走 exportNameRepr", () => {
  const SRC = `export { f as "a-b" } from "./a.js";
export function anchor(x) { return x; }
`;

  it("`as \"a-b\"` 不丢引号；产物过 tsc（改前 TS1005×3）", () => {
  {
    const dts = moduleDts(SRC);
    expect(dts).toContain('export { f as "a-b" } from "./a.js";');
    expect(dts).not.toContain("f as a-b");
  }
  {
    const check = tscNoEmit({
      "mod.d.ts": moduleDts(SRC),
      "a.d.ts": "export declare function f(x: unknown): unknown;\n",
      "use.ts": 'import { "a-b" as ab } from "./mod.js";\nexport const z = ab(1);\n',
    });
    expect(check.ok, check.stderr).toBe(true);
  }
});

});
});

// ---------------------------------------------------------------------------
// `extends NS.Base` 不再整条消失
// ---------------------------------------------------------------------------
describe("`extends NS.Base` 不再整条消失", () => {
/**
 * 缺陷报告分册 05-dts-fidelity —— 泛型 / 类型形参 / 形参可省性 / 超类。
 *
 * 覆盖：（namespace 限定超类）、（函数 / 方法级类型形参槽）、
 * （默认值 + 后随 rest 的可省性）、（构造器 / static 默认值）、
 * （导入泛型基类的类型实参）、（类类型形参默认值）。
 *
 * 用 CLI 同一条模块面投影链 + 真 tsc --noEmit --strict 校验产物 / 消费端。
 */

function exportFaceFunctions(source: string, result: AnalysisResult): FunctionAnalysis[] {
  const entryNames = localNamedExports(source);
  const onExportFace = (name: string): boolean => {
    if (entryNames.has(name) || name === "default") return true;
    const m = /^([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)$/.exec(name);
    return m !== null && entryNames.has(m[1]!);
  };
  return result.functions.filter((f) => f.cases.length > 0 && onExportFace(f.name));
}

function moduleDts(source: string, path = "/test/bug-report-generics.ts"): string {
  const result = analyzeFile(path, source);
  const surface = dtsModuleSurface(source);
  const entries = exportFaceFunctions(source, result).map((fn) => ({
    fn,
    projection: projectFunctionDts(fn, undefined, surface),
  }));
  const values = new Map<string, Abs>();
  for (const [name, info] of result.bindings) values.set(name, info.abs);
  return projectModuleDts(surface, entries, { values }).lines.join("\n");
}

{
  const SRC = `import DBase, { Base } from "./base.js";
import * as NS from "./base.js";
export class Sub extends Base { s() { return 3; } }
export class DSub extends DBase { s() { return 4; } }
export class NSub extends NS.Base { s() { return 5; } }
export function anchor(x) { return x; }
`;
  const BASE_DTS = `export declare class Base { b(): unknown; }
export default class DBase { d(): unknown; }
`;

  it("保留 extends NS.Base 并补 import * as NS；消费端能访问继承来的 b()（改前 TS2339）", () => {
  {
    const dts = moduleDts(SRC);
    expect(dts).toContain("export declare class NSub extends NS.Base {");
    expect(dts).toContain('import * as NS from "./base.js";');
    // 同模块的 Identifier / default import 基类照旧保留
    expect(dts).toContain("export declare class Sub extends Base {");
    expect(dts).toContain("export declare class DSub extends DBase {");
  }
  {
    const check = tscNoEmit({
      "mod.d.ts": moduleDts(SRC),
      "base.d.ts": BASE_DTS,
      "use.ts":
        'import { NSub } from "./mod.js";\ndeclare const n: NSub;\nexport const b = n.b();\n',
    });
    expect(check.ok, check.stderr).toBe(true);
  }
});

}describe("后随 rest 的默认形参仍可省", () => {
  const SRC = `export function f(a = 1, ...rest) { return [a, rest]; }
export class C { m(a = 1, ...rest) { return [a, rest]; } }
`;

  it("默认形参渲染成 `a?:`，不是 `a: … | undefined`；消费端 f() / c.m() 通过 tsc（改前 TS2555）", () => {
  {
    const dts = moduleDts(SRC);
    // BUG-193：默认值初始值是类型证据（`a = 1` ⇒ `number`）——旧实现印 unknown
    expect(dts).toContain("f(a?: number, ...rest: unknown[])");
    expect(dts).toContain("m(a?: number, ...rest: unknown[])");
    expect(dts).not.toContain("a: unknown | undefined");
  }
  {
    const check = tscNoEmit({
      "mod.d.ts": moduleDts(SRC),
      "use.ts":
        'import { f, C } from "./mod.js";\nexport const a = f();\nexport const b = f(1);\nexport const c = new C().m();\n',
    });
    expect(check.ok, check.stderr).toBe(true);
  }
});

});

describe("构造器 / static 方法默认值不丢", () => {
  const SRC = `export class C {
  constructor(a = 1) { this.a = a; }
  static make(x = 2) { return new C(); }
  inst(y = 3) { return y; }
}
`;

  it("构造器 / static 形参带 `?`（与实例位一致）；消费端 new C() / C.make() 通过 tsc（改前 TS2554）", () => {
  {
    const dts = moduleDts(SRC);
    // BUG-193：默认值 `a = 1` / `x = 2` / `y = 3` 是类型证据 ⇒ number
    expect(dts).toContain("constructor(a?: number);");
    // BUG-095：无返回注解的 static 方法取分析面签名（此例 `return new C()` ⇒ C）
    expect(dts).toContain("static make(x?: number): C;");
    expect(dts).toContain("inst(y?: number)");
  }
  {
    const check = tscNoEmit({
      "mod.d.ts": moduleDts(SRC),
      "use.ts":
        'import { C } from "./mod.js";\nexport const c = new C();\nexport const d = C.make();\nexport const e = new C().inst();\n',
    });
    expect(check.ok, check.stderr).toBe(true);
  }
});

});});

// ---------------------------------------------------------------------------
// 一个绑定多个导出名，全部进 .d.ts
// ---------------------------------------------------------------------------
describe("一个绑定多个导出名，全部进 .d.ts", () => {
/**
 * 同一个本地绑定**同时**是具名导出与 `default` 导出时，旧实现
 * （`dtsExportNameOf` 只返回一个名字）只发射其中一个 ⇒ 另一个导出名在发布的
 * `.d.ts` 里根本不存在：
 * - default 名缺失 ⇒ 消费方 `import def from "./m.js"` 得到 `{}` ⇒
 * `error TS2349: This expression is not callable`；
 * - 具名缺失 ⇒ `TS2305: has no exported member`。
 *
 * 判据：`.d.ts` 只能引用**它自己声明或导入**的名字；一个本地绑定有几个导出名，
 * 产物就有几条导出 —— 主形态（具名优先）一次，其余逐条 `export { local as … };`。
 */

/** 模块面 dts 投影（CLI `export --format dts` 的产品面路径） */
function moduleDts(source: string, path = "/test/bug189.ts"): string {
  const result = analyzeFile(path, source);
  const surface = dtsModuleSurface(source);
  const names = localNamedExports(source);
  const ontoFace = (name: string): boolean =>
    names.has(name) ||
    name === "default" ||
    /^([A-Za-z_$][\w$]*)\./.test(name);
  const entries = result.functions
    .filter((fn) => fn.cases.length > 0 && ontoFace(fn.name))
    .map((fn) => ({ fn, projection: projectFunctionDts(fn, undefined, surface) }));
  return projectModuleDts(surface, entries).lines.join("\n");
}

  it("`export { foo as default, foo }` ⇒ 具名声明 + default 别名；`export default foo;`（具名函数 + 表达式式 default）⇒ default 可调用；类：具名 + default 双导出 ⇒ 两条导出都在（`new` 不报 TS2351）；负控制：只有 default 一个导出名时保持 `export default function`；负控制：别名导出仍按导出名声明（不额外发射内部名）", () => {
  {
    const dts = moduleDts(`function foo(x) {
  return x + 1;
}
export { foo as default, foo };
`);
    expect(dts).toContain("export declare function foo(");
    expect(dts).toContain("export { foo as default };");
    const check = tscNoEmit({
      "mod.d.ts": dts,
      "use.ts": 'import def, { foo } from "./mod.js";\nconst a = def(1);\nconst b = foo(2);\nexport { a, b };\n',
    });
    expect(check.ok, check.stderr).toBe(true);
  }
  {
    const dts = moduleDts(`function foo(x) {
  return x + 1;
}
export default foo;
`);
    expect(dts).toContain("export default function foo(");
    const check = tscNoEmit({
      "mod.d.ts": dts,
      "use.ts": 'import def from "./mod.js";\nconst a = def(1);\nexport { a };\n',
    });
    expect(check.ok, check.stderr).toBe(true);
  }
  {
    const dts = moduleDts(`class C {
  m() {
    return 1;
  }
}
export { C as default, C };
`);
    expect(dts).toContain("export declare class C {");
    expect(dts).toContain("export { C as default };");
    const check = tscNoEmit({
      "mod.d.ts": dts,
      "use.ts": 'import DefC, { C } from "./mod.js";\nconst a = new DefC().m();\nconst b = new C().m();\nexport { a, b };\n',
    });
    expect(check.ok, check.stderr).toBe(true);
  }
  {
    const dts = moduleDts(`export default function addOne(x) {
  return x + 1;
}
`);
    expect(dts).toContain("export default function addOne(");
    expect(dts).not.toContain("export { addOne as default };");
  }
  {
    const dts = moduleDts(`const internal = (x) => x + 1;
export { internal as publicName };
`);
    expect(dts).toContain("export { internal as publicName };");
    expect(dts).not.toContain("export declare function internal");
  }
});

  // ── 负控制：单导出的形态不该被改写 ──────────────────────────────

});

// ---------------------------------------------------------------------------
// dts 参数表来自声明形参表
// ---------------------------------------------------------------------------
describe("dts 参数表来自声明形参表", () => {
/**
 * dts 参数表按 **case 实参个数**截断 → **契约声明的形参被静默
 * 丢弃**；同一次导出里 check / zod / standard 三面都保留 → **四方交叉矛盾**。
 *
 * 症状（旧口径）：契约声明 2 个形参、只有 1 个 case 实参 ⇒
 * `export declare function addAll(a: number): number;`（`b` 被吞）
 * 而 check 签名面是 `addAll(a: number, b: number) => number`。
 *
 * 根因：dts 参数表的**长度**取自观测到的 case 实参个数（证据驱动），
 * 而不是契约/声明的形参表（义务驱动）⇒ 观测面污染了契约面。
 *
 * 修法：参数表长度取**声明形参表**（case 只贡献类型证据，不得裁剪契约
 * 义务）。
 */

const neverAbs = (): Abs =>
  ({ shape: { k: "never" }, conf: "exact" }) as unknown as Abs;

/** 最小 fn 骨架：单条 case（argAbs 全 any、结果 any） */
function fnOf(
  name: string,
  paramNames: string[],
  cases: FunctionAnalysis["cases"],
): FunctionAnalysis {
  return {
    name,
    loc: { start: { line: 1, column: 0 }, end: { line: 1, column: 0 } },
    paramNames,
    cases,
  } as FunctionAnalysis;
}

  it("契约声明 2 个形参、只有 1 个 case 实参 ⇒ 形参不被丢弃；声明形参比观测元数多 ⇒ 尾部形参保留（无契约时落观测 widen）；真分析面：声明 2 参 + 1 参 case ⇒ 两个形参都在产物里；负控制：契约里多出、形参表对不上的参数名仍不投影（不撒 arity 谎言）", () => {
  {
    const fn = fnOf("addAll", ["a", "b"], [
      { name: "c", argAbs: [num()], abs: neverAbs(), throwsAbs: neverAbs() },
    ]);
    const p = projectFunctionDts(fn, {
      params: [
        { name: "a", abs: num() },
        { name: "b", abs: num() },
      ],
    });
    expect(p.lines.join("\n")).toContain(
      "export declare function addAll(a: number, b: number)",
    );
    expect(p.params.map((x) => x.name)).toEqual(["a", "b"]);
  }
  {
    const fn = fnOf("addAll", ["a", "b"], [
      { name: "c", argAbs: [num()], abs: neverAbs(), throwsAbs: neverAbs() },
    ]);
    const p = projectFunctionDts(fn);
    // 类型词（number / any / unknown）随类型渲染面口径变化（无断言 case 指令
    // 只是见证、不是域声明 ⇒ 产物面取推断域，）——本钉只关心**两个形参
    // 都在产物里**（声明形参表的长度）。
    expect(p.lines.join("\n")).toMatch(
      /export declare function addAll\(a: \w+( \| \w+)?, b\?: (unknown|any)\)/,
    );
  }
  {
    const source = `
/**
 * @nudo:case "c" (1)
 */
export function addAll(a, b) { return a + b; }
`;
    const result = analyzeFile("/test/s2-arity.js", source);
    const fn = result.functions.find((f) => f.name === "addAll")!;
    expect(fn).toBeTruthy();
    const p = projectFunctionDts(fn);
    // 类型词（number / any / unknown）随类型渲染面口径变化（无断言 case 指令
    // 只是见证、不是域声明 ⇒ 产物面取推断域，）——本钉只关心**两个形参
    // 都在产物里**（声明形参表的长度）。
    expect(p.lines.join("\n")).toMatch(
      /export declare function addAll\(a: \w+( \| \w+)?, b\?: (unknown|any)\)/,
    );
  }
  {
    const fn = fnOf("one", ["a"], [
      { name: "c", argAbs: [num()], abs: neverAbs(), throwsAbs: neverAbs() },
    ]);
    const p = projectFunctionDts(fn, {
      params: [
        { name: "a", abs: num() },
        { name: "ghost", abs: num() },
      ],
    });
    expect(p.lines.join("\n")).toContain("one(a: number)");
    expect(p.lines.join("\n")).not.toContain("ghost");
  }
});

});

// ---------------------------------------------------------------------------
// dts 剩余参数
// ---------------------------------------------------------------------------
describe("dts 剩余参数", () => {
/**
 * dts 生成器对**剩余参数（rest parameter）**函数产出**非法
 * TypeScript**（tsc 报 TS2370 / TS1014）。
 *
 * 症状（旧口径）：
 * - `export declare function sum(...xs: number): number;` ⇒ TS2370
 * （剩余参数必须是数组类型）；
 * - `export declare function sum3(...xs: number, arg1: number, arg2: number)`
 * ⇒ TS1014（剩余参数必须最后）+ TS2370。
 *
 * 根因（两处叠加）：
 * - 参数表长度取自**观测到的 case 实参个数**（rest 天然吞掉 N 个实参 ⇒
 * 元数 N > 声明形参数 1 ⇒ 多余槽位被当成普通形参追加在 rest 之后）；
 * - case-widen 路径（paramTypeFromAbs）**漏了**契约路径才有的
 * `isRest → T[]` 提升 ⇒ rest 槽类型是单个实参类型而非数组类型。
 *
 * 修法：参数表长度取**声明形参表**（rest 吞掉全部尾部实参 ⇒ 长度 = 声明
 * 长度，rest 必居末位）；case-widen 路径复用 rest → T[] 提升。
 */

/** rest 形参提升为数组（元素类型词随类型渲染面口径变化） */
const REST_ARRAY_RE = (name: string) =>
  new RegExp(`export declare function ${name}\\(\\.\\.\\.xs: \\w+\\[\\]\\): \\w+;`);
/** 非 rest 形参仍是普通参数 + 尾部可选（类型词随类型渲染面口径变化） */
const NONREST_OPTIONAL_RE =
  /export declare function add\(a: \w+( \| \w+)?, b\?: (unknown|any)\): \w+( \| \w+)?;/;

  it("rest 形参类型提升为数组（TS2370）；rest 吞掉全部尾部实参：参数表不再追加 argN（TS1014）；产物真能过 tsc --noEmit --strict（改前：TS2370 / TS1014）；负控制：非 rest 形参仍是普通参数（不误提升为数组）", () => {
  {
    const source = `
/**
 * @nudo:case "c" (1)
 */
export function sum(...xs) { return xs.length; }
`;
    const dts = generateDts(analyzeFile("/test/s2-rest.js", source));
    // rest 形参提升为**数组**（TS2370 的修法）。元素类型词（number / any）是
    // 类型渲染面的口径：无断言的 case 指令只是见证、不是域声明 ⇒ 产物面取
    // 推断域（）⇒ 元素落到 any。
    expect(dts).toMatch(REST_ARRAY_RE("sum"));
    expect(dts).not.toContain("...xs: number;");
  }
  {
    const source = `
/**
 * @nudo:case "c" (1, 2, 3)
 */
export function sum3(...xs) { return xs.length; }
`;
    const dts = generateDts(analyzeFile("/test/s2-rest3.js", source));
    // 同上（元素类型词见上）
    expect(dts).toMatch(REST_ARRAY_RE("sum3"));
    expect(dts).not.toContain("arg1");
    expect(dts).not.toContain("arg2");
  }
  {
    const source = `
/**
 * @nudo:case "c" (1, 2, 3)
 */
export function sum3(...xs) { return xs.length; }
`;
    const dts = generateDts(analyzeFile("/test/s2-rest-tsc.js", source));
    const check = tscNoEmit({ "mod.d.ts": dts });
    expect(check.ok, check.stderr).toBe(true);
  }
  {
    const source = `
/**
 * @nudo:case "c" (1)
 */
export function add(a, b) { return a + b; }
`;
    const dts = generateDts(analyzeFile("/test/s2-nonrest.js", source));
    // 类型词（unknown / any / number）是类型渲染面的口径（不在本分片职责内）——
    // 本钉只关心**可选性**标记与「没被误提升成数组」。
    expect(dts).toMatch(NONREST_OPTIONAL_RE);
    expect(dts).not.toContain("number[]");
  }
});

});// ---------------------------------------------------------------------------
// 模块级可变容器不投成字面量类型
// ---------------------------------------------------------------------------
describe("模块级可变容器不投成字面量类型", () => {
/**
 * 缺陷报告分册 05-dts-fidelity —— 模块级值绑定 / namespace 成员 / readonly。
 *
 * 覆盖：（对象 / 数组常量不投成冻结字面量类型）、（namespace
 * 成员注解引用的模块私有类型）、（namespace 内 export class 非空体）、
 * （readonly 类字段 / `as const`）。
 *
 * 用 CLI 同一条模块面投影链 + 真 tsc --noEmit --strict 校验产物 / 消费端。
 */

function exportFaceFunctions(source: string, result: AnalysisResult): FunctionAnalysis[] {
  const entryNames = localNamedExports(source);
  const onExportFace = (name: string): boolean => {
    if (entryNames.has(name) || name === "default") return true;
    const m = /^([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)$/.exec(name);
    return m !== null && entryNames.has(m[1]!);
  };
  return result.functions.filter((f) => f.cases.length > 0 && onExportFace(f.name));
}

function moduleDts(source: string, path = "/test/bug-report-values.ts"): string {
  const result = analyzeFile(path, source);
  const surface = dtsModuleSurface(source);
  const entries = exportFaceFunctions(source, result).map((fn) => ({
    fn,
    projection: projectFunctionDts(fn, undefined, surface),
  }));
  const values = new Map<string, Abs>();
  for (const [name, info] of result.bindings) values.set(name, info.abs);
  return projectModuleDts(surface, entries, { values }).lines.join("\n");
}

{
  const SRC = `export let config = { retries: 3, label: "x" };
export const empty = [];
export const nums = [1, 2, 3];
export const scalar = 42;
export const nested = { a: { b: 1 } };
`;

  it("对象槽 / 数组元素 / 元组按基类型投影，标量绑定照旧拓宽；消费端对合法写入不再报 TS2322 / TS2345", () => {
  {
    const dts = moduleDts(SRC);
    expect(dts).toContain("config: { retries: number; label: string }");
    expect(dts).toContain("empty: unknown[];");
    expect(dts).toContain("nums: number[];");
    expect(dts).toContain("scalar: 42;");
    expect(dts).toContain("nested: { a: { b: number } };");
    expect(dts).not.toContain("retries: 3");
  }
  {
    const check = tscNoEmit({
      "mod.d.ts": moduleDts(SRC),
      "use.ts":
        'import { config, empty, nums, scalar } from "./mod.js";\nconfig.retries = 5;\nempty.push(1);\nnums[0] = 9;\nscalar.toFixed(1);\n',
    });
    expect(check.ok, check.stderr).toBe(true);
  }
});

}});

// ---------------------------------------------------------------------------
// ABS-03 契约面类型形参（可达性 + 统一性）
// ---------------------------------------------------------------------------
describe("[abs03] ABS-03 契约面类型形参（可达性 + 统一性）", () => {
/**
 * ABS-03：dts / schema 投影补全。
 *
 * 覆盖：
 * - 契约面类型形参的**可达性**（不发射未被签名引用的变元）与**统一性**
 * （元素域 / 回调入参共享同一变元）——entry-only HOF 夹具；
 * - 契约可读注记（JSDoc `Contract:` 行）只做注记、不改类型面；
 * - 重载集 → TS 调用签名对象（声明序 = TS 解析序）；
 * - schema 数值界（gt/ge/lt/le）生成检查（可表达时），不可表达时诚实省略。
 */

function fnOf(source: string, name: string) {
  const result = analyzeFile("/test/abs03.js", source);
  const fn = result.functions.find((f) => f.name === name);
  if (!fn) throw new Error(`function ${name} not found`);
  return fn;
}

function binderVar(id: string): Abs {
  return abs({ k: "any" }, v(id), undefined, "path");
}

/** processItems 的契约面（与 ABS-01 目标数据形态同构） */
function processItemsContract(): DtsContractFace {
  const elemA = binderVar("bind:a");
  const items = abs({ k: "arr", element: elemA }, v("items"), undefined, "path");
  const transform = abs(
    {
      k: "fn",
      params: ["x"],
      paramTypes: [binderVar("bind:a")],
      returnType: binderVar("bind:b"),
    },
    v("transform"),
    undefined,
    "path",
  );
  const returns = abs({ k: "arr", element: binderVar("bind:b") }, v("return"), undefined, "path");
  return {
    params: [
      { name: "items", abs: items, display: 'array(bind("a", any()))' },
      { name: "transform", abs: transform, display: 'fn({ x: ref("a") }, bind("b", any()))' },
    ],
    return: returns,
    returnDisplay: 'array(ref("b"))',
  };
}

describe("ABS-03 契约面类型形参（可达性 + 统一性）", () => {
  const fn = fnOf(
    `export function processItems(items, transform) { return items.map(transform); }`,
    "processItems",
  );

  it("元素域 / 回调入参共享同一变元；返回位复用回调返回变元（<a, b>）；未被签名引用的变元不发射（ghost 位不产生悬空类型参数）；契约可读注记：Contract: 行存在，且不参与类型面", () => {
  {
    const proj = projectFunctionDts(fn, processItemsContract());
    const decl = proj.lines.join("\n");
    expect(decl).toContain("<a, b>");
    expect(decl).toContain("items: a[]");
    expect(decl).toContain("(x: a) => b");
    expect(decl).toContain(": b[]");
  }
  {
    const contract = processItemsContract();
    contract.params.push({
      name: "ghost",
      abs: binderVar("bind:ghost"),
    });
    const proj = projectFunctionDts(fn, contract);
    const decl = proj.lines.join("\n");
    expect(decl).not.toContain("ghost");
  }
  {
    const proj = projectFunctionDts(fn, processItemsContract());
    const decl = proj.lines.join("\n");
    expect(decl).toContain('Contract: items: array(bind("a", any()))');
    expect(decl).toContain('Contract: return: array(ref("b"))');
    // 注记不改变声明行的类型面
    expect(decl).toContain("(items: a[], transform: (x: a) => b): b[]");
  }
});

});

describe("ABS-03 重载集 → TS 调用签名对象", () => {
  it("逐 arm 发射（声明序）且保留形参↔返回相关性", () => {
    const prim = (type: "string" | "number"): Abs =>
      abs({ k: "prim", type }, undefined, undefined, "exact");
    const overloaded: Abs = abs(
      {
        k: "fn",
        params: ["a0"],
        paramTypes: [abs({ k: "unknown" }, undefined, undefined, "partial")],
        returnType: abs({ k: "unknown" }, undefined, undefined, "partial"),
        overloads: [
          { paramTypes: [prim("string")], returnType: prim("number") },
          { paramTypes: [prim("number")], returnType: prim("string") },
        ],
      },
      undefined,
      undefined,
      "exact",
    );
    const ts = absToTSType(overloaded);
    expect(ts).toBe("{ (a0: string): number; (a0: number): string }");
  });
});

});describe("类成员 / 模块声明的形态覆盖", () => {
  const dtsOf = (src: string): string => {
    const result = analyzeFile("/test/member-forms.ts", src);
    const surface = dtsModuleSurface(src);
    const entries = result.functions
      .filter((fn) => fn.cases.length > 0)
      .map((fn) => ({ fn, projection: projectFunctionDts(fn, undefined, surface) }));
    return projectModuleDts(surface, entries).lines.join("\n");
  };

  it("静态块写入的成员进类体、计算键成员按静态名落地（BUG-083 / BUG-119）", () => {
    const dts = dtsOf(`export class C {
  static base = 1;
  static {
    this.extra = "hi";
  }
  ["a" + "b"]() { return 1; }
  static ["x" + "y"] = 2;
}
`);
    expect(dts).toContain("static extra: string;");
    expect(dts).toContain("ab(): number;");
    expect(dts).toContain("static xy: number;");
  });it("导出实例（本地非导出类）⇒ 补 declare class + 值声明可解析（BUG-054）", () => {
    const src = `class Svc {
  run(x) { return x.length; }
}
export const svc = new Svc();
`;
    const result = analyzeFile("/test/member-forms.ts", src);
    const surface = dtsModuleSurface(src);
    const values = new Map([...result.bindings].map(([n, info]) => [n, info.abs]));
    const entries = result.functions
      .filter((fn) => fn.cases.length > 0)
      .map((fn) => ({ fn, projection: projectFunctionDts(fn, undefined, surface) }));
    const dts = projectModuleDts(surface, entries, { values }).lines.join("\n");
    expect(dts).toContain("declare class Svc {");
    expect(dts).toContain("export declare const svc: Svc;");
  });
});// ---------------------------------------------------------------------------
// 继承来的 static 不得在子类里投影成实例方法
// ---------------------------------------------------------------------------
describe("子类不得把基类的 static 方法发射成实例方法", () => {
/**
 * 分析面把基类方法也登记到导出子类名下（未导出基类的方法也是子类公共面），
 * 但登记名 `` `${sub}.${name}` `` **不带 static 标记** ⇒「仅 static」守卫只
 * 查**该类自己**源码面的 `staticMethods` ⇒ 继承来的 static 落进实例方法
 * 循环：
 *
 * ```ts
 * export declare class A { static v(): number; }
 * export declare class B extends A { v(): number; }   // ← 凭空实例方法
 * ```
 *
 * 消费方 `new B().v()` 类型检查通过、运行期 `undefined is not a function`
 * （`B.v()` 才是真的）。判据：沿 `extends` 链继承来的 static 同样算「仅
 * static」，子类不重复声明（TS 里 `extends` 本身就继承静态面）。
 */
function moduleDts(source: string): string {
  const result = analyzeFile("/test/static-inherit.ts", source);
  const surface = dtsModuleSurface(source);
  const entries = result.functions
    .filter((fn) => fn.cases.length > 0)
    .map((fn) => ({ fn, projection: projectFunctionDts(fn, undefined, surface) }));
  return projectModuleDts(surface, entries).lines.join("\n");
}

function classBody(dts: string, header: string): string {
  const start = dts.indexOf(header);
  if (start < 0) return "";
  const end = dts.indexOf("\n}", start);
  return end < 0 ? dts.slice(start) : dts.slice(start, end);
}

  it("基类 static + 子类空体 ⇒ 子类不声明实例方法；消费方只能走静态面", () => {
    const dts = moduleDts(`export class A {
  static v() {
    return 1;
  }
}
export class B extends A {}
`);
    expect(dts).toContain("static v()");
    const bBody = classBody(dts, "export declare class B extends A {");
    expect(bBody).toContain("export declare class B extends A {}");
    expect(bBody).not.toMatch(/\bv\(\)/);

    // 消费方：`B.v()` 合法（继承的静态面），`new B().v()` 必须被拒
    const ok = tscNoEmit({
      "mod.d.ts": dts,
      "use.ts": 'import { B } from "./mod.js";\nconst n: number = B.v();\nexport { n };\n',
    });
    expect(ok.ok, ok.stderr).toBe(true);
    const bad = tscNoEmit({
      "mod.d.ts": dts,
      "use.ts": 'import { B } from "./mod.js";\nexport const r = new B().v();\n',
    });
    expect(bad.ok).toBe(false);
  });

  it("对照：基类是**实例**方法 ⇒ 子类照样声明实例方法（不回归）", () => {
    const dts = moduleDts(`export class A {
  v() {
    return 1;
  }
}
export class B extends A {}
`);
    expect(classBody(dts, "export declare class B extends A {")).toMatch(/v\(\)/);
  });

  it("对照：子类自己写了同名实例方法（覆盖基类 static）⇒ 仍按实例方法声明", () => {
    const dts = moduleDts(`export class A {
  static v() {
    return 1;
  }
}
export class B extends A {
  v() {
    return 2;
  }
}
`);
    const bBody = classBody(dts, "export declare class B extends A {");
    expect(bBody).toMatch(/\bv\(\)/);
    expect(classBody(dts, "export declare class A {")).toContain("static v()");
  });
});/**
 * 值通道函数值：返回位置上的闭包 / 具名函数引用 / 对象成员函数。
 * Route A 下 TS 类型注解被剥除；夹具用 JS 默认值初始化式提供形参域，返回位
 * 仍只在被调用时由观测落账（工厂函数自己被调用时只创建闭包、不调它，闭包返回
 * 位由函数体试算补齐）。
 *
 * 判据：模块面 dts 可被 `tsc --strict` 编译；消费端按调用面赋值到 number 通过，
 * 仅 `makeAdder("wrong")` 的形参域报 TS2345。
 */
describe("值通道函数值的返回位进 dts（JS 默认值提供形参域）", () => {
  const SRC = `export function makeAdder(n = 0) { return (x = 0) => x + n; }
export function makeAdderAnnot(n = 0) { return (x = 0) => x + n; }
export function makeAdderArrowAnn(n = 0) { return (x = 0) => x + n; }
function inner(x = 0) { return x + 1; }
export function retNamed() { return inner; }
export function retParam(f) { return f; }
export function makeObj(n = 0) { return { add: (x = 0) => x + n }; }
export const adderConst = (n = 0) => (x = 0) => x + n;
export function closureCapture() { let count = 0; return () => { count += 1; return count; }; }
export function retAnonFnExpr() { return function (x = 0) { return x * 2; }; }
`;

  const CONSUMER = `import { makeAdder, makeAdderArrowAnn, retNamed, makeObj, closureCapture, adderConst } from "./lib";
const f = makeAdder(1);
export const n1: number = f(1);
makeAdder("wrong");
const g = makeAdderArrowAnn(1);
export const n2: number = g(1);
const named = retNamed();
export const n3: number = named(1);
const obj = makeObj(1);
export const n4: number = obj.add(1);
const c = closureCapture();
export const n5: number = c();
const ac = adderConst(2);
export const n6: number = ac(3);
`;

  /** nudo 模块面 dts（CLI export --format dts 的产品面投影链） */
  function nudoDts(source: string, path: string): string {
    const result = analyzeFile(path, source);
    const surface = dtsModuleSurface(source);
    const entries = result.functions
      .filter((fn) => !fn.noDeclaration)
      .map((fn) => ({ fn, projection: projectFunctionDts(fn, undefined, surface) }));
    const values = new Map<string, Abs>();
    for (const [name, info] of result.bindings) values.set(name, info.abs);
    return projectModuleDts(surface, entries, { values }).lines.join("\n");
  }

  /**
   * 声明文本 → 顶层声明语句：去 JSDoc、折空白、对象类型折成一行并去成员尾
   * 分号（tsc 多行、nudo 单行，是同一类型）。花括号 / 圆括号里的分号是类型
   * 成员分隔，不是语句结束。
   */
  function statements(dts: string): string[] {
    const text = dts.replace(/\/\*\*[\s\S]*?\*\//g, "").replace(/\s+/g, " ");
    const out: string[] = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === "{" || ch === "(") depth++;
      else if (ch === "}" || ch === ")") depth--;
      else if (ch === ";" && depth === 0) {
        const s = text
          .slice(start, i)
          .trim()
          .replace(/\{\s*/g, "{ ")
          .replace(/;\s*\}/g, " }")
          .replace(/\s*\}/g, " }");
        if (s !== "" && s !== "export {}" && s !== "export { }") out.push(s);
        start = i + 1;
      }
    }
    return out;
  }

  /** 顶层声明语句的名字（`export declare const n` / `declare function inner` / `declare class C`） */
  const declName = (s: string): string => {
    const m = /^(?:export\s+)?(?:declare\s+)?(?:function|const|let|class|enum)\s+([A-Za-z_$][\w$]*)/.exec(s);
    return m?.[1] ?? s;
  };
  const byName = (lines: readonly string[]): Map<string, string> =>
    new Map(lines.map((l) => [declName(l), l]));
  /** `function f(A): R`（含 `declare function`）→ `(A) => R`（tsc 的 `typeof f` 按内联签名发布时的同形文本） */
  const inlineFn = (fnDecl: string): string => {
    const m = /^(?:export\s+)?(?:declare\s+)?function\s+[\w$]+(\(.*?\))(?::\s*(.+))?$/.exec(fnDecl);
    return m === null ? fnDecl : `(${m[1]!.slice(1, -1)})${m[2] ? ` => ${m[2]}` : ""}`;
  };it("消费端 tsc --noEmit --strict 只剩实参类型错的一条（TS2345）", () => {
    const check = tscNoEmit({ "lib.d.ts": nudoDts(SRC, "/test/fn-value-channel.ts"), "use.ts": CONSUMER });
    expect(check.ok).toBe(false);
    const codes = [...check.stderr.matchAll(/error (TS\d+)/g)].map((m) => m[1]);
    expect(codes).toEqual(["TS2345"]);
    expect(check.stderr).toMatch(/use\.ts\(4,\d+\): error TS2345/);
  });
});

/**
 * 入口见证按声明的形参域求值之后的产物面：类方法（构造器声明实参 / 继承 /
 * 无返回）、`Promise.allSettled` 的判别字面量、`export default <本地函数>`。
 * 判据同上：模块面 dts 自身可被 `tsc --strict` 编译，消费端按 tsc 对同一份源码
 * 的判法通过。
 */
describe("入口见证的返回位进 dts（类方法 / allSettled 判别字面量 / default 导出）", () => {
  /**
   * 模块面 dts（与 CLI export --format dts 同一条投影链）：导出面 = 具名导出 +
   * 导出类的成员入口（类方法条目带 `noDeclaration`，但类面的返回位取自它们）。
   */
  function dtsOf(source: string, path: string): string {
    const result = analyzeFile(path, source);
    const surface = dtsModuleSurface(source);
    const entryNames = localNamedExports(source);
    const onExportFace = (name: string): boolean => {
      if (entryNames.has(name) || name === "default") return true;
      const parts = classMemberEntryPartsOf(name);
      return parts !== undefined && entryNames.has(parts.owner);
    };
    const entries = result.functions
      .filter((fn) => fn.cases.length > 0 && onExportFace(fn.name))
      .map((fn) => ({ fn, projection: projectFunctionDts(fn, undefined, surface) }));
    const values = new Map<string, Abs>();
    for (const [name, info] of result.bindings) values.set(name, info.abs);
    return projectModuleDts(surface, entries, { values }).lines.join("\n");
  }
  /** `export declare class N … { … }` 的类体（夹具里的类体不含嵌套花括号） */
  const classBody = (dts: string, name: string): string =>
    new RegExp(`export declare class ${name}\\b[^{]*\\{([^}]*)\\}`).exec(dts)?.[1] ?? "";
  const NO_BANNER = /^\/\/ nudo:/;it("`Promise.allSettled` 结果的 `status` 字面量进 dts；消费方按 status 收窄后读 value / reason", () => {
    const SRC = `export function settled(x = 0) {
  return Promise.allSettled([Promise.resolve(x), Promise.reject(new Error("e"))]);
}
`;
    const dts = dtsOf(SRC, "/test/all-settled-status.ts");
    expect(dts).toContain('Promise<[{ status: "fulfilled"; value: number }, { status: "rejected"; reason: Error }]>;');
    expect(dts).not.toContain("status: string");
    const check = tscNoEmit({
      "lib.d.ts": dts,
      "use.ts":
        'import { settled } from "./lib";\n' +
        "export async function use(): Promise<number> {\n" +
        "  const rs = await settled(1);\n" +
        "  let total = 0;\n" +
        "  for (const r of rs) {\n" +
        '    if (r.status === "fulfilled") total += r.value;\n' +
        "  }\n" +
        "  return total;\n" +
        "}\n",
    });
    expect(check.ok, check.stderr).toBe(true);
  });

  it("`export default <本地函数>` 解析到本地实现：发布函数自己的签名，不再是 unknown", () => {
    const SRC = `const arrow = (x = 0) => x + 1;
export default arrow;
`;
    const dts = dtsOf(SRC, "/test/default-local-arrow.ts");
    // 声明行（JSDoc 与降级台账之外）：发布函数自己的签名——形参与返回位都取本地实现
    const decls = dts
      .replace(/\/\*\*[^]*?\*\//g, "")
      .split("\n")
      .filter((l) => l.trim() !== "" && !NO_BANNER.test(l));
    expect(decls).toEqual(["export default function arrow(x?: number): number;"]);
    const check = tscNoEmit({
      "lib.d.ts": dts,
      "use.ts": 'import arrow from "./lib";\nconst n: number = arrow(1);\nexport { n };\n',
    });
    expect(check.ok, check.stderr).toBe(true);
  });});

// ---------------------------------------------------------------------------
// JS 输入的 dts 类面：子类字段重声明 / 基类提供的槽 / 函数体类表达式 / symbol 方法
// ---------------------------------------------------------------------------
describe("JS 输入 dts 类面：字段重声明、基类提供的槽、函数体类表达式、symbol 方法", () => {
  /**
   * CLI `export --format dts`（nudo 推断通道）的投影链：导出面裁剪（导出名 +
   * 类成员入口拆解）→ 逐函数投影 → 模块面合成（值声明 + 导出面外的本地函数表）。
   */
  function cliDts(source: string, path = "/test/class-face.js"): string {
    const result = analyzeFile(path, source);
    const surface = dtsModuleSurface(source, path);
    const entryNames = new Set(localNamedExports(source));
    const onExportFace = (name: string): boolean => {
      if (entryNames.has(name) || name === "default") return true;
      const parts = classMemberEntryPartsOf(name);
      return parts !== undefined && entryNames.has(parts.owner);
    };
    const entries = result.functions
      .filter((fn) => fn.cases.length > 0 && onExportFace(fn.name))
      .map((fn) => ({ fn, projection: projectFunctionDts(fn, undefined, surface) }));
    const values = new Map<string, Abs>();
    for (const [name, info] of result.bindings) values.set(name, info.abs);
    const localFunctions = new Map<string, FunctionAnalysis>();
    for (const fn of result.functions) {
      if (onExportFace(fn.name) || classMemberEntryPartsOf(fn.name) !== undefined) continue;
      localFunctions.set(fn.name, fn);
    }
    return projectModuleDts(surface, entries, {
      values,
      ...(localFunctions.size > 0 ? { localFunctions } : {}),
    }).lines.join("\n");
  }

  /** 类声明头到类体收尾之前（头 + 成员声明） */
  const classBody = (dts: string, header: string): string => {
    const start = dts.indexOf(header);
    if (start < 0) return "";
    const end = dts.indexOf("\n}", start);
    return end < 0 ? dts.slice(start) : dts.slice(start, end);
  };

  /** `lib.d.ts` + 消费方 `use.ts`（import 自 `./lib`）过 strict 编译：error 级诊断码 */
  const errorCodes = (dts: string, use: string): string[] => {
    const check = tscNoEmit({ "lib.d.ts": dts, "use.ts": use });
    return [...check.stderr.matchAll(/error (TS\d+)/g)].map((m) => m[1]!);
  };

  it("类成员入口拆解认 well-known symbol 槽键：`Bag.@@iterator` 属于导出的 `Bag`", () => {
    const result = analyzeFile(
      "/test/class-face-symbol.js",
      `export class Bag {
  xs = [1, 2];
  [Symbol.iterator]() {
    return this.xs[Symbol.iterator]();
  }
}
`,
    );
    // 方法进函数普查且有入口见证（观测来自方法体）
    const method = result.functions.find((fn) => fn.name === "Bag.@@iterator");
    expect(method?.cases.length ?? 0).toBeGreaterThan(0);
    expect(classMemberEntryPartsOf("Bag.@@iterator")).toEqual({ owner: "Bag", member: "@@iterator" });
    expect(memberKeyText("@@iterator", true)).toBe("[Symbol.iterator]");
    // 名单只有一份事实：入口表定名用的名单与 dts 对象键面的名单逐项相等
    expect([...CORE_WELL_KNOWN_SYMBOLS]).toEqual([...WELL_KNOWN_SYMBOLS]);
  });

  it("well-known symbol 方法进类体：观测返回位落地；`for…of` 消费方可编译", () => {
    const dts = cliDts(`export class Bag {
  xs = [1, 2];
  [Symbol.iterator]() {
    return this.xs[Symbol.iterator]();
  }
}
`);
    expect(classBody(dts, "export declare class Bag {")).toContain(
      "[Symbol.iterator](): IterableIterator<number>;",
    );
    expect(errorCodes(dts, 'import { Bag } from "./lib";\nfor (const x of new Bag()) void x;\n')).toEqual([]);

  });

  it("集合迭代器（Set / Map）经 well-known symbol 方法返回：元素域跟随接收者（不再 unknown）", () => {
    const dts = cliDts(`export class Bags {
  s = new Set([1, 2]);
  m = new Map([["a", 1]]);
  [Symbol.iterator]() { return this.s[Symbol.iterator](); }
}
`);
    expect(classBody(dts, "export declare class Bags {")).toContain(
      "[Symbol.iterator](): IterableIterator<number>;",
    );
    const mapDts = cliDts(`export class MapBag {
  m = new Map([["a", 1]]);
  [Symbol.iterator]() { return this.m[Symbol.iterator](); }
}
`, "/test/class-face-map-symbol.js");
    expect(classBody(mapDts, "export declare class MapBag {")).not.toContain("IterableIterator<unknown>");
  });

  it("well-known symbol 方法键：dispose / asyncDispose 落类体成员名；metadata 文本同源", () => {
    expect(memberKeyText("@@dispose", true)).toBe("[Symbol.dispose]");
    expect(memberKeyText("@@asyncDispose", true)).toBe("[Symbol.asyncDispose]");
    expect(memberKeyText("@@metadata", true)).toBe("[Symbol.metadata]");
    const dts = cliDts(`export class Res {
  [Symbol.dispose]() { return 1; }
  [Symbol.asyncDispose]() { return 2; }
}
`);
    expect(classBody(dts, "export declare class Res {")).toContain("[Symbol.dispose](): number;");
    expect(classBody(dts, "export declare class Res {")).toContain("[Symbol.asyncDispose](): number;");
  });

  it("子类自己声明的同名字段留在子类类体（收窄重声明 / 构造器赋值）；未重声明的子类不声明", () => {
    const dts = cliDts(`export class Base {
  constructor(seed) {
    this.value = seed;
  }
}
export class Narrow extends Base {
  value = 1;
}
export class ByCtor extends Base {
  constructor() {
    super(true);
    this.value = 2;
  }
}
export class Plain extends Base {
  m() {
    return 1;
  }
}
`);
    expect(classBody(dts, "export declare class Narrow extends Base {")).toBe(
      "export declare class Narrow extends Base {\n  value: number;",
    );
    expect(classBody(dts, "export declare class ByCtor extends Base {")).toBe(
      "export declare class ByCtor extends Base {\n  constructor();\n  value: number;",
    );
    const plain = classBody(dts, "export declare class Plain extends Base {");
    expect(plain).toContain("m(): number;");
    expect(plain).not.toMatch(/\bvalue\b/);
    // 消费方：重声明后的类型可见（声明被删 ⇒ 只剩基类的 `unknown` ⇒ TS2322）
    expect(
      errorCodes(
        dts,
        `import { Base, ByCtor, Narrow, Plain } from "./lib";
const n: number = new Narrow(true).value;
const c: number = new ByCtor().value;
const b: Base = new Narrow(true);
const p: Plain = new Plain(true);
export { n, c, b, p };
`,
      ),
    ).toEqual([]);
  });

  it("不兼容的收窄重声明照样保留子类声明：与 tsc 对 JS 的声明同文、同判 TS2416", () => {
    const source = `export class Base {
  value = "s";
}
export class Narrow extends Base {
  value = 1;
}
`;
    const dts = cliDts(source);
    expect(classBody(dts, "export declare class Narrow extends Base {")).toBe(
      "export declare class Narrow extends Base {\n  value: number;",
    );
    const tscDecl = Object.values(tscDeclaration({ "lib.js": source }, { allowJs: true }))[0]!;
    expect(classBody(tscDecl, "export class Narrow extends Base {")).toContain("value: number;");
    expect(errorCodes(dts, "")).toEqual(errorCodes(tscDecl, ""));
  });

  it("Error 子类的类体只声明自己的槽：继承槽由基类声明，`stack` 仍是 `string | undefined`", () => {
    const dts = cliDts(`export class Fail extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}
export function fail() {
  return new Fail("x", "E1");
}
`);
    expect(classBody(dts, "export declare class Fail extends Error {")).toBe(
      "export declare class Fail extends Error {\n  constructor(message: unknown, code: unknown);\n  code: unknown;",
    );
    expect(
      errorCodes(
        dts,
        `import { fail } from "./lib";
const s: string = fail().stack;
export { s };
`,
      ),
    ).toEqual(["TS2322"]);
    expect(
      errorCodes(
        dts,
        `import { fail } from "./lib";
const u: string | undefined = fail().stack;
export { u };
`,
      ),
    ).toEqual([]);
    // 对照：按 `Error` 收窄后读 `stack`，两侧同判
    expect(
      errorCodes(
        dts,
        `import { fail } from "./lib";
const e: Error = fail();
const s: string = e.stack;
export { s };
`,
      ),
    ).toEqual(["TS2322"]);
  });

  it("函数体里的具名类表达式：返回位是构造器类型，类按引用补发为本地声明", () => {
    const dts = cliDts(`export class Base {
  base() {
    return 0;
  }
}
export function Mixin() {
  return class Extra extends Base {
    extra() {
      return 1;
    }
  };
}
export const M = Mixin();
`);
    expect(dts).toContain("export declare function Mixin(): typeof Extra;");
    expect(dts).toContain("declare class Extra extends Base {\n  extra(): number;\n}");
    expect(dts).toContain("export declare const M: typeof Extra;");
    expect(dts).not.toContain("unresolved-class");
    expect(dts).not.toContain("export declare class Extra");
    expect(
      errorCodes(
        dts,
        `import { M, Mixin } from "./lib";
const a: number = new (Mixin())().extra() + new (Mixin())().base();
const b: number = new M().extra();
type Inst = InstanceType<typeof M>;
const i: Inst = new M();
export { a, b, i };
`,
      ),
    ).toEqual([]);
  });

  it("对照：函数体类与模块作用域绑定同名、或同名出现在多个函数体 ⇒ brand 名有歧义，不登记", () => {
    const dts = cliDts(`const Extra = 1;
export function f() {
  return class Extra {
    m() {
      return 1;
    }
  };
}
export function g() {
  return class Twin {
    a() {
      return 1;
    }
  };
}
export function h() {
  return class Twin {
    b() {
      return 1;
    }
  };
}
`);
    for (const name of ["f", "g", "h"]) {
      expect(dts).toContain(`export declare function ${name}(): unknown;`);
    }
    expect(dts).toContain("nudo:unresolved-class Extra, Twin");
    expect(dts).not.toContain("declare class");
  });

  it("返回类值的函数：返回位是 `typeof C`；返回实例的函数照旧是实例类型", () => {
    const dts = cliDts(`export class Extra {
  m() {
    return 1;
  }
}
export function makeE() {
  return new Extra();
}
export function makeV() {
  return Extra;
}
`);
    expect(dts).toContain("export declare function makeE(): Extra;");
    expect(dts).toContain("export declare function makeV(): typeof Extra;");
    expect(
      errorCodes(
        dts,
        `import { makeV } from "./lib";
const y: number = new (makeV())().m();
export { y };
`,
      ),
    ).toEqual([]);
    expect(
      errorCodes(
        dts,
        `import { makeE } from "./lib";
export const x = new (makeE())();
`,
      ),
    ).toEqual(["TS2351"]);
  });
});

// ---------------------------------------------------------------------------
// 函数值的自有成员 → 模块面（CLI `export --format dts` 的投影链）
// ---------------------------------------------------------------------------
describe("导出的函数值带自有成员（expando）", () => {
  /**
   * CLI nudo 推断通道的投影链：导出面裁剪 → 逐函数投影 → 模块面合成（函数声明
   * + 值声明）。`tweakValues` 让调用方改写分析绑定（构造源码写不出的形态）。
   */
  function cliDts(
    source: string,
    path = "/test/fn-expando.ts",
    tweakValues?: (values: Map<string, Abs>) => void,
  ): string {
    const result = analyzeFile(path, source);
    const surface = dtsModuleSurface(source, path);
    const entryNames = new Set(localNamedExports(source));
    const onExportFace = (name: string): boolean => entryNames.has(name) || name === "default";
    const entries = result.functions
      .filter((fn) => fn.cases.length > 0 && onExportFace(fn.name))
      .map((fn) => ({ fn, projection: projectFunctionDts(fn, undefined, surface) }));
    const values = new Map<string, Abs>();
    for (const [name, info] of result.bindings) values.set(name, info.abs);
    tweakValues?.(values);
    return projectModuleDts(surface, entries, { values }).lines.join("\n");
  }

  /** `lib.d.ts` + 消费方 `use.ts`（import 自 `./lib`）过 strict 编译：error 级诊断码 */
  const errorCodes = (dts: string, use: string): string[] => {
    const check = tscNoEmit({ "lib.d.ts": dts, "use.ts": use });
    return [...check.stderr.matchAll(/error (TS\d+)/g)].map((m) => m[1]!);
  };

  /** 函数值 Abs 加一个自有成员槽 */
  const withMember = (f: Abs, key: string, value: Abs): Abs =>
    f.shape.k === "fn" ? { ...f, shape: { ...f.shape, slots: { ...f.shape.slots, [key]: { value } } } } : f;

  it("Object.assign(函数, 对象) 的导出常量发布成 `(签名) & { 成员 }`；成员可读可写", () => {
    const dts = cliDts(
      ['export function base(): number { return 1; }', 'export const fn = Object.assign(base, { tag: "x" });', ""].join(
        "\n",
      ),
    );
    expect(dts).toContain("export declare function base(): number;");
    // 成员槽的字面量与对象槽同口径拓宽（`"x"` → string；tsc 同形：`typeof base & { tag: string }`）
    expect(dts).toContain("export declare const fn: (() => number) & { tag: string };");
    expect(
      errorCodes(
        dts,
        [
          'import { fn } from "./lib";',
          "const t: string = fn.tag;",
          'fn.tag = "y";',
          "const n: number = fn();",
          "export { t, n };",
          "",
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  it("函数声明带自有成员：`declare namespace` 声明合并；Route A 下成员注解被剥除；成员可读可写", () => {
    const SOURCE = [
      "export function base() { return 1; }",
      'base.tag = "x";',
      "base.helper = (x) => String(x);",
      "",
    ].join("\n");
    const dts = cliDts(SOURCE);
    // 声明形态的函数声明本身不带成员 ⇒ 用声明合并落地
    expect(dts).toContain(
      [
        "export declare function base(): number;",
        "export declare namespace base {",
        "  var tag: string;",
        "  var helper: (x: unknown) => unknown;",
        "}",
      ].join("\n"),
    );
    // 赋值成员拓宽（`"x"` → string）；成员可读可写，helper 成员存在可调用
    expect(
      errorCodes(
        dts,
        [
          'import { base } from "./lib";',
          "const t: string = base.tag;",
          'base.tag = "y";',
          "const s: unknown = base.helper(2);",
          "const n: number = base();",
          "export { t, s, n };",
          "",
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  it("别名导出 / 默认导出的函数带自有成员：合并符号跟着导出走", () => {
    const alias = cliDts(
      ['function local(): string { return "l"; }', "local.n = 1;", "export { local as loc };", ""].join("\n"),
    );
    expect(alias).toContain(["declare namespace local {", "  var n: number;", "}"].join("\n"));
    expect(alias).toContain("export { local as loc };");
    expect(errorCodes(alias, 'import { loc } from "./lib";\nconst n: number = loc.n;\nconst s: string = loc();\nexport { n, s };\n')).toEqual([]);

    const dflt = cliDts(["export default function base(): number { return 1; }", 'base.tag = "x";', ""].join("\n"));
    // TS2652：与 namespace 合并的声明不能自带默认导出 ⇒ tsc 同形 `export default base;`
    expect(dflt).toContain(
      [
        "declare function base(): number;",
        "declare namespace base {",
        "  var tag: string;",
        "}",
        "export default base;",
      ].join("\n"),
    );
    expect(dflt).not.toContain("export default function base");
    expect(errorCodes(dflt, 'import base from "./lib";\nconst t: string = base.tag;\nconst n: number = base();\nexport { t, n };\n')).toEqual([]);
  });

  it("函数没有自有成员：不合成 namespace，声明与导出语句原样", () => {
    const plain = cliDts(
      "export function base(): number { return 1; }\nexport function take(f: (x: number) => string) { return f; }\n",
    );
    expect(plain).toBe(
      [
        "/**",
        " * Case: entry@L1 () => 1",
        " * @returns number",
        " */",
        "export declare function base(): number;",
        "/**",
        " * @param f - unknown",
        " * @returns unknown",
        " */",
        "export declare function take(f: unknown): unknown;",
      ].join("\n"),
    );
    // 默认导出的函数声明同理（不改写成 `declare function` + `export default`）
    const anon = cliDts("export default function (): number { return 1; }\n");
    expect(anon).toContain("export default function (): number;");
    expect(anon).not.toContain("namespace");
    const named = cliDts("export default function base(): number { return 1; }\n");
    expect(named).toContain("export default function base(): number;");
    expect(named).not.toContain("namespace");
    expect(named).not.toContain("export default base;");
  });

  it("匿名默认导出的函数值带自有成员：没有可合并的本地名 ⇒ 落台账，不合成 namespace", () => {
    const g = analyzeFile("/test/fn-expando-g.ts", "export function g(): number { return 1; }").bindings.get("g")!.abs;
    const dts = cliDts("export default function (): number { return 1; }\n", "/test/fn-expando.ts", (values) => {
      values.set("default", withMember(g, "tag", str()));
    });
    expect(dts).toContain("export default function (): number;");
    expect(dts).not.toContain("declare namespace default");
    expect(dts).toContain(
      "// nudo:dropped-type-member default — own members of the function value (tag) are not in its declaration form: the anonymous default export has no local name to merge with",
    );
  });

  it("纯 JS barrel：导入绑定的本地再导出只写一条 re-export，消费方可编译", () => {
    const dts = cliDts('import { greet } from "./impl.js";\nexport { greet };\n', "/test/barrel.js");
    expect(dts).toContain('export { greet } from "./impl.js";');
    expect(dts.match(/export \{ greet \} from/g)).toHaveLength(1);
    expect(dts).not.toContain("import type");
    const check = tscNoEmit({
      "impl.d.ts": "export declare function greet(name: string): string;\n",
      "lib.d.ts": dts,
      "use.ts": 'import { greet } from "./lib.js";\nexport const s: string = greet("x");\n',
    });
    expect(check.ok, check.stderr).toBe(true);
  });

  it("方法调用不污染同名顶层导出：o.run() 不产出 run 的伪 case", () => {
    const dts = cliDts(
      'export function run() { return 1; }\nconst o = { run() { return "s"; } };\no.run();\n',
      "/test/run-shadow.js",
    );
    expect(dts).toContain("export declare function run(): number;");
    expect(dts).not.toContain(".run");
    expect(dts).not.toContain("string");
  });

  it("JS 用户符号键与 unique symbol：成员名可按源码名发布，消费方可解析", () => {
    const dts = cliDts(
      'export const tag = Symbol("tag");\nexport const forTag = Symbol.for("x");\nexport const obj = { [tag]: 1, name: "n" };\n',
      "/test/symbol-face.js",
    );
    expect(dts).toContain("export declare const tag: unique symbol;");
    expect(dts).toContain("export declare const forTag: symbol;");
    expect(dts).toContain("export declare const obj: { [tag]: number; name: string };");
    const check = tscNoEmit({
      "lib.d.ts": dts,
      "use.ts": 'import { tag, forTag, obj } from "./lib";\nexport { tag, forTag, obj };\n',
    });
    expect(check.ok, check.stderr).toBe(true);
  });

  it("只有 Symbol.iterator、没有 next 的对象不是自身迭代器", () => {
    const dts = cliDts(
      'export function make() { return { [Symbol.iterator]() { return [1][Symbol.iterator](); } }; }\n',
      "/test/iterable-only.js",
    );
    expect(dts).not.toContain("export declare function make(): IterableIterator");
    const check = tscNoEmit({
      "lib.d.ts": dts,
      "use.ts": 'import { make } from "./lib";\nfor (const x of make()) void x;\n',
    });
    expect(check.ok, check.stderr).toBe(true);
  });

  it("JS 观测到的 Map / Set 元素域发布成泛型实参", () => {
    const dts = cliDts(
      'export function make() { return new Map([["a", 1], ["b", 2]]); }\nexport function set() { return new Set([1, 2]); }\n',
      "/test/collections.js",
    );
    expect(dts).toContain("export declare function make(): Map<string, number>;");
    expect(dts).toContain("export declare function set(): Set<number>;");
    expect(dts).not.toContain("Map<unknown, unknown>");
    expect(dts).not.toContain("Set<unknown>");
    expect(
      errorCodes(
        dts,
        'import { make, set } from "./lib";\nconst m: Map<string, number> = make();\nconst s: Set<number> = set();\nexport { m, s };\n',
      ),
    ).toEqual([]);
  });

  it("契约 record + readonly 投影为 index signature 与 readonly 字段", () => {
    const source = `export function f(x) { return x; }\n`;
    const result = analyzeFile("/test/record-readonly.js", source);
    const fn = result.functions.find((f) => f.name === "f");
    expect(fn).toBeDefined();
    const arg = constraintToEntryAbs(
      andC(
        shape({ n: number().readonly(), opt: number().optional() }),
        record(string(), number()),
      ),
      "x",
    );
    const surface = dtsModuleSurface(source);
    const lines = projectFunctionDts(
      fn!,
      {
        params: [{ name: "x", abs: arg }],
        return: constraintToEntryAbs(number(), "return"),
      },
      surface,
    ).lines;
    const dts = lines.join("\n");
    expect(dts).toContain("readonly n: number");
    expect(dts).toContain("opt?: number");
    expect(dts).toContain("[key: string]: number");
    const check = tscNoEmit({
      "lib.d.ts": lines.join("\n"),
      "use.ts": `import { f } from "./lib.js";\nconst x = f({ n: 1 });\nexport { x };\n`,
    });
    expect(check.ok, check.stderr).toBe(true);
  });

  it("契约 readonly array()/tuple() 投影为 readonly T[] / readonly [...]", () => {
    const source = `export function f(xs) { return xs; }\n`;
    const result = analyzeFile("/test/readonly-arr.js", source);
    const fn = result.functions.find((f) => f.name === "f");
    expect(fn).toBeDefined();
    const arg = constraintToEntryAbs(array(number()).readonly(), "xs");
    const ret = constraintToEntryAbs(tuple([string(), number()]).readonly(), "return");
    const surface = dtsModuleSurface(source);
    const lines = projectFunctionDts(fn!, { params: [{ name: "xs", abs: arg }], return: ret }, surface).lines;
    const dts = lines.join("\n");
    expect(dts).toContain("xs: readonly number[]");
    expect(dts).toContain(": readonly [string, number]");
    const check = tscNoEmit({
      "lib.d.ts": lines.join("\n"),
      "use.ts": `import { f } from "./lib.js";\nconst x = f([1]);\nexport { x };\n`,
    });
    expect(check.ok, check.stderr).toBe(true);
  });

  it("契约 string().startsWith/endsWith 投影为模板字面量类型", () => {
    const source = `export function h(name) { return name; }\n`;
    const result = analyzeFile("/test/pattern-str.js", source);
    const fn = result.functions.find((f) => f.name === "h");
    expect(fn).toBeDefined();
    const surface = dtsModuleSurface(source);
    const arg = constraintToEntryAbs(string().startsWith("on"), "name");
    const ret = constraintToEntryAbs(
      andC(string().startsWith("on"), string().endsWith(".md")),
      "return",
    );
    const lines = projectFunctionDts(fn!, { params: [{ name: "name", abs: arg }], return: ret }, surface).lines;
    const dts = lines.join("\n");
    expect(dts).toContain("name: `on${string}`");
    expect(dts).toContain(": `on${string}` & `${string}.md`");
    const check = tscNoEmit({
      "lib.d.ts": lines.join("\n"),
      "use.ts": `import { h } from "./lib.js";\nconst ok = h("on.md");\nexport { ok };\n`,
    });
    expect(check.ok, check.stderr).toBe(true);
  });

  it("稀疏元组的 hole 在 dts 里是 undefined 位：不泄漏内部标记，与显式 undefined 同形", () => {
    const source = [
      "export function sparseTuple() {",
      "  const a = [1, , 3];",
      "  return a;",
      "}",
      "export function denseTuple() {",
      "  const a = [1, undefined, 3];",
      "  return a;",
      "}",
      "",
    ].join("\n");
    const dts = generateDts(analyzeFile("/test/sparse-tuple.js", source));
    expect(dts).toContain("export declare function sparseTuple(): [number, undefined, number];");
    expect(dts).toContain("export declare function denseTuple(): [number, undefined, number];");
    expect(dts).not.toContain("hole:");
  });
});

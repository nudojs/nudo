/**
 * 模块套件：返回位声明注解的发布口径（与 tsc `--declaration` 同口径）。
 *
 * 返回位有声明注解 ⇒ `.d.ts` **发布声明**；观测只用于对账
 * （`nudo:return-annotation-mismatch` 台账，不改发布类型）。例外只有一类：
 * 注解按原文在产物里立不住 ⇒ dropped 台账 + 回落观测。立不住有两种，判据
 * 都是「注解引用了谁」（core 的结构面引用分析，不是文本扫描）：
 * - 引用了产物里不可解析的类型名（落进产物就是消费端 TS2304）；
 * - 裸引用了带必填类型形参的泛型（`(): Box` 而 `class Box<T>`，TS2314）。
 *
 * 旧实现在「观测有信息就让位观测」之上叠了一串形状白名单（具名 enum / 泛型
 * 实参 / lib 全局纯类型名 / 内建占位 / `readonly` 前缀 / 函数类型 / 字面量 /
 * `| undefined`），逐类放行声明；白名单之外声明与观测冲突时产物跟观测走。
 * 现在只有一条规则，这些形状都只是它的普通实例——本文件逐类钉住。
 */
import { describe, it, expect } from "vitest";
import { join } from "node:path";
import ts from "typescript";
import { str } from "@nudojs/core";
import { dtsModuleSurface, projectFunctionDts, projectModuleDts } from "../dts-generator.ts";
import {
  annotationVerdict,
  declaredTypeParamsOf,
  moduleAnnotationScope,
} from "../dts-annotation-text.ts";
import { defaultLoadModule, resolveModuleFile } from "../../load-module.ts";
import { analyzeFile } from "../../analyzer.ts";
import type { FunctionAnalysis } from "../../analyzer-types.ts";
import { tmpProject } from "../../__tests__/tmp-project.ts";
import { tscDeclaration, tscNoEmit } from "./dts-tsc.ts";

/** 源码级对照的编译选项（`mod.ts` 里的 `./x.js` 要能解析到 `x.ts`）：与 `tscDeclaration` 同一套。 */
const ESM_SOURCE: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  skipLibCheck: true,
};

/** 模块面 dts（CLI `export --format dts` 的产品面路径：模块面 + 逐函数投影）。 */
function moduleDts(
  source: string,
  /** 逐函数的手写契约面（缺省 = 无契约） */
  contractOf?: (fn: FunctionAnalysis) => Parameters<typeof projectFunctionDts>[1],
  /** 为真时连**无 case** 的函数（`@nudo:skip`）一起投影——它们走 rest-args 声明面 */
  includeNoCase = false,
): string {
  const result = analyzeFile("/test/declared-return.ts", source);
  const surface = dtsModuleSurface(source);
  const entries = result.functions
    .filter((fn) => fn.cases.length > 0 || includeNoCase)
    .map((fn) => ({ fn, projection: projectFunctionDts(fn, contractOf?.(fn), surface) }));
  return projectModuleDts(surface, entries).lines.join("\n");
}

/**
 * 多文件夹具的模块面 dts：`mod.ts` 是入口，伴随文件按相对说明符真读得到
 * （导入的泛型有没有必填类型形参，要到被导入模块的声明处看）。
 */
function moduleDtsOfFiles(files: Record<string, string>): string {
  const dir = tmpProject("nudo-declared-return-", files);
  const source = files["mod.ts"]!;
  const filePath = join(dir, "mod.ts");
  const result = analyzeFile(filePath, source);
  const surface = dtsModuleSurface(source, filePath);
  const entries = result.functions
    .filter((fn) => fn.cases.length > 0)
    .map((fn) => ({ fn, projection: projectFunctionDts(fn, undefined, surface) }));
  return projectModuleDts(surface, entries).lines.join("\n");
}

describe("返回位声明注解：有声明 ⇒ 发布声明", () => {
  it("被删白名单的每一类形状都只是这条规则的普通实例：具名 enum；`Box<number>`；`RegExpExecArray`；`Map<string, number>`；`readonly T[]`；函数类型；字面量类型；`| undefined`", () => {
    const dts = moduleDts(
      `export enum Dir { Up, Down }
export function pickDir(): Dir { return Dir.Up; }
pickDir();
export class Box<T> { constructor(v: T) { this.v = v; } }
export function mkBox(): Box<number> { return new Box(1); }
mkBox();
export function execOf(s: string): RegExpExecArray | null { return /a/.exec(s); }
execOf("a");
export function counter(): Map<string, number> { return new Map([["k", 1]]); }
counter();
export function roNames(): readonly string[] { return ["a"]; }
roNames();
export function makeAdder(n: number): (x: number) => number { return (x) => x + n; }
makeAdder(1);
export function label(): "a" | "b" { return "a"; }
label();
export function first(xs: number[]): number { return xs[0]; }
first([1]);
`,
    );
    expect(dts).toContain("export declare function pickDir(): Dir;");
    expect(dts).toContain("export declare function mkBox(): Box<number>;");
    expect(dts).toContain(
      "export declare function execOf(s: string): RegExpExecArray | null;",
    );
    expect(dts).toContain("export declare function counter(): Map<string, number>;");
    expect(dts).toContain("export declare function roNames(): readonly string[];");
    expect(dts).toContain("): (x: number) => number;");
    expect(dts).toContain('export declare function label(): "a" | "b";');
    // BUG-362：抽象下标读的观测带 `| undefined` 臂，声明位必须干净
    expect(dts).toContain("export declare function first(xs: number[]): number;");
    expect(dts).not.toMatch(/export declare function first\([^)]*\): number \| undefined/);
    // 实现都是正确的 ⇒ 一条台账都不该有
    expect(dts).not.toContain("nudo:return-annotation-mismatch");
    expect(dts).not.toContain("nudo:dropped-type-annotation");
  });

  it("观测是声明域的真子集 ⇒ 发布声明、无台账", () => {
    const dts = moduleDts(
      `export function wide(): number | string { return 1; }
wide();
`,
    );
    expect(dts).toContain("export declare function wide(): number | string;");
    expect(dts).not.toContain("return-annotation-mismatch");
  });

  it("注解引用不可解析的类型名 ⇒ dropped 台账 + 回落观测，且不再对账", () => {
    const dts = moduleDts(
      `export function ghost(): Missing { return 1; }
ghost();
`,
    );
    // 不可解析的名字落进产物就是消费端 TS2304——这是「发布声明」的唯一例外
    expect(dts).not.toContain("ghost(): Missing");
    expect(dts).toContain("export declare function ghost(): number;");
    expect(dts).toContain("nudo:dropped-type-annotation ghost: Missing (return type)");
    expect(dts).not.toContain("nudo:return-annotation-mismatch ghost");
  });

  it("手写契约覆盖返回位 ⇒ 契约优先、无 mismatch 台账（对账只在声明 vs 观测之间做）", () => {
    const dts = moduleDts(
      `export function lied(): number { return "a"; }
lied();
`,
      (fn) => (fn.name === "lied" ? { params: [], return: str() } : undefined),
    );
    expect(dts).toContain("export declare function lied(): string;");
    expect(dts).not.toContain("export declare function lied(): number;");
    expect(dts).not.toContain("nudo:return-annotation-mismatch");
    expect(dts).not.toContain("nudo:dropped-type-annotation");
  });

  it("声明引用本声明的类型形参 ⇒ 发布声明、不做 Abs 对账", () => {
    const dts = moduleDts(
      `export function head<T>(xs: T[]): T { return xs[0]; }
head([1]);
`,
    );
    expect(dts).toContain("export declare function head<T>(xs: T[]): T;");
    expect(dts).not.toContain("nudo:return-annotation-mismatch");
    expect(dts).not.toContain("nudo:dropped-type-annotation");
  });

  it("`this` 返回注解照原文发布（链式 API 的子类型保真）", () => {
    const dts = moduleDts(
      `export class Fluent {
  n = 0;
  self(): this { return this; }
}
new Fluent().self();
`,
    );
    expect(dts).toContain("self(): this;");
    expect(dts).not.toContain("self(): Fluent;");
    expect(dts).not.toContain("return-annotation-mismatch");
  });
});

describe("一致性台账只对账基类型域", () => {
  it("声明域是基类型且与观测互不包含 ⇒ 台账照出、声明照发：基类型 vs 基类型", () => {
    const dts = moduleDts(
      `export function lied(): number { return "a"; }
lied();
`,
    );
    expect(dts).toContain("export declare function lied(): number;");
    expect(dts).not.toContain("export declare function lied(): string;");
    expect(dts).toContain("nudo:return-annotation-mismatch lied");
    expect(dts).toContain('declared "number", observed ""a""');
    expect(dts).toContain("published the declared type");
  });

  it("声明域是基类型且与观测互不包含 ⇒ 台账照出、声明照发：`Promise<基类型>` vs `Promise<基类型>`", () => {
    const dts = moduleDts(
      `export async function later(): Promise<number> { return "s"; }
later();
`,
    );
    expect(dts).toContain("later(): Promise<number>;");
    expect(dts).toContain("nudo:return-annotation-mismatch later");
    expect(dts).toContain('declared "Promise<number>", observed "Promise<"s">"');
  });

  it("声明域是基类型且与观测互不包含 ⇒ 台账照出、声明照发：基类型 vs 对象", () => {
    const dts = moduleDts(
      `export function boxed(): number { return { a: 1 }; }
boxed();
`,
    );
    expect(dts).toContain("export declare function boxed(): number;");
    expect(dts).toContain("nudo:return-annotation-mismatch boxed");
    expect(dts).toContain('declared "number", observed "{ a: 1 }"');
  });

  it("声明域落在结构档 ⇒ 不对账（类型文本 → Abs 在这一档有损，宁漏勿错）：内建 brand `Map` / `Set` / `Date` / `RegExp`；嵌在 promise / 字段 / 元组里的 brand；rest 形参函数类型；构造签名；`IterableIterator`；`object` / `{}`", () => {
    const dts = moduleDts(
      `export function counter(): Map<string, number> { return new Map([["k", 1]]); }
counter();
export function tags(): Set<number> { return new Set([1]); }
tags();
export function when(): Date { return new Date(0); }
when();
export function pattern(): RegExp { return /a/g; }
pattern();
export async function asyncMap(): Promise<Map<string, number>> { return new Map([["k", 1]]); }
asyncMap();
export function holder(): { c: Map<string, number> } { return { c: new Map() }; }
holder();
export function pair(): [Map<string, number>, number] { return [new Map(), 1]; }
pair();
export function restFn(): (...xs: number[]) => number { return (...xs) => xs.length; }
restFn();
export function ctor(): new (x: number) => { x: number } { return class { constructor(public x: number) {} }; }
ctor();
export function* iter(): IterableIterator<string> { yield "a"; }
iter().next();
export function asObject(): object { return [1]; }
asObject();
export function emptyT(): {} { return 1; }
emptyT();
`,
    );
    // 声明逐条照发
    expect(dts).toContain("export declare function counter(): Map<string, number>;");
    expect(dts).toContain("export declare function tags(): Set<number>;");
    expect(dts).toContain("export declare function when(): Date;");
    expect(dts).toContain("export declare function pattern(): RegExp;");
    expect(dts).toContain("asyncMap(): Promise<Map<string, number>>;");
    expect(dts).toContain("holder(): { c: Map<string, number> };");
    expect(dts).toContain("pair(): [Map<string, number>, number];");
    expect(dts).toContain("restFn(): (...xs: number[]) => number;");
    expect(dts).toContain("ctor(): new (x: number) => { x: number };");
    expect(dts).toContain("iter(): IterableIterator<string>;");
    expect(dts).toContain("export declare function asObject(): object;");
    expect(dts).toContain("export declare function emptyT(): {};");
    // 实现全部正确 ⇒ 零台账。不加可信域过滤时这些形态全被报成「声明与观测
    // 不一致」（90 个实现正确的夹具里 9 条对账误报，全部是这些形态），甚至出现
    // declared "Date", observed "Date"。
    expect(dts).not.toContain("nudo:return-annotation-mismatch");
  });
});

describe("声明注解在其余发射分支同样优先", () => {
  it("`@nudo:skip` 关掉分析 ⇒ rest-args 声明面的返回位仍从注解签发", () => {
    const dts = moduleDts(
      `/**
 * @nudo:skip
 */
export function skipped(): Map<string, number> { throw new Error("unanalyzed"); }
`,
      undefined,
      true,
    );
    // BUG-079：无调用证据时形参退 rest-args；返回位此前退观测占位
    expect(dts).toContain(
      "export declare function skipped(...args: unknown[]): Map<string, number>;",
    );
    expect(dts).not.toMatch(/Map<unknown, unknown>/);
    expect(dts).not.toContain("nudo:return-annotation-mismatch");
    expect(dts).not.toContain("nudo:dropped-type-annotation");
  });

  it("HOF 分支的符号返回位让位声明", () => {
    const dts = moduleDts(
      `export function makeGreeter(greeting: string): (name: string) => string {
  return (name) => greeting + ", " + name;
}
makeGreeter("hi")("nudo");
`,
    );
    expect(dts).toContain(
      "export declare function makeGreeter(greeting: string): (name: string) => string;",
    );
    expect(dts).not.toContain("nudo:return-annotation-mismatch");
    expect(dts).not.toContain("nudo:dropped-type-annotation");
  });
});

describe("类成员的返回注解", () => {
  it("实例方法与独立函数同口径：声明发布、冲突台账落在方法声明之前；`async` / 生成器方法的声明保真", () => {
    const dts = moduleDts(
      `export class C {
  n = 0;
  bad(): number { return "a"; }
  async later(): Promise<number> { return 1; }
  *gen(): Generator<number> { yield "s"; }
  ok(): string { return "s"; }
}
const c = new C();
c.bad();
c.later();
c.gen().next();
c.ok();
`,
    );
    expect(dts).toContain("bad(): number;");
    expect(dts).toContain("nudo:return-annotation-mismatch C.bad");
    expect(dts).toContain("later(): Promise<number>;");
    expect(dts).toContain("gen(): Generator<number>;");
    expect(dts).toContain("nudo:return-annotation-mismatch C.gen");
    expect(dts).toContain('declared element "number", observed "string"');
    expect(dts).toContain("ok(): string;");
    // 台账在方法声明之前：读产物的人先看到「为什么这里与实现不符」
    const badAt = dts.indexOf("nudo:return-annotation-mismatch C.bad");
    expect(badAt).toBeGreaterThan(-1);
    expect(dts.indexOf("bad(): number;")).toBeGreaterThan(badAt);
    expect(dts).not.toContain("nudo:dropped-type-annotation");
  });

  it("方法注解不可解析 ⇒ dropped 台账 + 观测；契约返回位的方法不被声明改写", () => {
    const dts = moduleDts(
      `export class C {
  ghost(): Nope { return 1; }
  contracted(): number { return "a"; }
}
const c = new C();
c.ghost();
c.contracted();
`,
      (fn) => (fn.name === "C.contracted" ? { params: [], return: str() } : undefined),
    );
    expect(dts).not.toContain("ghost(): Nope");
    expect(dts).toContain("ghost(): number;");
    // dropped 台账与 mismatch 台账用同一个位点名（普查名 `C.ghost`），落在类体内
    expect(dts).toContain("nudo:dropped-type-annotation C.ghost: Nope (return type)");
    expect(dts).not.toContain("nudo:dropped-type-annotation ghost:");
    expect(dts).toContain("contracted(): string;");
    expect(dts).not.toContain("contracted(): number");
    expect(dts).not.toContain("nudo:return-annotation-mismatch");
  });
});

describe("类字段注解不可发布 ⇒ 同一份 dropped 台账（field type）", () => {
  /**
   * 改前：类字段的源码注解经 `safeFieldTypeAnnotation` 静默丢弃（`x: Hidden`
   * 发成 `x: number`，产物里没有任何说明），而同一个类里 `m(): Hidden` 的返回
   * 注解有 `nudo:dropped-type-annotation C.m: Hidden (return type)` 行。现在
   * 字段位走同一判据（`annotationVerdict`）、同一台账：条目挂在字段面上，发射
   * 时落在该字段声明之前。
   */
  const fieldLedger = (site: string, name: string): string =>
    `nudo:dropped-type-annotation ${site}: ${name} (field type) — type not declared in this module (falls back to the observed type)`;

  it("实例字段 / 静态字段 / 构造器参数属性：台账行紧挨字段声明，类型是回落结果", () => {
    const dts = moduleDts(
      `export class C {
  x: Hidden = 1;
  static s: Missing = 2;
  constructor(public p: Nope) {}
  m(): Hidden { return 1; }
}
const c = new C(1);
c.m();
`,
    );
    // 未声明的名字只出现在台账行里（不进任何类型位）
    const mentions = dts.split("\n").filter((l) => /\b(Hidden|Missing|Nope)\b/.test(l));
    expect(mentions.length).toBe(4);
    for (const l of mentions) expect(l).toContain("nudo:dropped-type-annotation");
    expect(dts).toContain("x: number;");
    expect(dts).toContain("static s: number;");
    expect(dts).toContain("p: unknown;");
    // 位点是普查名 `C.x`（与返回位的 `C.m` 同一套命名），行落在类体内、字段声明之前
    for (const [line, decl] of [
      [fieldLedger("C.x", "Hidden"), "x: number;"],
      [fieldLedger("C.s", "Missing"), "static s: number;"],
      [fieldLedger("C.p", "Nope"), "p: unknown;"],
    ] as const) {
      const at = dts.indexOf(line);
      expect(at, line).toBeGreaterThan(-1);
      const declAt = dts.indexOf(decl, at);
      expect(declAt, decl).toBeGreaterThan(at);
      expect(dts.slice(at + line.length, declAt).trim(), "台账行与声明之间只有声明").toBe("");
    }
    // 返回位照旧（同一份台账的既有条目）
    expect(dts).toContain("nudo:dropped-type-annotation C.m: Hidden (return type)");
    expect(dts.match(/nudo:dropped-type-annotation/g)?.length).toBe(4);
  });

  it("裸泛型引用（`class Box<T>` 的字段 `bare: Box`，TS2314）同样落台账", () => {
    const dts = moduleDts(
      `export default class Box<T> {
  v: T;
  bare: Box;
  constructor(v) { this.v = v; this.bare = this; }
}
`,
    );
    expect(dts).toContain("v: T;");
    expect(dts).not.toMatch(/bare: Box;/);
    expect(dts).toContain(
      "nudo:dropped-type-annotation Box.bare: Box (field type) — bare reference to a generic type with required type arguments (falls back to the observed type)",
    );
  });

  it("对照：可发布的字段注解（类型形参 / 导入名 / 内建）原样发布、零台账，产物可编译", () => {
    const dts = moduleDtsOfFiles({
      "base.ts": "export interface Opts { retries: number }\n",
      "mod.ts": `import type { Opts } from "./base.js";
type Local = { a: 1 };
export class C<T> {
  opts: Opts;
  local: Local;
  when: Date;
  generic(x: T) { return x; }
  constructor(opts) { this.opts = opts; }
}
`,
    });
    expect(dts).toContain("opts: Opts;");
    expect(dts).toContain("local: Local;");
    expect(dts).toContain("when: Date;");
    expect(dts).not.toContain("nudo:dropped-type-annotation");
    const check = tscNoEmit({
      "base.d.ts": "export interface Opts { retries: number }\n",
      "mod.d.ts": dts.replace(/^\/\/ nudo-export-module: .*$/m, ""),
    });
    expect(check.ok, check.stderr).toBe(true);
  });

  it("私有字段不进公开面（无回落可言）⇒ 不记账；注解立不住时先登记的观测条目保留并记账", () => {
    const dts = moduleDts(
      `export class C {
  #priv: Nope = 1;
  constructor() { this.late = 1; }
  late: Missing;
}
`,
    );
    expect(dts).toContain("#private;");
    expect(dts).not.toContain("C.#priv");
    expect(dts).toContain("late: number;");
    expect(dts).toContain(fieldLedger("C.late", "Missing"));
    expect(dts.match(/nudo:dropped-type-annotation/g)?.length).toBe(1);
  });
});

describe("注解按原文立不住的另一种：裸泛型引用（TS2314）", () => {
  /** 裸泛型引用的 dropped 台账行（冒号后点名那一个泛型名）。 */
  const bareGenericLedger = (site: string, name: string): string =>
    `nudo:dropped-type-annotation ${site}: ${name} (return type) — bare reference to a generic type with required type arguments (falls back to the observed type)`;

  it("`class Box<T extends string>` 的裸引用 `(): Box`（TS2314）⇒ 不发布原文、回落观测、点名落台账；实参写全的声明照发", () => {
    const dts = moduleDts(
      `export class Box<T extends string> {
  v: T = "x" as T;
}
export function make(): Box {
  return new Box("s");
}
export function makeStr(): Box<string> {
  return new Box<string>("s");
}
makeStr();
`,
    );
    // 裸 `Box` 落进产物就是 TS2314 ⇒ 注解按原文不可发布：不发布，台账点名 `Box`
    expect(dts).toContain("make(): Box<string>;");
    expect(dts).not.toMatch(/make\(\): Box;/);
    expect(dts).toContain(bareGenericLedger("make", "Box"));
    expect(dts).toContain("makeStr(): Box<string>;");
    expect(dts).not.toMatch(/dropped-type-annotation makeStr/);
    expect(dts).not.toContain("nudo:return-annotation-mismatch");
  });

  it("无约束的 `class Pair<A, B>`：裸引用（含嵌在 `Promise<…>` 里的）回落观测，`Pair<number, string>` 照发", () => {
    const dts = moduleDts(
      `export class Pair<A, B> {
  a: A = null as any;
  b: B = null as any;
  constructor(a: A, b: B) {
    this.a = a;
    this.b = b;
  }
}
export function makePair(): Pair { return new Pair(1, "a"); }
makePair();
export function deferred(): Promise<Pair> { return Promise.resolve(new Pair(1, "a")); }
deferred();
export function makeTyped(): Pair<number, string> { return new Pair(1, "a"); }
makeTyped();
`,
    );
    expect(dts).toContain("makePair(): Pair<unknown, unknown>;");
    expect(dts).toContain("deferred(): Promise<Pair<unknown, unknown>>;");
    expect(dts).toContain("makeTyped(): Pair<number, string>;");
    expect(dts).toContain(bareGenericLedger("makePair", "Pair"));
    expect(dts).toContain(bareGenericLedger("deferred", "Pair"));
    expect(dts).not.toMatch(/dropped-type-annotation makeTyped/);
    expect(dts).not.toContain("nudo:return-annotation-mismatch");
  });

  it("形参全带默认值（`class D<T = string>`）⇒ 裸名合法，照原文发布；字符串字面量类型 / `typeof Box` 里的同名不算裸引用", () => {
    const dts = moduleDts(
      `export class Box<T extends string> {
  v: T = "x" as T;
}
export class D<T = string> {
  v: T = "x" as T;
}
export function mk(): D { return new D(); }
mk();
export function tag(): "Box" { return "Box"; }
tag();
export function valueOnly(): typeof Box { return Box; }
valueOnly();
`,
    );
    expect(dts).toContain("export declare function mk(): D;");
    expect(dts).toContain('export declare function tag(): "Box";');
    expect(dts).toContain("export declare function valueOnly(): typeof Box;");
    expect(dts).not.toContain("nudo:dropped-type-annotation");
    expect(dts).not.toContain("nudo:return-annotation-mismatch");
  });

  it("接口 / 类型别名同理：有必填形参的裸引用（`interface G<T>` / `type A<U>`）回落观测，形参全带默认值的裸名照发", () => {
    const dts = moduleDts(
      `interface G<T> { v: T }
type A<U> = { v: U };
interface H<T = string> { v: T }
type P<T extends (x: number) => string> = { v: T };
interface NG { v: number }
export function makeG(): G { return { v: 1 }; }
makeG();
export function makeA(): A { return { v: 2 }; }
makeA();
export function makeH(): H { return { v: "s" }; }
makeH();
// 约束里的箭头（=>）不是默认值 ⇒ P 仍有必填形参
export function makeP(): P { return { v: (x) => String(x) }; }
makeP();
export function makeTyped(): G<number> { return { v: 3 }; }
makeTyped();
export function nonGeneric(): NG { return { v: 5 }; }
nonGeneric();
`,
    );
    expect(dts).toContain("export declare function makeG(): { v: number };");
    expect(dts).not.toContain("makeG(): G;");
    expect(dts).toContain("export declare function makeA(): { v: number };");
    // `P` 是带必填形参的裸泛型引用 ⇒ 注解不采用，回落观测；观测值里的成员函数
    // 值 `{ v: (x) => String(x) }` 按函数体补出返回位（`x` 无注解 ⇒ unknown，
    // `P` 的约束不参与实例化）
    expect(dts).toContain('export declare function makeP(): { v: (x: unknown) => string };');
    // 裸名合法（全部形参带默认值 / 非泛型）⇒ 照原文发布
    expect(dts).toContain("export declare function makeH(): H;");
    expect(dts).toContain("export declare function nonGeneric(): NG;");
    expect(dts).toContain("export declare function makeTyped(): G<number>;");
    expect(dts).toContain(bareGenericLedger("makeG", "G"));
    expect(dts).toContain(bareGenericLedger("makeA", "A"));
    expect(dts).toContain(bareGenericLedger("makeP", "P"));
    expect(dts).not.toMatch(/dropped-type-annotation (makeH|nonGeneric|makeTyped)\b/);
    expect(dts).not.toContain("nudo:return-annotation-mismatch");
  });

  it("类成员与形参位同一条规则：`C.bare(): Box` 的台账位点用普查名，形参 `(b: Box)` 的台账落 `f.b`", () => {
    const dts = moduleDts(
      `export class C {
  bare(): Box { return new Box(1); }
}
export class Box<T> { constructor(public v: T) {} }
export function wrap(b: Box): number { return 1; }
wrap(new Box(1));
const c = new C();
c.bare();
`,
    );
    expect(dts).toContain("bare(): Box<unknown>;");
    expect(dts).toContain(bareGenericLedger("C.bare", "Box"));
    // 形参位没有「(return type)」后缀（与不可解析名的形参台账同形）
    expect(dts).toContain(
      "nudo:dropped-type-annotation wrap.b: Box — bare reference to a generic type with required type arguments (falls back to the observed type)",
    );
    expect(dts).toContain("wrap(b: Box<unknown>): number;");
  });

  it("导入的泛型：有没有必填类型形参到被导入模块的声明处看——`class Box<T>` ⇒ 台账 + 回落观测；`class Box<T = string>` ⇒ 原文发布；两种都与 tsc 的判定一致", () => {
    const files = (box: string): Record<string, string> => ({
      "box.ts": box,
      "mod.ts": `import { Box } from "./box.js";
export function make(): Box { return new Box("s"); }
make();
`,
    });
    const required = files(`export class Box<T> { constructor(public v: T) {} }\n`);
    const dropped = moduleDtsOfFiles(required);
    expect(dropped).toContain("import type { Box } from \"./box.js\";");
    expect(dropped).toContain("export declare function make(): Box<unknown>;");
    expect(dropped).not.toMatch(/make\(\): Box;/);
    expect(dropped).toContain(bareGenericLedger("make", "Box"));
    // 对照 tsc：同一份源码的裸 `Box` 是 TS2314
    expect(tscNoEmit(required, ESM_SOURCE).stderr).toContain("TS2314");

    const optional = files(`export class Box<T = string> { constructor(public v: T) {} }\n`);
    const legal = moduleDtsOfFiles(optional);
    expect(legal).toContain("export declare function make(): Box;");
    expect(legal).not.toContain("nudo:dropped-type-annotation");
    expect(legal).not.toContain("nudo:return-annotation-mismatch");
    // 对照 tsc：全部形参带默认值 ⇒ 裸名合法；产物自身也过 tsc
    expect(tscNoEmit(optional, ESM_SOURCE).ok).toBe(true);
    expect(
      tscNoEmit({
        "box.d.ts": `declare class Box<T = string> { v: T; constructor(v: T); }\nexport { Box };\n`,
        "mod.d.ts": `${legal}\n`,
      }).ok,
    ).toBe(true);
  });

  it("限定名同一条规则：`(): N.Box`（本地 namespace）、`(): M.Triple`（`import * as M`）、`(): M.D.Deep` 的裸引用缺必填实参 ⇒ 台账点名完整路径 + 回落观测；形参全带默认值 / 实参写全 / 非泛型成员照发", () => {
    const files = {
      "dep.ts": `export interface Triple<X> { x: X }
export interface Wid<W = number> { w: W }
export namespace D { export interface Deep<Z> { z: Z } }
`,
      "mod.ts": `namespace N { export interface Box<T> { v: T } }
namespace Q { export interface Def<T = number> { v: T } }
export class Merge<T> { t: T = null as any; }
namespace Merge { export interface Plain { p: 1 } }
import * as M from "./dep.js";
export function g(): N.Box { return { v: 1 }; }
g();
export function k(): M.Triple { return { x: 1 }; }
k();
export function deep(): M.D.Deep { return { z: 1 }; }
deep();
export function wid(): M.Wid { return { w: 1 }; }
wid();
export function withDefault(): Q.Def { return { v: 1 }; }
withDefault();
export function typed(): N.Box<string> { return { v: "s" }; }
typed();
export function merged(): Merge.Plain { return { p: 1 }; }
merged();
export function bareRoot(): Merge { return new Merge(); }
bareRoot();
export function field(b: N.Box): void {}
field({ v: 1 });
`,
    };
    const dts = moduleDtsOfFiles(files);
    // 改前：限定名根本不进「裸引用」事实 ⇒ `N.Box` / `M.Triple` / `M.D.Deep` 按原文
    // 落进产物（消费端 TS2314），台账无行。改后点名完整路径、回落观测。
    expect(dts).toContain(bareGenericLedger("g", "N.Box"));
    expect(dts).toContain("export declare function g(): { v: number };");
    expect(dts).toContain(bareGenericLedger("k", "M.Triple"));
    expect(dts).toContain("export declare function k(): { x: number };");
    expect(dts).toContain(bareGenericLedger("deep", "M.D.Deep"));
    expect(dts).toContain("export declare function deep(): { z: number };");
    // 形参位同一条规则（台账位点 `field.b`，无「(return type)」后缀）
    expect(dts).toContain(
      "nudo:dropped-type-annotation field.b: N.Box — bare reference to a generic type with required type arguments (falls back to the observed type)",
    );
    expect(dts).not.toMatch(/\): (N\.Box|M\.Triple|M\.D\.Deep)\b(?![<\w])/);
    // 形参全带默认值 / 实参写全 / 非泛型的 namespace 成员 ⇒ 照原文发布
    expect(dts).toContain("export declare function wid(): M.Wid;");
    expect(dts).toContain("export declare function withDefault(): Q.Def;");
    expect(dts).toContain("export declare function typed(): N.Box<string>;");
    expect(dts).toContain("export declare function merged(): Merge.Plain;");
    expect(dts).not.toMatch(/dropped-type-annotation (wid|withDefault|typed|merged)\b/);
    // 类与 namespace 的声明合并：`Merge.Plain` 不是裸泛型——根 `Merge<T>` 自己的
    // 形参不连坐；非限定裸引用 `(): Merge` 仍按同一条规则判
    expect(dts).toContain(bareGenericLedger("bareRoot", "Merge"));
    expect(dts).not.toMatch(/bareRoot\(\): Merge;/);
    // 对照 tsc：同一份源码只有三处裸限定名（+ 形参位一处）与一处裸 `Merge` 是 TS2314
    const tsc = tscNoEmit(files, ESM_SOURCE);
    expect(tsc.stderr).toMatch(/error TS2314: Generic type 'Box<T>' requires 1 type argument\(s\)\./);
    expect(tsc.stderr).toMatch(/error TS2314: Generic type 'Triple<X>' requires 1 type argument\(s\)\./);
    expect(tsc.stderr).toMatch(/error TS2314: Generic type 'Deep<Z>' requires 1 type argument\(s\)\./);
    expect(tsc.stderr.match(/error TS\d+/g)).toHaveLength(5);
  });

  it("字段位的限定名走同一条规则：`q: N.Box`（`namespace N { export interface Box<T> }`）落台账（field type）、点名完整路径", () => {
    const dts = moduleDts(
      `namespace N { export interface Box<T> { v: T } }
export default class Holder {
  q: N.Box;
  constructor() { this.q = { v: 1 }; }
}
`,
    );
    expect(dts).not.toMatch(/q: N.Box;/);
    expect(dts).toContain(
      "nudo:dropped-type-annotation Holder.q: N.Box (field type) — bare reference to a generic type with required type arguments (falls back to the observed type)",
    );
  });

  it("读不到的导入（裸包说明符）形参事实不可知 ⇒ 裸引用按原文发布（不猜它缺不缺实参）", () => {
    const dts = moduleDts(
      `import { Box } from "some-pkg";
export function make(): Box { return new Box(1); }
make();
`,
    );
    expect(dts).toContain('import type { Box } from "some-pkg";');
    expect(dts).toContain("export declare function make(): Box;");
    expect(dts).not.toContain("nudo:dropped-type-annotation");
  });

  it("形参有没有默认值按子句的语法结构判：约束 / 默认值里有 `>`、箭头、注释、换行都不误判", () => {
    const source = `interface Tricky<
  // 约束里的字符串带 ">"；默认值是跨行、带注释的函数类型
  T extends "a>b" = "a>b",
  U = (
    // 换行与注释都在默认值里
    x: number,
  ) => number,
> { a: T; b: U }
interface Need<T, U = string> { a: T; b: U }
export function tricky(): Tricky { return { a: "a>b", b: (x) => x }; }
tricky();
export function need(): Need { throw new Error(); }
need();
`;
    const dts = moduleDts(source);
    // 全部形参带默认值 ⇒ 裸名合法，照原文发布
    expect(dts).toContain("export declare function tricky(): Tricky;");
    // `T` 没有默认值（别的形参有也不行）⇒ 裸引用缺必填实参：不发布、点名落台账
    expect(dts).not.toContain("need(): Need;");
    expect(dts).toContain(bareGenericLedger("need", "Need"));
    expect(dts).not.toMatch(/dropped-type-annotation tricky/);
    // 对照 tsc：只有 `need` 那一行报错（要求 1–2 个实参、给了 0 个）
    const tsc = tscNoEmit({ "mod.ts": source }, ESM_SOURCE);
    expect(tsc.stderr).toMatch(
      /mod\.ts\(\d+,\d+\): error TS\d+: Generic type 'Need<T, U>' requires between 1 and 2 type arguments\./,
    );
    expect(tsc.stderr.match(/error TS\d+/g)).toHaveLength(1);
  });
});

describe("导入面的装载器可注入，再导出链到声明模块（dtsModuleSurface opts）", () => {
  /** 路径键控的 loader：命中覆盖表用内存内容（模拟未保存缓冲区编辑），其余读磁盘。 */
  function pathLoader(overrides: Map<string, string>) {
    return (spec: string, fromFile: string): string | undefined => {
      const path = resolveModuleFile(spec, fromFile);
      const hit = path === undefined ? undefined : overrides.get(path);
      return hit !== undefined ? hit : defaultLoadModule(spec, fromFile);
    };
  }

  const surfaceOfFiles = (
    files: Record<string, string>,
    dir: string,
  ): ReturnType<typeof dtsModuleSurface> =>
    dtsModuleSurface(files["mod.ts"]!, join(dir, "mod.ts"));

  it("形参事实跟 loader 的内存内容而不是磁盘（模拟未保存缓冲区编辑）；不带 opts 仍走磁盘", () => {
    const required = `export class Box<T> { v!: T }\n`;
    const optional = `export class Box<T = string> { v!: T }\n`;
    const filesOf = (deep: string): Record<string, string> => ({
      "mod.ts": `import { Box } from "./mid.js";\n`,
      "mid.ts": `export { Box } from "./deep.js";\n`,
      "deep.ts": deep,
    });
    const setup = (deep: string) => {
      const files = filesOf(deep);
      const dir = tmpProject("nudo-surface-loader-", files);
      return { files, dir, deepPath: join(dir, "deep.ts") };
    };

    // 磁盘是有默认值（合法裸名）+ 缓冲区改成必填 ⇒ 判定跟 loader：缺实参不可发布
    const bufferedRequired = setup(optional);
    const withLoader = dtsModuleSurface(
      bufferedRequired.files["mod.ts"]!,
      join(bufferedRequired.dir, "mod.ts"),
      { loadModule: pathLoader(new Map([[bufferedRequired.deepPath, required]])) },
    );
    const scope = moduleAnnotationScope(withLoader);
    expect(declaredTypeParamsOf(withLoader, "Box")?.map((p) => [p.name, p.hasDefault])).toEqual([
      ["T", false],
    ]);
    expect(scope.requiresTypeArgs("Box")).toBe(true);
    expect(annotationVerdict("Box", scope, { pos: "return" })).toEqual({
      ok: false,
      drop: { kind: "bare-generic", name: "Box" },
    });
    // 不带 opts ⇒ 默认 loader 读磁盘：仍是有默认值 ⇒ 裸名按原文发布
    expect(
      moduleAnnotationScope(
        surfaceOfFiles(bufferedRequired.files, bufferedRequired.dir),
      ).requiresTypeArgs("Box"),
    ).toBe(false);

    // 反向：磁盘必填 + 缓冲区改成有默认值 ⇒ 判定同样跟 loader
    const bufferedOptional = setup(required);
    const withLoaderOptional = dtsModuleSurface(
      bufferedOptional.files["mod.ts"]!,
      join(bufferedOptional.dir, "mod.ts"),
      { loadModule: pathLoader(new Map([[bufferedOptional.deepPath, optional]])) },
    );
    expect(declaredTypeParamsOf(withLoaderOptional, "Box")?.map((p) => p.hasDefault)).toEqual([
      true,
    ]);
    expect(moduleAnnotationScope(withLoaderOptional).requiresTypeArgs("Box")).toBe(false);
    expect(
      annotationVerdict("Box", moduleAnnotationScope(withLoaderOptional), { pos: "return" }).ok,
    ).toBe(true);
    expect(
      moduleAnnotationScope(
        surfaceOfFiles(bufferedOptional.files, bufferedOptional.dir),
      ).requiresTypeArgs("Box"),
    ).toBe(true);
  });

  it("`export *` 链与具名再导出都到声明处看形参；本地同名声明优先于星再导出；`export *` 不传递 default", () => {
    const surfaceOf = (files: Record<string, string>) => {
      const dir = tmpProject("nudo-surface-reexport-", files);
      return surfaceOfFiles(files, dir);
    };

    const star = surfaceOf({
      "mod.ts": `import { Box } from "./mid.js";\n`,
      "mid.ts": `export * from "./deep.js";\n`,
      "deep.ts": `export class Box<T> {}\n`,
    });
    expect(declaredTypeParamsOf(star, "Box")?.map((p) => p.name)).toEqual(["T"]);
    expect(moduleAnnotationScope(star).requiresTypeArgs("Box")).toBe(true);

    const renamed = surfaceOf({
      "mod.ts": `import { Box } from "./mid.js";\n`,
      "mid.ts": `export { Inner as Box } from "./deep.js";\n`,
      "deep.ts": `export class Inner<T> {}\n`,
    });
    expect(moduleAnnotationScope(renamed).requiresTypeArgs("Box")).toBe(true);

    // 本地同名声明（非泛型）优先：星再导出里的泛型 Box 不改变本地事实
    const local = surfaceOf({
      "mod.ts": `import { Box } from "./mid.js";\n`,
      "mid.ts": `export class Box { v = 1 }\nexport * from "./deep.js";\n`,
      "deep.ts": `export class Box<T> {}\n`,
    });
    expect(declaredTypeParamsOf(local, "Box")).toBeUndefined();
    expect(moduleAnnotationScope(local).requiresTypeArgs("Box")).toBe(false);

    // `export *` 不传递 default
    const viaDefault = surfaceOf({
      "mod.ts": `import D from "./mid.js";\n`,
      "mid.ts": `export * from "./deep.js";\n`,
      "deep.ts": `export default class D<T> {}\n`,
    });
    expect(declaredTypeParamsOf(viaDefault, "default")).toBeUndefined();

    // 默认导入直连：事实按 `default` 槽解析（匿名默认类的形参同样登记）
    const defaultImport = surfaceOf({
      "mod.ts": `import D from "./deep.js";\n`,
      "deep.ts": `export default class<T> {}\n`,
    });
    expect(declaredTypeParamsOf(defaultImport, "D")?.map((p) => p.name)).toEqual(["T"]);
    expect(moduleAnnotationScope(defaultImport).requiresTypeArgs("D")).toBe(true);
  });

  it("再导出环终止且不抛：`export *` 互指 / `export {}` 互指都返回事实不可知；环里能到达的声明照样解析", () => {
    const surfaceOf = (files: Record<string, string>) => {
      const dir = tmpProject("nudo-surface-cycle-", files);
      return surfaceOfFiles(files, dir);
    };

    const starCycle = surfaceOf({
      "mod.ts": `import { Ghost } from "./a.js";\n`,
      "a.ts": `export * from "./b.js";\n`,
      "b.ts": `export * from "./a.js";\n`,
    });
    expect(() => declaredTypeParamsOf(starCycle, "Ghost")).not.toThrow();
    expect(declaredTypeParamsOf(starCycle, "Ghost")).toBeUndefined();

    // 环没有吃掉同一模块里可到达的声明（b 直接导出 Box）
    const starCycleFacts = surfaceOf({
      "mod.ts": `import { Box } from "./a.js";\n`,
      "a.ts": `export * from "./b.js";\n`,
      "b.ts": `export * from "./a.js";\nexport class Box<T> {}\n`,
    });
    expect(declaredTypeParamsOf(starCycleFacts, "Box")?.map((p) => p.name)).toEqual(["T"]);

    const namedCycle = surfaceOf({
      "mod.ts": `import { X } from "./a.js";\n`,
      "a.ts": `export { X } from "./b.js";\n`,
      "b.ts": `export { X } from "./a.js";\n`,
    });
    expect(() => moduleAnnotationScope(namedCycle).requiresTypeArgs("X")).not.toThrow();
    expect(declaredTypeParamsOf(namedCycle, "X")).toBeUndefined();
  });

  it("链深上限 16：16 跳内到声明处可达，17 层截断为事实不可知（不抛）", () => {
    const chain = (levels: number) => {
      const files: Record<string, string> = { "mod.ts": `import { Box } from "./l1.js";\n` };
      for (let i = 1; i <= levels; i++) {
        files[`l${i}.ts`] =
          i === levels ? `export class Box<T> {}\n` : `export { Box } from "./l${i + 1}.js";\n`;
      }
      const dir = tmpProject("nudo-surface-depth-", files);
      return surfaceOfFiles(files, dir);
    };
    expect(declaredTypeParamsOf(chain(16), "Box")?.map((p) => p.name)).toEqual(["T"]);
    const cut = chain(17);
    expect(declaredTypeParamsOf(cut, "Box")).toBeUndefined();
    expect(moduleAnnotationScope(cut).requiresTypeArgs("Box")).toBe(false);
  });
});

describe("注解引用了谁，由语法结构给", () => {
  it("注解自带的类型形参不是未声明名：`<T>(x: T) => T`、映射类型、条件类型照原文发布，与 tsc `--declaration` 同形", () => {
    const source = `export function makeId(): <T>(x: T) => T { return (x) => x; }
makeId();
export function shallow<T>(t: T): { [K in keyof T]: T[K] } { return { ...t }; }
shallow({ a: 1 });
export function cond<T>(x: T): T extends string ? 1 : 0 { return 1 as never; }
cond(1);
`;
    const dts = moduleDts(source);
    expect(dts).toContain("export declare function makeId(): <T>(x: T) => T;");
    expect(dts).toContain(
      "export declare function shallow<T>(t: T): { [K in keyof T]: T[K] };",
    );
    expect(dts).toContain("export declare function cond<T>(x: T): T extends string ? 1 : 0;");
    expect(dts).not.toContain("nudo:dropped-type-annotation");
    // 对照：tsc 同样原样发布这三条声明，且没有任何诊断
    const tsc = tscDeclaration({ "mod.ts": source })["mod.d.ts"] ?? "";
    expect(tsc).toContain("function makeId(): <T>(x: T) => T;");
    expect(tsc).toContain("[K in keyof T]: T[K];");
    expect(tsc).toContain("T extends string ? 1 : 0;");
    expect(tscNoEmit({ "mod.ts": source }, ESM_SOURCE).ok).toBe(true);
  });

  it("namespace 根是可解析名：`namespace N { export interface T {} }` + `(): N.T` ⇒ 发布并补 namespace 声明；没被引用的 namespace 不补", () => {
    const source = `namespace N { export interface T { x: number } }
namespace Unused { export interface U { y: number } }
export function make(): N.T { return { x: 1 }; }
make();
`;
    const dts = moduleDts(source);
    expect(dts).toContain("export declare function make(): N.T;");
    expect(dts).toContain("declare namespace N {");
    expect(dts).toContain("export interface T { x: number }");
    expect(dts).not.toContain("Unused");
    expect(dts).not.toContain("nudo:dropped-type-annotation");
    // 对照 tsc：同样发布 `N.T` 并带上 namespace 声明
    const tsc = tscDeclaration({ "mod.ts": source })["mod.d.ts"] ?? "";
    expect(tsc).toContain("function make(): N.T;");
    expect(tsc).toContain("declare namespace N {");
    expect(tscNoEmit({ "mod.ts": source }, ESM_SOURCE).ok).toBe(true);
  });

  it("`import * as NS` 的根同理：`(): NS.T` 发布，并补 `import * as NS` 行", () => {
    const nsDts = `export interface T { x: number }\n`;
    const dts = moduleDtsOfFiles({
      "ns.ts": nsDts,
      "mod.ts": `import * as NS from "./ns.js";
export function make(): NS.T { return { x: 1 }; }
make();
`,
    });
    expect(dts).toContain('import * as NS from "./ns.js";');
    expect(dts).toContain("export declare function make(): NS.T;");
    expect(dts).not.toContain("nudo:dropped-type-annotation");
    // 对照 tsc：同形，且产物自身过 tsc（`NS` 在产物里有声明）
    expect(
      tscDeclaration({
        "ns.ts": nsDts,
        "mod.ts": `import * as NS from "./ns.js";\nexport function make(): NS.T { return { x: 1 }; }\n`,
      })["mod.d.ts"],
    ).toContain("function make(): NS.T;");
    expect(tscNoEmit({ "ns.d.ts": nsDts, "mod.d.ts": `${dts}\n` }).ok).toBe(true);
  });
});

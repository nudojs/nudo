/**
 * 注解入口域的回归钉（根因根除台账的仓内落点）。
 *
 * 三个构造的入口 Abs 此前分别退化成 `any`（连带假 `nudo:entry-may-throw`）
 * 或 `never throws TypeError`：
 * - 构造器参数属性带默认值 ⇒ 参数域取默认值的类型；
 * - 构造签名函数类型（`new (x: number) => A`）⇒ `new C(…)` 不是对普通函数 `new`；
 * - 迭代协议注解（`Iterable<T>` / `Iterator<T>` / `AsyncIterable<T>`）⇒ 注解可解析。
 *
 * 后半段是注解折叠层对 TS 合法写法的补齐（对象类型的协议成员与构造签名、
 * 宿主全局类型 / 值、内建品牌、断言），每族同样带一变量对照。
 * 缺陷编号只出现在早期用例 it 标题的 provenance。
 */
import { describe, it, expect, beforeEach } from "vitest";
import { checkSource, resetCheckSourceMemo, pTrue } from "../index.ts";
import {
  buildEntryDomain,
  importedTypesForSource,
  namedTypeNodesForSource,
  namedTypeTextsForSource,
} from "../../internal.ts";
import { formalParamsFromNodes } from "../format/param-surface.ts";
import { formatShape } from "../format/format.ts";
import { parseSource } from "../parse-source.ts";

type Report = ReturnType<typeof checkSource>;

const FILE = "/t/annotation-entry-domain.ts";

/** 某入口上的诊断码（severity 无关，按出现顺序）。 */
const codesOf = (r: Report, fn: string): string[] =>
  r.issues.filter((i) => i.fn === fn).map((i) => i.code);

/** 签名行：`name(p: T, …) => display`（display 已含 `throws X`；与 check 人类面同形的判据文本）。 */
function sigOf(r: Report, name: string): string {
  const s = r.signatures.find((x) => x.name === name);
  if (!s) return `<no signature ${name}>`;
  const params = s.params.map((p, i) => `${p}: ${s.paramTypes?.[i] ?? "?"}`).join(", ");
  return `${s.name}(${params}) => ${s.display}`;
}

beforeEach(() => {
  resetCheckSourceMemo();
});

describe("迭代协议注解的入口域", () => {
  const SRC = `export function sumIter(xs: Iterable<number>): number { let n = 0; for (const x of xs) n += x; return n; }
export function sumIt(xs: Iterator<number>): number { let n = 0; for (const x of xs) n += x; return n; }
export async function sumAsync(xs: AsyncIterable<number>): Promise<number> { let n = 0; for await (const x of xs) n += x; return n; }
`;

  it("BUG-497 `Iterable<T>` / `Iterator<T>` / `AsyncIterable<T>` 形参注解可解析：三个入口零诊断（不再有假 `nudo:entry-may-throw` / `nudo:annotation-unresolved`），形参不再是 any", () => {
    const r = checkSource(FILE, SRC, pTrue);
    expect(r.ok).toBe(true);
    expect(r.issues.map((i) => i.code)).not.toContain("nudo:annotation-unresolved");
    for (const name of ["sumIter", "sumIt", "sumAsync"]) {
      expect(codesOf(r, name), name).not.toContain("nudo:entry-may-throw");
      // 改前：整条注解解析失败 ⇒ 形参退 any
      expect(r.signatures.find((s) => s.name === name)?.paramTypes?.[0], name).not.toBe("any");
    }
  });

  it("BUG-497 一变量对照：未声明的泛型注解（`Foo<T>`）仍然解析失败——形参退 any，并上屏 `nudo:annotation-unresolved` 与 `nudo:entry-may-throw`", () => {
    const r = checkSource(
      FILE,
      "export function sumFoo(xs: Foo<number>): number { let n = 0; for (const x of xs) n += x; return n; }\n",
      pTrue,
    );
    expect(r.ok).toBe(false);
    expect(r.issues.map((i) => i.code)).toContain("nudo:annotation-unresolved");
    expect(codesOf(r, "sumFoo")).toEqual(["nudo:entry-may-throw"]);
    expect(sigOf(r, "sumFoo")).toBe("sumFoo(xs: any) => number | string throws TypeError");
  });
});

describe("构造器参数属性的默认值域", () => {
  const SRC = `export class WithDefault {
  constructor(public z = 1) {}
  inc(): number { return this.z + 1; }
}
`;

  it("BUG-435 `constructor(public z = 1)`：类入口签名 `WithDefault(z: number)`（不是 any），零诊断；`inc() => number` 不记 may-throw", () => {
    const r = checkSource(FILE, SRC, pTrue);
    expect(r.ok).toBe(true);
    expect(r.issues).toEqual([]);
    expect(sigOf(r, "WithDefault")).toBe("WithDefault(z: number) => WithDefault");
    expect(sigOf(r, "WithDefault.inc")).toBe("WithDefault.inc() => number");
  });

  it("BUG-435 一变量对照：`constructor(public z)`（无默认值无注解）的参数域仍是 any；`constructor(public z: number = 1)` 与默认值口径同宽", () => {
    const bare = checkSource(FILE, "export class NoDefault {\n  constructor(public z) {}\n}\n", pTrue);
    expect(sigOf(bare, "NoDefault")).toBe("NoDefault(z: any) => NoDefault");

    const annotated = checkSource(FILE, "export class AnnDefault {\n  constructor(public z: number = 1) {}\n}\n", pTrue);
    expect(sigOf(annotated, "AnnDefault")).toBe("AnnDefault(z: number) => AnnDefault");
  });
});

describe("构造签名函数类型的入口域", () => {
  const SRC = `export interface A { a: number }
export type Ctor = new (x: number) => A;
export function viaNew(C: new (x: number) => A): number { return new C(1).a; }
export function viaAlias(C: Ctor): number { return new C(2).a; }
export function viaCallAsNew(C: (x: number) => A): number { return new C(1).a; }
`;

  it("BUG-423 `new (x: number) => A` 形参：`new C(1).a` 不记 may-throw，入口签名 `=> number`（不再 `never throws TypeError`）；同文件别名 `type Ctor = new (x: number) => A` 同口径", () => {
    const r = checkSource(FILE, SRC, pTrue);
    expect(sigOf(r, "viaNew")).toBe("viaNew(C: (number) => { a: number }) => number");
    expect(sigOf(r, "viaAlias")).toBe("viaAlias(C: (number) => { a: number }) => number");
    expect(codesOf(r, "viaNew")).toEqual([]);
    expect(codesOf(r, "viaAlias")).toEqual([]);
  });

  it("BUG-423 一变量对照：`new` 作用在普通函数类型（`(x: number) => A`）上仍记 `nudo:entry-may-throw`（TypeError），整个报告不通过", () => {
    const r = checkSource(FILE, SRC, pTrue);
    expect(r.ok).toBe(false);
    expect(codesOf(r, "viaCallAsNew")).toEqual(["nudo:entry-may-throw"]);
    expect(sigOf(r, "viaCallAsNew")).toBe(
      "viaCallAsNew(C: (number) => { a: number }) => number throws TypeError",
    );
  });
});

describe("重载签名的入口域", () => {
  // 调用面是重载签名的全集：实现签名（惯例写 any）只约束函数体。
  // 改前：入口域只读实现形参注解 ⇒ 带重载与不带重载结果逐字相同。
  const SRC = `function pick(x: string): string;
function pick(x: number): number;
function pick(x: any) { return x.length; }
export { pick as choose };
`;

  it("重载声明的形参类型按位取并进入口域：`pick(x: string | number)`，`x.length` 不再记 `nudo:entry-may-throw`", () => {
    const r = checkSource(FILE, SRC, pTrue);
    // 改前：pick(x: any) => any throws TypeError（与去掉重载的同一函数逐字相同）
    expect(sigOf(r, "pick")).toBe("pick(x: string | number) => number | undefined");
    expect(codesOf(r, "pick")).toEqual([]);
    expect(r.issues.map((i) => i.code)).not.toContain("nudo:annotation-unresolved");
  });

  it("入口名是导出别名（`export { pick as choose }`）或 default 时按声明名找到同一组重载（service 的 entry@ 面用导出名）", () => {
    const domainOf = (name: string, src: string): string[] => {
      const impl = (
        parseSource(src, { keepTs: true }).program.body as Array<{ type: string; params?: never[] }>
      ).find((s) => s.type === "FunctionDeclaration" && s.params !== undefined)!;
      const formals = formalParamsFromNodes(impl.params!, src);
      return buildEntryDomain(name, src, formals, { paramNodes: impl.params }).params.map((p) =>
        formatShape(p.abs),
      );
    };
    // 改前：["any"] —— 别名下连实现形参注解都读不到
    expect(domainOf("choose", SRC)).toEqual(["string | number"]);
    expect(domainOf("default", "export default pick;\n" + SRC)).toEqual(["string | number"]);
  });

  it("一变量对照：去掉重载的同一函数入口域仍是 any（实现注解是唯一的入口证据时行为不变）", () => {
    const r = checkSource(FILE, "function pick(x: any) { return x.length; }\nexport { pick };\n", pTrue);
    // 改前：带重载的 pick 也是这一行（重载签名对入口域零影响）
    expect(sigOf(r, "pick")).toBe("pick(x: any) => any throws TypeError");
    expect(codesOf(r, "pick")).toEqual(["nudo:entry-may-throw"]);
  });

  it("可省略位 / 某条重载没有这一位 ⇒ 并上 `undefined` 臂；每条重载都声明的位不并", () => {
    const r = checkSource(
      FILE,
      `export function pick(x: string, y?: boolean): string;
export function pick(x: number, y: number): number;
export function pick(x: any, y?: any) { return y === undefined ? "none" : String(y); }
export function mix(x: string): string;
export function mix(x: number, y: boolean): number;
export function mix(x: any, y: any) { return y === undefined ? "none" : String(y); }
export function req(a: string, b: string): string;
export function req(a: number, b: number): number;
export function req(a: any, b: any) { return a; }
`,
      pTrue,
    );
    expect(sigOf(r, "pick")).toBe(
      "pick(x: string | number, y: boolean | number | undefined) => string",
    );
    expect(sigOf(r, "mix")).toBe("mix(x: string | number, y: boolean | undefined) => string");
    expect(sigOf(r, "req")).toBe("req(a: string | number, b: string | number) => string | number");
    for (const name of ["pick", "mix", "req"]) expect(codesOf(r, name), name).toEqual([]);
  });

  it("rest 位取各条重载 rest 注解的元素域并：`...parts: (string | number)[]`（不并 undefined）", () => {
    const r = checkSource(
      FILE,
      `export function join(...parts: string[]): string;
export function join(...parts: number[]): string;
export function join(...parts: any[]) { return parts.length; }
`,
      pTrue,
    );
    // 改前：join(...parts: any[]) => number
    expect(sigOf(r, "join")).toBe("join(...parts: (string | number)[]) => number");
    expect(codesOf(r, "join")).toEqual([]);
  });

  it("`export default function` 重载与 `export default <名>` 同样按声明名归并", () => {
    const r = checkSource(
      FILE,
      `export default function pick(x: string): number;
export default function pick(x: number): number;
export default function pick(x: any) { return x.length; }
`,
      pTrue,
    );
    expect(sigOf(r, "pick")).toBe("pick(x: string | number) => number | undefined");
    const ident = checkSource(
      FILE,
      `function pick(x: string): number;
function pick(x: number): number;
function pick(x: any) { return x.length; }
export default pick;
`,
      pTrue,
    );
    expect(sigOf(ident, "pick")).toBe("pick(x: string | number) => number | undefined");
  });

  it("重载自己的类型参数按约束映射；重载注解映射不出 ⇒ 该位 any 并上屏 `nudo:annotation-unresolved`", () => {
    const r = checkSource(
      FILE,
      `function first<T extends { length: number }>(x: T): T;
function first(x: any, n?: number) { return x.length; }
export { first };
function load(x: NotDeclaredHere): string;
function load(x: number): number;
function load(x: string | number) { return x; }
export { load };
`,
      pTrue,
    );
    expect(sigOf(r, "first")).toBe("first(x: T, n: number | undefined) => number");
    expect(codesOf(r, "first")).toEqual([]);
    // 改前：load(x: string | number) => string | number（实现注解），无 unresolved
    expect(sigOf(r, "load")).toBe("load(x: any) => any");
    expect(codesOf(r, "load")).toEqual([]);
    expect(
      r.issues.filter((i) => i.code === "nudo:annotation-unresolved").map((i) => i.message),
    ).toEqual(["load: unresolved type annotation (entry domain falls back to any)"]);
  });
});

/**
 * 包的类型名在**命名空间导出面**里（`declare namespace pkg { … }` +
 * `export = pkg`）——`typescript` 一类裸包的 .d.ts 形态。此前名字表只扫文件
 * 顶层 ⇒ 命名空间里的声明整条不可见，导入包的注解一律 unresolved。
 */
const PKG_DTS = `declare namespace pkg {
  interface Options { strict?: boolean; target?: Target }
  enum Target { ES5, ES2015 }
  namespace inner { interface Deep { id: number } }
}
export = pkg;
`;

describe("包的命名空间导出面", () => {
  it("命名空间成员按限定名入表；`export =` 目标命名空间的直接成员另按短名入表，嵌套命名空间成员不摊平短名", () => {
    const texts = namedTypeTextsForSource(PKG_DTS);
    const nodes = namedTypeNodesForSource(PKG_DTS);
    // 导出面短名：`import { type Options } from "pkg"` 的落点。
    expect(texts.get("Options")).toBe("{strict?: boolean;target?: Target}");
    expect(texts.get("pkg.Options")).toBe(texts.get("Options"));
    expect(texts.get("Target")).toBe("0 | 1");
    expect(nodes.get("pkg.Options")).toBe(nodes.get("Options"));
    // 嵌套命名空间：只有限定名，没有短名（`ts.CompilerOptions` 与
    // `ts.server.protocol.CompilerOptions` 不能撞成同一个键）。
    expect(texts.get("pkg.inner.Deep")).toBe("{id: number}");
    expect(nodes.get("pkg.inner.Deep")).toBeDefined();
    expect(texts.has("Deep")).toBe(false);
  });

  it("默认导入的限定名按被导入模块的导出面查表：别名与命名空间不同名（`tslib.Options`）也解析，成员内的 `Target` 一并解析", () => {
    const src = `import tslib from "pkg";\nexport function f(o: tslib.Options) { return o.strict; }\n`;
    const tables = importedTypesForSource(src, () => PKG_DTS);
    expect(tables.namedNodes.has("tslib.Options")).toBe(true);
    expect(tables.namedNodes.has("tslib.inner.Deep")).toBe(true);
    const r = checkSource(FILE, src, pTrue, {
      annotationEnv: { namedTypes: tables.namedTexts, namedTypeNodes: tables.namedNodes },
    });
    expect(r.issues.map((i) => i.code)).not.toContain("nudo:annotation-unresolved");
    expect(sigOf(r, "f")).toBe("f(o: { strict?: boolean, target?: 0 | 1 }) => boolean | undefined");
  });

  it("命名空间导入（`import * as p`）与具名类型导入（`import { type Options }`）落到同一张导出面表", () => {
    const run = (src: string): Report => {
      const t = importedTypesForSource(src, () => PKG_DTS);
      return checkSource(FILE, src, pTrue, {
        annotationEnv: { namedTypes: t.namedTexts, namedTypeNodes: t.namedNodes },
      });
    };
    const ns = run(`import * as p from "pkg";\nexport function f(o: p.Options) { return o.strict; }\n`);
    const named = run(`import { type Options } from "pkg";\nexport function f(o: Options) { return o.strict; }\n`);
    for (const r of [ns, named]) {
      expect(r.issues.map((i) => i.code)).not.toContain("nudo:annotation-unresolved");
      expect(sigOf(r, "f")).toBe("f(o: { strict?: boolean, target?: 0 | 1 }) => boolean | undefined");
    }
  });

  it("一变量对照：命名空间里不存在的成员名（`tslib.Nope`）仍解析失败——形参退 any 并上屏 `nudo:annotation-unresolved`", () => {
    const src = `import tslib from "pkg";\nexport function f(o: tslib.Nope) { return o; }\n`;
    const tables = importedTypesForSource(src, () => PKG_DTS);
    const r = checkSource(FILE, src, pTrue, {
      annotationEnv: { namedTypes: tables.namedTexts, namedTypeNodes: tables.namedNodes },
    });
    expect(r.issues.map((i) => i.code)).toContain("nudo:annotation-unresolved");
    expect(sigOf(r, "f")).toBe("f(o: any) => any");
  });
});

describe("值语法导入的类型声明（TS import elision）", () => {
  const DEP = `export interface I { x: number }
export type Alias = { y: string };
`;

  it("值语法导入的接口 / 类型别名在注解位置被引用时可解析（无 nudo:annotation-unresolved），入口域保留形状与字段", () => {
    const src = `import { I, Alias as A } from "./dep.ts";
export function f(v: I) { return v.x; }
export function g(a: A) { return a.y; }
`;
    let loads = 0;
    const tables = importedTypesForSource(src, (spec) => {
      loads++;
      return spec === "./dep.ts" ? DEP : undefined;
    });
    expect(loads).toBe(1);
    expect(tables.namedNodes.has("I")).toBe(true);
    expect(tables.namedNodes.has("A")).toBe(true);
    const r = checkSource(FILE, src, pTrue, {
      annotationEnv: { namedTypes: tables.namedTexts, namedTypeNodes: tables.namedNodes },
    });
    expect(r.issues.map((i) => i.code)).not.toContain("nudo:annotation-unresolved");
    expect(sigOf(r, "f")).toBe("f(v: { x: number }) => number");
    expect(sigOf(r, "g")).toBe("g(a: { y: string }) => string");
    expect(codesOf(r, "f")).toEqual([]);
    expect(codesOf(r, "g")).toEqual([]);
  });

  it("一变量对照：值语法导入只作运行时值时不得触发读取其模块（load 不调用，类型表为空）", () => {
    const src = `import { helper } from "./heavy.ts";
export function f() { return helper(); }
`;
    let loads = 0;
    const tables = importedTypesForSource(src, () => {
      loads++;
      return `export declare function helper(): number;`;
    });
    expect(loads).toBe(0);
    expect(tables.namedTexts.size).toBe(0);
    expect(tables.namedNodes.size).toBe(0);
    expect(tables.inlineTexts.size).toBe(0);
    expect(tables.inlineNodes.size).toBe(0);
  });
});

describe("对象类型里的迭代协议成员", () => {
  const SRC = `interface NumIter { [Symbol.iterator](): Iterator<number> }
interface AsyncNums { [Symbol.asyncIterator](): AsyncIterator<number> }
interface Base { [Symbol.iterator](): Iterator<number> }
interface Derived extends Base { count: number }
interface NextOnly { next(): { value: number, done: boolean } }
export function sum(xs: NumIter): number { let s = 0; for (const x of xs) s += x; return s; }
export async function sumAsync(xs: AsyncNums): Promise<number> { let s = 0; for await (const x of xs) s += x; return s; }
export function sumInline(xs: { [Symbol.iterator](): Iterator<number> }): number { let s = 0; for (const x of xs) s += x; return s; }
export function sumDerived(xs: Derived): number { let s = 0; for (const x of xs) s += x; return s; }
export function sumNextOnly(xs: NextOnly): number { let s = 0; for (const x of xs) s += x; return s; }
`;

  it("接口里的计算 symbol 成员（`[Symbol.iterator](): Iterator<number>`）进注解面：协议方法可调用，入口签名带上它", () => {
    const r = checkSource(FILE, SRC, pTrue);
    expect(sigOf(r, "sum")).toBe(
      'sum(xs: { "@@iterator": () => { next: () => ?, "@@iterator": () => …cycle } }) => number',
    );
    expect(sigOf(r, "sumInline")).toBe(
      'sumInline(xs: { "@@iterator": () => { next: () => ?, "@@iterator": () => …cycle } }) => number',
    );
  });

  it("协议方法的返回类型是元素域：`for…of` 元素 = number（返回位 number，零诊断）；`[Symbol.asyncIterator]` 同款管 `for await`", () => {
    const r = checkSource(FILE, SRC, pTrue);
    for (const name of ["sum", "sumInline", "sumAsync"]) expect(codesOf(r, name), name).toEqual([]);
    expect(sigOf(r, "sumAsync")).toBe(
      'sumAsync(xs: { "@@asyncIterator": () => { next: () => ?, "@@iterator": () => …cycle } }) => promise<number>',
    );
    expect(r.issues.map((i) => i.code)).not.toContain("nudo:annotation-unresolved");
  });

  it("基类型里的协议成员经 `extends` 进入口域：派生接口自有槽与迭代面并存", () => {
    const r = checkSource(FILE, SRC, pTrue);
    expect(sigOf(r, "sumDerived")).toBe(
      'sumDerived(xs: { "@@iterator": () => { next: () => ?, "@@iterator": () => …cycle }, count: number }) => number',
    );
    expect(codesOf(r, "sumDerived")).toEqual([]);
  });

  it("一变量对照：只声明 `next()` 的对象类型不是可迭代值——`for…of` 仍记 `nudo:entry-may-throw`（TypeError）", () => {
    const r = checkSource(FILE, SRC, pTrue);
    expect(codesOf(r, "sumNextOnly")).toEqual(["nudo:entry-may-throw"]);
    expect(sigOf(r, "sumNextOnly")).toBe(
      "sumNextOnly(xs: { next: () => { value: number, done: boolean } }) => number | string throws TypeError",
    );
  });
});

describe("可迭代 lib 泛型的元素实参", () => {
  const SRC = `export function sumGen(g: Generator<number>): number { let s = 0; for (const x of g) s += x; return s; }
export function spreadGen(g: Generator<number>): number[] { return [...g]; }
export async function sumAsyncGen(g: AsyncGenerator<number>): Promise<number> { let s = 0; for await (const x of g) s += x; return s; }
export function joinTokens(t: DOMTokenList): string { let s = ""; for (const x of t) s += x; return s; }
export function sumBareGen(g: Generator): number { let s = 0; for (const x of g) s += x; return s; }
`;

  it("`Generator<number>` / `AsyncGenerator<number>`：for-of / spread / for-await 的元素域取类型实参", () => {
    const r = checkSource(FILE, SRC, pTrue);
    expect(sigOf(r, "sumGen")).toBe("sumGen(g: {  }) => number");
    expect(sigOf(r, "spreadGen")).toBe("spreadGen(g: {  }) => number[]");
    expect(sigOf(r, "sumAsyncGen")).toBe("sumAsyncGen(g: {  }) => promise<number>");
    expect(codesOf(r, "sumGen")).toEqual([]);
    expect(codesOf(r, "spreadGen")).toEqual([]);
    expect(codesOf(r, "sumAsyncGen")).toEqual([]);
  });

  it("元素类型在 lib 里写死的 DOM 集合（`DOMTokenList` 产出 string）按名表取；裸名 `Generator` 没有实参 ⇒ 元素域 unknown（不记 may-throw）", () => {
    const r = checkSource(FILE, SRC, pTrue);
    expect(sigOf(r, "joinTokens")).toBe("joinTokens(t: {  }) => string");
    expect(sigOf(r, "sumBareGen")).toBe("sumBareGen(g: {  }) => number | string");
    expect(r.issues.map((i) => i.code)).not.toContain("nudo:entry-may-throw");
  });
});

describe("对象类型里的构造签名", () => {
  const SRC = `export interface Maker { new (x: number): { m(): string } }
export interface Both { (x: number): string; new (x: number): { m(): number }; readonly tag: string }
export interface CallOnly { (x: number): string }
export function make(c: Maker): string { return new c(1).m(); }
export function bare(c: Maker): string { return c(1); }
export function use(b: Both): string { return b(1) + b.tag + String(new b(2).m()); }
export function newCallOnly(c: CallOnly): string { return new c(1); }
`;

  it("接口里的 `new (x: number): T` 是构造签名：`new c(1).m()` 实例化出 T，入口签名发布构造签名的形参表", () => {
    const r = checkSource(FILE, SRC, pTrue);
    expect(sigOf(r, "make")).toBe("make(c: (number) => { m: () => string }) => string");
    expect(codesOf(r, "make")).toEqual([]);
  });

  it("只有构造签名的值不带 `new` 调用定抛 TypeError（`never`），不像普通调用签名那样假绿", () => {
    const r = checkSource(FILE, SRC, pTrue);
    expect(codesOf(r, "bare")).toEqual(["nudo:entry-may-throw"]);
    expect(sigOf(r, "bare")).toBe("bare(c: (number) => { m: () => string }) => never throws TypeError");
  });

  it("调用签名与构造签名并存：各自按自己的签名实例化（`b(1)` string、`new b(2).m()` number），其它成员照常", () => {
    const r = checkSource(FILE, SRC, pTrue);
    expect(sigOf(r, "use")).toBe("use(b: (number) => string) => string");
    expect(codesOf(r, "use")).toEqual([]);
  });

  it("构造签名的形参表只发布类型位（可选 / rest 标记不进标签，与构造类型语法同口径）", () => {
    const r = checkSource(
      FILE,
      `export function opt(c: { new (x?: number, ...rest: string[]): void }): number { return 1; }\n`,
      pTrue,
    );
    expect(sigOf(r, "opt")).toBe("opt(c: (number, string[]) => undefined) => 1");
    expect(codesOf(r, "opt")).toEqual([]);
  });

  it("一变量对照：只有调用签名的值上 `new` 定抛 TypeError（调用签名不隐含可构造）", () => {
    const r = checkSource(FILE, SRC, pTrue);
    expect(codesOf(r, "newCallOnly")).toEqual(["nudo:entry-may-throw"]);
    expect(sigOf(r, "newCallOnly")).toBe("newCallOnly(c: (number) => string) => never throws TypeError");
  });
});

describe("宿主全局类型注解", () => {
  const SRC = `export function len(u: Uint8Array): number { return u.length; }
export function at(u: Uint8Array, i: number): number { return u[i] ?? 0; }
export function bufLen(b: ArrayBuffer): number { return b.byteLength; }
export function viewLen(v: DataView): number { return v.byteLength; }
export function urlHref(u: URL): string { return u.href; }
export function errMsg(e: TypeError): string { return e.message; }
export function el(e: HTMLElement): number { return 1; }
export function mystery(x: Uint9Array): number { return x.length; }
`;

  it("TS lib 里有品牌的宿主类（TypedArray / ArrayBuffer / DataView / URL / Error 子类）按品牌实例进入口域：标准数据槽是抽象域，成员读不再退 any", () => {
    const r = checkSource(FILE, SRC, pTrue);
    expect(sigOf(r, "len")).toBe("len(u: Uint8Array) => number");
    expect(sigOf(r, "at")).toBe("at(u: Uint8Array, i: number) => number");
    expect(sigOf(r, "bufLen")).toBe("bufLen(b: ArrayBuffer) => number");
    expect(sigOf(r, "viewLen")).toBe("viewLen(v: DataView) => number");
    expect(sigOf(r, "urlHref")).toBe("urlHref(u: URL) => string");
    expect(sigOf(r, "errMsg")).toBe("errMsg(e: TypeError) => string");
    // 整份报告里唯一的解析失败来自对照函数 `mystery`（见下）。
    expect(r.issues.filter((i) => i.code === "nudo:annotation-unresolved").map((i) => i.message)).toEqual([
      "mystery: unresolved type annotation (entry domain falls back to any)",
    ]);
    for (const name of ["len", "at", "bufLen", "viewLen", "urlHref", "errMsg"]) {
      expect(codesOf(r, name), name).toEqual([]);
    }
  });

  it("lib 里没有运行期模型的接口（`HTMLElement`）是开放对象：成员读 unknown，但注解可解析、入口不记 may-throw", () => {
    const r = checkSource(FILE, SRC, pTrue);
    expect(sigOf(r, "el")).toBe("el(e: {  }) => 1");
    expect(codesOf(r, "el")).toEqual([]);
  });

  it("实例面由构造器自建的宿主类（`TextEncoder`）同样给品牌实例：`encoding` 是 string 域，`encode` 返回 Uint8Array，`encodeInto` 返回读 / 写的字数", () => {
    const r = checkSource(
      FILE,
      `export function encLen(e: TextEncoder): number { return e.encoding.length; }
export function encByteLen(e: TextEncoder, s: string): number { return e.encode(s).length; }
export function encEmpty(e: TextEncoder): number { return e.encode().length; }
export function encInto(e: TextEncoder, s: string, out: Uint8Array): number { return e.encodeInto(s, out).written; }
`,
      pTrue,
    );
    expect(sigOf(r, "encLen")).toBe("encLen(e: TextEncoder) => number");
    expect(sigOf(r, "encByteLen")).toBe("encByteLen(e: TextEncoder, s: string) => number");
    // `encode(input?)` 的入参可省：原生 `encode()` 返回空 Uint8Array。
    expect(sigOf(r, "encEmpty")).toBe("encEmpty(e: TextEncoder) => number");
    expect(sigOf(r, "encInto")).toBe("encInto(e: TextEncoder, s: string, out: Uint8Array) => number");
    expect(
      r.issues.filter((i) => i.fn !== undefined && ["encLen", "encByteLen", "encEmpty", "encInto"].includes(i.fn)),
    ).toEqual([]);
  });

  it("TypedArray 注解面的 spread 与 for-of 元素域对称：`[...u]` 折 `number[]`（此前委托内层 obj 落 unknown[]）", () => {
    const r = checkSource(
      FILE,
      `export function spreadU(u: Uint8Array): number[] { return [...u]; }
export function sumU(u: Uint8Array): number { let s = 0; for (const x of u) s += x; return s; }
`,
      pTrue,
    );
    expect(sigOf(r, "spreadU")).toBe("spreadU(u: Uint8Array) => number[]");
    expect(sigOf(r, "sumU")).toBe("sumU(u: Uint8Array) => number");
    expect(codesOf(r, "spreadU")).toEqual([]);
  });

  it("一变量对照：TS lib 里不存在的类型名（`Uint9Array`）仍然解析失败——形参退 any 并上屏 `nudo:annotation-unresolved`", () => {
    const r = checkSource(FILE, SRC, pTrue);
    expect(r.issues.some((i) => i.code === "nudo:annotation-unresolved" && i.message.includes("mystery"))).toBe(
      true,
    );
    expect(sigOf(r, "mystery")).toBe("mystery(x: any) => any throws TypeError");
  });
});

describe("宿主全局值的 typeof 注解", () => {
  const SRC = `export function tag(c: typeof console, m: string): string { return m; }
export function parse(f: typeof parseInt, s: string): number { return 1; }
export function missing(x: typeof notDeclared): number { return 1; }
`;

  const unresolvedOf = (r: Report): string[] =>
    r.issues.filter((i) => i.code === "nudo:annotation-unresolved").map((i) => i.message);

  it("`typeof console` / `typeof parseInt` 不再判「注解不可解析」：对象值是开放对象，函数值是 any", () => {
    const r = checkSource(FILE, SRC, pTrue);
    expect(sigOf(r, "tag")).toBe("tag(c: {  }, m: string) => string");
    expect(sigOf(r, "parse")).toBe("parse(f: any, s: string) => 1");
    // 整份报告只剩 `missing` 那一条（见对照用例）。
    expect(unresolvedOf(r)).toEqual(["missing: unresolved type annotation (entry domain falls back to any)"]);
  });

  it("一变量对照：`typeof <本模块与宿主都没声明的名字>` 仍解析失败", () => {
    const r = checkSource(FILE, SRC, pTrue);
    expect(sigOf(r, "missing")).toBe("missing(x: any) => 1");
    expect(unresolvedOf(r)).toHaveLength(1);
  });
});

describe("内建构造器注解的品牌面", () => {
  const SRC = `export function matchParam(s: string, r: RegExp): string[] { return s.match(r) ?? []; }
export function replaceParam(s: string, r: RegExp): string { return s.replace(r, "x"); }
export function replaceAllParam(s: string, r: RegExp): string { return s.replaceAll(r, "x"); }
export function splitParam(s: string, r: RegExp): string[] { return s.split(r); }
export function searchParam(s: string, r: RegExp): number { return s.search(r); }
export function execParam(s: string, r: RegExp): string | undefined { return r.exec(s)?.[0]; }
export function matchAllParam(s: string, r: RegExp): string[] { return [...s.matchAll(r)].map((m) => m[0]); }
`;

  it("`r: RegExp` 形参是 RegExp 品牌：字符串方法的 pattern 闸门认得它，match / replace / replaceAll / split / search 不记 may-throw", () => {
    const r = checkSource(FILE, SRC, pTrue);
    expect(sigOf(r, "matchParam")).toBe("matchParam(s: string, r: RegExp) => [] | (string | undefined)[]");
    expect(sigOf(r, "replaceParam")).toBe("replaceParam(s: string, r: RegExp) => string");
    expect(sigOf(r, "replaceAllParam")).toBe("replaceAllParam(s: string, r: RegExp) => string");
    expect(sigOf(r, "splitParam")).toBe("splitParam(s: string, r: RegExp) => string[]");
    expect(sigOf(r, "searchParam")).toBe("searchParam(s: string, r: RegExp) => number");
    expect(sigOf(r, "execParam")).toBe("execParam(s: string, r: RegExp) => undefined | unknown");
    for (const name of ["matchParam", "replaceParam", "replaceAllParam", "splitParam", "searchParam", "execParam"]) {
      expect(codesOf(r, name), name).toEqual([]);
    }
  });

  it("对照：`s.matchAll(r)` 对 flags 不可知的正则仍记 may-throw（不带 `g` 的正则原生抛 TypeError）", () => {
    const r = checkSource(FILE, SRC, pTrue);
    expect(codesOf(r, "matchAllParam")).toEqual(["nudo:entry-may-throw"]);
    expect(sigOf(r, "matchAllParam")).toBe("matchAllParam(s: string, r: RegExp) => unknown[] throws TypeError");
  });
});

describe("断言与模板字面量注解", () => {
  it("`const c = { a: 1 } as const` 经 `typeof c` 进入口域：形参是 `{ a: 1 }`（断言不截断值类型证据）", () => {
    const r = checkSource(
      FILE,
      "export const c = { a: 1 } as const;\nexport function use(x: typeof c): number { return x.a; }\n",
      pTrue,
    );
    expect(sigOf(r, "use")).toBe("use(x: { a: 1 }) => 1");
    expect(r.issues.map((i) => i.code)).not.toContain("nudo:annotation-unresolved");
  });

  it("`satisfies` 同样不截断：`typeof c` 取初始化式的值类型", () => {
    const r = checkSource(
      FILE,
      "type Cfg = { a: number };\nexport const c = { a: 1 } satisfies Cfg;\nexport function use(x: typeof c): number { return x.a; }\n",
      pTrue,
    );
    expect(sigOf(r, "use")).toBe("use(x: { a: 1 }) => 1");
  });

  it("模板字面量类型注解（`` `u${number}` ``）按 string 域进入口域（Abs 没有字符串模式维度；设计限制见 docs/design/limitations.md）", () => {
    const r = checkSource(
      FILE,
      "export function takeTemplate(x: `u${number}`): number { return x.length; }\n",
      pTrue,
    );
    expect(sigOf(r, "takeTemplate")).toBe("takeTemplate(x: string) => number");
    expect(r.issues.map((i) => i.code)).not.toContain("nudo:annotation-unresolved");
  });
});

describe("类级类型参数、解构默认值与对象方法接收者的入口域", () => {
  it("泛型类成员与构造器的注解能引用类级 `<T>`：入口域含 T、零诊断（此前整条注解回落 any）", () => {
    const r = checkSource(
      FILE,
      `export class Box<T> {
  constructor(public v: T) {}
  mT(f: (t: T) => T): T { return f(this.v); }
  mU<U>(f: (u: U) => U, u: U): U { return f(u); }
  both<U>(f: (t: T) => U): U { return f(this.v); }
}
`,
      pTrue,
    );
    expect(r.ok).toBe(true);
    expect(r.issues.map((i) => i.code)).not.toContain("nudo:annotation-unresolved");
    // 类级 T 进成员环境；方法自有 <U> 保留；两者并存
    expect(sigOf(r, "Box.mT")).toBe("Box.mT(f: (tp:T) => tp:T) => any");
    expect(sigOf(r, "Box.mU")).toBe("Box.mU(f: (tp:U) => tp:U, u: U) => U");
    expect(sigOf(r, "Box.both")).toBe("Box.both(f: (tp:T) => tp:U) => U");
    // 类入口（构造器）同样取类的 <T>
    expect(sigOf(r, "Box")).toBe("Box(v: T) => Box");
  });

  it("一变量对照：类级 `<T>` 只对该类的成员可见——无关函数引用 T 仍然解析失败（形参退 any）", () => {
    const r = checkSource(
      FILE,
      `class Box<T> { m(f: (t: T) => T): T { return f; } }
export function other(f: (t: T) => T): T { return f; }
`,
      pTrue,
    );
    expect(r.issues.map((i) => i.code)).toContain("nudo:annotation-unresolved");
    expect(sigOf(r, "other")).toBe("other(f: any) => any");
  });

  it("无注解的解构形参带默认值（`{ a, b } = {} as Opts`）：入口域取断言类型，与带注解的写法逐字相同，体内读 a / b 不记 may-throw", () => {
    const r = checkSource(
      FILE,
      `export interface Opts { a?: number; b?: string }
export function defPat({ a, b } = {} as Opts): number { return (a ?? 0) + (b ?? "").length; }
export function defPatTyped({ a, b }: Opts = {}): number { return (a ?? 0) + (b ?? "").length; }
export function defId(o: Opts = {} as Opts): number { return (o.a ?? 0) + (o.b ?? "").length; }
`,
      pTrue,
    );
    expect(r.ok).toBe(true);
    expect(sigOf(r, "defPat")).toBe("defPat({ a, b }: { a?: number, b?: string }) => number");
    expect(sigOf(r, "defPat").replace("defPat(", "(")).toBe(sigOf(r, "defPatTyped").replace("defPatTyped(", "("));
    expect(codesOf(r, "defPat")).not.toContain("nudo:entry-may-throw");
    // 一变量对照：标识符默认形参（既有行为）不变
    expect(sigOf(r, "defId")).toBe("defId(o: { a?: number, b?: string }) => number");
  });

  it("模式内的字段默认值补成对应成员的域（`{ a = 1, b = \"x\" } = {}`）：成员 optional、域取默认值拓宽后的类型", () => {
    const r = checkSource(
      FILE,
      `export function f({ a = 1, b = "x" } = {}): number { return a + b.length; }\n`,
      pTrue,
    );
    expect(r.ok).toBe(true);
    expect(sigOf(r, "f")).toBe("f({ a, b }: { a?: number, b?: string }) => number");
  });

  it("一变量对照：初始化式不可静态求值（引用）时解构形参仍是 any，不发明域", () => {
    const r = checkSource(
      FILE,
      `const base = {};\nexport function f({ a } = base): number { return (a ?? 0) + 1; }\n`,
      pTrue,
    );
    expect(r.signatures.find((s) => s.name === "f")?.paramTypes?.[0]).toBe("any");
  });

  it("对象字面量方法的入口以宿主对象为接收者：`this.name` 可判，返回位不再退 unknown（具名导出与 default 导出同口径）", () => {
    const named = checkSource(
      FILE,
      `export const obj = {
  name: "svc",
  port: 8080,
  start(delay: number) { return \`\${this.name}:\${delay}\`; },
  stop() { return this.name; },
};
`,
      pTrue,
    );
    expect(named.ok).toBe(true);
    expect(sigOf(named, "start")).toBe("start(delay: number) => string");
    expect(sigOf(named, "stop")).toBe('stop() => "svc"');
    expect(named.issues.map((i) => i.code)).not.toContain("nudo:opaque-result");
    const defaultExport = checkSource(
      FILE,
      `export default { name: "d", stop() { return this.name; } };\n`,
      pTrue,
    );
    expect(sigOf(defaultExport, "stop")).toBe('stop() => "d"');
  });

  it("一变量对照：不是对象字面量成员的函数，裸 `this` 仍无接收者（同文件里有对象方法也不串）", () => {
    const r = checkSource(
      FILE,
      `export const obj = { name: "svc", m() { return this.name; } };\nexport function loose() { return this.name; }\n`,
      pTrue,
    );
    expect(sigOf(r, "loose")).toBe("loose() => never throws TypeError");
    expect(sigOf(r, "m")).toBe('m() => "svc"');
  });
});

describe("对象字面量泛型方法的自有类型参数", () => {
  const SRC = [
    "export const box = { read<T extends { a: number }>(x: T): number { return x.a; } };",
    "export const box2 = { read2(x: { a: number }): number { return x.a; } };",
    "export function read3<T extends { a: number }>(x: T): number { return x.a; }",
    "export const api = { idT<T>(x: T): T { return x; } };",
    "export function top<T extends { a: number }>(x: T): number { return x.a; }",
    "export const other = { top(x: { b: string }): string { return x.b; } };",
    "",
  ].join("\n");

  it("裸成员名查到唯一的 `owner.key` 作用域：入口域取约束，与同签名的顶层函数声明同形，零诊断", () => {
    const r = checkSource(FILE, SRC, pTrue);
    expect(sigOf(r, "read3")).toBe("read3(x: T) => number");
    expect(sigOf(r, "read")).toBe("read(x: T) => number");
    expect(codesOf(r, "read")).toEqual([]);
    expect(sigOf(r, "idT")).not.toMatch(/any/);
    expect(codesOf(r, "idT")).toEqual([]);
    expect(sigOf(r, "read2")).toBe("read2(x: { a: number }) => number");
  });

  it("有精确作用域的名字不回退：顶层 `top` 用自己的 `<T>`，不取对象方法的形参表", () => {
    const r = checkSource(FILE, SRC, pTrue);
    expect(sigOf(r, "top")).toBe("top(x: T) => number");
    expect(codesOf(r, "top")).toEqual([]);
  });
});

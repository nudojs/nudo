/**
 * 注解入口域的回归钉（根因根除台账的仓内落点）。
 *
 * 三个构造的入口 Abs 此前分别退化成 `any`（连带假 `nudo:entry-may-throw`）
 * 或 `never throws TypeError`：
 * - 构造器参数属性带默认值 ⇒ 参数域取默认值的类型；
 * - 构造签名函数类型（`new (x: number) => A`）⇒ `new C(…)` 不是对普通函数 `new`；
 * - 迭代协议注解（`Iterable<T>` / `Iterator<T>` / `AsyncIterable<T>`）⇒ 注解可解析。
 *
 * 每条带一变量对照（确实该报的同形输入仍然上屏），证明诊断通道没有被整体关掉。
 * 缺陷编号只出现在 it 标题的 provenance。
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

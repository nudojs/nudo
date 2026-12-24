/**
 * Route A 回归：默认分析忽略全部 TS 类型注解。
 *
 * 类型注解只作为语法被剥除，不进入 Abs / 入口域 / 签名：`.ts` 输入必须与
 * 剥除注解后的 `.js` 输入给出相同签名与门禁结果；也不再产生
 * `nudo:annotation-unresolved` 诊断。非注解的 JS / Nudo 语义（默认形参、
 * 解构字段默认值、对象字面量方法接收者等）保持生效。
 */
import { describe, it, expect, beforeEach } from "vitest";
import { checkSource, resetCheckSourceMemo, pTrue } from "../index.ts";
import {
  importedTypesForSource,
  namedTypeNodesForSource,
  namedTypeTextsForSource,
} from "../../internal.ts";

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

const signatureFace = (r: Report) =>
  r.signatures.map((s) => [s.name, s.params, s.paramTypes, s.display, s.throws ?? ""]);
const issueFace = (r: Report) =>
  r.issues.map((i) => [i.fn ?? "-", i.code, i.severity]);

beforeEach(() => {
  resetCheckSourceMemo();
});

describe("Route A：TS 类型注解默认被忽略", () => {
  const TS_SRC = `export function f(x: number): string { return x.toFixed(2); }
export function g(x: string): string { return x.toUpperCase(); }
export function h(x: Missing): MissingReturn { return x; }
`;
  const JS_SRC = `export function f(x) { return x.toFixed(2); }
export function g(x) { return x.toUpperCase(); }
export function h(x) { return x; }
`;

  it(".ts 与剥除注解后的 .js 签名 / 门禁 / 诊断逐位一致", () => {
    const ts = checkSource(FILE, TS_SRC, pTrue);
    const js = checkSource("/t/annotation-entry-domain.js", JS_SRC, pTrue);
    expect(signatureFace(ts)).toEqual(signatureFace(js));
    expect(issueFace(ts)).toEqual(issueFace(js));
    expect(ts.ok).toBe(js.ok);
  });

  it("形参 / 返回注解不进入入口域：形参保持 any，may-throw 不被注解消除", () => {
    const r = checkSource(FILE, TS_SRC, pTrue);
    expect(r.ok).toBe(false);
    expect(sigOf(r, "f")).toBe("f(x: any) => any throws TypeError");
    expect(sigOf(r, "g")).toBe("g(x: any) => any throws TypeError");
    expect(sigOf(r, "h")).toBe("h(x: any) => any");
    expect(codesOf(r, "f")).toEqual(["nudo:entry-may-throw"]);
    expect(codesOf(r, "g")).toEqual(["nudo:entry-may-throw"]);
    expect(codesOf(r, "h")).toEqual([]);
  });

  it("返回注解不替代观测返回域（可映射 / 不可映射注解同口径）", () => {
    const r = checkSource(
      FILE,
      `export function retNum(x: number): string { return 1; }
export function retNever(): never { return 2; }
`,
      pTrue,
    );
    expect(sigOf(r, "retNum")).toBe("retNum(x: any) => 1");
    expect(sigOf(r, "retNever")).toBe("retNever() => 2");
  });

  it("不可映射的形参 / 返回 / 重载 / 类成员注解不产生 nudo:annotation-unresolved", () => {
    const sources = [
      "export function sumFoo(xs: Foo<number>): number { let n = 0; for (const x of xs) n += x; return n; }\n",
      "function load(x: NotDeclaredHere): string;\nfunction load(x: number): number;\nfunction load(x: string | number) { return x; }\nexport { load };\n",
      `export class Box<T> {
  constructor(public v: T) {}
  mT(f: (t: T) => T): T { return f(this.v); }
  mU<U>(f: (u: U) => U, u: U): U { return f(u); }
}
`,
      "export function mystery(x: Uint9Array): number { return x.length; }\n",
    ];
    for (const src of sources) {
      const r = checkSource(FILE, src, pTrue);
      expect(r.issues.map((i) => i.code), src).not.toContain("nudo:annotation-unresolved");
    }
  });
});

describe("JS 语义入口证据仍生效", () => {
  it("默认形参 / 构造器参数属性默认值 / 解构字段默认值仍播种入口域", () => {
    const r = checkSource(
      FILE,
      `export function withDef(n = 1) { return n.toFixed(2); }
export function withPattern({ a = 1, b = "x" } = {}) { return a + b.length; }
export class WithDefault { constructor(public z = 1) {} inc() { return this.z + 1; } }
`,
      pTrue,
    );
    expect(r.ok).toBe(true);
    expect(r.issues).toEqual([]);
    expect(sigOf(r, "withDef")).toBe("withDef(n: number) => string");
    expect(sigOf(r, "withPattern")).toBe(
      "withPattern({ a, b }: { a?: number, b?: string }) => number",
    );
    expect(sigOf(r, "WithDefault")).toBe("WithDefault(z: number) => WithDefault");
    expect(sigOf(r, "WithDefault.inc")).toBe("WithDefault.inc() => number");
  });

  it("不可静态求值的解构默认值仍是 any；带注解无默认值的构造器参数同样是 any", () => {
    const r = checkSource(
      FILE,
      `const base = {};
export function f({ a } = base) { return (a ?? 0) + 1; }
export class NoDefault { constructor(public z) {} }
`,
      pTrue,
    );
    expect(r.signatures.find((s) => s.name === "f")?.paramTypes?.[0]).toBe("any");
    expect(sigOf(r, "NoDefault")).toBe("NoDefault(z: any) => NoDefault");
  });

  it("对象字面量方法仍以宿主对象为接收者；同文件裸函数 this 仍无接收者", () => {
    const named = checkSource(
      FILE,
      `export const obj = {
  name: "svc",
  port: 8080,
  start(delay) { return \`\${this.name}:\${this.port}\`; },
  stop() { return this.name; },
};
`,
      pTrue,
    );
    expect(sigOf(named, "start")).toBe('start(delay: any) => "svc:8080"');
    expect(codesOf(named, "start")).toEqual([]);
    expect(sigOf(named, "stop")).toBe('stop() => "svc"');

    const defaultExport = checkSource(
      FILE,
      `export default { name: "d", stop() { return this.name; } };\n`,
      pTrue,
    );
    expect(sigOf(defaultExport, "stop")).toBe('stop() => "d"');

    const r = checkSource(
      FILE,
      `export const obj = { name: "svc", m() { return this.name; } };
export function loose() { return this.name; }
`,
      pTrue,
    );
    expect(sigOf(r, "loose")).toBe("loose() => never throws TypeError");
    expect(codesOf(r, "loose")).toEqual(["nudo:entry-may-throw"]);
    expect(sigOf(r, "m")).toBe('m() => "svc"');
  });

  it("对象字面量方法形参上的 TS 注解也被忽略", () => {
    const r = checkSource(
      FILE,
      `export const obj = {
  name: "svc",
  start(delay: number) { return \`\${this.name}:\${delay}\`; },
};
`,
      pTrue,
    );
    expect(sigOf(r, "start")).toBe("start(delay: any) => string throws TypeError");
    expect(codesOf(r, "start")).toEqual(["nudo:entry-may-throw"]);
  });
});

describe("显式类型声明表（--from-dts / LSP 等显式消费方）", () => {
  const PKG_DTS = `declare namespace pkg {
  interface Options { strict?: boolean; target?: Target }
  enum Target { ES5, ES2015 }
  namespace inner { interface Deep { id: number } }
}
export = pkg;
`;

  it("命名空间成员按限定名入表；export = 目标命名空间的直接成员另按短名入表，嵌套命名空间成员不摊平短名", () => {
    const texts = namedTypeTextsForSource(PKG_DTS);
    const nodes = namedTypeNodesForSource(PKG_DTS);
    expect(texts.get("Options")).toBe("{strict?: boolean;target?: Target}");
    expect(texts.get("pkg.Options")).toBe(texts.get("Options"));
    expect(texts.get("Target")).toBe("0 | 1");
    expect(nodes.get("pkg.Options")).toBe(nodes.get("Options"));
    expect(texts.get("pkg.inner.Deep")).toBe("{id: number}");
    expect(nodes.get("pkg.inner.Deep")).toBeDefined();
    expect(texts.has("Deep")).toBe(false);
  });

  it("默认导入的限定名按被导入模块的导出面查表：别名与命名空间不同名也解析", () => {
    const src = `import tslib from "pkg";\nexport function f(o: tslib.Options) { return o.strict; }\n`;
    const tables = importedTypesForSource(src, () => PKG_DTS);
    expect(tables.namedNodes.has("tslib.Options")).toBe(true);
    expect(tables.namedNodes.has("tslib.inner.Deep")).toBe(true);
  });

  it("export = 限定名 / 成员访问目标：目标命名空间的直接成员摊平短名，嵌套命名空间不摊平", () => {
    const dts = `declare namespace A {
  namespace B {
    interface Options { strict?: boolean; target?: Target }
    enum Target { ES5, ES2015 }
    namespace inner { interface Deep { id: number } }
  }
}
export = A.B;
`;
    const texts = namedTypeTextsForSource(dts);
    const nodes = namedTypeNodesForSource(dts);
    expect(texts.get("A.B.Options")).toBe("{strict?: boolean;target?: Target}");
    expect(texts.get("Options")).toBe(texts.get("A.B.Options"));
    expect(texts.get("Target")).toBe("0 | 1");
    expect(nodes.get("A.B.Options")).toBe(nodes.get("Options"));
    expect(texts.get("A.B.inner.Deep")).toBe("{id: number}");
    expect(nodes.get("A.B.inner.Deep")).toBeDefined();
    expect(texts.has("Deep")).toBe(false);
    expect(texts.has("inner.Deep")).toBe(false);

    const src = `import tslib from "pkg";\nexport function f(o: tslib.Options) { return o.strict; }\n`;
    const tables = importedTypesForSource(src, () => dts);
    expect(tables.namedTexts.has("tslib.Options")).toBe(true);
    expect(tables.namedNodes.has("tslib.Options")).toBe(true);
  });

  it('declare module "x" 字符串名环境模块：声明独立存表，导入按说明符解析', () => {
    const dts = `declare module "pkg" {
  interface Options { strict?: boolean; target?: Target }
  type Mode = "a" | "b";
  enum Target { ES5, ES2015 }
  namespace inner { interface Deep { id: number } }
}
declare global { interface GlobalThing { g: number } }
declare namespace Normal { interface NormalThing { n: number } }
`;
    const texts = namedTypeTextsForSource(dts);
    const nodes = namedTypeNodesForSource(dts);
    // 环境模块体不并进文件级命名表（其键按精确模块名存在 SourceTypeTables
    // 的独立表里），避免与同文件其它声明 / 其它环境模块串表。
    expect(texts.has("Options")).toBe(false);
    expect(nodes.has("Options")).toBe(false);
    expect(texts.has("Mode")).toBe(false);
    expect(texts.has("Target")).toBe(false);
    expect(texts.has("inner.Deep")).toBe(false);
    // declare global 仍不收集；普通命名空间仍按限定名入表，不误摊平短名。
    expect(texts.has("GlobalThing")).toBe(false);
    expect(texts.has("global.GlobalThing")).toBe(false);
    expect(texts.get("Normal.NormalThing")).toBe("{n: number}");
    expect(texts.has("NormalThing")).toBe(false);

    // 导入查表：具名导入按模块导出面的短名找；命名空间导入按别名.成员；
    // inline import 按 spec#名字。
    const namedSrc = `import type { Options, Target } from "pkg";\nexport function f(o: Options): Target { return o.target; }\n`;
    const namedTables = importedTypesForSource(namedSrc, () => dts);
    expect(namedTables.namedTexts.get("Options")).toBe("{strict?: boolean;target?: Target}");
    expect(namedTables.namedNodes.has("Options")).toBe(true);
    expect(namedTables.namedTexts.get("Target")).toBe("0 | 1");

    const nsSrc = `import * as amb from "pkg";\nexport function f(o: amb.Options, d: amb.inner.Deep) { return o; }\n`;
    const nsTables = importedTypesForSource(nsSrc, () => dts);
    expect(nsTables.namedTexts.has("amb.Options")).toBe(true);
    expect(nsTables.namedNodes.has("amb.Options")).toBe(true);
    expect(nsTables.namedTexts.get("amb.inner.Deep")).toBe("{id: number}");
    expect(nsTables.namedNodes.has("amb.inner.Deep")).toBe(true);

    const inlineSrc = `export function f(x: import("pkg").Options) { return x; }\n`;
    const inlineTables = importedTypesForSource(inlineSrc, () => dts);
    expect(inlineTables.inlineTexts.get("pkg#Options")).toBe("{strict?: boolean;target?: Target}");
    expect(inlineTables.inlineNodes.has("pkg#Options")).toBe(true);
  });

  it('多个 declare module "x" 环境模块按精确说明符隔离，互不覆盖；无匹配块才回落文件级表', () => {
    const dts = `declare module "a" {
  export interface Opts { a: number }
  namespace sub { interface Inner { fromA: true } }
}
declare module "b" {
  export interface Opts { b: string }
  namespace sub { interface Inner { fromB: true } }
}
export interface Fallback { c: boolean }
`;
    const texts = namedTypeTextsForSource(dts);
    const nodes = namedTypeNodesForSource(dts);
    // 直接读文件级表：环境模块声明不并进来；文件级声明仍在。
    expect(texts.has("Opts")).toBe(false);
    expect(nodes.has("Opts")).toBe(false);
    expect(texts.has("sub.Inner")).toBe(false);
    expect(texts.get("Fallback")).toBe("{c: boolean}");

    const importFrom = (spec: string, decl: string) =>
      importedTypesForSource(`import type { ${decl} } from "${spec}";\nexport function f(x: ${decl}) { return x; }\n`, () => dts);
    const namedA = importFrom("a", "Opts");
    const namedB = importFrom("b", "Opts");
    expect(namedA.namedTexts.get("Opts")).toBe("{a: number}");
    expect(namedA.namedNodes.has("Opts")).toBe(true);
    expect(namedB.namedTexts.get("Opts")).toBe("{b: string}");
    expect(namedB.namedNodes.has("Opts")).toBe(true);

    const nsFrom = (spec: string) =>
      importedTypesForSource(
        `import * as m from "${spec}";\nexport function f(o: m.Opts, i: m.sub.Inner) { return o; }\n`,
        () => dts,
      );
    const nsA = nsFrom("a");
    const nsB = nsFrom("b");
    expect(nsA.namedTexts.get("m.Opts")).toBe("{a: number}");
    expect(nsA.namedTexts.get("m.sub.Inner")).toBe("{fromA: true}");
    expect(nsB.namedTexts.get("m.Opts")).toBe("{b: string}");
    expect(nsB.namedTexts.get("m.sub.Inner")).toBe("{fromB: true}");

    const inlineFrom = (spec: string) =>
      importedTypesForSource(`export function f(x: import("${spec}").Opts) { return x; }\n`, () => dts);
    expect(inlineFrom("a").inlineTexts.get("a#Opts")).toBe("{a: number}");
    expect(inlineFrom("b").inlineTexts.get("b#Opts")).toBe("{b: string}");

    // 说明符没有匹配的环境模块块 ⇒ 回落文件级具名表。
    const fallback = importFrom("c", "Fallback");
    expect(fallback.namedTexts.get("Fallback")).toBe("{c: boolean}");
  });

  it("值语法导入只作运行时值时不得触发读取其模块（类型表为空）", () => {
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

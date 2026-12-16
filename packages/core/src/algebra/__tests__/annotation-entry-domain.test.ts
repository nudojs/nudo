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

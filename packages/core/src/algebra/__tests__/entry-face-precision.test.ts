/**
 * check 入口面精度：语义索引是 `check` 入口表的唯一来源。
 *
 * 前两组是入口表的两个精度回归（索引切换实验暴露的真实回归根因）：
 * - 入口表成员筛选曾把 CJS 对象字面量的 getter / setter 当成可调用入口
 *   （ObjectMethod 恒被认作函数值）；
 * - 1149 / 1159：`FunctionDeclaration` 曾无条件进入口表，函数体内**嵌套**
 *   声明也被当成模块顶层入口 ⇒ 名字解析不到 ⇒ 假 `nudo:opaque-result`。
 *
 * 断言同时覆盖「索引面」与「check 门禁面」，防止只修一半。后几条钉住单点
 * 事实本身：签名序 = 索引登记序、导出事实 `exported` 决定谁进执法候选、
 * namespace 体不是模块顶层。
 */
import { describe, it, expect } from "vitest";
import { parseSource } from "../parse-source.ts";
import { checkSource, pTrue } from "../index.ts";
import { buildSemanticIndex } from "../scan/semantic-index.ts";
import { unnamedEntryTexts } from "../check/check-report.ts";

const GETTER = `module.exports = {
  get f() { return 1; },
};
`;
const SETTER = `module.exports = {
  set f(v) { this._v = v; },
};
`;
const PLAIN_METHOD = `module.exports = {
  f() { return 1; },
};
`;
const NESTED_FN = `export function f() {
  const __sc0 = 42;
  function g() { return 1; }
  const r = (g() && __sc0);
  return r;
}`;
const NESTED_ARROW = `export function f() {
  const g = () => 1;
  return g();
}`;
const LOCAL_GETTER = `export function f() {
  const k = "a";
  const o = { get [k]() { return 1; } };
  return o.a;
}`;

const codesOf = (src: string, name: string): string[] =>
  checkSource(`/t/precision/${name}.js`, src, pTrue, {}).issues.map((i) => i.code);
const entriesOf = (src: string): readonly string[] =>
  buildSemanticIndex(parseSource(src)).entries;
const exportedEntriesOf = (src: string): string[] =>
  buildSemanticIndex(parseSource(src)).entryInfos.filter((e) => e.exported).map((e) => e.name);
const signatureNamesOf = (src: string): string[] =>
  checkSource("/t/precision/order.ts", src, pTrue, {}).signatures.map((s) => s.name);
const issueLinesOf = (src: string, name = "precision.ts"): string[] =>
  checkSource(`/t/precision/${name}`, src, pTrue, {}).issues.map((i) => `${i.fn} ${i.code}`);

/** 签名行 + 诊断行的可序列化投影（逐位比较用；不含 Abs 本体 / detail）。 */
type RowFace = {
  sigs: Array<[string, string[], string[] | undefined, string, string, boolean | undefined]>;
  issues: string[];
};
const rowFaceOf = (src: string): RowFace => {
  const r = checkSource("/t/precision/block-var.ts", src, pTrue, {});
  return {
    sigs: r.signatures.map((s) => [s.name, s.params, s.paramTypes, s.display, s.throws ?? "", s.entry]),
    issues: r.issues.map((i) => `${i.line} ${i.fn ?? "-"} ${i.code}`),
  };
};

describe("check 入口面精度", () => {
  it("CJS getter / setter 不进入口表，普通方法仍进（BUG-996）", () => {
    expect(entriesOf(GETTER)).toEqual([]);
    expect(entriesOf(SETTER)).toEqual([]);
    expect(entriesOf(PLAIN_METHOD)).toEqual(["f"]);
  });

  it("getter / setter 不造假诊断（BUG-996 check 面）", () => {
    for (const [label, src] of [["getter", GETTER], ["setter", SETTER]] as const) {
      const codes = codesOf(src, label);
      expect(codes).not.toContain("nudo:opaque-result");
      expect(codes).not.toContain("nudo:entry-may-throw");
    }
  });

  it("嵌套函数声明 / 箭头不进入口表（BUG-1149 / 1159）", () => {
    expect(entriesOf(NESTED_FN)).toEqual(["f"]);
    expect(entriesOf(NESTED_ARROW)).toEqual(["f"]);
    expect(entriesOf(LOCAL_GETTER)).toEqual(["f"]);
  });

  it("嵌套声明不引发假 opaque-result（BUG-1149 / 1159 check 面）", () => {
    for (const [label, src] of [
      ["nested-fn", NESTED_FN],
      ["nested-arrow", NESTED_ARROW],
      ["local-getter", LOCAL_GETTER],
    ] as const) {
      expect(codesOf(src, label)).not.toContain("nudo:opaque-result");
    }
  });

  it("顶层导出函数不受作用域门控影响（对照组）", () => {
    const src = `export function f() { return 1; }\nexport const g = () => 2;`;
    expect(entriesOf(src)).toEqual(["f", "g"]);
  });

  it("签名序 = 索引登记序（声明先登记，实例方法后补）", () => {
    const src = `class Hidden { run(): number { return 1; } }
export const svc = new Hidden();
export function f(): number { return svc.run(); }`;
    expect(signatureNamesOf(src)).toEqual(["f", "Hidden.run"]);
    expect(signatureNamesOf(src)).toEqual([...entriesOf(src)]);
  });

  it("导出事实决定执法候选：右值是标识符的 CJS 槽仍被执法（BUG-002）", () => {
    const src = `function boom(): never { throw new Error("boom"); }
exports.greet = boom;`;
    expect(
      buildSemanticIndex(parseSource(src)).entryInfos.map((e) => `${e.name}:${e.exported}`),
    ).toEqual(["boom:false", "greet:true"]);
    expect(issueLinesOf(src, "bug002.js")).toEqual(["greet nudo:entry-may-throw"]);
  });

  it("未导出的解构绑定是入口但不是导出入口：与未导出的本地函数同一条规则", () => {
    const src = `const { helper } = { helper: function (): never { throw new Error("x"); } };
export function keep(): number { return 1; }`;
    expect(exportedEntriesOf(src)).toEqual(["keep"]);
    const control = `const helper = function (): never { throw new Error("x"); };
export function keep(): number { return 1; }`;
    expect(issueLinesOf(src, "local-destructured.ts")).toEqual(issueLinesOf(control, "local-fn.ts"));
    expect(issueLinesOf(src, "local-destructured.ts")).not.toContain("helper nudo:entry-may-throw");
    expect(signatureNamesOf(src)).toEqual(["helper", "keep"]);
    const row = checkSource("/t/precision/order.ts", src, pTrue, {}).signatures.find((s) => s.name === "helper");
    expect(row?.entry).not.toBe(true);
  });

  it("解构出来的函数绑定有真签名行：改名对象解构的导出绑定带形参类型", () => {
    const src = `export const { b: bb } = { b: (n: number) => n * 2 };`;
    expect(signatureNamesOf(src)).toEqual(["bb"]);
    const row = checkSource("/t/precision/order.ts", src, pTrue, {}).signatures.find((s) => s.name === "bb");
    expect(row?.params).toEqual(["n"]);
    expect(row?.paramTypes).toEqual(["number"]);
    expect(row?.display).toBe("number");
    expect(row?.entry).toBe(true);
  });

  it("解构出来的函数绑定有真签名行：数组解构的本地绑定不再报 no-signature", () => {
    const src = `const [x] = [() => 1];`;
    const control = `const x = () => 1;`;
    expect(signatureNamesOf(src)).toEqual(["x"]);
    expect(issueLinesOf(src, "array-destructured.ts")).toEqual(issueLinesOf(control, "local-arrow.ts"));
    expect(issueLinesOf(src, "array-destructured.ts").some((l) => l.includes("nudo:no-signature"))).toBe(false);
  });

  it("改名解构绑定的导出入口名是绑定名，并按导出入口执法", () => {
    const src = `export const { b: bb } = { b: function (): never { throw new Error("x"); } };
export function keep(): number { return 1; }`;
    expect(exportedEntriesOf(src)).toEqual(["bb", "keep"]);
    const issues = issueLinesOf(src, "renamed-destructured.ts").filter((l) => l.startsWith("bb "));
    expect(issues).toEqual(["bb nudo:entry-may-throw"]);
  });

  it("匿名默认导出类的继承方法按导出入口执法", () => {
    const src = `class B { bm(): never { throw new Error("x"); } }
export default class extends B { m(): number { return 1; } }`;
    expect(signatureNamesOf(src)).toEqual(["default", "default.m", "default.bm"]);
    expect(issueLinesOf(src, "anon-default-class.ts")).toEqual([
      "default.bm nudo:entry-may-throw",
    ]);
  });

  it("namespace 体不是模块顶层：内部声明不进入口表、不产生噪声诊断", () => {
    const src = `export namespace N {
  export function f(): number { return null.x; }
}
export function g(): number { return N.f(); }`;
    expect(entriesOf(src)).toEqual(["g"]);
    const report = checkSource("/t/precision/ns.ts", src, pTrue, {});
    expect(report.signatures.map((s) => s.name)).toEqual(["g"]);
    expect(report.issues.map((i) => `${i.fn} ${i.code}`)).toEqual([
      "g nudo:entry-may-throw",
    ]);
  });

  it("动态键的可调用成员不是入口：恰好一条 info nudo:unnamed-entry（fn = 所属导出槽名，位置 = 键节点），没有签名、不做 L2；字面量键 / const 计算键成员是入口，不报", () => {
    const dynamic = `const k = process.env.X;
module.exports = { [k]: function (): never { throw new Error("x"); }, fixed() { return 1; } };`;
    const report = checkSource("/t/precision/unnamed.js", dynamic, pTrue, {});
    expect(report.signatures.map((s) => s.name)).toEqual(["fixed"]);
    expect(report.issues.map((i) => `${i.fn} ${i.code}`)).toEqual(["default nudo:unnamed-entry"]);
    const issue = report.issues[0]!;
    expect(issue.severity).toBe("info");
    expect(issue.line).toBe(2);
    expect(issue.column).toBe(dynamic.indexOf("[k]") + 1 - dynamic.indexOf("\n") - 1);
    expect(issue.message).toBe(unnamedEntryTexts("default").message);
    expect(issue.suggestion).toBe(unnamedEntryTexts("default").suggestion);
    // 不做 L2：会抛的动态键成员不在执法候选里（没有 nudo:entry-may-throw），也不 OK 失败
    expect(report.ok).toBe(true);
    expect(report.summary).toMatchObject({ errors: 0, warnings: 0, infos: 1, functions: 1 });
    for (const control of [
      `module.exports = { a: function (): never { throw new Error("x"); } };`,
      `const k = "a";\nmodule.exports = { [k]: function (): never { throw new Error("x"); } };`,
    ]) {
      const r = checkSource("/t/precision/unnamed-ctl.js", control, pTrue, {});
      expect(r.signatures.map((s) => s.name)).toEqual(["a"]);
      // 能定名 ⇒ 是入口：做 L2（会抛 ⇒ nudo:entry-may-throw），不发 unnamed-entry
      expect(r.issues.map((i) => `${i.fn} ${i.code}`)).toContain("a nudo:entry-may-throw");
      expect(r.issues.map((i) => i.code)).not.toContain("nudo:unnamed-entry");
    }
  });

  it("块内 var 函数值：与顶层 var 的签名 / 形参域 / 诊断逐位相同（var 提升 ⇒ 入口表同一条规则，不是第二个遍历）", () => {
    const throwing = `var f = function (a: any): number { return a.toFixed(2); };\nexport { f };`;
    const throwingNested = `if (true) { var f = function (a: any): number { return a.toFixed(2); }; }\nexport { f };`;
    expect(rowFaceOf(throwingNested)).toEqual(rowFaceOf(throwing));
    // 修复前：块内 var 不被入口表收录 ⇒ 0 fn、无诊断（check 面整个漏掉这个导出）。
    expect(rowFaceOf(throwingNested).sigs).toEqual([
      ["f", ["a"], ["any"], "any throws TypeError", "TypeError", true],
    ]);
    expect(rowFaceOf(throwingNested).issues).toEqual(["1 f nudo:entry-may-throw"]);
    const plain = `var f = function (a: number, b = 1): number { return a + b; };\nexport { f };`;
    const plainNested = `if (true) { var f = function (a: number, b = 1): number { return a + b; }; }\nexport { f };`;
    expect(rowFaceOf(plainNested)).toEqual(rowFaceOf(plain));
    expect(rowFaceOf(plainNested).sigs).toEqual([
      ["f", ["a", "b"], ["number", "number"], "number", "", true],
    ]);
  });

  it("块内 var 类值：构造器形参域 / 实例方法 body / 继承方法与顶层 var 类值逐位相同（索引形态同为 class-method）", () => {
    const body = `constructor(z: number) {} m(_p) { return _p.x; }`;
    const top = `var K = class { ${body} };\nexport { K };`;
    const nested = `if (true) { var K = class { ${body} }; }\nexport { K };`;
    expect(rowFaceOf(nested)).toEqual(rowFaceOf(top));
    expect(rowFaceOf(nested).sigs).toEqual([
      ["K", ["z"], ["number"], "K", "", true],
      ["K.m", ["_p0"], ["any"], "any throws TypeError", "TypeError", true],
    ]);
    // 继承方法沿 superClass 链映射到基类方法体，与顶层同一个来源（moduleClasses）
    const base = `class B { bm(): never { throw new Error("x"); } }`;
    const inheritTop = `${base}\nvar K = class extends B { c(): number { return 1; } };\nexport { K };`;
    const inheritNested = `${base}\nif (true) { var K = class extends B { c(): number { return 1; } }; }\nexport { K };`;
    expect(rowFaceOf(inheritNested)).toEqual(rowFaceOf(inheritTop));
    expect(rowFaceOf(inheritNested).sigs.map((s) => s[0])).toEqual(["K", "K.c", "K.bm"]);
    expect(rowFaceOf(inheritNested).issues).toEqual(["undefined K.bm nudo:entry-may-throw"]);
  });

  it("块内 var 的 let / const 与函数体内 var 负控制：不是模块顶层入口，check 面没有签名行与诊断", () => {
    // 修复的边界 = var 作用域判定（与绑定表同一条规则）；块作用域的 let / const 不提升
    expect(rowFaceOf(`if (true) { let f = function (a: any): number { return a.toFixed(2); }; }`).sigs).toEqual([]);
    expect(rowFaceOf(`if (true) { const K = class { m() { return null.x; } }; }`).sigs).toEqual([]);
    expect(rowFaceOf(`export function w(): number { if (true) { var f = function (a) { return a; }; } return 1; }`)).toEqual({
      sigs: [["w", [], [], "1", "", true]],
      issues: [],
    });
  });

  it("未知条件下块内 var 的退化与顶层同名绑定重赋 undefined 完全一致（既有 B 路径 callee-sum 行为，不是本规则引入）", () => {
    // if (c) 的 c 未声明 ⇒ 条件未知 ⇒ 绑定值 = 函数 / 类 ∪ undefined，callee 是联合
    // ⇒ 求值面给 unknown / 缺行。顶层写同样的「var 声明 + 条件重赋 undefined」得到
    // 逐位相同的结果 ⇒ 块内 var 没有引入新的行为类（该限制见 exec/run.ts 的
    // $call / callTranspiledExportFull 对联合 callee 的处理）。
    const fnNested = `if (c) { var f = function (a: number) { return a.toFixed(2); } }\nexport { f };`;
    const fnTopMaybe = `var f = function (a: number) { return a.toFixed(2); };\nif (c) { f = undefined; }\nexport { f };`;
    expect(rowFaceOf(fnNested)).toEqual(rowFaceOf(fnTopMaybe));
    expect(rowFaceOf(fnNested)).toEqual({
      sigs: [["f", ["a"], ["number"], "unknown", "", true]],
      issues: ["undefined f nudo:opaque-result"],
    });
    const clsBody = `constructor(z: number) {} m(_p) { return _p.x; }`;
    const clsNested = `if (c) { var K = class { ${clsBody} } }\nexport { K };`;
    const clsTopMaybe = `var K = class { ${clsBody} };\nif (c) { K = undefined; }\nexport { K };`;
    expect(rowFaceOf(clsNested)).toEqual(rowFaceOf(clsTopMaybe));
    expect(rowFaceOf(clsNested)).toEqual({
      sigs: [["K.m", ["_p0"], ["any"], "any", "", true]],
      issues: [],
    });
  });
});

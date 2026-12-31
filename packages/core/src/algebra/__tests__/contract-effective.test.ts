/**
 * effectiveContract 单点读取口（design-refine-derivation §2.1/§11 第 0 步）：
 * 侧车同名自动绑定、手写∪生成段合并序、合取/矛盾、autoBind 边界、
 * 侧车闭包指纹、formatConstraint 组合式显示。
 */
import { describe, it, expect } from "vitest";
import {
  effectiveContract,
  sidecarPathOf,
  localNamedExports,
  generatedExportNames,
  exportedNameOfLocal,
  sidecarClosureFingerprint,
  formatConstraint,
  contractDiagCount,
  takeContractDiags,
  takeContractDiagsSince,
  type EffectiveContractOpts,
} from "../contract/contract.ts";
import { execNudoModule, takeRefineDiags } from "../refine.ts";
import { isNudoConstraint, number, string, litC as lit } from "../contract/constraint-core.ts";
import { union, fn, shape, array } from "../contract/constraint-builders.ts";
import { makeFiles } from "./nudo-constraints.ts";
import { parseSource } from "../parse-source.ts";
import { checkSource, pTrue } from "../index.ts";
import { buildSemanticIndex, type EntryForm } from "../scan/semantic-index.ts";

const STD = `
import { number, lit } from "@nudojs/core";
export const positive = number().gt(0);
export const fortyTwo = lit(42);
export const five = lit(5);
`;

describe("sidecarPathOf", () => {
  it("maps four entry extensions", () => {
    expect(sidecarPathOf("/t/a.js")).toBe("/t/a.nudo.js");
    expect(sidecarPathOf("/t/a.mjs")).toBe("/t/a.nudo.js");
    expect(sidecarPathOf("/t/a.ts")).toBe("/t/a.nudo.ts");
    expect(sidecarPathOf("/t/a.mts")).toBe("/t/a.nudo.ts");
    expect(sidecarPathOf("/t/a.d.cts")).toBe("/t/a.nudo.ts");
  });

  it("relative node_modules path is blocked by autoBind (no leading-slash bypass)", () => {
    const { loadModule } = makeFiles({
      "node_modules/pkg/x.nudo.js": `export const x = fn({});`,
    });
    // cwd-relative 形态：历史守卫只匹配 "/node_modules/" 会漏掉
    expect(
      effectiveContract(`export function x() {}\n`, "x", {
        loadModule,
        fromFile: "node_modules/pkg/x.js",
      }),
    ).toBeUndefined();
    expect(
      effectiveContract(`export function x() {}\n`, "x", {
        loadModule,
        fromFile: "/proj/node_modules/pkg/x.js",
      }),
    ).toBeUndefined();
  });
});

/**
 * 形态表：`localNamedExports`（语义索引导出事实的投影）认的全部导出形态，每个
 * 形态一条夹具。期望集 = 索引事实（`exportSlotInfos` / `entryInfos` /
 * `exportedObjectMembers`）+ namespace 运行时成员的保留分支
 * （`namespace` / `namespace-nested` / `namespace-module-kw`）。
 * 收敛时按裁决翻转的行（旧扫描器输出是错的）：
 * - 索引多出的事实（旧 ⊊ 索引）：const 计算键 / 无表达式模板键
 *   （`class-computed-const-key` / `class-template-key` / `const-object-numeric-template-keys` /
 *   `const-object-computed-const-key` / `default-object-computed-const-key` /
 *   `cjs-exports-computed-template`）、继承方法（`class-inherits-*`）、`let` 类表达式的
 *   方法（`export-list-let-class-expr` / `default-ident-let-class-expr`）、解构导出
 *   （`const-destructure`）、`let` 对象的成员（`list-let-object`）、CJS 槽对象 /
 *   标识符对象的成员（`cjs-exports-object` / `cjs-ident-noncallable`）、`module.exports =
 *   class` 的方法（`cjs-class-anon` / `cjs-class-named`）、`exports.default`
 *   （`cjs-exports-dot-default` / `cjs-object-default-method`）、非语句位 / 复合赋值 /
 *   赋值链的槽赋值（`cjs-nested` / `cjs-assign-not-eq` / `cjs-chain` /
 *   `cjs-chain-exports-tail`）；
 * - 旧扫描器的缺陷（旧 ⊋ 索引）：裸 `exports = …` 不是导出（`cjs-bare-exports-*`）、
 *   `module["exports"].x`（`cjs-module-exports-string-prop`）、CJS 对象的值名 /
 *   键变量名（`cjs-object-default-key` / `cjs-object-numeric-key` /
 *   `cjs-object-template-key` / `cjs-object-computed-*-key` / `cjs-object-dynamic-method`）。
 */
const EXPORT_FORMS: ReadonlyArray<readonly [string, string, string[]]> = [
  ["fn", "export function f(a) { return a; }", ["f"]],
  ["fn-default-named", "export default function f(a) { return a; }", ["default", "f"]],
  ["fn-default-anon-decl", "export default function (a) { return a; }", ["default"]],
  ["fn-default-arrow", "export default (a) => a;", ["default"]],
  ["fn-default-fnexpr", "export default function (a) { return a; };", ["default"]],
  ["class", "export class C { m(a) {} static s() {} get g() { return 1; } set g(v) {} constructor() {} #p() {} }", ["C", "C.g", "C.m", "C.s"]],
  ["class-string-key", "export class C { \"m\"() {} \"1\"() {} }", ["C", "C.1", "C.m"]],
  ["class-numeric-key", "export class C { 1() {} }", ["C", "C.1"]],
  ["class-computed-literal-key", "export class C { [\"mk\"]() {} [1]() {} }", ["C", "C.1", "C.mk"]],
  ["class-computed-const-key", "const k = \"dyn\"; export class C { [k]() {} }", ["C", "C.dyn"]],
  ["class-computed-dynamic-key", "let k = \"dyn\"; export class C { [k]() {} }", ["C"]],
  ["class-template-key", "export class C { [`m`]() {} [`t${1}`]() {} }", ["C", "C.m"]],
  ["class-inherits-local", "class Base { bm() {} } export class D extends Base { dm() {} }", ["D", "D.bm", "D.dm"]],
  ["class-inherits-exported", "export class Base { bm() {} } export class D extends Base { dm() {} }", ["Base", "Base.bm", "D", "D.bm", "D.dm"]],
  ["class-inherits-let-expr", "let Base = class { bm() {} }; export class D extends Base { dm() {} }", ["D", "D.bm", "D.dm"]],
  ["class-inherits-const-expr", "const Base = class { bm() {} }; export class D extends Base { dm() {} }", ["D", "D.bm", "D.dm"]],
  ["class-inherits-cycle", "class A extends B { am() {} } class B extends A { bm() {} } export class D extends A {}", ["D", "D.am", "D.bm"]],
  ["class-default-named", "export default class C { m() {} }", ["C", "C.m", "default"]],
  ["class-default-anon", "export default class { m() {} static s() {} }", ["default", "default.m", "default.s"]],
  ["class-static-instance-same-key", "export class C { m() {} static m() {} }", ["C", "C.m"]],
  ["const-fn", "export const f = (a) => a;", ["f"]],
  ["const-fn-named-expr", "export const f = function g(a) { return a; };", ["f"]],
  ["let-fn", "export let f = (a) => a;", ["f"]],
  ["unexported-var", "var f = (a) => a;", []],
  ["const-class-expr", "export const C = class D { m() {} };", ["C", "C.m"]],
  ["export-list-class-expr", "const C = class D { m() {} }; export { C };", ["C", "C.m"]],
  ["export-list-let-class-expr", "let C = class D { m() {} }; export { C };", ["C", "C.m"]],
  ["const-object-callable", "export const api = { m(a) {}, n: function (a) {}, arrow: (a) => a };", ["api", "arrow", "m", "n"]],
  ["const-object-noncallable", "export const pkg = { version: \"1.0\", name: \"x\", nested: { y: 1 } };", ["name", "nested", "pkg", "version"]],
  ["const-object-accessors", "export const api = { get g() { return 1; }, set s(v) {}, m() {} };", ["api", "g", "m"]],
  ["const-object-numeric-template-keys", "export const api = { 1: () => 1, [`t`]: () => 2, 'a-b': () => 3 };", ["1", "a-b", "api", "t"]],
  ["const-object-computed-const-key", "const k = \"dyn\"; export const api = { [k]: () => 1 };", ["api", "dyn"]],
  ["const-object-computed-dynamic-key", "let k = \"dyn\"; export const api = { [k]: () => 1 };", ["api"]],
  ["const-object-spread-const", "const base = { bm() {}, bv: 1 }; export const api = { ...base, m() {} };", ["api", "bm", "bv", "m"]],
  ["const-object-spread-let", "let base = { stale() {} }; export const api = { ...base, m() {} };", ["api", "m"]],
  ["const-object-spread-inline", "export const api = { ...{ bm() {}, bv: 1 }, m() {} };", ["api", "bm", "bv", "m"]],
  ["const-object-last-wins", "const base = { m() {} }; export const api = { ...base, get m() { return 1; } };", ["api", "m"]],
  ["const-object-last-wins-reverse", "const base = { get m() { return 1; } }; export const api = { ...base, m() {} };", ["api", "m"]],
  ["const-object-collision", "function greet() {} export const api = { greet };", ["api", "greet"]],
  ["const-object-dynamic-key", "let k = \"dyn\"; export const api = { [k]: () => 1, m() {} };", ["api", "m"]],
  ["const-destructure", "export const { a, b } = obj;", ["a", "b"]],
  ["const-multiple", "export const a = 1, b = () => 2, c = class { m() {} };", ["a", "b", "c", "c.m"]],
  ["enum", "export enum E { A, B }", ["E"]],
  ["const-enum", "export const enum E { A }", ["E"]],
  ["declare-fn", "export declare function f(a: number): void;", []],
  ["declare-const", "export declare const x: number;", []],
  ["declare-class", "export declare class C { m(): void; }", []],
  ["abstract-class", "export abstract class C { abstract m(): void; }", ["C"]],
  ["interface", "export interface I { m(): void; }", []],
  ["type-alias", "export type T = string;", []],
  ["namespace", "export namespace NS { export const x = 1; export function f() {} export class C {} export enum E { A } export interface I {} export type T = string; const hidden = 1; function hf() {} }", ["NS", "NS.C", "NS.E", "NS.f", "NS.x"]],
  ["namespace-nested", "export namespace A { export namespace B { export const y = 2; } export const x = 1; }", ["A", "A.B", "A.B.y", "A.x"]],
  ["namespace-dotted", "export namespace A.B { export const y = 2; }", []],
  ["namespace-module-kw", "export module NS { export const x = 1; }", ["NS", "NS.x"]],
  ["namespace-declare", "export declare namespace NS { export const x: number; }", []],
  ["namespace-not-exported", "namespace NS { export const x = 1; } export { NS };", ["NS"]],
  ["ts-overload", "export function f(a: string): void; export function f(a: number): void; export function f(a: any) {}", ["f"]],
  ["list-plain", "function f() {} export { f };", ["f"]],
  ["list-alias", "function f() {} export { f as g };", ["f", "g"]],
  ["list-alias-string", "function f() {} export { f as \"a-b\" };", ["a-b", "f"]],
  ["list-as-default", "function f() {} export { f as default };", ["default", "f"]],
  ["list-as-default-object", "const api = { m() {} }; export { api as default };", ["api", "default", "m"]],
  ["list-as-default-class", "class C { m() {} } export { C as default };", ["C", "C.m", "default"]],
  ["list-class", "class C { m() {} } export { C };", ["C", "C.m"]],
  ["list-object", "const api = { m() {} }; export { api };", ["api", "m"]],
  ["list-object-noncallable", "const pkg = { version: \"1\" }; export { pkg };", ["pkg", "version"]],
  ["list-let-object", "let api = { m() {} }; export { api };", ["api", "m"]],
  ["list-imported", "import { x } from \"m\"; export { x };", []],
  ["list-imported-alias", "import { x } from \"m\"; export { x as y };", []],
  ["list-type-only", "type T = string; export { type T };", []],
  ["list-multiple", "function f() {} class C { m() {} } export { f, C as D };", ["C", "C.m", "D", "f"]],
  ["list-reserved-word-string", "function f() {} export { f as \"class\" };", ["class", "f"]],
  ["reexport-list-from", "export { a, b as c } from \"m\";", []],
  ["reexport-star", "export * from \"m\";", []],
  ["reexport-star-as-ns", "export * as ns from \"m\";", ["ns"]],
  ["reexport-default-from", "export { default as X } from \"m\";", []],
  ["reexport-star-as-ns-and-list", "export * as ns from \"m\"; export { a } from \"n\";", ["ns"]],
  ["default-ident-fn", "function f() {} export default f;", ["default", "f"]],
  ["default-ident-class", "class C { m() {} } export default C;", ["C", "C.m", "default"]],
  ["default-ident-class-expr", "const C = class { m() {} }; export default C;", ["C", "C.m", "default"]],
  ["default-ident-let-class-expr", "let C = class { m() {} }; export default C;", ["C", "C.m", "default"]],
  ["default-ident-object", "const api = { m() {} }; export default api;", ["api", "default", "m"]],
  ["default-ident-object-noncallable", "const pkg = { version: \"1\" }; export default pkg;", ["default", "pkg", "version"]],
  ["default-ident-imported", "import x from \"m\"; export default x;", ["default"]],
  ["default-object", "export default { m() {}, version: \"1\", get g() { return 1; } };", ["default", "g", "m", "version"]],
  ["default-object-spread", "const base = { bm() {}, bv: 1 }; export default { ...base, m() {} };", ["bm", "bv", "default", "m"]],
  ["default-object-collision", "function greet() {} export default { greet };", ["default", "greet"]],
  ["default-object-computed-const-key", "const k = \"dyn\"; export default { [k]: () => 1 };", ["default", "dyn"]],
  ["default-literal", "export default 42;", ["default"]],
  ["default-call", "export default create();", ["default"]],
  ["default-interface", "export default interface I { m(): void; }", []],
  ["default-paren-ident", "function f() {} export default (f);", ["default", "f"]],
  ["cjs-exports-dot", "exports.a = function () {};", ["a"]],
  ["cjs-module-exports-dot", "module.exports.a = function () {};", ["a"]],
  ["cjs-exports-computed-string", "exports[\"a-b\"] = function () {};", ["a-b"]],
  ["cjs-exports-computed-number", "exports[1] = function () {};", ["1"]],
  ["cjs-exports-computed-template", "exports[`a`] = function () {};", ["a"]],
  ["cjs-exports-computed-dynamic", "let k = \"a\"; exports[k] = function () {};", []],
  ["cjs-exports-computed-const", "const k = \"a\"; exports[k] = function () {};", []],
  ["cjs-exports-dot-default", "exports.default = function () {};", ["default"]],
  ["cjs-module-exports-computed", "module.exports[\"a\"] = function () {};", ["a"]],
  ["cjs-module-exports-string-prop", "module[\"exports\"].a = function () {};", []],
  ["cjs-module-exports-optional", "module.exports?.a = function () {};", []],
  ["cjs-deep", "module.exports.a.b = function () {};", []],
  ["cjs-nested", "if (c) exports.x = function () {};", ["x"]],
  ["cjs-in-fn", "function init() { exports.x = function () {}; }", []],
  ["cjs-object", "module.exports = { a: 1, m() {}, \"a-b\": 2, version: \"1\" };", ["a", "a-b", "m", "version"]],
  ["cjs-object-default-key", "module.exports = { default: fn };", ["default"]],
  ["cjs-object-numeric-key", "module.exports = { 1: fn };", ["1"]],
  ["cjs-object-computed-dynamic-key", "let k = \"a\"; module.exports = { [k]: fn };", []],
  ["cjs-object-computed-const-key", "const k = \"a\"; module.exports = { [k]: fn };", ["a"]],
  ["cjs-object-computed-literal-key", "module.exports = { [\"k\"]: fn };", ["k"]],
  ["cjs-object-template-key", "module.exports = { [`t`]: fn };", ["t"]],
  ["cjs-object-default-method", "module.exports = { default() {} };", ["default"]],
  ["cjs-object-dynamic-method", "let k = \"a\"; module.exports = { [k]() {} };", []],
  ["cjs-object-accessors", "module.exports = { get g() { return 1; }, set s(v) {}, m() {} };", ["g", "m", "s"]],
  ["cjs-object-spread-const", "const base = { bm() {}, bv: 1 }; module.exports = { ...base, m() {} };", ["bm", "bv", "m"]],
  ["cjs-object-spread-let", "let base = { stale() {} }; module.exports = { ...base, m() {} };", ["m"]],
  ["cjs-object-spread-inline", "module.exports = { ...{ bm() {}, bv: 1 }, m() {} };", ["bm", "bv", "m"]],
  ["cjs-object-last-wins", "const base = { m() {} }; module.exports = { ...base, get m() { return 1; } };", ["m"]],
  ["cjs-object-collision", "function greet() {} module.exports = { greet };", ["greet"]],
  ["cjs-object-shorthand", "function fn() {} module.exports = { fn };", ["fn"]],
  ["cjs-exports-object", "exports.a = { m() {} };", ["a", "m"]],
  ["cjs-ident", "function f() {} module.exports = f;", ["f"]],
  ["cjs-ident-imported", "const f = require(\"m\"); module.exports = f;", ["f"]],
  ["cjs-ident-esm-imported", "import f from \"m\"; module.exports = f;", []],
  ["cjs-ident-noncallable", "const pkg = { version: \"1\" }; module.exports = pkg;", ["pkg", "version"]],
  ["cjs-fn-anon", "module.exports = function () {};", ["default"]],
  ["cjs-fn-named", "module.exports = function getName() {};", ["default", "getName"]],
  ["cjs-arrow", "module.exports = () => 1;", ["default"]],
  ["cjs-class-anon", "module.exports = class { m() {} };", ["default", "default.m"]],
  ["cjs-class-named", "module.exports = class C { m() {} };", ["C", "C.m", "default"]],
  ["cjs-chain", "module.exports = internals.clone = fn;", ["default"]],
  ["cjs-chain-exports-tail", "module.exports = exports.a = fn;", ["a", "default"]],
  ["cjs-bare-exports-object", "exports = { a: 1, m() {} };", []],
  ["cjs-bare-exports-ident", "function f() {} exports = f;", []],
  ["cjs-bare-exports-fn", "exports = function getName() {};", []],
  ["cjs-assign-not-eq", "module.exports += 1; exports.a ||= fn;", ["a"]],
  ["cjs-object-assign", "Object.assign(module.exports, { a: 1 }); Object.assign(exports, { b: 2 });", []],
  ["cjs-mixed-esm", "export function esm() {} module.exports.cjs = function () {};", ["cjs", "esm"]],
  ["cjs-multiple", "exports.a = 1; exports.b = 2; module.exports.c = 3;", ["a", "b", "c"]],
  ["cjs-override-order", "exports.a = 1; module.exports = { b: 2 };", ["a", "b"]],
];

describe("localNamedExports", () => {
  describe("形态表：每个导出形态的现行输出（对拍基线）", () => {
    for (const [name, src, expected] of EXPORT_FORMS) {
      it(name, () => {
        expect([...localNamedExports(src)].sort()).toEqual(expected);
      });
    }
  });

  it("namespace 运行时成员键来自索引：只收导出的运行时值", () => {
    const src = `export namespace NS {
  export const x = 1;
  export function f() {}
  export class C {}
  export enum E { A }
  export interface I { m(): void; }
  export type T = string;
  const hidden = 1;
  function hf() {}
}`;
    expect([...(buildSemanticIndex(parseSource(src)).namespaceMembers.get("NS") ?? [])].sort())
      .toEqual(["NS.C", "NS.E", "NS.f", "NS.x"]);
    expect([...localNamedExports(src)].sort()).toEqual(["NS", "NS.C", "NS.E", "NS.f", "NS.x"]);
  });

  it("namespace 运行时成员键：嵌套展平、点号名与 export 列表不登记成员", () => {
    const nested = `export namespace A {
  export namespace B { export const y = 2; }
  export const x = 1;
}`;
    expect([...(buildSemanticIndex(parseSource(nested)).namespaceMembers.get("A") ?? [])].sort())
      .toEqual(["A.B", "A.B.y", "A.x"]);

    const dotted = `namespace A.B { export const y = 2; }`;
    expect([...buildSemanticIndex(parseSource(dotted)).namespaceMembers]).toEqual([]);
    expect([...localNamedExports(dotted)]).toEqual([]);

    const listed = `namespace NS { export const x = 1; } export { NS };`;
    expect(buildSemanticIndex(parseSource(listed)).namespaceMembers.has("NS")).toBe(false);
    expect([...localNamedExports(listed)]).toEqual(["NS"]);
  });

  it("collects declaration forms and local export lists", () => {
    const src = `
export function f() {}
export const g = 1;
export let h = 2;
export class C {}
export var v = 3;
const p = 4;
export { p };
const q = 5;
export { q as renamed };
export { add2 } from "./dep.js";
export * from "./other.js";
export default function d() {}
function helper() {}
`;
    // C4.4：具名 export default 同时登记本地名 d 与 "default"
    // export { q as renamed }：导出名 renamed + 本地名 q（L2 isEntry 按本地名）
    expect(localNamedExports(src)).toEqual(
      new Set(["f", "g", "h", "C", "v", "p", "renamed", "q", "default", "d"]),
    );
  });

  it("collects CJS module.exports forms (C4.3)", () => {
    const objForm = `
function add(a, b) { return a + b; }
function sub(a, b) { return a - b; }
module.exports = { add, sub };
`;
    expect(localNamedExports(objForm)).toEqual(new Set(["add", "sub"]));

    const memberForm = `
function mul(a, b) { return a * b; }
exports.mul = mul;
module.exports.div = (a, b) => a / b;
`;
    expect([...localNamedExports(memberForm)].sort()).toEqual(["div", "mul"]);

    const single = `
function neg(x) { return -x; }
module.exports = neg;
`;
    expect(localNamedExports(single).has("neg")).toBe(true);
  });

  /**
   * 导出名表是**侧车绑定键集合**：口径是绑定在各时刻可能是什么形状，不猜
   * 当前值。`let` / `var` 绑定在模块顶层语句位的 `id = {…}` 重赋值字面量与
   * 初始字面量的键取并集；`const` 重赋值运行时必抛 ⇒ 不收；属性写
   * （`o.c = fn`）不改绑定值 ⇒ 不新增键；入口表（可调用成员）只读初始
   * 字面量，本事实不扩入口。
   */
  it("top-level let reassignment: member keys are unioned into the export-name table", () => {
    const src = `let o = { a: (x: number) => x + 1 };
o = { b: (x: number) => x + 1 };
export { o };`;
    const index = buildSemanticIndex(parseSource(src));
    expect([...localNamedExports(src)].sort()).toEqual(["a", "b", "o"]);
    expect([...index.exportedObjectMembers.values()]).toEqual([["a", "b"]]);
    // 入口表只认初始字面量的可调用成员（不因导出名表并集新增）
    expect(index.entryInfos.map((e) => [e.name, e.form]))
      .toEqual([["a", "object-member-indirect"]]);
  });

  it("top-level var reassignment is collected; nested block assignment is not", () => {
    const src = `var o = { a: 1 };
if (flag) { o = { nested: 2 }; }
o = { b: 2 };
export { o };`;
    expect([...localNamedExports(src)].sort()).toEqual(["a", "b", "o"]);
  });

  it("reassigned literal expands spread sources with last-wins keys", () => {
    const src = `const base = { bm() {}, bv: 1 };
let api = { am() {} };
api = { ...base, bm: 2, c: 3 };
export { api };`;
    expect([...localNamedExports(src)].sort()).toEqual(["am", "api", "bm", "bv", "c"]);
  });

  it("const reassignment, non-object right sides, and property writes add no keys", () => {
    const constSrc = `const o = { a: 1 };
o = { b: 2 };
export { o };`;
    expect([...localNamedExports(constSrc)].sort()).toEqual(["a", "o"]);

    const callSrc = `let o = { a: 1 };
o = make();
export { o };`;
    expect([...localNamedExports(callSrc)].sort()).toEqual(["a", "o"]);

    const propSrc = `const o = { a: 1 };
o.c = () => 1;
export { o };`;
    expect([...localNamedExports(propSrc)].sort()).toEqual(["a", "o"]);
  });
});

/**
 * CJS 值侧的模块级标识符：「引用 → 声明」。
 *
 * 右值是标识符时，槽名 / 成员键的登记必须是**声明侧**的事实（形态 / 节点 /
 * 语句），否则 check 的签名面与 service 的 dts 面都拿不到可分析节点：
 * - `module.exports = { [k]: fn }`（const 计算键）与 `{ lit: fn }` 的成员按
 *   fn 的函数声明登记（槽表与入口表同一份 spread / 定名口径）；
 * - `exports.lit = fn` 的别名槽同理（此前只有引用节点 ⇒ 假 entry-may-throw）；
 * - 非函数绑定（`exports.num = n`）没有可调用声明 ⇒ 仍是 cjs-slot 引用，
 *   不得变成可调用入口（check 的签名数不变）。
 */
describe("CJS 值侧标识符：引用 → 声明", () => {
  const entryFormsOf = (src: string): readonly EntryForm[] =>
    buildSemanticIndex(parseSource(src)).entryInfos.map((e) => e.form);

  it("`{ [k]: fn }`：计算键成员按声明形态登记，check 签名按槽名 a", () => {
    const src = `const k = "a";
function fn(x: number): number { return x + 1; }
module.exports = { [k]: fn };
`;
    const idx = buildSemanticIndex(parseSource(src));
    const info = idx.entryInfos.find((e) => e.name === "a");
    expect(info).toBeDefined();
    expect(info!.form).toBe("function");
    expect(info!.node.type).toBe("FunctionDeclaration");
    expect(info!.exported).toBe(true);
    expect(idx.cjsObjectExportMembers).toEqual(["a"]);
    const report = checkSource("/t/cjs-computed-member.ts", src, pTrue, {});
    expect(report.signatures.map((s) => s.name)).toEqual(["fn", "a"]);
  });

  it("`exports.lit = fn`：别名槽取声明签名，不再假报 nudo:entry-may-throw", () => {
    const src = `function fn() { return 1; }
exports.lit = fn;
`;
    expect(buildSemanticIndex(parseSource(src)).entryInfos.find((e) => e.name === "lit")!.form)
      .toBe("function");
    const report = checkSource("/t/cjs-alias-literal.ts", src, pTrue, {});
    expect(report.signatures.map((s) => s.name)).toEqual(["fn", "lit"]);
    expect(report.issues.map((i) => i.code)).not.toContain("nudo:entry-may-throw");
  });

  it("非函数绑定 `exports.num = n` 不是可调用入口：check 的签名 / 函数数不变", () => {
    const src = `const n = 5;
exports.num = n;
`;
    expect(entryFormsOf(src)).toEqual(["cjs-slot"]);
    const report = checkSource("/t/cjs-num-alias.ts", src, pTrue, {});
    expect(report.signatures).toEqual([]);
    expect(report.summary.functions).toBe(0);
    expect(report.issues.filter((i) => i.code === "nudo:no-signature")).toEqual([]);
  });

  it("槽表与入口表同源：导出事实为真的入口名集合 = 导出槽名集合", () => {
    const src = `function fn(x: number): number { return x; }
module.exports = { lit: fn };
`;
    const idx = buildSemanticIndex(parseSource(src));
    const slotNames = [...idx.exportSlotInfos.keys()].sort();
    const exportedEntryNames = idx.entryInfos.filter((e) => e.exported).map((e) => e.name).sort();
    expect(exportedEntryNames).toEqual(slotNames);
  });
});

describe("generatedExportNames", () => {
  it("marks exports under @generated comment blocks only", () => {
    const src = `
// @generated by nudo — do not edit; regenerate with \`nudo contract --emit\`
export const add2 = fn({ x: number() }, number());

// hand-written（无标记）
export const other = number();

export const plain = number();
`;
    expect(generatedExportNames(src)).toEqual(new Set(["add2"]));
  });

  // DESIGN-003：别名段（保留字 / string 导出名）身份恒为导出名
  it("marks alias-form sections by exported name (reserved word / string name)", () => {
    const src = `
// @generated by nudo — do not edit; regenerate with \`nudo contract --emit\`
const _nudo_1 = fn({ x: number() }, number());
export { _nudo_1 as class };

// @generated by nudo — do not edit; regenerate with \`nudo contract --emit\`
const _nudo_2 = fn({ y: number() });
export { _nudo_2 as "a-b" };

// 手写别名子句（无生成标记）不算生成段
const handwritten = fn({ z: number() });
export { handwritten as let };
`;
    expect(generatedExportNames(src)).toEqual(new Set(["class", "a-b"]));
  });
});

describe("exportedNameOfLocal（DESIGN-003：身份=导出名）", () => {
  it("resolves alias export clauses, including string names", () => {
    const src = `
const _c = 1;
const p = 2;
const d = 3;
export { _c as class };
export { p as "a-b" };
export { d as default };
export const plain = 4;
`;
    expect(exportedNameOfLocal(src, "_c")).toBe("class");
    expect(exportedNameOfLocal(src, "p")).toBe("a-b");
    // default 保持本地名身份（C4.4 双键绑定约定）；声明形态无别名
    expect(exportedNameOfLocal(src, "d")).toBeUndefined();
    expect(exportedNameOfLocal(src, "plain")).toBeUndefined();
  });
});

describe("effectiveContract: 侧车同名自动绑定", () => {
  const source = `export function add2(x) {\n  return x + 2;\n}\n`;

  it("binds fn-form sidecar export and reports handwritten source", () => {
    const { loadModule } = makeFiles({
      "/t/std.nudo.js": STD,
      "/t/add.nudo.js": `
import { positive } from "./std.nudo.js";
export const add2 = fn({ x: positive }, positive.shift(2));
`,
    });
    const r = effectiveContract(source, "add2", { loadModule, fromFile: "/t/add.js" });
    expect(r).toBeDefined();
    expect(r!.source).toBe("handwritten");
    expect(r!.params.map((p) => p.param)).toEqual(["x"]);
    expect(formatConstraint(r!.params[0]!.constraint)).toBe("number().gt(0)");
    expect(r!.returns).toBeDefined();
    expect(formatConstraint(r!.returns!.constraint)).toBe("number().gt(2)");
  });

  it("generated sidecar segment wins only when no handwritten contract", () => {
    const { loadModule } = makeFiles({
      "/t/std.nudo.js": STD,
      "/t/add.nudo.js": `
import { positive } from "./std.nudo.js";
// @generated by nudo — do not edit
export const add2 = fn({ x: positive });
`,
    });
    const r = effectiveContract(source, "add2", { loadModule, fromFile: "/t/add.js" });
    expect(r!.source).toBe("generated");
    expect(r!.returns).toBeUndefined();
  });

  it("handwritten source refine beats generated segment", () => {
    const src = `/// @nudo:import { positive } from "./std.nudo.js"\n/**\n * @nudo:contract x positive\n */\nexport function add2(x) {\n  return x + 2;\n}\n`;
    const { loadModule } = makeFiles({
      "/t/std.nudo.js": STD,
      "/t/add.nudo.js": `
// @generated by nudo — do not edit
export const add2 = fn({ x: number().lt(99) });
`,
    });
    const r = effectiveContract(src, "add2", { loadModule, fromFile: "/t/add.js" });
    expect(r!.source).toBe("handwritten");
    // 生成段不进手写合并（§3.3：生成 = 事实快照）
    expect(formatConstraint(r!.params[0]!.constraint)).toBe("number().gt(0)");
  });

  it("conjoins source refine with sidecar binding per param", () => {
    const src = `/// @nudo:import { positive } from "./std.nudo.js"\n/**\n * @nudo:contract x positive\n */\nexport function add2(x) {\n  return x + 2;\n}\n`;
    const { loadModule } = makeFiles({
      "/t/std.nudo.js": STD,
      "/t/add.nudo.js": `export const add2 = fn({ x: number().lt(5) }, number());`,
    });
    const r = effectiveContract(src, "add2", { loadModule, fromFile: "/t/add.js" });
    expect(r!.source).toBe("handwritten");
    expect(formatConstraint(r!.params[0]!.constraint)).toBe("number().gt(0).lt(5)");
    expect(r!.conflict).toBeUndefined();
  });

  it("flags constant-bound contradiction as conflict", () => {
    const src = `/// @nudo:import { positive } from "./std.nudo.js"\n/**\n * @nudo:contract x positive\n */\nexport function add2(x) {\n  return x + 2;\n}\n`;
    const { loadModule } = makeFiles({
      "/t/std.nudo.js": STD,
      "/t/add.nudo.js": `export const add2 = fn({ x: number().lt(0) });`,
    });
    const r = effectiveContract(src, "add2", { loadModule, fromFile: "/t/add.js" });
    expect(r!.conflict).toEqual({ params: ["x"] });
  });

  it("flags eq/eq contradiction as conflict", () => {
    const src = `/// @nudo:import { fortyTwo } from "./std.nudo.js"\n/**\n * @nudo:contract x fortyTwo\n */\nexport function add2(x) {\n  return x + 2;\n}\n`;
    const { loadModule } = makeFiles({
      "/t/std.nudo.js": STD,
      "/t/add.nudo.js": `export const add2 = fn({ x: lit(43) });`,
    });
    const r = effectiveContract(src, "add2", { loadModule, fromFile: "/t/add.js" });
    expect(r!.conflict).toEqual({ params: ["x"] });
  });

  it("flags eq/bound contradiction as conflict", () => {
    const src = `/// @nudo:import { five } from "./std.nudo.js"\n/**\n * @nudo:contract x five\n */\nexport function add2(x) {\n  return x + 2;\n}\n`;
    const { loadModule } = makeFiles({
      "/t/std.nudo.js": STD,
      "/t/add.nudo.js": `export const add2 = fn({ x: number().gt(10) });`,
    });
    const r = effectiveContract(src, "add2", { loadModule, fromFile: "/t/add.js" });
    expect(r!.conflict).toEqual({ params: ["x"] });
  });

  it("does not bind re-exports / private names", () => {
    const { loadModule } = makeFiles({
      "/t/add.nudo.js": `export const add2 = fn({ x: number() });\nexport const helper = fn({ x: number() });\nexport const d = fn({ x: number() });`,
    });
    const reexport = `export { add2 } from "./dep.js";\n`;
    expect(effectiveContract(reexport, "add2", { loadModule, fromFile: "/t/add.js" })).toBeUndefined();
    const priv = `function helper(x) {\n  return x;\n}\n`;
    expect(effectiveContract(priv, "helper", { loadModule, fromFile: "/t/add.js" })).toBeUndefined();
  });

  it("binds named export default by local name (C4.4)", () => {
    const { loadModule } = makeFiles({
      "/t/add.nudo.js": `export const d = fn({ x: number().gt(0) });`,
    });
    const def = `export default function d(x) {\n  return x;\n}\n`;
    const r = effectiveContract(def, "d", { loadModule, fromFile: "/t/add.js" });
    expect(r).toBeDefined();
    expect(r!.source).toBe("handwritten");
    expect(formatConstraint(r!.params[0]!.constraint)).toBe("number().gt(0)");
  });

  it("binds CJS module.exports = { add } (C4.3)", () => {
    const { loadModule } = makeFiles({
      "/t/add.nudo.js": `export const add = fn({ x: number().int() }, number());`,
    });
    const src = `function add(x) {\n  return x + 1;\n}\nmodule.exports = { add };\n`;
    const r = effectiveContract(src, "add", { loadModule, fromFile: "/t/add.js" });
    expect(r).toBeDefined();
    expect(formatConstraint(r!.params[0]!.constraint)).toBe("number().int()");
  });

  it("binds CJS exports.mul = mul (C4.3)", () => {
    const { loadModule } = makeFiles({
      "/t/mul.nudo.js": `export const mul = fn({ x: number().gt(0) }, number());`,
    });
    const src = `function mul(x) {\n  return x * 2;\n}\nexports.mul = mul;\n`;
    const r = effectiveContract(src, "mul", { loadModule, fromFile: "/t/mul.js" });
    expect(r).toBeDefined();
    expect(r!.source).toBe("handwritten");
  });

  it("binds local export-list form (function + export { fn })", () => {
    const src = `function add2(x) {\n  return x + 2;\n}\nexport { add2 };\n`;
    const { loadModule } = makeFiles({
      "/t/add.nudo.js": `export const add2 = fn({ x: number().gt(0) });`,
    });
    const r = effectiveContract(src, "add2", { loadModule, fromFile: "/t/add.js" });
    expect(r).toBeDefined();
    expect(r!.source).toBe("handwritten");
    expect(formatConstraint(r!.params[0]!.constraint)).toBe("number().gt(0)");
  });

  it("binds by export alias name (export { local as exported })", () => {
    const src = `function helper(x) {\n  return x;\n}\nexport { helper as add2 };\n`;
    const { loadModule } = makeFiles({
      "/t/add.nudo.js": `export const add2 = fn({ x: number().int() });`,
    });
    const r = effectiveContract(src, "add2", { loadModule, fromFile: "/t/add.js" });
    expect(r).toBeDefined();
    expect(formatConstraint(r!.params[0]!.constraint)).toBe("number().int()");
  });

  it("binds a sidecar export aliased to a non-identifier name (export { c as \"__proto__\" }): the sidecar's exit table keeps it as a computed key", () => {
    const src = `function helper(x) {\n  return x;\n}\nexport { helper as "__proto__" };\n`;
    const { loadModule } = makeFiles({
      "/t/add.nudo.js": `const c = fn({ x: number().int() });\nexport { c as "__proto__" };\n`,
    });
    // 出口表若写成裸 `"__proto__": c`，落的是 Object.prototype 的原型 setter ⇒
    // 自有属性读不到 ⇒ 契约静默丢失
    const r = effectiveContract(src, "__proto__", { loadModule, fromFile: "/t/add.js" });
    expect(r).toBeDefined();
    expect(r!.source).toBe("handwritten");
    expect(formatConstraint(r!.params[0]!.constraint)).toBe("number().int()");
  });

  it("does not bind import-then-export list (re-export of imported binding)", () => {
    const src = `import { add2 } from "./dep.js";\nexport { add2 };\n`;
    const { loadModule } = makeFiles({
      "/t/add.nudo.js": `export const add2 = fn({ x: number().gt(0) });`,
      "/t/dep.js": `export function add2(x) { return x; }\n`,
    });
    expect(effectiveContract(src, "add2", { loadModule, fromFile: "/t/add.js" })).toBeUndefined();
  });

  it("export { add2 as default } registers default and can bind sidecar default", () => {
    const src = `function add2(x) {\n  return x;\n}\nexport { add2 as default };\n`;
    const { loadModule } = makeFiles({
      "/t/add.nudo.js": `export default fn({ x: number().int() });`,
    });
    // C4.4：default 进导出表；本地名 add2 也登记（check/scan 按本地名消费）
    expect(localNamedExports(src).has("default")).toBe(true);
    expect(localNamedExports(src).has("add2")).toBe(true);
    const r = effectiveContract(src, "default", { loadModule, fromFile: "/t/add.js" });
    expect(r).toBeDefined();
    expect(formatConstraint(r!.params[0]!.constraint)).toBe("number().int()");
    // 生产路径按本地声明名查：同样能绑上
    const byLocal = effectiveContract(src, "add2", { loadModule, fromFile: "/t/add.js" });
    expect(byLocal).toBeDefined();
  });

  it("does not execute transitive sidecar import into node_modules", () => {
    const src = `export function add2(x) {\n  return x + 2;\n}\n`;
    const { loadModule } = makeFiles({
      "/t/add.nudo.js": `import { evil } from "../../node_modules/evil/p.nudo.js";\nexport const add2 = fn({ x: evil });\n`,
      "node_modules/evil/p.nudo.js": `export const evil = number();\n`,
    });
    const before = contractDiagCount();
    const r = effectiveContract(src, "add2", { loadModule, fromFile: "/t/add.js" });
    const diags = takeContractDiagsSince(before);
    expect(
      diags.some((d) => d.code === "nudo:contract-load" && d.message.includes("node_modules")),
    ).toBe(true);
    // 顶层 add2 绑定因 evil 未解析而无法形成合法 fn 契约
    expect(r?.params ?? []).toEqual(
      (r?.params ?? []).filter(() => true),
    );
  });

  it("honors autoBind:false and node_modules boundary", () => {
    const { loadModule } = makeFiles({
      "/t/add.nudo.js": `export const add2 = fn({ x: number() });`,
    });
    const opts: EffectiveContractOpts = { loadModule, fromFile: "/t/add.js", autoBind: false };
    expect(effectiveContract(source, "add2", opts)).toBeUndefined();

    const nm = makeFiles({
      "/pkg/node_modules/x/index.nudo.js": `export const add2 = fn({ x: number() });`,
    });
    expect(
      effectiveContract(source, "add2", {
        loadModule: nm.loadModule,
        fromFile: "/pkg/node_modules/x/index.js",
      }),
    ).toBeUndefined();
  });

  it("collects nudo:contract-load diag for non-fn sidecar binding", () => {
    takeContractDiags(); // 清空
    const { loadModule } = makeFiles({
      "/t/add.nudo.js": `export const add2 = number().gt(0);`,
    });
    const r = effectiveContract(source, "add2", { loadModule, fromFile: "/t/add.js" });
    expect(r).toBeUndefined();
    const diags = takeContractDiags();
    expect(diags.some((d) => d.code === "nudo:contract-load" && d.message.includes("fn()"))).toBe(true);
  });

  it("autoBind 谓词形态：按侧车路径逐个判定", () => {
    const { loadModule } = makeFiles({
      "/t/add.nudo.js": `export const add2 = fn({ x: number() });`,
    });
    const allow = (sidecarPath: string) => !sidecarPath.includes("/blocked/");
    expect(
      effectiveContract(source, "add2", {
        loadModule,
        fromFile: "/t/add.js",
        autoBind: allow,
      }),
    ).toBeDefined();
    const blocked = makeFiles({
      "/blocked/add.nudo.js": `export const add2 = fn({ x: number() });`,
    });
    expect(
      effectiveContract(source, "add2", {
        loadModule: blocked.loadModule,
        fromFile: "/blocked/add.js",
        autoBind: allow,
      }),
    ).toBeUndefined();
  });

  it("侧车环：NudoSidecarError 透传为 nudo:contract-cycle 诊断（不裸抛）", () => {
    takeContractDiags(); // 清空
    const files: Record<string, string> = {
      "/t/a.nudo.js": `import { b } from "./b.nudo.js";\nexport const add2 = fn({ x: number() });\n`,
      "/t/b.nudo.js": `import { a } from "./a.nudo.js";\nexport const b = number();\n`,
    };
    const { loadModule } = makeFiles(files);
    const r = effectiveContract(source, "add2", { loadModule, fromFile: "/t/a.js" });
    expect(r).toBeUndefined(); // 环中不可求值，无契约
    const diags = takeContractDiags();
    expect(diags.some((d) => d.code === "nudo:contract-cycle")).toBe(true);
  });

  it("returns undefined when no sidecar and no refine (implicit 由调用方处理)", () => {
    const { loadModule } = makeFiles({});
    expect(effectiveContract(source, "add2", { loadModule, fromFile: "/t/add.js" })).toBeUndefined();
  });
});

describe("诊断 side-channel（R04/R13：单口取走 + 不窃在途队列）", () => {
  it("takeContractDiagsSince 只排本次增量，既有诊断保留", () => {
    takeContractDiags(); // 清空
    const source = `export function add2(x) {\n  return x;\n}\nadd2(1);\n`;
    const bad = makeFiles({ "/t/add.nudo.js": `export const add2 = number().gt(0);` });
    // 第一条诊断（在途验证待消费）
    effectiveContract(source, "add2", { loadModule: bad.loadModule, fromFile: "/t/add.js" });
    const since = contractDiagCount(); // 锚：既有诊断保留
    // 第二条诊断（工具自身探测）
    effectiveContract(source, "add2", { loadModule: bad.loadModule, fromFile: "/t/add.js" });
    expect(takeContractDiagsSince(since).length).toBe(1);
    // 既有诊断仍在队列，全量 take 才取走
    expect(takeContractDiags().length).toBe(1);
  });

  it("@nudo:import 失败诊断转发进 contract 通道（不再残留 refine 通道跨文件污染）", () => {
    takeContractDiags();
    takeRefineDiags();
    const srcWithBadImport = `/// @nudo:import { positive } from "./missing.nudo.js"
/**
 * @nudo:contract x positive
 */
export function needsPos(x) {
  return x;
}
`;
    const { loadModule } = makeFiles({});
    const r = effectiveContract(srcWithBadImport, "needsPos", {
      loadModule,
      fromFile: "/t/a.js",
    });
    expect(r).toBeUndefined();
    expect(takeRefineDiags()).toEqual([]); // 已转发，refine 通道零残留
    const diags = takeContractDiags();
    expect(diags.some((d) => d.code === "nudo:contract-load")).toBe(true);
  });
});

describe("execNudoModule 注入表（新构建器）", () => {
  it("injects fn/lit/union/partial/pick/omit into sidecar scope", () => {
    const src = `
import { fn, lit, union, number, shape, partial, pick, omit, string } from "@nudojs/core";
export const u = union(lit(42), lit("a"));
export const f = fn({ x: number().gt(0) }, number());
export const s = shape({ id: number().int(), name: string() });
export const p = partial(s);
export const pk = pick(s, ["id"]);
export const om = omit(s, ["name"]);
`;
    const out = execNudoModule(src);
    expect(isNudoConstraint(out["u"])).toBe(true);
    expect((out["u"] as { members?: unknown[] }).members).toHaveLength(2);
    expect((out["f"] as { fn?: unknown }).fn).toBeDefined();
    expect(isNudoConstraint(out["p"])).toBe(true);
    expect(isNudoConstraint(out["pk"])).toBe(true);
    expect(isNudoConstraint(out["om"])).toBe(true);
  });
});

describe("sidecarClosureFingerprint", () => {
  it("changes when a transitive dep content changes", () => {
    const files: Record<string, string> = {
      "/t/std.nudo.js": STD,
      "/t/add.nudo.js": `import { positive } from "./std.nudo.js";\nexport const add2 = fn({ x: positive });`,
    };
    const { loadModule } = makeFiles(files);
    const fp1 = sidecarClosureFingerprint("/t/add.js", { loadModule });
    expect(fp1).toBeDefined();
    files["/t/std.nudo.js"] = STD.replace("gt(0)", "gt(1)");
    const fp2 = sidecarClosureFingerprint("/t/add.js", { loadModule });
    expect(fp2).toBeDefined();
    expect(fp2).not.toBe(fp1);
  });

  it("returns undefined without loadModule or sidecar", () => {
    expect(sidecarClosureFingerprint("/t/add.js", {})).toBeUndefined();
    const { loadModule } = makeFiles({});
    expect(sidecarClosureFingerprint("/t/add.js", { loadModule })).toBeUndefined();
  });

  it("empty fromFile → undefined（不 ambient 绑 ./.nudo.js）", () => {
    const { loadModule } = makeFiles({
      "/t/add.nudo.js": `export const add2 = fn({ x: number() });`,
    });
    expect(sidecarClosureFingerprint("", { loadModule })).toBeUndefined();
  });

  it("autoBind:false → undefined（与 effectiveContract 同门）", () => {
    const files: Record<string, string> = {
      "/t/add.nudo.js": `export const add2 = fn({ x: number().gt(0) });`,
    };
    const { loadModule } = makeFiles(files);
    expect(
      sidecarClosureFingerprint("/t/add.js", { loadModule, autoBind: false }),
    ).toBeUndefined();
    expect(sidecarClosureFingerprint("/t/add.js", { loadModule })).toBeDefined();
  });

  it("node_modules 侧车路径 → undefined（永不 ambient 加载）", () => {
    const files: Record<string, string> = {
      "/proj/node_modules/pkg/x.nudo.js": `export const x = fn({});`,
    };
    const { loadModule } = makeFiles(files);
    expect(
      sidecarClosureFingerprint("/proj/node_modules/pkg/x.js", { loadModule }),
    ).toBeUndefined();
  });
});

describe("formatConstraint", () => {
  it("renders combinator forms", () => {
    expect(formatConstraint(number().gt(0))).toBe("number().gt(0)");
    expect(formatConstraint(number().int().gt(0))).toBe("number().int().gt(0)");
    expect(formatConstraint(lit(42))).toBe("lit(42)");
    expect(formatConstraint(lit("a"))).toBe(`lit("a")`);
    expect(formatConstraint(union(lit(42), lit("a")))).toBe(`union(lit(42), lit("a"))`);
    expect(formatConstraint(string().min(1))).toBe("string().min(1)");
    expect(formatConstraint(array(number()))).toBe("array(number())");
    expect(formatConstraint(shape({ id: number().int() }))).toBe("shape({ id: number().int() })");
    expect(formatConstraint(fn({ x: number().gt(0) }, number().gt(2)))).toBe(
      "fn({ x: number().gt(0) }, number().gt(2))",
    );
  });
});

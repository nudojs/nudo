/**
 * face-matrix — 构造 × 面矩阵（根因根除计划 Phase 0）。
 *
 * 语料按 **TS 构造** 命名（注解成员 / 声明返回 / 类成员 / 模块面 / 值通道），
 * 不按 bug 编号命名。每个 case 跑这些面：
 *
 *   check              `nudo check --json` 的签名文本（仅 expectCheck）
 *   dts                `nudo export --format dts` 的产物文本（仅 expectDts）
 *   dts-self-compile   产物自身 `tsc --strict --noEmit` 编译
 *   consumer-compile   只含产物 `lib.d.ts` 的临时工程里 import 导出 API
 *   oracle             `tsc --declaration` 的声明文本（只观测，不判定）
 *
 * 基线是**迁移棘轮**：失败集合必须与 docs/reports/face-matrix-baseline.json
 * 完全一致；新增失败即红；基线行减少说明已修好（打印 FIXED，需 --update 收敛）。
 *
 *   tsx scripts/face-matrix.ts            基线比对（棘轮）
 *   tsx scripts/face-matrix.ts --update   重写基线
 *   tsx scripts/face-matrix.ts --json     机器可读摘要
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "packages/nudojs/src/index.ts");
const TSX = join(ROOT, "node_modules/tsx/dist/cli.mjs");
const TSC = join(ROOT, "node_modules/typescript/bin/tsc");
const BASELINE = join(ROOT, "docs/reports/face-matrix-baseline.json");

/** 与 `nudo check` 门禁同口径的 tsc 旗标（`--ignoreConfig` 防仓库 tsconfig 泄漏）。 */
const TSC_FLAGS = ["--ignoreConfig", "--strict", "--target", "es2022", "--lib", "es2024,dom", "--module", "esnext", "--moduleResolution", "bundler", "--noEmit"];

/** expectDts 的每一条都取自 tsc `--declaration` 的声明文本（空白归一后）。 */
type Case = {
  name: string;
  src: string;
  /** 源文件后缀；缺省 `.ts`。`.js` 输入走 nudo 推断通道（dts 权威切换不碰它）。 */
  ext?: "js";
  check?: string[];
  checkNot?: string[];
  /** `nudo check --json` 的 issues[].code 必须全部出现（degraded 上屏）。 */
  checkIssues?: string[];
  /** `nudo check --json` 的 issues[].code 不得出现（一变量对照里「修好的那一半」的阴性判据）。 */
  checkIssuesNot?: string[];
  dts?: string[];
  /** `nudo export --format dts` 的额外面参数（钉 legacy 通道：`--dts-authority nudo`）。 */
  dtsArgs?: string[];
  /**
   * export 必须**拒绝落盘**：exit ≠ 0 且输出含这些子串（有效性闸门——源文件自身有类型错误时
   * tsc 发射的声明不编译）。给出时自编译 / 消费方编译两面跳过。
   */
  dtsRejected?: string[];
  oracle?: false;
};

const CASES: Case[] = [
  { name: "degraded-entry", checkIssues: ["nudo:entry-may-throw"],
    src: `export function degraded(x: any) { return x.foo; }` },
  { name: "interface-extends", check: ["adminName(a: any) => any throws TypeError"],
    src: `interface Base { name: string }
interface Admin extends Base { role: string }
export function adminName(a: Admin): string { return a.name; }` },
  { name: "call-signature", check: ["useCall(f: any) => any throws TypeError"], checkNot: ["never"],
    src: `interface Callable { (x: number): string }
export function useCall(f: Callable): string { return f(1); }` },
  { name: "construct-signature", check: ["make(c: any) => unknown throws TypeError"], checkNot: ["never"],
    src: `interface Ctor { new (x: number): Date }
export function make(c: Ctor): Date { return new c(1); }` },
  { name: "accessor", check: ["readX(o: any) => any throws TypeError"],
    src: `interface HasX { get x(): number }
export function readX(o: HasX): number { return o.x; }` },
  { name: "utility-type", check: ["partial(u: any) => \"\" | any throws TypeError"], checkNot: ["never"],
    src: `interface User { name: string; age: number }
export function partial(u: Partial<User>): string { return u.name ?? ""; }
export function picked(u: Pick<User, "name">): string { return u.name; }
export function omitted(u: Omit<User, "age">): string { return u.name; }` },
  { name: "typeof-dotted", check: ["tPort(x: any) => number | string throws TypeError"], checkNot: ["never"],
    src: `export const cfg = { port: 8080, name: "n" };
export function tPort(x: typeof cfg.port) { return x + 1; }` },
  { name: "union-return", dts: ["u(x: boolean): string | number;"],
    src: `export function u(x: boolean): string | number { return x ? "a" : 1; }` },
  { name: "this-return", dts: ["chain(): this;"],
    src: `export class Chain { chain(): this { return this; } }` },
  { name: "tuple-return", dts: ["tup(): [number];"],
    src: `export function tup(): [number] { return [1]; }` },
  { name: "default-export-literal", dts: ["_default: 42;"],
    src: `export default 42;` },
  { name: "index-signature", dts: ["[k: string]: number"],
    src: `export function idx(o: { [k: string]: number }): number { return o.x; }` },
  { name: "class-field-annotation", dts: ["v: number;"],
    src: `export class A { v: number = 0; }` },
  { name: "module-marker", dts: ["f(): Hidden;"],
    src: `interface Hidden { x: number }
export function f(): Hidden { return { x: 1 }; }` },
  { name: "export-equals", dts: ["declare function api(x: number): number;", "export = api;"],
    src: `function api(x: number): number { return x; }
export = api;` },
  { name: "destructured-default-optional", dts: ["opt({ a }?:", "): number;"],
    src: `export function opt({ a }: { a: number } = { a: 1 }): number { return a; }` },
  { name: "function-expression-return", dts: ["make(): (x: number) => number;"],
    src: `export function make(): (x: number) => number { return (x) => x + 1; }` },
  { name: "namespace-merge", dts: ["function a(): number;", "function b(): number;"],
    src: `export namespace N { export function a(): number; }
export namespace N { export function b(): number; }` },
  // TS 输入的 dts 面在 `--dts-authority auto` 下是 tsc 的声明文本：此前这三条钉的是 nudo 推断
  // 通道的渲染（`oracle: false`），权威切换后按 tsc 文本钉，并回到 oracle 的语料漂移检查。
  { name: "namespace-literal", dts: ["const v = 1;", "const s = \"x\";"],
    src: `export namespace N { export const v = 1; export const s = "x"; }` },
  { name: "bigint-literal", dts: ["export declare const b = 10n;"],
    src: `export const b = 10n;` },
  { name: "non-exported-enum", dts: ["declare enum E {", "f(): E;"],
    src: `enum E { A }
export function f(): E { return E.A; }` },
  { name: "private-method", dts: ["#private;"],
    src: `export class C { #m(): number { return 1; } }` },
  { name: "abstract-accessor", dts: ["abstract get x(): number;"],
    src: `export abstract class A { abstract get x(): number; }` },
  { name: "error-subclass", dts: ["extends Error", "code: number;"],
    src: `export class MyErr extends Error { code = 1; }` },
  // 根因根除台账（docs/design/plans/2026-11-24-root-cause-eradication.md §3）
  // 的修复证据：声明返回 / 值通道 / 导出胶水 / 模块面 / 入口域的构造。
  { name: "overload-export-alias", dts: ["p(x: string): string;", "p(x: number): number;", "export { p as alias };"],
    src: `export function p(x: string): string;
export function p(x: number): number;
export function p(x: string | number): string | number { return x; }
export { p as alias };
export default p;` },
  { name: "keyof-alias-index-return", dts: ["keyRet(u: User): keyof User;", "idxRet(u: User): User[\"name\"];", "aliasRet(u: User): K;", "unionRet(u: User): \"name\" | \"age\";"],
    src: `export interface User { name: string; age: number }
export type K = keyof User;
export function keyRet(u: User): keyof User { return "name"; }
export function idxRet(u: User): User["name"] { return u.name; }
export function aliasRet(u: User): K { return "age"; }
export function unionRet(u: User): "name" | "age" { return "age"; }` },
  { name: "class-union-return", dts: ["inst(x: boolean): string | number;", "static stat(x: boolean): string | number;"],
    src: `export class C {
  inst(x: boolean): string | number { return x ? "a" : 1; }
  static stat(x: boolean): string | number { return x ? "a" : 1; }
}` },
  { name: "module-local-typeof-value", dts: ["obj: { name: string; port: number", "aliasLocal: { fn: string", "arr: (string | number)[];"],
    src: `const NAME = "svc";
const PORT = 8080;
export const TARGET = "exported";
export const obj = { name: NAME, port: PORT };
export const aliasLocal = { fn: NAME };
export const aliasExported = { fn: TARGET };
export const arr = [NAME, PORT];` },
  { name: "class-field-after-constructor", dts: ["v: number;"],
    src: `export class A {
  constructor() { this.v = 1; }
  v: number;
}` },
  { name: "annotated-function-expression-return", dts: ["makeAdderArrowAnn(n: number): (x: number) => number;", "retParam(f: (x: number) => string): (x: number) => string;", "makeObj(n: number): { add: (x: number) => number", "retAnonFnExpr(): (x: number) => number;"],
    src: `export function makeAdderArrowAnn(n: number) { return (x: number): number => x + n; }
export function retParam(f: (x: number) => string) { return f; }
export function makeObj(n: number) { return { add: (x: number): number => x + n }; }
export function retAnonFnExpr() { return function (x: number): number { return x * 2; }; }` },
  { name: "declared-object-supertype-return", dts: ["g(): { a?: number; b: string", "f(): { [k: string]: number", "r(): { readonly a: number"],
    src: `export function g(): { a?: number; b: string } { return { b: "s" }; }
export function f(): { [k: string]: number } { return { a: 1 }; }
export function r(): { readonly a: number } { return { a: 1 }; }` },
  { name: "promise-void-return", dts: ["v(): Promise<void>;"],
    src: `export async function v(): Promise<void> { return; }` },
  { name: "generator-void-return", dts: ["gen(): Generator<number, void, unknown>;"],
    src: `export function* gen(): Generator<number, void, unknown> { yield 1; return; }` },
  { name: "namespace-merge-value", dts: ["function f(): number;", "const b", "function g(): string;"],
    src: `export namespace N {
  export function f(): number { return 1; }
}
export namespace N {
  export const b = 2;
}
export namespace N {
  export function g(): string { return "s"; }
}` },
  { name: "async-empty-array-return", dts: ["empty(): Promise<string[]>;"],
    src: `export async function empty(): Promise<string[]> { return []; }` },
  { name: "ambient-namespace-members", dts: ["const retries: number;", "function describe(): string;"],
    src: `export declare namespace Settings {
  const retries: number;
  function describe(): string;
}` },
  { name: "private-field-getter", dts: ["#private;", "get value(): number;"],
    src: `export class Box {
  #v = 0;
  get value() { return this.#v; }
}` },
  { name: "nested-object-method-annotation", dts: ["nested: { inner: { fn(x: number): string; }; };", "deep: { a: { b: { fn(x: number): string; }; }; };"],
    src: `export const nested = { inner: { fn(x: number): string { return String(x); } } };
export const deep = { a: { b: { fn(x: number): string { return String(x); } } } };` },
  { name: "array-of-function-return", dts: ["fns(): Array<(x: number) => string>;"],
    src: `export function fns(): Array<(x: number) => string> { return [(x) => String(x)]; }` },
  { name: "constructor-function-type", check: ["viaNew(C: any) => unknown throws TypeError", "viaAlias(C: any) => unknown throws TypeError"], checkNot: ["never"],
    dts: ["viaNew(C: new (x: number) => A): number;", "viaAlias(C: Ctor): number;"],
    src: `export interface A { a: number }
export type Ctor = new (x: number) => A;
export function viaNew(C: new (x: number) => A): number { return new C(1).a; }
export function viaAlias(C: Ctor): number { return new C(2).a; }` },
  { name: "construct-signature-member-access", check: ["make(c: any) => unknown throws TypeError"], checkNot: ["never"],
    dts: ["make(c: Ctor): string;"],
    src: `export interface Ctor {
  new (x: number): { m(): string };
}
export function make(c: Ctor): string { return new c(1).m(); }` },
  { name: "computed-key-annotation", dts: ["o10: { dyn: (x: number) => string", "o10b: { dyn: (x: number) => string", "o11: { 1: (x: number) => string"],
    src: `const k = "dyn";
export const o10 = { [k]: (x: number): string => String(x) };
export const o10b = { ["dyn"]: (x: number): string => String(x) };
export const o11 = { [1]: (x: number): string => String(x) };` },

  // ─── Route A（默认分析忽略 TS 注解）× dts 权威 / 钩子面 ─────────────────────
  // Route A：TS 输入的 check/test/纯 Abs export 只按剥除注解后的 JS 语义分析 ⇒ 这里的
  // check 期望钉「注解被忽略后的 JS 推断」（无约束形参 any、JS 默认值、may-throw）；
  // `.ts` 的 dts 面在 `--dts-authority auto` 下仍是 tsc 的声明文本（保留注解原文）。

  // Route A：类级类型参数注解不进入默认分析（check 按剥注解 JS：构造器 / 成员形参 any，
  // 成员体对 any 的操作按 JS 推断）；dts 面仍由 tsc 发射保留 <T>/<U>。类外引用 T 在
  // dts 闸门仍被拒绝。
  { name: "class-type-param-entry",
    check: ["Box(v: any) => Box", "Box.mT(f: any) => unknown throws TypeError", "Box.mU(f: any, u: any) => unknown throws TypeError", "Box.both(f: any) => unknown throws TypeError"],
    checkIssuesNot: ["nudo:annotation-unresolved"],
    dts: ["mT(f: (t: T) => T): T;", "mU<U>(f: (u: U) => U, u: U): U;", "both<U>(f: (t: T) => U): U;"],
    src: `export class Box<T> {
  constructor(public v: T) {}
  mT(f: (t: T) => T): T { return f(this.v); }
  mU<U>(f: (u: U) => U, u: U): U { return f(u); }
  both<U>(f: (t: T) => U): U { return f(this.v); }
}` },
  { name: "class-type-param-out-of-scope",
    check: ["other(f: any) => any"],
    checkIssuesNot: ["nudo:annotation-unresolved"],
    dtsRejected: ["nudo:dts-invalid", "TS2304: Cannot find name 'T'"],
    src: `export function other(f: (t: T) => T): T { return f; }` },

  // Route A：解构形参上的注解被忽略；只有 JS 默认值（`fieldDefaults`）才进入入口域。
  { name: "destructured-param-default",
    check: [
      "defPat({ a, b }: {  }) => number | string",
      "defPatTyped({ a, b }: {  }) => number | string",
      "defId(o: {  }) => number | string",
      "fieldDefaults({ a, b }: { a?: number, b?: string }) => number",
    ],
    checkIssuesNot: ["nudo:entry-may-throw"],
    dts: [
      "export declare function defPat({ a, b }?: Opts): number;",
      "export declare function fieldDefaults({ a, b }?: { a?: number | undefined; b?: string | undefined; }): number;",
    ],
    src: `export interface Opts { a?: number; b?: string }
export function defPat({ a, b } = {} as Opts): number { return (a ?? 0) + (b ?? "").length; }
export function defPatTyped({ a, b }: Opts = {}): number { return (a ?? 0) + (b ?? "").length; }
export function defId(o: Opts = {} as Opts): number { return (o.a ?? 0) + (o.b ?? "").length; }
export function fieldDefaults({ a = 1, b = "x" } = {}): number { return a + b.length; }` },

  // Route A：对象字面量方法仍以宿主对象为 receiver；形参注解被忽略 ⇒ delay 为 any
  // （模板插值按 JS 语义可能抛）。对照：裸函数里的 this 没有接收者。
  { name: "object-method-this-receiver",
    check: ["start(delay: any) => string throws TypeError", "stop() => \"svc\""],
    checkIssues: ["nudo:entry-may-throw"],
    checkIssuesNot: ["nudo:opaque-result"],
    dts: ["export declare const obj: { name: string; port: number; start(delay: number): string; stop(): string; };"],
    src: `export const obj = {
  name: "svc",
  port: 8080,
  start(delay: number) { return \`\${this.name}:\${delay}\`; },
  stop() { return this.name; },
};` },
  { name: "bare-this-function",
    check: ["loose() => never throws TypeError", "m() => \"svc\""],
    checkIssues: ["nudo:entry-may-throw"],
    dts: ["export declare function loose(): any;"],
    src: `export const obj = { name: "svc", m() { return this.name; } };
export function loose() { return this.name; }` },

  // Route A：对象类型里的迭代协议注解不进入默认分析 ⇒ check 形参 any；dts 仍保留
  // tsc 的接口声明。对照：只有 next() 类型同样不参与检查。
  { name: "interface-symbol-member",
    check: [
      "sum(xs: any) => number | string throws TypeError",
      "sumAsync(xs: any) => promise<number | string>",
      "sumInline(xs: any) => number | string throws TypeError",
      "sumDerived(xs: any) => number | string throws TypeError",
    ],
    checkIssues: ["nudo:entry-may-throw"],
    checkIssuesNot: ["nudo:annotation-unresolved"],
    dts: [
      "export declare function sum(xs: NumIter): number;",
      "export declare function sumAsync(xs: AsyncNums): Promise<number>;",
      "export declare function sumInline(xs: { [Symbol.iterator](): Iterator<number>; }): number;",
      "export declare function sumDerived(xs: Derived): number;",
    ],
    src: `interface NumIter { [Symbol.iterator](): Iterator<number> }
interface AsyncNums { [Symbol.asyncIterator](): AsyncIterator<number> }
interface Base { [Symbol.iterator](): Iterator<number> }
interface Derived extends Base { count: number }
export function sum(xs: NumIter): number { let s = 0; for (const x of xs) s += x; return s; }
export async function sumAsync(xs: AsyncNums): Promise<number> { let s = 0; for await (const x of xs) s += x; return s; }
export function sumInline(xs: { [Symbol.iterator](): Iterator<number> }): number { let s = 0; for (const x of xs) s += x; return s; }
export function sumDerived(xs: Derived): number { let s = 0; for (const x of xs) s += x; return s; }` },
  { name: "iterator-without-protocol",
    check: ["sumNextOnly(xs: any) => number | string throws TypeError"],
    checkIssues: ["nudo:entry-may-throw"],
    dts: ["export declare function sumNextOnly(xs: NextOnly): number;"],
    src: `interface NextOnly { next(): { value: number, done: boolean } }
export function sumNextOnly(xs: NextOnly): number { let s = 0; for (const x of xs) s += x; return s; }` },

  // Route A：构造签名注解不进入默认分析 ⇒ check 按 JS 推断（形参 any，成员调用
  // unknown / any 且可能抛）；dts 仍保留 tsc 的构造签名声明。
  { name: "interface-construct-signature",
    check: ["make(c: any) => unknown throws TypeError", "use(b: any) => string throws TypeError"],
    checkNot: ["never"],
    dts: ["export declare function make(c: Maker): string;", "export declare function use(b: Both): string;"],
    src: `export interface Maker { new (x: number): { m(): string } }
export interface Both { (x: number): string; new (x: number): { m(): number }; readonly tag: string }
export function make(c: Maker): string { return new c(1).m(); }
export function use(b: Both): string { return b(1) + b.tag + String(new b(2).m()); }` },
  { name: "construct-only-called-without-new",
    check: [
      "bare(c: any) => any throws TypeError",
      "newCallOnly(c: any) => unknown throws TypeError",
    ],
    checkIssues: ["nudo:entry-may-throw"],
    dts: ["export declare function bare(c: Maker): string;", "export declare function newCallOnly(c: CallOnly): string;"],
    src: `export interface Maker { new (x: number): { m(): string } }
export interface CallOnly { (x: number): string }
export function bare(c: Maker): string { return c(1); }
export function newCallOnly(c: CallOnly): string { return new c(1); }` },

  // Route A：TS lib 全局名注解不进入默认分析 ⇒ check 形参 any；dts 仍保留 tsc 的
  // 全局名声明。对照：lib 里没有的名字在 dts 有效性闸门仍被拒绝。
  { name: "host-global-brand-annotation",
    check: ["len(u: any) => any throws TypeError", "at(u: any, i: any) => 0 | any throws TypeError", "bufLen(b: any) => any throws TypeError", "viewLen(v: any) => any throws TypeError", "urlHref(u: any) => any throws TypeError", "errMsg(e: any) => any throws TypeError", "el(e: any) => 1"],
    checkIssues: ["nudo:entry-may-throw"],
    checkIssuesNot: ["nudo:annotation-unresolved"],
    dts: ["export declare function len(u: Uint8Array): number;", "export declare function errMsg(e: TypeError): string;", "export declare function el(e: HTMLElement): number;"],
    src: `export function len(u: Uint8Array): number { return u.length; }
export function at(u: Uint8Array, i: number): number { return u[i] ?? 0; }
export function bufLen(b: ArrayBuffer): number { return b.byteLength; }
export function viewLen(v: DataView): number { return v.byteLength; }
export function urlHref(u: URL): string { return u.href; }
export function errMsg(e: TypeError): string { return e.message; }
export function el(e: HTMLElement): number { return 1; }` },
  { name: "unknown-global-type-name",
    check: ["mystery(x: any) => any throws TypeError"],
    checkIssues: ["nudo:entry-may-throw"],
    checkIssuesNot: ["nudo:annotation-unresolved"],
    dtsRejected: ["nudo:dts-invalid", "TS2552: Cannot find name 'Uint9Array'"],
    src: `export function mystery(x: Uint9Array): number { return x.length; }` },

  // Route A：RegExp 形参注解不进入默认分析 ⇒ check 按 JS 推断（s / r 为 any）；dts
  // 仍保留 tsc 声明。对照：matchAll 的 flags 不可知仍表现为 may-throw。
  { name: "regexp-param-brand",
    check: ["matchParam(s: any, r: any) => [] | any throws TypeError", "replaceParam(s: any, r: any) => any throws TypeError", "replaceAllParam(s: any, r: any) => any throws TypeError", "splitParam(s: any, r: any) => any throws TypeError", "searchParam(s: any, r: any) => any throws TypeError", "execParam(s: any, r: any) => undefined | any throws TypeError"],
    checkIssues: ["nudo:entry-may-throw"],
    checkIssuesNot: ["nudo:annotation-unresolved"],
    dts: ["export declare function splitParam(s: string, r: RegExp): string[];", "export declare function execParam(s: string, r: RegExp): string | undefined;"],
    src: `export function matchParam(s: string, r: RegExp): string[] { return s.match(r) ?? []; }
export function replaceParam(s: string, r: RegExp): string { return s.replace(r, "x"); }
export function replaceAllParam(s: string, r: RegExp): string { return s.replaceAll(r, "x"); }
export function splitParam(s: string, r: RegExp): string[] { return s.split(r); }
export function searchParam(s: string, r: RegExp): number { return s.search(r); }
export function execParam(s: string, r: RegExp): string | undefined { return r.exec(s)?.[0]; }` },
  { name: "regexp-match-all-flags",
    check: ["matchAllParam(s: any, r: any) => any[] throws TypeError"],
    checkIssues: ["nudo:entry-may-throw"],
    dts: ["export declare function matchAllParam(s: string, r: RegExp): string[];"],
    src: `export function matchAllParam(s: string, r: RegExp): string[] { return [...s.matchAll(r)].map((m) => m[0]); }` },

  // Route A：`as const` / `satisfies` 与 `typeof` 注解不进入默认分析 ⇒ check 形参
  // any、返回 any 且可能抛；dts 仍保留 tsc 的 const / typeof 声明。
  { name: "as-const-typeof-annotation",
    check: ["use(x: any) => any throws TypeError"],
    checkIssues: ["nudo:entry-may-throw"],
    checkIssuesNot: ["nudo:annotation-unresolved"],
    dts: ["export declare const c: { readonly a: 1; };", "export declare function use(x: typeof c): number;"],
    src: `export const c = { a: 1 } as const;
export function use(x: typeof c): number { return x.a; }` },
  { name: "satisfies-typeof-annotation",
    check: ["use(x: any) => any throws TypeError"],
    checkIssues: ["nudo:entry-may-throw"],
    checkIssuesNot: ["nudo:annotation-unresolved"],
    dts: ["export declare const c: { a: number; };", "export declare function use(x: typeof c): number;"],
    src: `type Cfg = { a: number };
export const c = { a: 1 } satisfies Cfg;
export function use(x: typeof c): number { return x.a; }` },
  { name: "template-literal-annotation",
    check: ["takeTemplate(x: any) => any throws TypeError"],
    checkIssues: ["nudo:entry-may-throw"],
    checkIssuesNot: ["nudo:annotation-unresolved"],
    dts: ["export declare function takeTemplate(x: \`u\${number}\`): number;"],
    src: `export function takeTemplate(x: \`u\${number}\`): number { return x.length; }` },

  // Route A：迭代协议注解不进入默认分析 ⇒ check 形参 any、for…of / spread / for
  // await 按 JS 语义推断；dts 仍保留 tsc 的 Iterable / AsyncIterable 声明。
  { name: "iterable-annotation",
    check: ["sumIt(xs: any) => number | string throws TypeError", "spreadIt(xs: any) => any[] throws TypeError", "asyncSumIt(xs: any) => promise<number | string>"],
    checkIssues: ["nudo:entry-may-throw"],
    checkIssuesNot: ["nudo:annotation-unresolved"],
    dts: [
      "export declare function sumIt(xs: Iterable<number>): number;",
      "export declare function spreadIt(xs: Iterable<string>): string[];",
      "export declare function asyncSumIt(xs: AsyncIterable<number>): Promise<number>;",
    ],
    src: `export function sumIt(xs: Iterable<number>): number {
  let s = 0;
  for (const x of xs) s += x;
  return s;
}
export function spreadIt(xs: Iterable<string>): string[] {
  return [...xs];
}
export async function asyncSumIt(xs: AsyncIterable<number>): Promise<number> {
  let s = 0;
  for await (const x of xs) s += x;
  return s;
}` },

  // Route A：形参联合 / null 注解不进入默认分析 ⇒ check 形参 any、守卫断言对 any
  // 的窄化仍按 JS 推断；dts 仍保留 tsc 声明。对照：let 别名不展开。
  { name: "const-guard-alias",
    check: ["aliased(x: any) => string throws TypeError", "aliasedNeg(x: any) => string throws TypeError", "aliasedNull(o: any) => any | 0 throws TypeError"],
    checkIssues: ["nudo:entry-may-throw"],
    checkIssuesNot: ["nudo:annotation-unresolved"],
    dts: ["export declare function aliased(x: string | number): string;", "export declare function aliasedNull(o: { a: number; } | null): number;"],
    src: `export function inline(x: string | number): string {
  if (typeof x === "string") return x.toUpperCase();
  return String(x);
}
export function aliased(x: string | number): string {
  const ok = typeof x === "string";
  if (ok) return x.toUpperCase();
  return String(x);
}
export function aliasedNeg(x: string | number): string {
  const bad = typeof x !== "string";
  if (bad) return String(x);
  return x.toUpperCase();
}
export function aliasedNull(o: { a: number } | null): number {
  const has = o !== null;
  if (has) return o.a;
  return 0;
}` },
  { name: "let-guard-alias",
    check: ["aliasedLet(x: any) => any | string throws TypeError", "aliasedWritten(x: any) => unknown | \"5\" throws TypeError"],
    checkIssues: ["nudo:entry-may-throw"],
    checkIssuesNot: ["nudo:annotation-unresolved"],
    dts: ["export declare function aliasedLet(x: string | number): string;"],
    src: `export function aliasedLet(x: string | number): string {
  let ok = typeof x === "string";
  if (ok) return x.toUpperCase();
  return String(x);
}
export function aliasedWritten(x: string | number): string {
  const ok = typeof x === "string";
  x = 5;
  if (ok) return x.toUpperCase();
  return String(x);
}` },

  // Route A：`as any` 与形参注解都不进入默认分析 ⇒ check 形参 any、成员读 any 且
  // 可能抛；dts 仍保留 tsc 的形参声明。对照：真可能抛的 any 成员读仍报。
  { name: "as-any-on-known-domain",
    check: ["keep(o: any) => any throws TypeError", "cast1(o: any) => any throws TypeError", "cast2(o: any) => any throws TypeError"],
    checkIssues: ["nudo:entry-may-throw"],
    checkIssuesNot: ["nudo:annotation-unresolved"],
    dts: ["export declare function cast2(o: { a: number; }): any;"],
    src: `export function keep(o: { a: number }): number { return o.a; }
export function cast1(o: { a: number }): number { return (o as any).a; }
export function cast2(o: { a: number }): any { const x = o as any; return x.a; }` },
  { name: "as-any-may-throw",
    check: ["undefCast() => never throws TypeError", "declaredAny(o: any) => any throws TypeError"],
    checkIssues: ["nudo:entry-may-throw"],
    dts: ["export declare function declaredAny(o: any): number;"],
    src: `export function undefCast(): number { return (undefined as any).x; }
export function declaredAny(o: any): number { return o.x; }` },

  // Route A：联合 / 判别式注解不进入默认分析 ⇒ check 形参 any，三元 / switch 臂
  // 按 JS 推断；dts 仍保留 tsc 声明。
  { name: "expression-arm-guard",
    check: ["inTernary(x: any) => any | 0 throws TypeError", "inStringTernary(x: any) => string | any throws TypeError", "memberTernary(x: any) => any | \"n\" throws TypeError"],
    checkIssues: ["nudo:entry-may-throw"],
    checkIssuesNot: ["nudo:annotation-unresolved"],
    dts: ["export declare function inTernary(x: { a: number; } | { b: string; }): number;"],
    src: `export function inTernary(x: { a: number } | { b: string }): number { return "a" in x ? x.a : 0; }
export function inStringTernary(x: { a: number } | { b: string }): string { return "a" in x ? String(x.a) : x.b; }
export function memberTernary(x: { m: string | number }): string { return typeof x.m === "string" ? x.m.toUpperCase() : "n"; }
export function inAnd(x: { a: number } | { b: string }): number { return "a" in x && x.a > 0 ? x.a : 0; }` },
  { name: "typeof-object-fact-arm",
    check: ["inAfterObjectAndNull(o: any) => boolean", "keysAfterObjectAndNull(o: any) => number | 0", "nameAfterFunctionGuard(o: any) => string"],
    checkIssuesNot: ["nudo:entry-may-throw"],
    dts: ["export declare function nameAfterFunctionGuard(o: any): string;"],
    src: `export function inAfterObjectAndNull(o: any): boolean {
  if (typeof o === "object" && o !== null) return "x" in o;
  return false;
}
export function memberAfterObjectAndNull(o: any): number {
  if (o !== null && typeof o === "object") return o.length;
  return 0;
}
export function keysAfterObjectAndNull(o: any): number {
  if (typeof o === "object" && o !== null) return Object.keys(o).length;
  return 0;
}
export function nameAfterFunctionGuard(o: any): string {
  if (typeof o === "function") return o.name;
  return "";
}` },
  { name: "discriminant-literal-slot",
    check: ["disc(x: any) => any | 0 throws TypeError", "sw(x: any) => any | 0 throws TypeError"],
    checkIssues: ["nudo:entry-may-throw"],
    checkIssuesNot: ["nudo:annotation-unresolved"],
    dts: ["export declare function sw(x: U): number;"],
    src: `type U = { kind: "a"; a: number } | { kind: "b"; b: string };
export function disc(x: U): number {
  if (x.kind === "a") return x.a;
  return 0;
}
export function mayThrow(x: U): string {
  if (x.kind === "a") return String(x.a);
  return x.b;
}
export function sw(x: U): number {
  switch (x.kind) { case "a": return x.a; default: return 0; }
}` },

  // nudo 权威通道：`.ts` 输入显式落 nudo 权威时只发布**观测到的**声明（纯 Abs
  // 观测通道，不镜像 interface / 注解原文）；Route A 下默认分析忽略注解 ⇒ 无约束
  // 形参按观测为 unknown。TS 专有导出不发布，由 stderr / `--json` 的 unpublishedExports 点名。
  { name: "dts-authority-nudo", dtsArgs: ["--dts-authority", "nudo"], oracle: false,
    dts: ["// nudo:dts-authority nudo — requested by --dts-authority nudo", "@param e - unknown", "@returns unknown", "export declare function pick(e: unknown): unknown;"],
    src: `interface Base { id: number }
interface Ext extends Base { role: string }
export function pick(e: Ext): string { return e.role; }` },
  // JS 输入不经过 dts 权威：仍是 nudo 推断文本。
  { name: "js-input-nudo-inferred", ext: "js", oracle: false,
    check: ["add(a: any, b: any) => number | string throws TypeError", "greet(name: any) => string throws TypeError"],
    dts: ["export declare function add(a: unknown, b: unknown): number | string;", "export declare function greet(name: unknown): string;"],
    src: `export function add(a, b) { return a + b; }
export function greet(name) { return \`hi \${name}\`; }` },
];

type FailCode = "check-mismatch" | "dts-mismatch" | "dts-gate" | "dts-self-compile" | "consumer-compile" | "cli-error";
type FaceName = "check" | "dts" | "dts-self-compile" | "consumer-compile";
type FaceResult = { status: "pass" | "fail" | "skip"; detail?: string };
type CaseResult = {
  name: string;
  faces: Record<FaceName, FaceResult>;
  reasons: FailCode[];
  observations: Partial<Record<"check" | "dts" | "oracle" | FaceName, string>>;
};
type Exec = { status: number | null; stdout: string; stderr: string; error?: string };

let TMP = "";

function run(cmd: string, args: string[], timeout = 180_000): Promise<Exec> {
  return new Promise((resolvePromise) => {
    const child = spawn(cmd, args, { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let error: string | undefined;
    let settled = false;
    const finish = (status: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({ status, stdout, stderr, error });
    };
    const timer = setTimeout(() => {
      error = `timeout after ${timeout}ms`;
      child.kill("SIGKILL");
    }, timeout);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      error = err.message;
      finish(null);
    });
    child.on("close", (code) => {
      finish(code);
    });
  });
}

// 直接调用 tsx CLI：省掉每次 `pnpm exec` 的 ~0.6s 启动税；与 `pnpm run face:matrix` 同源。
const runCli = (args: string[]): Promise<Exec> => run(process.execPath, [TSX, CLI, ...args]);

/** 临时绝对路径会随 mkdtemp 漂移 ⇒ 观测文本里折成 `<tmp>`（基线不存文本，但 --json 可读）。 */
const sanitize = (text: string): string => text.split(TMP).join("<tmp>");

const tail = (text: string, lines = 4): string =>
  text.trim().split("\n").filter((l) => l.trim().length > 0).slice(-lines).join("\n");

const normalize = (text: string): string => text.replace(/\s+/g, " ").trim();

const missing = (text: string, expect: readonly string[]): string[] => {
  const norm = normalize(text);
  return expect.filter((e) => !norm.includes(normalize(e)));
};

// ---------------------------------------------------------------- faces

type CheckJson = {
  signatures?: Array<{ name: string; params: string[]; paramTypes?: string[]; display: string; abs: string }>;
  issues?: Array<{ code?: string }>;
};

type CheckFaceResult = { text?: string; issues?: string[]; error?: string };
type DtsFaceResult = { dts?: string; rejected?: string; exit?: number | null; error?: string };
type TscResult = { ok: boolean; output: string };

// 缓存存 Promise：并发 worker 命中同一个键时共享一次子进程（尤其重复 dts 的
// self/consumer 编译），失败路径同样被缓存，结果与串行版一致。
const checkCache = new Map<string, Promise<CheckFaceResult>>();
const dtsCache = new Map<string, Promise<DtsFaceResult>>();
const tscCache = new Map<string, Promise<TscResult>>();

/** 签名文本 = 名字 + 形参类型 + 返回面（display/abs），供 expectCheck 子串匹配。 */
function signatureText(json: CheckJson): string {
  return (json.signatures ?? [])
    .map((s) => `${s.name}(${s.params.map((p, i) => `${p}: ${s.paramTypes?.[i] ?? "?"}`).join(", ")}) => ${s.display}\nabs: ${s.abs}`)
    .join("\n");
}

function checkFace(source: string, fixture: string): Promise<CheckFaceResult> {
  const hit = checkCache.get(source);
  if (hit) return hit;
  const pending = (async (): Promise<CheckFaceResult> => {
    const res = await runCli(["check", "--json", fixture]);
    if (res.error) return { error: res.error };
    try {
      const json = JSON.parse(res.stdout.trim()) as CheckJson;
      if (!Array.isArray(json.signatures)) throw new Error("no signatures[] in check --json");
      return {
        text: signatureText(json),
        issues: (json.issues ?? []).map((i) => i.code).filter((c): c is string => !!c),
      };
    } catch (err) {
      return { error: `check --json unparsable (exit ${res.status}): ${(err as Error).message}${res.stderr.trim() ? `\n${tail(res.stderr)}` : ""}` };
    }
  })();
  checkCache.set(source, pending);
  return pending;
}

function dtsFace(c: Case, fixture: string, outDir: string): Promise<DtsFaceResult> {
  const hit = dtsCache.get(c.name);
  if (hit) return hit;
  const pending = (async (): Promise<DtsFaceResult> => {
    rmSync(outDir, { recursive: true, force: true });
    mkdirSync(outDir, { recursive: true });
    const res = await runCli(["export", fixture, "--format", "dts", "--out", outDir, ...(c.dtsArgs ?? [])]);
    if (res.error) return { error: res.error, exit: res.status };
    if (res.status !== 0) return { rejected: sanitize(`${res.stderr}${res.stdout}`.trim()), exit: res.status };
    const files = readdirSync(outDir).filter((f) => f.endsWith(".d.ts")).sort();
    if (files.length === 0) return { error: "export wrote no .d.ts", exit: res.status };
    return { dts: files.map((f) => readFileSync(join(outDir, f), "utf8")).join("\n"), exit: res.status };
  })();
  dtsCache.set(c.name, pending);
  return pending;
}

function tsc(key: string, args: string[]): Promise<TscResult> {
  const hit = tscCache.get(key);
  if (hit) return hit;
  const pending = (async (): Promise<TscResult> => {
    const res = await run(process.execPath, [TSC, ...args]);
    return { ok: res.status === 0, output: sanitize(`${res.stdout}${res.stderr}`.trim()) };
  })();
  tscCache.set(key, pending);
  return pending;
}

async function selfCompile(caseName: string, dts: string): Promise<{ ok: boolean; output: string }> {
  const file = join(TMP, "self", `${caseName}.d.ts`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, dts);
  return tsc(`self:${dts}`, [...TSC_FLAGS, file]);
}

/** 消费方只看到导出的 dts（`lib.d.ts`），default import 取导出 API（对 `export =` 也成立）。 */
const CONSUMER_SOURCE = `import api from "./lib.js";
export type Face = typeof api;
export const face: Face = api;
`;

async function consumerCompile(caseName: string, dts: string): Promise<{ ok: boolean; output: string }> {
  const dir = join(TMP, "consumer", caseName);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "lib.d.ts"), dts);
  writeFileSync(join(dir, "use.ts"), CONSUMER_SOURCE);
  return tsc(`consumer:${dts}`, [...TSC_FLAGS, join(dir, "use.ts")]);
}

/** tsc `--declaration` oracle：只观测「正确声明」长什么样，不参与判定。 */
async function oracleFace(caseName: string, fixture: string): Promise<string | undefined> {
  const outDir = join(TMP, "oracle", caseName);
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  // 与编译面同一套解析口径，但换 `--declaration`（`--noEmit` 不能与 emit 同用）。
  await tsc(`oracle:${caseName}`, [...TSC_FLAGS.filter((f) => f !== "--noEmit"), "--declaration", "--emitDeclarationOnly", "--outDir", outDir, fixture]);
  const file = join(outDir, `${caseName}.d.ts`);
  return existsSync(file) ? readFileSync(file, "utf8") : undefined;
}

// ---------------------------------------------------------------- runner

async function runCase(c: Case, fixture: string): Promise<CaseResult> {
  const faces: Record<FaceName, FaceResult> = { check: { status: "skip" }, dts: { status: "skip" }, "dts-self-compile": { status: "skip" }, "consumer-compile": { status: "skip" } };
  const reasons = new Set<FailCode>();
  const observations: CaseResult["observations"] = {};

  if (c.check || c.checkIssues?.length || c.checkIssuesNot?.length) {
    const res = await checkFace(c.src, fixture);
    if (res.error) {
      faces.check = { status: "fail", detail: res.error };
      reasons.add("cli-error");
    } else {
      observations.check = res.text;
      const gone = c.check ? missing(res.text ?? "", c.check) : [];
      const forbidden = (c.checkNot ?? []).filter((s) => (res.text ?? "").includes(s));
      const absentIssues = (c.checkIssues ?? []).filter(
        (code) => !(res.issues ?? []).includes(code),
      );
      const presentIssues = (c.checkIssuesNot ?? []).filter((code) => (res.issues ?? []).includes(code));
      const bad = [
        ...gone.map((s) => `missing: ${s}`),
        ...forbidden.map((s) => `forbidden: ${s}`),
        ...absentIssues.map((s) => `missing issue: ${s}`),
        ...presentIssues.map((s) => `forbidden issue: ${s}`),
      ];
      faces.check = bad.length > 0 ? { status: "fail", detail: bad.join(" | ") } : { status: "pass" };
      if (bad.length > 0) reasons.add("check-mismatch");
    }
  }

  const exported = await dtsFace(c, fixture, join(TMP, "out", c.name));
  if (c.dtsRejected) {
    // 有效性闸门：拒绝落盘才是对的结论（exit ≠ 0 + 指定归因行）；产物两面无从谈起。
    const text = exported.error ?? exported.rejected ?? "";
    const gone = missing(text, c.dtsRejected);
    const refused = exported.error === undefined && exported.exit !== 0 && exported.exit !== null;
    const bad = [
      ...(refused ? [] : [`export did not refuse (exit ${exported.exit ?? "n/a"}): ${tail(text) || exported.error || ""}`]),
      ...gone.map((s) => `missing: ${s}`),
    ];
    faces.dts = bad.length > 0 ? { status: "fail", detail: bad.join(" | ") } : { status: "pass" };
    if (bad.length > 0) reasons.add(exported.error ? "cli-error" : "dts-gate");
    observations.dts = text;
    return { name: c.name, faces, reasons: [...reasons].sort(), observations };
  }
  if (exported.error) {
    faces.dts = { status: "fail", detail: exported.error };
    reasons.add("cli-error");
  } else {
    const dts = exported.dts ?? "";
    observations.dts = dts;
    if (c.dts) {
      const gone = missing(dts, c.dts);
      faces.dts = gone.length > 0 ? { status: "fail", detail: `missing: ${gone.join(" | ")}` } : { status: "pass" };
      if (gone.length > 0) reasons.add("dts-mismatch");
      // oracle 是 tsc 对**源文件**的声明发射：legacy 通道（dtsArgs）与 JS 输入没有可比对象。
      if (!c.dtsArgs && !c.ext) observations.oracle = await oracleFace(c.name, fixture);
    }
    const self = await selfCompile(c.name, dts);
    observations["dts-self-compile"] = self.output;
    faces["dts-self-compile"] = self.ok ? { status: "pass" } : { status: "fail", detail: tail(self.output) };
    if (!self.ok) reasons.add("dts-self-compile");
    const consumer = await consumerCompile(c.name, dts);
    observations["consumer-compile"] = consumer.output;
    faces["consumer-compile"] = consumer.ok ? { status: "pass" } : { status: "fail", detail: tail(consumer.output) };
    if (!consumer.ok) reasons.add("consumer-compile");
  }

  return { name: c.name, faces, reasons: [...reasons].sort(), observations };
}

// ---------------------------------------------------------------- baseline

type Baseline = { version: number; cases: Record<string, FailCode[]> };

function readBaseline(): Baseline | null {
  if (!existsSync(BASELINE)) return null;
  const raw = JSON.parse(readFileSync(BASELINE, "utf8")) as Baseline;
  if (!raw || typeof raw.cases !== "object" || raw.cases === null) throw new Error("baseline missing `cases` object");
  return raw;
}

function writeBaseline(results: readonly CaseResult[]): void {
  const cases: Record<string, string[]> = {};
  for (const name of results.map((r) => r.name).sort()) {
    cases[name] = results.find((r) => r.name === name)?.reasons ?? [];
  }
  const doc = {
    version: 1,
    note: "构造 × 面矩阵的迁移棘轮：键 = case 名，值 = 已知失败原因码。Phase 2/3 每收敛一个决策就 --update 删对应行。",
    cases,
  };
  mkdirSync(dirname(BASELINE), { recursive: true });
  writeFileSync(BASELINE, `${JSON.stringify(doc, null, 2)}\n`);
}

// ---------------------------------------------------------------- main

const FACE_OF: Record<FailCode, FaceName> = {
  "check-mismatch": "check",
  "dts-mismatch": "dts",
  "dts-gate": "dts",
  "dts-self-compile": "dts-self-compile",
  "consumer-compile": "consumer-compile",
  "cli-error": "check",
};

/** 有界并发：按输入顺序收集结果，每个 case 独占自己的临时目录/缓存键。 */
async function mapPool<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await fn(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

async function main(): Promise<number> {
  const args = new Set(process.argv.slice(2));
  for (const arg of args) {
    if (arg !== "--update" && arg !== "--json") {
      console.error(`face-matrix: unknown flag ${arg}`);
      return 2;
    }
  }
  const update = args.has("--update");
  const asJson = args.has("--json");
  if (!existsSync(CLI) || !existsSync(TSX) || !existsSync(TSC)) {
    console.error(`face-matrix: missing ${existsSync(CLI) ? (existsSync(TSX) ? "tsc" : "tsx CLI") : "CLI entry"}; repo layout changed?`);
    return 2;
  }

  TMP = mkdtempSync(join(tmpdir(), "nudo-face-matrix-"));
  const srcDir = join(TMP, "src");
  mkdirSync(srcDir, { recursive: true });
  const fixtureOf = (c: Case): string => join(srcDir, `${c.name}.${c.ext ?? "ts"}`);
  for (const c of CASES) writeFileSync(fixtureOf(c), c.src);

  const jobs = Math.min(8, Math.max(1, availableParallelism()));
  const results = await mapPool(CASES, jobs, (c) => runCase(c, fixtureOf(c)));

  // expectDts 必须能在 tsc oracle 里找到，否则是语料漂移（只告警，不判失败）。
  const warnings: string[] = [];
  for (let i = 0; i < CASES.length; i += 1) {
    const oracle = results[i].observations.oracle;
    if (!CASES[i].dts || CASES[i].oracle === false || !oracle) continue;
    const gone = missing(oracle, CASES[i].dts!);
    if (gone.length > 0) warnings.push(`${CASES[i].name}: expectDts absent from tsc oracle: ${gone.join(" | ")}`);
  }

  const totalFailures = results.reduce((n, r) => n + r.reasons.length, 0);
  const current = new Map(results.map((r) => [r.name, r.reasons] as const));
  let baseline: Baseline | null = null;
  const fixed: string[] = [];
  const added: string[] = [];
  const stale: string[] = [];
  let knownFailures = totalFailures;

  if (!update) {
    try {
      baseline = readBaseline();
    } catch (err) {
      console.error(`face-matrix: cannot read baseline: ${(err as Error).message}`);
      return 2;
    }
    if (!baseline) {
      console.error(`face-matrix: no baseline at ${relative(ROOT, BASELINE)}; run \`pnpm run face:matrix --update\``);
      return 2;
    }
    knownFailures = Object.values(baseline.cases).reduce((n, rs) => n + rs.length, 0);
    for (const [name, oldReasons] of Object.entries(baseline.cases)) {
      const now = current.get(name);
      if (!now) {
        stale.push(name);
        continue;
      }
      for (const reason of oldReasons) if (!now.includes(reason)) fixed.push(`${name} ${reason}`);
    }
    for (const [name, nowReasons] of current) {
      const old = new Set(baseline.cases[name] ?? []);
      for (const reason of nowReasons) if (!old.has(reason)) added.push(`${name} ${reason}`);
    }
  }

  const exitCode = update ? 0 : stale.length > 0 ? 2 : added.length > 0 ? 1 : 0;

  if (asJson) {
    console.log(JSON.stringify({
      ok: exitCode === 0,
      cases: CASES.length,
      failures: totalFailures,
      knownFailures,
      newFailures: added,
      fixed,
      stale,
      updated: update,
      warnings,
      baseline: relative(ROOT, BASELINE),
      results: results.map((r) => ({ name: r.name, reasons: r.reasons, faces: r.faces, observations: r.observations })),
    }, null, 2));
  } else {
    for (const warning of warnings) console.error(`warn: ${warning}`);
    for (const entry of fixed) console.log(`FIXED ${entry}`);
    for (const name of stale) console.error(`STALE ${name} (baseline case not in corpus)`);
    if (update) {
      console.log(`${CASES.length} cases, ${totalFailures} known failures, baseline updated`);
    } else {
      for (const entry of added) {
        const name = entry.split(" ")[0];
        const reason = entry.slice(name.length + 1) as FailCode;
        const result = results.find((r) => r.name === name);
        const face = result?.faces[FACE_OF[reason]];
        const detail = face?.detail ?? (reason === "cli-error" ? result?.faces.dts.detail : undefined);
        console.log(`NEW ${entry}${detail ? `\n  ${detail.split("\n").join("\n  ")}` : ""}`);
      }
      console.log(`${CASES.length} cases, ${knownFailures} known failures, ${added.length} new`);
      if (added.length === 0 && stale.length === 0 && fixed.length > 0) {
        console.log("baseline can shrink: run `pnpm run face:matrix --update`");
      }
    }
  }

  if (update) writeBaseline(results);
  return exitCode;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  },
);

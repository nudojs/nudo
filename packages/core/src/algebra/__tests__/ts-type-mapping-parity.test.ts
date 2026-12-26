/**
 * TS 类型注解映射的**单层一致性钉**。类型文本入口（`absTypeForTsTypeText`）
 * 与源码注解节点入口（`absTypeForTsTypeNode`）是同一个节点折叠器的两个
 * 入口：文本入口先把文本解析成类型节点（`tsTypeNodeOfText`）再折叠，节点
 * 入口直接拿源码 AST 上的注解节点。
 *
 * 此前文本面是一套正则切分器，节点面是另一套：同一段注解在
 * 只有文本旁路的面（emit / 谓词 / lsp）与 AST 消费方映射出不同的域——单引号
 * 字面量联合读成垃圾字面量、mapped type 摊成 `{ }`、数字键 / 计算键成员与
 * 注释隔开的成员整段丢失。正则切分器已删除；本文件钉住「只剩一层」：
 *
 * - 每个语料格 × 每个环境变体：文本入口与源码注解节点入口给出同一个域
 *   （`formatAbs` / 置信 / 来源全等），或同为本就不映射的构造；
 * - 带展示串钉（`expect`）的格：文本入口在**能映射的每个环境变体**下展示串
 *   逐字相等（`undefined` = 哪个环境都不映射）；带 `everyEnv` 的格在每个列出的
 *   环境变体下都必须映射并相等；
 * - 同一份声明事实的三种形态（同文件声明 / 仅文本的导入表 / 文本 + 节点
 *   导入表）互相一致：前一种形态能解析的引用，后一种给同一个域。
 *
 * 环境变体：无环境 / 同文件具名声明 / 仅文本的导入表 / 文本 + 节点导入表。
 *
 * Invariants:
 * - 文本入口 ≡ 源码注解节点入口（同一折叠器，不随入口形态分叉）；
 * - 声明事实的形态（同文件 / 导入表）只决定「能不能解析」，不改变解析出的域；
 * - 不合法的 TS 类型文本不映射（不猜）。
 */
import { describe, expect, it } from "vitest";
import { provenanceOf, type Abs } from "../abs.ts";
import { formatAbs } from "../format/format.ts";
import { parseSource } from "../parse-source.ts";
import {
  absTypeForTsTypeNode,
  absTypeForTsTypeText,
  importedTypesForSource,
  sameFileAnnotationEnv,
  tsTypeNodeOfText,
  type AnnotationEnv,
} from "../contract/ts-type-shape.ts";

type EnvName = "none" | "same" | "textImport" | "nodeImport";
type Cell = {
  cat: string;
  text: string;
  /** 返回位专用语法（类型谓词 / `asserts` / `this`）。 */
  pos?: "return";
  /** 只在这些环境变体下跑（依赖名字解析的构造）。 */
  envs?: readonly EnvName[];
  /**
   * 文本入口的展示串钉（空白折叠）：在能映射的每个环境变体下逐字相等；
   * `undefined` = 哪个环境都不映射。不写 = 只钉两个入口一致。
   */
  expect?: string;
  /**
   * 文本表承载得了的声明事实（interface / class / enum）：列出的**每个**环境
   * 变体都必须给出展示串钉——只有带节点的变体能解析、仅文本的变体静默不映射，
   * 等于文本面缺了一角（两个入口一起不映射，一致性钉看不见）。
   */
  everyEnv?: true;
};

const ENVS: readonly EnvName[] = ["none", "same", "textImport", "nodeImport"];
const NAMED_ENVS: readonly EnvName[] = ["same", "textImport", "nodeImport"];
/** 别名 / 泛型别名只有声明节点可解析（仅文本的导入表不带别名）。 */
const DECL_ENVS: readonly EnvName[] = ["same", "nodeImport"];

/** 被导入文件：具名声明 / 别名链 / 泛型别名 / 值（`typeof`）。 */
const DEP = `
export interface User { name: string; age?: number; readonly id: number; greet(g: string): string }
export interface Base { name: string }
export interface Base2 { extra: boolean }
export interface Base2Sub extends Base2 { own: number }
export interface Admin extends Base { role: string }
export interface Admin2 extends Admin { x: number }
export interface AdminBase extends Missing {}
export interface Empty {}
export type Alias = User;
export type Alias2 = Alias;
export type Chain = Alias2 & { extra: boolean };
export type Union = "a" | "b";
export type Lit = "lit";
export type Recursive = { next: Recursive | null; value: number };
export type Generic<T> = { value: T };
export type Pair<A, B> = { a: A; b: B };
export type WithDefault<T = string> = { v: T };
export type CallSig = { (x: number): string };
export type Idx = { [k: string]: number };
export type Keyed = { a: 1; b: 2 };
export type SelfRef = { self: SelfRef };
export type A = { a: number };
export type B = { b: string };
export class Cat { name = "x"; meow(): string { return "m"; } }
export enum Color { Red, Green = "g" }
export const cfg = { port: 3000, name: "x", nested: { on: true } };
export const holder = { inner: { "@@tag": { k: "a", v: 1 }, "utf-8": true } };
export function fn(x: number): string { return String(x); }
`;

const SAME_PRELUDE = DEP.replace(/export /g, "");
const IMPORT_LINE =
  'import type { User, Base, Base2, Base2Sub, Admin, Admin2, AdminBase, Empty, Alias, Alias2, Chain, Union, Lit, Recursive, Generic, Pair, WithDefault, CallSig, Idx, Keyed, SelfRef, A, B, Cat, Color, cfg, fn } from "./dep.ts";\n';

const CELLS: readonly Cell[] = [
  // ---- 关键字
  { cat: "关键字", text: "string", expect: "string #exact" },
  { cat: "关键字", text: "number", expect: "number #exact" },
  { cat: "关键字", text: "boolean", expect: "boolean #exact" },
  { cat: "关键字", text: "bigint", expect: "bigint #exact" },
  { cat: "关键字", text: "symbol", expect: "symbol #exact" },
  { cat: "关键字", text: "any", expect: "any #exact" },
  { cat: "关键字", text: "unknown", expect: "unknown #exact" },
  { cat: "关键字", text: "never", expect: "never #exact" },
  { cat: "关键字", text: "object", expect: "{ } #exact" },
  { cat: "关键字", text: "null", expect: "null #exact" },
  { cat: "关键字", text: "undefined", expect: "undefined #exact" },
  { cat: "关键字", text: "void", expect: "undefined #exact" },
  // Abs 没有多态 this 维度：取 any（不约束域）。
  { cat: "关键字", text: "this", expect: "any #exact" },
  // ---- 字面量
  { cat: "字面量类型", text: '"a"', expect: '"a" #exact' },
  { cat: "字面量类型", text: "'b'", expect: '"b" #exact' },
  { cat: "字面量类型", text: "42", expect: "42 #exact" },
  { cat: "字面量类型", text: "-1", expect: "-1 #exact" },
  { cat: "字面量类型", text: "0xff", expect: "255 #exact" },
  { cat: "字面量类型", text: "1_000", expect: "1000 #exact" },
  { cat: "字面量类型", text: "1.5e3", expect: "1500 #exact" },
  { cat: "字面量类型", text: "true", expect: "true #exact" },
  { cat: "字面量类型", text: "false", expect: "false #exact" },
  { cat: "字面量类型", text: "10n", expect: "10n #exact" },
  { cat: "字面量类型", text: "-10n", expect: "-10n #exact" },
  { cat: "字面量类型", text: "0xffn", expect: "255n #exact" },
  { cat: "字面量类型", text: "1_000n", expect: "1000n #exact" },
  // 无插值的模板字面量类型：字面量。
  { cat: "字面量类型", text: "`tpl`", expect: '"tpl" #exact' },
  { cat: "字面量类型", text: "`a${string}b`", expect: "string #exact" },
  { cat: "字面量类型", text: "'a' | \"b\" | `c`", expect: '"a" | "b" | "c" #exact' },
  { cat: "字面量类型", text: "'it\\'s'", expect: "\"it's\" #exact" },
  // ---- 数组 / readonly
  { cat: "数组", text: "string[]", expect: "string[] #exact" },
  { cat: "数组", text: "number[][]", expect: "number[][] #exact" },
  { cat: "数组", text: "Array<string>", expect: "string[] #exact" },
  // 只读维度不进 formatAbs 展示串；Abs 形状上的 readonly 由下方只读容器用例直接钉住。
  { cat: "数组", text: "ReadonlyArray<number>", expect: "number[] #exact" },
  { cat: "数组", text: "(string | number)[]", expect: "(string | number)[] #exact" },
  { cat: "readonly", text: "readonly string[]", expect: "string[] #exact" },
  { cat: "readonly", text: "readonly [string, number]", expect: "[string, number] #exact" },
  { cat: "数组", text: "Promise<string>[]", expect: "promise<string>[] #exact" },
  // ---- 元组
  { cat: "元组", text: "[string, number]", expect: "[string, number] #exact" },
  { cat: "元组", text: "[]", expect: "[] #exact" },
  { cat: "元组", text: "[string]", expect: "[string] #exact" },
  { cat: "元组", text: "[string, number?]", expect: "[string] | [string, number | undefined] #exact" },
  {
    cat: "元组",
    text: "[string, number?, boolean?]",
    expect: "[string] | [string, number | undefined] | [string, number | undefined, boolean | undefined] #exact",
  },
  { cat: "元组", text: "[x: string, y: number]", expect: "[string, number] #exact" },
  { cat: "元组", text: "[x: string, y?: number]", expect: "[string] | [string, number | undefined] #exact" },
  { cat: "元组", text: "[string, ...number[]]", expect: "[string, ...number[]] #exact" },
  { cat: "元组", text: "[...string[]]", expect: "string[] #exact" },
  { cat: "元组", text: "[...string[], number]", expect: "(number | string)[] #exact" },
  // rest 位上的元组：内层元组结构保留。
  { cat: "元组", text: "[...[string, number]]", expect: "[string, number] #exact" },
  { cat: "元组", text: "[number, ...[string, boolean]]", expect: "[number, string, boolean] #exact" },
  { cat: "元组", text: "[...[string, ...number[]]]", expect: "[string, ...number[]] #exact" },
  { cat: "元组", text: "[string, ...number, boolean]", expect: "undefined" },
  {
    cat: "元组",
    text: "[a: string, b?: number, ...rest: boolean[]]",
    expect: "[string, ...boolean[]] | [string, number | undefined, ...boolean[]] #exact",
  },
  { cat: "元组", text: "[[string, number], boolean]", expect: "[[string, number], boolean] #exact" },
  { cat: "元组", text: "Readonly<[string, number]>", expect: "[string, number] #exact" },
  {
    cat: "元组",
    text: "[a?: 1, b?: 2, c?: 3, d?: 4, e?: 5, f?: 6, g?: 7, ...number[]]",
    expect: "(1 | undefined | 2 | 3 | 4 | 5 | 6 | 7 | number)[] #exact",
  },
  {
    cat: "元组",
    text: "[a?: 1, b?: 2, ...number[]]",
    expect: "[...number[]] | [1 | undefined, ...number[]] | [1 | undefined, 2 | undefined, ...number[]] #exact",
  },
  { cat: "元组", text: "[...Set<string>]", expect: "undefined" },
  { cat: "元组", text: "[...number[], string[]]", expect: "(string[] | number)[] #exact" },
  { cat: "元组", text: "[x: string, y: number, z: boolean]", expect: "[string, number, boolean] #exact" },
  { cat: "元组", text: "[Map<string, number>]" },
  { cat: "元组", text: "[string, ...Map<string, number>[]]" },
  { cat: "元组", text: "[...(10n | 20n)[]]", expect: "(10n | 20n)[] #exact" },
  // ---- 联合
  { cat: "联合", text: "string | number", expect: "string | number #exact" },
  { cat: "联合", text: "string | null", expect: "string | null #exact" },
  { cat: "联合", text: "number | undefined", expect: "number | undefined #exact" },
  { cat: "联合", text: '"a" | "b" | "c"', expect: '"a" | "b" | "c" #exact' },
  { cat: "联合", text: "string | number | boolean | bigint | symbol", expect: "string | number | boolean | bigint | symbol #exact" },
  { cat: "联合", text: "string | { a: number }", expect: "string | { a: number } #exact" },
  { cat: "联合", text: "null | undefined", expect: "null | undefined #exact" },
  { cat: "联合", text: "string | any", expect: "string | any #exact" },
  { cat: "联合", text: "string | never", expect: "string | never #exact" },
  { cat: "联合", text: "string | unknown", expect: "string | unknown #exact" },
  { cat: "联合", text: "Map<string, number> | undefined" },
  { cat: "联合", text: "A | B", envs: NAMED_ENVS, expect: "{ a: number } | { b: string } #exact" },
  // 单引号字面量联合：与双引号同域。
  { cat: "联合", text: "'a' | 'b'", expect: '"a" | "b" #exact' },
  // `keyof` 比 `|` 绑定紧：`keyof A | B` = `(keyof A) | B`。
  { cat: "联合", text: "keyof A | B", envs: NAMED_ENVS, expect: '"a" | { b: string } #exact' },
  // ---- 交叉
  { cat: "交叉", text: "{ a: number } & { b: string }", expect: "{ a: number, b: string } #exact" },
  { cat: "交叉", text: "{ a: number } & { a: string }", expect: "{ a: string } #exact" },
  { cat: "交叉", text: "string & number", expect: "undefined" },
  { cat: "交叉", text: "any & { a: number }", expect: "{ a: number } #exact" },
  { cat: "交叉", text: "{ a: number } & any", expect: "{ a: number } #exact" },
  { cat: "交叉", text: "{ a: number } & { b: string } & { c: boolean }", expect: "{ a: number, b: string, c: boolean } #exact" },
  { cat: "交叉", text: "{ a: number } & string", expect: "undefined" },
  { cat: "交叉", text: "A & { c: boolean }", envs: NAMED_ENVS, expect: "{ a: number, c: boolean } #exact" },
  { cat: "交叉", text: "A & B", envs: NAMED_ENVS, expect: "{ a: number, b: string } #exact" },
  // ---- 对象
  { cat: "对象", text: "{}", expect: "{ } #exact" },
  { cat: "对象", text: "{ }", expect: "{ } #exact" },
  { cat: "对象", text: "{ a: number }", expect: "{ a: number } #exact" },
  { cat: "对象", text: "{ a: number; b: string }", expect: "{ a: number, b: string } #exact" },
  { cat: "对象", text: "{ a: number, b: string }", expect: "{ a: number, b: string } #exact" },
  { cat: "对象", text: "{ a?: number }", expect: "{ a?: number } #exact" },
  { cat: "对象", text: "{ readonly a: number }", expect: "{ a: number } #exact" },
  { cat: "对象", text: "{ a: { b: { c: string } } }", expect: "{ a: { b: { c: string } } } #exact" },
  { cat: "对象", text: '{ "quoted": number }', expect: "{ quoted: number } #exact" },
  { cat: "对象", text: '{ "a-b": number }', expect: '{ "a-b": number } #exact' },
  // 数字键 / 计算键成员。
  { cat: "对象", text: "{ 0: number }", expect: '{ "0": number } #exact' },
  { cat: "对象", text: "{ 1: number }", expect: '{ "1": number } #exact' },
  { cat: "对象", text: "{ 0xff: number }", expect: '{ "255": number } #exact' },
  { cat: "对象", text: "{ 1_000: string }", expect: '{ "1000": string } #exact' },
  { cat: "对象", text: "{ [-1]: number }", expect: "{ } #exact" },
  { cat: "对象", text: "{ [1 + 1]: string }", expect: "{ } #exact" },
  { cat: "对象", text: "{ ['a' + 'b']: number }", expect: "{ } #exact" },
  { cat: "对象", text: "{ [key]: number }", expect: "{ key: number } #exact" },
  { cat: "对象", text: "{ a: number; m(x: string): boolean }", expect: "{ a: number, m: (string) => boolean } #exact" },
  { cat: "对象", text: "{ m(x: string, y?: number): boolean }", expect: "{ m: (string, y?: number) => boolean } #exact" },
  { cat: "对象", text: "{ m?(x: string): boolean }", expect: "{ m?: (string) => boolean } #exact" },
  { cat: "对象", text: "{ m<T>(x: T): T }", expect: "{ m: (any) => any } #exact" },
  { cat: "对象", text: "{ m(...xs: number[]): number }", expect: "{ m: (number[]) => number } #exact" },
  { cat: "对象", text: "{ (x: number): string }", expect: "(number) => string #path" },
  { cat: "对象", text: "{ (x: number): string; prop: boolean }", expect: "(number) => string #path" },
  { cat: "对象", text: "{ new (x: number): { a: number } }", expect: "new (number) => { a: number } #path" },
  { cat: "对象", text: "{ new (x: number): string; (x: string): number }", expect: "(string) => number #path" },
  { cat: "对象", text: "{ get x(): number }", expect: "{ x: number } #exact" },
  { cat: "对象", text: "{ set x(v: number) }", expect: "{ x: number } #exact" },
  { cat: "对象", text: "{ get x(): number; set x(v: number) }", expect: "{ x: number } #exact" },
  { cat: "对象", text: "{ get x(): number; set x(v: string) }", expect: "{ x: number } #exact" },
  { cat: "对象", text: "{ get ['k'](): number }", expect: "{ k: number } #exact" },
  { cat: "对象", text: "{ get x(): number; readonly y: string }", expect: "{ x: number, y: string } #exact" },
  { cat: "对象", text: "{ [k: string]: number }", expect: "{ [k: string]: number } #exact" },
  { cat: "对象", text: "{ readonly [k: string]: number }", expect: "{ [k: string]: number } #exact" },
  { cat: "对象", text: "{ [k: string]: number; a: number }", expect: "{ a: number, [k: string]: number } #exact" },
  { cat: "对象", text: "{ [k: number]: string }", expect: "{ [k: number]: string } #exact" },
  // 索引键里的单引号字面量联合。
  { cat: "对象", text: "{ [k: 'a' | 'b']: string }", expect: '{ [k: "a" | "b"]: string } #exact' },
  { cat: "对象", text: "{ [Symbol.iterator](): number }", expect: '{ "@@iterator": () => number } #exact' },
  {
    cat: "对象",
    text: "{ [Symbol.iterator](): Iterator<string> }",
    expect: '{ "@@iterator": () => { next: () => ?, "@@iterator"?: () => …cycle } } #exact',
  },
  { cat: "对象", text: "{ [Symbol.asyncIterator](): number }", expect: '{ "@@asyncIterator": () => number } #exact' },
  { cat: "对象", text: "{ [key: string]: unknown }", expect: "{ [k: string]: unknown } #exact" },
  { cat: "对象", text: "{ readonly a: number; readonly b?: string }", expect: "{ a: number, b?: string } #exact" },
  { cat: "对象", text: "{ fn: (x: number) => string }", expect: "{ fn: (number) => string } #exact" },
  { cat: "对象", text: "{ fn: new (x: number) => string }", expect: "{ fn: new (number) => string } #exact" },
  { cat: "对象", text: "{ a: number; (): void }", expect: "() => undefined #path" },
  { cat: "对象", text: "{ (): void }", expect: "() => undefined #path" },
  { cat: "对象", text: "{ new (): void }", expect: "new () => undefined #path" },
  { cat: "对象", text: "{ m(): void }", expect: "{ m: () => undefined } #exact" },
  { cat: "对象", text: "{ m(this: { a: number }, x: string): number }", expect: "{ m: (string) => number } #exact" },
  { cat: "对象", text: "{ m: Map<string, number> }" },
  { cat: "对象", text: "{ m(x: Map<string, number>): Set<string> }" },
  { cat: "对象", text: "{ a: number; m: Map<string, number> }[string]" },
  // 成员间的 JSDoc / 行注释 / 块注释。
  { cat: "对象", text: "{ name: string; /** c */ arity: number; }", expect: "{ name: string, arity: number } #exact" },
  { cat: "对象", text: "{ /** d */ a: number }", expect: "{ a: number } #exact" },
  { cat: "对象", text: "{\n  // c\n  a: number;\n}", expect: "{ a: number } #exact" },
  {
    cat: "对象",
    text: "{\n  /** doc */\n  a: number;\n  // line\n  b: string;\n  /* block */ c: boolean;\n}",
    expect: "{ a: number, b: string, c: boolean } #exact",
  },
  { cat: "对象", text: "{\n  a: number;\n  b: string;\n}", expect: "{ a: number, b: string } #exact" },
  // ---- 函数类型
  { cat: "函数类型", text: "() => string", expect: "() => string #path" },
  { cat: "函数类型", text: "(x: number) => string", expect: "(number) => string #path" },
  { cat: "函数类型", text: "(x?: number) => string", expect: "(x?: number) => string #path" },
  { cat: "函数类型", text: "(x: number, y?: string) => void", expect: "(number, y?: string) => undefined #path" },
  { cat: "函数类型", text: "(...xs: number[]) => number", expect: "(number[]) => number #path" },
  { cat: "函数类型", text: "(...xs: [string, number]) => void", expect: "([string, number]) => undefined #path" },
  { cat: "函数类型", text: "(this: { a: number }, x: string) => number", expect: "(string) => number #path" },
  { cat: "函数类型", text: "(x: number) => (y: string) => boolean", expect: "(number) => (string) => boolean #path" },
  { cat: "函数类型", text: "(x: number | string) => boolean | undefined", expect: "(number | string) => boolean | undefined #path" },
  { cat: "函数类型", text: "(cb: (x: number) => void) => void", expect: "((number) => undefined) => undefined #path" },
  { cat: "函数类型", text: "(x: { a: number }) => { b: string }", expect: "({ a: number }) => { b: string } #path" },
  { cat: "函数类型", text: "(x: T) => T", envs: NAMED_ENVS },
  {
    cat: "函数类型",
    text: "(x?: [string, number?]) => void",
    expect: "(x?: [string] | [string, number | undefined]) => undefined #path",
  },
  { cat: "函数类型", text: "(m: Map<string, number>) => void" },
  // ---- 构造器类型
  { cat: "构造器类型", text: "new (x: number) => string", expect: "new (number) => string #path" },
  { cat: "构造器类型", text: "new () => { a: number }", expect: "new () => { a: number } #path" },
  { cat: "构造器类型", text: "new (x?: number, ...rest: string[]) => void", expect: "new (number, string[]) => undefined #path" },
  // ---- keyof
  { cat: "keyof", text: "keyof { a: number; b: string }", expect: '"a" | "b" #exact' },
  { cat: "keyof", text: "keyof {}", expect: "never #exact" },
  { cat: "keyof", text: "keyof { [k: string]: number }", expect: "string | number #exact" },
  { cat: "keyof", text: "keyof { [k: string]: number; a: number }", expect: '"a" | string | number #exact' },
  { cat: "keyof", text: "keyof [string, number]", expect: "number | string #exact" },
  { cat: "keyof", text: "keyof string[]", expect: "number | string #exact" },
  { cat: "keyof", text: "keyof string", expect: "undefined" },
  { cat: "keyof", text: "keyof number", expect: "undefined" },
  { cat: "keyof", text: "keyof A", envs: NAMED_ENVS, expect: '"a" #exact' },
  { cat: "keyof", text: "keyof 'a' | 'b'", expect: "undefined" },
  { cat: "keyof", text: "(keyof { a: number })[]", expect: '"a"[] #exact' },
  { cat: "keyof", text: "keyof { [Symbol.iterator](): number }", expect: '"@@iterator" #exact' },
  { cat: "keyof", text: "keyof [number, ...string[]]", expect: "number | string #exact" },
  // ---- 索引访问
  { cat: "索引访问", text: '{ a: number; b: string }["a"]', expect: "number #exact" },
  { cat: "索引访问", text: "{ a: number; b: string }[string]", expect: "number | string #exact" },
  { cat: "索引访问", text: "{ a: number }[number]", expect: "number #exact" },
  { cat: "索引访问", text: "{ [k: string]: number }[string]", expect: "number #exact" },
  { cat: "索引访问", text: "[string, number][0]", expect: "string #exact" },
  { cat: "索引访问", text: "[string, number][number]", expect: "string | number #exact" },
  { cat: "索引访问", text: "[string, number][5]", expect: "undefined" },
  { cat: "索引访问", text: "string[][number]", expect: "string #exact" },
  { cat: "索引访问", text: 'A["a"]', envs: NAMED_ENVS, expect: "number #exact" },
  { cat: "索引访问", text: "{ a: { b: string } }['a']['b']", expect: "string #exact" },
  { cat: "索引访问", text: "Keyed[number]", envs: NAMED_ENVS, expect: "1 | 2 #exact" },
  { cat: "索引访问", text: "Keyed[string]", envs: NAMED_ENVS, expect: "1 | 2 #exact" },
  // ---- mapped type
  // 窄键 mapped type：按键集展开。
  { cat: "mapped type", text: "{ [K in 'a' | 'b']: number }", expect: "{ a: number, b: number } #exact" },
  { cat: "mapped type", text: '{ [K in "a"]: number }', expect: "{ a: number } #exact" },
  { cat: "mapped type", text: '{ [K in "a" | "b"]-?: number }', expect: "{ a: number, b: number } #exact" },
  { cat: "mapped type", text: "{ readonly [K in 'a']: number }", expect: "{ a: number } #exact" },
  { cat: "mapped type", text: "{ -readonly [K in 'a']: number }", expect: "{ a: number } #exact" },
  { cat: "mapped type", text: "{ [K in 'a' | 'b']: { key: K } }", expect: '{ a: { key: "a" }, b: { key: "b" } } #exact' },
  { cat: "mapped type", text: "{ [K in keyof { a: 1 }]: number }", expect: "{ a: number } #exact" },
  { cat: "mapped type", text: "{ [K in 'a' | 'b']: T }", expect: "{ } #exact" },
  { cat: "mapped type", text: "{ [K in T]: number }", expect: "{ } #exact" },
  { cat: "mapped type", text: "{ [K in 'a']: { inner: T } }", expect: "{ a: { } } #exact" },
  { cat: "mapped type", text: "{ [K in keyof Pair<number, string>]: boolean }", envs: DECL_ENVS, expect: "{ a: boolean, b: boolean } #exact" },
  { cat: "mapped type", text: "{ [K in 'a']: K[] }", expect: '{ a: "a"[] } #exact' },
  // 宽键 mapped type：索引签名（键里的字面量并进索引键域）。
  { cat: "mapped type", text: "{ [K in 'a' | 'b']?: number }", expect: "{ a?: number, b?: number } #exact" },
  { cat: "mapped type", text: "{ readonly [K in 'a']?: number }", expect: "{ a?: number } #exact" },
  { cat: "mapped type", text: "{ [K in string]: number }", expect: "{ [k: string]: number } #exact" },
  { cat: "mapped type", text: "{ [K in number]: string }", expect: "{ [k: number]: string } #exact" },
  { cat: "mapped type", text: "{ [K in string | number]: boolean }", expect: "{ [k: string | number]: boolean } #exact" },
  { cat: "mapped type", text: "{ [K in 'a' | string]: number }", expect: "{ [k: string]: number } #exact" },
  { cat: "mapped type", text: "{ [K in string]: { key: K } }", expect: "{ [k: string]: { key: string } } #exact" },
  { cat: "mapped type", text: "{ [K in string]?: number }", expect: "{ [k: string]: number } #exact" },
  // ---- typeof
  { cat: "typeof", text: "typeof cfg", envs: NAMED_ENVS, expect: '{ port: 3000, name: "x", nested: { on: true } } #exact' },
  { cat: "typeof", text: "typeof cfg.port", envs: NAMED_ENVS, expect: "number #exact" },
  { cat: "typeof", text: "typeof cfg.nested", envs: NAMED_ENVS, expect: "{ on: boolean } #exact" },
  { cat: "typeof", text: "typeof fn", envs: NAMED_ENVS, expect: "(number) => string #path" },
  { cat: "typeof", text: "typeof missing", envs: NAMED_ENVS },
  { cat: "typeof", text: "typeof cfg | number", envs: NAMED_ENVS, expect: '{ port: 3000, name: "x", nested: { on: true } } | number #exact' },
  // 嵌套值的键不是合法标识符：值类型文本必须把键写成合法成员名（加引号）。
  { cat: "typeof", text: "typeof holder.inner", envs: NAMED_ENVS, expect: '{ "@@tag": { k: string, v: number }, "utf-8": boolean } #exact' },
  { cat: "typeof", text: "typeof holder", envs: NAMED_ENVS, expect: '{ inner: { "@@tag": { k: "a", v: 1 }, "utf-8": true } } #exact' },
  // `typeof import(...)`：按导入类型节点映射。
  {
    cat: "typeof",
    text: 'typeof import("./dep.ts").User',
    envs: ["textImport", "nodeImport"],
    expect: "{ name: string, age?: number, id: number, greet: (string) => string } #exact",
  },
  // ---- inline import
  {
    cat: "inline import",
    text: 'import("./dep.ts").User',
    envs: NAMED_ENVS,
    expect: "{ name: string, age?: number, id: number, greet: (string) => string } #exact",
  },
  {
    cat: "inline import",
    text: 'import("./dep.ts").Alias',
    envs: NAMED_ENVS,
    expect: "{ name: string, age?: number, id: number, greet: (string) => string } #exact",
  },
  { cat: "inline import", text: 'import("./missing.ts").X', envs: NAMED_ENVS },
  {
    cat: "inline import",
    text: '(import("./dep.ts").User)[]',
    envs: NAMED_ENVS,
    expect: "{ name: string, age?: number, id: number, greet: (string) => string }[] #exact",
  },
  // inline import 要解析器才有被导入文件的声明 ⇒ 两个导入表变体都必须解析。
  {
    cat: "inline import",
    text: 'import("./dep.ts").Admin2',
    envs: ["textImport", "nodeImport"],
    expect: "{ name: string, role: string, x: number } #exact",
    everyEnv: true,
  },
  { cat: "inline import", text: 'import("./dep.ts").Keyed["a"]', envs: NAMED_ENVS, expect: "1 #exact" },
  { cat: "inline import", text: 'Map<string, import("./dep.ts").User>', envs: NAMED_ENVS },
  // ---- interface extends / 别名链
  // interface 在三种形态里都有文本表可走 ⇒ 每个环境变体都必须解析。
  { cat: "interface extends", text: "Base", envs: NAMED_ENVS, expect: "{ name: string } #exact", everyEnv: true },
  { cat: "interface extends", text: "Admin", envs: NAMED_ENVS, expect: "{ name: string, role: string } #exact", everyEnv: true },
  { cat: "interface extends", text: "Admin2", envs: NAMED_ENVS, expect: "{ name: string, role: string, x: number } #exact", everyEnv: true },
  { cat: "interface extends", text: "AdminBase", envs: NAMED_ENVS, expect: "{ } #exact", everyEnv: true },
  { cat: "interface extends", text: "Empty", envs: NAMED_ENVS, expect: "{ } #exact", everyEnv: true },
  { cat: "interface extends", text: "Base2Sub", envs: NAMED_ENVS, expect: "{ extra: boolean, own: number } #exact", everyEnv: true },
  { cat: "interface extends", text: "Base2", envs: NAMED_ENVS, expect: "{ extra: boolean } #exact", everyEnv: true },
  { cat: "interface extends", text: "User", envs: NAMED_ENVS, expect: "{ name: string, age?: number, id: number, greet: (string) => string } #exact", everyEnv: true },
  { cat: "别名链", text: "Alias", envs: NAMED_ENVS, expect: "{ name: string, age?: number, id: number, greet: (string) => string } #exact" },
  { cat: "别名链", text: "Alias2", envs: NAMED_ENVS, expect: "{ name: string, age?: number, id: number, greet: (string) => string } #exact" },
  {
    cat: "别名链",
    text: "Chain",
    envs: NAMED_ENVS,
    expect: "{ name: string, age?: number, id: number, greet: (string) => string, extra: boolean } #exact",
  },
  {
    cat: "别名链",
    text: "Chain[]",
    envs: NAMED_ENVS,
    expect: "{ name: string, age?: number, id: number, greet: (string) => string, extra: boolean }[] #exact",
  },
  { cat: "别名链", text: "Union", envs: NAMED_ENVS, expect: '"a" | "b" #exact' },
  { cat: "别名链", text: "Lit", envs: NAMED_ENVS, expect: '"lit" #exact' },
  { cat: "别名链", text: "Recursive", envs: NAMED_ENVS },
  { cat: "别名链", text: "{ r: Recursive | null }", envs: NAMED_ENVS },
  // 同一条递归声明在一个注解里的多个根引用（先后两次作根、再套进容器）。
  { cat: "别名链", text: "{ l: Recursive; b: { a: Recursive; c: Recursive } }", envs: NAMED_ENVS },
  { cat: "别名链", text: "Generic", envs: NAMED_ENVS },
  { cat: "别名链", text: "Generic<number>", envs: NAMED_ENVS, expect: "{ value: number } #exact" },
  { cat: "别名链", text: "Generic<42>", expect: "{ value: 42 } #exact" },
  { cat: "别名链", text: "Generic<Generic<number>>", expect: "{ value: { value: number } } #exact" },
  // 实参多于形参（TS2558）/ 缺实参（TS2314）都是类型错误：不映射。
  { cat: "别名链", text: "Generic<number, string>", expect: "undefined" },
  { cat: "别名链", text: "Pair<number, string>", expect: "{ a: number, b: string } #exact" },
  { cat: "别名链", text: "Pair<number>", expect: "undefined" },
  { cat: "别名链", text: "Pair<string, Pair<number, boolean>>", expect: "{ a: string, b: { a: number, b: boolean } } #exact" },
  { cat: "别名链", text: "WithDefault", expect: "{ v: string } #exact" },
  { cat: "别名链", text: "WithDefault<number>", expect: "{ v: number } #exact" },
  { cat: "别名链", text: "WithDefault<undefined>", expect: "{ v: undefined } #exact" },
  { cat: "别名链", text: "keyof Pair<number, string>", expect: '"a" | "b" #exact' },
  { cat: "别名链", text: 'Pair<number, string>["a"]', expect: "number #exact" },
  { cat: "别名链", text: "Cat", envs: NAMED_ENVS, expect: "{ name: string, meow: () => string } #exact", everyEnv: true },
  { cat: "别名链", text: "Color", envs: NAMED_ENVS, expect: '0 | "g" #exact', everyEnv: true },
  { cat: "别名链", text: "CallSig", envs: NAMED_ENVS, expect: "(number) => string #path" },
  { cat: "别名链", text: "Idx", envs: NAMED_ENVS, expect: "{ [k: string]: number } #exact" },
  { cat: "别名链", text: "Keyed", envs: NAMED_ENVS, expect: "{ a: 1, b: 2 } #exact" },
  {
    cat: "别名链",
    text: "SelfRef",
    envs: NAMED_ENVS,
    expect: "{ self: { self: { self: { self: { self: { self: { self: { self: any } } } } } } } } #exact",
  },
  { cat: "别名链", text: "A", envs: NAMED_ENVS, expect: "{ a: number } #exact" },
  { cat: "别名链", text: "B", envs: NAMED_ENVS, expect: "{ b: string } #exact" },
  { cat: "别名链", text: "A[]", envs: NAMED_ENVS, expect: "{ a: number }[] #exact" },
  { cat: "别名链", text: "{ x: A }", envs: NAMED_ENVS, expect: "{ x: { a: number } } #exact" },
  { cat: "别名链", text: "(x: A) => B", envs: NAMED_ENVS, expect: "({ a: number }) => { b: string } #path" },
  { cat: "别名链", text: "Map<string, User>", envs: NAMED_ENVS },
  // ---- utility type
  { cat: "utility type", text: "Partial<{ a: number; b?: string }>", expect: "{ a?: number, b?: string } #exact" },
  { cat: "utility type", text: "Required<{ a?: number; b: string }>", expect: "{ a: number, b: string } #exact" },
  { cat: "utility type", text: "Readonly<{ a: number; b?: string }>", expect: "{ a: number, b?: string } #exact" },
  { cat: "utility type", text: "Readonly<string[]>", expect: "string[] #exact" },
  { cat: "utility type", text: "Readonly<number[]>", expect: "number[] #exact" },
  { cat: "utility type", text: "Readonly<[number, string]>", expect: "[number, string] #exact" },
  // Readonly 对非容器（primitive / 无效工具类型用法）保持不映射，不伪造只读 prim。
  { cat: "utility type", text: "Readonly<number>", expect: "undefined" },
  { cat: "utility type", text: 'Pick<{ a: number; b: string }, "a">', expect: "{ a: number } #exact" },
  { cat: "utility type", text: 'Omit<{ a: number; b: string }, "a">', expect: "{ b: string } #exact" },
  { cat: "utility type", text: 'Pick<{ a: number; b: string }, "a" | "b">', expect: "{ a: number, b: string } #exact" },
  { cat: "utility type", text: "Pick<{ a: number; b: string }, 'a'>", expect: "{ a: number } #exact" },
  { cat: "utility type", text: 'Pick<string, "a">', expect: "undefined" },
  { cat: "utility type", text: 'Partial<Pick<{ a?: number }, "a">>', expect: "{ a?: number } #exact" },
  { cat: "utility type", text: "Partial<A>", envs: NAMED_ENVS, expect: "{ a?: number } #exact" },
  { cat: "utility type", text: "Partial<{ get x(): number }>", expect: "{ x?: number } #exact" },
  { cat: "utility type", text: "NonNullable<string | null>", expect: "undefined" },
  { cat: "utility type", text: "ReturnType<typeof fn>", expect: "undefined" },
  { cat: "utility type", text: "Exclude<string | number, string>", expect: "undefined" },
  { cat: "utility type", text: "Record<K, V>", envs: NAMED_ENVS },
  // ---- 内建泛型
  { cat: "内建泛型", text: "Map<string, number>" },
  { cat: "内建泛型", text: "ReadonlyMap<string, number>" },
  { cat: "内建泛型", text: "Set<string>" },
  { cat: "内建泛型", text: "ReadonlySet<string>" },
  { cat: "内建泛型", text: "WeakMap<object, string>" },
  { cat: "内建泛型", text: "WeakSet<object>", expect: "{ add: ({ }) => { }, has: ({ }) => boolean, delete: ({ }) => boolean } #exact" },
  { cat: "内建泛型", text: "Promise<number>", expect: "promise<number> #exact" },
  { cat: "内建泛型", text: "Promise", expect: "promise<any> #exact" },
  { cat: "内建泛型", text: "Record<string, number>", expect: "{ [k: string]: number } #exact" },
  { cat: "内建泛型", text: 'Record<"a", number>', expect: "{ a: number } #exact" },
  { cat: "内建泛型", text: "Record<string, { a: number }>", expect: "{ [k: string]: { a: number } } #exact" },
  { cat: "内建泛型", text: "Map<string, Set<number>>" },
  { cat: "内建泛型", text: "Array<{ price: number }>", expect: "{ price: number }[] #exact" },
  { cat: "内建泛型", text: "ReadonlyArray<{ price: number }>", expect: "{ price: number }[] #exact" },
  { cat: "内建泛型", text: "Array<string | number>", expect: "(string | number)[] #exact" },
  { cat: "内建泛型", text: "Map<string, { a: number }>" },
  { cat: "内建泛型", text: "Map<string, Map<string, number>>" },
  { cat: "内建泛型", text: "Map<string, 10n>" },
  { cat: "内建泛型", text: "ReadonlyMap<string, ReadonlySet<string>>" },
  { cat: "内建泛型", text: "Set<{ id: number }>" },
  { cat: "内建泛型", text: "WeakMap<object, Set<string>>" },
  { cat: "内建泛型", text: "Promise<Map<string, number>>" },
  { cat: "内建泛型", text: "Record<string, string[]>", expect: "{ [k: string]: string[] } #exact" },
  { cat: "内建泛型", text: "Record<'a', { get x(): number }>", expect: "{ a: { x: number } } #exact" },
  { cat: "内建泛型", text: "Map<string, number>[]" },
  // 迭代协议泛型：迭代协议结构（元素域随实参走）。`Iterable<T>` / `AsyncIterable<T>`
  // 的迭代器方法槽带宿主实现，展示串里不列出（域里仍有该槽）。纯 `Iterator` /
  // `AsyncIterator` 不声明 `[Symbol.iterator]` ⇒ 槽为可选（可迭代性只到 may）。
  { cat: "内建泛型", text: "Iterable<number>" },
  { cat: "内建泛型", text: "Iterator<number>", expect: '{ next: () => ?, "@@iterator"?: () => …cycle } #partial' },
  { cat: "内建泛型", text: "IterableIterator<string>", expect: '{ next: () => ?, "@@iterator": () => …cycle } #partial' },
  { cat: "内建泛型", text: "AsyncIterable<number>" },
  { cat: "内建泛型", text: "AsyncIterator<number>", expect: '{ next: () => ?, "@@iterator"?: () => …cycle } #partial' },
  { cat: "内建泛型", text: "ReadonlyIterable<number>" },
  { cat: "内建泛型", text: "AsyncIterableIterator<number>", expect: '{ next: () => ?, "@@iterator"?: () => …cycle, "@@asyncIterator": () => …cycle } #partial' },
  { cat: "内建泛型", text: "ReadonlySet" },
  { cat: "内建泛型", text: "Iterable" },
  { cat: "内建泛型", text: "Iterator", expect: '{ next: () => ?, "@@iterator"?: () => …cycle } #partial' },
  { cat: "内建泛型", text: "AsyncIterable" },
  { cat: "内建泛型", text: "Iterable<Map<string, number>>" },
  { cat: "内建泛型", text: "Iterator<string, number, undefined>", expect: '{ next: () => ?, "@@iterator"?: () => …cycle } #partial' },
  { cat: "内建泛型", text: "Map", expect: "{ [k: any]: any } #exact" },
  { cat: "内建泛型", text: "Set", expect: "{ } #exact" },
  // ---- 内建类型名
  { cat: "内建类型名", text: "Date" },
  { cat: "内建类型名", text: "RegExp" },
  { cat: "内建类型名", text: "Error", expect: "{ name: string, message: string, stack?: string | undefined } #exact" },
  { cat: "内建类型名", text: "Function", expect: "() => any #path" },
  { cat: "内建类型名", text: "Object", expect: "{ } #exact" },
  { cat: "内建类型名", text: "Array", expect: "any[] #exact" },
  { cat: "内建类型名", text: "ReadonlyArray", expect: "any[] #exact" },
  { cat: "内建类型名", text: "unknownName", expect: "undefined" },
  // ---- 条件 / infer（不映射）
  { cat: "条件类型", text: 'T extends string ? "a" : "b"', expect: "undefined" },
  { cat: "条件类型", text: "string extends number ? 1 : 0", expect: "undefined" },
  { cat: "infer", text: "T extends infer U ? U : never", expect: "undefined" },
  { cat: "infer", text: "infer U", expect: "undefined" },
  // 成员位上的条件类型：按对象折叠，不可映射成员不进槽（open）。
  { cat: "条件类型", text: "{ a: T extends string ? 1 : 0 }", expect: "{ } #exact" },
  { cat: "条件类型", text: "(T extends string ? 1 : 0)[]", expect: "undefined" },
  { cat: "条件类型", text: "A extends string ? number : string", envs: NAMED_ENVS },
  // ---- 括号 / 杂项
  { cat: "括号", text: "(string)", expect: "string #exact" },
  { cat: "括号", text: "(string | number)", expect: "string | number #exact" },
  { cat: "括号", text: "((string))[]", expect: "string[] #exact" },
  { cat: "括号", text: "(string) | (number)", expect: "string | number #exact" },
  { cat: "括号", text: "{ a: (string | number) }", expect: "{ a: string | number } #exact" },
  // 类型谓词 / asserts / this（返回位）：boolean / any。
  { cat: "杂项", text: "x is number", pos: "return", expect: "boolean #exact" },
  { cat: "杂项", text: "asserts x is number", pos: "return", expect: "boolean #exact" },
  { cat: "杂项", text: "asserts x", pos: "return", expect: "boolean #exact" },
  { cat: "杂项", text: "this", pos: "return", expect: "any #exact" },
  { cat: "杂项", text: "{ new (x: number): this }", expect: "new (number) => any #path" },
  { cat: "杂项", text: "{ m(): this }", expect: "{ m: () => any } #exact" },
  { cat: "杂项", text: "unique symbol", expect: "symbol #exact" },
  { cat: "杂项", text: "intrinsic", expect: "undefined" },
  { cat: "杂项", text: "T", envs: NAMED_ENVS },
  // 尾随块注释。
  { cat: "杂项", text: "string /* c */", expect: "string #exact" },
  { cat: "杂项", text: "string\n  | number", expect: "string | number #exact" },
];

type Entry = { show: string; conf: string; provenance: ReturnType<typeof provenanceOf> };
type Row = { cell: Cell; env: EnvName; text: Entry | undefined; source: Entry | undefined };

function envFor(
  name: EnvName,
  stmt: string,
): { env: AnnotationEnv | undefined; src: string } {
  if (name === "none") return { env: undefined, src: stmt };
  if (name === "same") return { env: sameFileAnnotationEnv(SAME_PRELUDE), src: `${SAME_PRELUDE}${stmt}` };
  const src = `${IMPORT_LINE}${stmt}`;
  const tables = importedTypesForSource(src, () => DEP);
  if (name === "textImport") {
    return {
      env: sameFileAnnotationEnv(src, {
        namedTypes: tables.namedTexts,
        importTypes: tables.inlineTexts,
      }),
      src,
    };
  }
  return {
    env: sameFileAnnotationEnv(src, {
      namedTypes: tables.namedTexts,
      namedTypeNodes: tables.namedNodes,
      importTypes: tables.inlineTexts,
      importTypeNodes: tables.inlineNodes,
    }),
    src,
  };
}

/** 展示串（空白折叠）：语料里的展示串钉与 `formatAbs` 的排版细节解耦。 */
const show = (a: Abs | undefined): string =>
  a === undefined ? "undefined" : formatAbs(a).replace(/\s+/g, " ");

const entryOf = (a: Abs | undefined): Entry | undefined =>
  a === undefined ? undefined : { show: show(a), conf: a.conf, provenance: provenanceOf(a) };

const sameEntry = (x: Entry | undefined, y: Entry | undefined): boolean =>
  x === undefined || y === undefined
    ? x === y
    : x.show === y.show && x.conf === y.conf && x.provenance === y.provenance;

/** 语料函数：`function __f(x: <text>)`；返回位语料取 `function __f(x): <text>`。 */
const stmtOf = (cell: Cell): string =>
  cell.pos === "return"
    ? `function __f(x): ${cell.text} { return undefined as any; }`
    : `function __f(x: ${cell.text}) {}`;

/** 源码注解节点入口：从真实源码的 AST 上取注解节点（带整份源码）。 */
function sourceEntryOf(src: string, pos: "return" | undefined, env: AnnotationEnv | undefined) {
  const ast = parseSource(src, { keepTs: true, filename: "probe.ts" });
  const fn = ast.program.body.find(
    (s): s is Extract<typeof s, { type: "FunctionDeclaration" }> =>
      s.type === "FunctionDeclaration" && s.id?.name === "__f",
  );
  if (!fn) throw new Error("语料函数缺失");
  const param = fn.params[0];
  // 语料函数的形参恒为 `x`，但类型上形参联合含无注解位的成员。
  const node =
    pos === "return"
      ? fn.returnType
      : param !== undefined && "typeAnnotation" in param
        ? param.typeAnnotation
        : undefined;
  return absTypeForTsTypeNode(node, env, src);
}

/** 文本入口：值位文本走 `absTypeForTsTypeText`；返回位文本只有返回位语法合法。 */
function textEntryOf(cell: Cell, env: AnnotationEnv | undefined): Abs | undefined {
  if (cell.pos !== "return") return absTypeForTsTypeText(cell.text, env);
  const { node, source } = tsTypeNodeOfText(cell.text, "return");
  return node ? absTypeForTsTypeNode(node, env, source) : undefined;
}

function rowsOf(cell: Cell): Row[] {
  return (cell.envs ?? ENVS).map((env) => {
    const stmt = stmtOf(cell);
    const { env: annotationEnv, src } = envFor(env, stmt);
    return {
      cell,
      env,
      text: entryOf(textEntryOf(cell, annotationEnv)),
      source: entryOf(sourceEntryOf(src, cell.pos, annotationEnv)),
    };
  });
}

let rowsCache: Row[] | undefined;
function allRows(): Row[] {
  rowsCache ??= CELLS.flatMap(rowsOf);
  return rowsCache;
}

const labelOf = (r: Row): string => `[${r.env}] ${r.cell.cat} ${JSON.stringify(r.cell.text)}`;

describe("TS 类型注解映射（文本入口 ≡ 源码注解节点入口）", () => {
  it("每个语料格：两个入口给出同一个域，或同为本就不映射的构造", () => {
    const problems: string[] = [];
    for (const r of allRows()) {
      if (sameEntry(r.text, r.source)) continue;
      problems.push(
        `${labelOf(r)}：text: ${r.text ? `${r.text.show} [${r.text.conf}]` : "undefined"} / ` +
          `source: ${r.source ? `${r.source.show} [${r.source.conf}]` : "undefined"}`,
      );
    }
    expect(problems.join("\n")).toBe("");
  });

  it("带展示串钉的格：文本入口在能映射的每个环境变体下逐字相等", () => {
    const problems: string[] = [];
    for (const cell of CELLS) {
      if (cell.expect === undefined) continue;
      const rows = rowsOf(cell);
      const mapped = rows.filter((r) => r.text !== undefined);
      if (cell.expect === "undefined") {
        for (const r of mapped) problems.push(`${labelOf(r)}：钉 undefined，实际 ${r.text?.show}`);
        continue;
      }
      if (mapped.length === 0) {
        problems.push(`${JSON.stringify(cell.text)}：展示串钉 ${JSON.stringify(cell.expect)} 在任何环境变体下都没映射`);
        continue;
      }
      if (cell.everyEnv) {
        for (const r of rows) {
          if (r.text === undefined) {
            problems.push(`${labelOf(r)}：文本表承载得了的声明事实，此处却不映射（钉 ${JSON.stringify(cell.expect)}）`);
          }
        }
      }
      for (const r of mapped) {
        if (r.text?.show !== cell.expect) {
          problems.push(`${labelOf(r)}：期望 ${JSON.stringify(cell.expect)}，实际 ${JSON.stringify(r.text?.show)}`);
        }
      }
    }
    expect(problems.join("\n")).toBe("");
  });

  it("同一份声明事实的三种形态互相一致（能解析的引用给同一个域）", () => {
    const problems: string[] = [];
    for (const cell of CELLS) {
      // `typeof x` 依赖值类型表（另一条通道，仅文本的导入表没有）：只比类型声明。
      if (cell.cat === "typeof") continue;
      const rows = new Map(rowsOf(cell).map((r) => [r.env, r]));
      const check = (from: EnvName, to: EnvName): void => {
        const a = rows.get(from)?.text;
        const b = rows.get(to)?.text;
        if (a !== undefined && b !== undefined && !sameEntry(a, b)) {
          problems.push(`${JSON.stringify(cell.text)}：[${from}] ${a.show} ≠ [${to}] ${b.show}`);
        }
        if (a !== undefined && b === undefined) {
          problems.push(`${JSON.stringify(cell.text)}：[${from}] 能解析 ${a.show}，[${to}] 不映射`);
        }
      };
      check("same", "nodeImport");
      check("textImport", "nodeImport");
    }
    expect(problems.join("\n")).toBe("");
  });

  it("readonly 数组 / 元组：文本入口与源码注解入口都映射到 Abs readonly 维度", () => {
    const cases: Array<readonly [string, "arr" | "tuple", boolean]> = [
      ["Readonly<number[]>", "arr", true],
      ["Readonly<string[]>", "arr", true],
      ["Readonly<[number, string]>", "tuple", true],
      ["ReadonlyArray<number>", "arr", true],
      ["ReadonlyArray", "arr", true],
      ["readonly number[]", "arr", true],
      ["readonly [number, string]", "tuple", true],
      ["number[]", "arr", false],
      ["Array<number>", "arr", false],
      ["[number, string]", "tuple", false],
    ];
    for (const [text, kind, readonly] of cases) {
      const cell: Cell = { cat: "readonly", text };
      const stmt = stmtOf(cell);
      for (const env of ENVS) {
        const { env: annotationEnv, src } = envFor(env, stmt);
        const entries: Array<readonly [string, Abs | undefined]> = [
          ["text", textEntryOf(cell, annotationEnv)],
          ["source", sourceEntryOf(src, undefined, annotationEnv)],
        ];
        for (const [label, abs] of entries) {
          expect(abs?.shape.k, `${label} [${env}] ${text}`).toBe(kind);
          const gotReadonly =
            abs && (abs.shape.k === "arr" || abs.shape.k === "tuple")
              ? abs.shape.readonly === true
              : false;
          expect(gotReadonly, `${label} [${env}] ${text}`).toBe(readonly);
        }
      }
    }
    // 非容器 / 无效 Readonly 用法仍不映射（两个入口一致）。
    for (const text of ["Readonly<number>", "Readonly<string>"]) {
      const cell: Cell = { cat: "readonly", text };
      const stmt = stmtOf(cell);
      for (const env of ENVS) {
        const { env: annotationEnv, src } = envFor(env, stmt);
        expect(textEntryOf(cell, annotationEnv), `text [${env}] ${text}`).toBeUndefined();
        expect(sourceEntryOf(src, undefined, annotationEnv), `source [${env}] ${text}`).toBeUndefined();
      }
    }
  });

  it("不合法的 TS 类型文本不映射（不猜）", () => {
    for (const text of [
      "",
      "   ",
      "a b",
      "string number",
      "a; b",
      "string; type X = number",
      "{ a: }",
      "1 +",
      "=>",
      "T>",
      "keyof",
      "|",
      "[]]",
      "let x = 1",
    ]) {
      expect(absTypeForTsTypeText(text, undefined), JSON.stringify(text)).toBeUndefined();
      expect(tsTypeNodeOfText(text).node, `node ${JSON.stringify(text)}`).toBeUndefined();
    }
  });

  it("object 关键字与空对象字面量（{}）带对象种类观察面", () => {
    const objectKeyword = absTypeForTsTypeText("object", undefined)!;
    expect(objectKeyword.facets?.objKind).toBe("object");
    const empty = absTypeForTsTypeText("{}", undefined)!;
    expect(empty.facets?.objKind).toBe("empty");
    const spacedEmpty = absTypeForTsTypeText("{ }", undefined)!;
    expect(spacedEmpty.facets?.objKind).toBe("empty");
    // 非空对象 / 索引签名对象不是空对象字面量。
    expect(absTypeForTsTypeText("{ a: number }", undefined)!.facets?.objKind).toBeUndefined();
    expect(absTypeForTsTypeText("{ [k: string]: number }", undefined)!.facets?.objKind).toBeUndefined();
  });
});

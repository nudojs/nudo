/**
 * 类型注解的引用分析（`ts-type-refs.ts`）：结构面单点的契约钉。
 *
 * 名字处于类型位还是值位、是声明还是引用，由 Babel `TSType` 语法结构给出——
 * 不是正则抓标识符 + 手工遮蔽。下列构造此前在正则口径下都会误判：
 * - 限定名 `N.T`：只记根 `N`；
 * - 注解自带的类型形参（函数类型 / 构造类型 / 方法签名 / 映射类型 / `infer`）
 *   是声明，不是「未在本模块声明的类型」；
 * - 函数类型与索引签名的形参名、对象类型的属性键 / 方法名不是引用；
 * - 字符串 / 模板 / 数字字面量类型的文本不是引用。
 *
 * Invariants:
 * - 文本解析不了 ⇒ `tsTypeRefsOfText` 返回 undefined（不是「无引用」）；
 * - 非类型节点 ⇒ `tsTypeRefsOfNode` 返回 undefined；
 * - 引用分析覆盖不了的结构（非平凡计算键）⇒ `unsupported`，不静默当成无引用；
 * - 名字序列按首次出现序、无重复。
 */
import { describe, expect, it } from "vitest";
import {
  tsTypeParamsOfText,
  tsTypeRefsOfNode,
  tsTypeRefsOfText,
} from "../contract/ts-type-refs.ts";

/** 可比形态：集合按序数组、裸引用集按序数组。 */
function refsOf(text: string, pos?: "return") {
  const r = tsTypeRefsOfText(text, pos);
  if (!r) return undefined;
  return {
    types: [...r.typeRefs],
    values: [...r.valueRefs],
    own: [...r.ownTypeParams],
    bare: [...r.bareRefs],
    unsupported: r.unsupported,
  };
}

describe("TS 类型注解引用分析（结构面）", () => {
  it("类型位引用：只记根名，属性键 / 方法名 / 形参名 / 字面量文本不是引用", () => {
    const pinned: ReadonlyArray<readonly [string, string[]]> = [
      ["string", []],
      ["Intl.DateTimeFormat", ["Intl"]],
      ["Namespace.Widget[]", ["Namespace"]],
      ['Record<"a", number>', ["Record"]],
      ["{ a: Foo; m(): Bar; new (): Baz; [k: string]: Qux }", ["Foo", "Bar", "Baz", "Qux"]],
      ["(x: Alpha, ...rest: Beta[]) => Gamma", ["Alpha", "Beta", "Gamma"]],
      ["{ m<T>(x: T): U }", ["U"]],
      ['0xff | 0b101 | 10n | 1_000 | "a" | \'b\'', []],
      ["`pre-${string}-${T}`", ["T"]],
      ["keyof Partial<Pick<Opts, 'k'>>", ["Partial", "Pick", "Opts"]],
      ["typeof handler", []],
      ["import('./m').T", []],
    ];
    for (const [text, types] of pinned) {
      expect(refsOf(text)?.types, text).toEqual(types);
      expect(refsOf(text)?.unsupported, text).toBe(false);
    }
    expect(refsOf("typeof handler")?.values).toEqual(["handler"]);
    expect(refsOf("typeof N.v")?.values).toEqual(["N"]);
  });

  it("注解自带的类型形参是声明：不算外部引用", () => {
    expect(refsOf("<T>(x: T) => T")).toEqual({
      types: [], values: [], own: ["T"], bare: [], unsupported: false,
    });
    // 形参之间可互相引用（约束位）：`U extends T` 的 `T` 是自带的。
    expect(refsOf("<T, U extends T>(x: U) => T")?.types).toEqual([]);
    expect(refsOf("<T, U extends T>(x: U) => T")?.own).toEqual(["T", "U"]);
    expect(refsOf("{ [K in keyof TProp]?: V<K> }")?.types).toEqual(["TProp", "V"]);
    expect(refsOf("{ [K in keyof TProp]?: V<K> }")?.own).toEqual(["K"]);
    expect(refsOf("T extends infer U ? U : never")?.types).toEqual(["T"]);
    expect(refsOf("T extends infer U ? U : never")?.own).toEqual(["U"]);
    // 构造类型 / 调用签名 / 方法签名自带的形参。
    expect(refsOf("abstract new <A>(x: A) => A")?.types).toEqual([]);
    expect(refsOf("{ <B>(x: B): B }")?.types).toEqual([]);
    expect(refsOf("{ method<C>(x: C): C }")?.types).toEqual([]);
  });

  it("裸引用：不带类型实参的出现才计入", () => {
    expect(refsOf("Box<number>")?.bare).toEqual([]);
    expect(refsOf("Box")?.bare).toEqual(["Box"]);
    // 同名既裸引用又带实参 ⇒ 仍然「裸过」。
    expect(refsOf("Box<number> | Box")?.bare).toEqual(["Box"]);
    // 自带的类型形参裸引用不算。
    expect(refsOf("<T>(x: T) => T")?.bare).toEqual([]);
  });

  it("计算键是值位引用；非平凡计算键显式降级", () => {
    expect(refsOf("{ [k]: number }")).toEqual({
      types: [], values: ["k"], own: [], bare: [], unsupported: false,
    });
    expect(refsOf("{ [Symbol.iterator](): Iterator<T> }")?.values).toEqual(["Symbol"]);
    expect(refsOf('{ ["lit"](): void; [`tpl`]: number }')?.unsupported).toBe(false);
    const call = refsOf("{ [foo()]: number }");
    expect(call?.unsupported).toBe(true);
  });

  it("返回位：类型谓词的被窄化名是形参，不是类型引用", () => {
    expect(refsOf("x is string", "return")?.types).toEqual([]);
    // `Foo` 带实参不算裸；作为实参出现的 `Bar` 自身不带实参 ⇒ 裸。
    expect(refsOf("x is Foo<Bar>", "return")).toEqual({
      types: ["Foo", "Bar"], values: [], own: [], bare: ["Bar"], unsupported: false,
    });
    expect(refsOf("asserts this", "return")?.types).toEqual([]);
    expect(refsOf("asserts x is Foo", "return")?.types).toEqual(["Foo"]);
  });

  it("解析不了 / 非类型节点 ⇒ undefined，不当成无引用", () => {
    expect(tsTypeRefsOfText("function(string): void")).toBeUndefined();
    expect(tsTypeRefsOfText("")).toBeUndefined();
    expect(tsTypeRefsOfText("T extends")).toBeUndefined();
    for (const notNode of [undefined, null, 42, "TSStringKeyword", { type: "Identifier", name: "T" }]) {
      expect(tsTypeRefsOfNode(notNode), JSON.stringify(notNode)).toBeUndefined();
    }
  });

  it("声明文本的类型形参：名字 / 默认值 / 约束原文", () => {
    expect(tsTypeParamsOfText("interface G<T, U extends T = 2> {}")).toEqual([
      { name: "T", hasDefault: false, constraint: undefined },
      { name: "U", hasDefault: true, constraint: "T" },
    ]);
    expect(tsTypeParamsOfText("export declare class Box<T = string> {}")).toEqual([
      { name: "T", hasDefault: true, constraint: undefined },
    ]);
    // 约束里的 `=>` 不是默认值（约束可以是箭头函数类型）。
    expect(tsTypeParamsOfText("type A<T extends (x: number) => string = never> = T")).toEqual([
      { name: "T", hasDefault: true, constraint: "(x: number) => string" },
    ]);
    // 裸子句；无子句 ⇒ 空数组；解析不了 / 首条语句不是声明 ⇒ undefined。
    expect(tsTypeParamsOfText("<T extends object = {}>")).toEqual([
      { name: "T", hasDefault: true, constraint: "object" },
    ]);
    expect(tsTypeParamsOfText("interface Plain {}")).toEqual([]);
    expect(tsTypeParamsOfText("interface G<T")).toBeUndefined();
    expect(tsTypeParamsOfText("const x = 1")).toBeUndefined();
  });
});

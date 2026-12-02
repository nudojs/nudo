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
import { parseSource } from "../parse-source.ts";
import {
  tsTypeParamsOfText,
  tsTypeRefsOfNode,
  tsTypeRefsOfText,
  tsTypeRefSpansOfText,
} from "../contract/ts-type-refs.ts";

/** 可比形态：集合按序数组、裸引用集按序数组。 */
function refsOf(text: string, pos?: "return") {
  const r = tsTypeRefsOfText(text, pos);
  if (!r) return undefined;
  return {
    types: [...r.typeRefs],
    values: [...r.valueRefs],
    computedKeys: [...r.computedKeyRefs],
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
      // 索签名的键类型也是类型引用（`[k: Key]` 的 `Key`）；只有参数名 `k` 是声明位。
      ["{ [k: Key]: V }", ["Key", "V"]],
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
      types: [], values: [], computedKeys: [], own: ["T"], bare: [], unsupported: false,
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
    // 限定名裸的是后半段，根只是容器 ⇒ 不计入根的裸引用（否则类与 namespace
    // 的声明合并 `class C<T>` + `namespace C` 会被 `(): C.T` 误判成裸引用）。
    // 裸的事实记**被引用的那个类型**的完整路径（`Namespace.Widget`）：消费方拿
    // 路径到模块面查该声明的类型形参事实（`(): N.Box` 而 `N.Box<T>` ⇒ TS2314）。
    expect(refsOf("Namespace.Widget")?.bare).toEqual(["Namespace.Widget"]);
    expect(refsOf("Namespace.Widget")?.types).toEqual(["Namespace"]);
    expect(refsOf("Namespace.Widget<string>")?.bare).toEqual([]);
    // 嵌套路径同理；实参位里的 `T` 自身不带实参 ⇒ 也是裸引用（按出现序）。
    expect(refsOf("A.B.Deep<T> | A.B.Plain")?.bare).toEqual(["T", "A.B.Plain"]);
    // 接口的继承子句（heritage）同口径。
    const iface = parseSource("interface I<T> extends N.Base<T> {}", { keepTs: true }).program
      .body[0];
    const heritage = tsTypeRefsOfNode(iface)!;
    expect([...heritage.typeRefs]).toEqual(["N"]);
    expect([...heritage.bareRefs]).toEqual([]);
    const heritageBare = tsTypeRefsOfNode(
      parseSource("interface K extends N.Base {}", { keepTs: true }).program.body[0],
    )!;
    expect([...heritageBare.typeRefs]).toEqual(["N"]);
    expect([...heritageBare.bareRefs]).toEqual(["N.Base"]);
    // 非限定的无实参基类才是裸引用。
    const plain = tsTypeRefsOfNode(
      parseSource("interface J extends Base {}", { keepTs: true }).program.body[0],
    )!;
    expect([...plain.bareRefs]).toEqual(["Base"]);
  });

  it("计算键的值位根名单独给；非平凡计算键显式降级", () => {
    expect(refsOf("{ [k]: number }")).toEqual({
      types: [], values: [], computedKeys: ["k"], own: [], bare: [], unsupported: false,
    });
    expect(refsOf("{ [Symbol.iterator](): Iterator<T> }")?.computedKeys).toEqual(["Symbol"]);
    // `typeof` 查询与计算键同在值命名空间，但可解析性判定不同 ⇒ 不合成一组。
    expect(refsOf("{ [k]: typeof k }")).toEqual({
      types: [], values: ["k"], computedKeys: ["k"], own: [], bare: [], unsupported: false,
    });
    expect(refsOf('{ ["lit"](): void; [`tpl`]: number }')?.unsupported).toBe(false);
    const call = refsOf("{ [foo()]: number }");
    expect(call?.unsupported).toBe(true);
  });

  it("返回位：类型谓词的被窄化名是形参，不是类型引用", () => {
    expect(refsOf("x is string", "return")?.types).toEqual([]);
    // `Foo` 带实参不算裸；作为实参出现的 `Bar` 自身不带实参 ⇒ 裸。
    expect(refsOf("x is Foo<Bar>", "return")).toEqual({
      types: ["Foo", "Bar"], values: [], computedKeys: [], own: [], bare: ["Bar"], unsupported: false,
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
    // 带实现的函数（`FunctionDeclaration`）与无体声明（`TSDeclareFunction`）都是
    // 形参持有者；`export default` 外壳要解到内层声明。
    expect(tsTypeParamsOfText("function id<T, U extends T>(x: U): T { return x; }")).toEqual([
      { name: "T", hasDefault: false, constraint: undefined },
      { name: "U", hasDefault: false, constraint: "T" },
    ]);
    expect(tsTypeParamsOfText("declare function id<T>(): T;")).toEqual([
      { name: "T", hasDefault: false, constraint: undefined },
    ]);
    expect(tsTypeParamsOfText("export default class Box<T = string> {}")).toEqual([
      { name: "T", hasDefault: true, constraint: undefined },
    ]);
    expect(tsTypeParamsOfText("export default interface D<T extends object> {}")).toEqual([
      { name: "T", hasDefault: false, constraint: "object" },
    ]);
    // 裸子句的 `const` 与方差修饰都是合法 TS 形参修饰。
    expect(tsTypeParamsOfText("<const T extends string>")).toEqual([
      { name: "T", hasDefault: false, constraint: "string" },
    ]);
    expect(tsTypeParamsOfText("<in T, out U = T>")).toEqual([
      { name: "T", hasDefault: false, constraint: undefined },
      { name: "U", hasDefault: true, constraint: undefined },
    ]);
  });

  it("引用位置：只记类型位裸引用，偏移可回切原文", () => {
    const pinned: ReadonlyArray<readonly [string, ReadonlyArray<readonly [string, number, number]>]> = [
      // 成员声明行（类型字面量包装解析）：注解里的 T 是类型位。
      ['tag(x: T): "T";', [["T", 7, 8]]],
      ['pair(): [T, "T"];', [["T", 9, 10]]],
      // 属性键 / 字符串字面量类型不是引用位置。
      ["{ T: number }", []],
      ['"T"', []],
      ["kind(): \"T1\";", []],
      // 模板字面量类型里的 T 是类型位置。
      ["`v-${T}`", [["T", 5, 6]]],
      // 注解自带的类型形参（方法签名的 `<T>`）遮蔽同名外层引用。
      ["m<T>(x: T): U;", [["U", 12, 13]]],
      ["T[]", [["T", 0, 1]]],
    ];
    for (const [text, refs] of pinned) {
      const spans = tsTypeRefSpansOfText(text);
      expect(spans, text).toHaveLength(refs.length);
      spans?.forEach((span, i) => {
        const [name, start, end] = refs[i]!;
        expect({ name: span.name, start: span.start, end: span.end }, text).toEqual({ name, start, end });
        expect(text.slice(span.start, span.end), text).toBe(name);
      });
    }
  });

  it("引用位置：限定名只记根并标 qualified；值位 / 计算键分开给", () => {
    expect(tsTypeRefSpansOfText("A.T")).toEqual([
      { name: "A", kind: "type", start: 0, end: 1, qualified: true },
    ]);
    expect(tsTypeRefSpansOfText("typeof v")).toEqual([
      { name: "v", kind: "value", start: 7, end: 8, qualified: false },
    ]);
    expect(tsTypeRefSpansOfText("{ [k]: number }")).toEqual([
      { name: "k", kind: "computedKey", start: 3, end: 4, qualified: false },
    ]);
    // 解析不了 ⇒ undefined（不是「无引用」）。
    expect(tsTypeRefSpansOfText("T extends")).toBeUndefined();
    expect(tsTypeRefSpansOfText("T =")).toBeUndefined();
    expect(tsTypeRefSpansOfText("")).toBeUndefined();
  });
});

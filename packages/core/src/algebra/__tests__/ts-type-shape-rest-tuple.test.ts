/**
 * TS rest 元组 `[T, ...U[]]` 的 Shape 播种与展示。
 *
 * Shape 模型本来就能表达 rest 元组（`{ k: "tuple", elements, rest }`），旧
 * 映射却把「变长」一律降级成 `arr(前缀 ∪ rest)` ⇒ 抹掉**位置**维度：
 * `[number, ...string[]]` 的 `t[0]` 恒 `number`（TS / 原生），引擎却折
 * `number | string`，并让 dts 返回位同步变宽（消费方 TS2322 假红）。
 *
 * 同时锁展示面：rest 槽是**元素域**，必须渲染 `...U[]`（漏掉 `[]` 会印成
 * 非法的单值形态 `...string`）。
 */
import { describe, it, expect } from "vitest";
import { absShapeForTsTypeText, absTypeForTsTypeText } from "../contract/ts-type-shape.ts";
import { formatShape } from "../format/format.ts";
import { abs, num, type Abs } from "../abs.ts";
import { checkSource, pTrue } from "../index.ts";
import { call } from "./eval-helpers.ts";

const shaped = (text: string): string => {
  const s = absShapeForTsTypeText(text);
  if (!s) throw new Error(`unmapped: ${text}`);
  return formatShape(abs(s, undefined, undefined, "exact"));
};

describe("TS rest 元组的 Shape 播种", () => {
  it("BUG-177 `[T, ...U[]]` 保留前缀位置与 rest 元素域；`t[0]` 折前缀类型而不是并集", () => {
    expect(absShapeForTsTypeText("[number, ...string[]]")).toMatchObject({
      k: "tuple",
      elements: [{ shape: { k: "prim", type: "number" } }],
      rest: { shape: { k: "prim", type: "string" } },
    });
    expect(shaped("[number, ...string[]]")).toBe("[number, ...string[]]");
    // union / fn 元素与 arr 面同款加括号（否则 `...number | string[]` 歧义）
    expect(shaped("[number, ...(string | boolean)[]]")).toBe(
      "[number, ...(string | boolean)[]]",
    );
    // 纯 rest 与 arr 同域 ⇒ 仍折 arr
    expect(shaped("[...string[]]")).toBe("string[]");

    const r = call(
      `export function firstRest(t) { return t[0]; }`,
      "firstRest",
      [abs(absShapeForTsTypeText("[number, ...string[]]")!, undefined, undefined, "path")],
    );
    expect(r.result.shape).toMatchObject({ k: "prim", type: "number" });
  });

  it("定长元组不变；可选位按合法长度逐臂保留位置（不再塌成 arr 元素并集）", () => {
    expect(shaped("[number, string]")).toBe("[number, string]");
    expect(shaped("[string, number?]")).toBe("[string] | [string, number]");
    expect(shaped("[number, string?, ...boolean[]]")).toBe(
      "[number, ...boolean[]] | [number, string, ...boolean[]]",
    );

    const opt = absShapeForTsTypeText("[string, number?]");
    if (!opt) throw new Error("unmapped optional tuple");
    const r = call(
      `export function firstOpt(t) { return t[0]; }`,
      "firstOpt",
      [abs(opt, undefined, undefined, "path")],
    );
    // 位置维度保留 ⇒ t[0] 恒 string（旧 arr 并集会给 string | number）。
    expect(r.result.shape).toMatchObject({ k: "prim", type: "string" });
  });

  it("变长位打头 / 居中：其后的位置不再确定 ⇒ 并入元素域（Abs 元组形状只有尾随 rest）", () => {
    // `[...string[], number]` 的精确域是「任意条 string 后恰好一条 number」。
    // Abs 的 tuple 形状（`{ elements, rest }`）只表达「定长前缀 + 尾随变长」，
    // 没有前导变长位 / 定长后缀槽 ⇒ 精确域不可表达；最紧的可靠放宽是与 arr
    // 同域的元素并集。TS 自己对这些读位也给并集（`t[0]` / `t[1]` /
    // `t[t.length - 1]` 均 `string | number`，`length` 为 number）。
    expect(absShapeForTsTypeText("[...string[], number]")).toMatchObject({
      k: "arr",
      element: {
        shape: {
          k: "sum",
          members: [{ shape: { k: "prim", type: "number" } }, { shape: { k: "prim", type: "string" } }],
        },
      },
    });
    expect(shaped("[...string[], number]")).toBe("(number | string)[]");
    expect(shaped("[...string[], number, ...boolean[]]")).toBe("(number | string | boolean)[]");
    // 变长位之前的定长位保住；之后的成员并入 rest 元素域
    expect(shaped("[number, ...string[], boolean]")).toBe("[number, ...(boolean | string)[]]");

    // 读位与 TS 同款并集（不是 any / unknown）；降级成 open arr 后长度未建模
    // ⇒ 具体下标（含 t[0]）同样并入越界 undefined。
    const lead = absShapeForTsTypeText("[...string[], number]");
    if (!lead) throw new Error("unmapped leading-rest tuple");
    const r = call(
      `export function read(t) { return [t[0], t[1], t[t.length - 1], t.length]; }`,
      "read",
      [abs(lead, undefined, undefined, "path")],
    );
    const items = (r.result.shape as { elements: Abs[] }).elements;
    expect(items.slice(0, 3).map((a) => formatShape(a))).toEqual([
      "number | string | undefined",
      "number | string | undefined",
      "number | string | undefined",
    ]);
    expect(items[3]!.shape).toMatchObject({ k: "prim", type: "number" });
  });
});

describe("rest 元组读面：尾随位并入尾域（`[number, ...string[]]` 的 `t[1]` 不再折 exact undefined）", () => {
  // 固定前缀必在；前缀之后的位置是「尾元素或不存在」⇒ `R | undefined`。
  // 旧读面按 elements.length 截断 ⇒ `t[1]` 折 exact undefined ⇒ `t[1].length`
  // 假报 L2 定抛（原生 `len([1, "a"])` 得 1）。
  const tail = (): Abs =>
    abs(absShapeForTsTypeText("[number, ...string[]]")!, undefined, undefined, "path");
  const fixed = (): Abs =>
    abs(absShapeForTsTypeText("[number, string]")!, undefined, undefined, "path");
  const at = (recv: () => Abs, body: string, fn = "f"): string =>
    formatShape(call(`export function ${fn}(t) { ${body} }`, fn, [recv()]).result);

  it("下标读：前缀位精确、尾随位 `string | undefined`、长度相对 / 抽象下标并上前缀与 undefined", () => {
    expect(at(tail, "return t[0];")).toBe("number");
    expect(at(tail, "return t[1];")).toBe("string | undefined");
    expect(at(tail, "return t[5];")).toBe("string | undefined");
    expect(at(tail, "return t[t.length - 1];")).toBe("number | string | undefined");
    expect(at(tail, "const s = t[1]; if (s !== undefined) return s.length; return 0;")).toBe(
      "number | 0",
    );
    expect(at(tail, "return t[1]?.length;")).toBe("undefined | number");
    const r = call(`export function f(t, i) { return t[i]; }`, "f", [tail(), num()]);
    expect(formatShape(r.result)).toBe("number | string | undefined");
  });

  it("守卫读：`if (t.length > 1)` 真臂里位置 1 必在 ⇒ `t[1]` 精确为 string（不再可能缺席）", () => {
    expect(at(tail, "if (t.length > 1) return t[1]; return 0;")).toBe("string | 0");
    expect(at(tail, "if (t.length > 1) return t[1].length; return 0;")).toBe("number | 0");
    expect(at(tail, "if (t.length === 1) return t[1]; return 0;")).toBe("undefined | 0");
  });

  it("spread / map 保形（前缀逐位 + 尾域）；slice / at / 解构 / 尾解构按同一规则", () => {
    expect(at(tail, "return [...t];")).toBe("[number, ...string[]]");
    expect(at(tail, "return t.map(x => x);")).toBe("[number, ...string[]]");
    expect(at(tail, "return t.slice(1);")).toBe("string[]");
    expect(at(tail, "return t.slice(0, 1);")).toBe("[number]");
    expect(at(tail, "return t.at(-1);")).toBe("number | string | undefined");
    expect(at(tail, "return t.at(1);")).toBe("string | undefined");
    expect(at(tail, "const [a, b] = t; return b;")).toBe("string | undefined");
    expect(at(tail, "const [a, ...r] = t; return r;")).toBe("string[]");
    expect(at(tail, "return [0, ...t, 9];")).toBe("[0, number, ...(string | 9)[]]");
  });

  it("定长元组不变：越界仍 undefined，抽象下标 / 长度相对下标仍并 undefined", () => {
    expect(at(fixed, "return t[2];")).toBe("undefined");
    expect(at(fixed, "return t[9];")).toBe("undefined");
    expect(at(fixed, "return t[t.length - 1];")).toBe("string");
    expect(at(fixed, "return t.slice(1);")).toBe("[string]");
    expect(at(fixed, "return t.at(1);")).toBe("string");
    expect(at(fixed, "return t.map(x => x);")).toBe("[number, string]");
    const r = call(`export function f(t, i) { return t[i]; }`, "f", [fixed(), num()]);
    expect(formatShape(r.result)).toBe("number | string | undefined");
  });

  it("Route A：TS 尾随 rest 元组注解被忽略，`.ts` 与剥除注解后的 `.js` 同口径（入口回落 any，三处均记 L2）", () => {
    const src = `type Tail = [number, ...string[]];
export function len(t: Tail) { return t[1].length; }
export function guardLen(t: Tail) { if (t.length > 1) return t[1].length; return 0; }
export function last(t: Tail) { return t[t.length - 1]; }
`;
    const strippedSrc = `export function len(t) { return t[1].length; }
export function guardLen(t) { if (t.length > 1) return t[1].length; return 0; }
export function last(t) { return t[t.length - 1]; }
`;
    const r = checkSource("/t/rest-tuple-reads.ts", src, pTrue);
    const js = checkSource("/t/rest-tuple-reads.js", strippedSrc, pTrue);
    const l2Of = (rep: typeof r): string[] =>
      rep.issues.filter((i) => i.code === "nudo:entry-may-throw").map((i) => i.fn ?? "");
    // 注解不再播种入口域：无守卫的 len 与守卫后的 guardLen / last 都落 any
    expect(l2Of(r)).toEqual(["len", "guardLen", "last"]);
    expect(l2Of(r)).toEqual(l2Of(js));
    expect(r.signatures.map((s) => [s.name, s.display])).toEqual(
      js.signatures.map((s) => [s.name, s.display]),
    );
  });
});

describe("注解面的协议成员与构造签名", () => {
  const typed = (text: string): Abs | undefined => absTypeForTsTypeText(text);
  const elementDomain = (text: string): string | undefined => {
    const carried = typed(text)?.facets?.genElements;
    return carried === undefined ? undefined : formatShape(carried[0]!);
  };

  it("对象类型的 `[Symbol.iterator](): Iterator<T>` / `[Symbol.asyncIterator]()` 进 Shape，元素域携带在 `facets.genElements` 上", () => {
    // 协议槽是 symbol 键：在槽表里以 @@ 实体名存在（for...of 的证据），
    // 但展示面不发布运行时不存在的字符串属性。
    const mapped = typed("{ [Symbol.iterator](): Iterator<number> }");
    const slots = (mapped as unknown as { shape: { slots: Record<string, unknown> } }).shape.slots;
    expect(Object.keys(slots)).toEqual(["@@iterator"]);
    expect(shaped("{ [Symbol.iterator](): Iterator<number> }")).toBe(
      '{ "@@iterator": () => { next: () => ?, "@@iterator"?: () => …cycle } }',
    );
    expect(elementDomain("{ [Symbol.iterator](): Iterator<number> }")).toBe("number");
    expect(elementDomain("{ [Symbol.asyncIterator](): AsyncIterator<string> }")).toBe("string");
    // 同时声明两者（`AsyncIterableIterator`）⇒ 元素域取并。
    expect(elementDomain("{ [Symbol.iterator](): Iterator<number>; [Symbol.asyncIterator](): AsyncIterator<string> }")).toBe(
      "number | string",
    );
    // 只声明 `next()`：迭代器面，不是可迭代值 ⇒ 不携带元素域。
    expect(shaped("{ next(): { value: number, done: boolean } }")).toBe(
      "{ next: () => { value: number, done: boolean } }",
    );
    expect(elementDomain("{ next(): { value: number, done: boolean } }")).toBeUndefined();
  });

  it("内建可迭代泛型经同一条链携带元素域：实参就是元素（`Generator<number>`），lib 里写死的元素按名解析（`DOMTokenList` ⇒ string）", () => {
    expect(elementDomain("Iterable<number>")).toBe("number");
    expect(elementDomain("Generator<number>")).toBe("number");
    expect(elementDomain("AsyncGenerator<number>")).toBe("number");
    expect(elementDomain("DOMTokenList")).toBe("string");
    // 裸名 `Generator`：可迭代，但元素域不可知。
    expect(elementDomain("Generator")).toBe("unknown");
  });

  it("构造签名是 fn 形状且不带裸调用面（`facets.callable = false`）；与调用签名并存时按调用签名发布", () => {
    const ctor = typed("new (x: number) => string")!;
    expect(formatShape(ctor)).toBe("new (number) => string");
    expect(ctor.facets?.callable).toBe(false);
    const both = typed("{ (x: number): string; new (x: number): string }")!;
    expect(formatShape(both)).toBe("(number) => string");
    expect(both.facets?.callable).toBeUndefined();
  });

  it("TS lib 里有品牌的宿主类型映射成品牌实例（含构造器自建实例面的 `TextEncoder`）；没有运行期模型的接口是开放对象；lib 外的名字仍映射失败", () => {
    expect(typed("RegExp")?.shape).toMatchObject({ k: "brand", name: "RegExp" });
    expect(typed("Uint8Array")?.shape).toMatchObject({ k: "brand", name: "Uint8Array" });
    expect(typed("TypeError")?.shape).toMatchObject({ k: "brand", name: "TypeError" });
    expect(typed("TextEncoder")?.shape).toMatchObject({ k: "brand", name: "TextEncoder" });
    expect(shaped("HTMLElement")).toBe("{  }");
    expect(typed("Uint9Array")).toBeUndefined();
    const r = call(
      `export function f(u) { return u.BYTES_PER_ELEMENT; }`,
      "f",
      [typed("Uint8Array")!],
    );
    expect(formatShape(r.result)).toBe("1");
  });

  it("`typeof <宿主全局值>`：对象值是开放对象，标准全局函数按声明映射，谁都没声明的名字映射失败", () => {
    expect(shaped("typeof console")).toBe("{  }");
    expect(shaped("typeof parseInt")).toBe("(string, radix?: number) => number");
    expect(shaped("typeof parseFloat")).toBe("(string) => number");
    expect(shaped("typeof isNaN")).toBe("(number) => boolean");
    expect(shaped("typeof encodeURIComponent")).toBe("(string | number | boolean) => string");
    expect(typed("typeof notDeclaredAnywhere")).toBeUndefined();
  });

  it("模板字面量类型按 string 域映射（Abs 没有字符串模式维度）", () => {
    expect(shaped("`u${number}`")).toBe("string");
    expect(shaped("`a${string | number}b`")).toBe("string");
  });
});

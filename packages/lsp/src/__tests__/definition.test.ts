import { describe, it, expect } from "vitest";
import { parse } from "@nudojs/parser";
import { buildSymbolTable, findDefinition, findReferences, resolveDefinition } from "../symbols.ts";

describe("symbol table", () => {
  it("finds function definition", () => {
    const source = `function add(a, b) { return a + b; }`;
    const ast = parse(source);
    const table = buildSymbolTable(ast, "file:///test.js");
    const def = findDefinition(table, "add");
    expect(def).not.toBeNull();
    expect(def!.kind).toBe("function");
    expect(def!.loc.start.line).toBe(1);
  });

  it("finds variable definition", () => {
    const source = `const x = 42;`;
    const ast = parse(source);
    const table = buildSymbolTable(ast, "file:///test.js");
    const def = findDefinition(table, "x");
    expect(def).not.toBeNull();
    expect(def!.kind).toBe("variable");
  });

  it("collects references", () => {
    const source = `const x = 42; const y = x + 1;`;
    const ast = parse(source);
    const table = buildSymbolTable(ast, "file:///test.js");
    const refs = table.references.filter((r) => r.name === "x");
    expect(refs.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// 定义 / 引用面按绑定事实给：模块符号表是语义索引的投影（作用域链、声明序、
// 私有成员、导出别名都只有索引一份事实）
// ---------------------------------------------------------------------------
describe("符号表按绑定事实给定义与引用", () => {
  const URI = "file:///bindings.js";
  type Pos = { line: number; column: number };
  /** `src` 里第 nth 个 `needle` 的位置（与 loc 同口径：1 基行、0 基列）。 */
  const at = (src: string, needle: string, nth = 0): Pos => {
    let offset = -1;
    for (let k = 0; k <= nth; k++) offset = src.indexOf(needle, offset + 1);
    if (offset < 0) throw new Error(`fixture 缺少 ${needle}`);
    const before = src.slice(0, offset);
    return { line: before.split("\n").length, column: offset - (before.lastIndexOf("\n") + 1) };
  };
  const shift = (p: Pos, n: number): Pos => ({ line: p.line, column: p.column + n });
  const key = (p: Pos): string => `${p.line}:${p.column}`;
  const tableOf = (src: string) => buildSymbolTable(parse(src), URI);
  const refsOf = (src: string, name: string): string[] =>
    findReferences(tableOf(src), name).map((r) => `${r.name}@${r.loc.start.line}:${r.loc.start.column}`);
  /** 光标在 `cursor` 处时 `name` 的定义（名字:种类@位置）；查不到 = null。 */
  const defAt = (src: string, name: string, cursor: Pos): string | null => {
    const def = findDefinition(tableOf(src), name, cursor);
    return def ? `${def.name}:${def.kind}@${def.loc.start.line}:${def.loc.start.column}` : null;
  };

  it("对象解构的 rest 元素是绑定：有定义（F12 跳转落到位），声明位与用点都是引用", () => {
    const src = `const { keep, ...rest } = shape;
export const out = [rest.a, rest.b];
`;
    const decl = at(src, "rest }");
    expect(defAt(src, "rest", at(src, "rest.a"))).toBe(`rest:variable@${key(decl)}`);
    expect(refsOf(src, "rest")).toEqual([
      `rest@${key(decl)}`,
      `rest@${key(at(src, "rest.a"))}`,
      `rest@${key(at(src, "rest.b"))}`,
    ]);
    const def = resolveDefinition(URI, src, "rest", { at: at(src, "rest.a") });
    expect(def && `${def.name}@${def.loc.start.line}:${def.loc.start.column}`).toBe(`rest@${key(decl)}`);
    // 对照：数组 rest 一直如此
    const arr = `const [head, ...tail] = items;\nexport const n = tail.length;\n`;
    expect(defAt(arr, "tail", at(arr, "tail.length"))).toBe(`tail:variable@${key(at(arr, "tail]"))}`);
  });

  it("解构简写的声明位是属性键、不进引用——带默认值与不带同形", () => {
    const plain = `function f({ x }) {\n  return x;\n}\n`;
    const withDefault = `function f({ x = 1 }) {\n  return x;\n}\n`;
    for (const src of [plain, withDefault]) {
      expect(refsOf(src, "x")).toEqual([`x@${key(at(src, "x", 1))}`]);
      expect(defAt(src, "x", at(src, "x", 1))).toBe(`x:variable@${key(at(src, "x"))}`);
    }
    // 非简写的属性元素（`{ y: x }`）的声明位照旧算引用
    const aliased = `function g({ y: x }) {\n  return x;\n}\n`;
    expect(refsOf(aliased, "x")).toEqual([`x@${key(at(aliased, "x", 0))}`, `x@${key(at(aliased, "x", 1))}`]);
  });

  it("属性键不是引用：类字段 / accessor 字段 / 方法键，以及 import.meta 与 new.target 的两段", () => {
    const src = `const meta = 1;
const target = 2;
const field = 3;
const acc = 4;
const m = 5;
class C {
  field = field;
  accessor acc = acc;
  m() { return import.meta.url ?? new.target; }
}
`;
    expect(refsOf(src, "field")).toEqual([`field@${key(shift(at(src, "field = field"), 8))}`]);
    expect(refsOf(src, "acc")).toEqual([`acc@${key(shift(at(src, "acc = acc"), 6))}`]);
    expect(refsOf(src, "m")).toEqual([]);
    expect(refsOf(src, "meta")).toEqual([]);
    expect(refsOf(src, "target")).toEqual([]);
    expect(refsOf(src, "import")).toEqual([]);
  });

  it("私有成员的定义与引用：方法、字段、accessor 字段都是所属类作用域里的定义", () => {
    const src = `class C {
  #count = 0;
  accessor #label = "n";
  #bump() { return ++this.#count; }
  label() { return this.#label + this.#count; }
}
`;
    // 私有名的位置 = `#` 后的标识符
    const nameAt = (needle: string, nth = 0): Pos => shift(at(src, needle, nth), 1);
    expect(defAt(src, "#count", nameAt("#count", 1))).toBe(`#count:variable@${key(nameAt("#count"))}`);
    expect(defAt(src, "#label", nameAt("#label", 1))).toBe(`#label:variable@${key(nameAt("#label"))}`);
    expect(defAt(src, "#bump", nameAt("#bump"))).toBe(`#bump:function@${key(nameAt("#bump"))}`);
    expect(refsOf(src, "#count")).toEqual([
      `#count@${key(nameAt("#count", 1))}`,
      `#count@${key(nameAt("#count", 2))}`,
    ]);
    expect(refsOf(src, "#bump")).toEqual([]);
    // 私有名的引用范围 = 所属类（不串同名的模块级绑定）
    const scope = (findReferences(tableOf(src), "#count")[0]!.loc as unknown as { scope: { start: Pos } }).scope;
    expect(scope.start).toEqual({ line: 1, column: 0 });
  });

  it("定义按声明位的源码序登记：函数名 → 形参 → 体内声明；方法形参先于私有名；导出别名殿后", () => {
    const src = `import { load as runLoad } from "./m.js";
const { a, b: [c] } = o;
function f(p, q = 1) { var v; }
class C { #m(x) { return x; } }
export { a as aa };
`;
    const keys = [...tableOf(src).definitions.keys()].filter((k) => k.includes("@"));
    expect(keys.map((k) => k.slice(0, k.lastIndexOf("@")))).toEqual([
      "runLoad", "a", "c", "f", "p", "q", "v", "C", "x", "#m", "aa",
    ]);
  });
});

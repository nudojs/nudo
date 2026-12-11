import { describe, it, expect } from "vitest";
import {
  abs,
  num,
  str,
  bool,
  numLit,
  strLit,
  boolLit,
  objOf,
  type Abs,
} from "@nudojs/core";
import {
  generateDts,
  generateFunctionDtsLines,
  projectModuleDts,
} from "../dts-generator.ts";
import { absToDtsTypeText as absToTSType } from "../dts-type.ts";
import { analyzeFile } from "@nudojs/service";
import { neverAbs, undefLit, tupleSparse, tupleDense, tupleLead, tupleTrail, tupleMulti } from "./fixtures.ts";

const arrOf = (element: Abs): Abs => abs({ k: "arr", element }, undefined, undefined, "exact");
const tupleOf = (elements: Abs[], rest?: Abs): Abs =>
  abs({ k: "tuple", elements, rest }, undefined, undefined, "exact");
const promiseOf = (inner: Abs): Abs => abs({ k: "eff", eff: "promise", inner }, undefined, undefined, "exact");
const brandOf = (name: string): Abs => abs({ k: "brand", name, shape: objOf({}) }, undefined, undefined, "path");
const unionOf = (...members: Abs[]): Abs => abs({ k: "sum", members }, undefined, undefined, "exact");
const fnAbs = (params: string[], returnType?: Abs, paramTypes?: Abs[]): Abs =>
  abs({ k: "fn", params, returnType, paramTypes }, undefined, undefined, "exact");
const nullLit = (): Abs => abs({ k: "unknown" }, { op: "lit", value: null }, undefined, "exact");
const unknownAbs = (): Abs => abs({ k: "unknown" }, undefined, undefined, "partial");

const bigintPrim = (): Abs => abs({ k: "prim", type: "bigint" }, undefined, undefined, "exact");

describe("absToTSType", () => {
  it("converts literal number；converts literal string；converts literal boolean；converts null and undefined；converts primitive types；converts object type；converts array type；converts union array type with parens；converts tuple type；converts tuple ", () => {
  {
    expect(absToTSType(numLit(42))).toBe("42");
  }
  {
    expect(absToTSType(strLit("hello"))).toBe('"hello"');
  }
  {
    expect(absToTSType(boolLit(true))).toBe("true");
  }
  {
    expect(absToTSType(nullLit())).toBe("null");
    expect(absToTSType(undefLit())).toBe("undefined");
  }
  {
    expect(absToTSType(num())).toBe("number");
    expect(absToTSType(str())).toBe("string");
    expect(absToTSType(bool())).toBe("boolean");
  }
  {
    const obj = objOf({ x: { value: num() }, y: { value: str() } });
    expect(absToTSType(obj)).toBe("{ x: number; y: string }");
  }
  {
    expect(absToTSType(arrOf(num()))).toBe("number[]");
  }
  {
    expect(absToTSType(arrOf(unionOf(num(), str())))).toBe("(number | string)[]");
  }
  {
    expect(absToTSType(tupleOf([num(), str()]))).toBe("[number, string]");
  }
  {
    expect(absToTSType(tupleOf([str()], unionOf(num(), str())))).toBe(
      "[string, ...(number | string)[]]",
    );
  }
  {
    expect(absToTSType(tupleOf([str()], fnAbs(["x"], num(), [num()])))).toBe(
      "[string, ...((x: number) => number)[]]",
    );
  }
  {
    expect(absToTSType(tupleOf([str()], arrOf(unionOf(num(), str()))))).toBe(
      "[string, ...(number | string)[]]",
    );
  }
  {
    // [1, ...string] 拓宽不得塌成 number[]（拒绝合法值）；rest 与固定位同型才退化 array
    const heterogeneous = {
      name: "f",
      cases: [{ name: "c", argAbs: [tupleOf([numLit(1)], str())], args: [], abs: num() }],
    } as never as Parameters<typeof generateFunctionDtsLines>[0];
    expect(generateFunctionDtsLines(heterogeneous).join("\n")).toContain(
      "arg0: [number, ...string[]]",
    );
    const homogeneous = {
      name: "f",
      cases: [{ name: "c", argAbs: [tupleOf([numLit(1), numLit(2)], num())], args: [], abs: num() }],
    } as never as Parameters<typeof generateFunctionDtsLines>[0];
    expect(generateFunctionDtsLines(homogeneous).join("\n")).toContain("arg0: number[]");
  }
  {
    // hole 槽（`1 in a` 为 false）不得伪装成显式 undefined 元素
    const sparse = tupleSparse();
    const dense = tupleDense();
    expect(absToTSType(sparse)).toBe("[1, hole: undefined, 3]");
    expect(absToTSType(dense)).toBe("[1, undefined, 3]");
  }
  {
    const lead = tupleLead();
    expect(absToTSType(lead)).toBe("[hole: undefined, 1]");
    const trail = tupleTrail();
    expect(absToTSType(trail)).toBe("[1, hole: undefined]");
    const multi = tupleMulti();
    expect(absToTSType(multi)).toBe("[hole: undefined, 1, hole: undefined]");
  }
  {
    expect(absToTSType(promiseOf(num()))).toBe("Promise<number>");
  }
  {
    expect(absToTSType(brandOf("Error"))).toBe("Error");
  }
  {
    expect(absToTSType(unionOf(num(), str()))).toBe("number | string");
  }
  {
    expect(absToTSType(neverAbs())).toBe("never");
    expect(absToTSType(unknownAbs())).toBe("unknown");
  }
  {
    const f = fnAbs(["...args"], num(), [unionOf(num(), str())]);
    expect(absToTSType(f)).toBe("(...args: (number | string)[]) => number");
  }
  {
    const f = fnAbs(["...args"], num(), [tupleOf([num()])]);
    // 元组类型在数组元素位无需额外括号（sum/fn 才需要，wrapComplexAbs 口径）
    expect(absToTSType(f)).toBe("(...args: [number][]) => number");
  }
  {
    const f = fnAbs(["...args"], num(), [num()]);
    expect(absToTSType(f)).toBe("(...args: number[]) => number");
  }
  {
    const f = fnAbs(["...args"], num());
    expect(absToTSType(f)).toBe("(...args: unknown[]) => number");
  }
  {
    const f = fnAbs(["x", "options?"], num(), [num(), objOf({})]);
    // 零成员对象不再是 TS 的 `{}`（= 任意非 nullish 值）⇒
    // `Record<string, never>`（空对象类型）
    expect(absToTSType(f)).toBe("(x: number, options?: Record<string, never>) => number");
  }
  {
    const f = fnAbs(["a-b?"], num(), [num()]);
    expect(absToTSType(f)).toBe("(arg0: number) => number");
  }
});
























});

describe("generateDts", () => {
  it("generates .d.ts from analysis result；generates single overload for single case；uses actual parameter names from AST；generates JSDoc comments；generates JSDoc with case names for multiple overloads；handles rest parameters；widens literal param", () => {
  {
    const source = `
/**
 * @nudo:case "concrete" (1, 2)
 * @nudo:case "symbolic" (number(), number())
 */
function add(a, b) {
  return a + b;
}
`;
    const result = analyzeFile("/test/gen.js", source);
    const dts = generateDts(result);
    // 行为已修复：不再按 case 生成字面量重载（`): 3;` 会拦截 safeSqrt(5)
    // 这类合法调用），改为单一 widen 主签名，字面量精度保留在 JSDoc Case: 行
    expect(dts).toContain("export declare function add(a: number, b: number): number;");
    expect(dts.match(/export declare function add\b/g)).toHaveLength(1);
    expect(dts).toContain("Case: concrete (1, 2) => 3");
    // symbolic case 与主签名同形（无信息损失），不再重复罗列
    expect(dts).not.toContain("): 3;");
    expect(dts).not.toContain("Case: symbolic");
  }
  {
    const source = `
/**
 * @nudo:case "test" (number())
 */
function identity(x) {
  return x;
}
`;
    const result = analyzeFile("/test/single.js", source);
    const dts = generateDts(result);
    expect(dts).toContain("export declare function identity");
    expect(dts).toContain("x: number");
  }
  {
    const source = `
/**
 * @nudo:case "numbers" (number(), number())
 */
function add(a, b) {
  return a + b;
}
`;
    const result = analyzeFile("/test/params.js", source);
    const dts = generateDts(result);
    expect(dts).toContain("a: number");
    expect(dts).toContain("b: number");
    expect(dts).not.toContain("arg0");
    expect(dts).not.toContain("arg1");
  }
  {
    const source = `
/**
 * @nudo:case "test" (string())
 */
function greet(name) {
  return "hello " + name;
}
`;
    const result = analyzeFile("/test/jsdoc.js", source);
    const dts = generateDts(result);
    expect(dts).toContain("/**");
    expect(dts).toContain("* @param name - string");
    expect(dts).toContain("* @returns");
    expect(dts).toContain("*/");
  }
  {
    const source = `
/**
 * @nudo:case "str" (string()) => number()
 * @nudo:case "num" (number()) => string()
 */
function convert(x) {
  return typeof x === "string" ? Number(x) : String(x);
}
`;
    const result = analyzeFile("/test/multi.js", source);
    const dts = generateDts(result);
    expect(dts).toContain("Case: str");
    expect(dts).toContain("Case: num");
  }
  {
    const source = `
/**
 * @nudo:case "test" (array(number()))
 */
function sum(...nums) {
  return nums;
}
`;
    const result = analyzeFile("/test/rest.js", source);
    const dts = generateDts(result);
    expect(dts).toContain("...nums");
  }
  {
    const source = `
/**
 * @nudo:case "valid" (10)
 * @nudo:case "negative" (-1)
 */
function safeSqrt(x) {
  if (x < 0) {
    throw new RangeError("negative input");
  }
  return x;
}
`;
    const result = analyzeFile("/test/sqrt2.js", source);
    const dts = generateDts(result);
    // 单一 widen 主签名。**参数面与返回面同源**（）：无断言的 case
    // 指令只是**见证**（"这次调用没抛、返回了这个"），不是调用域声明 ⇒
    // 产物面取**推断域**（入口求值：实参无约束 ⇒ 返回 unknown），而不是把两个
    // 点观测 join 成 number —— 后者会发布一个**不 sound** 的契约
    // （`safeSqrt` 之外的真函数也接受别的实参，发布 number 会假红拒绝）。
    expect(dts).toContain("export declare function safeSqrt(x: unknown): unknown;");
    expect(dts.match(/export declare function safeSqrt\b/g)).toHaveLength(1);
    // 字面量精度（含 throwing case 的 never）保留在 JSDoc
    expect(dts).toContain("Case: valid (10) => 10");
    expect(dts).toContain("Case: negative (-1) => never");
  }
  {
    const source = `
/**
 * @nudo:case "only" (42)
 */
function pass(x) {
  return x;
}
`;
    const result = analyzeFile("/test/single-literal.js", source);
    const dts = generateDts(result);
    // 同上：单点观测不独占产物面（返回面取推断域 ⇒ unknown）——见 safeSqrt 用例的说明
    expect(dts).toContain("export declare function pass(x: unknown): unknown;");
    expect(dts.match(/export declare function pass\b/g)).toHaveLength(1);
  }
  {
    const source = `
/**
 * @nudo:case "s" ("fast")
 * @nudo:case "b" (true)
 */
function flag(x) {
  return x;
}
`;
    const result = analyzeFile("/test/flag.js", source);
    const dts = generateDts(result);
    // 同上：无断言 case 指令是见证、不是域声明 ⇒ 产物面取推断域（见 safeSqrt 用例的说明）
    expect(dts).toContain("export declare function flag(x: unknown): unknown;");
    expect(dts).toContain('Case: s ("fast") => "fast"');
  }
  {
    const fn = {
      name: "big",
      loc: { start: { line: 1, column: 0 }, end: { line: 1, column: 9 } },
      paramNames: ["n"],
      cases: [
        {
          name: "c",
          argAbs: [bigintPrim()],
          abs: bigintPrim(),
          throwsAbs: neverAbs(),
        },
      ],
    };
    const dts = generateDts({ functions: [fn] } as unknown as Parameters<typeof generateDts>[0]);
    expect(dts).toContain("export declare function big(n: bigint): bigint;");
  }
  {
    const source = `
/**
 * @nudo:case "one" (number())
 * @nudo:case "two" (number(), string())
 */
function either(x, y) {
  return y === undefined ? x : y;
}
`;
    const result = analyzeFile("/test/either.js", source);
    const dts = generateDts(result);
    expect(dts).toContain("either(x: number, y?: string)");
    expect(dts.match(/export declare function either\b/g)).toHaveLength(1);
  }
  {
    const fn = {
      name: "entryOnly",
      loc: { start: { line: 1, column: 0 }, end: { line: 1, column: 9 } },
      paramNames: ["x"],
      cases: [],
      combinedAbs: promiseOf(num()),
    };
    const dts = generateDts({ functions: [fn] } as unknown as Parameters<typeof generateDts>[0]);
    expect(dts).toBe("export declare function entryOnly(...args: unknown[]): Promise<number>;\n");
  }
  {
    const source = `
// @nudo:case "t" ([1, 2, 3, 4, 5])
function reduceSum(arr) {
  return arr.reduce((a, b) => a + b, 0);
}
`;
    const result = analyzeFile("/test/reduce.js", source);
    const dts = generateDts(result);
    // 行为已修复：定长 widened 元组 [number×5] 会拒收变长合法实参
    // （tsc TS2345），字面量长度只是单次调用观察，不构成约束 → number[]
    expect(dts).toContain("export declare function reduceSum(arr: number[]): number;");
    expect(dts).toContain("Case: t ([1, 2, 3, 4, 5]) => 15");
  }
  {
    const source = `
// @nudo:case "t" ([1, "two"])
function pair(p) {
  return p;
}
`;
    const result = analyzeFile("/test/pair.js", source);
    const dts = generateDts(result);
    // 异构元素保留 widened 定长元组：[number, string] 的位置语义真实，
    // 且不拦截合法的按位调用；返回位（协变）保留字面量精度
    expect(dts).toContain("export declare function pair(p: [number, string]): [1, \"two\"];");
  }
  {
    const source = `
/**
 * @nudo:case "concrete" ({ name: "Alice", age: 30 })
 */
function greet(person) {
  return \`Hello, \${person.name}! You are \${person.age} years old.\`;
}
`;
    const result = analyzeFile("/test/greet1.js", source);
    const dts = generateDts(result);
    // 单 case 对象参数：属性值递归 widen（否则 greet({ name: "Bob", age: 20 })
    // 不匹配 { name: "Alice"; age: 30 }，同类拦截问题）
    expect(dts).toContain("export declare function greet(person: { name: string; age: number }): string;");
    expect(dts).toContain('Case: concrete ({ name: "Alice"; age: 30 })');
  }
  {
    const source = `
// @nudo:case "t" ([1, 2])
function tupleEcho(arr) {
  return arr;
}
`;
    const result = analyzeFile("/test/echo.js", source);
    const dts = generateDts(result);
    // 参数位（逆变）递归 widen → number[]；返回位（协变）保留字面量精度
    expect(dts).toContain("export declare function tupleEcho(arr: number[]): [1, 2];");
  }
  {
    const source = `
/**
 * @nudo:case "a" ({ id: 1 })
 * @nudo:case "b" ({ id: 2 })
 */
function byId(q) {
  return q.id;
}
`;
    const result = analyzeFile("/test/byid.js", source);
    const dts = generateDts(result);
    // 两个同形对象 widen 后都成 { id: number }，按渲染串去重避免
    // `{ id: number } | { id: number }` 重复成员
    expect(dts).toContain("export declare function byId(q: { id: number }): number;");
    expect(dts).not.toContain("{ id: number } | { id: number }");
  }
  {
    const fn = {
      name: "pair",
      loc: { start: { line: 1, column: 0 }, end: { line: 1, column: 9 } },
      // 两个解构参数在 AST 提取时都叫 "_"；重名会让 .d.ts 非法（TS2300）
      paramNames: ["_", "_"],
      cases: [
        {
          name: "c",
          argAbs: [
            objOf({ a: { value: num() } }),
            objOf({ b: { value: str() } }),
          ],
          abs: num(),
          throwsAbs: neverAbs(),
        },
      ],
    };
    const dts = generateDts({ functions: [fn] } as unknown as Parameters<typeof generateDts>[0]);
    expect(dts).toContain("export declare function pair(_: { a: number }, _2: { b: string }): number;");
    expect(dts).toContain("@param _2 - { b: string }");
  }
  {
    const fn = {
      name: "fetchData",
      loc: { start: { line: 1, column: 0 }, end: { line: 1, column: 9 } },
      paramNames: [],
      cases: [
        {
          name: "test",
          argAbs: [],
          abs: promiseOf(numLit(42)),
          throwsAbs: neverAbs(),
        },
      ],
    };
    const dts = generateDts({ functions: [fn] } as unknown as Parameters<typeof generateDts>[0]);
    // widen 只作用于顶层标量字面量；Promise 载荷精度保留（既有行为）
    expect(dts).toContain("export declare function fetchData(): Promise<42>;");
  }
});


















});

// ---------------------------------------------------------------------------
// 入口注解证据 → 产物面（BUG-241 / BUG-246 / BUG-251）
// ---------------------------------------------------------------------------
describe("入口注解证据进 dts（默认值 / 整参默认解构 / 可选形参）", () => {
  const dts = (file: string, src: string) => generateDts(analyzeFile(file, src));

  it("BUG-241 解构形参的整参默认值注解读 left pattern（产物不是 _p0?: unknown）", () => {
    const out = dts(
      "/test/b241-dts.ts",
      `export function dd3({ a }: { a: number } = { a: 1 }): string { return a.toFixed(); }\n`,
    );
    // BUG-420：声明签名允许带默认值的解构形参带 `?`（tsc 同形）。
    expect(out).toContain("{ a }?: { a: number }");
    expect(out).not.toContain("_p0?: unknown");
  });

  it("BUG-246 无注解默认形参的产物形参取初始值域；返回位不被 any 观测覆盖", () => {
    const out = dts(
      "/test/b246-dts.ts",
      [
        `export function noannot(a = 1): string { return a.toFixed(2); }`,
        `export function twoDefaults(a = 1, b = "x"): string { return b + a; }`,
      ].join("\n"),
    );
    expect(out).toContain("noannot(a?: number): string");
    expect(out).toContain("twoDefaults(a?: number, b?: string): string");
    expect(out).not.toContain("number | string");
  });

  it("BUG-251 可选形参的返回位保留 undefined 臂（与 tsc 同宽）", () => {
    const out = dts(
      "/test/b251-dts.ts",
      `export function optNum(x?: number): number | undefined { return x; }\n`,
    );
    expect(out).toContain("optNum(x?: number): number | undefined");
    expect(out).not.toContain("optNum(x?: number): number;");
  });
});

describe("dts dropped 成员台账", () => {
  it("无源码名的用户符号成员在模块面留 dropped 注释", () => {
    const symbolObj = objOf({
      "@@sym#7": { value: num(), symbolKey: true },
    } as never);
    const surface = {
      exportBindings: new Map([["x", "x"]]),
      reexports: [],
      classes: new Map(),
      values: new Map([["x", { kind: "const", nonFunctionValue: true }]]),
    } as never as Parameters<typeof projectModuleDts>[0];
    const proj = projectModuleDts(surface, [], {
      values: new Map([["x", symbolObj]]),
    });
    const text = proj.lines.join("\n");
    expect(text).toContain("// nudo:dropped-type-member @@sym#7");
    expect(text).toContain("declare const x: Record<string, never>;");
  });
});

// ---------------------------------------------------------------------------
// 函数值的自有成员 → 产物面（expando / 类型字面量的调用签名 + 成员）
// ---------------------------------------------------------------------------
describe("函数值的自有成员进 dts", () => {
  const fnWith = (
    slots: Record<string, { value: Abs; optional?: boolean; readonly?: boolean }>,
  ): Abs => abs({ k: "fn", params: [], returnType: num(), slots }, undefined, undefined, "exact");
  const withTag = fnWith({ tag: { value: str() } });

  it("无 expando 的函数仍是纯函数类型（空槽表 / prototype 物理槽 / length·name 不是成员）", () => {
    expect(absToTSType(fnAbs([], num()))).toBe("() => number");
    expect(absToTSType(fnWith({}))).toBe("() => number");
    expect(
      absToTSType(
        fnWith({ prototype: { value: objOf({}) }, length: { value: numLit(0) }, name: { value: strLit("f") } }),
      ),
    ).toBe("() => number");
  });

  it("expando 成员发布成 `(签名) & { 成员 }`；可选 / readonly 标记与对象槽同口径", () => {
    expect(absToTSType(fnWith({ tag: { value: strLit("x") }, n: { value: num(), optional: true } }))).toBe(
      '(() => number) & { tag: "x"; n?: number }',
    );
    expect(absToTSType(fnWith({ fixed: { value: num(), readonly: true } }))).toBe(
      "(() => number) & { readonly fixed: number }",
    );
  });

  it("TS 优先级：数组元素 / 元组 rest / 可选槽位上的带成员函数加括号；联合成员不加", () => {
    expect(absToTSType(arrOf(withTag))).toBe("((() => number) & { tag: string })[]");
    expect(absToTSType(tupleOf([numLit(1)], withTag))).toBe("[1, ...((() => number) & { tag: string })[]]");
    expect(absToTSType(objOf({ cb: { value: withTag, optional: true } }))).toBe(
      "{ cb?: (() => number) & { tag: string } }",
    );
    expect(absToTSType(unionOf(nullLit(), withTag))).toBe("null | (() => number) & { tag: string }");
  });
});

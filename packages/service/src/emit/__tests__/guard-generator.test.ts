import { describe, it, expect } from "vitest";
import { abs, num, str, objOf, type Abs } from "@nudojs/core";
import { generateGuardFunctionFromAbs } from "../guard-generator.ts";
import { loadGeneratedModule } from "./fixtures.ts";

const arrOf = (element: Abs): Abs => abs({ k: "arr", element }, undefined, undefined, "exact");
const unionOf = (...members: Abs[]): Abs => abs({ k: "sum", members }, undefined, undefined, "exact");

describe("guard-generator", () => {
  it("generates guard for string type", () => {
    const guard = generateGuardFunctionFromAbs("isString", str());
    expect(guard).toContain('typeof data === "string"');
  });

  it("generates guard for object type", () => {
    const obj = objOf({ name: { value: str() }, age: { value: num() } });
    const guard = generateGuardFunctionFromAbs("isUser", obj);
    expect(guard).toContain('typeof data === "object"');
    expect(guard).toContain("data.name");
    expect(guard).toContain("data.age");
  });

  it("generates guard for union type", () => {
    const union = unionOf(str(), num());
    const guard = generateGuardFunctionFromAbs("isStringOrNumber", union);
    expect(guard).toContain("||");
  });

  it("generates guard for array type", () => {
    const guard = generateGuardFunctionFromAbs("isStringArray", arrOf(str()));
    expect(guard).toContain("Array.isArray(data)");
  });
});

describe("槽克隆不得吞掉 __proto__ 槽", () => {
/**
 * `stripInvisibleSlots()` 用**普通对象赋值**克隆槽表（`slots[k] = …`），
 * `k === "__proto__"` 会命中 `Object.prototype.__proto__` 的 setter ⇒ 克隆体
 * 没有该自有键 ⇒ 守卫退化成「只要是对象」：
 *
 * ```ts
 * // 输入 { ["__proto__"]: 1 } 的输出域
 * return typeof data === "object" && data !== null && !Array.isArray(data);   // 旧
 * ```
 *
 * 发布的 `is<fn>Output` 于是**接受** `{}` 与 `{ ["__proto__"]: 2 }`（同一次
 * 导出的 standard / zod 校验器 REJECT）。计算键写法 `["__proto__"]: v`
 * 在对象字面量里创建的是**自有**数据属性 ⇒ 用它造 Abs。
 */
  const protoSlot = (value: Abs): Abs =>
    objOf({ ["__proto__"]: { value } } as Record<string, { value: Abs }>);

  it("顶层 __proto__ 槽：守卫带存在性 + 值子句", () => {
    const guard = generateGuardFunctionFromAbs("isfOutput", protoSlot(num()));
    expect(guard).toContain('Object.hasOwn(data, "__proto__")');
    expect(guard).toContain('data["__proto__"]');
  });

  it("嵌套 __proto__ 槽同样不被吞", () => {
    const nested = objOf({ inner: { value: protoSlot(num()) } });
    const guard = generateGuardFunctionFromAbs("isfOutput", nested);
    expect(guard).toContain('data.inner["__proto__"]');
  });

  it("对照：普通键照旧（不回归）", () => {
    const guard = generateGuardFunctionFromAbs("isfOutput", objOf({ a: { value: num() } }));
    expect(guard).toContain('Object.hasOwn(data, "a")');
    expect(guard).toContain("data.a");
  });
});

describe("索引签名守卫", () => {
  const indexed = (key: Abs, value: Abs): Abs =>
    abs(
      { k: "obj", slots: {}, index: { key, value }, open: true },
      undefined,
      undefined,
      "exact",
    );

  it("字符串索引键：已知槽之外的每个键都按值域校验", () => {
    const guard = generateGuardFunctionFromAbs("isIndexed", indexed(str(), num()));
    expect(guard).toContain("Object.keys(data).every");
    expect(guard).toContain('typeof __v === "number"');
    expect(guard).not.toMatch(/return true;/);
  });

  it("数字索引键：只校验规范数字键（对照：字符串键无此限制）", () => {
    const numeric = generateGuardFunctionFromAbs("isNumericIndexed", indexed(num(), num()));
    expect(numeric).toContain("^(?:0|[1-9]\\d*)$");
    const stringKey = generateGuardFunctionFromAbs("isStringIndexed", indexed(str(), num()));
    expect(stringKey).not.toContain("^(?:0|[1-9]\\d*)$");
  });
});

const tupleOf = (elements: Abs[], rest?: Abs): Abs =>
  abs({ k: "tuple", elements, ...(rest !== undefined ? { rest } : {}) }, undefined, undefined, "exact");

const facetObj = (facets: Abs["facets"]): Abs => ({
  shape: { k: "obj", slots: {} },
  conf: "exact",
  facets,
});

async function guardOf(a: Abs): Promise<(v: unknown) => boolean> {
  const mod = (await loadGeneratedModule(
    generateGuardFunctionFromAbs("isValue", a),
  )) as unknown as Record<string, (v: unknown) => boolean>;
  const guard = mod.isValue;
  if (!guard) throw new Error("guard export missing");
  return guard;
}

describe("object / {} 关键字与 Map / Set 容器的守卫", () => {
  it("object 关键字放行数组 / 函数 / 对象，拒原始值与 nullish", async () => {
    const guard = await guardOf(facetObj({ objKind: "object" }));
    for (const value of [[], {}, () => 1, new Date(0), new Map()]) {
      expect(guard(value), `rejected ${String(value)}`).toBe(true);
    }
    for (const value of [1, "x", true, null, undefined]) {
      expect(guard(value), `accepted ${String(value)}`).toBe(false);
    }
  });

  it("{} 关键字放行任意非 nullish 值", async () => {
    const guard = await guardOf(facetObj({ objKind: "empty" }));
    for (const value of [1, "x", true, 0n, [], () => 1, Symbol("s")]) {
      expect(guard(value), `rejected ${String(value)}`).toBe(true);
    }
    expect(guard(null)).toBe(false);
    expect(guard(undefined)).toBe(false);
  });

  it("Map / Set：容器身份 + 键值域（不是任意带 get/set 的对象）", async () => {
    const mapGuard = await guardOf(facetObj({ brand: "Map", genElements: [tupleOf([str(), num()])] }));
    expect(mapGuard(new Map([["a", 1]]))).toBe(true);
    expect(mapGuard(new Map())).toBe(true);
    expect(mapGuard(new Map([["a", "x"]]))).toBe(false);
    expect(mapGuard({ get() {}, set() {} })).toBe(false);
    expect(mapGuard(new Set())).toBe(false);

    const setGuard = await guardOf(facetObj({ brand: "Set", genElements: [num()] }));
    expect(setGuard(new Set([1, 2]))).toBe(true);
    expect(setGuard(new Set(["x"]))).toBe(false);
    expect(setGuard([])).toBe(false);
  });

  it("关键字域的产物值标注不引入 unknown 联合（strict 可编译）", () => {
    expect(generateGuardFunctionFromAbs("isValue", facetObj({ objKind: "object" }))).toContain(
      "const data: any = value;",
    );
  });
});

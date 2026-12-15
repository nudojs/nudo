import { describe, it, expect } from "vitest";
import { abs, num, str, numLit, numVar, obj, type Abs } from "@nudojs/core";
import { and, gt, ge, eq } from "@nudojs/core";
import { lit, v } from "@nudojs/core";
import { absToSchemaNode } from "../schema-generator.ts";
import {
  absToStandardSchema,
  absToStandardSchemaModule,
  validateSchemaNode,
} from "../standard-schema.ts";
import { loadGeneratedModule } from "./fixtures.ts";
import { runInNewContext } from "node:vm";

const positiveNumber = (): Abs => numVar("x", and(gt(v("x"), lit(0))), "exact");

describe("validateSchemaNode", () => {
  it("accepts positive number bound and rejects 0", () => {
    const { node } = absToSchemaNode(positiveNumber());
    expect(validateSchemaNode(node, 1)).toEqual({ value: 1 });
    const bad = validateSchemaNode(node, 0);
    expect(bad.issues).toBeDefined();
    expect(bad.issues![0]!.message).toContain("gt 0");
  });

  it("checks int refinement", () => {
    const intPred = { op: "eq" as const, a: { op: "app" as const, fn: "%", args: [v("x"), lit(1)] }, b: lit(0) };
    const { node } = absToSchemaNode(numVar("x", and(intPred, ge(v("x"), lit(0))), "exact"));
    expect(validateSchemaNode(node, 2)).toEqual({ value: 2 });
    expect(validateSchemaNode(node, 2.5).issues?.[0]?.message).toContain("integer");
    expect(validateSchemaNode(node, -1).issues?.[0]?.message).toContain("ge 0");
  });

  it("checks object required slots and paths", () => {
    const o = obj({
      id: { value: positiveNumber() },
      name: { value: str() },
    });
    const { node } = absToSchemaNode(o);
    expect(validateSchemaNode(node, { id: 1, name: "a" })).toEqual({
      value: { id: 1, name: "a" },
    });
    const missing = validateSchemaNode(node, { name: "a" });
    expect(missing.issues?.[0]?.path).toEqual(["id"]);
    expect(missing.issues?.[0]?.message).toBe("required");
    const badId = validateSchemaNode(node, { id: 0, name: "a" });
    expect(badId.issues?.[0]?.path).toEqual(["id"]);
  });

  it("checks literals and unions", () => {
    const { node: litNode } = absToSchemaNode(numLit(42));
    expect(validateSchemaNode(litNode, 42)).toEqual({ value: 42 });
    expect(validateSchemaNode(litNode, 41).issues).toBeDefined();

    const unionAbs = abs(
      { k: "sum", members: [str(), num()] },
      undefined,
      undefined,
      "exact",
    );
    const { node: u } = absToSchemaNode(unionAbs);
    expect(validateSchemaNode(u, "a")).toEqual({ value: "a" });
    expect(validateSchemaNode(u, 1)).toEqual({ value: 1 });
    expect(validateSchemaNode(u, true).issues).toBeDefined();
  });

  it("promise 需真 Promise；unknown 放行；fn / brand 有运行时判据", () => {
    // `promise` 节点此前**放行一切**（非 Promise 也被接受 ⇒ 假绿，
    // Standard Schema 校验器接受 `42`）。现按 `instanceof Promise` 判定。
    // `unknown` 无约束 ⇒ 仍放行。
    // fn / brand 自 起**不再恒真**：fn 要 `typeof === "function"`、
    // brand（全局构造器）要 `instanceof` —— 与 zod 面同口径（z.function() /
    // z.instanceof(Date)）。
    const thenable = { then() {} };
    const promiseBad = validateSchemaNode({ k: "promise" } as never, thenable);
    expect(promiseBad.issues?.[0]?.message).toContain("expected promise");
    const promiseOk = validateSchemaNode({ k: "promise" } as never, Promise.resolve(1));
    expect(promiseOk.issues).toBeUndefined();
    const unknownOk = validateSchemaNode({ k: "unknown" } as never, thenable);
    expect(unknownOk.issues).toBeUndefined();
    expect(unknownOk.value).toBe(thenable);
    const fn = validateSchemaNode({ k: "fn" } as never, thenable);
    expect(fn.issues?.[0]?.message).toContain("expected function");
    const fnOk = validateSchemaNode({ k: "fn" } as never, () => 1);
    expect(fnOk.issues).toBeUndefined();
    const brand = validateSchemaNode({ k: "brand", name: "Map" } as never, thenable);
    expect(brand.issues?.[0]?.message).toContain("expected Map");
    const brandOk = validateSchemaNode({ k: "brand", name: "Map" } as never, new Map());
    expect(brandOk.issues).toBeUndefined();
  });

  it("validates overlong tuple elements against rest (BUG-002)", () => {
    // [1, ...number]：超长元素必须满足 rest——合法放行、非法拒绝
    const withRest = abs(
      { k: "tuple", elements: [numLit(1)], rest: num() },
      undefined,
      undefined,
      "exact",
    );
    const { node } = absToSchemaNode(withRest);
    expect(validateSchemaNode(node, [1])).toEqual({ value: [1] });
    expect(validateSchemaNode(node, [1, 2, 3])).toEqual({ value: [1, 2, 3] });
    const bad = validateSchemaNode(node, [1, "x"]);
    expect(bad.issues).toBeDefined();
    expect(bad.issues![0]!.path).toEqual([1]);
    expect(bad.issues![0]!.message).toContain("number");
  });

  it("fixed tuple without rest enforces fixed arity (Bug 522)", () => {
    const fixed = abs({ k: "tuple", elements: [numLit(1)] }, undefined, undefined, "exact");
    const { node } = absToSchemaNode(fixed);
    // 定长元组：长度必须与 elements 一致（引擎 leqAbs 的 tuple arity 判定 +
    // zod 面 z.tuple 同口径）——旧语义「不设长度上限」是 （假绿）。
    const over = validateSchemaNode(node, [1, 2]);
    expect(over.issues?.[0]?.message).toContain("expected tuple of length 1");
    expect(validateSchemaNode(node, [1])).toEqual({ value: [1] });
  });

  it("generated module inline __nudoCheck enforces rest on overlong elements (BUG-002)", async () => {
    // 真执行生成模块（内嵌 CHECK_FN_SOURCE），不是只比对 validateSchemaNode
    const withRest = abs(
      { k: "tuple", elements: [numLit(1)], rest: num() },
      undefined,
      undefined,
      "exact",
    );
    const { source } = absToStandardSchema(withRest, { name: "t" });
    const mod = await loadGeneratedModule(source);
    expect(mod.t!["~standard"].validate([1, 2, 3])).toEqual({ value: [1, 2, 3] });
    const bad = mod.t!["~standard"].validate([1, "x"]);
    expect(bad.issues).toBeDefined();
    expect(bad.issues![0]!.path).toEqual([1]);
  });
});

describe("absToStandardSchemaModule", () => {
  it("emits Standard Schema v1 shape with vendor nudo", () => {
    const { source } = absToStandardSchema(positiveNumber(), { name: "scaleArg0" });
    expect(source).toContain('"~standard"');
    expect(source).toContain("version: 1");
    expect(source).toContain('vendor: "nudo"');
    expect(source).toContain("export const scaleArg0");
    expect(source).toContain("__nudoCheck");
  });

  it("generated validate body matches validateSchemaNode for gt(0)", () => {
    // 提取模块里的 node JSON 并跑同一语义（源码内嵌 CHECK + node）
    const { source } = absToStandardSchema(positiveNumber(), { name: "s" });
    const m = source.match(/__nudoCheck\((\{.*?\}), value/s);
    expect(m).toBeTruthy();
    const node = JSON.parse(m![1]!) as Parameters<typeof validateSchemaNode>[0];
    expect(validateSchemaNode(node, 1)).toEqual({ value: 1 });
    expect(validateSchemaNode(node, 0).issues).toBeDefined();
  });

  it("projects literal contract domain for standard validators", () => {
    const { node } = absToSchemaNode(numLit(42));
    expect(validateSchemaNode(node, 42)).toEqual({ value: 42 });
    expect(validateSchemaNode(node, 41).issues?.[0]?.message).toContain("42");
  });

  it("projects union of literals from or-pred", () => {
    const u = numVar("x", { op: "or", args: [eq(v("x"), lit(1)), eq(v("x"), lit(2))] }, "exact");
    const { node } = absToSchemaNode(u);
    expect(validateSchemaNode(node, 1)).toEqual({ value: 1 });
    expect(validateSchemaNode(node, 2)).toEqual({ value: 2 });
    expect(validateSchemaNode(node, 3).issues).toBeDefined();
  });

  it("multi-export module lists names", () => {
    const { source, dropped } = absToStandardSchemaModule({
      scaleOutput: num(),
      scaleArg0: positiveNumber(),
    });
    expect(source).toContain("export const scaleOutput");
    expect(source).toContain("export const scaleArg0");
    expect(Array.isArray(dropped)).toBe(true);
  });
});

describe("缺键 ≠ 显式 undefined（S6-003 第 5 次同族）", () => {
  /** lit(undefined) 的 Abs：schema 投影为 { k: "lit", value: undefined }。 */
  const undefLitAbs = (): Abs =>
    abs({ k: "prim", type: "number" }, { op: "lit", value: undefined }, undefined, "exact");

  it("required slot typed undefined: 在场 undefined 通过，缺键报 required", () => {
    const o = obj({ a: { value: undefLitAbs() } });
    const { node } = absToSchemaNode(o);
    expect(validateSchemaNode(node, { a: undefined })).toEqual({ value: { a: undefined } });
    const missing = validateSchemaNode(node, {});
    expect(missing.issues?.[0]?.message).toBe("required");
    expect(missing.issues?.[0]?.path).toEqual(["a"]);
  });

  it("required slot T|undefined: 显式 undefined 走 union 的 undefined 臂", () => {
    const unionAbs = abs(
      { k: "sum", members: [num(), undefLitAbs()] },
      undefined,
      undefined,
      "exact",
    );
    const o = obj({ a: { value: unionAbs } });
    const { node } = absToSchemaNode(o);
    expect(validateSchemaNode(node, { a: undefined })).toEqual({ value: { a: undefined } });
    expect(validateSchemaNode(node, { a: 1 })).toEqual({ value: { a: 1 } });
    const bad = validateSchemaNode(node, { a: "x" });
    expect(bad.issues).toBeDefined();
  });

  it("required number 槽对 undefined 报类型错而非 required", () => {
    const o = obj({ a: { value: num() } });
    const { node } = absToSchemaNode(o);
    const r = validateSchemaNode(node, { a: undefined });
    expect(r.issues?.[0]?.message).toContain("expected number");
    expect(r.issues?.[0]?.message).not.toBe("required");
  });

  it("optional 槽：缺键与显式 undefined 皆合法，在场值仍校验", () => {
    const o = obj({ a: { value: num(), optional: true } });
    const { node } = absToSchemaNode(o);
    expect(validateSchemaNode(node, {})).toEqual({ value: {} });
    expect(validateSchemaNode(node, { a: undefined })).toEqual({ value: { a: undefined } });
    expect(validateSchemaNode(node, { a: 1 })).toEqual({ value: { a: 1 } });
    expect(validateSchemaNode(node, { a: "x" }).issues).toBeDefined();
  });

  it("内联校验源（CHECK_FN_SOURCE 副本）与 checkNode 同口径", async () => {
    const o = obj({ a: { value: undefLitAbs() } });
    const { source } = absToStandardSchema(o, { name: "t" });
    const mod = await loadGeneratedModule(source);
    expect(mod.t!["~standard"].validate({ a: undefined })).toEqual({ value: { a: undefined } });
    const missing = mod.t!["~standard"].validate({});
    expect(missing.issues?.[0]?.message).toBe("required");
    expect(missing.issues?.[0]?.path).toEqual(["a"]);
  });
});

describe("键在场按属性归属判定（standard 面：库函数 checkNode 与产物 __nudoCheck 同口径）", () => {
/**
 * 槽键与 `Object.prototype` 成员同名时按**属性归属**判在场（owner 是
 * `Object.prototype` 自身 ⇒ 缺席；自有属性或更近的原型 ⇒ 在场）。本钉钉 standard
 * 面的边界格：成员名键的逐格裁决，以及 nullish / null 原型 / 跨 realm 值的既有
 * 行为不变（nullish 在进子句之前就被头部判据拦下，不新增抛错路径）。
 */

  const fnSlot = (): Abs => abs({ k: "fn", params: [] }, undefined, undefined, "exact");
  /** `{ d: { valueOf(): number } }` */
  const val2 = (): Abs => obj({ d: { value: obj({ valueOf: { value: fnSlot() } }) } });
  const nullProtoOwn = (): object => Object.assign(Object.create(null), { valueOf: (): number => 1 });

  /** [格标签, 实参, 期望 issues] */
  const CELLS: ReadonlyArray<readonly [string, unknown, string]> = [
    ["{d:new Date(0)}", { d: new Date(0) }, "null"],
    ["{d:{valueOf(){return 1}}}", { d: { valueOf: () => 1 } }, "null"],
    ["{d:Object.create({valueOf(){return 1}})}", { d: Object.create({ valueOf: () => 1 }) }, "null"],
    ["{d:{}}", { d: {} }, '[{"message":"required","path":["d","valueOf"]}]'],
    ["{d:null}", { d: null }, '[{"message":"expected object, got null","path":["d"]}]'],
    ["{d:undefined}", { d: undefined }, '[{"message":"expected object, got undefined","path":["d"]}]'],
    ["{d:Object.create(null)}", { d: Object.create(null) }, '[{"message":"required","path":["d","valueOf"]}]'],
    ["{d:null 原型 + 自有 valueOf}", { d: nullProtoOwn() }, "null"],
    ["{d:跨 realm 的 {}}", { d: runInNewContext("({})") }, '[{"message":"required","path":["d","valueOf"]}]'],
  ];

  it("逐格（库函数与产物同裁决）：Date / 自有属性 / 用户原型键 / null 原型自有键 ⇒ 通过；{} / Object.create(null) / 跨 realm 的 {} ⇒ required valueOf；nullish ⇒ 头部判据的 expected object", async () => {
    const { node } = absToSchemaNode(val2());
    const product = await loadGeneratedModule(absToStandardSchema(val2(), { name: "val2Input" }).source);
    for (const [label, value, expected] of CELLS) {
      const lib = JSON.stringify(validateSchemaNode(node, value).issues ?? null);
      const emitted = JSON.stringify(product.val2Input!["~standard"].validate(value).issues ?? null);
      expect({ label, lib, emitted }, label).toEqual({ label, lib: expected, emitted: expected });
    }
  });
});

describe("索引签名的键域判定（string / number 与生成产物同口径）", () => {
  const indexed = (key: Abs): Abs =>
    abs(
      { k: "obj", slots: {}, index: { key, value: num() }, open: true },
      undefined,
      undefined,
      "exact",
    );

  it("string 键域接受所有自有键（含 '0' / '20' / '1d'）；number 键域只接受规范非负整数串；生成的 __nudoCheck 与库函数同裁决", async () => {
    // 库函数版 checkNode
    const { node: strNode } = absToSchemaNode(indexed(str()));
    expect(validateSchemaNode(strNode, { "0": 1, "20": 2, "1d": 3 }).issues).toBeUndefined();
    const { node: numNode } = absToSchemaNode(indexed(num()));
    expect(validateSchemaNode(numNode, { "0": 1, "1": 2, "20": 3 }).issues).toBeUndefined();
    expect(validateSchemaNode(numNode, { "1d": 1 }).issues?.[0]?.path).toEqual(["1d"]);
    expect(validateSchemaNode(numNode, { "01": 1 }).issues?.[0]?.path).toEqual(["01"]);

    // 生成产物（内联校验器）：模板字面量里的 \d 必须真生成（改前退化成字面 d）
    const mod = absToStandardSchemaModule({ numIdx: indexed(num()), strIdx: indexed(str()) });
    expect(mod.source).not.toContain("[1-9]d*");
    expect(mod.source).toContain("[1-9]\\d*");
    const loaded = await loadGeneratedModule(mod.source);
    expect(loaded.numIdx!["~standard"].validate({ "0": 1, "1": 2, "20": 3 }).issues).toBeUndefined();
    expect(loaded.numIdx!["~standard"].validate({ "5d": 1 }).issues?.[0]?.path).toEqual(["5d"]);
    expect(loaded.numIdx!["~standard"].validate({ "1d": 1 }).issues?.[0]?.path).toEqual(["1d"]);
    expect(loaded.strIdx!["~standard"].validate({ "0": 1, "20": 2, "5d": 3 }).issues).toBeUndefined();
  });
});

const tupleOf = (elements: Abs[], rest?: Abs): Abs =>
  abs({ k: "tuple", elements, ...(rest !== undefined ? { rest } : {}) }, undefined, undefined, "exact");

const facetObj = (facets: Abs["facets"]): Abs => ({
  shape: { k: "obj", slots: {} },
  conf: "exact",
  facets,
});

describe("Map / Set / object 关键字节点的库函数与产物同裁决", () => {
  it("map / set 节点按键值域校验（不是方法槽对象）", async () => {
    const map = facetObj({ brand: "Map", genElements: [tupleOf([str(), num()])] });
    const set = facetObj({ brand: "Set", genElements: [num()] });
    const mod = absToStandardSchemaModule({ m: map, s: set });
    const loaded = await loadGeneratedModule(mod.source);

    const cells: ReadonlyArray<readonly [string, "m" | "s", Abs, unknown, boolean]> = [
      ["map ok", "m", map, new Map([["a", 1]]), true],
      ["map empty", "m", map, new Map(), true],
      ["map value", "m", map, new Map([["a", "x"]]), false],
      ["map plain-object", "m", map, {}, false],
      ["set ok", "s", set, new Set([1, 2]), true],
      ["set element", "s", set, new Set(["x"]), false],
      ["set array", "s", set, [1], false],
    ];
    for (const [label, name, a, value, ok] of cells) {
      const lib = validateSchemaNode(absToSchemaNode(a).node, value).issues === undefined;
      const emitted = loaded[name]!["~standard"].validate(value).issues === undefined;
      expect({ label, lib, emitted }, label).toEqual({ label, lib: ok, emitted: ok });
    }
  });

  it("object / {} 关键字：库函数与内联同裁决（不按 plain-object）", async () => {
    const objectKind = facetObj({ objKind: "object" });
    const emptyKind = facetObj({ objKind: "empty" });
    const mod = absToStandardSchemaModule({ o: objectKind, e: emptyKind });
    const loaded = await loadGeneratedModule(mod.source);

    const cells: ReadonlyArray<readonly [string, "o" | "e", Abs, unknown, boolean]> = [
      ["object array", "o", objectKind, [], true],
      ["object function", "o", objectKind, () => 1, true],
      ["object date", "o", objectKind, new Date(0), true],
      ["object number", "o", objectKind, 1, false],
      ["object string", "o", objectKind, "x", false],
      ["object null", "o", objectKind, null, false],
      ["object undefined", "o", objectKind, undefined, false],
      ["empty number", "e", emptyKind, 1, true],
      ["empty bigint", "e", emptyKind, 0n, true],
      ["empty null", "e", emptyKind, null, false],
      ["empty undefined", "e", emptyKind, undefined, false],
    ];
    for (const [label, name, a, value, ok] of cells) {
      const lib = validateSchemaNode(absToSchemaNode(a).node, value).issues === undefined;
      const emitted = loaded[name]!["~standard"].validate(value).issues === undefined;
      expect({ label, lib, emitted }, label).toEqual({ label, lib: ok, emitted: ok });
    }
  });
});

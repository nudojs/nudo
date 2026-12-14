import { describe, it, expect } from "vitest";
import {
  abs,
  num,
  str,
  numLit,
  strLit,
  boolLit,
  numVar,
  obj,
  type Abs,
  type Pred,
} from "@nudojs/core";
import { and, eq, ge, gt, le, ptypeof } from "@nudojs/core";
import { app, lit, v } from "@nudojs/core";
import {
  absToSchemaNode,
  absToSchemaSource,
  absToZodSchemaModule,
  projectAbsToSchema,
} from "../schema-generator.ts";
import { absToStandardSchema, validateSchemaNode } from "../standard-schema.ts";
import { undefLit, tupleSparse, tupleDense, tupleMulti, loadGeneratedModule } from "./fixtures.ts";
import { inheritProvenanceDeep } from "../../ts-annotation.ts";
import { denoteGuard, hasPropertyClause } from "@nudojs/core/internal";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { tscNoEmit } from "./dts-tsc.ts";
import { z } from "zod";

const arrOf = (element: Abs): Abs => abs({ k: "arr", element }, undefined, undefined, "exact");
const unionOf = (...members: Abs[]): Abs => abs({ k: "sum", members }, undefined, undefined, "exact");
const nullLit = (): Abs => abs({ k: "unknown" }, { op: "lit", value: null }, undefined, "exact");
const numWith = (pred: Pred): Abs => numVar("x", pred, "exact");
const strWith = (pred: Pred): Abs =>
  abs({ k: "prim", type: "string" }, { op: "var", id: "s" }, pred, "exact");
/**
 * Abs 的 `number` prim 域 = **全部 JS number**（含 NaN / ±Infinity）；
 * zod 的 `z.number()` 只收有限数 ⇒ zod 侧必须放宽（否则消费方拿导出的 schema
 * 校验函数自己的返回值会假红）。
 */
const WIDE_NUMBER = "z.number().or(z.nan()).or(z.literal(Infinity)).or(z.literal(-Infinity))";

describe("schema-generator", () => {
  it("generates z.string() for string type", () => {
    expect(absToSchemaSource(str())).toBe("z.string()");
  });

  it("generates the full JS-number domain for number type (Bug 1001)", () => {
    // Abs 的 number prim 域含 NaN / ±Infinity；zod 的 z.number() 只收有限数
    expect(absToSchemaSource(num())).toBe(WIDE_NUMBER);
  });

  it("generates z.literal() for literal types", () => {
    expect(absToSchemaSource(strLit("hello"))).toBe('z.literal("hello")');
    expect(absToSchemaSource(numLit(42))).toBe("z.literal(42)");
    expect(absToSchemaSource(boolLit(true))).toBe("z.literal(true)");
  });

  it("generates z.object() for object types", () => {
    const o = obj({ name: { value: str() }, age: { value: num() } });
    expect(absToSchemaSource(o)).toBe(`z.object({ name: z.string(), age: ${WIDE_NUMBER} })`);
  });

  it("generates optional object slots", () => {
    const o = abs(
      {
        k: "obj",
        slots: {
          name: { value: str() },
          nick: { value: str(), optional: true },
        },
      },
      undefined,
      undefined,
      "exact",
    );
    expect(absToSchemaSource(o)).toBe("z.object({ name: z.string(), nick: z.string().optional() })");
  });

  it("generates z.array() for array types", () => {
    expect(absToSchemaSource(arrOf(str()))).toBe("z.array(z.string())");
  });

  it("generates z.union() for union types", () => {
    expect(absToSchemaSource(unionOf(str(), num()))).toBe(`z.union([z.string(), ${WIDE_NUMBER}])`);
  });

  it("generates z.null() and z.undefined()", () => {
    expect(absToSchemaSource(nullLit())).toBe("z.null()");
    expect(absToSchemaSource(undefLit())).toBe("z.undefined()");
  });

  it("projects tuple holes as z.unknown() and records them in dropped (BUG-020)", () => {
    // hole 槽 ≠ 显式 undefined 槽：zod tuple 无空槽概念，
    // 洞映射 z.unknown() 并计入 dropped，不得写成 z.undefined()
    const sparse = tupleSparse();
    const dense = tupleDense();
    const sparseP = projectAbsToSchema(sparse);
    const denseP = projectAbsToSchema(dense);
    expect(sparseP.source).toBe("z.tuple([z.literal(1), z.unknown(), z.literal(3)])");
    expect(denseP.source).toBe("z.tuple([z.literal(1), z.undefined(), z.literal(3)])");
    expect(sparseP.source).not.toBe(denseP.source);
    expect(sparseP.dropped.some((d) => d.includes("hole") && d.includes("1"))).toBe(true);
    expect(denseP.dropped.some((d) => d.includes("hole"))).toBe(false);
  });

  it("projects leading/multi tuple holes and counts each in dropped (BUG-020)", () => {
    const multi = tupleMulti();
    const p = projectAbsToSchema(multi);
    expect(p.source).toBe("z.tuple([z.unknown(), z.literal(1), z.unknown()])");
    const holeNotes = p.dropped.filter((d) => d.includes("hole"));
    expect(holeNotes).toHaveLength(2);
    expect(holeNotes.some((d) => d.includes("0"))).toBe(true);
    expect(holeNotes.some((d) => d.includes("2"))).toBe(true);
  });

  it("projects tuple rest as z.tuple(...).rest(...) without dropped note (BUG-002)", () => {
    // rest 槽不得静默丢弃：zod 3/4 均支持 .rest()；无投影损失则无 dropped 记录
    const withRest = abs(
      { k: "tuple", elements: [numLit(1)], rest: num() },
      undefined,
      undefined,
      "exact",
    );
    const p = projectAbsToSchema(withRest);
    expect(p.source).toBe(`z.tuple([z.literal(1)]).rest(${WIDE_NUMBER})`);
    expect(p.dropped).toEqual([]);
    // 固定元组渲染保持不变
    const fixed = abs({ k: "tuple", elements: [numLit(1)] }, undefined, undefined, "exact");
    expect(projectAbsToSchema(fixed).source).toBe("z.tuple([z.literal(1)])");
  });

  it("absToSchemaNode carries rest slot with its refinements (BUG-002)", () => {
    const withRest = abs(
      { k: "tuple", elements: [numLit(1)], rest: numVar("x", and(gt(v("x"), lit(0)), ptypeof(v("x"), "number")), "exact") },
      undefined,
      undefined,
      "exact",
    );
    const { node, dropped } = absToSchemaNode(withRest);
    if (node.k !== "tuple") throw new Error("expected tuple node");
    // rest 槽照常走 prim 投影（含 refinement），不再整槽丢弃
    expect(node.rest).toEqual({
      k: "prim",
      type: "number",
      refinements: [{ kind: "numBound", op: "gt", n: 0 }],
    });
    expect(dropped).toEqual([]);
  });
});

describe("pred → zod refinements", () => {
  it("projects number constant bounds", () => {
    const a = numWith(and(gt(v("x"), lit(0)), ptypeof(v("x"), "number")));
    expect(absToSchemaSource(a)).toBe("z.number().gt(0).or(z.literal(Infinity))");
  });

  it("projects eq(self, lit) as z.literal (core projection parity)", () => {
    const a = numWith(eq(v("x"), lit(42)));
    expect(absToSchemaSource(a)).toBe("z.literal(42)");
    const s = absToSchemaSource(strWith(eq(v("s"), lit("ada"))));
    expect(s).toBe('z.literal("ada")');
  });

  it("projects or-pred literal unions", () => {
    const a = numWith({ op: "or", args: [eq(v("x"), lit(1)), eq(v("x"), lit(2))] });
    expect(absToSchemaSource(a)).toBe("z.union([z.literal(1), z.literal(2)])");
  });

  it("projects ge/lt/le with zod gte/lte names", () => {
    expect(absToSchemaSource(numWith(ge(v("x"), lit(0))))).toBe("z.number().gte(0).or(z.literal(Infinity))");
    expect(absToSchemaSource(numWith(le(v("x"), lit(100))))).toBe("z.number().lte(100).or(z.literal(-Infinity))");
    expect(absToSchemaSource(numWith({ op: "lt", a: v("x"), b: lit(5) }))).toBe("z.number().lt(5).or(z.literal(-Infinity))");
  });

  it("projects int + bound", () => {
    // int 编码：x % 1 === 0
    const intPred = eq(
      { op: "app", fn: "%", args: [v("x"), lit(1)] },
      lit(0),
    );
    const a = numWith(and(intPred, ge(v("x"), lit(0))));
    expect(absToSchemaSource(a)).toBe("z.number().int().gte(0)");
  });

  it("projects string length bounds", () => {
    const a = strWith(ge(app("length", [v("s")]), lit(1)));
    // Abs 的 length 是 UTF-16 码元，zod 的 .min() 是码点 ⇒ 用 refine
    expect(absToSchemaSource(a)).toBe("z.string().refine((s) => s.length >= 1)");
  });

  it("drops symbolic preds into notes, keeps base shape", () => {
    const a = numWith({ op: "gt", a: v("x"), b: v("y") });
    const p = projectAbsToSchema(a);
    expect(p.source).toBe(WIDE_NUMBER);
    expect(p.dropped.length).toBeGreaterThan(0);
    expect(p.dropped[0]).toContain("pred not projected");
  });

  it("projects refinements inside object slots", () => {
    const o = obj({
      id: { value: numWith(and(gt(v("x"), lit(0)), ptypeof(v("x"), "number"))) },
      name: { value: str() },
    });
    expect(absToSchemaSource(o)).toBe(
      "z.object({ id: z.number().gt(0).or(z.literal(Infinity)), name: z.string() })",
    );
  });
});

describe("absToSchemaSource / dialect", () => {
  it("defaults to zod dialect", () => {
    const a = numWith(gt(v("x"), lit(0)));
    expect(absToSchemaSource(a)).toBe(absToSchemaSource(a, { dialect: "zod" }));
    expect(absToSchemaSource(a, { dialect: "zod" })).toBe("z.number().gt(0).or(z.literal(Infinity))");
  });

  it("projectAbsToSchema reports dialect", () => {
    const p = projectAbsToSchema(num(), { dialect: "zod" });
    expect(p.dialect).toBe("zod");
    expect(p.source).toBe(WIDE_NUMBER);
  });
});

describe("absToZodSchemaModule", () => {
  it("emits an importable zod JS module", () => {
    const { source, dialect, dropped } = absToZodSchemaModule({
      scaleInput: obj({ x: { value: num() } }),
      scaleOutput: numWith(gt(v("x"), lit(0))),
    });
    expect(dialect).toBe("zod");
    expect(dropped).toEqual([]);
    expect(source).toContain("// @generated by nudo export --format schema");
    expect(source).toContain('import { z } from "zod";');
    expect(source).toContain(`export const scaleInput = z.object({ x: ${WIDE_NUMBER} });`);
    expect(source).toContain("export const scaleOutput = z.number().gt(0).or(z.literal(Infinity));");
  });

  it("lists dropped preds as comments", () => {
    const unprojectable = numWith({ op: "or", args: [gt(v("x"), lit(0)), gt(v("x"), lit(1))] });
    const { source, dropped } = absToZodSchemaModule({ aOutput: unprojectable });
    expect(dropped.length).toBeGreaterThan(0);
    expect(source).toContain("// dropped preds (not projected into zod):");
    expect(source).toContain("export const aOutput =");
  });

  it("sanitizes non-identifier export names", () => {
    const { source } = absToZodSchemaModule({ "weird name": num() });
    expect(source).toContain(`export const weird_name = ${WIDE_NUMBER};`);
  });
});

describe("eqLit 通道 tagged 化 + 非有限界不投影（S6-004）", () => {
  it("eq(x, lit(undefined)) 投影为 z.undefined() 而非静默丢弃", () => {
    const a = numWith(eq(v("x"), lit(undefined)));
    const { node, dropped } = absToSchemaNode(a);
    expect(node).toEqual({ k: "lit", value: undefined });
    expect(dropped).toEqual([]);
    expect(absToSchemaSource(a)).toBe("z.undefined()");
  });

  it("双 eq(x, lit(undefined)) 不误报 conflicting", () => {
    const a = numWith(and(eq(v("x"), lit(undefined)), eq(v("x"), lit(undefined))));
    const { node, dropped } = absToSchemaNode(a);
    expect(node).toEqual({ k: "lit", value: undefined });
    expect(dropped.some((d) => d.includes("conflicting"))).toBe(false);
  });

  it("eq(x,5) 与 eq(x, lit(undefined)) 记 conflicting", () => {
    const a = numWith(and(eq(v("x"), lit(5)), eq(v("x"), lit(undefined))));
    const { dropped } = absToSchemaNode(a);
    expect(dropped.some((d) => d.includes("conflicting"))).toBe(true);
  });

  it("gt(x, lit(NaN)) 记 dropped 且不生成 .gt(NaN)", () => {
    const a = numWith(gt(v("x"), lit(NaN)));
    const { node, dropped } = absToSchemaNode(a);
    expect(dropped.some((d) => d.includes("not projected"))).toBe(true);
    expect(absToSchemaSource(a)).not.toContain("NaN");
    expect(node).toEqual({ k: "prim", type: "number", refinements: [] });
  });

  it("gt(x, lit(Infinity)) 不生成 .gt(Infinity)", () => {
    const a = numWith(gt(v("x"), lit(Infinity)));
    const { dropped } = absToSchemaNode(a);
    expect(dropped.some((d) => d.includes("not projected"))).toBe(true);
    // 界本身不投影（`Infinity` 只出现在 number prim 的**域**渲染里——）
    expect(absToSchemaSource(a)).not.toContain(".gt(Infinity)");
    expect(absToSchemaSource(a)).not.toContain(".lt(Infinity)");
  });

  it("constraint 路径：eq(undefined) 同样产 lit(undefined) 节点", () => {
    // absToSchemaNode 优先走 core absToConstraint → constraintToSchemaNode
    const a = numWith(eq(v("x"), lit(undefined)));
    const { source } = absToZodSchemaModule({ out: a });
    expect(source).toContain("z.undefined()");
  });
});

describe("必填键在场按属性归属判定：guard / standard / zod 三面对同一组实参同裁决", () => {
/**
 * 槽键与 `Object.prototype` 成员同名（`valueOf` / `toString` / `hasOwnProperty` …）
 * 时，三面的「键在场」判据此前按**名字**把键一律判为缺席 ⇒ `Date` 实例、用户
 * 原型上的同名键被报 `required`（假红）。现按**属性归属**判定：沿原型链找到键
 * 的实际 owner——`Object.prototype` 自身（或根本没有 owner）⇒ 缺席；自有属性或
 * 更近的原型 ⇒ 在场。规则单源在 core：子句文本 `hasPropertyClause`（三份产物
 * 内联同一份）+ 运行期判定 `hasPropertyByOwner`（standard 库函数面直接调用）。
 *
 * zod 面：产物当**代码**跑在 devDependency 的真实 zod 上（不用回调捕获桩——桩
 * 测不到真解析：内层 `z.object` 会不会补报、preprocess 的问题会不会让内层整个
 * 不跑，都只有真宿主说了算），与 guard / standard 对同一组实参比在场裁决。
 */

  const fnSlot = (): Abs => abs({ k: "fn", params: [] }, undefined, undefined, "exact");
  /** 参数对象 `{ d: <单必填函数槽> }` */
  const argsOf = (key: string): Abs => obj({ d: { value: obj({ [key]: { value: fnSlot() } }) } });
  /** 参数对象 `{ d: { getTime(), valueOf() } }`（`Date` 的已知槽投影） */
  const dateArgs = (): Abs =>
    obj({ d: { value: obj({ getTime: { value: fnSlot() }, valueOf: { value: fnSlot() } }) } });

  type IssueLike = { code?: string; message: string; path?: ReadonlyArray<PropertyKey> };

  /** 在场裁决：无 issue ⇒ "OK"；有 `required` ⇒ "required <路径末段>"；其余 ⇒ "type" */
  const presence = (issues: ReadonlyArray<IssueLike>): string => {
    const required = issues.filter((i) => i.message === "required");
    if (required.length > 0) return `required ${String(required[0]!.path?.at(-1))}`;
    return issues.length === 0 ? "OK" : "type";
  };
  const guardOk = (a: Abs, value: unknown): string =>
    new Function("data", `return ${denoteGuard(a, "data")};`)(value) ? "OK" : "rejected";

  /** 真执行 zod 产物：产物源码当**代码**跑，`z` 传 devDependency 的真实 zod */
  const generatedZod = async (a: Abs): Promise<z.ZodType> => {
    const mod = (await loadGeneratedModule(
      `export default (z) => (${absToSchemaSource(a)});`,
    )) as unknown as { default: (runtime: typeof z) => z.ZodType };
    return mod.default(z);
  };
  const zodPresence = async (a: Abs, value: unknown): Promise<string> => {
    const parsed = (await generatedZod(a)).safeParse(value);
    return presence(parsed.success ? [] : parsed.error.issues);
  };
  const zodIssues = async (a: Abs, value: unknown): Promise<Array<{ code: string; message: string; path: PropertyKey[] }>> => {
    const parsed = (await generatedZod(a)).safeParse(value);
    return parsed.success ? [] : (parsed.error.issues as Array<{ code: string; message: string; path: PropertyKey[] }>);
  };

  const date = (): unknown => ({ d: new Date(0) });
  const empty = (): unknown => ({ d: {} });
  /** [格标签, Abs, 实参, 期望在场裁决] —— 与 `nudo export` 产物的运行期矩阵同一组格 */
  const ROWS: ReadonlyArray<readonly [string, Abs, () => unknown, string]> = [
    ["stamp2({d:new Date(0)})", dateArgs(), date, "OK"],
    ["shape({d:new Date(0)})", argsOf("getTime"), date, "OK"],
    ["val2({d:new Date(0)})", argsOf("valueOf"), date, "OK"],
    ["val2({d:{valueOf(){return 1}}})", argsOf("valueOf"), () => ({ d: { valueOf: () => 1 } }), "OK"],
    [
      "val2({d:Object.create({valueOf(){return 1}})})",
      argsOf("valueOf"),
      () => ({ d: Object.create({ valueOf: () => 1 }) }),
      "OK",
    ],
    ["val2({d:{}})", argsOf("valueOf"), empty, "required valueOf"],
    ["toS({d:new Date(0)})", argsOf("toString"), date, "OK"],
    ["toS({d:{}})", argsOf("toString"), empty, "required toString"],
    [
      "hasOwn({d:Object.create({hasOwnProperty(){return true}})})",
      argsOf("hasOwnProperty"),
      () => ({ d: Object.create({ hasOwnProperty: () => true }) }),
      "OK",
    ],
    ["hasOwn({d:{}})", argsOf("hasOwnProperty"), empty, "required hasOwnProperty"],
  ];

  it("逐格同裁决：guard / standard 库函数 / standard 产物 / 真 zod 产物对同一组实参给出同一在场结论（Date 与用户原型上的同名键算在场；{} 报 required）", async () => {
    for (const [label, a, makeValue, expected] of ROWS) {
      const value = makeValue();
      const { node } = absToSchemaNode(a);
      const product = await loadGeneratedModule(absToStandardSchema(a, { name: "t" }).source);
      const verdict = {
        guard: guardOk(a, value),
        stdlib: presence(validateSchemaNode(node, value).issues ?? []),
        product: presence(product.t!["~standard"].validate(value).issues ?? []),
        zod: await zodPresence(a, value),
      };
      expect({ label, ...verdict }, label).toEqual({
        label,
        guard: expected === "OK" ? "OK" : "rejected",
        stdlib: expected,
        product: expected,
        zod: expected,
      });
    }
  });

  it("非成员名键（getTime）不补 zod 子句、产物保持裸 z.object（zod 原生 in 判据与归属判据等价）；成员名键（valueOf）的子句只对对象求值：nullish 不进子句、原样交给内层 schema 报错", async () => {
    expect(absToSchemaSource(argsOf("getTime"))).not.toContain("z.preprocess(");
    for (const nullish of [null, undefined]) {
      expect((await zodIssues(argsOf("valueOf"), nullish)).map((i) => i.code)).toEqual(["invalid_type"]);
    }
  });

  it("可选成员名键槽：产物把内层 z.object 的 `in` 判据改成同一条归属子句（Proxy has 陷阱；zod 原生会把继承自 Object.prototype 的同名成员当成在场值去校验 ⇒ 可选槽假红）；必填槽保持显式 required 子句、不重复包 Proxy", async () => {
    const optionalSlot = (): Abs =>
      abs(
        { k: "obj", slots: { toString: { value: fnSlot(), optional: true } } },
        undefined,
        undefined,
        "exact",
      );
    const optionalSource = absToSchemaSource(optionalSlot());
    expect(optionalSource.match(/z\.preprocess\(/g)).toHaveLength(1);
    expect(optionalSource).toContain(
      `value = new Proxy(value, { has(target, key) { return Object.hasOwn(Object.prototype, key) ? ${hasPropertyClause("target", "key")} : Reflect.has(target, key); }, get(target, key) { return Reflect.get(target, key); } });`,
    );
    // 值读取的 this 仍是原对象（更近原型的访问器按 `this === 输入对象` 判定）：
    // `get` 必须用 `Reflect.get(target, key)` 转发，否则 zod 读到的是 proxy 当
    // this ⇒ 与 guard / standard 的 `data[k]` 口径分裂、可选槽按值假红。
    const getterShape = (): Abs =>
      abs(
        { k: "obj", slots: { toString: { value: num(), optional: true } } },
        undefined,
        undefined,
        "exact",
      );
    let input: object;
    const getterProto = Object.defineProperty({}, "toString", {
      get(this: object) {
        return this === input ? 5 : "wrong-receiver";
      },
      enumerable: true,
      configurable: true,
    });
    input = Object.create(getterProto);
    expect(await zodPresence(getterShape(), input)).toBe("OK");
    // 必填成员名槽：显式 required 子句已覆盖在场判定 ⇒ 不再包 Proxy（否则内层会
    // 对同一路径再报一条 nonoptional，重复噪声）
    expect(absToSchemaSource(argsOf("valueOf"))).not.toContain("new Proxy(");
    expect(absToSchemaSource(argsOf("valueOf"))).toContain(hasPropertyClause("value", '"valueOf"'));
  });

  it("可选成员名键槽的 zod 产物（Proxy 包装）在 tsc --strict 下 0 诊断：ProxyHandler 形参由上下文推断、typeof 收窄后可赋 Proxy、Reflect 调用不越 strict", () => {
    const shape = (): Abs =>
      abs(
        { k: "obj", slots: { toString: { value: num(), optional: true }, size: { value: num() } } },
        undefined,
        undefined,
        "exact",
      );
    const { source } = absToZodSchemaModule({ t: shape() });
    expect(source).toContain("new Proxy(");
    const zodDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../../node_modules/zod");
    const check = tscNoEmit(
      { "product.ts": source },
      {
        skipLibCheck: true,
        types: [],
        paths: { zod: [zodDir] },
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        target: ts.ScriptTarget.ES2022,
      },
    );
    expect(check.stderr).toBe("");
  });

  it("__proto__ 槽并入同一个 z.preprocess 回调（与成员名键的在场子句是同一个回调）：在场判据 = hasPropertyClause（三面同一条子句，不再另写只认自有数据属性的分支）；在场时用该槽自己的 zod 节点校验原始输入上的值；产物不再有 .superRefine", async () => {
    // 对象字面量里的 `__proto__:` 设的是原型而不是自有槽 ⇒ 用 defineProperty 建自有槽
    const slots = { own: { value: numLit(2) } } as Record<string, { value: Abs; optional?: boolean }>;
    Object.defineProperty(slots, "__proto__", {
      value: { value: numLit(9) },
      enumerable: true,
      configurable: true,
      writable: true,
    });
    const protoOnly = obj(slots);
    const source = absToSchemaSource(protoOnly);
    expect(source).toContain("z.preprocess(");
    expect(source).not.toContain(".superRefine(");
    // 无「非 __proto__ 的成员名键槽」⇒ 不包 Proxy（产物与改前逐字一致，只多入在
    // 场子句的那条既有路径）
    expect(source).not.toContain("new Proxy(");
    expect(source).toContain(`if (!${hasPropertyClause("value", '"__proto__"')}) {`);
    expect(source).toContain('.safeParse(Reflect.get(value, "__proto__"))');
    // 真 zod：规范真值过；{} ⇒ __proto__ required 与 own 缺失一次报全；值错 ⇒ invalid
    expect(await zodPresence(protoOnly, JSON.parse('{"__proto__": 9, "own": 2}'))).toBe("OK");
    expect(await zodPresence(protoOnly, {})).toBe("required __proto__");
    expect((await zodIssues(protoOnly, {})).map((i) => i.path)).toContainEqual(["own"]);
    expect(await zodPresence(protoOnly, JSON.parse('{"__proto__": 1, "own": 2}'))).toBe("type");

    // 目标是 null 原型对象 ⇒ `__proto__` 落成自有数据属性（不会被 setter 吞掉）
    const both = Object.create(null) as Record<string, { value: Abs; optional?: boolean }>;
    Object.assign(both, slots);
    Object.assign(both, { valueOf: { value: fnSlot() } });
    const mixed = obj(both);
    const mixedSource = absToSchemaSource(mixed);
    // 与成员名键槽并存 ⇒ 仍是**一个**回调，两份子句都在里面
    expect(mixedSource.match(/z\.preprocess\(/g)).toHaveLength(1);
    expect(mixedSource).toContain(hasPropertyClause("value", '"__proto__"'));
    expect(mixedSource).toContain(hasPropertyClause("value", '"valueOf"'));
    // {}：__proto__ 与 valueOf 都报缺席；own 缺失由内层 z.object 报出（一次报全）
    expect((await zodIssues(mixed, {})).map((i) => [i.message, i.path])).toEqual([
      ["required", ["__proto__"]],
      ["required", ["valueOf"]],
      [expect.any(String), ["own"]],
    ]);
  });
});

const tupleOf = (elements: Abs[], rest?: Abs): Abs =>
  abs({ k: "tuple", elements, ...(rest !== undefined ? { rest } : {}) }, undefined, undefined, "exact");

const facetObj = (facets: Abs["facets"]): Abs => ({
  shape: { k: "obj", slots: {} },
  conf: "exact",
  facets,
});

const generatedZodOf = async (a: Abs): Promise<z.ZodType> => {
  const mod = (await loadGeneratedModule(
    `export default (z) => (${absToSchemaSource(a)});`,
  )) as unknown as { default: (runtime: typeof z) => z.ZodType };
  return mod.default(z);
};

describe("声明 / 断言来源的空元组与 bigint 保真发布", () => {
  it("空元组：声明 / 断言保 []，观测放宽为 unknown[]（联合臂逐节点判定）", () => {
    expect(absToSchemaNode(tupleOf([])).node).toEqual({ k: "arr", element: { k: "unknown" } });

    const declared = inheritProvenanceDeep(unionOf(tupleOf([]), tupleOf([num()])), "declared");
    expect(absToSchemaNode(declared).node).toEqual({
      k: "union",
      members: [
        { k: "tuple", elements: [] },
        { k: "tuple", elements: [{ k: "prim", type: "number", refinements: [] }] },
      ],
    });

    expect(absToSchemaNode(inheritProvenanceDeep(tupleOf([]), "asserted")).node).toEqual({
      k: "tuple",
      elements: [],
    });
  });

  it("bigint 字面量：声明 / 断言保留 lit，观测按基类型发布并记台账", () => {
    const bigLit = (value: bigint): Abs =>
      abs({ k: "prim", type: "bigint" }, { op: "lit", value }, undefined, "exact");

    expect(absToSchemaNode(inheritProvenanceDeep(bigLit(1n), "declared")).node).toEqual({
      k: "lit",
      value: 1n,
    });
    expect(absToSchemaSource(inheritProvenanceDeep(bigLit(1n), "declared"))).toContain("z.literal(1n)");

    const observed = absToSchemaNode(bigLit(1n));
    expect(observed.node).toEqual({ k: "prim", type: "bigint", refinements: [] });
    expect(observed.dropped.join("\n")).toContain("lit bigint not projected: 1");
  });
});

describe("Map / Set / object 关键字 / 用户类的 schema 投影", () => {
  it("声明的 Map / Set 按容器 + 键值域投影（不按方法槽对象）", async () => {
    const map = facetObj({ brand: "Map", genElements: [tupleOf([str(), num()])] });
    expect(absToSchemaNode(map).node).toEqual({
      k: "map",
      key: { k: "prim", type: "string", refinements: [] },
      value: { k: "prim", type: "number", refinements: [] },
    });
    expect(absToSchemaSource(map)).toContain("z.map(");
    const zodMap = await generatedZodOf(map);
    expect(zodMap.safeParse(new Map([["a", 1]])).success).toBe(true);
    expect(zodMap.safeParse(new Map([["a", "x"]])).success).toBe(false);
    expect(zodMap.safeParse({}).success).toBe(false);

    const set = facetObj({ brand: "Set", genElements: [num()] });
    expect(absToSchemaNode(set).node).toEqual({
      k: "set",
      element: { k: "prim", type: "number", refinements: [] },
    });
    expect(absToSchemaSource(set)).toContain("z.set(");
    const zodSet = await generatedZodOf(set);
    expect(zodSet.safeParse(new Set([1, 2])).success).toBe(true);
    expect(zodSet.safeParse(new Set(["x"])).success).toBe(false);
  });

  it("object / {} 关键字走关键词判据（不按 plain-object）", async () => {
    const objectKind = facetObj({ objKind: "object" });
    expect(absToSchemaNode(objectKind).node).toEqual({ k: "obj", slots: [], objKind: "object" });
    const zodObject = await generatedZodOf(objectKind);
    for (const value of [[], {}, () => 1, new Date(0), new Map()]) {
      expect(zodObject.safeParse(value).success, `rejected ${String(value)}`).toBe(true);
    }
    for (const value of [1, "x", true, null, undefined]) {
      expect(zodObject.safeParse(value).success, `accepted ${String(value)}`).toBe(false);
    }

    const emptyKind = facetObj({ objKind: "empty" });
    expect(absToSchemaNode(emptyKind).node).toEqual({ k: "obj", slots: [], objKind: "empty" });
    const zodEmpty = await generatedZodOf(emptyKind);
    for (const value of [1, "x", true, 0n, [], () => 1, Symbol("s")]) {
      expect(zodEmpty.safeParse(value).success, `rejected ${String(value)}`).toBe(true);
    }
    expect(zodEmpty.safeParse(null).success).toBe(false);
    expect(zodEmpty.safeParse(undefined).success).toBe(false);
  });

  it("用户类实例：无运行时构造器 ⇒ 按结构校验并记台账（不静默 unknown）", async () => {
    const brand = abs(
      { k: "brand", name: "Point", shape: obj({ x: { value: num() } }) },
      undefined,
      undefined,
      "exact",
    );
    const projected = absToSchemaNode(brand);
    expect(projected.node).toEqual({
      k: "obj",
      slots: [{ key: "x", node: { k: "prim", type: "number", refinements: [] } }],
    });
    expect(projected.dropped.join("\n")).toContain("Point");
    expect(projected.dropped.join("\n")).toContain("brand identity not projected (no runtime constructor)");

    const zodPoint = await generatedZodOf(brand);
    expect(zodPoint.safeParse({ x: 1 }).success).toBe(true);
    expect(zodPoint.safeParse({ x: "s" }).success).toBe(false);
  });
});

/**
 * 类型注解节点折叠器（`foldTsTypeNode` / `mapTsTypeNode`）的回归钉：折叠器自身
 * 的契约，与入口形态（文本 / 源码注解节点 / 环境表里的声明）无关。
 *
 * - 明确不支持的类型种类 ⇒ undefined（switch 的 `default` 分支是 `never`：
 *   Babel 新增种类 ⇒ 编译红；运行期未知种类同归 undefined，不抛、不伪造）；
 * - 带类型实参的内建泛型：实参随 Abs 走，不塌成裸 brand（`Map<string, number>`
 *   的 `get` 返回 `number | undefined`，`Set<string>` 的 `has` 收 `string`）；
 * - 宽键 mapped type ⇒ 索引签名；
 * - 联合去重键对循环引用安全（`Map` 形 Abs 的 relation `returnType` 自引用；
 *   去重键用 `JSON.stringify` ⇒ 抛 TypeError，整条注解映射连同 `nudo check`
 *   进程一起崩）；
 * - 合成节点（无 `start` / `end`）不靠文本回落也能映射；
 * - 具名声明的展开**有界**：递归类型按层数 / 节点数截断，每层换绑定的泛型增长
 *   按深度截断，一次映射的节点总数有预算；截断处是 any 且经
 *   `noteAbsTruncation` 上报。
 *
 * Invariants:
 * - 不支持的种类返回 undefined，回落与否由调用方决定；
 * - 下列构造的折叠结果逐字钉住（展示串空白折叠）；
 * - 任何注解文本都映射得出结果（或 undefined），不抛、不挂起，输出规模有界。
 */
import { describe, expect, it } from "vitest";
import type { TSType } from "@babel/types";
import { provenanceOf, type Abs } from "../abs.ts";
import { setAbsTruncationCollector } from "../call-budget.ts";
import { formatAbs } from "../format/format.ts";
import { getParseSourceCacheSize, parseSource, resetParseSourceCache } from "../parse-source.ts";
import {
  TYPE_EXPANSION_BUDGET_LABEL,
  TYPE_RECURSION_LABEL_PREFIX,
  absTypeForTsTypeNode,
  absTypeForTsTypeText,
  importedTypeRefsForSource,
  namedTypeNodesForSource,
  namedTypeTextsForSource,
  sameFileAnnotationEnv,
  tsTypeNodeOfText,
  valueTypeTextsForSource,
  type AnnotationEnv,
} from "../contract/ts-type-shape.ts";

const show = (a: Abs | undefined): string =>
  a === undefined ? "undefined" : formatAbs(a).replace(/\s+/g, " ");

function nodeAbsOf(text: string): Abs | undefined {
  const { node, source } = tsTypeNodeOfText(text);
  return absTypeForTsTypeNode(node, undefined, source);
}

type FoldNodeKind = TSType["type"] | "TSInterfaceDeclaration" | "TSTypeAliasDeclaration";
type MappingClass = "mapped" | "documented-approx" | "unsupported-diagnosed" | "silent-fallback";
type MatrixCase =
  | {
      readonly cls: MappingClass;
      readonly text: string;
      readonly parse?: "return";
      readonly withEnv?: AnnotationEnv;
    }
  | { readonly cls: MappingClass; readonly node: unknown }
  | { readonly cls: MappingClass; readonly declSource: string; readonly declName: string };

/**
 * `docs/design/limitations.md` §1.4.1 类型注解支持矩阵的测试镜像。
 *
 * `satisfies Record<FoldNodeKind, MatrixCase>` 把 Babel `TSType` 联合（外加两种
 * 具名声明节点）做编译期穷尽：Babel 新增节点种类而这里没分类 ⇒ 类型检查红。
 * 运行时用例同时钉住每个节点的折叠结果（mapped / documented-approx 有值，
 * unsupported-diagnosed 返回 undefined）。
 */
const SUPPORT_MATRIX = {
  TSAnyKeyword: { cls: "mapped", text: "any" },
  TSBooleanKeyword: { cls: "mapped", text: "boolean" },
  TSBigIntKeyword: { cls: "mapped", text: "bigint" },
  TSIntrinsicKeyword: { cls: "unsupported-diagnosed", text: "intrinsic" },
  TSNeverKeyword: { cls: "mapped", text: "never" },
  TSNullKeyword: { cls: "mapped", text: "null" },
  TSNumberKeyword: { cls: "mapped", text: "number" },
  TSObjectKeyword: { cls: "mapped", text: "object" },
  TSStringKeyword: { cls: "mapped", text: "string" },
  TSSymbolKeyword: { cls: "mapped", text: "symbol" },
  TSUndefinedKeyword: { cls: "mapped", text: "undefined" },
  TSUnknownKeyword: { cls: "mapped", text: "unknown" },
  TSVoidKeyword: { cls: "mapped", text: "void" },
  TSThisType: { cls: "documented-approx", node: { type: "TSThisType" } },
  TSFunctionType: { cls: "mapped", text: "(x: string) => number" },
  TSConstructorType: { cls: "mapped", text: "new (x: string) => { a: number }" },
  TSTypeReference: { cls: "mapped", text: "Promise<string>" },
  TSTypePredicate: { cls: "documented-approx", text: "x is string", parse: "return" },
  TSTypeQuery: { cls: "mapped", text: "typeof parseInt" },
  TSTypeLiteral: { cls: "mapped", text: "{ a: number }" },
  TSArrayType: { cls: "mapped", text: "number[]" },
  TSTupleType: { cls: "mapped", text: "[number, string]" },
  TSOptionalType: {
    cls: "mapped",
    node: { type: "TSOptionalType", typeAnnotation: { type: "TSNumberKeyword" } },
  },
  TSRestType: {
    cls: "mapped",
    node: {
      type: "TSRestType",
      typeAnnotation: { type: "TSArrayType", elementType: { type: "TSNumberKeyword" } },
    },
  },
  TSNamedTupleMember: {
    cls: "mapped",
    node: {
      type: "TSNamedTupleMember",
      label: { type: "Identifier", name: "x" },
      elementType: { type: "TSNumberKeyword" },
      optional: false,
    },
  },
  TSUnionType: { cls: "mapped", text: "string | number" },
  TSIntersectionType: { cls: "mapped", text: "{ a: number } & { b: string }" },
  TSConditionalType: { cls: "unsupported-diagnosed", text: "string extends string ? 1 : 0" },
  TSInferType: { cls: "unsupported-diagnosed", text: "infer U" },
  TSParenthesizedType: {
    cls: "mapped",
    node: { type: "TSParenthesizedType", typeAnnotation: { type: "TSStringKeyword" } },
  },
  TSTypeOperator: { cls: "documented-approx", text: "readonly number[]" },
  TSIndexedAccessType: { cls: "mapped", text: '{ a: number }["a"]' },
  TSMappedType: { cls: "documented-approx", text: '{ [K in "a" | "b"]: number }' },
  TSTemplateLiteralType: { cls: "documented-approx", text: "`u${number}`" },
  TSLiteralType: { cls: "mapped", text: '"hello"' },
  TSClassImplements: {
    cls: "unsupported-diagnosed",
    node: { type: "TSClassImplements", expression: { type: "Identifier", name: "Base" } },
  },
  TSInterfaceHeritage: {
    cls: "unsupported-diagnosed",
    node: { type: "TSInterfaceHeritage", expression: { type: "Identifier", name: "Base" } },
  },
  TSImportType: {
    cls: "mapped",
    text: 'import("./types").User',
    withEnv: { importTypes: new Map([["./types#User", "string"]]) },
  },
  TSInterfaceDeclaration: {
    cls: "mapped",
    declSource: "interface I { a: number }",
    declName: "I",
  },
  TSTypeAliasDeclaration: {
    cls: "mapped",
    declSource: "type A = { a: number };",
    declName: "A",
  },
} as const satisfies Record<FoldNodeKind, MatrixCase>;

function mapMatrixCase(spec: MatrixCase): Abs | undefined {
  if ("declSource" in spec) {
    const env = sameFileAnnotationEnv(spec.declSource);
    const node = namedTypeNodesForSource(spec.declSource).get(spec.declName);
    return absTypeForTsTypeNode(node, env, spec.declSource);
  }
  if ("node" in spec) return absTypeForTsTypeNode(spec.node, undefined, undefined);
  const { node, source } = tsTypeNodeOfText(spec.text, spec.parse);
  if (node !== undefined) return absTypeForTsTypeNode(node, spec.withEnv, source);
  return spec.withEnv === undefined ? undefined : absTypeForTsTypeText(spec.text, spec.withEnv);
}

describe("TS 类型注解节点折叠", () => {
  it("明确不支持的类型种类返回 undefined", () => {
    for (const text of ["intrinsic", "T extends string ? 1 : 0", "infer U"]) {
      expect(nodeAbsOf(text), text).toBeUndefined();
      expect(absTypeForTsTypeText(text, undefined), text).toBeUndefined();
    }
    // 不是类型位置的节点（类 implements / interface extends 子句）与运行期
    // 未知种类同归 undefined。
    const notTypePosition = [
      { type: "TSClassImplements", expression: { type: "Identifier", name: "Base" } },
      { type: "TSInterfaceHeritage", expression: { type: "Identifier", name: "Base" } },
      { type: "TSSomeFutureKind" },
    ];
    for (const node of notTypePosition) {
      expect(absTypeForTsTypeNode(node), node.type).toBeUndefined();
    }
    for (const notNode of [undefined, null, 42, "TSStringKeyword"]) {
      expect(absTypeForTsTypeNode(notNode)).toBeUndefined();
    }
  });

  it("支持矩阵穷尽：Babel TSType 全种类已分类，节点折叠结果与文档矩阵一致", () => {
    expect(Object.keys(SUPPORT_MATRIX)).toHaveLength(40);
    for (const [kind, spec] of Object.entries(SUPPORT_MATRIX)) {
      const mapped = mapMatrixCase(spec as MatrixCase);
      if (spec.cls === "unsupported-diagnosed") {
        expect(mapped, kind).toBeUndefined();
      } else {
        expect(mapped, kind).toBeDefined();
      }
    }
  });

  it("documented-approx 钉：模板字面量 / this / readonly·unique / 谓词 / mapped 宽键与不可枚举键", () => {
    expect(show(nodeAbsOf("`u${number}`"))).toBe("string #exact");
    expect(show(absTypeForTsTypeNode({ type: "TSThisType" }))).toBe("any #exact");
    expect(nodeAbsOf("readonly number[]")).toMatchObject({ shape: { k: "arr", readonly: true } });
    expect(nodeAbsOf("readonly [number, string]")).toMatchObject({
      shape: { k: "tuple", readonly: true },
    });
    expect(show(nodeAbsOf("unique symbol"))).toBe("symbol #exact");
    const pred = tsTypeNodeOfText("x is string", "return");
    expect(show(absTypeForTsTypeNode(pred.node, undefined, pred.source))).toBe("boolean #exact");
    const wide = nodeAbsOf("{ [K in string]: number }");
    expect(wide?.shape.k === "obj" ? wide.shape.index !== undefined : false).toBe(true);
    const open = nodeAbsOf("{ [K in Missing]: number }")!;
    expect(open.shape.k).toBe("obj");
    if (open.shape.k === "obj") {
      expect(open.shape.open).toBe(true);
      expect(Object.keys(open.shape.slots)).toEqual([]);
    }
  });

  it("Readonly / ReadonlyArray / readonly 算子：容器保留 readonly 维度与元素语义", () => {
    const arrOf = (text: string): Abs => {
      const a = nodeAbsOf(text);
      expect(a?.shape.k, text).toBe("arr");
      return a!;
    };
    const tupleOf = (text: string): Abs => {
      const a = nodeAbsOf(text);
      expect(a?.shape.k, text).toBe("tuple");
      return a!;
    };

    expect(arrOf("Readonly<number[]>").shape).toMatchObject({
      k: "arr",
      readonly: true,
      element: { shape: { k: "prim", type: "number" } },
    });
    expect(arrOf("Readonly<string[]>").shape).toMatchObject({
      k: "arr",
      readonly: true,
      element: { shape: { k: "prim", type: "string" } },
    });
    expect(tupleOf("Readonly<[number, string]>").shape).toMatchObject({
      k: "tuple",
      readonly: true,
      elements: [
        { shape: { k: "prim", type: "number" } },
        { shape: { k: "prim", type: "string" } },
      ],
    });

    // rest / 可选位 / 纯变长元组在只读包装下保留既有语义。
    expect(tupleOf("Readonly<[string, ...number[]]>").shape).toMatchObject({
      k: "tuple",
      readonly: true,
      elements: [{ shape: { k: "prim", type: "string" } }],
      rest: { shape: { k: "prim", type: "number" } },
    });
    const roOptional = nodeAbsOf("Readonly<[string, number?]>")!;
    expect(roOptional.shape.k).toBe("sum");
    if (roOptional.shape.k === "sum") {
      expect(roOptional.shape.members).toHaveLength(2);
      for (const arm of roOptional.shape.members) {
        expect(arm.shape.k).toBe("tuple");
        expect(arm.shape.k === "tuple" ? arm.shape.readonly : undefined).toBe(true);
      }
      expect(roOptional.shape.members[0]!.shape).toMatchObject({
        k: "tuple",
        elements: [{ shape: { k: "prim", type: "string" } }],
      });
      expect(roOptional.shape.members[1]!.shape).toMatchObject({
        k: "tuple",
        readonly: true,
        elements: [
          { shape: { k: "prim", type: "string" } },
          { shape: { k: "sum" } },
        ],
      });
    }
    expect(arrOf("Readonly<[...string[]]>").shape).toMatchObject({
      k: "arr",
      readonly: true,
      element: { shape: { k: "prim", type: "string" } },
    });

    // ReadonlyArray：带实参 / 裸名都是只读 arr。
    expect(arrOf("ReadonlyArray<number>").shape).toMatchObject({
      k: "arr",
      readonly: true,
      element: { shape: { k: "prim", type: "number" } },
    });
    expect(arrOf("ReadonlyArray").shape).toMatchObject({
      k: "arr",
      readonly: true,
      element: { shape: { k: "any" } },
    });

    // readonly 类型算子的数组 / 元组同样保留只读维度。
    expect(arrOf("readonly (string | number)[]").shape).toMatchObject({
      k: "arr",
      readonly: true,
      element: { shape: { k: "sum" } },
    });
    expect(tupleOf("readonly [number, string]").shape).toMatchObject({
      k: "tuple",
      readonly: true,
      elements: [
        { shape: { k: "prim", type: "number" } },
        { shape: { k: "prim", type: "string" } },
      ],
    });

    // Readonly 对象行为不变；非容器不映射（不伪造只读 prim）。
    expect(nodeAbsOf("Readonly<{ a: number; b?: string }>")).toMatchObject({
      shape: {
        k: "obj",
        slots: {
          a: { readonly: true },
          b: { readonly: true, optional: true },
        },
      },
    });
    expect(nodeAbsOf("Readonly<number>")).toBeUndefined();
    expect(nodeAbsOf("Readonly<string>")).toBeUndefined();

    // 嵌套槽 / 参数 / 返回位保留 readonly；普通容器不被误标。
    const nested = nodeAbsOf(
      "{ ro: ReadonlyArray<string>; pair: Readonly<[number, boolean]>; plain: number[] }",
    )!;
    expect(nested.shape).toMatchObject({
      k: "obj",
      slots: {
        ro: { value: { shape: { k: "arr", readonly: true } } },
        pair: { value: { shape: { k: "tuple", readonly: true } } },
        plain: { value: { shape: { k: "arr" } } },
      },
    });
    if (nested.shape.k === "obj") {
      const plain = nested.shape.slots.plain?.value;
      expect(plain?.shape.k === "arr" ? plain.shape.readonly : "missing").toBeUndefined();
    }
    expect(nodeAbsOf("(xs: ReadonlyArray<number>) => Readonly<[string, number]>")?.shape).toMatchObject({
      k: "fn",
      paramTypes: [{ shape: { k: "arr", readonly: true } }],
      returnType: { shape: { k: "tuple", readonly: true } },
    });
  });

  it("silent-fallback 钉：对象成员 / mapped 值 / 接口未知基静默丢弃，开放对象覆盖未知面", () => {
    const obj = nodeAbsOf("{ ok: number; bad: Missing }")!;
    expect(obj.shape.k).toBe("obj");
    if (obj.shape.k === "obj") {
      expect(Object.keys(obj.shape.slots)).toEqual(["ok"]);
      expect(obj.shape.open).toBe(true);
    }
    const mappedDrop = nodeAbsOf('{ [K in "a"]: Missing }')!;
    expect(mappedDrop.shape.k).toBe("obj");
    if (mappedDrop.shape.k === "obj") {
      expect(Object.keys(mappedDrop.shape.slots)).toEqual([]);
      expect(mappedDrop.shape.open).toBe(true);
    }
    const iface = absTypeForTsTypeText(
      "I",
      sameFileAnnotationEnv("interface I extends Missing { ok: number }"),
    )!;
    expect(iface.shape.k).toBe("obj");
    if (iface.shape.k === "obj") {
      expect(Object.keys(iface.shape.slots)).toEqual(["ok"]);
      expect(iface.shape.open).toBe(true);
    }
  });

  it("带类型实参的内建泛型：实参随 Abs 走，不塌成裸 brand", () => {
    const pinned: ReadonlyArray<readonly [string, string]> = [
      ["Promise<string>", "promise<string> #exact"],
      ['Record<"a", number>', "{ a: number } #exact"],
      ['Record<"a" | "b", number>', "{ a: number, b: number } #exact"],
      ["Record<string, string[]>", "{ [k: string]: string[] } #exact"],
      ["Array<{ price: number }>", "{ price: number }[] #exact"],
      ["ReadonlyArray<string | number>", "(string | number)[] #exact"],
      ["Partial<{ a: number; b?: string }>", "{ a?: number, b?: string } #exact"],
      ["Required<{ a?: number; b: string }>", "{ a: number, b: string } #exact"],
      ['Pick<{ a: number; b: string }, "a">', "{ a: number } #exact"],
      ['Omit<{ a: number; b: string }, "a">', "{ b: string } #exact"],
    ];
    const fragments: ReadonlyArray<readonly [string, string]> = [
      ["Map<string, number>", "get: (string) => number | undefined"],
      ["Map<string, number>", "has: (string) => boolean"],
      ["ReadonlyMap<string, number>", "get: (string) => number | undefined"],
      ["Set<string>", "add: (string) => "],
      ["Set<{ id: number }>", "has: ({ id: number }) => boolean"],
      ["Map<string, Set<number>>", "get: (string) => { add: (number) => "],
      ["WeakMap<object, string>", "get: ({ }) => string | undefined"],
    ];
    const parameterized = [
      ...pinned.map(([text]) => text),
      ...fragments.map(([text]) => text),
      "Map<string, 10n>",
      "Map<string, Map<string, number>>",
      "Map<string, number>[]",
      "[Map<string, number>]",
    ];
    for (const [text, expected] of pinned) {
      expect(show(nodeAbsOf(text)), text).toBe(expected);
    }
    for (const [text, fragment] of fragments) {
      expect(show(nodeAbsOf(text)), text).toContain(fragment);
    }
    for (const text of parameterized) {
      const shown = show(nodeAbsOf(text));
      // 裸 brand：空对象 / any 索引签名 / any promise——带了实参还塌回去即回归。
      expect(shown, text).not.toBe("{ } #exact");
      expect(shown, text).not.toContain("[k: any]: any");
      expect(shown, text).not.toBe("promise<any> #exact");
    }
  });

  it("名为 __proto__ 的成员照常进形状；槽表按成员名动态写入、一律无原型——普通对象上该键的赋值命中 Object.prototype 的原型 setter，成员被写成槽表的原型而静默消失", () => {
    const pinned: ReadonlyArray<readonly [string, string]> = [
      ['{ own: number; "__proto__": { z: number } }', "{ own: number, __proto__: { z: number } } #exact"],
      ['{ own: number; "__proto__"?: { z: number } }', "{ own: number, __proto__?: { z: number } } #exact"],
      ['{ own: number; readonly "__proto__": { z: number } }', "{ own: number, __proto__: { z: number } } #exact"],
      ['{ own: number } & { "__proto__": { z: number } }', "{ own: number, __proto__: { z: number } } #exact"],
      ['{ [K in "__proto__" | "own"]: number }', "{ __proto__: number, own: number } #exact"],
      ['Partial<{ own: number; "__proto__": { z: number } }>', "{ own?: number, __proto__?: { z: number } } #exact"],
      ['Required<{ own: number; "__proto__"?: { z: number } }>', "{ own: number, __proto__: { z: number } } #exact"],
      ['Readonly<{ own: number; "__proto__": { z: number } }>', "{ own: number, __proto__: { z: number } } #exact"],
      ['Pick<{ own: number; "__proto__": { z: number } }, "__proto__">', "{ __proto__: { z: number } } #exact"],
      ['Omit<{ own: number; "__proto__": { z: number } }, "own">', "{ __proto__: { z: number } } #exact"],
      ['keyof { own: number; "__proto__": { z: number } }', '"own" | "__proto__" #exact'],
      ['{ a: { b: { "__proto__": 1 } } }[]', "{ a: { b: { __proto__: 1 } } }[] #exact"],
    ];
    for (const [text, expected] of pinned) expect(show(nodeAbsOf(text)), text).toBe(expected);
    // 接口：自有成员与基接口成员两条路都进形状。
    const env = sameFileAnnotationEnv(
      'interface Base { "__proto__": { z: number } }\n' +
        "interface Proto extends Base { own: number }\n" +
        'interface Own { own: number; "__proto__": { z: number } }\n',
    );
    expect(show(absTypeForTsTypeText("Proto", env))).toBe("{ __proto__: { z: number }, own: number } #exact");
    expect(show(absTypeForTsTypeText("Own", env))).toBe("{ own: number, __proto__: { z: number } } #exact");
    // 产出的槽表自身也无原型：下游照成员名再写一遍不会第二次落进原型 setter，
    // 成员名与 Object.prototype 成员同名时也不被继承键干扰。
    const slotTables: ReadonlyArray<readonly [string, Abs | undefined]> = [
      ["type literal", nodeAbsOf('{ own: number; "__proto__": { z: number } }')],
      ["intersection", nodeAbsOf('{ own: number } & { "__proto__": { z: number } }')],
      ["mapped", nodeAbsOf('{ [K in "__proto__"]: number }')],
      ["Partial", nodeAbsOf('Partial<{ "__proto__"?: { z: number } }>')],
      ["Pick", nodeAbsOf('Pick<{ own: number; "__proto__": { z: number } }, "__proto__">')],
      ["Omit", nodeAbsOf('Omit<{ own: number; "__proto__": { z: number } }, "own">')],
      ["interface", absTypeForTsTypeText("Proto", env)],
    ];
    for (const [label, mapped] of slotTables) {
      expect(mapped, label).toBeDefined();
      expect(Object.keys((mapped as { shape: { slots: object } }).shape.slots), label).toContain("__proto__");
      expect(Object.getPrototypeOf((mapped as { shape: { slots: object } }).shape.slots), label).toBeNull();
    }
  });

  it("mapped type：窄键按键集展开，宽键映射成索引签名", () => {
    const pinned: ReadonlyArray<readonly [string, string]> = [
      ["{ [K in 'a' | 'b']: number }", "{ a: number, b: number } #exact"],
      ['{ [K in "a" | "b"]-?: number }', "{ a: number, b: number } #exact"],
      ["{ [K in 'a' | 'b']?: number }", "{ a?: number, b?: number } #exact"],
      ["{ [K in 'a' | 'b']: { key: K } }", '{ a: { key: "a" }, b: { key: "b" } } #exact'],
      ["{ [K in keyof { a: 1 }]: number }", "{ a: number } #exact"],
      ["{ [K in string]: number }", "{ [k: string]: number } #exact"],
      ["{ [K in number]: string }", "{ [k: number]: string } #exact"],
      ["{ [K in string | number]: boolean }", "{ [k: string | number]: boolean } #exact"],
      // `'a' | string` 塌成 string：仍然是宽键。
      ["{ [K in 'a' | string]: number }", "{ [k: string]: number } #exact"],
      ["{ [K in string]: { key: K } }", "{ [k: string]: { key: string } } #exact"],
    ];
    for (const [text, expected] of pinned) {
      expect(show(nodeAbsOf(text)), text).toBe(expected);
    }
    const readonly = nodeAbsOf("{ readonly [K in 'a']: number }");
    const slots = (readonly as { shape: { slots: Record<string, { readonly?: boolean }> } }).shape
      .slots;
    expect(slots.a?.readonly).toBe(true);
  });

  it("联合去重对循环引用的 Abs 安全（Map 形成员）", () => {
    // 前置：Map 形 Abs 自身带环（relation 的 returnType 指回自己）——所以去重
    // 键不能是 JSON 序列化。
    const map = absTypeForTsTypeText("Map<string, number>", undefined)!;
    expect(() => JSON.stringify({ shape: map.shape, term: map.term })).toThrow(TypeError);

    const joined = [
      "[Map<string, number>]",
      "Map<string, number> | undefined",
      "{ a: number; m: Map<string, number> }[string]",
      "Map<string, Map<string, number>>",
      "Map<string, Set<number>>",
      "Map<string, Date>",
      "Map<string, Iterator<string>>",
      "Map<string, Iterable<number>>",
    ];
    for (const text of joined) {
      const mapped = absTypeForTsTypeText(text, undefined);
      expect(mapped, text).toBeDefined();
      expect(show(mapped), text).toContain("get: (string) =>");
    }
  });

  it("合成节点（无 start / end）不靠文本回落也能映射", () => {
    const str = { type: "TSStringKeyword" };
    const num = { type: "TSNumberKeyword" };
    expect(show(absTypeForTsTypeNode(str))).toBe("string #exact");
    expect(show(absTypeForTsTypeNode({ type: "TSUnionType", types: [str, num] }))).toBe(
      "string | number #exact",
    );
    const map = absTypeForTsTypeNode({
      type: "TSTypeReference",
      typeName: { type: "Identifier", name: "Map" },
      typeArguments: { type: "TSTypeParameterInstantiation", params: [str, num] },
    });
    expect(show(map)).toContain("get: (string) => number | undefined");
  });
});

describe("具名声明的有界展开", () => {
  type Slot = { value: Abs };

  /** 在声明所在的环境里映射一次注解文本，收集映射期间上报的截断标签。 */
  function mapWithLabels(decl: string, text: string): { abs: Abs | undefined; labels: string[] } {
    const env = sameFileAnnotationEnv(decl);
    const labels: string[] = [];
    const prev = setAbsTruncationCollector((label) => {
      labels.push(label);
    });
    try {
      return { abs: absTypeForTsTypeText(text, env), labels };
    } finally {
      setAbsTruncationCollector(prev);
    }
  }

  const slotOf = (a: Abs, name: string): Abs =>
    (a as unknown as { shape: { slots: Record<string, Slot> } }).shape.slots[name]!.value;

  const occurrences = (shown: string, needle: string): number =>
    shown.split(needle).length - 1;

  /** 沿一串槽名走到截断位（环引用再次进入处）。 */
  function walk(a: Abs, ...names: string[]): Abs {
    let cur = a;
    for (const name of names) cur = slotOf(cur, name);
    return cur;
  }

  it("线性递归：再展开 8 层，环引用处取 any 并上报", () => {
    const decl = "type List = { next: List; value: number };";
    const { abs, labels } = mapWithLabels(decl, "List");
    expect(show(abs)).toBe(
      "{ next: { next: { next: { next: { next: { next: { next: { next: any, value: number }, value: number }, value: number }, value: number }, value: number }, value: number }, value: number }, value: number } #exact",
    );
    const hole = walk(abs!, "next", "next", "next", "next", "next", "next", "next", "next");
    expect(show(hole)).toBe("any #exact type-truncated(recursion)");
    expect(hole.pathNote).toBe("type-truncated(recursion)");
    expect(labels).toEqual([`${TYPE_RECURSION_LABEL_PREFIX}List`]);
  });

  it("分支递归：层数随分支密度变浅，一条声明的输出规模有界", () => {
    // 二叉：一条声明的节点数 3 × 2^L − 2，5 层 94 个（6 层 190 个 ⇒ 超界）。
    const binary = mapWithLabels("type Tree = { l: Tree; r: Tree; v: number };", "Tree");
    const binaryShown = show(binary.abs);
    expect(occurrences(binaryShown, "v: number")).toBe(31);
    expect(occurrences(binaryShown, "l: any")).toBe(16);
    expect(binary.labels).toEqual([`${TYPE_RECURSION_LABEL_PREFIX}Tree`]);

    // 四叉：(5 × 4^L − 1) / 3，3 层 106 个（4 层 425 个）⇒ 取 3 层（第 3 层的引用是截断位）。
    const quad = mapWithLabels("type Quad = { a: Quad; b: Quad; c: Quad; d: Quad };", "Quad");
    const quadShown = show(quad.abs);
    expect(occurrences(quadShown, "a: {")).toBe(5);
    expect(occurrences(quadShown, "a: any")).toBe(16);
    expect(quad.labels).toEqual([`${TYPE_RECURSION_LABEL_PREFIX}Quad`]);

    // 大声明体的线性递归同样按输出规模封顶：152 个节点一层已经超界 ⇒ 只有
    // 第 1 层（第 1 层没有更浅的，声明体本身原样返回），`self` 是截断位。
    const wide = Array.from({ length: 150 }, (_, i) => `f${i}: number`).join("; ");
    const big = mapWithLabels(`type Big = { self: Big; ${wide} };`, "Big");
    expect(occurrences(show(big.abs), "self: ")).toBe(1);
    expect(occurrences(show(big.abs), "self: any")).toBe(1);
    expect(big.labels).toEqual([`${TYPE_RECURSION_LABEL_PREFIX}Big`]);
  });

  it("互递归 / 联合里的自引用 / 纯环引用同样有界", () => {
    const mutual = mapWithLabels("type A = { b: B }; type B = { a: A | null };", "A");
    expect(occurrences(show(mutual.abs), "b: {")).toBe(8);
    expect(mutual.labels).toEqual([`${TYPE_RECURSION_LABEL_PREFIX}A`]);

    // 三叉联合：取 3 层，叶子 9 个（再深一层就超过节点上限）。
    const union = mapWithLabels("type U = { a: U } | { b: U } | { c: U };", "U");
    expect(occurrences(show(union.abs), "a: any")).toBe(9);
    expect(union.labels).toEqual([`${TYPE_RECURSION_LABEL_PREFIX}U`]);

    const bare = mapWithLabels("type R = R;", "R");
    expect(show(bare.abs)).toBe("any #exact type-truncated(recursion)");
    expect(bare.labels).toEqual([`${TYPE_RECURSION_LABEL_PREFIX}R`]);
  });

  it("递归组的展开层数按 SCC 规范化：直接引用与嵌套在宽自递归 wrapper 里截断前沿一致", () => {
    // 120 个字段的 wrapper 第 1 层 ownSize 不超界、第 2 层超 128 节点 ⇒ 加深
    // 途中退到第 1 层。修复前嵌套的 List 继承 wrapper 的浅层（1 层），直接
    // 引用却是 8 层；现在 List 按自己的 SCC 规范层数展开，两者一致。
    const wideFields = Array.from({ length: 120 }, (_, i) => `f${i}: number`).join("; ");
    const decl = `type List = { next: List; value: number }; type Wide = { self: Wide; list: List; ${wideFields} };`;
    const direct = mapWithLabels(decl, "List");
    const nested = mapWithLabels(decl, "Wide");
    // wrapper 输出仍被自己的节点上限封顶：第 1 层，`self` 立刻截断，不随
    // List 的展开一起膨胀。
    expect(occurrences(show(nested.abs), "self: any")).toBe(1);
    expect(occurrences(show(nested.abs), "f0: number")).toBe(1);
    expect(show(slotOf(nested.abs!, "list"))).toBe(show(direct.abs));
    const hole = walk(
      slotOf(nested.abs!, "list"),
      "next",
      "next",
      "next",
      "next",
      "next",
      "next",
      "next",
      "next",
    );
    expect(show(hole)).toBe("any #exact type-truncated(recursion)");
    expect(nested.labels).toEqual(
      expect.arrayContaining([`${TYPE_RECURSION_LABEL_PREFIX}Wide`, `${TYPE_RECURSION_LABEL_PREFIX}List`]),
    );
    expect(direct.labels).toEqual([`${TYPE_RECURSION_LABEL_PREFIX}List`]);
  });

  it("互递归 SCC 从不同成员进入得到同一规范层数，整组节点数受同一上限封顶", () => {
    const wideFields = Array.from({ length: 120 }, (_, i) => `f${i}: number`).join("; ");
    const decl = `type A = { b: B; ${wideFields} }; type B = { a: A; value: number };`;
    const fromA = mapWithLabels(decl, "A");
    const fromB = mapWithLabels(decl, "B");
    // 整组一层约 124 个节点（<=128），第二层超界 ⇒ 规范层数为 1：从 A 或 B
    // 进入都只展开一层，环上的引用处立刻是截断位。
    expect(occurrences(show(fromA.abs), "f0: number")).toBe(1);
    expect(occurrences(show(fromB.abs), "f0: number")).toBe(1);
    expect(show(walk(fromA.abs!, "b", "a"))).toBe("any #exact type-truncated(recursion)");
    expect(show(walk(fromB.abs!, "a", "b"))).toBe("any #exact type-truncated(recursion)");
  });

  it("宽的非递归 wrapper 不偷嵌套递归声明的层数（沿用 ownSize 口径）", () => {
    const wideFields = Array.from({ length: 120 }, (_, i) => `f${i}: number`).join("; ");
    const decl = `type List = { next: List; value: number }; type Box = { list: List; ${wideFields} };`;
    const direct = mapWithLabels(decl, "List");
    const boxed = mapWithLabels(decl, "Box");
    expect(show(slotOf(boxed.abs!, "list"))).toBe(show(direct.abs));
    expect(
      walk(slotOf(boxed.abs!, "list"), "next", "next", "next", "next", "next", "next", "next", "next")
        .pathNote,
    ).toBe("type-truncated(recursion)");
    expect(boxed.labels).toEqual([`${TYPE_RECURSION_LABEL_PREFIX}List`]);
  });

  it("递归声明套进内建泛型：值域按节点数截断，迭代器面的环不参与展开", () => {
    // `Map<string, M>` 一层约 60 个节点，值域被方法面引用 7 次：第 2 层就超界
    // ⇒ 取 1 层（值域是截断位）。
    const { abs, labels } = mapWithLabels("type M = Map<string, M>;", "M");
    const shown = show(abs);
    expect(shown).toContain("get: (string) => any | undefined");
    expect(shown).not.toContain("get: (string) => { get:");
    expect(labels).toEqual([`${TYPE_RECURSION_LABEL_PREFIX}M`]);
  });

  it("每层换一个绑定的泛型增长由深度上限截断，并上报预算标签", () => {
    const decl = "type Grow<T> = { wrap: Grow<{ item: T }> };";
    const { abs, labels } = mapWithLabels(decl, "Grow<string>");
    const shown = show(abs);
    // 32 层对象，最里一层的 `wrap` 是截断位。
    expect(occurrences(shown, "{ wrap: ")).toBe(32);
    expect(shown).toContain("wrap: any }");
    expect(labels).toEqual([TYPE_EXPANSION_BUDGET_LABEL]);
  });

  it("一次映射的节点总数有预算：到顶后截断成 any 并上报；预算内不截断", () => {
    const decl = "type Wide<T> = { a: T; b: T; c: T; d: T };";
    const within = mapWithLabels(decl, "Wide<Wide<Wide<Wide<Wide<Wide<string>>>>>>");
    expect(within.labels).toEqual([]);
    expect(occurrences(show(within.abs), "string")).toBe(4 ** 6);

    const over = mapWithLabels(
      decl,
      "Wide<Wide<Wide<Wide<Wide<Wide<Wide<Wide<string>>>>>>>>",
    );
    expect(show(over.abs)).toBe("any #exact type-truncated(budget)");
    expect(over.abs?.pathNote).toBe("type-truncated(budget)");
    expect(over.labels).toEqual([TYPE_EXPANSION_BUDGET_LABEL]);
  });

  it("截断只属于那一次映射：不串进后续映射，也不改变源码注解节点入口的结果", () => {
    const decl = "type List = { next: List; value: number }; type Leaf = { v: number };";
    const env = sameFileAnnotationEnv(decl);
    const labels: string[] = [];
    const prev = setAbsTruncationCollector((label) => {
      labels.push(label);
    });
    let textAbs: Abs | undefined;
    let sourceAbs: Abs | undefined;
    let after: Abs | undefined;
    try {
      const source = `${decl}function __f(x: List) {}`;
      textAbs = absTypeForTsTypeText("List", env);
      const fn = parseSource(source, { keepTs: true, filename: "probe.ts" }).program.body.find(
        (s): s is Extract<typeof s, { type: "FunctionDeclaration" }> =>
          s.type === "FunctionDeclaration",
      )!;
      // 类型上形参联合含无注解位的成员；这里的形参恒为带注解的 `x`。
      const param = fn.params[0];
      sourceAbs = absTypeForTsTypeNode(
        param !== undefined && "typeAnnotation" in param ? param.typeAnnotation : undefined,
        env,
        source,
      );
      after = absTypeForTsTypeText("Leaf", env);
    } finally {
      setAbsTruncationCollector(prev);
    }
    expect(show(sourceAbs)).toBe(show(textAbs));
    expect(provenanceOf(sourceAbs!)).toBe(provenanceOf(textAbs!));
    expect(show(after)).toBe("{ v: number } #exact");
    expect(labels).toEqual([
      `${TYPE_RECURSION_LABEL_PREFIX}List`,
      `${TYPE_RECURSION_LABEL_PREFIX}List`,
    ]);
  });

  it("同一条声明在一个注解里的根引用拿到同一个层数，与引用先后无关", () => {
    const decl = "type List = { next: List; value: number }; type Box = { a: List; b: List; c: List };";
    const env = sameFileAnnotationEnv(decl);
    /** 沿 `next` 数这条链上的对象个数（截断位不是对象）。 */
    const chainLength = (a: Abs): number => {
      let length = 0;
      for (let cur = a; cur.shape.k === "obj"; cur = cur.shape.slots["next"]!.value) length++;
      return length;
    };
    const both = absTypeForTsTypeText("{ a: List; b: List }", env);
    expect([chainLength(slotOf(both!, "a")), chainLength(slotOf(both!, "b"))]).toEqual([8, 8]);

    // 先引用 List 再引用装着 List 的 Box，与反过来：同一个位置给出同一个域，
    // 且就是那条声明自己作根时的展开。
    const listFirst = absTypeForTsTypeText("{ l: List; b: Box }", env);
    const boxFirst = absTypeForTsTypeText("{ b: Box; l: List }", env);
    const list = absTypeForTsTypeText("List", env);
    const box = absTypeForTsTypeText("Box", env);
    for (const container of [listFirst!, boxFirst!]) {
      expect(show(slotOf(container, "l"))).toBe(show(list));
      expect(show(slotOf(container, "b"))).toBe(show(box));
    }
    expect(show(slotOf(box!, "a"))).toBe(show(list));
  });

  it("声明身份按属主与声明名：声明表重建出不同的节点对象，展开结果不变", () => {
    const decl = "type List = { next: List; value: number };";
    const stale = sameFileAnnotationEnv(decl);
    // 声明表 / 环境两处 memo 都只留最近 16 份源码：这 20 份把上面那条挤出去，
    // 下次按同一份源码再取声明就是一批新的节点对象。
    for (let i = 0; i < 20; i++) sameFileAnnotationEnv(`type E${i} = ${i};`);
    const fresh = sameFileAnnotationEnv(decl);
    const fromFresh = absTypeForTsTypeText("List", fresh);
    const fromStale = absTypeForTsTypeText("List", stale);
    expect(show(fromStale)).toBe(show(fromFresh));
    expect(occurrences(show(fromStale), "value: number")).toBe(8);
  });
});

describe("同文件注解环境", () => {
  it("按源码记忆：同一份源码同一个环境对象，源码一改就是新表", () => {
    const src = "type Pair = { a: number; b: string };";
    const env = sameFileAnnotationEnv(src);
    expect(sameFileAnnotationEnv(src)).toBe(env);
    // 调用方在环境上展开附加上下文：记忆里的那份不受影响。
    const derived = { ...env, typeParams: new Map() };
    derived.namedTypes = new Map();
    expect(sameFileAnnotationEnv(src)).toBe(env);
    // 源码改了 ⇒ 另一个键，不会命中旧表。
    const edited = sameFileAnnotationEnv(src.replace("string", "boolean"));
    expect(edited).not.toBe(env);
    expect(edited.namedTypes?.get("Pair")).toBe("{ a: number; b: boolean }");
    expect(env.namedTypes?.get("Pair")).toBe("{ a: number; b: string }");
    // 再取原源码仍是原环境（别的键的进出不影响它）。
    expect(sameFileAnnotationEnv(src)).toBe(env);
  });

  it("底环境按对象身份区分：合入 base 的表，不同 base 的环境互不串", () => {
    const src = "type Pair = { a: number; b: string };";
    const base = { namedTypes: new Map([["Foreign", "number"]]) };
    const withBase = sameFileAnnotationEnv(src, base);
    expect(withBase).toBe(sameFileAnnotationEnv(src, base));
    expect(withBase.namedTypes?.get("Foreign")).toBe("number");
    expect(withBase.namedTypes?.get("Pair")).toBe("{ a: number; b: string }");
    const otherBase = { namedTypes: new Map([["Foreign", "string"]]) };
    const other = sameFileAnnotationEnv(src, otherBase);
    expect(other).not.toBe(withBase);
    expect(other.namedTypes?.get("Foreign")).toBe("string");
    // 不带 base 的环境只含同文件声明。
    expect(sameFileAnnotationEnv(src).namedTypes?.has("Foreign")).toBe(false);
    // 显式 undefined 与不带 base 同路。
    expect(sameFileAnnotationEnv(src, undefined)).toBe(sameFileAnnotationEnv(src));
  });

  it("三张表与导入引用表读 parseSource 的共享 keepTs 树：一份源码只占一个缓存条目", () => {
    resetParseSourceCache();
    const src = [
      'import type { Foreign } from "./foreign.ts";',
      "type Pair = { a: number; b: string };",
      "interface Box<T> { v: T }",
      "const limit = { max: 10 };",
      "",
    ].join("\n");
    expect(namedTypeTextsForSource(src).get("Pair")).toBe("{ a: number; b: string }");
    expect(namedTypeNodesForSource(src).has("Box")).toBe(true);
    expect(valueTypeTextsForSource(src).get("limit")).toBe("{ max: 10 }");
    expect(importedTypeRefsForSource(src).named.map((r) => r.imported)).toEqual(["Foreign"]);
    // 四个读取面共用一棵树：缓存只多了一条，且就是 parseSource(shared) 的那棵
    expect(getParseSourceCacheSize()).toBe(1);
    const shared = parseSource(src, { keepTs: true, shared: true });
    expect(shared.program.body.some((s) => s.type === "TSInterfaceDeclaration")).toBe(true);
    expect(getParseSourceCacheSize()).toBe(1);
  });
});

describe("declaration merging and class instance evidence", () => {
  it("joins same-name interface blocks and class augmentations instead of overwriting", () => {
    const twoBlocks = "interface Box { a: number }\ninterface Box { b: string }";
    expect(namedTypeTextsForSource(twoBlocks).get("Box")).toBe("{a: number;b: string}");
    // class + interface 增强：class 成员在前，interface 块在后。
    const augmented = "class C { a = 1 }\ninterface C { b: string }";
    expect(namedTypeTextsForSource(augmented).get("C")).toBe("{a: number;b: string}");
    expect(show(absTypeForTsTypeText("Box", sameFileAnnotationEnv(twoBlocks)))).toBe(
      "{ a: number, b: string } #exact",
    );
    expect(show(absTypeForTsTypeText("C", sameFileAnnotationEnv(augmented)))).toBe(
      "{ a: number, b: string } #exact",
    );
  });

  it("derives class instance member types from initializers and method bodies", () => {
    const src = [
      "class C {",
      "  x = 1;",
      "  getX() {",
      "    return this.x;",
      "  }",
      "}",
    ].join("\n");
    expect(namedTypeTextsForSource(src).get("C")).toBe("{x: number;getX(): number}");
    expect(show(absTypeForTsTypeText("C", sameFileAnnotationEnv(src)))).toBe(
      "{ x: number, getX: () => number } #exact",
    );
  });

  it("resolves computed literal and well-known symbol keys to their member names", () => {
    const src = [
      'const K = "hello";',
      "class WithComputed {",
      "  [K](): number {",
      "    return 42;",
      "  }",
      "  *[Symbol.iterator]() {",
      "    yield 1;",
      "  }",
      "}",
    ].join("\n");
    expect(namedTypeTextsForSource(src).get("WithComputed")).toBe(
      "{hello(): number;[Symbol.iterator](): any}",
    );
    const mapped = absTypeForTsTypeText("WithComputed", sameFileAnnotationEnv(src));
    const slots = (mapped as unknown as { shape: { slots: Record<string, { symbolKey?: boolean }> } })
      .shape.slots;
    // 计算常量的键名是实体名 hello（不是幻影 K）；协议方法以 `@@iterator`
    // 槽存在（`for...of` 的 iterability 证据，展示面按投影键渲染）。
    expect(Object.keys(slots)).toEqual(["hello", "@@iterator"]);
    expect(slots["hello"]!.symbolKey).toBeUndefined();
    expect(slots["@@iterator"]!.symbolKey).toBeUndefined();
    expect(show(mapped)).toBe('{ hello: () => number, "@@iterator": () => any } #exact');
  });
});

/**
 * 语义索引的**入口表**（`entries` / `entryInfos`）：`check` 签名面与 service
 * 分析面的唯一入口来源（ADR 0001 阶段 3）。
 *
 * 三层契约：
 * - 登记：每个导出形态都进入口表。夹具源码逐字固化自 `tmp/bug-report.md`
 *   （审计批次 2026-11-14）的主路径形态；原始报告与 /tmp/** 夹具被 .gitignore
 *   忽略，故本文件是评审与回归的唯一依据。
 * - 导出事实 `exported`：入口名以本地绑定名到达模块边界 ⇒ true。`check` 的
 *   签名执法面 = `localNamedExports` ∪ { exported 入口名 }（登记序 = 签名序，
 *   见 `entry-face-precision.test.ts`）。
 * - `entryInfos` 元数据：形态 / 值节点 / 所在模块顶层语句 / 导出事实。形态联合的
 *   每个成员都必须有夹具产出（死形态 = 没有任何登记点的规则）。
 *
 * 绑定索引的其余只读面（imports / declarations / exportSlotInfos /
 * memberNodes / 词法区间 / 调用点）是 service dts 面与 LSP 的单点来源，
 * 契约一并钉在这里；绑定面（作用域链 / 出现位 / 声明登记序 / 本地导出说明符）
 * 是 LSP 符号表的唯一来源（ADR 0001：索引是模块符号事实的单点），同样钉在这里。
 */
import { describe, it, expect } from "vitest";
import { parseSource, resetParseSourceCache } from "../parse-source.ts";
import { localNamedExports } from "../scan/scan-named-exports.ts";
import {
  buildSemanticIndex,
  resolveBindingAt,
  lexicalKindAt,
  resetSemanticIndexCache,
  NO_LOCAL,
  type EntryForm,
  type EntryInfo,
} from "../scan/semantic-index.ts";

interface Fixture {
  /** bug-report.md 的编号（只作清单标签）。 */
  id: string;
  source: string;
  entries: readonly string[];
  slots?: readonly string[];
}

const FIXTURES: readonly Fixture[] = [
  {
    id: "BUG-002",
    source: `function boom() { throw new Error("boom"); }
exports.greet = boom;`,
    // 右值是模块级函数声明 ⇒ greet 按声明形态登记（与槽名同源）；boom 自己的
    // 入口不带导出事实（别名槽不把被引用的本地函数带过边界）。
    entries: ["boom", "greet"],
    slots: ["exports.greet"],
  },
  {
    id: "BUG-015a",
    source: `export const { a } = { a: () => null.x };`,
    entries: ["a"],
    slots: ["a"],
  },
  {
    id: "BUG-015b",
    source: `export const [a] = [() => null.x];`,
    entries: ["a"],
    slots: ["a"],
  },
  {
    id: "BUG-016",
    source: `export default { m() { return null.x; } };`,
    entries: ["m"],
    slots: ["default"],
  },
  {
    id: "BUG-017",
    source: `export default class { m() { return null.x; } }`,
    entries: ["default.m"],
    slots: ["default"],
  },
  {
    id: "BUG-023a",
    source: `class C {
  constructor() { throw new TypeError("no ctor"); }
  m() { return null.x; }
}
module.exports = C;`,
    entries: ["C", "C.m"],
    slots: ["module.exports"],
  },
  {
    id: "BUG-023b",
    source: `exports.C = class C { m() { return null.x; } };`,
    entries: ["C", "C.m"],
    slots: ["exports.C"],
  },
  {
    id: "BUG-024a",
    source: `const C = class { m() { return null.x; } };
export { C };`,
    entries: ["C", "C.m"],
    slots: ["C"],
  },
  {
    id: "BUG-024b",
    source: `const C = class { constructor() { throw new TypeError("no ctor"); } };
export default C;`,
    entries: ["C"],
    slots: ["default"],
  },
  {
    id: "BUG-004/032",
    source: `export class K { m(a) { return a; } }
const c = new K();
export function tplKey() { return c[\`m\`](-1); }
export function optMember() { return c?.m(-1); }
export function optCall() { return c.m?.(-1); }`,
    entries: ["tplKey", "optMember", "optCall"],
  },
];

/** 形态联合的全体成员（编译期与 `EntryForm` 互钉）。 */
const ALL_ENTRY_FORMS = [
  "function",
  "function-value",
  "default-function",
  "cjs-function",
  "class",
  "class-method",
  "object-member",
  "cjs-slot",
  "class-value",
  "class-value-method",
  "destructured",
  "object-member-indirect",
  "object-member-collision",
] as const satisfies readonly EntryForm[];
type UnlistedForm = Exclude<EntryForm, (typeof ALL_ENTRY_FORMS)[number]>;
const noUnlistedForm: UnlistedForm extends never ? true : never = true;

interface FormPin {
  form: EntryForm;
  source: string;
  /** 入口名。 */
  name: string;
  /** 入口值声明节点的类型。 */
  nodeType: string;
  /** 入口值声明节点在源码里的首次出现（定位 `node`）。 */
  nodeText: string;
  /** 承载入口的模块顶层语句在源码里的起始文本（定位 `stmt`）。 */
  stmtText: string;
}

const FORM_PINS: readonly FormPin[] = [
  {
    form: "function",
    source: `export function f(): number { return 1; }`,
    name: "f",
    nodeType: "FunctionDeclaration",
    nodeText: "function f(",
    stmtText: "export function f(",
  },
  {
    form: "function-value",
    source: `export const g = () => 2;`,
    name: "g",
    nodeType: "ArrowFunctionExpression",
    nodeText: "() => 2",
    stmtText: "export const g =",
  },
  {
    form: "default-function",
    source: `export default function (): number { return 1; }`,
    name: "default",
    nodeType: "FunctionDeclaration",
    nodeText: "function ()",
    stmtText: "export default function",
  },
  {
    form: "cjs-function",
    source: `module.exports.slot = function () { return 1; };`,
    name: "slot",
    nodeType: "FunctionExpression",
    nodeText: "function ()",
    stmtText: "module.exports.slot =",
  },
  {
    form: "cjs-slot",
    // 右值解析不到模块级可调用声明（普通值绑定）⇒ 别名槽保持引用形态；
    // 可调用别名（`function boom() {}; exports.greet = boom`）按声明形态
    // `function` 登记，不再是 cjs-slot。
    source: `const n = 1;
exports.num = n;`,
    name: "num",
    nodeType: "Identifier",
    nodeText: "n;",
    stmtText: "exports.num =",
  },
  {
    form: "class",
    source: `export class C { m() { return 1; } }`,
    name: "C",
    nodeType: "ClassDeclaration",
    nodeText: "class C {",
    stmtText: "export class C {",
  },
  {
    form: "class-method",
    source: `export class C { m() { return 1; } }`,
    name: "C.m",
    nodeType: "ClassMethod",
    nodeText: "m() {",
    stmtText: "export class C {",
  },
  {
    form: "class-value",
    source: `export default class { m() { return 1; } }`,
    name: "default",
    nodeType: "ClassDeclaration",
    nodeText: "class {",
    stmtText: "export default class {",
  },
  {
    form: "class-value-method",
    source: `export default class { m() { return 1; } }`,
    name: "default.m",
    nodeType: "ClassMethod",
    nodeText: "m() {",
    stmtText: "export default class {",
  },
  {
    form: "object-member",
    source: `export const api = { m() { return 1; } };`,
    name: "m",
    nodeType: "ObjectMethod",
    nodeText: "m() {",
    stmtText: "export const api =",
  },
  {
    form: "object-member-indirect",
    source: `const local = { m() { return 1; } };
export { local };`,
    name: "m",
    nodeType: "ObjectMethod",
    nodeText: "m() {",
    stmtText: "const local =",
  },
  {
    form: "object-member-collision",
    source: `const handle = 1;
export const api = { handle() {} };`,
    name: "handle",
    nodeType: "ObjectMethod",
    nodeText: "handle() {}",
    stmtText: "export const api =",
  },
  {
    form: "destructured",
    source: `export const { a } = { a: () => 1 };`,
    name: "a",
    nodeType: "ArrowFunctionExpression",
    nodeText: "() => 1",
    stmtText: "export const { a } =",
  },
];

function indexOf(source: string) {
  return buildSemanticIndex(parseSource(source));
}

/** AST 节点的源码 offset（出现位 / 声明节点都带区间）。 */
function startOf(node: unknown): number {
  return (node as { start: number }).start;
}

/** `src` 里第 `nth` 个 `needle` 的 offset（nth 从 0 起；找不到即夹具写错）。 */
function posOf(src: string, needle: string, nth = 0): number {
  let at = -1;
  for (let k = 0; k <= nth; k++) at = src.indexOf(needle, at + 1);
  if (at < 0) throw new Error(`fixture 缺少 ${needle}`);
  return at;
}

describe("语义索引入口表", () => {
  it.each(FIXTURES)("$id 登记入口与导出槽", (f) => {
    const idx = indexOf(f.source);
    for (const e of f.entries) {
      expect(idx.entries, `${f.id} 应登记入口 ${e}，实际 ${idx.entries.join(",")}`).toContain(e);
    }
    for (const s of f.slots ?? []) {
      expect([...idx.exportSlots.keys()], `${f.id} 应登记导出槽 ${s}`).toContain(s);
    }
  });

  it("entries 是 entryInfos 的名字投影，名字唯一", () => {
    const idx = indexOf(FIXTURES.find((f) => f.id === "BUG-023a")!.source);
    expect(idx.entries).toEqual(idx.entryInfos.map((e) => e.name));
    expect(new Set(idx.entryInfos.map((e) => e.name)).size).toBe(idx.entryInfos.length);
  });

  it("每个入口形态都有夹具产出，形态联合没有未列出的成员", () => {
    const pinned = new Set(FORM_PINS.map((p) => p.form));
    expect([...pinned].sort()).toEqual([...ALL_ENTRY_FORMS].sort());
    expect(noUnlistedForm).toBe(true);
  });

  it.each(FORM_PINS)("$form：$name 的形态 / 值节点 / 顶层语句", (pin) => {
    const file = parseSource(pin.source);
    const info: EntryInfo | undefined = buildSemanticIndex(file).entryInfos.find(
      (e) => e.name === pin.name,
    );
    expect(info, `应登记入口 ${pin.name}`).toBeDefined();
    expect(info!.form).toBe(pin.form);
    expect(info!.node.type).toBe(pin.nodeType);
    expect(info!.node.start).toBe(pin.source.indexOf(pin.nodeText));
    // stmt 是 Program.body 的直接子节点，且定位在承载该入口的那条语句上
    expect(file.program.body).toContain(info!.stmt);
    expect(info!.stmt.start).toBe(pin.source.indexOf(pin.stmtText));
  });

  it("继承方法的入口挂在导出子类所在语句上", () => {
    const src = `class Base { base() { return 1; } }
export class D extends Base {}`;
    const file = parseSource(src);
    const infos = buildSemanticIndex(file).entryInfos;
    expect(infos.map((e) => `${e.name}:${e.form}`)).toEqual([
      "D:class",
      "D.base:class-method",
    ]);
    const base = infos.find((e) => e.name === "D.base")!;
    expect(base.node.type).toBe("ClassMethod");
    expect(base.node.start).toBe(src.indexOf("base() {"));
    expect(base.stmt.start).toBe(src.indexOf("export class D"));
  });

  it.each([
    ["具名导出的类", `export class A { v(): number { return 1; } }
export class B extends A {}`],
    ["默认导出的类", `export default class A { v(): number { return 1; } }
export class B extends A {}`],
    ["导出的类表达式绑定", `export const A = class { v(): number { return 1; } };
export class B extends A {}`],
  ] as const)("导出的基类也解析为超类（%s）：继承方法按子类名登记", (_label, src) => {
    const infos = indexOf(src).entryInfos;
    expect(infos.filter((e) => e.form === "class-method").map((e) => e.name)).toEqual(["A.v", "B.v"]);
    expect(infos.find((e) => e.name === "B.v")!.node.start).toBe(src.indexOf("v(): number"));
  });

  it.each([
    ["出口槽是链首", `module.exports = internals.clone = function (obj) { return obj; }`],
    ["出口槽是链内环", `obj.m = module.exports = function (w) { return w; }`],
  ] as const)("赋值链的出口槽拿到链的值（%s）：函数值按直挂形态登记", (_label, src) => {
    const infos = indexOf(src).entryInfos;
    expect(infos.map((e) => `${e.name}:${e.form}`)).toEqual(["default:cjs-function"]);
    expect(infos[0]!.node.type).toBe("FunctionExpression");
    expect(infos[0]!.exported).toBe(true);
  });

  it("赋值链的多个出口槽各按槽名登记；链上不是出口槽的目标不登记", () => {
    const slots = indexOf(`exports.a = exports.b = function (v) { return v; };`).entryInfos;
    expect(slots.map((e) => `${e.name}:${e.form}`)).toEqual(["a:cjs-function", "b:cjs-function"]);
    expect(indexOf(`stub.returns = function () {};\nx = function () {};`).entries).toEqual([]);
  });

  it("赋值链出口槽上的对象：成员进入口表与 CJS 对象成员表", () => {
    const idx = indexOf(`module.exports = internals.api = { m() { return 1; } };`);
    expect(idx.entryInfos.map((e) => `${e.name}:${e.form}`)).toEqual(["m:object-member"]);
    expect(idx.cjsObjectExportMembers).toEqual(["m"]);
  });

  it.each([
    ["static 在前", `export class C {
  static bind(): number { return 1; }
  bind(): number { return 2; }
}`],
    ["实例在前", `export class C {
  bind(): number { return 2; }
  static bind(): number { return 1; }
}`],
  ] as const)("同名静态 / 实例方法并存（%s）：入口值节点取实例方法", (_label, src) => {
    const infos = indexOf(src).entryInfos;
    expect(infos.map((e) => `${e.name}:${e.form}`)).toEqual(["C:class", "C.bind:class-method"]);
    const info = infos.find((e) => e.name === "C.bind")!;
    expect(info.node.type).toBe("ClassMethod");
    expect(info.node.start).toBe(src.indexOf("bind(): number { return 2; }"));
  });

  it("同名再登记不重复、不换位", () => {
    const src = `export function f(): number { return 1; }
function f2() { return f(); }
export { f as g };`;
    expect(indexOf(src).entries).toEqual(["f", "f2"]);
  });

  it.each([
    ["未导出的函数声明", `function f() {}`, "f", false],
    ["未导出的函数值绑定", `const f = () => 1;`, "f", false],
    ["随声明导出的函数值绑定", `export const f = () => 1;`, "f", true],
    ["未导出的解构绑定", `const { a } = { a: () => 1 };`, "a", false],
    ["随声明导出的解构绑定", `export const { a } = { a: () => 1 };`, "a", true],
    ["说明符导出取本地名", `function f() {}\nexport { f as g };`, "f", true],
    ["默认导出取本地名", `function f() {}\nexport default f;`, "f", true],
    ["CJS 出口槽的键到达边界，被引用的本地函数没有", `function boom() {}\nexports.greet = boom;`, "greet", true],
    ["别名槽不把被引用的本地函数带过边界", `function boom() {}\nexports.greet = boom;`, "boom", false],
    ["`module.exports = f` 导出本地名（赋值在声明之后）", `function f() {}\nmodule.exports = f;`, "f", true],
    ["`module.exports = f` 导出本地名（赋值在声明之前）", `module.exports = f;\nfunction f() {}`, "f", true],
    ["匿名默认导出函数", `export default function () {}`, "default", true],
    ["CJS 函数槽", `exports.slot = function () {};`, "slot", true],
    [
      "匿名默认导出对象旁边的私有 `_default` 没有过边界（槽表不设占位名）",
      `function _default() { return 1; }\nexport default { a: 1 };`,
      "_default",
      false,
    ],
    ["`export default _default` 源码字面导出本地名 `_default`", `function _default() {}\nexport default _default;`, "_default", true],
  ] as const)("导出事实：%s ⇒ %s 的 exported = %s", (_label, src, name, exported) => {
    const info = indexOf(src).entryInfos.find((e) => e.name === name);
    expect(info, `应登记入口 ${name}`).toBeDefined();
    expect(info!.exported).toBe(exported);
  });

  it("槽赋值的引用节点让位给同名函数声明：形态 / 值节点 / 语句取声明侧", () => {
    const src = `exports.x = x;
function x() {}`;
    const infos = indexOf(src).entryInfos;
    expect(infos).toHaveLength(1);
    expect(infos[0]!.form).toBe("function");
    expect(infos[0]!.node.type).toBe("FunctionDeclaration");
    expect(infos[0]!.stmt.type).toBe("FunctionDeclaration");
    expect(infos[0]!.exported).toBe(true);
  });

  it("匿名默认导出类的继承方法也是导出入口", () => {
    const src = `class B { bm() { return 1; } }
export default class extends B { m() { return 1; } }`;
    expect(indexOf(src).entryInfos.map((e) => `${e.name}:${e.form}`)).toEqual([
      "default:class-value",
      "default.m:class-value-method",
      "default.bm:class-value-method",
    ]);
  });

  it("解构绑定的入口名是绑定名，不是属性键；嵌套 / 默认值 / rest 各按其对齐的值", () => {
    const src = `export const { a, b: bb } = { a: () => 1, b: function () {} };
const { m: { deep }, rest: [h], ...others } = { m: { deep: () => 1 }, rest: [function () {}] };
const { d = () => 0 } = { n: 1 };
const { s = () => 0 } = { s: () => 9 };
const { length } = function () {};`;
    const infos = indexOf(src).entryInfos;
    expect(infos.map((e) => `${e.name}:${e.form}:${e.exported}`)).toEqual([
      "a:destructured:true",
      "bb:destructured:true",
      "deep:destructured:false",
      "h:destructured:false",
      "d:destructured:false",
      "s:destructured:false",
    ]);
    expect(infos.find((e) => e.name === "bb")!.node.type).toBe("FunctionExpression");
    // 模式默认值只在初始化式对应位置缺失时才是绑定值
    expect(infos.find((e) => e.name === "s")!.node.start).toBe(src.indexOf("() => 9"));
  });

  it.each([
    ["模板字面量键", `export const o = { [\`tpl\`]() {} };`, "tpl"],
    ["绑定到字面量常量的计算键", `const k = "computed";\nexport const o = { [k]() {} };`, "computed"],
  ] as const)("成员键的写法不进形态：%s 成员按成员登记", (_label, src, name) => {
    const infos = indexOf(src).entryInfos;
    expect(infos.map((e) => `${e.name}:${e.form}`)).toEqual([`${name}:object-member`]);
    expect(infos[0]!.exported).toBe(true);
  });

  it("cjsObjectExportMembers：`module.exports = {…}` 的可调用成员键（CJS 对象导出的入口名）", () => {
    const src = `const k = "computed";
module.exports = { m() {}, f: function () {}, g: () => 1, n: 1, get acc() {}, "s": function () {},
  [\`tpl\`]() {}, [k]: function (x) { return x * 2; }, [k + "x"]() {}, ["str"]: () => 8, 7() {} };
exports.slot = function () {};
module.exports.greet = boom;`;
    expect([...indexOf(src).cjsObjectExportMembers].sort()).toEqual([
      "7", "acc", "computed", "f", "g", "m", "s", "str", "tpl",
    ]);
  });

  it("namespace 体不是模块顶层：其内部声明不进入口表", () => {
    const src = `export namespace N {
  export function f(): number { return 1; }
  export const v = (): number => 2;
  export class K { m(): number { return 1; } }
  export const o = { m(): number { return 1; } };
}
export function g(): number { return N.f(); }`;
    expect(indexOf(src).entries).toEqual(["g"]);
  });

  it("函数体内的声明不是模块顶层入口", () => {
    const src = `export function f(): number {
  function g() { return 1; }
  const h = () => 2;
  return g() + h();
}`;
    expect(indexOf(src).entries).toEqual(["f"]);
  });

  it("块内 var 的模块级绑定与顶层 var 同一条入口规则（函数值 / 类 / 继承 / 对象 / 解构；形态与导出事实逐项相同）", () => {
    const faceOf = (src: string) =>
      indexOf(src).entryInfos.map((e) => `${e.name}:${e.form}:${e.node.type}:${e.exported}`);
    const body = `constructor(z: number) {} m(_p) { return _p.x; }`;
    const twins: ReadonlyArray<readonly [string, string]> = [
      [`var f = function (a) { return a; };\nexport { f };`,
       `if (true) { var f = function (a) { return a; }; }\nexport { f };`],
      [`var f = (a) => a;\nexport default f;`,
       `if (true) { var f = (a) => a; }\nexport default f;`],
      [`var f = function (a) { return a; };\nmodule.exports = { f };`,
       `if (true) { var f = function (a) { return a; }; }\nmodule.exports = { f };`],
      [`var K = class { ${body} };\nexport { K };`,
       `if (true) { var K = class { ${body} }; }\nexport { K };`],
      [`class B { b() { return 2; } }\nvar K = class extends B { c() { return 1; } };\nexport { K };`,
       `class B { b() { return 2; } }\nif (true) { var K = class extends B { c() { return 1; } }; }\nexport { K };`],
      [`var o = { m() { return 1; } };\nexport { o };`,
       `if (true) { var o = { m() { return 1; } }; }\nexport { o };`],
      [`var { m } = { m() { return 1; } };\nexport { m };`,
       `if (true) { var { m } = { m() { return 1; } }; }\nexport { m };`],
    ];
    for (const [top, nested] of twins) expect(faceOf(nested)).toEqual(faceOf(top));
    // 形态本身也钉住：块内 var 类的实例方法与顶层同类固定为 class-method
    // （class-value-method 只属于匿名 / 按值到达边界的类，不随块嵌套改变）。
    expect(faceOf(`if (true) { var K = class { ${body} }; }\nexport { K };`)).toEqual([
      "K:class-value:ClassExpression:true",
      "K.m:class-method:ClassMethod:true",
    ]);
    expect(faceOf(`if (true) { var f = function (a) { return a; }; }\nexport { f };`)).toEqual([
      "f:function-value:FunctionExpression:true",
    ]);
  });

  it("块内 var 的负控制：let / const 不提升出块；函数体 / namespace 体里的 var 不是模块级绑定", () => {
    const entriesOf = (src: string) => indexOf(src).entries;
    expect(entriesOf(`if (true) { let f = function (a) { return a; }; }`)).toEqual([]);
    expect(entriesOf(`if (true) { const K = class { m() { return 1; } }; }`)).toEqual([]);
    expect(entriesOf(`export function w() { if (true) { var f = () => 1; } return f; }`)).toEqual(["w"]);
    expect(
      entriesOf(`export namespace N { export var f = () => 1; }\nexport function keep() { return 1; }`),
    ).toEqual(["keep"]);
  });

  it("default / 别名导出的本地对象也登记 const 计算键成员（与随声明导出 / CJS 同一条定名口径）", () => {
    for (const [src, stmt] of [
      [`const k = "computed";\nexport default { [k]() {} };`, "ExportDefaultDeclaration"],
      [`const k = "computed";\nconst o = { [k]() {} };\nexport { o };`, "VariableDeclaration"],
    ] as const) {
      const infos = indexOf(src).entryInfos;
      expect(infos.map((e) => `${e.name}:${e.form}:${e.exported}`)).toEqual([
        "computed:object-member-indirect:true",
      ]);
      expect(infos[0]!.stmt.type).toBe(stmt);
    }
  });

  it("unnamedExportMembers：导出可达对象上键不能静态定名的可调用成员逐个记（所属槽名 + 键节点）；字面量 / const 计算键 / 模板键成员是入口，不记", () => {
    const src = `const k = process.env.X;
const base = { [k]: function (n) { return n + 1; } };
module.exports = { ...base, [k + "x"]: (n) => n, m() {}, n: 1, get [k]() { return 1; },
  ["lit"]: function () {}, [\`tpl\`]() {} };
const key = "c";
module.exports = { ...base, [key]: function () {}, [k]: function () {} };`;
    const idx = indexOf(src);
    // 同一个对象字面量写两遍：第一遍证明模板键 / 字面量键是入口，第二遍证明 const
    // 计算键是入口——三者在 unnamedExportMembers 里都不出现
    const describe = (u: (typeof idx.unnamedExportMembers)[number]) => [
      u.owner,
      src.slice(startOf(u.keyNode), (u.keyNode as { end: number }).end),
      (u.node as { type: string }).type,
    ];
    expect(idx.unnamedExportMembers.map(describe)).toEqual([
      ["default", "k", "ObjectProperty"],
      ["default", 'k + "x"', "ObjectProperty"],
      ["default", "k", "ObjectMethod"],
      ["default", "k", "ObjectProperty"],
      ["default", "k", "ObjectProperty"],
    ]);
    // 键节点就是成员自己的 key
    const first = idx.unnamedExportMembers[0]!;
    expect(startOf(first.keyNode)).toBe(posOf(src, "[k]") + 1);
    expect((first.node as { key: { start: number } }).key.start).toBe(startOf(first.keyNode));
    // 入口表只有能定名的成员（base 的 k 成员经 spread 进了导出对象但没有入口名）
    expect(idx.entries).toEqual(["m", "lit", "tpl", "c"]);
    // 负控制：全部能定名 ⇒ 没有无名导出成员
    expect(indexOf(`const k = "a";\nmodule.exports = { [k]: fn, m() {}, [\`tpl\`]() {} };`).unnamedExportMembers)
      .toEqual([]);
  });

  it("unnamedExportMembers：所属槽名 = 对象 / 类到达模块边界的名字（default / 导出名 / 别名 / exports.foo）；类方法、`exports[k] = fn` 同一条规则", () => {
    const src = `const k = process.env.X;
export const api = { [k]: function () {} };
const local = { [k]: function () {} };
export { local as thing };
exports.foo = { [k]: function () {} };
exports[k] = function () {};
module.exports[k] = function () {};
export class C { [k](x) { return x; } m() { return 1; } }
export default class { [k]() {} }
class Inner { [k]() {} }
if (process.env.X) module.exports = { [k]: function () {} };`;
    const idx = indexOf(src);
    // 登记序 = pass 2 的序（类先于对象）；这里按源码序断言（顺序不是契约）
    const bySource = [...idx.unnamedExportMembers].sort(
      (a, b) => startOf(a.keyNode) - startOf(b.keyNode),
    );
    expect(bySource.map((u) => [u.owner, (u.node as { type: string }).type])).toEqual([
      ["api", "ObjectProperty"],
      ["thing", "ObjectProperty"],
      ["exports.foo", "ObjectProperty"],
      ["exports", "FunctionExpression"],
      ["module.exports", "FunctionExpression"],
      ["C", "ClassMethod"],
      ["default", "ClassMethod"],
      ["default", "ObjectProperty"],
    ]);
  });

  it("unnamedExportMembers：动态键 getter 是入口口径（无名也报）；setter / 非函数成员 / 未导出对象 / namespace 体内 / 类字段不记", () => {
    const src = `const k = process.env.X;
module.exports = { [k]: 42, get [k]() { return 1; }, set [k](v) {}, m() {} };
const hidden = { [k]: function () {} };
export class C { [k] = function () {}; static [k] = () => 1; m() {} }
export namespace N { export const o = { [k]: function () {} }; export class K { [k]() {} } }`;
    expect(indexOf(src).unnamedExportMembers.map((u) => [u.owner, u.node.type])).toEqual([
      ["default", "ObjectMethod"],
    ]);
    // 类字段不是入口口径（即便静态键 + 函数值也不登记）⇒ 动态键的类字段同样不记
    expect(indexOf(`export class C { f = function () {}; }`).entries).toEqual(["C"]);
  });

  it("类方法的计算键 `[Symbol.X]`（well-known symbol）按引擎槽键投影 `@@X` 定名：实例 / 静态 / 继承方法都是入口（不是无名导出成员）；对象成员按裸键登记，符号键仍不定名；名单外的 `Symbol.xxx` 与别的写法也不定名", () => {
    const src = `export class Bag {
  [Symbol.iterator]() { return 1; }
  static [Symbol.hasInstance](x) { return false; }
  m() {}
  [Symbol.nope]() {}
  [Symbol["iterator"]]() {}
}
class Base { [Symbol.asyncIterator]() {} }
export class Sub extends Base {}
export const api = { [Symbol.iterator]() {}, size() {} };`;
    const idx = indexOf(src);
    expect(idx.entries).toEqual([
      "Bag", "Sub", "Bag.m", "size", "Bag.@@iterator", "Bag.@@hasInstance", "Sub.@@asyncIterator",
    ]);
    expect(idx.entryInfos.filter((e) => e.name.includes("@@")).map((e) => `${e.name}:${e.form}:${e.exported}`))
      .toEqual([
        "Bag.@@iterator:class-method:true",
        "Bag.@@hasInstance:class-method:true",
        "Sub.@@asyncIterator:class-method:true",
      ]);
    // 入口节点是方法自己的节点（继承方法的节点在基类上）
    const iter = idx.entryInfos.find((e) => e.name === "Bag.@@iterator")!;
    expect(src.slice(startOf(iter.node)).startsWith("[Symbol.iterator]()")).toBe(true);
    // 对象成员按**裸键名**登记：`@@iterator` 会与导出槽 / 别的对象的同类方法撞名
    // ⇒ 不定名（仍是无名导出成员，照旧上屏）。名单外的 `Symbol.xxx`（用户符号 /
    // 不存在的属性）与带计算属性访问的写法同理。
    const keyText = (u: (typeof idx.unnamedExportMembers)[number], text: string) =>
      text.slice(startOf(u.keyNode), (u.keyNode as { end: number }).end);
    expect(idx.unnamedExportMembers.map((u) => [u.owner, keyText(u, src)])).toEqual([
      ["Bag", "Symbol.nope"],
      ["Bag", 'Symbol["iterator"]'],
      ["api", "Symbol.iterator"],
    ]);
    const cjs = `module.exports = { [Symbol.iterator]() {}, size() {} };`;
    const cjsIdx = indexOf(cjs);
    expect(cjsIdx.entries).toEqual(["size"]);
    expect(cjsIdx.unnamedExportMembers.map((u) => [u.owner, keyText(u, cjs)])).toEqual([
      ["default", "Symbol.iterator"],
    ]);
    expect([...cjsIdx.exportSlotInfos.keys()]).toEqual(["size"]);
    // `[Symbol.iterator]` 作为类字段不是入口；同键的 getter 是（与其余键同规则：按
    // 引擎槽键投影 `@@iterator`），setter 不是。
    expect(indexOf(`export class C { [Symbol.iterator] = 1; get [Symbol.iterator]() { return 1; } }`).entries)
      .toEqual(["C", "C.@@iterator"]);
    expect(indexOf(`export class C { [Symbol.iterator] = 1; set [Symbol.iterator](v) {} }`).entries)
      .toEqual(["C"]);
  });

  it("well-known symbol 方法键补齐 ES2025 / decorators：dispose / asyncDispose / metadata 同样按 `@@X` 投影定名", () => {
    const src = `export class Res {
  [Symbol.dispose]() { return 1; }
  [Symbol.asyncDispose]() { return 2; }
  [Symbol.metadata]() { return 3; }
}`;
    const idx = indexOf(src);
    expect(idx.entries).toEqual([
      "Res", "Res.@@dispose", "Res.@@asyncDispose", "Res.@@metadata",
    ]);
    expect(idx.entryInfos.filter((e) => e.name.includes("@@")).map((e) => `${e.name}:${e.form}`))
      .toEqual([
        "Res.@@dispose:class-method",
        "Res.@@asyncDispose:class-method",
        "Res.@@metadata:class-method",
      ]);
  });

  it("无体 overload 声明（类型层语句）在索引之前已被剥除：实现函数 / 实现方法是入口节点，声明不成为入口；导出事实来自实现自己的 export（TS2383：重载签名与实现同导出性）", () => {
    const src = `export function pick(x: string): number;
export function pick(x: number): string;
export function pick(x: any) { return x; }
export class C {
  m(x: string): number;
  m(x: number): string;
  m(x: any) { return x; }
  static s(x: string): number;
  static s(x: any) { return x.length; }
}
export { C as K };`;
    const idx = indexOf(src);
    const pick = idx.entryInfos.find((e) => e.name === "pick")!;
    expect(pick).toMatchObject({ form: "function", exported: true });
    expect((pick.node as { type: string; body?: unknown }).type).toBe("FunctionDeclaration");
    expect((pick.node as { body?: unknown }).body).toBeDefined();
    expect([...idx.exportSlotInfos.keys()]).toEqual(["pick", "C", "K"]);
    for (const name of ["C.m", "C.s"]) {
      const m = idx.entryInfos.find((e) => e.name === name)!;
      expect(m, name).toMatchObject({ exported: true });
      expect((m.node as { type: string; body?: unknown }).type).toBe("ClassMethod");
      expect((m.node as { body?: unknown }).body).toBeDefined();
    }
    // 声明不成为入口：入口表里没有重载签名的任何痕迹
    expect(idx.entryInfos.filter((e) => e.name.startsWith("pick") || e.name.startsWith("C."))).toEqual([
      expect.objectContaining({ name: "pick" }), expect.objectContaining({ name: "C.m" }),
      expect.objectContaining({ name: "C.s" }),
    ]);
  });
});

describe("语义索引绑定事实", () => {
  it("imports / declarations 暴露声明事实（LSP 单点）", () => {
    const idx = indexOf(`import def, { a as b } from "./m.js";
import * as ns from "./n.js";
export function f() { return b; }`);
    expect(idx.imports.get("b")).toMatchObject({
      source: "./m.js",
      importedName: "a",
      kind: "named",
    });
    expect(idx.imports.get("def")).toMatchObject({
      importedName: "default",
      kind: "default",
    });
    expect(idx.imports.get("ns")).toMatchObject({
      importedName: "*",
      kind: "namespace",
    });
    const fId = [...idx.symbols.values()].find((s) => s.name === "f")?.id;
    expect(fId).toBeDefined();
    expect(idx.declarations.get(fId!)).toBeDefined();
  });

  it("declarationInits：VariableDeclarator 的绑定映射到声明符（declarations 仍是绑定目标标识符）；解构共享同一声明符；非声明符绑定不在表里", () => {
    const src = `const f = () => 1;
let g = 2, { a, b } = obj;
var v = class {};
function h() {}
for (const i = 0; i < 1; i++) {}
`;
    const idx = indexOf(src);
    const idOf = (name: string) =>
      [...idx.symbols.values()].find((s) => s.name === name)!.id;
    const declaratorOf = (name: string) => {
      const d = idx.declarationInits.get(idOf(name));
      expect(d?.type, name).toBe("VariableDeclarator");
      return d as unknown as { init?: { type: string } | null };
    };
    expect(declaratorOf("f").init?.type).toBe("ArrowFunctionExpression");
    expect(declaratorOf("g").init?.type).toBe("NumericLiteral");
    // 同一个声明符的两个解构绑定映射到同一节点
    const da = idx.declarationInits.get(idOf("a"));
    const db = idx.declarationInits.get(idOf("b"));
    expect(da).toBe(db);
    expect(da?.type).toBe("VariableDeclarator");
    // var 的类表达式初值可判
    expect(declaratorOf("v").init?.type).toBe("ClassExpression");
    // 循环头的声明符同样是 VariableDeclarator
    expect(idx.declarationInits.get(idOf("i"))?.type).toBe("VariableDeclarator");
    // declarations 的形态不变：绑定目标标识符，不是声明符
    expect(idx.declarations.get(idOf("f"))?.type).toBe("Identifier");
    // 非 VariableDeclarator 的绑定不在表里
    expect(idx.declarationInits.has(idOf("h"))).toBe(false);
  });

  it("topLevelBindingDecls：顶层值声明按源码序（导出包装 / 解构各带形态），排除块内 / 提升 / import / 类型声明", () => {
    const src = `import { imp } from "./m.js";
interface I { x: number }
type T = number;
function fn() {}
var v = 1, w = 2;
let l = 3;
const c = 4;
class K {}
export function ef() {}
export const ec = 5, ec2 = 6;
export class EK {}
export default function defFn() {}
const { d1, d2: dd } = obj;
const [a1] = arr;
if (cond) { var bv = 1; function bf() {} }
for (let fi = 0; fi < 1; fi++) {}
`;
    for (const file of [
      parseSource(src),
      parseSource(src, { keepTs: true, shared: true }),
    ]) {
      const idx = buildSemanticIndex(file);
      expect(idx.topLevelBindingDecls.map((d) => `${d.name}:${d.kind}:${d.form}`)).toEqual([
        "fn:function:name",
        "v:var:name",
        "w:var:name",
        "l:let:name",
        "c:const:name",
        "K:class:name",
        "ef:function:name",
        "ec:const:name",
        "ec2:const:name",
        "EK:class:name",
        "defFn:function:name",
        "d1:const:shorthand",
        "dd:const:pattern",
        "a1:const:pattern",
      ]);
      expect(idx.topLevelBindingDecls.map((d) => d.declaration.type)).toEqual([
        "FunctionDeclaration",
        "VariableDeclarator",
        "VariableDeclarator",
        "VariableDeclarator",
        "VariableDeclarator",
        "ClassDeclaration",
        "FunctionDeclaration",
        "VariableDeclarator",
        "VariableDeclarator",
        "ClassDeclaration",
        "FunctionDeclaration",
        "VariableDeclarator",
        "VariableDeclarator",
        "VariableDeclarator",
      ]);
      expect(idx.topLevelBindingDecls.find((d) => d.name === "defFn")!.statement.type)
        .toBe("ExportDefaultDeclaration");
      expect(idx.topLevelBindingDecls.find((d) => d.name === "ec")!.statement.type)
        .toBe("ExportNamedDeclaration");
      // 每个符号身份 / 绑定节点 / 定位节点都指向同一份索引事实
      for (const d of idx.topLevelBindingDecls) {
        expect(idx.symbols.get(d.symbolId)?.name).toBe(d.name);
        expect(idx.declarations.get(d.symbolId)).toBe(d.node);
        expect(d.node.type).toBe("Identifier");
      }
    }
    // TS enum：keepTs 树上是类型/运行时声明节点（TSEnumDeclaration，不在值声明表里）；
    // 剥除树把运行时 enum 合成为顶层 var 声明 ⇒ 按顶层值声明登记（与旧走查同口径）。
    expect(buildSemanticIndex(parseSource("enum E { A }\nfunction fn() {}", { keepTs: true, shared: true }))
      .topLevelBindingDecls.map((d) => d.name)).toEqual(["fn"]);
    expect(buildSemanticIndex(parseSource("enum E { A }\nfunction fn() {}"))
      .topLevelBindingDecls.map((d) => d.name)).toEqual(["E", "fn"]);
  });

  it("memberAccesses：非计算成员属性逐个记（含调用接收者），带接收者 / 名字 / 作用域；计算成员不记", () => {
    const src = `const o = { a: 1 };
o.top;
function f(x) {
  o.a;
  o.b();
  o?.f;
  o["e"];
  x.d;
  this.g;
}
`;
    const idx = indexOf(src);
    const shape = idx.memberAccesses.map((m) => ({
      name: m.name,
      objectName: m.objectName,
      optional: m.optional,
      objectType: m.object?.type,
    }));
    expect(shape).toEqual([
      { name: "top", objectName: "o", optional: false, objectType: "Identifier" },
      { name: "a", objectName: "o", optional: false, objectType: "Identifier" },
      { name: "b", objectName: "o", optional: false, objectType: "Identifier" },
      { name: "f", objectName: "o", optional: true, objectType: "Identifier" },
      { name: "d", objectName: "x", optional: false, objectType: "Identifier" },
      { name: "g", objectName: undefined, optional: false, objectType: "ThisExpression" },
    ]);
    // 属性节点就是那个标识符（编辑位）
    const a = idx.memberAccesses.find((m) => m.name === "a")!;
    expect(a.property.type).toBe("Identifier");
    expect(a.property.start).toBe(src.indexOf("o.a") + 2);
    // 作用域：模块顶层的成员访问同属一个作用域，函数体内的另属一个
    const topUid = idx.memberAccesses[0]!.scopeUid;
    const fnUid = idx.memberAccesses.find((m) => m.name === "a")!.scopeUid;
    expect(fnUid).not.toBe(topUid);
    for (const name of ["b", "f", "d", "g"]) {
      expect(idx.memberAccesses.find((m) => m.name === name)!.scopeUid, name).toBe(fnUid);
    }
  });

  it("ownerFacts：类（含局部类）与命名对象字面量的成员键 / static / 方法身份；计算键 / 简写 / 非标识符键不进表", () => {
    const src = `class K {
  m() {}
  static s() {}
  field = 1;
  get g() { return 1; }
  [c]() {}
  "quoted"() {}
}
const helper = {
  m() {},
  data: 1,
  fn: () => 1,
  named: helperFn,
  shorthand,
};
const shorthand = 1;
function helperFn() {}
class Local {
  run() {}
}
function outer() {
  class Nested { mm() {} }
  return { om() {} };
}
`;
    const idx = indexOf(src);
    const keys = [...idx.ownerFacts.keys()].sort();
    expect(keys).toEqual(["class:K", "class:Local", "class:Nested", "object:helper"]);
    const membersOf = (key: string) =>
      idx.ownerFacts.get(key)!.members.map((m) => ({
        name: m.name,
        keyType: m.key.type,
        isStatic: m.isStatic,
        isMethod: m.isMethod,
      }));
    expect(membersOf("class:K")).toEqual([
      { name: "m", keyType: "Identifier", isStatic: false, isMethod: true },
      { name: "s", keyType: "Identifier", isStatic: true, isMethod: true },
      { name: "field", keyType: "Identifier", isStatic: false, isMethod: false },
      { name: "g", keyType: "Identifier", isStatic: false, isMethod: true },
    ]);
    // 方法用函数声明初始化也算；简写属性与数据属性不算
    expect(membersOf("object:helper")).toEqual([
      { name: "m", keyType: "Identifier", isStatic: false, isMethod: true },
      { name: "data", keyType: "Identifier", isStatic: false, isMethod: false },
      { name: "fn", keyType: "Identifier", isStatic: false, isMethod: true },
      { name: "named", keyType: "Identifier", isStatic: false, isMethod: true },
    ]);
    // 函数体内的局部类也进表；无名对象字面量（return 里）不进
    expect(membersOf("class:Nested")).toEqual([
      { name: "mm", keyType: "Identifier", isStatic: false, isMethod: true },
    ]);
    // 归属的 kind / name 与键一致，键节点是那个标识符的偏移
    const k = idx.ownerFacts.get("class:K")!;
    expect(k.kind).toBe("class");
    expect(k.name).toBe("K");
    expect(k.members[0]!.key.start).toBe(src.indexOf("m() {}"));
  });

  it("cjsSlotAliases 记录 CJS 本地名 → 槽跳表（成员别名首个匹配 / default 内层名 / default 本地目标）", () => {
    const idx = indexOf(`function boom() {}
function f() {}
exports.a = boom;
exports.b = f;
exports.a = f;
module.exports = function inner() {};
module.exports = target;`);
    expect([...idx.cjsSlotAliases.named]).toEqual([["boom", "a"], ["f", "b"]]);
    expect(idx.cjsSlotAliases.defaultInner).toBe("inner");
    expect(idx.cjsSlotAliases.defaultLocal).toBe("target");
  });

  it("exportSlotInfos 归一默认 / CJS / 再导出（dts 单点）", () => {
    const idx = indexOf(`export default function named() {}
export { x as y } from "./x.js";
exports.foo = function() {};
module.exports = { bar() {} };
export interface I { x: number }`);
    const info = (slot: string) => {
      const e = idx.exportSlotInfos.get(slot);
      return e ? { local: e.local, kind: e.kind } : undefined;
    };
    expect(info("default")).toEqual({ local: "named", kind: "default" });
    expect(info("y")).toEqual({ local: "", kind: "reexport" });
    expect(info("foo")).toEqual({ local: "foo", kind: "cjs" });
    expect(info("bar")).toEqual({ local: "bar", kind: "cjs" });
    expect(info("I")).toBeUndefined();
  });

  it("匿名默认导出的槽没有声明侧本地名（NO_LOCAL）：不设占位名，模块里的 `_default` 绑定不被当成默认导出；`localNamedExports` 只在源码字面 `export default _default` 时带 `_default`", () => {
    for (const src of [
      `export default { a: 1 };`,
      `export default 42;`,
      `function create() { return {}; }\nexport default create();`,
      `export default function () {}`,
      `export default class {}`,
      `function _default() { return 1; }\nexport default { a: 1 };`,
    ]) {
      const e = indexOf(src).exportSlotInfos.get("default");
      expect(e, src).toMatchObject({ local: NO_LOCAL, kind: "default" });
    }
    const names = localNamedExports(`function _default() { return 1; }\nexport default { a: 1 };`);
    expect(names.has("default")).toBe(true);
    expect(names.has("_default")).toBe(false);
    const LITERAL = `function _default() { return 1; }\nexport default _default;`;
    expect(indexOf(LITERAL).exportSlotInfos.get("default")!.local).toBe("_default");
    const literal = localNamedExports(LITERAL);
    expect(literal.has("default")).toBe(true);
    expect(literal.has("_default")).toBe(true);
  });

  it("memberNodes 给出类成员声明节点（dts 类面）", () => {
    const idx = indexOf(`export class C { x = 1; m() {} static s() {} get g() { return 1; } }`);
    const c = [...idx.symbols.values()].find((s) => s.name === "C");
    expect(c).toBeDefined();
    const nodes = idx.memberNodes.get(c!.id);
    expect(nodes).toBeDefined();
    expect([...nodes!.keys()].sort()).toEqual(["g", "m", "s", "x"]);
  });

  it("classBodyNodes / namespaceBodyNodes 提供 dts 面成员节点", () => {
    const idx = indexOf(`export class C { x = 1; m() {} }
export namespace NS { export const q = 1; }`);
    const c = [...idx.symbols.values()].find((s) => s.name === "C");
    expect(c).toBeDefined();
    // 声明节点是 class id，不是类体；按 classBodyNodes 的 owner 断言更直接。
    const classBodies = [...idx.classBodyNodes.values()];
    expect(classBodies.some((nodes) => nodes.length === 2)).toBe(true);
    const nsBodies = [...idx.namespaceBodyNodes.values()];
    expect(nsBodies.some((nodes) => nodes.length === 1)).toBe(true);
  });

  it("classConstructorNodes：显式构造器按类节点 start 可查；默认 / 继承不伪造构造器", () => {
    const src = `class Base {
  constructor(a) { this.a = a; }
}
class DefaultCtor extends Base {
  m() { return 1; }
}
const Expr = class {
  m() {}
  constructor(b) { this.b = b; }
};
export class Exported { static create() {} }`;
    const idx = indexOf(src);
    const ctorOf = (name: string) => {
      const cls = idx.moduleClasses.get(name);
      expect(cls, `缺少类 ${name}`).toBeDefined();
      return idx.classConstructorNodes.get(cls!.start!);
    };
    const baseCtor = ctorOf("Base");
    expect(baseCtor?.type).toBe("ClassMethod");
    expect(src.slice(baseCtor!.start!, baseCtor!.end!)).toContain("constructor(a)");
    // 默认构造器（无显式构造器）/ 继承构造器都不是类体里的节点 ⇒ undefined
    expect(ctorOf("DefaultCtor")).toBeUndefined();
    expect(ctorOf("Expr")?.type).toBe("ClassMethod");
    expect(src.slice(ctorOf("Expr")!.start!, ctorOf("Expr")!.end!)).toContain("constructor(b)");
    expect(ctorOf("Exported")).toBeUndefined();
  });

  it("singleCjsFunctionExport：唯一顶层 module.exports 函数 / 箭头 / 赋值链；多条或非函数为 null", () => {
    const fnNodeOf = (src: string) => {
      const idx = indexOf(src);
      return idx.singleCjsFunctionExport;
    };
    const src = `function helper() { return 0; }
module.exports = function (x) { return x; };
exports.extra = () => 1;`;
    const fn = fnNodeOf(src);
    expect(fn?.type).toBe("FunctionExpression");
    expect(fn?.start).toBe(src.indexOf("function (x)"));

    expect(fnNodeOf(`module.exports = (x) => x + 1;`)?.type).toBe("ArrowFunctionExpression");

    const chainedSrc = `module.exports = exports.foo = function (x) { return x; };`;
    const chained = fnNodeOf(chainedSrc);
    expect(chained?.type).toBe("FunctionExpression");
    expect(chainedSrc.slice(chained!.start!, chained!.end!)).toContain("function (x)");

    const reversedChain = `exports.foo = module.exports = () => 1;`;
    expect(fnNodeOf(reversedChain)?.type).toBe("ArrowFunctionExpression");

    // 零条 / 非 module.exports / 非函数 / 多条匹配
    expect(fnNodeOf(`export function f(x) { return x; }`)).toBeNull();
    expect(fnNodeOf(`exports.foo = function () {};`)).toBeNull();
    expect(fnNodeOf(`module.exports = {};`)).toBeNull();
    expect(fnNodeOf(`module.exports = class {};`)).toBeNull();
    expect(fnNodeOf(`module.exports = 42;`)).toBeNull();
    expect(fnNodeOf(`function f() {}
module.exports = f;`)).toBeNull();
    expect(fnNodeOf(`module.exports = function () {};
module.exports = () => 1;`)).toBeNull();
    // 多条中的非函数不制造歧义
    expect(fnNodeOf(`module.exports = function () {};
module.exports = {};`)?.type).toBe("FunctionExpression");
    // 只在 Program.body 顶层扫描
    expect(fnNodeOf(`if (cond) { module.exports = function () {}; }`)).toBeNull();
  });

  it("稳定键：跨 parse 重建产生同一组 SymbolId", () => {
    const src = `export const x = 1; export function f(y) { return y + x; }`;
    resetParseSourceCache();
    const first = indexOf(src);
    resetParseSourceCache();
    resetSemanticIndexCache();
    const second = indexOf(src);
    expect([...first.symbols.keys()].sort()).toEqual([...second.symbols.keys()].sort());
  });

  it("按身份解析：形参遮蔽模块级 const 时不回落到外层（BUG-003）", () => {
    const src = `const LIMIT = -1;
export function f(LIMIT) { return g(LIMIT); }`;
    const idx = indexOf(src);
    const offset = src.indexOf("g(LIMIT)") + 2;
    const paramId = resolveBindingAt(idx, "LIMIT", offset);
    expect(paramId).toBeDefined();
    expect(idx.symbols.get(paramId!)?.kind).toBe("param");
    const moduleId = [...idx.symbols.values()].find(
      (s) => s.name === "LIMIT" && s.kind === "const",
    )?.id;
    expect(moduleId).toBeDefined();
    expect(paramId).not.toBe(moduleId);
  });

  it("词法区间按 offset 查询，续行仍属模板字面量（BUG-019 判据基础）", () => {
    const src = "export const msg = `first line\nmodObj.`;\nexport const n = 1;";
    const idx = indexOf(src);
    expect(lexicalKindAt(idx, src.indexOf("modObj") + 1)).toBe("template");
  });

  it("调用点：可选链与静态模板键都登记（BUG-032 / BUG-004）", () => {
    const fixture = FIXTURES.find((f) => f.id === "BUG-004/032")!;
    const idx = indexOf(fixture.source);
    expect(idx.calls.filter((c) => c.optional)).toHaveLength(2);
    expect(idx.calls.filter((c) => c.memberKey === "m")).toHaveLength(3);
  });

  it("出现位按作用域链解析：遮蔽时命中最内层声明，全局名不带符号", () => {
    const src = `const top = 1;
function f(a, { b, c: d }) {
  const inner = a + top;
  try { throw inner; } catch (top) { use(top); }
  for (let i = 0; i < 2; i++) use(i);
  { let top = 2; use(top); }
  return b + d;
}`;
    const idx = indexOf(src);
    const occAt = (offset: number) => idx.occurrences.find((o) => startOf(o.node) === offset);
    /** 引用位解析到的绑定的声明位。 */
    const declStartAt = (offset: number): number | undefined => {
      const id = occAt(offset)?.symbolId;
      return id === undefined ? undefined : idx.symbols.get(id)?.declarationStart;
    };
    const scopeAt = (offset: number) => occAt(offset)?.scopeUid;
    for (const o of idx.occurrences) {
      expect(src.slice(startOf(o.node), (o.node as { end: number }).end)).toBe(o.name.replace(/^#/, ""));
    }
    // 函数体里的 top 是模块 const；catch 形参与块内 let 各自遮蔽
    expect(declStartAt(posOf(src, "+ top") + 2)).toBe(posOf(src, "top = 1"));
    expect(declStartAt(posOf(src, "use(top)") + 4)).toBe(posOf(src, "catch (top)") + 7);
    expect(declStartAt(posOf(src, "use(top)", 1) + 4)).toBe(posOf(src, "let top = 2") + 4);
    expect(idx.symbols.get(occAt(posOf(src, "catch (top)") + 7)!.symbolId!)?.kind).toBe("catch");
    // 形参 a、解构 b / d、循环头 i
    expect(declStartAt(posOf(src, "a + top"))).toBe(posOf(src, "f(a") + 2);
    expect(declStartAt(posOf(src, "return b") + 7)).toBe(posOf(src, "{ b,") + 2);
    expect(declStartAt(posOf(src, "+ d;") + 2)).toBe(posOf(src, "c: d") + 3);
    expect(declStartAt(posOf(src, "i < 2"))).toBe(posOf(src, "let i") + 4);
    // 全局名 use：出现位在，但没有符号
    expect(occAt(posOf(src, "use(i)"))?.symbolId).toBeUndefined();
    // 作用域链：catch / 循环头 / 块语句 / 形参模式都是作用域，父是函数 f；
    // 函数体的块语句不另开作用域（体内声明与形参同一作用域）
    const fScope = scopeAt(posOf(src, "inner ="));
    expect(idx.scopes.get(fScope!)!.parentUid).toBe("m");
    expect(idx.scopes.get(scopeAt(posOf(src, "use(top)") + 4)!)!.parentUid).toBe(fScope);
    expect(idx.scopes.get(scopeAt(posOf(src, "i < 2"))!)!.parentUid).toBe(fScope);
    const blockScope = scopeAt(posOf(src, "use(top)", 1) + 4);
    expect(idx.scopes.get(blockScope!)!.parentUid).toBe(fScope);
    expect(idx.scopes.get(scopeAt(posOf(src, "{ b,") + 2)!)!.parentUid).toBe(fScope);
    // 开作用域的块语句只有 try 块与独立块；函数体块、catch 体块不是作用域
    expect(
      [...idx.scopes.values()]
        .filter((s) => s.block.type === "BlockStatement")
        .map((s) => startOf(s.block)),
    ).toEqual([posOf(src, "try {") + 4, posOf(src, "{ let top")]);
  });

  it("声明登记序按声明位的遍历序分配，声明位带形态且不进 refs", () => {
    const src = `import { load as runLoad } from "./m.js";
const { a, b: [c], d = 1, e: { f: g = 2 } } = o;
function f(p, q = 1) { var v; }
class C { #m(x) { return x; } y = 1; }
export { a as aa };`;
    const idx = indexOf(src);
    const ordered = [...idx.symbols.values()]
      .filter((s) => idx.declarationOrder.has(s.id))
      .sort((s, t) => idx.declarationOrder.get(s.id)! - idx.declarationOrder.get(t.id)!)
      .map((s) => `${idx.declarationOrder.get(s.id)}:${s.name}`);
    // 私有方法按「形参在前、私有名在后」编号；属性键 y 不是绑定
    expect(ordered).toEqual([
      "1:runLoad", "2:a", "3:c", "4:d", "5:g",
      "6:f", "7:p", "8:q", "9:v",
      "10:C", "11:x", "12:#m",
    ]);
    // 本地导出说明符与符号共用同一计数
    expect(
      idx.exportSpecifiers.map((s) => `${s.declarationOrder}:${s.local}->${s.exportedName}`),
    ).toEqual(["13:a->aa"]);
    const formOf = (name: string) =>
      idx.occurrences.find((o) => o.binding !== undefined && o.name === name)?.binding;
    // 解构简写（含带默认值的 `{ d = 1 }`）是 shorthand；属性元素（`e: { f: g = 2 }` 的
    // g）是 pattern
    expect([formOf("a"), formOf("c"), formOf("d"), formOf("g")]).toEqual([
      "shorthand", "pattern", "shorthand", "pattern",
    ]);
    expect([formOf("runLoad"), formOf("f"), formOf("p"), formOf("C"), formOf("#m")]).toEqual([
      "name", "name", "name", "name", "name",
    ]);
    // 声明位不进 refs；每个解析到的引用位在 refByOffset 里指向同一个符号
    for (const o of idx.occurrences) {
      const start = startOf(o.node);
      if (o.binding !== undefined) expect(idx.refByOffset.has(start)).toBe(false);
      else expect(idx.refByOffset.get(start)).toBe(o.symbolId);
    }
  });

  it("属性键 / 标签 / 说明符外部名 / import.meta 与 new.target 的子节点不是名字出现位", () => {
    const src = `import { load as runLoad } from "./m.js";
const o = { key: 1, key2, [runLoad]: 3 };
class C { field = 1; accessor acc = 2; m() { return this.field; } }
label: for (const x of o.key) { if (x) break label; }
const where = import.meta.url;
function g() { return new.target; }
runLoad(o.key2, C, g);`;
    const idx = indexOf(src);
    expect(idx.occurrences.map((o) => `${o.name}@${startOf(o.node)}`)).toEqual([
      `runLoad@${posOf(src, "runLoad")}`,
      `o@${posOf(src, "o =")}`,
      `key2@${posOf(src, "key2,")}`,
      `runLoad@${posOf(src, "[runLoad]") + 1}`,
      `C@${posOf(src, "class C") + 6}`,
      `x@${posOf(src, "const x") + 6}`,
      `o@${posOf(src, "of o") + 3}`,
      `x@${posOf(src, "if (x") + 4}`,
      `where@${posOf(src, "where")}`,
      `g@${posOf(src, "g()")}`,
      `runLoad@${posOf(src, "runLoad(o")}`,
      `o@${posOf(src, "o.key2")}`,
      `C@${posOf(src, "C, g")}`,
      `g@${posOf(src, "g);")}`,
    ]);
  });

  it("私有名是类作用域的绑定：用点先于成员声明位也解析到本类的成员，不串类、不串同名模块绑定", () => {
    const src = `class A { m() { return this.#late + this.#meth(); } #late = 1; #meth() {} }
class B { #late = 2; accessor #acc = 3; n() { return this.#late + this.#acc; } }
const late = 0;`;
    const idx = indexOf(src);
    /** `#name` 里标识符（不含 `#`）处的出现位解析到的符号。 */
    const privateSymAt = (needle: string) => {
      const o = idx.occurrences.find((x) => startOf(x.node) === posOf(src, needle) + 1);
      return o === undefined || o.symbolId === undefined ? undefined : idx.symbols.get(o.symbolId);
    };
    /** 类节点自身的作用域（类名是外层作用域的绑定，不在这里）。 */
    const classScopeOf = (name: string) =>
      [...idx.scopes.values()].find(
        (s) => s.block.type === "ClassDeclaration" && startOf(s.block) === posOf(src, `class ${name}`),
      )!.uid;
    const aLate = privateSymAt("#late + this.#meth");
    const bLate = privateSymAt("#late = 2");
    const aMeth = privateSymAt("#meth()");
    expect(aLate).toMatchObject({ name: "#late", kind: "private-property", scopeUid: classScopeOf("A") });
    expect(bLate).toMatchObject({ name: "#late", kind: "private-property", scopeUid: classScopeOf("B") });
    // 声明位在用点之后的成员也能解析；方法与字段各自种类
    expect(privateSymAt("#late = 1")?.id).toBe(aLate?.id);
    expect(aMeth).toMatchObject({ name: "#meth", kind: "private-method", scopeUid: classScopeOf("A") });
    expect(privateSymAt("#late + this.#acc")?.id).toBe(bLate?.id);
    expect(privateSymAt("#acc = 3")).toMatchObject({ name: "#acc", kind: "private-property", scopeUid: classScopeOf("B") });
    // 私有名里的标识符不是模块绑定 late 的出现位 / 引用；私有名按 `#name` 解析
    expect(idx.occurrences.filter((o) => o.name === "late").map((o) => startOf(o.node))).toEqual([
      posOf(src, "late = 0"),
    ]);
    expect(resolveBindingAt(idx, "late", posOf(src, "#late + this.#meth") + 1)).toBeUndefined();
    expect(resolveBindingAt(idx, "#late", posOf(src, "#late + this.#meth") + 1)).toBe(aLate?.id);
  });

  it("出现位带上下文（父类型 / 键、简写属性值位、私有名节点）；绑定表按作用域 → 名字给出全部符号（重复 var 各占一条，synthetic 不是绑定）", () => {
    const src = `import { load } from "./m.js";
let x = 1;
const o = { x, y: x };
x = 2;
function f(a) {
  var v = 1;
  { var v = 2; }
  return a + v;
}
class C {
  #p = 1;
  m() {
    return this.#p;
  }
}
export const shape = { method() {} };`;
    const idx = indexOf(src);
    /** `needle` 处（右移 dx）的出现位。 */
    const at = (needle: string, dx = 0) => {
      const o = idx.occurrences.find((x) => startOf(x.node) === posOf(src, needle) + dx);
      expect(o, `出现位 ${needle}`).toBeDefined();
      return o!;
    };
    // 简写属性 `{ x }` 的值位带 shorthand；`{ y: x }` 的值位不带；键不是出现位
    expect([at("{ x, y", 2).shorthand, at("y: x", 3).shorthand]).toEqual([true, undefined]);
    expect([at("{ x, y", 2).parentType, at("{ x, y", 2).parentKey]).toEqual(["ObjectProperty", "value"]);
    expect([at("y: x", 3).parentType, at("y: x", 3).parentKey]).toEqual(["ObjectProperty", "value"]);
    // 赋值目标 / 二元运算数各自带父类型与键
    expect([at("x = 2").parentType, at("x = 2").parentKey]).toEqual(["AssignmentExpression", "left"]);
    expect([at("a + v").parentType, at("a + v").parentKey]).toEqual(["BinaryExpression", "left"]);
    expect([at("this.#p;", 6).parentType, at("this.#p;", 6).parentKey]).toEqual(["MemberExpression", "property"]);
    // 私有名出现位：node 是标识符段（不含 #），privateName 是含 # 的 PrivateName 节点
    const use = at("this.#p;", 6);
    expect(use.privateName?.type).toBe("PrivateName");
    expect(startOf(use.privateName!)).toBe(posOf(src, "this.#p;") + 5);
    expect(use.name).toBe("#p");
    const decl = at("#p = 1", 1);
    expect(decl.binding).toBe("name");
    expect(startOf(decl.privateName!)).toBe(posOf(src, "#p = 1"));
    // 绑定表：模块作用域的名字集（import 本地名 / 变量 / 函数 / 类），键不是绑定
    const moduleScope = idx.scopeBindings.get("m")!;
    expect([...moduleScope.keys()]).toEqual(["load", "x", "o", "f", "C", "shape"]);
    expect(moduleScope.get("x")).toEqual([at("x = 2").symbolId]);
    // 函数 f 的作用域：形参与提升的 var；重复 var 各占一条，按声明位序
    const fScope = [...idx.scopes.values()].find((s) => s.block.type === "FunctionDeclaration")!;
    const fBindings = idx.scopeBindings.get(fScope.uid)!;
    expect([...fBindings.keys()]).toEqual(["a", "v"]);
    expect(fBindings.get("v")!.map((id) => idx.symbols.get(id)!.kind)).toEqual(["var", "var"]);
    expect(fBindings.get("v")!.map((id) => startOf(idx.declarations.get(id)!))).toEqual([
      posOf(src, "var v = 1") + 4,
      posOf(src, "var v = 2") + 4,
    ]);
    // f 体内的块自己没有绑定（var 提升到函数作用域）
    const block = [...idx.scopes.values()].find(
      (s) => s.block.type === "BlockStatement" && startOf(s.block) === posOf(src, "{ var v = 2; }"),
    )!;
    expect(idx.scopeBindings.has(block.uid)).toBe(false);
    // 导出对象的方法键是入口面的 synthetic 符号，不是任何作用域的绑定
    expect([...idx.scopeBindings.values()].some((names) => names.has("method"))).toBe(false);
    // 类作用域的绑定 = 私有成员（带 #）
    const cScope = [...idx.scopes.values()].find((s) => s.block.type === "ClassDeclaration")!;
    expect([...idx.scopeBindings.get(cScope.uid)!.keys()]).toEqual(["#p"]);
  });

  it("本地导出说明符两面都记，导出名是独立于本地绑定的身份；再导出不记", () => {
    const src = `function hidden() {}
const plain = 1;
export { hidden as visible, hidden as "quoted", plain };
export { reex as alias } from "./x.js";`;
    const idx = indexOf(src);
    expect(idx.exportSpecifiers.map((s) => [s.local, s.exportedName, s.scopeUid])).toEqual([
      ["hidden", "visible", "m"],
      ["hidden", "quoted", "m"],
      ["plain", "plain", "m"],
    ]);
    expect(
      idx.exportSpecifiers.map((s) =>
        src.slice(startOf(s.exportedNode), (s.exportedNode as { end: number }).end)),
    ).toEqual(["visible", "\"quoted\"", "plain"]);
    // 序号接在本地声明之后、按说明符顺序递增
    const plainOrder = idx.declarationOrder.get(
      [...idx.symbols.values()].find((s) => s.name === "plain")!.id,
    )!;
    expect(idx.exportSpecifiers.map((s) => s.declarationOrder)).toEqual([
      plainOrder + 1, plainOrder + 2, plainOrder + 3,
    ]);
    // 本地名一侧是引用位（解析到本地函数），导出名一侧不是出现位
    const hiddenId = [...idx.symbols.values()].find((s) => s.name === "hidden")!.id;
    for (const n of [0, 1]) {
      const o = idx.occurrences.find((x) => startOf(x.node) === posOf(src, "hidden as", n))!;
      expect(o.binding).toBeUndefined();
      expect(o.symbolId).toBe(hiddenId);
    }
    expect(idx.occurrences.some((o) => startOf(o.node) === posOf(src, "visible"))).toBe(false);
  });

  it("var 提升：块 / 循环头 / switch 臂 / catch 体里的 var 绑定在外层 var 作用域（模块 / 函数），文本位置之前的引用也解析；let / const 不提升", () => {
    const src = `use(early);
if (process.env.X) { var early = 1; var api = { m: function (n) { return n + 1; } }; }
module.exports = api;
for (var i = 0; i < 2; i++) use(i);
function g(c) {
  if (c) { var y = 1; }
  return y;
}
switch (api) { case 1: var s = 1; break; }
try { throw 1; } catch (e) { var caught = 1; }
{ let inner = 1; use(inner); }
use(inner);`;
    const idx = indexOf(src);
    const occAt = (offset: number) => idx.occurrences.find((o) => startOf(o.node) === offset);
    /** `needle` 首字符再偏移 `delta` 处的出现位解析到的符号；未解析 ⇒ undefined。 */
    const symAt = (needle: string, delta = 0) => {
      const id = occAt(posOf(src, needle) + delta)?.symbolId;
      return id === undefined ? undefined : idx.symbols.get(id);
    };
    const idAt = (needle: string, delta = 0) => symAt(needle, delta)?.id;
    /** 声明位（`var x` 的 x）。 */
    const declared = (decl: string) => symAt(`var ${decl}`, 4);
    const scopeAt = (needle: string, delta = 0) => occAt(posOf(src, needle) + delta)?.scopeUid;
    // 模块作用域：块里的 var early / api、循环头的 var i、switch 臂的 var s、catch 体的 var caught
    for (const decl of ["early", "api", "i", "s", "caught"]) {
      expect(declared(decl), decl).toMatchObject({ name: decl, kind: "var", scopeUid: "m" });
    }
    // 文本位置之前的引用（use(early) 在 var early 之前）也解析到提升后的绑定
    expect(idAt("early)")).toBe(declared("early")?.id);
    expect(idAt("api;")).toBe(declared("api")?.id);
    expect(idx.exportSlots.get("module.exports")).toBe(declared("api")?.id);
    expect(idAt("i < 2")).toBe(declared("i")?.id);
    expect(idAt("i)")).toBe(declared("i")?.id);
    // 函数作用域：g 体内块里的 var y 属于 g 的形参作用域（不是块）；return y 解析到它
    const gScope = scopeAt("c) {");
    expect(gScope).toBeDefined();
    expect(declared("y")).toMatchObject({ name: "y", kind: "var", scopeUid: gScope });
    expect(idAt("y;")).toBe(declared("y")?.id);
    // let 不提升：块内的 inner 是块作用域绑定，块外的 use(inner) 不解析
    const inner = symAt("let inner", 4);
    expect(inner).toMatchObject({ name: "inner", kind: "let" });
    expect(inner!.scopeUid).not.toBe("m");
    expect(idx.scopes.get(inner!.scopeUid)!.parentUid).toBe("m");
    expect(idAt("inner)")).toBe(inner!.id);
    expect(occAt(posOf(src, "inner)", 1))?.symbolId).toBeUndefined();
  });
});

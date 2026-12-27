/**
 * 入口面等价钉：service `collectTopLevelFunctions` × 语义索引入口表。
 *
 * 「什么算模块入口」只在语义索引入口表（core `buildSemanticIndex(ast).entryInfos`，
 * `check` 的签名面也只读它）一处裁定；service 的顶层函数面（dts / export / test /
 * contract 的入口来源）是它在分析面上的投影（`analyzer-ast.ts` 只做形状适配，
 * 没有登记规则）。本套件钉住：
 *
 * - 等价：合成夹具（覆盖全部入口形态）与 `docs/examples` 语料（仓库根从
 *   `import.meta.url` 推，不依赖 cwd）上，service 的名字序列 = 入口表里
 *   **可分析的函数入口**的登记序。不投影的两类：类名入口（`class` /
 *   `class-value` 是 `new C()` 面，不是函数）与无法解析到可调用声明的
 *   别名槽（右值是普通值绑定，如 `const n = 5; exports.num = n`——没有自己的
 *   函数节点，也没有可分析签名）。可调用别名（`exports.greet = boom`）按声明
 *   形态登记，正常投影。入口表按名唯一 ⇒ service 面同名只出现一次。
 * - 裁定（每条一个行为钉，修前必红）：见 RULINGS；`GUARDS` 是裁定的边界对照
 *   （修前修后同值）。
 *
 * 断言口径：失败信息 = 场景 + 两侧序列；语料逐文件给出 service 与入口表的差异。
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { File, Node, Statement } from "@babel/types";
import { describe, expect, it } from "vitest";
import { parse, programBody } from "@nudojs/parser";
import { boolLit, createEnvironment, numLit, strLit, unknown as absUnknown, type Abs } from "@nudojs/core";
import { buildSemanticIndex, type EntryForm, type EntryInfo, type SemanticIndex } from "@nudojs/core/internal";
import {
  classConstructorNodeOf,
  classNodeOfName,
  collectBindings,
  collectTopLevelFunctions,
  findSingleModuleExportsFunction,
  locFromNode,
} from "../analyzer-ast.ts";
import type { BindingInfo, SourceLocation } from "../analyzer-types.ts";

const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const examplesDir = join(repoRoot, "docs/examples");
const exampleFiles: readonly string[] = readdirSync(join(repoRoot, "docs/examples"), {
  recursive: true,
  encoding: "utf8",
})
  .filter((p) => /\.(?:[cm]?[jt]sx?)$/.test(p))
  .sort()
  .map((p) => join(examplesDir, p));

/** 形态联合的全体成员（编译期与 `EntryForm` 互钉；新形态必须在这里归类）。 */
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

const CLASS_ENTRY_FORMS: readonly EntryForm[] = ["class", "class-value"];
const isClassNameEntry = (e: EntryInfo): boolean => CLASS_ENTRY_FORMS.includes(e.form);
/** 别名槽：CJS 出口槽的右值是引用且解析不到可调用声明（节点仍是标识符）。 */
const isAliasSlot = (e: EntryInfo): boolean =>
  e.form === "cjs-slot" && e.node.type !== "FunctionExpression" && e.node.type !== "ArrowFunctionExpression";
/** 入口表里可分析的函数入口（类名入口与别名槽除外），登记序。 */
const analyzableEntries = (index: SemanticIndex): EntryInfo[] =>
  index.entryInfos.filter((e) => !isClassNameEntry(e) && !isAliasSlot(e));

interface CensusPin {
  /** 场景。 */
  title: string;
  source: string;
  /** service 顶层函数面的名字序列（含顺序）。 */
  names: readonly string[];
}

const PINS: readonly CensusPin[] = [
  {
    title: "函数声明 / 箭头 / 函数表达式 / 具名默认导出",
    source: `export function a(): number { return 1; }
function inner(): number { return 2; }
export const b = (): number => 3;
export const c = function (): number { return 4; };
const d = function named(): number { return 5; };
let e = () => 6;
export default function main(): number { return 7; }`,
    names: ["a", "inner", "b", "c", "d", "e", "main"],
  },
  {
    title: "匿名默认导出函数",
    source: `export default function (): number { return 1; }`,
    names: ["default"],
  },
  {
    title: "导出类：实例 / 静态 / 继承 / 说明符 / 默认导出 / 类表达式",
    source: `class Base { base(): number { return 1; } static sbase(): number { return 1; } get g(): number { return 1; } }
export class D extends Base { own(): number { return 2; } static own(): number { return 2; } constructor() {} }
export const E = class { em(): number { return 1; } };
class Hidden { run(): number { return 1; } }
export const svc = new Hidden();
class Spec { m(): number { return 1; } }
export { Spec };
class Def { m(): number { return 1; } }
export default Def;
export class Same { static x(): number { return 1; } x(): number { return 2; } }`,
    // 类名（D / Same / E / Spec / Def）不投影；Same.x 两侧都只留实例方法；
    // 顺序 = 入口表登记序（own 成员先登记，继承成员后补；继承的 getter 同理）
    names: ["D.own", "E.em", "Spec.m", "Def.m", "Same.x", "D.base", "D.sbase", "D.g", "Hidden.run"],
  },
  {
    title: "具名默认导出类",
    source: `class B2 { m(): number { return 1; } }
export default class G extends B2 { gm(): number { return 1; } }`,
    names: ["G.gm", "G.m"],
  },
  {
    title: "匿名默认导出类的继承方法",
    source: `class B { bm(): number { return 1; } }
export default class extends B { m(): number { return 1; } }`,
    names: ["default.m", "default.bm"],
  },
  {
    title: "对象字面量导出：方法 / 属性函数 / 字符串与数字键 / 展开覆盖",
    source: `export const api = { a: 1, m(): number { return 1; }, f: function (): number { return 2; }, g: () => 3, get acc(): number { return 0; }, "str"(): number { return 1; }, 7(): number { return 1; } };
const base = { helper: 1, other(): number { return 1; } };
export const spread = { ...base, helper: 2, extra(): number { return 1; } };
const local = { lm(): number { return 1; } };
export { local };
export default { dm(): number { return 1; } };
const late = { lm(): number { return 9; } };
export { late as local2 };`,
    // 入口表按名唯一 ⇒ 第二个 lm（late 的成员）不再重复出现
    names: ["m", "f", "g", "acc", "str", "7", "other", "extra", "lm", "dm"],
  },
  {
    title: "与模块级绑定同名的对象成员键",
    source: `import { ping } from "node:net";
function list(): number { return 1; }
class get {}
const ok = 1;
export const api = { ping() {}, list() {}, get() {}, ok() {}, fine() {} };`,
    names: ["list", "ping", "get", "ok", "fine"],
  },
  {
    title: "模板字面量键 / 计算键的常量绑定",
    source: `const k = "computed";
export const o2 = { [k]() {} };
export const o3 = { [\`tpl\`]() {} };
const withTmpl = { [\`tm\`]() {} };
export { withTmpl };
class C { [\`m\`]() {} ["s"]() {} [k]() {} }
export { C };`,
    // 键的写法不进形态：const 计算键 / 模板字面量键都按键值登记
    names: ["C.m", "C.s", "tpl", "tm", "computed", "C.computed"],
  },
  {
    title: "字符串计算键的 CJS 槽",
    source: `exports["quoted"] = function () { return 2; };`,
    names: ["quoted"],
  },
  {
    title: "CJS 槽与对象导出",
    source: `function boom() { return 1; }
exports.greet = boom;
exports.fn = function () { return 2; };
exports.arrow = () => 3;
module.exports.slot = function () {};
exports.obj = { m() {} };
exports.notFn = 42;
if (c) exports.cond = function () {};
module.exports = { m() {}, f: function () {}, g: () => 1, n: 1, get acc() {}, "s": function () {} };
module.exports = class {};`,
    // greet 的右值是模块级函数声明 ⇒ 按声明形态投影（与 check 入口面同源）；
    // cond 的右值是函数值 ⇒ 投影
    names: ["boom", "greet", "fn", "arrow", "slot", "cond", "m", "f", "g", "acc", "s"],
  },
  {
    title: "CJS 命名类 / 类槽",
    source: `module.exports = class C { m() {} };
exports.K = class { m() {} };
const L = class { lm() {} };
exports.L = L;`,
    names: ["C.m", "K.m", "L.lm"],
  },
  {
    title: "解构声明绑定到函数值",
    source: `export const { a, b: bb } = { a: () => 1, b: function () {} };
export const [x, y] = [() => 1, 2];
const { c } = { c: () => 1 };`,
    // 名字是绑定名（bb 不是属性名 b）；y 绑定到非函数值 ⇒ 不是入口
    names: ["a", "bb", "x", "c"],
  },
  {
    title: "多声明符里的类表达式 / 对象 / 实例导出",
    source: `class Hidden { m(): number { return 1; } }
export const f1 = () => 1, f2 = function () {}, o1 = { m() {} }, C1 = class { m() {} }, s1 = new Hidden();`,
    names: ["f1", "f2", "C1.m", "m", "Hidden.m"],
  },
  {
    title: "obj.method = fn 赋值链",
    source: `stub.returns = function () { return 1; };`,
    names: [],
  },
  {
    title: "赋值链的多个出口槽 / 导出基类的继承方法",
    source: `exports.a = exports.b = function (): number { return 2; };
export class A { v(): number { return 1; } }
export class B extends A {}`,
    names: ["a", "b", "A.v", "B.v"],
  },
];

/**
 * 裁定钉：每条对应一个曾让 service 面与 `check` 面互相矛盾的入口裁定，
 * 断言的是 service 面对单一源码片段的名字序列——每条修前都不等于钉住值。
 */
const RULINGS: readonly CensusPin[] = [
  {
    title: "实例导出的类方法进入口面",
    source: `class Hidden { run(): number { return 1; } }
export const svc = new Hidden();`,
    names: ["Hidden.run"],
  },
  {
    title: "字符串计算键的 CJS 槽按槽名登记（不再是 default）",
    source: `exports["quoted"] = function (): number { return 2; };`,
    names: ["quoted"],
  },
  {
    title: "const 计算键的对象成员按键值登记（不再是键上的标识符名）",
    source: `const k = "computed";
export const o2 = { [k](): number { return 1; } };`,
    names: ["computed"],
  },
  {
    title: "条件赋值的 CJS 槽按槽名登记",
    source: `if (c) exports.cond = function (): number { return 1; };`,
    names: ["cond"],
  },
  {
    title: "改名的解构绑定按绑定名登记（不再是属性名）",
    source: `export const { b: bb } = { b: (): number => 1 };`,
    names: ["bb"],
  },
  {
    title: "obj.method = fn 赋值链不是模块入口",
    // stub 不是出口对象（exports / module.exports）：赋给它的函数到不了模块
    // 边界，`nudo check` 的入口表从来没有它。
    source: `stub.returns = function (): number { return 1; };`,
    names: [],
  },
  {
    title: "CJS 类槽的方法进入口面",
    source: `module.exports = class C { m(): number { return 1; } };`,
    names: ["C.m"],
  },
  {
    title: "解构到的函数值与本地函数值同一条规则",
    source: `const { a } = { a: (): number => 1 };`,
    names: ["a"],
  },
  {
    title: "模板字面量键的对象成员按键值登记",
    source: `const withTmpl = { [\`tm\`](): number { return 1; } };
export { withTmpl };`,
    names: ["tm"],
  },
  {
    title: "赋值链的出口槽按链的值登记（不再是链上非出口槽目标的成员名）",
    // 旧 service 普查取链上第一个稳定的名字（internals.clone ⇒ clone）；运行时
    // module.exports 拿到的是链的值 ⇒ 与 `module.exports = fn` 同名（default）
    source: `module.exports = internals.clone = function (): number { return 1; };`,
    names: ["default"],
  },
];

/** 裁定的边界对照（修前修后同值）：入口只到模块边界为止。 */
const GUARDS: readonly CensusPin[] = [
  {
    title: "未导出的实例不是模块入口",
    source: `class Hidden { run(): number { return 1; } }
const svc = new Hidden();`,
    names: [],
  },
];

const ALL_PINS: readonly CensusPin[] = [...PINS, ...RULINGS, ...GUARDS];

function faces(source: string): { service: string[]; index: SemanticIndex } {
  const ast = parse(source, { filename: "census.ts" });
  return {
    service: collectTopLevelFunctions(ast).map((f) => f.name),
    index: buildSemanticIndex(ast),
  };
}

const sameSequence = (a: readonly string[], b: readonly string[]): boolean => a.join("\u0000") === b.join("\u0000");

describe("入口面等价：service 顶层函数面 = 语义索引入口表的函数入口", () => {
  it.each(ALL_PINS)("$title：service 名字序列逐项等于钉住值", (pin) => {
    expect(faces(pin.source).service, pin.title).toEqual([...pin.names]);
  });

  it.each(ALL_PINS)("$title：service 名字序列 = 入口表的可分析函数入口", (pin) => {
    const { service, index } = faces(pin.source);
    const expected = analyzableEntries(index).map((e) => e.name);
    expect(
      sameSequence(service, expected),
      `${pin.title}\nservice = [${service.join(", ")}]\n入口表 = [${expected.join(", ")}]`,
    ).toBe(true);
  });

  it("夹具覆盖全部入口形态", () => {
    expect(noUnlistedForm).toBe(true);
    const seen = new Set<EntryForm>();
    for (const pin of ALL_PINS) {
      for (const e of faces(pin.source).index.entryInfos) seen.add(e.form);
    }
    expect(ALL_ENTRY_FORMS.filter((f) => !seen.has(f))).toEqual([]);
    expect([...seen].filter((f) => !(ALL_ENTRY_FORMS as readonly EntryForm[]).includes(f))).toEqual([]);
  });

  it("docs/examples 语料：service 名字序列 = 入口表的可分析函数入口", () => {
    expect(exampleFiles.length).toBeGreaterThan(0);
    const drift: string[] = [];
    for (const file of exampleFiles) {
      const { service, index } = faces(readFileSync(file, "utf8"));
      const expected = analyzableEntries(index).map((e) => e.name);
      if (!sameSequence(service, expected)) {
        drift.push(`${file.slice(examplesDir.length + 1)}：service = [${service.join(", ")}]；入口表 = [${expected.join(", ")}]`);
      }
    }
    expect(drift, "docs/examples 两面分歧").toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 绑定表等价钉：service `collectBindings` × 语义索引顶层值声明事实
// ---------------------------------------------------------------------------

/** 旧实现（Program.body 顶层语句走查）逐字参照，作为绑定表契约的 oracle。 */
function legacyCollectBindings(ast: Node, absBinds?: Map<string, Abs>): Map<string, BindingInfo> {
  const bindings = new Map<string, BindingInfo>();
  if (ast.type !== "File") return bindings;
  const setBinding = (name: string, loc: SourceLocation): void => {
    bindings.set(name, {
      abs: absBinds?.get(name) ?? absUnknown,
      loc,
    });
  };
  const walk = (body: Statement[]): void => {
    for (const stmt of body) {
      if (stmt.type === "FunctionDeclaration" && stmt.id) {
        setBinding(stmt.id.name, locFromNode(stmt));
      }
      if (stmt.type === "VariableDeclaration") {
        for (const decl of stmt.declarations) {
          if (decl.id.type === "Identifier") {
            setBinding(decl.id.name, locFromNode(decl));
          }
        }
      }
      if (stmt.type === "ClassDeclaration" && stmt.id) {
        setBinding(stmt.id.name, locFromNode(stmt));
      }
      if (stmt.type === "ExportNamedDeclaration" && stmt.declaration) {
        walk([stmt.declaration]);
      }
    }
  };
  walk(programBody(ast));
  return bindings;
}

interface BindingFixture {
  readonly title: string;
  readonly source: string;
  readonly keepTs?: boolean;
}

const BINDING_FIXTURES: readonly BindingFixture[] = [
  {
    title: "函数 / var / let / const / 类 / 具名导出 / 默认导出 / 解构 / 块内与循环头",
    source: `import { imp } from "./dep.js";
function fn(): number { return 1; }
var v = 1, w = 2;
let l = 3;
const c = 4;
class K { m(): number { return 1; } }
export function ef(): number { return 2; }
export const ec = 5, ec2 = 6;
export class EK {}
export default function defFn(): number { return 3; }
const { d1, d2: dd } = obj;
const { de = 1 } = obj;
const [a1] = arr;
const [...rest] = arr;
if (cond) { var bv = 1; function bf() {} }
for (let fi = 0; fi < 1; fi++) {}
`,
  },
  {
    title: "重复声明：后写覆盖前写，Map 保留首次登记序",
    source: `var dup = 1;
var other = 2;
var dup = 3;
var other = 4;
`,
  },
  {
    title: "默认导出类 / TS 类型声明与 declare 声明",
    source: `interface I { x: number }
type T = number;
enum E { A }
declare function df(): void;
declare const dc: number;
export default class DefCls {}
export function keep(): number { return 1; }
`,
    keepTs: true,
  },
];

const ABS_BINDS = new Map<string, Abs>([
  ["fn", numLit(1)],
  ["dup", strLit("x")],
  ["keep", boolLit(true)],
]);

function parseBindingFixture(f: BindingFixture): File {
  return parse(f.source, { filename: "binding.ts", ...(f.keepTs ? { keepTs: true } : {}) });
}

describe("绑定表等价：service collectBindings = 语义索引顶层值声明事实的投影", () => {
  it.each(BINDING_FIXTURES)("$title：映射键序 / 位置 / Abs 与旧走查逐项一致", (f) => {
    const ast = parseBindingFixture(f);
    const expected = legacyCollectBindings(ast, ABS_BINDS);
    const actual = new Map<string, BindingInfo>();
    collectBindings(ast, createEnvironment(), actual, ABS_BINDS);

    expect([...actual.keys()]).toEqual([...expected.keys()]);
    expect([...actual.entries()]).toEqual([...expected.entries()]);
  });

  it("固定口径：默认导出 / 解构 / 块内 var 与函数 / 循环头 / import / 类型声明不进表", () => {
    const ast = parseBindingFixture(BINDING_FIXTURES[0]!);
    const actual = new Map<string, BindingInfo>();
    collectBindings(ast, createEnvironment(), actual, ABS_BINDS);
    expect([...actual.keys()]).toEqual([
      "fn", "v", "w", "l", "c", "K", "ef", "ec", "ec2", "EK",
    ]);
    expect(actual.get("fn")?.abs).toBe(ABS_BINDS.get("fn"));
    expect(actual.get("w")?.abs).toBe(absUnknown);
    expect(actual.has("missing")).toBe(false);
    expect([...actual.keys()]).not.toContain("defFn");
    expect([...actual.keys()]).not.toContain("d1");
    expect([...actual.keys()]).not.toContain("bv");
    expect([...actual.keys()]).not.toContain("bf");
    expect([...actual.keys()]).not.toContain("fi");
  });

  it("重复声明的定位取后写、键序取首写", () => {
    const ast = parseBindingFixture(BINDING_FIXTURES[1]!);
    const actual = new Map<string, BindingInfo>();
    collectBindings(ast, createEnvironment(), actual, ABS_BINDS);
    expect([...actual.keys()]).toEqual(["dup", "other"]);
    expect(actual.get("dup")!.loc?.start.line).toBe(3);
    expect(actual.get("dup")!.loc?.start.column).toBe(4);
    expect(actual.get("other")!.loc?.start.line).toBe(4);
    expect(actual.get("other")!.loc?.start.column).toBe(4);
  });

  it("非 File 根保持既有空操作", () => {
    const ast = parse("const x = 1;");
    const bindings = new Map<string, BindingInfo>([["keep", { abs: absUnknown }]]);
    collectBindings(ast.program.body[0]!, createEnvironment(), bindings, ABS_BINDS);
    expect([...bindings.keys()]).toEqual(["keep"]);
  });
});

// ---------------------------------------------------------------------------
// 类构造器 / 单 CJS 函数导出事实：service helper 只读索引（不再扫类体 / Program.body）
// ---------------------------------------------------------------------------

describe("类构造器 / 单 CJS 函数导出：service helper = 语义索引事实", () => {
  it("classConstructorNodeOf 返回索引同一构造器节点；默认 / 继承构造器为 undefined", () => {
    const src = `export class WithCtor {
  constructor(a) { this.a = a; }
}
export class Inherited extends WithCtor {
  m() { return 1; }
}
export class DefaultCtor {
  m() { return 1; }
}`;
    const ast = parse(src, { filename: "ctor-parity.ts" });
    const index = buildSemanticIndex(ast);
    const cls = classNodeOfName(ast, "WithCtor");
    expect(cls).toBeDefined();
    const ctor = classConstructorNodeOf(ast, cls);
    expect(ctor).toBe(index.classConstructorNodes.get(cls!.start!));
    expect(ctor?.type).toBe("ClassMethod");
    expect(classConstructorNodeOf(ast, classNodeOfName(ast, "Inherited"))).toBeUndefined();
    expect(classConstructorNodeOf(ast, classNodeOfName(ast, "DefaultCtor"))).toBeUndefined();
    // 非 File 根没有索引 ⇒ undefined
    expect(classConstructorNodeOf(ast.program.body[0]!, cls)).toBeUndefined();
  });

  it("findSingleModuleExportsFunction 与索引 singleCjsFunctionExport 同一节点", () => {
    const cases = [
      { source: "module.exports = function (x) { return x; };", type: "FunctionExpression" },
      { source: "module.exports = exports.foo = (x) => x;", type: "ArrowFunctionExpression" },
      { source: "module.exports = function () {};\nmodule.exports = () => 1;", type: null },
      { source: "module.exports = { run() {} };", type: null },
      { source: "exports.foo = function () {};", type: null },
    ] as const;
    for (const c of cases) {
      const ast = parse(c.source, { filename: "cjs-single-parity.js" });
      const expected = buildSemanticIndex(ast).singleCjsFunctionExport;
      const actual = findSingleModuleExportsFunction(ast);
      expect(actual).toBe(expected);
      expect(actual?.type ?? null).toBe(c.type);
    }
    const ast = parse("module.exports = function () {};", { filename: "cjs-single-root.js" });
    expect(findSingleModuleExportsFunction(ast.program.body[0]!)).toBeNull();
  });
});

/**
 * 模块套件：service dts 产品面。
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { analyzeFile } from "@nudojs/service";
import { generateDts, projectFunctionDts } from "../emit/dts-generator.ts";
import {
  declaredParams,
  lookupContractSlot,
  bindingPatternText,
  contractParamMap,
  insertNestedSlot,
} from "../emit/dts-signature.ts";
import { abs, objOf, num, type Abs, constraintToEntryAbs, litC, number, shape, string, union, checkSource, pTrue, type RunTranspiledOptions, numLit, obj, parseSource, formatShape, type FormalParam, createEnvironment } from "@nudojs/core";
import { analyzeFile as analyzeFile_____index_ts, resetAllAnalysisCaches } from "../index.ts";
import type { DirectiveDiag } from "@nudojs/parser";
import { collectEvalReplacements } from "../eval-run.ts";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatThrowsAbs } from "@nudojs/core/internal";
import { emitContract } from "../emit/contract-emitter.ts";
import { draftContract } from "../emit/contract-draft.ts";
import { analyzeFile as analyzeFile_____analyzer_ts, } from "../analyzer.ts";
import { extractFormals, extractParamNames } from "../analyzer-ast.ts";
import type { FunctionAnalysis } from "../analyzer-types.ts";
import { isEnvTemplatePath } from "../env-path-deps.ts";
import { tmpProject } from "./tmp-project.ts";
import { loadEnvs, preloadPathEnvs, getPathEnvLoadErrors, clearPathEnvCaches } from "../evaluator/env-loader.ts";

// ---------------------------------------------------------------------------
// dts 面：访问器占位槽不得渲染成 exact undefined
// ---------------------------------------------------------------------------
describe("dts 面：访问器占位槽不得渲染成 exact undefined", () => {
/**
 * 回归（**dts 投影面**）：对象字面量访问器（getter）的占位槽
 * 不得在 `.d.ts` 里被渲染成 exact `undefined`。
 *
 * 背景：访问器不住在 shape 槽里——transpile 只落一个 `$lit(void 0)` 占位槽
 * （保键存在性），真 getter 住 core 的 accessorTable 侧表。**读**通道
 * （$get）先查侧表 ⇒ `o.ab` 读得对；但 **dts 投影**直读占位槽 ⇒
 * `{ get ab() { return 1; } }` 的 dts 渲染成 `{ ab: undefined }`（自信的
 * 错值：比真值更窄且自相矛盾——消费方按此声明写代码拿到 undefined 类型，
 * 真值是 number）。
 *
 * 修法（service/emit/dts-generator.ts）：dts 投影按 getter **读域**渲染
 * （有 getter → 以对象为接收者求值；getter 抛 → unknown；无 getter → 槽值）。
 * 与 core 投影面（formatShape / denoteGuard / absToConstraint / 契约证明）
 * 同口径。
 *
 * 断言与 Node 真实执行结果对齐（原生读值见各用例注释）。
 */




/** 源码 → dts 文本 */
function dtsOf(source: string): string {
  return generateDts(analyzeFile("/test/bug191-dts.js", source));
}

/** dts 里该函数的声明行（`export declare function g(...): T;`） */
function declOf(source: string): string {
  const line = dtsOf(source)
    .split("\n")
    .find((l) => l.startsWith("export declare function"));
  return line ?? "";
}

{
  const declOf = (source: string): string => generateDts(analyzeFile("/test/dts.js", source)).split("\n").find((l) => l.startsWith("export declare function")) ?? "";
  it("getter 读域：数字/字符串/this/嵌套/抛 unknown；不出现 exact undefined", () => {
    expect(declOf('export function g() { return { get ab() { return 1; } }; }')).toContain("{ ab: number }");
    expect(declOf('export function g() { return { get ab() { return "s"; } }; }')).toContain('{ ab: string }');
    expect(declOf("export function g() { return { n: 41, get q() { return this.n; } }; }")).toContain("{ n: number; q: number }");
    expect(declOf("export function g() { return { inner: { get ab() { return 2; } } }; }")).toContain("{ inner: { ab: number } }");
    expect(declOf('export function g() { return { get boom() { throw new Error("x"); } }; }')).toContain("{ boom: unknown }");
    expect(generateDts(analyzeFile("/test/dts.js", "export function g() { return { get ab() { return 1; } }; }"))).not.toContain("ab: undefined");
  });
}

describe("dts 负控制：非 getter 槽不受影响", () => {
  const declOf = (source: string): string => generateDts(analyzeFile("/test/dts.js", source)).split("\n").find((l) => l.startsWith("export declare function")) ?? "";
  it("数据属性 / 显式 undefined / setter-only / 空对象", () => {
    expect(declOf("export function g() { return { plain: 5 }; }")).toContain("{ plain: number }");
    expect(declOf("export function g() { return { u: undefined }; }")).toContain("{ u: undefined }");
    expect(declOf("export function g() { return { set ab(v) {} }; }")).toContain("{ ab: undefined }");
    expect(declOf("export function g() { return {}; }")).toContain("Record<string, never>");
  });
});
});



// ---------------------------------------------------------------------------
// 契约的 union 字面量域必须在 dts 面保形
// ---------------------------------------------------------------------------
describe("契约的 union 字面量域必须在 dts 面保形", () => {
/**
 * `export --format dts` 把**非同 prim 的字面量 union** 拓宽成基类型
 * ⇒ 发布的 `.d.ts` 允许契约违约的调用（双门禁对撞）。
 *
 * 同一次运行、同一份契约三个面三种说法：
 * check 签名 `pick(v: lit(1) | lit("x")) => number | string`
 * dts（改前） `pick(v: number | string): number | string` ← **拓宽**
 * zod `z.union([z.literal(1), z.literal("x")])` ← 保字面量
 *
 * 根因：`contractLiteralTSType` **只读顶层 pred**。同 prim 字面量 union 在 Abs
 * 面上被特化成「prim + or(eq…)」，字面量在顶层 pred 里 ⇒ 保形 ✓；而**非同
 * prim** 的 union 落成 **sum 形状** ⇒ 字面量挂在**各成员自己的** pred 上、顶层
 * pred 为空 ⇒ 取不到 ⇒ 落回 `absToTSType(widenTopLevelAbs(a))` ⇒ 拓宽成
 * `number | string` ⇒ 消费方 tsc 放行 `pick(99)`，运行时被 nudo 门禁判违约。
 *
 * 修法：与 zod 面**同源**——union 臂**逐成员**取字面量集后合并。
 */





/** `pick(v) { return v; }` 的 dts 行（契约面：形参 + 返回同一条约束） */
function dtsOf(c: ReturnType<typeof union>): string {
  const result = analyzeFile("/test/bug027.js", `export function pick(v) { return v; }\n`);
  const fn = result.functions.find((f) => f.name === "pick")!;
  return projectFunctionDts(fn, {
    params: [{ name: "v", abs: constraintToEntryAbs(c, "v") }],
    return: constraintToEntryAbs(c, "return"),
  }).lines.join("\n");
}

{
  const dtsOf = (c: ReturnType<typeof union>): string => {
    const result = analyzeFile("/test/bug027.js", "export function pick(v) { return v; }\n");
    const fn = result.functions.find((f) => f.name === "pick")!;
    return projectFunctionDts(fn, { params: [{ name: "v" as const, abs: constraintToEntryAbs(c, "v") }], return: constraintToEntryAbs(c, "return") }).lines.join("\n");
  };
  it("非同 prim 字面量 union / 同 prim / nullish 保形；非字面量与带界成员回落 widen", () => {
    const mixed = dtsOf(union(litC(1), litC("x")));
    expect(mixed).toContain('export declare function pick(v: 1 | "x"): 1 | "x";');
    expect(mixed).not.toContain("number | string");
    expect(dtsOf(union(litC("a"), litC("b")))).toContain('pick(v: "a" | "b"): "a" | "b"');
    expect(dtsOf(union(litC(1), litC(null)))).toContain("pick(v: 1 | null)");
    expect(dtsOf(union(number(), string()))).toContain("pick(v: number | string): number | string");
    expect(dtsOf(union(number().gt(0), litC(0)))).toContain("pick(v: number): number");
  });
}
});


// ---------------------------------------------------------------------------
// 残留 — @nudo:as 目标形态不支持 ⇒ 显式诊断（不许静默）
// ---------------------------------------------------------------------------
describe("残留 — @nudo:as 目标形态不支持 ⇒ 显式诊断（不许静默）", () => {
/**
 * 残留（service 指令面）：`@nudo:as` 覆盖只施加在
 * **VariableDeclaration 的 init** 与 **ReturnStatement 的值**上（文档口径）
 * ⇒ 标注在**其它语句形态**（for 头 / for-init / if / 表达式语句 / 函数声明 …）
 * 上的 `@nudo:as` **无适用目标**。
 *
 * 改前：这类指令被**采集**（asTargets 非空）却**静默失效**——类型没变、
 * 零诊断（用户毫无痕迹的假绿）。
 *
 * 改后：按 的修复方向（不许静默）⇒ 目标形态不支持时发一条显式
 * `nudo:directive-syntax`（既有码，不另造新码；warning 级，不制造假红）。
 *
 * 负控制钉住：适用形态（变量声明 / return / export 声明）**零诊断**，且
 * 覆盖照常生效。
 */





/** 收集指令（带诊断通道） */
function collect(src: string): {
  reps: ReturnType<typeof collectEvalReplacements>;
  diags: DirectiveDiag[];
} {
  const diags: DirectiveDiag[] = [];
  const reps = collectEvalReplacements(src, { diags });
  return { reps, diags };
}

/** 收集 → 注入 → 门禁（产品面同口径） */
function check(src: string, file = "/t/as-shape.js") {
  const { reps } = collect(src);
  const inject: RunTranspiledOptions = {
    replacements: reps.values,
    replacementTargets: reps.targets,
    asOverrides: reps.asValues,
    asOverrideTargets: reps.asTargets,
  };
  return checkSource(file, src, pTrue, { inject });
}

/** checkSource 签名显示串 */
function sigOf(r: { signatures: { name: string; display: string }[] }, fn: string): string {
  return r.signatures.find((s) => s.name === fn)?.display ?? "(missing)";
}

{
  const collect = (src: string) => { const diags: DirectiveDiag[] = []; const reps = collectEvalReplacements(src, { diags }); return { reps, diags }; };
  const check = (src: string) => { const { reps } = collect(src); return checkSource("/t/as-shape.js", src, pTrue, { inject: { replacements: reps.values, replacementTargets: reps.targets, asOverrides: reps.asValues, asOverrideTargets: reps.asTargets } }); };
  const sigOf = (r: { signatures: { name: string; display: string }[] }, fn: string) => r.signatures.find((s) => s.name === fn)?.display ?? "(missing)";
  it("不支持形态诊断且不登记；变量/return/export/解构照常生效", () => {
    const bads = [
      `export function f(xs) {\n  // @nudo:as shape({ a: number() })\n  for (const { a } of xs) { return a; }\n  return 0;\n}\n`,
      `export function f(x) {\n  // @nudo:as number()\n  g(x);\n  return 1;\n}\n`,
      `// @nudo:as number()\nexport function f() { return 1; }\n`,
    ];
    for (const src of bads) {
      const { reps, diags } = collect(src);
      expect(diags.filter((d) => d.code === "nudo:directive-syntax"), src).toHaveLength(1);
      expect(reps.asTargets, src).toHaveLength(0);
    }
    const varDecl = `export function f(content) {\n  // @nudo:as shape({ port: number(), host: string() })\n  const config = JSON.parse(content);\n  return config;\n}\n`;
    expect(collect(varDecl).diags.filter((d) => d.code === "nudo:directive-syntax")).toHaveLength(0);
    expect(collect(varDecl).reps.asTargets).toHaveLength(1);
    expect(sigOf(check(varDecl), "f")).toContain("{ port: number, host: string }");
    const ret = `export function f(content) {\n  // @nudo:as shape({ port: number() })\n  return JSON.parse(content);\n}\n`;
    expect(collect(ret).reps.asTargets).toHaveLength(1);
    const exp = `// @nudo:as number()\nexport const raw = 1;\n`;
    expect(collect(exp).reps.asTargets).toHaveLength(1);
    const destructure = `export function f(content) {\n  // @nudo:as shape({ port: number(), host: string() })\n  const { port, host } = JSON.parse(content);\n  return { port, host };\n}\n`;
    expect(collect(destructure).diags.filter((d) => d.code === "nudo:directive-syntax")).toHaveLength(0);
    expect(sigOf(check(destructure), "f")).toContain("{ port: number, host: string }");
  });
}
});


// ---------------------------------------------------------------------------
// dts 不发布调用点观测的字面量
// ---------------------------------------------------------------------------
describe("dts 不发布调用点观测的字面量", () => {
/**
 * `export --format dts` 把**一次调用点观测到的字面量**当成函数的
 * TS 声明发布：返回位的**对象槽字面量不拓宽** ⇒ 消费端 `tsc --strict` 对
 * **合法代码**报 TS2367（把 `{ a: number }` 谎报成 `{ a: 1 }`）。
 *
 * 修法：纯 `call@` 观测（没有 `@nudo:case` 断言 / 入口泛化）的返回位，对象槽
 * 里的标量字面量剥到基类型。带断言的 case 与入口泛化维持「嵌套精度保留」。
 */





  it("纯调用点观测剥到基类型；无调用点入口泛化保留嵌套精度", () => {
    const dts = generateDts(analyzeFile("/test/bug214.js", 'export function mk(n) {\n  return { a: n, b: "s" };\n}\n\nmk(1);\n'));
    const decl = dts.split("\n").find((l) => l.includes("export declare function mk")) ?? "";
    expect(decl).toBe("export declare function mk(n: number): { a: number; b: string };");
    expect(generateDts(analyzeFile("/test/bug214b.js", "export function one() {\n  return { a: 1 };\n}\n"))).toContain("{ a: 1 }");
  });

});


// ---------------------------------------------------------------------------
// core import 不得豁免 builder 声明头
// ---------------------------------------------------------------------------
describe("core import 不得豁免 builder 声明头", () => {
/**
 * `.nudo.ts` 侧车里**已有**的 `import { lit } from "@nudojs/core";`
 * 被当成「builder 已就位」⇒ 抑制掉 `declare const lit: …litC;` 声明头 ⇒
 * 产物里的 `lit(1)` 绑定到 core 的 **Term 构造器**（约束构建器叫 `litC`）
 * ⇒ `tsc --strict` 报 TS2322 / TS2345，而 `nudo check` 对该侧车判 OK
 * （缺陷对 nudo 完全隐形）。
 *
 * 修法：「已 import」判据比对 **core 导出名**（`coreExportNameOf`），只承认
 * 绑定的就是那个约束构建器；`import { lit }` 不豁免 ⇒ 走别名 + 声明头。
 */






let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nudo-bug-271-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// 带断言的 @nudo:case 是**域声明** ⇒ 字面量保留 ⇒ 生成段真的用到 `lit(`
const SRC = `/**
 * @nudo:case "c" (1) => 2
 */
export function f(x) {
  return x + 1;
}
`;

{
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "nudo-bug-271-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
  const SRC = `/**\n * @nudo:case "c" (1) => 2\n */\nexport function f(x) {\n  return x + 1;\n}\n`;
  it("已有 import { lit } 仍补 litC 声明（别名）；无该 import 时直接声明 lit", async () => {
    const file = join(dir, "lit.ts");
    writeFileSync(file, SRC);
    writeFileSync(join(dir, "lit.nudo.ts"), 'import { fn, lit } from "@nudojs/core";\n');
    const r = await emitContract(file, { mode: "update", all: true });
    expect(r.written).toContain("f");
    const after = readFileSync(join(dir, "lit.nudo.ts"), "utf-8");
    expect(after).toContain('typeof import("@nudojs/core").litC;');
    const alias = /declare const (_nudo_lit\w*): typeof import\("@nudojs\/core"\)\.litC;/.exec(after)?.[1];
    expect(alias).toBeDefined();
    expect(after).toContain(`${alias}(1)`);
    expect(after).not.toMatch(/(?<![A-Za-z0-9_$])lit\(1\)/);

    const file2 = join(dir, "lit2.ts");
    writeFileSync(file2, SRC);
    writeFileSync(join(dir, "lit2.nudo.ts"), "// empty sidecar\n");
    await emitContract(file2, { mode: "update", all: true });
    const after2 = readFileSync(join(dir, "lit2.nudo.ts"), "utf-8");
    expect(after2).toContain('declare const lit: typeof import("@nudojs/core").litC;');
    expect(after2).toContain("lit(1)");
  });
}
});

// ---------------------------------------------------------------------------
// 草稿 builder import ⊆ 真正被调用的 builder
// ---------------------------------------------------------------------------
describe("草稿 builder import ⊆ 真正被调用的 builder", () => {
/**
 * 草稿的 builder import 列表用**词边界**（`\bname\b`）扫 DSL ⇒
 * 仅仅因为观测对象的**字段名叫 `lit`** 就把 core 的 `lit`（**Term 构造器**，
 * 约束构建器叫 `litC`）拖进草稿 import ⇒ 与「只 import 草稿里实际用到的
 * builder」的自述直接相悖，且写出的绑定类型面是坏的。
 *
 * 修法：判据改为**调用位**（`name(`），名单取 core 的
 * `CONSTRAINT_BUILDER_NAMES`（单一真源）。
 */






let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nudo-bug-272-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function importLine(src: string): string {
  return /^import \{[^}]*\} from "@nudojs\/core";$/m.exec(src)?.[0] ?? "";
}

{
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "nudo-bug-272-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
  const importLine = (src: string) => /^import \{[^}]*\} from "@nudojs\/core";$/m.exec(src)?.[0] ?? "";
  it("字段名 lit/lam 都不会把 lit 拖进 import", async () => {
    for (const [name, field] of [["lit.ts", "lit"], ["lam.ts", "lam"]] as const) {
      const file = join(dir, name);
      writeFileSync(file, `export function f(o) {\n  return o.${field};\n}\nf({ ${field}: 1 });\n`);
      const r = await draftContract(file);
      const line = importLine(r.draftSource);
      expect(line, field).toContain("fn");
      expect(line, field).toContain("shape");
      expect(line, field).toContain("number");
      expect(line, field).not.toMatch(/(?<![\w$])lit(?![A-Za-z0-9_$])/);
      const dsl = r.draftSource.split("\n").filter((l) => /^export const f = /.test(l)).join("\n");
      expect(dsl, field).not.toMatch(/(?<![\w$])lit\s*\(/);
    }
  });
}
});

// ---------------------------------------------------------------------------
// （service 侧）— dts 面：数组解构的输入面是元组，不是对象
// ---------------------------------------------------------------------------
describe("（service 侧）— dts 面：数组解构的输入面是元组，不是对象", () => {
/**
 * （**service 侧**，dts 产物面）：**数组解构**形参的字段级侧车契约
 * 被聚合成**对象形状** ⇒ 产物的输入面与真实形参形态**完全颠倒**。
 *
 * 症状（改前）：`export function f7([a, b])` + 侧车契约 `fn({ a: number() })`
 * ⇒ dts 给出 `export declare function f7(_p0: { a: number }): number;`
 * —— 声明面说「参数是个**对象** `{ a }`」，而真实形参是个**数组**
 * ⇒ 消费方按 `{ a: number }` 写调用 ⇒ 与真实调用对不上。
 *
 * 根因：`packages/service/src/emit/dts-generator.ts` 的 `lookupContractSlot`
 * 把解构位的字段级契约条目一律聚合成 `{ k: "obj", slots }` ⇒ 数组解构
 * （契约按**元素下标**寻址）也被摊成对象。
 *
 * 修法：`DeclaredParam` 带上**模式种类**与**绑定名 → 下标**表；数组解构的
 * 字段级契约聚合成**元组**（元素位按下标寻址，未契约的位置留 `unknown`——
 * 无约束，不是 unknown），声明名渲染成**数组形态** `[ a, b ]`。
 *
 * 钉：
 * - 部分覆盖（契约只写 `a`）⇒ 形参类型是**元组**（不是对象）；
 * - 全覆盖（契约写 `a` 与 `b`）⇒ 形参类型是元组 + 声明名是 `[ a, b ]`；
 * - 负控制：**对象解构**的字段级契约仍聚合成**对象**（既有口径不变）。
 */






beforeEach(() => {
  resetAllAnalysisCaches();
});

const num = abs({ k: "prim", type: "number" }, undefined, undefined, "exact");
const str = abs({ k: "prim", type: "string" }, undefined, undefined, "exact");

/** dts 声明行（形参类型）。 */
function declOf(source: string, contractParams?: { name: string; abs: unknown }[]): string {
  const result = analyzeFile_____analyzer_ts("/test/bug394.ts", source);
  const fn = result.functions.find((f) => f.name === "f7")!;
  const proj = projectFunctionDts(
    fn,
    contractParams ? { params: contractParams as never } : undefined,
  );
  return proj.lines.find((l) => l.startsWith("export declare function")) ?? "";
}

const ARRAY_PATTERN = `export function f7([a, b]) { return a; }
f7([1, 2]);
`;

const OBJECT_PATTERN = `export function f7({ a, b }) { return a; }
f7({ a: 1, b: 2 });
`;

{
  beforeEach(() => { resetAllAnalysisCaches(); });
  const num = abs({ k: "prim", type: "number" }, undefined, undefined, "exact");
  const str = abs({ k: "prim", type: "string" }, undefined, undefined, "exact");
  const declOf = (source: string, contractParams?: { name: string; abs: unknown }[]): string => {
    const result = analyzeFile("/test/bug394.ts", source);
    const fn = result.functions.find((f) => f.name === "f7")!;
    const proj = projectFunctionDts(fn, contractParams ? { params: contractParams as never } : undefined);
    return proj.lines.find((l) => l.startsWith("export declare function")) ?? "";
  };
  const ARRAY_PATTERN = "export function f7([a, b]) { return a; }\nf7([1, 2]);\n";
  const OBJECT_PATTERN = "export function f7({ a, b }) { return a; }\nf7({ a: 1, b: 2 });\n";
  it("数组解构契约聚合成元组；对象解构仍是对象；无契约仍是观测面", () => {
    const partial = declOf(ARRAY_PATTERN, [{ name: "a", abs: num }]);
    expect(partial).toContain("[number, unknown]");
    expect(partial).not.toContain("{ a: number }");
    const full = declOf(ARRAY_PATTERN, [{ name: "a", abs: num }, { name: "b", abs: str }]);
    expect(full).toContain("[number, string]");
    expect(full).toContain("[ a, b ]");
    expect(declOf(OBJECT_PATTERN, [{ name: "a", abs: num }])).toContain("{ a: number }");
    expect(declOf(ARRAY_PATTERN)).toContain("number[]");
  });
}
});

// ---------------------------------------------------------------------------
// （产物半）— 形参表过滤 `this` 接收者标注
// ---------------------------------------------------------------------------
describe("（产物半）— 形参表过滤 `this` 接收者标注", () => {
/**
 * （**产物半**，service 侧）：TS 的 `this: T` 是**接收者标注**，不是
 * 运行时形参 —— 形参表多一槽 ⇒ **四个产物面同时失真**：
 * dts 多一个形参（消费方吃 TS2554 假红）、zod 多一个字面量槽 `"this"`
 * （对每一个真实调用值报假红）、standard 多一个幽灵导出 `<fn>_this`。
 *
 * 根因分层：
 * - **模型层**（core `formalParamsFromNodes` 的 Identifier 分支）：已排除名字
 * 为 `this` 的形参；
 * - **产物半**（本文件钉的）：`packages/service/src/analyzer-ast.ts` 的
 * `extractFormals` 是 service 侧**唯一的形参表入口**（dts / zod / standard /
 * case 四个产物面都从它取形参）⇒ 这里必须**兜底**过滤 `this`，并在过滤后
 * **重排 index**（index 是形参表内的位置 ⇒ 实参位靠它对齐）。
 *
 * 钉：
 * - `extractFormals` 不返回 `this` 形参、后续形参的 index 前移；
 * - dts 产物面保留 `this: T` 接收者子句（BUG-133；不是运行时形参）；
 * - 负控制：普通形参表不受影响（index 连续、`this` 之外的形参原样）。
 */







beforeEach(() => {
  resetAllAnalysisCaches();
});

/** 取源里第一个函数声明的节点。 */
function firstFnNode(source: string) {
  const file = parseSource(source);
  for (const stmt of file.program.body) {
    const node = stmt as { type: string; declaration?: { type: string } };
    if (node.type === "ExportNamedDeclaration" && node.declaration?.type === "FunctionDeclaration") {
      return node.declaration as never;
    }
  }
  throw new Error("no function declaration found");
}

const WITH_THIS = `export function withThis(this: { x: number }, a: number): number {
  return a;
}
`;

{
  beforeEach(() => { resetAllAnalysisCaches(); });
  const firstFnNode = (source: string) => {
    const file = parseSource(source);
    for (const stmt of file.program.body) {
      const node = stmt as { type: string; declaration?: { type: string } };
      if (node.type === "ExportNamedDeclaration" && node.declaration?.type === "FunctionDeclaration") return node.declaration as never;
    }
    throw new Error("no function declaration found");
  };
  const WITH_THIS = "export function withThis(this: { x: number }, a: number): number {\n  return a;\n}\n";
  it("extractFormals/ParamNames 不含 this 且 index 重排；普通表原样（nudo dts 面不发布 TS 专有接收者子句）", () => {
    const formals = extractFormals(firstFnNode(WITH_THIS));
    expect(formals.map((f) => (f.kind === "id" ? f.name : f.kind))).toEqual(["a"]);
    expect(formals.map((f) => f.index)).toEqual([0]);
    expect(extractParamNames(firstFnNode(WITH_THIS))).toEqual(["a"]);
    const dts = generateDts(analyzeFile("/test/bug397-dts.ts", WITH_THIS));
    // `this:` 接收者子句是 TypeScript 专有语法：`.ts` 输入的声明权威是 tsc
    // （`tsc --declaration` 才会发布接收者子句），nudo 通道只发布 JS 可表达
    // 的签名——不凭空补回接收者。
    expect(dts).not.toContain("this:");
    expect(dts).toContain("export declare function withThis(a: number): number;");
    const plain = extractFormals(firstFnNode("export function plain(a: number, b: string): string {\n  return b;\n}\n"));
    expect(plain.map((f) => f.index)).toEqual([0, 1]);
    expect(plain.map((f) => (f.kind === "id" ? f.name : f.kind))).toEqual(["a", "b"]);
  });

  it("`this : T` 的空格写法同样把 this 排除在形参表外（dts 面同样不发布接收者子句）", () => {
    // `\bthis\s*:`（不是裸子串 "this:"）：`this : T` 是合法 TS，形参表判据
    // 必须两种写法一致。
    const spaced = "export function withThis(this : { x: number }, a: number): number {\n  return a;\n}\n";
    const formals = extractFormals(firstFnNode(spaced));
    expect(formals.map((f) => (f.kind === "id" ? f.name : f.kind))).toEqual(["a"]);
    expect(formals.map((f) => f.index)).toEqual([0]);
    const dts = generateDts(analyzeFile("/test/bug397-dts-spaced.ts", spaced));
    expect(dts).not.toContain("this:");
    expect(dts).toContain("export declare function withThis(a: number): number;");
  });
}
});

// ---------------------------------------------------------------------------
// （service 侧）— 推断面：entry@ 实参按 TS 声明类型
// ---------------------------------------------------------------------------
describe("（service 侧）— 推断面：entry@ 实参按 TS 声明类型", () => {
/**
 * （**service 侧**）回归钉：`.ts` 源的**形参类型注解**必须进
 * 推断面（entry@ 实参）与产物面（dts 形参类型）。
 *
 * 背景（`tmp/bugs/14-service-eval.md` ）：`.ts` 源里写好的
 * `a: string` 从未进入推断 —— 解析层把注解删了（core 侧已修：注解文本以
 * 旁路 `nudoTypeText` 留在 AST 上，经 `FormalParam.tsType` 带出），但
 * **service 侧还有两处没接线**（本文件钉的就是这两处）：
 *
 * 1. `analyzer-orchestrate-uncached-cases.ts` 的 entry@ 兜底评估：入口实参
 * 写死 `anyAbs` ⇒ `nudo test` 的 entry@ 实参显示 any，且合法 TypeScript
 * 拿到「参数无约束」的假红（`a.toUpperCase()` on any）。
 * 2. `emit/dts-generator.ts` 的声明位：形参类型从 case 观测值取，注解被丢掉
 * ⇒ `.d.ts` 形参退化成 `unknown`（产物比它所生成的源更弱）。
 *
 * 口径（与既有约定对齐）：
 * - **推断面**：声明类型 → Abs 形状，只映射 JS 一等类型
 * （string/number/boolean/bigint/symbol）；别名/泛型/对象类型**不映射**
 * ⇒ 回落 any（不猜）。与 core `ts-type-shape.ts` 同表。
 * - **产物面声明位优先级**：手写契约（sidecar / @nudo:contract）>
 * TS 声明注解 > case 观测值（既有口径「声明位取侧车契约」不被破坏；
 * `Case:` 行仍是观测值）。
 * - **无注解 = 无变化**：`.js` 源 / 未标注形参 ⇒ 推断面仍 any、产物面仍走
 * 既有 case-widen。
 */







beforeEach(() => {
  resetAllAnalysisCaches();
});

/** entry@ 兜底 case（合成路径的函数只有这一个见证） */
function entryCase(fn: FunctionAnalysis) {
  const c = fn.cases.find((x) => x.name.startsWith("entry@"));
  expect(c).toBeDefined();
  return c!;
}

/** dts 声明行 */
function declOf(source: string, file = "/test/bug479-service.ts"): string {
  return (
    generateDts(analyzeFile_____analyzer_ts(file, source))
      .split("\n")
      .find((l) => l.startsWith("export declare function")) ?? ""
  );
}

const TS_UPPER = `export function upper(a: string): string {
  return a.toUpperCase();
}
`;

const JS_UPPER = `export function upper(a) {
  return a.toUpperCase();
}
`;

{
  beforeEach(() => { resetAllAnalysisCaches(); });
  const entryCase = (fn: FunctionAnalysis) => { const c = fn.cases.find((x) => x.name.startsWith("entry@")); expect(c).toBeDefined(); return c!; };
  const declOf = (source: string, file = "/test/bug479-service.ts"): string => generateDts(analyzeFile(file, source)).split("\n").find((l) => l.startsWith("export declare function")) ?? "";
  const TS_UPPER = "export function upper(a: string): string {\n  return a.toUpperCase();\n}\n";
  const JS_UPPER = "export function upper(a) {\n  return a.toUpperCase();\n}\n";
  it("TS 注解映射 entry@ 实参；复合类型也进形状面（别名等仍回落 any）", () => {
    const upper = analyzeFile("/test/bug479-entry.ts", TS_UPPER).functions.find((f) => f.name === "upper")!;
    expect(formatShape(entryCase(upper).argAbs[0]!)).toBe("string");
    const add = analyzeFile("/test/bug479-entry2.ts", "export function add(x: number, y: number): number {\n  return x + y;\n}\n").functions.find((f) => f.name === "add")!;
    expect(entryCase(add).argAbs.map((a) => formatShape(a))).toEqual(["number", "number"]);
    const flag = analyzeFile("/test/bug479-entry3.ts", "export function flag(b: boolean): boolean {\n  return !b;\n}\n").functions.find((f) => f.name === "flag")!;
    expect(formatShape(entryCase(flag).argAbs[0]!)).toBe("boolean");
    expect(formatShape(entryCase(upper).throwsAbs)).toBe("never");
    expect(formatShape(entryCase(upper).abs)).toBe("string");
    const len = analyzeFile("/test/bug479-entry5.ts", "export function len(a: string[]): number {\n  return a.length;\n}\n").functions.find((f) => f.name === "len")!;
    // BUG-036：数组注解不再退 any（旧口径 `string[]` 不在 5 个 primitive 表里）
    expect(formatShape(entryCase(len).argAbs[0]!)).toBe("string[]");
    const alias = analyzeFile("/test/bug479-entry6.ts", "export function pick(a: Record<string, number>): number {\n  return a.x;\n}\n").functions.find((f) => f.name === "pick")!;
    // `Record<string, number>` 是内建索引签名，不再回落 any。
    expect(formatShape(entryCase(alias).argAbs[0]!)).toBe("{ [k: string]: number }");
  });
}

describe("（service 侧）— 产物面：dts 形参保留 TS 注解", () => {
  beforeEach(() => { resetAllAnalysisCaches(); });
  const entryCase = (fn: FunctionAnalysis) => { const c = fn.cases.find((x) => x.name.startsWith("entry@")); expect(c).toBeDefined(); return c!; };
  const declOf = (source: string, file = "/test/bug479-service.ts"): string => generateDts(analyzeFile(file, source)).split("\n").find((l) => l.startsWith("export declare function")) ?? "";
  const TS_UPPER = "export function upper(a: string): string {\n  return a.toUpperCase();\n}\n";
  const JS_UPPER = "export function upper(a) {\n  return a.toUpperCase();\n}\n";
  it("string / string[] / 多形参 / rest / JSDoc 注解保留", () => {
    expect(declOf(TS_UPPER)).toContain("export declare function upper(a: string)");
    expect(declOf(TS_UPPER)).not.toContain("a: unknown");
    expect(declOf("export function len(a: string[]): number {\n  return a.length;\n}\n")).toContain("export declare function len(a: string[])");
    expect(declOf("export function add(x: number, y: number): number {\n  return x + y;\n}\n")).toContain("export declare function add(x: number, y: number)");
    expect(declOf("export function sum(...rest: number[]): number {\n  return rest.length;\n}\n")).toContain("...rest: number[]");
    const dts = generateDts(analyzeFile("/test/bug479-jsdoc.ts", TS_UPPER));
    expect(dts).toContain("@param a - string");
    expect(dts).not.toContain("@param a - unknown");
  });
});

describe("（service 侧）— 负控制：既有行为不得被波及", () => {
  beforeEach(() => { resetAllAnalysisCaches(); });
  const entryCase = (fn: FunctionAnalysis) => { const c = fn.cases.find((x) => x.name.startsWith("entry@")); expect(c).toBeDefined(); return c!; };
  const declOf = (source: string, file = "/test/bug479-service.ts"): string => generateDts(analyzeFile(file, source)).split("\n").find((l) => l.startsWith("export declare function")) ?? "";
  const TS_UPPER = "export function upper(a: string): string {\n  return a.toUpperCase();\n}\n";
  const JS_UPPER = "export function upper(a) {\n  return a.toUpperCase();\n}\n";
  it("js 无注解仍 any；dts unknown；ts 未标注仍 any；契约优先于注解；无契约注解生效", () => {
    const js = analyzeFile("/test/bug479-ctrl.js", JS_UPPER).functions.find((f) => f.name === "upper")!;
    expect(formatShape(entryCase(js).argAbs[0]!)).toBe("any");
    expect(formatShape(entryCase(js).throwsAbs)).toContain("TypeError");
    expect(declOf(JS_UPPER, "/test/bug479-ctrl.js")).toContain("export declare function upper(a: unknown)");
    const plain = analyzeFile("/test/bug479-ctrl2.ts", "export function plain(a): any {\n  return a;\n}\n").functions.find((f) => f.name === "plain")!;
    expect(formatShape(entryCase(plain).argAbs[0]!)).toBe("any");
    const fn = analyzeFile("/test/bug479-contract.ts", TS_UPPER).functions.find((f) => f.name === "upper")!;
    const withContract = projectFunctionDts(fn, { params: [{ name: "a", abs: numLit(1) }] }).lines.find((l) => l.startsWith("export declare function"))!;
    expect(withContract).toContain("a: number");
    expect(withContract).not.toContain("a: string");
    const noContract = projectFunctionDts(fn).lines.find((l) => l.startsWith("export declare function"))!;
    expect(noContract).toContain("a: string");
  });
});
});

// ---------------------------------------------------------------------------
// dts identifier is always a legal TS identifier
// ---------------------------------------------------------------------------
describe("dts identifier is always a legal TS identifier", () => {
/**
 * dts 投影不得产出非法 TS 标识符。
 *
 * 带 @nudo: 指令的类方法此前走**指令路径**，丢掉了顶层函数普查的
 * noDeclaration 分类 ⇒ dts 投影把作用域名 "C.m" 直接当函数名，产出
 * `export declare function C.m(x: number): unknown;`——tsc 报 TS1005 语法错，
 * 生成的 .d.ts 不可用（zod / standard / guard 三个面都清洗成 C_m*）。
 *
 * 本测试锁住：
 * ① 指令路径继承 noDeclaration 分类（与非指令路径同口径）
 * ② dts 投影出的函数名恒为合法 TS 标识符（双保险：非法名一律清洗）
 */





const CLASS_METHOD_WITH_DIRECTIVE = `export class C {
  /**
   * @nudo:case "m1" (1) => 2
   */
  m(x) { return x + 1; }
}
`;

{
  const CLASS_METHOD_WITH_DIRECTIVE = `export class C {\n  /**\n   * @nudo:case "m1" (1) => 2\n   */\n  m(x) { return x + 1; }\n}\n`;
  it("指令路径继承 noDeclaration；dts 清洗点号；防御门同样清洗", () => {
    const r = analyzeFile("/t/b494/class-method.js", CLASS_METHOD_WITH_DIRECTIVE);
    const fn = r.functions.find((f) => f.name === "C.m")!;
    expect(fn).toBeDefined();
    expect(fn.noDeclaration).toBe(true);
    const proj = projectFunctionDts(fn);
    const decl = proj.lines.find((l) => l.includes("export declare function"))!;
    expect(decl).toMatch(/export declare function C_m\b/);
    expect(proj.lines.join("\n")).not.toMatch(/C\.m/);
    const illegal: FunctionAnalysis = { name: "C.m", loc: { start: { line: 1, column: 0 }, end: { line: 1, column: 0 } }, paramNames: ["x"], cases: [{ name: "entry@L2", argAbs: [], abs: { shape: { k: "prim", type: "number" } } as never, throwsAbs: { shape: { k: "never" } } as never }] };
    const defensive = projectFunctionDts(illegal).lines.find((l) => l.includes("export declare function"))!;
    expect(defensive).toMatch(/export declare function C_m\b/);
  });
}
});

// ---------------------------------------------------------------------------
// 族 54 · service 协议面
// ---------------------------------------------------------------------------
describe("service 协议面", () => {
/**
 * 族 54 · service **协议面**（3 条缺口）的钉。
 *
 * 第 1 条 —— env 模板族的扩展名表（`isEnvTemplatePath`）：
 * env 模板族 = `.env.<ext>` / `mock-<name>.<ext>` / `<name>.mock.<ext>`，
 * **三支同表**：`js / mjs / ts / cjs / cts / mts`（族 21 遗留 697：mock 两支
 * 曾只认 `js|mjs|ts` ⇒ `mock-foo.cjs` / `fs.mock.cts` 这类模板改动不进 watch
 * 门禁 ⇒ 不触发依赖源文件复分析）。
 * mock 前缀支锚在 **basename** 起点（绝对路径的 `/` 或相对路径的起点）。
 *
 * 第 2 条 —— hover 的 throws 段（service 侧可观测面）：
 * hover 只读 case 台账的 throws 证据（`AnalysisResult.functions[].cases[].throwsAbs`）
 * ⇒ service 必须**产出**这份证据。两种状态下此前拿不到函数级 throws 域
 * （check 签名行口径 = 入口求值的 hard throw ∪ soft may-throw）：
 * ① **有调用点见证**：`settleEntryOnlyCandidates` 把 `entry@` 见证连同 throws
 * 证据一起撤掉、改由 `call@` 见证承担调用点域 ⇒ 证据随见证一起消失；
 * ② **选中 case**：被选函数**不生成 `entry@` 见证**（域由选中的那条 case 声明）
 * ⇒ 函数级 throws 域在 case 台账里无处安放。
 * 修复后：证据并进该函数**已有**的见证 ⇒ 见证数不变、推断域不变（产物面不动）。
 *
 * 第 3 条 —— `migrate verify` 库面整批 abort：**缺陷不在 service 包**。
 * 取证（见报告）：`migrateVerify`（`packages/nudojs/src/migrate.ts`）**已经**
 * 逐文件隔离（同目标内部分文件语法错 ⇒ 失败文件记 `analysis-error`、成功文件
 * 照常返回）；仍整批 abort 的是同族的 `migrateStrip`（696 的库面半边）。
 * 两处都在 nudojs 包 ⇒ 不在本片（service）范围，本钉不含该例。
 */







/** env 模板族的扩展名表（三支同表）。 */
const ENV_TEMPLATE_EXTS = ["js", "mjs", "ts", "cjs", "cts", "mts"] as const;

{
  const ENV_TEMPLATE_EXTS = ["js", "mjs", "ts", "cjs", "cts", "mts"] as const;
  it("env 模板族扩展名：三支同表、basename 锚定、非模板负控", () => {
    for (const ext of ENV_TEMPLATE_EXTS) {
      expect(isEnvTemplatePath(`/env/mock-fs.${ext}`), ext).toBe(true);
      expect(isEnvTemplatePath(`/env/fs.mock.${ext}`), ext).toBe(true);
      expect(isEnvTemplatePath(`/env/custom.env.${ext}`), ext).toBe(true);
    }
    expect(isEnvTemplatePath("mock-fs.js")).toBe(true);
    expect(isEnvTemplatePath("fs.mock.js")).toBe(true);
    for (const p of ["/env/lib.js","/env/lib.ts","/env/lib.mjs","/env/mock-fs.json","/env/fs.mock.json","/env/custom.env.json","/env/mock-fs.d.txt","/env/mock-dir/lib.js","/env/not-mock-fs.js","/env/fs.mockish.js"]) {
      expect(isEnvTemplatePath(p), p).toBe(false);
    }
  });

  it("函数级 throws 证据：调用点/模块级/选中 case 都有，entry@ 负控不变", () => {
    const MAY_THROW_SRC = "export function risky(x) {\n  return x.foo;\n}\n";
    const callsiteSrc = `${MAY_THROW_SRC}export function run() {\n  return risky({});\n}\n`;
  {
      const dir = tmpProject("nudo-bug54-callsite-", { "main.js": callsiteSrc });
      const r = analyzeFile(`${dir}/main.js`, callsiteSrc);
      const fn = r.functions.find((f) => f.name === "risky")!;
      expect(fn.cases.map((c) => c.name)).toEqual(["call@L5"]);
      expect(fn.entryThrowsAbs).toBeDefined();
      expect(fn.entryThrowsAbs!.shape.k).not.toBe("never");
      expect(formatThrowsAbs(fn.entryThrowsAbs!)).toBe("TypeError");
      expect(fn.cases[0]!.throwsAbs.shape.k).toBe("never");
      expect(formatShape(fn.combinedAbs!)).toBe("undefined");
  }
  {
      const src = `${MAY_THROW_SRC}risky({});\n`;
      const dir = tmpProject("nudo-bug54-toplevel-", { "top.js": src });
      const r = analyzeFile(`${dir}/top.js`, src);
      const fn = r.functions.find((f) => f.name === "risky")!;
      expect(fn.cases.map((c) => c.name)).toEqual(["call@L4"]);
      expect(formatThrowsAbs(fn.entryThrowsAbs!)).toBe("TypeError");
      expect(fn.cases[0]!.throwsAbs.shape.k).toBe("never");
      expect(formatShape(fn.combinedAbs!)).toBe("undefined");
  }
  {
      const src = '/**\n * @nudo:case "c1" (1) => number()\n */\nexport function risky(x) {\n  return x.foo;\n}\n';
      const dir = tmpProject("nudo-bug54-selected-", { "sel.js": src });
      const r = analyzeFile(`${dir}/sel.js`, src, new Map([["risky", 0]]), undefined, undefined, "selected");
      const fn = r.functions.find((f) => f.name === "risky")!;
      expect(fn.cases.map((c) => c.name)).toEqual(["c1"]);
      expect(formatThrowsAbs(fn.entryThrowsAbs!)).toBe("TypeError");
      expect(formatShape(fn.combinedAbs!)).toBe("undefined");
  }
  {
      const dir = tmpProject("nudo-bug54-entry-", { "entry.js": MAY_THROW_SRC });
      const r = analyzeFile(`${dir}/entry.js`, MAY_THROW_SRC);
      const fn = r.functions.find((f) => f.name === "risky")!;
      expect(fn.cases.map((c) => c.name)).toEqual(["entry@L1"]);
      expect(formatThrowsAbs(fn.cases[0]!.throwsAbs)).toBe("TypeError");
      expect(formatShape(fn.combinedAbs!)).toBe("any");
  }
  });
}
});




// ---------------------------------------------------------------------------
// defineEnv() 契约违约必须可见
// ---------------------------------------------------------------------------
describe("defineEnv() 契约违约必须可见", () => {
/**
 * path 型 env 文件违反 `defineEnv()` 契约（不导出 / 不是函数 /
 * 抛异常 / 返回非 {globals}）⇒ **零 env 诊断** ⇒ env 静默失效 ⇒ 用户代码被
 * 判「必然抛 ReferenceError」（假红），而同目录里**语法错**的 env 文件
 * 反而有 nudo:env-unresolved 警告（口径分裂）。
 *
 * 契约：四种违约形态各给一条明确诊断（复用 nudo:env-unresolved 通道），
 * 诊断必须点名 env 文件；契约满足时不得有该告警（负控制）。
 */







beforeEach(() => {
  clearPathEnvCaches();
});

/** 违约形态 → 期望诊断片段 */
const VIOLATIONS: Array<{ name: string; src: string; expect: string }> = [
  {
    name: "不导出 defineEnv",
    src: "export const notDefine = 1;\n",
    expect: "must export a defineEnv() function",
  },
  {
    name: "defineEnv 不是函数",
    src: "export const defineEnv = 42;\n",
    expect: "must export a defineEnv() function",
  },
  {
    name: "defineEnv 抛异常",
    src: 'export function defineEnv() { throw new Error("boom"); }\n',
    expect: "defineEnv() threw: boom",
  },
  {
    name: "返回 null",
    src: "export function defineEnv() { return null; }\n",
    expect: "must return { globals }",
  },
  {
    name: "返回 7",
    src: "export function defineEnv() { return 7; }\n",
    expect: "must return { globals }",
  },
  {
    name: "返回 {}（无 globals）",
    src: "export function defineEnv() { return {}; }\n",
    expect: "must return { globals }",
  },
];

{
  beforeEach(() => { clearPathEnvCaches(); });
  const VIOLATIONS = [
    { name: "不导出 defineEnv", src: "export const notDefine = 1;\n", expect: "must export a defineEnv() function" },
    { name: "defineEnv 不是函数", src: "export const defineEnv = 42;\n", expect: "must export a defineEnv() function" },
    { name: "defineEnv 抛异常", src: 'export function defineEnv() { throw new Error("boom"); }\n', expect: "defineEnv() threw: boom" },
    { name: "返回 null", src: "export function defineEnv() { return null; }\n", expect: "must return { globals }" },
    { name: "返回 7", src: "export function defineEnv() { return 7; }\n", expect: "must return { globals }" },
    { name: "返回 {}（无 globals）", src: "export function defineEnv() { return {}; }\n", expect: "must return { globals }" },
  ];
  it("六种违约各一条诊断点名 env 文件；结构违约装载期即报；契约满足/语法错负控", async () => {
    for (const v of VIOLATIONS) {
      const dir = tmpProject("nudo-bug-937-");
      const envFile = join(dir, "myenv.mjs");
      writeFileSync(envFile, v.src, "utf-8");
      await preloadPathEnvs(["./myenv.mjs"], dir);
      const loaded = loadEnvs(["./myenv.mjs"], createEnvironment(), dir);
      expect(Object.keys(loaded.globals), v.name).toHaveLength(0);
      const errs = getPathEnvLoadErrors(dir);
      expect(errs, v.name).toHaveLength(1);
      expect(errs[0]!.path, v.name).toBe(envFile);
      expect(errs[0]!.error, v.name).toContain(v.expect);
    }
    for (const src of ["export const notDefine = 1;\n", "export const defineEnv = 42;\n"]) {
      const dir = tmpProject("nudo-bug-937-struct-");
      const envFile = join(dir, "myenv.mjs");
      writeFileSync(envFile, src, "utf-8");
      await preloadPathEnvs(["./myenv.mjs"], dir);
      const errs = getPathEnvLoadErrors(dir);
      expect(errs).toHaveLength(1);
      expect(errs[0]!.path).toBe(envFile);
      expect(errs[0]!.error).toContain("must export a defineEnv() function");
    }
  {
      const dir = tmpProject("nudo-bug-937-ok-");
      writeFileSync(join(dir, "myenv.mjs"), 'import { numLit } from "@nudojs/core";\nexport function defineEnv() {\n  return { globals: { MAGIC: numLit(42) } };\n}\n', "utf-8");
      await preloadPathEnvs(["./myenv.mjs"], dir);
      expect(getPathEnvLoadErrors(dir)).toHaveLength(0);
      const loaded = loadEnvs(["./myenv.mjs"], createEnvironment(), dir);
      expect(formatShape(loaded.globals.MAGIC!)).toBe("42");
  }
  {
      const dir = tmpProject("nudo-bug-937-syntax-");
      writeFileSync(join(dir, "myenv.mjs"), "export function defineEnv( {\n", "utf-8");
      await preloadPathEnvs(["./myenv.mjs"], dir);
      const errs = getPathEnvLoadErrors(dir);
      expect(errs).toHaveLength(1);
      expect(errs[0]!.error).not.toContain("must export a defineEnv()");
  }
  });
}
});

// ---------------------------------------------------------------------------
// 契约字段名 __proto__：签名 / dts 两个面
// ---------------------------------------------------------------------------
describe("契约字段名 __proto__ 的跨面保留", () => {
  const c = shape({ own: number(), ["__proto__"]: shape({ z: number() }) });
  const entry = constraintToEntryAbs(c, "p");
  it("签名文本 / dts 形参都保留该键（不丢成原型）", () => {
    expect(formatShape(entry)).toBe("{ own: number, __proto__: { z: number } }");
    const result = analyzeFile("/t/proto-face.js", "export function take(p) { return p.own; }\n");
    const fn = result.functions.find((f) => f.name === "take")!;
    const lines = projectFunctionDts(fn, {
      params: [{ name: "p", abs: entry }],
      return: constraintToEntryAbs(number(), "r"),
    }).lines;
    expect(lines.join("\n")).toContain('p: { own: number; ["__proto__"]: { z: number } }');
  });
});

// ---------------------------------------------------------------------------
// 解构形参里的 __proto__ 源键（dts / 契约位查找 / 幻影键）
// ---------------------------------------------------------------------------
describe("解构形参里的 __proto__ 源键", () => {
  const src =
    'export function pick({ own, ["__proto__"]: pv, ["zz"]: zv }) { return own + pv.z + zv.z; }\n';
  const face = {
    params: [
      { name: "own", abs: constraintToEntryAbs(number(), "own") },
      { name: "pv", abs: constraintToEntryAbs(shape({ z: number() }), "pv") },
      { name: "zv", abs: constraintToEntryAbs(shape({ z: number() }), "zv") },
    ],
    return: constraintToEntryAbs(number(), "r"),
  };
  it("dts 形参渲染源键 __proto__；契约位查找不产生 [object Object] 幻影键", () => {
    const result = analyzeFile("/t/proto-destructure.js", src);
    const fn = result.functions.find((f) => f.name === "pick")!;
    const decl = declaredParams(fn)[0]!;
    expect(Object.hasOwn(decl.propKey, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(decl.propKey)).toBeNull();
    const hit = lookupContractSlot(decl, decl.name, contractParamMap(face));
    expect(hit.keys).toContain("__proto__");
    expect(hit.keys).not.toContain("[object Object]");
    const slots = (hit.abs!.shape as { k: "obj"; slots: Record<string, unknown> }).slots;
    expect(Object.getPrototypeOf(slots)).toBeNull();
    expect(Object.keys(slots)).toEqual(["own", "__proto__", "zz"]);
    expect(bindingPatternText(decl)).toBe("{ own, __proto__: pv, zz: zv }");
    const dts = projectFunctionDts(fn, face).lines.join("\n");
    expect(dts).toContain(
      'export declare function pick({ own, __proto__: pv, zz: zv }: { own: number; ["__proto__"]: { z: number }; zz: { z: number } }): number;',
    );
  });
});

// ---------------------------------------------------------------------------
// 点路径契约并入既有子树时的槽表复制
// ---------------------------------------------------------------------------
describe("嵌套契约槽的子树复制", () => {
  it("insertNestedSlot 并入既有子树时按自有属性复制槽表（__proto__ 不落原型）", () => {
    const slots: Record<string, { value: Abs }> = Object.create(null);
    insertNestedSlot(slots, ["card", "own"], constraintToEntryAbs(number(), "own"));
    insertNestedSlot(
      slots,
      ["card", "__proto__"],
      constraintToEntryAbs(shape({ w: number() }), "m"),
    );
    const card = (slots.card!.value.shape as { k: "obj"; slots: Record<string, { value: Abs }> })
      .slots;
    expect(Object.getPrototypeOf(card)).toBeNull();
    expect(Object.keys(card)).toEqual(["own", "__proto__"]);
    insertNestedSlot(slots, ["card", "__proto__", "z"], constraintToEntryAbs(number(), "z"));
    const card2 = (slots.card!.value.shape as { k: "obj"; slots: Record<string, { value: Abs }> })
      .slots;
    const protoSlot = (
      card2["__proto__"]!.value.shape as { k: "obj"; slots: Record<string, { value: Abs }> }
    ).slots;
    expect(Object.getPrototypeOf(protoSlot)).toBeNull();
    expect(Object.keys(protoSlot)).toEqual(["w", "z"]);
  });
});

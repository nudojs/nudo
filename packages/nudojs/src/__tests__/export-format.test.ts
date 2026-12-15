/**
 * export 格式/方言决策纯函数；dts 权威决策（tsc 声明发射 / nudo 推断回落）、
 * 导出面裁剪、nudo 证据 JSDoc 叠加。
 */
import { describe, it, expect } from "vitest";
import * as ts from "typescript";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { errorTypeAbs } from "@nudojs/core/internal";
import { tmpProject } from "./helpers/tmp-project.ts";
import {
  DTS_AUTHORITY_FALLBACK_REASONS,
  createDtsEvidence,
  dtsThrowsNotes,
  fitDeclarationsToModule,
  inMemoryProgramOptions,
  overlayNudoEvidence,
  resolveDtsAuthority,
  tsOnlyExportNames,
} from "../commands/export/dts-authority.ts";
import type { EffectiveContract } from "@nudojs/core";
import type { FunctionAnalysis } from "@nudojs/service";
import {
  EXPORT_FORMATS,
  SCHEMA_DIALECTS,
  normalizeDialect,
  normalizeExportFormat,
  schemaDialectOf,
  schemaFileName,
  wantsSchema,
  wantsStandard,
} from "../export-format.ts";

describe("normalizeExportFormat", () => {
  it.each(EXPORT_FORMATS)("accepts %s", (f) => {
    expect(normalizeExportFormat(f)).toBe(f);
  });

  it.each(["", "Schema", "dts2", "alll", "json"])("rejects %s", (f) => {
    expect(normalizeExportFormat(f)).toBeUndefined();
  });
});

describe("normalizeDialect", () => {
  it("undefined → undefined", () => {
    expect(normalizeDialect(undefined)).toBeUndefined();
  });

  it.each(SCHEMA_DIALECTS)("accepts %s", (d) => {
    expect(normalizeDialect(d)).toBe(d);
  });

  it.each(["", "Zod", "json-schema", "foo"])("rejects %s", (d) => {
    expect(normalizeDialect(d)).toBeUndefined();
  });
});

describe("wantsSchema / wantsStandard", () => {
  it("schema and all want schema", () => {
    expect(wantsSchema("schema")).toBe(true);
    expect(wantsSchema("all")).toBe(true);
    expect(wantsSchema("standard")).toBe(false);
    expect(wantsSchema("guard")).toBe(false);
    expect(wantsSchema("dts")).toBe(false);
  });

  it("standard and all want standard", () => {
    expect(wantsStandard("standard")).toBe(true);
    expect(wantsStandard("all")).toBe(true);
    expect(wantsStandard("schema")).toBe(false);
    expect(wantsStandard("guard")).toBe(false);
    expect(wantsStandard("dts")).toBe(false);
  });
});

describe("schemaDialectOf", () => {
  it("defaults to zod when dialect omitted", () => {
    expect(schemaDialectOf("schema", undefined)).toBe("zod");
    expect(schemaDialectOf("all", undefined)).toBe("zod");
  });

  it("keeps explicit dialect", () => {
    expect(schemaDialectOf("schema", "zod")).toBe("zod");
  });
});

describe("schemaFileName", () => {
  it("builds dialect-suffixed name", () => {
    expect(schemaFileName("app", "zod")).toBe("app.nudo.schema.zod.ts");
  });
});

describe("resolveDtsAuthority", () => {
  const REASONS = DTS_AUTHORITY_FALLBACK_REASONS;
  /** 根文件只存在于内存里的虚拟工程路径（向上没有 tsconfig） */
  const VIRTUAL = "/nudo-virtual-project/src";
  const TS_SOURCE = "export function add(a: number, b: number): number { return a + b; }\n";
  const realTypescript = (): typeof ts => ts;
  /** 加载器一被调用就炸：用来钉「这类输入不加载 typescript」 */
  const neverLoad = (): typeof ts => {
    throw new Error("typescript must not be loaded for this input");
  };

  it("JS 输入只有 nudo 推断一条路：auto / nudo 不加载 typescript、不带原因", () => {
    for (const requested of ["auto", "nudo"] as const) {
      expect(resolveDtsAuthority(`${VIRTUAL}/add.js`, TS_SOURCE, requested, neverLoad)).toEqual({
        authority: "nudo",
        typescriptInput: false,
      });
      expect(resolveDtsAuthority(`${VIRTUAL}/add.cjs`, TS_SOURCE, requested, neverLoad)).toEqual({
        authority: "nudo",
        typescriptInput: false,
      });
    }
  });

  it("JS 输入显式请求 tsc ⇒ 仍走 nudo 推断、原因 javascript input、不加载 typescript", () => {
    expect(resolveDtsAuthority(`${VIRTUAL}/add.mjs`, TS_SOURCE, "tsc", neverLoad)).toEqual({
      authority: "nudo",
      typescriptInput: false,
      reason: REASONS.javascriptInput,
    });
  });

  it("TS 输入、typescript 解析不到 ⇒ fail-closed（不冒充 TS 声明面）", () => {
    expect(resolveDtsAuthority(`${VIRTUAL}/add.ts`, TS_SOURCE, "auto", () => undefined)).toEqual({
      authority: "failed",
      reason: REASONS.typescriptUnresolvable,
    });
  });

  it("TS 输入显式请求 nudo ⇒ 原因 requested by --dts-authority nudo，并带上 typescript（有效性闸门要用）", () => {
    const plan = resolveDtsAuthority(`${VIRTUAL}/add.ts`, TS_SOURCE, "nudo", realTypescript);
    expect(plan).toMatchObject({
      authority: "nudo",
      typescriptInput: true,
      reason: REASONS.requestedNudo,
    });
    expect(plan.authority === "nudo" && plan.ts).toBe(ts);
  });

  it("TS 源、typescript 可解析 ⇒ tsc 声明发射是权威；未导出的局部声明不进声明", () => {
    const source =
      "function helper(x: number): number { return x; }\n" +
      "export function add(a: number): number { return helper(a); }\n";
    const plan = resolveDtsAuthority(`${VIRTUAL}/add.ts`, source, "auto", realTypescript);
    expect(plan).toMatchObject({ authority: "tsc", typeErrorCount: 0 });
    expect(plan.authority === "tsc" && plan.text).toBe(
      "export declare function add(a: number): number;\n",
    );
  });

  it("TS 的 `export = f` 是另一种语句：留在 tsc 权威（原样发射）", () => {
    const plan = resolveDtsAuthority(
      `${VIRTUAL}/eq.ts`,
      "function f(x: number): number { return x; }\nexport = f;\n",
      "auto",
      realTypescript,
    );
    expect(plan).toMatchObject({ authority: "tsc" });
    expect(plan.authority === "tsc" && plan.text).toBe(
      "declare function f(x: number): number;\nexport = f;\n",
    );
  });

  it("TS 源带 CommonJS 风格出口（module.exports = / exports.k =）⇒ 不作权威：nudo 推断 + 原因 commonjs-style typescript input", () => {
    for (const cjsTail of ["module.exports = { f };\n", "module.exports.f = f;\n", "exports.f = f;\n"]) {
      const plan = resolveDtsAuthority(
        `${VIRTUAL}/cjs.ts`,
        `export function f(x: number): number { return x; }\n${cjsTail}`,
        "auto",
        realTypescript,
      );
      expect(plan).toMatchObject({
        authority: "nudo",
        typescriptInput: true,
        reason: REASONS.commonjsStyleInput,
      });
    }
  });

  it("源有语法错误 ⇒ tsc 的残缺声明不可信：fail-closed + 原因 emit failed: TSxxxx", () => {
    const plan = resolveDtsAuthority(
      `${VIRTUAL}/broken.ts`,
      "export function f( { return 1; }\n",
      "auto",
      realTypescript,
    );
    expect(plan).toMatchObject({ authority: "failed" });
    const reason = plan.authority === "failed" ? plan.reason : undefined;
    expect(reason).toMatch(/^emit failed: TS\d+: /);
  });

  it("声明发射自己报 error（匿名类表达式带私有成员 ⇒ TS4094）⇒ 不再发一份残缺声明：fail-closed + 原因 emit failed: TS4094", () => {
    const plan = resolveDtsAuthority(
      `${VIRTUAL}/anon.ts`,
      "export const C = class { private x = 1; };\n",
      "auto",
      realTypescript,
    );
    expect(plan).toMatchObject({ authority: "failed" });
    const reason = plan.authority === "failed" ? plan.reason : undefined;
    expect(reason).toMatch(/^emit failed: TS4094: /);
  });

  it("类型错误不阻断声明发射：仍是 tsc 权威，错误数报给调用方", () => {
    const plan = resolveDtsAuthority(
      `${VIRTUAL}/missing.ts`,
      "export function f(): Missing { return 1; }\n",
      "auto",
      realTypescript,
    );
    expect(plan).toMatchObject({ authority: "tsc", typeErrorCount: 1 });
    expect(plan.authority === "tsc" && plan.text).toBe(
      "export declare function f(): Missing;\n",
    );
  });

  it("最近 tsconfig 命中的声明文件（全局声明 / 模块增补）进程序：推断出的类型与 `tsc -p` 一致", () => {
    const dir = tmpProject("nudo-dts-ambient-", {
      "tsconfig.json": JSON.stringify({
        compilerOptions: { strict: true, module: "esnext", moduleResolution: "bundler", noEmit: true },
        include: ["."],
      }),
      "env.d.ts":
        'declare const __DEV__: boolean;\n' +
        'declare module "*.svg" {\n  const src: string;\n  export default src;\n}\n',
      "app.ts":
        'import logo from "./logo.svg";\n' +
        'export const mode = __DEV__ ? "dev" : "prod";\n' +
        "export const asset = logo;\n",
    });
    const plan = resolveDtsAuthority(
      join(dir, "app.ts"),
      readFileSync(join(dir, "app.ts"), "utf-8"),
      "auto",
      realTypescript,
    );
    expect(plan).toMatchObject({ authority: "tsc", typeErrorCount: 0 });
    expect(plan.authority === "tsc" && plan.text).toBe(
      'export declare const mode: string;\nexport declare const asset: string;\n',
    );
  });

  it("工程配置自身的错误（引用没装的 @types 包）不是这个文件的类型错误：不进 typeErrorCount", () => {
    const dir = tmpProject("nudo-dts-config-error-", {
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          strict: true,
          module: "esnext",
          moduleResolution: "bundler",
          noEmit: true,
          types: ["not-an-installed-types-package"],
        },
        include: ["."],
      }),
      "app.ts": "export function f(): Missing { return 1; }\n",
      "ok.ts": "export function g(x: number): number { return x; }\n",
    });
    const withFileError = resolveDtsAuthority(
      join(dir, "app.ts"),
      readFileSync(join(dir, "app.ts"), "utf-8"),
      "auto",
      realTypescript,
    );
    expect(withFileError).toMatchObject({ authority: "tsc", typeErrorCount: 1 });
    const clean = resolveDtsAuthority(
      join(dir, "ok.ts"),
      readFileSync(join(dir, "ok.ts"), "utf-8"),
      "auto",
      realTypescript,
    );
    expect(clean).toMatchObject({ authority: "tsc", typeErrorCount: 0 });
    expect(clean.authority === "tsc" && clean.text).toBe(
      "export declare function g(x: number): number;\n",
    );
  });
});

describe("tsOnlyExportNames", () => {
  const FILE = "/nudo-virtual-project/src/x.ts";
  const SRC = `export interface Pub { a: number }
interface Priv { b: number }
export type Alias = string;
type Hidden = number;
export enum En { A }
enum Inner { B }
export namespace Ns { export const x = 1 }
export import Imp = require("node:util")
export type { Pub as Renamed }
export { type Priv as Repriv }
export function f(x: Pub): Alias { return "s" }
export const v = 1
export default interface Def { ok: boolean }
`;

  it("顶层导出的 interface / type 别名 / enum / namespace / `export import =` 与类型再导出都在内；未导出的与值导出不在内", () => {
    expect(tsOnlyExportNames(SRC, FILE, ts)).toEqual([
      "Pub",
      "Alias",
      "En",
      "Ns",
      "Imp",
      "Renamed",
      "Repriv",
      "Def",
    ]);
  });

  it("值默认导出与 `export = X` 不算 TS 专有导出", () => {
    expect(tsOnlyExportNames("export default { a: 1 }\n", FILE, ts)).toEqual([]);
    expect(tsOnlyExportNames("const f = () => 1\nexport = f\n", FILE, ts)).toEqual([]);
  });

  it("没有可用的 typescript ⇒ 空表（无从扫描，不报未发布）", () => {
    expect(tsOnlyExportNames(SRC, FILE, undefined)).toEqual([]);
  });
});

describe("inMemoryProgramOptions", () => {
  it("作废一切往磁盘写产物 / 增量的设置（含 tsconfig 的 outFile 合并输出）", () => {
    const options = inMemoryProgramOptions({
      strict: true,
      outFile: "./dist/all.js",
      outDir: "./dist",
      declarationDir: "./types",
      tsBuildInfoFile: "./dist/tsconfig.tsbuildinfo",
      incremental: true,
      composite: true,
      declarationMap: true,
      sourceMap: true,
    });
    expect(options).not.toHaveProperty("outFile");
    expect(options).not.toHaveProperty("outDir");
    expect(options).not.toHaveProperty("declarationDir");
    expect(options).not.toHaveProperty("tsBuildInfoFile");
    expect(options).toMatchObject({
      strict: true,
      noEmit: true,
      declaration: false,
      emitDeclarationOnly: false,
      sourceMap: false,
      declarationMap: false,
      incremental: false,
      composite: false,
    });
  });
});

describe("fitDeclarationsToModule", () => {
  const realTypescript = (): typeof ts => ts;

  it("未导出的局部声明：被保留声明引用的留下、没人引用的剔除；被引用的 import / 类型位导出 / 模块标记保留", () => {
    const fitted = fitDeclarationsToModule(
      [
        'import { A } from "./a.js";',
        "export declare function keep(): A;",
        "interface Helper {",
        "    x: number;",
        "}",
        "interface Unused {",
        "    y: number;",
        "}",
        "export declare function usesHelper(): Helper;",
        "export declare type T = string;",
        "export {};",
        "",
      ].join("\n"),
      (name) => name === "keep" || name === "usesHelper",
      realTypescript(),
    );
    expect(fitted.unselected).toEqual([]);
    expect(fitted.text).toBe(
      [
        'import { A } from "./a.js";',
        "export declare function keep(): A;",
        "interface Helper {",
        "    x: number;",
        "}",
        "export declare function usesHelper(): Helper;",
        "export declare type T = string;",
        "export {};",
      ].join("\n"),
    );
  });

  it("导出名不在导出面上的值导出 ⇒ 记入 unselected（语句留着，文本仍是完整声明）；类型位导出不算", () => {
    const fitted = fitDeclarationsToModule(
      [
        "export declare function keep(): Secret;",
        "export declare function drop(): void;",
        "export declare const offFace: 1;",
        "interface Secret {",
        "    ok: 1;",
        "}",
        "",
      ].join("\n"),
      (name) => name === "keep",
      realTypescript(),
    );
    expect(fitted.unselected).toEqual(["drop", "offFace"]);
    expect(fitted.text).toContain("export declare function drop(): void;");
    expect(fitted.text).toContain("export declare const offFace: 1;");
    expect(fitted.text).toContain("interface Secret {");
  });

  it("只剩 import 与空 `export {}` 标记 ⇒ 零产物", () => {
    const fitted = fitDeclarationsToModule(
      'import { A } from "./a.js";\nexport {};\n',
      () => true,
      realTypescript(),
    );
    expect(fitted).toEqual({ text: "", unselected: [] });
  });

  it("`declare namespace` 增补（没有导出名的 ambient 容器）整块保留：全局增补是声明文本的语义", () => {
    const fitted = fitDeclarationsToModule(
      [
        "declare namespace NodeJS {",
        "    interface ProcessEnv {",
        "        NUDO: string;",
        "    }",
        "}",
        "export declare function readEnv(): string;",
        "",
      ].join("\n"),
      (name) => name === "readEnv",
      realTypescript(),
    );
    expect(fitted).toEqual({
      text: [
        "declare namespace NodeJS {",
        "    interface ProcessEnv {",
        "        NUDO: string;",
        "    }",
        "}",
        "export declare function readEnv(): string;",
      ].join("\n"),
      unselected: [],
    });
  });

  it("裁剪之后不再被引用的 import 剔除（它只服务于被剔除的本地声明）；副作用 import 不动", () => {
    const fitted = fitDeclarationsToModule(
      [
        'import { type Config } from "./config.js";',
        'import Driver, { type Dsn, * as schema } from "./db.js";',
        'import "./polyfill.js";',
        "declare function load(c: Config, d: Driver, s: Dsn, k: typeof schema): string;",
        "export declare function run(): string;",
        "",
      ].join("\n"),
      (name) => name === "run",
      realTypescript(),
    );
    expect(fitted).toEqual({
      text: 'import "./polyfill.js";\nexport declare function run(): string;',
      unselected: [],
    });
  });
});

describe("dtsThrowsNotes", () => {
  const SOURCE = "export function f(x: number): number { return x; }\n";
  const DECLARED = "/** @nudo:throws TypeError, RangeError */\n" + SOURCE;
  const fn = (entryThrowsAbs?: FunctionAnalysis["entryThrowsAbs"]) => ({ name: "f", entryThrowsAbs });

  it("源码 @nudo:throws 与契约 kinds 取并集（与 check 面同口径）：各记自己的来源，同一种类留源码那条", () => {
    expect(dtsThrowsNotes(fn(), undefined, DECLARED, undefined)).toEqual([
      { kind: "TypeError", reason: "declared by @nudo:throws" },
      { kind: "RangeError", reason: "declared by @nudo:throws" },
    ]);
    const eff = { throws: { kinds: ["RangeError", "EvalError"] } } as EffectiveContract;
    expect(dtsThrowsNotes(fn(), eff, DECLARED, undefined)).toEqual([
      { kind: "TypeError", reason: "declared by @nudo:throws" },
      { kind: "RangeError", reason: "declared by @nudo:throws" },
      { kind: "EvalError", reason: "declared by the nudo contract" },
    ]);
  });

  it("契约（侧车 fn.throws）申报 ⇒ declared by the nudo contract", () => {
    const eff = { throws: { kinds: ["TypeError"] } } as EffectiveContract;
    expect(dtsThrowsNotes(fn(), eff, SOURCE, undefined)).toEqual([
      { kind: "TypeError", reason: "declared by the nudo contract" },
    ]);
  });

  it("check 面普查出的未申报种类 ⇒ inferred by nudo entry analysis", () => {
    expect(dtsThrowsNotes(fn(), undefined, SOURCE, new Map([["f", ["RangeError"]]]))).toEqual([
      { kind: "RangeError", reason: "inferred by nudo entry analysis" },
    ]);
  });

  it("引擎算出的入口抛错域（entryThrowsAbs）兜底 ⇒ computed by nudo entry evaluation；同一种类只留第一条（普查优先）", () => {
    const computed = fn(errorTypeAbs("EvalError"));
    expect(dtsThrowsNotes(computed, undefined, SOURCE, new Map([["f", ["RangeError"]]]))).toEqual([
      { kind: "RangeError", reason: "inferred by nudo entry analysis" },
      { kind: "EvalError", reason: "computed by nudo entry evaluation" },
    ]);
    expect(dtsThrowsNotes(computed, undefined, SOURCE, new Map([["f", ["EvalError"]]]))).toEqual([
      { kind: "EvalError", reason: "inferred by nudo entry analysis" },
    ]);
    expect(dtsThrowsNotes(computed, undefined, SOURCE, undefined)).toEqual([
      { kind: "EvalError", reason: "computed by nudo entry evaluation" },
    ]);
  });

  it("申报任意抛错（`*`）⇒ 没有可命名的种类 ⇒ 不写；没有证据 ⇒ 空", () => {
    expect(dtsThrowsNotes(fn(), undefined, "/** @nudo:throws * */\n" + SOURCE, new Map([["f", ["RangeError"]]]))).toEqual([]);
    const anyContract = { throws: { kinds: "*" } } as EffectiveContract;
    expect(dtsThrowsNotes(fn(), anyContract, DECLARED, undefined)).toEqual([]);
    expect(dtsThrowsNotes(fn(), undefined, SOURCE, undefined)).toEqual([]);
  });
});

describe("overlayNudoEvidence", () => {
  it("并进声明既有的 JSDoc 块（紧邻声明的那一块）；没有既有块就新建", () => {
    const evidence = createDtsEvidence();
    evidence.add("f", [{ kind: "TypeError", reason: "declared by @nudo:throws" }]);
    evidence.add("g", [{ kind: "RangeError", reason: "inferred by nudo entry analysis" }]);
    const text = [
      "/** Doc line.",
      " * More.",
      " */",
      "export declare function f(x: number): void;",
      "export declare function g(): void;",
    ].join("\n");
    expect(overlayNudoEvidence(text, evidence)).toBe(
      [
        "/** Doc line.",
        " * More.",
        " * @throws {TypeError} declared by @nudo:throws",
        " */",
        "export declare function f(x: number): void;",
        "/**",
        " * @throws {RangeError} inferred by nudo entry analysis",
        " */",
        "export declare function g(): void;",
      ].join("\n"),
    );
  });

  it("类的方法级 throws 写成类级 JSDoc 的一行一方法；tsc 带出的注释原样保留", () => {
    const evidence = createDtsEvidence();
    evidence.add("Box.bad", [{ kind: "TypeError", reason: "declared by @nudo:throws" }]);
    const text = [
      "export declare class Box {",
      "    /**",
      "     * @nudo:throws TypeError",
      "     */",
      "    bad(): void;",
      "}",
    ].join("\n");
    expect(overlayNudoEvidence(text, evidence)).toBe(
      [
        "/**",
        " * @throws {TypeError} Box.bad — declared by @nudo:throws",
        " */",
        ...text.split("\n"),
      ].join("\n"),
    );
  });

  it("tsc 对与其它导出并存的具名默认导出不发 declare：`export default function main` 行同样叠加", () => {
    const evidence = createDtsEvidence();
    evidence.add("main", [{ kind: "RangeError", reason: "inferred by nudo entry analysis" }]);
    const text = "export default function main(): number;\nexport declare const n: 1;";
    expect(overlayNudoEvidence(text, evidence)).toBe(
      [
        "/**",
        " * @throws {RangeError} inferred by nudo entry analysis",
        " */",
        "export default function main(): number;",
        "export declare const n: 1;",
      ].join("\n"),
    );
  });

  it("证据里的名字在声明文本上没有顶层声明 ⇒ 文本逐字节不变；证据里的 `*/` 不得提前收尾注释", () => {
    const text = "export declare const n: 1;";
    const evidence = createDtsEvidence();
    evidence.add("absent", [{ kind: "TypeError", reason: "declared by @nudo:throws" }]);
    expect(overlayNudoEvidence(text, evidence)).toBe(text);
    const hostile = createDtsEvidence();
    hostile.add("n", [{ kind: "Error*/const pwned = 1", reason: "x */ y" }]);
    expect(overlayNudoEvidence(text, hostile)).toBe(
      [
        "/**",
        " * @throws {Error*\\/const pwned = 1} x *\\/ y",
        " */",
        text,
      ].join("\n"),
    );
  });

  it("单行 JSDoc（`/** Doc. */`）就地展开成块：证据行并进同一个块，另起一块会把描述挡掉", () => {
    const evidence = createDtsEvidence();
    evidence.add("add", [{ kind: "TypeError", reason: "declared by @nudo:throws" }]);
    expect(
      overlayNudoEvidence(
        "/** Adds one. */\nexport declare function add(a: number): number;",
        evidence,
      ),
    ).toBe(
      [
        "/** Adds one.",
        " * @throws {TypeError} declared by @nudo:throws",
        " */",
        "export declare function add(a: number): number;",
      ].join("\n"),
    );
  });
});

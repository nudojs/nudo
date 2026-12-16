/**
 * ADR 0001 §4 D3：export 发布门 = **语义判据**（不是码表）。
 *
 * 判据：`公开面存在降级证据 ∧ 用户申报过契约 ⇒ 阻断`。
 * 「申报」的真值只来自契约解析本身（签名面 provenance 或契约面诊断），
 * 不读源码字符串、不按阻断码表反推。
 *
 * 本文件同时钉住 （`contract-syntax` 此前 exit 0、零上屏），以及 dts 有效性闸门
 * 的裁决（`judgeDtsValidity`：通过 / 拦下 / 三种跳过）。
 */
import { describe, it, expect } from "vitest";
import * as ts from "typescript";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONTRACT_EVIDENCE_CODES, DIAG } from "@nudojs/core/internal";
import type { AnalysisResult } from "@nudojs/service";
import { tmpProject } from "./helpers/tmp-project.ts";
import { collectExportDiagnostics } from "../commands/export/diagnostics.ts";
import {
  DTS_GATE_SKIPPED,
  dtsValidityFileName,
  judgeDtsValidity,
} from "../commands/export/dts-validity.ts";

/** 无契约申报：纯推导。 */
const PLAIN = `export function f(n) { return n; }`;
/** 申报合法契约（约束名经 sidecar 导入）。 */
const DECLARED = `/// @nudo:import { num } from "./f.nudo.js"
/**
 * @nudo:contract x num
 */
export function f(x) { return x; }`;
/** 申报但契约写坏（）：约束名不是合法约束。 */
const BROKEN = `/**
 * @nudo:contract x number()
 */
export function f(x) { return x; }`;

/** 侧车（`f.nudo.js`）：`num` 的唯一定义处。 */
const SIDECAR = `export const num = number();`;

function makeOpts(
  source: string,
  diagnostics: Array<{ severity: string; code?: string; message: string; fn?: string }>,
  loadModule: (spec: string, from: string) => string | undefined = (spec, from) =>
    spec === "./f.nudo.js" && from.endsWith("/f.js") ? SIDECAR : undefined,
) {
  return {
    filePath: "/t/export-shadow/f.js",
    source,
    result: { diagnostics } as unknown as AnalysisResult,
    effOpts: {
      // 侧车装载口与生产同形：只回字符串，不碰磁盘。
      loadModule,
    },
  };
}

const CONFLICT = { severity: "warning", code: DIAG.contractConflict, message: "conflict" };
const SYNTAX = {
  severity: "warning",
  code: DIAG.contractSyntax,
  message: "Malformed @nudo:contract segment",
};
const INTERNAL = { severity: "error", code: DIAG.internal, message: "engine has no evidence" };
const UNKNOWN = { severity: "error", code: DIAG.unknownInference, message: "inference failed" };

describe("ADR 0001 §4 D3 · 语义发布门", () => {
  it("无申报 + 降级证据：上屏但不阻断（纯推导文件不得因推断失败而无法发布）", () => {
    const diags = collectExportDiagnostics(makeOpts(PLAIN, [INTERNAL, UNKNOWN]));
    expect(diags.entries.map((d) => d.code)).toEqual([DIAG.internal, DIAG.unknownInference]);
    expect(diags.blocking).toBe(false);
  });

  it("申报 + 无降级：不阻断（契约正常生效）", () => {
    const diags = collectExportDiagnostics(makeOpts(DECLARED, []));
    expect(diags.blocking).toBe(false);
  });

  it("申报 + 降级证据：阻断（契约在，但公开面掉了保证）", () => {
    const diags = collectExportDiagnostics(makeOpts(DECLARED, [INTERNAL]));
    expect(diags.entries.map((d) => d.code)).toContain(DIAG.internal);
    expect(diags.blocking).toBe(true);
  });

  it("降级归因到申报入口：阻断（同一诊断只换 fn）", () => {
    const diags = collectExportDiagnostics(
      makeOpts(DECLARED, [{ ...UNKNOWN, fn: "f" }]),
    );
    expect(diags.blocking).toBe(true);
  });

  it("降级落在未申报的兄弟入口：上屏但不阻断（文件级契约不连坐）", () => {
    // `read` 用宿主 API 恒 unknown，而契约只申报在 `f` 上 ⇒ 产物不得被无关
    // 入口卡住（否则任何「读文件 + 有契约」的模块都无法 export）。
    const diags = collectExportDiagnostics(
      makeOpts(DECLARED, [{ ...UNKNOWN, fn: "other" }]),
    );
    expect(diags.entries.map((d) => d.code)).toContain(DIAG.unknownInference);
    expect(diags.blocking).toBe(false);
  });

  it("契约解析失败 ⇒ 诊断上屏且阻断（此前 exit 0、零诊断）", () => {
    const diags = collectExportDiagnostics(makeOpts(BROKEN, []));
    const syntax = diags.entries.find((d) => d.code === DIAG.contractSyntax);
    expect(syntax).toBeDefined();
    expect(diags.blocking).toBe(true);
  });

  it("warning 级 contract-conflict 仍阻断（不靠 severity）", () => {
    const diags = collectExportDiagnostics(makeOpts(PLAIN, [CONFLICT]));
    expect(diags.blocking).toBe(true);
    expect(diags.conflicts).toHaveLength(1);
  });

  it("契约族诊断本身就是申报证据：无签名 provenance 也阻断", () => {
    const diags = collectExportDiagnostics(makeOpts(PLAIN, [SYNTAX]));
    expect(diags.blocking).toBe(true);
  });

  it("契约证据族使用 core 规范分类（含语法与环；判定不靠本地白名单枚举阻断）", () => {
    expect(CONTRACT_EVIDENCE_CODES).toEqual([
      DIAG.contractLoad,
      DIAG.contractParamMismatch,
      DIAG.contractConflict,
      DIAG.contractSyntax,
      DIAG.contractCycle,
    ]);
  });
});

describe("canonical surface degradation · 此前被过滤的降级码上屏", () => {
  const UNRESOLVED_ANN = `export function f(x: Missing): Missing { return x; }`;
  const RECURSIVE_TYPE = `interface Tree { value: number; left?: Tree; right?: Tree; }
export function walk(t: Tree): number { return t.value; }`;
  const THROWING = `export function f(x) { return x; }
throw new Error("boom");`;
  const DECLARED_WITH_UNRESOLVED = `/// @nudo:import { num } from "./f.nudo.js"
/** @nudo:contract y num */
export function g(y) { return y; }
export function f(x: Missing): Missing { return x; }`;
  const DECLARED_WITH_RECURSIVE = `/// @nudo:import { num } from "./f.nudo.js"
/** @nudo:contract y num */
export function g(y) { return y; }
interface Tree { value: number; left?: Tree; right?: Tree; }
export function walk(t: Tree): number { return t.value; }`;
  const DECLARED_THROWING = `/// @nudo:import { num } from "./f.nudo.js"
/** @nudo:contract y num */
export function g(y) { return y; }
throw new Error("boom");`;
  const CYCLE_SOURCE = `/// @nudo:import { positive } from "./cyc.nudo.js"
/**
 * @nudo:contract x positive
 */
export function area(x) { return x; }`;
  const cycleLoader = (spec: string): string | undefined => {
    if (spec === "./cyc.nudo.js") {
      return `import { positive } from "./other.nudo.js";\nexport { positive };`;
    }
    if (spec === "./other.nudo.js") {
      return `import { positive } from "./cyc.nudo.js";\nexport const positive = positive;`;
    }
    return undefined;
  };

  it("module-throw（error）上屏；无申报不阻断，有申报阻断", () => {
    const plain = collectExportDiagnostics(makeOpts(THROWING, []));
    expect(plain.entries).toContainEqual({
      code: DIAG.moduleThrow,
      severity: "error",
      message: expect.stringContaining("module initializer always throws"),
    });
    expect(plain.blocking).toBe(false);

    const declared = collectExportDiagnostics(makeOpts(DECLARED_THROWING, []));
    expect(declared.entries.map((d) => d.code)).toContain(DIAG.moduleThrow);
    expect(declared.blocking).toBe(true);
  });

  it("annotation-unresolved（warning）上屏；申报契约时阻断，纯推导时不阻断", () => {
    // Route A：默认分析不再从源码 TS 注解产生 annotation-unresolved；这里
    // 显式注入同形诊断，继续钉住 canonical surface 对 warning 的上屏 / 阻断口径。
    const annDiag = {
      severity: "warning",
      code: DIAG.annotationUnresolved,
      message: "f: unresolved type annotation (return domain falls back to observed inference)",
    };
    const plain = collectExportDiagnostics(makeOpts(UNRESOLVED_ANN, [annDiag]));
    expect(plain.entries).toContainEqual({
      code: DIAG.annotationUnresolved,
      severity: "warning",
      message: expect.stringContaining("unresolved type annotation"),
    });
    expect(plain.blocking).toBe(false);

    const declared = collectExportDiagnostics(makeOpts(DECLARED_WITH_UNRESOLVED, [annDiag]));
    expect(declared.entries.map((d) => d.code)).toContain(DIAG.annotationUnresolved);
    expect(declared.blocking).toBe(true);
  });

  it("type-expansion-truncated（info）上屏；申报契约时阻断，纯推导时不阻断", () => {
    // Route A：类型注解不再进入默认分析的入口域，展开截断诊断由显式注入
    // 同形诊断覆盖 canonical surface 对 info 的上屏 / 阻断口径。
    const truncDiag = {
      severity: "info",
      code: DIAG.typeExpansionTruncated,
      message: "Recursive type 'Tree' was unfolded to the expansion limit",
    };
    const plain = collectExportDiagnostics(makeOpts(RECURSIVE_TYPE, [truncDiag]));
    expect(plain.entries).toContainEqual({
      code: DIAG.typeExpansionTruncated,
      severity: "info",
      message: expect.stringContaining("Recursive type 'Tree'"),
    });
    expect(plain.blocking).toBe(false);

    const declared = collectExportDiagnostics(makeOpts(DECLARED_WITH_RECURSIVE, [truncDiag]));
    expect(declared.entries.map((d) => d.code)).toContain(DIAG.typeExpansionTruncated);
    expect(declared.blocking).toBe(true);
  });

  it("contract-cycle（error）上屏且作为契约证据阻断", () => {
    const diags = collectExportDiagnostics(makeOpts(CYCLE_SOURCE, [], cycleLoader));
    expect(diags.entries).toContainEqual({
      code: DIAG.contractCycle,
      severity: "error",
      message: expect.stringContaining("sidecar import cycle"),
    });
    expect(diags.blocking).toBe(true);
  });
});

describe("judgeDtsValidity", () => {
  /** 自编译文件只存在于内存（虚拟工程，向上没有 tsconfig / node_modules） */
  const SOURCE = "/nudo-virtual-project/src/x.ts";
  const GATE_FILE = dtsValidityFileName(SOURCE);
  const FIX_LINE =
    "fix: the nudo-inferred .d.ts does not compile under TypeScript strict mode and is not published; fix the declaration errors above, or pass --dts-gate off to publish it anyway";
  const identity = (p: string): string => p;

  it("自编译 0 error ⇒ 通过：无 stderr、不拦", () => {
    expect(
      judgeDtsValidity("export declare function add(a: number): number;\n", SOURCE, true, ts, identity),
    ).toEqual({ report: { ok: true, diagnostics: [] }, stderrLines: [], blocked: false });
  });

  it("strict 模式下的声明错误 ⇒ 不通过：stderr 逐条 nudo:dts-invalid <file>(l,c): TSxxxx: … + fix 行，拦下发布", () => {
    const text = [
      "export declare abstract class Shape {",
      "    abstract area(): number;",
      "}",
      "export declare class Square extends Shape {",
      "    side: number;",
      "}",
      "",
    ].join("\n");
    const message =
      "Non-abstract class 'Square' does not implement inherited abstract member area from class 'Shape'.";
    const verdict = judgeDtsValidity(text, SOURCE, true, ts, identity);
    expect(verdict.report).toEqual({
      ok: false,
      diagnostics: [{ line: 4, column: 22, code: "TS2515", message }],
    });
    expect(verdict.stderrLines).toEqual([
      `nudo:dts-invalid ${GATE_FILE}(4,22): TS2515: ${message}`,
      FIX_LINE,
    ]);
    expect(verdict.blocked).toBe(true);
  });

  it("上屏的文件名过显示路径回调（相对工程根）", () => {
    const verdict = judgeDtsValidity(
      "export declare const a: Missing;\n",
      SOURCE,
      true,
      ts,
      (p) => `proj/${p.slice(p.lastIndexOf("/") + 1)}`,
    );
    expect(verdict.stderrLines[0]).toBe("nudo:dts-invalid proj/x.d.ts(1,25): TS2304: Cannot find name 'Missing'.");
  });

  it("兄弟模块没有声明文件（模块解析类错误）不是这份产物的有效性问题 ⇒ 不拦", () => {
    const text = 'import { A } from "./missing.js";\nexport declare const a: A;\n';
    expect(judgeDtsValidity(text, SOURCE, true, ts, identity)).toEqual({
      report: { ok: true, diagnostics: [] },
      stderrLines: [],
      blocked: false,
    });
  });

  it("--dts-gate off ⇒ 关闭：报告带 skipped、不跑自编译（typescript 缺席也不要紧）、无 stderr", () => {
    expect(judgeDtsValidity("export declare class ;\n", SOURCE, false, undefined, identity)).toEqual(
      {
        report: { skipped: DTS_GATE_SKIPPED.disabled, diagnostics: [] },
        stderrLines: [],
        blocked: false,
      },
    );
  });

  it("typescript 解析不到 ⇒ 跳过（stderr 一条 note）、不拦", () => {
    expect(judgeDtsValidity("export declare const a: 1;\n", SOURCE, true, undefined, identity)).toEqual(
      {
        report: { skipped: DTS_GATE_SKIPPED.typescriptUnresolvable, diagnostics: [] },
        stderrLines: [
          `note: dts validity gate skipped — ${DTS_GATE_SKIPPED.typescriptUnresolvable}`,
        ],
        blocked: false,
      },
    );
  });

  it("自编译文件名 = 源文件旁的同 stem 声明", () => {
    expect(dtsValidityFileName("/p/src/a.ts")).toBe("/p/src/a.d.ts");
    expect(dtsValidityFileName("/p/src/a.mjs")).toBe("/p/src/a.d.ts");
    expect(dtsValidityFileName("/p/src/a.d.ts")).toBe("/p/src/a.d.ts");
  });

  it("口径跟目标文件所在工程：最近 tsconfig 命中的全局声明进程序 ⇒ 工程里合法的类型引用不被误拦", () => {
    const dir = tmpProject("nudo-dts-gate-project-", {
      "tsconfig.json": JSON.stringify({
        compilerOptions: { strict: true, noEmit: true },
        include: ["."],
      }),
      "src/globals.d.ts": 'declare type AppEnv = "dev" | "prod";\n',
      "src/app.ts": 'export function env(): AppEnv { return "dev"; }\n',
    });
    // 同一份文本：没有工程口径时 AppEnv 是未定义名字（TS2304）
    expect(
      judgeDtsValidity("export declare function env(): AppEnv;\n", SOURCE, true, ts, identity).report,
    ).toMatchObject({ ok: false });
    expect(
      judgeDtsValidity(
        "export declare function env(): AppEnv;\n",
        join(dir, "src", "app.ts"),
        true,
        ts,
        identity,
      ),
    ).toEqual({ report: { ok: true, diagnostics: [] }, stderrLines: [], blocked: false });
  });

  it("工程配置自身的错误（引用没装的 @types 包）不是这份产物的有效性问题 ⇒ 不拦", () => {
    const dir = tmpProject("nudo-dts-gate-config-error-", {
      "tsconfig.json": JSON.stringify({
        compilerOptions: { strict: true, noEmit: true, types: ["not-an-installed-types-package"] },
        include: ["."],
      }),
      "src/app.ts": "export const a = 1;\n",
    });
    expect(
      judgeDtsValidity("export declare const a: 1;\n", join(dir, "src", "app.ts"), true, ts, identity),
    ).toEqual({ report: { ok: true, diagnostics: [] }, stderrLines: [], blocked: false });
  });

  it("tsconfig 的 types 指名工程自己安装的 `@types` 包：契约里的类型能用上，不被当成未定义名字", () => {
    const dir = tmpProject("nudo-dts-gate-types-", {
      "tsconfig.json": JSON.stringify({
        compilerOptions: { strict: true, noEmit: true, types: ["nudo-fake-types"] },
        include: ["."],
      }),
      "src/app.ts": 'export function env(): NudoFake.T { return "dev"; }\n',
    });
    // 类型根 = <工程>/node_modules/@types（tsconfig 所在目录起算，不是进程 cwd）
    const pkg = join(dir, "node_modules", "@types", "nudo-fake-types");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(
      join(pkg, "package.json"),
      JSON.stringify({ name: "@types/nudo-fake-types", version: "1.0.0" }),
    );
    writeFileSync(join(pkg, "index.d.ts"), "declare namespace NudoFake {\n    type T = string;\n}\n");
    const text = "export declare function env(): NudoFake.T;\n";
    // 同一份文本：没有工程口径时 NudoFake 是未定义名字（TS2503）
    expect(judgeDtsValidity(text, SOURCE, true, ts, identity).report).toMatchObject({ ok: false });
    expect(
      judgeDtsValidity(text, join(dir, "src", "app.ts"), true, ts, identity),
    ).toEqual({ report: { ok: true, diagnostics: [] }, stderrLines: [], blocked: false });
  });

  it("同一道门也裁决 tsc 的声明文本（源有类型错误时）：fix 行点名产物来源是 tsc 发射的", () => {
    const verdict = judgeDtsValidity(
      "export declare function f(): Missing;\n",
      SOURCE,
      true,
      ts,
      (p) => `proj/${p.slice(p.lastIndexOf("/") + 1)}`,
      "the tsc-emitted .d.ts",
    );
    expect(verdict.stderrLines).toEqual([
      "nudo:dts-invalid proj/x.d.ts(1,30): TS2304: Cannot find name 'Missing'.",
      "fix: the tsc-emitted .d.ts does not compile under TypeScript strict mode and is not published; fix the declaration errors above, or pass --dts-gate off to publish it anyway",
    ]);
    expect(verdict.blocked).toBe(true);
  });

  it("strict 强制：tsconfig 关掉 strict 也按 strict 检查", () => {
    const dir = tmpProject("nudo-dts-gate-lax-", {
      "tsconfig.json": JSON.stringify({
        compilerOptions: { strict: false, noEmit: true },
        include: ["."],
      }),
      "src/app.ts": "export function f(x): void {}\n",
    });
    const verdict = judgeDtsValidity(
      "export declare function f(x): void;\n",
      join(dir, "src", "app.ts"),
      true,
      ts,
      identity,
    );
    expect(verdict.report).toEqual({
      ok: false,
      diagnostics: [{ line: 1, column: 27, code: "TS7006", message: "Parameter 'x' implicitly has an 'any' type." }],
    });
    expect(verdict.blocked).toBe(true);
  });
});

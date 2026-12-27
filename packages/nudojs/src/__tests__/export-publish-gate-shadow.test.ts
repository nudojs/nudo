/**
 * ADR 0001 §4 D3：export 发布门 = **语义判据**（不是码表）。
 *
 * 判据：`公开面存在降级证据 ∧ 用户申报过契约 ⇒ 阻断`。
 * 「申报」的真值只来自契约解析本身（签名面 provenance 或契约面诊断），
 * 不读源码字符串、不按阻断码表反推。
 *
 * 本文件同时钉住 （`contract-syntax` 此前 exit 0、零上屏）。
 */
import { describe, it, expect } from "vitest";
import { CONTRACT_EVIDENCE_CODES, DIAG } from "@nudojs/core/internal";
import type { AnalysisResult } from "@nudojs/service";
import { collectExportDiagnostics } from "../commands/export/diagnostics.ts";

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

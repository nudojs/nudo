/**
 * E5：MCP / agent 工具与 LSP 命令 / CLI 同源
 * - AGENT_TOOL_SOURCES 表钉住共享数据源
 * - check ↔ checkSource+serializeCheckJson（CLI --json 同构）
 * - hover ↔ getHoverAtPosition + contractTierOf（CodeLens 同源）
 * - test ↔ analyzeFileForTest + buildTestReport + finalizeCaseJson（CLI `nudo test --json`
 *   同一份信封：`ok` / `summary.errors` / `assertions`）
 * - contract ↔ contractSurface + formatContractSurfaceLine
 * - whatIf ↔ formatWhatIfResult（CLI `check --what-if` 同一段文本）
 * - check / LSP 诊断面的 fail-closed 闸门 ↔ checkSourceWithEvalGate（CLI 同一条折叠）
 * - whatIf / suggestCase 真注入 / 真分析，不旁路
 * - autoBind：项目配置 AND 客户端（客户端不能打开已关闭项）
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  contractSurface,
  formatContractSurfaceLine,
  serializeCaseJson,
} from "@nudojs/service/emit";
import { analyzeFile } from "@nudojs/service";
import { getHoverAtPosition } from "../lsp-surface.ts";
import { checkToLspDiagnostics } from "../validation.ts";
import {
  checkSource,
  serializeCheckJson,
  pTrue,
  formatContractTierLine,
  contractTierOf,
} from "@nudojs/core";
import {
  AGENT_TOOL_SOURCES,
  resolveProjectAutoBind,
  checkTool,
  hoverTool,
  testTool,
  whatIf,
  suggestCase,
  contractTool,
  computeContractLenses,
} from "../agent-tools.ts";

const HANDWRITTEN = `
import { fn, number } from "@nudojs/core";

export const add = fn({ x: number().gt(0) }, number().gt(2));
`;
const loader = (sidecar: string) => (spec: string) =>
  spec.endsWith("lib.nudo.js") ? sidecar : undefined;

const ADD_SRC = `export function add(x) {\n  return x + 2;\n}\n`;
const CHECK_SRC = `
/// @nudo:import { positive } from "./std.nudo.js"
/**
 * @nudo:contract x positive
 */
function needsPositive(x) {
  if (x > 0) return x;
  return 0;
}
needsPositive(-1);
`;
const STD = `
export const positive = number().gt(0);
`;
const stdLoader = (spec: string) => (spec.includes("std.nudo") ? STD : undefined);

describe("E5 AGENT_TOOL_SOURCES 共享数据源表", () => {
  it("pins the shared-source contract for every agent tool", () => {
    expect(AGENT_TOOL_SOURCES.check).toBe("checkSource + mergeCheckIssues + serializeCheckJson");
    expect(AGENT_TOOL_SOURCES.hover).toBe("getHoverAtPosition + contractTierOf");
    expect(AGENT_TOOL_SOURCES.test).toBe(
      "analyzeFileAsync + buildTestReport + serializeCaseJson",
    );
    expect(AGENT_TOOL_SOURCES.contract).toBe(
      "contractSurface + formatContractSurfaceLine",
    );
    expect(AGENT_TOOL_SOURCES.whatIf).toBe("injectBindings + analyzeFileAsync");
    expect(AGENT_TOOL_SOURCES.suggestCase).toBe("analyzeFileAsync + buildCaseDirective");
    expect(AGENT_TOOL_SOURCES.trace).toBe("analyzeFileAsync cases");
    expect(AGENT_TOOL_SOURCES["contract.emit"]).toBe("emitContract");
    expect(AGENT_TOOL_SOURCES.codeLens).toBe(
      "computeContractLenses + contractTierOf",
    );
  });
});

describe("E5 checkTool ↔ CLI checkSource/serializeCheckJson", () => {
  it("agent check JSON equals direct checkSource+serializeCheckJson", () => {
    const r = checkTool(
      { file: "/t/a.js", source: CHECK_SRC, format: "json", loadModule: stdLoader },
      { readFile: () => CHECK_SRC },
    );
    const fromAgent = JSON.parse(r.content[0].text);
    const direct = serializeCheckJson(
      checkSource("/t/a.js", CHECK_SRC, pTrue, {
        loadModule: stdLoader,
        fromFile: "/t/a.js",
      }),
    );
    expect(fromAgent.version).toBe(direct.version);
    expect(fromAgent.ok).toBe(direct.ok);
    expect(fromAgent.summary).toEqual(direct.summary);
    const agentCodes = fromAgent.issues.map((i: { code: string }) => i.code).sort();
    const directCodes = direct.issues.map((i) => i.code).sort();
    expect(agentCodes).toEqual(directCodes);
  });

  it("autoBind:false project collapses agent check like CLI", () => {
    // handwritten sidecar would enforce x>0; autoBind false → no ambient bind
    const src = `export function add(x) {\n  return x + 2;\n}\nadd(-1);\n`;
    const withBind = checkTool(
      {
        file: "/t/lib.js",
        source: src,
        format: "json",
        loadModule: loader(HANDWRITTEN),
        autoBind: true,
      },
      { readFile: () => src },
    );
    const without = checkTool(
      {
        file: "/t/lib.js",
        source: src,
        format: "json",
        loadModule: loader(HANDWRITTEN),
        autoBind: false,
      },
      { readFile: () => src },
    );
    const a = JSON.parse(withBind.content[0].text);
    const b = JSON.parse(without.content[0].text);
    // 有侧车义务时违规可见；关掉 autoBind 后义务消失（与 CLI 同口径）
    const hasViolation = (j: { issues: { code: string }[] }) =>
      j.issues.some((i) => i.code === "nudo:constraint-violated");
    if (hasViolation(a)) {
      expect(hasViolation(b)).toBe(false);
    } else {
      // 至少两边 ok 一致（无义务时都不因侧车红）
      expect(a.ok).toBe(b.ok);
    }
  });
});

describe("E5 hoverTool ↔ getHoverAtPosition / CodeLens", () => {
  it("payload abs/contractSource match getHoverAtPosition + contractTierOf", () => {
    const file = "/t/lib.js";
    const hoverDirect = getHoverAtPosition(file, ADD_SRC, 1, 16, undefined, {
      loadModule: loader(HANDWRITTEN),
    });
    const r = hoverTool({
      file,
      line: 1,
      column: 16,
      source: ADD_SRC,
      loadModule: loader(HANDWRITTEN),
    });
    const payload = JSON.parse(r.content[0].text);
    expect(payload.abs).toBe(hoverDirect?.abs ?? null);
    expect(payload.intension).toBe(hoverDirect?.intension ?? null);
    expect(payload.contractSource).toBe(hoverDirect?.contractSource ?? null);

    const tier = contractTierOf(ADD_SRC, "add", file, {
      loadModule: loader(HANDWRITTEN),
    });
    expect(payload.contractSource).toBe(tier?.source);
    expect(payload.contractLine).toBe(formatContractTierLine(tier!.source));
  });
});

describe("E5 testTool ↔ analyzeFileAsync + buildTestReport + serializeCaseJson", () => {
  it("JSON tail matches serializeCaseJson of the same analyzeFile", async () => {
    const src = `export function scale(x) { return x + 1; }\n`;
    const r = await testTool(
      { file: "/t/scale.js", source: src, format: "json" },
      { readFile: () => src },
    );
    const fromAgent = JSON.parse(r.content[0].text);
    const direct = serializeCaseJson(analyzeFile("/t/scale.js", src), "/t/scale.js");
    expect(fromAgent.version).toBe(direct.version);
    expect(fromAgent.functions.map((f: { name: string }) => f.name)).toEqual(
      direct.functions.map((f) => f.name),
    );
    const agentCase = fromAgent.functions[0].cases[0];
    const directCase = direct.functions[0]!.cases[0]!;
    expect(agentCase.name).toBe(directCase.name);
    expect(agentCase.intension?.abs).toBe(directCase.intension?.abs);
  });
});

describe("E5 contractTool ↔ contractSurface / CodeLens / contractTierOf", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nudo-e5-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("printed lines match formatContractSurfaceLine(contractSurface)", async () => {
    const file = join(dir, "lib.js");
    writeFileSync(file, ADD_SRC);
    writeFileSync(join(dir, "lib.nudo.js"), HANDWRITTEN);

    const r = await contractTool({ file });
    const text = r.content[0].text;
    const entries = await contractSurface(file, { loadModule: undefined });
    // disk truth: default loadModule reads real sidecar
    for (const e of entries) {
      expect(text).toContain(formatContractSurfaceLine(e));
    }
  });

  it("contractTool source equals CodeLens lens source (same tier)", async () => {
    const file = join(dir, "lib.js");
    writeFileSync(file, ADD_SRC);
    writeFileSync(join(dir, "lib.nudo.js"), HANDWRITTEN);
    const loadModule = loader(HANDWRITTEN);

    const r = await contractTool({ file, functionName: "add", loadModule });
    const payloadLine = r.content[0].text
      .split("\n")
      .find((l) => l.includes("[handwritten]") || l.includes("[generated]") || l.includes("[implicit]"));
    const lenses = computeContractLenses(ADD_SRC, file, { loadModule });
    const lens = lenses.find((l) => l.kind === "contract");
    expect(lens!.kind === "contract" && lens!.source).toBe("handwritten");
    expect(payloadLine).toContain(`[${lens!.kind === "contract" ? lens!.source : ""}]`);
  });
});

describe("E5 whatIf / suggestCase 真语义（不旁路）", () => {
  it("whatIf binding injection changes inferred Abs of target", async () => {
    const src = `const x = 1;\nconst y = x + 1;\n`;
    const base = await whatIf(
      { file: "/t/w.js", bindings: [], target: "y", source: src },
      { readFile: () => src },
    );
    const assumed = await whatIf(
      {
        file: "/t/w.js",
        bindings: [{ name: "x", type: "string" }],
        target: "y",
        source: src,
      },
      { readFile: () => src },
    );
    const baseText = base.content[0].text;
    const assumedText = assumed.content[0].text;
    expect(baseText).not.toBe(assumedText);
    expect(assumedText).toContain("Bindings applied");
  });

  it("suggestCase cases equal analyzeFile cases for synthesized path", async () => {
    const src = `
export function add(a, b) {
  return a + b;
}
add(1, 2);
add("a", "b");
`;
    const result = analyzeFile("/t/s.js", src);
    const fn = result.functions.find((f) => f.name === "add");
    expect(fn).toBeDefined();
    const r = await suggestCase(
      { file: "/t/s.js", functionName: "add", source: src },
      { readFile: () => src },
    );
    const text = r.content[0].text;
    // 与 suggestCase 同口径：**已声明** case（source = "directive"）与合成
    // 见证（call@ / entry@）分开计数（入口兜底见证也会进台账）
    const declared = fn!.cases.filter((c) => c.source === "directive");
    const synthetic = fn!.cases.filter((c) => c.source !== "directive");
    if (declared.length === 0 && synthetic.length > 0) {
      expect(text).toContain("suggested directives");
      expect(text).toContain("@nudo:case");
    } else if (declared.length > 0) {
      expect(text).toContain(`already has ${declared.length} case`);
    }
  });
});

describe("E5 resolveProjectAutoBind", () => {
  it("defaults true when no project config; client cannot open a false project", () => {
    expect(resolveProjectAutoBind("/tmp/nudo-e5-no-pkg/x.js")).toBe(true);
    expect(resolveProjectAutoBind("/tmp/nudo-e5-no-pkg/x.js", true)).toBe(true);
    expect(resolveProjectAutoBind("/tmp/nudo-e5-no-pkg/x.js", false)).toBe(false);
  });

  it("package.json nudo.contract.autoBind:false wins over client true", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-e5-pkg-"));
    try {
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ name: "t", nudo: { contract: { autoBind: false } } }),
      );
      writeFileSync(join(dir, "src", "lib.js"), ADD_SRC);
      expect(resolveProjectAutoBind(join(dir, "src", "lib.js"), true)).toBe(false);
      expect(resolveProjectAutoBind(join(dir, "src", "lib.js"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// agent test 的胜负信封与 CLI `nudo test` 同源
// ---------------------------------------------------------------------------
describe("agent test 的胜负信封与 CLI nudo test 同源", () => {
  // 通过文件：无失败见证、无 error 级分析诊断（CLI exit 0）
  const PASSING = `export function add(a: number, b: number): number {
  return a + b;
}

// @nudo:case "one" (1, 2) => 3
`;
  // 两个失败见证 + 一个 entry-only 函数
  const FAILING = `export function add(a: number, b: number): number {
  return a + b;
}

// @nudo:case "one" (1, 2) => 3
// @nudo:case "two" (2, 2) => 4

export function bad(a: number): number {
  return a;
}

// @nudo:case "wrong" (1) => 2
`;
  const runJson = async (source: string) => {
    const r = await testTool(
      { file: "/t/e5/t.ts", source, format: "json" },
      { readFile: () => source },
    );
    return { isError: r.isError, json: JSON.parse(r.content[0]!.text) };
  };

  it("失败见证：format:json 面 ok:false + summary.errors，且 isError:true（改前 ok 缺失、isError 不置位）", async () => {
    const { isError, json } = await runJson(FAILING);
    expect(json.ok).toBe(false);
    expect(json.summary.errors).toBe(2);
    expect(json.assertions).toEqual({ passed: 0, failed: 2, unchecked: 0 });
    expect(isError).toBe(true);
  });

  it("通过见证：ok:true + summary.errors:0，不置 isError", async () => {
    const { isError, json } = await runJson(PASSING);
    expect(json.ok).toBe(true);
    expect(json.summary.errors).toBe(0);
    expect(json.assertions.failed).toBe(0);
    expect(isError).not.toBe(true);
  });

  it("缺省面：人类摘要带 CLI 同一段断言文本；JSON 尾段与 format:json 面逐键一致", async () => {
    const r = await testTool({ file: "/t/e5/t.ts", source: FAILING }, { readFile: () => FAILING });
    expect(r.isError).toBe(true);
    const text = r.content[0]!.text;
    expect(text).toContain("✗ 0 passed · 2 failed · 0 unchecked");
    const start = text.indexOf("{\n  \"version\"");
    expect(start).toBeGreaterThan(0);
    const embedded = JSON.parse(text.slice(start));
    const { json } = await runJson(FAILING);
    expect(Object.keys(embedded)).toEqual(Object.keys(json));
    expect(embedded).toEqual(json);
  });
});

// ---------------------------------------------------------------------------
// agent whatIf 文本与 CLI `check --what-if` 同源
// ---------------------------------------------------------------------------
describe("agent whatIf 文本与 CLI --what-if 同源", () => {
  const WI = `export const answer = 42;
export const name = "nudo";

export function add(a: number, b: number): number {
  return a + b;
}

export const arrow = (v: string): string => v.toUpperCase();
`;
  const run = (target: string, name: string, type: string) =>
    whatIf(
      { file: "/t/e5/wi.ts", bindings: [{ name, type }], target, source: WI },
      { readFile: () => WI },
    );

  it("模块级函数渲染返回类型（改前 `(a, b) => ?`）；文本与 CLI --what-if 逐字一致", async () => {
    // CLI：check wi.ts --what-if answer:1 --target add
    expect((await run("add", "answer", "1")).content[0]!.text).toBe(
      'Type of "add": (a, b) => number  #exact\nBindings applied: answer: 1',
    );
    // CLI：check wi.ts --what-if answer:string --target arrow
    expect((await run("arrow", "answer", "string")).content[0]!.text).toBe(
      'Type of "arrow": (string) => string  #exact\nBindings applied: answer: string',
    );
    // 审计原始复现形态：不带绑定（改前 `Type of "add": (a, b) => ?  #exact`）
    const bare = await whatIf({ file: "/t/e5/wi.ts", target: "add", source: WI }, { readFile: () => WI });
    expect(bare.content[0]!.text).toBe('Type of "add": (a, b) => number  #exact');
    // CLI：check wi.ts --what-if zzz:1 --target add（绑定注不进去 ⇒ 「not applied」行照出）
    expect((await run("add", "zzz", "1")).content[0]!.text).toBe(
      'Type of "add": (a, b) => number  #exact\nBindings not applied (no injectable top-level variable declaration; @nudo:as does not apply to functions/classes): zzz',
    );
  });
});

// ---------------------------------------------------------------------------
// 模块求值失败的 fail-closed 闸门：LSP 诊断面与 agent check 同源
// ---------------------------------------------------------------------------
describe("模块求值失败的 fail-closed 闸门：LSP 诊断与 agent check 同源", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nudo-e5-gate-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // TDZ：没有 throw 语句、静态面看不到，只有求值才暴露
  const TDZ = `export const obj = {
  short: short,
};
const short = 5;
export const arrow = (x: number): number => x * 2;
`;
  // 未定义全局：静态面 1 条（module initializer always throws）+ 求值面 1 条
  const UNDEFINED_GLOBAL = `export const v = missingGlobal;

export function g(): number {
  return 1;
}
`;
  type Issue = { code?: string; message?: string; suggestion?: string };
  /** LSP Diagnostic 的 `code` 是 `string | number`；agent / CLI issue 的是 `string` */
  const gateOf = <T extends { code?: string | number }>(xs: readonly T[]): T[] =>
    xs.filter((x) => x.code === "nudo:module-throw");
  const lspGate = (file: string, src: string) => gateOf(checkToLspDiagnostics(file, src));
  const agentCheck = (file: string, src: string) => {
    const r = checkTool({ file, source: src, format: "json" }, { readFile: () => src });
    const json = JSON.parse(r.content[0]!.text);
    return {
      ok: json.ok as boolean,
      errors: json.summary.errors as number,
      issues: gateOf(json.issues as Issue[]),
    };
  };

  it("TDZ：LSP 诊断面 1 条 error（改前零诊断）；agent check ok:false + 1 error，与 LSP 同一条消息", () => {
    const file = join(dir, "h6.ts");
    writeFileSync(file, TDZ, "utf-8");
    const lsp = lspGate(file, TDZ);
    expect(lsp).toHaveLength(1);
    expect(lsp[0]!.severity).toBe(1);
    expect(String(lsp[0]!.message)).toContain("Cannot access 'short' before initialization");
    const agent = agentCheck(file, TDZ);
    expect(agent.ok).toBe(false);
    expect(agent.errors).toBe(1);
    expect(agent.issues).toHaveLength(1);
    // 同源：LSP 文本 = agent/CLI 的 message + suggestion
    expect(String(lsp[0]!.message)).toBe(
      `${agent.issues[0]!.message} · ${agent.issues[0]!.suggestion}`,
    );
  });

  it("未定义全局：两个面都是 2 条（静态 1 + 求值 1；改前只有静态那条）", () => {
    const file = join(dir, "m2.ts");
    writeFileSync(file, UNDEFINED_GLOBAL, "utf-8");
    expect(lspGate(file, UNDEFINED_GLOBAL)).toHaveLength(2);
    const agent = agentCheck(file, UNDEFINED_GLOBAL);
    expect(agent.ok).toBe(false);
    expect(agent.errors).toBe(2);
    expect(agent.issues).toHaveLength(2);
  });

  it("同进程同键第二次调用：memo 命中轮闸门不丢（改前 1 → 0）", () => {
    const file = join(dir, "h6.ts");
    writeFileSync(file, TDZ, "utf-8");
    expect([1, 2, 3].map(() => lspGate(file, TDZ).length)).toEqual([1, 1, 1]);
    expect([1, 2, 3].map(() => agentCheck(file, TDZ).issues.length)).toEqual([1, 1, 1]);
  });
});

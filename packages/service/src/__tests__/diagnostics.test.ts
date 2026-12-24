import { describe, it, expect } from "vitest";
import { formatShape } from "@nudojs/core";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyzeFile } from "../analyzer.ts";

describe("Diagnostic error codes and suggestions", () => {
  it("should include code for unreachable diagnostics", () => {
    const source = `
// @nudo:case "test" (1)
function fn(x) {
  return x;
  return x + 1;
}
`;
    const result = analyzeFile("test.js", source);
    const unreachable = result.diagnostics.find(d => d.message.includes("unreachable"));
    expect(unreachable).toBeDefined();
    expect(unreachable!.code).toBe("nudo-unreachable");
  });

  it("should include suggestions for unreachable diagnostics", () => {
    const source = `
// @nudo:case "test" (1)
function fn(x) {
  return x;
  return x + 1;
}
`;
    const result = analyzeFile("test.js", source);
    const unreachable = result.diagnostics.find(d => d.message.includes("unreachable"));
    expect(unreachable!.suggestions).toBeDefined();
    expect(unreachable!.suggestions!.length).toBeGreaterThan(0);
  });

  it("should generate nudo:builtin-unknown for uncovered APIs", () => {
    const source = `
// @nudo:case "test" ()
function fn() {
  return Atomics;
}
`;
    const result = analyzeFile("test.js", source);
    const builtin = result.diagnostics.find(d => d.code === "nudo:builtin-unknown");
    expect(builtin).toBeDefined();
    expect(builtin!.suggestions).toBeDefined();
    expect(builtin!.suggestions![0]).toContain("@nudo:mock");
  });

  it("should generate nudo:mock-invalid for unparseable mock expressions", () => {
    const source = `
// @nudo:mock handler = invalid!@#syntax()
// @nudo:case "test" (1)
function fn(x) {
  return handler(x);
}
`;
    const result = analyzeFile("test.js", source);
    const mockDiag = result.diagnostics.find(d => d.code === "nudo:mock-invalid");
    expect(mockDiag).toBeDefined();
    expect(mockDiag!.suggestions).toBeDefined();
  });

  it("顶层求值被抛出中止 ⇒ nudo:module-eval-aborted（warning，带成因）", () => {
    // 顶层确定抛（`undefined.a`）：导出全丢、全文件降 unknown —— 这个「为什么」
    // 此前没有任何诊断（模块存在、语法合法、无顶层 throw 语句 ⇒ 各通道都沉默）。
    const source = `const v = undefined.a;
export function id(x) { return x; }
`;
    const result = analyzeFile("test.js", source);
    const aborted = result.diagnostics.find((d) => d.code === "nudo:module-eval-aborted");
    expect(aborted).toBeDefined();
    expect(aborted!.severity).toBe("warning");
    expect(aborted!.message).toContain("throws TypeError");
  });

  it("模块顶层的可能抛不中止装载，也不记到函数入口名下", () => {
    // sum 接收者的分支抛（`n.a`，n: undefined | { a: 1 }）在顶层：模块仍然
    // 装载（导出表可用），且这个装载期效果不属于 `id` 的入口效果。
    const source = `const n = Math.random() > 0.5 ? undefined : { a: 1 };
const v = n.a;
export function id(x) { return x; }
`;
    const result = analyzeFile("top-level-may-throw.js", source);
    expect(result.diagnostics.some((d) => d.code === "nudo:module-eval-aborted")).toBe(false);
    const id = result.functions.find((f) => f.name === "id");
    expect(id).toBeDefined();
    // 入口 throws 面不得混入装载期成因（`property 'a' on undefined`）
    expect(id!.entryThrowsAbs?.shape.k ?? "never").toBe("never");
  });

  it("模块初始化期直调依赖函数抛出：吸收后点名调用点（nudo:top-level-call-throws）", () => {
    // 真实的 vitest 形态：依赖导出的函数读它自己的生命周期状态
    // （`let runner; export function init() { return runner.config }`）——
    // 引擎按「先装载依赖、紧接本文件」求值 ⇒ 顶层 `init()` 看起来确定抛。
    const dir = mkdtempSync(join(tmpdir(), "nudo-top-call-throws-"));
    try {
      mkdirSync(join(dir, "node_modules", "dep"), { recursive: true });
      writeFileSync(
        join(dir, "node_modules", "dep", "package.json"),
        JSON.stringify({ name: "dep", type: "module", main: "index.js" }),
        "utf-8",
      );
      writeFileSync(
        join(dir, "node_modules", "dep", "index.js"),
        `let runner;
export function init() { return runner.config; }
`,
        "utf-8",
      );
      const file = join(dir, "demo.test.js");
      const source = `import { init } from "dep";
init();
export function add(a, b) { return a + b; }
`;
      writeFileSync(file, source, "utf-8");
      const result = analyzeFile(file, source);
      const warning = result.diagnostics.find((d) => d.code === "nudo:top-level-call-throws");
      expect(warning).toBeDefined();
      expect(warning!.severity).toBe("warning");
      expect(warning!.message).toContain("init()");
      expect(warning!.message).toContain("TypeError");
      // 模块照常装载：不再是「全文件 unknown」的中止态
      expect(result.diagnostics.some((d) => d.code === "nudo:module-eval-aborted")).toBe(false);
      expect(result.functions.some((f) => f.name === "add")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("模块体 try/catch 包裹依赖调用：进入 catch，不记 nudo:top-level-call-throws", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-top-call-try-"));
    try {
      mkdirSync(join(dir, "node_modules", "dep"), { recursive: true });
      writeFileSync(
        join(dir, "node_modules", "dep", "package.json"),
        JSON.stringify({ name: "dep", type: "module", main: "index.js" }),
        "utf-8",
      );
      writeFileSync(
        join(dir, "node_modules", "dep", "index.js"),
        `let runner;
export function init() { return runner.config; }
`,
        "utf-8",
      );
      const file = join(dir, "demo.test.js");
      const source = `import { init } from "dep";
let v;
try { v = init(); } catch { v = "caught"; }
export function add(a, b) { return a + b; }
export function getV() { return v; }
`;
      writeFileSync(file, source, "utf-8");
      const result = analyzeFile(file, source);
      expect(result.diagnostics.some((d) => d.code === "nudo:top-level-call-throws")).toBe(false);
      expect(result.diagnostics.some((d) => d.code === "nudo:module-eval-aborted")).toBe(false);
      const getV = result.functions.find((f) => f.name === "getV");
      expect(getV).toBeDefined();
      const entry = getV!.cases.find((c) => c.name.startsWith("entry@"));
      expect(entry).toBeDefined();
      expect(formatShape(entry!.abs)).toContain("caught");
      expect(result.functions.some((f) => f.name === "add")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

import { describe, it, expect } from "vitest";
import {
  serializeCaseJson,
  finalizeCaseJson,
  serializeCaseJsonMulti,
} from "@nudojs/service/emit";
import { analyzeFile } from "@nudojs/service";

describe("CaseJson contract v1", () => {
  it("self-contained function has abs in intension", () => {
    const src = `function scale(x) { return x + 1; }\n`;
    const result = analyzeFile("/t/scale.js", src);
    const json = serializeCaseJson(result, "/t/scale.js");
    expect(json.version).toBe(1);
    expect(json.file).toBe("/t/scale.js");
    expect(json.summary.functions).toBeGreaterThan(0);
    const fn = json.functions.find((f) => f.name === "scale");
    expect(fn).toBeDefined();
    expect(fn!.entryOnly).toBe(true);
    const entry = fn!.cases.find((c) => c.name.startsWith("entry@"));
    expect(entry).toBeDefined();
    expect(entry!.intension?.abs).toContain("#");
    expect(entry!.intension?.display).toContain("scale");
    // 外延仍有 TypeValue 字符串
    expect(typeof entry!.result).toBe("string");
  });

  it("multi envelope aggregates per-file envelopes and pathErrors", () => {
    const report = (file: string) => ({
      file,
      passed: 1,
      failed: 0,
      unchecked: 2,
      outcomes: [],
      caseLines: [],
    });
    const env = (file: string, src: string) => {
      const result = analyzeFile(file, src);
      return finalizeCaseJson(
        serializeCaseJson(result, file),
        report(file),
        [],
        0,
      );
    };
    const a = env("/t/a.js", "function scale(x) { return x + 1; }\n");
    const b = env("/t/b.js", "function add(x, y) { return x + y; }\n");
    const pathErrors = [
      { path: "/t/missing.js", code: "nudo:path-io", message: "missing", suggestion: "fix path" },
    ];
    const multi = serializeCaseJsonMulti([a, b], pathErrors, pathErrors);
    expect(multi.version).toBe(1);
    expect(multi.kind).toBe("multi");
    expect(multi.ok).toBe(false);
    expect(multi.reports).toHaveLength(2);
    expect(multi.summary.files).toBe(2);
    expect(multi.summary.functions).toBe(a.summary.functions + b.summary.functions);
    expect(multi.summary.cases).toBe(a.summary.cases + b.summary.cases);
    expect(multi.summary.passed).toBe(2);
    expect(multi.summary.unchecked).toBe(4);
    expect(multi.summary.pathErrors).toBe(1);
    expect(multi.pathErrors).toEqual(pathErrors);
    expect(multi.targetErrors).toEqual(pathErrors);

    const clean = serializeCaseJsonMulti([a, b]);
    expect(clean.ok).toBe(true);
    expect(clean.pathErrors).toBeUndefined();
    expect(clean.targetErrors).toBeUndefined();
    expect(clean.summary.pathErrors).toBeUndefined();
  });

  it("call site cases include args/result strings", () => {
    const src = `
function add(a, b) { return a + b; }
const r = add(2, 3);
`;
    const result = analyzeFile("/t/add.js", src);
    const json = serializeCaseJson(result, "/t/add.js");
    const add = json.functions.find((f) => f.name === "add");
    expect(add!.cases.length).toBeGreaterThan(0);
    expect(add!.cases[0]!.args.length).toBe(2);
    expect(add!.cases[0]!.result).toBe("5");
  });

  it("attaches structured actions to coded diagnostics from the same source as check --json", () => {
    const base = analyzeFile("/t/add.js", "function add(a, b) { return a + b; }\n");
    const at = { start: { line: 1, column: 0 }, end: { line: 1, column: 0 } };
    const result = {
      ...base,
      diagnostics: [
        { range: at, severity: "error", message: "sidecar failed", code: "nudo:contract-load" },
        {
          range: at,
          severity: "info",
          message: "entry only",
          code: "nudo:contract-entry-only",
          suggestions: ["exercise it"],
        },
        { range: at, severity: "info", message: "uncoded", suggestions: ["plain suggestion"] },
        { range: at, severity: "info", message: "bare" },
      ],
    } as typeof base;
    const json = serializeCaseJson(result, "/t/add.js");
    const [load, entryOnly, uncoded, bare] = json.diagnostics;
    // 目标 = 本信封的分析目标 ⇒ 命令可直接执行
    expect(load!.actions).toEqual([
      {
        kind: "info",
        command: "nudo contract --lint /t/add.js",
        label: expect.stringContaining("does not load"),
      },
    ]);
    expect(entryOnly!.actions).toEqual([
      {
        kind: "draft",
        command: "nudo contract --draft /t/add.js",
        label: expect.stringContaining("contract root"),
      },
    ]);
    // 无 code ⇒ 不派生（机器面不得凭 message 猜动作）
    expect(uncoded).not.toHaveProperty("actions");
    expect(bare).not.toHaveProperty("actions");
    // 既有字段不变
    expect(entryOnly!.suggestions).toEqual(["exercise it"]);
  });
});

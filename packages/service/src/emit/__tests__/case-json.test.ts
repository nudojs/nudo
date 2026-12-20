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
});

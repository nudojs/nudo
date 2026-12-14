import { describe, it, expect } from "vitest";
import {
  checkSource,
  formatCheckReport,
  serializeCheckJson,
  serializeCheckJsonMulti,
  pTrue,
} from "../index.ts";
import { withStdImport, stdOpts } from "./nudo-constraints.ts";

describe("CheckJson contract v1", () => {
  const src = `
/**
 * @nudo:contract x positive
 */
function needsPositive(x) {
  if (x > 0) return x;
  return 0;
}
needsPositive(-1);
`;

  it("has stable top-level fields", () => {
    const j = serializeCheckJson(checkSource("c.js", withStdImport(src), pTrue, stdOpts));
    expect(j.version).toBe(1);
    expect(j.file).toBe("c.js");
    expect(j.ok).toBe(false);
    expect(j.summary).toMatchObject({
      errors: expect.any(Number),
      warnings: expect.any(Number),
      infos: expect.any(Number),
      functions: expect.any(Number),
    });
    expect(Array.isArray(j.signatures)).toBe(true);
    expect(Array.isArray(j.issues)).toBe(true);
  });

  it("signatures carry abs display + detail", () => {
    const j = serializeCheckJson(checkSource("c.js", withStdImport(src), pTrue, stdOpts));
    const sig = j.signatures.find((s) => s.name === "needsPositive");
    expect(sig).toBeDefined();
    expect(sig!.params).toEqual(["x"]);
    expect(sig!.abs).toContain("#");
    expect(typeof sig!.conf).toBe("string");
  });

  it("issues carry actual/expected for violations", () => {
    const j = serializeCheckJson(checkSource("c.js", withStdImport(src), pTrue, stdOpts));
    const err = j.issues.find((i) => i.code === "nudo:constraint-violated");
    expect(err).toBeDefined();
    expect(err!.actual).toBeDefined();
    expect(err!.expected).toBeDefined();
    expect(err!.line).toBeGreaterThan(0);
  });

  it("ok file has ok:true and empty error issues", () => {
    const j = serializeCheckJson(
      checkSource("ok.js", `function f(x){ return x+1; }\nf(1);\n`, pTrue, stdOpts),
    );
    expect(j.ok).toBe(true);
    expect(j.issues.filter((i) => i.severity === "error")).toEqual([]);
  });

  it("formatCheckReport shows actual/expected and contract draft fix", () => {
    const bad = checkSource("c.js", withStdImport(src), pTrue, stdOpts);
    const text = formatCheckReport(bad);
    expect(text).toContain("actual:");
    expect(text).toContain("expected:");
    expect(text).toContain("nudo contract --draft");
  });

  it("prim 形态携带 lit(undefined) 的签名 display / abs 仍是字符串（人类面不崩）", () => {
    const r = checkSource(
      "u.ts",
      `export function ret(): string { return (undefined as any) as string; }\n`,
      pTrue,
      stdOpts,
    );
    expect(formatCheckReport(r)).toContain("ret() => undefined");
    const sig = serializeCheckJson(r).signatures.find((s) => s.name === "ret");
    expect(sig).toBeDefined();
    expect(sig!.display).toBe("undefined");
    expect(sig!.abs).toBe("undefined  #exact");
  });

  it("serializeCheckJsonMulti aggregates multi-file envelope", () => {
    const j1 = serializeCheckJson(checkSource("a.js", withStdImport(src), pTrue, stdOpts));
    const j2 = serializeCheckJson(
      checkSource("ok.js", `function f(x){ return x+1; }\nf(1);\n`, pTrue, stdOpts),
    );
    const multi = serializeCheckJsonMulti([j1, j2]);
    expect(multi.kind).toBe("multi");
    expect(multi.version).toBe(1);
    expect(multi.ok).toBe(false);
    expect(multi.summary.files).toBe(2);
    expect(multi.summary.errors).toBe(j1.summary.errors + j2.summary.errors);
    expect(multi.reports).toHaveLength(2);
  });

  it("degraded 计数只在 >0 时出现且 multi 聚合", () => {
    const clean = serializeCheckJson(
      checkSource("clean.js", `export function ok(){ return 1; }`, pTrue, stdOpts),
    );
    expect(clean.summary.degraded).toBeUndefined();

    const degraded = serializeCheckJson(
      checkSource("bad.js", `export function bad(){ using x = foo(); }`, pTrue, stdOpts),
    );
    expect(degraded.summary.degraded).toBe(1);
    expect(degraded.issues.some((i) => i.code === "nudo:unsupported-syntax")).toBe(true);

    const multi = serializeCheckJsonMulti([clean, degraded]);
    expect(multi.summary.degraded).toBe(1);
  });
});

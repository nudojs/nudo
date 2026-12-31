import { describe, it, expect } from "vitest";
import { number, string } from "../contract/constraint-core.ts";
import { andC, array, fn, omit, partial, pick, shape } from "../contract/constraint-builders.ts";
import { keySet } from "../contract/constraint-macros.ts";
import { constraintToEntryAbs } from "../contract/constraint-instantiate.ts";
import { CONSTRAINT_CHAIN_METHOD_NAMES } from "../contract/constraint-surface.ts";
import { checkSource } from "../index.ts";
import { pTrue } from "../pred.ts";

describe("export-root .deprecated(reason?) marker", () => {
  it("is exposed in chain method registry and attaches normalized metadata", () => {
    expect(CONSTRAINT_CHAIN_METHOD_NAMES).toContain("deprecated");
    const noReason = fn({ x: number() }, number()).deprecated();
    expect(noReason.deprecation).toEqual({});
    const withReason = fn({ x: number() }, number()).deprecated("  use v2  ");
    expect(withReason.deprecation).toEqual({ reason: "use v2" });
  });

  it("is preserved across chain order and does not change lowering", () => {
    const f = fn({ x: string().optional() }, number()).optional().deprecated("old");
    expect(f.isOptional).toBe(true);
    expect(f.deprecation).toEqual({ reason: "old" });
    // Trimming to empty still records a deprecation marker without reason.
    expect(fn({ x: number() }, number()).deprecated("   ").deprecation).toEqual({});

    const lowered = constraintToEntryAbs(fn({ x: number() }, string()).deprecated("old"), "f");
    expect(lowered.shape.k).toBe("fn");
    if (lowered.shape.k === "fn") {
      expect(lowered.shape.paramTypes?.length).toBe(1);
      expect(lowered.shape.paramTypes?.[0]?.shape.k).toBe("prim");
    }
  });

  it("rejects invalid reasons", () => {
    expect(() => fn({ x: number() }, number()).deprecated(42 as unknown as string)).toThrow(
      /reason must be a string/,
    );
    expect(() => fn({ x: number() }, number()).deprecated("x".repeat(513))).toThrow(
      /exceeds 512/,
    );
  });

  it("rejects nested deprecation markers at construction time", () => {
    expect(() => fn({ x: number().deprecated() }, number())).toThrow(
      /\.deprecated\(\) is only supported on export root/,
    );
    expect(() => fn({ x: number() }, number().deprecated())).toThrow(
      /\.deprecated\(\) is only supported on export root/,
    );
    expect(() => shape({ x: number().deprecated() })).toThrow(
      /\.deprecated\(\) is only supported on export root/,
    );
    expect(() => array(number().deprecated())).toThrow(
      /\.deprecated\(\) is only supported on export root/,
    );
    expect(() => andC(number().deprecated(), number())).toThrow(
      /\.deprecated\(\) is only supported on export root/,
    );
    const deprecatedShape = shape({ x: number() }).deprecated("legacy shape");
    expect(() => partial(deprecatedShape)).toThrow(/only supported on export root/);
    expect(() => pick(deprecatedShape, ["x"])).toThrow(/only supported on export root/);
    expect(() => omit(deprecatedShape, ["x"])).toThrow(/only supported on export root/);
    expect(() => keySet(deprecatedShape)).toThrow(/cannot contain \.deprecated\(\)/);
  });


  it("supports escape-marker deprecation via fn options and independent markers", () => {
    const fromOpts = fn({ x: number() }, number(), { skip: true, deprecated: "  use v2  " });
    expect(fromOpts.fn?.escape).toBe("skip");
    expect(fromOpts.deprecation).toEqual({ reason: "use v2" });
    expect(fn({ x: number() }, number(), { deprecated: true }).deprecation).toEqual({});
    expect(fn({ x: number() }, number(), { deprecated: "  " }).deprecation).toEqual({});
    expect(() =>
      fn({ x: number() }, number(), { deprecated: 42 as unknown as string }),
    ).toThrow(/deprecated must be true or a string/);
    expect(() =>
      fn({ x: number() }, number(), { deprecated: "x".repeat(513) }),
    ).toThrow(/exceeds 512/);

    const source = [
      "export function legacy() { return 1; }",
      "export function use() { return legacy(); }",
    ].join("\n");
    const sidecar = 'export const legacy = { skip: true, deprecated: "  use modern  " };\n';
    const report = checkSource("/t/caller.js", source, pTrue, {
      loadModule: (spec) => (spec.endsWith("caller.nudo.js") ? sidecar : undefined),
      fromFile: "/t/caller.js",
      entryThrows: "off",
    });
    const warning = report.issues.find((i) => i.code === "nudo:contract-deprecated");
    expect(warning).toBeDefined();
    expect(warning?.severity).toBe("warning");
    expect(warning?.line).toBe(2);
    expect(warning?.message).toContain("use modern");

    const invalidSidecar = 'export const legacy = { skip: true, deprecated: 42 };\n';
    const invalid = checkSource("/t/caller.js", source, pTrue, {
      loadModule: (spec) =>
        spec.endsWith("caller.nudo.js") ? invalidSidecar : undefined,
      fromFile: "/t/caller.js",
      entryThrows: "off",
    });
    const loadError = invalid.issues.find((i) => i.code === "nudo:contract-load");
    expect(loadError?.message).toContain("deprecated must be true or a string reason");
  });

  it("emits warning diagnostics at local and indirect call sites, not declarations or fresh exports", () => {
    const source = [
      "export function legacy(x) { return x; }",
      "export function fresh(x) { return x; }",
      "export function use(v) {",
      "  const a = legacy(v);",
      "  const b = legacy.call(null, v);",
      "  return fresh(v) + a + b;",
      "}",
    ].join("\n");
    const sidecar = [
      'import { fn, number } from "@nudojs/core";',
      'export const legacy = fn({ x: number() }, number()).deprecated("use fresh");',
      'export const fresh = fn({ x: number() }, number());',
    ].join("\n");
    const report = checkSource("/t/caller.js", source, pTrue, {
      loadModule: (spec) => (spec.endsWith("caller.nudo.js") ? sidecar : undefined),
      fromFile: "/t/caller.js",
      entryThrows: "off",
    });
    const warnings = report.issues.filter((i) => i.code === "nudo:contract-deprecated");
    expect(warnings).toHaveLength(2);
    expect(warnings.map((i) => i.line)).toEqual([4, 5]);
    for (const issue of warnings) {
      expect(issue.severity).toBe("warning");
      expect(issue.fn).toBe("legacy");
      expect(issue.message).toContain("@deprecated");
      expect(issue.message).toContain("use fresh");
      expect(issue.suggestion).toContain("legacy");
    }
  });
});

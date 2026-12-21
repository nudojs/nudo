import { describe, it, expect } from "vitest";
import {
  andC,
  array,
  constraintToEntryAbs,
  fn,
  keySet,
  number,
  omit,
  partial,
  pick,
  shape,
  string,
} from "../constraint.ts";
import { CONSTRAINT_CHAIN_METHOD_NAMES } from "../constraint.ts";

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
});

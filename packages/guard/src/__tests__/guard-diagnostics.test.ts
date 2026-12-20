import { describe, it, expect } from "vitest";
import {
  abs,
  anyAbs,
  num,
  obj,
  undefAbs,
  unknown,
  type Abs,
} from "@nudojs/core";
import { analyzeFile } from "@nudojs/service";
import {
  dtsModuleSurface,
  resolveEntrySemantics,
  type EntrySemantics,
} from "@nudojs/service/emit";
import { projectGuard } from "../index.ts";

type GuardModule = Record<string, (...args: unknown[]) => unknown>;

async function loadGuard(code: string): Promise<GuardModule> {
  const url = `data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`;
  return (await import(/* @vite-ignore */ url)) as GuardModule;
}

function semanticsOf(source: string, name = "f"): EntrySemantics {
  const path = `/test/guard-diagnostics-${name}.js`;
  const result = analyzeFile(path, source);
  const fn = result.functions.find((f) => f.name === name);
  if (!fn) throw new Error(`function not found: ${name}`);
  return resolveEntrySemantics(fn, undefined, dtsModuleSurface(source));
}

function entry(
  absParam: Abs,
  returnAbs: Abs,
  name = "f",
): EntrySemantics {
  return {
    name,
    signatureKind: "main",
    params: [{ name: "x", abs: absParam, optional: false, rest: false, route: "observed" }],
    returnAbs,
    returnRoute: "observed",
  };
}

describe("guard v1 unsupported shapes fail closed with diagnostics", () => {
  it("unconstrained unknown params/returns produce diagnostics and fail-closed stubs", async () => {
    const sem = semanticsOf(`export function f(x) { return x; }`);
    const projection = projectGuard([sem]);
    expect(projection.entries[0]?.ok).toBe(false);
    expect(projection.diagnostics.map((d) => [d.code, d.entry, d.path])).toEqual([
      ["guard-unsupported", "f", "args[0]"],
      ["guard-unsupported", "f", "return"],
    ]);
    expect(projection.declaration).toContain(
      "export declare function validateF(...args: unknown[]): GuardResult;",
    );
    expect(projection.declaration).toContain(
      "export declare function isF(...args: unknown[]): boolean;",
    );
    expect(projection.declaration).toContain(
      "export declare function assertF(...args: unknown[]): void;",
    );
    expect(projection.declaration).toContain(
      "export declare function validateFReturn(value: unknown): GuardResult;",
    );
    expect(projection.declaration).toContain(
      "export declare function isFReturn(value: unknown): boolean;",
    );
    expect(projection.declaration).toContain(
      "export declare function assertFReturn(value: unknown): void;",
    );
    const mod = await loadGuard(projection.code);
    const validate = mod.validateF as (...args: unknown[]) => {
      ok: boolean;
      path?: string;
      expected?: string;
    };
    expect(validate("anything")).toMatchObject({ ok: false, path: "entry" });
    expect(mod.isF("anything")).toBe(false);
    expect(() => (mod.assertF as (x: unknown) => void)("anything")).toThrow(TypeError);
    expect(mod.isFReturn("anything")).toBe(false);
    expect(mod.isFReturn(1)).toBe(false);
  });

  it("generic/HOF entries are rejected as unsupported signature kinds", async () => {
    const sem = semanticsOf(
      `export function apply(items, transform) { return items.map(transform); }`,
      "apply",
    );
    expect(sem.signatureKind).toBe("hof");
    const projection = projectGuard([sem]);
    expect(projection.diagnostics.some((d) => d.entry === "apply" && d.code === "guard-unsupported")).toBe(true);
    const mod = await loadGuard(projection.code);
    expect(mod.isApply(1, 2)).toBe(false);
    expect(() => (mod.assertApply as (...args: unknown[]) => void)(1, 2)).toThrow(TypeError);
  });

  it("tuple holes, index signatures, array views, and brands are diagnosed without silent acceptance", async () => {
    const tupleHoles = abs(
      { k: "tuple", elements: [num(), undefAbs()], holes: [1] },
      undefined,
      undefined,
      "exact",
    );
    const holes = projectGuard([entry(tupleHoles, num(), "holes")]);
    expect(holes.diagnostics).toHaveLength(1);
    expect(holes.diagnostics[0]!.message).toContain("tuple holes");
    const holesMod = await loadGuard(holes.code);
    expect(holesMod.isHoles([1, undefined])).toBe(false);

    const indexed = abs(
      {
        k: "obj",
        slots: {},
        index: { key: num(), value: num() },
      },
      undefined,
      undefined,
      "exact",
    );
    const index = projectGuard([entry(indexed, num(), "indexed")]);
    expect(index.diagnostics[0]!.message).toContain("index signatures");
    expect((await loadGuard(index.code)).isIndexed({ a: 1 })).toBe(false);

    const view = abs(
      {
        k: "obj",
        slots: { "0": { value: num() }, length: { value: num() } },
        view: "array",
      },
      undefined,
      undefined,
      "exact",
    );
    const arrayView = projectGuard([entry(view, num(), "view")]);
    expect(arrayView.diagnostics[0]!.message).toContain("array-view");
    expect((await loadGuard(arrayView.code)).isView([1])).toBe(false);

    const brand = abs(
      { k: "brand", name: "Counter", shape: obj({}) },
      undefined,
      undefined,
      "exact",
    );
    const branded = projectGuard([entry(brand, num(), "branded")]);
    expect(branded.diagnostics[0]!.message).toContain("branded shape");
    expect((await loadGuard(branded.code)).isBranded(new Map())).toBe(false);

    for (const name of ["Map<string, number>", "Nope"]) {
      const unsupported = abs(
        { k: "brand", name, shape: obj({}) },
        undefined,
        undefined,
        "exact",
      );
      const projection = projectGuard([entry(unsupported, num(), "branded")]);
      expect(projection.diagnostics[0]!.code).toBe("guard-unsupported");
      expect(projection.diagnostics[0]!.message).toContain("branded shape");
      expect((await loadGuard(projection.code)).isBranded(new Map())).toBe(false);
    }
  });

  it("a raw non-declared any is rejected rather than silently accepted; unknown is rejected too", () => {
    const projection = projectGuard([entry(anyAbs, unknown, "anyish")]);
    const paths = projection.diagnostics.map((d) => [d.path, d.message]);
    expect(paths[0]![0]).toBe("args[0]");
    expect(paths[0]![1]).toContain("non-declared any");
    expect(paths[1]![0]).toBe("return");
    expect(paths[1]![1]).toContain("unknown");
  });

  it("includeReturn false skips return diagnostics while supported params still validate", async () => {
    const sem = entry(num(), unknown, "inputOnly");
    const withoutReturn = projectGuard([sem], { includeReturn: false });
    expect(withoutReturn.diagnostics).toEqual([]);
    expect(withoutReturn.entries[0]?.validateReturn).toBeUndefined();
    expect(withoutReturn.declaration).toContain(
      "export declare function validateInputOnly(...args: unknown[]): GuardResult;",
    );
    expect(withoutReturn.declaration).not.toContain("InputOnlyReturn");
    const mod = await loadGuard(withoutReturn.code);
    expect(mod.isInputOnly(1)).toBe(true);
    expect(mod.isInputOnly("x")).toBe(false);

    const withReturn = projectGuard([sem]);
    expect(withReturn.diagnostics.map((d) => d.path)).toEqual(["return"]);
  });

  it("empty entry names produce an explicit invalid-entry diagnostic", () => {
    const projection = projectGuard([entry(num(), num(), "")]);
    expect(projection.diagnostics[0]?.code).toBe("guard-invalid-entry");
    expect(projection.entries[0]?.ok).toBe(false);
  });
});

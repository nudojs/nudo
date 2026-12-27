import { describe, it, expect } from "vitest";
import {
  abs,
  anyAbs,
  app,
  eq,
  gt,
  lit,
  num,
  obj,
  undefAbs,
  unknown,
  v,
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
  it("check-only relational obligations fail closed instead of checking only the number domain", async () => {
    const sem: EntrySemantics = {
      ...entry(num(), num()),
      relational: ['return: rel(">", "lo")'],
    };
    const projection = projectGuard([sem]);
    expect(projection.entries[0]?.ok).toBe(false);
    expect(projection.diagnostics).toEqual([
      {
        code: "guard-unsupported",
        severity: "error",
        entry: "f",
        path: "entry",
        message:
          'relational contract obligation(s) return: rel(">", "lo") are check-only and cannot be validated at runtime',
      },
    ]);
    expect(projection.code).toContain("guard v1 unsupported");
    const mod = await loadGuard(projection.code);
    expect(mod.isF!(1)).toBe(false);
  });

  it("custom brands fail closed without a registry and resolve by name with brandRegistry", async () => {
    const brand = abs(
      { k: "brand", name: "UserId", shape: obj({}) },
      undefined,
      undefined,
      "exact",
    );
    const sem = entry(brand, num(), "branded");

    const without = projectGuard([sem]);
    expect(without.entries[0]?.ok).toBe(false);
    expect(without.diagnostics[0]).toMatchObject({ code: "guard-unsupported", path: "args[0]" });

    const withRegistry = projectGuard([sem], { brandRegistry: "./brands.js" });
    expect(withRegistry.entries[0]?.ok).toBe(true);
    expect(withRegistry.diagnostics).toEqual([]);
    expect(withRegistry.code).toContain('import * as __nudoBrands from "./brands.js";');
    expect(withRegistry.code).toContain('__isRegistryBrand(v, "UserId")');
    expect(withRegistry.code).toContain("function __isRegistryBrand(v, name)");
    expect(withRegistry.code).not.toContain('__isBrand(v, "UserId")');

    const registryUrl = `data:text/javascript;base64,${Buffer.from(
      "export function UserId(v) { return typeof v === 'number' && Number.isInteger(v); }\n",
      "utf8",
    ).toString("base64")}`;
    const withUserIds = await loadGuard(
      withRegistry.code.replace('"./brands.js"', JSON.stringify(registryUrl)),
    );
    expect(withUserIds.isBranded!(3)).toBe(true);
    expect(withUserIds.isBranded!(1.5)).toBe(false);
    expect(withUserIds.isBranded!("3")).toBe(false);

    const missingUrl = `data:text/javascript;base64,${Buffer.from(
      "export const Other = () => true;\n",
      "utf8",
    ).toString("base64")}`;
    const missing = await loadGuard(
      withRegistry.code.replace('"./brands.js"', JSON.stringify(missingUrl)),
    );
    expect(missing.isBranded!(3)).toBe(false);

    const throwingUrl = `data:text/javascript;base64,${Buffer.from(
      "export function UserId() { throw new Error('boom'); }\n",
      "utf8",
    ).toString("base64")}`;
    const throwing = await loadGuard(
      withRegistry.code.replace('"./brands.js"', JSON.stringify(throwingUrl)),
    );
    expect(throwing.isBranded!(3)).toBe(false);
  });

  it("brandRegistry stays unused without custom brands and rejects empty specifiers", () => {
    const projection = projectGuard([entry(num(), num(), "plain")], { brandRegistry: "./brands.js" });
    expect(projection.entries[0]?.ok).toBe(true);
    expect(projection.code).not.toContain("__nudoBrands");
    expect(() => projectGuard([entry(num(), num(), "plain")], { brandRegistry: "   " })).toThrow(
      TypeError,
    );
  });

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

  it("tuple holes are accepted while non-hole tuples keep dense validation", async () => {
    const tupleHoles = abs(
      { k: "tuple", elements: [num(), undefAbs(), num()], holes: [1] },
      undefined,
      undefined,
      "exact",
    );
    const holes = projectGuard([entry(tupleHoles, num(), "holes")]);
    expect(holes.diagnostics).toEqual([]);
    expect(holes.entries[0]?.ok).toBe(true);
    const holesMod = await loadGuard(holes.code);
    expect(holesMod.isHoles([1, , 3])).toBe(true);
    expect(holesMod.isHoles([1, undefined, 3])).toBe(false);
    expect(holesMod.isHoles([1, 2, 3])).toBe(false);

    const denseTuple = abs(
      { k: "tuple", elements: [num(), num()] },
      undefined,
      undefined,
      "exact",
    );
    const dense = projectGuard([entry(denseTuple, num(), "dense")]);
    expect(dense.diagnostics).toEqual([]);
    expect(dense.entries[0]?.ok).toBe(true);
    const denseMod = await loadGuard(dense.code);
    expect(denseMod.isDense([1, 2])).toBe(true);
    expect(denseMod.isDense([1, undefined])).toBe(false);
    expect(denseMod.isDense([1, "x"])).toBe(false);
  });

  it("unsupported index keys, array views, and brands are diagnosed without silent acceptance", async () => {
    const badIndexKeys: Array<{ label: string; key: Abs }> = [
      { label: "unknown", key: abs({ k: "unknown" }, undefined, undefined, "exact") },
      { label: "any", key: anyAbs },
      {
        label: "symbol",
        key: abs({ k: "prim", type: "symbol" }, undefined, undefined, "exact"),
      },
      { label: "object", key: abs({ k: "obj", slots: {} }, undefined, undefined, "exact") },
    ];
    for (const { label, key } of badIndexKeys) {
      const indexed = abs(
        { k: "obj", slots: {}, index: { key, value: num() } },
        undefined,
        undefined,
        "exact",
      );
      const projection = projectGuard([entry(indexed, num(), "indexed")]);
      expect(projection.entries[0]?.ok, label).toBe(false);
      expect(projection.diagnostics[0]!.code, label).toBe("guard-unsupported");
      expect(projection.diagnostics[0]!.path, label).toBe("args[0][index]");
      expect(projection.diagnostics[0]!.message, label).toContain("index signature keys");
      expect((await loadGuard(projection.code)).isIndexed({ a: 1 }), label).toBe(false);
    }

    const badEff = abs(
      { k: "eff", eff: "stream" as never, inner: num() },
      undefined,
      undefined,
      "exact",
    );
    const eff = projectGuard([entry(badEff, num(), "streamed")]);
    expect(eff.entries[0]?.ok).toBe(false);
    expect(eff.diagnostics[0]!.message).toContain("effect shape");
    expect((await loadGuard(eff.code)).isStreamed(Promise.resolve(1))).toBe(false);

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

  it("supports restArgs signatures only with a supported rest element domain", async () => {
    const skipped = semanticsOf(
      `/** @nudo:skip => number() */\nexport function f(...xs) { return xs.length; }`,
    );
    expect(skipped.signatureKind).toBe("restArgs");
    const unknownRest = projectGuard([skipped]);
    expect(unknownRest.entries[0]?.ok).toBe(false);
    expect(unknownRest.diagnostics.map((d) => [d.code, d.path])).toEqual([
      ["guard-unsupported", "args[0][]"],
    ]);
    expect(unknownRest.diagnostics[0]!.message).toContain("unknown");
    const unknownMod = await loadGuard(unknownRest.code);
    expect(unknownMod.isF(1, 2)).toBe(false);
    expect(unknownMod.isFReturn(1)).toBe(false);

    const rawAnyRest = projectGuard([
      {
        name: "anyRest",
        signatureKind: "restArgs",
        params: [
          { name: "args", abs: abs({ k: "arr", element: anyAbs }, undefined, undefined, "exact"), optional: false, rest: true, route: "degraded" },
        ],
        returnAbs: num(),
        returnRoute: "degraded",
      },
    ]);
    expect(rawAnyRest.entries[0]?.ok).toBe(false);
    expect(rawAnyRest.diagnostics.map((d) => d.path)).toEqual(["args[0][]"]);
    expect(rawAnyRest.diagnostics[0]!.message).toContain("non-declared any");
    expect((await loadGuard(rawAnyRest.code)).isAnyRest(1)).toBe(false);
  });

  it("malformed rest bindings fail closed with explicit diagnostics", async () => {
    const cases: Array<{ label: string; params: EntrySemantics["params"][number][] }> = [
      {
        label: "nonArray",
        params: [{ name: "args", abs: num(), optional: false, rest: true, route: "observed" }],
      },
      {
        label: "notLast",
        params: [
          { name: "args", abs: abs({ k: "arr", element: num() }, undefined, undefined, "exact"), optional: false, rest: true, route: "observed" },
          { name: "x", abs: num(), optional: false, rest: false, route: "observed" },
        ],
      },
      {
        label: "optionalRest",
        params: [{ name: "args", abs: abs({ k: "arr", element: num() }, undefined, undefined, "exact"), optional: true, rest: true, route: "observed" }],
      },
    ];
    for (const { label, params } of cases) {
      const sem: EntrySemantics = {
        name: "f",
        signatureKind: "restArgs",
        params,
        returnAbs: num(),
        returnRoute: "observed",
      };
      const projection = projectGuard([sem]);
      expect(projection.entries[0]?.ok, label).toBe(false);
      expect(projection.diagnostics[0]?.code, label).toBe("guard-unsupported");
      expect(projection.diagnostics[0]?.path, label).toBe("args[0]");
      expect(projection.diagnostics[0]?.message, label).toContain("malformed rest parameter");
      expect((await loadGuard(projection.code)).isF(), label).toBe(false);
    }
  });
});

describe("guard v1 unsupported predicates fail closed with diagnostics", () => {
  it("non-own terms and unknown app terms fail closed instead of being ignored", async () => {
    const own = v("x");
    const badParam = abs(
      { k: "prim", type: "number" },
      own,
      gt(v("other"), lit(0)),
      "exact",
    );
    const retOwn = v("r");
    const badReturn = abs(
      { k: "prim", type: "number" },
      retOwn,
      eq(app("unknownFn", [retOwn]), lit(0)),
      "exact",
    );
    const sem = entry(badParam, badReturn, "pred");
    const projection = projectGuard([sem]);
    expect(projection.entries[0]?.ok).toBe(false);
    expect(projection.diagnostics.map((d) => [d.code, d.path])).toEqual([
      ["guard-unsupported", "args[0]"],
      ["guard-unsupported", "return"],
    ]);
    expect(projection.diagnostics.every((d) => d.message.includes("predicate"))).toBe(true);
    expect(projection.code).toContain("guard v1 unsupported");
    const mod = await loadGuard(projection.code);
    expect(mod.isPred?.(1)).toBe(false);
    expect(mod.isPredReturn?.(1)).toBe(false);
  });
});

import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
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
import { projectGuard } from "../../guard/index.ts";
import { projectSchema } from "../index.ts";

type ZodSchemaLike = { safeParse(value: unknown): { success: boolean } };
type SchemaModule = Record<string, ZodSchemaLike | undefined>;

const require = createRequire(import.meta.url);
const zodDir = dirname(require.resolve("zod/package.json"));
const ZOD_URL = pathToFileURL(join(zodDir, "index.js")).href;

async function loadSchema(code: string): Promise<SchemaModule> {
  const executable = code.replace('from "zod"', `from ${JSON.stringify(ZOD_URL)}`);
  const url = `data:text/javascript;base64,${Buffer.from(executable, "utf8").toString("base64")}`;
  return (await import(/* @vite-ignore */ url)) as SchemaModule;
}

function semanticsOf(source: string, name = "f"): EntrySemantics {
  const path = `/test/schema-diagnostics-${name}.js`;
  const result = analyzeFile(path, source);
  const fn = result.functions.find((f) => f.name === name);
  if (!fn) throw new Error(`function not found: ${name}`);
  return resolveEntrySemantics(fn, undefined, dtsModuleSurface(source));
}

function entry(paramAbs: Abs, returnAbs: Abs, name = "f"): EntrySemantics {
  return {
    name,
    signatureKind: "main",
    params: [{ name: "x", abs: paramAbs, optional: false, rest: false, route: "observed" }],
    returnAbs,
    returnRoute: "observed",
  };
}

function comparable(
  diags: ReadonlyArray<{ code: string; entry: string; path: string; message: string }>,
): Array<{ kind: string; entry: string; path: string; message: string }> {
  return diags.map(({ code, entry, path, message }) => ({
    kind: code.replace(/^(guard|schema)-/, ""),
    entry,
    path,
    message,
  }));
}

function expectAlignedForUnsupported(sem: EntrySemantics): void {
  const guard = projectGuard([sem]);
  const schema = projectSchema([sem]);
  expect(guard.entries[0]?.ok).toBe(false);
  expect(schema.entries[0]?.ok).toBe(false);
  expect(comparable(schema.diagnostics)).toEqual(comparable(guard.diagnostics));
  expect(schema.code).toContain("z.never()");
  expect(schema.code).not.toContain("z.any()");
  expect(schema.declaration).toContain('import type { z } from "zod";');
  expect(schema.declaration).toContain(
    `export declare const ${schema.entries[0]!.args}: z.ZodType;`,
  );
  expect(schema.declaration).toContain(
    `export declare const ${schema.entries[0]!.return!}: z.ZodType;`,
  );
  expect(schema.diagnostics.every((d) => d.code === "schema-unsupported")).toBe(true);
}

describe("schema (zod) unsupported shapes fail closed with guard-aligned diagnostics", () => {
  it("check-only relational obligations fail closed and align with guard diagnostics", async () => {
    const sem: EntrySemantics = {
      ...entry(num(), num()),
      relational: ['return: rel(">", "lo")'],
    };
    const projection = projectSchema([sem]);
    expect(projection.entries[0]?.ok).toBe(false);
    expect(projection.diagnostics.map((d) => [d.code, d.entry, d.path])).toEqual([
      ["schema-unsupported", "f", "entry"],
    ]);
    expectAlignedForUnsupported(sem);
    const mod = await loadSchema(projection.code);
    const args = mod.FArgs;
    if (!args) throw new Error("fail-closed stub missing");
    expect(args.safeParse([1, 0]).success).toBe(false);
  });

  it("custom brands resolve by name when brandRegistry is configured and stay aligned with guard", async () => {
    const brand = abs(
      { k: "brand", name: "UserId", shape: obj({}) },
      undefined,
      undefined,
      "exact",
    );
    const sem = entry(brand, num(), "branded");
    expectAlignedForUnsupported(sem);

    const projection = projectSchema([sem], { brandRegistry: "./brands.js" });
    expect(projection.entries[0]?.ok).toBe(true);
    expect(projection.diagnostics).toEqual([]);
    expect(projection.code).toContain('import * as __nudoBrands from "./brands.js";');
    expect(projection.code).toContain('__isRegistryBrand(v, "UserId")');
    expect(projection.code).not.toContain('__isBrand(v, "UserId")');

    const registryUrl = `data:text/javascript;base64,${Buffer.from(
      "export function UserId(v) { return typeof v === 'number' && Number.isInteger(v); }\n",
      "utf8",
    ).toString("base64")}`;
    const mod = await loadSchema(
      projection.code.replace('"./brands.js"', JSON.stringify(registryUrl)),
    );
    expect(mod.BrandedArgs!.safeParse([3]).success).toBe(true);
    expect(mod.BrandedArgs!.safeParse([1.5]).success).toBe(false);
  });

  it("unconstrained unknown params/returns produce diagnostics and z.never stubs", async () => {
    const sem = semanticsOf(`export function f(x) { return x; }`);
    const projection = projectSchema([sem]);
    expect(projection.entries[0]?.ok).toBe(false);
    expect(projection.diagnostics.map((d) => [d.code, d.entry, d.path])).toEqual([
      ["schema-unsupported", "f", "args[0]"],
      ["schema-unsupported", "f", "return"],
    ]);
    expectAlignedForUnsupported(sem);

    const mod = await loadSchema(projection.code);
    const args = mod.FArgs;
    const ret = mod.FReturn;
    if (!args || !ret) throw new Error("fail-closed stubs missing");
    expect(args.safeParse(["anything"]).success).toBe(false);
    expect(args.safeParse([]).success).toBe(false);
    expect(ret.safeParse(1).success).toBe(false);
    expect(ret.safeParse("anything").success).toBe(false);
  });

  it("generic/HOF entries are rejected as unsupported signature kinds", () => {
    const sem = semanticsOf(
      `export function apply(items, transform) { return items.map(transform); }`,
      "apply",
    );
    expect(sem.signatureKind).toBe("hof");
    const projection = projectSchema([sem]);
    expect(projection.diagnostics.some((d) => d.entry === "apply" && d.code === "schema-unsupported")).toBe(true);
    expectAlignedForUnsupported(sem);
  });

  it("tuple holes are accepted and enforce absence at hole positions", async () => {
    const holesParam = abs(
      { k: "tuple", elements: [num(), undefAbs(), num()], holes: [1] },
      undefined,
      undefined,
      "exact",
    );
    const projection = projectSchema([entry(holesParam, num(), "holes")]);
    expect(projection.diagnostics).toEqual([]);
    expect(projection.entries[0]?.ok).toBe(true);
    const mod = await loadSchema(projection.code);
    const args = mod[projection.entries[0]!.args];
    if (!args) throw new Error("generated tuple holes schema missing");
    expect(args.safeParse([[1, , 3]]).success).toBe(true);
    expect(args.safeParse([[1, undefined, 3]]).success).toBe(false);
    expect(args.safeParse([[1, 2, 3]]).success).toBe(false);
    expect(args.safeParse([[1, , 3, 4]]).success).toBe(false);

    const denseParam = abs(
      { k: "tuple", elements: [num(), num()] },
      undefined,
      undefined,
      "exact",
    );
    const dense = projectSchema([entry(denseParam, num(), "dense")]);
    expect(dense.diagnostics).toEqual([]);
    const denseMod = await loadSchema(dense.code);
    const denseArgs = denseMod[dense.entries[0]!.args];
    if (!denseArgs) throw new Error("generated dense tuple schema missing");
    expect(denseArgs.safeParse([[1, 2]]).success).toBe(true);
    expect(denseArgs.safeParse([[1, undefined]]).success).toBe(false);
    expect(denseArgs.safeParse([[1, "x"]]).success).toBe(false);
  });

  it("every unsupported Abs shape matches guard diagnostics and rejects all values", async () => {
    const cases: Array<{ name: string; param: Abs }> = [
      {
        name: "indexUnknownKey",
        param: abs(
          {
            k: "obj",
            slots: {},
            index: { key: abs({ k: "unknown" }, undefined, undefined, "exact"), value: num() },
          },
          undefined,
          undefined,
          "exact",
        ),
      },
      {
        name: "indexAnyKey",
        param: abs(
          { k: "obj", slots: {}, index: { key: anyAbs, value: num() } },
          undefined,
          undefined,
          "exact",
        ),
      },
      {
        name: "indexSymbolKey",
        param: abs(
          {
            k: "obj",
            slots: {},
            index: {
              key: abs({ k: "prim", type: "symbol" }, undefined, undefined, "exact"),
              value: num(),
            },
          },
          undefined,
          undefined,
          "exact",
        ),
      },
      {
        name: "indexObjectKey",
        param: abs(
          {
            k: "obj",
            slots: {},
            index: { key: abs({ k: "obj", slots: {} }, undefined, undefined, "exact"), value: num() },
          },
          undefined,
          undefined,
          "exact",
        ),
      },
      {
        name: "badEff",
        param: abs(
          { k: "eff", eff: "stream" as never, inner: num() },
          undefined,
          undefined,
          "exact",
        ),
      },
      {
        name: "view",
        param: abs(
          { k: "obj", slots: { "0": { value: num() }, length: { value: num() } }, view: "array" },
          undefined,
          undefined,
          "exact",
        ),
      },
      {
        name: "branded",
        param: abs({ k: "brand", name: "Counter", shape: obj({}) }, undefined, undefined, "exact"),
      },
      {
        name: "genericBrand",
        param: abs(
          { k: "brand", name: "Map<string, number>", shape: obj({}) },
          undefined,
          undefined,
          "exact",
        ),
      },
      {
        name: "unknownBrand",
        param: abs({ k: "brand", name: "Nope", shape: obj({}) }, undefined, undefined, "exact"),
      },
      {
        name: "internal",
        param: abs(
          { k: "obj", slots: { hidden: { value: num(), internal: true } } },
          undefined,
          undefined,
          "exact",
        ),
      },
      {
        name: "symbolKeyed",
        param: abs(
          { k: "obj", slots: { key: { value: num(), symbolKey: true } } },
          undefined,
          undefined,
          "exact",
        ),
      },
    ];

    for (const testCase of cases) {
      const sem = entry(testCase.param, num(), testCase.name);
      expectAlignedForUnsupported(sem);
      const projection = projectSchema([sem]);
      const mod = await loadSchema(projection.code);
      const args = mod[`${projection.entries[0]!.ident}Args`];
      const ret = mod[`${projection.entries[0]!.ident}Return`];
      if (!args || !ret) throw new Error(`stubs missing for ${testCase.name}`);
      expect(args.safeParse([{ a: 1 }]).success).toBe(false);
      expect(args.safeParse([[1, undefined]]).success).toBe(false);
      expect(ret.safeParse(1).success).toBe(false);
    }
  });

  it("a raw non-declared any and unknown are rejected rather than silently accepted", () => {
    const projection = projectSchema([entry(anyAbs, unknown, "anyish")]);
    const paths = projection.diagnostics.map((d) => [d.path, d.message]);
    expect(paths[0]![0]).toBe("args[0]");
    expect(paths[0]![1]).toContain("non-declared any");
    expect(paths[1]![0]).toBe("return");
    expect(paths[1]![1]).toContain("unknown");
    expectAlignedForUnsupported(entry(anyAbs, unknown, "anyish"));
  });

  it("includeReturn false skips return diagnostics while input diagnostics remain", () => {
    const sem = entry(num(), unknown, "inputOnly");
    const withoutReturn = projectSchema([sem], { includeReturn: false });
    expect(withoutReturn.diagnostics).toEqual([]);
    expect(withoutReturn.entries[0]?.ok).toBe(true);
    expect(withoutReturn.entries[0]?.return).toBeUndefined();

    const withReturn = projectSchema([sem]);
    expect(withReturn.diagnostics.map((d) => d.path)).toEqual(["return"]);
    expect(withReturn.entries[0]?.ok).toBe(false);
  });

  it("empty entry names produce an explicit invalid-entry diagnostic", () => {
    const sem = entry(num(), num(), "");
    const guard = projectGuard([sem]);
    const projection = projectSchema([sem]);
    expect(projection.diagnostics[0]?.code).toBe("schema-invalid-entry");
    expect(projection.entries[0]?.ok).toBe(false);
    expect(comparable(projection.diagnostics)).toEqual(comparable(guard.diagnostics));
  });

  it("supports restArgs signatures only with a supported rest element domain", async () => {
    const skipped = semanticsOf(
      `/** @nudo:skip => number() */\nexport function f(...xs) { return xs.length; }`,
    );
    expect(skipped.signatureKind).toBe("restArgs");
    const unknownRest = projectSchema([skipped]);
    expect(unknownRest.entries[0]?.ok).toBe(false);
    expect(unknownRest.diagnostics.map((d) => [d.code, d.path])).toEqual([
      ["schema-unsupported", "args[0][]"],
    ]);
    expect(unknownRest.diagnostics[0]!.message).toContain("unknown");
    expectAlignedForUnsupported(skipped);

    const rawAnyRest: EntrySemantics = {
      name: "anyRest",
      signatureKind: "restArgs",
      params: [
        { name: "args", abs: abs({ k: "arr", element: anyAbs }, undefined, undefined, "exact"), optional: false, rest: true, route: "degraded" },
      ],
      returnAbs: num(),
      returnRoute: "degraded",
    };
    expectAlignedForUnsupported(rawAnyRest);
    const rawAnyProjection = projectSchema([rawAnyRest]);
    expect(rawAnyProjection.diagnostics.map((d) => d.path)).toEqual(["args[0][]"]);
    expect(rawAnyProjection.diagnostics[0]!.message).toContain("non-declared any");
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
      expectAlignedForUnsupported(sem);
      const projection = projectSchema([sem]);
      expect(projection.diagnostics[0]?.code, label).toBe("schema-unsupported");
      expect(projection.diagnostics[0]?.path, label).toBe("args[0]");
      expect(projection.diagnostics[0]?.message, label).toContain("malformed rest parameter");
      const mod = await loadSchema(projection.code);
      expect(mod.FArgs?.safeParse([1]).success, label).toBe(false);
    }
  });
});

describe("schema (zod) unsupported predicates fail closed with guard-aligned diagnostics", () => {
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
    const projection = projectSchema([sem]);
    expect(projection.diagnostics.map((d) => [d.code, d.path])).toEqual([
      ["schema-unsupported", "args[0]"],
      ["schema-unsupported", "return"],
    ]);
    expect(projection.diagnostics.every((d) => d.message.includes("predicate"))).toBe(true);
    expectAlignedForUnsupported(sem);
    const mod = await loadSchema(projection.code);
    expect(mod.PredArgs?.safeParse([1]).success).toBe(false);
    expect(mod.PredReturn?.safeParse(1).success).toBe(false);
  });
});

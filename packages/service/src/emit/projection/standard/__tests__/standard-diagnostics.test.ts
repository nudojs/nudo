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
import { projectGuard } from "../../guard/index.ts";
import { projectSchema } from "../../schema/index.ts";
import { projectStandard, type StandardProjection } from "../index.ts";

type StandardResultLike =
  | { value: unknown }
  | { issues: ReadonlyArray<{ message: string; path?: ReadonlyArray<unknown> }> };
type StandardSchemaLike = {
  "~standard": {
    version: number;
    vendor: string;
    validate(value: unknown): StandardResultLike;
  };
};
type StandardModule = Record<string, StandardSchemaLike | undefined>;

async function loadStandard(code: string): Promise<StandardModule> {
  const url = `data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`;
  return (await import(/* @vite-ignore */ url)) as StandardModule;
}

function semanticsOf(source: string, name = "f"): EntrySemantics {
  const path = `/test/standard-diagnostics-${name}.js`;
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
  return diags.map(({ code, entry: entryName, path, message }) => ({
    kind: code.replace(/^(guard|schema|standard)-/, ""),
    entry: entryName,
    path,
    message,
  }));
}

async function expectFailClosed(projection: StandardProjection): Promise<void> {
  const mod = await loadStandard(projection.code);
  const names = projection.entries.flatMap((report) =>
    report.return === undefined ? [report.args] : [report.args, report.return],
  );
  expect(names.length).toBeGreaterThan(0);
  for (const name of names) {
    const schema = mod[name];
    if (!schema) throw new Error(`fail-closed standard schema missing: ${name}`);
    expect(schema["~standard"].version).toBe(1);
    expect(schema["~standard"].vendor).toBe("nudo");
    const samples: unknown[] = [undefined, null, 1, "x", {}, [], [1], [[1]], { a: 1 }, Symbol("s")];
    for (const value of samples) {
      const result = schema["~standard"].validate(value);
      expect("issues" in result, `${name} must reject ${String(value)}`).toBe(true);
      if ("issues" in result) expect(result.issues.length).toBeGreaterThan(0);
    }
  }
}

async function expectAlignedForUnsupported(sem: EntrySemantics): Promise<void> {
  const guard = projectGuard([sem]);
  const schema = projectSchema([sem]);
  const standard = projectStandard([sem]);
  expect(guard.entries[0]?.ok).toBe(false);
  expect(schema.entries[0]?.ok).toBe(false);
  expect(standard.entries[0]?.ok).toBe(false);
  expect(comparable(standard.diagnostics)).toEqual(comparable(guard.diagnostics));
  expect(comparable(schema.diagnostics)).toEqual(comparable(guard.diagnostics));
  expect(standard.code).not.toContain(": { value }");
  expect(standard.code).not.toMatch(/^\s*import\s/m);
  expect(standard.declaration).not.toMatch(/^\s*import\s/m);
  expect(standard.declaration).toContain("export type StandardIssue = {");
  expect(standard.declaration).toContain(
    `export declare const ${standard.entries[0]!.args}: StandardSchemaV1;`,
  );
  expect(standard.declaration).toContain(
    `export declare const ${standard.entries[0]!.return!}: StandardSchemaV1;`,
  );
  await expectFailClosed(standard);
}

describe("standard unsupported shapes fail closed with guard/schema-aligned diagnostics", () => {
  it("check-only relational obligations fail closed and align with guard diagnostics", async () => {
    const sem: EntrySemantics = {
      ...entry(num(), num()),
      relational: ['return: rel(">", "lo")'],
    };
    const projection = projectStandard([sem]);
    expect(projection.entries[0]?.ok).toBe(false);
    expect(projection.diagnostics.map((d) => [d.code, d.entry, d.path])).toEqual([
      ["standard-unsupported", "f", "entry"],
    ]);
    await expectAlignedForUnsupported(sem);
    await expectFailClosed(projection);
  });

  it("custom brands resolve by name when brandRegistry is configured and stay aligned with guard", async () => {
    const brand = abs(
      { k: "brand", name: "UserId", shape: obj({}) },
      undefined,
      undefined,
      "exact",
    );
    const sem = entry(brand, num(), "branded");
    await expectAlignedForUnsupported(sem);

    const projection = projectStandard([sem], { brandRegistry: "./brands.js" });
    expect(projection.entries[0]?.ok).toBe(true);
    expect(projection.diagnostics).toEqual([]);
    expect(projection.code).toContain('import * as __nudoBrands from "./brands.js";');
    expect(projection.code).toContain('__isRegistryBrand(v, "UserId")');
    expect(projection.code).not.toContain('__isBrand(v, "UserId")');

    const registryUrl = `data:text/javascript;base64,${Buffer.from(
      "export function UserId(v) { return typeof v === 'number' && Number.isInteger(v); }\n",
      "utf8",
    ).toString("base64")}`;
    const mod = await loadStandard(
      projection.code.replace('"./brands.js"', JSON.stringify(registryUrl)),
    );
    const schema = mod.BrandedArgs!;
    expect("issues" in schema["~standard"].validate([3])).toBe(false);
    expect("issues" in schema["~standard"].validate([1.5])).toBe(true);
  });

  it("unconstrained unknown params/returns produce diagnostics and always-issue validators", async () => {
    const sem = semanticsOf(`export function f(x) { return x; }`);
    const projection = projectStandard([sem]);
    expect(projection.entries[0]?.ok).toBe(false);
    expect(projection.diagnostics.map((d) => [d.code, d.entry, d.path])).toEqual([
      ["standard-unsupported", "f", "args[0]"],
      ["standard-unsupported", "f", "return"],
    ]);
    await expectAlignedForUnsupported(sem);
  });

  it("generic/HOF entries are rejected as unsupported signature kinds", async () => {
    const sem = semanticsOf(
      `export function apply(items, transform) { return items.map(transform); }`,
      "apply",
    );
    expect(sem.signatureKind).toBe("hof");
    const projection = projectStandard([sem]);
    expect(
      projection.diagnostics.some((d) => d.entry === "apply" && d.code === "standard-unsupported"),
    ).toBe(true);
    await expectAlignedForUnsupported(sem);
  });

  it("tuple holes are accepted and enforce absence at hole positions", async () => {
    const holesParam = abs(
      { k: "tuple", elements: [num(), undefAbs(), num()], holes: [1] },
      undefined,
      undefined,
      "exact",
    );
    const projection = projectStandard([entry(holesParam, num(), "holes")]);
    expect(projection.diagnostics).toEqual([]);
    expect(projection.entries[0]?.ok).toBe(true);
    const mod = await loadStandard(projection.code);
    const args = mod[projection.entries[0]!.args];
    if (!args) throw new Error("generated tuple holes schema missing");
    expect("issues" in args["~standard"].validate([[1, , 3]])).toBe(false);
    expect("issues" in args["~standard"].validate([[1, undefined, 3]])).toBe(true);
    expect("issues" in args["~standard"].validate([[1, 2, 3]])).toBe(true);
    expect("issues" in args["~standard"].validate([[1, , 3, 4]])).toBe(true);

    const denseParam = abs(
      { k: "tuple", elements: [num(), num()] },
      undefined,
      undefined,
      "exact",
    );
    const dense = projectStandard([entry(denseParam, num(), "dense")]);
    expect(dense.diagnostics).toEqual([]);
    const denseMod = await loadStandard(dense.code);
    const denseArgs = denseMod[dense.entries[0]!.args];
    if (!denseArgs) throw new Error("generated dense tuple schema missing");
    expect("issues" in denseArgs["~standard"].validate([[1, 2]])).toBe(false);
    expect("issues" in denseArgs["~standard"].validate([[1, undefined]])).toBe(true);
    expect("issues" in denseArgs["~standard"].validate([[1, "x"]])).toBe(true);
  });

  it("every unsupported Abs shape matches guard/schema diagnostics and rejects all values", async () => {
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
      await expectAlignedForUnsupported(sem);
    }
  });

  it("a raw non-declared any and unknown are rejected rather than silently accepted", async () => {
    const sem = entry(anyAbs, unknown, "anyish");
    const projection = projectStandard([sem]);
    const paths = projection.diagnostics.map((d) => [d.path, d.message]);
    expect(paths[0]![0]).toBe("args[0]");
    expect(paths[0]![1]).toContain("non-declared any");
    expect(paths[1]![0]).toBe("return");
    expect(paths[1]![1]).toContain("unknown");
    await expectAlignedForUnsupported(sem);
  });

  it("includeReturn false skips return diagnostics while input diagnostics remain", async () => {
    const sem = entry(num(), unknown, "inputOnly");
    const withoutReturn = projectStandard([sem], { includeReturn: false });
    expect(withoutReturn.diagnostics).toEqual([]);
    expect(withoutReturn.entries[0]?.ok).toBe(true);
    expect(withoutReturn.entries[0]?.return).toBeUndefined();
    const mod = await loadStandard(withoutReturn.code);
    expect(mod.InputOnlyReturn).toBeUndefined();
    expect(
      "issues" in mod.InputOnlyArgs!["~standard"].validate([1]),
    ).toBe(false);

    const withReturn = projectStandard([sem]);
    expect(withReturn.diagnostics.map((d) => d.path)).toEqual(["return"]);
    expect(withReturn.entries[0]?.ok).toBe(false);
    expect(withReturn.entries[0]?.return).toBe("InputOnlyReturn");
    await expectAlignedForUnsupported(sem);
  });

  it("empty entry names produce an explicit invalid-entry diagnostic", () => {
    const sem = entry(num(), num(), "");
    const guard = projectGuard([sem]);
    const standard = projectStandard([sem]);
    expect(standard.diagnostics[0]?.code).toBe("standard-invalid-entry");
    expect(standard.entries[0]?.ok).toBe(false);
    expect(comparable(standard.diagnostics)).toEqual(comparable(guard.diagnostics));
  });

  it("supports restArgs signatures only with a supported rest element domain", async () => {
    const skipped = semanticsOf(
      `/** @nudo:skip => number() */\nexport function f(...xs) { return xs.length; }`,
    );
    expect(skipped.signatureKind).toBe("restArgs");
    const unknownRest = projectStandard([skipped]);
    expect(unknownRest.entries[0]?.ok).toBe(false);
    expect(unknownRest.diagnostics.map((d) => [d.code, d.path])).toEqual([
      ["standard-unsupported", "args[0][]"],
    ]);
    expect(unknownRest.diagnostics[0]!.message).toContain("unknown");
    await expectAlignedForUnsupported(skipped);

    const rawAnyRest: EntrySemantics = {
      name: "anyRest",
      signatureKind: "restArgs",
      params: [
        { name: "args", abs: abs({ k: "arr", element: anyAbs }, undefined, undefined, "exact"), optional: false, rest: true, route: "degraded" },
      ],
      returnAbs: num(),
      returnRoute: "degraded",
    };
    await expectAlignedForUnsupported(rawAnyRest);
    const rawAnyProjection = projectStandard([rawAnyRest]);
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
      await expectAlignedForUnsupported(sem);
      const projection = projectStandard([sem]);
      expect(projection.diagnostics[0]?.code, label).toBe("standard-unsupported");
      expect(projection.diagnostics[0]?.path, label).toBe("args[0]");
      expect(projection.diagnostics[0]?.message, label).toContain("malformed rest parameter");
      const mod = await loadStandard(projection.code);
      const args = mod.FArgs;
      if (!args) throw new Error("stub missing");
      expect("issues" in args["~standard"].validate([1]), label).toBe(true);
    }
  });
});

describe("standard unsupported predicates fail closed with guard/schema-aligned diagnostics", () => {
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
    const projection = projectStandard([sem]);
    expect(projection.diagnostics.map((d) => [d.code, d.path])).toEqual([
      ["standard-unsupported", "args[0]"],
      ["standard-unsupported", "return"],
    ]);
    expect(projection.diagnostics.every((d) => d.message.includes("predicate"))).toBe(true);
    await expectAlignedForUnsupported(sem);
  });
});

import { describe, it, expect } from "vitest";
import {
  abs,
  and,
  any,
  array,
  assumeFinite,
  constraintToEntryAbs,
  eq,
  gt,
  lit,
  litC,
  ne,
  not,
  nullable,
  num,
  number,
  or,
  ptypeof,
  shape,
  str,
  string,
  undefAbs,
  union,
  v,
  type Abs,
} from "@nudojs/core";
import { analyzeFile } from "@nudojs/service";
import {
  dtsModuleSurface,
  resolveEntrySemantics,
  type DtsContractFace,
  type EntrySemantics,
} from "@nudojs/service/emit";
import { projectStandard, type StandardProjection } from "../index.ts";

type StandardIssueLike = {
  message: string;
  path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>;
};

type StandardResultLike =
  | { value: unknown }
  | { issues: ReadonlyArray<StandardIssueLike> };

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

function contract(
  params: Array<{ name: string; abs: Abs; optional?: boolean }>,
  ret?: Abs,
): DtsContractFace {
  return {
    params,
    ...(ret !== undefined ? { return: ret } : {}),
  };
}

const entryAbs = (c: Parameters<typeof constraintToEntryAbs>[0], name: string): Abs =>
  constraintToEntryAbs(c, name);

async function projectionFor(
  source: string,
  contractFace?: DtsContractFace,
  options?: { includeReturn?: boolean },
): Promise<{ projection: StandardProjection; mod: StandardModule }> {
  const path = `/test/standard-runtime-${Math.abs(source.length)}-${source.slice(0, 16).replace(/\W/g, "_")}.js`;
  const result = analyzeFile(path, source);
  const fn = result.functions.find((f) => f.name === "f");
  if (!fn) throw new Error("fixture function f not found");
  const sem = resolveEntrySemantics(fn, contractFace, dtsModuleSurface(source));
  const projection = projectStandard([sem], options);
  const mod = await loadStandard(projection.code);
  return { projection, mod };
}

function schemaOf(mod: StandardModule, name: string): StandardSchemaLike {
  const schema = mod[name];
  if (!schema) throw new Error(`generated standard schema missing: ${name}`);
  return schema;
}

function validate(schema: StandardSchemaLike, value: unknown): StandardResultLike {
  return schema["~standard"].validate(value);
}

function accepted(result: StandardResultLike): boolean {
  return !("issues" in result);
}

function issuesOf(result: StandardResultLike): ReadonlyArray<StandardIssueLike> {
  if (!("issues" in result)) throw new Error("expected validation issues");
  return result.issues;
}

function manualEntry(paramAbs: Abs, returnAbs: Abs, name = "f"): EntrySemantics {
  return {
    name,
    signatureKind: "main",
    params: [{ name: "x", abs: paramAbs, optional: false, rest: false, route: "observed" }],
    returnAbs,
    returnRoute: "observed",
  };
}

describe("standard runtime — primitives, literals, unions, any/never", () => {
  it("validates primitive observed params and returns, including non-finite numbers", async () => {
    const { projection, mod } = await projectionFor(`export function f(x) { return x; } f(1);`);
    expect(projection.diagnostics).toEqual([]);
    const args = schemaOf(mod, "FArgs");
    const ret = schemaOf(mod, "FReturn");
    const okResult = validate(args, [2]);
    expect(accepted(okResult)).toBe(true);
    if (accepted(okResult)) expect((okResult as { value: unknown }).value).toEqual([2]);
    expect(accepted(validate(args, [NaN]))).toBe(true);
    expect(accepted(validate(args, [Infinity]))).toBe(true);
    expect(accepted(validate(args, [-Infinity]))).toBe(true);
    expect(accepted(validate(args, ["x"]))).toBe(false);
    expect(accepted(validate(args, []))).toBe(false);
    expect(accepted(validate(args, [1, 2]))).toBe(false);
    expect(accepted(validate(args, 1))).toBe(false);
    expect(accepted(validate(ret, 10))).toBe(true);
    expect(accepted(validate(ret, "x"))).toBe(false);
  });

  it("publishes contract literals and unions, and treats non-finite number literals as the number domain", async () => {
    const literal = await projectionFor(
      `export function f(x) { return x; }`,
      contract(
        [{ name: "x", abs: entryAbs(litC("fast"), "x") }],
        entryAbs(number(), "return"),
      ),
    );
    expect(literal.projection.diagnostics).toEqual([]);
    expect(accepted(validate(schemaOf(literal.mod, "FArgs"), ["fast"]))).toBe(true);
    expect(accepted(validate(schemaOf(literal.mod, "FArgs"), ["slow"]))).toBe(false);
    expect(accepted(validate(schemaOf(literal.mod, "FReturn"), 1))).toBe(true);
    expect(accepted(validate(schemaOf(literal.mod, "FReturn"), "1"))).toBe(false);

    const either = await projectionFor(
      `export function f(x) { return x; }`,
      contract(
        [{ name: "x", abs: entryAbs(union(litC("a"), litC("b")), "x") }],
        entryAbs(number(), "return"),
      ),
    );
    expect(either.projection.diagnostics).toEqual([]);
    expect(accepted(validate(schemaOf(either.mod, "FArgs"), ["a"]))).toBe(true);
    expect(accepted(validate(schemaOf(either.mod, "FArgs"), ["b"]))).toBe(true);
    expect(accepted(validate(schemaOf(either.mod, "FArgs"), ["c"]))).toBe(false);

    for (const value of [Infinity, -Infinity, Number.NaN]) {
      const litNumber = abs({ k: "prim", type: "number" }, { op: "lit", value }, undefined, "exact");
      const inf = projectStandard([manualEntry(litNumber, litNumber, "nonfinite")]);
      expect(inf.diagnostics).toEqual([]);
      const mod = await loadStandard(inf.code);
      const args = schemaOf(mod, "NonfiniteArgs");
      const ret = schemaOf(mod, "NonfiniteReturn");
      expect(accepted(validate(args, [NaN]))).toBe(true);
      expect(accepted(validate(args, [42]))).toBe(true);
      expect(accepted(validate(args, [Infinity]))).toBe(true);
      expect(accepted(validate(args, ["x"]))).toBe(false);
      expect(accepted(validate(ret, NaN))).toBe(true);
      expect(accepted(validate(ret, "x"))).toBe(false);
    }
  });

  it("accepts every value for declared any and rejects every value for never", async () => {
    const declared = await projectionFor(
      `export function f(x) { return x; }`,
      contract(
        [{ name: "x", abs: entryAbs(any(), "x") }],
        entryAbs(number(), "return"),
      ),
    );
    expect(declared.projection.diagnostics).toEqual([]);
    const args = schemaOf(declared.mod, "FArgs");
    for (const value of [1, "x", null, undefined, Symbol("s"), 1n, [], {}]) {
      expect(accepted(validate(args, [value]))).toBe(true);
    }
    expect(accepted(validate(args, []))).toBe(false);

    const neverAbs = abs({ k: "never" }, undefined, undefined, "exact");
    const neverProjection = projectStandard([manualEntry(neverAbs, neverAbs, "neverish")]);
    expect(neverProjection.diagnostics).toEqual([]);
    const neverMod = await loadStandard(neverProjection.code);
    const neverArgs = schemaOf(neverMod, "NeverishArgs");
    const neverReturn = schemaOf(neverMod, "NeverishReturn");
    for (const value of [[1], [], [undefined], undefined]) {
      expect(accepted(validate(neverArgs, value))).toBe(false);
    }
    for (const value of [1, undefined, null, {}]) {
      expect(accepted(validate(neverReturn, value))).toBe(false);
    }
  });

  it("validates bigint and symbol primitives plus bigint literals", async () => {
    const bigintLit = abs(
      { k: "prim", type: "bigint" },
      { op: "lit", value: 5n },
      undefined,
      "exact",
    );
    const litProjection = projectStandard([manualEntry(bigintLit, bigintLit, "biglit")]);
    expect(litProjection.diagnostics).toEqual([]);
    const litMod = await loadStandard(litProjection.code);
    const litArgs = schemaOf(litMod, "BiglitArgs");
    const litRet = schemaOf(litMod, "BiglitReturn");
    expect(accepted(validate(litArgs, [5n]))).toBe(true);
    expect(accepted(validate(litArgs, [6n]))).toBe(false);
    expect(accepted(validate(litArgs, [5]))).toBe(false);
    expect(accepted(validate(litRet, 5n))).toBe(true);
    expect(accepted(validate(litRet, 5))).toBe(false);

    const symbolAbs = abs({ k: "prim", type: "symbol" }, undefined, undefined, "exact");
    const symbolProjection = projectStandard([manualEntry(symbolAbs, symbolAbs, "sym")]);
    expect(symbolProjection.diagnostics).toEqual([]);
    const symbolMod = await loadStandard(symbolProjection.code);
    expect(accepted(validate(schemaOf(symbolMod, "SymArgs"), [Symbol("s")]))).toBe(true);
    expect(accepted(validate(schemaOf(symbolMod, "SymArgs"), ["s"]))).toBe(false);
    expect(accepted(validate(schemaOf(symbolMod, "SymReturn"), Symbol("s")))).toBe(true);
    expect(accepted(validate(schemaOf(symbolMod, "SymReturn"), "s"))).toBe(false);
  });
});

describe("standard runtime — arrays, tuples, optional/nullish, rest", () => {
  it("distinguishes fixed tuples from homogeneous arrays via the semantic domain", async () => {
    const { projection, mod } = await projectionFor(
      `export function f(x) { return x; } f([1, "a"]); f([1, 2]);`,
    );
    expect(projection.diagnostics).toEqual([]);
    const args = schemaOf(mod, "FArgs");
    const ret = schemaOf(mod, "FReturn");
    expect(accepted(validate(args, [[1, "a"]]))).toBe(true);
    expect(accepted(validate(args, [[1, 2, 3]]))).toBe(true);
    const badTuple = validate(args, [[1, "a", 3]]);
    expect(accepted(badTuple)).toBe(false);
    expect(issuesOf(badTuple)[0]?.path).toEqual([0]);
    expect(accepted(validate(args, [["x", 2]]))).toBe(false);
    expect(accepted(validate(ret, [1, "a"]))).toBe(true);
    expect(accepted(validate(ret, [1, "a", 3]))).toBe(false);

    const homogeneous = await projectionFor(
      `export function f(x) { return x; }`,
      contract(
        [{ name: "x", abs: entryAbs(array(number()), "x") }],
        entryAbs(array(string()), "return"),
      ),
    );
    expect(homogeneous.projection.diagnostics).toEqual([]);
    const arrayArgs = schemaOf(homogeneous.mod, "FArgs");
    expect(accepted(validate(arrayArgs, [[1, 2, 3]]))).toBe(true);
    expect(accepted(validate(arrayArgs, [[]]))).toBe(true);
    expect(accepted(validate(arrayArgs, [[1, "x"]]))).toBe(false);
    expect(accepted(validate(arrayArgs, [{}]))).toBe(false);
  });

  it("supports tuple holes, including rest tuples, without densifying into acceptance", async () => {
    const holesAbs = abs(
      { k: "tuple", elements: [num(), undefAbs(), num()], holes: [1] },
      undefined,
      undefined,
      "exact",
    );
    const projection = projectStandard([manualEntry(holesAbs, holesAbs)]);
    expect(projection.diagnostics).toEqual([]);
    expect(projection.entries[0]?.ok).toBe(true);
    const mod = await loadStandard(projection.code);
    const args = schemaOf(mod, "FArgs");
    const ret = schemaOf(mod, "FReturn");
    expect(accepted(validate(args, [[1, , 3]]))).toBe(true);
    const badUndefined = validate(args, [[1, undefined, 3]]);
    expect(accepted(badUndefined)).toBe(false);
    expect(issuesOf(badUndefined)[0]?.path).toEqual([0, 1]);
    expect(issuesOf(badUndefined)[0]?.message).toContain("array hole");
    expect(accepted(validate(args, [[1, 2, 3]]))).toBe(false);
    expect(accepted(validate(args, [[1, , 3, 4]]))).toBe(false);
    expect(accepted(validate(args, [[1, "x", 3]]))).toBe(false);
    expect(accepted(validate(ret, [1, , 3]))).toBe(true);
    expect(accepted(validate(ret, [1, undefined, 3]))).toBe(false);
    expect(accepted(validate(ret, [1, 2, 3]))).toBe(false);

    const restAbs = abs(
      { k: "tuple", elements: [num(), undefAbs(), num()], rest: num(), holes: [1] },
      undefined,
      undefined,
      "exact",
    );
    const rest = projectStandard([manualEntry(restAbs, restAbs, "rest")]);
    expect(rest.diagnostics).toEqual([]);
    const restMod = await loadStandard(rest.code);
    const restArgs = schemaOf(restMod, "RestArgs");
    const restReturn = schemaOf(restMod, "RestReturn");
    expect(accepted(validate(restArgs, [[1, , 3]]))).toBe(true);
    expect(accepted(validate(restArgs, [[1, , 3, 4, 5]]))).toBe(true);
    expect(accepted(validate(restArgs, [[1, undefined, 3, 4]]))).toBe(false);
    expect(accepted(validate(restArgs, [[1, 2, 3, 4]]))).toBe(false);
    expect(accepted(validate(restArgs, [[1, , 3, "x"]]))).toBe(false);
    expect(accepted(validate(restArgs, [[1, , 3, , 5]]))).toBe(false);
    expect(accepted(validate(restReturn, [1, , 3, 4]))).toBe(true);
    expect(accepted(validate(restReturn, [1, undefined, 3, 4]))).toBe(false);

    const denseAbs = abs(
      { k: "tuple", elements: [num(), num()] },
      undefined,
      undefined,
      "exact",
    );
    const dense = projectStandard([manualEntry(denseAbs, denseAbs, "dense")]);
    expect(dense.diagnostics).toEqual([]);
    const denseMod = await loadStandard(dense.code);
    const denseArgs = schemaOf(denseMod, "DenseArgs");
    expect(accepted(validate(denseArgs, [[1, 2]]))).toBe(true);
    expect(accepted(validate(denseArgs, [[1, undefined]]))).toBe(false);
    expect(accepted(validate(denseArgs, [[1, "x"]]))).toBe(false);
  });

  it("admits omitted/undefined optional params and nullable returns, rejecting required gaps", async () => {
    const optional = await projectionFor(
      `export function f(x) { return x; }`,
      contract(
        [{ name: "x", abs: entryAbs(number().optional(), "x"), optional: true }],
        entryAbs(nullable(string()), "return"),
      ),
    );
    expect(optional.projection.diagnostics).toEqual([]);
    const args = schemaOf(optional.mod, "FArgs");
    const ret = schemaOf(optional.mod, "FReturn");
    expect(accepted(validate(args, []))).toBe(true);
    expect(accepted(validate(args, [undefined]))).toBe(true);
    expect(accepted(validate(args, [3]))).toBe(true);
    expect(accepted(validate(args, ["3"]))).toBe(false);
    expect(accepted(validate(args, [1, 2]))).toBe(false);
    expect(accepted(validate(ret, null))).toBe(true);
    expect(accepted(validate(ret, undefined))).toBe(true);
    expect(accepted(validate(ret, "ok"))).toBe(true);
    expect(accepted(validate(ret, 1))).toBe(false);

    const required = await projectionFor(
      `export function f(x) { return x; }`,
      contract(
        [{ name: "x", abs: entryAbs(number(), "x") }],
        entryAbs(number(), "return"),
      ),
    );
    expect(required.projection.diagnostics).toEqual([]);
    const reqArgs = schemaOf(required.mod, "FArgs");
    expect(accepted(validate(reqArgs, []))).toBe(false);
    expect(accepted(validate(reqArgs, [undefined]))).toBe(false);
    expect(accepted(validate(reqArgs, [1]))).toBe(true);
  });

  it("validates rest arguments as the array domain decided by the semantic layer", async () => {
    const { projection, mod } = await projectionFor(
      `export function f(...xs) { return xs.length; }`,
      contract(
        [{ name: "xs", abs: entryAbs(array(number()), "xs") }],
        entryAbs(number(), "return"),
      ),
    );
    expect(projection.diagnostics).toEqual([]);
    const args = schemaOf(mod, "FArgs");
    expect(accepted(validate(args, []))).toBe(true);
    expect(accepted(validate(args, [1, 2, 3]))).toBe(true);
    const badRest = validate(args, [1, "x"]);
    expect(accepted(badRest)).toBe(false);
    expect(issuesOf(badRest)[0]?.path).toEqual([1]);
    expect(accepted(validate(schemaOf(mod, "FReturn"), 2))).toBe(true);
  });

  it("validates restArgs signature entries as the collected argument array plus element domain", async () => {
    const sem: EntrySemantics = {
      name: "f",
      signatureKind: "restArgs",
      params: [
        { name: "args", abs: abs({ k: "arr", element: num() }, undefined, undefined, "exact"), optional: false, rest: true, route: "degraded" },
      ],
      returnAbs: num(),
      returnRoute: "degraded",
    };
    const projection = projectStandard([sem]);
    expect(projection.diagnostics).toEqual([]);
    expect(projection.entries[0]?.ok).toBe(true);
    const mod = await loadStandard(projection.code);
    const args = schemaOf(mod, "FArgs");
    const ret = schemaOf(mod, "FReturn");
    expect(accepted(validate(args, []))).toBe(true);
    expect(accepted(validate(args, [1, 2, 3]))).toBe(true);
    expect(accepted(validate(args, [NaN]))).toBe(true);
    expect(accepted(validate(args, ["x"]))).toBe(false);
    const bad = validate(args, [1, "x"]);
    expect(accepted(bad)).toBe(false);
    expect(issuesOf(bad)[0]?.path).toEqual([1]);
    expect(accepted(validate(args, [[1]]))).toBe(false);
    expect(accepted(validate(ret, 1))).toBe(true);
    expect(accepted(validate(ret, "1"))).toBe(false);
  });
});

describe("standard runtime — plain objects", () => {
  it("checks required own props, validates optional present values, and allows extra keys", async () => {
    const { projection, mod } = await projectionFor(
      `export function f(x) { return x; }`,
      contract(
        [{ name: "x", abs: entryAbs(shape({ a: number(), b: string().optional() }), "x") }],
        entryAbs(shape({ a: number() }), "return"),
      ),
    );
    expect(projection.diagnostics).toEqual([]);
    const args = schemaOf(mod, "FArgs");
    const ret = schemaOf(mod, "FReturn");
    expect(accepted(validate(args, [{ a: 1 }]))).toBe(true);
    expect(accepted(validate(args, [{ a: 1, b: "ok" }]))).toBe(true);
    expect(accepted(validate(args, [{ a: 1, b: undefined }]))).toBe(true);
    expect(accepted(validate(args, [{ a: 1, extra: true }]))).toBe(true);
    const badOptional = validate(args, [{ a: 1, b: 2 }]);
    expect(accepted(badOptional)).toBe(false);
    expect(issuesOf(badOptional)[0]?.path).toEqual([0, "b"]);
    const missingRequired = validate(args, [{}]);
    expect(accepted(missingRequired)).toBe(false);
    expect(issuesOf(missingRequired)[0]?.path).toEqual([0, "a"]);
    expect(issuesOf(missingRequired)[0]?.message).toContain("required property");
    expect(accepted(validate(args, [null]))).toBe(false);
    expect(accepted(validate(args, [[1]]))).toBe(false);
    expect(accepted(validate(ret, { a: 1 }))).toBe(true);
    expect(accepted(validate(ret, { a: "1" }))).toBe(false);
  });

  it("treats empty closed/open and non-empty closed objects structurally", async () => {
    const closedAbs = abs({ k: "obj", slots: {} }, undefined, undefined, "exact");
    const closed = projectStandard([manualEntry(closedAbs, closedAbs, "closed")]);
    expect(closed.diagnostics).toEqual([]);
    const closedMod = await loadStandard(closed.code);
    const closedArgs = schemaOf(closedMod, "ClosedArgs");
    expect(accepted(validate(closedArgs, [{}]))).toBe(true);
    expect(accepted(validate(closedArgs, [Object.create({ inherited: 1 })]))).toBe(true);
    expect(accepted(validate(closedArgs, [{ extra: 1 }]))).toBe(true);
    expect(accepted(validate(closedArgs, [null]))).toBe(false);
    expect(accepted(validate(closedArgs, [[]]))).toBe(false);
    expect(accepted(validate(schemaOf(closedMod, "ClosedReturn"), new Date()))).toBe(true);

    const openAbs = abs({ k: "obj", slots: {}, open: true }, undefined, undefined, "exact");
    const open = projectStandard([manualEntry(openAbs, openAbs, "open")]);
    expect(open.diagnostics).toEqual([]);
    const openMod = await loadStandard(open.code);
    const openArgs = schemaOf(openMod, "OpenArgs");
    expect(accepted(validate(openArgs, [{}]))).toBe(true);
    expect(accepted(validate(openArgs, [{ extra: 1 }]))).toBe(true);
    expect(accepted(validate(openArgs, [Object.create({ inherited: 1 })]))).toBe(true);
    expect(accepted(validate(openArgs, [null]))).toBe(false);
    expect(accepted(validate(openArgs, [[]]))).toBe(false);

    const nonEmptyClosedAbs = abs(
      { k: "obj", slots: { a: { value: num() } } },
      undefined,
      undefined,
      "exact",
    );
    const nonEmptyClosed = projectStandard([
      manualEntry(nonEmptyClosedAbs, nonEmptyClosedAbs, "nonEmptyClosed"),
    ]);
    expect(nonEmptyClosed.diagnostics).toEqual([]);
    const nonEmptyMod = await loadStandard(nonEmptyClosed.code);
    const nonEmptyArgs = schemaOf(nonEmptyMod, "NonEmptyClosedArgs");
    expect(accepted(validate(nonEmptyArgs, [{ a: 1 }]))).toBe(true);
    expect(accepted(validate(nonEmptyArgs, [{ a: 1, extra: true }]))).toBe(true);
    expect(accepted(validate(nonEmptyArgs, [{ a: "1", extra: true }]))).toBe(false);
    expect(accepted(validate(nonEmptyArgs, [{ extra: true }]))).toBe(false);
    expect(accepted(validate(nonEmptyArgs, [null]))).toBe(false);
    expect(accepted(validate(nonEmptyArgs, [[]]))).toBe(false);
  });

  it("ignores inherited properties and validates own __proto__ slots", async () => {
    const { projection, mod } = await projectionFor(
      `export function f(x) { return x; }`,
      contract(
        [{ name: "x", abs: entryAbs(shape({ a: number(), b: string().optional() }), "x") }],
        entryAbs(number(), "return"),
      ),
    );
    expect(projection.diagnostics).toEqual([]);
    const args = schemaOf(mod, "FArgs");
    expect(accepted(validate(args, [Object.create({ a: 1 })]))).toBe(false);
    expect(accepted(validate(args, [Object.assign(Object.create({ b: 2 }), { a: 1 })]))).toBe(true);

    const protoAbs = abs(
      { k: "obj", slots: { ["__proto__"]: { value: num() } } },
      undefined,
      undefined,
      "exact",
    );
    const proto = projectStandard([manualEntry(protoAbs, protoAbs, "proto")]);
    expect(proto.diagnostics).toEqual([]);
    const protoMod = await loadStandard(proto.code);
    const protoArgs = schemaOf(protoMod, "ProtoArgs");
    const withProto = (value: unknown) =>
      Object.defineProperty({}, "__proto__", {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    expect(accepted(validate(protoArgs, [{}]))).toBe(false);
    const protoBad = validate(protoArgs, [withProto("bad")]);
    expect(accepted(protoBad)).toBe(false);
    expect(issuesOf(protoBad)[0]?.path).toEqual([0, "__proto__"]);
    expect(accepted(validate(protoArgs, [withProto(1)]))).toBe(true);
    expect(accepted(validate(protoArgs, [Object.assign(withProto(1), { extra: true })]))).toBe(
      true,
    );
  });
});

describe("standard output — shape, return toggle, naming", () => {
  it("emits a dependency-free ESM module exposing Standard Schema v1 objects", async () => {
    const { projection, mod } = await projectionFor(`export function f(x) { return x; } f(1);`);
    expect(projection.code).toMatch(/^\/\/ @generated by @nudojs\/standard \(standard schema v1\)/);
    expect(projection.code).not.toMatch(/^\s*import\s/m);
    expect(projection.code.endsWith("\n")).toBe(true);
    expect(projection.declaration).toMatch(
      /^\/\/ @generated by @nudojs\/standard \(standard schema v1\)/,
    );
    expect(projection.declaration).not.toMatch(/^\s*import\s/m);
    expect(projection.declaration).toContain("export interface StandardSchemaV1<");
    expect(projection.declaration).toContain("export declare const FArgs: StandardSchemaV1;");
    expect(projection.declaration).toContain("export declare const FReturn: StandardSchemaV1;");
    const args = schemaOf(mod, "FArgs");
    expect(args["~standard"].version).toBe(1);
    expect(args["~standard"].vendor).toBe("nudo");
    const result = validate(args, [1]);
    expect(result instanceof Promise).toBe(false);
    expect(accepted(result)).toBe(true);
  });

  it("skips return diagnostics/schema when includeReturn is false", async () => {
    const sem = manualEntry(
      entryAbs(number(), "x"),
      abs({ k: "unknown" }, undefined, undefined, "exact"),
      "inputOnly",
    );
    const withoutReturn = projectStandard([sem], { includeReturn: false });
    expect(withoutReturn.diagnostics).toEqual([]);
    expect(withoutReturn.entries[0]?.ok).toBe(true);
    expect(withoutReturn.entries[0]?.return).toBeUndefined();
    expect(withoutReturn.declaration).toContain(
      "export declare const InputOnlyArgs: StandardSchemaV1;",
    );
    expect(withoutReturn.declaration).not.toContain("InputOnlyReturn");
    const mod = await loadStandard(withoutReturn.code);
    expect(mod.InputOnlyReturn).toBeUndefined();
    expect(accepted(validate(schemaOf(mod, "InputOnlyArgs"), [1]))).toBe(true);
    expect(accepted(validate(schemaOf(mod, "InputOnlyArgs"), ["x"]))).toBe(false);

    const withReturn = projectStandard([sem]);
    expect(withReturn.diagnostics.map((d) => d.path)).toEqual(["return"]);
    expect(withReturn.entries[0]?.ok).toBe(false);
    expect(withReturn.entries[0]?.return).toBe("InputOnlyReturn");
  });

  it("allocates unique identifiers for colliding entry names", () => {
    const semA = manualEntry(entryAbs(number(), "x"), entryAbs(number(), "r"), "my-fn");
    const semB = manualEntry(entryAbs(string(), "x"), entryAbs(string(), "r"), "my fn");
    const projection = projectStandard([semA, semB]);
    expect(projection.entries.map((e) => e.ident)).toEqual(["MyFn", "MyFn2"]);
    expect(projection.entries.map((e) => e.args)).toEqual(["MyFnArgs", "MyFn2Args"]);
    expect(projection.entries.map((e) => e.return)).toEqual(["MyFnReturn", "MyFn2Return"]);
  });
});

describe("standard runtime — standard runtime brands", () => {
  const brandAbs = (name: string): Abs =>
    abs(
      { k: "brand", name, shape: abs({ k: "obj", slots: {} }, undefined, undefined, "exact") },
      undefined,
      undefined,
      "exact",
    );

  const cases: ReadonlyArray<{ name: string; sample: () => unknown }> = [
    { name: "Date", sample: () => new Date() },
    { name: "RegExp", sample: () => /x/ },
    { name: "Map", sample: () => new Map() },
    { name: "Set", sample: () => new Set() },
    { name: "WeakMap", sample: () => new WeakMap() },
    { name: "WeakSet", sample: () => new WeakSet() },
    { name: "ArrayBuffer", sample: () => new ArrayBuffer(8) },
    { name: "SharedArrayBuffer", sample: () => new SharedArrayBuffer(8) },
    { name: "DataView", sample: () => new DataView(new ArrayBuffer(8)) },
    { name: "Int8Array", sample: () => new Int8Array(1) },
    { name: "Uint8Array", sample: () => new Uint8Array(1) },
    { name: "Uint8ClampedArray", sample: () => new Uint8ClampedArray(1) },
    { name: "Int16Array", sample: () => new Int16Array(1) },
    { name: "Uint16Array", sample: () => new Uint16Array(1) },
    { name: "Int32Array", sample: () => new Int32Array(1) },
    { name: "Uint32Array", sample: () => new Uint32Array(1) },
    { name: "Float16Array", sample: () => new Float16Array(1) },
    { name: "Float32Array", sample: () => new Float32Array(1) },
    { name: "Float64Array", sample: () => new Float64Array(1) },
    { name: "BigInt64Array", sample: () => new BigInt64Array(1) },
    { name: "BigUint64Array", sample: () => new BigUint64Array(1) },
    { name: "Error", sample: () => new Error("boom") },
    { name: "EvalError", sample: () => new EvalError("boom") },
    { name: "RangeError", sample: () => new RangeError("boom") },
    { name: "ReferenceError", sample: () => new ReferenceError("boom") },
    { name: "SyntaxError", sample: () => new SyntaxError("boom") },
    { name: "TypeError", sample: () => new TypeError("boom") },
    { name: "URIError", sample: () => new URIError("boom") },
    { name: "AggregateError", sample: () => new AggregateError([], "boom") },
    { name: "Promise", sample: () => Promise.resolve(1) },
    { name: "URL", sample: () => new URL("https://example.com") },
    { name: "URLSearchParams", sample: () => new URLSearchParams("a=1") },
    { name: "TextEncoder", sample: () => new TextEncoder() },
    { name: "TextDecoder", sample: () => new TextDecoder() },
  ];

  it("accepts real instances and rejects plain objects and wrong values for every supported brand", async () => {
    const active = cases.filter(
      (c) => typeof (globalThis as Record<string, unknown>)[c.name] === "function",
    );
    const entries = active.map((c) => manualEntry(brandAbs(c.name), brandAbs(c.name), c.name));
    const projection = projectStandard(entries);
    expect(projection.diagnostics).toEqual([]);
    const mod = await loadStandard(projection.code);
    for (const c of active) {
      const ident = projection.entries.find((e) => e.name === c.name)!.ident;
      const args = schemaOf(mod, `${ident}Args`);
      const ret = schemaOf(mod, `${ident}Return`);
      const sample = c.sample();
      expect(accepted(validate(args, [sample])), `${c.name} args accept instance`).toBe(true);
      expect(accepted(validate(ret, sample)), `${c.name} return accepts instance`).toBe(true);
      expect(accepted(validate(args, [{}])), `${c.name} args reject plain object`).toBe(false);
      expect(accepted(validate(ret, {})), `${c.name} return rejects plain object`).toBe(false);
      expect(accepted(validate(args, [null])), `${c.name} rejects null`).toBe(false);
      expect(accepted(validate(args, ["x"])), `${c.name} rejects wrong value`).toBe(false);
    }
  });

  it("distinguishes sibling brands and supports the Error constructor chain", async () => {
    const names: Array<[name: string, entryName: string]> = [
      ["Map", "mapBrand"],
      ["Set", "setBrand"],
      ["Date", "dateBrand"],
      ["RegExp", "regexpBrand"],
      ["Error", "errorBrand"],
      ["TypeError", "typeErrorBrand"],
    ];
    const projection = projectStandard(
      names.map(([name, entryName]) => manualEntry(brandAbs(name), num(), entryName)),
    );
    expect(projection.diagnostics).toEqual([]);
    const mod = await loadStandard(projection.code);
    const argsOf = (entryName: string) => {
      const ident = projection.entries.find((e) => e.name === entryName)!.ident;
      return schemaOf(mod, `${ident}Args`);
    };
    expect(accepted(validate(argsOf("mapBrand"), [new Map()]))).toBe(true);
    expect(accepted(validate(argsOf("mapBrand"), [new Set()]))).toBe(false);
    expect(accepted(validate(argsOf("mapBrand"), [{}]))).toBe(false);
    expect(accepted(validate(argsOf("setBrand"), [new Set()]))).toBe(true);
    expect(accepted(validate(argsOf("setBrand"), [new Map()]))).toBe(false);
    expect(accepted(validate(argsOf("dateBrand"), [new Date()]))).toBe(true);
    expect(accepted(validate(argsOf("dateBrand"), [{}]))).toBe(false);
    expect(accepted(validate(argsOf("regexpBrand"), [/x/]))).toBe(true);
    expect(accepted(validate(argsOf("regexpBrand"), [new Date()]))).toBe(false);
    expect(accepted(validate(argsOf("errorBrand"), [new Error("x")]))).toBe(true);
    expect(accepted(validate(argsOf("errorBrand"), [new TypeError("x")]))).toBe(true);
    expect(accepted(validate(argsOf("errorBrand"), [{ name: "Error", message: "x" }]))).toBe(false);
    expect(accepted(validate(argsOf("typeErrorBrand"), [new TypeError("x")]))).toBe(true);
    expect(accepted(validate(argsOf("typeErrorBrand"), [new Error("x")]))).toBe(false);
    expect(accepted(validate(argsOf("typeErrorBrand"), [{ name: "TypeError", message: "x" }]))).toBe(
      false,
    );
  });
});

describe("standard runtime — index signatures, fn, eff", () => {
  it("validates declared slots and every own enumerable index value, including nested values", async () => {
    const indexObj = abs(
      {
        k: "obj",
        slots: { id: { value: num() } },
        index: { key: str(), value: num() },
      },
      undefined,
      undefined,
      "exact",
    );
    const nestedValue = abs(
      { k: "obj", slots: { n: { value: num() } } },
      undefined,
      undefined,
      "exact",
    );
    const nestedObj = abs(
      {
        k: "obj",
        slots: { id: { value: nestedValue } },
        index: { key: str(), value: nestedValue },
      },
      undefined,
      undefined,
      "exact",
    );
    const fromWriteObj = abs(
      {
        k: "obj",
        slots: {},
        index: { key: str(), value: num(), fromWrite: true },
      },
      undefined,
      undefined,
      "exact",
    );
    const projection = projectStandard([
      manualEntry(indexObj, num(), "map"),
      manualEntry(nestedObj, num(), "nested"),
      manualEntry(fromWriteObj, num(), "fromWrite"),
    ]);
    expect(projection.diagnostics).toEqual([]);
    const mod = await loadStandard(projection.code);
    const mapArgs = schemaOf(mod, "MapArgs");
    expect(accepted(validate(mapArgs, [{ id: 1 }]))).toBe(true);
    expect(accepted(validate(mapArgs, [{ id: 1, a: 2 }]))).toBe(true);
    const badIndex = validate(mapArgs, [{ id: 1, a: "x" }]);
    expect(accepted(badIndex)).toBe(false);
    expect(issuesOf(badIndex)[0]?.path).toEqual([0, "a"]);
    expect(accepted(validate(mapArgs, [{ id: "x" }]))).toBe(false);
    expect(accepted(validate(mapArgs, [{ a: 1 }]))).toBe(false);
    expect(accepted(validate(mapArgs, [null]))).toBe(false);
    expect(accepted(validate(mapArgs, [[1]]))).toBe(false);

    const nestedArgs = schemaOf(mod, "NestedArgs");
    expect(accepted(validate(nestedArgs, [{ id: { n: 0 }, a: { n: 1 }, b: { n: 2 } }]))).toBe(true);
    expect(accepted(validate(nestedArgs, [{ id: { n: 0 }, a: { n: "x" } }]))).toBe(false);
    expect(accepted(validate(nestedArgs, [{ id: { n: 0 }, a: {} }]))).toBe(false);

    const fromWriteArgs = schemaOf(mod, "FromWriteArgs");
    expect(accepted(validate(fromWriteArgs, [{ a: 1 }]))).toBe(true);
    expect(accepted(validate(fromWriteArgs, [{ a: "x" }]))).toBe(false);
  });

  it("validates fn shapes as callable containers only (including ctor/slots)", async () => {
    const unknownAbs = abs({ k: "unknown" }, undefined, undefined, "exact");
    const fnAbs = abs(
      {
        k: "fn",
        params: ["x"],
        paramTypes: [unknownAbs],
        returnType: unknownAbs,
        ctor: true,
        slots: { tag: { value: num() } },
      },
      undefined,
      undefined,
      "exact",
    );
    const projection = projectStandard([manualEntry(fnAbs, num(), "cb")]);
    expect(projection.diagnostics).toEqual([]);
    const mod = await loadStandard(projection.code);
    const args = schemaOf(mod, "CbArgs");
    expect(accepted(validate(args, [() => 1]))).toBe(true);
    expect(accepted(validate(args, [function named() {}]))).toBe(true);
    expect(accepted(validate(args, [class C {}]))).toBe(true);
    expect(accepted(validate(args, [{}]))).toBe(false);
    expect(accepted(validate(args, [1]))).toBe(false);
    expect(accepted(validate(args, [null]))).toBe(false);
  });

  it("validates promise and generator effects as containers only", async () => {
    const promiseAbs = abs(
      { k: "eff", eff: "promise", inner: num() },
      undefined,
      undefined,
      "exact",
    );
    const generatorAbs = abs(
      { k: "eff", eff: "generator", inner: num() },
      undefined,
      undefined,
      "exact",
    );
    const projection = projectStandard([
      manualEntry(promiseAbs, num(), "promise"),
      manualEntry(generatorAbs, num(), "gen"),
    ]);
    expect(projection.diagnostics).toEqual([]);
    const mod = await loadStandard(projection.code);
    const promiseArgs = schemaOf(mod, "PromiseArgs");
    expect(accepted(validate(promiseArgs, [Promise.resolve(1)]))).toBe(true);
    expect(accepted(validate(promiseArgs, [Promise.resolve("inner-not-validated")]))).toBe(true);
    expect(accepted(validate(promiseArgs, [{ then() {} }]))).toBe(false);
    expect(accepted(validate(promiseArgs, [1]))).toBe(false);

    const genArgs = schemaOf(mod, "GenArgs");
    const gen = (function* () {
      yield "x";
    })();
    const asyncGen = (async function* () {
      yield 1;
    })();
    expect(accepted(validate(genArgs, [gen]))).toBe(true);
    expect(accepted(validate(genArgs, [asyncGen]))).toBe(true);
    expect(accepted(validate(genArgs, [function* () {}]))).toBe(false);
    expect(accepted(validate(genArgs, [{}]))).toBe(false);
    expect(
      accepted(validate(genArgs, [{ next() {}, return() {}, throw() {}, [Symbol.iterator]() {} }])),
    ).toBe(false);
  });
});

describe("standard runtime — Abs Pred enforcement", () => {
  it("enforces supported contract predicates on args and return", async () => {
    const numeric = await projectionFor(
      `export function f(x) { return x; }`,
      contract(
        [{ name: "x", abs: entryAbs(number().gt(0), "x") }],
        entryAbs(number().ge(1), "return"),
      ),
    );
    expect(numeric.projection.diagnostics).toEqual([]);
    const numericArgs = schemaOf(numeric.mod, "FArgs");
    const numericReturn = schemaOf(numeric.mod, "FReturn");
    expect(accepted(validate(numericArgs, [1]))).toBe(true);
    expect(accepted(validate(numericArgs, [0]))).toBe(false);
    expect(accepted(validate(numericArgs, [-1]))).toBe(false);
    expect(accepted(validate(numericArgs, [NaN]))).toBe(false);
    expect(accepted(validate(numericReturn, 1))).toBe(true);
    expect(accepted(validate(numericReturn, 0))).toBe(false);
    expect(accepted(validate(numericReturn, NaN))).toBe(false);

    const patterned = await projectionFor(
      `export function f(x) { return x; }`,
      contract(
        [{ name: "x", abs: entryAbs(string().startsWith("on").endsWith(".md"), "x") }],
        entryAbs(string().startsWith("on"), "return"),
      ),
    );
    expect(patterned.projection.diagnostics).toEqual([]);
    const patternArgs = schemaOf(patterned.mod, "FArgs");
    const patternReturn = schemaOf(patterned.mod, "FReturn");
    expect(accepted(validate(patternArgs, ["on.md"]))).toBe(true);
    expect(accepted(validate(patternArgs, ["onX"]))).toBe(false);
    expect(accepted(validate(patternArgs, ["x.md"]))).toBe(false);
    expect(accepted(validate(patternArgs, [12]))).toBe(false);
    expect(accepted(validate(patternReturn, "on"))).toBe(true);
    expect(accepted(validate(patternReturn, "off"))).toBe(false);

    const lengths = await projectionFor(
      `export function f(x) { return x; }`,
      contract(
        [{ name: "x", abs: entryAbs(array(number().gt(0)).min(2).max(3), "x") }],
        entryAbs(array(number().gt(0)).min(2), "return"),
      ),
    );
    expect(lengths.projection.diagnostics).toEqual([]);
    const lengthArgs = schemaOf(lengths.mod, "FArgs");
    const lengthReturn = schemaOf(lengths.mod, "FReturn");
    expect(accepted(validate(lengthArgs, [[1, 2]]))).toBe(true);
    expect(accepted(validate(lengthArgs, [[1]]))).toBe(false);
    expect(accepted(validate(lengthArgs, [[1, 2, 3, 4]]))).toBe(false);
    expect(accepted(validate(lengthArgs, [[1, "x"]]))).toBe(false);
    expect(accepted(validate(lengthArgs, [[-1, 2]]))).toBe(false);
    expect(accepted(validate(lengthReturn, [1, 2]))).toBe(true);
    expect(accepted(validate(lengthReturn, [1]))).toBe(false);
    expect(accepted(validate(lengthReturn, [0, 2]))).toBe(false);

    const shaped = await projectionFor(
      `export function f(x) { return x; }`,
      contract(
        [{ name: "x", abs: entryAbs(shape({ a: number().gt(0), b: string().startsWith("on") }), "x") }],
        entryAbs(shape({ a: number().gt(0), b: string().startsWith("on") }), "return"),
      ),
    );
    expect(shaped.projection.diagnostics).toEqual([]);
    const shapedArgs = schemaOf(shaped.mod, "FArgs");
    const shapedReturn = schemaOf(shaped.mod, "FReturn");
    expect(accepted(validate(shapedArgs, [{ a: 1, b: "on" }]))).toBe(true);
    expect(accepted(validate(shapedArgs, [{ a: -1, b: "on" }]))).toBe(false);
    expect(accepted(validate(shapedArgs, [{ a: 1, b: "no" }]))).toBe(false);
    expect(accepted(validate(shapedArgs, [{ a: 1, b: "on", extra: true }]))).toBe(true);
    expect(accepted(validate(shapedReturn, { a: 1, b: "on" }))).toBe(true);
    expect(accepted(validate(shapedReturn, { a: 0, b: "on" }))).toBe(false);
  });

  it("enforces and/or/not, typeof, assumeFinite, and literal edge semantics", async () => {
    const own = v("x");
    const combo = and(
      ptypeof(own, "number"),
      assumeFinite(own),
      or(gt(own, lit(10)), not(gt(own, lit(0)))),
    );
    const retOwn = v("r");
    const param = abs({ k: "prim", type: "number" }, own, combo, "exact");
    const ret = abs({ k: "prim", type: "number" }, retOwn, eq(retOwn, lit(0)), "exact");
    const projection = projectStandard([manualEntry(param, ret)]);
    expect(projection.diagnostics).toEqual([]);
    const mod = await loadStandard(projection.code);
    const args = schemaOf(mod, "FArgs");
    const retSchema = schemaOf(mod, "FReturn");
    expect(accepted(validate(args, [11]))).toBe(true);
    expect(accepted(validate(args, [0]))).toBe(true);
    expect(accepted(validate(args, [5]))).toBe(false);
    expect(accepted(validate(args, [NaN]))).toBe(false);
    expect(accepted(validate(args, [Infinity]))).toBe(false);
    expect(accepted(validate(args, ["11"]))).toBe(false);
    expect(accepted(validate(retSchema, 0))).toBe(true);
    expect(accepted(validate(retSchema, -0))).toBe(true);
    expect(accepted(validate(retSchema, 1))).toBe(false);

    const nanOwn = v("n");
    const retNanOwn = v("rn");
    const nanParam = abs({ k: "prim", type: "number" }, nanOwn, eq(nanOwn, lit(NaN)), "exact");
    const nanRet = abs({ k: "prim", type: "number" }, retNanOwn, ne(retNanOwn, lit(NaN)), "exact");
    const nanProjection = projectStandard([manualEntry(nanParam, nanRet, "nan")]);
    expect(nanProjection.diagnostics).toEqual([]);
    const nanMod = await loadStandard(nanProjection.code);
    expect(accepted(validate(schemaOf(nanMod, "NanArgs"), [NaN]))).toBe(true);
    expect(accepted(validate(schemaOf(nanMod, "NanArgs"), [1]))).toBe(false);
    expect(accepted(validate(schemaOf(nanMod, "NanReturn"), 1))).toBe(true);
    expect(accepted(validate(schemaOf(nanMod, "NanReturn"), NaN))).toBe(false);
  });
});

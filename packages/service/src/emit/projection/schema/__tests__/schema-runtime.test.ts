import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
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
import { projectSchema, type SchemaProjection } from "../index.ts";

type ZodSchemaLike = {
  safeParse(value: unknown): { success: boolean };
};
type SchemaModule = Record<string, ZodSchemaLike | undefined>;

const require = createRequire(import.meta.url);
const zodDir = dirname(require.resolve("zod/package.json"));
const ZOD_URL = pathToFileURL(join(zodDir, "index.js")).href;

async function loadSchema(code: string): Promise<SchemaModule> {
  const executable = code.replace('from "zod"', `from ${JSON.stringify(ZOD_URL)}`);
  const url = `data:text/javascript;base64,${Buffer.from(executable, "utf8").toString("base64")}`;
  return (await import(/* @vite-ignore */ url)) as SchemaModule;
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
): Promise<{ projection: SchemaProjection; mod: SchemaModule }> {
  const path = `/test/schema-runtime-${Math.abs(source.length)}-${source.slice(0, 16).replace(/\W/g, "_")}.js`;
  const result = analyzeFile(path, source);
  const fn = result.functions.find((f) => f.name === "f");
  if (!fn) throw new Error("fixture function f not found");
  const sem = resolveEntrySemantics(fn, contractFace, dtsModuleSurface(source));
  const projection = projectSchema([sem], options);
  const mod = await loadSchema(projection.code);
  return { projection, mod };
}

function schemaOf(mod: SchemaModule, name: string): ZodSchemaLike {
  const schema = mod[name];
  if (!schema) throw new Error(`generated schema missing: ${name}`);
  return schema;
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

describe("schema runtime — primitives, literals, unions, any/never", () => {
  it("validates primitive observed params and returns, including non-finite numbers", async () => {
    const { projection, mod } = await projectionFor(`export function f(x) { return x; } f(1);`);
    expect(projection.diagnostics).toEqual([]);
    const args = schemaOf(mod, "FArgs");
    const ret = schemaOf(mod, "FReturn");
    expect(args.safeParse([2]).success).toBe(true);
    expect(args.safeParse([NaN]).success).toBe(true);
    expect(args.safeParse([Infinity]).success).toBe(true);
    expect(args.safeParse([-Infinity]).success).toBe(true);
    expect(args.safeParse(["x"]).success).toBe(false);
    expect(args.safeParse([]).success).toBe(false);
    expect(args.safeParse([1, 2]).success).toBe(false);
    expect(ret.safeParse(10).success).toBe(true);
    expect(ret.safeParse("x").success).toBe(false);
  });

  it("renders contract literal and union membership schemas", async () => {
    const literal = await projectionFor(
      `export function f(x) { return x; }`,
      contract(
        [{ name: "x", abs: entryAbs(litC("fast"), "x") }],
        entryAbs(number(), "return"),
      ),
    );
    expect(literal.projection.diagnostics).toEqual([]);
    {
      const args = schemaOf(literal.mod, "FArgs");
      expect(args.safeParse(["fast"]).success).toBe(true);
      expect(args.safeParse(["slow"]).success).toBe(false);
      expect(schemaOf(literal.mod, "FReturn").safeParse(1).success).toBe(true);
      expect(schemaOf(literal.mod, "FReturn").safeParse("1").success).toBe(false);
    }

    const either = await projectionFor(
      `export function f(x) { return x; }`,
      contract(
        [{ name: "x", abs: entryAbs(union(litC("a"), litC("b")), "x") }],
        entryAbs(number(), "return"),
      ),
    );
    expect(either.projection.diagnostics).toEqual([]);
    {
      const args = schemaOf(either.mod, "FArgs");
      expect(args.safeParse(["a"]).success).toBe(true);
      expect(args.safeParse(["b"]).success).toBe(true);
      expect(args.safeParse(["c"]).success).toBe(false);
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
    const declaredArgs = schemaOf(declared.mod, "FArgs");
    expect(declaredArgs.safeParse([1]).success).toBe(true);
    expect(declaredArgs.safeParse(["x"]).success).toBe(true);
    expect(declaredArgs.safeParse([null]).success).toBe(true);
    expect(declaredArgs.safeParse([undefined]).success).toBe(true);
    expect(declaredArgs.safeParse([Symbol("s")]).success).toBe(true);
    expect(declaredArgs.safeParse([]).success).toBe(false);

    const neverAbs = abs({ k: "never" }, undefined, undefined, "exact");
    const neverProjection = projectSchema([manualEntry(neverAbs, neverAbs, "neverish")]);
    expect(neverProjection.diagnostics).toEqual([]);
    const neverMod = await loadSchema(neverProjection.code);
    const neverArgs = schemaOf(neverMod, "NeverishArgs");
    const neverReturn = schemaOf(neverMod, "NeverishReturn");
    expect(neverArgs.safeParse([1]).success).toBe(false);
    expect(neverArgs.safeParse([]).success).toBe(false);
    expect(neverReturn.safeParse(1).success).toBe(false);
    expect(neverReturn.safeParse(undefined).success).toBe(false);
  });
});

describe("schema runtime — arrays, tuples, optional/nullish, rest", () => {
  it("distinguishes fixed tuples from homogeneous arrays via the semantic domain", async () => {
    const { projection, mod } = await projectionFor(
      `export function f(x) { return x; } f([1, "a"]); f([1, 2]);`,
    );
    expect(projection.diagnostics).toEqual([]);
    const args = schemaOf(mod, "FArgs");
    const ret = schemaOf(mod, "FReturn");
    expect(args.safeParse([[1, "a"]]).success).toBe(true);
    expect(args.safeParse([[1, 2, 3]]).success).toBe(true);
    expect(args.safeParse([[1, "a", 3]]).success).toBe(false);
    expect(args.safeParse([["x", 2]]).success).toBe(false);
    expect(ret.safeParse([1, "a"]).success).toBe(true);
    expect(ret.safeParse([1, "a", 3]).success).toBe(false);

    const homogeneous = await projectionFor(
      `export function f(x) { return x; }`,
      contract(
        [{ name: "x", abs: entryAbs(array(number()), "x") }],
        entryAbs(array(string()), "return"),
      ),
    );
    expect(homogeneous.projection.diagnostics).toEqual([]);
    {
      const arrayArgs = schemaOf(homogeneous.mod, "FArgs");
      expect(arrayArgs.safeParse([[1, 2, 3]]).success).toBe(true);
      expect(arrayArgs.safeParse([[]]).success).toBe(true);
      expect(arrayArgs.safeParse([[1, "x"]]).success).toBe(false);
      expect(arrayArgs.safeParse([{}]).success).toBe(false);
    }
  });

  it("supports tuple holes, including rest tuples, without densifying into acceptance", async () => {
    const holesAbs = abs(
      { k: "tuple", elements: [num(), undefAbs(), num()], holes: [1] },
      undefined,
      undefined,
      "exact",
    );
    const projection = projectSchema([manualEntry(holesAbs, holesAbs)]);
    expect(projection.diagnostics).toEqual([]);
    expect(projection.entries[0]?.ok).toBe(true);
    const mod = await loadSchema(projection.code);
    const args = schemaOf(mod, "FArgs");
    const ret = schemaOf(mod, "FReturn");
    expect(args.safeParse([[1, , 3]]).success).toBe(true);
    expect(args.safeParse([[1, undefined, 3]]).success).toBe(false);
    expect(args.safeParse([[1, 2, 3]]).success).toBe(false);
    expect(args.safeParse([[1, , 3, 4]]).success).toBe(false);
    expect(args.safeParse([[1, "x", 3]]).success).toBe(false);
    expect(ret.safeParse([1, , 3]).success).toBe(true);
    expect(ret.safeParse([1, undefined, 3]).success).toBe(false);
    expect(ret.safeParse([1, 2, 3]).success).toBe(false);

    const restAbs = abs(
      { k: "tuple", elements: [num(), undefAbs(), num()], rest: num(), holes: [1] },
      undefined,
      undefined,
      "exact",
    );
    const rest = projectSchema([manualEntry(restAbs, restAbs, "rest")]);
    expect(rest.diagnostics).toEqual([]);
    const restMod = await loadSchema(rest.code);
    const restArgs = schemaOf(restMod, "RestArgs");
    const restReturn = schemaOf(restMod, "RestReturn");
    expect(restArgs.safeParse([[1, , 3]]).success).toBe(true);
    expect(restArgs.safeParse([[1, , 3, 4, 5]]).success).toBe(true);
    expect(restArgs.safeParse([[1, undefined, 3, 4]]).success).toBe(false);
    expect(restArgs.safeParse([[1, 2, 3, 4]]).success).toBe(false);
    expect(restArgs.safeParse([[1, , 3, "x"]]).success).toBe(false);
    expect(restArgs.safeParse([[1, , 3, , 5]]).success).toBe(false);
    expect(restReturn.safeParse([1, , 3, 4]).success).toBe(true);
    expect(restReturn.safeParse([1, undefined, 3, 4]).success).toBe(false);

    const denseAbs = abs(
      { k: "tuple", elements: [num(), num()] },
      undefined,
      undefined,
      "exact",
    );
    const dense = projectSchema([manualEntry(denseAbs, denseAbs, "dense")]);
    expect(dense.diagnostics).toEqual([]);
    const denseMod = await loadSchema(dense.code);
    const denseArgs = schemaOf(denseMod, "DenseArgs");
    expect(denseArgs.safeParse([[1, 2]]).success).toBe(true);
    expect(denseArgs.safeParse([[1, undefined]]).success).toBe(false);
    expect(denseArgs.safeParse([[1, "x"]]).success).toBe(false);
  });

  it("admits omitted/undefined optional params and nullable return values, rejecting required gaps", async () => {
    const optional = await projectionFor(
      `export function f(x) { return x; }`,
      contract(
        [{ name: "x", abs: entryAbs(number().optional(), "x"), optional: true }],
        entryAbs(nullable(string()), "return"),
      ),
    );
    expect(optional.projection.diagnostics).toEqual([]);
    {
      const args = schemaOf(optional.mod, "FArgs");
      const ret = schemaOf(optional.mod, "FReturn");
      expect(args.safeParse([]).success).toBe(true);
      expect(args.safeParse([undefined]).success).toBe(true);
      expect(args.safeParse([3]).success).toBe(true);
      expect(args.safeParse(["3"]).success).toBe(false);
      expect(args.safeParse([1, 2]).success).toBe(false);
      expect(ret.safeParse(null).success).toBe(true);
      expect(ret.safeParse(undefined).success).toBe(true);
      expect(ret.safeParse("ok").success).toBe(true);
      expect(ret.safeParse(1).success).toBe(false);
    }

    const required = await projectionFor(
      `export function f(x) { return x; }`,
      contract(
        [{ name: "x", abs: entryAbs(number(), "x") }],
        entryAbs(number(), "return"),
      ),
    );
    expect(required.projection.diagnostics).toEqual([]);
    const reqArgs = schemaOf(required.mod, "FArgs");
    expect(reqArgs.safeParse([]).success).toBe(false);
    expect(reqArgs.safeParse([undefined]).success).toBe(false);
    expect(reqArgs.safeParse([1]).success).toBe(true);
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
    expect(args.safeParse([]).success).toBe(true);
    expect(args.safeParse([1, 2, 3]).success).toBe(true);
    expect(args.safeParse([1, "x"]).success).toBe(false);
    expect(schemaOf(mod, "FReturn").safeParse(2).success).toBe(true);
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
    const projection = projectSchema([sem]);
    expect(projection.diagnostics).toEqual([]);
    expect(projection.entries[0]?.ok).toBe(true);
    const mod = await loadSchema(projection.code);
    const args = schemaOf(mod, "FArgs");
    const ret = schemaOf(mod, "FReturn");
    expect(args.safeParse([]).success).toBe(true);
    expect(args.safeParse([1, 2, 3]).success).toBe(true);
    expect(args.safeParse([NaN]).success).toBe(true);
    expect(args.safeParse(["x"]).success).toBe(false);
    expect(args.safeParse([1, "x"]).success).toBe(false);
    expect(args.safeParse([[1]]).success).toBe(false);
    expect(ret.safeParse(1).success).toBe(true);
    expect(ret.safeParse("1").success).toBe(false);
  });
});

describe("schema runtime — plain objects", () => {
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
    expect(args.safeParse([{ a: 1 }]).success).toBe(true);
    expect(args.safeParse([{ a: 1, b: "ok" }]).success).toBe(true);
    expect(args.safeParse([{ a: 1, b: undefined }]).success).toBe(true);
    expect(args.safeParse([{ a: 1, extra: true }]).success).toBe(true);
    expect(args.safeParse([{ a: 1, b: 2 }]).success).toBe(false);
    expect(args.safeParse([{}]).success).toBe(false);
    expect(args.safeParse([null]).success).toBe(false);
    expect(args.safeParse([[1]]).success).toBe(false);
    expect(ret.safeParse({ a: 1 }).success).toBe(true);
    expect(ret.safeParse({ a: "1" }).success).toBe(false);
  });

  it("treats empty closed/open and non-empty closed objects structurally", async () => {
    const closedAbs = abs({ k: "obj", slots: {} }, undefined, undefined, "exact");
    const closed = projectSchema([manualEntry(closedAbs, closedAbs, "closed")]);
    expect(closed.diagnostics).toEqual([]);
    const closedMod = await loadSchema(closed.code);
    const closedArgs = schemaOf(closedMod, "ClosedArgs");
    expect(closedArgs.safeParse([{}]).success).toBe(true);
    expect(closedArgs.safeParse([Object.create({ inherited: 1 })]).success).toBe(true);
    expect(closedArgs.safeParse([{ extra: 1 }]).success).toBe(true);
    expect(closedArgs.safeParse([null]).success).toBe(false);
    expect(closedArgs.safeParse([[]]).success).toBe(false);
    expect(schemaOf(closedMod, "ClosedReturn").safeParse(new Date()).success).toBe(true);

    const openAbs = abs({ k: "obj", slots: {}, open: true }, undefined, undefined, "exact");
    const open = projectSchema([manualEntry(openAbs, openAbs, "open")]);
    expect(open.diagnostics).toEqual([]);
    const openMod = await loadSchema(open.code);
    const openArgs = schemaOf(openMod, "OpenArgs");
    expect(openArgs.safeParse([{}]).success).toBe(true);
    expect(openArgs.safeParse([{ extra: 1 }]).success).toBe(true);
    expect(openArgs.safeParse([Object.create({ inherited: 1 })]).success).toBe(true);
    expect(openArgs.safeParse([null]).success).toBe(false);
    expect(openArgs.safeParse([[]]).success).toBe(false);

    const nonEmptyClosedAbs = abs(
      { k: "obj", slots: { a: { value: num() } } },
      undefined,
      undefined,
      "exact",
    );
    const nonEmptyClosed = projectSchema([
      manualEntry(nonEmptyClosedAbs, nonEmptyClosedAbs, "nonEmptyClosed"),
    ]);
    expect(nonEmptyClosed.diagnostics).toEqual([]);
    const nonEmptyMod = await loadSchema(nonEmptyClosed.code);
    const nonEmptyArgs = schemaOf(nonEmptyMod, "NonEmptyClosedArgs");
    expect(nonEmptyArgs.safeParse([{ a: 1 }]).success).toBe(true);
    expect(nonEmptyArgs.safeParse([{ a: 1, extra: true }]).success).toBe(true);
    expect(nonEmptyArgs.safeParse([{ a: "1", extra: true }]).success).toBe(false);
    expect(nonEmptyArgs.safeParse([{ extra: true }]).success).toBe(false);
    expect(nonEmptyArgs.safeParse([null]).success).toBe(false);
    expect(nonEmptyArgs.safeParse([[]]).success).toBe(false);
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
    expect(args.safeParse([Object.create({ a: 1 })]).success).toBe(false);
    expect(args.safeParse([Object.assign(Object.create({ b: 2 }), { a: 1 })]).success).toBe(true);

    const protoAbs = abs(
      { k: "obj", slots: { ["__proto__"]: { value: num() } } },
      undefined,
      undefined,
      "exact",
    );
    const proto = projectSchema([manualEntry(protoAbs, protoAbs, "proto")]);
    expect(proto.diagnostics).toEqual([]);
    const protoMod = await loadSchema(proto.code);
    const protoArgs = schemaOf(protoMod, "ProtoArgs");
    const withProto = (value: unknown) =>
      Object.defineProperty({}, "__proto__", {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    expect(protoArgs.safeParse([{}]).success).toBe(false);
    expect(protoArgs.safeParse([withProto("bad")]).success).toBe(false);
    expect(protoArgs.safeParse([withProto(1)]).success).toBe(true);
    expect(protoArgs.safeParse([Object.assign(withProto(1), { extra: true })]).success).toBe(true);
  });
});

describe("schema output — imports, return toggle, naming", () => {
  it("emits a zod ESM import and declares named schemas", async () => {
    const { projection } = await projectionFor(`export function f(x) { return x; } f(1);`);
    expect(projection.code).toMatch(/^\/\/ @generated by @nudojs\/schema \(zod dialect\)/);
    expect(projection.code).toContain('import { z } from "zod";');
    expect(projection.code.endsWith("\n")).toBe(true);
    expect(projection.declaration).toMatch(/^\/\/ @generated by @nudojs\/schema \(zod dialect\)/);
    expect(projection.declaration).toContain('import type { z } from "zod";');
    expect(projection.declaration).toContain("export declare const FArgs: z.ZodType;");
    expect(projection.declaration).toContain("export declare const FReturn: z.ZodType;");
  });

  it("skips return diagnostics/schema when includeReturn is false", async () => {
    const sem = manualEntry(entryAbs(number(), "x"), abs({ k: "unknown" }, undefined, undefined, "exact"), "inputOnly");
    const withoutReturn = projectSchema([sem], { includeReturn: false });
    expect(withoutReturn.diagnostics).toEqual([]);
    expect(withoutReturn.entries[0]?.ok).toBe(true);
    expect(withoutReturn.entries[0]?.return).toBeUndefined();
    expect(withoutReturn.declaration).toContain(
      "export declare const InputOnlyArgs: z.ZodType;",
    );
    expect(withoutReturn.declaration).not.toContain("InputOnlyReturn");
    const mod = await loadSchema(withoutReturn.code);
    expect(mod.FReturn).toBeUndefined();
    expect(schemaOf(mod, "InputOnlyArgs").safeParse([1]).success).toBe(true);
    expect(schemaOf(mod, "InputOnlyArgs").safeParse(["x"]).success).toBe(false);

    const withReturn = projectSchema([sem]);
    expect(withReturn.diagnostics.map((d) => d.path)).toEqual(["return"]);
    expect(withReturn.entries[0]?.ok).toBe(false);
    expect(withReturn.entries[0]?.return).toBe("InputOnlyReturn");
  });

  it("allocates unique identifiers for colliding entry names", () => {
    const semA = manualEntry(entryAbs(number(), "x"), entryAbs(number(), "r"), "my-fn");
    const semB = manualEntry(entryAbs(string(), "x"), entryAbs(string(), "r"), "my fn");
    const projection = projectSchema([semA, semB]);
    expect(projection.entries.map((e) => e.ident)).toEqual(["MyFn", "MyFn2"]);
    expect(projection.entries.map((e) => e.args)).toEqual(["MyFnArgs", "MyFn2Args"]);
  });
});

describe("schema runtime — standard runtime brands", () => {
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
    const projection = projectSchema(entries);
    expect(projection.diagnostics).toEqual([]);
    const mod = await loadSchema(projection.code);
    for (const c of active) {
      const ident = projection.entries.find((e) => e.name === c.name)!.ident;
      const args = schemaOf(mod, `${ident}Args`);
      const ret = schemaOf(mod, `${ident}Return`);
      const sample = c.sample();
      expect(args.safeParse([sample]).success, `${c.name} args accept instance`).toBe(true);
      expect(ret.safeParse(sample).success, `${c.name} return accepts instance`).toBe(true);
      expect(args.safeParse([{}]).success, `${c.name} args reject plain object`).toBe(false);
      expect(ret.safeParse({}).success, `${c.name} return rejects plain object`).toBe(false);
      expect(args.safeParse([null]).success, `${c.name} rejects null`).toBe(false);
      expect(args.safeParse(["x"]).success, `${c.name} rejects wrong value`).toBe(false);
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
    const projection = projectSchema(
      names.map(([name, entryName]) => manualEntry(brandAbs(name), num(), entryName)),
    );
    expect(projection.diagnostics).toEqual([]);
    const mod = await loadSchema(projection.code);
    const argsOf = (entryName: string) => {
      const ident = projection.entries.find((e) => e.name === entryName)!.ident;
      return schemaOf(mod, `${ident}Args`);
    };
    expect(argsOf("mapBrand").safeParse([new Map()]).success).toBe(true);
    expect(argsOf("mapBrand").safeParse([new Set()]).success).toBe(false);
    expect(argsOf("mapBrand").safeParse([{}]).success).toBe(false);
    expect(argsOf("setBrand").safeParse([new Set()]).success).toBe(true);
    expect(argsOf("setBrand").safeParse([new Map()]).success).toBe(false);
    expect(argsOf("dateBrand").safeParse([new Date()]).success).toBe(true);
    expect(argsOf("dateBrand").safeParse([{}]).success).toBe(false);
    expect(argsOf("regexpBrand").safeParse([/x/]).success).toBe(true);
    expect(argsOf("regexpBrand").safeParse([new Date()]).success).toBe(false);
    expect(argsOf("errorBrand").safeParse([new Error("x")]).success).toBe(true);
    expect(argsOf("errorBrand").safeParse([new TypeError("x")]).success).toBe(true);
    expect(argsOf("errorBrand").safeParse([{ name: "Error", message: "x" }]).success).toBe(false);
    expect(argsOf("typeErrorBrand").safeParse([new TypeError("x")]).success).toBe(true);
    expect(argsOf("typeErrorBrand").safeParse([new Error("x")]).success).toBe(false);
    expect(argsOf("typeErrorBrand").safeParse([{ name: "TypeError", message: "x" }]).success).toBe(
      false,
    );
  });
});

describe("schema runtime — index signatures, fn, eff", () => {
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
    const projection = projectSchema([
      manualEntry(indexObj, num(), "map"),
      manualEntry(nestedObj, num(), "nested"),
      manualEntry(fromWriteObj, num(), "fromWrite"),
    ]);
    expect(projection.diagnostics).toEqual([]);
    const mod = await loadSchema(projection.code);
    const mapArgs = schemaOf(mod, "MapArgs");
    expect(mapArgs.safeParse([{ id: 1 }]).success).toBe(true);
    expect(mapArgs.safeParse([{ id: 1, a: 2 }]).success).toBe(true);
    expect(mapArgs.safeParse([{ id: 1, a: "x" }]).success).toBe(false);
    expect(mapArgs.safeParse([{ id: "x" }]).success).toBe(false);
    expect(mapArgs.safeParse([{ a: 1 }]).success).toBe(false);
    expect(mapArgs.safeParse([null]).success).toBe(false);
    expect(mapArgs.safeParse([[1]]).success).toBe(false);

    const nestedArgs = schemaOf(mod, "NestedArgs");
    expect(nestedArgs.safeParse([{ id: { n: 0 }, a: { n: 1 }, b: { n: 2 } }]).success).toBe(true);
    expect(nestedArgs.safeParse([{ id: { n: 0 }, a: { n: "x" } }]).success).toBe(false);
    expect(nestedArgs.safeParse([{ id: { n: 0 }, a: {} }]).success).toBe(false);

    const fromWriteArgs = schemaOf(mod, "FromWriteArgs");
    expect(fromWriteArgs.safeParse([{ a: 1 }]).success).toBe(true);
    expect(fromWriteArgs.safeParse([{ a: "x" }]).success).toBe(false);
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
    const projection = projectSchema([manualEntry(fnAbs, num(), "cb")]);
    expect(projection.diagnostics).toEqual([]);
    const mod = await loadSchema(projection.code);
    const args = schemaOf(mod, "CbArgs");
    expect(args.safeParse([() => 1]).success).toBe(true);
    expect(args.safeParse([function named() {}]).success).toBe(true);
    expect(args.safeParse([class C {}]).success).toBe(true);
    expect(args.safeParse([{}]).success).toBe(false);
    expect(args.safeParse([1]).success).toBe(false);
    expect(args.safeParse([null]).success).toBe(false);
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
    const projection = projectSchema([
      manualEntry(promiseAbs, num(), "promise"),
      manualEntry(generatorAbs, num(), "gen"),
    ]);
    expect(projection.diagnostics).toEqual([]);
    const mod = await loadSchema(projection.code);
    const promiseArgs = schemaOf(mod, "PromiseArgs");
    expect(promiseArgs.safeParse([Promise.resolve(1)]).success).toBe(true);
    expect(promiseArgs.safeParse([Promise.resolve("inner-not-validated")]).success).toBe(true);
    expect(promiseArgs.safeParse([{ then() {} }]).success).toBe(false);
    expect(promiseArgs.safeParse([1]).success).toBe(false);

    const genArgs = schemaOf(mod, "GenArgs");
    const gen = (function* () {
      yield "x";
    })();
    const asyncGen = (async function* () {
      yield 1;
    })();
    expect(genArgs.safeParse([gen]).success).toBe(true);
    expect(genArgs.safeParse([asyncGen]).success).toBe(true);
    expect(genArgs.safeParse([function* () {}]).success).toBe(false);
    expect(genArgs.safeParse([{}]).success).toBe(false);
    expect(
      genArgs.safeParse([{ next() {}, return() {}, throw() {}, [Symbol.iterator]() {} }]).success,
    ).toBe(false);
  });
});

describe("schema runtime — Abs Pred enforcement", () => {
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
    expect(numericArgs.safeParse([1]).success).toBe(true);
    expect(numericArgs.safeParse([0]).success).toBe(false);
    expect(numericArgs.safeParse([-1]).success).toBe(false);
    expect(numericArgs.safeParse([NaN]).success).toBe(false);
    expect(numericReturn.safeParse(1).success).toBe(true);
    expect(numericReturn.safeParse(0).success).toBe(false);
    expect(numericReturn.safeParse(NaN).success).toBe(false);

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
    expect(patternArgs.safeParse(["on.md"]).success).toBe(true);
    expect(patternArgs.safeParse(["onX"]).success).toBe(false);
    expect(patternArgs.safeParse(["x.md"]).success).toBe(false);
    expect(patternArgs.safeParse([12]).success).toBe(false);
    expect(patternReturn.safeParse("on").success).toBe(true);
    expect(patternReturn.safeParse("off").success).toBe(false);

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
    expect(lengthArgs.safeParse([[1, 2]]).success).toBe(true);
    expect(lengthArgs.safeParse([[1]]).success).toBe(false);
    expect(lengthArgs.safeParse([[1, 2, 3, 4]]).success).toBe(false);
    expect(lengthArgs.safeParse([[1, "x"]]).success).toBe(false);
    expect(lengthArgs.safeParse([[-1, 2]]).success).toBe(false);
    expect(lengthReturn.safeParse([1, 2]).success).toBe(true);
    expect(lengthReturn.safeParse([1]).success).toBe(false);
    expect(lengthReturn.safeParse([0, 2]).success).toBe(false);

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
    expect(shapedArgs.safeParse([{ a: 1, b: "on" }]).success).toBe(true);
    expect(shapedArgs.safeParse([{ a: -1, b: "on" }]).success).toBe(false);
    expect(shapedArgs.safeParse([{ a: 1, b: "no" }]).success).toBe(false);
    expect(shapedArgs.safeParse([{ a: 1, b: "on", extra: true }]).success).toBe(true);
    expect(shapedReturn.safeParse({ a: 1, b: "on" }).success).toBe(true);
    expect(shapedReturn.safeParse({ a: 0, b: "on" }).success).toBe(false);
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
    const projection = projectSchema([manualEntry(param, ret)]);
    expect(projection.diagnostics).toEqual([]);
    const mod = await loadSchema(projection.code);
    const args = schemaOf(mod, "FArgs");
    const retSchema = schemaOf(mod, "FReturn");
    expect(args.safeParse([11]).success).toBe(true);
    expect(args.safeParse([0]).success).toBe(true);
    expect(args.safeParse([5]).success).toBe(false);
    expect(args.safeParse([NaN]).success).toBe(false);
    expect(args.safeParse([Infinity]).success).toBe(false);
    expect(args.safeParse(["11"]).success).toBe(false);
    expect(retSchema.safeParse(0).success).toBe(true);
    expect(retSchema.safeParse(-0).success).toBe(true);
    expect(retSchema.safeParse(1).success).toBe(false);

    const nanOwn = v("n");
    const retNanOwn = v("rn");
    const nanParam = abs({ k: "prim", type: "number" }, nanOwn, eq(nanOwn, lit(NaN)), "exact");
    const nanRet = abs({ k: "prim", type: "number" }, retNanOwn, ne(retNanOwn, lit(NaN)), "exact");
    const nanProjection = projectSchema([manualEntry(nanParam, nanRet, "nan")]);
    expect(nanProjection.diagnostics).toEqual([]);
    const nanMod = await loadSchema(nanProjection.code);
    expect(schemaOf(nanMod, "NanArgs").safeParse([NaN]).success).toBe(true);
    expect(schemaOf(nanMod, "NanArgs").safeParse([1]).success).toBe(false);
    expect(schemaOf(nanMod, "NanReturn").safeParse(1).success).toBe(true);
    expect(schemaOf(nanMod, "NanReturn").safeParse(NaN).success).toBe(false);
  });
});

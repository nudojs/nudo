import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  abs,
  any,
  array,
  constraintToEntryAbs,
  litC,
  nullable,
  num,
  number,
  shape,
  string,
  union,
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

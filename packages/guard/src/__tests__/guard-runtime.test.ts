import { describe, it, expect } from "vitest";
import {
  abs,
  and,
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
  array,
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
import { projectGuard, type GuardProjection } from "../index.ts";

type GuardModule = Record<string, (...args: unknown[]) => unknown>;

async function loadGuard(code: string): Promise<GuardModule> {
  const url = `data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`;
  return (await import(/* @vite-ignore */ url)) as GuardModule;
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

function manualEntry(paramAbs: Abs, returnAbs: Abs, name = "f"): EntrySemantics {
  return {
    name,
    signatureKind: "main",
    params: [{ name: "x", abs: paramAbs, optional: false, rest: false, route: "observed" }],
    returnAbs,
    returnRoute: "observed",
  };
}

async function projectionFor(
  source: string,
  contractFace?: DtsContractFace,
  options?: { includeReturn?: boolean },
): Promise<{
  projection: GuardProjection;
  mod: GuardModule;
}> {
  const path = `/test/guard-runtime-${Math.abs(source.length)}-${source.slice(0, 16).replace(/\W/g, "_")}.js`;
  const result = analyzeFile(path, source);
  const fn = result.functions.find((f) => f.name === "f");
  if (!fn) throw new Error("fixture function f not found");
  const sem = resolveEntrySemantics(fn, contractFace, dtsModuleSurface(source));
  const projection = projectGuard([sem], options);
  const mod = await loadGuard(projection.code);
  return { projection, mod };
}

describe("guard runtime — primitives, literals, unions", () => {
  it("validates primitive observed params and returns through validate/is/assert", async () => {
    const { projection, mod } = await projectionFor(`export function f(x) { return x; } f(1);`);
    expect(projection.diagnostics).toEqual([]);
    const validate = mod.validateF as (...args: unknown[]) => {
      ok: boolean;
      path?: string;
      expected?: string;
      actual?: string;
    };
    expect(validate(2)).toEqual({ ok: true });
    const failed = validate("x");
    expect(failed.ok).toBe(false);
    expect(failed.path).toBe("args[0]");
    expect(failed.expected).toBe("number");
    expect(mod.isF(2)).toBe(true);
    expect(mod.isF("x")).toBe(false);
    expect(() => (mod.assertF as (x: unknown) => void)("x")).toThrow(TypeError);
    expect(mod.isFReturn(10)).toBe(true);
    expect(mod.isFReturn("x")).toBe(false);
  });

  it("publishes contract literal preds as exact checks and unions as membership", async () => {
    const literal = await projectionFor(
      `export function f(x) { return x; }`,
      contract(
        [{ name: "x", abs: entryAbs(litC("fast"), "x") }],
        entryAbs(number(), "return"),
      ),
    );
    expect(literal.projection.diagnostics).toEqual([]);
    {
      expect(literal.mod.isF("fast")).toBe(true);
      expect(literal.mod.isF("slow")).toBe(false);
      expect(literal.mod.isFReturn(1)).toBe(true);
      expect(literal.mod.isFReturn("1")).toBe(false);
    }

    const either = await projectionFor(
      `export function f(x) { return x; }`,
      contract(
        [{ name: "x", abs: entryAbs(union(litC("a"), litC("b")), "x") }],
        entryAbs(number(), "return"),
      ),
    );
    expect(either.projection.diagnostics).toEqual([]);
    expect(either.mod.isF("a")).toBe(true);
    expect(either.mod.isF("b")).toBe(true);
    expect(either.mod.isF("c")).toBe(false);
  });
});

describe("guard runtime — arrays, tuples, optional/nullish", () => {
  it("distinguishes fixed heterogeneous tuples from homogeneous arrays from semantic evidence", async () => {
    const { projection, mod } = await projectionFor(
      `export function f(x) { return x; } f([1, "a"]); f([1, 2]);`,
    );
    expect(projection.diagnostics).toEqual([]);
    expect(mod.isF([1, "a"])).toBe(true);
    expect(mod.isF([1, 2, 3])).toBe(true);
    expect(mod.isF([1, "a", 3])).toBe(false);
    expect(mod.isF(["x", 2])).toBe(false);
    expect(mod.isFReturn([1, "a"])).toBe(true);
    expect(mod.isFReturn([1, "a", 3])).toBe(false);
  });

  it("supports tuple holes: sparse passes while explicit undefined, present values, and dense tuples fail", async () => {
    const holesAbs = abs(
      { k: "tuple", elements: [num(), undefAbs(), num()], holes: [1] },
      undefined,
      undefined,
      "exact",
    );
    const projection = projectGuard([manualEntry(holesAbs, holesAbs)]);
    expect(projection.diagnostics).toEqual([]);
    expect(projection.entries[0]?.ok).toBe(true);
    const mod = await loadGuard(projection.code);
    const isF = mod.isF as (...args: unknown[]) => boolean;
    const isFReturn = mod.isFReturn as (value: unknown) => boolean;
    const validateF = mod.validateF as (...args: unknown[]) => {
      ok: boolean;
      path?: string;
      expected?: string;
      actual?: string;
    };
    expect(isF([1, , 3])).toBe(true);
    expect(isF([1, undefined, 3])).toBe(false);
    expect(isF([1, 2, 3])).toBe(false);
    expect(isF([1, , 3, 4])).toBe(false);
    expect(isF([1, "x", 3])).toBe(false);
    expect(validateF([1, undefined, 3])).toMatchObject({
      ok: false,
      path: "args[0][1]",
      expected: "array hole",
      actual: "undefined",
    });
    expect(validateF([1, 2, 3])).toMatchObject({
      ok: false,
      path: "args[0][1]",
      expected: "array hole",
      actual: "number",
    });
    expect(isFReturn([1, , 3])).toBe(true);
    expect(isFReturn([1, undefined, 3])).toBe(false);
    expect(isFReturn([1, 2, 3])).toBe(false);

    const restAbs = abs(
      { k: "tuple", elements: [num(), undefAbs(), num()], rest: num(), holes: [1] },
      undefined,
      undefined,
      "exact",
    );
    const rest = projectGuard([manualEntry(restAbs, restAbs, "rest")]);
    expect(rest.diagnostics).toEqual([]);
    const restMod = await loadGuard(rest.code);
    const isRest = restMod.isRest as (...args: unknown[]) => boolean;
    expect(isRest([1, , 3])).toBe(true);
    expect(isRest([1, , 3, 4, 5])).toBe(true);
    expect(isRest([1, undefined, 3])).toBe(false);
    expect(isRest([1, 2, 3])).toBe(false);
    expect(isRest([1, , 3, "x"])).toBe(false);
    expect(isRest([1, , 3, , 5])).toBe(false);

    const denseAbs = abs(
      { k: "tuple", elements: [num(), num()] },
      undefined,
      undefined,
      "exact",
    );
    const dense = projectGuard([manualEntry(denseAbs, denseAbs, "dense")]);
    expect(dense.diagnostics).toEqual([]);
    const denseMod = await loadGuard(dense.code);
    const isDense = denseMod.isDense as (...args: unknown[]) => boolean;
    expect(isDense([1, 2])).toBe(true);
    expect(isDense([1, undefined])).toBe(false);
    expect(isDense([1, "x"])).toBe(false);
  });

  it("admits omitted/undefined optional params and nullable return values, rejects required gaps", async () => {
    const optional = await projectionFor(
      `export function f(x) { return x; }`,
      contract(
        [{ name: "x", abs: entryAbs(number().optional(), "x"), optional: true }],
        entryAbs(nullable(string()), "return"),
      ),
    );
    expect(optional.projection.diagnostics).toEqual([]);
    {
      expect(optional.mod.isF()).toBe(true);
      expect(optional.mod.isF(undefined)).toBe(true);
      expect(optional.mod.isF(3)).toBe(true);
      expect(optional.mod.isF("3")).toBe(false);
      expect(optional.mod.isF(1, 2)).toBe(false);
      expect(optional.mod.isFReturn(null)).toBe(true);
      expect(optional.mod.isFReturn(undefined)).toBe(true);
      expect(optional.mod.isFReturn("ok")).toBe(true);
      expect(optional.mod.isFReturn(1)).toBe(false);
    }

    const required = await projectionFor(
      `export function f(x) { return x; }`,
      contract(
        [{ name: "x", abs: entryAbs(number(), "x") }],
        entryAbs(number(), "return"),
      ),
    );
    expect(required.mod.isF()).toBe(false);
    expect(required.mod.isF(undefined)).toBe(false);
    expect(required.mod.isF(1)).toBe(true);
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
    expect(mod.isF()).toBe(true);
    expect(mod.isF(1, 2, 3)).toBe(true);
    expect(mod.isF(1, "x")).toBe(false);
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
    const projection = projectGuard([sem]);
    expect(projection.diagnostics).toEqual([]);
    expect(projection.entries[0]?.ok).toBe(true);
    const mod = await loadGuard(projection.code);
    const isF = mod.isF as (...args: unknown[]) => boolean;
    const isFReturn = mod.isFReturn as (value: unknown) => boolean;
    expect(isF()).toBe(true);
    expect(isF(1, 2, 3)).toBe(true);
    expect(isF(NaN)).toBe(true);
    expect(isF("x")).toBe(false);
    expect(isF(1, "x")).toBe(false);
    expect(isF([1])).toBe(false);
    expect(isFReturn(1)).toBe(true);
    expect(isFReturn("1")).toBe(false);
  });
});

describe("guard runtime — plain objects", () => {
  it("checks required own props, validates optional present values (including undefined), and allows extra keys", async () => {
    const face = contract(
      [
        {
          name: "x",
          abs: entryAbs(shape({ a: number(), b: string().optional() }), "x"),
        },
      ],
      entryAbs(shape({ a: number() }), "return"),
    );
    const { projection, mod } = await projectionFor(
      `export function f(x) { return x; }`,
      face,
    );
    expect(projection.diagnostics).toEqual([]);
    {
      expect(mod.isF({ a: 1 })).toBe(true);
      expect(mod.isF({ a: 1, b: "ok" })).toBe(true);
      expect(mod.isF({ a: 1, b: undefined })).toBe(true);
      expect(mod.isF({ a: 1, extra: true })).toBe(true);
      expect(mod.isF({ a: 1, b: 2 })).toBe(false);
      expect(mod.isF({})).toBe(false);
      expect(mod.isF(null)).toBe(false);
      expect(mod.isF([1])).toBe(false);
      const validation = (mod.validateF as (v: unknown) => { ok: boolean; path?: string })({
        a: 1,
        b: 2,
      });
      expect(validation.ok).toBe(false);
      expect(validation.path).toBe("args[0].b");
    }
  });

  it("treats empty closed/open and non-empty closed objects structurally", async () => {
    const closedAbs = abs({ k: "obj", slots: {} }, undefined, undefined, "exact");
    const closed = projectGuard([manualEntry(closedAbs, closedAbs, "closed")]);
    expect(closed.diagnostics).toEqual([]);
    const closedMod = await loadGuard(closed.code);
    expect(closedMod.isClosed({})).toBe(true);
    expect(closedMod.isClosed(Object.create({ inherited: 1 }))).toBe(true);
    expect(closedMod.isClosed({ extra: 1 })).toBe(true);
    expect(closedMod.isClosed(null)).toBe(false);
    expect(closedMod.isClosed([])).toBe(false);
    expect(closedMod.isClosedReturn(new Date())).toBe(true);

    const openAbs = abs({ k: "obj", slots: {}, open: true }, undefined, undefined, "exact");
    const open = projectGuard([manualEntry(openAbs, openAbs, "open")]);
    expect(open.diagnostics).toEqual([]);
    const openMod = await loadGuard(open.code);
    expect(openMod.isOpen({})).toBe(true);
    expect(openMod.isOpen({ extra: 1 })).toBe(true);
    expect(openMod.isOpen(Object.create({ inherited: 1 }))).toBe(true);
    expect(openMod.isOpen(null)).toBe(false);
    expect(openMod.isOpen([])).toBe(false);

    const nonEmptyClosedAbs = abs(
      { k: "obj", slots: { a: { value: num() } } },
      undefined,
      undefined,
      "exact",
    );
    const nonEmptyClosed = projectGuard([
      manualEntry(nonEmptyClosedAbs, nonEmptyClosedAbs, "nonEmptyClosed"),
    ]);
    expect(nonEmptyClosed.diagnostics).toEqual([]);
    const nonEmptyMod = await loadGuard(nonEmptyClosed.code);
    expect(nonEmptyMod.isNonEmptyClosed({ a: 1 })).toBe(true);
    expect(nonEmptyMod.isNonEmptyClosed({ a: 1, extra: true })).toBe(true);
    expect(nonEmptyMod.isNonEmptyClosed({ a: "1", extra: true })).toBe(false);
    expect(nonEmptyMod.isNonEmptyClosed({ extra: true })).toBe(false);
    expect(nonEmptyMod.isNonEmptyClosed(null)).toBe(false);
    expect(nonEmptyMod.isNonEmptyClosed([])).toBe(false);
  });
});

describe("guard runtime — standard runtime brands", () => {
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
    const projection = projectGuard(entries);
    expect(projection.diagnostics).toEqual([]);
    const mod = await loadGuard(projection.code);
    for (const c of active) {
      const ident = projection.entries.find((e) => e.name === c.name)!.ident;
      const is = mod[`is${ident}`] as (v: unknown) => boolean;
      const isReturn = mod[`is${ident}Return`] as (v: unknown) => boolean;
      const sample = c.sample();
      expect(is(sample), `${c.name} accepts instance`).toBe(true);
      expect(isReturn(sample), `${c.name} return accepts instance`).toBe(true);
      expect(is({}), `${c.name} rejects plain object`).toBe(false);
      expect(isReturn({}), `${c.name} return rejects plain object`).toBe(false);
      expect(is(null), `${c.name} rejects null`).toBe(false);
      expect(is("x"), `${c.name} rejects wrong value`).toBe(false);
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
    const projection = projectGuard(
      names.map(([name, entryName]) => manualEntry(brandAbs(name), num(), entryName)),
    );
    expect(projection.diagnostics).toEqual([]);
    const mod = await loadGuard(projection.code);
    expect(mod.isMapBrand(new Map())).toBe(true);
    expect(mod.isMapBrand(new Set())).toBe(false);
    expect(mod.isMapBrand({})).toBe(false);
    expect(mod.isSetBrand(new Set())).toBe(true);
    expect(mod.isSetBrand(new Map())).toBe(false);
    expect(mod.isDateBrand(new Date())).toBe(true);
    expect(mod.isDateBrand({})).toBe(false);
    expect(mod.isRegexpBrand(/x/)).toBe(true);
    expect(mod.isRegexpBrand(new Date())).toBe(false);
    expect(mod.isErrorBrand(new Error("x"))).toBe(true);
    expect(mod.isErrorBrand(new TypeError("x"))).toBe(true);
    expect(mod.isErrorBrand({ name: "Error", message: "x" })).toBe(false);
    expect(mod.isTypeErrorBrand(new TypeError("x"))).toBe(true);
    expect(mod.isTypeErrorBrand(new Error("x"))).toBe(false);
    expect(mod.isTypeErrorBrand({ name: "TypeError", message: "x" })).toBe(false);
  });
});

describe("guard runtime — index signatures, fn, eff", () => {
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
    const projection = projectGuard([
      manualEntry(indexObj, num(), "map"),
      manualEntry(nestedObj, num(), "nested"),
      manualEntry(fromWriteObj, num(), "fromWrite"),
    ]);
    expect(projection.diagnostics).toEqual([]);
    const mod = await loadGuard(projection.code);
    expect(mod.isMap({ id: 1 })).toBe(true);
    expect(mod.isMap({ id: 1, a: 2 })).toBe(true);
    expect(mod.isMap({ id: 1, a: "x" })).toBe(false);
    expect(mod.isMap({ id: "x" })).toBe(false);
    expect(mod.isMap({ a: 1 })).toBe(false);
    expect(mod.isMap(null)).toBe(false);
    expect(mod.isMap([1])).toBe(false);
    const failed = (mod.validateMap as (v: unknown) => { ok: boolean; path?: string })({
      id: 1,
      a: "x",
    });
    expect(failed.ok).toBe(false);
    expect(failed.path).toBe("args[0].a");

    expect(mod.isNested({ id: { n: 0 }, a: { n: 1 }, b: { n: 2 } })).toBe(true);
    expect(mod.isNested({ id: { n: 0 }, a: { n: "x" } })).toBe(false);
    expect(mod.isNested({ id: { n: 0 }, a: {} })).toBe(false);

    expect(mod.isFromWrite({ a: 1 })).toBe(true);
    expect(mod.isFromWrite({ a: "x" })).toBe(false);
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
    const projection = projectGuard([manualEntry(fnAbs, num(), "cb")]);
    expect(projection.diagnostics).toEqual([]);
    const mod = await loadGuard(projection.code);
    expect(mod.isCb(() => 1)).toBe(true);
    expect(mod.isCb(function named() {})).toBe(true);
    expect(mod.isCb(class C {})).toBe(true);
    expect(mod.isCb({})).toBe(false);
    expect(mod.isCb(1)).toBe(false);
    expect(mod.isCb(null)).toBe(false);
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
    const projection = projectGuard([
      manualEntry(promiseAbs, num(), "promise"),
      manualEntry(generatorAbs, num(), "gen"),
    ]);
    expect(projection.diagnostics).toEqual([]);
    const mod = await loadGuard(projection.code);
    expect(mod.isPromise(Promise.resolve(1))).toBe(true);
    expect(mod.isPromise(Promise.resolve("inner-not-validated"))).toBe(true);
    expect(mod.isPromise({ then() {} })).toBe(false);
    expect(mod.isPromise(1)).toBe(false);

    const gen = (function* () {
      yield "x";
    })();
    const asyncGen = (async function* () {
      yield 1;
    })();
    expect(mod.isGen(gen)).toBe(true);
    expect(mod.isGen(asyncGen)).toBe(true);
    expect(mod.isGen(function* () {})).toBe(false);
    expect(mod.isGen({})).toBe(false);
    expect(mod.isGen({ next() {}, return() {}, throw() {}, [Symbol.iterator]() {} })).toBe(false);
  });
});

describe("guard runtime — Abs Pred enforcement", () => {
  it("enforces supported contract predicates on args and return", async () => {
    const numeric = await projectionFor(
      `export function f(x) { return x; }`,
      contract(
        [{ name: "x", abs: entryAbs(number().gt(0), "x") }],
        entryAbs(number().ge(1), "return"),
      ),
    );
    expect(numeric.projection.diagnostics).toEqual([]);
    expect(numeric.mod.isF(1)).toBe(true);
    expect(numeric.mod.isF(0)).toBe(false);
    expect(numeric.mod.isF(-1)).toBe(false);
    expect(numeric.mod.isF(NaN)).toBe(false);
    expect(numeric.mod.isFReturn(1)).toBe(true);
    expect(numeric.mod.isFReturn(0)).toBe(false);
    expect(numeric.mod.isFReturn(NaN)).toBe(false);
    expect(numeric.mod.validateF(-1)).toMatchObject({ ok: false, path: "args[0]" });
    expect(numeric.mod.validateFReturn(0)).toMatchObject({ ok: false, path: "return" });

    const patterned = await projectionFor(
      `export function f(x) { return x; }`,
      contract(
        [{ name: "x", abs: entryAbs(string().startsWith("on").endsWith(".md"), "x") }],
        entryAbs(string().startsWith("on"), "return"),
      ),
    );
    expect(patterned.projection.diagnostics).toEqual([]);
    expect(patterned.mod.isF("on.md")).toBe(true);
    expect(patterned.mod.isF("onX")).toBe(false);
    expect(patterned.mod.isF("x.md")).toBe(false);
    expect(patterned.mod.isF(12)).toBe(false);
    expect(patterned.mod.isFReturn("on")).toBe(true);
    expect(patterned.mod.isFReturn("off")).toBe(false);

    const lengths = await projectionFor(
      `export function f(x) { return x; }`,
      contract(
        [{ name: "x", abs: entryAbs(array(number().gt(0)).min(2).max(3), "x") }],
        entryAbs(array(number().gt(0)).min(2), "return"),
      ),
    );
    expect(lengths.projection.diagnostics).toEqual([]);
    expect(lengths.mod.isF([1, 2])).toBe(true);
    expect(lengths.mod.isF([1])).toBe(false);
    expect(lengths.mod.isF([1, 2, 3, 4])).toBe(false);
    expect(lengths.mod.isF([1, "x"])).toBe(false);
    expect(lengths.mod.isF([-1, 2])).toBe(false);
    expect(lengths.mod.isFReturn([1, 2])).toBe(true);
    expect(lengths.mod.isFReturn([1])).toBe(false);
    expect(lengths.mod.isFReturn([0, 2])).toBe(false);

    const shaped = await projectionFor(
      `export function f(x) { return x; }`,
      contract(
        [{ name: "x", abs: entryAbs(shape({ a: number().gt(0), b: string().startsWith("on") }), "x") }],
        entryAbs(shape({ a: number().gt(0), b: string().startsWith("on") }), "return"),
      ),
    );
    expect(shaped.projection.diagnostics).toEqual([]);
    expect(shaped.mod.isF({ a: 1, b: "on" })).toBe(true);
    expect(shaped.mod.isF({ a: -1, b: "on" })).toBe(false);
    expect(shaped.mod.isF({ a: 1, b: "no" })).toBe(false);
    expect(shaped.mod.isF({ a: 1, b: "on", extra: true })).toBe(true);
    expect(shaped.mod.isFReturn({ a: 1, b: "on" })).toBe(true);
    expect(shaped.mod.isFReturn({ a: 0, b: "on" })).toBe(false);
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
    const projection = projectGuard([manualEntry(param, ret)]);
    expect(projection.diagnostics).toEqual([]);
    const mod = await loadGuard(projection.code);
    expect(mod.isF(11)).toBe(true);
    expect(mod.isF(0)).toBe(true);
    expect(mod.isF(5)).toBe(false);
    expect(mod.isF(NaN)).toBe(false);
    expect(mod.isF(Infinity)).toBe(false);
    expect(mod.isF("11")).toBe(false);
    expect(mod.isFReturn(0)).toBe(true);
    expect(mod.isFReturn(-0)).toBe(true);
    expect(mod.isFReturn(1)).toBe(false);

    const nanOwn = v("n");
    const retNanOwn = v("rn");
    const nanParam = abs({ k: "prim", type: "number" }, nanOwn, eq(nanOwn, lit(NaN)), "exact");
    const nanRet = abs({ k: "prim", type: "number" }, retNanOwn, ne(retNanOwn, lit(NaN)), "exact");
    const nanProjection = projectGuard([manualEntry(nanParam, nanRet, "nan")]);
    expect(nanProjection.diagnostics).toEqual([]);
    const nanMod = await loadGuard(nanProjection.code);
    expect(nanMod.isNan(NaN)).toBe(true);
    expect(nanMod.isNan(1)).toBe(false);
    expect(nanMod.isNanReturn(1)).toBe(true);
    expect(nanMod.isNanReturn(NaN)).toBe(false);
  });
});

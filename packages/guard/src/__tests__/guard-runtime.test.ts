import { describe, it, expect } from "vitest";
import {
  abs,
  constraintToEntryAbs,
  litC,
  nullable,
  num,
  number,
  shape,
  string,
  union,
  array,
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

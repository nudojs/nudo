import { describe, it, expect } from "vitest";
import {
  abs,
  andC,
  any,
  array,
  constraintToEntryAbs,
  litC,
  nullable,
  num,
  number,
  record,
  shape,
  str,
  string,
  undefAbs,
  withProvenance,
  type Abs,
} from "@nudojs/core";
import { analyzeFile } from "@nudojs/service";
import {
  dtsModuleSurface,
  projectFunctionDts,
  resolveEntrySemantics,
  type DtsContractFace,
  type EntrySemantics,
} from "@nudojs/service/emit";
import { projectGuard } from "../../guard/index.ts";
import { projectSchema } from "../../schema/index.ts";
import { projectStandard } from "../index.ts";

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
type GuardModule = Record<string, (...args: unknown[]) => unknown>;

async function loadStandard(code: string): Promise<StandardModule> {
  const url = `data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`;
  return (await import(/* @vite-ignore */ url)) as StandardModule;
}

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

function restArgsEntry(element: Abs, ret: Abs, name = "f"): EntrySemantics {
  return {
    name,
    signatureKind: "restArgs",
    params: [
      {
        name: "args",
        abs: abs({ k: "arr", element }, undefined, undefined, "exact"),
        optional: false,
        rest: true,
        route: "degraded",
      },
    ],
    returnAbs: ret,
    returnRoute: "degraded",
  };
}

function tupleHolesEntry(withRest = false): EntrySemantics {
  const tuple = abs(
    {
      k: "tuple",
      elements: [num(), undefAbs(), num()],
      holes: [1],
      ...(withRest ? { rest: num() } : {}),
    },
    undefined,
    undefined,
    "exact",
  );
  return {
    name: "f",
    signatureKind: "main",
    params: [{ name: "x", abs: tuple, optional: false, rest: false, route: "observed" }],
    returnAbs: tuple,
    returnRoute: "observed",
  };
}

type ConformanceFixture = {
  name: string;
  source?: string;
  contract?: DtsContractFace;
  /** Explicit entry for shapes only constructible from resolved semantics (e.g. restArgs). */
  entry?: EntrySemantics;
  expectedDts?: string[];
  args: Array<{ args: unknown[]; accepted: boolean }>;
  returns: Array<{ value: unknown; accepted: boolean }>;
};

const FIXTURES: readonly ConformanceFixture[] = [
  {
    name: "observed",
    source: `export function f(x) { return x; } f(1);`,
    expectedDts: ["f(x: number): number"],
    args: [
      { args: [1], accepted: true },
      { args: ["1"], accepted: false },
      { args: [undefined], accepted: false },
      { args: [], accepted: false },
    ],
    returns: [
      { value: 2, accepted: true },
      { value: "2", accepted: false },
    ],
  },
  {
    name: "contractPrecedence",
    source: `export function f(x) { return x; } f(1);`,
    contract: contract(
      [{ name: "x", abs: entryAbs(string(), "x") }],
      entryAbs(number(), "return"),
    ),
    expectedDts: ["f(x: string): number"],
    args: [
      { args: ["ok"], accepted: true },
      { args: [1], accepted: false },
    ],
    returns: [
      { value: 1, accepted: true },
      { value: "1", accepted: false },
    ],
  },
  {
    name: "contractLiteral",
    source: `export function f(x) { return x; }`,
    contract: contract(
      [{ name: "x", abs: entryAbs(litC("fast"), "x") }],
      entryAbs(number(), "return"),
    ),
    expectedDts: ['f(x: "fast"): number'],
    args: [
      { args: ["fast"], accepted: true },
      { args: ["slow"], accepted: false },
    ],
    returns: [{ value: 1, accepted: true }],
  },
  {
    name: "declaredAny",
    source: `export function f(x) { return x; }`,
    contract: contract(
      [{ name: "x", abs: entryAbs(any(), "x") }],
      entryAbs(number(), "return"),
    ),
    expectedDts: ["f(x: any): number"],
    args: [
      { args: [1], accepted: true },
      { args: ["x"], accepted: true },
      { args: [null], accepted: true },
      { args: [], accepted: false },
    ],
    returns: [{ value: 1, accepted: true }],
  },
  {
    name: "tupleVsArray",
    source: `export function f(x) { return x; } f([1, "a"]); f([1, 2]);`,
    expectedDts: ["f(x: [number, string] | number[]): [number, string] | number[]"],
    args: [
      { args: [[1, "a"]], accepted: true },
      { args: [[1, 2, 3]], accepted: true },
      { args: [[1, "a", 3]], accepted: false },
      { args: [["x", 2]], accepted: false },
    ],
    returns: [
      { value: [1, "a"], accepted: true },
      { value: [1, 2, 3], accepted: true },
      { value: [1, "a", 3], accepted: false },
    ],
  },
  {
    name: "optionalNullable",
    source: `export function f(x) { return x; }`,
    contract: contract(
      [{ name: "x", abs: entryAbs(number().optional(), "x"), optional: true }],
      entryAbs(nullable(string()), "return"),
    ),
    expectedDts: ["f(x?: number): string | null | undefined"],
    args: [
      { args: [], accepted: true },
      { args: [undefined], accepted: true },
      { args: [3], accepted: true },
      { args: ["3"], accepted: false },
      { args: [1, 2], accepted: false },
    ],
    returns: [
      { value: null, accepted: true },
      { value: undefined, accepted: true },
      { value: "ok", accepted: true },
      { value: 1, accepted: false },
    ],
  },
  {
    name: "objectOptional",
    source: `export function f(x) { return x; }`,
    contract: contract(
      [{ name: "x", abs: entryAbs(shape({ a: number(), b: string().optional() }), "x") }],
      entryAbs(shape({ a: number() }), "return"),
    ),
    expectedDts: ["f(x: { a: number; b?: string }): { a: number }"],
    args: [
      { args: [{ a: 1 }], accepted: true },
      { args: [{ a: 1, b: "x" }], accepted: true },
      { args: [{ a: 1, b: undefined }], accepted: true },
      { args: [{ a: 1, extra: true }], accepted: true },
      { args: [{ a: 1, b: 2 }], accepted: false },
      { args: [{}], accepted: false },
      { args: [null], accepted: false },
    ],
    returns: [
      { value: { a: 1 }, accepted: true },
      { value: { a: "1" }, accepted: false },
    ],
  },
  {
    name: "recordReadonly",
    source: `export function f(x) { return x; }`,
    contract: contract(
      [
        {
          name: "x",
          abs: entryAbs(
            andC(shape({ n: number().readonly() }), record(string(), number())),
            "x",
          ),
        },
      ],
      entryAbs(number(), "return"),
    ),
    expectedDts: ["f(x: { readonly n: number; [key: string]: number }): number"],
    args: [
      { args: [{ n: 1 }], accepted: true },
      { args: [{ n: 1, extra: 2 }], accepted: true },
      { args: [{ n: 1, extra: "x" }], accepted: false },
      { args: [{ n: "x" }], accepted: false },
      { args: [{}], accepted: false },
      { args: [null], accepted: false },
    ],
    returns: [{ value: 1, accepted: true }],
  },
  {
    name: "indexSignature",
    source: `export function f(x) { return x; }`,
    contract: contract(
      [
        {
          name: "x",
          abs: abs(
            { k: "obj", slots: {}, index: { key: str(), value: num() } },
            undefined,
            undefined,
            "exact",
          ),
        },
      ],
      entryAbs(number(), "return"),
    ),
    expectedDts: ["f(x: { [key: string]: number }): number"],
    args: [
      { args: [{ a: 1, b: 2 }], accepted: true },
      { args: [{}], accepted: true },
      { args: [{ a: "1" }], accepted: false },
      { args: [{ a: 1, b: "2" }], accepted: false },
      { args: [null], accepted: false },
      { args: [[1]], accepted: false },
    ],
    returns: [
      { value: 1, accepted: true },
      { value: "1", accepted: false },
    ],
  },
  {
    name: "fnContainer",
    source: `export function f(x) { return x; }`,
    contract: contract(
      [
        {
          name: "x",
          abs: abs(
            {
              k: "fn",
              params: ["x"],
              paramTypes: [num()],
              returnType: num(),
              ctor: true,
              slots: { tag: { value: num() } },
            },
            undefined,
            undefined,
            "exact",
          ),
        },
      ],
      entryAbs(number(), "return"),
    ),
    expectedDts: ["f(x: ((x: number) => number) & { tag: number }): number"],
    args: [
      { args: [() => 1], accepted: true },
      { args: [class C {}], accepted: true },
      { args: [{}], accepted: false },
      { args: [1], accepted: false },
      { args: [null], accepted: false },
    ],
    returns: [
      { value: 1, accepted: true },
      { value: "1", accepted: false },
    ],
  },
  {
    name: "promiseEff",
    source: `export function f(x) { return x; }`,
    contract: contract(
      [
        {
          name: "x",
          abs: abs({ k: "eff", eff: "promise", inner: num() }, undefined, undefined, "exact"),
        },
      ],
      entryAbs(number(), "return"),
    ),
    expectedDts: ["f(x: Promise<number>): number"],
    args: [
      { args: [Promise.resolve(1)], accepted: true },
      { args: [Promise.resolve("inner-not-validated")], accepted: true },
      { args: [{ then() {} }], accepted: false },
      { args: [1], accepted: false },
    ],
    returns: [
      { value: 1, accepted: true },
      { value: "1", accepted: false },
    ],
  },
  {
    name: "generatorEff",
    source: `export function f(x) { return x; }`,
    contract: contract(
      [
        {
          name: "x",
          abs: abs({ k: "eff", eff: "generator", inner: num() }, undefined, undefined, "exact"),
        },
      ],
      entryAbs(number(), "return"),
    ),
    expectedDts: ["f(x: Generator<number>): number"],
    args: [
      { args: [(function* () { yield "x"; })()], accepted: true },
      { args: [{}], accepted: false },
      { args: [function* () {}], accepted: false },
    ],
    returns: [
      { value: 1, accepted: true },
      { value: "1", accepted: false },
    ],
  },
  {
    name: "restArgs",
    entry: restArgsEntry(num(), num()),
    args: [
      { args: [], accepted: true },
      { args: [1, 2, 3], accepted: true },
      { args: [-1, NaN], accepted: true },
      { args: ["x"], accepted: false },
      { args: [1, "x"], accepted: false },
      { args: [[1]], accepted: false },
    ],
    returns: [
      { value: 1, accepted: true },
      { value: "1", accepted: false },
    ],
  },
  {
    name: "restArgsDeclaredAny",
    entry: restArgsEntry(withProvenance(abs({ k: "any" }, undefined, undefined, "exact"), "declared"), num()),
    args: [
      { args: [], accepted: true },
      { args: [1, "x", null, undefined], accepted: true },
    ],
    returns: [
      { value: 1, accepted: true },
      { value: "1", accepted: false },
    ],
  },
  {
    name: "tupleHoles",
    entry: tupleHolesEntry(),
    args: [
      { args: [[1, , 3]], accepted: true },
      { args: [[1, undefined, 3]], accepted: false },
      { args: [[1, 2, 3]], accepted: false },
      { args: [[1, , 3, 4]], accepted: false },
      { args: [[1, "x", 3]], accepted: false },
    ],
    returns: [
      { value: [1, , 3], accepted: true },
      { value: [1, undefined, 3], accepted: false },
      { value: [1, 2, 3], accepted: false },
    ],
  },
  {
    name: "tupleHolesRest",
    entry: tupleHolesEntry(true),
    args: [
      { args: [[1, , 3]], accepted: true },
      { args: [[1, undefined, 3]], accepted: false },
      { args: [[1, 2, 3]], accepted: false },
      { args: [[1, , 3, 4, 5]], accepted: true },
      { args: [[1, , 3, "x"]], accepted: false },
      { args: [[1, , 3, , 5]], accepted: false },
    ],
    returns: [
      { value: [1, , 3], accepted: true },
      { value: [1, , 3, 4], accepted: true },
      { value: [1, undefined, 3], accepted: false },
      { value: [1, 2, 3], accepted: false },
    ],
  },
  {
    name: "optionalPlusRest",
    source: `export function f(x, ...xs) { return xs.length; }`,
    contract: contract(
      [
        { name: "x", abs: entryAbs(number().optional(), "x"), optional: true },
        { name: "xs", abs: entryAbs(array(string()), "xs") },
      ],
      entryAbs(number(), "return"),
    ),
    expectedDts: ["f(x?: number, ...xs: string[]): number"],
    args: [
      { args: [], accepted: true },
      { args: [undefined], accepted: true },
      { args: [1], accepted: true },
      { args: [1, "a", "b"], accepted: true },
      { args: ["a"], accepted: false },
      { args: [1, 2], accepted: false },
      { args: [1, "a", 2], accepted: false },
      { args: ["a", "b"], accepted: false },
    ],
    returns: [
      { value: 1, accepted: true },
      { value: "1", accepted: false },
    ],
  },
  {
    name: "tupleHolesHoleElementIgnored",
    source: `export function f(x) { return x; }`,
    contract: contract(
      [
        {
          name: "x",
          abs: abs(
            {
              k: "tuple",
              elements: [
                num(),
                abs({ k: "unknown" }, undefined, undefined, "exact"),
                num(),
              ],
              holes: [1],
            },
            undefined,
            undefined,
            "exact",
          ),
        },
      ],
      entryAbs(number(), "return"),
    ),
    expectedDts: ["f(x: [number, undefined, number]): number"],
    args: [
      { args: [[1, , 3]], accepted: true },
      { args: [[1, undefined, 3]], accepted: false },
      { args: [[1, 2, 3]], accepted: false },
      { args: [[1, , 3, 4]], accepted: false },
    ],
    returns: [
      { value: 1, accepted: true },
      { value: "1", accepted: false },
    ],
  },
  {
    name: "tupleRestArrayElement",
    source: `export function f(x) { return x; }`,
    contract: contract(
      [
        {
          name: "x",
          abs: abs(
            {
              k: "tuple",
              elements: [str()],
              rest: abs({ k: "arr", element: num() }, undefined, undefined, "exact"),
            },
            undefined,
            undefined,
            "exact",
          ),
        },
      ],
      entryAbs(number(), "return"),
    ),
    expectedDts: ["f(x: [string, ...number[][]]): number"],
    args: [
      { args: [["a"]], accepted: true },
      { args: [["a", [1], [2, 3]]], accepted: true },
      { args: [["a", 1]], accepted: false },
      { args: [["a", [1], "x"]], accepted: false },
      { args: [[1]], accepted: false },
    ],
    returns: [
      { value: 1, accepted: true },
      { value: "1", accepted: false },
    ],
  },
  {
    name: "brandDate",
    source: `export function f(x) { return x; }`,
    contract: contract(
      [
        {
          name: "x",
          abs: abs(
            { k: "brand", name: "Date", shape: abs({ k: "obj", slots: {} }, undefined, undefined, "exact") },
            undefined,
            undefined,
            "exact",
          ),
        },
      ],
      entryAbs(number(), "return"),
    ),
    expectedDts: ["f(x: Date): number"],
    args: [
      { args: [new Date()], accepted: true },
      { args: [{}], accepted: false },
      { args: [Date.now()], accepted: false },
      { args: [null], accepted: false },
    ],
    returns: [
      { value: 1, accepted: true },
      { value: "1", accepted: false },
    ],
  },
  {
    name: "fnOverloads",
    source: `export function f(x) { return x; }`,
    contract: contract(
      [
        {
          name: "x",
          abs: abs(
            {
              k: "fn",
              params: ["x"],
              paramTypes: [abs({ k: "sum", members: [num(), str()] }, undefined, undefined, "exact")],
              returnType: abs({ k: "sum", members: [str(), num()] }, undefined, undefined, "exact"),
              overloads: [
                { paramTypes: [num()], returnType: str() },
                { paramTypes: [str()], returnType: num() },
              ],
            },
            undefined,
            undefined,
            "exact",
          ),
        },
      ],
      entryAbs(number(), "return"),
    ),
    expectedDts: [
      "f(x: { (a0: number): string; (a0: string): number }): number",
    ],
    args: [
      { args: [() => 1], accepted: true },
      { args: [class C {}], accepted: true },
      { args: [{}], accepted: false },
      { args: [1], accepted: false },
    ],
    returns: [
      { value: 1, accepted: true },
      { value: "1", accepted: false },
    ],
  },
  {
    name: "indexNumberKey",
    source: `export function f(x) { return x; }`,
    contract: contract(
      [
        {
          name: "x",
          abs: abs(
            { k: "obj", slots: {}, index: { key: num(), value: num() } },
            undefined,
            undefined,
            "exact",
          ),
        },
      ],
      entryAbs(number(), "return"),
    ),
    expectedDts: ["f(x: { [key: number]: number }): number"],
    args: [
      { args: [{ 0: 1, 2: 3 }], accepted: true },
      { args: [{}], accepted: true },
      { args: [{ a: 1, b: 2 }], accepted: true },
      { args: [{ 0: 1, a: "x" }], accepted: false },
      { args: [null], accepted: false },
      { args: [[1]], accepted: false },
    ],
    returns: [
      { value: 1, accepted: true },
      { value: "1", accepted: false },
    ],
  },
];

describe("standard conformance with dts, guard, schema and semantic decisions", () => {
  for (const fixture of FIXTURES) {
    it(fixture.name, async () => {
      let sem: EntrySemantics;
      if (fixture.entry !== undefined) {
        sem = fixture.entry;
      } else {
        if (fixture.source === undefined) throw new Error(`fixture ${fixture.name} missing source`);
        const path = `/test/standard-conformance-${fixture.name}.js`;
        const result = analyzeFile(path, fixture.source);
        const fn = result.functions.find((f) => f.name === "f");
        if (!fn) throw new Error("fixture function f not found");
        const surface = dtsModuleSurface(fixture.source);
        const dts = projectFunctionDts(fn, fixture.contract, surface).lines.join("\n");
        for (const expected of fixture.expectedDts ?? []) {
          expect(dts).toContain(expected);
        }
        sem = resolveEntrySemantics(fn, fixture.contract, surface);
      }

      const guardProjection = projectGuard([sem]);
      expect(guardProjection.diagnostics).toEqual([]);
      expect(guardProjection.entries[0]?.ok).toBe(true);
      const guardMod = await loadGuard(guardProjection.code);
      const isF = guardMod.isF as (...args: unknown[]) => boolean;
      const isFReturn = guardMod.isFReturn as (value: unknown) => boolean;

      const schemaProjection = projectSchema([sem]);
      expect(schemaProjection.diagnostics).toEqual([]);
      expect(schemaProjection.entries[0]?.ok).toBe(true);
      expect(schemaProjection.entries[0]?.ident).toBe("F");
      expect(schemaProjection.entries[0]?.args).toBe("FArgs");
      expect(schemaProjection.entries[0]?.return).toBe("FReturn");

      const standardProjection = projectStandard([sem]);
      expect(standardProjection.diagnostics).toEqual([]);
      expect(standardProjection.entries[0]?.ok).toBe(true);
      expect(standardProjection.entries[0]?.ident).toBe("F");
      expect(standardProjection.entries[0]?.args).toBe("FArgs");
      expect(standardProjection.entries[0]?.return).toBe("FReturn");
      const standardMod = await loadStandard(standardProjection.code);
      const argsSchema = standardMod.FArgs;
      const returnSchema = standardMod.FReturn;
      if (!argsSchema || !returnSchema) throw new Error("generated standard schemas missing");
      expect(argsSchema["~standard"].version).toBe(1);
      expect(argsSchema["~standard"].vendor).toBe("nudo");
      expect(returnSchema["~standard"].version).toBe(1);

      for (const sample of fixture.args) {
        const label = `${fixture.name} args ${JSON.stringify(sample.args)}`;
        const guardAccepted = isF(...sample.args);
        const standardResult = argsSchema["~standard"].validate(sample.args);
        const standardAccepted = !("issues" in standardResult);
        expect(guardAccepted, label).toBe(sample.accepted);
        expect(standardAccepted, label).toBe(sample.accepted);
        expect(standardAccepted, label).toBe(guardAccepted);
        if ("issues" in standardResult) {
          expect(standardResult.issues.length, label).toBeGreaterThan(0);
        } else {
          expect(standardResult.value, label).toEqual(sample.args);
        }
      }
      for (const sample of fixture.returns) {
        const label = `${fixture.name} return ${JSON.stringify(sample.value)}`;
        const guardAccepted = isFReturn(sample.value);
        const standardResult = returnSchema["~standard"].validate(sample.value);
        const standardAccepted = !("issues" in standardResult);
        expect(guardAccepted, label).toBe(sample.accepted);
        expect(standardAccepted, label).toBe(sample.accepted);
        expect(standardAccepted, label).toBe(guardAccepted);
        if ("issues" in standardResult) {
          expect(standardResult.issues.length, label).toBeGreaterThan(0);
        } else {
          expect(standardResult.value, label).toEqual(sample.value);
        }
      }
    });
  }
});

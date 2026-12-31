/**
 * P1 first-slice contract shapes: tuple / brand / eff.
 *
 * Pins builder construction + validation, Abs mapping, predicate-channel
 * fail-closed behavior, traversals (binders/refs/format/conjunction),
 * postcondition checks, and sidecar/effectiveContract/check entry behavior.
 */
import { describe, it, expect, beforeEach } from "vitest";
import {
  any, bind, boolean, isNudoConstraint, number, ref, string,
} from "../contract/constraint-core.ts";
import { brand, andC, eff, shape, tuple } from "../contract/constraint-builders.ts";
import {
  collectBinders, collectUnboundRefs, constraintAdmitsNullish,
} from "../contract/constraint-binders.ts";
import {
  constraintToEntryAbs, instantiateConstraint, instantiateOnTerm,
} from "../contract/constraint-instantiate.ts";
import { CONSTRAINT_BUILDERS, CONSTRAINT_BUILDER_NAMES } from "../contract/constraint-surface.ts";
import { formatConstraint } from "../contract/contract.ts";
import { literalMeetsConstraint } from "../domain-membership.ts";
import { assertImplies } from "../postcondition.ts";
import { abs, numLit, strLit } from "../abs.ts";
import { predToString } from "../pred.ts";
import { v } from "../term.ts";
import { checkSource, pTrue, resetCheckSourceMemo } from "../index.ts";
import { effectiveContract, takeContractDiags } from "../contract/contract.ts";
import { resetEngineCaches } from "./eval-helpers.ts";
import { makeFiles } from "./nudo-constraints.ts";

function tupleAbs(elements: ReturnType<typeof numLit>[], holes?: number[]) {
  return abs(
    { k: "tuple", elements, ...(holes ? { holes } : {}) },
    undefined,
    undefined,
    "exact",
  );
}

beforeEach(() => {
  resetEngineCaches();
  resetCheckSourceMemo();
  takeContractDiags();
});

describe("tuple/brand/eff builders", () => {
  it("normalizes inputs and strips builder methods from nested constraints", () => {
    const t = tuple([number(), "hi", null], {
      rest: boolean(),
      holes: [1],
    });
    expect(isNudoConstraint(t)).toBe(true);
    expect(t.tuple?.elements).toHaveLength(3);
    expect(t.tuple?.elements[0]?.prim).toBe("number");
    expect(t.tuple?.elements[1]?.prim).toBe("string");
    expect(t.tuple?.elements[2]?.prim).toBeUndefined();
    expect(t.tuple?.elements[2]?.preds[0]?.op).toBe("eq");
    expect((t.tuple?.elements[0] as { gt?: unknown } | undefined)?.gt).toBeUndefined();
    expect(t.tuple?.rest?.prim).toBe("boolean");
    expect(t.tuple?.holes).toEqual([1]);

    const b = brand("Date", shape({ time: number() }));
    expect(isNudoConstraint(b)).toBe(true);
    expect(b.brand?.name).toBe("Date");
    expect(b.brand?.shape.fields?.time?.constraint.prim).toBe("number");

    const e = eff("promise", string());
    expect(isNudoConstraint(e)).toBe(true);
    expect(e.eff?.kind).toBe("promise");
    expect(e.eff?.inner.prim).toBe("string");
  });

  it("registers sidecar injection names", () => {
    expect(CONSTRAINT_BUILDERS.tuple).toBe(tuple);
    expect(CONSTRAINT_BUILDERS.brand).toBe(brand);
    expect(CONSTRAINT_BUILDERS.eff).toBe(eff);
    expect(CONSTRAINT_BUILDER_NAMES).toEqual(
      expect.arrayContaining(["tuple", "brand", "eff"]),
    );
  });

  it("rejects malformed tuple/brand/eff arguments and holes", () => {
    expect(() => tuple(42 as never)).toThrow(/tuple/);
    expect(() => tuple([number()], 42 as never)).toThrow(/tuple/);
    expect(() => tuple([number()], { holes: "0" as never })).toThrow(/holes/);
    expect(() => tuple([number()], { holes: [-1] })).toThrow(/hole/);
    expect(() => tuple([number()], { holes: [1] })).toThrow(/outside/);
    expect(() => tuple([number(), string()], { holes: [0.5] })).toThrow(/integer/);
    expect(() => tuple([number(), string()], { holes: [0, 0] })).toThrow(/sorted unique/);
    expect(() => tuple([number(), string()], { holes: [1, 0] })).toThrow(/sorted unique/);

    expect(() => brand("", number())).toThrow(/brand/);
    expect(() => brand(42 as never, number())).toThrow(/brand/);
    expect(() => brand("X", undefined)).toThrow(/brand/);

    expect(() => eff("other" as never, number())).toThrow(/eff/);
    expect(() => eff("promise", undefined)).toThrow(/eff/);
  });
});

describe("Abs mapping and entry enforcement", () => {
  it("maps tuple/brand/eff to the single Abs shape IR", () => {
    const t = constraintToEntryAbs(
      tuple([number(), string()], { rest: boolean(), holes: [1] }),
      "p",
    );
    expect(t.shape.k).toBe("tuple");
    if (t.shape.k === "tuple") {
      expect(t.shape.elements).toHaveLength(2);
      expect(t.shape.elements[0]!.shape).toEqual({ k: "prim", type: "number" });
      expect(t.shape.elements[1]!.shape).toEqual({ k: "prim", type: "string" });
      expect(t.shape.rest?.shape).toEqual({ k: "prim", type: "boolean" });
      expect(t.shape.holes).toEqual([1]);
    }
    expect(t.conf).toBe("path");
    expect(t.term).toEqual(v("p"));

    const b = constraintToEntryAbs(brand("Date", shape({ time: number() })), "d");
    expect(b.shape.k).toBe("brand");
    if (b.shape.k === "brand") {
      expect(b.shape.name).toBe("Date");
      expect(b.shape.shape.shape.k).toBe("obj");
    }

    const e = constraintToEntryAbs(eff("promise", number()), "q");
    expect(e.shape.k).toBe("eff");
    if (e.shape.k === "eff") {
      expect(e.shape.eff).toBe("promise");
      expect(e.shape.inner.shape).toEqual({ k: "prim", type: "number" });
    }
  });

  it("enforces new shapes at entry via constraintToEntryAbs shape mapping", () => {
    const face = constraintToEntryAbs(
      tuple([number(), string()], { rest: boolean() }),
      "p",
    );
    expect(face.shape.k).toBe("tuple");
    if (face.shape.k === "tuple") {
      expect(face.shape.elements.map((e) => e.shape)).toEqual([
        { k: "prim", type: "number" },
        { k: "prim", type: "string" },
      ]);
      expect(face.shape.rest?.shape).toEqual({ k: "prim", type: "boolean" });
    }

    const brandFace = constraintToEntryAbs(brand("Box", shape({ n: number() })), "b");
    expect(brandFace.shape.k).toBe("brand");
    if (brandFace.shape.k === "brand") {
      expect(brandFace.shape.name).toBe("Box");
      expect(brandFace.shape.shape.shape.k).toBe("obj");
    }

    const effFace = constraintToEntryAbs(eff("promise", number()), "p");
    expect(effFace.shape.k).toBe("eff");
    if (effFace.shape.k === "eff") {
      expect(effFace.shape.eff).toBe("promise");
      expect(effFace.shape.inner.shape).toEqual({ k: "prim", type: "number" });
    }
  });

  it("brands optional state as an undefined arm at entry", () => {
    const opt = constraintToEntryAbs(brand("X", shape({})).optional(), "b");
    expect(opt.shape.k).toBe("sum");
    expect(constraintAdmitsNullish(brand("X", shape({})).optional())).toBe(true);
    expect(constraintAdmitsNullish(brand("X", shape({})))).toBe(false);
    expect(constraintAdmitsNullish(tuple([number()]))).toBe(false);
    expect(constraintAdmitsNullish(eff("promise", number()))).toBe(false);
  });
});

describe("predicate channel", () => {
  it("emits a sound fixed-tuple length + element predicate", () => {
    const p = instantiateConstraint(tuple([number(), string()]), "x");
    expect(p.op).toBe("and");
    const text = predToString(p);
    expect(text).toContain("length(x)");
    expect(text).toContain("number");
    expect(text).toContain("string");

    const p2 = instantiateOnTerm(tuple([number()]), v("y"));
    expect(p2.op).toBe("and");
    expect(predToString(p2)).toContain("length(y)");
  });

  it("fails closed for rest/holes/brand/eff and nested unsupported elements", () => {
    expect(instantiateConstraint(tuple([number()], { rest: boolean() }), "x").op).toBe("false");
    expect(instantiateConstraint(tuple([number(), string()], { holes: [1] }), "x").op).toBe("false");
    expect(instantiateConstraint(brand("X", shape({})), "x").op).toBe("false");
    expect(instantiateConstraint(eff("promise", number()), "x").op).toBe("false");
    expect(instantiateConstraint(tuple([brand("X", shape({}))]), "x").op).toBe("false");
    expect(instantiateOnTerm(tuple([number()], { rest: boolean() }), v("x")).op).toBe("false");

    const optBrand = instantiateConstraint(brand("X", shape({})).optional(), "x");
    expect(optBrand.op).not.toBe("true");
    expect(predToString(optBrand)).toContain("undefined");
  });

  it("keeps domain membership conservative for new shapes", () => {
    expect(literalMeetsConstraint(1, tuple([number()]))).toBe(false);
    expect(literalMeetsConstraint("Date", brand("Date", shape({})))).toBe(false);
    expect(literalMeetsConstraint(1, eff("promise", number()))).toBe(false);
  });
});

describe("traversals, conjunction and formatting", () => {
  it("collects binders and unbound refs inside tuple/brand/eff", () => {
    const withBinders = shape({
      a: tuple([bind("T", number()), ref("U")]),
      u: bind("U", string()),
      b: brand("Box", eff("promise", ref("T"))),
    });
    const binders = collectBinders(withBinders);
    expect([...binders.keys()].sort()).toEqual(["T", "U"]);
    expect(collectUnboundRefs(withBinders)).toEqual([]);

    const unbound = shape({
      a: tuple([ref("missing")]),
      b: brand("Box", eff("generator", ref("alsoMissing"))),
    });
    expect(collectUnboundRefs(unbound).sort()).toEqual(["alsoMissing", "missing"]);
  });

  it("conjoins same-layout new shapes and rejects structural conflicts", () => {
    const mergedTuple = andC(tuple([number()]), tuple([number().gt(0)]));
    expect(formatConstraint(mergedTuple)).toBe("tuple([number().gt(0)])");
    expect(() => andC(tuple([number()]), tuple([number(), string()]))).toThrow();

    const mergedBrand = andC(
      brand("Box", shape({ a: number() })),
      brand("Box", shape({ b: string() })),
    );
    expect(mergedBrand.brand?.name).toBe("Box");
    expect(Object.keys(mergedBrand.brand?.shape.fields ?? {}).sort()).toEqual(["a", "b"]);
    expect(() => andC(brand("A", any()), brand("B", any()))).toThrow();

    const mergedEff = andC(eff("promise", number()), eff("promise", number().gt(0)));
    expect(formatConstraint(mergedEff)).toBe('eff("promise", number().gt(0))');
    expect(() => andC(eff("promise", number()), eff("generator", number()))).toThrow();
  });

  it("formats builders as rebuildable calls", () => {
    expect(formatConstraint(tuple([number(), string()]))).toBe(
      "tuple([number(), string()])",
    );
    expect(formatConstraint(tuple([number()], { rest: boolean(), holes: [0] }))).toBe(
      'tuple([number()], { rest: boolean(), holes: [0] })',
    );
    expect(formatConstraint(brand("Date", shape({ t: number().gt(0) })))).toBe(
      'brand("Date", shape({ t: number().gt(0) }))',
    );
    expect(formatConstraint(eff("promise", number()))).toBe(
      'eff("promise", number())',
    );
    expect(formatConstraint(tuple([number()]).optional())).toBe(
      "tuple([number()]).optional()",
    );
  });
});

describe("postcondition checks for new shapes", () => {
  it("proves/refutes fixed tuples, holes and rest tails", () => {
    expect(
      assertImplies(tupleAbs([numLit(1), strLit("a")]), tuple([number(), string()])).status,
    ).toBe("proved");
    expect(
      assertImplies(tupleAbs([numLit(1), numLit(2)]), tuple([number(), string()])).status,
    ).toBe("disproved");
    expect(
      assertImplies(tupleAbs([numLit(1)], [0]), tuple([number()], { holes: [0] })).status,
    ).toBe("proved");
    expect(
      assertImplies(tupleAbs([numLit(1)]), tuple([number()], { holes: [0] })).status,
    ).toBe("disproved");
    expect(
      assertImplies(
        tupleAbs([numLit(1), numLit(2)]),
        tuple([number()], { rest: number() }),
      ).status,
    ).toBe("proved");
    expect(
      assertImplies(
        tupleAbs([numLit(1), strLit("a")]),
        tuple([number()], { rest: number() }),
      ).status,
    ).toBe("disproved");
    expect(assertImplies(numLit(1), tuple([number()])).status).toBe("disproved");
  });

  it("checks brands nominally with inner shape and fails closed on unknown identity", () => {
    const innerObj = abs({ k: "obj", slots: {} }, undefined, undefined, "exact");
    const date = abs(
      { k: "brand", name: "Date", shape: innerObj },
      undefined,
      undefined,
      "exact",
    );
    expect(assertImplies(date, brand("Date", shape({}))).status).toBe("proved");
    expect(assertImplies(numLit(1), brand("Date", shape({}))).status).toBe("disproved");
    const other = abs(
      { k: "brand", name: "Other", shape: innerObj },
      undefined,
      undefined,
      "exact",
    );
    expect(assertImplies(other, brand("Date", shape({}))).status).toBe("unprovable");
  });

  it("checks eff containers and inner values", () => {
    const p = abs(
      { k: "eff", eff: "promise", inner: numLit(1) },
      undefined,
      undefined,
      "exact",
    );
    expect(assertImplies(p, eff("promise", number())).status).toBe("proved");
    expect(assertImplies(p, eff("generator", number())).status).toBe("disproved");
    expect(assertImplies(p, eff("promise", string())).status).toBe("disproved");
    expect(assertImplies(numLit(1), eff("promise", number())).status).toBe("disproved");
  });
});

describe("sidecar/effectiveContract/check behavior", () => {
  const SIDECAR = `import { fn, tuple, number, string, brand, eff, shape } from "@nudojs/core";
export const f = fn(
  {
    p: tuple([number(), string()]),
    d: brand("Date", shape({})),
    q: eff("promise", number()),
  },
  tuple([number(), string()]),
);
`;

  it("exposes the new shapes through effectiveContract", () => {
    const src = `export function f(p, d, q) { return p; }`;
    const { loadModule } = makeFiles({ "/t/src.nudo.js": SIDECAR });
    const effC = effectiveContract(src, "f", { loadModule, fromFile: "/t/src.js" });
    expect(effC?.source).toBe("handwritten");
    expect(effC?.params[0]?.constraint.tuple?.elements).toHaveLength(2);
    expect(effC?.params[1]?.constraint.brand?.name).toBe("Date");
    expect(effC?.params[2]?.constraint.eff?.kind).toBe("promise");
    expect(effC?.returns?.constraint.tuple?.elements).toHaveLength(2);
  });

  it("enforces tuple/brand/eff at literal call sites (not only signatures/postconditions)", () => {
    const { loadModule } = makeFiles({ "/t/src.nudo.js": SIDECAR });
    const src = [
      `export function f(p, d, q) { return [1, "a"]; }`,
      `f([1, "a"], new Date(0), Promise.resolve(1));`,
      `f([1, 2], new Date(0), Promise.resolve(1));`,
      `f([1, "a"], {}, Promise.resolve(1));`,
      `f([1, "a"], new Date(0), 1);`,
    ].join("\n");
    const report = checkSource("/t/calls.js", src, pTrue, {
      loadModule,
      fromFile: "/t/src.js",
    });
    const violations = report.issues.filter(
      (i) => i.code === "nudo:constraint-violated",
    );
    expect(violations.map((i) => i.line)).toEqual([3, 4, 5]);
    expect(violations.every((i) => i.fn === "f")).toBe(true);
  });

  it("uses constraintToEntryAbs in check signatures and postcondition enforcement", () => {
    const { loadModule } = makeFiles({ "/t/src.nudo.js": SIDECAR });
    const ok = checkSource(
      "/t/src.js",
      `export function f(p, d, q) { return p; }`,
      pTrue,
      { loadModule, fromFile: "/t/src.js" },
    );
    const sig = ok.signatures.find((s) => s.name === "f");
    expect(sig?.paramTypes?.[0]).toBe("[number, string]");
    expect(sig?.paramTypes?.[1]).toBe("Date");
    expect(sig?.paramTypes?.[2]).toBe("promise<number>");

    const bad = checkSource(
      "/t/bad.js",
      `export function f(p, d, q) { return 42; }`,
      pTrue,
      { loadModule, fromFile: "/t/src.js" },
    );
    expect(
      bad.issues.some((i) => i.code === "nudo:constraint-violated"),
    ).toBe(true);
  });
});

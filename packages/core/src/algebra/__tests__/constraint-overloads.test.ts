/**
 * P1.2.2 function contract layout: optional/rest parameter arity and
 * declaration-order overload sets. Pins builder validation, canonical union
 * face, Abs lowering (optionalParams + FnOverload[]), dispatch fallback and
 * formatting/traversal.
 */
import { describe, it, expect } from "vitest";
import { number, string, bind, ref, type NudoConstraint } from "../contract/constraint-core.ts";
import {
  andC, array, fn, overloads, throwConstraintToKinds,
} from "../contract/constraint-builders.ts";
import { collectBinders, collectUnboundRefs } from "../contract/constraint-binders.ts";
import { constraintToEntryAbs } from "../contract/constraint-instantiate.ts";
import { CONSTRAINT_BUILDERS, CONSTRAINT_BUILDER_NAMES } from "../contract/constraint-surface.ts";
import { formatConstraint } from "../contract/contract.ts";
import { numLit, strLit, type Abs } from "../abs.ts";
import { instantiateReturn } from "../hof.ts";

function fnShape(a: Abs) {
  if (a.shape.k !== "fn") throw new Error("expected fn Abs");
  return a.shape;
}

describe("fn optional/rest layout validation", () => {
  it("accepts trailing optional params and a final rest param", () => {
    const c = fn({ x: number().optional(), y: string().optional() });
    expect(Object.keys((c as unknown as NudoConstraint).fn!.params)).toEqual([
      "x",
      "y",
    ]);
    const rest = fn({ x: number().optional(), "...rest": array(string()) });
    expect(Object.keys((rest as unknown as NudoConstraint).fn!.params)).toEqual([
      "x",
      "...rest",
    ]);
  });

  it("rejects required after optional, non-last rest, non-array rest and optional rest", () => {
    expect(() => fn({ x: number().optional(), y: string() })).toThrow(/optional/);
    expect(() =>
      fn({ "...rest": array(number()), x: number() }),
    ).toThrow(/rest/);
    expect(() => fn({ "...rest": number() })).toThrow(/array/);
    expect(() => fn({ "...rest": array(number()).optional() })).toThrow(/optional/);
    expect(() => fn({ "...rest": array(number()), "...more": array(string()) })).toThrow(/rest/);
    expect(() => fn({ "...": array(number()) })).toThrow(/rest/);
  });
});

describe("overloads builder", () => {
  it("is registered as a public builder", () => {
    expect(CONSTRAINT_BUILDERS.overloads).toBe(overloads);
    expect(CONSTRAINT_BUILDER_NAMES).toContain("overloads");
  });

  it("canonical face unions params/returns/throws while retaining arms in order", () => {
    const c = overloads(
      fn({ x: number() }, number(), { throws: "TypeError" }),
      fn({ x: string() }, string(), { throws: "RangeError" }),
    );
    const plain = c as unknown as NudoConstraint;
    expect(plain.fn!.overloads).toHaveLength(2);
    expect(plain.fn!.overloads![0]!.params.x!.prim).toBe("number");
    expect(plain.fn!.overloads![1]!.params.x!.prim).toBe("string");
    expect(plain.fn!.params.x!.members).toHaveLength(2);
    expect(plain.fn!.returns!.members).toHaveLength(2);
    expect(throwConstraintToKinds(plain.fn!.throws)).toEqual(
      expect.arrayContaining(["TypeError", "RangeError"]),
    );
    expect(formatConstraint(plain)).toContain("overloads(fn(");
  });

  it("rejects empty arms, bare constraints, nested overloads and escape markers", () => {
    expect(() => overloads()).toThrow(/overloads/);
    expect(() => overloads(number() as never)).toThrow(/fn/);
    const nested = overloads(
      fn({ x: number() }, number()),
      fn({ x: string() }, string()),
    ) as unknown as NudoConstraint;
    expect(() => overloads(nested)).toThrow(/nested/);
    expect(() =>
      overloads(fn({ x: number() }, number(), { skip: true }), fn({ x: string() }, string())),
    ).toThrow(/escape/);
  });

  it("rejects mismatched parameter names, arity, optionality and rest markers", () => {
    expect(() =>
      overloads(
        fn({ x: number() }, number()),
        fn({ y: number() }, number()),
      ),
    ).toThrow(/parameter/);
    expect(() =>
      overloads(
        fn({ x: number() }, number()),
        fn({ x: number(), y: string() }, number()),
      ),
    ).toThrow(/arity/);
    expect(() =>
      overloads(
        fn({ x: number() }, number()),
        fn({ x: number().optional() }, number()),
      ),
    ).toThrow(/optional/);
    expect(() =>
      overloads(
        fn({ x: number() }, number()),
        fn({ x: number(), "...rest": array(string()) }, number()),
      ),
    ).toThrow(/arity|parameter/);
  });

  it("rejects mixed return presence across arms", () => {
    expect(() =>
      overloads(fn({ x: number() }, number()), fn({ x: string() })),
    ).toThrow(/return/);
  });

  it("and() fails closed on overload sets", () => {
    const o = overloads(
      fn({ x: number() }, number()),
      fn({ x: string() }, string()),
    );
    expect(() => andC(o, fn({ x: number() }, number()))).toThrow(/overloads/);
  });
});

describe("Abs lowering and dispatch", () => {
  it("lowers optional/rest layout to optionalParams and array rest type", () => {
    const f = fn({
      x: number().optional(),
      y: string().optional(),
      "...rest": array(number()),
    });
    const absFn = constraintToEntryAbs(f, "f");
    const shape = fnShape(absFn);
    expect(shape.params).toEqual(["x", "y", "...rest"]);
    expect(shape.optionalParams).toEqual([true, true, true]);
    expect(shape.paramTypes![0]!.shape.k).toBe("prim");
    expect(shape.paramTypes![2]!.shape.k).toBe("arr");
    if (shape.paramTypes![2]!.shape.k === "arr") {
      expect(shape.paramTypes![2]!.shape.element.shape.k).toBe("prim");
    }
  });

  it("lowers overload sets to both canonical union face and FnOverload[]", () => {
    const c = overloads(
      fn({ x: number() }, number()),
      fn({ x: string() }, string()),
    );
    const shape = fnShape(constraintToEntryAbs(c, "convert"));
    expect(shape.params).toEqual(["x"]);
    expect(shape.paramTypes![0]!.shape.k).toBe("sum");
    expect(shape.returnType!.shape.k).toBe("sum");
    expect(shape.overloads).toHaveLength(2);
    expect(shape.overloads![0]!.paramTypes[0]!.shape.k).toBe("prim");
    expect(shape.overloads![1]!.paramTypes[0]!.shape.k).toBe("prim");
  });

  it("dispatches unique optional arm and falls back to union on ambiguity", () => {
    const c = overloads(
      fn({ x: number(), y: string().optional() }, number()),
      fn({ x: string(), y: string().optional() }, string()),
    );
    const absFn = constraintToEntryAbs(c, "convert");
    expect(instantiateReturn(absFn, [numLit(1)]).shape.k).toBe("prim");
    expect(instantiateReturn(absFn, [strLit("a")]).shape.k).toBe("prim");
    expect(instantiateReturn(absFn, [numLit(1), strLit("ok")]).shape.k).toBe("prim");
    expect(instantiateReturn(absFn, [numLit(1), numLit(2)]).shape.k).toBe("sum");
  });

  it("dispatches unique rest arm and falls back when rest element mismatches", () => {
    const c = overloads(
      fn({ x: number(), "...rest": array(string()) }, number()),
      fn({ x: string(), "...rest": array(number()) }, string()),
    );
    const absFn = constraintToEntryAbs(c, "collect");
    expect(instantiateReturn(absFn, [numLit(1)]).shape.k).toBe("prim");
    expect(
      instantiateReturn(absFn, [numLit(1), strLit("a"), strLit("b")]).shape.k,
    ).toBe("prim");
    expect(
      instantiateReturn(absFn, [strLit("s"), numLit(1), numLit(2)]).shape.k,
    ).toBe("prim");
    expect(
      instantiateReturn(absFn, [numLit(1), numLit(2)]).shape.k,
    ).toBe("sum");
  });

  it("walks overload arms in collectBinders/collectUnboundRefs", () => {
    const c = overloads(
      fn({ x: bind("T", number()) }, ref("T")),
      fn({ x: bind("T", number()) }, string()),
    );
    const binder = c as unknown as NudoConstraint;
    expect(collectBinders(binder).has("T")).toBe(true);
    expect(collectUnboundRefs(binder)).toEqual([]);
    const bad = overloads(
      fn({ x: number() }, ref("Missing")),
      fn({ x: string() }, string()),
    ) as unknown as NudoConstraint;
    expect(collectUnboundRefs(bad)).toContain("Missing");
  });

  it("canonical union face stays distinct when arms distribute differently", () => {
    const a = constraintToEntryAbs(
      overloads(fn({ x: number() }, number()), fn({ x: number() }, number())),
      "f",
    );
    const b = constraintToEntryAbs(
      overloads(fn({ x: number() }, string()), fn({ x: string() }, number())),
      "f",
    );
    const shapeA = fnShape(a);
    const shapeB = fnShape(b);
    expect(shapeA.paramTypes![0]!.shape.k).toBe("prim");
    expect(shapeB.paramTypes![0]!.shape.k).toBe("sum");
  });
});

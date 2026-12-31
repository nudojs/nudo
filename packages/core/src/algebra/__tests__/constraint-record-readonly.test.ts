/**
 * P1.2.1 contract shapes: record()/index signatures and readonly field modifier.
 *
 * Pins builder validation, Abs mapping, literal call-site/postcondition
 * enforcement, traversals and formatting.
 */
import { describe, it, expect, beforeEach } from "vitest";
import {
  any, bind, boolean, isNudoConstraint, number, ref, string,
} from "../contract/constraint-core.ts";
import { andC, array, fn, record, shape, tuple, union } from "../contract/constraint-builders.ts";
import {
  collectBinders, collectUnboundRefs, constraintAdmitsNullish,
} from "../contract/constraint-binders.ts";
import { constraintToEntryAbs, instantiateConstraint } from "../contract/constraint-instantiate.ts";
import {
  CONSTRAINT_BUILDERS, CONSTRAINT_BUILDER_NAMES, CONSTRAINT_CHAIN_METHOD_NAMES,
} from "../contract/constraint-surface.ts";
import { formatConstraint } from "../contract/contract.ts";
import { literalMeetsConstraint } from "../domain-membership.ts";
import { assertImplies } from "../postcondition.ts";
import { abs, numLit, strLit } from "../abs.ts";
import { checkSource, pTrue, resetCheckSourceMemo } from "../index.ts";
import { resetEngineCaches } from "./eval-helpers.ts";
import { makeFiles } from "./nudo-constraints.ts";

beforeEach(() => {
  resetEngineCaches();
  resetCheckSourceMemo();
});

describe("record/readonly builders", () => {
  it("builds string/number index signatures and finite literal keys", () => {
    const str = record(string(), number());
    expect(isNudoConstraint(str)).toBe(true);
    expect(str.index?.key.prim).toBe("string");
    expect(str.index?.value.prim).toBe("number");
    expect((str as { fields?: unknown }).fields).toBeUndefined();

    const num = record(number(), string());
    expect(num.index?.key.prim).toBe("number");
    expect(num.index?.value.prim).toBe("string");

    const finite = record(union("a", 1), number());
    expect(finite.index).toBeUndefined();
    expect(Object.keys(finite.fields ?? {}).sort()).toEqual(["1", "a"]);
    expect(finite.fields?.a?.constraint.prim).toBe("number");
    expect(finite.fields?.["1"]?.constraint.prim).toBe("number");

    expect(CONSTRAINT_BUILDERS.record).toBe(record);
    expect(CONSTRAINT_BUILDER_NAMES).toContain("record");
    expect(CONSTRAINT_CHAIN_METHOD_NAMES).toContain("readonly");
  });

  it("moves readonly onto shape fields and rejects malformed key/value forms", () => {
    const s = shape({ id: number().readonly(), name: string() });
    expect(s.fields?.id?.readonly).toBe(true);
    expect(s.fields?.id?.constraint.prim).toBe("number");
    expect(s.fields?.name?.readonly).toBeUndefined();
    expect(formatConstraint(s)).toBe("shape({ id: number().readonly(), name: string() })");

    expect(() => record(any(), number())).toThrow(/record/);
    expect(() => record(boolean(), number())).toThrow(/record/);
    expect(() => record(union("a", "b"), number().optional())).not.toThrow();
    expect(() => record(string(), number().optional())).toThrow(/optional/);
    expect(() => record(union(1, "1"), number())).toThrow(/collide/);
    expect(() => record(union("a", "a"), number())).not.toThrow();
    expect(() => record(undefined as never, number())).toThrow(/record/);
    expect(() => record(string(), undefined as never)).toThrow(/record/);

    // readonly is field-only; other structural positions must fail closed.
    expect(() => shape({ a: tuple([number().readonly()]) })).toThrow(/readonly/);
    expect(() => shape({ a: array(number().readonly()) })).toThrow(/readonly/);
    expect(() => shape({ a: number().readonly().readonly() })).not.toThrow();
    expect(() => record(string(), number().readonly())).toThrow(/readonly/);
    expect(() => {
      constraintToEntryAbs(number().readonly(), "x");
    }).toThrow(/readonly/);
  });

  it("merges shape+record and rejects key conflicts/readonly disagreement", () => {
    const merged = andC(shape({ id: string() }), record(string(), number()));
    expect(Object.keys(merged.fields ?? {})).toEqual(["id"]);
    expect(merged.index?.key.prim).toBe("string");
    expect(merged.index?.value.prim).toBe("number");

    const same = andC(record(string(), number()), record(string(), number().gt(0)));
    expect(same.index?.value.preds.length).toBe(1);

    expect(() => andC(record(string(), number()), record(number(), number()))).toThrow(
      /same bare primitive key/,
    );
    expect(() => andC(union(number(), string()), shape({ a: number() }))).toThrow(
      /union × non-scalar/,
    );
    expect(() => andC(record(string(), number()), union(number(), string()))).toThrow(
      /union × non-scalar/,
    );
    expect(() =>
      andC(shape({ a: number().readonly() }), shape({ a: number() })),
    ).toThrow(/readonly/);
    expect(() => andC(number().readonly(), number().gt(0))).toThrow(/readonly/);
    expect(() => andC(record(string(), number()), shape({ a: number().readonly() }))).not.toThrow();
  });

  it("formats record/shape composition", () => {
    expect(formatConstraint(record(string(), number()))).toBe(
      "record(string(), number())",
    );
    expect(formatConstraint(record(number(), string()))).toBe(
      "record(number(), string())",
    );
    expect(
      formatConstraint(andC(shape({ id: string().readonly() }), record(string(), number()))),
    ).toBe("and(shape({ id: string().readonly() }), record(string(), number()))");
  });
});

describe("record lowering and proof", () => {
  it("maps record to obj.index and readonly to slot.readonly", () => {
    const c = andC(
      shape({ id: string().readonly(), opt: number().optional() }),
      record(string(), number().gt(0)),
    );
    const a = constraintToEntryAbs(c, "x");
    expect(a.shape.k).toBe("obj");
    if (a.shape.k === "obj") {
      expect(a.shape.slots.id?.readonly).toBe(true);
      expect(a.shape.slots.opt?.optional).toBe(true);
      expect(a.shape.index?.key.shape).toEqual({ k: "prim", type: "string" });
      expect(a.shape.index?.value.shape).toEqual({ k: "prim", type: "number" });
      expect(a.shape.index?.value.pred?.op).toBe("gt");
    }
  });

  it("proves literal objects against record and rejects wrong index values", () => {
    const target = record(string(), number());
    const good = abs(
      { k: "obj", slots: { a: { value: numLit(1) } } },
      undefined,
      undefined,
      "exact",
    );
    const bad = abs(
      { k: "obj", slots: { a: { value: strLit("x") } } },
      undefined,
      undefined,
      "exact",
    );
    expect(assertImplies(good, target).status).toBe("proved");
    expect(assertImplies(bad, target).status).toBe("disproved");
    expect(assertImplies(numLit(1), target).status).toBe("disproved");
    expect(assertImplies(good, andC(shape({ a: number() }), target)).status).toBe("proved");
    expect(assertImplies(good, andC(shape({ a: string() }), target)).status).toBe("disproved");
  });

  it("keeps conservative literal-domain membership and traversals", () => {
    expect(literalMeetsConstraint(1, record(string(), number()))).toBe(false);
    expect(instantiateConstraint(record(string(), number()), "x").op).toBe("true");
    expect(constraintAdmitsNullish(record(string(), number()))).toBe(false);
    expect(constraintAdmitsNullish(record(string(), number()).optional())).toBe(true);

    const t = shape({ a: record(string(), ref("V")), v: bind("V", number()) });
    expect([...collectBinders(t).keys()]).toEqual(["V"]);
    expect(collectUnboundRefs(t)).toEqual([]);
    expect(collectUnboundRefs(shape({ a: record(string(), ref("missing")) }))).toEqual([
      "missing",
    ]);
  });
});

describe("record literal call-site enforcement", () => {
  const SIDECAR = `import { fn, record, string, number } from "@nudojs/core";
export const f = fn({ x: record(string(), number()) }, number());
`;

  it("checks index values on literal object arguments", () => {
    const { loadModule } = makeFiles({ "/t/src.nudo.js": SIDECAR });
    const src = [
      `export function f(x) { return 1; }`,
      `f({ a: 1, b: 2 });`,
      `f({ a: 1, b: "bad" });`,
      `f({ a: 1, b: 2, c: true });`,
      `f(null);`,
    ].join("\n");
    const report = checkSource("/t/calls.js", src, pTrue, {
      loadModule,
      fromFile: "/t/src.js",
    });
    const violations = report.issues.filter(
      (i) => i.code === "nudo:constraint-violated",
    );
    expect(violations.map((i) => i.line)).toEqual([3, 4, 5]);
  });

  it("enforces record alongside shape fields", () => {
    const { loadModule } = makeFiles({
      "/t/src2.nudo.js": `import { fn, and, record, shape, string, number } from "@nudojs/core";
export const g = fn({ x: and(shape({ n: number() }), record(string(), number())) }, number());
`,
    });
    const src = [
      `export function g(x) { return 1; }`,
      `g({ n: 1, a: 2 });`,
      `g({ n: "bad", a: 2 });`,
      `g({ n: 1, a: "bad" });`,
    ].join("\n");
    const report = checkSource("/t/calls2.js", src, pTrue, {
      loadModule,
      fromFile: "/t/src2.js",
    });
    const violations = report.issues.filter(
      (i) => i.code === "nudo:constraint-violated",
    );
    expect(violations.map((i) => i.line)).toEqual([3, 4]);
  });
});

describe("P1.2.7 readonly arrays/tuples", () => {
  it("array()/tuple() roots carry readonly into Abs; other positional readonly still fails closed", () => {
    const arr = constraintToEntryAbs(array(number()).readonly(), "xs");
    expect(arr.shape).toMatchObject({ k: "arr", readonly: true });
    const tup = constraintToEntryAbs(tuple([string()]).readonly(), "t");
    expect(tup.shape).toMatchObject({ k: "tuple", readonly: true });
    // Nested readonly array as element is allowed and preserved.
    const nested = constraintToEntryAbs(array(array(number()).readonly()), "m");
    expect(nested.shape.k).toBe("arr");
    if (nested.shape.k === "arr") {
      expect(nested.shape.element.shape).toMatchObject({ k: "arr", readonly: true });
    }
    // Conjunction requires readonly agreement.
    const both = andC(array(number()).readonly(), array(number()).readonly());
    expect(constraintToEntryAbs(both, "xs").shape).toMatchObject({ k: "arr", readonly: true });
    expect(() => andC(array(number()).readonly(), array(number()))).toThrow(/readonly/);
    // Non-field, non-container readonly is still rejected.
    expect(() => fn({ x: number().readonly() }, number())).toThrow(/readonly/);
    expect(() => constraintToEntryAbs(number().readonly(), "x")).toThrow(/readonly/);
    // Plain array/tuple stay without the flag.
    expect(constraintToEntryAbs(array(number()), "xs").shape).not.toHaveProperty("readonly");
  });

  it("check reports nudo:readonly-write on readonly arrays, tuples and fields (and not on plain ones)", () => {
    const { loadModule } = makeFiles({
      "/t/ro.nudo.js": `import { fn, array, number, shape, tuple, string } from "@nudojs/core";
export const grow = fn({ xs: array(number()).readonly() }, array(number()));
export const setField = fn({ user: shape({ id: number().readonly() }) }, number());
export const put = fn({ t: tuple([string()]).readonly(), extra: string() }, tuple([string()]).readonly());
export const ok = fn({ xs: array(number()) }, array(number()));
`,
    });
    const src = [
      `export function grow(xs) {`,
      `  xs.push(1);`,
      `  xs[0] = 2;`,
      `  delete xs[1];`,
      `  return xs;`,
      `}`,
      `export function setField(user) {`,
      `  user.id = 2;`,
      `  return user.id;`,
      `}`,
      `export function put(t, extra) {`,
      `  t[0] = extra;`,
      `  t.push(extra);`,
      `  return t;`,
      `}`,
      `export function ok(xs) {`,
      `  xs.push(1);`,
      `  return xs;`,
      `}`,
    ].join("\n");
    const report = checkSource("/t/ro.js", src, pTrue, { loadModule, fromFile: "/t/ro.js" });
    const writes = report.issues.filter((i) => i.code === "nudo:readonly-write");
    expect(writes.every((i) => i.severity === "error")).toBe(true);
    expect(writes.filter((i) => i.fn === "grow").map((i) => i.message)).toEqual(
      expect.arrayContaining([
        "Cannot call mutating method 'push' on a readonly array or tuple",
        "Cannot write or delete readonly '0'",
        "Cannot write or delete readonly '1'",
      ]),
    );
    expect(writes.filter((i) => i.fn === "setField").map((i) => i.message)).toEqual([
      "Cannot write or delete readonly 'id'",
    ]);
    expect(writes.filter((i) => i.fn === "put").map((i) => i.message).sort()).toEqual([
      "Cannot call mutating method 'push' on a readonly array or tuple",
      "Cannot write or delete readonly '0'",
    ]);
    expect(writes.filter((i) => i.fn === "ok")).toEqual([]);
  });
});

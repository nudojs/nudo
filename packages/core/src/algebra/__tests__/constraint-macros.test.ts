/**
 * P1.2.3 structural macros (keySet / indexed / mapped / template / when) and
 * binder/ref hardening: duplicate-binder ambiguity, union branch coverage,
 * ref .at() projection, load-time fail-closed diagnostics.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { any, bind, boolean, litC, number, ref, string } from "../contract/constraint-core.ts";
import { andC, lazy, record, shape, union } from "../contract/constraint-builders.ts";
import {
  TEMPLATE_EXPANSION_CAP, indexed, keySet, mapped, template,
} from "../contract/constraint-macros.ts";
import {
  analyzeConstraintBinders, collectBinders, resolveRefChain,
} from "../contract/constraint-binders.ts";
import { constraintToEntryAbs, instantiateConstraint } from "../contract/constraint-instantiate.ts";
import {
  CONSTRAINT_BUILDERS, CONSTRAINT_BUILDER_NAMES, when,
} from "../contract/constraint-surface.ts";
import { formatConstraint } from "../contract/contract.ts";
import { formatShape } from "../format/format.ts";
import { checkSource, pTrue } from "../index.ts";
import { resetEngineCaches } from "./eval-helpers.ts";
import { makeFiles } from "./nudo-constraints.ts";

beforeEach(() => {
  resetEngineCaches();
});

function runCheck(source: string, sidecar: string) {
  const { loadModule } = makeFiles({
    "/t/f.js": source,
    "/t/f.nudo.js": sidecar,
  });
  return checkSource("/t/f.js", source, pTrue, {
    loadModule,
    fromFile: "/t/f.js",
    entryThrows: "off",
  });
}

describe("structural macro registry", () => {
  it("registers all macros as sidecar builders and exports the template cap", () => {
    for (const [name, fn] of Object.entries({
      keySet,
      indexed,
      mapped,
      template,
      when,
    })) {
      expect(CONSTRAINT_BUILDERS[name]).toBe(fn);
      expect(CONSTRAINT_BUILDER_NAMES).toContain(name);
    }
    expect(TEMPLATE_EXPANSION_CAP).toBe(256);
  });
});

describe("keySet()", () => {
  it("returns the union of finite field keys including optional fields", () => {
    expect(
      formatConstraint(keySet(shape({ id: string(), tag: number().optional() }))),
    ).toBe('union(lit("id"), lit("tag"))');
  });

  it("returns index key primitives and unions them with declared fields", () => {
    expect(formatConstraint(keySet(record(string(), number())))).toBe("string()");
    expect(formatConstraint(keySet(record(number(), string())))).toBe("number()");
    expect(
      formatConstraint(keySet(andC(shape({ a: number() }), record(string(), number())))),
    ).toBe('union(lit("a"), string())');
  });

  it("expands finite literal records through the ordinary shape path", () => {
    expect(
      formatConstraint(keySet(record(union(litC("a"), litC("b")), number()))),
    ).toBe('union(lit("a"), lit("b"))');
  });

  it("fails closed on non-shapes, empty shapes, unions, ref/lazy and prototype keys", () => {
    expect(() => keySet(shape({}))).toThrow(/keySet.*empty/);
    expect(() => keySet(number())).toThrow(/keySet.*primitive/);
    expect(() => keySet(any())).toThrow(/keySet/);
    expect(() => keySet(ref("T"))).toThrow(/keySet.*ref/);
    expect(() => keySet(lazy(() => shape({ a: number() })))).toThrow(/keySet.*lazy/);
    expect(() =>
      keySet(union(shape({ a: number() }), shape({ b: string() }))),
    ).toThrow(/keySet.*union/);
    expect(() => keySet(shape({ toString: number() }))).toThrow(/prototype/);
    expect(() => keySet(shape({ ["__proto__"]: number() }))).toThrow(/prototype/);
    expect(() =>
      shape({ [Symbol.iterator]: number() } as never),
    ).toThrow(/symbol/);
  });
});

describe("indexed()", () => {
  it("selects a field, unions multiple finite keys, and adds undefined for optional fields", () => {
    const src = shape({ a: number(), b: string(), tag: number().optional() });
    expect(formatConstraint(indexed(src, "a"))).toBe("number()");
    expect(formatConstraint(indexed(src, union(litC("a"), litC("b"))))).toBe(
      "union(number(), string())",
    );
    expect(formatConstraint(indexed(src, "tag"))).toBe(
      "union(number(), lit(undefined))",
    );
    expect(formatConstraint(indexed(src, litC("a")))).toBe("number()");
  });

  it("returns index values only for the exact matching index key primitive", () => {
    expect(formatConstraint(indexed(record(string(), number()), string()))).toBe(
      "number()",
    );
    expect(formatConstraint(indexed(record(number(), boolean()), number()))).toBe(
      "boolean()",
    );
    expect(() => indexed(record(string(), number()), number())).toThrow(
      /does not match the index signature key/,
    );
    expect(() => indexed(shape({ a: number() }), string())).toThrow(
      /requires a matching index signature/,
    );
  });

  it("fails closed on missing keys, unbounded keys, non-objects, ref/lazy", () => {
    expect(() => indexed(shape({ a: number() }), "b")).toThrow(/missing closed key/);
    expect(() => indexed(shape({ a: number() }), union(string(), number()))).toThrow(
      /key union members must be string\/number literals/,
    );
    expect(() => indexed(number(), "a")).toThrow(/indexed/);
    expect(() => indexed(union(shape({ a: number() }), shape({ b: string() })), "a")).toThrow(
      /union/,
    );
    expect(() => indexed(shape({ a: number() }), ref("K"))).toThrow(/ref/);
    expect(() => indexed(shape({ a: lazy(() => number()) }), "a")).toThrow(/lazy/);
  });
});

describe("mapped()", () => {
  it("renames, drops, and adjusts optional/readonly modifiers", () => {
    expect(
      formatConstraint(
        mapped(shape({ a: number(), b: string() }), (k, f) => ({
          key: k.toUpperCase(),
          constraint: f.constraint,
        })),
      ),
    ).toBe("shape({ A: number(), B: string() })");

    expect(
      formatConstraint(
        mapped(shape({ a: number(), b: string() }), (k, f) =>
          k === "b" ? { key: null, constraint: f.constraint } : { constraint: f.constraint },
        ),
      ),
    ).toBe("shape({ a: number() })");

    expect(
      formatConstraint(
        mapped(shape({ a: number() }), (_k, f) => ({
          constraint: f.constraint,
          readonly: true,
        })),
      ),
    ).toContain("readonly()");

    expect(
      formatConstraint(
        mapped(shape({ a: number().optional() }), (_k, f) => ({
          constraint: f.constraint,
          optional: false,
        })),
      ),
    ).toContain("a: number()");
  });

  it("maps index signature value constraints and preserves record form", () => {
    expect(
      formatConstraint(
        mapped(record(string(), number()), (_k, f) => ({ constraint: string() })),
      ),
    ).toBe("record(string(), string())");
    expect(
      formatConstraint(
        mapped(record(number(), number()), (k, f) => ({
          constraint: `${k}` === "number" ? boolean() : f.constraint,
        })),
      ),
    ).toBe("record(number(), boolean())");
  });

  it("fails closed on duplicate rename, bad results, ref/lazy, and index modifier misuse", () => {
    expect(() =>
      mapped(shape({ a: number(), b: string() }), (_k, f) => ({
        key: "same",
        constraint: f.constraint,
      })),
    ).toThrow(/duplicate mapped key/);
    expect(() => mapped(shape({ a: number() }), number() as never)).toThrow(
      /mapper must be a function/,
    );
    expect(() => mapped(number(), (_k, f) => ({ constraint: f.constraint }))).toThrow(/mapped/);
    expect(() =>
      mapped(shape({ a: number() }), () => ({}) as never),
    ).toThrow(/must have a constraint/);
    expect(() =>
      mapped(shape({ a: ref("T") }), (_k, f) => ({ constraint: f.constraint })),
    ).toThrow(/ref/);
    expect(() =>
      mapped(record(string(), number()), (_k, f) => ({
        constraint: f.constraint,
        optional: true,
      })),
    ).toThrow(/index signature mapped value cannot be optional/);
    expect(() =>
      mapped(record(string(), number()), (_k, f) => ({
        constraint: f.constraint,
        readonly: true,
      })),
    ).toThrow(/readonly index signatures/);
  });
});

describe("template()", () => {
  it("expands a Cartesian product with coercion and deduplication", () => {
    expect(formatConstraint(template(["on", union("Click", "Hover")]))).toBe(
      'union(lit("onClick"), lit("onHover"))',
    );
    expect(formatConstraint(template(["abc"]))).toBe('lit("abc")');
    expect(formatConstraint(template([1, union(true, "x"), 2n]))).toBe(
      'union(lit("1true2"), lit("1x2"))',
    );
    expect(formatConstraint(template([union("a", "a"), "b"]))).toBe('lit("ab")');
  });

  it("enforces non-empty finite literals and the 256 expansion cap", () => {
    expect(() => template([])).toThrow(/non-empty array/);
    expect(() => template("abc" as never)).toThrow(/non-empty array/);
    expect(() => template([string()])).toThrow(/finite literal set/);
    expect(() => template([litC(null)])).toThrow(/non-literal value/);
    expect(() => template([undefined])).toThrow(/non-literal value/);
    expect(() =>
      template([union("a", "b"), union("c", "d")], { max: 3 }),
    ).toThrow(/TEMPLATE_EXPANSION_CAP/);
    const big = Array.from({ length: 9 }, () => union("a", "b"));
    expect(() => template(big)).toThrow(/TEMPLATE_EXPANSION_CAP \(256\)/);
    expect(() => template(["a"], { bogus: true })).toThrow(/unsupported option/);
    expect(() => template(["a"], { max: 0 })).toThrow(/max/);
  });
});

describe("when()", () => {
  it("distributes over target union and picks yes/no per statically decided member", () => {
    expect(
      formatConstraint(
        when(union(string(), number()), string(), string(), number()),
      ),
    ).toBe("union(string(), number())");
    expect(formatConstraint(when(number(), string(), litC("y"), litC("n")))).toBe(
      'lit("n")',
    );
    expect(formatConstraint(when(litC("a"), string(), litC("y"), litC("n")))).toBe(
      'lit("y")',
    );
    expect(formatConstraint(when(litC("a"), litC("b"), litC("y"), litC("n")))).toBe(
      'lit("n")',
    );
    expect(
      formatConstraint(
        when(
          shape({ kind: litC("a") }),
          shape({ kind: litC("b") }),
          litC("y"),
          litC("n"),
        ),
      ),
    ).toBe('lit("n")');
    expect(
      formatConstraint(
        when(
          shape({ kind: litC("a") }),
          shape({ kind: string() }),
          litC("y"),
          litC("n"),
        ),
      ),
    ).toBe('lit("y")');
  });

  it("deduplicates identical branch results", () => {
    expect(
      formatConstraint(
        when(union(string(), number()), union(string(), number()), litC("y"), litC("n")),
      ),
    ).toBe('lit("y")');
  });

  it("throws explicit conditional-not-decidable on partial overlap/unknown domains", () => {
    expect(() =>
      when(number(), number().gt(0), litC("y"), litC("n")),
    ).toThrow(/conditional not statically decidable/);
    expect(() => when(number(), any(), litC("y"), litC("n"))).toThrow(
      /conditional not statically decidable/,
    );
    expect(() =>
      when(ref("T"), number(), litC("y"), litC("n")),
    ).toThrow(/ref/);
    expect(() =>
      when(lazy(() => number()), number(), litC("y"), litC("n")),
    ).toThrow(/lazy/);
    expect(() =>
      (when as (...args: unknown[]) => unknown)(number(), number(), litC("y")),
    ).toThrow(/exactly 4 arguments/);
  });
});

describe("binder/ref hardening", () => {
  it("rejects conflicting duplicate binders, allows structurally equal duplicates", () => {
    const conflict = shape({
      a: bind("T", number()),
      b: bind("T", string()),
    });
    const analysis = analyzeConstraintBinders(conflict);
    expect(analysis.issues).toHaveLength(1);
    expect(analysis.issues[0]).toMatch(/ambiguous binder "T"/);
    expect(() => collectBinders(conflict)).toThrow(/ambiguous binder "T"/);

    const equal = shape({
      a: bind("T", number()),
      b: bind("T", number()),
    });
    expect(analyzeConstraintBinders(equal).issues).toEqual([]);
    expect(collectBinders(equal).get("T")).toBeDefined();
  });

  it("requires every union branch to bind the same infer binder", () => {
    const missing = shape({
      v: union(shape({ a: bind("T", number()) }), shape({ b: number() })),
    });
    const analysis = analyzeConstraintBinders(missing);
    expect(analysis.issues.some((i) => /union branches must all declare/.test(i))).toBe(true);

    const ok = shape({
      v: union(
        shape({ a: bind("T", number()) }),
        shape({ b: bind("T", number()) }),
      ),
    });
    expect(analyzeConstraintBinders(ok).issues).toEqual([]);
  });

  it("projects ref().at() field domain and preserves optionality/errors", () => {
    const table = new Map([["a", shape({ id: number() })]]);
    const projected = ref("a").at("id");
    const abs = constraintToEntryAbs(projected, "ret", 32, table);
    expect(abs.shape.k).toBe("prim");
    expect(instantiateConstraint(projected, "y", 32, table)).toEqual({
      op: "typeof",
      t: { op: "var", id: "y" },
      type: "number",
    });
    expect(formatShape(constraintToEntryAbs(projected, "ret", 32, table))).toBe(
      "number",
    );
    const optTable = new Map([["a", shape({ id: number().optional() })]]);
    expect(formatShape(constraintToEntryAbs(projected, "ret", 32, optTable))).toContain(
      "undefined",
    );
    expect(() =>
      constraintToEntryAbs(ref("a").at("missing"), "ret", 32, table),
    ).toThrow(/no field 'missing'/);
    expect(() => resolveRefChain(ref("a"), table)).not.toThrow();
  });

  it("reports cycles, missing fields, and union branch ambiguity as load errors", () => {
    const src = "export function f(x, y) { return x; }";
    const conflict = runCheck(
      src,
      `import { fn, bind, number, string } from "@nudojs/core";\nexport const f = fn({ x: bind("T", number()), y: bind("T", string()) }, number());\n`,
    );
    expect(
      conflict.issues.some(
        (i) => i.code === "nudo:contract-load" && /ambiguous binder/.test(i.message),
      ),
    ).toBe(true);

    const equal = runCheck(
      src,
      `import { fn, bind, number } from "@nudojs/core";\nexport const f = fn({ x: bind("T", number()), y: bind("T", number()) }, number());\n`,
    );
    expect(equal.issues.some((i) => i.code === "nudo:contract-load")).toBe(false);

    const cycle = runCheck(
      src,
      `import { fn, bind, ref, number } from "@nudojs/core";\nexport const f = fn({ x: bind("T", ref("T")) }, number());\n`,
    );
    expect(
      cycle.issues.some(
        (i) => i.code === "nudo:contract-load" && /cycle|too deep/.test(i.message),
      ),
    ).toBe(true);

    const missingField = runCheck(
      src,
      `import { fn, bind, ref, shape, number } from "@nudojs/core";\nexport const f = fn({ x: bind("a", shape({ id: number() })) }, ref("a").at("nope"));\n`,
    );
    expect(
      missingField.issues.some(
        (i) => i.code === "nudo:contract-load" && /no field 'nope'/.test(i.message),
      ),
    ).toBe(true);
  });

  it("enforces expanded macros and ref().at() through sidecar contracts", () => {
    const keySource = `export function f(key) { return 1; }\nexport const a = f("id");\nexport const b = f("nope");\n`;
    const keySide = `import { fn, keySet, shape, number, string } from "@nudojs/core";\nexport const f = fn({ key: keySet(shape({ id: string(), tag: number() })) }, number());\n`;
    const keyRes = runCheck(keySource, keySide);
    expect(
      keyRes.issues.some(
        (i) => i.code === "nudo:constraint-violated" && /f\[key\]/.test(i.message),
      ),
    ).toBe(true);

    const atSource = `export function f(obj) { return "bad"; }\n`;
    const atSide = `import { fn, bind, ref, shape, number } from "@nudojs/core";\nexport const f = fn({ obj: bind("a", shape({ id: number() })) }, ref("a").at("id"));\n`;
    const atRes = runCheck(atSource, atSide);
    expect(
      atRes.issues.some(
        (i) => i.code === "nudo:constraint-violated" && /return/.test(i.message),
      ),
    ).toBe(true);
  });
});

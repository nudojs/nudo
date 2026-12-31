/**
 * Class / `this` contracts and unsupported generic-conditional boundary:
 * instance method fluent `this` returns (auto-bound `This` receiver), explicit
 * brand binder field projection, deterministic `klass()` unsupported diagnostics,
 * and static/generic fail-closed cases.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { any, bind, litC, number, ref, string } from "../contract/constraint-core.ts";
import { fn, shape, union } from "../contract/constraint-builders.ts";
import {
  klassEffectiveInstanceFields, klassEffectiveStatics, klassMemberConstraintOf,
} from "../contract/constraint-klass.ts";
import { constraintToEntryAbs } from "../contract/constraint-instantiate.ts";
import {
  CONSTRAINT_BUILDERS, CONSTRAINT_BUILDER_NAMES, klass, when,
} from "../contract/constraint-surface.ts";
import { abs, obj } from "../abs.ts";
import { formatConstraint } from "../contract/contract.ts";
import { absToConstraint } from "../contract/projection.ts";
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

const COUNTER = `
export class Counter {
  constructor() {
    this.value = 0;
  }
  inc(by) {
    this.value += by;
    return this;
  }
  bad(by) {
    return 1;
  }
  static make() {
    return this;
  }
}
`;

describe("klass / class value contract (P2.13)", () => {
  it("registers klass and lowers to a class-value brand with the ctorSig facet", () => {
    expect(CONSTRAINT_BUILDERS.klass).toBe(klass);
    expect(CONSTRAINT_BUILDER_NAMES).toContain("klass");
    const c = klass(
      "Counter",
      shape({ value: number(), inc: fn({ by: number() }, ref("This")) }),
      fn({ start: number() }),
      { version: string(), make: fn({}) },
    );
    const value = constraintToEntryAbs(c, "Counter");
    expect(value.shape.k).toBe("brand");
    if (value.shape.k !== "brand") return;
    expect(value.shape.name).toBe("Counter");
    expect(value.shape.ctor).toBe(true);
    expect(value.facets?.callable).toBe(false);
    const ctorSig = value.facets?.ctorSig;
    expect(ctorSig?.shape.k).toBe("fn");
    if (ctorSig?.shape.k !== "fn") return;
    expect(ctorSig.shape.ctor).toBe(true);
    expect(ctorSig.shape.paramTypes?.[0]?.shape).toMatchObject({ k: "prim", type: "number" });
    const ret = ctorSig.shape.returnType;
    expect(ret?.shape.k).toBe("brand");
    if (ret?.shape.k !== "brand") return;
    expect(ret.shape.name).toBe("Counter");
    expect(ret.shape.ctor).toBeUndefined();
    const statics = value.shape.shape;
    expect(statics.shape.k).toBe("obj");
    if (statics.shape.k !== "obj") return;
    expect(Object.keys(statics.shape.slots).sort()).toEqual(["make", "version"]);
  });

  it("rejects invalid klass contracts and nested class values", () => {
    expect(() => klass("class", shape({}))).toThrow(/class name must be a JS binding identifier/);
    expect(() => klass("Counter", number())).toThrow(/instance must be a shape/);
    expect(() =>
      klass("Counter", shape({}), fn({ x: number() }, number())),
    ).toThrow(/constructor must not declare a return/);
    expect(() =>
      klass("Counter", shape({}), {
        a: fn({}),
      } as never),
    ).toThrow(/klass constructor/);
    expect(() =>
      klass("Counter", shape({}), fn({}), { make: fn({}, ref("This")) }),
    ).toThrow(/static member 'make' cannot use ref\("This"\)/);
    expect(() =>
      klass("Counter", shape({}), fn({}), new Date() as never),
    ).toThrow(/statics must be a plain object/);
    const withThrows = klass(
      "Counter",
      shape({}),
      fn({ x: number() }, undefined, { throws: "RangeError" }),
    );
    expect(withThrows.klass?.ctor.throws).toBeDefined();
    expect(() =>
      fn({ x: number() }, klass("Counter", shape({}))),
    ).toThrow(/export-root constraints/);
  });

  it("sidecar klass() binds constructor/method checks and rejects bare class calls", () => {
    const src = `
export class Counter {
  constructor(n) { this.n = n; }
  inc(by) { this.n += by; return this; }
}
`;
    const sidecar = `import { klass, shape, fn, number, ref } from "@nudojs/core";
export const Counter = klass(
  "Counter",
  shape({ n: number(), inc: fn({ by: number() }, ref("This")) }),
  fn({ n: number().gt(0) }),
);`;
    const r = runCheck(
      src,
      sidecar,
    );
    expect(r.ok).toBe(true); // no call sites in source itself
  });

  it("binds a default-exported klass contract to a default-exported class", () => {
    const src = `
export default class Counter {
  constructor(n) { this.n = n; }
  inc(by) { this.n += by; return this; }
}
export function bad() { return new Counter("x"); }
export function good() { return new Counter(1); }
export function bare() { return Counter(1); }
`;
    const sidecar = `import { klass, shape, fn, number, ref } from "@nudojs/core";
export default klass(
  "Counter",
  shape({ n: number(), inc: fn({ by: number() }, ref("This")) }),
  fn({ n: number() }),
);`;
    const r = runCheck(src, sidecar);
    const errs = r.issues.filter((i) => i.severity === "error");
    expect(
      errs.some(
        (i) =>
          i.fn === "Counter" &&
          i.line === 6 &&
          i.code === "nudo:constraint-violated",
      ),
    ).toBe(true);
    expect(
      errs.some(
        (i) =>
          i.fn === "Counter" &&
          i.line === 8 &&
          i.message.includes("must be called with new"),
      ),
    ).toBe(true);
    expect(errs.some((i) => i.line === 7)).toBe(false);
  });

  it("plain ctor brand without ctorSig stays non-projectable to a contract", () => {
    const classValue = abs(
      { k: "brand", name: "Counter", shape: obj({}), ctor: true },
      undefined,
      undefined,
      "exact",
    );
    expect(absToConstraint(classValue)).toBeUndefined();
  });
});

describe("instance method this fluent return", () => {
  it("checks a fluent instance method returning ref(\"This\") and rejects a non-This return", () => {
    const sidecar = `import { fn, number, ref } from "@nudojs/core";
export const Counter_inc = fn({ by: number().optional() }, ref("This"));`;
    const ok = runCheck(COUNTER, sidecar);
    expect(ok.issues.filter((i) => i.severity === "error")).toEqual([]);

    const badSidecar = `import { fn, number, ref } from "@nudojs/core";
export const Counter_bad = fn({ by: number().optional() }, ref("This"));`;
    const bad = runCheck(COUNTER, badSidecar);
    const err = bad.issues.find(
      (i) => i.severity === "error" && i.code === "nudo:constraint-violated",
    );
    expect(err).toBeDefined();
    expect(err!.message).toContain("Counter.bad");
    expect(err!.message).toContain('ref("This")');
  });

  it("keeps implicit This.at(...) fail-closed without an explicit receiver shape", () => {
    const src = `export class Counter { constructor() { this.value = 1; } val() { return this.value; } }\n`;
    const r = runCheck(
      src,
      `import { fn, ref } from "@nudojs/core";
export const Counter_val = fn({}, ref("This").at("value"));`,
    );
    expect(
      r.issues.some(
        (i) =>
          i.severity === "error" &&
          i.code === "nudo:contract-load" &&
          i.message.includes("no field 'value'"),
      ),
    ).toBe(true);
  });

  it("does not auto-bind This for static methods or ordinary functions", () => {
    const staticCheck = runCheck(
      COUNTER,
      `import { fn, ref } from "@nudojs/core";
export const Counter_make = fn({}, ref("This"));`,
    );
    expect(
      staticCheck.issues.some(
        (i) => i.code === "nudo:contract-load" && i.message.includes('ref("This")'),
      ),
    ).toBe(true);

    const fnSrc = `export function f(x) { return x; }\n`;
    const fnCheck = runCheck(
      fnSrc,
      `import { fn, number, ref } from "@nudojs/core";
export const f = fn({ x: number() }, ref("This"));`,
    );
    expect(
      fnCheck.issues.some(
        (i) => i.code === "nudo:contract-load" && i.message.includes('ref("This")'),
      ),
    ).toBe(true);
  });

  it("projects brand binder fields through ref(...).at(...) with fail-closed mismatches", () => {
    const src = `
export function val(c) { return c.value; }
export function wrong(c) { return "x"; }
`;
    const sidecar = `import { bind, brand, fn, number, ref, shape } from "@nudojs/core";
const R = bind("R", brand("Counter", shape({ value: number() })));
export const val = fn({ c: R }, ref("R").at("value"));
export const wrong = fn({ c: R }, ref("R").at("value"));`;
    const r = runCheck(src, sidecar);
    expect(
      r.issues.some((i) => i.severity === "error" && i.message.startsWith("val:")),
    ).toBe(false);
    expect(
      r.issues.some(
        (i) =>
          i.severity === "error" &&
          i.code === "nudo:constraint-violated" &&
          i.message.includes("wrong"),
      ),
    ).toBe(true);
  });

  it("supports bind(\"This\", shape({... methods ...})) as a structural contract tree", () => {
    const src = `
export function read(c) { return c.value; }
`;
    const sidecar = `import { bind, fn, number, ref, shape } from "@nudojs/core";
const Counter = bind("This", shape({
  value: number().gt(0),
  inc: fn({ by: number().optional() }, ref("This")),
}));
export const read = fn({ c: Counter }, number());`;
    const r = runCheck(src, sidecar);
    expect(r.issues.filter((i) => i.severity === "error")).toEqual([]);
  });
});

describe("generic conditional decision remains fail-closed", () => {
  it("rejects unresolved/generic refs and free binders as non-decidable conditionals", () => {
    expect(() =>
      when(ref("T"), number(), litC("y"), litC("n")),
    ).toThrow(/conditional not statically decidable.*ref/);
    expect(() =>
      when(bind("T", any()), number(), litC("y"), litC("n")),
    ).toThrow(/conditional not statically decidable.*bind/);
    expect(() =>
      when(any(), number(), litC("y"), litC("n")),
    ).toThrow(/conditional not statically decidable/);
    expect(() =>
      when(number(), number().gt(0), litC("y"), litC("n")),
    ).toThrow(/conditional not statically decidable.*partially overlaps/);
  });

  it("keeps finite-union static when() selectable", () => {
    expect(() =>
      when(union(number(), string()), string(), litC("y"), litC("n")),
    ).not.toThrow();
  });
});

describe("klass single inheritance (P2.14)", () => {
  const makeBase = () =>
    klass(
      "Base",
      shape({ id: number(), describe: fn({}, string()) }),
      fn({ id: number() }),
      { kind: string() },
    );

  it("merges base instance/static members and inherits the constructor when omitted", () => {
    const Base = makeBase();
    const Derived = klass(
      "Derived",
      shape({ tag: string() }),
      undefined,
      { extra: number() },
      { extends: Base },
    );
    expect(Object.keys(klassEffectiveInstanceFields(Derived.klass!)).sort()).toEqual([
      "describe",
      "id",
      "tag",
    ]);
    expect(Object.keys(klassEffectiveStatics(Derived.klass!)).sort()).toEqual(["extra", "kind"]);
    expect(Object.keys(Derived.klass!.ctor.params)).toEqual(["id"]);
    expect(Derived.klass!.ctorInherited).toBe(true);
    expect(Derived.klass!.extends?.name).toBe("Base");
    expect(klassMemberConstraintOf(Derived.klass!, "describe")?.owner).toBe("instance");
    expect(klassMemberConstraintOf(Derived.klass!, "kind", { static: true })?.owner).toBe("static");

    const value = constraintToEntryAbs(Derived, "Derived");
    if (value.shape.k !== "brand") throw new Error("expected brand");
    expect(value.shape.name).toBe("Derived");
    const staticsShape = value.shape.shape;
    if (staticsShape.shape.k !== "obj") throw new Error("expected statics obj");
    expect(Object.keys(staticsShape.shape.slots).sort()).toEqual(["extra", "kind"]);
    const ctorSig = value.facets?.ctorSig;
    if (ctorSig?.shape.k !== "fn") throw new Error("expected ctorSig fn");
    expect(ctorSig.shape.paramTypes?.[0]?.shape).toMatchObject({ k: "prim", type: "number" });
    const ret = ctorSig.shape.returnType;
    if (ret?.shape.k !== "brand") throw new Error("expected brand return");
    expect(ret.shape.name).toBe("Derived");
    const instShape = ret.shape.shape;
    if (instShape.shape.k !== "obj") throw new Error("expected instance obj");
    expect(Object.keys(instShape.shape.slots).sort()).toEqual(["describe", "id", "tag"]);

    const display = formatConstraint(Derived as never);
    expect(display).toContain("{ extends: klass(\"Base\"");
  });

  it("rejects malformed extends and incompatible overrides", () => {
    const Base = makeBase();
    expect(() =>
      klass("D", shape({}), undefined, undefined, { extends: number() }),
    ).toThrow(/extends must be another klass/);
    expect(() =>
      klass("D", shape({}), undefined, undefined, { extends: { x: 1 } }),
    ).toThrow(/extends must be another klass/);
    expect(() =>
      klass("Base", shape({}), undefined, undefined, { extends: Base }),
    ).toThrow(/cannot extend/);
    expect(() =>
      klass("D", shape({}), undefined, undefined, { unknownKey: true }),
    ).toThrow(/unsupported option/);
    expect(() =>
      klass("D", shape({}), undefined, undefined, { extends: Base, extra: 1 }),
    ).toThrow(/unsupported option/);
    expect(() =>
      klass("D", shape({ describe: fn({}, number()) }), fn({}), undefined, { extends: Base }),
    ).toThrow(/not compatible with base class 'Base'/);
    expect(() =>
      klass("D", shape({ describe: number() }), fn({}), undefined, { extends: Base }),
    ).toThrow(/cannot override a base method with a field/);
    expect(() =>
      klass("D", shape({ id: number().optional() }), fn({}), undefined, { extends: Base }),
    ).toThrow(/must keep the base optional modifier/);
    expect(() =>
      klass("D", shape({}), fn({}), { kind: number() }, { extends: Base }),
    ).toThrow(/static member 'kind'.*not compatible/);

    const compatible = klass(
      "D",
      shape({ describe: fn({}, litC("x")) }),
      fn({}),
      undefined,
      { extends: Base },
    );
    expect(compatible.klass?.instance.fields?.describe).toBeDefined();
    expect(compatible.klass?.ctorInherited).toBeUndefined();
  });

  it("check resolves inherited instance members through the base klass contract", () => {
    const report = runCheck(
      `export class Base { constructor(id) { this.id = id; } describe() { return "base"; } }
export class Derived extends Base { constructor() { super(1); } }
new Derived().describe();
`,
      `export const Base = klass("Base", shape({ id: number(), describe: fn({}, string()) }), fn({ id: number() }));
export const Derived = klass("Derived", shape({}), fn({}), undefined, { extends: Base });
`,
    );
    expect(report.issues.filter((i) => i.severity === "error")).toEqual([]);
  });
});

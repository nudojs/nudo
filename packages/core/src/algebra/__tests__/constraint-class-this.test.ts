/**
 * Class / `this` contracts and unsupported generic-conditional boundary:
 * instance method fluent `this` returns (auto-bound `This` receiver), explicit
 * brand binder field projection, deterministic `klass()` unsupported diagnostics,
 * and static/generic fail-closed cases.
 */
import { describe, it, expect, beforeEach } from "vitest";
import {
  CONSTRAINT_BUILDERS,
  CONSTRAINT_BUILDER_NAMES,
  any,
  bind,
  brand,
  fn,
  klass,
  litC,
  number,
  ref,
  shape,
  string,
  union,
  when,
} from "../constraint.ts";
import { abs, obj } from "../abs.ts";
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

describe("klass / class value unsupported diagnostic", () => {
  it("registers klass as a fail-closed builder with an explicit unsupported message", () => {
    expect(CONSTRAINT_BUILDERS.klass).toBe(klass);
    expect(CONSTRAINT_BUILDER_NAMES).toContain("klass");
    expect(() => klass("Counter", shape({}))).toThrow(
      /nudo klass\(\): class value \/ constructor signature contracts are unsupported.*ctorSig/,
    );
  });

  it("sidecar klass() surfaces nudo:contract-load instead of silently degrading to any", () => {
    const src = `export function f(x) { return x; }\n`;
    const r = runCheck(
      src,
      `import { fn, klass } from "@nudojs/core";
export const f = fn({ x: number() }, klass("Counter", shape({})));`,
    );
    const hit = r.issues.find((i) => i.code === "nudo:contract-load");
    expect(hit).toBeDefined();
    expect(hit!.severity).toBe("error");
    expect(hit!.message).toContain("nudo klass()");
    expect(hit!.message).toContain("unsupported");
  });

  it("class value Abs stays non-projectable to a contract until the ctor facet is approved", () => {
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

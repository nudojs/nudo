/**
 * Phase 1 heap barrier coverage: non-lexical mutation entrypoints missing a
 * pre-write barrier (defineProperty/prototype in-place install, freeze/seal,
 * array length/delete/expando, Reflect write paths, nested alias groups).
 * Anchored on node-native fork semantics.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { anyAbs, litValue, type Abs } from "../abs.ts";
import { formatAbs } from "../format/format.ts";
import { call, resetEngineCaches } from "./eval-helpers.ts";

function callFork(src: string, argc = 1) {
  return call(src, "f", Array.from({ length: argc }, () => anyAbs));
}

function shapeText(r: { result: Abs }): string {
  return (formatAbs(r.result) ?? "")
    .replace(/\s+#[a-z]+.*$/, "")
    .trim();
}

function unionValues(r: { result: Abs }): { values: string[]; text: string } {
  const text = shapeText(r);
  const values = text
    .split(/\s+\|\s+/)
    .map((s) => s.trim())
    .sort();
  return { values, text };
}

beforeEach(() => {
  resetEngineCaches();
});

describe("heap barrier coverage", () => {
  it("Object.defineProperty getter definitions isolate per fork arm", () => {
    const r = callFork(
      `export function f(c) {
        const box = { o: { x: 0 } };
        if (c) {
          Object.defineProperty(box.o, "x", { get: function () { return 1; }, configurable: true });
          return box.o.x;
        } else {
          return box.o.x;
        }
      }`,
    );
    expect(unionValues(r).values).toEqual(["0", "1"]);

    const reflectR = callFork(
      `export function f(c) {
        const o = { x: 0 };
        if (c) {
          Reflect.defineProperty(o, "x", { get: function () { return 2; }, configurable: true });
          return o.x;
        } else {
          return o.x;
        }
      }`,
    );
    expect(unionValues(reflectR).values).toEqual(["0", "2"]);
  });

  it("Object.defineProperty on a prototype (in-place inner slots) rolls back between arms", () => {
    const r = callFork(
      `class A { constructor() { this.x = 0; } }
      export function f(c) {
        const proto = A.prototype;
        if (c) {
          Object.defineProperty(proto, "y", { value: 2, configurable: true });
          return new A().y;
        } else {
          return new A().y;
        }
      }`,
    );
    const { values } = unionValues(r);
    expect(values).toContain("2");
    expect(values).toContain("undefined");
    expect(litValue(r.result).ok).toBe(false);
  });

  it("Object.freeze in one arm does not freeze the sibling arm", () => {
    const frozenR = callFork(
      `export function f(c) {
        const o = { x: 0 };
        if (c) { Object.freeze(o); return Object.isFrozen(o); }
        return Object.isFrozen(o);
      }`,
    );
    expect(unionValues(frozenR).values).toEqual(["false", "true"]);

    const writeR = callFork(
      `export function f(c) {
        const o = { x: 0 };
        if (c) { Object.freeze(o); } else { o.x = 1; }
        return o.x;
      }`,
    );
    expect(unionValues(writeR).values).toEqual(["0", "1"]);
  });

  it("Object.seal in one arm does not seal the sibling arm", () => {
    const r = callFork(
      `export function f(c) {
        const o = { x: 0 };
        if (c) { Object.seal(o); return Object.isSealed(o); }
        return Object.isSealed(o);
      }`,
    );
    expect(unionValues(r).values).toEqual(["false", "true"]);
  });

  it("array length and delete writes isolate per arm", () => {
    const lenR = callFork(
      `export function f(c) {
        const a = [1, 2, 3];
        if (c) { a.length = 1; return a.length; }
        return a.length;
      }`,
    );
    expect(unionValues(lenR).values).toEqual(["1", "3"]);

    const delR = callFork(
      `export function f(c) {
        const a = [1, 2];
        if (c) { delete a[0]; return a[0]; }
        return a[0];
      }`,
    );
    const { values } = unionValues(delR);
    expect(values).toContain("1");
    expect(values).toContain("undefined");
    expect(litValue(delR.result).ok).toBe(false);
  });

  it("array expando writes isolate per arm", () => {
    const r = callFork(
      `export function f(c) {
        const a = [1];
        if (c) { a.push = 9; return typeof a.push; }
        return typeof a.push;
      }`,
    );
    expect(unionValues(r).values).toEqual(['"function"', '"number"']);
  });

  it("Reflect set / deleteProperty / defineProperty isolate per arm", () => {
    const setR = callFork(
      `export function f(c) {
        const o = { x: 0 };
        if (c) { Reflect.set(o, "x", 1); }
        return o.x;
      }`,
    );
    expect(unionValues(setR).values).toEqual(["0", "1"]);

    const delR = callFork(
      `export function f(c) {
        const o = { x: 0 };
        if (c) { Reflect.deleteProperty(o, "x"); }
        return o.x;
      }`,
    );
    const { values } = unionValues(delR);
    expect(values).toContain("0");
    expect(values).toContain("undefined");
    expect(litValue(delR.result).ok).toBe(false);

    const defR = callFork(
      `export function f(c) {
        const o = { x: 0 };
        if (c) {
          Reflect.defineProperty(o, "x", { get: function () { return 2; }, configurable: true });
        }
        return o.x;
      }`,
    );
    expect(unionValues(defR).values).toEqual(["0", "2"]);
  });

  it("nested fork over chained alias groups does not leak writes", () => {
    const r = callFork(
      `export function f(c, d) {
        const o = { x: 0 };
        const p = o;
        const q = p;
        if (c) {
          if (d) { q.x = 1; }
        }
        return o.x;
      }`,
      2,
    );
    expect(unionValues(r).values).toEqual(["0", "1"]);
  });
});

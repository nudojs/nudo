/**
 * Fork/switch iterator isolation (P0 soundness):
 * generators (eager + live), Array/Map/Set iterators and lazy iterator helpers
 * share closure cursor state across arms. Divergent arms must join (never
 * claim a single consumed position), identical consumption stays exact, and
 * deferred effects/throws must surface once without being lost.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { abs, anyAbs, litValue, numLit, type Abs } from "../abs.ts";
import { formatAbs } from "../format/format.ts";
import { runTranspiled, callTranspiledExportFull } from "../exec/run.ts";
import {
  runWithMayThrowSession,
  setMayThrowCollector,
  type MayThrowEffect,
} from "../diagnostics/may-throw.ts";
import { resetEngineCaches } from "./eval-helpers.ts";

function nativeCall(src: string, fnName: string, args: unknown[]): unknown {
  const code = src.replace(/\bexport\s+/g, "");
  // eslint-disable-next-line no-new-func
  return new Function("__args", `${code}\nreturn ${fnName}(...__args);`)(args);
}

function boolAbs(v: boolean): Abs {
  return abs({ k: "prim", type: "boolean" }, { op: "lit", value: v }, undefined, "exact");
}

function runFixture(src: string, fnName: string, args: Abs[]) {
  const ex = runTranspiled(src, { mode: "analyze" });
  return callTranspiledExportFull(ex, fnName, args);
}

function engineLit(src: string, fnName: string, args: Abs[]): unknown {
  const r = runFixture(src, fnName, args).result;
  const lv = litValue(r);
  if (!lv.ok) throw new Error(`expected literal, got ${formatAbs(r)}`);
  return lv.value;
}

function rawResult(src: string, fnName: string, args: Abs[]): Abs {
  return runFixture(src, fnName, args).result;
}

function effectsOf(src: string, fnName: string, args: Abs[]): MayThrowEffect[] {
  const ex = runTranspiled(src, { mode: "analyze" });
  const eff: MayThrowEffect[] = [];
  runWithMayThrowSession(() => {
    setMayThrowCollector((e) => eff.push(e));
    try {
      callTranspiledExportFull(ex, fnName, args);
    } catch {
      /* definite throws belong to the throws face */
    }
    setMayThrowCollector(null);
  });
  return eff;
}

/** Normalize a union/sum Abs to its formatted member set (order independent). */
function unionMembers(a: Abs): string[] {
  const text = formatAbs(a).replace(/\s+#[a-z]+.*$/, "").trim();
  // Split on top-level " | " (simple literal/sum probes only).
  return text.split(/\s+\|\s+/).map((s) => s.trim());
}

beforeEach(() => {
  resetEngineCaches();
});

describe("generator fork cursor isolation", () => {
  const src = `export function* g() { yield 1; yield 2; }
export function f(c) { const it = g(); if (c) it.next(); return it.next().value; }`;

  it("native differential (concrete arms) and abstract read joins both positions", () => {
    for (const c of [true, false]) {
      expect(engineLit(src, "f", [boolAbs(c)]), `c=${c}`).toBe(nativeCall(src, "f", [c]));
    }
    const anyRes = rawResult(src, "f", [anyAbs]);
    expect(litValue(anyRes).ok).toBe(false);
    expect(unionMembers(anyRes).sort()).toEqual(["1", "2"]);
  });

  it("eager fallback fork joins too (branchy generator)", () => {
    const eagerSrc = `export function* g(w) { if (w) { yield 1; } yield 2; }
export function f(c) { const it = g(true); if (c) it.next(); return it.next().value; }`;
    for (const c of [true, false]) {
      expect(engineLit(eagerSrc, "f", [boolAbs(c)])).toBe(nativeCall(eagerSrc, "f", [c]));
    }
    expect(unionMembers(rawResult(eagerSrc, "f", [anyAbs])).sort()).toEqual(["1", "2"]);
  });

  it("for-of / spread / Array.from after fork are not wrong-exact", () => {
    const s = `export function* g() { yield 1; yield 2; yield 3; }
export function spread(c) { const it = g(); if (c) it.next(); return [...it].length; }
export function forOf(c) { const it = g(); if (c) it.next(); let t = 0; for (const x of it) t += x; return t; }
export function from(c) { const it = g(); if (c) it.next(); return Array.from(it).length; }`;
    for (const fn of ["spread", "forOf", "from"]) {
      for (const c of [true, false]) {
        expect(engineLit(s, fn, [boolAbs(c)]), `${fn} c=${c}`).toBe(nativeCall(s, fn, [c]));
      }
      const lv = litValue(rawResult(s, fn, [anyAbs]));
      expect(lv.ok, `${fn} abstract must not fold to a literal exact`).toBe(false);
    }
  });

  it("nested fork joins all reachable positions", () => {
    const s = `export function* g() { yield 1; yield 2; yield 3; }
export function f(c, d) { const it = g(); if (c) { if (d) it.next(); it.next(); } return it.next().value; }`;
    for (const [c, d] of [[true, true], [true, false], [false, true], [false, false]]) {
      expect(engineLit(s, "f", [boolAbs(c), boolAbs(d)]), `${c},${d}`).toBe(
        nativeCall(s, "f", [c, d]),
      );
    }
    expect(unionMembers(rawResult(s, "f", [anyAbs, anyAbs])).sort()).toEqual(["1", "2", "3"]);
  });

  it("identical consumption keeps exactness", () => {
    const s = `export function* g() { yield 1; yield 2; }
export function f(c) { const it = g(); if (c) it.next(); else it.next(); return it.next().value; }`;
    expect(engineLit(s, "f", [anyAbs])).toBe(2);
  });

  it("non-fork consumption remains exact", () => {
    expect(engineLit(src, "f", [boolAbs(true)])).toBe(2);
    expect(engineLit(src, "f", [boolAbs(false)])).toBe(1);
  });

  it(".return()/.throw() inside a fork arm do not leak closed state into sibling", () => {
    const retSrc = `export function* g() { yield 1; yield 2; }
export function f(c) { const it = g(); if (c) it.return(9); return it.next().value; }`;
    for (const c of [true, false]) {
      expect(engineLit(retSrc, "f", [boolAbs(c)])).toBe(nativeCall(retSrc, "f", [c]));
    }
    expect(unionMembers(rawResult(retSrc, "f", [anyAbs])).sort()).toEqual(["1", "undefined"]);

    const thrSrc = `export function* g() { yield 1; yield 2; }
export function f(c) { const it = g(); if (c) { try { it.throw(new TypeError("x")); } catch {} } return it.next().value; }`;
    for (const c of [true, false]) {
      expect(engineLit(thrSrc, "f", [boolAbs(c)])).toBe(nativeCall(thrSrc, "f", [c]));
    }
    expect(unionMembers(rawResult(thrSrc, "f", [anyAbs])).sort()).toEqual(["1", "undefined"]);
  });

  it("escaped iterator returned from a ret arm merges arm state", () => {
    const s = `export function* g() { yield 1; yield 2; yield 3; }
export function inner(c) { const it = g(); if (c) { it.next(); return it; } return it; }
export function f(c) { const it = inner(c); return it.next().value; }`;
    for (const c of [true, false]) {
      expect(engineLit(s, "f", [boolAbs(c)])).toBe(nativeCall(s, "f", [c]));
    }
    expect(unionMembers(rawResult(s, "f", [anyAbs])).sort()).toEqual(["1", "2"]);
  });
});

describe("collection and array iterator fork isolation", () => {
  const cases: Array<[string, string]> = [
    [
      "array values",
      `export function f(c) { const it = [10, 20].values(); if (c) it.next(); return it.next().value; }`,
    ],
    [
      "array keys",
      `export function f(c) { const it = [10, 20].keys(); if (c) it.next(); return it.next().value; }`,
    ],
    [
      "array entries",
      `export function f(c) { const it = [10, 20].entries(); if (c) it.next(); return it.next().value[1]; }`,
    ],
    [
      "Map keys",
      `export function f(c) { const m = new Map([["a", 1], ["b", 2]]); const it = m.keys(); if (c) it.next(); return it.next().value; }`,
    ],
    [
      "Map values",
      `export function f(c) { const m = new Map([["a", 1], ["b", 2]]); const it = m.values(); if (c) it.next(); return it.next().value; }`,
    ],
    [
      "Set values",
      `export function f(c) { const s = new Set([7, 8]); const it = s.values(); if (c) it.next(); return it.next().value; }`,
    ],
    [
      "Set entries",
      `export function f(c) { const s = new Set([7, 8]); const it = s.entries(); if (c) it.next(); return it.next().value[0]; }`,
    ],
  ];

  for (const [name, src] of cases) {
    it(`${name}: native differential + abstract join`, () => {
      for (const c of [true, false]) {
        expect(engineLit(src, "f", [boolAbs(c)]), `${name} c=${c}`).toBe(
          nativeCall(src, "f", [c]),
        );
      }
      const members = unionMembers(rawResult(src, "f", [anyAbs]));
      expect(members.length, `${name} abstract`).toBe(2);
      // Both concrete native outputs must be present in the joined result.
      const nativeVals = [true, false].map((c) => String(nativeCall(src, "f", [c])));
      const rendered = formatAbs(rawResult(src, "f", [anyAbs]));
      for (const v of nativeVals) expect(rendered).toContain(v);
    });
  }

  it("identical consumption keeps array iterator exact", () => {
    const s = `export function f(c) { const it = [10, 20].values(); if (c) it.next(); else it.next(); return it.next().value; }`;
    expect(engineLit(s, "f", [anyAbs])).toBe(20);
  });

  it("array iterator spread/for-of after fork do not claim one arm's exact length", () => {
    const s = `export function f(c) { const it = [1, 2, 3].values(); if (c) it.next(); return [...it].length; }`;
    for (const c of [true, false]) {
      expect(engineLit(s, "f", [boolAbs(c)])).toBe(nativeCall(s, "f", [c]));
    }
    expect(litValue(rawResult(s, "f", [anyAbs])).ok).toBe(false);
  });
});

describe("lazy iterator helpers under fork", () => {
  const cases: Array<[string, string]> = [
    [
      "map",
      `export function f(c) { const it = [10, 20].values().map(x => x * 2); if (c) it.next(); return it.next().value; }`,
    ],
    [
      "map index",
      `export function f(c) { const it = [10, 20].values().map((x, i) => i); if (c) it.next(); return it.next().value; }`,
    ],
    [
      "filter",
      `export function f(c) { const it = [1, 2, 3, 4].values().filter(x => x > 1); if (c) it.next(); return it.next().value; }`,
    ],
    [
      "take",
      `export function f(c) { const it = [10, 20, 30].values().take(2); if (c) it.next(); return it.next().value; }`,
    ],
    [
      "take exhausted arm",
      `export function f(c) { const it = [10, 20, 30].values().take(1); if (c) it.next(); return it.next().value; }`,
    ],
  ];
  for (const [name, src] of cases) {
    it(`${name}: native differential + abstract join`, () => {
      for (const c of [true, false]) {
        expect(engineLit(src, "f", [boolAbs(c)]), `${name} c=${c}`).toBe(
          nativeCall(src, "f", [c]),
        );
      }
      const res = rawResult(src, "f", [anyAbs]);
      expect(litValue(res).ok, `${name} abstract must not fold exact`).toBe(false);
      const rendered = formatAbs(res);
      const nativeVals = [true, false].map((c) => nativeCall(src, "f", [c]));
      const distinct = [...new Set(nativeVals)];
      if (distinct.length === 2) {
        for (const v of distinct) expect(rendered, `${name}`).toContain(String(v));
      }
    });
  }
});

describe("generator deferred effects / throw timing across forks", () => {
  it("live per-segment may-throw surfaces once and is not lost across arms", () => {
    const s = `export function f(c, o) { function* g() { yield 1; o.x; yield 2; }
const it = g(); if (c) it.next(); return it.next().value; }`;
    for (const c of [true, false]) {
      expect(engineLit(s, "f", [boolAbs(c), anyAbs])).toBe(
        nativeCall(s, "f", [c, { x: 1 }]),
      );
    }
    const eff = effectsOf(s, "f", [anyAbs, anyAbs]);
    expect(eff.filter((e) => e.kind === "TypeError")).toHaveLength(1);
    const res = rawResult(s, "f", [anyAbs, anyAbs]);
    expect(litValue(res).ok).toBe(false);
  });

  it("identical arms do not double-count deferred may-throw", () => {
    const s = `export function f(c, o) { function* g() { o.x; yield 1; yield 2; }
const it = g(); if (c) it.next(); else it.next(); return it.next().value; }`;
    expect(litValue(rawResult(s, "f", [anyAbs, anyAbs])).ok).toBe(true);
    const eff = effectsOf(s, "f", [anyAbs, anyAbs]);
    expect(eff.filter((e) => e.kind === "TypeError")).toHaveLength(1);
  });

  it("eager deferred throw survives fork continuation and sibling still throws", () => {
    const s = `export function* g(w) { if (w) { yield 1; } throw new TypeError("x"); }
export function f(c) { const it = g(false); if (c) it.next(); try { return it.next().value; } catch (e) { return e.name; } }`;
    // concrete: c=true throws outside try; c=false catches on the second next
    expect(() => nativeCall(s, "f", [true])).toThrow();
    expect(engineLit(s, "f", [boolAbs(false)])).toBe(nativeCall(s, "f", [false]));
    expect(engineLit(s, "f", [anyAbs])).toBe("TypeError");
  });
});

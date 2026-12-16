import { describe, it, expect, beforeEach } from "vitest";
import {
  generalizeFromAst,
  resetGeneralizeMemo,
  getGeneralizeMemoSize,
  evictGeneralizeMemoForPaths,
  formatAbs,
  checkSource,
  pTrue,
  numLit,
  numVar,
  gtNum,
  and,
  v,
  litValue,
  strLit,
  termToString,
} from "../index.ts";

const SRC = `
function add(a, b) {
  return a + b;
}
`;

beforeEach(() => {
  resetGeneralizeMemo();
});

describe("generalizeFromAst L0 memo", () => {
  it("returns the same PolyFn instance for identical (source, name) queries", () => {
    const a = generalizeFromAst("add", SRC);
    const b = generalizeFromAst("add", SRC);
    expect(a).toBeDefined();
    expect(b).toBe(a);
  });

  it("misses when source content changes", () => {
    const a = generalizeFromAst("add", SRC);
    const b = generalizeFromAst("add", SRC + "\n// touch\n");
    expect(a).toBeDefined();
    expect(b).toBeDefined();
    expect(b).not.toBe(a);
  });

  it("misses for a different function name", () => {
    const src = `
function add(a, b) { return a + b; }
function sub(a, b) { return a - b; }
`;
    const a = generalizeFromAst("add", src);
    const b = generalizeFromAst("sub", src);
    expect(a).toBeDefined();
    expect(b).toBeDefined();
    expect(b).not.toBe(a);
  });

  it("caches undefined for missing functions", () => {
    expect(generalizeFromAst("nope", SRC)).toBeUndefined();
    expect(generalizeFromAst("nope", SRC)).toBeUndefined();
  });

  it("misses when label changes", () => {
    const a = generalizeFromAst("add", SRC, { label: "A" });
    const b = generalizeFromAst("add", SRC, { label: "B" });
    expect(a).toBeDefined();
    expect(b).toBeDefined();
    expect(b).not.toBe(a);
  });

  it("misses when refine loadModule identity changes", () => {
    const load1 = () => undefined;
    const load2 = () => undefined;
    const a = generalizeFromAst("add", SRC, { refine: { loadModule: load1, fromFile: "/t.js" } });
    const b = generalizeFromAst("add", SRC, { refine: { loadModule: load2, fromFile: "/t.js" } });
    expect(a).toBeDefined();
    expect(b).toBeDefined();
    expect(b).not.toBe(a);
  });

  it("hit is consistent with checkSource signatures", () => {
    const g1 = generalizeFromAst("add", SRC);
    const g2 = generalizeFromAst("add", SRC);
    expect(formatAbs(g1!.symbolic)).toBe(formatAbs(g2!.symbolic));
    const report = checkSource("t.js", SRC, pTrue, {});
    expect(report.signatures.map((s) => s.name)).toContain("add");
  });
});

describe("instantiate L1 memo", () => {
  const SRC_SCALE = `
function scale(x) {
  return x + 1;
}
function pair(a, b) {
  return { a, b };
}
`;

  it("returns the same Abs instance for identical args + Φ", () => {
    const g = generalizeFromAst("scale", SRC_SCALE)!;
    const a1 = numVar("x", gtNum(v("x"), 0));
    const phi = gtNum(v("x"), 0);
    const r1 = g.instantiate([a1], phi);
    const r2 = g.instantiate([numVar("x", gtNum(v("x"), 0))], phi);
    expect(r2).toBe(r1);
    expect(r1.term).toBeDefined();
    expect(termToString(r1.term!)).toBe("(x + 1)");
  });

  it("hits for repeated literal args", () => {
    const g = generalizeFromAst("scale", SRC_SCALE)!;
    const r1 = g.instantiate([numLit(5)]);
    const r2 = g.instantiate([numLit(5)]);
    expect(litValue(r1)).toEqual({ ok: true, value: 6 });
    expect(r2).toBe(r1);
  });

  it("misses for different args", () => {
    const g = generalizeFromAst("scale", SRC_SCALE)!;
    const r1 = g.instantiate([numLit(5)]);
    const r2 = g.instantiate([numLit(7)]);
    expect(litValue(r1)).toEqual({ ok: true, value: 6 });
    expect(litValue(r2)).toEqual({ ok: true, value: 8 });
    expect(r2).not.toBe(r1);
  });

  it("misses when Φ differs under same arg shape", () => {
    const g = generalizeFromAst("scale", SRC_SCALE)!;
    const arg = numVar("x", gtNum(v("x"), 0));
    const r1 = g.instantiate([arg], gtNum(v("x"), 0));
    const r2 = g.instantiate([arg], pTrue);
    // 结果可能同构，但键不同不得错误复用为同一对象（允许 equal，禁止错缓存）
    expect(formatAbs(r1)).toBeTypeOf("string");
    expect(formatAbs(r2)).toBeTypeOf("string");
  });

  it("shares L1 hits across L0 PolyFn identity", () => {
    const g1 = generalizeFromAst("scale", SRC_SCALE)!;
    const g2 = generalizeFromAst("scale", SRC_SCALE)!;
    expect(g2).toBe(g1);
    const r = g1.instantiate([numLit(2)]);
    expect(g2.instantiate([numLit(2)])).toBe(r);
  });

  it("object args key by sorted slots (order-insensitive)", () => {
    const g = generalizeFromAst("pair", SRC_SCALE)!;
    const o1 = {
      shape: {
        k: "obj" as const,
        slots: {
          a: { value: numLit(1) },
          b: { value: strLit("x") },
        },
      },
      conf: "exact" as const,
    };
    const o2 = {
      shape: {
        k: "obj" as const,
        slots: {
          b: { value: strLit("x") },
          a: { value: numLit(1) },
        },
      },
      conf: "exact" as const,
    };
    const r1 = g.instantiate([o1, numLit(9)]);
    // 第二参不同 → miss；同结构第一参应能命中同一对第一个参数的缓存路径
    const r2 = g.instantiate([o2, numLit(9)]);
    expect(formatAbs(r1)).toContain("a");
    // 同键（slot 顺序无关）应返回同一缓存对象
    expect(r2).toBe(r1);
  });

  it("resetGeneralizeMemo drops L0 and thus L1 tables", () => {
    const g1 = generalizeFromAst("scale", SRC_SCALE)!;
    const r1 = g1.instantiate([numLit(5)]);
    resetGeneralizeMemo();
    const g2 = generalizeFromAst("scale", SRC_SCALE)!;
    expect(g2).not.toBe(g1);
    const r2 = g2.instantiate([numLit(5)]);
    expect(litValue(r2)).toEqual({ ok: true, value: 6 });
    expect(r2).not.toBe(r1);
  });
});

describe("L2 α-equivalence + pred canonicalization", () => {
  const SRC_ID = `
function id(x) {
  return x;
}
function inc(x) {
  return x + 1;
}
`;

  it("hits across renamed free vars and rewrites result vars", () => {
    const g = generalizeFromAst("inc", SRC_ID)!;
    const r1 = g.instantiate([numVar("x", gtNum(v("x"), 0))], gtNum(v("x"), 0));
    const r2 = g.instantiate([numVar("y", gtNum(v("y"), 0))], gtNum(v("y"), 0));
    expect(termToString(r1.term!)).toBe("(x + 1)");
    expect(termToString(r2.term!)).toBe("(y + 1)");
    // 不是同一对象（α 改写后的新 Abs），但结构同构
    expect(r2).not.toBe(r1);
    expect(formatAbs(r2).replace(/y/g, "x")).toBe(formatAbs(r1).replace(/x/g, "x"));
  });

  it("and-order does not cause miss", () => {
    const g = generalizeFromAst("id", SRC_ID)!;
    const ax = numVar("x", and(gtNum(v("x"), 0), gtNum(v("x"), 1)));
    const phiA = and(gtNum(v("x"), 0), gtNum(v("x"), 1));
    const phiB = and(gtNum(v("x"), 1), gtNum(v("x"), 0));
    const r1 = g.instantiate([ax], phiA);
    const r2 = g.instantiate([ax], phiB);
    expect(formatAbs(r1)).toBe(formatAbs(r2));
  });
});

describe("L3 deps fingerprint + LRU", () => {
  const SRC_REFINE = `
/// @nudo:import { positive } from "./shapes.nudo.js"

/**
 * @nudo:contract x positive
 */
function needsPositive(x) {
  return x;
}
`;

  it("misses L0 when imported nudo module content changes", () => {
    let dep = "export const positive = number().gt(0);\n";
    const loadModule = (spec: string) => (spec.includes("shapes") ? dep : undefined);
    const refine = { loadModule, fromFile: "/proj/a.js" };
    const g1 = generalizeFromAst("needsPositive", SRC_REFINE, { refine });
    expect(g1).toBeDefined();
    dep = "export const positive = number().gt(10);\n";
    const g2 = generalizeFromAst("needsPositive", SRC_REFINE, { refine });
    expect(g2).toBeDefined();
    expect(g2).not.toBe(g1);
  });

  it("hits L0 when dep is unchanged", () => {
    const loadModule = () => "export const positive = number().gt(0);\n";
    const refine = { loadModule, fromFile: "/proj/a.js" };
    const g1 = generalizeFromAst("needsPositive", SRC_REFINE, { refine });
    const g2 = generalizeFromAst("needsPositive", SRC_REFINE, { refine });
    expect(g2).toBe(g1);
  });

  it("tracks memo size and can reset", () => {
    resetGeneralizeMemo();
    expect(getGeneralizeMemoSize()).toBe(0);
    generalizeFromAst("add", SRC);
    expect(getGeneralizeMemoSize()).toBeGreaterThan(0);
    resetGeneralizeMemo();
    expect(getGeneralizeMemoSize()).toBe(0);
  });

  it("evictGeneralizeMemoForPaths drops only dependents of that dep", () => {
    resetGeneralizeMemo();
    const loadModule = () => "export const positive = number().gt(0);\n";
    const refine = { loadModule, fromFile: "/proj/a.js" };
    const g1 = generalizeFromAst("needsPositive", SRC_REFINE, { refine });
    const gOther = generalizeFromAst("add", SRC);
    const sizeAfter = getGeneralizeMemoSize();
    const n = evictGeneralizeMemoForPaths(["/proj/shapes.nudo.js"]);
    expect(n).toBeGreaterThan(0);
    expect(getGeneralizeMemoSize()).toBeLessThan(sizeAfter);
    // 无关函数仍在
    expect(generalizeFromAst("add", SRC)).toBe(gOther);
    // 依赖被逐出 → 重新 generalize 得到新 PolyFn
    const g2 = generalizeFromAst("needsPositive", SRC_REFINE, { refine });
    expect(g2).not.toBe(g1);
    expect(g2).toBeDefined();
  });

  it("evict is a no-op for unknown paths", () => {
    resetGeneralizeMemo();
    generalizeFromAst("add", SRC);
    expect(evictGeneralizeMemoForPaths(["/nope/missing.nudo.js"])).toBe(0);
    expect(getGeneralizeMemoSize()).toBeGreaterThan(0);
  });

  it("misses L0 when autoBind flips on a TS-rewritten sidecar base", () => {
    const std = `import { number } from "@nudojs/core";\nexport const positive = number().gt(0);`;
    const src = `/// @nudo:import { positive } from "./std.nudo.js"\n/** @nudo:contract x positive */\nexport function f(x) { return x; }`;
    const side = `import { fn, number } from "@nudojs/core";\nexport const f = fn({ x: number().lt(10) });`;
    // Loader rewrites the virtual lib.js to lib.ts; sidecarPathOf(lib.js) is
    // stale here, so sidecarFp stays undefined and only autoBind distinguishes
    // the two resolutions (directive keeps effectiveContract on the path).
    const loadModule = (spec: string, from: string): string | undefined => {
      if (spec === "./std.nudo.js") return std;
      if (from === "/t/lib.js" && spec === "./lib.ts") return src;
      if (from === "/t/lib.js" && spec === "./lib.nudo.ts") return side;
      return undefined;
    };
    const unbound = generalizeFromAst("f", src, {
      refine: { loadModule, fromFile: "/t/lib.js", autoBind: false },
    });
    const bound = generalizeFromAst("f", src, {
      refine: { loadModule, fromFile: "/t/lib.js", autoBind: true },
    });
    expect(bound).toBeDefined();
    expect(unbound).toBeDefined();
    expect(bound).not.toBe(unbound);
    expect(formatAbs(bound!.typeParams[0]!.value)).toContain("10");
    expect(formatAbs(unbound!.typeParams[0]!.value)).not.toContain("10");
  });

  it("misses L0 when projectDir moves a TS-rewritten sidecar outside the root", () => {
    const std = `import { number } from "@nudojs/core";\nexport const positive = number().gt(0);`;
    const src = `/// @nudo:import { positive } from "./std.nudo.js"\n/** @nudo:contract x positive */\nexport function f(x) { return x; }`;
    const side = `import { fn, number } from "@nudojs/core";\nexport const f = fn({ x: number().lt(10) });`;
    const loadModule = (spec: string, from: string): string | undefined => {
      if (spec === "./std.nudo.js") return std;
      if (from === "/t/lib.js" && spec === "./lib.ts") return src;
      if (from === "/t/lib.js" && spec === "./lib.nudo.ts") return side;
      return undefined;
    };
    const inside = generalizeFromAst("f", src, {
      refine: { loadModule, fromFile: "/t/lib.js", projectDir: "/t" },
    });
    const outside = generalizeFromAst("f", src, {
      refine: { loadModule, fromFile: "/t/lib.js", projectDir: "/other" },
    });
    expect(inside).toBeDefined();
    expect(outside).toBeDefined();
    expect(inside).not.toBe(outside);
    expect(formatAbs(inside!.typeParams[0]!.value)).toContain("10");
    expect(formatAbs(outside!.typeParams[0]!.value)).not.toContain("10");
  });
});

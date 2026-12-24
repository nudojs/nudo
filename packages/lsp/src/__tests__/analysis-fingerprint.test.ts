import { describe, it, expect, beforeEach } from "vitest";
import {
  analysisCache,
  getCachedOrAnalyze,
} from "../validation.ts";

const SRC = `
/**
 * @nudo:case "t" (1)
 */
function double(x) { return x * 2; }
`;

describe("getCachedOrAnalyze (B2)", () => {
  beforeEach(() => {
    analysisCache.clear();
  });

  it("reuses result for the same document version", () => {
    const a = getCachedOrAnalyze("/t/a.js", SRC, 1);
    const b = getCachedOrAnalyze("/t/a.js", SRC, 1);
    expect(b).toBe(a);
  });

  it("reanalyzes on version bump even if source is unchanged (activeCases may differ)", () => {
    const a = getCachedOrAnalyze("/t/a.js", SRC, 1);
    const b = getCachedOrAnalyze("/t/a.js", SRC, 2);
    expect(b).not.toBe(a);
  });

  it("stores sourceHash for validateText short-circuit", () => {
    getCachedOrAnalyze("/t/a.js", SRC, 1);
    const ent = analysisCache.get("/t/a.js");
    expect(ent?.sourceHash).toBeTruthy();
  });

  it("reanalyzes when source changes without a version bump (disk/workspace pulls)", () => {
    const a = getCachedOrAnalyze("/t/a.js", SRC, 1);
    const beforeHash = analysisCache.get("/t/a.js")?.sourceHash;
    const changed = SRC.replace("x * 2", "x * 3");
    const b = getCachedOrAnalyze("/t/a.js", changed, 1);
    const afterHash = analysisCache.get("/t/a.js")?.sourceHash;
    expect(b).not.toBe(a);
    expect(afterHash).toBeTruthy();
    expect(afterHash).not.toBe(beforeHash);
  });

  it("reanalyzes when activeCases change without a version bump (B2)", () => {
    const a = getCachedOrAnalyze("/t/a.js", SRC, 1, new Map([["double", 0]]));
    const b = getCachedOrAnalyze("/t/a.js", SRC, 1, new Map([["double", 1]]));
    expect(b).not.toBe(a);
    const ent = analysisCache.get("/t/a.js");
    expect(ent?.casesHash).toBe("double=1");
  });

  it("reuses result when activeCases are unchanged", () => {
    const cases = new Map([["double", 2]]);
    const a = getCachedOrAnalyze("/t/a.js", SRC, 1, cases);
    const b = getCachedOrAnalyze("/t/a.js", SRC, 1, new Map(cases));
    expect(b).toBe(a);
  });
});

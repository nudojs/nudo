import { beforeEach, describe, expect, it } from "vitest";
import { parseSource, resetParseSourceCache } from "../parse-source.ts";
import {
  getSourceRecord,
  getSourceRecordPoolStats,
  peekSourceRecord,
  resetSourceRecordPool,
} from "../key/source-record.ts";
import { entryThisReceiverOf, clearReceiverMemos } from "../generalize/receiver.ts";
import { userIdentInfo } from "../exec/transpile/helper/tmp-names.ts";
import { evalRunOf, clearEvalRunMemo } from "../generalize/run-memo.ts";
import { evalThrowsOutcome } from "../check/check-may-throw.ts";
import { runWithCollectorScope } from "../collector-scope.ts";
import { keepTsAstOf, resetKeepTsAstCache } from "../generalize/ast-cache.ts";
import { localNamedExports } from "../scan/scan-named-exports.ts";
import {
  fnFingerprints,
  MAX_FN_FP_VARIANT_FACTS,
  resetFnFpCache,
} from "../key/fn-fp.ts";
import { pTrue } from "../pred.ts";

beforeEach(() => {
  resetSourceRecordPool();
  resetParseSourceCache();
  clearReceiverMemos();
  clearEvalRunMemo();
  resetKeepTsAstCache();
  resetFnFpCache();
});

describe("receiver memo on SourceRecord facts", () => {
  it("keys by fnName without embedding source and clears explicitly", () => {
    const src = "export const svc = { start() { return 1; } };";
    const first = entryThisReceiverOf(src, "start");
    expect(first?.shape.k).toBe("obj");
    const record = getSourceRecord(src);
    const keys = [...record.factKeys()];
    expect(keys).toContain("generalize:receiver:v1:start");
    expect(keys.some((key) => key.includes(src))).toBe(false);
    expect(record.estimatedBytes).toBeGreaterThan(src.length * 2);

    const again = entryThisReceiverOf(src, "start");
    expect(again).toBe(first);

    clearReceiverMemos();
    expect(record.hasFact("generalize:receiver:v1:start")).toBe(false);
    const fresh = entryThisReceiverOf(src, "start");
    expect(fresh).not.toBe(first);
    expect(fresh?.shape.k).toBe("obj");
  });

  it("memoizes per AST when a File is supplied and clears that memo too", () => {
    const src = "export const svc = { start(x: number) { return x; } };";
    const fileA = parseSource(src, { keepTs: true });
    const fileB = parseSource(src, { keepTs: true });
    expect(fileA).not.toBe(fileB);

    const a = entryThisReceiverOf(src, "start", fileA);
    const b = entryThisReceiverOf(src, "start", fileB);
    expect(entryThisReceiverOf(src, "start", fileA)).toBe(a);
    expect(entryThisReceiverOf(src, "start", fileB)).toBe(b);

    clearReceiverMemos();
    expect(entryThisReceiverOf(src, "start", fileA)).not.toBe(a);
  });
});

describe("user identifier memo on SourceRecord facts", () => {
  it("keeps the empty sentinel and estimates payload bytes", () => {
    const empty = userIdentInfo(undefined);
    expect(userIdentInfo("")).toBe(empty);
    expect(empty.names.size).toBe(0);
    expect(empty.tmpSeqMax).toBe(-1);
    expect(peekSourceRecord("")).toBeUndefined();

    const src = "const _d7 = 1;\nfunction f(_n2) { return _d7 + _n2; }\n";
    const info = userIdentInfo(src);
    expect(info.names.has("_d7")).toBe(true);
    expect(info.tmpSeqMax).toBe(7);
    expect(userIdentInfo(src)).toBe(info);

    const record = getSourceRecord(src);
    expect([...record.factKeys()]).toContain("transpile:userIdents:v1");
    expect([...record.factKeys()].some((key) => key.includes(src))).toBe(false);
    expect(getSourceRecordPoolStats().factBytes).toBeGreaterThan(0);

    resetSourceRecordPool();
    const fresh = userIdentInfo(src);
    expect(fresh).not.toBe(info);
    expect(fresh.names.has("_d7")).toBe(true);
    expect(fresh.tmpSeqMax).toBe(7);
  });
});

describe("eval run memos keyed by SourceRecord identity", () => {
  it("reuses same-source run tables and isolates equal-length distinct sources", () => {
    const srcA = "export const aa = 1;";
    const srcB = "export const bb = 2;";
    expect(srcA.length).toBe(srcB.length);

    runWithCollectorScope(() => {
      const a1 = evalRunOf(srcA);
      const a2 = evalRunOf(srcA);
      const b = evalRunOf(srcB);
      expect(a1).toBeDefined();
      expect(b).toBeDefined();
      expect(a2).toBe(a1);
      expect(b).not.toBe(a1);
      expect(Object.keys(a1!)).toEqual(["aa"]);
      expect(Object.keys(b!)).toEqual(["bb"]);

      clearEvalRunMemo();
      const a3 = evalRunOf(srcA);
      expect(a3).not.toBe(a1);
      expect(Object.keys(a3!)).toEqual(["aa"]);
    });
  });

  it("keeps check entry eval results isolated for equal-length distinct sources", () => {
    const throwsSrc = "export function f() { throw new TypeError(); }";
    const okBase = "export function g() { return 1; }";
    const okSrc = `${okBase}${" ".repeat(throwsSrc.length - okBase.length)}`;
    expect(okSrc.length).toBe(throwsSrc.length);
    expect(okSrc).not.toBe(throwsSrc);

    runWithCollectorScope(() => {
      const thrown = evalThrowsOutcome(
        throwsSrc,
        "f",
        [],
        {},
        pTrue,
        parseSource(throwsSrc),
      );
      const ok = evalThrowsOutcome(okSrc, "g", [], {}, pTrue, parseSource(okSrc));
      expect(thrown.kind).toBe("analyzed");
      expect(ok.kind).toBe("analyzed");
      if (thrown.kind !== "analyzed" || ok.kind !== "analyzed") return;
      expect(thrown.result.throws.shape.k).not.toBe("never");
      expect(thrown.result.throws.shape).toMatchObject({ k: "brand", name: "TypeError" });
      expect(ok.result.throws.shape.k).toBe("never");
      expect(ok.result.result.shape.k).toBe("prim");
    });
  });
});

describe("keepTs AST cache on SourceRecord facts", () => {
  it("shares the read-only AST, charges the budget and resets independently", () => {
    const src = "export function f(x: number): number { return x; }";
    const first = keepTsAstOf(src);
    const record = getSourceRecord(src);
    // keepTs AST + sourceType fact on the unified SourceRecord.
    const factKeys = [...record.factKeys()];
    expect(factKeys).toContain("generalize:keepTsAst:v1");
    expect(factKeys.some((key) => key.startsWith("parseSource:sourceType:v1:"))).toBe(true);
    expect(factKeys).not.toContain(src);
    expect(record.estimatedBytes).toBeGreaterThan(src.length * 2);
    expect(keepTsAstOf(src)).toBe(first);

    const stripped = parseSource(src);
    expect(stripped).not.toBe(first);
    expect(keepTsAstOf(src)).toBe(first);

    resetKeepTsAstCache();
    expect(record.hasFact("generalize:keepTsAst:v1")).toBe(false);
    expect(record.hasFact("parseSource:ast:ts:other:stripped")).toBe(true);
    const second = keepTsAstOf(src);
    expect(second).not.toBe(first);

    resetParseSourceCache();
    expect(record.hasFact("generalize:keepTsAst:v1")).toBe(true);
    expect(keepTsAstOf(src)).toBe(second);
  });
});

describe("local named exports fact variants", () => {
  it("shares equivalent filename modes and returns fresh Sets", () => {
    const src = "export const a = 1;\n";
    const tsFirst = localNamedExports(src, "/x/a.ts");
    expect([...tsFirst]).toEqual(["a"]);
    const record = getSourceRecord(src);
    const namedExportKeys = () =>
      [...record.factKeys()].filter((key) => key.startsWith("scanNamedExports:local:"));
    expect(namedExportKeys()).toEqual(["scanNamedExports:local:ts:other"]);

    const before = record.factCount;
    const tsSecond = localNamedExports(src, "/x/b.tsx");
    expect([...tsSecond]).toEqual(["a"]);
    expect(tsSecond).not.toBe(tsFirst);
    tsSecond.add("mutated");
    expect([...localNamedExports(src, "/x/a.ts")]).toEqual(["a"]);
    expect(record.factCount).toBe(before);

    const js = localNamedExports(src, "/x/a.js");
    expect([...js]).toEqual(["a"]);
    expect(namedExportKeys()).toEqual([
      "scanNamedExports:local:ts:other",
      "scanNamedExports:local:js:other",
    ]);
    // The js-mode parse now caches the normal AST fact (read-only source facts
    // parse cleanly first), plus its sourceType fact and the local exports fact.
    expect(record.factCount).toBe(before + 3);
    expect(localNamedExports(src, "/x/a.js")).not.toBe(js);
  });
});

describe("fn fingerprints per parse variant", () => {
  it("isolates File variants and invalidates every variant on reset", () => {
    const src =
      "export interface Box { a: number }\nexport function f(x) { return x; }\n";
    const stripped = parseSource(src);
    const keepTs = parseSource(src, { keepTs: true });
    expect(stripped).not.toBe(keepTs);

    const fpStripped = fnFingerprints(src, stripped);
    const fpKeepTs = fnFingerprints(src, keepTs);
    expect(fpKeepTs).not.toBe(fpStripped);
    expect(fpStripped.get("f")?.deps).not.toBe(fpKeepTs.get("f")?.deps);
    expect(fnFingerprints(src, stripped)).toBe(fpStripped);
    expect(fnFingerprints(src, keepTs)).toBe(fpKeepTs);

    const record = getSourceRecord(src);
    const factKeys = [...record.factKeys()];
    const fpKeys = factKeys.filter((key) => key.includes("fnFingerprints"));
    expect(fpKeys).toHaveLength(2);
    expect(factKeys.some((key) => key.includes(src))).toBe(false);

    resetFnFpCache();
    expect([...record.factKeys()].some((key) => key.includes("fnFingerprints"))).toBe(false);
    expect(fnFingerprints(src, stripped)).not.toBe(fpStripped);
    expect(fnFingerprints(src, keepTs)).not.toBe(fpKeepTs);
  });

  it("caps per-source variant facts and evicts the least recently used", () => {
    const src = "export function f(x: number) { return x + 1; }\n";
    // Pool the record first so parseSource's sourceType fact is accounted up front.
    const record = getSourceRecord(src);
    // keepTs without shared bypasses parseSource's cache ⇒ fresh File each call.
    const files = Array.from({ length: MAX_FN_FP_VARIANT_FACTS }, () =>
      parseSource(src, { keepTs: true }),
    );
    const fps = files.map((file) => fnFingerprints(src, file));
    const fpKeys = () =>
      [...record.factKeys()].filter((key) => key.startsWith("key:fnFingerprints:v2:"));
    expect(fpKeys()).toHaveLength(MAX_FN_FP_VARIANT_FACTS);

    // Refresh the oldest variant, then add one more: LRU (files[1]) is evicted.
    expect(fnFingerprints(src, files[0])).toBe(fps[0]);
    const bytesAtCap = getSourceRecordPoolStats().factBytes;
    const newest = parseSource(src, { keepTs: true });
    const newestFp = fnFingerprints(src, newest);
    expect(fpKeys()).toHaveLength(MAX_FN_FP_VARIANT_FACTS);
    expect(getSourceRecordPoolStats().factBytes).toBe(bytesAtCap);

    expect(fnFingerprints(src, files[0])).toBe(fps[0]);
    expect(fnFingerprints(src, files[1])).not.toBe(fps[1]);
    expect(fnFingerprints(src, files[1])).toEqual(fps[1]);
    expect(fnFingerprints(src, newest)).toBe(newestFp);
    expect(fpKeys()).toHaveLength(MAX_FN_FP_VARIANT_FACTS);
  });

  it("resetFnFpCache clears all variants and resets the per-record budget", () => {
    const src = "export function f(x: number) { return x + 1; }\n";
    // Keep the SourceRecord alive across fn-fp invalidation via a parse fact.
    parseSource(src);
    const firstFiles = Array.from({ length: MAX_FN_FP_VARIANT_FACTS }, () =>
      parseSource(src, { keepTs: true }),
    );
    const firstFps = firstFiles.map((file) => fnFingerprints(src, file));
    expect(
      [...getSourceRecord(src).factKeys()].filter((key) => key.includes("fnFingerprints")),
    ).toHaveLength(MAX_FN_FP_VARIANT_FACTS);

    resetFnFpCache();
    const record = getSourceRecord(src);
    expect(
      [...record.factKeys()].filter((key) => key.includes("fnFingerprints")),
    ).toHaveLength(0);

    // Refilling up to the cap keeps every new variant (no stale LRU entries).
    const secondFiles = Array.from({ length: MAX_FN_FP_VARIANT_FACTS }, () =>
      parseSource(src, { keepTs: true }),
    );
    const secondFps = secondFiles.map((file) => fnFingerprints(src, file));
    expect(
      [...record.factKeys()].filter((key) => key.includes("fnFingerprints")),
    ).toHaveLength(MAX_FN_FP_VARIANT_FACTS);
    for (let i = 0; i < secondFiles.length; i++) {
      expect(fnFingerprints(src, secondFiles[i])).toBe(secondFps[i]);
    }
    expect(fnFingerprints(src, firstFiles[0])).not.toBe(firstFps[0]);
  });

  it("does not let externally deleted variant facts consume the cap", () => {
    const src = "export function f(x: number) { return x + 1; }\n";
    const files = Array.from({ length: MAX_FN_FP_VARIANT_FACTS }, () =>
      parseSource(src, { keepTs: true }),
    );
    const fps = files.map((file) => fnFingerprints(src, file));
    const record = getSourceRecord(src);
    const fpKeys = () =>
      [...record.factKeys()].filter((key) => key.startsWith("key:fnFingerprints:v2:"));
    expect(fpKeys()).toHaveLength(MAX_FN_FP_VARIANT_FACTS);
    // Drop the MRU variant behind fn-fp's back (stale entry sits at the tail).
    const keys = fpKeys();
    if (!record.deleteFact(keys[keys.length - 1])) throw new Error("expected fact to exist");
    const another = parseSource(src, { keepTs: true });
    fnFingerprints(src, another);
    // The stale LRU entry must be dropped instead of evicting the LRU live fact.
    expect(fpKeys()).toHaveLength(MAX_FN_FP_VARIANT_FACTS);
    expect(fnFingerprints(src, files[0])).toBe(fps[0]);
  });
});

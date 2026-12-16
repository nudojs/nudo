import { describe, it, expect, beforeEach } from "vitest";
import {
  getParseSourceCacheSize,
  parseSource,
  resetParseSourceCache,
  transpileSource,
} from "../index.ts";
import {
  SOURCE_RECORD_MAX_BYTES,
  estimateAstBytes,
  estimateFactBytes,
  getSourceRecord,
  getSourceRecordPoolStats,
  peekSourceRecord,
  resetSourceRecordPool,
} from "../key/source-record.ts";
import {
  maskCommentsAndStrings,
  maskStringsKeepComments,
  scanStringLiterals,
  stripCommentsAndStrings,
  stripStringsKeepComments,
} from "../format/code-text.ts";
import { fnFingerprints, resetFnFpCache } from "../key/fn-fp.ts";
import { resetHashSourceCache } from "../key/hash-source.ts";
import { derivedSourceEscapes, setSourceEscapeDeriver } from "../exec/run.ts";

beforeEach(() => {
  setSourceEscapeDeriver(undefined);
  resetSourceRecordPool();
  resetParseSourceCache();
  resetFnFpCache();
  resetHashSourceCache();
});

describe("SourceRecord content identity and lazy facts", () => {
  it("keys by source content, retains one source string and computes facts once", () => {
    const src = "const x = 1;\n";
    const copy = ` ${src}`.slice(1);
    const a = getSourceRecord(src);
    const b = getSourceRecord(copy);
    expect(b).toBe(a);
    expect(a.hash).toBe(b.hash);
    expect(a.source).toBe(src);

    let computes = 0;
    const first = a.getFact("test:fact", (record) => {
      computes++;
      return record.source.length;
    });
    const second = b.getFact("test:fact", () => {
      computes++;
      return -1;
    });
    expect(first).toBe(src.length);
    expect(second).toBe(first);
    expect(computes).toBe(1);

    // cached null/undefined are real hits, distinct from absence
    a.setFact<null>("test:null", null);
    expect(a.getFact<null>("test:null", () => null)).toBeNull();
    expect(a.hasFact("test:null")).toBe(true);
    expect(a.deleteFact("test:null")).toBe(true);
    expect(a.hasFact("test:null")).toBe(false);
  });
});

describe("parseSource variants in the shared record pool", () => {
  it("does not cross-contaminate parse modes, filename classes or AST shapes", () => {
    const ifaceSrc =
      "interface Box<T> { v: T }\nexport function unbox<T>(b: Box<T>): T { return b.v; }\n";
    const shared = parseSource(ifaceSrc, { keepTs: true, shared: true });
    const stripped = parseSource(ifaceSrc);
    expect(shared).not.toBe(stripped);
    expect(shared.program.body.some((s) => s.type === "TSInterfaceDeclaration")).toBe(true);
    expect(stripped.program.body.some((s) => s.type === "TSInterfaceDeclaration")).toBe(false);
    expect(parseSource(ifaceSrc, { keepTs: true, shared: true })).toBe(shared);
    expect(parseSource(ifaceSrc)).toBe(stripped);

    const annotationSrc = "function id(x: string): string { return x; }\n";
    const strippedFn = parseSource(annotationSrc);
    const annotated = parseSource(annotationSrc, { preserveTypeAnnotations: true });
    expect(annotated).not.toBe(strippedFn);
    const fnOf = (file: ReturnType<typeof parseSource>) =>
      file.program.body.find((s) => s.type === "FunctionDeclaration") as
        | { nudoReturnTypeText?: unknown }
        | undefined;
    expect(fnOf(strippedFn)?.nudoReturnTypeText).toBeUndefined();
    expect(fnOf(annotated)?.nudoReturnTypeText).toBe("string");
    expect(parseSource(annotationSrc)).toBe(strippedFn);
    expect(parseSource(annotationSrc, { preserveTypeAnnotations: true })).toBe(annotated);

    const tsOnly = "const x: number = 1;\n";
    const tsAst = parseSource(tsOnly, { filename: "/t/a.ts" });
    expect(parseSource(tsOnly, { filename: "/t/other.ts" })).toBe(tsAst);
    expect(() => parseSource(tsOnly, { filename: "/t/a.js" })).toThrow();
    // failed JS-mode parse does not poison or evict the cached TS AST
    expect(parseSource(tsOnly, { filename: "/t/a.ts" })).toBe(tsAst);

    const moduleSrc = "module.exports = 1;\n";
    const cjs = parseSource(moduleSrc, { filename: "/t/x.cjs" });
    const mjs = parseSource(moduleSrc, { filename: "/t/x.mjs" });
    expect(cjs).not.toBe(mjs);
    expect(cjs.program.sourceType).toBe("script");
    expect(mjs.program.sourceType).toBe("module");
    expect(parseSource(moduleSrc, { filename: "/t/y.cjs" })).toBe(cjs);
    expect(parseSource(moduleSrc, { filename: "/t/y.mjs" })).toBe(mjs);

    expect(getParseSourceCacheSize()).toBe(7);
  });

  it("keeps parse cache reset selective and full pool reset clears facts", () => {
    const src = "function f() { return 1; }\n";
    const ast1 = parseSource(src);
    const record = getSourceRecord(src);
    record.setFact("test:extra", { a: 1 });
    // AST fact + cached sourceType fact + test fact; sourceType is not an AST fact.
    expect(record.factCount).toBe(3);
    expect(getSourceRecordPoolStats().entries).toBe(1);
    expect(getParseSourceCacheSize()).toBe(1);

    resetParseSourceCache();
    expect(getParseSourceCacheSize()).toBe(0);
    expect(record.hasFact("test:extra")).toBe(true);
    expect(record.hasFact("parseSource:sourceType:v1:ts:other")).toBe(false);
    expect(record.factCount).toBe(1);

    const ast2 = parseSource(src);
    expect(ast2).not.toBe(ast1);
    expect(getParseSourceCacheSize()).toBe(1);
    expect(record.factCount).toBe(3);

    resetSourceRecordPool();
    expect(getSourceRecordPoolStats()).toMatchObject({
      entries: 0,
      bytes: 0,
      sourceChars: 0,
      factBytes: 0,
    });
    expect(record.hasFact("test:extra")).toBe(false);
    expect(peekSourceRecord(src)).toBeUndefined();
    const fresh = getSourceRecord(src);
    expect(fresh).not.toBe(record);
    expect(fresh.factCount).toBe(0);

    resetSourceRecordPool();
    const solo = "const y = 2;\n";
    parseSource(solo);
    expect(peekSourceRecord(solo)).toBeDefined();
    resetParseSourceCache();
    expect(peekSourceRecord(solo)).toBeUndefined();
  });

  it("resets fn fingerprints without dropping the shared source record's AST fact", () => {
    const src = "function f(x) { return x + 1; }\n";
    const file = parseSource(src);
    const fp1 = fnFingerprints(src, file);
    expect(fnFingerprints(src, file)).toBe(fp1);
    expect(getParseSourceCacheSize()).toBe(1);

    resetFnFpCache();
    expect(getParseSourceCacheSize()).toBe(1);
    const fp2 = fnFingerprints(src, parseSource(src));
    expect(fp2).not.toBe(fp1);
  });

  it("bypasses caching for sources larger than MAX_AST_SOURCE_CHARS", () => {
    const large = `const x = 1;\n// ${"a".repeat(1_050_000)}\n`;
    expect(large.length).toBeGreaterThan(1_000_000);
    const a = parseSource(large);
    expect(getParseSourceCacheSize()).toBe(0);
    expect(peekSourceRecord(large)).toBeUndefined();
    expect(getSourceRecordPoolStats().entries).toBe(0);
    const b = parseSource(large);
    expect(b).not.toBe(a);

    fnFingerprints(large, a);
    expect(peekSourceRecord(large)).toBeUndefined();
  });
});

describe("SourceRecord budget and unified cache ownership", () => {
  it("evicts records from the pool when fact payloads exceed the byte budget", () => {
    const bigFact = Math.floor(SOURCE_RECORD_MAX_BYTES / 3) + 10_000;
    const records = ["source-1", "source-2", "source-3"].map((s) => getSourceRecord(s));
    for (const [index, record] of records.entries()) {
      record.setFact("test:big", { index }, { sizeBytes: bigFact });
    }
    const stats = getSourceRecordPoolStats();
    expect(stats.bytes).toBeLessThanOrEqual(SOURCE_RECORD_MAX_BYTES);
    expect(stats.entries).toBeLessThan(records.length);
    expect(peekSourceRecord("source-1")).toBeUndefined();

    const fresh = getSourceRecord("source-1");
    expect(fresh).not.toBe(records[0]);
    expect(fresh.hasFact("test:big")).toBe(false);
  });

  it("charges AST estimates and source text to the record budget", () => {
    const src = "export function add(a, b) { return a + b; }\n";
    const record = getSourceRecord(src);
    const base = record.estimatedBytes;
    expect(base).toBe(src.length * 2);
    const ast = parseSource(src);
    const astBytes = estimateAstBytes(ast);
    expect(astBytes).toBeGreaterThan(src.length * 2);
    // `export` ⇒ module; the cached sourceType string is charged separately.
    expect(record.estimatedBytes).toBe(base + astBytes + estimateFactBytes("module"));
  });

  it("attaches every migrated cache as facts on one retained source record", () => {
    const src =
      "// @nudo:contract\nfunction isStr(x) { return typeof x === 'string'; }\n" +
      "export function use(x) { return isStr(x) ? x : ''; }\n";
    const ast = parseSource(src);
    stripCommentsAndStrings(src);
    stripStringsKeepComments(src);
    maskCommentsAndStrings(src);
    maskStringsKeepComments(src);
    scanStringLiterals(src);
    fnFingerprints(src, ast);
    transpileSource(src, { source: src });

    const record = getSourceRecord(src);
    expect(record).toBe(peekSourceRecord(src));
    const stats = getSourceRecordPoolStats();
    expect(stats.entries).toBe(1);
    expect(stats.sourceChars).toBe(src.length);
    expect(record.factCount).toBeGreaterThanOrEqual(7);

    const factCount = record.factCount;
    stripCommentsAndStrings(src);
    stripStringsKeepComments(src);
    maskCommentsAndStrings(src);
    maskStringsKeepComments(src);
    scanStringLiterals(src);
    fnFingerprints(src, ast);
    transpileSource(src, { source: src });
    expect(record.factCount).toBe(factCount);
    expect(getSourceRecordPoolStats().entries).toBe(1);
  });
});

describe("source escape deriver fact invalidation", () => {
  it("invalidates derived facts when the registered deriver changes", () => {
    const src = "// @nudo:opaque => number()\nexport const x = f();\n";
    let callsA = 0;
    let callsB = 0;
    const deriverA = (s: string) => {
      callsA++;
      return s === src ? { opaqueOverrides: [] } : undefined;
    };
    setSourceEscapeDeriver(deriverA);
    const a = derivedSourceEscapes(src);
    expect(a).toEqual({ opaqueOverrides: [] });
    expect(derivedSourceEscapes(src)).toBe(a);
    expect(callsA).toBe(1);
    // same deriver reference keeps the cached fact
    setSourceEscapeDeriver(deriverA);
    expect(derivedSourceEscapes(src)).toBe(a);
    expect(callsA).toBe(1);

    const deriverB = (s: string) => {
      callsB++;
      return s === src
        ? { opaqueOverrides: [{ stmtStart: 0, stmtEnd: 1, value: null }] }
        : undefined;
    };
    setSourceEscapeDeriver(deriverB);
    const b = derivedSourceEscapes(src);
    expect(callsB).toBe(1);
    expect(b).not.toBe(a);
    expect(derivedSourceEscapes(src)).toBe(b);
    expect(callsB).toBe(1);
    expect(callsA).toBe(1);

    setSourceEscapeDeriver(undefined);
    expect(derivedSourceEscapes(src)).toBeUndefined();
    expect(peekSourceRecord(src)).toBeUndefined();
  });
});

import { describe, it, expect, beforeEach, vi } from "vitest";

const hashCalls = vi.hoisted(() => ({ count: 0 }));

vi.mock("../key/hash-source.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../key/hash-source.ts")>();
  return {
    ...actual,
    hashSource: (s: string) => {
      hashCalls.count++;
      return actual.hashSource(s);
    },
  };
});

import {
  SOURCE_RECORD_MAX_BYTES,
  SOURCE_RECORD_MAX_ENTRIES,
  countSourceFacts,
  getSourceRecord,
  getSourceRecordPoolStats,
  invalidateSourceFacts,
  peekSourceRecord,
  resetSourceRecordPool,
} from "../key/source-record.ts";
import { hashSource, resetHashSourceCache } from "../key/hash-source.ts";

beforeEach(() => {
  resetSourceRecordPool();
  resetHashSourceCache();
  hashCalls.count = 0;
});

describe("SourceRecord content-indexed pool", () => {
  it("interleaved lookups/peeks/fact reads reuse records without hashing source", () => {
    const sources = Array.from(
      { length: 12 },
      (_, i) => `export function f${i}(x: number) { return x + ${i}; }\n// ${"segment-".repeat(120)}${i}`,
    );
    const records = sources.map((source) => getSourceRecord(source));
    expect(hashCalls.count).toBe(0);
    expect(getSourceRecordPoolStats().entries).toBe(sources.length);

    for (let round = 0; round < 40; round++) {
      for (let i = 0; i < sources.length; i++) {
        const index = (i + round) % sources.length;
        const source = sources[index]!;
        const copy = ` ${source}`.slice(1);
        expect(getSourceRecord(source)).toBe(records[index]);
        expect(peekSourceRecord(copy)).toBe(records[index]);
        expect(getSourceRecord(copy).getFact("test:length", (r) => r.source.length)).toBe(
          source.length,
        );
      }
    }
    expect(hashCalls.count).toBe(0);
    expect(getSourceRecordPoolStats().entries).toBe(sources.length);
    for (const record of records) expect(record.factCount).toBe(1);

    const hashes = records.map((record) => record.hash);
    expect(hashCalls.count).toBe(sources.length);
    expect(hashes.every((hash) => hash.length > 0)).toBe(true);
    expect(new Set(hashes).size).toBe(sources.length);
    expect(records.map((record) => record.hash)).toEqual(hashes);
    expect(hashCalls.count).toBe(sources.length);
    expect(hashSource(sources[0]!)).toBe(hashes[0]);
  });

  it("maps equal content from distinct string instances to one record", () => {
    const base = "const alpha = 1;\nconst beta = 2;\n";
    const copy = ["const alpha = 1;\n", "const beta = 2;\n"].join("");
    const record = getSourceRecord(base);
    expect(peekSourceRecord(copy)).toBe(record);
    expect(getSourceRecord(copy)).toBe(record);
    record.setFact("test:shared", 7);
    expect(getSourceRecord(copy).getFact("test:shared", () => -1)).toBe(7);
    expect(peekSourceRecord(copy)?.factCount).toBe(1);

    const sameLengthOther = "const alpha = 1;\nconst beta = 3;\n";
    const other = getSourceRecord(sameLengthOther);
    expect(other).not.toBe(record);
    expect(other.hasFact("test:shared")).toBe(false);
    expect(getSourceRecordPoolStats().entries).toBe(2);
    expect(hashCalls.count).toBe(0);
  });

  it("peekSourceRecord never creates entries or refreshes LRU order", () => {
    expect(peekSourceRecord("absent")).toBeUndefined();
    expect(getSourceRecordPoolStats().entries).toBe(0);

    const sources = Array.from(
      { length: SOURCE_RECORD_MAX_ENTRIES },
      (_, i) => `peek-lru-${i}`,
    );
    for (const source of sources) getSourceRecord(source);
    expect(peekSourceRecord(sources[0]!)).toBeDefined();
    expect(getSourceRecordPoolStats().entries).toBe(SOURCE_RECORD_MAX_ENTRIES);

    getSourceRecord("peek-lru-overflow");
    expect(getSourceRecordPoolStats().entries).toBe(SOURCE_RECORD_MAX_ENTRIES);
    expect(peekSourceRecord(sources[0]!)).toBeUndefined();
    expect(peekSourceRecord(sources[1]!)).toBeDefined();
    expect(peekSourceRecord("peek-lru-overflow")).toBeDefined();
    expect(hashCalls.count).toBe(0);
  });

  it("refreshes LRU for getSourceRecord hits and direct pooled fact writes", () => {
    const sources = Array.from(
      { length: SOURCE_RECORD_MAX_ENTRIES },
      (_, i) => `touch-lru-${i}`,
    );
    const records = sources.map((source) => getSourceRecord(source));

    getSourceRecord(sources[0]!).getFact("test:value", () => 1);
    getSourceRecord("touch-lru-extra-1");
    expect(peekSourceRecord(sources[0]!)).toBe(records[0]);
    expect(peekSourceRecord(sources[1]!)).toBeUndefined();

    // Direct fact writes on a pooled non-MRU record must still refresh LRU.
    records[2]!.setFact("test:direct", 2);
    getSourceRecord("touch-lru-extra-2");
    expect(peekSourceRecord(sources[2]!)).toBe(records[2]);
    expect(peekSourceRecord(sources[3]!)).toBeUndefined();
  });

  it("tracks recency across multiple distinct touches before eviction", () => {
    const sources = Array.from(
      { length: SOURCE_RECORD_MAX_ENTRIES },
      (_, i) => `order-lru-${i}`,
    );
    const first = getSourceRecord(sources[0]!);
    getSourceRecord(sources[1]!);
    first.setFact("test:order", 1);

    for (let i = 0; i < SOURCE_RECORD_MAX_ENTRIES - 2; i++) {
      getSourceRecord(`order-lru-extra-${i}`);
    }
    expect(peekSourceRecord(sources[0]!)).toBe(first);
    expect(peekSourceRecord(sources[1]!)).toBeDefined();
    expect(peekSourceRecord(sources[2]!)).toBeUndefined();

    getSourceRecord("order-lru-extra-last");
    expect(peekSourceRecord(sources[1]!)).toBeUndefined();
    expect(peekSourceRecord(sources[0]!)).toBe(first);
  });

  it("evicts by fact byte budget while preserving LRU ordering", () => {
    const bigFact = Math.floor(SOURCE_RECORD_MAX_BYTES / 2) - 1_000;
    const a = getSourceRecord("bytes-a");
    const b = getSourceRecord("bytes-b");
    const c = getSourceRecord("bytes-c");
    a.setFact("test:big", { which: "a" }, { sizeBytes: bigFact });
    b.setFact("test:big", { which: "b" }, { sizeBytes: bigFact });
    expect(getSourceRecordPoolStats().entries).toBe(3);
    c.setFact("test:big", { which: "c" }, { sizeBytes: bigFact });

    const stats = getSourceRecordPoolStats();
    expect(stats.bytes).toBeLessThanOrEqual(SOURCE_RECORD_MAX_BYTES);
    expect(stats.entries).toBe(2);
    expect(peekSourceRecord("bytes-a")).toBeUndefined();
    expect(peekSourceRecord("bytes-b")).toBe(b);
    expect(peekSourceRecord("bytes-c")).toBe(c);
  });

  it("invalidates matching facts, evicts empty records, and resets the pool", () => {
    const a = getSourceRecord("facts-a");
    const b = getSourceRecord("facts-b");
    a.setFact("keep:1", 1, { sizeBytes: 10 });
    a.setFact("drop:1", 2, { sizeBytes: 20 });
    b.setFact("drop:2", 3, { sizeBytes: 30 });
    expect(countSourceFacts("drop:")).toBe(2);
    expect(countSourceFacts("keep:")).toBe(1);

    invalidateSourceFacts("drop:");
    expect(countSourceFacts("drop:")).toBe(0);
    expect(countSourceFacts("keep:")).toBe(1);
    expect(a.hasFact("keep:1")).toBe(true);
    expect(a.hasFact("drop:1")).toBe(false);
    expect(peekSourceRecord("facts-b")).toBeUndefined();
    expect(getSourceRecordPoolStats().entries).toBe(1);
    expect(getSourceRecordPoolStats().factBytes).toBe(10);

    resetSourceRecordPool();
    expect(a.factCount).toBe(0);
    expect(a.hasFact("keep:1")).toBe(false);
    expect(peekSourceRecord("facts-a")).toBeUndefined();
    expect(getSourceRecordPoolStats()).toMatchObject({
      entries: 0,
      bytes: 0,
      sourceBytes: 0,
      factBytes: 0,
    });
    const fresh = getSourceRecord("facts-a");
    expect(fresh).not.toBe(a);
    expect(fresh.factCount).toBe(0);
  });

  it("leaves oversized sources unpooled and bypassed", () => {
    const oversized = "a".repeat(Math.floor(SOURCE_RECORD_MAX_BYTES / 2) + 1);
    const first = getSourceRecord(oversized);
    expect(first.estimatedBytes).toBeGreaterThan(SOURCE_RECORD_MAX_BYTES);
    expect(peekSourceRecord(oversized)).toBeUndefined();
    expect(getSourceRecordPoolStats()).toMatchObject({
      entries: 0,
      bytes: 0,
      sourceBytes: 0,
      factBytes: 0,
    });
    const second = getSourceRecord(oversized);
    expect(second).not.toBe(first);
    expect(peekSourceRecord(oversized)).toBeUndefined();
    expect(hashCalls.count).toBe(0);
  });
});

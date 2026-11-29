import { describe, it, expect, beforeEach } from "vitest";
import {
  parseSource,
  resetParseSourceCache,
  getParseSourceCacheSize,
} from "../index.ts";

const SRC = "function add(a, b) { return a + b; }\n";

beforeEach(() => {
  resetParseSourceCache();
});

describe("parseSource AST LRU", () => {
  it("returns same File for identical source", () => {
    const a = parseSource(SRC);
    const b = parseSource(SRC);
    expect(b).toBe(a);
    expect(getParseSourceCacheSize()).toBe(1);
  });

  it("misses when source changes", () => {
    const a = parseSource(SRC);
    const b = parseSource(SRC + "\n// t\n");
    expect(b).not.toBe(a);
    expect(getParseSourceCacheSize()).toBe(2);
  });

  it("does not cache errorRecovery parses", () => {
    parseSource(SRC, { errorRecovery: true });
    expect(getParseSourceCacheSize()).toBe(0);
    parseSource(SRC);
    expect(getParseSourceCacheSize()).toBe(1);
  });

  it("LRU evicts oldest beyond cap", () => {
    const first = parseSource(`${SRC}// 0\n`);
    let last: ReturnType<typeof parseSource> | undefined;
    for (let i = 1; i < 270; i++) {
      last = parseSource(`${SRC}// ${i}\n`);
    }
    expect(getParseSourceCacheSize()).toBeLessThanOrEqual(256);
    // 最老的已淘汰（重新解析得到新对象）；最新的仍在
    expect(parseSource(`${SRC}// 0\n`)).not.toBe(first);
    expect(last).toBeDefined();
    expect(parseSource(`${SRC}// 269\n`)).toBe(last);
  });
});

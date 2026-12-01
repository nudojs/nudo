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
    for (let i = 1; i < 530; i++) {
      last = parseSource(`${SRC}// ${i}\n`);
    }
    expect(getParseSourceCacheSize()).toBeLessThanOrEqual(512);
    // 最老的已淘汰（重新解析得到新对象）；最新的仍在
    expect(parseSource(`${SRC}// 0\n`)).not.toBe(first);
    expect(last).toBeDefined();
    expect(parseSource(`${SRC}// 529\n`)).toBe(last);
  });

  it("keepTs parses stay out of the cache unless the caller declares read-only use (shared)", () => {
    const ts = "interface Box<T> { v: T }\nexport function unbox<T>(b: Box<T>): T { return b.v; }\n";
    // 缺省不缓存（发射面会就地改写解析结果：migrate 的 stripTsToJs）
    const a = parseSource(ts, { keepTs: true });
    expect(parseSource(ts, { keepTs: true })).not.toBe(a);
    expect(getParseSourceCacheSize()).toBe(0);
    // 只读消费方声明 shared ⇒ 同一棵树
    const shared = parseSource(ts, { keepTs: true, shared: true });
    expect(parseSource(ts, { keepTs: true, shared: true })).toBe(shared);
    expect(getParseSourceCacheSize()).toBe(1);
    // 与剥除 AST 是两棵树、两个条目：剥除树上没有 interface 语句
    const stripped = parseSource(ts);
    expect(stripped).not.toBe(shared);
    expect(getParseSourceCacheSize()).toBe(2);
    expect(stripped.program.body.some((s) => s.type === "TSInterfaceDeclaration")).toBe(false);
    expect(shared.program.body.some((s) => s.type === "TSInterfaceDeclaration")).toBe(true);
    // errorRecovery 恒不缓存，shared 不改变这一点
    parseSource(ts, { keepTs: true, shared: true, errorRecovery: true });
    expect(getParseSourceCacheSize()).toBe(2);
  });
});

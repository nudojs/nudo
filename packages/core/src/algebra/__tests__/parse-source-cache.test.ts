import { describe, it, expect, beforeEach } from "vitest";
import {
  parseSource,
  resetParseSourceCache,
  getParseSourceCacheSize,
} from "../index.ts";
import {
  getSourceRecord,
  peekSourceRecord,
  type SourceFactOptions,
  type SourceRecord,
} from "../key/source-record.ts";

const SRC = "function add(a, b) { return a + b; }\n";
const SOURCE_TYPE_PREFIX = "parseSource:sourceType:v1:";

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

describe("parseSource sourceType fact cache", () => {
  it("computes sourceType once per source variant and shares it across AST shapes", () => {
    const src = "module.exports = function f() { return 1; };\n";
    const record = getSourceRecord(src);
    const originalGetFact = record.getFact;
    const callOriginal = originalGetFact.bind(record) as <T>(
      key: string,
      compute: (r: SourceRecord) => T,
      opts?: SourceFactOptions<T>,
    ) => T;
    let sourceTypeComputes = 0;
    record.getFact = function <T>(
      key: string,
      compute: (r: SourceRecord) => T,
      opts?: SourceFactOptions<T>,
    ): T {
      if (!key.startsWith(SOURCE_TYPE_PREFIX)) {
        return callOriginal(key, compute, opts);
      }
      return callOriginal(
        key,
        (r: SourceRecord) => {
          sourceTypeComputes++;
          return compute(r);
        },
        opts,
      );
    };
    try {
      const stripped = parseSource(src);
      expect(stripped.program.sourceType).toBe("script");
      expect(sourceTypeComputes).toBe(1);
      expect(getParseSourceCacheSize()).toBe(1);
      expect([...record.factKeys()].filter((k) => k.startsWith(SOURCE_TYPE_PREFIX))).toEqual([
        `${SOURCE_TYPE_PREFIX}ts:other`,
      ]);

      // keepTs and annotated shapes reuse the cached sourceType (no re-mask).
      parseSource(src, { keepTs: true, shared: true });
      parseSource(src, { preserveTypeAnnotations: true });
      expect(sourceTypeComputes).toBe(1);
      expect(getParseSourceCacheSize()).toBe(3);
      expect([...record.factKeys()].filter((k) => k.startsWith(SOURCE_TYPE_PREFIX))).toEqual([
        `${SOURCE_TYPE_PREFIX}ts:other`,
      ]);
      // 3 AST facts + 1 sourceType fact; repeated calls add no facts.
      expect(record.factCount).toBe(4);
      parseSource(src, { keepTs: true, shared: true });
      expect(record.factCount).toBe(4);
      expect(parseSource(src, { keepTs: true, shared: true })).toBe(
        parseSource(src, { keepTs: true, shared: true }),
      );
      expect(sourceTypeComputes).toBe(1);
    } finally {
      record.getFact = originalGetFact;
    }
  });

  it("keys sourceType by mode/ext class and preserves extension and marker semantics", () => {
    const marker = "module.exports = 1;\n";
    const jsAst = parseSource(marker, { filename: "/t/a.js" });
    const tsAst = parseSource(marker, { filename: "/t/a.ts" });
    const cjsAst = parseSource(marker, { filename: "/t/a.cjs" });
    const mjsAst = parseSource(marker, { filename: "/t/a.mjs" });
    expect(jsAst.program.sourceType).toBe("script");
    expect(tsAst.program.sourceType).toBe("script");
    expect(cjsAst.program.sourceType).toBe("script");
    expect(mjsAst.program.sourceType).toBe("module");
    // Same source/mode/class filenames share both AST and sourceType facts.
    expect(parseSource(marker, { filename: "/t/b.ts" })).toBe(tsAst);
    expect(parseSource(marker, { filename: "/t/b.js" })).toBe(jsAst);
    expect(parseSource(marker, { filename: "/t/b.cjs" })).toBe(cjsAst);
    expect(parseSource(marker, { filename: "/t/b.mjs" })).toBe(mjsAst);
    const keys = [...getSourceRecord(marker).factKeys()].filter((k) =>
      k.startsWith(SOURCE_TYPE_PREFIX),
    );
    expect(keys.sort()).toEqual([
      `${SOURCE_TYPE_PREFIX}js:cjs`,
      `${SOURCE_TYPE_PREFIX}js:mjs`,
      `${SOURCE_TYPE_PREFIX}js:other`,
      `${SOURCE_TYPE_PREFIX}ts:other`,
    ]);
    // Only AST facts are counted by getParseSourceCacheSize (4 above).
    expect(getParseSourceCacheSize()).toBe(4);

    // Extension bias: cts/cjs force script unless ESM syntax is present;
    // mts/mjs force module even with CJS markers.
    expect(parseSource("exports.f = () => 1;\n", { filename: "/t/a.cts" }).program.sourceType).toBe(
      "script",
    );
    expect(parseSource("const x = 1;\n", { filename: "/t/a.mts" }).program.sourceType).toBe(
      "module",
    );
    expect(
      parseSource("export function f() {}\n", { filename: "/t/a.cjs" }).program.sourceType,
    ).toBe("module");

    // Source markers ignore comments, strings and regex literals.
    expect(
      parseSource(`const s = "module.exports = 1; require('x')";\n`, {
        filename: "/t/a.js",
      }).program.sourceType,
    ).toBe("module");
    expect(
      parseSource(`// module.exports = 1;\nconst x = 1;\n`, { filename: "/t/a.ts" })
        .program.sourceType,
    ).toBe("module");
    expect(
      parseSource("const re = /export\\s+default/;\nmodule.exports = re;\n", {
        filename: "/t/a.js",
      }).program.sourceType,
    ).toBe("script");
  });

  it("masking preserves newlines in comments and code islands inside templates", () => {
    const cjs = [
      "/*",
      ' * import x from "y";',
      " */",
      "const v = `",
      '${require("dep")}',
      "`;",
    ].join("\n");
    expect(parseSource(cjs, { filename: "/t/a.ts" }).program.sourceType).toBe("script");

    const esmOnlyInTemplate = "const s = `\nexport const x = 1;\n`;\n";
    expect(parseSource(esmOnlyInTemplate, { filename: "/t/a.js" }).program.sourceType).toBe(
      "module",
    );

    const multilineCommentExport = "/*\nimport x from 'y';\n*/\nconst x = 1;\n";
    expect(parseSource(multilineCommentExport, { filename: "/t/a.js" }).program.sourceType).toBe(
      "module",
    );
  });

  it("does not create pooled sourceType facts for bypassed parses", () => {
    expect(parseSource(SRC, { errorRecovery: true }).program.sourceType).toBe("module");
    expect(peekSourceRecord(SRC)).toBeUndefined();
    expect(getParseSourceCacheSize()).toBe(0);

    const large = `const x = 1;\n// ${"a".repeat(1_050_000)}\n`;
    expect(parseSource(large).program.sourceType).toBe("module");
    expect(peekSourceRecord(large)).toBeUndefined();
    expect(getParseSourceCacheSize()).toBe(0);
  });
});

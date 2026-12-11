import {describe, it, expect} from "vitest";
import {mkdtempSync, writeFileSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {draftContract, collectParamBodyAccesses} from "../contract-draft.ts";
import {transpileSource} from "@nudojs/core";
import {analyzeFile} from "../../analyzer.ts";

describe("Draft Class.method + continue-path", () => {
  it("drafts Class.method as Class_method export", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-draft-cls-"));
    try {
      const file = join(dir, "cls.js");
      writeFileSync(
        file,
        `export class Counter {
  inc(n) { return n + 1; }
}
`,
      );
      const r = await draftContract(file);
      const entry = r.entries.find((e) => e.fn === "Counter.inc");
      expect(entry).toBeDefined();
      expect(r.draftSource).toContain("export const Counter_inc = ");
      expect(r.draftSource).not.toContain("export const Counter.inc = ");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("collectParamBodyAccesses walks class methods", () => {
    const map = collectParamBodyAccesses(`export class U {
  greet(user) { return user.name; }
}
`);
    expect(map.has("U.greet")).toBe(true);
  });

  it("transpile still emits rest destructure after restore", () => {
    expect(transpileSource(`function f(o){ const {a,...r}=o; return r; }`)).toContain("$objRest");
  });

  it("字符串键类方法的草稿逐字节不变：平铺 `Class_method` 导出 + 袋提示行（对照）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-draft-flat-"));
    try {
      const file = join(dir, "flat.js");
      writeFileSync(
        file,
        `export class Bag {
  size() { return 1; }
}
`,
      );
      const lines = (await draftContract(file)).draftSource.split("\n");
      expect(lines).toContain(`export const Bag_size = fn({});`);
      expect(
        lines,
      ).toContain(
        `//   sidecar key may also be written as \`Bag.size\` / a class-named bag: export const Bag = { size: … }`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Draft well-known symbol 键类方法（类名袋）", () => {
  // 引擎把 `[Symbol.iterator]()` 类方法登记成 `Bag.@@iterator`。`@@` 不是绑定名
  // 字符 ⇒ 平铺的 `export const Bag_@@iterator` / 袋里的裸键 `@@iterator` 都不是
  // 合法 JS；原样接受草稿必须每个条目都绑定 ⇒ 草稿直接给**类名袋的字符串键**
  // 形态（加载器认 `"@@iterator"` 与 `[Symbol.iterator]` 两种袋键）。
  /** 写源 → 起草 → 草稿**原样**落成正式侧车 → 再分析（端到端：接受即绑定） */
  async function acceptVerbatim(src: string) {
    const dir = mkdtempSync(join(tmpdir(), "nudo-draft-sym-"));
    try {
      const file = join(dir, "lib.js");
      writeFileSync(file, src);
      const r = await draftContract(file);
      writeFileSync(r.sidecarPath, r.draftSource);
      return { r, after: analyzeFile(file, src) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const unbound = (a: { diagnostics: { code?: string; message: string }[] }) =>
    a.diagnostics.filter((d) => d.code === "nudo:contract-entry-only").map((d) => d.message);

  it("单个方法：草稿是 `export const Bag = { \"@@iterator\": fn({}) };`，原样落盘即绑定", async () => {
    const { r, after } = await acceptVerbatim(
      `export class Bag {
  xs = [1, 2];
  [Symbol.iterator]() { return this.xs[Symbol.iterator](); }
}
`,
    );
    expect(r.entries.find((e) => e.fn === "Bag.@@iterator")?.skipped).toBeUndefined();
    expect(r.draftSource).toContain(`export const Bag = { "@@iterator": fn({}) };`);
    expect(r.draftSource).not.toContain("Bag_@@iterator");
    expect(unbound(after)).toEqual([]);
  });

  it("同一类的多个 symbol 键方法进同一个袋（不产生两个同名导出），全部绑定", async () => {
    const { r, after } = await acceptVerbatim(
      `export class Bag {
  [Symbol.iterator]() { return [1][Symbol.iterator](); }
  [Symbol.toStringTag]() { return "Bag"; }
}
`,
    );
    expect(r.draftSource).toContain(
      `export const Bag = {\n  "@@iterator": fn({}),\n  "@@toStringTag": fn({}),\n};`,
    );
    // 恰好一条袋导出语句（提示行以 `//` 开头，不计）
    expect(r.draftSource.split("\n").filter((l) => l.startsWith("export const Bag "))).toHaveLength(1);
    expect(unbound(after)).toEqual([]);
  });

  it("类名与 builder import 撞名时袋走别名导出（身份仍是类名），照样绑定", async () => {
    const { r, after } = await acceptVerbatim(
      `export class fn {
  [Symbol.iterator]() { return [1][Symbol.iterator](); }
}
`,
    );
    expect(r.draftSource).toContain(`const _nudo_1 = { "@@iterator": fn({}) };`);
    expect(r.draftSource).toContain(`export { _nudo_1 as fn };`);
    expect(unbound(after)).toEqual([]);
  });

  it("提示行给出 symbol 键的两种合法袋写法（不再是非法的裸 @@iterator 键）", async () => {
    const { r } = await acceptVerbatim(
      `export class Bag {
  [Symbol.iterator]() { return [1][Symbol.iterator](); }
}
`,
    );
    const lines = r.draftSource.split("\n");
    expect(
      lines,
    ).toContain(
      `//   sidecar key may also be written as \`Bag[Symbol.iterator]\` / a class-named bag with the symbol key: export const Bag = { [Symbol.iterator]: … }`,
    );
    expect(lines.some((l) => l.includes("{ @@iterator"))).toBe(false);
  });
});

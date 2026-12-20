/**
 * contract --from-dts：TypeScript 声明 → 可审阅契约草稿（不执法）。
 */
import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  dtsToContractDraft,
  dtsPathToContractDraft,
  formatDtsContractDraft,
} from "../dts-contract-draft.ts";

/** root 对 chmod 000 免疫，真实 EACCES 用例无法生效 */
const isRoot = process.geteuid?.() === 0;

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("dtsToContractDraft", () => {
  it("projects function params/return to fn() DSL with names", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-from-dts-"));
    dirs.push(dir);
    const dts = join(dir, "math.d.ts");
    writeFileSync(
      dts,
      `export declare function lineTotal(price: number, qty: number): number;
export declare function formatMoney(cents: number): string;
export declare function applyCoupon(total: number, percent: number): number;
`,
      "utf-8",
    );
    const draft = dtsToContractDraft([dts], "math");
    expect(draft.draftSource).toContain("@nudo:draft");
    expect(draft.draftSource).toContain("NOT a sidecar contract");
    expect(draft.draftSource).toContain("fn({ price: number(), qty: number() }, number())");
    expect(draft.draftSource).toContain("fn({ cents: number() }, string())");
    expect(draft.draftSource).toContain("export const lineTotal");
    expect(draft.draftSource).not.toContain("export default fn");
  });

  it("projects shapes and leaves unmodeled as any() with notes", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-from-dts2-"));
    dirs.push(dir);
    const dts = join(dir, "cart.d.ts");
    writeFileSync(
      dts,
      `export type Item = { sku: string; price: number; qty?: number };
export declare function cartTotal(items: Item[], couponPercent?: number): number;
export declare function weird(x: SomeCustomBrand): void;
`,
      "utf-8",
    );
    const draft = dtsToContractDraft([dts], "cart");
    expect(draft.draftSource).toContain("export const cartTotal");
    expect(draft.draftSource).toMatch(/array\(/);
    expect(draft.draftSource).toContain("couponPercent:");
    expect(draft.draftSource).toContain("weird");
  });

  it("rest 形参与同类型普通形参同口径投影元素类型（BUG-146）", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-from-dts-rest-"));
    dirs.push(dir);
    const dts = join(dir, "q.d.ts");
    writeFileSync(
      dts,
      `export function gamma(...rest: string[]): number;
export function plain(a: string[]): number;
export function tally(...counts: number[]): number;
`,
      "utf-8",
    );
    const draft = dtsToContractDraft([dts], "q");
    // rest 的注解本身就是数组类型 ⇒ 元素约束必须保真（旧实现早退成 array(any())）
    expect(draft.draftSource).toContain("export const gamma = fn({ rest: array(string()) }, number())");
    expect(draft.draftSource).toContain("export const tally = fn({ counts: array(number()) }, number())");
    // 非 rest 的同类型形参口径不变
    expect(draft.draftSource).toContain("export const plain = fn({ a: array(string()) }, number())");
    // 整槽不得再落成元素域无约束的 array(any())
    expect(draft.draftSource).not.toContain("array(any())");
    // rest 位不再被记为 skipped
    expect(draft.stats.exports).toBe(3);
    expect(draft.stats.skipped).toBe(0);
  });

  it("dtsPathToContractDraft walks a directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-from-dts3-"));
    dirs.push(dir);
    writeFileSync(join(dir, "a.d.ts"), `export declare function a(x: number): void;\n`, "utf-8");
    const draft = dtsPathToContractDraft(dir, "pkg");
    expect(draft.files.length).toBe(1);
    expect(draft.stats.exports).toBe(1);
    expect(draft.draftSource).toContain("export const a");
  });

  it("BUG-178 readonly 数组的两种拼写都保留元素约束", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-from-dts-ro-"));
    dirs.push(dir);
    const dts = join(dir, "ro.d.ts");
    writeFileSync(
      dts,
      `export declare function sum(xs: readonly number[]): number;
export declare function sum2(xs: ReadonlyArray<number>): number;
`,
      "utf-8",
    );
    const draft = dtsToContractDraft([dts], "ro");
    expect(draft.draftSource).toContain("export const sum = fn({ xs: array(number()) }, number())");
    expect(draft.draftSource).toContain("export const sum2 = fn({ xs: array(number()) }, number())");
    expect(draft.draftSource).not.toContain("unmodeled type");
  });

  it("dtsPathToContractDraft: 入口不存在（ENOENT）→ 空草稿，不抛", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-from-dts-miss-"));
    dirs.push(dir);
    const draft = dtsPathToContractDraft(join(dir, "nope.d.ts"), "miss");
    expect(draft.files).toEqual([]);
    expect(draft.stats.files).toBe(0);
  });

  it.runIf(!isRoot)("dtsPathToContractDraft: 顶层入口 stat EACCES（父目录 000）→ 上抛", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-from-dts-eacces-"));
    dirs.push(dir);
    mkdirSync(join(dir, "locked"));
    writeFileSync(join(dir, "locked", "a.d.ts"), `export declare function a(x: number): void;\n`, "utf-8");
    chmodSync(join(dir, "locked"), 0o000);
    try {
      // 顶层入口自身在锁定目录内：stat 需要父目录可执行 → EACCES 上抛
      // （harvester CLI 面有顶层 catch 收口；不得折叠成「无入口」）
      expect(() => dtsPathToContractDraft(join(dir, "locked", "a.d.ts"), "locked")).toThrowError(
        /EACCES/,
      );
    } finally {
      chmodSync(join(dir, "locked"), 0o755);
    }
  });
});

describe("formatDtsContractDraft header discipline", () => {
  it("never claims to be a loaded sidecar", () => {
    const src = formatDtsContractDraft("x", ["x.d.ts"], [
      { name: "f", dsl: "fn({ x: number() }, number())", kind: "function" },
    ]);
    expect(src).toContain("NOT a sidecar contract");
    expect(src).toContain("copy it");
    expect(src).toContain("export const f = fn({ x: number() }, number())");
  });
});

describe("dtsToContractDraft：namespace 成员", () => {
  const nsLine = (draft: string): string =>
    draft.split("\n").find((l) => l.startsWith("export const "))!;

  it("ambient（.d.ts）里成员隐式导出：不写 export 与写 export 的草稿正文逐字相等（嵌套 namespace 同理）", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-from-dts-ns-"));
    dirs.push(dir);
    const body = (exported: boolean): string => {
      const e = exported ? "export " : "";
      return [
        "export declare namespace NS {",
        `  ${e}const v: number;`,
        `  ${e}function fn(x: string): void;`,
        `  ${e}namespace Inner {`,
        `    ${e}const w: string;`,
        "  }",
        "}",
        "",
      ].join("\n");
    };
    const amb = join(dir, "amb.d.ts");
    const explicit = join(dir, "explicit.d.ts");
    writeFileSync(amb, body(false), "utf-8");
    writeFileSync(explicit, body(true), "utf-8");
    const a = dtsToContractDraft([amb], "amb");
    const b = dtsToContractDraft([explicit], "explicit");
    expect(nsLine(a.draftSource)).toBe(
      "export const NS = shape({ v: number(), fn: fn({ x: string() }, any()), Inner: shape({ w: string() }) });",
    );
    expect(nsLine(a.draftSource)).toBe(nsLine(b.draftSource));
    expect(a.stats.skipped).toBe(0);
    expect(b.stats.skipped).toBe(0);
  });

  it("投影不出的运行时成员不静默：点名成员，该导出计入 skipped；类型声明成员不算运行时成员", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-from-dts-ns2-"));
    dirs.push(dir);
    const dts = join(dir, "box.d.ts");
    writeFileSync(
      dts,
      [
        "export declare namespace Box {",
        "  interface Tag { name: string }",
        "  class Item { kind: string; }",
        "  const v: number;",
        "}",
        "",
      ].join("\n"),
      "utf-8",
    );
    const draft = dtsToContractDraft([dts], "box");
    expect(nsLine(draft.draftSource)).toBe("export const Box = shape({ v: number() });");
    expect(draft.draftSource).toContain("namespace member 'Item'");
    expect(draft.draftSource).not.toContain("namespace member 'Tag'");
    expect(draft.exports[0]?.partial).toBe(true);
    expect(draft.stats.skipped).toBe(1);
  });
});

describe("dtsToContractDraft：可选位与声明扩展名", () => {
  it("无类型标注的可选/默认形参仍保留 .optional()（不能比 TS 更严）", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-from-dts-opt-"));
    dirs.push(dir);
    const dts = join(dir, "opt.d.ts");
    writeFileSync(
      dts,
      "export declare function format(value: string, options?): string;\n" +
        "export declare function withDefault(value: string, options = {}): string;\n",
      "utf-8",
    );
    const draft = dtsToContractDraft([dts], "opt");
    expect(draft.draftSource).toContain(
      "export const format = fn({ value: string(), options: any().optional() }, string());",
    );
    expect(draft.draftSource).toContain(
      "export const withDefault = fn({ value: string(), options: any().optional() }, string());",
    );
  });

  it("目录模式收集 .d.mts / .d.cts 声明（不再只认 .d.ts）", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-from-dts-exts-"));
    dirs.push(dir);
    mkdirSync(join(dir, "types"));
    writeFileSync(join(dir, "types", "a.d.ts"), "export declare function a(x: number): number;\n");
    writeFileSync(join(dir, "types", "b.d.mts"), "export declare function b(x: string): string;\n");
    writeFileSync(join(dir, "types", "c.d.cts"), "export declare function c(x: boolean): boolean;\n");
    const draft = dtsPathToContractDraft(join(dir, "types"), "types");
    expect(draft.files.map((f) => f.split("/").pop())).toEqual(["a.d.ts", "b.d.mts", "c.d.cts"]);
    expect(draft.draftSource).toContain("export const b = fn({ x: string() }, string());");
    expect(draft.draftSource).toContain("export const c = fn({ x: boolean() }, boolean());");
    expect(draft.stats.files).toBe(3);
    expect(draft.stats.exports).toBe(3);
  });
});

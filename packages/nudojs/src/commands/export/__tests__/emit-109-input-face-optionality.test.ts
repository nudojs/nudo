/**
 * 契约级 ∪ 声明级默认值的入参可选性在 dts 面必须保真。
 *
 * 形参**声明级带默认值**（`f(a = 1)`）却有参数契约时，dts 面只取契约级
 * 可选性（契约没写 `optional` ⇒ 必填）⇒ 发布出去的入参面**拒绝实现允许的
 * 零参调用**（`f()`：TS2554），而同一份源码的 `nudo check` 签名面说该位可省。
 * 判据：契约级 ∪ 声明级默认值。
 *
 * 本文件放在产物面实现旁边（`packages/nudojs/src/commands/export/`）：dts 面
 * 走 `dtsFaceEntry` 的独立投影路径。
 */
import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveContract } from "@nudojs/core";
import { analyzeFileAsync, type FunctionAnalysis } from "@nudojs/service";
import { projectModuleDts } from "@nudojs/service/emit";
import { buildEffectiveContractOptions } from "../selection.ts";
import { dtsFaceEntry } from "../dts-face.ts";

/** 临时工程（侧车 `.nudo.js` 要真在磁盘上才解析得到） */
function project(files: Record<string, string>, entry: string): { filePath: string; source: string } {
  const dir = mkdtempSync(join(tmpdir(), "nudo-bug-108-109-"));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content.endsWith("\n") ? content : content + "\n", "utf-8");
  }
  return { filePath: join(dir, entry), source: files[entry]! };
}

type Face = {
  fn: FunctionAnalysis;
  dts: string;
};

/** 按 `nudo export --format dts` 的产品面路径取 dts 入参面 */
async function faceOf(
  files: Record<string, string>,
  entry: string,
  fnName: string,
): Promise<Face> {
  const { filePath, source } = project(files, entry);
  const result = await analyzeFileAsync(
    filePath,
    source,
    undefined,
    undefined,
    undefined,
    "none",
  );
  const fn = result.functions.find((f) => f.name === fnName);
  if (!fn) throw new Error(`function ${fnName} not analysed`);
  const eff = effectiveContract(source, fnName, buildEffectiveContractOptions(filePath));
  const dtsEntry = dtsFaceEntry(fn, fnName, eff, source, filePath, undefined, undefined);
  const dts = projectModuleDts(undefined, [
    { fn, projection: dtsEntry.projection },
  ]).lines.join("\n");
  return { fn, dts };
}

const NUM_CONTRACT = {
  "contracts.nudo.js": `import { number } from "@nudojs/core";
export const num = number();
`,
};

describe("契约级 ∪ 声明级默认值（dts 同口径）", () => {
  const ENTRY = {
    ...NUM_CONTRACT,
    "a.js": `/// @nudo:import { num } from "./contracts.nudo.js"
/**
 * @nudo:contract a num
 * @nudo:contract return num
 */
export function f(a = 1) {
  return a;
}
`,
  };

  it("dts 入参面：有默认值的形参带 `?`（消费方 `f()` 不再 TS2554）", async () => {
    const { dts } = await faceOf(ENTRY, "a.js", "f");
    expect(dts).toMatch(/export declare function f\(a\?: number\): number;/);
  });

  // ── 负控制：未带默认值的契约形参仍必填 ──────
  it("负控制：无默认值的契约形参仍是必填（不因本条修复放宽）", async () => {
    const files = {
      ...NUM_CONTRACT,
      "c.js": `/// @nudo:import { num } from "./contracts.nudo.js"
/**
 * @nudo:contract a num
 */
export function need(a) {
  return a;
}
`,
    };
    const { dts } = await faceOf(files, "c.js", "need");
    expect(dts).toMatch(/export declare function need\(a: number\)/);
    expect(dts).not.toContain("a?:");
  });
});

describe("rest 位在 dts 面是 `...rest: T[]`", () => {
  const ENTRY = {
    "b.js": `export function g(...rest) {
  return rest.length;
}
`,
  };

  it("dts 面：rest 位是 `...rest: T[]`（TS 的剩余参数不能带 `?`）", async () => {
    const { dts } = await faceOf(ENTRY, "b.js", "g");
    expect(dts).toMatch(/export declare function g\(\.\.\.rest: (any|unknown)\[\]\)/);
    expect(dts).not.toContain("...rest?:");
  });
});

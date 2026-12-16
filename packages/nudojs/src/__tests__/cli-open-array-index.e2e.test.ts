/**
 * CLI/check 面回归：open arr 的 `rows[0]` 必须保留可达越界臂。
 *
 * `firstValue(rows)` 在空数组上返回 null；契约 `rows: array(shape({v:number()}))`
 * 曾让 `rows[0]` 假精确成元素 shape ⇒ 签名折成 `number`（丢 null），
 * dts 投影随之发布错误返回类型。
 */
import { describe, it, expect } from "vitest";
import { join } from "node:path";
import { type CheckJson } from "@nudojs/core";
import { runCheck } from "../commands/check.ts";
import { runCliTsx, writeSrcTsconfig } from "./helpers/run-cli.ts";
import { tmpProject } from "./helpers/tmp-project.ts";

const SIDE = `export const rowsC = array(shape({ v: number() }));
export const numOrNull = union(number(), lit(null));
`;

const APP = `/// @nudo:import { rowsC, numOrNull } from "./rep.nudo.js"
/**
 * @nudo:contract rows rowsC
 * @nudo:contract return numOrNull
 */
export function firstValue(rows) {
  const q = rows[0];
  return q ? q.v : null;
}
/**
 * @nudo:contract rows rowsC
 */
export function direct(rows) { return rows[0]; }
`;

function project(): string {
  const dir = tmpProject("nudo-open-arr-index-", {
    "rep.nudo.js": SIDE,
    "rep.js": APP,
  });
  writeSrcTsconfig(dir);
  return dir;
}

function sigOf(json: CheckJson, name: string): string {
  return json.signatures.find((s) => s.name === name)?.display ?? `<missing ${name}>`;
}

describe("CLI check/export：open arr 下标读不假精确", () => {
  it("check --json：firstValue => number | null，direct => { v: number } | undefined，零 error/may-throw", async () => {
    const dir = project();
    const collected: CheckJson[] = [];
    await runCheck(join(dir, "rep.js"), { json: true, jsonCollect: collected });
    const json = collected[0]!;
    expect(sigOf(json, "firstValue")).toBe("number | null");
    expect(sigOf(json, "direct")).toBe("{ v: number } | undefined");
    expect(json.issues.filter((i) => i.code === "nudo:entry-may-throw")).toEqual([]);
    expect(json.issues.filter((i) => i.severity === "error")).toEqual([]);
    expect(json.ok).toBe(true);
  });

  it("export --format dts：返回类型保留 null / undefined 臂，OOB marker 不泄漏", () => {
    const dir = project();
    const r = runCliTsx(["export", join(dir, "rep.js"), "--format", "dts"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(
      "export declare function firstValue(rows: { v: number }[]): number | null;",
    );
    expect(r.stdout).toContain(
      "export declare function direct(rows: { v: number }[]): { v: number } | undefined;",
    );
    expect(r.stdout).not.toContain("synthetic");
  });
});

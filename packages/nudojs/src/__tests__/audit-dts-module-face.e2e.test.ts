/**
 * 审计 34 · D6：dts 模块面投影（一次投影覆盖全部形态）。
 *
 * 八条 bug 同一根因：模块面各子路径（类型镜像 / default 槽 / 再导出 /
 * namespace）各自实现，缺分支就整条丢失。这里逐条钉住「产物里必须写出来」。
 *
 * 通道：夹具是 TS 输入，默认 `--dts-authority auto` 的声明文本来自 tsc（D1）；
 * 本套件钉的是 nudo 模块面投影本身（显式 `nudo` 与回落路径仍走它）⇒ 显式
 * `--dts-authority nudo`。
 */
import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCliTsx } from "./helpers/run-cli.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function fixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "nudo-d6-"));
  dirs.push(dir);
  for (const [name, src] of Object.entries(files)) writeFileSync(join(dir, name), src, "utf-8");
  return dir;
}

function dts(dir: string, file: string): string {
  const r = runCliTsx(["export", "--format", "dts", "--dts-authority", "nudo", join(dir, file)]);
  expect(r.status).toBe(0);
  return r.stdout;
}

describe("D6 · dts 模块面投影", () => {it("`export default {…}` / 数组按下标形状投影（不是 object / unknown[]）", () => {
    const dir = fixture({
      "d4.ts": "export default { a: 1, b: \"s\" };\n",
      "d5.ts": "export default [1, 2, 3];\n",
    });
    const obj = dts(dir, "d4.ts");
    const arr = dts(dir, "d5.ts");
    expect(obj).toContain("{ a: number; b: string }");
    expect(arr).toContain("number[]");
  }, 60000);

  it("再导出导入绑定（default / 别名）必须落到产物", () => {
    const dir = fixture({
      "d.js": "export default class C { getN() { return 1; } }\n",
      "c.js": [
        'import D from "./d.js";',
        "export default D;",
        "export { D as E };",
        "export const make = () => new D(1);",
        "",
      ].join("\n"),
    });
    const out = dts(dir, "c.js");
    expect(out).toContain('export { default as default } from "./d.js";');
    expect(out).toContain('export { default as E } from "./d.js";');
  }, 60000);it("解构形参的点路径契约投影成形（不再 `_p0: unknown`）", () => {
    const dir = fixture({
      "dot.js": 'export function nestedDot({ card: { grade } }) { return grade + "#"; }\n',
      "dot.nudo.js": [
        'import { fn, string } from "@nudojs/core";',
        'export const nestedDot = fn({ "card.grade": string() }, string());',
        "",
      ].join("\n"),
    });
    const out = dts(dir, "dot.js");
    expect(out).not.toContain("_p0");
    // 形参名 = 模式里写得出来的键（`card`）；嵌套形状由**类型**承载
    expect(out).toContain("({ card }: { card: { grade: string } })");
  }, 60000);

  it("`<fn>Input` 的顶层键是解构字段名（不是内部占位 `_p0`）", () => {
    const dir = fixture({
      "e.js": "export function nestedField({ card }) { return card.grade; }\n",
      "e.nudo.js": [
        'import { fn, shape, string } from "@nudojs/core";',
        "export const nestedField = fn({ card: shape({ grade: string() }) });",
        "",
      ].join("\n"),
    });
    const r = runCliTsx(["export", "--format", "schema", join(dir, "e.js")]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("nestedFieldInput = z.object({ card:");
    expect(r.stdout).not.toContain("_p0");
  }, 60000);
});

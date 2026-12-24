/**
 * export 格式决策纯函数；TS 专有导出扫描（`unpublishedExports`，纯 AST，不依赖
 * TypeScript 编译器）。
 */
import { describe, it, expect } from "vitest";
import { tsOnlyExportNames } from "../commands/export/dts-face.ts";
import {
  EXPORT_FORMATS,
  normalizeExportFormat,
  normalizeIncludeReturn,
  normalizeSchemaDialect,
} from "../export-format.ts";

describe("normalizeExportFormat", () => {
  it.each(EXPORT_FORMATS)("accepts %s", (f) => {
    expect(normalizeExportFormat(f)).toBe(f);
  });

  it.each(["", "Schema", "dts2", "alll", "all", "json", "zod", "ts"])(
    "rejects %s",
    (f) => {
      expect(normalizeExportFormat(f)).toBeUndefined();
    },
  );
});

describe("normalizeSchemaDialect", () => {
  it("defaults to zod and accepts explicit zod", () => {
    expect(normalizeSchemaDialect(undefined)).toBe("zod");
    expect(normalizeSchemaDialect("zod")).toBe("zod");
  });

  it.each(["", "Zod", "standard", "ts", "json"])(
    "rejects %s",
    (f) => {
      expect(normalizeSchemaDialect(f)).toBeUndefined();
    },
  );
});

describe("normalizeIncludeReturn", () => {
  it("defaults to on and normalizes on/off", () => {
    expect(normalizeIncludeReturn(undefined)).toBe(true);
    expect(normalizeIncludeReturn("on")).toBe(true);
    expect(normalizeIncludeReturn("off")).toBe(false);
  });

  it.each(["", "ON", "true", "false", "1", "yes"])(
    "rejects %s",
    (f) => {
      expect(normalizeIncludeReturn(f)).toBeUndefined();
    },
  );
});

describe("tsOnlyExportNames", () => {
  const FILE = "/nudo-virtual-project/src/x.ts";
  const SRC = `export interface Pub { a: number }
interface Priv { b: number }
export type Alias = string;
type Hidden = number;
export enum En { A }
enum Inner { B }
export namespace Ns { export const x = 1 }
export import Imp = require("node:util")
export type { Pub as Renamed }
export { type Priv as Repriv }
export function f(x: Pub): Alias { return "s" }
export const v = 1
export default interface Def { ok: boolean }
`;

  it("顶层导出的 interface / type 别名 / enum / namespace / `export import =` 与类型再导出都在内；未导出的与值导出不在内", () => {
    expect(tsOnlyExportNames(SRC, FILE)).toEqual([
      "Pub",
      "Alias",
      "En",
      "Ns",
      "Imp",
      "Renamed",
      "Repriv",
      "Def",
    ]);
  });

  it("值默认导出与 `export = X` 不算 TS 专有导出", () => {
    expect(tsOnlyExportNames("export default { a: 1 }\n", FILE)).toEqual([]);
    expect(tsOnlyExportNames("const f = () => 1\nexport = f\n", FILE)).toEqual([]);
  });

  it("同名已有运行时值导出时不报告（interface + const / 类型再导出 + 值出口）", () => {
    expect(
      tsOnlyExportNames(
        "export interface Foo { a: number }\nexport const Foo = 1;\n",
        FILE,
      ),
    ).toEqual([]);
    expect(
      tsOnlyExportNames(
        "export enum Kind { A }\nexport const Kind = 1;\n",
        FILE,
      ),
    ).toEqual([]);
    expect(
      tsOnlyExportNames(
        "interface Foo { a: number }\nexport type { Foo }\nexport { Foo as RuntimeFoo };\n",
        FILE,
      ),
    ).toEqual(["Foo"]);
  });

  it("JS 输入与解析失败 ⇒ 空表（不阻断导出）", () => {
    expect(tsOnlyExportNames("export function f(x) { return x; }\n", "/x/x.js")).toEqual([]);
    expect(tsOnlyExportNames("export function f( { return 1; }\n", FILE)).toEqual([]);
  });
});

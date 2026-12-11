/**
 * **静态类方法**在函数入口面里**不可见** ⇒ 两面矛盾：
 *
 * - core 的入口表（`nudo check` 的签名面）**收**静态方法
 * （「static 与实例方法同为入口可见」）；
 * - service 当时的入口面只经由 parser 的 `classInstanceMethods` 收集 ——
 * 后者**刻意跳过 static**（那是 parser 的**公开契约**，不是缺陷）⇒
 * `analysis.functions` 里静态方法**不存在** ⇒ `nudo test` / `nudo health` /
 * `nudo contract` **看不见**静态方法 ⇒ 与 `nudo check` 不一致。
 *
 * 现状：service 的入口面是语义索引入口表的薄适配（`analyzer-ast.ts`），
 * 与 `nudo check` 读同一份入口表 ⇒ 静态方法与实例方法同在
 * （parser 导出面零新增；parser 侧的判定钉见
 * `packages/parser/src/__tests__/parser--static-method-census.part.ts`）。
 */
import { describe, it, expect } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { analyzeFile } from "../analyzer.ts";
import { tmpProject } from "./tmp-project.ts";

describe("static class methods are part of the function census", () => {
  function fns(src: string): string[] {
    const dir = tmpProject("nudo-static-census-");
    const file = join(dir, "m.js");
    writeFileSync(file, src);
    const r = analyzeFile(file, src);
    return r.functions.map((f) => f.name).sort();
  }

  it("a static method is collected (same census as nudo check)", () => {
    const names = fns(`
      export class Util {
        static helper(x) { return x + 1; }
        instanceMethod(y) { return y; }
      }
    `);
    expect(names).toContain("Util.helper");
    expect(names).toContain("Util.instanceMethod");
  });

  it("several static methods are all collected", () => {
    const names = fns(`
      export class Util {
        static a(x) { return x; }
        static b(x) { return x; }
      }
    `);
    expect(names).toContain("Util.a");
    expect(names).toContain("Util.b");
  });

  it("the constructor and the setter are NOT collected as entry functions; the getter is (zero params)", () => {
    // 构造器 / setter 不是「入口可见的函数」⇒ 不进入口面；getter 是（普查名
    // `Owner.key`，与 core 入口表同一份语义索引）。
    const names = fns(`
      export class Util {
        constructor(x) { this.x = x; }
        get value() { return this.x; }
        set value(v) { this.x = v; }
        static helper() { return 1; }
      }
    `);
    expect(names).toContain("Util.helper");
    expect(names.filter((n) => n.includes("constructor"))).toEqual([]);
    expect(names.filter((n) => n.includes("value"))).toEqual(["Util.value"]);
  });
});

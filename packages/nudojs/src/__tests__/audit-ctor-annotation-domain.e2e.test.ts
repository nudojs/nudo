/**
 * 审计 34 · Route A：`.ts` 构造器注解（含参数属性）不进实例字段域。
 *
 * 默认分析把 TS 类型注解当语法剥除，不进入 Abs / 入口域 / 签名：
 * `.ts` 构造器形参注解（含 `private n: number` / `readonly tag: string`）
 * 与剥除注解后的同形 `.js` 给出逐位相同的签名与门禁结论。
 * 实例字段域只来自 JS 证据（类体初始化式 / 默认形参等），注解本身不播种。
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
  const dir = mkdtempSync(join(tmpdir(), "nudo-b020-"));
  dirs.push(dir);
  for (const [name, src] of Object.entries(files)) writeFileSync(join(dir, name), src, "utf-8");
  return dir;
}

type Sig = {
  name: string;
  display: string;
  paramTypes: string[];
  throws?: string;
};

function check(dir: string, file: string): {
  errors: number;
  sigs: Sig[];
  codes: string[];
} {
  const r = runCliTsx(["check", join(dir, file), "--json"]);
  const json = JSON.parse(r.stdout) as {
    summary?: { errors?: number };
    signatures?: Sig[];
    issues?: Array<{ code: string; severity: string }>;
  };
  return {
    errors: json.summary?.errors ?? -1,
    sigs: json.signatures ?? [],
    codes: (json.issues ?? [])
      .filter((i) => i.severity === "error")
      .map((i) => i.code),
  };
}

function sigOf(sigs: Sig[], name: string): Sig | undefined {
  return sigs.find((s) => s.name === name);
}

const AREA = "area() { return this.n * 2; }";

describe("Route A：构造器注解不播种实例字段域", () => {
  it("参数属性 `private n: number` 注解被忽略，`.ts` 与剥除注解后的 `.js` 同口径", () => {
    const dir = fixture({
      "p.ts": `export class C { constructor(private n: number, readonly tag: string) {} ${AREA} }\n`,
      "p.js": `export class C { constructor(n, tag) { this.n = n; this.tag = tag; } ${AREA} }\n`,
    });
    const ts = check(dir, "p.ts");
    const js = check(dir, "p.js");
    expect(ts).toEqual(js);
    expect(ts.errors).toBeGreaterThan(0);
    expect(ts.codes).toContain("nudo:entry-may-throw");
    expect(sigOf(ts.sigs, "C.area")?.display).toBe("number throws TypeError");
    expect(sigOf(ts.sigs, "C")?.paramTypes).toEqual(["any", "any"]);
  }, 60000);

  it("普通构造器形参注解 `n: number` 不进实例域：getter 读字段回落 any", () => {
    const dir = fixture({
      "g.ts": "export class K { constructor(n: number) { this.n = n; } getSize() { return this.n; } }\n",
      "g.js": "export class K { constructor(n) { this.n = n; } getSize() { return this.n; } }\n",
    });
    const ts = check(dir, "g.ts");
    const js = check(dir, "g.js");
    expect(ts).toEqual(js);
    expect(ts.errors).toBe(0);
    expect(sigOf(ts.sigs, "K.getSize")?.display).toBe("any");
    expect(sigOf(ts.sigs, "K")?.paramTypes).toEqual(["any"]);
  }, 60000);

  it("JS 默认值仍播种实例字段域：构造器默认形参 / 参数属性默认值 ⇒ number、0 error", () => {
    const dir = fixture({
      "def.ts": `export class C { constructor(private n = 2) {} ${AREA} }\n`,
      "def.js": `export class C { constructor(n = 2) { this.n = n; } ${AREA} }\n`,
    });
    for (const file of ["def.ts", "def.js"]) {
      const r = check(dir, file);
      expect(r.errors, file).toBe(0);
      expect(sigOf(r.sigs, "C.area")?.display, file).toBe("number");
      expect(sigOf(r.sigs, "C")?.paramTypes, file).toEqual(["number"]);
    }
  }, 60000);

  it("对照：`.js` 构造器无注解 + 同一算术 ⇒ 仍按 any 规则报（不过修）", () => {
    const dir = fixture({
      "a.js": `export class C { constructor(n) { this.n = n; } ${AREA} }\n`,
    });
    const r = check(dir, "a.js");
    expect(r.errors).toBeGreaterThan(0);
    expect(r.codes).toContain("nudo:entry-may-throw");
    expect(sigOf(r.sigs, "C")?.paramTypes).toEqual(["any"]);
  }, 60000);

  it("Route A：私有类类型注解不进实例域（与剥除注解后的 `.js` 同为 any）", () => {
    const dir = fixture({
      "o.ts": [
        "class Hidden { x = 1; }",
        "export class C { constructor(h: Hidden) { this.h = h; } poke() { return this.h.x; } }",
        "",
      ].join("\n"),
      "o.js": [
        "class Hidden { x = 1; }",
        "export class C { constructor(h) { this.h = h; } poke() { return this.h.x; } }",
        "",
      ].join("\n"),
    });
    const ts = check(dir, "o.ts");
    const js = check(dir, "o.js");
    expect(ts).toEqual(js);
    expect(sigOf(ts.sigs, "C")?.paramTypes).toEqual(["any"]);
    expect(sigOf(ts.sigs, "C.poke")?.display).toBe("any throws TypeError");
    expect(ts.codes).toContain("nudo:entry-may-throw");
  }, 60000);

  it("反向：注解 number 却调 `.toUpperCase()` ⇒ 真实 TypeError 不被吞", () => {
    const dir = fixture({
      "bad.ts":
        "export class C { constructor(n: number) { this.n = n; } bad() { return this.n.toUpperCase(); } }\n",
    });
    const r = check(dir, "bad.ts");
    expect(r.errors).toBeGreaterThan(0);
    expect(sigOf(r.sigs, "C.bad")?.throws).toBe("TypeError");
  }, 60000);

  it("类体初始化器仍播种域、构造器注解不播种；JS 默认值下两处写入都不丢域", () => {
    const dir = fixture({
      "both.ts": [
        "export class C {",
        "  m = 1;",
        "  constructor(n: number) { this.n = n; }",
        "  sum() { return this.m + this.n; }",
        "}",
        "",
      ].join("\n"),
      "both.js": [
        "export class C {",
        "  m = 1;",
        "  constructor(n) { this.n = n; }",
        "  sum() { return this.m + this.n; }",
        "}",
        "",
      ].join("\n"),
      "default.ts": [
        "export class C {",
        "  m = 1;",
        "  constructor(n = 2) { this.n = n; }",
        "  sum() { return this.m + this.n; }",
        "}",
        "",
      ].join("\n"),
    });
    const ts = check(dir, "both.ts");
    const js = check(dir, "both.js");
    expect(ts).toEqual(js);
    expect(ts.errors).toBeGreaterThan(0);
    expect(ts.codes).toContain("nudo:entry-may-throw");
    expect(sigOf(ts.sigs, "C.sum")?.display).toBe("number | string throws TypeError");

    const def = check(dir, "default.ts");
    expect(def.errors).toBe(0);
    expect(sigOf(def.sigs, "C.sum")?.display).toBe("number");
  }, 60000);
});

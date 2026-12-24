/**
 * 单层成员逻辑赋值（`o.a ||= x` / `&&=` / `??=`）的保留臂原地槽窄化回归。
 *
 * Phase 3 清理：保留臂不再重绑根绑定（无 `__fk` 根槽），改走
 * `$removeMemberFalsy(root, key, true)` / `$removeMemberNullish(root, key, true)`
 * 的就地类型面槽更新；`&&=` 的 falsy 保留臂无「只留 falsy」算子，保持整域
 * 上界（sound）。测试覆盖 object/array/brand 接收者、alias/param/this 变异、
 * 只读/访问器不写保留臂、分支 join 值精度与 nested/computed 路径健全性。
 */
import { describe, it, expect, beforeEach } from "vitest";
import { litValue } from "../abs.ts";
import { formatAbs } from "../format/format.ts";
import { transpileSource } from "../exec/transpile.ts";
import { call, resetEngineCaches } from "./eval-helpers.ts";

const FORK_SLOT = /__fk\d+(?:set)?_|__sw\d+(?:set)?_|__nudoAcc\d+_|\$forkBaseline\(/;

function fnCode(src: string, name = "f"): string {
  const code = transpileSource(src, { source: src });
  const start = code.indexOf(`export function ${name}`);
  return start >= 0 ? code.slice(start) : code.slice(code.indexOf("export function"));
}

function nativeCall(src: string, fnName = "f", args: unknown[] = []): unknown {
  const code = src.replace(/\bexport\s+/g, "");
  // eslint-disable-next-line no-new-func
  return new Function("__args", `${code}\nreturn ${fnName}(...__args);`)(args);
}

beforeEach(() => resetEngineCaches());

describe("单层逻辑赋值不生成 fork 根槽", () => {
  it("对象 / 数组 / brand / alias / param / this 的单层 ||= ??= &&= 均无 fork 槽", () => {
    const cases: Array<[string, string]> = [
      ["object ||=", `export function f(o) { o.a ||= "x"; return o.a; }`],
      ["object ??=", `export function f(o) { o.a ??= "x"; return o.a; }`],
      ["object &&=", `export function f(o) { o.a &&= "x"; return o.a; }`],
      [
        "alias",
        `export function f() { const o = { a: 0 }; const p = o; o.a ||= "x"; return p.a; }`,
      ],
      [
        "array index",
        `export function f(a) { a[0] ||= "x"; return a[0]; }`,
      ],
      [
        "array expando",
        `export function f(a) { a.flag ??= "x"; return a.flag; }`,
      ],
      [
        "brand receiver",
        `export function f() { class A { constructor() { this.a = 0; } } const a = new A(); a.a ||= "x"; return a.a; }`,
      ],
      [
        "this method",
        `export function f() { const o = { a: 0, m() { this.a ||= "x"; return this.a; } }; return o.m(); }`,
      ],
      [
        "class method",
        `export class A { constructor() { this.a = 0; } m() { this.a ??= "x"; return this.a; } }`,
      ],
      [
        "readonly accessor",
        `export function f() { const o = { get a() { return 1; } }; o.a ||= 2; return "ok"; }`,
      ],
    ];
    for (const [name, src] of cases) {
      expect(fnCode(src), name).not.toMatch(FORK_SLOT);
    }
  });

  it("单层静态键发射原地槽窄化调用（无根赋值 / extraBindingNames）", () => {
    const orCode = fnCode(`export function f(o) { o.a ||= "x"; return o.a; }`);
    expect(orCode).toContain('$removeMemberFalsy(o, "a", true)');
    expect(orCode).not.toMatch(/o\s*=\s*\$removeMemberFalsy/);

    const nullishCode = fnCode(`export function f(o) { o.a ??= "x"; return o.a; }`);
    expect(nullishCode).toContain('$removeMemberNullish(o, "a", true)');
    expect(nullishCode).not.toMatch(/o\s*=\s*\$removeMemberNullish/);
  });
});

describe("接收者语义与原生一致（单层逻辑赋值）", () => {
  it("object / array / brand / alias / param / this 的实际写入与保留臂", () => {
    const cases: Array<[string, string]> = [
      [
        "object write",
        `export function f() { const o = { a: 0 }; o.a ||= 2; return o.a; }`,
      ],
      [
        "object keep",
        `export function f() { const o = { a: 1 }; o.a ||= 2; return o.a; }`,
      ],
      [
        "object ??= keep zero",
        `export function f() { const o = { a: 0 }; o.a ??= 2; return o.a; }`,
      ],
      [
        "object &&= keep falsy",
        `export function f() { const o = { a: 0 }; o.a &&= 2; return o.a; }`,
      ],
      [
        "array index",
        `export function f() { const a = [0, 1]; a[0] ||= 7; a[1] ??= 9; return a[0] * 10 + a[1]; }`,
      ],
      [
        "brand receiver",
        `export function f() { class A { constructor() { this.a = 0; } } const a = new A(); a.a ||= 7; return a.a; }`,
      ],
      [
        "alias sees write",
        `export function f() { const o = { a: 0 }; const p = o; o.a ||= 5; return p.a; }`,
      ],
      [
        "param mutation",
        `export function f() { function g(p) { p.a ||= 5; return p.a; } return g({ a: 0 }); }`,
      ],
      [
        "this mutation",
        `export function f() { const o = { a: 0, m() { this.a ||= "z"; return this.a; } }; return o.m(); }`,
      ],
    ];
    for (const [name, src] of cases) {
      const r = call(src);
      expect(litValue(r.result), name).toEqual({
        ok: true,
        value: nativeCall(src),
      });
    }
  });

  it("保留臂分支 join 精度：对象 sum / alias / param / this 的 ||= 与 ??= 不残留 undefined", () => {
    const cases: Array<[string, string]> = [
      [
        "sum ||=",
        `export function f() { const o = Math.random() < 0.5 ? { a: String(Math.random()) } : {}; const r = (o.a ||= "x"); return [o.a, r]; }`,
      ],
      [
        "sum ??=",
        `export function f() { const o = Math.random() < 0.5 ? { a: String(Math.random()) } : {}; const r = (o.a ??= "x"); return [o.a, r]; }`,
      ],
      [
        "alias ||=",
        `export function f() { const o = Math.random() < 0.5 ? { a: String(Math.random()) } : {}; const p = o; o.a ||= "x"; return p.a.length; }`,
      ],
      [
        "param ||=",
        `export function f() { function g(p) { p.a ||= "x"; return p.a.length; } const o = Math.random() < 0.5 ? { a: String(Math.random()) } : {}; return g(o); }`,
      ],
      [
        "this ||=",
        `export function f() { const o = { a: Math.random() < 0.5 ? undefined : String(Math.random()), m() { this.a ||= "x"; return this.a.length; } }; return o.m(); }`,
      ],
    ];
    for (const [name, src] of cases) {
      const r = call(src);
      const text = formatAbs(r.result);
      expect(formatAbs(r.throws), name).toMatch(/^never\b/);
      expect(text, name).not.toMatch(/\bundefined\b/);
      if (name.includes("sum")) {
        expect(text, name).toMatch(/string/);
      } else {
        expect(text, name).toMatch(/^number\b/);
      }
    }
  });

  it("&&= 保留 falsy 原值并与写入值 join（不错误丢弃 0）", () => {
    const src = `export function f() { const o = { a: Math.random() < 0.5 ? 0 : String(Math.random()) }; const r = (o.a &&= "x"); return [o.a, r]; }`;
    const text = formatAbs(call(src).result);
    expect(text).toContain("0");
    expect(text).toContain('"x"');
  });
});

describe("只读 / 访问器保留臂不写（无 setter 调用、不假抛）", () => {
  it("getter-only / frozen / writable:false 与 setter 计数保持原生", () => {
    const cases: Array<[string, string]> = [
      [
        "getter-only ||=",
        `export function f() { const o = { get a() { return 1; } }; return (o.a ||= 2); }`,
      ],
      [
        "getter-only ??=",
        `export function f() { const o = { get a() { return 1; } }; return (o.a ??= 2); }`,
      ],
      [
        "getter-only &&= falsy keep",
        `export function f() { const o = { get a() { return 0; } }; return (o.a &&= 2); }`,
      ],
      [
        "frozen property",
        `export function f() { const o = Object.freeze({ a: 1 }); return (o.a ||= 2); }`,
      ],
      [
        "writable:false property",
        `export function f() { const o = {}; Object.defineProperty(o, "a", { value: 1, writable: false }); return (o.a ||= 2); }`,
      ],
      [
        "setter not called ||=",
        `export function f() { const o = { _v: 0, get a() { return 1; }, set a(v) { this._v = v; } }; o.a ||= 2; return o._v; }`,
      ],
      [
        "setter not called ??=",
        `export function f() { const o = { _v: 0, get a() { return 1; }, set a(v) { this._v = v; } }; o.a ??= 2; return o._v; }`,
      ],
    ];
    for (const [name, src] of cases) {
      const r = call(src);
      expect(formatAbs(r.throws), name).toMatch(/^never\b/);
      expect(litValue(r.result), name).toEqual({
        ok: true,
        value: nativeCall(src),
      });
      expect(fnCode(src), name).not.toMatch(FORK_SLOT);
    }
  });
});

describe("nested / computed 路径保持健全", () => {
  it("nested 写保留：保留原值与写入值的并集（含实际可达值）", () => {
    const concrete = `export function f() { const o = { a: { b: 0 } }; o.a.b ||= 5; return o.a.b; }`;
    expect(litValue(call(concrete).result)).toEqual({
      ok: true,
      value: nativeCall(concrete),
    });
    const keep = `export function f() { const o = { a: { b: 3 } }; o.a.b ||= 5; return o.a.b; }`;
    expect(litValue(call(keep).result)).toEqual({
      ok: true,
      value: nativeCall(keep),
    });
    const abstract = `export function f() { const o = Math.random() < 0.5 ? { a: { b: "ok" } } : { a: {} }; o.a.b ||= "x"; return o.a.b; }`;
    const r = call(abstract);
    expect(formatAbs(r.throws)).toMatch(/^never\b/);
    const text = formatAbs(r.result);
    expect(text).toContain('"ok"');
    expect(text).toContain('"x"');
  });

  it("computed 静态键变量：读写同键且结果与原生一致", () => {
    const src = `export function f() { const k = "b"; const o = { a: "x", b: "" }; const r = (o[k] ||= "y"); return [r, o[k], o.a, o.b]; }`;
    expect(formatAbs(call(src).result)).toContain('["y", "y", "x", "y"]');
    expect(nativeCall(src)).toEqual(["y", "y", "x", "y"]);
  });
});

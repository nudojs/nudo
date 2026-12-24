/**
 * A1 步骤 4 · 生成器真挂起与非绑定副作用时序（1.4）。
 *
 * 线性生成器体（所有 yield 都在生成器级内联位置）由转译侧发射宿主生成器
 * `function*` + `$gen(..., true)`，运行时按 next() 逐段推进：宿主调用、
 * may-throw 收集、显式 throw、return 值都在正确的消费步表面。抽象分支/循环
 * / try / yield* 体走既有 eager 收集 + 挂起点回放（sound fallback）。
 *
 * 本文件用 native 差分探针（同一段 JS 在宿主直接运行取真值）钉住时序。
 */
import { describe, it, expect, afterEach } from "vitest";
import { anyAbs, litValue, type Abs } from "../../abs.ts";
import { formatAbs } from "../../format/format.ts";
import { call } from "../../__tests__/eval-helpers.ts";
import { runTranspiled, callTranspiledExportFull } from "../run.ts";
import { drainPendingGens } from "../match-iter.ts";
import {
  runWithMayThrowSession,
  setMayThrowCollector,
  type MayThrowEffect,
} from "../../diagnostics/may-throw.ts";

afterEach(() => drainPendingGens());

function valueOf(src: string, fnName = "f", args: Abs[] = []): unknown {
  const lv = litValue(call(src, fnName, args).result);
  return lv.ok ? lv.value : formatAbs(call(src, fnName, args).result);
}

function effectKindsOf(src: string, fnName = "f", args: Abs[] = []): string[] {
  const exports = runTranspiled(src, { mode: "analyze" });
  const eff: MayThrowEffect[] = [];
  runWithMayThrowSession(() => {
    setMayThrowCollector((e) => eff.push(e));
    try {
      callTranspiledExportFull(exports, fnName, args);
    } catch {
      /* definite throws belong to throws face, not soft effects */
    }
    setMayThrowCollector(null);
  });
  return [...new Set(eff.map((e) => e.kind))].sort();
}

describe("A1 步骤 4 · 真挂起：调用/throw/return 时序与 native 对齐", () => {
  it("显式 throw 在 yield 之后：首个 next() 不抛，第二个 next() 抛（native 差分）", () => {
    const native = (() => {
      function* g() {
        yield 1;
        throw new TypeError("after");
      }
      const it = g();
      const a = it.next();
      let b: string;
      try {
        it.next();
        b = "no";
      } catch (e) {
        b = (e as Error).name;
      }
      return `${a.value}:${a.done}:${b}`;
    })();
    const engine = valueOf(`export function f() {
      function* g() { yield 1; throw new TypeError("after"); }
      const it = g();
      const a = it.next();
      let b;
      try { it.next(); b = "no"; } catch (e) { b = e.name; }
      return "" + a.value + ":" + a.done + ":" + b;
    }`);
    expect(engine).toBe(native);
    expect(engine).toBe("1:false:TypeError");
  });

  it("显式 throw 在 yield 之前：首个 next() 直接抛且不交付任何 yield（native 差分）", () => {
    const native = (() => {
      function* g() {
        throw new TypeError("before");
        yield 1;
      }
      const it = g();
      let msg: string;
      try {
        const r = it.next();
        msg = `value:${r.value}`;
      } catch (e) {
        msg = (e as Error).name;
      }
      return `${msg}:${it.next().done}`;
    })();
    const engine = valueOf(`export function f() {
      function* g() { throw new TypeError("before"); yield 1; }
      const it = g();
      let msg;
      try { const r = it.next(); msg = "value:" + r.value; }
      catch (e) { msg = e.name; }
      return msg + ":" + it.next().done;
    }`);
    expect(engine).toBe(native);
    expect(engine).toBe("TypeError:true");
  });

  it("return 值只在 done:true 时交付一次，其后 next() 回 undefined（native 差分）", () => {
    const native = (() => {
      function* g() {
        yield 1;
        return 9;
      }
      const it = g();
      const r1 = it.next();
      const r2 = it.next();
      const r3 = it.next();
      return [r1.value, r1.done, r2.value, r2.done, r3.value, r3.done].join("|");
    })();
    const engine = valueOf(`export function f() {
      function* g() { yield 1; return 9; }
      const it = g();
      const r1 = it.next(); const r2 = it.next(); const r3 = it.next();
      return [r1.value, r1.done, r2.value, r2.done, r3.value, r3.done].join("|");
    }`);
    expect(engine).toBe(native);
    expect(engine).toBe("1|false|9|true||true");
  });

  it("宿主函数调用（非绑定写）时序：首个 next() 只跑 yield 之前的 mark（native）", () => {
    const native = (() => {
      let log = "";
      const mark = (s: string) => {
        log += s;
      };
      function* g() {
        mark("a");
        yield 1;
        mark("b");
      }
      const it = g();
      const v1 = it.next().value;
      const first = log;
      it.next();
      return `${v1}:${first}:${log}`;
    })();
    const engine = valueOf(`export function f() {
      let log = "";
      function mark(s) { log += s; }
      function* g() { mark("a"); yield 1; mark("b"); }
      const it = g();
      const v1 = it.next().value;
      const first = log;
      it.next();
      return "" + v1 + ":" + first + ":" + log;
    }`);
    expect(engine).toBe(native);
    expect(engine).toBe("1:a:ab");
  });
});

describe("A1 步骤 4 · may-throw 时序：按 yield 段 surface", () => {
  it("yield 之前的成员读 may-throw 在首个 next() 表面（native: 读发生即可能抛）", () => {
    const kinds = effectKindsOf(
      `export function f(o) {
        function* g() { o.x; yield 1; }
        const it = g();
        it.next();
        return "after";
      }`,
      "f",
      [anyAbs],
    );
    expect(kinds).toContain("TypeError");
  });

  it("yield 之后的成员读 may-throw 不在首个 next() 表面；调用第二个 next() 才表面", () => {
    const first = effectKindsOf(
      `export function f(o) {
        function* g() { yield 1; o.x; }
        const it = g();
        it.next();
        return "after-first";
      }`,
      "f",
      [anyAbs],
    );
    expect(first).toEqual([]);
    const second = effectKindsOf(
      `export function f(o) {
        function* g() { yield 1; o.x; }
        const it = g();
        it.next();
        it.next();
        return "after-second";
      }`,
      "f",
      [anyAbs],
    );
    expect(second).toContain("TypeError");
  });

  it("yield 之后的成员调用 may-throw 同样延后到第二个 next()", () => {
    const first = effectKindsOf(
      `export function f(o) {
        function* g() { yield 1; o.m(); }
        const it = g();
        it.next();
        return "after-first";
      }`,
      "f",
      [anyAbs],
    );
    expect(first).toEqual([]);
    const second = effectKindsOf(
      `export function f(o) {
        function* g() { yield 1; o.m(); }
        const it = g();
        it.next();
        it.next();
        return "after-second";
      }`,
      "f",
      [anyAbs],
    );
    expect(second).toContain("TypeError");
  });
});

describe("A1 步骤 4 · .return()/.throw() 真挂起语义", () => {
  it(".return(v) 在 yield 后关闭生成器：后续语句不执行，交付 v（native 差分）", () => {
    const native = (() => {
      let log = "";
      function* g() {
        log += "a";
        yield 1;
        log += "b";
      }
      const it = g() as unknown as Generator<number, number, unknown>;
      it.next();
      const r = it.return(7);
      return `${log}:${r.value}:${r.done}`;
    })();
    const engine = valueOf(`export function f() {
      let log = "";
      function* g() { log += "a"; yield 1; log += "b"; }
      const it = g();
      it.next();
      const r = it.return(7);
      return log + ":" + r.value + ":" + r.done;
    }`);
    expect(engine).toBe(native);
    expect(engine).toBe("a:7:true");
  });

  it(".return(v) 在未启动生成器上不执行体（native 差分）", () => {
    const native = (() => {
      let log = "";
      function* g() {
        log += "a";
        yield 1;
      }
      const it = g() as unknown as Generator<number, number, unknown>;
      const r = it.return(7);
      return `${log}:${r.value}:${r.done}`;
    })();
    const engine = valueOf(`export function f() {
      let log = "";
      function* g() { log += "a"; yield 1; }
      const it = g();
      const r = it.return(7);
      return log + ":" + r.value + ":" + r.done;
    }`);
    expect(engine).toBe(native);
    expect(engine).toBe(":7:true");
  });

  it(".throw(e) 在 yield 后抛出并关闭生成器：后续语句不执行（native 差分）", () => {
    const native = (() => {
      let log = "";
      function* g() {
        log += "a";
        yield 1;
        log += "b";
      }
      const it = g();
      it.next();
      try {
        it.throw(new TypeError("x"));
        return "no";
      } catch (e) {
        return `${log}:${(e as Error).name}`;
      }
    })();
    const engine = valueOf(`export function f() {
      let log = "";
      function* g() { log += "a"; yield 1; log += "b"; }
      const it = g();
      it.next();
      try { it.throw(new TypeError("x")); return "no"; }
      catch (e) { return log + ":" + e.name; }
    }`);
    expect(engine).toBe(native);
    expect(engine).toBe("a:TypeError");
  });

  it(".throw(e) 在未启动生成器上直接抛且不执行体（native 差分）", () => {
    const native = (() => {
      let log = "";
      function* g() {
        log += "a";
        yield 1;
      }
      const it = g();
      try {
        it.throw(new TypeError("x"));
        return "no";
      } catch (e) {
        return `${log}:${(e as Error).name}`;
      }
    })();
    const engine = valueOf(`export function f() {
      let log = "";
      function* g() { log += "a"; yield 1; }
      const it = g();
      try { it.throw(new TypeError("x")); return "no"; }
      catch (e) { return log + ":" + e.name; }
    }`);
    expect(engine).toBe(native);
    expect(engine).toBe(":TypeError");
  });
});

describe("A1 步骤 4 · sound fallback 边界（yield 在 try / 循环 / 分支内）", () => {
  it("try/finally 内的 yield 走既有 finalizer 重放（.return 执行 finally，native 精确）", () => {
    const r = call(`export function f() {
      let cleaned = false;
      function* g() { try { yield 1; } finally { cleaned = true; } }
      const it = g();
      it.next();
      it.return(0);
      return cleaned;
    }`);
    expect(formatAbs(r.result)).toBe("true  #exact");
  });

  it("循环内 yield（fallback）仍逐项交付正确序列", () => {
    const r = call(`export function f() {
      function* cnt(n) { while (n > 0) { yield n; n--; } }
      return [...cnt(3)].join(",");
    }`);
    expect(litValue(r.result)).toEqual({ ok: true, value: "3,2,1" });
  });

  it("抽象分支内 yield（fallback）不产 wrong-exact 绑定值", () => {
    const r = call(
      `export function f(flag) {
        let n = 0;
        function* g() { n = 1; if (flag) { yield 1; } else { yield 2; } n = 5; yield 3; }
        const it = g();
        it.next();
        return n;
      }`,
      "f",
      [anyAbs],
    );
    expect(formatAbs(r.result)).toBe("0 | 5  #exact");
  });
});

describe("A1 步骤 4 fallback · 分支/循环/try/yield*/async 效果时间轴", () => {
  it("if 分支内 yield + 分支后成员读：首个 next() 不表面，第二个 next() 才表面（native）", () => {
    const src = `export function f(o) {
      function* g() { if (true) { yield 1; } o.x; }
      const it = g();
      it.next();
      return "after-first";
    }`;
    expect(effectKindsOf(src, "f", [anyAbs])).toEqual([]);
    const src2 = `export function f(o) {
      function* g() { if (true) { yield 1; } o.x; }
      const it = g();
      it.next();
      it.next();
      return "after-second";
    }`;
    expect(effectKindsOf(src2, "f", [anyAbs])).toContain("TypeError");
  });

  it("if 分支 yield 后的显式 throw 在第二个 next() 抛出（native 差分）", () => {
    const native = (() => {
      function* g() {
        if (true) {
          yield 1;
        }
        throw new TypeError("after-branch");
      }
      const it = g();
      const a = it.next();
      let b: string;
      try {
        it.next();
        b = "no";
      } catch (e) {
        b = (e as Error).name;
      }
      return `${a.value}:${b}`;
    })();
    const engine = valueOf(`export function f() {
      function* g() { if (true) { yield 1; } throw new TypeError("after-branch"); }
      const it = g();
      const a = it.next();
      let b;
      try { it.next(); b = "no"; } catch (e) { b = e.name; }
      return a.value + ":" + b;
    }`);
    expect(engine).toBe(native);
    expect(engine).toBe("1:TypeError");
  });

  it("抽象分支 yield（路径敏感）效果保守归首段（sound overapprox，不 miss）", () => {
    const src = `export function f(o, c) {
      function* g() { if (c) { yield 1; } else { yield 2; } o.x; }
      const it = g();
      it.next();
      return "after-first";
    }`;
    expect(effectKindsOf(src, "f", [anyAbs, anyAbs])).toContain("TypeError");
  });

  it("循环 yield + 循环体后成员读：逐段 surface（前两次 next 不表面，耗尽 next 才表面）", () => {
    const first = effectKindsOf(
      `export function f(o) {
        function* g() { let i = 0; while (i < 2) { yield i; i++; } o.x; }
        const it = g(); it.next(); return "1";
      }`,
      "f",
      [anyAbs],
    );
    expect(first).toEqual([]);
    const second = effectKindsOf(
      `export function f(o) {
        function* g() { let i = 0; while (i < 2) { yield i; i++; } o.x; }
        const it = g(); it.next(); it.next(); return "2";
      }`,
      "f",
      [anyAbs],
    );
    expect(second).toEqual([]);
    const third = effectKindsOf(
      `export function f(o) {
        function* g() { let i = 0; while (i < 2) { yield i; i++; } o.x; }
        const it = g(); it.next(); it.next(); it.next(); return "3";
      }`,
      "f",
      [anyAbs],
    );
    expect(third).toContain("TypeError");
  });

  it("循环体内 yield 之后的成员读：在第二个 next() surface（native 第二段）", () => {
    const first = effectKindsOf(
      `export function f(o) {
        function* g() { let i = 0; while (i < 2) { yield i; o.x; i++; } }
        const it = g(); it.next(); return "1";
      }`,
      "f",
      [anyAbs],
    );
    expect(first).toEqual([]);
    const second = effectKindsOf(
      `export function f(o) {
        function* g() { let i = 0; while (i < 2) { yield i; o.x; i++; } }
        const it = g(); it.next(); it.next(); return "2";
      }`,
      "f",
      [anyAbs],
    );
    expect(second).toContain("TypeError");
  });

  it("try/finally fallback：yield 在 try 之前时，try 内 post-yield 成员读在第二个 next 表面", () => {
    const first = effectKindsOf(
      `export function f(o) {
        function* g() { yield 1; try { o.x; } finally { let z = 1; } }
        const it = g(); it.next(); return "1";
      }`,
      "f",
      [anyAbs],
    );
    expect(first).toEqual([]);
    const second = effectKindsOf(
      `export function f(o) {
        function* g() { yield 1; try { o.x; } finally { let z = 1; } }
        const it = g(); it.next(); it.next(); return "2";
      }`,
      "f",
      [anyAbs],
    );
    expect(second).toContain("TypeError");
  });

  it("try/finally fallback：yield 在 try 内时保守归首段（sound overapprox，不 miss）", () => {
    const kinds = effectKindsOf(
      `export function f(o) {
        function* g() { try { yield 1; o.x; } finally { let z = 1; } }
        const it = g(); it.next(); return "1";
      }`,
      "f",
      [anyAbs],
    );
    expect(kinds).toContain("TypeError");
  });

  it("yield* fallback：委托之后的效果在耗尽 next() 才表面（native 第四步）", () => {
    const src = (n: number) =>
      `export function f(o) {
        function* g() { yield 1; yield* [2, 3]; o.x; }
        const it = g();
        ${Array.from({ length: n }, () => "it.next();").join(" ")}
        return "${n}";
      }`;
    expect(effectKindsOf(src(1), "f", [anyAbs])).toEqual([]);
    expect(effectKindsOf(src(2), "f", [anyAbs])).toEqual([]);
    expect(effectKindsOf(src(3), "f", [anyAbs])).toEqual([]);
    expect(effectKindsOf(src(4), "f", [anyAbs])).toContain("TypeError");
  });

  it("yield* 委托操作数求值效果：在委托首段（第二个 next）surface，不在首个 next", () => {
    const first = effectKindsOf(
      `export function f(o) {
        function* g() { yield 1; yield* o; }
        const it = g(); it.next(); return "1";
      }`,
      "f",
      [anyAbs],
    );
    expect(first).toEqual([]);
    const second = effectKindsOf(
      `export function f(o) {
        function* g() { yield 1; yield* o; }
        const it = g(); it.next(); it.next(); return "2";
      }`,
      "f",
      [anyAbs],
    );
    expect(second).toContain("TypeError");
  });

  it("async generator effect timing：yield 之后成员读在第二个 awaited next 才表面", () => {
    const first = effectKindsOf(
      `export async function f(o) {
        async function* g() { yield 1; o.x; }
        const it = g();
        await it.next();
        return "first";
      }`,
      "f",
      [anyAbs],
    );
    expect(first).toEqual([]);
    const second = effectKindsOf(
      `export async function f(o) {
        async function* g() { yield 1; o.x; }
        const it = g();
        await it.next();
        await it.next();
        return "second";
      }`,
      "f",
      [anyAbs],
    );
    expect(second).toContain("TypeError");
  });
});

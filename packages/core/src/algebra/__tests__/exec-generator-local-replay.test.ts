/**
 * 生成器局部重放精度（native 差分）：
 * - 外层 catch 链（内层 catch 重抛 → 外层 catch 重放；内层吸收则外层跳过）
 * - inner pre-catch finalizer（先于 catch 重放，finalizer 重抛替换注入错误）
 * - `yield*` 委托 `.throw` 在非 terminal 外层续体上的精确恢复（纯常量
 *   yield 续体 / terminal 外层 finalizer）
 * 负控制钉住不安全形态仍 fail-closed：catch 含 yield/return/await、非
 * terminal 续体写绑定、委托内外捕获名重叠、外层 finalizer 含 return。
 */
import { describe, it, expect, afterEach } from "vitest";
import { formatAbs } from "../format/format.ts";
import { call } from "./eval-helpers.ts";
import { drainPendingGens } from "../exec/match-iter.ts";

afterEach(() => drainPendingGens());

const exact = (src: string): string => formatAbs(call(src).result);

describe("catch 链与 inner pre-catch finalizer 重放", () => {
  it("外层 catch 链：内层 catch 写后重抛，外层 catch 基于新值精确 11 done true", () => {
    expect(
      exact(`export function f() {
        let n = 0;
        function* g() {
          try {
            try { yield 1; } catch (e) { n = n + 1; throw e; }
          } catch (e2) { n = n + 10; }
        }
        const it = g();
        it.next();
        const r = it.throw(new Error("x"));
        return n + ":" + r.done;
      }`),
    ).toBe('"11:true"  #exact');
  });

  it("外层 catch 链：内层 catch 抛出替换错误，外层 catch 收到新错误", () => {
    expect(
      exact(`export function f() {
        let n = 0;
        function* g() {
          try {
            try { yield 1; } catch (e) { n = 1; throw new TypeError("inner"); }
          } catch (e2) { n = n + e2.name.length; }
        }
        const it = g();
        it.next();
        const r = it.throw(new Error("x"));
        return n + ":" + r.done;
      }`),
    ).toBe('"10:true"  #exact');
  });

  it("外层 catch 链：内层 catch 吸收后外层 catch 不执行（native m=0）", () => {
    expect(
      exact(`export function f() {
        let n = 0;
        let m = 0;
        function* g() {
          try { try { yield 1; } catch { n = 5; } } catch { m = 9; }
        }
        const it = g();
        it.next();
        const r = it.throw(new Error("x"));
        return n + ":" + m + ":" + r.done;
      }`),
    ).toBe('"5:0:true"  #exact');
  });

  it("inner pre-catch finalizer 先执行再进外层 catch，finalizer 覆盖写值精确 12", () => {
    expect(
      exact(`export function f() {
        let n = 0;
        function* g() {
          try { try { yield 1; } finally { n = 2; } } catch { n = n + 10; }
        }
        const it = g();
        it.next();
        it.throw(new Error("x"));
        return n;
      }`),
    ).toBe("12  #exact");
  });

  it("inner pre-catch finalizer 抛错替换注入错误并交给外层 catch", () => {
    expect(
      exact(`export function f() {
        let n = "";
        function* g() {
          try {
            try { yield 1; } finally { throw new TypeError("fin"); }
          } catch (e) { n = e.name; }
        }
        const it = g();
        it.next();
        const r = it.throw(new Error("x"));
        return n + ":" + r.done;
      }`),
    ).toBe('"TypeError:true"  #exact');
  });

  it("inner finally + catch + outer finally 顺序：native 22 done true", () => {
    expect(
      exact(`export function f() {
        let n = 0;
        function* g() {
          try {
            try { yield 1; } finally { n = n + 1; }
          } catch { n = n + 10; }
          finally { n = n * 2; }
        }
        const it = g();
        it.next();
        const r = it.throw(new Error("x"));
        return n + ":" + r.done;
      }`),
    ).toBe('"22:true"  #exact');
  });

  it("async 生成器同样重放外层 catch 链与 pre-catch finalizer", async () => {
    expect(
      exact(`export async function f() {
        let n = 0;
        async function* g() {
          try {
            try { yield 1; } catch (e) { n = n + 1; throw e; }
          } catch { n = n + 10; }
        }
        const it = g();
        await it.next();
        const r = await it.throw(new Error("x"));
        return n + ":" + r.done;
      }`),
    ).toBe('promise<"11:true">  #path');
    expect(
      exact(`export async function f() {
        let n = 0;
        async function* g() {
          try { try { yield 1; } finally { n = 2; } } catch { n = n + 10; }
        }
        const it = g();
        await it.next();
        const r = await it.throw(new Error("x"));
        return n + ":" + r.done;
      }`),
    ).toBe('promise<"12:true">  #path');
  });
});

describe("catch 链/续体不安全形态仍保守（负控制）", () => {
  it("内层 catch 含 yield 的链不重放：写入保守 unknown", () => {
    expect(
      exact(`export function f() {
        let n = 0;
        function* g() {
          try { try { yield 1; } catch { yield 2; } } catch { n = 9; }
        }
        const it = g();
        it.next();
        it.throw(new Error("x"));
        return n;
      }`),
    ).toBe("unknown  #opaque");
  });

  it("外层 catch 含 return 时仍保守宽化（不产出 native 不可能的定值）", () => {
    const result = exact(`export function f() {
      let n = 0;
      function* g() {
        try { try { yield 1; } catch (e) { n = 1; throw new TypeError("t"); } }
        catch { n = 5; return "outer"; }
      }
      const it = g();
      it.next();
      it.throw(new Error("x"));
      return n;
    }`);
    expect(result).not.toBe("5  #exact");
    expect(result).toContain("unknown");
  });

  it("async catch 含 await 仍保守（不重放 catch 写入）", async () => {
    expect(
      exact(`export async function f() {
        let n = 0;
        async function* g() {
          try { yield 1; } catch { await 0; n = 5; }
        }
        const it = g();
        await it.next();
        await it.throw(new Error("x"));
        return n;
      }`),
    ).toBe("promise<unknown>  #opaque");
  });

  it("catch 链后仍有写续体（非 terminal）保持保守 unknown", () => {
    expect(
      exact(`export function f() {
        let n = 0;
        function* g() {
          try { try { yield 1; } catch { n = 1; throw new Error("e"); } }
          catch { n = 2; }
          n = n + 10;
        }
        const it = g();
        it.next();
        it.throw(new Error("x"));
        return n;
      }`),
    ).toBe("unknown  #opaque");
  });
});

describe("yield* 委托 .throw 的非 terminal 外层续体", () => {
  it("内层 catch 吸收后恢复外层字面量 yield 续体（native 1,false,2,false,3,false,5）", () => {
    expect(
      exact(`export function f() {
        let n = 0;
        function* inner() { try { yield 1; } catch { n = 5; } }
        function* outer() { yield* inner(); yield 2; yield 3; }
        const it = outer();
        const a = it.next();
        const b = it.throw(new Error("x"));
        const c = it.next();
        return [a.value, a.done, b.value, b.done, c.value, c.done, n].join(",");
      }`),
    ).toBe('"1,false,2,false,3,false,5"  #exact');
  });

  it("外层 try/finally 包住委托：内层 catch 吸收后外层 finalizer 按序重放精确 15", () => {
    expect(
      exact(`export function f() {
        let n = 0;
        function* inner() { try { yield 1; } catch { n = 5; } }
        function* outer() { try { yield* inner(); } finally { n = n + 10; } }
        const it = outer();
        it.next();
        const r = it.throw(new Error("x"));
        return n + ":" + r.done;
      }`),
    ).toBe('"15:true"  #exact');
  });

  it("委托内层 catch 写后重抛：外层 catch 读到精确写入与替换错误", () => {
    expect(
      exact(`export function f() {
        let n = 0;
        let name = "";
        function* inner() {
          try { yield 1; } catch { n = 5; throw new TypeError("inner"); }
        }
        function* outer() {
          try { yield* inner(); } catch (e) { name = e.name; }
        }
        const it = outer();
        it.next();
        const r = it.throw(new Error("x"));
        return n + ":" + name + ":" + r.done;
      }`),
    ).toBe('"5:TypeError:true"  #exact');
  });

  it("委托内层 catch 重抛进外层 catch 链：顺序与写入精确 20", () => {
    expect(
      exact(`export function f() {
        let n = 0;
        function* inner() { try { yield 1; } catch { n = 1; throw new TypeError("inner"); } }
        function* outer() {
          try {
            try { yield* inner(); } catch (e) { n = n + 10; throw e; }
          } catch (e2) { n = n + e2.name.length; }
        }
        const it = outer();
        it.next();
        const r = it.throw(new Error("x"));
        return n + ":" + r.done;
      }`),
    ).toBe('"20:true"  #exact');
  });

  it("async 生成器委托 .throw 非 terminal 续体同样精确", async () => {
    expect(
      exact(`export async function f() {
        let n = 0;
        async function* inner() { try { yield 1; } catch { n = 5; } }
        async function* outer() { yield* inner(); yield 2; }
        const it = outer();
        await it.next();
        const b = await it.throw(new Error("x"));
        return b.value + ":" + n + ":" + b.done;
      }`),
    ).toBe('promise<"2:5:false">  #path');
  });

  it("委托 .throw 内层 catch 写后外层续体写绑定：非纯续体保持保守 unknown", () => {
    expect(
      exact(`export function f() {
        let n = 0;
        function* inner() { try { yield 1; } catch { n = 5; } }
        function* outer() { yield* inner(); n = n + 1; }
        const it = outer();
        it.next();
        it.throw(new Error("x"));
        return n;
      }`),
    ).toBe("unknown  #opaque");
  });

  it("外层续体写绑定（即使常量赋值）保持保守 unknown", () => {
    expect(
      exact(`export function f() {
        let n = 0;
        let cleaned = false;
        function* inner() { try { yield 1; } catch { n = 5; } }
        function* outer() { yield* inner(); cleaned = true; }
        const it = outer();
        it.next();
        it.throw(new Error("x"));
        return cleaned;
      }`),
    ).toBe("unknown  #opaque");
  });

  it("外层与内层捕获写名重叠时不恢复续体（保守 unknown，不产出 stale 定值）", () => {
    expect(
      exact(`export function f() {
        let n = 0;
        function* inner() { try { yield 1; } catch { n = 5; } }
        function* outer() { n = 0; yield* inner(); yield 2; }
        const it = outer();
        it.next();
        it.throw(new Error("x"));
        return n;
      }`),
    ).toBe("unknown  #opaque");
  });

  it("外层续体 yield 读取内层 catch 写过的绑定：不恢复 stale 值（保守 unknown）", () => {
    const result = exact(`export function f() {
      let n = 5;
      function* inner() { try { yield 1; } catch { n = 7; } }
      function* outer() { yield* inner(); yield n; }
      const it = outer();
      it.next();
      const r = it.throw(new Error("x"));
      return r.value;
    }`);
    expect(result).not.toBe("7  #exact");
    expect(result).toContain("unknown");
  });

  it("外层 terminal finalizer 含 return：保持保守（不重放不安全 finalizer）", () => {
    const result = exact(`export function f() {
      let n = 0;
      function* inner() { try { yield 1; } catch { n = 5; } }
      function* outer() { try { yield* inner(); } finally { return "fin"; } }
      const it = outer();
      it.next();
      return it.throw(new Error("x")).value;
    }`);
    expect(result).not.toBe('"fin"  #exact');
    expect(result).toContain("unknown");
  });
});

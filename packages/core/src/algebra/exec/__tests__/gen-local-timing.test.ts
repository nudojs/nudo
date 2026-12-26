/**
 * 生成器局部时序收口：collector 作用域收口排空、async 生成器拒绝 promise
 * 形状、fallback 未启动 abrupt 恢复事前快照、catch 写入宽化 / 可重放
 * finalizer、yield* 委托效果/显式 throw 段号对齐，以及 cell / 共享别名身份
 * 的保守回归。仍不建模任意宿主调用非绑定副作用时序（需完整 CPS）。
 */
import { describe, it, expect, afterEach } from "vitest";
import { anyAbs, numLit, type Abs } from "../../abs.ts";
import { formatAbs, formatShape } from "../../format/format.ts";
import { call, isNever } from "../../__tests__/eval-helpers.ts";
import { runTranspiled, callTranspiledExportFull } from "../run.ts";
import { drainPendingGens } from "../match-iter.ts";
import { $gen, $yield } from "../runtime/async.ts";
import { undef } from "../runtime/state.ts";
import { $call } from "../call.ts";
import { $fnVal } from "../../state/host-bridge.ts";
import { runWithCollectorScope, runWithCollectorScopeSync } from "../../collector-scope.ts";
import {
  runWithMayThrowSession,
  setMayThrowCollector,
  type MayThrowEffect,
} from "../../diagnostics/may-throw.ts";

afterEach(() => drainPendingGens());

function effectKindsOf(src: string, fnName = "f", args: Abs[] = []): string[] {
  const exports = runTranspiled(src, { mode: "analyze" });
  const eff: MayThrowEffect[] = [];
  runWithMayThrowSession(() => {
    setMayThrowCollector((e) => eff.push(e));
    try {
      callTranspiledExportFull(exports, fnName, args);
    } catch {
      /* definite throws belong to throws face */
    }
    setMayThrowCollector(null);
  });
  return [...new Set(eff.map((e) => e.kind))].sort();
}

describe("collector 作用域收口排空延迟生成器", () => {
  it("顶层 runWithCollectorScopeSync 收口排空直接 $gen 构造的未消费壳", () => {
    let g: Abs | undefined;
    runWithCollectorScopeSync(() => {
      g = $gen(() => {
        $yield(numLit(1), 0);
        return undef();
      });
      // 嵌套幂等作用域不得提前排空外层登记壳。
      runWithCollectorScopeSync(() => {});
      expect(g.facets?.genElements).toHaveLength(0);
    });
    expect(formatAbs(g!)).toContain("Generator<1, undefined, unknown>");
    expect(g!.facets?.genElements).toHaveLength(1);
  });

  it("顶层 runWithCollectorScope async 收口在 promise 结算后排空", async () => {
    let g: Abs | undefined;
    await runWithCollectorScope(async () => {
      await Promise.resolve();
      g = $gen(() => {
        $yield(numLit(2), 0);
        return undef();
      });
    });
    expect(g!.facets?.genElements).toHaveLength(1);
    expect(formatAbs(g!)).toContain("Generator<2, undefined, unknown>");
  });

  it("直接 $call 创建的延迟生成器同样在作用域收口排空", () => {
    let g: Abs | undefined;
    const make = $fnVal([], () =>
      $gen(() => {
        $yield(numLit(3), 0);
        return undef();
      }),
    );
    runWithCollectorScopeSync(() => {
      g = $call(make, []);
    });
    expect(g!.facets?.genElements).toHaveLength(1);
  });
});

describe("async 生成器拒绝 promise 形状与 yield* 委托", () => {
  it("next() 遇到体 throw 交付单层 promise<never>（不二次包裹）", () => {
    const r = call(`export async function f() {
      async function* g() { throw new Error("x"); }
      return g().next();
    }`);
    expect(formatShape(r.result)).toBe("promise<never>");
  });

  it(".throw() 未被 catch 吸收交付单层 promise<never>", () => {
    const r = call(`export async function f() {
      async function* g() { yield 1; }
      const it = g();
      await it.next();
      return it.throw(new Error("x"));
    }`);
    expect(formatShape(r.result)).toBe("promise<never>");
  });

  it("async 生成器 yield* async 生成器：元素序列与后续 yield 精确", () => {
    const r = call(`export async function f() {
      async function* inner() { yield 1; yield 2; }
      async function* outer() { yield* inner(); yield 3; }
      const it = outer();
      const out = [];
      for (let i = 0; i < 4; i++) {
        const x = await it.next();
        out.push(x.value + ":" + x.done);
      }
      return out.join(",");
    }`);
    expect(formatAbs(r.result)).toContain('"1:false,2:false,3:false,undefined:true"');
  });

  it("async 生成器 return 转发委托 finalizer 抛错 ⇒ rejected promise", () => {
    const r = call(`export async function f() {
      async function* inner() { try { yield 1; } finally { null.x; } }
      async function* outer() { yield* inner(); }
      const it = outer();
      await it.next();
      try { await it.return(0); return "resolved"; }
      catch { return "rejected"; }
    }`);
    expect(formatShape(r.result)).toBe('promise<"rejected">');
  });
});

describe("fallback 未启动 abrupt 恢复事前快照", () => {
  it(".return() 落在未启动分支体上不把 eager 事后写暴露出来（exact 0）", () => {
    const r = call(
      `export function f(flag) {
        let n = 0;
        function* g() { n = 1; if (flag) { yield 1; } n = 5; yield 2; }
        const it = g();
        it.return(9);
        return n;
      }`,
      "f",
      [anyAbs],
    );
    expect(formatAbs(r.result)).toBe("0  #exact");
  });

  it(".return() 在首次 next() 之后仍保留挂起点快照（不复用事前快照）", () => {
    const r = call(`export function f() {
      let n = 0;
      function* g() { n = 1; if (true) { yield 1; } n = 5; yield 2; }
      const it = g();
      it.next();
      it.return(9);
      return n;
    }`);
    expect(formatAbs(r.result)).toBe("1  #exact");
  });

  it(".throw() 落在未启动生成器上恢复事前值且仍抛注入异常", () => {
    const r = call(
      `export function f(flag) {
        let n = 0;
        function* g() { n = 1; if (flag) { yield 1; } n = 5; yield 2; }
        const it = g();
        try { it.throw(new Error("x")); } catch {}
        return n;
      }`,
      "f",
      [anyAbs],
    );
    expect(formatAbs(r.result)).toBe("0  #exact");
  });

  it("async fallback 未启动 .return() 恢复事前值", () => {
    const r = call(
      `export async function f(flag) {
        let n = 0;
        async function* g() { n = 1; if (flag) { yield 1; } n = 5; yield 2; }
        const it = g();
        await it.return(9);
        return n;
      }`,
      "f",
      [anyAbs],
    );
    expect(formatAbs(r.result)).toBe("promise<0>  #path");
  });
});

describe("fallback .throw 进 catch：安全重放与可重放 finalizer", () => {
  it("catch 体安全重放：写入精确落地 5（不再是 wrong-exact 0）", () => {
    const r = call(`export function f() {
      let n = 0;
      function* g() { try { yield 1; } catch { n = 5; } }
      const it = g();
      it.next();
      try { it.throw(new Error("x")); } catch {}
      return n;
    }`);
    expect(formatAbs(r.result)).toBe("5  #exact");
  });

  it("async catch 体重放：写入精确交付 promise<5>", () => {
    const r = call(`export async function f() {
      let n = 0;
      async function* g() { try { yield 1; } catch { n = 5; } }
      const it = g();
      await it.next();
      try { await it.throw(new Error("x")); } catch {}
      return n;
    }`);
    expect(formatAbs(r.result)).toBe("promise<5>  #path");
  });

  it("catch 写 5 后 finalizer 读改写：精确 6（重放按 native 顺序）", () => {
    const r = call(`export function f() {
      let n = 0;
      function* g() { try { yield 1; } catch { n = 5; } finally { n = n + 1; } }
      const it = g();
      it.next();
      it.throw(new Error("x"));
      return n;
    }`);
    expect(formatAbs(r.result)).toBe("6  #exact");
  });

  it("catch 体重放把成员读软效果 surface 到 .throw 调用点", () => {
    const kinds = effectKindsOf(
      `export function f(o) {
        function* g() { try { yield 1; } catch { o.x; } }
        const it = g();
        it.next();
        it.throw(new Error("x"));
        return 0;
      }`,
      "f",
      [anyAbs],
    );
    expect(kinds).toContain("TypeError");
  });

  it("catch 体内显式 throw：重放后精确抛出并记录 may-throw", () => {
    const r = call(`export function f() {
      function* g() { try { yield 1; } catch (e) { throw new TypeError("c"); } }
      const it = g();
      it.next();
      try { it.throw(new Error("x")); return "no"; } catch (e) { return "caught:" + e.name; }
    }`);
    expect(formatAbs(r.result)).toBe('"caught:TypeError"  #exact');
    const kinds = effectKindsOf(`export function f() {
      function* g() { try { yield 1; } catch (e) { throw new TypeError("c"); } }
      const it = g();
      it.next();
      it.throw(new Error("x"));
      return 0;
    }`);
    expect(kinds).toContain("TypeError");
  });

  it("catch 解构参数重放：message 绑定精确", () => {
    const r = call(`export function f() {
      let n = "";
      function* g() { try { yield 1; } catch ({ message }) { n = message; } }
      const it = g();
      it.next();
      it.throw(new Error("boom"));
      return n;
    }`);
    expect(formatAbs(r.result)).toBe('"boom"  #exact');
  });

  it("catch 体写对象成员：别名看到同一 mutation（身份保持）", () => {
    const r = call(`export function f() {
      let a = { v: 0 };
      const b = a;
      function* g() { try { yield 1; } catch { a.v = 5; } }
      const it = g();
      it.next();
      it.throw(new Error("x"));
      return b.v;
    }`);
    expect(formatAbs(r.result)).toBe("5  #exact");
  });

  it("catch 后仍有写语句（非终端尾位）：不可证明重放，保持 unknown", () => {
    const r = call(`export function f() {
      let n = 0;
      function* g() { try { yield 1; } catch { n = 5; } n = n + 1; }
      const it = g();
      it.next();
      it.throw(new Error("x"));
      return n;
    }`);
    expect(formatAbs(r.result)).toBe("unknown  #opaque");
  });

  it("内层 finalizer 先于外层 catch：顺序不可安全重放，保持 unknown", () => {
    const r = call(`export function f() {
      let n = 0;
      function* g() {
        try { try { yield 1; } finally { n = 2; } } catch { n = n + 10; }
      }
      const it = g();
      it.next();
      it.throw(new Error("x"));
      return n;
    }`);
    expect(formatAbs(r.result)).toBe("unknown  #opaque");
  });

  it("catch 写入被安全重放 finalizer 覆盖 ⇒ 精确 finalizer 写值", () => {
    const r = call(`export function f() {
      let n = 0;
      function* g() { try { yield 1; } catch { n = 5; } finally { n = 7; } }
      const it = g();
      it.next();
      it.throw(new Error("x"));
      return n;
    }`);
    expect(formatAbs(r.result)).toBe("7  #exact");
  });

  it("已完成生成器再次 .throw 不重跑 finalizer（只抛注入错误）", () => {
    const r = call(`export function f() {
      let n = 0;
      function* g() {
        try { yield 1; } catch { n = n + 1; } finally { n = n + 10; }
      }
      const it = g();
      it.next();
      it.throw(new Error("x"));
      try { it.throw(new Error("y")); } catch {}
      return n;
    }`);
    expect(formatAbs(r.result)).toBe("11  #exact");
  });

  it("catch 含 yield + finally：不重放 finalizer，写入仍保守宽化未知", () => {
    const r = call(`export function f() {
      let n = 0;
      function* g() { try { yield 1; } catch { n = 5; yield 2; } finally { let z = 1; } }
      const it = g();
      it.next();
      it.throw(new Error("x"));
      return n;
    }`);
    expect(formatAbs(r.result)).toBe("unknown  #opaque");
  });
});

describe("fallback yield* 委托显式 throw / 效果段号对齐", () => {
  it("内层生成器先 yield 再显式 throw：外层首个 next 交付 1，第二个才抛 TypeError", () => {
    const r = call(`export function f() {
      function* inner() { yield 1; throw new TypeError("after"); }
      function* outer() { yield* inner(); }
      const it = outer();
      const a = it.next();
      let b;
      try { const x = it.next(); b = "v:" + x.value; }
      catch (e) { b = "threw:" + e.name; }
      return a.value + ":" + a.done + ":" + b;
    }`);
    expect(formatAbs(r.result)).toBe('"1:false:threw:TypeError"  #exact');
  });

  it("外层 try/catch 捕获委托末段 throw 后继续 yield（native 顺序）", () => {
    const r = call(`export function f() {
      function* inner() { yield 1; throw new TypeError("after"); }
      function* outer() {
        try { yield* inner(); } catch (e) { yield "caught:" + e.name; }
      }
      return [...outer()].join(",");
    }`);
    expect(formatAbs(r.result)).toBe('"1,caught:TypeError"  #exact');
  });

  it("委托内 yield 之后的效果在第二个 next() 才 surface（不再提前）", () => {
    const first = effectKindsOf(`export function f(o) {
      function* inner() { yield 1; o.x; yield 2; }
      function* outer() { yield* inner(); }
      const it = outer(); it.next(); return 1;
    }`, "f", [anyAbs]);
    expect(first).toEqual([]);
    const second = effectKindsOf(`export function f(o) {
      function* inner() { yield 1; o.x; yield 2; }
      function* outer() { yield* inner(); }
      const it = outer(); it.next(); it.next(); return 1;
    }`, "f", [anyAbs]);
    expect(second).toContain("TypeError");
  });

  it(".throw 进入委托内层 catch（可再 yield）不判外层定值抛，done 保守并", () => {
    const r = call(`export function f() {
      function* inner() { try { yield 1; } catch (e) { yield 9; } }
      function* outer() { yield* inner(); }
      const it = outer();
      it.next();
      return it.throw(new Error("x")).done;
    }`);
    expect(isNever(r.throws)).toBe(true);
    expect(r.result.shape.k).toBe("sum");
  });

  it("委托 .throw 进入可重放内层 catch：内层写入精确落地且外层 done true", () => {
    const r = call(`export function f() {
      let n = 0;
      function* inner() { try { yield 1; } catch { n = 5; } }
      function* outer() { yield* inner(); }
      const it = outer();
      it.next();
      const r = it.throw(new Error("x"));
      return n + ":" + r.done;
    }`);
    expect(formatAbs(r.result)).toBe('"5:true"  #exact');
  });

  it("委托 .throw 内层 catch 重抛：外层无 catch 时精确抛 TypeError", () => {
    const r = call(`export function f() {
      function* inner() { try { yield 1; } catch (e) { throw new TypeError("inner"); } }
      function* outer() { yield* inner(); }
      const it = outer();
      it.next();
      try { it.throw(new Error("x")); return "no"; } catch (e) { return "caught:" + e.name; }
    }`);
    expect(formatAbs(r.result)).toBe('"caught:TypeError"  #exact');
  });

  it("委托 .throw 内层 catch 重抛：外层 catch 重放精确捕获 e.name", () => {
    const r = call(`export function f() {
      let n = "";
      function* inner() { try { yield 1; } catch (e) { throw new TypeError("inner"); } }
      function* outer() { try { yield* inner(); } catch (e) { n = e.name; } }
      const it = outer();
      it.next();
      it.throw(new Error("x"));
      return n;
    }`);
    expect(formatAbs(r.result)).toBe('"TypeError"  #exact');
  });

  it("委托 .throw 进入内层 catch（含 yield）：写入保守 unknown（不再 wrong-exact 0）", () => {
    const r = call(`export function f() {
      let n = 0;
      function* inner() { try { yield 1; } catch { n = 5; yield 9; } }
      function* outer() { yield* inner(); }
      const it = outer();
      it.next();
      it.throw(new Error("x"));
      return n;
    }`);
    expect(formatAbs(r.result)).toBe("unknown  #opaque");
  });

  it("async 委托 .throw 进入内层 catch：写入与收口精确", () => {
    const r = call(`export async function f() {
      let n = 0;
      async function* inner() { try { yield 1; } catch { n = 5; } }
      async function* outer() { yield* inner(); }
      const it = outer();
      await it.next();
      await it.throw(new Error("x"));
      return n;
    }`);
    expect(formatAbs(r.result)).toBe("promise<5>  #path");
  });
});

describe("fallback cell 与共享别名身份回归", () => {
  it("cell 后备绑定按挂起点回放 v，别名看到同一对象 mutation", () => {
    const r = call(`export function f() {
      let a = { v: 0 };
      const b = a;
      function* g() { a.v = 1; if (true) { yield 1; } a.v = 5; yield 2; }
      const it = g();
      it.next();
      return b.v;
    }`);
    expect(formatAbs(r.result)).toBe("1  #exact");
    const bothLet = call(`export function f() {
      let a = { v: 0 };
      let b = a;
      function* g() { a.v = 1; if (true) { yield 1; } a.v = 5; yield 2; }
      const it = g();
      it.next();
      return b.v;
    }`);
    expect(formatAbs(bothLet.result)).toBe("1  #exact");
    const eq = call(`export function f() {
      let a = { v: 0 };
      const b = a;
      function* g() { a.v = 1; if (true) { yield 1; } a.v = 5; yield 2; }
      const it = g();
      it.next();
      return a === b;
    }`);
    expect(formatAbs(eq.result)).toBe("true  #exact");
  });
});

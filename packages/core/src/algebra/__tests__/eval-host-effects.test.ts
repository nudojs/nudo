/**
 * 求值引擎宿主副作用守卫：fetch / 定时器等宿主全局不得真实执行。
 * 直接执行会把 Abs 实参喂给原生实现——fetch(unknownAbs) 以 "[object Object]"
 * 发起真请求（ERR_INVALID_URL / 未处理 rejection 崩掉分析进程）。
 * 命中即 fail-closed（opaque unknown + 截断上报）。
 */
import { describe, it, expect, afterEach } from "vitest";
import { runTranspiled, callTranspiledExportFull, checkSource, pTrue, strLit, $lit } from "@nudojs/core";
import { abs } from "../abs.ts";
import { litValue } from "../abs.ts";
import { effects } from "./eval-helpers.ts";
import { l2Count, sigOf } from "./nudo-constraints.ts";
import { setAbsTruncationCollector, setCapabilityMode } from "@nudojs/core/internal";

function callFn(src: string, name: string, args: unknown[] = []) {
  const run = runTranspiled(src, { mode: "analyze" });
  return callTranspiledExportFull(run, name, args as never[]);
}

const origFetch = globalThis.fetch;
const origSetTimeout = globalThis.setTimeout;
const origWS = (globalThis as Record<string, unknown>).WebSocket;
const origXhr = (globalThis as Record<string, unknown>).XMLHttpRequest;
const origEs = (globalThis as Record<string, unknown>).EventSource;

afterEach(() => {
  globalThis.fetch = origFetch;
  globalThis.setTimeout = origSetTimeout;
  const g = globalThis as Record<string, unknown>;
  if (origWS === undefined) delete g.WebSocket; else g.WebSocket = origWS;
  if (origXhr === undefined) delete g.XMLHttpRequest; else g.XMLHttpRequest = origXhr;
  if (origEs === undefined) delete g.EventSource; else g.EventSource = origEs;
});

describe("B host side-effect guard", () => {
  it("fetch 不真实执行：fail-closed opaque + 截断上报", () => {
    let called = 0;
    globalThis.fetch = ((..._a: unknown[]) => {
      called++;
      return Promise.reject(new Error("must not run"));
    }) as typeof fetch;

    const seen: string[] = [];
    setAbsTruncationCollector((l: string) => seen.push(l));
    try {
      const r = callFn(`export function load(url) { return fetch(url); }`, "load", [
        strLit("https://example.com"),
      ]);
      expect(called).toBe(0);
      expect(r.result.shape.k).toBe("unknown");
      expect(r.result.conf).toBe("opaque");
      expect(seen).toContain("#host-effect:fetch");
    } finally {
      setAbsTruncationCollector(null);
    }
  });

  it("别名引用（const f = fetch）同样不执行", () => {
    let called = 0;
    globalThis.fetch = ((..._a: unknown[]) => {
      called++;
      return Promise.reject(new Error("must not run"));
    }) as typeof fetch;

    const r = callFn(`export function load(url) { const f = fetch; return f(url); }`, "load", [
      strLit("https://example.com"),
    ]);
    expect(called).toBe(0);
    expect(r.result.conf).toBe("opaque");
  });

  it("setTimeout 不排真实定时器", () => {
    let scheduled = 0;
    globalThis.setTimeout = ((..._a: unknown[]) => {
      scheduled++;
      return 0 as never;
    }) as unknown as typeof setTimeout;

    const r = callFn(`export function later(cb) { return setTimeout(cb, 0); }`, "later", [
      $lit(undefined),
    ]);
    expect(scheduled).toBe(0);
    expect(r.result.conf).toBe("opaque");
  });

  it("普通宿主函数（非守卫名单）仍真实执行", () => {
    let called = 0;
    (globalThis as Record<string, unknown>).__nudoProbe = () => {
      called++;
      return 42;
    };
    try {
      callFn(`export function probe() { return __nudoProbe(); }`, "probe", []);
      expect(called).toBe(1);
    } finally {
      delete (globalThis as Record<string, unknown>).__nudoProbe;
    }
  });

  it("check 面：nudo:host-effect-blocked（info），不误报 recursion-truncated", () => {
    const src = `export function load(url) { return fetch(url); }`;
    const r = checkSource("/t/net.js", src, pTrue);
    const blocked = r.issues.filter((i) => i.code === "nudo:host-effect-blocked");
    expect(blocked.length).toBeGreaterThanOrEqual(1);
    expect(blocked[0]!.severity).toBe("info");
    expect(blocked[0]!.message).toContain("fetch");
    expect(r.issues.filter((i) => i.code === "nudo:recursion-truncated")).toHaveLength(0);
  });

  it("new WebSocket：构造器不真实执行，fail-closed opaque", () => {
    let constructed = 0;
    class FakeWS {
      constructor() {
        constructed++;
        throw new Error("must not construct");
      }
    }
    (globalThis as Record<string, unknown>).WebSocket = FakeWS;

    const seen: string[] = [];
    setAbsTruncationCollector((l: string) => seen.push(l));
    try {
      const r = callFn(`export function open(u) { return new WebSocket(u); }`, "open", [
        strLit("wss://example.com"),
      ]);
      expect(constructed).toBe(0);
      expect(r.result.shape.k).toBe("unknown");
      expect(r.result.conf).toBe("opaque");
      expect(seen).toContain("#host-effect:WebSocket");
    } finally {
      setAbsTruncationCollector(null);
    }
  });

  it("new XMLHttpRequest / EventSource 同样不真实构造", () => {
    let xhrCtor = 0;
    let esCtor = 0;
    (globalThis as Record<string, unknown>).XMLHttpRequest = function FakeXhr() {
      xhrCtor++;
      throw new Error("must not construct");
    };
    (globalThis as Record<string, unknown>).EventSource = function FakeEs() {
      esCtor++;
      throw new Error("must not construct");
    };

    const r1 = callFn(`export function mk() { return new XMLHttpRequest(); }`, "mk", []);
    const r2 = callFn(`export function mk2(u) { return new EventSource(u); }`, "mk2", [
      strLit("https://example.com/es"),
    ]);
    expect(xhrCtor).toBe(0);
    expect(esCtor).toBe(0);
    expect(r1.result.conf).toBe("opaque");
    expect(r2.result.conf).toBe("opaque");
  });

  it("非守卫构造器（new Date）仍走正常 brand 路径", () => {
    const r = callFn(`export function d() { return new Date(0); }`, "d", []);
    // 非名单构造器不得被守卫打成 opaque unknown
    expect(r.result.shape.k).not.toBe("unknown");
    expect(r.result.conf).not.toBe("opaque");
  });
});

/**
 * 定时器清除族（clearTimeout / clearInterval / clearImmediate）实参不做
 * ToString/ToNumber——node v26 实测：Symbol / 对象 / bigint / null /
 * undefined / `valueOf`·`toString` 抛错的对象全不抛（宿主只按句柄身份查表）。
 * 此前裸标识符走宿主全局兜底 `callHostGlobalLiteralOnly`，对**任一**抽象
 * 实参记 may `TypeError`（cause 写 Symbol coercion），把「arm + clear」
 * 常见写法折成假 L2（`--capabilities trusted` 下 exit 1），symbol 实参还
 * 折成假确定 TypeError。修法：兜底按「实参不做强转」分档（函数值身份）。
 */
describe("timer-clear host globals do not coerce arguments", () => {
  it("bare clear* with abstract and symbol handles: undefined, zero may-throws", () => {
    setCapabilityMode("trusted");
    try {
      for (const name of ["clearTimeout", "clearInterval", "clearImmediate"]) {
        expect(
          effects(`export function f(x) { return ${name}(x); }`, "f"),
          `${name} 的抽象句柄不构成 throws 面（宿主不读实参）`,
        ).toEqual([]);
      }
      // symbol 实参：宿主同样不抛（此前落 isSymbolAbs 硬抛成 never）
      expect(effects(`export function f() { return clearTimeout(Symbol("x")); }`, "f")).toEqual([]);
      // 实参形态（bigint / 抛错 valueOf 的对象）也不得引出 may
      expect(
        effects(`export function f() { return clearTimeout({ valueOf() { throw new TypeError("boom"); } }); }`, "f"),
      ).toEqual([]);
      // 返回值面：宿主恒 undefined
      const r = runTranspiled(`export function f(x) { return clearTimeout(x); }`, { mode: "analyze" });
      const out = litValue(callTranspiledExportFull(r, "f", [abs({ k: "any" }, undefined, undefined, "path")]).result);
      expect(out).toEqual({ ok: true, value: undefined });
    } finally {
      setCapabilityMode(undefined);
    }
  });

  it("arm-then-clear entry face: undefined, no L2 may-throw", () => {
    setCapabilityMode("trusted");
    try {
      const src = `export function armAndClear() {
  const t = setTimeout(() => {}, 10);
  clearTimeout(t);
}`;
      const rep = checkSource("/t/timer-clear.ts", src, pTrue);
      expect(sigOf(rep, "armAndClear")).toBe("undefined");
      expect(l2Count(rep, "armAndClear")).toBe(0);
    } finally {
      setCapabilityMode(undefined);
    }
  });

  it("coercing host globals keep the may-throw gate (control)", () => {
    setCapabilityMode("trusted");
    try {
      // 抽象实参做 ToString 的宿主函数：诚实 may（native Symbol 会抛）；
      // 类构造器无权 new：native TypeError——两档都不得因新豁免被吞掉
      expect(effects(`export function f(x) { return decodeURIComponent(x); }`, "f")).toContain("TypeError");
      expect(effects(`export function f(x) { return TextEncoder(x); }`, "f")).toContain("TypeError");
      // 确定环：Symbol 实参给 ToString 面 ⇒ 确定抛（throws 面，不是 may）
      const symRun = runTranspiled(`export function f() { return encodeURIComponent(Symbol("x")); }`, { mode: "analyze" });
      expect(callTranspiledExportFull(symRun, "f", []).result.shape.k).toBe("never");
    } finally {
      setCapabilityMode(undefined);
    }
  });
});

/**
 * Symbol.for 容器键此前走抽象键臂 → fresh 未注册 symbol →
 * `Symbol.for([1]) === Symbol.for("1")` 错折 false。修复：键 ToString
 * 具体化（闭 tuple join(",") / 闭普通对象 "[object Object]"，复用模板
 * ToString 投影）→ 按具体串入注册表（与同串调用同一符号）；不可判定键
 * → 键 Abs 身份驻留（=== 退化 unknown 而非假 false），keyFor 保守
 * 抽象 string（不折 undefined）。
 */
import { describe, it, expect } from "vitest";
import { litValue, formatShape, anyAbs, unknown } from "@nudojs/core";
import { runTranspiled, callTranspiledExportFull } from "../exec/run.ts";
import { call, throwsError } from "./eval-helpers.ts";
import { abs } from "../abs.ts";
import { checkSource, pTrue } from "../index.ts";
import { sigOf, l2Count } from "./nudo-constraints.ts";

/** 注册符号 `Symbol.for("x")` 的 Abs（经真实求值路径取得，身份即注册表项） */
function regSym() {
  return call(`export function f() { return Symbol.for("x"); }`).result;
}

/** fresh 符号 `Symbol("x")` 的 Abs（带 symbol 元数据的创建事件） */
function freshSym() {
  return call(`export function f() { return Symbol("x"); }`).result;
}

describe("Symbol.for container-literal keys intern by ToString", () => {
  it("Symbol.for([1]) === Symbol.for(\"1\")", () => {
    expect(litValue(call(`export function f() { return Symbol.for([1]) === Symbol.for("1"); }`).result))
      .toEqual({ ok: true, value: true });
  });

  it("Symbol.for([1]) === Symbol.for([1]) — same-key interning", () => {
    expect(litValue(call(`export function f() { return Symbol.for([1]) === Symbol.for([1]); }`).result))
      .toEqual({ ok: true, value: true });
  });

  it("Symbol.for([1, 2]) === Symbol.for(\"1,2\")", () => {
    expect(litValue(call(`export function f() { return Symbol.for([1, 2]) === Symbol.for("1,2"); }`).result))
      .toEqual({ ok: true, value: true });
  });

  it("Symbol.for([]) === Symbol.for(\"\")", () => {
    expect(litValue(call(`export function f() { return Symbol.for([]) === Symbol.for(""); }`).result))
      .toEqual({ ok: true, value: true });
  });

  it("Symbol.for({a: 1}) === Symbol.for(\"[object Object]\")", () => {
    expect(litValue(call(`export function f() { return Symbol.for({a: 1}) === Symbol.for("[object Object]"); }`).result))
      .toEqual({ ok: true, value: true });
  });

  it("variable holding a container interns identically", () => {
    expect(litValue(call(`export function f() { const a = [1]; return Symbol.for(a) === Symbol.for("1"); }`).result))
      .toEqual({ ok: true, value: true });
  });

  it("primitive-literal keys stay correct (control)", () => {
    expect(litValue(call(`export function f() { return Symbol.for(123) === Symbol.for("123"); }`).result))
      .toEqual({ ok: true, value: true });
  });

  it("description reflects the stringified key", () => {
    expect(litValue(call(`export function f() { return Symbol.for([1]).description; }`).result))
      .toEqual({ ok: true, value: "1" });
  });

  it("keyFor reverses the interned container key", () => {
    expect(litValue(call(`export function f() { return Symbol.keyFor(Symbol.for([1])); }`).result))
      .toEqual({ ok: true, value: "1" });
  });

  it("abstract key: same Abs reuses one symbol (=== true), no wrong-definite false", () => {
    const exports = runTranspiled(
      `export function f(x) { return Symbol.for(x) === Symbol.for(x); }`,
      { mode: "analyze" },
    );
    const r = callTranspiledExportFull(exports, "f", [anyAbs]);
    expect(litValue(r.result)).toEqual({ ok: true, value: true });
  });

  it("distinct abstract keys degrade to unknown, never definite false", () => {
    // 原生：两个抽象键的串可能相等 → === 不可判（boolean 域），不得折 false
    const exports = runTranspiled(
      `export function f(x, y) { return Symbol.for(x) === Symbol.for(y); }`,
      { mode: "analyze" },
    );
    const r = callTranspiledExportFull(exports, "f", [anyAbs, unknown]);
    const lv = litValue(r.result);
    expect(lv.ok).toBe(false);
    expect(formatShape(r.result)).toBe("boolean");
  });

  it("keyFor on an abstract-key symbol stays an abstract string (not undefined)", () => {
    // 原生 keyFor 恒返注册 key 字符串——不得折 undefined（wrong-definite）
    const exports = runTranspiled(
      `export function f(x) { return Symbol.keyFor(Symbol.for(x)); }`,
      { mode: "analyze" },
    );
    const r = callTranspiledExportFull(exports, "f", [anyAbs]);
    const lv = litValue(r.result);
    expect(lv.ok).toBe(false);
    expect(formatShape(r.result)).toBe("string");
  });
});

describe("Symbol.keyFor on abstract symbol receivers", () => {
  /**
   * 回归：注册表未命中被一律当成「未注册 fresh symbol」⇒ `s: symbol` 注解
   * （可能是调用方传入的 `Symbol.for(...)`）折 definite `undefined`、dts 发
   * `(s: symbol): undefined`（消费方把 `string` 当 `undefined` 用零诊断），
   * 而同一函数 call-site 传注册符号返回 `"x"`。抽象 `symbol` 原始值（无
   * symbol 元数据的创建事件）⇒ `string | undefined`，与 `keyForAny` 同口径；
   * 只有带元数据的创建事件（`Symbol("x")` 的产物）能确定未注册。
   * Route A 下入口注解不参与域：keyForParam 与剥注解的 any 形参同结论；
   * 显式抽象 symbol 原始值的口径由下方 call-site 用例覆盖。
   */
  it("Route A：symbol 注解不参与入口域（.ts 与剥注解 .js 同结论）；registered/fresh creations stay definite", () => {
    const annotated = `
export function keyForParam(s: symbol) { return Symbol.keyFor(s); }
export function keyForRegistered() { return Symbol.keyFor(Symbol.for("x")); }
export function keyForFresh() { return Symbol.keyFor(Symbol("x")); }
export function keyForAny(a: any) { return Symbol.keyFor(a); }
`;
    const stripped = `
export function keyForParam(s) { return Symbol.keyFor(s); }
export function keyForRegistered() { return Symbol.keyFor(Symbol.for("x")); }
export function keyForFresh() { return Symbol.keyFor(Symbol("x")); }
export function keyForAny(a) { return Symbol.keyFor(a); }
`;
    const ts = checkSource("/t/key-for-abstract.ts", annotated, pTrue);
    const js = checkSource("/t/key-for-abstract.js", stripped, pTrue);
    expect(ts.signatures.map((s) => [s.name, s.display, s.throws])).toEqual(
      js.signatures.map((s) => [s.name, s.display, s.throws]),
    );
    expect(ts.issues.map((i) => [i.code, i.fn])).toEqual(
      js.issues.map((i) => [i.code, i.fn]),
    );
    expect(sigOf(ts, "keyForParam")).toBe("string | undefined throws TypeError");
    expect(sigOf(ts, "keyForRegistered")).toBe('"x"');
    expect(sigOf(ts, "keyForFresh")).toBe("undefined");
    expect(sigOf(ts, "keyForAny")).toBe("string | undefined throws TypeError");
    expect(l2Count(ts, "keyForParam")).toBe(1);
  });

  it("call-site receivers keep the definite arms (registered -> key, fresh -> undefined)", () => {
    expect(litValue(call(`export function f(s) { return Symbol.keyFor(s); }`, "f", [regSym()]).result))
      .toEqual({ ok: true, value: "x" });
    expect(litValue(call(`export function f(s) { return Symbol.keyFor(s); }`, "f", [freshSym()]).result))
      .toEqual({ ok: true, value: undefined });
    // 无 symbol 元数据的抽象 prim symbol（成员读产物同族）⇒ 联合
    const abstractSym = abs({ k: "prim", type: "symbol" }, undefined, undefined, "path");
    const r = call(`export function f(s) { return Symbol.keyFor(s); }`, "f", [abstractSym]);
    expect(litValue(r.result).ok).toBe(false);
    expect(formatShape(r.result)).toBe("string | undefined");
  });

  it("non-symbol literals still throw TypeError (control)", () => {
    expect(throwsError(call(`export function f() { return Symbol.keyFor(1); }`).throws, "TypeError")).toBe(true);
    expect(throwsError(call(`export function f() { return Symbol.keyFor("a"); }`).throws, "TypeError")).toBe(true);
  });
});

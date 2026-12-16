/**
 * wave 9 回归：Object 静态 / JSON 族的 throws 域 + 值域（bug-report
 * ）。
 *
 * 不变量：原生异常不得折成 result=…, throws=never；node v26 为准（与
 * bug 文本冲突处以 node 实测为准）：
 * - setPrototypeOf：nullish target 定抛；prim **target 原生合法**
 * （Type(O) 非 Object → 返回原值，node 实测 (1,{}) → 1）；prim proto
 * （含 symbol prim，无 lit 项）定抛；any target/proto → may。
 * - create：prim proto（symbol prim / 抽象 prim）定抛；any → may。
 * - getOwnPropertyNames/Symbols/Descriptor 建模：nullish 接收者
 * 定抛；obj/tuple/string 投影自有字符串键（含 length/不可枚举）；
 * any → may + 保守值。
 * - defineProperty：非对象描述符（缺省/nullish/prim）定抛；
 * any → may；[] 等对象描述符合法。
 * - JSON.parse：symbol prim 定抛（ToString）；any 文本 → may。
 * - fromEntries：非可迭代接收者/非对象条目（含字符串条目与
 * hole）定抛；[k,v] 元组投影；symbol 键保留（node：不 ToString）。
 * - JSON.stringify：any/抽象接收者 may（BigInt/循环/toJSON）；
 * symbol/fn 成员原生**省略不抛**（{a:Symbol()} → "{}"、[Symbol()] →
 * "[null]" 折叠）；bigint prim 任何位置定抛。
 * - JSON.parse reviver：node 实测**非 callable reviver 原生忽略**
 * （parse("{}",1) → {}，无 TypeError）——bug 文本校正；callable reviver
 * 值域保守 unknown；解析失败 SyntaxError 先于 reviver。
 * - keys/values/entries：缺省/nullish 定抛；any → may。
 * - assign/getPrototypeOf：symbol prim 接收者定抛（V8 ToObject
 * 特例）；number/string/boolean/bigint 装箱合法。
 */
import { describe, it, expect } from "vitest";
import { runTranspiled, callTranspiledExportFull, litValue, abs } from "@nudojs/core";
import { runWithMayThrowSession, setMayThrowCollector, type MayThrowEffect } from "../diagnostics/may-throw.ts";
import { absTypeForTsTypeText } from "../contract/ts-type-shape.ts";
import { checkSource } from "../check/check.ts";
import { pTrue } from "../pred.ts";
import { call, isNever, throwsError, tupleEls, objSlots } from "./eval-helpers.ts";
import { l2Count } from "./nudo-constraints.ts";

const anyAbs = abs({ k: "any" }, undefined, undefined, "path");

/** 源级求值（带显式实参 Abs）：{ value, throws, effects } 三面 */
function evalSrcArgs(
  src: string,
  args: unknown[],
  fnName = "f",
): { value: unknown; throws: unknown; effects: string[] } {
  const run = runTranspiled(src, { mode: "analyze" });
  const effects: MayThrowEffect[] = [];
  let result: { result?: unknown; throws?: unknown } = {};
  runWithMayThrowSession(() => {
    setMayThrowCollector((e) => effects.push(e));
    try {
      result = callTranspiledExportFull(run, fnName, args as never[]) as never;
    } catch {
      /* 入口整抛：效果经 throws 面表达 */
    }
    setMayThrowCollector(null);
  });
  return {
    value: result.result,
    throws: result.throws,
    effects: [...new Set(effects.map((e) => e.kind))],
  };
}

/** 源级求值（带 any 实参）：{ value, throws, effects } 三面 */
function evalSrc(
  src: string,
  fnName = "f",
): { value: unknown; throws: unknown; effects: string[] } {
  return evalSrcArgs(src, [anyAbs], fnName);
}

// --- Object.setPrototypeOf ------------------------------------------

describe("Object.setPrototypeOf target/proto validation", () => {
  it("nullish target throws TypeError", () => {
    for (const src of [
      `export function f() { return Object.setPrototypeOf(null, {}); }`,
      `export function f() { return Object.setPrototypeOf(undefined, {}); }`,
    ]) {
      const r = call(src);
      expect(isNever(r.result), src).toBe(true);
      expect(throwsError(r.throws, "TypeError"), src).toBe(true);
    }
  });

  it("symbol-prim / abstract-prim proto throws TypeError", () => {
    for (const src of [
      `export function f() { return Object.setPrototypeOf({}, Symbol()); }`,
      `export function f() { return Object.setPrototypeOf({}, undefined); }`,
      `export function f() { return Object.setPrototypeOf({}, 1); }`,
    ]) {
      const r = call(src);
      expect(isNever(r.result), src).toBe(true);
      expect(throwsError(r.throws, "TypeError"), src).toBe(true);
    }
  });

  it("abstract target records may TypeError (value unchanged)", () => {
    const r = evalSrc(`export function f(x) { return Object.setPrototypeOf(x, {}); }`);
    expect(r.effects).toContain("TypeError");
    expect(isNever(r.value)).toBe(false);
  });

  it("controls: ({}, null) folds; prim target legal (returns receiver)", () => {
    const c1 = call(`export function f() { return Object.setPrototypeOf({}, null); }`);
    expect(isNever(c1.result)).toBe(false);
    expect(isNever(c1.throws)).toBe(true);
    const c2 = call(`export function f() { return Object.setPrototypeOf(1, {}); }`);
    expect(litValue(c2.result)).toEqual({ ok: true, value: 1 });
    expect(isNever(c2.throws)).toBe(true);
  });

  it("caught by try/catch", () => {
    expect(
      litValue(call(`export function f() { try { Object.setPrototypeOf(null, {}); } catch(e) { return 'caught'; } return 'missed'; }`).result),
    ).toEqual({ ok: true, value: "caught" });
  });
});

// --- Object.create ---------------------------------------------------

describe("Object.create proto validation", () => {
  it("symbol-prim proto throws TypeError", () => {
    const r = call(`export function f() { return Object.create(Symbol()); }`);
    expect(isNever(r.result)).toBe(true);
    expect(throwsError(r.throws, "TypeError")).toBe(true);
  });

  it("abstract proto records may TypeError", () => {
    const r = evalSrc(`export function f(x) { return Object.create(x); }`);
    expect(r.effects).toContain("TypeError");
  });

  it("controls: null folds nullProto", () => {
    const c2 = call(`export function f() { return Object.create(null); }`);
    expect(isNever(c2.result)).toBe(false);
    expect(isNever(c2.throws)).toBe(true);
    expect(objSlots(c2.result)).toEqual({});
  });
});

// --- getOwnPropertyNames / Symbols / Descriptor ----------------------

describe("Object.getOwnPropertyNames/Symbols/Descriptor", () => {
  it("nullish receiver throws TypeError", () => {
    for (const src of [
      `export function f() { return Object.getOwnPropertyNames(null); }`,
      `export function f() { return Object.getOwnPropertySymbols(null); }`,
      `export function f() { return Object.getOwnPropertyDescriptor(null, "a"); }`,
      `export function f() { return Object.getOwnPropertyNames(); }`,
    ]) {
      const r = call(src);
      expect(isNever(r.result), src).toBe(true);
      expect(throwsError(r.throws, "TypeError"), src).toBe(true);
    }
  });

  it("abstract receiver records may TypeError", () => {
    const r = evalSrc(`export function f(x) { return Object.getOwnPropertyNames(x); }`);
    expect(r.effects).toContain("TypeError");
    expect((r.value as { shape?: { k?: string; element?: unknown } }).shape?.k).toBe("arr");
  });

  it("getOwnPropertyNames folds string keys (incl. length / non-enumerable)", () => {
    expect(tupleEls(call(`export function f() { return Object.getOwnPropertyNames({a:1}); }`).result)).toEqual(["a"]);
    expect(tupleEls(call(`export function f() { return Object.getOwnPropertyNames([,1]); }`).result)).toEqual(["1", "length"]);
    expect(tupleEls(call(`export function f() { return Object.getOwnPropertyNames("ab"); }`).result)).toEqual(["0", "1", "length"]);
    expect(tupleEls(call(`export function f() { return Object.getOwnPropertyNames(1); }`).result)).toEqual([]);
    expect(tupleEls(call(`export function f() { return Object.getOwnPropertyNames(Symbol()); }`).result)).toEqual([]);
  });

  it("getOwnPropertyNames includes defineProperty non-enumerable keys", () => {
    expect(
      tupleEls(
        call(`export function f() { const o = {a:1}; Object.defineProperty(o, "b", {value: 2, enumerable: false}); return Object.getOwnPropertyNames(o); }`).result,
      ),
    ).toEqual(["a", "b"]);
  });

  it("getOwnPropertySymbols folds own symbol keys (native: [] for a plain object)", () => {
    // 族 65 · （BC #44）：自有 symbol 键集**可判**时折精确元组——
    // 原生 Object.getOwnPropertySymbols({a:1}) === []（node v26.10.0 实测：
    // 普通对象 / 数组 / 字符串 / 数字 / 函数 / Error 实例 / TA 实例 /
    // 生成器对象 ⇒ []；Math / JSON / Intl / Reflect ⇒ [Symbol.toStringTag]）。
    // 此前恒折保守 symbol[]（"可能有任意符号"）⇒ 与原生不符。
    // 抽象接收者（键集不可判）**仍**是保守域——不折空（空是自信的确切错值）。
    const r = call(`export function f() { return Object.getOwnPropertySymbols({a:1}); }`).result as {
      shape?: { k?: string };
    };
    expect(r.shape?.k).toBe("tuple");
    expect(tupleEls(call(`export function f() { return Object.getOwnPropertySymbols({a:1}); }`).result)).toEqual([]);
    const abs = call(
      `export function f(x) { return Object.getOwnPropertySymbols(x); }`,
      "f",
      [anyAbs],
    ).result as {
      shape?: { k?: string; element?: { shape?: { k?: string; type?: string } } };
    };
    expect(abs.shape?.k).toBe("arr");
    expect(abs.shape?.element?.shape?.type).toBe("symbol");
  });

  it("getOwnPropertyDescriptor folds data descriptors", () => {
    const d = objSlots(call(`export function f() { return Object.getOwnPropertyDescriptor({a:1}, "a"); }`).result);
    expect(d).toMatchObject({ value: 1, writable: true, enumerable: true, configurable: true });
    const miss = call(`export function f() { return Object.getOwnPropertyDescriptor({a:1}, "b"); }`).result;
    expect(litValue(miss)).toEqual({ ok: true, value: undefined });
    const len = objSlots(call(`export function f() { return Object.getOwnPropertyDescriptor([1], "length"); }`).result);
    expect(len).toMatchObject({ value: 1, writable: true, enumerable: false, configurable: false });
  });
});

// --- Object.defineProperty 描述符校验 ---------------------------------

describe("Object.defineProperty descriptor validation", () => {
  it("non-object descriptor throws TypeError", () => {
    for (const src of [
      `export function f() { return Object.defineProperty({}, "a", 1); }`,
      `export function f() { return Object.defineProperty({}, "a", "s"); }`,
      `export function f() { return Object.defineProperty({}, "a", null); }`,
      `export function f() { return Object.defineProperty({}, "a"); }`,
      `export function f() { return Object.defineProperty({}, "a", Symbol()); }`,
      `export function f() { return Object.defineProperty(); }`,
    ]) {
      const r = call(src);
      expect(isNever(r.result), src).toBe(true);
      expect(throwsError(r.throws, "TypeError"), src).toBe(true);
    }
  });

  it("abstract descriptor records may TypeError", () => {
    const r = evalSrc(`export function f(x, y) { return Object.defineProperty(x, "a", y); }`);
    expect(r.effects).toContain("TypeError");
  });

  it("controls: obj descriptor folds; array descriptor legal (object)", () => {
    const c1 = call(`export function f() { return Object.defineProperty({}, "a", {value: 1}); }`);
    expect(isNever(c1.result)).toBe(false);
    expect(objSlots(c1.result)).toEqual({ a: 1 });
    const c2 = call(`export function f() { return Object.defineProperty({}, "a", []); }`);
    expect(isNever(c2.result)).toBe(false);
    expect(isNever(c2.throws)).toBe(true);
  });

  it("caught by try/catch", () => {
    expect(
      litValue(call(`export function f() { try { Object.defineProperty({}, "a", 1); } catch(e) { return 'caught'; } return 'missed'; }`).result),
    ).toEqual({ ok: true, value: "caught" });
  });
});

// --- ：JSON.parse -------------------------------------------------

describe("JSON.parse symbol ToString", () => {
  it("symbol-prim arg throws TypeError", () => {
    const r = call(`export function f() { return JSON.parse(Symbol()); }`);
    expect(isNever(r.result)).toBe(true);
    expect(throwsError(r.throws, "TypeError")).toBe(true);
  });

  it("abstract arg records may TypeError, value unknown", () => {
    const r = evalSrc(`export function f(x) { return JSON.parse(x); }`);
    expect(r.effects).toContain("TypeError");
    expect((r.value as { shape?: { k?: string } }).shape?.k).toBe("unknown");
  });

  it("controls unchanged: parse('') SyntaxError, parse('1') folds", () => {
    const c1 = call(`export function f() { return JSON.parse(""); }`);
    expect(throwsError(c1.throws, "SyntaxError")).toBe(true);
    expect(litValue(call(`export function f() { return JSON.parse("1"); }`).result)).toEqual({ ok: true, value: 1 });
  });
});

describe("JSON.parse reviver (node-corrected: non-callable ignored)", () => {
  it("non-callable / nullish reviver ignored — folds parsed value, no throw", () => {
    for (const src of [
      `export function f() { return JSON.parse("{}", 1); }`,
      `export function f() { return JSON.parse("{}", null); }`,
      `export function f() { return JSON.parse('{"a":1}', "s"); }`,
      `export function f() { return JSON.parse("[1,2]", []); }`,
    ]) {
      const r = call(src);
      expect(isNever(r.result), src).toBe(false);
      expect(isNever(r.throws), src).toBe(true);
    }
    expect(objSlots(call(`export function f() { return JSON.parse("{}", 1); }`).result)).toEqual({});
    expect(objSlots(call(`export function f() { return JSON.parse('{"a":1}', null); }`).result)).toEqual({ a: 1 });
  });

  it("callable reviver degrades to unknown (per-key transform unmodeled)", () => {
    const r = call(`export function f() { return JSON.parse("{}", function (k, v) { return v; }); }`);
    expect(isNever(r.result)).toBe(false);
    expect((r.result as { shape?: { k?: string } }).shape?.k).toBe("unknown");
  });

  it("abstract reviver: unknown value, no shape-throw effect", () => {
    const r = evalSrc(`export function f(x) { return JSON.parse("{}", x); }`);
    expect((r.value as { shape?: { k?: string } }).shape?.k).toBe("unknown");
    expect(r.effects).not.toContain("TypeError");
  });

  it("parse failure (SyntaxError) precedes reviver handling", () => {
    const r = call(`export function f() { return JSON.parse("{", 1); }`);
    expect(isNever(r.result)).toBe(true);
    expect(throwsError(r.throws, "SyntaxError")).toBe(true);
  });
});

// --- JSON.stringify ---------------------------------------------------

describe("JSON.stringify abstract may-throw + symbol/fn omission", () => {
  it("abstract receiver records may TypeError, stays string partial", () => {
    for (const src of [
      `export function f(x) { return JSON.stringify(x); }`,
      `export function f(x) { return JSON.stringify({ a: x }); }`,
    ]) {
      const r = evalSrc(src);
      expect(r.effects, src).toContain("TypeError");
      expect((r.value as { shape?: { k?: string; type?: string } }).shape?.type).toBe("string");
    }
  });

  it("symbol/fn members are omitted natively — folds exact, no throw", () => {
    expect(litValue(call(`export function f() { return JSON.stringify({ a: Symbol() }); }`).result)).toEqual({ ok: true, value: "{}" });
    expect(litValue(call(`export function f() { return JSON.stringify([Symbol()]); }`).result)).toEqual({ ok: true, value: "[null]" });
    expect(litValue(call(`export function f() { return JSON.stringify({ a: () => 1 }); }`).result)).toEqual({ ok: true, value: "{}" });
    const c = call(`export function f() { return JSON.stringify({ a: Symbol() }); }`);
    expect(isNever(c.throws)).toBe(true);
  });

  it("abstract bigint prim receiver throws TypeError (definite)", () => {
    // v*1n（any × bigint）→ bigint prim（无 lit）→ stringify 定抛
    //（与字面量 1n 的宿主抛同面；控制组见下一测试）
    const rr = evalSrc(`export function f(v) { return JSON.stringify(v * 1n); }`);
    expect(isNever(rr.value)).toBe(true);
    expect(throwsError(rr.throws, "TypeError")).toBe(true);
  });

  it("controls: literal bigint throws, plain object folds exact", () => {
    const c1 = call(`export function f() { return JSON.stringify(1n); }`);
    expect(throwsError(c1.throws, "TypeError")).toBe(true);
    expect(litValue(call(`export function f() { return JSON.stringify({ a: 1 }); }`).result)).toEqual({ ok: true, value: '{"a":1}' });
  });

  it("symbol 元素域可序列化（对象省略 / 数组 null，均不抛）；bigint 元素域仍记 may TypeError", () => {
    const src = `export function f(xs) { return JSON.stringify(xs); }`;
    const sym = evalSrcArgs(src, [absTypeForTsTypeText("symbol[]")!]);
    expect(sym.effects).not.toContain("TypeError");
    expect(isNever(sym.throws)).toBe(true);
    expect((sym.value as { shape?: { k?: string; type?: string } }).shape).toMatchObject({
      k: "prim",
      type: "string",
    });
    const symObj = evalSrcArgs(`export function f(xs) { return JSON.stringify({ xs }); }`, [
      absTypeForTsTypeText("symbol[]")!,
    ]);
    expect(symObj.effects).not.toContain("TypeError");
    const big = evalSrcArgs(src, [absTypeForTsTypeText("bigint[]")!]);
    expect(big.effects).toContain("TypeError");
    expect((big.value as { shape?: { k?: string; type?: string } }).shape).toMatchObject({
      k: "prim",
      type: "string",
    });
  });

  it("Route A：symbol[] / bigint[] 注解不参与入口域（.ts 与剥注解 .js 同结论）", () => {
    const checkBoth = (base: string, annotated: string, stripped: string) => {
      const ts = checkSource(`/t/b576/${base}.ts`, annotated, pTrue);
      const js = checkSource(`/t/b576/${base}.js`, stripped, pTrue);
      expect(ts.signatures.map((s) => [s.name, s.display, s.throws])).toEqual(
        js.signatures.map((s) => [s.name, s.display, s.throws]),
      );
      expect(ts.issues.map((i) => [i.code, i.fn])).toEqual(
        js.issues.map((i) => [i.code, i.fn]),
      );
      return ts;
    };
    const sym = checkBoth(
      "lib",
      `export function stringifySymbols(xs: symbol[]) {\n  return JSON.stringify(xs);\n}\n`,
      `export function stringifySymbols(xs) {\n  return JSON.stringify(xs);\n}\n`,
    );
    expect(sym.signatures.find((s) => s.name === "stringifySymbols")?.display).toBe("string throws TypeError");
    expect(l2Count(sym, "stringifySymbols")).toBeGreaterThan(0);
    const ctl = checkBoth(
      "ctl",
      `export function stringifyBigintError(xs: bigint[]) {\n  return JSON.stringify(xs);\n}\n`,
      `export function stringifyBigintError(xs) {\n  return JSON.stringify(xs);\n}\n`,
    );
    expect(l2Count(ctl, "stringifyBigintError")).toBeGreaterThan(0);
    expect(ctl.signatures.find((s) => s.name === "stringifyBigintError")?.display).toBe("string throws TypeError");
  });
});

// --- Object.keys/values/entries 抽象臂 ---------------------------------

describe("Object.keys/values/entries abstract receiver may-throw", () => {
  it("abstract receiver records may TypeError, partial value unchanged", () => {
    const k = evalSrc(`export function f(x) { return Object.keys(x); }`);
    expect(k.effects).toContain("TypeError");
    expect((k.value as { shape?: { k?: string } }).shape?.k).toBe("arr");
    const v = evalSrc(`export function f(x) { return Object.values(x); }`);
    expect(v.effects).toContain("TypeError");
    const e = evalSrc(`export function f(x) { return Object.entries(x); }`);
    expect(e.effects).toContain("TypeError");
  });

  it("absent receiver throws TypeError (undefined not iterable→ToObject)", () => {
    for (const src of [
      `export function f() { return Object.keys(); }`,
      `export function f() { return Object.values(); }`,
      `export function f() { return Object.entries(); }`,
    ]) {
      const r = call(src);
      expect(isNever(r.result), src).toBe(true);
      expect(throwsError(r.throws, "TypeError"), src).toBe(true);
    }
  });

  it("controls: literal nullish still throws; concrete folds exact", () => {
    expect(throwsError(call(`export function f() { return Object.keys(null); }`).throws, "TypeError")).toBe(true);
    expect(tupleEls(call(`export function f() { return Object.keys({a:1}); }`).result)).toEqual(["a"]);
  });
});

// --- assign / getPrototypeOf symbol 接收者 ------------------------------

describe("Object.assign/getPrototypeOf symbol-prim receiver", () => {
  it("symbol-prim assign target throws TypeError (both engine faces)", () => {
    for (const src of [
      `export function f() { return Object.assign(Symbol(), {}); }`,
      `export function f() { return Object.assign(Symbol(), {a: 1}); }`,
      `export function f() { return Object.assign(Symbol()); }`,
      `export function f() { const s = Symbol(); return Object.assign(s, {a: 1}); }`,
    ]) {
      const r = call(src);
      expect(isNever(r.result), src).toBe(true);
      expect(throwsError(r.throws, "TypeError"), src).toBe(true);
    }
  });

  it("symbol-prim getPrototypeOf receiver throws TypeError", () => {
    const r = call(`export function f() { return Object.getPrototypeOf(Symbol()); }`);
    expect(isNever(r.result)).toBe(true);
    expect(throwsError(r.throws, "TypeError")).toBe(true);
  });

  it("controls: nullish throws; number target legal (boxing bail unknown)", () => {
    expect(throwsError(call(`export function f() { return Object.assign(null, {}); }`).throws, "TypeError")).toBe(true);
    expect(throwsError(call(`export function f() { return Object.getPrototypeOf(null); }`).throws, "TypeError")).toBe(true);
    const c3 = call(`export function f() { return Object.getPrototypeOf(5); }`);
    expect(isNever(c3.result)).toBe(false);
    const c4 = call(`export function f() { return Object.assign(1, {}); }`);
    expect(isNever(c4.result)).toBe(false);
    expect(isNever(c4.throws)).toBe(true);
  });
});

// --- Object.fromEntries ------------------------------------------------

describe("Object.fromEntries validation + projection", () => {
  it("non- iterable receiver / non-object entries throw TypeError", () => {
    for (const src of [
      `export function f() { return Object.fromEntries(1); }`,
      `export function f() { return Object.fromEntries(null); }`,
      `export function f() { return Object.fromEntries(undefined); }`,
      `export function f() { return Object.fromEntries(Symbol()); }`,
      `export function f() { return Object.fromEntries(true); }`,
      `export function f() { return Object.fromEntries(1n); }`,
      `export function f() { return Object.fromEntries("ab"); }`,
      `export function f() { return Object.fromEntries([1]); }`,
      `export function f() { return Object.fromEntries([null]); }`,
      `export function f() { return Object.fromEntries([, ["a", 1]]); }`,
      `export function f() { return Object.fromEntries(); }`,
    ]) {
      const r = call(src);
      expect(isNever(r.result), src).toBe(true);
      expect(throwsError(r.throws, "TypeError"), src).toBe(true);
    }
  });

  it("abstract receiver records may TypeError, open obj value", () => {
    const r = evalSrc(`export function f(x) { return Object.fromEntries(x); }`);
    expect(r.effects).toContain("TypeError");
    const sh = (r.value as { shape?: { k?: string; open?: boolean } }).shape;
    expect(sh?.k).toBe("obj");
    expect(sh?.open).toBe(true);
  });

  it("projects entry tuples (extra elements ignored, ToString keys, missing value)", () => {
    expect(objSlots(call(`export function f() { return Object.fromEntries([["a", 1], ["b", 2]]); }`).result)).toEqual({ a: 1, b: 2 });
    expect(objSlots(call(`export function f() { return Object.fromEntries([]); }`).result)).toEqual({});
    expect(objSlots(call(`export function f() { return Object.fromEntries(""); }`).result)).toEqual({});
    expect(objSlots(call(`export function f() { return Object.fromEntries([[1, 2, 3]]); }`).result)).toEqual({ "1": 2 });
    expect(objSlots(call(`export function f() { return Object.fromEntries([["a"]]); }`).result)).toEqual({ a: undefined });
    expect(objSlots(call(`export function f() { return Object.fromEntries([[1n, 2]]); }`).result)).toEqual({ "1": 2 });
    expect(objSlots(call(`export function f() { return Object.fromEntries([[true, 2]]); }`).result)).toEqual({ true: 2 });
    expect(objSlots(call(`export function f() { return Object.fromEntries([[null, 2]]); }`).result)).toEqual({ null: 2 });
    expect(objSlots(call(`export function f() { return Object.fromEntries([[undefined, 2]]); }`).result)).toEqual({ undefined: 2 });
  });

  it("Map brand receiver projects its entries", () => {
    expect(objSlots(call(`export function f() { return Object.fromEntries(new Map([["a", 1]])); }`).result)).toEqual({ a: 1 });
  });

  it("symbol entry keys are kept (node v26: no ToString) — no throw, open obj", () => {
    const r = call(`export function f() { return Object.fromEntries([[Symbol(), 1]]); }`);
    expect(isNever(r.result)).toBe(false);
    expect(isNever(r.throws)).toBe(true);
    expect((r.result as { shape?: { open?: boolean } }).shape?.open).toBe(true);
  });
});

/**
 * 求值引擎 Set/Map 构造器 iterable 语义：
 * - new Set(str) 按 code point 展开字符串（此前 elementsFrom 只认 tuple/arr →
 * 恒空集 size=0 假精确）
 * - new Set(set)/new Map(map) 拷贝条目表（此前同样空）
 * - new Map(entries) 的条目必须是对象——prim 条目原生 TypeError
 * （"Iterator value … is not an entry object"），此前静默忽略/部分吞掉
 * - 非可迭代实参（number/bool/symbol、闭对象）原生 TypeError，此前折空容器
 * 修复：elementsFrom 增 string/Set/Map 分支；ctorArgDefinitelyInvalid 判定
 * 确定非法实参，求值引擎 $new 硬抛 NudoThrow(TypeError)（catch 可吸收），
 * ast-eval（evalNewCtor）同判定折 unknown（THROW 域口径）。
 */
import { describe, it, expect } from "vitest";
import { litValue, type Abs } from "@nudojs/core";
import { formatShape } from "../format/format.ts";
import { absTypeForTsTypeText } from "../contract/ts-type-shape.ts";
import { call, isNever } from "./eval-helpers.ts";

function throwsTypeError(t: unknown): boolean {
  const a = t as { shape?: { k?: string; name?: string } };
  return !!a && typeof a === "object" && a.shape?.k === "brand" && a.shape.name === "TypeError";
}

describe("evaluator Set/Map constructors", () => {
  it("new Set(string) iterates code points", () => {
    expect(litValue(call(`export function f() { return new Set('aab').size; }`).result)).toEqual({ ok: true, value: 2 });
    expect(litValue(call(`export function f() { return [...new Set('aab')].length; }`).result)).toEqual({ ok: true, value: 2 });
    expect(litValue(call(`export function f() { return [...new Set('aab')][0]; }`).result)).toEqual({ ok: true, value: "a" });
    expect(litValue(call(`export function f() { return [...new Set('aab')][1]; }`).result)).toEqual({ ok: true, value: "b" });
    expect(litValue(call(`export function f() { return new Set('').size; }`).result)).toEqual({ ok: true, value: 0 });
    expect(litValue(call(`export function f() { return new Set('😀😀').size; }`).result)).toEqual({ ok: true, value: 1 });
  });

  it("new Set(set) copies entries", () => {
    expect(litValue(call(`export function f() { return new Set(new Set([1,2,2])).size; }`).result)).toEqual({ ok: true, value: 2 });
    expect(litValue(call(`export function f() { return [...new Set(new Set([3,1]))][0]; }`).result)).toEqual({ ok: true, value: 3 });
    expect(litValue(call(`export function f() { return [...new Set(new Set([3,1]))][1]; }`).result)).toEqual({ ok: true, value: 1 });
  });

  it("new Map(map) copies entries", () => {
    expect(litValue(call(`export function f() { return new Map(new Map([[1,'a']])).size; }`).result)).toEqual({ ok: true, value: 1 });
    expect(litValue(call(`export function f() { return new Map(new Map([[1,'a']])).get(1); }`).result)).toEqual({ ok: true, value: "a" });
  });

  it("Map with primitive entries throws TypeError", () => {
    for (const src of [
      `export function f() { return new Map([1]).size; }`,
      `export function f() { return new Map([[1,2],3]).size; }`,
      `export function f() { return new Map('ab').size; }`,
      `export function f() { return new Map([['a',1],'b']).size; }`,
    ]) {
      const r = call(src);
      expect(isNever(r.result), src).toBe(true);
      expect(throwsTypeError(r.throws), src).toBe(true);
    }
  });

  it("Map TypeError is catchable", () => {
    expect(
      litValue(
        call(
          `export function f() { try { new Map([1]); } catch(e) { return 'caught'; } return 'missed'; }`,
        ).result,
      ),
    ).toEqual({ ok: true, value: "caught" });
  });

  it("non-iterable Set args throw TypeError", () => {
    for (const src of [
      `export function f() { return new Set(5).size; }`,
      `export function f() { return new Set({}).size; }`,
      `export function f() { return new Set(true).size; }`,
    ]) {
      const r = call(src);
      expect(isNever(r.result), src).toBe(true);
      expect(throwsTypeError(r.throws), src).toBe(true);
    }
  });

  it("empty-string Map is valid (zero items)", () => {
    expect(litValue(call(`export function f() { return new Map('').size; }`).result)).toEqual({ ok: true, value: 0 });
  });

  it("null/undefined iterable stay empty containers", () => {
    expect(litValue(call(`export function f() { return new Set(null).size; }`).result)).toEqual({ ok: true, value: 0 });
    expect(litValue(call(`export function f() { return new Map(undefined).size; }`).result)).toEqual({ ok: true, value: 0 });
  });

  it("entry tuple shapes still fill literal maps (regression)", () => {
    expect(litValue(call(`export function f() { return new Map([[1,2],[1,3]]).get(1); }`).result)).toEqual({ ok: true, value: 3 });
    expect(litValue(call(`export function f() { return new Map([[1,2],[1,3]]).size; }`).result)).toEqual({ ok: true, value: 1 });
    expect(litValue(call(`export function f() { return new Map([['a',1]]).get('a'); }`).result)).toEqual({ ok: true, value: 1 });
  });

  it("抽象键条目是代表条目：展开 / keys() 是键域数组（不折定长元组、键不丢成 unknown）；字面量键条目表仍折精确元组", () => {
    const str = absTypeForTsTypeText("string")!;
    const num = absTypeForTsTypeText("number")!;
    const shapeOf = (r: { result?: unknown }): string => formatShape(r.result as Abs);
    expect(shapeOf(call(`export function f(k, v) { return [...new Map([[k, v]])]; }`, "f", [str, num]))).toBe(
      "[string, number][]",
    );
    expect(shapeOf(call(`export function f(k) { const m = new Map(); m.set(k, 1); return [...m]; }`, "f", [str]))).toBe(
      "[string, 1][]",
    );
    expect(shapeOf(call(`export function f(k) { const m = new Map(); m.set(k, 1); return [...m.keys()]; }`, "f", [str]))).toBe(
      "string[]",
    );
    expect(shapeOf(call(`export function f() { return [...new Map([["a", 1]])]; }`))).toBe('[["a", 1]]');
    expect(
      shapeOf(call(`export function f() { const m = new Map<string, number>(); m.set("a", 1); m.set("b", 2); return [...m]; }`)),
    ).toBe('[["a", 1], ["b", 2]]');
    // get 的值域不变：命中 1 与缺席 undefined
    expect(shapeOf(call(`export function f(k) { const m = new Map(); m.set(k, 1); return m.get(k); }`, "f", [str]))).toBe(
      "1 | undefined",
    );
  });
});

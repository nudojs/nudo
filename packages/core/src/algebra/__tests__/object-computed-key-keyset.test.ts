/**
 * 抽象计算键写的**自有键集不完备**面：对象字面量 `{[k]:v}` 的 `$setKey`
 * 通道与 `Object.assign` 的消费端都必须与 `o[k]=v`（`$idxSet`）/ `{...s}`
 * 同口径——键不可判 ⇒ 键家族（Object.keys/values/entries）折 partial，
 * 不得折「只含字面键」的 exact。
 *
 * 判据单一事实源：objects.ts 的 `markKeySetOpenAbs` / `keySetIncompleteAbs`
 * （Abs 级 prop-flags 侧表位）。本文件的断言只看**消费者**的结论
 * （arr(string) + partial），不钉标记位本身。
 */
import { describe, it, expect, beforeEach } from "vitest";
import { str, strLit, num, numLit, litValue, anyAbs, unknown as unknownAbs, type Abs } from "../abs.ts";
import { call, effects, resetEngineCaches, throwsError } from "./eval-helpers.ts";
import { keySetIncompleteAbs, markNullProtoObj, objOf } from "../objects.ts";
import { $forInKeys } from "../exec/runtime/containers/for-in-keys.ts";

/** 结果是否为 `string[]` 的诚实 partial（键集不完备的键家族折叠） */
function isPartialStringArr(a: Abs): boolean {
  return (
    a.shape.k === "arr" &&
    a.shape.element.shape.k === "prim" &&
    a.shape.element.shape.type === "string" &&
    a.conf === "partial"
  );
}

/** tuple 结果的字面量键集（非 tuple / 含非字面量元素 ⇒ undefined） */
function tupleKeys(a: Abs): string[] | undefined {
  if (a.shape.k !== "tuple") return undefined;
  const out: string[] = [];
  for (const el of a.shape.elements) {
    const v = litValue(el);
    if (!v.ok || typeof v.value !== "string") return undefined;
    out.push(v.value);
  }
  return out;
}

beforeEach(() => {
  resetEngineCaches();
});

describe("对象字面量抽象计算键与 Object.assign 的键集不完备面", () => {
  it("BUG-199 对象字面量抽象计算键 `{[k]:1}`：Object.keys 折 string[] partial（改前 == 只含字面键的 exact 元组）；键家族三兄弟同口径；字面量键对照组仍 exact", () => {
    // 缺陷组：抽象键（`k` 是任意字符串 ⇒ ToPropertyKey 结果不可判）
    const keys = call(
      `export function f(k) { return Object.keys({ [k]: 1, z: 2 }); }`,
      "f",
      [str()],
    ).result;
    expect(isPartialStringArr(keys)).toBe(true);

    const values = call(
      `export function f(k) { return Object.values({ [k]: 1, z: 2 }); }`,
      "f",
      [str()],
    ).result;
    expect(values.shape.k).toBe("arr");
    expect(values.conf).toBe("partial");

    const entries = call(
      `export function f(k) { return Object.entries({ [k]: 1, z: 2 }); }`,
      "f",
      [str()],
    ).result;
    expect(entries.shape.k).toBe("arr");
    expect(entries.conf).toBe("partial");

    // 长度 / 下标不得再折成 exact 单值
    const len = call(
      `export function f(k) { return Object.keys({ [k]: 1 }).length; }`,
      "f",
      [str()],
    ).result;
    expect(len.conf).not.toBe("exact");

    // 对照组：字面量键的键集可判 ⇒ 仍是 exact 元组（不得被本条改宽）
    const lit = call(
      `export function f() { return Object.keys({ y: 1, z: 2 }); }`,
      "f",
    ).result;
    expect(tupleKeys(lit)).toEqual(["y", "z"]);
    expect(lit.conf).toBe("exact");
  });

  it("BUG-199 同一抽象键换写入语法（`o[k]=1` 的 $idxSet）结论不变：两条写入通道 parity；标记确实落在返回的 Abs 上", () => {
    const viaSetKey = call(
      `export function f(k) { return { [k]: 1, z: 2 }; }`,
      "f",
      [str()],
    ).result;
    const viaIdxSet = call(
      `export function f(k) { const o = { z: 2 }; o[k] = 1; return o; }`,
      "f",
      [str()],
    ).result;
    expect(keySetIncompleteAbs(viaSetKey)).toBe(true);
    expect(keySetIncompleteAbs(viaIdxSet)).toBe(true);
  });

  it("BUG-201 Object.assign 传播源的键集不完备标记：改前 `Object.assign({z:2},s)` 折 exact [\"z\"]、`Object.assign({},s)` 折 exact []；同一源的 spread 面是同口径对照", () => {
    // 缺陷组：源 `s` 经抽象键写 `s[k]=1` 带标记（$idxSet 一直会打）
    const assignToZ = call(
      `export function f(k) { const s = {}; s[k] = 1; return Object.keys(Object.assign({ z: 2 }, s)); }`,
      "f",
      [str()],
    ).result;
    expect(isPartialStringArr(assignToZ)).toBe(true);

    const assignToEmpty = call(
      `export function f(k) { const s = {}; s[k] = 1; return Object.keys(Object.assign({}, s)); }`,
      "f",
      [str()],
    ).result;
    expect(isPartialStringArr(assignToEmpty)).toBe(true);

    // 对照组：同一源经 spread（既有正确面）⇒ 与 assign 同结论
    const spread = call(
      `export function f(k) { const s = {}; s[k] = 1; return Object.keys({ z: 2, ...s }); }`,
      "f",
      [str()],
    ).result;
    expect(isPartialStringArr(spread)).toBe(true);
  });

  it("BUG-201 键集已知的源不得被误标：`Object.assign({z:2},{a:1})` 仍是 exact 键集；`Object.assign` 的源键集不完备不跨调用泄漏", () => {
    const exact = call(
      `export function f() { return Object.keys(Object.assign({ z: 2 }, { a: 1 })); }`,
      "f",
    ).result;
    expect(tupleKeys(exact)).toEqual(["z", "a"]);
    expect(exact.conf).toBe("exact");

    // 同一进程内先跑带标记的合并，再跑闭对象的合并（侧表按 Abs 身份，不串味）
    call(
      `export function f(k) { const s = {}; s[k] = 1; return Object.keys(Object.assign({}, s)); }`,
      "f",
      [str()],
    );
    const after = call(
      `export function f() { return Object.keys(Object.assign({ z: 2 }, { a: 1 })); }`,
      "f",
    ).result;
    expect(tupleKeys(after)).toEqual(["z", "a"]);
  });
});

// ---------------------------------------------------------------------------
// 索引签名槽（shape.index.value）：`index` 存在 ⇒ 键集无界 ⇒ values /
// entries 永不折 exact / 字面量元组，元素值域 = 已知槽值域 ∪ 签名值域。
// 判据不能只看键集不完备标记：声明域播种（`let x: Record<string, number>`）
// 带 index 但不带标记，只看标记此前折 exact 空元组（自信的确切错值）。
// ---------------------------------------------------------------------------

/** arr 结果的元素域（非 arr ⇒ undefined） */
function arrElement(a: Abs): Abs | undefined {
  return a.shape.k === "arr" ? (a.shape as { element: Abs }).element : undefined;
}

/** tuple 结果的元素（非 tuple ⇒ undefined） */
function tupleParts(a: Abs): Abs[] | undefined {
  return a.shape.k === "tuple" ? (a.shape as { elements: Abs[] }).elements : undefined;
}

/** prim 的 type（非 prim ⇒ undefined） */
function primTypeOf(a: Abs | undefined): string | undefined {
  return a?.shape.k === "prim" ? (a.shape as { type?: string }).type : undefined;
}

/** 值域里的 prim 类型集合（sum 递归展开） */
function primTypesOf(a: Abs | undefined): string[] {
  if (!a) return [];
  if (a.shape.k === "sum") {
    return [...new Set((a.shape as { members: Abs[] }).members.flatMap(primTypesOf))];
  }
  const t = primTypeOf(a);
  return t === undefined ? [] : [t];
}

/** obj 的索引签名（非 obj / 无 index ⇒ undefined） */
function indexInfoOf(a: Abs): { key: Abs; value: Abs; fromWrite?: boolean } | undefined {
  return a.shape.k === "obj"
    ? (a.shape as { index?: { key: Abs; value: Abs; fromWrite?: boolean } }).index
    : undefined;
}

/** 值域（sum 递归）是否含 undefined 字面量成员 */
function hasUndefinedMember(a: Abs): boolean {
  if (a.term?.op === "lit") return a.term.value === undefined;
  if (a.shape.k === "sum") {
    return (a.shape as { members: Abs[] }).members.some(hasUndefinedMember);
  }
  return false;
}

/** 值域里的字符串字面量（按字典序；非字面量成员忽略） */
function stringLitsOf(a: Abs | undefined): string[] {
  if (!a) return [];
  const members = a.shape.k === "sum" ? (a.shape as { members: Abs[] }).members : [a];
  const out: string[] = [];
  for (const m of members) {
    const v = litValue(m);
    if (v.ok && typeof v.value === "string") out.push(v.value);
  }
  return out.sort();
}

describe("索引签名槽（shape.index.value）与键家族值域投影", () => {
  it("抽象计算键的对象字面量：Object.entries 元素值域取签名值域（不是 unknown）；Object.values 同域；两者仍 partial", () => {
    const ent = call(
      `export function f(k, v) { return Object.entries({ [k]: v }); }`,
      "f",
      [str(), str()],
    ).result;
    expect(ent.shape.k).toBe("arr");
    expect(ent.conf).toBe("partial");
    const el = tupleParts(arrElement(ent)!);
    expect(el).toHaveLength(2);
    expect(primTypeOf(el![0])).toBe("string");
    expect(primTypeOf(el![1])).toBe("string");
    expect(el![1]!.shape.k).not.toBe("unknown");

    const vals = call(
      `export function f(k, v) { return Object.values({ [k]: v }); }`,
      "f",
      [str(), str()],
    ).result;
    expect(vals.shape.k).toBe("arr");
    expect(vals.conf).toBe("partial");
    expect(primTypeOf(arrElement(vals))).toBe("string");
  });

  it("固定槽 + 抽象键：条目值域 = 固定槽值域 ∪ 签名值域（改前只剩固定槽）", () => {
    const ent = call(
      `export function f(k, v) { return Object.entries({ fixed: "x", [k]: v }); }`,
      "f",
      [str(), strLit("b")],
    ).result;
    expect(ent.shape.k).toBe("arr");
    expect(ent.conf).toBe("partial");
    const el = tupleParts(arrElement(ent)!);
    expect(el).toHaveLength(2);
    expect(stringLitsOf(el![1])).toEqual(["b", "x"]);
  });

  it("`o[k]=v` 的抽象键写记录签名值域：Object.values 元素域 = v 的值域（改前 unknown）；entries 同域", () => {
    const vals = call(
      `export function f(k, v) { const o = {}; o[k] = v; return Object.values(o); }`,
      "f",
      [str(), num()],
    ).result;
    expect(vals.shape.k).toBe("arr");
    expect(vals.conf).toBe("partial");
    expect(primTypeOf(arrElement(vals))).toBe("number");

    const ent = call(
      `export function f(k, v) { const o = {}; o[k] = v; return Object.entries(o); }`,
      "f",
      [str(), num()],
    ).result;
    expect(ent.shape.k).toBe("arr");
    expect(ent.conf).toBe("partial");
    expect(primTypeOf(tupleParts(arrElement(ent)!)?.[1])).toBe("number");
  });

  it("TS 索引签名注解默认忽略（`let x: Record<string, number> = {}` ≡ 剥离 JS `let x = {}`）：values / entries 折 exact 空元组", () => {
    const vals = call(
      `export function f() { let x: Record<string, number> = {}; return Object.values(x); }`,
      "f",
    ).result;
    const valsJs = call(
      `export function f() { let x = {}; return Object.values(x); }`,
      "f",
    ).result;
    expect(vals).toEqual(valsJs);
    expect(vals.shape.k).toBe("tuple");
    expect(vals.conf).toBe("exact");

    const ent = call(
      `export function f() { let x: Record<string, number> = {}; return Object.entries(x); }`,
      "f",
    ).result;
    const entJs = call(
      `export function f() { let x = {}; return Object.entries(x); }`,
      "f",
    ).result;
    expect(ent).toEqual(entJs);
    expect(ent.shape.k).toBe("tuple");
    expect(ent.conf).toBe("exact");
  });

  it("索引签名存在时固定槽 getter 仍按 [[Get]] 求值恰一次，取值并入元素域", () => {
    const calls = call(
      `export function f(k) { let n = 0; const o = { get a(){ n++; return n; }, [k]: "s" }; Object.values(o); return n; }`,
      "f",
      [str()],
    ).result;
    expect(litValue(calls)).toEqual({ ok: true, value: 1 });

    const vals = call(
      `export function f(k) { const o = { get a(){ return "g"; }, [k]: "s" }; return Object.values(o); }`,
      "f",
      [str()],
    ).result;
    expect(stringLitsOf(arrElement(vals))).toEqual(["g", "s"]);
  });

  it("写累积的索引域：任意键读并 undefined；TS 声明索引签名默认忽略（与剥离 JS 同为 unknown）", () => {
    const weak = call(
      `export function f(k) { const o = {}; o[k] = 1; return o[k]; }`,
      "f",
      [str()],
    ).result;
    expect(weak.shape.k).toBe("sum");
    const members = (weak.shape as { members: Abs[] }).members;
    expect(
      members.some((m) => {
        const v = litValue(m);
        return v.ok && v.value === undefined;
      }),
    ).toBe(true);

    const declared = call(
      `export function f(k) { let x: Record<string, number> = {}; return x[k]; }`,
      "f",
      [str()],
    ).result;
    const declaredJs = call(
      `export function f(k) { let x = {}; return x[k]; }`,
      "f",
      [str()],
    ).result;
    expect(declared).toEqual(declaredJs);
    expect(declared.shape.k).toBe("unknown");
  });

  it("对照：无索引签名的封闭对象输出不变（exact 元组）", () => {
    const ent = call(`export function f() { return Object.entries({ a: 1 }); }`, "f").result;
    expect(ent.shape.k).toBe("tuple");
    expect(ent.conf).toBe("exact");
    const inner = tupleParts(ent)![0]!;
    const parts = tupleParts(inner)!;
    expect(litValue(parts[0]!)).toEqual({ ok: true, value: "a" });
    expect(litValue(parts[1]!)).toEqual({ ok: true, value: 1 });

    const vals = call(`export function f() { return Object.values({ a: 1 }); }`, "f").result;
    expect(vals.shape.k).toBe("tuple");
    expect(vals.conf).toBe("exact");
    expect(litValue(tupleParts(vals)![0]!)).toEqual({ ok: true, value: 1 });
  });
});

describe("spread 双索引签名合并与计算键写 index.key 域", () => {
  it("spread 两侧都有索引签名：键/值域保守并（base number ∪ over string），不只保留 over；fromWrite 保留", () => {
    const out = call(
      `export function f(k, n, s) { const base = {}; base[k] = n; const over = {}; over[k] = s; return { ...base, ...over }; }`,
      "f",
      [str(), num(), str()],
    ).result;
    const idx = indexInfoOf(out);
    expect(idx).toBeDefined();
    expect(primTypeOf(idx!.key)).toBe("string");
    expect(primTypesOf(idx!.value).sort()).toEqual(["number", "string"]);
    expect(idx!.fromWrite).toBe(true);

    const vals = call(
      `export function f(k, n, s) { const base = {}; base[k] = n; const over = {}; over[k] = s; return Object.values({ ...base, ...over }); }`,
      "f",
      [str(), num(), str()],
    ).result;
    expect(primTypesOf(arrElement(vals)).sort()).toEqual(["number", "string"]);

    const miss = call(
      `export function f(k, n, s, j) { const base = {}; base[k] = n; const over = {}; over[k] = s; const out = { ...base, ...over }; return out[j]; }`,
      "f",
      [str(), num(), str(), str()],
    ).result;
    expect(hasUndefinedMember(miss)).toBe(true);
  });

  it("spread 单侧索引签名保持既有行为（base 侧或 over 侧均沿用该侧索引域）", () => {
    const baseIdx = call(
      `export function f(k, n) { const a = {}; a[k] = n; return { ...a, ...{ x: "s" } }; }`,
      "f",
      [str(), num()],
    ).result;
    const bi = indexInfoOf(baseIdx);
    expect(bi).toBeDefined();
    expect(primTypesOf(bi!.value)).toEqual(["number"]);
    expect(bi!.fromWrite).toBe(true);

    const overIdx = call(
      `export function f(k, n) { const a = {}; a[k] = n; return { ...{ x: "s" }, ...a }; }`,
      "f",
      [str(), num()],
    ).result;
    const oi = indexInfoOf(overIdx);
    expect(oi).toBeDefined();
    expect(primTypesOf(oi!.value)).toEqual(["number"]);
    expect(oi!.fromWrite).toBe(true);
  });

  it("spread 任一侧 fromWrite 都保留：base 写累积 + over 声明索引 ⇒ 合并不清 fromWrite（任意键读含 undefined）", () => {
    const out = call(
      `export function f(k, n, s) { const base = {}; base[k] = n; const over = Object.fromEntries([[k, s]]); return { ...base, ...over }; }`,
      "f",
      [str(), num(), str()],
    ).result;
    const idx = indexInfoOf(out);
    expect(idx).toBeDefined();
    expect(idx!.fromWrite).toBe(true);
    expect(primTypesOf(idx!.value).sort()).toEqual(["number", "string"]);

    const miss = call(
      `export function f(k, n, s, j) { const base = {}; base[k] = n; const over = Object.fromEntries([[k, s]]); const out = { ...base, ...over }; return out[j]; }`,
      "f",
      [str(), num(), str(), str()],
    ).result;
    expect(hasUndefinedMember(miss)).toBe(true);
  });

  it("计算键写 index.key 从键域导出：string/number 抽象键收成 string 域，`o[k]=v` 与 `{[k]:v}` parity", () => {
    for (const key of [str(), num()]) {
      const viaAssign = call(
        `export function f(k, v) { const o = {}; o[k] = v; return o; }`,
        "f",
        [key, num()],
      ).result;
      const viaLiteral = call(
        `export function f(k, v) { return { [k]: v }; }`,
        "f",
        [key, num()],
      ).result;
      for (const o of [viaAssign, viaLiteral]) {
        const idx = indexInfoOf(o);
        expect(idx).toBeDefined();
        expect(idx!.key.shape.k).toBe("prim");
        expect(primTypeOf(idx!.key)).toBe("string");
      }
      expect(indexInfoOf(viaAssign)!.key.shape).toEqual(indexInfoOf(viaLiteral)!.key.shape);
    }
  });

  it("any/unknown 计算键的 index.key 保持保守 unknown（两种写法一致）", () => {
    for (const key of [anyAbs, unknownAbs]) {
      const viaAssign = call(
        `export function f(k, v) { const o = {}; o[k] = v; return o; }`,
        "f",
        [key, num()],
      ).result;
      const viaLiteral = call(
        `export function f(k, v) { return { [k]: v }; }`,
        "f",
        [key, num()],
      ).result;
      for (const o of [viaAssign, viaLiteral]) {
        const idx = indexInfoOf(o);
        expect(idx).toBeDefined();
        expect(idx!.key.shape.k).toBe("unknown");
      }
    }
  });

  it("字面量计算键仍走精确槽（不建 index）", () => {
    const o = call(
      `export function f() { const k = "x"; const o = {}; o[k] = 1; return o; }`,
      "f",
    ).result;
    expect(indexInfoOf(o)).toBeUndefined();

    const keys = call(
      `export function f() { const k = "x"; return Object.keys({ [k]: 1 }); }`,
      "f",
    ).result;
    expect(keys.shape.k).toBe("tuple");
    expect(keys.conf).toBe("exact");
    expect(tupleKeys(keys)).toEqual(["x"]);
  });
});

// ---------------------------------------------------------------------------
// A3 残余：索引签名源的 Object.assign（shape.index 拷贝/合并 + 守恒卫）与
// for-in / Object.getOwnPropertyNames 键面（索引键域无界 ⇒ 不得折 exact）。
// ---------------------------------------------------------------------------
describe("索引签名 × Object.assign / for-in / gOPN", () => {
  it("Object.assign 把源 shape.index 复制到空 obj 目标；直接面与 second-class 面同结论", () => {
    const r = call(
      `export function f(k, n) {
        const s = Object.fromEntries([[k, n]]);
        const a = {};
        const b = {};
        Object.assign(a, s);
        const g = Object.assign;
        g(b, s);
        return [a, b];
      }`,
      "f",
      [str(), num()],
    ).result;
    expect(r.shape.k).toBe("tuple");
    const [a, b] = tupleParts(r)!;
    const ia = indexInfoOf(a!);
    const ib = indexInfoOf(b!);
    expect(ia).toBeDefined();
    expect(ib).toBeDefined();
    expect(primTypeOf(ia!.key)).toBe("string");
    expect(primTypesOf(ia!.value)).toEqual(["number"]);
    expect(ia!.fromWrite).toBeUndefined();
    expect(ib!.key.shape).toEqual(ia!.key.shape);
    expect(primTypesOf(ib!.value)).toEqual(["number"]);
    expect(keySetIncompleteAbs(a!)).toBe(true);
    expect(keySetIncompleteAbs(b!)).toBe(true);
  });

  it("Object.assign 合并两侧索引域（key/value joinAbs、fromWrite 保留）且不清目标既有索引", () => {
    const merged = call(
      `export function f(k, n, s, j) {
        const base = {};
        base[k] = n;
        const over = Object.fromEntries([[j, s]]);
        Object.assign(base, over);
        return base;
      }`,
      "f",
      [str(), num(), str(), str()],
    ).result;
    const idx = indexInfoOf(merged);
    expect(idx).toBeDefined();
    expect(primTypeOf(idx!.key)).toBe("string");
    expect(primTypesOf(idx!.value).sort()).toEqual(["number", "string"]);
    expect(idx!.fromWrite).toBe(true);

    // 源无索引：目标既有索引保留；已知槽仍复制。
    const kept = call(
      `export function f(k, n) {
        const t = {};
        t[k] = n;
        Object.assign(t, { a: 1 });
        return t;
      }`,
      "f",
      [str(), num()],
    ).result;
    const kidx = indexInfoOf(kept);
    expect(kidx).toBeDefined();
    expect(primTypesOf(kidx!.value)).toEqual(["number"]);
    expect(kidx!.fromWrite).toBe(true);
    const slots = (kept.shape as { slots: Record<string, { value: Abs }> }).slots;
    expect(litValue(slots.a!.value)).toEqual({ ok: true, value: 1 });
  });

  it("frozen 目标 × 索引源：不静默丢弃（可能新建键 ⇒ may TypeError，不折确切不抛）", () => {
    const src = `export function f(k) {
      Object.assign(Object.freeze({}), Object.fromEntries([[k, 1]]));
      return 1;
    }`;
    expect(throwsError(call(src, "f", [str()]).throws, "TypeError")).toBe(false);
    expect(effects(src)).toEqual(["TypeError"]);
  });

  it("sealed / nonext 目标 × 索引源：不假定无新键（may TypeError），索引域仍保守合并、键集开放", () => {
    for (const method of ["seal", "preventExtensions"]) {
      const src = `export function f(k) {
        const t = {};
        Object.${method}(t);
        Object.assign(t, Object.fromEntries([[k, 1]]));
        return t;
      }`;
      const r = call(src, "f", [str()]);
      expect(throwsError(r.throws, "TypeError"), method).toBe(false);
      expect(effects(src), method).toEqual(["TypeError"]);
      const idx = indexInfoOf(r.result);
      expect(idx, method).toBeDefined();
      expect(primTypesOf(idx!.value), method).toEqual(["number"]);
      expect(keySetIncompleteAbs(r.result), method).toBe(true);
    }
  });

  it("普通目标 × 索引源命中自有只读属性 ⇒ may TypeError（不静默假定安全）", () => {
    const src = `export function f(k) {
      const t = {};
      Object.defineProperty(t, "x", { value: 1, writable: false });
      Object.assign(t, Object.fromEntries([[k, 2]]));
      return t;
    }`;
    expect(throwsError(call(src, "f", [str()]).throws, "TypeError")).toBe(false);
    expect(effects(src)).toEqual(["TypeError"]);
  });

  it("不能表示索引的目标形状（tuple / brand / fn）保守降级为 open / partial 而非静默丢弃", () => {
    const arr = call(
      `export function f(k) {
        const t = [1];
        Object.assign(t, Object.fromEntries([[k, 2]]));
        return t;
      }`,
      "f",
      [str()],
    ).result;
    expect(arr.shape.k).toBe("arr");
    expect(arr.conf).toBe("partial");
    expect(keySetIncompleteAbs(arr)).toBe(true);

    const brand = call(
      `export function f(k) {
        class A {}
        const a = new A();
        Object.assign(a, Object.fromEntries([[k, 2]]));
        return a;
      }`,
      "f",
      [str()],
    ).result;
    expect(brand.shape.k).toBe("brand");
    expect(keySetIncompleteAbs(brand)).toBe(true);

    const fn = call(
      `export function f(k) {
        const g = function () {};
        Object.assign(g, Object.fromEntries([[k, 2]]));
        return g;
      }`,
      "f",
      [str()],
    ).result;
    expect(fn.shape.k).toBe("fn");
    expect(keySetIncompleteAbs(fn)).toBe(true);
  });

  it("for-in 键序列：索引签名 obj ⇒ 抽象字符串数组 partial（不是只含已知槽的 exact）；闭 / null-proto 仍 exact", () => {
    const idxObj = objOf(
      { a: { value: strLit("x") } },
      { index: { key: str(), value: numLit(2) } },
    );
    const keys = $forInKeys(idxObj);
    expect(keys.shape.k).toBe("arr");
    expect(keys.conf).toBe("partial");
    expect(isPartialStringArr(keys)).toBe(true);

    const closed = $forInKeys(objOf({ a: { value: strLit("x") } }));
    expect(tupleKeys(closed)).toEqual(["a"]);
    expect(closed.conf).toBe("exact");

    const nullProto = $forInKeys(markNullProtoObj(objOf({ x: { value: strLit("y") } })));
    expect(tupleKeys(nullProto)).toEqual(["x"]);
    expect(nullProto.conf).toBe("exact");
  });

  it("Object.getOwnPropertyNames：索引签名 obj（含已知槽）保持保守 partial；封闭 obj 仍 exact", () => {
    const withKnown = call(
      `export function f(k) {
        const o = { a: 1 };
        o[k] = 2;
        return Object.getOwnPropertyNames(o);
      }`,
      "f",
      [str()],
    ).result;
    expect(isPartialStringArr(withKnown)).toBe(true);

    const fromEntriesNames = call(
      `export function f(k) { return Object.getOwnPropertyNames(Object.fromEntries([[k, 1]])); }`,
      "f",
      [str()],
    ).result;
    expect(isPartialStringArr(fromEntriesNames)).toBe(true);

    const closed = call(
      `export function f() { return Object.getOwnPropertyNames({ a: 1, b: 2 }); }`,
    ).result;
    expect(tupleKeys(closed)).toEqual(["a", "b"]);
    expect(closed.conf).toBe("exact");
  });
});

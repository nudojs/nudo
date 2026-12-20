/**
 * 回归：集合构造器 iterable 实参校验（值级 + L2 gate 两面）。
 * node 实测原生口径（AddEntriesFromIterable / CanBeHeldWeakly）：
 * - Map/WeakMap 条目必须是对象：new Map([null]) / ([undefined]) / ([1]) /
 * (["s"]) / ([Symbol()]) → TypeError "Iterator value … is not an entry object"
 * ——nullish/symbol 字面量挂 shape k:"unknown" + lit term，旧 primEntry
 * （shape.k === "prim"）绕过 → 漏抛；
 * - WeakMap 条目键 = Get(entry, "0") 须可弱持有：new WeakMap([{}]) / ([[]]) /
 * ([["a"]]) / ([["a",1]]) / ([[null,1]]) / ([() => {}]) / ([new Date()])
 * → TypeError "Invalid value used as weak map key"——闭对象无 0 槽 → 键
 * undefined 非弱键，旧口径只查 ≥2 元组的首元素 prim → 漏抛；
 * - 一元/零元组与无 0 槽对象都是合法 entry：new Map([["a"]]).size === 1
 * （值 undefined）、new Map([[]]).size === 1、new Map([{}]).size === 1
 * ——旧实现 ≥2 元组才入表 → size 假 0（batch21 电池残余）；
 * - WeakSet 元素走 CanBeHeldWeakly（非 IsObject）：new WeakSet([Symbol()])
 * 合法（symbol 可弱持有，node 实测不抛）——旧 primEntry 一刀切 → 假抛；
 * - L2 gate：new Map/Set/WeakMap/WeakSet(x)（x 抽象）记 may TypeError
 * （报告 repro：四构造器全静默）；元素抽象 new Map([x]) / 抽象字符串
 * new Map("x"+s) 同记；Map/Set 拷贝构造（迭代协议全定）不记。
 */
import { describe, it, expect } from "vitest";
import { checkSource } from "../check/check.ts";
import { anyAbs, litValue, type Abs } from "../abs.ts";
import { formatAbs, formatShape } from "../format/format.ts";
import { absTypeForTsTypeText } from "../contract/ts-type-shape.ts";
import { $lit } from "../exec/runtime/state.ts";
import { pTrue } from "../pred.ts";
import {
  runWithMayThrowSession,
  setMayThrowCollector,
  type MayThrowEffect,
} from "../diagnostics/may-throw.ts";
import { call, isNever } from "./eval-helpers.ts";
import { l2Count } from "./nudo-constraints.ts";

function check(src: string) {
  return checkSource("/t/collection-ctor-iterables.js", src);
}

function throwsTypeError(t: unknown): boolean {
  const a = t as { shape?: { k?: string; name?: string } };
  return !!a && typeof a === "object" && a.shape?.k === "brand" && a.shape.name === "TypeError";
}

function numLitOf(r: unknown): unknown {
  return litValue(r as never).ok ? (litValue(r as never) as { value: unknown }).value : undefined;
}

function evalSrc(
  src: string,
  fnName: string,
  args: Abs[],
): { value: string; throws: string; effects: string[] } {
  const effects: MayThrowEffect[] = [];
  let result: { result?: unknown; throws?: unknown } = {};
  runWithMayThrowSession(() => {
    setMayThrowCollector((e) => effects.push(e));
    try {
      result = call(src, fnName, args);
    } catch {
      /* 入口整抛：效果经 throws 面表达 */
    }
    setMayThrowCollector(null);
  });
  const norm = (a: unknown): string => formatAbs(a as never)?.replace(/\s+#[a-z]+$/, "") ?? "";
  return {
    value: norm(result.result ?? $lit(undefined)),
    throws: norm(result.throws),
    effects: [...new Set(effects.map((e) => e.kind))],
  };
}

describe("集合构造器元素级 entry 校验（值级定抛）", () => {
  it("Map 非 entry 对象条目（nullish/symbol 字面量挂 unknown 形态）→ TypeError", () => {
    for (const src of [
      `export function f() { return new Map([null]).size; }`,
      `export function f() { return new Map([undefined]).size; }`,
      `export function f() { return new Map([1]).size; }`,
      `export function f() { return new Map(["s"]).size; }`,
      `export function f() { return new Map([Symbol()]).size; }`,
      `export function f() { return new Map([[1, 2], null]).size; }`,
      `export function f() { return new WeakMap([1]).size; }`,
    ]) {
      const r = call(src);
      expect(isNever(r.result), src).toBe(true);
      expect(throwsTypeError(r.throws), src).toBe(true);
    }
  });

  it("WeakMap 非弱键条目（闭对象/零元组/一元组/prim 键/fn/Date）→ TypeError", () => {
    for (const src of [
      `export function f() { return new WeakMap([{}]).size; }`,
      `export function f() { return new WeakMap([[]]).size; }`,
      `export function f() { return new WeakMap([["a"]]).size; }`,
      `export function f() { return new WeakMap([["a", 1]]).size; }`,
      `export function f() { return new WeakMap([[null, 1]]).size; }`,
      `export function f() { return new WeakMap([() => {}]).size; }`,
      `export function f() { return new WeakMap([new Date()]).size; }`,
    ]) {
      const r = call(src);
      expect(isNever(r.result), src).toBe(true);
      expect(throwsTypeError(r.throws), src).toBe(true);
    }
  });

  it("WeakSet 非弱元素 → TypeError；symbol 元素合法（旧 primEntry 假抛）", () => {
    for (const src of [
      `export function f() { return new WeakSet([null]).size; }`,
      `export function f() { return new WeakSet([1]).size; }`,
      `export function f() { return new WeakSet(["s"]).size; }`,
      `export function f() { return new WeakSet([undefined]).size; }`,
    ]) {
      const r = call(src);
      expect(isNever(r.result), src).toBe(true);
      expect(throwsTypeError(r.throws), src).toBe(true);
    }
    // node 实测 new WeakSet([Symbol()]) 不抛：symbol 可弱持有（CanBeHeldWeakly）
    const ok = call(`export function f() { return new WeakSet([Symbol()]).size; }`);
    expect(throwsTypeError(ok.throws)).toBe(false);
  });

  it("TypeError 可 catch（值级与原生同域）", () => {
    expect(
      litValue(call(`export function f() { try { new Map([null]); } catch (e) { return "caught"; } return "missed"; }`).result as never),
    ).toEqual({ ok: true, value: "caught" });
    expect(
      litValue(call(`export function f() { try { new WeakMap([{}]); } catch (e) { return "caught"; } return "missed"; }`).result as never),
    ).toEqual({ ok: true, value: "caught" });
  });
});

describe("合法 entry 对齐原生（一元/零元组与对象条目入表）", () => {
  it("new Map([['a']]).size === 1，get('a') → undefined，has('a') → true", () => {
    expect(numLitOf(call(`export function f() { return new Map([["a"]]).size; }`).result)).toBe(1);
    expect(litValue(call(`export function f() { return new Map([["a"]]).get("a"); }`).result as never)).toEqual({
      ok: true,
      value: undefined,
    });
    expect(litValue(call(`export function f() { return new Map([["a"]]).has("a"); }`).result as never)).toEqual({
      ok: true,
      value: true,
    });
  });

  it("零元组/无 0 槽对象条目：键 undefined 入表（native size 1）", () => {
    expect(numLitOf(call(`export function f() { return new Map([[]]).size; }`).result)).toBe(1);
    expect(numLitOf(call(`export function f() { return new Map([{}]).size; }`).result)).toBe(1);
    expect(numLitOf(call(`export function f() { return new Map([new Date()]).size; }`).result)).toBe(1);
    expect(litValue(call(`export function f() { return new Map([[]]).get(undefined); }`).result as never)).toEqual({
      ok: true,
      value: undefined,
    });
  });

  it("同键 SameValueZero 去重与混合长度条目", () => {
    expect(numLitOf(call(`export function f() { return new Map([["a"], ["a"]]).size; }`).result)).toBe(1);
    expect(numLitOf(call(`export function f() { return new Map([[], []]).size; }`).result)).toBe(1);
    expect(numLitOf(call(`export function f() { return new Map([["a", 1], ["b"]]).size; }`).result)).toBe(2);
    expect(numLitOf(call(`export function f() { return new Map([{ 0: 1 }]).size; }`).result)).toBe(1);
    expect(litValue(call(`export function f() { return new Map([{ 0: 1 }]).get(1); }`).result as never)).toEqual({
      ok: true,
      value: undefined,
    });
  });

  it("合法控制组不回退：二元组 / null 键 / Set 元素 / 弱键对象", () => {
    expect(numLitOf(call(`export function f() { return new Map([["a", 1]]).size; }`).result)).toBe(1);
    expect(litValue(call(`export function f() { return new Map([["a", 1]]).get("a"); }`).result as never)).toEqual({
      ok: true,
      value: 1,
    });
    expect(numLitOf(call(`export function f() { return new Map([[null, 1]]).size; }`).result)).toBe(1);
    expect(numLitOf(call(`export function f() { return new Set([null]).size; }`).result)).toBe(1);
    expect(numLitOf(call(`export function f() { return new Set("s").size; }`).result)).toBe(1);
    const wm = call(`export function f() { return new WeakMap([[{}, 1]]).size; }`);
    expect(throwsTypeError(wm.throws)).toBe(false);
    const ws = call(`export function f() { return new WeakSet([{}]).size; }`);
    expect(throwsTypeError(ws.throws)).toBe(false);
  });
});

describe("L2 gate —— 抽象实参记 may TypeError", () => {
  it("报告 repro 矩阵：new Map/Set/WeakMap/WeakSet(x) 全报（旧全静默）", () => {
    const r = check(`
      export function fm(x) { return new Map(x); }
      export function fs(x) { return new Set(x); }
      export function fw(x) { return new WeakMap(x); }
      export function fws(x) { return new WeakSet(x); }
    `);
    expect(l2Count(r, "fm")).toBeGreaterThan(0);
    expect(l2Count(r, "fs")).toBeGreaterThan(0);
    expect(l2Count(r, "fw")).toBeGreaterThan(0);
    expect(l2Count(r, "fws")).toBeGreaterThan(0);
  });

  it("字面量合法构造器不报（gate 无假阳）", () => {
    const r = check(`
      export function ok0() { return new Map().size; }
      export function ok1() { return new Map([["a", 1]]).size; }
      export function ok2() { return new Set([1, 2]).size; }
      export function ok3() { return new WeakMap([[{}, 1]]); }
      export function ok4() { return new WeakSet([{}]); }
      export function ok5() { return new Map(null).size; }
    `);
    expect(l2Count(r)).toBe(0);
  });

  it("运行时 effects：抽象外层 iterable / 抽象元素 / 抽象字符串实参", () => {
    expect(evalSrc(`export function f(x) { return new Map(x).size; }`, "f", [anyAbs]).effects).toContain("TypeError");
    expect(evalSrc(`export function f(x) { return new Set(x).size; }`, "f", [anyAbs]).effects).toContain("TypeError");
    expect(evalSrc(`export function f(x) { return new WeakMap(x); }`, "f", [anyAbs]).effects).toContain("TypeError");
    expect(evalSrc(`export function f(x) { return new WeakSet(x); }`, "f", [anyAbs]).effects).toContain("TypeError");
    expect(evalSrc(`export function f(x) { return new Map([x]).size; }`, "f", [anyAbs]).effects).toContain("TypeError");
    expect(evalSrc(`export function f(x) { return new WeakMap([[x, 1]]); }`, "f", [anyAbs]).effects).toContain("TypeError");
    // 抽象字符串（"x" + any → prim string 无 lit）：非空臂字符非 entry/非弱键
    expect(evalSrc(`export function f(x) { return new Map("x" + x).size; }`, "f", [anyAbs]).effects).toContain("TypeError");
  });

  it("Map/Set 拷贝构造不记（迭代协议全定，无 gate 假阳）", () => {
    const mk = call(`export function mk() { return new Map([["a", 1]]); }`, "mk");
    const mp = mk.result;
    expect(evalSrc(`export function f(m) { return new Map(m).size; }`, "f", [mp]).effects).not.toContain("TypeError");
    const sk = call(`export function mk() { return new Set([1, 2]); }`, "mk");
    expect(evalSrc(`export function f(s) { return new Set(s).size; }`, "f", [sk.result]).effects).not.toContain("TypeError");
  });

  it("定抛面走 throws 通道而非 effects（与其它定抛同口径）", () => {
    const r = evalSrc(`export function f() { return new Map([null]).size; }`, "f", []);
    expect(throwsTypeError(call(`export function f() { return new Map([null]).size; }`).throws)).toBe(true);
    expect(r.effects).not.toContain("TypeError");
  });
});

describe("声明式迭代协议面的元素域", () => {
  const declared = (text: string): Abs => absTypeForTsTypeText(text)!;
  const shapeOf = (r: { result?: unknown }): string => formatShape(r.result as Abs);

  it("`Iterable<T>` 注解面没有具体元素：for-of / spread 的元素域取声明的类型实参，长度不可知 ⇒ 不折成定长元组", () => {
    const xs = declared("Iterable<number>");
    expect(shapeOf(call(`export function f(xs) { let n = 0; for (const x of xs) n += x; return n; }`, "f", [xs]))).toBe(
      "number",
    );
    expect(shapeOf(call(`export function f(xs) { return [...xs]; }`, "f", [xs]))).toBe("number[]");
    const strs = declared("Iterable<string>");
    expect(
      shapeOf(call(`export function f(xs) { let s = ""; for (const x of xs) s += x; return s; }`, "f", [strs])),
    ).toBe("string");
  });

  it("纯 `Iterator<T>` / `AsyncIterator<T>` 不保证 `[Symbol.iterator]`：spread 保留元素域但记 may TypeError", () => {
    for (const typeText of ["Iterator<number>", "AsyncIterator<number>", "AsyncIterableIterator<number>"]) {
      const r = evalSrc(`export function f(xs) { return [...xs]; }`, "f", [declared(typeText)]);
      expect(r.value, typeText).toBe("number[]");
      expect(r.effects, typeText).toContain("TypeError");
    }
    for (const typeText of ["Iterable<number>", "IterableIterator<number>"]) {
      const r = evalSrc(`export function f(xs) { return [...xs]; }`, "f", [declared(typeText)]);
      expect(r.value, typeText).toBe("number[]");
      expect(r.effects, typeText).not.toContain("TypeError");
    }
  });

  it("Array.from(Iterable<T>) 元素域取声明实参，不是 `unknown | T`", () => {
    const xs = declared("Iterable<number>");
    expect(shapeOf(call(`export function f(xs) { return Array.from(xs); }`, "f", [xs]))).toBe(
      "number[]",
    );
    const strs = declared("Iterable<string>");
    expect(
      shapeOf(call(`export function f(xs) { return Array.from(xs, (s) => s.length); }`, "f", [strs])),
    ).toBe("number[]");
  });

  it("`for await` 同源：`AsyncIterable<number>` 的元素域是 number（返回位与 spread）", () => {
    const xs = declared("AsyncIterable<number>");
    expect(
      shapeOf(call(`export async function f(xs) { let n = 0; for await (const x of xs) n += x; return n; }`, "f", [xs])),
    ).toBe("promise<number>");
    expect(shapeOf(call(`export async function f(xs) { return [...xs]; }`, "f", [xs]))).toBe("promise<number[]>");
  });

  it("集合构造器消费声明面：`new Map(xs)` / `new Set(xs)` 的条目不可知——size 是 number、读成员是 unknown、判存在是 boolean", () => {
    const pairs = declared("Iterable<[string, number]>");
    expect(shapeOf(call(`export function f(xs) { return new Map(xs).size; }`, "f", [pairs]))).toBe("number");
    expect(shapeOf(call(`export function f(xs) { return new Map(xs).get("a"); }`, "f", [pairs]))).toBe("unknown");
    const nums = declared("Iterable<number>");
    expect(shapeOf(call(`export function f(xs) { return new Set(xs).size; }`, "f", [nums]))).toBe("number");
    expect(shapeOf(call(`export function f(xs) { return new Set(xs).has(1); }`, "f", [nums]))).toBe("boolean");
  });

  it("Map / Set 自己的条目表路径不变：按实际条目迭代", () => {
    expect(shapeOf(call(`export function f() { const m = new Map([["a", 1]]); return [...m]; }`))).toBe('[["a", 1]]');
    expect(
      shapeOf(call(`export function f() { const m = new Map([["a", 1], ["b", 2]]); let n = 0; for (const [k, v] of m) n += v; return n; }`)),
    ).toBe("3");
    expect(shapeOf(call(`export function f() { return [...new Set([1, 2, 3])]; }`))).toBe("[1, 2, 3]");
  });

  it("生成器对象不读声明域：已消费的生成器 spread 出的是实际余下元素", () => {
    expect(
      shapeOf(call(`export function f() { function* g() { yield 1; } const it = g(); it.next(); return [...it]; }`)),
    ).toBe("[]");
    expect(
      shapeOf(
        call(`export function f() { function* g() { yield 1; yield 2; } const it = g(); it.next(); return [...it]; }`),
      ),
    ).toBe("[2]");
  });
});

describe("集合条目表：精确表 vs 代表表（基数只由表标记判定）", () => {
  const declared = (text: string): Abs => absTypeForTsTypeText(text)!;
  const shapeOf = (r: { result?: unknown }): string => formatShape(r.result as Abs);
  const nums = (): Abs => declared("number[]");

  it("代表表（抽象数组建的 Set）：展开 / 数组字面量拼接 / 解构 / 迭代器视图都按元素域数组出货，不折定长元组", () => {
    const xs = nums();
    expect(shapeOf(call(`export function f(xs) { return [...new Set(xs)]; }`, "f", [xs]))).toBe("number[]");
    expect(shapeOf(call(`export function f(xs) { return [0, ...new Set(xs)]; }`, "f", [xs]))).toBe("number[]");
    expect(shapeOf(call(`export function f(xs) { return [...new Set(xs), 0]; }`, "f", [xs]))).toBe("number[]");
    expect(shapeOf(call(`export function f(xs) { return [...new Set(xs)].length; }`, "f", [xs]))).toBe("number");
    expect(shapeOf(call(`export function f(xs) { return [...new Set(xs).values()]; }`, "f", [xs]))).toBe("number[]");
    expect(
      shapeOf(call(`export function f(xs) { return [...new Set(xs)[Symbol.iterator]()]; }`, "f", [xs])),
    ).toBe("number[]");
    expect(shapeOf(call(`export function f(xs) { const [a, ...r] = new Set(xs); return r; }`, "f", [xs]))).toBe(
      "number[]",
    );
  });

  it("代表表的解构与抽象数组逐位同形（长度未知 ⇒ 元素域 ∪ undefined、不折定长元组）", () => {
    const xs = nums();
    const body = "const [a, second] = @; return second;";
    const viaSet = shapeOf(
      call(`export function f(xs) { ${body.replace("@", "new Set(xs)")} }`, "f", [xs]),
    );
    const viaArr = shapeOf(call(`export function f(xs) { ${body.replace("@", "xs")} }`, "f", [xs]));
    expect(viaSet).toBe(viaArr);
    expect(viaSet).toBe("number | undefined");
    for (const stmt of ["const [a] = @; return a;", "const [a, ...r] = @; return r;", "const [...all] = @; return all;"]) {
      const set = shapeOf(call(`export function f(xs) { ${stmt.replace("@", "new Set(xs)")} }`, "f", [xs]));
      const arr = shapeOf(call(`export function f(xs) { ${stmt.replace("@", "xs")} }`, "f", [xs]));
      expect(set, stmt).toBe(arr);
    }
  });

  it("精确表逐字不变：字面量元组建的 Set / 显式 add 的已知条目 / 迭代器视图的 next 序列", () => {
    expect(shapeOf(call(`export function f() { return [...new Set([1, 2, 3])]; }`))).toBe("[1, 2, 3]");
    expect(shapeOf(call(`export function f() { return [...new Set([9])]; }`))).toBe("[9]");
    expect(shapeOf(call(`export function f() { return [...new Set([1, 2])].length; }`))).toBe("2");
    expect(
      shapeOf(call(`export function f() { const s = new Set<number>(); s.add(1); s.add(2); return [...s]; }`)),
    ).toBe("[1, 2]");
    expect(shapeOf(call(`export function f() { return [...new Set([1, 2]).values()]; }`))).toBe("[1, 2]");
    expect(shapeOf(call(`export function f() { return [...new Set([1, 2])[Symbol.iterator]()]; }`))).toBe("[1, 2]");
    expect(
      shapeOf(call(`export function f() { const it = new Set([1, 2]).values(); it.next(); return it.next().value; }`)),
    ).toBe("2");
    expect(
      shapeOf(
        call(`export function f() { const it = new Set([1, 2]).values(); it.next(); it.next(); return it.next().value; }`),
      ),
    ).toBe("undefined");
    // 注解面：条目不可知 ⇒ 同样是元素域数组
    const annotated = declared("Set<number>");
    expect(shapeOf(call(`export function f(s) { return [...s]; }`, "f", [annotated]))).toBe("number[]");
  });

  it("元素可能同值的条目表：size / 展开长度不折确定值；不同值类的基数与字面量去重仍精确", () => {
    const tup = declared("[string, string]");
    expect(shapeOf(call(`export function f(t) { return new Set(t).size; }`, "f", [tup]))).toBe("number");
    expect(shapeOf(call(`export function f(t) { return [...new Set(t)]; }`, "f", [tup]))).toBe("string[]");
    expect(shapeOf(call(`export function f(s) { return new Set([s]).size; }`, "f", [declared("string")]))).toBe("1");
    expect(shapeOf(call(`export function f(s) { return new Set([1, s]).size; }`, "f", [declared("string")]))).toBe("2");
    // any 形参是逐绑定铸造的 Abs：两个绑定原生可能是同一个值
    expect(shapeOf(call(`export function f(x, y) { return new Set([x, y]).size; }`, "f", [anyAbs, anyAbs]))).toBe(
      "number",
    );
    expect(shapeOf(call(`export function f() { return new Set([1, 1]).size; }`))).toBe("1");
    expect(shapeOf(call(`export function f() { return [...new Set(["a", "a"])]; }`))).toBe('["a"]');
  });
});

describe("声明式可迭代形参不误判非法（string / Set / Map / 迭代器）", () => {
  const declared = (text: string): Abs => absTypeForTsTypeText(text)!;
  const shapeOf = (r: { result?: unknown }): string => formatShape(r.result as Abs);

  it("抽象 string 实参：new Set(a) 走字符迭代，size 是 number 且不记 may", () => {
    const r = evalSrc(`export function f(a) { return new Set(a).size; }`, "f", [declared("string")]);
    expect(r.value).toBe("number");
    expect(r.throws).toBe("never");
    expect(r.effects).toEqual([]);
  });

  it("声明面 Set<T>/Map<K,V> 实参：拷贝构造不记 may、不判 never，size 是 number", () => {
    const s = evalSrc(`export function f(a) { return new Set(a).size; }`, "f", [declared("Set<number>")]);
    expect(s.value).toBe("number");
    expect(s.throws).toBe("never");
    expect(s.effects).toEqual([]);
    const m = evalSrc(`export function f(a) { return new Map(a).size; }`, "f", [declared("Map<string, number>")]);
    expect(m.value).toBe("number");
    expect(m.throws).toBe("never");
    expect(m.effects).toEqual([]);
    expect(
      shapeOf(call(`export function f(a) { return new Map(a).get("a"); }`, "f", [declared("Map<string, number>")])),
    ).toBe("unknown");
  });

  it("迭代器对象（set.values()）作构造器实参：不记 may、不判 never", () => {
    const r = evalSrc(`export function f(a) { return new Set(a.values()).size; }`, "f", [declared("Set<number>")]);
    expect(r.value).toBe("number");
    expect(r.throws).toBe("never");
    expect(r.effects).toEqual([]);
  });

  it("闭对象上的用户 @@iterator 方法判可迭代（不误抛）", () => {
    const r = evalSrc(`export function f() { return new Set({ *[Symbol.iterator]() { yield 1; } }).size; }`, "f", []);
    expect(r.throws).toBe("never");
    expect(r.effects).toEqual([]);
    expect(r.value).toBe("number");
  });

  it("负控制：真正非可迭代的实参仍确定抛 TypeError（effects 面不重复记）", () => {
    for (const src of [
      `export function f() { return new Set(123).size; }`,
      `export function f() { return new Set({ a: 1 }).size; }`,
      `export function f() { return new Map(42).size; }`,
      `export function f() { return new Map({ a: 1 }).size; }`,
      `export function f() { return new Set(Symbol("s")).size; }`,
    ]) {
      const c = call(src);
      expect(isNever(c.result), src).toBe(true);
      expect(throwsTypeError(c.throws), src).toBe(true);
      expect(evalSrc(src, "f", []).effects, src).not.toContain("TypeError");
    }
  });

  it("Route A：声明式注解不参与入口域（.ts 与剥注解 .js 同结论；显式域语义见上）", () => {
    const annotated = `export function fromStr(a: string): number { return new Set(a).size; }
export function fromSet(a: Set<number>): number { return new Set(a).size; }
export function fromMap(a: Map<string, number>): number { return new Set(a).size; }
export function cloneMap(a: Map<string, number>): number { return new Map(a).size; }
export function fromIter(a: Set<number>): number { return new Set(a.values()).size; }
`;
    const stripped = `export function fromStr(a) { return new Set(a).size; }
export function fromSet(a) { return new Set(a).size; }
export function fromMap(a) { return new Set(a).size; }
export function cloneMap(a) { return new Map(a).size; }
export function fromIter(a) { return new Set(a.values()).size; }
`;
    const ts = checkSource("/t/b586/lib.ts", annotated, pTrue);
    const js = checkSource("/t/b586/lib.js", stripped, pTrue);
    expect(ts.signatures.map((s) => [s.name, s.display, s.throws])).toEqual(
      js.signatures.map((s) => [s.name, s.display, s.throws]),
    );
    expect(ts.issues.map((i) => [i.code, i.fn])).toEqual(
      js.issues.map((i) => [i.code, i.fn]),
    );
    for (const fn of ["fromStr", "fromSet", "fromMap", "cloneMap", "fromIter"]) {
      expect(ts.signatures.find((s) => s.name === fn)?.display, fn).toBe("number throws TypeError");
      expect(l2Count(ts, fn), fn).toBeGreaterThan(0);
    }
  });
});

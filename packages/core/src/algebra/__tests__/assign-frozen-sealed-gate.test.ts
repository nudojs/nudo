/**
 * Object.assign × 目标不变性（frozen / sealed / nonext）回归。
 *
 * D1（回归 vs main）：frozen 目标的抛错门此前在**读源之前**按「每个源实参」
 * 无条件硬抛。原生 Object.assign 只在**实际执行 Set(target, key, value,
 * true)** 时失败（node 26 oracle）：
 * Object.assign(Object.freeze({}), {}) → 不抛
 * Object.assign(Object.freeze({}), null) → 不抛
 * Object.assign(Object.freeze({}), {a:1}) → TypeError
 * 现改为**源的可枚举自有键贡献分类**：零键 ⇒ 跳过（不写不抛）；键集不可判
 * ⇒ 记 may-throw（不定抛）；键集已知非空 ⇒ 逐键 [[Set]] 判定（新建键 /
 * 不可写数据属性 / 改原型 ⇒ TypeError；自有·继承 setter 派发 ⇒ 成功——
 * 原生 freeze 不禁访问器机制）。
 *
 * D2：sealed/nonext 的「新键」判定此前只看 `shape.slots`——自有访问器住
 * accessorTable 侧表（槽位只是占位，可能缺席）⇒ 访问器键被误判成新键硬抛。
 * 原生 Object.seal 不改访问器机制：自有 setter 仍然可用。
 *
 * D3：**brand 目标**（原型对象 `A.prototype` / 类实例）的 sealed/nonext 写门
 * 缺失——brand 臂只接了 frozen 门（frozenBrandGuard），sealed/nonext 直接
 * 落槽 ⇒ 原生本应 TypeError 的新键写静默成功（`Object.assign(Object.seal(
 * A.prototype), {x:1})` 折 success）。现 brand 臂与普通对象目标**同规则**：
 * 新自有键（内层槽 / 内层访问器 / owner 类自有方法·访问器都不命中）⇒
 * TypeError；已有自有可写键 / 自有 setter ⇒ 成功；frozen 门不变。逐键推进
 * ⇒ 抛错前的既有键写已落地（原生 partial 语义）。
 */
import { describe, it, expect } from "vitest";
import { abs, numLit, anyAbs, litValue, type Abs } from "../abs.ts";
import { call, val, throwsError, effects, resetEngineCaches } from "./eval-helpers.ts";
import { formatAbs } from "../format/format.ts";
import { checkSource } from "../check/check.ts";
import { $objAccessor } from "../accessors.ts";
import { markExtState } from "../builtins/invariants.ts";
import { performObjectAssign } from "../builtins/object/descriptor.ts";

/** 直调面的返回值：不抛 → { ok: true, value } */
function throwsTypeError(src: string): boolean {
  return throwsError(call(src).throws, "TypeError");
}

describe("Object.assign × frozen 目标：只在真正 [[Set]] 时抛（D1）", () => {
  it("空源 {} → 不抛（此前假阳 TypeError）", () => {
    expect(throwsTypeError(`export function f() {
      Object.assign(Object.freeze({}), {});
      return 1;
    }`)).toBe(false);
  });

  it("null / undefined 源 → 不抛（原生跳过）", () => {
    expect(throwsTypeError(`export function f() {
      Object.assign(Object.freeze({}), null, undefined);
      return 1;
    }`)).toBe(false);
  });

  it("空源仍返回同一目标（目标可读回）", () => {
    const r = call(`export function f() {
      const t = Object.freeze({ a: 1 });
      const back = Object.assign(t, {});
      return back.a;
    }`);
    expect(throwsError(r.throws, "TypeError")).toBe(false);
    expect(litValue(r.result)).toEqual({ ok: true, value: 1 });
  });

  it("已知非空源 {a:1} → 仍抛 TypeError（新建键 / 不可扩展）", () => {
    expect(throwsTypeError(`export function f() {
      Object.assign(Object.freeze({}), { a: 1 });
      return 1;
    }`)).toBe(true);
  });

  it("已有键覆写 → 仍抛 TypeError（数据属性不可写）", () => {
    expect(throwsTypeError(`export function f() {
      Object.assign(Object.freeze({ a: 1 }), { a: 2 });
      return 1;
    }`)).toBe(true);
  });

  it("空字符串源（零下标键）→ 不抛；非空字符串源 → TypeError", () => {
    expect(throwsTypeError(`export function f() {
      Object.assign(Object.freeze({}), "");
      return 1;
    }`)).toBe(false);
    expect(throwsTypeError(`export function f() {
      Object.assign(Object.freeze({}), "ab");
      return 1;
    }`)).toBe(true);
  });

  it("frozen 数组目标：空源不抛 / 下标源 TypeError / length 源 TypeError", () => {
    expect(throwsTypeError(`export function f() {
      Object.assign(Object.freeze([1, 2]), {});
      return 1;
    }`)).toBe(false);
    expect(throwsTypeError(`export function f() {
      Object.assign(Object.freeze([1, 2]), [3]);
      return 1;
    }`)).toBe(true);
    expect(throwsTypeError(`export function f() {
      Object.assign(Object.freeze([1, 2]), { length: 1 });
      return 1;
    }`)).toBe(true);
  });

  it("自有 setter 在 frozen 目标上仍派发（原生 freeze 不禁 setter）", () => {
    expect(
      val(`export function f() {
        let g = 0;
        const t = { set x(v) { g = v; } };
        Object.freeze(t);
        Object.assign(t, { x: 7 });
        return g;
      }`),
    ).toEqual({ ok: true, value: 7 });
  });

  it("second-class 面（const g = Object.assign）同口径：零键源不抛、非空源抛", () => {
    expect(throwsTypeError(`export function f() {
      const g = Object.assign;
      const t = Object.freeze({ a: 1 });
      g(t, {});
      g(t, null);
      return 1;
    }`)).toBe(false);
    expect(throwsTypeError(`export function f() {
      const g = Object.assign;
      g(Object.freeze({ a: 1 }), { b: 2 });
      return 1;
    }`)).toBe(true);
  });

  it("键集不可判的源 → may-throw（不是定抛）", () => {
    const src = `export function f(s) {
      Object.assign(Object.freeze({}), s);
      return 1;
    }`;
    const r = call(src, "f", [anyAbs]);
    expect(throwsError(r.throws, "TypeError")).toBe(false);
    expect(litValue(r.result)).toEqual({ ok: true, value: 1 });
    expect(effects(src)).toEqual(["TypeError"]);
  });

  it("函数源（键集不可判）→ may-throw，不折定抛", () => {
    const src = `export function f() {
      Object.assign(Object.freeze({}), Object.assign(function () {}, { a: 1 }));
      return 1;
    }`;
    expect(throwsTypeError(src)).toBe(false);
    expect(effects(src)).toEqual(["TypeError"]);
  });
});

describe("Object.assign × sealed/nonext 目标：自有访问器不是「新键」（D2）", () => {
  it("sealed + 自有访问器（无槽，仅侧表）→ setter 派发、不抛", () => {
    const target = abs({ k: "obj", slots: {} }, undefined, undefined, "exact");
    const seen: Abs[] = [];
    $objAccessor(target, "x", null, (_t, v) => {
      seen.push(v);
      return v;
    });
    markExtState(target, "sealed");
    const src = abs(
      { k: "obj", slots: { x: { value: numLit(7) } } },
      undefined,
      undefined,
      "exact",
    );
    expect(() => performObjectAssign([target, src])).not.toThrow();
    expect(seen.length).toBe(1);
    expect(litValue(seen[0]!)).toEqual({ ok: true, value: 7 });
  });

  it("nonext + 自有访问器（无槽，仅侧表）→ setter 派发、不抛", () => {
    const target = abs({ k: "obj", slots: {} }, undefined, undefined, "exact");
    const seen: Abs[] = [];
    $objAccessor(target, "y", null, (_t, v) => {
      seen.push(v);
      return v;
    });
    markExtState(target, "nonext");
    const src = abs(
      { k: "obj", slots: { y: { value: numLit(3) } } },
      undefined,
      undefined,
      "exact",
    );
    expect(() => performObjectAssign([target, src])).not.toThrow();
    expect(seen.length).toBe(1);
  });

  it("sealed + 无 setter 的自有访问器 → TypeError（getter-only 拒写）", () => {
    const target = abs({ k: "obj", slots: {} }, undefined, undefined, "exact");
    $objAccessor(target, "x", () => numLit(1), null);
    markExtState(target, "sealed");
    const src = abs(
      { k: "obj", slots: { x: { value: numLit(7) } } },
      undefined,
      undefined,
      "exact",
    );
    expect(() => performObjectAssign([target, src])).toThrow();
  });

  it("sealed + 真新键 → 仍抛 TypeError（防止放开过头）", () => {
    expect(throwsTypeError(`export function f() {
      const o = { y: 0 };
      Object.seal(o);
      Object.assign(o, { x: 7 });
      return o.y;
    }`)).toBe(true);
  });

  it("nonext + 真新键 → 仍抛 TypeError", () => {
    expect(throwsTypeError(`export function f() {
      const o = { y: 0 };
      Object.preventExtensions(o);
      Object.assign(o, { x: 7 });
      return o.y;
    }`)).toBe(true);
  });

  it("sealed + defineProperty 装的 setter 仍可用（产品面）", () => {
    expect(
      val(`export function f() {
        const o = { y: 0 };
        Object.defineProperty(o, "x", { set(v) { this.y = v; }, configurable: true });
        Object.seal(o);
        Object.assign(o, { x: 7 });
        return o.y;
      }`),
    ).toEqual({ ok: true, value: 7 });
  });

  it("sealed + 对象字面量 setter 仍可用（产品面）", () => {
    expect(
      val(`export function f() {
        const o = { y: 0, set x(v) { this.y = v; } };
        Object.seal(o);
        Object.assign(o, { x: 5 });
        return o.y;
      }`),
    ).toEqual({ ok: true, value: 5 });
  });

  it("sealed + 既有数据键覆写 → 不抛（writable 未收紧）", () => {
    expect(
      val(`export function f() {
        const o = { z: 1 };
        Object.seal(o);
        Object.assign(o, { z: 5 });
        return o.z;
      }`),
    ).toEqual({ ok: true, value: 5 });
  });

  it("frozen + 无槽自有 setter → 派发不抛（与 sealed 同口径）", () => {
    const target = abs({ k: "obj", slots: {} }, undefined, undefined, "exact");
    const seen: Abs[] = [];
    $objAccessor(target, "x", null, (_t, v) => {
      seen.push(v);
      return v;
    });
    markExtState(target, "frozen");
    const src = abs(
      { k: "obj", slots: { x: { value: numLit(9) } } },
      undefined,
      undefined,
      "exact",
    );
    expect(() => performObjectAssign([target, src])).not.toThrow();
    expect(seen.length).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// D3：brand 目标（原型对象 `A.prototype` / 类实例）的 sealed / nonext 写门。
//
// 每条用例用**独立类名**：protoBrandAbs 按名驻留（X.prototype 原生唯一共享），
// 同名类复用同一 brand Abs ⇒ 前面用例打的 extState 会泄漏到后面（不是本引擎
// 的缺陷，是测试卫生要求）。
// ---------------------------------------------------------------------------

/** 直调面 brand 目标（名不以 .prototype 结尾 ⇒ 判定不查 owner 类注册表） */
function brandTarget(inner: Abs, name: string): Abs {
  return abs({ k: "brand", name, shape: inner }, undefined, undefined, "exact");
}

/** 单键 obj 源 */
function objSource(key: string, value: Abs): Abs {
  return abs({ k: "obj", slots: { [key]: { value } } }, undefined, undefined, "exact");
}

describe("Object.assign × sealed/nonext brand 目标：新自有键 ⇒ TypeError（D3）", () => {
  it("sealed 原型 + 新键 → TypeError（此前静默写穿）", () => {
    expect(throwsTypeError(`export function f() {
      class BrandSealNew {}
      Object.seal(BrandSealNew.prototype);
      Object.assign(BrandSealNew.prototype, { x: 1 });
      return 1;
    }`)).toBe(true);
  });

  it("preventExtensions 原型 + 新键 → TypeError（与 sealed 同规则）", () => {
    expect(throwsTypeError(`export function f() {
      class BrandNonextNew {}
      Object.preventExtensions(BrandNonextNew.prototype);
      Object.assign(BrandNonextNew.prototype, { x: 1 });
      return 1;
    }`)).toBe(true);
  });

  it("frozen 原型 + 新键 → 仍 TypeError（frozen 门不变，负控）", () => {
    expect(throwsTypeError(`export function f() {
      class BrandFrozenNew {}
      Object.freeze(BrandFrozenNew.prototype);
      Object.assign(BrandFrozenNew.prototype, { x: 1 });
      return 1;
    }`)).toBe(true);
  });

  it("sealed 原型 + 既有自有可写键 → 不抛且写入（seal 不改 writable）", () => {
    expect(
      val(`export function f() {
        class BrandSealExisting {}
        BrandSealExisting.prototype.k = 1;
        Object.seal(BrandSealExisting.prototype);
        Object.assign(BrandSealExisting.prototype, { k: 2 });
        return BrandSealExisting.prototype.k;
      }`),
    ).toEqual({ ok: true, value: 2 });
  });

  it("preventExtensions 原型 + 既有自有键 → 不抛且写入", () => {
    expect(
      val(`export function f() {
        class BrandNonextExisting {}
        BrandNonextExisting.prototype.k = 1;
        Object.preventExtensions(BrandNonextExisting.prototype);
        Object.assign(BrandNonextExisting.prototype, { k: 2 });
        return BrandNonextExisting.prototype.k;
      }`),
    ).toEqual({ ok: true, value: 2 });
  });

  it("sealed 原型 + 既有 constructor 键 → 不抛（原型自有键，非新键）", () => {
    expect(throwsTypeError(`export function f() {
      class BrandSealCtor {}
      Object.seal(BrandSealCtor.prototype);
      Object.assign(BrandSealCtor.prototype, { constructor: 5 });
      return 1;
    }`)).toBe(false);
  });

  it("sealed 原型 + owner 类自有方法名 → 不抛（方法原生就是原型自有属性）", () => {
    expect(throwsTypeError(`export function f() {
      class BrandSealMethod { m() {} }
      Object.seal(BrandSealMethod.prototype);
      Object.assign(BrandSealMethod.prototype, { m: 1 });
      return 1;
    }`)).toBe(false);
  });

  it("sealed 原型 + 自有 setter（defineProperty 装原型）→ setter 派发、不抛", () => {
    expect(
      val(`export function f() {
        class BrandSealSetter {}
        let seen = 0;
        Object.defineProperty(BrandSealSetter.prototype, "s", {
          set(v) { seen = v; },
          configurable: true,
        });
        Object.seal(BrandSealSetter.prototype);
        Object.assign(BrandSealSetter.prototype, { s: 7 });
        return seen;
      }`),
    ).toEqual({ ok: true, value: 7 });
  });

  it("sealed 原型 + getter-only 自有访问器 → TypeError（[[Set]] 无 setter）", () => {
    expect(throwsTypeError(`export function f() {
      class BrandSealGetterOnly {}
      Object.defineProperty(BrandSealGetterOnly.prototype, "g", {
        get() { return 1; },
        configurable: true,
      });
      Object.seal(BrandSealGetterOnly.prototype);
      Object.assign(BrandSealGetterOnly.prototype, { g: 2 });
      return 1;
    }`)).toBe(true);
  });

  it("sealed 原型 + 既有不可写数据键 → TypeError（数据属性写失败）", () => {
    expect(throwsTypeError(`export function f() {
      class BrandSealReadonly {}
      Object.defineProperty(BrandSealReadonly.prototype, "ro", {
        value: 1,
        writable: false,
        configurable: true,
      });
      Object.seal(BrandSealReadonly.prototype);
      Object.assign(BrandSealReadonly.prototype, { ro: 2 });
      return 1;
    }`)).toBe(true);
  });

  it("sealed 类实例：新键 → TypeError；既有字段 → 写入且不抛", () => {
    expect(throwsTypeError(`export function f() {
      class BrandInstSealNew { constructor() { this.a = 1; } }
      const x = new BrandInstSealNew();
      Object.seal(x);
      Object.assign(x, { b: 2 });
      return 1;
    }`)).toBe(true);
    expect(
      val(`export function f() {
        class BrandInstSealExisting { constructor() { this.a = 1; } }
        const x = new BrandInstSealExisting();
        Object.seal(x);
        Object.assign(x, { a: 9 });
        return x.a;
      }`),
    ).toEqual({ ok: true, value: 9 });
  });

  it("sealed 原型 + 零可枚举键源（{} / null / \"\"）→ 不抛（无 [[Set]] 即无失败）", () => {
    expect(throwsTypeError(`export function f() {
      class BrandSealEmptySrc {}
      const p = BrandSealEmptySrc.prototype;
      Object.seal(p);
      Object.assign(p, {}, null, "");
      return 1;
    }`)).toBe(false);
  });

  it("second-class 面（const g = Object.assign）同口径", () => {
    expect(throwsTypeError(`export function f() {
      class BrandSealSecondClass {}
      Object.seal(BrandSealSecondClass.prototype);
      const g = Object.assign;
      g(BrandSealSecondClass.prototype, { x: 1 });
      return 1;
    }`)).toBe(true);
  });

  it("逐键顺序：既有键先写入、随后新键抛 TypeError（原生 partial 语义）", () => {
    expect(
      val(`export function f() {
        class BrandSealPartial {}
        BrandSealPartial.prototype.k = 1;
        Object.seal(BrandSealPartial.prototype);
        try {
          Object.assign(BrandSealPartial.prototype, { k: 2, z: 3 });
        } catch (e) {
          return "partial:" + BrandSealPartial.prototype.k;
        }
        return "no-throw";
      }`),
    ).toEqual({ ok: true, value: "partial:2" });
  });

  it("直调面：sealed brand + 内层自有访问器（无槽，仅侧表）→ setter 派发、不抛", () => {
    const inner = abs({ k: "obj", slots: {} }, undefined, undefined, "exact");
    const brand = brandTarget(inner, "D3UnitSetterBrand");
    const seen: Abs[] = [];
    $objAccessor(inner, "x", null, (_t, v) => {
      seen.push(v);
      return v;
    });
    markExtState(brand, "sealed");
    expect(() => performObjectAssign([brand, objSource("x", numLit(7))])).not.toThrow();
    expect(seen.length).toBe(1);
    expect(litValue(seen[0]!)).toEqual({ ok: true, value: 7 });
  });

  it("直调面：sealed brand + 内层闭箱新键 → TypeError；既有自有键 → 写入", () => {
    const inner = abs(
      { k: "obj", slots: { own: { value: numLit(1) } } },
      undefined,
      undefined,
      "exact",
    );
    const brand = brandTarget(inner, "D3UnitClosedBrand");
    markExtState(brand, "sealed");
    expect(() => performObjectAssign([brand, objSource("fresh", numLit(2))])).toThrow();
    expect(() => performObjectAssign([brand, objSource("own", numLit(9))])).not.toThrow();
    const slots = (inner.shape as { slots: Record<string, { value: Abs }> }).slots;
    expect(litValue(slots.own!.value)).toEqual({ ok: true, value: 9 });
  });

  it("直调面：sealed brand + 内层开箱（键集不可判）→ 保守不抛", () => {
    const inner = abs({ k: "obj", slots: {}, open: true }, undefined, undefined, "exact");
    const brand = brandTarget(inner, "D3UnitOpenBrand");
    markExtState(brand, "sealed");
    expect(() => performObjectAssign([brand, objSource("maybe", numLit(1))])).not.toThrow();
  });
});

/**
 * 函数目标的自有用户槽（expando）。函数声明在转译产物里是宿主函数（非 Abs）：
 * 写面（`$set` 赋值写臂 / Object.assign 写臂）、读回落、`delete` 落的是**同一张
 * 稳定门面**槽面（`asAbsVal`）；函数表达式本就是 fn 形 Abs，两者同结论。
 */
describe("Object.assign × 函数目标：函数也是对象（自有用户槽的写 / 读 / 删）", () => {
  // `call()` 结果的展示串（去掉 `#exact` / `#partial` 精度后缀）；strict ⇒ ESM 源
  const disp = (body: string, strict = false) =>
    formatAbs(call(strict ? `export function f() { ${body} }` : `function f() { ${body} }`).result).replace(
      /\s+#\w+$/,
      "",
    );
  const show = (body: string) => disp(body);
  const sigs = (src: string, names: string[]) => {
    resetEngineCaches();
    const r = checkSource("/t/fn-expando.js", src);
    return names.map((n) => r.signatures.find((s) => s.name === n)?.display);
  };

  it("Object.assign(g, { tag: \"x\" }).tag ⇒ \"x\"（此前函数目标没有写臂，tag 丢失）", () => {
    expect(show(`function g() {} return Object.assign(g, { tag: "x" }).tag;`)).toBe('"x"');
  });

  it("函数表达式目标同口径；second-class 面（const oa = Object.assign）同口径", () => {
    expect(show(`const e = function () {}; return Object.assign(e, { tag: "x" }).tag;`)).toBe('"x"');
    expect(show(`function g() {} const oa = Object.assign; oa(g, { tag: "y" }); return g.tag;`)).toBe('"y"');
  });

  it("赋值写臂 g.a = 1; return g.a ⇒ 1；别名写 al.a = 1 后 g.a 可见", () => {
    expect(show(`function g() {} g.a = 1; return g.a;`)).toBe("1");
    expect(show(`function g() {} const al = g; al.a = 1; return g.a;`)).toBe("1");
  });

  it("未写入的 expando（h.nope）⇒ unknown（不折精确 undefined）", () => {
    expect(show(`function h() {} return h.nope;`)).toBe("unknown");
  });

  it("expando 写不污染内建名：g.name / g.length / typeof g 原样", () => {
    expect(show(`function g() {} Object.assign(g, { tag: "x" }); g.a = 1; return [g.name, g.length, typeof g];`)).toBe(
      '["g", 0, "function"]',
    );
  });

  it("调用仍走原函数：twice.c = 1 后 twice(21) ⇒ 42", () => {
    expect(show(`function twice(x) { return x * 2; } twice.c = 1; return twice(21);`)).toBe("42");
  });

  it("一变量对照（顶层写 / 函数体内写 / if 臂内写）：对象、函数表达式、函数声明三形同口径", () => {
    const got = sigs(
      `
      function g() {}
      const e = function () {};
      const o = {};
      const c = Math.random() > 0.5;
      o.t = 1; e.t = 1; g.t = 1;
      export function objTop() { return o.t; }
      export function exprTop() { return e.t; }
      export function declTop() { return g.t; }
      export function objInFn() { o.f = 1; return o.f; }
      export function exprInFn() { e.f = 1; return e.f; }
      export function declInFn() { g.f = 1; return g.f; }
      export function objIf() { if (c) o.i = 1; return o.i; }
      export function exprIf() { if (c) e.i = 1; return e.i; }
      export function declIf() { if (c) g.i = 1; return g.i; }
      `,
      ["objTop", "exprTop", "declTop", "objInFn", "exprInFn", "declInFn", "objIf", "exprIf", "declIf"],
    );
    // 顶层 / 函数体内：确定写 ⇒ 1。if 臂：条件写不折必然——对象缺席读 undefined；
    // 函数 expando 经 heap transaction 合并为 optional 槽，缺席读同样收窄为
    // undefined（旧协议按未合槽 fail-closed 折 unknown；新语义更精确且与原生一致）。
    expect(got).toEqual([
      "1", "1", "1",
      "1", "1", "1",
      "1 | undefined", "1 | undefined", "1 | undefined",
    ]);
  });

  it("同入口写入可见：set(){ n=5; o.a=5; g.a=5 } 三读 ⇒ [5, 5, 5]（与模块级 let / 对象同口径，非函数特有）", () => {
    expect(
      sigs(
        `
        let n = 0;
        const o = {};
        function g() {}
        export function set() { n = 5; o.a = 5; g.a = 5; return [n, o.a, g.a]; }
        `,
        ["set"],
      ),
    ).toEqual(["[5, 5, 5]"]);
  });

  it("跨入口隔离：兄弟入口各自从初始状态求值，看不到 set 的写入（与模块级 let / 对象同口径）", () => {
    expect(
      sigs(
        `
        let n = 0;
        const o = {};
        function g() {}
        export function set() { n = 5; o.a = 5; g.a = 5; }
        export function readN() { return n; }
        export function readO() { return o.a; }
        export function readG() { return g.a; }
        `,
        ["readN", "readO", "readG"],
      ),
    ).toEqual(["0", "undefined", "unknown"]);
  });

  it("delete 删槽：g.a = 1; delete g.a; return g.a ⇒ unknown（不是 1）——函数表达式 / 函数声明 / Object.assign 写入同结论", () => {
    expect(show(`const q = function () {}; q.a = 1; delete q.a; return q.a;`)).toBe("unknown");
    expect(show(`function d() {} d.a = 1; delete d.a; return d.a;`)).toBe("unknown");
    expect(show(`function d() {} Object.assign(d, { a: 1 }); delete d.a; return d.a;`)).toBe("unknown");
  });

  it("delete 表达式值：有键 / 无键都是 true", () => {
    expect(show(`function d() {} d.b = 1; const r = delete d.b; return [r, d.b];`)).toBe("[true, unknown]");
    expect(show(`const q = function () {}; q.a = 1; const r = delete q.a; return [r, q.a];`)).toBe("[true, unknown]");
    expect(show(`function d() {} return delete d.nope;`)).toBe("true");
    expect(show(`const q = function () {}; return delete q.nope;`)).toBe("true");
  });

  it("一变量对照：不 delete 时 g.a 仍是 1；对象臂 o.a = 1; delete o.a; return o.a 仍是 undefined", () => {
    expect(show(`const q = function () {}; q.a = 1; return q.a;`)).toBe("1");
    expect(show(`const p = {}; p.a = 1; delete p.a; return p.a;`)).toBe("undefined");
  });

  it("不变性门与对象 / 函数表达式同口径：strict 源下 frozen / sealed 函数的赋值写与 Object.assign 新键定抛 TypeError", () => {
    const strictThrows = (body: string) =>
      throwsError(call(`export function f() { ${body} }`).throws, "TypeError");
    expect(strictThrows(`function g() {} Object.freeze(g); g.a = 1; return g.a;`)).toBe(true);
    expect(strictThrows(`function g() {} Object.freeze(g); Object.assign(g, { a: 1 }); return g.a;`)).toBe(true);
    expect(strictThrows(`function g() {} Object.seal(g); g.a = 1; return g.a;`)).toBe(true);
  });

  it("frozen / sealed 函数上 delete 自有键 ⇒ 抛（与对象臂、函数表达式臂同结论）；sealed 后既有键仍可改写", () => {
    const threw = (body: string) =>
      disp(`${body} try { delete g.a; return "no-throw"; } catch (e) { return "threw"; }`, true);
    expect(threw(`function g() {} g.a = 1; Object.freeze(g);`)).toBe('"threw"');
    expect(threw(`function g() {} g.a = 1; Object.seal(g);`)).toBe('"threw"');
    expect(show(`function g() {} g.a = 1; Object.seal(g); g.a = 2; return g.a;`)).toBe("2");
  });

  it("sloppy 源静默拒绝：冻结函数上的写不落地（读回仍是写入前的值，不是新值）", () => {
    expect(show(`function g() {} Object.assign(g, { a: 1 }); Object.freeze(g); g.a = 2; return g.a;`)).toBe("1");
    expect(show(`function g() {} Object.freeze(g); g.a = 1; return g.a;`)).toBe("unknown");
  });
});


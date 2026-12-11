/**
 * N2：类值继承静态成员读——原生静态成员挂构造器 [[Prototype]] 链
 * （B.__proto__ = A），own 槽优先后须沿 extends 链上溯：
 * - 静态字段（声明 / 计算键 / static 块 / 动态写）——此前 own 槽 miss
 * 直接落闭 obj 面折 unknown（显示 "undefined"），B.x 丢精度；
 * - 内建父构造器静态（B extends Object → B.keys / E extends Error →
 * E.captureStackTrace）——此前折精确 undefined（wrong-exact）；
 * - presence（`"m2" in A` / `"x" in B`）——此前实例/静态面混判
 * （`"m" in B`（实例方法）折 true、`"m2" in B`（静态）折 false，双 wrong）。
 * 修复：$get 类值臂链走（祖先类值槽——同一 Abs 引用，B.x === A.x 恒等
 * 保持）+ builtinSuperCtorOf 宿主通道（superBuiltinHost 标记放行，mock
 * 同名父类无通道 → sound unknown）；实例接收者不再误派发静态方法
 * （a.staticM() 原生定抛 TypeError，此前折静态结果 wrong-definite）。
 */
import { describe, it, expect } from "vitest";
import { call, val, tupleEls, throwsError } from "./eval-helpers.ts";
import { litValue } from "../abs.ts";

const v = (src: string) => val(`function f() { ${src} }`);

describe("N2: inherited static field reads walk the extends chain", () => {
  it("B.x ← A static x → 1（声明字段）", () => {
    expect(v(`class A { static x = 1; } class B extends A {} return B.x;`)).toEqual({ ok: true, value: 1 });
  });
  it("own 遮蔽：B 自有 static x = 2 → 2", () => {
    expect(v(`class A { static x = 1; } class B extends A { static x = 2; } return B.x;`)).toEqual({ ok: true, value: 2 });
  });
  it("多级链 B extends M extends A 传递", () => {
    expect(
      v(`class A { static x = 1; } class M extends A {} class B extends M {} return B.x;`),
    ).toEqual({ ok: true, value: 1 });
  });
  it("中间层遮蔽：M 自有 x → B.x 取 M 的", () => {
    expect(
      v(`class A { static x = 1; } class M extends A { static x = 5; } class B extends M {} return B.x;`),
    ).toEqual({ ok: true, value: 5 });
  });
  it("经变量间接读（const g = B; g.x）", () => {
    expect(v(`class A { static x = 1; } class B extends A {} const g = B; return g.x;`)).toEqual({ ok: true, value: 1 });
  });
  it("计算键静态字段继承", () => {
    expect(v(`class A { static ["x"] = 1; } class B extends A {} return B.x;`)).toEqual({ ok: true, value: 1 });
  });
  it("static 块写入的字段继承", () => {
    expect(v(`class A { static { this.x = 3; } } class B extends A {} return B.x;`)).toEqual({ ok: true, value: 3 });
  });
  it("动态写父类槽（A.y = 7 后 B.y）", () => {
    expect(v(`class A {} class B extends A {} A.y = 7; return B.y;`)).toEqual({ ok: true, value: 7 });
  });
  it("同一 Abs 引用：B.o === A.o → true（对象字段恒等）", () => {
    expect(v(`class A { static o = {k: 1}; } class B extends A {} return B.o === A.o;`)).toEqual({ ok: true, value: true });
  });
  it("子类自有写不落父类（B.x = 9 → B.x 9 / A.x 1）", () => {
    expect(
      v(`class A { static x = 1; } class B extends A {} B.x = 9; return "" + B.x + A.x;`),
    ).toEqual({ ok: true, value: "91" });
  });
  it("继承静态字段是函数：B.f() → 5（receiver = 调用类）", () => {
    expect(v(`class A { static f = () => 5; } class B extends A {} return B.f();`)).toEqual({ ok: true, value: 5 });
  });
  it("name/length/prototype 不经链继承（own 面优先）", () => {
    // B.name 自有 → "B"（不取 A 的）；prototype 走 own 原型品牌
    expect(v(`class A { static name = "nope"; } class B extends A {} return B.name;`)).toEqual({ ok: true, value: "B" });
  });
});

describe("N2: inherited static methods / accessors（既有 面控制）", () => {
  it("B.m() ← A static m → 1；typeof B.m → function", () => {
    expect(v(`class A { static m() { return 1; } } class B extends A {} return B.m();`)).toEqual({ ok: true, value: 1 });
    expect(v(`class A { static m() { return 1; } } class B extends A {} return typeof B.m;`)).toEqual({ ok: true, value: "function" });
  });
  it("静态 getter 继承 + receiver = 调用类（B.g === B）", () => {
    expect(
      v(`class A { static get g() { return this; } } class B extends A {} return B.g === B;`),
    ).toEqual({ ok: true, value: true });
  });
  it("静态 setter 继承（B.s = 9 落接收者）", () => {
    expect(
      v(`class A { static set s(v) { this._v = v; } } class B extends A {} B.s = 9; return B._v;`),
    ).toEqual({ ok: true, value: 9 });
  });
  it("getter 链上 this 派发取遮蔽层（B.h 用 B.g）", () => {
    expect(
      v(`class A { static get g() { return 1; } static get h() { return this.g + 1; } } class B extends A { static get g() { return 10; } } return B.h;`),
    ).toEqual({ ok: true, value: 11 });
  });
});

describe("N2: builtin-parent statics（宿主通道派发）", () => {
  it("B extends Object：B.keys({a:1}) → [\"a\"]", () => {
    const r = call(`function f() { class B extends Object {} return B.keys({a: 1}); }`);
    expect(tupleEls(r.result)).toEqual(["a"]);
  });
  it("E extends Error：typeof E.captureStackTrace → function（此前折 \"undefined\" wrong-exact）", () => {
    expect(v(`class E extends Error {} return typeof E.captureStackTrace;`)).toEqual({ ok: true, value: "function" });
  });
  it("P extends Promise：typeof P.all → function", () => {
    expect(v(`class P extends Promise {} return typeof P.all;`)).toEqual({ ok: true, value: "function" });
  });
  it("TA 家族父类：typeof A2.from → function", () => {
    expect(v(`class A2 extends Uint8Array {} return typeof A2.from;`)).toEqual({ ok: true, value: "function" });
  });
  it("presence 沿宿主链：\"keys\" in B / \"captureStackTrace\" in E → true", () => {
    expect(v(`class B extends Object {} return "keys" in B;`)).toEqual({ ok: true, value: true });
    expect(v(`class E extends Error {} return "captureStackTrace" in E;`)).toEqual({ ok: true, value: true });
  });
  it("同名用户类遮蔽内建（用户 Error 注册面优先）", () => {
    expect(
      v(`class Error { static m() { return 1; } } class E extends Error {} return E.m();`),
    ).toEqual({ ok: true, value: 1 });
  });
});

describe("N2: presence（$in）类值静态面", () => {
  it("自有静态方法：\"m2\" in A → true", () => {
    expect(v(`class A { static m2() { return 1; } } return "m2" in A;`)).toEqual({ ok: true, value: true });
  });
  it("继承静态字段：\"x\" in B → true", () => {
    expect(v(`class A { static x = 1; } class B extends A {} return "x" in B;`)).toEqual({ ok: true, value: true });
  });
  it("实例方法不在类值链：\"m\" in B → false（原生 false；此前折 true wrong-exact）", () => {
    expect(v(`class A { m() { return 1; } } class B extends A {} return "m" in B;`)).toEqual({ ok: true, value: false });
  });
  it("类值是函数：\"call\" in B → true", () => {
    expect(v(`class B {} return "call" in B;`)).toEqual({ ok: true, value: true });
  });
  it("缺席键（链完整）→ false", () => {
    expect(v(`class A { static x = 1; } class B extends A {} return "nope" in B;`)).toEqual({ ok: true, value: false });
  });
  it("父函数门面上的用户槽经静态继承链可见：Foo.k = 5 ⇒ \"k\" in B 精确 true（函数声明 / 函数表达式父类同结论）", () => {
    expect(v(`function Foo() {} Foo.k = 5; class B extends Foo {} return "k" in B;`)).toEqual({ ok: true, value: true });
    expect(v(`const Foo = function () {}; Foo.k = 5; class B extends Foo {} return "k" in B;`)).toEqual({ ok: true, value: true });
  });
  it("fn 形父类值的链经 Function.prototype 闭合：父函数没有的键精确 false；内建名恒 true；B.k 读值可见", () => {
    expect(v(`function Foo() {} Foo.k = 5; class B extends Foo {} return "nope" in B;`)).toEqual({ ok: true, value: false });
    expect(v(`function Foo() {} Foo.k = 5; class B extends Foo {} return "call" in B;`)).toEqual({ ok: true, value: true });
    expect(v(`function Foo() {} Foo.k = 5; class B extends Foo {} return "toString" in B;`)).toEqual({ ok: true, value: true });
    expect(v(`function Foo() {} Foo.k = 5; class B extends Foo {} return B.k;`)).toEqual({ ok: true, value: 5 });
  });
  it("链洞（父名未注册、父函数值在链上不可见）→ 不可判不折精确", () => {
    const r = call(`function f() { function Foo() {} class B extends Foo {} return "k" in B; }`);
    expect(r.result?.shape?.k).toBe("prim");
    expect(litValue(r.result).ok).toBe(false); // 布尔域无字面量（非精确 true/false）
  });
});

describe("N2→P4a: 实例接收者不派发静态成员（原生 TypeError 面）", () => {
  it("a.staticM() 定抛 TypeError（P4a：类注册面证明 static-only → NudoThrow；N2 曾折 unknown，更早折 \"static\" wrong-definite）", () => {
    const r = call(`function f() { class A { static m2() { return "static"; } } const a = new A(); return a.m2(); }`);
    expect(r.result?.shape?.k).toBe("never");
  });
  it("类值接收者静态派发不受影响（B.m2() → static）", () => {
    expect(v(`class A { static m2() { return "static"; } } class B extends A {} return B.m2();`)).toEqual({ ok: true, value: "static" });
  });
});

describe("__proto__ 写面：Object.prototype 访问器语义 vs 普通成员", () => {
  const t = (src: string) => tupleEls(call(`function f() { ${src} }`).result);
  it("构造器里写原始值：静默忽略（不建自有槽、原型不变），读回是原型对象", () => {
    expect(
      t(
        `class G { constructor() { this["__proto__"] = 5; } } const g = new G(); return [typeof g.__proto__, g.__proto__ === G.prototype, Object.getOwnPropertyNames(g).join(",")];`,
      ),
    ).toEqual(["object", true, ""]);
  });
  it("方法里点号写原始值：同结论", () => {
    expect(
      t(`class G { m() { this.__proto__ = 5; } } const g = new G(); g.m(); return [typeof g.__proto__, Object.getOwnPropertyNames(g).join(",")];`),
    ).toEqual(["object", ""]);
  });
  it("写对象：换原型——新链上的成员可读、原类方法不可见、instanceof 变 false", () => {
    expect(
      t(
        `const p = { y: 7, m() { return 2; } }; class G { gm() { return 3; } constructor() { this.__proto__ = p; } } const g = new G(); return [g.y, g.m(), g.__proto__ === p, Object.getPrototypeOf(g) === p, "gm" in g, g instanceof G];`,
      ),
    ).toEqual([7, 2, true, true, false, false]);
    expect(v(`class G { constructor() { this.__proto__ = { z: 1 }; } } const g = new G(); return typeof g.gm;`)).toEqual({
      ok: true,
      value: "undefined",
    });
  });
  it("写 null：链终结——读 __proto__ 为 undefined、getPrototypeOf 为 null、内建/类方法都不可见", () => {
    expect(
      t(
        `class G { gm() { return 3; } constructor() { this.__proto__ = null; } } const g = new G(); return [typeof g.__proto__, Object.getPrototypeOf(g) === null, "gm" in g, "toString" in g, g instanceof G];`,
      ),
    ).toEqual(["undefined", true, false, false, false]);
    expect(v(`class G { constructor() { this.__proto__ = null; } } const g = new G(); return g.constructor;`)).toEqual({
      ok: true,
      value: undefined,
    });
  });
  it("类声明实例字段 __proto__：它是普通自有槽（写 7 不改原型）", () => {
    expect(
      t(`class G { __proto__ = 5; constructor() { this.__proto__ = 7; } } const g = new G(); return [g.__proto__, typeof g.__proto__, Object.getOwnPropertyNames(g).join(",")];`),
    ).toEqual([7, "number", "__proto__"]);
  });
  it("类声明方法 __proto__：同名成员遮住访问器，写建自有数据属性", () => {
    expect(
      t(`class G { __proto__() { return 1; } constructor() { this.__proto__ = 7; } } const g = new G(); return [g.__proto__, Object.getOwnPropertyNames(g).join(",")];`),
    ).toEqual([7, "__proto__"]);
  });
  it("父类声明方法 __proto__：同一结论（子类实例写建自有槽）", () => {
    expect(
      t(`class A { __proto__() { return 1; } } class B extends A { constructor() { super(); this.__proto__ = 9; } } const g = new B(); return [g.__proto__, Object.getOwnPropertyNames(g).join(",")];`),
    ).toEqual([9, "__proto__"]);
  });
  it("类声明 get/set __proto__：写派发 setter，读派发 getter", () => {
    expect(t(`class G { v = 0; set __proto__(x) { this.v = x; } get __proto__() { return this.v; } constructor() { this.__proto__ = 3; } } const g = new G(); return [g.__proto__, g.v];`)).toEqual([
      3,
      3,
    ]);
  });
  it("原型对象换 null：getPrototypeOf 为 null、自有方法仍在、内建名不再可见、读 __proto__ 为 undefined", () => {
    expect(
      t(
        `class G { m() { return 3; } } Object.setPrototypeOf(G.prototype, null); return [Object.getPrototypeOf(G.prototype) === null, "m" in G.prototype, "toString" in G.prototype, G.prototype.__proto__ === null];`,
      ),
    ).toEqual([true, true, false, false]);
  });
  it("实例 setPrototypeOf 换对象：读与 in 沿新链，类方法与 instanceof 退场", () => {
    expect(
      t(
        `const p = { y: 7, m() { return 2; } }; class G { gm() { return 3; } } const g = new G(); Object.setPrototypeOf(g, p); return [g.y, g.m(), g.__proto__ === p, Object.getPrototypeOf(g) === p, "gm" in g, g instanceof G];`,
      ),
    ).toEqual([7, 2, true, true, false, false]);
  });
  it("原型换 null 后调用缺席方法：定抛 TypeError", () => {
    const r = call(
      `function f() { class G { gm() { return 3; } constructor() { this.__proto__ = null; } } const g = new G(); return g.gm(); }`,
    );
    expect(r.result?.shape?.k).toBe("never");
    expect(throwsError((r as { throws?: unknown }).throws, "TypeError")).toBe(true);
  });
  it("原型换 null 后 for-in 只剩自有可枚举键", () => {
    expect(
      v(`class G { constructor() { this.__proto__ = null; this.a = 1; } } const g = new G(); const ks = []; for (const k in g) ks.push(k); return ks.join(",");`),
    ).toEqual({ ok: true, value: "a" });
  });
  it("sealed / 不可扩展接收者写对象或 null：setter 自己抛 TypeError（sloppy 也抛）", () => {
    for (const guard of [
      "Object.seal(g);",
      "Object.preventExtensions(g);",
      "Object.freeze(g);",
    ]) {
      const r = call(
        `function f() { class G {} const g = new G(); ${guard} g.__proto__ = { y: 1 }; return 1; }`,
      );
      expect(r.result?.shape?.k).toBe("never");
      expect(throwsError((r as { throws?: unknown }).throws, "TypeError")).toBe(true);
    }
    const nullWrite = call(
      `function f() { class G {} const g = new G(); Object.freeze(g); g.__proto__ = null; return 1; }`,
    );
    expect(nullWrite.result?.shape?.k).toBe("never");
    expect(throwsError((nullWrite as { throws?: unknown }).throws, "TypeError")).toBe(true);
  });
  it("sealed / frozen 接收者写原始值：静默忽略，不建自有槽、原型不变", () => {
    expect(
      t(`class G {} const g = new G(); Object.seal(g); g.__proto__ = 5; return [typeof g.__proto__, Object.getPrototypeOf(g) === G.prototype, g instanceof G, Object.getOwnPropertyNames(g).length];`),
    ).toEqual(["object", true, true, 0]);
    expect(
      t(`class G {} const g = new G(); Object.freeze(g); g.__proto__ = 5; return [typeof g.__proto__, Object.getPrototypeOf(g) === G.prototype];`),
    ).toEqual(["object", true]);
  });
  it("sealed / frozen 接收者写当前原型：SameValue no-op（不抛）", () => {
    expect(
      t(`class G {} const g = new G(); Object.seal(g); g.__proto__ = G.prototype; return [Object.getPrototypeOf(g) === G.prototype, g instanceof G];`),
    ).toEqual([true, true]);
    expect(
      t(`const o = { a: 1 }; Object.freeze(o); o.__proto__ = Object.prototype; return [o.a, Object.getPrototypeOf(o) === Object.prototype];`),
    ).toEqual([1, true]);
  });
  it("写成环（a.__proto__ = a / 链上已含 a）：setter 抛 TypeError", () => {
    const self = call(`function f() { class G {} const a = new G(); a.__proto__ = a; return 1; }`);
    expect(self.result?.shape?.k).toBe("never");
    expect(throwsError((self as { throws?: unknown }).throws, "TypeError")).toBe(true);
    const chain = call(`function f() { const a = {}; const b = {}; a.__proto__ = b; b.__proto__ = a; return 1; }`);
    expect(chain.result?.shape?.k).toBe("never");
    expect(throwsError((chain as { throws?: unknown }).throws, "TypeError")).toBe(true);
  });
  it("自有 __proto__ 数据槽（defineProperty）遮蔽访问器：写落该槽", () => {
    expect(
      t(
        `const o = {}; Object.defineProperty(o, "__proto__", { value: 5, writable: true, enumerable: true, configurable: true }); o.__proto__ = 7; return [o.__proto__, Object.getPrototypeOf(o) === Object.prototype];`,
      ),
    ).toEqual([7, true]);
  });
  it("冻结目标的 defineProperty setter 仍派发（writable 标志只述数据面）", () => {
    expect(
      v(`const o = {}; let g = 0; Object.defineProperty(o, "x", { get() { return 1; }, set(v) { g = v; }, configurable: true }); Object.freeze(o); o.x = 7; return g;`),
    ).toEqual({ ok: true, value: 7 });
  });
  it("冻结实例的类访问器 setter 仍派发（freeze 不禁 setter）", () => {
    expect(
      v(`let out = 0; class G { set x(v) { out = v; } } const g = new G(); Object.freeze(g); g.x = 7; return out;`),
    ).toEqual({ ok: true, value: 7 });
  });
  it("置 null 后再写对象：访问器已不在链上，写建自有 __proto__ 数据槽", () => {
    const pre = `class G {} const g = new G(); const p = { y: 7 }; g.__proto__ = null; g.__proto__ = p;`;
    expect(v(`${pre} return g.__proto__ === p;`)).toEqual({ ok: true, value: true });
    expect(v(`${pre} return g.y;`)).toEqual({ ok: true, value: undefined });
    expect(v(`${pre} return Object.getPrototypeOf(g) === p;`)).toEqual({ ok: true, value: false });
    expect(v(`${pre} return "toString" in g;`)).toEqual({ ok: true, value: false });
  });
  it("置 null 后写原始值 / 再写 null：同样落自有 __proto__ 槽", () => {
    const prePrim = `class G {} const g = new G(); g.__proto__ = null; g.__proto__ = 5;`;
    expect(v(`${prePrim} return g.__proto__;`)).toEqual({ ok: true, value: 5 });
    expect(v(`${prePrim} return Object.getPrototypeOf(g);`)).toEqual({ ok: true, value: null });
    expect(v(`${prePrim} return "toString" in g;`)).toEqual({ ok: true, value: false });
    const preNull = `class G {} const g = new G(); g.__proto__ = null; g.__proto__ = null;`;
    expect(v(`${preNull} return g.__proto__;`)).toEqual({ ok: true, value: null });
    expect(v(`${preNull} return Object.getPrototypeOf(g);`)).toEqual({ ok: true, value: null });
  });
  it("原型链不含 Object.prototype 时 __proto__ 写是普通自有槽", () => {
    const pre = `const p = Object.create(null); const o = Object.create(p); o.__proto__ = 5;`;
    expect(v(`${pre} return o.__proto__;`)).toEqual({ ok: true, value: 5 });
    expect(v(`${pre} return Object.getPrototypeOf(o) === p;`)).toEqual({ ok: true, value: true });
  });
  it("Error 子类构造器里写 null：沿换后的链读（getPrototypeOf / instanceof / message）", () => {
    expect(
      t(
        `class GraftErr extends RangeError { constructor() { super("m"); this.__proto__ = null; } } const e = new GraftErr(); return [Object.getPrototypeOf(e) === null, typeof e.message, e instanceof RangeError];`,
      ),
    ).toEqual([true, "string", false]);
  });
});

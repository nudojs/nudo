/**
 * 回归：TypedArray 原型回调族（forEach/map/filter/reduce/every/some/
 * find + 同族 findIndex/findLast/findLastIndex/reduceRight）。
 *
 * 此前 TA 实例是 $new 宿主兜底的空 brand（evalBuiltinInstanceMethod 与
 * BUILTIN_BRAND_METHODS 两层派发表皆无 TA 条目），HOF 调用落 $get →
 * undef → unknown：
 * - 非函数回调不抛（native GetCallback 先于任何迭代定抛 TypeError——
 * 零长度 TA 也抛，node 实测）；
 * - 回调闭包体静默不跑（副作用计数器折 wrong-exact 0、回调内 throw 被吞）；
 * - L2 gate 假阴（Array 孪生 [1].forEach(x) 已正确记 may TypeError）。
 *
 * 修复口径：TA brand 按抽象数组视图复用数组 HOF 机器（invokeArrMethod）——
 * 元素域 = TYPED_ARRAY_ELEMENT 的 prim（BigInt64/BigUint64 → bigint），
 * GetCallback 前置校验 + 代表元素回调执行（副作用/抛错传播）+ 返回面对齐
 * 数组 HOF 抽象数组口径（forEach→undefined、every/some→boolean、
 * filter/find→元素域∪undefined、reduce→回调累加域、map→元素域收敛回
 * 元素 prim——native ToNumber/ToBigInt 收敛，回调返回 string 不渗入）。
 */
import { describe, it, expect } from "vitest";
// 相对路径引 src 引擎面（不经 @nudojs/core 别名——本 worktree 的 vite8
// 别名解析会把裸包名落到 dist 旧产物，同 eval-non-callable.test.ts）。
import { checkSource } from "../check/check.ts";
import { type Abs, anyAbs, litValue } from "../abs.ts";
import { formatShape } from "../format/format.ts";
import "../exec/runtime/state.ts";
import { call, val, effects } from "./eval-helpers.ts";
import { l2Count } from "./nudo-constraints.ts";
import { absTypeForTsTypeText } from "../contract/ts-type-shape.ts";

function shape(src: string, args?: Abs[]) {
  return formatShape(call(src, "f", args).result);
}

/** 原生：GetCallback 非函数定抛 TypeError（try/catch 吸收） */
function expectCaught(src: string) {
  expect(val(src), `caught for: ${src}`).toEqual({ ok: true, value: "caught" });
}

/** 定抛 TypeError：无 try/catch 时 throws 面是 TypeError brand */
function expectTypeError(src: string) {
  const r = call(src);
  const name = r.throws?.shape?.k === "brand"
    ? (r.throws as { shape: { name: string } }).shape.name
    : r.throws?.shape?.k;
  expect(name, `throws for: ${src}`).toBe("TypeError");
}

function check(src: string) {
  return checkSource("/t/eval-ta-hofs.js", src);
}

describe("TA HOF 非函数回调定抛 TypeError（GetCallback 前置）", () => {
  it.each([
    ["forEach", `new Uint8Array([1]).forEach(1)`],
    ["map", `new Uint8Array([1]).map(1)`],
    ["filter", `new Uint8Array([1]).filter(1)`],
    ["reduce", `new Uint8Array([1]).reduce(1)`],
    ["every", `new Uint8Array([1]).every(1)`],
    ["some", `new Uint8Array([1]).some(1)`],
    ["find", `new Uint8Array([1]).find(1)`],
  ])("%s(1) → TypeError", (_name, expr) => {
    expectCaught(`export function f() { try { ${expr}; return "no-throw"; } catch (e) { return "caught"; } }`);
    expectTypeError(`export function f() { ${expr}; }`);
  });

  it("零长度 TA 也抛（GetCallback 先于迭代，node 实测）", () => {
    expectCaught(`export function f() { try { new Uint8Array(0).forEach(1); return "no-throw"; } catch (e) { return "caught"; } }`);
  });

  it("undefined / null 回调同抛（HOF 无 undefinedOk 豁免）", () => {
    expectCaught(`export function f() { try { new Uint8Array([1]).forEach(undefined); return "no-throw"; } catch (e) { return "caught"; } }`);
    expectCaught(`export function f() { try { new Uint8Array([1]).map(null); return "no-throw"; } catch (e) { return "caught"; } }`);
  });

  it("对象/数组回调同抛", () => {
    expectCaught(`export function f() { try { new Uint8Array([1]).filter({}); return "no-throw"; } catch (e) { return "caught"; } }`);
    expectCaught(`export function f() { try { new Uint8Array([1]).reduce([1]); return "no-throw"; } catch (e) { return "caught"; } }`);
  });

  it("BigInt 家族同口径（元素域 bigint）", () => {
    expectCaught(`export function f() { try { new BigInt64Array([1n]).map(1); return "no-throw"; } catch (e) { return "caught"; } }`);
    expectCaught(`export function f() { try { new BigUint64Array([1n]).forEach("s"); return "no-throw"; } catch (e) { return "caught"; } }`);
  });

  it("同族其余回调方法（findIndex/findLast/reduceRight）同抛", () => {
    expectCaught(`export function f() { try { new Uint8Array([1]).findIndex(1); return "no-throw"; } catch (e) { return "caught"; } }`);
    expectCaught(`export function f() { try { new Uint8Array([1]).findLast(1); return "no-throw"; } catch (e) { return "caught"; } }`);
    expectCaught(`export function f() { try { new Uint8Array([1]).reduceRight(1); return "no-throw"; } catch (e) { return "caught"; } }`);
  });
});

describe("TA HOF 回调闭包体执行（副作用/抛错传播）", () => {
  it("forEach 回调跑（报告 repro：计数器 wrong-exact 0 → 1）", () => {
    expect(val(`export function f() { let n = 0; new Uint8Array([1]).forEach(() => { n++; }); return n; }`))
      .toEqual({ ok: true, value: 1 });
  });

  it("map 回调跑（计数 + 值使用）", () => {
    expect(val(`export function f() { let n = 0; new Uint8Array([1]).map((x) => { n++; return x; }); return n; }`))
      .toEqual({ ok: true, value: 1 });
  });

  it("回调内外部对象写可见", () => {
    expect(val(`export function f() { const o = { n: 0 }; new Uint8Array([1]).forEach(() => { o.n = 1; }); return o.n; }`))
      .toEqual({ ok: true, value: 1 });
  });

  it("回调元素实参是元素域 number（+ 使用不 NaN 化）", () => {
    expect(shape(`export function f() { let s; new Uint8Array([1]).forEach((v) => { s = v + 1; }); return s; }`))
      .toBe("number");
  });

  it("回调内 throw 传播（TypeError 定抛面）", () => {
    expectCaught(`export function f() { try { new Uint8Array([1]).forEach(() => { throw new TypeError("boom"); }); return "no-throw"; } catch (e) { return "caught"; } }`);
    expectTypeError(`export function f() { new Uint8Array([1]).forEach(() => { throw new TypeError("boom"); }); }`);
  });

  it("回调内 throw 自定义 Error 同传播", () => {
    expectCaught(`export function f() { try { new Uint8Array([1]).map(() => { throw new Error("x"); }); return "no-throw"; } catch (e) { return "caught"; } }`);
  });

  it("every 短路后不再跑回调（谓词具体真值）", () => {
    expect(val(`export function f() { let n = 0; new Uint8Array([1]).some(() => { n++; return true; }); return n; }`))
      .toEqual({ ok: true, value: 1 });
  });
});

describe("TA HOF 返回面对齐数组 HOF 口径", () => {
  it("forEach → undefined", () => {
    expect(shape(`export function f() { return new Uint8Array([1]).forEach(() => {}); }`)).toBe("undefined");
  });

  it("map → 元素域 number（ToNumber 收敛，回调返回 string 不渗入）；Bug 100 已知计数 → 长度精确的 [number]", () => {
    expect(shape(`export function f() { return new Uint8Array([1]).map((x) => x + 1); }`)).toBe("[number]");
    expect(shape(`export function f() { return new Uint8Array([1]).map(() => "s"); }`)).toBe("[number]");
  });

  it("map → BigInt 家族元素域 [bigint]", () => {
    expect(shape(`export function f() { return new BigInt64Array([1n]).map((x) => x + 1n); }`)).toBe("[bigint]");
  });

  it("filter → 同族 TypedArray（原生返回新视图；元素域 number，长度不可判）", () => {
    expect(shape(`export function f() { return new Uint8Array([1]).filter((x) => x > 0); }`)).toBe("Uint8Array");
  });

  it("every/some → boolean（谓词真值不可判时诚实不精确；Bug 100 已知计数下具体谓词折精确布尔）", () => {
    expect(shape(`export function f() { return new Uint8Array([1]).every((x) => x > 0); }`)).toBe("boolean");
    expect(shape(`export function f() { return new Uint8Array([1]).some((x) => x > 0); }`)).toBe("boolean");
  });

  it("find → 元素域 ∪ undefined", () => {
    const s = shape(`export function f() { return new Uint8Array([1]).find((x) => x > 0); }`);
    expect(s).toContain("number");
    expect(s).toContain("undefined");
  });

  it("reduce（带初值）→ 回调累加域 number", () => {
    expect(shape(`export function f() { return new Uint8Array([1]).reduce((a, b) => a + b, 0); }`)).toBe("number");
  });

  it("reduce 无初值：已知计数非空 → 不记 may（Bug 100 长度精确化）；抽象长度 → may TypeError（空 TA 原生抛）", () => {
    // 长度 1 已知：原生单元素无初值不调回调不抛——不再记 may（旧口径长度
    // 未建模折 possibly-empty 假 may）
    expect(effects(`export function f() { new Uint8Array([1]).reduce((a, b) => a + b); }`)).not.toContain("TypeError");
    // 抽象长度（new Uint8Array(n)）：可能为空 → may TypeError（与数组口径一致）
    expect(effects(`export function f(n) { new Uint8Array(n).reduce((a, b) => a + b); }`)).toContain("TypeError");
    // 长度 0 已知：原生定抛（Reduce of empty array）——hard NudoThrow
    expect(val(`export function f() { try { new Uint8Array(0).reduce((a, b) => a + b); return "no-throw"; } catch (e) { return "caught:" + e.name; } }`))
      .toEqual({ ok: true, value: "caught:TypeError" });
  });
});

describe("L2 gate 面（any 回调记 may TypeError）", () => {
  it("forEach(x)/map(x) 抽象回调 → entry-may-throw", () => {
    const r = check(`
      export function fe(x) { return new Uint8Array([1]).forEach(x); }
      export function mp(x) { return new Uint8Array([1]).map(x); }
      export function fl(x) { return new Uint8Array([1]).filter(x); }
      export function rd(x) { return new Uint8Array([1]).reduce(x); }
      export function ev(x) { return new Uint8Array([1]).every(x); }
      export function sm(x) { return new Uint8Array([1]).some(x); }
      export function fd(x) { return new Uint8Array([1]).find(x); }
    `);
    for (const fn of ["fe", "mp", "fl", "rd", "ev", "sm", "fd"]) {
      expect(l2Count(r, fn), `${fn} L2 issue`).toBeGreaterThan(0);
      expect(
        r.issues.some((i) => i.code === "nudo:entry-may-throw" && i.fn === fn && i.message.includes("TypeError")),
        `${fn} message 含 TypeError`,
      ).toBe(true);
    }
  });

  it("运行时 any 回调效果含 TypeError", () => {
    expect(effects(`export function f(x) { return new Uint8Array([1]).forEach(x); }`)).toContain("TypeError");
    expect(effects(`export function f(x) { return new Uint8Array([1]).map(x); }`)).toContain("TypeError");
  });

  it("具体可调用回调 → gate 静默", () => {
    const r = check(`
      export function ok1() { new Uint8Array([1]).forEach(() => {}); }
      export function ok2() { return new Uint8Array([1]).map((x) => x + 1); }
    `);
    expect(l2Count(r)).toBe(0);
  });

  it("Array 孪生控制组不回退（[1].forEach(x) 仍报）", () => {
    const r = check(`export function af(x) { return [1].forEach(x); }`);
    expect(l2Count(r, "af")).toBeGreaterThan(0);
  });
});

describe("控制组与边界", () => {
  it("typeof ta.forEach === \"function\"（方法值读通道）", () => {
    expect(val(`export function f() { return typeof new Uint8Array([1]).forEach; }`))
      .toEqual({ ok: true, value: "function" });
  });

  it("\"forEach\" in ta → true", () => {
    expect(val(`export function f() { return "forEach" in new Uint8Array([1]); }`))
      .toEqual({ ok: true, value: true });
  });

  it("元素读保持诚实不精确（number ∪ undefined，报告控制行）", () => {
    const s = shape(`export function f() { return new Uint8Array(8)[0]; }`);
    expect(s).toContain("number");
    expect(s).toContain("undefined");
  });

  it("非回调 TA 方法不假抛（fill 结果按同族 TA 建模）", () => {
    expect(val(`export function f() { try { new Uint8Array(8).fill(1); return "no-throw"; } catch (e) { return "caught"; } }`))
      .toEqual({ ok: true, value: "no-throw" });
  });
});

describe("TA HOF 回调按已知长度逐下标执行（不再只跑一次）", () => {
  it.each([
    ["字面量源 5 元", 5, `new Uint8Array([1, 2, 3, 4, 5])`],
    ["字面量源 3 元", 3, `new Uint8Array([9, 8, 7])`],
    ["数字形态 4", 4, `new Int8Array(4)`],
    ["零长度", 0, `new Uint8Array(0)`],
  ])("%s → forEach 计数 %s", (_name, want, ctor) => {
    expect(val(`export function f() { let n = 0; ${ctor}.forEach(() => { n++; }); return n; }`))
      .toEqual({ ok: true, value: want });
  });

  it("map：计数 + 结果长度精确（长度 > 1）", () => {
    expect(val(`export function f() { let n = 0; const r = new Int8Array(5).map(() => { n++; return 7; }); return n + "," + r.length; }`))
      .toEqual({ ok: true, value: "5,5" });
  });

  it("filter：计数 + 谓词真值下结果长度（5 / 0）", () => {
    expect(val(`export function f() { let n = 0; const r = new Int8Array(5).filter(() => { n++; return true; }); return n + "," + r.length; }`))
      .toEqual({ ok: true, value: "5,5" });
    expect(val(`export function f() { const r = new Int8Array(5).filter(() => false); return r.length; }`))
      .toEqual({ ok: true, value: 0 });
  });

  it("reduce（带初值）：计数 = 长度", () => {
    expect(val(`export function f() { let n = 0; new Uint8Array([1, 2, 3, 4]).reduce((a, b) => { n++; return a + b; }, 0); return n; }`))
      .toEqual({ ok: true, value: 4 });
  });

  it("every/some：具体谓词全程求值（计数 5）+ 精确布尔", () => {
    expect(val(`export function f() { let n = 0; const r = new Uint8Array([1, 2, 3, 4, 5]).every(() => { n++; return true; }); return n + "," + r; }`))
      .toEqual({ ok: true, value: "5,true" });
    expect(val(`export function f() { let n = 0; const r = new Uint8Array([1, 2, 3, 4, 5]).some(() => { n++; return false; }); return n + "," + r; }`))
      .toEqual({ ok: true, value: "5,false" });
  });

  it("BigInt 家族（BigUint64Array）计数同口径", () => {
    expect(val(`export function f() { let n = 0; new BigUint64Array(3).forEach(() => { n++; }); return n; }`))
      .toEqual({ ok: true, value: 3 });
  });

  it("回调索引实参逐位（i 求和 = 0+1+2+3+4）", () => {
    expect(val(`export function f() { let s = 0; new Uint8Array(5).forEach((_v, i) => { s += i; }); return s; }`))
      .toEqual({ ok: true, value: 10 });
  });

  it("抽象长度（n 形参）→ arr 视图单代表：回调一次（旧口径不变）", () => {
    expect(val(`export function f(n) { let c = 0; new Uint8Array(n).forEach(() => { c++; }); return c; }`, [anyAbs]))
      .toEqual({ ok: true, value: 1 });
  });

  it("超展开上限（> MAX_CONCRETE_LOOP_ITERS）→ 回落单代表（预算内不物化）", () => {
    const r = call(`export function f() { let c = 0; new Uint8Array(2000).forEach(() => { c++; }); return c; }`);
    expect(litValue(r.result)).toEqual({ ok: true, value: 1 });
  });

  it("控制组：数组/Set HOF 长度口径不回归（各 5）", () => {
    expect(val(`export function f() { let n = 0; [1, 2, 3, 4, 5].forEach(() => { n++; }); return n; }`))
      .toEqual({ ok: true, value: 5 });
    expect(val(`export function f() { let n = 0; new Set([1, 2, 3, 4, 5]).forEach(() => { n++; }); return n; }`))
      .toEqual({ ok: true, value: 5 });
  });
});

/**
 * BUG-128：%TypedArray%.from(items, mapFn, thisArg) 第三实参被丢弃——
 * applyCallbackValue 未传 thisVal ⇒ 回调 this 恒 undefined ⇒ 合法
 * `this.k` 读被记必抛 TypeError（Array.from 同款已正确）。修复：透传
 * args[2]（12 个 TA 家族共用本路径）。
 */
describe("%TypedArray%.from thisArg（BUG-128）", () => {
  it("Uint8Array / Int8Array / Uint16Array.from 回调读 this.k", () => {
    for (const fam of ["Uint8Array", "Int8Array", "Uint16Array"]) {
      expect(
        val(
          `export function f() { let n = 0; ${fam}.from([1, 2], function () { n += this.k; return 0; }, { k: 3 }); return n; }`,
        ),
        fam,
      ).toEqual({ ok: true, value: 6 });
    }
  });

  it("对照：无 thisArg / Array.from 同形不变", () => {
    expect(
      val(
        `export function f() { let n = 0; Uint8Array.from([1, 2], function () { n += 1; return 0; }); return n; }`,
      ),
    ).toEqual({ ok: true, value: 2 });
    expect(
      val(
        `export function f() { let n = 0; Array.from([1, 2], function () { n += this.k; return 0; }, { k: 3 }); return n; }`,
      ),
    ).toEqual({ ok: true, value: 6 });
  });
});

/**
 * 原生对账（node v26）：TypedArray.from / .of 的结果 length 与元素值
 * 在源长度已知时精确落地；抽象 / iterable 源保持长度未知（sound）。
 */
describe("%TypedArray%.from / .of 结果长度与元素值精度（native oracle）", () => {
  it("tuple + mapper + thisArg：length 与副作用同帧精确（native [2, 6]）", () => {
    expect(
      shape(
        `export function f() { let n = 0; const r = Uint8Array.from([1, 2], function () { n += this.k; return 0; }, { k: 3 }); return [r.length, n]; }`,
      ),
    ).toBe("[2, 6]");
  });

  it("元素按家族转换后入槽（native [1, 0] / [1, 2, 44]）", () => {
    expect(
      val(`export function f() { return [...Uint8Array.from([1, 256], (x) => x)].join(","); }`),
    ).toEqual({ ok: true, value: "1,0" });
    expect(
      val(`export function f() { return [...Uint8Array.of(1, 2, 300)].join(","); }`),
    ).toEqual({ ok: true, value: "1,2,44" });
    expect(val(`export function f() { return Uint8Array.of(1, 2).length; }`)).toEqual({
      ok: true,
      value: 2,
    });
  });

  it("字符串 / Set / 闭 array-like 源：length 已知时精确（native 2 / 2 / 2）", () => {
    expect(
      shape(
        `export function f() { return [Uint8Array.from("ab").length, Uint8Array.from(new Set([1, 2])).length, Uint8Array.from({ length: 2, 0: 1, 1: 2 }).length]; }`,
      ),
    ).toBe("[2, 2, 2]");
    expect(
      val(`export function f() { return Uint8Array.from({ length: 2 }).at(0); }`),
    ).toEqual({ ok: true, value: 0 });
  });

  it("抽象 / 声明 Iterable 源不折确定长度（保持 unknown，sound）", () => {
    const xs = absTypeForTsTypeText("Iterable<number>")!;
    expect(shape(`export function f(xs) { return Uint8Array.from(xs).length; }`, [xs])).toBe(
      "unknown",
    );
    expect(
      shape(`export function f(xs) { return Uint8Array.from(xs, (x) => x).length; }`, [anyAbs]),
    ).toBe("unknown");
  });
});

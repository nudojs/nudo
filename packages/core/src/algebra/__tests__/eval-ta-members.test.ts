/**
 * 回归：TypedArray/ArrayBuffer 成员面四案。
 *
 * - %TypedArray%.from(items, mapFn) —— mapFn GetMethod 前置校验
 * 此前完全缺失（args[1] 被忽略）：非函数 mapFn 不抛（native 先于任何
 * 元素映射定抛 TypeError）、L2 假阴（Array.from 孪生已正确记 may）。
 * 修复口径：validateCallableArg({undefinedOk}) 对齐 Array.from + 字面量
 * 元素（tuple items）的 mapper 逐元素执行（副作用/抛错传播）。
 * - %TypedArray%.prototype.set(source, offset) —— 原生三段校验
 * （offset ToIndex / source ToObject / offset+srcLen>targetLen）此前全缺：
 * 定抛臂一律 no-throw、L2 假阴。修复口径：enforceToIndex + nullish 源
 * TypeError + length 槽折叠的越界档；new <TA>(n) 数字长度入槽
 * （enumerable:false，对齐原生不可枚举数据属性）。
 * - ArrayBuffer.prototype.resize —— 此前无派发：非 resizable 不抛
 * TypeError、超 max 不抛 RangeError、resize 是 no-op（byteLength 保持
 * 构造值的 wrong-exact）。修复口径：resizable/ToIndex/超 max 三档 +
 * 成功臂 byteLength 槽原地更新（$set 引用语义惯例）。
 */
import { describe, it, expect } from "vitest";
// 相对路径引 src 引擎面（不经 @nudojs/core 别名——本 worktree 的 vite8
// 别名解析会把裸包名落到 dist 旧产物，同 eval-ta-hofs.test.ts）。
import { checkSource } from "../check/check.ts";
import { call, val, effects } from "./eval-helpers.ts";
import { l2Count } from "./nudo-constraints.ts";

/** 原生：定抛（try/catch 吸收后返回 "caught"） */
function expectCaught(src: string) {
  expect(val(src), `caught for: ${src}`).toEqual({ ok: true, value: "caught" });
}

/** 定抛：无 try/catch 时 throws 面是相应 Error brand */
function expectThrows(src: string, name: string) {
  const r = call(src);
  const got = r.throws?.shape?.k === "brand"
    ? (r.throws as { shape: { name: string } }).shape.name
    : r.throws?.shape?.k;
  expect(got, `throws ${name} for: ${src}`).toBe(name);
}

function check(src: string) {
  return checkSource("/t/eval-ta-members.js", src);
}

// ---------------------------------------------------------------------------
// %TypedArray%.from(items, mapFn) mapFn IsCallable 前置校验
// ---------------------------------------------------------------------------

describe("TA from 非函数 mapFn 定抛 TypeError（GetMethod 前置）", () => {
  it.each([
    ["number", `Uint8Array.from([1], 1)`],
    ["null", `Uint8Array.from([1], null)`],
    ["string", `Uint8Array.from([1], "f")`],
    ["对象", `Uint8Array.from([1], {})`],
    ["数组", `Uint8Array.from([1], [1])`],
    ["布尔", `Uint8Array.from([1], true)`],
  ])("mapFn=%s → TypeError", (_name, expr) => {
    expectCaught(`export function f() { try { ${expr}; return "no-throw"; } catch (e) { return "caught"; } }`);
    expectThrows(`export function f() { ${expr}; }`, "TypeError");
  });

  it("BigInt 家族同口径", () => {
    expectCaught(`export function f() { try { BigInt64Array.from([1n], 1); return "no-throw"; } catch (e) { return "caught"; } }`);
    expectCaught(`export function f() { try { BigUint64Array.from(["1"], null); return "no-throw"; } catch (e) { return "caught"; } }`);
  });

  it("合法/缺省 mapFn 控制组（no-throw）", () => {
    expect(val(`export function f() { try { Uint8Array.from([1], x => x); return "no-throw"; } catch (e) { return "caught"; } }`))
      .toEqual({ ok: true, value: "no-throw" });
    expect(val(`export function f() { try { Uint8Array.from([1]); return "no-throw"; } catch (e) { return "caught"; } }`))
      .toEqual({ ok: true, value: "no-throw" });
    // 严格 undefined ≡ 无 mapper（原生 from([1],undefined).length === 1）
    expect(val(`export function f() { try { Uint8Array.from([1], undefined); return "no-throw"; } catch (e) { return "caught"; } }`))
      .toEqual({ ok: true, value: "no-throw" });
  });

  it("items 接收者面不回退（Bug 27 回归控制）", () => {
    expectCaught(`export function f() { try { Uint8Array.from(null); return "no-throw"; } catch (e) { return "caught"; } }`);
    expect(val(`export function f() { try { Uint8Array.from(Symbol()); return "no-throw"; } catch (e) { return "caught"; } }`))
      .toEqual({ ok: true, value: "no-throw" });
  });

  it("Array.from 孪生控制组（既有口径不回退）", () => {
    expectCaught(`export function f() { try { Array.from([1], 1); return "no-throw"; } catch (e) { return "caught"; } }`);
    expectCaught(`export function f() { try { Array.from([1], null); return "no-throw"; } catch (e) { return "caught"; } }`);
  });
});

describe("TA from 合法 mapper 逐元素执行（副作用/抛错传播）", () => {
  it("副作用计数器落地（tuple items 逐元素）", () => {
    expect(val(`export function f() { let n = 0; Uint8Array.from([1, 2, 3], x => { n += 1; return x; }); return n; }`))
      .toEqual({ ok: true, value: 3 });
  });

  it("mapper 体内抛错传播（definite RangeError）", () => {
    expectCaught(`export function f() { try { Uint8Array.from([1], () => { throw new RangeError("x"); }); return "no-throw"; } catch (e) { return "caught"; } }`);
    expectThrows(`export function f() { Uint8Array.from([1], () => { throw new RangeError("x"); }); }`, "RangeError");
  });
});

describe("L2 gate 面（any mapFn 记 may TypeError）", () => {
  it("Uint8Array.from([1], x) 记 may TypeError", () => {
    const src = `export function f(x) { return Uint8Array.from([1], x); }`;
    expect(l2Count(check(src))).toBeGreaterThan(0);
    expect(effects(src)).toContain("TypeError");
  });

  it("Array.from([1], x) 孪生已记（控制组不回退）", () => {
    const src = `export function f(x) { return Array.from([1], x); }`;
    expect(l2Count(check(src))).toBeGreaterThan(0);
    expect(effects(src)).toContain("TypeError");
  });
});

describe("TA instance BYTES_PER_ELEMENT value read", () => {
  it.each([
    ["Uint8Array", 1],
    ["Int16Array", 2],
    ["Uint32Array", 4],
    ["Float64Array", 8],
    ["BigInt64Array", 8],
  ])("%s instance BYTES_PER_ELEMENT is exact %d and typeof number", (name, bpe) => {
    expect(val(`export function f() { return new ${name}(1).BYTES_PER_ELEMENT; }`)).toEqual({ ok: true, value: bpe });
    expect(val(`export function f() { return typeof new ${name}(1).BYTES_PER_ELEMENT; }`)).toEqual({ ok: true, value: "number" });
  });
});

// ---------------------------------------------------------------------------
// %TypedArray%.prototype.set(source, offset)
// ---------------------------------------------------------------------------

describe("TA set offset ToIndex（负/越界定抛 RangeError）", () => {
  it.each([
    ["offset 超界", `new Uint8Array(8).set([1], 100)`],
    ["offset 负", `new Uint8Array(8).set([1], -1)`],
    ["offset Infinity", `new Uint8Array(8).set([1], Infinity)`],
    // 注：9 元素字面量超 TUPLE_LITERAL_CAP(8) 降 arr——长度不可判，
    // 引擎保守 may（见下方「widened 源」控制组），此处用可折叠短源
    ["源超长（缺省 offset）", `new Uint8Array(2).set([1, 2, 3])`],
    ["字符串源超长", `new Uint8Array(3).set("abcd")`],
    ["TA 源超长", `new Uint8Array(8).set(new Uint8Array(9))`],
    ["array-like 源超长", `new Uint8Array(2).set({ length: 3 })`],
    ["offset+源 越界", `new Uint8Array(8).set([1, 2, 3], 6)`],
  ])("%s → RangeError", (_name, expr) => {
    expectCaught(`export function f() { try { ${expr}; return "no-throw"; } catch (e) { return "caught"; } }`);
    expectThrows(`export function f() { ${expr}; }`, "RangeError");
  });

  it("widened 源（>8 元素字面量降 arr）：长度不可判 → 保守 may 不误报定抛", () => {
    // 原生定抛 RangeError；引擎 arr 源长度未知 → may 档（值面 no-throw
    // 是既定 widened-literal 不精确口径，gate 面记 may RangeError）
    const src = `export function f(x) { return new Uint8Array(8).set([1, 2, 3, 4, 5, 6, 7, 8, 9]); }`;
    expect(val(`export function f() { try { new Uint8Array(8).set([1, 2, 3, 4, 5, 6, 7, 8, 9]); return "no-throw"; } catch (e) { return "caught"; } }`))
      .toEqual({ ok: true, value: "no-throw" });
    expect(effects(src)).toContain("RangeError");
  });

  it("offset symbol/bigint → TypeError（ToNumber 定抛）", () => {
    expectCaught(`export function f() { try { new Uint8Array(8).set([1], Symbol()); return "no-throw"; } catch (e) { return "caught"; } }`);
    expectThrows(`export function f() { new Uint8Array(8).set([1], Symbol()); }`, "TypeError");
    expectCaught(`export function f() { try { new Uint8Array(8).set([1], 1n); return "no-throw"; } catch (e) { return "caught"; } }`);
  });
});

describe("TA set source ToObject（nullish 定抛 TypeError）", () => {
  it.each([
    ["null 源", `new Uint8Array(8).set(null)`],
    ["undefined 源", `new Uint8Array(8).set(undefined)`],
    ["缺省源", `new Uint8Array(8).set()`],
  ])("%s → TypeError", (_name, expr) => {
    expectCaught(`export function f() { try { ${expr}; return "no-throw"; } catch (e) { return "caught"; } }`);
    expectThrows(`export function f() { ${expr}; }`, "TypeError");
  });

  it("控制组：装箱/无长度源 no-throw + 返回 undefined", () => {
    expect(val(`export function f() { try { return new Uint8Array(8).set(1); } catch (e) { return "caught"; } }`))
      .toEqual({ ok: true, value: undefined });
    expect(val(`export function f() { try { new Uint8Array(8).set(Symbol()); return "no-throw"; } catch (e) { return "caught"; } }`))
      .toEqual({ ok: true, value: "no-throw" });
    expect(val(`export function f() { try { new Uint8Array(3).set("abc"); return "no-throw"; } catch (e) { return "caught"; } }`))
      .toEqual({ ok: true, value: "no-throw" });
    expect(val(`export function f() { try { new Uint8Array(8).set([1], 0); return "no-throw"; } catch (e) { return "caught"; } }`))
      .toEqual({ ok: true, value: "no-throw" });
    expect(val(`export function f() { try { new Uint8Array(8).set([1, 2, 3], 5); return "no-throw"; } catch (e) { return "caught"; } }`))
      .toEqual({ ok: true, value: "no-throw" });
  });

  it("BigInt 家族 set 同口径", () => {
    expectCaught(`export function f() { try { new BigInt64Array(2).set([1n, 2n, 3n]); return "no-throw"; } catch (e) { return "caught"; } }`);
    expectCaught(`export function f() { try { new BigUint64Array(2).set(null); return "no-throw"; } catch (e) { return "caught"; } }`);
  });
});

describe("new <TA>(n) 数字 length 入槽", () => {
  it("length 精确折叠（原生不可枚举自有数据属性）", () => {
    expect(val(`export function f() { return new Uint8Array(8).length; }`))
      .toEqual({ ok: true, value: 8 });
    expect(val(`export function f() { return new Float64Array(2).length; }`))
      .toEqual({ ok: true, value: 2 });
    // ToIndex 截断：2.5 → 2（原生同）
    expect(val(`export function f() { return new Uint8Array(2.5).length; }`))
      .toEqual({ ok: true, value: 2 });
    expect(val(`export function f() { return new Uint8Array("4").length; }`))
      .toEqual({ ok: true, value: 4 });
  });

  it("length 不入枚举视图；下标键入枚举视图（Bug 125）", () => {
    // Object.keys(ta) = 下标键 "0".."n-1"（整数索引异质属性——自有可枚举，
    // 修复口径）；length 槽 enumerable:false 不在键集（原生 length
    // 是 %TypedArray%.prototype 访问器非自有键）
    const r = call(`export function f() { return Object.keys(new Uint8Array(8)); }`);
    expect(r.result.shape.k).toBe("tuple");
    expect((r.result.shape as { elements: { term?: { op: string; value: unknown } }[] }).elements.map((e) => e.term?.value))
      .toEqual(["0", "1", "2", "3", "4", "5", "6", "7"]);
    expect(val(`export function f() { const ks = []; for (const k in new Uint8Array(8)) { ks.push(k); } return ks.length; }`))
      .toEqual({ ok: true, value: 8 });
  });
});

describe("L2 gate 面（any offset/source 记 may）", () => {
  it("set([1], x) 记 may RangeError", () => {
    const src = `export function f(x) { return new Uint8Array(8).set([1], x); }`;
    expect(l2Count(check(src))).toBeGreaterThan(0);
    expect(effects(src)).toContain("RangeError");
  });

  it("set(x) 记 may TypeError（ToObject）", () => {
    const src = `export function f(x) { return new Uint8Array(8).set(x); }`;
    expect(effects(src)).toContain("TypeError");
  });
});

// ---------------------------------------------------------------------------
// ArrayBuffer.prototype.resize
// ---------------------------------------------------------------------------

describe("resize 非 resizable 缓冲定抛 TypeError", () => {
  it.each([
    ["无 options", `new ArrayBuffer(8).resize(4)`],
    ["maxByteLength 缺省 undefined", `new ArrayBuffer(8, { maxByteLength: undefined }).resize(4)`],
    ["newLength symbol（resizable 检查先行）", `new ArrayBuffer(8).resize(Symbol())`],
  ])("%s → TypeError", (_name, expr) => {
    expectCaught(`export function f() { try { ${expr}; return "no-throw"; } catch (e) { return "caught"; } }`);
    expectThrows(`export function f() { ${expr}; }`, "TypeError");
  });
});

describe("resize newLength 校验（ToIndex / 超 max → RangeError）", () => {
  it.each([
    ["超 max", `new ArrayBuffer(8, { maxByteLength: 16 }).resize(17)`],
    ["负", `new ArrayBuffer(8, { maxByteLength: 16 }).resize(-1)`],
    ["Infinity", `new ArrayBuffer(8, { maxByteLength: 16 }).resize(Infinity)`],
  ])("%s → RangeError", (_name, expr) => {
    expectCaught(`export function f() { try { ${expr}; return "no-throw"; } catch (e) { return "caught"; } }`);
    expectThrows(`export function f() { ${expr}; }`, "RangeError");
  });

  it("resizable 缓冲 + symbol newLength → TypeError（ToNumber 定抛，node 实测）", () => {
    expectCaught(`export function f() { try { new ArrayBuffer(8, { maxByteLength: 16 }).resize(Symbol()); return "no-throw"; } catch (e) { return "caught"; } }`);
    expectThrows(`export function f() { new ArrayBuffer(8, { maxByteLength: 16 }).resize(Symbol()); }`, "TypeError");
  });

  it("构造期校验不回退（既有 Bug 15/41 控制组）", () => {
    expectCaught(`export function f() { try { new ArrayBuffer(8, { maxByteLength: 2 }); return "no-throw"; } catch (e) { return "caught"; } }`);
    expectCaught(`export function f() { try { new ArrayBuffer(-1); return "no-throw"; } catch (e) { return "caught"; } }`);
  });
});

describe("合法 resize 更新 byteLength（字面量折叠）+ 返回 undefined", () => {
  it("b.resize(4); b.byteLength → 4（不再保持构造值 8）", () => {
    expect(val(`export function f() { const b = new ArrayBuffer(8, { maxByteLength: 16 }); b.resize(4); return b.byteLength; }`))
      .toEqual({ ok: true, value: 4 });
  });

  it("缩到 max 边界值 / 缺省 newLength → 0", () => {
    expect(val(`export function f() { const b = new ArrayBuffer(8, { maxByteLength: 16 }); b.resize(16); return b.byteLength; }`))
      .toEqual({ ok: true, value: 16 });
    expect(val(`export function f() { const b = new ArrayBuffer(8, { maxByteLength: 16 }); b.resize(); return b.byteLength; }`))
      .toEqual({ ok: true, value: 0 });
  });

  it("连续 resize 取末值；构造时 byteLength 不受影响", () => {
    expect(val(`export function f() { const b = new ArrayBuffer(8, { maxByteLength: 16 }); b.resize(4); b.resize(9); return b.byteLength; }`))
      .toEqual({ ok: true, value: 9 });
    expect(val(`export function f() { return new ArrayBuffer(8).byteLength; }`))
      .toEqual({ ok: true, value: 8 });
  });

  it("resize 恒返 undefined", () => {
    expect(val(`export function f() { const b = new ArrayBuffer(8, { maxByteLength: 16 }); return b.resize(4); }`))
      .toEqual({ ok: true, value: undefined });
  });

  it("槽面控制组：resizable/maxByteLength 不回退", () => {
    expect(val(`export function f() { return new ArrayBuffer(8).resizable; }`))
      .toEqual({ ok: true, value: false });
    expect(val(`export function f() { return new ArrayBuffer(8, { maxByteLength: 16 }).maxByteLength; }`))
      .toEqual({ ok: true, value: 16 });
  });
});

describe("L2 gate 面", () => {
  it("非 resizable + any newLength → 定抛 TypeError 进 L2", () => {
    const src = `export function f(x) { const b = new ArrayBuffer(8); return b.resize(x); }`;
    expect(l2Count(check(src))).toBeGreaterThan(0);
    expectThrows(`export function f(x) { const b = new ArrayBuffer(8); b.resize(x); }`, "TypeError");
  });

  it("resizable + any newLength → may RangeError（不误记 TypeError）", () => {
    const src = `export function f(x) { const b = new ArrayBuffer(8, { maxByteLength: 16 }); return b.resize(x); }`;
    expect(effects(src)).toContain("RangeError");
    expect(effects(src)).not.toContain("TypeError");
  });

  it("options 抽象（undecidable）→ may TypeError + may RangeError", () => {
    const src = `export function f(o) { const b = new ArrayBuffer(8, o); return b.resize(4); }`;
    expect(effects(src)).toContain("TypeError");
    expect(effects(src)).toContain("RangeError");
  });
});

/**
 * BUG-129：TypedArray 实例的 `.buffer` / `.byteLength` / `.byteOffset`
 * 访问器未建模（presence 表有名字、值读折 unknown）⇒ `.buffer` 重建视图
 * 落 length 形态，被 ToIndex 记假 `RangeError | TypeError`，且元素值丢失。
 * 修复：byteLength = length × BYTES_PER_ELEMENT、byteOffset 构造期入槽、
 * .buffer 产 ArrayBuffer brand（byteLength + 源 TA 引用，元素对齐时保留值）。
 */
describe("TypedArray binary accessors（BUG-129）", () => {
  it("byteLength / byteOffset 精确", () => {
    expect(val(`export function f() { const a = new Uint8Array([1, 2]); return a.byteLength; }`)).toEqual({
      ok: true,
      value: 2,
    });
    expect(val(`export function f() { const a = new Uint8Array([1, 2]); return a.byteOffset; }`)).toEqual({
      ok: true,
      value: 0,
    });
    expect(
      val(`export function f() { const a = new Uint16Array([1, 2, 3]); return a.byteLength; }`),
    ).toEqual({ ok: true, value: 6 });
  });

  it("a.buffer 重建视图保留长度 / 元素值、不记假 RangeError", () => {
    expect(
      val(
        `export function f() { const a = new Uint8Array([1, 2]); const b = new Uint8Array(a.buffer); return [b.length, b[0]].join(","); }`,
      ),
    ).toEqual({ ok: true, value: "2,1" });
    expect(
      val(
        `export function f() { const a = new Uint8Array([1, 2, 3]); const b = new Uint8Array(a.buffer, 1, 2); return [b.length, b[0], b[1]].join(","); }`,
      ),
    ).toEqual({ ok: true, value: "2,2,3" });
  });

  it("视图的 .byteOffset / .byteLength 与底层 .buffer.byteLength 不混同", () => {
    expect(
      val(
        `export function f() { const b = new ArrayBuffer(4); const a = new Uint8Array(b, 1, 2); return [a.byteOffset, a.byteLength, a.buffer.byteLength].join(","); }`,
      ),
    ).toEqual({ ok: true, value: "1,2,4" });
  });

  it("对照：ArrayBuffer 直接构造不变", () => {
    expect(
      val(
        `export function f() { const b = new ArrayBuffer(2); const v = new Uint8Array(b); return v.length; }`,
      ),
    ).toEqual({ ok: true, value: 2 });
  });

  it("超大缓冲区重建视图：只拷实际存在的数字槽（不按 byteLength 逐下标）", () => {
    // 修复前按 foldLen（= 缓冲区 byteLength，可达 2^53-1）逐下标取源槽 ——
    // 2e9 长度的视图重建把分析拖死。修复后上界 = 源实际槽数。
    expect(
      val(
        `export function f() { const a = new Uint8Array(2e9); const b = new Uint8Array(a.buffer); return b.length; }`,
      ),
    ).toEqual({ ok: true, value: 2000000000 });
    // 对照：小缓冲区的元素拷贝仍逐位保留
    expect(
      val(
        `export function f() { const a = new Uint8Array([7, 8]); const b = new Uint8Array(a.buffer); return [b.length, b[0], b[1]].join(","); }`,
      ),
    ).toEqual({ ok: true, value: "2,7,8" });
  });
});

/**
 * %TypedArray%.prototype 的非回调方法此前没有调用派发（invokeTypedArrayCallback
 * 只认回调族）⇒ 结果折 unknown ⇒ `[...ta.slice(1)]` / `for (const x of
 * ta.subarray(1))` 的迭代性不可证 ⇒ 假 nudo:entry-may-throw TypeError（合法
 * 代码 exit 1）、join/indexOf/at 发 nudo:unknown-inference。修法：非回调方法
 * 按原生结果面建模——同族 TA（slice/subarray/reverse/fill/copyWithin/sort/
 * toReversed/toSorted/with，filter 同族）、prim（join/indexOf/at/includes/
 * toString）、迭代器（keys/values/entries），复用数组方法机器。
 */
describe("TypedArray non-callback prototype methods", () => {
  it("spread / for-of over same-family results: total and element-exact", () => {
    expect(val(`export function f() { try { new Uint8Array([1, 2, 3]).slice(1); return "no-throw"; } catch (e) { return "caught"; } }`))
      .toEqual({ ok: true, value: "no-throw" });
    expect(val(`export function f() { return [...new Uint8Array([1, 2, 3]).slice(1)].join(","); }`))
      .toEqual({ ok: true, value: "2,3" });
    expect(val(`export function f() { return [...new Uint8Array([1, 2, 3]).subarray(1)].join(","); }`))
      .toEqual({ ok: true, value: "2,3" });
    expect(val(`export function f() { return [...new Uint8Array([1, 2]).reverse()].join(","); }`))
      .toEqual({ ok: true, value: "2,1" });
    expect(val(`export function f() { return [...new Uint8Array([1, 2]).toReversed()].join(","); }`))
      .toEqual({ ok: true, value: "2,1" });
    expect(val(`export function f() { return [...new Uint8Array([1, 2, 3]).copyWithin(0, 1)].join(","); }`))
      .toEqual({ ok: true, value: "2,3,3" });
    // filter 的结果个数由谓词逐元素决定（引擎不折叠计数）：消费面是元素域
    // number（spread → number[]），不得折成 unknown / 触发假解析。
    {
      const spreadFilter = call(`export function f() { return [...new Uint8Array([1, 2, 3]).filter((x) => x > 1)]; }`);
      expect(spreadFilter.result.shape.k).toBe("arr");
      expect((spreadFilter.result.shape as { element?: { shape?: { type?: string } } }).element?.shape?.type)
        .toBe("number");
      expect(l2Count(check(`export function f() { let n = 0; for (const x of new Uint8Array([1, 2, 3]).filter((x) => x > 1)) n += x; return n; }`)))
        .toBe(0);
    }
    expect(val(`export function f() { return [...new Uint8Array(2).fill(7)].length; }`))
      .toEqual({ ok: true, value: 2 });
    expect(val(`export function f() { return [...new Uint8Array([1, 2]).slice(0)].length; }`))
      .toEqual({ ok: true, value: 2 });
    expect(val(`export function f() { return Array.from(new Uint8Array([1, 2]).slice(1)).length; }`))
      .toEqual({ ok: true, value: 1 });
    expect(val(`export function f() { let n = 0; for (const x of new Uint8Array([1, 2]).slice(1)) n += x; return n; }`))
      .toEqual({ ok: true, value: 2 });
  });

  it("prim and iterator results match the host", () => {
    expect(val(`export function f() { return new Uint8Array([1, 2]).join("-"); }`))
      .toEqual({ ok: true, value: "1-2" });
    expect(val(`export function f() { return new Uint8Array([1, 2]).indexOf(2); }`))
      .toEqual({ ok: true, value: 1 });
    expect(val(`export function f() { return new Uint8Array([1, 2]).at(-1); }`))
      .toEqual({ ok: true, value: 2 });
    expect(val(`export function f() { return new Uint8Array([1, 2]).includes(2); }`))
      .toEqual({ ok: true, value: true });
    expect(val(`export function f() { return new Uint8Array([1, 2]).toString(); }`))
      .toEqual({ ok: true, value: "1,2" });
    expect(val(`export function f() { return new BigInt64Array([1n, 2n]).join("-"); }`))
      .toEqual({ ok: true, value: "1-2" });
    expect(val(`export function f() { let n = 0; for (const x of new Uint8Array([5, 6]).values()) n += x; return n; }`))
      .toEqual({ ok: true, value: 11 });
    expect(val(`export function f() { let n = 0; for (const i of new Uint8Array([5, 6]).keys()) n += i; return n; }`))
      .toEqual({ ok: true, value: 1 });
    expect(val(`export function f() { let n = 0; for (const [i, x] of new Uint8Array([5, 6]).entries()) n += i + x; return n; }`))
      .toEqual({ ok: true, value: 12 });
  });

  it("default sort is numeric (not the array lexicographic order)", () => {
    expect(val(`export function f() { return [...new Uint8Array([10, 2]).sort()].join(","); }`))
      .toEqual({ ok: true, value: "2,10" });
    expect(val(`export function f() { return [...new Uint8Array([10, 2]).toSorted()].join(","); }`))
      .toEqual({ ok: true, value: "2,10" });
    expect(val(`export function f() { return [...new Uint8Array([10, 2]).sort((a, b) => b - a)].join(","); }`))
      .toEqual({ ok: true, value: "10,2" });
  });

  it("filter and other same-family results keep the TypedArray brand", () => {
    for (const [method, expr] of [
      ["filter", "new Uint8Array([1, 2]).filter((x) => x > 1)"],
      ["slice", "new Uint8Array([1, 2]).slice(1)"],
      ["subarray", "new Uint8Array([1, 2]).subarray(1)"],
      ["reverse", "new Uint8Array([1, 2]).reverse()"],
      ["copyWithin", "new Uint8Array([1, 2]).copyWithin(0, 1)"],
      ["toReversed", "new Uint8Array([1, 2]).toReversed()"],
      ["with", "new Uint8Array([1, 2]).with(0, 3)"],
    ] as const) {
      const r = call(`export function f() { return ${expr}; }`);
      expect(r.result.shape.k, method).toBe("brand");
      expect((r.result.shape as { name?: string }).name, method).toBe("Uint8Array");
    }
  });

  it("in-place mutators write back sound element slots (no stale exact)", () => {
    expect(val(`export function f() { const a = new Uint8Array([1, 2]); a.reverse(); return a[0]; }`))
      .toEqual({ ok: true, value: 2 });
    // 300 经 Uint8 元素转换是 44：不得折 300，也不得保留旧值 1
    expect(val(`export function f() { const a = new Uint8Array([1, 2]); a.fill(300); return a[0]; }`))
      .toEqual({ ok: false });
  });

  it("invalid usage still throws (controls)", () => {
    expectThrows(`export function f() { new Uint8Array([1, 2]).with(5, 0); }`, "RangeError");
    expect(effects(`export function f(a) { return new Uint8Array([1, 2]).filter(a); }`))
      .toContain("TypeError");
    expect(effects(`export function f(a) { return new Uint8Array([1, 2]).map(a); }`))
      .toContain("TypeError");
    expect(effects(`export function f(a) { return new Uint8Array([1, 2]).slice(a); }`))
      .toContain("TypeError");
  });
});

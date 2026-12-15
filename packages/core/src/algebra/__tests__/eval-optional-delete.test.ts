/**
 * 回归：`delete o?.a` 的成员真删。emitStmtWritebackRebinds 的 delete
 * 臂原本只匹配 MemberExpression——OptionalMemberExpression 的表达式值
 * （$delRes）对但从未写回容器，`"a" in o` 之后仍真。修复：optional 链按
 * 普通 member 层取路径，写回经 nullish 守卫 fork——守卫真（链短路）保根
 * 原值，假（链走通）从 $removeNullish 收窄后的守卫基删键写回。
 *
 * node 实测 ground truth（见各用例注释）。
 */
import { describe, it, expect } from "vitest";
import { call } from "./eval-helpers.ts";
import { abs, litValue, type Abs } from "../abs.ts";
import { joinAbs } from "../objects.ts";
import { $lit } from "../exec/runtime/state.ts";
import { formatShape } from "../format/format.ts";

function expectVal(body: string, expected: unknown) {
  const rec = call(`export function f() {\n${body}\n}`);
  expect(rec.throws?.shape?.k ?? "never", `throws face for: ${body}`).toBe("never");
  expect(litValue(rec.result), `value for: ${body}`).toEqual({ ok: true, value: expected });
}

describe("delete optional member actually deletes ()", () => {
  it("delete o?.a 真删（dot 形）", () => {
    // node: const o = { a: 1 }; delete o?.a; "a" in o → false
    expectVal(`const o = { a: 1 }; delete o?.a; return "a" in o;`, false);
  });

  it("delete o?.[\"a\"] 真删（computed 形）", () => {
    expectVal(`const o = { a: 1 }; delete o?.["a"]; return "a" in o;`, false);
  });

  it("delete o?.a.b 真删（optional 在内层，守卫基 = o）", () => {
    // node: false
    expectVal(`const o = { a: { b: 1 } }; delete o?.a.b; return "b" in o.a;`, false);
  });

  it("delete o.a?.b 真删（optional 在外层，守卫基 = o.a）", () => {
    // node: false
    expectVal(`const o = { a: { b: 1 } }; delete o.a?.b; return "b" in o.a;`, false);
  });

  it("守卫短路：o.a 非空链，外层属性保留", () => {
    // node: delete o.a?.b 不动 o.a → 1
    expectVal(`const o = { a: 1 }; delete o.a?.b; return o.a;`, 1);
  });

  it("守卫短路：undefined 根不抛（原生 delete o?.a.b 恒 true）", () => {
    // node: const o = undefined; delete o?.a.b → true
    expectVal(`const o = undefined; return delete o?.a.b;`, true);
  });

  it("表达式值通道不受写回影响（delete 返回 true）", () => {
    expectVal(`const o = { a: 1 }; const d = delete o?.a; return d;`, true);
  });

  // control：普通 delete 形态不回归
  it("control：delete o.a 仍真删", () => {
    expectVal(`const o = { a: 1 }; delete o.a; return "a" in o;`, false);
  });
});

// —— 抽象接收者：`o?.` 的两臂（链短路 / 链走通删除）都是可达后置域 ——
// 短路臂不改根、删除臂改根：两臂的后置根必须 join，否则返回域丢 nullish
// 成员（`delete o?.a` 在 o 为 undefined 时是 no-op，根仍是 undefined）。
const numPrim = () => abs({ k: "prim", type: "number" }, undefined, undefined, "path");
const optionalObj = (slots: Record<string, { value: Abs; optional?: boolean }>) =>
  abs({ k: "obj", slots, open: true }, undefined, undefined, "path");
const maybeUndef = (a: Abs) => joinAbs(a, $lit(void 0));

function shapeOf(src: string, arg: Abs): string {
  const rec = call(src, "f", [arg]);
  expect(rec.throws?.shape?.k ?? "never").toBe("never");
  return formatShape(rec.result);
}

describe("delete optional chain joins the short-circuit arm with the deleted root ()", () => {
  it("delete o?.a keeps the nullish arm of an abstract receiver (dot form)", () => {
    const src = `export function f(o?: { a?: number }) { delete o?.a; return o; }`;
    expect(shapeOf(src, maybeUndef(optionalObj({ a: { value: numPrim(), optional: true } })))).toBe(
      "{ a?: number } | undefined",
    );
  });

  it("delete o?.[\"a\"] keeps the nullish arm (computed form)", () => {
    const src = `export function f(o?: { a?: number }) { delete o?.["a"]; return o; }`;
    expect(shapeOf(src, maybeUndef(optionalObj({ a: { value: numPrim(), optional: true } })))).toBe(
      "{ a?: number } | undefined",
    );
  });

  it("delete o?.a.b joins the untouched root with the deleted root and never throws", () => {
    const src = `export function f(o?: { a: { b?: number } }) { delete o?.a.b; return o; }`;
    const arg = maybeUndef(optionalObj({ a: { value: optionalObj({ b: { value: numPrim(), optional: true } }) } }));
    expect(shapeOf(src, arg)).toBe("{ a: { b?: number } } | undefined");
  });

  // control：确定非空根不因协议扩宽（不引入假 undefined）
  it("control: a definitely non-nullish receiver keeps its plain shape", () => {
    const src = `export function f(o?: { a?: number }) { delete o?.a; return o; }`;
    expect(shapeOf(src, optionalObj({ a: { value: numPrim(), optional: true } }))).toBe("{ a?: number }");
  });

  // control：确定 undefined 根短路（根保持 undefined）
  it("control: a definitely undefined receiver stays undefined", () => {
    const src = `export function f(o?: { a?: number }) { delete o?.a; return o; }`;
    expect(shapeOf(src, $lit(void 0))).toBe("undefined");
  });

  // control：显式守卫已收窄分支，写回只走确定臂（与协议路径同结果）
  it("control: an explicit if-guard narrows the delete arm", () => {
    const src = `export function f(o?: { a?: number }) { if (o) delete o.a; return o; }`;
    expect(shapeOf(src, maybeUndef(optionalObj({ a: { value: numPrim(), optional: true } })))).toBe(
      "{ a?: number } | undefined",
    );
  });
});

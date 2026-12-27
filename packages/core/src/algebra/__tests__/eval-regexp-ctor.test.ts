/**
 * new RegExp(pattern, flags) 非法实参不抛（假精确）+ 字面量不折叠：
 * 此前 evaluator $new 的 RegExp 分支只查 pattern 是否为字符串字面量就直接
 * $regex()——非法 pattern（'['）/非法 flags（'z'、'gg'）原生 SyntaxError
 * 被静默吞掉，catch 不进入（r 保持旧值假精确）；无参/数字 pattern 不折叠。
 * ast-eval 侧 evalRegExpCtor 恒 path brand，同样不抛；且 ast-eval 的
 * new Map([1])/new Set(5) 非法实参折 unknown（THROW 域口径）——evalTry
 * 无 soft 记录不 join catch，catch 假精确不进。
 * 修复：tryMakeRegexAbs 共用（字面量真构造验证，非法 SyntaxError/
 * TypeError 硬抛，合法折叠精确 brand；抽象保守）；evalBuiltinNew 的
 * Map/Set 改硬抛 NudoThrow(TypeError)（与 evaluator $new 同口径），
 * ast-eval NewExpression 吸收 NudoThrow 为 EvalResult{threw}。
 */
import { describe, it, expect } from "vitest";
import { runTranspiled, callTranspiledExportFull, litValue } from "@nudojs/core";
import { abs, type Abs } from "../abs.ts";
import { absTypeForTsTypeText } from "../contract/ts-type-shape.ts";
import { formatShape } from "../format/format.ts";
import {
  runWithMayThrowSession,
  setMayThrowCollector,
  type MayThrowEffect,
} from "../diagnostics/may-throw.ts";
import { call, isNever, throwsError } from "./eval-helpers.ts";

describe("evaluator new RegExp invalid args throw", () => {
  it("invalid pattern/flags are caught", () => {
    for (const src of [
      `export function f() { try { new RegExp('['); } catch(e) { return 'caught'; } return 'missed'; }`,
      `export function f() { try { new RegExp('a', 'z'); } catch(e) { return 'caught'; } return 'missed'; }`,
      `export function f() { try { new RegExp('a', 'gg'); } catch(e) { return 'caught'; } return 'missed'; }`,
      `export function f() { try { new RegExp('a', 5); } catch(e) { return 'caught'; } return 'missed'; }`,
      `export function f() { try { new RegExp('a', null); } catch(e) { return 'caught'; } return 'missed'; }`,
      `export function f() { try { new RegExp('a', true); } catch(e) { return 'caught'; } return 'missed'; }`,
    ]) {
      expect(litValue(call(src).result), src).toEqual({ ok: true, value: "caught" });
    }
  });

  it("uncaught invalid pattern interrupts with SyntaxError", () => {
    const r = call(`export function f() { return new RegExp('[').test('a'); }`);
    expect(isNever(r.result)).toBe(true);
    expect(throwsError(r.throws, "SyntaxError")).toBe(true);
  });
});

describe("evaluator new RegExp literal folding", () => {
  it("folds no-arg / number / string patterns", () => {
    expect(litValue(call(`export function f() { return new RegExp().test('x'); }`).result)).toEqual({ ok: true, value: true });
    expect(litValue(call(`export function f() { return new RegExp().source; }`).result)).toEqual({ ok: true, value: "(?:)" });
    expect(litValue(call(`export function f() { return new RegExp(5).test('a5b'); }`).result)).toEqual({ ok: true, value: true });
    expect(litValue(call(`export function f() { return new RegExp(5).source; }`).result)).toEqual({ ok: true, value: "5" });
    expect(litValue(call(`export function f() { return new RegExp('a', 'g').flags; }`).result)).toEqual({ ok: true, value: "g" });
    expect(litValue(call(`export function f() { return new RegExp('', 'g').source; }`).result)).toEqual({ ok: true, value: "(?:)" });
    expect(litValue(call(`export function f() { return new RegExp('a', undefined).flags; }`).result)).toEqual({ ok: true, value: "" });
  });

  it("folds exec/test against literal subjects", () => {
    expect(litValue(call(`export function f() { return new RegExp('ab+').test('abb'); }`).result)).toEqual({ ok: true, value: true });
    expect(litValue(call(`export function f() { const m = new RegExp('(a)(b)').exec('ab'); return m[1] + m[2]; }`).result)).toEqual({ ok: true, value: "ab" });
  });

  it("abstract pattern stays conservative", () => {
    const src = `export function f(p) { return new RegExp(p).test('a'); }`;
    const exports = runTranspiled(src, { mode: "analyze" });
    const p = { shape: { k: "prim", type: "string" }, conf: "path" } as never;
    expect(litValue(callTranspiledExportFull(exports, "f", [p]).result)).toEqual({ ok: false });
  });
});

describe("RegExp 形参注解的品牌面", () => {
  const effectOf = (src: string): { value: string; effects: string[] } => {
    const effects: MayThrowEffect[] = [];
    let result: { result?: unknown } = {};
    const str = abs({ k: "prim", type: "string" }, undefined, undefined, "path");
    runWithMayThrowSession(() => {
      setMayThrowCollector((e) => effects.push(e));
      try {
        result = call(src, "f", [absTypeForTsTypeText("RegExp")!, str]);
      } catch {
        /* 定抛走异常通道：效果面为空 */
      }
    });
    setMayThrowCollector(null);
    return { value: formatShape(result.result as Abs), effects: [...new Set(effects.map((e) => e.kind))] };
  };

  it("注解出的 `RegExp` 是品牌：split / replace / search / match 的 pattern 闸门认得它，不记 TypeError 效果", () => {
    expect(effectOf(`export function f(r, s) { return s.split(r); }`)).toEqual({ value: "string[]", effects: [] });
    expect(effectOf(`export function f(r, s) { return s.replace(r, "x"); }`)).toEqual({ value: "string", effects: [] });
    expect(effectOf(`export function f(r, s) { return s.search(r); }`)).toEqual({ value: "number", effects: [] });
    expect(effectOf(`export function f(r, s) { return s.match(r) ?? []; }`)).toEqual({
      value: "[] | (string | undefined)[]",
      effects: [],
    });
  });

  it("自身成员按品牌读：source / flags 是 string，test 折 boolean", () => {
    expect(effectOf(`export function f(r, s) { return r.source; }`)).toEqual({ value: "string", effects: [] });
    expect(effectOf(`export function f(r, s) { return r.flags; }`)).toEqual({ value: "string", effects: [] });
    expect(effectOf(`export function f(r, s) { return r.test(s); }`)).toEqual({ value: "boolean", effects: [] });
  });

  it("exec 返回 null | 匹配数组：m[0] 为 string、未知捕获组为 string | undefined（不是 unknown）", () => {
    expect(effectOf(`export function f(r, s) { const m = r.exec(s); if (!m) return "none"; return m[0]; }`)).toEqual({
      value: "string",
      effects: [],
    });
    const r = call(`export function f(r, s) { const m = r.exec(s); if (!m) return "none"; return m[1]; }`, "f", [
      absTypeForTsTypeText("RegExp")!,
      abs({ k: "prim", type: "string" }, undefined, undefined, "path"),
    ]);
    expect(formatShape(r.result)).toContain("string | undefined");
    expect(formatShape(r.result)).not.toContain("unknown");
    const typed = call(`export function f(p, s) { const m = new RegExp(p).exec(s); if (!m) return "none"; return m[0].length; }`, "f", [
      abs({ k: "prim", type: "string" }, undefined, undefined, "path"),
      abs({ k: "prim", type: "string" }, undefined, undefined, "path"),
    ]);
    expect(formatShape(typed.result)).toBe('"none" | number');
  });

  it("对照：flags 不可知的正则上 `matchAll` 仍记 TypeError（不带 `g` 的正则原生抛）", () => {
    expect(effectOf(`export function f(r, s) { return s.matchAll(r); }`).effects).toEqual(["TypeError"]);
  });
});


/**
 * Route A：默认分析忽略全部 TS 类型注解，因此也不做 TS contextual typing。
 *
 * `export const cb: Fn = (a, b) => …` 的声明器注解不再给箭头 / 函数表达式
 * 形参提供类型：形参保持无约束 any（与剥除注解后的同形 JS 一致）。
 */
import { describe, it, expect } from "vitest";
import { checkSource, pTrue } from "../index.ts";
import { l2Count } from "./nudo-constraints.ts";

const ALIAS_CTX = `export type Fn = (a: number, b: number) => number;
export const cb: Fn = (a, b) => a + b;
`;

const INLINE_CTX = `export const withInline: (a: number) => string = (a) => String(a);
`;

const NO_CTX = `export const noAnn = (a) => String(a);
`;

const GENERIC_CTX = `export type Id<T> = (a: T) => T;
export const id: Id<number> = (a) => a;
`;

const SELF_ANN_WINS = `export type StrFn = (a: string) => string;
export const sa: StrFn = (a: number) => String(a);
`;

function sig(r: ReturnType<typeof checkSource>, name: string) {
  const found = r.signatures.find((s) => s.name === name);
  expect(found, `signature ${name} missing`).toBeDefined();
  return found!;
}

describe("箭头 / 函数表达式形参不做上下文类型（Route A）", () => {
  it("类型别名上下文不注入形参类型：形参仍是 any，入口 may-throw 保留", () => {
    const r = checkSource("/t/ctx-alias.ts", ALIAS_CTX, pTrue);

    expect(sig(r, "cb").paramTypes).toEqual(["any", "any"]);
    expect(sig(r, "cb").display).toBe("number | string throws TypeError");
    expect(l2Count(r, "cb")).toBe(1);
    expect(r.ok).toBe(false);
  });

  it("内联函数类型上下文同样不注入形参类型", () => {
    const r = checkSource("/t/ctx-inline.ts", INLINE_CTX, pTrue);

    expect(sig(r, "withInline").paramTypes).toEqual(["any"]);
    expect(sig(r, "withInline").display).toBe("string throws TypeError");
    expect(l2Count(r, "withInline")).toBe(1);
  });

  it("负控制：无上下文类型时形参仍是 any（不凭空造类型）", () => {
    const r = checkSource("/t/ctx-none.ts", NO_CTX, pTrue);

    expect(sig(r, "noAnn").paramTypes).toEqual(["any"]);
    expect(l2Count(r, "noAnn")).toBe(1);
  });

  it("泛型别名与自注解同样被忽略（形参始终 any）", () => {
    const generic = checkSource("/t/ctx-generic.ts", GENERIC_CTX, pTrue);
    expect(sig(generic, "id").paramTypes).toEqual(["any"]);

    const selfAnnotated = checkSource("/t/ctx-self.ts", SELF_ANN_WINS, pTrue);
    expect(sig(selfAnnotated, "sa").paramTypes).toEqual(["any"]);
    expect(l2Count(selfAnnotated, "sa")).toBe(1);
  });
});

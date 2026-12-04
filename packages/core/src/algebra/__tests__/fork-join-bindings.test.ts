/**
 * 短路/三元 mutator 臂隔离 + fork join 绑定（P2：不用 undefined 当哨兵）。
 */
import { describe, it, expect } from "vitest";
import { litValue, anyAbs } from "@nudojs/core";
import { callLit as call, call as callAbs } from "./eval-helpers.ts";
import { formatAbs } from "../format/format.ts";

describe("short-circuit mutator fork join", () => {
  it("concrete true && pop still mutates; false does not", () => {
    expect(
      litValue(
        call(
          `
export function f() {
  const a = [1, 2, 3];
  true && a.pop();
  return a.length;
}
`,
          "f",
        ).result,
      ),
    ).toEqual({ ok: true, value: 2 });
    expect(
      litValue(
        call(
          `
export function f() {
  const a = [1, 2, 3];
  false && a.pop();
  return a.length;
}
`,
          "f",
        ).result,
      ),
    ).toEqual({ ok: true, value: 3 });
  });

  it("ternary arms isolate mutators", () => {
    expect(
      litValue(
        call(
          `
export function f() {
  const a = [1, 2, 3];
  const x = false ? a.pop() : 0;
  return a.length;
}
`,
          "f",
        ).result,
      ),
    ).toEqual({ ok: true, value: 3 });
  });
});

/**
 * fork 臂内**被调命名函数**的自由写（计划 §2.6 残余 · 批 2）。
 *
 * 臂内语句本身不写外层绑定，写发生在被调函数体里：快照集合必须沿被调
 * 函数展开（作用域表 `scopeFns`：function 声明 / const 箭头 / IIFE），否则
 * 两臂看到同一个臂后状态（`5 #exact`，原生 `0 | 5`）。已知残余（不在本
 * 口径内，见计划 §2.6）：别名被调（`const g = set; g()`）、成员被调
 * （`o.set()`）与被外层遮蔽的同名绑定。
 */
describe("fork 臂内被调命名函数的写", () => {
  const disp = (src: string): string =>
    (formatAbs(callAbs(src, "f", [anyAbs]).result) ?? "").replace(
      /\s+#[a-z]+(\s+join\([^)]*\))?$/,
      "",
    );

  it("function 声明：臂内调用的写按臂隔离后 join", () => {
    expect(
      disp(`export function f(x) { let n = 0; function set() { n = 5; } if (x) { set(); } return n; }`),
    ).toBe("5 | 0");
  });

  it("容器成员写经被调函数：两臂 join", () => {
    expect(
      disp(
        `export function f(x) { const o = { v: 0 }; function bump() { o.v = 1; } if (x) { bump(); } return o.v; }`,
      ),
    ).toBe("1 | 0");
  });

  it("模块级状态经被调函数写", () => {
    expect(
      disp(`let m = 0; function touch() { m = 1; } export function f(x) { if (x) { touch(); } return m; }`),
    ).toBe("1 | 0");
  });

  it("模块顶层 fork 同口径", () => {
    expect(
      disp(
        `let m = 0; function touch() { m = 1; } if (Math.random() > 0.5) { touch(); } export function f() { return m; }`,
      ),
    ).toBe("1 | 0");
  });

  it("const 箭头被调 + 嵌套块内的函数声明", () => {
    expect(
      disp(`export function f(x) { let n = 0; const set = () => { n = 7; }; if (x) { set(); } return n; }`),
    ).toBe("7 | 0");
    expect(
      disp(
        `export function f(x) { let n = 0; if (x) { { function set() { n = 9; } set(); } } return n; }`,
      ),
    ).toBe("9 | 0");
  });

  it("IIFE 被调者：体内写进本臂", () => {
    expect(
      disp(`export function f(x) { let n = 0; if (x) { (function () { n = 5; })(); } return n; }`),
    ).toBe("5 | 0");
    expect(disp(`export function f(x) { let n = 0; if (x) { (() => { n = 5; })(); } return n; }`)).toBe(
      "5 | 0",
    );
  });

  it("对照：臂内直接写 / 无写 fork 的输出不变", () => {
    expect(disp(`export function f(x) { let n = 0; if (x) { n = 1; } return n; }`)).toBe("1 | 0");
    expect(disp(`export function f(x) { let n = 0; if (x) { } return n; }`)).toBe("0");
  });

  it("传递展开：被调函数再调同作用域函数", () => {
    expect(
      disp(
        `export function f(x) { let a = 0; function inner() { a = 2; } function outer() { inner(); } if (x) { outer(); } return a; }`,
      ),
    ).toBe("2 | 0");
  });
});

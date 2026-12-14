/**
 * 短路/三元 mutator 臂隔离 + fork join 绑定（P2：不用 undefined 当哨兵）。
 */
import { describe, it, expect } from "vitest";
import { litValue, anyAbs } from "@nudojs/core";
import { callLit as call, call as callAbs } from "./eval-helpers.ts";
import { tryRunTranspiledDetailed, callTranspiledExportFull } from "../exec/run.ts";
import { unsupportedRecordsOf } from "../../internal.ts";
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
 * 函数展开（作用域表 `scopeFns`：function 声明 / const 箭头 / IIFE / 别名 /
 * 对象字面量成员方法），否则两臂看到同一个臂后状态（`5 #exact`，原生
 * `0 | 5`）。被调方写的名字被 fork 所在词法链（形参 / 外层语句块）遮蔽时，
 * 快照按源名解析到另一个绑定 ⇒ 遮蔽边界外侧生成**边界访问器**（`[() => n,
 * (v) => { n = v; }]`）并为每个可见访问器加一个槽，读写真正的绑定（仍精确）；
 * 未生成访问器的边界（catch 形参等）fail-closed（`unsupported:
 * fork-callee-shadowed:<名>`，整模块降 unknown，不输出错值）。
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

  it("别名被调：同一函数节点（含传递别名）", () => {
    expect(
      disp(`export function f(x) { let n = 0; function set() { n = 5; } const g = set; if (x) { g(); } return n; }`),
    ).toBe("5 | 0");
    expect(
      disp(
        `export function f(x) { let n = 0; const set = () => { n = 5; }; const g = set; const h = g; if (x) { h(); } return n; }`,
      ),
    ).toBe("5 | 0");
  });

  it("成员被调：对象字面量的方法 / 函数值属性 / 箭头属性", () => {
    expect(
      disp(`export function f(x) { let n = 0; const o = { set() { n = 5; } }; if (x) { o.set(); } return n; }`),
    ).toBe("5 | 0");
    expect(
      disp(
        `export function f(x) { let n = 0; const o = { set: function () { n = 5; } }; if (x) { o.set(); } return n; }`,
      ),
    ).toBe("5 | 0");
    expect(
      disp(`export function f(x) { let n = 0; const o = { set: () => { n = 5; } }; if (x) { o.set(); } return n; }`),
    ).toBe("5 | 0");
  });

  it("被调方写的名字被 fork 所在词法链遮蔽：边界访问器恢复精确", () => {
    // 被调 `set` 写的是它**声明作用域**的 `n`；fork 语句在内层重声明 `n` 的
    // 词法边界之内 ⇒ 按源名快照取到的是内层绑定。边界访问器
    // `[() => n, (v) => { n = v; }]` 在边界**外侧**生成，指向真正的绑定
    // ⇒ 快照/回滚/join 都落到正确绑定上。原生：真臂 5、假臂 0。
    //
    // 独立块
    expect(
      disp(`export function f(x) { let n = 0; function set() { n = 5; } { let n = 0; if (x) { set(); } } return n; }`),
    ).toBe("5 | 0");
    // 循环体
    expect(
      disp(
        `export function f(x) { let n = 0; function set() { n = 5; } for (let i = 0; i < 1; i++) { let n = 0; if (x) { set(); } } return n; }`,
      ),
    ).toBe("5 | 0");
    // switch case 体
    expect(
      disp(
        `export function f(x) { let n = 0; function set() { n = 5; } switch (x) { case 0: { let n = 0; if (x) { set(); } } } return n; }`,
      ),
    ).toBe("5 | 0");
    // 嵌套函数体（访问器声明在包含该函数的语句表顶部）
    expect(
      disp(
        `export function f(x) { let n = 0; function set() { n = 5; } function inner() { let n = 0; if (x) { set(); } } inner(); return n; }`,
      ),
    ).toBe("5 | 0");
  });

  it("未覆盖的遮蔽边界（catch 形参）局部降级为 unknown，不输出错值", () => {
    // catch 形参是新绑定、遮蔽同名外层绑定 ⇒ 快照按源名取到形参绑定；
    // 该边界没有访问器生成 ⇒ 受损函数退化为 unknown（兄弟声明照常），
    // 而不是整模块 fail-closed。
    const attempt = tryRunTranspiledDetailed(
      `export function f(x) { let n = 0; function set() { n = 5; } try { throw 1; } catch (n) { if (x) { set(); } } return n; }`,
      { mode: "analyze" },
    );
    expect(attempt.fallback).toBeUndefined();
    expect(attempt.run).toBeDefined();
    const run = attempt.run!;
    expect(unsupportedRecordsOf(run).some((r) => r.reason.startsWith("fork-callee-shadowed"))).toBe(true);
    expect(callTranspiledExportFull(run, "f", [anyAbs]).result.shape.k).toBe("unknown");
  });

  it("对照：遮蔽只发生在臂内（fork 作用域之外）仍精确", () => {
    expect(
      disp(`export function f(x) { let n = 0; function set() { n = 5; } if (x) { let n = 0; set(); } return n; }`),
    ).toBe("5 | 0");
  });

  it("对照：被调声明在外层、写外层同名，臂内块另声明同名——仍精确", () => {
    // 协议在 if 语句外快照（解析到外层 n）；臂内 `let n` 只是臂局部，
    // 被调 `touch` 写的是它声明作用域的 n ⇒ 两个臂都按外层 n 隔离。
    expect(
      disp(
        `let n = 0; function touch() { n = 5; } export function f(x) { if (x) { let n = 0; touch(); } return n; }`,
      ),
    ).toBe("5 | 0");
  });
});

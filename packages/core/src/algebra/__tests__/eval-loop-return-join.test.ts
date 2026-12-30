/**
 * 回归：抽象 test 的 while/for 体内 return 丢 0 迭代路径。
 *
 * 根因：$for/$whileSeq 把体内 NudoReturn 令牌当异常原样重抛——函数边界
 * 只收体内返回值，0 迭代（test 首轮即假）与后续退出路径的 post-loop 语句
 * 被吞。`while (x < 0) { return 0; } return x` 在 any 参下折 `0 #exact`
 * （unsound：原生 x≥0 时返回 x）。
 *
 * 修复（exec/runtime/control.ts，$switch/$fork 同构）：抽象条件轮的体内
 * return 收为一臂（loopExits 侧信道，函数边界 joinControlExits 汇合），
 * 循环按出口收口后 post-loop 语句作为兄弟臂继续；definite-true 轮
 * （for(;;){return}）与裸宿主调用（无 exits 通道）保持原样冒泡。
 * NudoThrow 是真异常，始终照抛。
 *
 * thunk 边界（exec/runtime/async.ts）：$gen/$async 体自带 try/catch
 * （$catchReturn）是体内 $loopReturn 的目标边界——本地开 loopExits 作用域
 * 收臂，并入终末值域 / promise inner（`while (c) return 5; return 9;` →
 * 终末 5 | 9 / promise<9 | 5>），不再漏成外层函数幻影臂（genObj | 5 /
 * promise<9> | 5）。
 */
import { describe, it, expect } from "vitest";
import { call, callLit, isNever, throwsError } from "./eval-helpers.ts";
import { DEFAULT_MAX_LOOP_ITERS } from "../exec/runtime/loop-budget.ts";
import { formatAbs } from "../format/format.ts";
import { abs, anyAbs, num, numLit, str } from "../abs.ts";
import { leqAbs } from "../leq.ts";
import { getEvalForkCount } from "../call-budget.ts";
import { getLoopSummaryStats, resetLoopSummaryStats } from "../exec/runtime/loop-summary.ts";
import { sigOf, issuesOf } from "./nudo-constraints.ts";

/** 结果显示串（去 conf 尾注，锚定值域） */
function disp(r: { result?: unknown }): string {
  return (formatAbs(r.result as never) ?? "").replace(/\s+#[a-z]+(\s+join\([^)]*\))?$/, "");
}

/**
 * 生成器身份探针：**调用被测的同一个生成器函数** ⇒ 检验迭代器协议面
 * （`next` / `return` / `throw` 三个方法槽都是函数）。
 *
 * ⚠ 旧探针调的是**另一个**生成器 `g`（`GEN_PROTO_PROBE`）⇒ 探针恒绿、
 * 对被测函数零信息；叠上投影面的 `/^\{/`（`{}` 也匹配）⇒ 断言整体失效
 * （「是生成器」这件事没人钉）。本探针必须把**被测源**拼进去。
 */
function genIdentityProbe(genSrc: string): string {
  return `${genSrc}
export function probe() { const gi = f(1); return typeof gi.next + "|" + typeof gi.return + "|" + typeof gi.throw; }`;
}

describe("while/for 体内 return 的 0 迭代路径（exec 面）", () => {
  it("while：any 参 → 返回臂与出口续体 join（不再折 0 #exact）", () => {
    const r = call(
      `export function f(x) { while (x < 0) { return 0; } return x; }`,
      "f",
      [anyAbs],
    );
    expect(disp(r)).toBe("any | 0");
  });

  it("while：具体参 x=5 → 5 精确（0 迭代路径独占，红线）", () => {
    const r = callLit(`export function f(x) { while (x < 0) { return 0; } return x; }`, "f", 5);
    expect(disp(r)).toBe("5");
  });

  it("while：具体参 x=-1 → 0 精确（体内 return 独占）", () => {
    const r = callLit(`export function f(x) { while (x < 0) { return 0; } return x; }`, "f", -1);
    expect(disp(r)).toBe("0");
  });

  it("for：同构——any 参 join、具体参精确", () => {
    const r = call(
      `export function f(x) { for (; x < 0;) { return 0; } return x; }`,
      "f",
      [anyAbs],
    );
    expect(disp(r)).toBe("any | 0");
    expect(disp(callLit(`export function f(x) { for (; x < 0;) { return 0; } return x; }`, "f", 5))).toBe("5");
  });

  it("post-loop 语句存活：体内 return 后的写与 return 汇合", () => {
    const r = call(
      `export function f(x) { while (x < 0) { return 1; } x = 2; return x; }`,
      "f",
      [anyAbs],
    );
    expect(disp(r)).toBe("2 | 1");
  });

  it("报告 Repro（守卫形式）：whileGuard any 参 → any | 0", () => {
    const r = call(
      `export function whileGuard(x) { while (x < 0) { return 0; } return x; }`,
      "whileGuard",
      [anyAbs],
    );
    expect(disp(r)).toBe("any | 0");
    expect(disp(callLit(`export function whileGuard(x) { while (x < 0) { return 0; } return x; }`, "whileGuard", 5))).toBe("5");
  });

  it("do-while：体先执行——return 无条件独占（native: 0 恒成立）", () => {
    // 原生语义：do 体先跑 → return 0 无条件到达 → 0 #exact 正确
    const r = call(
      `export function f(x) { do { return 0; } while (x < 0); return x; }`,
      "f",
      [anyAbs],
    );
    expect(disp(r)).toBe("0");
  });

  it("do-while 抽象条件 + 条件 return：体至少一次与出口续体 join", () => {
    const r = call(
      `export function f(x) { do { if (x < -1) { return 0; } } while (x < 0); return x; }`,
      "f",
      [anyAbs],
    );
    expect(disp(r)).toBe("any | 0");
  });

  it("嵌套 while：外层 return 与内层出口逐层汇合", () => {
    const r = call(
      `export function f(x) { while (x < 0) { while (x < -1) { return 0; } return 1; } return x; }`,
      "f",
      [anyAbs],
    );
    expect(disp(r)).toBe("any | 0 | 1");
  });

  it("循环体内 try-catch return：catch 不可达路径正确汇合", () => {
    const r = call(
      `export function f(x) { while (x < 0) { try { return 0; } catch (e) { return 2; } } return x; }`,
      "f",
      [anyAbs],
    );
    expect(disp(r)).toBe("any | 0");
  });

  it("continue 后 return：出口续体带循环后绑定", () => {
    // 0 迭代臂 x=any（含非数成员：`"a" < 0` 假 → 返回 "a"），体内写 0 的
    // 出口精确 0，return 3 经 exits 汇合——不再吞出口续体
    const r = call(
      `export function f(x) { while (x < 0) { if (x < -5) { return 3; } x = 0; continue; } return x; }`,
      "f",
      [anyAbs],
    );
    expect(disp(r)).toBe("any | 0 | 3");
  });
});

describe("Controls——既有循环面不回归", () => {
  it("while(false)：出口独占（any，体内 return 不可达）", () => {
    expect(disp(call(`export function f(x) { while (false) { return 0; } return x; }`, "f", [anyAbs]))).toBe("any");
    expect(disp(call(`export function f(x) { while (x < 0) { } return x; }`, "f", [anyAbs]))).toBe("any");
  });

  it("definite-true：for(;;)/while(true) 体内 return 保持 #exact（出口臂不可达）", () => {
    expect(disp(callLit(`export function f() { while (true) { return 7; } }`, "f"))).toBe("7");
    expect(disp(callLit(`export function f() { for (;;) { return 7; } }`, "f"))).toBe("7");
  });

  it("具体计数循环：for 精确", () => {
    expect(disp(callLit(`export function f() { let n = 0; for (let i = 0; i < 3; i++) { n++; } return n; }`, "f"))).toBe("3");
  });

  it("体内 throw：NudoThrow 始终照抛（throws 面 / never）", () => {
    const r = call(`export function f(x) { while (x < 0) { throw new TypeError("neg"); } return x; }`, "f", [anyAbs]);
    expect(isNever(r.result)).toBe(true);
    expect(throwsError(r.throws, "TypeError")).toBe(true);
  });

  it("无 return 体：出口绑定域不回归（Bug 47/48 宽化口径）", () => {
    // 循环携带累加器 → 无上界 number（sound 超集）；具体参 → 精确 0
    const r = call(
      `export function f(x) { let s = 0; while (x < 0) { s = s + 1; } return s; }`,
      "f",
      [anyAbs],
    );
    expect(disp(r)).toBe("number");
    expect(disp(callLit(`export function f(x) { let s = 0; while (x < 0) { s = s + 1; } return s; }`, "f", 5))).toBe("0");
  });

  it("switch 同构对照：抽象 disc 臂 return 正常（值域 join）", () => {
    const r = call(
      `export function f(x) { switch (x) { case 1: return "one"; default: return "other"; } }`,
      "f",
      [anyAbs],
    );
    expect(disp(r)).toBe('"one" | "other"');
  });
});

describe("thunk 边界——gen/async 体内循环 return 不产幻影臂", () => {
  it("async：体内 return 进 promise inner（promise<9 | 5>，无裸 number 臂）", () => {
    const r = call(
      `export async function f(x) { while (x < 0) { return 5; } return 9; }`,
      "f",
      [anyAbs],
    );
    const d = disp(r);
    expect(d).toContain("promise<");
    expect(d).toContain("9 | 5");
    expect(d).not.toMatch(/^promise<[^>]*>\s*\|\s*\d/);
  });

  it("async + await：同构（循环体含 await）", () => {
    const r = call(
      `export async function f(x, p) { while (x < 0) { await p; return 5; } return 9; }`,
      "f",
      [anyAbs, anyAbs],
    );
    const d = disp(r);
    expect(d).toContain("promise<");
    expect(d).toContain("9 | 5");
    expect(d).not.toMatch(/^promise<[^>]*>\s*\|\s*\d/);
  });

  it("generator：循环 return 并入终末值域（对象形状不染 number 臂）", () => {
    const SRC = `export function* f(x) { while (x < 0) { return 5; } return 9; }`;
    const r = call(SRC, "f", [anyAbs]);
    const d = disp(r);
    // 生成器的协议槽（next/return/throw/constructor/@@iterator）是
    // internal 槽 ⇒ 不进投影面（`constructor: GeneratorFunction` 不再出现）；
    // 「是生成器对象」改由**运行面**协议槽钉（探针调的是**同一个** `f`）。
    expect(d).toBe("Generator<unknown, 9 | 5, unknown>");
    expect(disp(call(genIdentityProbe(SRC), "probe"))).toBe('"function|function|function"');
  });

  it("generator + switch/fork 臂 return：同款不染（$gen 本地作用域）", () => {
    const SRC = `export function* f(x) { switch (x) { case 1: return 5; } yield 1; return 9; }`;
    const r = call(SRC, "f", [anyAbs]);
    const d = disp(r);
    expect(d).toBe("Generator<1, 9 | 5, unknown>");
    expect(disp(call(genIdentityProbe(SRC), "probe"))).toBe('"function|function|function"');
  });

  it("负控制：非生成器函数的同一探针 ⇒ 协议槽是 undefined（探针有鉴别力）", () => {
    const probe = `export function plain(x) { return 42; }
export function probe() { const gi = plain(1); return typeof gi.next + "|" + typeof gi.return + "|" + typeof gi.throw; }`;
    expect(disp(call(probe, "probe"))).toBe('"undefined|undefined|undefined"');
  });
});

describe("签名面（checkSource）", () => {
  it("whileGuard 入口签名：any 入参返回 any | 0（0 迭代路径入签）", () => {
    const r = issuesOf(`
function whileGuard(x) {
  while (x < 0) { return 0; }
  return x;
}
whileGuard;
`, "/t/loop-ret-sig.js");
    const sig = sigOf(r, "whileGuard");
    expect(sig).toContain("any | 0");
  });

  it("forGuard 入口签名：同构", () => {
    const r = issuesOf(`
function forGuard(x) {
  for (; x < 0;) { return 0; }
  return x;
}
forGuard;
`, "/t/loop-ret-sig.js");
    expect(sigOf(r, "forGuard")).toContain("any | 0");
  });
});

describe("抽象臂 break / continue 的兄弟臂路径（§2.4 方案 B：兄弟臂延续）", () => {
  // 根因（exec/runtime/control.ts）：$fork 抽象臂内的 break / continue 抛
  // NudoLoopSignal（abstract=true），runForkArm 只收 return / throw，循环信号
  // 原样冒泡出 $fork——**兄弟臂（含隐式 else）没有跑**；循环捕获点按确定的
  // break / continue 收口，只对增长槽位做 prim 域顶宽化（Bug 47/48）。
  // 兄弟臂路径上换值类型的效应（`last = x`）与其后迭代的效应都不可见：
  // `let last = null; for (x of xs) { if (!x) continue; last = x; } return last;`
  // 原生 string | null，引擎 `null #exact`，dts 面随之发布 `(): null`。
  // return 的同构缺口已由 loopExits 侧信道收口（本文件上半部分）；循环信号
  // 需要带状态的侧信道（臂出口态并入循环出口 join，兄弟臂作为延续路径）。
  // 旗标口径（已执行）：引擎修好后 it.fails 翻红 ⇒ 摘旗标、把断言收紧为
  // 精确值域。§2.4 方案 B 落地后本组转正向钉；断言仍按「超集成员」写
  // （引擎对兄弟臂路径取 join，允许比原生更宽，不得更窄）。
  const numAbs = abs({ k: "prim", type: "number" }, undefined, undefined, "path");
  const strAbs = abs({ k: "prim", type: "string" }, undefined, undefined, "path");
  const tup = abs({ k: "tuple", elements: [numAbs, strAbs] }, undefined, undefined, "path");
  const strArr = abs({ k: "arr", element: strAbs }, undefined, undefined, "path");
  const mixArr = abs(
    { k: "arr", element: abs({ k: "sum", members: [numAbs, strAbs] }, undefined, undefined, "path") },
    undefined,
    undefined,
    "path",
  );

  it("对照（鉴别力）：字面量元组上条件逐元素可判，不进抽象臂——结果精确", () => {
    expect(
      disp(callLit(`export function f() { let r = -1; for (const x of [1, "a"]) { r = x; if (x === "a") break; } return r; }`, "f")),
    ).toBe('"a"');
    expect(
      disp(callLit(`export function f() { let r = -1; for (const x of [1, "a"]) { if (x === "a") continue; r = x; } return r; }`, "f")),
    ).toBe("1");
  });

  it("for-of 定长元组：赋值后 break——兄弟臂的后续迭代进返回域", () => {
    const r = call(
      `export function f(t) { let r = -1; for (const x of t) { r = x; if (x === "a") break; } return r; }`,
      "f",
      [tup],
    );
    // 原生恒 string（最后一轮必赋值）；引擎 number
    expect(disp(r)).toContain("string");
  });

  it("for-of 定长元组：continue 过滤——被跳过的是当轮赋值，不是循环的其余部分", () => {
    const r = call(
      `export function f(t) { let r = -1; for (const x of t) { if (x === "a") continue; r = x; } return r; }`,
      "f",
      [tup],
    );
    // 原生 number | string；引擎 -1 #exact
    expect(disp(r)).toContain("string");
  });

  it("for-of string[]：continue 过滤后赋值——命中值进返回域", () => {
    const r = call(
      `export function f(xs) { let last = null; for (const x of xs) { if (!x) continue; last = x; } return last; }`,
      "f",
      [strArr],
    );
    // 原生 string | null；引擎 null #exact
    expect(disp(r)).toContain("string");
  });

  it("for-of 混合数组：break 之前的赋值——break 臂之外还有走完的轮次", () => {
    const r = call(
      `export function f(ms) { let hit = null; for (const m of ms) { if (m === "a") break; hit = m; } return hit; }`,
      "f",
      [mixArr],
    );
    // 原生 null | number | string；引擎 null #exact
    expect(disp(r)).toContain("number");
    expect(disp(r)).toContain("string");
  });

  it("while：同构（下标读 + 赋值后 break）", () => {
    const r = call(
      `export function f(t) { let r = -1; let i = 0; while (i < t.length) { const x = t[i++]; r = x; if (x === "a") break; } return r; }`,
      "f",
      [tup],
    );
    // 原生恒 string；引擎 number
    expect(disp(r)).toContain("string");
  });

  it("for：同构（计数循环 + 赋值后 break）", () => {
    const r = call(
      `export function f(t) { let r = -1; for (let i = 0; i < t.length; i++) { const x = t[i]; r = x; if (x === "a") break; } return r; }`,
      "f",
      [tup],
    );
    // 原生恒 string；引擎 number
    expect(disp(r)).toContain("string");
  });

  it("签名面（checkSource）：入口签名不得折成 null", () => {
    const r = issuesOf(
      `
function whileFind(ns) {
  let hit = null;
  let i = 0;
  while (i < ns.length) {
    const x = ns[i++];
    if (x === 0) break;
    hit = x;
  }
  return hit;
}
whileFind;
`,
      "/t/loop-signal-sig.js",
    );
    // 入口未注解 ⇒ 元素域是抽象顶（any）：签名的 sound 结论是「非 null 的
    // 任意值域」，先前的缺陷是**折成裸 null**（把 hit = x 整条兄弟臂丢掉）。
    const sig = sigOf(r, "whileFind");
    expect(sig).not.toBe("null");
    expect(sig).toContain("any");
    // 有元素域时同一形态给出精确结论（真值域 = 元素 | null）
    const numArr = abs(
      { k: "arr", element: abs({ k: "prim", type: "number" }, undefined, undefined, "path") },
      undefined,
      undefined,
      "path",
    );
    expect(
      disp(
        call(
          `export function f(ns) { let hit = null; let i = 0; while (i < ns.length) { const x = ns[i++]; if (x === 0) break; hit = x; } return hit; }`,
          "f",
          [numArr],
        ),
      ),
    ).toContain("number");
  });
});

describe("恒真循环：体内抽象 return 由不动点摘要收口", () => {
  it("while (true)：抽象 return 提前收敛，不展开到具体硬上限", () => {
    const before = getEvalForkCount();
    const r = call(
      `export function f(n) { let i = 0; while (true) { i++; if (i === n) return i; } }`,
      "f",
      [num()],
    );
    const d = disp(r);
    expect(d).toContain("number");
    expect(d).not.toContain("unknown");
    expect(getEvalForkCount() - before).toBeLessThanOrEqual(DEFAULT_MAX_LOOP_ITERS + 2);
  });

  it("for (;;) 同构：抽象 return 提前收敛", () => {
    const before = getEvalForkCount();
    const r = call(
      `export function f(n) { let i = 0; for (;;) { i++; if (i === n) return i; } }`,
      "f",
      [num()],
    );
    expect(disp(r)).toContain("number");
    expect(getEvalForkCount() - before).toBeLessThanOrEqual(DEFAULT_MAX_LOOP_ITERS + 2);
  });

  it("do…while (true) 同构（首轮恒真 + 后续 return 抽象）", () => {
    const before = getEvalForkCount();
    const r = call(
      `export function f(n) { let i = 0; do { i++; if (i === n) return i; } while (true); }`,
      "f",
      [num()],
    );
    expect(disp(r)).toContain("number");
    expect(getEvalForkCount() - before).toBeLessThanOrEqual(DEFAULT_MAX_LOOP_ITERS + 2);
  });

  it("async / generator / try-finally：恒真循环内抽象 return 提前收敛", () => {
    const asyncR = call(
      `export async function f(n) { let i = 0; while (true) { i++; if (i === n) return i; } }`,
      "f",
      [num()],
    );
    expect(disp(asyncR)).toContain("promise<");
    expect(disp(asyncR)).toContain("number");
    expect(disp(asyncR)).not.toContain("unknown");
    const genR = call(
      `export function* f(n) { let i = 0; while (true) { i++; if (i === n) return i; } }`,
      "f",
      [num()],
    );
    const genDisp = disp(genR);
    expect(genDisp).toContain("Generator<");
    const genReturn = genDisp.match(/^Generator<[^,]+, (.+), [^>]+>$/)?.[1] ?? "";
    expect(genReturn).toContain("number");
    expect(genReturn).not.toContain("unknown");
    const finR = call(
      `export function f(n) { let s = 0; let i = 0; while (true) { try { i++; if (i === n) return i; } finally { s++; } } }`,
      "f",
      [num()],
    );
    expect(disp(finR)).toContain("number");
    expect(disp(finR)).not.toContain("unknown");
  });

  it("while (true) 无 return/throw、仅抽象分支改状态：也由不动点收敛", () => {
    resetLoopSummaryStats();
    const before = getEvalForkCount();
    const r = call(
      `export function f(x) { let i = 0; while (true) { if (x) i++; } }`,
      "f",
      [anyAbs],
    );
    expect(isNever(r.result)).toBe(true);
    expect(getEvalForkCount() - before).toBeLessThanOrEqual(DEFAULT_MAX_LOOP_ITERS);
    expect(getLoopSummaryStats().activations).toBeGreaterThan(0);
    expect(getLoopSummaryStats().converged).toBeGreaterThan(0);
  });

  it("纯具体恒真循环不激活不动点，保持精确返回", () => {
    const r = callLit(
      `export function f() { let i = 0; while (true) { i++; if (i === 50) return i; } }`,
      "f",
    );
    expect(disp(r)).toBe("50");
  });
});

describe("恒真测试循环：抽象 break 臂按抽象预算收口，其余出口照常延展", () => {
  // 恒真测试（`while (true)` / `for (;;)` / `do … while (true)`）的出口只在
  // 体内。边界门上测试恒 definitely-true，具体延展会一路走到具体硬上限：
  //   - 抽象 **break** 臂：出口态逐轮并进出口 join，延展只是把同一组出口重演
  //     ⇒ 停在抽象迭代预算（转译器标记 vacuousTest）。兄弟臂路径其后仍可能
  //     迭代、预算窗口之后才开始增长的槽位不可观测 ⇒ 出口整体宽化。
  //   - return / continue / throw 臂不拦延展：兄弟臂路径照常迭代，预算之后的
  //     具体出口必须精确到达——停在预算会把唯一的出口快照当成精确终态
  //     （i = 8 #exact，原生是 51 / 抛出），并漏掉预算之后的抛出。
  //   - 延展相的增长探针：一轮里写了未知键 Map ⇒ 抽象态无界增长 ⇒ 停延展
  //     （import-meta-resolve 的 getPackageScopeConfig：每轮 cache.set(抽象路径, …)
  //     × 1024 轮把影子通道打到上限，fork 收尾逐臂重放 ⇒ 单文件 131 s）。
  // 迭代次数用 fork 计数观测（每轮一次抽象分支）；值域断言只按原生语义钉。
  const forksAfter = (): number => getEvalForkCount();
  const ITERS = DEFAULT_MAX_LOOP_ITERS;

  it("while (true) + 抽象 break 臂：停在抽象迭代预算，出口值域整体宽化", () => {
    // 原生：x 真值 ⇒ 0；假值 ⇒ 不终止。number 是 sound 超集，8 不是一个可能的返回值。
    const r = call(`export function f(x) { let n = 0; while (true) { if (x) break; n++; } return n; }`, "f", [anyAbs]);
    expect(disp(r)).toBe("number");
    expect(forksAfter()).toBeLessThanOrEqual(ITERS);
  });

  it("for (;;) 同构", () => {
    const r = call(`export function f(x) { let n = 0; for (;;) { if (x) break; n++; } return n; }`, "f", [anyAbs]);
    expect(disp(r)).toBe("number");
    expect(forksAfter()).toBeLessThanOrEqual(ITERS);
  });

  it("do…while (true) 同构（首轮恒真 ⇒ 同一 vacuousTest 口径）", () => {
    const r = call(`export function f(x) { let n = 0; do { if (x) break; n++; } while (true); return n; }`, "f", [anyAbs]);
    expect(disp(r)).toBe("number");
    expect(forksAfter()).toBeLessThanOrEqual(ITERS);
  });

  it("预算窗口之后才开始增长的槽位不保留精确值（兄弟臂路径还可能继续迭代）", () => {
    // 原生：j ∈ {0（x 早真）, 1（i 越过 20 之后）}。前 8 轮里 j 恒 0——只按
    // 观测到的增长宽化会把它钉成 0 #exact。
    const r = call(
      `export function f(x) { let i = 0; let j = 0; for (;;) { if (x) break; i++; if (i > 20) j++; } return j; }`,
      "f",
      [anyAbs],
    );
    expect(disp(r)).toBe("number");
  });

  it("return 臂不拦延展：预算之后的具体出口精确到达", () => {
    // 原生：{51（x 假值）, "early"（x 真值）}
    const r = call(
      `export function f(x) { let i = 0; for (;;) { i++; if (x) return "early"; if (i > 50) break; } return i; }`,
      "f",
      [anyAbs],
    );
    expect(disp(r)).toBe('51 | "early"');
  });

  it("throw 臂不拦延展：返回值与抛出面都走到具体出口", () => {
    // 原生：{51（x 假值）} + 抛 RangeError（x 真值）
    const t1 = call(
      `export function f(x) { let i = 0; for (;;) { i++; if (x) throw new RangeError("aborted"); if (i > 50) break; } return i; }`,
      "f",
      [anyAbs],
    );
    expect(disp(t1)).toBe("51");
    expect(throwsError(t1.throws, "RangeError")).toBe(true);
    // 原生：永不返回——x 真值抛 RangeError，假值在第 9 轮抛 TypeError。
    // 停在预算（8 轮）会凭空给出返回值并漏掉第 9 轮的抛出。
    const t2 = call(
      `export function f(x) { let n = 0; while (true) { n++; if (x) throw new RangeError("aborted"); if (n === 9) throw new TypeError("over"); } return n; }`,
      "f",
      [anyAbs],
    );
    expect(isNever(t2.result)).toBe(true);
    const thrown = formatAbs(t2.throws as never) ?? "";
    expect(thrown).toContain("RangeError");
    expect(thrown).toContain("TypeError");
  });

  it("增长探针：延展相里写未知键 Map ⇒ 停延展，出口整体宽化", () => {
    // 键是字符串域（无引用身份）⇒ 每次写入都往影子通道追加。原生：{51} +
    // 抛 RangeError；停延展后返回值宽化为 number（sound 超集）。
    const r = call(
      `export function f(x, k) { const m = new Map(); let i = 0; while (true) { m.set(k, { i }); if (x) throw new RangeError("aborted"); i++; if (i > 50) break; } return i; }`,
      "f",
      [anyAbs, str()],
    );
    expect(disp(r)).toBe("number");
    expect(throwsError(r.throws, "RangeError")).toBe(true);
    expect(forksAfter()).toBeLessThanOrEqual(ITERS * 3);
  });

  it("对照（鉴别力）：出口全具体的恒真循环仍延展到硬上限", () => {
    // x 恒假 ⇒ 第 500 轮置位；不延展（停在 8 轮）拿不到 true。
    const r = callLit(
      `export function f(x) { let n = 0; let hit = false; while (true) { if (x) break; n++; if (n === 500) hit = true; } return hit; }`,
      "f",
      false,
    );
    expect(disp(r)).toBe("true");
  });

  it("对照：具体测试循环 + 抽象 break 臂不受影响（仍走完具体计数）", () => {
    // 原生：x 早真 ⇒ false；否则第 30 轮置位 ⇒ true。
    const r = call(
      `export function f(x) { let i = 0; let hit = false; while (i < 40) { i++; if (i === 30) hit = true; if (x) break; } return hit; }`,
      "f",
      [anyAbs],
    );
    expect(disp(r)).toContain("true");
  });
});


describe("审查回归：恒真循环外层标签出口 / 可空累加器 / 原型键 / 状态守卫", () => {
  it("R1 恒真循环收敛不吞外层标签 break/continue 出口（非 never）", () => {
    const s1 = call(
      `export function f(c) { let x=0, i=0; outer: while(true){ while(true){ i++; if(c){ x=1; break outer; } } } return x; }`,
      "f",
      [anyAbs],
    );
    expect(isNever(s1.result)).toBe(false);
    expect(leqAbs(numLit(1), s1.result as never).ok).toBe(true);

    const s2 = call(
      `export function f(c) { let x=0, i=0; outer: for(;;){ for(;;){ i++; if(c){ x=1; break outer; } } } return x; }`,
      "f",
      [anyAbs],
    );
    expect(isNever(s2.result)).toBe(false);
    expect(leqAbs(numLit(1), s2.result as never).ok).toBe(true);

    for (const src of [
      `export function f(c) { let x=0, i=0; blk: { while(true){ i++; if(c){ x=1; break blk; } } } return x; }`,
      `export function f(c) { let x=0, i=0; blk: { for(;;){ i++; if(c){ x=1; break blk; } } } return x; }`,
    ]) {
      expect(disp(call(src, "f", [anyAbs]))).toBe("1 | 0");
    }

    expect(
      disp(
        call(
          `export function f(c) { let i=0; outer: while(true){ i++; if(c) break; } return i; }`,
          "f",
          [anyAbs],
        ),
      ),
    ).toBe("number");
    const s7 = disp(
      call(
        `export function f(c) { let i=0, j=0; outer: while(true){ i++; if(i>5) return j; while(true){ j++; if(c) continue outer; } } }`,
        "f",
        [anyAbs],
      ),
    );
    expect(s7).toContain("number");
  });

  it("R2 null/undefined 叶子不被当作语义顶：可空累加器真实宽化", () => {
    expect(
      disp(
        call(
          `export function f(n) { let x = null; for(let i=0;i<n;i++){ x = (x ?? 0) + 1; } return x; }`,
          "f",
          [num()],
        ),
      ),
    ).toBe("null | number");
    expect(
      disp(
        call(
          `export function f(xs) { let x; for(const v of xs){ x = (x ?? 0) + 1; } return x; }`,
          "f",
          [abs({ k: "arr", element: num() }, undefined, undefined, "path")],
        ),
      ),
    ).toBe("undefined | number");
    expect(
      disp(
        call(
          `export function f(n) { let s = null; for(let i=0;i<n;i++){ s = s === null ? 0 : s + 1; } return s; }`,
          "f",
          [num()],
        ),
      ),
    ).toBe("null | number");
  });

  it("R3 对象新增 toString/valueOf/constructor 键不产生假 TypeError", () => {
    const t1 = call(
      `export function f(n) { const o = {a:0}; let i=0; while(i<n){ i++; o.a += 1; if(i===2) o.toString = 1; } return o; }`,
      "f",
      [num()],
    );
    expect(disp(t1)).toBe("{ a: number } | { a: number, toString: number }");
    expect(throwsError(t1.throws, "TypeError")).toBe(false);

    const t2 = call(
      `export function f(n) { const o = {a:0}; let i=0; while(i<n){ i++; o.a += 1; if(i===2) o.constructor = 1; } return o.constructor; }`,
      "f",
      [num()],
    );
    expect(disp(t2)).toBe("unknown | number");
    expect(throwsError(t2.throws, "TypeError")).toBe(false);

    const t5 = call(
      `export function f(n) { const o = {a:0}; let i=0; while(i<n){ i++; o.a += 1; if(i===2) o.valueOf = 7; } return o.a; }`,
      "f",
      [num()],
    );
    expect(disp(t5)).toBe("number");
    expect(throwsError(t5.throws, "TypeError")).toBe(false);
  });

  it("R4 return/throw 出口的 carried 守卫（含派生临时量）走精确摘要", () => {
    expect(
      disp(
        call(
          `export function f(n) { let s = 0; for(let i=0;i<n;i++){ if(s>10) return s; s += i; } return -1; }`,
          "f",
          [num()],
        ),
      ),
    ).toBe("-1 | 15");
    expect(
      disp(
        call(
          `export function f(n) { let s = 0; for(let i=0;i<n;i++){ const t = s > 10; if(t) break; s += i; } return s; }`,
          "f",
          [num()],
        ),
      ),
    ).toBe("0 | 1 | 3 | 6 | 10 | 15");
    expect(
      disp(
        call(
          `export function f(n) { let s = 0; let i=0; while(i<n){ if(s>10) return s; s += i; i++; } return -1; }`,
          "f",
          [num()],
        ),
      ),
    ).toBe("-1 | 15");
  });

  it("R5 恒真循环无关抽象 fork 不拖宽具体计数 break", () => {
    expect(
      disp(
        call(
          `export function f(x) { let i = 0; for(;;){ if(x) {} const t = i + 1; if (t === 5) break; i = t; } return i; }`,
          "f",
          [anyAbs],
        ),
      ),
    ).toBe("4");
  });
});

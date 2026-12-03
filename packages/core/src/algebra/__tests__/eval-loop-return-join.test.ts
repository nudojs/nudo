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
import { DEFAULT_MAX_LOOP_ITERS, MAX_CONCRETE_LOOP_ITERS } from "../exec/runtime/loop-budget.ts";
import { formatAbs } from "../format/format.ts";
import { abs, anyAbs } from "../abs.ts";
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

describe("恒真测试循环的抽象出口——迭代按抽象预算收口", () => {
  // 根因（exec/runtime/control.ts + transpile/stmt/loop-stmt.ts）：恒真测试
  // （`while (true)` / `for (;;)`）在边界门上一律 definitely-true ⇒ 延展到
  // 具体硬上限 MAX_CONCRETE_LOOP_ITERS。抽象臂的 break / continue 改走兄弟臂
  // 延续（58f5fbbc）之后，`while (true) { if (抽象) break; 读() }` 的体每次
  // 调用都跑满硬上限——import-meta-resolve 的 getPackageScopeConfig 正是这个
  // 形态（单文件 131 s / 2400 万次影子追加）。恒真循环的出口只在体内；出口
  // 走过抽象臂之后继续延展只是把同一组抽象出口重演，因此与 `while (抽象条件)`
  // 同口径停在抽象迭代预算 DEFAULT_MAX_LOOP_ITERS（转译器标记 vacuousTest）。
  const PRELUDE = `let hits = 0;
function tick() { hits++; return hits; }
`;
  const WHILE_BREAK = `${PRELUDE}export function f(x) { while (true) { if (x) break; tick(); } return hits; }`;
  const FOR_BREAK = `${PRELUDE}export function f(x) { for (;;) { if (x) break; tick(); } return hits; }`;
  const COUNTED = `${PRELUDE}export function f(x) { let i = 0; while (i < 40) { if (x) break; i++; tick(); } return hits; }`;
  const ITERS = String(DEFAULT_MAX_LOOP_ITERS);
  const HARD = String(MAX_CONCRETE_LOOP_ITERS);

  it("while (true) + 体内抽象 break：体的调用次数 = 抽象迭代预算", () => {
    expect(disp(call(WHILE_BREAK, "f", [anyAbs]))).toBe(ITERS);
  });

  it("for (;;) 同构", () => {
    expect(disp(call(FOR_BREAK, "f", [anyAbs]))).toBe(ITERS);
  });

  it("do…while (true) 同构（首轮恒真 ⇒ 同一 vacuousTest 口径）", () => {
    const src = `${PRELUDE}export function f(x) { do { if (x) break; tick(); } while (true); return hits; }`;
    expect(disp(call(src, "f", [anyAbs]))).toBe(ITERS);
  });

  it("体内抽象 return 出口同口径：return 臂仍并入值域", () => {
    const d = disp(call(`${PRELUDE}export function f(x) { while (true) { if (x) return "quit"; tick(); } return hits; }`, "f", [anyAbs]));
    expect(d).toContain('"quit"');
    expect(d).toContain(ITERS);
  });

  it("体内抽象 continue 出口同口径（continue 臂 + 续体臂每轮各一次调用）", () => {
    const src = `${PRELUDE}export function f(x, y) { while (true) { if (x) { tick(); continue; } if (!y) break; tick(); } return hits; }`;
    expect(disp(call(src, "f", [anyAbs, anyAbs]))).toBe(String(DEFAULT_MAX_LOOP_ITERS * 2));
  });

  it("对照（鉴别力）：出口全具体 ⇒ 仍延展到具体硬上限", () => {
    expect(disp(callLit(WHILE_BREAK, "f", false))).toBe(HARD);
  });

  it("对照：具体测试循环 + 体内抽象 break 不受影响（仍走完具体计数）", () => {
    expect(disp(call(COUNTED, "f", [anyAbs]))).toBe("40");
  });

  it("出口值域不被预算收窄：累加器仍是上界 number（不是 0..8 的枚举）", () => {
    const d = disp(call(`export function f(x) { let n = 0; while (true) { if (x) break; n++; } return n; }`, "f", [anyAbs]));
    expect(d).toBe("number");
  });
});

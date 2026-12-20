/**
 * issue #185 —— 合取守卫（异名参数）的关系事实不累积：`x >= 1 && y >= 2`
 * 下 `x + y` 的和契约证不出，而嵌套 if 能证。
 *
 * 修复前根因（三处）：
 * 1. `matchRelIdentLitComposite` 对不同名合取项**只保留先到**的名字 ⇒
 * 事实臂只给一个参数挂界 ⇒ `x + y` 区间只折一侧；
 * 2. `&&` 右操作数（短路 cons 臂）不接 left 的关系事实 ⇒
 * `x >= 1 && (y >= 2 ? x + y : 3)` 的右臂丢 x 的界；
 * 3. 早退后续路径 / else 臂 / 三元 alt 臂不接 `!(A ∧ …)` 的**否定事实**
 * （`!` 是精确布尔取反：`!(A ∧ …)` 为假 ⇒ `A ∧ …` 为真，NaN 不可达）。
 *
 * 精度红线（issue 要求的另一半**不得**实现）：顺序早退
 * `if (x < 1) return 3; … return x + y;` 与 De Morgan
 * `if (x < 1 || y < 2) return 3; …` 的后续路径不能断言 `x >= 1`/`y >= 2`——
 * `¬(x < k)` 只蕴含 `x ≥ k ∨ x is NaN`（），而 `number()` 含 NaN：
 * 原生 `add6(NaN, 5) = NaN ⊭ ge(3)`，证明即假绿。
 */
import { describe, it, expect } from "vitest";
import { checkSource, pTrue } from "../index.ts";
import { sidecarOpts, l2Count, sigOf } from "./nudo-constraints.ts";
import { call } from "./eval-helpers.ts";
import { numVar } from "../abs.ts";
import { numericBounds } from "../arithmetic.ts";

const SIDECAR = `
export const num = number();
export const int = number().int();
export const ge3 = number().ge(3);
export const ge2 = number().ge(2);
export const nonNeg = number().ge(0);
export const strArr = array(string());
`;

const FILE = "/t/issue185.js";
const opts = sidecarOpts("issue185.nudo", SIDECAR, FILE);

/** 返回义务诊断（证不出 warning + 违约 error）的 "severity:code" 列表 */
function retDiags(body: string, ret = "ge3"): string[] {
  const src = `/// @nudo:import { num, ge2, ge3, nonNeg } from "./issue185.nudo.js"
/**
 * @nudo:contract x num
 * @nudo:contract y num
 * @nudo:contract return ${ret}
 */
function f(x, y) {${body}}
`;
  return checkSource(FILE, src, pTrue, opts).issues
    .filter(
      (i) => i.code === "nudo:unproven-return" || i.code === "nudo:constraint-violated",
    )
    .map((i) => `${i.severity}:${i.code}`);
}

/** 单参形态（x only） */
function retDiags1(body: string, ret = "ge2"): string[] {
  const src = `/// @nudo:import { num, ge2, ge3, nonNeg } from "./issue185.nudo.js"
/**
 * @nudo:contract x num
 * @nudo:contract return ${ret}
 */
function g(x) {${body}}
`;
  return checkSource(FILE, src, pTrue, opts).issues
    .filter(
      (i) => i.code === "nudo:unproven-return" || i.code === "nudo:constraint-violated",
    )
    .map((i) => `${i.severity}:${i.code}`);
}

describe("issue #185：异名合取守卫的事实累积（可健全证明的形态）", () => {
  it("三元正合取：x >= 1 && y >= 2 ? x + y : 3 —— ge(3) 证得", () => {
    expect(retDiags(" return x >= 1 && y >= 2 ? x + y : 3;")).toEqual([]);
  });

  it("if 正合取事实臂：if (x >= 1 && y >= 2) return x + y; return 3 —— 证得", () => {
    expect(retDiags(" if (x >= 1 && y >= 2) { return x + y; } return 3;")).toEqual([]);
  });

  it("否定合取的早退后续路径：!(A ∧ B) 为假 ⇒ A ∧ B —— 证得", () => {
    // `!` 是精确布尔取反（NaN 无关）⇒ 后续路径事实健全
    expect(retDiags(" if (!(x >= 1 && y >= 2)) return 3; return x + y;")).toEqual([]);
  });

  it("三元否定的 else 臂：!(A ∧ B) ? 3 : x + y —— 证得", () => {
    expect(retDiags(" return !(x >= 1 && y >= 2) ? 3 : x + y;")).toEqual([]);
  });

  it("单关系否定的早退后续路径：!(x >= 1) 为假 ⇒ x >= 1 —— 证得", () => {
    expect(retDiags1(" if (!(x >= 1)) return 2; return x + 1;")).toEqual([]);
  });

  it("&& 短路右臂接 left 的关系事实：x 的界进入 (y >= 2 ? x + y : 3)", () => {
    // 值形态无法用整体契约观察（alt 臂值是抽象 boolean）⇒ 直接探 evaluator：
    // 修复前 x+y 成员无下界；修复后数值成员 lo = 3。
    const r = call(
      "function f(x, y) { return x >= 1 && (y >= 2 ? x + y : 3); }",
      "f",
      [numVar("x"), numVar("y")],
    );
    const shape = r.result.shape as { k: string; members?: unknown[] };
    const members = shape.k === "sum" ? shape.members! : [r.result];
    const bounded = members.some((m) => {
      const b = numericBounds(m as never, pTrue);
      return b?.lo?.value === 3 && b.lo.strict === false;
    });
    expect(bounded).toBe(true);
  });
});

describe("issue #185：不可健全证明的形态保持 unproven（NaN 红线）", () => {
  it("顺序早退 clause（x < 1 / y < 2）后续路径不断言补集", () => {
    // 原生反例：add6(NaN, 5) = NaN ⊭ ge(3)（NaN < 1 为假 ⇒ 走到 return x + y）
    expect(retDiags(" if (x < 1) return 3; if (y < 2) return 3; return x + y;")).toEqual([
      "warning:nudo:unproven-return",
    ]);
  });

  it("De Morgan 形态（x < 1 || y < 2）后续路径不断言补集", () => {
    expect(retDiags(" if (x < 1 || y < 2) return 3; return x + y;")).toEqual([
      "warning:nudo:unproven-return",
    ]);
  });

  it("裸关系补集（Bug 1115）：if (x < 0) return 0; return x; 仍不得证成 nonNeg", () => {
    const diags = retDiags1(" if (x < 0) return 0; return x;", "nonNeg");
    // 既有口径（/ ）：后续路径返回项是声明域参数 ⇒ 可证伪
    // ⇒ 该契约在 x=NaN 时确实被违反 ⇒ 必须报（不得静默）
    expect(diags).toHaveLength(1);
  });

  it("测试自身改写守卫变量 ⇒ 关系事实剪影跳过（不得拿改写前的界证改写后的值）", () => {
    // 原生：y=2 ⇒ 合取为真（2>=2 ∧ -8>-999）⇒ else 返回 -8 ⊭ ge(2)
    const src = `/// @nudo:import { num, ge3 } from "./issue185.nudo.js"
/**
 * @nudo:contract x num
 * @nudo:contract y num
 * @nudo:contract return ge3
 */
function h(x, y) { if (!(x >= 1 && (y = y - 10) > -999)) { return 3; } else { return x + y; } }
`;
    const diags = checkSource(FILE, src, pTrue, opts).issues.filter(
      (i) => i.code === "nudo:unproven-return" || i.code === "nudo:constraint-violated",
    );
    expect(diags).not.toHaveLength(0);
  });
});

/**
 * arr 符号下标读的界内证明：下标可证为整数且 `i ≥ 0 ∧ i < xs.length` 同时
 * 可得时读元素域（TS `noUncheckedIndexedAccess off` 的 `xs[i]: T` 口径），
 * 不再并入 OOB undefined marker；缺任一事实保持旧行为（`element ∪ marker`）。
 *
 * 事实来源必须是既有通道：整性来自整数 literal / `.int()` 谓词，下界经
 * `numericBounds`（i 自身 pred ∪ Φ），上界经 Φ / i.pred 里与 `.length` 读
 * **同源**的长度项（`lenTermOf`）。常量下标 `xs[0]` 用同一长度下界证明
 * （`len > idx`）。就地变异后旧长度项被作废 ⇒ 事实对不上 ⇒ 回落 OOB。
 */
describe("arr 符号下标读：整数界内守卫与常量下标证明", () => {
  const F = "/t/arr-index-inbounds.js";
  const IMP = `/// @nudo:import { num, int, strArr } from "./issue185.nudo.js"\n`;
  const check = (src: string) => checkSource(F, IMP + src, pTrue, opts);
  const fn = (name: string, body: string, iContract = "int") =>
    `/**\n * @nudo:contract xs strArr\n * @nudo:contract i ${iContract}\n */\nexport function ${name}(xs, i) { ${body} }\n`;
  const xsFn = (name: string, body: string) =>
    `/**\n * @nudo:contract xs strArr\n */\nexport function ${name}(xs) { ${body} }\n`;

  it("合取守卫 g：整数下标 xs[i].length 折元素域 number，零 entry-may-throw", () => {
    const r = check(fn("g", "if (i >= 0 && i < xs.length) return xs[i].length; return 0;"));
    expect(l2Count(r)).toBe(0);
    expect(sigOf(r, "g")).toBe("number | 0");
  });

  it("等价写法（长度在左）：xs.length > i && i >= 0 同口径", () => {
    const r = check(fn("g2", "if (xs.length > i && i >= 0) return xs[i].length; return 0;"));
    expect(l2Count(r)).toBe(0);
    expect(sigOf(r, "g2")).toBe("number | 0");
  });

  it("嵌套 if（两个事实都在 Φ）：i >= 0 与 i < xs.length 分居两层同样证得", () => {
    const r = check(fn("n", "if (i >= 0) { if (i < xs.length) return xs[i].length; } return 0;"));
    expect(l2Count(r)).toBe(0);
    expect(sigOf(r, "n")).toBe("0 | number");
  });

  it("非整数下标可能（仅 number 契约）：保留 undefined 臂，不折精确元素域", () => {
    // 0.5 / NaN 不是数组下标属性，原生读 undefined；无 .int() 证据时不得
    // 凭 i >= 0 ∧ i < length 就折成精确元素域（假绿）。
    const r = check(
      fn("gfrac", "if (i >= 0 && i < xs.length) return xs[i].length; return 0;", "num"),
    );
    expect(l2Count(r, "gfrac")).toBe(0);
    expect(sigOf(r, "gfrac")).toBe("number | undefined | 0");
  });

  it("单守卫 i < xs.length：负下标仍进 undefined 臂（marker 按 #98 抑制 may-throw）", () => {
    // 只有上界没有 i≥0：`xs[-1]` 是 expando 键，读出 undefined。值域必须
    // 保留越界 undefined 臂（不能折成精确 number）；OOB marker 的下游
    // `.length` 按 issue #98 的已知召回权衡不记 may-throw。
    const r = check(fn("g1", "if (i < xs.length) return xs[i].length; return 0;"));
    expect(l2Count(r, "g1")).toBe(0);
    expect(sigOf(r, "g1")).toBe("number | undefined | 0");
  });

  it("守卫后 push：旧长度项作废，xs[i] 不再折 exact 元素域", () => {
    const r = check(
      fn(
        "gp",
        `if (i >= 0 && i < xs.length) { xs.push("x"); return xs[i].length; } return 0;`,
      ),
    );
    expect(l2Count(r, "gp")).toBe(0);
    expect(sigOf(r, "gp")).toContain("undefined");
    expect(sigOf(r, "gp")).toContain("1");
  });

  it("守卫后 length 写 / 下标写 / delete：同样不复用旧长度项事实", () => {
    const r = check(
      [
        fn(
          "gl",
          `if (i >= 0 && i < xs.length) { xs.length = 0; return xs[i].length; } return 0;`,
        ),
        fn(
          "gw",
          `if (i >= 0 && i < xs.length) { xs[i] = "z"; return xs[i].length; } return 0;`,
        ),
        fn(
          "gd",
          `if (i >= 0 && i < xs.length) { delete xs[i]; return xs[i].length; } return 0;`,
        ),
      ].join(""),
    );
    expect(sigOf(r, "gl")).toBe("number | undefined | 0");
    expect(sigOf(r, "gw")).toBe("number | undefined | 0");
    expect(sigOf(r, "gd")).toBe("number | undefined | 0 throws TypeError");
    expect(l2Count(r, "gl")).toBe(0);
    expect(l2Count(r, "gw")).toBe(0);
    expect(l2Count(r, "gd")).toBe(1);
  });

  it("常量下标：长度守卫证得 len > idx 时取元素域（零 undefined / may-throw）", () => {
    const r = check(
      [
        xsFn("c0", "if (xs.length > 0) return xs[0].length; return 0;"),
        xsFn("c1", "if (xs.length >= 2) return xs[1].length; return 0;"),
        xsFn("ceq", "if (xs.length === 1) return xs[0].length; return 0;"),
      ].join(""),
    );
    expect(l2Count(r)).toBe(0);
    expect(sigOf(r, "c0")).toBe("number | 0");
    expect(sigOf(r, "c1")).toBe("number | 0");
    expect(sigOf(r, "ceq")).toBe("number | 0");
  });

  it("常量下标无守卫或守卫后变异：仍保留 undefined 臂", () => {
    const r = check(
      [
        xsFn("cnone", "return xs[0].length;"),
        xsFn("cpush", `if (xs.length > 0) { xs.push("x"); return xs[0].length; } return 0;`),
        xsFn("clen", `if (xs.length > 0) { xs.length = 0; return xs[0].length; } return 0;`),
        xsFn("cdele", `if (xs.length > 0) { delete xs[0]; return xs[0].length; } return 0;`),
      ].join(""),
    );
    expect(sigOf(r, "cnone")).toBe("number | undefined");
    expect(sigOf(r, "cpush")).toContain("undefined");
    expect(sigOf(r, "clen")).toBe("number | undefined | 0");
    expect(sigOf(r, "cdele")).toBe("number | undefined | 0 throws TypeError");
    expect(l2Count(r, "cnone")).toBe(0);
    expect(l2Count(r, "cpush")).toBe(0);
    expect(l2Count(r, "clen")).toBe(0);
    expect(l2Count(r, "cdele")).toBe(1);
  });
});

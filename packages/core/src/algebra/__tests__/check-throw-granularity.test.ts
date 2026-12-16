/**
 * throws 域判定与值域计算粒度一致性回归（）。
 *
 * 共同症状：`nudo check` L2 门（nudo:entry-may-throw）假阳性——守卫已证明
 * 不可能抛的代码被记 may-throw TypeError。修复分两层：
 *
 * - 转译层守卫剪影（）：nullish / typeof 守卫的臂内影子重绑。
 * 早退提升路径（transpileFnBodyStmts）此前不做剪影——非终结尾句
 * 在 fork 外执行，`p.major` 撞未剪 null 臂记假 may-throw。
 * 复合 `p === null || p === undefined`、`typeof u === "undefined"`
 * 守卫此前不在 nullishGuardOf 白名单；严格 `p === null`/`p === undefined`
 * 剪除粒度按字面量（严格等价只排除该字面量，`null === undefined` 为 false）。
 * typeof 类型守卫（`typeof v === "string"` 等）完全无剪枝机制。
 * - 判定层 sum 成员感知（）：isMaybeBigintOperand 对 sum 分配成员
 * ——纯 prim union（number|string）绝不可能是 Symbol/bigint，不随
 * obj/fn/brand/any 成员连坐。
 *
 * 假阴性红线（真实可抛路径不得被剪掉）：
 * - 严格 `p === null` 守卫假值臂的 p 仍可能 undefined（g1 对照）
 * - 严格 `p === undefined` / typeof undefined 守卫假值臂仍可能 null（g2/g3 对照）
 * - 无守卫 / any 入口的运算面照旧记 may-throw（noGuard / anyAdd 对照）
 */
import {describe, it, expect} from "vitest";
import {checkSource, pTrue, formatAbs, runTranspiled, callTranspiledExportFull} from "@nudojs/core";
import {withStdImport, stdOpts, l2Count, sigOf, sidecarOpts} from "./nudo-constraints.ts";
import {abs, num, str, anyAbs, unknown, numLit, type Abs} from "../abs.ts";
import {objOf} from "../objects.ts";
import {lit} from "../term.ts";
import {cmp} from "../arithmetic.ts";
import {$removeFalsy, $removeMemberFalsy, $removeNull, $removeUndefined, $narrowIn, $narrowTypeOf} from "../exec/runtime/async.ts";
import {runWithMayThrowSession, setMayThrowCollector, type MayThrowEffect} from "../diagnostics/may-throw.ts";
import {nullishGuardOf, typeGuardOf} from "../exec/transpile/stmt/predicates.ts";

function check(src: string) {
  return checkSource("/t/throw-granularity.js", withStdImport(src), pTrue, stdOpts);
}

/** 引擎边界 may-throw 效果收集（判定层单测用） */
function mayThrowKinds(fn: () => unknown): string[] {
  const effects: MayThrowEffect[] = [];
  runWithMayThrowSession(() => {
    setMayThrowCollector((e) => effects.push(e));
    try {
      fn();
    } catch {
      /* 硬抛面不走 recordMayThrow */
    }
    setMayThrowCollector(null);
  });
  return [...new Set(effects.map((e) => `${e.kind}: ${e.cause ?? ""}`))];
}

const nullLit = abs({ k: "unknown" }, lit(null), undefined, "exact");
const undefLit = abs({ k: "unknown" }, lit(undefined), undefined, "exact");
const sumOf = (members: Abs[]): Abs => ({ shape: { k: "sum", members }, conf: "exact" });

const PARSE = `function parse(s) { if (s === 'x') return { major: 1 }; return null; }`;
const NUM_OR_STR = "/** @nudo:contract v numOrStr */";

// --- 非终结尾句的守卫剪枝透传 ---------------------------------------

describe("null 守卫后接非终结尾语句零 L2", () => {
  it("b1：中间绑定 + 尾 return（守卫后仅多一行 const t = p.major）", () => {
    const r = check(
      `${PARSE}\nexport function b1(s) { const p = parse(s); if (p === null) return -1; const t = p.major; return t; }`,
    );
    expect(l2Count(r)).toBe(0);
    expect(r.summary.errors).toBe(0);
    expect(sigOf(r, "b1")).toMatch(/^(-1 \| 1|1 \| -1)\b/);
  });

  it("非终结尾句多个（绑定 + 调用 + return）", () => {
    const r = check(
      `${PARSE}\nfunction use(x) { return x + 1; }\nexport function b1b(s) { const p = parse(s); if (p === null) return -1; const t = p.major; const u = use(t); return u; }`,
    );
    expect(l2Count(r)).toBe(0);
    expect(r.summary.errors).toBe(0);
  });

  it("值面：引擎边界直调折 -1 | 1（早退值与非空臂 join）", () => {
    const exports = runTranspiled(
      `${PARSE}\nexport function b1(s) { const p = parse(s); if (p === null) return -1; const t = p.major; return t; }`,
      { mode: "analyze" },
    );
    const r1 = callTranspiledExportFull(exports, "b1", [str()] as never);
    expect(formatAbs(r1.result)).toMatch(/-1 \| 1|1 \| -1/);
  });

  it("对照：无守卫仍报 L2（剪枝不越界）", () => {
    const r = check(`${PARSE}\nexport function noGuard(s) { const p = parse(s); const t = p.major; return t; }`);
    expect(l2Count(r, "noGuard")).toBeGreaterThan(0);
  });
});

// --- 复合 / typeof-undefined 守卫识别 + 剪除粒度 ---------------------

describe("复合与 typeof undefined 守卫零 L2", () => {
  it("b2：p === null || p === undefined 复合守卫", () => {
    const r = check(
      `${PARSE}\nexport function b2(s) { const p = parse(s); if (p === null || p === undefined) return -1; return p.major; }`,
    );
    expect(l2Count(r)).toBe(0);
    expect(r.summary.errors).toBe(0);
    expect(sigOf(r, "b2")).toMatch(/^(-1 \| 1|1 \| -1)\b/);
  });

  it("b3：typeof u === 'undefined' 守卫（假值臂只剪 undefined）", () => {
    const r = check(
      `export function b3(s) { const u = s === 'x' ? { v: 2 } : undefined; if (typeof u === 'undefined') return 0; return u.v; }`,
    );
    expect(l2Count(r)).toBe(0);
    expect(r.summary.errors).toBe(0);
    expect(sigOf(r, "b3")).toMatch(/^(0 \| 2|2 \| 0)\b/);
  });

  it("&& 形态：p !== null && p !== undefined 正分支剪枝", () => {
    const r = check(
      `${PARSE}\nexport function bAnd(s) { const p = parse(s); if (p !== null && p !== undefined) return p.major; return -1; }`,
    );
    expect(l2Count(r)).toBe(0);
    expect(sigOf(r, "bAnd")).toMatch(/^(-1 \| 1|1 \| -1)\b/);
  });

  it("typeof !== 形态：真值臂剪 undefined", () => {
    const r = check(
      `export function bTne(s) { const u = s === 'x' ? { v: 2 } : undefined; if (typeof u !== 'undefined') return u.v; return 0; }`,
    );
    expect(l2Count(r)).toBe(0);
    expect(sigOf(r, "bTne")).toMatch(/^(0 \| 2|2 \| 0)\b/);
  });

  it("表达式面同享：三元复合守卫零 L2", () => {
    const r = check(
      `${PARSE}\nexport function bTern(s) { const p = parse(s); return p === null || p === undefined ? -1 : p.major; }`,
    );
    expect(l2Count(r)).toBe(0);
  });

  it("粒度假阴性红线：p === null 假值臂仍可能 undefined（g1）", () => {
    // 原生：p=undefined 时 `undefined === null` 为 false → 假值臂 `undefined.major` 抛
    const r = check(
      `export function g1(s) { const p = s === 'x' ? { major: 1 } : undefined; if (p === null) return -1; return p.major; }`,
    );
    expect(l2Count(r, "g1")).toBeGreaterThan(0);
  });

  it("粒度假阴性红线：p === undefined 假值臂仍可能 null（g2）", () => {
    // 原生：p=null 时 `null === undefined` 为 false → 假值臂 `null.major` 抛
    const r = check(
      `export function g2(s) { const p = s === 'x' ? { major: 1 } : null; if (p === undefined) return -1; return p.major; }`,
    );
    expect(l2Count(r, "g2")).toBeGreaterThan(0);
  });

  it("粒度假阴性红线：typeof u === 'undefined' 假值臂仍可能 null（g3）", () => {
    // 原生：u=null 时 typeof null === 'object' ≠ 'undefined' → 假值臂 `null.v` 抛
    const r = check(
      `export function g3(s) { const u = s === 'x' ? { v: 2 } : null; if (typeof u === 'undefined') return 0; return u.v; }`,
    );
    expect(l2Count(r, "g3")).toBeGreaterThan(0);
  });
});

// --- typeof 类型守卫剪枝 -------------------------------------------

describe("typeof 类型守卫七面零 L2", () => {
  const faces: Array<[string, string, RegExp]> = [
    ["addStr", `export function addStr(v) { if (typeof v === "string") { return v + "!"; } return 0; }`, /^string \| 0\b/],
    ["relStr", `export function relStr(v) { if (typeof v === "string") { return v > "a"; } return false; }`, /^boolean/],
    ["forOfStr", `export function forOfStr(v) { if (typeof v === "string") { let s = ""; for (const c of v) s += c; return s; } return ""; }`, /^string\b/],
    ["spreadStr", `export function spreadStr(v) { if (typeof v === "string") { return [...v].length; } return 0; }`, /^number \| 0\b/],
    ["destrStr", `export function destrStr(v) { if (typeof v === "string") { const [c] = v; return c; } return 0; }`, /^string \| undefined \| 0\b/],
    ["tmplStr", "export function tmplStr(v) { if (typeof v === \"string\") { return `${v}!`; } return 0; }", /^string \| 0\b/],
    // number 守卫：不可能的 string 臂消失（此前 number | string | 0）
    ["addNum", `export function addNum(v) { if (typeof v === "number") { return v + 1; } return 0; }`, /^number\b/],
  ];

  it.each(faces)("%s：零 L2，签名精确", (name, fnSrc, sigRe) => {
    const r = check(`${NUM_OR_STR}\n${fnSrc}`);
    expect(l2Count(r, name)).toBe(0);
    expect(r.summary.errors).toBe(0);
    expect(sigOf(r, name)).toMatch(sigRe);
  });

  it("假值臂绑补集：typeof !== 'string' 臂内 v + 1 不记 may-throw", () => {
    const r = check(
      `${NUM_OR_STR}\nexport function negArm(v) { if (typeof v !== "string") { return v + 1; } return v.length; }`,
    );
    expect(l2Count(r, "negArm")).toBe(0);
  });

  it("表达式面：三元与 && 右臂同享类型剪枝", () => {
    const r = check(
      `${NUM_OR_STR}\nexport function ternT(v) { return typeof v === "string" ? v + "!" : 0; }\n/** @nudo:contract w numOrStr */\nexport function andT(w) { return typeof w === "string" && w.length > 1; }`,
    );
    expect(l2Count(r)).toBe(0);
    expect(sigOf(r, "ternT")).toMatch(/^string \| 0\b/);
  });

  it("|| 右臂补集：typeof v === 'string' || v < 1 零 L2", () => {
    const r = check(
      `${NUM_OR_STR}\nexport function orT(v) { return typeof v === "string" || v < 1; }`,
    );
    expect(l2Count(r, "orT")).toBe(0);
  });

  it("issue #105：any 入口 typeof 守卫臂内不再记 may-throw（窄化为 prim）", () => {
    // 守卫证明该臂 v 必是 string（v+"!" 全定）；红线移至无守卫形态。
    const r = check(`export function anyAdd(v) { if (typeof v === "string") { return v + "!"; } return 0; }`);
    expect(l2Count(r, "anyAdd")).toBe(0);
  });

  it("假阴性红线：any 入口（无守卫）强转仍记 may-throw", () => {
    // 无 typeof 守卫的 any 操作数：v 可能是 Symbol/1n → 原生 may TypeError，
    // 与 check-gold 的 scale(x) 用例同口径，不得静默放行。
    const r = check(`export function anyAdd(v) { return v + "!"; }`);
    expect(l2Count(r, "anyAdd")).toBeGreaterThan(0);
  });
});

// --- 纯 union 契约的关系运算（判定层成员感知） ----------------------

describe("纯 prim union 关系运算零假 L2", () => {
  it("plainRel：numOrStr > 'a' 不记 may-throw（成员绝不 Symbol）", () => {
    const r = check(`${NUM_OR_STR}\nexport function plainRel(v) { return v > "a"; }`);
    expect(l2Count(r, "plainRel")).toBe(0);
    expect(r.summary.errors).toBe(0);
    expect(sigOf(r, "plainRel")).toMatch(/^boolean\b/);
  });

  it("plainAdd：v + 1 保持无 L2（对照，不变）", () => {
    const r = check(`${NUM_OR_STR}\nexport function plainAdd(v) { return v + 1; }`);
    expect(l2Count(r, "plainAdd")).toBe(0);
  });

  it("拼接形态：v + '!' 无守卫同样零 L2（Bug 23 同判定点）", () => {
    const r = check(`${NUM_OR_STR}\nexport function plainCat(v) { return v + "!"; }`);
    expect(l2Count(r, "plainCat")).toBe(0);
    expect(sigOf(r, "plainCat")).toMatch(/^string\b/);
  });

  it("判定层单测：cmp 对 prim sum 不记效果；obj/any 成员照记", () => {
    const primSum = sumOf([num(), str()]);
    expect(mayThrowKinds(() => cmp("gt", primSum, str()))).toEqual([]);
    const objSum = sumOf([num(), objOf({ a: { value: num() } })]);
    expect(mayThrowKinds(() => cmp("gt", objSum, str())).length).toBeGreaterThan(0);
    expect(mayThrowKinds(() => cmp("gt", anyAbs, str())).length).toBeGreaterThan(0);
    // eq/ne 显式不走守卫（Symbol() === Symbol() 合法）
    expect(mayThrowKinds(() => cmp("eq", primSum, str()))).toEqual([]);
  });

  it("假阴性红线：unknown（无 lit）成员的 sum 保守照记（口径不变）", () => {
    // unknown = 引擎 fail-closed 令牌（可能任何值含 Symbol）——sum 成员里的
    // unknown 令牌仍记 may-throw；顶层 unknown 才按 wave 1 口径豁免。
    const unkSum = sumOf([num(), unknown]);
    expect(mayThrowKinds(() => cmp("gt", unkSum, str())).length).toBeGreaterThan(0);
    expect(mayThrowKinds(() => cmp("gt", unknown, str()))).toEqual([]);
  });
});

// --- 新运行时助手单元语义 ---------------------------------------------------

describe("守卫剪影运行时助手", () => {
  it("$removeNull / $removeUndefined 各剪各的字面量成员", () => {
    const objM = objOf({ v: { value: num() } });
    const s = sumOf([objM, nullLit, undefLit]);
    expect(($removeNull(s)!.shape as { members: Abs[] }).members).toHaveLength(2);
    expect(($removeUndefined(s)!.shape as { members: Abs[] }).members).toHaveLength(2);
    // 双剪后单成员直接返回该成员本身
    expect($removeUndefined($removeNull(s))).toBe(objM);
    // 非 sum / 纯字面量：原样返回（保守）
    expect($removeNull(nullLit)).toBe(nullLit);
    expect($removeUndefined(undefLit)).toBe(undefLit);
    const five = numLit(5);
    expect($removeNull(five)).toBe(five);
  });

  it("$narrowTypeOf：真臂绑匹配成员、假臂绑补集、不可判成员保留", () => {
    const s = sumOf([num(), str()]);
    // 单成员剪余直接返回该成员（与 $removeNullish 同口径）
    expect($narrowTypeOf(s, "string", true)!.shape).toEqual(str().shape);
    expect($narrowTypeOf(s, "string", false)!.shape).toEqual(num().shape);
    // any 成员两侧保留（保守）：keep=true 剔 num 后单成员返回 any 本身；
    // keep=false num 本就不匹配 → 全保留 → 原样 sum
    const withAny = sumOf([num(), anyAbs]);
    expect($narrowTypeOf(withAny, "string", true)!.shape.k).toBe("any");
    expect($narrowTypeOf(withAny, "string", false)!.shape.k).toBe("sum");
    // typeof null === "object"：null-lit 成员匹配 "object" 臂
    const os = sumOf([str(), nullLit]);
    expect($narrowTypeOf(os, "object", true)).toBe(nullLit);
    expect($narrowTypeOf(os, "string", true)!.shape).toEqual(str().shape);
    // 单形态（非 sum）原样返回
    const single = numLit(5);
    expect($narrowTypeOf(single, "string", true)).toBe(single);
    // issue #105：裸 any 事实臂窄化为对应 prim（term/pred/conf 保留）；
    // 补集臂（keep=false）不可表示 → 保留 any；BUG-275：unknown（用户
    // 显式注解 / 引擎令牌）在事实臂同样窄化为对应 prim，补集臂保留
    expect($narrowTypeOf(anyAbs, "string", true)!.shape).toEqual(str().shape);
    expect($narrowTypeOf(anyAbs, "number", true)!.shape).toEqual(num().shape);
    expect($narrowTypeOf(anyAbs, "string", false)).toBe(anyAbs);
    expect($narrowTypeOf(unknown, "string", true)!.shape).toEqual(str().shape);
    expect($narrowTypeOf(unknown, "number", true)!.shape).toEqual(num().shape);
    expect($narrowTypeOf(unknown, "string", false)).toBe(unknown);
    // BUG-433：object / function 事实臂有可表形态——object = 开放对象 ∪ null
    // 字面量（`typeof null === "object"`，无 null 检查时不得排除 null）；
    // function = 可调用形态（元数未知 ⇒ 单一 rest 位）。undefined 无单一
    // Abs 可表 → 保留原值。
    const objNarrow = $narrowTypeOf(anyAbs, "object", true)!;
    expect(objNarrow).not.toBe(anyAbs);
    expect(objNarrow.shape.k).toBe("sum");
    const objMembers = objNarrow.shape.k === "sum" ? objNarrow.shape.members : [];
    expect(objMembers.map((m) => m.shape.k)).toEqual(["obj", "unknown"]);
    expect(objMembers[0]!.shape).toEqual({ k: "obj", slots: {}, open: true });
    expect(objMembers[1]!.term).toEqual(lit(null));
    const fnNarrow = $narrowTypeOf(anyAbs, "function", true)!;
    expect(fnNarrow).not.toBe(anyAbs);
    expect(fnNarrow.shape.k).toBe("fn");
  });

  it("$removeFalsy / $removeMemberFalsy：真值臂剥确定 falsy 的成员，混合域保留，可选槽摘 optional", () => {
    expect(formatAbs($removeFalsy(sumOf([str(), numLit(0), numLit(1)])))).toMatch(/^string \| 1\b/);
    // 混合域的 falsy 部分表达不了 ⇒ 原引用透传；整体确定 falsy ⇒ 原样（臂不可达的保守近似）
    const mixed = sumOf([str(), num()]);
    expect($removeFalsy(mixed)).toBe(mixed);
    const zero = numLit(0);
    expect($removeFalsy(zero)).toBe(zero);
    // 成员：可选槽的 falsy 成员剥掉、optional 摘除（真值 ⇒ 在场）
    const refined = $removeMemberFalsy(
      objOf({ n: { value: sumOf([numLit(0), numLit(2)]), optional: true } }),
      "n",
    );
    const slot = refined.shape.k === "obj" ? refined.shape.slots["n"] : undefined;
    expect(slot?.optional).toBeUndefined();
    expect(formatAbs(slot!.value)).toMatch(/^2\b/);
    // 槽值整体确定 falsy 的联合成员在真值守卫下不可达 ⇒ 剪除
    const pruned = $removeMemberFalsy(
      sumOf([objOf({ k: { value: numLit(0) } }), objOf({ k: { value: num() } })]),
      "k",
    );
    expect(formatAbs(pruned)).toMatch(/^\{ k: number \}/);
  });

  it("守卫识别：nullishGuardOf 粒度 / typeGuardOf 臂", () => {
    expect(nullishGuardOf({ type: "BinaryExpression", operator: "===", left: { type: "Identifier", name: "p" }, right: { type: "NullLiteral" } }))
      .toEqual({ name: "p", arm: "alt", grain: "null" });
    expect(nullishGuardOf({ type: "BinaryExpression", operator: "==", left: { type: "Identifier", name: "p" }, right: { type: "NullLiteral" } }))
      .toEqual({ name: "p", arm: "alt", grain: "nullish" });
    expect(nullishGuardOf({ type: "LogicalExpression", operator: "||", left: { type: "BinaryExpression", operator: "===", left: { type: "Identifier", name: "p" }, right: { type: "NullLiteral" } }, right: { type: "BinaryExpression", operator: "===", left: { type: "Identifier", name: "p" }, right: { type: "Identifier", name: "undefined" } } }))
      .toEqual({ name: "p", arm: "alt", grain: "nullish" });
    expect(nullishGuardOf({ type: "LogicalExpression", operator: "&&", left: { type: "BinaryExpression", operator: "!==", left: { type: "Identifier", name: "p" }, right: { type: "NullLiteral" } }, right: { type: "BinaryExpression", operator: "!==", left: { type: "Identifier", name: "p" }, right: { type: "Identifier", name: "undefined" } } }))
      .toEqual({ name: "p", arm: "cons", grain: "nullish" });
    // 异名复合：保守 undefined
    expect(nullishGuardOf({ type: "LogicalExpression", operator: "||", left: { type: "BinaryExpression", operator: "===", left: { type: "Identifier", name: "p" }, right: { type: "NullLiteral" } }, right: { type: "BinaryExpression", operator: "===", left: { type: "Identifier", name: "q" }, right: { type: "NullLiteral" } } }))
      .toBeUndefined();
    expect(typeGuardOf({ type: "BinaryExpression", operator: "===", left: { type: "UnaryExpression", operator: "typeof", argument: { type: "Identifier", name: "v" } }, right: { type: "StringLiteral", value: "string" } }))
      .toEqual({ name: "v", typeOf: "string", arm: "cons" });
    expect(typeGuardOf({ type: "BinaryExpression", operator: "!==", left: { type: "UnaryExpression", operator: "typeof", argument: { type: "Identifier", name: "v" } }, right: { type: "StringLiteral", value: "number" } }))
      .toEqual({ name: "v", typeOf: "number", arm: "alt" });
    // 字面量在左的对称形态
    expect(typeGuardOf({ type: "BinaryExpression", operator: "===", left: { type: "StringLiteral", value: "function" }, right: { type: "UnaryExpression", operator: "typeof", argument: { type: "Identifier", name: "f" } } }))
      .toEqual({ name: "f", typeOf: "function", arm: "cons" });
    // "undefined" 走 nullish 通道，typeGuardOf 不认
    expect(typeGuardOf({ type: "BinaryExpression", operator: "===", left: { type: "UnaryExpression", operator: "typeof", argument: { type: "Identifier", name: "u" } }, right: { type: "StringLiteral", value: "undefined" } }))
      .toBeUndefined();
  });
});

// --- BUG-275 / 282 / 290 / 291 / 292 / 335 / 363：守卫事实矩阵 ---------

const GUARD_SIDE = `
export const num = number();
export const numOrStr = union(number(), string());
export const memUnion = union(shape({ v: number() }), shape({ v: string() }));
export const inAB = union(shape({ a: number() }), shape({ b: string() }));
export const inABStr = union(shape({ a: string() }), shape({ b: number() }));
export const inABoth = union(shape({ a: number() }), shape({ a: number(), b: string() }));
export const strOrUndef = union(string(), lit(undefined));
export const optStrShape = shape({ a: string().optional() });
export const optNumShape = shape({ a: number().optional() });
`;
const GUARD_OPTS = sidecarOpts("guard-matrix", GUARD_SIDE, "/t/guard-matrix.ts");
const GUARD_IMPORT = `/// @nudo:import { num, numOrStr, memUnion, inAB, inABStr, inABoth, strOrUndef, optStrShape, optNumShape } from "./guard-matrix.nudo.js"\n`;

/** 显式契约播种的入口域（Route A：TS 形参注解不参与） */
function checkTs(src: string) {
  return checkSource("/t/guard-matrix.ts", GUARD_IMPORT + src, pTrue, GUARD_OPTS);
}

describe("typeof 守卫收窄默认入口域（Route A：unknown 注解被忽略）", () => {
  const SRC = `
export function g1(x) { return typeof x === "string" ? x : ""; }
export function g2(x) { if (typeof x === "number") { return x; } return 0; }
`;

  it("check：签名不再把 unknown 带进返回域，零 L2", () => {
    const r = checkTs(SRC);
    expect(l2Count(r, "g1")).toBe(0);
    expect(l2Count(r, "g2")).toBe(0);
    expect(r.summary.errors).toBe(0);
    expect(sigOf(r, "g1")).toMatch(/^string\b/);
    expect(sigOf(r, "g2")).toMatch(/^number\b/);
  });

  it("Abs 面：事实臂窄化为对应 prim，补集臂仍保留 unknown", () => {
    expect($narrowTypeOf(unknown, "string", true)!.shape).toEqual(str().shape);
    expect($narrowTypeOf(unknown, "string", false)).toBe(unknown);
  });
});

describe("typeof 成员目标守卫（typeof o.v）", () => {
  const SRC = `
/**
 * @nudo:contract o memUnion
 */
export function memGuard(o) {
  if (typeof o.v === "number") { return o.v.toFixed(); }
  return o.v;
}
/**
 * @nudo:contract x numOrStr
 */
export function plainGuard(x) {
  if (typeof x === "number") { return x.toFixed(); }
  return x;
}
`;

  it("check：成员目标守卫生效，零 L2 / 返回域 string", () => {
    const r = checkTs(SRC);
    expect(l2Count(r, "memGuard")).toBe(0);
    expect(l2Count(r, "plainGuard")).toBe(0);
    expect(r.summary.errors).toBe(0);
    expect(sigOf(r, "memGuard")).toMatch(/^string\b/);
  });

  it("Abs 面：事实臂把 union 剪到 v:number 臂，补集臂剪到 v:string 臂", () => {
    const u = sumOf([objOf({ v: { value: num() } }), objOf({ v: { value: str() } })]);
    const hit = $narrowTypeOf(u, "number", true, "v");
    expect(hit.shape.k).toBe("obj");
    expect(hit.shape.k === "obj" ? hit.shape.slots.v!.value.shape : undefined).toEqual(num().shape);
    const alt = $narrowTypeOf(u, "number", false, "v");
    expect(alt.shape.k).toBe("obj");
    expect(alt.shape.k === "obj" ? alt.shape.slots.v!.value.shape : undefined).toEqual(str().shape);
  });

  it('运行时：memGuard({v:"s"}) / memGuard({v:1}) 都不抛', () => {
    const exports = runTranspiled(SRC, { mode: "analyze" });
    for (const arg of [objOf({ v: { value: num() } }), objOf({ v: { value: str() } })]) {
      const res = callTranspiledExportFull(exports, "memGuard", [arg] as never);
      expect(formatAbs(res.throws)).toMatch(/^never\b/);
      expect(formatAbs(res.result)).toMatch(/^string\b/);
    }
  });
});

describe("`in` 守卫剪 union 臂", () => {
  const SRC = `
/**
 * @nudo:contract o inAB
 */
export function inNarrow(o) {
  if ("a" in o) { return o.a; }
  return 0;
}
/**
 * @nudo:contract o inABStr
 */
export function inNarrowStr(o) {
  if ("a" in o) { return String(o.a); }
  return "";
}
/**
 * @nudo:contract o inABoth
 */
export function inNarrowBoth(o) {
  if ("a" in o) { return o.a; }
  return 0;
}
`;

  it("check：只含一臂的联合被剪枝（无 unknown / 零 L2）", () => {
    const r = checkTs(SRC);
    expect(l2Count(r, "inNarrow")).toBe(0);
    expect(l2Count(r, "inNarrowStr")).toBe(0);
    expect(l2Count(r, "inNarrowBoth")).toBe(0);
    expect(r.summary.errors).toBe(0);
    expect(r.issues.filter((i) => i.code === "nudo:unknown-inference").length).toBe(0);
    expect(sigOf(r, "inNarrow")).toMatch(/^number\b/);
    expect(sigOf(r, "inNarrowStr")).toMatch(/^string\b/);
  });

  it("Abs 面：$narrowIn 剪缺席 / 在场的联合成员", () => {
    const u = sumOf([objOf({ a: { value: num() } }), objOf({ b: { value: str() } })]);
    expect($narrowIn(u, "a", true).shape).toEqual(objOf({ a: { value: num() } }).shape);
    expect($narrowIn(u, "a", false).shape).toEqual(objOf({ b: { value: str() } }).shape);
    // 两臂都含 a ⇒ 两侧都不剪
    const both = sumOf([
      objOf({ a: { value: num() } }),
      objOf({ a: { value: num() }, b: { value: str() } }),
    ]);
    expect($narrowIn(both, "a", true)).toBe(both);
  });
});

describe("用户定义类型谓词参与调用点收窄", () => {
  const SRC = `
export function isStr(x) { return typeof x === "string"; }
/**
 * @nudo:contract x numOrStr
 */
export function useGuard(x) { return isStr(x) ? x.toUpperCase() : ""; }
/**
 * @nudo:contract x numOrStr
 */
export function useBoolOnly(x) { return isStr(x) ? "yes" : "no"; }
`;

  it("check：isStr(x) 三元真臂把 x 收窄为 string（零 L2）", () => {
    const r = checkTs(SRC);
    expect(l2Count(r, "useGuard")).toBe(0);
    expect(l2Count(r, "useBoolOnly")).toBe(0);
    expect(r.summary.errors).toBe(0);
    expect(sigOf(r, "useGuard")).toMatch(/^string\b/);
    expect(sigOf(r, "isStr")).toMatch(/^boolean\b/);
  });

  it("运行时：合法 string 输入不抛", () => {
    const exports = runTranspiled(SRC, { mode: "analyze" });
    const res = callTranspiledExportFull(exports, "useGuard", [str()] as never);
    expect(formatAbs(res.throws)).toMatch(/^never\b/);
    expect(formatAbs(res.result)).toMatch(/^string\b/);
  });
});

describe("switch (typeof x) case 臂应用 typeof 事实", () => {
  const SRC = `
/**
 * @nudo:contract x numOrStr
 */
export function switchTypeof(x) {
  switch (typeof x) {
    case "string": return x.toUpperCase();
    case "number": return x.toFixed();
    default: return "";
  }
}
/**
 * @nudo:contract x numOrStr
 */
export function ifTypeof(x) {
  if (typeof x === "string") return x.toUpperCase();
  if (typeof x === "number") return x.toFixed();
  return "";
}
`;

  it("check：case 臂按 typeof 收窄（零 L2 / 返回域 string）", () => {
    const r = checkTs(SRC);
    expect(l2Count(r, "switchTypeof")).toBe(0);
    expect(l2Count(r, "ifTypeof")).toBe(0);
    expect(r.summary.errors).toBe(0);
    expect(sigOf(r, "switchTypeof")).toMatch(/^string\b/);
  });

  it("运行时：string / number 输入都走各自臂", () => {
    const exports = runTranspiled(SRC, { mode: "analyze" });
    for (const arg of [str(), num()]) {
      const res = callTranspiledExportFull(exports, "switchTypeof", [arg] as never);
      expect(formatAbs(res.throws)).toMatch(/^never\b/);
      expect(formatAbs(res.result)).toMatch(/^string\b/);
    }
  });
});

describe("fork 隐式 else 接取反守卫", () => {
  const SRC = `
/**
 * @nudo:contract a strOrUndef
 */
export function identWriteThenRead(a) { if (a === undefined) a = "x"; return a.length; }
/**
 * @nudo:contract a strOrUndef
 */
export function bangWriteThenRead(a) { if (!a) a = "x"; return a.length; }
/**
 * @nudo:contract o optStrShape
 */
export function memberLooseWrite(o) { if (o.a == null) o.a = "x"; return o.a.length; }
/**
 * @nudo:contract o optStrShape
 */
export function memberTruthyWrite(o) { if (!o.a) o.a = "x"; return o.a.length; }
/**
 * @nudo:contract a strOrUndef
 */
export function earlyReturnControl(a) { if (a === undefined) return 0; return a.length; }
`;

  it("check：五形态全部 total（零 L2，返回 number）", () => {
    const r = checkTs(SRC);
    for (const name of [
      "identWriteThenRead",
      "bangWriteThenRead",
      "memberLooseWrite",
      "memberTruthyWrite",
      "earlyReturnControl",
    ]) {
      expect(l2Count(r, name), name).toBe(0);
      expect(sigOf(r, name), name).not.toMatch(/never/);
    }
    expect(r.summary.errors).toBe(0);
  });

  it("运行时：undefined 入口补默认值后 length 不抛", () => {
    const exports = runTranspiled(SRC, { mode: "analyze" });
    const res = callTranspiledExportFull(exports, "identWriteThenRead", [undefLit] as never);
    expect(formatAbs(res.throws)).toMatch(/^never\b/);
    expect(formatAbs(res.result)).toMatch(/^(number|1)\b/);
  });
});

describe("成员逻辑赋值写回成员槽", () => {
  const SRC = `
/**
 * @nudo:contract o optNumShape
 */
export function nullishAssign(o) { o.a ??= 5; return o.a; }
/**
 * @nudo:contract o optNumShape
 */
export function logicalOrAssign(o) { o.a ||= 5; return o.a; }
/**
 * @nudo:contract o optNumShape
 */
export function logicalAndAssign(o) { o.a &&= 5; return o.a; }
/**
 * @nudo:contract o optNumShape
 */
export function localNullish(o) { let a = o.a; a ??= 5; return a; }
`;

  it("check：??= / ||= 之后槽型为 number；&&= 保持 number | undefined", () => {
    const r = checkTs(SRC);
    for (const name of ["nullishAssign", "logicalOrAssign", "localNullish"]) {
      expect(sigOf(r, name)).toMatch(/\bnumber\b/);
      expect(sigOf(r, name)).not.toMatch(/\bundefined\b/);
    }
    expect(sigOf(r, "logicalAndAssign")).toMatch(/\bnumber\b/);
    expect(sigOf(r, "logicalAndAssign")).toMatch(/\bundefined\b/);
  });

  it("运行时：空对象入口 ??= / ||= 返回 number", () => {
    const exports = runTranspiled(SRC, { mode: "analyze" });
    const empty = objOf({ a: { value: num(), optional: true } });
    for (const name of ["nullishAssign", "logicalOrAssign"]) {
      const res = callTranspiledExportFull(exports, name, [empty] as never);
      expect(formatAbs(res.result), name).toMatch(/^number\b/);
    }
  });
});

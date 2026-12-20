/**
 * 守卫臂剪影误报回归（issue #118）。
 *
 * 三种守卫形态下 optional 槽 / nullable 参数的属性读、迭代曾误报
 * nudo:entry-may-throw（1.3.10 实测）：
 * 1. 成员真值守卫：`if (report.scorecard) return report.scorecard.grade`
 * ——truthy ⇒ 槽值非 nullish 且槽必在场（optional 摘除），此前
 * `$get` 对 optional 槽 join(value, undef) 导致 `.grade` 撞 undefined
 * 记假 may-throw（`property 'grade' on undefined`）。
 * 2. 复合混合析取：`if (!doc || typeof doc !== 'object') return 'none'`
 * ——穿透臂里 `!doc` 假 ⇒ doc 非 nullish；此前 compositeNullishGuardOf
 * 要求两侧都是同标识符 nullish 守卫，遇 typeof 型右操作数直接放弃，
 * `doc.lockfileVersion` 撞 null 记假（`property … on null`）。
 * 3. 可选链守卫后迭代：`if (!files?.length) return []` ——`files?.length`
 * truthy ⇒ files 非 nullish ⇒ for-of 可迭代；此前不识别
 * OptionalMemberExpression 真值守卫，记假
 * `iteration over possibly non-iterable value`。
 *
 * 修复（#118）：
 * - stmt-predicates.ts：NullishGuard 增 memberKey（单层成员真值守卫，
 * `o.p`/`!o.p`/`o?.p`/`!o?.p`，非计算键 + Identifier 基名）；
 * compositeNullishGuardOf 放宽为单侧成立（另一侧 typeof 守卫/任意谓词
 * 不否定该事实；两侧同为 nullish 守卫但异名仍保守 undefined）。
 * - 新运行时助手 $removeMemberNullish(a, key)：重建 obj slots——槽值剥
 * nullish 成员 + 摘 optional 标记（$get 的 join(value, undef) 消失）；
 * 键缺席/非 obj/裸宿主值透传（与 $removeNullish 同契约）。
 * - 接线：narrowNullishArmThunk 按 memberKey 发射
 * $removeMemberNullish($removeNullish(o), key)；stmt.ts 早退提升路径
 * cons 臂同样剪影（`if (o.p) return o.p.q` 的读在真值臂内）；
 * expr.ts 内联三元经 nullishRemoveCallOf 分发（不再硬编码 $removeNullish）。
 *
 * 控制组（守卫剪影不越界）：无守卫的成员读/基名读/for-of 仍报 L2；
 * `!o.p` 真值臂（o.p falsy——可能是 nullish）内的读不剪仍报；两层嵌套
 * 守卫（`o.p.q` 基名非 Identifier）单层语义下不识别仍报。
 */
import { describe, it, expect } from "vitest";
import { checkSource, pTrue } from "@nudojs/core";
import { l2Count, sigOf, sidecarOpts } from "./nudo-constraints.ts";

/** issue #118 三契约形态（optional 槽 / nullable 基名 / nullable 数组） */
const NUDO_SRC = `
export const reportShape = shape({ scorecard: shape({ grade: string(), totalScore: number() }).optional() });
export const docShape = nullable(shape({ lockfileVersion: number().optional() }));
export const fileArray = nullable(array(string()));
`;

const IMP = `/// @nudo:import { reportShape, docShape, fileArray } from "./std118.nudo.js"\n`;

const opts = sidecarOpts("std118", NUDO_SRC);

const EXTRA_SIDE = `
import {string, number, shape, union, litC as lit, array} from "@nudojs/core";
export const str = string();
export const num = number();
export const strOrUndef = union(string(), lit(undefined));
export const strOrNum = union(string(), number());
export const strOrNumArr = union(string(), array(number()));
export const aStrBnum = shape({ a: string(), b: number() });
export const aNum = shape({ a: number() });
export const nullableA = union(shape({ a: number() }), lit(null));
export const discU = union(
  shape({ kind: lit("a"), a: number() }),
  shape({ kind: lit("b"), b: string() }),
);
export const abNumStr = union(shape({ a: number() }), shape({ b: string() }));
export const mShape = shape({ m: union(string(), number()) });
export const optAorB = union(
  shape({ a: number().optional() }),
  shape({ b: string().optional() }),
);
export const strOrNull = union(string(), lit(null));
export const strOrNullUndef = union(string(), lit(null), lit(undefined));
`;
const extraOpts = sidecarOpts("std118x", EXTRA_SIDE);
const extraImp = `/// @nudo:import { str, num, strOrUndef, strOrNum, strOrNumArr, aStrBnum, aNum, nullableA, discU, abNumStr, mShape, optAorB, strOrNull, strOrNullUndef } from "./std118x.nudo.js"\n`;

function check(src: string) {
  return checkSource("/t/guard-narrow-fp-118.js", IMP + src, pTrue, opts);
}

describe("三守卫形态不再误报 entry-may-throw", () => {
  it("成员真值守卫：optional 槽真值臂内的嵌套读零 L2", () => {
    const r = check(`
/**
 * @nudo:contract report reportShape
 */
export function truthyOptional(report) { if (report.scorecard) return report.scorecard.grade; return '-'; }
`);
    expect(l2Count(r, "truthyOptional")).toBe(0);
    expect(r.summary.errors).toBe(0);
    // 守卫真值臂摘 optional 后 .grade 折 string（此前 "-" throws TypeError）
    expect(sigOf(r, "truthyOptional")).toMatch(/string/);
    expect(sigOf(r, "truthyOptional")).not.toMatch(/throws/);
  });

  it("复合混合析取守卫：穿透臂内基名读零 L2", () => {
    const r = check(`
/**
 * @nudo:contract doc docShape
 */
export function nullGuard(doc) { if (!doc || typeof doc !== 'object') return 'none'; return doc.lockfileVersion === 3 ? 'v3' : 'v2'; }
`);
    expect(l2Count(r, "nullGuard")).toBe(0);
    expect(r.summary.errors).toBe(0);
    expect(sigOf(r, "nullGuard")).toMatch(/^"none" \| "v3" \| "v2"$/);
    // 置信度仍是 exact（`display` 自 起是人类面口径的 shape 渲染，
    // 不再带 `#conf` 段 ⇒ 置信度改看 `conf` 字段）
    expect(r.signatures.find((s) => s.name === "nullGuard")?.conf).toBe("exact");
  });

  it("可选链守卫后迭代：for-of 零 L2", () => {
    const r = check(`
/**
 * @nudo:contract files fileArray
 */
export function iterFiles(files) { if (!files?.length) return []; const out = []; for (const f of files) out.push(f); return out; }
`);
    expect(l2Count(r, "iterFiles")).toBe(0);
    expect(r.summary.errors).toBe(0);
    expect(sigOf(r, "iterFiles")).not.toMatch(/throws/);
  });
});

describe("守卫形态变体（其余接线点）", () => {
  it.each([
    [
      "notMemberEarlyReturn",
      `if (!report.scorecard) return '-'; return report.scorecard.grade;`,
    ],
    [
      "ternaryMember",
      `return report.scorecard ? report.scorecard.grade : '-';`,
    ],
    [
      "ifElseBothArms",
      `if (report.scorecard) { return report.scorecard.grade; } else { return '-'; }`,
    ],
    [
      "andOperand",
      `return report.scorecard && report.scorecard.grade;`,
    ],
    [
      "orOperand",
      `return !report.scorecard || report.scorecard.grade;`,
    ],
    [
      "optChainTruthyArm",
      `if (files?.length) { const out = []; for (const f of files) out.push(f); return out; } return null;`,
    ],
  ])("%s：零 L2、签名无 throws", (name, body) => {
    const filesForm = name === "optChainTruthyArm";
    const contract = filesForm ? `@nudo:contract files fileArray` : `@nudo:contract report reportShape`;
    const param = filesForm ? "files" : "report";
    const r = check(`/**\n * ${contract}\n */\nexport function ${name}(${param}) { ${body} }\n`);
    expect(l2Count(r, name)).toBe(0);
    expect(r.summary.errors).toBe(0);
    expect(sigOf(r, name)).not.toMatch(/throws/);
  });

  it("复合合取单侧成立：`doc == null || typeof …` 穿透臂同样零 L2", () => {
    const r = check(`
/**
 * @nudo:contract doc docShape
 */
export function looseMixed(doc) { if (doc == null || typeof doc !== 'object') return 'none'; return doc.lockfileVersion; }
`);
    expect(l2Count(r, "looseMixed")).toBe(0);
    expect(sigOf(r, "looseMixed")).not.toMatch(/throws/);
  });
});

describe("控制组：守卫剪枝不越界（仍报 entry-may-throw）", () => {
  it("无守卫的 optional 槽嵌套读仍报", () => {
    const r = check(`
/**
 * @nudo:contract report reportShape
 */
export function noGuardMember(report) { return report.scorecard.grade; }
`);
    expect(l2Count(r, "noGuardMember")).toBeGreaterThan(0);
  });

  it("无守卫的 nullable 基名读仍报", () => {
    const r = check(`
/**
 * @nudo:contract doc docShape
 */
export function noGuardBase(doc) { return doc.lockfileVersion === 3 ? 'v3' : 'v2'; }
`);
    expect(l2Count(r, "noGuardBase")).toBeGreaterThan(0);
  });

  it("无守卫的 nullable for-of 仍报", () => {
    const r = check(`
/**
 * @nudo:contract files fileArray
 */
export function noGuardIter(files) { const out = []; for (const f of files) out.push(f); return out; }
`);
    expect(l2Count(r, "noGuardIter")).toBeGreaterThan(0);
  });

  it("`!o.p` 真值臂（槽值 falsy，可能 nullish）内的读不剪仍报", () => {
    const r = check(`
/**
 * @nudo:contract report reportShape
 */
export function falsyArm(report) { if (!report.scorecard) return report.scorecard.grade; return '-'; }
`);
    expect(l2Count(r, "falsyArm")).toBeGreaterThan(0);
  });

  it("两层嵌套守卫（`o.p.q` 基名非 Identifier）单层语义不识别仍报", () => {
    const r = check(`
/**
 * @nudo:contract report reportShape
 */
export function nestedTwoLevel(report) { if (report.scorecard.grade) return report.scorecard.grade; return '?'; }
`);
    expect(l2Count(r, "nestedTwoLevel")).toBeGreaterThan(0);
  });
});

describe("守卫语法通道：instanceof / Array.isArray / asserts / 标识符字面量", () => {
  it("instanceof：any 实参事实臂窄化为类实例，成员读零 L2", () => {
    const r = checkSource(
      "/t/guard-instanceof.ts",
      `class A { length = 1; }
export function inst(x: any): number {
  if (x instanceof A) return x.length;
  return 0;
}
`,
      pTrue,
    );
    expect(r.summary.errors).toBe(0);
    // 实例字段 `length = 1` 的观测是字面量 1；关键是成员读不再 may-throw。
    expect(sigOf(r, "inst")).toMatch(/1 \| 0/);
    expect(sigOf(r, "inst")).not.toMatch(/throws/);
  });

  it("Array.isArray：两臂分别窄化为数组 / 非数组，reduce 与 toUpperCase 均零 L2", () => {
    const r = checkSource(
      "/t/guard-array.js",
      `${extraImp}/**
 * @nudo:contract x strOrNumArr
 */
export function arr(x) {
  if (Array.isArray(x)) return String(x.reduce((a, b) => a + b, 0));
  return x.toUpperCase();
}
`,
      pTrue,
      extraOpts,
    );
    expect(r.summary.errors).toBe(0);
    expect(sigOf(r, "arr")).not.toMatch(/throws/);
  });

  it("Route A：`asserts x is T` 注解被忽略，断言调用不再窄化实参（仍报 L2）", () => {
    const r = checkSource(
      "/t/guard-asserts.js",
      `${extraImp}function assertS(x) {}
/**
 * @nudo:contract x strOrNum
 */
export function use(x) {
  assertS(x);
  return x.toUpperCase();
}
`,
      pTrue,
      extraOpts,
    );
    expect(r.summary.errors).toBe(1);
    expect(l2Count(r, "use")).toBe(1);
    expect(sigOf(r, "use")).toMatch(/throws/);
  });

  it("穷尽字面量 switch（无 default）：no-match 臂不可达，返回域不含 undefined", () => {
    const r = checkSource(
      "/t/guard-exhaustive-switch.ts",
      `export function pick(): number {
  const x = Math.random() > 0.5 ? "a" : "b";
  switch (x) {
    case "a": return 1;
    case "b": return 2;
  }
}
`,
      pTrue,
    );
    expect(r.summary.errors).toBe(0);
    expect(sigOf(r, "pick")).not.toMatch(/undefined/);
  });

  it("`||` 真臂左值非 nullish：返回域与成员读不再带 undefined", () => {
    const r = checkSource(
      "/t/guard-logical-or.js",
      `${extraImp}/**
 * @nudo:contract a strOrUndef
 * @nudo:contract b str
 */
export function orVal(a, b) { return a || b; }
/**
 * @nudo:contract a strOrUndef
 * @nudo:contract b str
 */
export function orLen(a, b) { return (a || b).length; }
`,
      pTrue,
      extraOpts,
    );
    expect(r.summary.errors).toBe(0);
    expect(sigOf(r, "orVal")).toBe("string");
    expect(sigOf(r, "orLen")).not.toMatch(/undefined/);
  });

  it("标识符–字面量等值：事实臂把 k 重绑为字面量，动态下标读按精确键分发", () => {
    const r = checkSource(
      "/t/guard-lit-eq.js",
      `${extraImp}/**
 * @nudo:contract o aStrBnum
 * @nudo:contract k str
 */
export function upperA(o, k) {
  if (k === "a") return o[k].toUpperCase();
  return "";
}
`,
      pTrue,
      extraOpts,
    );
    expect(r.summary.errors).toBe(0);
    expect(sigOf(r, "upperA")).not.toMatch(/throws/);
  });
});

describe("const 守卫别名（TS 4.4 aliased conditions）", () => {
  const ALIAS_SRC = `/**
 * @nudo:contract x strOrNum
 */
export function inline(x) {
  if (typeof x === "string") return x.toUpperCase();
  return String(x);
}
/**
 * @nudo:contract x strOrNum
 */
export function aliased(x) {
  const ok = typeof x === "string";
  if (ok) return x.toUpperCase();
  return String(x);
}
/**
 * @nudo:contract x strOrNum
 */
export function aliasedNeg(x) {
  const bad = typeof x !== "string";
  if (bad) return String(x);
  return x.toUpperCase();
}
/**
 * @nudo:contract o nullableA
 */
export function aliasedNull(o) {
  const has = o !== null;
  if (has) return o.a;
  return 0;
}
`;

  it("typeof / 取反 / nullish 别名按初始化式收窄（零 L2，返回域精确）", () => {
    const r = checkSource("/t/alias-guard.js", extraImp + ALIAS_SRC, pTrue, extraOpts);
    expect(r.summary.errors).toBe(0);
    expect(l2Count(r, "aliased")).toBe(0);
    expect(l2Count(r, "aliasedNeg")).toBe(0);
    expect(l2Count(r, "aliasedNull")).toBe(0);
    expect(sigOf(r, "aliased")).toBe("string");
    expect(sigOf(r, "aliasedNeg")).toBe("string");
    expect(sigOf(r, "aliasedNull")).toBe("number | 0");
  });

  it("取反别名 / 复合别名 / 别名链同样生效", () => {
    const r = checkSource(
      "/t/alias-guard-chain.js",
      `${extraImp}/**
 * @nudo:contract x strOrNum
 */
export function neg(x) {
  const ok = typeof x === "string";
  if (!ok) return String(x);
  return x.toUpperCase();
}
/**
 * @nudo:contract x strOrNum
 */
export function compound(x) {
  const ok = typeof x === "string";
  if (ok && x.length > 0) return x.toUpperCase();
  return String(x);
}
/**
 * @nudo:contract x strOrNum
 */
export function chain(x) {
  const ok = typeof x === "string";
  const notOk = !ok;
  if (notOk) return String(x);
  return x.toUpperCase();
}
/**
 * @nudo:contract x discU
 */
export function aliasedDisc(x) {
  const isA = x.kind === "a";
  if (isA) return x.a;
  return 0;
}
`,
      pTrue,
      extraOpts,
    );
    expect(r.summary.errors).toBe(0);
    expect(l2Count(r, "neg")).toBe(0);
    expect(l2Count(r, "compound")).toBe(0);
    expect(l2Count(r, "chain")).toBe(0);
    expect(l2Count(r, "aliasedDisc")).toBe(0);
    expect(sigOf(r, "aliasedDisc")).toBe("number | 0");
  });

  it("控制组：let 别名 / 初始化式目标被重写 ⇒ 不展开（仍记 L2）", () => {
    const r = checkSource(
      "/t/alias-guard-control.js",
      `${extraImp}/**
 * @nudo:contract x strOrNum
 */
export function aliasedLet(x) {
  let ok = typeof x === "string";
  if (ok) return x.toUpperCase();
  return String(x);
}
/**
 * @nudo:contract x strOrNum
 */
export function aliasedWritten(x) {
  const ok = typeof x === "string";
  x = 5;
  if (ok) return x.toUpperCase();
  return String(x);
}
`,
      pTrue,
      extraOpts,
    );
    expect(l2Count(r, "aliasedLet")).toBe(1);
    expect(l2Count(r, "aliasedWritten")).toBe(1);
  });

  it("函数边界重置：内层同名形参不得被外层别名事实剪影", () => {
    const r = checkSource(
      "/t/alias-guard-boundary.js",
      `${extraImp}/**
 * @nudo:contract x strOrNum
 */
export function boundary(x) {
  const ok = typeof x === "string";
  function inner(x = Math.random()) {
    if (ok) return x.length;
    return 0;
  }
  if (ok) return x.toUpperCase();
  return String(inner(x));
}
`,
      pTrue,
      extraOpts,
    );
    // 内层形参 x 是另一个符号 ⇒ 外层 `ok` 的事实不适用：x.length 仍可能抛
    expect(l2Count(r, "boundary")).toBe(1);
  });

  it("模块顶层的 const 守卫别名同样展开（与函数体同构的顺序链）", () => {
    const r = checkSource(
      "/t/alias-guard-module.js",
      `let x = Date.now() % 2 ? String(Date.now()) : Date.now();
const ok = typeof x === "string";
let top = "t";
if (ok) { top = x.toUpperCase(); } else { top = String(x); }
export function readTop() { return top; }
`,
      pTrue,
    );
    // 改前顶层 `if (ok)` 不展开 ⇒ `x.toUpperCase()` 在 string | number 上记模块级 may-throw
    expect(r.summary.errors).toBe(0);
    expect(sigOf(r, "readTop")).toBe("string");
  });
});

describe("typeof object/function 对 any 的事实臂收窄", () => {
  it("object 事实臂（null 先剪）：in / 成员读 / Object.keys 零 L2", () => {
    const r = checkSource(
      "/t/typeof-shape.ts",
      `export function inAfterObjectAndNull(o: any): boolean {
  if (typeof o === "object" && o !== null) return "x" in o;
  return false;
}
export function memberAfterObjectAndNull(o: any): number {
  if (o !== null && typeof o === "object") return o.length;
  return 0;
}
export function keysAfterObjectAndNull(o: any): number {
  if (typeof o === "object" && o !== null) return Object.keys(o).length;
  return 0;
}
export function nameAfterFunctionGuard(o: any): string {
  if (typeof o === "function") return o.name;
  return "";
}
`,
      pTrue,
    );
    expect(r.summary.errors).toBe(0);
    expect(l2Count(r, "inAfterObjectAndNull")).toBe(0);
    expect(l2Count(r, "memberAfterObjectAndNull")).toBe(0);
    expect(l2Count(r, "keysAfterObjectAndNull")).toBe(0);
    expect(l2Count(r, "nameAfterFunctionGuard")).toBe(0);
    expect(sigOf(r, "nameAfterFunctionGuard")).toBe("string");
  });

  it("控制组：object 事实臂未剪 null 时 `in` 仍可能抛", () => {
    const r = checkSource(
      "/t/typeof-object-null.ts",
      `export function inAfterObjectNoNull(o: any): boolean {
  if (typeof o === "object") return "x" in o;
  return false;
}
`,
      pTrue,
    );
    expect(l2Count(r, "inAfterObjectNoNull")).toBe(1);
  });
});

describe("`as any` 是加宽，不是替换已知域", () => {
  it("已知域上的 any 断言成员读不记假 L2，返回域保留", () => {
    const r = checkSource(
      "/t/as-any.js",
      `${extraImp}/**
 * @nudo:contract o aNum
 */
export function keep(o) { return o.a; }
/**
 * @nudo:contract o aNum
 */
export function cast1(o) { return (o as any).a; }
/**
 * @nudo:contract o aNum
 */
export function cast2(o) { const x = o as any; return x.a; }
`,
      pTrue,
      extraOpts,
    );
    expect(r.summary.errors).toBe(0);
    expect(l2Count(r, "cast1")).toBe(0);
    expect(l2Count(r, "cast2")).toBe(0);
    expect(sigOf(r, "cast1")).toBe("number");
    expect(sigOf(r, "cast2")).toBe("number");
  });

  it("控制组：真可能抛的 any 成员读仍报（不得把 any 断言变成免检）", () => {
    const r = checkSource(
      "/t/as-any-control.ts",
      `export function undefCast(): number { return (undefined as any).x; }
export function declaredAny(o: any): number { return o.x; }
`,
      pTrue,
    );
    expect(l2Count(r, "undefCast")).toBe(1);
    expect(l2Count(r, "declaredAny")).toBe(1);
  });
});

describe("表达式臂（三元 / &&）的 `in` 与成员 typeof 守卫", () => {
  it("三元 / && 臂走 typeNarrowCallOf：零 L2、返回域不污染", () => {
    const r = checkSource(
      "/t/expr-guard.js",
      `${extraImp}/**
 * @nudo:contract x abNumStr
 */
export function inTernary(x) { return "a" in x ? x.a : 0; }
/**
 * @nudo:contract x abNumStr
 */
export function inStringTernary(x) { return "a" in x ? String(x.a) : x.b; }
/**
 * @nudo:contract x mShape
 */
export function memberTernary(x) { return typeof x.m === "string" ? x.m.toUpperCase() : "n"; }
/**
 * @nudo:contract x abNumStr
 */
export function inAnd(x) { return "a" in x && x.a > 0 ? x.a : 0; }
`,
      pTrue,
      extraOpts,
    );
    expect(r.summary.errors).toBe(0);
    expect(l2Count(r, "inStringTernary")).toBe(0);
    expect(l2Count(r, "memberTernary")).toBe(0);
    expect(l2Count(r, "inAnd")).toBe(0);
    expect(sigOf(r, "inTernary")).toBe("number | 0");
    expect(sigOf(r, "inStringTernary")).toBe("string");
    expect(sigOf(r, "memberTernary")).toBe("string");
    // 合取测试式的类型事实进真臂（此前 `typeGuardOf` 对 `A && B` 给 undefined
    // ⇒ 真臂一条事实都没有 ⇒ `x.a` 退 unknown）
    expect(sigOf(r, "inAnd")).toBe("number | 0");
  });

  it("合取测试式的类型事实在带绑定的 fork 路径上同样生效；假臂不拿任何一条（整体为假时无法断定是哪一项不成立）", () => {
    const r = checkSource(
      "/t/expr-guard-bound.js",
      `${extraImp}/**
 * @nudo:contract x abNumStr
 * @nudo:contract y num
 */
export function bound(x, y) { let r = 0; if ("a" in x && x.a > 0) { r = x.a + y; } return r; }
/**
 * @nudo:contract x abNumStr
 * @nudo:contract y num
 */
export function forkTernary(x, y) { let r = y; const picked = "a" in x && x.a > 0 ? (r = x.a, true) : false; return picked ? r : 0; }
/**
 * @nudo:contract x optAorB
 */
export function altOfCompound(x) { return "a" in x && x.a !== undefined ? x.a + 1 : 0; }
`,
      pTrue,
      extraOpts,
    );
    expect(r.summary.errors).toBe(0);
    expect(sigOf(r, "bound")).toBe("number");
    expect(sigOf(r, "forkTernary")).toBe("number | 0");
    expect(l2Count(r, "forkTernary")).toBe(0);
    // 假臂：`x.a` 在 `a` 可选的联合上读 undefined（宽容读），不抛、不并入 unknown
    expect(l2Count(r, "altOfCompound")).toBe(0);
    expect(sigOf(r, "altOfCompound")).not.toMatch(/unknown/);
  });
});

/**
 * JS `typeof` **推断类型谓词**：无返回注解时，单语句 `return typeof x === "…"`
 * 的简单形态按源码事实合成谓词。TS 5.5 的 nullish 形态（`x !== null` 等）
 * 需要形参声明注解给出目标类型——Route A 下注解被剥离，下方单独作为
 * 负向回归：它们不再收窄，显式 `x is T` 注解同样被忽略。
 */
const INFERRED_PREDICATES_POSITIVE = `export function isStrInfer(x) { return typeof x === "string"; }
/**
 * @nudo:contract x strOrNum
 */
export function useInfer(x) { return isStrInfer(x) ? x.length : 0; }
`;

const INFERRED_PREDICATES_ANNOTATION_ONLY = `export function notNullInfer(x: string | null) { return x !== null; }
export function notNullExplicit(x: string | null): x is string { return x !== null; }
export function notUndefInfer(x: string | undefined) { return x !== undefined; }
export function notBothInfer(x: string | null | undefined) { return x != null; }
/**
 * @nudo:contract x strOrNull
 */
export function useNullInfer(x) { return notNullInfer(x) ? x.length : 0; }
/**
 * @nudo:contract x strOrNull
 */
export function useNullExplicit(x) { return notNullExplicit(x) ? x.length : 0; }
/**
 * @nudo:contract x strOrUndef
 */
export function useUndefInfer(x) { return notUndefInfer(x) ? x.length : 0; }
/**
 * @nudo:contract x strOrNullUndef
 */
export function useBothInfer(x) { return notBothInfer(x) ? x.length : 0; }
`;

const INFERRED_PREDICATES_NEGATIVE = `export function eqNullIsNotPredicate(x: string | null) { return x === null; }
/**
 * @nudo:contract x strOrNull
 */
export function useEqNull(x) { return eqNullIsNotPredicate(x) ? x.length : 0; }
export function composite(x: string | null) { return x !== null && x.length > 0; }
/**
 * @nudo:contract x strOrNull
 */
export function useComposite(x) { return composite(x) ? x.length : 0; }
`;

describe("inferred type predicates (TS 5.5 forms)", () => {
  it("narrows at the call site for the JS typeof inferred form", () => {
    const r = checkSource(
      "/t/inferred-predicates.js",
      extraImp + INFERRED_PREDICATES_POSITIVE,
      pTrue,
      extraOpts,
    );

    expect(sigOf(r, "useInfer")).toBe("number | 0");
    expect(l2Count(r, "useInfer")).toBe(0);
    expect(r.summary.errors).toBe(0);
  });

  it("Route A: nullish inferred predicates and explicit `x is T` annotations do not narrow", () => {
    const r = checkSource(
      "/t/inferred-predicates-annotation-only.ts",
      extraImp + INFERRED_PREDICATES_ANNOTATION_ONLY,
      pTrue,
      extraOpts,
    );

    for (const name of ["useNullInfer", "useNullExplicit", "useUndefInfer", "useBothInfer"]) {
      expect(l2Count(r, name), name).toBe(1);
      expect(sigOf(r, name), name).toMatch(/throws/);
    }
    expect(r.summary.errors).toBe(4);
  });

  it("does not invent predicates for === null or composite bodies", () => {
    const r = checkSource(
      "/t/inferred-predicates-negative.ts",
      extraImp + INFERRED_PREDICATES_NEGATIVE,
      pTrue,
      extraOpts,
    );

    expect(l2Count(r, "useEqNull")).toBe(1);
    expect(l2Count(r, "useComposite")).toBe(1);
    expect(sigOf(r, "useEqNull")).toMatch(/throws/);
  });

  it("infers the typeof form for pure JS call sites without annotations", () => {
    const r = checkSource(
      "/t/js-inferred-predicate.js",
      `export function isStringInfer(x) { return typeof x === "string"; }
export function useJsInfer(x) { return isStringInfer(x) ? x.toUpperCase() : ""; }
`,
      pTrue,
    );

    expect(l2Count(r, "useJsInfer")).toBe(0);
    expect(sigOf(r, "useJsInfer")).toBe("string");
    expect(r.summary.errors).toBe(0);
  });

  it("narrows nested inferred predicates by lexical binding and refuses shadowed callees", () => {
    const r = checkSource(
      "/t/nested-inferred-predicate.js",
      `export function applyNested(v) {
  function isNum(x) { return typeof x === "number"; }
  if (isNum(v)) return v.toFixed();
  return "";
}
export function arrowNested(v) {
  const isNum = (x) => typeof x === "number";
  if (isNum(v)) return v.toFixed();
  return "";
}
export function shadowed(isNum, v) {
  if (isNum(v)) return v.toFixed();
  return "";
}
`,
      pTrue,
    );

    expect(l2Count(r, "applyNested")).toBe(0);
    expect(sigOf(r, "applyNested")).toBe("string");
    expect(l2Count(r, "arrowNested")).toBe(0);
    expect(sigOf(r, "arrowNested")).toBe("string");
    expect(l2Count(r, "shadowed")).toBe(1);
    expect(sigOf(r, "shadowed")).toMatch(/throws/);
    expect(r.summary.errors).toBe(1);
  });
});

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
      "/t/guard-array.ts",
      `export function arr(x: string | number[]): string {
  if (Array.isArray(x)) return String(x.reduce((a, b) => a + b, 0));
  return x.toUpperCase();
}
`,
      pTrue,
    );
    expect(r.summary.errors).toBe(0);
    expect(sigOf(r, "arr")).not.toMatch(/throws/);
  });

  it("asserts x is T：断言调用后的路径把实参窄化为 T", () => {
    const r = checkSource(
      "/t/guard-asserts.ts",
      `function assertS(x: unknown): asserts x is string {}
export function use(x: string | number): string {
  assertS(x);
  return x.toUpperCase();
}
`,
      pTrue,
    );
    expect(r.summary.errors).toBe(0);
    expect(sigOf(r, "use")).not.toMatch(/throws/);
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
      "/t/guard-logical-or.ts",
      `export function orVal(a: string | undefined, b: string): string { return a || b; }
export function orLen(a: string | undefined, b: string): number { return (a || b).length; }
`,
      pTrue,
    );
    expect(r.summary.errors).toBe(0);
    expect(sigOf(r, "orVal")).toBe("string");
    expect(sigOf(r, "orLen")).not.toMatch(/undefined/);
  });

  it("标识符–字面量等值：事实臂把 k 重绑为字面量，动态下标读按精确键分发", () => {
    const r = checkSource(
      "/t/guard-lit-eq.ts",
      `export function upperA(o: { a: string; b: number }, k: string): string {
  if (k === "a") return o[k].toUpperCase();
  return "";
}
`,
      pTrue,
    );
    expect(r.summary.errors).toBe(0);
    expect(sigOf(r, "upperA")).not.toMatch(/throws/);
  });
});

describe("const 守卫别名（TS 4.4 aliased conditions）", () => {
  const ALIAS_SRC = `export function inline(x: string | number): string {
  if (typeof x === "string") return x.toUpperCase();
  return String(x);
}
export function aliased(x: string | number): string {
  const ok = typeof x === "string";
  if (ok) return x.toUpperCase();
  return String(x);
}
export function aliasedNeg(x: string | number): string {
  const bad = typeof x !== "string";
  if (bad) return String(x);
  return x.toUpperCase();
}
export function aliasedNull(o: { a: number } | null): number {
  const has = o !== null;
  if (has) return o.a;
  return 0;
}
`;

  it("typeof / 取反 / nullish 别名按初始化式收窄（零 L2，返回域精确）", () => {
    const r = checkSource("/t/alias-guard.ts", ALIAS_SRC, pTrue);
    expect(r.summary.errors).toBe(0);
    expect(l2Count(r, "aliased")).toBe(0);
    expect(l2Count(r, "aliasedNeg")).toBe(0);
    expect(l2Count(r, "aliasedNull")).toBe(0);
    expect(sigOf(r, "aliased")).toBe("string");
    expect(sigOf(r, "aliasedNeg")).toBe("string");
    expect(sigOf(r, "aliasedNull")).toBe("number");
  });

  it("取反别名 / 复合别名 / 别名链同样生效", () => {
    const r = checkSource(
      "/t/alias-guard-chain.ts",
      `export function neg(x: string | number): string {
  const ok = typeof x === "string";
  if (!ok) return String(x);
  return x.toUpperCase();
}
export function compound(x: string | number): string {
  const ok = typeof x === "string";
  if (ok && x.length > 0) return x.toUpperCase();
  return String(x);
}
export function chain(x: string | number): string {
  const ok = typeof x === "string";
  const notOk = !ok;
  if (notOk) return String(x);
  return x.toUpperCase();
}
type U = { kind: "a"; a: number } | { kind: "b"; b: string };
export function aliasedDisc(x: U): number {
  const isA = x.kind === "a";
  if (isA) return x.a;
  return 0;
}
`,
      pTrue,
    );
    expect(r.summary.errors).toBe(0);
    expect(l2Count(r, "neg")).toBe(0);
    expect(l2Count(r, "compound")).toBe(0);
    expect(l2Count(r, "chain")).toBe(0);
    expect(l2Count(r, "aliasedDisc")).toBe(0);
    expect(sigOf(r, "aliasedDisc")).toBe("number");
  });

  it("控制组：let 别名 / 初始化式目标被重写 ⇒ 不展开（仍记 L2）", () => {
    const r = checkSource(
      "/t/alias-guard-control.ts",
      `export function aliasedLet(x: string | number): string {
  let ok = typeof x === "string";
  if (ok) return x.toUpperCase();
  return String(x);
}
export function aliasedWritten(x: string | number): string {
  const ok = typeof x === "string";
  x = 5;
  if (ok) return x.toUpperCase();
  return String(x);
}
`,
      pTrue,
    );
    expect(l2Count(r, "aliasedLet")).toBe(1);
    expect(l2Count(r, "aliasedWritten")).toBe(1);
  });

  it("函数边界重置：内层同名形参不得被外层别名事实剪影", () => {
    const r = checkSource(
      "/t/alias-guard-boundary.ts",
      `export function boundary(x: string | number): string {
  const ok = typeof x === "string";
  function inner(x: string | number): number {
    if (ok) return x.length;
    return 0;
  }
  if (ok) return x.toUpperCase();
  return String(inner(x));
}
`,
      pTrue,
    );
    // 内层形参 x 是另一个符号 ⇒ 外层 `ok` 的事实不适用：x.length 仍可能抛
    expect(l2Count(r, "boundary")).toBe(1);
  });

  it("模块顶层的 const 守卫别名同样展开（与函数体同构的顺序链）", () => {
    const r = checkSource(
      "/t/alias-guard-module.ts",
      `let x: string | number = Date.now() % 2 ? "a" : 1;
const ok = typeof x === "string";
let top: string | number = "t";
if (ok) { top = x.toUpperCase(); } else { top = String(x); }
export function readTop(): string | number { return top; }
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
      "/t/as-any.ts",
      `export function keep(o: { a: number }): number { return o.a; }
export function cast1(o: { a: number }): number { return (o as any).a; }
export function cast2(o: { a: number }): any { const x = o as any; return x.a; }
`,
      pTrue,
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
      "/t/expr-guard.ts",
      `export function inTernary(x: { a: number } | { b: string }): number { return "a" in x ? x.a : 0; }
export function inStringTernary(x: { a: number } | { b: string }): string { return "a" in x ? String(x.a) : x.b; }
export function memberTernary(x: { m: string | number }): string { return typeof x.m === "string" ? x.m.toUpperCase() : "n"; }
export function inAnd(x: { a: number } | { b: string }): number { return "a" in x && x.a > 0 ? x.a : 0; }
`,
      pTrue,
    );
    expect(r.summary.errors).toBe(0);
    expect(l2Count(r, "inStringTernary")).toBe(0);
    expect(l2Count(r, "memberTernary")).toBe(0);
    expect(l2Count(r, "inAnd")).toBe(0);
    expect(sigOf(r, "inTernary")).toBe("number");
    expect(sigOf(r, "inStringTernary")).toBe("string");
    expect(sigOf(r, "memberTernary")).toBe("string");
    // 合取测试式的类型事实进真臂（此前 `typeGuardOf` 对 `A && B` 给 undefined
    // ⇒ 真臂一条事实都没有 ⇒ `x.a` 退 unknown）
    expect(sigOf(r, "inAnd")).toBe("number");
  });

  it("合取测试式的类型事实在带绑定的 fork 路径上同样生效；假臂不拿任何一条（整体为假时无法断定是哪一项不成立）", () => {
    const r = checkSource(
      "/t/expr-guard-bound.ts",
      `export function bound(x: { a: number } | { b: string }, y: number): number { let r = 0; if ("a" in x && x.a > 0) { r = x.a + y; } return r; }
export function forkTernary(x: { a: number } | { b: string }, y: number): number { let r = y; const picked = "a" in x && x.a > 0 ? (r = x.a, true) : false; return picked ? r : 0; }
export function altOfCompound(x: { a?: number } | { b?: string }): number { return "a" in x && x.a !== undefined ? x.a + 1 : 0; }
`,
      pTrue,
    );
    expect(r.summary.errors).toBe(0);
    expect(sigOf(r, "bound")).toBe("number");
    expect(sigOf(r, "forkTernary")).toBe("number");
    expect(l2Count(r, "forkTernary")).toBe(0);
    // 假臂：`x.a` 在 `a` 可选的联合上读 undefined（宽容读），不抛、不并入 unknown
    expect(l2Count(r, "altOfCompound")).toBe(0);
    expect(sigOf(r, "altOfCompound")).not.toMatch(/unknown/);
  });
});

/**
 * TS 5.5 的**推断类型谓词**：无返回注解时，单语句 `return x !== null` /
 * `x !== undefined` / `typeof x === "…"`（含 `!=` 双 nullish）的简单形态按
 * 源码事实合成谓词，与显式 `x is T` 走同一条收窄通道。复合条件 / 取反 /
 * 显式非谓词注解（`: boolean`）保守不猜。
 */
const INFERRED_PREDICATES_POSITIVE = `export function isStrInfer(x: unknown) { return typeof x === "string"; }
export function notNullInfer(x: string | null) { return x !== null; }
export function notNullExplicit(x: string | null): x is string { return x !== null; }
export function notUndefInfer(x: string | undefined) { return x !== undefined; }
export function notBothInfer(x: string | null | undefined) { return x != null; }
export function useInfer(x: unknown) { return isStrInfer(x) ? x.length : 0; }
export function useNullInfer(x: string | null) { return notNullInfer(x) ? x.length : 0; }
export function useNullExplicit(x: string | null) { return notNullExplicit(x) ? x.length : 0; }
export function useUndefInfer(x: string | undefined) { return notUndefInfer(x) ? x.length : 0; }
export function useBothInfer(x: string | null | undefined) { return notBothInfer(x) ? x.length : 0; }
`;

const INFERRED_PREDICATES_NEGATIVE = `export function eqNullIsNotPredicate(x: string | null) { return x === null; }
export function useEqNull(x: string | null) { return eqNullIsNotPredicate(x) ? x.length : 0; }
export function declaredBoolIsNotPredicate(x: string | null): boolean { return x !== null; }
export function useDeclaredBool(x: string | null) { return declaredBoolIsNotPredicate(x) ? x.length : 0; }
export function composite(x: string | null) { return x !== null && x.length > 0; }
export function useComposite(x: string | null) { return composite(x) ? x.length : 0; }
`;

describe("inferred type predicates (TS 5.5 forms)", () => {
  it("narrows at the call site for typeof, nullish inequality and != null initializers", () => {
    const r = checkSource("/t/inferred-predicates.ts", INFERRED_PREDICATES_POSITIVE, pTrue);

    expect(sigOf(r, "useInfer")).toBe("number | 0");
    expect(sigOf(r, "useNullInfer")).toBe("number | 0");
    expect(sigOf(r, "useUndefInfer")).toBe("number | 0");
    expect(sigOf(r, "useBothInfer")).toBe("number | 0");
    expect(sigOf(r, "useNullExplicit")).toBe("number | 0");
    expect(l2Count(r, "useNullInfer")).toBe(0);
    expect(l2Count(r, "useInfer")).toBe(0);
    expect(r.summary.errors).toBe(0);
  });

  it("does not invent predicates for === null, declared boolean or composite bodies", () => {
    const r = checkSource("/t/inferred-predicates-negative.ts", INFERRED_PREDICATES_NEGATIVE, pTrue);

    expect(l2Count(r, "useEqNull")).toBe(1);
    expect(l2Count(r, "useDeclaredBool")).toBe(1);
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
});

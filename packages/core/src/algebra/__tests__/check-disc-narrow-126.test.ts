/**
 * 判别等值守卫臂剪影（issue #126）：`x.key === 'lit'`（`!==` 对偶）事实臂内
 * union 参数剪除判别值域不含该字面量的成员——kind-specific 字段的 index 读
 * （`node.quasis[0]`）不再撞其他臂的 undefined 记假 may-throw。
 *
 * 三态成员分类（$narrowMemberEq / memberEqClass）：
 * - "only"（槽值域恰为 lit，pred ⊢ eq）→ 对偶补集臂剪除；
 * - "never"（值域排除 lit / 形态不容 / 闭 shape 槽缺席 / nullish-lit 成员）
 * → 事实臂剪除；
 * - "may"（typeof-only 域、any/unknown 令牌）→ 双侧保守保留。
 *
 * 边界（诚实残差，文档化）：宽容尾臂 `shape({ type: string() })` 的值域
 * **含**判别字面量（string ⊇ 'TemplateLiteral'）→ 事实臂保守保留，其上
 * 未声明的 index 读字段仍记 1 条 L2——param 值域确实接纳无该字段的值
 * （{type:'TemplateLiteral'} 无 quasis 落尾臂，`quasis[0]` 原生必抛）。
 * TS 同形窄化保留 {type:string} 臂并对其报属性缺失——nudo 的对应物即这条
 * 诚实 may-throw。属性读（宽容）不受影响。
 */
import {describe, it, expect} from "vitest";
import {checkSource, pTrue, string, shape, union, litC as lit, nullable, array, formatAbs} from "@nudojs/core";
import {constraintToEntryAbs, derefConstraint, transpileSource} from "@nudojs/core";
import {$narrowMemberEq} from "../exec/runtime/async.ts";
import {l2Count, sigOf, sidecarOpts} from "./nudo-constraints.ts";

/** 不相交判别联合（TS 判别联合正典形态：两 lit 臂，无 string() 尾臂） */
const DISJOINT_SRC = `
import {string, shape, union, lit, nullable, array} from "@nudojs/core";
const asUnion = union(
  shape({ type: lit('Identifier'), name: string() }),
  shape({ type: lit('TemplateLiteral'),
          expressions: array(shape({})),
          quasis: array(shape({ value: shape({ cooked: string().optional() }) })) }),
);
export const nodeParam = nullable(asUnion);
`;

/** issue 原文侧车：+ string() 宽容尾臂（值域与 lit 臂重叠） */
const CATCHALL_SRC = DISJOINT_SRC.replace(
  ");\nexport const nodeParam",
  "  shape({ type: string() }),\n);\nexport const nodeParam",
);

const IMP = `/// @nudo:import {nodeParam} from "./std126.nudo.js"\n`;

const opts = sidecarOpts("std126", DISJOINT_SRC);

function check(src: string, sidecar: string = DISJOINT_SRC) {
  return checkSource("/t/disc-narrow-126.js", IMP + src, pTrue, sidecarOpts("std126", sidecar));
}

const DISC_SIDE = `
import {string, shape, union, litC as lit, number, boolean} from "@nudojs/core";
export const U = union(
  shape({ kind: lit("a"), a: number() }),
  shape({ kind: lit("b"), b: string() }),
);
export const V = union(
  shape({ kind: lit("a"), a: number() }),
  shape({ kind: lit("b"), b: string() }),
  shape({ kind: lit("c"), c: boolean() }),
);
export const OpenKind = union(
  shape({ kind: lit("a"), a: number() }),
  shape({ kind: string(), b: string() }),
);
`;
const DISC_OPTS = sidecarOpts("std126disc", DISC_SIDE);
const DISC_IMP = `/// @nudo:import { U, V, OpenKind } from "./std126disc.nudo.js"\n`;

const CONTRACT = `/**
 * @nudo:contract node nodeParam
 */
`;

describe("判别等值守卫：issue 原文三形态（不相交判别联合 + nullable）", () => {
  it("三元：null 守卫后 index 读 0 L2、返回域精确", () => {
    const r = check(`${CONTRACT}
export function ternaryForm(node) {
  if (!node) return null;
  return node.type === 'TemplateLiteral' ? node.quasis[0] : null;
}`);
    expect(l2Count(r, "ternaryForm")).toBe(0);
    expect(r.summary.errors).toBe(0);
    expect(sigOf(r, "ternaryForm")).toMatch(/\{ value: \{ cooked\?: string \} \}/);
  });

  it("if 简单形态：早退提升路径同样剪影", () => {
    const r = check(`${CONTRACT}
export function ifSimpleForm(node) {
  if (!node) return null;
  if (node.type === 'TemplateLiteral') {
    return node.quasis[0];
  }
  return null;
}`);
    expect(l2Count(r, "ifSimpleForm")).toBe(0);
    expect(r.summary.errors).toBe(0);
  });

  it("if 复合形态（&& 判别 + 成员真值守卫齐用）", () => {
    const r = check(`${CONTRACT}
export function ifCompoundForm(node) {
  if (!node) return null;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis[0];
  }
  return null;
}`);
    expect(l2Count(r, "ifCompoundForm")).toBe(0);
    expect(r.summary.errors).toBe(0);
  });
});

describe("判别等值守卫：对偶与字面量位置", () => {
  it("!== 早退：穿透臂（eq 事实臂）内 index 读 0 L2", () => {
    const r = check(`${CONTRACT}
export function neqEarly(node) {
  if (!node) return null;
  if (node.type !== 'TemplateLiteral') return null;
  return node.quasis[0];
}`);
    expect(l2Count(r, "neqEarly")).toBe(0);
    expect(r.summary.errors).toBe(0);
  });

  it("字面量在左对称识别：'TemplateLiteral' === node.type", () => {
    const r = check(`${CONTRACT}
export function litLeft(node) {
  if (!node) return null;
  return 'TemplateLiteral' === node.type ? node.quasis[0] : null;
}`);
    expect(l2Count(r, "litLeft")).toBe(0);
    expect(r.summary.errors).toBe(0);
  });

  it("可选链判别 `node?.type === lit`：无 null 守卫也 0 L2（nullish-lit 成员按 never 剪除）", () => {
    const r = check(`${CONTRACT}
export function optChain(node) {
  return node?.type === 'TemplateLiteral' ? node.quasis[0] : null;
}`);
    expect(l2Count(r, "optChain")).toBe(0);
    expect(r.summary.errors).toBe(0);
  });

  it("数字判别字面量：kind === 1 臂内读取 0 L2", () => {
    const numSrc = `
import {string, shape, union, lit, nullable} from "@nudojs/core";
export const nodeParam = nullable(union(
  shape({ kind: lit(1), payload: string() }),
  shape({ kind: lit(2) }),
));`;
    const r = check(`${CONTRACT}
export function numDisc(node) {
  if (!node) return null;
  return node.kind === 1 ? node.payload : null;
}`, numSrc);
    expect(l2Count(r, "numDisc")).toBe(0);
    expect(r.summary.errors).toBe(0);
  });

  it("宽松 == 不识别（强制转换面，宁缺毋假）——不发射剪影", () => {
    const out = transpileSource(
      `export function looseEq(node) { return node.type == 'TemplateLiteral' ? node.quasis[0] : null; }`,
    );
    // import 行恒含运行时名——断言调用形态缺席
    expect(out).not.toContain("$narrowMemberEq(");
  });
});

describe("宽容尾臂边界（重叠值域的诚实残差）", () => {
  it("string() 尾臂值域含判别字面量 → index 读保留恰好 1 条诚实 L2", () => {
    const r = check(`${CONTRACT}
export function catchallIdx(node) {
  if (!node) return null;
  return node.type === 'TemplateLiteral' ? node.quasis[0] : null;
}`, CATCHALL_SRC);
    expect(l2Count(r, "catchallIdx")).toBe(1);
    expect(r.summary.errors).toBe(1);
  });

  it("尾臂在场时属性读仍干净（宽容读不依赖窄化）", () => {
    const r = check(`${CONTRACT}
export function catchallProp(node) {
  if (!node) return null;
  return node.type === 'Identifier' ? node.name : null;
}`, CATCHALL_SRC);
    expect(l2Count(r, "catchallProp")).toBe(0);
    expect(r.summary.errors).toBe(0);
  });
});

describe("接线与运行时单元", () => {
  it("三元转译发射 $narrowMemberEq 影子重绑（事实臂 keep=true）", () => {
    const out = transpileSource(
      `export function g(node) { return node.type === 'TemplateLiteral' ? node.quasis[0] : null; }`,
    );
    expect(out).toContain('$narrowMemberEq(node, "type", "TemplateLiteral", true)');
  });

  it("$narrowMemberEq：事实臂剪 never、补集臂剪 only、单成员塌缩、非 sum 原样", () => {
    const asUnion = union(
      shape({ type: lit("Identifier"), name: string() }),
      shape({ type: lit("TemplateLiteral"), quasis: array(shape({})) }),
      shape({ type: string() }),
    );
    const node = constraintToEntryAbs(derefConstraint(nullable(asUnion) as never), "node") as never;
    const fact = $narrowMemberEq(node, "type", "TemplateLiteral", true);
    // Identifier 臂（eq 'Identifier' ≠ 'TL' → never）与 nullish-lit 成员剪除；
    // TL 臂（only）与 string() 尾臂（may）保留
    expect(formatAbs(fact)).toContain("quasis");
    expect(formatAbs(fact)).not.toContain("name");
    expect(formatAbs(fact)).not.toContain("null");
    const dual = $narrowMemberEq(node, "type", "TemplateLiteral", false);
    // 补集臂：TL 臂（only）剪除；Identifier（never→保留）与尾臂（may）与
    // nullish（never→保留）保留
    expect(formatAbs(dual)).toContain("name");
    expect(formatAbs(dual)).not.toContain("quasis");
    expect(formatAbs(dual)).toContain("null");
    // 单成员剪余直接返回该成员（脱离 sum 包装）
    const two = union(shape({ type: lit("A") }), shape({ type: lit("B") }));
    const twoAbs = constraintToEntryAbs(derefConstraint(two as never), "x") as never;
    const single = $narrowMemberEq(twoAbs, "type", "A", true);
    expect((single as never as { shape: { k: string } }).shape.k).toBe("obj");
    // 无可剪成员（补集臂全员保留 / 无判别事实命中）→ 原样返回（对象同一性）
    const noChange = $narrowMemberEq(node, "type", "A", false);
    expect(noChange).toBe(node);
    // 事实臂剪至尾臂单成员 → obj 塌缩（Identifier/TL/nullish 全 never）
    const collapsed = $narrowMemberEq(node, "type", "A", true);
    expect((collapsed as never as { shape: { k: string } }).shape.k).toBe("obj");
    // 非 sum 单形态原样返回
    const flat = constraintToEntryAbs(derefConstraint(shape({ type: string() }) as never), "x") as never;
    expect($narrowMemberEq(flat, "type", "A", true)).toBe(flat);
  });

  it("守卫名被臂内写（fork 绑定集）时跳过剪影——影子参数不得吞掉臂内写", () => {
    const out = transpileSource(
      `export function h(node) { if (node.type === 'TemplateLiteral') { node = node.quasis; return node[0]; } return null; }`,
    );
    expect(out).not.toContain("$narrowMemberEq(");
  });
});

describe("判别等值：字面量槽（term 判据）", () => {
  it("本地判别联合：事实臂按 term 判 only ⇒ 返回域精确、零 L2", () => {
    const r = checkSource(
      "/t/disc-lit-slot.js",
      `${DISC_IMP}/**
 * @nudo:contract x U
 */
export function disc(x) {
  if (x.kind === "a") return x.a;
  return 0;
}
/**
 * @nudo:contract x U
 */
export function mayThrow(x) {
  if (x.kind === "a") return String(x.a);
  return x.b;
}
/**
 * @nudo:contract x U
 */
export function sw(x) {
  switch (x.kind) { case "a": return x.a; default: return 0; }
}
`,
      pTrue,
      DISC_OPTS,
    );
    expect(r.summary.errors).toBe(0);
    expect(sigOf(r, "disc")).toBe("number | 0");
    expect(sigOf(r, "mayThrow")).not.toMatch(/throws/);
    expect(l2Count(r, "mayThrow")).toBe(0);
    expect(sigOf(r, "sw")).toBe("number | 0");
  });

  it("本地 as const 对象联合（无注解）：同样按字面量槽剪除", () => {
    const r = checkSource(
      "/t/disc-lit-local.ts",
      `export function f(): number {
  const x = Math.random() < 0.5 ? ({ kind: "a", a: 1 } as const) : ({ kind: "b", b: "s" } as const);
  if (x.kind === "a") return x.a;
  return 0;
}
`,
      pTrue,
    );
    expect(r.summary.errors).toBe(0);
    expect(sigOf(r, "f")).toBe("1 | 0");
  });
});

describe("判别等值：补集臂", () => {
  // `x.key === lit` 的另一臂成立 `x.key !== lit` ⇒ 剪掉槽值恰为 lit 的成员。
  // 只有整个测试式恰是一条成员判别等值（可经 const 守卫别名）时才有补集。
  const HEAD = DISC_IMP;
  const check = (body: string): ReturnType<typeof checkSource> =>
    checkSource("/t/disc-complement.js", `${HEAD}${body}`, pTrue, DISC_OPTS);

  it("无 else 的 if 早退：后续路径的成员读精确（不再并入 unknown）", () => {
    const r = check(
      `/**
 * @nudo:contract x U
 */
export function fall(x) { if (x.kind === "a") return "x"; return x.b; }
/**
 * @nudo:contract x U
 */
export function earlyThrow(x) { if (x.kind === "a") throw new Error("a"); return x.b; }
`,
    );
    expect(sigOf(r, "fall")).toBe('"x" | string');
    expect(l2Count(r, "fall")).toBe(0);
    // 后续路径 x.b 精确；唯一的 L2 是显式 throw 本身
    expect(sigOf(r, "earlyThrow")).toBe("string throws Error");
    expect(l2Count(r, "earlyThrow")).toBe(1);
  });

  it("else 臂 / 三元两臂 / const 守卫别名同口径", () => {
    const r = check(
      `/**
 * @nudo:contract x U
 */
export function elseArm(x) { if (x.kind === "a") return String(x.a); else return x.b; }
/**
 * @nudo:contract x U
 */
export function ternary(x) { return x.kind === "a" ? String(x.a) : x.b; }
/**
 * @nudo:contract x U
 */
export function aliased(x) { const isA = x.kind === "a"; if (isA) return "x"; return x.b; }
`,
    );
    expect(sigOf(r, "elseArm"), "elseArm").toBe("string");
    expect(sigOf(r, "ternary"), "ternary").toBe("string");
    expect(sigOf(r, "aliased"), "aliased").toBe('"x" | string');
    for (const name of ["elseArm", "ternary", "aliased"]) {
      expect(l2Count(r, name), name).toBe(0);
    }
    expect(r.summary.errors).toBe(0);
  });

  it("`!==` 守卫的真臂剪掉字面量成员（此前这条臂完全没有窄化）", () => {
    const r = check(
      `/**
 * @nudo:contract x U
 */
export function neg(x) { if (x.kind !== "a") return x.b; return "x"; }
/**
 * @nudo:contract x U
 */
export function ternaryNe(x) { return x.kind !== "a" ? x.b : "x"; }
`,
    );
    expect(sigOf(r, "neg")).toBe('string | "x"');
    expect(sigOf(r, "ternaryNe")).toBe('string | "x"');
    expect(r.summary.errors).toBe(0);
  });

  it("`&&` / `||` 的两臂都由左值真假进入：左值是成员判别等值时另一臂拿到补集", () => {
    const r = check(
      `/**
 * @nudo:contract x U
 */
export function orRight(x) { return x.kind === "a" || x.b; }
/**
 * @nudo:contract x U
 */
export function andRight(x) { return x.kind === "a" && String(x.a); }
`,
    );
    expect(sigOf(r, "orRight")).toBe("boolean | string");
    expect(sigOf(r, "andRight")).toBe("string | boolean");
    expect(r.summary.errors).toBe(0);
  });

  it("链式判别：逐臂剪除后剩余成员精确；非字面量判别域的成员保留", () => {
    const r = checkSource(
      "/t/disc-complement-chain.js",
      `${DISC_IMP}/**
 * @nudo:contract x V
 */
export function chain(x) { if (x.kind === "a") return "A"; if (x.kind === "b") return x.b; return String(x.c); }
/**
 * @nudo:contract x OpenKind
 */
export function openKind(x) { if (x.kind === "a") return "A"; return x.b; }
`,
      pTrue,
      DISC_OPTS,
    );
    expect(sigOf(r, "chain")).toBe('"A" | string');
    expect(sigOf(r, "openKind")).toBe('"A" | string');
    expect(r.summary.errors).toBe(0);
  });

  it("一变量对照：复合测试式不给补集（`A && B` 为假时无法断定是哪一段不成立）", () => {
    const r = check(
      `/**
 * @nudo:contract x U
 */
export function compound(x) { if (x.kind === "a" && x.a > 0) return "pos"; return x.kind === "b" ? x.b : "nonpos"; }
`,
    );
    // 后续路径 x 仍是完整联合：不因为 `x.kind === "a"` 出现在合取里就剪掉 a 成员
    expect(sigOf(r, "compound")).toBe('"pos" | string | "nonpos"');
    expect(r.summary.errors).toBe(0);
  });
});

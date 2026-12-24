/**
 * #69：action-map 物化层单测（kind → 文本编辑；标题区分 fix/silence/review）。
 */
import { describe, it, expect } from "vitest";
import { checkSource, pTrue } from "@nudojs/core";
import {
  addBudgetAnnotation,
  addThrowsAnnotation,
  applyTextEdits,
  materializeAction,
  matchSidecarFnDecl,
  sidecarBindingFor,
  titleKindFor,
  wrapReturnNullable,
} from "../quickfix-edits.ts";

describe("quickfix materialize", () => {
  it("titleKind: draft=fix, entry throws=review, unproven relax=review", () => {
    expect(titleKindFor("nudo:entry-may-throw", { kind: "draft", label: "x" })).toBe("fix");
    expect(titleKindFor("nudo:entry-may-throw", { kind: "relax", label: "x" })).toBe("silence");
    expect(titleKindFor("nudo:unproven-return", { kind: "relax", label: "x" })).toBe("review");
  });

  it("addThrowsAnnotation inserts @nudo:throws into existing JSDoc", () => {
    const src = `/**
 * helper
 */
export function f(n) {
  return n.type;
}
`;
    const r = addThrowsAnnotation(src, "f", "TypeError");
    expect(r).toBeDefined();
    const next = applyTextEdits(src, r!.edits);
    expect(next).toContain("@nudo:throws TypeError");
    expect(next).toContain("helper");
  });

  it("addThrowsAnnotation creates JSDoc when missing", () => {
    const src = `export function f(n) { return n.x; }\n`;
    const r = addThrowsAnnotation(src, "f", "TypeError");
    const next = applyTextEdits(src, r!.edits);
    expect(next).toContain("/**");
    expect(next).toContain("@nudo:throws TypeError");
  });

  it("addThrowsAnnotation expands single-line JSDoc instead of prepending", () => {
    const src = `/** helper */\nexport function f(n) { return n.x; }\n`;
    const r = addThrowsAnnotation(src, "f", "TypeError");
    expect(r).toBeDefined();
    const next = applyTextEdits(src, r!.edits);
    expect(next).toContain("@nudo:throws TypeError");
    expect(next).toContain("helper");
    // 不得把 tag 插到 `/**` 之前
    expect(next.trimStart().startsWith("/**")).toBe(true);
    expect(next).toContain("*/");
  });

  it("wrapReturnNullable wraps the return clause", () => {
    const sc = `export const parseMajor = fn({ range: string() }, number());\n`;
    const next = wrapReturnNullable(sc, "parseMajor");
    expect(next).toContain("nullable(number())");
    expect(next).toContain("fn({ range: string() }");
  });

  it("recursion-truncated: @nudo:budget quickfix only for budget reasons (not cycle)", () => {
    const src = `export function sameArgs(x) { sameArgs(x); return x; }\n`;
    const base = {
      code: "nudo:recursion-truncated",
      fn: "sameArgs",
      file: "/t/a.js",
      source: src,
      sidecarPath: "/t/a.nudo.js",
      action: { kind: "info", label: "raise budget" } as const,
    };
    const budgetPlan = materializeAction({ ...base, reason: "depth" });
    expect(budgetPlan).toBeDefined();
    expect(budgetPlan!.title).toContain("@nudo:budget");
    // cycle 归因：抬预算解不开，不得提供该 quickfix
    expect(materializeAction({ ...base, reason: "cycle" })).toBeUndefined();
  });

  it("recursion-truncated quickfix 带 reason 对应的具体维与值（默认上限 ×2）", () => {
    const src = `export function down(n) { if (n <= 0) { return 0; } return down(n - 1) + 1; }\n`;
    const base = {
      code: "nudo:recursion-truncated",
      fn: "down",
      file: "/t/d.js",
      source: src,
      sidecarPath: "/t/d.nudo.js",
      action: { kind: "info", label: "raise budget" } as const,
    };
    // depth → depth=128；edits 落的注解与 title 同维（scanBudgetDecl 文法）
    const dep = materializeAction({ ...base, reason: "depth" })!;
    expect(dep.title).toContain("@nudo:budget depth=128 on down");
    expect(applyTextEdits(src, dep.edits)).toContain("@nudo:budget depth=128");
    // calls → calls=40000
    const cal = materializeAction({ ...base, reason: "calls" })!;
    expect(cal.title).toContain("@nudo:budget calls=40000 on down");
    expect(applyTextEdits(src, cal.edits)).toContain("@nudo:budget calls=40000");
    // budget（calls+depth 组合）→ 两维都带
    const both = materializeAction({ ...base, reason: "budget" })!;
    expect(both.title).toContain("@nudo:budget calls=40000 depth=128 on down");
    expect(applyTextEdits(src, both.edits)).toContain("@nudo:budget calls=40000 depth=128");
    // BUG-172：suggestion 明确不含 @nudo:budget（depth 已到宿主栈安全线）
    // ⇒ 不下发预算编辑（否则把可判定截断变成 RangeError）。
    expect(
      materializeAction({
        ...base,
        reason: "depth",
        suggestion: "the call-depth budget is already at the host-stack safe ceiling (192)",
      }),
    ).toBeUndefined();
    // 旧载荷（无 reason）→ 维持旧形态 forks=64（additive，不回写历史）
    const legacy = materializeAction({ ...base })!;
    expect(legacy.title).toContain("@nudo:budget forks=64 on down");
    expect(applyTextEdits(src, legacy.edits)).toContain("@nudo:budget forks=64");
  });

  it("@nudo:budget quickfix 的幂等判据按函数：同文件另一函数已有注解时本函数仍得到编辑", () => {
    const src = `/**
 * @nudo:budget depth=128
 */
function alpha(n) {
  return alpha(n);
}

function beta(n) {
  return beta(n);
}
`;
    const beta = addBudgetAnnotation(src, "beta", "depth=128")!;
    expect(beta.edits).toHaveLength(1);
    const next = applyTextEdits(src, beta.edits);
    // 落在 beta 自己的声明上方（附着 JSDoc），alpha 的注解没有被重复插入
    expect(next).toContain("@nudo:budget depth=128\n */\nfunction beta(");
    expect(next.match(/@nudo:budget/g)).toHaveLength(2);
    // 已带注解的函数：幂等空编辑
    expect(addBudgetAnnotation(src, "alpha", "depth=128")).toEqual({ edits: [] });
  });

  it("materialize 不为已带 @nudo:budget 的函数下发带标题的空动作", () => {
    const src = `/** @nudo:budget depth=128 */\nfunction alpha(n) {\n  return alpha(n);\n}\n`;
    const plan = materializeAction({
      code: "nudo:recursion-truncated",
      fn: "alpha",
      file: "/t/a.js",
      source: src,
      sidecarPath: "/t/a.nudo.js",
      action: { kind: "info", label: "raise budget" } as const,
      reason: "depth",
    });
    expect(plan).toBeUndefined();
  });

  it("addBudgetAnnotation 把 tag 落进该函数既有的 JSDoc，而不是另起一个块", () => {
    // 单行 JSDoc：展开成块再追加
    const single = `/** helper */\nexport function f(n) {\n  return f(n);\n}\n`;
    const one = applyTextEdits(single, addBudgetAnnotation(single, "f", "depth=128")!.edits);
    expect(one.trimStart().startsWith("/**")).toBe(true);
    expect(one).toContain(" * helper\n");
    expect(one).toContain(" * @nudo:budget depth=128\n */\nexport function f(");
    // 多行 JSDoc：tag 进同一个块（原 JSDoc 里的指令不脱附）
    const multi = `/**\n * helper\n */\nexport function g(n) {\n  return g(n);\n}\n`;
    const two = applyTextEdits(multi, addBudgetAnnotation(multi, "g", "depth=128")!.edits);
    expect(two).toBe(
      "/**\n * helper\n * @nudo:budget depth=128\n */\nexport function g(n) {\n  return g(n);\n}\n",
    );
  });

  it("materialize entry-may-throw draft: source body-read is enough (no empty shape)", () => {
    // 诊断未带 body-read 时仍可从源码用法推断并生成 shape（非 command-only）
    const src = `export function staticName(node) {
  return node.type === "x" ? node.name : null;
}
`;
    const plan = materializeAction({
      code: "nudo:entry-may-throw",
      fn: "staticName",
      file: "/t/a.js",
      source: src,
      sidecarPath: "/t/a.nudo.js",
      action: {
        kind: "draft",
        command: "nudo contract --draft",
        label: "narrow the entry",
      },
    });
    expect(plan?.titleKind).toBe("fix");
    expect(plan?.sidecar?.newText).toContain("shape({");
    expect(plan?.sidecar?.newText).not.toContain("shape({})");
    expect(plan?.sidecar?.newText).toContain("type: string()");
  });

  it("materialize entry-may-throw draft with body-read emits inferred types (not empty / not fake string)", () => {
    const src = `export function staticName(node) {
  return node.type === "Identifier" ? node.name : null;
}
`;
    const plan = materializeAction({
      code: "nudo:entry-may-throw",
      fn: "staticName",
      file: "/t/a.js",
      source: src,
      sidecarPath: "/t/a.nudo.js",
      action: { kind: "draft", label: "x" },
      suggestion: "property 'type' on any  /* body-read { type, name } */",
    });
    expect(plan?.sidecar?.newText).toContain("shape({");
    expect(plan?.sidecar?.newText).toContain("type: string()");
    // name 无用法证据 → any()（不得武断 string()）
    expect(plan?.sidecar?.newText).toContain("name: any()");
    expect(plan?.sidecar?.newText).not.toContain("shape({ })");
    expect(plan?.sidecar?.newText).not.toContain("shape({})");
    expect(plan?.title).toContain("string()");
  });

  it("body-read without type evidence fills any() not string()", () => {
    const src = `export function pick(node) {
  return node.type;
}
`;
    const plan = materializeAction({
      code: "nudo:entry-may-throw",
      fn: "pick",
      file: "/t/a.js",
      source: src,
      sidecarPath: "/t/a.nudo.js",
      action: { kind: "draft", label: "x" },
      suggestion: "/* body-read { type } */",
    });
    expect(plan?.sidecar?.newText).toContain("type: any()");
  });

  // —— fix-12：数组方法接收者契约（array(shape(…))）+ 验证门 ——
  it("reduce receiver quickfix emits array(shape(…)) + scalar tax and clears L2 → [fix]", () => {
    const src = `export function subtotal(items, tax) {
  return items.reduce((s, i) => s + i.price * i.qty, 0) * (1 + tax);
}
`;
    const plan = materializeAction({
      code: "nudo:entry-may-throw",
      fn: "subtotal",
      file: "/t/a.js",
      source: src,
      sidecarPath: "/t/a.nudo.js",
      action: { kind: "draft", label: "x" },
      suggestion: "property 'reduce' on any",
    });
    // 数组方法读不是字段读
    expect(plan?.sidecar?.newText).not.toContain("reduce:");
    expect(plan?.titleKind).toBe("fix");
    expect(plan?.sidecar?.newText).toContain(
      "fn({ items: array(shape({ price: number(), qty: number() })), tax: number() })",
    );
    // 写盘后 L2 消失（quickfix 内部验证门同一判据，此处显式复检）
    const r = checkSource("/t/a.js", src, pTrue, {
      loadModule: () => plan!.sidecar!.newText,
      fromFile: "/t/a.js",
    });
    expect(
      r.issues.some((i) => i.code === "nudo:entry-may-throw" && i.fn === "subtotal"),
    ).toBe(false);
  });

  it("engine cannot prove total → downgrade [review] (never auto-apply a half fix)", () => {
    // i.date 是 any 被继续调用：array(any()) 证不出 total
    const src = `export function fmt(items) {
  return items.map((i) => i.date.toISOString()).join(", ");
}
`;
    const plan = materializeAction({
      code: "nudo:entry-may-throw",
      fn: "fmt",
      file: "/t/a.js",
      source: src,
      sidecarPath: "/t/a.nudo.js",
      action: { kind: "draft", label: "x" },
      suggestion: "property 'map' on any",
    });
    expect(plan?.titleKind).toBe("review");
    expect(plan?.title).toContain("engine cannot prove total");
    // 方法读进元素 shape（date.toISOString 读位无证据 → any()），
    // any 字段被继续调用 → 引擎证不出 total，验证门降级
    expect(plan?.sidecar?.newText).toContain(
      "items: array(shape({ date: shape({ toISOString: any() }) }))",
    );
  });

  it("map/filter receiver → array(shape(…)) [fix]", () => {
    const src = `export function adultIds(users) {
  return users.filter((u) => u.age >= 18).map((u) => u.id * 1).join(",");
}
`;
    const plan = materializeAction({
      code: "nudo:entry-may-throw",
      fn: "adultIds",
      file: "/t/a.js",
      source: src,
      sidecarPath: "/t/a.nudo.js",
      action: { kind: "draft", label: "x" },
      suggestion: "property 'filter' on any",
    });
    expect(plan?.titleKind).toBe("fix");
    expect(plan?.sidecar?.newText).toContain(
      "fn({ users: array(shape({ age: number(), id: number() })) })",
    );
  });

  it("single-param items-only emit stays [review] when tax arithmetic keeps L2 red", () => {
    // tax 无证据位不发射：`1 + tax` 仍可能 throw → 验证门降级
    const src = `export function subtotal(items, tax) {
  return items.reduce((s, i) => s + i.price, 0) + tax * 2;
}
`;
    const plan = materializeAction({
      code: "nudo:entry-may-throw",
      fn: "subtotal",
      file: "/t/a.js",
      source: src,
      sidecarPath: "/t/a.nudo.js",
      action: { kind: "draft", label: "x" },
      suggestion: "property 'reduce' on any",
    });
    expect(plan?.titleKind).toBe("review");
    // `s + i.price`：+ 两侧无数字字面量（string concat 二义）→ price any()
    expect(plan?.sidecar?.newText).toContain("items: array(shape({ price: any() }))");
    // tax 乘法 → number()，逐位发射，但仍降级（引擎侧 total 判定说了算）
    expect(plan?.sidecar?.newText).toContain("tax: number()");
  });

  // #76 缺口 A/C：嵌套成员读取 → 生成嵌套 shape。
  // 中间环写 any() 会让"读它的属性"继续记 may-throw（动作自废），
  // 且重复请求应给出覆盖嵌套路径的文本（而非同一条扁平 any()）。
  it("nested member reads materialize as nested shapes (intermediates never any())", () => {
    const src = `export function locLine(node) {
  return node.loc.start.line;
}
export function propType(node) {
  return node.property.type;
}
`;
    for (const [fn, expected] of [
      ["locLine", "shape({ loc: shape({ start: shape({ line: any() }) }) })"],
      ["propType", "shape({ property: shape({ type: any() }) })"],
    ] as const) {
      const plan = materializeAction({
        code: "nudo:entry-may-throw",
        fn,
        file: "/t/a.js",
        source: src,
        sidecarPath: "/t/a.nudo.js",
        action: { kind: "draft", label: "x" },
      });
      expect(plan?.sidecar?.newText).toContain(expected);
      // 中间环不得写 any()（loc/property 是对象，不是无约束值）
      expect(plan?.sidecar?.newText).not.toContain("loc: any()");
      expect(plan?.sidecar?.newText).not.toContain("property: any()");
    }
  });
});

describe("DESIGN-003 alias-form sidecar (identity = exported name)", () => {
  const ALIAS_CLS =
    `// @generated by nudo — do not edit\n` +
    `const _nudo_1 = fn({ x: number() }, number());\n` +
    `export { _nudo_1 as class };\n`;
  const ALIAS_STR =
    `// @generated by nudo — do not edit\n` +
    `const _nudo_1 = fn({ x: number() }, number());\n` +
    `export { _nudo_1 as "a-b" };\n`;

  it("sidecarBindingFor resolves alias clauses incl. string names", () => {
    expect(sidecarBindingFor(ALIAS_CLS, "class")).toBe("_nudo_1");
    expect(sidecarBindingFor(ALIAS_STR, "a-b")).toBe("_nudo_1");
    // 直发段不是别名形态 → undefined（身份=绑定名，调用方按直发处理）
    expect(sidecarBindingFor("export const add2 = fn({ x: number() });\n", "add2")).toBeUndefined();
    // 未知名 → undefined
    expect(sidecarBindingFor(ALIAS_CLS, "toString")).toBeUndefined();
  });

  it("sidecarBindingFor resolves quoted names containing , or } (F6 quote-aware scan)", () => {
    // 触发机制：写出面 exportNameRepr 对非标识符导出名发射 JSON 引号串
    // （`export { _nudo_1 as "a,b" }` 是合法产物）；修复前读取面正则
    // `\{([^}]*)\}` 在引号内 `}` 提前截断、split(",") 切进引号内逗号 →
    // 返回 undefined，wrapReturnNullable 等 quickfix 静默 no-op。
    const COMMA =
      `// @generated by nudo — do not edit\n` +
      `const _nudo_1 = fn({ x: number() }, number());\n` +
      `export { _nudo_1 as "a,b" };\n`;
    const BRACE =
      `// @generated by nudo — do not edit\n` +
      `const _nudo_1 = fn({ x: number() }, number());\n` +
      `export { _nudo_1 as "a}b" };\n`;
    expect(sidecarBindingFor(COMMA, "a,b")).toBe("_nudo_1");
    expect(sidecarBindingFor(BRACE, "a}b")).toBe("_nudo_1");
    // matchSidecarFnDecl 经 binding 回落同口径可用（修复前 undefined）
    expect(matchSidecarFnDecl(COMMA, "a,b")).toBeDefined();
    // 引号内逗号不切断兄弟 specifier：同子句后续别名仍可解析
    const SIBLING =
      `const _nudo_1 = fn(number(), number());\n` +
      `const _nudo_2 = fn(number(), number());\n` +
      `export { _nudo_1 as "a,b", _nudo_2 as c };\n`;
    expect(sidecarBindingFor(SIBLING, "c")).toBe("_nudo_2");
  });

  it("matchSidecarFnDecl locates alias-form declaration by exported name", () => {
    const r = matchSidecarFnDecl(ALIAS_CLS, "class");
    expect(r).toBeDefined();
    // start 指向绑定表达式（消费方 slice start..闭括号 即可取到 fn(...) 调用）
    expect(ALIAS_CLS.slice(r!.start, r!.start + 13)).toBe("_nudo_1 = fn(");
    // 字符串导出名同口径
    expect(matchSidecarFnDecl(ALIAS_STR, "a-b")).toBeDefined();
  });

  it("wrapReturnNullable edits the return slot inside an alias const", () => {
    const next = wrapReturnNullable(ALIAS_CLS, "class");
    expect(next).toBeDefined();
    expect(next).toContain("nullable(number())");
    // 别名段身份不被改写：导出子句保持 class
    expect(next).toContain("export { _nudo_1 as class };");
  });

  it("contract-lint format materializes sidecar metadata canonicalization as [fix]", () => {
    const sidecar = `// @generated by nudo — do not edit
//source:lib.js:add
export const add = fn({ x: number() }, number());
`;
    const plan = materializeAction({
      code: "nudo:contract-lint",
      file: "/t/lib.js",
      source: "export function add(x) { return x; }\n",
      sidecarText: sidecar,
      sidecarPath: "/t/lib.nudo.js",
      action: { kind: "format", label: "canonicalize metadata" },
    });
    expect(plan, "format action must materialize").toBeDefined();
    expect(plan!.titleKind).toBe("fix");
    expect(plan!.sidecar?.path).toBe("/t/lib.nudo.js");
    expect(plan!.sidecar?.newText).toContain(
      "// @generated by nudo — do not edit; regenerate with `nudo contract --emit`",
    );
    expect(plan!.sidecar?.newText).toContain("// source: lib.js:add");
    // already-canonical metadata ⇒ nothing to materialize
    const same = materializeAction({
      code: "nudo:contract-lint",
      file: "/t/lib.js",
      source: "export function add(x) { return x; }\n",
      sidecarText: plan!.sidecar!.newText,
      sidecarPath: "/t/lib.nudo.js",
      action: { kind: "format", label: "canonicalize metadata" },
    });
    expect(same).toBeUndefined();
  });

  it("contract-param-mismatch relax renames the sidecar key when unambiguous", () => {
    const source = "export function greet(name) {\n  return name;\n}\n";
    const sidecar = `import { fn, string } from "@nudojs/core";\nexport const greet = fn({ who: string() }, string());\n`;
    const input = {
      code: "nudo:contract-param-mismatch",
      fn: "greet",
      file: "/t/lib.js",
      source,
      sidecarText: sidecar,
      sidecarPath: "/t/lib.nudo.js",
      action: { kind: "relax" as const, label: "rename the contract parameter" },
      actual: "who",
      expected: "name",
    };
    const plan = materializeAction(input);
    expect(plan, "param rename must materialize").toBeDefined();
    expect(plan!.titleKind).toBe("fix");
    expect(plan!.sidecar?.newText).toContain("fn({ name: string() }");
    expect(plan!.sidecar?.newText).not.toContain("who:");
    // ambiguous formal list (two unused candidates) ⇒ no guess
    expect(
      materializeAction({ ...input, expected: "name, other" }),
    ).toBeUndefined();
    // multiple mismatched names ⇒ no guess
    expect(
      materializeAction({ ...input, actual: "who, what" }),
    ).toBeUndefined();
  });
});

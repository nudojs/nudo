/**
 * issue #158：调用截断归因（cycle ≠ 预算）+ check --json budget 块 B 路径可观测。
 * - cycle（同 name+arg 指纹已在栈上）：文案/suggestion/action 不得指向抬预算
 * - depth / calls：真预算——@nudo:budget 可抬，指明可抬的维
 * - stats：B 命名调用截断必须进 truncated/evalCallTruncated/reasons——
 * `truncated:false` 与 nudo:recursion-truncated 不得共存
 */
import { describe, it, expect, afterEach } from "vitest";
import {
  checkSource,
  pTrue,
  serializeCheckJson,
  serializeCheckJsonMulti,
  formatCheckReport,
  actionsForIssue,
  runTranspiled,
  callTranspiledExportFull,
  resetEvalCallBudget,
  $lit,
  abs,
  makeSum,
  type Abs,
} from "@nudojs/core";
import {
  MAX_UNION_WIDTH,
  UNION_TRUNCATION_LABEL,
  setAbsTruncationCollector,
  resetAbsCallBudget,
  enterCall,
  exitCall,
  withFnBudgetOverride,
  withEvalBudgetOverride,
  getAbsCallBudgetStats,
} from "@nudojs/core/internal";
import { sub } from "../arithmetic.ts";
import { app, v, lit } from "../term.ts";

afterEach(() => {
  resetAbsCallBudget();
  resetEvalCallBudget();
  setAbsTruncationCollector(null);
});

describe("A enterCall 归因：cycle 先于 depth/calls", () => {
  it("同 key 二次进入报 cycle；超深度报 depth；超总量报 calls", () => {
    const seen: Array<{ label: string; reason?: string }> = [];
    setAbsTruncationCollector((label, reason) => seen.push({ label, reason }));
    resetAbsCallBudget();

    // cycle：同 key 二次进入（深度/总调用都远未超限）
    expect(enterCall("k|f|x", "f")).toBe(true);
    expect(enterCall("k|f|x", "f")).toBe(false);
    expect(seen.at(-1)).toEqual({ label: "f", reason: "cycle" });
    exitCall();

    // depth：不同 key，深度 1 封顶
    withFnBudgetOverride({ depth: 1 }, () => {
      expect(enterCall("k|g|a", "g")).toBe(true);
      expect(enterCall("k|g|b", "h")).toBe(false);
      expect(seen.at(-1)).toEqual({ label: "h", reason: "depth" });
      exitCall();
    });

    // calls：总调用 1 封顶（前面已计入 ≥2 次成功进入）
    withFnBudgetOverride({ calls: 1, depth: 64 }, () => {
      expect(enterCall("k|i|1", "i")).toBe(false);
      expect(seen.at(-1)).toEqual({ label: "i", reason: "calls" });
    });

    const stats = getAbsCallBudgetStats();
    expect(stats.reasons).toContain("cycle");
    expect(stats.reasons).toContain("depth");
    expect(stats.reasons).toContain("calls");
    expect(stats.cycleTruncated).toBe(true);
    expect(stats.callTruncated).toBe(true);
    expect(stats.truncated).toBe(true);
  });
});

describe("B evalEnterCall 归因", () => {
  it("同抽象实参自递归 → cycle（collector 带原因，stats 不再自相矛盾）", () => {
    const seen: Array<{ label: string; reason?: string }> = [];
    setAbsTruncationCollector((label, reason) => seen.push({ label, reason }));
    resetAbsCallBudget();
    resetEvalCallBudget();

    const src = `export function sameArgs(x) { sameArgs(x); return x; }`;
    const run = runTranspiled(src, { mode: "analyze" });
    // 返回值是形参本身（不依赖被截断的内层调用），外层帧 conf 可以仍是
    // exact——截断事实以 collector / stats 为准
    callTranspiledExportFull(run, "sameArgs", [$lit(1)] as never[]);
    expect(seen.some((s) => s.label === "sameArgs" && s.reason === "cycle")).toBe(true);

    const stats = getAbsCallBudgetStats();
    expect(stats.evalCallTruncated).toBe(true);
    expect(stats.cycleTruncated).toBe(true);
    // #158 核心：B 截断必须让 truncated=true（旧口径此处恒 false）
    expect(stats.truncated).toBe(true);
    expect(stats.reasons).toContain("cycle");
    expect(stats.evalCalls).toBeGreaterThan(0);
    expect(stats.evalCalls).toBeLessThanOrEqual(stats.maxEvalCalls);
  });

  it("实参逐层变化 + 深度封顶 → depth（@nudo:budget 可抬）", () => {
    const seen: Array<{ label: string; reason?: string }> = [];
    setAbsTruncationCollector((label, reason) => seen.push({ label, reason }));
    resetAbsCallBudget();
    resetEvalCallBudget();

    const src = `export function down(n) { if (n <= 0) { return 0; } return down(n - 1); }`;
    const run = runTranspiled(src, { mode: "analyze" });
    withEvalBudgetOverride({ depth: 1 }, () => {
      const r = callTranspiledExportFull(run, "down", [$lit(3)] as never[]);
      expect(r.result.conf).toBe("opaque");
    });
    expect(seen.some((s) => s.label === "down" && s.reason === "depth")).toBe(true);
    expect(getAbsCallBudgetStats().reasons).toContain("depth");
  });
});

describe("check 面：归因文案 + budget 块自洽", () => {
  const CYC_SRC = `export function sameArgs(x) { sameArgs(x); return x; }\n`;

  it("sameArgs 报 call cycle（不再是 depth/size budget），budget.truncated=true", () => {
    const r = checkSource("/t/cyc158.js", CYC_SRC, pTrue);
    const issue = r.issues.find((i) => i.code === "nudo:recursion-truncated");
    expect(issue).toBeDefined();
    expect(issue!.reason).toBe("cycle");
    expect(issue!.message).toContain("call cycle");
    expect(issue!.message).not.toContain("depth/size budget");
    expect(issue!.suggestion).toContain("will not change this");
    // #158 自洽不变量：有 recursion-truncated ⇒ budget.truncated
    expect(r.budget!.truncated).toBe(true);
    expect(r.budget!.evalCallTruncated).toBe(true);
    expect(r.budget!.cycleTruncated).toBe(true);
    expect(r.budget!.reasons).toContain("cycle");
    expect(r.budget!.evalCalls).toBeGreaterThan(0);
  });

  it("check --json wire：issue.reason + budget 块 B 路径字段", () => {
    const json = serializeCheckJson(checkSource("/t/cyc158-json.js", CYC_SRC, pTrue));
    const issue = json.issues.find((i) => i.code === "nudo:recursion-truncated");
    expect(issue).toBeDefined();
    expect(issue!.reason).toBe("cycle");
    expect(json.budget!.truncated).toBe(true);
    expect(json.budget!.evalCallTruncated).toBe(true);
    expect(json.budget!.cycleTruncated).toBe(true);
    expect(json.budget!.reasons).toContain("cycle");
    expect(json.budget!.evalCalls).toBeGreaterThan(0);
    // 多文件信封同样聚合 B 截断
    const multi = serializeCheckJsonMulti([json]);
    expect(multi.summary.budgetTruncated).toBe(true);
    expect(multi.budget!.evalCallTruncated).toBe(true);
  });

  it("具体深递归报 call-depth budget（reason=depth，建议指明 depth 维）", () => {
    const src = `export function down(n) { if (n <= 0) { return 0; } return down(n - 1); }\ndown(100);\n`;
    const r = checkSource("/t/depth158.js", src, pTrue);
    const issue = r.issues.find((i) => i.code === "nudo:recursion-truncated");
    expect(issue).toBeDefined();
    expect(issue!.reason).toBe("depth");
    expect(issue!.message).toContain("call-depth budget");
    expect(issue!.suggestion).toContain("@nudo:budget depth=");
    expect(r.budget!.reasons).toContain("depth");
  });

  it("人类面 budget 块：cycle 归因（非预算）+ cycle 提示，不打未触发的 eval calls 计数", () => {
    const text = formatCheckReport(checkSource("/t/cyc158-fmt.js", CYC_SRC, pTrue));
    // #health-budget：归因只打真正触发的那条预算——cycle 不是预算，
    // 打「非预算」标签而非计数段（cycle 截断 ≠ eval calls 到顶）
    expect(text).toContain("call cycle — not a budget limit");
    expect(text).toContain("call cycles");
    expect(text).not.toContain("eval calls");
  });

  it("actionsForIssue 按 reason 分流：cycle 不指向抬预算", () => {
    const cyc = actionsForIssue({ code: "nudo:recursion-truncated", reason: "cycle" });
    expect(cyc[0]!.label).toContain("cannot lift");
    const dep = actionsForIssue({ code: "nudo:recursion-truncated", reason: "depth" });
    expect(dep[0]!.label).toContain("@nudo:budget depth");
    // BUG-171：可落盘的预算调整必须是 adjust（CLI --fix / LSP 只跳过 info）
    expect(dep[0]!.kind).toBe("adjust");
    const cal = actionsForIssue({ code: "nudo:recursion-truncated", reason: "calls" });
    expect(cal[0]!.label).toContain("@nudo:budget calls");
    expect(cal[0]!.kind).toBe("adjust");
    // BUG-172：已到宿主栈安全线（suggestion 不含 @nudo:budget）⇒ 不下发 adjust
    const capped = actionsForIssue({
      code: "nudo:recursion-truncated",
      reason: "depth",
      suggestion: "the call-depth budget is already at the host-stack safe ceiling (192)",
    });
    expect(capped[0]!.kind).toBe("info");
  });
});

describe("后续：循环迭代截断 ≠ 递归/调用预算", () => {
  const LOOP_SRC = `export function infiniteDec(n) {\n  let i = 0;\n  while (i < n) { i = i - 1; }\n  return i;\n}\ninfiniteDec(5);\n`;

  it("infinite concrete loop 报 nudo:loop-truncated（不再冒充递归/预算）", () => {
    const r = checkSource("/t/loop158.js", LOOP_SRC, pTrue);
    const loop = r.issues.find((i) => i.code === "nudo:loop-truncated");
    expect(loop).toBeDefined();
    // 旧路径的假归因必须消失：不是递归、不指向 @nudo:budget
    expect(loop!.message).not.toContain("Recursive evaluation");
    expect(loop!.suggestion).not.toContain("@nudo:budget");
    expect(r.issues.find((i) => i.code === "nudo:recursion-truncated")).toBeUndefined();
  });

  it("budget 块自洽：loopTruncated=true 计入 truncated（json/人类面/多文件）", () => {
    const r = checkSource("/t/loop158-json.js", LOOP_SRC, pTrue);
    expect(r.budget!.truncated).toBe(true);
    expect(r.budget!.loopTruncated).toBe(true);
    const json = serializeCheckJson(r);
    expect(json.budget!.loopTruncated).toBe(true);
    expect(json.budget!.truncated).toBe(true);
    const multi = serializeCheckJsonMulti([json]);
    expect(multi.budget!.loopTruncated).toBe(true);
    expect(multi.summary.budgetTruncated).toBe(true);
    const text = formatCheckReport(r);
    expect(text).toContain("loop iterations");
  });

  it("actionsForIssue：loop-truncated 不指向调用预算旋钮", () => {
    const acts = actionsForIssue({ code: "nudo:loop-truncated" });
    expect(acts[0]!.label).not.toContain("@nudo:budget calls");
    expect(acts[0]!.label).toContain("@nudo:case");
  });
});

describe("类型注解展开到界 ≠ 递归 / 调用预算", () => {
  const RECURSIVE_TYPE_SRC = `interface Tree { value: number; children: Tree[] }
export function depth(t: Tree): number { return t.value; }
depth({ value: 1, children: [] });
`;

  /** 100 个自有字段的宽引用方：自身非递归，只引用分支递归类型 B。 */
  const WIDE_REFERENCER_SRC = `interface B { l: B; r: B; v: number }
interface A { b: B; c: B; d: B; ${Array.from({ length: 100 }, (_, k) => `p${k + 1}: number`).join("; ")} }
export function g5(b: B) { return b.l.l.l.l.v; }
export function f5(a: A) { return a.b.l.l.l.l.v; }
export function g6(b: B) { return b.l.l.l.l.l.v; }
`;

  const LINEAR_RECURSION_SRC = `type L = { next: L; v: number }
export function l7(l: L) { return l.next.next.next.next.next.next.next.v; }
export function l8(l: L) { return l.next.next.next.next.next.next.next.next.v; }
`;

  /** 引用方自身也是递归且字段多到触顶：已知残余形态（只钉现行输出）。 */
  const RECURSIVE_REFERENCER_SRC = `interface B { l: B; r: B; v: number }
interface A { self: A; b: B; c: B; d: B; ${Array.from({ length: 100 }, (_, k) => `p${k + 1}: number`).join("; ")} }
export function fw(a: A) { return a.b.l.l.l.l.v; }
`;

  it("入口形参的递归类型注解展开到层数上限 ⇒ nudo:type-expansion-truncated（info，点名声明）", () => {
    const r = checkSource("/t/tree-type.ts", RECURSIVE_TYPE_SRC, pTrue);
    const cut = r.issues.filter((i) => i.code === "nudo:type-expansion-truncated");
    expect(cut).toHaveLength(1);
    expect(cut[0]!.severity).toBe("info");
    expect(cut[0]!.message).toContain("Recursive type 'Tree' was unfolded up to its depth bound");
    // 不是调用截断：不冒充 nudo:recursion-truncated，suggestion 不指向抬预算。
    expect(r.issues.find((i) => i.code === "nudo:recursion-truncated")).toBeUndefined();
    expect(cut[0]!.suggestion).not.toContain("@nudo:budget calls");
    expect(cut[0]!.suggestion).not.toContain("@nudo:budget depth");
  });

  it("非递归的类型注解不触发", () => {
    const r = checkSource(
      "/t/flat-type.ts",
      `interface Flat { value: number }
export function valueOf(f: Flat): number { return f.value; }
valueOf({ value: 1 });
`,
      pTrue,
    );
    expect(r.issues.find((i) => i.code === "nudo:type-expansion-truncated")).toBeUndefined();
  });

  it("签名面：截断的声明域印注解原文；未截断的注解仍印域", () => {
    const cut = checkSource("/t/tree-type.ts", RECURSIVE_TYPE_SRC, pTrue);
    expect(cut.signatures[0]!.paramTypes).toEqual(["Tree"]);
    const flat = checkSource(
      "/t/flat-lit-type.ts",
      `interface Flat { kind: "a" | "b"; value: number }
export function valueOf(f: Flat, n?: number): number { return f.value; }
valueOf({ kind: "a", value: 1 }, 2);
`,
      pTrue,
    );
    // 未截断：域照旧上屏（字面量成员可见），可选位由域自己并上 undefined
    expect(flat.signatures[0]!.paramTypes?.[0]).toContain("kind");
    expect(flat.signatures[0]!.paramTypes?.[1]).toBe("number | undefined");
  });

  it("actionsForIssue：type-expansion-truncated 是 info，不指向调用预算旋钮", () => {
    const acts = actionsForIssue({ code: "nudo:type-expansion-truncated" });
    expect(acts[0]!.kind).toBe("info");
    expect(acts[0]!.label).toContain("@nudo:contract");
    expect(acts[0]!.label).not.toContain("@nudo:budget calls");
  });

  it("宽的非递归引用方不再占用嵌套递归类型的层数预算", () => {
    const r = checkSource("/t/wide-referencer.ts", WIDE_REFERENCER_SRC, pTrue);
    const sigOf = (name: string) => r.signatures.find((s) => s.name === name)!;
    // 同一条递归类型 B：直接入口 g5 与经 100 字段的引用方 f5 拿到同一层数。
    expect(sigOf("g5").display).toBe("number");
    expect(sigOf("g5").throws).toBeUndefined();
    expect(sigOf("f5").display).toBe("number");
    expect(sigOf("f5").throws).toBeUndefined();
    // B 自身的层数上限不变：再深一层仍是截断位。
    expect(sigOf("g6").display).toBe("any throws TypeError");
    expect(sigOf("g6").throws).toBe("TypeError");
    const mayThrow = r.issues.filter((i) => i.code === "nudo:entry-may-throw");
    expect(mayThrow).toHaveLength(1);
    expect(mayThrow[0]!.message).toContain("g6 (export)");
  });

  it("线性递归的 8 层展开上限不变", () => {
    const r = checkSource("/t/linear-recursion.ts", LINEAR_RECURSION_SRC, pTrue);
    const sigOf = (name: string) => r.signatures.find((s) => s.name === name)!;
    expect(sigOf("l7").display).toBe("number");
    expect(sigOf("l7").throws).toBeUndefined();
    expect(sigOf("l8").display).toBe("any throws TypeError");
    expect(sigOf("l8").throws).toBe("TypeError");
  });

  // 已知残余：引用方 A 自身的递归也计入它的层数预算，而 A 的自有字段已经很多，
  // 于是 A 停在浅层，经它到达的 B 也跟着停（b.l.l.l.l.v 落到截断位）。这不是
  // 本用例要修的行为，只钉现行输出——去掉引用方自身的递归即可走精确路径（见
  // 上面的宽的非递归引用方用例）。
  it("引用方自身递归且触顶：嵌套递归类型的层数跟随引用方截断", () => {
    const r = checkSource("/t/recursive-referencer.ts", RECURSIVE_REFERENCER_SRC, pTrue);
    const fw = r.signatures.find((s) => s.name === "fw")!;
    expect(fw.display).toBe("any throws TypeError");
    expect(fw.throws).toBe("TypeError");
    const mayThrow = r.issues.filter((i) => i.code === "nudo:entry-may-throw");
    expect(mayThrow).toHaveLength(1);
    expect(mayThrow[0]!.message).toContain("fw (export)");
    const truncated = r.issues
      .filter((i) => i.code === "nudo:type-expansion-truncated")
      .map((i) => i.message);
    expect(truncated.some((m) => m.includes("'A'"))).toBe(true);
    expect(truncated.some((m) => m.includes("'B'"))).toBe(true);
  });
});

describe("联合宽度截断 ≠ 递归 / 调用 / fork 预算", () => {
  /** 结构各不相同的对象 Abs（槽里的数字字面量不同 ⇒ 去重键不同）。 */
  const distinct = (i: number): Abs => ({
    shape: {
      k: "obj",
      slots: { a: { value: abs({ k: "prim", type: "number" }, { op: "lit", value: i }, undefined, "exact") } },
    },
    conf: "exact",
  });
  const fold = (n: number): Abs => {
    let s = distinct(0);
    for (let i = 1; i < n; i++) s = makeSum(s, distinct(i));
    return s;
  };
  // 逐个 push 不同的元组、再按未知下标读：元素域是全部元素的联合
  const WIDE_SRC = [
    "export function wide(i) {",
    "  const out = [];",
    ...Array.from({ length: 300 }, (_, k) => `  out.push(["a${k + 1}", ${k + 1}]);`),
    "  return out[i];",
    "}",
  ].join("\n");

  it("超过上限的联合整体放宽为 unknown#opaque，只上报一次；恰好到上限不截断", () => {
    const atLimit = fold(MAX_UNION_WIDTH);
    expect(atLimit.shape.k).toBe("sum");
    expect(getAbsCallBudgetStats().unionTruncated).toBe(false);

    const seen: string[] = [];
    setAbsTruncationCollector((label) => seen.push(label));
    resetAbsCallBudget();
    const over = fold(MAX_UNION_WIDTH + 1);
    expect(over.shape).toEqual({ k: "unknown" });
    expect(over.conf).toBe("opaque");
    // 专用标签，不是函数名：不会被当成 nudo:recursion-truncated
    expect(seen).toEqual([UNION_TRUNCATION_LABEL]);
    const stats = getAbsCallBudgetStats();
    expect(stats.unionTruncated).toBe(true);
    expect(stats.unions).toBe(MAX_UNION_WIDTH + 1);
    expect(stats.maxUnions).toBe(MAX_UNION_WIDTH);
    expect(stats.truncated).toBe(true);
  });

  it("分发路径（算子跨 sum 的笛卡尔成员）同样受宽度上限约束：到上限逐对保留，越限放宽并上报", () => {
    // 成员结构键各不相同的 number（项 = base + i）。直接造 sum 形状（不经
    // makeSum：它现在会把 >16 的同一 prim 成员收成 path，够不到宽度上限）。
    const wideNums = (base: string, n: number): Abs => {
      const members = Array.from({ length: n }, (_, i): Abs =>
        abs({ k: "prim", type: "number" }, app("+", [v(base), lit(i)]), undefined, "path"),
      );
      return abs({ k: "sum", members }, undefined, undefined, "path");
    };

    // 16 × 16 = 256 个成员结果：恰在上限内，逐对分发完整保留
    const atLimit = sub(wideNums("a", 16), wideNums("b", 16));
    expect(atLimit.shape.k).toBe("sum");
    expect(atLimit.shape.k === "sum" && atLimit.shape.members).toHaveLength(MAX_UNION_WIDTH);
    expect(getAbsCallBudgetStats().unionTruncated).toBe(false);

    const seen: string[] = [];
    setAbsTruncationCollector((label) => seen.push(label));
    resetAbsCallBudget();
    // 16 × 17 = 272 个成员结果：越过上限。此前分发路径直接 `abs({k:"sum",members})`
    // 绕过上限（256 × 256 实测产出 64 010 个成员），现在整体放宽。
    const over = sub(wideNums("a", 16), wideNums("b", 17));
    expect(over.shape).toEqual({ k: "unknown" });
    expect(over.conf).toBe("opaque");
    expect(seen).toEqual([UNION_TRUNCATION_LABEL]);
    const stats = getAbsCallBudgetStats();
    expect(stats.unionTruncated).toBe(true);
    expect(stats.unions).toBe(MAX_UNION_WIDTH + 1);
  });

  it("check 面：nudo:union-truncated 是 info、点名宽度、不指向抬预算；budget 块与归因段带上它", () => {
    const r = checkSource("/t/union-wide.js", WIDE_SRC, pTrue);
    const cut = r.issues.filter((i) => i.code === "nudo:union-truncated");
    expect(cut).toHaveLength(1);
    expect(cut[0]!.severity).toBe("info");
    expect(cut[0]!.message).toBe(
      `A union of possible values grew past its width bound (${MAX_UNION_WIDTH + 1} members > ${MAX_UNION_WIDTH} max); it was widened to unknown#opaque (budget)`,
    );
    expect(cut[0]!.suggestion).not.toContain("maxForks");
    expect(cut[0]!.suggestion).not.toContain("@nudo:budget forks");
    // 不是调用 / fork 截断：三者不得叠报
    expect(r.issues.find((i) => i.code === "nudo:recursion-truncated")).toBeUndefined();
    expect(r.issues.find((i) => i.code === "nudo:fork-truncated")).toBeUndefined();
    const acts = actionsForIssue(cut[0]!);
    expect(acts[0]!.kind).toBe("info");
    expect(acts[0]!.label).not.toContain("@nudo:budget forks");

    // budget 面：truncated 与诊断自洽；多文件合并保留
    const json = serializeCheckJson(r);
    expect(json.budget).toMatchObject({
      truncated: true,
      unionTruncated: true,
      unions: MAX_UNION_WIDTH + 1,
      maxUnions: MAX_UNION_WIDTH,
      callTruncated: false,
      forkTruncated: false,
      loopTruncated: false,
    });
    const multi = serializeCheckJsonMulti([json]);
    expect(multi.summary.budgetTruncated).toBe(true);
    expect(multi.budget).toMatchObject({ unionTruncated: true, unions: MAX_UNION_WIDTH + 1 });

    // 人类面：计数段点名宽度；只有联合宽度触发时归因行不得指向抬预算
    const text = formatCheckReport(r);
    expect(text).toContain(`truncated  unions ${MAX_UNION_WIDTH + 1}/${MAX_UNION_WIDTH}`);
    expect(text).toContain("a union of possible values widened to unknown (width bound, not a contract failure)");
    expect(text).not.toContain("raise @nudo:budget / nudo.analysis.maxForks");
  });

  it("没触发的文件：budget 块带零值字段，truncated 仍为 false", () => {
    const json = serializeCheckJson(
      checkSource("/t/flat.js", "export function inc(n) { return n + 1; }\ninc(1);", pTrue),
    );
    expect(json.budget).toMatchObject({
      truncated: false,
      unionTruncated: false,
      unions: 0,
      maxUnions: MAX_UNION_WIDTH,
    });
  });
});

describe("间接递归（函数值绑定）走有界求值", () => {
  // 递归不经过入口名自身：模块级 / 局部 const 箭头、局部 function 声明、
  // 命名函数表达式、以及不经过入口的互递归对。修复前它们绕过有界试算，
  // 在 check / test / export 的 L2 面上无界展开（宿主 OOM / exit 134）。
  const FORMS: Array<[string, string]> = [
    [
      "模块级 const 箭头",
      `const fib = (k: number): number => (k < 2 ? k : fib(k - 1) + fib(k - 2));
export function run(n: number): number { return fib(n); }`,
    ],
    [
      "局部 const 箭头",
      `export function run(n: number): number {
  const fib = (k: number): number => (k < 2 ? k : fib(k - 1) + fib(k - 2));
  return fib(n);
}`,
    ],
    [
      "局部 function 声明",
      `export function run(n: number): number {
  function fib(k: number): number { return k < 2 ? k : fib(k - 1) + fib(k - 2); }
  return fib(n);
}`,
    ],
    [
      "命名函数表达式",
      `export function run(n: number): number {
  const fib = function f(k: number): number { return k < 2 ? k : f(k - 1) + f(k - 2); };
  return fib(n);
}`,
    ],
    [
      "入口不在环上的分枝互递归",
      `const even = (k: number): boolean => (k === 0 ? true : odd(k - 1));
const odd = (k: number): boolean => (k === 0 ? false : even(k - 1) || even(k - 3));
export function run(n: number): boolean { return even(n); }`,
    ],
    [
      "同文件同名局部助手（前一个非递归）",
      `function outer(n: number): number {
  const walk = (k: number): number => k + 1;
  return walk(n);
}
export function run(n: number): number {
  const walk = (k: number): number => (k < 2 ? k : walk(k - 1) + walk(k - 2));
  return walk(n);
}`,
    ],
    [
      "三路分枝互递归（每边各一次引用）",
      `const a = (n: number): number => (n <= 0 ? 0 : b(n - 1) + c(n - 2));
const b = (n: number): number => (n <= 0 ? 0 : a(n - 1));
const c = (n: number): number => (n <= 0 ? 0 : a(n - 1));
export function run(n: number): number { return a(n); }`,
    ],
  ];

  it.each(FORMS)("%s：终止并报递归截断，budget 块自洽", (label, src) => {
    const r = checkSource(`/t/indirect-rec/${label}/x.ts`, src, pTrue);
    const issue = r.issues.find((i) => i.code === "nudo:recursion-truncated");
    expect(issue).toBeDefined();
    expect(r.budget!.truncated).toBe(true);
    expect(r.budget!.evalCallTruncated).toBe(true);
    // fail-closed：有界试算不伪造可收敛值
    expect(r.signatures.find((s) => s.name === "run")?.display).toBe("unknown");
  });

  it("default / 别名导出：按体引用识别（入口名 ≠ 声明名）", () => {
    const fib = `const fib = (k: number): number => (k < 2 ? k : fib(k - 1) + fib(k - 2));\n`;
    // 入口名字面量是 `default` / `go`，按名字查图会漏掉 fib 的分枝递归
    const anon = `${fib}export default (n: number): number => fib(n);`;
    const r = checkSource("/t/indirect-rec/default-anon.js", anon, pTrue);
    expect(r.issues.some((i) => i.code === "nudo:recursion-truncated")).toBe(true);
    expect(r.budget!.truncated).toBe(true);
    expect(r.signatures.find((s) => s.name === "default")?.display).toBe("unknown");

    const alias = `${fib}function run(n: number): number { return fib(n); }\nexport { run as go };`;
    const a = checkSource("/t/indirect-rec/alias.js", alias, pTrue);
    expect(a.issues.some((i) => i.code === "nudo:recursion-truncated")).toBe(true);
    expect(a.budget!.truncated).toBe(true);
  });

  it("@nudo:budget 抬深度/调用数后仍只按 cycle/depth/calls 截断", () => {
    const src = `// @nudo:budget depth=8 calls=64
const fib = (k: number): number => (k < 2 ? k : fib(k - 1) + fib(k - 2));
export function run(n: number): number { return fib(n); }`;
    const r = checkSource("/t/indirect-rec/budget.js", src, pTrue);
    const issue = r.issues.find((i) => i.code === "nudo:recursion-truncated");
    expect(issue).toBeDefined();
    expect(["cycle", "depth", "calls"]).toContain(issue!.reason);
    expect(r.budget!.truncated).toBe(true);
    expect(r.ok).toBe(true);
  });

  it("非递归局部函数值不受影响：无递归截断、签名仍精确", () => {
    const src = `const helper = (x: number): number => x + 1;
export function run(n: number): number { return helper(n); }`;
    const r = checkSource("/t/indirect-rec/control.js", src, pTrue);
    expect(r.issues.some((i) => i.code === "nudo:recursion-truncated")).toBe(false);
    expect(r.signatures.find((s) => s.name === "run")?.display).toBe("number");
    expect(r.budget!.truncated).toBe(false);
  });
});

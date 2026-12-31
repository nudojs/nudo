/**
 * issue #152：@nudo:assume <param> <= <param> 用户引理前提。
 * T1 表面（文法/锚定/校验/种子槽/脚枪）——div 关系折叠规则（arithmetic.ts）
 * 由并行件落地，本套件不钉折叠产物，只钉：
 * - 解析锚定 = AST 最近 Function（多函数不串）
 * - 未知名/非法操作符 → error nudo:assume-invalid（exit 语义 = report.ok false）
 * - 侧车 `.le("max")` 脚枪 → 显式 throw，check 浮出 nudo:contract-load
 * - 前提槽（currentAssumePremises / withAssumePremises）set/restore/嵌套语义
 * - 无 assume → 零 nudo:assume-* 诊断
 */
import { describe, it, expect } from "vitest";
import { checkSource, pTrue, le, v as termVar } from "../index.ts";
import {
  currentAssumePremises,
  withAssumePremises,
} from "../exec/index.ts";
import { callTranspiledExportFull, tryRunTranspiled } from "../exec/run.ts";

function checkOf(src: string, opts: Record<string, unknown> = {}) {
  return checkSource("/t/assume.js", src, pTrue, opts);
}

describe("@nudo:assume 解析与锚定", () => {
  it("合法 assume 行不产 assume-invalid（多函数文件不串）", () => {
    const r = checkOf(`
/**
 * @nudo:assume d <= max
 */
export function sim(d, max) {
  return max === 0 ? 1 : 1 - d / max;
}
/**
 * @nudo:assume a >= b
 */
export function other(a, b) {
  return a + b;
}
`);
    expect(r.issues.filter((i) => i.code === "nudo:assume-invalid")).toEqual([]);
  });

  it("assume 锚定最近 Function：他函数形参名不误判（d 是 sim 的形参而非 other 的）", () => {
    const r = checkOf(`
/**
 * @nudo:assume d <= max
 */
export function sim(d, max) {
  return max === 0 ? 1 : 1 - d / max;
}
/**
 * @nudo:assume d <= max
 */
export function other(a, b) {
  return a + b;
}
`);
    const bad = r.issues.filter((i) => i.code === "nudo:assume-invalid");
    // 只有 other 报：d/max 不在 (a, b)；sim 的合法段不得被另一函数的消费污染
    expect(bad).toHaveLength(1);
    expect(bad[0]!.fn).toBe("other");
    expect(bad[0]!.message).toContain("not bound as parameters or top-level locals");
    expect(bad[0]!.actual).toContain("d");
    expect(bad[0]!.actual).toContain("max");
  });

  it("一函数多行 assume 全部消费", () => {
    const r = checkOf(`
/**
 * @nudo:assume a <= b
 * @nudo:assume b <= c
 * @nudo:assume a <= zz
 */
export function f(a, b, c) {
  return b;
}
`);
    const bad = r.issues.filter((i) => i.code === "nudo:assume-invalid");
    expect(bad).toHaveLength(1);
    expect(bad[0]!.actual).toBe("zz");
  });

  it("行注释与 JSDoc 块注释同等支持", () => {
    const r = checkOf(`
// @nudo:assume d <= max
export function sim(d, max) {
  return max === 0 ? 1 : 1 - d / max;
}
`);
    expect(r.issues.filter((i) => i.code === "nudo:assume-invalid")).toEqual([]);
  });

  it("字符串里的同形文本不是指令", () => {
    const r = checkOf(`
export function sim(d, max) {
  return "@nudo:assume d <= nope";
}
`);
    expect(r.issues.filter((i) => i.code === "nudo:assume-invalid")).toEqual([]);
  });
});

describe("@nudo:assume 校验诊断（nudo:assume-invalid）", () => {
  it("未知名 → error 级 + report.ok false（exit 语义）", () => {
    const r = checkOf(`
/**
 * @nudo:assume d <= nope
 */
export function sim(d, max) {
  return d;
}
`);
    expect(r.ok).toBe(false);
    const bad = r.issues.find((i) => i.code === "nudo:assume-invalid");
    expect(bad).toBeDefined();
    expect(bad!.severity).toBe("error");
    expect(bad!.message).toContain("sim");
    expect(bad!.actual).toBe("nope");
  });

  it("非法操作符（< / > / ==）→ 同码 error", () => {
    for (const seg of ["d < max", "d > max", "d == max"]) {
      const r = checkOf(`
/**
 * @nudo:assume ${seg}
 */
export function sim(d, max) {
  return d;
}
`);
      const bad = r.issues.find((i) => i.code === "nudo:assume-invalid");
      expect(bad, seg).toBeDefined();
      expect(bad!.severity).toBe("error");
      expect(bad!.actual).toBe(seg);
      expect(r.ok).toBe(false);
    }
  });

  it("ABS-01：常数 / 简单算术界合法（d <= 10 / i + 1 <= n 不再报错）", () => {
    for (const seg of ["d <= 10", "i + 1 <= n", "d - 1 >= i"]) {
      const r = checkOf(`
/**
 * @nudo:assume ${seg}
 */
export function sim(d, i, n) {
  return d;
}
`);
      expect(
        r.issues.filter((i) => i.code === "nudo:assume-invalid"),
        seg,
      ).toEqual([]);
    }
  });

  it("ABS-01：文法外算术（乘除 / 括号 / 空操作数）仍报同码 error", () => {
    for (const seg of ["i * 2 <= n", "i / 2 <= n", "(i + 1) <= n", "i + <= n"]) {
      const r = checkOf(`
/**
 * @nudo:assume ${seg}
 */
export function sim(i, n) {
  return i;
}
`);
      const bad = r.issues.find((i) => i.code === "nudo:assume-invalid");
      expect(bad, seg).toBeDefined();
      expect(bad!.actual, seg).toBe(seg);
    }
  });

  it("无参函数上引用任意名 → error", () => {
    const r = checkOf(`
/**
 * @nudo:assume a <= b
 */
export function f() {
  return 1;
}
`);
    const bad = r.issues.find((i) => i.code === "nudo:assume-invalid");
    expect(bad).toBeDefined();
    expect(bad!.expected).toBe("(no params/locals)");
  });

  it("合法段与非法段并存：合法段不被非法段拖垮（无 assume-invalid 以外的新码）", () => {
    const r = checkOf(`
/**
 * @nudo:assume d <= max
 * @nudo:assume d == max
 */
export function sim(d, max) {
  return d;
}
`);
    const bad = r.issues.filter((i) => i.code === "nudo:assume-invalid");
    expect(bad).toHaveLength(1);
    expect(bad[0]!.actual).toBe("d == max");
  });
});

describe("@nudo:assume 局部量名解析（#165）", () => {
  // #165：可锚定名 = 形参 ∪ 函数体顶层 const/let/var 局部绑定（SSA 锚定：
  // 引理作用于绑定值，从定义点到作用域尾）。局部名收集 = BlockStatement
  // 直接子语句 VariableDeclaration 的 Identifier declarator；嵌套块 /
  // 解构 / for-init 不收（保守）。本 describe 钉校验面（bindable 名集），
  // 折叠产物由 assume-relational-div-152 套件钉。
  it("顶层局部名合法：不报 assume-invalid（嵌套块同名的另一函数不误判）", () => {
    const r = checkOf(`
/**
 * @nudo:assume d <= max
 */
export function sim(a, b) {
  const d = a.length + b.length;
  const max = d + 1;
  return max === 0 ? 1 : 1 - d / max;
}
export function other(x) {
  if (x > 0) {
    const d = x;
    const max = x * 2;
    return d / max;
  }
  return 0;
}
`);
    // sim 的 d/max 是自身函数体顶层局部 → 合法；other 的嵌套块同名
    // 不得污染 sim 的名解析（提取按锚定函数的 body，不跨函数）
    expect(r.issues.filter((i) => i.code === "nudo:assume-invalid")).toEqual([]);
  });

  it("未知名报新消息：expected 为形参 ∪ 顶层局部名", () => {
    const r = checkOf(`
/**
 * @nudo:assume d <= zz
 */
export function sim(a, b) {
  const d = a.length + b.length;
  return d;
}
`);
    const bad = r.issues.filter((i) => i.code === "nudo:assume-invalid");
    expect(bad).toHaveLength(1);
    expect(bad[0]!.severity).toBe("error");
    expect(bad[0]!.message).toContain("sim");
    expect(bad[0]!.message).toContain("not bound as parameters or top-level locals");
    expect(bad[0]!.actual).toBe("zz");
    expect(bad[0]!.expected).toBe("a, b, d");
    expect(r.ok).toBe(false);
  });

  it("嵌套块声明的名拒绝：expected 只列形参", () => {
    const r = checkOf(`
/**
 * @nudo:assume d <= max
 */
export function sim(a, b) {
  if (b > 0) {
    const d = a.length;
    const max = b.length;
    return 1 - d / max;
  }
  return 0;
}
`);
    const bad = r.issues.filter((i) => i.code === "nudo:assume-invalid");
    expect(bad).toHaveLength(1);
    expect(bad[0]!.actual).toBe("d, max");
    expect(bad[0]!.expected).toBe("a, b");
  });

  it("解构 / for-init 声明的名不收（保守拒绝）", () => {
    // 解构 declarator：id 是 ObjectPattern 而非 Identifier → 不进 bindable 面
    const r1 = checkOf(`
/**
 * @nudo:assume d <= max
 */
export function sim(a, b) {
  const { d, max } = { d: 1, max: 2 };
  return 1 - d / max;
}
`);
    const bad1 = r1.issues.filter((i) => i.code === "nudo:assume-invalid");
    expect(bad1).toHaveLength(1);
    expect(bad1[0]!.actual).toBe("d, max");
    expect(bad1[0]!.expected).toBe("a, b");

    // for-init：ForOfStatement 不是函数体直接子语句的 VariableDeclaration
    const r2 = checkOf(`
/**
 * @nudo:assume d <= b
 */
export function loop(a, b) {
  for (const d of [1, 2, 3]) {
    return d / b;
  }
  return 0;
}
`);
    const bad2 = r2.issues.filter((i) => i.code === "nudo:assume-invalid");
    expect(bad2).toHaveLength(1);
    expect(bad2[0]!.actual).toBe("d");
    expect(bad2[0]!.expected).toBe("a, b");
  });

  it("var 声明同样收（const/let/var 同口径）", () => {
    const r = checkOf(`
/**
 * @nudo:assume d <= max
 */
export function sim(a, b) {
  var d = a.length + b.length;
  var max = d + 1;
  return max === 0 ? 1 : 1 - d / max;
}
`);
    expect(r.issues.filter((i) => i.code === "nudo:assume-invalid")).toEqual([]);
  });
});

describe("number().le(\"max\") 脚枪（constraint builder 守卫）", () => {
  it("gt/ge/lt/le/min/max/shift 非有限数值实参 → throw（含方法名与 @nudo:assume 提示）", async () => {
    const { number } = await import("../contract/constraint-core.ts");
    const n = number() as never as Record<
      string,
      (x: never) => unknown
    >;
    const cases: Array<[string, () => unknown]> = [
      ["gt", () => n.gt!("max" as never)],
      ["ge", () => n.ge!("max" as never)],
      ["lt", () => n.lt!("max" as never)],
      ["le", () => n.le!("max" as never)],
      ["min", () => n.min!(Infinity as never)],
      ["max", () => n.max!(NaN as never)],
      ["shift", () => n.shift!("n" as never)],
    ];
    for (const [name, invoke] of cases) {
      let err: unknown;
      try {
        invoke();
      } catch (e) {
        err = e;
      }
      expect(err, name).toBeInstanceOf(Error);
      expect((err as Error).message, name).toContain(`nudo ${name}()`);
      expect((err as Error).message, name).toContain("@nudo:assume");
      expect((err as Error).message, name).toContain("issue #152");
    }
  });

  it("合法数值界不受影响", async () => {
    const { number, string } = await import("../contract/constraint-core.ts");
    expect(() => number().gt(0).le(100)).not.toThrow();
    expect(() => number().int().ge(1)).not.toThrow();
    expect(() => string().min(1).max(20)).not.toThrow();
    expect(() => number().gt(0).shift(3)).not.toThrow();
  });

  it("侧车里 throw → check 浮出 nudo:contract-load error（非静默；实测面）", () => {
    // 实测（2026-10）：throw 经 execNudoModuleCached 原文浮出为
    // nudo:contract-load "sidecar './assume.nudo.js' failed to load: nudo le(): …"；
    // 同时契约失效使参数回退 any → 既有 nudo:entry-may-throw（TypeError）同报
    const sidecar = `export const sim = fn({ d: number().ge(0), max: number().ge(1) }, number().ge(0).le("max"));`;
    const r = checkOf(
      `
/**
 * @nudo:assume d <= max
 */
export function sim(d, max) {
  return max === 0 ? 1 : 1 - d / max;
}
`,
      {
        loadModule: (spec: string) => (spec.endsWith(".nudo.js") ? sidecar : undefined),
        fromFile: "/t/assume.js",
      },
    );
    expect(r.ok).toBe(false);
    const err = r.issues.find(
      (i) => i.code === "nudo:contract-load" && i.message.includes("le()"),
    );
    expect(err).toBeDefined();
    expect(err!.severity).toBe("error");
    expect(err!.message).toContain('@nudo:assume (issue #152)');
    expect(err!.message).toContain('"max"');
  });

  it("合法侧车同形态：契约证得 + assume-relied 审计标注（对照组）", () => {
    const sidecar = `export const sim = fn({ d: number().ge(0), max: number().ge(1) }, number().ge(0).le(1));`;
    const r = checkOf(
      `
/**
 * @nudo:assume d <= max
 */
export function sim(d, max) {
  return max === 0 ? 1 : 1 - d / max;
}
`,
      {
        loadModule: (spec: string) => (spec.endsWith(".nudo.js") ? sidecar : undefined),
        fromFile: "/t/assume.js",
      },
    );
    expect(r.ok).toBe(true);
    expect(r.issues.filter((i) => i.severity === "error")).toEqual([]);
    // 无 unproven-return（引理折叠生效）+ assume-relied 审计标注（info）
    expect(
      r.issues.some((i) => i.code === "nudo:unproven-return"),
    ).toBe(false);
    const relied = r.issues.find((i) => i.code === "nudo:assume-relied");
    expect(relied).toBeDefined();
    expect(relied!.severity).toBe("info");
    expect(relied!.message).toContain("proved via @nudo:assume d <= max");
    // invalid 不应出现（合法形态）
    expect(r.issues.some((i) => i.code === "nudo:assume-invalid")).toBe(false);
  });
});

describe("assume 前提槽（currentAssumePremises / withAssumePremises）", () => {
  it("默认 pTrue；withAssumePremises scoped set/restore", () => {
    expect(currentAssumePremises().op).toBe("true");
    const premise = le(termVar("d"), termVar("max"));
    withAssumePremises(premise, () => {
      expect(currentAssumePremises()).toBe(premise);
    });
    expect(currentAssumePremises().op).toBe("true");
  });

  it("嵌套 restore 顺序正确 + 异常路径也恢复", () => {
    const outer = le(termVar("a"), termVar("b"));
    const inner = le(termVar("c"), termVar("d"));
    withAssumePremises(outer, () => {
      withAssumePremises(inner, () => {
        expect(currentAssumePremises()).toBe(inner);
      });
      expect(currentAssumePremises()).toBe(outer);
      try {
        withAssumePremises(inner, () => {
          throw new Error("boom");
        });
      } catch {
        /* 吞掉验恢复 */
      }
      expect(currentAssumePremises()).toBe(outer);
    });
    expect(currentAssumePremises().op).toBe("true");
  });

  it("withAssumePremises 包裹与 opts.phi 组合不崩（播种单一机制）", () => {
    const run = tryRunTranspiled(`export function one() { return 1; }`);
    expect(run).toBeDefined();
    const premise = le(termVar("d"), termVar("max"));
    // #152 播种单一机制：assume 前提只走 withAssumePremises 动态域包裹
    // （callTranspiledExportFull 无 assumePremises 选项位），phi 走 opts.phi
    // ——两层嵌套互不干扰
    const r = withAssumePremises(premise, () =>
      callTranspiledExportFull(run!, "one", [], { phi: premise }),
    );
    expect(r.result.term?.op).toBe("lit");
    const r2 = withAssumePremises(premise, () => callTranspiledExportFull(run!, "one", []));
    expect(r2.result.term?.op).toBe("lit");
  });
});

describe("assume × #123 adoption 碰撞（unsound 假证明守卫）", () => {
  // 实测漏洞：sim 帧内 getD(wild(undefined)) 的无信息实参被 contract-face
  // adoption 重锚为 getD 的形参名 term（termVar("d")）；getD 无返回契约 →
  // presentCallResultFace 不洗回 → 该 term 原样流回 sim 帧（caller 帧前提
  // 仍激活——callAtFunctionBoundary 只清 callee 帧槽），与引理 d <= max 的
  // 裸 var 名按 termEquals 碰撞 → dd/mm 假折 le(·,1) →「return contract
  // proved via @nudo:assume」假证明（dd/mm 实际是 wild(undefined) 的结果，
  // 与 sim 形参毫无关系）。修复：adoptCallArgsToFaces 在前提槽非 pTrue 时
  // 跳过采用（callee 帧内槽已清空、照常采用；目标帧自身形参由 generalize
  // 的 entry Abs 锚定，不经采用）。
  const sidecar = `export const getD = fn({ d: number() });
export const getM = fn({ max: number().ge(1) });
export const sim = fn({ d: number(), max: number() }, number().le(1));`;
  const opts = {
    loadModule: (spec: string) => (spec.endsWith(".nudo.js") ? sidecar : undefined),
    fromFile: "/t/assume.js",
  };
  const body = (assumeSeg: string) => `
export function getD(d) { return d; }
export function getM(max) { return max; }
export function wild(x) { return x ** 2; }
/**
 * ${assumeSeg}
 * @nudo:contract
 */
export function sim(d, max) {
  const dd = getD(wild(undefined));
  const mm = getM(wild(undefined));
  return dd / mm;
}
`;

  it("对照（无 assume）：unproven-return 诚实上报", () => {
    const r = checkOf(body(""), opts);
    expect(r.issues.some((i) => i.code === "nudo:unproven-return")).toBe(true);
  });

  it("adoption 重锚的假 term 不得撞引理：无 assume-relied 假证明，仍 unproven-return", () => {
    const r = checkOf(body("@nudo:assume d <= max"), opts);
    expect(r.issues.some((i) => i.code === "nudo:assume-relied")).toBe(false);
    expect(r.issues.some((i) => i.code === "nudo:unproven-return")).toBe(true);
  });
});

describe("无 assume → 零行为变化", () => {
  it("无指令源不产任何 nudo:assume-* 诊断", () => {
    const r = checkOf(`
export function sim(d, max) {
  return max === 0 ? 1 : 1 - d / max;
}
`);
    expect(r.issues.some((i) => i.code.startsWith("nudo:assume"))).toBe(false);
  });

  it("散文提及（句中非行首）不是指令", () => {
    const r = checkOf(`
/**
 * 讨论：@nudo:assume d <= max 之后 1 - d/max 可证 —— 但这只是文档散文。
 */
export function sim(d, max) {
  return d;
}
`);
    expect(r.issues.filter((i) => i.code === "nudo:assume-invalid")).toEqual([]);
  });
});

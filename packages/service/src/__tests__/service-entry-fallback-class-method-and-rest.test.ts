/**
 * / 残留回归（根因同在
 * `analyzer-orchestrate-uncached-cases.ts` 的 `evaluateEntryCase` 入口兜底）。
 *
 * - 无调用点的**类实例方法**普查名是点号名（`C.total`），入口兜底
 * 无条件用 `tryEvalCallFull(source, filePath, "C.total", …)` 按模块导出名取
 * 值必落空 ⇒ `combinedAbs` 回落 `{ shape: unknown }` ⇒ dts / guard / zod /
 * standard 四面全线 unknown。修法：`if (!entryAbs)` 之前补类方法派发兜底
 * （`evalClassMethodWitness` + `isDottedName`）。
 * - rest 形参入口实参原来是一个「值为 arr(any) 的位置实参」，
 * `$restBind` 把它收成 `[arr(any)]` 一元组 ⇒ `identity` 返回 `[any[]]`、
 * `first` 返回 `any[]`、`count` 折字面量 1。修法：`restEntryArgAbs()` 改返回
 * `makeSymbolicRestAbs()` 符号 rest 哨兵（`$restBind` 直通开放数组）。
 *
 * 两钉都直接读 `analyzeFile` 的 `combinedAbs`（产物面的唯一取型源），
 * 与 `nudo check` 面同源。
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import {
  checkSource,
  formatShape,
  pTrue,
  resetCheckSourceMemo,
  resetGeneralizeMemo,
  resetNudoModuleExecCache,
} from "@nudojs/core";
import {
  createFnReturnTrials,
  getAbsCallBudgetStats,
  resetAbsCallBudget,
} from "@nudojs/core/internal";
import { analyzeFile } from "../analyzer.ts";
import { resetAllAnalysisCaches } from "../session-cache.ts";
import { withTmpProject, writeTmpFile } from "./tmp-project.ts";

function combinedOf(filePath: string, name: string) {
  const result = analyzeFile(filePath, readFileSync(filePath, "utf-8"));
  return result.functions.find((f) => f.name === name)?.combinedAbs;
}

describe("无调用点的类实例方法入口兜底不再回落 unknown", () => {
  const CART = `export class Cart {
  total() { return 0; }
  add(n = 0) { return n + 1; }
}
export class Used {
  twice() { return 2; }
}
export function useIt() { return new Used().twice(); }
`;

  it("Cart.total / Cart.add 的 combinedAbs 是 number（不是 unknown）", () =>
    withTmpProject("nudo-b39-", (dir) => {
      const file = writeTmpFile(dir, "cart.ts", CART);
      for (const name of ["Cart.total", "Cart.add"]) {
        const c = combinedOf(file, name);
        expect(c, name).toBeDefined();
        expect(c!.shape.k, name).not.toBe("unknown");
        // 值面：total 折精确 0、add 是 number prim（与 check 面同源）
        expect(c!.shape.k, name).toBe("prim");
        expect((c!.shape as { type?: string }).type, name).toBe("number");
      }
    }));

  it("已被调用过的 Used.twice 仍正常（对照组不回归）", () =>
    withTmpProject("nudo-b39-ctl-", (dir) => {
      const file = writeTmpFile(dir, "cart.ts", CART);
      const c = combinedOf(file, "Used.twice");
      expect(c).toBeDefined();
      expect(c!.shape.k).not.toBe("unknown");
    }));
});

describe("类方法见证按构造器的形参默认域求值", () => {
  // Route A：TS 形参注解被剥除，默认值初始化式仍是形参域证据。
  const CLS = `export class I {
  constructor(x = 0) { this.x = x; }
  m() { return this.x; }
  n() { return this.m() + 1; }
}
export class BaseE { constructor(x = 0) { this.x = x; } m() { return this.x; } }
export class SubE extends BaseE { constructor(x = 0) { super(x); } n() { return this.m() + 1; } }
`;

  it("读构造形参 / 继承方法的 combinedAbs 是 number（构造实参不用 any 播种 ⇒ 不出 number | string / unknown）", () =>
    withTmpProject("nudo-class-domain-", (dir) => {
      const file = writeTmpFile(dir, "cls.ts", CLS);
      for (const name of ["I.m", "I.n", "SubE.m", "SubE.n"]) {
        const c = combinedOf(file, name);
        expect(c, name).toBeDefined();
        expect(formatShape(c!), name).toBe("number");
      }
    }));
});

describe("类方法见证计入其他成员对实例字段的变异", () => {
  const CLS = `export class Command {
  constructor() {
    this.commands = [];
    this._optionValues = {};
    this._helpCommand = undefined;
  }
  opts() { return this._optionValues; }
  getOptionValue(key) { return this._optionValues[key]; }
  setOptionValueWithSource(key, value) { this._optionValues[key] = value; }
  addCommand(cmd) { this.commands.push(cmd); }
  _findCommand(name) {
    if (!name) return undefined;
    return this.commands.find((cmd) => cmd._name === name);
  }
  _getHelpCommand() {
    if (this._helpCommand === undefined) { this.helpCommand(); }
    return this._helpCommand;
  }
  helpCommand(h) { this._helpCommand = h; }
}
`;

  it("动态键写 / push / 直接赋值后的字段不再折构造器初值的 exact 结果", () =>
    withTmpProject("nudo-class-mutation-", (dir) => {
      const file = writeTmpFile(dir, "cmd.js", CLS);
      const opts = combinedOf(file, "Command.opts");
      expect(opts).toBeDefined();
      expect(formatShape(opts!)).not.toBe("{}");
      expect(formatShape(opts!)).not.toBe("Record<string, never>");
      expect(formatShape(opts!)).toContain("[k:");

      const getOpt = combinedOf(file, "Command.getOptionValue");
      expect(getOpt).toBeDefined();
      expect(formatShape(getOpt!)).not.toBe("undefined");

      const find = combinedOf(file, "Command._findCommand");
      expect(find).toBeDefined();
      expect(formatShape(find!)).not.toBe("undefined");

      const help = combinedOf(file, "Command._getHelpCommand");
      expect(help).toBeDefined();
      expect(formatShape(help!)).not.toBe("null");
    }));
});

describe("无返回 / `return undefined` 的类方法见证是 undefined（不按求值失败回落）", () => {
  const CLS = `export class Z {
  noRet() {}
  retUndef() { return undefined; }
}
`;

  it("Z.noRet / Z.retUndef 的 combinedAbs 是 undefined 字面量（不是 unknown）", () =>
    withTmpProject("nudo-class-undef-", (dir) => {
      const file = writeTmpFile(dir, "z.ts", CLS);
      for (const name of ["Z.noRet", "Z.retUndef"]) {
        const c = combinedOf(file, name);
        expect(c, name).toBeDefined();
        // `undefined` 值 = unknown 形状 + lit term（与「bare unknown」只差 term）⇒ 按显示面判
        expect(formatShape(c!), name).toBe("undefined");
      }
    }));
});

describe("rest 形参入口兜底恢复开放数组（不再多一层元组）", () => {
  const REST = `export function identity(...xs) { return xs; }
export function first(...xs) { return xs[0]; }
export function count(...xs) { return xs.length; }
`;

  it("identity 是 arr（非 tuple）、first 是 any、count 是 number（非字面量 1）", () =>
    withTmpProject("nudo-b103-", (dir) => {
      const file = writeTmpFile(dir, "r.js", REST);
      const identity = combinedOf(file, "identity");
      expect(identity).toBeDefined();
      expect(identity!.shape.k).toBe("arr"); // 改前是 tuple `[any[]]`
      expect(identity!.shape.k).not.toBe("tuple");

      const first = combinedOf(file, "first");
      expect(first).toBeDefined();
      expect(first!.shape.k).toBe("any"); // 改前是 arr `any[]`

      const count = combinedOf(file, "count");
      expect(count).toBeDefined();
      expect(count!.shape.k).toBe("prim");
      expect((count!.shape as { type?: string }).type).toBe("number");
      // 改前 `xs.length` 折字面量 1（term.op === "lit"）
      if (count!.term?.op === "lit") {
        expect(count!.term.value).not.toBe(1);
      }
    }));

  it("非 rest 形参的入口兜底口径不变（对照组）", () =>
    withTmpProject("nudo-b103-ctl-", (dir) => {
      const file = writeTmpFile(dir, "p.js", `export function len(a) { return a.length; }\n`);
      const c = combinedOf(file, "len");
      expect(c).toBeDefined();
      expect(c!.shape.k).not.toBe("tuple");
    }));
});

/**
 * 函数值的返回位（值通道闭包，如 `return (x) => x + n` 的内层）由函数体试算补全。
 *
 * Route A：TS 类型注解默认被剥除；夹具用 JS 默认值初始化式提供 number 形参域。
 * TRIAL 的闭包没有返回位证据（改前上屏 `?`）；ANNOTATED 仅多出 TS 返回注解，
 * Route A 下同样被剥除 ⇒ 两份签名与预算逐字相同：说明试算补齐返回位且合成
 * 调用没有落进任何预算计数。
 */
const FN_VALUE_TRIAL = `let total = 0;
export function bump(k = 0) { total += k; return total; }
export function makeAdder(n = 0) {
  let t = 0;
  for (let i = 0; i < 4; i++) t += bump(n);
  return (x = 0) => x + n + t;
}
export function makeNested(a = 0) {
  return (b = 0) => a + b + total;
}
`;
const FN_VALUE_ANNOTATED = FN_VALUE_TRIAL.replace(
  "(x = 0) => x + n + t",
  "(x = 0): number => x + n + t",
).replace("(b = 0) => a + b + total", "(b = 0): number => a + b + total");

/** check 签名行的返回位展示（签名行 = `name(params) => display`），按入口名索引 */
function checkDisplays(label: string, src: string): Record<string, string> {
  const report = checkSource(label, src, pTrue, {});
  return Object.fromEntries(report.signatures.map((s) => [s.name, s.display]));
}

function combinedShape(filePath: string, src: string, name: string): string {
  const result = analyzeFile(filePath, src);
  const fn = result.functions.find((f) => f.name === name);
  expect(fn?.combinedAbs, name).toBeDefined();
  return formatShape(fn!.combinedAbs!);
}

describe("函数值的返回位由函数体试算补全（JS 闭包与注解孪生 Route A 同签名）", () => {
  it("check 面：签名行与注解孪生逐字相同，不再出 ?", () => {
    const trial = checkDisplays("/t/fn-value-trial.ts", FN_VALUE_TRIAL);
    expect(trial).toEqual({
      bump: "number",
      makeAdder: "(x) => number",
      makeNested: "(b) => number",
    });
    expect(trial).toEqual(checkDisplays("/t/fn-value-annotated.ts", FN_VALUE_ANNOTATED));
    // 对照组有效性：注解闭包创建时即带返回位，试算面与注解面都不再有待补位
    const trials = createFnReturnTrials();
    for (const [label, src] of [
      ["/t/fn-value-trial.ts", FN_VALUE_TRIAL],
      ["/t/fn-value-annotated.ts", FN_VALUE_ANNOTATED],
    ] as const) {
      for (const s of checkSource(label, src, pTrue, {}).signatures) {
        expect(trials.hasPending(s.abs), `${label} ${s.name}`).toBe(false);
      }
    }
  });

  it("check 面：report.budget 与注解孪生逐字节相同（试算调用不落预算账）", () => {
    // 冷缓存起测：同进程里此前跑过的用例会让 L0 / 整文件 memo 命中、少算求值次数
    const coldBudget = (label: string, src: string) => {
      resetAllAnalysisCaches();
      resetCheckSourceMemo();
      resetGeneralizeMemo();
      resetNudoModuleExecCache();
      return checkSource(label, src, pTrue, {}).budget;
    };
    const trial = coldBudget("/t/fn-value-budget-trial.ts", FN_VALUE_TRIAL);
    const control = coldBudget("/t/fn-value-budget-annotated.ts", FN_VALUE_ANNOTATED);
    expect(trial).toBeDefined();
    // 计数非零：夹具本身有循环 / 调用 / 跨函数求值，预算对拍不是 0 对 0
    expect(trial!.evalCalls).toBeGreaterThan(0);
    expect(JSON.stringify(trial)).toBe(JSON.stringify(control));
  });

  // `display` 是入口的**返回位**展示（签名行 `name(params) => display`）
  it("嵌套函数值逐层下探（`() => () => …`）", () => {
    const src = "export function makeCurried(a = 0) { return (b = 0) => (c = 0) => a + b + c; }\n";
    expect(checkDisplays("/t/fn-value-curried.ts", src)).toEqual({
      makeCurried: "(b) => (c) => number",
    });
  });

  it("service 面：函数值的 combinedAbs 补齐返回位", () => {
    expect(combinedShape("/t/fn-value-svc.ts", FN_VALUE_TRIAL, "makeAdder")).toBe("(x) => number");
    expect(combinedShape("/t/fn-value-svc.ts", FN_VALUE_TRIAL, "makeNested")).toBe("(b) => number");
  });

  it("service 面：试算调用不进 call budget（health 的 report.budget 同源）", () => {
    const budgetOf = (label: string, src: string) => {
      resetAllAnalysisCaches();
      resetCheckSourceMemo();
      resetGeneralizeMemo();
      resetNudoModuleExecCache();
      resetAbsCallBudget();
      analyzeFile(label, src);
      return getAbsCallBudgetStats();
    };
    const trial = budgetOf("/t/fn-value-svc-trial.ts", FN_VALUE_TRIAL);
    const control = budgetOf("/t/fn-value-svc-annotated.ts", FN_VALUE_ANNOTATED);
    expect(trial.evalCalls).toBeGreaterThan(0);
    expect(JSON.stringify(trial)).toBe(JSON.stringify(control));
  });

  it("有状态模块：试算不改动既有见证（试算排在全部求值之后）", () => {
    const DEP = `let count = 0;
export function next() { count += 1; return count; }
export function getInc() { return () => { count += 1; return count; }; }
`;
    const withTrial = `import { next, getInc } from "./dep";
export function a() { return getInc(); }
export function b() { return next(); }
export function c() { return getInc()(); }
export const aVal = a();
export const bVal = b();
`;
    // 对照：`a` 返回带返回注解的闭包 ⇒ 零试算；b / c / bVal 的求值次数与试算面
    // 相同（`a()` 两种写法都不动 count）
    const noTrial = withTrial.replace(
      "export function a() { return getInc(); }",
      "export function a() { return (): number => 1; }",
    );
    const shapeOf = (filePath: string, src: string) => {
      const result = analyzeFile(filePath, src);
      const fn = (name: string) => {
        const abs = result.functions.find((f) => f.name === name)?.combinedAbs;
        return abs === undefined ? undefined : formatShape(abs);
      };
      const binding = (name: string) => {
        const abs = result.bindings.get(name)?.abs;
        return abs === undefined ? undefined : formatShape(abs);
      };
      return { a: fn("a"), b: fn("b"), c: fn("c"), aVal: binding("aVal"), bVal: binding("bVal") };
    };
    const inProject = (prefix: string, lib: string) =>
      withTmpProject(prefix, (dir) => {
        writeTmpFile(dir, "dep.ts", DEP);
        return shapeOf(writeTmpFile(dir, "lib.ts", lib), lib);
      });
    const trial = inProject("nudo-fn-trial-", withTrial);
    const control = inProject("nudo-fn-trial-ctl-", noTrial);
    // 试算面：`a` 的闭包返回位被补出（改前 `() => ?`），aVal 同
    expect(trial.a).not.toContain("?");
    expect(trial.aVal).not.toContain("?");
    // 既有见证不受试算影响：next() 首次求值是 1，c 与 bVal 与零试算的对照逐字相同
    expect(trial.b).toBe("1");
    expect([trial.b, trial.c, trial.bVal]).toEqual([control.b, control.c, control.bVal]);
  });
});

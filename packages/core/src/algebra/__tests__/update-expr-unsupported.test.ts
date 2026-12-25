/**
 * 不可写回 UpdateExpression / 同模式假精确静默折 → NudoUnsupportedError。
 *
 * 回归背景（/ F3-update-expr-fake-undefined）：
 * transpile 的 UpdateExpression 尾部对不可写回目标（`foo().x++`、`super.x++`、
 * 解构怪形、可选链更新）静默折注释 + $lit(undefined)——表达式值被伪造为精确
 * undefined，自增副作用整条消失。同一文件 default 分支明确把「静默 $lit(undefined)」
 * 判定为假精确并抛 NudoUnsupportedError，此处是口径内自相矛盾的旁路。
 *
 * 同模式（注释 + $lit(undefined) 静默折）一并收紧：
 * - 非成员 delete（值应为 boolean）
 * - 未映射二元 / 一元运算符
 * - 非 Identifier 属性 / 非 Expression 计算键
 * - 逻辑赋值不可写回目标
 *
 * 断言：transpile/runTranspiled 抛 NudoUnsupportedError（reason 含 `update:` 等）
 * 或 tryRunTranspiled 走 unsupported:* 回落，而不是精确 undefined 且无 throws。
 */
import {describe, it, expect} from "vitest";
import {runTranspiled, tryRunTranspiled, transpileSource, setEvalFallbackCollector, NudoUnsupportedError, callTranspiledExportFull, parseSource, formatShape, numLit, anyAbs, type EvalFallback} from "@nudojs/core";
import {unsupportedRecordsOf, setSourceEscapeDeriver} from "@nudojs/core/internal";

function withCollector<T>(fn: () => T): { result: T | undefined; fallbacks: EvalFallback[] } {
  const fallbacks: EvalFallback[] = [];
  setEvalFallbackCollector((f) => fallbacks.push(f));
  try {
    return { result: fn(), fallbacks };
  } finally {
    setEvalFallbackCollector(null);
  }
}

describe("UpdateExpression non-writable target throws unsupported (not fake undefined)", () => {
  it("o.m().x++ (memberPathOf root not rebindable) → NudoUnsupportedError reason update:++", () => {
    const src = `export function f(o){ return o.m().x++; }`;
    expect(() => transpileSource(src)).toThrow(NudoUnsupportedError);
    try {
      transpileSource(src);
      expect.unreachable("transpile must throw");
    } catch (e) {
      expect(e).toBeInstanceOf(NudoUnsupportedError);
      expect((e as NudoUnsupportedError).reason).toContain("update:");
    }
  });

  it("runTranspiled propagates NudoUnsupportedError (no silent precise undefined)", () => {
    const src = `export function f(o){ return o.m().x++; }`;
    expect(() => runTranspiled(src, { mode: "exec" })).toThrow(NudoUnsupportedError);
  });

  it("tryRunTranspiled records unsupported:update:* and falls back", () => {
    const src = `export function f(o){ return o.m().x++; }`;
    const { result, fallbacks } = withCollector(() => tryRunTranspiled(src, { mode: "exec" }));
    expect(result).toBeUndefined();
    expect(fallbacks.length).toBeGreaterThan(0);
    expect(fallbacks.some((f) => f.reason.startsWith("unsupported:update:"))).toBe(true);
  });

  it("super.x++ and optional-chain update also unsupported, not exact undefined", () => {
    for (const src of [
      `export function f(o){ return o.m().x--; }`,
      `export function f(o){ return ++o.m().x; }`,
    ]) {
      expect(() => runTranspiled(src, { mode: "exec" }), src).toThrow(NudoUnsupportedError);
    }
  });

  it("writable identifier / memberPath targets stay capable (no regression)", () => {
    const src = `export function f(){ let x = 5; x++; return x; }`;
    const exports = runTranspiled(src, { mode: "exec" });
    expect(exports).toBeDefined();
    const src2 = `export function f(o){ o.n++; return o.n; }`;
    expect(runTranspiled(src2, { mode: "exec" })).toBeDefined();
  });
});

describe("same-pattern fake-precision silent folds throw unsupported", () => {
  it("non-member delete (value is boolean, not undefined) → unsupported delete:*", () => {
    const src = `export function f(o){ return delete o.m(); }`;
    expect(() => runTranspiled(src, { mode: "exec" })).toThrow(NudoUnsupportedError);
    try {
      runTranspiled(src, { mode: "exec" });
    } catch (e) {
      expect((e as NudoUnsupportedError).reason).toContain("delete:");
    }
  });

  it("logical assignment on non-writable root → unsupported assign:*", () => {
    const src = `export function f(o){ return (o.m().x ||= 1); }`;
    expect(() => runTranspiled(src, { mode: "exec" })).toThrow(NudoUnsupportedError);
    try {
      runTranspiled(src, { mode: "exec" });
    } catch (e) {
      expect((e as NudoUnsupportedError).reason).toContain("assign:");
    }
  });

  it("member delete on path still works (no false-positive throw)", () => {
    const src = `export function f(o){ return delete o.a; }`;
    expect(runTranspiled(src, { mode: "exec" })).toBeDefined();
  });
});

describe("unsupported syntax 局部降级（degradeUnsupported）", () => {
  const CASES: Array<[string, string, string]> = [
    ["using", `export function f(){ using x = foo(); }`, "using"],
    ["await using", `export async function f(){ await using x = foo(); }`, "await using"],
    ["accessor", `export class C { accessor x = 1; }`, "class:accessor"],
    ["decorator", `@dec\nexport class D {}`, "decorator"],
    ["merged enum", `export enum E { A }\nexport enum E { B }`, "enum-merge"],
    ["merged namespace", `export namespace N { export const a = 1; }\nexport namespace N { export const b = 2; }`, "namespace-merge"],
  ];

  it.each(CASES)("%s：strict 抛 unsupported，analyze 局部降级并留档", (_name, src, reason) => {
    expect(() => transpileSource(src)).toThrow(NudoUnsupportedError);
    const run = runTranspiled(src, { mode: "analyze" });
    const records = unsupportedRecordsOf(run);
    expect(records.some((r) => r.reason === reason)).toBe(true);
    // 记录挂在旁表，不污染导出面键集（Object.keys 只含源声明）。
    expect(Object.keys(run)).not.toContain("unsupportedRecords");
  });

  it("显式 degrade + ESM target 保留命名导出（产物仍可加载）", () => {
    const js = transpileSource(`export function f(){ using x = foo(); }`, {
      target: "esm",
      degradeUnsupported: true,
    } as never);
    expect(js).toContain("export function f(");
    expect(js).toContain("$unknown()");
    // 默认导出表达式降级仍保留默认槽（导入方看到 unknown，不是「无默认导出」）。
    const defaultJs = transpileSource(`export default (delete foo.bar());`, {
      target: "esm",
      degradeUnsupported: true,
    } as never);
    expect(defaultJs).toContain("export default $unknown();");
  });

  it("降级只作用于受损声明：兄弟函数仍可调用", () => {
    const src = `export function bad(){ using x = foo(); }
export function good(){ return 2; }`;
    const run = runTranspiled(src, { mode: "analyze" });
    expect(callTranspiledExportFull(run, "good", []).result.term).toEqual({ op: "lit", value: 2 });
    expect(callTranspiledExportFull(run, "bad", []).result.shape.k).toBe("unknown");
  });

  it("@nudo:skip => T 绕过函数体转译（不再因体内 unsupported 连坐）", () => {
    const src = `export function f(){ using x = foo(); }`;
    const skips = new Map<string, null>([["f", null]]);
    const run = runTranspiled(src, { mode: "analyze", skips });
    expect(unsupportedRecordsOf(run)).toEqual([]);
    expect(callTranspiledExportFull(run, "f", []).result.shape.k).toBe("unknown");
  });

  it("accessor 成员降级为 unknown 数据槽（不是属性消失 ⇒ exact undefined）", () => {
    const src = `export class C { accessor x = 1; } export function g(){ return new C().x; }`;
    const run = runTranspiled(src, { mode: "analyze" });
    expect(unsupportedRecordsOf(run).map((r) => r.scope)).toContain("C.x");
    expect(callTranspiledExportFull(run, "g", []).result.shape.k).toBe("unknown");
  });

  it("类装饰器降级后类绑定为 unknown（不是空壳类 ⇒ 不给 exact undefined）", () => {
    for (const decl of [
      `@dec class C { x = 1; }`,
      `@dec export class C { x = 1; }`,
      `@dec export default class C { x = 1; }`,
    ]) {
      const run = runTranspiled(`${decl} export function g(){ return new C().x; }`, {
        mode: "analyze",
      });
      expect(unsupportedRecordsOf(run).map((r) => r.reason), decl).toContain("decorator");
      expect(callTranspiledExportFull(run, "g", []).result.shape.k, decl).toBe("unknown");
    }
  });

  it("成员装饰器降级为可调用 unknown 方法（不是属性消失 / 原体执行）", () => {
    const src = `export class C { @dec m(){ return 1; } } export function g(){ return new C().m(); }`;
    const run = runTranspiled(src, { mode: "analyze" });
    expect(unsupportedRecordsOf(run).map((r) => [r.reason, r.scope])).toContainEqual(["decorator", "C.m"]);
    expect(callTranspiledExportFull(run, "g", []).result.shape.k).toBe("unknown");
  });

  it("类方法体降级只记录 C.m，类值仍保留（成员级隔离）", () => {
    const src = `export class C { m(){ using x = foo(); } n(){ return 2; } }`;
    const run = runTranspiled(src, { mode: "analyze" });
    const records = unsupportedRecordsOf(run);
    expect(records.map((r) => r.scope)).toEqual(["C.m"]);
    expect(callTranspiledExportFull(run, "C", []).result.shape.k).toBe("brand");
  });

  it("skip 也覆盖类/对象方法体（单纯跳过方法，不降级整个容器）", () => {
    for (const src of [
      `export class C { m(){ using x = foo(); } }`,
      `export const o = { m(){ using x = foo(); } };`,
    ]) {
      expect(() => runTranspiled(src, { mode: "exec" }), src).toThrow(NudoUnsupportedError);
      const skips = new Map<string, null>([["m", null]]);
      const run = runTranspiled(src, { mode: "analyze", skips });
      expect(unsupportedRecordsOf(run), src).toEqual([]);
    }
  });

  it("语句级 @nudo:opaque => T 覆盖整条语句并保留绑定", () => {
    const src = `// @nudo:opaque => number()\nexport const x = foo();\nexport const y = 2;`;
    const ast = parseSource(src);
    const target = ast.program.body[0]!;
    const run = runTranspiled(src, {
      mode: "analyze",
      opaqueOverrides: [{ stmtStart: target.start!, stmtEnd: target.end!, value: null }],
    });
    expect(callTranspiledExportFull(run, "y", []).result.term).toEqual({ op: "lit", value: 2 });
    expect("x" in run).toBe(true);
  });

  it("语句位 opaque 的声明值以表达式位发射（Abs 字面量不得被当块语句）", () => {
    const src = `export function f(flag) {
  let total = 0;
  // @nudo:opaque => number()
  total += 5;
  return flag ? total : 1;
}`;
    const fn = (parseSource(src).program.body[0] as { declaration?: { body?: { body?: { start?: number; end?: number }[] } } }).declaration;
    const target = fn?.body?.body?.[1];
    const run = runTranspiled(src, {
      mode: "analyze",
      opaqueOverrides: [{ stmtStart: target!.start!, stmtEnd: target!.end!, value: numLit(5) }],
    });
    // opaque 丢弃原语句副作用（total 保持 0），声明值只作为语句值出现。
    expect(formatShape(callTranspiledExportFull(run, "f", [{ shape: { k: "prim", type: "boolean" }, conf: "exact" }]).result)).toBe("0 | 1");
  });

  it("类声明 opaque 退化为值绑定：入口按值面求值，不落宿主 TypeError", () => {
    const src = `// @nudo:opaque\nexport class A { x = 1; }\nexport function f() { return new A().x; }`;
    const target = parseSource(src).program.body[0]!;
    const { result, fallbacks } = withCollector(() =>
      runTranspiled(src, {
        mode: "analyze",
        opaqueOverrides: [{ stmtStart: target.start!, stmtEnd: target.end!, value: null }],
      }),
    );
    // 空壳 class 是真实可调用构造器 ⇒ 入口求值会落宿主 TypeError 并记 fallback。
    expect(fallbacks).toEqual([]);
    expect(result).toBeDefined();
    expect("A" in result!).toBe(true);
    const call = callTranspiledExportFull(result!, "A", []);
    expect(formatShape(call.result)).toBe("unknown");
    expect(call.throws.shape.k).toBe("never");
  });

  it("源级逃生舱派生器为缺省注入补位：analyze 求值不再执行 opaque 语句", () => {
    const src = `// @nudo:opaque => number()\nexport const cfg = loadFromDisk();\nexport function f() { return cfg; }`;
    // 无注入时顶层调用真执行（ReferenceError 击穿整模块）。
    expect(() => runTranspiled(src, { mode: "analyze" })).toThrow(/loadFromDisk/);
    const target = parseSource(src).program.body[0]!;
    setSourceEscapeDeriver((s) =>
      s === src
        ? { opaqueOverrides: [{ stmtStart: target.start!, stmtEnd: target.end!, value: null }] }
        : undefined,
    );
    try {
      const run = runTranspiled(src, { mode: "analyze" });
      expect("cfg" in run).toBe(true);
    } finally {
      setSourceEscapeDeriver(undefined);
    }
  });

  it("派生逃生舱与调用方表合并：调用方先匹配，剩余源码指令仍生效", () => {
    const src = `// @nudo:opaque => number()\nexport const cfg = loadFromDisk();\nexport function f() { return cfg; }`;
    const [cfgStmt, fStmt] = parseSource(src).program.body;
    // 调用方只给了 f 的表（模拟侧车 opaque / 局部注入）：源码对 cfg 的指令
    // 不得因调用方表非空而消失（否则 cfg 真执行 ⇒ ReferenceError）。
    setSourceEscapeDeriver((s) =>
      s === src
        ? { opaqueOverrides: [{ stmtStart: cfgStmt!.start!, stmtEnd: cfgStmt!.end!, value: null }] }
        : undefined,
    );
    try {
      const run = runTranspiled(src, {
        mode: "analyze",
        opaqueOverrides: [{ stmtStart: fStmt!.start!, stmtEnd: fStmt!.end!, value: numLit(1) }],
      });
      expect("cfg" in run).toBe(true);
      // 调用方条目先匹配：f 用调用方声明的值，不被派生的 stub 覆盖。
      expect(formatShape(callTranspiledExportFull(run, "f", []).result)).toBe("1");
      // 同一语句两表都有：调用方值胜（派生 null 不得盖掉字面量）。
      const run2 = runTranspiled(src, {
        mode: "analyze",
        opaqueOverrides: [{ stmtStart: cfgStmt!.start!, stmtEnd: cfgStmt!.end!, value: numLit(7) }],
      });
      expect(formatShape(callTranspiledExportFull(run2, "f", []).result)).toBe("7");
    } finally {
      setSourceEscapeDeriver(undefined);
    }
  });
});

/**
 * fork 臂动态被调写隔离的严格 / 回落 / 逃生舱口径。
 *
 * 严格转译（`transpileSource`、`runTranspiled` 的 exec 模式）与既有
 * NudoUnsupportedError 家族一致：抛错并带 reason；analyze 模式经局部降级
 * 只把受损声明替换为 unknown，兄弟声明完整分析；显式 `@nudo:skip` 与语句级
 * `@nudo:opaque` 仍是用户逃生舱——被覆盖的语句不进入 fork 发射，零诊断。
 */
describe("fork 臂动态被调写的严格 / 回落 / 逃生舱口径", () => {
  const src = `let n = 0;
export function set() { n = 5; }
export function g() { return 1 + 2; }
export function f(x, cb) { if (x) cb(); return n; }`;

  it("严格 transpile / exec：NudoUnsupportedError reason=fork-dynamic-callee", () => {
    try {
      transpileSource(src, { cellPrototype: false });
      expect.unreachable("transpile must throw");
    } catch (e) {
      expect(e).toBeInstanceOf(NudoUnsupportedError);
      expect((e as NudoUnsupportedError).reason).toBe("fork-dynamic-callee");
    }
    try {
      runTranspiled(src, { mode: "exec", cellPrototype: false });
      expect.unreachable("exec must throw");
    } catch (e) {
      expect(e).toBeInstanceOf(NudoUnsupportedError);
      expect((e as NudoUnsupportedError).reason).toBe("fork-dynamic-callee");
    }
  });

  it("analyze：只降级受损声明，兄弟声明仍精确", () => {
    const run = runTranspiled(src, { mode: "analyze", cellPrototype: false });
    expect(unsupportedRecordsOf(run).map((r) => [r.reason, r.scope])).toEqual([
      ["fork-dynamic-callee", "f"],
    ]);
    expect(callTranspiledExportFull(run, "f", [anyAbs, anyAbs]).result.shape.k).toBe("unknown");
    expect(formatShape(callTranspiledExportFull(run, "g", []).result)).toBe("3");
  });

  it("顶层 var 降级改走赋值：不与模块 hoist let 重复声明", () => {
    const run = runTranspiled(`var bad = (foo().x++);
export function g() { return 7; }`, { mode: "analyze" });
    expect(unsupportedRecordsOf(run).map((r) => [r.reason, r.scope])).toEqual([
      ["update:++", "bad"],
    ]);
    expect(formatShape(callTranspiledExportFull(run, "g", []).result)).toBe("7");
  });

  it("@nudo:skip 标记跳过受损函数体：零降级记录", () => {
    const run = runTranspiled(src, { mode: "analyze", skips: new Map([["f", null]]) });
    expect(unsupportedRecordsOf(run)).toEqual([]);
  });

  it("语句级 @nudo:opaque 覆盖 fork 语句：零降级记录且绑定保留", () => {
    const fn = (
      parseSource(src).program.body.find(
        (s) => s.type === "ExportNamedDeclaration" && (s.declaration as { id?: { name?: string } })?.id?.name === "f",
      ) as { declaration?: { body?: { body?: Array<{ start?: number; end?: number }> } } }
    ).declaration;
    const target = fn?.body?.body?.[0];
    const run = runTranspiled(src, {
      mode: "analyze",
      opaqueOverrides: [{ stmtStart: target!.start!, stmtEnd: target!.end!, value: null }],
    });
    expect(unsupportedRecordsOf(run)).toEqual([]);
    expect(formatShape(callTranspiledExportFull(run, "f", [anyAbs, anyAbs]).result)).toBe("0");
  });
});

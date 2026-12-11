/**
 * Function.prototype.call/apply/bind 的 thisArg 被丢弃：
 * 求值引擎函数体 this 恒折 undefined，g.call(5) 里 typeof this 折 "undefined"
 * （原生 strict 下 this === 5 → "number"）；bind 的 bound this 同样丢失。
 * 修复：函数体含 this 时用宿主 this（$rawThis）注入，
 * call/apply/bind 把 thisArg 作为宿主 this 传递。
 */
import { describe, it, expect } from "vitest";
import { litValue, type Abs } from "@nudojs/core";
import { call } from "./eval-helpers.ts";
import { checkSource } from "../check/check.ts";
import {
  runTranspiled,
  callTranspiledExportFull,
  setEvalCallCollector,
  asAbsVal,
  absToString,
  transpileSource,
  $lit,
  type EvalCallRecord,
} from "../index.ts";

describe("evaluator call/apply/bind thisArg", () => {
  it("call passes primitive thisArg (strict: no boxing)", () => {
    const g = "function g(){ return typeof this; }";
    expect(litValue(call(`export function f() { ${g} return g.call(5); }`).result)).toEqual({ ok: true, value: "number" });
    expect(litValue(call(`export function f() { ${g} return g.call("x"); }`).result)).toEqual({ ok: true, value: "string" });
    expect(litValue(call(`export function f() { ${g} return g.call(true); }`).result)).toEqual({ ok: true, value: "boolean" });
    expect(litValue(call(`export function f() { ${g} return g.call(null); }`).result)).toEqual({ ok: true, value: "object" });
    expect(litValue(call(`export function f() { ${g} return g.call(undefined); }`).result)).toEqual({ ok: true, value: "undefined" });
  });

  it("apply passes thisArg", () => {
    const g = "function g(){ return typeof this; }";
    expect(litValue(call(`export function f() { ${g} return g.apply(5, []); }`).result)).toEqual({ ok: true, value: "number" });
    expect(litValue(call(`export function f() { ${g} return g.apply(null, []); }`).result)).toEqual({ ok: true, value: "object" });
  });

  it("call with identity check", () => {
    expect(litValue(call(`export function f() { function g(){ return this === 5; } return g.call(5); }`).result)).toEqual({ ok: true, value: true });
    expect(litValue(call(`export function f() { function g(){ return this === null; } return g.call(null); }`).result)).toEqual({ ok: true, value: true });
  });

  it("bind remembers bound this and args", () => {
    expect(litValue(call(`export function f() { function add(a, b){ return this + a + b; } const g = add.bind(10, 1); return g(2); }`).result)).toEqual({ ok: true, value: 13 });
    expect(litValue(call(`export function f() { function add(a, b){ return this + a + b; } return add.bind(10, 1, 2)(); }`).result)).toEqual({ ok: true, value: 13 });
    expect(litValue(call(`export function f() { function g(){ return typeof this; } const h = g.bind(5); return h(); }`).result)).toEqual({ ok: true, value: "number" });
  });

  it("function expression receiver", () => {
    expect(litValue(call(`export function f() { const g = function(){ return typeof this; }; return g.call(5); }`).result)).toEqual({ ok: true, value: "number" });
  });

  it("method call passes object thisArg", () => {
    const r = call(`export function f() { const o = {n: 9, get(){ return this.n; }}; return o.get.call({n: 1}); }`);
    expect(litValue(r.result)).toEqual({ ok: true, value: 1 });
  });

  it("plain call keeps strict undefined this", () => {
    expect(litValue(call(`export function f() { function g(){ return typeof this; } return g(); }`).result)).toEqual({ ok: true, value: "undefined" });
  });
});

/**
 * BUG-127：自有访问器 `length`（对象字面量 getter / Object.defineProperty）
 * 在 `$len` 与 `f.apply` 的 array-like 展开处绕过 accessorTable——`$len` 折
 * exact undefined、apply 按 0 实参调用（NaN），getter 副作用丢失；而
 * Array.from 的同款访问器已走 accessorReadDomain（两面结论相反）。修复：
 * 两个消费点与 Array.from 同口径（读一次、副作用一次）。
 */
describe("自有访问器 length 的读取（$len / Function.prototype.apply）（BUG-127）", () => {
  it("$len 求值对象字面量 / defineProperty 的自有 getter", () => {
    expect(
      litValue(call(`export function f() { const o = { get length() { return 2; } }; return o.length; }`).result),
    ).toEqual({ ok: true, value: 2 });
    expect(
      litValue(
        call(
          `export function f() { let n = 0; const o = { get length() { n++; return 3; } }; const x = o.length; return x + ":" + n; }`,
        ).result,
      ),
    ).toEqual({ ok: true, value: "3:1" });
    expect(
      litValue(
        call(
          `export function f() { const o = {}; Object.defineProperty(o, "length", { get() { return 7; }, configurable: true }); return o.length; }`,
        ).result,
      ),
    ).toEqual({ ok: true, value: 7 });
  });

  it("apply 的 array-like 实参按访问器 length / 索引展开", () => {
    expect(
      litValue(
        call(
          `export function f() { const o = { get length() { return 3; }, 0: 1, 1: 2, 2: 3 }; function g(a, b, c) { return a + b + c; } return g.apply(null, o); }`,
        ).result,
      ),
    ).toEqual({ ok: true, value: 6 });
  });

  it("对照：数据槽 array-like 与真数组实参不变", () => {
    expect(
      litValue(
        call(
          `export function f() { const o = { length: 3, 0: 1, 1: 2, 2: 3 }; function g(a, b, c) { return a + b + c; } return g.apply(null, o); }`,
        ).result,
      ),
    ).toEqual({ ok: true, value: 6 });
    expect(
      litValue(
        call(
          `export function f() { function g(a, b, c) { return a + b + c; } return g.apply(null, [1,2,3]); }`,
        ).result,
      ),
    ).toEqual({ ok: true, value: 6 });
  });
});

/**
 * BUG-1071：`.call` / `.apply` / bind 产物调用的调用点见证（BUG-045）此前只在
 * 成功路径发——调用抛出时 `finally` 之前的 `noteIndirectCall` 根本没执行 ⇒
 * `nudo test` 里这条间接调用的现场像「从没执行过」。修复：调用包进 thunk，
 * 记录在 `finally` 发（`threw: true` + `throwPayloadOf(e)`，与类方法/属性值
 * 派发同形）。
 */
describe("间接调用抛出也发调用点见证（BUG-1071）", () => {
  function recordsOf(src: string, fnName = "f"): EvalCallRecord[] {
    const records: EvalCallRecord[] = [];
    const prev = setEvalCallCollector((r) => records.push(r));
    try {
      const run = runTranspiled(src, { mode: "analyze" });
      callTranspiledExportFull(run, fnName, []);
    } finally {
      setEvalCallCollector(prev);
    }
    return records;
  }

  const THROWING = `function boom() { throw new TypeError("x"); }`;

  it(".call 抛出：record.threw = true，载荷为 TypeError brand", () => {
    const rec = recordsOf(`export function f() { ${THROWING} boom.call(null); }`).find(
      (r) => r.fnName === "boom",
    );
    expect(rec).toBeDefined();
    expect(rec!.threw).toBe(true);
    expect(rec!.result.shape.k).toBe("brand");
    expect((rec!.result.shape as { name?: string }).name).toBe("TypeError");
  });

  it(".apply 抛出同款见证", () => {
    const rec = recordsOf(`export function f() { ${THROWING} boom.apply(null, []); }`).find(
      (r) => r.fnName === "boom",
    );
    expect(rec).toBeDefined();
    expect(rec!.threw).toBe(true);
  });

  it("bind 产物调用抛出同款见证", () => {
    const rec = recordsOf(`export function f() { ${THROWING} const g = boom.bind(null); g(); }`).find(
      (r) => r.fnName === "boom",
    );
    expect(rec).toBeDefined();
    expect(rec!.threw).toBe(true);
  });

  it("对照：未抛的 .call 见证仍 threw = false", () => {
    const rec = recordsOf(
      `export function f() { function ok() { return 1; } ok.call(null); }`,
    ).find((r) => r.fnName === "ok");
    expect(rec).toBeDefined();
    expect(rec!.threw).toBe(false);
  });
});

/**
 * bind 产物的观测 Abs 携带**目标签名**：绑定 this 不改签名；已绑定的 n 个
 * 实参从形参表前缀消去（paramTypes / 逐位可省略标记同切片）、返回类型原样
 * 保留、`length` = 目标 length − n（原生 Function.prototype.bind 语义）。
 * 此前产物只带 params + apply 钩子 ⇒ `(x, y) => ?`（返回位丢失、length 不可判）。
 */
describe("bind 产物携带目标签名（形参前缀消去 / 返回类型保留 / length 递减）", () => {
  const sig = (body: string) => {
    const r = checkSource("/t/bind-sig.js", `export function f() { ${body} }`);
    return r.signatures.find((s) => s.name === "f")?.display;
  };
  const G = `const g = (x: number, y: string): string => y;`;

  it("bind(null) 签名原样；bind(null, 1) 消去首参；bind(null, 1, \"b\") ⇒ 无参", () => {
    expect(sig(`${G} return g.bind(null);`)).toBe("(number, string) => string");
    expect(sig(`${G} return g.bind(null, 1);`)).toBe("(string) => string");
    expect(sig(`${G} return g.bind(null, 1, "b");`)).toBe("() => string");
  });

  it("length = 目标 length − 已绑定实参数（下限 0）", () => {
    expect(
      litValue(
        call(
          `export function f() { ${G} return [g.length, g.bind(null).length, g.bind(null, 1).length, g.bind(null, 1, "b").length, g.bind(null, 1, "b", 3).length].join(":"); }`,
        ).result,
      ),
    ).toEqual({ ok: true, value: "2:2:1:0:0" });
  });

  it("链式 bind 与绑定后调用：add.bind(10).bind(null, 1)(2) ⇒ 13；g.bind(null, 1)(\"b\") ⇒ \"b\"（返回位保留）", () => {
    expect(
      litValue(call(`export function f() { function add(a, b){ return this + a + b; } return add.bind(10).bind(null, 1)(2); }`).result),
    ).toEqual({ ok: true, value: 13 });
    expect(litValue(call(`export function f() { ${G} return g.bind(null, 1)("b"); }`).result)).toEqual({
      ok: true,
      value: "b",
    });
  });

  it("实参类型不符的调用按 JS 动态语义返回实参本身（不折成标注类型）", () => {
    expect(litValue(call(`export function f() { ${G} const b = g.bind(null, 1); return b(2); }`).result)).toEqual({
      ok: true,
      value: 2,
    });
  });
});

/**
 * 函数**声明**的源码注解随签名戳进值位置。声明转译后是宿主函数：值位置
 * （别名 / `bind` 结果 / dts 常量形态）此前只剩 `fn.length` / `fn.name` ⇒
 * `(arg0: unknown) => unknown`。戳 `$fnSigStamp(<名>, {…纯数据…})` 提升在
 * **语句表顶部**（任何语句之前执行）、按**函数值**键控——两条规定各钉一组：
 * - 先用后声明（模块顶层 / 函数体内）在读到声明之前就是完整签名；
 * - 名字被重赋值后戳不跟新值走（声明位的戳晚于在先的重赋值 ⇒ 会盖到新值上）。
 */
describe("函数声明的签名戳（先用后声明 / 函数体内 / 重赋值 / 提升位）", () => {
  const NUMBER = "number #exact";
  /** 值位置函数的签名事实（形参名 / 形参域 / 返回域） */
  const sigOf = (v: unknown) => {
    const shape = (asAbsVal(v) as { shape: { params?: string[]; paramTypes?: Abs[]; returnType?: Abs } }).shape;
    return {
      params: shape.params,
      ptypes: (shape.paramTypes ?? []).map((p) => absToString(p)),
      ret: shape.returnType === undefined ? undefined : absToString(shape.returnType),
    };
  };
  const exportOf = (src: string, name: string): unknown => (runTranspiled(src) as Record<string, unknown>)[name];
  /** 转译产物的语句表（去掉说明注释 + 运行时 import 行那一段） */
  const stmtsText = (src: string): string => transpileSource(src).split("\n\n").slice(1).join("\n\n");
  /** tuple Abs 的元素 Abs */
  const tupleAbsEls = (v: unknown): Abs[] => (asAbsVal(v) as { shape: { elements: Abs[] } }).shape.elements;
  const stampLines = (src: string): string[] => stmtsText(src).split("\n").filter((l) => l.includes("$fnSigStamp("));
  /**
   * 一行里的自由标识符（对绑定的引用）。不算：JSON 串（键名 / 字符串字面量
   * 类型 / 形参名）、字面量关键字、对象裸键名。
   */
  const freeIdents = (line: string): string[] => [
    ...new Set(
      line
        .replace(/"(?:[^"\\]|\\.)*"/g, '""')
        .replace(/\b(?:true|false|null|undefined)\b/g, "")
        .replace(/(?<![\w$".])[A-Za-z_$][\w$]*\s*:(?!:)/g, "")
        .match(/(?<![\w$.])[A-Za-z_$][\w$]*/g) ?? [],
    ),
  ];

  const TOP_LEVEL = `export const bound = f.bind(null);
export const alias = f;
export function f(x: number): number { return x; }
`;

  it("模块顶层先用后声明：bind 结果与别名都带声明的签名", () => {
    expect(sigOf(exportOf(TOP_LEVEL, "bound"))).toEqual({ params: ["x"], ptypes: [NUMBER], ret: NUMBER });
    expect(sigOf(exportOf(TOP_LEVEL, "alias"))).toEqual({ params: ["x"], ptypes: [NUMBER], ret: NUMBER });
  });

  it("戳提升在语句表顶部、先于第一条语句；运行时 import 行带算子", () => {
    const lines = stampLines(TOP_LEVEL);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.startsWith('$fnSigStamp(f, { params: ["x"], paramTypes: [{ "shape": { "k": "prim", "type": "number" }')).toBe(
      true,
    );
    const stmts = stmtsText(TOP_LEVEL).split("\n");
    expect(stmts[0]).toBe(lines[0]);
    // 无注解 / 无声明的产物里没有任何戳（下方逐字节 golden 另钉）
    expect(stmts.indexOf(lines[0]!)).toBeLessThan(stmts.findIndex((l) => l.startsWith("export let bound = ")));
    expect(transpileSource(TOP_LEVEL).split("\n").find((l) => l.startsWith("import {"))).toContain("$fnSigStamp");
  });

  it("无注解的函数声明：不发戳，产物逐字节不变", () => {
    // golden：`transpileSource` 的语句表（import 行随运行时算子集变动，不钉）
    expect(
      stmtsText(`export const bound = f.bind(null);
export function f(x) { return x; }
`),
    ).toBe(
      [
        "export let bound = $invoke(f, \"bind\", () => [$lit(null)], [1, 21]);",
        "$recordBinding(\"bound\", bound);",
        "export function f(x) {",
        "    x = $absVal(x);",
        "    return(x);",
        "}",
        "",
      ].join("\n"),
    );
  });

  it("名字被重赋值 ⇒ 戳不跟新函数值走", () => {
    const src = `function other(y) { return y; }
f = other;
export const q = f;
export function f(x: number): number { return x; }
`;
    // `q` 的值是 `other`：形参名取自 `other.length`，没有 `f` 的形参域 / 返回域
    expect(sigOf(exportOf(src, "q"))).toEqual({ params: ["arg0"], ptypes: [], ret: undefined });
  });

  it("戳按函数值键控：同进程先分析带注解的 A 再分析同名的 B，B 不带 A 的签名", () => {
    const a = runTranspiled(`export const p = f;
export function f(x: number): number { return x; }
`);
    const b = runTranspiled(`export const p = f;
export function f(x) { return x; }
`);
    expect(sigOf((a as Record<string, unknown>)["p"]).ptypes).toEqual([NUMBER]);
    // B 没有戳：门面只认得宿主函数的 length ⇒ 形参名是 `arg0`
    expect(sigOf((b as Record<string, unknown>)["p"])).toEqual({ params: ["arg0"], ptypes: [], ret: undefined });
  });

  it("函数体内先用后声明：声明之前取到的 bind 结果已带签名", () => {
    const ex = runTranspiled(`export function outer() {
  const bound = inner.bind(null);
  function inner(x: number): number { return x; }
  return bound;
}
`);
    expect(sigOf(callTranspiledExportFull(ex, "outer", []).result)).toEqual({
      params: ["x"],
      ptypes: [NUMBER],
      ret: NUMBER,
    });
  });

  it("generator / async 声明与早退拆分：戳落在真正导出的函数值上", () => {
    const src = `export function pick(b: boolean) {
  if (b) return 1;
  function early(x: number): number { return x; }
  function* gen(x: number): Generator<number> { yield x; }
  return [early.bind(null), gen(1)];
}
export const it = gen(1);
export function* gen(x: number): Generator<number> { yield x; }
export const p = af(2);
export async function af(x: number): Promise<number> { return x; }
`;
    const ex = runTranspiled(src);
    const els = tupleAbsEls(callTranspiledExportFull(ex, "pick", [$lit(false)]).result);
    expect(els).toHaveLength(2);
    expect(sigOf(els[0])).toEqual({ params: ["x"], ptypes: [NUMBER], ret: NUMBER });
    expect(absToString(els[1]!)).toContain("next: fn()");
    expect(sigOf(exportOf(src, "gen")).ptypes).toEqual([NUMBER]);
    expect(absToString(exportOf(src, "it") as Abs)).toContain("next: fn()");
    expect(sigOf(exportOf(src, "af")).ptypes).toEqual([NUMBER]);
    expect(absToString(exportOf(src, "p") as Abs)).toBe("promise<number> #path");
  });

  it("提升戳是纯数据：行上除算子与声明自身的名字外没有标识符（含非有限数字面量类型）", () => {
    const src = `export const use = () => [h(1), w(1), d(1), q(1), r(1), t(1), u(1), c(1), z(1), g(1), a(1), inf(1), neg(1), big(1)];
export function outer(b: boolean) {
  const out = [];
  { function h(a: number): number { return a; } out.push(h); }
  if (b) { function t(a: number): number { return a; } out.push(t); }
  try { function u(a: number): number { return a; } out.push(u); } catch (e) { function c(a: number): number { return a; } out.push(c); } finally { function z(a: number): number { return a; } out.push(z); }
  return out;
}
export function run(xs: number[]) {
  const out = [];
  for (const x of xs) { function w(a: number): number { return a; } out.push(w); }
  while (xs.length) { function d(a: number): number { return a; } out.push(d); break; }
  for (let i = 0; i < 1; i++) { function q(a: number): number { return a; } out.push(q); }
  for (const k in xs) { function r(a: number): number { return a; } out.push(r); }
  return out;
}
export function* g(x: number): Generator<number> { yield x; }
export async function a(x: number): Promise<number> { return x; }
export function inf(x: 1e999): number { return x; }
export function neg(x: -1e999): number { return x; }
export function big(x: 9007199254740993n): 1n { return x; }
`;
    const lines = stampLines(src);
    expect(lines.length).toBeGreaterThanOrEqual(12);
    for (const line of lines) {
      const name = /^\s*\$fnSigStamp\(([\w$]+), /.exec(line)?.[1];
      expect(name, line).toBeDefined();
      expect(freeIdents(line).sort(), line).toEqual(["$fnSigStamp", name].sort());
    }
    // 非有限数在 `entryAbsLiteralSourceOf` 里是全局读点（Infinity）⇒ 提升戳改成算术字面量
    expect(lines.some((l) => l.startsWith("$fnSigStamp(inf, ") && l.includes('"value": (1/0)'))).toBe(true);
    expect(lines.some((l) => l.startsWith("$fnSigStamp(neg, ") && l.includes('"value": -(1/0)'))).toBe(true);
    expect(lines.some((l) => l.startsWith("$fnSigStamp(big, ") && l.includes('"value": 9007199254740993n'))).toBe(true);
  });
});

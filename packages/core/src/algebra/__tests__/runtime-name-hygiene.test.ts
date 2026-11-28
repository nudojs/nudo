/**
 * 运行时名卫生（消费方可见行为）：用户标识符与引擎注入名同名时，三条
 * compile-exec 路径（模块单元 / 函数体单元 / 表达式单元）都必须给出原生语义。
 *
 * 引擎把运行时符号（算子 `$add` / `$call` 与非 `$` 前缀的运行时帮手
 * `isDefinitelyTrue` / `NudoThrow` …）作为 `new Function` 的形参注入，生成码
 * 按名引用它们。用户源码 / 闭包绑定键 / 表达式绑定键一旦同名，生成码里的
 * 引用就被用户绑定捕获（`x is not a function` / 值被偷换），或单元因重复
 * 形参编译失败而退化。本文件按路径钉住：同名的用户绑定按自己的名字解析。
 */
import { describe, expect, it } from "vitest";
import { parseExpression } from "@babel/parser";
import type { Abs } from "../abs.ts";
import { litValue, numLit } from "../abs.ts";
import { absFunction } from "../abs-fn.ts";
import { emptyEnv } from "../ast-env.ts";
import { parseSource } from "../parse-source.ts";
import { formatAbs } from "../format/format.ts";
import { $call } from "../exec/call.ts";
import {
  callTranspiledExportFull,
  evalExprAbs,
  getEvalFallbackStats,
  resetEvalFallbackStats,
  runTranspiled,
} from "../exec/run.ts";
import { transpileSource } from "../exec/transpile.ts";
import { $lit } from "../exec/runtime/state.ts";

const OP_NAMED = [
  "$catchReturn",
  "$loopReturn",
  "$pushLoopExit",
  "$tryCurrentMark",
  "$tryDetachSoftCatch",
  "$tryDigestSoftCatch",
  "$tryDiscardSoft",
  "$tryMark",
  "$tryOrphanSoft",
  "$tryPopMark",
  "$tryReleaseSoftCatch",
  "$tryReleaseSoftOut",
  "$tryTakeSince",
];

function callOf(exports: Record<string, unknown>, name: string, args: Abs[]): Abs {
  const r = callTranspiledExportFull(exports, name, args);
  expect(litValue(r.throws)).toEqual({ ok: false });
  return r.result;
}

describe("runtime name hygiene across compile-exec units", () => {
  it("exports many functions named like runtime operators and calls each by its own name", () => {
    const src =
      OP_NAMED.map((n, i) => `export function ${n}(x) { return x + ${i}; }`).join("\n") +
      "\nexport function useAll(a) { return $tryMark(a) + $tryPopMark(a) + $tryTakeSince(a); }\n";
    const ex = runTranspiled(src, { mode: "exec", filename: "op-named.ts", modules: {} });

    expect(Object.keys(ex).filter((k) => k.startsWith("$")).sort()).toEqual([...OP_NAMED].sort());
    // 导出槽的 thunk 按源名拼文本：每个名字都必须解析到各自的函数
    for (const [i, name] of OP_NAMED.entries()) {
      expect(litValue(callOf(ex, name, [$lit(1)])), name).toEqual({ ok: true, value: 1 + i });
    }
    // 8 + 10 + 13
    expect(litValue(callOf(ex, "useAll", [$lit(1)]))).toEqual({ ok: true, value: 31 });
  });

  it("keeps a CommonJS module working when it declares names like the prelude operators", () => {
    const src = [
      "function $obj() { return 0; }",
      "const $get = (o, k) => o[k];",
      'module.exports = { v: 1, n: $obj(), m: $get({ a: 7 }, "a") };',
      "",
    ].join("\n");
    const ex = runTranspiled(src, { mode: "exec", filename: "cjs-op-names.ts", modules: {} });
    expect(formatAbs(ex.default as Abs).replace(/\s+/g, " ")).toBe("{ v: 1, n: 0, m: 7 } #exact");
  });

  it("reads expression-unit bindings whose keys are named like runtime operators or helpers", () => {
    const cases: Array<[string, string, Record<string, Abs>, unknown]> = [
      ["operator key", "$add", { $add: $lit(5) }, 5],
      ["operator key in an operator call", "a + $add", { a: $lit(2), $add: $lit(5) }, 7],
      ["helper key", "isDefinitelyTrue", { isDefinitelyTrue: $lit(7) }, 7],
      ["signal key", "NudoThrow + 1", { NudoThrow: $lit(7) }, 8],
    ];
    for (const [label, expr, bindings, expected] of cases) {
      const result = evalExprAbs(parseExpression(expr) as never, bindings);
      expect(litValue(result), label).toEqual({ ok: true, value: expected });
    }
  });

  it("compiles a strict function body whose closure variable is named like a runtime helper", () => {
    for (const name of ["isDefinitelyTrue", "NudoThrow", "asAbsVal", "$add"]) {
      resetEvalFallbackStats();
      const decl = parseSource(`function f(x) { if (x > 0) { return ${name}; } return 0; }`)
        .program.body[0] as unknown as { body: never };
      const env = emptyEnv();
      env.vars.set(name, numLit(7));
      const f = absFunction(["x"], { body: decl.body, env, strict: true });
      expect(litValue($call(f, [numLit(1)])), name).toEqual({ ok: true, value: 7 });
      // 单元必须真的走编译路径（编译面回落会记 internal）
      expect(getEvalFallbackStats().internal, name).toBe(0);
    }
  });

  it("leaves text and keys that merely mention an operator name untouched", () => {
    const src = [
      "function $get(o, k) { return o[k]; }",
      'export const help = "call $get(obj, key) to read";',
      "export const o = { $get() { return 2; }, $set: 3 };",
      'export function read(obj) { return $get(obj, "x") + help.length; }',
      "export function n() { return o.$get() + o.$set; }",
      "export function keys() { return Object.keys(o).join(\",\"); }",
      "",
    ].join("\n");
    const ex = runTranspiled(src, { mode: "exec", filename: "mentions.ts", modules: {} });

    expect(litValue(ex.help as Abs)).toEqual({ ok: true, value: "call $get(obj, key) to read" });
    // 10 + "call $get(obj, key) to read".length (27)
    expect(litValue(callOf(ex, "read", [$lit({ x: 10 })]))).toEqual({ ok: true, value: 37 });
    expect(litValue(callOf(ex, "n", []))).toEqual({ ok: true, value: 5 });
    expect(litValue(callOf(ex, "keys", []))).toEqual({ ok: true, value: "$get,$set" });
  });

  it("resolves an imported binding named like a runtime operator", () => {
    const dep = "export function $tryMark(x) { return x + 1; }\nexport let base = 10;\n";
    const src = 'import { $tryMark, base } from "./dep.ts";\nexport function f(x) { return $tryMark(x) + base; }\n';
    const depEx = runTranspiled(dep, { mode: "exec", filename: "/t/dep.ts", modules: {} });
    const ex = runTranspiled(src, {
      mode: "exec",
      filename: "/t/main.ts",
      modules: { "./dep.ts": { named: depEx, evaluated: true } },
    });
    expect(litValue(callOf(ex, "f", [$lit(1)]))).toEqual({ ok: true, value: 12 });
  });

  it("keeps the emitted module text unchanged when no name collides", () => {
    const typesOnly = transpileSource("export type T = 1;\n", { filename: "types.ts" });
    // 说明行 / 运行时 import 行 / 一个空行 / 文件结束；无改名标记
    expect(typesOnly.split("\n").slice(1)).toEqual([
      expect.stringMatching(/^import \{ \$absVal, \$add, .*\} from "@nudojs\/core\/exec";$/),
      "",
      "",
    ]);
    expect(typesOnly.includes("nudo-op-renames")).toBe(false);

    const plain = transpileSource("export const s = 1 + 2;\n", { filename: "plain.ts" });
    expect(plain.startsWith(typesOnly)).toBe(true);
    expect(plain.slice(typesOnly.length)).toMatch(/^export let s = \$add\(\$lit\(1\), \$lit\(2\)\);\n/);

    const collided = transpileSource(
      "const $add = (a: number, b: number) => a + b;\nexport const s = 1 + 2;\n",
      { filename: "collided.ts" },
    );
    // 改名标记在首行，其后布局与无冲突时相同；用户的 $add 保留原名，算子引用走别名
    expect(collided.split("\n")[0]).toBe('//@nudo-op-renames {"$add":"$add$1"}');
    expect(collided.slice(collided.indexOf("\n") + 1)).toMatch(/^\/\/ nudo evaluator transpile[^\n]*\n/);
    expect(collided).toContain("let $add = $fnVal(");
    expect(collided).toContain("export let s = $add$1($lit(1), $lit(2));");
  });

  it("keeps user names and strings that merely look like hygiene placeholders", () => {
    // 占位名 `__nudoHyg{k}` 不是发射绑定（收尾必还原），但它的取法必须避让
    // 一切**嵌着**占位词形的用户文本：等值（相等即撞）、子串（收尾按子串
    // 还原 ⇒ 会把 `x__nudoHyg0y` 改坏）、字符串字面量整值。
    const src = [
      "function $add(a, b) { return a + b; }",
      "const __nudoHyg0 = 5;",
      "const x__nudoHyg1y = 6;",
      "const __nudoHyg2z = 7;",
      'export const text = "__nudoHyg3";',
      "export function f() { return $add(__nudoHyg0, x__nudoHyg1y) + __nudoHyg2z; }",
      'export function g() { return $add(text.length, x__nudoHyg1y); }',
      'export const names = Object.keys({ __nudoHyg0, x__nudoHyg1y, __nudoHyg2z }).join("|");',
      "",
    ].join("\n");
    const ex = runTranspiled(src, { mode: "exec", filename: "placeholder-lookalike.ts", modules: {} });

    // (5 + 6) + 7
    expect(litValue(callOf(ex, "f", []))).toEqual({ ok: true, value: 18 });
    // "__nudoHyg3".length (10) + 6
    expect(litValue(callOf(ex, "g", []))).toEqual({ ok: true, value: 16 });
    expect(litValue(ex.text as Abs)).toEqual({ ok: true, value: "__nudoHyg3" });
    expect(litValue(ex.names as Abs)).toEqual({
      ok: true,
      value: "__nudoHyg0|x__nudoHyg1y|__nudoHyg2z",
    });

    const emitted = transpileSource(src, { filename: "placeholder-lookalike.ts" });
    // 取到的占位名（第 5 个空闲序号）不出现在产物里；用户词形原样
    expect(emitted).not.toContain("__nudoHyg4");
    expect(emitted).toContain("function $add(a, b) {");
    expect(emitted).toContain("x__nudoHyg1y");
    expect(emitted).not.toContain("$addy");
  });
});

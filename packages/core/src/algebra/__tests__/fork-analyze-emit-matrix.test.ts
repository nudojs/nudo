/**
 * Phase 3 分析/发射分层矩阵回归：
 * - analyze-strip 顶层 `if` 用**完整写集**判定（纯堆写也保留可观察副作用），
 *   而 emitter 的 fork/switch 槽位只用词法写集（纯堆写/循环/早退导入无槽）；
 * - 函数体顶层 `if` / `switch` / early-return / for / while 的写入类别矩阵：
 *   pure heap write、lexical local、called closure、closure shadow accessor、
 *   param/let/member、early-return，native 差分与槽位断言。
 */
import { describe, it, expect, beforeEach } from "vitest";
import { litValue, type Abs } from "../abs.ts";
import { formatAbs } from "../format/format.ts";
import { $lit } from "../exec/runtime/state.ts";
import { transpileSource } from "../exec/transpile.ts";
import { runTranspiled, callTranspiledExportFull } from "../exec/run.ts";
import { resetEngineCaches } from "./eval-helpers.ts";

const FORK_SLOT = /__fk\d+(?:set)?_|__sw\d+(?:set)?_|__nudoAcc\d+_|\$forkBaseline\(/;

function nativeCall(src: string, fnName: string, args: unknown[]): unknown {
  const code = src.replace(/\bexport\s+/g, "");
  // eslint-disable-next-line no-new-func
  return new Function("__args", `${code}\nreturn ${fnName}(...__args);`)(args);
}

function engineCall(src: string, fnName: string, args: Abs[], mode: "analyze" | "exec" = "analyze") {
  return callTranspiledExportFull(runTranspiled(src, { mode, cellPrototype: false }), fnName, args);
}

beforeEach(() => resetEngineCaches());

describe("Phase 3 analyze-strip / 发射槽位矩阵", () => {
  it("函数控制流矩阵：native 差分 + 仅词法写生成 fork 槽/遮蔽访问器", () => {
    type SlotKind = "none" | "fork" | "accessor";
    const rows: Array<{
      name: string;
      src: string;
      argsList: unknown[][];
      slots: SlotKind;
    }> = [
      {
        name: "pure heap member write",
        src: `export function f(c) { const o = { x: 0 }; if (c) { o.x = 1; } return o.x; }`,
        argsList: [[true], [false]],
        slots: "none",
      },
      {
        name: "lexical local let write",
        src: `export function f(c) { let n = 0; if (c) { n = 1; } return n; }`,
        argsList: [[true], [false]],
        slots: "fork",
      },
      {
        name: "let binding rebind",
        src: `export function f(c) { let o = { x: 0 }; if (c) { o = { x: 1 }; } return o.x; }`,
        argsList: [[true], [false]],
        slots: "fork",
      },
      {
        name: "param write",
        src: `export function f(c, p) { if (c) { p = 9; } return p; }`,
        argsList: [
          [true, 1],
          [false, 1],
        ],
        slots: "fork",
      },
      {
        name: "called closure write",
        src: `export function f(c) { let n = 0; function set() { n = 5; } if (c) { set(); } return n; }`,
        argsList: [[true], [false]],
        slots: "fork",
      },
      {
        name: "called closure write through shadow boundary",
        src: `export function f(c) { let n = 0; function set() { n = 5; } { let n = 0; if (c) { set(); } } return n; }`,
        argsList: [[true], [false]],
        slots: "accessor",
      },
      {
        name: "for loop lexical + heap",
        src: `export function f(n) { const o = { s: 0 }; let s = 0; for (let i = 0; i < n; i++) { s += i; o.s = s; } return s + o.s; }`,
        argsList: [[4], [0]],
        slots: "none",
      },
      {
        name: "while loop lexical + heap",
        src: `export function f(n) { const o = { s: 0 }; let i = 0; while (i < n) { o.s += i; i++; } return o.s; }`,
        argsList: [[4], [0]],
        slots: "none",
      },
      {
        name: "early-return heap write",
        src: `export function f(c) { const o = { x: 0 }; if (c) return 0; o.x = 1; return o.x; }`,
        argsList: [[true], [false]],
        slots: "none",
      },
      {
        name: "early-return lexical write",
        src: `export function f(c) { let n = 0; if (c) { n = 1; return n; } return n + 1; }`,
        argsList: [[true], [false]],
        slots: "fork",
      },
    ];

    for (const row of rows) {
      // 本矩阵钉的是 legacy fork/switch 词法槽协议；cell-backed 默认路径
      // 由 cell-prototype.test.ts 覆盖。显式 opt-out 保留协议断言。
      const code = transpileSource(row.src, { source: row.src, cellPrototype: false });
      if (row.slots === "none") {
        expect(code, row.name).not.toMatch(FORK_SLOT);
      } else if (row.slots === "fork") {
        expect(code, row.name).toMatch(/__fk\d+_/);
        expect(code, row.name).not.toMatch(/__nudoAcc\d+_/);
      } else {
        expect(code, row.name).toMatch(/__nudoAcc\d+_/);
      }
      for (const args of row.argsList) {
        const res = engineCall(
          row.src,
          "f",
          args.map((a) => $lit(a as never)),
        );
        expect(litValue(res.result), `${row.name} ${JSON.stringify(args)}`).toEqual({
          ok: true,
          value: nativeCall(row.src, "f", args),
        });
      }
    }
  });

  it("顶层 if / switch：analyze 保留堆副作用（full write set），emitter 槽位只按词法写", () => {
    const heapIf = `const o = { x: 0 };
if (Math.random() < 0.5) { o.x = 1; }
export function read() { return o.x; }`;
    const legacy = { cellPrototype: false } as const;
    const heapIfExec = transpileSource(heapIf, { source: heapIf, ...legacy });
    const heapIfAnalyze = transpileSource(heapIf, { source: heapIf, mode: "analyze", ...legacy });
    expect(heapIfExec).not.toMatch(FORK_SLOT);
    expect(heapIfAnalyze).not.toMatch(FORK_SLOT);
    for (const mode of ["analyze", "exec"] as const) {
      const text = formatAbs(engineCall(heapIf, "read", [], mode).result);
      expect(text, `heapIf ${mode}`).toContain("1");
      expect(text, `heapIf ${mode}`).toContain("0");
    }

    const lexicalIf = `let n = 0;
if (Math.random() < 0.5) { n = 1; }
export function read() { return n; }`;
    const lexicalIfExec = transpileSource(lexicalIf, { source: lexicalIf, ...legacy });
    const lexicalIfAnalyze = transpileSource(lexicalIf, {
      source: lexicalIf,
      mode: "analyze",
      ...legacy,
    });
    expect(lexicalIfExec).toContain("__fk0_n");
    expect(lexicalIfAnalyze).toContain("__fk0_n");
    for (const mode of ["analyze", "exec"] as const) {
      const text = formatAbs(engineCall(lexicalIf, "read", [], mode).result);
      expect(text, `lexicalIf ${mode}`).toContain("1");
      expect(text, `lexicalIf ${mode}`).toContain("0");
    }

    const heapSwitch = `const o = { x: 0 };
switch (Math.random() < 0.5 ? 1 : 2) { case 1: o.x = 1; break; default: o.x = 2; }
export function read() { return o.x; }`;
    const heapSwitchExec = transpileSource(heapSwitch, { source: heapSwitch, ...legacy });
    const heapSwitchAnalyze = transpileSource(heapSwitch, {
      source: heapSwitch,
      mode: "analyze",
      ...legacy,
    });
    expect(heapSwitchExec).not.toMatch(FORK_SLOT);
    expect(heapSwitchAnalyze).not.toMatch(FORK_SLOT);
    expect(heapSwitchAnalyze).toContain("$switch");
    for (const mode of ["analyze", "exec"] as const) {
      const text = formatAbs(engineCall(heapSwitch, "read", [], mode).result);
      expect(text, `heapSwitch ${mode}`).toContain("1");
      expect(text, `heapSwitch ${mode}`).toContain("2");
    }

    const lexicalSwitch = `let n = 0;
switch (Math.random() < 0.5 ? 1 : 2) { case 1: n = 1; break; default: n = 2; }
export function read() { return n; }`;
    const lexicalSwitchExec = transpileSource(lexicalSwitch, { source: lexicalSwitch, ...legacy });
    const lexicalSwitchAnalyze = transpileSource(lexicalSwitch, {
      source: lexicalSwitch,
      mode: "analyze",
      ...legacy,
    });
    expect(lexicalSwitchExec).toContain("__sw0_n");
    expect(lexicalSwitchAnalyze).toContain("__sw0_n");
    for (const mode of ["analyze", "exec"] as const) {
      const text = formatAbs(engineCall(lexicalSwitch, "read", [], mode).result);
      expect(text, `lexicalSwitch ${mode}`).toContain("1");
      expect(text, `lexicalSwitch ${mode}`).toContain("2");
    }
  });
});

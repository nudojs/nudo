/**
 * Phase 3 · 缩减 fork/switch 臂静态写集：
 * - 纯堆成员写 / 有状态方法接收者 / 删除不入 fork 绑定集（无快照槽/访问器槽/
 *   alias 槽），堆隔离由 heap transaction 负责；
 * - 词法绑定写（直接赋值 / 闭包被调写）仍走最小快照 / join / 边界访问器；
 * - host function 声明（非 Abs）prototype/expando 写落稳定 facade，绑定保持
 *   宿主函数身份，条件写由 heap transaction 基线/回滚/合并隔离；
 * - analyze 顶层剥离仍保留含纯堆写的 if（否则会丢弃可观察堆副作用）。
 */
import { describe, it, expect, beforeEach } from "vitest";
import { abs, anyAbs, litValue, numLit, type Abs } from "../abs.ts";
import { formatAbs } from "../format/format.ts";
import { transpileSource } from "../exec/transpile.ts";
import { runTranspiled, callTranspiledExportFull, tryRunTranspiledDetailed } from "../exec/run.ts";
import { unsupportedRecordsOf } from "../../internal.ts";
import { resetEngineCaches } from "./eval-helpers.ts";

function boolAbs(v: boolean): Abs {
  return abs({ k: "prim", type: "boolean" }, { op: "lit", value: v }, undefined, "exact");
}

function nativeCall(src: string, fnName: string, args: unknown[]): unknown {
  const code = src.replace(/\bexport\s+/g, "");
  // eslint-disable-next-line no-new-func
  return new Function("__args", `${code}\nreturn ${fnName}(...__args);`)(args);
}

function engineLit(src: string, fnName: string, args: Abs[]): unknown {
  // 本文件钉 legacy fork/switch 词法快照协议；cell-backed 默认路径另行覆盖。
  const ex = runTranspiled(src, { mode: "analyze", cellPrototype: false });
  const r = callTranspiledExportFull(ex, fnName, args);
  const lv = litValue(r.result);
  if (!lv.ok) throw new Error(`expected literal, got ${formatAbs(r.result)}`);
  return lv.value;
}

function engineRaw(src: string, fnName: string, args: Abs[]): Abs {
  const ex = runTranspiled(src, { mode: "analyze", cellPrototype: false });
  return callTranspiledExportFull(ex, fnName, args).result;
}

/** 去掉 import 头并抽取导出函数体（避免 import 行的算子名误判）。 */
function fnBodyOf(src: string, name = "f"): string {
  const code = transpileSource(src, { source: src, cellPrototype: false });
  const start = code.indexOf(`export function ${name}`);
  return start >= 0 ? code.slice(start) : code.slice(code.indexOf("export function"));
}

const FORK_SLOT = /__fk\d+(?:set)?_|__sw\d+(?:set)?_|__nudoAcc\d+_|\$forkBaseline\(/;

beforeEach(() => resetEngineCaches());

describe("Phase 3 static write set narrowing", () => {
  it("纯堆写（成员写/更新/计算键/方法接收者/delete）不产生 fork/switch 槽或访问器", () => {
    const cases: string[] = [
      `export function f(c) {
        const o = { x: 0 };
        const a = [1];
        if (c) { o.x = 1; o.x++; o["x"] = 2; o.x += 1; delete o.x; a.push(2); }
        return o.x + a.length;
      }`,
      `export function f(c) {
        const o = { a: { b: 0 } };
        const p = o;
        if (c) { p.a.b = 1; }
        return o.a.b;
      }`,
      `export function f(c) {
        const o = { x: 0 };
        switch (c) { case 1: o.x = 1; break; default: o.x = 2; }
        return o.x;
      }`,
      `export function f(c) {
        const o = { x: 0 };
        const r = c ? (o.x = 1) : (o.x = 2);
        return o.x * 10 + r;
      }`,
      `export function f(c) {
        const o = { x: 0 };
        c && (o.x = 1);
        c || (o.x = 2);
        return o.x;
      }`,
      `export function f(c) {
        const o = { x: 0 };
        function bump(t) { t.x = 1; }
        if (c) { bump(o); }
        return o.x;
      }`,
      `export function f(c, o) { const r = delete o?.x; return r; }`,
    ];
    for (const src of cases) {
      expect(fnBodyOf(src), src).not.toMatch(FORK_SLOT);
    }
  });

  it("纯堆被调经过遮蔽边界不生成访问器、不触发 fork-callee-shadowed", () => {
    const src = `export function f(c) {
      const o = { x: 0 };
      function bump(t) { t.x = 1; }
      { let o = { x: 0 }; if (c) { bump(o); } }
      return o.x;
    }`;
    expect(fnBodyOf(src)).not.toMatch(FORK_SLOT);
    const attempt = tryRunTranspiledDetailed(src, { mode: "analyze" });
    expect(attempt.fallback).toBeUndefined();
    const run = attempt.run!;
    expect(unsupportedRecordsOf(run)).toEqual([]);
    const res = callTranspiledExportFull(run, "f", [anyAbs]);
    expect(litValue(res.result)).toEqual({ ok: true, value: 0 });
  });

  it("词法绑定写仍生成最小快照槽；词法被调展开与遮蔽访问器保留", () => {
    const ifSrc = `export function f(c) { let n = 0; if (c) { n = 1; } return n; }`;
    const ifJs = fnBodyOf(ifSrc);
    expect(ifJs).toContain("const __fk0_n = $forkBaseline(n, __fkCopyMemo);");
    expect(ifJs).toContain("n = $forkArmInit(__fk0_n, __fkArmMemo);");
    expect([...ifJs.matchAll(/const (__fk0_\w+) = \$forkBaseline/g)].map((m) => m[1])).toEqual([
      "__fk0_n",
    ]);
    expect(engineLit(ifSrc, "f", [boolAbs(true)])).toBe(1);
    expect(engineLit(ifSrc, "f", [boolAbs(false)])).toBe(0);

    const swSrc = `export function f(c) { let n = 0; switch (c) { case 1: n = 1; break; default: n = 2; } return n; }`;
    const swJs = fnBodyOf(swSrc);
    expect(swJs).toContain("__sw0_n");
    expect(engineLit(swSrc, "f", [numLit(1)])).toBe(1);
    expect(engineLit(swSrc, "f", [numLit(2)])).toBe(2);

    const calleeSrc = `export function f(c) { let n = 0; function set() { n = 5; } if (c) { set(); } return n; }`;
    const calleeJs = fnBodyOf(calleeSrc);
    expect(calleeJs).toContain("const __fk0_n = $forkBaseline(n, __fkCopyMemo);");
    expect(formatAbs(engineRaw(calleeSrc, "f", [anyAbs]))).toContain("5 | 0");

    const shadowSrc = `export function f(c) {
      let n = 0;
      function set() { n = 5; }
      { let n = 0; if (c) { set(); } }
      return n;
    }`;
    expect(fnBodyOf(shadowSrc)).toMatch(/__nudoAcc\d+_n/);
    expect(formatAbs(engineRaw(shadowSrc, "f", [anyAbs]))).toContain("5 | 0");
  });

  it("fork/switch 纯堆写臂不再做 alias 伙伴扩展（循环/生成器保留既有路径）", () => {
    const topSrc = `const a = { v: 1 };
const b = a;
export function bump() { a.v = 2; }
if (bump) { a.v = 3; }
export function read() { return b.v; }`;
    const code = transpileSource(topSrc, { mode: "analyze", cellPrototype: false });
    expect(code).not.toMatch(/\$forkBaseline\(/);
    expect(code).not.toContain("__fk0_a");
    expect(code).not.toContain("__fk0_b");
  });
});

describe("Phase 3 host function facade / non-identity root writes", () => {
  const hostFnSrc = `export function f(c) {
    function F() {}
    if (c) { F.prototype = { x: 1 }; }
    return new F().x;
  }`;

  it("host function declaration prototype 条件写：两臂隔离且绑定保持宿主函数", () => {
    for (const c of [true, false]) {
      expect(engineLit(hostFnSrc, "f", [boolAbs(c)]), `c=${c}`).toEqual(
        nativeCall(hostFnSrc, "f", [c]),
      );
    }
    const anyRes = engineRaw(hostFnSrc, "f", [anyAbs]);
    expect(litValue(anyRes).ok).toBe(false);
    const text = formatAbs(anyRes);
    expect(text).toContain("1");
    expect(text).toContain("undefined");
    // 快照槽不再为成员写根 F 生成。
    expect(fnBodyOf(hostFnSrc)).not.toMatch(FORK_SLOT);
  });

  it("嵌套 fork 条件 prototype 写与 instanceof：native 差分逐值一致", () => {
    const nested = `export function f(c, d) {
      function F() {}
      if (c) {
        if (d) { F.prototype = { x: 1 }; } else { F.prototype = { x: 2 }; }
      }
      return new F().x;
    }`;
    for (const c of [true, false]) {
      for (const d of [true, false]) {
        expect(engineLit(nested, "f", [boolAbs(c), boolAbs(d)]), `${c},${d}`).toEqual(
          nativeCall(nested, "f", [c, d]),
        );
      }
    }
    const inst = `export function f(c) {
      function F() {}
      if (c) { F.prototype = { x: 1 }; }
      return new F() instanceof F;
    }`;
    for (const c of [true, false]) {
      expect(engineLit(inst, "f", [boolAbs(c)])).toBe(nativeCall(inst, "f", [c]));
    }
  });

  it("函数表达式（Abs fn）条件 prototype 写同样保持 Abs 身份并隔离", () => {
    const src = `export function f(c) {
      let F = function () {};
      if (c) { F.prototype = { x: 1 }; }
      return new F().x;
    }`;
    for (const c of [true, false]) {
      expect(engineLit(src, "f", [boolAbs(c)]), `c=${c}`).toEqual(nativeCall(src, "f", [c]));
    }
    expect(fnBodyOf(src)).not.toMatch(FORK_SLOT);
  });
});

describe("Phase 3 纯堆变异 native 差分（无联想 slot 后语义不变）", () => {
  const cases: Array<[string, string]> = [
    [
      "alias + params + callback",
      `export function f(c) {
        const o = { x: 0 };
        const p = o;
        function set(t) { t.x = 1; }
        const cb = (t) => set(t);
        if (c) { cb(p); }
        return o.x;
      }`,
    ],
    [
      "switch member write",
      `export function f(c) {
        const o = { x: 0 };
        switch (c) { case 1: o.x = 1; break; default: o.x = 2; }
        return o.x;
      }`,
    ],
    [
      "short-circuit / ternary / update",
      `export function f(c) {
        const o = { x: 0 };
        c && (o.x = 1);
        o.x++;
        const v = c ? (o.x += 2) : (o.x = 5);
        return o.x * 10 + v;
      }`,
    ],
    [
      "early return",
      `export function f(c) {
        const o = { x: 0 };
        if (c) return 0;
        o.x = 1;
        return o.x;
      }`,
    ],
    [
      "delete member / optional delete",
      `export function f(c) {
        const o = { a: 1 };
        if (c) { delete o.a; }
        const p = c ? { b: 2 } : null;
        const d = delete p?.b;
        return (("a" in o) ? 1 : 0) + (d ? 10 : 0);
      }`,
    ],
    [
      "Map / Set mutators",
      `export function f(c) {
        const m = new Map();
        const s = new Set();
        if (c) { m.set("k", 1); s.add(2); }
        return m.size * 10 + s.size;
      }`,
    ],
    [
      "nested member / class instance",
      `export function f(c) {
        const o = { inner: { x: 0 } };
        class A { constructor() { this.x = 0; } set(v) { this.x = v; } }
        const a = new A();
        if (c) { o.inner.x = 1; a.set(1); }
        return o.inner.x * 10 + a.x;
      }`,
    ],
    [
      "object literal this mutator",
      `export function f(c) {
        const o = { x: 0, set(v) { this.x = v; } };
        if (c) { o.set(1); }
        return o.x;
      }`,
    ],
  ];
  for (const [name, src] of cases) {
    it(name, () => {
      for (const c of [true, false]) {
        const args = name === "switch member write" ? [c ? 1 : 2] : [c];
        const absArgs =
          name === "switch member write" ? [numLit(c ? 1 : 2)] : [boolAbs(c)];
        expect(engineLit(src, "f", absArgs), `c=${c}`).toEqual(nativeCall(src, "f", args));
      }
    });
  }
});

describe("Phase 3 analyze-strip keeps top-level heap mutation", () => {
  it("顶层 if 的纯堆写不能被 analyze 剥掉", () => {
    const src = `const o = { x: 0 };
if (Math.random() < 0.5) { o.x = 1; }
export function read() { return o.x; }`;
    const res = engineRaw(src, "read", []);
    expect(litValue(res).ok).toBe(false);
    const text = formatAbs(res);
    expect(text).toContain("1");
    expect(text).toContain("0");
  });
});

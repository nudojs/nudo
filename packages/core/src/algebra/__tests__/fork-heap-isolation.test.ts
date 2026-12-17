/**
 * Phase 1 fork 臂堆隔离回归（非词法变异）：
 * 形参/this 写、对象别名、多级成员链、回调写、类实例方法、Map/Set 容器写、
 * 条件写/删除、嵌套 fork 与早退逃逸值。锚定值均为 node 原生语义。
 */
import { describe, it, expect, beforeEach } from "vitest";
import { anyAbs, litValue, type Abs } from "../abs.ts";
import { formatAbs } from "../format/format.ts";
import { call, resetEngineCaches, objSlots } from "./eval-helpers.ts";

function callFork(src: string, argc = 1) {
  return call(src, "f", Array.from({ length: argc }, () => anyAbs));
}

/** 去掉 conf/pathNote 尾部，只保留 shape 文本（避免过度钉住 conf 细节） */
function shapeText(r: { result: Abs }): string {
  return (formatAbs(r.result) ?? "")
    .replace(/\s+#[a-z]+.*$/, "")
    .trim();
}

/** 顶层 union 的字面量分支（排序后便于断言集合语义） */
function unionValues(r: { result: Abs }): { values: string[]; text: string } {
  const text = shapeText(r);
  const values = text
    .split(/\s+\|\s+/)
    .map((s) => s.trim())
    .sort();
  return { values, text };
}

beforeEach(() => {
  resetEngineCaches();
});

describe("fork 臂内非词法堆写隔离", () => {
  it("形参对象经本地/外层辅助函数写：两臂 join", () => {
    // 原生：c 真 → 1，假 → 0
    expect(
      unionValues(
        callFork(
          `export function f(c) {
            const o = { x: 0 };
            function setX(t) { t.x = 1; }
            if (c) { setX(o); }
            return o.x;
          }`,
        ),
      ).values,
    ).toEqual(["0", "1"]);

    expect(
      unionValues(
        callFork(
          `function setX(t) { t.x = 1; }
           export function f(c) {
             const o = { x: 0 };
             if (c) { setX(o); }
             return o.x;
           }`,
        ),
      ).values,
    ).toEqual(["0", "1"]);
  });

  it("对象字面量方法与类实例方法中的 this 写：两臂 join", () => {
    // 原生：真臂 1，假臂 0
    expect(
      unionValues(
        callFork(
          `export function f(c) {
            const o = { x: 0, set() { this.x = 1; } };
            if (c) { o.set(); }
            return o.x;
          }`,
        ),
      ).values,
    ).toEqual(["0", "1"]);

    expect(
      unionValues(
        callFork(
          `export function f(c) {
            class A {
              constructor() { this.x = 0; }
              set() { this.x = 1; }
            }
            const a = new A();
            if (c) { a.set(); }
            return a.x;
          }`,
        ),
      ).values,
    ).toEqual(["0", "1"]);
  });

  it("对象别名与多级成员链写：不互相污染", () => {
    // 原生：真臂 1，假臂 0
    expect(
      unionValues(
        callFork(
          `export function f(c) {
            const o = { x: 0 };
            const p = o;
            if (c) { p.x = 1; }
            return o.x;
          }`,
        ),
      ).values,
    ).toEqual(["0", "1"]);

    expect(
      unionValues(
        callFork(
          `export function f(c) {
            const o = { inner: { x: 0 } };
            if (c) { o.inner.x = 1; }
            return o.inner.x;
          }`,
        ),
      ).values,
    ).toEqual(["0", "1"]);

    expect(
      unionValues(
        callFork(
          `export function f(c) {
            const o = { a: { b: { x: 0 } } };
            const p = o;
            if (c) { p.a.b.x = 1; }
            return o.a.b.x;
          }`,
        ),
      ).values,
    ).toEqual(["0", "1"]);
  });

  it("回调写（本地 cb / 参数回调 / forEach）按臂隔离", () => {
    // 原生：真臂 1，假臂 0
    expect(
      unionValues(
        callFork(
          `export function f(c) {
            const o = { x: 0 };
            const cb = (t) => { t.x = 1; };
            if (c) { cb(o); }
            return o.x;
          }`,
        ),
      ).values,
    ).toEqual(["0", "1"]);

    expect(
      unionValues(
        callFork(
          `export function f(c) {
            const o = { x: 0 };
            function run(cb, target) { cb(target); }
            if (c) { run((t) => { t.x = 1; }, o); }
            return o.x;
          }`,
        ),
      ).values,
    ).toEqual(["0", "1"]);

    expect(
      unionValues(
        callFork(
          `export function f(c) {
            const o = { x: 0 };
            if (c) { [o].forEach((t) => { t.x = 1; }); }
            return o.x;
          }`,
        ),
      ).values,
    ).toEqual(["0", "1"]);
  });

  it("早退臂返回被改写对象：逃逸值保留臂终态、不串臂", () => {
    // 原生：真臂 { x: 1 }，假臂 { x: 0 }；join 必须含 1 与 0，不得折成任一精确值
    const r = callFork(
      `export function f(c) {
        const o = { x: 0 };
        function setX(t) { t.x = 1; }
        if (c) { setX(o); return o; }
        return o;
      }`,
    );
    const text = shapeText(r);
    expect(text).toContain("1");
    expect(text).toContain("0");
    expect(litValue(r.result).ok).toBe(false);
  });

  it("早退 throw 的值对象逃逸后仍保留臂内状态", () => {
    // 原生：c 真 → catch 读 e.x = 1；c 假 → 0（经形参辅助函数写，属非词法变异）
    const r = callFork(
      `export function f(c) {
        const o = { x: 0 };
        function setX(t) { t.x = 1; }
        try {
          if (c) { setX(o); throw o; }
          return 0;
        } catch (e) {
          return e.x;
        }
      }`,
    );
    expect(unionValues(r).values).toEqual(["0", "1"]);
  });

  it("类实例方法写：合并后实例仍可调用方法/读字段", () => {
    // 原生：真臂 1，假臂 0
    expect(
      unionValues(
        callFork(
          `export function f(c) {
            class A {
              constructor() { this.n = 0; }
              inc() { this.n += 1; return this.n; }
              get() { return this.n; }
            }
            const a = new A();
            if (c) { a.inc(); }
            return a.get();
          }`,
        ),
      ).values,
    ).toEqual(["0", "1"]);

    // fork 之后继续调用方法必须基于合并后的状态：真臂 2，假臂 1
    expect(
      unionValues(
        callFork(
          `export function f(c) {
            class A {
              constructor() { this.n = 0; }
              inc() { this.n += 1; return this.n; }
            }
            const a = new A();
            if (c) { a.inc(); }
            return a.inc();
          }`,
        ),
      ).values,
    ).toEqual(["1", "2"]);
  });

  it("Map 容器写（receiver / 形参 / 值对象变异）按臂隔离", () => {
    // 原生：真臂 1，假臂 0
    expect(
      unionValues(
        callFork(
          `export function f(c) {
            const m = new Map([["a", 0]]);
            if (c) { m.set("a", 1); }
            return m.get("a");
          }`,
        ),
      ).values,
    ).toEqual(["0", "1"]);

    expect(
      unionValues(
        callFork(
          `function put(m) { m.set("a", 1); }
           export function f(c) {
             const m = new Map([["a", 0]]);
             if (c) { put(m); }
             return m.get("a");
           }`,
        ),
      ).values,
    ).toEqual(["0", "1"]);

    expect(
      unionValues(
        callFork(
          `export function f(c) {
            const v = { x: 0 };
            const m = new Map([["k", v]]);
            if (c) { m.get("k").x = 1; }
            return m.get("k").x;
          }`,
        ),
      ).values,
    ).toEqual(["0", "1"]);
  });

  it("Set 容器写（receiver / 形参 / 元素对象共享引用）按臂隔离", () => {
    // 原生：真臂 size 2，假臂 1；size 可保守为 number，但绝不能折成单臂精确值
    const sizeR = callFork(
      `export function f(c) {
        const s = new Set([1]);
        if (c) { s.add(2); }
        return s.size;
      }`,
    );
    expect(litValue(sizeR.result).ok).toBe(false);
    expect(["1", "2"]).not.toContain(shapeText(sizeR));

    const hasR = callFork(
      `export function f(c) {
        const s = new Set([1]);
        if (c) { s.add(2); }
        return s.has(2);
      }`,
    );
    // 原生：真臂 true，假臂 false；不得折成精确 true/false
    expect(litValue(hasR.result).ok).toBe(false);
    expect(["true", "false"]).not.toContain(shapeText(hasR));

    const paramSizeR = callFork(
      `function add(s) { s.add(2); }
       export function f(c) {
         const s = new Set([1]);
         if (c) { add(s); }
         return s.size;
       }`,
    );
    expect(litValue(paramSizeR.result).ok).toBe(false);
    expect(["1", "2"]).not.toContain(shapeText(paramSizeR));

    // 元素对象同一引用（经形参写对象）：写入经 Set 元素读回，仍按臂隔离
    expect(
      unionValues(
        callFork(
          `export function f(c) {
            const o = { x: 0 };
            const s = new Set([o]);
            function setX(t) { t.x = 1; }
            if (c) { setX(o); }
            return [...s][0].x;
          }`,
        ),
      ).values,
    ).toEqual(["0", "1"]);
  });

  it("条件写与条件删除：缺席语义放宽为 undefined | 0，不得错折", () => {
    // 条件写本身：原生真臂 1，假臂 0
    expect(
      unionValues(
        callFork(
          `export function f(c) {
            const o = { x: 0 };
            if (c) { o.x = 1; }
            return o.x;
          }`,
        ),
      ).values,
    ).toEqual(["0", "1"]);

    // 原生：真臂 delete 后 undefined，假臂 0
    const r = callFork(
      `export function f(c) {
        const o = { x: 0 };
        if (c) { delete o.x; }
        return o.x;
      }`,
    );
    const { values } = unionValues(r);
    expect(values).toContain("0");
    expect(values).toContain("undefined");
    expect(litValue(r.result).ok).toBe(false);

    // 键存在性同样不可折成精确 true/false
    const has = callFork(
      `export function f(c) {
        const o = { x: 0 };
        if (c) { delete o.x; }
        return "x" in o;
      }`,
    );
    expect(unionValues(has).values).toEqual(["false", "true"]);
  });

  it("嵌套 fork：内层回滚/提交与外层合并对齐", () => {
    // 原生：c&d → 1；c&!d → 0；!c → 0
    expect(
      unionValues(
        callFork(
          `export function f(c, d) {
            const o = { x: 0 };
            if (c) {
              const p = o;
              if (d) { p.x = 1; }
            }
            return o.x;
          }`,
          2,
        ),
      ).values,
    ).toEqual(["0", "1"]);

    // 原生：c&d → 1；c&!d → 2；!c → 0
    const r = callFork(
      `export function f(c, d) {
        const o = { x: 0 };
        if (c) {
          if (d) { o.x = 1; } else { o.x = 2; }
        }
        return o.x;
      }`,
      2,
    );
    const { values } = unionValues(r);
    expect(values).toEqual(["0", "1", "2"]);
  });

  it("switch 臂内对象写同样按臂隔离", () => {
    // 原生：x=1 → 1；其他 → 0
    expect(
      unionValues(
        callFork(
          `export function f(x) {
            const o = { v: 0 };
            switch (x) {
              case 1: o.v = 1; break;
              default: o.v = 0;
            }
            return o.v;
          }`,
        ),
      ).values,
    ).toEqual(["0", "1"]);
  });

  it("具体条件接受变异：无虚假放宽", () => {
    // 具体真：精确 1
    expect(
      litValue(
        call(
          `export function f() {
            const o = { x: 0 };
            function setX(t) { t.x = 1; }
            if (true) { setX(o); }
            return o.x;
          }`,
        ).result,
      ),
    ).toEqual({ ok: true, value: 1 });

    // 具体假：精确 0
    expect(
      litValue(
        call(
          `export function f() {
            const o = { x: 0 };
            function setX(t) { t.x = 1; }
            if (false) { setX(o); }
            return o.x;
          }`,
        ).result,
      ),
    ).toEqual({ ok: true, value: 0 });

    // 具体删除：键确实缺席
    expect(
      litValue(
        call(
          `export function f() {
            const o = { x: 0 };
            if (true) { delete o.x; }
            return "x" in o;
          }`,
        ).result,
      ),
    ).toEqual({ ok: true, value: false });

    // 具体对象返回：精确字段值
    const exactObj = call(
      `export function f() {
        const o = { x: 0 };
        if (true) { o.x = 1; }
        return o;
      }`,
    );
    expect(objSlots(exactObj.result)).toEqual({ x: 1 });

    // 具体类实例方法写
    expect(
      litValue(
        call(
          `export function f() {
            class A {
              constructor() { this.n = 0; }
              inc() { this.n += 1; }
            }
            const a = new A();
            if (true) { a.inc(); }
            return a.n;
          }`,
        ).result,
      ),
    ).toEqual({ ok: true, value: 1 });

    // 具体 Map 写
    expect(
      litValue(
        call(
          `export function f() {
            const m = new Map([["a", 0]]);
            if (true) { m.set("a", 1); }
            return m.get("a");
          }`,
        ).result,
      ),
    ).toEqual({ ok: true, value: 1 });
  });

  it("回归：词法绑定 snapshot/直接写行为保持精确", () => {
    // 抽象条件词法写：仍按臂快照隔离并 join
    expect(
      unionValues(
        callFork(
          `export function f(c) {
            let n = 0;
            if (c) { n = 5; }
            return n;
          }`,
        ),
      ).values,
    ).toEqual(["0", "5"]);

    // 被调闭包改词法绑定
    expect(
      unionValues(
        callFork(
          `export function f(c) {
            let n = 0;
            const set = () => { n = 5; };
            if (c) { set(); }
            return n;
          }`,
        ),
      ).values,
    ).toEqual(["0", "5"]);

    // 具体条件词法写精确
    expect(
      litValue(
        call(
          `export function f() {
            let n = 0;
            if (true) { n = 5; }
            return n;
          }`,
        ).result,
      ),
    ).toEqual({ ok: true, value: 5 });

    // 无 fork 的直接写精确
    expect(
      litValue(
        call(
          `export function f() {
            let n = 0;
            n = 5;
            return n;
          }`,
        ).result,
      ),
    ).toEqual({ ok: true, value: 5 });

    expect(
      litValue(
        call(
          `export function f() {
            const o = { x: 0 };
            o.x = 1;
            return o.x;
          }`,
        ).result,
      ),
    ).toEqual({ ok: true, value: 1 });
  });
});

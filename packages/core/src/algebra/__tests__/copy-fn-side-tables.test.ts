/**
 * `$copy` 的函数/实例快照必须保留**侧表身份**。
 *
 * 修复前 fn 分支（fork/loop 快照）只迁移 impl/invariants：
 * - null-proto 标记丢失 ⇒ `Object.setPrototypeOf(f, null)` 后经 fork 副本
 * 读 `f.__proto__` 从 undefined 翻成 Function.prototype；
 * - 新鲜实例 id 丢失 ⇒ 快照副本与另一次创建事件比较从 `false` 退化成
 * unknown（strictEq 只在双方都有 id 时折 false）。
 * brand 分支同样缺 fresh-id 迁移。
 */
import { describe, it, expect } from "vitest";
import { abs, litValue, numLit, unknown, type Abs } from "../abs.ts";
import { formatAbs } from "../format/format.ts";
import { absFunction, getFnImpl } from "../abs-fn.ts";
import { objOf, isNullProtoObj, markNullProtoObj, makeSum } from "../objects.ts";
import { markFreshInstance, freshInstanceIdOf } from "../key/instance-id.ts";
import { $copy } from "../exec/runtime/containers/obj.ts";
import { call } from "./eval-helpers.ts";

describe("$copy fn：null-proto 标记随快照迁移", () => {
  it("直接探针：副本仍是 null-proto", () => {
    const f = markNullProtoObj(absFunction([], { apply: () => numLit(1) }));
    expect(isNullProtoObj(f)).toBe(true);
    const c = $copy(f);
    expect(c).not.toBe(f);
    expect(isNullProtoObj(c)).toBe(true);
  });

  it("端到端：fork 后 f.__proto__ 仍为 undefined", () => {
    const r = call(
      `export function f(cond) {
        const g = () => 1;
        Object.setPrototypeOf(g, null);
        if (cond) { g.x = 1; } else { g.x = 2; }
        return g.__proto__ === undefined ? "undef" : "not-undef";
      }`,
      "f",
      [unknown],
    );
    expect(litValue(r.result)).toEqual({ ok: true, value: "undef" });
  });
});

describe("$copy 新鲜实例 id 随快照迁移", () => {
  it("fn：副本沿用同一 id", () => {
    const f = markFreshInstance(absFunction([], { apply: () => numLit(1) }));
    const id = freshInstanceIdOf(f);
    expect(id).toBeDefined();
    const c = $copy(f);
    expect(freshInstanceIdOf(c)).toBe(id);
  });

  it("brand：副本沿用同一 id", () => {
    const inst = markFreshInstance(
      abs({ k: "brand", name: "C", shape: objOf({}) }, undefined, undefined, "exact"),
    );
    const id = freshInstanceIdOf(inst);
    expect(id).toBeDefined();
    const c = $copy(inst);
    expect(freshInstanceIdOf(c)).toBe(id);
  });

  it("端到端：分支写过的实例与另一次创建 === → false（此前 unknown）", () => {
    const r = call(
      `export function f(cond) {
        class C {}
        const a = new C();
        if (cond) { a.x = 1; } else { a.x = 1; }
        const b = new C();
        return a === b;
      }`,
      "f",
      [unknown],
    );
    expect(litValue(r.result)).toEqual({ ok: true, value: false });
  });

  it("负控：同一实例的两份快照代表同一值（不折 false）", () => {
    const f: Abs = markFreshInstance(absFunction([], { apply: () => numLit(1) }));
    // makeSum 同一 impl ⇒ 单成员；这里直接验证 id 相同即可
    const c1 = $copy(f);
    const c2 = $copy(f);
    expect(freshInstanceIdOf(c1)).toBe(freshInstanceIdOf(f));
    expect(freshInstanceIdOf(c2)).toBe(freshInstanceIdOf(f));
    expect(makeSum(f, f)).toBe(f);

    // 端到端（fork 快照 → 臂内复原副本 → join → strictEq）：`a` 在臂内被写
    // ⇒ 进入 fork 协议（快照 $copy），`s` 是同一实例的别名。两臂写**同一
    // 值**时 join 保留带迁移 id 的副本，与 `s`（原 id）比较——同一创建事件
    // 的两份快照必须**不是** false（若 $copy 给副本重新打标成新创建事件，
    // strictEq 的新鲜实例 id 臂立刻折 false）。注意不能改成两臂写不同值：
    // 那样 join 产物丢侧表 id，比较退化成 unknown，本断言就测不到 id 面。
    const sameSnapshots = call(
      `export function f(cond) {
        class C { constructor(){ this.x = 0; } }
        const a = new C();
        const s = a;
        if (cond) { a.x = 1; } else { a.x = 1; }
        return a === s;
      }`,
      "f",
      [unknown],
    );
    expect(sameSnapshots.throws.shape.k).toBe("never");
    expect(sameSnapshots.result.shape.k).toBe("prim");
    expect(litValue(sameSnapshots.result)).not.toEqual({ ok: true, value: false });

    // 同不变量的 join 面：两臂写不同值 ⇒ join 产物是两个不同 Abs，但仍是
    // 同一实例的两次快照，strictEq 不得按「不同创建事件」折 false。
    const joinedSnapshots = call(
      `export function f(cond) {
        class C { constructor(){ this.x = 0; } }
        const a = new C();
        const s = a;
        if (cond) { a.x = 1; } else { a.x = 2; }
        return a === s;
      }`,
      "f",
      [unknown],
    );
    expect(joinedSnapshots.throws.shape.k).toBe("never");
    expect(joinedSnapshots.result.shape.k).toBe("prim");
    expect(litValue(joinedSnapshots.result)).not.toEqual({ ok: true, value: false });
  });
});

// ---------------------------------------------------------------------------
// fork-copy 隔离面（copyWithMemo 提速后必须仍成立）
//
// 每条绑定在 fork/switch 里生成 `snap = $copy(x)`，臂入口再 `x = $copy(snap)`
// ⇒ 兄弟臂的写不得互相可见；fn 副本必须继续持有 impl（可调用、异常面保留）。
// 端到端负控用抽象 cond：若臂共享同一对象，写会互相覆盖 ⇒ 折出**单个**
// 字面量（旧缺陷形态）；正确面是两臂值的并集。
// ---------------------------------------------------------------------------
describe("fork 臂隔离：对象槽 / fn expando / Map / Set", () => {
  const concrete = (src: string, cond: boolean) => litValue(call(src, "f", [litValueBool(cond)]).result);
  const litValueBool = (v: boolean) => abs({ k: "prim", type: "boolean" }, { op: "lit", value: v }, undefined, "exact");

  it("对象槽：两臂各写自己的副本（true=1 / false=2 / 抽象=1|2）", () => {
    const src = `export function f(cond) {
      const o = { x: 0 };
      if (cond) { o.x = 1; } else { o.x = 2; }
      return o.x;
    }`;
    expect(concrete(src, true)).toEqual({ ok: true, value: 1 });
    expect(concrete(src, false)).toEqual({ ok: true, value: 2 });
    const abstract = call(src, "f", [unknown]).result;
    expect(litValue(abstract).ok).toBe(false); // 不得折成单个假精确字面量
  });

  it("fn expando：两臂各写自己的槽面（true=1 / false=2 / 抽象不折单个字面量）", () => {
    const src = `export function f(cond) {
      const g = () => 1;
      if (cond) { g.x = 1; } else { g.x = 2; }
      return g.x;
    }`;
    expect(concrete(src, true)).toEqual({ ok: true, value: 1 });
    expect(concrete(src, false)).toEqual({ ok: true, value: 2 });
    const abstract = call(src, "f", [unknown]).result;
    expect(litValue(abstract).ok).toBe(false);
  });

  it("Map：两臂各写自己的条目（true=1 / false=2 / 抽象不折单个字面量）", () => {
    const src = `export function f(cond) {
      const m = new Map();
      if (cond) { m.set("k", 1); } else { m.set("k", 2); }
      return m.get("k");
    }`;
    expect(concrete(src, true)).toEqual({ ok: true, value: 1 });
    expect(concrete(src, false)).toEqual({ ok: true, value: 2 });
    const abstract = call(src, "f", [unknown]).result;
    expect(litValue(abstract).ok).toBe(false);
  });

  it("Set：两臂各写自己的元素（true=has / false=!has）", () => {
    const src = `export function f(cond) {
      const s = new Set();
      if (cond) { s.add("k"); } else { s.add("q"); }
      return s.has("k") ? "yes" : "no";
    }`;
    expect(concrete(src, true)).toEqual({ ok: true, value: "yes" });
    expect(concrete(src, false)).toEqual({ ok: true, value: "no" });
  });
});

describe("$copy fn：副本继续持有 impl（可调用 + 异常面不丢）", () => {
  it("直接探针：副本的 impl 与源同一对象", () => {
    const f = absFunction([], { apply: () => numLit(7) });
    const c = $copy(f);
    expect(c).not.toBe(f);
    expect(getFnImpl(c)).toBe(getFnImpl(f));
    expect(getFnImpl(c)).toBeDefined();
  });

  it("端到端：fork 臂内调用 fn 副本得到结果，且 throws 面保留", () => {
    const r = call(
      `export function f(cond) {
        const ok = () => 41;
        const boom = () => { throw new TypeError("bad"); };
        if (cond) { return ok() + 1; }
        return boom();
      }`,
      "f",
      [unknown],
    );
    // 抽象 cond：真臂 42，抛臂 ⇒ 结果域含 42，且 throws 面非 never
    expect(formatAbs(r.result)).toContain("42");
    expect(r.throws.shape.k).not.toBe("never");
  });
});

// ---------------------------------------------------------------------------
// FN_IMPL 的主存位是 Abs 对象：仓内 39 处 `a.shape = { … }` 整体替换
// （`packages/env/src/abs-helpers.ts#envFn` 是活例）会丢掉 shape 上的 symbol。
// env 包 14 文件 / 47 用例曾因此红（`expected undefined to be type of "function"`）。
// ---------------------------------------------------------------------------
describe("FN_IMPL 不随 shape 整体替换丢失", () => {
  /** 复刻 envFn：absFunction 之后用新鲜 shape 字面量整体替换。 */
  const replaceShapeLikeEnvFn = (a: Abs): Abs => {
    a.shape = {
      k: "fn",
      params: ["x"],
      paramTypes: [numLit(1)],
      returnType: numLit(2),
      name: "envLike",
    };
    return a;
  };

  it("替换 shape 后 getFnImpl 仍拿得到 apply", () => {
    const f = replaceShapeLikeEnvFn(
      absFunction(["x"], { apply: () => numLit(2) }),
    );
    const impl = getFnImpl(f);
    expect(impl).toBeDefined();
    expect(impl?.apply).toBeTypeOf("function");
    expect(litValue(impl!.apply!([numLit(1)], undefined) as Abs)).toEqual({
      ok: true,
      value: 2,
    });
  });

  it("替换 shape 后 $copy 的副本仍持有同一 impl", () => {
    const f = replaceShapeLikeEnvFn(
      absFunction(["x"], { apply: () => numLit(2) }),
    );
    const c = $copy(f);
    expect(c).not.toBe(f);
    expect(getFnImpl(c)).toBe(getFnImpl(f));
    expect(getFnImpl(c)?.apply).toBeTypeOf("function");
  });

  it("端到端：envFn 面声明后经 fork 臂调用仍精确", () => {
    const r = call(
      `export function f(cond) {
        const g = (x) => x + 1;
        if (cond) { return g(1); }
        return g(2);
      }`,
      "f",
      [unknown],
    );
    expect(r.throws.shape.k).toBe("never");
    expect(formatAbs(r.result)).toContain("3");
    expect(formatAbs(r.result)).toContain("2");
  });
});

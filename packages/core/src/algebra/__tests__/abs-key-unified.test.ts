/**
 * 统一 Abs 键（abs-key.ts）：单一结构序列化，三个消费面共享。
 *
 * 回归背景：absShapeKey / relationFingerprint / instantiateMemoKey 此前各自
 * 实现一份键，字段覆盖互有缺口（tuple holes、fn slots/optionalParams/ctor、
 * obj 槽标志、eff rejected/unsettled、brand tv）⇒ 同一可观察差异在不同缓存
 * 面上时灵时不灵。本文件锁死统一面的覆盖与 α-rename 语义。
 */
import { describe, it, expect } from "vitest";
import {
  $copy,
  $set,
  abs,
  absFunction,
  absShapeKey,
  lit,
  makeSum,
  numLit,
  snapshotAbs,
  strLit,
  substAbs,
  unknown,
  v,
  type Abs,
  type Shape,
  type Slot,
} from "../index.ts";
import { absKey, absKeyWithConf, predKey, shapeKey, termKey } from "../key/abs-key.ts";
import { tagIdentitySubtrees, getSharedWriteEpoch, markSharedIdentityBrands } from "../abs.ts";
import { instantiateMemoKey, renameAbs, renameShape } from "../key/generalize-key.ts";
import { relationFingerprint } from "../abs-fn.ts";
import { app, lit as tlit } from "../term.ts";
import { eq, gt, pTrue } from "../pred.ts";

type ObjShape = Extract<Shape, { k: "obj" }>;
type TupleShape = Extract<Shape, { k: "tuple" }>;
type FnShape = Extract<Shape, { k: "fn" }>;
type EffShape = Extract<Shape, { k: "eff" }>;
type BrandShape = Extract<Shape, { k: "brand" }>;

function undefLit(): Abs {
  return abs({ k: "unknown" }, lit(undefined), undefined, "exact");
}

function tuple(elements: Abs[], extra?: { rest?: Abs; holes?: number[] }): Abs {
  const shape: TupleShape = { k: "tuple", elements, ...extra };
  return abs(shape, undefined, undefined, "exact");
}

function obj(
  slots: Record<string, Slot>,
  extra?: { index?: { key: Abs; value: Abs }; open?: boolean },
): Abs {
  const shape: ObjShape = { k: "obj", slots, ...extra };
  return abs(shape, undefined, undefined, "exact");
}

function fnv(over: Partial<FnShape> = {}): Abs {
  const shape: FnShape = { k: "fn", params: ["x"], ...over };
  return abs(shape, undefined, undefined, "exact");
}

function effv(over: Partial<EffShape> = {}): Abs {
  const shape: EffShape = { k: "eff", eff: "promise", inner: numLit(1), ...over };
  return abs(shape, undefined, undefined, "path");
}

function brandv(over: Partial<BrandShape> = {}): Abs {
  const shape: BrandShape = { k: "brand", name: "Date", shape: obj({}), ...over };
  return abs(shape, undefined, undefined, "path");
}

function primVar(id: string, pred?: Abs["pred"]): Abs {
  return abs({ k: "prim", type: "number" }, v(id), pred, "path");
}

describe("abs-key: tuple holes vs explicit undefined", () => {
  const sparse = tuple([numLit(1), undefLit(), numLit(3)], { holes: [1] });
  const dense = tuple([numLit(1), undefLit(), numLit(3)]);

  it("absKey distinguishes hole from undefined element", () => {
    expect(absKey(sparse)).not.toBe(absKey(dense));
  });

  it("absShapeKey wrapper keeps the distinction", () => {
    expect(absShapeKey(sparse)).not.toBe(absShapeKey(dense));
  });

  it("relationFingerprint distinguishes holes", () => {
    expect(relationFingerprint([sparse], numLit(0))).not.toBe(
      relationFingerprint([dense], numLit(0)),
    );
  });

  it("instantiateMemoKey distinguishes holes", () => {
    expect(instantiateMemoKey([sparse], pTrue).key).not.toBe(
      instantiateMemoKey([dense], pTrue).key,
    );
  });

  it("structurally equal sparse tuples share keys (dedupe preserved)", () => {
    const clone = tuple([numLit(1), undefLit(), numLit(3)], { holes: [1] });
    expect(absKey(sparse)).toBe(absKey(clone));
    expect(relationFingerprint([sparse], numLit(0))).toBe(
      relationFingerprint([clone], numLit(0)),
    );
    // flattenSum 去重不得把 hole 判成 undefined
    const s = makeSum(sparse, dense);
    expect(s.shape.k).toBe("sum");
    if (s.shape.k === "sum") expect(s.shape.members).toHaveLength(2);
    // 同值仍可去重
    const same = makeSum(sparse, clone);
    expect(same.shape.k).toBe("tuple");
  });
});

describe("abs-key: fn metadata (slots / optionalParams / ctor)", () => {
  const slot1 = fnv({ slots: { y: { value: numLit(1) } } });
  const slot2 = fnv({ slots: { y: { value: numLit(2) } } });
  const slotReadonly = fnv({ slots: { y: { value: numLit(1), readonly: true } } });
  const slotOptional = fnv({ slots: { y: { value: numLit(1), optional: true } } });
  const opt = fnv({ optionalParams: [true] });
  const req = fnv({ optionalParams: [false] });
  const ctorT = fnv({ ctor: true });
  const ctorF = fnv({ ctor: false });

  it("distinguishes expando slot values and slot flags", () => {
    expect(absKey(slot1)).not.toBe(absKey(slot2));
    expect(absKey(slot1)).not.toBe(absKey(slotReadonly));
    expect(absKey(slot1)).not.toBe(absKey(slotOptional));
  });

  it("distinguishes optionalParams and ctor (including absence)", () => {
    expect(new Set([absKey(fnv()), absKey(opt), absKey(req)]).size).toBe(3);
    expect(new Set([absKey(fnv()), absKey(ctorT), absKey(ctorF)]).size).toBe(3);
  });

  it("relationFingerprint inherits slot / optionalParams / ctor distinctions", () => {
    expect(relationFingerprint([slot1], numLit(0))).not.toBe(
      relationFingerprint([slot2], numLit(0)),
    );
    expect(relationFingerprint([opt], numLit(0))).not.toBe(
      relationFingerprint([req], numLit(0)),
    );
    expect(relationFingerprint([ctorT], numLit(0))).not.toBe(
      relationFingerprint([ctorF], numLit(0)),
    );
  });

  it("instantiateMemoKey inherits slot / optionalParams / ctor distinctions", () => {
    expect(instantiateMemoKey([slot1], pTrue).key).not.toBe(
      instantiateMemoKey([slot2], pTrue).key,
    );
    expect(instantiateMemoKey([opt], pTrue).key).not.toBe(
      instantiateMemoKey([req], pTrue).key,
    );
    expect(instantiateMemoKey([ctorT], pTrue).key).not.toBe(
      instantiateMemoKey([ctorF], pTrue).key,
    );
  });
});

describe("abs-key: obj slot flags / index / open", () => {
  const plain = obj({ a: { value: numLit(1) } });
  const variants = [
    plain,
    obj({ a: { value: numLit(1), optional: true } }),
    obj({ a: { value: numLit(1), readonly: true } }),
    obj({ a: { value: numLit(1), internal: true } }),
    obj({ a: { value: numLit(1), inherited: true } }),
    obj({ a: { value: numLit(1), symbolKey: true } }),
  ];

  it("each slot flag changes the key", () => {
    expect(new Set(variants.map((v) => absKey(v))).size).toBe(variants.length);
  });

  it("index and open change the key", () => {
    const indexed = obj(
      { a: { value: numLit(1) } },
      { index: { key: numLit(1), value: numLit(2) } },
    );
    const open = obj({ a: { value: numLit(1) } }, { open: true });
    expect(absKey(plain)).not.toBe(absKey(indexed));
    expect(absKey(plain)).not.toBe(absKey(open));
    expect(absKey(indexed)).not.toBe(absKey(open));
  });

  it("relationFingerprint / instantiateMemoKey inherit obj flag distinctions", () => {
    const internal = obj({ a: { value: numLit(1), internal: true } });
    expect(relationFingerprint([plain], numLit(0))).not.toBe(
      relationFingerprint([internal], numLit(0)),
    );
    expect(instantiateMemoKey([plain], pTrue).key).not.toBe(
      instantiateMemoKey([internal], pTrue).key,
    );
  });

  it("separator characters in slot names do not collide", () => {
    const one = obj({ "a,b": { value: numLit(1) } });
    const two = obj({ a: { value: numLit(1) }, b: { value: numLit(1) } });
    expect(absKey(one)).not.toBe(absKey(two));
  });
});

describe("abs-key: eff rejected / unsettled and brand facets", () => {
  it("distinguishes rejected channel payloads", () => {
    expect(absKey(effv())).not.toBe(absKey(effv({ rejected: numLit(2) })));
    expect(absKey(effv({ rejected: numLit(2) }))).not.toBe(
      absKey(effv({ rejected: numLit(3) })),
    );
  });

  it("distinguishes unsettled state", () => {
    expect(absKey(effv())).not.toBe(absKey(effv({ unsettled: true })));
    expect(relationFingerprint([effv()], numLit(0))).not.toBe(
      relationFingerprint([effv({ unsettled: true })], numLit(0)),
    );
  });

  it("distinguishes brand ctor / tv facets", () => {
    expect(new Set([absKey(brandv()), absKey(brandv({ ctor: true }))]).size).toBe(2);
    expect(new Set([absKey(brandv()), absKey(brandv({ tv: 0 })), absKey(brandv({ tv: 1 }))]).size).toBe(3);
  });
});

describe("abs-key: literal sentinels", () => {
  it("distinguishes -0 from 0 in every key face", () => {
    expect(absKey(numLit(0))).not.toBe(absKey(numLit(-0)));
    expect(absShapeKey(numLit(0))).not.toBe(absShapeKey(numLit(-0)));
    expect(termKey(tlit(0))).not.toBe(termKey(tlit(-0)));
    expect(relationFingerprint([numLit(0)], numLit(1))).not.toBe(
      relationFingerprint([numLit(-0)], numLit(1)),
    );
    expect(instantiateMemoKey([numLit(0)], pTrue).key).not.toBe(
      instantiateMemoKey([numLit(-0)], pTrue).key,
    );
  });

  it("lit(undefined) differs from true unknown and from no term", () => {
    expect(absKey(undefLit())).not.toBe(absKey(unknown));
    expect(absShapeKey(undefLit())).not.toBe(absShapeKey(unknown));
    const noTerm = abs({ k: "unknown" }, undefined, undefined, "partial");
    expect(absKey(undefLit())).not.toBe(absKey(noTerm));
    expect(relationFingerprint([undefLit()], numLit(0))).not.toBe(
      relationFingerprint([unknown], numLit(0)),
    );
  });

  it("term identity (var / app) is part of the key for non-prim shapes", () => {
    const arrA = abs({ k: "arr", element: numLit(1) }, v("a"), undefined, "path");
    const arrB = abs({ k: "arr", element: numLit(1) }, v("b"), undefined, "path");
    const arrPlain = abs({ k: "arr", element: numLit(1) }, undefined, undefined, "path");
    expect(new Set([absKey(arrA), absKey(arrB), absKey(arrPlain)]).size).toBe(3);
  });
});

describe("abs-key: α-rename", () => {
  it("term/pred keys are α-canonical", () => {
    const x = primVar("x", gt(v("x"), tlit(0)));
    const y = primVar("y", gt(v("y"), tlit(0)));
    const renamedX = absKey(x, new Set(), new Map([["x", "α0"]]));
    const renamedY = absKey(y, new Set(), new Map([["y", "α0"]]));
    expect(renamedX).toBe(renamedY);
    expect(absKey(x)).not.toBe(absKey(y));
    expect(termKey(app("+", [v("x"), tlit(1)]), new Map([["x", "α0"]]))).toBe(
      termKey(app("+", [v("y"), tlit(1)]), new Map([["y", "α0"]])),
    );
  });

  it("threads rename into fn slots / tuple elements", () => {
    const fnX = fnv({ slots: { y: { value: primVar("x") } } });
    const fnY = fnv({ slots: { y: { value: primVar("y") } } });
    expect(absKey(fnX, new Set(), new Map([["x", "α0"]]))).toBe(
      absKey(fnY, new Set(), new Map([["y", "α0"]])),
    );
    const tupX = tuple([primVar("x")], { holes: [0] });
    const tupY = tuple([primVar("y")], { holes: [0] });
    expect(absKey(tupX, new Set(), new Map([["x", "α0"]]))).toBe(
      absKey(tupY, new Set(), new Map([["y", "α0"]])),
    );
  });

  it("instantiateMemoKey α-normalizes args + phi", () => {
    const mk = (id: string) =>
      primVar(id, gt(v(id), tlit(0)));
    const a = instantiateMemoKey([mk("x")], eq(v("x"), tlit(1)));
    const b = instantiateMemoKey([mk("y")], eq(v("y"), tlit(1)));
    expect(a.key).toBe(b.key);
    expect(a.varOrder).toEqual(["x"]);
    // 结构差异仍分键（不是把所有键都塌成 α 形）
    const c = instantiateMemoKey([mk("x")], eq(v("x"), tlit(2)));
    expect(a.key).not.toBe(c.key);
  });

  it("renameShape preserves holes / fn slots / optionalParams / ctor (key-level)", () => {
    const inner = primVar("x");
    const tupleBefore: TupleShape = { k: "tuple", elements: [inner], holes: [0] };
    const tupleAfter = renameShape(tupleBefore, new Map([["x", "α7"]])) as TupleShape;
    expect(tupleAfter.holes).toEqual([0]);
    const alphaInner = primVar("α7");
    expect(shapeKey(tupleAfter, new Set())).toBe(
      shapeKey({ k: "tuple", elements: [alphaInner], holes: [0] }, new Set()),
    );

    const fnBefore: FnShape = {
      k: "fn",
      params: ["a"],
      name: "g",
      paramTypes: [inner],
      returnType: inner,
      slots: { s: { value: inner, optional: true, readonly: true } },
      optionalParams: [true],
      ctor: true,
    };
    const fnAfter = renameShape(fnBefore, new Map([["x", "α7"]])) as FnShape;
    expect(fnAfter.optionalParams).toEqual([true]);
    expect(fnAfter.ctor).toBe(true);
    expect(fnAfter.slots!.s).toMatchObject({ optional: true, readonly: true });
    expect(shapeKey(fnAfter, new Set())).toBe(
      shapeKey(
        {
          k: "fn",
          params: ["a"],
          name: "g",
          paramTypes: [alphaInner],
          returnType: alphaInner,
          slots: { s: { value: alphaInner, optional: true, readonly: true } },
          optionalParams: [true],
          ctor: true,
        },
        new Set(),
      ),
    );

    const objBefore: ObjShape = {
      k: "obj",
      slots: {
        a: { value: inner, internal: true },
        b: { value: inner, inherited: true },
        c: { value: inner, symbolKey: true },
      },
      index: { key: inner, value: inner },
      open: true,
    };
    const objAfter = renameShape(objBefore, new Map([["x", "α7"]])) as ObjShape;
    expect(objAfter.slots.a).toMatchObject({ internal: true });
    expect(objAfter.slots.b).toMatchObject({ inherited: true });
    expect(objAfter.slots.c).toMatchObject({ symbolKey: true });
    expect(shapeKey(objAfter, new Set())).toBe(
      shapeKey(
        {
          k: "obj",
          slots: {
            a: { value: alphaInner, internal: true },
            b: { value: alphaInner, inherited: true },
            c: { value: alphaInner, symbolKey: true },
          },
          index: { key: alphaInner, value: alphaInner },
          open: true,
        },
        new Set(),
      ),
    );
  });

  it("renameAbs round-trips through absKey with the inverse rename", () => {
    const src = abs(
      { k: "obj", slots: { n: { value: primVar("x"), readonly: true } } },
      v("x"),
      gt(v("x"), tlit(0)),
      "path",
    );
    const renamed = renameAbs(src, new Map([["x", "α0"]]));
    expect(absKey(renamed, new Set(), new Map([["α0", "x"]]))).toBe(absKey(src));
  });
});

describe("abs-key: canonical structure", () => {
  it("ignores conf and pathNote (value-domain metadata)", () => {
    const a = abs({ k: "prim", type: "number" }, tlit(1), undefined, "exact");
    const b = abs({ k: "prim", type: "number" }, tlit(1), undefined, "partial");
    b.pathNote = "note";
    expect(absKey(a)).toBe(absKey(b));
  });

  it("DAG-shared and cloned equal subtrees share a key", () => {
    const child = numLit(1);
    const shared = obj({ a: { value: child }, b: { value: child } });
    const cloned = obj({ a: { value: numLit(1) }, b: { value: numLit(1) } });
    expect(absKey(shared)).toBe(absKey(cloned));
  });

  it("cyclic graphs terminate with the cycle sentinel", () => {
    const makeCycle = (): Abs => {
      const root = obj({});
      (root.shape as ObjShape).slots.self = { value: root };
      return root;
    };
    const k1 = absKey(makeCycle());
    const k2 = absKey(makeCycle());
    expect(k1).toContain("cycle");
    expect(k1).toBe(k2);
  });

  it("absShapeKey stays structural: impl identity is not in the key", () => {
    const f1 = absFunction(["x"], { apply: () => numLit(1) });
    const f2 = absFunction(["x"], { apply: () => numLit(2) });
    expect(absShapeKey(f1)).toBe(absShapeKey(f2));
    // makeSum 去重键额外带 impl 身份 ⇒ 不同函数体不塌缩
    const s = makeSum(f1, f2);
    expect(s.shape.k).toBe("sum");
    if (s.shape.k === "sum") expect(s.shape.members).toHaveLength(2);
  });

  it("predKey is commutative for and/or", () => {
    const a = eq(v("x"), tlit(1));
    const b = gt(v("x"), tlit(0));
    expect(predKey({ op: "and", args: [a, b] })).toBe(
      predKey({ op: "and", args: [b, a] }),
    );
  });
});

// ---------------------------------------------------------------------------
// 声明面 brand 的身份键（qid + args）：带 qid 的 brand 不展开成员面
// ---------------------------------------------------------------------------
describe("brand 身份键：带 qid 的 brand 只按身份取键、不展开成员面", () => {
  /** 收割出口的物化态：成员面 + (qid, args) */
  function declared(qid: string, members: Record<string, Slot>, args: Abs[] = []): Abs {
    const shape: BrandShape = { k: "brand", name: qid, shape: obj(members), qid, args };
    return abs(shape, undefined, undefined, "exact");
  }
  /** 新鲜的字面量（不用可能被同文件其它用例就地改过的 interned 值） */
  const num = (n: number): Abs => abs({ k: "prim", type: "number" }, lit(n), undefined, "exact");
  const str = (s: string): Abs => abs({ k: "prim", type: "string" }, lit(s), undefined, "exact");

  it("成员面不进键：成员更多 / 不同仍同键；不带 qid 的 brand（用户类 / 内建）维持结构键", () => {
    const small = declared("pkg::A", { x: { value: num(1) } });
    const wide = declared("pkg::A", {
      x: { value: num(1) },
      y: { value: num(2) },
      z: { value: num(3) },
    });
    expect(absKey(small)).toBe('b:"pkg::A"<>');
    expect(absKey(wide)).toBe(absKey(small));
    const userA = brandv({ name: "A", shape: obj({ x: { value: num(1) } }) });
    const userAWide = brandv({
      name: "A",
      shape: obj({ x: { value: num(1) }, y: { value: num(2) } }),
    });
    expect(absKey(userA)).toContain('b:"A"(');
    expect(absKey(userA)).not.toBe(absKey(userAWide));
  });

  it("实参进键：Box<number> ≠ Box<string> ≠ Box<Box<number>>；ctor / tv 后缀不变", () => {
    const one = num(1);
    const boxNum = declared("pkg::Box", { value: { value: one } }, [one]);
    const boxStr = declared("pkg::Box", { value: { value: str("a") } }, [str("a")]);
    const boxBoxNum = declared("pkg::Box", { value: { value: boxNum } }, [boxNum]);
    expect(absKey(boxNum)).toBe('b:"pkg::Box"<p:number=L:number:1>');
    expect(absKey(boxStr)).not.toBe(absKey(boxNum));
    expect(absKey(boxBoxNum)).toBe(`b:"pkg::Box"<${absKey(boxNum)}>`);
    const ctorShape: BrandShape = {
      k: "brand",
      name: "C",
      shape: obj({}),
      ctor: true,
      qid: "pkg::C",
      args: [],
    };
    expect(absKey(abs(ctorShape, undefined, undefined, "exact"))).toBe('b:"pkg::C"<>;ctor');
    expect(absKey(brandv({ tv: 7 }))).toContain(";tv:7");
  });

  it("open 态（递归守卫出口，无 qid）与物化态不同键 ⇒ makeSum 不把两者并掉；同身份的两个物化态去重成一个", () => {
    const open = brandv({ name: "A", shape: unknown });
    const materialized = declared("pkg::A", { x: { value: num(1) } });
    expect(absKey(open)).not.toBe(absKey(materialized));
    expect(makeSum(open, materialized).shape.k).toBe("sum");
    const sameIdentity = declared("pkg::A", { x: { value: num(1) } });
    expect(makeSum(materialized, sameIdentity).shape.k).toBe("brand");
  });

  it("α 替换进 args：Box<T> 替换成 Box<number> 后与直接构造的 Box<number> 同键（改前 args 按引用携带 ⇒ 不同实参的替换结果同键）", () => {
    const t = abs({ k: "prim", type: "number" }, v("T"), undefined, "path");
    const boxT = declared("pkg::Box", { value: { value: t } }, [t]);
    const boxOne = substAbs(boxT, new Map([["T", num(1)]]));
    const boxTwo = substAbs(boxT, new Map([["T", num(2)]]));
    expect(absKey(boxOne)).toBe(absKey(declared("pkg::Box", { value: { value: num(1) } }, [num(1)])));
    expect(absKey(boxOne)).not.toBe(absKey(boxTwo));
  });

  it("原地写摘除身份：写后的 brand 按结构取键 ⇒ fork 两臂「写了 / 没写」的副本 join 成 sum；没写的副本保留身份、与原型去重成一个", () => {
    const pristine = declared("pkg::A", { x: { value: num(1) } });
    const written = snapshotAbs(pristine);
    const after = $set(written, "x", num(2));
    // 引用语义：实例面是原地写，返回同一个对象
    expect(after).toBe(written);
    expect((after.shape as BrandShape).qid).toBeUndefined();
    expect(absKey(after)).not.toBe(absKey(pristine));
    expect(makeSum(after, pristine).shape.k).toBe("sum");
    expect(makeSum(snapshotAbs(pristine), pristine).shape.k).toBe("brand");
  });

  it("α 改名与快照保留身份字段（改名进 args）；带 conf 的键只摘要实参的 conf、不下钻成员面", () => {
    const t = abs({ k: "prim", type: "number" }, v("T"), undefined, "path");
    const boxT = declared("pkg::Box", { value: { value: t } }, [t]);
    const renamed = renameAbs(boxT, new Map([["T", "U"]])).shape as BrandShape;
    expect(renamed.qid).toBe("pkg::Box");
    expect(renamed.args?.[0]?.term).toEqual({ op: "var", id: "U" });
    expect((snapshotAbs(boxT).shape as BrandShape).qid).toBe("pkg::Box");
    const identityBox = (args: Abs[], members: Record<string, Slot>): Abs =>
      abs({ k: "brand", name: "Box", shape: obj(members), qid: "pkg::Box", args }, undefined, undefined, "exact");
    const memberExact = identityBox([num(1)], { x: { value: num(1) } });
    const memberLoose = identityBox([num(1)], { x: { value: unknown } });
    const argLoose = identityBox([unknown], { x: { value: num(1) } });
    expect(absKeyWithConf(memberExact)).toBe(absKeyWithConf(memberLoose));
    expect(absKeyWithConf(memberExact)).not.toBe(absKeyWithConf(argLoose));
  });

  it("α 替换 / 改名不深拷与 α 无关的实参：骨架不含被替换变元的实参按引用携带（深拷 = O(整张收割图) × 实例数）", () => {
    let node = declared("pkg::L24", { v: { value: num(0) } });
    for (let i = 23; i >= 0; i--) node = declared(`pkg::L${i}`, { a: { value: node }, b: { value: node } });
    const t = abs({ k: "prim", type: "number" }, v("T"), undefined, "path");
    const outer = declared("pkg::Outer", { x: { value: t } }, [node, t]);
    const started = performance.now();
    const substituted = substAbs(outer, new Map([["T", num(1)]]));
    const renamed = renameAbs(outer, new Map([["T", "U"]])).shape as BrandShape;
    expect(performance.now() - started).toBeLessThan(200);
    const after = substituted.shape as BrandShape;
    // 与 α 无关的实参：同一个对象；含 α 的实参：已替换 / 已改名
    expect(after.args![0]).toBe(node);
    expect(after.args![1]!.term).toEqual({ op: "lit", value: 1 });
    expect(renamed.args![0]).toBe(node);
    expect(renamed.args![1]!.term).toEqual({ op: "var", id: "U" });
  });

  it("makeSum 去重键的附加面（identitySuffix）同样不展开成员面：菱形共享 24 层的两个成员立即 join（改前按路径 2^24）", () => {
    let node = declared("pkg::L24", { v: { value: num(0) } });
    for (let i = 23; i >= 0; i--) {
      node = declared(`pkg::L${i}`, { a: { value: node }, b: { value: node } });
    }
    const started = performance.now();
    const joined = makeSum(obj({ x: { value: node } }), obj({ y: { value: node } }));
    expect(joined.shape.k).toBe("sum");
    expect(performance.now() - started).toBeLessThan(200);
  });

  it("makeSum 去重键对超路径预算的普通对象 DAG 退回对象身份（不展开整图键；不同对象保守保留两臂）", () => {
    // 纯 obj 菱形 DAG（无 brand qid 身份短路）：路径数 2^24，展开结构键会直接 OOM。
    let node: Abs = num(0);
    for (let i = 0; i < 24; i++) {
      node = obj({ a: { value: node }, b: { value: node } });
    }
    const left = obj({ x: { value: node } });
    const right = obj({ y: { value: node } });
    const started = performance.now();
    const joined = makeSum(left, right);
    expect(joined.shape.k).toBe("sum");
    expect(joined.shape.k === "sum" ? joined.shape.members.length : 0).toBe(2);
    // 两个结构相等但不同身份的超预算对象不并成一个（保守超近似，绝不假精确）。
    const sameShape = obj({ y: { value: node } });
    const kept = makeSum(right, sameShape);
    expect(kept.shape.k).toBe("sum");
    expect(kept.shape.k === "sum" ? kept.shape.members.length : 0).toBe(2);
    expect(performance.now() - started).toBeLessThan(200);
  });

  // 身份键只主张「同键 ⇒ 成员面相等」。单例天然满足；副本生成后任一侧的就地写
  // 都会让它们分叉——副本生成点登记源与副本的身份子树，就地写屏障
  // （clearStaleTermPred / writeInPlace / setBrandInstanceMember）沿登记摘身份。
  it("就地写屏障：fork 式副本分叉后不再同键——副本上的嵌套写只摘副本，源上的嵌套写只摘源", () => {
    const meta = obj({ note: { value: undefLit() } });
    const src = declared("pkg::Box", { meta: { value: meta } });
    const copy = $copy(src);
    expect(absKey(copy)).toBe(absKey(src));
    const copiedMeta = ((copy.shape as BrandShape).shape.shape as ObjShape).slots.meta!.value;
    $set(copiedMeta, "note", str("A"));
    expect((copy.shape as BrandShape).qid).toBeUndefined();
    expect(absKey(src)).toBe('b:"pkg::Box"<>');
    // 反向：源被嵌套写 ⇒ 源摘身份；join 保留两个成员（改前同键被并成一个）
    $set(meta, "note", str("B"));
    expect((src.shape as BrandShape).qid).toBeUndefined();
    const joined = makeSum(copy, src).shape;
    expect(joined.k).toBe("sum");
    expect(joined.k === "sum" ? joined.members.length : 0).toBe(2);
  });

  it("就地写屏障：沿按引用的内层 brand 传播——改副本里内层 brand 的成员 ⇒ 内层与外围一起摘；源两侧不动", () => {
    const inner = declared("pkg::Meta", { note: { value: undefLit() } });
    const outerSrc = declared("pkg::Box", { meta: { value: inner } });
    const outerCopy = $copy(outerSrc);
    const copiedInner = ((outerCopy.shape as BrandShape).shape.shape as ObjShape).slots.meta!.value;
    expect(copiedInner).not.toBe(inner);
    expect(absKey(outerCopy)).toBe(absKey(outerSrc));
    $set(copiedInner, "note", str("A"));
    expect((copiedInner.shape as BrandShape).qid).toBeUndefined();
    expect((outerCopy.shape as BrandShape).qid).toBeUndefined();
    expect((outerSrc.shape as BrandShape).qid).toBe("pkg::Box");
    expect((inner.shape as BrandShape).qid).toBe("pkg::Meta");
    const joined = makeSum(outerCopy, outerSrc).shape;
    expect(joined.k === "sum" ? joined.members.length : 0).toBe(2);
  });

  it("就地写屏障：两次 α 替换的副本同键；任一副本的嵌套写让它们分叉；被替换过的源同样已登记", () => {
    const t = abs({ k: "prim", type: "number" }, v("T"), undefined, "path");
    const meta = obj({ note: { value: t } });
    const generic = declared("pkg::Box", { meta: { value: meta } }, [t]);
    const instA = substAbs(generic, new Map([["T", num(1)]]));
    const instB = substAbs(generic, new Map([["T", num(1)]]));
    expect(absKey(instA)).toBe(absKey(instB));
    const metaA = ((instA.shape as BrandShape).shape.shape as ObjShape).slots.meta!.value;
    $set(metaA, "note", str("A"));
    expect(absKey(instA)).not.toBe(absKey(instB));
    expect(makeSum(instA, instB).shape.k).toBe("sum");
    $set(meta, "note", str("B"));
    expect((generic.shape as BrandShape).qid).toBeUndefined();
  });

  it("就地写屏障：从未被复制的单例没有分叉对象——嵌套写不摘身份", () => {
    const meta = obj({ note: { value: undefLit() } });
    const single = declared("pkg::Box", { meta: { value: meta } });
    $set(meta, "note", str("A"));
    expect((single.shape as BrandShape).qid).toBe("pkg::Box");
  });

  it("环境级登记（tagIdentitySubtrees）：不经副本点产生的同键对象，登记后一侧的就地写只摘它自己的身份", () => {
    const make = () => {
      const meta = obj({ note: { value: undefLit() } });
      return { root: declared("pkg::Box", { meta: { value: meta } }), meta };
    };
    const tagged = make();
    const other = make();
    tagIdentitySubtrees([tagged.root]);
    // 登记本身不改键：两个 pristine 对象仍同键（没有分叉对象，去重是对的）
    expect(makeSum(tagged.root, other.root).shape.k).toBe("brand");
    $set(tagged.meta, "note", str("A"));
    expect((tagged.root.shape as BrandShape).qid).toBeUndefined();
    expect((other.root.shape as BrandShape).qid).toBe("pkg::Box");
    expect(makeSum(tagged.root, other.root).shape.k).toBe("sum");
  });

  it("共享写代数：只有**缓存共享**的 brand 被就地写才推进；副本 / 未标共享的实例不推进", () => {
    const make = () => {
      const meta = obj({ note: { value: undefLit() } });
      return { meta, root: declared("pkg::Box", { meta: { value: meta } }) };
    };
    const shared = make();
    const brands = tagIdentitySubtrees([shared.root]);
    expect(brands.length).toBe(1);
    markSharedIdentityBrands(brands);
    const before = getSharedWriteEpoch();
    $set(shared.meta, "note", str("A"));
    const after = getSharedWriteEpoch();
    expect(after).toBe(before + 1);
    // 一次性：同一 brand 后续写不再推进（缓存已在边界处丢弃）
    $set(shared.meta, "note", str("B"));
    expect(getSharedWriteEpoch()).toBe(after);
    // 只登记身份、没标共享的实例：写不推进（分析内副本不污染会话缓存）
    const priv = make();
    tagIdentitySubtrees([priv.root]);
    $set(priv.meta, "note", str("C"));
    expect(getSharedWriteEpoch()).toBe(after);
  });
});

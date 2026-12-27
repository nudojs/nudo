/**
 * 元组视图（tuple view）：tuple 形状**读面**的单一事实源。
 *
 * Abs 的 tuple 形状是 `{ elements, rest?, holes? }`（ADR 0001 §3）——`rest`
 * 是**尾随无界**元素域：值至少有 `elements.length` 个元素（固定前缀必在），
 * 其后可跟任意多个 `rest` 元素。读面因此不得把 `elements.length` 当精确
 * 长度（`[number, ...string[]]` 的 `t[1]` 曾折 exact undefined ⇒ `t[1].length`
 * 假报 L2 定抛，而原生 `len([1, "a"])` 得 1）：
 *   - 位置 i < 前缀长度：`Pi`（必在）；
 *   - 位置 i ≥ 前缀长度（带 rest）：`rest | undefined`（元素可能不存在）——
 *     缺席臂是 OOB marker（与定长元组越界读同口径，issue #98：越界读是
 *     引擎精度产物，下游成员读不记 may-throw）；
 *   - 位置 i ≥ 前缀长度（定长）：undefined（越界）。
 * 守卫（Φ 里关于接收者长度项 `len#N` 的事实）收紧两端：`t.length > 1` 真臂
 * 里位置 1 必在、假臂里位置 ≥ 2 必缺席。
 *
 * 长度项注册表（lenTermOf）也住这里：rest 元组的 `.length` 与守卫原子必须
 * 铸同一个 `len#N`，Φ 事实才能对上接收者。就地变异（pop/shift/splice/
 * length 写/下标写/delete）后调用 invalidateLenTerm —— Φ 里关于旧长度的
 * 事实不得再收紧变异后的读面。
 *
 * 叶子模块：只依赖代数层（abs/term/pred/conj/bounds/objects）、Φ 槽
 * （phi.ts）、len-sharing 与 state（undef/oobUndef）——containers /
 * builtins / exec 各层均可导入。
 */
import type { Abs, Shape } from "../../../abs.ts";
import { abs } from "../../../abs.ts";
import { lit, type Term } from "../../../term.ts";
import { and, ge, type Pred, type Phi } from "../../../pred.ts";
import { conjAtoms } from "../../../conj.ts";
import { numericBounds } from "../../../arithmetic/bounds.ts";
import { joinAbs } from "../../../objects.ts";
import { isDomainShared, markDomainShared } from "../../../len-sharing.ts";
import { currentExecPhi } from "../../../state/phi.ts";
import { oobUndef, undef } from "../../../state/runtime-state.ts";

export type TupleShape = Extract<Shape, { k: "tuple" }>;

export type TupleView = {
  /** 固定前缀（原 elements——必在位；hole 位是占位元素，缺席事实在 holes） */
  fixed: Abs[];
  holes: number[];
  /** 尾域（rest 元素域）；undefined = 定长元组 */
  tail: Abs | undefined;
  /** 元素确定存在的最小长度（= 前缀长度；守卫证实更长时更大） */
  minLen: number;
  /** 元素确定缺席的最小下标（定长 = fixed.length；rest 无上界 = undefined；
   *  守卫证实上界时收紧） */
  maxLen: number | undefined;
};

/** a 是否带尾域的 rest 元组（`[A, ...B[]]`） */
export function isRestTuple(a: Abs): boolean {
  return a.shape.k === "tuple" && a.shape.rest !== undefined;
}

/**
 * 长度项注册表：同一接收者对象 → 同一 `len#N`（跨读 / 跨迭代稳定）。
 * 域共享接收者（arr 元素域分发、for-of 单代表、回调元素实参——跨读是
 * 同一 Abs 但代表不同具体值）不 memo，每次铸新项（issue #175）。
 */
const lenTermMemo = new WeakMap<Abs, Term>();
let lenVarSeq = 0;

export function lenTermOf(a: Abs): Term {
  let t = lenTermMemo.get(a);
  if (!t) {
    t = { op: "var", id: `len#${lenVarSeq++}` };
    if (!isDomainShared(a)) lenTermMemo.set(a, t);
  }
  return t;
}

/** 就地变异后作废接收者的长度项（Φ 里关于旧长度的守卫事实随之失效） */
export function invalidateLenTerm(a: Abs): void {
  lenTermMemo.delete(a);
}

/** rest 元组的长度：抽象 number，自身 pred ≥ 前缀长度（前缀必在）。 */
export function tupleLenAbs(a: Abs): Abs {
  const t = lenTermOf(a);
  return abs(
    { k: "prim", type: "number" },
    t,
    ge(t, lit(a.shape.k === "tuple" ? a.shape.elements.length : 0)),
    "path",
  );
}

/**
 * Φ 中关于长度项的原子归一：`not(rel)` 按整数域对偶（长度非 NaN：
 * ¬(len > k) ≡ len ≤ k）、`eq(len, k)` ≡ 上下界 k；其余原子原样。
 * 产出交 numericBounds（关系界 + ne 端点收紧的单一实现）。
 */
function isLenTermOf(t: Term, lenTerm: Term): boolean {
  return t.op === "var" && lenTerm.op === "var" && t.id === lenTerm.id;
}

function lenNumLitOf(p: { a: Term; b: Term }, lenTerm: Term): number | undefined {
  return isLenTermOf(p.a, lenTerm) && p.b.op === "lit" && typeof p.b.value === "number"
    ? p.b.value
    : isLenTermOf(p.b, lenTerm) && p.a.op === "lit" && typeof p.a.value === "number"
      ? p.a.value
      : undefined;
}

function normalizedLenAtoms(lenTerm: Term, phi: Phi): Pred[] {
  const out: Pred[] = [];
  for (const p of conjAtoms(phi)) {
    if (p.op === "not") {
      const r = p.arg;
      if (r.op === "gt" || r.op === "ge" || r.op === "lt" || r.op === "le") {
        const k = lenNumLitOf(r, lenTerm);
        if (k !== undefined) {
          const dual =
            r.op === "gt" ? "le" : r.op === "ge" ? "lt" : r.op === "lt" ? "ge" : "gt";
          out.push({ op: dual, a: r.a, b: r.b });
        }
      }
      continue;
    }
    if (p.op === "eq") {
      const k = lenNumLitOf(p, lenTerm);
      if (k !== undefined) {
        out.push({ op: "ge", a: p.a, b: p.b }, { op: "le", a: p.a, b: p.b });
        continue;
      }
    }
    out.push(p);
  }
  return out;
}

/** 长度项在 Φ 中的整数界（rest 元组 / arr 下标界共用）。 */
function lenBoundsOf(a: Abs): { min: number | undefined; max: number | undefined } {
  const lenAbs = tupleLenAbs(a);
  const lenTerm = lenAbs.term!;
  const atoms = normalizedLenAtoms(lenTerm, currentExecPhi());
  const b = numericBounds(lenAbs, atoms.length > 0 ? and(...atoms) : { op: "true" });
  let min: number | undefined;
  let max: number | undefined;
  if (b?.lo && Number.isFinite(b.lo.value)) {
    min = b.lo.strict ? Math.floor(b.lo.value) + 1 : Math.ceil(b.lo.value);
  }
  // 上界 → 最大可能长度（整数域）：len ≤ v ⇒ floor(v)；len < v ⇒ ceil(v) − 1
  if (b?.hi && Number.isFinite(b.hi.value)) {
    max = b.hi.strict ? Math.ceil(b.hi.value) - 1 : Math.floor(b.hi.value);
  }
  return { min, max };
}

/** rest 元组的长度界（Φ 守卫 ∪ 自身 pred）：min = 确定存在的最小长度，max = 确定缺席的最小下标 */
function restLenBounds(a: Abs, s: TupleShape): { min: number; max: number | undefined } {
  const n = s.elements.length;
  const { min: lower, max: upper } = lenBoundsOf(a);
  let min = n;
  if (lower !== undefined) min = Math.max(n, lower);
  let max = upper;
  if (max !== undefined && max < n) max = n;
  return { min, max };
}

/** 接收者长度的可证下界（整数，0 表示无证据）：与 `.length` 读同源的
 * 长度项 + 当前 Φ。域共享接收者（跨读不保证同值）不信任缓存长度项。 */
export function provableLengthMin(a: Abs): number {
  if (isDomainShared(a)) return 0;
  const lower = lenBoundsOf(a).min;
  return lower !== undefined && lower > 0 ? lower : 0;
}

/** tuple 形状的读面视图（非 tuple → undefined）。定长元组不做 Φ 推理。 */
export function tupleView(a: Abs): TupleView | undefined {
  if (a.shape.k !== "tuple") return undefined;
  const s = a.shape;
  const fixed = s.elements;
  const holes = s.holes ?? [];
  if (s.rest === undefined) {
    return { fixed, holes, tail: undefined, minLen: fixed.length, maxLen: fixed.length };
  }
  const { min, max } = restLenBounds(a, s);
  return { fixed, holes, tail: s.rest, minLen: min, maxLen: max };
}

/** 尾域作为分发的元素值（域共享——跨读不保证同值） */
export function tupleTailElement(v: TupleView): Abs | undefined {
  return v.tail === undefined ? undefined : markDomainShared(v.tail);
}

/**
 * 具体下标读（`t[i]` / `t["i"]`——$idx 与 $get 同源）。
 * - i < 前缀长度：Pi（hole → undefined）
 * - i ≥ 前缀长度、带尾域：守卫证实必在 ⇒ 尾域；证实缺席 ⇒ OOB marker；
 *   否则 `尾域 | undefined`
 * - i ≥ 前缀长度、定长：OOB marker
 */
export function tupleElementAt(v: TupleView, i: number, maybeAbsent: Abs = oobUndef()): Abs {
  if (i < v.fixed.length) return v.fixed[i]!;
  // 确定缺席（定长越界 / 守卫证实上界）：与定长元组越界读同口径——确切的
  // undefined（原生该读恒得 undefined，下游成员读按真实 undefined 记抛）
  if (v.tail === undefined || (v.maxLen !== undefined && i >= v.maxLen)) return undef();
  const tail = tupleTailElement(v)!;
  if (i < v.minLen) return tail;
  // 可能在、可能缺席：缺席臂缺省是 OOB marker（同抽象下标读——issue #98）；
  // 从不抛的读面（at）传真实 undefined
  return joinAbs(tail, maybeAbsent);
}

/** 抽象下标读 / 元素域：全部可能命中位的取值 ∪ 缺席 marker（抽象下标可能越界） */
export function tupleElementDomain(v: TupleView): Abs {
  const parts: Abs[] = [...v.fixed];
  const tail = tupleTailElement(v);
  if (tail !== undefined) parts.push(tail);
  if (parts.length === 0) return oobUndef();
  return joinAbs(parts.reduce((x, y) => joinAbs(x, y)), oobUndef());
}

/**
 * 降 arr 时的元素域：全部前缀元素（含 hole 占位）∪ 尾域——不并入缺席
 * undefined（issue #156 元素域约定：OOB undefined 是读位事实）。
 */
export function tupleWidenElement(shape: TupleShape): Abs {
  return [...shape.elements, ...(shape.rest !== undefined ? [shape.rest] : [])].reduce(
    (x, y) => joinAbs(x, y),
    abs({ k: "never" }, undefined, undefined, "exact"),
  );
}

/** `[...A, ...B]` 的元组形状：A 定长 ⇒ 前缀拼接、尾域 = B 的尾域；A 带尾域
 *  ⇒ B 的全部元素都落在 A 的尾段之后——**不得进固定前缀**（前缀位是必在
 *  的确切下标），并入尾域。 */
export function concatTupleShapes(a: TupleShape, b: TupleShape): TupleShape {
  if (a.rest === undefined) {
    return {
      k: "tuple",
      elements: [...a.elements, ...b.elements],
      ...(b.rest !== undefined ? { rest: b.rest } : {}),
    };
  }
  const bAll = tupleWidenElement(b);
  return {
    k: "tuple",
    elements: a.elements,
    rest: bAll.shape.k === "never" ? a.rest : joinAbs(a.rest, bAll),
  };
}

/** 迭代取值序列（Get 语义——hole 位产出 undefined，不跳过）：前缀逐位 + 尾域单代表 */
export function tupleValues(v: TupleView): Abs[] {
  const out = v.fixed.map((el, i) => (v.holes.includes(i) ? undef() : el));
  const tail = tupleTailElement(v);
  if (tail !== undefined) out.push(tail);
  return out;
}

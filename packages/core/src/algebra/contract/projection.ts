/**
 * Abs → NudoConstraint 投影（Phase 1，contract 分层推导的生成侧半边）。
 *
 * 只投影可表达子集，其余一律 undefined——诚实缺口，不产垃圾约束
 * （调用方据此标 partial/skip，见设计文档 §4.2）：
 *
 *   numLit(42) / strLit("a") / boolLit(true)   → lit(v)
 *   prim number + 常数界（gt/ge/lt/le 于 self 项）→ number().gt(…) 链
 *   prim string + 长度界（length(self) 与常数比较）→ string().min/max
 *   prim + eq(self, lit v)                      → lit(v)
 *   sum 形态 / or-pred 字面量集                  → union(lit…)（全员字面量才投影）
 *   obj slots                                   → shape({ 字段递归 })（任一字段
 *     不可投影 → 整体 undefined；空对象 → shape({})）
 *   arr                                         → array(item)（元素可投影）；
 *     元素不可投影但 prim 均匀无 preds → array(number()) 之类退化
 *   tuple                                       → tuple([...], { rest?, holes? })
 *   brand                                       → brand(name, shape)（ctor 类值不投影）
 *   eff                                         → eff(kind, inner)（rejected/unsettled 不投影）
 *
 * conf ∈ {exact, path} 才投影；widened/partial/opaque/mock → undefined。
 * preds 中含不可表达形态（length 于 number、ne、未锚定 self 的项、
 * 嵌套 or/not）→ undefined。bigint/symbol、fn、index、any（无 or-pred）、
 * never、unknown → undefined。
 *
 * 注意：约束数据模型/构建器从 "./constraint-core.ts" 与 "./constraint-builders.ts"
 * 导入（litC/andC 与 term/pred 的 lit/and 已消歧；侧车注入键名仍为 lit/and）。
 */

import type { Abs, Confidence } from "../abs.ts";
import type { NudoConstraint, NudoField } from "./constraint-core.ts";
import { number, string, boolean, litC, SELF } from "./constraint-core.ts";
import { union, array, tuple, brand, eff } from "./constraint-builders.ts";
import { joinAbs } from "../objects.ts";
import { isHiddenInternalSlot } from "./slot-visibility.ts";
import type { Pred, PrimName } from "../pred.ts";
import { termEquals, v as termVar, type Term, type LiteralValue } from "../term.ts";
import { app as termApp } from "../term.ts";
import { ProjectionBudget } from "./projection-budget.ts";
import { accessorReadDomain } from "../accessors.ts";

/** 投影置信门槛：widened/partial/opaque/mock 不投影 */
const PROJECTABLE_CONF: ReadonlySet<Confidence> = new Set(["exact", "path"]);

/** array 元素退化路径接受的置信（join 后 term/pred 丢失的 widened 形态，
 *  shape 仍可靠；partial/opaque 是分析失败信号，不采信） */
const ARR_FALLBACK_CONF: ReadonlySet<Confidence> = new Set([
  "exact",
  "path",
  "widened",
]);

type CmpOp = "gt" | "ge" | "lt" | "le";
type LitVal = number | string | boolean | bigint;

/** Abs → 契约；不可表达 → undefined。
 *  `budget`：共享遍历预算（DESIGN-001）——环 / 超深 shape 返回 undefined
 *  （不可表达），调用方走既有 fallback；schema 投影传入与自身共享的实例。 */
export function absToConstraint(
  a: Abs,
  budget: ProjectionBudget = new ProjectionBudget(),
): NudoConstraint | undefined {
  if (!PROJECTABLE_CONF.has(a.conf)) return undefined;
  const stop = budget.enter(a);
  if (stop) return undefined; // 有界投影：环 / 超 deep → 不可表达
  try {
    return absToConstraintInner(a, budget);
  } finally {
    budget.exit();
  }
}

function absToConstraintInner(a: Abs, budget: ProjectionBudget): NudoConstraint | undefined {
  const s = a.shape;
  switch (s.k) {
    case "prim":
      // or-pred 字面量集（x === "a" || x === "b" 收窄形态）优先于叶子链
      if (a.pred?.op === "or") return projectOrLiterals(a);
      switch (s.type) {
        case "number":
          return projectNumber(a);
        case "string":
          return projectString(a);
        case "boolean":
          return projectBoolean(a);
        default:
          return undefined; // bigint / symbol：字面量/构建器域外
      }
    case "any":
      // any 只有 or-pred 字面量集携带可表达信息
      return a.pred?.op === "or" ? projectOrLiterals(a) : undefined;
    case "obj":
      return projectObj(a, s, budget);
    case "arr":
      return projectArr(s.element, budget);
    case "tuple":
      return projectTuple(s, budget);
    case "brand":
      return projectBrand(s, budget);
    case "eff":
      return projectEff(s, budget);
    case "sum":
      return projectSum(s.members);
    default:
      return undefined;
  }
}

/**
 * 工件聚合投影（设计 §4.2：先 Abs join 折叠再投影）。
 * 空列表 → undefined（无证据不产约束）。
 *
 * 全员可投影字面量时走**字面量快路径**（直接 union 去重）：joinValues 对
 * 两个同 prim 字面量的相遇会急切塌缩为裸 prim（term/pred 丢失），reduce
 * 左折叠因此对证据**顺序敏感**——{42,"a",7} 一序产出 union 三字面量、
 * 另一序 not-projectable。快路径绕过 join，聚合结果顺序无关。
 */
export function joinThenProject(absList: Abs[]): NudoConstraint | undefined {
  if (absList.length === 0) return undefined;
  if (absList.length > 1) {
    const litCs = absList.map(absLitConstraint);
    if (litCs.every((c) => c !== undefined)) {
      // lit 契约的 eq 字面量值做去重 + 排序（typeof 敏感：1 与 "1" 不合并；
      // number 数值序 < string 字典序 < boolean）——成员序与证据顺序无关，
      // emit 幂等比较稳定
      const byKey = new Map<string, { v: LitVal; c: NudoConstraint }>();
      for (const c of litCs as NudoConstraint[]) {
        const eq = c.preds[0]!;
        if (eq.op !== "eq") continue; // 不可达（absLitConstraint 只产 lit 形态）
        const v =
          eq.b.op === "lit" ? eq.b.value : eq.a.op === "lit" ? eq.a.value : undefined;
        if (v === undefined || v === null) continue; // lit(null) 不经 absLitConstraint，类型兜底
        byKey.set(`${typeof v}:${String(v)}`, { v, c });
      }
      const primOrder = (v: unknown): number =>
        typeof v === "number" ? 0 : typeof v === "string" ? 1 : 2;
      const members = [...byKey.values()]
        .sort((x, y) => {
          const pa = primOrder(x.v);
          const pb = primOrder(y.v);
          if (pa !== pb) return pa - pb;
          return x.v === y.v ? 0 : x.v > y.v ? 1 : -1;
        })
        .map((e) => e.c);
      return members.length === 1 ? members[0]! : union(...members);
    }
  }
  return absToConstraint(absList.reduce((a, b) => joinAbs(a, b)));
}

// --- 标量投影 ---

/** 常数界集合是否可满足（下界 < 上界；双非严格允许端点相等） */
function boundsSatisfiable(bounds: Array<{ op: CmpOp; n: number }>): boolean {
  let lo = -Infinity;
  let loStrict = false;
  let hi = Infinity;
  let hiStrict = false;
  for (const b of bounds) {
    if (b.op === "gt") {
      if (b.n > lo || (b.n === lo && !loStrict)) {
        lo = b.n;
        loStrict = true;
      }
    } else if (b.op === "ge") {
      if (b.n > lo) {
        lo = b.n;
        loStrict = false;
      }
    } else if (b.op === "lt") {
      if (b.n < hi || (b.n === hi && !hiStrict)) {
        hi = b.n;
        hiStrict = true;
      }
    } else if (b.op === "le") {
      if (b.n < hi) {
        hi = b.n;
        hiStrict = false;
      }
    }
  }
  if (lo > hi) return false;
  if (lo === hi && (loStrict || hiStrict)) return false;
  return true;
}

function projectNumber(a: Abs): NudoConstraint | undefined {
  if (a.term?.op === "lit") {
    const v = a.term.value;
    // NaN 字面量：lit(NaN) 不可满足（NaN≠NaN）→ 不投影（join 路径塌缩为 number()）
    if (typeof v === "number" && !Number.isNaN(v)) return litC(v);
    return undefined;
  }
  const leaves = predLeaves(a.pred);
  if (!leaves) return undefined;
  const self = a.term;
  let eqVal: number | undefined;
  let isInt = false;
  const bounds: Array<{ op: CmpOp; n: number }> = [];
  for (const p of leaves) {
    if (p.op === "typeof") {
      // 与 shape 冗余的 typeof self = "number"；其它 typeof 不可表达
      if (p.type !== "number" || !self || !termEquals(p.t, self)) return undefined;
      continue;
    }
    if (p.op === "eq") {
      if (isIntZeroModOne(p, self)) {
        isInt = true; // x % 1 === 0 的整性编码
        continue;
      }
      const v = anchoredEqLit(p, self);
      if (v === undefined || typeof v !== "number") return undefined;
      if (Number.isNaN(v)) return undefined; // eq(self, NaN) 不可满足，不产垃圾
      if (eqVal !== undefined && eqVal !== v) return undefined; // 多个不同 eq：不可满足，不产垃圾
      eqVal = v;
      continue;
    }
    if (p.op === "gt" || p.op === "ge" || p.op === "lt" || p.op === "le") {
      const b = numericBound(p, self);
      if (!b) return undefined;
      bounds.push(b);
      continue;
    }
    return undefined; // ne / not / false / length 于 number 等
  }
  if (eqVal !== undefined) return litC(eqVal); // eq 主导，常数界冗余
  // 不可满足的界集合（x>5 ∧ x<3）→ undefined，不产垃圾约束
  if (!boundsSatisfiable(bounds)) return undefined;
  let c = number();
  if (isInt) c = c.int();
  for (const b of bounds) c = c[b.op](b.n);
  return c;
}

function projectString(a: Abs): NudoConstraint | undefined {
  if (a.term?.op === "lit") {
    return typeof a.term.value === "string" ? litC(a.term.value) : undefined;
  }
  const leaves = predLeaves(a.pred);
  if (!leaves) return undefined;
  const self = a.term;
  let eqVal: string | undefined;
  const mins: number[] = [];
  const maxs: number[] = [];
  for (const p of leaves) {
    if (p.op === "typeof") {
      if (p.type !== "string" || !self || !termEquals(p.t, self)) return undefined;
      continue;
    }
    if (p.op === "eq") {
      const v = anchoredEqLit(p, self);
      if (v === undefined || typeof v !== "string") return undefined;
      if (eqVal !== undefined && eqVal !== v) return undefined;
      eqVal = v;
      continue;
    }
    if (p.op === "gt" || p.op === "ge" || p.op === "lt" || p.op === "le") {
      const lb = lengthBound(p, self);
      if (!lb) return undefined; // 数值界于 self（非 length）等形态不可表达
      (lb.dir === "min" ? mins : maxs).push(lb.n);
      continue;
    }
    return undefined;
  }
  if (eqVal !== undefined) return litC(eqVal);
  let c = string();
  for (const n of mins) c = c.min(n);
  for (const n of maxs) c = c.max(n);
  return c;
}

function projectBoolean(a: Abs): NudoConstraint | undefined {
  if (a.term?.op === "lit") {
    return typeof a.term.value === "boolean" ? litC(a.term.value) : undefined;
  }
  const leaves = predLeaves(a.pred);
  if (!leaves) return undefined;
  const self = a.term;
  let eqVal: boolean | undefined;
  for (const p of leaves) {
    if (p.op === "typeof") {
      if (p.type !== "boolean" || !self || !termEquals(p.t, self)) return undefined;
      continue;
    }
    if (p.op === "eq") {
      const v = anchoredEqLit(p, self);
      if (v === undefined || typeof v !== "boolean") return undefined;
      if (eqVal !== undefined && eqVal !== v) return undefined;
      eqVal = v;
      continue;
    }
    return undefined;
  }
  return eqVal !== undefined ? litC(eqVal) : boolean();
}

/** or-pred 字面量集：or(eq(self, lit)…) 全员锚定 → union(lit…) */
function projectOrLiterals(a: Abs): NudoConstraint | undefined {
  const p = a.pred;
  if (!p || p.op !== "or" || !a.term) return undefined;
  const expectedPrim = a.shape.k === "prim" ? a.shape.type : undefined;
  const lits: NudoConstraint[] = [];
  for (const q of p.args) {
    if (q.op !== "eq") return undefined;
    const v = anchoredEqLit(q, a.term);
    if (v === undefined) return undefined;
    if (typeof v === "number" && Number.isNaN(v)) return undefined; // NaN 不可满足
    if (expectedPrim !== undefined && primOfLit(v) !== expectedPrim) return undefined;
    lits.push(litC(v));
  }
  return lits.length > 0 ? union(...lits) : undefined;
}

// --- 复合形态投影 ---

function projectObj(
  a: Abs,
  s: Extract<Abs["shape"], { k: "obj" }>,
  budget: ProjectionBudget,
): NudoConstraint | undefined {
  // 动态键 / open 对象不是定长形状
  if (s.index || s.open) return undefined;
  // **无原型字段表**（族 17 Bug 606）：普通对象存槽表 ⇒ 键 `__proto__` 的
  // 赋值命中 `Object.prototype.__proto__` 的**原型 setter** ⇒ 该键永不成
  // 自有属性 ⇒ `__proto__` 形参在契约投影里被静默吞掉（zod 产物丢键）。
  // core 侧消费全走 `Object.entries` / `Object.hasOwn` / `!== undefined`
  // ⇒ 无原型安全（与 `constraint.ts` 的 `partial()` 同一惯例）。
  const fields: Record<string, NudoField> = Object.create(null) as Record<string, NudoField>;
  for (const [k, slot] of Object.entries(s.slots)) {
    // Bug 240（S21）：internal 槽不进约束面（内部槽不是自有属性）——
    // 规范数组下标槽除外（承载元素域，族 01 口径）。
    if (isHiddenInternalSlot(k, slot)) continue;
    // Bug 191：访问器键的槽是 `$lit(void 0)` 占位——契约投影须取 getter
    // 读域（否则 zod / standard 面产出 z.undefined() 拒收函数自己的返回值）。
    const fc = absToConstraint(accessorReadDomain(a, k) ?? slot.value, budget);
    if (!fc) return undefined; // Phase 1 保守：任一字段不可投影 → 整体放弃
    fields[k] = {
      constraint: fc,
      ...(slot.optional ? { optional: true } : {}),
      ...(slot.readonly === true ? { readonly: true } : {}),
    };
  }
  return { __nudoConstraint: true, preds: [], fields };
}

function projectArr(element: Abs, budget: ProjectionBudget): NudoConstraint | undefined {
  const ec = absToConstraint(element, budget);
  if (ec) return array(ec);
  // 退化：元素 prim 均匀且无 preds → array(number()) 之类
  if (
    element.shape.k === "prim" &&
    isBuilderPrim(element.shape.type) &&
    (!element.pred || element.pred.op === "true") &&
    ARR_FALLBACK_CONF.has(element.conf)
  ) {
    return array(primConstraint(element.shape.type));
  }
  return undefined;
}

function projectTuple(
  s: Extract<Abs["shape"], { k: "tuple" }>,
  budget: ProjectionBudget,
): NudoConstraint | undefined {
  const elements: NudoConstraint[] = [];
  for (const el of s.elements) {
    const c = absToConstraint(el, budget);
    if (!c) return undefined;
    elements.push(c);
  }
  let rest: NudoConstraint | undefined;
  if (s.rest) {
    rest = absToConstraint(s.rest, budget);
    if (!rest) return undefined;
  }
  let holes: number[] | undefined;
  if (s.holes && s.holes.length > 0) {
    const sorted = [...s.holes].sort((a, b) => a - b);
    for (let i = 0; i < sorted.length; i++) {
      const h = sorted[i]!;
      if (!Number.isInteger(h) || h < 0 || h >= s.elements.length) return undefined;
      if (i > 0 && h === sorted[i - 1]) return undefined;
    }
    holes = sorted;
  }
  return tuple(elements, {
    ...(rest ? { rest } : {}),
    ...(holes ? { holes } : {}),
  });
}

function projectBrand(
  s: Extract<Abs["shape"], { k: "brand" }>,
  budget: ProjectionBudget,
): NudoConstraint | undefined {
  // ctor 类值（class value）不等同于实例品牌；契约层尚无类构造器槽。
  if (s.ctor === true) return undefined;
  const inner = absToConstraint(s.shape, budget);
  if (!inner) return undefined;
  return brand(s.name, inner);
}

function projectEff(
  s: Extract<Abs["shape"], { k: "eff" }>,
  budget: ProjectionBudget,
): NudoConstraint | undefined {
  // rejected/unsettled 是分析态副作用；契约 eff 只声明容器与内层域。
  if (s.rejected !== undefined || s.unsettled === true) return undefined;
  const inner = absToConstraint(s.inner, budget);
  if (!inner) return undefined;
  return eff(s.eff, inner);
}

/** sum：全员可投影为字面量 → union(lit…)；never 成员是空域不贡献。
 *  成员只走 absLitConstraint（标量、非结构递归），无需预算。 */
function projectSum(members: Abs[]): NudoConstraint | undefined {
  const lits: NudoConstraint[] = [];
  for (const m of members) {
    if (m.shape.k === "never") continue;
    const lc = absLitConstraint(m);
    if (!lc) return undefined;
    lits.push(lc);
  }
  return lits.length > 0 ? union(...lits) : undefined;
}

/** 字面量 Abs → lit 契约：term lit 形态或 eq(self, lit) 单叶形态。
 *  NaN 是数字字面量但 NaN≠NaN（域不可满足）——lit(NaN) 是垃圾约束，
 *  一律 undefined（回调调用方 not-projectable / join 塌缩回 number()）。 */
function absLitConstraint(a: Abs): NudoConstraint | undefined {
  if (!PROJECTABLE_CONF.has(a.conf)) return undefined;
  const s = a.shape;
  if (s.k !== "prim") return undefined;
  if (a.term?.op === "lit" && primOfLit(a.term.value) === s.type) {
    if (typeof a.term.value === "number" && Number.isNaN(a.term.value)) return undefined;
    return litC(a.term.value as LitVal);
  }
  if (a.pred?.op === "eq") {
    const v = anchoredEqLit(a.pred, a.term);
    if (v !== undefined && typeof v === "number" && Number.isNaN(v)) return undefined;
    if (v !== undefined && primOfLit(v) === s.type) return litC(v);
  }
  return undefined;
}

// --- pred 叶子解析 ---

/** 展平 and 链为叶子；嵌套 or/not（标量位）→ undefined（不可表达） */
function predLeaves(p: Pred | undefined): Pred[] | undefined {
  if (!p || p.op === "true") return [];
  if (p.op === "and") {
    const out: Pred[] = [];
    for (const x of p.args) {
      const sub = predLeaves(x);
      if (!sub) return undefined;
      out.push(...sub);
    }
    return out;
  }
  if (p.op === "or" || p.op === "not" || p.op === "false") return undefined;
  return [p];
}

/** 数值常数界：self op n（右端数字 lit；左端锚定 self 项） */
function numericBound(
  p: Pred,
  self: Term | undefined,
): { op: CmpOp; n: number } | undefined {
  if (p.op !== "gt" && p.op !== "ge" && p.op !== "lt" && p.op !== "le") return undefined;
  if (!self) return undefined;
  if (termEquals(p.a, self) && p.b.op === "lit" && typeof p.b.value === "number") {
    // 非有限界（NaN/±Infinity）不投影（BUG-019 口径）：返回不可表达，
    // schema 侧落 shape fallback 由 refinementsFromPreds 记 "not projected"
    // 台账；同时避免经 builder 重放（c.gt(NaN)）触发 finiteBoundArg 脚枪。
    if (!Number.isFinite(p.b.value)) return undefined;
    return { op: p.op, n: p.b.value };
  }
  return undefined;
}

/**
 * 长度界：length(self) op n → min/max（长度整数域：> n ⟺ ≥ n+1、< n ⟺ ≤ n−1）。
 * 锚定项接受 length(self) 或 length(SELF)——constraintToEntryAbs 的 subst
 * 不递归 app 参数，length 模板项以 __nudo_self__ 原样留在 Abs pred 里。
 */
function lengthBound(
  p: Pred,
  self: Term | undefined,
): { dir: "min" | "max"; n: number } | undefined {
  if (!self) return undefined;
  const anchors = [termApp("length", [self]), termApp("length", [termVar(SELF)])];
  for (const anchor of anchors) {
    const b = numericBound(p, anchor);
    if (!b) continue;
    // 长度是整数域：ge/le 用 ceil/floor 归一，避免 ge(len,2.5)→min(2.5)
    // gt: > n ⟺ ≥ floor(n)+1；lt: < n ⟺ ≤ ceil(n)−1
    if (p.op === "ge") return { dir: "min", n: Math.ceil(b.n) };
    if (p.op === "gt") return { dir: "min", n: Math.floor(b.n) + 1 };
    if (p.op === "le") return { dir: "max", n: Math.floor(b.n) };
    if (p.op === "lt") return { dir: "max", n: Math.ceil(b.n) - 1 };
  }
  return undefined;
}

/** eq(self, lit v) / eq(lit v, self) 取字面量端；未锚定或非标量 lit → undefined */
function anchoredEqLit(p: Pred, self: Term | undefined): LitVal | undefined {
  if (p.op !== "eq" || !self) return undefined;
  const v =
    termEquals(p.a, self) && p.b.op === "lit"
      ? p.b.value
      : termEquals(p.b, self) && p.a.op === "lit"
        ? p.a.value
        : undefined;
  return isLitVal(v) ? v : undefined;
}

/** x % 1 === 0 的整性编码：eq((self % 1), 0) —— Phase 1 认得的唯一整性形式 */
function isIntZeroModOne(p: Pred, self: Term | undefined): boolean {
  if (p.op !== "eq" || !self) return false;
  const zero = (t: Term): boolean => t.op === "lit" && t.value === 0;
  return (
    (isModOne(p.a, self) && zero(p.b)) || (isModOne(p.b, self) && zero(p.a))
  );
}

function isModOne(t: Term, self: Term): boolean {
  return (
    t.op === "app" &&
    t.fn === "%" &&
    t.args.length === 2 &&
    termEquals(t.args[0]!, self) &&
    t.args[1]!.op === "lit" &&
    t.args[1]!.value === 1
  );
}

// --- 杂项 ---

function isLitVal(v: LiteralValue | undefined): v is LitVal {
  return (
    typeof v === "number" || typeof v === "string" || typeof v === "boolean"
  );
}

function primOfLit(v: LiteralValue): PrimName | undefined {
  if (typeof v === "number") return "number";
  if (typeof v === "string") return "string";
  if (typeof v === "boolean") return "boolean";
  return undefined;
}

/** 有构建器的 prim（bigint/symbol 无构建器） */
type BuilderPrim = "number" | "string" | "boolean";

function isBuilderPrim(p: PrimName): p is BuilderPrim {
  return p === "number" || p === "string" || p === "boolean";
}

function primConstraint(p: BuilderPrim): NudoConstraint {
  switch (p) {
    case "number":
      return number();
    case "string":
      return string();
    case "boolean":
      return boolean();
  }
}

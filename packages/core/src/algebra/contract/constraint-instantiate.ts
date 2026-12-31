/**
 * algebra/contract/constraint-instantiate.ts — 模板实例化与约束 → Pred / entry Abs 降级。
 *
 * 从 algebra/constraint.ts（5247 行）按内部引用图拆出；约束 DSL 总览与入口名表见
 * contract/constraint-surface.ts。
 *
 * 模块 DAG（右侧依赖左侧，经相对导入回到 ../ 的 algebra 顶层叶子模块）：
 *   constraint-core.ts
 *   constraint-builders.ts ← constraint-core.ts
 *   constraint-macros.ts ← constraint-core.ts, constraint-builders.ts
 *   constraint-klass.ts ← constraint-core.ts, constraint-builders.ts
 *   constraint-binders.ts ← constraint-core.ts, constraint-builders.ts, constraint-klass.ts
 *   constraint-instantiate.ts ← constraint-core.ts, constraint-builders.ts, constraint-binders.ts, constraint-klass.ts
 *   constraint-surface.ts ← constraint-core.ts, constraint-builders.ts, constraint-macros.ts, constraint-klass.ts, constraint-instantiate.ts
 */

import type { Pred, PrimName } from "../pred.ts";
import {
  and as pAnd, or, eq, gt, ge, lt, le, primToTypeof, ptypeof, pTrue, pFalse,
} from "../pred.ts";
import { v as termVar, lit as termLit, app as termApp, type Term } from "../term.ts";
import type { Abs } from "../abs.ts";
import { abs, cloneAbsFacets, unknown } from "../abs.ts";
import { joinAbs, joinValues } from "../objects.ts";
import type {
  NudoField, NudoConstraint, NudoFnConstraint, NudoKlassConstraint,
} from "./constraint-core.ts";
import { SELF, getTerm, lenTerm, isIntFlag, isReadonlyFlag } from "./constraint-core.ts";
import { LAZY_TEMPLATE_DEPTH, derefConstraint, memberLitValue } from "./constraint-builders.ts";
import {
  klassEffectiveInstanceConstraint, klassEffectiveStatics,
  klassInstanceBrandConstraint, klassThisBinders,
} from "./constraint-klass.ts";
import type { BinderTable } from "./constraint-binders.ts";
import {
  binderTerm, constraintWithUndefined, termAtPath, resolveRefTarget, collectBinders,
  mergeBinderTables, stripBinder,
} from "./constraint-binders.ts";

// --- 模板替换（SELF / 参数） -----------------------------------------------------------
/**
 * 把模板项里的 SELF 占位符递归换成目标项（Bug 337）。
 *
 * 旧实现只认 `var SELF` 与 `app("get", …)` 两种形态，`app("length", [SELF])`
 * 这类**应用项的实参**不递归 ⇒ `__nudo_self__` 原样进入实例化谓词与产品
 * `expected` 文本（内部占位符泄漏进用户可见输出）。
 */
function substSelf(t: Term, target: Term): Term {
  if (t.op === "var" && t.id === SELF) return target;
  if (t.op === "app") {
    if (t.fn === "get" && t.args.length === 2) {
      return getTerm(
        substSelf(t.args[0]!, target),
        String(t.args[1]!.op === "lit" ? t.args[1]!.value : ""),
      );
    }
    if (t.args.length === 0) return t;
    return termApp(t.fn, t.args.map((a) => substSelf(a, target)));
  }
  return t;
}

/** 把模板项里的 SELF 占位符换成参数名项 */
function substTerm(t: Term, paramName: string): Term {
  return substSelf(t, termVar(paramName));
}

/**
 * 谓词里的 SELF 占位符替换（递归进 and / or / not 分支）。
 * or / not 分支此前整体跳过 ⇒ union 契约实例化时分支里的 SELF 同样泄漏。
 */
function substPredOn(p: Pred, target: Term): Pred {
  switch (p.op) {
    case "gt":
    case "ge":
    case "lt":
    case "le":
    case "eq":
    case "ne": {
      return {
        op: p.op,
        a: substSelf(p.a, target),
        b: substSelf(p.b, target),
      };
    }
    case "typeof": {
      return { op: "typeof", t: substSelf(p.t, target), type: p.type };
    }
    case "startsWith": {
      return { op: "startsWith", t: substSelf(p.t, target), prefix: p.prefix };
    }
    case "endsWith": {
      return { op: "endsWith", t: substSelf(p.t, target), suffix: p.suffix };
    }
    case "assumeFinite": {
      // `number().finite()`：SELF 必须重锚到实际项，否则入口 Abs 带着
      // `assumeFinite(__nudo_self__)` ⇒ 运行时 `isNonNaN` 永远对不上（补集
      // 断言静默失效）。
      return { op: "assumeFinite", t: substSelf(p.t, target) };
    }
    case "and":
      return pAnd(...p.args.map((x) => substPredOn(x, target)));
    case "or":
      return { op: "or", args: p.args.map((x) => substPredOn(x, target)) };
    case "not":
      return { op: "not", arg: substPredOn(p.arg, target) };
    default:
      return p;
  }
}

/**
 * Bug 088：`.optional()` 位的**可缺省 / 可为 undefined** 语义折进实例化谓词。
 *
 * 顶层标量位的 `.optional()`（`number().optional()`）此前在实例化时**整条丢失**
 * ⇒ 调用点前置条件只剩 `typeof x = "number"` ⇒ 契约**明确允许**的 `undefined`
 * 实参被判违约（**假红**，直接卡 CI）。
 *
 * 编码口径 = `union(lit(undefined), <base>)` 的同款析取（另一条等价写法，
 * 实测正常）⇒ 两种写法结论一致。
 *
 * ⚠ `base` 恒真（`any()` 之类无义务的约束）时**不**加析取支——无义务的契约
 * 本就接受一切（含 undefined）。
 */
function optionalizePredOn(base: Pred, t: Term): Pred {
  if (base.op === "true") return base;
  return or(base, eq(t, termLit(undefined)));
}

// --- 模板实例化 ---------------------------------------------------------------------
/**
 * 把模板绑定到参数名：self → paramName；shape 展开为字段访问 Pred（lazy 按 depth 预算展开）。
 * `binders`（ABS-01）：跨槽 binder 表（有效契约把 fn() 形参树 / 返回树分开
 * 实例化时传入；缺省 = 只看本树）。
 */
export function instantiateConstraint(
  c: NudoConstraint,
  paramName: string,
  depth: number = LAZY_TEMPLATE_DEPTH,
  binders?: BinderTable,
): Pred {
  return instantiateConstraintScoped(
    c,
    termVar(paramName),
    depth,
    mergeBinderTables(collectBinders(c), binders),
  );
}

function instantiateConstraintScoped(
  c0: NudoConstraint,
  t: Term,
  depth: number,
  binders: BinderTable,
): Pred {
  // ABS-01：ref 解析为绑定域（含 .at 投影）后实例化在当前值项上
  if (c0.ref) {
    const resolved = resolveRefTarget(c0, binders);
    const selected =
      resolved.optional || c0.isOptional
        ? constraintWithUndefined(resolved.constraint)
        : resolved.constraint;
    return instantiateConstraintScoped(selected, t, depth, binders);
  }
  const c = stripBinder(c0);
  const target = t;
  // lazy（issue #120）：预算内解一层递归；预算耗尽 → 恒真（宽松——
  // optional 字段本就不进硬 pred，必填 lazy 字段截断处不误报）
  if (c.lazy) {
    if (depth <= 0) return pTrue;
    return instantiateConstraintScoped(derefConstraint(c), target, depth - 1, binders);
  }
  // tuple：固定前缀且无洞位时可声明的谓词 = 长度精确 + 逐位实例化。
  // 带 rest（尾段无限）或 holes（`in` 可观察的存在性）无法用 Pred 代数
  // 声音地表达 ⇒ fail-closed（pFalse），不得退化成 pTrue。
  // brand / eff：Pred 没有名义品牌 / 效应容器算子 ⇒ 同样 fail-closed。
  if (c.tuple || c.brand || c.eff || c.klass) {
    let base: Pred;
    if (c.tuple) {
      base = tuplePredicateOn(c.tuple, target, depth, binders);
      if (c.preds.length > 0) {
        base = pAnd(...c.preds.map((p) => substPredOn(p, target)), base);
      }
    } else {
      base = pFalse;
    }
    return c.isOptional ? optionalizePredOn(base, target) : base;
  }
  if (c.index && !c.fields) {
    return c.isOptional ? optionalizePredOn({ op: "true" }, target) : { op: "true" };
  }
  // shape：展开为 and(字段 preds)。optional 字段不进硬 pred（缺省可接受）——
  // 与 constraintToEntryAbs 的 slot.optional 对齐，避免缺失可选字段误报。
  if (c.fields) {
    const parts: Pred[] = [];
    for (const [key, field] of Object.entries(c.fields)) {
      if (field.optional || field.constraint.isOptional) continue;
      parts.push(
        instantiateOnTermScoped(field.constraint, getTerm(target, key), depth, binders),
      );
    }
    if (c.prim) parts.push(ptypeof(target, primToTypeof(c.prim)));
    const base: Pred =
      parts.length === 0 ? { op: "true" } : parts.length === 1 ? parts[0]! : pAnd(...parts);
    // Bug 17：shape 分支此前在到达标量 / union 的 `optionalizePred` 之前就
    // return ⇒ `shape(...).optional()` 的**契约级可选位**在调用点谓词里没有
    // undefined 臂 ⇒ 显式 `f(undefined)` 被判 L1 假红（而同一契约的 dts /
    // guard / check 签名三面都承认 undefined）。与其余分支同口径补上。
    return c.isOptional ? optionalizePredOn(base, target) : base;
  }

  // union：各成员实例化后 or 并（节点自身 preds 一并合取；
  // 与标量链同口径——有实质谓词时节点 prim 不再补 typeof）
  if (c.members) {
    const disj = or(
      ...c.members.map((m) => instantiateOnTermScoped(m, target, depth, binders)),
    );
    const own = c.preds.map((p) => substPredOn(p, target));
    const base = own.length === 0 ? disj : pAnd(...own, disj);
    // Bug 088：union 自身 `.optional()` ⇒ 整个位可为 undefined
    return c.isOptional ? optionalizePredOn(base, target) : base;
  }

  // fn 形态出现在参数位：Phase 1 只展示不执法 → 恒真
  if (c.fn) {
    const own = c.preds.map((p) => substPredOn(p, target));
    return own.length === 0 ? pTrue : pAnd(...own);
  }

  // ABS-01：依赖式关系（return > x）——比较义务锚在本项上
  if (c.relational) {
    const other = c.relational.term;
    const relPred =
      c.relational.rel === "gt" ? gt(target, other)
      : c.relational.rel === "ge" ? ge(target, other)
      : c.relational.rel === "lt" ? lt(target, other)
      : le(target, other);
    return relPred;
  }

  const preds = c.preds.map((p) => substPredOn(p, target));
  // prim 的类型义务与界**合取**（Bug 333/335）：旧口径是「有 preds 就不补
  // typeof」——「prim + 界」契约（number().gt(0) / string().max(3)）实例化后
  // 只剩界，类型义务整条丢失 ⇒ 类型错配的实参被静默放行（假绿），
  // 且报错时给出误导性 expected（把数字当长度比）。
  if (c.prim) {
    const typePred = ptypeof(target, primToTypeof(c.prim));
    const base = preds.length === 0 ? typePred : pAnd(typePred, ...preds);
    // Bug 088：顶层标量位 `.optional()` ⇒ 该位可为 undefined（可缺省）
    return c.isOptional ? optionalizePredOn(base, target) : base;
  }
  const tail: Pred =
    preds.length === 0 ? pTrue : preds.length === 1 ? preds[0]! : pAnd(...preds);
  // Bug 088：无 prim 的标量位（`lit(null)` 等）`.optional()` ⇒ 同样可为 undefined
  return c.isOptional ? optionalizePredOn(tail, target) : tail;
}

/** 在给定项上实例化约束（shape 字段/union 成员递归用；assertImplies 统一证明通道；lazy 按 depth 预算展开） */
export function instantiateOnTerm(
  c: NudoConstraint,
  t: Term,
  depth: number = LAZY_TEMPLATE_DEPTH,
  binders?: BinderTable,
): Pred {
  return instantiateOnTermScoped(c, t, depth, mergeBinderTables(collectBinders(c), binders));
}

function instantiateOnTermScoped(
  c0: NudoConstraint,
  t: Term,
  depth: number,
  binders: BinderTable,
): Pred {
  // ABS-01：ref 解析为绑定域（含 .at 投影）后实例化在当前值项上
  if (c0.ref) {
    const resolved = resolveRefTarget(c0, binders);
    const selected =
      resolved.optional || c0.isOptional
        ? constraintWithUndefined(resolved.constraint)
        : resolved.constraint;
    return instantiateOnTermScoped(selected, t, depth, binders);
  }
  const c = stripBinder(c0);
  const target = t;
  // lazy（issue #120）：预算内解一层；预算耗尽 → 恒真
  if (c.lazy) {
    if (depth <= 0) return pTrue;
    return instantiateOnTermScoped(derefConstraint(c), target, depth - 1, binders);
  }
  // 同 instantiateConstraintScoped：tuple 固定无洞可表达；rest/holes/brand/eff fail-closed
  if (c.tuple || c.brand || c.eff || c.klass) {
    let base: Pred;
    if (c.tuple) {
      base = tuplePredicateOn(c.tuple, target, depth, binders);
      if (c.preds.length > 0) {
        base = pAnd(...c.preds.map((p) => substPredOn(p, target)), base);
      }
    } else {
      base = pFalse;
    }
    return c.isOptional ? optionalizePredOn(base, target) : base;
  }
  if (c.index && !c.fields) {
    return c.isOptional ? optionalizePredOn({ op: "true" }, target) : { op: "true" };
  }
  // SELF 占位符替换（递归进 app 实参 / or / not 分支——同 instantiateConstraint）
  const subst = (p: Pred): Pred => substPredOn(p, target);
  if (c.fields) {
    const parts: Pred[] = [];
    for (const [key, field] of Object.entries(c.fields)) {
      if (field.optional || field.constraint.isOptional) continue;
      parts.push(
        instantiateOnTermScoped(field.constraint, getTerm(target, key), depth, binders),
      );
    }
    if (parts.length === 0) return { op: "true" };
    return parts.length === 1 ? parts[0]! : pAnd(...parts);
  }
  // union：各成员在该项上实例化后 or 并
  if (c.members) {
    const disj = or(...c.members.map((m) => instantiateOnTermScoped(m, target, depth, binders)));
    const own = c.preds.map(subst);
    return own.length === 0 ? disj : pAnd(...own, disj);
  }
  // fn 形态：Phase 1 只展示不执法 → 恒真
  if (c.fn) {
    const own = c.preds.map(subst);
    return own.length === 0 ? pTrue : pAnd(...own);
  }
  // ABS-01：依赖式关系（return > x）——比较义务锚在本项上
  if (c.relational) {
    const other = c.relational.term;
    return c.relational.rel === "gt" ? gt(target, other)
      : c.relational.rel === "ge" ? ge(target, other)
      : c.relational.rel === "lt" ? lt(target, other)
      : le(target, other);
  }
  const preds = c.preds.map(subst);
  // prim 的类型义务：只在**无其它谓词**时补 typeof（与改前口径一致）。
  // 这里**不能**改成「有 preds 也补 typeof」：
  // - union 成员的实例化走本函数，补了 typeof 会把成员谓词变成 "and"，
  //   执法侧 or 分支的 judgeLiteralPred 遇 "and" 返回 unknown ⇒ 整条 union
  //   约束被跳过 ⇒ 假绿（union(lit(1), lit(2)) 的 f(5) 违例丢失）；
  // - shape 字段的类型义务由执法侧的字段 prim 检查单独兜住，不靠本谓词。
  if (c.prim && c.preds.length === 0) return ptypeof(target, primToTypeof(c.prim));
  return preds.length === 0 ? { op: "true" } : preds.length === 1 ? preds[0]! : pAnd(...preds);
}

/**
 * 固定元组（无 rest / 无 holes）的声音谓词：
 *   length(target) ≥ n ∧ length(target) ≤ n ∧ ⋀ᵢ el_i(get(target, i))
 * rest / holes 无法在 Pred 代数里表达 ⇒ pFalse（fail-closed；不接受任何值，
 * 绝不退化成 pTrue 让契约静默失效）。
 */
function tuplePredicateOn(
  tuple: NonNullable<NudoConstraint["tuple"]>,
  target: Term,
  depth: number,
  binders: BinderTable,
): Pred {
  if (tuple.rest !== undefined || (tuple.holes !== undefined && tuple.holes.length > 0)) {
    return pFalse;
  }
  const n = tuple.elements.length;
  const parts: Pred[] = [
    ge(lenTerm(target), termLit(n)),
    le(lenTerm(target), termLit(n)),
  ];
  for (let i = 0; i < n; i++) {
    parts.push(
      instantiateOnTermScoped(
        tuple.elements[i]!,
        getTerm(target, String(i)),
        depth,
        binders,
      ),
    );
  }
  return pAnd(...parts);
}

// --- 约束 → entry Abs / Pred 降级 --------------------------------------------------
/**
 * 契约 → 函数入口 param Abs（infer/hover 用）。
 * 标量：prim + pred；shape：obj slots 递归；union：成员 joinAbs；
 * fn 形态：一等 fn shape（paramTypes/returnType），供 refine→error / 展示。
 *
 * Bug 088：**顶层标量位**的 `.optional()`（可缺省 / 可为 undefined）在入口 Abs
 * 投影里此前**整条丢失** ⇒ 下游全部按「该位必填且非 undefined」执法：
 *   - L1 调用点前置条件 ⇒ 契约**明确允许**的 `undefined` 实参被判违约（假红）；
 *   - L1 返回后置条件 ⇒ 同款假红；
 *   - check 签名面渲染 `f(x: number)` ⇒ 与 .d.ts 的 `f(x?: number)` 矛盾。
 *
 * 修法：可选位的入口 Abs 带 **undefined 臂**（与 `union(lit(undefined), <base>)`
 * 这条等价写法**同构**——该写法实测正常 ⇒ 两种写法结论一致）。
 *
 * ⚠ **只作用于顶层位**：对象**字段位**的 `.optional()` 语义是「键可缺席」，
 * 由槽位的 `optional` 标记承载（`constraintOnTermAbs` 不加 undefined 臂）——
 * 否则字段槽渲染从 `{ a?: number }` 变成 `{ a?: number | undefined }`
 * （与 dts 面的 `k?: T` 约定冲突）。
 */
export function constraintToEntryAbs(
  c: NudoConstraint,
  paramName: string,
  depth: number = LAZY_TEMPLATE_DEPTH,
  binders?: BinderTable,
): Abs {
  const own = collectBinders(c);
  const withKlass = c.klass ? klassThisBinders(c.klass) : undefined;
  return constraintToEntryAbsOn(
    c,
    termVar(paramName),
    depth,
    mergeBinderTables(mergeBinderTables(own, binders), withKlass),
  );
}

function constraintToEntryAbsOn(
  c0: NudoConstraint,
  t: Term,
  depth: number,
  binders: BinderTable,
): Abs {
  if (isReadonlyFlag(c0) && c0.element === undefined && c0.tuple === undefined) {
    throw new Error(
      "nudo: .readonly() is only supported on shape fields, array() and tuple() constraints (other positional constraints cannot carry readonly)",
    );
  }
  // ABS-01：ref 复用同树 bind 的域，锚在 binder 的稳定项上（跨槽归一：
  // 形参位 / 返回位的同一 binder 共享同一 term ⇒ dts 泛型投影可统一）
  if (c0.ref) {
    const resolved = resolveRefTarget(c0, binders);
    const bt = termAtPath(binderTerm(resolved.rootName), resolved.path);
    if (depth <= 0) return abs({ k: "any" }, bt, undefined, "path");
    const selected = resolved.optional
      ? constraintWithUndefined(resolved.constraint)
      : resolved.constraint;
    const inner = constraintToEntryAbsOn(selected, bt, depth - 1, binders);
    return c0.isOptional ? joinAbs(inner, undefinedArmAbs(t)) : inner;
  }
  const c = stripBinder(c0);
  // binder：本槽位的项重锚到 binder 的稳定项（同一别名跨槽共享域）
  const at = c0.binder !== undefined ? binderTerm(c0.binder) : t;
  if (c.fields || c.index) {
    // 槽表无原型：__proto__ 键不落原型 setter
    const slots: Record<string, { value: Abs; optional?: boolean; readonly?: boolean }> =
      Object.create(null);
    for (const [key, field] of Object.entries(c.fields ?? {})) {
      // lazy 字段预算耗尽 → 缺席槽（整键不发；不伪造 undefined 值槽）——
      // 与手写有限层模板同语义：缺席键读出 undefined，守卫递归干净剪枝
      if (field.constraint.lazy && depth <= 0) continue;
      const fieldTerm = getTerm(at, key);
      slots[key] = {
        value: constraintOnTermAbs(field.constraint, fieldTerm, depth, binders),
        ...(field.optional || field.constraint.isOptional
          ? { optional: true }
          : {}),
        ...(field.readonly === true ? { readonly: true } : {}),
      };
    }
    const index = c.index
      ? {
          key: constraintOnTermAbs(c.index.key, getTerm(at, "key"), depth, binders),
          value: constraintOnTermAbs(c.index.value, getTerm(at, "value"), depth, binders),
        }
      : undefined;
    const objAbs = abs(
      { k: "obj", slots, ...(index !== undefined ? { index } : {}) },
      at,
      undefined,
      "path",
    );
    return c.isOptional ? joinAbs(objAbs, undefinedArmAbs(t)) : objAbs;
  }
  // lazy（issue #120）：预算内解一层 ⇒ 内层的可选位语义随之而来
  if (c.lazy) {
    if (depth <= 0) return abs({ k: "any" }, at, undefined, "path");
    const inner = constraintToEntryAbsOn(derefConstraint(c), at, depth - 1, binders);
    return c.isOptional ? joinAbs(inner, undefinedArmAbs(t)) : inner;
  }
  const base = constraintOnTermAbs(c, at, depth, binders);
  return c.isOptional ? joinAbs(base, undefinedArmAbs(t)) : base;
}

/**
 * undefined 臂的 Abs（`lit(undefined)` 的入口 Abs 形态）：
 * unknown 形状 + term = 字面量 undefined + pred 锚在参数项上
 * （与 `constraintOnTermAbs(litC(undefined))` 同款 ⇒ 渲染面显示 "undefined"）。
 */
function undefinedArmAbs(t: Term): Abs {
  return abs({ k: "unknown" }, termLit(undefined), eq(t, termLit(undefined)), "path");
}

/**
 * 全员同 prim 字面量 union → prim + or(eq(self, v)…)。
 * 绕开 joinValues 对同 prim 双字面量的急切塌缩（裸 prim、丢 term/pred），
 * 否则 union(lit(5),lit(7)) 与 union(lit(5),lit(7),lit(-1)) 的 entry Abs
 * 不可区分——drift / leq 漏报。非该形态 → undefined。
 */
function samePrimLiteralUnionAbs(
  members: NudoConstraint[],
  t: Term,
): Abs | undefined {
  if (members.length === 0) return undefined;
  const values: Array<number | string | boolean> = [];
  let prim: PrimName | undefined;
  for (const m of members) {
    const mk = memberLitValue(m);
    // 非字面量 / lit(undefined)（无 prim）：不走同 prim 字面量集快路径
    if (!mk.ok) return undefined;
    const v = mk.v;
    if (v === undefined || v === null) return undefined;
    const mp = m.prim ?? (typeof v === "number" ? "number" : typeof v === "string" ? "string" : "boolean");
    if (prim === undefined) prim = mp;
    else if (prim !== mp) return undefined;
    values.push(v as number | string | boolean);
  }
  if (prim === undefined) return undefined;
  // 去重（union(lit(1), lit(1)) ≡ lit(1)）
  const uniq: Array<number | string | boolean> = [];
  for (const v of values) {
    if (!uniq.some((u) => Object.is(u, v))) uniq.push(v);
  }
  const disj = or(
    ...uniq.map((v) => eq(t, termLit(v))),
  );
  return abs({ k: "prim", type: prim }, t, disj, "path");
}

/**
 * int 标志 → 整性 pred（Bug 342）。
 *
 * 编码口径 = 投影层解码器 `projection.ts` 的 `isIntZeroModOne`：
 * `eq(self % 1, 0)`（app 项 fn = "%"）。解码器**早于**本编码存在，生产路径上
 * 一直命中不了——整性在 Abs 面上没有任何承载位。
 *
 * ⚠ **单一编码源**：返回后置通道（`postcondition.ts` 的 `assertScalar`）也
 * 需要同一份整性编码（Bug 002：`.int()` 是**数据标志**，不带 pred ⇒ 返回
 * 义务在非字面量返回值上被整条蒸发 ⇒ 假绿）⇒ 本函数导出给同包消费
 * （**不进公共 barrel** ⇒ 公共 API 面不变）。
 */
export function intPredOnTerm(t: Term): Pred {
  return eq(termApp("%", [t, termLit(1)]), termLit(0));
}

/** 两个 pred 合取（缺省侧不算约束）；两侧都在 → and */
function andPreds(a: Pred | undefined, b: Pred | undefined): Pred | undefined {
  if (!a) return b;
  if (!b) return a;
  return pAnd(a, b);
}

/** Strip the redundant `typeof v = <prim>` predicate that lowering anchors on
 * each primitive node when a shape already states the same primitive type.
 * Free-var anchors make `leqAbs` unable to dispatch contract-lowered overload
 * arms; the shape alone is the same domain evidence. Explicit constraints stay. */
export function stripRedundantPrimTypePred(a: Abs): Abs {
  const shape = a.shape;
  let nextShape: Abs["shape"] = shape;
  if (shape.k === "obj") {
    const slots: typeof shape.slots = Object.create(null);
    for (const [k, slot] of Object.entries(shape.slots)) {
      slots[k] = { ...slot, value: stripRedundantPrimTypePred(slot.value) };
    }
    nextShape = {
      ...shape,
      slots,
      ...(shape.index
        ? {
            index: {
              ...shape.index,
              key: stripRedundantPrimTypePred(shape.index.key),
              value: stripRedundantPrimTypePred(shape.index.value),
            },
          }
        : {}),
    };
  } else if (shape.k === "arr") {
    nextShape = { ...shape, element: stripRedundantPrimTypePred(shape.element) };
  } else if (shape.k === "tuple") {
    nextShape = {
      ...shape,
      elements: shape.elements.map(stripRedundantPrimTypePred),
      ...(shape.rest !== undefined ? { rest: stripRedundantPrimTypePred(shape.rest) } : {}),
    };
  } else if (shape.k === "brand") {
    nextShape = { ...shape, shape: stripRedundantPrimTypePred(shape.shape) };
  } else if (shape.k === "eff") {
    nextShape = { ...shape, inner: stripRedundantPrimTypePred(shape.inner) };
  } else if (shape.k === "sum") {
    nextShape = { ...shape, members: shape.members.map(stripRedundantPrimTypePred) };
  }
  let nextPred = a.pred;
  if (shape.k === "prim" && nextPred !== undefined) {
    const typeName = primToTypeof(shape.type);
    const strip = (p: Pred): Pred | undefined => {
      if (p.op === "typeof" && p.type === typeName) return undefined;
      if (p.op === "and") {
        const kept = p.args
          .map(strip)
          .filter((x): x is Pred => x !== undefined);
        if (kept.length === 0) return undefined;
        if (kept.length === 1) return kept[0]!;
        return { ...p, args: kept };
      }
      return p;
    };
    nextPred = strip(nextPred);
  }
  // Lowering anchors positional constraints on synthetic term vars (`x0`,
  // `ret`, `x[]`, ...). Keep real contract binders (`bind:*`) and generic α
  // names intact, but drop synthetic anchors so Leq/alpha substitution do not
  // mistake them for type variables during overload dispatch.
  let nextTerm = a.term;
  if (
    nextTerm?.op === "var" &&
    /^(?:x\d+|x\[\d*\]|x|ret|key|value)$/.test(nextTerm.id)
  ) {
    nextTerm = undefined;
  }
  if (
    nextShape === shape &&
    nextPred === a.pred &&
    nextTerm === a.term
  ) {
    return a;
  }
  const out = abs(nextShape, nextTerm, nextPred, a.conf);
  if (a.facets !== undefined) out.facets = cloneAbsFacets(a.facets);
  return out;
}

/** Lower fn()/constructor constraints into a single fn Abs shape. */
function lowerFnConstraintAbs(
  fn: NudoFnConstraint,
  t: Term,
  depth: number,
  binders: BinderTable,
  opts: { returnOverride?: Abs; ctorName?: string } = {},
): Abs {
  const paramNames = Object.keys(fn.params);
  const paramTypes = paramNames.map((p, i) =>
    stripRedundantPrimTypePred(
      constraintOnTermAbs(fn.params[p]!, termVar(`x${i}`), depth, binders),
    ),
  );
  const returnType =
    opts.returnOverride ??
    (fn.returns !== undefined
      ? stripRedundantPrimTypePred(
          constraintOnTermAbs(fn.returns, termVar("ret"), depth, binders),
        )
      : unknown);
  const optionalFlags = paramNames.map(
    (p) => p.startsWith("...") || fn.params[p]!.isOptional === true,
  );
  const shape: {
    k: "fn";
    params: string[];
    name?: string;
    paramTypes: Abs[];
    returnType: Abs;
    optionalParams?: boolean[];
    overloads?: Array<{ paramTypes: Abs[]; returnType: Abs }>;
    ctor?: boolean;
  } = {
    k: "fn",
    params: paramNames,
    paramTypes,
    returnType,
  };
  if (opts.ctorName !== undefined) {
    shape.name = opts.ctorName;
    shape.ctor = true;
  }
  if (optionalFlags.some(Boolean)) shape.optionalParams = optionalFlags;
  if (fn.overloads !== undefined && fn.overloads.length > 0) {
    shape.overloads = fn.overloads.map((arm) => {
      const armNames = Object.keys(arm.params);
      const armParamTypes = armNames.map((p, i) =>
        stripRedundantPrimTypePred(
          constraintOnTermAbs(arm.params[p]!, termVar(`x${i}`), depth, binders),
        ),
      );
      const armReturnType =
        arm.returns !== undefined
          ? stripRedundantPrimTypePred(
              constraintOnTermAbs(arm.returns, termVar("ret"), depth, binders),
            )
          : unknown;
      return { paramTypes: armParamTypes, returnType: armReturnType };
    });
  }
  return abs(shape, t, undefined, "path");
}

/**
 * Lower a `klass` contract to a class-value Abs: brand(name, statics, ctor:true)
 * with the additive `ctorSig` facet (constructor fn Abs whose returnType is the
 * instance brand). Instance methods resolve implicit `This` to the instance brand.
 */
function lowerKlassConstraintAbs(
  k: NudoKlassConstraint,
  t: Term,
  depth: number,
  binders: BinderTable,
): Abs {
  const scoped = new Map<string, NudoConstraint>(binders);
  if (!scoped.has("This")) scoped.set("This", klassInstanceBrandConstraint(k));
  const instanceTerm = termVar("bind:This");
  const instanceShapeAbs = constraintOnTermAbs(
    klassEffectiveInstanceConstraint(k),
    instanceTerm,
    depth,
    scoped,
  );
  const instanceBrandAbs = abs(
    { k: "brand", name: k.name, shape: instanceShapeAbs },
    instanceTerm,
    undefined,
    "path",
  );
  const staticFields: Record<string, NudoField> = Object.create(null);
  for (const [name, constraint] of Object.entries(klassEffectiveStatics(k))) {
    staticFields[name] = { constraint };
  }
  const staticsConstraint: NudoConstraint = {
    __nudoConstraint: true,
    preds: [],
    fields: staticFields,
  };
  const staticsAbs = constraintOnTermAbs(staticsConstraint, t, depth, binders);
  const ctorSig = lowerFnConstraintAbs(k.ctor, termVar("bind:new"), depth, scoped, {
    returnOverride: instanceBrandAbs,
    ctorName: k.name,
  });
  const out = abs(
    { k: "brand", name: k.name, shape: staticsAbs, ctor: true },
    t,
    undefined,
    "path",
  );
  out.facets = { callable: false, ctorSig };
  return out;
}

function constraintOnTermAbs(
  c0: NudoConstraint,
  t: Term,
  depth: number,
  binders: BinderTable,
): Abs {
  if (isReadonlyFlag(c0) && c0.element === undefined && c0.tuple === undefined) {
    throw new Error(
      "nudo: .readonly() is only supported on shape fields, array() and tuple() constraints (other positional constraints cannot carry readonly)",
    );
  }
  // ABS-01：ref 复用同树 bind 的域（锚在 binder 稳定项上）
  if (c0.ref) {
    const resolved = resolveRefTarget(c0, binders);
    const bt = termAtPath(binderTerm(resolved.rootName), resolved.path);
    if (depth <= 0) return abs({ k: "any" }, bt, undefined, "path");
    const selected = resolved.optional
      ? constraintWithUndefined(resolved.constraint)
      : resolved.constraint;
    return constraintOnTermAbs(selected, bt, depth - 1, binders);
  }
  const c = stripBinder(c0);
  const at = c0.binder !== undefined ? binderTerm(c0.binder) : t;
  // lazy（issue #120）：预算内解一层递归；值位预算耗尽 → any
  // （参数项保留，conf=path——守卫可继续收窄）
  if (c.lazy) {
    if (depth <= 0) return abs({ k: "any" }, at, undefined, "path");
    return constraintOnTermAbs(derefConstraint(c), at, depth - 1, binders);
  }
  if (c.klass) {
    return lowerKlassConstraintAbs(c.klass, at, depth, binders);
  }
  // P1 形状映射：tuple / brand / eff 直接投影到 Abs 唯一形状本体，
  // 保留 term（外锚 at）与 conf="path"；可选位由 constraintToEntryAbs 的
  // undefined 臂统一承载（与既有标量/结构约定一致）。
  if (c.tuple) {
    const elements = c.tuple.elements.map((el, i) =>
      constraintOnTermAbs(el, termVar(`x[${i}]`), depth, binders),
    );
    const rest = c.tuple.rest
      ? constraintOnTermAbs(c.tuple.rest, termVar("x[]"), depth, binders)
      : undefined;
    return abs(
      {
        k: "tuple",
        elements,
        ...(rest !== undefined ? { rest } : {}),
        ...(c.tuple.holes !== undefined ? { holes: [...c.tuple.holes] } : {}),
        ...(isReadonlyFlag(c0) ? { readonly: true as const } : {}),
      },
      at,
      undefined,
      "path",
    );
  }
  if (c.brand) {
    const inner = constraintOnTermAbs(c.brand.shape, at, depth, binders);
    return abs({ k: "brand", name: c.brand.name, shape: inner }, at, undefined, "path");
  }
  if (c.eff) {
    const inner = constraintOnTermAbs(c.eff.inner, termVar("x"), depth, binders);
    return abs({ k: "eff", eff: c.eff.kind, inner }, at, undefined, "path");
  }
  if (c.fields || c.index) {
    // 槽表无原型：__proto__ 键不落原型 setter
    const slots: Record<string, { value: Abs; optional?: boolean; readonly?: boolean }> =
      Object.create(null);
    for (const [key, field] of Object.entries(c.fields ?? {})) {
      // lazy 字段预算耗尽 → 缺席槽（同 constraintToEntryAbs）
      if (field.constraint.lazy && depth <= 0) continue;
      slots[key] = {
        value: constraintOnTermAbs(field.constraint, getTerm(at, key), depth, binders),
        ...(field.optional || field.constraint.isOptional
          ? { optional: true }
          : {}),
        ...(field.readonly === true ? { readonly: true } : {}),
      };
    }
    const index = c.index
      ? {
          key: constraintOnTermAbs(c.index.key, getTerm(at, "key"), depth, binders),
          value: constraintOnTermAbs(c.index.value, getTerm(at, "value"), depth, binders),
        }
      : undefined;
    return abs(
      { k: "obj", slots, ...(index !== undefined ? { index } : {}) },
      at,
      undefined,
      "path",
    );
  }
  // union：成员析取
  if (c.members) {
    // 全员同 prim 字面量 → or(eq…) 保留字面量域（见 samePrimLiteralUnionAbs）
    const litUnion = samePrimLiteralUnionAbs(c.members, at);
    if (litUnion) return litUnion;
    // 混合形态（界 / 跨 prim / shape…）：成员**析取**必须保留。
    // BUG-075：此前 reduce(joinAbs) 对两个 obj 做 joinObjects ⇒ 逐槽取并
    // （`{k:"n"|"s", v:number|string}` 的积），析取相关性在入口 Abs 就丢了
    // ⇒ dts / guard / zod / standard 四份产物接受 check 判红的交叉值。
    // joinValues 对 obj 成员保留 sum；同 prim 无 pred 成员仍收成 bare prim
    // （与下方锚定分支的口径一致）。
    const joined = c.members
      .map((m) => constraintOnTermAbs(m, at, depth, binders))
      .reduce((a, b) => joinValues(a, b));
    // 同 prim 非字面量成员经 joinValues 塌缩丢 term/pred——重锚定参数项并补
    // typeof，与裸 prim 链（number()/string()）的 entry Abs 同构（drift 双向
    // leq 的锚定对称性）
    if (
      joined.shape.k === "prim" &&
      joined.pred === undefined &&
      c.members.every((m) => m.prim === (joined.shape as { type: unknown }).type)
    ) {
      const type = (joined.shape as { type: PrimName }).type;
      return abs({ k: "prim", type }, at, ptypeof(at, primToTypeof(type)), "path");
    }
    return joined;
  }
  // fn 形态 → 一等 fn shape（paramTypes/returnType 进外延槽）。
  // refine→error 可测路径依赖 shape.k === "fn"（generalize 归入 fnRels[source=refine]）。
  // 不 attachFnImpl（提升/refine 产物禁止挂 relation；apply 走 shape-only 路径）。
  if (c.fn) {
    const paramNames = Object.keys(c.fn.params);
    const paramTypes = paramNames.map((p, i) =>
      stripRedundantPrimTypePred(
        constraintOnTermAbs(c.fn!.params[p]!, termVar(`x${i}`), depth, binders),
      ),
    );
    const returnType = c.fn.returns
      ? stripRedundantPrimTypePred(
          constraintOnTermAbs(c.fn.returns, termVar("ret"), depth, binders),
        )
      : unknown;
    const optionalFlags = paramNames.map(
      (p) => p.startsWith("...") || c.fn!.params[p]!.isOptional === true,
    );
    const shape: {
      k: "fn";
      params: string[];
      paramTypes: Abs[];
      returnType: Abs;
      optionalParams?: boolean[];
      overloads?: Array<{ paramTypes: Abs[]; returnType: Abs }>;
    } = {
      k: "fn",
      params: paramNames,
      paramTypes,
      returnType,
    };
    if (optionalFlags.some(Boolean)) shape.optionalParams = optionalFlags;
    if (c.fn.overloads !== undefined && c.fn.overloads.length > 0) {
      shape.overloads = c.fn.overloads.map((arm) => {
        const armNames = Object.keys(arm.params);
        const armParamTypes = armNames.map((p, i) =>
          stripRedundantPrimTypePred(
            constraintOnTermAbs(arm.params[p]!, termVar(`x${i}`), depth, binders),
          ),
        );
        const armReturnType =
          arm.returns !== undefined
            ? stripRedundantPrimTypePred(
                constraintOnTermAbs(arm.returns, termVar("ret"), depth, binders),
              )
            : unknown;
        return { paramTypes: armParamTypes, returnType: armReturnType };
      });
    }
    return abs(shape, at, undefined, "path");
  }
  // array(item) → arr(element)；元素项独立，不继承外层 term
  if (c.element) {
    const elem = constraintOnTermAbs(c.element, termVar("x[]"), depth, binders);
    // 数组**自身**的长度界（`array(number()).min(3)` → ge(length(self), 3)）
    // 不能随元素投影一起蒸发（Bug 922）：pred 槽承载它（与 prim 分支同款）
    // ⇒ 契约面 / 产物面看得见这条界，执法面也能按数组长度判。
    const arrPred = instantiateOnTerm(c, at, depth, binders);
    return abs(
      { k: "arr", element: elem, ...(isReadonlyFlag(c0) ? { readonly: true as const } : {}) },
      at,
      arrPred.op === "true" ? undefined : arrPred,
      "path",
    );
  }
  const pred = instantiateOnTerm(c, at, depth, binders);
  // int 标志 → 整性 pred（Bug 342）。`.int()` 是**数据标志**，不产 pred ⇒
  // 约束 → Abs 投影把整性整条蒸发 ⇒ zod / standard 产物面静默放行 3.5，
  // 而门禁（读约束）仍判红 ⇒ 两道门对同一事实给出相反裁决。编码口径与投影层
  // 解码器 `projection.ts` 的 isIntZeroModOne 一致：eq(self % 1, 0)。
  //
  // Bug 1113：**只在数值域上**生成整性 pred —— 域面（domain-membership.ts）本就
  // 只在 `prim === "number"` 时执法 int；这里若对任何 int 位都生成 `x % 1 === 0`
  // ⇒ 非数值约束上出现「域面接受 / Abs 面带整数谓词」的双裁决。`.int()` 已在
  // builder 侧拒绝非数值链（构造期即报错），此处再按域口径收口 ⇒ 两面一致。
  const intPred = isIntFlag(c) && c.prim === "number" ? intPredOnTerm(at) : undefined;
  const predOut = andPreds(pred.op === "true" ? undefined : pred, intPred);
  if (c.prim) {
    return abs({ k: "prim", type: c.prim }, at, predOut, "path");
  }
  // lit(null) / lit(undefined)：无 prim 域（prim 缺失 + eq(self, null/undefined)）
  // ——与对象 union 的 nullish 成员同款编码（Bug 24）：shape unknown +
  // term lit(null/undefined)，formatShape 渲染 "null"/"undefined"，
  // $removeNull/$removeNullish/$narrowTypeOf/strictEq 按 term 识别剪枝。
  // 不落 number 回退（typeof null ≠ "number"，undefined 更不是；否则
  // leq/契约把 undefined 误报成 number）。
  const allEqNullish =
    c.preds.length > 0 &&
    c.preds.every(
      (p) =>
        p.op === "eq" &&
        ((p.b.op === "lit" && (p.b.value === null || p.b.value === undefined)) ||
          (p.a.op === "lit" && (p.a.value === null || p.a.value === undefined))),
    );
  if (allEqNullish) {
    let nullish: null | undefined = null;
    for (const p of c.preds) {
      if (p.op !== "eq") continue;
      if (p.b.op === "lit" && (p.b.value === null || p.b.value === undefined)) {
        nullish = p.b.value as null | undefined;
        break;
      }
      if (p.a.op === "lit" && (p.a.value === null || p.a.value === undefined)) {
        nullish = p.a.value as null | undefined;
        break;
      }
    }
    // term 即字面量本身（值域完全确定，渲染面靠它把「null」与「真 unknown」
    // 区分开）；pred 锚定参数项 t（eq(t, null)）——**不再丢弃**（Bug 965）：
    // 整条约束随 pred 槽一起蒸发 ⇒ 形参退化成 unknown、调用点前置条件不再
    // 执法（假绿），而 dts / zod / standard 三个面各说各话。
    return abs({ k: "unknown" }, termLit(nullish), predOut, "path");
  }
  // ABS-01：依赖式关系约束（rel(">", "x")）——值域是数值，义务是比较；
  // 入口 Abs 按 number 域投影（证明通道读 pred）。
  if (c.relational) {
    return abs({ k: "prim", type: "number" }, at, predOut, "path");
  }
  // 有界但无 prim：按 number 处理（number().gt(0) 已带 prim）
  if (c.preds.length > 0) {
    return abs({ k: "prim", type: "number" }, at, predOut, "path");
  }
  return abs({ k: "any" }, at, undefined, "path");
}

/**
 * fn 约束 → 逐参约束表（contract 推导 / 入口签名消费）。
 * 非 fn() 形态 throw——调用方应先判 c.fn。
 */
export function fnConstraintToEntryReqs(
  c: NudoConstraint,
): Array<{ param: string; constraint: NudoConstraint }> {
  if (!c.fn) throw new Error("nudo fnConstraintToEntryReqs(): constraint is not in fn() form");
  return Object.entries(c.fn.params).map(([param, constraint]) => ({
    param,
    constraint,
  }));
}

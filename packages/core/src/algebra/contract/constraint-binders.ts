/**
 * algebra/contract/constraint-binders.ts — binder 分析、引用解析与 ref 链（instantiate 前的读侧）。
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

import { v as termVar, type Term } from "../term.ts";
import type { NudoConstraint } from "./constraint-core.ts";
import { getTerm, toPlainConstraint, litC } from "./constraint-core.ts";
import {
  isBarePrimKey, finiteRecordKeysOf, union, derefConstraint, clearOptionalMarker,
  sameNudoConstraint,
} from "./constraint-builders.ts";
import { klassInstanceBrandConstraint, klassThisBinders } from "./constraint-klass.ts";

// --- 空值可接受性 --------------------------------------------------------------------
/**
 * 契约域是否包含 nullish（null / undefined）。
 * union 任一成员含 nullish 即含；lit(null)/lit(undefined) 的 eq 谓词识别。
 * lazy 包装先 deref；环经 seen（thunk 身份）终止——nullish 只出现在
 * 有限位置，DFS-with-seen 判定可靠，无需层数预算。
 */
export function constraintAdmitsNullish(
  c: NudoConstraint,
  seen?: Set<object>,
): boolean {
  // lazy 包装必须在 any()-形判定之前 deref：lazy 包装自身无 prim/preds/结构，
  // 会被误判成 any()（接受一切）——对 lazy(() => shape(...)) 是假阳性。
  if (c.lazy) {
    const s = seen ?? new Set<object>();
    if (s.has(c.lazy)) return false;
    s.add(c.lazy);
    return constraintAdmitsNullish(derefConstraint(c), s);
  }
  // Bug 088：`.optional()` 位**可为 undefined**（可缺省）⇒ 契约域含 nullish。
  // 此前整条丢失 ⇒ 返回位把 `return undefined`（契约**明确允许**）判成违约
  // （假红），且修复建议把用户引向 `nullable(number().optional())` 绕过
  // ——因为引擎**没读懂** `.optional()`。
  if (c.isOptional) return true;
  // ABS-01：ref 的域 = 绑定约束（含 .at 路径投影）的域
  if (c.ref) {
    try {
      const resolved = resolveRefTarget(c, collectBinders(c));
      if (resolved.optional) return true;
      return constraintAdmitsNullish(resolved.constraint, seen);
    } catch {
      return false;
    }
  }
  if (c.binder !== undefined) {
    const { binder: _b, ...rest } = c;
    return constraintAdmitsNullish(rest as NudoConstraint, seen);
  }
  if (c.members)
    return c.members.some((m) => constraintAdmitsNullish(m, seen));
  // any()（无 prim、无 preds、无 shape、无关系义务）接受一切含 nullish
  if (
    !c.prim &&
    c.preds.length === 0 &&
    !c.fields &&
    !c.index &&
    !c.element &&
    !c.fn &&
    !c.tuple &&
    !c.brand &&
    !c.eff &&
    !c.klass &&
    !c.relational
  )
    return true;
  // eq(self, null) / eq(self, undefined) 谓词
  for (const p of c.preds) {
    for (const flat of p.op === "and" ? p.args : [p]) {
      if (flat.op !== "eq") continue;
      for (const side of [flat.a, flat.b] as const) {
        if (side.op === "lit" && (side.value === null || side.value === undefined)) return true;
      }
    }
  }
  return false;
}

// --- binder 表与谓词包装 -------------------------------------------------------------
/** 契约内 binder 表（ABS-01）：名字 → 绑定的约束（作用域 = 单条约束树） */
export type BinderTable = ReadonlyMap<string, NudoConstraint>;

/** binder 槽位 term（跨槽统一的稳定身份：dts 泛型投影据此归一） */
export function binderTerm(name: string): Term {
  return termVar(`bind:${name}`);
}

/** 给约束补上 undefined 臂（用于可选字段投影 / ref.at 可选槽）。 */
export function constraintWithUndefined(c: NudoConstraint): NudoConstraint {
  const base = clearOptionalMarker(c);
  return toPlainConstraint(union(base, litC(undefined)));
}

// --- ref 解析与 binder 分析 ---------------------------------------------------------
/** 路径投影后的项：get(get(bind:a, "x"), "y") */
export function termAtPath(base: Term, path: readonly string[]): Term {
  let out = base;
  for (const seg of path) out = getTerm(out, seg);
  return out;
}

type ResolvedRefTarget = {
  rootName: string;
  path: string[];
  constraint: NudoConstraint;
  optional: boolean;
};

/**
 * 解析 ref（可带 `.at()` 路径链）：沿 binder 定义链找到最终约束，并按路径
 * 投影字段；未绑定 / 环 / 缺字段全部显式 throw（fail-closed）。
 */
export function resolveRefTarget(
  c: NudoConstraint,
  binders: BinderTable,
  depth: number = 8,
  seen: Set<string> = new Set(),
): ResolvedRefTarget {
  const ref = c.ref;
  if (!ref) {
    throw new Error("nudo ref(): resolveRefTarget requires a ref constraint");
  }
  if (depth <= 0) {
    throw new Error(
      `nudo ref(${JSON.stringify(ref.name)}): ref chain too deep (cycle in binder definitions?)`,
    );
  }
  if (seen.has(ref.name)) {
    throw new Error(
      `nudo ref(${JSON.stringify(ref.name)}): ref chain too deep (cycle in binder definitions?)`,
    );
  }
  const boundRaw = binders.get(ref.name);
  if (!boundRaw) {
    throw new Error(
      `nudo ref(${JSON.stringify(ref.name)}): no bind(...) with this name in the same constraint tree`,
    );
  }
  seen.add(ref.name);
  const bound = stripBinder(boundRaw);
  let base: ResolvedRefTarget;
  if (bound.ref) {
    base = resolveRefTarget(bound, binders, depth - 1, seen);
  } else {
    base = {
      rootName: ref.name,
      path: [],
      constraint: bound,
      optional: false,
    };
  }
  let constraint = base.constraint;
  const path = [...base.path];
  let optional = base.optional;
  for (const seg of ref.path ?? []) {
    // 沿 brand 内层形状投影字段（实例 brand(name, shape(...)).at("field")）。
    let owner = constraint;
    for (let guard = 0; owner.brand && guard < 8; guard++) {
      owner = stripBinder(owner.brand.shape);
    }
    let found: NudoConstraint | undefined;
    let foundOptional = false;
    if (owner.fields && Object.hasOwn(owner.fields, seg)) {
      const field = owner.fields[seg]!;
      found = stripBinder(field.constraint);
      foundOptional = field.optional === true || field.constraint.isOptional === true;
    } else if (owner.index) {
      const key = stripBinder(owner.index.key);
      const bareString = isBarePrimKey(key, "string");
      let finiteHit = false;
      if (!bareString) {
        try {
          finiteHit = finiteRecordKeysOf(key)?.includes(seg) === true;
        } catch {
          finiteHit = false;
        }
      }
      if (bareString || finiteHit) {
        found = stripBinder(owner.index.value);
        foundOptional = owner.index.value.isOptional === true;
      }
    }
    if (found === undefined) {
      throw new Error(
        `nudo ref(${JSON.stringify(ref.name)}).at(${JSON.stringify(seg)}): the binder constraint has no field '${seg}'`,
      );
    }
    if (foundOptional) optional = true;
    constraint = found;
    path.push(seg);
  }
  seen.delete(ref.name);
  return { rootName: base.rootName, path, constraint, optional };
}

/** 递归收集约束子树中声明的 binder 名（union 分支覆盖检查用）。 */
function declaredBinderNames(
  c: NudoConstraint,
  seen: Set<object> = new Set(),
): Set<string> {
  const out = new Set<string>();
  const walk = (x: NudoConstraint): void => {
    if (x.lazy) {
      if (seen.has(x.lazy)) return;
      seen.add(x.lazy);
      walk(derefConstraint(x));
      return;
    }
    if (x.binder !== undefined) out.add(x.binder);
    for (const f of Object.values(x.fields ?? {})) walk(f.constraint);
    if (x.index) {
      walk(x.index.key);
      walk(x.index.value);
    }
    if (x.element) walk(x.element);
    if (x.tuple) {
      for (const el of x.tuple.elements) walk(el);
      if (x.tuple.rest) walk(x.tuple.rest);
    }
    if (x.brand) walk(x.brand.shape);
    if (x.eff) walk(x.eff.inner);
    if (x.klass) {
      walk(x.klass.instance);
      for (const p of Object.values(x.klass.ctor.params)) walk(p);
      if (x.klass.ctor.returns) walk(x.klass.ctor.returns);
      if (x.klass.ctor.throws) walk(x.klass.ctor.throws);
      for (const s of Object.values(x.klass.statics ?? {})) walk(s);
      if (x.klass.extends !== undefined) {
        walk({ __nudoConstraint: true, preds: [], klass: x.klass.extends });
      }
    }
    for (const m of x.members ?? []) walk(m);
    if (x.fn) {
      for (const p of Object.values(x.fn.params)) walk(p);
      if (x.fn.returns) walk(x.fn.returns);
      if (x.fn.throws) walk(x.fn.throws);
      for (const arm of x.fn.overloads ?? []) {
        for (const p of Object.values(arm.params)) walk(p);
        if (arm.returns) walk(arm.returns);
        if (arm.throws) walk(arm.throws);
      }
    }
  };
  walk(c);
  return out;
}

/**
 * 约束树 binder 完整性分析（加载期诊断用）：
 * - 重复 bind 同名但结构不同 → 显式冲突；
 * - union 分支部分声明 binder → 显式分支歧义；
 * - 未绑定 ref / 缺字段 ref / 环 → 收集为 unbound / issues。
 */
export function analyzeConstraintBinders(
  c: NudoConstraint,
  extra?: BinderTable,
): { binders: Map<string, NudoConstraint>; unbound: string[]; issues: string[] } {
  const decls: Array<{ name: string; constraint: NudoConstraint }> = [];
  const refNodes: NudoConstraint[] = [];
  const issues: string[] = [];
  const issueSet = new Set<string>();
  const seenLazy = new Set<object>();
  const addIssue = (msg: string): void => {
    if (!issueSet.has(msg)) {
      issueSet.add(msg);
      issues.push(msg);
    }
  };
  const walk = (x: NudoConstraint): void => {
    if (x.lazy) {
      if (seenLazy.has(x.lazy)) return;
      seenLazy.add(x.lazy);
      walk(derefConstraint(x));
      return;
    }
    if (x.binder !== undefined) {
      decls.push({ name: x.binder, constraint: stripBinder(x) });
    }
    if (x.ref) refNodes.push(x);
    if (x.members && x.members.length > 0) {
      const branchNames = x.members.map((m) => declaredBinderNames(m));
      const allNames = new Set<string>();
      for (const names of branchNames) for (const n of names) allNames.add(n);
      for (const name of allNames) {
        if (branchNames.some((names) => !names.has(name))) {
          addIssue(
            `ambiguous binder ${JSON.stringify(name)}: union branches must all declare the same bind() name`,
          );
        }
      }
    }
    for (const f of Object.values(x.fields ?? {})) walk(f.constraint);
    if (x.index) {
      walk(x.index.key);
      walk(x.index.value);
    }
    if (x.element) walk(x.element);
    if (x.tuple) {
      for (const el of x.tuple.elements) walk(el);
      if (x.tuple.rest) walk(x.tuple.rest);
    }
    if (x.brand) walk(x.brand.shape);
    if (x.eff) walk(x.eff.inner);
    if (x.klass) {
      walk(x.klass.instance);
      for (const p of Object.values(x.klass.ctor.params)) walk(p);
      if (x.klass.ctor.returns) walk(x.klass.ctor.returns);
      if (x.klass.ctor.throws) walk(x.klass.ctor.throws);
      for (const s of Object.values(x.klass.statics ?? {})) walk(s);
      if (x.klass.extends !== undefined) {
        walk({ __nudoConstraint: true, preds: [], klass: x.klass.extends });
      }
    }
    for (const m of x.members ?? []) walk(m);
    if (x.fn) {
      for (const p of Object.values(x.fn.params)) walk(p);
      if (x.fn.returns) walk(x.fn.returns);
      if (x.fn.throws) walk(x.fn.throws);
      for (const arm of x.fn.overloads ?? []) {
        for (const p of Object.values(arm.params)) walk(p);
        if (arm.returns) walk(arm.returns);
        if (arm.throws) walk(arm.throws);
      }
    }
  };
  walk(c);
  const binders = new Map<string, NudoConstraint>();
  const own = new Map<string, NudoConstraint>();
  if (c.klass) binders.set("This", klassInstanceBrandConstraint(c.klass));
  if (extra) {
    for (const [name, constraint] of extra) binders.set(name, constraint);
  }
  for (const { name, constraint } of decls) {
    const prev = binders.get(name);
    if (!prev) {
      binders.set(name, constraint);
      own.set(name, constraint);
    } else if (!sameNudoConstraint(prev, constraint)) {
      addIssue(
        `ambiguous binder ${JSON.stringify(name)}: duplicate bind() declarations have different constraints`,
      );
    }
  }
  const unbound: string[] = [];
  for (const refNode of refNodes) {
    const ref = refNode.ref!;
    if (!binders.has(ref.name)) {
      if (!unbound.includes(ref.name)) unbound.push(ref.name);
      continue;
    }
    try {
      resolveRefTarget(refNode, binders);
    } catch (e) {
      addIssue(e instanceof Error ? e.message : String(e));
    }
  }
  return { binders: own, unbound, issues };
}

/**
 * 收集一条约束树里的全部 binder（含 fn 参数 / 返回 / throws、lazy 展开、
 * union / shape / array 嵌套）。重复同名同构允许；不同构显式 throw
 * （ambiguous binder fail-closed，不再 first-wins 静默吞并）。
 */
export function collectBinders(
  c: NudoConstraint,
  out: Map<string, NudoConstraint> = new Map(),
  seen: Set<object> = new Set(),
): Map<string, NudoConstraint> {
  if (c.lazy) {
    if (seen.has(c.lazy)) return out;
    seen.add(c.lazy);
    return collectBinders(derefConstraint(c), out, seen);
  }
  if (c.binder !== undefined) {
    const normalized = stripBinder(c);
    const prev = out.get(c.binder);
    if (prev === undefined) out.set(c.binder, normalized);
    else if (!sameNudoConstraint(prev, normalized)) {
      throw new Error(
        `nudo bind(): ambiguous binder ${JSON.stringify(c.binder)} — duplicate bind() declarations have different constraints`,
      );
    }
  }
  for (const f of Object.values(c.fields ?? {})) collectBinders(f.constraint, out, seen);
  if (c.index) {
    collectBinders(c.index.key, out, seen);
    collectBinders(c.index.value, out, seen);
  }
  if (c.element) collectBinders(c.element, out, seen);
  if (c.tuple) {
    for (const el of c.tuple.elements) collectBinders(el, out, seen);
    if (c.tuple.rest) collectBinders(c.tuple.rest, out, seen);
  }
  if (c.brand) collectBinders(c.brand.shape, out, seen);
  if (c.eff) collectBinders(c.eff.inner, out, seen);
  if (c.klass) {
    collectBinders(c.klass.instance, out, seen);
    for (const p of Object.values(c.klass.ctor.params)) collectBinders(p, out, seen);
    if (c.klass.ctor.returns) collectBinders(c.klass.ctor.returns, out, seen);
    if (c.klass.ctor.throws) collectBinders(c.klass.ctor.throws, out, seen);
    for (const s of Object.values(c.klass.statics ?? {})) collectBinders(s, out, seen);
    if (c.klass.extends !== undefined) {
      collectBinders(
        { __nudoConstraint: true, preds: [], klass: c.klass.extends },
        out,
        seen,
      );
    }
  }
  for (const m of c.members ?? []) collectBinders(m, out, seen);
  if (c.fn) {
    for (const p of Object.values(c.fn.params)) collectBinders(p, out, seen);
    if (c.fn.returns) collectBinders(c.fn.returns, out, seen);
    if (c.fn.throws) collectBinders(c.fn.throws, out, seen);
    for (const arm of c.fn.overloads ?? []) {
      for (const p of Object.values(arm.params)) collectBinders(p, out, seen);
      if (arm.returns) collectBinders(arm.returns, out, seen);
      if (arm.throws) collectBinders(arm.throws, out, seen);
    }
  }
  return out;
}

/**
 * 未绑定 ref 名（ABS-01 fail-closed）：ref 找不到同树 bind ⇒ 加载期诊断。
 * `extra` = 跨槽表（fn 契约的形参树与返回树分头实例化时由有效契约传入）。
 */
export function collectUnboundRefs(
  c: NudoConstraint,
  extra?: BinderTable,
  seen: Set<object> = new Set(),
): string[] {
  const own = collectBinders(c);
  const withKlass = c.klass ? klassThisBinders(c.klass) : undefined;
  const table = mergeBinderTables(mergeBinderTables(own, extra), withKlass);
  const out: string[] = [];
  const walk = (x: NudoConstraint): void => {
    if (x.lazy) {
      if (seen.has(x.lazy)) return;
      seen.add(x.lazy);
      walk(derefConstraint(x));
      return;
    }
    if (x.ref && !table.has(x.ref.name) && !out.includes(x.ref.name)) out.push(x.ref.name);
    for (const f of Object.values(x.fields ?? {})) walk(f.constraint);
    if (x.index) {
      walk(x.index.key);
      walk(x.index.value);
    }
    if (x.element) walk(x.element);
    if (x.tuple) {
      for (const el of x.tuple.elements) walk(el);
      if (x.tuple.rest) walk(x.tuple.rest);
    }
    if (x.brand) walk(x.brand.shape);
    if (x.eff) walk(x.eff.inner);
    if (x.klass) {
      walk(x.klass.instance);
      for (const p of Object.values(x.klass.ctor.params)) walk(p);
      if (x.klass.ctor.returns) walk(x.klass.ctor.returns);
      if (x.klass.ctor.throws) walk(x.klass.ctor.throws);
      for (const s of Object.values(x.klass.statics ?? {})) walk(s);
      if (x.klass.extends !== undefined) {
        walk({ __nudoConstraint: true, preds: [], klass: x.klass.extends });
      }
    }
    for (const m of x.members ?? []) walk(m);
    if (x.fn) {
      for (const p of Object.values(x.fn.params)) walk(p);
      if (x.fn.returns) walk(x.fn.returns);
      if (x.fn.throws) walk(x.fn.throws);
      for (const arm of x.fn.overloads ?? []) {
        for (const p of Object.values(arm.params)) walk(p);
        if (arm.returns) walk(arm.returns);
        if (arm.throws) walk(arm.throws);
      }
    }
  };
  walk(c);
  return out;
}

export function mergeBinderTables(own: BinderTable, extra?: BinderTable): BinderTable {
  if (!extra || extra.size === 0) return own;
  const merged = new Map(extra);
  for (const [k, v] of own) merged.set(k, v);
  return merged;
}

/**
 * ref → 绑定约束（含 `.at(path)` 字段投影），解析到非 ref 形态为止。
 * 未绑定 / 环 → throw（fail-closed；加载期 `collectUnboundRefs` 已挡常规场景，
 * 这里是证明通道的兜底）。返回结果已剥掉 binder 标记。
 */
export function resolveRefChain(
  c: NudoConstraint,
  binders?: BinderTable,
  depth: number = 8,
): NudoConstraint {
  if (!c.ref) return c;
  const own = collectBinders(c);
  const table = mergeBinderTables(own, binders);
  const resolved = resolveRefTarget(c, table, depth);
  return resolved.optional
    ? constraintWithUndefined(resolved.constraint)
    : resolved.constraint;
}

/** 去掉 binder 标记（义务语义不变，只剥别名包装） */
export function stripBinder(c: NudoConstraint): NudoConstraint {
  if (c.binder === undefined) return c;
  const { binder: _drop, ...rest } = c;
  return rest as NudoConstraint;
}

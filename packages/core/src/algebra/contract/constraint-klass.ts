/**
 * algebra/contract/constraint-klass.ts — 类约束规范化与有效成员/静态/构造器（不依赖 lowering）。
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

import type { AstEnv } from "../ast-env.ts";
import { abs } from "../abs.ts";
import type {
  NudoField, NudoConstraint, NudoFnConstraint, NudoKlassConstraint,
} from "./constraint-core.ts";
import {
  isConstraint, isIntFlag, isReadonlyFlag, assertNoReadonly, assertNoDeprecation,
  toPlainConstraint, asNestedConstraint,
} from "./constraint-core.ts";
import { derefConstraint, validateFnParams, describeValue } from "./constraint-builders.ts";

// --- 类约束规范化 --------------------------------------------------------------------
function constraintReferencesRef(
  c: NudoConstraint,
  name: string,
  seen: Set<object> = new Set(),
): boolean {
  if (seen.has(c)) return false;
  seen.add(c);
  if (c.lazy) {
    try {
      return constraintReferencesRef(derefConstraint(c), name, seen);
    } catch {
      return true; // unreadable lazy tree cannot be proven free of ref(name)
    }
  }
  if (c.ref?.name === name) return true;
  for (const f of Object.values(c.fields ?? {})) {
    if (constraintReferencesRef(f.constraint, name, seen)) return true;
  }
  if (c.index) {
    if (constraintReferencesRef(c.index.key, name, seen)) return true;
    if (constraintReferencesRef(c.index.value, name, seen)) return true;
  }
  if (c.element && constraintReferencesRef(c.element, name, seen)) return true;
  if (c.tuple) {
    for (const el of c.tuple.elements) {
      if (constraintReferencesRef(el, name, seen)) return true;
    }
    if (c.tuple.rest && constraintReferencesRef(c.tuple.rest, name, seen)) return true;
  }
  if (c.brand && constraintReferencesRef(c.brand.shape, name, seen)) return true;
  if (c.eff && constraintReferencesRef(c.eff.inner, name, seen)) return true;
  for (const m of c.members ?? []) {
    if (constraintReferencesRef(m, name, seen)) return true;
  }
  if (c.fn) {
    const visitFn = (fn: NudoFnConstraint): boolean => {
      for (const p of Object.values(fn.params)) {
        if (constraintReferencesRef(p, name, seen)) return true;
      }
      if (fn.returns && constraintReferencesRef(fn.returns, name, seen)) return true;
      if (fn.throws && constraintReferencesRef(fn.throws, name, seen)) return true;
      for (const arm of fn.overloads ?? []) if (visitFn(arm)) return true;
      return false;
    };
    if (visitFn(c.fn)) return true;
  }
  if (c.klass) {
    if (constraintReferencesRef(c.klass.instance, name, seen)) return true;
    if (
      c.klass.statics &&
      Object.values(c.klass.statics).some((s) => constraintReferencesRef(s, name, seen))
    ) {
      return true;
    }
    if (
      c.klass.extends !== undefined &&
      constraintReferencesRef(
        { __nudoConstraint: true, preds: [], klass: c.klass.extends },
        name,
        seen,
      )
    ) {
      return true;
    }
  }
  return false;
}

export function normalizeKlassInstanceShape(instance: unknown, name: string): NudoConstraint {
  const raw = asNestedConstraint(instance, "klass(name, instance)");
  assertNoReadonly(raw, "klass instance");
  assertNoDeprecation(raw, "klass instance");
  let shapeC: NudoConstraint = raw;
  if (raw.brand) {
    if (raw.brand.name !== name) {
      throw new Error(
        `nudo klass(): instance brand ${JSON.stringify(raw.brand.name)} must match class name ${JSON.stringify(name)}`,
      );
    }
    shapeC = raw.brand.shape;
  }
  if (
    !shapeC.fields ||
    shapeC.index !== undefined ||
    shapeC.prim !== undefined ||
    shapeC.preds.length > 0 ||
    shapeC.element !== undefined ||
    shapeC.members !== undefined ||
    shapeC.fn !== undefined ||
    shapeC.tuple !== undefined ||
    shapeC.brand !== undefined ||
    shapeC.eff !== undefined ||
    shapeC.lazy !== undefined ||
    shapeC.binder !== undefined ||
    shapeC.ref !== undefined ||
    shapeC.relational !== undefined
  ) {
    throw new Error(
      "nudo klass(): instance must be a shape(...) field constraint (index signatures are not supported on class instances)",
    );
  }
  for (const fieldName of Object.keys(shapeC.fields)) {
    if (fieldName === "__proto__" || fieldName === "constructor" || fieldName === "prototype") {
      throw new Error(
        `nudo klass(): instance field ${JSON.stringify(fieldName)} is not allowed`,
      );
    }
  }
  for (const [fieldName, field] of Object.entries(shapeC.fields)) {
    if (
      field.constraint.fn &&
      (field.optional === true || field.readonly === true || field.constraint.isOptional === true)
    ) {
      throw new Error(
        `nudo klass(): instance method '${fieldName}' cannot be optional()/readonly()`,
      );
    }
    if (field.constraint.fn?.escape !== undefined) {
      throw new Error(
        `nudo klass(): instance method '${fieldName}' cannot carry fn() escape markers`,
      );
    }
  }
  return shapeC;
}

export function normalizeKlassCtor(value: unknown, className: string): NudoFnConstraint {
  if (value === undefined) return { params: Object.create(null) as Record<string, NudoConstraint> };
  const raw = asNestedConstraint(value, "klass constructor");
  assertNoReadonly(raw, "klass constructor");
  assertNoDeprecation(raw, "klass constructor");
  if (!raw.fn) {
    throw new Error(
      "nudo klass(): constructor must be a fn({ ... }) constraint when provided",
    );
  }
  if (
    raw.prim !== undefined ||
    raw.preds.length > 0 ||
    raw.fields !== undefined ||
    raw.index !== undefined ||
    raw.element !== undefined ||
    raw.members !== undefined ||
    raw.tuple !== undefined ||
    raw.brand !== undefined ||
    raw.eff !== undefined
  ) {
    throw new Error("nudo klass(): constructor must be a plain fn({ ... }) constraint");
  }
  const fn = raw.fn;
  if (fn.returns !== undefined) {
    throw new Error(
      `nudo klass(): constructor must not declare a return constraint — new ${className}() returns brand(${JSON.stringify(className)}, instance)`,
    );
  }
  if (fn.escape !== undefined) {
    throw new Error("nudo klass(): constructor cannot carry fn() escape markers");
  }
  if (fn.overloads !== undefined && fn.overloads.length > 0) {
    throw new Error("nudo klass(): constructor overloads are not supported");
  }
  validateFnParams(fn.params, "klass constructor");
  const params: Record<string, NudoConstraint> = Object.create(null);
  for (const [k, v] of Object.entries(fn.params)) params[k] = v;
  return {
    params,
    ...(fn.throws !== undefined ? { throws: fn.throws } : {}),
  };
}

export function normalizeKlassStatics(value: unknown): Record<string, NudoConstraint> | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value) || isConstraint(value)) {
    throw new Error(
      "nudo klass(): statics must be a plain object of member constraints when provided",
    );
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== null && proto !== Object.prototype) {
    throw new Error(
      "nudo klass(): statics must be a plain object of member constraints when provided",
    );
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new Error("nudo klass(): statics symbol keys are not supported");
  }
  const out: Record<string, NudoConstraint> = Object.create(null);
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") {
      throw new Error(`nudo klass(): static member ${JSON.stringify(k)} is not allowed`);
    }
    const c = asNestedConstraint(v, `klass statics field '${k}'`);
    assertNoReadonly(c, `klass statics field '${k}'`);
    assertNoDeprecation(c, `klass statics field '${k}'`);
    if (c.isOptional) {
      throw new Error(`nudo klass(): static member '${k}' cannot be optional()`);
    }
    if (constraintReferencesRef(c, "This")) {
      throw new Error(
        `nudo klass(): static member '${k}' cannot use ref("This") — static this is not modeled`,
      );
    }
    out[k] = c;
  }
  return out;
}

// --- 有效成员 / 静态 / 构造器 -----------------------------------------------------------
/** P2.14: maximum single-inheritance chain length (constructor-time cap). */
const KLASS_EXTENDS_MAX_DEPTH = 16;

/**
 * P2.14: effective instance field table of a `klass` contract — base class
 * members first, then this class's declared members (overrides replace).
 */
export function klassEffectiveInstanceFields(k: NudoKlassConstraint): Record<string, NudoField> {
  const out: Record<string, NudoField> = Object.create(null);
  if (k.extends !== undefined) {
    for (const [name, field] of Object.entries(klassEffectiveInstanceFields(k.extends))) {
      out[name] = field;
    }
  }
  for (const [name, field] of Object.entries(k.instance.fields ?? {})) out[name] = field;
  return out;
}

/** P2.14: merged instance shape constraint (inherited members flattened). */
export function klassEffectiveInstanceConstraint(k: NudoKlassConstraint): NudoConstraint {
  return {
    __nudoConstraint: true,
    preds: [],
    fields: klassEffectiveInstanceFields(k),
  };
}

/** P2.14: effective statics table (base statics first, derived overrides). */
export function klassEffectiveStatics(k: NudoKlassConstraint): Record<string, NudoConstraint> {
  const out: Record<string, NudoConstraint> = Object.create(null);
  if (k.extends !== undefined) {
    for (const [name, constraint] of Object.entries(klassEffectiveStatics(k.extends))) {
      out[name] = constraint;
    }
  }
  for (const [name, constraint] of Object.entries(k.statics ?? {})) out[name] = constraint;
  return out;
}

export function normalizeKlassExtends(value: unknown, className: string): NudoKlassConstraint {
  // `extends` is the one nested position that legitimately carries a klass
  // constraint (the base class), so it bypasses the nested-klass guard.
  if (!isConstraint(value)) {
    throw new Error(
      `nudo klass(): options.extends must be another klass(...) contract, got ${describeValue(value)}`,
    );
  }
  const raw = toPlainConstraint(value);
  const base = raw.klass;
  const pureKlass =
    base !== undefined &&
    raw.prim === undefined &&
    raw.preds.length === 0 &&
    raw.fields === undefined &&
    raw.index === undefined &&
    raw.element === undefined &&
    raw.members === undefined &&
    raw.fn === undefined &&
    raw.tuple === undefined &&
    raw.brand === undefined &&
    raw.eff === undefined &&
    raw.lazy === undefined &&
    raw.binder === undefined &&
    raw.ref === undefined &&
    raw.relational === undefined &&
    raw.deprecation === undefined &&
    raw.isOptional !== true &&
    !isIntFlag(raw) &&
    !isReadonlyFlag(raw);
  if (!pureKlass || base === undefined) {
    throw new Error(
      `nudo klass(): options.extends must be another klass(...) contract, got ${describeValue(value)}`,
    );
  }
  // Chain checks: no self-extension, no repeated class names, bounded depth.
  const seen = new Set<string>([className]);
  let cur: NudoKlassConstraint | undefined = base;
  let depth = 0;
  while (cur !== undefined) {
    if (seen.has(cur.name)) {
      throw new Error(
        `nudo klass(): class ${JSON.stringify(className)} cannot extend ${JSON.stringify(cur.name)} (cyclic or duplicate class name in the inheritance chain)`,
      );
    }
    seen.add(cur.name);
    depth += 1;
    if (depth > KLASS_EXTENDS_MAX_DEPTH) {
      throw new Error(
        `nudo klass(): inheritance chain for class ${JSON.stringify(className)} exceeds ${KLASS_EXTENDS_MAX_DEPTH} levels`,
      );
    }
    cur = cur.extends;
  }
  return base;
}

export function inheritKlassCtor(ctor: NudoFnConstraint): NudoFnConstraint {
  const params: Record<string, NudoConstraint> = Object.create(null);
  for (const [name, constraint] of Object.entries(ctor.params)) params[name] = constraint;
  return {
    params,
    ...(ctor.throws !== undefined ? { throws: ctor.throws } : {}),
  };
}

/** Synthetic class-chain env so `leqAbs(brand(Derived), brand(Base))` holds. */
export function klassChainEnv(k: NudoKlassConstraint): AstEnv {
  const classes = new Map<string, unknown>();
  let cur: NudoKlassConstraint | undefined = k;
  while (cur !== undefined) {
    const parent = cur.extends?.name;
    classes.set(cur.name, {
      name: cur.name,
      instanceShape: abs({ k: "any" }, undefined, undefined, "path"),
      ctorParams: [],
      methods: new Map(),
      ...(parent !== undefined ? { superClass: parent } : {}),
    });
    cur = cur.extends;
  }
  return { classes } as unknown as AstEnv;
}

// --- 类约束派生查询 -------------------------------------------------------------------
/** The instance brand constraint for a `klass` contract (`brand(name, effectiveInstance)`). */
export function klassInstanceBrandConstraint(k: NudoKlassConstraint): NudoConstraint {
  return {
    __nudoConstraint: true,
    preds: [],
    brand: { name: k.name, shape: klassEffectiveInstanceConstraint(k) },
  };
}

/** Implicit `This` binder table for a class contract's instance members. */
export function klassThisBinders(k: NudoKlassConstraint): Map<string, NudoConstraint> {
  return new Map([["This", klassInstanceBrandConstraint(k)]]);
}

/** Resolve a static/instance member constraint from a `klass` contract (walks the base chain). */
export function klassMemberConstraintOf(
  k: NudoKlassConstraint,
  member: string,
  opts?: { static?: boolean },
): { constraint: NudoConstraint; owner: "static" | "instance" } | undefined {
  const staticC =
    k.statics !== undefined && Object.hasOwn(k.statics, member)
      ? k.statics[member]
      : undefined;
  if (opts?.static === true) {
    if (staticC !== undefined) return { constraint: staticC, owner: "static" };
    return k.extends !== undefined
      ? klassMemberConstraintOf(k.extends, member, opts)
      : undefined;
  }
  const instField =
    k.instance.fields !== undefined && Object.hasOwn(k.instance.fields, member)
      ? k.instance.fields[member]
      : undefined;
  if (instField !== undefined) {
    return { constraint: instField.constraint, owner: "instance" };
  }
  if (staticC !== undefined) {
    return { constraint: staticC, owner: "static" };
  }
  return k.extends !== undefined
    ? klassMemberConstraintOf(k.extends, member, opts)
    : undefined;
}

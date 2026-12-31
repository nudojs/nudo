/**
 * 约束模板构建器（参数无关）。
 *
 *   number().gt(0)                    → 占位项 self 上的 Pred
 *   number().int().ge(0)              → 整数 + 下界
 *   string().min(1)                   → 非空串（长度）
 *   array(number().gt(0))             → 元素约束
 *   shape({ id: number().gt(0) })     → object 形状约束
 *   lit(42)                           → 字面量（prim + eq(self, 42)）
 *   union(number().gt(0), lit(0))     → 成员析取（or / joinAbs）
 *   fn({ x: number().gt(0) }, number()) → 一等函数约束
 *   number().gt(0).shift(1)           → 界平移（x>0 ⇒ x+n>1）
 *   instantiate("ms")                 → Pred ms > 0 / u.id > 0 ∧ …
 *
 * 在 *.nudo.js 里执行；不是 zod 绑定，是我们自己的运行时 API。
 * 不需要 interface/type 语法——契约用 JS 表达式声明。
 * 命名：litC/andC 与 term.ts 的 lit、pred.ts 的 and 消歧（桶导出不再冲突）。
 * 侧车注入表仍以 `lit`/`and` 为键名（*.nudo.js 用户写法不变）。
 */

/**
 * algebra/contract/constraint-surface.ts — 依赖降级的构建器（when / klass）与 DSL 表面名表。
 *
 * 从 algebra/constraint.ts（5247 行）按内部引用图拆出；约束 DSL 总览保留在上述原文件头注释，
 * 入口名表见本文件末尾。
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

import { lit as termLit, termEquals, type LiteralValue } from "../term.ts";
import { leqAbs } from "../leq.ts";
import type { Abs } from "../abs.ts";
import { abs } from "../abs.ts";

// ABS-01：binder / ref 的名字文法与源内指令（@nudo:assume 等）同源——
// codegen-escape 是 leaf 模块，无环。
import { isJsBindingIdent } from "../format/codegen-escape.ts";
import type {
  NudoConstraint, NudoKlassConstraint, ConstraintBuilder, ConstraintInput,
} from "./constraint-core.ts";
import {
  isConstraint, makeBuilder, number, boolean, string, bind, ref, rel, any, litC,
} from "./constraint-core.ts";
import {
  array, shape, record, tuple, brand, eff, union, nullable, lazy, overloads, fn, andC,
  partial, describeValue, pick, omit,
} from "./constraint-builders.ts";
import {
  macroConstraintValue, macroUnionResult, macroPureLiteral, keySet, indexed, mapped,
  template,
} from "./constraint-macros.ts";
import {
  normalizeKlassInstanceShape, normalizeKlassCtor, normalizeKlassStatics,
  klassEffectiveInstanceFields, klassEffectiveStatics, normalizeKlassExtends,
  inheritKlassCtor, klassChainEnv, klassThisBinders,
} from "./constraint-klass.ts";
import { constraintToEntryAbs, stripRedundantPrimTypePred } from "./constraint-instantiate.ts";

// --- 条件构建器（when） ---------------------------------------------------------------
function absPrimitiveGroup(a: Abs): string {
  if (a.term?.op === "lit") {
    const v = a.term.value;
    if (v === null) return "null";
    if (v === undefined) return "undefined";
    const t = typeof v;
    if (t === "number" || t === "string" || t === "boolean" || t === "bigint" || t === "symbol") {
      return t;
    }
  }
  const s = a.shape;
  if (s.k === "prim") return s.type;
  if (s.k === "any" || s.k === "unknown" || s.k === "never") return "unknown";
  return "object";
}

/** 保守 disjoint 判定：只在可证不相交时返回 true（partial overlap → false）。 */
function disjointAbs(a: Abs, b: Abs, depth: number = 0): boolean {
  if (depth > 16) return false;
  if (a.shape.k === "never" || b.shape.k === "never") return true;
  if (a.shape.k === "sum") {
    return a.shape.members.every((m) => disjointAbs(m, b, depth + 1));
  }
  if (b.shape.k === "sum") {
    return b.shape.members.every((m) => disjointAbs(a, m, depth + 1));
  }
  if (
    a.shape.k === "any" ||
    a.shape.k === "unknown" ||
    b.shape.k === "any" ||
    b.shape.k === "unknown"
  ) {
    return false;
  }
  const ga = absPrimitiveGroup(a);
  const gb = absPrimitiveGroup(b);
  if (ga === "unknown" || gb === "unknown") return false;
  if (a.term?.op === "lit" && b.term?.op === "lit") {
    return !termEquals(a.term, b.term);
  }
  const aObj = ga === "object";
  const bObj = gb === "object";
  if (aObj !== bObj) return true;
  if (!aObj) return ga !== gb;
  if (a.shape.k === "obj" && b.shape.k === "obj") {
    for (const [k, sa] of Object.entries(a.shape.slots)) {
      const sb = b.shape.slots[k];
      if (!sb) continue;
      if (!sa.optional && !sb.optional && disjointAbs(sa.value, sb.value, depth + 1)) {
        return true;
      }
    }
    return false;
  }
  if (a.shape.k === "eff" && b.shape.k === "eff") {
    return a.shape.eff !== b.shape.eff;
  }
  return false;
}

function whenLiteralAbs(v: LiteralValue): Abs | undefined {
  if (v === null || v === undefined) {
    return abs({ k: "unknown" }, termLit(v), undefined, "path");
  }
  const prim =
    typeof v === "number" ? "number"
    : typeof v === "string" ? "string"
    : typeof v === "boolean" ? "boolean"
    : typeof v === "bigint" ? "bigint"
    : undefined;
  return prim ? abs({ k: "prim", type: prim }, termLit(v), undefined, "path") : undefined;
}

function literalPredicateValue(a: Abs): LiteralValue | undefined {
  if (!a.term) return undefined;
  const leaves = a.pred?.op === "and" ? a.pred.args : a.pred ? [a.pred] : [];
  if (leaves.length !== 1) return undefined;
  const p = leaves[0]!;
  if (p.op !== "eq") return undefined;
  if (p.a.op === "lit" && termEquals(p.b, a.term)) return p.a.value;
  if (p.b.op === "lit" && termEquals(p.a, a.term)) return p.b.value;
  return undefined;
}

function normalizeConditionLiteralAbs(a: Abs, depth: number = 0): Abs {
  if (depth > 32) return a;
  const s = a.shape;
  let nextShape = s;
  if (s.k === "obj") {
    const slots: typeof s.slots = Object.create(null);
    for (const [k, slot] of Object.entries(s.slots)) {
      slots[k] = { ...slot, value: normalizeConditionLiteralAbs(slot.value, depth + 1) };
    }
    nextShape = {
      ...s,
      slots,
      ...(s.index
        ? {
            index: {
              ...s.index,
              key: normalizeConditionLiteralAbs(s.index.key, depth + 1),
              value: normalizeConditionLiteralAbs(s.index.value, depth + 1),
            },
          }
        : {}),
    };
  } else if (s.k === "arr") {
    nextShape = { ...s, element: normalizeConditionLiteralAbs(s.element, depth + 1) };
  } else if (s.k === "tuple") {
    nextShape = {
      ...s,
      elements: s.elements.map((e) => normalizeConditionLiteralAbs(e, depth + 1)),
      ...(s.rest ? { rest: normalizeConditionLiteralAbs(s.rest, depth + 1) } : {}),
    };
  } else if (s.k === "sum") {
    nextShape = {
      ...s,
      members: s.members.map((m) => normalizeConditionLiteralAbs(m, depth + 1)),
    };
  } else if (s.k === "brand") {
    nextShape = { ...s, shape: normalizeConditionLiteralAbs(s.shape, depth + 1) };
  } else if (s.k === "eff") {
    nextShape = { ...s, inner: normalizeConditionLiteralAbs(s.inner, depth + 1) };
  }
  const base = nextShape === s && a.pred === undefined ? a : abs(nextShape, a.term, a.pred, a.conf);
  const lit = literalPredicateValue(base);
  if (lit !== undefined) {
    const literalAbs = whenLiteralAbs(lit);
    if (literalAbs) return literalAbs;
  }
  return base;
}

function whenConditionAbs(c: NudoConstraint, name: string): Abs {
  const lit = macroPureLiteral(c);
  if (lit.ok) {
    const literalAbs = whenLiteralAbs(lit.value);
    if (literalAbs) return literalAbs;
  }
  return normalizeConditionLiteralAbs(
    stripRedundantPrimTypePred(constraintToEntryAbs(c, name)),
  );
}

function conditionDomainUndecidable(a: Abs, depth: number = 0): boolean {
  if (depth > 16) return true;
  const s = a.shape;
  if (s.k === "any") return true;
  if (s.k === "unknown") return !(a.term?.op === "lit");
  if (s.k === "sum") return s.members.some((m) => conditionDomainUndecidable(m, depth + 1));
  if (s.k === "obj") {
    return Object.values(s.slots).some((slot) =>
      conditionDomainUndecidable(slot.value, depth + 1),
    );
  }
  if (s.k === "arr") return conditionDomainUndecidable(s.element, depth + 1);
  if (s.k === "tuple") {
    return (
      s.elements.some((el) => conditionDomainUndecidable(el, depth + 1)) ||
      (s.rest !== undefined && conditionDomainUndecidable(s.rest, depth + 1))
    );
  }
  if (s.k === "brand") return conditionDomainUndecidable(s.shape, depth + 1);
  if (s.k === "eff") return conditionDomainUndecidable(s.inner, depth + 1);
  return false;
}

function whenTargetConstraints(c: NudoConstraint): NudoConstraint[] {
  if (c.members && c.members.length > 0) {
    const out: NudoConstraint[] = [];
    for (const m of c.members) out.push(...whenTargetConstraints(m));
    return out;
  }
  return [c];
}

/**
 * when(target, test, yes, no)：有限可判定条件分支展开。
 * 目标可分布 union；每成员要么 ≤ test（取 yes），要么可证 disjoint（取 no），
 * 否则显式 "conditional not statically decidable" fail-closed。
 */
export function when(
  target: ConstraintInput,
  test: ConstraintInput,
  yes: ConstraintInput,
  no: ConstraintInput,
): ConstraintBuilder {
  if (arguments.length !== 4) {
    throw new Error(`nudo when(): expected exactly 4 arguments, got ${arguments.length}`);
  }
  const whenArg = (value: ConstraintInput, role: string): NudoConstraint => {
    try {
      return macroConstraintValue(value, "when", role, true);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.includes("unresolved ref(") || msg.includes("cannot contain bind(")) {
        throw new Error(
          `nudo when(): conditional not statically decidable — generic/symbolic ${role} cannot be decided (${msg.replace(/^nudo when\(\): /, "")}); instantiate the type parameter before calling when()`,
        );
      }
      throw e;
    }
  };
  const targetC = whenArg(target, "target");
  const testC = whenArg(test, "test");
  const yesC = whenArg(yes, "yes branch");
  const noC = whenArg(no, "no branch");
  if (targetC.relational || testC.relational) {
    throw new Error(
      "nudo when(): conditional not statically decidable — rel(...) cannot be a target or test",
    );
  }
  const targetBranches = whenTargetConstraints(targetC);
  if (targetBranches.length === 0) {
    throw new Error("nudo when(): empty branch set");
  }
  const testAbs = whenConditionAbs(testC, "when:test");
  if (conditionDomainUndecidable(testAbs)) {
    throw new Error(
      "nudo when(): conditional not statically decidable — test domain is any/unknown or otherwise undecidable",
    );
  }
  const selected: NudoConstraint[] = [];
  for (const branch of targetBranches) {
    if (branch.relational) {
      throw new Error(
        "nudo when(): conditional not statically decidable — rel(...) cannot be a target",
      );
    }
    const targetAbs = whenConditionAbs(branch, "when:target");
    if (conditionDomainUndecidable(targetAbs)) {
      throw new Error(
        "nudo when(): conditional not statically decidable — target domain is any/unknown or otherwise undecidable",
      );
    }
    if (disjointAbs(targetAbs, testAbs)) {
      selected.push(noC);
    } else if (leqAbs(targetAbs, testAbs).ok) {
      selected.push(yesC);
    } else {
      throw new Error(
        "nudo when(): conditional not statically decidable — target partially overlaps or is undecidable against test",
      );
    }
  }
  return macroUnionResult(selected, "when");
}

// --- 类约束构建器（klass） -------------------------------------------------------------
function klassMemberAbs(
  k: NudoKlassConstraint,
  constraint: NudoConstraint,
  memberName: string,
): Abs {
  return constraintToEntryAbs(constraint, memberName, undefined, klassThisBinders(k));
}

/**
 * P2.14: validate overridden instance/static members against the base class.
 * An override must keep the optional/readonly modifiers, keep field-vs-method
 * kind, and be assignable to the base member (single Abs semantics via
 * `leqAbs`, with the contract inheritance chain visible to brand subtyping).
 */
function validateKlassOverrides(k: NudoKlassConstraint): void {
  const base = k.extends;
  if (base === undefined) return;
  const env = klassChainEnv(k);
  const baseFields = klassEffectiveInstanceFields(base);
  for (const [member, field] of Object.entries(k.instance.fields ?? {})) {
    const baseField = baseFields[member];
    if (baseField === undefined) continue;
    if ((field.optional === true) !== (baseField.optional === true)) {
      throw new Error(
        `nudo klass(): instance member '${member}' in class '${k.name}' must keep the base optional modifier`,
      );
    }
    if ((field.readonly === true) !== (baseField.readonly === true)) {
      throw new Error(
        `nudo klass(): instance member '${member}' in class '${k.name}' must keep the base readonly modifier`,
      );
    }
    const derivedIsMethod = field.constraint.fn !== undefined;
    const baseIsMethod = baseField.constraint.fn !== undefined;
    if (derivedIsMethod !== baseIsMethod) {
      throw new Error(
        `nudo klass(): instance member '${member}' in class '${k.name}' cannot override a base ${baseIsMethod ? "method" : "field"} with a ${derivedIsMethod ? "method" : "field"}`,
      );
    }
    const result = leqAbs(
      klassMemberAbs(k, field.constraint, member),
      klassMemberAbs(base, baseField.constraint, member),
      { env },
    );
    if (!result.ok) {
      throw new Error(
        `nudo klass(): instance member '${member}' in class '${k.name}' is not compatible with base class '${base.name}' (${result.reason})`,
      );
    }
  }
  const baseStatics = klassEffectiveStatics(base);
  for (const [member, constraint] of Object.entries(k.statics ?? {})) {
    const baseStatic = baseStatics[member];
    if (baseStatic === undefined) continue;
    const derivedIsMethod = constraint.fn !== undefined;
    const baseIsMethod = baseStatic.fn !== undefined;
    if (derivedIsMethod !== baseIsMethod) {
      throw new Error(
        `nudo klass(): static member '${member}' in class '${k.name}' cannot override a base ${baseIsMethod ? "method" : "field"} with a ${derivedIsMethod ? "method" : "field"}`,
      );
    }
    const result = leqAbs(
      constraintToEntryAbs(constraint, member),
      constraintToEntryAbs(baseStatic, member),
      { env },
    );
    if (!result.ok) {
      throw new Error(
        `nudo klass(): static member '${member}' in class '${k.name}' is not compatible with base class '${base.name}' (${result.reason})`,
      );
    }
  }
}

/**
 * P2.13/P2.14 class value / constructor signature contract:
 *
 *   klass(name, instanceShape, ctorFn?, staticsRecord?, { extends }?)
 *
 * - `name`: JS binding identifier used as the nominal instance brand name;
 * - `instanceShape` / `brand(name, shape)`: instance member shape (fields /
 *   methods; optional data fields and readonly fields allowed);
 * - `ctorFn?: fn({ param: constraint, ... })`: constructor parameter signature
 *   (no return declaration; constructed value is always `brand(name, instance)`);
 *   omitted on an extending klass ⇒ inherits the base constructor;
 * - `staticsRecord?: { member: constraint }`: static fields / methods;
 * - `options?: { extends: klass(...) }`: P2.14 single inheritance — the base
 *   klass contract (validated against a pure klass; members are merged and
 *   overrides must stay assignable to the base member).
 *
 * Lowering: class value = `brand(name, statics, ctor: true)` + Abs facet
 * `ctorSig` (abs-ref to the constructor fn Abs whose returnType is the
 * instance brand). Export-root only.
 */
export function klass(
  name: string,
  instance: unknown,
  ctor?: unknown,
  statics?: unknown,
  options?: unknown,
): ConstraintBuilder {
  if (arguments.length < 2 || arguments.length > 5) {
    throw new Error(
      `nudo klass(): expected 2 to 5 arguments (name, instance, ctor?, statics?, options?), got ${arguments.length}`,
    );
  }
  if (typeof name !== "string" || !isJsBindingIdent(name)) {
    throw new Error(
      `nudo klass(): the class name must be a JS binding identifier, got ${describeValue(name)}`,
    );
  }
  let base: NudoKlassConstraint | undefined;
  if (options !== undefined) {
    if (
      options === null ||
      typeof options !== "object" ||
      Array.isArray(options) ||
      isConstraint(options)
    ) {
      throw new Error(
        "nudo klass(): options must be a plain object { extends: klass(...) }",
      );
    }
    const proto = Object.getPrototypeOf(options);
    if (proto !== null && proto !== Object.prototype) {
      throw new Error(
        "nudo klass(): options must be a plain object { extends: klass(...) }",
      );
    }
    if (Object.getOwnPropertySymbols(options).length > 0) {
      throw new Error("nudo klass(): options symbol keys are not supported");
    }
    for (const key of Object.keys(options)) {
      if (key !== "extends") {
        throw new Error(
          `nudo klass(): unsupported option ${JSON.stringify(key)} (only extends is supported)`,
        );
      }
    }
    const extendsVal = (options as { extends?: unknown }).extends;
    if (extendsVal !== undefined) base = normalizeKlassExtends(extendsVal, name);
  }
  const instanceC = normalizeKlassInstanceShape(instance, name);
  const ctorInherited = base !== undefined && ctor === undefined;
  const ctorC = ctorInherited ? inheritKlassCtor(base!.ctor) : normalizeKlassCtor(ctor, name);
  const staticsC = normalizeKlassStatics(statics);
  const k: NudoKlassConstraint = {
    name,
    instance: instanceC,
    ctor: ctorC,
    ...(staticsC !== undefined ? { statics: staticsC } : {}),
    ...(base !== undefined ? { extends: base } : {}),
    ...(ctorInherited ? { ctorInherited: true } : {}),
  };
  validateKlassOverrides(k);
  return makeBuilder(undefined, [], { klass: k });
}

// --- DSL 表面名表 ------------------------------------------------------------------
/**
 * 约束构建器表面名表（单一真源）：case 实参文法、mock 类型表达式识别与
 * 侧车注入共用的名字 → 实现映射。键名是 *.nudo.js / 指令里的用户写法
 * （`lit`/`and` 而非内部的 litC/andC）。
 *
 * 任何「构建器名单」硬编码（CONSTRAINT_EXPR_RE 一类的识别正则）必须由
 * `CONSTRAINT_BUILDER_NAMES` 生成，禁止再手维护一份。
 */
export const CONSTRAINT_BUILDERS: Record<string, unknown> = {
  number,
  string,
  boolean,
  any,
  array,
  shape,
  record,
  tuple,
  brand,
  eff,
  lit: litC,
  union,
  overloads,
  nullable,
  lazy,
  fn,
  and: andC,
  partial,
  pick,
  omit,
  // P1.2.3 structural macros (expand to ordinary constraints; no new IR)
  keySet,
  indexed,
  mapped,
  template,
  when,
  klass,
  // ABS-01：契约内 binder / ref / 关系式
  bind,
  ref,
  rel,
};

/** 构建器表面名（供文法正则 / 测试枚举；顺序即表定义顺序） */
export const CONSTRAINT_BUILDER_NAMES: readonly string[] = Object.keys(
  CONSTRAINT_BUILDERS,
);

/**
 * 链式方法名表（单一真源）：`builder(...).method(...)` 链上允许的方法。
 * 与 makeBuilder 挂到 builder 对象上的方法面一一对应——parser 侧的链式
 * 白名单（case-arg.ts 的 TYPE_EXPR_CHAIN_METHODS，删除）与 core 侧如有
 * 新增名单都必须从这里取，禁止再手维护一份。parity 由
 * __tests__/constraint-chain-methods.test.ts 钉住（方法面漂移 ⇒ CI 红）。
 */
export const CONSTRAINT_CHAIN_METHOD_NAMES: readonly string[] = [
  "gt",
  "ge",
  "lt",
  "le",
  "int",
  "finite",
  "min",
  "max",
  "length",
  "startsWith",
  "endsWith",
  "shift",
  "optional",
  "readonly",
  "at",
  "deprecated",
];

/**
 * 约束表达式头：`name(` 形态。由 CONSTRAINT_BUILDER_NAMES 生成——
 * 名单只在 CONSTRAINT_BUILDERS 一处维护。
 *
 * 注意：这只是**前缀预筛**（快速判定「像不像构建器调用」），不是安全门禁。
 * 整条表达式在进入 execNudoModule/new Function 前必须过 AST 白名单
 * （parser 的 isSafeTypeExprSource）——否则 `number(), process.exit(1)`
 * 这类拼接可以借前缀骗过本正则并执行任意 JS。
 */
export const CONSTRAINT_EXPR_RE: RegExp = new RegExp(
  `^(${CONSTRAINT_BUILDER_NAMES.join("|")})\\s*\\(`,
);

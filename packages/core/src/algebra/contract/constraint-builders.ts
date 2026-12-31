/**
 * algebra/contract/constraint-builders.ts — 普通约束构建器（结构/函数/析取/合取/投影）与相等性、throws 推导。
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

import type { Pred } from "../pred.ts";
import { predEquals } from "../pred.ts";
import { termEquals } from "../term.ts";
import type {
  NudoField, NudoConstraint, NudoFnConstraint, ConstraintBuilder, ConstraintInput,
} from "./constraint-core.ts";
import {
  isConstraint, isIntFlag, isReadonlyFlag, assertNoReadonly, normalizeDeprecationFlag,
  assertNoDeprecation, assertNoNestedKlass, stripReadonlyFlag, makeBuilder, innerData,
  toPlainConstraint, litC, asNestedConstraint,
} from "./constraint-core.ts";

// --- 结构构建器（array / shape / record / tuple / brand / eff） -----------------------
/**
 * array(item) —— 数组，元素满足 item；item 亦可为具体字面量（指令文法）。
 *
 * 元素约束**必填**（Bug 354）：少传元素时旧实现把 `undefined` 交给
 * asNestedConstraint ⇒ 静默变成 `lit(undefined)` ⇒ 契约变成「元素必须是
 * undefined」⇒ 任何合法数组实参都被判违反（假红），且零诊断说明缺参。
 * 「元素可为 undefined」有显式写法：`array(lit(undefined))`。
 */
export function array(
  item: NudoConstraint | ConstraintBuilder | number | string | boolean | null | undefined,
  ...rest: unknown[]
): ConstraintBuilder {
  if (item === undefined)
    throw new Error(
      "nudo array(): an element constraint is required (e.g. array(number())); write array(lit(undefined)) to allow undefined elements",
    );
  // 多余实参此前被**静默丢弃**（`array(1, 2)` ⇒ 只认第一个）⇒ 用户的第二个
  // 元素约束从未生效（契约被悄悄削弱 = 假绿）⇒ 显式报错。
  if (rest.length > 0)
    throw new Error(
      `nudo array(): takes exactly one element constraint, got ${rest.length + 1} argument(s)`,
    );
  const element = asNestedConstraint(item, "array(item)");
  assertNoReadonly(element, "array(item)");
  assertNoDeprecation(element, "array(item)");
  return makeBuilder(undefined, [], { element });
}

/**
 * object 形状约束（契约规范形状，无需 interface）：
 *
 *   shape({ id: number().gt(0), name: string() })
 *
 * 字段值亦可为具体字面量（指令文法）。
 *
 * 实参守卫（Bug 352 / 353）：缺参 ⇒ 点名构造器 + 说明缺参；非对象 ⇒ 点名
 * 构造器 + 实际类型。旧实现把实参直接交给 `Object.entries`：`shape(42)` ⇒
 * `[]` ⇒ 整条参数契约退化成空 shape（域放宽到任意对象 = 假绿）；`shape()`
 * ⇒ 宿主 TypeError「Cannot convert undefined or null to object」原文进诊断。
 */
export function shape(
  fields: Record<
    string,
    NudoConstraint | ConstraintBuilder | number | string | boolean | null | undefined
  >,
): ConstraintBuilder {
  const source = requireFieldsObject("shape", fields);
  if (Object.getOwnPropertySymbols(source).length > 0) {
    throw new Error("nudo shape(): symbol keys are not supported");
  }
  // 无原型字段表（Bug 1027）：普通对象上 `mapped["__proto__"] = …` 触发
  // Object.prototype.__proto__ 的 setter ⇒ 字段被写成原型而非自有键 ⇒
  // 契约被静默削弱成空 shape（门禁假绿 + 契约面 / dts / zod 三面丢字段）。
  const mapped: Record<string, NudoField> = Object.create(null);
  for (const [k, v] of Object.entries(source)) {
    const raw = asNestedConstraint(v, `shape 字段 '${k}'`);
    assertNoDeprecation(raw, `shape field '${k}'`);
    const readonly = isReadonlyFlag(raw);
    const constraint = readonly ? stripReadonlyFlag(raw) : raw;
    mapped[k] = {
      constraint,
      ...(constraint.isOptional ? { optional: true } : {}),
      ...(readonly ? { readonly: true } : {}),
    };
  }
  assertFieldTableIntact("shape", Object.keys(source).length, mapped);
  return makeBuilder(undefined, [], { fields: mapped });
}

/** bare primitive key `string()` / `number()` (no predicates, no modifiers) */
export function isBarePrimKey(c: NudoConstraint, type: "string" | "number"): boolean {
  return (
    c.prim === type &&
    c.preds.length === 0 &&
    !c.fields &&
    !c.index &&
    !c.element &&
    !c.members &&
    !c.fn &&
    !c.tuple &&
    !c.brand &&
    !c.eff &&
    !c.lazy &&
    c.binder === undefined &&
    !c.ref &&
    !c.relational &&
    !isIntFlag(c) &&
    !isReadonlyFlag(c) &&
    !c.isOptional
  );
}

/** finite string/number literal key set for `record(...)` (canonical property keys) */
export function finiteRecordKeysOf(
  c: NudoConstraint,
  out: string[] = [],
  seen: Map<string, string | number> = new Map(),
): string[] | undefined {
  if (c.lazy || c.binder !== undefined || c.ref || c.relational) return undefined;
  if (c.members) {
    for (const m of c.members) {
      if (finiteRecordKeysOf(m, out, seen) === undefined) return undefined;
    }
    return out;
  }
  if (
    c.fields ||
    c.index ||
    c.element ||
    c.fn ||
    c.tuple ||
    c.brand ||
    c.eff ||
    c.preds.length !== 1
  )
    return undefined;
  const lit = memberLitValue(c);
  if (!lit.ok) return undefined;
  const raw = lit.v;
  if (typeof raw !== "string" && typeof raw !== "number") return undefined;
  const key = String(raw);
  const prev = seen.get(key);
  if (prev !== undefined) {
    if (Object.is(prev, raw) || prev === raw) return out;
    throw new Error(
      `nudo record(): literal keys ${JSON.stringify(prev)} and ${JSON.stringify(raw)} collide on property key ${JSON.stringify(key)}`,
    );
  }
  seen.set(key, raw);
  out.push(key);
  return out;
}

/**
 * record(key, value) —— object index signature / finite record constraint.
 *
 * - `record(string(), V)` / `record(number(), V)` lowers to an Abs object index
 *   signature (`obj.index`) with a bare primitive key.
 * - `record("a" | "b", V)` (a finite union of string/number literals) expands to
 *   an ordinary closed shape with one field per canonical property key.
 */
export function record(
  key: ConstraintInput,
  value: ConstraintInput,
): ConstraintBuilder {
  if (key === undefined)
    throw new Error(
      "nudo record(): a key constraint is required (e.g. record(string(), number()))",
    );
  if (value === undefined)
    throw new Error(
      "nudo record(): a value constraint is required (e.g. record(string(), number()))",
    );
  const keyC = asNestedConstraint(key, "record key");
  assertNoReadonly(keyC, "record key");
  assertNoDeprecation(keyC, "record key");
  const valueC = asNestedConstraint(value, "record value");
  assertNoReadonly(valueC, "record value");
  assertNoDeprecation(valueC, "record value");
  if (isBarePrimKey(keyC, "string") || isBarePrimKey(keyC, "number")) {
    if (valueC.isOptional)
      throw new Error(
        "nudo record(): an index signature value cannot be optional (absence vs undefined index entries is not representable)",
      );
    return makeBuilder(undefined, [], {
      index: { key: keyC, value: valueC },
    });
  }
  const keys = finiteRecordKeysOf(keyC);
  if (keys === undefined)
    throw new Error(
      `nudo record(): key must be string(), number(), or a finite union of string/number literals, got ${formatConstraintShape(keyC)}`,
    );
  const fields: Record<string, NudoField> = Object.create(null);
  for (const k of keys) {
    fields[k] = {
      constraint: valueC,
      ...(valueC.isOptional ? { optional: true } : {}),
    };
  }
  return makeBuilder(undefined, [], { fields });
}

/** compact description for record() error diagnostics */
export function formatConstraintShape(c: NudoConstraint): string {
  if (c.members) return `union(${c.members.length} member(s))`;
  if (c.prim) return `${c.prim}()`;
  return "a non-literal constraint";
}

/**
 * tuple(elements, options?) —— 定长/带 rest 元组约束。
 *
 * elements 可为约束构建器 / 嵌套约束 / 指令文法字面量（逐位归一化为纯数据）。
 * 洞位（holes）必须是非负、严格递增且落在固定前缀内的整数索引：
 * 洞表示该下标**不存在**（`i in v` 为 false），与显式 undefined 元素不同。
 * 非法 hole（越界 / 非整数 / 重复 / 乱序）直接报错，不静默归一化掉。
 */
export function tuple(
  elements: ConstraintInput[],
  options?: { rest?: ConstraintInput; holes?: number[] },
): ConstraintBuilder {
  if (!Array.isArray(elements))
    throw new Error(
      `nudo tuple(): elements must be an array of constraints, got ${describeValue(elements)}`,
    );
  if (
    options !== undefined &&
    (typeof options !== "object" || options === null || Array.isArray(options))
  )
    throw new Error(
      `nudo tuple(): options must be an object { rest?, holes? }, got ${describeValue(options)}`,
    );
  const normalized = elements.map((el, i) => {
    const c = asNestedConstraint(el, `tuple element [${i}]`);
    assertNoReadonly(c, `tuple element [${i}]`);
    assertNoDeprecation(c, `tuple element [${i}]`);
    return c;
  });
  const rest =
    options?.rest !== undefined
      ? asNestedConstraint(options.rest, "tuple rest")
      : undefined;
  if (rest !== undefined) {
    assertNoReadonly(rest, "tuple rest");
    assertNoDeprecation(rest, "tuple rest");
  }
  let holes: number[] | undefined;
  if (options?.holes !== undefined) {
    if (!Array.isArray(options.holes))
      throw new Error(
        `nudo tuple(): holes must be an array of fixed indices, got ${describeValue(options.holes)}`,
      );
    const out: number[] = [];
    let prev = -1;
    for (const h of options.holes) {
      if (typeof h !== "number" || !Number.isInteger(h) || h < 0) {
        throw new Error(
          `nudo tuple(): hole index must be a non-negative integer, got ${describeValue(h)}`,
        );
      }
      if (h >= normalized.length) {
        throw new Error(
          `nudo tuple(): hole index ${h} is outside the fixed prefix (elements length ${normalized.length})`,
        );
      }
      if (h <= prev) {
        throw new Error(
          "nudo tuple(): holes must be sorted unique fixed indices",
        );
      }
      prev = h;
      out.push(h);
    }
    if (out.length > 0) holes = out;
  }
  return makeBuilder(undefined, [], {
    tuple: {
      elements: normalized,
      ...(rest !== undefined ? { rest } : {}),
      ...(holes !== undefined ? { holes } : {}),
    },
  });
}

/**
 * brand(name, shape) —— 名义品牌约束：值必须是名为 name 的品牌实例，
 * 且其内层形状满足 shape。
 */
export function brand(name: string, shape: ConstraintInput): ConstraintBuilder {
  if (typeof name !== "string" || name.trim().length === 0)
    throw new Error(
      `nudo brand(): the brand name must be a non-empty string, got ${describeValue(name)}`,
    );
  if (shape === undefined)
    throw new Error(
      'nudo brand(): a shape constraint is required (e.g. brand("Date", shape({ ... })))',
    );
  const inner = asNestedConstraint(shape, "brand(name, shape)");
  assertNoReadonly(inner, "brand(name, shape)");
  assertNoDeprecation(inner, "brand(name, shape)");
  return makeBuilder(undefined, [], { brand: { name, shape: inner } });
}

/**
 * eff(kind, inner) —— 效应容器约束：Promise / Generator，内层值满足 inner。
 */
export function eff(
  kind: "promise" | "generator",
  inner: ConstraintInput,
): ConstraintBuilder {
  if (kind !== "promise" && kind !== "generator")
    throw new Error(
      `nudo eff(): kind must be "promise" or "generator", got ${describeValue(kind)}`,
    );
  if (inner === undefined)
    throw new Error(
      'nudo eff(): an inner constraint is required (e.g. eff("promise", number()))',
    );
  const innerC = asNestedConstraint(inner, "eff(kind, inner)");
  assertNoReadonly(innerC, "eff(kind, inner)");
  assertNoDeprecation(innerC, "eff(kind, inner)");
  return makeBuilder(undefined, [], { eff: { kind, inner: innerC } });
}

/**
 * 对象型构造器实参守卫（Bug 352 / 353）——**切片① 的共用校验**，
 * S2 切片的 `fn()` 实参守卫可直接复用（本函数在同文件内可见）。
 *
 * 缺参 ⇒ 点名构造器 + 说明缺参；非对象 ⇒ 点名构造器 + 实际类型。
 * 宿主的 "Cannot convert undefined or null to object" 原文不进产品诊断。
 */
function requireFieldsObject(ctor: string, arg: unknown): Record<string, unknown> {
  if (arg === undefined)
    throw new Error(
      `nudo ${ctor}(): a fields object is required (e.g. ${ctor}({ id: number() }))`,
    );
  if (arg === null || typeof arg !== "object" || Array.isArray(arg))
    throw new Error(
      `nudo ${ctor}(): the fields argument must be an object of field constraints, got ${describeValue(arg)}`,
    );
  return arg as Record<string, unknown>;
}

/**
 * 字段表装配完整性断言（Bug 1027）：装配后自有键数必须等于**应有**键数。
 * 键数不符 ⇒ 某个字段名被原型访问器吞掉（写侧回退成普通对象的症状）
 * ⇒ **明确报错**，而不是静默降级成一个更宽的契约。
 */
export function assertFieldTableIntact(
  who: string,
  expected: number,
  table: Record<string, NudoField>,
): void {
  const got = Object.keys(table).length;
  if (got !== expected)
    throw new Error(
      `nudo ${who}(): the field table lost ${expected - got} field(s) while being assembled — a field name collided with a prototype accessor`,
    );
}

// --- 析取 / 函数约束 / 合取入口（union / nullable / lazy / overloads / fn / andC） ---------
/** union(...cs)：成员析取；instantiate 为 or(...)，entry Abs 为成员 joinAbs。空参 throw */
export function union(
  ...cs: (NudoConstraint | ConstraintBuilder | number | string | boolean | null | undefined)[]
): ConstraintBuilder {
  if (cs.length === 0)
    throw new Error("nudo union(): at least one member constraint is required");
  return makeBuilder(undefined, [], {
    members: cs.map((c) => {
      const m = asNestedConstraint(c, "union member");
      assertNoReadonly(m, "union member");
      assertNoDeprecation(m, "union member");
      return m;
    }),
  });
}

/**
 * nullable(c)：允许 null / undefined 的约束（nullish 显式化）。
 * 糖 = union(c, lit(null), lit(undefined))。
 * `return null` / `return undefined` 只对含 nullish 的契约合法；
 * 对不含 nullish 的契约（如 number().gt(0)）报 constraint-violated。
 */
export function nullable(
  c: NudoConstraint | ConstraintBuilder | number | string | boolean,
): ConstraintBuilder {
  const inner = asNestedConstraint(c, "nullable()");
  assertNoReadonly(inner, "nullable()");
  assertNoDeprecation(inner, "nullable()");
  return makeBuilder(undefined, [], {
    members: [
      inner,
      toPlainConstraint(litC(null)),
      toPlainConstraint(litC(undefined)),
    ],
  });
}

/**
 * lazy(() => constraint)：自引用约束模板（issue #120）。
 * 侧车以真 JS 执行——thunk 闭包里引用的 const 在 derefConstraint 调用时
 * 已初始化，递归结构一句声明：
 *
 *   export const astNode = shape({
 *     type: string(),
 *     object: lazy(() => astNode).optional(),
 *   });
 *
 * 消费端（instantiate / entry Abs / 显示）按 LAZY_TEMPLATE_DEPTH 预算展开，
 * 预算耗尽的字段位渲染为「缺席槽」——与手写有限层模板同语义，
 * 守卫递归（`if (node.object == null) …`）在边界处干净剪枝。
 */
export function lazy(
  thunk: () => NudoConstraint | ConstraintBuilder,
): ConstraintBuilder {
  if (typeof thunk !== "function")
    throw new Error("nudo lazy(): expects a thunk function () => constraint");
  return makeBuilder(undefined, [], { lazy: thunk });
}

/**
 * lazy 模板展开预算（issue #120）：递归层数上限。导出仅供测试钉住语义，
 * 不经公共入口再导出。
 */
export const LAZY_TEMPLATE_DEPTH = 3;

/** derefConstraint 按 thunk 记忆化——同一闭包反复展开得到同一对象身份（leq/缓存稳定） */
const lazyDerefMemo = new WeakMap<object, NudoConstraint>();

/**
 * 解一层 lazy：调用 thunk 一次、校验产物是约束、toPlainConstraint 归一化，
 * 并按 thunk 记忆化（重复 deref 同一闭包 → 同一对象）。
 * 不递归展开——递归层数由消费端的 depth 预算控制。
 */
export function derefConstraint(c: NudoConstraint): NudoConstraint {
  const thunk = c.lazy;
  if (!thunk) return c;
  const memoized = lazyDerefMemo.get(thunk);
  if (memoized) return memoized;
  const out = thunk();
  if (!isConstraint(out))
    throw new Error(
      "nudo lazy(): the thunk must return a constraint (number()/string()/shape()/…)",
    );
  const normalized = toPlainConstraint(out);
  lazyDerefMemo.set(thunk, normalized);
  return normalized;
}

/**
 * Validate a fn parameter table layout:
 * - rest parameter (`...name`) must be last and bind an `array(...)` constraint;
 * - optional parameters (`.optional()` on param constraint) may only be followed
 *   by optional parameters (rest may follow).
 * Returns the ordered layout used by both fn() and overloads().
 */
export function validateFnParams(
  params: Record<string, NudoConstraint>,
  ctx: string,
): { names: string[]; optionalFlags: boolean[]; restIndex: number | undefined } {
  const names = Object.keys(params);
  const optionalFlags: boolean[] = [];
  let restIndex: number | undefined;
  let seenOptional = false;
  for (let i = 0; i < names.length; i++) {
    const name = names[i]!;
    const c = params[name]!;
    const isRest = name.startsWith("...");
    if (isRest) {
      if (restIndex !== undefined)
        throw new Error(`nudo ${ctx}(): multiple rest parameters are not supported`);
      if (i !== names.length - 1)
        throw new Error(
          `nudo ${ctx}(): rest parameter ${JSON.stringify(name)} must be the last parameter`,
        );
      if (name.length <= 3)
        throw new Error(
          `nudo ${ctx}(): rest parameter must have a name after '...', got ${JSON.stringify(name)}`,
        );
      if (c.isOptional)
        throw new Error(
          `nudo ${ctx}(): rest parameter ${JSON.stringify(name)} cannot be optional`,
        );
      if (c.element === undefined)
        throw new Error(
          `nudo ${ctx}(): rest parameter ${JSON.stringify(name)} must use an array(...) constraint`,
        );
      restIndex = i;
      optionalFlags.push(true);
      continue;
    }
    const optional = c.isOptional === true;
    if (optional) seenOptional = true;
    else if (seenOptional)
      throw new Error(
        `nudo ${ctx}(): required parameter ${JSON.stringify(name)} cannot follow an optional parameter`,
      );
    optionalFlags.push(optional);
  }
  return { names, optionalFlags, restIndex };
}

function unionOrSingleConstraints(cs: NudoConstraint[]): NudoConstraint {
  if (cs.length === 1) return toPlainConstraint(cs[0]!);
  return toPlainConstraint(union(...cs));
}

/**
 * overloads(...arms) —— P1.2.2 overload set constrained to one shared
 * parameter layout. Arms must be plain fn(...) constraints (no nested overloads,
 * no escape markers); each arm may vary parameter/return/throws constraints.
 * The builder stores both the canonical union face and the ordered arms.
 */
export function overloads(
  ...arms: (NudoConstraint | ConstraintBuilder)[]
): ConstraintBuilder {
  if (arms.length === 0)
    throw new Error("nudo overloads(): at least one fn() arm is required");
  const normalized: NudoFnConstraint[] = [];
  let baseLayout:
    | { names: string[]; optionalFlags: boolean[]; restIndex: number | undefined }
    | undefined;
  for (let i = 0; i < arms.length; i++) {
    const arm = arms[i];
    if (!isConstraint(arm))
      throw new Error(
        `nudo overloads(): arm ${i + 1} must be a fn(...) constraint (number()/shape(...) are not allowed)`,
      );
    const plain = derefConstraint(arm);
    if (!plain.fn)
      throw new Error(
        `nudo overloads(): arm ${i + 1} must be a fn(...) constraint`,
      );
    if (plain.fn.overloads !== undefined && plain.fn.overloads.length > 0)
      throw new Error("nudo overloads(): nested overloads(...) are not supported");
    if (plain.fn.escape !== undefined)
      throw new Error("nudo overloads(): escape markers (skip/opaque) are not allowed on arms");
    const layout = validateFnParams(plain.fn.params, "overloads()");
    if (baseLayout === undefined) {
      baseLayout = layout;
    } else {
      const same =
        layout.names.length === baseLayout.names.length &&
        layout.names.every((n, j) => n === baseLayout!.names[j]) &&
        layout.optionalFlags.every((f, j) => f === baseLayout!.optionalFlags[j]) &&
        layout.restIndex === baseLayout.restIndex;
      if (!same) {
        throw new Error(
          "nudo overloads(): all arms must share the same parameter names, order, optional/rest markers and arity",
        );
      }
    }
    normalized.push({
      params: plain.fn.params,
      ...(plain.fn.returns !== undefined ? { returns: plain.fn.returns } : {}),
      ...(plain.fn.throws !== undefined ? { throws: plain.fn.throws } : {}),
    });
  }
  const layout = baseLayout!;
  const params: Record<string, NudoConstraint> = Object.create(null);
  for (let i = 0; i < layout.names.length; i++) {
    const name = layout.names[i]!;
    const members = normalized.map((arm) => arm.params[name]!);
    let constraint = unionOrSingleConstraints(members);
    if (layout.optionalFlags[i] === true && !name.startsWith("...") && !constraint.isOptional) {
      constraint = { ...constraint, isOptional: true };
    }
    params[name] = constraint;
  }
  const returnsList = normalized.map((arm) => arm.returns);
  if (returnsList.some((r) => r === undefined) && returnsList.some((r) => r !== undefined)) {
    throw new Error(
      "nudo overloads(): every arm must declare a return constraint when any arm does",
    );
  }
  const returns =
    returnsList.length > 0 && returnsList.every((r) => r !== undefined)
      ? unionOrSingleConstraints(returnsList as NudoConstraint[])
      : undefined;
  const throwsList = normalized
    .map((arm) => arm.throws)
    .filter((t): t is NudoConstraint => t !== undefined);
  const throwsC =
    throwsList.length > 0 ? unionOrSingleConstraints(throwsList) : undefined;
  return makeBuilder(undefined, [], {
    fn: {
      params,
      ...(returns !== undefined ? { returns } : {}),
      ...(throwsC !== undefined ? { throws: throwsC } : {}),
      overloads: normalized,
    },
  });
}

/**
 * fn(params, returns?, { throws?, skip?, opaque?, deprecated? })：一等函数约束。
 * Phase 1 只展示不执法：参数位 instantiate 恒真（pTrue），
 * 逐参约束经 fnConstraintToEntryReqs 消费。
 *
 * 第三实参（opts）做**形态校验**（Bug 357）：
 * - opts 必须是对象 —— 否则整条 throws 申报被静默丢弃（零诊断假红）；
 * - opts.throws 归一后必须能抽出至少一个错误名（throwConstraintToKinds 非
 *   undefined）—— 否则 throws 义务无声消失，用户已申报却仍报 may-throw；
 * - opts.skip / opts.opaque 只接受字面 `true` 且互斥 —— 侧车逃生标记
 *   （与独立 `{ skip: true }` / `{ opaque: true }` 导出同义），形态错必须
 *   显式失败而不是静默丢掉逃生意图。
 * - opts.deprecated 只接受字面 `true` 或字符串 reason（等价根约束
 *   `.deprecated(reason?)`；写入 `NudoConstraint.deprecation`）。
 */
export function fn(
  params: Record<string, NudoConstraint | ConstraintBuilder | number | string | boolean | null | undefined>,
  returns?: NudoConstraint | ConstraintBuilder | number | string | boolean | null | undefined,
  opts?: {
    throws?: NudoConstraint | ConstraintBuilder | number | string | boolean | null | undefined;
    /** 逃生标记：跳过函数体转译 / 求值（与独立标记导出同义） */
    skip?: boolean;
    /** 逃生标记：纯替换整条声明，不求值原语句 */
    opaque?: boolean;
    /** 导出级弃用标记（等价根约束 `.deprecated(reason?)`） */
    deprecated?: boolean | string;
  },
): ConstraintBuilder {
  // 字段表实参守卫（Bug 352 / 353 同源，Bug 1112）：缺参 / 非对象 ⇒ 点名构造器 +
  // 说明缺参，**不把宿主原文**（"Cannot convert undefined or null to object"）
  // 泄进产品诊断；`fn(42)` 也不再静默变成 `fn({})`（契约被悄悄削弱 = 假绿）。
  const fields = requireFieldsObject("fn", params);
  // 形参表无原型：__proto__ 键不落原型 setter
  const normalized: Record<string, NudoConstraint> = Object.create(null);
  for (const [k, v] of Object.entries(fields)) {
    const c = asNestedConstraint(v, `fn param '${k}'`);
    assertNoReadonly(c, `fn param '${k}'`);
    assertNoDeprecation(c, `fn param '${k}'`);
    normalized[k] = c;
  }
  let throwsSlot: NudoConstraint | undefined;
  let deprecationSlot: { readonly reason?: string } | undefined;
  if (opts !== undefined) {
    if (typeof opts !== "object" || opts === null || Array.isArray(opts)) {
      throw new Error(
        `nudo fn(): the third argument must be an options object ({ throws: … }), got ${describeValue(opts)}`,
      );
    }
    if (opts.throws !== undefined) {
      const declared = asNestedConstraint(opts.throws, "fn throws");
      assertNoReadonly(declared, "fn throws");
      assertNoDeprecation(declared, "fn throws");
      if (throwConstraintToKinds(declared) === undefined) {
        throw new Error(
          'nudo fn(): the throws declaration does not name an error kind — use lit("TypeError"), "TypeError", or a union of them (a numeric / nullish literal carries no error name)',
        );
      }
      throwsSlot = declared;
    }
    if (opts.skip !== undefined && opts.skip !== true) {
      throw new Error(`nudo fn(): skip must be true when present, got ${describeValue(opts.skip)}`);
    }
    if (opts.opaque !== undefined && opts.opaque !== true) {
      throw new Error(`nudo fn(): opaque must be true when present, got ${describeValue(opts.opaque)}`);
    }
    if (opts.skip === true && opts.opaque === true) {
      throw new Error("nudo fn(): skip and opaque are mutually exclusive");
    }
    if (opts.deprecated !== undefined) {
      deprecationSlot = normalizeDeprecationFlag(opts.deprecated, "fn()");
    }
  }
  const returnC =
    returns !== undefined
      ? asNestedConstraint(returns, "fn return value")
      : undefined;
  if (returnC !== undefined) {
    assertNoReadonly(returnC, "fn return value");
    assertNoDeprecation(returnC, "fn return value");
  }
  validateFnParams(normalized, "fn()");
  return makeBuilder(undefined, [], {
    fn: {
      params: normalized,
      ...(returnC !== undefined ? { returns: returnC } : {}),
      ...(throwsSlot !== undefined ? { throws: throwsSlot } : {}),
      ...(opts?.skip === true ? { escape: "skip" as const } : {}),
      ...(opts?.opaque === true ? { escape: "opaque" as const } : {}),
    },
    ...(deprecationSlot !== undefined ? { deprecation: deprecationSlot } : {}),
  });
}

/**
 * andC(...cs)：标量合取（Phase 1 最小实现）。
 * prim 一致（缺省 prim 视为无 prim 约束、可与任意 prim 合并）→ preds 拼接；
 * prim 不一致或任一含 fields/element/members/fn → throw。
 */
/**
 * andC(...cs)：合取。
 *
 * ABS-11：非标量形态也支持（shape∧shape 字段级、array∧array 元素级、
 * union∧union 成员交叉、fn∧fn 参数/返回位）。**矛盾才冲突**：
 * - prim 不一致 / 结构型与非结构型 prim 冲突 / binder 异名 ⇒ throw
 *   （调用方转 `nudo:contract-conflict`）；
 * - 合不了的形态（ref / relational）同样显式 throw（不静默丢义务）。
 * `lazy` 先解一层（issue #120 口径）。
 */
export function andC(
  ...cs: (NudoConstraint | ConstraintBuilder)[]
): ConstraintBuilder {
  if (cs.length === 0)
    throw new Error("nudo and(): at least one constraint is required");
  let acc: NudoConstraint | undefined;
  for (const c of cs) {
    if (!isConstraint(c))
      throw new Error("nudo: expected a constraint value (number()/string()/… or a combinator)");
    const plain = derefConstraint(c);
    assertNoDeprecation(plain, "andC constraint");
    acc = acc === undefined ? plain : andTwo(acc, plain);
  }
  const out = acc!;
  return makeBuilder(out.prim, [...out.preds], innerData(out));
}

// --- 合取归并（andTwo / andTwoCore / scalarAnd） -------------------------------------
/**
 * 两个约束的合取（ABS-11 结构合取核心）。
 *
 * 形态分派顺序：binder/ref/relational（不参与合取 → conflict）→
 * shape / array / union / fn（结构级递归）→ 单侧结构 + 谓词 → 标量。
 */
function andTwo(a: NudoConstraint, b: NudoConstraint): NudoConstraint {
  const ra = isReadonlyFlag(a);
  const rb = isReadonlyFlag(b);
  if (ra !== rb) {
    throw new Error(
      "nudo and(): readonly modifier must agree on both sides of a conjunction",
    );
  }
  const aa = ra ? stripReadonlyFlag(a) : a;
  const bb = rb ? stripReadonlyFlag(b) : b;
  const out = andTwoCore(aa, bb);
  return ra ? { ...out, readonly: true } : out;
}

function andTwoCore(a: NudoConstraint, b: NudoConstraint): NudoConstraint {
  // binder / ref / relational：合取语义未定义（异名 / 异形态 = conflict）
  if (
    a.klass !== undefined ||
    b.klass !== undefined
  ) {
    throw new Error(
      "nudo and(): klass() class contracts cannot be conjoined with other constraints",
    );
  }
  if (
    a.binder !== undefined ||
    a.ref !== undefined ||
    a.relational !== undefined ||
    b.binder !== undefined ||
    b.ref !== undefined ||
    b.relational !== undefined
  ) {
    if (
      a.binder !== undefined &&
      a.binder === b.binder &&
      a.ref === undefined &&
      b.ref === undefined &&
      a.relational === undefined &&
      b.relational === undefined
    ) {
      const { binder: name, ...restA } = a;
      const { binder: _b, ...restB } = b;
      return { ...andTwo(restA as NudoConstraint, restB as NudoConstraint), binder: name };
    }
    throw new Error(
      "nudo and(): bind/ref/rel constraints cannot be conjoined with a different binder form (keep them as standalone slots or reuse the same bind name)",
    );
  }
  // 结构型 × 结构型（不同 kind 不可合取：shape × array / shape × fn …）
  const kindOf = (c: NudoConstraint): string | undefined =>
    c.fields || c.index ? "shape"
    : c.element ? "array"
    : c.tuple ? "tuple"
    : c.brand ? "brand"
    : c.eff ? "eff"
    : c.members ? "union"
    : c.fn ? "fn"
    : undefined;
  const ka = kindOf(a);
  const kb = kindOf(b);
  if (ka !== undefined && kb !== undefined && ka !== kb && ka !== "union" && kb !== "union") {
    throw new Error(
      `nudo and(): cannot conjoin structural forms ${ka} × ${kb} (different shapes)`,
    );
  }
  // 结构型 × 结构型
  if ((a.fields || a.index || b.fields || b.index) && !a.members && !b.members) {
    assertNoPrimOnStructure(a, "shape");
    assertNoPrimOnStructure(b, "shape");
    const fields: Record<string, NudoField> = Object.create(null);
    for (const [k, f] of Object.entries(a.fields ?? {})) fields[k] = f;
    for (const [k, g] of Object.entries(b.fields ?? {})) {
      const prev = fields[k];
      if (prev) {
        if ((prev.readonly === true) !== (g.readonly === true)) {
          throw new Error(
            `nudo and(): readonly field modifier disagrees for field ${JSON.stringify(k)}`,
          );
        }
        fields[k] = {
          constraint: andTwo(prev.constraint, g.constraint),
          optional: prev.optional === true || g.optional === true,
          ...(prev.readonly === true ? { readonly: true } : {}),
        };
      } else {
        fields[k] = g;
      }
    }
    let index = a.index ?? b.index;
    if (a.index && b.index) {
      const ka = a.index.key;
      const kb = b.index.key;
      if (
        ka.prim === undefined ||
        kb.prim === undefined ||
        ka.prim !== kb.prim ||
        ka.preds.length > 0 ||
        kb.preds.length > 0
      ) {
        throw new Error(
          "nudo and(): record/index signatures require the same bare primitive key constraint (string() or number())",
        );
      }
      index = { key: ka, value: andTwo(a.index.value, b.index.value) };
    }
    const { fields: _af, index: _ai, ...restA } = a;
    const { fields: _bf, index: _bi, ...restB } = b;
    const merged = scalarAnd(restA as NudoConstraint, restB as NudoConstraint);
    return {
      ...merged,
      ...(Object.keys(fields).length > 0 ? { fields } : {}),
      ...(index !== undefined ? { index } : {}),
    };
  }
  if (a.element || b.element) {
    if (a.element && b.element) {
      assertNoPrimOnStructure(a, "array");
      assertNoPrimOnStructure(b, "array");
      return scalarAnd(
        { ...a, element: andTwo(a.element, b.element) },
        { ...b, element: undefined },
      );
    }
    return shapeWithScalar(a.element ? a : b, a.element ? b : a);
  }
  if (a.tuple || b.tuple) {
    if (a.tuple && b.tuple) {
      assertNoPrimOnStructure(a, "tuple");
      assertNoPrimOnStructure(b, "tuple");
      const ta = a.tuple;
      const tb = b.tuple;
      const sameHoles =
        (ta.holes?.length ?? 0) === (tb.holes?.length ?? 0) &&
        (ta.holes ?? []).every((h, i) => h === (tb.holes ?? [])[i]);
      if (ta.elements.length !== tb.elements.length || !sameHoles) {
        throw new Error(
          "nudo and(): cannot conjoin tuple constraints with different fixed layouts (elements/holes)",
        );
      }
      if (ta.rest !== undefined && tb.rest !== undefined) {
        const elements = ta.elements.map((el, i) => andTwo(el, tb.elements[i]!));
        const rest = andTwo(ta.rest, tb.rest);
        return scalarAnd(
          {
            ...a,
            tuple: {
              elements,
              rest,
              ...(ta.holes !== undefined ? { holes: [...ta.holes] } : {}),
            },
          },
          { ...b, tuple: undefined },
        );
      }
      // 无 rest 的一侧要求精确长度 ⇒ 交集只保留固定前缀（rest 不使用）
      const elements = ta.elements.map((el, i) => andTwo(el, tb.elements[i]!));
      return scalarAnd(
        {
          ...a,
          tuple: {
            elements,
            ...(ta.holes !== undefined ? { holes: [...ta.holes] } : {}),
          },
        },
        { ...b, tuple: undefined },
      );
    }
    return shapeWithScalar(a.tuple ? a : b, a.tuple ? b : a);
  }
  if (a.brand || b.brand) {
    if (a.brand && b.brand) {
      assertNoPrimOnStructure(a, "brand");
      assertNoPrimOnStructure(b, "brand");
      if (a.brand.name !== b.brand.name) {
        throw new Error(
          `nudo and(): cannot conjoin brand(${JSON.stringify(a.brand.name)}) with brand(${JSON.stringify(b.brand.name)})`,
        );
      }
      return scalarAnd(
        {
          ...a,
          brand: { name: a.brand.name, shape: andTwo(a.brand.shape, b.brand.shape) },
        },
        { ...b, brand: undefined },
      );
    }
    return shapeWithScalar(a.brand ? a : b, a.brand ? b : a);
  }
  if (a.eff || b.eff) {
    if (a.eff && b.eff) {
      assertNoPrimOnStructure(a, "eff");
      assertNoPrimOnStructure(b, "eff");
      if (a.eff.kind !== b.eff.kind) {
        throw new Error(
          `nudo and(): cannot conjoin eff(${JSON.stringify(a.eff.kind)}) with eff(${JSON.stringify(b.eff.kind)})`,
        );
      }
      return scalarAnd(
        {
          ...a,
          eff: { kind: a.eff.kind, inner: andTwo(a.eff.inner, b.eff.inner) },
        },
        { ...b, eff: undefined },
      );
    }
    return shapeWithScalar(a.eff ? a : b, a.eff ? b : a);
  }
  if (a.members || b.members) {
    if (a.members && b.members) {
      if (a.members.length * b.members.length > 16) {
        throw new Error(
          "nudo and(): union × union conjunction would exceed 16 members — narrow one side first",
        );
      }
      const members: NudoConstraint[] = [];
      for (const x of a.members) for (const y of b.members) members.push(andTwo(x, y));
      return scalarAnd(
        { ...a, members },
        { ...b, members: undefined },
      );
    }
    // 单侧 union：把另一侧合到每个成员上（等价于分配律）
    const u = a.members ? a : b;
    const other = a.members ? b : a;
    if (other.prim || other.fields || other.index || other.element || other.tuple || other.brand || other.eff || other.fn) {
      throw new Error(
        "nudo and(): union × non-scalar form is not supported — narrow the union first",
      );
    }
    return {
      ...u,
      preds: [...u.preds, ...other.preds],
      isOptional: u.isOptional === true && other.isOptional === true,
    };
  }
  if (a.fn || b.fn) {
    if (a.fn && b.fn) {
      assertNoPrimOnStructure(a, "fn");
      assertNoPrimOnStructure(b, "fn");
      if (
        (a.fn.overloads !== undefined && a.fn.overloads.length > 0) ||
        (b.fn.overloads !== undefined && b.fn.overloads.length > 0)
      ) {
        throw new Error(
          "nudo and(): conjoining fn() constraints with overloads is not supported — keep one overload set per slot",
        );
      }
      // 形参表无原型：__proto__ 键不落原型 setter
      const params: Record<string, NudoConstraint> = Object.create(null);
      for (const [k, v] of Object.entries(a.fn.params)) params[k] = v;
      for (const [k, v] of Object.entries(b.fn.params)) {
        params[k] = params[k] === undefined ? v : andTwo(params[k]!, v);
      }
      validateFnParams(params, "and()");
      const returns =
        a.fn.returns !== undefined && b.fn.returns !== undefined
          ? andTwo(a.fn.returns, b.fn.returns)
          : (a.fn.returns ?? b.fn.returns);
      const throwsC =
        a.fn.throws !== undefined && b.fn.throws !== undefined
          ? toPlainConstraint(union(a.fn.throws, b.fn.throws))
          : (a.fn.throws ?? b.fn.throws);
      if (a.fn.escape !== undefined && b.fn.escape !== undefined && a.fn.escape !== b.fn.escape) {
        throw new Error("nudo and(): conflicting fn() escape markers (skip vs opaque)");
      }
      const escape = a.fn.escape ?? b.fn.escape;
      return scalarAnd(
        {
          ...a,
          fn: {
            params,
            ...(returns !== undefined ? { returns } : {}),
            ...(throwsC !== undefined ? { throws: throwsC } : {}),
            ...(escape !== undefined ? { escape } : {}),
          },
        },
        { ...b, fn: undefined },
      );
    }
    return shapeWithScalar(a.fn ? a : b, a.fn ? b : a);
  }
  return scalarAnd(a, b);
}

/**
 * 单侧结构 + 另一侧（标量 / 谓词）的合取：
 * - 另一侧带 prim 且与结构型不相容（obj/arr/fn）⇒ conflict；
 * - 另一侧只有 preds / int / optional ⇒ 并到结构节点自身（数组长度界等）。
 */
function shapeWithScalar(
  structural: NudoConstraint,
  other: NudoConstraint,
): NudoConstraint {
  if (other.prim !== undefined) {
    throw new Error(
      `nudo and(): structural constraint (shape/array/fn) cannot be conjoined with prim ${other.prim}`,
    );
  }
  if (other.members) {
    throw new Error(
      "nudo and(): union × non-scalar form is not supported — narrow the union first",
    );
  }
  if (other.fields || other.index || other.element || other.tuple || other.brand || other.eff || other.fn) {
    throw new Error(
      "nudo and(): structural constraint forms cannot be conjoined with different structural forms",
    );
  }
  return {
    ...structural,
    preds: [...structural.preds, ...other.preds],
    ...(other.isOptional === true ? {} : { isOptional: false }),
  };
}

/** 结构型节点不得携带 prim（obj/arr/fn 与 number 矛盾 ⇒ conflict） */
function assertNoPrimOnStructure(c: NudoConstraint, form: string): void {
  if (c.prim !== undefined) {
    throw new Error(
      `nudo and(): ${form} constraint cannot carry prim ${c.prim} (structurally impossible)`,
    );
  }
}

/** 结构位之外的标量/谓词合并（prim 一致才允许；preds 并集） */
function scalarAnd(a: NudoConstraint, b: NudoConstraint): NudoConstraint {
  if (a.prim !== undefined && b.prim !== undefined && a.prim !== b.prim) {
    throw new Error(`nudo and(): inconsistent prim (${a.prim} vs ${b.prim})`);
  }
  return {
    __nudoConstraint: true,
    ...(a.prim ?? b.prim ? { prim: a.prim ?? b.prim } : {}),
    preds: [...a.preds, ...b.preds],
    ...(a.fields ?? b.fields ? { fields: a.fields ?? b.fields } : {}),
    ...(a.index ?? b.index ? { index: a.index ?? b.index } : {}),
    ...(a.element ?? b.element ? { element: a.element ?? b.element } : {}),
    ...(a.members ?? b.members ? { members: a.members ?? b.members } : {}),
    ...(a.fn ?? b.fn ? { fn: a.fn ?? b.fn } : {}),
    ...(a.tuple ?? b.tuple ? { tuple: a.tuple ?? b.tuple } : {}),
    ...(a.brand ?? b.brand ? { brand: a.brand ?? b.brand } : {}),
    ...(a.eff ?? b.eff ? { eff: a.eff ?? b.eff } : {}),
    ...(a.lazy ?? b.lazy ? { lazy: a.lazy ?? b.lazy } : {}),
    ...(isIntFlag(a) || isIntFlag(b) ? { int: true } : {}),
    // 合取的可选性：两侧都可省才可省
    ...(a.isOptional === true && b.isOptional === true ? { isOptional: true } : {}),
  };
}

// --- 投影构建器（partial / pick / omit） ----------------------------------------------
/**
 * partial(c)：shape 全字段变可选；非 shape throw（lazy 包装先解一层）。
 *
 * 写侧用**无原型字段表**（Bug 1027）：partial 是「读旧表 ⇒ 写新表」，
 * 若新表是普通对象，字段名 `__proto__` 会被原型 setter 吞掉 ⇒ 经 partial
 * 转一道仍二次吞键 ⇒ 契约被削弱成空 shape。
 */
export function partial(c: NudoConstraint | ConstraintBuilder): ConstraintBuilder {
  if (!isConstraint(c))
    throw new Error("nudo partial(): only shape(...) constraints are accepted");
  const d = derefConstraint(c);
  if (!d.fields)
    throw new Error("nudo partial(): only shape(...) constraints are accepted");
  assertNoDeprecation(d, "partial() input");
  assertNoNestedKlass(d, "partial() input");
  const fields: Record<string, NudoField> = Object.create(null);
  for (const [k, f] of Object.entries(d.fields)) {
    fields[k] = {
      constraint: { ...toPlainConstraint(f.constraint), isOptional: true },
      optional: true,
      ...(f.readonly ? { readonly: true } : {}),
    };
  }
  assertFieldTableIntact("partial", Object.keys(d.fields).length, fields);
  // Bug 209：partial 是**纯结构变换**（字段全可选）⇒ **被包进去的那个 shape
  // 自身的可选性必须保留**（此前只搬 fields ⇒ `d.isOptional` 被丢弃 ⇒
  // `shape({ s: partial(shape({…}).optional()) })` 的 `s` 变必填 ⇒ 契约被
  // 静默收紧 ⇒ 合法调用被判违约（假红）+ 签名 / dts 少一个 `?`）。
  return makeBuilder(d.prim, d.preds, {
    fields,
    ...(d.index ? { index: d.index } : {}),
    ...(d.isOptional ? { optional: true } : {}),
  });
}

/** 值的可读描述（DSL 诊断用；不外泄宿主原文） */
export function describeValue(v: unknown): string {
  if (typeof v === "string") return JSON.stringify(v);
  if (v === null) return "null";
  if (v === undefined) return "undefined";
  if (Array.isArray(v)) return `an array (${v.length} item(s))`;
  return typeof v;
}

/**
 * keys 实参形态校验（Bug 358）：必须是**字符串数组**。
 * 字符串可迭代 ⇒ `for...of` / `new Set(keys)` 会把它当字符列表逐字迭代：
 * pick 把契约**放松成空**（假绿），omit 让约束**变严**（假红），两向都错且零诊断。
 * 这里显式 throw，给出 Nudo 原生诊断（不是宿主的 "is not iterable" TypeError）。
 */
function assertKeysArray(who: string, keys: unknown): string[] {
  if (!Array.isArray(keys)) {
    throw new Error(
      `nudo ${who}(): keys must be an array of strings, got ${describeValue(keys)} (a bare string is iterated character by character)`,
    );
  }
  for (const k of keys) {
    if (typeof k !== "string") {
      throw new Error(
        `nudo ${who}(): keys must be an array of strings, got ${describeValue(k)} inside the array`,
      );
    }
  }
  return keys as string[];
}

/**
 * pick(c, keys)：shape 子形状（不存在的 key 忽略）；非 shape throw（lazy 包装先解一层）。
 *
 * 字段读取用**自有属性**判定（Bug 347）：`d.fields[k]` 沿原型链读，
 * "constructor" / "toString" 会命中 Object.prototype 成员并被当成字段塞进
 * 新字段表 ⇒ 后续读 `f.constraint` 拿到 undefined ⇒ contract / export 面裸崩、
 * check 面静默作废整条契约。
 */
export function pick(
  c: NudoConstraint | ConstraintBuilder,
  keys: string[],
): ConstraintBuilder {
  if (!isConstraint(c))
    throw new Error("nudo pick(): only shape(...) constraints are accepted");
  const d = derefConstraint(c);
  if (!d.fields)
    throw new Error("nudo pick(): only shape(...) constraints are accepted");
  assertNoDeprecation(d, "pick() input");
  assertNoNestedKlass(d, "pick() input");
  const wanted = assertKeysArray("pick", keys);
  // 无原型字段表（Bug 1027）：pick 是「读旧表 ⇒ 写新表」，新表若是普通
  // 对象，字段名 `__proto__` 会被原型 setter 吞掉 ⇒ 契约被削弱成空 shape。
  const fields: Record<string, NudoField> = Object.create(null);
  let kept = 0;
  for (const k of wanted) {
    if (!Object.hasOwn(d.fields, k)) continue;
    const f = d.fields[k];
    if (!f) continue;
    fields[k] = f;
    kept++;
  }
  assertFieldTableIntact("pick", kept, fields);
  // Bug 209：pick 是**纯结构变换**（选子集）⇒ 被包进去的 shape 自身的
  // 可选性必须保留（此前只搬 fields ⇒ `d.isOptional` 被丢弃 ⇒ 契约被静默
  // 收紧 ⇒ 合法调用被判违约（假红）+ 签名 / dts 少一个 `?`）。
  return makeBuilder(d.prim, d.preds, {
    fields,
    ...(d.index ? { index: d.index } : {}),
    ...(d.isOptional ? { optional: true } : {}),
  });
}

/**
 * omit(c, keys)：shape 去字段；非 shape throw（lazy 包装先解一层）。
 *
 * 写侧用**无原型字段表**（Bug 1027）：omit 是「读旧表 ⇒ 写新表」，
 * 若新表是普通对象，字段名 `__proto__` 会被原型 setter 吞掉 ⇒ 经 omit
 * 转一道仍二次吞键 ⇒ 契约被削弱成空 shape。
 */
export function omit(
  c: NudoConstraint | ConstraintBuilder,
  keys: string[],
): ConstraintBuilder {
  if (!isConstraint(c))
    throw new Error("nudo omit(): only shape(...) constraints are accepted");
  const d = derefConstraint(c);
  if (!d.fields)
    throw new Error("nudo omit(): only shape(...) constraints are accepted");
  assertNoDeprecation(d, "omit() input");
  assertNoNestedKlass(d, "omit() input");
  const drop = new Set(assertKeysArray("omit", keys));
  const fields: Record<string, NudoField> = Object.create(null);
  let kept = 0;
  for (const [k, f] of Object.entries(d.fields)) {
    if (drop.has(k)) continue;
    fields[k] = f;
    kept++;
  }
  assertFieldTableIntact("omit", kept, fields);
  // Bug 209：omit 是**纯结构变换**（删字段）⇒ 被包进去的 shape 自身的
  // 可选性必须保留（此前只搬 fields ⇒ `d.isOptional` 被丢弃 ⇒ 契约被静默
  // 收紧 ⇒ 合法调用被判违约（假红）+ 签名 / dts 少一个 `?`）。
  return makeBuilder(d.prim, d.preds, {
    fields,
    ...(d.index ? { index: d.index } : {}),
    ...(d.isOptional ? { optional: true } : {}),
  });
}

// --- 约束相等性与辅助 ------------------------------------------------------------------
/** 浅去可选标记（结构比较 / 投影辅助；不修改原约束）。 */
export function clearOptionalMarker(c: NudoConstraint): NudoConstraint {
  if (c.isOptional !== true) return c;
  const { isOptional: _o, ...rest } = c;
  return rest as NudoConstraint;
}

/**
 * 约束数据结构等价（用于重复 bind 兼容判断与宏结果去重）。
 * `lazy` 只按 thunk 身份比较；builder 方法位不参与。
 */
export function sameNudoConstraint(
  a: NudoConstraint,
  b: NudoConstraint,
  seen: Map<NudoConstraint, NudoConstraint> = new Map(),
): boolean {
  if (a === b) return true;
  if (seen.get(a) === b) return true;
  if (a.__nudoConstraint !== true || b.__nudoConstraint !== true) return false;
  seen.set(a, b);
  if (a.lazy !== undefined || b.lazy !== undefined) return a.lazy === b.lazy;
  if ((a.prim ?? null) !== (b.prim ?? null)) return false;
  if (a.preds.length !== b.preds.length) return false;
  for (let i = 0; i < a.preds.length; i++) {
    if (!predEquals(a.preds[i]!, b.preds[i]!)) return false;
  }
  if ((a.isOptional === true) !== (b.isOptional === true)) return false;
  if (isIntFlag(a) !== isIntFlag(b)) return false;
  if (isReadonlyFlag(a) !== isReadonlyFlag(b)) return false;
  if ((a.binder ?? null) !== (b.binder ?? null)) return false;
  if ((a.ref === undefined) !== (b.ref === undefined)) return false;
  if (a.ref && b.ref) {
    if (a.ref.name !== b.ref.name) return false;
    const ap = a.ref.path ?? [];
    const bp = b.ref.path ?? [];
    if (ap.length !== bp.length || ap.some((seg, i) => seg !== bp[i])) return false;
  }
  if ((a.relational === undefined) !== (b.relational === undefined)) return false;
  if (a.relational && b.relational) {
    if (a.relational.rel !== b.relational.rel) return false;
    if (!termEquals(a.relational.term, b.relational.term)) return false;
  }
  const af = a.fields;
  const bf = b.fields;
  if ((af === undefined) !== (bf === undefined)) return false;
  if (af && bf) {
    const ak = Object.keys(af).sort();
    const bk = Object.keys(bf).sort();
    if (ak.length !== bk.length || ak.some((k, i) => k !== bk[i])) return false;
    for (const k of ak) {
      const fa = af[k]!;
      const fb = bf[k]!;
      if ((fa.optional === true) !== (fb.optional === true)) return false;
      if ((fa.readonly === true) !== (fb.readonly === true)) return false;
      if (!sameNudoConstraint(fa.constraint, fb.constraint, seen)) return false;
    }
  }
  if ((a.index === undefined) !== (b.index === undefined)) return false;
  if (a.index && b.index) {
    if (!sameNudoConstraint(a.index.key, b.index.key, seen)) return false;
    if (!sameNudoConstraint(a.index.value, b.index.value, seen)) return false;
  }
  if ((a.element === undefined) !== (b.element === undefined)) return false;
  if (a.element && b.element && !sameNudoConstraint(a.element, b.element, seen)) return false;
  if ((a.members === undefined) !== (b.members === undefined)) return false;
  if (a.members && b.members) {
    if (a.members.length !== b.members.length) return false;
    for (let i = 0; i < a.members.length; i++) {
      if (!sameNudoConstraint(a.members[i]!, b.members[i]!, seen)) return false;
    }
  }
  if ((a.tuple === undefined) !== (b.tuple === undefined)) return false;
  if (a.tuple && b.tuple) {
    if (a.tuple.elements.length !== b.tuple.elements.length) return false;
    for (let i = 0; i < a.tuple.elements.length; i++) {
      if (!sameNudoConstraint(a.tuple.elements[i]!, b.tuple.elements[i]!, seen)) return false;
    }
    if ((a.tuple.rest === undefined) !== (b.tuple.rest === undefined)) return false;
    if (a.tuple.rest && b.tuple.rest && !sameNudoConstraint(a.tuple.rest, b.tuple.rest, seen)) {
      return false;
    }
    const ah = a.tuple.holes ?? [];
    const bh = b.tuple.holes ?? [];
    if (ah.length !== bh.length || ah.some((h, i) => h !== bh[i])) return false;
  }
  if ((a.brand === undefined) !== (b.brand === undefined)) return false;
  if (a.brand && b.brand) {
    if (a.brand.name !== b.brand.name) return false;
    if (!sameNudoConstraint(a.brand.shape, b.brand.shape, seen)) return false;
  }
  if ((a.eff === undefined) !== (b.eff === undefined)) return false;
  if (a.eff && b.eff) {
    if (a.eff.kind !== b.eff.kind) return false;
    if (!sameNudoConstraint(a.eff.inner, b.eff.inner, seen)) return false;
  }
  if ((a.fn === undefined) !== (b.fn === undefined)) return false;
  if (a.fn && b.fn && !sameFnConstraint(a.fn, b.fn, seen)) return false;
  if ((a.klass === undefined) !== (b.klass === undefined)) return false;
  if (a.klass && b.klass) {
    if (a.klass.name !== b.klass.name) return false;
    if ((a.klass.ctorInherited === true) !== (b.klass.ctorInherited === true)) return false;
    if (!sameNudoConstraint(a.klass.instance, b.klass.instance, seen)) return false;
    if (!sameFnConstraint(a.klass.ctor, b.klass.ctor, seen)) return false;
    const as = a.klass.statics ?? {};
    const bs = b.klass.statics ?? {};
    const ak = Object.keys(as).sort();
    const bk = Object.keys(bs).sort();
    if (ak.length !== bk.length || ak.some((k, i) => k !== bk[i])) return false;
    for (const k of ak) {
      if (!sameNudoConstraint(as[k]!, bs[k]!, seen)) return false;
    }
    if ((a.klass.extends === undefined) !== (b.klass.extends === undefined)) return false;
    if (
      a.klass.extends !== undefined &&
      b.klass.extends !== undefined &&
      !sameNudoConstraint(
        { __nudoConstraint: true, preds: [], klass: a.klass.extends },
        { __nudoConstraint: true, preds: [], klass: b.klass.extends },
        seen,
      )
    ) {
      return false;
    }
  }
  return true;
}

function sameFnConstraint(
  a: NonNullable<NudoConstraint["fn"]>,
  b: NonNullable<NudoConstraint["fn"]>,
  seen: Map<NudoConstraint, NudoConstraint>,
): boolean {
  if (a.escape !== b.escape) return false;
  const ak = Object.keys(a.params);
  const bk = Object.keys(b.params);
  if (ak.length !== bk.length || ak.some((k, i) => k !== bk[i])) return false;
  for (const k of ak) {
    if (!sameNudoConstraint(a.params[k]!, b.params[k]!, seen)) return false;
  }
  if ((a.returns === undefined) !== (b.returns === undefined)) return false;
  if (a.returns && b.returns && !sameNudoConstraint(a.returns, b.returns, seen)) return false;
  if ((a.throws === undefined) !== (b.throws === undefined)) return false;
  if (a.throws && b.throws && !sameNudoConstraint(a.throws, b.throws, seen)) return false;
  const ao = a.overloads ?? [];
  const bo = b.overloads ?? [];
  if (ao.length !== bo.length) return false;
  for (let i = 0; i < ao.length; i++) {
    if (!sameFnConstraint(ao[i]!, bo[i]!, seen)) return false;
  }
  return true;
}

/**
 * lit(v) 形态提取：prim + 唯一 eq(self, v)（and 展平一层）。
 * 非字面量形态 → { ok: false }。
 * ok:true 时 v 可为 undefined（lit(undefined) 合法，不得与「无字面量」混同）。
 */
export function memberLitValue(m: NudoConstraint):
  | { ok: true; v: number | string | boolean | null | undefined }
  | { ok: false } {
  const leaves: Pred[] = [];
  const visit = (p: Pred): void => {
    if (p.op === "and") {
      p.args.forEach(visit);
      return;
    }
    leaves.push(p);
  };
  m.preds.forEach(visit);
  if (leaves.length !== 1) return { ok: false };
  const p = leaves[0]!;
  if (p.op !== "eq") return { ok: false };
  if (p.a.op === "var" && p.b.op === "lit") {
    return { ok: true, v: p.b.value as number | string | boolean | null | undefined };
  }
  if (p.b.op === "var" && p.a.op === "lit") {
    return { ok: true, v: p.a.value as number | string | boolean | null | undefined };
  }
  return { ok: false };
}

// --- throws kind 推导 ------------------------------------------------------------
/**
 * fn(..., { throws }) / throws 约束 → 申报的 throws 类型名。
 * `"Error"` / `lit("Error")` / brand / union 成员 / `*` 全收。
 *
 * Bug 208：**字符串字面量的 kind 名按分隔符拆分**（`,` / 空白 / `|`）——
 * 与指令面 `@nudo:throws` 的切分口径**同源**（`directive-scan.ts` 的
 * `scanThrowsDecl` 用同一个分隔符集 `/[,\s|]+/`）。
 * 此前侧车槽把整串当成**一个** kind 名（`"TypeError, RangeError"` ⇒ 一个名
 * `TypeError, RangeError`）⇒ 申报**静默失效零诊断** ⇒ L2 门禁把「已申报
 * TypeError」的代码判成「未申报」⇒ **假红**；而**完全等价**的
 * `@nudo:throws TypeError, RangeError` 与 `union("TypeError","RangeError")`
 * 都是绿的 ⇒ 同一语义两种写法结论不同。
 */
export function throwConstraintToKinds(
  c: NudoConstraint | undefined,
): string[] | "*" | undefined {
  if (!c) return undefined;
  const out = new Set<string>();
  let any = false;
  // lazy 环经 thunk 身份 seen 终止（issue #120）：union(lazy(() => self), lit("Error"))
  const seen = new Set<() => NudoConstraint | ConstraintBuilder>();
  const note = (raw: string): void => {
    if (!raw) return;
    // Bug 208：按分隔符拆（与 `scanThrowsDecl` 同口径）⇒ 一个 kind 名里
    // 不得再藏第二个错误名（整串当一名 ⇒ 声明静默失效 ⇒ L2 假红）。
    for (const part of raw
      .split(/[,\s|]+/)
      .map((s) => s.trim())
      .filter(Boolean)) {
      // BUG-120：只有文档化的 `*` 是通配。`"any"` 在指令面一直被当错误
      // 类名（永不匹配 ⇒ 假红），侧车面却静默当通配（整入口免检 ⇒ 假绿）。
      // 统一为**非法 token**：显式报错，用户改写为 `*` 或真实 kind。
      if (part === "any") {
        throw new Error(
          'nudo fn(): "any" is not a throws kind — use "*" for any thrown error, or name the error kinds (e.g. "TypeError")',
        );
      }
      if (part === "*") any = true;
      else out.add(part);
    }
  };
  const walk = (x: NudoConstraint): void => {
    if (x.lazy) {
      if (seen.has(x.lazy)) return;
      seen.add(x.lazy);
      walk(derefConstraint(x));
      return;
    }
    if (x.members) {
      for (const m of x.members) walk(m);
      return;
    }
    if (x.brand) {
      // brand("TypeError", shape(...)) 声明的 throws kind 即品牌名。
      note(x.brand.name);
      return;
    }
    if (x.tuple) {
      for (const el of x.tuple.elements) walk(el);
      if (x.tuple.rest) walk(x.tuple.rest);
      return;
    }
    if (x.eff) {
      walk(x.eff.inner);
      return;
    }
    // `"Error"` / lit("Error") → eq(self, lit)；从 preds 抠字面量名
    for (const p of x.preds) {
      if (p.op !== "eq" && p.op !== "ne") continue;
      for (const side of [p.a, p.b] as const) {
        if (side.op === "lit" && typeof side.value === "string") note(side.value);
      }
    }
  };
  walk(c);
  if (any) return "*";
  if (out.size > 0) return [...out];
  return undefined;
}

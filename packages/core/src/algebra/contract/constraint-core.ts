/**
 * algebra/contract/constraint-core.ts — 约束数据模型 / 标记位 / 链式 builder 工厂 / 叶子构建器。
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
import { and as pAnd, eq, gt, ge, lt, le, assumeFinite, startsWith, endsWith } from "../pred.ts";
import { v as termVar, lit as termLit, app as termApp, type Term } from "../term.ts";

// ABS-01：binder / ref 的名字文法与源内指令（@nudo:assume 等）同源——
// codegen-escape 是 leaf 模块，无环。
import { isJsBindingIdent } from "../format/codegen-escape.ts";

// --- 占位项与约束数据模型 ----------------------------------------------------------------
/** 模板占位项；instantiate 时换成真实参数名 */
export const SELF = "__nudo_self__";

function selfTerm(): Term {
  return termVar(SELF);
}

/** 字段访问项：u.id */
export function getTerm(obj: Term, key: string): Term {
  return termApp("get", [obj, termLit(key)]);
}

/** 长度项：length(u) */
export function lenTerm(t: Term): Term {
  return termApp("length", [t]);
}

export type NudoField = {
  constraint: NudoConstraint;
  optional?: boolean;
  /** readonly field modifier (shape field context only) */
  readonly?: boolean;
};

export type NudoConstraint = {
  readonly __nudoConstraint: true;
  readonly prim?: PrimName;
  readonly preds: Pred[];
  /** object 形状：字段名 → 嵌套约束 */
  readonly fields?: Record<string, NudoField>;
  /** object index signature：key/value 约束（record() 构建器产出） */
  readonly index?: {
    readonly key: NudoConstraint;
    readonly value: NudoConstraint;
  };
  /** shape 字段只读修饰位（仅字段上下文合法；归一化为 NudoField.readonly） */
  readonly readonly?: boolean;
  /** array 元素约束 */
  readonly element?: NudoConstraint;
  /** 整数（number 链式 .int()） */
  readonly int?: boolean;
  /** 该约束整体可选（shape 字段用；不用 optional 以免与链式方法撞名） */
  readonly isOptional?: boolean;
  /** union 成员（析取）：instantiate 为 or(...)，entry Abs 为成员 join */
  readonly members?: NudoConstraint[];
  /** 一等函数约束（fn() 构建器产出） */
  readonly fn?: NudoFnConstraint;
  /** 定长/带 rest 元组约束（tuple() 构建器产出）；holes 为固定前缀内的洞位 */
  readonly tuple?: {
    readonly elements: NudoConstraint[];
    readonly rest?: NudoConstraint;
    readonly holes?: number[];
  };
  /** 名义品牌约束（brand() 构建器产出）：名称 + 内层约束 */
  readonly brand?: {
    readonly name: string;
    readonly shape: NudoConstraint;
  };
  /** 效应容器约束（eff() 构建器产出）：Promise / Generator + 内层约束 */
  readonly eff?: {
    readonly kind: "promise" | "generator";
    readonly inner: NudoConstraint;
  };
  /**
   * 自引用模板 thunk（issue #120）：侧车以真 JS 执行，thunk 闭包引用的
   * const 在 derefConstraint 调用时已初始化——递归结构一句声明。
   * 消费端按 LAZY_TEMPLATE_DEPTH 预算展开；derefConstraint 按 thunk 记忆化。
   */
  readonly lazy?: () => NudoConstraint | ConstraintBuilder;
  /**
   * ABS-01 契约内 binder：给本槽位一个契约内别名（`bind("a", any())`），
   * 供同一条约束树里的 `ref("a")` 复用其域。作用域 = 单条约束树
   * （一个侧车导出 / 一条指令模板），跨导出不复用；同名二次 bind 保持
   * 首个绑定的域，但各自槽位的义务仍照常执法。
   */
  readonly binder?: string;
  /**
   * ABS-01 契约内 ref：复用同树 `bind` 的域；`path` 为字段投影
   * （`ref("a").at("id")`）。找不到 binder ⇒ fail-closed（加载期诊断 +
   * 实例化 throw），**不得**退化成 `any()`。
   */
  readonly ref?: { readonly name: string; readonly path?: readonly string[] };
  /**
   * 导出级弃用标记（P2.4/P2.7，`.deprecated(reason?)` 或 `fn(..., { deprecated })`，
   * escape marker 的 `deprecated` 也归一到这里）：仅根导出约束携带；
   * 属声明性元数据，不改变 Abs 域/校验义务，供 dts `@deprecated`、API hash/diff
   * 与包健康检查传播。嵌套位置（字段/形参/返回等）构造期拒绝。
   */
  readonly deprecation?: { readonly reason?: string };
  /**
   * ABS-01 依赖式关系约束（`@nudo:contract return > x` 的侧车形态
   * `rel(">", "x")`）：本槽位与外部绑定名（参数 / 顶层局部）的比较义务。
   * 只承载比较，不引入第二套类型语法。
   */
  readonly relational?: { readonly rel: "gt" | "ge" | "lt" | "le"; readonly term: Term };
  /**
   * P2.13 (approved Option A): class value / constructor signature contract
   * (`klass(name, instance, ctor?, statics?)`). Export-root only; lowered to a
   * class-value `brand(name, statics, ctor: true)` plus the `ctorSig` Abs facet.
   */
  readonly klass?: NudoKlassConstraint;
};

/** fn(params, returns?, { throws? }) 的一等函数约束形态 */
export type NudoFnConstraint = {
  params: Record<string, NudoConstraint>;
  returns?: NudoConstraint;
  throws?: NudoConstraint;
  /** P1.2.2: overload arms in declaration order (canonical face stays params/returns/throws) */
  overloads?: NudoFnConstraint[];
  /**
   * 逃生标记（侧车 `fn(..., { skip: true })` / `{ opaque: true }`）：与独立标记
   * 导出 `{ skip: true }` / `{ opaque: true }` 同义——宿主在转译期直接 stub
   * 该声明，不转译、不求值原函数体；`returns` 即声明的返回位。
   */
  escape?: "skip" | "opaque";
};

/**
 * Class value / constructor signature contract (P2.13, approved `ctorSig`
 * facet). `instance` is a normalized shape constraint (fields only);
 * `ctor` is a normalized constructor fn constraint with no return declaration
 * (the constructed instance is always `brand(name, instance)`); `statics` is a
 * normalized record of static member constraints. Inheritance is intentionally
 * absent (nominal `extends` fails closed).
 */
export type NudoKlassConstraint = {
  readonly name: string;
  readonly instance: NudoConstraint;
  readonly ctor: NudoFnConstraint;
  readonly statics?: Record<string, NudoConstraint>;
  /**
   * P2.14 single inheritance: the base klass contract (pure klass, distinct
   * name; validated at construction). Instance/static member tables are merged
   * via `klassEffectiveInstanceFields` / `klassEffectiveStatics`.
   */
  readonly extends?: NudoKlassConstraint;
  /** True when `ctor` was omitted on an extending klass and inherited from the base. */
  readonly ctorInherited?: boolean;
};

export function isConstraint(x: unknown): x is NudoConstraint {
  return (
    !!x &&
    typeof x === "object" &&
    (x as NudoConstraint).__nudoConstraint === true
  );
}

export function isNudoConstraint(x: unknown): x is NudoConstraint {
  return isConstraint(x);
}

/** 链式约束：不可变，每次 .gt() 返回新对象 */
export type ConstraintBuilder = NudoConstraint & {
  gt(n: number): ConstraintBuilder;
  ge(n: number): ConstraintBuilder;
  lt(n: number): ConstraintBuilder;
  le(n: number): ConstraintBuilder;
  /** number：要求整数 */
  int(): ConstraintBuilder;
  /**
   * number：要求有限数（非 NaN / ±Infinity）。
   *
   * 也是关系**补集**断言的证据门：`if (x < 1) return …` 的后续路径只有在
   * `x` 可证非 NaN 时才能断言 `x >= 1`（否则会排除 `x = NaN`，假绿）。
   * 数值界（`.ge()` / `.le()` …）本身就排除 NaN，因此 `.finite()` 只对
   * 无界 `number()` 是必需的。语义 = `Number.isFinite`（Issue #185）。
   */
  finite(): ConstraintBuilder;
  /** string：长度下界 */
  min(n: number): ConstraintBuilder;
  /** string：长度上界 */
  max(n: number): ConstraintBuilder;
  /** string：精确长度 */
  length(n: number): ConstraintBuilder;
  /** string：前缀模式（P1.2.8；check 字面量判定 / dts 模板字面量类型 / 校验器只查 string 域） */
  startsWith(prefix: string): ConstraintBuilder;
  /** string：后缀模式（P1.2.8） */
  endsWith(suffix: string): ConstraintBuilder;
  /**
   * 界平移：term 平移 n 后重写常数界（x>0 ⇒ x+n>n）。
   * 仅数值标量界链合法；length 界 / shape / array / union / fn → throw。
   */
  shift(n: number): ConstraintBuilder;
  /** 字段可选（仅在 shape 内有意义） */
  optional(): ConstraintBuilder;
  /** 字段只读（仅 shape 字段上下文合法） */
  readonly(): ConstraintBuilder;
  /**
   * ABS-01：ref 的路径投影（`ref("a").at("id")`）——只对 `ref(...)` 构建器
   * 合法（其余形态 throw）。路径段是字段名。
   */
  at(...path: string[]): ConstraintBuilder;
  /**
   * 导出级弃用标记（P2.4）：`fn(...).deprecated("use newApi")`。只允许出现在
   * 导出根约束（嵌套进 shape/fn 字段/形参/返回等 ⇒ 构造期 throw）；不改变
   * 推断/校验域，只进入 dts `@deprecated`、包 API hash/diff 与健康检查。
   */
  deprecated(reason?: string): ConstraintBuilder;
};

/** 构建器嵌套实参统一输入面（约束 / builder / 字面量） */
export type ConstraintInput =
  | NudoConstraint
  | ConstraintBuilder
  | number
  | string
  | boolean
  | null
  | undefined;

// --- 标记位、flags 与归一化辅助 ----------------------------------------------------------
/** 已链 .int() 的 builder 对象（int 数据标志与链式方法同名，WeakSet 承载） */
const intFlaggedBuilders = new WeakSet<object>();

/** 已链 .readonly() 的 builder（readonly 方法名会覆盖数据位；WeakSet 承载） */
const readonlyFlaggedBuilders = new WeakSet<object>();

/**
 * builder 与纯数据形态统一的 int 标志读取：纯数据看 `int === true`，
 * builder（int 是链式方法）查 WeakSet。toPlainConstraint 归一化后只剩前者。
 */
export function isIntFlag(c: NudoConstraint): boolean {
  return c.int === true || intFlaggedBuilders.has(c as object);
}

/** builder 与纯数据形态统一的 readonly 标志读取 */
export function isReadonlyFlag(c: NudoConstraint): boolean {
  return c.readonly === true || readonlyFlaggedBuilders.has(c as object);
}

export function assertNoReadonly(c: NudoConstraint, ctx: string): void {
  if (!isReadonlyFlag(c)) return;
  // readonly is valid on shape fields (normalized to NudoField.readonly) and on
  // array() / tuple() constraint roots (projection metadata + check write gate).
  if (c.element !== undefined || c.tuple !== undefined) return;
  throw new Error(
    `nudo ${ctx}: .readonly() is only supported on shape fields and array()/tuple() constraints (e.g. shape({ x: number().readonly() }), array(number()).readonly())`,
  );
}

const DEPRECATION_REASON_MAX_CHARS = 512;

function normalizeDeprecationReason(reason: unknown): { readonly reason?: string } {
  if (reason === undefined) return {};
  if (typeof reason !== "string") {
    throw new Error(
      `nudo deprecated(): reason must be a string when provided, got ${typeof reason}`,
    );
  }
  const trimmed = reason.trim();
  if (trimmed.length > DEPRECATION_REASON_MAX_CHARS) {
    throw new Error(
      `nudo deprecated(): reason exceeds ${DEPRECATION_REASON_MAX_CHARS} characters`,
    );
  }
  return trimmed.length > 0 ? { reason: trimmed } : {};
}

export function normalizeDeprecationFlag(value: unknown, ctx: string): { readonly reason?: string } {
  if (value === true) return {};
  if (typeof value === "string") return normalizeDeprecationReason(value);
  throw new Error(`nudo ${ctx}: deprecated must be true or a string reason when provided, got ${typeof value}`);
}

/** `.deprecated()` 只允许挂在导出根约束上——嵌套进字段/形参等一律拒绝 */
export function assertNoDeprecation(c: NudoConstraint, ctx: string): void {
  if (c.deprecation !== undefined) {
    throw new Error(
      `nudo ${ctx}: .deprecated() is only supported on export root constraints (apply it after building the export constraint)`,
    );
  }
}

/** P2.13: `klass()` is export-root only (nested class-value contracts are rejected). */
export function assertNoNestedKlass(c: NudoConstraint, ctx: string): void {
  if (c.klass !== undefined) {
    throw new Error(
      `nudo ${ctx}: klass() class contracts are only supported as export-root constraints (nested class values are not supported)`,
    );
  }
}

export function stripReadonlyFlag(c: NudoConstraint): NudoConstraint {
  if (!isReadonlyFlag(c)) return c;
  const { readonly: _r, ...rest } = c;
  return rest as NudoConstraint;
}

/**
 * 数值界实参守卫（issue #152 脚枪）：`.le("max")` 等变量引用此前静默产出
 * le(self, lit("max")) 字符串字面量 pred（不报错也不参与证明）——显式 throw。
 */
function finiteBoundArg(method: string, n: number): number {
  if (typeof n !== "number" || !Number.isFinite(n)) {
    const shown = typeof n === "string" ? JSON.stringify(n) : String(n);
    throw new Error(
      `nudo ${method}(): finite numeric bound expected, got ${shown} — variable references are not supported; express cross-variable lemmas with @nudo:assume (issue #152)`,
    );
  }
  return n;
}

// --- 链式 builder 工厂 -------------------------------------------------------------
export function makeBuilder(
  prim: PrimName | undefined,
  preds: Pred[],
  extra?: {
    fields?: Record<string, NudoField>;
    index?: { readonly key: NudoConstraint; readonly value: NudoConstraint };
    readonly?: boolean;
    element?: NudoConstraint;
    int?: boolean;
    optional?: boolean;
    members?: NudoConstraint[];
    fn?: NudoFnConstraint;
    tuple?: { readonly elements: NudoConstraint[]; readonly rest?: NudoConstraint; readonly holes?: number[] };
    brand?: { readonly name: string; readonly shape: NudoConstraint };
    eff?: { readonly kind: "promise" | "generator"; readonly inner: NudoConstraint };
    lazy?: () => NudoConstraint | ConstraintBuilder;
    binder?: string;
    ref?: { readonly name: string; readonly path?: readonly string[] };
    relational?: { readonly rel: "gt" | "ge" | "lt" | "le"; readonly term: Term };
    deprecation?: { readonly reason?: string };
    klass?: NudoKlassConstraint;
  },
): ConstraintBuilder {
  const fields = extra?.fields;
  const indexSlot = extra?.index;
  const readonlySlot = extra?.readonly;
  const element = extra?.element;
  const isInt = extra?.int;
  const optional = extra?.optional;
  const members = extra?.members;
  const fnSlot = extra?.fn;
  const tupleSlot = extra?.tuple;
  const brandSlot = extra?.brand;
  const effSlot = extra?.eff;
  const lazySlot = extra?.lazy;
  const binderSlot = extra?.binder;
  const refSlot = extra?.ref;
  const relationalSlot = extra?.relational;
  const deprecationSlot = extra?.deprecation;
  const klassSlot = extra?.klass;
  // base 不携带 int 键（methods-last 下会被同名方法覆盖，信息反而丢失）：
  // int 标志经 intFlaggedBuilders WeakSet 承载，归一化时由 isIntFlag 落回数据
  const base: NudoConstraint = {
    __nudoConstraint: true,
    ...(prim ? { prim } : {}),
    preds: [...preds],
    ...(fields ? { fields } : {}),
    ...(indexSlot ? { index: indexSlot } : {}),
    ...(readonlySlot ? { readonly: true } : {}),
    ...(element ? { element } : {}),
    ...(optional ? { isOptional: true } : {}),
    ...(members ? { members } : {}),
    ...(fnSlot ? { fn: fnSlot } : {}),
    ...(tupleSlot ? { tuple: tupleSlot } : {}),
    ...(brandSlot ? { brand: brandSlot } : {}),
    ...(effSlot ? { eff: effSlot } : {}),
    ...(lazySlot ? { lazy: lazySlot } : {}),
    ...(binderSlot !== undefined ? { binder: binderSlot } : {}),
    ...(refSlot ? { ref: refSlot } : {}),
    ...(relationalSlot ? { relational: relationalSlot } : {}),
    ...(deprecationSlot ? { deprecation: deprecationSlot } : {}),
    ...(klassSlot ? { klass: klassSlot } : {}),
  };
  const add = (p: Pred): ConstraintBuilder =>
    makeBuilder(prim, [...preds, p], extra);
  /**
   * 数值界链（gt / ge / lt / le）只在**数值**链上成立。
   *
   * 此前 `string().gt(1)` / `boolean().gt(1)` 静默产出 `gt(self, 1)` ⇒
   * ① 域面（`domain-membership.ts`）与 Abs 面（`constraintOnTermAbs`）给出
   * **两个裁决**（同 1113 的口径分裂）；② 该约束**恒假**（字符串 / 布尔不可能
   * `> 1`）⇒ 每个合法实参都被判违例 = **假红**。
   *
   * ⇒ 与 `shift()` 同口径拒绝（非数值链 / 结构链上直接报错），不再静默产出
   * 恒假契约。
   */
  const numericBound = (method: string, n: number): number => {
    if (fields || indexSlot || element || members || fnSlot || tupleSlot || brandSlot || effSlot || lazySlot || klassSlot)
      throw new Error(
        `nudo ${method}(): only numeric scalar constraint chains are allowed (shape/array/union/fn/klass are not supported)`,
      );
    if (prim !== undefined && prim !== "number")
      throw new Error(`nudo ${method}(): only numeric chains are allowed (prim=${prim})`);
    return finiteBoundArg(method, n);
  };
  /**
   * 长度界链（min / max / length）只在**有长度语义**的链上成立：`string()` 与
   * `array(...)`（+ 无 prim 的开放链 `any()`）。
   *
   * BUG-211：此前 `number().min(1)` 静默产出 `ge(length(self), 1)` ⇒
   * ① 该约束对数字**恒假**（`data.length` 是 undefined）⇒ 发布的 guard 产物拒绝
   * **全部**合法输出；② 同一约束在两个执法通道给出**相反**结论（参数位把
   * `length(x)` 当普通数值比较 ⇒ 假绿；返回位按长度语义 ⇒ 假红）。
   * ⇒ 与 `gt/ge/lt/le`、`.int()` 同口径：不可能满足的链在**构造期**拒绝。
   *
   * 允许的形态：`prim === "string"`（长度界的主体）、无 prim 的 `array(...)`
   * （`element` 在场，Bug 922 的数组自身长度界）与 `any()`；`shape` / `union` /
   * `fn` 是结构型，长度界无意义 ⇒ 与数值界同口径拒绝。
   */
  const lengthChain = (method: string): void => {
    if (fields || indexSlot || members || fnSlot || tupleSlot || brandSlot || effSlot || lazySlot || klassSlot)
      throw new Error(
        `nudo ${method}(): only string / array length chains are allowed (shape/union/fn/klass are not supported)`,
      );
    if (prim !== undefined && prim !== "string")
      throw new Error(
        `nudo ${method}(): only string / array length chains are allowed (prim=${prim})`,
      );
  };
  /**
   * 长度界链（min / max / length）的界必须**非负**。
   *
   * 此前 `string().length(-3)` 产出 `len(self) === -3` ⇒ **恒假** ⇒ 每个合法
   * 字符串都被判违例 = 假红；`max(-3)` 同理。⇒ 负界直接报错。
   *
   * 注：非整数界（如 `length(2.5)`）**保持现状**（既有门禁 Bug 336 明确钉住
   * 「2.5 合法」⇒ 只护栏 NaN / Infinity，不加严）。
   */
  const lengthBound = (method: string, n: number): number => {
    // 实参形态守卫先行（issue #152 的既有口径：**非有限数值实参**的提示优先——
    // `number().min(Infinity)` 先报「finite numeric bound」，与既有门禁一致）
    const bound = finiteBoundArg(method, n);
    // 再判链的 prim 语义（BUG-211：数值 / 布尔链上不可能有长度语义）
    lengthChain(method);
    if (bound < 0)
      throw new Error(
        `nudo ${method}(): length bound must be a non-negative integer, got ${bound}`,
      );
    return bound;
  };
  // base 先赋、方法后赋：所有链式方法（含 .int() 的重复幂等调用）恒可用；
  // int 数据可见性由 isIntFlag 统一读取（域判定 / 显示 / 归一化）。
  const builder = Object.assign(
    Object.create(null),
    base,
    {
      gt: (n: number) => add(gt(selfTerm(), termLit(numericBound("gt", n)))),
      ge: (n: number) => add(ge(selfTerm(), termLit(numericBound("ge", n)))),
      lt: (n: number) => add(lt(selfTerm(), termLit(numericBound("lt", n)))),
      le: (n: number) => add(le(selfTerm(), termLit(numericBound("le", n)))),
      int: () => {
        // `.int()` 只在**数值**链上成立（Bug 1113）：此前 int 标志对**所有** builder
        // 暴露 ⇒ `string().int()` 造出「域面忽略 / Abs 面生成 `x % 1 === 0`」的
        // **同一约束两个裁决**（口径分裂）。此处与 `shift()` 同口径拒绝 ⇒ 非数值链
        // 上 `.int()` 直接报错，不再静默产出互相矛盾的契约。
        if (fields || indexSlot || element || members || fnSlot || tupleSlot || brandSlot || effSlot || lazySlot || klassSlot)
          throw new Error(
            "nudo int(): only numeric scalar constraint chains are allowed (shape/array/union/fn/klass are not supported)",
          );
        if (prim !== undefined && prim !== "number")
          throw new Error(`nudo int(): only numeric chains are allowed (prim=${prim})`);
        return makeBuilder(prim ?? "number", preds, { ...extra, int: true });
      },
      finite: () => {
        // 与 .int() / .shift() 同口径：只在数值标量链上成立。字符串 /
        // 布尔 / 结构链上的「有限数」恒假（构造期拒绝，避免假红）。
        if (fields || indexSlot || element || members || fnSlot || tupleSlot || brandSlot || effSlot || lazySlot || klassSlot)
          throw new Error(
            "nudo finite(): only numeric scalar constraint chains are allowed (shape/array/union/fn/klass are not supported)",
          );
        if (prim !== undefined && prim !== "number")
          throw new Error(`nudo finite(): only numeric chains are allowed (prim=${prim})`);
        return add(assumeFinite(selfTerm()));
      },
      min: (n: number) => add(ge(lenTerm(selfTerm()), termLit(lengthBound("min", n)))),
      max: (n: number) => add(le(lenTerm(selfTerm()), termLit(lengthBound("max", n)))),
      startsWith: (prefix: string) => {
        if (typeof prefix !== "string") {
          throw new Error(`nudo startsWith(): prefix must be a string, got ${typeof prefix}`);
        }
        if (fields || indexSlot || element || members || fnSlot || tupleSlot || brandSlot || effSlot || lazySlot || klassSlot)
          throw new Error(
            "nudo startsWith(): only string scalar constraint chains are allowed (shape/array/union/fn/klass are not supported)",
          );
        if (prim !== undefined && prim !== "string")
          throw new Error(`nudo startsWith(): only string chains are allowed (prim=${prim})`);
        return add(startsWith(selfTerm(), prefix));
      },
      endsWith: (suffix: string) => {
        if (typeof suffix !== "string") {
          throw new Error(`nudo endsWith(): suffix must be a string, got ${typeof suffix}`);
        }
        if (fields || indexSlot || element || members || fnSlot || tupleSlot || brandSlot || effSlot || lazySlot || klassSlot)
          throw new Error(
            "nudo endsWith(): only string scalar constraint chains are allowed (shape/array/union/fn/klass are not supported)",
          );
        if (prim !== undefined && prim !== "string")
          throw new Error(`nudo endsWith(): only string chains are allowed (prim=${prim})`);
        return add(endsWith(selfTerm(), suffix));
      },
      length: (n: number) => {
        // 有限数值界护栏（Bug 336 / 341）：与 gt/ge/lt/le/min/max 同源。
        // 缺护栏时 length(NaN) 造出恒假契约（每个合法字符串都判违规 = 假红），
        // length("3") 这类笔误把整条契约静默废掉（门禁零诊断 = 假绿）。
        const bound = lengthBound("length", n);
        return add(
          pAnd(
            ge(lenTerm(selfTerm()), termLit(bound)),
            le(lenTerm(selfTerm()), termLit(bound)),
          ),
        );
      },
      shift: (n: number) => {
        finiteBoundArg("shift", n);
        if (fields || indexSlot || element || members || fnSlot || tupleSlot || brandSlot || effSlot || lazySlot || klassSlot)
          throw new Error("nudo shift(): only numeric scalar constraint chains are allowed (shape/array/union/fn/klass are not supported)");
        if (prim !== undefined && prim !== "number")
          throw new Error(`nudo shift(): only numeric chains are allowed (prim=${prim})`);
        return makeBuilder(prim, shiftBoundPreds(preds, n), extra);
      },
      optional: () => {
        if (klassSlot) throw new Error("nudo optional(): .optional() is not supported on klass() class contracts");
        return makeBuilder(prim, preds, { ...extra, optional: true });
      },
      readonly: () => {
        if (klassSlot) throw new Error("nudo readonly(): .readonly() is not supported on klass() class contracts");
        return makeBuilder(prim, preds, { ...extra, readonly: true });
      },
      at: (...path: string[]) => {
        // ABS-01：路径投影只对 ref 有意义；其它链上 `.at()` 是误用 ⇒ 构造期报错
        if (!refSlot)
          throw new Error(
            "nudo at(): only ref(...) builders accept a path projection (e.g. ref(\"a\").at(\"id\"))",
          );
        for (const seg of path) {
          if (!isJsBindingIdent(seg))
            throw new Error(
              `nudo at(): path segment must be a property name, got ${JSON.stringify(seg)}`,
            );
        }
        return makeBuilder(prim, preds, {
          ...extra,
          ref: {
            name: refSlot.name,
            path: [...(refSlot.path ?? []), ...path],
          },
        });
      },
      deprecated: (reason?: string) =>
        makeBuilder(prim, preds, {
          ...extra,
          deprecation: normalizeDeprecationReason(reason),
        }),
    },
  ) as ConstraintBuilder;
  if (isInt) intFlaggedBuilders.add(builder as object);
  if (readonlySlot === true) readonlyFlaggedBuilders.add(builder as object);
  return builder;
}

/** Shared method-closure source for primitive builders; each call returns a
 * fresh own-props copy so callers cannot mutate the cached prototype state. */
const primitiveBuilderCache = new Map<string, ConstraintBuilder>();
function primitiveBuilder(prim: PrimName | undefined): ConstraintBuilder {
  const key = prim ?? "";
  let cached = primitiveBuilderCache.get(key);
  if (cached === undefined) {
    cached = makeBuilder(prim, []);
    primitiveBuilderCache.set(key, cached);
  }
  const copy = Object.create(null) as Record<string, unknown>;
  for (const key in cached) {
    copy[key] = (cached as unknown as Record<string, unknown>)[key];
  }
  copy.preds = [];
  return copy as unknown as ConstraintBuilder;
}

/** 常数界平移：每个 gt/ge/lt/le 右端数字 lit +n；非法形态 throw */
function shiftBoundPreds(preds: Pred[], n: number): Pred[] {
  return preds.map((p): Pred => {
    if (p.op !== "gt" && p.op !== "ge" && p.op !== "lt" && p.op !== "le")
      throw new Error(`nudo shift(): predicate ${p.op} is not supported (only gt/ge/lt/le constant bounds)`);
    const { a, b } = p;
    if (b.op !== "lit" || typeof b.value !== "number")
      throw new Error("nudo shift(): the right-hand side of a constant bound must be a numeric literal");
    if (termHasApp(a, "length") || termHasApp(b, "length"))
      throw new Error("nudo shift(): length(...) bounds are not supported");
    return { op: p.op, a, b: termLit(b.value + n) };
  });
}

/** 项里是否出现 fn 应用（如 length(u)） */
function termHasApp(t: Term, fn: string): boolean {
  if (t.op !== "app") return false;
  if (t.fn === fn) return true;
  return t.args.some((x) => termHasApp(x, fn));
}

// --- 叶子构建器（原生 / binder / ref / rel） --------------------------------------------
/** number() —— 约束 number 原语 + 后续链式界 */
export function number(): ConstraintBuilder {
  return primitiveBuilder("number");
}

export function boolean(): ConstraintBuilder {
  return primitiveBuilder("boolean");
}

export function string(): ConstraintBuilder {
  return primitiveBuilder("string");
}

/**
 * bind(name, c)：契约内别名（ABS-01）。`ref(name)` 复用本槽位的域；
 * 作用域 = 单条约束树。名字按 JS 绑定名文法校验（跨面与 @nudo:assume 同名）。
 *
 * 语义：本槽位的义务照常执法（c 的约束原样保留），另外把该槽位的域登记到
 * 契约内 binder 表，供同树的 ref 复用。
 */
export function bind(
  name: string,
  c: NudoConstraint | ConstraintBuilder | number | string | boolean | null | undefined,
): ConstraintBuilder {
  if (typeof name !== "string" || !isJsBindingIdent(name))
    throw new Error(
      `nudo bind(): the binder name must be a JS binding name, got ${JSON.stringify(name)}`,
    );
  const inner = asNestedConstraint(c, "bind(name, constraint)");
  assertNoReadonly(inner, "bind(name, constraint)");
  assertNoDeprecation(inner, "bind(name, constraint)");
  return makeBuilder(inner.prim, inner.preds, { ...innerData(inner), binder: name });
}

/**
 * ref(name)：复用同树 `bind` 的域（ABS-01）。找不到 binder ⇒ fail-closed
 * （加载期诊断 + 实例化 throw），**不**退化成 any()。
 * `ref("a").at("id")` 表达字段投影。
 */
export function ref(name: string): ConstraintBuilder {
  if (typeof name !== "string" || !isJsBindingIdent(name))
    throw new Error(
      `nudo ref(): the binder name must be a JS binding name, got ${JSON.stringify(name)}`,
    );
  return makeBuilder(undefined, [], { ref: { name } });
}

/**
 * rel(op, name)：依赖式关系约束（ABS-01）——本槽位与外部绑定名的比较
 * （`@nudo:contract return > x` 的侧车形态 `rel(">", "x")`）。
 * `name` 必须是声明函数的参数 / 顶层局部名（由 check 面校验）。
 */
export function rel(
  op: ">" | ">=" | "<" | "<=" | "gt" | "ge" | "lt" | "le",
  name: string,
): ConstraintBuilder {
  const relOp =
    op === ">" || op === "gt" ? "gt"
    : op === ">=" || op === "ge" ? "ge"
    : op === "<" || op === "lt" ? "lt"
    : op === "<=" || op === "le" ? "le"
    : undefined;
  if (relOp === undefined)
    throw new Error(
      `nudo rel(): operator must be one of > >= < <=, got ${JSON.stringify(op)}`,
    );
  if (typeof name !== "string" || !isJsBindingIdent(name))
    throw new Error(
      `nudo rel(): the referenced name must be a JS binding name, got ${JSON.stringify(name)}`,
    );
  return makeBuilder(undefined, [], { relational: { rel: relOp, term: termVar(name) } });
}

/** 约束的纯数据附加位（binder/ref/relational 的搬运源） */
export function innerData(c: NudoConstraint): {
  fields?: Record<string, NudoField>;
  index?: { readonly key: NudoConstraint; readonly value: NudoConstraint };
  readonly?: boolean;
  element?: NudoConstraint;
  int?: boolean;
  optional?: boolean;
  members?: NudoConstraint[];
  fn?: NudoFnConstraint;
  tuple?: { readonly elements: NudoConstraint[]; readonly rest?: NudoConstraint; readonly holes?: number[] };
  brand?: { readonly name: string; readonly shape: NudoConstraint };
  eff?: { readonly kind: "promise" | "generator"; readonly inner: NudoConstraint };
  lazy?: () => NudoConstraint | ConstraintBuilder;
  binder?: string;
  ref?: { readonly name: string; readonly path?: readonly string[] };
  relational?: { readonly rel: "gt" | "ge" | "lt" | "le"; readonly term: Term };
  deprecation?: { readonly reason?: string };
  klass?: NudoKlassConstraint;
} {
  return {
    ...(c.fields ? { fields: c.fields } : {}),
    ...(c.index ? { index: c.index } : {}),
    ...(isReadonlyFlag(c) ? { readonly: true } : {}),
    ...(c.element ? { element: c.element } : {}),
    ...(isIntFlag(c) ? { int: true } : {}),
    ...(c.klass ? { klass: c.klass } : {}),
    ...(c.isOptional ? { optional: true } : {}),
    ...(c.members ? { members: c.members } : {}),
    ...(c.fn ? { fn: c.fn } : {}),
    ...(c.tuple ? { tuple: c.tuple } : {}),
    ...(c.brand ? { brand: c.brand } : {}),
    ...(c.eff ? { eff: c.eff } : {}),
    ...(c.lazy ? { lazy: c.lazy } : {}),
    ...(c.binder !== undefined ? { binder: c.binder } : {}),
    ...(c.ref ? { ref: c.ref } : {}),
    ...(c.relational ? { relational: c.relational } : {}),
    ...(c.deprecation ? { deprecation: c.deprecation } : {}),
  };
}

/** any() —— 无约束；formatConstraint / draft import 与显示同源 */
export function any(): ConstraintBuilder {
  return primitiveBuilder(undefined);
}

// --- 归一化与嵌套约束包装 ----------------------------------------------------------------
/** 归一化为纯数据约束（剥掉 builder 方法——成员快照不可再链式改写） */
export function toPlainConstraint(c: NudoConstraint): NudoConstraint {
  if (!isConstraint(c))
    throw new Error("nudo: expected a constraint value (number()/string()/… or a combinator)");
  return {
    __nudoConstraint: true,
    ...(c.prim ? { prim: c.prim } : {}),
    preds: [...c.preds],
    ...(c.fields ? { fields: c.fields } : {}),
    ...(c.index ? { index: c.index } : {}),
    ...(isReadonlyFlag(c) ? { readonly: true } : {}),
    ...(c.element ? { element: c.element } : {}),
    // isIntFlag 统一读取：builder（int 是方法）查 WeakSet，纯数据看 === true
    ...(isIntFlag(c) ? { int: true } : {}),
    ...(c.isOptional ? { isOptional: true } : {}),
    ...(c.members ? { members: c.members } : {}),
    ...(c.fn ? { fn: c.fn } : {}),
    ...(c.tuple ? { tuple: c.tuple } : {}),
    ...(c.brand ? { brand: c.brand } : {}),
    ...(c.eff ? { eff: c.eff } : {}),
    ...(c.lazy ? { lazy: c.lazy } : {}),
    ...(c.binder !== undefined ? { binder: c.binder } : {}),
    ...(c.ref ? { ref: c.ref } : {}),
    ...(c.relational ? { relational: c.relational } : {}),
    ...(c.deprecation ? { deprecation: c.deprecation } : {}),
    ...(c.klass ? { klass: c.klass } : {}),
  };
}

/** litC(v)：字面量契约——prim 按 v 类型、eq(self, v) pred 编码（不开新字段） */
export function litC(v: import("../term.ts").LiteralValue): ConstraintBuilder {
  const prim: PrimName | undefined =
    typeof v === "number" ? "number"
    : typeof v === "string" ? "string"
    : typeof v === "boolean" ? "boolean"
    // Bug 1046：bigint 字面量此前**不给 prim** ⇒ `constraintOnTermAbs` 落到
    // 「有界但无 prim ⇒ 按 number 处理」的兜底 ⇒ Abs 的 shape 说 number、
    // pred 说 bigint ⇒ guard 面渲染 `typeof data === "number" && data === 1n`
    // ⇒ **假红**（拒收契约申报的唯一合法值）。
    : typeof v === "bigint" ? "bigint"
    : undefined;
  return makeBuilder(prim, [eq(selfTerm(), termLit(v))]);
}

/**
 * union/array/shape/fn 嵌套位接受：约束构建器，或指令文法的具体字面量
 * （5 / "hi" / true / null / undefined）。字面量归一为 litC(v) 约束。
 */
export function asNestedConstraint(x: unknown, ctx: string): NudoConstraint {
  if (isConstraint(x)) {
    assertNoNestedKlass(x, ctx);
    return toPlainConstraint(x);
  }
  if (
    x === null ||
    x === undefined ||
    typeof x === "number" ||
    typeof x === "string" ||
    typeof x === "boolean"
  ) {
    return toPlainConstraint(litC(x));
  }
  throw new Error(
    `nudo: ${ctx} expects a constraint value (number()/string()/…) or a concrete literal; received a non-constraint`,
  );
}

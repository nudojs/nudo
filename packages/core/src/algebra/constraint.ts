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

import type { Pred, PrimName } from "./pred.ts";
import {
  and as pAnd,
  or,
  eq,
  gt,
  ge,
  lt,
  le,
  primToTypeof,
  ptypeof,
  pTrue,
  pFalse,
  assumeFinite,
  predEquals,
  startsWith,
  endsWith,
} from "./pred.ts";
import {
  v as termVar,
  lit as termLit,
  app as termApp,
  termEquals,
  type LiteralValue,
  type Term,
} from "./term.ts";
import { leqAbs } from "./leq.ts";
import type { AstEnv } from "./ast-env.ts";
import type { Abs } from "./abs.ts";
import { abs, cloneAbsFacets, unknown } from "./abs.ts";
import { joinAbs, joinValues } from "./objects.ts";
// ABS-01：binder / ref 的名字文法与源内指令（@nudo:assume 等）同源——
// codegen-escape 是 leaf 模块，无环。
import { isJsBindingIdent } from "./format/codegen-escape.ts";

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

function isConstraint(x: unknown): x is NudoConstraint {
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

function assertNoReadonly(c: NudoConstraint, ctx: string): void {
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

function normalizeDeprecationFlag(value: unknown, ctx: string): { readonly reason?: string } {
  if (value === true) return {};
  if (typeof value === "string") return normalizeDeprecationReason(value);
  throw new Error(`nudo ${ctx}: deprecated must be true or a string reason when provided, got ${typeof value}`);
}

/** `.deprecated()` 只允许挂在导出根约束上——嵌套进字段/形参等一律拒绝 */
function assertNoDeprecation(c: NudoConstraint, ctx: string): void {
  if (c.deprecation !== undefined) {
    throw new Error(
      `nudo ${ctx}: .deprecated() is only supported on export root constraints (apply it after building the export constraint)`,
    );
  }
}

/** P2.13: `klass()` is export-root only (nested class-value contracts are rejected). */
function assertNoNestedKlass(c: NudoConstraint, ctx: string): void {
  if (c.klass !== undefined) {
    throw new Error(
      `nudo ${ctx}: klass() class contracts are only supported as export-root constraints (nested class values are not supported)`,
    );
  }
}

function stripReadonlyFlag(c: NudoConstraint): NudoConstraint {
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

function makeBuilder(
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
function innerData(c: NudoConstraint): {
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
function isBarePrimKey(c: NudoConstraint, type: "string" | "number"): boolean {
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
function finiteRecordKeysOf(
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
function formatConstraintShape(c: NudoConstraint): string {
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
function assertFieldTableIntact(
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

/** 归一化为纯数据约束（剥掉 builder 方法——成员快照不可再链式改写） */
function toPlainConstraint(c: NudoConstraint): NudoConstraint {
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
export function litC(v: import("./term.ts").LiteralValue): ConstraintBuilder {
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

/**
 * Validate a fn parameter table layout:
 * - rest parameter (`...name`) must be last and bind an `array(...)` constraint;
 * - optional parameters (`.optional()` on param constraint) may only be followed
 *   by optional parameters (rest may follow).
 * Returns the ordered layout used by both fn() and overloads().
 */
function validateFnParams(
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
function describeValue(v: unknown): string {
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

/** template() 笛卡尔展开硬上限（防指数爆炸；契约层静态词汇上限） */
export const TEMPLATE_EXPANSION_CAP = 256;

/** 宏输入约束：拒绝 lazy/ref/bind 与非约束值（可选原始字面量）。 */
function macroConstraintValue(
  value: unknown,
  macro: string,
  role: string,
  allowLiteral: boolean = false,
): NudoConstraint {
  if (isConstraint(value)) {
    const raw = value as NudoConstraint;
    if (raw.lazy) {
      throw new Error(
        `nudo ${macro}(): ${role} cannot contain lazy(...) — expand the lazy template before calling the macro`,
      );
    }
    if (raw.ref) {
      throw new Error(
        `nudo ${macro}(): ${role} cannot contain unresolved ref(...) — pass the bound constraint, or use ref("T").at("literalKey") in the contract tree`,
      );
    }
    if (raw.binder !== undefined) {
      throw new Error(
        `nudo ${macro}(): ${role} cannot contain bind(...) — free binders are not accepted by macros`,
      );
    }
    if (raw.klass !== undefined) {
      throw new Error(
        `nudo ${macro}(): ${role} cannot contain klass() — class contracts are export-root only`,
      );
    }
    const plain = toPlainConstraint(raw);
    assertMacroSafeTree(plain, macro, role);
    return plain;
  }
  if (
    allowLiteral &&
    (value === null ||
      value === undefined ||
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean" ||
      typeof value === "bigint")
  ) {
    return toPlainConstraint(litC(value as LiteralValue));
  }
  throw new Error(
    `nudo ${macro}(): ${role} must be a constraint value (shape/record/union/lit/…), got ${describeValue(value)}`,
  );
}

/** 宏树上禁止出现 ref / bind / lazy（任何嵌套位置 fail-closed）。 */
function assertMacroSafeTree(
  c: NudoConstraint,
  macro: string,
  role: string,
  seen: Set<object> = new Set(),
): void {
  if (seen.has(c)) return;
  seen.add(c);
  if (c.lazy) {
    throw new Error(
      `nudo ${macro}(): ${role} cannot contain lazy(...) — expand the lazy template before calling the macro`,
    );
  }
  if (c.ref) {
    throw new Error(
      `nudo ${macro}(): ${role} cannot contain unresolved ref(...) — pass the bound constraint or use .at() in the contract tree`,
    );
  }
  if (c.binder !== undefined) {
    throw new Error(
      `nudo ${macro}(): ${role} cannot contain bind(...) — free binders are not accepted by macros`,
    );
  }
  if (c.deprecation !== undefined) {
    throw new Error(
      `nudo ${macro}(): ${role} cannot contain .deprecated() — apply deprecation to the final export constraint`,
    );
  }
  if (c.klass !== undefined) {
    throw new Error(
      `nudo ${macro}(): ${role} cannot contain klass() — class contracts are export-root only`,
    );
  }
  for (const f of Object.values(c.fields ?? {})) assertMacroSafeTree(f.constraint, macro, role, seen);
  if (c.index) {
    assertMacroSafeTree(c.index.key, macro, role, seen);
    assertMacroSafeTree(c.index.value, macro, role, seen);
  }
  if (c.element) assertMacroSafeTree(c.element, macro, role, seen);
  if (c.tuple) {
    for (const el of c.tuple.elements) assertMacroSafeTree(el, macro, role, seen);
    if (c.tuple.rest) assertMacroSafeTree(c.tuple.rest, macro, role, seen);
  }
  if (c.brand) assertMacroSafeTree(c.brand.shape, macro, role, seen);
  if (c.eff) assertMacroSafeTree(c.eff.inner, macro, role, seen);
  for (const m of c.members ?? []) assertMacroSafeTree(m, macro, role, seen);
  if (c.fn) {
    for (const p of Object.values(c.fn.params)) assertMacroSafeTree(p, macro, role, seen);
    if (c.fn.returns) assertMacroSafeTree(c.fn.returns, macro, role, seen);
    if (c.fn.throws) assertMacroSafeTree(c.fn.throws, macro, role, seen);
    for (const arm of c.fn.overloads ?? []) {
      for (const p of Object.values(arm.params)) assertMacroSafeTree(p, macro, role, seen);
      if (arm.returns) assertMacroSafeTree(arm.returns, macro, role, seen);
      if (arm.throws) assertMacroSafeTree(arm.throws, macro, role, seen);
    }
  }
}

function constraintBuilderFromPlain(c: NudoConstraint): ConstraintBuilder {
  const plain = toPlainConstraint(c);
  return makeBuilder(plain.prim, [...plain.preds], innerData(plain));
}

/** 宏结果 union：去重、单元素直接返回该约束（避免无意义单成员 union）。 */
function macroUnionResult(items: readonly NudoConstraint[], macro: string): ConstraintBuilder {
  const unique: NudoConstraint[] = [];
  for (const item of items) {
    const plain = toPlainConstraint(item);
    if (!unique.some((u) => sameNudoConstraint(u, plain))) unique.push(plain);
  }
  if (unique.length === 0) {
    throw new Error(`nudo ${macro}(): empty branch set — no representing constraint`);
  }
  if (unique.length === 1) return constraintBuilderFromPlain(unique[0]!);
  return union(...unique);
}

/** keySet/indexed/mapped 的公共对象输入验证：闭包 shape or record。 */
function macroObjectSource(value: unknown, macro: string): NudoConstraint {
  const plain = macroConstraintValue(value, macro, "input");
  if (plain.members) {
    throw new Error(
      `nudo ${macro}(): union(...) inputs are not supported — pass one closed shape(...) or record(...)`,
    );
  }
  if (plain.prim !== undefined) {
    throw new Error(
      `nudo ${macro}(): primitive domain ${plain.prim}() is not an object shape/record`,
    );
  }
  if (plain.element || plain.fn || plain.tuple || plain.brand || plain.eff || plain.klass) {
    throw new Error(
      `nudo ${macro}(): expected a closed shape(...) or record(...) constraint`,
    );
  }
  if (!plain.fields && !plain.index) {
    throw new Error(
      `nudo ${macro}(): expected a closed shape(...) or record(...) constraint`,
    );
  }
  if (plain.fields && Object.getOwnPropertySymbols(plain.fields).length > 0) {
    throw new Error(`nudo ${macro}(): symbol keys are not supported`);
  }
  return plain;
}

function macroPureLiteral(c: NudoConstraint): { ok: true; value: LiteralValue } | { ok: false } {
  if (
    c.fields ||
    c.index ||
    c.element ||
    c.members ||
    c.fn ||
    c.tuple ||
    c.brand ||
    c.eff ||
    c.lazy ||
    c.binder !== undefined ||
    c.ref ||
    c.relational ||
    c.isOptional ||
    isIntFlag(c) ||
    isReadonlyFlag(c) ||
    c.deprecation !== undefined ||
    c.klass !== undefined
  ) {
    return { ok: false };
  }
  const lit = memberLitValue(c);
  if (!lit.ok) return { ok: false };
  const v = lit.v as LiteralValue;
  if (v === null) return c.prim === undefined ? { ok: true, value: null } : { ok: false };
  if (v === undefined) return c.prim === undefined ? { ok: true, value: undefined } : { ok: false };
  const expected =
    typeof v === "number" ? "number"
    : typeof v === "string" ? "string"
    : typeof v === "boolean" ? "boolean"
    : typeof v === "bigint" ? "bigint"
    : undefined;
  if (expected === undefined) return { ok: false };
  if (c.prim !== undefined && c.prim !== expected) return { ok: false };
  return { ok: true, value: v };
}

function macroLitPlain(v: LiteralValue): NudoConstraint {
  return toPlainConstraint(litC(v));
}

/**
 * keySet(c)：形似 keyof 的结构宏。返回闭包 shape 的字段字面量键并集；
 * record/index 返回索引键 primitive 域；两者并存时并集。
 */
export function keySet(c: ConstraintInput): ConstraintBuilder {
  if (arguments.length !== 1) {
    throw new Error(`nudo keySet(): expected exactly 1 argument, got ${arguments.length}`);
  }
  const src = macroObjectSource(c, "keySet");
  const items: NudoConstraint[] = [];
  for (const k of Object.keys(src.fields ?? {})) {
    if (k in Object.prototype) {
      throw new Error(
        `nudo keySet(): prototype key ${JSON.stringify(k)} is not supported`,
      );
    }
    items.push(macroLitPlain(k));
  }
  if (src.index) {
    if (isBarePrimKey(src.index.key, "string") || isBarePrimKey(src.index.key, "number")) {
      items.push(toPlainConstraint(src.index.key));
    } else {
      throw new Error(
        "nudo keySet(): index signature key must be a bare string() or number() primitive",
      );
    }
  }
  if (items.length === 0) {
    throw new Error(
      "nudo keySet(): empty closed shape has no representable key set",
    );
  }
  return macroUnionResult(items, "keySet");
}

type MacroIndexedKey =
  | { kind: "literals"; keys: string[] }
  | { kind: "prim"; prim: "string" | "number" };

function macroIndexedKeySpec(raw: unknown, macro: string): MacroIndexedKey {
  if (typeof raw === "string" || typeof raw === "number") {
    return { kind: "literals", keys: [String(raw)] };
  }
  if (!isConstraint(raw)) {
    throw new Error(
      `nudo ${macro}(): key must be a string/number literal, a finite union of them, or an index key primitive string()/number(), got ${describeValue(raw)}`,
    );
  }
  const plain = macroConstraintValue(raw, macro, "key");
  if (plain.members) {
    const keys: string[] = [];
    const addMember = (m: NudoConstraint, depth: number): void => {
      if (depth > 32) {
        throw new Error(`nudo ${macro}(): key union nesting is too deep`);
      }
      if (m.members) {
        for (const nested of m.members) addMember(nested, depth + 1);
        return;
      }
      const lit = macroPureLiteral(m);
      if (
        !lit.ok ||
        (typeof lit.value !== "string" && typeof lit.value !== "number")
      ) {
        throw new Error(
          `nudo ${macro}(): key union members must be string/number literals`,
        );
      }
      const key = String(lit.value);
      if (!keys.includes(key)) keys.push(key);
    };
    for (const member of plain.members) addMember(member, 0);
    if (keys.length === 0) {
      throw new Error(`nudo ${macro}(): key union has no literal members`);
    }
    return { kind: "literals", keys };
  }
  const lit = macroPureLiteral(plain);
  if (lit.ok) {
    if (typeof lit.value !== "string" && typeof lit.value !== "number") {
      throw new Error(
        `nudo ${macro}(): key literal must be a string or number, got ${describeValue(lit.value)}`,
      );
    }
    return { kind: "literals", keys: [String(lit.value)] };
  }
  if (isBarePrimKey(plain, "string")) return { kind: "prim", prim: "string" };
  if (isBarePrimKey(plain, "number")) return { kind: "prim", prim: "number" };
  throw new Error(
    `nudo ${macro}(): key must be a string/number literal, a finite union of them, or an index key primitive string()/number(), got ${formatConstraintShape(plain)}`,
  );
}

/**
 * indexed(c, key)：返回闭包 shape 中字面量键对应字段约束（多键并集；
 * 可选字段补 undefined 臂）；key 为索引键 primitive 时返回 index.value。
 */
export function indexed(c: ConstraintInput, key: ConstraintInput): ConstraintBuilder {
  if (arguments.length !== 2) {
    throw new Error(`nudo indexed(): expected exactly 2 arguments, got ${arguments.length}`);
  }
  const src = macroObjectSource(c, "indexed");
  const spec = macroIndexedKeySpec(key, "indexed");
  if (spec.kind === "prim") {
    if (!src.index) {
      throw new Error(
        `nudo indexed(): non-literal key ${spec.prim}() requires a matching index signature`,
      );
    }
    if (!isBarePrimKey(src.index.key, spec.prim)) {
      throw new Error(
        `nudo indexed(): key ${spec.prim}() does not match the index signature key (${formatConstraintShape(src.index.key)})`,
      );
    }
    if (src.index.value.isOptional) {
      throw new Error(
        "nudo indexed(): index signature value cannot be optional",
      );
    }
    return constraintBuilderFromPlain(src.index.value);
  }
  const fields = src.fields ?? {};
  const selected: NudoConstraint[] = [];
  for (const k of spec.keys) {
    if (!Object.hasOwn(fields, k)) {
      throw new Error(
        `nudo indexed(): missing closed key ${JSON.stringify(k)} in the shape`,
      );
    }
    const field = fields[k]!;
    selected.push(clearOptionalMarker(field.constraint));
    if (field.optional === true || field.constraint.isOptional === true) {
      selected.push(macroLitPlain(undefined));
    }
  }
  return macroUnionResult(selected, "indexed");
}

/**
 * mapped(c, mapper)：对闭包 shape 字段逐项映射（支持重命名 / 丢弃 / 改
 * optional/readonly）；index 签名映射其 value 约束。
 */
export function mapped(
  c: ConstraintInput,
  mapper: (
    key: string,
    field: {
      readonly constraint: NudoConstraint;
      readonly optional?: boolean;
      readonly readonly?: boolean;
    },
  ) => {
    constraint: ConstraintInput;
    optional?: boolean;
    readonly?: boolean;
    key?: string | null;
  },
): ConstraintBuilder {
  if (arguments.length !== 2) {
    throw new Error(`nudo mapped(): expected exactly 2 arguments, got ${arguments.length}`);
  }
  const src = macroObjectSource(c, "mapped");
  if (typeof mapper !== "function") {
    throw new Error(
      `nudo mapped(): mapper must be a function (key, field) => ({ constraint, key? }), got ${describeValue(mapper)}`,
    );
  }
  const fieldsOut: Record<string, NudoField> = Object.create(null);
  let outCount = 0;
  for (const [key, field] of Object.entries(src.fields ?? {})) {
    const fieldOptional = field.optional === true || field.constraint.isOptional === true;
    const result = mapper(key, {
      constraint: field.constraint,
      ...(fieldOptional ? { optional: true } : {}),
      ...(field.readonly === true ? { readonly: true } : {}),
    });
    if (result === null || typeof result !== "object" || Array.isArray(result)) {
      throw new Error(
        `nudo mapped(): mapper result for ${JSON.stringify(key)} must be an object ({ constraint, key? })`,
      );
    }
    const res = result as Record<string, unknown>;
    if (!Object.hasOwn(res, "constraint")) {
      throw new Error(
        `nudo mapped(): mapper result for ${JSON.stringify(key)} must have a constraint`,
      );
    }
    const constraint = asNestedConstraint(
      res.constraint,
      `mapped() result constraint for ${JSON.stringify(key)}`,
    );
    assertNoReadonly(constraint, `mapped() result constraint for ${JSON.stringify(key)}`);
    assertNoDeprecation(constraint, `mapped() result constraint for ${JSON.stringify(key)}`);
    assertMacroSafeTree(constraint, "mapped", `result constraint for ${JSON.stringify(key)}`);
    let optional = fieldOptional || constraint.isOptional === true;
    if (Object.hasOwn(res, "optional") && res.optional !== undefined) {
      if (typeof res.optional !== "boolean") {
        throw new Error(
          `nudo mapped(): optional for ${JSON.stringify(key)} must be a boolean, got ${describeValue(res.optional)}`,
        );
      }
      optional = res.optional;
    }
    let readonly = field.readonly === true;
    if (Object.hasOwn(res, "readonly") && res.readonly !== undefined) {
      if (typeof res.readonly !== "boolean") {
        throw new Error(
          `nudo mapped(): readonly for ${JSON.stringify(key)} must be a boolean, got ${describeValue(res.readonly)}`,
        );
      }
      readonly = res.readonly;
    }
    let outKey = key;
    if (Object.hasOwn(res, "key") && res.key !== undefined) {
      if (res.key === null) continue;
      if (typeof res.key !== "string") {
        throw new Error(
          `nudo mapped(): key rename for ${JSON.stringify(key)} must be a string or null, got ${describeValue(res.key)}`,
        );
      }
      outKey = res.key;
    }
    if (Object.hasOwn(fieldsOut, outKey)) {
      throw new Error(
        `nudo mapped(): duplicate mapped key ${JSON.stringify(outKey)}`,
      );
    }
    fieldsOut[outKey] = {
      constraint: clearOptionalMarker(constraint),
      ...(optional ? { optional: true } : {}),
      ...(readonly ? { readonly: true } : {}),
    };
    outCount++;
  }
  assertFieldTableIntact("mapped", outCount, fieldsOut);

  let indexOut = src.index;
  if (src.index) {
    const label = src.index.key.prim === "number" ? "number" : "string";
    const result = mapper(label, {
      constraint: src.index.value,
    });
    if (result === null || typeof result !== "object" || Array.isArray(result)) {
      throw new Error(
        "nudo mapped(): mapper result for the index signature must be an object ({ constraint })",
      );
    }
    const res = result as Record<string, unknown>;
    if (!Object.hasOwn(res, "constraint")) {
      throw new Error(
        "nudo mapped(): mapper result for the index signature must have a constraint",
      );
    }
    if (Object.hasOwn(res, "key") && res.key === null) {
      indexOut = undefined;
    } else {
      if (Object.hasOwn(res, "key") && res.key !== undefined && typeof res.key !== "string") {
        throw new Error(
          `nudo mapped(): index signature key must be null or a string, got ${describeValue(res.key)}`,
        );
      }
      if (Object.hasOwn(res, "optional") && res.optional !== undefined) {
        if (typeof res.optional !== "boolean") {
          throw new Error(
            `nudo mapped(): optional for the index signature must be a boolean, got ${describeValue(res.optional)}`,
          );
        }
        if (res.optional) {
          throw new Error(
            "nudo mapped(): index signature mapped value cannot be optional",
          );
        }
      }
      if (Object.hasOwn(res, "readonly") && res.readonly !== undefined) {
        if (typeof res.readonly !== "boolean") {
          throw new Error(
            `nudo mapped(): readonly for the index signature must be a boolean, got ${describeValue(res.readonly)}`,
          );
        }
        if (res.readonly) {
          throw new Error(
            "nudo mapped(): readonly index signatures are not supported",
          );
        }
      }
      const value = asNestedConstraint(
        res.constraint,
        "mapped() result constraint for the index signature",
      );
      assertNoReadonly(value, "mapped() result constraint for the index signature");
      assertNoDeprecation(value, "mapped() result constraint for the index signature");
      assertMacroSafeTree(value, "mapped", "result constraint for the index signature");
      if (value.isOptional) {
        throw new Error(
          "nudo mapped(): index signature mapped value cannot be optional",
        );
      }
      indexOut = { key: src.index.key, value };
    }
  }
  const asShape = src.fields !== undefined || outCount > 0 || !indexOut;
  return makeBuilder(undefined, [], {
    ...(asShape ? { fields: fieldsOut } : {}),
    ...(indexOut ? { index: indexOut } : {}),
    ...(src.isOptional ? { optional: true } : {}),
  });
}

/**
 * template(parts, opts?)：有限字符串字面量模板展开（笛卡尔积去重）。
 * 每段必须是字符串/数字/布尔/bigint 字面量或它们的有限 union；上限 256。
 */
export function template(
  parts: unknown,
  opts?: { max?: number; [key: string]: unknown },
): ConstraintBuilder {
  if (arguments.length < 1 || arguments.length > 2) {
    throw new Error(`nudo template(): expected 1 or 2 arguments, got ${arguments.length}`);
  }
  if (!Array.isArray(parts) || parts.length === 0) {
    throw new Error(
      `nudo template(): parts must be a non-empty array of literals / finite literal unions, got ${describeValue(parts)}`,
    );
  }
  let cap = TEMPLATE_EXPANSION_CAP;
  if (opts !== undefined) {
    if (typeof opts !== "object" || opts === null || Array.isArray(opts)) {
      throw new Error(
        `nudo template(): opts must be an object { max? }, got ${describeValue(opts)}`,
      );
    }
    for (const key of Object.keys(opts)) {
      if (key !== "max") {
        throw new Error(
          `nudo template(): unsupported option ${JSON.stringify(key)} (expected max)`,
        );
      }
    }
    if (opts.max !== undefined) {
      if (
        typeof opts.max !== "number" ||
        !Number.isInteger(opts.max) ||
        opts.max < 1 ||
        opts.max > TEMPLATE_EXPANSION_CAP
      ) {
        throw new Error(
          `nudo template(): max must be an integer between 1 and TEMPLATE_EXPANSION_CAP (${TEMPLATE_EXPANSION_CAP})`,
        );
      }
      cap = opts.max;
    }
  }
  const partValues = (raw: unknown, index: number): string[] => {
    const values = new Set<string>();
    const add = (v: unknown): void => {
      if (v === null || v === undefined) {
        throw new Error(
          `nudo template(): part ${index} contains a non-literal value (${String(v)}) — null/undefined are not supported`,
        );
      }
      if (
        typeof v === "string" ||
        typeof v === "number" ||
        typeof v === "boolean" ||
        typeof v === "bigint"
      ) {
        values.add(String(v));
        return;
      }
      throw new Error(
        `nudo template(): part ${index} is not a finite literal set — use string/number/boolean/bigint literals or union(lit(…), …)`,
      );
    };
    if (isConstraint(raw)) {
      const plain = macroConstraintValue(raw, "template", `part ${index}`);
      const walk = (c: NudoConstraint, depth: number): void => {
        if (depth > 32) {
          throw new Error(`nudo template(): union nesting is too deep in part ${index}`);
        }
        if (c.members) {
          for (const m of c.members) walk(m, depth + 1);
          return;
        }
        const lit = macroPureLiteral(c);
        if (!lit.ok) {
          throw new Error(
            `nudo template(): part ${index} is not a finite literal set — use string/number/boolean/bigint literals or union(lit(…), …)`,
          );
        }
        add(lit.value);
      };
      walk(plain, 0);
    } else {
      add(raw);
    }
    if (values.size === 0) {
      throw new Error(`nudo template(): part ${index} has no literal values`);
    }
    return [...values];
  };
  let acc = new Set<string>([""]);
  for (let i = 0; i < parts.length; i++) {
    const alts = partValues(parts[i], i);
    const next = new Set<string>();
    for (const prefix of acc) {
      for (const alt of alts) {
        next.add(prefix + alt);
        if (next.size > cap) {
          throw new Error(
            `nudo template(): expansion exceeds TEMPLATE_EXPANSION_CAP (${cap})`,
          );
        }
      }
    }
    acc = next;
  }
  if (acc.size === 0) {
    throw new Error("nudo template(): expansion produced no literals");
  }
  return macroUnionResult(
    [...acc].map((s) => macroLitPlain(s)),
    "template",
  );
}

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

function normalizeKlassInstanceShape(instance: unknown, name: string): NudoConstraint {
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

function normalizeKlassCtor(value: unknown, className: string): NudoFnConstraint {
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

function normalizeKlassStatics(value: unknown): Record<string, NudoConstraint> | undefined {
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

function normalizeKlassExtends(value: unknown, className: string): NudoKlassConstraint {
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

function inheritKlassCtor(ctor: NudoFnConstraint): NudoFnConstraint {
  const params: Record<string, NudoConstraint> = Object.create(null);
  for (const [name, constraint] of Object.entries(ctor.params)) params[name] = constraint;
  return {
    params,
    ...(ctor.throws !== undefined ? { throws: ctor.throws } : {}),
  };
}

/** Synthetic class-chain env so `leqAbs(brand(Derived), brand(Base))` holds. */
function klassChainEnv(k: NudoKlassConstraint): AstEnv {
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

/** 契约内 binder 表（ABS-01）：名字 → 绑定的约束（作用域 = 单条约束树） */
export type BinderTable = ReadonlyMap<string, NudoConstraint>;

/** binder 槽位 term（跨槽统一的稳定身份：dts 泛型投影据此归一） */
export function binderTerm(name: string): Term {
  return termVar(`bind:${name}`);
}

/** 浅去可选标记（结构比较 / 投影辅助；不修改原约束）。 */
function clearOptionalMarker(c: NudoConstraint): NudoConstraint {
  if (c.isOptional !== true) return c;
  const { isOptional: _o, ...rest } = c;
  return rest as NudoConstraint;
}

/** 给约束补上 undefined 臂（用于可选字段投影 / ref.at 可选槽）。 */
function constraintWithUndefined(c: NudoConstraint): NudoConstraint {
  const base = clearOptionalMarker(c);
  return toPlainConstraint(union(base, litC(undefined)));
}

/**
 * 约束数据结构等价（用于重复 bind 兼容判断与宏结果去重）。
 * `lazy` 只按 thunk 身份比较；builder 方法位不参与。
 */
function sameNudoConstraint(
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

/** 路径投影后的项：get(get(bind:a, "x"), "y") */
function termAtPath(base: Term, path: readonly string[]): Term {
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
function resolveRefTarget(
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

function mergeBinderTables(own: BinderTable, extra?: BinderTable): BinderTable {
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
function stripBinder(c: NudoConstraint): NudoConstraint {
  if (c.binder === undefined) return c;
  const { binder: _drop, ...rest } = c;
  return rest as NudoConstraint;
}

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
 * lit(v) 形态提取：prim + 唯一 eq(self, v)（and 展平一层）。
 * 非字面量形态 → { ok: false }。
 * ok:true 时 v 可为 undefined（lit(undefined) 合法，不得与「无字面量」混同）。
 */
function memberLitValue(m: NudoConstraint):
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
function stripRedundantPrimTypePred(a: Abs): Abs {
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

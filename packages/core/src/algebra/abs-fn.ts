/**
 * Abs 上的一等函数：shape 是 fn，实现在旁路（不污染 Shape）。
 * 与 term-registry 同一纪律：不给共享单例挂 impl。
 */

import type { Node } from "@babel/types";
import type { Abs, Confidence } from "./abs.ts";
import { abs } from "./abs.ts";
import { absKey } from "./key/abs-key.ts";
import type { AstEnv } from "./hof-types.ts";
import { noteHeapWrite } from "./state/heap-barrier.ts";
import { noteHeapBorn } from "./state/heap-birth.ts";
import { HEAP_SIDE_ABSENT, registerHeapSideCodec } from "./state/heap-side-tables.ts";

/** Abs 原生 env/builtin 实现（evaluator 优先） */
export type AbsSigImpl = (args: Abs[], thisVal?: Abs) => Abs | undefined;

/**
 * 已知不抛的 apply 返回面（裸 Abs，无 throws 通道）。
 * 等价 `Abs`，仅作意图标注：impl 作者写死「本 apply 不抛」时用它收窄签名，
 * 调用侧仍应经 `absOnly` / `isAbsApplyResult` 取 abs（`AbsFnImpl.apply` 静态面是宽的）。
 */
export type AbsApplyNoThrow = Abs;

/**
 * 已知不抛的 apply 实现签名（`AbsSigImpl` 的 apply 对偶）。
 * 返回裸 `Abs` = 不抛；需要 throws 面时改用 `AbsFnImpl["apply"]`（`AbsApplyReturn`）。
 */
export type AbsApplyNoThrowFn = (args: Abs[], thisVal?: Abs) => AbsApplyNoThrow;

/**
 * apply 契约返回的 throws 通道（H1 / DESIGN-003）。
 * `throws` 必填：不抛传 `never`。$call 统一路由——
 * always-throw（abs=never）→ NudoThrow 由调用边界收成 throws；
 * may-throw → pushThrowExit 记入调用方 throwExits（try/catch 可吸收）。
 * 包装 `callTranspiledExportFull` 必须走 `callTranspiledExportApply`，
 * 不得手拆 `.result`（会静默丢 throws 面）。
 *
 * 构造只经 `makeAbsApplyResult`（打上 brand）；`isAbsApplyResult` 只认 brand，
 * 避免裸对象靠 `!shape` 误判成 apply 结果、吞掉 throws 面。
 */
export type AbsApplyResult = {
  abs: Abs;
  throws: Abs;
  /** Discriminator stamped by makeAbsApplyResult. */
  readonly applyResult: true;
};

/** apply 可返回裸 Abs（无 throws）或带 throws 通道的 AbsApplyResult */
export type AbsApplyReturn = Abs | AbsApplyResult;

/** 唯一构造入口：打上 applyResult brand。 */
export function makeAbsApplyResult(abs: Abs, throws: Abs): AbsApplyResult {
  return { abs, throws, applyResult: true };
}

/** AbsApplyResult 判别：只认 brand（不靠 !shape 结构猜）。 */
export function isAbsApplyResult(v: AbsApplyReturn): v is AbsApplyResult {
  return (
    !!v &&
    typeof v === "object" &&
    (v as { applyResult?: unknown }).applyResult === true
  );
}

/**
 * apply 返回值取 abs 面（已知不抛 / 测试面只想看结果时用）。
 * 丢弃 throws 通道——若 impl 可能抛，必须走 `$call` 统一路由，不得用本函数吞 throws。
 */
export function absOnly(r: AbsApplyReturn): AbsApplyNoThrow {
  return isAbsApplyResult(r) ? r.abs : r;
}

export type AbsFnImpl = {
  params: string[];
  /** 可选：无 body 时走 relation（纯关系 fn） */
  body?: Node;
  async?: boolean;
  /** 声明时捕获的环境（闭包） */
  env?: AstEnv;
  kind?: string;
  /**
   * Bug 325：**函数种类**戳（async × generator 四象限）——原生
   * `Object.prototype.toString.call(f)` 据此给标签（Function /
   * AsyncFunction / GeneratorFunction / AsyncGeneratorFunction）。
   *
   * 与 `kind` 分开：`kind` 是**派发角色**维度（"protoMethod" = 内建原型
   * 方法值，抑制 $invokeInner 的回退再入），而类方法**同时**可能是
   * generator（`class A { *m(){} }`）⇒ 两种语义不能共用一个字段。
   */
  fnKind?: "function" | "async" | "generator" | "async-generator";
  /**
   * Bug 9：原生 fn.length（首个默认值/rest 形参前的形参数）——静态已知时
   * 记录（宿主函数 v.length / 全 Identifier 形参的 AST），$len / $get 的
   * f.length 折 exact；未记录（默认值/嵌套默认模式不可判）→ 保守 number≥0。
   */
  length?: number;
  /**
   * Bug 399：逐位「可省略」标记（与 `params` **同下标**，`true` = 该位有
   * 默认值 / 带 `?` / 是 rest ⇒ 调用方可省）。
   *
   * 为什么不能靠 `length` 代替：`length` 是「首个默认值/rest **前**的形参数」
   * ⇒ `f(a, b = 1, c)` 的 length = 1，但 `c` 仍**必选**（TS 语义：可选参数
   * 之后的参数仍必选）⇒ 必选元数 ≠ length。
   *
   * 消费侧：`leq.ts` 的 `fnRequiredArity`（先读本标记，缺省回退
   * `requiredFnArity` 的名字后缀判据）。
   */
  optionalParams?: boolean[];
  /**
   * 调用时直接派发（mock withArgs 等），优先于 body。
   * 返回裸 Abs = 不抛；返回 AbsApplyResult 时 throws 面经 $call 统一路由，
   * 不得在 apply 内自行 re-throw / pushThrowExit（会与 $call 路由叠算）。
   */
  apply?: (args: Abs[], thisVal?: Abs) => AbsApplyReturn;
  /**
   * 对象方法（ObjectMethod / 方法型 FunctionExpression）：$call 派发统一把
   * receiver（$call 第三参 thisVal；成员调用 = 接收者，直接调用 / call /
   * apply / bind 缺省 = undefined）注入 apply 的**首参**。shape.params 仍是
   * 用户可见形参（不含 receiver）；自由调用注入 undefined → this 为
   * unbound（JS 语义）。$new（可构造方法值）同样注入新实例。
   */
  bindThis?: boolean;
  /**
   * Optional content key for cache fingerprints. formatAbs cannot see
   * WeakMap-side mock semantics (returns/withArgs/callsFake), so hosts that
   * build mocks should stamp a stable fingerprint here.
   * relation-only 必填（未传时 relationFn 自动生成）。
   */
  fingerprint?: string;
  /** 无 body 时，按 paramTypes 做 α 替换得到返回 */
  relation?: {
    paramTypes: Abs[];
    returnType: Abs;
    /**
     * 声明的 throws 面（A3 / 架构债 A3+A4）：宿主会抛但声明侧不写 apply
     * 的 env 声明在此承载（错误品牌 Abs；缺省 / `never` = 不抛）。
     * 与 `AbsApplyResult.throws` 同一表示（不发明第二套）；D 路径 apply
     * （`$call` 关系臂）消费时经 `routeApplyThrows` 并入调用效果。
     */
    throws?: Abs;
    /**
     * 条件类型 infer：绑定 fromVar 后从 via 投出 inferVar
     * （`T extends (infer E)[]` → via: "arr"；`T extends Promise<infer U>` → "promise"）。
     */
    inferFrom?: { fromVar: string; via: "arr" | "promise"; inferVar: string };
    /** extends 不成立时的假分支（如 never） */
    condFallback?: Abs;
  };
  /** `@nudo:pure`：调用结果按实参记忆化（无副作用契约） */
  pureName?: string;
  /**
   * 源码面严格性（strict mode code → true；sloppy → false；未知不写）：
   * ESM 源 **∨** 序言含 `"use strict"` 指令（`code-text.ts#sourceIsStrict`），
   * 且 strict 代码区内词法继承（strict 函数体 / class 体内恒 strict）；
   * class 方法体恒 true。body 编译单元（`exec/body-fn.ts`）据此发射
   * `"use strict";`——块级函数声明、未声明赋值、形参/`arguments` 等
   * sloppy↔strict 分叉必须与模块运行（B run 的 strict 前缀）同口径，
   * 不能按函数猜。
   */
  strict?: boolean;
  /**
   * M4：transpile 静态判定的「无副作用面」facet（保守：任意赋值/自增/
   * 调用/delete/标签模板/非白名单 new 都算有副作用）。sort 等原生调用
   * 次数取决于算法内部的内建，仅在该 facet 在场时才真执行回调比较——
   * 副作用回调多执行不可回滚（外层绑定 n++ 会错定值）。
   */
  effectFree?: boolean;
  /**
   * R3：transpile 静态判定的「封闭」facet（保守）：体内所有标识符引用只
   * 绑定自身形参/体内声明/纯全局白名单——不读任何外层可变态。
   * promise then/catch 对 effectFree∧closed 回调允许同步执行：原生微任务
   * 时刻 ≠ 同步时刻，只有不读外层态的回调两个时刻求值无差（`v => v + x`
   * 读外层 x，同步执行会读到 drain 前旧值——假精确，须留在微任务路径）。
   */
  closed?: boolean;
};

/**
 * impl 存放位置：**Abs 对象上的 symbol 属性**（不可枚举），同时镜像写到该
 * Abs 当前的 fn shape 上，供既有的 `{ ...shape }` 派生点零成本继承。
 *
 * 为什么必须挂在对象上：仓内有 39 处 `a.shape = { … }` 的整体替换
 * （`packages/env/src/abs-helpers.ts` 的 `envFn`、harvester、descriptor…）。
 * 替换 shape 只丢 shape 上的 symbol ⇒ `getFnImpl` 返回 undefined ⇒ env 包
 * 47 个用例红。Abs 对象自己的 symbol 不受 shape 替换影响。
 *
 * 性能：attach 只发生在构造点；fork 深拷贝（`$copy`）在 fn 分支用
 * `carryFnImpl` 把 impl 搬到副本对象上——常态是 shape 上已有 symbol
 * （`{ ...s }` 已带），只花一次 symbol 读；只有 shape 被整体替换过的源
 * （envFn 那类）才写副本对象一次。WeakMap 只在非 fn shape 的 attach 兜底
 * （公开导出可能收到此类入参）。
 *
 * 不可枚举：可枚举 symbol 会被 `{ ...abs }` 派生带走，且自分析时 own-symbol
 * 落成的抽象槽会被渲染成 `@@sym#N`（与 INVAR 同一纪律）。
 */
const FN_IMPL = Symbol("nudo.fnImpl");
const implByAbs = new WeakMap<object, AbsFnImpl>();

/** 复用同一描述符对象：attach 点少但 `carryFnImpl` 的慢路径会用到。 */
const FN_IMPL_DESC: PropertyDescriptor = {
  value: undefined,
  writable: true,
  enumerable: false,
  configurable: true,
};

function setFnImplOn(a: Abs, impl: AbsFnImpl): void {
  FN_IMPL_DESC.value = impl;
  Object.defineProperty(a, FN_IMPL, FN_IMPL_DESC);
}

export function attachFnImpl(a: Abs, impl: AbsFnImpl): void {
  if (!a || typeof a !== "object") return;
  noteHeapWrite(a);
  if (a.shape?.k === "fn") {
    setFnImplOn(a, impl);
    (a.shape as Record<symbol, unknown>)[FN_IMPL] = impl;
    return;
  }
  implByAbs.set(a as object, impl);
}

export function getFnImpl(a: Abs): AbsFnImpl | undefined {
  if (!a || typeof a !== "object") return undefined;
  const own = (a as Record<symbol, unknown>)[FN_IMPL] as AbsFnImpl | undefined;
  if (own !== undefined) return own;
  const s = a.shape;
  if (s?.k === "fn") return (s as Record<symbol, unknown>)[FN_IMPL] as AbsFnImpl | undefined;
  return implByAbs.get(a as object);
}

/**
 * `$copy` 的 fn 分支专用：把 impl 迁移到副本。
 * 源 shape 的 symbol 已随 `{ ...s }` 到副本 shape 时无事可做（热路径只读
 * 一个 symbol 键）；否则读源的 Abs symbol，写副本对象（慢路径，仅
 * `envFn` 一类「构造后整体替换 shape」的函数会走到）。
 */
export function carryFnImpl(src: Abs, dst: Abs): void {
  const ds = dst.shape;
  if (ds?.k === "fn" && (ds as Record<symbol, unknown>)[FN_IMPL] !== undefined) return;
  const impl = (src as Record<symbol, unknown>)[FN_IMPL] as AbsFnImpl | undefined;
  if (impl === undefined) return;
  setFnImplOn(dst, impl);
  if (ds?.k === "fn") (ds as Record<symbol, unknown>)[FN_IMPL] = impl;
}

registerHeapSideCodec({
  name: "fn-impl",
  capture(target) {
    return getFnImpl(target) ?? HEAP_SIDE_ABSENT;
  },
  restore(target, state) {
    delete (target as Record<symbol, unknown>)[FN_IMPL];
    implByAbs.delete(target as object);
    if (state === HEAP_SIDE_ABSENT) return;
    const impl = state as AbsFnImpl;
    if (target.shape?.k === "fn") setFnImplOn(target, impl);
    else implByAbs.set(target as object, impl);
  },
  merge(states, baseline, merged) {
    if (merged.shape.k !== "fn") return HEAP_SIDE_ABSENT;
    return states.every((s) => Object.is(s, states[0])) ? states[0]! : (baseline ?? HEAP_SIDE_ABSENT);
  },
});

/** 标记纯函数（@nudo:pure）：调用结果可按实参记忆化 */
export function markPureFn(target: object, name: string): void {
  if (!target || typeof target !== "object") return;
  (target as { _memoize?: string })._memoize = name;
  const impl = getFnImpl(target as Abs);
  if (impl) impl.pureName = name;
}

/** 读纯函数标记（Abs impl 或对象属性 `_memoize`） */
export function pureFnNameOf(fn: unknown): string | undefined {
  if (!fn || (typeof fn !== "object" && typeof fn !== "function")) return undefined;
  const impl =
    typeof fn === "object" && (fn as Abs).shape !== undefined
      ? getFnImpl(fn as Abs)
      : undefined;
  if (impl?.pureName) return impl.pureName;
  return (fn as { _memoize?: string })._memoize;
}

/** 造一个带实现的 Abs 函数值 */
export function absFunction(
  params: string[],
  impl: Omit<AbsFnImpl, "params">,
  opts?: {
    name?: string;
    paramTypes?: Abs[];
    returnType?: Abs;
    slots?: Record<string, { value: Abs; optional?: boolean; readonly?: boolean }>;
    conf?: Confidence;
    /** Bug 9 可构造性 facet：true/false 已知，缺省未知（见 Shape k:"fn".ctor） */
    ctor?: boolean;
    /** Bug 9：原生 fn.length（impl.length 落地，$len 折 exact） */
    length?: number;
  },
): Abs {
  const a: Abs = {
    shape: {
      k: "fn",
      params,
      ...(opts?.name ? { name: opts.name } : {}),
      ...(opts?.paramTypes ? { paramTypes: opts.paramTypes } : {}),
      ...(opts?.returnType ? { returnType: opts.returnType } : {}),
      ...(opts?.slots ? { slots: opts.slots } : {}),
      ...(opts?.ctor !== undefined ? { ctor: opts.ctor } : {}),
      // Bug 399：逐位「可省略」标记 ⇒ 必选元数不再靠名字后缀猜
      // （默认形参在形参表面只是光秃秃的名字 ⇒ 被计成必选 ⇒ 假红）
      ...(impl.optionalParams ? { optionalParams: impl.optionalParams } : {}),
    },
    conf: opts?.conf ?? "exact",
  };
  // 必须在 attachFnImpl（写屏障入口）之前登记创建序号：否则 fork 臂内新造
  // 的函数值会被事务误判为 baseline，臂尾回滚把刚附上的 impl 摘掉。
  noteHeapBorn(a);
  attachFnImpl(a, {
    params,
    ...impl,
    ...(opts?.length !== undefined ? { length: opts.length } : {}),
  });
  return a;
}

/** IsConstructor 探针的靶：空体普通函数（反射探针不执行被探函数本体）。 */
const ctorProbeNoop = function nudoCtorProbe(): void {};

/**
 * Bug 182：`[[Construct]]` **恒抛**的宿主内建——`Symbol` / `BigInt` 按规范
 * 声明为「If NewTarget is not undefined, throw a TypeError」（ES2024
 * 20.4.1.1 / 21.2.1.1）⇒ IsConstructor 为真（探针放行），但作 `new` /
 * `Reflect.construct` 的 **target** 恒抛 TypeError。`ctor` facet 的操作语义
 * 是「能否被构造」⇒ 两者记 false（与 `$new` 的宿主探针 probeHostGlobalCtor
 * 结论一致）。
 */
const CTOR_ALWAYS_THROWS: ReadonlySet<unknown> = new Set<unknown>([Symbol, BigInt]);

/** 探针缓存（IsConstructor 是函数对象的不可变内部槽 ⇒ 结果恒定）。 */
const ctorProbeCache = new WeakMap<object, boolean>();

/**
 * Bug 182：规范的 IsConstructor 探针（ES2024 7.3.6 Reflect.construct step 4：
 * newTarget 非构造器 ⇒ TypeError）。靶是空体 noop ⇒ **不执行** v 本体，只按
 * v 作 newTarget 铸一个空对象（零可观察副作用）。
 *
 * 不得再用「有 prototype 属性」代理：`Proxy` 无 prototype 但**是**构造器
 * （假红），`Symbol` / `BigInt` 有 prototype 但恒抛（假绿）。
 */
function probeIsConstructor(v: Function): boolean {
  const cached = ctorProbeCache.get(v);
  if (cached !== undefined) return cached;
  let ok: boolean;
  try {
    Reflect.construct(ctorProbeNoop, [], v as unknown as new () => object);
    ok = true;
  } catch {
    ok = false;
  }
  ctorProbeCache.set(v, ok);
  return ok;
}

/**
 * 宿主 JS 函数的可构造性（Bug 9）：generator/async/async-generator 声明、
 * 箭头、内建方法不可 new；bind 产物取决于目标（未知）。
 * 函数声明/宿主构造器 → 可构造。求值引擎的函数声明编译成真实宿主函数，
 * `$new` / `$class(extends)` / 桥接包装按此 stamping。
 *
 * Bug 182：判据换成**规范 IsConstructor 探针**（probeIsConstructor）+ 恒抛
 * 内建表（CTOR_ALWAYS_THROWS）——此前用「有无 prototype 属性」代理，两个
 * 方向都错：`Proxy`（无 prototype，可构造）假红、`Symbol` / `BigInt`
 * （有 prototype，不可构造）假绿 ⇒ 同一值在 `new` 面与 `Reflect.construct`
 * 面给出相反结论。
 */
export function hostFnCtorFacet(v: Function): boolean | undefined {
  // Bug 9 求值引擎标记：transpile 把 generator/async 声明去种类化成普通
  // function——声明后挂 __nudoNonCtor，运行时按此识别不可 new
  // （先于探针：标记可在函数对象落地后的任意时刻挂上，不进探针缓存）
  if ((v as { __nudoNonCtor?: unknown }).__nudoNonCtor === 1) return false;
  const protoCtor = Object.getPrototypeOf(v)?.constructor?.name;
  if (
    protoCtor === "GeneratorFunction" ||
    protoCtor === "AsyncFunction" ||
    protoCtor === "AsyncGeneratorFunction"
  ) {
    return false;
  }
  // bind 产物：可构造性随目标（原生 [[Construct]] 转发目标）；此处不探
  // （探针会走通并返回 true，但保守口径保持不变——既有钉面）
  if (typeof v.name === "string" && v.name.startsWith("bound ")) return undefined;
  if (CTOR_ALWAYS_THROWS.has(v)) return false;
  return probeIsConstructor(v);
}

// --- stable key（relationFn fingerprint）---

/**
 * relationFn 稳定 fingerprint（同签名共享，见 §3.3 已知限制）。
 * 结构序列化统一走 abs-key.ts（覆盖 holes / fn slots / optionalParams /
 * ctor / obj 槽标志 / eff rejected / brand tv；无 α-rename）。
 */
export function relationFingerprint(
  paramTypes: Abs[],
  returnType: Abs,
): string {
  return `rel(${paramTypes.map((p) => absKey(p)).join(",")})=>${absKey(returnType)}`;
}

/**
 * 无 body、纯关系的 fn Abs。params 仅记 arity。
 *
 * **双写纪律：** 同一份关系数据必须同时写到——
 *   1. `shape.paramTypes` / `shape.returnType`  —— format / leq / 展示读这里
 *   2. `impl.relation`                         —— D 路径应用读这里
 * 两槽共享同一数组/对象引用（防内容分叉）；构造后请勿原地 mutate。
 *
 * 默认 conf="path"（与提升产物一致）。禁止静默对齐 absFunction 的 "exact"。
 * fingerprint 必填（call-budget）；未传时由 paramTypes+returnType 稳定序列化生成。
 * 同签名 relationFn 共享 fingerprint → 共享 budget 键（见 design §3.3 已知限制）。
 */
export function relationFn(
  paramTypes: Abs[],
  returnType: Abs,
  opts?: {
    params?: string[];
    conf?: Confidence;
    fingerprint?: string;
    inferFrom?: { fromVar: string; via: "arr" | "promise"; inferVar: string };
    condFallback?: Abs;
    /**
     * 声明的 throws 面（A3）：错误品牌 Abs（如 `errBrand("TypeError")`）；
     * 缺省 / `never` = 不抛。只在 `impl.relation` 承载（**不写 shape**）——
     * format / leq 无 throws 消费面，进 shape 会波及 `absKey` / fingerprint
     * 的结构序列化面；D 路径 apply（`$call` 关系臂）从 `impl.relation.throws`
     * 读并经 `routeApplyThrows` 路由（may-throw → pushThrowExit）。
     */
    throws?: Abs;
  },
): Abs {
  const params = opts?.params ?? paramTypes.map((_, i) => `x${i}`);
  const conf = opts?.conf ?? "path";
  const fingerprint =
    opts?.fingerprint ?? relationFingerprint(paramTypes, returnType);
  const a: Abs = {
    shape: {
      k: "fn",
      params,
      paramTypes,
      returnType,
    },
    conf,
  };
  attachFnImpl(a, {
    params,
    relation: {
      paramTypes,
      returnType,
      ...(opts?.inferFrom ? { inferFrom: opts.inferFrom } : {}),
      ...(opts?.condFallback ? { condFallback: opts.condFallback } : {}),
      ...(opts?.throws ? { throws: opts.throws } : {}),
    },
    fingerprint,
  });
  return a;
}

/**
 * 回调的类型谓词声明（BUG-367 / BUG-382）：`(x): x is number => …`。
 *
 * 谓词是**源码声明事实**，不参与 Abs 形状 / 指纹（回调未调用时与普通
 * boolean 回调不可区分）。HOF 在调用点按对象身份读取；`$fnVal` 创建时
 * 由转译器写入。
 */
export type FnTypePredicate = { paramIndex: number; typeOf: string };
const fnTypePredicates = new WeakMap<object, FnTypePredicate>();

export function setFnTypePredicate(a: Abs, predicate: FnTypePredicate): void {
  fnTypePredicates.set(a as object, predicate);
}

export function fnTypePredicateOf(a: Abs | undefined): FnTypePredicate | undefined {
  return a === undefined ? undefined : fnTypePredicates.get(a as object);
}

// Type-predicate declarations are immutable creation-time metadata. Snapshot /
// path-copy views must inherit them (otherwise a HOF callback copied across a
// fork loses its declared predicate domain); rollback/merge never deletes an
// established marker (monotonic identity, same posture as fn-parent-name).
registerHeapSideCodec({
  name: "fn-type-predicate",
  capture(target) {
    return fnTypePredicates.get(target as object) ?? HEAP_SIDE_ABSENT;
  },
  restore(target, state) {
    if (state !== HEAP_SIDE_ABSENT) {
      fnTypePredicates.set(target as object, state as FnTypePredicate);
    }
  },
  merge(states, baseline) {
    if (baseline !== HEAP_SIDE_ABSENT) return baseline;
    for (const s of states) if (s !== HEAP_SIDE_ABSENT) return s;
    return HEAP_SIDE_ABSENT;
  },
});

/** 仅写 shape 槽（E 路径 / §5.2 提升产物）；禁止 attachFnImpl */
export function shapeOnlyFn(
  paramTypes: Abs[],
  returnType: Abs,
  opts?: { params?: string[]; conf?: Confidence },
): Abs {
  const params = opts?.params ?? paramTypes.map((_, i) => `x${i}`);
  return abs(
    { k: "fn", params, paramTypes, returnType },
    undefined,
    undefined,
    opts?.conf ?? "path",
  );
}

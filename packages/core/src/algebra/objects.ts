/**
 * 结构层：对象槽位、spread、函数重载并。
 * 纪律：积之和默认；optional 塌缩是显式损失；函数并保输入→输出相关性。
 */

import type { Abs, Shape, Confidence } from "./abs.ts";
import { absKey, facetKey, predKey, termKey } from "./key/abs-key.ts";
import { abs, cloneAbsFacets, confJoin, litValue, unknown, never, strLit, str } from "./abs.ts";
import { noteDerivationJoin } from "./derivation.ts";
import { enumOwnKeys, setPropFlags, getPropFlags } from "./builtins/invariants.ts";
import { lookupObjAccessor, migrateAccessors, registerObjAccessor } from "./state/accessor-table.ts";
import { getFnImpl, isAbsApplyResult } from "./abs-fn.ts";
import { recordMayThrow, formatThrowsAbs, errorTypeAbs } from "./diagnostics/may-throw.ts";
import { NudoThrow } from "./diagnostics/nudo-throw.ts";
import {
  MAX_UNION_WIDTH,
  enterCall,
  exitCall,
  callBudgetKey,
  noteUnionWidthTruncation,
  stableCallId,
  truncatedAbs,
} from "./call-budget.ts";
import { classInstanceInnerOf, getEvalClass } from "./state/class-registry.ts";
import { noteHeapBorn } from "./state/heap-birth.ts";
import { noteHeapWrite } from "./state/heap-barrier.ts";
import { HEAP_SIDE_ABSENT, registerHeapSideCodec } from "./state/heap-side-tables.ts";

/**
 * Bug 84：internal 标记私有槽（私有字段 "#x" 混淆键落实例内层 obj）。
 * 原生私有字段是内部槽，对所有属性 introspection（for-in / hasOwnProperty
 * / keys / gOPN / spread / assign / stringify）不可见；$get/$set 直连键
 * 访问与 $in 槽存在性查询不受影响（Bug 78 语义）。必须用槽标志而非
 * 名字前缀过滤——合法公共字符串键 {"#x":1} 与私有槽同键空间共存。
 */
export type Slot = {
  value: Abs;
  optional?: boolean;
  readonly?: boolean;
  internal?: boolean;
  /** Bug 66：原型链解析槽（errorBrandAbs 的 name——原生经 X.prototype.name
   * 可见，非实例自有）。$get 直读 / $in 存在性照常；自有面 introspection
   * （hasOwnProperty / propertyIsEnumerable / Object.hasOwn / gOPN）折
   * false；$set 公有覆写落地转自有（e.name = "X" 原生建自有可枚举属性）。 */
  inherited?: boolean;
  /** Bug 73：计算 symbol 键投影槽（[Symbol.X] → "@@X"，transpile 期
   * $set opts.symbolKey 打标）。原生 symbol 键对 JSON.stringify 等
   * 字符串键枚举面不可见；字面量字符串键 {"@@lit":1} 无标记、照常
   * 序列化——不得用 "@@" 前缀语法过滤（会误滤）。$get/$set/$in 直连
   * 键访问不受影响。 */
  symbolKey?: boolean;
  /** Phase 4 词法绑定 cell 的内部值槽：值直接存 Abs；槽级结构 leq 不做
   * 「同 prim 字面量可赋」拓宽（保持 1 ⊭ 2，循环不动点检测不提前收敛），
   * join 走 `joinAbs` 而非普通槽的 `joinValues`。仅 runtime/cell.ts 创建。 */
  cell?: boolean;
};

/** ES 规范数组下标（无前导零、< 2^32-1）；非规范键返回 undefined */
export function canonicalArrayIndex(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isInteger(v) && v >= 0 && v < 4294967295) {
    return v;
  }
  if (typeof v === "string" && /^(0|[1-9]\d*)$/.test(v)) {
    const n = Number(v);
    if (n < 4294967295) return n;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// 函数 expando 槽面所有权（$set fn 臂与 $copy 快照共用）
//
// fn Abs 的 slots 有两种来源：
// - 出生自带（env 的 dual-facet 静态面如 Number.isFinite）——就地突变会
//   跨 run 泄漏，写路径必须维持只读；
// - 求值期 expando（`g.x = 1`）——引用语义可写。
// 登记表放本模块（叶子侧）避免 containers/obj.ts ↔ containers/member.ts
// 互相 import 形成模块环（环会让 run.ts 的 transpile 绑定在求值期为
// undefined）。
// ---------------------------------------------------------------------------
const userFnSlotOwners = new WeakSet<object>();

/** 标记 fn Abs 的槽面归求值引擎所有（可写 expando）。 */
export function markUserFnSlots(a: Abs): void {
  userFnSlotOwners.add(a as object);
}

/** 该 fn Abs 的槽面是否可写（引擎自建 expando）。 */
export function isUserFnSlotOwner(a: Abs): boolean {
  return userFnSlotOwners.has(a as object);
}

/** $copy 快照迁移：源槽面可写 ⇒ 副本同样可写（副本独立、臂内写不丢失）。 */
export function migrateUserFnSlots(from: Abs, to: Abs): void {
  if (userFnSlotOwners.has(from as object)) userFnSlotOwners.add(to as object);
}

// ---------------------------------------------------------------------------
// Bug 381 / 383：用户转换钩子（ToPrimitive / ToPropertyKey / JSON toJSON）
// 的**调用面**（`$invoke` 基建）——单一事实源，381 与 383 共用。
//
// 修前：隐式强转路径只对钩子槽做**存在性判定**（isNullProtoWithoutCoercer
// / template.ts 的「钩子存在 → 不折默认标签」闸门）⇒ 钩子体**从不执行** ⇒
// 钩子体的副作用（计数器 / 捕获变量写）与它的 throw 域一并丢失 ⇒ 引擎把
// 「钩子体确定抛错」折成**确定不抛**（假阴性）。
//
// 修后：钩子体**真调用**——副作用与 throw 域随之而来（钩子体抛错 → NudoThrow
// 传播 → 用户 try/catch 可吸收 ⇒ 原生同款）。值面仍保守（抽象）：钩子返回值
// 不参与值域折叠（除非调用点显式取用），保持 sound。
// ---------------------------------------------------------------------------

/** 用户转换钩子名（@@toPrimitive 的 symbol 键按 Bug 82 投影为 "@@toPrimitive" 槽） */
export type CoercionHookName = "valueOf" | "toString" | "@@toPrimitive" | "toJSON";

/**
 * ToPrimitive 的 hint——决定 OrdinaryToPrimitive 的钩子顺序：
 * - "default" / "number"：valueOf 先、toString 后（`+` 运算符 / Number()）
 * - "string"：toString 先、valueOf 后（模板 / String() / ToPropertyKey）
 */
export type CoercionHint = "default" | "string" | "number";

/** 钩子调用面（拿到即可调用：副作用 + throw 域随之而来） */
export type CoercionHook = {
  /** 钩子名（诊断用） */
  name: CoercionHookName;
  /** 调用钩子体（this = 接收者；args = 钩子实参） */
  call: (args: Abs[]) => Abs;
};

/** 钩子槽探测深度上限（原型链兜底——防病态链） */
const HOOK_LOOKUP_MAX_DEPTH = 16;

/**
 * obj 接收者上的钩子槽探测（自有槽 → 原型链 protoTable）。
 * 返回 undefined = 该名上没有钩子槽。
 */
function hookSlotAbs(recv: Abs, name: string, depth: number): Abs | undefined {
  if (depth > HOOK_LOOKUP_MAX_DEPTH) return undefined;
  const s = recv.shape;
  if (s.k !== "obj") return undefined;
  const slots = s.slots;
  if (slots && Object.prototype.hasOwnProperty.call(slots, name)) {
    const v = slots[name]!.value;
    if (v && typeof v === "object" && "shape" in (v as object)) return v as Abs;
    return undefined;
  }
  const proto = getProtoAbs(recv);
  if (proto && proto !== recv) return hookSlotAbs(proto, name, depth + 1);
  return undefined;
}

/** 钩子值是否为可调用 fn（对象字面量方法 / 方法型函数表达式 → $fnVal Abs） */
function isCallableHookAbs(v: Abs | undefined): boolean {
  return !!v && v.shape.k === "fn" && getFnImpl(v)?.apply !== undefined;
}

/**
 * 用户转换钩子的调用面探测（obj 自有槽 → 原型链 → 类实例内层 → 类原型方法）。
 * 返回 undefined = 接收者没有该钩子（走默认 ToPrimitive）。
 */
export function coercionHookOf(recv: Abs, name: CoercionHookName): CoercionHook | undefined {
  if (recv.shape.k === "obj") {
    const v = hookSlotAbs(recv, name, 0);
    if (v && isCallableHookAbs(v)) {
      return { name, call: (args) => callHookFn(v, args, recv, name) };
    }
    return undefined;
  }
  if (recv.shape.k === "brand") {
    // 类实例：内层闭 obj 的自有槽 → 类原型方法（spec.methods）
    const inner = classInstanceInnerOf(recv);
    if (inner) {
      const v = hookSlotAbs(inner, name, 0);
      if (v && isCallableHookAbs(v)) {
        return { name, call: (args) => callHookFn(v, args, recv, name) };
      }
    }
    const spec = getEvalClass(recv.shape.name);
    const m = spec?.methods?.[name];
    if (m) return { name, call: (args) => m(recv, ...args) };
  }
  return undefined;
}

/**
 * 钩子体调用（fn Abs → apply 派发）。
 * - bindThis（对象方法 / 类方法）：receiver 经首参注入（与 $call 同口径）
 * - throws 通道：apply 返回 AbsApplyResult 时按 $call 的 routeApplyThrows
 *   口径路由（always-throw → NudoThrow；may-throw → 记 may-throw）
 * - 调用预算：enterCall/exitCall（递归自调用按 cycle/depth 截断，不炸栈）
 */
function callHookFn(fnAbs: Abs, args: Abs[], thisVal: Abs, name: string): Abs {
  const impl = getFnImpl(fnAbs);
  if (!impl || !impl.apply) return unknown;
  let a = args;
  let t: Abs | undefined = thisVal;
  if (impl.bindThis) {
    a = [thisVal, ...args];
    t = undefined;
  }
  const key = callBudgetKey("coerce-hook", stableCallId(fnAbs as object), a);
  if (!enterCall(key, `coercion hook ${name}`)) return truncatedAbs();
  try {
    const r = impl.apply(a, t);
    if (isAbsApplyResult(r)) {
      if (r.throws.shape.k !== "never") {
        if (r.abs.shape.k === "never") throw new NudoThrow(r.throws);
        recordMayThrow({
          kind: formatThrowsAbs(r.throws) ?? "Error",
          cause: `user coercion hook ${name} may throw`,
        });
      }
      return r.abs;
    }
    return r;
  } finally {
    exitCall();
  }
}

/** 钩子返回值是否为原语（ToPrimitive 的「是原语」判定） */
function isPrimitiveResult(r: Abs): boolean {
  const t = r.term;
  if (t?.op === "lit") {
    const v = t.value;
    return v === null || v === undefined || (typeof v !== "object" && typeof v !== "function");
  }
  return r.shape.k === "prim";
}

/**
 * ToPrimitive 的**钩子调用面**（Bug 381）：按 hint 顺序调用用户的
 * @@toPrimitive / valueOf / toString 钩子。
 * - 返回 undefined = 没有用户钩子（走默认 ToPrimitive：Object.prototype 的
 *   valueOf/toString 恒 total 且无副作用 ⇒ 不调用）
 * - 返回值非原语（钩子返回对象）→ 继续试下一个钩子（原生同款）；全部非原语
 *   → undefined（调用方按「不可判」保守）
 */
export function invokeToPrimitiveHook(recv: Abs, hint: CoercionHint): Abs | undefined {
  // 原生 ToPrimitive 步骤 1：@@toPrimitive 优先（实参 = hint 字符串）
  const exotic = coercionHookOf(recv, "@@toPrimitive");
  if (exotic) {
    const r = exotic.call([strLit(hint)]);
    return isPrimitiveResult(r) ? r : undefined;
  }
  if (hint === "string") {
    // OrdinaryToPrimitive(string)：toString 先。**缺省** toString
    // （Object.prototype.toString）恒返回原语 ⇒ 原生**不再**回退 valueOf
    // （`String({valueOf(){n++}})` 原生不调 valueOf）。
    const h = coercionHookOf(recv, "toString");
    if (!h) return undefined;
    const r = h.call([]);
    if (isPrimitiveResult(r)) return r;
    // 用户 toString 返回非原语 → 原生回退 valueOf
    const hv = coercionHookOf(recv, "valueOf");
    if (!hv) return undefined;
    const rv = hv.call([]);
    return isPrimitiveResult(rv) ? rv : undefined;
  }
  // OrdinaryToPrimitive(number/default)：valueOf 先。缺省 valueOf 返回**对象**
  // （非原语）⇒ 继续试 toString（原生同款次序）。
  const hv = coercionHookOf(recv, "valueOf");
  if (hv) {
    const rv = hv.call([]);
    if (isPrimitiveResult(rv)) return rv;
  }
  const h = coercionHookOf(recv, "toString");
  if (!h) return undefined;
  const r = h.call([]);
  return isPrimitiveResult(r) ? r : undefined;
}

/**
 * 对象 → 原语（ToPrimitive(hint)）的**值面**：执行用户钩子并返回结果。
 *
 * BUG-142：`invokeToPrimitiveHook` 早已被 `Number()` / 松散相等面调用，
 * 但 `+ - * /`、关系比较、模板拼接各自用「槽是否存在」另判一次，钩子
 * 结果被丢弃 ⇒ 同一钩子体在 `Number(o)` 精确、在 `o * 2` 未知并假记
 * TypeError。本函数是这些算子面的统一转换口：
 * - 有用户钩子（@@toPrimitive / toString / valueOf）⇒ 返回钩子结果；
 * - 闭普通对象无自有钩子 ⇒ 继承 Object.prototype.toString ⇒
 *   `"[object Object]"`（number hint 继续由调用方 ToNumber 成 NaN）；
 * - open / index / 不可判 → undefined（调用方保持保守）。
 *
 * 只处理 `obj`：内建 brand 的固定原型表由 `builtinBrandToPrimitive` 负责
 * （避免 objects ⇄ arithmetic 环）。
 */
export function toPrimitiveCoercionOf(a: Abs, hint: CoercionHint): Abs | undefined {
  if (a.shape.k !== "obj") return undefined;
  if (isNullProtoObj(a) && isNullProtoWithoutCoercerSlot(a)) {
    throw new NudoThrow(errorTypeAbs("TypeError"));
  }
  const hooked = invokeToPrimitiveHook(a, hint);
  if (hooked !== undefined) return hooked;
  const so = a.shape as {
    slots?: Record<string, unknown>;
    open?: boolean;
    index?: unknown;
  };
  // 未知成员可能藏 coercer / default Object.prototype 方法不成立 ⇒ 不折。
  if (so.open || so.index || isNullProtoObj(a)) return undefined;
  const hasOwn = (name: string): boolean =>
    Boolean(so.slots && Object.prototype.hasOwnProperty.call(so.slots, name)) ||
    lookupObjAccessor(a, name) !== undefined;
  if (hasOwn("@@toPrimitive")) return undefined;
  // 自有 toString 已由 invokeToPrimitiveHook 走过；返回非原语 ⇒ 原生走
  // valueOf 后仍非原语 ⇒ TypeError（不可折成默认 tag）。
  if (hasOwn("toString")) return undefined;
  // 余下形态（无自有 toString）：Object.prototype.toString 恒返回原语 ⇒
  // string hint 的 OrdinaryToPrimitive 直接取它；number/default hint 的
  // valueOf（自有或继承）返回对象后也回退到它。
  const tag = defaultObjectTagOf(a);
  return tag === undefined ? undefined : strLit(`[object ${tag}]`);
}

/**
 * 钩子调用（Bug 381 的 `$invoke` 面）：返回 undefined = 无该钩子。
 * 钩子体抛错 → NudoThrow 传播（调用点的 try/catch 可吸收 ⇒ 原生同款）。
 */
export function invokeCoercionHook(
  recv: Abs,
  name: CoercionHookName,
  args: Abs[] = [],
): Abs | undefined {
  const hook = coercionHookOf(recv, name);
  if (!hook) return undefined;
  return hook.call(args);
}

/**
 * 默认 Object.prototype.toString 标签（ToString 缺省面）：
 * "[object Object]"（@@toStringTag 覆写优先——与 template.ts 同口径）。
 * 仅闭 obj 走此面（open/index 形不可判 → undefined）。
 */
function defaultObjectTagOf(a: Abs): string | undefined {
  if (a.shape.k !== "obj") return undefined;
  const s = a.shape as { slots?: Record<string, Slot>; open?: boolean; index?: unknown };
  if (s.open || s.index) return undefined;
  const acc = lookupObjAccessor(a, "@@toStringTag");
  if (acc?.get) {
    const lr = litValue(acc.get(a));
    return lr.ok && typeof lr.value === "string" ? lr.value : undefined;
  }
  const slots = s.slots;
  if (slots && Object.prototype.hasOwnProperty.call(slots, "@@toStringTag")) {
    const lr = litValue(slots["@@toStringTag"]!.value);
    return lr.ok && typeof lr.value === "string" ? lr.value : undefined;
  }
  return "Object";
}

/**
 * 计算键写（`o[k]=v` / `{[k]:v}`）的 `index.key` 域：先按 ToPropertyKey
 * 语义投影键 Abs——非字面量抽象 string/number/boolean/bigint 及其这些
 * 原语/非 symbol 字面量的联合，运行时 ToPropertyKey 必落字符串 ⇒ 收成
 * `str()`；any/unknown/object/symbol/混合域不可判 ⇒ `unknown`（fail-closed）。
 * 已有 `index.key`（声明索引签名或前次写累积）存在时用 joinAbs 保守并域，
 * 不得丢弃。字面量键（propertyKeyOf 命中）与 symbol 槽路径由调用方分流。
 */
export function computedPropertyKeyDomain(key: Abs, prev?: Abs): Abs {
  const stringKey = (a: Abs): boolean => {
    if (a.shape.k === "never") return true;
    if (a.term?.op === "lit") return typeof a.term.value !== "symbol";
    if (a.shape.k === "prim") {
      const type = (a.shape as { type?: string }).type;
      return (
        type === "string" ||
        type === "number" ||
        type === "boolean" ||
        type === "bigint"
      );
    }
    if (a.shape.k === "sum") return a.shape.members.every(stringKey);
    return false;
  };
  const derived = stringKey(key) ? str() : unknown;
  return prev === undefined ? derived : joinAbs(prev, derived);
}

/**
 * ES ToPropertyKey 的折叠：null→"null"、undefined→"undefined"、
 * true/false→"true"/"false"、number/bigint/string → String(v)（ToString）。
 * 必须看 term——litValue 把 lit(undefined) 吞成哨兵 undefined。
 * 抽象 / symbol 返回 undefined（调用方保守处理）。
 *
 * Bug 383：**对象键**也走 ToPropertyKey（ToPrimitive(string) → ToString）——
 * 钩子**真调用**（与 Bug 381 的钩子调用面同口径：副作用与 throw 域随之而来）。
 * 修前只认字面量 term ⇒ 对象键落「抽象键」臂 ⇒ 写被静默丢弃、键的强制
 * 转换副作用全丢。
 */
export function propertyKeyOf(a: Abs | undefined): string | undefined {
  if (a === undefined) return undefined;
  // 非 Abs 实参（部分调用点传裸 JS 值——如 $del 的键）→ 不可判，保守返回
  if (!a || typeof a !== "object" || !("shape" in (a as object))) return undefined;
  if (a.term?.op !== "lit") {
    // 对象键（obj / brand 接收者）→ ToPropertyKey；其余（抽象 var/app 等）
    // 不可判 → undefined（调用方按抽象键处理）
    if (a.shape.k !== "obj" && a.shape.k !== "brand") return undefined;
    // 抽象 term（var / app）不是具体对象 → 不得调钩子（不可判）
    if (a.term?.op === "var" || a.term?.op === "app") return undefined;
    // ToPrimitive(string) → ToString（钩子真调用）
    const prim = invokeToPrimitiveHook(a, "string");
    if (prim !== undefined) {
      const lv = litValue(prim);
      if (!lv.ok) return undefined;
      const v = lv.value;
      if (typeof v === "symbol") return undefined;
      if (v === null) return "null";
      if (v === undefined) return "undefined";
      if (typeof v === "object" || typeof v === "function") return undefined;
      return String(v);
    }
    // 无用户钩子 → 默认 Object.prototype.toString（"[object Object]"）
    const tag = defaultObjectTagOf(a);
    if (tag === undefined) return undefined;
    return `[object ${tag}]`;
  }
  const v = a.term.value;
  if (typeof v === "symbol") return undefined;
  return String(v);
}

export type ObjShape = {
  k: "obj";
  slots: Record<string, Slot>;
  /** `fromWrite`：索引域来自计算键**写**累积（非声明索引签名）⇒ 只有被写过
   *  的键保证存在，任意键读要并 undefined（见 `$idxSet` / 读面）。 */
  index?: { key: Abs; value: Abs; fromWrite?: boolean };
  open?: boolean;
};

export function objOf(
  slots: Record<string, Slot>,
  opts?: { index?: { key: Abs; value: Abs; fromWrite?: boolean }; open?: boolean },
): Abs {
  const shape: ObjShape = { k: "obj", slots };
  if (opts?.index) shape.index = opts.index;
  if (opts?.open) shape.open = true;
  const a: Abs = { shape, conf: "exact" };
  noteHeapBorn(a);
  return a;
}

export function isObj(a: Abs): a is Abs & { shape: ObjShape } {
  return a.shape.k === "obj";
}

/**
 * 自有槽位读取。slots 是普通对象，直接 `slots[key]` 会让 `__proto__` /
 * `toString` / `valueOf` 等键命中 Object.prototype 原型链，得到既非 slot
 * 又 truthy 的原生值（历史 bug 模式，已两次复发）。所有跨来源 key 的槽位
 * 读取必须走这里。
 */
export function getSlot<S extends { value: Abs }>(
  slots: Record<string, S>,
  key: string,
): S | undefined {
  return Object.prototype.hasOwnProperty.call(slots, key) ? slots[key] : undefined;
}

/**
 * 自有槽位写入。必须走 defineProperty：`slots[k] =` 在 k==="__proto__" 时
 * 触发宿主 [[SetPrototypeOf]]，键静默丢失（与 getSlot 同族历史 bug）。
 */
export function setSlot<S extends { value: Abs }>(
  slots: Record<string, S>,
  key: string,
  slot: S,
): void {
  // `__proto__` 必须走 defineProperty：普通赋值会改写原型而不是建自有槽。
  // 其余键普通赋值即可——它与「enumerable/writable/configurable 全 true 的
  // 自有数据属性」语义一致（槽表是引擎自有的普通 Record，不冻结、不挂
  // accessor；访问器在 accessorTable 侧表），却避开了 defineProperty 的慢
  // 路径。整图拷贝（copyWithMemo → setSlot）实测 `setSlot` 占 self-time
  // 33%，是对象导出型 bundle 的主要成本。
  if (key === "__proto__") {
    Object.defineProperty(slots, key, {
      value: slot,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    return;
  }
  slots[key] = slot;
}

/**
 * 原型侧表：setProtoAbs 记录对象原型 Abs（对象原型细节此前不建模——
 * 对象字面量方法 super 派发（Bug 19）需沿 home object 原型链查找）。
 * 键为 Abs 对象身份（与 accessorTable 同口径；不可变更新产生新 Abs 时
 * 不迁移——super 派发只发生在构造后直接调用的接收者上）。
 */
const protoTable = new WeakMap<object, Abs>();

/** 读取对象原型 Abs（未设定/非对象原型 → undefined） */
export function getProtoAbs(o: Abs): Abs | undefined {
  return protoTable.get(o);
}

/**
 * Bug 205：实例（brand 接收者）的真实 [[Prototype]] 记录。
 *
 * brand 实例此前**不记录** [[Prototype]]——原型被替换（`F.prototype = {}`）/
 * `setPrototypeOf` 之后，instanceof 只能按构造器**名**匹配（unsound 的肯定
 * 判断：类型守卫会走错分支）。本表按 Abs 对象身份记实例的原型对象：
 * - 构造期捕获（exec/class/declare.ts 的 `$new`）——换原型前造的实例记旧
 *   原型，换后造的新实例记新原型（原生 "false|true" 的区分依据）；
 * - `setPrototypeOf` 更新（下方 setProtoAbs）。
 *
 * 与 protoTable（obj 接收者）分表：protoTable 参与 super 派发 / 原型链写门，
 * 语义是「对象原型」；本表只服务 instanceof 的 [[Prototype]] 身份比较。
 */
const instanceProtoTable = new WeakMap<object, Abs>();

/** 读实例记录的 [[Prototype]]（未记录 → undefined） */
export function getInstanceProto(o: Abs): Abs | undefined {
  return instanceProtoTable.get(o as object);
}

/** 记实例的 [[Prototype]]（构造期捕获 / setPrototypeOf 更新） */
export function setInstanceProto(o: Abs, proto: Abs): void {
  noteHeapWrite(o);
  instanceProtoTable.set(o as object, proto);
}

/**
 * 不可变原型对象（原生 ImmutablePrototypeExoticObject）：[[SetPrototypeOf]]
 * 拒绝**非 null** 原型（抛 TypeError / Reflect 返 false）；**置 null 放行**
 * （ES2024 10.4.1.2 的 Object.prototype.[[SetPrototypeOf]] 只在 V 非 null
 * 时抛——Object.prototype 的 [[Prototype]] 本就是 null ⇒ 空操作；node v26
 * 实测 `Object.setPrototypeOf(Object.prototype, null)` 不抛、
 * `Reflect.setPrototypeOf(Object.prototype, null)` 返 true）。
 *
 * 规范 + V8 实测（node）：**仅 `Object.prototype`** 是不可变原型——
 * `Object.setPrototypeOf(Object.prototype, {})` → TypeError: Immutable
 * prototype object 'Object.prototype' cannot have their prototype set；
 * 其余内建原型（Array/Function/String/… .prototype）**可**改。
 *
 * 判定按 brand 名（与 builtins/ctor.ts 的 isObjectProtoBrand 同口径——
 * Object.prototype 单例的 brand 名恒为 "Object.prototype"）。
 */
export function isImmutableProtoAbs(o: Abs): boolean {
  const s = o.shape;
  return s.k === "brand" && s.name === "Object.prototype";
}

/**
 * 原型链环检测（Bug 385）：沿**新原型**的 [[Prototype]] 链上溯，若已到达
 * `target` ⇒ 设定会建出活原型环 ⇒ 原生拒绝（`Object.setPrototypeOf` 抛
 * TypeError: Cyclic __proto__ value；`Reflect.setPrototypeOf` 返 false）。
 *
 * 走 protoTable（obj 接收者）+ instanceProtoTable（brand 接收者的
 * [[Prototype]]）——两者都是 setPrototypeOf / 构造期记的真实原型边。
 */
export function protoChainContains(proto: Abs, target: Abs): boolean {
  const seen = new Set<object>();
  let cur: Abs | undefined = proto;
  while (cur && !seen.has(cur as object)) {
    if (cur === target) return true;
    seen.add(cur as object);
    cur = getProtoAbs(cur) ?? getInstanceProto(cur);
  }
  return false;
}

/**
 * 对象字面量非计算 `__proto__: v` / `Object.setPrototypeOf(o, v)` / `o.__proto__ = v`
 * 的原型设定（保守建模）：
 * - v 为 null → null-proto（无 Object.prototype 回退）
 * - v 为 object → 保守 open（继承读不折 exact undefined；原型细节不建模）
 * - v 为 primitive → 原生忽略（对象字面量）；setter 路径由调用方决定是否 TypeError
 *
 * Bug 385 / 386：**不可变原型**（Object.prototype）与**原型环**在写入前拒绝
 * （原生 [[SetPrototypeOf]] 返 false / Object.setPrototypeOf 抛 TypeError）——
 * 引擎此前**静默接受**非法写入并建出 native 不存在的活原型环（后续所有原型
 * 链观察都跑在环上，产出与 native 不可比的值）。
 */
export function setProtoAbs(o: Abs, proto: Abs): Abs {
  const pvR = litValue(proto);
  const pv = pvR.ok ? pvR.value : undefined;
  if (pv === null) {
    // Bug 1077：不可变原型（Object.prototype）置 **null** ——原生允许且是空操作
    // （Object.prototype 的 [[Prototype]] 本就是 null；ES2024 10.4.1.2 的
    // Object.prototype.[[SetPrototypeOf]] 只在 V 非 null 时抛；node v26 实测
    // `Object.setPrototypeOf(Object.prototype, null)` 不抛）。**不落 null-proto
    // 标记**——那会把 Object.prototype 的原型链面改成「无 Object.prototype
    // 回落」（原生 "toString" in Object.prototype === true ⇒ 不可改）。
    if (isImmutableProtoAbs(o)) return o;
    return markNullProtoObj(o);
  }
  if (proto.term?.op === "lit" && (pv === undefined || typeof pv !== "object")) {
    return o;
  }
  // Bug 386：不可变原型对象——[[SetPrototypeOf]] 一律拒绝（不写、不改标记）
  if (isImmutableProtoAbs(o)) {
    recordMayThrow({
      kind: "TypeError",
      cause: "Object.setPrototypeOf on immutable prototype object (Object.prototype)",
    });
    return o;
  }
  // Bug 385：原型环——新原型链上溯已含 o ⇒ 拒绝建环
  if (protoChainContains(proto, o)) {
    recordMayThrow({ kind: "TypeError", cause: "Object.setPrototypeOf would create a prototype cycle" });
    return o;
  }
  if (isObj(o)) {
    noteHeapWrite(o);
    (o.shape as { open?: boolean }).open = true;
    // 记录原型（对象原型）：super 派发 / 原型链查找用（Bug 19）
    protoTable.set(o, proto);
  } else if (o.shape.k === "brand") {
    // Bug 205：brand 接收者（类 / 函数实例）此前**完全不记**原型——
    // `Object.setPrototypeOf(f, {})` 之后引擎对原型链无知，instanceof 只能
    // 按构造器名匹配（unsound 的肯定判断）。此处记下真实 [[Prototype]]。
    setInstanceProto(o, proto);
  }
  return o;
}

/**
 * Bug 109：obj 源的枚举自有槽视图（enumOwnKeys 同口径——defineProperty
 * 记的 enumerable:false 自有键与 internal 私有槽剔除）。spread/rest 的
 * CopyDataProperties 面。主过滤在 $spread（getter 物化前，Abs 身份带
 * flag 侧表时）；此处兜底（副本 abs 无 flag 表 → enumOwnKeys 幂等全过）。
 */
function enumSlotsOf(over: Abs): Record<string, Slot> {
  if (over.shape.k !== "obj") return {};
  const slots = over.shape.slots;
  const ks = enumOwnKeys(over, slots);
  if (ks.length === Object.keys(slots).length) return slots;
  const out: Record<string, Slot> = {};
  for (const k of ks) out[k] = slots[k]!;
  return out;
}

/**
 * spread：base ⊕ over（右侧覆盖，不是 join）
 * 未出现在 over 的 key 保留 base；over 的 key 覆盖。
 *
 * BUG-1071：源键集不可判（抽象源 / 抽象 base / 已标「键集不完备」的一侧）
 * 时给结果打 `markKeySetOpenAbs`——`open` 只是「缺槽读保守」，不表示自有
 * 键集未知（`Object.create(proto)` 也置 open 但键集已知，BUG-326 口径）。
 * 键家族（Object.keys 等）与原型链读面据此折 partial / 不折精确继承值。
 */
export function spread(base: Abs, over: Abs): Abs {
  if (!isObj(base) && !isObj(over)) {
    // 其中一侧 unknown：结果 open + 保留已知（未知侧的键集未知 ⇒ 标记）
    if (isObj(over)) {
      const out: Abs = { shape: { ...over.shape, open: true }, conf: confJoin(base.conf, over.conf) };
      noteHeapBorn(out);
      return markKeySetOpenAbs(out);
    }
    if (isObj(base)) {
      const out: Abs = { shape: { ...base.shape, open: true }, conf: confJoin(base.conf, over.conf) };
      noteHeapBorn(out);
      return markKeySetOpenAbs(out);
    }
    return unknown;
  }
  if (!isObj(over)) {
    // 原生非对象源：{...'ab'} 按 code point 数字键展开、{...[1,2]} 按
    // 下标键展开（hole 跳过）、prim 字面量（number/bool/null/undefined/
    // bigint/symbol）忽略；抽象（未知长 arr/抽象字符串/brand 等）保守 open
    const t = over.term;
    if (t?.op === "lit") {
      const v = t.value;
      if (
        v === null ||
        v === undefined ||
        typeof v === "number" ||
        typeof v === "boolean" ||
        typeof v === "bigint" ||
        typeof v === "symbol"
      ) {
        // 忽略源：base 原样（无 base 的裸 spread 由调用方保证 base 非空）
        if (!isObj(base)) return unknown;
        const out: Abs = { shape: { ...base.shape }, conf: confJoin(base.conf, over.conf) };
        noteHeapBorn(out);
        return keySetIncompleteAbs(base) ? markKeySetOpenAbs(out) : out;
      }
    }
    const indexSlots = spreadIndexSlots(over);
    if (indexSlots && isObj(base)) {
      const slots: Record<string, Slot> = { ...base.shape.slots };
      for (const [k, s] of Object.entries(indexSlots)) setSlot(slots, k, s);
      const shape: ObjShape = { k: "obj", slots };
      if (base.shape.open) shape.open = true;
      const out: Abs = { shape, conf: confJoin(base.conf, over.conf) };
      noteHeapBorn(out);
      return keySetIncompleteAbs(base) ? markKeySetOpenAbs(out) : out;
    }
    // 既有保守路径：over 不可判定 → open。但源键集**可判**的形态保持旧口径：
    // 内建 brand（Error/Map/… 的枚举面已知，本模型不展开其内部槽）与非字符串
    // prim（number/boolean/bigint/nullish/symbol 恒无自有枚举键）。否则
    // `Object.keys({...new Error("m")})` 会从精确 `0` 退成 partial。
    if (!isObj(base)) return unknown;
    const keyFaceKnown =
      over.shape.k === "brand" ||
      (over.shape.k === "prim" && over.shape.type !== "string");
    const out: Abs = {
      shape: { ...base.shape, open: true },
      conf: confJoin(base.conf, "partial"),
    };
    noteHeapBorn(out);
    return keySetIncompleteAbs(base) || keySetIncompleteAbs(over) || !keyFaceKnown
      ? markKeySetOpenAbs(out)
      : out;
  }
  if (!isObj(base)) {
    // Bug 109：over 侧枚举视图（CopyDataProperties）——defineProperty 记的
    // enumerable:false 自有键与 internal 私有槽不拷贝。
    // BUG-1071：base 不可判 ⇒ 结果自有键集未知 ⇒ 标记。
    const shape: ObjShape = { ...over.shape, slots: enumSlotsOf(over), open: true };
    const out: Abs = { shape, conf: confJoin(base.conf, over.conf) };
    noteHeapBorn(out);
    return markKeySetOpenAbs(out);
  }

  const slots: Record<string, Slot> = { ...base.shape.slots };
  for (const [k, s] of Object.entries(enumSlotsOf(over))) {
    setSlot(slots, k, s);
  }
  // over 缺席的 key：若 over 是 open/有动态 key，则原 key 可能仍存在也可能被删
  // JS spread 只覆盖 over 上出现的 key，缺席 key 保留 → 直接保留
  const open = base.shape.open || over.shape.open || false;
  const shape: ObjShape = { k: "obj", slots };
  if (open) shape.open = true;
  if (base.shape.index || over.shape.index) {
    const bi = base.shape.index;
    const oi = over.shape.index;
    if (bi && oi) {
      // 两侧都有索引签名：base 的键在 over 缺席时仍保留、over 的键覆盖但
      // 键集无界 ⇒ 键域/值域保守并，不得只选 over。任一侧来自写累积
      // （fromWrite）⇒ 合并域仍不保证任意键存在，保留 fromWrite（任意键
      // 读继续并 undefined），不得清掉。
      shape.index = {
        key: joinAbs(bi.key, oi.key),
        value: joinAbs(bi.value, oi.value),
        ...(bi.fromWrite === true || oi.fromWrite === true ? { fromWrite: true } : {}),
      };
    } else {
      shape.index = oi ?? bi;
    }
  }
  const out: Abs = { shape, conf: confJoin(base.conf, over.conf) };
  noteHeapBorn(out);
  // 已标不完备的一侧把标记带进结果（`{...x, a: 1}` 的链式 spread）
  return keySetIncompleteAbs(base) || keySetIncompleteAbs(over) ? markKeySetOpenAbs(out) : out;
}

/** {...str} / {...arr} 的数字键投影：可确定 → 槽表；不可 → undefined */
function spreadIndexSlots(over: Abs): Record<string, Slot> | undefined {
  const s = over.shape;
  if (s.k === "tuple") {
    const slots: Record<string, Slot> = {};
    const holes = s.holes ?? [];
    s.elements.forEach((el, i) => {
      if (holes.includes(i)) return; // hole 不展开（原生跳过）
      slots[String(i)] = { value: el };
    });
    return slots;
  }
  const sv =
    over.term?.op === "lit" && typeof over.term.value === "string" ? over.term.value : undefined;
  if (sv !== undefined) {
    // String exotic own keys 是 UTF-16 code unit 下标（不是 for-of 的 code point）
    const slots: Record<string, Slot> = {};
    for (let i = 0; i < sv.length; i++) {
      slots[String(i)] = { value: strLit(sv[i]!) };
    }
    return slots;
  }
  return undefined;
}

/**
 * 槽位级 join 的元数据合并：optional / internal / inherited / symbolKey
 * 取并（任一侧带标记即保留）；readonly 要求两侧都只读（一侧可写 ⇒ 结果
 * 可写，避免把可写路径误判成 readonlyWrite）。cell 内部槽（internal）
 * 与私有字段槽不得在 join 后失去隐藏标记。
 */
function joinSlotMetadata(sa: Slot, sb: Slot, value: Abs): Slot {
  const slot: Slot = { value };
  if (sa.optional === true || sb.optional === true) slot.optional = true;
  if (sa.readonly === true && sb.readonly === true) slot.readonly = true;
  if (sa.internal === true || sb.internal === true) slot.internal = true;
  if (sa.inherited === true || sb.inherited === true) slot.inherited = true;
  if (sa.symbolKey === true || sb.symbolKey === true) slot.symbolKey = true;
  if (sa.cell === true || sb.cell === true) slot.cell = true;
  return slot;
}

/**
 * 对象 join：默认积之和（sum），不自动折 optional。
 * 同 key 集：槽位级 join（字面量并）；异 key 集：保持 sum。
 */
export function joinObjects(a: Abs, b: Abs): Abs {
  if (a.shape.k === "never") return b;
  if (b.shape.k === "never") return a;
  if (!isObj(a) || !isObj(b)) {
    // 跨 kind → sum（用 Shape sum）
    return makeSum(a, b);
  }

  const ka = Object.keys(a.shape.slots).sort();
  const kb = Object.keys(b.shape.slots).sort();
  const sameKeys = ka.length === kb.length && ka.every((k, i) => k === kb[i]);

  if (!sameKeys) {
    // 异 key 集：保持 sum，绝不折 optional
    return makeSum(a, b);
  }

  const slots: Record<string, Slot> = {};
  let conf: Confidence = confJoin(a.conf, b.conf);
  // 同一访问器定义（双臂相同闭包：别名 fork / migrateAccessors 迁移产物，
  // 如循环加宽的前后帧）→ 整组迁移到 join 产物，读写继续走侧表
  let sameDefs:
    | Array<[string, { get?: (t: Abs) => Abs; set?: (t: Abs, v: Abs) => Abs }]>
    | undefined;
  for (const k of ka) {
    const sa = a.shape.slots[k]!;
    const sb = b.shape.slots[k]!;
    const accA = lookupObjAccessor(a, k);
    const accB = lookupObjAccessor(b, k);
    let jv: Abs;
    const cellSlot = sa.cell === true || sb.cell === true;
    if (accA && accB && accA.get === accB.get && accA.set === accB.set) {
      // 槽位保持占位口径（in/keys 只看键存在性；读域由侧表派发）
      jv = cellSlot ? joinAbs(sa.value, sb.value) : joinValues(sa.value, sb.value);
      (sameDefs ??= []).push([k, accA]);
    } else {
      // 混合臂（一侧访问器、另一侧数据槽；或两臂不同访问器）：单一访问器
      // 不能代表另一臂——getter 读域按原臂接收者求值后并入数据槽（与
      // $spread 调 getter 拷结果同口径）；setter-only 原生读 undefined，
      // 占位槽即其读域。侧表不迁移：读写折数据槽 = 保守超近似。
      const va = accA?.get ? evalGetterDomain(accA.get, a) : sa.value;
      const vb = accB?.get ? evalGetterDomain(accB.get, b) : sb.value;
      jv = cellSlot ? joinAbs(va, vb) : joinValues(va, vb);
    }
    conf = confJoin(conf, jv.conf);
    setSlot(slots, k, joinSlotMetadata(sa, sb, jv));
  }
  // BUG-258：数组视图 facet（`view: "array"`）在 join 里**两侧都带**才传递。
  // 一侧是普通对象 ⇒ join 结果不是「数组视图」⇒ 丢弃 facet（保守方向：
  // 丢 facet 只是退化成普通对象投影；多带上则会让 guard / standard / dts /
  // zod 四面按「运行时是数组」的判据校验一个可能是普通对象的值 ⇒ 假红）。
  const view =
    a.shape.view === "array" && b.shape.view === "array" ? ("array" as const) : undefined;
  const open = a.shape.open === true || b.shape.open === true;
  const ia = a.shape.index;
  const ib = b.shape.index;
  let index: ObjShape["index"];
  if (ia || ib) {
    if (ia && ib) {
      index = {
        key: joinAbs(ia.key, ib.key),
        value: joinAbs(ia.value, ib.value),
        ...(ia.fromWrite === true || ib.fromWrite === true ? { fromWrite: true } : {}),
      };
    } else {
      const present = (ia ?? ib)!;
      const missing = ia ? b : a;
      const missingValue = missing.shape.open === true ? unknown : joinMissingIndexAbs();
      index = {
        key: present.key,
        value: joinAbs(present.value, missingValue),
        fromWrite: true,
      };
    }
    conf = confJoin(conf, index.key.conf);
    conf = confJoin(conf, index.value.conf);
  }
  const joined: Abs = {
    shape: {
      k: "obj",
      slots,
      ...(index !== undefined ? { index } : {}),
      ...(open ? { open: true } : {}),
      ...(view !== undefined ? { view } : {}),
    },
    conf,
  };
  noteHeapBorn(joined);
  if (sameDefs) {
    for (const [k, def] of sameDefs) registerObjAccessor(joined, k, def.get ?? null, def.set ?? null);
  }
  return joined;
}

let joinMissingIndexAbsCache: Abs | undefined;
/** join 两侧对象只有一侧带索引签名时，缺席侧的任意键读为 undefined。 */
function joinMissingIndexAbs(): Abs {
  return (joinMissingIndexAbsCache ??= abs(
    { k: "unknown" },
    { op: "lit", value: undefined },
    undefined,
    "exact",
  ));
}

/** join 时求 getter 读域：与 $get 同口径、以原臂为接收者调用闭包。
 *  求值失败或求值中抛（含 NudoThrow）折 unknown——读域不可静态刻画时的
 *  sound 超近似（此前占位槽折 definite undefined 是假精确）。 */
function evalGetterDomain(get: (t: Abs) => Abs, recv: Abs): Abs {
  try {
    return get(recv);
  } catch {
    return unknown;
  }
}

function isSumLeafKind(k: string): boolean {
  return k === "prim" || k === "never" || k === "any" || k === "unknown";
}

function hasNonTrivialPred(x: Abs): boolean {
  return !!x.pred && x.pred.op !== "true";
}

function allSumMembersPrimOfType(
  members: Abs[] | undefined,
  single: Abs,
  type: string,
): boolean {
  if (members === undefined) {
    return single.shape.k === "prim" && (single.shape as { type: string }).type === type;
  }
  for (let i = 0; i < members.length; i++) {
    const m = members[i]!;
    if (m.shape.k !== "prim" || (m.shape as { type: string }).type !== type) return false;
  }
  return true;
}

/** 值级 join：同型双字面量保留为枚举 sum；其余 prim 同型收成 path。
 *
 * `keyCache`：一次列表折叠内的去重键缓存（见 {@link joinValuesFold}）；
 * 缺省 = 每次算完整结构键。仅当本步不可能执行用户闭包时调用方才传它。 */
export function joinValues(
  a: Abs,
  b: Abs,
  keyCache?: Map<Abs, string>,
): Abs {
  if (a.shape.k === "never") return b;
  if (b.shape.k === "never") return a;

  const vaR = litValue(a);
  const vbR = litValue(b);
  // Object.is：NaN 与自身相等（`NaN === NaN` 为 false，不能用 ===）。
  // tagged：.ok 才是字面量（含 lit(undefined)），禁止用 value!==undefined 哨兵。
  if (vaR.ok && vbR.ok && Object.is(vaR.value, vbR.value)) return a;

  if (
    a.shape.k === "prim" &&
    b.shape.k === "prim" &&
    a.shape.type === b.shape.type
  ) {
    // 双字面量：枚举 sum（1|2）；NaN 不可满足，不得进枚举 → 收成 path
    if (vaR.ok && vbR.ok) {
      const va = vaR.value;
      const vb = vbR.value;
      const nanA = typeof va === "number" && Number.isNaN(va);
      const nanB = typeof vb === "number" && Number.isNaN(vb);
      if (nanA || nanB) {
        return abs(a.shape, undefined, undefined, confJoin(confJoin(a.conf, b.conf), "path"));
      }
      return makeSum(a, b, keyCache);
    }
    // 同 prim 但带 pred 证据（min/max 界等）：收成 bare path 会丢界，
    // 条件返回 `return 0; return clamp(n)` 证不出后置。保留 sum 逐臂对账。
    if (hasNonTrivialPred(a) || hasNonTrivialPred(b)) {
      return makeSum(a, b, keyCache);
    }
    return abs(a.shape, undefined, undefined, confJoin(confJoin(a.conf, b.conf), "path"));
  }

  return makeSum(a, b, keyCache);
}

/** 联合成员收拢宽度：同一种 prim 的成员超过它即收成该 prim 的 path 域
 *  （字面量枚举与符号项同口径；见 makeSum 的两处收拢）。 */
const SUM_MEMBER_COLLAPSE_WIDTH = 16;

export function makeSum(
  a: Abs,
  b: Abs,
  keyCache?: Map<Abs, string>,
): Abs {
  // 同一对象自并 = 自身：flattenSum([a, a]) 去重后恰好剩 a（非 sum 形态；
  // sum 形态需重建满宽联合，保持旧路径）。跳过两次完整结构键。
  if (a === b && a.shape.k !== "sum") return a;
  // 过长的**同一种 prim** 联合（不分字面量 / 符号项）先于去重收成该 prim 的
  // path 域。与下面「同 prim 字面量」收拢同一纪律，但先于 flattenSum：
  // 宽联合的结构键去重按成员逐次整棵展开（8 层嵌套循环的抽象出口 join 实测
  // 228 成员 × ~550 字符），且收起后成员不再回流到 `cursor++` 之类的一元算术
  // （分发对 228 个成员各算一次）。成员非 sum 是 flattenSum 不变量 ⇒ 一跳判定。
  if (a.shape.k === "sum" || b.shape.k === "sum") {
    const aMembers = a.shape.k === "sum" ? a.shape.members : undefined;
    const bMembers = b.shape.k === "sum" ? b.shape.members : undefined;
    const aLen = aMembers?.length ?? 1;
    const bLen = bMembers?.length ?? 1;
    if (aLen + bLen > SUM_MEMBER_COLLAPSE_WIDTH) {
      const first = aMembers ? aMembers[0]! : a;
      let samePrim = first.shape.k === "prim";
      if (samePrim) {
        const type = (first.shape as { type: string }).type;
        if (
          !allSumMembersPrimOfType(aMembers, a, type) ||
          !allSumMembersPrimOfType(bMembers, b, type)
        ) {
          samePrim = false;
        }
      }
      if (samePrim) return abs(first.shape, undefined, undefined, "path");
    }
  }
  const members = flattenSumPair(a, b, keyCache);
  // 构造器不变量：sum 不得空 members。双空（或 flatten 后为空）折 never
  //——下游分发 helper 对 members.map(...).reduce 无初值会抛宿主 TypeError。
  if (members.length === 0) return never;
  if (members.length === 1) return members[0]!;
  // 过长同 prim 字面量枚举收成 path，避免 sum 成员爆炸（循环 unroll / reduce）
  if (members.length > SUM_MEMBER_COLLAPSE_WIDTH) {
    const first = members[0]!;
    const samePrimLit =
      first.shape.k === "prim" &&
      members.every(
        (m) =>
          m.shape.k === "prim" &&
          (m.shape as { type: string }).type === (first.shape as { type: string }).type &&
          // litValue 哨兵对 lit(undefined) 折成 undefined，须看 term
          m.term?.op === "lit",
      );
    if (samePrimLit) {
      return abs(first.shape, undefined, undefined, "path");
    }
  }
  // 联合宽度上限：成员各不相同的宽联合超过 MAX_UNION_WIDTH 个 ⇒ 整体放宽为
  // unknown#opaque（fail-closed，与 fork 截断同一形态）并上报
  // nudo:union-truncated。同 prim 字面量枚举已在上面收成 path；此前这里没有
  // 上限，指数增长的联合一路涨到宿主 `push(...members)` 的实参上限才停。
  if (members.length > MAX_UNION_WIDTH) {
    noteUnionWidthTruncation(members.length);
    return truncatedAbs();
  }
  const out: Abs = {
    shape: { k: "sum", members },
    conf: confJoin(a.conf, b.conf),
  };
  noteHeapBorn(out);
  return out;
}

function flattenSumPair(a: Abs, b: Abs, keyCache?: Map<Abs, string>): Abs[] {
  const aSum = a.shape.k === "sum";
  const bSum = b.shape.k === "sum";
  if (!aSum && !bSum) {
    // 双普通成员是 makeSum 常态：免临时 out 数组 push/索引。
    if (a === b) return [a];
    const leafEq = sameLeafForSumDedupe(a, b);
    if (leafEq === true) return [a];
    if (leafEq === false) return [a, b];
    const kx = keyCache ? cachedSumDedupeKey(a, keyCache) : sumDedupeKey(a);
    const ky = keyCache ? cachedSumDedupeKey(b, keyCache) : sumDedupeKey(b);
    return kx === ky ? [a] : [a, b];
  }
  const out: Abs[] = [];
  if (a.shape.k === "sum") {
    for (const x of a.shape.members) out.push(x);
  } else {
    out.push(a);
  }
  if (b.shape.k === "sum") {
    for (const x of b.shape.members) out.push(x);
  } else {
    out.push(b);
  }
  if (out.length === 0) return out;
  // 双成员是 makeSum 常态：直接算两个键，免 Set 分配/哈希与 deduped 数组。
  if (out.length === 2) {
    const x = out[0]!;
    const y = out[1]!;
    if (x === y) return [x];
    const kx = keyCache ? cachedSumDedupeKey(x, keyCache) : sumDedupeKey(x);
    const ky = keyCache ? cachedSumDedupeKey(y, keyCache) : sumDedupeKey(y);
    return kx === ky ? [x] : out;
  }
  // 去重按结构 key，不能按「shape 粗等」——`fn:2`/`sum:2`/`other` 会把
  // 不同重载 / 不同数组元素 / 不同 brand 塌缩成一个（历史 soundness bug）。
  // fn 额外带**实现身份**：同一 shape 的两个不同函数体是不同值
  // （`cond ? (() => 1) : (() => 2)` 调用结果不是 single exact）。
  // 注：absShapeKey 保持纯结构契约（env-loader 的「同一声明」去重依赖
  // 结构相等），实现身份只在 makeSum 去重面生效。
  // keyCache（仅列表折叠内提供）：同一 Abs 对象复用已算出的键——折叠里
  // 同一值会作为「累积结果 / 下一元素」反复出现，重算整棵结构键是纯浪费。
  const seen = new Set<string>();
  const deduped: Abs[] = [];
  for (const x of out) {
    const key = keyCache ? cachedSumDedupeKey(x, keyCache) : sumDedupeKey(x);
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(x);
  }
  return deduped;
}

/** 折叠内去重键：按 Abs 对象身份复用（键只在该次折叠内有效；调用方保证
 *  此期间操作数不被原地修改——只有两侧 obj 的 join 步会执行用户 getter，
 *  该步不使用缓存且步前清空）。 */
function cachedSumDedupeKey(a: Abs, keyCache: Map<Abs, string>): string {
  const hit = keyCache.get(a);
  if (hit !== undefined) return hit;
  const key = sumDedupeKey(a);
  keyCache.set(a, key);
  return key;
}
/** 结构路径数上限：与 harvest-dts 的 MAX_JOIN_PATHS 同口径。
 *
 * `absKey`/`identitySuffix` 的 `seen` 是路径级（只断环、不记忆共享节点）：
 * 共享 DAG（如收割的 `typescript` 命名空间 500+ 导出 / 递归簇）上键长随
 * 路径数指数增长（单个成员实测 48MB，join 整个命名空间直接 OOM）。只对
 * 超过上限的对象改用**对象身份**键：同一对象仍能去重；两个结构相等但
 * 不同的超限对象不再合并（保留两臂是保守的并集超近似，绝不假精确）。
 */
const MAX_SUM_KEY_PATHS = 256;

/** 结构路径数（按对象身份断环，不记忆共享访问——与键生成同口径）。 */
function sumKeyPathCost(a: Abs, cap: number, stack: Set<object>): number {
  if (cap <= 0) return 1;
  const s = a.shape;
  const k = s.k;
  if (k === "prim" || k === "never" || k === "any" || k === "unknown") return 1;
  if (stack.has(a)) return 1;
  stack.add(a);
  try {
    let total = 1;
    if (k === "arr") {
      total += sumKeyPathCost(s.element, cap - total, stack);
    } else if (k === "tuple") {
      const els = s.elements;
      for (let i = 0; i < els.length; i++) {
        total += sumKeyPathCost(els[i]!, cap - total, stack);
        if (total > cap) return total;
      }
      if (s.rest) total += sumKeyPathCost(s.rest, cap - total, stack);
    } else if (k === "sum") {
      const members = s.members;
      for (let i = 0; i < members.length; i++) {
        total += sumKeyPathCost(members[i]!, cap - total, stack);
        if (total > cap) return total;
      }
    } else if (k === "obj") {
      for (const key in s.slots) {
        if (!Object.prototype.hasOwnProperty.call(s.slots, key)) continue;
        total += sumKeyPathCost(s.slots[key]!.value, cap - total, stack);
        if (total > cap) return total;
      }
      if (s.index) {
        total += sumKeyPathCost(s.index.key, cap - total, stack);
        if (total > cap) return total;
        total += sumKeyPathCost(s.index.value, cap - total, stack);
      }
    } else if (k === "fn") {
      const pts = s.paramTypes;
      if (pts) {
        for (let i = 0; i < pts.length; i++) {
          total += sumKeyPathCost(pts[i]!, cap - total, stack);
          if (total > cap) return total;
        }
      }
      if (s.returnType) {
        total += sumKeyPathCost(s.returnType, cap - total, stack);
        if (total > cap) return total;
      }
      if (s.slots) {
        for (const key in s.slots) {
          if (!Object.prototype.hasOwnProperty.call(s.slots, key)) continue;
          total += sumKeyPathCost(s.slots[key]!.value, cap - total, stack);
          if (total > cap) return total;
        }
      }
    } else if (k === "brand") {
      // 带 qid 的收割身份 brand：键只看 qid + args，不展开 shape。
      if (s.qid !== undefined) {
        const args = s.args;
        if (args) {
          for (let i = 0; i < args.length; i++) {
            total += sumKeyPathCost(args[i]!, cap - total, stack);
            if (total > cap) return total;
          }
        }
      } else {
        total += sumKeyPathCost(s.shape, cap - total, stack);
      }
    } else if (k === "eff") {
      total += sumKeyPathCost(s.inner, cap - total, stack);
      if (total > cap) return total;
      if (s.rejected) total += sumKeyPathCost(s.rejected, cap - total, stack);
    }
    return total;
  } finally {
    stack.delete(a);
  }
}

const bigSumKeyIds = new WeakMap<Abs, number>();
let nextBigSumKeyId = 1;
function bigSumKeyId(a: Abs): number {
  let id = bigSumKeyIds.get(a);
  if (id === undefined) {
    id = nextBigSumKeyId++;
    bigSumKeyIds.set(a, id);
  }
  return id;
}

/**
 * makeSum 去重键：结构键 + 递归的 fn 实现身份与 conf。
 *
 * absShapeKey 是**纯结构**键（env-loader 的「同一 env 声明」去重依赖它；
 * 不含函数体/conf）。makeSum 还必须区分「结构相同但值不同」的情形：
 * - 嵌套 fn（obj 槽 / tuple 元素 / paramTypes / returnType / slots /
 *   brand·eff 内层 / sum 成员）的函数体身份逐层进键——否则
 *   `if (cond) { g.x = () => 1 } else { g.x = () => 2 }` 会被去重成一个；
 * - 每个 Abs 节点的 conf 进键（同结构不同置信度不是同一值）。
 */
function sumDedupeKey(a: Abs): string {
  const sk = a.shape.k;
  if (sk === "prim" || sk === "never" || sk === "any" || sk === "unknown") {
    return `${absKey(a)}|c:${a.conf}`;
  }
  if (sumKeyPathCost(a, MAX_SUM_KEY_PATHS, new Set()) > MAX_SUM_KEY_PATHS) {
    return `big#${bigSumKeyId(a)}|c:${a.conf}`;
  }
  // absKey 与 identitySuffix 各自会创建环检测 Set；复用同一个集合（两者
  // finally 均会清理自身入栈节点）可省一次分配。
  const seen = new Set<object>();
  return `${absKey(a, seen)}${identitySuffix(a, seen)}`;
}

/**
 * 两个叶子 Abs 的 sumDedupeKey 相等性快判（省去结构键字符串构造）。
 * 返回 `undefined` 表示含 facets / 复杂形态，交给完整键路径判定；返回布尔
 * 时与 `sumDedupeKey(a) === sumDedupeKey(b)` 严格等价。
 */
function sameLeafForSumDedupe(a: Abs, b: Abs): boolean | undefined {
  const sa = a.shape;
  const sb = b.shape;
  const ak = sa.k;
  const bk = sb.k;
  // 不同形态的 sumDedupeKey 必然不同（键含 shape 判别），无需构造完整键。
  if (ak !== bk) return false;
  if (!isSumLeafKind(ak) || !isSumLeafKind(bk)) return undefined;
  if (a.facets !== undefined || b.facets !== undefined) {
    if (a.facets !== b.facets) return undefined;
  }
  if (ak !== bk) return false;
  if (ak === "prim" && (sa as { type: string }).type !== (sb as { type: string }).type) {
    return false;
  }
  if (a.conf !== b.conf) return false;
  const pa = a.pred;
  const pb = b.pred;
  if (pa !== pb) {
    if (pa === undefined || pb === undefined) return false;
    // op==="true"/"false" 的 predKey 恒为 T/F（不同对象亦同键）
    const simpleSame =
      (pa.op === "true" && pb.op === "true") || (pa.op === "false" && pb.op === "false");
    if (!simpleSame && predKey(pa) !== predKey(pb)) return false;
  }
  const ta = a.term;
  const tb = b.term;
  if (ta !== tb) {
    if (ta === undefined || tb === undefined) return false;
    if (ta.op === "lit" && tb.op === "lit") {
      const va = ta.value;
      const vb = tb.value;
      if (typeof va !== "symbol" && typeof vb !== "symbol") {
        return Object.is(va, vb);
      }
    }
    if (termKey(ta) !== termKey(tb)) return false;
  }
  return true;
}

/** per-process fn impl id（同 impl = 同一函数值；$copy 副本共享 impl）。 */
function fnImplIdOf(impl: object): number {
  let id = fnImplIds.get(impl);
  if (id === undefined) {
    id = ++fnImplIdSeq;
    fnImplIds.set(impl, id);
  }
  return id;
}

/** 递归收集每个节点的 conf + fn 实现身份（sumDedupeKey 的附加面）。 */
function identitySuffix(a: Abs, seen?: Set<object>): string {
  const sk = a.shape.k;
  // 叶子 shape 无 Abs 子节点：键只有 conf，不进 seen（省递归每节点的 Set 操作）。
  if (sk === "prim" || sk === "never" || sk === "any" || sk === "unknown") {
    return `|c:${a.conf}`;
  }
  const activeSeen = seen ?? new Set<object>();
  if (activeSeen.has(a)) return "";
  activeSeen.add(a);
  try {
    let out = `|c:${a.conf}`;
    const s = a.shape;
    switch (s.k) {
      case "arr":
        out += identitySuffix(s.element, activeSeen);
        break;
      case "tuple": {
        out += `|t:${s.elements.map((e) => identitySuffix(e, activeSeen)).join(",")}`;
        if (s.rest) out += `|tr:${identitySuffix(s.rest, activeSeen)}`;
        break;
      }
      case "fn": {
        const impl = getFnImpl(a);
        out += impl ? `|impl#${fnImplIdOf(impl as object)}` : "|impl:none";
        if (s.paramTypes) {
          out += `|p:${s.paramTypes.map((t) => identitySuffix(t, activeSeen)).join(",")}`;
        }
        if (s.returnType) out += `|r:${identitySuffix(s.returnType, activeSeen)}`;
        if (s.slots) {
          for (const k of Object.keys(s.slots).sort()) {
            out += `|s:${k}${identitySuffix(s.slots[k]!.value, activeSeen)}`;
          }
        }
        break;
      }
      case "obj": {
        for (const k of Object.keys(s.slots).sort()) {
          out += `|o:${k}${identitySuffix(s.slots[k]!.value, activeSeen)}`;
        }
        if (s.index) {
          out += `|ik:${identitySuffix(s.index.key, activeSeen)}|iv:${identitySuffix(s.index.value, activeSeen)}${s.index.fromWrite ? "|iw" : ""}`;
        }
        break;
      }
      case "brand":
        // 收割产物（带 qid）按身份取键 ⇒ 去重键的附加面同口径：成员面是共享 DAG，
        // 按路径展开 = 指数级（同 absKey）。实参是小值，照常进。
        if (s.qid !== undefined) {
          out += `|q|a:${(s.args ?? []).map((x) => identitySuffix(x, activeSeen)).join(",")}`;
        } else {
          out += identitySuffix(s.shape, activeSeen);
        }
        break;
      case "eff": {
        out += identitySuffix(s.inner, activeSeen);
        if (s.rejected) out += `|rj:${identitySuffix(s.rejected, activeSeen)}`;
        out += s.unsettled ? "|uns" : "";
        break;
      }
      case "sum":
        out += `|m:${s.members.map((m) => identitySuffix(m, activeSeen)).join(",")}`;
        break;
      default:
        break;
    }
    return out;
  } finally {
    activeSeen.delete(a);
  }
}

/** 稳定 per-process 函数实现身份（去重键用）：同一 impl 对象 = 同一函数值。
 *  `$copy` fork 快照共享 impl ⇒ 副本同键（可安全去重）；不同函数体
 *  （含匿名箭头）各有 impl ⇒ 不同键（不得因同名同形塌缩）。 */
const fnImplIds = new WeakMap<object, number>();
let fnImplIdSeq = 0;

/**
 * 结构键的最小面（join 去重 / 槽相等 / env 声明去重共用）。
 * 实现见 abs-key.ts（shape × term × pred 的单一序列化）；本函数保持
 * **纯结构**契约——fn 实现身份不进键（env-loader 的「同一声明」去重依赖
 * 结构相等）。makeSum/flattenSum 的去重键另有 sumDedupeKey 附加 impl 身份。
 */
export function absShapeKey(a: Abs, seen?: Set<object>): string {
  return absKey(a, seen);
}

// --- 函数重载并 ---

export type FnAbs = Abs & {
  shape: {
    k: "fn";
    params: string[];
    name?: string;
    /** 外延参数类型（若已知） */
    paramTypes?: Abs[];
    /** 外延返回类型 */
    returnType?: Abs;
  };
};

export function fnOf(params: string[], name?: string): Abs {
  const shape: Shape = { k: "fn", params };
  if (name) (shape as { name?: string }).name = name;
  const a: Abs = { shape, conf: "exact" };
  noteHeapBorn(a);
  return a;
}

/**
 * 同签名函数 join 的**可观察元数据**是否相同（相同才允许折叠成 `a`）。
 *
 * 为什么不能只看 name+params：函数对象是**可扩展对象**——expando 槽
 * （`g.x = 1`）与 paramTypes/returnType/optionalParams/ctor 都影响后续
 * 读取/调用/构造。任一处不同 ⇒ 两侧是不同值，折叠成 `a` 是假精确
 * （`if (cond) { g.x = 1 } else { g.x = 2 }` 折成 `2 #exact`）。
 * 不同时由 joinFunctions 返 makeSum（成员各自保留 impl/槽面，读/调用
 * 逐成员派发后 join）。
 */
function sameFnObservables(
  a: Extract<Shape, { k: "fn" }>,
  b: Extract<Shape, { k: "fn" }>,
): boolean {
  if (a.ctor !== b.ctor) return false;
  const ao = a.optionalParams;
  const bo = b.optionalParams;
  const arity = Math.max(ao?.length ?? 0, bo?.length ?? 0);
  for (let i = 0; i < arity; i++) {
    if ((ao?.[i] === true) !== (bo?.[i] === true)) return false;
  }
  if (!sameAbsList(a.paramTypes, b.paramTypes)) return false;
  if (!sameOptionalAbs(a.returnType, b.returnType)) return false;
  return sameFnSlots(a.slots, b.slots);
}

/** 值相等（同引用或结构键 + conf 一致——不拿不可判当相同）。
 *  函数值额外比对 impl 身份：两个匿名箭头 shape 完全相同但函数体不同
 *  （`g.h = () => 1` vs `() => 2`）时，结构键无法区分 ⇒ 必须视为不同值。 */
function sameOptionalAbs(a: Abs | undefined, b: Abs | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const aFn = a.shape.k === "fn";
  const bFn = b.shape.k === "fn";
  if (aFn || bFn) {
    if (!aFn || !bFn) return false;
    if (getFnImpl(a) !== getFnImpl(b)) return false;
  }
  return a.conf === b.conf && absShapeKey(a) === absShapeKey(b);
}

function sameAbsList(a: Abs[] | undefined, b: Abs[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!sameOptionalAbs(a[i], b[i])) return false;
  }
  return true;
}

function sameFnSlots(
  a: Extract<Shape, { k: "fn" }>["slots"],
  b: Extract<Shape, { k: "fn" }>["slots"],
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const ak = Object.keys(a);
  if (ak.length !== Object.keys(b).length) return false;
  for (const k of ak) {
    const sa = getSlot(a, k);
    const sb = getSlot(b, k);
    if (!sa || !sb) return false;
    if ((sa.optional === true) !== (sb.optional === true)) return false;
    if ((sa.readonly === true) !== (sb.readonly === true)) return false;
    if (!sameOptionalAbs(sa.value, sb.value)) return false;
  }
  return true;
}

/**
 * 函数 join：签名并（重载），禁止 (A|C)→(B|D)。
 * 同名同参且**可观察元数据全同** → 同一值（折叠成 a）；否则 sum。
 */
export function joinFunctions(
  a: Abs,
  b: Abs,
  keyCache?: Map<Abs, string>,
): Abs {
  const sa = a.shape;
  const sb = b.shape;
  if (sa.k !== "fn" || sb.k !== "fn") return makeSum(a, b, keyCache);
  const an = sa.name;
  const bn = sb.name;
  if (an && an === bn) {
    if (
      sa.params.length === sb.params.length &&
      sa.params.every((p, i) => p === sb.params[i])
    ) {
      // 函数实现身份同样必须相同：同名同参不同函数体（不同 impl）不是同一值
      return getFnImpl(a) === getFnImpl(b) && sameFnObservables(sa, sb)
        ? a
        : makeSum(a, b, keyCache);
    }
  }
  return makeSum(a, b, keyCache);
}

/** 简短 shape 标签（join 路径注释用；不递归展开深层结构） */
function shapeBrief(a: Abs): string {
  const s = a.shape;
  switch (s.k) {
    case "never":
      return "never";
    case "unknown":
    case "any":
      return s.k;
    case "prim":
      return s.type;
    case "arr":
      return `${shapeBrief(s.element)}[]`;
    case "obj":
      return "{…}";
    case "tuple":
      return `[${s.elements.length}]`;
    case "fn":
      return "fn";
    case "brand":
      return s.name;
    case "eff":
      return s.eff;
    case "sum": {
      let out = "";
      for (let i = 0; i < s.members.length; i++) {
        if (i > 0) out += "|";
        out += shapeBrief(s.members[i]!);
      }
      return out;
    }
    default:
      return "·";
  }
}

/** shapeBrief(a) === shapeBrief(b) 的零分配快速判定（共同形态直接比较字段；
 *  跨 kind/递归形态退回 shapeBrief 全文比较，保证与旧口径逐字节一致）。 */
function shapesBriefEqual(a: Abs, b: Abs): boolean {
  const sa = a.shape;
  const sb = b.shape;
  if (sa.k === sb.k) {
    switch (sa.k) {
      case "never":
      case "unknown":
      case "any":
      case "obj":
      case "fn":
        return true;
      case "prim":
        return sa.type === (sb as Extract<Shape, { k: "prim" }>).type;
      case "tuple":
        return sa.elements.length === (sb as Extract<Shape, { k: "tuple" }>).elements.length;
      case "brand":
        return sa.name === (sb as Extract<Shape, { k: "brand" }>).name;
      case "eff":
        return sa.eff === (sb as Extract<Shape, { k: "eff" }>).eff;
      default:
        return shapeBrief(a) === shapeBrief(b);
    }
  }
  return shapeBrief(a) === shapeBrief(b);
}

/**
 * C2.4：给 join 结果挂可解释路径注释。
 * 两支同形 → 不加注；结果仍是一侧原值（never 吸收）→ 不加注。
 * 同形 obj/tuple：用 slot/元素差集生成 note（P1：对象域可解释性）。
 */
function annotateJoinPath(a: Abs, b: Abs, result: Abs): Abs {
  if (result === a || result === b) return result;
  if (shapesBriefEqual(a, b)) {
    // 同形：无 slot/长度差则不注（避免 `[2]|[2]` 噪声）；有差则写进 note
    const extra = sameShapeJoinNote(a, b);
    if (!extra) return result;
    const note = `join(${shapeBrief(a)}: ${extra})`;
    if (result.pathNote === note) return result;
    return withJoinPathNote(result, note);
  }
  const note = `join(${shapeBrief(a)} | ${shapeBrief(b)})`;
  if (result.pathNote === note) return result;
  return withJoinPathNote(result, note);
}

/**
 * A2+A8 / A10 / A11：`{ ...result }` 是**重建**——不带回槽位容器会把
 * `Abs.facets` 静默抹掉（A7 同型教训）。这条包装只搬字段，不改语义：
 * 缺省不出现时输出与旧实现逐字节相同。
 */
function withJoinPathNote(result: Abs, note: string): Abs {
  const out: Abs = result.facets !== undefined
    ? { ...result, facets: cloneAbsFacets(result.facets), pathNote: note }
    : { ...result, pathNote: note };
  noteHeapBorn(out);
  return out;
}

/**
 * join 是**同族值**的合并：两侧槽位容器一致 ⇒ 结果继承；不一致或任一侧
 * 缺省 ⇒ 不臆造（保持旧行为）。直接给 result 挂字段而非再包一层对象，
 * 避免二次重建丢访问器等侧表；`result.facets === undefined` 且两侧都有
 * 容器时，result 必为新建对象（不可能是 a / b 本身）⇒ mutate 安全。
 */
function inheritJoinFacets(a: Abs, b: Abs, result: Abs): Abs {
  if (result.facets !== undefined || !a.facets || !b.facets) return result;
  if (a.facets !== b.facets && facetKey(a.facets) !== facetKey(b.facets)) return result;
  result.facets = cloneAbsFacets(a.facets);
  return result;
}

function sameShapeJoinNote(a: Abs, b: Abs): string | undefined {
  if (a.shape.k === "obj" && b.shape.k === "obj") {
    const aslots = (a.shape as { slots?: Record<string, unknown> }).slots;
    const bslots = (b.shape as { slots?: Record<string, unknown> }).slots;
    let onlyA: string[] | undefined;
    if (aslots) {
      for (const k in aslots) {
        if (!Object.hasOwn(aslots, k)) continue;
        if (!bslots || !Object.hasOwn(bslots, k)) (onlyA ??= []).push(k);
      }
    }
    let onlyB: string[] | undefined;
    if (bslots) {
      for (const k in bslots) {
        if (!Object.hasOwn(bslots, k)) continue;
        if (!aslots || !Object.hasOwn(aslots, k)) (onlyB ??= []).push(k);
      }
    }
    if (!onlyA && !onlyB) return undefined;
    const parts: string[] = [];
    if (onlyA) parts.push(`+${onlyA.join(",")}`);
    if (onlyB) parts.push(`+${onlyB.join(",")}`);
    return parts.join(" ");
  }
  if (a.shape.k === "tuple" && b.shape.k === "tuple") {
    const la = (a.shape as { elements: unknown[] }).elements.length;
    const lb = (b.shape as { elements: unknown[] }).elements.length;
    if (la === lb) return undefined;
    return `len ${la}|${lb}`;
  }
  if (a.shape.k === "brand" && b.shape.k === "brand") {
    const an = (a.shape as { name: string }).name;
    const bn = (b.shape as { name: string }).name;
    if (an !== bn) return `brand ${an}|${bn}`;
    // 同 brand（Map/Set/Error…）：下钻内层 Abs 差集
    const ai = (a.shape as { shape: Abs }).shape;
    const bi = (b.shape as { shape: Abs }).shape;
    return sameShapeJoinNote(ai, bi);
  }
  if (a.shape.k === "sum" && b.shape.k === "sum") {
    const amembers = (a.shape as { members: Abs[] }).members;
    const bmembers = (b.shape as { members: Abs[] }).members;
    if (amembers === bmembers) return undefined;
    const am = amembers.map((m) => shapeBrief(m)).sort().join(",");
    const bm = bmembers.map((m) => shapeBrief(m)).sort().join(",");
    if (am === bm) return undefined;
    return `sum ${am}|${bm}`;
  }
  return undefined;
}

/** 通用 join：分派到对象/函数/值。
 *
 * `keyCache`：一次列表折叠内的去重键缓存（见 {@link joinValuesFold}）。
 * **两侧都是 obj 的步不得传**——joinObjects 会经 evalGetterDomain 执行
 * 用户 getter（可能原地改后续元素），键缓存随步失效；缺省 = 每次算完整键。 */
export function joinAbs(
  a: Abs,
  b: Abs,
  keyCache?: Map<Abs, string>,
): Abs {
  // 单一出口：所有分支的结果统一过 inheritJoinFacets（槽位容器只在两侧
  // 一致时继承）。never 吸收直接返回非空一侧本身，其槽位随之保留。
  let out: Abs;
  if (a.shape.k === "never") return b;
  if (b.shape.k === "never") return a;
  if (isObj(a) && isObj(b)) {
    const joined = joinObjects(a, b);
    const annotated = annotateJoinPath(a, b, joined);
    // annotateJoinPath 可能 {...result} 再包一层新身份；侧表按对象身份键控，
    // joinObjects 注册的访问器须随迁（同 $set/$del 的迁移先例）
    if (annotated !== joined) migrateAccessors(joined, annotated);
    out = annotated;
  } else if (a.shape.k === "fn" && b.shape.k === "fn") {
    out = annotateJoinPath(a, b, joinFunctions(a, b, keyCache));
  } else {
    const result = joinValues(a, b, keyCache);
    // 推导图打点：任一侧有标签时结果挂 join 边（工件聚合；check 分轨不依赖）
    noteDerivationJoin([a, b], result);
    out = annotateJoinPath(a, b, result);
  }
  return inheritJoinFacets(a, b, out);
}

/**
 * 列表 join 折叠：语义与 `els.reduce((x, y) => joinAbs(x, y))` **逐字节一致**
 * （同一顺序、同一中间结果与 pathNote），但在本次折叠内复用每个 Abs 对象的
 * 去重键（`sumDedupeKey`）。
 *
 * 为什么：Map/Set 元素并这类调用点会把同一批值反复折进累积联合；每次都从
 * 头走一遍整棵结构键是 O(K²) 的纯重复工作（实测 in-repo 分析里占半数以上
 * CPU）。缓存的生命周期严格限于本函数，不跨调用 ⇒ 不存在陈旧键。
 *
 * 失效纪律：唯一会在 join 期间执行用户闭包的分支是「两侧 obj」的
 * `joinObjects`（`evalGetterDomain` 调 getter）。该步**不传缓存且步前清空**
 * （getter 可能原地修改后续元素的 Abs）；其余步只读操作数。
 */
export function joinValuesFold(els: Abs[]): Abs | undefined {
  if (els.length === 0) return undefined;
  let acc = els[0]!;
  const keyCache = new Map<Abs, string>();
  for (let i = 1; i < els.length; i++) {
    const x = els[i]!;
    if (isObj(acc) && isObj(x)) {
      keyCache.clear();
      acc = joinAbs(acc, x);
    } else {
      acc = joinAbs(acc, x, keyCache);
    }
  }
  return acc;
}

// --- Object.create(null) 无原型标记 ---

/** null-proto 对象侧表（按 Abs 对象身份）：`in` 不得回退 Object.prototype */
const nullProtoMarks = new WeakMap<object, true>();

export function markNullProtoObj(o: Abs): Abs {
  noteHeapWrite(o);
  nullProtoMarks.set(o as object, true);
  return o;
}

export function isNullProtoObj(o: Abs): boolean {
  return nullProtoMarks.has(o as object);
}

registerHeapSideCodec({
  name: "null-proto",
  capture(target) {
    return nullProtoMarks.has(target as object) ? true : HEAP_SIDE_ABSENT;
  },
  restore(target, state) {
    if (state === HEAP_SIDE_ABSENT) nullProtoMarks.delete(target as object);
    else nullProtoMarks.set(target as object, true);
  },
});

registerHeapSideCodec({
  name: "proto-table",
  capture(target) {
    return protoTable.get(target as object) ?? HEAP_SIDE_ABSENT;
  },
  restore(target, state) {
    if (state === HEAP_SIDE_ABSENT) protoTable.delete(target as object);
    else protoTable.set(target as object, state as Abs);
  },
});

registerHeapSideCodec({
  name: "instance-proto-table",
  capture(target) {
    return instanceProtoTable.get(target as object) ?? HEAP_SIDE_ABSENT;
  },
  restore(target, state) {
    if (state === HEAP_SIDE_ABSENT) instanceProtoTable.delete(target as object);
    else instanceProtoTable.set(target as object, state as Abs);
  },
});

registerHeapSideCodec({
  name: "user-fn-slot-owners",
  capture(target) {
    return userFnSlotOwners.has(target as object) ? true : HEAP_SIDE_ABSENT;
  },
  restore(target, state) {
    if (state === HEAP_SIDE_ABSENT) userFnSlotOwners.delete(target as object);
    else userFnSlotOwners.add(target as object);
  },
});

/**
 * ToPrimitive 前置闸门（Bug 381）：**纯判定**——闭 null-proto 且无自有
 * coercer 的对象走 ToPrimitive 无路可走，原生定抛 TypeError。
 *
 * BUG-142：本函数**不再调用钩子**（调用钩子属于值面
 * {@link toPrimitiveCoercionOf}）。旧实现借本判定顺带执行一次钩子，
 * 返回值被丢弃 ⇒ 同一对象在 `Number()` 精确、在 `o * 2` 未知；而且
 * `String()` 面先判后调，钩子被调了两次。现在调用点：先
 * `toPrimitiveCoercionOf`（执行一次钩子并拿结果），需要纯判定时再用本
 * 函数。
 */
export function isNullProtoWithoutCoercer(a: Abs, _hint: CoercionHint = "default"): boolean {
  return a.shape.k === "obj" && isNullProtoObj(a) && isNullProtoWithoutCoercerSlot(a);
}

/**
 * 闭 null-proto 对象且无自有 ToPrimitive coercer（toString / valueOf /
 *  @@toPrimitive 槽——symbol 键写按 "@@X" 投影落地，Bug 73）→ ToPrimitive
 * 无 coercer 可走，原生定抛 TypeError（"Cannot convert object to primitive
 * value"）。open / index 形未知成员可能含 coercer，不得判缺（返回 false 落
 * 上层 may）。Bug 24（global.ts String()）同源；供 arithmetic/template 的
 * `+` 拼接臂复用。
 *
 * **纯判定**（不调用任何钩子）——Bug 381：钩子调用面与本判定拆开，
 * `concatString` 等「已在别处做过 ToPrimitive」的调用点用本函数（避免同一
 * 次强转重复调用钩子：原生每次 ToPrimitive 只调一次钩子）。
 */
export function isNullProtoWithoutCoercerSlot(a: Abs): boolean {
  if (a.shape.k !== "obj" || !isNullProtoObj(a)) return false;
  const so = a.shape as { open?: boolean; index?: unknown; slots?: Record<string, unknown> };
  if (so.open || so.index) return false;
  if (!so.slots) return true;
  const has = (k: string) => Object.prototype.hasOwnProperty.call(so.slots, k);
  return !has("toString") && !has("valueOf") && !has("@@toPrimitive");
}

/**
 * 闭普通对象且**无用户 ToPrimitive 钩子**（自有 toString / valueOf /
 * @@toPrimitive 槽或访问器）——`ToPrimitive(obj, default|string)` 走
 * Object.prototype：valueOf 返回对象本身、toString 返回 `"[object Tag]"`，
 * 恒得 string 且无用户副作用。null-proto 不在此列（无 Object.prototype
 * 回落，ToPrimitive 定抛，由 isNullProtoWithoutCoercer 处理）；open /
 * index 形成员未知，不可折。
 *
 * 与 template.ts 的默认标签折叠同判据（那边只看数据槽；这里把访问器也
 * 算作钩子——getter 可能抛错，不得静默折成常量）。
 */
export function isClosedObjectWithoutCoercer(a: Abs): boolean {
  if (a.shape.k !== "obj") return false;
  const so = a.shape as { open?: boolean; index?: unknown; slots?: Record<string, unknown> };
  if (so.open || so.index || isNullProtoObj(a)) return false;
  for (const name of ["toString", "valueOf", "@@toPrimitive"] as const) {
    if (so.slots && Object.prototype.hasOwnProperty.call(so.slots, name)) return false;
    if (lookupObjAccessor(a, name)) return false;
  }
  return true;
}

/** 同一对象的不可变更新（$set/$del）迁移 nullProto 标记 */
export function migrateNullProto(from: Abs, to: Abs): Abs {
  if (nullProtoMarks.has(from as object)) nullProtoMarks.set(to as object, true);
  return to;
}

// ---------------------------------------------------------------------------
// Bug 383：**自有键集不完备**标记（抽象键写的诚实面）
//
// 修前：计算键不可判（对象键 / 抽象键）时，写被**静默丢弃**，接收者只被
// 标 `open`——而 `Object.keys` / `Object.values` / `Object.entries` 仍折
// **exact 空元组**（自信的确切错值：native `Object.keys(o)` = ["[object
// Object]"] vs 引擎 []）。
//
// 修后：抽象键写同时打上「键集不完备」标记（Bug 326 的同一标记位——键家族
// 据此折 partial，不得折 exact 空元组）。标记位与判定**单一事实源**放在
// 本模块（objects.ts 是叶子）：builtins/object/methods.ts 的键家族面与
// exec/runtime/containers/arr-index.ts 的写面共用。
// ---------------------------------------------------------------------------

/** 「自有键集不完备」标记位（prop flags 侧表键——不进槽表，对枚举面零副作用） */
const KEY_SET_OPEN_MARK = "@@nudoKeySetOpen";

/** 标记「自有键集不完备」（键家族据此折 partial，不得折 exact 空元组） */
export function markKeySetOpenAbs(o: Abs): Abs {
  setPropFlags(o, KEY_SET_OPEN_MARK, {
    writable: false,
    enumerable: false,
    configurable: false,
  });
  return o;
}

/** 该对象的自有键集是否不完备（⇒ 键家族折 partial） */
export function keySetIncompleteAbs(o: Abs): boolean {
  return getPropFlags(o)?.has(KEY_SET_OPEN_MARK) === true;
}

// ---------------------------------------------------------------------------
// 入口声明域标记（入口 Abs → 「这个 union 的 nullish 臂是**调用方可达**的
// 声明域」）
//
// BUG-208：`x?: T` / `x: T | undefined` 的入口域含 undefined 臂 ⇒ 未守卫的
// 成员调用（`x.toFixed()`）原生定抛，必须进 L2 throws 域；而**派生的槽读**
// （`m[1].trim()` / `node.name.trim()`）的 undefined 臂是守卫事实的原料
// （issue #136：调用求值到达 ⇒ 接收者非 nullish，两臂影子重绑后收窄），
// 不得凭空记入口 may-throw。两者在 Abs 层同形（prim ∪ lit undefined），
// 差别只在「这个域是不是入口声明给的」⇒ 在入口构造点打标（generalize 的
// annotationAbsForText / withOptionalUndefined），union 派发据此分流。
// 标记位与判定单一事实源放本叶子模块（键集标记同款 prop-flags 侧表）。
// ---------------------------------------------------------------------------

/** 「入口声明域」标记位（prop flags 侧表键——不进槽表，对枚举面零副作用） */
const ENTRY_DOMAIN_MARK = "@@nudoEntryDomain";

/** 标记入口声明域 Abs（union 派发的 nullish 臂据此记 may-throw） */
export function markEntryDomainAbs(o: Abs): Abs {
  setPropFlags(o, ENTRY_DOMAIN_MARK, {
    writable: false,
    enumerable: false,
    configurable: false,
  });
  return o;
}

/** 该 Abs 是否来自入口声明域（形参 / 构造器形参 / `--abs` 实参） */
export function isEntryDomainAbs(o: Abs | undefined): boolean {
  return !!o && getPropFlags(o)?.has(ENTRY_DOMAIN_MARK) === true;
}

// ---------------------------------------------------------------------------
// 执行臂合并标记（`$join` 产物 → 「这个 union 的成员是**实际执行路径**上
// 的值」）
//
// fork / switch / try 的绑定合并经 `$join` 产出 union：每个成员都是某条臂
// 真实跑出来的值 ⇒ nullish 臂上的方法读/调用原生定抛（`let o; if (x) o =
// { m(){} }; o.m()` 的 falsy 臂 `undefined.m` → TypeError）。这与「类型层
// 可选性」派生的 undefined 臂（optional 槽读 `node.name` / 正则捕获组
// `m[1]`）不同：后者的 undefined 臂是守卫事实的原料（issue #136，union
// 派发不建模抛）。两者在 Abs 层同形，差别只在构造点 ⇒ 在 `$join` 打标。
// ---------------------------------------------------------------------------

/** 「执行臂合并」标记位（prop flags 侧表键——不进槽表，对枚举面零副作用） */
const ARM_UNION_MARK = "@@nudoArmUnion";

/** 标记 `$join` 产出的 union（成员的 nullish 臂是实际执行路径上的值）。
 *  消费方（union 接收者的方法调用）只在 **nullish 成员**上读这个标记 ⇒ 没有
 *  nullish 成员就不写侧表：`$join` 是 fork / 循环出口 join 的热点，
 *  `setPropFlags` 每次克隆整张 flags Map，不能挂在每次 sum 产出上。 */
export function markArmUnionAbs(o: Abs): Abs {
  if (o.shape.k !== "sum") return o;
  let hasNullish = false;
  for (const m of o.shape.members) {
    const t = m.term;
    if (t?.op === "lit" && (t.value === null || t.value === undefined)) {
      hasNullish = true;
      break;
    }
  }
  if (!hasNullish) return o;
  setPropFlags(o, ARM_UNION_MARK, {
    writable: false,
    enumerable: false,
    configurable: false,
  });
  return o;
}

/** 该 Abs 是否是执行臂合并产出的 union */
export function isArmUnionAbs(o: Abs | undefined): boolean {
  return !!o && getPropFlags(o)?.has(ARM_UNION_MARK) === true;
}

// ---------------------------------------------------------------------------
// 写累积索引域（`shape.index.fromWrite`）的读投影
// ---------------------------------------------------------------------------

/** 缺失键的 Abs（prim undefined；`$get` 侧用 state 的 `undef()`，同一语义面）。 */
const INDEX_ABSENT: Abs = abs({ k: "unknown" }, { op: "lit", value: undefined }, undefined, "exact");

/** 读投影缓存（按值域 Abs 身份；joinAbs 纯函数 ⇒ memo 安全）。热路径：
 *  同一索引域被反复读（动态键缓存对象）。 */
const fromWriteReadCache = new WeakMap<Abs, Abs>();

/**
 * 写累积索引域（`fromWrite`）的**任意键读**投影：只有被写过的键保证存在 ⇒
 * 读结果并 undefined。声明索引签名（`Record<K,V>` / envObj / fromEntries
 * 声明面）不走本函数（保持「键按类型存在」语义）。
 */
export function fromWriteIndexReadValue(value: Abs): Abs {
  const hit = fromWriteReadCache.get(value);
  if (hit !== undefined) return hit;
  const out = joinAbs(value, INDEX_ABSENT);
  fromWriteReadCache.set(value, out);
  return out;
}

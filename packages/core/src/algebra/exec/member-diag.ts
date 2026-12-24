// IMPLEMENTED:cli-semantics — any 成员访问记 may-throw；unknown-recv 仅引擎债。
/**
 * 成员缺失诊断（求值引擎 $invoke / 成员访问共用）。
 * 无 $call / transpile 依赖，避免与 calls 循环。
 *
 * any vs unknown（design-cli-semantics §2–3）：
 * - any：无约束接收者 → 成员访问记入 throws 域（may-throw TypeError），结果保持 any
 * - unknown：推导失败 → nudo:unknown-recv（引擎债），不得替代 L2 throws 建模
 * - null/undefined：成员访问 hard-throw TypeError（§3.3 / design.md §4.5）
 */

import type { Abs } from "../abs.ts";
import { abs, isAbsLike } from "../abs.ts";
import { recordMayThrow } from "./may-throw.ts";
import { getSlot, isNullProtoObj } from "../objects.ts";
import { getEvalClass } from "../state/class-registry.ts";
import { DIAG } from "../diagnostics/diag-codes.ts";
import { OBJECT_PROTO_NAMES } from "../object-proto-names.ts";
import {
  createScopedSlot,
  registerCollectorScopeParticipant,
} from "../collector-scope.ts";

export type EvalMemberDiag = {
  kind: "method" | "property";
  name: string;
  /** 接收者 prim 类型名，或 "unknown" / "object"（C0.5 闭 shape 缺槽） */
  receiver: string;
  line?: number;
  column?: number;
  /** 调用点来源（provenance）：实参字面量 loc 优先，否则最近 $callNamed loc */
  origin?: { line: number; column: number };
  /** 覆盖默认 no-method 码；C0.5 用 nudo:missing-slot；写 readonly 目标用 nudo:readonly-write */
  code?: string;
};

/** 成员缺失诊断 collector（作用域化：runWithCollectorScope 内各分析互不串台；
 *  无作用域 = fallback 模块级单变量，行为同今日） */
const memberDiagCollectorSlot = createScopedSlot<
  ((d: EvalMemberDiag) => void) | null
>(() => null);
registerCollectorScopeParticipant((body) => memberDiagCollectorSlot.runScoped(body));

/** 调用点 loc 栈 + 实参 provenance（作用域化：runWithCollectorScope 内各
 *  分析互不串台；无作用域 = fallback 模块级单变量/单表，行为同今日）。
 *  裸数组/裸 WeakMap 此前是模块级可变状态——await 窗口交错的另一轮分析
 *  会把上一轮的 loc 栈残值 / origin 标记错投到本轮诊断上。 */
const callLocStackSlot = createScopedSlot<Array<readonly [number, number]>>(
  () => [],
);
registerCollectorScopeParticipant((body) => callLocStackSlot.runScoped(body));

/** 实参 Abs → 字面量源位置 `[line, column]`（$callNamed 按 argLocs 打标；
 *  存原始元组避免每次调用为每个实参新分配 `{line,column}`，诊断读取时再转形）。 */
const absOriginsSlot = createScopedSlot<
  WeakMap<object, readonly [number, number]>
>(() => new WeakMap());
registerCollectorScopeParticipant((body) => absOriginsSlot.runScoped(body));

/** 给实参 Abs 打 provenance（调用点参数字面量） */
export function tagAbsOrigin(a: Abs, loc: { line: number; column: number }): void {
  if (a && typeof a === "object") absOriginsSlot.get().set(a, [loc.line, loc.column]);
}

/** 批量实参 provenance：每次调用只取一次作用域 map（逐参 get 走 ALS 读）。 */
export function tagAbsOrigins(
  args: readonly Abs[],
  locs: ReadonlyArray<readonly [number, number] | null | undefined>,
): void {
  const n = Math.min(args.length, locs.length);
  if (n === 0) return;
  const map = absOriginsSlot.get();
  for (let i = 0; i < n; i++) {
    const al = locs[i];
    const a = args[i];
    if (al && a && typeof a === "object") map.set(a, al);
  }
}

export function getAbsOrigin(a: Abs | undefined): { line: number; column: number } | undefined {
  if (!a || typeof a !== "object") return undefined;
  const loc = absOriginsSlot.get().get(a);
  return loc ? { line: loc[0], column: loc[1] } : undefined;
}

/** 返回先前 collector，便于嵌套调用 save/restore */
export function setMemberDiagCollector(
  c: ((d: EvalMemberDiag) => void) | null,
): ((d: EvalMemberDiag) => void) | null {
  const prev = memberDiagCollectorSlot.get();
  memberDiagCollectorSlot.set(c);
  return prev;
}

export function pushCallLoc(loc: { line: number; column: number } | readonly [number, number]): void {
  const tuple: readonly [number, number] = "line" in loc ? [loc.line, loc.column] : loc;
  callLocStackSlot.get().push(tuple);
}

export function popCallLoc(): void {
  callLocStackSlot.get().pop();
}

export function recordMemberDiag(d: EvalMemberDiag): void {
  const memberDiagCollector = memberDiagCollectorSlot.get();
  if (!memberDiagCollector) return;
  const callLocStack = callLocStackSlot.get();
  const stackTop = callLocStack[callLocStack.length - 1];
  const rawOrigin =
    d.origin ?? (stackTop ? { line: stackTop[0], column: stackTop[1] } : undefined);
  const origin = rawOrigin;
  try {
    memberDiagCollector(origin ? { ...d, origin } : d);
  } catch {
    /* ignore */
  }
}

/** string 上仍可能存在的方法（与 TypeValue completions 对齐）。
 *  必须接近完整 String.prototype 名集：引擎未建模的方法（Bug 72 的
 *  trimStart/localeCompare/…）也在原型上真实存在，漏列会把合法调用
 *  误判「确定缺失」→ 假 may-throw。
 *  Bug 49：导出供 $get 方法值读通道（prim 接收者一等函数投影）复用。
 *
 *  Bug 1055：本表须与**宿主同名集**同源（node 实测
 *  `Object.getOwnPropertyNames(String.prototype)` 逐名对拍，node v26.10.0
 *  自有方法 50 个 = 本表 50 个，无漏列 / 无多列）。漏列一个宿主真实存在的
 *  名字 ⇒ 读通道折 exact `undefined` ⇒ 再调用它 ⇒ 硬 TypeError ⇒ **L2 门禁
 *  假红**（Bug 1055：`trimLeft` / `trimRight` 两个 ES2017 别名漏列）。
 *  ⇒ 增删本表项时，**必须**同步对拍宿主自有方法名集（别只照派发面
 *  `algebra/methods.ts` 抄——两套集合曾因此分裂，见 Bug 1055）。 */
export const STRING_METHODS = new Set([
  "toUpperCase", "toLowerCase", "toLocaleUpperCase", "toLocaleLowerCase",
  "trim", "trimStart", "trimEnd",
  // Bug 1055：ES2017 别名（≡ trimStart / trimEnd，原生同一内置）——
  // 宿主 String.prototype 自有（node 实测），漏列 ⇒ 值读折 exact undefined。
  "trimLeft", "trimRight",
  "split", "slice", "substring", "substr",
  "includes", "indexOf", "lastIndexOf", "startsWith", "endsWith", "charAt",
  "charCodeAt", "codePointAt", "replace", "toString", "valueOf", "repeat",
  "padStart", "padEnd", "replaceAll", "concat", "match", "matchAll",
  "search", "normalize", "localeCompare", "at", "isWellFormed",
  "toWellFormed",
  // Annex B HTML 方法（宿主仍提供，调用合法）
  "anchor", "big", "blink", "bold", "fixed", "fontcolor", "fontsize",
  "italics", "link", "small", "strike", "sub", "sup",
]);

/** 各 prim 原型自有方法（「确定缺失」判定用；不含 Object.prototype 名）。
 *  Bug 49/56：导出供 $get 方法值读通道（prim 接收者 / X.prototype.<method>
 *  一等函数投影）复用。 */
export const NUMBER_PROTO_METHODS = new Set([
  "toString", "toLocaleString", "valueOf", "toFixed", "toPrecision",
  "toExponential",
]);
export const BOOLEAN_PROTO_METHODS = new Set(["toString", "valueOf"]);
export const SYMBOL_PROTO_METHODS = new Set(["toString", "valueOf"]);
export const BIGINT_PROTO_METHODS = new Set(["toString", "toLocaleString", "valueOf"]);

/**
 * prim 接收者上的未知成员 → 诊断。
 * 返回 true 表示确定缺失（原型方法表外；Object.prototype 名经装箱恒存在，
 * 不算缺失）。kind === "method" 且确定缺失时，原生调用 undefined 成员是
 * definite TypeError → 记入 throws 域（Bug 70；soft，与 noteNullishMemberThrows
 * 同形，catch 可吸收），nudo:no-method 展示诊断保留。
 */
export function notePrimMemberMissing(
  recv: Abs | undefined,
  name: string,
  kind: "method" | "property",
  loc?: [number, number],
): boolean {
  const shape = recv?.shape;
  if (!shape || shape.k !== "prim") return false;
  const t = shape.type;
  // Object.prototype 成员经装箱恒可用（(1).hasOwnProperty / "s".constructor）
  if (OBJECT_PROTO_NAMES.has(name)) return false;
  const protoMethods =
    t === "string"
      ? STRING_METHODS
      : t === "number"
        ? NUMBER_PROTO_METHODS
        : t === "boolean"
          ? BOOLEAN_PROTO_METHODS
          : t === "symbol"
            ? SYMBOL_PROTO_METHODS
            : t === "bigint"
              ? BIGINT_PROTO_METHODS
              : undefined;
  if (!protoMethods) return false;
  // string 属性读不判缺失（下标/任意键）；方法按原型表判定
  const missing =
    t === "string" ? kind === "method" && !protoMethods.has(name) : !protoMethods.has(name);
  if (!missing) return false;
  const argOrigin = getAbsOrigin(recv);
  const origin = argOrigin
    ? { line: argOrigin.line, column: argOrigin.column }
    : undefined;
  recordMemberDiag({
    kind,
    name,
    receiver: t,
    line: loc?.[0],
    column: loc?.[1],
    ...(origin ? { origin } : {}),
  });
  if (kind === "method") {
    recordMayThrow({
      kind: "TypeError",
      cause: `method '${name}' missing on ${t} receiver (calling undefined)`,
      recv: t,
      name,
      line: loc?.[0] ?? origin?.line,
      column: loc?.[1] ?? origin?.column,
    });
  }
  return true;
}

/** null / undefined（term lit null/undefined；shape unknown 兜底） */
export function isNullishAbs(a: Abs | undefined): boolean {
  if (!a) return false;
  if (a.term?.op === "lit" && (a.term.value === null || a.term.value === undefined)) return true;
  return false;
}

/**
 * any（无约束）接收者上的成员访问 → may-throw TypeError。
 * 结果保持 any（JS 语义：属性值仍无约束），不是 unknown（分析失败）。
 */
export function noteAnyMemberMayThrow(
  recv: Abs | undefined,
  name: string,
  kind: "method" | "property",
  loc?: [number, number],
): boolean {
  if (recv?.shape?.k !== "any") return false;
  const origin = getAbsOrigin(recv);
  recordMayThrow({
    kind: "TypeError",
    cause: `${kind} '${name}' on any (unconstrained value)`,
    recv: "any",
    name,
    line: loc?.[0] ?? origin?.line,
    column: loc?.[1] ?? origin?.column,
  });
  return true;
}

/**
 * nullish 接收者上的成员访问 → hard may-throw TypeError（设计 §3.3）。
 * 返回 true 表示已记入 throws 域；调用方可据此抛 NudoThrow。
 */
export function noteNullishMemberThrows(
  recv: Abs | undefined,
  name: string,
  kind: "method" | "property",
  loc?: [number, number],
): boolean {
  if (!isNullishAbs(recv)) return false;
  const recvName =
    recv?.term?.op === "lit"
      ? recv.term.value === null
        ? "null"
        : "undefined"
      : "nullish";
  recordMayThrow({
    kind: "TypeError",
    cause: `${kind} '${name}' on ${recvName}`,
    recv: recvName,
    name,
    line: loc?.[0],
    column: loc?.[1],
  });
  return true;
}

/**
 * unknown 接收者上的成员访问 → unknown-recv（引擎债；与 any 的 throws 域分离）。
 */
export function noteUnknownMemberMissing(
  recv: Abs | undefined,
  name: string,
  kind: "method" | "property",
  loc?: [number, number],
): boolean {
  const k = recv?.shape?.k;
  if (k !== "unknown") return false;
  const origin = getAbsOrigin(recv);
  recordMemberDiag({
    kind,
    name,
    receiver: "unknown",
    line: loc?.[0],
    column: loc?.[1],
    ...(origin ? { origin: { line: origin.line, column: origin.column } } : {}),
  });
  return true;
}

/** any 接收者成员访问的默认结果：any（不是 unknown） */
export function anyMemberResult(): Abs {
  return abs({ k: "any" }, undefined, undefined, "path");
}

/** 方法分派失败时的统一记账（prim / any / nullish / unknown） */
export function noteMemberDispatchMiss(
  recv: Abs | undefined,
  name: string,
  kind: "method" | "property",
  loc?: [number, number],
): void {
  if (notePrimMemberMissing(recv, name, kind, loc)) return;
  if (noteAnyMemberMayThrow(recv, name, kind, loc)) return;
  if (noteNullishMemberThrows(recv, name, kind, loc)) return;
  if (noteUnknownMemberMissing(recv, name, kind, loc)) return;
  noteObjSlotMissing(recv, name, loc);
}

// ---------------------------------------------------------------------------
// 结构上确定不可调用的成员调用 → 原生 TypeError
// ---------------------------------------------------------------------------

/** Object.prototype 上的恒有成员（`in` 判定 / 不可调用判定共用）。
 *  名单本体下沉到零依赖叶模块（`../object-proto-names.ts`）——值读面
 *  （builtins/ctor.ts 的 `OBJECT_PROTO_METHOD_NAMES`）从同一份派生，
 *  两张表不再各留手抄（Bug 164 同口径要求）。 */
export { OBJECT_PROTO_NAMES } from "../object-proto-names.ts";

/** Array.prototype 自有可读键（push/map/keys/… 与 Symbol.iterator 投影名）。
 *  `in` 判定（$in tuple 臂：Array.prototype → Object.prototype 原型链）与
 *  值读投影（$get 方法值读通道）共用；host 在此避免 members ↔ containers
 *  循环 import（members 不可引 runtime/containers）。
 *
 *  注意表内末项 "@@iterator" 是 **Symbol.iterator 的符号投影名**，不是字符串
 *  键。调用面（exec/class/invoke.ts 的 knownSurfaceMemberAbsent）把本表当
 *  「Array.prototype 可访问名全集」使用，故必须保留；但 `$get` / `$in` 的
 *  **键查询面**须用 arrayProtoMemberForKey 按 symbolKey 信号分态（Bug 99）。 */
export const ARRAY_PROTO_METHOD_NAMES = new Set([
  "at", "concat", "copyWithin", "entries", "every", "fill", "filter", "find",
  "findIndex", "findLast", "findLastIndex", "flat", "flatMap", "forEach",
  "includes", "indexOf", "join", "keys", "lastIndexOf", "map", "pop", "push",
  "reduce", "reduceRight", "reverse", "shift", "slice", "some", "sort", "splice",
  "toSorted", "toReversed", "toSpliced", "with",
  "toLocaleString", "toString", "unshift", "values", "@@iterator",
]);

/** Symbol.iterator 的内部投影名——**不是字符串键**（Bug 99）。 */
export const ARRAY_ITERATOR_SLOT_KEY = "@@iterator";

/** Bug 99：按**键身份**查 Array.prototype 可访问名。
 *  "@@iterator" 只在真符号键（`symbolKey === true`，即 `a[Symbol.iterator]` /
 *  `Symbol.iterator in a`）下命中；字面量字符串键 "@@iterator" 是另一个
 *  PropertyKey（原生 `[1,2]["@@iterator"] === undefined`、
 *  `"@@iterator" in [1,2] === false`），不得命中符号投影。 */
export function arrayProtoMemberForKey(key: string, symbolKey: boolean): boolean {
  if (key === ARRAY_ITERATOR_SLOT_KEY) return symbolKey;
  return ARRAY_PROTO_METHOD_NAMES.has(key);
}

/**
 * **引擎已为原型面建模**的 brand 名（brand 接收者「确定缺失」判定的排除名单）。
 *
 * 这些 brand 的**可调用面不在内层 obj 槽表里**：
 * - 内建 brand（Date / Map / Set / Promise / Error 家族 / ArrayBuffer 族 /
 *   URL / URLSearchParams / TextDecoder / WeakRef / FinalizationRegistry /
 *   typed array 族）——原型可调用面在 `exec/runtime/members.ts` 的
 *   `BUILTIN_BRAND_METHODS` / `BUILTIN_BRAND_ACCESSORS`；
 * - 装箱 brand（String / Number / Boolean / Symbol / BigInt）——原型方法表在
 *   本文件的 `STRING_METHODS` / `NUMBER_PROTO_METHODS` / …；
 * - Proxy（陷阱可给任意成员）、Intl.* 子构造器、原型对象 brand
 *   （`X.prototype` / `X.generatorProto`）。
 *
 * ⇒ 它们的内层 obj 槽表**不是**可调用面全集 ⇒ 表外名**不可证缺席** ⇒
 * 一律保守不判（缺席不可证）。
 *
 * 名单与引擎表**同源核对**：新钉 `eval--brand-missing-member.part.ts`
 * 断言 `exec/runtime/members.ts` 的两张表键集 ⊆ 本名单（新增内建 brand 时
 * 同步此处，否则同步守卫会红）。
 */
export const PROTOTYPED_BRAND_NAMES: ReadonlySet<string> = new Set([
  // 内建 brand 原型方法表 / 访问器表（members.ts BUILTIN_BRAND_* 键集）
  "Date", "RegExp", "Map", "Set", "WeakMap", "WeakSet", "Promise",
  "Error", "TypeError", "RangeError", "ReferenceError", "SyntaxError",
  "EvalError", "URIError", "AggregateError",
  "ArrayBuffer", "SharedArrayBuffer", "DataView",
  "URL", "URLSearchParams", "TextDecoder", "TextEncoder",
  "WeakRef", "FinalizationRegistry",
  // 装箱 brand（原型方法表在本文件：STRING_METHODS / NUMBER_PROTO_METHODS / …）
  "String", "Number", "Boolean", "Symbol", "BigInt",
  // 陷阱面 / 迭代器 brand（可调用面不在内层槽表）
  "Proxy", "Arguments", "RegExpMatchIterator", "RegExpStringIterator",
  // typed array 族（members.ts 按 TYPED_ARRAY_ELEMENT 逐族登记原型表）
  "Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array",
  "Int32Array", "Uint32Array", "Float16Array", "Float32Array", "Float64Array",
  "BigInt64Array", "BigUint64Array",
]);

/**
 * brand 的原型面在引擎里**已被建模** ⇒ 表外名不可证缺席（缺席不可证）。
 *
 * - 名单内（`PROTOTYPED_BRAND_NAMES`）；
 * - 原型对象 brand（`X.prototype` / `X.generatorProto`——类原型方法在
 *   类注册表，不在原型对象自身的内层槽表）；
 * - Intl.* 子构造器（`Intl.DateTimeFormat` 等——格式化方法在 builtins 侧
 *   另有模型）。
 */
function brandProtoSurfaceModelled(brandName: string): boolean {
  if (PROTOTYPED_BRAND_NAMES.has(brandName)) return true;
  if (brandName.endsWith(".prototype")) return true;
  if (brandName.endsWith(".generatorProto")) return true;
  if (brandName.startsWith("Intl.")) return true;
  return false;
}

/**
 * brand 接收者上的「确定不可调用」判定。
 *
 * brand 的**内层 obj 槽表**是它的**实例面**（env 声明的 brand：面即声明
 * 的全部成员；内建 brand：面是自有数据成员，原型面另有模型——见
 * `brandProtoSurfaceModelled`）。⇒ 成员不在内层槽表里 ⇒ 该 brand 的原型面
 * 在引擎里是空的 ⇒ 表外名**确定不存在** ⇒ 原生调用恒抛 TypeError。
 *
 * 保守边界（命中即不判，缺席不可证）：
 * - 内层不是闭合 obj（unknown / prim / arr / open / 带 index 键）——域不封闭；
 * - 内层 conf 非 exact；
 * - 自有槽在场但可缺省（optional）——可能缺席；
 * - Object.prototype 名（`toString` 等）——原型上恒有；
 * - 引擎已为该 brand 建模原型面（内建 / 装箱 / Proxy / Intl.* / 原型对象）；
 * - 注册用户类（类注册表持有原型方法面——域不同，由
 *   `callSiteHasNoCallableTarget` 判）。
 */
function brandDefinitelyUncallable(recv: Abs, name: string): boolean {
  const s = recv.shape as { k: "brand"; name: string; shape: Abs };
  const inner = s.shape;
  if (!isAbsLike(inner)) return false;
  const is = inner.shape as {
    k?: string;
    slots?: Record<string, { value: Abs; optional?: boolean }>;
    open?: boolean;
    index?: unknown;
  };
  if (!is || is.k !== "obj") return false;
  if (is.open || is.index) return false;
  if (inner.conf !== "exact") return false;
  const slots = is.slots ?? {};
  const own = getSlot(slots, name);
  if (own) {
    // 自有槽遮蔽原型：槽值是字面量（prim/null/undefined 非函数）⇒ 确定抛；
    // fn Abs / 抽象值 ⇒ 调用链已处理或保守。
    if (own.optional) return false;
    const sv = own.value;
    if (!sv) return false;
    return !!sv.term && sv.term.op === "lit";
  }
  if (OBJECT_PROTO_NAMES.has(name)) return false;
  if (brandProtoSurfaceModelled(s.name)) return false;
  if (getEvalClass(s.name) !== undefined) return false;
  return true;
}

/**
 * 结构上确定不可调用的成员调用（evaluator $invoke）：
 * - null-proto 对象：无 Object.prototype 可回退，缺失自有槽即确定缺失
 * - 闭 exact 对象：slots 是精确键集，非 OP 名缺失即确定缺失（OP 名经
 *   Object.prototype 存在，未建模 → 保守不抛）
 * - 槽存在但值是字面量（prim/null/undefined 非函数）→ 确定抛
 * - brand 接收者：内层闭合 obj 的槽表是实例面，表外名确定缺失
 *   （Bug 1044：env 声明的 brand 之前一律不判 ⇒ `Response.json(x).then(cb)`
 *   假绿；原型面已建模的 brand 走 `brandProtoSurfaceModelled` 排除）
 * 保守边界：open 对象（spread/assign 产物）、非 exact conf（create(proto)
 * 的 path 产物）、OP 原型名一律不判抛——避免假抛 false positive。
 */
export function definitelyUncallableMember(recv: Abs, name: string): boolean {
  const s = recv.shape;
  if (s.k === "brand") return brandDefinitelyUncallable(recv, name);
  if (s.k !== "obj") return false;
  const slots = s.slots as Record<string, { value: Abs }>;
  const hasOwn = Object.prototype.hasOwnProperty.call(slots, name);
  if (hasOwn) {
    // 槽存在：值确定非可调用（字面量 prim/null/undefined）→ 抛；
    // fn Abs/抽象值 → 调用链已处理或保守
    const sv = slots[name]!.value;
    return !!sv.term && sv.term.op === "lit";
  }
  if (isNullProtoObj(recv)) return true;
  if (!s.open && !s.index && recv.conf === "exact" && !OBJECT_PROTO_NAMES.has(name)) {
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// C0.5 — evaluation-driven missing-slot（默认 off）
// ---------------------------------------------------------------------------
// 进程级 fallback 仅兼容旧 set API；真正开关走 AsyncLocalStorage，
// 每次分析 runWithEvalMissingSlot 包一层，避免 LSP 多项目 / 并发串档。

import { AsyncLocalStorage } from "node:async_hooks";

const evalMissingSlotAls = new AsyncLocalStorage<boolean>();
/** Synchronous analysis entries use a plain stack (no AsyncContextFrame per file). */
const evalMissingSlotSyncStack: boolean[] = [];
let evalMissingSlotFallback = false;

/** host（service analysisConfig）在 evaluator 前设置；默认 false */
export function setEvalMissingSlotEnabled(enabled: boolean): void {
  evalMissingSlotFallback = enabled;
  evalMissingSlotAls.enterWith(enabled);
}

export function isEvalMissingSlotEnabled(): boolean {
  const sync = evalMissingSlotSyncStack[evalMissingSlotSyncStack.length - 1];
  if (sync !== undefined) return sync;
  return evalMissingSlotAls.getStore() ?? evalMissingSlotFallback;
}

/** per-analysis 作用域：body 内 flag 隔离，结束后自动恢复外层值 */
export function runWithEvalMissingSlot<T>(enabled: boolean, body: () => T): T {
  return evalMissingSlotAls.run(enabled, body);
}

/** Synchronous fast path for per-analysis isolation (body must stay synchronous). */
export function runWithEvalMissingSlotSync<T>(enabled: boolean, body: () => T): T {
  evalMissingSlotSyncStack.push(enabled);
  try {
    return body();
  } finally {
    evalMissingSlotSyncStack.pop();
  }
}

/**
 * 闭对象 shape 上缺失字段且**求值真实走到**该读取 → `nudo:missing-slot`。
 * 仅展示/草稿提示；不参与 handwritten check 义务（C0：禁止 body AST 预扫）。
 */
export function noteObjSlotMissing(
  recv: Abs | undefined,
  name: string,
  loc?: [number, number],
): boolean {
  if (!isEvalMissingSlotEnabled()) return false;
  const shape = recv?.shape;
  if (!shape || shape.k !== "obj") return false;
  const obj = shape as { open?: boolean; slots?: Record<string, unknown> };
  if (obj.open) return false;
  if (obj.slots && Object.prototype.hasOwnProperty.call(obj.slots, name)) return false;
  // opaque / widened conf：成员可能被藏住，不报
  const conf = recv?.conf;
  if (conf === "opaque" || conf === "widened") return false;
  const origin = getAbsOrigin(recv);
  recordMemberDiag({
    kind: "property",
    name,
    receiver: "object",
    code: DIAG.missingSlot,
    line: loc?.[0],
    column: loc?.[1],
    ...(origin ? { origin } : {}),
  });
  return true;
}

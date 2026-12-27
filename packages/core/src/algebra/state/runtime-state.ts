/**
 * 求值引擎运行时共享状态（#9 拆分后的门面 + 保留簇）：就地写、字面量
 * Abs、真值、OOB 合成 undefined、strict 写抛、new.target 槽、Proxy get
 * 不变量、循环信号。叶子性：不依赖 runtime 其它文件（tuple/obj 字面量
 * 就地构造，避免 state↔containers 环）。
 *
 * 已拆出（本文件 re-export 维持既有 import 面，消费方零改动）：
 * - phi.ts：当前路径前提 Φ + assume 引理前提（#152）+ invariant 规格（#176）
 * - exit-stacks.ts：loop/throw 退出栈 + try 标记栈 + NudoReturn 早退
 * - host-bridge.ts：宿主函数桥（asAbsVal/$fnVal/$absVal/种类戳/调用边界）
 * - ../hooks.ts：加载期 setter 注入 cell（hostGlobalFnCall）——注册面
 *   （exec/calls.ts）与消费面（host-bridge.ts）直连 hooks.ts，本文件
 *   不再中转 re-export
 *
 * Invariants:
 * - Bug 213：宿主 / 命名空间对象（Math / JSON / Reflect）的自有属性投影按
 *   **getOwnPropertyNames**（全部自有字符串键）而非 Object.entries（只取可
 *   枚举键）——原生这些对象的自有属性几乎全不可枚举，按可枚举投影会把整个
 *   自有面丢掉（gOPN / ownKeys / hasOwn / gOPD 全折 0）；逐键记 enumerable /
 *   writable / configurable 标志，不可枚举键仍不进枚举面。
 * - Bug 210：enforceProxyGetInvariant 是 Proxy [[Get]] 规范不变量的单一实现
 *   （靶上自有属性不可配置且不可写时，get 陷阱须返回其实际值）；
 *   proxyTargetInnerObj 归一化「靶 → 内层 obj Abs」（不变性侧表与槽表都挂
 *   在内层 obj 上——brand 包装的靶走内层）。
 *   [[OwnPropertyKeys]] 不变量（重复名 / 漏键 / 多余键）在
 *   builtins/object/descriptor.ts（enforceProxyOwnKeysInvariant）。
 */
import type { Abs } from "../abs.ts";
import { abs, litValue, isAbsLike, withProvenance, noteInPlaceWrite, unknown } from "../abs.ts";
import "../term.ts";
import { pTrue } from "../pred.ts";
import { NudoThrow, isNudoThrow } from "../diagnostics/nudo-throw.ts";
import { errorTypeAbs } from "../diagnostics/may-throw.ts";
import { objOf } from "../objects.ts";
import { extStateOf, getPropFlags } from "../builtins/invariants.ts";
import { createScopedSlot, registerCollectorScopeParticipant } from "../collector-scope.ts";
import { $lit } from "./lit-abs.ts";
import { noteHeapWrite } from "./heap-barrier.ts";
import { noteHeapBorn } from "./heap-birth.ts";
import { currentEvalStore } from "./eval-store.ts";

export { NudoThrow, isNudoThrow };
export { $lit, litAbsFromJs, undef } from "./lit-abs.ts";

// --- 拆分文件的门面 re-export（导出名与拆分前逐一对应） ---
export {
  currentAssumePremises,
  currentExecPhi,
  currentInvariantSpecs,
  phi,
  swapExecPhi,
  withAssumePremises,
  withExecPhi,
  withInvariantSpecs,
} from "./phi.ts";
export {
  $absVal,
  $fnKindStamp,
  $fnSigStamp,
  $fnVal,
  asAbsVal,
  callAtFunctionBoundary,
  wrapFunctionBoundary,
  hostFnKindOf,
  hostFnSigOf,
  noBody,
} from "./host-bridge.ts";
export type { FnKind } from "./host-bridge.ts";
export {
  $catchReturn,
  $loopReturn,
  $pushLoopExit,
  $tryCurrentMark,
  $tryDetachSoftCatch,
  $tryDigestSoftCatch,
  $tryDiscardSoft,
  $tryMark,
  $tryOrphanSoft,
  $tryPopMark,
  $tryReleaseSoftCatch,
  $tryReleaseSoftOut,
  $tryTakeSince,
  NudoReturn,
  isNudoReturn,
  loopExitsAls,
  peekThrowExitsSince,
  pushLoopExit,
  pushThrowExit,
  runWithLoopExits,
  softFrameActiveAls,
  takeLoopExits,
  takeThrowExits,
  throwExitsAls,
  throwExitsMark,
  tryMarksAls,
} from "./exit-stacks.ts";
// hooks.ts 的 setHostGlobalFnCall 中转 re-export 已删（注册面 exec/calls.ts
// 直连 hooks.ts，消费面 host-bridge.ts 走 getter——零消费方经本文件 import）
// 门面 re-export 不进本地作用域——保留簇体内直用的名字需真 import
import { isNudoReturn } from "./exit-stacks.ts";

export function writeInPlace(target: Abs, next: Abs): Abs {
  noteHeapWrite(target);
  // P1.2.7：readonly 是契约声明在容器上的元数据（不因 mutator/method 结果
  // 重建形状而丢失）；目标为只读 arr/tuple 时把标记搬到新形状上。
  const tgtRo =
    (target.shape.k === "arr" || target.shape.k === "tuple") && target.shape.readonly === true;
  const nextRo =
    (next.shape.k === "arr" || next.shape.k === "tuple") && next.shape.readonly === true;
  target.shape =
    tgtRo && !nextRo && (next.shape.k === "arr" || next.shape.k === "tuple")
      ? ({ ...next.shape, readonly: true as const } as Abs["shape"])
      : next.shape;
  target.conf = next.conf;
  target.term = undefined;
  target.pred = undefined;
  noteInPlaceWrite(target);
  return target;
}

/**
 * 调用方已直接改 shape 时的 term/pred 清理。容器就地写的统一收口：带身份的
 * brand 的成员面在原地变化 ⇒ 身份键不再可信，这里顺带摘身份（`noteInPlaceWrite`）。
 */
export function clearStaleTermPred(v: Abs): void {
  noteHeapWrite(v);
  v.term = undefined;
  v.pred = undefined;
  noteInPlaceWrite(v);
}

/**
 * 具体循环硬上限截断时的 conf 降级：exact/path → partial。
 * 截断后的中间态不得继续声明精确（有界分析的诚实标记）；
 * widened/partial/opaque 本就不声明精确，原样保留。
 */
export function confPartial(a: Abs): Abs {
  if (a.conf !== "exact" && a.conf !== "path") return a;
  const out: Abs = { ...a, conf: "partial" };
  noteHeapBorn(out);
  return out;
}

/**
 * 循环 pack 状态（$obj({ name: binding })）的截断降级：降**槽位值**的 conf
 * ——unpack 取的是槽位值（$get(o, name)），只降外层包装对绑定不可见。
 * pack 由 transpile 发射（$obj + $copy(binding)），形态恒为扁平一层 obj。
 */
export function confPartialPacked(a: Abs): Abs {
  if (a.shape.k !== "obj") return confPartial(a);
  // 键是循环携带的绑定名：`__proto__` 直赋普通对象会落 Object.prototype 的原型
  // setter（槽位丢失、解包读回 Object.prototype）⇒ null 原型表
  const slots: Record<string, { value: Abs }> = Object.create(null);
  for (const [k, slot] of Object.entries(a.shape.slots)) {
    slots[k] = { value: confPartial(slot.value) };
  }
  return objOf(slots);
}

/**
 * 宿主 this → Abs：函数体 prologue 用它承接 call/apply/bind 传入的 thisArg。
 * Abs 原样返回；宿主 undefined（普通调用/call 缺 thisArg）→ $lit(undefined)。
 * 求值引擎产物是 new Function 拼接（模块体 strict 前缀只给 ESM / "use strict"
 * 源），sloppy 源里裸调用的宿主 this 泄漏为 globalThis：
 * - strict 函数（缺省 / `strict=true`）：globalThis → $lit(undefined)（strict
 *   模块语义下的 this）；
 * - sloppy 函数（`strict=false`）：globalThis / undefined / null 表示调用方
 *   未给接收者 ⇒ 原生 sloppy 绑定为全局对象（开放宿主面）⇒ `unknown`，不
 *   得折成 undefined（否则 `this.x` 假 TypeError）。
 */
export function $rawThis(v: unknown, strict = true): Abs {
  if (v === globalThis) return strict ? $lit(undefined) : unknown;
  if (v === undefined) return strict ? $lit(undefined) : unknown;
  if (v === null) return strict ? $lit(null) : unknown;
  if (isAbsLike(v)) {
    if (!strict) {
      // 引擎内 `f.call(null)` / `f.call(undefined)` 传进来的是 Abs 字面量
      // null/undefined（不是宿主 raw 值）；sloppy 原生把它们归一为全局对象。
      const lv = litValue(v as Abs);
      if (lv.ok && (lv.value === null || lv.value === undefined)) return unknown;
    }
    return v as Abs;
  }
  return $lit(v);
}

/**
 * Bug 82：源 strictness 是否进入 Abs 层写门。
 *
 * `run.ts` 已算出 `sourceStrict`（ESM 或 `"use strict"` 指令），此前只用于
 * 给 `new Function` 加 `"use strict";` 前缀（宿主 JS 赋值语义），**不进写门**
 * ⇒ sloppy 源（`type: commonjs` / `.cjs`）的不可变写入被按 strict 判确定
 * TypeError。引擎有意支持 sloppy（Annex B 提升已钉住），写门必须同源。
 *
 * 默认 true = 既有 strict 行为（全部既有钉都是 ESM 源，零回归）。
 */
let currentWriteStrict = true;
export function setWriteStrict(v: boolean): void {
  currentWriteStrict = v;
}
export function isWriteStrict(): boolean {
  return currentWriteStrict;
}
export function runWithWriteStrict<T>(v: boolean, body: () => T): T {
  const prev = currentWriteStrict;
  currentWriteStrict = v;
  try {
    return body();
  } finally {
    currentWriteStrict = prev;
  }
}

/**
 * sloppy 写门的内部信号：由 $set / $idxSet / $arrMutContainer 顶层捕获并
 * 转成「返回原接收者」（原生 sloppy 对不可变目标的写是**静默失败**：不抛、
 * 不写、不进 catch）。用独立类而非 NudoThrow——后者是用户可见的 TypeError。
 */
export class NudoSilentWrite extends Error {}

/**
 * strict 模块语义下写不可变目标（frozen/sealed 新键/nonext 新键/
 * writable:false/getter-only/non-configurable 删）→ hard TypeError。
 * 抛 NudoThrow 由 catch 转译吸收为 TypeError 绑定；无 catch 时函数中断
 * （never + throws），callTranspiledExportFull 上报 L2 entry-may-throw。
 * sloppy 源 ⇒ 抛 NudoSilentWrite（写操作边界吞掉 ⇒ 静默失败，Bug 82）。
 */
export function throwStrictWrite(): never {
  if (!isWriteStrict()) throw new NudoSilentWrite();
  throw new NudoThrow(errorTypeAbs("TypeError"));
}

/**
 * null / undefined 目标的属性写、下标写、删除：原生**不分严格模式**一律
 * TypeError（`o.a = 1` / `o[k] = 1` / `delete o.a`，o 为 nullish——sloppy 同抛；
 * 实测 node：非严格函数体里 `let o; o.a = 1` / `delete o.a` 均抛）。与
 * throwStrictWrite 分开：后者是「不可变目标」的写（frozen / sealed /
 * getter-only / writable:false），sloppy 才静默失败。nullish 走它会在 sloppy
 * 源下抛 NudoSilentWrite ⇒ 确定抛被吞成静默。
 */
export function throwNullishWrite(): never {
  throw new NudoThrow(errorTypeAbs("TypeError"));
}

/** const 绑定再赋值（Assignment to constant variable）→ hard TypeError */
export function $throwConstAssign(): never {
  throw new NudoThrow(errorTypeAbs("TypeError"));
}

/**
 * 自由 `arguments` 读（模块顶层 / 无任何外层函数绑定）：非宿主全局，
 * 原生 unresolvable reference → hard ReferenceError（ESM 无 arguments
 * 全局；`typeof arguments` 豁免由 transpile 折 "undefined" 不走此处）。
 */
export function $throwFreeArguments(): never {
  throw new NudoThrow(errorTypeAbs("ReferenceError"));
}

// --- new.target（Bug 79）---
// 原生语义：new.target 由「调用方式」决定——普通调用恒 undefined；
// [[Construct]] 调用（$new）体内为被 new 的构造器自身。用求值侧栈近似：
// $new 压入被构造的类值，$call/$invoke（普通调用面）在调用期间清空并
// 恢复——构造器体/实例字段初始化器直接读栈（不经调用面）得类值，
// 嵌套普通函数读得 undefined，与原生一致。
//
// #8 作用域统一：此前是模块级裸可变数组（LSP 服务的 await 窗口内交错
// 分析会共享同一栈——构造帧跨分析串台）。改为 collector-scope 槽
// （同步 save/restore + 注册 participant：runWithCollectorScope 进入时
// 继承当前栈快照，嵌套作用域互不可见对方的清空）。与 control.ts 的
// yieldStackSlot / genPathSensitiveSlot 同款模式（推
// registerCollectorScopeParticipant + 槽数组 push/pop）。
const newTargetSlot = createScopedSlot<Abs[]>(() => []);
registerCollectorScopeParticipant((body) => newTargetSlot.runScoped(body));

/** $new 专用：进入构造（构造器体 + 实例字段初始化器期间 new.target = 类值） */
export function pushCtorFrame(cls: Abs): void {
  newTargetSlot.get().push(cls);
}

export function popCtorFrame(): void {
  newTargetSlot.get().pop();
}

/** `new.target` 读：栈顶类值；普通调用面已清空 → undefined 字面量 */
export function $newTarget(): Abs {
  const stack = newTargetSlot.get();
  return stack[stack.length - 1] ?? $lit(undefined);
}

/**
 * 普通调用面（$call / $invoke / 宿主函数 invoke）包裹：调用期间清空
 * new.target 栈（嵌套函数原生读 undefined），返回后恢复外层构造帧。
 */
export function withNewTargetReset<T>(body: () => T): T {
  const stack = newTargetSlot.get();
  if (stack.length === 0) return body();
  const saved = stack.splice(0, stack.length);
  try {
    return body();
  } finally {
    stack.push(...saved);
  }
}

/** Direct apply variant of withNewTargetReset (no callback closure per call). */
export function callWithNewTargetReset<T>(
  fn: (...args: unknown[]) => T,
  thisArg: unknown,
  args: unknown[],
): T {
  const stack = newTargetSlot.get();
  if (stack.length === 0) return Reflect.apply(fn, thisArg, args) as T;
  const saved = stack.splice(0, stack.length);
  try {
    return Reflect.apply(fn, thisArg, args) as T;
  } finally {
    stack.push(...saved);
  }
}

/** 生成代码可用的真值判定（undefined = 无法判定）；与 litTruth 同口径 */
export function $litTruth(a: Abs): boolean | undefined {
  return litTruth(a);
}

/**
 * Bug 210：Proxy 靶的**内层 obj Abs**（obj 靶 → 自身；brand 包装的靶 → 内层
 * obj；其余形态 → undefined）——不变性侧表（extState / propFlags）与槽表都挂
 * 在内层 obj 上（外层 brand Abs 只是包装）。
 */
export function proxyTargetInnerObj(target: Abs): Abs | undefined {
  return target.shape.k === "obj"
    ? target
    : target.shape.k === "brand" && target.shape.shape.shape.k === "obj"
      ? target.shape.shape
      : undefined;
}

/**
 * Bug 210：Proxy 靶上自有数据属性值（obj 槽 / brand 内层 obj 槽）。
 * 非自有属性 → undefined（不变量不适用）。
 */
function proxyTargetOwnValue(target: Abs, key: string): Abs | undefined {
  const inner = proxyTargetInnerObj(target);
  if (!inner) return undefined;
  const slots = (inner.shape as { slots: Record<string, { value: Abs }> }).slots;
  if (!Object.prototype.hasOwnProperty.call(slots, key)) return undefined;
  return slots[key]!.value;
}

/**
 * Bug 210：Proxy [[Get]] 规范不变量（ES2024 10.5.4 step 6）——靶上该自有
 * 属性**不可配置且不可写**（数据属性）时，get 陷阱必须返回该属性的实际值
 * （SameValue），否则抛 TypeError（原生 "'get' on proxy: property 'a' is a
 * read-only and non-configurable data property on the proxy target but the
 * proxy did not return its actual value"）。
 *
 * 判定口径：
 * - 冻结靶（extState "frozen"）：全部自有数据属性不可写 + 不可配置；
 * - 密封靶（"sealed"）：不可配置但**仍可写** → 不触发不变量；
 * - defineProperty 收紧的 flags：writable:false + configurable:false。
 *
 * 值不可判（抽象值 / 非字面量）→ 不抛（sound 保守——原生只在确定不一致
 * 时抛；引擎不得凭空造不一致）。
 *
 * 符号投影键（"[Symbol.X]" → "@@X"）：靶的**自有 symbol 属性**面在引擎里
 * 不可判（槽键 "@@X" 与原生 symbol 键不同域）→ 跳过（调用方以
 * opts.symbolKey 标记）。
 *
 * 消费方：exec/runtime/containers/member.ts 的 Proxy get 陷阱分支
 * （该文件归 S2a/S2b 分片——越界诉求：陷阱结果算出后调本函数一行）。
 */
export function enforceProxyGetInvariant(
  target: Abs,
  key: string,
  trapResult: Abs,
  opts?: { symbolKey?: boolean },
): void {
  if (opts?.symbolKey === true) return; // symbol 投影键 → 靶自有 symbol 面不可判
  const inner = proxyTargetInnerObj(target);
  if (!inner) return;
  const st = extStateOf(inner);
  const flags = getPropFlags(inner)?.get(key);
  const nonWritable = flags?.writable === false || st === "frozen";
  const nonConfigurable =
    flags?.configurable === false || st === "frozen" || st === "sealed";
  if (!nonWritable || !nonConfigurable) return;
  const own = proxyTargetOwnValue(inner, key);
  if (own === undefined) return; // 靶上非自有属性 → 不变量不适用
  const a = litValue(own);
  const b = litValue(trapResult);
  if (!a.ok || !b.ok) return; // 值不可判 → 不抛
  if (!Object.is(a.value, b.value)) {
    throw new NudoThrow(errorTypeAbs("TypeError"));
  }
}

/** JS 真值：字面量按 Boolean(v)；对象形恒真；不可判 → undefined */
export function litTruth(a: Abs): boolean | undefined {
  if (a.term?.op === "lit") {
    // lit(undefined) 与「无 lit」都经 litValue 折叠成 undefined，须先看 term
    return Boolean(a.term.value);
  }
  switch (a.shape.k) {
    case "obj":
    case "arr":
    case "tuple":
    case "fn":
    case "brand":
    case "eff":
      return true;
    case "prim":
      // 0n 为 falsy（Boolean(0n)===false）；symbol 恒真
      return a.shape.type === "symbol" ? true : undefined;
    case "never":
      return false;
    default:
      return undefined;
  }
}

export function isDefinitelyTrue(a: Abs): boolean {
  return litTruth(a) === true;
}

export function isDefinitelyFalse(a: Abs): boolean {
  const t = litTruth(a);
  if (t === false) return true;
  if (a.shape.k === "never") return true;
  return false;
}

/**
 * 越界/未写槽读的合成 undefined（OOB marker）：
 * 抽象下标可能 miss（`d[i]` 的 i 超出已知元素）时并入的臂。
 * 值与 undef() 同（读越界原生得 undefined），但 conf=partial 标记
 * 「这是引擎精度产物，不是用户可观测的确定 undefined」——下游
 * 成员读写不得据此记 may-throw（DP 表 `d[i-1][j]` 类嵌套读取的
 * L2 误报来源，issue #98）。用户字面 undefined（契约/可选槽）是
 * exact conf，仍走 may-throw 口径。
 */
export function oobUndef(): Abs {
  return withProvenance(
    abs({ k: "unknown" }, { op: "lit", value: undefined }, pTrue, "partial"),
    "synthetic",
  );
}

/** OOB 合成 undefined 判定（conf=partial 的 lit undefined） */
export function isOobUndef(a: Abs | undefined): boolean {
  return (
    !!a &&
    a.conf === "partial" &&
    a.term?.op === "lit" &&
    a.term.value === undefined &&
    a.shape.k === "unknown"
  );
}

/** 抽象 fork 臂执行期间置位（$fork 双臂路径 / $switch 抽象 disc 臂） */
export function withAbstractForkArm<T>(fn: () => T): T {
  const store = currentEvalStore();
  const prev = store.loopSignalFromAbstractArm;
  store.loopSignalFromAbstractArm = true;
  try {
    return fn();
  } finally {
    store.loopSignalFromAbstractArm = prev;
  }
}

/** 无回调切换 abstract-fork-arm 标志，返回旧值（调用方 try/finally 还原）。 */
export function swapAbstractForkArm(flag: boolean): boolean {
  const store = currentEvalStore();
  const prev = store.loopSignalFromAbstractArm;
  store.loopSignalFromAbstractArm = flag;
  return prev;
}

export class NudoLoopSignal {
  readonly kind: "break" | "continue";
  readonly label: string | undefined;
  readonly abstract: boolean;
  constructor(kind: "break" | "continue", label?: string) {
    this.kind = kind;
    this.label = label;
    this.abstract = currentEvalStore().loopSignalFromAbstractArm;
  }
}
/** 保持原 `extends Error` 的公开类型面。 */
export interface NudoLoopSignal extends Error {}
Object.setPrototypeOf(NudoLoopSignal.prototype, Error.prototype);
(NudoLoopSignal.prototype as { name?: string }).name = "NudoLoopSignal";
(NudoLoopSignal.prototype as { message?: string }).message = "nudo:loop";

export function $loopBreak(label?: string): never {
  throw new NudoLoopSignal("break", label || undefined);
}

export function $loopContinue(label?: string): never {
  throw new NudoLoopSignal("continue", label || undefined);
}

/** 无标签信号匹配任何循环；带标签信号仅匹配同名循环 */
export function loopSignalMatches(e: NudoLoopSignal, label: string | undefined): boolean {
  return e.label === undefined || e.label === label;
}

export function isNudoBreak(e: unknown, label?: string): e is NudoLoopSignal {
  return e instanceof NudoLoopSignal && e.kind === "break" && loopSignalMatches(e, label);
}

export function isNudoContinue(e: unknown, label?: string): e is NudoLoopSignal {
  return e instanceof NudoLoopSignal && e.kind === "continue" && loopSignalMatches(e, label);
}

/** 非循环 labeled block：判断 break 信号是否指向本标签（transpile 生成代码用） */
export function $isBreakTo(e: unknown, label: string): boolean {
  return e instanceof NudoLoopSignal && e.kind === "break" && e.label === label;
}

/** catch 转译辅助：控制流信号透传（生成代码只注入 `$` 前缀符号） */
export function $rethrowIfNudoReturn(e: unknown): void {
  if (isNudoReturn(e)) throw e;
}

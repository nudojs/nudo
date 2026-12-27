/**
 * RegExpStringIterator（matchAll 结果）内容侧表。
 * matchAll 返回迭代器**对象**（无 .length、不可下标），不是元组——
 * 但 spread/Array.from/for-of 需要按匹配项精确展开。
 * 形状：brand "RegExpMatchIterator"（inner 空 obj），元素挂本模块侧表；
 * 消费端（$concat/$elems/Array.from）经 matchIterElements 读取。
 * 独立叶子模块避免 runtime ↔ class 循环依赖。
 */
import type { Abs } from "../abs.ts";
import type { MayThrowEffect } from "../diagnostics/may-throw.ts";
import { recordMayThrow } from "../diagnostics/may-throw.ts";
import { getSlot, joinAbs } from "../objects.ts";
import { NudoThrow } from "../diagnostics/nudo-throw.ts";
import { noteHeapWrite } from "./heap-barrier.ts";
import { HEAP_SIDE_ABSENT, registerHeapSideCodec } from "./heap-side-tables.ts";
import { currentEvalStore } from "./eval-store.ts";
import { isEvalRuntimeAborted, withEvalRuntimeAbortSuppressed } from "./eval-runtime-guard.ts";
import { registerCollectorScopeCloseHook } from "../collector-scope.ts";
import {
  copyIterForkState,
  hasIterForkState,
  isIterForkDiverged,
  iterForkArmActive,
  noteIterTouch,
  registerIterForkState,
  type IterForkHooks,
} from "./iter-transaction.ts";
import {
  copyIterMetaTables,
  hasIterMetaTables,
} from "./iter-meta.ts";

/**
 * Conservative guard for iterator side-table closures that cannot be
 * snapshotted (manually registered drain/deferred/replay views): once touched
 * in a fork arm the iterator becomes permanently opaque instead of letting
 * shared closure state leak into sibling arms.
 */
const OPAQUE_ITER_HOOKS: IterForkHooks = {
  capture: () => undefined,
  restore: () => {},
  equal: (a, b) => Object.is(a, b),
  merge: () => undefined,
  canRestore: () => false,
  irreversible: true,
  failClosed: () => {},
  opaqueInfo: () => ({ diverged: true }),
};

function ensureOpaqueIterGuard(val: Abs): void {
  if (!hasIterForkState(val)) registerIterForkState(val, OPAQUE_ITER_HOOKS);
}

/** User iterable/iterator state may live in opaque host closures; consuming it
 * in a fork arm cannot be snapshotted, so mark it fail-closed conservatively. */
function markUserIterOpaque(val: Abs): void {
  if (!iterForkArmActive()) return;
  ensureOpaqueIterGuard(val);
  noteIterTouch(val);
}

const tables = new WeakMap<object, Abs[]>();

export function registerMatchIter(val: Abs, elements: Abs[]): void {
  if (tables.get(val as object) === elements) return;
  noteHeapWrite(val);
  tables.set(val as object, elements);
}

/** 模板标签对象（$tpl，Bug 34 / Bug 195）的元素侧表：obj 形状 + @@iterator 槽 +
 *  已知 cooked 元素——spread / for-of / Array.from / join 精确展开
 *  （否则元素折 unknown，`[...s].join()` 假 may-symbol）。
 *  Bug 195：模板对象是**冻结的数组 exotic**（原生 GetTemplateObject）⇒ 本表
 *  是它的**元素面**（数组方法 / 展开 / for-of 都按 cooked 精确取）。 */
const tplIterTables = new WeakMap<object, Abs[]>();

export function registerTplElements(val: Abs, elements: Abs[]): void {
  if (tplIterTables.get(val as object) === elements) return;
  noteHeapWrite(val);
  tplIterTables.set(val as object, elements);
}

/**
 * Bug 199：用户 iterable 的**迭代器对象**侧表——元素采集（GetIterator 调
 * `@@iterator` 拿到的迭代器）登记在此，for-of / 数组解构的**非正常退出**
 * （break / return / throw）按规范调 `return()`（IteratorClose）时取用。
 * 键 = 被迭代的 iterable Abs（本表只服务用户协议路径；引擎自建迭代器无
 * `return` 槽，close 天然空转）。
 */
const userIterTables = new WeakMap<object, Abs>();

export function registerUserIter(val: Abs, iter: Abs): void {
  if (userIterTables.get(val as object) === iter) return;
  markUserIterOpaque(val);
  noteHeapWrite(val);
  userIterTables.set(val as object, iter);
}

export function userIterOf(val: Abs): Abs | undefined {
  return userIterTables.get(val as object);
}

/**
 * Bug 199：用户 iterable 的**确切元素数**（迭代器报告 done 时的收集长度）——
 * for-of 的迭代次数（原生 N 次）据此确定；未耗尽（步数上界触顶）⇒ 不登记
 * （长度不可知 ⇒ 沿用 unbounded 单代表口径）。
 */
const userIterLenTables = new WeakMap<object, number>();

export function registerUserIterLen(val: Abs, len: number | undefined): void {
  if (userIterLenTables.get(val as object) === len) return;
  markUserIterOpaque(val);
  noteHeapWrite(val);
  if (len === undefined) userIterLenTables.delete(val as object);
  else userIterLenTables.set(val as object, len);
}

export function userIterLenOf(val: Abs): number | undefined {
  return userIterLenTables.get(val as object);
}

/** 生成器对象（$gen，Bug 22）元素侧表：obj 形状 + next/return/throw 方法
 *  槽 + @@iterator——yield 元素挂本表，for-of / spread / Array.from /
 *  yield* / 数组解构按序精确展开（迭代路径从新表示取出元素域）。 */
const genIterTables = new WeakMap<object, Abs[]>();
export function registerGenElements(val: Abs, elements: Abs[]): void {
  if (genIterTables.get(val as object) === elements) return;
  noteHeapWrite(val);
  genIterTables.set(val as object, elements);
}

/**
 * A1 步骤 2 骨架（`docs/design/generator-laziness.md` §5.2）：生成器
 * 「延迟体」的**触发点收口**。
 *
 * 当前 `$gen` 仍在**构造期**跑完整个体（eager，步骤 1 的 join 隔离口径），
 * 本表**不注册任何触发器** ⇒ 下列 7 个读出面的 `fireGenTrigger(a)` 全是
 * WeakMap miss 即返回，值域 / 元素面 / conf / 副作用时序**逐字不变**。
 *
 * 它的作用是把步骤 3「首次消费点才跑」所需的触发点**预先收口到本文件**：
 * 所有元素面读出都经这 7 个导出函数，未来只需在 `async.ts` 的
 * `makeGenObject` 登记一次触发器，无需改动 `iterate.ts` / `arr-index.ts` /
 * `builtins/array.ts` / `async.ts` 的消费点。表**不导出到任何 barrel**
 * （`src/index.ts` / `algebra/index.ts` / `exec/index.ts` / `internal.ts`
 * 均不 re-export 本模块）⇒ 不触公共 API 冻结。
 *
 * 已知未覆盖旁路（步骤 3 前必须补齐）：
 * `service/src/emit/dts-generator.ts::iteratorTSType`（直读 shape 数字下标
 * 槽）与 `service/src/emit/internal-slot.ts::isIteratorObjectShape` —— 两者
 * 都在 **service 包**，且 dts 在**导出时**生成、根本没有消费点 ⇒ 不是
 * 「漏接触发点」，而是结构性不可达（见 `docs/design/generator-laziness.md`
 * 的 2026-11-06 实证记录）。core 侧的 `next` / `return` / `throw` 三条
 * 协议方法旁路已于 2026-11-06 补齐（生产侧仍不登记 ⇒ 零语义变化）。
 */
const genTriggerTables = new WeakMap<object, (target: Abs, forDrain?: boolean) => void>();

/** 同一延迟体族的所有别名（$copy / snapshotAbs 派生）——触发任一时全部填充。 */
const genTriggerAliases = new WeakMap<object, Abs[]>();

/** 登记「该跑了」触发器（模块间可用，不进 barrel）。幂等由 fireGenTrigger 保证。 */
export function registerGenTrigger(val: Abs, trigger: (target: Abs, forDrain?: boolean) => void): void {
  if (genTriggerTables.get(val as object) === trigger) return;
  ensureOpaqueIterGuard(val);
  noteHeapWrite(val);
  genTriggerTables.set(val as object, trigger);
  const list = genTriggerAliases.get(trigger as object) ?? [];
  list.push(val);
  genTriggerAliases.set(trigger as object, list);
}

/**
 * 每个 Abs 身份只触发一次；无登记时零开销（WeakMap miss）。
 * 导出供 `runtime/async.ts` 的协议三方法调用（模块内可用，**不进任何
 * barrel** ⇒ 公共 API 冻结不受影响，与 `registerGenTrigger` 同口径）。
 */
export function fireGenTrigger(a: Abs, forDrain = false): void {
  const fn = genTriggerTables.get(a as object);
  if (!fn) return;
  if (isIterForkDiverged(a)) return;
  noteIterTouch(a);
  if (isIterForkDiverged(a)) return;
  noteHeapWrite(a);
  genTriggerTables.delete(a as object);
  fn(a, forDrain);
  // 副本先触发时也要把数据填回原对象（以及同族其它副本）⇒ 消费面
  // 与 dts 元素域在任何别名上都完整；每个别名只合并一次。
  const aliases = genTriggerAliases.get(fn as object) ?? [];
  for (const other of aliases) {
    if (other === a || !genTriggerTables.has(other as object)) continue;
    if (isIterForkDiverged(other)) continue;
    noteIterTouch(other);
    if (isIterForkDiverged(other)) continue;
    noteHeapWrite(other);
    genTriggerTables.delete(other as object);
    fn(other, forDrain);
  }
}

/**
 * A1 步骤 3（2026-11-07）：构造期只登记待跑体 ⇒ 「构造后从不消费」的函数
 * 在求值收口时必须排空一次，否则既有 eager 值面契约（Bug 212 / 族 01
 * 数字下标）与 dts 元素域（service 纯投影、导出期无消费点）都会退化。
 * 已在首个消费点触发过的壳此时是 WeakMap miss，幂等无副作用。
 */
const pendingGenShells: Array<{ val: Abs; store: object }> = [];
export function notePendingGen(val: Abs): void {
  pendingGenShells.push({ val, store: currentEvalStore() });
}
/** 求值入口收口：把所有尚未触发的延迟体跑完（含触发过程中新建的壳）。 */
export function drainPendingGens(): void {
  drainPendingGensMatching(null);
}
/** 只排空指定 EvalStore 中登记的壳（顶层 scope 收口用，避免并发作用域互踩）。 */
export function drainPendingGensForStore(store: object): void {
  drainPendingGensMatching(store);
}
function drainPendingGensMatching(store: object | null): void {
  for (;;) {
    let fired = false;
    for (let i = 0; i < pendingGenShells.length; ) {
      const entry = pendingGenShells[i]!;
      if (store !== null && entry.store !== store) {
        i++;
        continue;
      }
      pendingGenShells.splice(i, 1);
      fireGenTrigger(entry.val, true);
      fired = true;
    }
    if (!fired) return;
  }
}
// 顶层 collector 作用域收口时排空本作用域登记的延迟生成器壳（直接经
// runTranspiled / $call 构造且从不消费、也不走 callTranspiledExportFull 的
// 路径不再把空壳留到下一次求值收口）。嵌套作用域幂等共享 store，不重复开。
registerCollectorScopeCloseHook(() => {
  const store = currentEvalStore();
  const drain = (): void => drainPendingGensForStore(store);
  if (isEvalRuntimeAborted()) withEvalRuntimeAbortSuppressed(drain);
  else drain();
});

/** 生成器消费视图（Bug 54）：迭代消费（spread / for-of / Array.from /
 *  解构 / yield*）从当前位取剩余元素并推进生成器状态——与 next() 同步，
 *  侧表不再从 0 重放已消费元素。drain 返回剩余快照并排空（迭代耗尽
 *  语义）；peek 供数组解构逐项投影按消费位读（不推进）。
 *  exact（R1b）= 剩余列表是**线性收集序列**（非路径敏感拼接）——消费端
 *  重组数组时可越过 TUPLE_LITERAL_CAP 出 exact 元组（仅 Abs 形状面 widened
 *  的对象无此位，退 arr join）。 */
export interface GenIterView {
  drain: () => Abs[];
  peek: (i: number) => Abs | undefined;
  peekAll: () => Abs[];
  exact?: boolean;
  /** 已交付的 yield 数（yield* 委托映射剩余段号用）。 */
  consumed?: () => number;
  /** 每个 yield 点的 try 上下文位（yield* 委托 .throw 的保守分类用）。 */
  yieldCtxs?: readonly number[];
  /** 生成器体延迟效果（fallback GenDeferred / live 段状态快照）。 */
  delegateInfo?: () => GenDeferred | undefined;
}
const genDrainTables = new WeakMap<object, GenIterView>();

export function registerGenDrain(val: Abs, view: GenIterView): void {
  if (genDrainTables.get(val as object) === view) return;
  ensureOpaqueIterGuard(val);
  noteHeapWrite(val);
  genDrainTables.set(val as object, view);
}

/** Capture the arm baseline before invoking a drain/peek closure; returns false
 * when the iterator is (or becomes) opaque/fail-closed. */
function touchDrainable(a: Abs): boolean {
  if (isIterForkDiverged(a)) return false;
  noteIterTouch(a);
  return !isIterForkDiverged(a);
}

export function drainGenElements(a: Abs): Abs[] | undefined {
  fireGenTrigger(a);
  if (!touchDrainable(a)) return undefined;
  const d = genDrainTables.get(a as object);
  return d ? d.drain() : undefined;
}

/** 消费视图整体读取（R1b）：drain 前后皆可读——exact 是构造期静态事实。 */
export function genDrainViewOf(a: Abs): GenIterView | undefined {
  fireGenTrigger(a);
  if (!touchDrainable(a)) return undefined;
  return genDrainTables.get(a as object);
}

/** 生成器对象的消费位视图（无条目 → undefined）：$idx 数字下标按
 *  live 视图读（解构 `const [a] = it` 在部分消费后取当前位元素）。 */
export function peekGenElement(a: Abs, i: number): Abs | undefined {
  fireGenTrigger(a);
  if (!touchDrainable(a)) return undefined;
  const d = genDrainTables.get(a as object);
  return d ? d.peek(i) : undefined;
}

/** 生成器对象消费位判定（$idx 分派） */
export function hasGenView(a: Abs): boolean {
  fireGenTrigger(a);
  if (!touchDrainable(a)) return false;
  return genDrainTables.has(a as object);
}

/** 消费位剩余快照（不推进）——$idx 抽象下标 join 用 */
export function peekAllGenElements(a: Abs): Abs[] {
  fireGenTrigger(a);
  if (!touchDrainable(a)) return [];
  const d = genDrainTables.get(a as object);
  return d ? d.peekAll() : [];
}

/** 生成器体内延迟异常（Bug 34）：$gen eager 体执行捕获的异常载荷
 *  （definite）+ 吞帧保留的 soft may-throw 效果——延迟到消费点重放。
 *  native：体异常属首个触达抛点的 next()（此后 done），g() 构造期不表面。 */
export interface GenDeferred {
  throw: Abs | undefined;
  soft: MayThrowEffect[];
  /** A1 fallback per-yield-segment soft may-throw timeline (seg = yield count). */
  effectTimeline?: MayThrowEffect[][];
  /** A1 explicit throw segment (yield count at throw). */
  throwAt?: number;
}
const genDeferredTables = new WeakMap<object, GenDeferred>();
/**
 * A1 步骤 4 真挂起生成器的消费点效果重放钩子（live 驱动按段号 surface
 * 剩余 may-throw 效果 / 异常）。与 GenDeferred 同口径走 WeakMap 侧表，
 * 不触公开面；副本经 copyMatchIterTables 共享。
 */
const genReplayTables = new WeakMap<object, () => void>();
export function registerGenReplay(val: Abs, replay: () => void): void {
  if (genReplayTables.get(val as object) === replay) return;
  ensureOpaqueIterGuard(val);
  noteHeapWrite(val);
  genReplayTables.set(val as object, replay);
}

export function registerGenDeferred(val: Abs, deferred: GenDeferred): void {
  if (genDeferredTables.get(val as object) === deferred) return;
  ensureOpaqueIterGuard(val);
  noteHeapWrite(val);
  genDeferredTables.set(val as object, deferred);
}

// --- Proxy 对象侧表（Bug 57/71）------------------------------------------
// makeProxyAbs 的 brand "Proxy"（inner = target Abs）只承载靶形态；
// target/handler 引用挂本表——get/has/set 陷阱派发（$get/$set/$in）与
// 无陷阱回退读靶用。独立于 error.ts（leaf 模块，无环）。
//
// Bug 300：proxyTrapOf 的陷阱名联合补 "getOwnPropertyDescriptor"
// （[[GetOwnProperty]]）——此前该陷阱**从不派发**（handler 提供的描述符被
// 无视，描述符面退化成「靶面 | undefined」并定抛）。ownKeys 陷阱不走本表
// （proxyOwnKeysTrapKeys 直读 handler 槽，见 builtins/object/descriptor.ts）。

export interface ProxyParts {
  target: Abs;
  handler: Abs | undefined;
}

const proxyTables = new WeakMap<object, ProxyParts>();

export function registerProxyParts(val: Abs, parts: ProxyParts): void {
  if (proxyTables.get(val as object) === parts) return;
  noteHeapWrite(val);
  proxyTables.set(val as object, parts);
}

export function proxyPartsOf(a: Abs): ProxyParts | undefined {
  return proxyTables.get(a as object);
}

/**
 * Proxy handler 陷阱判定（Bug 71）：GetMethod(handler, trap) 的三值投影。
 * - fn：陷阱可调用（$call 派发，receiver = handler）
 * - dead：有槽但不可调用（原生每次触达抛 TypeError——降级 sound）
 * - opaque：handler 形态不可判（any/open obj…）——结果域按 unknown 近似
 * - absent：无陷阱（回退靶语义）
 */
export type ProxyTrap = { k: "fn"; fn: Abs } | { k: "dead" } | { k: "opaque" } | { k: "absent" };

export function proxyTrapOf(
  handler: Abs | undefined,
  name:
    | "get"
    | "has"
    | "set"
    // Bug 124：对象级强制陷阱（此前只接线 get/has/set 三个命名属性陷阱，
    // deleteProperty/defineProperty/setPrototypeOf/preventExtensions/
    // getPrototypeOf 被无视）；Bug 122 的 construct 同批入表
    | "deleteProperty"
    | "defineProperty"
    | "setPrototypeOf"
    | "preventExtensions"
    | "getPrototypeOf"
    | "construct"
    // Bug 300：[[GetOwnProperty]] 陷阱（getOwnPropertyDescriptor）——此前
    // 陷阱名并集里没有它 ⇒ 陷阱**从不派发**（handler 提供的描述符被无视，
    // 描述符面退化成「靶面 | undefined」并定抛）。
    | "getOwnPropertyDescriptor"
    // Bug 279：[[Call]] 陷阱（apply）——此前陷阱名并集里没有它 ⇒ 代理调用
    // **从不派发** apply 陷阱（陷阱副作用整体丢失）。
    | "apply"
    // Bug 284：[[IsExtensible]] 陷阱（isExtensible）——此前无派发点
    // （Object.isExtensible(proxy) 恒折 true，原生必抛 TypeError）。
    | "isExtensible"
    // Bug 285：[[OwnPropertyKeys]] 陷阱（ownKeys）——for…in 面无视该陷阱
    // （枚举出靶对象的键，而非陷阱返回的键）。
    | "ownKeys",
): ProxyTrap {
  if (!handler) return { k: "opaque" };
  const s = handler.shape;
  if (s.k === "any" || s.k === "unknown" || s.k === "sum") return { k: "opaque" };
  const objShape =
    s.k === "obj"
      ? s
      : s.k === "brand" && s.shape.shape.k === "obj"
        ? s.shape.shape
        : undefined;
  if (!objShape) return { k: "opaque" };
  const slot = getSlot(objShape.slots, name);
  if (!slot) return objShape.open ? { k: "opaque" } : { k: "absent" };
  if (slot.optional) return { k: "opaque" };
  const v = slot.value;
  // undefined 字面量陷阱 ≡ 缺省（原生 GetMethod 只排除 undefined/null）
  if (v.term?.op === "lit" && (v.term.value === undefined || v.term.value === null)) {
    return { k: "absent" };
  }
  if (v.shape.k === "fn") return { k: "fn", fn: v };
  return { k: "dead" };
}

/**
 * $copy 快照迁移（fork/switch 臂重绑）：生成器对象经
 * `$copy(__fkN_it)` 换新身份后，迭代元素 / 延迟异常侧表
 * 必须随副本迁移——否则臂内消费（for-of / spread / yield*）
 * 重放点查不到副本，definite 体异常被静默丢弃（L2 假阴）。
 * 无条目时零开销（WeakMap miss 即返回）。
 */
export function copyMatchIterTables(src: Abs, dst: Abs): void {
  const s = src as object;
  const d = dst as object;
  const any =
    hasIterForkState(src) ||
    hasIterMetaTables(src) ||
    tables.has(s) ||
    tplIterTables.has(s) ||
    userIterTables.has(s) ||
    userIterLenTables.has(s) ||
    genIterTables.has(s) ||
    genDrainTables.has(s) ||
    genDeferredTables.has(s) ||
    genReplayTables.has(s) ||
    genTriggerTables.has(s) ||
    proxyTables.has(s);
  if (any) noteHeapWrite(dst);
  copyIterForkState(src, dst);
  copyIterMetaTables(src, dst);
  if (tables.has(s)) tables.set(d, tables.get(s)!);
  if (tplIterTables.has(s)) tplIterTables.set(d, tplIterTables.get(s)!);
  if (userIterTables.has(s)) userIterTables.set(d, userIterTables.get(s)!);
  if (userIterLenTables.has(s)) userIterLenTables.set(d, userIterLenTables.get(s)!);
  if (genIterTables.has(s)) genIterTables.set(d, genIterTables.get(s)!);
  if (genDrainTables.has(s)) genDrainTables.set(d, genDrainTables.get(s)!);
  if (genDeferredTables.has(s)) {
    genDeferredTables.set(d, cloneDeferred(genDeferredTables.get(s)!));
  }
  if (genReplayTables.has(s)) genReplayTables.set(d, genReplayTables.get(s)!);
  // A1 步骤 2 骨架：待触发的延迟体随副本迁移（触发按身份独立、幂等）。
  if (genTriggerTables.has(s)) {
    const fn = genTriggerTables.get(s)!;
    genTriggerTables.set(d, fn);
    const list = genTriggerAliases.get(fn as object);
    if (list) list.push(dst);
  }
  if (proxyTables.has(s)) proxyTables.set(d, proxyTables.get(s)!);
}

type MatchIterSideState = {
  match?: Abs[];
  tpl?: Abs[];
  userIter?: Abs;
  userIterLen?: number;
  gen?: Abs[];
  genDrain?: GenIterView;
  genDeferred?: GenDeferred;
  genReplay?: () => void;
  trigger?: (target: Abs, forDrain?: boolean) => void;
  proxy?: ProxyParts;
};

function removeTriggerAlias(target: Abs, fn: (target: Abs, forDrain?: boolean) => void): void {
  const list = genTriggerAliases.get(fn as object);
  if (!list) return;
  const i = list.indexOf(target);
  if (i >= 0) list.splice(i, 1);
  if (list.length === 0) genTriggerAliases.delete(fn as object);
}

function addTriggerAlias(target: Abs, fn: (target: Abs, forDrain?: boolean) => void): void {
  let list = genTriggerAliases.get(fn as object);
  if (!list) {
    list = [];
    genTriggerAliases.set(fn as object, list);
  }
  if (!list.includes(target)) list.push(target);
}

function absentArrayEq(a: Abs[] | undefined, b: Abs[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function effectEqual(a: MayThrowEffect, b: MayThrowEffect): boolean {
  if (a === b) return true;
  return (
    a.kind === b.kind &&
    a.cause === b.cause &&
    a.recv === b.recv &&
    a.name === b.name &&
    a.asyncBody === b.asyncBody &&
    a.line === b.line &&
    a.column === b.column
  );
}

function effectsEqual(a: MayThrowEffect[], b: MayThrowEffect[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!effectEqual(a[i]!, b[i]!)) return false;
  return true;
}

function cloneDeferred(d: GenDeferred): GenDeferred {
  const out: GenDeferred = { throw: d.throw, soft: d.soft.slice() };
  if (d.effectTimeline !== undefined) {
    out.effectTimeline = d.effectTimeline.map((list) => list.slice());
  }
  if (d.throwAt !== undefined) out.throwAt = d.throwAt;
  return out;
}

function deferredEqual(a: GenDeferred | undefined, b: GenDeferred | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.throw !== b.throw || a.throwAt !== b.throwAt) return false;
  if (!effectsEqual(a.soft, b.soft)) return false;
  const at = a.effectTimeline;
  const bt = b.effectTimeline;
  if (at === bt) return true;
  if (!at || !bt || at.length !== bt.length) return false;
  for (let i = 0; i < at.length; i++) {
    if (!effectsEqual(at[i]!, bt[i]!)) return false;
  }
  return true;
}

function deferredThrowEffect(a: Abs): MayThrowEffect {
  if (a.shape.k === "brand") {
    return { kind: a.shape.name, cause: "fork-diverged generator deferred throw" };
  }
  if (a.shape.k === "sum") {
    const names = a.shape.members.map((m) => (m.shape.k === "brand" ? m.shape.name : "Error"));
    return {
      kind: [...new Set(names)].sort().join("|") || "Error",
      cause: "fork-diverged generator deferred throw",
    };
  }
  return { kind: "Error", cause: "fork-diverged generator deferred throw" };
}

function mergeDeferredStates(defs: Array<GenDeferred | undefined>): GenDeferred | undefined {
  const present = defs.filter((d): d is GenDeferred => d !== undefined);
  if (present.length === 0) return undefined;
  if (
    present.length === defs.length &&
    present.every((d) => deferredEqual(d, present[0]))
  ) {
    return cloneDeferred(present[0]!);
  }
  const soft: MayThrowEffect[] = [];
  const addEffect = (e: MayThrowEffect): void => {
    if (!soft.some((x) => effectEqual(x, e))) soft.push(e);
  };
  const allTimeline = present.every((d) => d.effectTimeline !== undefined);
  let effectTimeline: MayThrowEffect[][] | undefined;
  if (allTimeline) {
    const maxLen = Math.max(...present.map((d) => d.effectTimeline!.length));
    effectTimeline = [];
    for (let i = 0; i < maxLen; i++) {
      const seg: MayThrowEffect[] = [];
      for (const d of present) {
        const list = d.effectTimeline![i];
        if (!list) continue;
        for (const e of list) if (!seg.some((x) => effectEqual(x, e))) seg.push(e);
      }
      effectTimeline.push(seg);
    }
    for (const d of present) for (const e of d.soft) addEffect(e);
  } else {
    for (const d of present) {
      for (const e of d.soft) addEffect(e);
      if (d.effectTimeline) {
        for (const list of d.effectTimeline) for (const e of list) addEffect(e);
      }
    }
  }
  let throwAbs: Abs | undefined;
  let throwAt: number | undefined;
  if (defs.every((d) => d !== undefined) && present.every((d) => d.throw !== undefined)) {
    throwAbs = present.every((d) => d.throw === present[0]!.throw)
      ? present[0]!.throw
      : present.map((d) => d.throw!).reduce((a, b) => joinAbs(a, b));
    if (present.every((d) => d.throwAt === present[0]!.throwAt)) {
      throwAt = present[0]!.throwAt;
    }
  } else {
    // At least one arm does not throw after the merge point: record may-throw
    // instead of a definite throw (fail closed).
    for (const t of present) if (t.throw !== undefined) addEffect(deferredThrowEffect(t.throw));
  }
  const out: GenDeferred = { throw: throwAbs, soft };
  if (effectTimeline !== undefined) out.effectTimeline = effectTimeline;
  if (throwAt !== undefined) out.throwAt = throwAt;
  return out;
}

function matchIterSideEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === HEAP_SIDE_ABSENT || b === HEAP_SIDE_ABSENT || !a || !b) return false;
  const x = a as MatchIterSideState;
  const y = b as MatchIterSideState;
  return (
    absentArrayEq(x.match, y.match) &&
    absentArrayEq(x.tpl, y.tpl) &&
    absentArrayEq(x.gen, y.gen) &&
    x.userIter === y.userIter &&
    x.userIterLen === y.userIterLen &&
    x.genDrain === y.genDrain &&
    deferredEqual(x.genDeferred, y.genDeferred) &&
    x.genReplay === y.genReplay &&
    x.trigger === y.trigger &&
    x.proxy === y.proxy
  );
}

registerHeapSideCodec({
  name: "match-iter",
  capture(target) {
    const s = target as object;
    const state: MatchIterSideState = {};
    let any = false;
    const match = tables.get(s);
    if (match) { state.match = match.slice(); any = true; }
    const tpl = tplIterTables.get(s);
    if (tpl) { state.tpl = tpl.slice(); any = true; }
    const userIter = userIterTables.get(s);
    if (userIter) { state.userIter = userIter; any = true; }
    const userIterLen = userIterLenTables.get(s);
    if (userIterLen !== undefined) { state.userIterLen = userIterLen; any = true; }
    const gen = genIterTables.get(s);
    if (gen) { state.gen = gen.slice(); any = true; }
    const genDrain = genDrainTables.get(s);
    if (genDrain) { state.genDrain = genDrain; any = true; }
    const genDeferred = genDeferredTables.get(s);
    if (genDeferred) { state.genDeferred = cloneDeferred(genDeferred); any = true; }
    const genReplay = genReplayTables.get(s);
    if (genReplay) { state.genReplay = genReplay; any = true; }
    const trigger = genTriggerTables.get(s);
    if (trigger) { state.trigger = trigger; any = true; }
    const proxy = proxyTables.get(s);
    if (proxy) { state.proxy = proxy; any = true; }
    return any ? state : HEAP_SIDE_ABSENT;
  },
  restore(target, raw) {
    const s = target as object;
    const prevTrigger = genTriggerTables.get(s);
    if (prevTrigger !== undefined) {
      genTriggerTables.delete(s);
      removeTriggerAlias(target, prevTrigger);
    }
    tables.delete(s);
    tplIterTables.delete(s);
    userIterTables.delete(s);
    userIterLenTables.delete(s);
    genIterTables.delete(s);
    genDrainTables.delete(s);
    genDeferredTables.delete(s);
    genReplayTables.delete(s);
    proxyTables.delete(s);
    if (raw === HEAP_SIDE_ABSENT || raw === undefined) return;
    const st = raw as MatchIterSideState;
    if (st.match) tables.set(s, st.match.slice());
    if (st.tpl) tplIterTables.set(s, st.tpl.slice());
    if (st.userIter) userIterTables.set(s, st.userIter);
    if (st.userIterLen !== undefined) userIterLenTables.set(s, st.userIterLen);
    if (st.gen) genIterTables.set(s, st.gen.slice());
    if (st.genDrain) genDrainTables.set(s, st.genDrain);
    if (st.genDeferred) genDeferredTables.set(s, cloneDeferred(st.genDeferred));
    if (st.genReplay) genReplayTables.set(s, st.genReplay);
    if (st.trigger) {
      genTriggerTables.set(s, st.trigger);
      addTriggerAlias(target, st.trigger);
    }
    if (st.proxy) proxyTables.set(s, st.proxy);
  },
  equal: matchIterSideEqual,
  merge(states, baseline) {
    const first = states[0] ?? HEAP_SIDE_ABSENT;
    if (states.every((s) => matchIterSideEqual(s, first))) return first;
    const arms = states.map((s) =>
      s === HEAP_SIDE_ABSENT || s === undefined ? ({} as MatchIterSideState) : (s as MatchIterSideState),
    );
    const base =
      baseline !== HEAP_SIDE_ABSENT && baseline !== undefined
        ? (baseline as MatchIterSideState)
        : undefined;
    // Preserve the conservative baseline for closure-backed/static tables;
    // genDeferred is data and can be merged structurally (effectTimeline /
    // throwAt included) so deferred throws/effects are not silently lost.
    const out: MatchIterSideState = {};
    if (base) {
      if (base.match) out.match = base.match.slice();
      if (base.tpl) out.tpl = base.tpl.slice();
      if (base.userIter) out.userIter = base.userIter;
      if (base.userIterLen !== undefined) out.userIterLen = base.userIterLen;
      if (base.gen) out.gen = base.gen.slice();
      if (base.genDrain) out.genDrain = base.genDrain;
      if (base.genDeferred) out.genDeferred = cloneDeferred(base.genDeferred);
      if (base.genReplay) out.genReplay = base.genReplay;
      if (base.trigger) out.trigger = base.trigger;
      if (base.proxy) out.proxy = base.proxy;
    }
    if (arms.some((a) => a.genDeferred !== undefined)) {
      const merged = mergeDeferredStates(arms.map((a) => a.genDeferred));
      if (merged !== undefined) out.genDeferred = merged;
      else delete out.genDeferred;
    }
    return Object.keys(out).length > 0 ? out : HEAP_SIDE_ABSENT;
  },
});

function recordDeferredConservative(d: GenDeferred): void {
  for (const e of d.soft) recordMayThrow(e);
  if (d.effectTimeline) {
    for (const list of d.effectTimeline) {
      for (const e of list) recordMayThrow(e);
    }
  }
  if (d.throw !== undefined) recordMayThrow(deferredThrowEffect(d.throw));
}

/** Diverged fork arms can only reach a closure-backed replay through an
 * untracked shared state; fail closed (may-throw over-approximation instead of
 * a definite throw/mutation leak). */
function recordDivergedReplay(a: Abs): void {
  const d = genDeferredTables.get(a as object);
  if (d) {
    recordDeferredConservative(d);
    return;
  }
  if (genReplayTables.has(a as object)) {
    recordMayThrow({
      kind: "Error",
      cause: "fork-diverged generator replay may throw or surface deferred effects",
    });
  }
}

/** 消费点重放（Bug 34）：迭代路径（for-of / spread / yield* / 解构 /
 *  Array.from）触达即——soft 效果重记进当前帧（gate 面：`yield* x`
 *  （x:any）体内 may-throw 不再被丢弃式帧吞掉），definite 载荷抛
 *  NudoThrow（迭代截断点）。仅构造不消费不重放（Bug 58 口径保持）。 */
export function replayGenDeferred(a: Abs): void {
  fireGenTrigger(a);
  if (isIterForkDiverged(a)) {
    recordDivergedReplay(a);
    return;
  }
  const liveReplay = genReplayTables.get(a as object);
  if (liveReplay) {
    noteIterTouch(a);
    if (isIterForkDiverged(a)) {
      recordDivergedReplay(a);
      return;
    }
    liveReplay();
  }
  const d = genDeferredTables.get(a as object);
  if (!d) return;
  for (const e of d.soft) recordMayThrow(e);
  if (d.throw !== undefined) throw new NudoThrow(d.throw);
}

export function matchIterElements(a: Abs): Abs[] | undefined {
  fireGenTrigger(a);
  // Fork-diverged iterators have unknown length and must behave like the
  // unknown-length abstract sequence face: a falsy `null` (not `undefined`)
  // makes length probes skip exact expansion while `matchIterElements(a) !==
  // undefined` in userIteratorFn prevents driving the protocol as a user
  // iterable (which would mutate cursor state during pure element probes).
  if (isIterForkDiverged(a)) return null as unknown as undefined;
  if (a.shape.k === "obj" && a.shape.slots["@@iterator"]) {
    const ge = genIterTables.get(a as object);
    if (ge) return ge;
    const els = tplIterTables.get(a as object);
    if (els) return els;
  }
  if (a.shape.k !== "brand" || a.shape.name !== "RegExpMatchIterator") {
    return undefined;
  }
  return tables.get(a as object);
}

/**
 * 函数求值作用域的退出栈（loop/throw 早期退出收集）+ try 标记栈 + soft
 * may-throw 帧标记 + NudoReturn 早退信号（#9 state.ts 拆分）。
 *
 * 当前实现为同步作用域栈：所有求值步骤均为同步调用，异步生成器的微任务步骤
 * 各自显式包 `loopExitsAls.run`。旧 AsyncLocalStorage 每个函数边界都创建
 * AsyncContextFrame（semver 冷分析 4%+ CPU），已由同步帧替换（等价性见下方
 * 实现注释）。
 */
import type { Abs } from "../abs.ts";
import {
  $tryDigestSoft,
  $tryMarkSoft,
  $tryReleaseSoft,
  orphanMayThrowEffects,
  popMayThrowFrame,
} from "../diagnostics/may-throw.ts";
import type { MayThrowEffect } from "../diagnostics/may-throw.ts";
import { absKey } from "../key/abs-key.ts";

// 退出栈（同步作用域栈）+ $try*
//
// 四个命名域共享**一条**当前作用域帧（一层对象保存四个字段，`ExitAls.run`
// 只覆盖本域并保留其余字段）。旧的 AsyncLocalStorage 实现让每个被抽象调用
// 的函数边界都建一层 AsyncContextFrame（node:async_hooks），semver 冷分析
// 实测 AsyncContextFrame+getStore 合计 ~4.2% CPU；但求值本身完全同步：
// runWithLoopExits / ExitAls.run 的 body 在返回前消费完所有变更，异步
// generator 的每个微任务步骤在 stepAsyncGen 里显式包自己的
// loopExitsAls.run，queuePromiseMicro 只是同步队列并在本入口上下文内排干。
// 因此同步作用域栈与 ALS 语义等价，且零 AsyncContextFrame 分配。
type ExitScope = {
  loopExits?: Abs[];
  throwExits?: Abs[];
  tryMarks?: number[];
  softFrameActive?: boolean[];
};

let currentExitScope: ExitScope | undefined;

export class ExitAls<T> {
  private readonly field: keyof ExitScope;
  constructor(field: keyof ExitScope) {
    this.field = field;
  }
  getStore(): T | undefined {
    return currentExitScope?.[this.field] as T | undefined;
  }
  run<R>(store: T, fn: () => R): R {
    const cur = currentExitScope;
    if (cur === undefined) {
      currentExitScope = { [this.field]: store } as ExitScope;
      try {
        return fn();
      } finally {
        currentExitScope = undefined;
      }
    }
    // 与旧 ALS `.run` 逐域覆盖一致：保存当前帧该字段、临时替换、同步还原；
    // 其余字段仍引用外层数组（原地 push/pop 语义保持不变）。
    const prev = cur[this.field] as T | undefined;
    (cur as Record<keyof ExitScope, unknown>)[this.field] = store;
    try {
      return fn();
    } finally {
      if (prev === undefined) {
        delete cur[this.field];
      } else {
        (cur as Record<keyof ExitScope, unknown>)[this.field] = prev;
      }
    }
  }
}

export const loopExitsAls = new ExitAls<Abs[]>("loopExits");
export const throwExitsAls = new ExitAls<Abs[]>("throwExits");
export const tryMarksAls = new ExitAls<number[]>("tryMarks");
/** 每个 try 是否仍有未消化的 soft may-throw 帧（digest/release 幂等） */
export const softFrameActiveAls = new ExitAls<boolean[]>("softFrameActive");

export type LoopExitScope = ExitScope;

/** 进入新的函数求值作用域，返回旧作用域（调用方 try/finally leave）。 */
export function enterLoopExitScope(): LoopExitScope | undefined {
  const prev = currentExitScope;
  currentExitScope = {
    loopExits: [],
    throwExits: [],
    tryMarks: [],
    softFrameActive: [],
  };
  return prev;
}

export function leaveLoopExitScope(prev: LoopExitScope | undefined): void {
  currentExitScope = prev;
}

/** 函数求值作用域：收集抽象分支上的 early-return / throw 值；try 标记栈同边界 */
export function runWithLoopExits<T>(body: () => T): T {
  const prev = enterLoopExitScope();
  try {
    return body();
  } finally {
    leaveLoopExitScope(prev);
  }
}

export function takeLoopExits(): Abs[] {
  return loopExitsAls.getStore() ?? [];
}

export function takeThrowExits(): Abs[] {
  return throwExitsAls.getStore() ?? [];
}

export function pushLoopExit(v: Abs): void {
  loopExitsAls.getStore()?.push(v);
}

/** 抛出载荷的结构键缓存：同一 Abs 对象只算一次（WeakMap，随对象回收）。 */
const throwExitKeyCache = new WeakMap<Abs, string>();
function throwExitKeyOf(v: Abs): string {
  let k = throwExitKeyCache.get(v);
  if (k === undefined) {
    k = absKey(v);
    throwExitKeyCache.set(v, k);
  }
  return k;
}

/**
 * throw 出口是「这个作用域可能抛出的值的**集合**」——同一载荷在合并时本来就去重
 * （makeSum 按结构键）。逐轮循环里对同一 nullish 联合成员的写 / 调用每轮都推一个
 * TypeError（`@changesets/cli` 的 `git-tag.mjs` 冷分析 35 s：延展到 1024 轮 ⇒
 * 数千个相同载荷，函数边界 `joinThrowExits` 逐个 pairwise `joinAbs`，80% 在去重键
 * 计算）⇒ 入栈前在**当前 try 窗口**内判重。
 *
 * 只看当前最内层 try 的窗口（下标 ≥ mark）：窗口之前的条目属于外层 try / 函数
 * 边界，后面的 `try` 必须能在自己的窗口里看到这个抛（`$tryTakeSince(mark)` 按
 * 下标取），跨窗口判重会让它漏掉 catch 路径。
 */
export function pushThrowExit(v: Abs): void {
  const store = throwExitsAls.getStore();
  if (!store) return;
  const mark = $tryCurrentMark();
  if (store.length > mark) {
    let kv: string | undefined;
    for (let i = mark; i < store.length; i++) {
      const e = store[i]!;
      if (e === v) return;
      kv ??= throwExitKeyOf(v);
      if (throwExitKeyOf(e) === kv) return;
    }
  }
  store.push(v);
}

/** transpile 生成代码用：`$pushLoopExit` */
export function $pushLoopExit(v: Abs): void {
  pushLoopExit(v);
}

/** try 块开始：压栈 hard/soft 标记 */
export function $tryMark(): number {
  $tryMarkSoft();
  softFrameActiveAls.getStore()?.push(true);
  const store = throwExitsAls.getStore();
  const m = store?.length ?? 0;
  tryMarksAls.getStore()?.push(m);
  return m;
}

/** 当前最内层 try 的 mark（return 时 drain 用；嵌套调用不串栈） */
export function $tryCurrentMark(): number {
  const stack = tryMarksAls.getStore();
  return stack && stack.length > 0 ? stack[stack.length - 1]! : 0;
}

export function $tryPopMark(): void {
  tryMarksAls.getStore()?.pop();
  const soft = softFrameActiveAls.getStore();
  if (soft && soft.length > 0) {
    if (soft[soft.length - 1]) $tryReleaseSoftOut();
    soft.pop();
  }
}

/** 取出 mark 之后新记录的 throw（try 吸收 / catch 合并） */
export function $tryTakeSince(mark: number): Abs[] {
  const store = throwExitsAls.getStore();
  if (!store) return [];
  return store.splice(Math.min(mark, store.length));
}

/** 窥视 mark 之后新记录的 throw（不摘除——pure memo 捕获用） */
export function peekThrowExitsSince(mark: number): Abs[] {
  const store = throwExitsAls.getStore();
  if (!store) return [];
  return store.slice(Math.min(mark, store.length));
}

/** 当前 throwExits 帧长度（pure memo 捕获的 mark 基线） */
export function throwExitsMark(): number {
  return throwExitsAls.getStore()?.length ?? 0;
}

/** catch 入口消化 try 内 soft may-throw（幂等；design §3.3） */
export function $tryDigestSoftCatch(): void {
  const soft = softFrameActiveAls.getStore();
  if (!soft || soft.length === 0 || !soft[soft.length - 1]) return;
  $tryDigestSoft();
  soft[soft.length - 1] = false;
}

/**
 * 正常完成路径 + catch 可能 rethrow：soft 效果不得消化——假想 soft throw
 * 经 catch rethrow 逃逸（try { u.name } catch (e) { throw e; } 的 L2）。
 * 摘帧上浮（collector / 外层 try 帧可再消化），并清 soft 标记防二次释放。
 */
export function $tryReleaseSoftCatch(): void {
  const soft = softFrameActiveAls.getStore();
  if (!soft || soft.length === 0 || !soft[soft.length - 1]) return;
  $tryReleaseSoft();
  soft[soft.length - 1] = false;
}

/**
 * catch 入口摘下 soft 效果（不消化）。catch 正常落出口再 discard；
 * catch rethrow 时 orphan 上浮（外层 try 可再消化）。
 */
export function $tryDetachSoftCatch(): MayThrowEffect[] {
  const soft = softFrameActiveAls.getStore();
  if (!soft || soft.length === 0 || !soft[soft.length - 1]) return [];
  const effects = popMayThrowFrame(false);
  soft[soft.length - 1] = false;
  return effects;
}

/** catch 无 rethrow 落出口：丢弃已摘下的 soft（design：catch 消化） */
export function $tryDiscardSoft(_effects: MayThrowEffect[]): void {
  /* digest */
}

/** catch rethrow：摘下的 soft 上浮（嵌套 try 归外层帧） */
export function $tryOrphanSoft(effects: MayThrowEffect[]): void {
  orphanMayThrowEffects(effects);
}

/** 无 handler / 出口：上浮未消化 soft may-throw（幂等） */
export function $tryReleaseSoftOut(): void {
  const soft = softFrameActiveAls.getStore();
  if (!soft || soft.length === 0 || !soft[soft.length - 1]) return;
  $tryReleaseSoft();
  soft[soft.length - 1] = false;
}

// 循环信号（NudoReturn / NudoLoopSignal）
// --- early return from loop bodies (C2.1) ---

/**
 * 求值引擎「函数提前 return」信号（区别于 throw）。
 *
 * 不 `extends Error`：V8 对每个 Error 子类构造捕获栈，实测 `$fork` 循环里
 * `new NudoReturn` 可占半分析 3–5% CPU（semver 20 文件）。这里只建普通对象并
 * 把原型链接到藏着 Error.prototype（`instanceof Error` 仍为 true），需要时
 * `name`/`message` 走原型；信号仅内部 throw/catch，不依赖 stack。
 */
export class NudoReturn {
  readonly absValue: Abs;
  constructor(absValue: Abs) {
    this.absValue = absValue;
  }
}
/** 保持原 `extends Error` 的公开类型面（运行时不捕获栈，原型链仍接 Error.prototype）。 */
export interface NudoReturn extends Error {}
Object.setPrototypeOf(NudoReturn.prototype, Error.prototype);
(NudoReturn.prototype as { name?: string }).name = "NudoReturn";
(NudoReturn.prototype as { message?: string }).message = "nudo:return";

export function isNudoReturn(e: unknown): e is NudoReturn {
  return e instanceof NudoReturn;
}

/** transpile `return x` inside for/while → `$loopReturn(x)` */
export function $loopReturn(v: Abs): never {
  throw new NudoReturn(v);
}

/**
 * transpile 函数体边界吸收器：`try { body } catch (e) { return $catchReturn(e); }`
 * —— 函数体内 $loopReturn 早退（循环 / if 臂）在函数自身边界收成返回值，
 * 转译模块对裸宿主调用（e2e 真实 .mjs 导入 / 模块顶层互调）自包含；
 * 其余异常（NudoThrow / 原生错误）原样 rethrow。仅在发射体含 $loopReturn
 * 时由 transpile 侧包裹。
 */
export function $catchReturn(e: unknown): Abs {
  if (isNudoReturn(e)) return e.absValue;
  throw e;
}

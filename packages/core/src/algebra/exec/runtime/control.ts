/**
 * 控制流：loop/try 退出栈、$fork/$for/$whileSeq、$throw。
 */
import "node:async_hooks";
import {
  createScopedSlot,
  registerCollectorScopeParticipant,
} from "../../collector-scope.ts";
import { bumpEvalForkBudget, noteLoopTruncation } from "../../call-budget.ts";
import { currentEvalStore } from "../../state/eval-store.ts";
import { activeEvalRuntimeBudgetCount, isEvalRuntimeAbort } from "../../state/eval-runtime-budget.ts";
import {
  enterEvalRuntimeEvaluation,
  exitEvalRuntimeEvaluation,
  runtimeStepBoundary,
} from "../../state/eval-runtime-guard.ts";
import type { Abs } from "../../abs.ts";
import { abs, confJoin, litValue, never, unknown } from "../../abs.ts";
import "../../term.ts";
import type { Phi } from "../../pred.ts";
import { pTrue, and, predEquals } from "../../pred.ts";
import {
  beginCollectionFork,
  endCollectionFork,
  popCollectionArm,
  pushCollectionArm,
  unknownKeyMapWriteCount,
} from "../../collections.ts";
import { joinAbs, objOf } from "../../objects.ts";
import { NudoThrow, isNudoThrow, undef, asAbsVal, litTruth, isDefinitelyTrue, isDefinitelyFalse, currentExecPhi, swapExecPhi, withExecPhi, isNudoReturn, isNudoBreak, isNudoContinue, confPartial, confPartialPacked, NudoReturn, NudoLoopSignal, swapAbstractForkArm, withAbstractForkArm, loopExitsAls, pushThrowExit, throwExitsAls, throwExitsMark } from "../../state/runtime-state.ts";
import { $arr } from "./containers/arr-make.ts";
import { $copy } from "./containers/obj.ts";
import {
  beginHeapFork,
  endHeapFork,
  heapArmHasSharedWrites,
  popHeapArm,
  pushHeapArm,
} from "./heap-transaction.ts";
import {
  beginIterFork,
  endIterFork,
  popIterArm,
  pushIterArm,
  markIterArmTerminated,
} from "../../state/iter-transaction.ts";
import {
  notePromiseExecutorFork,
  enterPromiseForkArm,
  leavePromiseForkArm,
  notePromiseExecutorHang,
  promiseExecutorActive,
  notePromiseForkExit,
  currentPromiseSettleArm,
} from "../../builtins.ts";
import { falseConstraint } from "../../arithmetic.ts";
import { leqAbs } from "../../leq.ts";
import {
  drainLoopLeaves,
  recordAbstractLoopLeaf,
  runWithLoopFrame,
} from "./loop-leaf.ts";

// 退出栈（ALS）+ $try*
/**
 * if：两侧都探索（抽象条件），具体条件短路。
 * 循环/函数体内 early-return：抽象分支把 NudoReturn 记入 loop-exit
 * 侧信道并让另一侧继续，避免只保留「先跑完的那一侧」而低估结果域。
 * throw 同理：记录 throw-exit，兄弟臂继续探索（P0-4）。
 */

// fork / for
export type ForkArm =
  | { kind: "val"; v: Abs }
  | { kind: "ret"; v: Abs }
  | { kind: "throw"; v: Abs }
  /** 抽象臂以 break / continue 退出（§2.4 方案 B）：臂端状态已进
   *  loop-leaf 侧信道，兄弟臂照跑；本臂不产生语句位值。 */
  | { kind: "loop" };

/** 生成器 yield 收集器：els = yield 值序列；ctxs = 每 yield 点 try 上下文位
 *  （Bug 52：$yield/$yieldStar 第二实参，transpile 静态标注——.return()/
 *  .throw() 挂起点语义用）。els/ctxs 恒等长（同一 push 点成对压入）。 */
export interface GenYieldCollector {
  els: Abs[];
  ctxs: number[];
  /**
   * ABS-13 A：每个 yield 点的**活动 finalizer thunk**（外→内；转译器只在
   * finalizer 可安全重放时发射）。消费端 abruptly terminates 时按内→外执行，
   * 用挂起点快照的绑定重放 `finally` 的副作用。
   */
  finals: Array<readonly (() => void)[]>;
  /**
   * Per-yield catch-write name sets (outermost→innermost active catches):
   * `.throw()` into catch widens these bindings to unknown when the catch
   * body cannot be replayed.
   */
  catchWrites: Array<readonly string[]>;
  /**
   * Per-yield active catch replay chain (outermost→innermost), each entry
   * `[fn, finalCount]` (runtime fallback `.throw()`). `fn === undefined` marks
   * an unreplayable catch; the runtime stays conservative when it is active.
   */
  catchReplays: Array<readonly (readonly [((err: Abs) => void) | undefined, number])[] | undefined>;
  /** Per-yield flag: delegate `yield*` sits in a provably terminal tail. */
  starTailSafe: boolean[];
  /** Per-yield flag: delegate `yield*` has a pure/constant continuation. */
  starResumeSafe: boolean[];
  /** True when collecting an async generator body (async `yield*` hint). */
  asyncMode?: boolean;
}

/** 生成器 yield 收集：抽象分支时标记路径敏感，禁止 exact 元组出货。
 *  作用域化（runWithCollectorScope 内各分析互不串台；无作用域 = 模块级
 *  fallback 单变量，行为同今日）：yieldStack 的 push/pop、marker 计数与
 *  override 的 save/restore 均在单次生成器求值（同步）内配对完成，跨分析
 *  串台只可能经 await 窗口交错——各开各的 store 后自然隔离。 */
const yieldStackSlot = createScopedSlot<GenYieldCollector[]>(() => []);
/** 跨作用域活跃 yield 收集器计数：行为与 promiseExecActiveDepth 同（同步
 *  生成器体收集期 push/pop 配对，interleaved scopes 计数恒 >0 若有活跃）——
 *  withIsolatedYields 在无生成器收集时跳过 slot.get（$fork 热路径常态）。 */
let yieldCollectorDepth = 0;
export function pushYieldCollector(ys: GenYieldCollector): void {
  yieldStackSlot.get().push(ys);
  yieldCollectorDepth++;
}
export function popYieldCollector(): void {
  yieldStackSlot.get().pop();
  if (yieldCollectorDepth > 0) yieldCollectorDepth--;
}
export function yieldCollectorsActive(): boolean {
  return yieldCollectorDepth > 0;
}
const genPathSensitiveSlot = createScopedSlot<number>(() => 0);
const genJoinOverrideSlot = createScopedSlot<Abs | null>(() => null);
registerCollectorScopeParticipant((body) => yieldStackSlot.runScoped(body));
registerCollectorScopeParticipant((body) => genPathSensitiveSlot.runScoped(body));
registerCollectorScopeParticipant((body) => genJoinOverrideSlot.runScoped(body));

/** 当前 yield 收集栈（async.ts 生成器帧 push/pop/读顶） */
export function currentYieldStack(): GenYieldCollector[] {
  return yieldStackSlot.get();
}
export function getGenJoinOverride(): Abs | null {
  return genJoinOverrideSlot.get();
}
export function setGenJoinOverride(v: Abs | null): void { genJoinOverrideSlot.set(v); }
export function getGenPathSensitive(): number {
  return genPathSensitiveSlot.get();
}
export function bumpGenPathSensitive(): void {
  genPathSensitiveSlot.set(genPathSensitiveSlot.get() + 1);
}

export function withIsolatedYields<T>(fn: () => T): { v: T; ys: GenYieldCollector | null } {
  // 无生成器收集器：不换槽、不建 armYs（fork 热路径常态）
  if (yieldCollectorDepth === 0) return { v: fn(), ys: null };
  const yieldStack = yieldStackSlot.get();
  const top = yieldStack[yieldStack.length - 1];
  if (!top) return { v: fn(), ys: null };
  const armYs: GenYieldCollector = {
    els: [],
    ctxs: [],
    finals: [],
    catchWrites: [],
    catchReplays: [],
    starTailSafe: [],
    starResumeSafe: [],
    asyncMode: top.asyncMode,
  };
  yieldStack[yieldStack.length - 1] = armYs;
  try {
    return { v: fn(), ys: armYs };
  } finally {
    yieldStack[yieldStack.length - 1] = top;
  }
}

export function mergeArmYields(armYsList: Array<GenYieldCollector | null>): void {
  const yieldStack = yieldStackSlot.get();
  const top = yieldStack[yieldStack.length - 1];
  if (!top || armYsList.length === 0) return;
  const concrete = armYsList.filter((x): x is GenYieldCollector => x !== null);
  if (concrete.length === 0) return;
  if (concrete.length === 1) {
    top.els.push(...concrete[0]!.els);
    top.ctxs.push(...concrete[0]!.ctxs);
    top.finals.push(...concrete[0]!.finals);
    top.catchWrites.push(...concrete[0]!.catchWrites);
    top.catchReplays.push(...concrete[0]!.catchReplays);
    top.starTailSafe.push(...concrete[0]!.starTailSafe);
    top.starResumeSafe.push(...concrete[0]!.starResumeSafe);
    return;
  }
  // 多臂：join 各臂 yield 序列，并标记路径敏感
  let joined: Abs | null = null;
  for (const ys of concrete) {
    joined = joined ? joinAbs(joined, $arr(ys.els)) : $arr(ys.els);
  }
  genPathSensitiveSlot.set(genPathSensitiveSlot.get() + 1);
  if (joined) genJoinOverrideSlot.set(joined);
  // 父收集器仍并入全部臂元素（过近似），conf 由 genJoinOverride/path 敏感性压低
  for (const ys of concrete) {
    top.els.push(...ys.els);
    top.ctxs.push(...ys.ctxs);
    top.finals.push(...ys.finals);
    top.catchWrites.push(...ys.catchWrites);
    top.catchReplays.push(...ys.catchReplays);
    top.starTailSafe.push(...ys.starTailSafe);
    top.starResumeSafe.push(...ys.starResumeSafe);
  }
}

export function runForkArm(arm: () => Abs): ForkArm {
  // N1：fork 臂 = 替代路径——promise executor 内各臂的 settle（resolve/
  // reject）按臂路径 token 判定 first-wins（兄弟臂 settle 均活，见
  // evalPromiseCtor）；executor 外零开销（enter 内部门闩）。
  enterPromiseForkArm();
  try {
    return { kind: "val", v: asAbsVal(arm()) };
  } catch (e) {
    if (isNudoReturn(e)) {
      // N5：return 截断延续（join 后 trailing settle 不在此路径）——打点
      notePromiseForkExit(currentPromiseSettleArm());
      return { kind: "ret", v: e.absValue };
    }
    if (isNudoThrow(e)) {
      // N5：throw 同款截断（延续是 catch/函数边界，非 join 后主路径）
      notePromiseForkExit(currentPromiseSettleArm());
      pushThrowExit(e.absValue);
      return { kind: "throw", v: e.absValue };
    }
    // §2.4 方案 B（兄弟臂延续）：抽象臂里的 break / continue 不是本 fork 的
    // 异常——把「kind / 标签 / 臂退出瞬间的循环携带态」记进循环侧信道并让
    // 兄弟臂照跑（信号不再冒泡）。循环捕获点随后把 break 臂并入出口 join、
    // continue 臂并入下一轮迭代头。无循环帧（标签块等非循环目标）⇒ 原样冒泡。
    if (e instanceof NudoLoopSignal && e.abstract && recordAbstractLoopLeaf(e)) {
      // 本臂延续被截断（体剩余语句在该路径不执行）——同 return 口径打点
      notePromiseForkExit(currentPromiseSettleArm());
      return { kind: "loop" };
    }
    throw e;
  } finally {
    leavePromiseForkArm();
  }
}

/**
 * Before popHeapArm restores shared targets, deep-copy escaped arm values
 * (return/throw/val result + newly appended throwExits) with a shared memo so
 * they retain this arm's state and don't alias the rolled-back baseline.
 */
function copyEscapedForkArm(arm: ForkArm, throwMark: number): ForkArm {
  if (!heapArmHasSharedWrites()) return arm;
  const memo = new WeakMap<object, Abs>();
  const copyAbs = (a: Abs): Abs => $copy(a, memo);
  const store = throwExitsAls.getStore();
  if (store) {
    const start = Math.min(throwMark, store.length);
    for (let i = start; i < store.length; i++) {
      store[i] = copyAbs(store[i]!);
    }
  }
  if (arm.kind === "loop") return arm;
  return { ...arm, v: copyAbs(arm.v) };
}

export function settleForkArms(a: ForkArm, b: ForkArm, exits: Abs[] | undefined): Abs {
  // §2.4 方案 B：抽象臂以 break / continue 退出——该臂没有语句位值（臂端态
  // 已进 loop-leaf 侧信道，由循环驱动并入出口 join / 下一轮迭代头），
  // 语句位只携带兄弟臂的值；双臂都是循环信号 ⇒ 本语句无 fall-through。
  if (a.kind === "loop" || b.kind === "loop") {
    const other = a.kind === "loop" ? b : a;
    if (other.kind === "loop") return never;
    // throw 臂值已在 throwExits（runForkArm 推入），循环臂无值
    if (other.kind === "throw") return never;
    if (other.kind === "ret") {
      if (!exits) throw new NudoReturn(other.v);
      exits.push(other.v);
      return never;
    }
    return other.v;
  }
  // 避开 filter 数组分配：两臂直判
  const aThrow = a.kind === "throw";
  const evalThrow = b.kind === "throw";
  if (aThrow && evalThrow) {
    // 全 throw：兄弟臂已探索完，再抛 join（调用边界收成 throws）
    throw new NudoThrow(joinAbs(a.v, b.v));
  }
  // 混合 throw + val/ret：throws 已在 throwExits；继续处理非 throw 臂
  const first = aThrow ? b : a;
  const second = aThrow ? a : b;
  // ret 值只经一个通道交付（恰一次）：双 ret 臂合并后抛 NudoReturn 由函数
  // 边界收值；单 ret 臂入 exits 侧信道（语句位 fork 继续 fall-through，值
  // 由边界 join）——不再由 runForkArm 预推（双 ret 会与抛出值双重计数）。
  if (first.kind === "ret" && second.kind === "ret") {
    throw new NudoReturn(joinAbs(first.v, second.v));
  }
  if (aThrow !== evalThrow) {
    // 恰一臂 throw：只携带非 throw 臂
    if (first.kind === "ret") {
      if (!exits) throw new NudoReturn(first.v);
      exits.push(first.v);
      // ret 臂经 exits 交付、throw 臂已上 throwExits——两路径都离开了语句位，
      // 无 fall-through 可言：幻影 undef() 会被边界 join 成假 undefined 臂
      // （`if (g) return "s"; throw E` 错显 `undefined | "s"`）。never 是
      // joinAbs 幂等元，正常完成不存在时静默消失。
      return never;
    }
    return first.v;
  }
  if (first.kind === "ret") {
    if (!exits) throw new NudoReturn(first.v);
    exits.push(first.v);
    return second.v;
  }
  if (second.kind === "ret") {
    if (!exits) throw new NudoReturn(second.v);
    exits.push(second.v);
    return first.v;
  }
  return joinAbs(first.v, second.v);
}

/** Φ 规模上限：递归×循环下 Φ 逐层 and 累积（每层 term 不同 → 去重失效）→
 *  cmp 的 implies(Φ,pred) 在巨大 Φ 上爆炸（real-packages lodash _baseFlatten
 *  实测 50+ 项 → 60s+ 卡死；main 无 Φ-native 时 31ms）。超限丢弃新增项
 *  （保留原 Φ）——剪枝更少 = 更保守，安全。 */
export const PHI_MAX_NODES = 24;
/** 单 pred 追加进 and 链：避开 and() 全量 flatten 的 O(n²) 去重。 */
export function boundedPhi(p: Phi, q: Phi): Phi {
  if (q.op === "true") return p;
  if (p.op === "true") return q.op === "and" && q.args.length > PHI_MAX_NODES ? p : q;
  if (q.op !== "and") {
    if (p.op === "and") {
      if (p.args.length > PHI_MAX_NODES) return p;
      for (let i = 0; i < p.args.length; i++) {
        if (predEquals(p.args[i]!, q)) return p;
      }
      const args = p.args.slice();
      args.push(q);
      return { op: "and", args };
    }
    return predEquals(p, q) ? p : { op: "and", args: [p, q] };
  }
  const r = and(p, q);
  if (r.op !== "and") return r;
  return r.args.length > PHI_MAX_NODES ? p : r;
}

export function $fork(test: Abs, consequent: () => Abs, alternate?: () => Abs): Abs {
  enterEvalRuntimeEvaluation();
  try {
    return $forkInner(test, consequent, alternate);
  } finally {
    exitEvalRuntimeEvaluation();
  }
}

/** Fork arm under Φ + abstract-arm flag + optional isolated yield collector.
 * Direct enter/exit avoids per-arm closures on the hot $fork path. */
function runForkArmWithScopes(
  armPhi: Phi,
  isolateYields: boolean,
  arm: () => Abs,
): { v: ForkArm; ys: GenYieldCollector | null } {
  const prevPhi = swapExecPhi(armPhi);
  const prevAbstract = swapAbstractForkArm(true);
  try {
    if (!isolateYields) return { v: runForkArm(arm), ys: null };
    const yieldStack = yieldStackSlot.get();
    const top = yieldStack[yieldStack.length - 1];
    if (!top) return { v: runForkArm(arm), ys: null };
    const armYs: GenYieldCollector = {
      els: [],
      ctxs: [],
      finals: [],
      catchWrites: [],
      catchReplays: [],
      starTailSafe: [],
      starResumeSafe: [],
      asyncMode: top.asyncMode,
    };
    yieldStack[yieldStack.length - 1] = armYs;
    try {
      return { v: runForkArm(arm), ys: armYs };
    } finally {
      yieldStack[yieldStack.length - 1] = top;
    }
  } finally {
    swapAbstractForkArm(prevAbstract);
    swapExecPhi(prevPhi);
  }
}

function $forkInner(test: Abs, consequent: () => Abs, alternate?: () => Abs): Abs {
  // Promise executor 内分叉：各臂 resolve 需 join（见 evalPromiseCtor）
  notePromiseExecutorFork();
  // 缺参/宿主裸值：先收成 Abs，否则 litTruth 读 .shape 炸掉、被 executor catch 成 unknown
  const testAbs = asAbsVal(test);
  // 分支展开上限（递归×循环爆炸阀）：超限放弃分支 = unknown（最保守）。
  // 截断已由 bumpEvalForkBudget → noteEvalForkTruncation 上报（nudo:fork-truncated）
  if (!bumpEvalForkBudget()) return unknown;
  // Φ-native：测试判定已由 cmp 消费 currentExecPhi（$gt 等传模块级 currentExecPhi()）；
  // 此处把 Φ∧test（真臂）/ Φ∧¬test（假臂）压进臂作用域——嵌套/兄弟分支的
  // 路径事实沿臂累积（外层已证 x>y ⇒ 内层同测试折叠）。
  // 单次 litTruth：isDefinitelyTrue/False 各算一遍是纯浪费。
  const truth = litTruth(testAbs);
  const p = currentExecPhi();
  const tCons = testAbs.pred;
  if (truth === true) {
    return asAbsVal(withExecPhi(tCons ? boundedPhi(p, tCons) : p, consequent));
  }
  if (truth === false || testAbs.shape.k === "never") {
    if (!alternate) return undef();
    const tNeg = falseConstraint(testAbs);
    return asAbsVal(withExecPhi(tNeg ? boundedPhi(p, tNeg) : p, alternate));
  }
  currentEvalStore().abstractForkCount++;
  const phiTrue = tCons ? boundedPhi(p, tCons) : p;
  // 假臂 Φ 惰性：隐式 else 不跑 body，用不到 ¬test
  let phiFalse: Phi | undefined;

  const exits = loopExitsAls.getStore();
  const isolateYields = yieldCollectorDepth > 0;
  // 集合 side-table：抽象分支各自 overlay，结束后 join（防身份污染）
  // overlay 本身惰性分配——无 Map/Set 写入时零堆分配
  beginCollectionFork();
  beginHeapFork();
  beginIterFork();
  const arms: Array<ReturnType<typeof popCollectionArm>> = [];
  const armYsList: Array<GenYieldCollector | null> = [];
  let a: ForkArm;
  let b: ForkArm;
  try {
    pushCollectionArm();
    pushHeapArm();
    pushIterArm();
    const throwMarkA = throwExitsMark();
    let armAFallsThrough = false;
    try {
      // 抽象双臂：臂内 break/continue 信号标记 abstract（兄弟臂未执行，
      // 循环捕获点据此宽化循环携带绑定，Bug 47/48）
      const r = runForkArmWithScopes(phiTrue, isolateYields, consequent);
      a = copyEscapedForkArm(r.v, throwMarkA);
      armYsList.push(r.ys);
      armAFallsThrough = r.v.kind === "val";
      if (r.v.kind === "ret" || r.v.kind === "throw" || r.v.kind === "loop") {
        markIterArmTerminated(r.v.kind);
      }
    } finally {
      if (!armAFallsThrough) markIterArmTerminated();
      try {
        popIterArm();
      } finally {
        try {
          popHeapArm();
        } finally {
          arms.push(popCollectionArm());
        }
      }
    }
    if (alternate) {
      pushCollectionArm();
      pushHeapArm();
      pushIterArm();
      const throwMarkB = throwExitsMark();
      let armBFallsThrough = false;
      try {
        if (phiFalse === undefined) {
          const tNeg = falseConstraint(testAbs);
          phiFalse = tNeg ? boundedPhi(p, tNeg) : p;
        }
        const r = runForkArmWithScopes(phiFalse, isolateYields, alternate);
        b = copyEscapedForkArm(r.v, throwMarkB);
        armYsList.push(r.ys);
        armBFallsThrough = r.v.kind === "val";
        if (r.v.kind === "ret" || r.v.kind === "throw" || r.v.kind === "loop") {
          markIterArmTerminated(r.v.kind);
        }
      } finally {
        if (!armBFallsThrough) markIterArmTerminated();
        try {
          popIterArm();
        } finally {
          try {
            popHeapArm();
          } finally {
            arms.push(popCollectionArm());
          }
        }
      }
    } else {
      // 隐式 else：无写也必须占一臂，否则条件写入会被 merge 成必然（P0）。
      // N5：隐式 else 也是替代路径——executor 内无 settle 则该路径悬挂 →
      // 必须占 settle 臂 token（`if (c) resolve(1)` 单臂 settle 不得折确定）
      pushCollectionArm();
      pushHeapArm();
      pushIterArm();
      let elseFallsThrough = false;
      try {
        b = promiseExecutorActive() ? runForkArm(() => undef()) : { kind: "val", v: undef() };
        if (isolateYields) armYsList.push(null);
        elseFallsThrough = b.kind === "val";
        if (b.kind === "ret" || b.kind === "throw" || b.kind === "loop") {
          markIterArmTerminated(b.kind);
        }
      } finally {
        if (!elseFallsThrough) markIterArmTerminated();
        try {
          popIterArm();
        } finally {
          try {
            popHeapArm();
          } finally {
            arms.push(popCollectionArm());
          }
        }
      }
    }
  } finally {
    try {
      endIterFork();
    } finally {
      try {
        endCollectionFork(arms);
      } finally {
        endHeapFork();
      }
    }
    if (isolateYields) mergeArmYields(armYsList);
  }

  return settleForkArms(a, b, exits);
}

export { DEFAULT_MAX_LOOP_ITERS, MAX_CONCRETE_LOOP_ITERS, LOOP_TRUNCATION_LABEL } from "./loop-budget.ts";
import {
  DEFAULT_MAX_LOOP_ITERS,
  MAX_CONCRETE_LOOP_ITERS,
  LOOP_TRUNCATION_LABEL,
  loopBoundaryAction,
} from "./loop-budget.ts";
import { arrayFamilyElementDomain } from "./loop-widen.ts";
import { applyInvariantsToPack } from "../../state/invariant-apply.ts";
// 出口跟踪统一实现（快照 / join / 宽化 / 不变式）：$for / $whileSeq / $forOf 共用
import { createLoopExitTracker } from "./loop-exit-join.ts";
// 实验：循环抽象不动点摘要（NUDO_LOOP_FIXPOINT=0 关闭）
import {
  loopFixpointEnabled,
  loopFixpointStep,
  noteLoopFixpointActivation,
  noteLoopFixpointBudgetExhausted,
  noteLoopFixpointConverged,
  noteLoopFixpointStep,
} from "./loop-fixpoint.ts";

/**
 * 有界 for：unroll ≤ maxIters，每步「可能退出」的态 join；
 * 相邻态 leq 视为不动点提前停。
 */
/** `$for` 注入面（转译器提供；裸宿主调用缺省） */
export interface ForLoopOpts {
  pack?: () => Abs;
  unpack?: (s: Abs) => void;
  /** 标签循环（`outer: for …`）：仅吸收同标签 break/continue 信号 */
  label?: string;
  /** 循环变量的最新写（Bug 228）：continue 臂取「体退出瞬间的循环变量值」
   *  ——转译侧在体的 finally 里写回共享槽；缺省（未插桩）时以 state 近似。 */
  loopVar?: () => Abs;
  /**
   * 恒真测试（`for (;;)` / `for (; true; …)`）：循环的出口只在体内。体的抽象
   * **break** 臂一旦出现，边界门不再延展到具体硬上限（见 forUnrolled 的边界门
   * 注释）；return / continue / throw 臂不拦延展——兄弟臂路径仍要走到预算之后的
   * 具体出口。延展相另由「未知键 Map 写入」的增长探针收口（同函数内注释）。
   */
  vacuousTest?: boolean;
  /** 关闭本循环的 fixpoint 摘要（含 break 的循环：保有限退出字面量） */
  fixpoint?: boolean;
}

export function $for(
  init: Abs,
  test: (s: Abs) => Abs,
  step: (s: Abs) => Abs,
  body: (s: Abs) => Abs,
  maxIters: number = DEFAULT_MAX_LOOP_ITERS,
  opts?: ForLoopOpts,
): Abs {
  // §2.4 方案 B：抽象臂 break / continue 的带状态侧信道——体跑在帧内，
  // 出帧即把未消费叶子转发给外层循环（标签指向外层的情形）。
  return runWithLoopFrame(opts?.pack, () => forUnrolled(init, test, step, body, maxIters, opts));
}

function forUnrolled(
  init: Abs,
  test: (s: Abs) => Abs,
  step: (s: Abs) => Abs,
  body: (s: Abs) => Abs,
  maxIters: number,
  opts?: ForLoopOpts,
): Abs {
  let state = init;
  const pack = opts?.pack;
  const unpack = opts?.unpack;
  // 循环携带绑定宽化器（Bug 48，与 $forOf 同一机制）：计数器
  // （state 线程）与外层绑定（extJoin 打包）各一个——抽象条件预算耗尽的
  // 有界快照 join（{0..8}，conf exact）对任意迭代次数欠近似；增长槽位
  // 宽化到无上界域（sound），join-幂等绑定不动
  const counter = createLoopExitTracker({ widen: true });
  const ext = pack
    ? createLoopExitTracker({ pack, unpack, joinWiden: widenLoopJoin })
    : undefined;
  const snapCounter = (): void => {
    counter.observe(state);
  };
  const snapExt = (): void => {
    ext?.snapshot();
  };
  const applyExtJoin = (widened: boolean): void => {
    // Bug 215 + 出口宽化统一收口（loop-exit-join.ts）：$for 经 joinWiden
    // 注入容器宽化（widenLoopJoin：不同长度 tuple 的 sum → arr）+ #176
    // 预强化，与 $whileSeq / $forOf 同一入口（剩余分歧见该文件头注释）。
    // 原守卫 `!extJoin` 分支不可达：本闭包的全部调用点均先 snapExt()
    //（pack 在 ⇒ extJoin 已置）。
    ext?.applyJoin(widened);
  };

  // 具体延展（两段预算）：maxIters 是**抽象**展开预算；预算边界上条件仍
  // definitely-true 时迭代空间具体可判定（原生语义确定），截断会产出错误
  // 的 #exact（globToRegex 对 12 字符串只跑 8 轮拼出 `^lib\/debu$` 还声明
  // exact）——延展到 MAX_CONCRETE_LOOP_ITERS。硬上限仍未终止 → 截断观测
  // （noteLoopTruncation）+ conf 降级（有界、可观测，与 fork/call 预算同
  // posture）。延展相里条件退化为抽象即停（回到耗尽口径，不越抽象预算）。
  // §2.4 方案 B：抽象臂循环信号消费——break 臂的臂端态并入**出口 join**
  // （该路径不再进下一轮），continue 臂的臂端态并入**下一轮迭代头**
  // （跳过体剩余部分后循环照常继续）且同样是循环结束时的合法态。
  const vacuousTest = opts?.vacuousTest === true;
  // 体的出口是否走过抽象 **break** 臂。只有它拦延展：break 臂的出口态逐轮并进
  // 出口 join，延展只是把同一组出口重演到硬上限。return / continue / throw 臂
  // 不拦——兄弟臂路径照常迭代，预算之后的具体出口（`if (i > 50) break`）仍要
  // 精确到达；它们若停在抽象预算，唯一的出口快照会被当成精确终态（i = 8
  // #exact，原生是 51 / 抛出）。
  let sawAbstractBreak = false;
  const useFixpoint =
    loopFixpointEnabled() && opts?.fixpoint !== false && pack !== undefined && unpack !== undefined;
  let fpCounter: Abs | undefined;
  let fpExt: Abs | undefined;
  let fpConverged = false;
  const vacuousFixpoint = useFixpoint && vacuousTest;
  const advanceFixpoint = (nextCounter: Abs): boolean => {
    if (fpCounter === undefined || fpExt === undefined || !pack || !unpack) return false;
    noteLoopFixpointStep();
    const cs = loopFixpointStep(fpCounter, nextCounter);
    const es = loopFixpointStep(fpExt, pack());
    if (!cs.changed && !es.changed) {
      noteLoopFixpointConverged();
      fpConverged = true;
      // 收敛不把 post-body 状态回退成 head 摘要：出口 join 需要当前轮
      // 产生的状态证据（snapCounter/snapExt 已收 head；底部再收 next）。
      state = nextCounter;
      return true;
    }
    fpCounter = cs.value;
    fpExt = es.value;
    state = fpCounter;
    unpack(fpExt);
    return false;
  };
  /** 恒真循环没有抽象 test 轮：体内抽象 return/throw 被 $fork 收进
   *  侧信道时，下一轮状态必须进入不动点摘要，否则会按具体计数器展开到
   *  MAX_CONCRETE_LOOP_ITERS。只在观察到抽象出口增长时激活，纯具体恒真
   *  循环（如 `while (true) { if (i === 500) return i; }`）保持精确。 */
  const maybeActivateVacuousFixpoint = (
    nextCounter: Abs,
    exitsBefore: number,
    throwsBefore: number,
    forksBefore: number,
  ): boolean => {
    if (!vacuousFixpoint || fpCounter !== undefined || sawAbstractBreak) return false;
    const exitsNow = loopExitsAls.getStore()?.length ?? 0;
    const throwsNow = throwExitsAls.getStore()?.length ?? 0;
    const forksNow = currentEvalStore().abstractForkCount;
    if (exitsNow <= exitsBefore && throwsNow <= throwsBefore && forksNow <= forksBefore) {
      return false;
    }
    fpCounter = nextCounter;
    fpExt = pack!();
    state = nextCounter;
    noteLoopFixpointActivation();
    return true;
  };
  const observeExt = (s: Abs): void => {
    ext?.observe(s);
  };
  const drainLeaves = (): void => {
    if (
      drainLoopLeaves({
        label: opts?.label,
        pack,
        unpack,
        observe: observeExt,
      })
    ) {
      sawAbstractBreak = true;
    }
  };
  let limit = maxIters;
  let extended = false;
  let concreteExhausted = false;
  for (let i = 0; i < limit; i++) {
    if (activeEvalRuntimeBudgetCount !== 0) runtimeStepBoundary();
    const t = test(state);
    if (isDefinitelyFalse(t)) {
      snapCounter();
      snapExt();
      applyExtJoin(false);
      return counter.exitJoin ?? state;
    }

    const abstractTest = !isDefinitelyTrue(t);
    if (abstractTest) {
      if (extended) break;
      // N5：出口臂（本轮 test 假 → 跳过体直达循环后）：无 post-loop settle
      // 覆盖则该路径悬挂（executor 内不得折确定 settle）
      enterPromiseForkArm();
      leavePromiseForkArm();
      snapCounter();
      snapExt();
      if (useFixpoint && fpCounter === undefined) {
        fpCounter = state;
        fpExt = pack!();
        noteLoopFixpointActivation();
      }
    }

    let afterBody: Abs;
    // N5：抽象条件迭代体 = 条件路径（体 settle 不得覆盖出口臂）
    if (abstractTest) enterPromiseForkArm();
    // 恒真循环的抽象出口探针（体内 return/throw 被 $fork 收进侧信道）
    let vacuousExitsBefore = 0;
    let vacuousThrowsBefore = 0;
    let vacuousForksBefore = 0;
    if (vacuousFixpoint && fpCounter === undefined) {
      vacuousExitsBefore = loopExitsAls.getStore()?.length ?? 0;
      vacuousThrowsBefore = throwExitsAls.getStore()?.length ?? 0;
      vacuousForksBefore = currentEvalStore().abstractForkCount;
    }
    // 延展相的增长探针基线（循环体后按 unknownKeyMapWriteCount 的差值判定）
    const writesBefore = extended ? unknownKeyMapWriteCount() : 0;
    try {
      afterBody = body(state);
    } catch (e) {
      // §2.4 方案 B：本迭代已记录的抽象臂循环信号先收口（body 以确定
      // break/continue/return 提前结束时，之前那几轮的臂端态同样有效）
      if (!isNudoThrow(e)) drainLeaves();
      // break 吸收 → 本轮为最终态后退出；continue 吸收 → 体提前完成，
      // 用 pack 收集已发生的绑定写（continue 前语句的副作用保留）
      if (isNudoBreak(e, opts?.label)) {
        // break 打断体（抽象 fork 的 break 臂冒泡，本迭代剩余语句丢失）——
        // 「先跑任意次再 break」的累加器/计数器域不可观测，整体宽化；
        // definite 分支的 break 是忠实语义（e.abstract=false），不宽化
        snapCounter();
        snapExt();
        if (e.abstract) {
          counter.markInterrupted();
          ext?.markInterrupted();
        }
        applyExtJoin(e.abstract);
        const joined = counter.exitJoin;
        return joined !== undefined
          ? e.abstract
            ? counter.widenFinal(joined)
            : joined
          : state;
      }
      if (isNudoContinue(e, opts?.label)) {
        // 体未走完 return；continue 之前对**循环变量**的写必须传给步进
        // （原生：for (let i…) 每轮绑定独立，continue 前的 i=5 写进本轮
        // 绑定 → 下一轮 i++ 得 6）。循环变量是状态线程形参（JS 作用域无该
        // 绑定），体对它的写在形参槽里——$for 拿不到 ⇒ 转译侧在体的
        // finally 里把最新值写回共享槽（loopVar 回调），此处取用。
        // 无共享槽（未插桩的调用）时以 state 近似（旧口径）。
        // 抽象 continue 臂丢失本迭代外层绑定效应 → 标记打断（耗尽出口
        // 宽化）；definite continue 忠实
        if (e.abstract) ext?.markInterrupted();
        afterBody = state;
        const lv = opts?.loopVar?.();
        if (lv !== undefined) afterBody = lv;
      } else if (isNudoReturn(e)) {
        // Bug 99：抽象条件轮的体内 return——0 迭代/后续退出路径仍活，
        // 令牌冒泡会让函数边界只收体内返回值、post-loop 语句被吞
        // （whileGuard(any) 折 0 #exact，unsound）。$switch/$fork 同构：
        // 返回值收为一臂（exits 侧信道，函数边界 joinControlExits 汇合），
        // 循环按出口收口（snapCounter 已含本轮入口快照）后 post-loop 语句
        // 作为兄弟臂继续。definite-true 轮（出口臂不可达，for(;;){return}
        // 保持 #exact）与无 exits 通道（裸宿主调用——$catchReturn 自包含
        // 边界，吸收即丢值）保持原样冒泡。$gen/$async thunk 内 push 落
        // **本地** exits 作用域（async.ts：臂值并入终末值域 / promise
        // inner），不再漏成外层函数幻影臂。NudoThrow 是真异常，照抛。
        const retExits = loopExitsAls.getStore();
        if (abstractTest && retExits) {
          retExits.push(e.absValue);
          // N5：return 截断本臂延续（同 runForkArm 收 token 口径）
          notePromiseForkExit(currentPromiseSettleArm());
          snapCounter();
          snapExt();
          counter.markInterrupted();
          ext?.markInterrupted();
          applyExtJoin(true);
          return counter.exitJoin !== undefined
            ? counter.widenFinal(counter.exitJoin)
            : state;
        }
        throw e;
      } else {
        // NudoThrow（真异常）与其余宿主异常统一照抛（原 isNudoThrow 臂与
        // 兜底臂逐字相同，收敛为单一 rethrow）
        throw e;
      }
    } finally {
      if (abstractTest) leavePromiseForkArm();
    }
    // §2.4 方案 B：体正常完成 ⇒ 消费本轮抽象臂叶子（break 臂进出口 join、
    // continue 臂进下一轮迭代头），循环继续走兄弟臂路径
    drainLeaves();
    const next = step(afterBody);
    if (fpCounter !== undefined) {
      if (advanceFixpoint(next)) break;
      continue;
    }
    if (maybeActivateVacuousFixpoint(next, vacuousExitsBefore, vacuousThrowsBefore, vacuousForksBefore)) continue;
    // 抽象条件：本轮 body 完成后的绑定也是合法出口（下一轮 test 可能为假）
    if (abstractTest) {
      state = afterBody;
      snapExt();
    }

    if (i > 0) {
      const nvR = litValue(next);
      const svR = litValue(state);
      // 「是否字面量」看 ok（LitValueResult 契约）；值比较用 ===（与 JS 一致，NaN 不等）。
      // 双字面量等值 / 双方均无「有定义值字面量」时的 leq 回退，与旧哨兵写法等价。
      const stuck =
        (nvR.ok && svR.ok && nvR.value === svR.value) ||
        ((!nvR.ok || nvR.value === undefined) &&
          (!svR.ok || svR.value === undefined) &&
          leqAbs(next, state).ok);
      if (stuck) {
        state = next;
        snapCounter();
        snapExt();
        applyExtJoin(false);
        return counter.exitJoin ?? next;
      }
    }
    state = next;

    // 延展相的增长探针：本轮写了未知键 Map ⇒ 循环携带的抽象态无界增长（每次
    // 写入都往影子通道追加一条），再延展只是把通道往 SHADOW_BUDGET 推——fork
    // 收尾逐臂重放影子值的二次方代价正是 OSS 回归的 131 s。停延展：兄弟臂
    // 路径还可能继续迭代、其后对循环携带绑定的效应不可观测 ⇒ 出口整体宽化
    // （同抽象臂打断的 markInterrupted 口径），走预算耗尽出口。
    if (extended && unknownKeyMapWriteCount() !== writesBefore) {
      counter.markInterrupted();
      ext?.markInterrupted();
      break;
    }

    // 边界门：本轮结束后到达预算/硬上限，且下一轮条件仍具体真
    if (i + 1 === limit) {
      const action = loopBoundaryAction({
        atBoundary: true,
        testTrue: isDefinitelyTrue(test(state)),
        vacuousTest,
        sawAbstractBreak,
        limit,
      });
      if (action === "interrupt") {
        // 恒真测试 + 体的抽象 break 臂：终止是抽象的 ⇒ 与 `while (抽象条件)`
        // 同口径停在抽象迭代预算。出口 join 已逐轮并入各 break 臂的出口态，
        // 延展只是把同一组出口重演到硬上限；兄弟臂路径其后仍可能迭代，预算
        // 窗口之后才开始增长的槽位不可观测 ⇒ 出口整体宽化。
        counter.markInterrupted();
        ext?.markInterrupted();
      } else if (action === "extend") {
        limit = MAX_CONCRETE_LOOP_ITERS;
        extended = true;
      } else if (action === "truncate") {
        concreteExhausted = true;
      }
    }
  }

  if (fpCounter !== undefined && !fpConverged) noteLoopFixpointBudgetExhausted();
  if (fpConverged && vacuousTest && !sawAbstractBreak) {
    // 恒真循环无正常出口：不动点收敛只说明循环继续；后续语句/函数尾部
    // 不可达。用 NudoReturn(never) 终止该路径（return exits 已在侧信道，
    // 函数边界 join 时 never 为恒等元）。
    throw new NudoReturn(never);
  }
  snapCounter();
  const finalExt = pack ? pack() : undefined;
  if (finalExt) ext?.observe(finalExt);
  if (concreteExhausted) {
    noteLoopTruncation(LOOP_TRUNCATION_LABEL);
    // N5：确定性死循环截断——悬挂路径真实存在（条件恒真不退出），除非
    // 截断点之前已 settle，结果带 unsettled（post-loop settle 不可达）
    notePromiseExecutorHang();
    const extJoined = ext?.exitJoin;
    if (extJoined && pack && unpack) {
      unpack(confPartialPacked(widenLoopJoin(extJoined)));
    }
    return confPartial(counter.exitJoin ?? state);
  }
  // 抽象预算耗尽（条件非 definitely-false 仍有剩余迭代空间）：容器型外层
  // 绑定按「长度未知」widen（sum-of-tuples(不同长度) → arr）——否则第二次
  // 循环/后续读以具体下标越过已知长度，得到假 undefined 并误报 may-throw
  //（DP 表双循环 `d[i][1] = d[i-1][1] + 1` 的 never 折叠，issue #98）；
  // 增长计数器/累加器宽化到无上界域（Bug 48，sound 超集）
  ext?.applyJoin(true, finalExt, finalExt !== undefined);
  const joined = counter.exitJoin;
  return joined !== undefined ? counter.widenFinal(joined) : state;
}

/**
 * 循环出口 join 的容器 widen：把「不同长度 tuple 的 sum」收成 arr
 *（元素域 = 全部已知元素 join；OOB undefined 不烘焙——读位事实由 $idx
 * 抽象下标读并入，#156）。只动顶层与 obj 槽位；非增长形态（等长
 * tuple / 非容器）原样。#176：末尾实施 @nudo:invariant（绑定包槽位按
 * 名下钻强化）——$for 的三类消费点统一在本体内覆盖（循环头 join 的
 * applyExtJoin 与预算耗尽出口经 applyLoopExitJoin 的 joinWiden 注入，
 * 具体截断出口因 confPartialPacked 包裹直调），喂下一轮迭代体读点与
 * 出口读点强化后的域。
 */
function widenLoopJoin(a: Abs): Abs {
  return applyInvariantsToPack(widenLoopJoinInner(a));
}

function widenLoopJoinInner(a: Abs): Abs {
  const widenValue = (v: Abs): Abs => {
    if (v.shape.k !== "sum") return v;
    // #156 元素域单源原语（loop-widen.ts arrayFamilyElementDomain，
    // holesAtEnd = 本处历史字节序：hole 的 oobUndef 在全体元素域之后
    // 并入、零元素 → unknown 诚实顶）；非容器成员 / 等长 tuple join
    // 不动（保持 join 精度）。
    const members = (v.shape as { k: "sum"; members: Abs[] }).members;
    const p = arrayFamilyElementDomain(members, { holesAtEnd: true });
    if (!p.ok || !p.collapse) return v;
    return abs(
      { k: "arr", element: p.element ?? unknown },
      undefined,
      undefined,
      confJoin(v.conf, "widened"),
    );
  };
  const s = a.shape;
  if (s.k === "obj") {
    let changed = false;
    const slots: Record<string, { value: Abs }> = Object.create(null);
    for (const [k, slot] of Object.entries(s.slots)) {
      const w = widenValue(slot.value);
      if (w !== slot.value) changed = true;
      slots[k] = w === slot.value ? slot : { ...slot, value: w };
    }
    return changed ? abs({ ...s, slots }, undefined, undefined, a.conf) : a;
  }
  return widenValue(a);
}

/**
 * 顺序 while（具体/可变闭包）：body 内对 JS 变量赋值。
 * 提供 pack/unpack 时，抽象条件的可能出口会 join 回绑定（P0 健全）；
 * 未 instrument 的调用保持旧语义（预算截断，文档已声明）。
 */
/** `$whileSeq` 注入面（转译器提供；裸宿主调用缺省） */
export interface WhileSeqOpts {
  /** 把当前绑定收成 Abs 状态（transpile 注入） */
  pack?: () => Abs;
  /** 把 join 后的状态写回绑定 */
  unpack?: (s: Abs) => void;
  /** 标签循环：仅吸收同标签 break/continue 信号 */
  label?: string;
  /**
   * 恒真测试（`while (true)` / `while (1)` / `do … while (true)`）：循环的出口只在
   * 体内。体的抽象 **break** 臂一旦出现，边界门不再延展到具体硬上限（见
   * whileSeqUnrolled 的边界门注释）；return / continue / throw 臂不拦延展。延展相
   * 另由「未知键 Map 写入」的增长探针收口。
   */
  vacuousTest?: boolean;
  /** 关闭本循环的 fixpoint 摘要（含 break 的循环：保有限退出字面量） */
  fixpoint?: boolean;
}

export function $whileSeq(
  test: () => Abs,
  body: () => void,
  maxIters: number = DEFAULT_MAX_LOOP_ITERS,
  opts?: WhileSeqOpts,
): void {
  // §2.4 方案 B：同 $for——体跑在 loop-leaf 帧内
  runWithLoopFrame(opts?.pack, () => {
    whileSeqUnrolled(test, body, maxIters, opts);
  });
}

function whileSeqUnrolled(
  test: () => Abs,
  body: () => void,
  maxIters: number,
  opts?: WhileSeqOpts,
): void {
  const pack = opts?.pack;
  const unpack = opts?.unpack;
  // 循环携带绑定宽化器（Bug 48，与 $forOf 同一机制）：抽象条件
  // 预算耗尽的出口 join 是有界快照并集（{0..8}，conf exact）——常步长
  // 计数器对任意迭代次数欠近似；增长槽位宽化到无上界域（sound）
  const tracker = pack ? createLoopExitTracker({ pack, unpack }) : undefined;
  const snapExit = (): void => {
    tracker?.snapshot();
  };
  const applyExitJoin = (exhausted: boolean): void => {
    // Bug 215 + 出口宽化统一收口（loop-exit-join.ts）；$whileSeq 仅预算
    // 耗尽出口宽化（定假出口 / definite break 忠实语义不宽化）。
    tracker?.applyJoin(exhausted);
  };
  // 具体延展：与 $for 同口径（见其注释）——预算边界条件仍具体真时延展到
  // 硬上限；硬上限仍具体真 → 截断观测 + 绑定 conf 降级。
  let limit = maxIters;
  let extended = false;
  let concreteExhausted = false;
  // 恒真测试（转译器 vacuousTest 标记）+ 体的出口是否走过抽象 **break** 臂
  // （只有它拦延展——理由见 forUnrolled 的同名注释）
  const vacuousTest = opts?.vacuousTest === true;
  let sawAbstractBreak = false;
  const useFixpoint =
    loopFixpointEnabled() && opts?.fixpoint !== false && pack !== undefined && unpack !== undefined;
  let fpHead: Abs | undefined;
  let fpConverged = false;
  const vacuousFixpoint = useFixpoint && vacuousTest;
  const advanceFixpoint = (): boolean => {
    if (fpHead === undefined || !pack || !unpack) return false;
    noteLoopFixpointStep();
    const step = loopFixpointStep(fpHead, pack());
    if (!step.changed) {
      noteLoopFixpointConverged();
      fpConverged = true;
      // 收敛不把 post-body 状态回退成 head 摘要：出口 join 保留当前轮观测。
      return true;
    }
    fpHead = step.value;
    unpack(fpHead);
    return false;
  };
  /** 恒真循环的体内抽象 return/throw 触发不动点（同 $for 注释）：
   *  以观察到的抽象出口增长为信号，纯具体恒真循环不激活。 */
  const maybeActivateVacuousFixpoint = (
    exitsBefore: number,
    throwsBefore: number,
    forksBefore: number,
  ): boolean => {
    if (!vacuousFixpoint || fpHead !== undefined || sawAbstractBreak) return false;
    const exitsNow = loopExitsAls.getStore()?.length ?? 0;
    const throwsNow = throwExitsAls.getStore()?.length ?? 0;
    const forksNow = currentEvalStore().abstractForkCount;
    if (exitsNow <= exitsBefore && throwsNow <= throwsBefore && forksNow <= forksBefore) {
      return false;
    }
    fpHead = pack!();
    noteLoopFixpointActivation();
    return true;
  };
  // 边界门：本轮结束后到达预算/硬上限，且下一轮条件仍具体真。continue
  // 吸收后同样要过门（下一轮仍从 test 开始，边界判定不得跳过）。
  const boundaryGate = (i: number): void => {
    if (i + 1 !== limit) return;
    const action = loopBoundaryAction({
      atBoundary: true,
      testTrue: isDefinitelyTrue(test()),
      vacuousTest,
      sawAbstractBreak,
      limit,
    });
    if (action === "interrupt") {
      // 恒真测试 + 抽象 break 臂：终止是抽象的 ⇒ 与 `while (抽象条件)` 同口径
      // 停在抽象迭代预算（出口 join 已含各 break 臂的出口态）；兄弟臂路径其后
      // 仍可能迭代、预算窗口之后才开始增长的槽位不可观测 ⇒ 出口整体宽化。
      tracker?.markInterrupted();
    } else if (action === "extend") {
      limit = MAX_CONCRETE_LOOP_ITERS;
      extended = true;
    } else if (action === "truncate") {
      concreteExhausted = true;
    }
  };
  // §2.4 方案 B：抽象臂循环信号消费（与 $for 同口径）
  const drainLeaves = (): void => {
    if (
      drainLoopLeaves({
        label: opts?.label,
        pack,
        unpack,
        observe: tracker?.observe,
      })
    ) {
      sawAbstractBreak = true;
    }
  };
  for (let i = 0; i < limit; i++) {
    if (activeEvalRuntimeBudgetCount !== 0) runtimeStepBoundary();
    const t = test();
    if (isDefinitelyFalse(t)) {
      applyExitJoin(false);
      return;
    }
    // 抽象条件：当前绑定是合法出口之一，先 snapshot 再进 body；
    // 延展相只接受具体真——条件退化抽象即停（不越抽象预算）
    const abstractIter = !isDefinitelyTrue(t);
    if (abstractIter) {
      if (extended) break;
      // N5：出口臂（本轮 test 假 → 跳过体直达循环后）：无 post-loop settle
      // 覆盖则该路径悬挂（`while (c) { r(1); }` 不得折确定 promise<1>）
      enterPromiseForkArm();
      leavePromiseForkArm();
      snapExit();
      if (useFixpoint && fpHead === undefined && i > 0) {
        fpHead = pack!();
        noteLoopFixpointActivation();
      }
    }
    // N5：抽象条件迭代体 = 条件路径（体 settle 不得覆盖出口臂——但
    // `while (c) { r(1); } r(2);` 的 post-loop settle 覆盖出口 → 确定 1|2）
    if (abstractIter) enterPromiseForkArm();
    // 恒真循环的抽象出口探针（体内 return/throw 被 $fork 收进侧信道）
    let vacuousExitsBefore = 0;
    let vacuousThrowsBefore = 0;
    let vacuousForksBefore = 0;
    if (vacuousFixpoint && fpHead === undefined) {
      vacuousExitsBefore = loopExitsAls.getStore()?.length ?? 0;
      vacuousThrowsBefore = throwExitsAls.getStore()?.length ?? 0;
      vacuousForksBefore = currentEvalStore().abstractForkCount;
    }
    // 延展相的增长探针基线（循环体后按 unknownKeyMapWriteCount 的差值判定）
    const writesBefore = extended ? unknownKeyMapWriteCount() : 0;
    try {
      body();
    } catch (e) {
      // §2.4 方案 B：本迭代已记录的抽象臂循环信号先收口
      if (!isNudoThrow(e)) drainLeaves();
      if (isNudoBreak(e, opts?.label)) {
        // break 打断体（抽象 fork 的 break 臂冒泡，本迭代剩余语句丢失）——
        // 「先跑任意次再 break」的累加器域不可观测，出口整体宽化；
        // definite 分支的 break 是忠实语义（e.abstract=false），不宽化
        if (e.abstract) tracker?.markInterrupted();
        applyExitJoin(e.abstract);
        return;
      }
      if (isNudoContinue(e, opts?.label)) {
        // continue 同款打断（e.abstract 同口径；definite continue 忠实）
        if (e.abstract) tracker?.markInterrupted();
        if (fpHead !== undefined) {
          if (advanceFixpoint()) break;
          continue;
        }
        if (maybeActivateVacuousFixpoint(vacuousExitsBefore, vacuousThrowsBefore, vacuousForksBefore)) continue;
        boundaryGate(i); // 体提前结束，副作用已在绑定
        continue;
      }
      if (isNudoReturn(e)) {
        // Bug 99（$whileSeq 面，同 $for）：抽象条件轮体内 return 收臂 +
        // 循环出口续体——令牌冒泡会让函数边界只收体内返回值、post-loop
        // 语句被吞（0 迭代路径丢失）。snapExit 已含本轮入口快照（0 迭代/
        // 先退出路径绑定），applyExitJoin 收口后 post-loop 语句作为兄弟臂
        // 继续，返回值经 exits 侧信道在函数边界 joinControlExits 汇合。
        // definite-true 轮（出口臂不可达）与无 exits 通道（裸宿主调用——
        // $catchReturn 自包含边界，吸收即丢值）保持原样冒泡。$gen/$async
        // thunk 内 push 落本地 exits 作用域（同 $for 面注释）。
        const retExits = loopExitsAls.getStore();
        if (abstractIter && retExits) {
          retExits.push(e.absValue);
          // N5：return 截断本臂延续（同 runForkArm 收 token 口径）
          notePromiseForkExit(currentPromiseSettleArm());
          tracker?.markInterrupted();
          applyExitJoin(true);
          return;
        }
        throw e;
      }
      if (isNudoThrow(e)) throw e;
      throw e;
    } finally {
      if (abstractIter) leavePromiseForkArm();
    }
    // §2.4 方案 B：体正常完成 ⇒ 消费本轮抽象臂叶子，循环继续走兄弟臂路径
    drainLeaves();
    if (fpHead !== undefined) {
      if (advanceFixpoint()) break;
      continue;
    }
    if (maybeActivateVacuousFixpoint(vacuousExitsBefore, vacuousThrowsBefore, vacuousForksBefore)) continue;
    // 延展相的增长探针（同 $for）：本轮写了未知键 Map ⇒ 抽象态无界增长 ⇒
    // 停延展，出口整体宽化后走预算耗尽出口
    if (extended && unknownKeyMapWriteCount() !== writesBefore) {
      tracker?.markInterrupted();
      break;
    }
    boundaryGate(i);
  }
  if (fpHead !== undefined && !fpConverged) noteLoopFixpointBudgetExhausted();
  if (fpConverged && vacuousTest && !sawAbstractBreak) {
    // 恒真循环无正常出口：收敛后 post-loop 路径不可达（同 $for）。
    throw new NudoReturn(never);
  }
  // 预算耗尽：最后一轮条件仍可能为真 → 当前态也是出口
  const finalExt = pack ? pack() : undefined;
  if (finalExt) tracker?.observe(finalExt);
  if (concreteExhausted) {
    noteLoopTruncation(LOOP_TRUNCATION_LABEL);
    // N5：确定性死循环截断（同 $for）——悬挂路径需 unsettled
    notePromiseExecutorHang();
    const joined = tracker?.exitJoin;
    if (joined && pack && unpack) unpack(confPartialPacked(joined));
    return;
  }
  // 抽象预算耗尽：增长计数器宽化到无上界域（Bug 48；稳定不动点原样）
  tracker?.applyJoin(true, finalExt, finalExt !== undefined);
}

/**
 * switch：具体 disc 选中匹配 case；抽象 disc 并所有分支。
 * 抽象路径与 $fork 同构：集合 side-table 按臂 overlay，共享 body 只跑一次；
 * 臂内 NudoReturn/NudoThrow 不冒泡污染兄弟臂。
 * **无 default 时必须隐式 fall-through 臂（undef）**，否则无匹配路径被丢掉（P0-2）。
 *
 * Bug 241：**字面量判别式 + 非字面量 case 测试**（`switch (true) { case x > 0: … }`）
 * ——原生里 case 测试是运行时求值的表达式，命中与否取决于测试值；此前字面量
 * 判别式路径只接受「case 测试也是字面量」的臂，其余臂被**整条丢弃**（永不
 * 命中）⇒ 臂内返回值从返回域/签名里消失 ⇒ 契约真实违约被漏报（L1 门禁假绿）。
 * 修法：遇到非字面量 case 测试 ⇒ **分叉**（命中该臂 / 不命中继续后续臂与
 * default），两路结果并入返回域（switchForked）。
 */
/**
 * switch 臂的统一运行器：`$switch`（抽象判别式）与 `switchForked`（非字面量
 * case 测试）共用同一套臂协议——collection overlay 入栈、生成器 yield 隔离、
 * 抽象 break/continue 标记、promise settle 臂 token。
 *
 * `run(fn, { collectYields: false })`：该臂不贡献 yield 收集器（记 null，
 * 同 `$fork` 隐式 else 口径）——隐式 no-match 臂体是 `() => undef()`，本就
 * 无 yield；它的空收集器会把单臂 switch 翻成多臂 join（`mergeArmYields`
 * 按非 null 收集器个数分流）⇒ 生成器元素类型被降级成 unknown。
 */
function beginSwitchArms(): {
  run: (fn: () => Abs, opts?: { collectYields?: boolean }) => ForkArm;
  finish: () => void;
} {
  beginCollectionFork();
  beginHeapFork();
  beginIterFork();
  const overlays: Array<ReturnType<typeof popCollectionArm>> = [];
  const ysList: Array<GenYieldCollector | null> = [];
  return {
    run(fn, opts) {
      pushCollectionArm();
      pushHeapArm();
      pushIterArm();
      const throwMark = throwExitsMark();
      let fallsThrough = false;
      try {
        const r = withIsolatedYields(() => withAbstractForkArm(() => runForkArm(fn)));
        // 隐式 no-match 臂不贡献 yield 收集器（collectYields:false ⇒ 记
        // null，同 `$fork` 隐式 else 口径）：空收集器会把单臂 switch 翻成
        // 多臂 join（genPathSensitive + genJoinOverride ⇒ 元素类型降
        // unknown）。该臂体是 `() => undef()`——本就不产出 yield。
        ysList.push(opts?.collectYields === false ? null : r.ys);
        fallsThrough = r.v.kind === "val";
        if (r.v.kind === "ret" || r.v.kind === "throw" || r.v.kind === "loop") {
          markIterArmTerminated(r.v.kind);
        }
        return copyEscapedForkArm(r.v, throwMark);
      } finally {
        if (!fallsThrough) markIterArmTerminated();
        try {
          popIterArm();
        } finally {
          try {
            popHeapArm();
          } finally {
            overlays.push(popCollectionArm());
          }
        }
      }
    },
    finish() {
      try {
        endIterFork();
      } finally {
        try {
          endCollectionFork(overlays);
        } finally {
          endHeapFork();
        }
      }
      if (yieldCollectorsActive()) mergeArmYields(ysList);
    },
  };
}

/**
 * BUG-366：无 default 的**穷尽字面量 switch**。
 *
 * 判别式是有限字面量域（`"a" | "b"` / `1 | 2`）且每个成员都被某个
 * **字面量 case 测试**覆盖 ⇒ no-match 臂不可达，不得把 `undefined` 并入
 * 返回域。case 测试不是字面量（`case f():`）⇒ 不可证明，返回 false。
 */
function literalCaseCoverage(
  disc: Abs,
  cases: Array<{ test: Abs; run: () => Abs }>,
): boolean {
  const members = disc.shape.k === "sum" ? disc.shape.members : [disc];
  if (members.length === 0) return false;
  const domain: unknown[] = [];
  for (const m of members) {
    const v = litValue(m);
    if (!v.ok) return false;
    domain.push(v.value);
  }
  const tests: unknown[] = [];
  for (const c of cases) {
    const v = litValue(c.test);
    if (!v.ok) return false;
    tests.push(v.value);
  }
  // switch 匹配是严格相等（NaN 不匹配 NaN）⇒ 用 === 而非 Object.is。
  return domain.every((d) => tests.some((t) => t === d));
}

export function $switch(
  disc: Abs,
  cases: Array<{ test: Abs; run: () => Abs }>,
  dflt?: () => Abs,
): Abs {
  const dvR = litValue(disc);
  // 「是否字面量」必须看 ok：lit(undefined) 的 value 就是 undefined，
  // 用 value !== undefined 当门闩会让 case undefined 永不精确命中。
  if (dvR.ok) {
    for (let k = 0; k < cases.length; k++) {
      const c = cases[k]!;
      const tvR = litValue(c.test);
      if (!tvR.ok) {
        // 非字面量 case 测试 ⇒ 命中与否不可判定 ⇒ 分叉（Bug 241）
        return switchForked(cases, dflt, k, dvR.value, new Map());
      }
      // switch case 匹配是严格相等（===）：NaN 不匹配 NaN case；0 与 -0 互配。
      // Object.is 是 SameValue（NaN 相等），会假匹配 NaN case（假精确）。
      if (tvR.value === dvR.value) return asAbsVal(c.run());
    }
    return dflt ? asAbsVal(dflt()) : undef();
  }

  const exits = loopExitsAls.getStore();
  // Phase 2：case 测试在臂事务/集合 overlay 之外先求值一次（与旧版
  // `__swEvalAll` 在首臂入口的顺序一致）。测试的堆/集合写落进共享基线；
  // 发射的 test getter 会刷新 `__sw0_*` 引用。NudoThrow 保留为首臂 throw
  // 结果（旧版在首臂 try 之前抛出的同口径）；宿主异常照原样冒泡。
  let preTestThrow: Abs | undefined;
  for (const c of cases) {
    try {
      void c.test;
    } catch (e) {
      if (isNudoThrow(e)) {
        preTestThrow = e.absValue;
        break;
      }
      throw e;
    }
  }
  const arms = beginSwitchArms();
  const runArm = arms.run;
  const results: ForkArm[] = [];
  let skippedFirst = false;
  try {
    // 共享 body（case 1: case 2: …）只执行一次，避免非幂等副作用被放大
    const seenRuns = new Set<() => Abs>();
    for (const c of cases) {
      if (seenRuns.has(c.run)) continue;
      seenRuns.add(c.run);
      if (preTestThrow !== undefined && !skippedFirst) {
        skippedFirst = true;
        // 旧版首臂 thunk 在求值 case 测试时抛 NudoThrow：runForkArm 记录
        // throw-exit 并返回 throw 臂；此处保持同一副作用口径。
        pushThrowExit(preTestThrow);
        enterPromiseForkArm();
        try {
          notePromiseForkExit(currentPromiseSettleArm());
        } finally {
          leavePromiseForkArm();
        }
        results.push({ kind: "throw", v: preTestThrow });
        continue;
      }
      results.push(runArm(c.run));
    }
    if (dflt) {
      if (!seenRuns.has(dflt)) results.push(runArm(dflt));
    } else if (!literalCaseCoverage(disc, cases)) {
      // 隐式 no-match 臂：全 case 不命中时 fall-through（P0-2）。
      // N5：隐式臂也是替代路径（同 $fork 隐式 else）——executor 内必须占
      // settle 臂 token，否则抽象 disc 全不命中路径被静默丢弃
      // collectYields:false（同 $fork 隐式 else 记 null）——隐式臂无 yield，
      // 不得让它的空收集器把单臂 switch 翻成多臂 join（元素类型降 unknown）。
      // BUG-366：有限字面量域被字面量 case 全覆蓋时 no-match 不可达 ⇒ 不加。
      results.push(runArm(() => undef(), { collectYields: false }));
    }
  } finally {
    arms.finish();
  }
  if (results.length === 0) return undef();

  const throws = results.filter((r): r is { kind: "throw"; v: Abs } => r.kind === "throw");
  // §2.4 方案 B：循环信号臂无语句位值（臂端态已进 loop-leaf 侧信道）
  const nonThrow = results.filter((r) => r.kind !== "throw" && r.kind !== "loop");
  if (nonThrow.length === 0) {
    if (throws.length === 0) return never;
    throw new NudoThrow(throws.map((t) => t.v).reduce((x, y) => joinAbs(x, y)));
  }
  const allRet = nonThrow.every((r) => r.kind === "ret");
  if (allRet) {
    throw new NudoReturn(nonThrow.map((r) => r.v).reduce((a, b) => joinAbs(a, b)));
  }
  // 混合：ret 臂值入 exits 侧信道（恰一次，$fork settle 同口径）；语句位只携带 val 臂值继续
  const retParts = nonThrow.filter((r): r is { kind: "ret"; v: Abs } => r.kind === "ret");
  if (retParts.length > 0) {
    if (!exits) {
      throw new NudoReturn(retParts.map((r) => r.v).reduce((a, b) => joinAbs(a, b)));
    }
    for (const r of retParts) exits.push(r.v);
  }
  const valParts = nonThrow.filter((r) => r.kind === "val").map((r) => r.v);
  if (valParts.length === 0) return undef();
  return valParts.reduce((a, b) => joinAbs(a, b));
}

/**
 * Bug 241：字面量判别式下的**非字面量 case 测试** ⇒ 分叉。
 *
 * 原生 CaseBlock：case 测试是运行时求值的表达式（`case x > 0:`），命中与否
 * 取决于测试值 —— 判别式是字面量（`switch (true)`）并不使测试变字面量。
 * 引擎此前把这类臂当「永不匹配」整条丢弃 ⇒ 臂内返回值从返回域消失
 * ⇒ 签名谎报（少一个分支）+ 契约真实违约被漏报（L1 门禁假绿）。
 *
 * 分叉两路（原生同语义）：
 * - 命中路径：该臂体（`cases[k]`）；
 * - 不命中路径：继续按序匹配后续臂（后续臂也可能是非字面量测试 ⇒ 递归分叉），
 *   全不命中则走 default（无 default ⇒ 隐式 no-match 臂 = undefined）。
 *
 * 两路经 $fork 同构机制合并（集合 side-table 按臂 overlay；臂内
 * NudoReturn/NudoThrow 不冒泡污染兄弟臂）⇒ 返回域 = 两路并集。
 *
 * 共享体（`case a: case b:` 合并出的同一 run）只执行一次（同抽象判别式路径
 * 的 seenRuns 口径）——非幂等副作用不得被分叉放大。
 */
function switchForked(
  cases: Array<{ test: Abs; run: () => Abs }>,
  dflt: (() => Abs) | undefined,
  k: number,
  discValue: unknown,
  cache: Map<() => Abs, ForkArm>,
): Abs {
  const exits = loopExitsAls.getStore();
  const arms = beginSwitchArms();
  const runArm = arms.run;
  /** 已执行过的共享体：复用其结局（不重复执行副作用） */
  const replay = (arm: ForkArm): Abs => {
    if (arm.kind === "ret") throw new NudoReturn(arm.v);
    if (arm.kind === "throw") throw new NudoThrow(arm.v);
    if (arm.kind === "loop") return never;
    return arm.v;
  };
  let a: ForkArm;
  let b: ForkArm;
  try {
    const hit = cases[k]!;
    const cachedHit = cache.get(hit.run);
    a = cachedHit ?? runArm(hit.run);
    if (!cachedHit) cache.set(hit.run, a);
    b = runArm(() => {
      for (let j = k + 1; j < cases.length; j++) {
        const c = cases[j]!;
        const tvR = litValue(c.test);
        if (!tvR.ok) return switchForked(cases, dflt, j, discValue, cache);
        if (tvR.value === discValue) {
          const cached = cache.get(c.run);
          if (cached) return replay(cached);
          return asAbsVal(c.run());
        }
      }
      if (!dflt) return undef();
      const cachedDflt = cache.get(dflt);
      if (cachedDflt) return replay(cachedDflt);
      return asAbsVal(dflt());
    });
  } finally {
    arms.finish();
  }
  return settleForkArms(a, b, exits);
}


// throws
// --- throws ---

/** transpile `throw x` → `$throw(x)` */
export function $throw(v: Abs): never {
  throw new NudoThrow(v);
}

/**
 * fork 臂是否以控制流退出（return / throw）。
 * 生成代码用此决定 continue-path free-write 标志：退出臂的写
 * 不得污染 join 后的 continue 绑定。
 */
export function $isForkExit(e: unknown): boolean {
  return isNudoReturn(e) || isNudoThrow(e);
}

/**
 * catch 参数：从 NudoThrow 取出 Abs；宿主 Error 补 name/message；否则 unknown。
 *
 * Bug 211：**控制流信号（break / continue）不是异常**——原生里 `break` 是
 * 控制流完成值，根本到不了 catch 处理器（catch 体不跑、循环照常退出）。
 * 引擎的循环信号是 Error 子类 ⇒ 会被 catch 接住；此前 catch 体把信号「吃掉」
 * （副作用照跑、循环还不退出）。修法：控制流信号在此**重抛** ⇒ catch 体不执行、
 * 信号透传到循环捕获点（catch 体只吞真异常）。
 */
export function $catchVal(e: unknown): Abs {
  if (isEvalRuntimeAbort(e)) throw e;
  if (isNudoThrow(e)) return e.absValue;
  if (e instanceof NudoLoopSignal) throw e;
  if (e instanceof Error) {
    const name = e.name || "Error";
    const msgAbs: Abs =
      typeof e.message === "string"
        ? abs(
            { k: "prim", type: "string" },
            { op: "lit", value: e.message as unknown as import("../../term.ts").LiteralValue },
            pTrue,
            "exact",
          )
        : abs({ k: "prim", type: "string" }, undefined, undefined, "path");
    return abs(
      {
        k: "brand",
        name,
        shape: objOf({
          name: {
            value: abs(
              { k: "prim", type: "string" },
              { op: "lit", value: name as unknown as import("../../term.ts").LiteralValue },
              pTrue,
              "exact",
            ),
          },
          message: { value: msgAbs },
        }),
      },
      undefined,
      undefined,
      "path",
    );
  }
  return unknown;
}

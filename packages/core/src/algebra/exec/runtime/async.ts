/**
 * async / await / generator 运行时（nullish / typeof / 判别 / 关系守卫的臂
 * 剪影在 runtime/narrow.ts，本文件只为深路径导入者做兼容转出）。
 *
 * 不变量（本文件）：
 * - `$await` 的取值面 = 原生的 adopt 口径：promise 走 eff("promise") 通道
 *   （**双臂** promise 的 rejected 臂不得丢——记入 throw 通道供体内
 *   try/catch 吸收，未被吸收者并入 promise 的 rejected 通道）；**thenable**
 *   （闭对象 + 自有 then 槽）走 PromiseResolve 式采纳（取 then(res, rej)
 *   的 settle 值，不是 thenable 本身）。any/unknown/fn/开对象的采纳面
 *   不可判 → 保持原值（不猜、不用 unknown 掩盖）。
 * - Bug 1052：thenable 采纳的**判定与调用**与 promise 构造面（`Promise.resolve`
 *   / `new Promise(resolve => resolve(thenable))`）**同一套机制**
 *   （`builtins/promise.ts` 的 `thenableAdoption`）——本文件只做 await 面的
 *   语义映射（reject → throw；未 settle → 悬挂）。
 * - 生成器对象是**内部槽对象**：协议方法与 yield 元素的槽标 internal
 *   （枚举面 / 自有面不可见；$get / $in 照常直读直查）。
 * - `yield*` 委托的 `.return(v)` 必须**转发**给委托迭代器（委托的清理
 *   副作用不得整体丢失）。
 */
import type { Abs } from "../../abs.ts";
import { abs, boolLit, confJoin, litValue, strLit, unknown, never, type Confidence, isAbsLike } from "../../abs.ts";
import { joinAbs, objOf, getSlot, type ObjShape } from "../../objects.ts";
import { markFreshInstance } from "../../key/instance-id.ts";
import { absFunction, getFnImpl } from "../../abs-fn.ts";
import { NudoThrow, isNudoThrow, undef, litTruth, asAbsVal, $fnVal, noBody, isNudoReturn, isNudoBreak, isNudoContinue, pushThrowExit, takeThrowExits } from "../../state/runtime-state.ts";
import { pushMayThrowFrame, popMayThrowFrame, flushMayThrowEffects, recordMayThrow, throwPayloadOf, errorTypeAbs, type MayThrowEffect } from "../may-throw.ts";
import { registerGenElements, registerGenDeferred, registerGenDrain, registerGenReplay, genDrainViewOf, userIterOf, fireGenTrigger, registerGenTrigger, copyMatchIterTables, notePendingGen, type GenDeferred } from "../../state/match-iter.ts";
import {
  registerIterForkState,
  adoptIterForkState,
  noteIterTouch,
  iterForkArmActive,
  activeIterForkTokens,
  type IterForkHooks,
} from "../../state/iter-transaction.ts";
import { leqAbs } from "../../leq.ts";
import { noteHeapWrite } from "../../state/heap-barrier.ts";
import { thenableAdoption, queuePromiseMicro, registerPendingPromise, isPendingPromiseShape, onPromiseSettled, flushPromiseWaiters } from "../../builtins/promise.ts";
import {
  currentYieldStack,
  getGenJoinOverride,
  getGenPathSensitive,
  pushYieldCollector,
  popYieldCollector,
  type GenYieldCollector,
  setGenJoinOverride,
  bumpGenPathSensitive,
} from "./control.ts";
import { YIELD_TRY_FINALLY, YIELD_TRY_CATCH, YIELD_FINALLY_YIELDS, YIELD_FINALLY_RETURNS, YIELD_FINALLY_THROWS, YIELD_FINALLY_UNSAFE, YIELD_CATCH_YIELDS, YIELD_CATCH_RETHROWS, YIELD_CATCH_THROWS, YIELD_DELEGATED_GEN } from "../yield-bits.ts";
import { $arr } from "./containers/arr-make.ts";
import { $yieldStarElems } from "./containers/elems.ts";
import { $get } from "./containers/guarded-entry.ts";
export { generatorProtoProtocolMember } from "./generator-proto.ts";
import { $call } from "../call.ts";
import { loopExitsAls } from "../../state/runtime-state.ts";
import { currentEvalStore } from "../../state/eval-store.ts";
import { softFrameActiveAls } from "../../state/exit-stacks.ts";
import { genReturnAtOf, registerGenReturnAt, genThrowAtOf, registerGenThrowAt } from "./gen-return-at.ts";
import {
  genSuspendFrameOf,
  installGenSuspendFrame,
  noteGenSuspendFrameWrite,
  markGenSuspendFrameIterManaged,
  type GenSuspendHooks,
  type GenSuspendFrame,
} from "../../state/gen-suspend-side.ts";

export type { GenSuspendHooks } from "../../state/gen-suspend-side.ts";

export function wrapPromiseAbs(inner: Abs): Abs {
  inner = asAbsVal(inner);
  // R2b：async 调用每次产出新 promise 对象——打新鲜实例标（=== 按
  // 创建事件折 false；别名传播复用同一 Abs 引用不受影响）
  return markFreshInstance(
    abs(
      { k: "eff", eff: "promise", inner },
      undefined,
      undefined,
      confJoin(inner.conf, "path"),
    ),
  );
}

/**
 * Bug 141：拒绝 promise（async generator 的 .throw() 面——原生返拒绝
 * promise，不同步抛）。inner = never（fulfilled 臂不可能），reason 走
 * rejected 通道。
 */
function rejectedPromiseAbs(reason: Abs): Abs {
  return markFreshInstance(
    abs(
      { k: "eff", eff: "promise", inner: never, rejected: asAbsVal(reason) },
      undefined,
      undefined,
      "path",
    ),
  );
}

/**
 * async 函数体包进 thunk，返回值经 wrapPromise。
 * 原生语义：async 函数体 throw 不同步抛出调用点——调用恒返回 promise，
 * 体抛错 ⇒ 确定拒绝（inner=never：fulfilled 臂不可能；rejected 通道携带
 * reason，Bug 36 口径——.catch/两参 then 的 onRejected 实参来源，handled
 * rejection 就地吸收；F2：此前 NudoThrow 直接穿透调用点，被 .catch 处理
 * 的拒绝也变成 caller throw）。宿主异常（引擎自身 bug）照抛。
 *
 * N5：体内任一 await 的 promise 带 unsettled 面（可能永不 settle）→ 函数
 * 结果 promise 同带 unsettled（原生：悬挂的 await 使整函数悬挂——下游
 * 不得折确定 settle / exact 值域声明）。
 */
let awaitUnsettledHit = false;

/**
 * Bug 220：await 的**双臂** promise（fulfilled 臂 + rejected 臂并存——
 * promise executor 内 fork 双臂）——拒绝臂不得静默丢弃：fulfilled 值照常
 * 交付，拒绝臂记入 throw 通道（try/catch 吸收 → catch 臂可达），结果域
 * 是「fulfilled 值 ∪ 拒绝」的并（原生：可能 fulfill 也可能 reject）。
 * 拒绝若**未被体内 try/catch 吸收**（仍在 throw 通道里），由 $async 摘出
 * 并入 promise 的 rejected 通道（原生：拒绝落 promise，不外溢成调用方
 * may-throw）。
 */
const awaitRejectionFrames: Abs[][] = [];

/** 当前 async 帧的 await 拒绝表（无 async 帧 → undefined） */
function currentAwaitRejections(): Abs[] | undefined {
  return awaitRejectionFrames[awaitRejectionFrames.length - 1];
}

/**
 * 摘出「仍挂在 throw 通道里」的 await 拒绝（已被体内 try/catch 吸收的不在
 * 列）——并把其余 throw 通道内容原样放回（不得吞掉别的 may-throw）。
 */
function takePendingAwaitRejections(mine: Abs[]): Abs[] {
  if (mine.length === 0) return [];
  const exits = takeThrowExits();
  // throw 通道不存在时（无 ALS 帧）takeThrowExits 返回临时数组——此时拒绝
  // 也不可能被 try/catch 吸收（无 try 帧即无 catch），一律按未吸收处理。
  const hasChannel = exits === takeThrowExits();
  const pending = hasChannel ? mine.filter((r) => exits.includes(r)) : [...mine];
  if (pending.length === 0) return [];
  const kept = exits.filter((e) => !pending.includes(e));
  exits.length = 0;
  for (const e of kept) exits.push(e);
  return pending;
}

export function $async(thunk: () => Abs): Abs {
  const saved = awaitUnsettledHit;
  awaitUnsettledHit = false;
  // BUG-084：async 体内的 soft may-throw（any 成员读 / any 调用 / ToNumber
  // 强转等）不是**同步抛**——原生只会让返回的 promise 拒绝，调用点从不抛。
  // 此前没有自己的帧，效果直接落到 L2 入口 collector ⇒ `async function
  // f(x){return x.y}` 被 `nudo:entry-may-throw` 假红（同函数显式 throw 反而
  // 被 $async 的 catch 降级成 rejected ⇒ 同 kind 两面结论相反）。
  // 帧内效果随 async 边界消化（promise 拒绝通道的建模另见 rejectedChannel；
  // 这里只保证不冒充同步抛）。
  pushMayThrowFrame();
  // Bug 99：async thunk 自带 try/catch（$catchReturn）是体内 $loopReturn 的
  // 目标边界——终末值进 promise inner，不是外层函数 exits。本地开 loopExits
  // 作用域收抽象循环吸收的早退臂值，并入 thunk 返回值
  // （`while (c) return 5; return 9;` → promise<5 | 9>，不再把返回值漏成
  // 外层幻影 number 臂 promise<9> | 5）。只 scope loopExits——throwExits/
  // tryMarks 维持外层继承（体内 throw 面/soft 帧照常向外建模）。
  let localExits: Abs[] = [];
  const joinInner = (v: Abs): Abs =>
    localExits.length > 0 ? localExits.reduce((a, b) => joinAbs(a, b), v) : v;
  // Bug 220：本帧 await 的拒绝表（未被体内 try/catch 吸收者 → promise 的
  // rejected 通道——原生：拒绝落 promise，不外溢成调用方 may-throw）
  const rejections: Abs[] = [];
  awaitRejectionFrames.push(rejections);
  let pending: Abs[] | undefined;
  const takePending = (): Abs[] => {
    if (pending === undefined) pending = takePendingAwaitRejections(rejections);
    return pending;
  };
  /** 未吸收的 await 拒绝 → promise 的 rejected 通道值（无 → undefined） */
  const rejectedChannel = (): Abs | undefined => {
    const p = takePending();
    if (p.length === 0) return undefined;
    return p.length === 1 ? p[0]! : p.reduce((a, b) => joinAbs(a, b));
  };
  try {
    const r = loopExitsAls.run([], () => {
      try {
        return thunk();
      } finally {
        localExits = loopExitsAls.getStore() ?? [];
      }
    });
    // async 体 return <promise>：原生递归采纳 thenable——体已折
    // eff("promise")（如 `return h()`）直接采纳（inner/拒绝通道随体），
    // 不得再包一层（假嵌套 promise<promise<…>>）。早退臂（localExits）
    // 并入 inner，不是顶层（`while (c) return 5; return h();` →
    // promise<5 | h_inner>，不得折 promise<promise_h | 5>）。
    if (r.shape.k === "eff" && r.shape.eff === "promise") {
      const rej = rejectedChannel();
      if (localExits.length === 0 && !awaitUnsettledHit && rej === undefined) return r;
      const sh = r.shape as {
        k: "eff";
        eff: "promise";
        inner: Abs;
        rejected?: Abs;
        unsettled?: boolean;
      };
      const rejected = sh.rejected !== undefined && rej !== undefined ? joinAbs(sh.rejected, rej) : (sh.rejected ?? rej);
      if (sh.unsettled === true && localExits.length === 0 && rejected === undefined) return r;
      return markFreshInstance(
        abs(
          {
            k: "eff",
            eff: "promise",
            inner: joinInner(sh.inner),
            ...(rejected !== undefined ? { rejected } : {}),
            ...((awaitUnsettledHit || sh.unsettled === true) ? { unsettled: true } : {}),
          },
          undefined,
          undefined,
          r.conf,
        ),
      );
    }
    const rej = rejectedChannel();
    if (awaitUnsettledHit) {
      return markFreshInstance(
        abs(
          { k: "eff", eff: "promise", inner: joinInner(r), ...(rej !== undefined ? { rejected: rej } : {}), unsettled: true },
          undefined,
          undefined,
          confJoin(r.conf, "path"),
        ),
      );
    }
    if (rej !== undefined) {
      // Bug 220：await 的双臂 promise 未被体内 catch 吸收 → promise 双臂
      // （fulfilled 值 ∪ 拒绝），与原生「可能 fulfill 也可能 reject」一致
      return markFreshInstance(
        abs(
          { k: "eff", eff: "promise", inner: joinInner(r), rejected: rej },
          undefined,
          undefined,
          confJoin(r.conf, "path"),
        ),
      );
    }
    return wrapPromiseAbs(joinInner(r));
  } catch (e) {
    if (isNudoThrow(e)) {
      // R2b：确定拒绝的 promise 同为新鲜实例（每次调用新对象）；体内还有
      // 未 settle 的 await 路径 → 拒绝也不确定（悬挂面并存）。若 throw 前
      // 已有早退臂（localExits 非空），fulfill/reject 两路并存——臂值并
      // 入 inner（同函数边界 NudoThrow × joinLoopExits(never) 口径）。
      const rej = rejectedChannel();
      const reason = rej !== undefined ? joinAbs(e.absValue, rej) : e.absValue;
      return markFreshInstance(
        abs(
          {
            k: "eff",
            eff: "promise",
            inner: joinInner(never),
            rejected: reason,
            ...(awaitUnsettledHit ? { unsettled: true } : {}),
          },
          undefined,
          undefined,
          "path",
        ),
      );
    }
    throw e;
  } finally {
    // BUG-084：async 体的 soft may-throw 只让 promise 拒绝，不是调用点同步抛。
    // 帧内效果打标记后**直接交给 collector**（不经外层 try 帧：调用方的
    // try/catch 不能捕获异步拒绝），L2 入口门禁按标记过滤。
    const soft = popMayThrowFrame(false);
    if (soft.length > 0) flushMayThrowEffects(soft.map((e) => ({ ...e, asyncBody: true })));
    // Bug 220：未被吸收的 await 拒绝不得留在 throw 通道（不得外溢成调用方
    // may-throw）——已并入 promise 的 rejected 通道
    takePending();
    awaitRejectionFrames.pop();
    awaitUnsettledHit = saved;
  }
}

/**
 * eff("promise") 形状（**就地**填 inner / rejected / unsettled）。
 *
 * Bug 201：async 体的真挂起路径需要「形状就地持有」——promise Abs 先建
 * （inner 暂 unknown），续体在微任务里跑完后**就地**填 inner ⇒ 消费者
 * 拿到的同一个 Abs 看到终值（与 promise reaction 的 `sh.inner = …` 同款）。
 */
type LivePromiseShape = {
  k: "eff";
  eff: "promise";
  inner: Abs;
  rejected?: Abs;
  unsettled?: boolean;
};

/**
 * Bug 201：async 体的**真挂起**路径（宿主生成器驱动）。
 *
 * 转译侧：async 体（**直接含 await**）编译成宿主生成器 `function*(){…}`，
 * `await x` 发射 `yield x`（挂起点 + 被等待值）。本函数驱动生成器：
 *
 * - **同步段**：跑到第一个挂起点即返回 promise（inner 暂 unknown）⇒
 *   await 之后的语句**不在调用点内联跑完**（原生：恢复点是微任务）。
 * - **续体**：登记到宿主微任务队列（与 promise reaction **同一队列** ⇒
 *   跨 promise 链的先后顺序天然保真——上游 promise 的续体先跑，下游
 *   `await` 恢复时读到的已是上游终值）。
 * - **值域**：续体跑完 ⇒ 就地填 promise 的 inner（终值由续体给出）。
 *
 * 与 `$async(thunk)` 的分工：**无 await 的 async 体**没有挂起点，沿用
 * `$async` 的同步路径（发射产物逐字不变 ⇒ 既有金标零漂移）。
 *
 * Bug 1126：live `$asyncGen` promise 带 **pending 态**（体尚未 settle）与
 * **waiter 列表**（等它 settle 才恢复的 await 恢复点）。
 *
 * **机制共用**（Bug 1148）：pending 判定 + waiter 冲刷抽到
 * `builtins/promise.ts` 的 `pendingPromiseWaiters`（`registerPendingPromise` /
 * `isPendingPromiseShape` / `onPromiseSettled` / `flushPromiseWaiters`）——
 * `Promise.all` 的活通道聚合（元素 settle 后刷新兑现值）与本文件的 await 恢复
 * 点**同一套** pending 机制（不另造第二套）。
 *
 * 键 = promise 的 shape 对象（活通道本体：`inner` 就地填）。每个 `$asyncGen`
 * 调用一个 shape ⇒ 键唯一；WeakMap ⇒ 随 promise 回收，不泄漏。
 *
 * **不挂在 shape 上**：`Shape` 是 `abs.ts` 的公开联合类型（eff 面无 pending
 * 槽），且 waiter 闭包不该进投影 / 指纹面（`absShapeKey` / `shapeKey` 只读
 * `inner`）。
 */
export function $asyncGen(genFn: () => Generator): Abs {
  const shape: LivePromiseShape = { k: "eff", eff: "promise", inner: unknown };
  // Bug 1126：体尚未 settle ⇒ promise 处于 **pending**（await 者登记 waiter，
  // 恢复点排到 settle 之后——原生口径）。pending 机制与 `Promise.all` 活通道
  // 聚合共用（`builtins/promise.ts` 的 pendingPromiseWaiters）。
  const promise = markFreshInstance(abs(shape, undefined, undefined, "path"));
  registerPendingPromise(promise);
  // 体的循环早退臂（loopExits）——与 $async 同口径并入 inner
  const localExits: Abs[] = [];
  // 本帧的 await 拒绝表（未被体内 catch 吸收者 → 结果 promise 的 rejected 通道）
  const rejections: Abs[] = [];

  let it: Generator;
  try {
    it = genFn();
  } catch (e) {
    settleAsyncGen(promise, e, localExits, rejections);
    return promise;
  }
  let first: IteratorResult<unknown>;
  try {
    first = loopExitsAls.run(localExits, () => stepAsyncBody(() => it.next()));
  } catch (e) {
    settleAsyncGen(promise, e, localExits, rejections);
    return promise;
  }
  if (first.done) {
    // 体无挂起点（await 在未走的分支上）→ 同步给值
    settleAsyncGenValue(promise, first.value as Abs, localExits, rejections);
    return promise;
  }
  scheduleAsyncGenResume(it, first.value as Abs, promise, localExits, rejections);
  return promise;
}

/**
 * 登记续体：把「恢复点」排进宿主微任务队列。
 *
 * 被等待值三类（原生口径）：
 * - **promise**：已拒绝 ⇒ 恢复点以 `throw(reason)` 注入（体内 catch 可收）；
 *   带 unsettled 面 ⇒ 结果 promise 标 unsettled（原生：可能永不 settle）；
 *   否则 ⇒ 恢复值 = inner（**活通道**读：注册期捕获的 inner 是 pre-join 态）。
 * - **非 promise**：原生 `await <非 promise>` 也要一个微任务 ⇒ 恢复值 = 原值。
 *
 * Bug 1126：**pending** 的 promise（live asyncGen 体尚未 settle）⇒ 恢复点
 * **排到 settle 之后**再跑（原生：`await p` 的恢复在 p settle 之后）。
 * 否则恢复点与被等待体的续体抢同一队列：callee 有 ≥2 个 await 时，callee 的
 * 第二次续体排在 caller 恢复之后 ⇒ caller 读到占位符 `inner = unknown`。
 */
function scheduleAsyncGenResume(
  it: Generator,
  operand: Abs,
  promise: Abs,
  localExits: Abs[],
  rejections: Abs[],
): void {
  const sh = operand?.shape;
  if (sh && sh.k === "eff" && sh.eff === "promise") {
    const live = sh as LivePromiseShape;
    const resume = () => {
      const rejected = live.rejected;
      // 确定拒绝（fulfilled 臂不可能）：原生 await 拒绝 ⇒ 体内 throw
      // (catch 可吸收)——与 $await 同口径
      if (rejected !== undefined && live.inner.shape.k === "never") {
        if (live.unsettled === true) {
          noteHeapWrite(promise);
          (promise.shape as LivePromiseShape).unsettled = true;
        }
        stepAsyncGen(it, promise, localExits, rejections, () =>
          it.throw(new NudoThrow(rejected)),
        );
        return;
      }
      if (rejected !== undefined) {
        // Bug 220：双臂 promise——拒绝臂**不得丢**：记入 throw 通道（体内
        // catch 吸收 ⇒ catch 臂可达），fulfilled 值照常交付 ⇒ 结果是
        // 「fulfilled 值 ∪ 拒绝」（原生同口径）
        pushThrowExit(rejected);
        rejections.push(rejected);
      }
      if (live.unsettled === true) {
        // 悬挂：原生可能永不恢复 ⇒ 结果 promise 带 unsettled 面
        noteHeapWrite(promise);
        (promise.shape as LivePromiseShape).unsettled = true;
      }
      stepAsyncGen(it, promise, localExits, rejections, () => it.next(live.inner));
    };
    if (isPendingPromiseShape(live)) {
      // Bug 1126：被等待的 promise 尚未 settle ⇒ 恢复点排到 **settle 之后**
      onPromiseSettled(operand, resume);
      return;
    }
    queuePromiseMicro(resume);
    return;
  }
  // 非 promise：原生 await 非 promise 也要一个微任务；thenable 走
  // PromiseResolve 式的采纳（取 then(res, rej) 的 settle 值——Bug 221）
  queuePromiseMicro(() => {
    let adopted: Abs | undefined;
    try {
      adopted = adoptThenable(operand);
    } catch (e) {
      // 采纳期抛错（then 不可调用 / then 体抛）⇒ 恢复点以 throw 注入
      stepAsyncGen(it, promise, localExits, rejections, () => it.throw(e));
      return;
    }
    stepAsyncGen(it, promise, localExits, rejections, () => it.next(adopted ?? operand));
  });
}

/** 推进一步（恢复）；又遇挂起点 ⇒ 继续排队 */
/** 单步 async 体执行：soft may-throw 标记为 promise 拒绝（不同步抛） */
function stepAsyncBody<T>(step: () => T): T {
  pushMayThrowFrame();
  try {
    return step();
  } finally {
    const soft = popMayThrowFrame(false);
    if (soft.length > 0) flushMayThrowEffects(soft.map((e) => ({ ...e, asyncBody: true })));
  }
}

function stepAsyncGen(
  it: Generator,
  promise: Abs,
  localExits: Abs[],
  rejections: Abs[],
  step: () => IteratorResult<unknown>,
): void {
  let res: IteratorResult<unknown>;
  try {
    // BUG-084：generator 驱动的 async 体每一步都在自己的 may-throw 帧里跑
    // （生成器对象把体 soft 效果延迟到消费点重放 ⇒ 不隔离就冒充调用方
    // 同步抛；after-await 的成员读曾是假红）。
    res = loopExitsAls.run(localExits, () => stepAsyncBody(step));
  } catch (e) {
    settleAsyncGen(promise, e, localExits, rejections);
    return;
  }
  if (res.done) {
    settleAsyncGenValue(promise, res.value as Abs, localExits, rejections);
    return;
  }
  scheduleAsyncGenResume(it, res.value as Abs, promise, localExits, rejections);
}

/**
 * 体终值落地：就地填 promise 的 inner。
 *
 * async 体 return <promise>：原生递归采纳 thenable（体已折 eff(promise)）
 * ⇒ 直接采纳其 inner（不得包第二层 promise<promise<…>>）。
 *
 * Bug 1126：被采纳的 promise **尚未 settle**（pending）⇒ 本 promise 的兑现值
 * 待其 settle 后落地（原生：async 体 return promise ⇒ 递归采纳其兑现值 ⇒
 * 本 promise 的 settle 时刻 = 被采纳 promise 的 settle 时刻）。本 promise 保持
 * pending——抢跑 settle 会让调用方读到占位符 `inner = unknown`。
 */
function settleAsyncGenValue(
  promise: Abs,
  value: Abs,
  localExits: Abs[],
  rejections: Abs[],
  carriedRejected?: Abs,
): void {
  const sh = promise.shape as LivePromiseShape;
  const v = value ?? unknown;
  // 未被体内 catch 吸收的 await 拒绝 → 结果 promise 的 rejected 通道
  // (原生：拒绝落 promise，不外溢成调用方 may-throw)
  // 延后 settle（Bug 1126）时：拒绝面在**延后前**已取走并随参数带下来
  // （体已跑完 ⇒ try/catch 吸收判定已终局 ⇒ 取一次即可）。
  const pending = carriedRejected !== undefined ? [] : takePendingAsyncGenRejections(rejections);
  const pendingJoined =
    carriedRejected !== undefined
      ? carriedRejected
      : pending.length > 0
        ? pending.reduce((a, b) => joinAbs(a, b))
        : undefined;
  if (v.shape?.k === "eff" && v.shape.eff === "promise") {
    const vs = v.shape as LivePromiseShape;
    if (isPendingPromiseShape(vs)) {
      // Bug 1126：被采纳的 promise 尚未 settle ⇒ 本 promise 保持 pending，
      // settle 排到它 settle 之后（原生：async 体 return promise ⇒ 递归采纳）。
      onPromiseSettled(v, () =>
        settleAsyncGenValue(promise, v, localExits, rejections, pendingJoined),
      );
      return;
    }
    noteHeapWrite(promise);
    sh.inner = vs.inner;
    const rejected =
      vs.rejected !== undefined && pendingJoined !== undefined
        ? joinAbs(vs.rejected, pendingJoined)
        : (vs.rejected ?? pendingJoined);
    if (rejected !== undefined) sh.rejected = rejected;
    if (vs.unsettled === true) sh.unsettled = true;
    promise.conf = confJoin(vs.inner.conf, "path");
    flushPromiseWaiters(promise);
    return;
  }
  const joined =
    localExits.length > 0 ? localExits.reduce((a, b) => joinAbs(a, b), v) : v;
  noteHeapWrite(promise);
  sh.inner = joined;
  if (pendingJoined !== undefined) sh.rejected = pendingJoined;
  promise.conf = confJoin(joined.conf, "path");
  flushPromiseWaiters(promise);
}

/**
 * 摘出「仍挂在 throw 通道里」的 await 拒绝（已被体内 catch 吸收的不在
 * 列）——并把其余 throw 通道内容原样放回（不得吞掉别的 may-throw）。
 * 与 $async 的 takePendingAwaitRejections 同口径。
 */
function takePendingAsyncGenRejections(mine: Abs[]): Abs[] {
  if (mine.length === 0) return [];
  const exits = takeThrowExits();
  const pending = mine.filter((r) => exits.includes(r));
  if (pending.length === 0) return [];
  const kept = exits.filter((e) => !pending.includes(e));
  exits.length = 0;
  for (const e of kept) exits.push(e);
  return pending;
}

/**
 * 体抛错 / 早退的落地口径：
 * - NudoThrow ⇒ promise **确定拒绝**（inner = never：fulfilled 臂不可能；
 *   reason 走 rejected 通道）。
 * - NudoReturn ⇒ 早退值即返回值（原生：async 体的 return 是返回值，不是异常）。
 * - 宿主异常（引擎自身缺陷）照抛——不得静默折成拒绝。
 */
function settleAsyncGen(
  promise: Abs,
  e: unknown,
  localExits: Abs[],
  rejections: Abs[],
): void {
  const sh = promise.shape as LivePromiseShape;
  if (isNudoThrow(e)) {
    noteHeapWrite(promise);
    sh.inner = never;
    const pending = takePendingAsyncGenRejections(rejections);
    sh.rejected =
      pending.length > 0
        ? joinAbs(e.absValue, pending.reduce((a, b) => joinAbs(a, b)))
        : e.absValue;
    promise.conf = "path";
    // Bug 1126：settle ⇒ 冲刷 waiter（await 恢复点排到 settle 之后）
    flushPromiseWaiters(promise);
    return;
  }
  if (isNudoReturn(e)) {
    settleAsyncGenValue(promise, e.absValue, localExits, rejections);
    return;
  }
  // 宿主异常（引擎自身缺陷）：promise 不 settle（内层仍是占位符 unknown ⇒
  // fail-closed）。但**冲刷 waiter**——否则等待者永久悬挂（引擎不该因自身
  // 缺陷把整条 await 链挂死）；恢复者读到的是占位符 unknown（保守值）。
  flushPromiseWaiters(promise);
  throw e;
}

/**
 * Bug 221：thenable 采纳——`await` 一个带 then 成员的非 promise 值时，
 * 原生走 PromiseResolve 式的采纳（取 v.then(res, rej) 的结果），引擎
 * 此前把 thenable 对象本身当成待决值（声明出与原生互斥的具体类型）。
 *
 * **Bug 1052**：采纳的**判定与调用**复用 promise 面的同一套机制
 * （`builtins/promise.ts` 的 `thenableAdoption`——Promise 构造器 / 静态
 * resolve 的 thenable 采纳与本面同款），不再各写一套。
 *
 * 只对「闭对象 + 自有 then 槽」判定为**确定** thenable（thenableRiskOf 同
 * 口径：any/unknown/fn/open obj 的采纳面不可判 → 不走本路径，保持原值）。
 */
function adoptThenable(v: Abs): Abs | undefined {
  const ad = thenableAdoption(v);
  switch (ad.kind) {
    case "noThen":
    case "undecidable":
      // 确定非 thenable / 采纳面不可判 → 保持原值（不猜、不用 unknown 掩盖）
      return undefined;
    case "thenNotCallable":
      // 原生：then 不可调用 → await 抛 TypeError（PromiseResolve 的 then 步骤）
      throw new NudoThrow(errorTypeAbs("TypeError"));
    case "pending":
      // then 未 settle → 原生 promise 悬挂（await 永挂）
      awaitUnsettledHit = true;
      return unknown;
    case "settled":
      if (ad.rejected !== undefined) throw new NudoThrow(ad.rejected);
      return ad.resolved;
  }
}

/** await → 解包 eff("promise") */
export function $await(v: Abs): Abs {
  // 确定拒绝的 promise：await 在等待体内抛 reason（原生 reject → await
  // throw）。不解包 never（否则 `await h(); return x` 折假精确 resolved 值
  // ——原生整链拒绝）；try/catch 内由既有 catch 机制吸收。
  if (v.shape.k === "eff" && v.shape.eff === "promise") {
    const sh = v.shape as { inner: Abs; rejected?: Abs; unsettled?: boolean };
    if (sh.inner.shape.k === "never" && sh.rejected !== undefined) {
      // N5：拒绝路径 await throw，但悬挂路径原生不抛——面并入外层 async
      if (sh.unsettled === true) awaitUnsettledHit = true;
      throw new NudoThrow(sh.rejected);
    }
    // Bug 220：双臂 promise——拒绝臂进 throw 通道（try/catch 可吸收 →
    // catch 臂可达），fulfilled 值照常交付（两臂并集）
    if (sh.rejected !== undefined) {
      pushThrowExit(sh.rejected);
      currentAwaitRejections()?.push(sh.rejected);
    }
    // N5：值域保持 inner（产出时即该值），悬挂面记入外层 async 结果
    if (sh.unsettled === true) awaitUnsettledHit = true;
    return sh.inner;
  }
  // Bug 221：thenable 采纳（非 promise 值带 then 成员）
  const adopted = adoptThenable(v);
  if (adopted !== undefined) return adopted;
  return v;
}

// --- 生成器 ---
// 生成器收集态（currentYieldStack / get|setGenJoinOverride / genPathSensitive
// 计数 accessor）经文件前部 import 自 control.ts（fork 隔离用；作用域化槽）

/** GeneratorFunction 构造器 brand（g().constructor）——原生 name 是 "" */
let generatorCtorCache: Abs | undefined;
function generatorFunctionCtor(): Abs {
  if (!generatorCtorCache) {
    generatorCtorCache = abs(
      {
        k: "brand",
        name: "GeneratorFunction",
        shape: objOf({ name: { value: strLit("") } }),
        ctor: true,
      },
      undefined,
      undefined,
      "exact",
    );
  }
  return generatorCtorCache;
}

/** 生成器 next()/return() 结果：{value, done} 对象（Bug 22） */
function genIterResult(value: Abs, done: boolean): Abs {
  return abs(
    {
      k: "obj",
      slots: {
        value: { value },
        done: { value: boolLit(done) },
      },
    },
    undefined,
    undefined,
    "exact",
  );
}

/**
 * 生成器对象（Bug 22）：带迭代器协议面的对象 Abs——
 * - `next`/`return`/`throw` 方法槽（typeof → "function"），next 按调用序
 *   折 {value, done}（字面量 yield 序列首调用 → {value: y0, done: false}、
 *   耗尽 → {value: undefined, done: true}）；return(x) → {value: x, done:
 *   true}；throw(e) → 抛 e。
 * - `constructor` → GeneratorFunction brand（g().constructor.name → ""）。
 * - @@iterator 槽 + 元素侧表——for-of / [...g()] / Array.from / yield* /
 *   数组解构经既有迭代路径按序精确展开（迭代路径从侧表取出元素域，不回归）。
 *
 * Bug 240：**不再有数字下标槽**（原生生成器对象没有任何自有可枚举属性——
 * g[0] 恒 undefined、"0" in g 恒 false、Object.keys/gOPN/for-in 恒空）；
 * 协议方法装 internal 槽（枚举面不可见、$get/$in 照常）。
 *
 * Bug 53：`els` 是**类型面**元素列表（$arr >cap widen 后的单代表元素，
 * 形状槽/签名展示用）；`full` 是收集到的完整 yield 序列——next()/done
 * 与元素侧表按 full 推进，>8 yield 不再截断成单元素流。
 * Bug 54：`live` 是侧表消费视图（registerGenDrain 注册），next() 推进
 * 时同步收缩；迭代消费（spread/for-of/…）经 registerGenDrain 排空——
 * 消费后生成器 done（native 迭代协议耗尽语义）。
 * Bug 52：`ctxs[i]` = 第 i 个 yield 点的 try 上下文位（YIELD_TRY_FINALLY /
 * YIELD_TRY_CATCH + finalizer 静态事实 YIELD_FINALLY_YIELDS/RETURNS + R1a
 * catch 静态事实 YIELD_CATCH_RETURNS/YIELDS/RETHROWS）。
 * eager 快照模型下无挂起帧可恢复：.return(v) 挂在 try/finally 内的 yield
 * 上时按 finalizer 事实分级——仅副作用 → v 精确透传；含 return → 值并
 * unknown（done 恒 true）；含 yield → 值并 unknown 且 done 并 boolean、
 * 续体不可判（poisoned）。.throw(e) 挂在 try/catch 内的 yield 上时被吸收
 * （catch 体收集期未执行、续体不可判）→ {value: unknown, done: boolean}
 * + may-throw（catch 可重抛），不再定值抛出；R1a：catch 事实 + 收集序列
 * 可判「吸收必完成」（catch 无 yield、重抛不被外层 catch 二次吸收、挂起点
 * 后无剩余 yield）时 done 折 true（值域保持 unknown）；无 finally/catch 的
 * 挂起点保持原生精确（.return(v) → v，.throw(e) → 抛 e）。poisoned 后 next()
 * 给 {value: unknown, done: boolean}。
 * R1b：exact = 收集序列是线性（非路径敏感）——drain 视图带 exact 位，
 * 消费端（spread/Array.from/解构 rest）重组数组时越 TUPLE_LITERAL_CAP
 * 出 exact 元组（形状面 widened 的 els 槽不受影响）。
 */
// Bug 83：生成器 @@iterator 槽——原生 %GeneratorPrototype%[Symbol.iterator]
// 是自返方法（function(){ return this; }）：调用返回接收者自身
//（it[Symbol.iterator]() === it 折 true），经槽再入
//（it[Symbol.iterator]().next() / [...it[Symbol.iterator]()]）复用本生成器
// 协议面，不再定抛。实现为**每生成器闭包捕获**（与 next/return/throw 的
// 每对象闭包同口径）：计算符号键成员调用（it[Symbol.iterator]()）经
// transpile 投影 $call($get(it,"@@iterator"), [])——接收者不进 $call，
// apply 兜底回指捕获的生成器对象；.call/.apply/.bind 走 $invoke 的
// call 分支，thisVal 通道正确（thisVal 优先——it[Symbol.iterator].call(o)
// 原生返 o）。槽值单次驻留（makeGenObject 局部 const）——重复读
// it[Symbol.iterator] === it[Symbol.iterator] 同 ref 折 true。
function genSelfIteratorFn(g: Abs): Abs {
  return absFunction([], {
    body: noBody,
    apply: (_args: Abs[], thisVal?: Abs) => thisVal ?? g,
  }, { ctor: false });
}
/**
 * Bug 141：async generator 协议面——@@asyncIterator 自返方法（原生
 * %AsyncGeneratorPrototype%[Symbol.asyncIterator] 是 function(){ return
 * this; }——与同步面的 @@iterator 同款自返语义，故复用同一闭包）与
 * @@toStringTag = "AsyncGenerator"（Object.prototype.toString 折
 * "[object AsyncGenerator]"）。同步生成器不装 @@asyncIterator（原生
 * async generator 不可 for-of 迭代——只有 @@asyncIterator 面）。
 */
/**
 * Bug 229：生成器体的 `yield*` 委托记录（按体执行序）——`.return(v)` 转发
 * 需要知道「当前挂起点委托给谁」。$gen 压一份本帧委托表，$yieldStar 记入
 * （起始 yield 下标 + 并出元素数 + 委托对象 + 并出的元素）。
 */
interface GenDelegation {
  /** 委托元素在收集序列（full）里的起始下标 */
  start: number;
  /** 委托并出的元素数 */
  count: number;
  /** 委托对象（生成器对象 / 用户 iterable） */
  delegate: Abs;
  /** 委托并出的元素（下标漂移校验用——fork 合并后下标失配 → 不转发） */
  els: Abs[];
}
function genDelegationStack(): GenDelegation[][] {
  return currentEvalStore().genDelegationStack as GenDelegation[][];
}

/**
 * A1 步骤 4（2026-11-07）：**挂起点绑定回放**。
 *
 * 结构约束：引擎的生成器体是普通 thunk，分支/循环臂是宿主箭头（`$fork` /
 * `$whileSeq` / `$for`…）——真 `yield` 落进箭头是 SyntaxError，且抽象 fork
 * 一次跑完双臂、无法只停在其中一臂 ⇒ §5.4 设想的「把体降成真 JS
 * generator」在本内核里不是局部改造（见 generator-laziness.md 步骤 4
 * 记录）。本步不改体执行时序（仍一次跑完，步骤 3 不变量保留），而是把
 * **外层自由写绑定**在每个 `$yield` 处的取值记成时间轴，消费推进到第 k
 * 个 yield 时把绑定回放到 `timeline[k-1]` ⇒ native 的「首个 yield 之后
 * 的写尚未发生」在**值面**精确复现（Bug 212 c3/c4 的 `1` / `"a"`）。
 *
 * 转译侧（`genSuspendTail`）传入 capture/restore 两个闭包；Phase 2 起捕获用
 * `$snap`（惰性 COW，写屏障在可达写前物化）共享 memo，restore 用共享 memo
 * `$copy` 写回活绑定（时间轴快照保持不可变、const 别名组身份不分裂）。
 * `timeline[k-1]` 是第 k
 * 个挂起点，**最后一格是终态**（体跑完、步骤 1 的 finally join 已折回）
 * ⇒ `next()` 耗尽 / 迭代 drain 推进到 `full.length + 1`，不会把「最后一个
 * yield 之后的写」wrong-exact 抹掉。回放是**单调推进**（`lastApplied`）；
 * `.return()` / `.throw()` 落在未启动生成器上时不推进（原生体根本不跑）。
 *
 * sound 守卫：路径敏感（fork 臂序列是 join 而非线性时间轴）、体内延迟异常、
 * `yield*` 委托三类形态下整帧 `enabled = false` ⇒ 严格回退到步骤 1 的
 * `join(事前, 事后)` 过近似，不产「自信的错值」。
 */
/**
 * 体执行期间的帧栈（同步配对）。**每次 `collectGenBody` 都必须压一格**，
 * 无钩子时压 `undefined` 作隔离哨兵——否则嵌在外层生成器体里创建并消费的
 * 内层生成器，其 `$yield` 会读到栈顶的外层帧并把快照错记进外层时间轴
 * （`exec-generator-consumption` 的 inner `.return(77)` 钉住过该污染）。
 */
function genSuspendStack(): Array<GenSuspendFrame | undefined> {
  return currentEvalStore().genSuspendStack as Array<GenSuspendFrame | undefined>;
}

/**
 * A1 步骤 4 真挂起：宿主生成器 live 驱动的共享状态。
 * 协议方法闭包与触发器共享同一份状态；`finalize`/`replay` 由
 * `makeGenObject` 装配（需要访问其闭包内的 protocol 状态）。
 */
interface GenLiveState {
  full: Abs[];
  live: Abs[];
  factory: () => Generator;
  hooks?: GenSuspendHooks;
  finalize?: (target: Abs, forDrain: boolean) => void;
  replay?: () => void;
}

/**
 * A1 · fallback 生成器体的**按 yield 段效果时间轴**（宿主生成器不可用的
 * 体：分支/循环/try / yield* / async generator）。eager 收集执行体时，在每个
 * `$yield` / `$yieldStar` 边界把已记录的 soft may-throw 效果转存到当前
 * 段号（= 已产出 yield 数）桶；消费推进到第 k 段时才 surface。
 *
 * 安全边界：
 * - yield 落在 try 软帧内 / 无法确认帧栈时 `forceFirst` ⇒ 全部效果保守
 *   归到首段（旧口径：首消费点 surface，sound overapprox）；
 * - 路径敏感（多臂 fork join 序列）在 collectGenBody 收口时整体归首段；
 * - 显式 throw 记录 `throwAt` 段号（线性体 = 抛出前已产出 yield 数）。
 */
interface GenEffectFrame {
  ys: GenYieldCollector;
  baselineSoft: number | undefined;
  buckets: MayThrowEffect[][];
  forceFirst: boolean;
}
function genEffectStack(): Array<GenEffectFrame | undefined> {
  return currentEvalStore().genEffectStack as Array<GenEffectFrame | undefined>;
}
function noteGenEffectBoundary(): void {
  const effectStack = genEffectStack();
  const f = effectStack[effectStack.length - 1];
  if (!f) return;
  const active = softFrameActiveAls.getStore();
  if (f.baselineSoft === undefined || active === undefined || active.length !== f.baselineSoft) {
    f.forceFirst = true;
    return;
  }
  const stack = currentYieldStack();
  const top = stack[stack.length - 1];
  let seg = f.ys.els.length;
  if (top && top !== f.ys) {
    // 隔离叉臂收集器：该臂挂起点在本路径上的段号 = 主序列已有 + 本臂已有。
    seg = f.ys.els.length + top.els.length;
  }
  const effs = popMayThrowFrame(false);
  pushMayThrowFrame();
  if (effs.length > 0) {
    let bucket = f.buckets[seg];
    if (!bucket) f.buckets[seg] = bucket = [];
    bucket.push(...effs);
  }
}

/** `$yield` / `$yieldStar` 的挂起点标记：记录此刻外层绑定状态。 */
function noteGenSuspendPoint(count = 1): void {
  const stack = genSuspendStack();
  const f = stack[stack.length - 1];
  if (!f) return;
  noteGenSuspendFrameWrite(f);
  const snap = f.hooks.capture();
  for (let i = 0; i < count; i++) f.timeline.push(snap);
}

/**
 * ABS-13 护栏（方案 C）：abrupt completion（`.return()` / `.throw()`）会执行
 * 外围 `finally`，但 eager 模型的外层绑定停在**挂起点快照**上（finalizer 的
 * 副作用只体现在终态格）⇒ 直读可能得到 native 不可能的值（wrong-exact，
 * 例：`try { yield } finally { cleaned = true }` 后读到 `false`）。
 *
 * 这里把「当前挂起点快照」与「终态格」逐绑定 `join`（sound 过近似），并封锁
 * 后续时间轴回放（lastApplied → 终态）；精确重放 finalizer 属 ABS-13 方案 A
 * （需 finalizer thunk），另行立项。
 */
function joinGenSuspendTerminal(g: Abs | undefined): void {
  if (!g) return;
  const f = genSuspendFrameOf(g);
  if (!f || !f.enabled || f.timeline.length === 0) return;
  const term = f.timeline[f.timeline.length - 1]!;
  const cur = f.lastApplied > 0 ? f.timeline[f.lastApplied - 1] : undefined;
  const merged =
    cur === undefined ? term.slice() : term.map((v, i) => joinAbs(v, cur[i]!));
  noteHeapWrite(g);
  noteGenSuspendFrameWrite(f);
  f.lastApplied = f.timeline.length;
  f.hooks.restore(merged);
}

/** 消费推进到第 k 个 yield：把外层绑定单调回放到该挂起点。 */
function applyGenSuspend(g: Abs | undefined, k: number): void {
  if (!g || k <= 0) return;
  const f = genSuspendFrameOf(g);
  if (!f || !f.enabled || k <= f.lastApplied || k > f.timeline.length) return;
  noteHeapWrite(g);
  noteGenSuspendFrameWrite(f);
  f.lastApplied = k;
  f.hooks.restore(f.timeline[k - 1]!);
}

/**
 * 生成器对象（Bug 22）：带迭代器协议面的对象 Abs——
 * - `next`/`return`/`throw` 方法槽（typeof → "function"），next 按调用序
 *   折 {value, done}（字面量 yield 序列首调用 → {value: y0, done: false}、
 *   耗尽 → {value: undefined, done: true}）；return(x) → {value: x, done:
 *   true}；throw(e) → 抛 e。
 * - `constructor` → GeneratorFunction brand（g().constructor.name → ""）。
 * - 元素面（yield 值）**不进属性面**——只经 next()/迭代协议交付。
 *
 * Bug 240：生成器对象是**内部槽对象**——原生**没有任何自有可枚举属性**
 * （Object.keys / Object.getOwnPropertyNames / for-in 恒空；"0" in g 恒
 * false；g[0] 恒 undefined）。协议方法装 **internal 槽**（$get/$in 直读
 * 直查照常，枚举面 / 自有面不可见）；yield 元素不再落数字下标槽。
 */
type GenCatchReplayEntry = readonly [((err: Abs) => void) | undefined, number];
type GenCatchReplaySpec = GenCatchReplayEntry | readonly GenCatchReplayEntry[];

function normalizeCatchReplay(
  spec: GenCatchReplaySpec | undefined,
): readonly GenCatchReplayEntry[] | undefined {
  if (spec === undefined) return undefined;
  const first = spec[0];
  if (Array.isArray(first)) {
    const chain = (spec as readonly GenCatchReplayEntry[]).filter(
      (e): e is GenCatchReplayEntry => Array.isArray(e),
    );
    return chain.length > 0 ? chain : undefined;
  }
  if (spec.length === 2 && typeof spec[1] === "number") {
    return [spec as GenCatchReplayEntry];
  }
  return undefined;
}

function makeGenObject(
  els: Abs[],
  conf: Confidence,
  retValIn: Abs,
  deferred: GenDeferred | undefined,
  fullIn: Abs[],
  ctxs: number[],
  exact = false,
  /** Bug 141：async generator 模式——迭代结果 promise 交付 + async 面槽 */
  asyncMode = false,
  /** Bug 229：体内 yield* 委托记录（.return(v) 转发用） */
  delegations: GenDelegation[] = [],
  /** ABS-13 A：每个 yield 点的活动 finalizer thunk（外→内；可为空） */
  finals: ReadonlyArray<readonly (() => void)[]> = [],
  /** A1 步骤 4：宿主生成器真挂起 live 驱动（可选） */
  liveState?: GenLiveState,
  /** Per-yield active catch write sets (outer→inner; used by fallback .throw). */
  catchWrites: ReadonlyArray<readonly string[]> = [],
  /** Per-yield active catch replay chain (outermost→innermost). */
  catchReplays: ReadonlyArray<
    readonly (readonly [((err: Abs) => void) | undefined, number])[] | undefined
  > = [],
  /** Per-yield flag: delegate `yield*` is in a provably terminal tail. */
  starTailSafe: readonly boolean[] = [],
  /** Per-yield flag: delegate `yield*` has a pure/constant continuation. */
  starResumeSafe: readonly boolean[] = [],
): Abs {
  // A1 步骤 2 旁路补齐（2026-11-06）：协议三方法读的是闭包 `full`，
  // 不经过 `match-iter.ts` 的 7 个读出面。给它们也接上「该跑了」触发点
  // ⇒ 步骤 3 若接线，首消费点无论走 `next()` / `.return()` / `.throw()`
  // 都能触发体。生产侧**不登记任何触发器** ⇒ 这里恒为 WeakMap miss，
  // 值面逐字不变（回归钉 `gen-trigger-protocol-faces.test.ts`）。
  let genSelf: Abs | undefined;
  const fireOnce = (): void => {
    if (genSelf) fireGenTrigger(genSelf);
  };
  const state = { i: 0, done: false, poisoned: false };
  /** A1 fallback 效果时间轴：已 surface 到的段号（-1 = 尚未 surface）。 */
  let softSurfaced = -1;
  const full: Abs[] = liveState ? liveState.full : fullIn;
  let retVal: Abs = retValIn;
  const live: Abs[] = liveState ? liveState.live : [...full];
  const iterResultUnknown = (): Abs =>
    joinAbs(genIterResult(unknown, true), genIterResult(unknown, false));
  // Bug 141：async generator——迭代结果经 promise 交付（原生 next() 返
  // promise<iterResult>）
  const deliver = (v: Abs): Abs => (asyncMode ? wrapPromiseAbs(v) : v);
  /**
   * A1 步骤 4 真挂起驱动：宿主生成器每次 `next()` 只执行一段（到下个
   * yield / 返回 / 抛错）。may-throw 效果按**段号**记进 `liveSoft`，显式
   * 异常按段号记进 `liveThrow`；只有消费推进到该段时才 surface（may-throw
   * 重记 / 异常同步抛）⇒ 非绑定类副作用的时序与 native 对齐。
   */
  let hostGen: Generator | undefined;
  let liveStarted = false;
  let liveFinished = false;
  let liveClosed = false;
  let liveRanAhead = false;
  let liveSeg = 0;
  const liveSoft: MayThrowEffect[][] = [];
  const liveThrow = new Map<number, Abs>();
  let liveSurfaced = -1;
  let livePre: Abs[] | undefined;
  /** 生成器体函数级早退栈（与 collectGenBody 的 loopExitsAls.run 同口径；
   * 跨 next() 段持久，`$switch`/`$fork` 抽象 return 臂的值并回终末返回域）。 */
  const liveExits: Abs[] = [];
  const liveFinalRet = (rv: Abs): Abs =>
    liveExits.length > 0 ? liveExits.reduce((a, b) => joinAbs(a, b), rv) : rv;
  const liveFrame: GenSuspendFrame | undefined =
    liveState && liveState.hooks
      ? { hooks: liveState.hooks, timeline: [], enabled: true, lastApplied: 0 }
      : undefined;
  const liveActivate = (): void => {
    if (liveStarted || !liveState) return;
    liveStarted = true;
    hostGen = liveState.factory();
    if (liveFrame) {
      livePre = liveFrame.hooks.capture();
      if (genSelf) installGenSuspendFrame(genSelf, liveFrame);
    }
  };
  const liveAdvanceOne = (): void => {
    if (!liveState || liveFinished) return;
    liveActivate();
    const k = liveSeg;
    pushMayThrowFrame();
    let soft: MayThrowEffect[] = [];
    let done = false;
    let val: unknown;
    let threw: Abs | undefined;
    let ctrl: unknown;
    try {
      // 每次段执行都必须压帧（无钩子时压 undefined 哨兵）——否则嵌在外层
      // 静态收集帧里的内层 live 生成器，其 `$genYield` 会把内层挂起点快照
      // 错记进外层时间轴（与外层 collectGenBody 的哨兵隔离开关同款）。
      genSuspendStack().push(liveFrame);
      try {
        const r = loopExitsAls.run(liveExits, () => hostGen!.next());
        done = r.done === true;
        val = r.value;
      } finally {
        genSuspendStack().pop();
      }
    } catch (e) {
      if (isNudoReturn(e)) {
        done = true;
        val = (e as { absValue?: Abs }).absValue ?? undef();
      } else if (isNudoBreak(e) || isNudoContinue(e)) {
        ctrl = e;
      } else {
        threw = throwPayloadOf(e);
      }
    } finally {
      soft = popMayThrowFrame(ctrl !== undefined);
    }
    if (ctrl !== undefined) throw ctrl;
    liveSoft[k] = soft;
    liveSeg = k + 1;
    if (threw !== undefined) {
      liveThrow.set(k, threw);
      liveFinished = true;
    } else if (done) {
      liveFinished = true;
      retVal = liveFinalRet(asAbsVal(val));
      if (liveFrame) {
        noteGenSuspendFrameWrite(liveFrame);
        liveFrame.timeline.push(liveFrame.hooks.capture());
      }
    } else {
      const v = asAbsVal(val);
      full.push(v);
      live.push(v);
    }
  };
  const liveSurface = (k: number): Abs | undefined => {
    if (k <= liveSurfaced) return undefined;
    liveSurfaced = k;
    const soft = liveSoft[k];
    if (soft) for (const e of soft) recordGenEffect(`live:${k}:${effectDedupKey(e)}`, e);
    return liveThrow.get(k);
  };
  const liveRestoreAt = (consumed: number): void => {
    if (!liveFrame) return;
    if (consumed <= 0) {
      if (livePre) liveFrame.hooks.restore(livePre);
      return;
    }
    const snap = liveFrame.timeline[consumed - 1];
    if (snap) liveFrame.hooks.restore(snap);
  };
  /** 元素面提前跑完时的 sound 绑定收束：pre ∪ 各挂起点 ∪ 当前（post）。 */
  const liveJoinSnapshots = (): void => {
    if (!liveFrame) return;
    const snaps: Abs[][] = [];
    if (livePre) snaps.push(livePre);
    for (const t of liveFrame.timeline) snaps.push(t);
    snaps.push(liveFrame.hooks.capture());
    if (snaps.length === 0) return;
    const len = snaps[0]!.length;
    const out: Abs[] = [];
    for (let i = 0; i < len; i++) {
      let acc = snaps[0]![i]!;
      for (let j = 1; j < snaps.length; j++) acc = joinAbs(acc, snaps[j]![i]!);
      out.push(acc);
    }
    liveFrame.hooks.restore(out);
  };
  // -------------------------------------------------------------------------
  // Fork/switch iterator transaction hooks (P0 soundness).
  //
  // Eager generators: the yield sequence is immutable, so arm states are
  // captured cursor snapshots (i/done/poisoned/live/surfacing + suspend env).
  // Divergent arms merge into a possible-cursor set (NFA) that still returns
  // exact joins for the immediate next()/value and conservative unknown-length
  // drains (accessors see iter-transaction opaque mode).
  //
  // Live host generators: the hostGen cursor cannot be rewound. An unstarted
  // baseline can be restored by dropping hostGen/full (a sibling arm starts a
  // fresh hostGen); an already-started baseline fails closed. Touching a live
  // generator inside a fork first drains its body with forDrain semantics so
  // segment values/effects are known (keeps live timeline/env suspension).
  // -------------------------------------------------------------------------
  type EagerCursor = {
    i: number;
    done: boolean;
    poisoned: boolean;
    liveArr: Abs[];
    softSurfaced: number;
    lastApplied: number;
    env: Abs[] | undefined;
  };
  type EagerSnap = EagerCursor & { k: "eager" };
  type EagerOpaqueSnap = {
    k: "opaque-eager";
    el: Abs;
    possible: EagerCursor[];
    env: Abs[] | undefined;
  };
  type GenEagerSnapshot = EagerSnap | EagerOpaqueSnap;

  type LiveCursor = {
    i: number;
    done: boolean;
    poisoned: boolean;
    fullArr: Abs[];
    liveArr: Abs[];
    liveStarted: boolean;
    liveFinished: boolean;
    liveClosed: boolean;
    liveRanAhead: boolean;
    liveSeg: number;
    softArr: MayThrowEffect[][];
    throwArr: Array<[number, Abs]>;
    surfaced: number;
    livePre: Abs[] | undefined;
    exits: Abs[];
    ret: Abs;
    lastApplied: number;
    timeline: Abs[][];
    env: Abs[] | undefined;
    hostGen: Generator | undefined;
  };
  type LiveSnap = LiveCursor & { k: "live" };
  type LiveOpaqueSnap = {
    k: "opaque-live";
    el: Abs;
    possible: LiveCursor[];
    sharedFull: Abs[];
    sharedSoft: MayThrowEffect[][];
    sharedThrow: Array<[number, Abs]>;
    ret: Abs;
    env: Abs[] | undefined;
  };
  type GenLiveSnapshot = LiveSnap | LiveOpaqueSnap;
  type GenForkSnapshot = GenEagerSnapshot | GenLiveSnapshot;
  type GenOpaqueState =
    | { kind: "eager"; el: Abs; possible: EagerCursor[]; env: Abs[] | undefined }
    | {
        kind: "live";
        el: Abs;
        possible: LiveCursor[];
        sharedFull: Abs[];
        sharedSoft: MayThrowEffect[][];
        sharedThrow: Array<[number, Abs]>;
        ret: Abs;
        env: Abs[] | undefined;
      };
  let genForkOpaque: GenOpaqueState | undefined;
  let suppressLiveSync = false;
  const genForkEffectSeen = new Map<object, Set<string>>();
  const peekGenOpaque = (): GenOpaqueState | undefined => genForkOpaque;

  const genEnvHooks = (): GenSuspendHooks | undefined => {
    if (liveState) return liveState.hooks ?? liveFrame?.hooks;
    return genSelf ? genSuspendFrameOf(genSelf)?.hooks : undefined;
  };
  const captureGenEnv = (): Abs[] | undefined => genEnvHooks()?.capture();
  const restoreGenEnv = (env: Abs[] | undefined): void => {
    if (env === undefined) return;
    const hooks = genEnvHooks();
    if (hooks) hooks.restore(env);
  };
  const approxAbsEqual = (a: Abs, b: Abs): boolean => {
    if (a === b) return true;
    try {
      return leqAbs(a, b).ok && leqAbs(b, a).ok;
    } catch {
      return false;
    }
  };
  const approxArrayEqual = (a: Abs[] | undefined, b: Abs[] | undefined): boolean => {
    if (a === b) return true;
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!approxAbsEqual(a[i]!, b[i]!)) return false;
    return true;
  };
  const envEqual = (a: Abs[] | undefined, b: Abs[] | undefined): boolean =>
    approxArrayEqual(a, b);
  const envJoin = (envs: Array<Abs[] | undefined>): Abs[] | undefined => {
    const defs = envs.filter((e): e is Abs[] => e !== undefined);
    if (defs.length === 0) return undefined;
    if (defs.length === 1) return defs[0]!;
    const len = Math.max(...defs.map((e) => e.length));
    const out: Abs[] = [];
    for (let i = 0; i < len; i++) {
      const vals = defs.map((e) => e[i]).filter((v): v is Abs => v !== undefined);
      if (vals.length === 0) out.push(unknown);
      else out.push(vals.length === 1 ? vals[0]! : vals.reduce((x, y) => joinAbs(x, y)));
    }
    return out;
  };
  const effectDedupKey = (e: MayThrowEffect): string =>
    `${e.kind}|${e.cause}|${e.recv ?? ""}|${e.name ?? ""}`;
  const recordGenEffect = (key: string, e: MayThrowEffect): void => {
    const tokens = activeIterForkTokens();
    if (tokens.length > 0) {
      for (const t of tokens) if (genForkEffectSeen.get(t)?.has(key)) return;
      for (const t of tokens) {
        let s = genForkEffectSeen.get(t);
        if (!s) {
          s = new Set<string>();
          genForkEffectSeen.set(t, s);
        }
        s.add(key);
      }
    }
    recordMayThrow(e);
  };
  const throwAbsEffect = (a: Abs): MayThrowEffect => {
    if (a.shape.k === "brand") return { kind: a.shape.name, cause: "generator deferred throw" };
    if (a.shape.k === "sum") {
      const names = a.shape.members
        .map((m) => (m.shape.k === "brand" ? m.shape.name : "Error"));
      return { kind: [...new Set(names)].sort().join("|") || "Error", cause: "generator deferred throw" };
    }
    return { kind: "Error", cause: "generator deferred throw" };
  };
  /** Live delegate effect/throw snapshot for `yield*` segment mapping. */
  const liveDelegateInfo = (): GenDeferred | undefined => {
    let any = false;
    const timeline: MayThrowEffect[][] = [];
    for (let k = 0; k < liveSoft.length; k++) {
      const list = liveSoft[k] ?? [];
      if (list.length > 0) any = true;
      timeline.push([...list]);
    }
    let throwAbs: Abs | undefined;
    let throwAt: number | undefined;
    if (liveThrow.size === 1) {
      const [k, t] = [...liveThrow.entries()][0]!;
      throwAbs = t;
      throwAt = k;
      any = true;
    } else if (liveThrow.size > 1) {
      for (const [k, t] of [...liveThrow.entries()].sort((a, b) => a[0] - b[0])) {
        while (timeline.length <= k) timeline.push([]);
        timeline[k]!.push(throwAbsEffect(t));
        any = true;
      }
    }
    if (!any) return undefined;
    return {
      throw: throwAbs,
      soft: [],
      ...(timeline.length > 0 ? { effectTimeline: timeline } : {}),
      ...(throwAt !== undefined ? { throwAt } : {}),
    };
  };

  const cloneEagerCursor = (c: EagerCursor): EagerCursor => ({
    ...c,
    liveArr: [...c.liveArr],
    env: c.env,
  });
  const eagerCursorEqual = (a: EagerCursor, b: EagerCursor): boolean => {
    if (
      a.i !== b.i ||
      a.done !== b.done ||
      a.poisoned !== b.poisoned ||
      a.softSurfaced !== b.softSurfaced ||
      a.lastApplied !== b.lastApplied
    ) {
      return false;
    }
    if (a.liveArr.length !== b.liveArr.length) return false;
    for (let i = 0; i < a.liveArr.length; i++) {
      if (!approxAbsEqual(a.liveArr[i]!, b.liveArr[i]!)) return false;
    }
    return envEqual(a.env, b.env);
  };
  const dedupEager = (xs: EagerCursor[]): EagerCursor[] => {
    const out: EagerCursor[] = [];
    for (const x of xs) if (!out.some((y) => eagerCursorEqual(x, y))) out.push(x);
    return out;
  };

  const cloneLiveCursor = (c: LiveCursor): LiveCursor => ({
    ...c,
    fullArr: [...c.fullArr],
    liveArr: [...c.liveArr],
    softArr: c.softArr.map((x) => [...x]),
    throwArr: c.throwArr.map(([k, v]) => [k, v] as [number, Abs]),
    livePre: c.livePre,
    exits: [...c.exits],
    timeline: c.timeline.map((x) => [...x]),
    env: c.env,
  });
  const liveSoftEqual = (a: MayThrowEffect[][], b: MayThrowEffect[][]): boolean => {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      const x = a[i] ?? [];
      const y = b[i] ?? [];
      if (x.length !== y.length) return false;
      for (let j = 0; j < x.length; j++) {
        if (effectDedupKey(x[j]!) !== effectDedupKey(y[j]!)) return false;
      }
    }
    return true;
  };
  const liveThrowEqual = (a: Array<[number, Abs]>, b: Array<[number, Abs]>): boolean => {
    if (a.length !== b.length) return false;
    const bm = new Map(b);
    for (const [k, v] of a) {
      const bv = bm.get(k);
      if (bv === undefined || !approxAbsEqual(v, bv)) return false;
    }
    return true;
  };
  const liveCursorEqual = (a: LiveCursor, b: LiveCursor): boolean => {
    if (
      a.i !== b.i ||
      a.done !== b.done ||
      a.poisoned !== b.poisoned ||
      a.liveStarted !== b.liveStarted ||
      a.liveFinished !== b.liveFinished ||
      a.liveClosed !== b.liveClosed ||
      a.liveRanAhead !== b.liveRanAhead ||
      a.liveSeg !== b.liveSeg ||
      a.surfaced !== b.surfaced ||
      a.lastApplied !== b.lastApplied
    ) {
      return false;
    }
    if (!approxArrayEqual(a.fullArr, b.fullArr)) return false;
    if (!approxArrayEqual(a.liveArr, b.liveArr)) return false;
    if (!approxAbsEqual(a.ret, b.ret)) return false;
    if (!liveSoftEqual(a.softArr, b.softArr)) return false;
    if (!liveThrowEqual(a.throwArr, b.throwArr)) return false;
    if (a.timeline.length !== b.timeline.length) return false;
    if (!envEqual(a.env, b.env)) return false;
    return true;
  };
  const dedupLive = (xs: LiveCursor[]): LiveCursor[] => {
    const out: LiveCursor[] = [];
    for (const x of xs) if (!out.some((y) => liveCursorEqual(x, y))) out.push(x);
    return out;
  };

  const captureEagerCursor = (): EagerCursor => {
    const frame = genSelf ? genSuspendFrameOf(genSelf) : undefined;
    if (frame) markGenSuspendFrameIterManaged(frame);
    return {
      i: state.i,
      done: state.done,
      poisoned: state.poisoned,
      liveArr: [...live],
      softSurfaced,
      lastApplied: frame?.lastApplied ?? 0,
      env: captureGenEnv(),
    };
  };
  const restoreEagerCursor = (c: EagerCursor): void => {
    state.i = c.i;
    state.done = c.done;
    state.poisoned = c.poisoned;
    live.length = 0;
    for (const x of c.liveArr) live.push(x);
    softSurfaced = c.softSurfaced;
    const frame = genSelf ? genSuspendFrameOf(genSelf) : undefined;
    if (frame) frame.lastApplied = c.lastApplied;
  };
  const captureLiveCursor = (): LiveCursor => {
    if (liveFrame) markGenSuspendFrameIterManaged(liveFrame);
    return {
      i: state.i,
      done: state.done,
      poisoned: state.poisoned,
      fullArr: [...full],
      liveArr: [...live],
      liveStarted,
      liveFinished,
      liveClosed,
      liveRanAhead,
      liveSeg,
      softArr: liveSoft.map((x) => [...x]),
      throwArr: [...liveThrow.entries()].map(([k, v]) => [k, v] as [number, Abs]),
      surfaced: liveSurfaced,
      livePre: livePre,
      exits: [...liveExits],
      ret: retVal,
      lastApplied: liveFrame?.lastApplied ?? 0,
      timeline: liveFrame ? liveFrame.timeline.map((x) => [...x]) : [],
      env: captureGenEnv(),
      hostGen: hostGen,
    };
  };
  const restoreLiveCursor = (c: LiveCursor): void => {
    state.i = c.i;
    state.done = c.done;
    state.poisoned = c.poisoned;
    full.length = 0;
    for (const x of c.fullArr) full.push(x);
    live.length = 0;
    for (const x of c.liveArr) live.push(x);
    liveStarted = c.liveStarted;
    liveFinished = c.liveFinished;
    liveClosed = c.liveClosed;
    liveRanAhead = c.liveRanAhead;
    liveSeg = c.liveSeg;
    liveSoft.length = 0;
    for (const x of c.softArr) liveSoft.push([...x]);
    liveThrow.clear();
    for (const [k, v] of c.throwArr) liveThrow.set(k, v);
    liveSurfaced = c.surfaced;
    livePre = c.livePre;
    liveExits.length = 0;
    for (const x of c.exits) liveExits.push(x);
    retVal = c.ret;
    hostGen = c.hostGen;
    if (liveFrame) {
      liveFrame.lastApplied = c.lastApplied;
      liveFrame.timeline.length = 0;
      for (const t of c.timeline) liveFrame.timeline.push([...t]);
    }
  };

  const eagerRemainingDomain = (c: EagerCursor): Abs[] => {
    if (c.poisoned) return [unknown];
    const out: Abs[] = [];
    for (let i = Math.min(c.i, full.length); i < full.length; i++) out.push(full[i]!);
    return out;
  };

  /** Pure-ish one-step evaluation of an eager cursor (no closure mutation). */
  const stepEagerCursor = (
    c: EagerCursor,
  ): {
    result?: Abs;
    threw?: Abs;
    next: EagerCursor;
    envTarget?: number;
    needsEffectSurface?: boolean;
  } => {
    const frame = genSelf ? genSuspendFrameOf(genSelf) : undefined;
    const withEnvTarget = (
      next: EagerCursor,
      targetK: number,
      cBase: EagerCursor,
    ): { next: EagerCursor; envTarget?: number } => {
      if (
        frame?.enabled &&
        targetK > cBase.lastApplied &&
        targetK > 0 &&
        targetK <= frame.timeline.length
      ) {
        return {
          next: {
            ...next,
            lastApplied: targetK,
            env: frame.timeline[targetK - 1]!,
          },
          envTarget: targetK,
        };
      }
      return { next };
    };
    if (c.poisoned) {
      return { result: iterResultUnknown(), next: { ...c, liveArr: [...c.liveArr] } };
    }
    if (
      deferred?.throw !== undefined &&
      deferred.throwAt !== undefined &&
      deferred.throwAt < full.length &&
      c.i >= deferred.throwAt
    ) {
      return { threw: deferred.throw, next: { ...c, done: true, liveArr: [...c.liveArr] } };
    }
    if (c.done) {
      return { result: genIterResult(undef(), true), next: { ...c, liveArr: [...c.liveArr] } };
    }
    if (c.i >= full.length) {
      const doneNext: EagerCursor = { ...c, done: true, liveArr: [...c.liveArr] };
      const we = withEnvTarget(doneNext, full.length + 1, c);
      if (deferred?.throw !== undefined) {
        return { threw: deferred.throw, next: we.next };
      }
      return { result: genIterResult(retVal, true), next: we.next };
    }
    const v = full[c.i]!;
    const advanced: EagerCursor = {
      ...c,
      i: c.i + 1,
      liveArr: c.liveArr.length > 0 ? c.liveArr.slice(1) : [],
    };
    const we = withEnvTarget(advanced, c.i + 1, c);
    return { result: genIterResult(v, false), next: we.next };
  };

  const opaqueEagerNext = (): Abs => {
    const op = genForkOpaque;
    if (!op || op.kind !== "eager" || op.possible.length === 0) return iterResultUnknown();
    const results: Abs[] = [];
    const throws: Abs[] = [];
    const nextCursors: EagerCursor[] = [];
    const segments = new Set<number>();
    let sawSoftNoTimeline = false;
    for (const c of op.possible) {
      if (!c.done) {
        if (deferred?.effectTimeline) {
          const seg = c.i;
          if (seg > c.softSurfaced) segments.add(seg);
        } else if (deferred?.soft.length) {
          sawSoftNoTimeline = true;
        }
      }
      const out = stepEagerCursor(c);
      if (out.threw !== undefined) throws.push(out.threw);
      else if (out.result !== undefined) results.push(out.result);
      const nc = out.next;
      if (!c.done && deferred?.effectTimeline && c.i > c.softSurfaced) {
        nc.softSurfaced = Math.max(nc.softSurfaced, c.i);
      }
      nextCursors.push(nc);
    }
    op.possible = dedupEager(nextCursors);
    const joinedEnv = envJoin(op.possible.map((c) => c.env));
    op.env = joinedEnv;
    restoreGenEnv(joinedEnv);
    if (sawSoftNoTimeline) {
      for (const e of deferred!.soft) recordGenEffect(`soft:${effectDedupKey(e)}`, e);
    }
    if (deferred?.effectTimeline) {
      for (const seg of segments) {
        const list = deferred.effectTimeline[seg];
        if (!list) continue;
        for (const e of list) recordGenEffect(`seg:${seg}:${effectDedupKey(e)}`, e);
      }
    }
    if (throws.length > 0) {
      const joinedThrow = throws.reduce((a, b) => joinAbs(a, b));
      if (results.length === 0) {
        if (asyncMode) return rejectedPromiseAbs(joinedThrow);
        throw new NudoThrow(joinedThrow);
      }
      recordMayThrow({ ...throwAbsEffect(joinedThrow), cause: "forked generator deferred throw" });
    }
    if (results.length === 0) return iterResultUnknown();
    return results.length === 1 ? results[0]! : results.reduce((a, b) => joinAbs(a, b));
  };

  const liveCursorFromSnap = (s: LiveSnap | LiveCursor): LiveCursor => {
    const c = s as LiveCursor;
    return {
      i: c.i,
      done: c.done,
      poisoned: c.poisoned,
      fullArr: [...c.fullArr],
      liveArr: [...c.liveArr],
      liveStarted: c.liveStarted,
      liveFinished: c.liveFinished,
      liveClosed: c.liveClosed,
      liveRanAhead: c.liveRanAhead,
      liveSeg: c.liveSeg,
      softArr: c.softArr.map((x) => [...x]),
      throwArr: c.throwArr.map(([k, v]) => [k, v] as [number, Abs]),
      surfaced: c.surfaced,
      livePre: c.livePre,
      exits: [...c.exits],
      ret: c.ret,
      lastApplied: c.lastApplied,
      timeline: c.timeline.map((x) => [...x]),
      env: c.env,
      hostGen: c.hostGen,
    };
  };

  const mergeLiveShared = (
    cursors: LiveCursor[],
  ): {
    sharedFull: Abs[];
    sharedSoft: MayThrowEffect[][];
    sharedThrow: Array<[number, Abs]>;
    ret: Abs;
  } => {
    let maxLen = 0;
    for (const c of cursors) maxLen = Math.max(maxLen, c.fullArr.length);
    const sharedFull: Abs[] = [];
    for (let i = 0; i < maxLen; i++) {
      const vals: Abs[] = [];
      for (const c of cursors) {
        const v = c.fullArr[i];
        if (v !== undefined) vals.push(v);
      }
      if (vals.length === 0) sharedFull.push(unknown);
      else sharedFull.push(vals.length === 1 ? vals[0]! : vals.reduce((a, b) => joinAbs(a, b)));
    }
    let maxSoft = 0;
    for (const c of cursors) maxSoft = Math.max(maxSoft, c.softArr.length);
    const sharedSoft: MayThrowEffect[][] = [];
    for (let i = 0; i < maxSoft; i++) {
      const out: MayThrowEffect[] = [];
      const seen = new Set<string>();
      for (const c of cursors) {
        const list = c.softArr[i];
        if (!list) continue;
        for (const e of list) {
          const k = effectDedupKey(e);
          if (seen.has(k)) continue;
          seen.add(k);
          out.push(e);
        }
      }
      sharedSoft.push(out);
    }
    const throws = new Map<number, Abs>();
    for (const c of cursors) {
      for (const [k, v] of c.throwArr) {
        const prev = throws.get(k);
        throws.set(k, prev === undefined ? v : joinAbs(prev, v));
      }
    }
    const ret = cursors.length ? cursors.map((c) => c.ret).reduce((a, b) => joinAbs(a, b)) : undef();
    return {
      sharedFull,
      sharedSoft,
      sharedThrow: [...throws.entries()],
      ret,
    };
  };

  const sharedSoftOf = (soft: MayThrowEffect[][], seg: number): MayThrowEffect[] =>
    soft[seg] ?? [];

  const opaqueLiveNext = (): Abs => {
    const op = genForkOpaque;
    if (!op || op.kind !== "live" || op.possible.length === 0) return deliver(iterResultUnknown());
    const results: Abs[] = [];
    const throws: Abs[] = [];
    const nextCursors: LiveCursor[] = [];
    const effectSegs: Array<{ seg: number; effects: MayThrowEffect[] }> = [];
    // Per-cursor timelines may be empty for an arm that never ran the body
    // (baseline/untouched arm); fall back to the observed timeline so segment
    // suspension env snapshots (outer free writes) are restored consistently.
    const sharedTimeline =
      op.possible.find((c) => c.timeline.length > 0)?.timeline ?? liveFrame?.timeline ?? [];
    const throwMap = new Map(op.sharedThrow);
    /** Advance a live host-generator cursor one segment (unstarted/unfinished). */
    const advanceHostCursor = (
      c: LiveCursor,
    ): {
      value?: Abs;
      done?: boolean;
      ret?: Abs;
      threw?: Abs;
      soft: MayThrowEffect[];
      next: LiveCursor;
    } => {
      let gen = c.hostGen;
      if (!gen) gen = liveState!.factory();
      pushMayThrowFrame();
      let soft: MayThrowEffect[] = [];
      let done = false;
      let val: unknown;
      let threw: Abs | undefined;
      let ctrl: unknown;
      try {
        genSuspendStack().push(liveFrame);
        try {
          const r = loopExitsAls.run([...c.exits], () => gen!.next());
          done = r.done === true;
          val = r.value;
        } finally {
          genSuspendStack().pop();
        }
      } catch (e) {
        if (isNudoReturn(e)) {
          done = true;
          val = e.absValue ?? undef();
        } else if (isNudoBreak(e) || isNudoContinue(e)) {
          ctrl = e;
        } else {
          threw = isNudoThrow(e) ? e.absValue : throwPayloadOf(e);
        }
      } finally {
        soft = popMayThrowFrame(ctrl !== undefined);
      }
      if (ctrl !== undefined) throw ctrl;
      const nextBase: LiveCursor = {
        ...c,
        liveStarted: true,
        hostGen: gen,
        liveSeg: c.liveSeg + 1,
        env: captureGenEnv(),
      };
      if (threw !== undefined) {
        return {
          threw,
          soft,
          next: { ...nextBase, done: true, liveFinished: true, liveClosed: true },
        };
      }
      if (done) {
        const rv = asAbsVal(val);
        const finalRet = c.exits.length
          ? c.exits.reduce((a, b) => joinAbs(a, b), rv)
          : rv;
        return {
          done: true,
          ret: finalRet,
          soft,
          next: {
            ...nextBase,
            ret: finalRet,
            done: true,
            liveFinished: true,
          },
        };
      }
      const v = asAbsVal(val);
      return {
        value: v,
        done: false,
        soft,
        next: {
          ...nextBase,
          fullArr: [...c.fullArr, v],
          liveArr: [...c.liveArr, v],
          i: c.i + 1,
        },
      };
    };
    for (const c of op.possible) {
      const base: LiveCursor = { ...c, liveArr: [...c.liveArr] };
      if (c.poisoned) {
        results.push(iterResultUnknown());
        nextCursors.push(base);
        continue;
      }
      if (!c.liveFinished && (!c.liveStarted || c.hostGen !== undefined)) {
        const step = advanceHostCursor(c);
        for (const e of step.soft) recordMayThrow(e);
        if (step.threw !== undefined) {
          throws.push(step.threw);
          nextCursors.push(step.next);
        } else if (step.done) {
          results.push(genIterResult(step.ret ?? undef(), true));
          nextCursors.push(step.next);
        } else {
          results.push(genIterResult(step.value ?? unknown, false));
          nextCursors.push(step.next);
        }
        continue;
      }
      let seg = c.i;
      const applyEnv = (nc: LiveCursor, targetIdx: number): LiveCursor => {
        const snap = c.timeline[targetIdx] ?? sharedTimeline[targetIdx];
        if (snap) {
          nc.env = snap;
          nc.lastApplied = targetIdx + 1;
        }
        return nc;
      };
      if (!c.done && c.i < op.sharedFull.length) {
        if (seg > c.surfaced) effectSegs.push({ seg, effects: sharedSoftOf(op.sharedSoft, seg) });
        const t = throwMap.get(seg);
        if (t !== undefined) {
          throws.push(t);
          nextCursors.push(
            applyEnv(
              {
                ...base,
                done: true,
                liveClosed: true,
                liveFinished: true,
                surfaced: Math.max(c.surfaced, seg),
              },
              seg,
            ),
          );
          continue;
        }
        const v = op.sharedFull[seg]!;
        const advanced: LiveCursor = {
          ...base,
          i: seg + 1,
          liveArr: c.liveArr.length > 0 ? c.liveArr.slice(1) : [],
          surfaced: Math.max(c.surfaced, seg),
        };
        results.push(genIterResult(v, false));
        nextCursors.push(applyEnv(advanced, seg));
        continue;
      }
      if (c.done) {
        results.push(genIterResult(undef(), true));
        nextCursors.push(base);
        continue;
      }
      // Done segment: body drained (liveFinished) or unknown fallback.
      seg = c.i;
      if (seg > c.surfaced) effectSegs.push({ seg, effects: sharedSoftOf(op.sharedSoft, seg) });
      const t = throwMap.get(seg);
      if (t !== undefined) {
        throws.push(t);
        nextCursors.push(
          {
            ...base,
            done: true,
            liveClosed: true,
            liveFinished: true,
            surfaced: Math.max(c.surfaced, seg),
          },
        );
        continue;
      }
      if (c.liveFinished || c.i >= op.sharedFull.length) {
        const doneNext: LiveCursor = {
          ...base,
          done: true,
          surfaced: Math.max(c.surfaced, seg),
        };
        const doneTimeline = sharedTimeline.length > 0 ? sharedTimeline : c.timeline;
        if (doneTimeline.length > 0) doneNext.env = doneTimeline[doneTimeline.length - 1]!;
        results.push(genIterResult(op.ret, true));
        nextCursors.push(doneNext);
      } else {
        results.push(iterResultUnknown());
        nextCursors.push(base);
      }
    }
    op.possible = dedupLive(nextCursors);
    const joinedEnv = envJoin(op.possible.map((c) => c.env));
    op.env = joinedEnv;
    restoreGenEnv(joinedEnv);
    const seenEffects = new Set<string>();
    for (const { seg, effects } of effectSegs) {
      for (const e of effects) {
        const key = `live:${seg}:${effectDedupKey(e)}`;
        if (seenEffects.has(key)) continue;
        seenEffects.add(key);
        recordGenEffect(key, e);
      }
    }
    if (throws.length > 0) {
      const joinedThrow = throws.reduce((a, b) => joinAbs(a, b));
      if (results.length === 0) {
        if (asyncMode) return rejectedPromiseAbs(joinedThrow);
        throw new NudoThrow(joinedThrow);
      }
      recordMayThrow({ ...throwAbsEffect(joinedThrow), cause: "forked live generator throw" });
    }
    if (results.length === 0) return deliver(iterResultUnknown());
    const res = results.length === 1 ? results[0]! : results.reduce((a, b) => joinAbs(a, b));
    return deliver(res);
  };

  const genForkHooks: IterForkHooks = {
    capture(): unknown {
      if (liveFrame) markGenSuspendFrameIterManaged(liveFrame);
      if (liveState) {
        if (genForkOpaque?.kind === "live") {
          const snap: LiveOpaqueSnap = {
            k: "opaque-live",
            el: genForkOpaque.el,
            possible: genForkOpaque.possible.map(cloneLiveCursor),
            sharedFull: [...genForkOpaque.sharedFull],
            sharedSoft: genForkOpaque.sharedSoft.map((x) => [...x]),
            sharedThrow: genForkOpaque.sharedThrow.map(([k, v]) => [k, v] as [number, Abs]),
            ret: genForkOpaque.ret,
            env: genForkOpaque.env,
          };
          return snap;
        }
        return { k: "live", ...captureLiveCursor() } satisfies LiveSnap;
      }
      if (genForkOpaque?.kind === "eager") {
        const snap: EagerOpaqueSnap = {
          k: "opaque-eager",
          el: genForkOpaque.el,
          possible: genForkOpaque.possible.map(cloneEagerCursor),
          env: genForkOpaque.env,
        };
        return snap;
      }
      return { k: "eager", ...captureEagerCursor() } satisfies EagerSnap;
    },
    restore(raw): void {
      const s = raw as GenForkSnapshot;
      if (liveState) {
        if (s.k === "opaque-live") {
          genForkOpaque = {
            kind: "live",
            el: s.el,
            possible: s.possible.map(cloneLiveCursor),
            sharedFull: [...s.sharedFull],
            sharedSoft: s.sharedSoft.map((x) => [...x]),
            sharedThrow: s.sharedThrow.map(([k, v]) => [k, v] as [number, Abs]),
            ret: s.ret,
            env: s.env,
          };
          restoreGenEnv(s.env);
          return;
        }
        if (s.k === "live") {
          genForkOpaque = undefined;
          restoreLiveCursor(liveCursorFromSnap(s));
          restoreGenEnv(s.env);
          return;
        }
        // eager snapshot on a live generator shouldn't happen; fail closed
        genForkOpaque = {
          kind: "live",
          el: unknown,
          possible: [],
          sharedFull: [],
          sharedSoft: [],
          sharedThrow: [],
          ret: undef(),
          env: undefined,
        };
        return;
      }
      if (s.k === "opaque-eager") {
        genForkOpaque = {
          kind: "eager",
          el: s.el,
          possible: s.possible.map(cloneEagerCursor),
          env: s.env,
        };
        restoreGenEnv(s.env);
        return;
      }
      if (s.k === "eager") {
        genForkOpaque = undefined;
        restoreEagerCursor(s);
        restoreGenEnv(s.env);
        return;
      }
      genForkOpaque = { kind: "eager", el: unknown, possible: [], env: undefined };
    },
    equal(aRaw, bRaw): boolean {
      const a = aRaw as GenForkSnapshot;
      const b = bRaw as GenForkSnapshot;
      if (a.k === "opaque-eager" || b.k === "opaque-eager") {
        if (a.k !== "opaque-eager" || b.k !== "opaque-eager") return false;
        if (a.el !== b.el || a.possible.length !== b.possible.length) return false;
        if (!envEqual(a.env, b.env)) return false;
        return a.possible.every((x, i) => eagerCursorEqual(x, b.possible[i]!));
      }
      if (a.k === "opaque-live" || b.k === "opaque-live") {
        if (a.k !== "opaque-live" || b.k !== "opaque-live") return false;
        if (
          a.el !== b.el ||
          a.possible.length !== b.possible.length ||
          a.sharedFull.length !== b.sharedFull.length ||
          !envEqual(a.env, b.env)
        ) {
          return false;
        }
        if (!a.possible.every((x, i) => liveCursorEqual(x, b.possible[i]!))) return false;
        for (let i = 0; i < a.sharedFull.length; i++) {
          if (!approxAbsEqual(a.sharedFull[i]!, b.sharedFull[i]!)) return false;
        }
        return true;
      }
      if (a.k === "eager" && b.k === "eager") return eagerCursorEqual(a, b);
      if (a.k === "live" && b.k === "live") return liveCursorEqual(a, b);
      return false;
    },
    canRestore(raw): boolean {
      const s = raw as GenForkSnapshot;
      if (liveState && s.k === "live") return !s.liveStarted;
      return true;
    },
    failClosed(): void {
      if (liveState) {
        genForkOpaque = {
          kind: "live",
          el: unknown,
          possible: [],
          sharedFull: [],
          sharedSoft: [],
          sharedThrow: [],
          ret: undef(),
          env: undefined,
        };
      } else {
        genForkOpaque = { kind: "eager", el: unknown, possible: [], env: undefined };
      }
    },
    opaqueInfo(raw) {
      const s = raw as GenForkSnapshot;
      if (s.k === "opaque-eager" || s.k === "opaque-live") {
        return { diverged: true, el: s.el };
      }
      return { diverged: false };
    },
    merge(statesRaw): unknown {
      if (liveFrame) markGenSuspendFrameIterManaged(liveFrame);
      const eagerFrame = genSelf ? genSuspendFrameOf(genSelf) : undefined;
      if (eagerFrame) markGenSuspendFrameIterManaged(eagerFrame);
      if (liveState) {
        const cursors: LiveCursor[] = [];
        for (const raw of statesRaw) {
          const s = raw as GenLiveSnapshot;
          if (s.k === "opaque-live") {
            for (const p of s.possible) cursors.push(cloneLiveCursor(p));
          } else if (s.k === "live") {
            cursors.push(liveCursorFromSnap(s));
          }
        }
        const dedup = dedupLive(cursors);
        const shared = mergeLiveShared(dedup);
        let el: Abs;
        if (dedup.some((c) => c.poisoned) || shared.sharedFull.length === 0) {
          el = unknown;
        } else {
          el = shared.sharedFull.reduce((a, b) => joinAbs(a, b));
        }
        // Union surfacing watermark across arms (already-recorded segments
        // must not be re-surfaced post-join).
        let maxSurfaced = -1;
        for (const c of dedup) maxSurfaced = Math.max(maxSurfaced, c.surfaced);
        for (const c of dedup) c.surfaced = Math.max(c.surfaced, maxSurfaced);
        const env = envJoin(statesRaw.map((r) => (r as GenLiveSnapshot).env));
        genForkOpaque = {
          kind: "live",
          el,
          possible: dedup,
          sharedFull: shared.sharedFull,
          sharedSoft: shared.sharedSoft,
          sharedThrow: shared.sharedThrow,
          ret: shared.ret,
          env,
        };
        restoreGenEnv(env);
        const snap: LiveOpaqueSnap = {
          k: "opaque-live",
          el,
          possible: dedup.map(cloneLiveCursor),
          sharedFull: [...shared.sharedFull],
          sharedSoft: shared.sharedSoft.map((x) => [...x]),
          sharedThrow: shared.sharedThrow.map(([k, v]) => [k, v] as [number, Abs]),
          ret: shared.ret,
          env,
        };
        return snap;
      }
      const cursors: EagerCursor[] = [];
      const domains: Abs[] = [];
      for (const raw of statesRaw) {
        const s = raw as GenEagerSnapshot;
        if (s.k === "opaque-eager") {
          domains.push(s.el);
          for (const p of s.possible) cursors.push(cloneEagerCursor(p));
        } else if (s.k === "eager") {
          cursors.push({
            i: s.i,
            done: s.done,
            poisoned: s.poisoned,
            liveArr: [...s.liveArr],
            softSurfaced: s.softSurfaced,
            lastApplied: s.lastApplied,
            env: s.env,
          });
          domains.push(...eagerRemainingDomain(s));
        }
      }
      const dedup = dedupEager(cursors);
      let maxSoft = -1;
      for (const c of dedup) maxSoft = Math.max(maxSoft, c.softSurfaced);
      for (const c of dedup) c.softSurfaced = Math.max(c.softSurfaced, maxSoft);
      let el: Abs;
      if (domains.length === 0) el = unknown;
      else el = domains.length === 1 ? domains[0]! : domains.reduce((a, b) => joinAbs(a, b));
      const env = envJoin(statesRaw.map((r) => (r as GenEagerSnapshot).env));
      genForkOpaque = { kind: "eager", el, possible: dedup, env };
      restoreGenEnv(env);
      const snap: EagerOpaqueSnap = {
        k: "opaque-eager",
        el,
        possible: dedup.map(cloneEagerCursor),
        env,
      };
      return snap;
    },
  };
  const genForkHooksReady = (): void => {
    if (genSelf) registerIterForkState(genSelf, genForkHooks);
  };

  const liveSyncTarget = (target: Abs): void => {
    if (suppressLiveSync) return;
    if (target.shape.k !== "obj") return;
    noteHeapWrite(target);
    const arr = $arr([...full]);
    const as = arr.shape;
    const els = as.k === "tuple" ? [...as.elements] : as.k === "arr" ? [as.element] : [unknown];
    const slots = (target.shape as ObjShape).slots;
    for (let i = 0; i < els.length; i++) {
      slots[String(i)] = { value: els[i]!, internal: true };
    }
    target.conf = arr.conf;
    target.facets = {
      ...(target.facets ?? {}),
      brand: asyncMode ? "AsyncGenerator" : "Generator",
      genReturn: retVal,
      genNext: unknown,
      genElements: [...full],
    };
    if (liveFrame) installGenSuspendFrame(target, liveFrame);
  };
  const next = $fnVal([], (): Abs => {
    if (liveState) {
      // A1 步骤 4：live 驱动——按 next() 逐步推进，不触发生成器收集触发器。
      if (peekGenOpaque()?.kind === "live") return opaqueLiveNext();
      if (liveClosed || state.done) return deliver(genIterResult(undef(), true));
      noteIterTouch(genSelf);
      if (peekGenOpaque()?.kind === "live") return opaqueLiveNext();
      if (iterForkArmActive() && !liveFinished && !liveStarted) {
        // Fork arm touching an unstarted live generator: drain the body with
        // forDrain suspension semantics so the full yield/effect sequence is
        // known (the arm state snapshot restores the unstarted baseline).
        suppressLiveSync = true;
        try {
          liveState.finalize?.(genSelf!, true);
        } finally {
          suppressLiveSync = false;
        }
        if (peekGenOpaque()?.kind === "live") return opaqueLiveNext();
      }
      while (!liveFinished && full.length <= state.i) liveAdvanceOne();
      if (state.i < full.length) {
        const seg = state.i;
        const t = liveSurface(seg);
        if (t !== undefined) {
          state.done = true;
          liveClosed = true;
          if (asyncMode) return rejectedPromiseAbs(t);
          throw new NudoThrow(t);
        }
        const v = full[state.i]!;
        state.i++;
        if (live.length > 0) live.shift();
        if (liveRanAhead) liveRestoreAt(state.i);
        return deliver(genIterResult(v, false));
      }
      state.done = true;
      const t = liveSurface(state.i);
      if (t !== undefined) {
        liveClosed = true;
        if (asyncMode) return rejectedPromiseAbs(t);
        throw new NudoThrow(t);
      }
      return deliver(genIterResult(retVal, true));
    }
    fireOnce();
    // A1 步骤 3：触发发生在「方法值已被取出」之后 ⇒ 本次调用必须转发到
    // 升级后的闭包，否则首调读到空壳序列（undefined）。
    const upgraded = genSelf && genSelf.shape.k === "obj"
      ? (genSelf.shape as ObjShape).slots["next"]?.value
      : undefined;
    if (upgraded !== undefined && upgraded !== next) return $call(upgraded, []);
    noteIterTouch(genSelf);
    if (peekGenOpaque()?.kind === "eager") return opaqueEagerNext();
    // Bug 34：消费点重放——体内 soft may-throw 重记进当前帧（gate 面），
    // definite 载荷在 yield 前缀耗尽后抛（首个触达抛点的 next()）。
    // A1 fallback：有按段效果时间轴时只 surface 当前消费段（state.i =
    // 已交付 yield 数 = 即将执行的段号），不再每次 next 重放全量。
    if (deferred && !state.done) {
      if (deferred.effectTimeline) {
        const seg = state.i;
        if (seg > softSurfaced) {
          softSurfaced = seg;
          const list = deferred.effectTimeline[seg];
          if (list) for (const e of list) recordGenEffect(`seg:${seg}:${effectDedupKey(e)}`, e);
        }
      } else {
        for (const e of deferred.soft) recordGenEffect(`soft:${effectDedupKey(e)}`, e);
      }
    }
    // Bug 52：.return/.throw 后续体不可判——不再给出定值
    if (state.poisoned) return deliver(iterResultUnknown());
    // A1：显式 throw 落在序列中段（throwAt < 已收集 yield 数，如叉臂合并）
    // 时在到达 throwAt 段的消费点抛出，不越过后面的抽象 yield。
    if (
      deferred?.throw !== undefined &&
      deferred.throwAt !== undefined &&
      deferred.throwAt < full.length &&
      state.i >= deferred.throwAt
    ) {
      state.done = true;
      if (!asyncMode) throw new NudoThrow(deferred.throw);
      return rejectedPromiseAbs(deferred.throw);
    }
    if (state.done || state.i >= full.length) {
      if (!state.done) {
        state.done = true;
        // A1 步骤 4：耗尽 = 体跑到末尾 ⇒ 时间轴推进到终态格。少了这一步会
        // 把外层绑定留在最后一个 yield 的快照上，「最后一个 yield 之后的写」
        // 被 wrong-exact 抹掉（exec-generator-consumption 的 inner .return(77)
        // 回归钉正是该形态）。终态格是步骤 1 的 join(事前, 事后) ⇒ sound。
        applyGenSuspend(genSelf, full.length + 1);
        if (deferred?.throw !== undefined) {
          if (!asyncMode) throw new NudoThrow(deferred.throw);
          return rejectedPromiseAbs(deferred.throw);
        }
        // Bug 2：终末 return 值在首个 done:true 交付（此后 native 回 undefined）
        return deliver(genIterResult(retVal, true));
      }
      return deliver(genIterResult(undef(), true));
    }
    const v = full[state.i]!;
    state.i++;
    // A1 步骤 4：交付第 state.i 个 yield ⇒ 外层绑定回放到该挂起点
    //（native：体只跑到这个 yield，其后的写尚未发生）。
    applyGenSuspend(genSelf, state.i);
    if (live.length > 0) live.shift();
    return deliver(genIterResult(v, false));
  });
  // Bug 52：挂起点 = 最近一次 next() 交付的 yield（未启动/已耗尽 → 无挂起）
  const suspendedCtx = (): number =>
    state.i > 0 && !state.done && !state.poisoned ? (ctxs[state.i - 1] ?? 0) : 0;
  // Bug 229：挂起点 → 委托对象映射（yield* 委托的元素区间；fork 合并致下标
  // 漂移 → 校验失败 → 不转发，保守不猜）
  type DelegationTarget = { delegate: Abs; start: number; count: number };
  const delegationAt = ((): ((i: number) => DelegationTarget | undefined) | undefined => {
    if (delegations.length === 0) return undefined;
    const map = new Map<number, DelegationTarget>();
    for (const d of delegations) {
      for (let i = 0; i < d.count; i++) {
        const idx = d.start + i;
        if (idx < 0 || idx >= full.length) return undefined;
        if (full[idx] !== d.els[i]) return undefined;
        if (map.has(idx)) return undefined;
        map.set(idx, { delegate: d.delegate, start: d.start, count: d.count });
      }
    }
    return (i: number): DelegationTarget | undefined => map.get(i);
  })();
  /**
   * Bug 229：`.return(v)` 转发给挂起点的委托迭代器（原生 DelegateYield 的
   * 转发语义）——委托的清理副作用（关文件 / 释放锁 / 提交事务）不得整体
   * 丢失。委托迭代器：生成器对象本身 / 用户 iterable 的迭代器对象（侧表
   * 登记）。返回 undefined = 不可转发（原生无 return 方法 / 迭代器不可知）。
   */
  const readIterResult = (
    r: Abs,
  ): { done: boolean | undefined; value?: Abs; rejected?: Abs; promise?: Abs } => {
    const shape = r.shape;
    if (shape.k === "eff") {
      const sh = shape as { eff?: string; inner?: Abs; rejected?: Abs; unsettled?: boolean };
      if (sh.eff !== "promise" || sh.inner === undefined) return { done: undefined };
      if (sh.inner.shape.k === "never" && sh.rejected !== undefined) {
        return { done: undefined, rejected: sh.rejected };
      }
      if (sh.rejected !== undefined) {
        return { done: undefined, rejected: sh.rejected, promise: r };
      }
      return readIterResult(sh.inner);
    }
    if (shape.k === "obj") {
      const valueSlot = getSlot((shape as ObjShape).slots, "value")?.value;
      const doneSlot = getSlot((shape as ObjShape).slots, "done")?.value;
      const done = doneSlot === undefined ? undefined : litTruth(doneSlot);
      return { done, value: valueSlot };
    }
    return { done: undefined };
  };
  const forwardReturnToDelegate = (
    delegate: Abs,
    v: Abs,
    /** 委托内已消费的 yield 数（eager 排空后按挂起点回放用；<=0 = 未知） */
    innerConsumed: number,
  ): { done: boolean | undefined; value?: Abs; rejected?: Abs; promise?: Abs } | undefined => {
    const iter = genDrainViewOf(delegate) !== undefined ? delegate : userIterOf(delegate);
    if (iter === undefined) return undefined;
    const retFn = $get(iter, "return", { silent: true });
    if (retFn === undefined) return undefined;
    const retLit = litValue(retFn);
    if (retLit.ok && (retLit.value === undefined || retLit.value === null)) {
      // 原生 GetMethod：无 return 方法 → 不调用（委托就地结束）
      return undefined;
    }
    const impl = getFnImpl(retFn);
    const callable =
      isAbsLike(retFn) &&
      (impl?.apply !== undefined || (impl?.body !== undefined && impl.body !== noBody));
    if (!callable) {
      // 原生：return 存在但不可调用 → TypeError
      throw new NudoThrow(errorTypeAbs("TypeError"));
    }
    // ABS-13：委托生成器已被 eager 排空 ⇒ 直接 `.return()` 只会得到已耗尽
    // 结局；优先按**已消费下标**回到挂起点（快照 + finalizer 重放）。
    const innerReturnAt =
      genDrainViewOf(delegate) !== undefined ? genReturnAtOf(delegate) : undefined;
    let r: Abs | undefined =
      innerReturnAt !== undefined && innerConsumed > 0
        ? innerReturnAt(innerConsumed, v)
        : undefined;
    try {
      if (r === undefined) r = $call(retFn, [v], iter);
    } catch (e) {
      if (isNudoThrow(e)) throw e;
      throw new NudoThrow(errorTypeAbs("Error"));
    }
    return readIterResult(r);
  };
  /** .return(v) 的收尾分级（try/finally 事实——同既有口径） */
  const finishReturn = (v: Abs, ctx: number): Abs => {
    if (ctx & YIELD_TRY_FINALLY) {
      if (ctx & YIELD_FINALLY_THROWS) {
        // ABS-13：finalizer 含 throw 且未精确重放 ⇒ .return 可能抛出；
        // 返回值 v 只是非抛臂，不得把「必抛」折成正常完成。
        recordMayThrow({
          kind: "Error",
          cause: "generator finalizer contains throw; abrupt completion may throw instead",
        });
      }
      // ABS-13 C：abrupt completion 会跑 finalizer ⇒ 外层绑定不能停在挂起点
      // 快照（否则可能 give wrong-exact）。先 join，再按既有分支返回。
      joinGenSuspendTerminal(genSelf);
      if (ctx & YIELD_FINALLY_YIELDS) {
        // finally 可再交付（yield）或覆盖（return）→ 值并 unknown、
        // done 并 boolean；续体不可判（poisoned）
        state.poisoned = true;
        return joinAbs(genIterResult(v, true), genIterResult(unknown, false));
      }
      if (ctx & YIELD_FINALLY_RETURNS) {
        // finally 无 yield：完成路径必 done:true；return 可覆盖注入值 →
        // 值并 unknown。后续 next() → {undefined, true}（native 完成语义）
        return joinAbs(genIterResult(v, true), genIterResult(unknown, true));
      }
      // finally 仅副作用（eager 收集期已执行）→ 注入值精确透传（native）
    }
    return genIterResult(v, true);
  };
  /**
   * ABS-13 A：挂起点 i 的活动 finalizer（外→内；转译器只在可安全重放时发射）。
   * 需要时间轴帧 enabled（路径敏感 / 延迟异常 / 委托帧禁用 ⇒ 回退方案 C）。
   */
  const suspensionFinals = (i: number): readonly (() => void)[] | undefined => {
    if (i <= 0 || state.poisoned) return undefined;
    const list = finals[i - 1];
    if (list === undefined || list.length === 0) return undefined;
    const frame = genSelf ? genSuspendFrameOf(genSelf) : undefined;
    // 无 hooks = 生成器体没有外层自由写（genOuterFreeWriteNames 为空）⇒
    // 不需要快照：finalizer 不可能改外层绑定，任何时刻执行都等价。
    if (frame === undefined) return list;
    if (!frame.enabled) return undefined;
    return list;
  };
  /** 内→外执行（列表按进入顺序外层在前）。finalizer 抛错按 native 覆盖完成。 */
  const replayFinals = (list: readonly (() => void)[]): void => {
    for (let i = list.length - 1; i >= 0; i--) list[i]!();
  };
  /** Fallback unstarted `.return()`/`.throw()`: native never runs the body, so
   * restore the pre-body snapshot captured before eager collection. */
  const restoreUnstartedPre = (): void => {
    if (state.i !== 0 || state.done || state.poisoned) return;
    const frame = genSelf ? genSuspendFrameOf(genSelf) : undefined;
    if (!genSelf || !frame || frame.pre === undefined) return;
    noteHeapWrite(genSelf);
    noteGenSuspendFrameWrite(frame);
    frame.lastApplied = 0;
    frame.hooks.restore(frame.pre);
  };
  /** Catch bodies are not replayed: widen bindings they may have written. */
  const applyCatchWrites = (): void => {
    if (state.i <= 0) return;
    const names = catchWrites[state.i - 1];
    if (!names || names.length === 0) return;
    const hooks = genEnvHooks();
    if (!hooks?.widen) return;
    if (genSelf) noteHeapWrite(genSelf);
    hooks.widen(names);
  };
  /** Widen every captured outer binding (unsafe continuation fallback). */
  const widenAllCaptured = (): void => {
    const hooks = genEnvHooks();
    if (!hooks?.widenAll) return;
    if (genSelf) noteHeapWrite(genSelf);
    hooks.widenAll();
  };
  /** Conservative fallback for a delegate whose catch could not be replayed. */
  const widenDelegateCaptured = (delegate: Abs): void => {
    const frame = genSuspendFrameOf(delegate);
    if (frame?.hooks.widenAll) frame.hooks.widenAll();
  };
  /** Suspend timeline frame usable for replay (no frame = no outer writes). */
  const frameReplayUsable = (): boolean => {
    const frame = genSelf ? genSuspendFrameOf(genSelf) : undefined;
    return frame === undefined || frame.enabled;
  };

  const ret = $fnVal([], (...args: Abs[]): Abs => {
    // A1 步骤 4 真挂起：`.return(v)` 不驱动剩余体段（原生体停/关闭）。
    if (liveState) {
      const v = args.length > 0 ? args[0]! : undef();
      if (peekGenOpaque()?.kind === "live") {
        noteIterTouch(genSelf);
        const op = peekGenOpaque();
        if (op?.kind === "live") {
          for (const c of op.possible) {
            c.done = true;
            c.liveFinished = true;
            c.liveClosed = true;
            c.i = op.sharedFull.length;
          }
        }
        return deliver(genIterResult(v, true));
      }
      noteIterTouch(genSelf);
      {
        const op = peekGenOpaque();
        if (op?.kind === "live") {
          for (const c of op.possible) {
            c.done = true;
            c.liveFinished = true;
            c.liveClosed = true;
            c.i = op.sharedFull.length;
          }
          return deliver(genIterResult(v, true));
        }
      }
      if (!state.done) {
        if (liveFrame && liveRanAhead) liveRestoreAt(state.i);
        live.length = 0;
        state.i = full.length;
        liveSurfaced = Math.max(liveSurfaced, liveSeg - 1);
      }
      liveClosed = true;
      liveFinished = true;
      state.done = true;
      return deliver(genIterResult(v, true));
    }
    fireOnce();
    const upgraded = genSelf && genSelf.shape.k === "obj"
      ? (genSelf.shape as ObjShape).slots["return"]?.value
      : undefined;
    if (upgraded !== undefined && upgraded !== ret) return $call(upgraded, args);
    noteIterTouch(genSelf);
    const v = args.length > 0 ? args[0]! : undef();
    {
      const op = peekGenOpaque();
      if (op?.kind === "eager") {
        for (const c of op.possible) c.done = true;
        return deliver(joinAbs(genIterResult(v, true), iterResultUnknown()));
      }
    }
    // A1 步骤 4：**不**推进时间轴。原生 `.return()` 落在未启动的生成器上
    // 时体根本不跑（外层绑定恒为事前值）；fallback 已在 fireOnce 跑完体，
    // 但 frame.pre 存有事前快照 ⇒ 未启动时精确恢复事前值。
    restoreUnstartedPre();
    const ctx = suspendedCtx();
    // Bug 229：挂起点在 yield* 委托内 → .return(v) 先转发给委托迭代器
    // （委托的 return 结果决定外层结局：done:true → 外层完成并取委托值；
    // done:false → 委托继续，外层仍挂起）
    const deleg =
      delegationAt !== undefined && state.i > 0 && !state.done && !state.poisoned
        ? delegationAt(state.i - 1)
        : undefined;
    if (deleg !== undefined) {
      const fwd = forwardReturnToDelegate(deleg.delegate, v, state.i - deleg.start);
      if (fwd !== undefined) {
        if (fwd.done === false) {
          state.done = false;
          return deliver(genIterResult(v, false));
        }
        const replayDelegate = state.done || (ctx & YIELD_FINALLY_UNSAFE) !== 0 ? undefined : suspensionFinals(state.i);
        state.done = true;
        if (fwd.rejected !== undefined && fwd.promise === undefined) {
          let reason = fwd.rejected;
          if (replayDelegate !== undefined) {
            applyGenSuspend(genSelf, state.i);
            try {
              replayFinals(replayDelegate);
            } catch (err) {
              reason = throwPayloadOf(err) ?? reason;
            }
          }
          if (asyncMode) return rejectedPromiseAbs(reason);
          throw new NudoThrow(reason);
        }
        if (fwd.promise !== undefined) {
          // Mixed fulfilled/rejected delegate return promise: pass through
          // the promise so the rejection channel is not lost.
          return fwd.promise;
        }
        if (fwd.done === true) {
          if (replayDelegate !== undefined) {
            // ABS-13 A：先内层（delegate 的 .return 已跑）后外层 finally
            applyGenSuspend(genSelf, state.i);
            try {
              replayFinals(replayDelegate);
            } catch (err) {
              if (asyncMode) return rejectedPromiseAbs(throwPayloadOf(err) ?? errorTypeAbs("Error"));
              throw err;
            }
            return deliver(genIterResult(fwd.value ?? v, true));
          }
          return deliver(finishReturn(fwd.value ?? v, ctx));
        }
        // done 不可判 → 结局不可判
        state.poisoned = true;
        return deliver(iterResultUnknown());
      }
    }
    // ABS-13 A：未委托挂起点 → 回到快照、重放 finalizer（内→外），精确完成
    // （已完成 / 已重放过 ⇒ 不再执行，native 第二次 .return 不重跑 finalizer）
    const replay = state.done || (ctx & YIELD_FINALLY_UNSAFE) !== 0 ? undefined : suspensionFinals(state.i);
    state.done = true;
    if (replay !== undefined) {
      applyGenSuspend(genSelf, state.i);
      try {
        replayFinals(replay);
      } catch (err) {
        // async generator：finalizer 抛错 ⇒ rejected promise（native 不同步抛）
        if (asyncMode) return rejectedPromiseAbs(throwPayloadOf(err) ?? errorTypeAbs("Error"));
        throw err;
      }
      return deliver(genIterResult(v, true));
    }
    return deliver(finishReturn(v, ctx));
  });
  const thr = $fnVal([], (...args: Abs[]): Abs => {
    // A1 步骤 4 真挂起：无 catch/finally 包裹 yield（live gating 保证）⇒
    // 注入异常直接抛出并关闭生成器，续体不执行。
    if (liveState) {
      const e = args.length > 0 ? args[0]! : undef();
      if (peekGenOpaque()?.kind === "live") {
        noteIterTouch(genSelf);
        const op = peekGenOpaque();
        if (op?.kind === "live") {
          for (const c of op.possible) {
            c.done = true;
            c.liveFinished = true;
            c.liveClosed = true;
          }
        }
        if (asyncMode) return rejectedPromiseAbs(e);
        throw new NudoThrow(e);
      }
      noteIterTouch(genSelf);
      {
        const op = peekGenOpaque();
        if (op?.kind === "live") {
          for (const c of op.possible) {
            c.done = true;
            c.liveFinished = true;
            c.liveClosed = true;
          }
          if (asyncMode) return rejectedPromiseAbs(e);
          throw new NudoThrow(e);
        }
      }
      if (!state.done) {
        if (liveFrame && liveRanAhead) liveRestoreAt(state.i);
        live.length = 0;
        state.i = full.length;
        liveSurfaced = Math.max(liveSurfaced, liveSeg - 1);
      }
      liveClosed = true;
      liveFinished = true;
      state.done = true;
      if (asyncMode) return rejectedPromiseAbs(e);
      throw new NudoThrow(e);
    }
    fireOnce();
    const upgraded = genSelf && genSelf.shape.k === "obj"
      ? (genSelf.shape as ObjShape).slots["throw"]?.value
      : undefined;
    if (upgraded !== undefined && upgraded !== thr) return $call(upgraded, args);
    noteIterTouch(genSelf);
    let e = args.length > 0 ? args[0]! : undef();
    {
      const op = peekGenOpaque();
      if (op?.kind === "eager") {
        const anyAbsorb = op.possible.some((c) => {
          if (c.poisoned || c.done || c.i <= 0) return false;
          const ctx = ctxs[c.i - 1] ?? 0;
          return (ctx & YIELD_TRY_CATCH) !== 0;
        });
        for (const c of op.possible) c.done = true;
        if (!anyAbsorb) {
          if (asyncMode) return rejectedPromiseAbs(e);
          throw new NudoThrow(e);
        }
        recordMayThrow(throwAbsEffect(e));
        return deliver(iterResultUnknown());
      }
    }
    // A1 步骤 4：同 .return()——不推进时间轴；未启动时恢复事前快照。
    restoreUnstartedPre();
    let ctx = suspendedCtx();
    // yield* 委托挂起点：.throw(e) 原生转发进委托的 `.throw(e)`。委托为
    // 生成器对象且挂起在内层 catch/delegate 时，按已消费下标回到委托挂起点
    // 重放内层 catch；确定抛错则交给外层 abrupt 处理，确定完成则按外层
    // 终端尾位精确收口，否则 widening 后保守返回未知。
    const deleg =
      delegationAt !== undefined && state.i > 0 && !state.done && !state.poisoned
        ? delegationAt(state.i - 1)
        : undefined;
    if (deleg !== undefined) {
      const dv = genDrainViewOf(deleg.delegate);
      const innerIdx = state.i - 1 - deleg.start;
      const innerCtx = dv?.yieldCtxs?.[innerIdx] ?? 0;
      if (innerCtx & (YIELD_TRY_CATCH | YIELD_DELEGATED_GEN)) {
        let deferredToOuter = false;
        const innerThrowAt = genThrowAtOf(deleg.delegate);
        if (innerThrowAt !== undefined) {
          let innerResult: Abs | undefined;
          let innerThrew: Abs | undefined;
          try {
            innerResult = innerThrowAt(state.i - deleg.start, e);
          } catch (err) {
            if (isNudoThrow(err)) innerThrew = throwPayloadOf(err);
            else throw err;
          }
          if (innerThrew !== undefined) {
            recordMayThrow(throwAbsEffect(innerThrew));
            e = innerThrew;
            ctx &= ~YIELD_DELEGATED_GEN;
            deferredToOuter = true;
          } else if (innerResult !== undefined) {
            const ir = readIterResult(innerResult);
            if (ir.rejected !== undefined && ir.promise === undefined) {
              e = ir.rejected;
              ctx &= ~YIELD_DELEGATED_GEN;
              deferredToOuter = true;
            } else if (ir.rejected !== undefined && ir.promise !== undefined) {
              if (asyncMode) return ir.promise;
              throw new NudoThrow(ir.rejected);
            } else if (ir.done === true) {
              const tailSafe = starTailSafe[state.i - 1] === true;
              const resumeSafe = starResumeSafe[state.i - 1] === true;
              const delegEnd = deleg.start + deleg.count;
              const tailTrimmed = full.length - delegEnd;
              const outerCtx = ctx;
              const frameOk = frameReplayUsable();
              const finalsBlocked =
                (outerCtx & (YIELD_FINALLY_UNSAFE | YIELD_FINALLY_YIELDS | YIELD_FINALLY_RETURNS)) !== 0;
              const outerFinalsList =
                (outerCtx & YIELD_TRY_FINALLY) !== 0
                  ? finalsBlocked
                    ? undefined
                    : suspensionFinals(state.i)
                  : [];
              const outerFinalsSafe =
                (outerCtx & YIELD_TRY_FINALLY) === 0 ||
                (outerFinalsList !== undefined);
              const baseExact =
                frameOk &&
                outerFinalsSafe &&
                deferred === undefined &&
                !state.poisoned;
              // Non-terminal resume: outer continuation has only constant
              // yields / pure reads and no active finalizers. Require outer
              // and delegate capture-name sets disjoint so replaying the inner
              // catch cannot be clobbered by later outer timeline snapshots.
              if (baseExact && tailTrimmed > 0 && resumeSafe) {
                const innerFrame = genSuspendFrameOf(deleg.delegate);
                const innerNames = innerFrame ? innerFrame.hooks.names : undefined;
                const outerHooks = genEnvHooks();
                const outerNames = outerHooks?.names;
                const hooksNamed =
                  (!innerFrame || innerNames !== undefined) &&
                  (!outerHooks || outerNames !== undefined);
                let disjoint = true;
                if (innerNames && innerNames.length > 0 && outerNames && outerNames.length > 0) {
                  const outerSet = new Set(outerNames);
                  for (const name of innerNames) {
                    if (outerSet.has(name)) {
                      disjoint = false;
                      break;
                    }
                  }
                }
                if (
                  (outerCtx & YIELD_TRY_FINALLY) === 0 &&
                  hooksNamed &&
                  disjoint
                ) {
                  const oldI = state.i;
                  const nextYield = full[delegEnd]!;
                  state.done = false;
                  state.i = delegEnd + 1;
                  applyGenSuspend(genSelf, state.i);
                  if (live.length > 0) {
                    live.splice(0, Math.min(live.length, delegEnd + 1 - oldI));
                  }
                  if (genSelf) noteHeapWrite(genSelf);
                  return deliver(genIterResult(nextYield, false));
                }
              }
              if (baseExact && tailTrimmed <= 0 && (tailSafe || resumeSafe)) {
                state.done = true;
                state.i = full.length;
                live.length = 0;
                if (outerFinalsList !== undefined && outerFinalsList.length > 0) {
                  try {
                    replayFinals(outerFinalsList);
                  } catch (err) {
                    const payload = throwPayloadOf(err) ?? errorTypeAbs("Error");
                    if (asyncMode) return rejectedPromiseAbs(payload);
                    throw new NudoThrow(payload);
                  }
                }
                if (genSelf) noteHeapWrite(genSelf);
                return deliver(genIterResult(unknown, true));
              }
              widenAllCaptured();
              state.poisoned = true;
              return deliver(iterResultUnknown());
            } else if (ir.done === false) {
              widenDelegateCaptured(deleg.delegate);
              widenAllCaptured();
              state.poisoned = true;
              return deliver(genIterResult(ir.value ?? unknown, false));
            } else {
              widenDelegateCaptured(deleg.delegate);
              widenAllCaptured();
              state.poisoned = true;
              if (
                innerCtx & (YIELD_CATCH_THROWS | YIELD_CATCH_RETHROWS) ||
                (ctx & (YIELD_CATCH_THROWS | YIELD_CATCH_RETHROWS)) !== 0
              ) {
                recordMayThrow(throwAbsEffect(e));
              }
              return deliver(iterResultUnknown());
            }
          }
        }
        if (!deferredToOuter) {
          widenDelegateCaptured(deleg.delegate);
          widenAllCaptured();
          state.poisoned = true;
          if (
            innerCtx & (YIELD_CATCH_THROWS | YIELD_CATCH_RETHROWS) ||
            (ctx & (YIELD_CATCH_THROWS | YIELD_CATCH_RETHROWS)) !== 0
          ) {
            recordMayThrow(throwAbsEffect(e));
          }
          return deliver(iterResultUnknown());
        }
      }
    }
    // ABS-13 A：无 catch 吸收时 finalizer 会执行——在把 state 标 done 前取列表
    const replayThrow =
      state.done ||
      (ctx & YIELD_TRY_CATCH) !== 0 ||
      (ctx & YIELD_FINALLY_UNSAFE) !== 0
        ? undefined
        : suspensionFinals(state.i);
    state.done = true;
    if (ctx & YIELD_TRY_CATCH) {
      // 注入异常被 catch 吸收。catch 体在 eager 收集期未执行，但若转译期已
      // 提供可重放 thunk，则按活动 catch 链（内→外）与包围 finalizer 的
      // native 顺序重放；任一活动 catch 不可重放则整体 fail-closed 宽化。
      const catchYields = (ctx & YIELD_CATCH_YIELDS) !== 0;
      const rethrowsIntoCatch = (ctx & YIELD_CATCH_RETHROWS) !== 0;
      const delegatedGen = (ctx & YIELD_DELEGATED_GEN) !== 0;
      const remaining = full.length - state.i;
      const catchFinals =
        !catchYields && (ctx & YIELD_FINALLY_UNSAFE) === 0
          ? suspensionFinals(state.i)
          : undefined;
      const chain = state.i > 0 ? catchReplays[state.i - 1] : undefined;
      const nearestEntry =
        chain !== undefined && chain.length > 0 ? chain[chain.length - 1] : undefined;
      const catchSplit =
        nearestEntry !== undefined && catchFinals !== undefined
          ? Math.max(0, Math.min(nearestEntry[1], catchFinals.length))
          : undefined;
      // Inner try/finally finalizers execute before the nearest catch body;
      // finalizers at/above the catch entry (same try + outer) execute after it.
      const catchPreFinals =
        catchFinals !== undefined && catchSplit !== undefined
          ? catchFinals.slice(catchSplit)
          : [];
      const catchPostFinals =
        catchFinals !== undefined && catchSplit !== undefined
          ? catchFinals.slice(0, catchSplit)
          : catchFinals;
      const finalsSafe =
        (ctx & YIELD_FINALLY_UNSAFE) === 0 &&
        ((ctx & YIELD_TRY_FINALLY) === 0 || catchFinals !== undefined);
      const chainReplayable =
        frameReplayUsable() &&
        finalsSafe &&
        chain !== undefined &&
        chain.length > 0 &&
        chain.every((entry) => typeof entry[0] === "function");
      if (chainReplayable && chain !== undefined) {
        const replayChain = chain as readonly (readonly [((err: Abs) => void) | undefined, number])[];
        const finalsList = catchFinals ?? [];
        applyGenSuspend(genSelf, state.i);
        if (genSelf) noteHeapWrite(genSelf);
        let cursor = finalsList.length;
        let err = e;
        let handled = false;
        for (let ci = replayChain.length - 1; ci >= 0; ci--) {
          const entry = replayChain[ci]!;
          const fn = entry[0]!;
          const finalCount = Math.max(0, Math.min(entry[1], cursor));
          // Finalizers nested inside this catch's try run before the catch body.
          for (let j = cursor - 1; j >= finalCount; j--) {
            try {
              finalsList[j]!();
            } catch (errObj) {
              err = throwPayloadOf(errObj) ?? errorTypeAbs("Error");
            }
          }
          cursor = finalCount;
          try {
            fn(err);
            handled = true;
            break;
          } catch (errObj) {
            err = isNudoThrow(errObj)
              ? (errObj.absValue ?? errorTypeAbs("Error"))
              : (throwPayloadOf(errObj) ?? errorTypeAbs("Error"));
          }
        }
        if (handled) {
          if (remaining > 0) {
            // Continuation has more collected yields: catch timing/effects are
            // replayed but later writes are unmodeled; widen catch bindings and
            // keep the conservative poisoned result (do not run finalizers yet).
            applyCatchWrites();
            if (ctx & YIELD_CATCH_THROWS) recordMayThrow(throwAbsEffect(e));
            state.poisoned = true;
            return deliver(iterResultUnknown());
          }
          let finalErr: Abs | undefined;
          // Remaining enclosing finalizers run inner→outer after the catch.
          for (let j = cursor - 1; j >= 0; j--) {
            try {
              finalsList[j]!();
            } catch (errObj) {
              finalErr = throwPayloadOf(errObj) ?? errorTypeAbs("Error");
            }
          }
          if (finalErr !== undefined) {
            if (asyncMode) return rejectedPromiseAbs(finalErr);
            throw new NudoThrow(finalErr);
          }
          if (ctx & YIELD_CATCH_THROWS) recordMayThrow(throwAbsEffect(e));
          return deliver(genIterResult(unknown, true));
        }
        // No catch absorbed the error: run remaining outer finalizers and
        // propagate the (possibly finalizer-overridden) throw.
        let finalErr: Abs | undefined;
        for (let j = cursor - 1; j >= 0; j--) {
          try {
            finalsList[j]!();
          } catch (errObj) {
            finalErr = throwPayloadOf(errObj) ?? errorTypeAbs("Error");
          }
        }
        const thrown = finalErr ?? err;
        recordMayThrow(throwAbsEffect(thrown));
        if (asyncMode) return rejectedPromiseAbs(thrown);
        throw new NudoThrow(thrown);
      }
      // Legacy conservative path: catch bodies are not replayed; replay any
      // inner pre-catch finalizers, widen bindings the catch may write, then
      // replay post-catch finalizers on the widened state.
      if (catchFinals !== undefined) {
        try {
          if (catchPreFinals.length > 0) replayFinals(catchPreFinals);
          applyCatchWrites();
          if (catchPostFinals !== undefined && catchPostFinals.length > 0) {
            replayFinals(catchPostFinals);
          }
        } catch (err) {
          if (asyncMode) return rejectedPromiseAbs(throwPayloadOf(err) ?? errorTypeAbs("Error"));
          throw err;
        }
      } else {
        if (ctx & YIELD_TRY_FINALLY) {
          // ABS-13：catch 吸收后 finally 仍执行；无安全重放时退回 C 的 join
          // 过近似（不能只留挂起点快照：finalizer 副作用会形成 never-exact）。
          joinGenSuspendTerminal(genSelf);
        }
        // Widen after join/restore so catch-written bindings are not reverted
        // to a stale snapshot by joinGenSuspendTerminal.
        applyCatchWrites();
      }
      // 注入异常被 catch 吸收——catch 体在 eager 收集期未执行，但**转译期**
      // 已算出它是否含 throw 语句（YIELD_CATCH_THROWS）。只有会抛的 catch
      // 体才记 may-throw：不含 throw 的 catch 体原生必吸收注入异常（如
      // `catch (e) { return "caught"; }`）——此前无条件记 may-throw 把
      // 「可能重抛」当既定事实 ⇒ 合法代码 L2 门禁假红，且与 async 生成器
      // 同形状（不记）结论相反。
      if (ctx & YIELD_CATCH_THROWS) {
        recordMayThrow({
          kind: "Error",
          cause: "generator .throw() into try/catch — catch body rethrows the injected error",
        });
      }
      // R1a：catch 静态事实（transpile 标注位）+ 收集序列分类吸收结局——
      // catch 体不含 yield 且可能重抛只进无 catch 外层（64 未置）、挂起点
      // 后无剩余已收集 yield（线性序列尾）、非 yield* 委托进生成器对象
      // （128：.throw 转发进内层，内层 catch 吸收后续体不可分类）⇒ 吸收必
      // 完成生成器（catch return / fallthrough 跑到体末 / 重抛→may-throw
      // 已记）：done 折 true；值域保持 unknown（catch 体未执行，return
      // 表达式不可判）。其余（catch 含 yield 可再交付 / 重抛可被外层 catch
      // 二次吸收 / 挂起点后还有 yield 会续体 / 生成器委托）→ 布尔域 + poisoned。
      if (!catchYields && !rethrowsIntoCatch && !delegatedGen && remaining <= 0) {
        return deliver(genIterResult(unknown, true));
      }
      state.poisoned = true;
      return deliver(iterResultUnknown());
    }
    // ABS-13：无 catch 吸收 ⇒ 外围 finalizer 执行。有可重放 thunk 时精确
    // 重放（内→外）；否则退回 C 的 join 过近似，避免 wrong-exact。
    if (replayThrow !== undefined) {
      applyGenSuspend(genSelf, state.i);
      try {
        replayFinals(replayThrow);
      } catch (err) {
        // async generator：finalizer 抛错覆盖原 throw，交付 rejected promise
        if (asyncMode) return rejectedPromiseAbs(throwPayloadOf(err) ?? e);
        throw err;
      }
    } else if (ctx & YIELD_TRY_FINALLY) {
      if (ctx & YIELD_FINALLY_THROWS) {
        recordMayThrow({
          kind: "Error",
          cause: "generator finalizer may throw and override abrupt completion",
        });
      }
      joinGenSuspendTerminal(genSelf);
    }
    // Bug 141：async generator 的 .throw() 返回**拒绝 promise**（原生不同步抛）
    if (asyncMode) return rejectedPromiseAbs(e);
    throw new NudoThrow(e);
  });
  // Bug 240：协议方法与 yield 元素装 **internal 槽**——原生生成器对象**没有
  // 任何自有可枚举属性**（Object.keys / Object.getOwnPropertyNames / for-in
  // 恒空；hasOwnProperty("next") 恒 false）。internal 槽在枚举面 / 自有面
  // 不可见，$get / $in 照常直读直查（"next" in g 恒 true，与原生一致）。
  // **数字下标槽保留**（族 01 结论：Bug 22 的「数字下标读（历史口径）继续可
  // 读 yield 值」——`g[0]` 仍折 yield 值；与 Bug 240 报告的原生口径
  // `g[0] === undefined` 冲突，见分片报告「与族 01 结论冲突」条）。
  const slots: Record<string, { value: Abs; internal?: boolean; symbolKey?: boolean }> = {
    next: { value: next, internal: true },
    return: { value: ret, internal: true },
    throw: { value: thr, internal: true },
    constructor: { value: generatorFunctionCtor(), internal: true },
  };
  for (let i = 0; i < els.length; i++) {
    slots[String(i)] = { value: els[i]!, internal: true };
  }
  const g = abs({ k: "obj", slots }, undefined, undefined, conf);
  // 协议三方法闭包在 g 落地后才能被外部调用 ⇒ 此刻回填触发身份是安全的。
  genSelf = g;
  genForkHooksReady();
  /**
   * ABS-13：`$forOf` 先 eager 排空元素，循环体 break 时生成器已 done——
   * 按「已消费 i+1 个 yield」把消费指针拨回挂起点，再走 `.return()` 的既有
   * 语义（快照恢复 / finalizer 重放 / `yield*` 委托转发）。帧不可用
   * （路径敏感 / 延迟异常 / 无快照）⇒ 返回 undefined，调用方回退 sound 面。
   */
  registerGenReturnAt(g, (k: number, v: Abs): Abs | undefined => {
    if (liveState) {
      if (peekGenOpaque()?.kind === "live") {
        noteIterTouch(g);
        const op = peekGenOpaque();
        if (op?.kind === "live") {
          for (const c of op.possible) {
            c.done = true;
            c.liveFinished = true;
            c.liveClosed = true;
            c.i = op.sharedFull.length;
          }
        }
        return genIterResult(v, true);
      }
      if (liveClosed) return genIterResult(v, true);
      noteIterTouch(g);
      {
        const op = peekGenOpaque();
        if (op?.kind === "live") {
          for (const c of op.possible) {
            c.done = true;
            c.liveFinished = true;
            c.liveClosed = true;
            c.i = op.sharedFull.length;
          }
          return genIterResult(v, true);
        }
      }
      if (!liveFinished) {
        suppressLiveSync = true;
        try {
          liveState.finalize?.(g, false);
        } finally {
          suppressLiveSync = false;
        }
      }
      const kk = Math.max(0, Math.min(Math.floor(k), full.length));
      if (liveFrame) liveRestoreAt(kk);
      liveClosed = true;
      liveFinished = true;
      state.done = true;
      state.i = full.length;
      live.length = 0;
      liveSurfaced = Math.max(liveSurfaced, liveSeg - 1);
      return genIterResult(v, true);
    }
    fireOnce();
    const frame = genSuspendFrameOf(g);
    // 无 frame = 体没有外层自由写（genOuterFreeWriteNames 为空）⇒ 不需要
    // 快照即可重放；frame 存在但被 sound 守卫禁用 ⇒ 回退 C。
    if (frame !== undefined && !frame.enabled) return undefined;
    noteIterTouch(g);
    {
      const op = peekGenOpaque();
      if (op?.kind === "eager") {
        for (const c of op.possible) c.done = true;
        return iterResultUnknown();
      }
    }
    if (state.poisoned) return iterResultUnknown();
    const kk = Math.max(1, Math.min(Math.floor(k), full.length));
    state.done = false;
    state.i = kk;
    // 终态 → 挂起点的回溯：时间轴是单调前进的，先归零再 apply
    if (frame) {
      noteHeapWrite(g);
      noteGenSuspendFrameWrite(frame);
      frame.lastApplied = 0;
      applyGenSuspend(genSelf, kk);
    }
    return $call(ret, [v], g);
  });
  /** Delegated `.throw(e)` forwarded to this generator at consumed yield `k`:
   * rewind to the suspension snapshot and run the real `.throw` path (catch
   * replay / finalizer / rethrow), returning its iterResult or throwing. */
  registerGenThrowAt(g, (k: number, err: Abs): Abs | undefined => {
    if (liveState) return undefined;
    fireOnce();
    const frame = genSuspendFrameOf(g);
    if (frame !== undefined && !frame.enabled) return undefined;
    noteIterTouch(g);
    if (peekGenOpaque()?.kind === "eager") return undefined;
    if (state.poisoned) return undefined;
    if (!Number.isFinite(k) || k <= 0 || k > full.length) return undefined;
    const kk = Math.floor(k);
    state.done = false;
    state.i = kk;
    if (frame) {
      noteHeapWrite(g);
      noteGenSuspendFrameWrite(frame);
      frame.lastApplied = 0;
      applyGenSuspend(genSelf, kk);
    }
    return $call(thr, [err], g);
  });
  // A11 · 槽位启用：生成器对象身份从「按 next / @@iterator 槽启发式」升级为
  // 随 Abs 值携带的 brand。形状仍是闭 obj（**不动** Shape 判别联合），
  // subst / snapshot / join / absKey 整包搬运；dts 的 `Generator<T>` 泛型
  // 实参仍由 service 侧 iteratorTSType 推导 ⇒ 不输出裸名（TS2314）。
  g.facets = {
    ...(g.facets ?? {}),
    brand: asyncMode ? "AsyncGenerator" : "Generator",
    // A11 残余：`Generator<T, TReturn, TNext>` 的第 2 实参。retVal 是
    // 构造期收集的 return 域（已有，见本文件 ret 计算）。
    genReturn: retVal,
    // A11 残余 · TNext：引擎**不建模** `.next(v)` 的入参（`$yield` 恒返
    // unknown，`next` 槽是零形参 `$fnVal` ⇒ v 被静默丢弃）⇒ 填最保守的
    // `unknown`（= TS 该类型形参的默认值，不假精确）。这样槽位、搬运链、
    // `facetKey`、dts 第三实参投影全部**真实接通**，为 A1 步骤 4 真挂起后
    // 填真实 v 域预置接线；在此之前三实参是**保守域**，不是精度承诺。
    genNext: unknown,
    // 「第三种」：完整收集序列随值搬运，作为 dts 元素域的单一真值来源。
    // 取 `full`（= $gen 的 ys.els）而非 `els` —— 后者是 $arr 之后可能被
    // widen 的结构近似（Bug 53 注释：完整序列才是 next()/侧表的权威数据）。
    // 数组做一次快照，Abs 元素按引用共享（与 genReturn 同口径）。
    genElements: [...full],
  };
  // Bug 83：@@iterator 自返槽——闭包捕获 g（槽值在 g 落地后驻留；
  // shape 按引用共享，此处写入即生效）
  // Bug 141：async generator 装 @@asyncIterator（自返）+ @@toStringTag
  // （"[object AsyncGenerator]"）——不装 @@iterator（原生 async generator
  // 只有 async 迭代面）。
  // Bug 240：协议面槽同样 internal（枚举面不可见）。
  // Bug 240：这三个槽建模的是**真 symbol 键**（Symbol.iterator /
  // Symbol.asyncIterator / Symbol.toStringTag）——按仓里既有的符号键投影
  // 机制（Bug 73 / Bug 149：`"@@X"` 槽 + `Slot.symbolKey` 标记）补上
  // symbolKey 标记，与用户写的 `[Symbol.X]` 静态字段建模同形。
  if (asyncMode) {
    slots["@@asyncIterator"] = { value: genSelfIteratorFn(g), internal: true, symbolKey: true };
    slots["@@toStringTag"] = { value: strLit("AsyncGenerator"), internal: true, symbolKey: true };
  } else {
    slots["@@iterator"] = { value: genSelfIteratorFn(g), internal: true, symbolKey: true };
    // 族 65 · Bug 240（BC #45）：同步生成器补 @@toStringTag = "Generator"
    // ——原生 %GeneratorPrototype%[Symbol.toStringTag] = "Generator" ⇒
    // `Object.prototype.toString.call(g())` 原生是 "[object Generator]"，
    // 此前引擎无该槽 ⇒ 折 "[object Object]"（自信的错值）。
    // 槽同样 internal + symbolKey ⇒ 自有面 / 枚举面不可见（原生生成器对象
    // 无任何自有可枚举属性）、gOPS 面不可见（原生 gOPS(g()) === []）。
    // **不**改生成器对象的 Abs 形状（仍是闭 obj）——「生成器身份在类型投影
    // 面可见」需 brand("Generator") 建模层改造，属 A 类架构债（见交回报告）。
    slots["@@toStringTag"] = { value: strLit("Generator"), internal: true, symbolKey: true };
  }
  registerGenElements(g, live);
  registerGenDrain(g, {
    consumed: () => state.i,
    yieldCtxs: ctxs,
    delegateInfo: () => (liveState ? liveDelegateInfo() : deferred),
    drain: (): Abs[] => {
      if (peekGenOpaque()) return [];
      noteIterTouch(genSelf);
      if (peekGenOpaque()) return [];
      const remaining = [...live];
      live.length = 0;
      if (liveState) {
        if (!liveFinished && !liveClosed) {
          while (!liveFinished) liveAdvanceOne();
        }
        state.i = full.length;
        state.done = true;
        return remaining;
      }
      state.i = full.length;
      state.done = true;
      // A1 步骤 4：迭代整体消费 = 体跑到末尾 ⇒ 推进到终态格（同 next 耗尽）
      applyGenSuspend(g, full.length + 1);
      return remaining;
    },
    // peek 供数组解构 lowering 的逐项投影（按消费位读，不推进）——族 01
    // 口径：数字下标读可见 yield 值。
    peek: (i: number): Abs | undefined => (i < live.length ? live[i] : undef()),
    peekAll: (): Abs[] => [...live],
    exact: liveState ? true : exact,
  });
  if (liveState) {
    liveState.finalize = (target: Abs, forDrain: boolean): void => {
      if (peekGenOpaque()?.kind === "live") return;
      noteIterTouch(target);
      if (peekGenOpaque()?.kind === "live") return;
      if (liveClosed) return;
      const drainMode = forDrain || iterForkArmActive();
      let ran = false;
      while (!liveFinished) {
        liveAdvanceOne();
        ran = true;
      }
      if (ran) {
        liveRanAhead = true;
        if (liveFrame) {
          if (drainMode) {
            if (!state.done) liveRestoreAt(state.i);
          } else {
            liveJoinSnapshots();
          }
        }
      }
      liveSyncTarget(target);
    };
    liveState.replay = (): void => {
      if (!liveStarted) return;
      const last = liveSeg - 1;
      for (let k = liveSurfaced + 1; k <= last; k++) {
        const t = liveSurface(k);
        if (t !== undefined) {
          state.done = true;
          liveClosed = true;
          throw new NudoThrow(t);
        }
      }
    };
    registerGenReplay(g, () => liveState.replay?.());
  } else if (deferred?.effectTimeline) {
    const timeline = deferred.effectTimeline;
    registerGenReplay(g, () => {
      const last = timeline.length - 1;
      for (let k = softSurfaced + 1; k <= last; k++) {
        const list = timeline[k];
        if (list) for (const e of list) recordGenEffect(`replay:${k}:${effectDedupKey(e)}`, e);
      }
      if (last > softSurfaced) softSurfaced = last;
    });
  }
  if (deferred) registerGenDeferred(g, deferred);
  // R2b：每次 gen() 调用产出新生成器对象——打新鲜实例标
  return markFreshInstance(g);
}

/**
 * 族 58 · Bug 4：%GeneratorPrototype% 的**协议面**方法值（next / return /
 * throw）——原生 generator 函数 `g` 的 `g.prototype`（原型对象）**继承**
 * %GeneratorPrototype% 的三个协议方法（node v26.10.0 实测：
 * `typeof g.prototype.next === "function"`；`Object.getOwnPropertyNames(
 * g.prototype)` === []——协议方法**不是**原型对象的自有键，原生在原型链上）。
 *
 * 引擎此前不给该面（`g.prototype.next` 折 exact undefined——wrong-exact：
 * 原生是函数）。
 *
 * 值语义：apply 时按**接收者**派发——
 * - 接收者是生成器对象（内部 next/return/throw 槽）→ 转发到该槽的函数
 *   （原生 `g.prototype.next.call(it)` 与 `it.next()` 同款语义）；
 * - 否则原生定抛 TypeError（"Method [Generator].prototype.next called on
 *   incompatible receiver"）。
 *
 * 槽位装配（原型对象的内层 obj）由 containers/member.ts 的
 * generatorProtoBrandOf 接线（该文件不在本分片的可改面——见报告的越界
 * 诉求；一行调用即可）；协议槽标 **internal**——原生该方法在原型链上而非
 * 自有键 ⇒ hasOwnProperty / gOPN / 枚举面不可见（与原生一致）。
 */
/** function* 体：收集所有 yield 值；返回带迭代器协议面的生成器对象 Abs；
 *  抽象分支时降 conf（P0-6）
 *
 * Bug 58：调用生成器是原生全操作——体只在首个 next() 执行。body() eager
 * 执行的体内效果（成员读 may-throw / 显式 throw）不折进**调用方** throws
 * 域——以捕获式 may-throw 帧包裹：soft 效果与 NudoThrow 挂生成器对象
 * （Bug 34 延迟重放：首个触达抛点的 next()/迭代消费，仅构造不消费不
 * 表面）。yield 收集保持 eager（既有值域建模，注释口径不变）。
 * Bug 2：thunk 返回值 = 终末 return 值——不再丢弃，经 makeGenObject 在
 * 首个 done:true 作为 value 交付（node 实测：此后 next 回 undefined）。
 * Bug 22：结果从 yield 元组数组改为生成器对象（next/return/throw 方法面 +
 * constructor 身份）；元素域经侧表保留（$arr 的 ≤cap tuple / >cap arr
 * widen 策略不变），迭代路径（for-of/spread/Array.from）继续工作。
 * Bug 53：侧表/next() 消费完整收集序列（ys.els）——$arr >cap widen 只影响
 * 形状槽（类型面），不再把 >8 yield 截断成单元素流。
 * Bug 52：yield 点 try 上下文（ys.ctxs，$yield 第二实参）随序列传递——
 * .return()/.throw() 挂起点语义见 makeGenObject。
 * Bug 141：asyncMode（第二实参）= async generator 面——迭代结果经 promise
 * 交付（next/return/throw 返 promise）、装 @@asyncIterator 自返槽与
 * @@toStringTag "AsyncGenerator"（原生 async function* / async * 方法）。 */
function collectGenBody(
  body: () => Abs,
  asyncMode: boolean,
  hooks?: GenSuspendHooks,
): { gen: Abs; frame: GenSuspendFrame | undefined } {
  const ys: GenYieldCollector = { els: [], ctxs: [], finals: [], catchWrites: [], catchReplays: [], starTailSafe: [], starResumeSafe: [], asyncMode };
  const marker = getGenPathSensitive();
  const prevOverride = getGenJoinOverride();
  setGenJoinOverride(null);
  pushYieldCollector(ys);
  // A1 步骤 4：挂起点时间轴帧（仅当转译侧提供了 capture/restore 钩子）
  const frame: GenSuspendFrame | undefined = hooks
    ? { hooks, timeline: [], enabled: true, lastApplied: 0 }
    : undefined;
  if (frame && hooks) frame.pre = hooks.capture();
  genSuspendStack().push(frame);
  // Bug 229：本帧的 yield* 委托表（.return(v) 转发用）——与 yieldStack 平行
  // 压栈，$yieldStar 记入（起始下标 + 元素数 + 委托对象 + 并出元素）。
  const delegations: GenDelegation[] = [];
  genDelegationStack().push(delegations);
  pushMayThrowFrame();
  // A1 fallback 效果时间轴帧（与 genSuspendStack 同款哨兵隔离：无效果帧时
  // 也压一格，避免嵌套生成器的 yield 把效果记进外层桶）。
  const effectFrame: GenEffectFrame | undefined = {
    ys,
    baselineSoft: softFrameActiveAls.getStore()?.length,
    buckets: [],
    forceFirst: false,
  };
  genEffectStack().push(effectFrame);
  let retVal: Abs | undefined;
  let thrown: Abs | undefined;
  let thrownAt: number | undefined;
  let soft: MayThrowEffect[] = [];
  let controlToken: unknown;
  let localExits: Abs[] = [];
  try {
    // Bug 2：终末 return 值（transpile 侧 withImplicitReturn 保证有返回）。
    // Bug 99：体内 $loopReturn 的目标边界是本 thunk——本地开 loopExits
    // 作用域收抽象循环吸收的早退臂值，并入终末值域（`while (c) return 5;
    // return 9;` 终末 5 | 9，不再折单臂 5，也不漏成外层函数幻影臂）。
    retVal = asAbsVal(
      loopExitsAls.run([], () => {
        try {
          return body();
        } finally {
          localExits = loopExitsAls.getStore() ?? [];
        }
      }),
    );
  } catch (e) {
    // 控制流 token（fork/循环返回）不是迭代期异常——不得吞
    if (isNudoReturn(e) || isNudoBreak(e) || isNudoContinue(e)) controlToken = e;
    // Bug 34：体内异常不再静默吞掉——延迟到消费点重放（见 makeGenObject）
    else {
      thrown = throwPayloadOf(e);
      thrownAt = ys.els.length;
    }
  } finally {
    // token 再抛路径保持丢弃式（旧行为）；正常/延迟异常路径保留帧内
    // soft 效果挂生成器对象（gate 面：消费点重记，见 registerGenDeferred）
    soft = popMayThrowFrame(controlToken !== undefined);
    genEffectStack().pop();
    popYieldCollector();
    genDelegationStack().pop();
    genSuspendStack().pop();
    if (controlToken !== undefined) throw controlToken;
  }
  // A1 步骤 4：时间轴的**终态格** = 体跑完之后、步骤 1 的 finally join
  // 已折回的外层绑定状态。生成器被 next() 耗尽 / 整体迭代时回放到这一格
  // ⇒ 既不会停在首个挂起点（wrong-exact），也不越过 sound 的 join。
  // 无钩子（frame === undefined）时零开销。
  if (frame) {
    noteGenSuspendFrameWrite(frame);
    frame.timeline.push(frame.hooks.capture());
  }
  // Bug 99：早退臂并入终末值域（throw/token 路径上已推臂同样算数——
  // 返回路径可能已先于 throw 完成）
  const ret: Abs =
    localExits.length > 0 ? localExits.reduce((a, b) => joinAbs(a, b), retVal ?? undef()) : (retVal ?? undef());
  // Bug 53：完整收集序列是 next()/侧表的权威数据；$arr(ys.els) 只产形状/conf
  // （>cap widen 成 arr 是类型面合法过近似，不再吞掉元素序列）。
  // Bug 52：fork join / 路径敏感后索引与臂对位不可信——全序列过近似：
  // 任一臂出现过的 try 位并入每个 yield 点（保守，不做定值）。
  const joined = getGenJoinOverride();
  const pathSensitive = joined !== null || getGenPathSensitive() > marker;
  // A1 fallback 效果时间轴收口：把未 flush 的尾部 soft 归到终段（当前已
  // 产出 yield 数），路径敏感 / try 内 yield / 帧栈不可判统一保守归首段。
  const effBuckets = effectFrame ? effectFrame.buckets : [];
  if (soft.length > 0) {
    const seg = ys.els.length;
    let b = effBuckets[seg];
    if (!b) effBuckets[seg] = b = [];
    b.push(...soft);
    soft = [];
  }
  const allSoft: MayThrowEffect[] = [];
  for (const list of effBuckets) if (list) allSoft.push(...list);
  let effectTimeline: MayThrowEffect[][] | undefined;
  if (allSoft.length > 0) {
    // 多臂 fork/switch join（joined !== null）的臂序列是拼接抽象序列，段号
    // 不可逐路径对齐 ⇒ 保守归首段；yield* 的未知长度 pathSensitive 不在此
    // 列（委托段号仍线性可对齐）。
    effectTimeline =
      joined !== null || effectFrame?.forceFirst
        ? [allSoft]
        : effBuckets.map((b) => b ?? []);
  }
  const deferred: GenDeferred | undefined =
    thrown === undefined && allSoft.length === 0
      ? undefined
      : {
          throw: thrown,
          soft: effectTimeline ? [] : allSoft,
          ...(effectTimeline ? { effectTimeline } : {}),
          ...(thrown !== undefined && joined === null && thrownAt !== undefined
            ? { throwAt: thrownAt }
            : {}),
        };
  // A1 步骤 4 sound 守卫：fork 臂序列是 join（不是线性时间轴）、体内延迟
  // 异常 ⇒ 整帧禁用，严格回退到步骤 1 的 join(事前, 事后) 过近似。
  //
  // ABS-13：`yield*` 委托**不再无条件禁用**——线性、可对齐的委托
  // （每个委托元素与收集序列逐项同一 Abs、无区间重叠、下标在界内）在
  // 外层每个挂起点记录的是**外层**绑定（yield* 期间外层体本就暂停），
  // 恢复/重放仍可信；只有对齐校验失败（fork 合并致下标漂移）才禁用。
  const delegationAligned =
    delegations.length === 0 ||
    (() => {
      const seen = new Set<number>();
      for (const d of delegations) {
        for (let i = 0; i < d.count; i++) {
          const idx = d.start + i;
          if (idx < 0 || idx >= ys.els.length) return false;
          if (ys.els[idx] !== d.els[i]) return false;
          if (seen.has(idx)) return false;
          seen.add(idx);
        }
      }
      return true;
    })();
  if (frame && (pathSensitive || thrown !== undefined || !delegationAligned)) {
    frame.enabled = false;
  }
  const emit = (gen: Abs): { gen: Abs; frame: GenSuspendFrame | undefined } => {
    if (frame) installGenSuspendFrame(gen, frame);
    return { gen, frame };
  };
  let ctxs = ys.ctxs;
  if (pathSensitive && ys.ctxs.length > 0) {
    const mask = ys.ctxs.reduce((a, b) => a | b, 0);
    if (mask !== 0) ctxs = ys.els.map(() => mask);
  }
  if (joined) {
    setGenJoinOverride(prevOverride);
    const js = joined.shape;
    const els =
      js.k === "tuple" ? [...js.elements] : js.k === "arr" ? [js.element] : [unknown];
    return emit(makeGenObject(
      els,
      joined.conf === "exact" ? ("path" as Confidence) : joined.conf,
      ret,
      deferred,
      ys.els,
      ctxs,
      false,
      asyncMode,
      delegations,
      ys.finals,
      undefined,
      ys.catchWrites,
      ys.catchReplays,
      ys.starTailSafe,
      ys.starResumeSafe,
    ));
  }
  setGenJoinOverride(prevOverride);
  const arr = $arr(ys.els);
  const as = arr.shape;
  const els = as.k === "tuple" ? [...as.elements] : as.k === "arr" ? [as.element] : [unknown];
  if (getGenPathSensitive() > marker) {
    return emit(makeGenObject(
      els,
      arr.conf === "exact" ? ("path" as Confidence) : arr.conf,
      ret,
      deferred,
      ys.els,
      ctxs,
      false,
      asyncMode,
      delegations,
      ys.finals,
      undefined,
      ys.catchWrites,
      ys.catchReplays,
      ys.starTailSafe,
      ys.starResumeSafe,
    ));
  }
  // R1b：线性收集（非路径敏感）→ drain 视图 exact：消费端重组数组可越过
  // TUPLE_LITERAL_CAP 出 exact 元组（路径敏感拼接序列不可，退 widened arr）
  return emit(makeGenObject(els, arr.conf, ret, deferred, ys.els, ctxs, true, asyncMode, delegations, ys.finals, undefined, ys.catchWrites, ys.catchReplays, ys.starTailSafe, ys.starResumeSafe));
}

/**
 * A1 步骤 3（2026-11-07）：把 `body()` 从**构造期**挪到**首个消费点**。
 *
 * 构造期只产一个「空壳」生成器对象（协议槽齐全、序列为空、conf 保守），
 * 并登记一次触发器；7 个元素面读出（`match-iter.ts`）+ 协议三方法
 * （`makeGenObject` 的 `fireOnce`）任一先触达，才通过 `collectGenBody`
 * 跑一次体并把完整结果 in-place 合并回壳 ⇒ 副作用只发生一次（绕开
 * 实验 E 的「重跑重复副作用」），且 body thunk 捕获活绑定（实验 D）
 * ⇒ 跨函数消费读到的是消费时刻的外层值（§5.3 R3-b 与原生一致）。
 */
export function $gen(
  body: (() => Abs) | (() => Generator),
  asyncMode = false,
  hooks?: GenSuspendHooks,
  live = false,
): Abs {
  if (live) {
    // A1 步骤 4 真挂起：body 是宿主生成器工厂；构造期仍只产空壳，首次
    // `next()` 起逐段推进（非绑定副作用 / may-throw / throw 按段计时）。
    const full: Abs[] = [];
    const liveArr: Abs[] = [];
    const liveState: GenLiveState = {
      full,
      live: liveArr,
      factory: body as () => Generator,
      hooks,
    };
    const shell = makeGenObject(
      [],
      "path",
      undef(),
      undefined,
      full,
      [],
      false,
      asyncMode,
      [],
      [],
      liveState,
    );
    registerGenTrigger(shell, (target, forDrain) => {
      liveState.finalize?.(target, forDrain === true);
    });
    notePendingGen(shell);
    return shell;
  }
  const shell = makeGenObject([], "path", undef(), undefined, [], [], false, asyncMode, []);
  // 体只跑一次：同一延迟体族经 $copy / snapshotAbs 得到的所有别名共享
  // 这一份结果（协议闭包、live 视图、delayed 异常同源），避免「重跑重复
  // 副作用」（实验 E），也让副本触发时填的是副本自己而不是原对象。
  let cached: Abs | undefined;
  const ensureFresh = (): Abs => (cached ??= collectGenBody(body as () => Abs, asyncMode, hooks).gen);
  registerGenTrigger(shell, (target) => mergeDeferredBody(target, ensureFresh()));
  notePendingGen(shell);
  return shell;
}

/**
 * A1 步骤 4：宿主生成器 live 路径的挂起点助手——在 `yield` 前记录外层
 * 自由写绑定快照（供 abrupt completion / for-of break 回到挂起点），并原样
 * 返回被 yield 的值（宿主 `yield` 交付给 `$gen` 驱动）。
 */
export function $genYield(v: Abs): Abs {
  noteGenSuspendPoint();
  return asAbsVal(v);
}

/** 把触发后收集到的完整生成器对象合并回构造期空壳（身份不变）。 */
function mergeDeferredBody(shell: Abs, fresh: Abs): void {
  noteHeapWrite(shell);
  // The fresh protocol closure owns the state now reachable through the shell
  // alias: rebase its fork birth to the shell's (pre-fork) identity and map
  // the shell to the same record so fork arms snapshot/restore/merge it.
  adoptIterForkState(shell, fresh);
  const slots = (shell.shape as ObjShape).slots;
  const freshSlots = (fresh.shape as ObjShape).slots;
  // 协议三方法与数字下标元素槽改指向 fresh 的闭包 / 值；自返槽
  // （@@iterator / @@asyncIterator / @@toStringTag）与 constructor 保留
  // shell 自己的身份 ⇒ 迭代仍走「已迁移到 shell 上」的侧表视图。
  for (const [k, v] of Object.entries(freshSlots)) {
    if (
      k === "@@iterator" ||
      k === "@@asyncIterator" ||
      k === "@@toStringTag" ||
      k === "constructor"
    ) continue;
    slots[k] = v;
  }
  shell.conf = fresh.conf;
  shell.facets = fresh.facets;
  // A1 步骤 4：挂起点帧随 fresh 一起挂到每个别名（共享同一时间轴）。
  const frame = genSuspendFrameOf(fresh);
  if (frame) {
    if (iterForkArmActive()) markGenSuspendFrameIterManaged(frame);
    installGenSuspendFrame(shell, frame);
  }
  // ABS-13：returnAt 闭包属于 fresh 的状态（shell 的 ret 只是转发壳）——
  // 注册表随协议方法一起迁移，否则 $forOf 拿到 shell 的空体 returnAt ⇒
  // 恢复快照后又被 fresh 的「已 done」结局覆盖（f5b 曾退化为 false）。
  const freshReturnAt = genReturnAtOf(fresh);
  if (freshReturnAt) registerGenReturnAt(shell, freshReturnAt);
  const freshThrowAt = genThrowAtOf(fresh);
  if (freshThrowAt) registerGenThrowAt(shell, freshThrowAt);
  copyMatchIterTables(fresh, shell);
}

/** yield v：压入当前生成器收集器；表达式值用 unknown。
 *  tryCtx（Bug 52）= transpile 静态标注的 yield 点 try 上下文位
 *  （YIELD_TRY_FINALLY / YIELD_TRY_CATCH），.return()/.throw() 挂起点
 *  语义用（见 makeGenObject）。 */
export function $yield(
  v: Abs,
  tryCtx = 0,
  finals: readonly (() => void)[] = [],
  catchWrites: readonly string[] = [],
  catchReplay?: GenCatchReplaySpec,
): Abs {
  const yieldStack = currentYieldStack();
  const top = yieldStack[yieldStack.length - 1];
  if (top) {
    // A1 fallback 效果时间轴：该挂起点之前记录的 soft may-throw 归到本段
    noteGenEffectBoundary();
    top.els.push(v);
    top.ctxs.push(tryCtx);
    top.finals.push(finals);
    top.catchWrites.push(catchWrites);
    top.catchReplays.push(normalizeCatchReplay(catchReplay));
    top.starTailSafe.push(false);
    top.starResumeSafe.push(false);
    // A1 步骤 4：记录该挂起点处的外层自由写绑定状态（时间轴）
    noteGenSuspendPoint();
  }
  return unknown;
}

/** yield* v（Bug 82）：委托迭代 ≠ yield v——GetIterator 校验先行（$elems
 *  同分类器：非可迭代接收者 definite/may TypeError，生成器体内按 $gen
 *  迭代期语义由外层帧吸收），**元素**逐个压入收集器（此前把整个可迭代值
 *  压一次）；表达式值 = 被委托迭代器的**完成值**（原生 TReturn）——生成器
 *  对象的完成值域由 facets.genReturn 承载，正常跑完的路径取它；非生成器
 *  委托（数组 / 自定义迭代器 / 注解 obj 模型）无完成值模型 ⇒ 保守 unknown。
 *  提前 `.return(v)` 的转发值走 genDelegationStack / genReturnAtOf 通道，
 *  不经本返回值。长度不可判的接收者（arr/any/…）单代表元素过近似并入 +
 *  bumpGenPathSensitive 压 conf（mergeArmYields 同口径，禁 exact 元组出货）。 */
/**
 * Map a delegated generator's deferred effect timeline into the outer collector
 * at absolute segment offset (relative to `consumed` already-delivered yields).
 * Buckets beyond `maxSeg` are skipped (a definite delegate throw cuts them off).
 */
function ingestYieldStarEffects(
  offset: number,
  consumed: number,
  info: GenDeferred,
  maxSeg: number,
): void {
  const stack = genEffectStack();
  const f = stack[stack.length - 1];
  if (!f) return;
  const push = (seg: number, e: MayThrowEffect): void => {
    if (seg > maxSeg) return;
    const target = offset + Math.max(0, seg - consumed);
    let b = f.buckets[target];
    if (!b) f.buckets[target] = b = [];
    b.push(e);
  };
  if (info.effectTimeline) {
    for (let seg = consumed; seg < info.effectTimeline.length; seg++) {
      const list = info.effectTimeline[seg];
      if (!list) continue;
      for (const e of list) push(seg, e);
    }
  } else {
    for (const e of info.soft) push(consumed, e);
  }
}

export function $yieldStar(
  v: unknown,
  tryCtx = 0,
  finals: readonly (() => void)[] = [],
  catchWrites: readonly string[] = [],
  catchReplay?: GenCatchReplaySpec,
  tailSafe = false,
  resumeSafe = false,
): Abs {
  const a = asAbsVal(v);
  const yieldStack = currentYieldStack();
  const top = yieldStack[yieldStack.length - 1];
  let els: Abs[] = [];
  let lengthKnown = true;
  let consumed = 0;
  let delegateInfo: GenDeferred | undefined;
  const asyncHint = top?.asyncMode === true;
  if (top) {
    // Defer delegate replay: its elements are collected now, but its
    // effects/definite throw must be mapped onto outer yield segments instead
    // of surfacing (or throwing) at delegation start. Guard runs first (so
    // invalid operands throw before the delegate body is triggered).
    const projected = $yieldStarElems(a, true, asyncHint, () => {
      const view = genDrainViewOf(a);
      if (view === undefined) return false;
      consumed = view.consumed?.() ?? 0;
      delegateInfo = view.delegateInfo?.();
      return true;
    });
    els = projected.els;
    lengthKnown = projected.lengthKnown;
  } else {
    const projected = $yieldStarElems(a, false, asyncHint);
    els = projected.els;
    lengthKnown = projected.lengthKnown;
  }
  if (top) {
    // A1 fallback 效果时间轴：委托操作数 / GetIterator 的 soft may-throw
    // 发生在本次委托的首个挂起段（消费下一 yield 时 surface）。
    noteGenEffectBoundary();
    // Delegate definite throw at absolute yield count (undefined throwAt
    // means the throw surfaces after the collected sequence).
    let throwRel: number | undefined;
    const throwAbs = delegateInfo?.throw;
    if (throwAbs !== undefined && delegateInfo !== undefined) {
      const at = delegateInfo.throwAt;
      if (at === undefined) {
        throwRel = els.length;
      } else {
        const rel = at - consumed;
        if (rel >= 0) throwRel = Math.min(rel, els.length);
      }
    }
    const maxSeg = throwRel !== undefined ? consumed + throwRel : Number.POSITIVE_INFINITY;
    if (delegateInfo !== undefined) {
      ingestYieldStarEffects(top.els.length, consumed, delegateInfo, maxSeg);
    }
    const start = top.els.length;
    const pushCount = throwRel !== undefined ? Math.max(0, Math.min(els.length, throwRel)) : els.length;
    if (pushCount > 0) {
      const pushed = pushCount === els.length ? els : els.slice(0, pushCount);
      // Bug 229：记入本帧委托表（.return(v) 转发用）——起始下标 = 委托元素在
      // 收集序列里的起点；并出元素一并记下（fork 合并致下标漂移时校验失败
      // → 不转发，保守不猜）。
      const delegationStack = genDelegationStack();
      const frame = delegationStack[delegationStack.length - 1];
      if (frame) frame.push({ start, count: pushed.length, delegate: a, els: pushed });
      top.els.push(...pushed);
      // R1a：委托进生成器对象的 yield 点标 YIELD_DELEGATED_GEN——.throw()
      // 原生转发进内层迭代器，内层 catch 吸收后续体（可再交付）外层不可
      // 分类 → makeGenObject 吸收结局不折 done（数组等无 throw() 内层回注
      // 外层帧，可折，不标）
      const ctx = tryCtx | (genDrainViewOf(a) !== undefined ? YIELD_DELEGATED_GEN : 0);
      const normalizedCatchReplay = normalizeCatchReplay(catchReplay);
      for (let i = 0; i < pushed.length; i++) {
        top.ctxs.push(ctx);
        top.finals.push(finals);
        top.catchWrites.push(catchWrites);
        top.catchReplays.push(normalizedCatchReplay);
        top.starTailSafe.push(tailSafe);
        top.starResumeSafe.push(resumeSafe);
      }
      // A1 步骤 4：委托并出的每个元素占一个挂起点（同态快照；委托帧最终
      // 由 collectGenBody 的 delegations 守卫整帧禁用，此处只保时间轴对齐）
      noteGenSuspendPoint(pushed.length);
      if (!lengthKnown) bumpGenPathSensitive();
    }
    if (throwRel !== undefined && throwAbs !== undefined) {
      // Throw after pushing the prefix that precedes the throw segment; outer
      // collection captures thrownAt = ys.els.length (same as a direct throw).
      throw new NudoThrow(throwAbs);
    }
  }
  const facets = a.facets;
  if (
    facets &&
    (facets.brand === "Generator" || facets.brand === "AsyncGenerator") &&
    facets.genReturn
  ) {
    return facets.genReturn;
  }
  return unknown;
}

/**
 * 公开面兼容：narrow 算子已迁到 runtime/narrow.ts（本文件不再定义）。
 * 保留转出以维持 `exec/runtime/async.ts` 深路径的既有导入者（测试等）。
 */
export {
  $narrowArray,
  $narrowIn,
  $narrowInstanceof,
  $narrowMemberEq,
  $narrowTypeOf,
  $nullishTest,
  $refineRel,
  $removeFalsy,
  $removeMemberFalsy,
  $removeMemberNullish,
  $removeNull,
  $removeNullish,
  $removeUndefined,
} from "./narrow.ts";

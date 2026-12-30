/**
 * 抽象 fork 臂内 `break` / `continue` 的**兄弟臂延续**侧信道（§2.4 方案 B）。
 *
 * 问题：`$fork` 抽象臂（`withAbstractForkArm`）里抛的 `NudoLoopSignal`
 * （`abstract = true`）此前不被 `runForkArm` 接住，原样冒泡出 `$fork` ⇒
 * **兄弟臂（含隐式 else）没有跑**；循环捕获点按「确定 break / continue」
 * 收口，只对增长槽位做 prim 域顶宽化（Bug 47/48 的 markInterrupted）——
 * 兄弟臂路径上换类型的效应与其后迭代都不可见（`last = x` 恒丢）。
 *
 * 本模块是循环信号的**带状态侧信道**（与 return 的 `loopExitsAls` 同构）：
 * - 抽象臂抛出循环信号 ⇒ `runForkArm` 记录「该臂以何 kind / 标签退出、退出
 *   瞬间的循环携带态」，并**继续跑兄弟臂**（信号不再冒泡）；
 * - 循环驱动（`$for` / `$whileSeq` / `$forOf`）在每轮体完成后消费（标签
 *   匹配）：
 *   - `break` 臂：出口态并入**循环出口 join**（该路径不再进下一轮）；
 *   - `continue` 臂：出口态并入**下一轮迭代头**（该路径跳过体剩余部分，
 *     但循环继续走），同时并入出口 join（它也是循环结束时的合法态）。
 *
 * 帧栈：每个循环驱动在跑体期间压一帧（body 是同步闭包 ⇒ 栈式作用域精确）；
 * 标签不匹配的叶子（`outer: for …` 的内层 break）在出帧时**转发给父帧**，
 * 由外层循环消费。非循环目标的叶子（`foo: { break foo }` 标签块）留在栈顶
 * 帧内自然丢弃——该路径只丢一个语句位跳过（过近似、sound）。
 *
 * 纯数据 + 无模块级注册（vite SSR 循环图对加载期副作用敏感）。
 */
import type { Abs } from "../../abs.ts";
import { joinAbs } from "../../objects.ts";
import type { NudoLoopSignal } from "../../state/runtime-state.ts";
import { runWithEvalRuntimeEvaluation } from "../../state/eval-runtime-guard.ts";

/** 一条抽象臂循环信号：kind / 目标标签 / 退出瞬间的循环携带态 */
export interface LoopLeaf {
  kind: "break" | "continue";
  label: string | undefined;
  /** 臂退出瞬间的循环携带态（`pack()` 快照；无 pack 的循环为 undefined） */
  state: Abs | undefined;
}

interface LoopLeafFrame {
  leaves: LoopLeaf[];
  /** 循环携带态快照（循环驱动的 pack；缺省则叶子无态） */
  capture: (() => Abs) | undefined;
}

/** 帧栈（循环体同步执行 ⇒ 简单栈即精确作用域） */
const frames: LoopLeafFrame[] = [];

/** 循环驱动统一入口：进入求值运行域 + 压 loop-leaf 帧，退出必弹帧。 */
export function runWithLoopFrame<R>(
  pack: (() => Abs) | undefined,
  body: () => R,
): R {
  return runWithEvalRuntimeEvaluation(() => {
    pushLoopLeafFrame(pack);
    try {
      return body();
    } finally {
      popLoopLeafFrame();
    }
  });
}

/** 循环驱动在跑体前压帧（capture = 该循环的 pack） */
export function pushLoopLeafFrame(capture: (() => Abs) | undefined): void {
  frames.push({ leaves: [], capture });
}

/** 循环驱动跑完体后出帧；未消费的叶子转发父帧（标签指向外层循环） */
export function popLoopLeafFrame(): void {
  const f = frames.pop();
  if (!f || f.leaves.length === 0) return;
  const parent = frames[frames.length - 1];
  if (!parent) return;
  for (const l of f.leaves) parent.leaves.push(l);
}

/**
 * 记录一条抽象臂循环信号（`runForkArm` 调用）。
 * 返回 false ⇒ 当前没有循环帧（信号无主，调用方保持原样冒泡）。
 */
export function recordAbstractLoopLeaf(e: NudoLoopSignal): boolean {
  const f = frames[frames.length - 1];
  if (!f) return false;
  f.leaves.push({ kind: e.kind, label: e.label, state: f.capture?.() });
  return true;
}

/** 本循环消费的叶子（与 loopSignalMatches 同口径：无标签信号匹配任意循环，
 *  带标签信号仅匹配同名循环） */
export function takeLoopLeaves(label: string | undefined): LoopLeaf[] {
  const f = frames[frames.length - 1];
  if (!f || f.leaves.length === 0) return [];
  let mine: LoopLeaf[] | undefined;
  let rest: LoopLeaf[] | undefined;
  for (const l of f.leaves) {
    if (l.label === undefined || l.label === label) (mine ??= []).push(l);
    else (rest ??= []).push(l);
  }
  if (!mine) return [];
  f.leaves = rest ?? [];
  return mine;
}

/** 当前循环帧是否残留指向外层循环 / 非循环标签的叶子（说明存在跳出
 *  本循环的抽象路径；收敛的恒真循环不得据此宣称后续不可达）。 */
export function hasForeignLoopLeaves(label: string | undefined): boolean {
  const f = frames[frames.length - 1];
  if (!f || f.leaves.length === 0) return false;
  return f.leaves.some((l) => l.label !== undefined && l.label !== label);
}

/** 叶子态的 join（kind 过滤可省；空集 undefined） */
export function joinLeafStates(
  leaves: readonly LoopLeaf[],
  kind?: "break" | "continue",
): Abs | undefined {
  let joined: Abs | undefined;
  for (const l of leaves) {
    if (kind !== undefined && l.kind !== kind) continue;
    const s = l.state;
    if (!s) continue;
    joined = joined ? joinAbs(joined, s) : s;
  }
  return joined;
}

export interface DrainLoopLeavesOpts {
  label?: string | undefined;
  pack?: (() => Abs) | undefined;
  unpack?: ((s: Abs) => void) | undefined;
  /** 把一个状态并入出口 join / 宽化观察器（无 pack 时可为空） */
  observe?: ((s: Abs) => void) | undefined;
  /** break 出口态的来源：
   *  - leaf：臂退出瞬间的循环携带态（$for / $whileSeq）；
   *  - repack：先执行 onBreak（IteratorClose），再重取 pack（$forOf）。 */
  breakState?: "leaf" | "repack";
  /** repack 形态在重取 pack 前执行（$forOf 的 IteratorClose / finalizer 重放） */
  onBreak?: (() => void) | undefined;
}

/**
 * 消费当前循环帧的抽象 break / continue 叶（三个循环驱动共享唯一实现）。
 *
 * - continue 叶：出口态并入下一轮迭代头（`unpack(joinAbs(pack(), cont))`）与出口 join；
 * - break 叶：leaf 形态直接并入出口 join；repack 形态先 onBreak 再重取 pack；
 * - 返回是否消费到 break 叶（恒真循环据此禁延展）。
 */
export function drainLoopLeaves(opts: DrainLoopLeavesOpts): boolean {
  const leaves = takeLoopLeaves(opts.label);
  if (leaves.length === 0) return false;
  const cont = joinLeafStates(leaves, "continue");
  if (cont) {
    if (opts.pack && opts.unpack) opts.unpack(joinAbs(opts.pack(), cont));
    opts.observe?.(cont);
  }
  const hasBreak = leaves.some((l) => l.kind === "break");
  if (opts.breakState === "repack") {
    if (!hasBreak) return false;
    opts.onBreak?.();
    const after = opts.pack?.();
    if (after) opts.observe?.(after);
    return true;
  }
  const brk = joinLeafStates(leaves, "break");
  if (brk) opts.observe?.(brk);
  return brk !== undefined || hasBreak;
}

/**
 * may-throw 效果收集（design-cli-semantics §3.3）（内核叶子模块）。
 * any/nullish 成员访问等危险操作记录 throws 域，不立刻 hard-fail 求值。
 * Collector/tryFrames 经 AsyncLocalStorage 会话隔离，避免 LSP 并发串档。
 * 内核算子（arithmetic/surface 等）对「可能抛」的运算记 soft 效果——
 * 原语定居 algebra/（内核不得 import exec/）；exec/may-throw.ts re-export
 * 维持引擎侧既有 import 面（runtime/*、check*、internal 均经老路径可达）。
 * errorTypeAbs 定居 ./error-type-abs.ts（真叶子：abs + invariants），
 * 此处 re-export 维持既有 import 面；super-access 等 class 面直接消费
 * 叶子（不经此，避免 exec/class-registry 反向环）。
 * 依赖面：./abs.ts、./collector-scope.ts（作用域原语，async_hooks 叶子）
 * 与 ./exec/class-registry.ts（既有反向依赖）。
 */
import type { Abs } from "../abs.ts";
import { abs, unknown } from "../abs.ts";
import { isErrorFamilyKind } from "../state/class-registry.ts";
import { errorTypeAbs } from "./error-type-abs.ts";
import { createScopedSlot } from "../collector-scope.ts";

export { errorTypeAbs } from "./error-type-abs.ts";

export type MayThrowEffect = {
  /** throws 类型名，如 TypeError */
  kind: string;
  /** 人类可读成因 */
  cause: string;
  /** 接收者展示：any / null / undefined / number… */
  recv?: string;
  /** 成员名 */
  name?: string;
  /**
   * BUG-084：效果发生在 **async 函数体**内 ⇒ 只会让返回的 promise 拒绝，
   * 不构成调用点同步抛。L2 入口门禁过滤本标记；观测面（eval/test）仍可见。
   */
  asyncBody?: boolean;
  line?: number;
  column?: number;
};

type MayThrowCtx = {
  collector: ((e: MayThrowEffect) => void) | null;
  tryFrames: MayThrowEffect[][];
};

/**
 * collector/tryFrames 的动态作用域槽（#8 作用域统一）：无作用域 = 模块级
 * fallback（行为 = 旧 syncCtx 的进程级上下文）；会话入口 runFresh——嵌套
 * 会话**全新隔离**（bridge-instance 的证据域口径：内层 collector=null ⇒
 * 构造器软效果不进外层收集域）。
 *
 * **不**注册 registerCollectorScopeParticipant：collector-scope 的参与者
 * 语义是继承（runScoped 以进入时值开 store），may-throw 会话的隔离单位
 * 是会话本身（嵌套也全新）——注册会把「嵌套隔离」翻成「嵌套继承」，
 * 改变既有语义。
 *
 * 旧实现的 syncCtx 模块级换写（body 同步段把 fallback 顶成会话对象）已
 * 删：ALS.run 覆盖 body 整个同步延伸，同步段 getStore() 恒命中会话 store，
 * 换写不可观测；body 返回 promise 时它被 finally 复原，异步续体沿 ALS 链
 * 继承 store，也不走 fallback。
 */
const mayThrowSlot = createScopedSlot<MayThrowCtx>(
  () => ({ collector: null, tryFrames: [] }),
);

function ctx(): MayThrowCtx {
  return syncCtxStack[syncCtxStack.length - 1] ?? mayThrowSlot.get();
}

/** 隔离一次分析的 may-throw 收集（check / analyzer 入口包一层） */
export function runWithMayThrowSession<T>(body: () => T): T {
  if (syncCtxStack.length > 0) return runWithMayThrowSessionSync(body);
  return mayThrowSlot.runFresh(body);
}

/**
 * 同步求值路径（runTranspiled / check-may-throw）的隔离入口：纯栈写入，
 * 不创建 AsyncContextFrame；若外层已有同步会话则嵌套推入新帧。
 */
export function runWithMayThrowSessionSync<T>(body: () => T): T {
  syncCtxStack.push({ collector: null, tryFrames: [] });
  try {
    return body();
  } finally {
    syncCtxStack.pop();
  }
}

const syncCtxStack: MayThrowCtx[] = [];

export function setMayThrowCollector(
  c: ((e: MayThrowEffect) => void) | null,
): void {
  ctx().collector = c;
}

export function getMayThrowCollector(): ((e: MayThrowEffect) => void) | null {
  return ctx().collector;
}

export function pushMayThrowFrame(): void {
  ctx().tryFrames.push([]);
}

/**
 * 弹出 try 帧。discard=true（catch 消化）时返回空；否则返回帧内效果供上浮。
 */
export function popMayThrowFrame(discard: boolean): MayThrowEffect[] {
  const frame = ctx().tryFrames.pop() ?? [];
  return discard ? [] : frame;
}

/**
 * 孤儿 soft 效果上浮：若仍有外层 try 帧则并入外层（nested try + outer catch）；
 * 否则交给 collector。不得在栈非空时直接 flush，否则 outer catch 被旁路。
 */
export function orphanMayThrowEffects(effects: MayThrowEffect[]): void {
  if (effects.length === 0) return;
  const c = ctx();
  const outer = c.tryFrames[c.tryFrames.length - 1];
  if (outer) {
    for (const e of effects) outer.push(e);
    return;
  }
  flushMayThrowEffects(effects);
}

/** evaluator：try 开始时压 soft 帧 */
export function $tryMarkSoft(): void {
  pushMayThrowFrame();
}

/** evaluator catch 消化 try 内 soft may-throw */
export function $tryDigestSoft(): void {
  popMayThrowFrame(true);
}

/** evaluator 无 handler / 出口 / rethrow：上浮未消化 soft may-throw（外层 try 可再消化） */
export function $tryReleaseSoft(): MayThrowEffect[] {
  const effects = popMayThrowFrame(false);
  orphanMayThrowEffects(effects);
  return effects;
}

export function flushMayThrowEffects(effects: MayThrowEffect[]): void {
  const collector = ctx().collector;
  if (!collector || effects.length === 0) return;
  for (const e of effects) {
    try {
      collector(e);
    } catch {
      /* ignore */
    }
  }
}

export function recordMayThrow(e: MayThrowEffect): void {
  const c = ctx();
  const frame = c.tryFrames[c.tryFrames.length - 1];
  if (frame) {
    frame.push(e);
    return;
  }
  if (!c.collector) return;
  try {
    c.collector(e);
  } catch {
    /* ignore collector errors */
  }
}

/** 抛出载荷 → Abs。NudoThrow 携带的 absValue 原样保留；原生 Error 折成
 *  errorTypeAbs(name)；其余（裸值/非 Error）→ unknown。调用边界统一用它把
 *  异常写进 throws 域 / CallRecord，禁止折成 throws=never。 */
export function throwPayloadOf(e: unknown): Abs {
  if (e && typeof e === "object" && "absValue" in (e as object)) {
    return (e as { absValue: Abs }).absValue;
  }
  if (e instanceof Error) return errorTypeAbs(e.name || "Error");
  return unknown;
}

/** 效果集 → throws Abs（never = 无 may-throw） */
export function mayThrowEffectsToAbs(effects: MayThrowEffect[]): Abs {
  if (effects.length === 0) {
    return abs({ k: "never" }, undefined, undefined, "exact");
  }
  const names = [...new Set(effects.map((e) => e.kind))].sort();
  if (names.length === 1) return errorTypeAbs(names[0]!);
  return abs(
    { k: "sum", members: names.map((n) => errorTypeAbs(n)) },
    undefined,
    undefined,
    "exact",
  );
}

/**
 * throws Abs → 展示名（TypeError / TypeError | RangeError）。
 * 非 brand/sum 时按 Abs 形状给出可运行时名，不再一律 "Error"。
 */
export function formatThrowsAbs(t: Abs | undefined): string | undefined {
  if (!t || t.shape.k === "never") return undefined;
  if (t.shape.k === "brand") return t.shape.name;
  if (t.shape.k === "sum") {
    // 诚实展示全部臂（含 any/unknown）；同名去重；Error 在场且全属 Error 族 → 折成 Error
    const names = [...new Set(t.shape.members.map((m) => formatThrowsAbs(m) ?? "Error"))].sort();
    if (names.includes("Error") && names.every((n) => ERROR_FAMILY.has(n))) return "Error";
    return names.join(" | ");
  }
  if (t.shape.k === "prim") {
    // throw "x" / throw 1：诚实显示被抛值的运行时类型名
    return t.shape.type === "string"
      ? "string"
      : t.shape.type === "number"
        ? "number"
        : t.shape.type === "boolean"
          ? "boolean"
          : t.shape.type === "bigint"
            ? "bigint"
            : "Error";
  }
  if (t.shape.k === "any") return "any";
  if (t.shape.k === "unknown") return "unknown";
  if (t.shape.k === "fn") return "function";
  if (t.shape.k === "arr" || t.shape.k === "tuple") return "Array";
  if (t.shape.k === "obj") return "object";
  if (t.term && t.term.op === "lit") {
    const v = (t.term as { value?: unknown }).value;
    if (v instanceof Error) return v.constructor.name;
  }
  return "Error";
}

/** JS Error 家族：`@nudo:throws Error` 覆盖全部子类（与 instanceof 语义一致） */
export const ERROR_FAMILY = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "URIError",
  "EvalError",
  "AggregateError",
]);

/** throws Abs → kind 名列表（sum 拆臂；绝不把 `"A | B"` 当单个 kind） */
export function throwAbsToKinds(t: Abs | undefined): string[] {
  if (!t || t.shape.k === "never") return [];
  if (t.shape.k === "sum") {
    return t.shape.members.flatMap((m) => throwAbsToKinds(m));
  }
  const name = formatThrowsAbs(t);
  return name ? [name] : [];
}

/** declared/ignore 条目是否盖住 kind（`Error` 盖 Error 家族；`*` 由调用方先判） */
export function throwsKindCovered(kind: string, names: readonly string[]): boolean {
  if (names.includes(kind)) return true;
  // `Error` 申报/忽略 = 整族（ReferenceError extends Error；**用户自定义
  // Error 子类**同理——Bug 365：静态内建名集合判不出用户子类 ⇒ 假红。
  // 继承链信息已具备（注册表 superName 链）⇒ 沿链上溯判定。
  return names.includes("Error") && isErrorFamilyKind(kind);
}

/** effects 是否被 ignore 列表吞掉（kind 或 Error 族） */
export function isThrowsIgnored(kind: string, ignore: readonly string[] | undefined): boolean {
  if (!ignore || ignore.length === 0) return false;
  return throwsKindCovered(kind, ignore);
}

/**
 * L2 throws 过滤（口径固定）：
 * 1. **declare 优先**（@nudo:throws / case !! throws / sidecar fn.throws）——有意 fail-fast；
 * 2. ignoreThrows 其次——迁移期全类放行，**不是**声明的替代品。
 */
export function filterGateThrows(
  effects: MayThrowEffect[],
  declared: readonly string[] | "*" | undefined,
  ignore: readonly string[] | undefined,
): MayThrowEffect[] {
  return filterIgnoredThrows(filterDeclaredThrows(effects, declared), ignore);
}

/** effects 过滤后的剩余（L2 --ignore-throws） */
export function filterIgnoredThrows(
  effects: MayThrowEffect[],
  ignore: readonly string[] | undefined,
): MayThrowEffect[] {
  if (!ignore || ignore.length === 0) return effects;
  return effects.filter((e) => !throwsKindCovered(e.kind, ignore));
}

/**
 * 申报式抛错过滤（@nudo:throws / case !! throws / sidecar fn.throws）。
 * `*` = 全部申报，L2 清空；数组 = kind 或 Error 族覆盖。
 * 申报 ≠ ignoreThrows：前者是「这是有意 fail-fast」，后者是「迁移期先别管」。
 */
export function filterDeclaredThrows(
  effects: MayThrowEffect[],
  declared: readonly string[] | "*" | undefined,
): MayThrowEffect[] {
  if (declared === undefined) return effects;
  if (declared === "*") return [];
  if (declared.length === 0) return effects;
  return effects.filter((e) => !throwsKindCovered(e.kind, declared));
}

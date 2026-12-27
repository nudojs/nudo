/**
 * 值通道 fn Abs 的返回位补全（试算）。
 *
 * 返回位置 / 对象成员里的函数表达式（`return (x) => x + n`）与具名函数引用
 * （`return inner`）是**值通道**里的函数值：转译出的闭包（`$fnVal`）只带源码
 * 注解给出的形参面，模块函数声明在值位置是宿主函数门面（只有元数）⇒ 都
 * 没有返回位 ⇒ 展示面只能发布 `(x: number) => unknown`。真调用一次它会有
 * 返回值域（调用出口的 `refineFnReturnType` 就是这么回填的），但源码里可能
 * 根本没有调用点。
 *
 * 补全 = 按**声明的形参域**对这个函数值做一次合成调用，把返回值域打
 * `observed` 来源写进返回位（就地写 fn shape——与调用出口观测同一口径；
 * 下游按来源决定怎么发布，例如 dts 把一次观测的字面量拓宽到基类型）。
 *
 * 形参域三面同源：函数值自带的源码注解 > 调用方给出的声明域（`return inner`
 * 的门面：只有名字与元数都对得上才用）> any（未约束形参）。
 *
 * ## 试算成本封顶
 *
 * 试算只是旁证，不能按宿主默认上限展开整棵符号执行树：
 * - 每次合成调用带更紧的调用深度 / 调用次数 / 分叉预算，撞上限 ⇒ 丢弃本次
 *   试算（不把截断结果写进返回位）；
 * - 同一函数实现 + 同一实参域的克隆 / 共享 shape 复用已有结论，不重复执行
 *   函数体；
 * - 形参域完全未约束（全 `any` 实参）的推测性试算按根值、会话分别封顶：
 *   返回对象里成片的 bound/成员函数只探一个，嵌套柯里化仍保留所需下探。
 *
 * ## 只在全部求值完成之后调用
 *
 * 合成调用执行的是**真函数体**：闭包捕获的模块级状态会被它改动（`count += 1`）。
 * 模块实例在一次分析内被各次求值共享 ⇒ 落在求值之间的话，后面入口读到的就是
 * 被试算改过的状态（同一份源码的见证随试算漂移）。所以 `complete` 必须在调用
 * 方的所有求值结束之后、结果定稿之前调用（service：orchestrate 末尾；core
 * check：入口循环之后）——那时已经没有求值能观察到这次改动。
 *
 * ## 观测不落账
 *
 * 源码里没有这个调用点 ⇒ 它的任何证据都不进宿主的账：
 * - 预算：A / B 两个预算实例换一次性实例，截断 / loop / fork / 联合宽度观测
 *   整体回滚（`runWithIsolatedCallBudget`）——budget 块与试算前逐字节相同；
 * - 证据通道：成员诊断 / 调用点 / 赋值记录 / 位置记录 / may-throw / 回落的
 *   collector 期间换成空、返回后装回；契约 / refine 诊断通道在试算前后各取
 *   一次序号锚，试算期间进缓冲的条目整体丢弃；
 * - 结果无信息（bare unknown / never / 预算截断 / 抛出 / 把 any 实参原样透传
 *   成 any）⇒ 不写返回位，函数值保持原样。
 */
import type { Abs, Shape } from "../abs.ts";
import { anyAbs, provenanceOf, withProvenance } from "../abs.ts";
import { attachFnImpl, getFnImpl } from "../abs-fn.ts";
import { absKey } from "../key/abs-key.ts";
import { noteHeapBorn } from "../state/heap-birth.ts";
import { contractDiagCount, takeContractDiagsSince } from "../contract/contract.ts";
import { getMayThrowCollector, setMayThrowCollector } from "../diagnostics/may-throw.ts";
import {
  inferredInvariants,
  noteInferredInvariant,
  resetInferredInvariants,
} from "../diagnostics/inferred-invariants.ts";
import { refineDiagCount, takeRefineDiagsSince } from "../refine.ts";
import {
  runWithIsolatedCallBudget,
  setEvalAssignCollector,
  setEvalCallCollector,
  setPosCollector,
} from "./calls.ts";
import { setMemberDiagCollector } from "./member-diag.ts";
import {
  callTranspiledExportFull,
  getEvalFallbackCollector,
  setEvalFallbackCollector,
} from "./run.ts";

/** 调用方给宿主函数门面的声明形参域。 */
export type FnDeclaredArgs = {
  /** 声明的形参域（逐位；比门面元数长时只用前元数位） */
  args: Abs[];
  /** 声明的形参名；给出时随返回位一并发布成门面的形参名 */
  names?: string[];
};

export type FnReturnTrialOptions = {
  /**
   * 宿主函数门面（`return inner` 这类具名函数引用：门面只有名字 + 元数）的
   * 声明形参域。`name` 是门面上的函数名（匿名门面为 undefined）。返回
   * undefined = 判不出声明域 ⇒ 该函数值不试算。
   */
  declaredArgsOf?: (name: string | undefined, arity: number) => FnDeclaredArgs | undefined;
};

export type FnReturnTrials = {
  /**
   * 值里是否有待补的函数值。调用方据此决定是否推迟与 Abs 身份绑定的格式化 /
   * 缓存：先格式化再补全会留下带 `?` 的陈旧条目。
   */
  hasPending(a: Abs | undefined): boolean;
  /** 就地补全值里所有值通道函数值的返回位；返回是否写了返回位。 */
  complete(a: Abs | undefined): boolean;
};

type FnShape = Extract<Shape, { k: "fn" }>;

/** 一次分析会话最多 32 次合成调用；嵌套函数值（`() => () => …`）最多下探 3 层 */
const MAX_PROBES = 32;
const MAX_DEPTH = 3;
/**
 * 形参域完全未约束（全部以 `any` 试算）的探针单独封顶：它们只是推测性
 * 旁证，在真实包里常成片出现（同一返回对象里的 bound 方法 / 导出的箭头
 * 函数），且 any 实参会把函数体展开得很贵。函数根值最多 2 次（嵌套柯里化
 * 的一层返回函数仍可补全）；非函数根值（返回对象里的成批成员函数）最多
 * 1 次——同一返回对象里的兄弟函数探针收益低，任意展开会把预算吃光。
 * 整个会话最多 8 次。
 */
const MAX_ANY_PROBES_PER_FN_ROOT = 2;
const MAX_ANY_PROBES_PER_VALUE_ROOT = 1;
const MAX_ANY_PROBES = 8;

/**
 * 试算自己的调用/分叉预算：试算只是**旁证**（无源码调用点），不能按宿主
 * 默认上限跑满整棵符号执行树。撞上限 ⇒ 本次试算丢弃（不写返回位）。
 */
const TRIAL_MAX_CALL_DEPTH = 8;
const TRIAL_MAX_CALLS = 32;
const TRIAL_MAX_FORKS = 32;

/** 合成调用的导出槽名（源码里不可能出现的合成名）。 */
const TRIAL_SLOT = "__nudoFnReturnTrial";

/**
 * 值通道函数值可能出现的位置：对象槽 / 索引域、数组元素域、元组元素与 rest、
 * 效果内层（`async` / `generator`）、联合成员。不进 brand（类的通道另有归属）
 * 与形参位（形参是声明域，不是值）。
 */
function forEachNestedAbs(s: Shape, visit: (a: Abs) => void): void {
  switch (s.k) {
    case "obj":
      for (const slot of Object.values(s.slots)) visit(slot.value);
      if (s.index !== undefined) visit(s.index.value);
      return;
    case "arr":
      visit(s.element);
      return;
    case "tuple":
      for (const e of s.elements) if (e) visit(e);
      if (s.rest !== undefined) visit(s.rest);
      return;
    case "eff":
      visit(s.inner);
      return;
    case "sum":
      for (const m of s.members) visit(m);
      return;
    default:
  }
}

/** 宿主函数门面的形参名形态（`asAbsVal` 恒造 `arg0…argN-1`）。 */
function isFacadeParams(params: readonly string[]): boolean {
  return params.every((p, i) => p === `arg${i}`);
}

/** 试算实参 = 声明的形参域；`names` 在场 ⇒ 这是调用方给出声明域的门面。 */
function trialArgsOf(
  s: FnShape,
  declaredArgsOf: FnReturnTrialOptions["declaredArgsOf"],
): { args: Abs[]; names?: string[] } | undefined {
  // 入口域带 α 项（类型形参 / 关系变量）：嵌套返回位不进泛型提升 ⇒ 未约束位
  // 换成不带项的 any
  const anyOf = (x: Abs): Abs => (x.shape.k === "any" ? anyAbs : x);
  if (s.paramTypes !== undefined) return { args: s.paramTypes.map(anyOf) };
  if (s.optionalParams !== undefined) {
    // 转译闭包（$fnVal）：可省略位（默认形参 / `?` / rest）不传——默认值 /
    // `undefined` 臂 / 空 rest 即该位的声明域
    const required = s.optionalParams.indexOf(true);
    return {
      args: Array.from({ length: required === -1 ? s.params.length : required }, () => anyAbs),
    };
  }
  if (declaredArgsOf === undefined || !isFacadeParams(s.params)) return undefined;
  const declared = declaredArgsOf(s.name, s.params.length);
  if (declared === undefined || declared.args.length < s.params.length) return undefined;
  return { args: declared.args.slice(0, s.params.length).map(anyOf), names: declared.names };
}

/** 一次合成调用的结论：采纳（带返回值域）或不采纳。 */
type TrialOutcome = { accepted: true; result: Abs } | { accepted: false };
const REJECTED: TrialOutcome = { accepted: false };

/**
 * 合成调用 = 一次观测不落账的试算（见文件头的「观测不落账」）。
 */
function callTrial(target: Abs, args: Abs[], anyArg: boolean): TrialOutcome {
  const prevMember = setMemberDiagCollector(null);
  const prevCalls = setEvalCallCollector(null);
  const prevAssign = setEvalAssignCollector(null);
  const prevPos = setPosCollector(null);
  const prevMayThrow = getMayThrowCollector();
  const prevFallback = getEvalFallbackCollector();
  // 两个诊断通道是「缓冲 + 观察者」形态：check 在入口把观察者置空、消费走
  // 缓冲 ⇒ 只静默观察者不够，试算期间进缓冲的条目要按序号锚整体丢弃
  const contractAnchor = contractDiagCount();
  const refineAnchor = refineDiagCount();
  // 自动循环不变量候选是进程级账本（check 在求值前清、报告前读）：试算体内的
  // 宽化循环不得往里记——按值存快照，返回后重放
  const savedInvariants = inferredInvariants().map((x) => ({
    ...x,
    path: x.path.map((p) => ({ ...p })),
  }));
  setMayThrowCollector(null);
  setEvalFallbackCollector(null);
  try {
    const run = runWithIsolatedCallBudget(
      () => callTranspiledExportFull({ [TRIAL_SLOT]: target }, TRIAL_SLOT, args),
      {
        maxDepth: TRIAL_MAX_CALL_DEPTH,
        maxCalls: TRIAL_MAX_CALLS,
        maxForks: TRIAL_MAX_FORKS,
      },
    );
    if (run.truncated) return REJECTED;
    const r = run.result.result;
    // 预算截断（opaque）/ 恒抛（never）/ 求值没给出值域：都不是返回位证据
    if (r.conf === "opaque" || r.shape.k === "never") return REJECTED;
    if (r.shape.k === "unknown" && !r.term) return REJECTED;
    // 实参域是 any 时，`any` 结果可能只是形参的原样透传 ⇒ 不是返回位证据
    // （`?` 与 `any` 是两个诚实的答案，不互相冒充）
    if (anyArg && r.shape.k === "any") return REJECTED;
    return { accepted: true, result: r };
  } catch {
    return REJECTED;
  } finally {
    resetInferredInvariants();
    for (const x of savedInvariants) noteInferredInvariant(x);
    setMayThrowCollector(prevMayThrow);
    setEvalFallbackCollector(prevFallback);
    setPosCollector(prevPos);
    setEvalAssignCollector(prevAssign);
    setEvalCallCollector(prevCalls);
    setMemberDiagCollector(prevMember);
    takeContractDiagsSince(contractAnchor);
    takeRefineDiagsSince(refineAnchor);
  }
}

/**
 * 开一次分析会话的返回位试算器：会话内同一个函数 shape 只试算一次（结果无
 * 信息也不重试），合成调用总数封顶。不跨分析共享——函数值绑定的是那一轮
 * 求值的模块实例。
 */
export function createFnReturnTrials(opts: FnReturnTrialOptions = {}): FnReturnTrials {
  const probed = new WeakSet<object>();
  /** 同一实现（同一闭包对象）+ 同一实参域的试算结论：克隆/共享 shape 复用，不重跑函数体 */
  const outcomesByImpl = new WeakMap<object, Map<string, Abs | null>>();
  let probes = 0;
  let anyProbes = 0;

  const cachedOutcome = (impl: object, key: string): Abs | null | undefined => {
    const bucket = outcomesByImpl.get(impl);
    return bucket?.get(key);
  };
  const rememberOutcome = (impl: object, key: string, result: Abs | null): void => {
    let bucket = outcomesByImpl.get(impl);
    if (bucket === undefined) {
      bucket = new Map();
      outcomesByImpl.set(impl, bucket);
    }
    bucket.set(key, result);
  };

  const probe = (
    a: Abs,
    s: FnShape,
    rootAny: { n: number; limit: number },
  ): Abs | undefined => {
    if (probes >= MAX_PROBES || probed.has(s)) return undefined;
    const impl = getFnImpl(a);
    if (impl === undefined) return undefined;
    const plan = trialArgsOf(s, opts.declaredArgsOf);
    if (plan === undefined) return undefined;
    const argKey = plan.args.map((x) => absKey(x)).join("\u0000");
    const cached = cachedOutcome(impl, argKey);
    if (cached !== undefined) {
      probed.add(s);
      if (cached === null) return undefined;
      if (plan.names !== undefined) {
        s.params = plan.names;
        s.paramTypes = plan.args;
      }
      s.returnType = cached;
      return cached;
    }
    const anyArg = plan.args.some((x) => x.shape.k === "any");
    if (anyArg) {
      if (rootAny.n >= rootAny.limit || anyProbes >= MAX_ANY_PROBES) return undefined;
      rootAny.n++;
      anyProbes++;
    }
    probed.add(s);
    probes++;
    // 试算目标用副本：调用出口的 refineFnReturnType 会就地写目标的 shape，
    // 被拒绝的观测不得留在函数值上
    const target: Abs = { ...a, shape: { ...s } };
    noteHeapBorn(target);
    attachFnImpl(target, impl);
    const outcome = callTrial(target, plan.args, anyArg);
    if (!outcome.accepted) {
      rememberOutcome(impl, argKey, null);
      return undefined;
    }
    if (plan.names !== undefined) {
      // 调用方给了声明域的门面：形参面取自声明。形参名换引用不就地改数组
      // （fork 快照之间共享 params 数组）
      s.params = plan.names;
      s.paramTypes = plan.args;
    }
    const r = outcome.result;
    const ret = provenanceOf(r) === undefined ? withProvenance(r, "observed") : r;
    rememberOutcome(impl, argKey, ret);
    s.returnType = ret;
    // 返回值里的嵌套函数值（`() => () => …`）继续补
    return ret;
  };

  /** depth 只在下试探算结果时递增（待补判定与补全走同一条可达性规则）。 */
  const walk = (
    a: Abs,
    depth: number,
    visited: WeakSet<object>,
    completing: boolean,
    rootAny: { n: number; limit: number },
  ): boolean => {
    const s = a.shape;
    if (visited.has(s)) return false;
    visited.add(s);
    if (s.k === "fn") {
      if (s.returnType !== undefined || depth > MAX_DEPTH) return false;
      if (!completing) return true;
      const r = probe(a, s, rootAny);
      return r === undefined ? false : walk(r, depth + 1, visited, true, rootAny);
    }
    let wrote = false;
    forEachNestedAbs(s, (c) => {
      if (walk(c, depth, visited, completing, rootAny)) wrote = true;
    });
    return wrote;
  };

  return {
    hasPending: (a) => {
      if (a === undefined) return false;
      return walk(a, 0, new WeakSet<object>(), false, {
        n: 0,
        limit: a.shape.k === "fn" ? MAX_ANY_PROBES_PER_FN_ROOT : MAX_ANY_PROBES_PER_VALUE_ROOT,
      });
    },
    complete: (a) => {
      if (a === undefined) return false;
      return walk(a, 0, new WeakSet<object>(), true, {
        n: 0,
        limit: a.shape.k === "fn" ? MAX_ANY_PROBES_PER_FN_ROOT : MAX_ANY_PROBES_PER_VALUE_ROOT,
      });
    },
  };
}

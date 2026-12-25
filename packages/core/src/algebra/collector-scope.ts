/**
 * 模块级 collector / 分析可变状态的 AsyncLocalStorage 作用域原语（叶子模块）。
 *
 * 历史形态：collector 是模块级单变量，靠 set → finally → restore 配对维持。
 * 同步路径下单线程 + 栈式 save/restore 足够；但宿主入口（LSP validateText /
 * analyzeFileAsync）在 **await 窗口**（path-env 预载、防抖、发布前检查）会让
 * 另一次分析的 set/排干交错进来——两轮「await 窗口偷诊断」事故的根因。
 *
 * 收敛形态（调用方零改动）：
 * - 每个状态点改为 `createScopedSlot` / `createScopedDiagChannel`：
 *   无作用域时读写模块级 fallback（**行为 = 今日**），公共 setter/getter
 *   签名不变；既有 save/restore 配对在作用域内同样正确（写最内层 store）。
 * - 分析入口包 `runWithCollectorScope`：最外层开一个共享 frame（槽位按 id
 *   索引 cell，状态槽统一 initScope/publish；plain 槽**继承**进入时的当前
 *   值，通道**空缓冲 + 继承观察者**），await 后自然续在原 frame，交错分析
 *   各开各的，互不串台。幂等：已在作用域内（同步嵌套 / 同一异步链）直接
 *   执行 body，不重复开 frame——嵌套入口（checkSource → runTranspiled →
 *   导出桥）零额外开销地共享外层作用域，与今日嵌套共享模块全局的语义一致。
 *
 * 先例：algebra/may-throw.ts（runWithMayThrowSession）、exec/member-diag.ts
 * （runWithEvalMissingSlot）——本模块把该形态抽成共享原语。
 */
import { AsyncLocalStorage } from "node:async_hooks";

/**
 * 槽位单元：frame 表按 slot id 存引用。`runScoped`/`runFresh` 只为目标槽
 * 换新 cell（其余槽共享父 frame 的 cell 引用）——保持逐槽 ALS 时代的
 * 「单槽隔离、其余槽照常作用于外层 store」语义，同时所有槽共享一条 ALS。
 */
type SlotCell = { v: unknown };

type ScopeFrame = {
  cells: Array<SlotCell | undefined>;
  /** 由最外层 runWithCollectorScope 打开（嵌套幂等判定） */
  active: boolean;
  /**
   * 顶层 runWithCollectorScope 正在按注册顺序组合 participant/状态槽时为
   * true。此时 frame 独自拥有这次互不交错的同步 setup 链，participant 的
   * `runScoped`（既有组合均为直接返回 `runScoped(body)`）可直接把新 cell
   * 装进当前 frame，无需为每个 participant 复制整张 cells 表；body 开始前
   * 清零，后续嵌套 runScoped/runFresh 仍开子 frame。
   */
  setup: boolean;
};

/** 全模块唯一的槽位作用域 ALS（plain 槽 / 状态槽共用） */
const scope = new AsyncLocalStorage<ScopeFrame>();
/**
 * 同步分析路径的活动帧：checkSource / runTranspiled / 导出调用 / 分析器
 * 同步主体都是同步执行，用普通栈帧替代 ALS 读取（槽 get/set 免每步
 * `getStore()`）。同步入口结束前恢复；异步 host 仍走 ALS。
 */
let activeSyncFrame: ScopeFrame | undefined;

function currentFrame(): ScopeFrame | undefined {
  return activeSyncFrame ?? scope.getStore();
}

/** 当前是否处于同步 collector 作用域（diag-channel / sidecar memo 等参与者的快路径判据）。 */
export function isSyncCollectorScopeActive(): boolean {
  return activeSyncFrame !== undefined;
}

/** 在已有同步子帧中执行（父帧为同步帧，避免 ALS 帧分配）。 */
function runInChildFrame<R>(parent: ScopeFrame | undefined, cells: Array<SlotCell | undefined>, body: () => R): R {
  const child: ScopeFrame = { cells, active: parent?.active === true, setup: false };
  if (activeSyncFrame !== undefined) {
    const prev = activeSyncFrame;
    activeSyncFrame = child;
    try {
      return body();
    } finally {
      activeSyncFrame = prev;
    }
  }
  return scope.run(child, body);
}

/** 动态创建的槽仍获得唯一下标；旧 frame 缺该格 ⇒ 读 fallback（旧语义）。 */
let nextSlotId = 0;

/**
 * 可 ALS 隔离的模块级可变槽。
 * 语义：`get`/`set` 作用于当前最内层 store（无作用域 = fallback）；
 * `runScoped` 以**进入时当前值**为初始值开新 store（继承语义：嵌套
 * save/restore 与今日模块全局逐位一致）；`runFresh` 以 `init()` 全新值
 * 开新 store（隔离语义：嵌套会话不得见外层值——may-throw 会话等
 * 「内层 collector/帧独立」的域用此形态）。
 */
export type ScopedSlot<T> = {
  get(): T;
  set(v: T): void;
  runScoped<R>(body: () => R): R;
  runFresh<R>(body: () => R): R;
};

export function createScopedSlot<T>(init: () => T): ScopedSlot<T> {
  const id = nextSlotId++;
  const fallback: SlotCell = { v: init() };
  return {
    get: () => {
      const frame = currentFrame();
      if (frame !== undefined) {
        const cell = frame.cells[id];
        if (cell !== undefined) return cell.v as T;
      }
      return fallback.v as T;
    },
    set: (v: T) => {
      const frame = currentFrame();
      if (frame !== undefined) {
        const cell = frame.cells[id];
        if (cell !== undefined) {
          cell.v = v;
          return;
        }
      }
      fallback.v = v;
    },
    runScoped: <R>(body: () => R) => {
      const parent = currentFrame();
      if (parent !== undefined && parent.setup === true) {
        // 顶层 setup 链：当前 frame 只属于这次同步组合（body 还没开始，也
        // 没有并发者能看见它），直接装入新 cell 等价于子 frame 复制整表，
        // 同时保留「之前 participant 看到此前值、之后看到新值」的最近帧
        // 语义；setup 结束后 frame 成为 body 的 frame，cell 继续有效。
        const current = parent.cells[id];
        parent.cells[id] = { v: current === undefined ? fallback.v : current.v };
        return body();
      }
      const current = parent?.cells[id];
      const cells = parent === undefined ? [] : parent.cells.slice();
      cells[id] = { v: current === undefined ? fallback.v : current.v };
      return runInChildFrame(parent, cells, body);
    },
    runFresh: <R>(body: () => R) => {
      const parent = currentFrame();
      if (parent !== undefined && parent.setup === true) {
        parent.cells[id] = { v: init() };
        return body();
      }
      const cells = parent === undefined ? [] : parent.cells.slice();
      cells[id] = { v: init() };
      return runInChildFrame(parent, cells, body);
    },
  };
}

/**
 * 分析级可变状态槽（生命周期：顶层 `runWithCollectorScope` 开新 store，
 * 作用域结束写回 fallback）。
 *
 * 与 {@link createScopedSlot} 的差别：
 * - `initScope` 决定顶层作用域的初值（缺省 = `init()` 全新隔离；也可继承
 *   外部配置 / 克隆跨轮持久注册表）；
 * - 顶层作用域 body 返回（或 async body settle）时调用 `publish` 把终态
 *   写回 fallback（缺省 = 替换 fallback）。这保持「作用域外读单次分析最终
 *   状态」的既有宿主/测试语义（health / budget stats / 类注册表跨 run 查
 *   找），同时作用域运行期间（含 await 窗口）与其他交错分析互不串台。
 * - `publish: false` 表示纯作用域内部状态（外部不可观测，不写回）。
 *
 * 只做顶层作用域初值/终态：嵌套 `runWithCollectorScope` 幂等共享外层 store，
 * 单个作用域内的 save/restore（swap/reset）仍作用于当前 store。
 */
export type ScopedStateSpec<T> = {
  init: () => T;
  initScope?: (fallback: T) => T;
  publish?: ((scopeValue: T, fallbackValue: T) => void) | false;
};

type StateSlotRecord = {
  id: number;
  spec: ScopedStateSpec<unknown>;
  fallback: SlotCell;
};

export type ScopedStateSlot<T> = {
  get(): T;
  set(v: T): void;
};

export function createScopedStateSlot<T>(spec: ScopedStateSpec<T>): ScopedStateSlot<T> {
  const id = nextSlotId++;
  const fallback: SlotCell = { v: spec.init() };
  // 状态槽不再各注册一条 ALS 参与者：顶层 runWithCollectorScope 按注册顺序
  // 统一 initScope、结束时逆序 publish（见 ScopeEntry）。
  scopeEntries.push({
    kind: "state",
    record: {
      id,
      spec: spec as unknown as ScopedStateSpec<unknown>,
      fallback,
    },
  });
  return {
    get: () => {
      const frame = currentFrame();
      if (frame !== undefined) {
        const cell = frame.cells[id];
        if (cell !== undefined) return cell.v as T;
      }
      return fallback.v as T;
    },
    set: (v: T) => {
      const frame = currentFrame();
      if (frame !== undefined) {
        const cell = frame.cells[id];
        if (cell !== undefined) {
          cell.v = v;
          return;
        }
      }
      fallback.v = v;
    },
  };
}

/** 作用域参与者：把 body 包进作用域（runWithCollectorScope 组合用） */
export type CollectorScopeParticipant = <R>(body: () => R) => R;

/**
 * 组合项：外部参与者与状态槽共享同一注册顺序表。
 * - participant：调用方注册的包裹器（可继续跑自己的 ALS）；
 * - state：只在顶层作用域初始化/发布，不再各占一条 ALS。
 */
type ScopeEntry =
  | { kind: "participant"; enter: CollectorScopeParticipant }
  | { kind: "state"; record: StateSlotRecord };

const scopeEntries: ScopeEntry[] = [];

/**
 * 注册一个作用域参与者（模块加载时调用一次）。
 * 参与者未加载 = 其状态本就无人触碰，不注册无影响。
 */
export function registerCollectorScopeParticipant(
  enter: CollectorScopeParticipant,
): void {
  scopeEntries.push({ kind: "participant", enter });
}

/**
 * 顶层作用域收口钩子（例如排空尚未触发的延迟生成器壳）：只在最外层
 * `runWithCollectorScope*` 正常收口时执行（嵌套幂等路径不重复触发）。
 * 钩子运行在该作用域的 store / ALS 生效期间，故其分派可用 currentEvalStore。
 */
type CollectorScopeCloseHook = () => void;
const scopeCloseHooks: CollectorScopeCloseHook[] = [];

export function registerCollectorScopeCloseHook(fn: CollectorScopeCloseHook): void {
  scopeCloseHooks.push(fn);
}

function runScopeCloseHooks(): void {
  for (const fn of scopeCloseHooks) fn();
}

function publishStateSlot(record: StateSlotRecord, cell: SlotCell): void {
  const { spec, fallback } = record;
  if (spec.publish === false) return;
  if (spec.publish !== undefined) spec.publish(cell.v, fallback.v);
  else fallback.v = cell.v;
}

/**
 * 求值轮次（epoch）：**最外层** {@link runWithCollectorScope} 开新作用域时 +1。
 *
 * 为什么需要（BUG-056）：模块求值结果里可能住着**活的模块级 `let` 状态**
 * （generalize.ts / check-may-throw.ts 的 evaluator 缓存直接复用 run 表，
 * 表里就是活的 `let` 绑定）。这种状态只在**一轮分析**内有意义：跨轮复用
 * 等于把上一次分析（例如 analyzer 的一次 generalize）已经 ++ 过的实例递给
 * 下一次（check 闸门）⇒ 同一份源码在不同路径下读出 1 / 2 / 3，且
 * `contract --emit` 与 `check` 永不收敛。缓存键带 epoch ⇒ 每轮重新求值；
 * 嵌套入口走幂等路径共享外层 epoch（不涨轮）。
 */
let evalRoundEpoch = 0;

/** 当前求值轮次（供**按轮**缓存做键；见 {@link runWithCollectorScope}） */
export function currentEvalRoundEpoch(): number {
  return evalRoundEpoch;
}

function composeScoped<R>(frame: ScopeFrame, body: () => R): R {
  // 逆序组合：scopeEntries[0](scopeEntries[1](…(body)))——保持既有
  // 注册顺序（外层先 init，内层先 publish），状态槽与外部参与者同序。
  // 真正调用 body 前关闭 setup 快速路径：此后任何嵌套 runScoped/runFresh
  // 都重新开独立子 frame；而 body 同步启动的未 await 异步续体仍捕获本
  // frame，上面装好的全部 cell 对其长期有效。
  let scoped: () => R = () => {
    frame.setup = false;
    return body();
  };
  for (let i = scopeEntries.length - 1; i >= 0; i--) {
    const entry = scopeEntries[i]!;
    const inner = scoped;
    if (entry.kind === "participant") {
      const enter = entry.enter;
      scoped = () => enter(inner);
    } else {
      const record = entry.record;
      scoped = () => {
        const spec = record.spec;
        const value = spec.initScope
          ? spec.initScope(record.fallback.v)
          : spec.init();
        const cell: SlotCell = { v: value };
        // 写入**当前** frame：外层参与者可能已开过子 frame，后续参与者
        // 会复制该子 frame 的 cell 引用（状态槽仍须被内层 body 看见）。
        const activeFrame = currentFrame();
        if (activeFrame !== undefined) activeFrame.cells[record.id] = cell;
        const publish = (): void => publishStateSlot(record, cell);
        let out: R;
        try {
          out = inner();
        } catch (e) {
          publish();
          throw e;
        }
        if (out instanceof Promise) {
          return Promise.resolve(out).then(
            (v) => {
              publish();
              return v;
            },
            (e) => {
              publish();
              throw e;
            },
          ) as R;
        }
        publish();
        return out;
      };
    }
  }
  return scoped();
}

/**
 * 进入一次完整分析的 collector 生命周期作用域。幂等（已在作用域内 →
 * 直接执行）。body 可返回 Promise：async 续体沿 ALS 链继承 store，
 * await 窗口内交错开启的其它作用域互不可见。
 */
export function runWithCollectorScope<R>(body: () => R): R {
  const parent = currentFrame();
  if (parent !== undefined && parent.active) return body();
  const frame: ScopeFrame = {
    cells: parent === undefined ? [] : parent.cells.slice(),
    active: true,
    setup: true,
  };
  // 新的一轮分析 ⇒ 涨轮（按轮缓存据此作废，见 currentEvalRoundEpoch）
  evalRoundEpoch++;
  return scope.run(frame, () => {
    let out: R;
    try {
      out = composeScoped(frame, body);
    } catch (e) {
      try {
        runScopeCloseHooks();
      } catch {
        /* preserve the body failure */
      }
      throw e;
    }
    if (out instanceof Promise) {
      return out.then(
        (v) => {
          runScopeCloseHooks();
          return v;
        },
        (e) => {
          try {
            runScopeCloseHooks();
          } catch {
            /* preserve the body rejection */
          }
          throw e;
        },
      ) as R;
    }
    runScopeCloseHooks();
    return out;
  });
}

/**
 * 同步分析入口（checkSource / runTranspiled / 导出调用）的 collector
 * 作用域：纯普通栈，槽 get/set 不付 ALS 读取，作用域参与者不进
 * AsyncContextFrame；body 必须保持同步。已处于作用域内时幂等（若外层是
 * ALS 帧，则临时提升为同步读帧，body 结束自动恢复，语义完全一致）。
 */
export function runWithCollectorScopeSync<R>(body: () => R): R {
  const current = currentFrame();
  if (current !== undefined && current.active) {
    if (activeSyncFrame !== undefined) return body();
    activeSyncFrame = current;
    try {
      return body();
    } finally {
      activeSyncFrame = undefined;
    }
  }
  const frame: ScopeFrame = {
    cells: current === undefined ? [] : current.cells.slice(),
    active: true,
    setup: true,
  };
  evalRoundEpoch++;
  const prev = activeSyncFrame;
  activeSyncFrame = frame;
  let out: R;
  try {
    try {
      out = composeScoped(frame, body);
    } catch (e) {
      try {
        runScopeCloseHooks();
      } catch {
        /* preserve the body failure */
      }
      throw e;
    }
    runScopeCloseHooks();
    return out;
  } finally {
    activeSyncFrame = prev;
  }
}

/**
 * 仅在已有活动 collector 作用域内提升为同步读帧（不新开作用域）。
 * 供同步分析主体（analyzeFileUncached）嵌入异步入口的外层帧时使用：
 * 作用域语义不变，仅让同步求值期间槽访问走普通帧。
 */
export function runInActiveCollectorScopeSync<R>(body: () => R): R {
  if (activeSyncFrame !== undefined) return body();
  const current = scope.getStore();
  if (current === undefined || !current.active) return body();
  activeSyncFrame = current;
  try {
    return body();
  } finally {
    activeSyncFrame = undefined;
  }
}

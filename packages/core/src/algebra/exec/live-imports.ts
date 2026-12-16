/**
 * ESM live import 绑定（Bug ②）：import 绑定是间接引用，非绑定时刻快照。
 *
 * 机制：每个 import 绑定在初绑时登记为一个 slot（重读路径 + 探测读 + 写回
 * setter）；`$call` 出口与宿主调用入口统一触发 refresh——依赖模块状态的
 * 变异只能经跨模块函数调用发生（顶层求值先于 import 绑定；导出函数调用必经
 * $call 派发），调用返回即对齐，与 ESM「读取时解析依赖当前值」等价。
 *
 * 重读 / 写回的成本与**真正变化的绑定**成正比：每次 refresh 对每个存活 slot 只
 * 做一次**探测读**（依赖导出槽的原始读：身份比较），只有原始值变化的 slot 才经
 * 模块导出表重读并写回。无变化 ⇒ 零重读、零赋值（轮询本身仍 ∝ 存活 slot 数：
 * super.ts 全程 2.2 万次有效刷新 × 2.6 万 slot ≈ 5.6 亿次探测读，占 CPU 约
 * 六分之一）。「原始值身份不变 ⇒ 转换值不变」的依据：导出表 getter =
 * convert(原始读)，convert 对同一原始值给出同一 Abs（Abs / 宿主函数按身份
 * memo）。
 *
 * 探测读的来源（观察窗）：模块 run 表的导出 getter 经 liveExportGetter 包一层
 * ——被读时若处于观察窗内，就把（原始 getter, 原始值）记进日志。import 绑定
 * 读取（run.ts readImportBinding）开窗读模块导出表：窗内**第一条**日志即该
 * 绑定值的**根源槽**。直接导出：就是依赖 run 表槽本身；再导出（`export {a}
 * from …` 的导出 getter 是又一次 import 绑定读取，嵌套开窗、各取各段）：一路
 * 下探到链根，中途各级的 getter 记在它之后。探测读因此永远是一个「读模块
 * 作用域绑定」的闭包，轮询它不触发任何导出表读（再导出是别名透传 ⇒ 根源
 * 不变则绑定值不变）。观察窗外包装层只多一次 null 判断。
 *
 * 三类 slot 的刷新义务：
 * - 有探测读：原始值变化才重读（常态：依赖是求值得到的模块）；
 * - fixed（命名空间导入 / 互操作 default）：值是 live 命名空间，导出名集在首次
 *   非空时固定（ESM link-time 名集）⇒ 非 absent 后不再刷新；
 * - 无探测读且非 fixed（数据槽 / 非 run 表访问器：env 表、宿主手写模块表）：
 *   无从廉价探测 ⇒ 每次刷新经导出表重读，但只在值变化时写回（宿主可随时
 *   整体替换数据槽——run-export-names 口径）。
 *
 * 有探测读的 slot 追踪的是**依赖 run 表槽**（原始 getter 的当前值）。求值得到
 * 的模块导出表在构建后不再被整体替换（service 只在模块求值完成前改写自己的
 * 导出表；占位表回填只发生在绑定尚未存在的 absent slot 上）⇒ 该追踪与
 * 「读模块导出表」等价。
 *
 * 导出名尚不存在的绑定（依赖装载中：ESM 环里先求值的一侧绑定到对侧的空
 * 占位表）记为 absent：模块装载完成（moduleLoadEpoch 变化）后的首次 refresh
 * 重查一次——占位表只在依赖模块求值返回时回填，其余时刻重查恒同值。
 *
 * slot 表（ImportSlotTable）：一个模块求值一张，首个带 setter 的绑定时建并进
 * 弱引用注册表（newImportSlotTable），模块体返回后由该模块的导出表（run 结果）
 * 强持有（holdImportSlots：WeakMap 的键是 run 结果、值是表——键存活期间值
 * 强可达）。**不能用生成码里的模块域变量持有**：模块体是
 * `new Function` 体，未被任何闭包引用的 `let` 不进 context（V8 逐变量判定），
 * 模块体返回后该变量即随栈帧消失——实测跨 job 边界 + GC 后表被回收、绑定停在
 * 快照。刷新循环顺序扫表上的两条并行数组（探测读 / 基线原始值），不触 slot
 * 对象——每个 slot 一次轮询只多触「探测闭包 + 它读的模块作用域」两处内存；
 * 只有变化（或须重读）才落到 slot。
 *
 * 无限重入安全：refresh 只做属性读取与绑定重赋值（重读 / 探测读 / 写回均
 * pure），不发起新的 $call。
 * 异常容忍：探测读 / 重读抛出（再导出链未就绪、依赖槽 TDZ）⇒ 该 slot 本轮
 * 跳过且基线不动（下一轮重试）；写回命中未初始化 `let` 抛 ReferenceError ⇒
 * 吞掉（该绑定创建时读到的已是变异后当前值，无需 refresh）。refresh 永不向
 * 用户调用抛。
 *
 * 存活口径（Bug 456）：注册表持**弱引用**——slot 表由模块的 run 结果（导出表）
 * 持有，run 结果不可达即整条链（表 → slot → setter → 模块作用域）被回收，
 * 注册表随之丢弃该条目。强引用会让「模块域」永不释放（注册表 → slot → setter
 * → 模块域 → run 表 → 导出表）——长会话（LSP 逐键重分析）下无界滞留。
 *
 * 不再按「每轮模块图求值」清空：模块实例会被会话缓存（abs-module 缓存 /
 * evaluator run 缓存）跨轮复用，其 slot 仍须活着——清了它，跨模块 import
 * 绑定就永久停在绑定时刻的快照。清理由「run 结果不可达」自然完成（弱引用
 * 回收），或由 clearLiveImportRefreshers 显式清（会话缓存全清时）。
 *
 * 叶子模块（无依赖）：run.ts（登记）与 call.ts / run.ts（触发）共用，避免环。
 * （2026-12-04 批 3：只新增对 diagnostics/module-init 的标记面依赖——模块导出
 * 值在读取漏斗上标身份，供模块初始化期跨模块抛出的环境相关判定。）
 */
import { markInjectedModuleValue } from "../diagnostics/module-init.ts";
import { createScopedStateSlot } from "../collector-scope.ts";

/** 一次 import 绑定读取的结果（初绑 / 刷新共用同一条读取路径）。 */
export type ImportProbe = {
  /** 绑定值（Abs 或宿主函数） */
  value: unknown;
  /** 绑定值的根源槽原始读；undefined = 无从廉价探测 */
  probe: (() => unknown) | undefined;
  /** 本次读取观察到的原始值（probe 存在时有效） */
  raw: unknown;
  /** 导出名尚不存在（依赖装载中 / 缺名） */
  absent: boolean;
  /** 值是 live 命名空间：非 absent 后不再有刷新义务 */
  fixed: boolean;
};

/** 一个模块求值的 import 刷新面（slot 表）。`slots` 强持有全部 slot（重读
 *  路径 / setter）；`probes` / `raws` 与之同下标，是刷新循环的轮询面：
 *  - probes[i] = 探测闭包 ⇒ 每次刷新调一次，与 raws[i] 身份比较；
 *  - probes[i] = REREAD ⇒ 每次刷新经导出表重读（无探测读的数据槽）；
 *  - probes[i] = undefined ⇒ 不轮询（absent / fixed）。 */
export type ImportSlotTable = {
  readonly slots: ImportSlot[];
  readonly probes: Array<(() => unknown) | undefined>;
  readonly raws: unknown[];
};

/** 一个 import 绑定的刷新登记。字段在同一次创建里全部初始化（单隐藏类）。 */
export type ImportSlot = {
  /** 经模块导出表重读（与初绑同一条路径） */
  readonly read: () => ImportProbe;
  /** 写回模块作用域的 import 绑定（生成码 setter） */
  readonly write: (v: unknown) => void;
  /** 最近一次写回作用域的值（初绑 = 声明初始化值） */
  last: unknown;
  /** 导出名尚不存在 ⇒ 装载纪元变化时重查 */
  absent: boolean;
  /** live 命名空间 ⇒ 非 absent 后不刷新 */
  fixed: boolean;
  /** 所属 slot 表与下标（状态变化时同步轮询面） */
  readonly table: ImportSlotTable;
  readonly index: number;
};

/** 「每次刷新重读」的轮询哨兵：返回值恒不等于基线 ⇒ 恒判为变化 ⇒ 走重读。 */
const REREAD_TOKEN = {};
const REREAD: () => unknown = () => REREAD_TOKEN;

/** 新建 slot 表并登记进刷新注册表（首个带 setter 的绑定时建；模块体执行期间
 *  本模块的绑定即可刷新——顶层代码调依赖、依赖变异其导出后顶层再读 import
 *  绑定，须读到新值）。强持有在模块体返回后才建立（holdImportSlots）：模块体
 *  抛出 ⇒ 表只被弱引用 ⇒ 回收。 */
export function newImportSlotTable(): ImportSlotTable {
  const table: ImportSlotTable = { slots: [], probes: [], raws: [] };
  holders.push(new WeakRef(table));
  return table;
}

/** 存活模块的 slot 表的弱引用（压缩式：refresh 时丢弃已回收条目） */
const holders: Array<WeakRef<ImportSlotTable>> = [];
/** 强持有面：run 结果（导出表）→ slot 表。WeakMap 的值在键存活期间强可达，
 *  键不可达即随之回收——这是 slot 表的唯一强引用（见文件头「存活口径」）。 */
let tablesByRun = new WeakMap<object, ImportSlotTable>();
/** absent slot 的弱引用（装载纪元变化时重查；离开 absent 态即丢弃） */
const absentSlots: Array<WeakRef<ImportSlot>> = [];

/** 把一次读取结果并入 slot 状态，并同步轮询面（探测读 / 基线原始值）。 */
function adopt(slot: ImportSlot, p: ImportProbe): void {
  slot.fixed = p.fixed;
  if (p.absent && !slot.absent) absentSlots.push(new WeakRef(slot));
  slot.absent = p.absent;
  const { table, index } = slot;
  table.probes[index] = slot.absent || slot.fixed ? undefined : (p.probe ?? REREAD);
  table.raws[index] = p.raw;
}

/** 初绑时登记 slot 并返回绑定值：`read` / `write` = 重读路径与写回 setter，
 *  `p` = 本次读取结果（初绑值 = 声明初始化值）。 */
export function addImportSlot(
  table: ImportSlotTable,
  read: () => ImportProbe,
  write: (v: unknown) => void,
  p: ImportProbe,
): unknown {
  const index = table.slots.length;
  const slot: ImportSlot = {
    read,
    write,
    last: p.value,
    absent: false,
    fixed: false,
    table,
    index,
  };
  table.slots.push(slot);
  table.probes.push(undefined);
  table.raws.push(undefined);
  adopt(slot, p);
  return p.value;
}

/** 模块体返回后：run 结果（导出表，`holder`）强持有本模块的 slot 表。无带
 *  setter 的 import 绑定的模块没有表，不调用。 */
export function holdImportSlots(holder: object, table: ImportSlotTable): void {
  tablesByRun.set(holder, table);
}

// ---------------------------------------------------------------------------
// 观察窗：import 绑定读取期间记录被读的导出槽原始 getter
// ---------------------------------------------------------------------------

/**
 * 每分析作用域的 import 观察/纪元状态（独立 store，互不串台）。
 * 持久注册表（holders / tablesByRun / absentSlots）仍是跨分析共享的会话缓存面
 * ——模块实例缓存跨轮复用，import 刷新登记必须随之存活。
 */
type ImportScopeState = {
  /** 观察日志（[原始 getter, 原始值] × n）；null = 窗外（包装层零成本路径） */
  observed: unknown[] | null;
  /** 开窗深度：嵌套窗共用一份日志（内层读到的根源槽对「第一条」可见），只有最外层
   *  关窗才清空并回到窗外（null） */
  observeDepth: number;
  moduleEntryEpoch: number;
  refreshedEpoch: number;
  moduleLoadEpoch: number;
  loadSeenEpoch: number;
};

const importScopeSlot = createScopedStateSlot<ImportScopeState>({
  init: () => ({
    observed: null,
    observeDepth: 0,
    moduleEntryEpoch: 0,
    refreshedEpoch: -1,
    moduleLoadEpoch: 0,
    loadSeenEpoch: -1,
  }),
  // 观察窗每分析全新；纪元从当前 fallback 续接（顺序分析的刷新纪元
  // 不必每轮从头重扫全部存活 slot 表），作用域内递增/刷新互不串台。
  initScope: (base) => ({
    observed: null,
    observeDepth: 0,
    moduleEntryEpoch: base.moduleEntryEpoch,
    refreshedEpoch: base.refreshedEpoch,
    moduleLoadEpoch: base.moduleLoadEpoch,
    loadSeenEpoch: base.loadSeenEpoch,
  }),
});

/** 导出槽 getter 的 live 包装：窗外原样透传；窗内记录（原始 getter, 原始值）。 */
export function liveExportGetter(get: () => unknown): () => unknown {
  return () => {
    const v = get();
    // 依赖模块提供的值：模块初始化期直调时的抛出按环境相关处理（见
    // diagnostics/module-init.ts）。标记在读取漏斗上 ⇒ 零额外读。
    markInjectedModuleValue(v);
    const state = importScopeSlot.get();
    if (state.observed !== null) state.observed.push(get, v);
    return v;
  };
}

/** 开窗；返回截断标记（本窗第一条日志的下标）。调用方必须在 finally 里对称
 *  关窗（读取抛出也不例外——窗口泄漏 = 之后所有导出槽读都被记进日志）。 */
export function beginImportObserve(): number {
  const state = importScopeSlot.get();
  if (state.observed === null) state.observed = [];
  state.observeDepth++;
  return state.observed.length;
}

/** 关窗：返回本窗**第一条**日志（= 值的根源槽）。嵌套窗不截断——外层窗的
 *  「第一条」因此就是整条链的根。 */
export function endImportObserve(mark: number): {
  probe: (() => unknown) | undefined;
  raw: unknown;
} {
  const state = importScopeSlot.get();
  const log = state.observed!;
  const probe = log.length > mark ? (log[mark] as () => unknown) : undefined;
  const raw = log.length > mark ? log[mark + 1] : undefined;
  if (--state.observeDepth === 0) {
    log.length = 0;
    state.observed = null;
  }
  return { probe, raw };
}

// ---------------------------------------------------------------------------
// 纪元
// ---------------------------------------------------------------------------

/**
 * 模块入口纪元：只在**进入模块导出函数**（可能变异模块状态）时递增。
 *
 * `$call` 出口在每个调用边界都会触发 refresh；一次导出调用内部可能有成百上千
 * 个嵌套 $call（迭代回调 / 数组方法 / 局部函数）。若每个 $call 都重绑全部
 * 存活模块的 import 绑定，成本 = 调用数 × 模块数（OSS semver 实测 16k 次
 * $call × 260 模块、65M 次 bindImport ≈ 6s）。但模块状态只能经**跨模块导出
 * 调用**变异：局部函数拿不到别的模块的导出绑定写权限（import 绑定赋值是
 * TypeError），本地函数对自身模块导出的写必在某个导出入口的调用栈内才对外
 * 可见。故 refresh 只需在「上次 refresh 之后有过模块入口」时执行。
 */
/** 跨模块导出调用入口（run.ts callTranspiledExportFull）：标记模块状态可能已变 */
export function noteModuleEntry(): void {
  importScopeSlot.get().moduleEntryEpoch++;
}

/** 模块装载纪元：每个模块体求值出口递增（依赖的占位导出表只在此刻回填）。 */
/** 模块体求值出口（run.ts runTranspiledInner）：依赖导出表可能刚被回填 */
export function noteModuleLoad(): void {
  importScopeSlot.get().moduleLoadEpoch++;
}

// ---------------------------------------------------------------------------
// 刷新
// ---------------------------------------------------------------------------

/** 经导出表重读并写回（值未变 ⇒ 不写；基线取自本次读取）。抛出 ⇒ 本轮跳过。 */
function rebind(slot: ImportSlot): void {
  let p: ImportProbe;
  try {
    p = slot.read();
  } catch {
    return;
  }
  adopt(slot, p);
  if (p.value === slot.last) return;
  slot.last = p.value;
  try {
    slot.write(p.value);
  } catch {
    /* TDZ / 模块域异常：绑定创建时读当前值即正确，跳过本轮 */
  }
}

/** 重查 absent slot：导出名已出现 ⇒ 经导出表重读并入常规探测态。 */
function recheckAbsentSlots(): void {
  let keep = 0;
  for (let i = 0; i < absentSlots.length; i++) {
    const ref = absentSlots[i]!;
    const slot = ref.deref();
    // 所属 run 结果不可达 ⇒ 丢弃
    if (!slot) continue;
    rebind(slot);
    if (slot.absent) absentSlots[keep++] = ref;
  }
  absentSlots.length = keep;
}

/** 刷新一张 slot 表：顺序轮询并行数组；基线只在重读成功时（adopt）更新。 */
function refreshTable(table: ImportSlotTable): void {
  const { probes, raws, slots } = table;
  for (let i = 0; i < probes.length; i++) {
    const probe = probes[i]!;
    // absent / fixed：无刷新义务
    if (probe === undefined) continue;
    let raw: unknown;
    try {
      raw = probe();
    } catch {
      continue;
    }
    if (raw === raws[i]) continue;
    rebind(slots[i]!);
  }
}

/** 调用边界触发：全部**存活**模块的 import 绑定对齐依赖当前值 */
export function refreshLiveImports(): void {
  if (holders.length === 0) return;
  const state = importScopeSlot.get();
  // 上次 refresh 后没有任何模块入口 ⇒ 重绑只会把同样的值再写一遍。
  if (state.moduleEntryEpoch === state.refreshedEpoch) return;
  state.refreshedEpoch = state.moduleEntryEpoch;
  if (absentSlots.length > 0 && state.loadSeenEpoch !== state.moduleLoadEpoch) {
    state.loadSeenEpoch = state.moduleLoadEpoch;
    recheckAbsentSlots();
  }
  let keep = 0;
  for (let i = 0; i < holders.length; i++) {
    const ref = holders[i]!;
    const table = ref.deref();
    // run 结果不可达（表随之回收）→ 其 slot 无须再刷新，丢弃引用
    if (!table) continue;
    holders[keep++] = ref;
    refreshTable(table);
  }
  holders.length = keep;
}

/** 会话缓存全清时显式清空注册表与强持有面（run 结果随之不可达；弱引用本会
 *  自动回收，这里是让「下一轮」从空开始，避免残留条目）。 */
export function clearLiveImportRefreshers(): void {
  holders.length = 0;
  tablesByRun = new WeakMap();
  absentSlots.length = 0;
}

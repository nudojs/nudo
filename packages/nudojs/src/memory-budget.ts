/**
 * CLI 进程的分析内存预算接线（多文件批处理的缓存驻留上界）。
 *
 * 会话级缓存按条数封顶，条目大小却相差三个量级：扫一个大仓时「见过的每个包」
 * 各驻留几百 MB 的解析层 + 收割层数据，包入口的依赖模块条目也是几百 MB，
 * 累加到 V8 堆上限就 abort（exit 134，一份报告都出不来）。预算在每文件分析的
 * 边界生效：堆占用达到预算就做冷释放——丢解析层 + 收割层和别的文件的整文件
 * memo，并逐出上一轮分析没用到的依赖模块条目（热路径不读它们 ⇒ 同目录的
 * 后续文件不重建），口径见 `packages/service/src/analysis-memory-budget.ts`。
 *
 * `NUDO_MEMORY_BUDGET_MB`：正数 = 预算（MB）；`0` = 关闭；未设或非法值 = V8
 * 堆上限的四分之一（随 `--max-old-space-size` 等比缩放）。
 */
import {
  defaultAnalysisMemoryBudgetBytes,
  getAnalysisMemoryReleaseCount,
  onAnalysisMemoryRelease,
  setAnalysisMemoryBudget,
  type AnalysisMemoryRelease,
} from "@nudojs/service";

export function cliMemoryBudgetBytes(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = env.NUDO_MEMORY_BUDGET_MB;
  if (raw === undefined || raw === "") return defaultAnalysisMemoryBudgetBytes();
  if (raw === "0" || raw === "off") return undefined;
  const mb = Number(raw);
  return Number.isFinite(mb) && mb > 0 ? Math.floor(mb * 1024 * 1024) : defaultAnalysisMemoryBudgetBytes();
}

function formatBytes(bytes: number): string {
  const gb = bytes / 1073741824;
  if (gb >= 1) return `${gb.toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / 1048576))} MB`;
}

/** 每次释放打一行 stderr：报告本身走 stdout（`--json` 消费方不受影响） */
export function memoryReleaseNotice(release: AnalysisMemoryRelease, count: number): string {
  if (release.kind === "none") return "";
  const head = `nudo: memory budget reached (live heap ${formatBytes(release.heapUsedBytes)}, budget ${formatBytes(release.budgetBytes)})`;
  const what =
    release.kind === "all"
      ? "released all analysis caches; the next file re-evaluates its dependencies"
      : `released parse and harvest caches, whole-file memo, + ${release.evictedModules} dependency modules the last file did not use`;
  return `${head} — ${what} (release #${count})`;
}

/**
 * 接线：必须在第一条命令分析任何文件之前调用。进程级只调一次
 * （重复调用会重复注册 stderr 通知）。
 */
let armed = false;
export function armCliMemoryBudget(env: NodeJS.ProcessEnv = process.env): void {
  if (armed) return;
  armed = true;
  setAnalysisMemoryBudget(cliMemoryBudgetBytes(env));
  onAnalysisMemoryRelease((release) => {
    console.error(memoryReleaseNotice(release, getAnalysisMemoryReleaseCount()));
  });
}

/**
 * 共享写边界（见 core `abs.ts`「共享写代数」）：上一轮分析把**缓存 env**（跨分析复用
 * 的收割产物）的身份 brand 就地写了 ⇒ 一切以它为输入的会话缓存都不得再复用——包括
 * 那一轮里之后写入的条目（它们反映的是被改写的世界）。在**读缓存之前**调：代数没变
 * ⇒ 零成本；变了 ⇒ 丢弃全部会话缓存（下次分析重新物化 pristine 副本）。
 *
 * 接线点：`analyzeFile*` 的分析入口，以及 `evalAbsModuleGraph`——后者是不经
 * analyzeFile 的宿主（LSP hover / code action / agent 工具的 `checkSource` 注入装配、
 * vite 插件）读会话缓存的唯一入口。
 *
 * 实测（2026-12-03，`w.ts` 写 `box.meta.note = "A"` 后同进程 `r2.ts`）：
 * `readIt() => "A"`；单独分析是 `string | undefined`。
 */
import { getSharedWriteEpoch } from "@nudojs/core/internal";
import { clearAnalysisSessionCaches } from "./session-cache.ts";

/** `enforceSharedWriteBoundary` 已处理到的代数（进程级；初始 0 = 起始世界） */
let sharedSweptEpoch = 0;

export function enforceSharedWriteBoundary(): void {
  const epoch = getSharedWriteEpoch();
  if (epoch === sharedSweptEpoch) return;
  sharedSweptEpoch = epoch;
  clearAnalysisSessionCaches();
}

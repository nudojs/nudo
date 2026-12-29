/**
 * Shared types for `emitContract` (separate module so the disk-cache helper
 * and the emitter do not form an import cycle).
 */
import type { CallRecord } from "../evaluator/call-record.ts";

export type EmitContractSkipReason =
  | "name-clash"
  | "not-projectable"
  | "not-an-export"
  | "no-change"
  /** package.json#nudo.contract.emit 白名单拒绝 */
  | "emit-denied"
  /** 手工合并的多声明符 @generated 段：按段原子保留，不拆不重写 */
  | "multi-declarator"
  /**
   * 导出名被侧车的**非契约**绑定占用（值级 template / export function 等）：
   * 契约身份=导出名，同名不能并存（重复 export = 非法 ESM），且该绑定不是
   * 手写契约（core 口径：侧车只认 fn(...) 导出）→ 不走 name-clash。
   */
  | "export-name-taken";

export type EmitContractOpts = {
  /** 目标导出名白名单（Phase 1：只过滤目标文件自身的导出；跨文件 root 闭包 emit 是 Phase 2 下行推导能力） */
  fnNames?: string[];
  /** update=剥离全部生成段再重排（幂等）；add=仅追加缺失段 */
  mode: "add" | "update";
  /** 全部顶层导出（显式 opt-in，CLI 侧文档警告勿默认） */
  all?: boolean;
  /** 不写盘，返回 unifiedDiff */
  dryRun?: boolean;
  /**
   * 跨文件调用记录（--from 采集）：域根导出（本文件无调用点、仅有
   * 外部使用现场记录）的投影原料；缺省时仅用本文件调用点证据。
   */
  records?: CallRecord[];
  /** Default package static callsite fingerprint (cache key dimension). */
  packageCallsiteFingerprint?: string;
  /** 缓冲源（E5：agent/LSP 与 validate 同源）；缺省读盘 */
  source?: string;
  /** 模块装载器（buffer-aware 侧车可见）；缺省 defaultLoadModule */
  loadModule?: (spec: string, fromFile: string) => string | undefined;
};

export type EmitContractResult = {
  written: string[];
  skipped: Array<{ fn: string; reason: EmitContractSkipReason }>;
  changed: boolean;
  diff?: string;
  /**
   * 本次被**删除**的生成段身份（证据消失 ⇒ 段不再描述任何真实行为）。
   *
   * BUG-035 残留：证据没了还留着旧生成段 ⇒ 侧车继续承诺一个不存在的契约
   * （与 `nudo check` 的签名面互相矛盾）。只有**可证**证据已消失的段才删
   * （判据见 section-provenance.ts）；跨文件证据（--from）本轮没采集时
   * 「没看到证据」≠「证据没了」⇒ 那类段保留（不误删用户契约）。
   */
  removed?: string[];
  /**
   * 侧车的**最终写盘文本**（含 BOM，与真实落盘逐字节相同）。
   *
   * BUG-196：「写盘 / 判定 / dry-run 预览同源」是幂等性的前提。调用方拿到它
   * 就能把「本分支的产物」与别处的段级合并拼在一起（同一侧车同一段只有一个
   * 写者），而不是从 `diff` 反解自己刚算出来的文本。
   */
  finalContent?: string;
  /**
   * 诊断列表。
   *
   * severity 三档：`error` / `warning` / `info`。`info` 用于**观察信号**
   * （如「源里已不存在的导出，其生成段被清理」——与派生路径
   * `contract-derivation-emit.ts` 同口径，不影响 exit 码）。
   */
  issues: Array<{ code: string; severity: "error" | "warning" | "info"; message: string }>;
  /** 侧车绝对路径（新建或已有） */
  sidecarPath: string;
  /**
   * 默认过滤（无 --fn/--all）且侧车无既有 @generated 段可刷 —— 调用方
   * 用它把「no contract changes」解释成首次 emit 的用法提示，而非漂移。
   */
  emptyDefaultTargets?: boolean;
};

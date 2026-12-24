/**
 * CheckOptions — 从 check.ts 拆出的纯类型，打断 check ↔ check-memo/may-throw 环。
 * 实现不得 import check.ts；check.ts re-export 本类型以保持公共面。
 */
import { type Abs } from "../abs.ts";
import type { AbsModuleExports } from "../abs-modules.ts";
import type { AbsCallRecord } from "../ast-records.ts";
import type { RunTranspiledOptions } from "../exec/run.ts";
import type { EvalAbsAssignRecord, EvalCallRecord } from "../exec/calls.ts";
import type { File as BabelFile } from "@babel/types";

export type PrecomputedRootEval = {
  run: Record<string, unknown>;
  calls: readonly EvalCallRecord[];
  assignRecords: readonly EvalAbsAssignRecord[];
};

/**
 * check 选项：core 不碰 fs；host 用 loadModule 喂 require 目标源码。
 */
export type CheckOptions = {
  /** 相对/绝对 require 说明符 → 模块源码；undefined = 解析失败 */
  loadModule?: (spec: string, fromFile: string) => string | undefined;
  /** 当前文件路径（供 loadModule 解析相对 spec） */
  fromFile?: string;
  /**
   * Optional AST already parsed by the caller with the same source and parse
   * policy (CLI check reuses the injection parse). Purely an I/O/parse cache:
   * not part of semantic identity or memo keys. When absent `checkSource`
   * parses `source` exactly as before.
   */
  parsedFile?: BabelFile;
  /**
   * Internal CLI check handoff: root module evaluation already completed by
   * the diagnostics-only analyzer with equivalent options. checkSource skips
   * its second root evaluation only when its sidecar/injection state is also
   * equivalent (no skips/opaque overrides/mocks/envGlobals); otherwise the
   * original root eval path runs. Never part of memo keys.
   */
  precomputedRootEval?: PrecomputedRootEval;
  /**
   * 侧车 ambient 绑定开关（host 从 package.json#nudo.contract.autoBind
   * 解析后下传；默认 true）。false = check/LSP 执法路径不自动加载侧车
   * （§2.2「整体关闭」承诺覆盖 CI 门禁，不只是打印路径）。
   */
  autoBind?: boolean;
  /**
   * 项目根（host 从 findProjectConfig 下传）：树外侧车不 ambient 绑定。
   * undefined = 不限（node_modules 仍拦）。
   */
  projectDir?: string;
  /**
   * L2 入口 may-throw 执法档（design-cli-semantics §3）。
   * error（默认）| warning | off | near-strict。仅作用于 export/default/CJS 入口函数。
   * `near-strict`（P4 profile 派生）：有显式契约（侧车 fn / `@nudo:contract` /
   * `@nudo:throws`）的入口保持 error，未约束入口降 warning；`nudo:module-throw`
   * 仍按 error（fail-closed），`off` 才是该族总闸。
   *
   * 同时是该 L2 族的**总闸**：模块装载期必抛（`nudo:module-throw`，顶层
   * 无条件 `throw` ⇒ 模块未被分析）也按此档执法 / 静默 —— 零 FP 语料库
   * （check-real-packages 的 `entryThrows: "off"`）因此不受新码影响。
   */
  entryThrows?: "error" | "warning" | "off" | "near-strict";
  /** L2 --ignore-throws：按 throws 类型名过滤；不吞 L1。
   *  `nudo:module-throw` 同样消费：句法上判得出的抛出类型名被 ignore 即放行。 */
  ignoreThrows?: string[];
  /** 宿主已求值的依赖导出表（specifier → AbsModuleExports）；
   *  B 与解释路径共用——import/require 按表解析（CLI 经
   *  evalAbsModuleGraph 计算后下传） */
  modules?: Record<string, AbsModuleExports | Record<string, unknown>>;
  /**
   * B run 注入包（modules/mocks/envGlobals/replacements/as）——透传
   * runTranspiled（generalize / L2 / 记录通道 / drift 同源）。memo 键按
   * 内容指纹（非对象身份）。
   */
  inject?: RunTranspiledOptions;
  /**
   * `@nudo:skip [returnsExpr]`（host 用 parser 解析后下传）：函数名 → 声明的
   * 返回 Abs（null = 未声明）。命中函数不评估 body：签名按声明返回上屏
   * （无声明 → any，不产生 unknown-inference 噪音）；返回契约仍按声明执法；
   * 入口 may-throw（L2）不评估。调用点参数义务（scan）不受影响。
   */
  skips?: ReadonlyMap<string, Abs | null>;
  /**
   * 外部调用点证据（Bug 366）：`--from` 采集到的**跨文件**调用点记录。
   *
   * drift 判定的「今日域」证据此前**只**来自 checkSource 评估被检查文件
   * 自身时产生的 AbsCallRecord ⇒ 调用点在别的文件里时，`--from` 写出的
   * 生成段永远判不出陈旧（假绿）。本字段把跨文件证据接进同一条判定通道。
   *
   * 形状 = core 公共导出 AbsCallRecord（fnName = **被调方的导出名**；
   * callLoc 省略 = 跨文件调用点在本文件内无位置）。
   */
  from?: readonly AbsCallRecord[];
  /**
   * Internal CLI check option: emit `nudo:contract-entry-only` in the check
   * pipeline itself (from generalized entries + observed call records) so the
   * analyzer can run in diagnostics-only mode without per-function synthesis.
   * Not enabled for LSP/agent/vite callers, which keep analyzer diagnostics.
   */
  emitContractEntryOnly?: boolean;
};

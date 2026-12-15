/**
 * validator 产物面的**证据策略**单一入口（位置 × 证据来源）。
 *
 * 背景：同一个 Abs 进 guard / zod / standard / dts 四个面时，各面对「哪些字面量
 * 是函数出口域、哪些只是一次采样」的口径此前分散在每个面里（BUG-370 修了输出
 * 位的拓宽模式，形参位与联合 / 嵌套位置仍然各写各的）。现在所有 validator 面
 * 都经本模块。
 *
 * 两条轴：
 * - `position`：`input`（形参 / 入参对象）或 `output`（返回位）。当前**只做
 *   标注**：两轴今天走同一条阶梯（形参面由 `contract-face.ts` 的
 *   `unifiedParamFace` 按槽给出观测证据，返回面由 `unifiedReturnFace` 给出
 *   拓宽来源）。拆出来是为了让「位置」成为单点旋钮，而不是再散回落点。
 * - `evidence`：该 Abs 的证据来源。
 *   - `declared` / `asserted`：作者申报的事实。**保形**，只把来源递归补齐
 *     （`inheritProvenanceDeep`：嵌套节点按节点读来源，空元组 / bigint 字面量
 *     的放行闸门与字面量拓宽都以节点标记为准）。
 *   - `contract`：契约字面量走 pred 通道（`term` 是 var 而非 lit），本身精确，
 *     原样返回。
 *   - `observed`：一次采样。先递归补来源（**已标记的子树保持原样**——声明根
 *     的子节点由 Part C 递归打标，不再当观测放宽），再按 `widen` 阶梯放宽：
 *     `none` ⇒ 原样；`scalar` ⇒ 只拓宽顶层标量字面量（dts 同口径，保留元组
 *     位置）；`observed` ⇒ 字面量域拓宽 + **递归同构元组折叠**（握手元组 →
 *     数组，dts 同口径）。
 *
 * 明确不在本模块：各渲染器的 dropped 台账（仍由 `absToSchemaNode` / guard
 * 自己收集）。
 */
import type { Abs } from "@nudojs/core";
import { inheritProvenanceDeep } from "../ts-annotation.ts";
import { widenTopLevelAbs } from "./abs-widen.ts";
import { collapseObservedTuples, widenObservedLiterals } from "./schema-generator.ts";

/** validator 产物位：入参面 / 返回面。 */
export type ValidatorPosition = "input" | "output";

/**
 * 证据来源。
 *
 * - `declared`：TS 声明注解（节点路径映射；`fn.declaredReturnAbs` 等）；
 * - `asserted`：作者 `@nudo:case` 断言 / 断言权威；
 * - `contract`：手写契约（pred 通道）；
 * - `observed`：call@ / entry@ 采样（观测域）。
 */
export type ValidatorEvidence = "declared" | "contract" | "asserted" | "observed";

/** validator 输出位的拓宽模式（与 `contract-face.ts` 的返回面来源同源）。 */
export type ReturnWidenMode = "observed" | "scalar" | "none";

export type ValidatorPolicyOptions = {
  position: ValidatorPosition;
  evidence: ValidatorEvidence;
  /** 观测证据的拓宽模式；缺省 `observed`（没有来源元数据的手工 Abs 按观测处理）。 */
  widen?: ReturnWidenMode;
};

/**
 * 按证据来源投影一个 validator 面 Abs。
 *
 * 默认（`evidence: "observed"`, `widen: "observed"`）与 BUG-370 的既有行为
 * 兼容：没有来源元数据的手工 Abs 按一次采样处理。
 */
export function validatorAbs(a: Abs, opts: ValidatorPolicyOptions): Abs {
  if (opts.evidence === "declared" || opts.evidence === "asserted") {
    return inheritProvenanceDeep(a, opts.evidence);
  }
  if (opts.evidence === "contract") return a;
  const tagged = inheritProvenanceDeep(a);
  const widen = opts.widen ?? "observed";
  if (widen === "none") return tagged;
  if (widen === "scalar") return widenTopLevelAbs(tagged);
  return collapseObservedTuples(widenObservedLiterals(tagged));
}

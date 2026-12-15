/**
 * 公开产物面的**位置投影策略**单一入口（validator 输出位的兼容门面）。
 *
 * 主体已收口到 `validator-policy.ts`（位置 × 证据来源；输入面与输出面共用
 * 同一条阶梯）。本模块只保留输出位的既有入口 `projectValidatorOutput`，并把
 * 新 API 从 `emit/index.ts` 的 `export *` 通道透出。
 *
 * 模式由**返回面来源**决定（`contract-face.ts` 的 `ReturnWidenMode`）：
 * - `observed`：call@ / entry@ 采样。字面量域拓宽 + 递归同构元组折叠
 *   （握手元组 → 数组，dts 同口径）。
 * - `scalar`：作者 `@nudo:case` 域 / 无 case 的观测。dts 只拓宽顶层标量
 *   字面量，保留对象槽与元组位置（`@nudo:case "x" ()` ⇒ `[1,2]` 仍是 tuple）。
 * - `none`：契约 / 声明字面量返回。声明即事实，不拓宽。
 *
 * 明确不在本模块：
 * - 形参位：`[number, number]` 是作者申报的定长契约，不得拓宽（观测证据的
 *   形参位按 `validatorAbs(..., { position: "input", evidence: "observed" })`
 *   处理，见 `contract-face.ts`）；
 * - 各渲染器的 dropped 台账：仍由 `absToSchemaNode` / guard 自己收集。
 */
import type { Abs } from "@nudojs/core";
import { validatorAbs, type ReturnWidenMode } from "./validator-policy.ts";

export {
  validatorAbs,
  type ReturnWidenMode,
  type ValidatorEvidence,
  type ValidatorPolicyOptions,
  type ValidatorPosition,
} from "./validator-policy.ts";

/**
 * validator 输出面（`<fn>Output`）的投影。
 *
 * 默认 `observed`：没有来源元数据的手工 Abs（测试 / 直接 API）按观测处理，
 * 与 BUG-370 的既有行为兼容。
 */
export function projectValidatorOutput(a: Abs, widen: ReturnWidenMode = "observed"): Abs {
  return validatorAbs(a, { position: "output", evidence: "observed", widen });
}

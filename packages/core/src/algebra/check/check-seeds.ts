/**
 * BUG-247（inlay / 展示面）：取某函数的 `@nudo:assume` 前提与
 * `@nudo:invariant` 循环界种子，**不产生诊断**（展示面不报语法错；那由
 * check 面统一报）。
 *
 * 为什么必须共用：`@nudo:invariant` 只在**求值的动态域**里播种
 * （checkSource 的 `withAssumePremises` + `withInvariantSpecs`）⇒ 同一次
 * `generalizeFromAst` 带种子与不带种子会印出「有/没有那条公理」两种类型。
 * inlay（`collectAbsInlays`）自算 generalize 时若不播种，同一文件的 IDE
 * 角标与 CLI `check` 签名跨面矛盾（hover 已改取 checkSource 签名，inlay
 * 是本函数的对齐点）。
 *
 * check.ts 继续 re-export 本函数（format/inlay.ts 从 check.ts 导入）。
 */

import { parseSource as parse } from "../parse-source.ts";
import type { Phi } from "../pred.ts";
import type { InvariantSpec } from "../state/invariant-spec.ts";
import type { CheckIssue } from "./check-report.ts";
import { assumePremisesPhiOf, invariantSpecsOf } from "./check-assume-ledger.ts";

export function entrySeedsOfFn(
  name: string,
  source: string,
): { assumePhi?: Phi; invSpecs: InvariantSpec[] } {
  const file = parse(source);
  const sink: CheckIssue[] = [];
  const assumePhi = assumePremisesPhiOf(name, source, file, sink)?.phi;
  const invSpecs = invariantSpecsOf(name, source, file, sink)?.specs ?? [];
  return assumePhi === undefined ? { invSpecs } : { assumePhi, invSpecs };
}

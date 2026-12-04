/**
 * sum 形状的成员逐一求值后 join（成员读取 `$get` / 成员调用 `$call` 共用）。
 *
 * sum = 替代路径的并：每个成员是一条路径。某条路径上程序抛（NudoThrow）
 * 不是整个求值的中止——与 fork 臂同口径（control.ts settleForkArms）：抛出
 * 载荷记进 throw 出口（try/catch 可吸收、函数边界并入 throws），值只 join
 * 未抛的成员；全成员都抛 ⇒ 确定抛 ⇒ 再抛 join（调用边界收成 throws）。
 *
 * 此前直接 map：一个成员抛就冒泡出 `$get` / `$call` ⇒
 * - `n.a`（n: undefined | { a: 1 }）报成「恒抛、永不返回」（原生有一半路径
 *   返回 1）；成员调用的 union 同理（一个成员恒抛 ⇒ 整个调用恒抛，且漏掉
 *   其它成员的抛出类型）；
 * - 该读取落在**模块顶层**时整个模块装载失败：导出全丢、全文件降 unknown，
 *   装载期的 may-throw 效果还会被随后重装载它的那次函数入口求值记到自己名下。
 *
 * 叶子性：只依赖内核（abs / objects / diagnostics/nudo-throw）与退出栈。
 */
import type { Abs } from "../../abs.ts";
import { unknown } from "../../abs.ts";
import { joinAbs } from "../../objects.ts";
import { NudoThrow, isNudoThrow } from "../../diagnostics/nudo-throw.ts";
import { pushThrowExit } from "./exit-stacks.ts";

export function evalSumMembers(members: readonly Abs[], evalMember: (m: Abs) => Abs): Abs {
  const parts: Abs[] = [];
  const thrown: Abs[] = [];
  for (const m of members) {
    try {
      parts.push(evalMember(m));
    } catch (e) {
      if (!isNudoThrow(e)) throw e;
      thrown.push(e.absValue);
    }
  }
  if (parts.length === 0) {
    // DEC-006：空 sum 成员 join 无单位元——不得裸 reduce
    if (thrown.length === 0) return unknown;
    // 全成员抛：确定抛，载荷 join 后再抛（调用边界收成 result=never + throws）
    throw new NudoThrow(thrown.reduce((a, b) => joinAbs(a, b)));
  }
  for (const t of thrown) pushThrowExit(t);
  return parts.length === 1 ? parts[0]! : parts.reduce((a, b) => joinAbs(a, b));
}

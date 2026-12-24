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
import { pushThrowExit } from "../../state/exit-stacks.ts";
import { noteHeapWrite } from "../../state/heap-barrier.ts";

/** 成员求值产物 + 成员抛出的载荷（settleSumMembers 的输入面）。 */
export interface SumMemberParts<T = Abs> {
  /** 未抛成员的求值结果（按成员顺序） */
  parts: T[];
  /** 各成员抛出载荷（join 后即 throws 面的证据；全抛时确定抛） */
  thrown: Abs[];
}

/**
 * 成员逐一求值并收集（不 settle）：成员抛 NudoThrow 只记账、不中止兄弟成员；
 * `undefined` = 该成员不贡献值（「确定没有某方法」之类的跳过臂）。
 * 需要按成员附加信息（如 `$len` 的"成员有没有 length"）的调用点用本函数，
 * 其余直接用 {@link evalSumMembers}。
 */
export function collectSumMembers<T>(
  members: readonly Abs[],
  evalMember: (m: Abs) => T | undefined,
): SumMemberParts<T> {
  const parts: T[] = [];
  const thrown: Abs[] = [];
  for (const m of members) {
    try {
      const v = evalMember(m);
      if (v !== undefined) parts.push(v);
    } catch (e) {
      if (!isNudoThrow(e)) throw e;
      thrown.push(e.absValue);
    }
  }
  return { parts, thrown };
}

/**
 * 收口：成员抛的载荷入 throw 出口（try/catch 可吸收、函数边界并入 throws），
 * 值只 join 未抛成员；全成员抛 ⇒ 确定抛 ⇒ 再抛 join 后的载荷。
 * 空 sum（无成员、无抛出）折 `empty`（DEC-006：成员 join 无单位元，不得裸 reduce）。
 */
export function settleSumMembers(
  parts: readonly Abs[],
  thrown: readonly Abs[],
  empty: Abs = unknown,
): Abs {
  if (parts.length === 0) {
    if (thrown.length === 0) return empty;
    throw new NudoThrow(thrown.reduce((a, b) => joinAbs(a, b)));
  }
  for (const t of thrown) pushThrowExit(t);
  return parts.length === 1 ? parts[0]! : parts.reduce((a, b) => joinAbs(a, b));
}

export function evalSumMembers(members: readonly Abs[], evalMember: (m: Abs) => Abs): Abs {
  const { parts, thrown } = collectSumMembers(members, evalMember);
  return settleSumMembers(parts, thrown);
}

/**
 * sum 接收者上的**就地**成员操作（`$set` / `$idxSet` / `$del`）：每个成员的写
 * 落回成员容器本身，返回值通常就是该成员 ⇒ 没有值域可合并——原接收者原样
 * 返回（零 join、别名不断）。此前逐成员结果 pairwise `joinAbs`：每次写都对
 * 全部成员重算去重键（`makeSum` → `sumDedupeKey`），`@changesets/cli` 的
 * `git-tag.mjs` / `publish.mjs` 冷分析各 35 s（profile 80% 在 `shapeKey` /
 * `identitySuffix`），此前这些写被整段丢弃才是零成本。
 *
 * 成员抛：载荷进 throw 出口（口径同 settleSumMembers），抛出的成员从联合里
 * **剔除**（那条路径上已抛、走不到后面）；全抛 ⇒ 再抛 join 后的载荷。成员操作
 * 返回了**不同**的 Abs（brand 成员写会重建 brand）⇒ 不是就地操作，退回
 * settleSumMembers 的 join。
 */
export function evalSumMembersInPlace(o: Abs, evalMember: (m: Abs) => Abs): Abs {
  const members = (o.shape as { members: Abs[] }).members;
  const parts: Abs[] = [];
  const thrown: Abs[] = [];
  let changed = false;
  for (const m of members) {
    try {
      const r = evalMember(m);
      if (r !== m) changed = true;
      parts.push(r);
    } catch (e) {
      if (!isNudoThrow(e)) throw e;
      thrown.push(e.absValue);
    }
  }
  if (changed) return settleSumMembers(parts, thrown);
  if (thrown.length === 0) return o;
  if (parts.length === 0) throw new NudoThrow(thrown.reduce((a, b) => joinAbs(a, b)));
  for (const t of thrown) pushThrowExit(t);
  if (parts.length === 1) return parts[0]!;
  // 换 shape 对象（不就地改旧 shape——它可能被别的 Abs 共享）；term / pred /
  // conf / 侧表标记都留在原 Abs 上。
  noteHeapWrite(o);
  o.shape = { ...(o.shape as { k: "sum"; members: Abs[] }), members: parts };
  return o;
}

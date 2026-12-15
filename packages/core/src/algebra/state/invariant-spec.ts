/**
 * #176 `@nudo:invariant` 规格类型（叶子模块）：phi（当前公理槽）与
 * invariant-apply（实施）共用，避免 type-only 环。
 */
import type { Term } from "../term.ts";

/** `@nudo:invariant <name><path> <rel> <number>` 的解析产物（check.ts 构造） */
export type InvariantSpec = {
  /** 循环携带绑定名（pack 槽键 / 形参 ∪ 函数体顶层局部名） */
  name: string;
  /** 下钻路径：`[*]`（元素域）/ `.ident`（obj 槽）；空 = 标量绑定 */
  path: Array<{ k: "idx" } | { k: "prop"; name: string }>;
  rel: "ge" | "le" | "gt" | "lt";
  /** 常数界的快捷读数（rhs 为字面量时） */
  value: number;
  /**
   * ABS-01：右端项（变量 / 简单算术；缺省 = lit(value)）。关系界
   * （`i < n`）与常数界共用同一条强化通道。
   */
  rhs?: Term;
};

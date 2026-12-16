/**
 * Abs 随值携带的元素域代表读取（`facets.genElements`）。
 * 从 elems.ts 下沉为叶子，断开 elems ↔ iterable-capability 模块环。
 */
import type { Abs } from "../../../abs.ts";

/**
 * Abs 随值携带的**元素域代表**（`facets.genElements`）：长度未知的序列——
 * 注解 `Map<K,V>` / `Set<T>` 的 obj 模型、迭代协议注解（`Iterable<T>` /
 * `AsyncIterable<T>`、用户声明的协议面）、长度未知的序列迭代器。
 *
 * 只声明元素域、不声明基数：消费点把它当**单代表**（与抽象 arr 的
 * `[element]` 同口径），不得折成定长序列，也不得先落用户迭代器协议（协议
 * 采集会把「本轮走到 done」误当精确长度）。元素消费的三处（`elemsOf` /
 * `iterableElementDomain` / for-await 的仅异步可迭代快路径）都读它。
 *
 * 生成器对象不在此列：它们的 `genElements` 只是 dts 投影源，元素消费走 drain
 * 侧表（已耗尽 ⇒ 无元素），重放会违反「生成器只消费一次」。
 */
export function genElementsOf(a: Abs): Abs[] | undefined {
  const f = a.facets;
  if (!f?.genElements || f.genElements.length === 0) return undefined;
  if (f.brand === "Generator" || f.brand === "AsyncGenerator") return undefined;
  return f.genElements;
}

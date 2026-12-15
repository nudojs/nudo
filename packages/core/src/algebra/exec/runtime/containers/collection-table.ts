/**
 * 集合条目表精确性判据（从 iterable-capability.ts 下沉为叶子，断开
 * elems ↔ iterable-capability 模块环）。
 */
import type { Abs } from "../../../abs.ts";
import { collectionExactLen, isMapAbs, isSetAbs } from "../../../collections.ts";

/**
 * 集合条目表（brand Set / Map）是否只是**代表表**：基数未知（构造源抽象）
 * 或元素可能碰撞时表长不是真实条目数 ⇒ 不是精确序列。精确表
 * （`new Set([1, 2, 3])`、`set.add(3)` 之后基数仍确切的表）不受影响。
 *
 * 这是「条目表能否当精确序列」的**单一判据**：elemsOf / $yieldStarElems /
 * $concat / $arrRest / Array.from 都只经 {@link iterableExactElements}
 * （或本谓词）提问，不各自按容器种类写死。
 */
export function collectionTableInexact(x: Abs): boolean {
  return (isSetAbs(x) || isMapAbs(x)) && collectionExactLen(x) === undefined;
}

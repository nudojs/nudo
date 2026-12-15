/**
 * 类值/可选链共用的纯值判据（从 this-member.ts 下沉，断开
 * construct ↔ this-member 模块环）。
 */
import type { Abs } from "../../abs.ts";
import { litValue } from "../../abs.ts";

export function isDefinitelyUndefinedAbs(v: Abs | undefined): boolean {
  if (!v) return false;
  if (v.term?.op === "lit" && v.term.value === undefined) return true;
  // unknown + lit(undefined) 的历史折叠形（tagged：.ok 且 value===undefined 才是 lit(undefined)）
  const r = litValue(v);
  if (v.shape.k === "unknown" && r.ok && r.value === undefined) return true;
  return false;
}

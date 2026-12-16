/**
 * Leaf predicates over Abs that are needed by both arithmetic/builtins and
 * surface/builtins without creating import cycles.
 */
import type { Abs } from "../abs.ts";

/** 仅当 term 确为 lit null/undefined 时为 true；非 lit 的 litValue===undefined 不得当 nullish */
export function isNullishLitAbs(a: Abs): boolean {
  const t = a.term;
  if (!t || t.op !== "lit") return false;
  return t.value === null || t.value === undefined;
}

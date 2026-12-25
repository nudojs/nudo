/**
 * Symbol 身份侧表：Symbol() 产生非具体 unique symbol（prim type=symbol，无 term）。
 * === 按 Abs 引用 / 侧表 id 判定，不把 description 折成可比较字面量身份。
 * 独立小模块：surface(strictEqAbs) 与 builtins(makeSymbolAbs) 共用，避免环。
 */

import type { Abs } from "../abs.ts";
import { HEAP_SIDE_ABSENT, registerHeapSideCodec } from "../state/heap-side-tables.ts";

export type SymbolMeta = { id: number; description: Abs; abstractKey?: boolean };

const symbolMeta = new WeakMap<object, SymbolMeta>();
// Monotonic identity allocator: ids are never rolled back/reused across fork
// arms (an arm-created symbol may escape through a merged value or interned
// Symbol.for cache); only the per-symbol metadata is transacted.
let symbolIdSeq = 0;

export function registerSymbolMeta(a: Abs, description: Abs): Abs {
  symbolMeta.set(a as object, { id: ++symbolIdSeq, description });
  return a;
}

export function symbolIdOf(a: Abs): number | undefined {
  return symbolMeta.get(a as object)?.id;
}

export function symbolDescriptionAbs(a: Abs): Abs | undefined {
  return symbolMeta.get(a as object)?.description;
}

/**
 * Bug 61：Symbol.for 抽象键驻留符号标记。键 ToString 不可判（开对象/
 * 抽象元素数组等）时以键 Abs 身份驻留：同 Abs 复用同一符号（=== 折
 * true，与原生「同值同串同符号」一致）；两个不同驻留符号的 === 原生
 * 不可判（各自键串可能相等）→ strictEqAbs 退化 unknown，不得折 false。
 */
export function markSymbolAbstractKey(a: Abs): Abs {
  const m = symbolMeta.get(a as object);
  if (m) m.abstractKey = true;
  return a;
}

export function isAbstractKeySymbol(a: Abs): boolean {
  return symbolMeta.get(a as object)?.abstractKey === true;
}

export function isSymbolAbs(a: Abs | undefined): boolean {
  // 非 Abs 实参（部分调用点传**裸 JS 值**——如 $del 的键：可选链 delete 发射
  // `$del(obj, "a")` 的裸字符串）→ 不可判，**不得**取 .shape（宿主 TypeError
  // ⇒ 整模块 fail-closed）。先判「是不是 Abs」再取 shape。
  if (!a || typeof a !== "object" || !("shape" in (a as object))) return false;
  return a.shape.k === "prim" && a.shape.type === "symbol";
}

function cloneSymbolMeta(m: SymbolMeta): SymbolMeta {
  const out: SymbolMeta = { id: m.id, description: m.description };
  if (m.abstractKey === true) out.abstractKey = true;
  return out;
}

/**
 * Heap transaction classification: identity metadata (id + description) with
 * one monotonic conservative flag (`abstractKey`).
 *
 * - `id` / `description` are established once at symbol creation and must never
 *   be dropped or rewritten by rollback: interned symbols (`Symbol.for`) and
 *   emitted `@@sym#N` slot keys rely on id stability across arms.
 * - `abstractKey` makes `strictEqAbs` degenerate to unknown; retaining it
 *   conservatively (OR on merge/restore) is sound even if only one arm marked
 *   it. Deleting it could re-enable a wrong-exact `false` on an interned symbol.
 * - Snapshot views carry a copy of the metadata so symbol identity cannot split
 *   under path-copy / COW snapshots.
 */
registerHeapSideCodec({
  name: "symbol-meta",
  capture(target) {
    const m = symbolMeta.get(target as object);
    return m === undefined ? HEAP_SIDE_ABSENT : cloneSymbolMeta(m);
  },
  restore(target, state) {
    if (state === HEAP_SIDE_ABSENT) return;
    const next = state as SymbolMeta;
    const existing = symbolMeta.get(target as object);
    if (existing === undefined) {
      symbolMeta.set(target as object, cloneSymbolMeta(next));
      return;
    }
    const out: SymbolMeta = { id: next.id, description: next.description };
    if (existing.abstractKey === true || next.abstractKey === true) out.abstractKey = true;
    symbolMeta.set(target as object, out);
  },
  merge(states, baseline) {
    const all: SymbolMeta[] = [];
    if (baseline !== HEAP_SIDE_ABSENT) all.push(baseline as SymbolMeta);
    for (const s of states) if (s !== HEAP_SIDE_ABSENT) all.push(s as SymbolMeta);
    if (all.length === 0) return HEAP_SIDE_ABSENT;
    const base = all[0]!;
    const out: SymbolMeta = { id: base.id, description: base.description };
    if (all.some((m) => m.abstractKey === true)) out.abstractKey = true;
    return out;
  },
});

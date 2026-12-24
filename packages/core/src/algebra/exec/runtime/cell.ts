/**
 * Phase 4 词法绑定 cell 化**原型**运行时原语（flag 驱动，默认不发射）。
 *
 * 仅由转译侧 `cellPrototype` 实验开关生成：`const __nudoCell_x =
 * $cellNew(init)` 持有一个**稳定身份**的 Abs cell；读/写绑定改走
 * `$cellGet/$cellSet`。cell 值放在一个内部槽（`internal: true`）里，
 * 因此 `$fork` 的 heap transaction 直接按 Abs 身份做基线捕获、臂尾回滚与
 * `joinAbs` 合并，无需新增旁表 codec。
 *
 * 语义边界（原型）：
 * - `$cellSet` 只替换当前槽值（不 join）；合并由 heap transaction 完成；
 * - 仅覆盖转译侧选中的捕获可变 `let`；未覆盖的绑定保持原 fail-closed 路径；
 * - cell 是内部值，不应泄漏到用户表达式（绝不会被转译器当普通对象暴露）。
 */
import type { Abs } from "../../abs.ts";
import { abs, isAbsLike, unknown } from "../../abs.ts";
import { getSlot, setSlot } from "../../objects.ts";
import { noteHeapWrite } from "../../state/heap-barrier.ts";
import { undef } from "../../state/lit-abs.ts";
import { $toNumeric, $updateAdd, $updateSub } from "./ops.ts";

/** 内部槽键：只通过 $cellGet/$cellSet 访问；`internal` 槽不参与用户枚举。 */
const CELL_VALUE_KEY = "@@nudo.cell.value";

/** 新分配稳定 cell（初值缺省为 `undefined`）。`abs()` 同时登记 heap birth。 */
export function $cellNew(init?: Abs): Abs {
  const value = isAbsLike(init) ? init : undef();
  return abs(
    {
      k: "obj",
      slots: {
        [CELL_VALUE_KEY]: { value, internal: true },
      },
    },
    undefined,
    undefined,
    "exact",
  );
}

/** 读 cell 当前值。 */
export function $cellGet(cell: Abs): Abs {
  if (!isAbsLike(cell) || cell.shape.k !== "obj") return unknown;
  const slot = getSlot(cell.shape.slots, CELL_VALUE_KEY);
  return slot === undefined ? unknown : slot.value;
}

/**
 * 写 cell 当前值并返回写入值（赋值表达式值语义）。
 * 屏障先于槽变异：heap transaction 在此拍基线，臂尾恢复/合并 cell 槽。
 */
export function $cellSet(cell: Abs, value: Abs): Abs {
  const next = isAbsLike(value) ? value : unknown;
  if (!isAbsLike(cell) || cell.shape.k !== "obj") return next;
  noteHeapWrite(cell);
  setSlot(cell.shape.slots, CELL_VALUE_KEY, { value: next, internal: true });
  return next;
}

function postUpdateCell(cell: Abs, increment: boolean): Abs {
  if (!isAbsLike(cell) || cell.shape.k !== "obj") return unknown;
  const slot = getSlot(cell.shape.slots, CELL_VALUE_KEY);
  if (slot === undefined) return unknown;
  const oldNumeric = $toNumeric(slot.value);
  const next = increment ? $updateAdd(oldNumeric) : $updateSub(oldNumeric);
  noteHeapWrite(cell);
  setSlot(cell.shape.slots, CELL_VALUE_KEY, { value: next, internal: true });
  return oldNumeric;
}

/** 后缀自增 `x++`：立即写回新值，表达式值为 ToNumeric 旧值。 */
export function $cellPostUpdateAdd(cell: Abs): Abs {
  return postUpdateCell(cell, true);
}

/** 后缀自减 `x--`：立即写回新值，表达式值为 ToNumeric 旧值。 */
export function $cellPostUpdateSub(cell: Abs): Abs {
  return postUpdateCell(cell, false);
}

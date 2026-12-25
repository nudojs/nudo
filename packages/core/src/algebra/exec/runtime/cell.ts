/**
 * Phase 4 词法绑定 cell 降级运行时原语（默认开启；`cellPrototype:false` /
 * `NUDO_CELL_PROTOTYPE=0` opt-out）。
 *
 * 由转译侧 cell 化生成：`const __nudoCell_x = $cellNew(init)` 持有一个
 * **稳定身份**的 Abs cell；读/写绑定改走 `$cellGet/$cellSet`。cell 值放在
 * 一个内部槽（`internal: true`）里，因此 `$fork` 的 heap transaction 直接
 * 按 Abs 身份做基线捕获、臂尾回滚与 `joinAbs` 合并，无需新增旁表 codec。
 *
 * 语义边界：
 * - `$cellSet` 只替换当前槽值（不 join）；合并由 heap transaction 完成；
 * - 仅覆盖转译侧选中的捕获可变绑定；未覆盖的绑定保持原 fail-closed 路径；
 * - cell 是内部值，不应泄漏到用户表达式（绝不会被转译器当普通对象暴露）。
 */
import type { Abs } from "../../abs.ts";
import { abs, isAbsLike, unknown } from "../../abs.ts";
import { getSlot, joinAbs, setSlot } from "../../objects.ts";
import { noteHeapWrite } from "../../state/heap-barrier.ts";
import { undef } from "../../state/lit-abs.ts";
import { asAbsVal } from "../../state/runtime-state.ts";
import { isHostGlobalFn } from "../host-global-fn.ts";
import { $toNumeric, $updateAdd, $updateSub } from "./ops.ts";

/** 内部槽键：只通过 $cellGet/$cellSet 访问；`internal` 槽不参与用户枚举。 */
const CELL_VALUE_KEY = "@@nudo.cell.value";

/**
 * cell 槽内的值用**单元素 tuple** 包裹：
 * - 对象槽位的结构 leq 对「同类 prim 字面量」做拓宽（1 ≤ 2），直接存标量会让
 *   携带 cell 的循环状态线程在两轮后被 `$for` 的 stuck 检测误判为不动点；
 *   tuple 元素比较走精确字面量判定（1 ⊭ 2），保持迭代推进；
 * - `$cellGet` 统一解包，cell 对外仍持有/返回原始值 Abs；
 * - joinObjects 合并两个 cell 时，槽值 join 成 tuple sum ⇒ 解包时逐成员解包并
 *   join（等价于原先直接 join 槽值）。
 */
function wrapCellValue(value: Abs): Abs {
  return abs({ k: "tuple", elements: [value] }, undefined, undefined, value.conf);
}

function isCellWrapper(v: Abs): boolean {
  return (
    v.shape.k === "tuple" &&
    v.shape.elements.length === 1 &&
    v.shape.rest === undefined
  );
}

function unwrapCellValue(v: Abs): Abs {
  if (
    v.shape.k === "tuple" &&
    v.shape.elements.length === 1 &&
    v.shape.rest === undefined
  ) {
    return v.shape.elements[0]!;
  }
  if (v.shape.k === "sum") {
    const members = v.shape.members;
    if (members.length > 0 && members.every(isCellWrapper)) {
      let acc: Abs | undefined;
      for (const m of members) {
        const s = m.shape;
        if (s.k !== "tuple" || s.elements.length !== 1 || s.rest !== undefined) return v;
        const val = s.elements[0]!;
        acc = acc === undefined ? val : joinAbs(acc, val);
      }
      if (acc !== undefined) return acc;
    }
  }
  return v;
}

/** 新分配稳定 cell（初值缺省为 `undefined`）。`abs()` 同时登记 heap birth。 */
export function $cellNew(init?: Abs): Abs {
  const value = init === undefined ? undef() : normalizeCellValue(init, undef());
  return abs(
    {
      k: "obj",
      slots: {
        [CELL_VALUE_KEY]: { value: wrapCellValue(value), internal: true },
      },
    },
    undefined,
    undefined,
    "exact",
  );
}

/**
 * cell 值归一化：普通绑定可持宿主泄漏的原始 JS 函数（模块顶层函数声明
 * 在宿主包装里是裸 JS 函数）；存入 cell 时经 `asAbsVal` 收成稳定 fn Abs，
 * 否则会被丢成 unknown，后续经 `$cellGet` 调用得到假 unknown。
 */
function normalizeCellValue(value: unknown, fallback: Abs): Abs {
  if (isAbsLike(value)) return value as Abs;
  // 宿主全局函数（env 注入的 parseInt/String/Promise…）保持既有 fail-closed
  // 载荷（非 Abs，无信息可比）；只收形转译泄漏的模块函数（非宿主全局）。
  if (typeof value === "function" && !isHostGlobalFn(value)) return asAbsVal(value);
  return fallback;
}

/** 读 cell 当前值。 */
export function $cellGet(cell: Abs): Abs {
  if (!isAbsLike(cell) || cell.shape.k !== "obj") return unknown;
  const slot = getSlot(cell.shape.slots, CELL_VALUE_KEY);
  return slot === undefined ? unknown : unwrapCellValue(slot.value);
}

/**
 * 写 cell 当前值并返回写入值（赋值表达式值语义）。
 * 屏障先于槽变异：heap transaction 在此拍基线，臂尾恢复/合并 cell 槽。
 */
export function $cellSet(cell: Abs, value: Abs): Abs {
  const next = normalizeCellValue(value, unknown);
  if (!isAbsLike(cell) || cell.shape.k !== "obj") return next;
  noteHeapWrite(cell);
  setSlot(cell.shape.slots, CELL_VALUE_KEY, { value: wrapCellValue(next), internal: true });
  return next;
}

function postUpdateCell(cell: Abs, increment: boolean): Abs {
  if (!isAbsLike(cell) || cell.shape.k !== "obj") return unknown;
  const slot = getSlot(cell.shape.slots, CELL_VALUE_KEY);
  if (slot === undefined) return unknown;
  const oldValue = unwrapCellValue(slot.value);
  const oldNumeric = $toNumeric(oldValue);
  const next = increment ? $updateAdd(oldNumeric) : $updateSub(oldNumeric);
  noteHeapWrite(cell);
  setSlot(cell.shape.slots, CELL_VALUE_KEY, { value: wrapCellValue(next), internal: true });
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

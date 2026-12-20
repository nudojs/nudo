/**
 * 对象字面量访问器（get/set）侧表的公开门面与函数边界包装。
 *
 * 原始侧表/裸注册在 `state/accessor-table.ts`（叶子，供 `objects.ts` 的
 * joinObjects 直接使用，避免 accessors ↔ objects 的边界包装环）；本模块
 * 保留既有导出面，并在 `$objAccessor` 统一给 getter/setter 包函数调用边界。
 * 不变量：
 * - 访问器不住在 shape 槽里：transpile 落 `$lit(void 0)` 占位槽，真 getter
 *   住侧表；读通道先查侧表再回落槽值；
 * - 投影通道必须先经 accessorReadDomain 取读域，否则占位槽会被渲染成
 *   exact `undefined`（Bug 191）。
 */
import { unknown, type Abs } from "./abs.ts";
import { wrapFunctionBoundary } from "./state/runtime-state.ts";
import { withCallBudgetFunction } from "./call-budget.ts";
import { lookupObjAccessor, registerObjAccessor } from "./state/accessor-table.ts";

export {
  accessorKeysOf,
  accessorTable,
  lookupObjAccessor,
  migrateAccessors,
} from "./state/accessor-table.ts";

/** 注册对象字面量访问器（transpile 调用；返回原 obj 以便链式包裹）。
 *  getter/setter 闭包在这里统一包函数调用边界：否则体内早退 `$loopReturn`
 *  越出访问器边界直接结束调用方函数（`o.x + "z"` 丢弃 `"z"`，wrong-exact）
 *  或推进调用方 loop-exits。同一函数重复注册按弱缓存复用同一 wrapper。 */
export function $objAccessor(
  o: Abs,
  key: string,
  get: ((t: Abs) => Abs) | null,
  set: ((t: Abs, v: Abs) => Abs) | null,
): Abs {
  if (!get && !set) return o;
  const wrap = <T extends (t: Abs, ...rest: Abs[]) => Abs>(fn: T, kind: string): T =>
    wrapFunctionBoundary(withCallBudgetFunction(fn, `accessor ${key} ${kind}`)) as unknown as T;
  return registerObjAccessor(
    o,
    key,
    get ? wrap(get, "get") : null,
    set ? wrap(set, "set") : null,
  );
}

/**
 * 访问器键的读域（**投影面统一读法**，Bug 191）。
 *
 * 键有 getter → 以对象为接收者求值读域（与 $get 同口径：getter 闭包的
 * `this` 就是该对象）；getter 抛（读域不可静态刻画）→ unknown（sound 超
 * 近似，**不得**回落 definite undefined——那正是本函数要消灭的假精确）；
 * 无 getter（数据槽 / 仅 setter）→ undefined，调用方用槽值（仅 setter 的
 * 原生读值恒 undefined，占位槽本就正确）。
 *
 * brand（类实例）取内层 obj 身份：类访问器在 class 注册表，不在本侧表。
 *
 * **值面同款读法**（Bug 294）：执行面（`Array.from` 的 array-like 臂）
 * 读 length / 索引时也必须经本函数——裸读槽只会拿到 transpile 落的
 * `$lit(void 0)` 占位（真 getter 住侧表）⇒ length 被当 undefined
 * （ToLength → 0）且 getter 副作用整体消失。
 */
export function accessorReadDomain(o: Abs, key: string): Abs | undefined {
  const target = o.shape.k === "brand" ? o.shape.shape : o;
  const acc = lookupObjAccessor(target, key);
  if (!acc?.get) return undefined;
  try {
    return acc.get(target);
  } catch {
    return unknown;
  }
}

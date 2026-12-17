/**
 * 对象字面量访问器（get/set）侧表 —— 叶子模块。
 * 下沉原因：objects.ts 的 joinObjects 需感知访问器（join 不迁移侧表会丢
 * getter 读域），而 members.ts 依赖 objects.ts；表放无运行时依赖的叶子上
 * 才能被两层共用而不成环。in / instanceof / delete 路由仍在 members.ts。
 *
 * 不变量：
 * - 访问器**不住在 shape 槽里**：transpile 只落一个 `$lit(void 0)` 占位槽
 *   （保键存在性：'x' in o / keys / assign 拷贝目标），真 getter 住本侧表；
 * - 读通道（$get/$set）先查侧表再回落槽值 ⇒ `o.ab` 读得对；
 * - **投影通道**（formatShape / denoteGuard / absToConstraint / 契约证明）
 *   必须先经 accessorReadDomain 取读域，否则把占位槽渲染成 exact
 *   `undefined`——一个自信的错值（比真值更窄且自相矛盾，Bug 191）。
 */
import { unknown, type Abs } from "./abs.ts";
import { noteHeapWrite } from "./state/heap-barrier.ts";
import { HEAP_SIDE_ABSENT, registerHeapSideCodec } from "./state/heap-side-tables.ts";

/** 对象字面量访问器侧表（Abs 不可存裸 JS 闭包；键为对象 Abs 身份） */
export const accessorTable = new WeakMap<
  object,
  Map<string, { get?: (t: Abs) => Abs; set?: (t: Abs, v: Abs) => Abs }>
>();

type AccessorDef = { get?: (t: Abs) => Abs; set?: (t: Abs, v: Abs) => Abs };
function cloneAccessorMap(m: Map<string, AccessorDef>): Map<string, AccessorDef> {
  const out = new Map<string, AccessorDef>();
  for (const [k, def] of m) out.set(k, { ...def });
  return out;
}

registerHeapSideCodec({
  name: "accessors",
  fromMergedAlways: true,
  capture(target) {
    const m = accessorTable.get(target as object);
    return m ? cloneAccessorMap(m) : HEAP_SIDE_ABSENT;
  },
  restore(target, state) {
    if (state === HEAP_SIDE_ABSENT) accessorTable.delete(target as object);
    else accessorTable.set(target as object, cloneAccessorMap(state as Map<string, AccessorDef>));
  },
});

/** 注册对象字面量访问器（transpile 调用；返回原 obj 以便链式包裹） */
export function $objAccessor(
  o: Abs,
  key: string,
  get: ((t: Abs) => Abs) | null,
  set: ((t: Abs, v: Abs) => Abs) | null,
): Abs {
  if (!get && !set) return o;
  noteHeapWrite(o);
  let m = accessorTable.get(o);
  if (!m) {
    m = new Map();
    accessorTable.set(o, m);
  }
  const def = m.get(key) ?? {};
  if (get) def.get = get;
  if (set) def.set = set;
  m.set(key, def);
  return o;
}

/** 对象字面量访问器查询（供 $get/$set/$spread/Object.assign 共用） */
export function lookupObjAccessor(
  o: Abs,
  key: string,
): { get?: (t: Abs) => Abs; set?: (t: Abs, v: Abs) => Abs } | undefined {
  return accessorTable.get(o)?.get(key);
}

/** 不可变更新产生新 Abs 时迁移侧表；omitKey=delete 目标键（对象字面量自有访问器随键删除） */
export function migrateAccessors(from: Abs, to: Abs, omitKey?: string): void {
  if (to === from) return;
  const m = accessorTable.get(from);
  if (!m) return;
  if (omitKey === undefined) {
    accessorTable.set(to, m);
    return;
  }
  const copy = new Map(m);
  copy.delete(omitKey);
  if (copy.size === 0) accessorTable.delete(to);
  else accessorTable.set(to, copy);
}

/**
 * 对象字面量访问器的**自有键列表**（Bug 294）。
 *
 * array-like 读数（`Array.from` / 借用调用）除槽键外还要覆盖「有访问器
 * 但未必有槽」的键（`Object.defineProperty` 装的 getter）——访问器键的
 * 读值经 accessorReadDomain 取（getter 副作用落地）。
 */
export function accessorKeysOf(o: Abs): string[] {
  const target = o.shape.k === "brand" ? o.shape.shape : o;
  const m = accessorTable.get(target);
  return m ? [...m.keys()] : [];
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

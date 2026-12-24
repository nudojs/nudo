/**
 * 对象字面量访问器（get/set）的**原始侧表**（叶子模块）。
 *
 * `objects.ts` 的 `joinObjects` 需要读写本表、`accessors.ts` 的边界包装
 * 又不能反向 import `objects.ts`（对象 join 依赖 side table，会成环）⇒
 * 表与裸注册留在无依赖叶子上，`accessors.ts` 只在其上包函数调用边界并
 * re-export 既有公开面。
 *
 * 不变量：
 * - 访问器**不住在 shape 槽里**：transpile 只落一个 `$lit(void 0)` 占位槽
 *   （保键存在性：'x' in o / keys / assign 拷贝目标），真 getter 住本侧表；
 * - 读通道（$get/$set）先查侧表再回落槽值 ⇒ `o.ab` 读得对；
 * - 本模块存的 getter/setter 应经 `accessors.ts` 的 `$objAccessor`（或
 *   `registerObjAccessor` 的既有边界包装调用方）包过函数调用边界——
 *   原样裸闭包会漏 `$loopReturn` 到调用方；
 * - 投影通道必须先经 accessorReadDomain 取读域。
 */
import { type Abs } from "../abs.ts";
import { noteHeapWrite } from "./heap-barrier.ts";
import { HEAP_SIDE_ABSENT, registerHeapSideCodec } from "./heap-side-tables.ts";

export type ObjAccessor = {
  get?: (t: Abs) => Abs;
  set?: (t: Abs, v: Abs) => Abs;
};

/** 对象字面量访问器侧表（Abs 不可存裸 JS 闭包；键为对象 Abs 身份） */
export const accessorTable = new WeakMap<object, Map<string, ObjAccessor>>();

function cloneAccessorMap(m: Map<string, ObjAccessor>): Map<string, ObjAccessor> {
  const out = new Map<string, ObjAccessor>();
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
    else accessorTable.set(target as object, cloneAccessorMap(state as Map<string, ObjAccessor>));
  },
});

/**
 * 低层注册（不包边界）：get/set 已完成边界包装或由同一条定义 copy 迁移。
 * `accessors.ts` 的 $objAccessor 先包装再调本函数；`objects.ts` join 复制
 * 相同访问器定义时直接调本函数（已包装闭包复用）。
 */
export function registerObjAccessor(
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
export function lookupObjAccessor(o: Abs, key: string): ObjAccessor | undefined {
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
